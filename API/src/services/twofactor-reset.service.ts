import { randomBytes } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';
import argon2 from 'argon2';
import type { ClientConfig } from './config.service.js';

import { EMAIL_TOKEN_TTL_MS } from '../config/constants.js';
import { getEnv, requireEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { runEnterpriseAuthorityTransaction } from './enterprise-authority-transaction.service.js';
import { AppError, isAppError } from '../utils/errors.js';
import { generateEmailToken, hashEmailToken } from '../utils/verification-token.js';
import { assertMailboxCredentialAdmission } from './credential-admission.service.js';
import { sendTwoFaResetEmail } from './email.service.js';
import { revokeAllRefreshTokensForUser } from './refresh-token-revocation.service.js';
import { resolveAdminPasswordIdentity } from './admin-password-identity.service.js';
import { buildUserIdentity } from './user-scope.service.js';
import { lockAndReadVerificationTokenEpoch } from './verification-token-epoch.service.js';

type TwoFaResetRequestPrisma = {
  user: Pick<PrismaClient['user'], 'findMany' | 'findUnique'>;
  verificationToken: Pick<PrismaClient['verificationToken'], 'create'>;
  externalIdentity?: Pick<PrismaClient['externalIdentity'], 'findFirst'>;
  organisationEmailDomain?: Pick<PrismaClient['organisationEmailDomain'], 'findFirst'>;
};

type TwoFaResetConsumePrisma = Pick<PrismaClient, '$transaction'> & {
  $queryRaw: PrismaClient['$queryRaw'];
  user: Pick<PrismaClient['user'], 'findUnique' | 'update'>;
  verificationToken: Pick<PrismaClient['verificationToken'], 'findUnique' | 'updateMany'>;
  externalIdentity?: Pick<PrismaClient['externalIdentity'], 'findFirst'>;
  organisationEmailDomain?: Pick<PrismaClient['organisationEmailDomain'], 'findFirst'>;
};

type TwoFaResetDeps = {
  afterRefreshSessionLock?: () => Promise<void>;
  beforeRefreshSessionLock?: () => Promise<void>;
  env?: ReturnType<typeof getEnv>;
  now?: () => Date;
  sharedSecret?: string;
  generateEmailToken?: typeof generateEmailToken;
  hashEmailToken?: typeof hashEmailToken;
  sendTwoFaResetEmail?: typeof sendTwoFaResetEmail;
  revokeAllRefreshTokensForUser?: typeof revokeAllRefreshTokensForUser;
  consumeAccountFlowTimingBudget?: () => Promise<void>;
  prisma?: TwoFaResetRequestPrisma & TwoFaResetConsumePrisma;
};

/**
 * Brief 11: equalize CPU/IO between the user-exists and user-missing branches so the
 * response time does not leak account existence. Argon2id is the heaviest single step
 * in the exists branch (HMAC + verificationToken.create + email send); matching its
 * cost within an order of magnitude is enough to defeat a network-side timing attacker.
 * Result is discarded.
 */
async function consumeAccountFlowTimingBudget(): Promise<void> {
  try {
    await argon2.hash(randomBytes(16).toString('hex'), {
      type: argon2.argon2id,
      timeCost: 3,
      memoryCost: 2 ** 15,
      parallelism: 1,
      hashLength: 32,
    });
  } catch {
    // Never let a timing-equalisation failure surface as an account-flow error.
  }
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function buildTwoFaResetLink(params: {
  baseUrl: string;
  token: string;
  configUrl: string;
}): string {
  const baseUrl = normalizeBaseUrl(params.baseUrl);
  const url = new URL(`${baseUrl}/auth/email/twofa-reset`);
  url.searchParams.set('token', params.token);
  url.searchParams.set('config_url', params.configUrl);
  return url.toString();
}

function assertTwoFaResetTokenValid(params: {
  token: Prisma.VerificationTokenGetPayload<{
    select: {
      id: true;
      type: true;
      userKey: true;
      configUrl: true;
      expiresAt: true;
      usedAt: true;
    };
  }>;
  configUrl: string;
  now: Date;
}): void {
  if (params.token.type !== 'TWOFA_RESET') {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN_TYPE');
  }

  if (params.token.configUrl !== params.configUrl) {
    // Bind token to the original config URL to avoid cross-client replay.
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN_CONFIG_URL');
  }

  if (params.token.usedAt) {
    throw new AppError('BAD_REQUEST', 400, 'TOKEN_ALREADY_USED');
  }

  if (params.token.expiresAt.getTime() <= params.now.getTime()) {
    throw new AppError('BAD_REQUEST', 400, 'TOKEN_EXPIRED');
  }
}

/**
 * Brief 22.9 / Phase 8.8: email-based 2FA reset (no backup codes, no admin override).
 *
 * This issues a one-time, time-limited email token that can be used to disable 2FA on the account.
 * Must not enumerate whether the email exists (caller should always return a generic response).
 */
export async function requestTwoFaReset(
  params: { email: string; config: ClientConfig; configUrl: string },
  deps?: TwoFaResetDeps,
): Promise<void> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) return;

  const scoped = buildUserIdentity({
    userScope: params.config.user_scope,
    email: params.email,
    domain: params.config.domain,
  });

  // This pre-context account-recovery path must use the BYPASSRLS client. A global user can have
  // refresh families on sibling product domains, and the request path has no tenant transaction.
  const prisma = deps?.prisma ?? (getAdminPrisma() as unknown as TwoFaResetRequestPrisma);
  const { email } = scoped;
  const admin = await resolveAdminPasswordIdentity(prisma, params.config, params.configUrl, email);
  const { userKey, domain } = admin ?? scoped;
  const existing = await prisma.user.findUnique({
    where: {
      lifecycleStatus: 'ACTIVE', userKey,
      ...(admin && { id: admin.id, email, domainRoles: { some: { domain: params.config.domain, role: 'SUPERUSER' } } }),
    },
    select: { id: true, tokenVersion: true, twoFaEnabled: true },
  });

  // No enumeration: if missing or 2FA isn't enabled, do nothing visible — but burn
  // comparable CPU so the response time doesn't reveal account/2FA state.
  if (!existing || !existing.twoFaEnabled) {
    await (deps?.consumeAccountFlowTimingBudget ?? consumeAccountFlowTimingBudget)();
    return;
  }

  // Managed enterprise identities cannot reset their independent personal factor via mailbox
  // control (Docs/Auth/enterprise-sso.md). Suppress token issuance silently with equalized timing.
  if (prisma.externalIdentity && prisma.organisationEmailDomain) {
    try {
      await assertMailboxCredentialAdmission(existing.id, {
        externalIdentity: prisma.externalIdentity,
        organisationEmailDomain: prisma.organisationEmailDomain,
        user: prisma.user,
      });
    } catch (err) {
      if (isAppError(err) && err.message === 'INDEPENDENT_REAUTH_REQUIRED') {
        await (deps?.consumeAccountFlowTimingBudget ?? consumeAccountFlowTimingBudget)();
        return;
      }
      throw err;
    }
  }

  const token = deps?.generateEmailToken ? deps.generateEmailToken() : generateEmailToken();
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const tokenHash = deps?.hashEmailToken
    ? deps.hashEmailToken(token, sharedSecret)
    : hashEmailToken(token, sharedSecret);

  const now = deps?.now ? deps.now() : new Date();
  const expiresAt = new Date(now.getTime() + EMAIL_TOKEN_TTL_MS);

  await prisma.verificationToken.create({
    data: {
      type: 'TWOFA_RESET',
      email,
      userKey,
      domain,
      configUrl: params.configUrl,
      tokenHash,
      expiresAt,
      userId: existing.id,
      tokenVersion: existing.tokenVersion,
    },
  });

  const baseUrl = env.PUBLIC_BASE_URL
    ? normalizeBaseUrl(env.PUBLIC_BASE_URL)
    : `http://${env.HOST}:${env.PORT}`;

  const link = buildTwoFaResetLink({ baseUrl, token, configUrl: params.configUrl });
  await (deps?.sendTwoFaResetEmail ?? sendTwoFaResetEmail)({ to: email, link });
}

