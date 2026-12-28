import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getPublicBaseUrl } from '../../config/env.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import requireDomainHashAuthForDomainQuery from '../../middleware/domain-hash-auth.js';
import { requireOrgFeatures } from '../../middleware/org-features.js';
import { resolveOrgAction } from '../../middleware/org-role-guard.js';
import { manageOrgFactor, type FactorOperation } from '../../services/org-twofactor.service.js';
import { AppError } from '../../utils/errors.js';
import { getOrgIdFromParams, getUserIdFromParams, parseDomainContextHook, requireVerifiedConfig } from './organisation-route.shared.js';

const options = { preValidation: [
  requireDomainHashAuthForDomainQuery(), configVerifier, parseDomainContextHook, requireOrgFeatures,
] };

async function handle(request: FastifyRequest, op: FactorOperation) {
  const config = requireVerifiedConfig(request);
  if (!config['2fa_enabled']) throw new AppError('FORBIDDEN', 403);
  const orgId = getOrgIdFromParams(request.params);
  const path = '/org/organisations/' + encodeURIComponent(orgId) + '/two-factor';
  const action = op.kind === 'reset' ? '/reset/' + encodeURIComponent(op.userId)
    : op.kind === 'read' ? '/read' : op.required ? '/required' : '/optional';
  const actor = await resolveOrgAction(request, new URL(path + action, getPublicBaseUrl()).href);
  return manageOrgFactor(request.adminDb, {
    domain: config.domain, orgId, actorUserId: actor.userId, tokenVersion: actor.tokenVersion,
  }, op);
}

export function registerOrgTwoFactor(app: FastifyInstance) {
  app.get('/org/organisations/:orgId/two-factor', options, (request) => handle(request, { kind: 'read' }));
  app.patch('/org/organisations/:orgId/two-factor', options, (request) => {
    const { required } = z.object({ required: z.boolean() }).strict().parse(request.body);
    return handle(request, { kind: 'policy', required });
  });
  app.post('/org/organisations/:orgId/two-factor/reset/:userId', options, (request) =>
    handle(request, { kind: 'reset', userId: getUserIdFromParams(request.params) }));
}
