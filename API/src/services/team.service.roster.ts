import { teamTelephoneNumbers } from './telephone-directory.service.js';
import type { MembershipStatus, PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';

import type { ClientConfig } from './config.service.js';
import { AppError } from '../utils/errors.js';
import {
  decodeRosterCursor,
  rosterKeysetWhere,
  rosterOrder,
  rosterPaginationMeta,
  type RosterDirection,
  type RosterPaginationMeta,
} from './roster-pagination.service.js';
import {
  assertDatabaseEnabled,
  getEnv,
  getOrganisationMember,
  getPrisma,
  memberAvatarImageUrl,
  resolveOrgActor,
  resolveOrganisation,
  toListLimit,
  visibleTeamWhere,
  type OrgActorProvenance,
  type OrgServiceDeps,
  type OrgServicePrisma,
} from './team.service.base.js';
import {
  GUEST_ROLE,
  resolveRoleGrants,
  resolveTeamRoleVocabulary,
  roleHoldsCapability,
} from './role-grants.js';
import { assertNamedGuestRosterRead } from './guest-membership.js';

const TEAM_ROSTER_SELECT = {
  id: true,
  teamId: true,
  userId: true,
  teamRole: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

type VisibleTeamRosterUser = {
  id: string;
  name: string | null;
  email: string | null;
};

export type TeamRosterMember = {
  id: string;
  teamId: string;
  /** Legacy alias for `subject`. */
  userId: string;
  /** Stable UOA subject. */
  subject: string;
  avatarImageUrl: string;
  identity: {
    displayName: string | null;
    avatarImageUrl: string;
    /** Verified number opted into sharing with active colleagues in this team. */
    telephoneNumber?: string;
    /** Team managers alone receive a member's email address. */
    email?: string;
  };
  /** Canonical roster role; `teamRole` remains for existing consumers. */
  role: string;
  teamRole: string;
  /** Current active membership in this exact organisation; null after withdrawal. */
  orgRole: string | null;
  status: MembershipStatus;
  createdAt: Date;
  updatedAt: Date;
};

export type TeamRosterPermissions = {
  addMember: boolean;
  changeMemberRole: boolean;
  removeMember: boolean;
  viewMemberEmail: boolean;
  searchMemberCandidates: boolean;
  /** Roles a roster manager may assign. Ownership stays a separate operation. */
  teamRoleOptions: string[];
};

export type TeamRosterPage = {
  data: TeamRosterMember[];
  total: number;
  meta: RosterPaginationMeta;
  /** Legacy-compatible continuation alias for `meta.nextCursor`. */
  next_cursor: string | null;
  permissions: TeamRosterPermissions;
};

export type TeamMemberCandidate = {
  subject: string;
  userId: string;
  orgRole: string;
  avatarImageUrl: string;
  identity: {
    displayName: string | null;
    avatarImageUrl: string;
    email: string | null;
  };
};

export type TeamMemberCandidatePage = {
  data: TeamMemberCandidate[];
  total: number;
  meta: RosterPaginationMeta;
  permissions: Pick<TeamRosterPermissions, 'addMember' | 'searchMemberCandidates'>;
};

function toTeamRosterMember(
  row: {
    id: string;
    teamId: string;
    userId: string;
    teamRole: string;
    status: MembershipStatus;
    createdAt: Date;
    updatedAt: Date;
  },
  user: VisibleTeamRosterUser | undefined,
  domain: string,
  includeEmail: boolean,
  orgRole: string | null,
  telephoneNumber?: string,
): TeamRosterMember {
  const avatarImageUrl = memberAvatarImageUrl(domain, row.userId);
  return {
    id: row.id,
    teamId: row.teamId,
    userId: row.userId,
    subject: row.userId,
    avatarImageUrl,
    identity: {
      ...(telephoneNumber ? { telephoneNumber } : {}),
      displayName: user?.name ?? null,
      avatarImageUrl,
      ...(includeEmail && user?.email ? { email: user.email } : {}),
    },
    role: row.teamRole,
    teamRole: row.teamRole,
    orgRole,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function resolveTeamRosterAccess(
  prisma: OrgServicePrisma,
  params: {
    orgId: string;
    teamId: string;
    actorUserId: string | undefined;
  },
) {
  const org = await resolveOrganisation(prisma, { orgId: params.orgId });
  let actorOrgRole: string | undefined;
  if (params.actorUserId) {
    const actorMembership = await getOrganisationMember(
      prisma,
      { orgId: org.id, userId: params.actorUserId },
      { activeOnly: true },
    );
    if (!actorMembership) {
      throw new AppError('FORBIDDEN', 403);
    }
    actorOrgRole = actorMembership.role;
  }
  const team = await prisma.team.findFirst({
    where: {
      id: params.teamId,
      orgId: org.id,
      lifecycleStatus: 'ACTIVE',
      ...visibleTeamWhere(params.actorUserId),
    },
    select: { id: true },
  });
  if (!team) throw new AppError('NOT_FOUND', 404);

  return { org, team, actorOrgRole };
}

async function canManageTeamRoster(
  prisma: OrgServicePrisma,
  params: {
    teamId: string;
    actorUserId: string | undefined;
    actorOrgRole: string | undefined;
    config: ClientConfig;
  },
): Promise<boolean> {
  if (!params.actorUserId) return true;
  const grants = resolveRoleGrants(params.config);
  if (roleHoldsCapability(grants, 'org', params.actorOrgRole, 'members.manage')) {
    return true;
  }
  const actorTeamMembership = await prisma.teamMember.findFirst({
    where: {
      teamId: params.teamId,
      userId: params.actorUserId,
      status: 'ACTIVE',
      user: { lifecycleStatus: 'ACTIVE' },
      team: { lifecycleStatus: 'ACTIVE', org: { lifecycleStatus: 'ACTIVE' } },
    },
    select: { teamRole: true },
  });
  return roleHoldsCapability(grants, 'team', actorTeamMembership?.teamRole, 'members.manage');
}

async function teamRosterPermissions(
  prisma: OrgServicePrisma,
  params: {
    teamId: string;
    actorUserId: string | undefined;
    actorOrgRole: string | undefined;
    config: ClientConfig;
    agentGrantReadOnly?: boolean;
  },
): Promise<TeamRosterPermissions> {
  const teamRoleOptions = resolveTeamRoleVocabulary(params.config).filter((role) => role !== 'owner');
  // Backend mode is intentionally true here: the domain pairing is the actor and
  // retains the same full authority that existing team mutation routes have.
  if (!params.actorUserId) {
    return {
      addMember: true,
      changeMemberRole: true,
      removeMember: true,
      viewMemberEmail: true,
      searchMemberCandidates: true,
      teamRoleOptions,
    };
  }

  const canManage = await canManageTeamRoster(prisma, params);
  if (params.agentGrantReadOnly) {
    return {
      addMember: false,
      changeMemberRole: false,
      removeMember: false,
      viewMemberEmail: canManage,
      searchMemberCandidates: false,
      teamRoleOptions: [],
    };
  }
  return {
    addMember: canManage,
    changeMemberRole: canManage,
    removeMember: canManage,
    viewMemberEmail: canManage,
    searchMemberCandidates: canManage,
    teamRoleOptions: canManage ? teamRoleOptions : [],
  };
}

/** A paged team roster that retains lifecycle tombstones when requested. */
export async function listTeamMembers(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    actorUserId?: string;
    actor?: OrgActorProvenance;
    config: ClientConfig;
    limit?: number;
    cursor?: string;
    direction?: RosterDirection;
    status?: MembershipStatus | 'all';
    subjectIds?: string[];
    agentGrantReadOnly?: boolean;
    /** Skip the BYPASSRLS `user_telephones` lookup when the caller does not render phone numbers. */
    includeTelephones?: boolean;
  },
  deps?: OrgServiceDeps & {
    telephonePrisma?: Pick<PrismaClient, 'userTelephone'>;
    /** Reports the tenant-visible active user IDs eligible for post-transaction telephone enrichment. */
    onEligibleTelephoneUserIds?: (userIds: string[]) => void;
  },
): Promise<TeamRosterPage> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const actorUserId = resolveOrgActor(params);
  const prisma = deps?.prisma ?? (getPrisma() as unknown as OrgServicePrisma);
  const { org, team, actorOrgRole } = await resolveTeamRosterAccess(prisma, {
    orgId: params.orgId,
    teamId: params.teamId,
    actorUserId,
  });
  const actorIsGuest = actorUserId !== undefined && actorOrgRole === GUEST_ROLE;
  if (actorIsGuest) {
    await assertNamedGuestRosterRead(prisma, {
      teamId: team.id,
      actorUserId,
      domain: params.domain,
      subjectIds: params.subjectIds,
    });
  }
  const permissions = await teamRosterPermissions(prisma, {
    teamId: team.id,
    actorUserId,
    actorOrgRole,
    config: params.config,
    agentGrantReadOnly: params.agentGrantReadOnly,
  });

  const limit = toListLimit(params.limit);
  const direction = params.direction ?? 'forward';
  const status = params.status ?? 'ACTIVE';
  if (params.subjectIds && (params.subjectIds.length > 100 || params.subjectIds.some((id) => !id || id.length > 256))) {
    throw new AppError('BAD_REQUEST', 400, 'ROSTER_SUBJECT_FILTER_INVALID');
  }
  const subjectIds = params.subjectIds ? [...new Set(params.subjectIds)].sort() : undefined;
  const subjectBinding = subjectIds ? `:subjects:${createHash('sha256').update(JSON.stringify(subjectIds)).digest('hex')}` : '';
  const binding = `team:${team.id}:status:${status}${subjectBinding}`;
  const cursor = params.cursor
    ? decodeRosterCursor(params.cursor, env.SHARED_SECRET, binding)
    : undefined;
  const statusWhere = status === 'all' ? {} : { status };
  const subjectWhere = subjectIds ? { userId: { in: subjectIds } } : {};
  const [rows, total] = await Promise.all([
    prisma.teamMember.findMany({
      where: { teamId: team.id, ...statusWhere, ...subjectWhere, ...rosterKeysetWhere(cursor, direction) },
      orderBy: rosterOrder(direction),
      take: limit + 1,
      select: TEAM_ROSTER_SELECT,
    }),
    prisma.teamMember.count({ where: { teamId: team.id, ...statusWhere, ...subjectWhere } }),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const displayRows = direction === 'backward' ? [...pageRows].reverse() : pageRows;
  // Load visible user profiles on the same tenant-scoped client instead of a required
  // Prisma relation include: under users_select RLS, a member whose user row belongs to
  // another domain is legitimately invisible and must not crash the entire roster page.
  const userIds = [...new Set(displayRows.map((row) => row.userId))];
  const [visibleUsers, memberships] = userIds.length > 0
    ? await Promise.all([
        prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
        }),
        prisma.orgMember.findMany({
          where: { orgId: org.id, status: 'ACTIVE', userId: { in: userIds } },
          select: { userId: true, role: true },
        }),
      ])
    : [[], []];
  const usersById = new Map(visibleUsers.map((user) => [user.id, user]));
  const orgRoles = new Map(memberships.map((row) => [row.userId, row.role]));
  const meta = rosterPaginationMeta({
    direction,
    rows: displayRows,
    hasMore,
    hasEarlier: Boolean(cursor),
    binding,
    secret: env.SHARED_SECRET,
  });

  // Telephone numbers are shared with colleagues, not with a guest of the team.
  const activeVisibleUserIds = (actorIsGuest ? [] : displayRows)
    .filter((row) => row.status === 'ACTIVE' && usersById.has(row.userId))
    .map((row) => row.userId);
  deps?.onEligibleTelephoneUserIds?.(activeVisibleUserIds);
  const telephones =
    params.includeTelephones !== false && activeVisibleUserIds.length > 0 && actorUserId
      ? await teamTelephoneNumbers(
          { orgId: org.id, teamId: team.id, actorUserId, userIds: activeVisibleUserIds },
          deps?.telephonePrisma ? { prisma: deps.telephonePrisma } : undefined,
        )
      : new Map<string, string>();
  return {
    data: displayRows.map((row) =>
      toTeamRosterMember(row, usersById.get(row.userId), org.domain, permissions.viewMemberEmail,
        orgRoles.get(row.userId) ?? null, telephones.get(row.userId)),
    ),
    total,
    meta,
    next_cursor: meta.nextCursor,
    permissions,
  };
}

/**
 * Manager-only, bounded team-add candidate search. The organisation-membership
 * table is the query root: this cannot become a domain-wide user lookup.
 */
export async function findTeamMemberCandidates(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    actorUserId?: string;
    actor?: OrgActorProvenance;
    config: ClientConfig;
    q: string;
    limit?: number;
    cursor?: string;
    direction?: RosterDirection;
  },
  deps?: OrgServiceDeps,
): Promise<TeamMemberCandidatePage> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const query = params.q.trim();
  if (!query || query.length > 100) throw new AppError('BAD_REQUEST', 400);
  const limit = Math.min(Math.max(Math.trunc(params.limit ?? 20), 1), 50);
  const actorUserId = resolveOrgActor(params);
  const prisma = deps?.prisma ?? (getPrisma() as unknown as OrgServicePrisma);
  const { org, team, actorOrgRole } = await resolveTeamRosterAccess(prisma, {
    orgId: params.orgId,
    teamId: params.teamId,
    actorUserId,
  });
  if (
    !(await canManageTeamRoster(prisma, {
      teamId: team.id,
      actorUserId,
      actorOrgRole,
      config: params.config,
    }))
  ) {
    throw new AppError('FORBIDDEN', 403);
  }

  const binding = `team:${team.id}:candidates:${query.toLowerCase()}`;
  const direction = params.direction ?? 'forward';
  const cursor = params.cursor
    ? decodeRosterCursor(params.cursor, env.SHARED_SECRET, binding)
    : undefined;
  const candidateWhere = {
    orgId: org.id,
    status: 'ACTIVE' as const,
    user: {
      lifecycleStatus: 'ACTIVE' as const,
      AND: [
        {
          OR: [
            { name: { contains: query, mode: 'insensitive' as const } },
            { email: { contains: query, mode: 'insensitive' as const } },
          ],
        },
        { teamMembers: { none: { teamId: team.id, status: 'ACTIVE' as const } } },
      ],
    },
  };
  const [rows, total] = await Promise.all([
    prisma.orgMember.findMany({
      where: { ...candidateWhere, ...rosterKeysetWhere(cursor, direction) },
      orderBy: rosterOrder(direction),
      take: limit + 1,
      select: {
        id: true,
        createdAt: true,
        userId: true,
        role: true,
        user: { select: { id: true, name: true, email: true } },
      },
    }),
    // `total` is the total matching the search, not only the rows after this
    // cursor. Applying the keyset clause here would make it shrink on page two.
    prisma.orgMember.count({ where: candidateWhere }),
  ]);
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const displayRows = direction === 'backward' ? [...pageRows].reverse() : pageRows;
  const meta = rosterPaginationMeta({
    direction,
    rows: displayRows,
    hasMore,
    hasEarlier: Boolean(cursor),
    binding,
    secret: env.SHARED_SECRET,
  });

  return {
    data: displayRows.map((row) => {
      const avatarImageUrl = memberAvatarImageUrl(org.domain, row.user.id);
      return {
        subject: row.user.id,
        userId: row.user.id,
        orgRole: row.role,
        avatarImageUrl,
        identity: { displayName: row.user.name, avatarImageUrl, email: row.user.email },
      };
    }),
    total,
    meta,
    permissions: { addMember: true, searchMemberCandidates: true },
  };
}
