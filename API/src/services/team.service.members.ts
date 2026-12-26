import { runInTransaction } from '../db/tenant-context.js';
import { revokeEnterpriseTeam } from './enterprise-authority-revocation.service.js';
import type { ClientConfig } from './config.service.js';
import { getEnv } from '../config/env.js';
import { getAdminPrisma, getPrisma } from '../db/prisma.js';
import { runEnterpriseAuthorityTransaction } from './enterprise-authority-transaction.service.js';
import { AppError } from '../utils/errors.js';
import { auditOrg, type OrgActorProvenance } from './organisation.service.base.js';
import {
  revokeRefreshTokenFamiliesForUserOrganisation,
  revokeRefreshTokenFamiliesForUserTeam,
} from './refresh-token-revocation.service.js';
import { GUEST_ROLE } from './role-grants.js';
import { lockRefreshSessionUser } from './refresh-session-lock.service.js';
import { lockTeamMembershipRows } from './team-scope.service.js';
import {
  assertAssignableTeamRole,
  assertDatabaseEnabled,
  assertMutableTeamMember,
  getOrganisationMember,
  normalizeTeamRole,
  parseMaxMembersPerTeam,
  parseMaxTeamMembershipsPerUser,
  requireTeamCapability,
  resolveAndAuthorizeTeamOrg,
  resolveOrgActor,
  toTeamMemberRecord,
  type OrgServiceDeps,
  type OrgServicePrisma,
  type TeamMemberRecord,
  isP2002Error,
} from './team.service.base.js';
const AUDIT_VIA_MANAGER = 'manager';
export async function addTeamMember(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    actorUserId?: string;
    actor?: OrgActorProvenance;
    userId: string;
    teamRole?: string;
    config: ClientConfig;
  },
  deps?: OrgServiceDeps,
): Promise<TeamMemberRecord> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);
  const actorUserId = resolveOrgActor(params);
  const userId = params.userId.trim();
  const teamRole = normalizeTeamRole(params.teamRole, params.config);
  const maxMembersPerTeam = parseMaxMembersPerTeam(params.config);
  const maxTeamMembershipsPerUser = parseMaxTeamMembershipsPerUser(params.config);
  if (!userId) {
    throw new AppError('BAD_REQUEST', 400);
  }
  const prisma = deps?.prisma ?? (getPrisma() as unknown as OrgServicePrisma);
  const org = await resolveAndAuthorizeTeamOrg(prisma, {
    orgId: params.orgId,
    actorUserId,
  });
  await requireTeamCapability(prisma, 'members.manage', {
    orgId: org.id,
    teamId: params.teamId,
    actorUserId,
    config: params.config,
  });
  const target = await getOrganisationMember(prisma, { orgId: org.id, userId }, { activeOnly: true });
  if (!target) {
    throw new AppError('BAD_REQUEST', 400);
  }
  const team = await prisma.team.findFirst({
    where: { id: params.teamId, orgId: org.id, lifecycleStatus: 'ACTIVE' },
    select: { id: true },
  });
  if (!team) {
    throw new AppError('NOT_FOUND', 404);
  }
  await assertAssignableTeamRole(prisma, teamRole, { orgId: org.id, orgOwnerId: org.ownerId, teamId: team.id, actorUserId });
  const { member, reactivated } = await runInTransaction(prisma, async (tx) => {
    await lockTeamMembershipRows(
      { userId, orgId: org.id, teamId: team.id },
      { prisma: tx },
    );
    const memberCount = await tx.teamMember.count({
      where: { teamId: team.id, status: 'ACTIVE' },
    });
    if (memberCount >= maxMembersPerTeam) {
      throw new AppError('BAD_REQUEST', 400);
    }
    const userMemberships = await tx.teamMember.count({
      where: { userId, team: { orgId: org.id, lifecycleStatus: 'ACTIVE' }, status: 'ACTIVE' },
    });
    if (userMemberships >= maxTeamMembershipsPerUser) {
      throw new AppError('BAD_REQUEST', 400);
    }
    // A prior DEACTIVATED/REMOVED (teamId, userId) row is reactivated instead of rejected
    // (design §4.1: statuses are tombstones under the same unique constraint).
    const existing = await tx.teamMember.findFirst({
      where: { teamId: team.id, userId },
      select: { id: true, status: true },
    });
    if (existing && existing.status === 'ACTIVE') {
      throw new AppError('BAD_REQUEST', 400);
    }
    try {
      const record = existing
        ? await tx.teamMember.update({
            where: { id: existing.id },
            data: { teamRole, guestDomain: null, status: 'ACTIVE', statusChangedAt: new Date() },
            select: {
              id: true,
              teamId: true,
              userId: true,
              teamRole: true,
              createdAt: true,
              updatedAt: true,
            },
          })
        : await tx.teamMember.create({
            data: {
              teamId: team.id,
              userId,
              teamRole,
            },
            select: {
              id: true,
              teamId: true,
              userId: true,
              teamRole: true,
              createdAt: true,
              updatedAt: true,
            },
          });

      return { member: record, reactivated: Boolean(existing) };
    } catch (err) {
      if (isP2002Error(err)) {
        throw new AppError('BAD_REQUEST', 400);
      }
      throw err;
    }
  });

  await auditOrg({
    orgId: org.id,
    actorUserId,
    actor: params.actor,
    action: 'team_member.added',
    targetType: 'team_member',
    targetId: member.id,
    metadata: {
      teamId: team.id,
      userId,
      teamRole,
      via: AUDIT_VIA_MANAGER,
      ...(reactivated ? { reactivated: true } : {}),
    },
  }, { prisma: deps?.auditPrisma });

  return toTeamMemberRecord(member, org.domain);
}

