import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { requireDomainHashAuthForDomainQuery } from '../../middleware/domain-hash-auth.js';
import { AppError } from '../../utils/errors.js';

function scope(request: FastifyRequest) {
  if (!getEnv().DOMAIN_SECURITY_EVENTS_ENABLED) throw new AppError('NOT_FOUND', 404);
  if (!request.domainAuthClientDomainId) throw new AppError('UNAUTHORIZED', 401);
  return request.domainAuthClientDomainId;
}

export function registerSecurityEvents(app: FastifyInstance) {
  const options = { preHandler: [requireDomainHashAuthForDomainQuery] };
  app.get('/domain/security-events', options, async (request, reply) => {
    const domainId = scope(request);
    const data = await request.adminDb.domainSecurityEvent.findMany({
      where: { domainId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100,
      select: { id: true, orgId: true, subjectId: true, action: true, result: true,
        category: true, ip: true, createdAt: true },
    });
    return reply.header('Cache-Control', 'no-store').send({ data });
  });
  app.post('/domain/security-events/acknowledge', options, async request => {
    const domainId = scope(request);
    const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }).strict().parse(request.body);
    const result = await request.adminDb.domainSecurityEvent.deleteMany({ where: { domainId, id: { in: ids } } });
    return { acknowledged: result.count };
  });
}
