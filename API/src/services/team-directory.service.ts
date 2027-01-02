import { requireIdentityEmail } from './entity-lifecycle.service.js';
import { productTeamMemberWhere } from './guest-membership.js';
import { GUEST_ROLE } from './role-grants.js';
import { organisationManagedTeams } from './organisation-team-authority.service.js';
import type { PrismaClient } from '@prisma/client';

import { getAdminPrisma, getPrisma } from '../db/prisma.js';
import { avatarImageBaseUrl, publicTeamAvatarImageUrl } from '../utils/avatar-url.js';
import { resolveInviterLabel } from './invite-inviter-label.service.js';
import { pendingInviteWhereForCaller } from './pending-invite-scope.service.js';
import {
  type ProductTeamPolicy,
} from './product-team-policy.service.js';
import {
  tryFastBuildSidebarPendingInvites,
  tryFastBuildSidebarTeams,
} from './team-directory-fast.service.js';

// Gap-fix A Task 1 (design §11.4 "sidebar team stack" + §11.3 icons): the `GET /org/me`
// sidebar enrichment. Split out of `org-context.service.ts` (per the gap-fix spec) rather than
// grown inline — a distinct read concern (refresh-token aggregation + the shared pending-invite
// eligibility filter) with its own mock surface for unit tests, and keeps both files well under
// the project's 500-line cap.

export type TeamEntry = {
  teamId: string;
  orgId: string;
  name: string;
  slug: string;
  orgName: string;
  /**
   * The organisation's slug — its tenant DNS label.
   *
   * Present so a product can build a team's address without a second lookup:
   * a team slug is unique only inside its organisation, so it is never a
   * hostname on its own (Docs/brief.md, "Tenant Subdomain Contract"). The
   * picker lists teams across organisations, which is exactly where the
   * organisation label is not already known from `active.tenantSlug`.
   */
  orgSlug: string;
  iconUrl: string | null;
  /** Public, always-resolving team image: uploaded → proxied iconUrl → generated. */
  avatarImageUrl: string;
  role: string;
  /**
   * Present only when `role` is `guest`: the accepted invitation that made this guest standing —
   * the latest one this person accepted into the team. `inviteId` changes whenever the standing
   * does (removed, then invited again), and `clientReference` is the inviting product's own
   * reference for that invitation, or null when it gave none.
   */
  guestInvitation?: { inviteId: string; clientReference: string | null } | null;
  // Most recent session opened for this team (max(createdAt) of the caller's scoped refresh
  // tokens); null when no scoped session was ever opened (e.g. pre-chooser sessions, which carry a
  // null teamId, or a team never actually signed into).
  lastLoginAt: Date | null;
};

export type SidebarPendingInvite = {
  inviteId: string;
  orgId: string;
  /**
   * The inviting organisation's name and slug.
   *
   * An invitation can name a team in an organisation the caller is not signed
   * into, and two organisations can each own a team called "General" — so a
   * product cannot label the card from the singular `org.org_id` block or from
   * `team_directory` (which lists teams the caller is already a member of, and
   * therefore never contains the invited team).
   */
  orgName: string;
  orgSlug: string;
  teamId: string;
  teamName: string;
  invitedBy: string | null;
  expiresAt: Date | null;
};

type TeamDirectoryPrisma = {
  team: PrismaClient['team'];
  teamMember: Pick<PrismaClient['teamMember'], 'findMany'>;
  refreshToken: Pick<PrismaClient['refreshToken'], 'groupBy'>;
  user: Pick<PrismaClient['user'], 'findUnique'>;
  teamInvite: Pick<PrismaClient['teamInvite'], 'findMany'>;
};

type TeamDirectoryDeps = {
  crossProductPrisma?: Pick<PrismaClient, 'teamMember'|'team'>;
  /**
   * The client the pending-invite read runs on. Defaults to the BYPASSRLS admin
   * client for the reason spelled out on `buildSidebarPendingInvites`: the
   * `team_invites` RLS policy is keyed on `app.org_id` alone, so the request's
   * own tenant transaction can only ever see invitations belonging to the
   * organisation the access token is scoped to.
   */
  invitePrisma?: Pick<PrismaClient, 'teamInvite' | 'user'>;
  policy?: ProductTeamPolicy;
  prisma?: TeamDirectoryPrisma;
  now?: () => Date;
  /** Pre-loaded ACTIVE caller identity from the same transaction (skips duplicate user lookup). */
  callerUser?: { email: string | null; userKey: string | null };
};

function compareTeamEntries(a: TeamEntry, b: TeamEntry): number {
  const aTime = a.lastLoginAt ? a.lastLoginAt.getTime() : null;
  const bTime = b.lastLoginAt ? b.lastLoginAt.getTime() : null;

  if (aTime !== bTime) {
    // nulls last
    if (aTime === null) return 1;
    if (bTime === null) return -1;
    return bTime - aTime; // desc
  }

  return a.name.localeCompare(b.name);
}