export async function changeTeamMemberRole(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    actorUserId?: string;
    actor?: OrgActorProvenance;
    userId: string;
    teamRole: string;
    config: ClientConfig;
  },
  deps?: OrgServiceDeps,
): Promise<TeamMemberRecord> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const actorUserId = resolveOrgActor(params);
  const userId = params.userId.trim();
  const teamRole = normalizeTeamRole(params.teamRole, params.config);

  if (!userId) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const prisma = deps?.prisma ?? (getAdminPrisma() as unknown as OrgServicePrisma);
  const org = await resolveAndAuthorizeTeamOrg(prisma, {
    orgId: params.orgId,
    actorUserId,
  });
  await requireTeamCapability(prisma, 'members.manage', {
    orgId: org.id,
    teamId: params.teamId,
    actorUserId,
    config: params.config,
  });

  const team = await prisma.team.findFirst({
    where: { id: params.teamId, orgId: org.id, lifecycleStatus: 'ACTIVE' },
    select: { id: true },
  });
  if (!team) {
    throw new AppError('NOT_FOUND', 404);
  }

  const { updated, previousTeamRole } = await runEnterpriseAuthorityTransaction(prisma, async (tx) => {
    await lockRefreshSessionUser(userId, { prisma: tx });
    await lockTeamMembershipRows({ userId, orgId: org.id }, { prisma: tx });
    await requireTeamCapability(tx, 'members.manage', {
      orgId: org.id, teamId: team.id, actorUserId, config: params.config,
    });
    const member = await tx.teamMember.findFirst({ where: {
      teamId: team.id, userId, status: 'ACTIVE',
    }, select: { id: true, teamRole: true } });
    if (!member) throw new AppError('NOT_FOUND', 404);
    const ownerAuth = { orgId: org.id, orgOwnerId: org.ownerId, teamId: team.id, actorUserId };
    await assertAssignableTeamRole(tx, teamRole, ownerAuth);
    await assertMutableTeamMember(tx, member.teamRole, ownerAuth);
    const updated = await tx.teamMember.update({ where: { id: member.id }, data: { teamRole },
      select: { id: true, teamId: true, userId: true, teamRole: true, createdAt: true, updatedAt: true } });
    if (member.teamRole !== teamRole) await revokeEnterpriseTeam(tx, team.id, userId);
    return { updated, previousTeamRole: member.teamRole };
  });

  await auditOrg({
    orgId: org.id,
    actorUserId,
    actor: params.actor,
    action: 'team_member.role_changed',
    targetType: 'team_member',
    targetId: updated.id,
    metadata: {
      teamId: team.id,
      userId,
      teamRole,
      previousTeamRole,
      via: AUDIT_VIA_MANAGER,
    },
  }, { prisma: deps?.auditPrisma });

  return toTeamMemberRecord(updated, org.domain);
}

