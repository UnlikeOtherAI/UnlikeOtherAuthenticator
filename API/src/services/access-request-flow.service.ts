import { finishManagementIntent } from './org-sso-management-intent.service.js';
import { finalizeAuthenticationEvidence } from './authentication-evidence.service.js';
import type { AuthenticationEvidence, PrismaClient } from '@prisma/client';

import type { ClientConfig } from './config.service.js';

import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { handlePostAuthenticationAccessRequest } from './access-request.service.js';
import { lockAndAssertAuthenticationEpoch } from './authentication-epoch.service.js';
import { assertEmailDomainAllowedForLogin } from './login-domain-policy.service.js';
import { assertNotBannedAtLogin } from './ban-policy.service.js';
import { lockProductTeamPolicyShared } from './product-team-policy-lock.service.js';
import {
  finalizeConfigAuthorizationWithSignatures,
  type SignatureContinuationDeps,
} from './signature-continuation.service.js';
import { resolveTeamRedirectUrl } from './team-redirect.service.js';

type FinalizeDeps = {
  authenticationEpochLocked?: boolean;
  /** Caller already verified the locked user epoch inside the same transaction. */
  epochAlreadyVerified?: boolean;
  /** Newly minted independent evidence verified inside the same transaction. */
  prevalidatedEvidence?: AuthenticationEvidence;
  prisma?: PrismaClient;
  // Optional BYPASSRLS transaction used by team selection so freshly
  // accepted membership is visible to allow-list and ban policy reads before
  // the outer transaction commits.
  policyPrisma?: PrismaClient;
  // Explicit BYPASSRLS client for cross-product team lookup and scope
  // validation. This stays separate from login policy so ordinary route tests
  // and same-domain policy reads do not accidentally cross the RLS boundary.
  teamPrisma?: PrismaClient;
  signatureDeps?: SignatureContinuationDeps;
};

