import { createHash, createPublicKey, type KeyObject } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';
import type { KeyLike } from 'jose';
import { z } from 'zod';

import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { writeAuditLog, type AuditLogPrisma } from './audit-log.service.js';

type ClientJwkPrisma = Pick<
  PrismaClient,
  'clientDomain' | 'clientDomainJwk' | 'adminAuditLog' | '$transaction'
>;

const privateJwkMembers = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth'] as const;

export const PublicRsaJwkSchema = z
  .object({
    kty: z.literal('RSA'),
    kid: z.string().trim().min(1).max(256),
    n: z.string().trim().min(1),
    e: z.string().trim().min(1),
    alg: z.literal('RS256').optional(),
    use: z.literal('sig').optional(),
  })
  .passthrough()
  .superRefine((key, ctx) => {
    for (const member of privateJwkMembers) {
      if (member in key) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `private JWK member ${member} is not allowed`,
          path: [member],
        });
      }
    }
  });

export type PublicRsaJwk = z.infer<typeof PublicRsaJwkSchema>;

export const PublicRsaJwksSchema = z
  .object({
    keys: z.array(PublicRsaJwkSchema).min(1),
  })
  .passthrough();

export type PublicRsaJwks = z.infer<typeof PublicRsaJwksSchema>;

function prismaClient(deps?: { prisma?: ClientJwkPrisma }): ClientJwkPrisma {
  return deps?.prisma ?? (getAdminPrisma() as unknown as ClientJwkPrisma);
}

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export function computeJwkFingerprint(jwk: PublicRsaJwk): string {
  const canonical = JSON.stringify({ e: jwk.e, kid: jwk.kid, kty: jwk.kty, n: jwk.n });
  return base64url(createHash('sha256').update(canonical, 'utf8').digest());
}

export function parsePublicRsaJwk(input: unknown): PublicRsaJwk {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
  }
  const obj = input as Record<string, unknown>;
  if (
    obj.kty !== 'RSA' ||
    typeof obj.kid !== 'string' ||
    typeof obj.n !== 'string' ||
    typeof obj.e !== 'string' ||
    (obj.alg !== undefined && obj.alg !== 'RS256') ||
    (obj.use !== undefined && obj.use !== 'sig')
  ) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
  }
  const kid = obj.kid.trim();
  const n = obj.n.trim();
  const e = obj.e.trim();
  if (!kid || kid.length > 256 || !n || !e) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
  }
  for (const member of privateJwkMembers) {
    if (member in obj) {
      throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
    }
  }
  return { ...obj, kty: 'RSA', kid, n, e } as PublicRsaJwk;
}

export function parsePublicRsaJwks(input: unknown): PublicRsaJwks {
  const result = PublicRsaJwksSchema.safeParse(input);
  if (!result.success) throw new AppError('BAD_REQUEST', 400, 'INVALID_JWKS');
  const keys: PublicRsaJwk[] = result.data.keys.map((entry) => {
    const parsed = PublicRsaJwkSchema.safeParse(entry);
    if (!parsed.success) throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
    return parsed.data;
  });
  return { ...result.data, keys };
}

export function findJwkByKid(
  jwks: PublicRsaJwks,
  kid: string,
): PublicRsaJwk | null {
  const match = jwks.keys.find((key) => key.kid === kid);
  return match ?? null;
}

type ClientDomainJwkRow = {
  id: string;
  domainId: string;
  kid: string;
  jwk: Prisma.JsonValue;
  fingerprint: string;
  active: boolean;
  createdAt: Date;
  deactivatedAt: Date | null;
  createdByEmail: string | null;
};

type ClientDomainJwkWithDomain = ClientDomainJwkRow & {
  domain: { domain: string; allowedRedirectUrls?: string[] };
};

const DB_JWK_CACHE_TTL_MS = 15_000;
const DB_JWK_CACHE_MAX = 256;
const dbJwkCache = new Map<string, { expiresAt: number; row: ClientDomainJwkWithDomain | null }>();

