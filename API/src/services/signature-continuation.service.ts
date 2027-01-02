import { finishMachineAuthentication } from './machine-browser.service.js';
import { finalizeAuthenticationEvidence } from './authentication-evidence.service.js';
import { authorizeCredentialSurface } from './credential-route-registry.service.js';
import { buildMcpClientConfig } from './oauth/config.service.js';
import { getOAuthClient } from './oauth/client.service.js';
import { randomBytes } from 'node:crypto';

import type { AuthenticationEvidence, Prisma, PrismaClient } from '@prisma/client';

import { getEnv, getPublicBaseUrl, requireEnv, type Env } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { buildRedirectToUrl, issueAuthorizationCode } from './authorization-code.service.js';
import { lockAuthorizationOriginForDecision } from './authorization-origin-lock.service.js';
import { issueOAuthCode, type IssueOAuthCodeInput } from './oauth/oauth-code.service.js';
import { assertNotBannedAtLogin } from './ban-policy.service.js';
import { assertEmailDomainAllowedForLogin } from './login-domain-policy.service.js';
import * as signaturePolicyService from './signature-policy.service.js';
import { lockSignaturePolicyForDecision } from './signature-policy-lock.service.js';
import { hashSigningContinuationToken, lockAndRequireSigningContinuationForDecision, type SigningContinuationCapabilityDeps } from './signing-continuation-capability.service.js';
export { hashSigningContinuationToken, lockAndRequireSigningContinuationForDecision, recordSigningContinuationFailure, requireActiveSigningContinuation, withEpochValidSigningContinuationRead } from './signing-continuation-capability.service.js';

type ConfigCodeIssuer = typeof issueAuthorizationCode;
type PublicCodeIssuer = typeof issueOAuthCode;

export type SignatureContinuationDeps = SigningContinuationCapabilityDeps & {
  issueConfigCode?: ConfigCodeIssuer;
  issuePublicCode?: PublicCodeIssuer;
  locksAlreadyHeld?: boolean;
  prevalidatedEvidence?: AuthenticationEvidence;
};

export type SignatureGateOutcome =
  | { status: 'machine'; redirectTo: string }
  | { status: 'granted'; code: string; redirectTo: string; completedAuthMethod?: string }
  | {
      status: 'signing_required';
      signingToken: string;
      redirectTo: string;
      policyRevision: number;
    };

type ConfigGateInput = {
  machineIntentId?: string;
  userId: string;
  domain: string;
  configUrl: string;
  redirectUrl: string;
  /** Opaque relying-party `state` from the authorize request, already bound to
   *  this login by the continuation artifact it arrived on. Never read from a
   *  raw query parameter at this depth. */
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: 'S256';
  rememberMe: boolean;
  requestAccess: boolean;
  orgId?: string;
  teamId?: string;
  authenticationEvidenceId?: string;
  authMethod: string;
  twoFaCompleted: boolean;
  credentialEpoch: number;
};

export type PublicOAuthGateInput = {
  userId: string;
  domain: string;
  oauthClientId: string;
  redirectUrl: string;
  resource?: string;
  state?: string;
  scope?: string;
  codeChallenge: string;
  rememberMe: boolean;
  authenticationEvidenceId?: string;
  authMethod: string;
  twoFaCompleted: boolean;
  credentialEpoch: number;
};

function continuationPrisma(deps?: SignatureContinuationDeps): PrismaClient {
  return deps?.prisma ?? getAdminPrisma();
}

function continuationEnv(deps?: SignatureContinuationDeps): Env {
  return deps?.env ?? getEnv();
}

function sharedSecret(deps?: SignatureContinuationDeps): string {
  return deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
}

function currentTime(deps?: SignatureContinuationDeps): Date {
  return deps?.now?.() ?? new Date();
}

function rejectContinuation(): never {
  throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
}

