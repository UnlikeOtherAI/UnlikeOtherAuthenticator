import { clientServiceContainsUrl } from '../utils/client-service.js';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { requireEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import { readConfigJwtFromTrustedSource } from './config-jwt-source.service.js';
import {
  assertConfigDomainMatchesConfigUrl,
  validateConfigFields,
  verifyConfigJwtSignatureWithKeyDomain,
} from './config.service.js';
import { containsSecretValue } from './config-secret-scan.service.js';
import { applyDomainRedirectAllowlist } from './domain-redirect-allowlist.service.js';

const id = z.string().trim().min(1).max(128);
const name = z.string().trim().min(1).max(100);
export const searchSchema = z
  .object({
    kind: z.enum(['organisation', 'team', 'service', 'owner']),
    term: z.string().trim().max(254),
    orgId: id.optional(),
    domain: z.string().max(253).optional(),
  })
  .strict();
export const draftSchema = z
  .object({
    organisation: z.union([
      z.object({ id }).strict(),
      z.object({ name, domain: z.string().min(1).max(253), ownerId: id }).strict(),
    ]),
    team: z.union([
      z.object({ id }).strict(),
      z.object({ name, description: z.string().trim().max(500).optional() }).strict(),
      z.object({ default: z.literal(true) }).strict(),
    ]),
    people: z
      .array(
        z
          .object({
            email: z.string().trim().toLowerCase().max(254).email(),
            role: z.enum(['member', 'admin']),
            orgRole: z.enum(['member', 'admin']).optional(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict()
  .refine(
    (d) =>
      new Set(d.people.map((p) => p.email)).size === d.people.length &&
      (!('id' in d.team) || ('id' in d.organisation && d.people.length > 0)) &&
      (!('default' in d.team) || !('id' in d.organisation)),
  );
export type Draft = z.infer<typeof draftSchema>;

export async function searchDirectory(input: z.infer<typeof searchSchema>, db = getAdminPrisma()) {
  const match = { contains: input.term, mode: 'insensitive' as const };
  const page = { take: 8, orderBy: [{ name: 'asc' as const }, { id: 'asc' as const }] };
  const active = { lifecycleStatus: 'ACTIVE' as const };
  switch (input.kind) {
    case 'organisation': {
      const where = {
        ...active,
        OR: [{ name: match }, { slug: match }, { domain: match }, { owner: { email: match } }],
      };
      const [total, rows] = await Promise.all([
        db.organisation.count({ where }),
        db.organisation.findMany({
          ...page,
          where,
          select: {
            id: true,
            name: true,
            domain: true,
            slug: true,
            owner: { select: { email: true } },
            _count: { select: { members: true } },
          },
        }),
      ]);
      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          domain: row.domain,
          detail: [
            row.slug,
            row.domain,
            row.owner?.email,
            row._count.members + (row._count.members === 1 ? ' member' : ' members'),
          ]
            .filter(Boolean)
            .join(' · '),
        })),
      };
    }
    case 'team': {
      const orgId = id.parse(input.orgId);
      const where = { ...active, orgId, org: active, OR: [{ name: match }, { slug: match }] };
      const [total, rows] = await Promise.all([
        db.team.count({ where }),
        db.team.findMany({
          ...page,
          where,
          select: {
            id: true,
            name: true,
            slug: true,
            isDefault: true,
            _count: { select: { members: true } },
          },
        }),
      ]);
      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          detail: [
            row.isDefault ? 'Default team' : null,
            row.slug,
            row._count.members + (row._count.members === 1 ? ' member' : ' members'),
          ]
            .filter(Boolean)
            .join(' · '),
        })),
      };
    }
    case 'service': {
      const accepted = await db.clientDomainIntegrationRequest.findMany({
        where: { status: 'ACCEPTED', configUrl: { not: null }, clientDomainId: { not: null } },
        select: { clientDomainId: true },
        distinct: ['clientDomainId'],
      });
      const where = {
        id: { in: accepted.flatMap((a) => (a.clientDomainId ? [a.clientDomainId] : [])) },
        status: 'active',
        OR: [{ domain: match }, { label: match }],
      };
      const [total, rows] = await Promise.all([
        db.clientDomain.count({ where }),
        db.clientDomain.findMany({
          where,
          orderBy: { domain: 'asc' },
          take: 8,
          select: { domain: true, label: true },
        }),
      ]);
      return {
        total,
        items: rows.map((row) => ({ id: row.domain, name: row.domain, detail: row.label })),
      };
    }
    case 'owner': {
      if (!input.domain) throw new AppError('BAD_REQUEST', 400);
      const { config } = await loadService(input.domain, db);
      const domain = config.user_scope === 'global' ? null : config.domain;
      const where = {
        ...active,
        domain,
        email: { not: null },
        userKey: { not: null },
        AND: [
          { OR: [{ name: match }, { email: match }] },
          { OR: [{ accountExpiresAt: null }, { accountExpiresAt: { gt: new Date() } }] },
        ],
      };
      const [total, rows] = await Promise.all([
        db.user.count({ where }),
        db.user.findMany({
          ...page,
          where,
          select: { id: true, email: true, name: true },
        }),
      ]);
      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          name: row.email,
          detail: row.name ?? 'Existing account',
        })),
      };
    }
  }
}

export async function registeredService(domain: string, db: PrismaClient) {
  const service = await db.clientDomain.findUnique({
    where: { domain, status: 'active' },
    select: { id: true },
  });
  if (!service) throw new AppError('BAD_REQUEST', 400, 'SERVICE_UNAVAILABLE');
  const accepted = await db.clientDomainIntegrationRequest.findFirst({
    where: { domain, status: 'ACCEPTED', clientDomainId: service.id, configUrl: { not: null } },
    orderBy: { reviewedAt: 'desc' },
    select: { configUrl: true },
  });
  if (!accepted?.configUrl) throw new AppError('BAD_REQUEST', 400, 'SERVICE_UNAVAILABLE');
  const url = new URL(accepted.configUrl);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !clientServiceContainsUrl(domain, accepted.configUrl)
  )
    throw new AppError('BAD_REQUEST', 400, 'SERVICE_UNAVAILABLE');
  return accepted.configUrl;
}

// Never take a config URL, redirect or client credential from the Admin form.
export async function loadService(domain: string, db: PrismaClient) {
  const configUrl = await registeredService(domain, db);
  const jwt = await readConfigJwtFromTrustedSource(configUrl);
  const { payload, keyDomain } = await verifyConfigJwtSignatureWithKeyDomain(
    jwt,
    requireEnv('CONFIG_JWKS_URL').CONFIG_JWKS_URL,
  );
  if (containsSecretValue(payload, requireEnv('SHARED_SECRET').SHARED_SECRET))
    throw new AppError('BAD_REQUEST', 400, 'CONFIG_PAYLOAD_SECRET_REJECTED');
  const parsed = validateConfigFields(payload);
  assertConfigDomainMatchesConfigUrl(parsed.domain, configUrl);
  if (
    parsed.domain !== domain ||
    keyDomain !== domain ||
    !parsed.org_features?.enabled ||
    !parsed.org_features.backend_org_management
  )
    throw new AppError('BAD_REQUEST', 400, 'SERVICE_UNAVAILABLE');
  return { config: await applyDomainRedirectAllowlist(parsed), configUrl };
}