export function parseRequestAccessFlag(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

export function buildAccessRequestedUrl(params: {
  configUrl: string;
  redirectUrl?: string;
}): string {
  const url = new URL('/auth', 'http://localhost');
  url.searchParams.set('config_url', params.configUrl);
  url.searchParams.set('request_access', 'true');
  url.searchParams.set('request_access_status', 'pending');
  if (params.redirectUrl) {
    url.searchParams.set('redirect_url', params.redirectUrl);
  }
  return `${url.pathname}${url.search}`;
}

export async function finalizeAuthenticatedUser(
  params: {
    userId: string;
    credentialEpoch: number;
    config: ClientConfig;
    configUrl: string;
    redirectUrl: string;
    /** Opaque relying-party `state`, sourced from the bound continuation
     *  artifact this login is carrying — never from the current query. */
    state?: string;
    rememberMe: boolean;
    requestAccess: boolean;
    managementIntentId?: string;
    machineIntentId?: string;
    authenticationEvidenceId?: string;
  authMethod: string;
    twoFaCompleted: boolean;
    codeChallenge?: string;
    codeChallengeMethod?: 'S256';
    ip?: string | null;
    // Team scope resolved by explicit selection, auto-selection, or
    // recognized-product placement. Legacy unresolved callers omit both.
    orgId?: string;
    teamId?: string;
  },
  deps?: FinalizeDeps,
): Promise<
  | { status: 'management'; redirectTo: string }
  | { status: 'machine'; redirectTo: string }
  | { status: 'granted'; redirectTo: string; code: string }
  | { status: 'signing_required'; redirectTo: string; signingToken: string }
  | { status: 'requested'; redirectTo: string }
> {
  if (!deps?.authenticationEpochLocked) {
    const transactionPrisma = deps?.prisma ?? getAdminPrisma();
    return runInTransaction(transactionPrisma, async (tx) => {
      // Authentication finalization may be called as a standalone service. Establish the same
      // product → user prefix used by team selection before the recursive path takes the
      // authentication-epoch lock; callers already inside that hierarchy re-enter this lock.
      await lockProductTeamPolicyShared(tx);
      return finalizeAuthenticatedUser(params, {
        ...deps,
        authenticationEpochLocked: true,
        prisma: tx,
        policyPrisma: deps?.policyPrisma ?? tx,
        teamPrisma: deps?.teamPrisma ?? tx,
      });
    });
  }

  if (!deps?.epochAlreadyVerified) {
    await lockAndAssertAuthenticationEpoch(
      {
        userId: params.userId,
        domain: params.config.domain,
        credentialEpoch: params.credentialEpoch,
      },
      { prisma: deps.prisma ?? getAdminPrisma() },
    );
  }

  await finalizeAuthenticationEvidence({ id: params.authenticationEvidenceId, userId: params.userId,
    credentialEpoch: params.credentialEpoch, config: params.config, configUrl: params.configUrl,
    redirectUrl: params.redirectUrl, codeChallenge: params.codeChallenge, twoFaCompleted: params.twoFaCompleted,
    ...(deps.prevalidatedEvidence ? { prevalidatedEvidence: deps.prevalidatedEvidence } : {}) },
    deps.prisma ?? getAdminPrisma());

  // Allowed-login-email-domain restrictions and admin ban list (client domain / org / team).
  // Both read-only checks run in parallel on the same policy client; SUPERUSER bypasses both.
  const emailDomainPolicyInput = {
    userId: params.userId,
    domain: params.config.domain,
    orgId: params.orgId,
    teamId: params.teamId,
  };
  const banPolicyInput = {
    userId: params.userId,
    domain: params.config.domain,
    ip: params.ip,
    orgId: params.orgId,
    teamId: params.teamId,
  };
  const policyDeps = deps?.policyPrisma ? { prisma: deps.policyPrisma } : undefined;
  await Promise.all([
    policyDeps
      ? assertEmailDomainAllowedForLogin(emailDomainPolicyInput, policyDeps)
      : assertEmailDomainAllowedForLogin(emailDomainPolicyInput),
    policyDeps
      ? assertNotBannedAtLogin(banPolicyInput, policyDeps)
      : assertNotBannedAtLogin(banPolicyInput),
  ]);

  if (params.managementIntentId) return finishManagementIntent({ id: params.managementIntentId,
    userId: params.userId, credentialEpoch: params.credentialEpoch, clientDomain: params.config.domain,
    authenticationEvidenceId: params.authenticationEvidenceId, twoFaCompleted: params.twoFaCompleted },
    deps.prisma ?? getAdminPrisma());

  if (params.requestAccess) {
    const decision = await handlePostAuthenticationAccessRequest(
      {
        userId: params.userId,
        config: params.config,
      },
      deps?.prisma ? { prisma: deps.prisma } : undefined,
    );

    if (decision.status === 'requested') {
      return {
        status: 'requested',
        redirectTo: buildAccessRequestedUrl({
          configUrl: params.configUrl,
          redirectUrl: params.redirectUrl,
        }),
      };
    }
  }

  const signatureDeps =
    deps?.signatureDeps || deps?.prisma || deps?.teamPrisma
      ? {
          ...deps?.signatureDeps,
          // The outer authentication transaction is authoritative. Allowing nested signature
          // deps to replace it can split the lock hierarchy across two transactions and make the
          // inner product/user locks wait on their own caller.
          prisma: deps?.prisma ?? deps?.signatureDeps?.prisma,
          teamPrisma:
            deps?.prisma ?? deps?.teamPrisma ?? deps?.signatureDeps?.teamPrisma,
          ...(deps?.epochAlreadyVerified ? { locksAlreadyHeld: true } : {}),
          ...(deps?.prevalidatedEvidence ? { prevalidatedEvidence: deps.prevalidatedEvidence } : {}),
        }
      : undefined;

  // A team with an address of its own receives its code there. Everything
  // above stays bound to the redirect URL the sign-in asked for; the code and
  // any signature continuation are bound to the address they are delivered to.
  const redirectUrl = params.machineIntentId
    ? params.redirectUrl
    : await resolveTeamRedirectUrl(
        {
          config: params.config,
          redirectUrl: params.redirectUrl,
          orgId: params.orgId,
          teamId: params.teamId,
        },
        { prisma: deps.teamPrisma ?? deps.prisma ?? getAdminPrisma() },
      );

  const gate = await finalizeConfigAuthorizationWithSignatures(
    {
      userId: params.userId,
      domain: params.config.domain,
      configUrl: params.configUrl,
      redirectUrl,
      state: params.state,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: params.codeChallengeMethod,
      rememberMe: params.rememberMe,
      requestAccess: params.requestAccess,
      orgId: params.orgId,
      teamId: params.teamId,
      authMethod: params.authMethod,
      authenticationEvidenceId: params.authenticationEvidenceId,
      machineIntentId: params.machineIntentId,
      twoFaCompleted: params.twoFaCompleted,
      credentialEpoch: params.credentialEpoch,
    },
    signatureDeps,
  );

  if (gate.status === 'machine') return gate;

  if (gate.status === 'signing_required') {
    return {
      status: 'signing_required',
      signingToken: gate.signingToken,
      redirectTo: gate.redirectTo,
    };
  }
  return {
    status: 'granted',
    code: gate.code,
    redirectTo: gate.redirectTo,
  };
}