function requirePkce(params: { codeChallenge?: string; codeChallengeMethod?: string }): {
  codeChallenge: string;
  codeChallengeMethod: 'S256';
} {
  if (!params.codeChallenge || params.codeChallengeMethod !== 'S256') {
    throw new AppError('BAD_REQUEST', 400, 'PKCE_REQUIRED');
  }
  return { codeChallenge: params.codeChallenge, codeChallengeMethod: 'S256' };
}

function newSigningToken(): string {
  return randomBytes(32).toString('base64url');
}

function configSigningUrl(
  token: string,
  configUrl: string,
  deps?: SignatureContinuationDeps,
): string {
  const url = new URL('/auth', deps?.publicBaseUrl ?? getPublicBaseUrl(continuationEnv(deps)));
  url.searchParams.set('config_url', configUrl);
  url.searchParams.set('flow', 'signatures');
  // Keep the short-lived signing capability out of HTTP access logs and Referer headers.
  url.hash = `signing_token=${encodeURIComponent(token)}`;
  return url.toString();
}

function publicSigningUrl(
  token: string,
  input: PublicOAuthGateInput,
  deps?: SignatureContinuationDeps,
): string {
  const url = new URL(
    '/oauth/authorize',
    deps?.publicBaseUrl ?? getPublicBaseUrl(continuationEnv(deps)),
  );
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.oauthClientId);
  url.searchParams.set('redirect_uri', input.redirectUrl);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('flow', 'signatures');
  if (input.state) url.searchParams.set('state', input.state);
  if (input.resource) url.searchParams.set('resource', input.resource);
  if (input.scope) url.searchParams.set('scope', input.scope);
  url.hash = `signing_token=${encodeURIComponent(token)}`;
  return url.toString();
}

async function createContinuation(
  params: ConfigGateInput | PublicOAuthGateInput,
  profile: 'CONFIG_JWT' | 'PUBLIC_OAUTH',
  policyRevision: number,
  tx: PrismaClient,
  deps?: SignatureContinuationDeps,
): Promise<{ token: string; redirectTo: string }> {
  const now = currentTime(deps);
  const env = continuationEnv(deps);
  const token = newSigningToken();
  const configInput = profile === 'CONFIG_JWT' ? (params as ConfigGateInput) : null;
  const publicInput = profile === 'PUBLIC_OAUTH' ? (params as PublicOAuthGateInput) : null;
  const source = await authorizeCredentialSurface(profile === 'PUBLIC_OAUTH' ? 'public_authorization' : 'signature_continuation', {
    userId: params.userId, clientDomain: params.domain, credentialEpoch: params.credentialEpoch,
    authenticationEvidenceId: params.authenticationEvidenceId, method: params.authMethod,
    orgId: configInput?.orgId, teamId: configInput?.teamId }, tx);
  await tx.signingContinuation.create({
    data: {
      tokenHash: hashSigningContinuationToken(token, sharedSecret(deps)),
      userId: params.userId,
      domain: normalizeDomain(params.domain),
      authProfile: profile,
      machineIntentId: configInput?.machineIntentId,
      configUrl: configInput?.configUrl ?? null,
      redirectUrl: params.redirectUrl,
      // One column holds the relying party's opaque state for both profiles.
      oauthState: publicInput?.state ?? configInput?.state ?? null,
      oauthClientId: publicInput?.oauthClientId ?? null,
      oauthScope: publicInput?.scope ?? null,
      resource: publicInput?.resource ?? null,
      codeChallenge: params.codeChallenge ?? '',
      codeChallengeMethod: 'S256',
      rememberMe: params.rememberMe,
      requestAccess: configInput?.requestAccess ?? false,
      orgId: configInput?.orgId ?? null,
      teamId: configInput?.teamId ?? null,
      authMethod: params.authMethod,
      authenticationEvidenceId: params.authenticationEvidenceId,
      twoFaCompleted: params.twoFaCompleted,
      tokenVersion: params.credentialEpoch,
      policyRevision,
      expiresAt: new Date(Math.min(now.getTime() + env.SIGNATURE_CONTINUATION_TTL_MINUTES * 60_000, source?.expiresAt.getTime() ?? Infinity)),
      createdAt: now,
    },
  });
  return {
    token,
    redirectTo: configInput
      ? configSigningUrl(token, configInput.configUrl, deps)
      : publicSigningUrl(token, publicInput as PublicOAuthGateInput, deps),
  };
}

