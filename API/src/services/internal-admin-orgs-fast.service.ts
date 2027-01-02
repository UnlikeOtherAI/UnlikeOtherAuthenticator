import { Prisma, type PrismaClient } from '@prisma/client';

import { avatarImageBaseUrl } from '../utils/avatar-url.js';
import {
  formatAdminOrganisation,
  listLimit,
  normalizeDomain,
  type AdminDomainSummary,
  type AdminLoginLogRow,
  type AdminOrganisationRow,
} from './internal-admin.service.base.js';
import {
  canUseFastSql,
  escapeIlike,
  formatFastUserRow,
  type UserFastJsonRow,
} from './internal-admin-list-fast.service.js';
import type { TwoFaPolicyValue } from './twofactor-policy.service.js';

type OrgFastJsonRow = {
  id: string;
  domain: string;
  name: string;
  slug: string;
  ownerId: string | null;
  createdAt: string;
  updatedAt: string;
  allowedEmailDomains: string[];
  allowedEmails: string[];
  twoFaPolicy: TwoFaPolicyValue | null;
  owner: { id: string; name: string | null; email: string } | null;
  domainRegistry: AdminDomainSummary | null;
  teams: Array<{
    id: string;
    orgId: string;
    name: string;
    description: string | null;
    isDefault: boolean;
    nessieInferenceGrant: string | null;
    lifecycleStatus: string;
    allowedEmailDomains: string[];
    allowedEmails: string[];
    members: Array<{ userId: string; teamRole: string }>;
    memberCount: number;
  }>;
  members: Array<{
    id: string;
    orgId: string;
    userId: string;
    role: string;
    status: string;
    user: { id: string; name: string | null; email: string; twoFaEnabled: boolean };
    lastLoginMethod: string | null;
    lastLoginAt: string | null;
  }>;
  invites: Array<{
    id: string;
    email: string;
    teamRole: string;
    orgRole: string | null;
    teamId: string;
    approvalStatus: string;
    acceptedAt: string | null;
    declinedAt: string | null;
    revokedAt: string | null;
    revokedReason: string | null;
    expiresAt: string;
    createdAt: string;
  }>;
};

function formatFastOrgRow(row: OrgFastJsonRow) {
  const latest = new Map<string, AdminLoginLogRow>();
  for (const m of row.members ?? []) {
    if (m.lastLoginAt) {
      latest.set(m.userId, {
        userId: m.userId,
        authMethod: m.lastLoginMethod ?? 'email',
        createdAt: new Date(m.lastLoginAt),
      });
    }
  }
  const adapted = {
    id: row.id,
    domain: row.domain,
    name: row.name,
    slug: row.slug,
    ownerId: row.ownerId,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    allowedEmailDomains: row.allowedEmailDomains ?? [],
    allowedEmails: row.allowedEmails ?? [],
    twoFaPolicy: row.twoFaPolicy,
    owner: row.owner,
    teams: (row.teams ?? []).map((t) => ({
      ...t,
      allowedEmailDomains: t.allowedEmailDomains ?? [],
      allowedEmails: t.allowedEmails ?? [],
      members: t.members ?? [],
      _count: { members: Number(t.memberCount ?? 0) },
    })),
    members: (row.members ?? []).map((m) => ({
      id: m.id,
      orgId: m.orgId,
      userId: m.userId,
      role: m.role,
      status: m.status,
      user: m.user,
    })),
    invites: (row.invites ?? []).map((inv) => ({
      id: inv.id,
      email: inv.email,
      teamRole: inv.teamRole,
      orgRole: inv.orgRole,
      teamId: inv.teamId,
      approvalStatus: inv.approvalStatus,
      acceptedAt: inv.acceptedAt ? new Date(inv.acceptedAt) : null,
      declinedAt: inv.declinedAt ? new Date(inv.declinedAt) : null,
      revokedAt: inv.revokedAt ? new Date(inv.revokedAt) : null,
      revokedReason: inv.revokedReason,
      expiresAt: new Date(inv.expiresAt),
      createdAt: new Date(inv.createdAt),
    })),
  } as unknown as AdminOrganisationRow;

  return formatAdminOrganisation(adapted, latest, row.domainRegistry);
}

