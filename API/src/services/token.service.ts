import { assertEntryTeam, type EntryTeamInterface } from './entry-team-interface.service.js';
import { resolveTokenFamilyAssurance } from './token-assurance.service.js';
import { requireIdentityEmail } from './entity-lifecycle.service.js';
import type { PrismaClient } from '@prisma/client';
import { signAccessToken } from './token-signing.service.js';

import {
  getAdminAuthDomain,
  getAuthServiceIdentifier,
  getEnv,
  requireEnv,
} from '../config/env.js';
import { getAdminPrisma, getPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { ensureDomainRoleForUser, isPlatformSuperuser } from './domain-role.service.js';
import { exchangeRefreshToken, issueRefreshToken } from './refresh-token.service.js';
import { consumeAuthorizationCode } from './authorization-code.service.js';
import { AppError } from '../utils/errors.js';
import { normalizeDomain } from '../utils/domain.js';
import type { ClientConfig } from './config.service.js';
import {
  getActiveClientOrgContext,
  getUserOrgContext,
  type OrgContext,
} from './org-context.service.js';
import { buildFirstLoginBlock, type FirstLoginBlock } from './first-login.service.js';
import {
  resolveAuthorizationCodeTeam,
  requiresExactAuthorizationTeam,
} from './required-team-placement.service.js';
import { lockTokenIssuanceProductPolicy } from './product-team-policy-lock.service.js';
import { resolveProductTeamPolicy } from './product-team-policy.service.js';
import { assertAuthorizationTwoFaProof } from './authorization-twofactor-proof.service.js';
import {
  createRefreshTokenFamilyDecisionLock,
  createRefreshTokenRotationPolicyGuard,
} from './refresh-token-rotation-policy.service.js';
import { runRefreshTokenExchangeTransaction } from './refresh-token-transaction.service.js';
import {
  accessTokenExpiresInSeconds,
  resolveAccessTokenTtl,
  resolveRefreshTokenTtlSeconds,
  resolveRefreshTokenLifetime,
} from './token-session-ttl.service.js';

type TokenPrisma = PrismaClient;

type TokenDeps = {
  prisma?: TokenPrisma;
  // BYPASSRLS admin client used for cross-tenant reads (platform-superuser lookup
  // on ADMIN_AUTH_DOMAIN). Defaults to the tenant prisma when omitted.
  adminPrisma?: TokenPrisma;
  now?: () => Date;
  refreshTokenTtlDays?: number;
  sharedSecret?: string;
  // Deterministic concurrency-test hook. Production callers leave this unset.
  afterProductTeamPolicyLock?: () => Promise<void>;
  afterAuthorizationCodeAuthenticationLock?: () => Promise<void>;
  afterRefreshSessionLock?: () => Promise<void>;
  afterActiveTeamLock?: () => Promise<void>;
  afterRequiredTeamLock?: () => Promise<void>;
};

type ActiveTeam = { orgId: string; teamId: string };


function resolveAccessTokenContext(params: {
  clientId?: string;
  domain: string;
  env: ReturnType<typeof getEnv>;
  sharedSecret: string;
}): { clientId: string; sharedSecret: string; relyingPartyToken: boolean } {
  const adminDomain = normalizeDomain(getAdminAuthDomain(params.env));
  if (normalizeDomain(params.domain) !== adminDomain) {
    if (!params.clientId) throw new AppError('INTERNAL', 500, 'CLIENT_ID_REQUIRED');
    return {
      clientId: params.clientId,
      sharedSecret: params.sharedSecret,
      relyingPartyToken: true,
    };
  }

  if (!params.env.ADMIN_ACCESS_TOKEN_SECRET) {
    throw new AppError('INTERNAL', 500, 'ADMIN_ACCESS_TOKEN_SECRET_REQUIRED');
  }

  return {
    clientId: `admin:${adminDomain}`,
    sharedSecret: params.env.ADMIN_ACCESS_TOKEN_SECRET,
    relyingPartyToken: false,
  };
}

export type TokenIssuerDeps = TokenDeps & {
  accessTokenTtl?: string;
  authServiceIdentifier?: string;
};

export type IssuedTokenPair = {
  assuranceRef?: string;
  assuranceExpiresAt?: string;
  accessToken: string;
  expiresInSeconds: number;
  refreshToken: string;
  refreshTokenExpiresInSeconds: number;
  firstLogin?: FirstLoginBlock;
  teamInterface?: EntryTeamInterface;
};

export async function issueTokenPairForUser(
  params: {
    config: ClientConfig;
    configUrl: string;
    clientId?: string;
    clientDomainId?: string;
    refreshToken: string;
    refreshTokenExpiresInSeconds: number;
    userId: string;
    includeFirstLogin?: boolean;
    active?: ActiveTeam | null;
    authenticationEvidenceId?: string;
    twoFaCompleted?: boolean;
    /** Pre-resolved exact org context from the same transaction (skips duplicate lookup on refresh). */
    preResolvedOrgContext?: { orgId: string; context: OrgContext | null };
    preloadedAssuranceFamily?: { assuranceId: string; encryptedAssuranceReference: string | null; orgId: string | null; teamId: string | null };
  },
  deps?: TokenIssuerDeps,
): Promise<IssuedTokenPair> {
  const env = getEnv();
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const issuer = deps?.authServiceIdentifier ?? getAuthServiceIdentifier(env);
  const ttl = deps?.accessTokenTtl ?? env.ACCESS_TOKEN_TTL;
  const prisma = deps?.prisma ?? getPrisma();

  const user = await prisma.user.findUnique({
    where: { lifecycleStatus: 'ACTIVE', id: params.userId },
    select: { email: true, tokenVersion: true },
  });
  if (!user) throw new AppError('INTERNAL', 500, 'MISSING_USER');

  const { assuranceId, assuranceConnectionId, assuranceRef, assuranceExpiresAt, assuranceOrgId, assuranceTeamId, globalAccountControl } =
    await resolveTokenFamilyAssurance({ prisma, userId: params.userId, domain: params.config.domain,
      refreshToken: params.refreshToken, sharedSecret, credentialEpoch: user.tokenVersion,
      authenticationEvidenceId: params.authenticationEvidenceId,
      ...(params.preloadedAssuranceFamily ? { preloadedAssuranceFamily: params.preloadedAssuranceFamily } : {}) });
  if (assuranceId && ((assuranceOrgId ?? null) !== (params.active?.orgId ?? assuranceOrgId ?? null) ||
    (assuranceTeamId ?? null) !== (params.active?.teamId ?? null))) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_SESSION_ASSURANCE');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresInSeconds = Math.floor(Math.min(accessTokenExpiresInSeconds(ttl), assuranceExpiresAt === undefined ? Infinity :
    Math.floor(Date.parse(assuranceExpiresAt) / 1000) - nowSeconds));
  if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) throw new AppError('UNAUTHORIZED', 401, 'INVALID_SESSION_ASSURANCE');
  const accessTokenContext = resolveAccessTokenContext({
    domain: params.config.domain, env, clientId: params.clientId, sharedSecret,
  });
  const accessTokenClientId = accessTokenContext.relyingPartyToken
    ? params.clientDomainId ?? normalizeDomain(params.config.domain)
    : accessTokenContext.clientId;
  const boundOrgId = params.active?.orgId ?? assuranceOrgId;
  const teamInterface = params.config.login_flow?.team_interface;
  const settle = <T>(p: Promise<T>) =>
    p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
  const isSameAsAdminDomain =
    normalizeDomain(params.config.domain) === normalizeDomain(getAdminAuthDomain(env));
  const [domainRoleRes, platformSuperRes, activeOrgRes, entryTeamRes] = await Promise.all([
    settle(ensureDomainRoleForUser({ prisma, domain: params.config.domain,
      userId: params.userId, allowBootstrap: globalAccountControl })),
    globalAccountControl && !isSameAsAdminDomain
      ? settle(isPlatformSuperuser({ userId: params.userId, prisma: deps?.adminPrisma ?? prisma, env }))
      : Promise.resolve({ ok: true as const, value: false }),
    boundOrgId
      ? (params.preResolvedOrgContext?.orgId === boundOrgId
          ? Promise.resolve({ ok: true as const, value: params.preResolvedOrgContext.context })
          : settle(getActiveClientOrgContext(
              { userId: params.userId, domain: params.config.domain, orgId: boundOrgId, assuranceId,
                groupsEnabled: params.config.org_features?.groups_enabled },
              { crossProductPrisma: deps?.adminPrisma ?? prisma, env, policyPrisma: deps?.adminPrisma ?? prisma, prisma },
            )))
      : Promise.resolve({ ok: true as const, value: null }),
    settle(assertEntryTeam(params.config, params.active ?? null, deps?.adminPrisma ?? prisma, 'INVALID_REFRESH_TOKEN')),
  ]);
  if (!domainRoleRes.ok) throw domainRoleRes.error;
  const domainRole = domainRoleRes.value;
  if (globalAccountControl && domainRole.role !== 'SUPERUSER' && !platformSuperRes.ok) throw platformSuperRes.error;
  const role = globalAccountControl && (domainRole.role === 'SUPERUSER' || (platformSuperRes.ok && platformSuperRes.value))
    ? 'superuser' : 'user';
  if (!activeOrgRes.ok) throw activeOrgRes.error;
  const activeOrgContext = activeOrgRes.value;
  if (
    params.active &&
    (activeOrgContext?.org_id !== params.active.orgId ||
      !activeOrgContext.teams.includes(params.active.teamId))
  ) {
    // Never sign a caller-supplied/stored active scope merely because it was
    // valid earlier in the flow. The exact product policy and both ACTIVE
    // memberships must still hold at the signing boundary.
    throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  }
  if (!entryTeamRes.ok) throw entryTeamRes.error;

  const org =
    activeOrgContext ??
    (params.config.org_features?.enabled && !assuranceId
      ? await getUserOrgContext(
          {
            userId: params.userId,
            domain: params.config.domain,
            config: params.config,
            assuranceId,
          },
          { env, prisma },
        )
      : null);

  const active =
    params.active && activeOrgContext
      ? { ...params.active, tenantSlug: activeOrgContext.tenant_slug }
      : null;

  const scopedOrg = org && active && teamInterface
    ? { org_id: org.org_id, tenant_slug: org.tenant_slug, org_role: org.org_role,
        teams: [active.teamId], team_roles: Object.fromEntries(Object.entries(org.team_roles).filter(([id]) => id === active.teamId)) }
    : org;
  const accessToken = await signAccessToken({
    userId: params.userId,
    email: requireIdentityEmail(user.email),
    domain: params.config.domain,
    role,
    clientId: accessTokenClientId,
    clientBindingKey: accessTokenContext.relyingPartyToken ? accessTokenContext.clientId : undefined,
    sharedSecret: accessTokenContext.sharedSecret,
    ttl: assuranceExpiresAt === undefined ? ttl : nowSeconds + expiresInSeconds,
    issuer,
    tokenVersion: user.tokenVersion,
    assuranceId,
    assuranceConnectionId,
    org: scopedOrg,
    active,
    relyingPartyToken: accessTokenContext.relyingPartyToken,
    twoFaCompleted: params.twoFaCompleted,
  });

  const firstLogin = params.includeFirstLogin && !teamInterface
    ? ((await buildFirstLoginBlock(
        { userId: params.userId, config: params.config },
        {
          crossProductPrisma: deps?.adminPrisma ?? prisma,
          policyPrisma: deps?.adminPrisma ?? prisma,
          prisma,
        },
      )) ?? undefined)
    : undefined;

  return {
    accessToken,
    expiresInSeconds,
    refreshToken: params.refreshToken,
    refreshTokenExpiresInSeconds: params.refreshTokenExpiresInSeconds,
    firstLogin,
    teamInterface,
    assuranceRef,
    assuranceExpiresAt,
  };
}

