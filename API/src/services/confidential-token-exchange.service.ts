import { credentialArtifactSource } from './credential-artifact.service.js';
import {
  admitAgentGrantAssertion, isAgentGrantResourceScope, type AdmittedAgentGrant,
} from './agent-connection-grant-policy.service.js';
import { assertProductParticipation } from './product-participation.service.js';
import { authorizeCredentialSurfaceWhenAvailable } from './credential-route-registry.service.js';
import { requireIdentityEmail } from './entity-lifecycle.service.js';
import type { PrismaClient } from '@prisma/client';
import { decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { z } from 'zod';

import { getPublicBaseUrl } from '../config/env.js';
import { validateSessionAssurance } from './session-assurance.service.js';
import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { createKeyedRateLimiter } from '../middleware/rate-limiter.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { assertNotBannedAtLogin } from './ban-policy.service.js';
import { assertEmailDomainAllowedForLogin } from './login-domain-policy.service.js';
import { findJwkByKid, importClientJwkKey, type PublicRsaJwks } from './client-jwk.service.js';
import type { ClientConfig } from './config.service.js';
import { PartnerJwksUnavailableError } from './jwks-fetch.service.js';
import { UnknownPartnerKeyError, verifyWithPartnerJwks } from './partner-jwks-cache.service.js';
import {
  signConfidentialAccessToken,
  type ConfidentialAccessTokenClaims,
} from './oauth/access-token.service.js';
import { agentGrantOrgContext, getActiveClientOrgContext } from './org-context.service.js';
import {
  CONFIDENTIAL_ASSERTION_CLOCK_TOLERANCE_SECONDS,
  consumeConfidentialAssertion,
} from './confidential-assertion-use.service.js';
import { resolveConfidentialDelegation } from './confidential-delegation.service.js';
import { lockTokenIssuanceProductPolicy } from './product-team-policy-lock.service.js';
import { resolveProductTeamPolicy } from './product-team-policy.service.js';
import { requiresExactAuthorizationTeam } from './required-team-placement.service.js';
import {
  isAuthenticationEpochMismatchError,
  lockAndAssertAuthenticationEpoch,
} from './authentication-epoch.service.js';

export const TOKEN_EXCHANGE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const JWT_SUBJECT_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:jwt';
export const ACCESS_TOKEN_ISSUED_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
export const CONFIDENTIAL_ACCESS_TOKEN_TTL_SECONDS = 5 * 60;

export const SUBJECT_ASSERTION_MAX_TTL_SECONDS = 60;
export const CONFIDENTIAL_SUBJECT_RATE_LIMIT_PER_MINUTE = 60;

const consumeSubjectExchange = createKeyedRateLimiter({
  limit: CONFIDENTIAL_SUBJECT_RATE_LIMIT_PER_MINUTE,
  windowMs: 60 * 1000,
});

const ConfigJwksLocationSchema = z.object({
  domain: z.string().trim().min(1),
  jwks_url: z.string().trim().url(),
});

const SubjectAssertionSchema = z
  .object({
    iss: z.string().trim().min(1),
    aud: z.string().trim().min(1),
    sub: z.string().trim().min(1).max(256),
    tv: z.number().int().nonnegative(),
    assurance_ref: z.string().min(32).max(256).optional(),
    /** An agent connection grant handle in place of a session proof; only where the caller opts in. */
    agent_grant: z.string().uuid().optional(),
    source_domain: z.string().trim().min(1),
    jti: z.string().trim().min(1).max(256),
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
    active: z
      .object({
        orgId: z.string().trim().min(1).max(256),
        teamId: z.string().trim().min(1).max(256),
        tenantSlug: z.string().trim().min(1).max(120).optional(),
      })
      .strict()
      .optional(),
  })
  .passthrough();

export type VerifiedSubjectAssertion = z.infer<typeof SubjectAssertionSchema> & {
  verifiedAssuranceId?: string;
  /** Set only for an opted-in caller; never a session proof and never an assurance id. */
  verifiedAgentGrant?: AdmittedAgentGrant;
};

export interface ConfidentialTokenExchangeResult {
  accessToken: string;
  expiresInSeconds: number;
  issuedTokenType: typeof ACCESS_TOKEN_ISSUED_TOKEN_TYPE;
  scope: string;
}

type ExchangeDeps = {
  prisma?: PrismaClient;
  fetchJwks?: (jwksUrl: string, opts: { expectedHost: string }) => Promise<PublicRsaJwks>;
  now?: () => number;
  signAccessToken?: (claims: ConfidentialAccessTokenClaims) => Promise<string>;
  consumeAssertion?: typeof consumeConfidentialAssertion;
  consumeSubjectRateLimit?: (key: string) => void;
  resolveDelegation?: typeof resolveConfidentialDelegation;
};

function invalidSubjectToken(): AppError {
  return new AppError('UNAUTHORIZED', 401, 'INVALID_SUBJECT_TOKEN');
}

function getConfigJwksUrl(configJwt: string, sourceDomain: string): string {
  try {
    const parsed = ConfigJwksLocationSchema.parse(decodeJwt(configJwt));
    if (normalizeDomain(parsed.domain) !== sourceDomain) {
      throw invalidSubjectToken();
    }
    return parsed.jwks_url;
  } catch {
    throw invalidSubjectToken();
  }
}

export async function verifyConfidentialSubjectToken(
  params: {
    subjectToken: string;
    configJwt: string;
    sourceDomain: string;
    audience: string;
    /** Admit an `agent_grant` assertion. Only token exchange and organisation reads opt in. */
    allowAgentGrant?: boolean;
    /** Whether the calling product's signed config enables 2FA (`config['2fa_enabled']`). */
    twoFaEnabled?: boolean;
    /** Exact avatar PUT audience used by grant assertions on that route. */
    teamAvatarUploadAudience?: string;
  },
  deps: Pick<ExchangeDeps, 'fetchJwks' | 'now' | 'prisma'> = {},
): Promise<VerifiedSubjectAssertion> {
  const sourceDomain = normalizeDomain(params.sourceDomain);
  if (!sourceDomain) throw invalidSubjectToken();

  try {
    const header = decodeProtectedHeader(params.subjectToken);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
      throw invalidSubjectToken();
    }

    const jwksUrl = getConfigJwksUrl(params.configJwt, sourceDomain);
    const kid = header.kid;
    const verifySignature = async (jwks: PublicRsaJwks) => {
      const jwk = findJwkByKid(jwks, kid);
      if (!jwk) throw new UnknownPartnerKeyError();
      if ((jwk.alg && jwk.alg !== 'RS256') || (jwk.use && jwk.use !== 'sig')) {
        throw invalidSubjectToken();
      }
      return jwtVerify(params.subjectToken, await importClientJwkKey(jwk), {
        algorithms: ['RS256'],
        issuer: sourceDomain,
        audience: params.teamAvatarUploadAudience ? [params.audience, params.teamAvatarUploadAudience] : params.audience,
        clockTolerance: CONFIDENTIAL_ASSERTION_CLOCK_TOLERANCE_SECONDS,
      });
    };
    const keyOptions = { expectedHost: sourceDomain };
    // An injected reader is the caller's own transport and is asked every time. The
    // default keeps the product's public keys for a minute (partner-jwks-cache.service.ts).
    const { payload } = deps.fetchJwks
      ? await verifySignature(await deps.fetchJwks(jwksUrl, keyOptions))
      : await verifyWithPartnerJwks(jwksUrl, keyOptions, verifySignature);
    const assertion = SubjectAssertionSchema.parse(payload);
    const now = deps.now?.() ?? Math.floor(Date.now() / 1000);
    const audience = assertion.agent_grant && params.teamAvatarUploadAudience
      ? params.teamAvatarUploadAudience : params.audience;

    if (
      assertion.iss !== sourceDomain ||
      assertion.aud !== audience ||
      assertion.source_domain !== sourceDomain ||
      assertion.exp <= assertion.iat ||
      assertion.exp - assertion.iat > SUBJECT_ASSERTION_MAX_TTL_SECONDS ||
      assertion.iat > now + CONFIDENTIAL_ASSERTION_CLOCK_TOLERANCE_SECONDS
    ) {
      throw invalidSubjectToken();
    }

    if (assertion.agent_grant !== undefined) {
      if ((!params.allowAgentGrant && !params.teamAvatarUploadAudience) || assertion.assurance_ref !== undefined || !assertion.active
        || 'assurance_id' in assertion || 'authentication_evidence_id' in assertion
        || 'assurance_version' in assertion) throw invalidSubjectToken();
      const db = deps.prisma ?? getAdminPrisma();
      const [, verifiedAgentGrant] = await Promise.all([
        assertProductParticipation(db, assertion.sub, sourceDomain),
        admitAgentGrantAssertion({ handle: assertion.agent_grant, sourceDomain,
          subjectId: assertion.sub, orgId: assertion.active.orgId, teamId: assertion.active.teamId,
          tokenVersion: assertion.tv, twoFaEnabled: params.twoFaEnabled }, db, new Date(now * 1000)),
      ]);
      return { ...assertion, verifiedAgentGrant, verifiedAssuranceId: undefined };
    }
    const artifact = credentialArtifactSource(assertion, 'reference');
    const assurance = await authorizeCredentialSurfaceWhenAvailable('confidential_subject', {
      artifact, method: artifact.method,
      assuranceReference: assertion.assurance_ref, userId: assertion.sub, credentialEpoch: assertion.tv,
      clientDomain: sourceDomain, orgId: assertion.active?.orgId, teamId: assertion.active?.teamId,
    }, deps.prisma);
    return { ...assertion, verifiedAssuranceId: assurance?.id, verifiedAgentGrant: undefined };
  } catch (error) {
    if (error instanceof PartnerJwksUnavailableError) throw error;
    if (error instanceof AppError && error.statusCode === 503) throw error;
    throw invalidSubjectToken();
  }
}

