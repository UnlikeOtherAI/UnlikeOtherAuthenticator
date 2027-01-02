import { Prisma, type PrismaClient } from '@prisma/client';

import { avatarImageBaseUrl, publicTeamAvatarImageUrl } from '../utils/avatar-url.js';
import { GUEST_ROLE } from './role-grants.js';
import type { SidebarPendingInvite, TeamEntry } from './team-directory.service.js';

type FastSidebarTeamRow = {
  _fp: number;
  team_id: string | null;
  role: string | null;
  org_id: string | null;
  name: string | null;
  slug: string | null;
  icon_url: string | null;
  updated_at: Date | null;
  org_name: string | null;
  org_slug: string | null;
  last_login_at: Date | null;
  guest_invite_id: string | null;
  guest_client_reference: string | null;
};

type FastPendingInviteRow = {
  _fp: number;
  id: string | null;
  org_id: string | null;
  team_id: string | null;
  team_name: string | null;
  org_name: string | null;
  org_slug: string | null;
  invited_by_name: string | null;
  inviter_user_name: string | null;
  expires_at: Date | null;
};

function compareTeamEntries(a: TeamEntry, b: TeamEntry): number {
  const aTime = a.lastLoginAt ? a.lastLoginAt.getTime() : null;
  const bTime = b.lastLoginAt ? b.lastLoginAt.getTime() : null;
  if (aTime !== bTime) {
    if (aTime === null) return 1;
    if (bTime === null) return -1;
    return bTime - aTime;
  }
  return a.name.localeCompare(b.name);
}

/**
 * Single-SQL fast path for `buildSidebarTeams` when the directory and refresh-token
 * reads share one client (such as `/org/me`'s pinned admin transaction).
 */
export async function tryFastBuildSidebarTeams(
  prisma: Partial<PrismaClient>,
  params: { userId: string; domain: string; allActive: boolean; now: Date },
): Promise<TeamEntry[] | null> {
  if (typeof prisma.$queryRaw !== 'function') return null;

  const rows = await prisma.$queryRaw<FastSidebarTeamRow[]>(Prisma.sql`
    WITH direct_teams AS (
      SELECT tm.team_id, tm.team_role AS role, 1 AS priority
      FROM team_members tm
      JOIN teams t ON t.id = tm.team_id AND t.lifecycle_status = 'ACTIVE'
      JOIN organisations o ON o.id = t.org_id AND o.lifecycle_status = 'ACTIVE'
        AND (${params.allActive} OR o.domain = ${params.domain})
      JOIN org_members om ON om.org_id = o.id AND om.user_id = ${params.userId} AND om.status = 'ACTIVE'
      WHERE tm.user_id = ${params.userId}
        AND tm.status = 'ACTIVE'
        AND (tm.team_role <> 'guest' OR tm.guest_domain = ${params.domain})
    ),
    managed_teams AS (
      SELECT t.id AS team_id,
             CASE WHEN o.owner_id = ${params.userId} THEN 'owner' ELSE om.role END AS role,
             2 AS priority
      FROM teams t
      JOIN organisations o ON o.id = t.org_id AND o.lifecycle_status = 'ACTIVE'
        AND (${params.allActive} OR o.domain = ${params.domain})
      JOIN org_members om ON om.org_id = o.id AND om.user_id = ${params.userId} AND om.status = 'ACTIVE'
      JOIN users u ON u.id = ${params.userId} AND u.lifecycle_status = 'ACTIVE'
        AND (u.account_expires_at IS NULL OR u.account_expires_at > ${params.now})
      WHERE t.lifecycle_status = 'ACTIVE'
        AND (o.owner_id = ${params.userId} OR om.role IN ('owner', 'admin'))
    ),
    combined AS (
      SELECT DISTINCT ON (team_id) team_id, role
      FROM (SELECT * FROM direct_teams UNION ALL SELECT * FROM managed_teams) u
      ORDER BY team_id, priority DESC
    )
    SELECT
      1 AS _fp,
      c.team_id,
      c.role,
      t.org_id,
      t.name,
      t.slug,
      t.icon_url,
      t.updated_at,
      o.name AS org_name,
      o.slug AS org_slug,
      rl.last_login_at,
      gi.invite_id AS guest_invite_id,
      gi.client_reference AS guest_client_reference
    FROM (SELECT 1) _one
    LEFT JOIN combined c ON TRUE
    LEFT JOIN teams t ON t.id = c.team_id
    LEFT JOIN organisations o ON o.id = t.org_id
    LEFT JOIN LATERAL (
      SELECT MAX(rt.created_at) AS last_login_at
      FROM refresh_tokens rt
      WHERE c.team_id IS NOT NULL
        AND rt.user_id = ${params.userId}
        AND rt.domain = ${params.domain}
        AND rt.team_id = c.team_id
    ) rl ON TRUE
    LEFT JOIN LATERAL (
      SELECT ti.id AS invite_id, ti.client_reference
      FROM team_invites ti
      WHERE c.team_id IS NOT NULL
        AND c.role = 'guest'
        AND ti.team_id = c.team_id
        AND ti.accepted_user_id = ${params.userId}
        AND ti.accepted_at IS NOT NULL
      ORDER BY ti.accepted_at DESC, ti.id DESC
      LIMIT 1
    ) gi ON TRUE
  `);

  if (!rows?.[0] || rows[0]._fp !== 1) return null;
  if (!rows[0].team_id) return [];

  const avatarBaseUrl = avatarImageBaseUrl();
  const entries: TeamEntry[] = [];
  for (const row of rows) {
    if (!row.team_id || !row.org_id || !row.name || !row.slug || !row.org_name || !row.org_slug || !row.role) {
      continue;
    }
    entries.push({
      teamId: row.team_id,
      orgId: row.org_id,
      name: row.name,
      slug: row.slug,
      orgName: row.org_name,
      orgSlug: row.org_slug,
      iconUrl: row.icon_url,
      avatarImageUrl: publicTeamAvatarImageUrl({
        baseUrl: avatarBaseUrl,
        teamId: row.team_id,
        updatedAt: row.updated_at ?? new Date(0),
      }),
      role: row.role,
      ...(row.role === GUEST_ROLE
        ? {
            guestInvitation: row.guest_invite_id
              ? { inviteId: row.guest_invite_id, clientReference: row.guest_client_reference }
              : null,
          }
        : {}),
      lastLoginAt: row.last_login_at,
    });
  }

  return entries.sort(compareTeamEntries);
}

