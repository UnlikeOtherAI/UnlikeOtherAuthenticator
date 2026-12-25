import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getAdminPrisma } from '../../db/prisma.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { requireDomainHashAuth } from '../../middleware/domain-hash-auth.js';
import { resolveOrgUserClaims } from '../../middleware/org-role-guard.js';
import { isActiveUser } from '../../services/entity-lifecycle.service.js';
import { createManagementContinuation } from '../../services/org-sso-management.service.js';
import { enterpriseReadiness } from '../../services/org-sso-policy.service.js';
import { assuranceValidationAnswer, resolveOriginalAssurance } from '../../services/confidential-assurance-validation.service.js';
import { normalizeDomain } from '../../utils/domain.js';
import { AppError } from '../../utils/errors.js';
import { backendConfigIngressRateLimiter } from '../auth/rate-limit-keys.js';

export function registerOrgEnterpriseRoutes(app: FastifyInstance): void {
  const preHandler = [
    backendConfigIngressRateLimiter,
    requireDomainHashAuth,
    configVerifier,
    requireDomainHashAuth,
  ];
  const path = '/org/organisations/:orgId/sso';
  app.get(`${path}/status`, { preHandler }, async (request, reply) => {
    const { orgId } = z.object({ orgId: z.string().min(1) }).parse(request.params);
    const claims = await resolveOrgUserClaims(request);
    const domain = request.config?.domain;
    if (!domain || normalizeDomain(claims.domain) !== normalizeDomain(domain) || !claims.org || claims.org.org_id !== orgId || !['owner', 'admin'].includes(claims.org.org_role)) {
      throw new AppError('FORBIDDEN', 403, 'INSUFFICIENT_ORG_ROLE');
    }
    const db = getAdminPrisma();
    const [org, member, user, policy, connections, readiness] = await Promise.all([
      db.organisation.findUnique({ where: { id: orgId }, select: { ownerId: true, lifecycleStatus: true } }),
      db.orgMember.findUnique({ where: { orgId_userId: { orgId, userId: claims.userId } }, select: { status: true, role: true } }),
      db.user.findUnique({ where: { id: claims.userId }, select: { lifecycleStatus: true, accountExpiresAt: true } }),
      db.orgSsoPolicy.findUnique({ where: { clientDomain_orgId: { clientDomain: domain, orgId } } }),
      db.orgSsoConnection.findMany({ where: { clientDomain: domain, orgId },
        select: { id: true, displayName: true, protocol: true, status: true }, orderBy: { createdAt: 'asc' } }),
      enterpriseReadiness(domain, db, orgId),
    ]);
    if (!org || org.lifecycleStatus !== 'ACTIVE' || !isActiveUser(user) || !member || member.status !== 'ACTIVE' ||
      (org.ownerId !== claims.userId && !['owner', 'admin'].includes(member.role))) {
      throw new AppError('FORBIDDEN', 403, 'INSUFFICIENT_ORG_ROLE');
    }
    return reply.header('Cache-Control', 'private, no-store').send({ ok: true, version: 1,
      client_domain: domain, org_id: orgId, enforcement: policy?.enforcement ?? 'off',
      connections: connections.map((c) => ({ id: c.id, display_name: c.displayName, protocol: c.protocol, status: c.status })),
      capabilities: { manage_sso: org.ownerId === claims.userId }, readiness });
  });
  app.post(`${path}/management-continuation`, { preHandler }, async (request, reply) => {
    z.object({}).strict().parse(request.body);
    const { orgId } = z.object({ orgId: z.string().min(1) }).parse(request.params);
    const claims = await resolveOrgUserClaims(request);
    const domain = request.config?.domain;
    if (!domain || !request.configUrl || normalizeDomain(claims.domain) !== normalizeDomain(domain) || claims.org?.org_id !== orgId) {
      throw new AppError('FORBIDDEN', 403, 'INDEPENDENT_REAUTH_REQUIRED');
    }
    return reply.header('Cache-Control', 'no-store').send(await createManagementContinuation({
      userId: claims.userId, credentialEpoch: claims.tokenVersion, clientDomain: domain, orgId,
      configUrl: request.configUrl,
    }));
  });
  app.post('/org/assurance/validate', { preHandler }, async (request, reply) => {
    const body = z.object({ assurance_ref: z.string().min(32).max(256), org_id: z.string().min(1).optional(),
      team_id: z.string().min(1).optional() }).strict().refine(value => !value.team_id || Boolean(value.org_id)).parse(request.body);
    const proof = await resolveOriginalAssurance(request, body);
    return reply.header('Cache-Control', 'no-store').send({ ok: true, ...assuranceValidationAnswer(proof) });
  });
}