export async function finalizeConfigAuthorizationWithSignatures(
  input: ConfigGateInput,
  deps?: SignatureContinuationDeps,
): Promise<SignatureGateOutcome> {
  const pkce = requirePkce(input);
  const domain = normalizeDomain(input.domain);
  const prisma = continuationPrisma(deps);
  return runInTransaction(prisma, async (tx) => {
    await lockAuthorizationOriginForDecision(
      { userId: input.userId, domain, credentialEpoch: input.credentialEpoch, profile: 'CONFIG_JWT', orgId: input.orgId, teamId: input.teamId },
      { prisma: tx, afterAuthenticationEpochLock: deps?.afterAuthenticationEpochLock, crossProductPrisma: deps?.teamPrisma ?? tx, policyPrisma: deps?.teamPrisma ?? tx, locksAlreadyHeld: deps?.locksAlreadyHeld, skipSignatureLock: true },
    );
    const policy =
      Object.prototype.hasOwnProperty.call(signaturePolicyService, 'lockAndEvaluateSignaturePolicy')
        ? await signaturePolicyService.lockAndEvaluateSignaturePolicy(
            { domain, userId: input.userId, now: currentTime(deps) },
            { prisma: tx },
          )
        : (await lockSignaturePolicyForDecision(tx, domain),
          await signaturePolicyService.evaluateSignaturePolicy(
            { domain, userId: input.userId, now: currentTime(deps) },
            { prisma: tx },
          ));
    if (policy.complete) {
      if (input.machineIntentId) return finishMachineAuthentication({ ...input, id: input.machineIntentId }, tx);
      const issued = await (deps?.issueConfigCode ?? issueAuthorizationCode)(
        { ...input, ...pkce, domain, twoFaCompleted: input.twoFaCompleted, authenticationEvidenceId: input.authenticationEvidenceId, credentialEpoch: input.credentialEpoch },
        { crossProductPrisma: deps?.teamPrisma ?? tx, policyPrisma: deps?.teamPrisma ?? tx, prisma: tx, now: deps?.now, sharedSecret: sharedSecret(deps), locksAlreadyHeld: true, ...(deps?.prevalidatedEvidence ? { prevalidatedEvidence: deps.prevalidatedEvidence } : {}) },
      );
      return {
        status: 'granted',
        code: issued.code,
        redirectTo: buildRedirectToUrl({
          redirectUrl: input.redirectUrl,
          code: issued.code,
          state: input.state,
        }),
      };
    }
    const continuation = await createContinuation(
      { ...input, ...pkce, domain },
      'CONFIG_JWT',
      policy.policyRevision,
      tx,
      deps,
    );
    return {
      status: 'signing_required',
      signingToken: continuation.token,
      redirectTo: continuation.redirectTo,
      policyRevision: policy.policyRevision,
    };
  });
}

