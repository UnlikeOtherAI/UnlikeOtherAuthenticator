import { withChosenOrganisationSlug } from './organisation-slug-admission.service.js';
import { runInTransaction } from '../db/tenant-context.js';
import { revokeEnterpriseOrganisation } from './enterprise-authority-revocation.service.js';
import { getAdminPrisma } from '../db/prisma.js';
import { runEnterpriseAuthorityTransaction } from './enterprise-authority-transaction.service.js';
import {
  normalizeAllowedEmailDomains,
  normalizeAllowedEmails,
} from '../utils/email-domain-list.js';
import { AppError } from '../utils/errors.js';
import { writeAuditLog, type AuditLogPrisma } from './audit-log.service.js';
import { writeOrgAuditLog, type OrgActorProvenance } from './org-audit-log.service.js';
import {
  assertMutableOrganisationMember,
  lockOrganisationMemberships,
} from './organisation-membership-lock.service.js';
import { lockRefreshSessionUserDomain } from './refresh-session-lock.service.js';
import { adminTeamAvatarImageUrl, avatarImageBaseUrl } from '../utils/avatar-url.js';
import {
  adminOrganisationArgs,
  displayDate,
  fetchLatestLoginsByUser,
  formatAdminOrganisation,
  isDatabaseEnabled,
  listLimit,
  normalizeDomain,
  type AdminDomainSummary,
} from './internal-admin.service.base.js';
import {
  deriveAvailableOrgSlug,
  ensureOrgRole,
  isP2002Error,
  isP2003Error,
  parseOrgFeatureRoles,
} from './organisation.service.base.js';
import { loadService } from './admin-onboarding-directory.service.js';
import { requireLifecycleActor } from './internal-admin-lifecycle.service.js';
import {
  deriveUniqueTeamSlug,
  normalizeTeamDescription,
  normalizeTeamName,
} from './team.service.base.js';
import { lockProductTeamPolicyExclusive } from './product-team-policy-lock.service.js';
import type { TwoFaPolicyValue } from './twofactor-policy.service.js';
import { tryGetAdminTeamsFast } from './internal-admin-list-fast.service.js';
import { tryGetAdminOrganisationsFast } from './internal-admin-orgs-fast.service.js';

