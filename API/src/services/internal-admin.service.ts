import { Prisma } from '@prisma/client';

import { getAdminPrisma } from '../db/prisma.js';
import { adminAvatarImageUrl, avatarImageBaseUrl } from '../utils/avatar-url.js';
import { listHandshakeErrorLogs } from './handshake-error-log.service.js';
import { displayTimestamp, emptyData, getAdminStats, isDatabaseEnabled, method } from './internal-admin.service.base.js';
import { listAdminBans } from './internal-admin-bans.service.js';
import { getAdminApps } from './internal-admin.service.apps.js';
import { getAdminOrganisations } from './internal-admin.service.organisations.js';
import { getAdminLogs, getAdminUsers } from './internal-admin.service.users.js';
import { trySearchAdminFast } from './internal-admin-orgs-fast.service.js';

export {
  createAdminApp,
  createAdminFeatureFlag,
  createAdminKillSwitch,
  deleteAdminFeatureFlag,
  deleteAdminKillSwitch,
  getAdminApps,
  updateAdminFeatureFlag,
  updateAdminKillSwitch,
} from './internal-admin.service.apps.js';
export { getAdminDomain, getAdminDomains } from './internal-admin.service.domains.js';
export {
  createAdminOrganisation,
  getAdminOrganisation,
  getAdminOrganisations,
  getAdminTeam,
  getAdminTeams,
  updateAdminOrganisation,
  updateAdminOrganisationMemberRole,
  updateAdminTeam,
} from './internal-admin.service.organisations.js';
export {
  createAdminUser,
  getAdminLogs,
  getAdminUser,
  getAdminUsers,
  resetAdminUserTwoFactor,
} from './internal-admin.service.users.js';

export async function getAdminSession(
  claims: { userId: string; email: string; domain: string },
  options?: { pendingIntegrationRequestsCount?: number },
) {
  return {
    ok: true,
    adminUser: {
      id: claims.userId,
      email: claims.email,
      domain: claims.domain,
      role: 'superuser',
      // Docs/Auth/avatars.md §9 — the caller's own avatar, admin-bearer URL form.
      avatarImageUrl: adminAvatarImageUrl({
        baseUrl: avatarImageBaseUrl(),
        userId: claims.userId,
      }),
    },
    ...(options?.pendingIntegrationRequestsCount !== undefined
      ? { pendingIntegrationRequestsCount: options.pendingIntegrationRequestsCount }
      : {}),
  };
}

type DashboardSqlRow = {
  _fp?: number;
  users: number;
  orgs: number;
  domains: number;
  logins_today: number;
  pending_integration_requests: number;
  recent_logs: Array<{
    id: string;
    user_id: string | null;
    email: string;
    domain: string;
    auth_method: string;
    ip: string | null;
    user_agent: string | null;
    created_at: string;
  }>;
  recent_errors: Array<{
    id: string;
    app: string | null;
    app_id: string | null;
    domain: string;
    organisation: string | null;
    endpoint: string;
    phase: string;
    status_code: number;
    error_code: string;
    summary: string;
    request_id: string;
    created_at: string;
  }>;
};

