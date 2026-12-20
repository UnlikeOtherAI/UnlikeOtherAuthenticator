import { assertMailboxCredentialAdmission } from './credential-admission.service.js';
import { randomBytes } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';
import argon2 from 'argon2';
import type { ClientConfig } from './config.service.js';

import { EMAIL_TOKEN_TTL_MS } from '../config/constants.js';
import { getEnv, requireEnv } from '../config/env.js';
import { getPrisma } from '../db/prisma.js';
import { runEnterpriseAuthorityTransaction } from './enterprise-authority-transaction.service.js';
import { AppError } from '../utils/errors.js';
import { generateEmailToken, hashEmailToken } from '../utils/verification-token.js';
import { extractEmailTheme } from './email-theme.service.js';
import { sendPasswordResetEmail } from './email.service.js';
import {
  appendPasswordResetContinuation,
  type PasswordResetContinuation,
} from './password-reset-continuation.service.js';
import { hashPassword } from './password.service.js';
import { revokeAllRefreshTokensForUser } from './refresh-token-revocation.service.js';
import { resolveAdminPasswordIdentity } from './admin-password-identity.service.js';
import { buildUserIdentity } from './user-scope.service.js';
import {
  lockAndReadVerificationTokenEpoch,
  readVerificationTokenEpoch,
} from './verification-token-epoch.service.js';

type ResetPasswordPrisma = Pick<PrismaClient, '$transaction'> & {
  $queryRaw: PrismaClient['$queryRaw'];
  user: Pick<PrismaClient['user'], 'findMany' | 'findUnique' | 'update'>;
  verificationToken: Pick<
    PrismaClient['verificationToken'],
    'create' | 'findUnique' | 'updateMany'
  >;
};

type ResetPasswordDeps = {
  onPasswordReset?: (userKey: string) => void;
  afterRefreshSessionLock?: () => Promise<void>;
  beforeRefreshSessionLock?: () => Promise<void>;
  env?: ReturnType<typeof getEnv>;
  now?: () => Date;
  sharedSecret?: string;
  generateEmailToken?: typeof generateEmailToken;
  hashEmailToken?: typeof hashEmailToken;
  hashPassword?: typeof hashPassword;
  buildUserIdentity?: typeof buildUserIdentity;
  sendPasswordResetEmail?: typeof sendPasswordResetEmail;
  revokeAllRefreshTokensForUser?: typeof revokeAllRefreshTokensForUser;
  consumeAccountFlowTimingBudget?: () => Promise<void>;
  prisma?: ResetPasswordPrisma;
};

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function buildPasswordResetLink(params: {
  baseUrl: string;
  token: string;
  configUrl: string;
  continuation?: PasswordResetContinuation;
}): string {
  const baseUrl = normalizeBaseUrl(params.baseUrl);
  const url = new URL(`${baseUrl}/auth/email/reset-password`);
  url.searchParams.set('token', params.token);
  url.searchParams.set('config_url', params.configUrl);
  appendPasswordResetContinuation(url.searchParams, params.continuation);
  return url.toString();
}