export async function finalizePublicOAuthAuthorizationWithSignatures(
  input: PublicOAuthGateInput,
  deps?: SignatureContinuationDeps,
): Promise<SignatureGateOutcome> {
  const pkce = requirePkce({ codeChallenge: input.codeChallenge, codeChallengeMethod: 'S256' });
  const domain = normalizeDomain(input.domain);
  const prisma = continuationPrisma(deps);
  return runInTransaction(prisma, async (tx) => {
    await lockAuthorizationOriginForDecision(
      {
        userId: input.userId,
        domain,
        credentialEpoch: input.credentialEpoch,
        profile: 'PUBLIC_OAUTH',
      },
      {
        prisma: tx,
        afterAuthenticationEpochLock: deps?.afterAuthenticationEpochLock,
      },
    );
    const client = await getOAuthClient(input.oauthClientId, tx);
    if (!client) throw new AppError('UNAUTHORIZED', 401, 'INVALID_CLIENT');
    const config = buildMcpClientConfig(client.redirectUris, client.nativeApp);
    await authorizeCredentialSurface('public_authorization', { userId: input.userId, clientDomain: domain,
      credentialEpoch: input.credentialEpoch, authenticationEvidenceId: input.authenticationEvidenceId, method: input.authMethod }, tx);
    await finalizeAuthenticationEvidence({ id: input.authenticationEvidenceId, userId: input.userId,
      credentialEpoch: input.credentialEpoch, config, configUrl: 'urn:uoa:mcp', redirectUrl: input.redirectUrl,
      codeChallenge: input.codeChallenge, twoFaCompleted: input.twoFaCompleted }, tx);
    await assertEmailDomainAllowedForLogin({ userId: input.userId, domain }, { prisma: tx as unknown as PrismaClient });
    await assertNotBannedAtLogin({ userId: input.userId, domain, ip: null }, { prisma: tx as unknown as PrismaClient });
    const policy = await signaturePolicyService.evaluateSignaturePolicy(
      { domain, userId: input.userId, now: currentTime(deps) },
      { prisma: tx },
    );
    if (policy.complete) {
      const issueInput: IssueOAuthCodeInput = {
        userId: input.userId,
        domain,
        oauthClientId: input.oauthClientId,
        redirectUrl: input.redirectUrl,
        resource: input.resource,
        scope: input.scope,
        state: input.state,
        codeChallenge: pkce.codeChallenge,
        rememberMe: input.rememberMe,
        credentialEpoch: input.credentialEpoch,
        twoFaCompleted: input.twoFaCompleted,
          authenticationEvidenceId: input.authenticationEvidenceId,
      };
      const issued = await (deps?.issuePublicCode ?? issueOAuthCode)(
        issueInput,
        tx as unknown as Prisma.TransactionClient,
        currentTime(deps),
      );
      return {
        status: 'granted',
        code: issued.code,
        redirectTo: publicCodeRedirect(input, issued.code),
      };
    }
    const continuation = await createContinuation(
      { ...input, ...pkce, domain },
      'PUBLIC_OAUTH',
      policy.policyRevision,
      tx,
      deps,
    );
    return {
      status: 'signing_required',
      signingToken: continuation.token,
      redirectTo: continuation.redirectTo,
      policyRevision: policy.policyRevision,
    };
  });
}

function publicCodeRedirect(
  input: Pick<PublicOAuthGateInput, 'redirectUrl' | 'state'>,
  code: string,
): string {
  const url = new URL(input.redirectUrl);
  url.searchParams.set('code', code);
  if (input.state) url.searchParams.set('state', input.state);
  return url.toString();
}