/**
 * The sidebar team stack (design §11.4): one entry per ACTIVE team membership the caller may
 * enter. A product with the server-owned `all_active_memberships` policy receives the same
 * cross-product directory as its authenticated chooser; otherwise this remains domain-scoped.
 *
 * `lastLoginAt` is derived from the caller's own `refresh_tokens` rows (`max(createdAt)` scoped by
 * `userId` + `domain` + `teamId`). `refresh_tokens` is RLS-classified as a *domain*-scoped table
 * (its SELECT policy is `domain = current_setting('app.domain')`), not an org_id-scoped one —
 * unlike `teams`/`team_members`/`org_members`. A tenant transaction with this domain can read
 * the caller's own refresh-token rows. `/org/me` supplies its one pinned admin
 * authority transaction for the complete bootstrap projection (RLS §10.15). The explicit
 * user/domain filters keep login recency product-scoped on either client, and the directory
 * independently requires ACTIVE org membership plus ACTIVE org/team lifecycle.
 */
export async function buildSidebarTeams(
  params: { userId: string; domain: string },
  deps?: TeamDirectoryDeps,
): Promise<TeamEntry[]> {
  const prisma = deps?.prisma ?? (getPrisma() as unknown as TeamDirectoryPrisma);
  const policy = deps?.policy ?? { scope: 'client_domain' as const };
  const allActive = policy.scope === 'all_active_memberships';
  const directoryClient = allActive ? (deps?.crossProductPrisma ?? getAdminPrisma()) : prisma;

  if (directoryClient === prisma) {
    const fast = await tryFastBuildSidebarTeams(prisma as Partial<PrismaClient>, {
      userId: params.userId,
      domain: params.domain,
      allActive,
      now: deps?.now ? deps.now() : new Date(),
    });
    if (fast !== null) return fast;
  }

  // Under `all_active_memberships`, the cross-product query is a strict superset of the
  // same-domain query — run it once alongside `organisationManagedTeams` in a single wave.
  const [memberships, managedTeams] = await Promise.all([
    directoryClient.teamMember.findMany({
      where: {
        userId: params.userId,
        status: 'ACTIVE',
        AND: [productTeamMemberWhere(params.domain)],
        team: {
          lifecycleStatus: 'ACTIVE',
          org: {
            ...(allActive ? {} : { domain: params.domain }),
            lifecycleStatus: 'ACTIVE',
            members: { some: { userId: params.userId, status: 'ACTIVE' } },
          },
        },
      },
      select: {
        teamId: true,
        teamRole: true,
        team: {
          select: {
            orgId: true,
            name: true,
            slug: true,
            iconUrl: true,
            updatedAt: true,
            org: { select: { name: true, slug: true } },
          },
        },
      },
    }),
    organisationManagedTeams(directoryClient, {
      userId: params.userId,
      ...(allActive ? {} : { domain: params.domain }),
    }),
  ]);

  const directoryMemberships = [
    ...new Map(
      [...memberships, ...managedTeams].map((membership) => [membership.teamId, membership]),
    ).values(),
  ];
  if (directoryMemberships.length === 0) return [];

  // Login recency remains limited to this product's domain. Cross-product access grants a
  // team directory, not another product's session history.
  const teamIds = directoryMemberships.map((membership) => membership.teamId);
  const guestTeamIds = directoryMemberships
    .filter((membership) => membership.teamRole === GUEST_ROLE)
    .map((membership) => membership.teamId);
  const [loginRows, guestInvitations] = await Promise.all([
    prisma.refreshToken.groupBy({
      by: ['teamId'],
      where: {
        userId: params.userId,
        domain: params.domain,
        teamId: { in: teamIds },
      },
      _max: { createdAt: true },
    }),
    latestAcceptedGuestInvitations(prisma, {
      userId: params.userId,
      teamIds: guestTeamIds,
    }),
  ]);

  const lastLoginByTeam = new Map<string, Date>();
  for (const row of loginRows) {
    if (row.teamId && row._max.createdAt) {
      lastLoginByTeam.set(row.teamId, row._max.createdAt);
    }
  }

  const avatarBaseUrl = avatarImageBaseUrl();
  const entries: TeamEntry[] = directoryMemberships.map((membership) => ({
    teamId: membership.teamId,
    orgId: membership.team.orgId,
    name: membership.team.name,
    slug: membership.team.slug,
    orgName: membership.team.org.name,
    orgSlug: membership.team.org.slug,
    iconUrl: membership.team.iconUrl,
    avatarImageUrl: publicTeamAvatarImageUrl({
      baseUrl: avatarBaseUrl,
      teamId: membership.teamId,
      updatedAt: membership.team.updatedAt,
    }),
    role: membership.teamRole,
    ...(membership.teamRole === GUEST_ROLE
      ? { guestInvitation: guestInvitations.get(membership.teamId) ?? null }
      : {}),
    lastLoginAt: lastLoginByTeam.get(membership.teamId) ?? null,
  }));

  return entries.sort(compareTeamEntries);
}

