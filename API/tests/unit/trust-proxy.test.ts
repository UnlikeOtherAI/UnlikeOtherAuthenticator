import fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { resolveTrustProxy } from '../../src/config/trust-proxy.js';

describe('trusted proxy configuration', () => {
  it('keeps the Cloud Run/local default and parses self-hosted CIDRs', () => {
    expect(resolveTrustProxy({})).toEqual(['loopback', 'linklocal']);
    expect(resolveTrustProxy({ TRUST_PROXY: 'loopback, 172.18.0.0/16' })).toEqual([
      'loopback',
      '172.18.0.0/16',
    ]);
    expect(() => resolveTrustProxy({ TRUST_PROXY: 'loopback,,linklocal' })).toThrow(
      'TRUST_PROXY must be a comma-separated list',
    );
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
    expect(untrusted.json()).toEqual({ ip: '192.0.2.10' });
    await app.close();
  });
});
