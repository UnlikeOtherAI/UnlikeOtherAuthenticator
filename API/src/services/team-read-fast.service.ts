import { Prisma, type PrismaClient } from '@prisma/client';

import { AppError } from '../utils/errors.js';
import {
  toTeamMemberRecord,
  toTeamRecord,
  type OrgServicePrisma,
  type TeamWithMembersRecord,
} from './team.service.base.js';

type FastTeamRow = {
  _fp: number;
  org_id: string | null;
  org_domain: string | null;
  actor_role: string | null;
  team_id: string | null;
  team_org_id: string | null;
  group_id: string | null;
  name: string | null;
  slug: string | null;
  description: string | null;
  is_default: boolean | null;
  join_policy: string | null;
  icon_url: string | null;
  created_at: Date | null;
  updated_at: Date | null;
  members: Array<{
    id: string;
    teamId: string;
    userId: string;
    teamRole: string;
    createdAt: string;
    updatedAt: string;
  }> | null;
};

/**
 * Single-SQL RLS-scoped fast path for `getTeam`: collapses organisation lookup,
 * actor org-membership authorization, team visibility, and active team members
 * from 4 sequential Prisma queries into 1 round trip.
 */
export async function tryFastGetTeam(
  prisma: OrgServicePrisma,
  params: { orgId: string; teamId: string; actorUserId?: string },
): Promise<{ orgId: string; orgDomain: string; team: TeamWithMembersRecord } | null> {
  const rawPrisma = prisma as Partial<PrismaClient>;
  if (typeof rawPrisma.$queryRaw !== 'function' || 'mock' in rawPrisma.$queryRaw) {
    return null;
  }

  const hasActor = Boolean(params.actorUserId);
  const now = new Date();

  const fastRows = await rawPrisma.$queryRaw<FastTeamRow[]>(Prisma.sql`
    WITH org AS (
      SELECT o.id, o.domain, o.owner_id
      FROM organisations o
      WHERE o.id = ${params.orgId} AND o.lifecycle_status = 'ACTIVE'
      LIMIT 1
    ),
    actor_om AS (
      SELECT om.role
      FROM org_members om
      JOIN org ON org.id = om.org_id
      JOIN users u ON u.id = om.user_id
        AND u.lifecycle_status = 'ACTIVE'
        AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
      WHERE ${hasActor} AND om.user_id = ${params.actorUserId ?? null} AND om.status = 'ACTIVE'
      LIMIT 1
    ),
    tm_row AS (
      SELECT t.id, t.org_id, t.group_id, t.name, t.slug, t.description, t.is_default,
             t.join_policy::text AS join_policy, t.icon_url, t.created_at, t.updated_at
      FROM teams t
      JOIN org ON org.id = t.org_id
      WHERE t.id = ${params.teamId}
        AND t.lifecycle_status = 'ACTIVE'
        AND (
          NOT ${hasActor}
          OR t.join_policy <> 'HIDDEN'
          OR EXISTS (
            SELECT 1 FROM team_members m
            WHERE m.team_id = t.id AND m.user_id = ${params.actorUserId ?? null} AND m.status = 'ACTIVE'
          )
          OR (
            (org.owner_id = ${params.actorUserId ?? null} OR EXISTS (SELECT 1 FROM actor_om WHERE role IN ('owner', 'admin')))
            AND EXISTS (SELECT 1 FROM actor_om)
          )
        )
      LIMIT 1
    )
    SELECT
      1 AS _fp,
      org.id AS org_id,
      org.domain AS org_domain,
      actor_om.role AS actor_role,
      tm_row.id AS team_id,
      tm_row.org_id AS team_org_id,
      tm_row.group_id,
      tm_row.name,
      tm_row.slug,
      tm_row.description,
      tm_row.is_default,
      tm_row.join_policy,
      tm_row.icon_url,
      tm_row.created_at,
      tm_row.updated_at,
      CASE WHEN tm_row.id IS NOT NULL THEN COALESCE((
        SELECT json_agg(json_build_object(
          'id', m.id, 'teamId', m.team_id, 'userId', m.user_id,
          'teamRole', m.team_role, 'createdAt', m.created_at, 'updatedAt', m.updated_at
        ) ORDER BY m.created_at DESC)
        FROM team_members m
        WHERE m.team_id = tm_row.id AND m.status = 'ACTIVE'
      ), '[]'::json) ELSE NULL END AS members
    FROM (SELECT 1) _one
    LEFT JOIN org ON TRUE
    LEFT JOIN actor_om ON TRUE
    LEFT JOIN tm_row ON TRUE
  `);

  const fr = fastRows?.[0];
  if (!fr || fr._fp !== 1) return null;
  if (!fr.org_id || !fr.org_domain) throw new AppError('NOT_FOUND', 404);
  if (hasActor && (!fr.actor_role || fr.actor_role === 'guest')) {
    throw new AppError('FORBIDDEN', 403);
  }
  if (!fr.team_id || !fr.team_org_id || !fr.name || !fr.slug || !fr.created_at || !fr.updated_at) {
    throw new AppError('NOT_FOUND', 404);
  }

  const orgDomain = fr.org_domain;
  return {
    orgId: fr.org_id,
    orgDomain,
    team: {
      ...toTeamRecord(
        {
          id: fr.team_id,
          orgId: fr.team_org_id,
          groupId: fr.group_id,
          name: fr.name,
          slug: fr.slug,
          description: fr.description,
          isDefault: Boolean(fr.is_default),
          joinPolicy: fr.join_policy ?? 'INVITE_ONLY',
          iconUrl: fr.icon_url,
          createdAt: fr.created_at instanceof Date ? fr.created_at : new Date(fr.created_at),
          updatedAt: fr.updated_at instanceof Date ? fr.updated_at : new Date(fr.updated_at),
        },
        orgDomain,
      ),
      members: (fr.members ?? []).map((member) =>
        toTeamMemberRecord(
          {
            id: member.id,
            teamId: member.teamId,
            userId: member.userId,
            teamRole: member.teamRole,
            createdAt: new Date(member.createdAt),
            updatedAt: new Date(member.updatedAt),
          },
          orgDomain,
        ),
      ),
    },
  };
}
