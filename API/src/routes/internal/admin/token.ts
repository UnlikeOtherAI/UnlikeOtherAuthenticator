import { storeAdminSessionHandle, assertAdminDebugRequest, assertAdminDebugOrigin } from '../../../services/admin-debug-session.service.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { getAdminAuthDomain, getAuthServiceIdentifier, getEnv } from '../../../config/env.js';
import { getAdminPrisma } from '../../../db/prisma.js';
import { configVerifier } from '../../../middleware/config-verifier.js';
import { verifyAccessToken, type AccessTokenClaims } from '../../../services/access-token.service.js';
import { getAdminSession } from '../../../services/internal-admin.service.js';
import { exchangeAuthorizationCodeForTokens } from '../../../services/token.service.js';
import { AppError } from '../../../utils/errors.js';
import { normalizeDomain } from '../../../utils/domain.js';
import { tokenExchangeRateLimiter } from '../../auth/rate-limit-keys.js';

const AdminTokenBodySchema = z
  .object({
    code: z.string().min(1),
    redirect_url: z.string().min(1),
    code_verifier: z.string().min(1).optional(),
  })
  .strict();

const adminTokenResponseSchema = {
  type: 'object',
  required: ['access_token', 'expires_in', 'token_type'],
  additionalProperties: false,
  properties: {
    access_token: { type: 'string' },
    expires_in: { type: 'number' },
    token_type: { type: 'string', const: 'Bearer' },
    admin_user: { type: 'object', additionalProperties: true },
    pending_integration_requests_count: { type: 'number' },
  },
} as const;

function assertAdminConfigDomain(domain: string): void {
  const env = getEnv();
  if (!env.ADMIN_ACCESS_TOKEN_SECRET) {
    throw new AppError('INTERNAL', 500, 'ADMIN_ACCESS_TOKEN_SECRET_REQUIRED');
  }

  const adminDomain = normalizeDomain(getAdminAuthDomain(env));
  if (normalizeDomain(domain) !== adminDomain) {
    throw new AppError('FORBIDDEN', 403, 'ADMIN_DOMAIN_MISMATCH');
  }
}

async function assertAdminAccessTokenIsSuperuser(
  accessToken: string,
): Promise<{ claims: AccessTokenClaims; pendingIntegrationRequestsCount?: number }> {
  const env = getEnv();
  if (!env.ADMIN_ACCESS_TOKEN_SECRET) {
    throw new AppError('INTERNAL', 500, 'ADMIN_ACCESS_TOKEN_SECRET_REQUIRED');
  }

  const adminDomain = normalizeDomain(getAdminAuthDomain(env));
  let fastAdminLookup: { adminDomainRole: string | null; pendingIntegrationRequestsCount?: number } | undefined;

  const claims = await verifyAccessToken(accessToken, {
    sharedSecret: env.ADMIN_ACCESS_TOKEN_SECRET,
    allowRs256: false,
    issuer: getAuthServiceIdentifier(env),
    requireAdminDomain: env.DATABASE_URL ? adminDomain : undefined,
    includePendingIntegrationCount: Boolean(env.DATABASE_URL),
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

  return {
    claims,
    pendingIntegrationRequestsCount: fastAdminLookup?.pendingIntegrationRequestsCount,
  };
}

export function registerInternalAdminTokenRoute(app: FastifyInstance): void {
  app.post(
    '/internal/admin/token',
    {
      preHandler: [tokenExchangeRateLimiter, async (request) => { assertAdminDebugOrigin(request); }, configVerifier],
      schema: { response: { 200: adminTokenResponseSchema } },
    },
    async (request, reply) => {
      const body = AdminTokenBodySchema.parse(request.body);
      if (!request.config || !request.configUrl) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
      }

      assertAdminConfigDomain(request.config.domain);
      assertAdminDebugRequest(request);

      const config = request.config;
      const configUrl = request.configUrl;
      // The code is the pre-tenant capability. Keep validation, ordered
      // membership locks, one-time consumption, and token creation inside the
      // same BYPASSRLS transaction as the public authorization-code exchange.
      const tokenPair = await exchangeAuthorizationCodeForTokens(
        {
          code: body.code,
          config,
          configUrl,
          redirectUrl: body.redirect_url,
          codeVerifier: body.code_verifier,
        },
        { prisma: request.adminDb, adminPrisma: request.adminDb },
      );
      const { claims, pendingIntegrationRequestsCount } = await assertAdminAccessTokenIsSuperuser(
        tokenPair.accessToken,
      );
      const sessionInfo = await getAdminSession(
        claims,
        pendingIntegrationRequestsCount !== undefined
          ? { pendingIntegrationRequestsCount }
          : undefined,
      );

      storeAdminSessionHandle(tokenPair, reply);
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');
      reply.status(200).send({
        access_token: tokenPair.accessToken,
        expires_in: tokenPair.expiresInSeconds,
        token_type: 'Bearer',
        admin_user: sessionInfo.adminUser,
        ...(sessionInfo.pendingIntegrationRequestsCount !== undefined
          ? { pending_integration_requests_count: sessionInfo.pendingIntegrationRequestsCount }
          : {}),
      });
    },
  );
}
