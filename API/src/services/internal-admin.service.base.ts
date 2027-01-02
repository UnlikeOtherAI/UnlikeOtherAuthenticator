import { Prisma, type PrismaClient } from '@prisma/client';

import { getAdminAuthDomain, getEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import {
  adminAvatarImageUrl,
  adminTeamAvatarImageUrl,
  avatarImageBaseUrl,
} from '../utils/avatar-url.js';
import { normalizeDomain } from '../utils/domain.js';
import type { AvatarSource } from './avatar.service.js';
import { deriveInviteStatus } from './team-invite-state-machine.js';
import { strongestTwoFaPolicy, toPublicTwoFaPolicy, type TwoFaPolicyValue } from './twofactor-policy.service.js';

export { normalizeDomain };

export type AdminMethod = 'email' | 'google' | 'github' | 'apple' | 'facebook' | 'linkedin' | 'x' | 'microsoft';

export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 200;
export const SECRET_OLD_MS = 90 * 24 * 60 * 60 * 1000;

export const adminOrganisationArgs = {
  include: {
    owner: { select: { id: true, name: true, email: true } },
    teams: {
      include: {
        members: { select: { userId: true, teamRole: true } },
        _count: { select: { members: true } },
      },
    },
    members: {
      include: {
        user: { select: { id: true, name: true, email: true, twoFaEnabled: true } },
      },
    },
    invites: {
      select: {
        id: true,
        email: true,
        teamRole: true,
        orgRole: true,
        teamId: true,
        approvalStatus: true,
        acceptedAt: true,
        declinedAt: true,
        revokedAt: true,
        revokedReason: true,
        expiresAt: true,
        createdAt: true,
      },
    },
  },
} satisfies Prisma.OrganisationDefaultArgs;

export type AdminOrganisationRow = Prisma.OrganisationGetPayload<typeof adminOrganisationArgs>;
export type AdminLoginLogRow = { userId: string | null; authMethod: string; createdAt: Date };

export type AdminAppRow = Prisma.AppGetPayload<{
  include: {
    org: { select: { id: true; name: true } };
    flags: true;
    killSwitches: true;
  };
}>;

export const emptyBans = {
  emails: [],
  patterns: [],
  ips: [],
  users: [],
};

/**
 * Additive `avatarSource` for the admin panel (Docs/Auth/avatars.md §5/§7) so the UI can label
 * where a user's image came from. Mirrors the resolution precedence without fetching any bytes.
 * Shared by the users list/detail and the domain-detail users block.
 */
export function adminAvatarSource(hasUpload: boolean, avatarUrl: string | null): AvatarSource {
  if (hasUpload) return 'uploaded';
  return avatarUrl ? 'provider' : 'generated';
}

export function isDatabaseEnabled(): boolean {
  return Boolean(getEnv().DATABASE_URL);
}

export function displayDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function displayTimestamp(value: Date): string {
  return value.toISOString().replace('T', ' ').slice(0, 19);
}

export function secretAge(value: Date | null): string | null {
  if (!value) return null;
  const days = Math.max(0, Math.floor((Date.now() - value.getTime()) / (24 * 60 * 60 * 1000)));
  if (days === 0) return 'today';
  return `${days}d`;
}

export function method(value: string | null | undefined): AdminMethod {
  const normalized = (value ?? 'email').toLowerCase();
  return ['email', 'google', 'github', 'apple', 'facebook', 'linkedin', 'x', 'microsoft'].includes(normalized)
    ? (normalized as AdminMethod)
    : 'email';
}

export function listLimit(limit?: number): number {
  return Math.max(1, Math.min(MAX_LIST_LIMIT, limit ?? DEFAULT_LIST_LIMIT));
}

export function latestLogsByUser(logs: AdminLoginLogRow[]): Map<string, AdminLoginLogRow> {
  const latestByUser = new Map<string, AdminLoginLogRow>();
  logs.forEach((log) => {
    if (log.userId && !latestByUser.has(log.userId)) latestByUser.set(log.userId, log);
  });
  return latestByUser;
}

/**
 * Fetch exactly one latest login row per user via PostgreSQL `CROSS JOIN LATERAL`
 * index-only skip scan backed by `login_logs_user_created_desc_idx`.
 * Falls back to Prisma `findMany` on mock clients.
 */
export async function fetchLatestLoginsByUser(
  prisma: PrismaClient,
  userIds: string[],
): Promise<Map<string, AdminLoginLogRow>> {
  if (userIds.length === 0) return new Map();
  if (typeof prisma.$queryRaw === 'function' && !('mock' in prisma.$queryRaw)) {
    const rows = await prisma.$queryRaw<
      Array<{ _fp?: number; user_id: string; auth_method: string; created_at: Date }>
    >(Prisma.sql`
      SELECT
        1 AS _fp,
        l."user_id",
        l."auth_method",
        l."created_at"
      FROM unnest(${userIds}::text[]) AS u(uid)
      CROSS JOIN LATERAL (
        SELECT ll."user_id", ll."auth_method", ll."created_at"
        FROM "login_logs" ll
        WHERE ll."user_id" = u.uid
        ORDER BY ll."created_at" DESC
        LIMIT 1
      ) l
    `);
    if (Array.isArray(rows) && (rows.length === 0 || rows[0]?._fp === 1)) {
      const map = new Map<string, AdminLoginLogRow>();
      for (const row of rows) {
        map.set(row.user_id, {
          userId: row.user_id,
          authMethod: row.auth_method,
          createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
        });
      }
      return map;
    }
  }
  const fallback = await prisma.loginLog.findMany({
    where: { userId: { in: userIds } },
    orderBy: { createdAt: 'desc' },
    take: Math.max(userIds.length * 5, DEFAULT_LIST_LIMIT),
    select: { userId: true, authMethod: true, createdAt: true },
  });
  return latestLogsByUser(fallback);
}

export type AdminDomainSummary = {
  domain: string;
  label: string;
  allowedRedirectUrls: string[];
  twoFaPolicy: TwoFaPolicyValue;
};

export function formatAdminOrganisation(
  org: AdminOrganisationRow,
  latestByUser: Map<string, AdminLoginLogRow>,
  domainRegistry?: AdminDomainSummary | null,
) {
  // Docs/Auth/avatars.md §9/§11 — admin-bearer URL form, resolved once for the whole org block.
  const baseUrl = avatarImageBaseUrl();
  const isAdminDomain = org.domain
    ? normalizeDomain(org.domain) === normalizeDomain(getAdminAuthDomain())
    : false;
  // Two-factor is OFF for ADMIN_AUTH_DOMAIN (Docs/brief.md §5 2026-12-17 amendment,
  // matching resolveTwoFaPolicy in twofactor-policy.service.ts).
  const domainTwoFaRaw: TwoFaPolicyValue = isAdminDomain
    ? 'OFF'
    : (domainRegistry?.twoFaPolicy ?? 'OPTIONAL');
  const effectiveTwoFaRaw: TwoFaPolicyValue = isAdminDomain
    ? 'OFF'
    : strongestTwoFaPolicy(domainTwoFaRaw, org.twoFaPolicy ?? 'OFF');

  const teams = org.teams.map((team) => ({
    id: team.id,
    orgId: org.id,
    name: team.name,
    description: team.description ?? '',
    isDefault: team.isDefault,
    nessieInferenceAllowed: Boolean(team.nessieInferenceGrant),
    status: team.lifecycleStatus.toLowerCase(),
    members: team._count.members,
    orgName: org.name,
    allowedEmailDomains: team.allowedEmailDomains,
    allowedEmails: team.allowedEmails,
    avatarImageUrl: adminTeamAvatarImageUrl({ baseUrl, teamId: team.id }),
  }));

  const teamNameById = new Map<string, string>();
  const teamsByUserId = new Map<string, { teams: string[]; teamRoles: Record<string, string> }>();
  for (const team of org.teams) {
    teamNameById.set(team.id, team.name);
    for (const item of team.members) {
      let bucket = teamsByUserId.get(item.userId);
      if (!bucket) {
        bucket = { teams: [], teamRoles: {} };
        teamsByUserId.set(item.userId, bucket);
      }
      if (!(team.name in bucket.teamRoles)) {
        bucket.teams.push(team.name);
      }
      bucket.teamRoles[team.name] = item.teamRole;
    }
  }

  const now = new Date();
  const members = org.members.map((member) => {
    const latestLog = latestByUser.get(member.userId);
    const membershipInfo = teamsByUserId.get(member.userId);
    return {
      id: member.user.id,
      name: member.user.name ?? member.user.email,
      email: member.user.email,
      avatarImageUrl: adminAvatarImageUrl({ baseUrl, userId: member.user.id }),
      role: member.role,
      teams: membershipInfo ? membershipInfo.teams : [],
      teamRoles: membershipInfo ? membershipInfo.teamRoles : {},
      twofa: member.user.twoFaEnabled,
      lastLogin: latestLog ? displayTimestamp(latestLog.createdAt) : 'Never',
      status: member.status.toLowerCase(),
      method: method(latestLog?.authMethod),
    };
  });

  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    domain: org.domain,
    domainLabel: domainRegistry?.label ?? org.domain,
    allowedRedirectUrls: domainRegistry?.allowedRedirectUrls ?? [],
    twoFaPolicy: org.twoFaPolicy ? toPublicTwoFaPolicy(org.twoFaPolicy) : 'inherit',
    domainTwoFaPolicy: toPublicTwoFaPolicy(domainTwoFaRaw),
    effectiveTwoFaPolicy: toPublicTwoFaPolicy(effectiveTwoFaRaw),
    allowedEmailDomains: org.allowedEmailDomains,
    allowedEmails: org.allowedEmails,
    created: displayDate(org.createdAt),
    owner: org.owner ? {
      id: org.owner.id,
      name: org.owner.name,
      email: org.owner.email,
      avatarImageUrl: adminAvatarImageUrl({ baseUrl, userId: org.owner.id }),
    } : null,
    teams,
    members,
    preapprovedMembers: org.invites.map((invite) => ({
      id: invite.id,
      email: invite.email,
      role: invite.teamRole,
      orgRole: invite.orgRole ?? 'member',
      targetTeam:
        (invite as { team?: { name?: string } }).team?.name ??
        teamNameById.get(invite.teamId) ??
        '',
      targetTeamId: invite.teamId,
      approvalStatus: invite.approvalStatus.toLowerCase(),
      method: 'ANY',
      status: deriveInviteStatus(invite, now),
      created: displayDate(invite.createdAt),
    })),
  };
}

