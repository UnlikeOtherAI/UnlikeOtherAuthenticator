import { Prisma } from '@prisma/client';
import { requireIdentityEmail } from './entity-lifecycle.service.js';
import { getAdminAuthDomain } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { adminAvatarImageUrl, avatarImageBaseUrl } from '../utils/avatar-url.js';
import {
  DEFAULT_LIST_LIMIT,
  SECRET_OLD_MS,
  adminAvatarSource,
  adminOrganisationArgs,
  displayDate,
  displayTimestamp,
  formatAdminOrganisation,
  isDatabaseEnabled,
  latestLogsByUser,
  listLimit,
  method,
  normalizeDomain,
  secretAge,
} from './internal-admin.service.base.js';
import { toPublicTwoFaPolicy } from './twofactor-policy.service.js';

export async function getAdminDomains(limit?: number) {
  if (!isDatabaseEnabled()) return [];

  const prisma = getAdminPrisma();
  const [userCounts, orgs, logs, registries] = await Promise.all([
    prisma.$queryRaw<Array<{ domain: string; user_count: bigint; min_created_at: Date | null }>>(Prisma.sql`
      SELECT domain, COUNT(DISTINCT user_id)::bigint AS user_count, MIN(created_at) AS min_created_at
      FROM (
        SELECT LOWER(dr."domain") AS domain, dr."user_id" AS user_id, dr."created_at" AS created_at
        FROM "domain_roles" dr
        JOIN "users" u ON u."id" = dr."user_id"
        WHERE u."lifecycle_status" <> 'DELETED'
        UNION
        SELECT LOWER(u."domain") AS domain, u."id" AS user_id, u."created_at" AS created_at
        FROM "users" u
        WHERE u."domain" IS NOT NULL AND u."lifecycle_status" <> 'DELETED'
      ) combined
      GROUP BY domain
    `),
    prisma.organisation.groupBy({
      by: ['domain'],
      _count: { id: true },
    }),
    prisma.loginLog.findMany({ distinct: ['domain'], select: { domain: true } }),
    prisma.clientDomain.findMany({
      include: { secrets: { where: { active: true }, orderBy: { createdAt: 'desc' }, take: 1 } },
    }),
  ]);
  const domains = new Map<string, { createdAt: Date | null; orgs: number; users: number }>();
  const registryByDomain = new Map(registries.map((registry) => [normalizeDomain(registry.domain), registry]));

  const ensure = (domain: string) => {
    const normalized = normalizeDomain(domain);
    const existing = domains.get(normalized);
    if (existing) return existing;
    const next = { createdAt: null as Date | null, orgs: 0, users: 0 };
    domains.set(normalized, next);
    return next;
  };

  userCounts.forEach((row) => {
    const entry = ensure(row.domain);
    entry.users = Number(row.user_count);
    if (row.min_created_at && (!entry.createdAt || row.min_created_at < entry.createdAt)) {
      entry.createdAt = row.min_created_at;
    }
  });
  orgs.forEach((org) => {
    ensure(org.domain).orgs = org._count.id;
  });
  logs.forEach((log) => ensure(log.domain));
  registries.forEach((registry) => {
    const entry = ensure(registry.domain);
    if (!entry.createdAt || registry.createdAt < entry.createdAt) entry.createdAt = registry.createdAt;
  });

  const adminAuthDomain = normalizeDomain(getAdminAuthDomain());
  ensure(adminAuthDomain);
  return Array.from(domains.entries())
    .filter(([domain, entry]) => registryByDomain.has(domain) || domain === adminAuthDomain || entry.orgs > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, listLimit(limit))
    .map(([domain, entry]) => {
      const registry = registryByDomain.get(domain);
      const activeSecret = registry?.secrets[0] ?? null;
      const isInternalPlatform = domain === adminAuthDomain;
      const registered = Boolean(registry);
      return {
        id: domain,
        name: domain,
        label: registry?.label ?? (isInternalPlatform ? 'Platform admin service (internal)' : domain),
        kind: isInternalPlatform ? 'platform_admin' : registered ? 'client' : 'unregistered',
        registered,
        isInternalPlatform,
        secretAge: secretAge(activeSecret?.createdAt ?? null),
        secretOld: activeSecret ? Date.now() - activeSecret.createdAt.getTime() > SECRET_OLD_MS : false,
        users: entry.users,
        orgs: entry.orgs,
        status: registry?.status === 'disabled' ? 'disabled' : 'active',
        allowedEmailDomains: registry?.allowedEmailDomains ?? [],
        allowedEmails: registry?.allowedEmails ?? [],
        allowedRedirectUrls: registry?.allowedRedirectUrls ?? [],
        twoFaPolicy: toPublicTwoFaPolicy(isInternalPlatform ? 'REQUIRED' : (registry?.twoFaPolicy ?? 'OPTIONAL')),
        created: entry.createdAt ? displayDate(entry.createdAt) : '',
        hash: activeSecret ? `sha256:${activeSecret.hashPrefix}...` : 'not configured',
      };
    });
}

