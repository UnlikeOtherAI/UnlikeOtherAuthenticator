import type { FastifyReply, FastifyRequest } from 'fastify';

import { getAdminAuthDomain, getEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { verifyAccessToken, type AccessTokenClaims } from '../services/access-token.service.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';

function parseBearerToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return null;

  const token = trimmed.slice('bearer '.length).trim();
  return token || null;
}

declare module 'fastify' {
  interface FastifyRequest {
    adminAccessTokenClaims?: AccessTokenClaims;
    adminPendingIntegrationCount?: number;
  }
}

export async function requireAdminSuperuser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  void reply;

  const token = parseBearerToken(request.headers.authorization);
  if (!token) {
    throw new AppError('UNAUTHORIZED', 401, 'MISSING_ACCESS_TOKEN');
  }

  const env = getEnv();
  if (!env.ADMIN_ACCESS_TOKEN_SECRET) {
    throw new AppError('INTERNAL', 500, 'ADMIN_ACCESS_TOKEN_SECRET_REQUIRED');
  }

  const adminDomain = normalizeDomain(getAdminAuthDomain(env));
  const includePendingIntegrationCount = request.routeOptions?.url === '/internal/admin/session';
  let fastAdminLookup: { adminDomainRole: string | null; pendingIntegrationRequestsCount?: number } | undefined;

  // Token-version revocation lookup runs against the RLS-bypassing admin client:
  // admin tokens are user-wide and this middleware already has no tenant context.
  // When DATABASE_URL is unset the service runs DB-less (dev/boot), so — exactly
  // like the SUPERUSER role check below — revocation cannot be enforced and the
  // lookup is skipped.
  const claims = await verifyAccessToken(token, {
    sharedSecret: env.ADMIN_ACCESS_TOKEN_SECRET,
    allowRs256: false,
    prisma: env.DATABASE_URL ? getAdminPrisma() : undefined,
    requireAdminDomain: env.DATABASE_URL ? adminDomain : undefined,
    includePendingIntegrationCount: env.DATABASE_URL ? includePendingIntegrationCount : undefined,
    onFastAdminLookup: (result) => {
      fastAdminLookup = result;
    },
  });
  if (claims.role !== 'superuser') {
    throw new AppError('FORBIDDEN', 403, 'NOT_SUPERUSER');
  }

  if (normalizeDomain(claims.domain) !== adminDomain) {
    throw new AppError('FORBIDDEN', 403, 'ADMIN_DOMAIN_MISMATCH');
  }

  if (env.DATABASE_URL) {
    if (fastAdminLookup) {
      if (fastAdminLookup.adminDomainRole !== 'SUPERUSER') {
        throw new AppError('FORBIDDEN', 403, 'ADMIN_ROLE_NOT_GRANTED');
      }
      if (fastAdminLookup.pendingIntegrationRequestsCount !== undefined) {
        request.adminPendingIntegrationCount = fastAdminLookup.pendingIntegrationRequestsCount;
      }
    } else {
      const adminRole = await getAdminPrisma().domainRole.findUnique({
        where: { domain_userId: { domain: adminDomain, userId: claims.userId } },
        select: { role: true },
      });
      if (adminRole?.role !== 'SUPERUSER') {
        throw new AppError('FORBIDDEN', 403, 'ADMIN_ROLE_NOT_GRANTED');
      }
    }
  }

  request.adminAccessTokenClaims = claims;
}
