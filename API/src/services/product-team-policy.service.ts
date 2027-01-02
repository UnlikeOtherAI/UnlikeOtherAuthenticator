import { BillingAppKeyPurpose, Prisma, type PrismaClient } from '@prisma/client';

import { getAdminPrisma } from '../db/prisma.js';
import { normalizeDomain } from '../utils/domain.js';

export type ProductTeamPolicy =
  | { scope: 'client_domain' }
  | {
      scope: 'all_active_memberships';
      serviceId: string;
      product: string;
    };

export const CLIENT_DOMAIN_TEAM_POLICY: ProductTeamPolicy = {
  scope: 'client_domain',
};

export type ProductTeamPolicyPrisma = Pick<PrismaClient, 'billingAppKey' | 'clientDomain'>;

/**
 * Resolve the server-owned policy that connects one verified SSO config domain
 * to one UOA billing product. The signed client config cannot opt itself in.
 *
 * A product domain is eligible only when it is an active ClientDomain and an
 * exact HTTPS actor issuer for at least one current CUSTOMER_LIFECYCLE key. All
 * matching keys must belong to the same active BillingService; unknown,
 * inactive, expired, revoked, or ambiguous mappings retain legacy same-domain
 * isolation. Reusing this already-administered credential binding avoids a
 * circular dependency on direct-access evidence, which is written only after
 * the first successful product login.
 */
export async function resolveProductTeamPolicy(
  params: { domain: string },
  deps?: {
    now?: () => Date;
    prisma?: ProductTeamPolicyPrisma;
  },
): Promise<ProductTeamPolicy> {
  const domain = normalizeDomain(params.domain);
  if (!domain) return CLIENT_DOMAIN_TEAM_POLICY;

  const prisma = (deps?.prisma ?? (getAdminPrisma() as ProductTeamPolicyPrisma)) as ProductTeamPolicyPrisma &
    Partial<Pick<PrismaClient, '$queryRaw'>>;
  const now = deps?.now?.() ?? new Date();

  if (typeof prisma.$queryRaw === 'function') {
    const rows = await prisma.$queryRaw<
      Array<{
        _fp: number;
        domain_status: string | null;
        service_ids: string[] | null;
        service_identifiers: string[] | null;
      }>
    >(Prisma.sql`
      SELECT
        1 AS _fp,
        cd.status AS domain_status,
        array_agg(DISTINCT bs.id) FILTER (WHERE bs.id IS NOT NULL) AS service_ids,
        array_agg(DISTINCT bs.identifier) FILTER (WHERE bs.identifier IS NOT NULL) AS service_identifiers
      FROM (SELECT 1) _one
      LEFT JOIN client_domains cd ON cd.domain = ${domain}
      LEFT JOIN billing_app_keys bak ON cd.status = 'active'
        AND bak.actor_issuer = ${`https://${domain}`}
        AND bak.purpose = 'CUSTOMER_LIFECYCLE'
        AND bak.revoked_at IS NULL
        AND (bak.expires_at IS NULL OR bak.expires_at > ${now})
      LEFT JOIN billing_services bs ON bs.id = bak.service_id AND bs.active = true
      GROUP BY cd.status
    `);
    const row = rows?.[0];
    if (row && row._fp === 1) {
      if (row.domain_status !== 'active') return CLIENT_DOMAIN_TEAM_POLICY;
      const serviceIds = row.service_ids ?? [];
      const identifiers = row.service_identifiers ?? [];
      if (serviceIds.length !== 1 || !serviceIds[0] || !identifiers[0]) {
        return CLIENT_DOMAIN_TEAM_POLICY;
      }
      return {
        scope: 'all_active_memberships',
        serviceId: serviceIds[0],
        product: identifiers[0],
      };
    }
  }

  const clientDomain = await prisma.clientDomain.findUnique({
    where: { domain },
    select: { status: true },
  });
  if (clientDomain?.status !== 'active') return CLIENT_DOMAIN_TEAM_POLICY;

  const appKeys = await prisma.billingAppKey.findMany({
    where: {
      actorIssuer: `https://${domain}`,
      purpose: BillingAppKeyPurpose.CUSTOMER_LIFECYCLE,
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      service: { active: true },
    },
    select: {
      serviceId: true,
      service: { select: { identifier: true } },
    },
  });

  const services = new Map(appKeys.map((row) => [row.serviceId, row.service.identifier] as const));
  if (services.size !== 1) return CLIENT_DOMAIN_TEAM_POLICY;

  const service = services.entries().next().value;
  if (!service) return CLIENT_DOMAIN_TEAM_POLICY;
  const [serviceId, product] = service;
  return { scope: 'all_active_memberships', serviceId, product };
}
