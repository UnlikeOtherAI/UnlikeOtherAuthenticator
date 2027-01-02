import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { AppError } from '../utils/errors.js';
import { isActiveUser } from './entity-lifecycle.service.js';
import { hashPassword } from './password.service.js';
import { buildUserIdentity } from './user-scope.service.js';
import { isP2002Error } from './organisation.service.base.js';
import { adminAvatarImageUrl, avatarImageBaseUrl } from '../utils/avatar-url.js';
import {
  adminAvatarSource,
  displayDate,
  displayTimestamp,
  fetchLatestLoginsByUser,
  isDatabaseEnabled,
  listLimit,
  method,
} from './internal-admin.service.base.js';
import { writeAuditLog, type AuditLogPrisma } from './audit-log.service.js';
import { resetTwoFactorForUser } from './twofactor-disable.service.js';
import { tryGetAdminUsersFast } from './internal-admin-list-fast.service.js';

export async function getAdminLogs(limit = 100, userId?: string) {
  if (!isDatabaseEnabled()) return [];

  const rows = await getAdminPrisma().loginLog.findMany({
    where: userId ? { userId } : undefined,
    orderBy: { createdAt: 'desc' },
    take: Math.max(1, Math.min(500, limit)),
    select: {
      id: true,
      userId: true,
      email: true,
      domain: true,
      authMethod: true,
      ip: true,
      userAgent: true,
      createdAt: true,
    },
  });

  return rows.map((log) => ({
    id: log.id,
    userId: log.userId,
    occurredAt: log.createdAt.toISOString(),
    ts: displayTimestamp(log.createdAt),
    user: log.email || null,
    domain: log.domain,
    method: method(log.authMethod),
    ip: log.ip,
    userAgent: log.userAgent,
    result: 'ok',
  }));
}

export async function getAdminUsers(
  limit?: number,
  deletionRequested = false,
  options?: { q?: string; domain?: string; status?: 'active' | 'expired' | 'banned' | 'disabled' },
) {
  if (!isDatabaseEnabled()) return [];
  if (options?.status === 'banned') return [];

  const prisma = getAdminPrisma();
  const fast = await tryGetAdminUsersFast(prisma, limit, deletionRequested, options);
  if (fast) return fast;
  const q = options?.q?.trim();
  const domain = options?.domain?.trim()?.toLowerCase();
  const status = options?.status;
  const now = new Date();
  const match = q ? { contains: q, mode: 'insensitive' as const } : undefined;
  const statusFilter =
    status === 'active'
      ? [{ lifecycleStatus: 'ACTIVE' as const, OR: [{ accountExpiresAt: null }, { accountExpiresAt: { gt: now } }] }]
      : status === 'expired'
        ? [{ lifecycleStatus: 'ACTIVE' as const, accountExpiresAt: { lte: now } }]
        : status === 'disabled'
          ? [{ lifecycleStatus: 'DISABLED' as const }]
          : [];
  const filters = [
    ...(deletionRequested ? [{ accountDeletionRequestedAt: { not: null } }] : []),
    ...statusFilter,
    ...(domain ? [{ OR: [{ domain }, { domainRoles: { some: { domain } } }] }] : []),
    ...(match
      ? [
          {
            OR: [
              { email: match },
              { name: match },
              { id: match },
              { domain: match },
              { domainRoles: { some: { domain: match } } },
            ],
          },
        ]
      : []),
  ];
  const users = await prisma.user.findMany({
    where: filters.length ? { AND: filters } : undefined,
    orderBy: deletionRequested ? [{ accountDeletionRequestedAt: 'asc' }, { id: 'asc' }] : { createdAt: 'desc' },
    take: listLimit(limit),
    select: {
      id: true,
      name: true,
      email: true,
      domain: true,
      twoFaEnabled: true,
      avatarUrl: true,
      lifecycleStatus: true,
      accountExpiresAt: true,
      accountDeletionRequestedAt: true,
      createdAt: true,
    },
  });
  if (users.length === 0) return [];
  const userIds = users.map((user) => user.id);
  const [roles, latestLogByUser, uploadedAvatars] = await Promise.all([
    prisma.domainRole.findMany({ where: { userId: { in: userIds } }, select: { userId: true, domain: true } }),
    fetchLatestLoginsByUser(prisma, userIds),
    prisma.userAvatar.findMany({ where: { userId: { in: userIds } }, select: { userId: true } }),
  ]);
  const uploadedAvatarUserIds = new Set(uploadedAvatars.map((row) => row.userId));
  const domainsByUser = new Map<string, Set<string>>();
  roles.forEach((role) => {
    const list = domainsByUser.get(role.userId) ?? new Set<string>();
    list.add(role.domain);
    domainsByUser.set(role.userId, list);
  });

  // Docs/Auth/avatars.md §9: every admin identity payload carries an image URL fetchable with
  // the same admin bearer the caller already used.
  const baseUrl = avatarImageBaseUrl();

  return users.map((user) => {
    const latestLog = latestLogByUser.get(user.id);
    return {
      id: user.id,
      name: user.lifecycleStatus === 'DELETED' ? 'Deleted user' : user.name,
      deleted: user.lifecycleStatus === 'DELETED',
      email: user.email,
      userDomain: user.domain,
      domains: Array.from(domainsByUser.get(user.id) ?? []),
      twofa: user.twoFaEnabled,
      avatarSource: adminAvatarSource(uploadedAvatarUserIds.has(user.id), user.avatarUrl),
      avatarImageUrl: adminAvatarImageUrl({ baseUrl, userId: user.id }),
      lastLogin: latestLog ? displayTimestamp(latestLog.createdAt) : 'Never',
      status: user.lifecycleStatus === 'ACTIVE' && !isActiveUser(user) ? 'expired' : user.lifecycleStatus.toLowerCase(),
      accountExpiresAt: user.accountExpiresAt?.toISOString() ?? null,
      accountDeletionRequestedAt: user.accountDeletionRequestedAt?.toISOString() ?? null,
      method: method(latestLog?.authMethod),
      created: displayDate(user.createdAt),
    };
  });
}