/** For each guest team: the newest invitation this person accepted into it. */
async function latestAcceptedGuestInvitations(
  prisma: TeamDirectoryPrisma,
  params: { userId: string; teamIds: string[] },
): Promise<Map<string, { inviteId: string; clientReference: string | null }>> {
  const latest = new Map<string, { inviteId: string; clientReference: string | null }>();
  if (params.teamIds.length === 0) return latest;
  const rows = await prisma.teamInvite.findMany({
    where: { teamId: { in: params.teamIds }, acceptedUserId: params.userId, acceptedAt: { not: null } },
    orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
    select: { id: true, teamId: true, clientReference: true },
  });
  for (const row of rows) {
    if (!latest.has(row.teamId)) latest.set(row.teamId, { inviteId: row.id, clientReference: row.clientReference });
  }
  return latest;
}

/**
 * The sidebar's `pending_invites[]` (design §11.4): same eligibility filter as the chooser's
 * `buildSessionChoices` (`pendingInviteStatusWhere`, `includePendingApproval` defaults to false —
 * an invite still awaiting member-invite approval isn't a real pending invite for the invitee yet).
 *
 * **Why this read does not use the request's tenant transaction.** `team_invites` is
 * org_id-scoped under RLS — `team_invites_select` is `org_id = app.org_id` and nothing else
 * (20260423000001_rls_enable_policies) — and `/org/me` runs its transaction with `app.org_id`
 * resolved from the caller's access token. Reading invitations there answers only for the one
 * organisation the token is scoped to, and silently drops every invitation from a sibling
 * organisation: exactly the "the chooser offers it at sign-in, the product never sees it"
 * defect. A user's own pending invitations are not tenant data of the organisation they are
 * signed into, so `/org/me` passes its same pinned admin transaction. The read is bounded by the two filters that
 * actually define it — the caller's OWN verified address (resolved from their user row, never
 * from a parameter) and the product's organisation reach.
 *
 * The filter itself is `pendingInviteWhereForCaller`, which the hosted chooser
 * (`buildSessionChoices`) now uses too, so the two surfaces answer with one set rather than
 * merely intending to.
 */
export async function buildSidebarPendingInvites(
  params: { userId: string; domain: string },
  deps?: TeamDirectoryDeps,
): Promise<SidebarPendingInvite[]> {
  const prisma = deps?.prisma ?? (getPrisma() as unknown as TeamDirectoryPrisma);
  const now = deps?.now ? deps.now() : new Date();

  const user = deps?.callerUser ?? await prisma.user.findUnique({
    where: { lifecycleStatus: 'ACTIVE', id: params.userId },
    select: { email: true, userKey: true },
  });
  if (!user || !user.email) return [];

  const invitePrisma = deps?.invitePrisma ?? getAdminPrisma();
  const policy = deps?.policy ?? { scope: 'client_domain' as const };

  const fastInvites = await tryFastBuildSidebarPendingInvites(invitePrisma as Partial<PrismaClient>, {
    email: requireIdentityEmail(user.email),
    userId: params.userId,
    userKey: user.userKey ?? null,
    domain: params.domain,
    allActive: policy.scope === 'all_active_memberships',
    now,
  });
  if (fastInvites !== null) return fastInvites;

  const invites = await invitePrisma.teamInvite.findMany({
    where: pendingInviteWhereForCaller({
      email: requireIdentityEmail(user.email),
      userId: params.userId,
      userKey: user.userKey,
      domain: params.domain,
      policy,
      now,
    }),
    select: {
      id: true,
      orgId: true,
      teamId: true,
      team: { select: { name: true } },
      org: { select: { name: true, slug: true } },
      invitedByName: true,
      invitedByUserId: true,
      expiresAt: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  // The inviter may be recorded as a user id alone (every member-initiated invitation is), and
  // that user can belong to a sibling organisation — resolve on the same client as the rows.
  const invitedBy = await resolveInviterLabel(invites, { prisma: invitePrisma });

  return invites.map((row) => ({
    inviteId: row.id,
    orgId: row.orgId,
    orgName: row.org.name,
    orgSlug: row.org.slug,
    teamId: row.teamId,
    teamName: row.team.name,
    invitedBy: invitedBy(row),
    expiresAt: row.expiresAt,
  }));
}