async function loadDomainSummaries(domains: string[]): Promise<Map<string, AdminDomainSummary>> {
  const unique = [...new Set(domains.map(normalizeDomain).filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await getAdminPrisma().clientDomain.findMany({
    where: { domain: { in: unique } },
    select: { domain: true, label: true, allowedRedirectUrls: true, twoFaPolicy: true },
  });
  return new Map(rows.map((row) => [normalizeDomain(row.domain), row]));
}

export async function getAdminOrganisations(limit?: number, options?: { q?: string; domain?: string }) {
  if (!isDatabaseEnabled()) return [];

  const prisma = getAdminPrisma();
  const fast = await tryGetAdminOrganisationsFast(prisma, limit, options);
  if (fast) return fast;
  const q = options?.q?.trim();
  const domain = options?.domain?.trim() ? normalizeDomain(options.domain) : undefined;
  const match = q ? { contains: q, mode: 'insensitive' as const } : undefined;
  const labelMatchedDomains = match
    ? (
        await prisma.clientDomain.findMany({
          where: { label: match },
          select: { domain: true },
        })
      ).map((row) => normalizeDomain(row.domain))
    : [];
  const orgs = await prisma.organisation.findMany({
    where: {
      ...(domain ? { domain } : {}),
      ...(match
        ? {
            OR: [
              { name: match },
              { slug: match },
              { domain: match },
              ...(labelMatchedDomains.length ? [{ domain: { in: labelMatchedDomains } }] : []),
              { owner: { email: match } },
              { owner: { name: match } },
            ],
          }
        : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: listLimit(limit),
    ...adminOrganisationArgs,
  });
  const memberIds = [...new Set(orgs.flatMap((org) => org.members.map((member) => member.userId)))];
  const [latest, domainMap] = await Promise.all([
    fetchLatestLoginsByUser(prisma, memberIds),
    loadDomainSummaries(orgs.map((org) => org.domain)),
  ]);
  return orgs.map((org) => formatAdminOrganisation(org, latest, domainMap.get(normalizeDomain(org.domain))));
}

export async function getAdminOrganisation(orgId: string) {
  if (!isDatabaseEnabled()) return null;

  const prisma = getAdminPrisma();
  const org = await prisma.organisation.findUnique({
    where: { id: orgId },
    ...adminOrganisationArgs,
  });
  if (!org) return null;

  const memberIds = org.members.map((member) => member.userId);
  const [latest, domainMap] = await Promise.all([
    fetchLatestLoginsByUser(prisma, memberIds),
    loadDomainSummaries([org.domain]),
  ]);

  return formatAdminOrganisation(org, latest, domainMap.get(normalizeDomain(org.domain)));
}

export async function getAdminTeams(limit?: number) {
  if (!isDatabaseEnabled()) return [];

  const prisma = getAdminPrisma();
  const fast = await tryGetAdminTeamsFast(prisma, limit);
  if (fast) return fast;
  const teams = await prisma.team.findMany({
    orderBy: [{ org: { createdAt: 'desc' } }, { createdAt: 'asc' }],
    take: listLimit(limit),
    select: {
      id: true,
      orgId: true,
      name: true,
      description: true,
      isDefault: true,
      nessieInferenceGrant: true,
      lifecycleStatus: true,
      allowedEmailDomains: true,
      allowedEmails: true,
      org: { select: { name: true } },
      _count: { select: { members: true } },
    },
  });
  const baseUrl = avatarImageBaseUrl();
  return teams.map((team) => ({
    id: team.id,
    orgId: team.orgId,
    name: team.name,
    description: team.description ?? '',
    isDefault: team.isDefault,
    nessieInferenceAllowed: Boolean(team.nessieInferenceGrant),
    status: team.lifecycleStatus.toLowerCase(),
    members: team._count.members,
    orgName: team.org.name,
    allowedEmailDomains: team.allowedEmailDomains,
    allowedEmails: team.allowedEmails,
    avatarImageUrl: adminTeamAvatarImageUrl({ baseUrl, teamId: team.id }),
  }));
}

export async function getAdminTeam(orgId: string, teamId: string) {
  const org = await getAdminOrganisation(orgId);
  return org ? { org, team: org.teams.find((team) => team.id === teamId) ?? null } : null;
}

export async function createAdminOrganisation(input: {
  name: string;
  domain: string;
  ownerEmail: string;
  allowedEmailDomains?: string[];
  allowedEmails?: string[];
}) {
  const prisma = getAdminPrisma();
  const name = input.name.trim();
  const domain = normalizeDomain(input.domain);
  const ownerEmail = input.ownerEmail.trim().toLowerCase();
  if (!name || name.length > 100 || !domain || !ownerEmail) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_ORGANISATION_INPUT');
  }

  const owner = await prisma.user.findFirst({
    where: { email: ownerEmail },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (!owner) throw new AppError('BAD_REQUEST', 400, 'OWNER_NOT_FOUND');

  const created = await withChosenOrganisationSlug(() => runInTransaction(prisma, (tx) =>
    createAdminOrganisationRecords(tx, { ...input, name, domain }, owner.id),
  ));

  return {
    ...(await getAdminOrganisation(created.id)),
    created: displayDate(created.createdAt),
  };
}

/** Resolve the owner before calling. The wizard binds an exact, service-scoped account. */
export async function createAdminOrganisationRecords(
  tx: import('@prisma/client').PrismaClient,
  input: { name: string; domain: string; allowedEmailDomains?: string[]; allowedEmails?: string[] },
  ownerId: string,
) {
  const { name, domain } = input;
  const slug = await deriveAvailableOrgSlug({ domain, prisma: tx, name });
  const org = await tx.organisation.create({
    data: {
      domain,
      name,
      slug,
      ownerId,
      allowedEmailDomains: normalizeAllowedEmailDomains(input.allowedEmailDomains ?? []),
      allowedEmails: normalizeAllowedEmails(input.allowedEmails ?? []),
    },
    select: { id: true, createdAt: true },
  });
  const team = await tx.team.create({
    data: {
      orgId: org.id,
      // Named after the organisation, like every person-created first team.
      name,
      slug: await deriveUniqueTeamSlug({ orgId: org.id, prisma: tx, name }),
      isDefault: true,
    },
    select: { id: true },
  });

  try {
    await tx.orgMember.create({ data: { orgId: org.id, userId: ownerId, role: 'owner' } });
    await tx.teamMember.create({
      data: { teamId: team.id, userId: ownerId, teamRole: 'owner' },
    });
  } catch (err) {
    if (isP2002Error(err) || isP2003Error(err)) throw new AppError('BAD_REQUEST', 400);
    throw err;
  }

  return { id: org.id, teamId: team.id, createdAt: org.createdAt };
}

export async function updateAdminOrganisation(
  orgId: string,
  input: {
    actorEmail?: string;
    allowedEmailDomains?: string[];
    allowedEmails?: string[];
    twoFaPolicy?: TwoFaPolicyValue | null;
  },
) {
  const prisma = getAdminPrisma();
  await runEnterpriseAuthorityTransaction(prisma, async (tx) => {
    if (input.twoFaPolicy !== undefined) {
      // Token issuance holds the shared side of this fence through commit. Taking
      // the exclusive side before the policy read makes a switch see either the
      // complete old policy or the complete new policy, never a stale decision.
      await lockProductTeamPolicyExclusive(tx);
    }
    const existing = await tx.organisation.findUnique({
      where: { id: orgId },
      select: { id: true, domain: true, twoFaPolicy: true },
    });
    if (!existing) throw new AppError('NOT_FOUND', 404, 'ORGANISATION_NOT_FOUND');

    const data: {
      allowedEmailDomains?: string[];
      allowedEmails?: string[];
      twoFaPolicy?: TwoFaPolicyValue | null;
    } = {};
    if (input.allowedEmailDomains !== undefined) {
      data.allowedEmailDomains = normalizeAllowedEmailDomains(input.allowedEmailDomains);
    }
    if (input.allowedEmails !== undefined) {
      data.allowedEmails = normalizeAllowedEmails(input.allowedEmails);
    }
    if (input.twoFaPolicy !== undefined) data.twoFaPolicy = input.twoFaPolicy;
    if (Object.keys(data).length > 0) {
      await tx.organisation.update({ where: { id: orgId }, data });
    }

    if (input.twoFaPolicy !== undefined && input.twoFaPolicy !== existing.twoFaPolicy) {
      await revokeEnterpriseOrganisation(tx, orgId);
      if (!input.actorEmail) throw new AppError('INTERNAL', 500, 'MISSING_ADMIN_CLAIMS');
      await writeAuditLog(
        {
          actorEmail: input.actorEmail,
          action: 'organisation.twofa_policy_updated',
          targetDomain: existing.domain,
          metadata: {
            orgId,
            priorPolicy: existing.twoFaPolicy ?? null,
            nextPolicy: input.twoFaPolicy,
          },
        },
        { prisma: tx as unknown as AuditLogPrisma },
      );
    }
  });

  return getAdminOrganisation(orgId);
}

export async function updateAdminTeam(
  orgId: string,
  teamId: string,
  input: {
    name?: string;
    description?: string | null;
    allowedEmailDomains?: string[];
    allowedEmails?: string[];
  },
) {
  const prisma = getAdminPrisma();
  const team = await prisma.team.findFirst({ where: { id: teamId, orgId }, select: { id: true } });
  if (!team) throw new AppError('NOT_FOUND', 404, 'TEAM_NOT_FOUND');

  const data: {
    name?: string;
    description?: string | null;
    allowedEmailDomains?: string[];
    allowedEmails?: string[];
  } = {};
  if (input.name !== undefined) {
    data.name = normalizeTeamName(input.name);
  }
  if (input.description !== undefined) {
    data.description = normalizeTeamDescription(input.description) ?? null;
  }
  if (input.allowedEmailDomains !== undefined) {
    data.allowedEmailDomains = normalizeAllowedEmailDomains(input.allowedEmailDomains);
  }
  if (input.allowedEmails !== undefined) {
    data.allowedEmails = normalizeAllowedEmails(input.allowedEmails);
  }

  if (Object.keys(data).length > 0) {
    try {
      await prisma.team.update({ where: { id: teamId }, data });
    } catch (err) {
      if (isP2002Error(err)) throw new AppError('BAD_REQUEST', 400, 'TEAM_NAME_EXISTS');
      throw err;
    }
  }

  return getAdminTeam(orgId, teamId);
}

export async function updateAdminOrganisationMemberRole(input: {
  orgId: string;
  userId: string;
  role: 'member' | 'admin';
  actor: Extract<OrgActorProvenance, { via: 'admin_superuser' }> & { tokenVersion: number };
}) {
  if (!['member', 'admin'].includes(input.role)) throw new AppError('BAD_REQUEST', 400);
  const prisma = getAdminPrisma();
  const targetOrg = await prisma.organisation.findUnique({
    where: { id: input.orgId },
    select: { id: true, domain: true },
  });
  if (!targetOrg) throw new AppError('NOT_FOUND', 404, 'ORGANISATION_NOT_FOUND');

  // Validate the requested role against the organisation's verified signed
  // service org_roles vocabulary outside the DB lock transaction. Never treat
  // missing or unverified service configuration as approval for a role write.
  const { config } = await loadService(targetOrg.domain, prisma);
  ensureOrgRole(input.role, parseOrgFeatureRoles(config));

  await runEnterpriseAuthorityTransaction(prisma, async (tx) => {
    await requireLifecycleActor(tx, {
      userId: input.actor.userId,
      tokenVersion: input.actor.tokenVersion,
    });
    const org = await tx.organisation.findUnique({
      where: { id: input.orgId },
      select: { id: true, domain: true, ownerId: true },
    });
    if (!org) throw new AppError('NOT_FOUND', 404, 'ORGANISATION_NOT_FOUND');
    await lockRefreshSessionUserDomain({ userId: input.userId, domain: org.domain }, { prisma: tx });
    await lockOrganisationMemberships(tx, org.id, [input.userId]);
    const member = await tx.orgMember.findFirst({
      where: { orgId: org.id, userId: input.userId, status: 'ACTIVE' },
      select: { id: true, role: true, userId: true },
    });
    if (!member) throw new AppError('NOT_FOUND', 404, 'MEMBER_NOT_FOUND');
    assertMutableOrganisationMember(member, org.ownerId ?? '');
    if (member.role === input.role) return;

    await tx.orgMember.update({ where: { id: member.id }, data: { role: input.role } });
    await revokeEnterpriseOrganisation(tx, org.id, input.userId);
    await writeOrgAuditLog(
      {
        orgId: org.id,
        actor: { via: 'admin_superuser', userId: input.actor.userId, email: input.actor.email },
        action: 'member.role_changed',
        targetType: 'org_member',
        targetId: member.id,
        metadata: { userId: input.userId, role: input.role, previousRole: member.role },
      },
      { prisma: tx },
    );
    await writeAuditLog(
      {
        actorEmail: input.actor.email,
        action: 'organisation.member_role_updated',
        targetDomain: org.domain,
        metadata: { orgId: org.id, userId: input.userId, role: input.role, previousRole: member.role },
      },
      { prisma: tx as unknown as AuditLogPrisma },
    );
  });
  return getAdminOrganisation(input.orgId);
}
