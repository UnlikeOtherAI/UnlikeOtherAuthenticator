import type { PrismaClient } from '@prisma/client';
import type { ClientConfig } from './config.service.js';

import { getEnv, requireEnv } from '../config/env.js';
import { getPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { AppError } from '../utils/errors.js';
import { hashEmailToken } from '../utils/verification-token.js';
import { buildUserIdentity } from './user-scope.service.js';
import { acceptTeamInviteWithinTransaction } from './team-invite.service.acceptance.js';
import { resolveInviterName } from './invite-inviter-label.service.js';
import {
  lockAndReadVerificationTokenEpoch,
  readVerificationTokenEpoch,
} from './verification-token-epoch.service.js';

type InviteTokenPrisma = PrismaClient;

type InviteTokenType = 'LOGIN_LINK' | 'VERIFY_EMAIL' | 'VERIFY_EMAIL_SET_PASSWORD';

type InviteTokenRow = {
  id: string;
  type: string;
  configUrl: string;
  tokenVersion: number | null;
  userId: string | null;
  userKey: string;
  teamInviteId: string | null;
  expiresAt: Date;
  usedAt: Date | null;
  teamInvite: null | {
    id: string;
    inviteName: string | null;
    email: string;
    invitedByName: string | null;
    invitedByUserId: string | null;
    acceptedAt: Date | null;
    declinedAt: Date | null;
    revokedAt: Date | null;
    expiresAt: Date | null;
    approvalStatus: string;
    team: { name: string; lifecycleStatus?: string };
    org: { name: string; lifecycleStatus?: string };
  };
};

export type InviteTokenDeps = {
  env?: ReturnType<typeof getEnv>;
  prisma?: InviteTokenPrisma;
  sharedSecret?: string;
  now?: () => Date;
};

function isInviteTokenType(type: string): type is InviteTokenType {
  return type === 'LOGIN_LINK' || type === 'VERIFY_EMAIL' || type === 'VERIFY_EMAIL_SET_PASSWORD';
}

function invalidInvite(): never {
  throw new AppError('BAD_REQUEST', 400, 'INVITE_INVALID');
}

function assertInviteTokenStructure(params: {
  row: InviteTokenRow;
  configUrl: string;
}): InviteTokenType {
  if (!params.row.teamInviteId || !params.row.teamInvite) {
    throw new AppError('BAD_REQUEST', 400);
  }
  if (params.row.configUrl !== params.configUrl || params.row.usedAt) {
    return invalidInvite();
  }
  if (
    params.row.teamInvite.revokedAt ||
    params.row.teamInvite.acceptedAt ||
    params.row.teamInvite.declinedAt ||
    (params.row.teamInvite.team.lifecycleStatus && params.row.teamInvite.team.lifecycleStatus !== 'ACTIVE') ||
    (params.row.teamInvite.org.lifecycleStatus && params.row.teamInvite.org.lifecycleStatus !== 'ACTIVE')
  ) {
    return invalidInvite();
  }
  // A PENDING invite has not yet been authorized for delivery, and a DENIED invite can never be
  // accepted. Neither state may reveal an expiry outcome if a stale token is encountered.
  if (
    params.row.teamInvite.approvalStatus !== 'NOT_REQUIRED' &&
    params.row.teamInvite.approvalStatus !== 'APPROVED'
  ) {
    return invalidInvite();
  }

  if (!isInviteTokenType(params.row.type)) return invalidInvite();
  return params.row.type;
}

function assertInviteNotExpired(row: InviteTokenRow, now: Date): void {
  if (
    row.expiresAt.getTime() <= now.getTime() ||
    (row.teamInvite?.expiresAt && row.teamInvite.expiresAt.getTime() <= now.getTime())
  ) {
    throw new AppError('BAD_REQUEST', 400, 'INVITE_EXPIRED');
  }
}

async function findInviteToken(params: {
  prisma: InviteTokenPrisma;
  token: string;
  sharedSecret: string;
}): Promise<InviteTokenRow | null> {
  const tokenHash = hashEmailToken(params.token, params.sharedSecret);
  return await params.prisma.verificationToken.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      type: true,
      configUrl: true,
      tokenVersion: true,
      userId: true,
      userKey: true,
      teamInviteId: true,
      expiresAt: true,
      usedAt: true,
      teamInvite: {
        select: {
          id: true,
          inviteName: true,
          email: true,
          invitedByName: true,
          invitedByUserId: true,
          acceptedAt: true,
          declinedAt: true,
          revokedAt: true,
          expiresAt: true,
          approvalStatus: true,
          team: { select: { name: true, lifecycleStatus: true } },
          org: { select: { name: true, lifecycleStatus: true } },
        },
      },
    },
  });
}

function requireTeamInvite(row: InviteTokenRow): NonNullable<InviteTokenRow['teamInvite']> {
  if (!row.teamInvite) {
    throw new AppError('BAD_REQUEST', 400);
  }

  return row.teamInvite;
}

