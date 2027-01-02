import { Prisma, type PrismaClient, type SessionAssurance } from '@prisma/client';

import type { AgentGrantEvidence } from './agent-connection-grant-evidence.service.js';
import type { OrgContext } from './org-context.service.js';
import { GUEST_ROLE } from './role-grants.js';

type FastOrgContextRow = {
  _fp: number;
  org_id: string | null;
  org_role: string | null;
  tenant_slug: string | null;
  owner_id: string | null;
  policy_enforcement: string | null;
  unpaid_team_ids: Array<string | null> | null;
  team_memberships: Array<{ teamId: string; teamRole: string }> | null;
  managed_team_ids: string[] | null;
  group_memberships: Array<{ groupId: string; isAdmin: boolean }> | null;
};

/**
 * Single-SQL fast path for `getActiveUserOrgContext`.
 * Collapses org membership, org SSO policy check, unpaid seat lookup,
 * direct team memberships, org-managed teams, and optional group memberships
 * into one round trip. Falls back (`{ handled: false }`) when the client lacks
 * `$queryRaw`, when `authenticationEvidenceId` or `agentGrant` is present, or
 * when the org enforces an active SSO policy.
 */
export async function tryFastGetActiveUserOrgContext(
  prisma: Partial<PrismaClient>,
  params: {
    userId: string;
    domain: string;
    orgId?: string;
    groupsEnabled?: boolean;
    allowCrossDomain?: boolean;
    authenticationEvidenceId?: string;
    agentGrant?: AgentGrantEvidence;
    prevalidatedAssurance?: SessionAssurance | null;
  },
): Promise<{ handled: false } | { handled: true; context: OrgContext | null }> {
  if (typeof prisma.$queryRaw !== 'function') return { handled: false };
  if (params.authenticationEvidenceId || params.agentGrant) return { handled: false };

  const now = new Date();
  const filterOrg = Boolean(params.orgId);
  const allowCrossDomain = Boolean(params.allowCrossDomain);
  const groupsEnabled = Boolean(params.groupsEnabled);

  const rows = await prisma.$queryRaw<FastOrgContextRow[]>(Prisma.sql`
    WITH om AS (
      SELECT m.org_id, m.role, o.slug AS tenant_slug, o.owner_id
      FROM org_members m
      JOIN users u ON u.id = m.user_id
        AND u.lifecycle_status = 'ACTIVE'
        AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
      JOIN organisations o ON o.id = m.org_id
        AND o.lifecycle_status = 'ACTIVE'
        AND (${allowCrossDomain} OR o.domain = ${params.domain})
      WHERE m.user_id = ${params.userId}
        AND (${!filterOrg} OR m.org_id = ${params.orgId ?? null})
        AND m.status = 'ACTIVE'
        AND (
          m.role <> 'guest'
          OR EXISTS (
            SELECT 1 FROM teams t
            JOIN team_members tm ON tm.team_id = t.id
            WHERE t.org_id = o.id
              AND tm.user_id = ${params.userId}
              AND tm.status = 'ACTIVE'
              AND tm.team_role = 'guest'
              AND tm.guest_domain = ${params.domain}
          )
        )
      LIMIT 1
    )
    SELECT
      1 AS _fp,
      om.org_id,
      om.role AS org_role,
      om.tenant_slug,
      om.owner_id,
      osp.enforcement AS policy_enforcement,
      CASE WHEN om.org_id IS NOT NULL THEN (
        SELECT COALESCE(json_agg(s.team_id), '[]'::json)
        FROM billing_pending_product_seats(om.org_id, ${params.userId}, ${params.domain}) s
      ) ELSE NULL END AS unpaid_team_ids,
      CASE WHEN om.org_id IS NOT NULL THEN (
        SELECT COALESCE(
          json_agg(json_build_object('teamId', tm.team_id, 'teamRole', tm.team_role) ORDER BY tm.team_id ASC),
          '[]'::json
        )
        FROM team_members tm
        JOIN teams t ON t.id = tm.team_id
        WHERE tm.user_id = ${params.userId}
          AND tm.status = 'ACTIVE'
          AND t.org_id = om.org_id
          AND t.lifecycle_status = 'ACTIVE'
          AND (tm.team_role <> 'guest' OR tm.guest_domain = ${params.domain})
      ) ELSE NULL END AS team_memberships,
      CASE WHEN om.org_id IS NOT NULL AND (om.role IN ('owner', 'admin') OR om.owner_id = ${params.userId}) THEN (
        SELECT COALESCE(array_agg(t.id ORDER BY t.id ASC), ARRAY[]::text[])
        FROM teams t
        WHERE t.org_id = om.org_id AND t.lifecycle_status = 'ACTIVE'
      ) ELSE NULL END AS managed_team_ids,
      CASE WHEN om.org_id IS NOT NULL AND ${groupsEnabled} THEN (
        SELECT COALESCE(
          json_agg(json_build_object('groupId', gm.group_id, 'isAdmin', gm.is_admin) ORDER BY gm.group_id ASC),
          '[]'::json
        )
        FROM group_members gm
        JOIN groups g ON g.id = gm.group_id
        WHERE gm.user_id = ${params.userId} AND g.org_id = om.org_id
      ) ELSE NULL END AS group_memberships
    FROM (SELECT 1) _one
    LEFT JOIN om ON TRUE
    LEFT JOIN org_sso_policies osp ON om.org_id IS NOT NULL
      AND osp.client_domain = ${params.domain}
      AND osp.org_id = om.org_id
  `);

  const r = rows?.[0];
  if (!r || r._fp !== 1) return { handled: false };
  if (!r.org_id || !r.org_role || !r.tenant_slug) {
    return { handled: true, context: null };
  }

  // If the org has an active SSO enforcement policy, fall back to assertOrgAccessPolicy
  // unless we already have a prevalidated SSO proof for this exact org.
  if (r.policy_enforcement && r.policy_enforcement !== 'off') {
    const pre = params.prevalidatedAssurance;
    const satisfiedByPrevalidated =
      pre !== null &&
      pre !== undefined &&
      pre.userId === params.userId &&
      pre.clientDomain === params.domain &&
      pre.orgId === r.org_id &&
      pre.method === 'sso';
    if (!satisfiedByPrevalidated) return { handled: false };
  }

  const unpaid = r.unpaid_team_ids ?? [];
  if (unpaid.some((teamId) => teamId === null)) {
    return { handled: true, context: null };
  }
  const unpaidTeamIds = unpaid.length > 0
    ? new Set(unpaid.filter((teamId): teamId is string => typeof teamId === 'string'))
    : null;

  const teamRoles: Record<string, string> = {};
  const teams: string[] = [];
  for (const row of r.team_memberships ?? []) {
    if (unpaidTeamIds?.has(row.teamId)) continue;
    teamRoles[row.teamId] = row.teamRole;
    teams.push(row.teamId);
  }

  const isOrgManager = r.org_role === 'owner' || r.org_role === 'admin' || r.owner_id === params.userId;
  if (isOrgManager) {
    const managerRole = r.owner_id === params.userId ? 'owner' : r.org_role;
    for (const teamId of teams) {
      if (teamRoles[teamId] === GUEST_ROLE) teamRoles[teamId] = managerRole;
    }
    const existing = new Set(teams);
    for (const teamId of r.managed_team_ids ?? []) {
      if (unpaidTeamIds?.has(teamId) || existing.has(teamId)) continue;
      teams.push(teamId);
      teamRoles[teamId] = managerRole;
    }
    teams.sort();
  }

  const context: OrgContext = {
    org_id: r.org_id,
    tenant_slug: r.tenant_slug,
    org_role: r.org_role,
    teams,
    team_roles: teamRoles,
  };

  if (groupsEnabled) {
    const groupMemberships = r.group_memberships ?? [];
    const groups = groupMemberships.map((row) => row.groupId);
    const groupAdmins = groupMemberships.filter((row) => row.isAdmin).map((row) => row.groupId);
    if (groups.length > 0) context.groups = groups;
    if (groupAdmins.length > 0) context.group_admin = groupAdmins;
  }

  return { handled: true, context };
}