export async function completeSigningContinuation(
  signingToken: string,
  deps?: SignatureContinuationDeps,
): Promise<SignatureGateOutcome> {
  const prisma = continuationPrisma(deps);
  return runInTransaction(prisma, async (tx) => {
    const continuation = await lockAndRequireSigningContinuationForDecision(signingToken, {
      ...deps,
      prisma: tx,
    });
    const policy = await signaturePolicyService.evaluateSignaturePolicy(
      { domain: continuation.domain, userId: continuation.userId, now: currentTime(deps) },
      { prisma: tx },
    );
    if (!policy.complete) {
      return {
        status: 'signing_required',
        signingToken,
        redirectTo:
          continuation.authProfile === 'CONFIG_JWT'
            ? configSigningUrl(signingToken, continuation.configUrl ?? rejectContinuation(), deps)
            : publicSigningUrl(signingToken, continuationToPublicInput(continuation), deps),
        policyRevision: policy.policyRevision,
      };
    }
    const consumedAt = currentTime(deps);
    const consumed = await tx.signingContinuation.updateMany({
      where: { id: continuation.id, consumedAt: null, expiresAt: { gt: consumedAt } },
      data: { consumedAt },
    });
    if (consumed.count !== 1) return rejectContinuation();

    if (continuation.authProfile === 'CONFIG_JWT') {
      if (!continuation.configUrl) return rejectContinuation();
      if (continuation.machineIntentId) return finishMachineAuthentication({ id: continuation.machineIntentId,
        userId: continuation.userId, domain: continuation.domain, credentialEpoch: continuation.tokenVersion ?? rejectContinuation(),
        authenticationEvidenceId: continuation.authenticationEvidenceId ?? undefined, orgId: continuation.orgId ?? undefined,
        teamId: continuation.teamId ?? undefined, twoFaCompleted: continuation.twoFaCompleted }, tx);
      const issued = await (deps?.issueConfigCode ?? issueAuthorizationCode)(
        {
          userId: continuation.userId,
          domain: continuation.domain,
          configUrl: continuation.configUrl,
          redirectUrl: continuation.redirectUrl,
          codeChallenge: continuation.codeChallenge,
          codeChallengeMethod: 'S256',
          rememberMe: continuation.rememberMe,
          twoFaCompleted: continuation.twoFaCompleted,
          authenticationEvidenceId: continuation.authenticationEvidenceId ?? undefined,
          credentialEpoch: continuation.tokenVersion ?? rejectContinuation(),
          orgId: continuation.orgId ?? undefined,
          teamId: continuation.teamId ?? undefined,
        },
        {
          crossProductPrisma: deps?.teamPrisma ?? tx,
          policyPrisma: deps?.teamPrisma ?? tx,
          prisma: tx,
          now: deps?.now,
          sharedSecret: sharedSecret(deps),
        },
      );
      return {
        status: 'granted',
        code: issued.code,
        completedAuthMethod: continuation.authMethod,
        redirectTo: buildRedirectToUrl({
          redirectUrl: continuation.redirectUrl,
          code: issued.code,
          state: continuation.oauthState,
        }),
      };
    }

    const publicInput = continuationToPublicInput(continuation);
    const issued = await (deps?.issuePublicCode ?? issueOAuthCode)(
      {
        userId: continuation.userId,
        domain: continuation.domain,
        oauthClientId: publicInput.oauthClientId,
        redirectUrl: continuation.redirectUrl,
        resource: publicInput.resource,
        scope: publicInput.scope,
        state: publicInput.state,
        codeChallenge: continuation.codeChallenge,
        rememberMe: continuation.rememberMe,
        credentialEpoch: publicInput.credentialEpoch,
        twoFaCompleted: continuation.twoFaCompleted,
          authenticationEvidenceId: continuation.authenticationEvidenceId ?? undefined,
      },
      tx as unknown as Prisma.TransactionClient,
      consumedAt,
    );
    return {
      status: 'granted',
      code: issued.code,
      redirectTo: publicCodeRedirect(publicInput, issued.code),
    };
  });
}

function continuationToPublicInput(continuation: {
  userId: string;
  domain: string;
  oauthClientId: string | null;
  redirectUrl: string;
  resource: string | null;
  oauthState: string | null;
  oauthScope: string | null;
  codeChallenge: string;
  rememberMe: boolean;
  authenticationEvidenceId?: string | null;
  authMethod: string;
  twoFaCompleted: boolean;
  tokenVersion: number | null;
}): PublicOAuthGateInput {
  if (!continuation.oauthClientId || continuation.tokenVersion === null) {
    return rejectContinuation();
  }
  return {
    userId: continuation.userId,
    domain: continuation.domain,
    oauthClientId: continuation.oauthClientId,
    redirectUrl: continuation.redirectUrl,
    resource: continuation.resource ?? undefined,
    state: continuation.oauthState ?? undefined,
    scope: continuation.oauthScope ?? undefined,
    codeChallenge: continuation.codeChallenge,
    rememberMe: continuation.rememberMe,
    authMethod: continuation.authMethod,
    authenticationEvidenceId: continuation.authenticationEvidenceId ?? undefined,
    twoFaCompleted: continuation.twoFaCompleted,
    credentialEpoch: continuation.tokenVersion,
  };
}
