import { createHash, randomUUID } from 'node:crypto';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { disconnectPrisma } from '../../src/db/prisma.js';
import * as mail from '../../src/services/email.service.js';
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
const customerUrl = 'https://customer.example.com/config';
const verifier = 'admin-password-verifier-abcdefghijklmnopqrstuvwxyz';
const challenge = createHash('sha256').update(verifier).digest('base64url');

// The reported scenario: an operator creates a user with Admin > Create user, grants
// Administrators access, and that user (who has no Google account) signs in with the password.
describe.skipIf(!process.env.DATABASE_URL).each(['global', 'per_domain'])(
  'Admin password sign-in for operator-created administrators with %s scope', (scope) => {
  let db: NonNullable<Awaited<ReturnType<typeof createTestDb>>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  const keys = ['DATABASE_URL', 'DATABASE_ADMIN_URL', 'ADMIN_AUTH_DOMAIN', 'PUBLIC_BASE_URL', 'ADMIN_CONFIG_JWT', 'ADMIN_AUTH_METHOD', 'ADMIN_REGISTRATION_ENABLED'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  beforeAll(async () => {
    db = (await createTestDb())!;
    process.env.DATABASE_URL = db.databaseUrl;
    process.env.DATABASE_ADMIN_URL = db.databaseUrl;
    process.env.ADMIN_AUTH_DOMAIN = domain;
    process.env.ADMIN_AUTH_METHOD = 'email_password';
    process.env.ADMIN_REGISTRATION_ENABLED = 'false';
    process.env.PUBLIC_BASE_URL = origin;
    process.env.ADMIN_CONFIG_JWT = await signTestConfigJwt(baseClientConfigPayload({ domain,
      redirect_urls: [redirectUrl], user_scope: scope, '2fa_enabled': true, allow_registration: false,
      enabled_auth_methods: ['email_password'],
      org_features: { enabled: false }, login_flow: { email_code_enabled: false, team_selection: 'off' },
      session: { access_token_ttl_minutes: 15, short_refresh_token_ttl_hours: 1 },
    }));
    const googleOnlyJwt = await signTestConfigJwt(baseClientConfigPayload({ domain: googleOnlyDomain,
      redirect_urls: [`https://${googleOnlyDomain}/callback`], enabled_auth_methods: ['google'],
    }));
    const customerJwt = await signTestConfigJwt(baseClientConfigPayload({
      domain: 'customer.example.com', redirect_urls: ['https://customer.example.com/callback'],
      user_scope: 'per_domain', '2fa_enabled': true, allow_registration: false,
    }));
    vi.stubGlobal('fetch', vi.fn(await createTestConfigFetchHandler({
      [configUrl]: process.env.ADMIN_CONFIG_JWT,
      [googleOnlyConfigUrl]: googleOnlyJwt,
      [customerUrl]: customerJwt,
    })));
    const operator = await db.prisma.user.create({ data: {
      email: 'operator@example.com', domain: scope === 'global' ? null : domain,
      userKey: scope === 'global' ? 'operator@example.com' : `${domain}|operator@example.com`,
      passwordHash: await hashPassword('operator-password'),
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

  let ip = scope === 'global' ? 1 : 100;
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
    expect(started.json()).not.toHaveProperty('code');
    expect(started.json()).not.toHaveProperty('access_token');
    const enrolled = await app.inject({ method: 'POST', remoteAddress: `192.0.2.${ip++}`, url: `/2fa/enroll?config_url=${encodeURIComponent(configUrl)}`,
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
    const returning = await login(configUrl, 'new-admin@example.net', 'new-admin-password');
    expect(returning.statusCode).toBe(200);
    expect(returning.json()).toMatchObject({ twofa_required: true, twofa_token: expect.any(String) });
    expect(returning.json()).not.toHaveProperty('setup_token');
    expect(returning.json()).not.toHaveProperty('code');
    const session = await admin('GET', 'session', bearer);
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json()).toMatchObject({ adminUser: { id, email: 'new-admin@example.net', role: 'superuser' } });
  });

  it('keeps a granted identity isolated from product logins and same-address credentials', async () => {
    const email = `separate-${scope}@example.net`;
    const password = randomUUID();
    const alternate = randomUUID();
    const user = await db.prisma.user.create({ data: {
      email, userKey: email, passwordHash: await hashPassword(password),
    } });
    const scopedUser = await db.prisma.user.create({ data: {
      email, domain, userKey: `${domain}|${email}`, passwordHash: await hashPassword(alternate),
    } });
    const granted = scope === 'global' ? scopedUser : user;
    await db.prisma.domainRole.create({ data: { domain, userId: granted.id, role: 'SUPERUSER' } });
    const correct = scope === 'global' ? alternate : password;
    expect((await login(customerUrl, email, correct)).statusCode).toBe(401);
    expect((await login(configUrl, email, scope === 'global' ? password : alternate)).statusCode).toBe(401);
    const bearer = await passwordAdminLogin(email, correct);
    expect(decodeJwt(bearer).sub).toBe(granted.id);
    await db.prisma.domainRole.delete({ where: { domain_userId: { domain, userId: granted.id } } });
    expect((await admin('GET', 'session', bearer)).statusCode).toBe(403);
    expect((await login(configUrl, email, correct)).statusCode).toBe(401);
  });

  it('targets the same granted account for both recovery emails, even with a same-address account', async () => {
    const email = `recover-${scope}@example.net`;
    const passwordMail = vi.spyOn(mail, 'sendPasswordResetEmail').mockResolvedValue(undefined);
    const factorMail = vi.spyOn(mail, 'sendTwoFaResetEmail').mockResolvedValue(undefined);
    try {
      const globalUser = await db.prisma.user.create({ data: {
        email, userKey: email, twoFaEnabled: true, passwordHash: await hashPassword(randomUUID()),
      } });
      const scopedUser = await db.prisma.user.create({ data: {
        email, userKey: `${domain}|${email}`, domain, twoFaEnabled: true, passwordHash: await hashPassword(randomUUID()),
      } });
      const grant = scope === 'global' ? scopedUser : globalUser;
      await db.prisma.domainRole.create({ data: { domain, userId: grant.id, role: 'SUPERUSER' } });
      for (const path of ['/auth/reset-password/request', '/2fa/reset/request']) {
        const response = await app.inject({ method: 'POST', remoteAddress: `192.0.2.${ip++}`,
          url: `${path}?config_url=${encodeURIComponent(configUrl)}`, payload: { email } });
        expect(response.statusCode).toBe(200);
      }
      const proofs = await db.prisma.verificationToken.findMany({ where: { email },
        select: { type: true, userId: true, userKey: true, domain: true, configUrl: true } });
      const expected = { userId: grant.id, userKey: grant.userKey, domain: grant.domain, configUrl };
      expect(proofs).toHaveLength(2);
      expect(proofs).toContainEqual({ ...expected, type: 'PASSWORD_RESET' });
      expect(proofs).toContainEqual({ ...expected, type: 'TWOFA_RESET' });
      expect(passwordMail).toHaveBeenCalledOnce();
      expect(factorMail).toHaveBeenCalledOnce();
    } finally {
      passwordMail.mockRestore();
      factorMail.mockRestore();
    }
  });

  it('uses only the configured scope if two granted accounts share an email', async () => {
    const email = `both-${scope}@example.net`;
    const scoped = randomUUID();
    const global = randomUUID();
    for (const account of [
      { domain, userKey: `${domain}|${email}`, passwordHash: await hashPassword(scoped) },
      { domain: null, userKey: email, passwordHash: await hashPassword(global) },
    ]) {
      const user = await db.prisma.user.create({ data: { ...account, email } });
      await db.prisma.domainRole.create({ data: { domain, userId: user.id, role: 'SUPERUSER' } });
    }
    expect((await login(configUrl, email, scope === 'global' ? scoped : global)).statusCode).toBe(401);
    const started = await login(configUrl, email, scope === 'global' ? global : scoped);
    expect(started.json()).toMatchObject({ twofa_enroll_required: true });
  });

  it('does not use a product-only grant to look outside the Admin scope', async () => {
    const email = 'product-only@example.net';
    const password = randomUUID();
    const user = await db.prisma.user.create({ data: {
      email, domain: 'customer.example.com', userKey: `customer.example.com|${email}`,
      passwordHash: await hashPassword(password),
    } });
    await db.prisma.domainRole.create({ data: { domain: 'customer.example.com', userId: user.id, role: 'SUPERUSER' } });
    expect((await login(configUrl, email, password)).statusCode).toBe(401);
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
