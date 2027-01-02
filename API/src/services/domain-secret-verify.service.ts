import { timingSafeEqual } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';

import { digestDomainClientHash } from '../utils/client-hash.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';

export type DomainSecretVerifyPrisma = Pick<PrismaClient, 'clientDomain' | 'clientDomainSecret'> &
  Partial<Pick<PrismaClient, '$queryRaw'>>;

export type VerifiedDomainAuth = {
  clientId: string;
  clientDomainId: string;
  domain: string;
  hashPrefix: string;
};

const DOMAIN_SECRET_CACHE_TTL_MS = 15_000;
const DOMAIN_SECRET_CACHE_MAX = 512;
const domainAuthCache = new Map<string, { value: VerifiedDomainAuth; expiresAt: number }>();

function canUseDomainSecretCache(prisma: DomainSecretVerifyPrisma): boolean {
  return (
    process.env.NODE_ENV !== 'test' &&
    typeof prisma.$queryRaw === 'function' &&
    !('mock' in prisma.$queryRaw)
  );
}

export function invalidateDomainSecretCache(domain?: string): void {
  if (!domain) {
    domainAuthCache.clear();
    return;
  }
  const normalized = normalizeDomain(domain);
  for (const [key, entry] of domainAuthCache) {
    if (entry.value.domain === normalized) domainAuthCache.delete(key);
  }
}

function getCachedDomainAuth(key: string): VerifiedDomainAuth | null {
  const entry = domainAuthCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    domainAuthCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedDomainAuth(key: string, value: VerifiedDomainAuth): void {
  if (domainAuthCache.size >= DOMAIN_SECRET_CACHE_MAX) {
    const oldest = domainAuthCache.keys().next().value;
    if (oldest !== undefined) domainAuthCache.delete(oldest);
  }
  domainAuthCache.set(key, { value, expiresAt: Date.now() + DOMAIN_SECRET_CACHE_TTL_MS });
}

export function assertDomainClientHash(value: string): string {
  const token = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new AppError('UNAUTHORIZED', 401);
  return token;
}

export function secureEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const aBytes = Buffer.from(a, 'hex');
  const bBytes = Buffer.from(b, 'hex');
  return aBytes.length === bBytes.length && timingSafeEqual(aBytes, bBytes);
}

export async function findActiveDomainAuthTokenFast(
  token: string,
  prisma: DomainSecretVerifyPrisma,
): Promise<VerifiedDomainAuth | null> {
  const clientHash = assertDomainClientHash(token);
  const digest = digestDomainClientHash(clientHash);
  const useCache = canUseDomainSecretCache(prisma);
  const cacheKey = `any:${digest}`;
  if (useCache) {
    const cached = getCachedDomainAuth(cacheKey);
    if (cached) return cached;
  }
  if (typeof prisma.$queryRaw === 'function') {
    const rows = await prisma.$queryRaw<
      Array<{
        _fp: number;
        domain_id: string | null;
        domain: string | null;
        secret_digest: string | null;
        hash_prefix: string | null;
      }>
    >(Prisma.sql`
      SELECT 1 AS _fp, cd.id AS domain_id, cd.domain AS domain,
             cds.secret_digest AS secret_digest, cds.hash_prefix AS hash_prefix
      FROM (SELECT 1) _one
      LEFT JOIN client_domain_secrets cds ON cds.secret_digest = ${digest} AND cds.active = true
      LEFT JOIN client_domains cd ON cd.id = cds.domain_id AND cd.status = 'active'
    `);
    if (rows?.[0]?._fp === 1) {
      const matched = rows.find(
        (r) => r.domain_id && r.domain && r.secret_digest && r.hash_prefix && secureEqualHex(digest, r.secret_digest),
      );
      if (!matched?.domain_id || !matched.domain || !matched.hash_prefix) return null;
      const verified: VerifiedDomainAuth = {
        clientId: clientHash,
        clientDomainId: matched.domain_id,
        domain: normalizeDomain(matched.domain),
        hashPrefix: matched.hash_prefix,
      };
      if (useCache) setCachedDomainAuth(cacheKey, verified);
      return verified;
    }
  }
  const match = await prisma.clientDomainSecret.findFirst({
    where: {
      secretDigest: digest,
      active: true,
      domain: { status: 'active' },
    },
    select: {
      secretDigest: true,
      hashPrefix: true,
      domain: { select: { id: true, domain: true } },
    },
  });
  if (!match || !secureEqualHex(digest, match.secretDigest)) return null;
  return {
    clientId: clientHash,
    clientDomainId: match.domain.id,
    domain: normalizeDomain(match.domain.domain),
    hashPrefix: match.hashPrefix,
  };
}

export async function verifyDomainAuthTokenFast(
  params: { domain: string; token: string },
  prisma: DomainSecretVerifyPrisma,
): Promise<VerifiedDomainAuth> {
  const domain = normalizeDomain(params.domain);
  const clientHash = assertDomainClientHash(params.token);
  const digest = digestDomainClientHash(clientHash);
  const useCache = canUseDomainSecretCache(prisma);
  const cacheKey = `${domain}:${digest}`;
  if (useCache) {
    const cached = getCachedDomainAuth(cacheKey);
    if (cached) return cached;
  }

  if (typeof prisma.$queryRaw === 'function') {
    const rows = await prisma.$queryRaw<
      Array<{
        _fp: number;
        domain_id: string | null;
        domain_status: string | null;
        secret_digest: string | null;
        hash_prefix: string | null;
      }>
    >(Prisma.sql`
      SELECT 1 AS _fp, cd.id AS domain_id, cd.status AS domain_status,
             cds.secret_digest AS secret_digest, cds.hash_prefix AS hash_prefix
      FROM (SELECT 1) _one
      LEFT JOIN client_domains cd ON cd.domain = ${domain}
      LEFT JOIN client_domain_secrets cds ON cds.domain_id = cd.id AND cds.active = true
    `);
    if (rows?.[0]?._fp === 1) {
      const first = rows[0];
      if (!first.domain_id || first.domain_status === 'disabled') {
        throw new AppError('UNAUTHORIZED', 401);
      }
      const matched = rows.find(
        (r) => r.secret_digest && r.hash_prefix && secureEqualHex(digest, r.secret_digest),
      );
      if (!matched?.hash_prefix) throw new AppError('UNAUTHORIZED', 401);
      const verified: VerifiedDomainAuth = {
        clientId: clientHash,
        clientDomainId: first.domain_id,
        domain,
        hashPrefix: matched.hash_prefix,
      };
      if (useCache) setCachedDomainAuth(cacheKey, verified);
      return verified;
    }
  }

  const row = await prisma.clientDomain.findUnique({
    where: { domain },
    select: {
      id: true,
      status: true,
      secrets: { where: { active: true }, select: { secretDigest: true, hashPrefix: true } },
    },
  });

  if (!row || row.status === 'disabled' || row.secrets.length === 0) {
    throw new AppError('UNAUTHORIZED', 401);
  }

  const matched = row.secrets.find((secret) => secureEqualHex(digest, secret.secretDigest));
  if (!matched) throw new AppError('UNAUTHORIZED', 401);

  return {
    clientId: clientHash,
    clientDomainId: row.id,
    domain,
    hashPrefix: matched.hashPrefix,
  };
}
