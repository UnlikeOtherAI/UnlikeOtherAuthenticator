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
import {
  DEFAULT_LIST_LIMIT,
  adminOrganisationArgs,
  displayDate,
  formatAdminOrganisation,
  isDatabaseEnabled,
  latestLogsByUser,
  listLimit,
  normalizeDomain,
} from './internal-admin.service.base.js';
import {
  deriveAvailableOrgSlug,
  isP2002Error,
  isP2003Error,
} from './organisation.service.base.js';
import {
  deriveUniqueTeamSlug,
  normalizeTeamDescription,
  normalizeTeamName,
} from './team.service.base.js';
import { lockProductTeamPolicyExclusive } from './product-team-policy-lock.service.js';
import type { TwoFaPolicyValue } from './twofactor-policy.service.js';

export async function getAdminOrganisations(limit?: number) {
  if (!isDatabaseEnabled()) return [];

  const prisma = getAdminPrisma();
  const orgs = await prisma.organisation.findMany({
    orderBy: { createdAt: 'desc' },
    take: listLimit(limit),
    ...adminOrganisationArgs,
  });
  const memberIds = [...new Set(orgs.flatMap((org) => org.members.map((member) => member.userId)))];
  const logs = memberIds.length
    ? await prisma.loginLog.findMany({
        where: { userId: { in: memberIds } },
        orderBy: { createdAt: 'desc' },
        take: Math.max(memberIds.length * 5, DEFAULT_LIST_LIMIT),
      })
    : [];
  return orgs.map((org) => formatAdminOrganisation(org, latestLogsByUser(logs)));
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
  const logs = memberIds.length
    ? await prisma.loginLog.findMany({
        where: { userId: { in: memberIds } },
        orderBy: { createdAt: 'desc' },
        take: Math.max(memberIds.length * 5, DEFAULT_LIST_LIMIT),
      })
    : [];

  return formatAdminOrganisation(org, latestLogsByUser(logs));
}

export async function getAdminTeams(limit?: number) {
  const orgs = await getAdminOrganisations(limit);
  return orgs
    .flatMap((org) => org.teams.map((team) => ({ ...team, orgName: org.name })))
    .slice(0, listLimit(limit));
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