export async function getAdminDashboard() {
  if (!isDatabaseEnabled()) return emptyData();

  const prisma = getAdminPrisma();
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  // DashboardPage renders only the 4 headline counts, top 5 recent logins, and top 3
  // handshake error summaries (plus the sidebar pending-request badge). Fetch all of them
  // in one single SQL query instead of loading every domain, organisation, user, and 100
  // multi-KB JSONB error logs only to discard 99% of the bytes.
  if (typeof prisma.$queryRaw === 'function') {
    const rows = await prisma.$queryRaw<DashboardSqlRow[]>(Prisma.sql`
      SELECT
        1 AS _fp,
        (SELECT COUNT(*)::int FROM "users") AS users,
        (SELECT COUNT(*)::int FROM "organisations") AS orgs,
        (SELECT COUNT(*)::int FROM "client_domains" WHERE "status" = 'active') AS domains,
        (SELECT COUNT(*)::int FROM "login_logs" WHERE "created_at" >= ${today}) AS logins_today,
        (SELECT COUNT(*)::int FROM "client_domain_integration_requests" WHERE "status" = 'PENDING') AS pending_integration_requests,
        COALESCE((
          SELECT json_agg(row_to_json(l)) FROM (
            SELECT "id", "user_id", "email", "domain", "auth_method", "ip", "user_agent", "created_at"
            FROM "login_logs"
            ORDER BY "created_at" DESC
            LIMIT 5
          ) l
        ), '[]'::json) AS recent_logs,
        COALESCE((
          SELECT json_agg(row_to_json(e)) FROM (
            SELECT "id", "app", "app_id", "domain", "organisation", "endpoint", "phase",
                   "status_code", "error_code", "summary", "request_id", "created_at"
            FROM "handshake_error_logs"
            ORDER BY "created_at" DESC
            LIMIT 3
          ) e
        ), '[]'::json) AS recent_errors
    `);
    const row = rows[0];
    if (row?._fp === 1) {
      return {
        ...emptyData(),
        stats: {
          users: Number(row.users),
          domains: Number(row.domains),
          orgs: Number(row.orgs),
          loginsToday: Number(row.logins_today),
        },
        pendingIntegrationRequestsCount: Number(row.pending_integration_requests),
        logs: (row.recent_logs ?? []).map((log) => {
          const created = new Date(log.created_at);
          return {
            id: log.id,
            userId: log.user_id,
            occurredAt: created.toISOString(),
            ts: displayTimestamp(created),
            user: log.email || null,
            domain: log.domain,
            method: method(log.auth_method),
            ip: log.ip,
            userAgent: log.user_agent,
            result: 'ok',
          };
        }),
        handshakeErrors: (row.recent_errors ?? []).map((err) => {
          const created = new Date(err.created_at);
          return {
            id: err.id,
            ts: displayTimestamp(created),
            app: err.app ?? err.domain,
            appId: err.app_id ?? '',
            domain: err.domain,
            organisation: err.organisation ?? '',
            endpoint: err.endpoint,
            phase: err.phase,
            statusCode: err.status_code,
            errorCode: err.error_code,
            summary: err.summary,
            details: [],
            missingClaims: [],
            ip: '',
            userAgent: '',
            requestId: err.request_id,
            requestJson: {},
            responseJson: {},
            jwtHeader: {},
            jwtPayload: {},
            redactions: [],
          };
        }),
      };
    }
  }

  const [stats, logs, handshakeErrors] = await Promise.all([
    getAdminStats(),
    getAdminLogs(5),
    listHandshakeErrorLogs({ limit: 3 }),
  ]);

  return {
    ...emptyData(),
    stats,
    logs,
    handshakeErrors,
  };
}

export async function getAdminSettings() {
  const [bans, apps] = await Promise.all([listAdminBans(), getAdminApps()]);
  return { bans, apps };
}

export async function searchAdmin(query: string) {
  const normalized = query.trim().toLowerCase();
  if (!normalized || !isDatabaseEnabled()) return [];

  const fast = await trySearchAdminFast(getAdminPrisma(), query);
  if (fast) return fast;

  const match = { contains: query.trim(), mode: 'insensitive' as const };
  const [organisations, users, directTeams] = await Promise.all([
    getAdminOrganisations(4, { q: query }),
    getAdminUsers(5, false, { q: query }),
    getAdminPrisma().team.findMany({
      where: {
        OR: [{ name: match }, { slug: match }, { description: match }],
      },
      select: {
        id: true,
        orgId: true,
        name: true,
        description: true,
        isDefault: true,
        org: { select: { id: true, name: true, slug: true, domain: true } },
        _count: { select: { members: { where: { status: 'ACTIVE' } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 4,
    }),
  ]);
  const orgMatches = organisations.slice(0, 4).map((organisation) => ({ type: 'organisation', organisation }));
  const teamMatches = directTeams.map((team) => ({
    type: 'team',
    organisation: {
      id: team.org.id,
      name: team.org.name,
      slug: team.org.slug,
      domain: team.org.domain,
    },
    team: {
      id: team.id,
      orgId: team.orgId,
      name: team.name,
      description: team.description,
      isDefault: team.isDefault,
      members: team._count.members,
    },
  }));
  const userMatches = users.slice(0, 5).map((user) => ({ type: 'user', user }));

  return [...orgMatches, ...teamMatches, ...userMatches];
}
