import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { configVerifier } from '../../middleware/config-verifier.js';
import { requireDomainHashAuthForDomainQuery } from '../../middleware/domain-hash-auth.js';
import { requireOrgFeaturesEnabled } from '../../middleware/org-features.js';
import { resolveOrgUserClaims } from '../../middleware/org-role-guard.js';
import { createRateLimiter } from '../../middleware/rate-limiter.js';
import { runWithRequestAdminTransaction, setTenantContextFromRequest } from '../../plugins/tenant-context.plugin.js';
import {
  askOrgContractSigner,
  getOrgContractStatus,
  signOrgContract,
} from '../../services/org-contract.service.js';
import { assertTenantEffectAuthority } from '../../services/tenant-effect-authority.service.js';
import { GUEST_ROLE } from '../../services/role-grants.js';
import { AppError } from '../../utils/errors.js';
import { assertVerifiedDomainMatchesQuery, normalizeDomain } from './domain-context.js';

const QuerySchema = z
  .object({
    domain: z.string().trim().min(1),
    config_url: z.string().trim().min(1),
  })
  .strict();

const ParamsSchema = z.object({
  orgId: z.string().trim().min(1),
  contractKey: z.string().trim().min(1).max(80),
});

const SignBodySchema = z
  .object({
    signer_role: z.string().trim().min(2).max(120),
    contract_version: z.string().trim().min(1).max(40),
    authority_declared: z.literal(true),
    scope_declared: z.literal(true),
  })
  .strict();

const AskBodySchema = z
  .object({
    target_user_id: z.string().trim().min(1),
  })
  .strict();

const contractWriteRateLimit = createRateLimiter({
  keyBuilder: (request: FastifyRequest) =>
    `org-contract-write:${request.accessTokenClaims?.userId ?? request.ip ?? 'unknown'}`,
  limit: 30,
  windowMs: 5 * 60 * 1000,
});

async function resolveContractCallerHook(request: FastifyRequest): Promise<void> {
  const { orgId } = ParamsSchema.parse(request.params);
  const { domain } = QuerySchema.parse(request.query);
  const normalizedDomain = normalizeDomain(domain);
  assertVerifiedDomainMatchesQuery(request, normalizedDomain);
  const claims = await resolveOrgUserClaims(request);
  if (normalizeDomain(claims.domain) !== normalizedDomain) {
    throw new AppError('FORBIDDEN', 403, 'ACCESS_TOKEN_DOMAIN_MISMATCH');
  }
  if (!claims.org || claims.org.org_id !== orgId || claims.org.org_role === GUEST_ROLE) {
    throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
  }
  request.accessTokenClaims = claims;
  setTenantContextFromRequest(request, { orgId, userId: claims.userId });
}

function requireContractCallerUserId(request: FastifyRequest): string {
  const userId = request.accessTokenClaims?.userId;
  if (!userId) throw new AppError('UNAUTHORIZED', 401, 'MISSING_ACCESS_TOKEN');
  return userId;
}

export function registerOrgContractRoutes(app: FastifyInstance): void {
  const preHandler = [
    requireDomainHashAuthForDomainQuery,
    configVerifier,
    requireOrgFeaturesEnabled,
    resolveContractCallerHook,
  ];

  app.get('/org/organisations/:orgId/contracts/:contractKey', { preHandler }, async (request, reply) => {
    const { orgId, contractKey } = ParamsSchema.parse(request.params);
    const callerUserId = requireContractCallerUserId(request);

    const status = await runWithRequestAdminTransaction(request, async (prisma) => {
      if (request.tenantContext) {
        await assertTenantEffectAuthority(request, request.tenantContext, prisma, prisma, {
          userEpochLock: 'shared',
        });
      }
      return getOrgContractStatus(
        { orgId, contractKey, callerUserId, config: request.config },
        { prisma },
      );
    });

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Pragma', 'no-cache');
    return status;
  });

  app.post(
    '/org/organisations/:orgId/contracts/:contractKey/sign',
    { preHandler: [...preHandler, contractWriteRateLimit] },
    async (request, reply) => {
      const { orgId, contractKey } = ParamsSchema.parse(request.params);
      const callerUserId = requireContractCallerUserId(request);
      const body = SignBodySchema.parse(request.body);

      const status = await runWithRequestAdminTransaction(request, async (prisma) => {
        if (request.tenantContext) {
          await assertTenantEffectAuthority(request, request.tenantContext, prisma, prisma, {
            userEpochLock: 'shared',
          });
        }
        return signOrgContract(
          {
            orgId,
            contractKey,
            callerUserId,
            signerRole: body.signer_role,
            contractVersion: body.contract_version,
            authorityDeclared: body.authority_declared,
            scopeDeclared: body.scope_declared,
            config: request.config,
          },
          { prisma },
        );
      });

      reply.header('Cache-Control', 'private, no-store');
      reply.header('Pragma', 'no-cache');
      return reply.status(201).send(status);
    },
  );

  app.post(
    '/org/organisations/:orgId/contracts/:contractKey/ask',
    { preHandler: [...preHandler, contractWriteRateLimit] },
    async (request, reply) => {
      const { orgId, contractKey } = ParamsSchema.parse(request.params);
      const callerUserId = requireContractCallerUserId(request);
      const body = AskBodySchema.parse(request.body);

      const status = await runWithRequestAdminTransaction(request, async (prisma) => {
        if (request.tenantContext) {
          await assertTenantEffectAuthority(request, request.tenantContext, prisma, prisma, {
            userEpochLock: 'shared',
          });
        }
        return askOrgContractSigner(
          {
            orgId,
            contractKey,
            callerUserId,
            targetUserId: body.target_user_id,
            config: request.config,
          },
          { prisma },
        );
      });

      reply.header('Cache-Control', 'private, no-store');
      reply.header('Pragma', 'no-cache');
      return reply.status(201).send(status);
    },
  );
}
