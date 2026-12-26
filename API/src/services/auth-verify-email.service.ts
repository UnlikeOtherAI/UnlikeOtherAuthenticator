import { runInTransaction } from '../db/tenant-context.js';
import { assertMailboxCredentialAdmission } from './credential-admission.service.js';
import { requireIdentityEmail } from './entity-lifecycle.service.js';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { ClientConfig } from './config.service.js';

import { getAdminAuthDomain, getEnv, requireEnv } from '../config/env.js';
import { getPrisma } from '../db/prisma.js';
import { runEnterpriseAuthorityTransaction } from './enterprise-authority-transaction.service.js';
import { getAppLogger } from '../utils/app-logger.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { hashEmailToken } from '../utils/verification-token.js';
import { assertNotBannedAtLogin } from './ban-policy.service.js';
import { assertEmailDomainAllowedForLogin } from './login-domain-policy.service.js';
import { hashPassword } from './password.service.js';
import { ensureDomainRoleForUser, isAdminSuperuserBootstrap } from './domain-role.service.js';
import { isEmailAuthMethodAllowed, isNewUserEmailRegistrationAllowed } from './auth-register.service.js';
import { placeUserInConfiguredOrganisation } from './org-placement.service.js';
import { revokeAllRefreshTokensForUser } from './refresh-token-revocation.service.js';
import { lockProductTeamPolicyShared } from './product-team-policy-lock.service.js';
import { acceptTeamInviteWithinTransaction } from './team-invite.service.js';
import {
  lockAndReadVerificationTokenEpoch,
  readVerificationTokenEpoch,
} from './verification-token-epoch.service.js';

type VerifyEmailPrisma = PrismaClient;

export type VerifyEmailDeps = {
  afterRefreshSessionLock?: () => Promise<void>;
  beforeRefreshSessionLock?: () => Promise<void>;
  env?: ReturnType<typeof getEnv>;
  now?: () => Date;
  sharedSecret?: string;
  hashEmailToken?: typeof hashEmailToken;
  hashPassword?: typeof hashPassword;
  prisma?: VerifyEmailPrisma;
  placeUserInConfiguredOrganisation?: typeof placeUserInConfiguredOrganisation;
  acceptTeamInviteWithinTransaction?: typeof acceptTeamInviteWithinTransaction;
  revokeAllRefreshTokensForUser?: typeof revokeAllRefreshTokensForUser;
};

type VerifyEmailTokenRow = Prisma.VerificationTokenGetPayload<{
  select: {
    id: true;
    type: true;
    userKey: true;
    email: true;
    domain: true;
    configUrl: true;
    userId: true;
    tokenVersion: true;
    teamInviteId: true;
    expiresAt: true;
    usedAt: true;
  };
}>;

export type VerifyEmailTokenType = 'LOGIN_LINK' | 'VERIFY_EMAIL_SET_PASSWORD' | 'VERIFY_EMAIL';

export type AcceptedEmailInviteTeam = {
  inviteId: string;
  orgId: string;
  teamId: string;
};

export type VerifyEmailResult = {
  userId: string;
  credentialEpoch: number;
  type: VerifyEmailTokenType;
  twoFaEnabled: boolean;
  acceptedInvite: AcceptedEmailInviteTeam | null;
};

function assertVerifyEmailTokenType(
  type: VerifyEmailTokenRow['type'],
): asserts type is VerifyEmailTokenType {
  if (type !== 'LOGIN_LINK' && type !== 'VERIFY_EMAIL_SET_PASSWORD' && type !== 'VERIFY_EMAIL') {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN_TYPE');
  }
}

function assertTokenValid(params: {
  token: VerifyEmailTokenRow;
  configUrl: string;
  now: Date;
}): VerifyEmailTokenType {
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

  assertVerifyEmailTokenType(params.token.type);
  return params.token.type;
}

