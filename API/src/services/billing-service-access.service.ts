import { BillingAppKeyPurpose, MembershipStatus, Prisma, type PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';

import { getAdminPrisma } from '../db/prisma.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { productTeamMemberWhere } from './guest-membership.js';
import { assertProductParticipation } from './product-participation.service.js';
import { GUEST_ROLE } from './role-grants.js';
import { verifyBillingActor } from './billing-actor.service.js';
import type { BillingActorEndpoint } from './billing-actor-audience.service.js';
import type { VerifiedBillingAppKey } from './billing-app-key.service.js';
import { normalizeBillingServiceIdentifier } from './billing-tariff.service.js';
import { activeAuthorityUserWhere } from './organisation-team-authority.service.js';

type AccessPrisma = Pick<PrismaClient, 'billingServiceAccess'>;

function client(deps?: { prisma?: AccessPrisma }): AccessPrisma {
  return deps?.prisma ?? getAdminPrisma();
}

export async function confirmDirectBillingServiceAccess(
  params: {
    serviceId: string;
    appKeyId: string;
    organisationId: string;
    teamId: string;
    userId: string;
  },
  deps?: { prisma?: AccessPrisma; now?: () => Date },
): Promise<void> {
  const now = deps?.now?.() ?? new Date();
  await client(deps).billingServiceAccess.upsert({
    where: {
      serviceId_teamId_userId: {
        serviceId: params.serviceId,
        teamId: params.teamId,
        userId: params.userId,
      },
    },
    create: {
      serviceId: params.serviceId,
      appKeyId: params.appKeyId,
      orgId: params.organisationId,
      teamId: params.teamId,
      userId: params.userId,
      active: true,
      firstConfirmedAt: now,
      lastConfirmedAt: now,
    },
    update: {
      appKeyId: params.appKeyId,
      orgId: params.organisationId,
      active: true,
      revokedAt: null,
      lastConfirmedAt: now,
    },
  });
}

export async function confirmAuthenticatedDirectBillingServiceAccess(
  params: {
    credential: VerifiedBillingAppKey;
    actorToken: string;
    endpoint: BillingActorEndpoint;
    request: {
      product: string;
      organisationId: string;
      teamId: string;
      userId: string;
    };
  },
  deps?: {
    prisma?: PrismaClient;
    now?: () => Date;
    verifyActor?: typeof verifyBillingActor;
  },
): Promise<void> {
  const product = normalizeBillingServiceIdentifier(params.request.product);
  if (
    params.credential.purpose !== BillingAppKeyPurpose.CUSTOMER_LIFECYCLE ||
    product !== params.credential.service.identifier
  ) {
    throw new AppError('FORBIDDEN', 403, 'BILLING_PRODUCT_MISMATCH');
  }
  const request = { ...params.request, product };
  const verifiedActor = await (deps?.verifyActor ?? verifyBillingActor)({
    token: params.actorToken,
    credential: params.credential,
    endpoint: params.endpoint,
    request,
  });

  const prisma = deps?.prisma ?? getAdminPrisma();
  const confirmedAt = deps?.now?.() ?? new Date();
  await prisma.$transaction(
    async (tx) => {
      const issuer = new URL(params.credential.actorIssuer);
      const clientDomain = normalizeDomain(issuer.hostname);
      if (issuer.protocol === 'https:' && issuer.pathname === '/' && !issuer.port && !issuer.search && !issuer.hash) {
        await assertProductParticipation(tx, request.userId, issuer.hostname);
      }
      const [user, service, orgMember, team] = await Promise.all([
        tx.user.findFirst({
          where: {
            ...activeAuthorityUserWhere(confirmedAt),
            id: request.userId,
            ...(typeof verifiedActor?.tv === 'number' ? { tokenVersion: verifiedActor.tv } : {}),
          },
          select: { id: true },
        }),
        tx.billingService.findFirst({
          where: {
            id: params.credential.service.id,
            identifier: product,
            active: true,
          },
          select: { id: true },
        }),
        tx.orgMember.findUnique({
          where: {
            orgId_userId: {
              orgId: request.organisationId,
              userId: request.userId,
            },
          },
          select: { status: true },
        }),
        tx.team.findFirst({
          where: {
            id: request.teamId,
            orgId: request.organisationId,
            lifecycleStatus: 'ACTIVE',
            org: { lifecycleStatus: 'ACTIVE' },
            members: {
              some: {
                userId: request.userId,
                status: MembershipStatus.ACTIVE,
                ...productTeamMemberWhere(clientDomain),
              },
            },
          },
          select: { id: true },
        }),
      ]);
      if (!user || !service || orgMember?.status !== MembershipStatus.ACTIVE || !team) {
        throw new AppError('FORBIDDEN', 403, 'BILLING_SUBJECT_NOT_ENTITLED');
      }
      await confirmDirectBillingServiceAccess(
        {
          serviceId: params.credential.service.id,
          appKeyId: params.credential.id,
          organisationId: request.organisationId,
          teamId: request.teamId,
          userId: request.userId,
        },
        { prisma: tx, now: () => confirmedAt },
      );
    },
    // A concurrent product erasure reads and removes this same access record.
    // Serializing both transactions prevents an in-flight confirmation from restoring it.
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export type DirectBillingServiceAccess = {
  serviceId: string;
  product: string;
  name: string;
  userIds: string[];
};

function issuerDomainFromUrl(actorIssuer: string | undefined): string | null {
  if (!actorIssuer) return null;
  try {
    return normalizeDomain(new URL(actorIssuer).hostname);
  } catch {
    return null;
  }
}

export async function listDirectTeamBillingServiceAccess(
  params: { organisationId: string; teamId: string },
  deps?: { prisma?: AccessPrisma },
): Promise<DirectBillingServiceAccess[]> {
  const rows = await client(deps).billingServiceAccess.findMany({
    where: {
      orgId: params.organisationId,
      teamId: params.teamId,
      active: true,
      revokedAt: null,
      user: {
        orgMembers: {
          some: {
            orgId: params.organisationId,
            status: MembershipStatus.ACTIVE,
          },
        },
        teamMembers: {
          some: {
            teamId: params.teamId,
            status: MembershipStatus.ACTIVE,
          },
        },
      },
    },
    select: {
      serviceId: true,
      userId: true,
      service: {
        select: { identifier: true, name: true, active: true },
      },
      appKey: {
        select: { actorIssuer: true },
      },
      user: {
        select: {
          teamMembers: {
            where: { teamId: params.teamId, status: MembershipStatus.ACTIVE },
            select: { teamRole: true, guestDomain: true },
          },
        },
      },
    },
  });
  const services = new Map<string, DirectBillingServiceAccess>();
  for (const row of rows) {
    if (!row.service.active) continue;
    const teamMembers = row.user?.teamMembers;
    if (teamMembers && teamMembers.length > 0) {
      const issuerDomain = issuerDomainFromUrl(row.appKey?.actorIssuer);
      const entitled = teamMembers.some(
        (member) =>
          member.teamRole !== GUEST_ROLE ||
          (issuerDomain !== null &&
            member.guestDomain !== null &&
            normalizeDomain(member.guestDomain) === issuerDomain),
      );
      if (!entitled) continue;
    }
    const existing = services.get(row.serviceId) ?? {
      serviceId: row.serviceId,
      product: row.service.identifier,
      name: row.service.name,
      userIds: [],
    };
    if (!existing.userIds.includes(row.userId)) existing.userIds.push(row.userId);
    services.set(row.serviceId, existing);
  }
  return [...services.values()]
    .map((service) => ({ ...service, userIds: service.userIds.sort() }))
    .sort((left, right) => left.product.localeCompare(right.product));
}

export function billingAccessFingerprint(accesses: DirectBillingServiceAccess[]): string {
  const canonical = accesses
    .map((access) => ({
      serviceId: access.serviceId,
      userIds: [...access.userIds].sort(),
    }))
    .sort((left, right) => left.serviceId.localeCompare(right.serviceId));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