export async function getAdminDomain(domain: string) {
  if (!isDatabaseEnabled()) return null;

  const normalized = normalizeDomain(domain);
  const prisma = getAdminPrisma();
  const adminAuthDomain = normalizeDomain(getAdminAuthDomain());
  const isInternalPlatform = normalized === adminAuthDomain;
  const [registry, roles, orgs, userIdsRaw, scopedUsersRaw] = await Promise.all([
    prisma.clientDomain.findUnique({
      where: { domain: normalized },
      include: { secrets: { where: { active: true }, orderBy: { createdAt: 'desc' }, take: 1 } },
    }),
    prisma.domainRole.findMany({ where: { domain: normalized } }),
    prisma.organisation.findMany({
      where: { domain: normalized },
      ...adminOrganisationArgs,
    }),
    prisma.domainRole.findMany({
      where: { domain: normalized, user: { lifecycleStatus: { not: 'DELETED' } } },
      select: { userId: true },
      distinct: ['userId'],
    }),
    prisma.user.findMany({
      where: { domain: normalized, lifecycleStatus: { not: 'DELETED' } },
      select: { id: true },
    }),
  ]);
  const orgRoleDomainPresent =
    orgs.length > 0 || roles.length > 0 || scopedUsersRaw.length > 0 || Boolean(registry) || isInternalPlatform;
  if (!orgRoleDomainPresent) return null;

  const userIds = Array.from(new Set([...userIdsRaw.map((row) => row.userId), ...scopedUsersRaw.map((row) => row.id)]));
  const [users, logs, uploadedAvatars] = await Promise.all([
    userIds.length
      ? prisma.user.findMany({ where: { id: { in: userIds }, lifecycleStatus: { not: 'DELETED' } } })
      : Promise.resolve([]),
    userIds.length
      ? prisma.loginLog.findMany({
          where: { userId: { in: userIds } },
          orderBy: { createdAt: 'desc' },
          take: Math.max(userIds.length * 5, DEFAULT_LIST_LIMIT),
        })
      : Promise.resolve([]),
    // One batched lookup for the whole page (never per user) — same derivation as the
    // users list in internal-admin.service.users.ts.
    userIds.length
      ? prisma.userAvatar.findMany({ where: { userId: { in: userIds } }, select: { userId: true } })
      : Promise.resolve([]),
  ]);
  const uploadedAvatarUserIds = new Set(uploadedAvatars.map((row) => row.userId));
  const avatarBaseUrl = avatarImageBaseUrl();
  const latestByUser = latestLogsByUser(logs);
  const rolesByUser = new Map<string, string[]>();
  roles.forEach((role) => {
    const list = rolesByUser.get(role.userId) ?? [];
    list.push(role.role);
    rolesByUser.set(role.userId, list);
  });

  const registered = Boolean(registry);
  const organisations = orgs.map((org) => formatAdminOrganisation(org, latestByUser, registry));
  const teams = organisations.flatMap((org) => org.teams.map((team) => ({ ...team, orgName: org.name })));
  const userSummaries = users.map((user) => {
    const latestLog = latestByUser.get(user.id);
    return {
      id: user.id,
      name: user.name,
      email: requireIdentityEmail(user.email),
      userDomain: user.domain,
      domains: [normalized],
      twofa: user.twoFaEnabled,
      avatarSource: adminAvatarSource(uploadedAvatarUserIds.has(user.id), user.avatarUrl),
      avatarImageUrl: adminAvatarImageUrl({ baseUrl: avatarBaseUrl, userId: user.id }),
      lastLogin: latestLog ? displayTimestamp(latestLog.createdAt) : 'Never',
      status: 'active',
      method: method(latestLog?.authMethod),
      created: displayDate(user.createdAt),
      domainRoles: rolesByUser.get(user.id) ?? [],
    };
  });

  const activeSecret = registry?.secrets[0] ?? null;
  const domainSummary = {
    id: normalized,
    name: normalized,
    label: registry?.label ?? (isInternalPlatform ? 'Platform admin service (internal)' : normalized),
    kind: isInternalPlatform ? 'platform_admin' : registered ? 'client' : 'unregistered',
    registered,
    isInternalPlatform,
    secretAge: secretAge(activeSecret?.createdAt ?? null),
    secretOld: activeSecret ? Date.now() - activeSecret.createdAt.getTime() > SECRET_OLD_MS : false,
    users: userSummaries.length,
    orgs: organisations.length,
    status: registry?.status === 'disabled' ? 'disabled' : 'active',
    allowedEmailDomains: registry?.allowedEmailDomains ?? [],
    allowedEmails: registry?.allowedEmails ?? [],
    allowedRedirectUrls: registry?.allowedRedirectUrls ?? [],
    twoFaPolicy: toPublicTwoFaPolicy(isInternalPlatform ? 'REQUIRED' : (registry?.twoFaPolicy ?? 'OPTIONAL')),
    created: registry ? displayDate(registry.createdAt) : '',
    hash: activeSecret ? `sha256:${activeSecret.hashPrefix}...` : 'not configured',
  };

  return { domain: domainSummary, organisations, teams, users: userSummaries };
}
