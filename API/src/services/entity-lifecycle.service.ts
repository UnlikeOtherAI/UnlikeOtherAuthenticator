import type { PrismaClient } from '@prisma/client';
import { AppError } from '../utils/errors.js';

export type LifecyclePrisma = Pick<PrismaClient, 'user' | 'organisation' | 'team'>;

export function isActiveLifecycle(status: string | undefined): boolean {
  return status === 'ACTIVE';
}

/** Account expiry is checked on every UOA authentication and token decision. */
export function isActiveUser(
  user: { lifecycleStatus?: string; accountExpiresAt?: Date | null } | null,
  now = new Date(),
): boolean {
  return Boolean(user && isActiveLifecycle(user.lifecycleStatus) &&
    (!user.accountExpiresAt || user.accountExpiresAt.getTime() > now.getTime()));
}

export function requireLiveIdentity<T extends { email: string | null; userKey: string | null; lifecycleStatus?: string; accountExpiresAt?: Date | null }>(
  user: T | null,
): T & { email: string; userKey: string } {
  if (!user || !user.email || !user.userKey || !isActiveUser(user)) {
    throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  }
  return user as T & { email: string; userKey: string };
}

export function requireLiveEmail<T extends { email: string | null; lifecycleStatus?: string; accountExpiresAt?: Date | null }>(user: T | null): T & { email: string } {
  if (!user || !user.email || !isActiveUser(user)) {
    throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  }
  return user as T & { email: string };
}

export function historicalIdentity(user: { id: string; lifecycleStatus: string; name: string | null }) {
  return { id: user.id, deleted: user.lifecycleStatus === 'DELETED',
    name: user.lifecycleStatus === 'DELETED' ? 'Deleted user' : user.name };
}

/** A lifecycle suspension is independent of membership status and has no superuser bypass. */
export async function assertEntityAccess(
  params: { userId?: string; orgId?: string | null; teamId?: string | null },
  prisma: LifecyclePrisma,
): Promise<void> {
  const [user, team, org] = await Promise.all([
    params.userId
      ? prisma.user.findUnique({ where: { id: params.userId }, select: { lifecycleStatus: true, accountExpiresAt: true } })
      : Promise.resolve(null),
    params.teamId
      ? prisma.team.findUnique({ where: { id: params.teamId }, select: { lifecycleStatus: true, orgId: true, org: { select: { lifecycleStatus: true } } } })
      : Promise.resolve(null),
    params.orgId && !params.teamId
      ? prisma.organisation.findUnique({ where: { id: params.orgId }, select: { lifecycleStatus: true } })
      : Promise.resolve(null),
  ]);
  if (params.userId && !isActiveUser(user)) deny();
  if (params.teamId) {
    if (!team || !isActiveLifecycle(team.lifecycleStatus) || (params.orgId && params.orgId !== team.orgId)) deny();
    const teamOrg = (team as { org?: { lifecycleStatus?: string } }).org;
    if (teamOrg) {
      if (!isActiveLifecycle(teamOrg.lifecycleStatus)) deny();
    } else {
      const resolvedOrg = await prisma.organisation.findUnique({ where: { id: team.orgId }, select: { lifecycleStatus: true } });
      if (!resolvedOrg || !isActiveLifecycle(resolvedOrg.lifecycleStatus)) deny();
    }
    return;
  }
  if (params.orgId && (!org || !isActiveLifecycle(org.lifecycleStatus))) deny();
}

function deny(): never { throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED'); }

export function requireIdentityEmail(email: string | null): string {
  if (!email) throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  return email;
}