export async function validateVerifyEmailToken(
  params: {
    token: string;
    configUrl: string;
    config: ClientConfig;
  },
  deps?: { prisma?: VerifyEmailPrisma },
): Promise<VerifyEmailTokenType> {
  void params.config; // Included for future-proofing; configVerifier already validates domain integrity.
  const env = getEnv();

  if (!env.DATABASE_URL) {
    throw new AppError('INTERNAL', 500, 'DATABASE_DISABLED');
  }

  const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
  const tokenHash = hashEmailToken(params.token, SHARED_SECRET);

  const prisma = deps?.prisma ?? (getPrisma() as unknown as VerifyEmailPrisma);
  const row = await prisma.verificationToken.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      type: true,
      userKey: true,
      email: true,
      domain: true,
      configUrl: true,
      userId: true,
      tokenVersion: true,
      teamInviteId: true,
      expiresAt: true,
      usedAt: true,
    },
  });

  if (!row) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
  }

  const type = assertTokenValid({ token: row, configUrl: params.configUrl, now: new Date() });
  if (!(await readVerificationTokenEpoch(prisma, row))) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
  }
  return type;
}

/** F6: an optional self-declared display name, normalized the one way the API accepts it. */
function normalizeProvidedName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  return trimmed ? trimmed.slice(0, 120) : undefined;
}

