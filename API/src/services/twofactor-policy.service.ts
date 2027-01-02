import { Prisma, type PrismaClient } from '@prisma/client';
import { getAdminAuthDomain } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import type { ClientConfig } from './config.service.js';

export type TwoFaPolicyValue = 'OFF' | 'OPTIONAL' | 'REQUIRED';
export type TwoFaPolicyInput = 'off' | 'optional' | 'required';
export type OrganisationTwoFaPolicyInput = 'inherit' | TwoFaPolicyInput;

const policyRank: Record<TwoFaPolicyValue, number> = {
  OFF: 0,
  OPTIONAL: 1,
  REQUIRED: 2,
};

type PolicyPrisma = {
  clientDomain: {
    findUnique(args: {
      where: { domain: string };
      select: { twoFaPolicy: true };
    }): Promise<{ twoFaPolicy: TwoFaPolicyValue } | null>;
  };
  organisation: {
    findUnique(args: {
      where: { id: string };
      select: { twoFaPolicy: true };
    }): Promise<{ twoFaPolicy: TwoFaPolicyValue | null } | null>;
    findMany(args: {
      where: Record<string, unknown>;
      select: { twoFaPolicy: true };
    }): Promise<Array<{ twoFaPolicy: TwoFaPolicyValue | null }>>;
  };
};

function prismaClient(deps?: { prisma?: PolicyPrisma }): PolicyPrisma {
  return deps?.prisma ?? (getAdminPrisma() as unknown as PolicyPrisma);
}

export function strongestTwoFaPolicy(
  first: TwoFaPolicyValue,
  second: TwoFaPolicyValue,
): TwoFaPolicyValue {
  return policyRank[second] > policyRank[first] ? second : first;
}

export function isTwoFaAuthenticationSufficient(params: {
  policy: TwoFaPolicyValue;
  twoFaEnabled: boolean;
  twoFaCompleted: boolean;
}): boolean {
  if (params.policy === 'OFF') return true;
  if (params.twoFaEnabled) return params.twoFaCompleted;
  return params.policy !== 'REQUIRED';
}

export function toPublicTwoFaPolicy(policy: TwoFaPolicyValue): TwoFaPolicyInput {
  return policy.toLowerCase() as TwoFaPolicyInput;
}

export function parseTwoFaPolicyInput(value: unknown): TwoFaPolicyValue {
  if (value === 'off') return 'OFF';
  if (value === 'optional') return 'OPTIONAL';
  if (value === 'required') return 'REQUIRED';
  throw new AppError('BAD_REQUEST', 400, 'INVALID_TWOFA_POLICY');
}

export function parseOrganisationTwoFaPolicyInput(value: unknown): TwoFaPolicyValue | null {
  if (value === 'inherit') return null;
  return parseTwoFaPolicyInput(value);
}

export async function resolveTwoFaPolicy(
  params: {
    config: Pick<ClientConfig, '2fa_enabled' | 'domain'>;
    userId?: string | null;
    /** Exact selected or prospective team, including one from another product domain. */
    orgId?: string | null;
  },
  deps?: { prisma?: PolicyPrisma },
): Promise<TwoFaPolicyValue> {
  // Two-factor is off for the first-party Admin domain (owner decision, 2026-12-17). Admin
  // sign-in still needs Google or email + password and a SUPERUSER role on the Admin domain.
  if (normalizeDomain(params.config.domain) === normalizeDomain(getAdminAuthDomain())) {
    return 'OFF';
  }
  if (params.config['2fa_enabled'] !== true) {
    return 'OFF';
  }

  const prisma = prismaClient(deps) as PolicyPrisma & Partial<Pick<PrismaClient, '$queryRaw'>>;
  if (typeof prisma.$queryRaw === 'function' && !('mock' in prisma.$queryRaw)) {
    const rows = await prisma.$queryRaw<
      Array<{
        _fp: number;
        domain_policy: TwoFaPolicyValue | null;
        org_policies: Array<TwoFaPolicyValue | null> | null;
        selected_org_policy: TwoFaPolicyValue | null;
      }>
    >(Prisma.sql`
      SELECT
        1 AS _fp,
        (SELECT cd.two_fa_policy::text FROM client_domains cd WHERE cd.domain = ${params.config.domain} LIMIT 1) AS domain_policy,
        CASE WHEN ${Boolean(params.userId)} THEN (
          SELECT array_agg(o.two_fa_policy::text)
          FROM organisations o
          JOIN org_members om ON om.org_id = o.id
          WHERE o.domain = ${params.config.domain}
            AND om.user_id = ${params.userId ?? null}
            AND om.status = 'ACTIVE'
            AND o.two_fa_policy IS NOT NULL
        ) ELSE NULL END AS org_policies,
        CASE WHEN ${Boolean(params.orgId)} THEN (
          SELECT o2.two_fa_policy::text FROM organisations o2 WHERE o2.id = ${params.orgId ?? null} LIMIT 1
        ) ELSE NULL END AS selected_org_policy
    `);
    const r = rows?.[0];
    if (r && r._fp === 1) {
      let effective: TwoFaPolicyValue = r.domain_policy ?? 'OPTIONAL';
      for (const p of r.org_policies ?? []) {
        effective = strongestTwoFaPolicy(effective, p ?? 'OFF');
      }
      if (r.selected_org_policy) {
        effective = strongestTwoFaPolicy(effective, r.selected_org_policy);
      }
      return effective;
    }
  }

  const [domainPolicy, orgPolicies, selectedOrgPolicy] = await Promise.all([
    prisma.clientDomain.findUnique({
      where: { domain: params.config.domain },
      select: { twoFaPolicy: true },
    }),
    params.userId
      ? prisma.organisation.findMany({
          where: {
            domain: params.config.domain,
            // Lifecycle tombstones must not keep enforcing an organisation's
            // policy after the user has left it.
            members: { some: { userId: params.userId, status: 'ACTIVE' as const } },
          },
          select: { twoFaPolicy: true },
        })
      : Promise.resolve([]),
    params.orgId
      ? prisma.organisation.findUnique({
          where: { id: params.orgId },
          select: { twoFaPolicy: true },
        })
      : Promise.resolve(null),
  ]);

  let effective: TwoFaPolicyValue = domainPolicy?.twoFaPolicy ?? 'OPTIONAL';
  for (const org of orgPolicies) {
    effective = strongestTwoFaPolicy(effective, org.twoFaPolicy ?? 'OFF');
  }
  if (selectedOrgPolicy) {
    effective = strongestTwoFaPolicy(effective, selectedOrgPolicy.twoFaPolicy ?? 'OFF');
  }

  return effective;
}
