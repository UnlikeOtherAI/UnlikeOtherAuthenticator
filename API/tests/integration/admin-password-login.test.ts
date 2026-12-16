import { createHash } from 'node:crypto';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { disconnectPrisma } from '../../src/db/prisma.js';
import { hashPassword } from '../../src/services/password.service.js';
import { createTestDb } from '../helpers/test-db.js';
import { computeTotp } from '../helpers/totp.js';
import { baseClientConfigPayload, createTestConfigFetchHandler, signTestConfigJwt } from '../helpers/test-config.js';

const domain = 'admin.example.com';
const origin = `https://${domain}`;
const configUrl = `${origin}/internal/admin/config`;
const redirectUrl = `${origin}/admin/auth/callback`;
const googleOnlyDomain = 'google-only.example.com';
const googleOnlyConfigUrl = `https://${googleOnlyDomain}/uoa-config`;
const verifier = 'admin-password-verifier-abcdefghijklmnopqrstuvwxyz';
const challenge = createHash('sha256').update(verifier).digest('base64url');

// The reported scenario: an operator creates a user with Admin > Create user, grants
// Administrators access, and that user (who has no Google account) signs in with the password.
describe.skipIf(!process.env.DATABASE_URL)('Admin password sign-in for operator-created administrators', () => {
  let db: NonNullable<Awaited<ReturnType<typeof createTestDb>>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  const keys = ['DATABASE_URL', 'DATABASE_ADMIN_URL', 'ADMIN_AUTH_DOMAIN', 'PUBLIC_BASE_URL', 'ADMIN_CONFIG_JWT'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  beforeAll(async () => {
    db = (await createTestDb())!;
    process.env.DATABASE_URL = db.databaseUrl;
    process.env.DATABASE_ADMIN_URL = db.databaseUrl;
    process.env.ADMIN_AUTH_DOMAIN = domain;
    process.env.PUBLIC_BASE_URL = origin;
    process.env.ADMIN_CONFIG_JWT = await signTestConfigJwt(baseClientConfigPayload({ domain,
      redirect_urls: [redirectUrl], enabled_auth_methods: ['google', 'email_password'], allow_registration: false,
      org_features: { enabled: false }, login_flow: { email_code_enabled: false, team_selection: 'off' },
      session: { access_token_ttl_minutes: 15, short_refresh_token_ttl_hours: 1 },
    }));
    const googleOnlyJwt = await signTestConfigJwt(baseClientConfigPayload({ domain: googleOnlyDomain,
      redirect_urls: [`https://${googleOnlyDomain}/callback`], enabled_auth_methods: ['google'],
    }));
    vi.stubGlobal('fetch', vi.fn(await createTestConfigFetchHandler({
      [configUrl]: process.env.ADMIN_CONFIG_JWT,
      [googleOnlyConfigUrl]: googleOnlyJwt,
    })));
    const operator = await db.prisma.user.create({ data: {
      email: 'operator@example.com', userKey: 'operator@example.com', passwordHash: await hashPassword('operator-password'),
    } });
    await db.prisma.domainRole.create({ data: { domain, userId: operator.id, role: 'SUPERUSER' } });
    await disconnectPrisma();
    app = await createApp();
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await disconnectPrisma();
    await db?.cleanup();
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key); else process.env[key] = value;
    }
  });

  let ip = 1;
  const login = (url: string, email: string, password: string) => app.inject({ method: 'POST',
    remoteAddress: `192.0.2.${ip++}`,
    url: `/auth/login?${new URLSearchParams({ config_url: url, code_challenge: challenge, code_challenge_method: 'S256' })}`,
    payload: { email, password } });
  const admin = (method: 'GET' | 'POST', path: string, bearer: string, payload?: unknown) => app.inject({ method,
    url: `/internal/admin/${path}`, headers: { authorization: `Bearer ${bearer}` }, ...(payload ? { payload } : {}) });

  async function passwordAdminLogin(email: string, password: string): Promise<string> {
    const started = await login(configUrl, email, password);
    expect(started.statusCode, started.body).toBe(200);
    const setup = started.json<{ twofa_enroll_required?: boolean; setup_token: string; manual_secret: string }>();
    expect(setup.twofa_enroll_required).toBe(true);
    const enrolled = await app.inject({ method: 'POST', url: `/2fa/enroll?config_url=${encodeURIComponent(configUrl)}`,
      payload: { setup_token: setup.setup_token, code: computeTotp({ secret: setup.manual_secret, nowMs: Date.now() }) } });
    expect(enrolled.statusCode, enrolled.body).toBe(200);
    const exchange = await app.inject({ method: 'POST', remoteAddress: `192.0.2.${ip++}`,
      url: `/internal/admin/token?config_url=${encodeURIComponent(configUrl)}`,
      headers: { origin, 'content-type': 'application/json' },
      payload: { code: enrolled.json<{ code: string }>().code, redirect_url: redirectUrl, code_verifier: verifier } });
    expect(exchange.statusCode, exchange.body).toBe(200);
    const bearer = exchange.json<{ access_token: string }>().access_token;
    expect(decodeJwt(bearer)).toMatchObject({ role: 'superuser', twofa: true });
    return bearer;
  }

  it('lets a created-then-granted administrator sign in with password and TOTP', async () => {
    const operator = await passwordAdminLogin('operator@example.com', 'operator-password');
    const created = await admin('POST', 'users', operator, { email: 'new-admin@example.net', password: 'new-admin-password' });
    expect(created.statusCode, created.body).toBe(200);
    const { id } = created.json<{ id: string }>();
    const granted = await admin('POST', 'superusers', operator, { userId: id });
    expect(granted.statusCode, granted.body).toBe(201);
    const bearer = await passwordAdminLogin('new-admin@example.net', 'new-admin-password');
    const session = await admin('GET', 'session', bearer);
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json()).toMatchObject({ adminUser: { id, email: 'new-admin@example.net', role: 'superuser' } });
  });

  it('refuses a wrong Admin password without revealing the account', async () => {
    const wrong = await login(configUrl, 'operator@example.com', 'not-the-password');
    expect(wrong.statusCode).toBe(401);
  });

  it('refuses password sign-in when the signed config does not enable email_password', async () => {
    await db.prisma.user.create({ data: {
      email: 'google-only@example.com', userKey: 'google-only@example.com', passwordHash: await hashPassword('correct-password'),
    } });
    const refused = await login(googleOnlyConfigUrl, 'google-only@example.com', 'correct-password');
    expect(refused.statusCode, refused.body).toBe(403);
  });
});