export async function getTeamInviteLandingData(
  params: {
    token: string;
    configUrl: string;
    config: ClientConfig;
  },
  deps?: InviteTokenDeps,
): Promise<{
  tokenType: InviteTokenType;
  inviteId: string;
  email: string;
  inviteName: string | null;
  /** Who sent it, by name only — null when UOA has no name for them. */
  invitedByName: string | null;
  teamName: string;
  organisationName: string;
}> {
  void params.config;
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const prisma = deps?.prisma ?? getPrisma();
  const now = deps?.now ? deps.now() : new Date();
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const row = await findInviteToken({
    prisma,
    token: params.token,
    sharedSecret,
  });
  if (!row) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const tokenType = assertInviteTokenStructure({
    row,
    configUrl: params.configUrl,
  });
  const epoch = await readVerificationTokenEpoch(prisma, row);
  if (!epoch) {
    return invalidInvite();
  }
  assertInviteNotExpired(row, now);
  const teamInvite = requireTeamInvite(row);

  return {
    tokenType,
    inviteId: teamInvite.id,
    email: teamInvite.email,
    inviteName: teamInvite.inviteName,
    invitedByName: await resolveInviterName(teamInvite, { prisma }),
    teamName: teamInvite.team.name,
    organisationName: teamInvite.org.name,
  };
}

/**
 * Consumes an invitation capability after a social provider has verified the
 * invitee's address. The caller holds the surrounding admin transaction: user
 * creation, exact-email validation, invite acceptance, and token consumption
 * therefore commit together.
 *
 * A pre-user token normally requires its userKey to remain absent. Social
 * registration necessarily creates that row first, so this path instead binds
 * the fresh identity directly to the token's exact userKey and invited email.
 */
export async function acceptTeamInviteTokenForSocialLogin(
  params: {
    token: string;
    configUrl: string;
    config: ClientConfig;
    userId: string;
    credentialEpoch: number;
    email: string;
  },
  deps?: InviteTokenDeps,
): Promise<{ orgId: string; teamId: string }> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const prisma = deps?.prisma ?? getPrisma();
  const now = deps?.now ? deps.now() : new Date();
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const row = await findInviteToken({ prisma, token: params.token, sharedSecret });
  if (!row) {
    throw new AppError('BAD_REQUEST', 400);
  }

  assertInviteTokenStructure({ row, configUrl: params.configUrl });
  const teamInvite = requireTeamInvite(row);
  const normalizedEmail = params.email.trim().toLowerCase();
  if (teamInvite.email.toLowerCase() !== normalizedEmail) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const identity = buildUserIdentity({
    userScope: params.config.user_scope,
    email: normalizedEmail,
    domain: params.config.domain,
  });
  if (row.userKey !== identity.userKey) {
    throw new AppError('BAD_REQUEST', 400);
  }
  if (
    (row.userId !== null && row.userId !== params.userId) ||
    (row.tokenVersion !== null && row.tokenVersion !== params.credentialEpoch)
  ) {
    return invalidInvite();
  }
  assertInviteNotExpired(row, now);

  const team = await acceptTeamInviteWithinTransaction({
    prisma,
    teamInviteId: teamInvite.id,
    userId: params.userId,
    config: params.config,
    now,
  });
  const consumed = await prisma.verificationToken.updateMany({
    where: {
      id: row.id,
      usedAt: null,
      expiresAt: { gt: now },
    },
    data: {
      usedAt: now,
      userId: params.userId,
    },
  });
  if (consumed.count !== 1) {
    throw new AppError('BAD_REQUEST', 400);
  }

  return team;
}

export async function declineTeamInviteByToken(
  params: {
    token: string;
    configUrl: string;
    config: ClientConfig;
  },
  deps?: InviteTokenDeps,
): Promise<{
  email: string;
  inviteName: string | null;
  teamName: string;
  organisationName: string;
}> {
  void params.config;
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const prisma = deps?.prisma ?? getPrisma();
  const readNow = deps?.now ?? (() => new Date());
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;

  return await runInTransaction(prisma, async (tx) => {
    const row = await findInviteToken({
      prisma: tx as unknown as InviteTokenPrisma,
      token: params.token,
      sharedSecret,
    });
    if (!row) {
      throw new AppError('BAD_REQUEST', 400);
    }

    const epoch = await lockAndReadVerificationTokenEpoch(tx, row);
    const decisionNow = readNow();
    if (!epoch) {
      return invalidInvite();
    }
    assertInviteTokenStructure({
      row,
      configUrl: params.configUrl,
    });
    assertInviteNotExpired(row, decisionNow);
    const teamInvite = requireTeamInvite(row);

    await tx.teamInvite.update({
      where: { id: teamInvite.id },
      data: { declinedAt: decisionNow },
      select: { id: true },
    });
    await tx.verificationToken.updateMany({
      where: {
        teamInviteId: teamInvite.id,
        usedAt: null,
      },
      data: {
        usedAt: decisionNow,
      },
    });

    return {
      email: teamInvite.email,
      inviteName: teamInvite.inviteName,
      teamName: teamInvite.team.name,
      organisationName: teamInvite.org.name,
    };
  });
}

/**
 * `GET /i/:token` — the short emailed link. Returns where the full landing page lives for this
 * token (its config URL and the invitation's redirect URL), or null when no invitation token
 * matches. It reads only: whether the invitation can still be used is decided by the landing
 * page it forwards to, so an expired or revoked invite shows the same message either way.
 */
export async function resolveTeamInviteShortLink(
  params: { token: string },
  deps?: InviteTokenDeps,
): Promise<{ configUrl: string; redirectUrl: string | null } | null> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) return null;

  const prisma = deps?.prisma ?? getPrisma();
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const row = await prisma.verificationToken.findUnique({
    where: { tokenHash: hashEmailToken(params.token, sharedSecret) },
    select: { configUrl: true, teamInvite: { select: { redirectUrl: true } } },
  });
  if (!row?.teamInvite || !row.configUrl) return null;
  return { configUrl: row.configUrl, redirectUrl: row.teamInvite.redirectUrl };
}
