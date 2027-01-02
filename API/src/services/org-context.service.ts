import type { AgentGrantEvidence } from './agent-connection-grant-evidence.service.js';
import type { PrismaClient, SessionAssurance } from '@prisma/client';

import { getEnv } from '../config/env.js';
import { getAdminPrisma, getPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import { activeAuthorityUserWhere } from './organisation-team-authority.service.js';
import { assertOrgAccessPolicy } from './org-sso-policy.service.js';
import type { ClientConfig } from './config.service.js';
import { assertDatabaseEnabled, normalizeDomain } from './organisation.service.base.js';
import { productOrgMemberWhere, productTeamMemberWhere } from './guest-membership.js';
import { GUEST_ROLE } from './role-grants.js';
import {
  resolveProductTeamPolicy,
  type ProductTeamPolicy,
  type ProductTeamPolicyPrisma,
} from './product-team-policy.service.js';
import { tryFastGetActiveUserOrgContext } from './org-context-fast.service.js';

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

type OrgContextPrisma = PrismaClient;

type OrgContextDeps = {
  crossProductPrisma?: OrgContextPrisma;
  env?: ReturnType<typeof getEnv>;
  policyPrisma?: ProductTeamPolicyPrisma;
  prisma?: OrgContextPrisma;
};

export type OrgContext = {
  org_id: string;
  /**
   * The DNS-safe tenant label. It is derived from Organisation.slug, which is
   * unique for the authenticated product domain; Team.slug is only local to an
   * organisation and must not be used as a host label.
   */
  tenant_slug: string;
  org_role: string;
  teams: string[];
  team_roles: Record<string, string>;
  groups?: string[];
  group_admin?: string[];
};

export function agentGrantOrgContext(org: OrgContext, teamId: string): OrgContext {
  return { org_id: org.org_id, tenant_slug: org.tenant_slug, org_role: org.org_role,
    teams: [teamId], team_roles: org.team_roles[teamId] ? { [teamId]: org.team_roles[teamId] } : {} };
}

function ensureFeatureEnabled(config: ClientConfig): void {
  if (!config.org_features?.enabled) {
    throw new AppError('NOT_FOUND', 404);
  }
}

export async function getActiveUserOrgContext(
  params: {
    userId: string;
    assuranceId?: string;
    authenticationEvidenceId?: string;
    domain: string;
    /** Resolve one requested organisation instead of the first active membership. */
    orgId?: string;
    groupsEnabled?: boolean;
    /** Server-owned product policy only; callers must never derive this from browser input. */
    allowCrossDomain?: boolean;
    /** An agent connection grant's rechecked evidence, standing in for a session proof's SSO method only. */
    agentGrant?: AgentGrantEvidence;
    /** Already-validated SessionAssurance from the same transaction (skips re-validation). */
    prevalidatedAssurance?: SessionAssurance | null;
  },
  deps?: OrgContextDeps,
): Promise<OrgContext | null> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const userId = params.userId.trim();
  const domain = normalizeDomain(params.domain);
  const orgId = params.orgId?.trim();
  if (!userId || !domain) throw new AppError('BAD_REQUEST', 400);
  if (params.orgId !== undefined && !orgId) throw new AppError('BAD_REQUEST', 400);

  const prisma = deps?.prisma ?? (getPrisma() as unknown as OrgContextPrisma);

  const fast = await tryFastGetActiveUserOrgContext(prisma as Partial<PrismaClient>, {
    userId,
    domain,
    orgId,
    groupsEnabled: params.groupsEnabled,
    allowCrossDomain: params.allowCrossDomain,
    authenticationEvidenceId: params.authenticationEvidenceId,
    agentGrant: params.agentGrant,
    prevalidatedAssurance: params.prevalidatedAssurance,
  });
  if (fast.handled) return fast.context;

  // Lifecycle enforcement (design §4.1): only ACTIVE memberships appear in the token/context.
  // A DEACTIVATED or REMOVED membership disappears from claims within one access-token TTL because
  // org claims are re-resolved on every refresh — no separate revocation machinery needed.
  const orgMembership = await prisma.orgMember.findFirst({
    where: {
      userId,
      ...(orgId ? { orgId } : {}),
      status: 'ACTIVE',
      user: activeAuthorityUserWhere(),
      org: { lifecycleStatus: 'ACTIVE', ...(params.allowCrossDomain ? {} : { domain }) },
      AND: [productOrgMemberWhere(userId, domain)],
    },
    select: {
      orgId: true,
      role: true,
      org: { select: { slug: true, ownerId: true } },
    },
  });

  if (!orgMembership) return null;

  const isOrgManager =
    orgMembership.role === 'owner' ||
    orgMembership.role === 'admin' ||
    orgMembership.org.ownerId === userId;

  // Run org access policy, unpaid seat lookup, team memberships, org-managed teams,
  // and optional group memberships in one parallel wave, then filter unpaid teams in JS.
  const [policyRes, unpaidRes, teamMembershipsRes, admittedRes, groupMembershipsRes] = await Promise.all([
    settle(assertOrgAccessPolicy({
      userId, domain, orgId: orgMembership.orgId, assuranceId: params.assuranceId,
      authenticationEvidenceId: params.authenticationEvidenceId, agentGrant: params.agentGrant,
      prevalidatedAssurance: params.prevalidatedAssurance,
    }, prisma)),
    // The function exposes only this person's unpaid seat scopes to this relying party; the
    // tenant connection has no read privileges on the underlying financial or credential tables.
    settle(prisma.$queryRaw<Array<{ team_id: string | null }>>`
      SELECT team_id FROM billing_pending_product_seats(${orgMembership.orgId},${userId},${domain})`),
    settle(prisma.teamMember.findMany({
      where: {
        userId,
        status: 'ACTIVE',
        team: {
          orgId: orgMembership.orgId,
          lifecycleStatus: 'ACTIVE',
          org: { lifecycleStatus: 'ACTIVE' },
        },
        AND: [productTeamMemberWhere(domain)],
      },
      orderBy: { teamId: 'asc' },
      select: { teamId: true, teamRole: true },
    })),
    isOrgManager
      ? settle(prisma.team.findMany({
          where: { orgId: orgMembership.orgId, lifecycleStatus: 'ACTIVE' },
          select: { id: true },
          orderBy: { id: 'asc' },
        }))
      : Promise.resolve({ ok: true as const, value: [] as Array<{ id: string }> }),
    params.groupsEnabled
      ? settle(prisma.groupMember.findMany({
          where: { userId, group: { orgId: orgMembership.orgId } },
          orderBy: { groupId: 'asc' },
          select: { groupId: true, isAdmin: true },
        }))
      : Promise.resolve({ ok: true as const, value: [] as Array<{ groupId: string; isAdmin: boolean }> }),
  ]);

  if (!policyRes.ok) throw policyRes.error;
  if (!unpaidRes.ok) throw unpaidRes.error;
  const unpaid = unpaidRes.value;
  if (unpaid.some((row) => row.team_id === null)) return null;
  if (!teamMembershipsRes.ok) throw teamMembershipsRes.error;

  const unpaidTeamIds = unpaid.length > 0
    ? new Set(unpaid.flatMap((row) => (row.team_id ? [row.team_id] : [])))
    : null;
  const teamRoles: Record<string, string> = {};
  const teams: string[] = [];
  for (const row of teamMembershipsRes.value) {
    if (unpaidTeamIds?.has(row.teamId)) continue;
    teamRoles[row.teamId] = row.teamRole;
    teams.push(row.teamId);
  }
  // Effective org authority is not a TeamMember record. Claims list selectable
  // teams while retaining the org role as the source of that authority.
  if (isOrgManager) {
    if (!admittedRes.ok) throw admittedRes.error;
    const managerRole = orgMembership.org.ownerId === userId ? 'owner' : orgMembership.role;
    // Org authority reaches every team, so a guest row it also holds never narrows it.
    for (const teamId of teams) {
      if (teamRoles[teamId] === GUEST_ROLE) teamRoles[teamId] = managerRole;
    }
    const existing = new Set(teams);
    for (const team of admittedRes.value) {
      if (unpaidTeamIds?.has(team.id) || existing.has(team.id)) continue;
      teams.push(team.id);
      teamRoles[team.id] = managerRole;
    }
    teams.sort();
  }

  const context: OrgContext = {
    org_id: orgMembership.orgId,
    tenant_slug: orgMembership.org.slug,
    org_role: orgMembership.role,
    teams,
    team_roles: teamRoles,
  };

  if (!params.groupsEnabled) {
    return context;
  }

  if (!groupMembershipsRes.ok) throw groupMembershipsRes.error;
  const groupMemberships = groupMembershipsRes.value;

  const groups = groupMemberships.map((row) => row.groupId);
  const groupAdmins = groupMemberships.filter((row) => row.isAdmin).map((row) => row.groupId);

  if (groups.length > 0) {
    context.groups = groups;
  }
  if (groupAdmins.length > 0) {
    context.group_admin = groupAdmins;
  }

  return context;
}