export async function removeTeamMember(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    actorUserId?: string;
    actor?: OrgActorProvenance;
    userId: string;
    config: ClientConfig;
  },
  deps?: OrgServiceDeps & {
    afterMembershipStatusWrite?: () => Promise<void>;
    revokeRefreshTokenFamiliesForUserTeam?: typeof revokeRefreshTokenFamiliesForUserTeam;
    revokeRefreshTokenFamiliesForUserOrganisation?: typeof revokeRefreshTokenFamiliesForUserOrganisation;
  },
): Promise<{ removed: boolean }> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const actorUserId = resolveOrgActor(params);
  const userId = params.userId.trim();

  if (!userId) {
    throw new AppError('BAD_REQUEST', 400);
  }

  // Team-scoped sessions may have been issued by any recognized product domain. Keep the
  // membership tombstone and exact-team revocation in one BYPASSRLS transaction.
  const prisma = deps?.prisma ?? (getAdminPrisma() as unknown as OrgServicePrisma);
  const org = await resolveAndAuthorizeTeamOrg(prisma, {
    orgId: params.orgId,
    actorUserId,
  });
  await requireTeamCapability(prisma, 'members.manage', {
    orgId: org.id,
    teamId: params.teamId,
    actorUserId,
    config: params.config,
  });

  const team = await prisma.team.findFirst({
    where: { id: params.teamId, orgId: org.id, lifecycleStatus: 'ACTIVE' },
    select: { id: true },
  });
  if (!team) {
    throw new AppError('NOT_FOUND', 404);
  }

  const removedMember = await runEnterpriseAuthorityTransaction(prisma, async (tx) => {
    await lockRefreshSessionUser(userId, { prisma: tx });
    await lockTeamMembershipRows({ userId, orgId: org.id }, { prisma: tx });
    await requireTeamCapability(tx, 'members.manage', {
      orgId: org.id, teamId: team.id, actorUserId, config: params.config,
    });
    const lockedMembership = await tx.teamMember.findFirst({
      where: { teamId: team.id, userId, status: 'ACTIVE' },
      select: { id: true, teamRole: true },
    });
    if (!lockedMembership) {
      throw new AppError('NOT_FOUND', 404);
    }
    await assertMutableTeamMember(tx, lockedMembership.teamRole, {
      orgId: org.id, orgOwnerId: org.ownerId, teamId: team.id, actorUserId,
    });

    // "Cannot leave your last team" counts ACTIVE team memberships in ACTIVE teams only (design §4.5).
    const userTeamCount = await tx.teamMember.count({
      where: { userId, team: { orgId: org.id, lifecycleStatus: 'ACTIVE' }, status: 'ACTIVE' },
    });

    // An org guest belongs to the organisation only through the teams it was invited to
    // (role-grants.ts GUEST_ROLE). Removing the last of them ends that standing too, instead of
    // refusing: otherwise a guest of one team could never be removed. The org row is already
    // locked by `lockTeamMembershipRows`.
    const guestStanding = userTeamCount <= 1 && lockedMembership.teamRole === GUEST_ROLE
      ? await tx.orgMember.findFirst({
          where: { orgId: org.id, userId, status: 'ACTIVE', role: GUEST_ROLE },
          select: { id: true, role: true },
        })
      : null;
    if (userTeamCount <= 1 && !guestStanding) {
      throw new AppError('BAD_REQUEST', 400);
    }

    // Team removal is a tombstone, not a delete (design §4.5). Organisation identity remains
    // active, while only refresh families carrying this exact team scope are revoked.
    const now = new Date();
    await tx.teamMember.update({
      where: { id: lockedMembership.id },
      data: { status: 'REMOVED', statusChangedAt: now },
    });
    if (guestStanding) {
      await tx.groupMember.deleteMany({ where: { userId, group: { orgId: org.id } } });
      await tx.orgMember.update({
        where: { id: guestStanding.id },
        data: { status: 'REMOVED', statusChangedAt: now },
      });
    }
    await deps?.afterMembershipStatusWrite?.();
    await (
      deps?.revokeRefreshTokenFamiliesForUserTeam ?? revokeRefreshTokenFamiliesForUserTeam
    )(userId, team.id, { now: () => now, prisma: tx });
    if (guestStanding) {
      await (
        deps?.revokeRefreshTokenFamiliesForUserOrganisation ?? revokeRefreshTokenFamiliesForUserOrganisation
      )(userId, org.id, { now: () => now, prisma: tx });
    }

    return { ...lockedMembership, guestStanding };
  });

  await auditOrg({
    orgId: org.id,
    actorUserId,
    actor: params.actor,
    action: 'team_member.removed',
    targetType: 'team_member',
    targetId: removedMember.id,
    metadata: {
      teamId: team.id,
      userId,
      teamRole: removedMember.teamRole,
      via: AUDIT_VIA_MANAGER,
    },
  }, { prisma });
  if (removedMember.guestStanding) {
    await auditOrg({
      orgId: org.id,
      actorUserId,
      actor: params.actor,
      action: 'member.removed',
      targetType: 'org_member',
      targetId: removedMember.guestStanding.id,
      metadata: { userId, role: removedMember.guestStanding.role, teamId: team.id, via: AUDIT_VIA_MANAGER },
    }, { prisma });
  }

  return { removed: true };
}