export function invalidateClientJwkCache(domain?: string): void {
  if (!domain) {
    dbJwkCache.clear();
    return;
  }
  const normalized = normalizeDomain(domain);
  for (const [kid, entry] of dbJwkCache.entries()) {
    if (!entry.row || normalizeDomain(entry.row.domain.domain) === normalized) {
      dbJwkCache.delete(kid);
    }
  }
}

export async function listActiveJwks(
  deps?: { prisma?: ClientJwkPrisma },
): Promise<ClientDomainJwkRow[]> {
  return prismaClient(deps).clientDomainJwk.findMany({
    where: { active: true },
    orderBy: { createdAt: 'asc' },
  });
}

export async function listJwksForDomain(
  domain: string,
  deps?: { prisma?: ClientJwkPrisma },
): Promise<ClientDomainJwkRow[]> {
  const normalized = normalizeDomain(domain);
  const row = await prismaClient(deps).clientDomain.findUnique({
    where: { domain: normalized },
    select: { id: true },
  });
  if (!row) return [];
  return prismaClient(deps).clientDomainJwk.findMany({
    where: { domainId: row.id },
    orderBy: { createdAt: 'desc' },
  });
}

export async function findJwkByKidDb(
  kid: string,
  deps?: { prisma?: ClientJwkPrisma },
): Promise<ClientDomainJwkWithDomain | null> {
  if (!kid) return null;
  const useCache = !deps?.prisma && process.env.NODE_ENV !== 'test';
  const now = useCache ? Date.now() : 0;
  if (useCache) {
    const cached = dbJwkCache.get(kid);
    if (cached && cached.expiresAt > now) {
      return cached.row;
    }
    if (cached) dbJwkCache.delete(kid);
  }
  const row = await prismaClient(deps).clientDomainJwk.findUnique({
    where: { kid },
    include: { domain: { select: { domain: true, allowedRedirectUrls: true } } },
  });
  const activeRow = row && row.active ? row : null;
  if (useCache) {
    if (dbJwkCache.size >= DB_JWK_CACHE_MAX) {
      const oldest = dbJwkCache.keys().next().value;
      if (oldest !== undefined) dbJwkCache.delete(oldest);
    }
    dbJwkCache.set(kid, { expiresAt: now + DB_JWK_CACHE_TTL_MS, row: activeRow });
  }
  return activeRow;
}

export async function addJwkForDomain(
  params: { domain: string; jwk: unknown; actorEmail: string },
  deps?: { prisma?: ClientJwkPrisma },
): Promise<ClientDomainJwkRow> {
  const normalized = normalizeDomain(params.domain);
  const jwk = parsePublicRsaJwk(params.jwk);
  const fingerprint = computeJwkFingerprint(jwk);

  const prisma = prismaClient(deps);
  return runInTransaction(prisma as unknown as PrismaClient, async (tx) => {
    const domainRow = await tx.clientDomain.findUnique({
      where: { domain: normalized },
      select: { id: true },
    });
    if (!domainRow) throw new AppError('NOT_FOUND', 404, 'DOMAIN_NOT_FOUND');

    const existing = await tx.clientDomainJwk.findUnique({
      where: { kid: jwk.kid },
      select: { id: true, domainId: true },
    });
    if (existing && existing.domainId !== domainRow.id) {
      throw new AppError('BAD_REQUEST', 400, 'JWK_KID_CONFLICT');
    }

    const row = existing
      ? await tx.clientDomainJwk.update({
          where: { id: existing.id },
          data: {
            jwk: jwk as unknown as Prisma.InputJsonValue,
            fingerprint,
            active: true,
            deactivatedAt: null,
            createdByEmail: params.actorEmail,
          },
        })
      : await tx.clientDomainJwk.create({
          data: {
            domainId: domainRow.id,
            kid: jwk.kid,
            jwk: jwk as unknown as Prisma.InputJsonValue,
            fingerprint,
            active: true,
            createdByEmail: params.actorEmail,
          },
        });

    await writeAuditLog(
      {
        actorEmail: params.actorEmail,
        action: 'jwk.added',
        targetDomain: normalized,
        metadata: { kid: row.kid, fingerprint: row.fingerprint },
      },
      { prisma: tx as unknown as AuditLogPrisma },
    );

    return row;
  }).then((row) => {
    invalidateClientJwkCache(normalized);
    return row;
  });
}