/**
 * Resolve one exact active organisation for a client. Legacy same-domain scope
 * wins; only an unambiguous active product mapping may retry across domains.
 */
export async function getActiveClientOrgContext(
  params: {
    userId: string;
    assuranceId?: string;
    authenticationEvidenceId?: string;
    domain: string;
    orgId: string;
    groupsEnabled?: boolean;
    agentGrant?: AgentGrantEvidence;
    prevalidatedAssurance?: SessionAssurance | null;
    policy?: ProductTeamPolicy;
    skipSameDomain?: boolean;
  },
  deps?: OrgContextDeps,
): Promise<OrgContext | null> {
  if (!params.skipSameDomain) {
    const sameDomain = await getActiveUserOrgContext(params, deps);
    if (sameDomain) return sameDomain;
  }

  const policy = params.policy ?? await resolveProductTeamPolicy(
    { domain: params.domain },
    {
      prisma: deps?.policyPrisma ?? (getAdminPrisma() as unknown as ProductTeamPolicyPrisma),
    },
  );
  if (policy.scope !== 'all_active_memberships') return null;

  const crossProductPrisma =
    deps?.crossProductPrisma ?? (getAdminPrisma() as unknown as OrgContextPrisma);
  return getActiveUserOrgContext(
    { ...params, allowCrossDomain: true },
    { ...deps, prisma: crossProductPrisma },
  );
}

export async function getUserOrgContext(
  params: {
    userId: string;
    assuranceId?: string;
    authenticationEvidenceId?: string;
    domain: string;
    config: ClientConfig;
    /** Resolve one requested organisation instead of the first active membership. */
    orgId?: string;
    agentGrant?: AgentGrantEvidence;
    prevalidatedAssurance?: SessionAssurance | null;
  },
  deps?: OrgContextDeps,
): Promise<OrgContext | null> {
  ensureFeatureEnabled(params.config);
  return getActiveUserOrgContext(
    {
      userId: params.userId,
      assuranceId: params.assuranceId,
      authenticationEvidenceId: params.authenticationEvidenceId,
      domain: params.domain,
      orgId: params.orgId,
      agentGrant: params.agentGrant,
      prevalidatedAssurance: params.prevalidatedAssurance,
      groupsEnabled: params.config.org_features?.groups_enabled,
    },
    deps,
  );
}
