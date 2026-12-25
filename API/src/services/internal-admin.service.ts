import { getAdminPrisma } from '../db/prisma.js';
import { adminAvatarImageUrl, avatarImageBaseUrl } from '../utils/avatar-url.js';
import { listHandshakeErrorLogs } from './handshake-error-log.service.js';
import { emptyData, getAdminStats, isDatabaseEnabled } from './internal-admin.service.base.js';
import { listAdminBans } from './internal-admin-bans.service.js';
import { getAdminApps } from './internal-admin.service.apps.js';
import { getAdminDomains } from './internal-admin.service.domains.js';
import { getAdminOrganisations } from './internal-admin.service.organisations.js';
import { getAdminLogs, getAdminUsers } from './internal-admin.service.users.js';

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

export async function getAdminSession(claims: { userId: string; email: string; domain: string }) {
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
  };
}

export async function getAdminDashboard() {
  const [stats, domains, organisations, users, logs, handshakeErrors] = await Promise.all([
    getAdminStats(),
    getAdminDomains(),
    getAdminOrganisations(),
    getAdminUsers(),
    getAdminLogs(100),
    listHandshakeErrorLogs({ limit: 100 }),
  ]);

  return {
    ...emptyData(),
    stats,
    domains,
    organisations,
    users,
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

  const match = { contains: query.trim(), mode: 'insensitive' as const };
  const [organisations, users, directTeams] = await Promise.all([
    getAdminOrganisations(50, { q: query }),
    getAdminUsers(50, false, { q: query }),
    getAdminPrisma().team.findMany({
      where: {
        OR: [{ name: match }, { slug: match }, { description: match }],
      },
      include: {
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
