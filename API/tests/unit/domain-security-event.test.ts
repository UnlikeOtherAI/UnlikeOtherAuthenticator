import Fastify from 'fastify';
import { registerSecurityEvents } from '../../src/routes/domain/security-events.js';
import { auditFailure } from '../../src/services/domain-security-event.service.js';
import type { PrismaClient } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { expect, it, vi } from 'vitest';
import { RateLimitError } from '../../src/utils/errors.js';
import { enqueueSecurityEvent } from '../../src/services/domain-security-event.service.js';

vi.mock('../../src/config/env.js', () => ({ getEnv: () => ({ DOMAIN_SECURITY_EVENTS_ENABLED: true }) }));
it.each([0, 1, 2])('only attributes a failure to a unique verified tenant (%i memberships)', async count => {
  const create = vi.fn();
  const tx = {
    clientDomain: { findUnique: async () => ({ id: 'domain' }) },
    user: { findUnique: async () => ({ id: 'person', orgMembers: Array(count).fill({ orgId: 'org' }) }) },
    domainSecurityEvent: { create },
  } as unknown as PrismaClient;
  const request = { config: { domain: 'app.example.test' }, ip: '192.0.2.10',
    body: { code: 'never-include-this' } } as unknown as FastifyRequest;
  await enqueueSecurityEvent(tx, request, 'two_factor_failed', { userId: 'person' }, new RateLimitError(15, 'ip'));
  expect(create).toHaveBeenCalledWith({ data: {
    domainId: 'domain', orgId: count === 1 ? 'org' : null, subjectId: count === 1 ? 'person' : null,
    ip: request.ip, action: 'two_factor_failed', result: 'failure', category: 'limit_ip',
  } });
});

vi.mock('../../src/middleware/domain-hash-auth.js', () => ({
  requireDomainHashAuthForDomainQuery: async (request: FastifyRequest) => {
    request.domainAuthClientDomainId = 'service-a';
  },
}));

it('keeps an invalid challenge anonymous and preserves the authentication error', async () => {
  const app = Fastify();
  const create = vi.fn();
  app.addHook('preHandler', async request => {
    Object.assign(request, { config: { domain: 'example.test' }, adminDb: {
      clientDomain: { findUnique: async () => ({ id: 'service' }) },
      domainSecurityEvent: { create },
    } });
  });
  app.post('/verify', { onError: auditFailure('two_factor_failed') }, async () => {
    throw new RateLimitError(10, 'challenge');
  });
  try {
    const response = await app.inject({ method: 'POST', url: '/verify' });
    expect(response.statusCode).toBe(429);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      category: 'limit_challenge', orgId: null, subjectId: null, action: 'two_factor_failed',
    }) });
  } finally { await app.close(); }
});

it('scopes reads and acknowledgements to the authenticated service', async () => {
  const app = Fastify();
  const findMany = vi.fn(async () => []);
  const deleteMany = vi.fn(async () => ({ count: 0 }));
  app.addHook('preHandler', async request => {
    Object.assign(request, { adminDb: { domainSecurityEvent: { findMany, deleteMany } } });
  });
  registerSecurityEvents(app);
  try {
    const url = '/domain/security-events?domain=example.test';
    const result = await app.inject({ method: 'GET', url });
    expect(result.headers['cache-control']).toBe('no-store');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { domainId: 'service-a' }, take: 100 }));
    const ids = ['77777777-7777-4777-8777-777777777777'];
    const response = await app.inject({ method: 'POST', url: '/domain/security-events/acknowledge?domain=example.test',
      payload: { ids } });
    expect(response.json()).toEqual({ acknowledged: 0 });
    expect(deleteMany).toHaveBeenCalledWith({ where: { domainId: 'service-a', id: { in: ids } } });
  } finally { await app.close(); }
});
