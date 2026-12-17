import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createRateLimiter } from '../../../middleware/rate-limiter.js';
import { requireAdminSuperuser } from '../../../middleware/admin-superuser.js';
import { AppError } from '../../../utils/errors.js';
import {
  draftSchema,
  searchDirectory,
  searchSchema,
} from '../../../services/admin-onboarding-directory.service.js';
import {
  applyDraft,
  onboardingStatus,
  previewDraft,
} from '../../../services/admin-onboarding.service.js';

const requestId = z.uuid();
const submission = z
  .object({
    draft: draftSchema,
    requestId,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    confirmAdmins: z.boolean(),
  })
  .strict();
function actor(request: FastifyRequest) {
  const claims = request.adminAccessTokenClaims;
  if (!claims) throw new AppError('UNAUTHORIZED', 401);
  return { userId: claims.userId, tokenVersion: claims.tokenVersion };
}
export function registerAdminOnboarding(app: FastifyInstance) {
  const options = {
    preHandler: [requireAdminSuperuser],
    schema: { response: { 200: { type: 'object', additionalProperties: true } } },
  };
  const base = '/internal/admin/onboarding/';
  app.post(base + 'search', options, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return searchDirectory(searchSchema.parse(request.body));
  });
  app.post(base + 'review', options, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return previewDraft(draftSchema.parse(request.body));
  });
  const writeLimit = createRateLimiter({
    keyBuilder: (request: FastifyRequest) => 'admin:onboarding:' + actor(request).userId,
    limit: 20,
    windowMs: 60 * 60 * 1000,
  });
  app.post(
    base + 'apply',
    { ...options, preHandler: [requireAdminSuperuser, writeLimit] },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return applyDraft(submission.parse(request.body), actor(request));
    },
  );
  app.post(base + 'status', options, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return onboardingStatus(
      actor(request),
      z.object({ requestId }).strict().parse(request.body).requestId,
    );
  });
}