export async function exchangeAuthorizationCodeForTokens(
  params: {
    code: string;
    config: ClientConfig;
    configUrl: string;
    redirectUrl: string;
    codeVerifier?: string;
    clientId?: string;
    authenticatedClientDomainId?: string;
  },
  deps?: TokenIssuerDeps,
): Promise<IssuedTokenPair> {
  const env = getEnv();

  if (!env.DATABASE_URL) {
    throw new AppError('INTERNAL', 500, 'DATABASE_DISABLED');
  }

  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const adminPrisma = deps?.adminPrisma ?? deps?.prisma ?? getAdminPrisma();
  const clientId =
    params.clientId ??
    resolveAccessTokenContext({
      domain: params.config.domain,
      env,
      sharedSecret,
    }).clientId;

  return runInTransaction(adminPrisma, async (tx) => {
    await lockTokenIssuanceProductPolicy(
      { clientDomainId: params.authenticatedClientDomainId, domain: params.config.domain },
      { prisma: tx, afterLock: deps?.afterProductTeamPolicyLock },
    );
    const now = deps?.now ? deps.now() : new Date();
    const { userId, rememberMe, twoFaCompleted, orgId, teamId, authenticationEvidenceId } = await consumeAuthorizationCode({
      code: params.code,
      configUrl: params.configUrl,
      domain: params.config.domain,
      redirectUrl: params.redirectUrl,
      codeVerifier: params.codeVerifier,
      now,
      sharedSecret,
      prisma: tx,
      crossProductPrisma: tx,
      policyPrisma: tx,
      afterAuthenticationEpochLock: deps?.afterAuthorizationCodeAuthenticationLock,
      afterActiveScopeLock: deps?.afterActiveTeamLock,
    });

    // Both values must be present to carry an explicit or unambiguously auto-selected team
    // onto the session (design §7 steps 3-4).
    const active: ActiveTeam | null = await resolveAuthorizationCodeTeam(
      { userId, config: params.config, stored: { orgId, teamId } },
      {
        afterTeamLock: deps?.afterRequiredTeamLock,
        env,
        prisma: tx,
        teamPrisma: tx,
      },
    );

    // Re-evaluate the strongest current policy after the exact team is
    // locked/resolved. A policy or enrollment change after interactive auth
    // can invalidate the code, but can never downgrade the required proof.
    await assertAuthorizationTwoFaProof(
      { config: params.config, userId, orgId: active?.orgId, twoFaCompleted },
      { prisma: tx },
    );
    const accessTtl = resolveAccessTokenTtl(params.config, env.ACCESS_TOKEN_TTL);
    const lifetime = resolveRefreshTokenLifetime(params.config, accessTtl,
      resolveRefreshTokenTtlSeconds(params.config, rememberMe), deps?.now?.() ?? new Date());
    const issuedRefreshToken = await issueRefreshToken(
      {
        userId,
        domain: params.config.domain,
        clientId,
        configUrl: params.configUrl,
        orgId: active?.orgId,
        teamId: active?.teamId,
        twoFaCompleted,
      },
      {
        now: () => lifetime.now,
        prisma: tx,
        refreshTokenTtlSeconds: lifetime.ttlSeconds,
        sharedSecret,
      },
    );

    return issueTokenPairForUser(
      {
        userId,
        config: params.config,
        configUrl: params.configUrl,
        clientId,
        clientDomainId: params.authenticatedClientDomainId,
        refreshToken: issuedRefreshToken.refreshToken,
        refreshTokenExpiresInSeconds: issuedRefreshToken.expiresInSeconds,
        includeFirstLogin: true,
        authenticationEvidenceId,
        active,
        twoFaCompleted,
      },
      {
        ...deps,
        prisma: tx,
        adminPrisma: tx,
        accessTokenTtl: accessTtl,
      },
    );
  });
}