function jsonStringArray(value: Prisma.JsonValue): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function formatAdminApp(app: AdminAppRow) {
  const domains = jsonStringArray(app.domains);
  const platform = app.platform;

  return {
    id: app.id,
    name: app.name,
    identifier: app.identifier,
    domain: domains[0] ?? '',
    org: app.org.name,
    orgId: app.org.id,
    platform,
    domains,
    storeUrl: app.storeUrl ?? undefined,
    offlinePolicy: app.offlinePolicy,
    pollIntervalSeconds: app.pollIntervalSeconds,
    flags: app.flags.length,
    platforms: [
      {
        id: `${app.id}:${platform}`,
        name: platform,
        key: platform,
        kind: platform,
        identifier: app.identifier,
      },
    ],
    flagDefinitions: app.flags.map((flag) => ({
      id: flag.id,
      key: flag.key,
      description: flag.description ?? '',
      defaultState: flag.defaultState,
      platformMode: 'all',
      platformIds: [],
      updated: displayDate(flag.updatedAt),
    })),
    killSwitches: app.killSwitches.map((entry) => ({
      id: entry.id,
      name: entry.name ?? `${entry.type} ${entry.versionValue}`,
      platformMode: entry.platform === 'both' ? 'all' : 'selected',
      platformIds: entry.platform === 'both' ? [] : [entry.platform],
      type: entry.type,
      versionField: entry.versionField,
      operator: entry.operator,
      versionValue: entry.versionValue,
      versionMax: entry.versionMax,
      versionScheme: entry.versionScheme,
      latestVersion: entry.latestVersion ?? undefined,
      active: entry.active,
      priority: entry.priority,
      cacheTtl: entry.cacheTtl,
      updated: displayDate(entry.updatedAt),
    })),
    audienceGroups: [],
    status: app.active ? 'active' : 'disabled',
  };
}

