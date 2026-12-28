import fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { devCaddyProxy } from '../../src/config/dev-caddy.js';
import { createRateLimiter } from '../../src/middleware/rate-limiter.js';
import { recordLoginLog } from '../../src/services/login-log.service.js';

const dev = {
  NODE_ENV: 'production',
  PUBLIC_BASE_URL: 'https://dev-auth.cadeom.com',
  AUTH_SERVICE_IDENTIFIER: 'dev-auth.cadeom.com',
  ADMIN_AUTH_DOMAIN: 'dev-auth.cadeom.com',
  TRUST_PROXY: 'loopback,linklocal',
} as const;
const peer = '172.18.0.10';

function fixture() {
  const dns = {
    resolve4: vi.fn(async () => [peer]),
    reverse: vi.fn(async () => ['caddy.edge.']),
  };
  const proxy = devCaddyProxy(dev, () => dns)!;
  const app = fastify({ trustProxy: proxy.trustProxy });
  app.addHook('onRequest', proxy.onRequest);
  app.get('/ip', async request => request.ip);
  const send = (remoteAddress: string, client: string, url = '/ip') => app.inject({
    method: 'GET', url, remoteAddress, headers: { 'x-forwarded-for': client },
  });
  return { dns, app, proxy, send };
}

afterEach(() => { vi.useRealTimers(); });

describe('dev Caddy peer', () => {
  it.each(['auth.cadeom.com', 'staging-auth.cadeom.com'])('recognises the managed %s stack', host => {
    expect(devCaddyProxy({ ...dev, PUBLIC_BASE_URL: 'https://' + host,
      ADMIN_AUTH_DOMAIN: host, AUTH_SERVICE_IDENTIFIER: host })).not.toBeNull();
  });

  it('leaves other stacks and operator settings alone', () => {
    const lookup = vi.fn();
    for (const override of [
      { PUBLIC_BASE_URL: 'https://auth.cadeom.com' },
      { PUBLIC_BASE_URL: 'https://stage-auth.cadeom.com' },
      { AUTH_SERVICE_IDENTIFIER: 'other' },
      { ADMIN_AUTH_DOMAIN: 'other' },
      { TRUST_PROXY: '172.18.0.21' },
      { TRUST_PROXY: undefined },
      { NODE_ENV: 'test' as const },
    ]) expect(devCaddyProxy({ ...dev, ...override }, lookup)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('separates clients in rate limits and login logs and trusts only the nearest hop', async () => {
    const { app, dns, send } = fixture();
    const create = vi.fn().mockResolvedValue({ id: 'login' });
    const limited = createRateLimiter({ keyBuilder: req => 'dev-peer:' + req.ip, limit: 1, windowMs: 60_000 });
    app.get('/login', { preHandler: limited }, async request => {
      await recordLoginLog({
        userId: 'member', email: 'example@example.test', domain: 'product.example.test',
        authMethod: 'password', ip: request.ip, userAgent: 'test',
      }, {
        env: { DATABASE_URL: 'postgres://test', LOG_RETENTION_DAYS: 90 } as never,
        prisma: { loginLog: { create, deleteMany: vi.fn().mockResolvedValue({ count: 0 }) }, authIdentity: { upsert: vi.fn() } } as never,
      });
      return request.ip;
    });
    try {
      expect((await send(peer, '203.0.113.1', '/login')).statusCode).toBe(200);
      expect((await send(peer, '203.0.113.1', '/login')).statusCode).toBe(429);
      expect((await send('::ffff:' + peer, '192.0.2.20, 203.0.113.2', '/login')).statusCode).toBe(200);
      expect(create.mock.calls.map(([data]) => data.data.ip)).toEqual(['203.0.113.1', '203.0.113.2']);
      expect((await send('172.18.0.11', '203.0.113.1')).body).toBe('172.18.0.11');
      expect((await send('192.0.2.2', '203.0.113.3')).body).toBe('192.0.2.2');
      expect(dns.resolve4).toHaveBeenCalledWith('caddy');
      expect(dns.reverse).toHaveBeenCalledWith(peer);
    } finally {
      await app.close();
    }
  });

  it('attributes a slow sign-in consistently while the peer changes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { app, proxy, dns, send } = fixture();
    app.get('/slow', async request => {
      const atAdmission = request.ip;
      vi.setSystemTime(Date.now() + 6000);
      dns.resolve4.mockResolvedValueOnce(['172.18.0.25']);
      await proxy.ensureCurrent(app.log);
      return { atAdmission, atCompletion: request.ip };
    });
    try {
      expect((await send(peer, '203.0.113.8', '/slow')).json()).toEqual({
        atAdmission: '203.0.113.8', atCompletion: '203.0.113.8',
      });
      expect((await send(peer, '203.0.113.8')).body).toBe(peer);
      expect((await send('172.18.0.25', '203.0.113.8')).body).toBe('203.0.113.8');
    } finally {
      await app.close();
    }
  });

  it('stops trusting stale or ambiguous peers and recovers after a move', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { app, proxy, dns } = fixture();
    try {
      const check = () => proxy.ensureCurrent(app.log);
      await Promise.all([check(), check()]);
      expect(dns.resolve4).toHaveBeenCalledTimes(1);
      expect(proxy.trustProxy(peer, 0)).toBe(true);
      expect(proxy.trustProxy(peer, 1)).toBe(false);
      for (const configure of [
        () => dns.resolve4.mockRejectedValueOnce(new Error('offline')),
        () => dns.resolve4.mockResolvedValueOnce([peer, '172.18.0.12']),
        () => dns.resolve4.mockResolvedValueOnce(['203.0.113.1']),
        () => dns.reverse.mockResolvedValueOnce(['caddy.internal']),
        () => dns.reverse.mockResolvedValueOnce(['other.edge', 'caddy.edge']),
      ]) {
        configure();
        vi.setSystemTime(Date.now() + 6000);
        expect(proxy.trustProxy(peer, 0)).toBe(false);
        await check();
        expect(proxy.trustProxy(peer, 0)).toBe(false);
        expect(proxy.trustProxy('203.0.113.1', 0)).toBe(false);
      }
      vi.setSystemTime(Date.now() + 6000);
      dns.resolve4.mockResolvedValueOnce(['172.18.0.25']);
      await check();
      expect(proxy.trustProxy(peer, 0)).toBe(false);
      expect(proxy.trustProxy('172.18.0.25', 0)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