/** Single-SQL fast path for `getAdminOrganisations` (collapses 10 queries into 1). */
export async function tryGetAdminOrganisationsFast(
  prisma: PrismaClient,
  limit?: number,
  options?: { q?: string; domain?: string },
) {
  if (!canUseFastSql(prisma)) return null;
  const take = listLimit(limit);
  const q = options?.q?.trim();
  const pattern = q ? escapeIlike(q) : null;
  const domain = options?.domain?.trim() ? normalizeDomain(options.domain) : null;

  const domainClause = domain ? Prisma.sql`AND o."domain" = ${domain}` : Prisma.empty;
  const searchClause = pattern
    ? Prisma.sql`AND (
        o."name" ILIKE ${pattern} ESCAPE '\'
        OR o."slug" ILIKE ${pattern} ESCAPE '\'
        OR o."domain" ILIKE ${pattern} ESCAPE '\'
        OR EXISTS (SELECT 1 FROM "client_domains" cdm WHERE cdm."domain" = o."domain" AND cdm."label" ILIKE ${pattern} ESCAPE '\')
        OR ow."email" ILIKE ${pattern} ESCAPE '\'
        OR ow."name" ILIKE ${pattern} ESCAPE '\'
      )`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<Array<{ _fp?: number; orgs: OrgFastJsonRow[] }>>(Prisma.sql`
    WITH base_orgs AS MATERIALIZED (
      SELECT o."id", o."domain", o."name", o."slug", o."owner_id", o."created_at", o."updated_at",
             o."allowed_email_domains", o."allowed_emails", o."two_fa_policy"::text AS two_fa_policy,
             ow."id" AS ow_id, ow."name" AS ow_name, ow."email" AS ow_email
      FROM "organisations" o
      LEFT JOIN "users" ow ON ow."id" = o."owner_id"
      WHERE TRUE ${domainClause} ${searchClause}
      ORDER BY o."created_at" DESC
      LIMIT ${take}
    ),
    distinct_member_users AS MATERIALIZED (
      SELECT DISTINCT om."user_id"
      FROM "org_members" om
      JOIN base_orgs bo ON bo."id" = om."org_id"
    ),
    latest_logins AS MATERIALIZED (
      SELECT dmu."user_id", l."auth_method", l."created_at"
      FROM distinct_member_users dmu
      CROSS JOIN LATERAL (
        SELECT ll."auth_method", ll."created_at"
        FROM "login_logs" ll
        WHERE ll."user_id" = dmu."user_id"
        ORDER BY ll."created_at" DESC
        LIMIT 1
      ) l
    ),
    domain_regs AS MATERIALIZED (
      SELECT LOWER(cd."domain") AS dom_key,
             json_build_object(
               'domain', cd."domain", 'label', cd."label",
               'allowedRedirectUrls', cd."allowed_redirect_urls",
               'twoFaPolicy', cd."two_fa_policy"::text
             ) AS reg_json
      FROM "client_domains" cd
      WHERE LOWER(cd."domain") IN (SELECT DISTINCT LOWER(bo."domain") FROM base_orgs bo)
    ),
    tm_by_team AS MATERIALIZED (
      SELECT tm."team_id",
             COUNT(*)::int AS member_count,
             json_agg(json_build_object('userId', tm."user_id", 'teamRole', tm."team_role")) AS members_json
      FROM "team_members" tm
      JOIN "teams" t ON t."id" = tm."team_id"
      JOIN base_orgs bo ON bo."id" = t."org_id"
      GROUP BY tm."team_id"
    ),
    teams_by_org AS MATERIALIZED (
      SELECT t."org_id",
             json_agg(json_build_object(
               'id', t."id", 'orgId', t."org_id", 'name', t."name", 'description', t."description",
               'isDefault', t."is_default", 'nessieInferenceGrant', t."nessie_inference_grant",
               'lifecycleStatus', t."lifecycle_status"::text,
               'allowedEmailDomains', t."allowed_email_domains", 'allowedEmails', t."allowed_emails",
               'memberCount', COALESCE(tbt.member_count, 0),
               'members', COALESCE(tbt.members_json, '[]'::json)
             )) AS teams_json
      FROM "teams" t
      JOIN base_orgs bo ON bo."id" = t."org_id"
      LEFT JOIN tm_by_team tbt ON tbt."team_id" = t."id"
      GROUP BY t."org_id"
    ),
    members_by_org AS MATERIALIZED (
      SELECT om."org_id",
             json_agg(json_build_object(
               'id', om."id", 'orgId', om."org_id", 'userId', om."user_id", 'role', om."role", 'status', om."status"::text,
               'user', json_build_object('id', u."id", 'name', u."name", 'email', u."email", 'twoFaEnabled', u."2fa_enabled"),
               'lastLoginMethod', ll."auth_method", 'lastLoginAt', ll."created_at"
             )) AS members_json
      FROM "org_members" om
      JOIN base_orgs bo ON bo."id" = om."org_id"
      JOIN "users" u ON u."id" = om."user_id"
      LEFT JOIN latest_logins ll ON ll."user_id" = om."user_id"
      GROUP BY om."org_id"
    ),
    invites_by_org AS MATERIALIZED (
      SELECT ti."org_id",
             json_agg(json_build_object(
               'id', ti."id", 'email', ti."email", 'teamRole', ti."team_role", 'orgRole', ti."org_role",
               'teamId', ti."team_id", 'approvalStatus', ti."approval_status"::text,
               'acceptedAt', ti."accepted_at", 'declinedAt', ti."declined_at",
               'revokedAt', ti."revoked_at", 'revokedReason', ti."revoked_reason",
               'expiresAt', ti."expires_at", 'createdAt', ti."created_at"
             )) AS invites_json
      FROM "team_invites" ti
      JOIN base_orgs bo ON bo."id" = ti."org_id"
      GROUP BY ti."org_id"
    )
    SELECT
      1 AS _fp,
      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', bo."id",
            'domain', bo."domain",
            'name', bo."name",
            'slug', bo."slug",
            'ownerId', bo."owner_id",
            'createdAt', bo."created_at",
            'updatedAt', bo."updated_at",
            'allowedEmailDomains', bo."allowed_email_domains",
            'allowedEmails', bo."allowed_emails",
            'twoFaPolicy', bo.two_fa_policy,
            'owner', CASE WHEN bo.ow_id IS NOT NULL THEN json_build_object('id', bo.ow_id, 'name', bo.ow_name, 'email', bo.ow_email) ELSE NULL END,
            'domainRegistry', dr.reg_json,
            'teams', COALESCE(tbo.teams_json, '[]'::json),
            'members', COALESCE(mbo.members_json, '[]'::json),
            'invites', COALESCE(ibo.invites_json, '[]'::json)
          ) ORDER BY bo."created_at" DESC
        )
        FROM base_orgs bo
        LEFT JOIN domain_regs dr ON dr.dom_key = LOWER(bo."domain")
        LEFT JOIN teams_by_org tbo ON tbo."org_id" = bo."id"
        LEFT JOIN members_by_org mbo ON mbo."org_id" = bo."id"
        LEFT JOIN invites_by_org ibo ON ibo."org_id" = bo."id"
      ), '[]'::json) AS orgs
  `);

  const first = rows?.[0];
  if (!first || first._fp !== 1) return null;
  return (first.orgs ?? []).map(formatFastOrgRow);
}

