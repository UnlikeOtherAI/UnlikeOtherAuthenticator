import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { resolveTrustProxy } from '../../src/config/trust-proxy.js';
import { createRateLimiter } from '../../src/middleware/rate-limiter.js';
import { recordLoginLog } from '../../src/services/login-log.service.js';

describe('trusted proxy configuration', () => {
  it('keeps the Cloud Run/local default and parses self-hosted CIDRs', () => {
    expect(resolveTrustProxy({})).toEqual(['loopback', 'linklocal']);
    expect(resolveTrustProxy({ TRUST_PROXY: 'loopback, 172.18.0.0/16' })).toEqual([
      'loopback',
      '172.18.0.0/16',
    ]);
    for (const value of ['loopback,,linklocal', 'true', '1', '0.0.0.0/0', '0.0.0.0/00', '10.0.0.0/0', '172.18.0.1/0', '::/0', '::0/0', 'not-a-cidr', '172.18.0.0/33']) {
      expect(() => resolveTrustProxy({ TRUST_PROXY: value })).toThrow('TRUST_PROXY must contain only proxy IPs');
    }
  });

  it('uses the real client address only from a configured proxy network', async () => {
    const app = fastify({ trustProxy: resolveTrustProxy({ TRUST_PROXY: '172.18.0.0/16' }) });
    app.get('/ip', async (request) => ({ ip: request.ip }));

    const first = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '172.18.0.10',
      headers: { 'x-forwarded-for': '203.0.113.10' },
    });
    const second = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '172.18.0.10',
      headers: { 'x-forwarded-for': '203.0.113.11' },
    });
    const untrusted = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '192.0.2.10',
      headers: { 'x-forwarded-for': '203.0.113.12' },
    });

    expect(first.json()).toEqual({ ip: '203.0.113.10' });
    expect(second.json()).toEqual({ ip: '203.0.113.11' });
    const mapped = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '::ffff:172.18.0.10',
      headers: { 'x-forwarded-for': '192.0.2.99, 198.51.100.20' },
    });

    expect(untrusted.json()).toEqual({ ip: '192.0.2.10' });
    expect(mapped.json()).toEqual({ ip: '198.51.100.20' });
    await app.close();
  });

  it('separates client rate-limit buckets and records the originating login IP', async () => {
    const app = fastify({ trustProxy: resolveTrustProxy({ TRUST_PROXY: '172.18.0.0/16' }) });
    app.addHook('onRequest', createRateLimiter({ keyBuilder: (request) => request.ip, limit: 1, windowMs: 60_000 }));
    const loginCreate = vi.fn().mockResolvedValue({ id: 'login-1' });
    const prisma = {
      loginLog: { create: loginCreate, deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      authIdentity: { upsert: vi.fn().mockResolvedValue({}) },
    };
    app.get('/login', async (request) => {
      await recordLoginLog({
        userId: 'user-1', email: 'user@example.com', domain: 'client.example.com',
        authMethod: 'password', ip: request.ip, userAgent: 'test',
      }, {
        env: { DATABASE_URL: 'postgres://test', LOG_RETENTION_DAYS: 90 } as never,
        prisma: prisma as never,
      });
      return { ok: true };
    });
    app.get('/limited', async () => ({ ok: true }));

    const request = (ip: string, path: string) => app.inject({
      method: 'GET', url: path, remoteAddress: '172.18.0.10',
      headers: { 'x-forwarded-for': ip },
    });
    expect((await request('203.0.113.10', '/limited')).statusCode).toBe(200);
    expect((await request('203.0.113.10', '/limited')).statusCode).toBe(429);
    expect((await request('203.0.113.11', '/limited')).statusCode).toBe(200);
    expect((await request('203.0.113.12', '/login')).statusCode).toBe(200);
    expect(loginCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ ip: '203.0.113.12' }),
      select: { id: true },
    }));
    await app.close();
  });
});