function assertResetTokenValid(params: {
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
  if (params.token.type !== 'PASSWORD_RESET') {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN_TYPE');
  }

  if (params.token.configUrl !== params.configUrl) {
    // Token is bound to the original config URL to avoid cross-client replay.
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
 * Brief 11: equalize CPU/IO between the user-exists and user-missing branches so the
 * response time does not leak account existence. Argon2id is the heaviest single step
 * in the exists branch (password+email pipeline) — matching it within an order of
 * magnitude is enough to defeat a network-side timing attacker. Result is discarded.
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

export async function requestPasswordReset(
  params: {
    email: string;
    config: ClientConfig;
    configUrl: string;
    continuation?: PasswordResetContinuation;
  },
  deps?: ResetPasswordDeps,
): Promise<void> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) return;
  if (!params.config.enabled_auth_methods.includes('email_password')) {
    await (deps?.consumeAccountFlowTimingBudget ?? consumeAccountFlowTimingBudget)();
    return;
  }

  const identityBuilder = deps?.buildUserIdentity ?? buildUserIdentity;
  const scoped = identityBuilder({
    userScope: params.config.user_scope,
    email: params.email,
    domain: params.config.domain,
  });

  const prisma = deps?.prisma ?? (getPrisma() as unknown as ResetPasswordPrisma);
  const { email } = scoped;
  const admin = await resolveAdminPasswordIdentity(prisma, params.config, params.configUrl, email);
  const { userKey, domain } = admin ?? scoped;
  const existing = await prisma.user.findUnique({
    where: {
      lifecycleStatus: 'ACTIVE', userKey,
      ...(admin && { id: admin.id, email, domainRoles: { some: { domain: params.config.domain, role: 'SUPERUSER' } } }),
    },
    select: { id: true, tokenVersion: true },
  });

  // Brief 11: no email enumeration. If the user doesn't exist, do nothing visible —
  // but burn comparable CPU so the response time doesn't reveal account presence.
  // The Argon2id cost approximates the hash-password+email work the exists branch
  // performs; we never persist a token or send mail in this path.
  if (!existing) {
    await (deps?.consumeAccountFlowTimingBudget ?? consumeAccountFlowTimingBudget)();
    return;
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
      type: 'PASSWORD_RESET',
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

  const theme = extractEmailTheme(params.config);
  const link = buildPasswordResetLink({
    baseUrl,
    token,
    configUrl: params.configUrl,
    continuation: params.continuation,
  });
  await (deps?.sendPasswordResetEmail ?? sendPasswordResetEmail)({ to: email, link, theme });
}

export async function validatePasswordResetToken(
  params: {
    token: string;
    configUrl: string;
    config: ClientConfig;
  },
  deps?: { prisma?: ResetPasswordPrisma },
): Promise<void> {
  if (!params.config.enabled_auth_methods.includes('email_password')) {
    throw new AppError('FORBIDDEN', 403, 'AUTH_METHOD_DISABLED');
  }
  const env = getEnv();
  if (!env.DATABASE_URL) {
    throw new AppError('INTERNAL', 500, 'DATABASE_DISABLED');
  }

  const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
  const tokenHash = hashEmailToken(params.token, SHARED_SECRET);

  const prisma = deps?.prisma ?? (getPrisma() as unknown as ResetPasswordPrisma);
  const row = await prisma.verificationToken.findUnique({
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

  if (!row) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
  }

  assertResetTokenValid({ token: row, configUrl: params.configUrl, now: new Date() });
  const epoch = await readVerificationTokenEpoch(prisma, row);
  if (epoch?.kind !== 'user') {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
  }
}

export async function resetPasswordWithToken(
  params: { token: string; password: string; config: ClientConfig; configUrl: string },
  deps?: ResetPasswordDeps,
): Promise<{ userId: string }> {
  if (!params.config.enabled_auth_methods.includes('email_password')) {
    throw new AppError('FORBIDDEN', 403, 'AUTH_METHOD_DISABLED');
  }
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) {
    throw new AppError('INTERNAL', 500, 'DATABASE_DISABLED');
  }

  const prisma = deps?.prisma ?? (getPrisma() as unknown as ResetPasswordPrisma);
  const readNow = deps?.now ?? (() => new Date());
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const tokenHash = (deps?.hashEmailToken ?? hashEmailToken)(params.token, sharedSecret);
  const passwordHash = await (deps?.hashPassword ?? hashPassword)(params.password);

  const result = await runEnterpriseAuthorityTransaction(prisma as unknown as PrismaClient, async (tx) => {
    const tokenRow = await tx.verificationToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        type: true,
        email: true,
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
    assertResetTokenValid({
      token: tokenRow,
      configUrl: params.configUrl,
      now: decisionNow,
    });

    await assertMailboxCredentialAdmission(epoch.userId, tx);
    await tx.user.update({
      where: { id: epoch.userId },
      data: { passwordHash },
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

    return { userId: epoch.userId, userKey: tokenRow.userKey, email: tokenRow.email };
  });

  // A rolled-back reset must leave the password failure counter intact.
  deps?.onPasswordReset?.(result.userKey);
  if (result.email) {
    const identityBuilder = deps?.buildUserIdentity ?? buildUserIdentity;
    const scoped = identityBuilder({
      userScope: params.config.user_scope,
      email: result.email,
      domain: params.config.domain,
    });
    if (scoped.userKey !== result.userKey) {
      deps?.onPasswordReset?.(scoped.userKey);
    }
  }
  return { userId: result.userId };
}
