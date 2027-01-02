import { Prisma, type PrismaClient } from '@prisma/client';

import { getAdminAuthDomain } from '../config/env.js';
import {
  adminAvatarImageUrl,
  adminTeamAvatarImageUrl,
  avatarImageBaseUrl,
} from '../utils/avatar-url.js';
import { isActiveUser } from './entity-lifecycle.service.js';
import {
  SECRET_OLD_MS,
  adminAvatarSource,
  displayDate,
  displayTimestamp,
  listLimit,
  method,
  normalizeDomain,
  secretAge,
} from './internal-admin.service.base.js';
import { toPublicTwoFaPolicy, type TwoFaPolicyValue } from './twofactor-policy.service.js';

export function canUseFastSql(prisma: PrismaClient): boolean {
  return typeof prisma.$queryRaw === 'function' && !('mock' in prisma.$queryRaw);
}

export function escapeIlike(value: string): string {
  return `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export type UserFastJsonRow = {
  id: string;
  name: string | null;
  email: string | null;
  domain: string | null;
  twoFaEnabled: boolean;
  avatarUrl: string | null;
  lifecycleStatus: string;
  accountExpiresAt: string | null;
  accountDeletionRequestedAt: string | null;
  createdAt: string;
  domains: string[];
  hasUploadedAvatar: boolean;
  lastLoginMethod: string | null;
  lastLoginAt: string | null;
};

export function formatFastUserRow(user: UserFastJsonRow, baseUrl: string) {
  const expiresAt = user.accountExpiresAt ? new Date(user.accountExpiresAt) : null;
  const deletionAt = user.accountDeletionRequestedAt ? new Date(user.accountDeletionRequestedAt) : null;
  const createdAt = new Date(user.createdAt);
  const lastLoginAt = user.lastLoginAt ? new Date(user.lastLoginAt) : null;
  return {
    id: user.id,
    name: user.lifecycleStatus === 'DELETED' ? 'Deleted user' : user.name,
    deleted: user.lifecycleStatus === 'DELETED',
    email: user.email,
    userDomain: user.domain,
    domains: user.domains ?? [],
    twofa: Boolean(user.twoFaEnabled),
    avatarSource: adminAvatarSource(Boolean(user.hasUploadedAvatar), user.avatarUrl),
    avatarImageUrl: adminAvatarImageUrl({ baseUrl, userId: user.id }),
    lastLogin: lastLoginAt ? displayTimestamp(lastLoginAt) : 'Never',
    status:
      user.lifecycleStatus === 'ACTIVE' &&
      !isActiveUser({ lifecycleStatus: user.lifecycleStatus, accountExpiresAt: expiresAt })
        ? 'expired'
        : user.lifecycleStatus.toLowerCase(),
    accountExpiresAt: expiresAt?.toISOString() ?? null,
    accountDeletionRequestedAt: deletionAt?.toISOString() ?? null,
    method: method(user.lastLoginMethod),
    created: displayDate(createdAt),
  };
}

/** Single-SQL fast path for `getAdminUsers` (collapses 4 queries into 1). */
export async function tryGetAdminUsersFast(
  prisma: PrismaClient,
  limit?: number,
  deletionRequested = false,
  options?: { q?: string; domain?: string; status?: 'active' | 'expired' | 'banned' | 'disabled' },
) {
  if (!canUseFastSql(prisma)) return null;
  const take = listLimit(limit);
  const q = options?.q?.trim();
  const pattern = q ? escapeIlike(q) : null;
  const domain = options?.domain?.trim()?.toLowerCase() || null;
  const status = options?.status;
  const now = new Date();

  const clauses: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (deletionRequested) clauses.push(Prisma.sql`u."account_deletion_requested_at" IS NOT NULL`);
  if (status === 'active') {
    clauses.push(Prisma.sql`u."lifecycle_status" = 'ACTIVE' AND (u."account_expires_at" IS NULL OR u."account_expires_at" > ${now})`);
  } else if (status === 'expired') {
    clauses.push(Prisma.sql`u."lifecycle_status" = 'ACTIVE' AND u."account_expires_at" <= ${now}`);
  } else if (status === 'disabled') {
    clauses.push(Prisma.sql`u."lifecycle_status" = 'DISABLED'`);
  }
  if (domain) {
    clauses.push(Prisma.sql`(u."domain" = ${domain} OR EXISTS (SELECT 1 FROM "domain_roles" dr WHERE dr."user_id" = u."id" AND dr."domain" = ${domain}))`);
  }
  if (pattern) {
    clauses.push(Prisma.sql`(
      u."email" ILIKE ${pattern} ESCAPE '\'
      OR u."name" ILIKE ${pattern} ESCAPE '\'
      OR u."id" ILIKE ${pattern} ESCAPE '\'
      OR u."domain" ILIKE ${pattern} ESCAPE '\'
      OR EXISTS (SELECT 1 FROM "domain_roles" dr WHERE dr."user_id" = u."id" AND dr."domain" ILIKE ${pattern} ESCAPE '\')
    )`);
  }
  const orderSql = deletionRequested
    ? Prisma.sql`ORDER BY u."account_deletion_requested_at" ASC, u."id" ASC`
    : Prisma.sql`ORDER BY u."created_at" DESC`;

  const rows = await prisma.$queryRaw<Array<{ _fp?: number; users: UserFastJsonRow[] }>>(Prisma.sql`
    WITH base_users AS (
      SELECT u."id", u."name", u."email", u."domain", u."2fa_enabled", u."avatar_url",
             u."lifecycle_status"::text AS lifecycle_status, u."account_expires_at",
             u."account_deletion_requested_at", u."created_at"
      FROM "users" u
      WHERE ${Prisma.join(clauses, ' AND ')}
      ${orderSql}
      LIMIT ${take}
    )
    SELECT
      1 AS _fp,
      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', bu."id",
            'name', bu."name",
            'email', bu."email",
            'domain', bu."domain",
            'twoFaEnabled', bu."2fa_enabled",
            'avatarUrl', bu."avatar_url",
            'lifecycleStatus', bu.lifecycle_status,
            'accountExpiresAt', bu."account_expires_at",
            'accountDeletionRequestedAt', bu."account_deletion_requested_at",
            'createdAt', bu."created_at",
            'domains', COALESCE((SELECT json_agg(DISTINCT dr."domain") FROM "domain_roles" dr WHERE dr."user_id" = bu."id"), '[]'::json),
            'hasUploadedAvatar', EXISTS (SELECT 1 FROM "user_avatars" ua WHERE ua."user_id" = bu."id"),
            'lastLoginMethod', ll."auth_method",
            'lastLoginAt', ll."created_at"
          ) ${deletionRequested ? Prisma.sql`ORDER BY bu."account_deletion_requested_at" ASC, bu."id" ASC` : Prisma.sql`ORDER BY bu."created_at" DESC`}
        )
        FROM base_users bu
        LEFT JOIN LATERAL (
          SELECT l."auth_method", l."created_at"
          FROM "login_logs" l
          WHERE l."user_id" = bu."id"
          ORDER BY l."created_at" DESC
          LIMIT 1
        ) ll ON TRUE
      ), '[]'::json) AS users
  `);

  const first = rows?.[0];
  if (!first || first._fp !== 1) return null;
  const baseUrl = avatarImageBaseUrl();
  return (first.users ?? []).map((u) => formatFastUserRow(u, baseUrl));
}

type DomainFastRow = {
  _fp?: number;
  user_counts: Array<{ domain: string; user_count: number; min_created_at: string | null }>;
  org_counts: Array<{ domain: string; org_count: number }>;
  registries: Array<{
    domain: string;
    label: string;
    status: string;
    createdAt: string;
    allowedEmailDomains: string[];
    allowedEmails: string[];
    allowedRedirectUrls: string[];
    twoFaPolicy: TwoFaPolicyValue;
    secretCreatedAt: string | null;
    secretHashPrefix: string | null;
  }>;
};

/** Single-SQL fast path for `getAdminDomains` (collapses 4 queries into 1). */
export async function tryGetAdminDomainsFast(prisma: PrismaClient, limit?: number) {
  if (!canUseFastSql(prisma)) return null;
  const rows = await prisma.$queryRaw<DomainFastRow[]>(Prisma.sql`
    SELECT
      1 AS _fp,
      COALESCE((
        SELECT json_agg(row_to_json(uc)) FROM (
          SELECT domain, COUNT(DISTINCT user_id)::int AS user_count, MIN(created_at) AS min_created_at
          FROM (
            SELECT LOWER(dr."domain") AS domain, dr."user_id", dr."created_at"
            FROM "domain_roles" dr
            JOIN "users" u ON u."id" = dr."user_id"
            WHERE u."lifecycle_status" <> 'DELETED'
            UNION ALL
            SELECT LOWER(u."domain") AS domain, u."id", u."created_at"
            FROM "users" u
            WHERE u."domain" IS NOT NULL AND u."lifecycle_status" <> 'DELETED'
          ) combined
          GROUP BY domain
        ) uc
      ), '[]'::json) AS user_counts,
      COALESCE((
        SELECT json_agg(row_to_json(oc)) FROM (
          SELECT LOWER("domain") AS domain, COUNT(*)::int AS org_count
          FROM "organisations"
          GROUP BY LOWER("domain")
        ) oc
      ), '[]'::json) AS org_counts,
      COALESCE((
        SELECT json_agg(json_build_object(
          'domain', cd."domain",
          'label', cd."label",
          'status', cd."status",
          'createdAt', cd."created_at",
          'allowedEmailDomains', cd."allowed_email_domains",
          'allowedEmails', cd."allowed_emails",
          'allowedRedirectUrls', cd."allowed_redirect_urls",
          'twoFaPolicy', cd."two_fa_policy"::text,
          'secretCreatedAt', s."created_at",
          'secretHashPrefix', s."hash_prefix"
        ))
        FROM "client_domains" cd
        LEFT JOIN LATERAL (
          SELECT cds."created_at", cds."hash_prefix"
          FROM "client_domain_secrets" cds
          WHERE cds."domain_id" = cd."id" AND cds."active" = true
          ORDER BY cds."created_at" DESC
          LIMIT 1
        ) s ON TRUE
      ), '[]'::json) AS registries
  `);
  const first = rows?.[0];
  if (!first || first._fp !== 1) return null;

  const domains = new Map<string, { createdAt: Date | null; orgs: number; users: number }>();
  const registryByDomain = new Map(
    (first.registries ?? []).map((r) => [normalizeDomain(r.domain), r]),
  );
  const ensure = (domain: string) => {
    const normalized = normalizeDomain(domain);
    const existing = domains.get(normalized);
    if (existing) return existing;
    const next = { createdAt: null as Date | null, orgs: 0, users: 0 };
    domains.set(normalized, next);
    return next;
  };
  for (const row of first.user_counts ?? []) {
    const entry = ensure(row.domain);
    entry.users = Number(row.user_count);
    const minCreated = row.min_created_at ? new Date(row.min_created_at) : null;
    if (minCreated && (!entry.createdAt || minCreated < entry.createdAt)) {
      entry.createdAt = minCreated;
    }
  }
  for (const row of first.org_counts ?? []) {
    ensure(row.domain).orgs = Number(row.org_count);
  }
  for (const reg of first.registries ?? []) {
    const entry = ensure(reg.domain);
    const regCreated = new Date(reg.createdAt);
    if (!entry.createdAt || regCreated < entry.createdAt) entry.createdAt = regCreated;
  }
  const adminAuthDomain = normalizeDomain(getAdminAuthDomain());
  ensure(adminAuthDomain);
  return Array.from(domains.entries())
    .filter(([domain, entry]) => registryByDomain.has(domain) || domain === adminAuthDomain || entry.orgs > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, listLimit(limit))
    .map(([domain, entry]) => {
      const registry = registryByDomain.get(domain);
      const secretCreated = registry?.secretCreatedAt ? new Date(registry.secretCreatedAt) : null;
      const isInternalPlatform = domain === adminAuthDomain;
      const registered = Boolean(registry);
      return {
        id: domain,
        name: domain,
        label: registry?.label ?? (isInternalPlatform ? 'Platform admin service (internal)' : domain),
        kind: isInternalPlatform ? 'platform_admin' : registered ? 'client' : 'unregistered',
        registered,
        isInternalPlatform,
        secretAge: secretAge(secretCreated),
        secretOld: secretCreated ? Date.now() - secretCreated.getTime() > SECRET_OLD_MS : false,
        users: entry.users,
        orgs: entry.orgs,
        status: registry?.status === 'disabled' ? 'disabled' : 'active',
        allowedEmailDomains: registry?.allowedEmailDomains ?? [],
        allowedEmails: registry?.allowedEmails ?? [],
        allowedRedirectUrls: registry?.allowedRedirectUrls ?? [],
        twoFaPolicy: toPublicTwoFaPolicy(isInternalPlatform ? 'OFF' : (registry?.twoFaPolicy ?? 'OPTIONAL')),
        created: entry.createdAt ? displayDate(entry.createdAt) : '',
        hash: registry?.secretHashPrefix ? `sha256:${registry.secretHashPrefix}...` : 'not configured',
      };
    });
}

/** Single-SQL fast path for `getAdminTeams` (collapses 2 queries into 1). */
export async function tryGetAdminTeamsFast(prisma: PrismaClient, limit?: number) {
  if (!canUseFastSql(prisma)) return null;
  const take = listLimit(limit);
  const rows = await prisma.$queryRaw<
    Array<{
      _fp?: number;
      id: string;
      org_id: string;
      name: string;
      description: string | null;
      is_default: boolean;
      nessie_inference_grant: string | null;
      lifecycle_status: string;
      allowed_email_domains: string[];
      allowed_emails: string[];
      org_name: string;
      member_count: number;
    }>
  >(Prisma.sql`
    SELECT
      1 AS _fp,
      t."id", t."org_id", t."name", t."description", t."is_default",
      t."nessie_inference_grant", t."lifecycle_status"::text AS lifecycle_status,
      t."allowed_email_domains", t."allowed_emails",
      o."name" AS org_name,
      (SELECT COUNT(*)::int FROM "team_members" tm WHERE tm."team_id" = t."id") AS member_count
    FROM "teams" t
    JOIN "organisations" o ON o."id" = t."org_id"
    ORDER BY o."created_at" DESC, t."created_at" ASC
    LIMIT ${take}
  `);
  if (!Array.isArray(rows) || (rows.length > 0 && rows[0]?._fp !== 1)) return null;
  const baseUrl = avatarImageBaseUrl();
  return rows.map((team) => ({
    id: team.id,
    orgId: team.org_id,
    name: team.name,
    description: team.description ?? '',
    isDefault: team.is_default,
    nessieInferenceAllowed: Boolean(team.nessie_inference_grant),
    status: team.lifecycle_status.toLowerCase(),
    members: Number(team.member_count),
    orgName: team.org_name,
    allowedEmailDomains: team.allowed_email_domains ?? [],
    allowedEmails: team.allowed_emails ?? [],
    avatarImageUrl: adminTeamAvatarImageUrl({ baseUrl, teamId: team.id }),
  }));
}
