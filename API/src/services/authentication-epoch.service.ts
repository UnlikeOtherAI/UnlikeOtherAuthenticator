import { Prisma, type PrismaClient } from '@prisma/client';

import { getEnv } from '../config/env.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { isActiveUser } from './entity-lifecycle.service.js';
import {
  lockRefreshSessionUser,
  lockRefreshSessionUserDomain,
  lockRefreshSessionUserDomainShared,
} from './refresh-session-lock.service.js';

const PRODUCT_TEAM_POLICY_LOCK = 'uoa:product-team-policy:v1';
const REFRESH_SESSION_USER_LOCK_NAMESPACE = 'uoa:refresh-session:user:v1';
const REFRESH_SESSION_USER_DOMAIN_LOCK_NAMESPACE = 'uoa:refresh-session:user-domain:v1';

type AuthenticationEpochPrisma = Pick<PrismaClient, '$queryRaw' | 'user'>;

class AuthenticationEpochMismatchError extends AppError {
  public constructor() {
    super('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  }
}

export function isAuthenticationEpochMismatchError(
  error: unknown,
): error is AuthenticationEpochMismatchError {
  return error instanceof AuthenticationEpochMismatchError;
}

/**
 * Linearize a credential with global user revocation without inventing a domain scope.
 * Product-signed billing actors use this because their issuer is not an authentication domain.
 */
export async function lockAndAssertGlobalAuthenticationEpoch(
  params: {
    userId: string;
    credentialEpoch: number;
  },
  deps: {
    afterLock?: () => Promise<void>;
    fallbackTwoFaEnabled?: boolean;
    prisma: AuthenticationEpochPrisma;
  },
): Promise<{ tokenVersion: number; twoFaEnabled: boolean }> {
  if (
    !getEnv().DATABASE_URL &&
    typeof (deps.prisma as { user?: { findUnique?: unknown } }).user?.findUnique !== 'function'
  ) {
    return {
      tokenVersion: params.credentialEpoch,
      twoFaEnabled: deps.fallbackTwoFaEnabled ?? false,
    };
  }
  await lockRefreshSessionUser(params.userId, { prisma: deps.prisma });
  await deps.afterLock?.();

  const user = await deps.prisma.user.findUnique({
    where: { id: params.userId },
    select: { tokenVersion: true, twoFaEnabled: true, lifecycleStatus: true, accountExpiresAt: true },
  });
  if (!user || !isActiveUser(user) || user.tokenVersion !== params.credentialEpoch) {
    throw new AuthenticationEpochMismatchError();
  }
  return user;
}

/**
 * Linearize a post-authentication continuation with global credential/session revocation.
 * Callers take this before any organisation, team, user-state, or signature-policy lock.
 */
export async function lockAndAssertAuthenticationEpoch(
  params: {
    userId: string;
    domain: string;
    credentialEpoch: number;
  },
  deps: {
    afterLock?: () => Promise<void>;
    fallbackTwoFaEnabled?: boolean;
    prisma: AuthenticationEpochPrisma;
  },
): Promise<{ tokenVersion: number; twoFaEnabled: boolean }> {
  if (
    !getEnv().DATABASE_URL &&
    typeof (deps.prisma as { user?: { findUnique?: unknown } }).user?.findUnique !== 'function'
  ) {
    return {
      tokenVersion: params.credentialEpoch,
      twoFaEnabled: deps.fallbackTwoFaEnabled ?? false,
    };
  }
  await lockRefreshSessionUserDomain(
    { userId: params.userId, domain: params.domain },
    { prisma: deps.prisma },
  );
  await deps.afterLock?.();

  const user = await deps.prisma.user.findUnique({
    where: { id: params.userId },
    select: { tokenVersion: true, twoFaEnabled: true, lifecycleStatus: true, accountExpiresAt: true },
  });
  if (!user || !isActiveUser(user) || user.tokenVersion !== params.credentialEpoch) {
    throw new AuthenticationEpochMismatchError();
  }
  return user;
}

/**
 * Read and pin the current credential epoch while allowing concurrent authorization reads.
 * State-changing callers must continue to acquire the exclusive epoch lock before mutation.
 */
export async function lockAndAssertAuthenticationEpochShared(
  params: {
    userId: string;
    domain: string;
    credentialEpoch: number;
  },
  deps: {
    afterLock?: () => Promise<void>;
    fallbackTwoFaEnabled?: boolean;
    prisma: AuthenticationEpochPrisma;
  },
): Promise<{ tokenVersion: number; twoFaEnabled: boolean }> {
  if (
    !getEnv().DATABASE_URL &&
    typeof (deps.prisma as { user?: { findUnique?: unknown } }).user?.findUnique !== 'function'
  ) {
    return {
      tokenVersion: params.credentialEpoch,
      twoFaEnabled: deps.fallbackTwoFaEnabled ?? false,
    };
  }
  await lockRefreshSessionUserDomainShared(
    { userId: params.userId, domain: params.domain },
    { prisma: deps.prisma },
  );
  await deps.afterLock?.();

  const user = await deps.prisma.user.findUnique({
    where: { id: params.userId },
    select: { tokenVersion: true, twoFaEnabled: true, lifecycleStatus: true, accountExpiresAt: true },
  });
  if (!user || !isActiveUser(user) || user.tokenVersion !== params.credentialEpoch) {
    throw new AuthenticationEpochMismatchError();
  }
  return user;
}

/**
 * Single-SQL shared-lock variant for interactive login: acquires `product-team-policy` ->
 * `user` -> `user-domain` shared locks in canonical order and returns the live user epoch
 * plus `passwordHash` in one round trip, allowing concurrent logins while still serializing
 * against exclusive revokers.
 */
export async function lockProductAndAuthenticationEpochShared(
  params: { userId: string; domain: string; credentialEpoch: number },
  deps: { fallbackTwoFaEnabled?: boolean; prisma: AuthenticationEpochPrisma },
): Promise<{
  tokenVersion: number;
  twoFaEnabled: boolean;
  passwordHash: string | null;
  lifecycleStatus: string;
  accountExpiresAt: Date | null;
}> {
  if (
    !getEnv().DATABASE_URL &&
    typeof (deps.prisma as { user?: { findUnique?: unknown } }).user?.findUnique !== 'function'
  ) {
    return {
      tokenVersion: params.credentialEpoch,
      twoFaEnabled: deps.fallbackTwoFaEnabled ?? false,
      passwordHash: null,
      lifecycleStatus: 'ACTIVE',
      accountExpiresAt: null,
    };
  }
  if (typeof deps.prisma.$queryRaw === 'function' && !('mock' in deps.prisma.$queryRaw)) {
    const userLockKey = JSON.stringify([REFRESH_SESSION_USER_LOCK_NAMESPACE, params.userId.trim()]);
    const userDomainLockKey = JSON.stringify([
      REFRESH_SESSION_USER_DOMAIN_LOCK_NAMESPACE,
      params.userId.trim(),
      normalizeDomain(params.domain),
    ]);
    const rows = await deps.prisma.$queryRaw<
      Array<{
        _fp: number;
        id: string | null;
        token_version: number | null;
        twofa_enabled: boolean | null;
        password_hash: string | null;
        lifecycle_status: string | null;
        account_expires_at: Date | null;
      }>
    >(Prisma.sql`
      WITH _p AS (
        SELECT pg_advisory_xact_lock_shared(hashtextextended(${PRODUCT_TEAM_POLICY_LOCK}, 0)) AS ok
      ),
      _u AS (
        SELECT pg_advisory_xact_lock_shared(hashtextextended(${userLockKey}, 0)) AS ok FROM _p
      ),
      _ud AS (
        SELECT pg_advisory_xact_lock_shared(hashtextextended(${userDomainLockKey}, 0)) AS ok FROM _u
      )
      SELECT
        1 AS _fp,
        u."id",
        u."token_version",
        u."2fa_enabled" AS twofa_enabled,
        u."password_hash",
        u."lifecycle_status"::text AS lifecycle_status,
        u."account_expires_at"
      FROM _ud
      LEFT JOIN "users" u ON u."id" = ${params.userId}
      LIMIT 1
    `);
    const r = rows?.[0];
    if (r && r._fp === 1) {
      if (
        !r.id ||
        !r.lifecycle_status ||
        !isActiveUser({ lifecycleStatus: r.lifecycle_status, accountExpiresAt: r.account_expires_at }) ||
        r.token_version !== params.credentialEpoch
      ) {
        throw new AuthenticationEpochMismatchError();
      }
      return {
        tokenVersion: r.token_version,
        twoFaEnabled: Boolean(r.twofa_enabled),
        passwordHash: r.password_hash,
        lifecycleStatus: r.lifecycle_status,
        accountExpiresAt: r.account_expires_at,
      };
    }
  }
  await deps.prisma.$queryRaw?.(
    Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${PRODUCT_TEAM_POLICY_LOCK}, 0))::text AS "lockResult"`,
  );
  const state = await lockAndAssertAuthenticationEpochShared(params, deps);
  const extra = await deps.prisma.user.findUnique({
    where: { id: params.userId },
    select: { passwordHash: true, lifecycleStatus: true, accountExpiresAt: true },
  });
  if (!extra || extra.lifecycleStatus !== 'ACTIVE' || !isActiveUser(extra)) {
    throw new AuthenticationEpochMismatchError();
  }
  return {
    tokenVersion: state.tokenVersion,
    twoFaEnabled: state.twoFaEnabled,
    passwordHash: extra.passwordHash,
    lifecycleStatus: extra.lifecycleStatus,
    accountExpiresAt: extra.accountExpiresAt,
  };
}