/**
 * Single-SQL fast path for `buildSidebarPendingInvites` joining team, org, and inviter name.
 */
export async function tryFastBuildSidebarPendingInvites(
  invitePrisma: Partial<PrismaClient>,
  params: {
    email: string;
    userId: string;
    userKey: string | null;
    domain: string;
    allActive: boolean;
    now: Date;
  },
): Promise<SidebarPendingInvite[] | null> {
  if (typeof invitePrisma.$queryRaw !== 'function') return null;

  const hasUserKey = Boolean(params.userKey);
  const rows = await invitePrisma.$queryRaw<FastPendingInviteRow[]>(Prisma.sql`
    WITH matched AS (
      SELECT ti.id, ti.org_id, ti.team_id,
             t.name AS team_name, o.name AS org_name, o.slug AS org_slug,
             ti.invited_by_name, u_inv.name AS inviter_user_name,
             ti.expires_at, ti.created_at
      FROM team_invites ti
      JOIN teams t ON t.id = ti.team_id AND t.lifecycle_status = 'ACTIVE'
      JOIN organisations o ON o.id = ti.org_id AND o.lifecycle_status = 'ACTIVE'
      LEFT JOIN users u_inv ON ti.invited_by_user_id IS NOT NULL AND u_inv.id = ti.invited_by_user_id
      WHERE ti.email = ${params.email}
        AND (ti.expected_user_key IS NULL OR (${hasUserKey} AND ti.expected_user_key = ${params.userKey}))
        AND ti.accepted_at IS NULL
        AND ti.declined_at IS NULL
        AND ti.revoked_at IS NULL
        AND ti.approval_status IN ('NOT_REQUIRED', 'APPROVED')
        AND (ti.expires_at IS NULL OR ti.expires_at > ${params.now})
        AND (ti.team_role <> 'guest' OR ti.issuer_domain = ${params.domain})
        AND (
          o.domain = ${params.domain}
          OR (${params.allActive} AND EXISTS (
            SELECT 1 FROM org_members om
            WHERE om.org_id = o.id AND om.user_id = ${params.userId} AND om.status = 'ACTIVE'
          ))
        )
      ORDER BY ti.created_at ASC, ti.id ASC
    )
    SELECT 1 AS _fp, m.id, m.org_id, m.team_id, m.team_name, m.org_name, m.org_slug,
           m.invited_by_name, m.inviter_user_name, m.expires_at
    FROM (SELECT 1) _one
    LEFT JOIN matched m ON TRUE
  `);

  if (!rows?.[0] || rows[0]._fp !== 1) return null;
  if (!rows[0].id) return [];

  const result: SidebarPendingInvite[] = [];
  for (const row of rows) {
    if (!row.id || !row.org_id || !row.team_id || !row.team_name || !row.org_name || !row.org_slug) {
      continue;
    }
    const stored = row.invited_by_name?.trim() || null;
    const inviter = stored ?? (row.inviter_user_name?.trim() || null);
    result.push({
      inviteId: row.id,
      orgId: row.org_id,
      orgName: row.org_name,
      orgSlug: row.org_slug,
      teamId: row.team_id,
      teamName: row.team_name,
      invitedBy: inviter,
      expiresAt: row.expires_at,
    });
  }
  return result;
}