export async function exchangeRefreshTokenForTokens(
  params: {
    config: ClientConfig;
    configUrl: string;
    refreshToken: string;
    clientId?: string;
    authenticatedClientDomainId?: string;
  },
  deps?: TokenIssuerDeps,
): Promise<IssuedTokenPair> {
  const env = getEnv();

  if (!env.DATABASE_URL) {
    throw new AppError('INTERNAL', 500, 'DATABASE_DISABLED');
  }

  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const prisma = deps?.prisma ?? getPrisma();
  const adminPrisma = deps?.adminPrisma ?? prisma;
  const clientId =
    params.clientId ??
    resolveAccessTokenContext({
      domain: params.config.domain,
      env,
      sharedSecret,
    }).clientId;

  const exchangeInsideTransaction = async (tx: PrismaClient): Promise<IssuedTokenPair> => {
    await lockTokenIssuanceProductPolicy(
      { clientDomainId: params.authenticatedClientDomainId, domain: params.config.domain },
      { prisma: tx, afterLock: deps?.afterProductTeamPolicyLock },
    );
    const rotatedRefreshToken = await exchangeRefreshToken(
      {
        refreshToken: params.refreshToken,
        domain: params.config.domain,
        clientId,
        configUrl: params.configUrl,
      },
      {
        now: deps?.now,
        prisma: tx,
        sharedSecret,
        beforeFamilyDecision: createRefreshTokenFamilyDecisionLock({
          prisma: tx,
          afterLock: deps?.afterRefreshSessionLock,
        }),
        beforeRotate: createRefreshTokenRotationPolicyGuard({
          prisma: tx,
          now: deps?.now,
          afterTeamLock: deps?.afterActiveTeamLock,
          twoFa: { config: params.config, error: 'INVALID_REFRESH_TOKEN' },
        }),
      },
    );

    // Re-validate the exact selected team on every refresh. Product-bound
    // clients use the same central eligibility policy as the chooser and code
    // exchange; deactivated/removed membership or revoked product policy drops
    // `active` within one access-token TTL.
    const storedScopePresent = Boolean(rotatedRefreshToken.orgId || rotatedRefreshToken.teamId);
    if (!storedScopePresent) {
      const policy = await resolveProductTeamPolicy(
        { domain: params.config.domain },
        { prisma: tx },
      );
      if (requiresExactAuthorizationTeam(params.config, policy)) {
        throw new AppError('UNAUTHORIZED', 401, 'INVALID_REFRESH_TOKEN');
      }
    }
    let active: ActiveTeam | null = null;
    let preResolvedOrgContext: { orgId: string; context: OrgContext | null } | undefined;
    if (storedScopePresent) {
      if (!rotatedRefreshToken.orgId || !rotatedRefreshToken.teamId) {
        throw new AppError('UNAUTHORIZED', 401, 'INVALID_REFRESH_TOKEN');
      }
      const orgContext = await getActiveClientOrgContext(
        {
          userId: rotatedRefreshToken.userId,
          assuranceId: rotatedRefreshToken.assuranceId ?? undefined,
          domain: params.config.domain,
          orgId: rotatedRefreshToken.orgId,
          groupsEnabled: params.config.org_features?.groups_enabled,
        },
        { crossProductPrisma: tx, env, policyPrisma: tx, prisma: tx },
      );
      if (
        orgContext?.org_id !== rotatedRefreshToken.orgId ||
        !orgContext.teams.includes(rotatedRefreshToken.teamId)
      ) {
        // Rotation and this decision share the same admin transaction. Throwing
        // rolls the replacement token back and forces an interactive team
        // selection instead of silently switching or creating a team.
        throw new AppError('UNAUTHORIZED', 401, 'INVALID_REFRESH_TOKEN');
      }
      active = { orgId: rotatedRefreshToken.orgId, teamId: rotatedRefreshToken.teamId };
      preResolvedOrgContext = { orgId: rotatedRefreshToken.orgId, context: orgContext };
    }

    const accessTtl = resolveAccessTokenTtl(params.config, getEnv().ACCESS_TOKEN_TTL);
    return issueTokenPairForUser(
      {
        userId: rotatedRefreshToken.userId, config: params.config, configUrl: params.configUrl,
        clientId, clientDomainId: params.authenticatedClientDomainId,
        refreshToken: rotatedRefreshToken.refreshToken, refreshTokenExpiresInSeconds: rotatedRefreshToken.expiresInSeconds,
        active, twoFaCompleted: rotatedRefreshToken.twoFaCompleted, preResolvedOrgContext,
        ...(rotatedRefreshToken.assuranceId ? { preloadedAssuranceFamily: {
          assuranceId: rotatedRefreshToken.assuranceId,
          encryptedAssuranceReference: rotatedRefreshToken.encryptedAssuranceReference ?? null,
          orgId: rotatedRefreshToken.orgId, teamId: rotatedRefreshToken.teamId,
        } } : {}),
      },
      { ...deps, prisma: tx, adminPrisma: tx, accessTokenTtl: accessTtl },
    );
  };

  // Production passes the BYPASSRLS client here. Keeping the complete refresh decision in
  // one transaction makes policy publication/revocation checks atomic with token rotation.
  return runRefreshTokenExchangeTransaction(adminPrisma, exchangeInsideTransaction);
}