export function emptyData() {
  return {
    stats: { users: 0, domains: 0, orgs: 0, loginsToday: 0 },
    domains: [],
    organisations: [],
    users: [],
    logs: [],
    handshakeErrors: [],
    bans: emptyBans,
    apps: [],
  };
}

export async function getAdminStats() {
  if (!isDatabaseEnabled()) return emptyData().stats;

  const prisma = getAdminPrisma();
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  if (typeof prisma.$queryRaw === 'function') {
    const rows = await prisma.$queryRaw<
      Array<{ _fp?: number; users: number; orgs: number; domains: number; logins_today: number }>
    >(Prisma.sql`
      SELECT
        1 AS _fp,
        (SELECT COUNT(*)::int FROM "users") AS users,
        (SELECT COUNT(*)::int FROM "organisations") AS orgs,
        (SELECT COUNT(*)::int FROM "client_domains" WHERE "status" = 'active') AS domains,
        (SELECT COUNT(*)::int FROM "login_logs" WHERE "created_at" >= ${today}) AS logins_today
    `);
    if (rows[0]?._fp === 1) {
      return {
        users: Number(rows[0].users),
        domains: Number(rows[0].domains),
        orgs: Number(rows[0].orgs),
        loginsToday: Number(rows[0].logins_today),
      };
    }
  }

  const [users, orgs, domains, loginsToday] = await Promise.all([
    prisma.user.count(),
    prisma.organisation.count(),
    prisma.clientDomain.count({ where: { status: 'active' } }),
    prisma.loginLog.count({ where: { createdAt: { gte: today } } }),
  ]);
  return { users, domains, orgs, loginsToday };
}