export async function deactivateJwk(
  params: { domain: string; kid: string; actorEmail: string },
  deps?: { prisma?: ClientJwkPrisma },
): Promise<ClientDomainJwkRow> {
  const normalized = normalizeDomain(params.domain);
  const prisma = prismaClient(deps);
  return runInTransaction(prisma as unknown as PrismaClient, async (tx) => {
    const domainRow = await tx.clientDomain.findUnique({
      where: { domain: normalized },
      select: { id: true },
    });
    if (!domainRow) throw new AppError('NOT_FOUND', 404, 'DOMAIN_NOT_FOUND');

    const jwk = await tx.clientDomainJwk.findUnique({
      where: { kid: params.kid },
    });
    if (!jwk || jwk.domainId !== domainRow.id) {
      throw new AppError('NOT_FOUND', 404, 'JWK_NOT_FOUND');
    }
    if (!jwk.active) return jwk;

    const row = await tx.clientDomainJwk.update({
      where: { id: jwk.id },
      data: { active: false, deactivatedAt: new Date() },
    });

    await writeAuditLog(
      {
        actorEmail: params.actorEmail,
        action: 'jwk.deactivated',
        targetDomain: normalized,
        metadata: { kid: row.kid, fingerprint: row.fingerprint },
      },
      { prisma: tx as unknown as AuditLogPrisma },
    );

    return row;
  }).then((row) => {
    invalidateClientJwkCache(normalized);
    return row;
  });
}

const MIN_RSA_MODULUS_BITS = 2048;
const MAX_RSA_MODULUS_BITS = 8192;
const IMPORTED_JWK_CACHE_MAX = 256;

// Public RSA KeyObject construction is pure and deterministic over (kid, n, e).
// Caching avoids repeating OpenSSL JWK decoding + ASN.1 key construction on every request.
const importedJwkCache = new Map<string, KeyObject>();

function buildAndValidateRsaPublicKey(jwk: PublicRsaJwk): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({
      key: { kty: 'RSA', n: jwk.n, e: jwk.e },
      format: 'jwk',
    });
  } catch {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
  }
  const modulusLength = key.asymmetricKeyDetails?.modulusLength;
  if (
    typeof modulusLength !== 'number' ||
    modulusLength < MIN_RSA_MODULUS_BITS ||
    modulusLength > MAX_RSA_MODULUS_BITS
  ) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
  }
  return key;
}

export async function importClientJwkKey(jwk: PublicRsaJwk): Promise<KeyLike> {
  if (
    (jwk.alg !== undefined && jwk.alg !== 'RS256') ||
    (jwk.use !== undefined && jwk.use !== 'sig')
  ) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_JWK');
  }
  const cacheKey = `${jwk.kid}\0${jwk.n}\0${jwk.e}`;
  const cached = importedJwkCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const key = buildAndValidateRsaPublicKey(jwk);
  if (importedJwkCache.size >= IMPORTED_JWK_CACHE_MAX) {
    const oldest = importedJwkCache.keys().next().value;
    if (oldest !== undefined) importedJwkCache.delete(oldest);
  }
  importedJwkCache.set(cacheKey, key);
  return key;
}

export function jwkToPublic(jwk: Prisma.JsonValue): PublicRsaJwk {
  return parsePublicRsaJwk(jwk);
}