export async function selfJoinTeam(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    actorUserId: string;
    actor?: OrgActorProvenance;
    config: ClientConfig;
  },
  deps?: OrgServiceDeps,
): Promise<TeamMemberRecord> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const actorUserId = params.actorUserId.trim();
  if (!actorUserId) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const maxMembersPerTeam = parseMaxMembersPerTeam(params.config);
  const maxTeamMembershipsPerUser = parseMaxTeamMembershipsPerUser(params.config);

  const prisma = deps?.prisma ?? (getPrisma() as unknown as OrgServicePrisma);
  const org = await resolveAndAuthorizeTeamOrg(prisma, {
    orgId: params.orgId,
    actorUserId,
  });

  const team = await prisma.team.findFirst({
    where: { id: params.teamId, orgId: org.id, lifecycleStatus: 'ACTIVE' },
    select: { id: true, joinPolicy: true },
  });
  if (!team || team.joinPolicy !== 'OPEN_TO_ORG') {
    throw new AppError('BAD_REQUEST', 400);
  }

  const record = await runInTransaction(prisma, async (tx) => {
    await lockTeamMembershipRows(
      { userId: actorUserId, orgId: org.id, teamId: team.id },
      { prisma: tx },
    );
    // Re-check policy under the team lock so concurrent policy changes cannot race self-join.
    const lockedTeam = await tx.team.findFirst({
      where: { id: team.id, orgId: org.id, lifecycleStatus: 'ACTIVE' },
      select: { id: true, joinPolicy: true },
    });
    if (!lockedTeam || lockedTeam.joinPolicy !== 'OPEN_TO_ORG') {
      throw new AppError('BAD_REQUEST', 400);
    }
    const memberCount = await tx.teamMember.count({
      where: { teamId: team.id, status: 'ACTIVE' },
    });
    if (memberCount >= maxMembersPerTeam) {
      throw new AppError('BAD_REQUEST', 400);
    }

    const userMemberships = await tx.teamMember.count({
      where: { userId: actorUserId, team: { orgId: org.id, lifecycleStatus: 'ACTIVE' }, status: 'ACTIVE' },
    });
    if (userMemberships >= maxTeamMembershipsPerUser) {
      throw new AppError('BAD_REQUEST', 400);
    }

    const existing = await tx.teamMember.findFirst({
      where: { teamId: team.id, userId: actorUserId },
      select: { id: true, status: true },
    });
    if (existing && existing.status === 'ACTIVE') {
      throw new AppError('BAD_REQUEST', 400);
    }

    try {
      return existing
        ? await tx.teamMember.update({
            where: { id: existing.id },
            // Reset role to 'member' on reactivation so a removed owner/admin cannot resurrect privileges.
            data: { teamRole: 'member', guestDomain: null, status: 'ACTIVE', statusChangedAt: new Date() },
            select: {
              id: true, teamId: true, userId: true, teamRole: true, createdAt: true, updatedAt: true,
            },
          })
        : await tx.teamMember.create({
            data: { teamId: team.id, userId: actorUserId },
            select: {
              id: true, teamId: true, userId: true, teamRole: true, createdAt: true, updatedAt: true,
            },
          });
    } catch (err) {
      if (isP2002Error(err)) {
        throw new AppError('BAD_REQUEST', 400);
      }
      throw err;
    }
  });

  await auditOrg({
    orgId: org.id,
    actorUserId,
    actor: params.actor,
    action: 'team_member.added',
    targetType: 'team_member',
    targetId: record.id,
    metadata: { teamId: team.id, via: 'self_join' },
  }, { prisma: deps?.auditPrisma });

  return toTeamMemberRecord(record, org.domain);
}