type SearchFastRow = {
  _fp?: number;
  orgs: OrgFastJsonRow[];
  teams: Array<{
    id: string;
    orgId: string;
    name: string;
    description: string | null;
    isDefault: boolean;
    members: number;
    org: { id: string; name: string; slug: string; domain: string };
  }>;
  users: UserFastJsonRow[];
};

/** Single-SQL fast path for `searchAdmin` (collapses 16 queries into 1). */
export async function trySearchAdminFast(prisma: PrismaClient, query: string) {
  if (!canUseFastSql(prisma)) return null;
  const pattern = escapeIlike(query.trim());
  const rows = await prisma.$queryRaw<SearchFastRow[]>(Prisma.sql`
    WITH base_orgs AS MATERIALIZED (
      SELECT o."id", o."domain", o."name", o."slug", o."owner_id", o."created_at", o."updated_at",
             o."allowed_email_domains", o."allowed_emails", o."two_fa_policy"::text AS two_fa_policy,
             ow."id" AS ow_id, ow."name" AS ow_name, ow."email" AS ow_email
      FROM "organisations" o
      LEFT JOIN "users" ow ON ow."id" = o."owner_id"
      WHERE o."name" ILIKE ${pattern} ESCAPE '\'
         OR o."slug" ILIKE ${pattern} ESCAPE '\'
         OR o."domain" ILIKE ${pattern} ESCAPE '\'
         OR EXISTS (SELECT 1 FROM "client_domains" cdm WHERE cdm."domain" = o."domain" AND cdm."label" ILIKE ${pattern} ESCAPE '\')
         OR ow."email" ILIKE ${pattern} ESCAPE '\'
         OR ow."name" ILIKE ${pattern} ESCAPE '\'
      ORDER BY o."created_at" DESC
      LIMIT 4
    ),
    base_users AS MATERIALIZED (
      SELECT u."id", u."name", u."email", u."domain", u."2fa_enabled", u."avatar_url",
             u."lifecycle_status"::text AS lifecycle_status, u."account_expires_at",
             u."account_deletion_requested_at", u."created_at"
      FROM "users" u
      WHERE u."email" ILIKE ${pattern} ESCAPE '\'
         OR u."name" ILIKE ${pattern} ESCAPE '\'
         OR u."id" ILIKE ${pattern} ESCAPE '\'
         OR u."domain" ILIKE ${pattern} ESCAPE '\'
         OR EXISTS (SELECT 1 FROM "domain_roles" dr WHERE dr."user_id" = u."id" AND dr."domain" ILIKE ${pattern} ESCAPE '\')
      ORDER BY u."created_at" DESC
      LIMIT 5
    )
    SELECT
      1 AS _fp,
      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', bo."id", 'domain', bo."domain", 'name', bo."name", 'slug', bo."slug",
            'ownerId', bo."owner_id", 'createdAt', bo."created_at", 'updatedAt', bo."updated_at",
            'allowedEmailDomains', bo."allowed_email_domains", 'allowedEmails', bo."allowed_emails",
            'twoFaPolicy', bo.two_fa_policy,
            'owner', CASE WHEN bo.ow_id IS NOT NULL THEN json_build_object('id', bo.ow_id, 'name', bo.ow_name, 'email', bo.ow_email) ELSE NULL END,
            'domainRegistry', (
              SELECT json_build_object('domain', cd."domain", 'label', cd."label", 'allowedRedirectUrls', cd."allowed_redirect_urls", 'twoFaPolicy', cd."two_fa_policy"::text)
              FROM "client_domains" cd WHERE LOWER(cd."domain") = LOWER(bo."domain") LIMIT 1
            ),
            'teams', COALESCE((
              SELECT json_agg(json_build_object(
                'id', t."id", 'orgId', t."org_id", 'name', t."name", 'description', t."description",
                'isDefault', t."is_default", 'nessieInferenceGrant', t."nessie_inference_grant",
                'lifecycleStatus', t."lifecycle_status"::text,
                'allowedEmailDomains', t."allowed_email_domains", 'allowedEmails', t."allowed_emails",
                'memberCount', (SELECT COUNT(*)::int FROM "team_members" tm WHERE tm."team_id" = t."id"),
                'members', COALESCE((SELECT json_agg(json_build_object('userId', tm."user_id", 'teamRole', tm."team_role")) FROM "team_members" tm WHERE tm."team_id" = t."id"), '[]'::json)
              )) FROM "teams" t WHERE t."org_id" = bo."id"
            ), '[]'::json),
            'members', COALESCE((
              SELECT json_agg(json_build_object(
                'id', om."id", 'orgId', om."org_id", 'userId', om."user_id", 'role', om."role", 'status', om."status"::text,
                'user', json_build_object('id', u."id", 'name', u."name", 'email', u."email", 'twoFaEnabled', u."2fa_enabled"),
                'lastLoginMethod', ll."auth_method", 'lastLoginAt', ll."created_at"
              ))
              FROM "org_members" om
              JOIN "users" u ON u."id" = om."user_id"
              LEFT JOIN LATERAL (
                SELECT l."auth_method", l."created_at" FROM "login_logs" l WHERE l."user_id" = om."user_id" ORDER BY l."created_at" DESC LIMIT 1
              ) ll ON TRUE
              WHERE om."org_id" = bo."id"
            ), '[]'::json),
            'invites', COALESCE((
              SELECT json_agg(json_build_object(
                'id', ti."id", 'email', ti."email", 'teamRole', ti."team_role", 'orgRole', ti."org_role",
                'teamId', ti."team_id", 'approvalStatus', ti."approval_status"::text,
                'acceptedAt', ti."accepted_at", 'declinedAt', ti."declined_at",
                'revokedAt', ti."revoked_at", 'revokedReason', ti."revoked_reason",
                'expiresAt', ti."expires_at", 'createdAt', ti."created_at"
              )) FROM "team_invites" ti WHERE ti."org_id" = bo."id"
            ), '[]'::json)
          ) ORDER BY bo."created_at" DESC
        ) FROM base_orgs bo
      ), '[]'::json) AS orgs,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', dt."id", 'orgId', dt."org_id", 'name', dt."name", 'description', dt."description",
          'isDefault', dt."is_default", 'members', dt.members,
          'org', json_build_object('id', dt.o_id, 'name', dt.o_name, 'slug', dt.o_slug, 'domain', dt.o_domain)
        )) FROM (
          SELECT t."id", t."org_id", t."name", t."description", t."is_default",
                 o."id" AS o_id, o."name" AS o_name, o."slug" AS o_slug, o."domain" AS o_domain,
                 (SELECT COUNT(*)::int FROM "team_members" tm WHERE tm."team_id" = t."id" AND tm."status" = 'ACTIVE') AS members
          FROM "teams" t
          JOIN "organisations" o ON o."id" = t."org_id"
          WHERE t."name" ILIKE ${pattern} ESCAPE '\'
             OR t."slug" ILIKE ${pattern} ESCAPE '\'
             OR t."description" ILIKE ${pattern} ESCAPE '\'
          ORDER BY t."created_at" DESC
          LIMIT 4
        ) dt
      ), '[]'::json) AS teams,
      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', bu."id", 'name', bu."name", 'email', bu."email", 'domain', bu."domain",
            'twoFaEnabled', bu."2fa_enabled", 'avatarUrl', bu."avatar_url",
            'lifecycleStatus', bu.lifecycle_status, 'accountExpiresAt', bu."account_expires_at",
            'accountDeletionRequestedAt', bu."account_deletion_requested_at", 'createdAt', bu."created_at",
            'domains', COALESCE((SELECT json_agg(DISTINCT dr."domain") FROM "domain_roles" dr WHERE dr."user_id" = bu."id"), '[]'::json),
            'hasUploadedAvatar', EXISTS (SELECT 1 FROM "user_avatars" ua WHERE ua."user_id" = bu."id"),
            'lastLoginMethod', ll."auth_method", 'lastLoginAt', ll."created_at"
          ) ORDER BY bu."created_at" DESC
        )
        FROM base_users bu
        LEFT JOIN LATERAL (
          SELECT l."auth_method", l."created_at" FROM "login_logs" l WHERE l."user_id" = bu."id" ORDER BY l."created_at" DESC LIMIT 1
        ) ll ON TRUE
      ), '[]'::json) AS users
  `);
  const first = rows?.[0];
  if (!first || first._fp !== 1) return null;
  const baseUrl = avatarImageBaseUrl();
  const orgMatches = (first.orgs ?? []).map((o) => ({ type: 'organisation', organisation: formatFastOrgRow(o) }));
  const teamMatches = (first.teams ?? []).map((t) => ({
    type: 'team',
    organisation: t.org,
    team: {
      id: t.id,
      orgId: t.orgId,
      name: t.name,
      description: t.description,
      isDefault: t.isDefault,
      members: Number(t.members),
    },
  }));
  const userMatches = (first.users ?? []).map((u) => ({ type: 'user', user: formatFastUserRow(u, baseUrl) }));
  return [...orgMatches, ...teamMatches, ...userMatches];
}
