import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { configVerifier } from '../../middleware/config-verifier.js';
import { requireDomainHashAuthForDomainQuery } from '../../middleware/domain-hash-auth.js';
import { requireOrgFeaturesEnabled } from '../../middleware/org-features.js';
import { resolveOrgUserClaims } from '../../middleware/org-role-guard.js';
import { createRateLimiter } from '../../middleware/rate-limiter.js';
import { runWithRequestAdminTransaction, setTenantContextFromRequest } from '../../plugins/tenant-context.plugin.js';
import {
  createStripeKycSession,
  getOrgMembersKycStatus,
  getSelfKycStatus,
  refreshStripeKycSession,
} from '../../services/kyc-verification.service.js';
import { assertTenantEffectAuthority } from '../../services/tenant-effect-authority.service.js';
import { GUEST_ROLE } from '../../services/role-grants.js';
import { AppError } from '../../utils/errors.js';
import { assertVerifiedDomainMatchesQuery, normalizeDomain } from './domain-context.js';

const BaseQuerySchema = z
  .object({
    domain: z.string().trim().min(1),
    config_url: z.string().trim().min(1),
  })
  .strict();

const StatusQuerySchema = BaseQuerySchema.extend({
  org_id: z.string().trim().min(1).optional(),
  user_ids: z.string().trim().max(8192).optional(),
}).strict();

const CreateSessionBodySchema = z
  .object({
    return_url: z.string().trim().url().max(2048),
  })
  .strict();

const kycWriteRateLimit = createRateLimiter({
  keyBuilder: (request: FastifyRequest) =>
    `org-kyc-write:${request.accessTokenClaims?.userId ?? request.ip ?? 'unknown'}`,
  limit: 30,
  windowMs: 5 * 60 * 1000,
});

async function resolveVerifiedOrgSubjectHook(request: FastifyRequest): Promise<void> {
  const rawQuery = request.query as Record<string, unknown>;
  const { domain } = BaseQuerySchema.parse({
    domain: rawQuery.domain,
    config_url: rawQuery.config_url,
  });
  const normalizedDomain = normalizeDomain(domain);
  assertVerifiedDomainMatchesQuery(request, normalizedDomain);
  const claims = await resolveOrgUserClaims(request);
  if (normalizeDomain(claims.domain) !== normalizedDomain) {
    throw new AppError('FORBIDDEN', 403, 'ACCESS_TOKEN_DOMAIN_MISMATCH');
  }
  const requestedOrgId =
    typeof rawQuery.org_id === 'string' && rawQuery.org_id.trim() ? rawQuery.org_id.trim() : null;
  if (requestedOrgId) {
    if (!claims.org || claims.org.org_id !== requestedOrgId || claims.org.org_role === GUEST_ROLE) {
      throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
    }
  } else if (claims.org?.org_role === GUEST_ROLE) {
    throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
  }
  request.accessTokenClaims = claims;
  setTenantContextFromRequest(request, {
    orgId: requestedOrgId ?? claims.org?.org_id ?? null,
    userId: claims.userId,
  });
}

function requireVerifiedKycSubject(request: FastifyRequest): { userId: string; domain: string } {
  const userId = request.accessTokenClaims?.userId;
  const domain = request.config?.domain ? normalizeDomain(request.config.domain) : null;
  if (!userId || !domain) throw new AppError('UNAUTHORIZED', 401, 'MISSING_ACCESS_TOKEN');
  return { userId, domain };
}

export function registerOrgKycRoutes(app: FastifyInstance): void {
  const preHandler = [
    requireDomainHashAuthForDomainQuery,
    configVerifier,
    requireOrgFeaturesEnabled,
    resolveVerifiedOrgSubjectHook,
  ];

  app.get('/org/kyc/status', { preHandler }, async (request, reply) => {
    const query = StatusQuerySchema.parse(request.query);
    const { userId } = requireVerifiedKycSubject(request);
    const userIds = query.user_ids
      ? query.user_ids
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];

    const payload = await runWithRequestAdminTransaction(request, async (prisma) => {
      if (request.tenantContext) {
        await assertTenantEffectAuthority(request, request.tenantContext, prisma, prisma, {
          userEpochLock: 'shared',
        });
      }
      const self = await getSelfKycStatus(userId, { prisma });
      const members =
        query.org_id && userIds.length > 0
          ? await getOrgMembersKycStatus(
              { orgId: query.org_id, callerUserId: userId, userIds },
              { prisma },
            )
          : {};
      return { self, members };
    });

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Pragma', 'no-cache');
    return payload;
  });

  app.post('/org/kyc/sessions', { preHandler: [...preHandler, kycWriteRateLimit] }, async (request, reply) => {
    const { userId, domain } = requireVerifiedKycSubject(request);
    const body = CreateSessionBodySchema.parse(request.body);

    const session = await runWithRequestAdminTransaction(request, async (prisma) => {
      if (request.tenantContext) {
        await assertTenantEffectAuthority(request, request.tenantContext, prisma, prisma, {
          userEpochLock: 'shared',
        });
      }
      return createStripeKycSession({ userId, domain, returnUrl: body.return_url }, { prisma });
    });

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Pragma', 'no-cache');
    return reply.status(201).send(session);
  });

  app.post('/org/kyc/refresh', { preHandler: [...preHandler, kycWriteRateLimit] }, async (request, reply) => {
    const { userId } = requireVerifiedKycSubject(request);

    const self = await runWithRequestAdminTransaction(request, async (prisma) => {
      if (request.tenantContext) {
        await assertTenantEffectAuthority(request, request.tenantContext, prisma, prisma, {
          userEpochLock: 'shared',
        });
      }
      return refreshStripeKycSession({ userId }, { prisma });
    });

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Pragma', 'no-cache');
    return { self };
  });
}