export async function getAdminUser(userId: string) {
  if (!isDatabaseEnabled()) return null;

  const prisma = getAdminPrisma();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      domain: true,
      twoFaEnabled: true,
      deeptestNessieInferenceAllowed: true,
      avatarUrl: true,
      lifecycleStatus: true,
      accountExpiresAt: true,
      accountDeletionRequestedAt: true,
      createdAt: true,
    },
  });
  if (!user) return null;

  const [roles, latestLog, uploadedAvatar, renewal] = await Promise.all([
    prisma.domainRole.findMany({ where: { userId }, select: { domain: true } }),
    prisma.loginLog.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' }, select: { authMethod: true, createdAt: true } }),
    prisma.userAvatar.findUnique({ where: { userId }, select: { userId: true } }),
    prisma.accountRenewalRequest.findUnique({ where: { userId }, select: {
      id: true, status: true, requestedAt: true, reviewedAt: true, approvedUntil: true,
    } }),
  ]);

  return {
    id: user.id,
    name: user.lifecycleStatus === 'DELETED' ? 'Deleted user' : user.name,
      deleted: user.lifecycleStatus === 'DELETED',
    email: user.email,
    userDomain: user.domain,
    domains: roles.map((role) => role.domain),
    twofa: user.twoFaEnabled,
    deeptestNessieInferenceAllowed: user.deeptestNessieInferenceAllowed,
    avatarSource: adminAvatarSource(Boolean(uploadedAvatar), user.avatarUrl),
    avatarImageUrl: adminAvatarImageUrl({ baseUrl: avatarImageBaseUrl(), userId: user.id }),
    lastLogin: latestLog ? displayTimestamp(latestLog.createdAt) : 'Never',
    status: user.lifecycleStatus === 'ACTIVE' && !isActiveUser(user) ? 'expired' : user.lifecycleStatus.toLowerCase(),
    accountExpiresAt: user.accountExpiresAt?.toISOString() ?? null,
    accountDeletionRequestedAt: user.accountDeletionRequestedAt?.toISOString() ?? null,
    accountRenewalRequest: renewal ? { id: renewal.id, status: renewal.status.toLowerCase(),
      requestedAt: renewal.requestedAt.toISOString(), reviewedAt: renewal.reviewedAt?.toISOString() ?? null,
      approvedUntil: renewal.approvedUntil?.toISOString() ?? null } : null,
    method: method(latestLog?.authMethod),
    created: displayDate(user.createdAt),
  };
}

export async function createAdminUser(input: {
  email: string;
  password: string;
  name?: string | null;
  accountExpiresAt?: string | null;
  actorEmail: string;
}) {
  const identity = buildUserIdentity({ userScope: 'global', email: input.email });
  const name = input.name?.trim() || null;
  const expiry = input.accountExpiresAt ? new Date(input.accountExpiresAt) : null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identity.email) || name && name.length > 200 ||
      expiry && (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_USER_INPUT');
  }
  const passwordHash = await hashPassword(input.password);
  const prisma = getAdminPrisma();
  try {
    const created = await runInTransaction(prisma, async (tx) => {
      const user = await tx.user.create({
        data: { ...identity, name, passwordHash, accountExpiresAt: expiry },
        select: { id: true },
      });
      await writeAuditLog({
        actorEmail: input.actorEmail,
        action: 'user.created',
        metadata: { userId: user.id, email: identity.email, accountExpiresAt: expiry?.toISOString() ?? null },
      }, { prisma: tx as unknown as AuditLogPrisma });
      return user;
    });
    return getAdminUser(created.id);
  } catch (error) {
    if (isP2002Error(error)) throw new AppError('BAD_REQUEST', 409, 'USER_ALREADY_EXISTS');
    throw error;
  }
}

export async function resetAdminUserTwoFactor(params: {
  actorEmail: string;
  userId: string;
}) {
  const prisma = getAdminPrisma();
  const user = await prisma.user.findUnique({
    where: { id: params.userId },
    select: { id: true, email: true, domain: true },
  });
  if (!user) return null;

  await resetTwoFactorForUser({ userId: user.id }, { prisma });
  await writeAuditLog(
    {
      actorEmail: params.actorEmail,
      action: 'user.twofa_reset',
      targetDomain: user.domain,
      metadata: { userId: user.id, email: user.email },
    },
    { prisma: prisma as unknown as AuditLogPrisma },
  );

  return getAdminUser(user.id);
}