/**
 * Consumes a TWOFA_RESET token and disables 2FA on the user.
 *
 * This is the only recovery path per brief 22.9.
 */
export async function resetTwoFaWithToken(
  params: { token: string; configUrl: string; config: ClientConfig },
  deps?: TwoFaResetDeps,
): Promise<{ userId: string }> {
  void params.config; // configVerifier already validates config + domain integrity.
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) {
    throw new AppError('INTERNAL', 500, 'DATABASE_DISABLED');
  }

  // Fail safe to BYPASSRLS even if a future route forgets explicit dependency injection: reset
  // revokes every family for the exact user, including rows hidden from uoa_app by domain RLS.
  const prisma = deps?.prisma ?? (getAdminPrisma() as unknown as TwoFaResetConsumePrisma);
  const readNow = deps?.now ?? (() => new Date());
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const tokenHash = (deps?.hashEmailToken ?? hashEmailToken)(params.token, sharedSecret);

  const result = await runEnterpriseAuthorityTransaction(prisma as unknown as PrismaClient, async (tx) => {
    const tokenRow = await tx.verificationToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        type: true,
        userKey: true,
        userId: true,
        tokenVersion: true,
        configUrl: true,
        expiresAt: true,
        usedAt: true,
      },
    });

    if (!tokenRow) {
      throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
    }

    await deps?.beforeRefreshSessionLock?.();
    const epoch = await lockAndReadVerificationTokenEpoch(
      tx,
      tokenRow,
      deps?.afterRefreshSessionLock,
    );
    if (epoch?.kind !== 'user') {
      throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
    }
    const decisionNow = readNow();
    assertTwoFaResetTokenValid({
      token: tokenRow,
      configUrl: params.configUrl,
      now: decisionNow,
    });

    await assertMailboxCredentialAdmission(epoch.userId, tx);
    await tx.user.update({
      where: { id: epoch.userId },
      data: {
        twoFaEnabled: false,
        twoFaSecret: null,
        twoFaLastAcceptedCounter: null,
      },
      select: { id: true },
    });

    const updated = await tx.verificationToken.updateMany({
      where: {
        id: tokenRow.id,
        tokenVersion: epoch.credentialEpoch,
        userId: epoch.userId,
        usedAt: null,
        expiresAt: { gt: decisionNow },
      },
      data: {
        usedAt: decisionNow,
      },
    });

    if (updated.count !== 1) {
      throw new AppError('BAD_REQUEST', 400, 'TOKEN_ALREADY_USED');
    }

    await (deps?.revokeAllRefreshTokensForUser ?? revokeAllRefreshTokensForUser)(epoch.userId, {
      now: () => decisionNow,
      prisma: tx,
    });

    return { userId: epoch.userId };
  });

  return result;
}