async function exchangeConfidentialSubjectTokenInsidePolicyLock(
  params: {
    authenticatedClientDomainId: string;
    subjectToken: string;
    product: string;
    resource: string;
    scope: string;
    config: ClientConfig;
    configJwt: string;
  },
  verified: {
    assertion: VerifiedSubjectAssertion;
    issuer: string;
    sourceDomain: string;
  },
  deps: ExchangeDeps = {},
): Promise<ConfidentialTokenExchangeResult> {
  const delegation = await (deps.resolveDelegation ?? resolveConfidentialDelegation)(
    {
      authenticatedClientDomainId: params.authenticatedClientDomainId,
      sourceDomain: verified.sourceDomain,
      product: params.product,
      resource: params.resource,
      scope: params.scope,
    },
    { prisma: deps.prisma },
  );
  const { assertion, issuer, sourceDomain } = verified;
  const credentialEpoch = assertion.tv;
  // A connected program's grant reaches only ordinary downstream scopes, never brokering or provisioning.
  if (assertion.verifiedAgentGrant && !isAgentGrantResourceScope(delegation.scope)) {
    throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_SUBJECT_FORBIDDEN');
  }
  if (delegation.scope === 'session:broker' && !assertion.active) {
    throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_TEAM_CONTEXT_REQUIRED');
  }

  const prisma = deps.prisma ?? getAdminPrisma();
  const [sourceAssurance, teamPolicy] = await Promise.all([
    assertion.verifiedAssuranceId
      ? validateSessionAssurance({
          id: assertion.verifiedAssuranceId, userId: assertion.sub, credentialEpoch: assertion.tv,
          clientDomain: sourceDomain, orgId: assertion.active?.orgId, teamId: assertion.active?.teamId,
        }, prisma)
      : Promise.resolve(null),
    // Whether the assertion's team context fits the product is decided by the
    // product's own config and server-owned team policy alone, so these are the
    // product's refusals, never the person's.
    resolveProductTeamPolicy({ domain: sourceDomain }, { prisma }),
  ]);
  if (delegation.scope === 'session:broker' && sourceAssurance && sourceAssurance.method !== 'independent') {
    throw new AppError('FORBIDDEN', 403, 'SSO_NARROW_DELEGATION_REQUIRED');
  }
  if (!assertion.active && requiresExactAuthorizationTeam(params.config, teamPolicy)) {
    throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_TEAM_CONTEXT_REQUIRED');
  }
  if (
    assertion.active &&
    !params.config.org_features?.enabled &&
    teamPolicy.scope !== 'all_active_memberships'
  ) {
    throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_TEAM_CONTEXT_UNSUPPORTED');
  }

  // Every refusal below depends on the subject's current state — moved
  // credential epoch, unknown user, missing source-domain role, or a selected
  // team no longer available to them — and shares one public code, so the
  // product learns only that this subject may not be exchanged now.
  try {
    await lockAndAssertAuthenticationEpoch(
      { userId: assertion.sub, domain: sourceDomain, credentialEpoch },
      { prisma },
    );
  } catch (error) {
    if (isAuthenticationEpochMismatchError(error)) {
      throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_SUBJECT_FORBIDDEN');
    }
    throw error;
  }

  // Re-lock and re-verify agent_connection_grants AFTER locking users so every path
  // acquires users -> agent_connection_grants in a single deadlock-free order.
  if (assertion.verifiedAgentGrant && assertion.active) {
    await admitAgentGrantAssertion(
      {
        handle: assertion.verifiedAgentGrant.id,
        sourceDomain,
        subjectId: assertion.sub,
        orgId: assertion.active.orgId,
        teamId: assertion.active.teamId,
        tokenVersion: assertion.tv,
        twoFaEnabled: params.config['2fa_enabled'] === true,
        lock: true,
      },
      prisma,
      new Date((deps.now?.() ?? Math.floor(Date.now() / 1000)) * 1000),
    );
  }

  const [user, domainRole, org] = await Promise.all([
    prisma.user.findUnique({
      where: { lifecycleStatus: 'ACTIVE', id: assertion.sub },
      select: { email: true },
    }),
    prisma.domainRole.findUnique({
      where: {
        domain_userId: {
          domain: sourceDomain,
          userId: assertion.sub,
        },
      },
      select: { role: true },
    }),
    assertion.active
      ? getActiveClientOrgContext(
          {
            userId: assertion.sub,
            domain: sourceDomain,
            orgId: assertion.active.orgId,
            assuranceId: assertion.verifiedAssuranceId,
            agentGrant: assertion.verifiedAgentGrant?.evidence,
            prevalidatedAssurance: sourceAssurance,
            policy: teamPolicy,
            groupsEnabled: params.config.org_features?.groups_enabled,
          },
          { crossProductPrisma: prisma, policyPrisma: prisma, prisma },
        )
      : Promise.resolve(null),
  ]);

  if (!user || !domainRole) {
    throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_SUBJECT_FORBIDDEN');
  }
  if (assertion.active && (!org || !org.teams.includes(assertion.active.teamId))) {
    throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_SUBJECT_FORBIDDEN');
  }
  try {
    await Promise.all([
      assertEmailDomainAllowedForLogin(
        { userId: assertion.sub, domain: sourceDomain, orgId: assertion.active?.orgId, teamId: assertion.active?.teamId },
        { prisma },
      ),
      assertNotBannedAtLogin(
        { userId: assertion.sub, domain: sourceDomain, orgId: assertion.active?.orgId, teamId: assertion.active?.teamId, ip: null },
        { prisma },
      ),
    ]);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 403) {
      throw new AppError('FORBIDDEN', 403, 'TOKEN_EXCHANGE_SUBJECT_FORBIDDEN');
    }
    throw error;
  }

  const nowSeconds = deps.now;
  await (deps.consumeAssertion ?? consumeConfidentialAssertion)(
    {
      expiresAtEpochSeconds: assertion.exp,
      jti: assertion.jti,
      sourceDomain,
    },
    {
      prisma,
      ...(nowSeconds ? { now: () => new Date(nowSeconds() * 1000) } : {}),
    },
  );

  const teamClaims =
    assertion.active && org
      ? { org: assertion.verifiedAgentGrant ? agentGrantOrgContext(org, assertion.active.teamId) : org,
        active: { ...assertion.active, tenantSlug: org.tenant_slug } }
      : {};

  const now = deps.now?.() ?? Math.floor(Date.now() / 1000);
  const expiresInSeconds = Math.min(CONFIDENTIAL_ACCESS_TOKEN_TTL_SECONDS,
    assertion.verifiedAgentGrant ? Math.floor(assertion.verifiedAgentGrant.expiresAt.getTime() / 1000) - now : CONFIDENTIAL_ACCESS_TOKEN_TTL_SECONDS,
    sourceAssurance ? Math.floor(sourceAssurance.expiresAt.getTime() / 1000) - now : CONFIDENTIAL_ACCESS_TOKEN_TTL_SECONDS);
  if (expiresInSeconds <= 0) throw invalidSubjectToken();
  const accessToken = await (deps.signAccessToken ?? signConfidentialAccessToken)({
    assuranceId: sourceAssurance?.id,
    subject: assertion.sub,
    credentialEpoch,
    email: requireIdentityEmail(user.email),
    sourceDomain,
    product: delegation.product,
    resource: delegation.resource,
    issuer,
    ttlSeconds: expiresInSeconds,
    expiresAtEpochSeconds: now + expiresInSeconds,
    scope: delegation.scope,
    ...teamClaims,
    ...(assertion.verifiedAgentGrant ? { agentConnection: { grant_handle: assertion.verifiedAgentGrant.id,
      connection_id: assertion.verifiedAgentGrant.connectionId } } : {}),
  });

  return {
    accessToken,
    expiresInSeconds,
    issuedTokenType: ACCESS_TOKEN_ISSUED_TOKEN_TYPE,
    scope: delegation.scope,
  };
}