export async function verifyEmailToken(
  params: {
    token: string;
    password?: string;
    /**
     * F6: an optional name the person typed on the registration or set-password screen.
     * Stored only while their own name is still blank, so it can never overwrite an
     * established profile name, and an invitation's `inviteName` stays the fallback.
     */
    name?: string;
    requestAccess?: boolean;
    configUrl: string;
    config: ClientConfig;
  },
  deps?: VerifyEmailDeps,
): Promise<VerifyEmailResult> {
  const env = deps?.env ?? getEnv();

  if (!env.DATABASE_URL) {
    throw new AppError('INTERNAL', 500, 'DATABASE_DISABLED');
  }

  const prisma = deps?.prisma ?? (getPrisma() as unknown as VerifyEmailPrisma);
  const readNow = deps?.now ?? (() => new Date());
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const tokenHash = (deps?.hashEmailToken ?? hashEmailToken)(params.token, sharedSecret);
  const hashPasswordFn = deps?.hashPassword ?? hashPassword;

  // Token consumption + user creation/update must be atomic to enforce one-time use.
  const run = params.password === undefined ? runInTransaction : runEnterpriseAuthorityTransaction;
  const consumed = await run(prisma, async (tx) => {
    await lockProductTeamPolicyShared(tx);
    const tokenRow = await tx.verificationToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        type: true,
        userKey: true,
        email: true,
        domain: true,
        configUrl: true,
        userId: true,
        tokenVersion: true,
        teamInviteId: true,
        expiresAt: true,
        usedAt: true,
      },
    });

    if (!tokenRow) {
      throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
    }

    if (tokenRow.userId) {
      await deps?.beforeRefreshSessionLock?.();
    }
    const epoch = await lockAndReadVerificationTokenEpoch(
      tx,
      tokenRow,
      tokenRow.userId ? deps?.afterRefreshSessionLock : undefined,
    );
    if (!epoch) {
      throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
    }
    const decisionNow = readNow();
    const type = assertTokenValid({
      token: tokenRow,
      configUrl: params.configUrl,
      now: decisionNow,
    });
    if (!tokenRow.teamInviteId) {
      if (type === 'VERIFY_EMAIL_SET_PASSWORD' && !params.config.enabled_auth_methods.includes('email_password')) {
        throw new AppError('FORBIDDEN', 403, 'AUTH_METHOD_DISABLED');
      }
      if ((type === 'LOGIN_LINK' || type === 'VERIFY_EMAIL') && !isEmailAuthMethodAllowed(params.config)) {
        throw new AppError('FORBIDDEN', 403, 'AUTH_METHOD_DISABLED');
      }
      if (epoch.kind !== 'user') {
        const adminDomain = normalizeDomain(params.config.domain) === normalizeDomain(getAdminAuthDomain(env));
        const adminBootstrap = adminDomain && params.config.enabled_auth_methods.includes('email_password')
          ? await isAdminSuperuserBootstrap({ env, prisma: tx, domain: params.config.domain, email: tokenRow.email })
          : false;
        if (!adminBootstrap && !isNewUserEmailRegistrationAllowed({
          email: tokenRow.email, config: params.config, requestAccess: params.requestAccess, adminDomain,
        })) {
          throw new AppError('FORBIDDEN', 403, 'REGISTRATION_DISABLED');
        }
      }
    }

    let userId: string;
    let createdUser = false;
    // True only when this call wrote a new passwordHash onto a pre-existing user
    // (i.e. social-login / passwordless account adding a password). New users have
    // no pre-existing sessions to revoke.
    let setPasswordOnExistingUser = false;
    if (type === 'LOGIN_LINK') {
      // LOGIN_LINK proves possession of an existing account's mailbox; it must never
      // degrade into registration. Resolve only the user bound when the token was
      // minted, and fail closed if that account was deleted or its identity changed.
      if (epoch.kind !== 'user') {
        throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
      }
      const existingUser = await tx.user.findUnique({
        where: { lifecycleStatus: 'ACTIVE', id: epoch.userId },
        select: { id: true, userKey: true, email: true, domain: true },
      });
      if (
        !existingUser ||
        existingUser.userKey !== tokenRow.userKey ||
        requireIdentityEmail(existingUser.email).toLowerCase() !== tokenRow.email.toLowerCase() ||
        existingUser.domain !== tokenRow.domain
      ) {
        throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
      }
      userId = existingUser.id;
    } else if (type === 'VERIFY_EMAIL_SET_PASSWORD') {
      if (!params.password) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_PASSWORD');
      }

      const passwordHash = await hashPasswordFn(params.password);
      const existingUser =
        epoch.kind === 'user'
          ? await tx.user.findUnique({
              where: { lifecycleStatus: 'ACTIVE', id: epoch.userId },
              select: { id: true, passwordHash: true, userKey: true },
            })
          : null;

      if (epoch.kind === 'user' && (!existingUser || existingUser.userKey !== tokenRow.userKey)) {
        throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
      }
      if (existingUser?.passwordHash) {
        // A verify-email token must never be usable to reset an established account password.
        throw new AppError('BAD_REQUEST', 400, 'USER_ALREADY_HAS_PASSWORD');
      }

      if (existingUser) {
        await assertMailboxCredentialAdmission(existingUser.id, tx);
        const updated = await tx.user.updateMany({
          where: {
            id: existingUser.id,
            userKey: tokenRow.userKey,
            passwordHash: null,
          },
          data: {
            // Keep identity stable; updating these is safe and makes the record consistent.
            email: tokenRow.email,
            domain: tokenRow.domain,
            passwordHash,
          },
        });
        if (updated.count !== 1) {
          throw new AppError('BAD_REQUEST', 400, 'USER_ALREADY_HAS_PASSWORD');
        }
        userId = existingUser.id;
        setPasswordOnExistingUser = true;
      } else {
        const created = await tx.user.create({
          data: {
            email: tokenRow.email,
            userKey: tokenRow.userKey,
            domain: tokenRow.domain,
            passwordHash,
          },
          select: { id: true },
        });
        userId = created.id;
        createdUser = true;
      }
    } else {
      if (epoch.kind === 'user') {
        userId = epoch.userId;
      } else {
        const created = await tx.user.create({
          data: {
            email: tokenRow.email,
            userKey: tokenRow.userKey,
            domain: tokenRow.domain,
            passwordHash: null,
          },
          select: { id: true },
        });
        userId = created.id;
        createdUser = true;
      }
    }

    // Brief 18: ensure a per-domain role exists for this domain.
    await ensureDomainRoleForUser({
      domain: params.config.domain,
      userId,
      prisma: tx,
    });

    // F6: registration by e-mail never asked for a name, so products showed "Unnamed member".
    // The blank-name filter is the whole guard — an account that already has a name keeps it,
    // whether it was set on a previous visit or by a social provider. This runs before invite
    // acceptance, which backfills `inviteName` under the same blank-name rule, so a name the
    // person typed themselves wins over the one the inviter guessed.
    const providedName = normalizeProvidedName(params.name);
    if (providedName) {
      await tx.user.updateMany({
        where: { id: userId, OR: [{ name: null }, { name: '' }] },
        data: { name: providedName },
      });
    }

    let acceptedInvite: AcceptedEmailInviteTeam | null = null;
    if (tokenRow.teamInviteId) {
      const team = await (
        deps?.acceptTeamInviteWithinTransaction ?? acceptTeamInviteWithinTransaction
      )({
        prisma: tx,
        teamInviteId: tokenRow.teamInviteId,
        userId,
        config: params.config,
        now: decisionNow,
      });
      acceptedInvite = {
        inviteId: tokenRow.teamInviteId,
        orgId: team.orgId,
        teamId: team.teamId,
      };
    }

    // Re-check email allowlist and admin bans inside the transaction before committing
    // account creation, invite acceptance, or token consumption so banned principals
    // cannot redeem pre-minted email links to create accounts or join teams.
    await assertEmailDomainAllowedForLogin(
      { userId, domain: params.config.domain, orgId: acceptedInvite?.orgId, teamId: acceptedInvite?.teamId },
      { prisma: tx as unknown as PrismaClient },
    );
    await assertNotBannedAtLogin(
      { userId, domain: params.config.domain, orgId: acceptedInvite?.orgId, teamId: acceptedInvite?.teamId, ip: null },
      { prisma: tx as unknown as PrismaClient },
    );

    const updated = await tx.verificationToken.updateMany({
      where: {
        id: tokenRow.id,
        tokenVersion: tokenRow.tokenVersion,
        userId: tokenRow.userId,
        usedAt: null,
        expiresAt: { gt: decisionNow },
      },
      data: {
        usedAt: decisionNow,
        userId,
      },
    });

    if (updated.count !== 1) {
      throw new AppError('BAD_REQUEST', 400, 'TOKEN_ALREADY_USED');
    }

    if (setPasswordOnExistingUser) {
      await (deps?.revokeAllRefreshTokensForUser ?? revokeAllRefreshTokensForUser)(userId, {
        now: () => decisionNow,
        prisma: tx,
      });
    }

    const authenticatedUser = await tx.user.findUnique({
      where: { lifecycleStatus: 'ACTIVE', id: userId },
      select: { twoFaEnabled: true, tokenVersion: true },
    });
    if (!authenticatedUser) {
      throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN');
    }

    return {
      userId,
      credentialEpoch: authenticatedUser.tokenVersion,
      type,
      createdUser,
      setPasswordOnExistingUser,
      email: tokenRow.email,
      twoFaEnabled: authenticatedUser.twoFaEnabled,
      acceptedInvite,
    };
  });

  if (consumed.createdUser && !consumed.acceptedInvite) {
    try {
      await (deps?.placeUserInConfiguredOrganisation ?? placeUserInConfiguredOrganisation)({
        userId: consumed.userId,
        email: consumed.email,
        config: params.config,
      });
    } catch (err) {
      getAppLogger().error(
        {
          domain: params.config.domain,
          userId: consumed.userId,
          errorName: err instanceof Error ? err.name : 'unknown',
        },
        'failed while attempting automatic registration placement',
      );
    }
  }

  // An invite-bound token is both identity verification and an explicit team selection. Return
  // the exact accepted scope so callers can enforce its 2FA policy and carry it into the code.
  return {
    userId: consumed.userId,
    credentialEpoch: consumed.credentialEpoch,
    type: consumed.type,
    twoFaEnabled: consumed.twoFaEnabled,
    acceptedInvite: consumed.acceptedInvite,
  };
}

export async function verifyEmailAndSetPassword(
  params: {
    token: string;
    password: string;
    configUrl: string;
    config: ClientConfig;
  },
  deps?: VerifyEmailDeps,
): Promise<{ userId: string }> {
  const result = await verifyEmailToken(
    {
      token: params.token,
      password: params.password,
      configUrl: params.configUrl,
      config: params.config,
    },
    deps,
  );

  if (result.type !== 'VERIFY_EMAIL_SET_PASSWORD') {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN_TYPE');
  }

  return { userId: result.userId };
}
