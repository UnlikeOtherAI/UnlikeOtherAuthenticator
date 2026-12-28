import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { seedDomainSecret } from '../helpers/domain-secret.js';
import { createTestDb } from '../helpers/test-db.js';
import { baseClientConfigPayload, createTestConfigFetchHandler, signTestConfigJwt } from '../helpers/test-config.js';

it.skipIf(!process.env.DATABASE_URL)('delivers real failed attempts to the exact domain until acknowledged', async () => {
  const handle = await createTestDb();
  if (!handle) throw new Error('Database required');
  vi.stubEnv('DATABASE_URL', handle.databaseUrl);
  vi.stubEnv('DATABASE_ADMIN_URL', handle.databaseUrl);
  vi.stubEnv('DOMAIN_SECURITY_EVENTS_ENABLED', 'true');
  vi.stubEnv('SHARED_SECRET', randomUUID());
  vi.stubEnv('AUTH_SERVICE_IDENTIFIER', 'uoa-auth-service');
  const domain = 'client.example.com';
  const credential = await seedDomainSecret(handle.prisma, domain);
  const other = await seedDomainSecret(handle.prisma, 'other.example.com');
  const jwt = await signTestConfigJwt(baseClientConfigPayload({ '2fa_enabled': true, domain }));
  vi.stubGlobal('fetch', vi.fn(await createTestConfigFetchHandler(jwt)));
  const app = await createApp();
  try {
    const config = '?config_url=' + encodeURIComponent('https://' + domain + '/auth-config');
    const email = 'unknown@example.test';
    const login = await app.inject({ method: 'POST', url: '/auth/login' + config +
      '&code_challenge_method=S256&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
      payload: { email, password: randomUUID() }, remoteAddress: '192.0.2.9' });
    expect(login.statusCode, login.body).toBe(401);
    const verify = await app.inject({ method: 'POST', url: '/2fa/verify' + config,
      payload: { twofa_token: 'invalid', code: 'invalid' }, remoteAddress: '192.0.2.10' });
    expect(verify.statusCode, verify.body).toBe(401);
    const url = '/domain/security-events?domain=' + domain;
    const headers = { authorization: 'Bearer ' + credential };
    const read = () => app.inject({ method: 'GET', url, headers });
    const result = await read();
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toContain(email);
    const data = result.json().data as { id: string }[];
    expect(data).toMatchObject([
      { action: 'login_failed', result: 'failure', orgId: null, ip: '192.0.2.9' },
      { action: 'two_factor_failed', result: 'failure', orgId: null, ip: '192.0.2.10' },
    ]);
    const ids = data.map(item => item.id);
    const ack = (name: string, bearer: string) => app.inject({ method: 'POST',
      url: '/domain/security-events/acknowledge?domain=' + name,
      headers: { authorization: 'Bearer ' + bearer }, payload: { ids } });
    expect((await ack('other.example.com', other)).json()).toEqual({ acknowledged: 0 });
    expect((await read()).json().data).toEqual(data);
    expect((await ack(domain, credential)).json()).toEqual({ acknowledged: 2 });
    expect((await ack(domain, credential)).json()).toEqual({ acknowledged: 0 });
    expect((await read()).json().data).toEqual([]);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await handle.cleanup();
  }
}, 120000);