export async function exchangeConfidentialSubjectToken(
  params: {
    authenticatedClientDomainId: string;
    subjectToken: string;
    product: string;
    resource: string;
    scope: string;
    config: ClientConfig;
    configJwt: string;
  },
  deps: ExchangeDeps = {},
): Promise<ConfidentialTokenExchangeResult> {
  const prisma = deps.prisma ?? getAdminPrisma();
  const sourceDomain = normalizeDomain(params.config.domain);
  const resolveDelegation = deps.resolveDelegation ?? resolveConfidentialDelegation;
  // Cheap DB preflight preserves fail-fast target rejection. The same mapping
  // is authoritatively re-read under the shared policy lock below.
  await resolveDelegation(
    {
      authenticatedClientDomainId: params.authenticatedClientDomainId,
      sourceDomain,
      product: params.product,
      resource: params.resource,
      scope: params.scope,
    },
    { prisma },
  );
  const issuer = getPublicBaseUrl();
  const assertion = await verifyConfidentialSubjectToken(
    {
      subjectToken: params.subjectToken,
      configJwt: params.configJwt,
      sourceDomain,
      audience: `${issuer}/auth/token`,
      allowAgentGrant: true,
      twoFaEnabled: params.config['2fa_enabled'] === true,
    },
    deps,
  );
  (deps.consumeSubjectRateLimit ?? consumeSubjectExchange)(`${sourceDomain}:${assertion.sub}`);

  return runInTransaction(prisma, async (tx) => {
    await lockTokenIssuanceProductPolicy(
      { clientDomainId: params.authenticatedClientDomainId, domain: params.config.domain },
      { prisma: tx },
    );
    return exchangeConfidentialSubjectTokenInsidePolicyLock(
      params,
      { assertion, issuer, sourceDomain },
      { ...deps, prisma: tx, resolveDelegation },
    );
  });
}
