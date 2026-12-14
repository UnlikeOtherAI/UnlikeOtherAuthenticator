import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { ACCESS_TOKEN_AUDIENCE } from '../../src/config/constants.js';
import { readAdminConfigJwt } from '../../src/services/admin-auth-config.service.js';
import { baseClientConfigPayload, signTestConfigJwt } from '../helpers/test-config.js';

const sharedSecret = 'test-shared-secret-with-enough-length';
const adminSecret = 'test-admin-token-secret-with-enough-length';
const issuer = 'uoa-auth-service';
const adminDomain = 'admin.example.com';

let app: Awaited<ReturnType<typeof createApp>> | null = null;
let originalSharedSecret: string | undefined;
let originalIdentifier: string | undefined;
let originalAdminDomain: string | undefined;
let originalAdminAuthMethod: string | undefined;
let originalAdminTokenSecret: string | undefined;
let originalAdminConfigJwt: string | undefined;
let originalConfigJwksUrl: string | undefined;
let originalDatabaseUrl: string | undefined;
let originalPublicBaseUrl: string | undefined;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
    return;
  }
  process.env[key] = value;
}

async function accessToken(role: 'superuser' | 'user', domain = adminDomain): Promise<string> {
  return await new SignJWT({
    email: 'admin@example.com',
    domain,
    client_id: 'client-id',
    role,
    twofa: true,
    tv: 0,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('user_123')
    .setIssuer(issuer)
    .setAudience(ACCESS_TOKEN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('30m')
    .sign(new TextEncoder().encode(adminSecret));
}

describe('internal admin auth', () => {
  beforeEach(async () => {
    originalSharedSecret = process.env.SHARED_SECRET;
    originalIdentifier = process.env.AUTH_SERVICE_IDENTIFIER;
    originalAdminDomain = process.env.ADMIN_AUTH_DOMAIN;
    originalAdminAuthMethod = process.env.ADMIN_AUTH_METHOD;
    originalAdminTokenSecret = process.env.ADMIN_ACCESS_TOKEN_SECRET;
    originalAdminConfigJwt = process.env.ADMIN_CONFIG_JWT;
    originalConfigJwksUrl = process.env.CONFIG_JWKS_URL;
    originalDatabaseUrl = process.env.DATABASE_URL;
    originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;

    process.env.SHARED_SECRET = sharedSecret;
    process.env.AUTH_SERVICE_IDENTIFIER = issuer;
    process.env.ADMIN_AUTH_DOMAIN = adminDomain;
    process.env.ADMIN_AUTH_METHOD = 'email_password';
    process.env.ADMIN_ACCESS_TOKEN_SECRET = adminSecret;
    process.env.PUBLIC_BASE_URL = `https://${adminDomain}`;
    process.env.CONFIG_JWKS_URL =
      process.env.CONFIG_JWKS_URL ?? 'https://auth.example.com/.well-known/jwks.json';
    Reflect.deleteProperty(process.env, 'DATABASE_URL');

    app = await createApp();
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
    app = null;
    restoreEnv('SHARED_SECRET', originalSharedSecret);
    restoreEnv('AUTH_SERVICE_IDENTIFIER', originalIdentifier);
    restoreEnv('ADMIN_AUTH_DOMAIN', originalAdminDomain);
    restoreEnv('ADMIN_AUTH_METHOD', originalAdminAuthMethod);
    restoreEnv('ADMIN_ACCESS_TOKEN_SECRET', originalAdminTokenSecret);
    restoreEnv('ADMIN_CONFIG_JWT', originalAdminConfigJwt);
    restoreEnv('CONFIG_JWKS_URL', originalConfigJwksUrl);
    restoreEnv('DATABASE_URL', originalDatabaseUrl);
    restoreEnv('PUBLIC_BASE_URL', originalPublicBaseUrl);
  });

  it('accepts superuser tokens for the configured admin domain', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: '/internal/admin/session',
      headers: { authorization: `Bearer ${await accessToken('superuser')}` },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      adminUser: { email: 'admin@example.com', domain: adminDomain, role: 'superuser' },
    });
  });

  it('rejects superuser tokens from customer domains', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: '/internal/admin/session',
      headers: {
        authorization: `Bearer ${await accessToken('superuser', 'customer.example.com')}`,
      },
    });

    expect(response.statusCode).toBe(403);
  });

  it('rejects non-superuser tokens', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: '/internal/admin/session',
      headers: { authorization: `Bearer ${await accessToken('user')}` },
    });

    expect(response.statusCode).toBe(403);
  });

  it('serves the signed email/password-only admin config JWT', async () => {
    const configJwt = await signTestConfigJwt(
      baseClientConfigPayload({
        domain: adminDomain,
        redirect_urls: [`https://${adminDomain}/admin/auth/callback`],
        enabled_auth_methods: ['email_password'],
        '2fa_enabled': true,
        allow_registration: false,
      }),
      { audience: issuer },
    );
    process.env.ADMIN_CONFIG_JWT = configJwt;

    const response = await app!.inject({
      method: 'GET',
      url: '/internal/admin/config',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toBe(configJwt);
  });

  it('rejects a Google admin config when email/password is required', async () => {
    process.env.ADMIN_CONFIG_JWT = await signTestConfigJwt(
      baseClientConfigPayload({
        domain: adminDomain,
        redirect_urls: [`https://${adminDomain}/admin/auth/callback`],
        enabled_auth_methods: ['google'],
        '2fa_enabled': true,
        allow_registration: false,
      }),
      { audience: issuer },
    );

    const response = await app!.inject({
      method: 'GET',
      url: '/internal/admin/config',
    });

    expect(response.statusCode).toBe(500);
    expect(readAdminConfigJwt).toThrow('ADMIN_CONFIG_AUTH_METHOD_MISMATCH');
  });

  it('uses the exact first-party admin config URL without self-fetching over the public edge', async () => {
    const configJwt = await signTestConfigJwt(
      baseClientConfigPayload({
        domain: adminDomain,
        redirect_urls: [`https://${adminDomain}/admin/auth/callback`],
        enabled_auth_methods: ['email_password'],
        '2fa_enabled': true,
        allow_registration: false,
      }),
      { audience: issuer },
    );
    process.env.ADMIN_CONFIG_JWT = configJwt;

    const response = await app!.inject({
      method: 'GET',
      url: `/auth?config_url=${encodeURIComponent(
        `https://${adminDomain}/internal/admin/config`,
      )}&redirect_url=${encodeURIComponent(
        `https://${adminDomain}/admin/auth/callback`,
      )}&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ&code_challenge_method=S256`,
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
  });
});
