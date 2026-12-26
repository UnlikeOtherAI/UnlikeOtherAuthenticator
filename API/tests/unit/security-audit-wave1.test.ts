import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerErrorHandler } from '../../src/middleware/error-handler.js';
import { registerEmailSendRoute } from '../../src/routes/email/send.js';
import { emailSendRateLimiter } from '../../src/routes/auth/rate-limit-keys.js';
import { registerAuthEmailTeamInviteRoute } from '../../src/routes/auth/email-team-invite.js';
import type { ClientConfig } from '../../src/services/config.service.js';
import {
  requestTwoFaReset,
  resetTwoFaWithToken,
} from '../../src/services/twofactor-reset.service.js';
import { testUiTheme } from '../helpers/test-config.js';
import { enterpriseAuthorityStores } from '../helpers/enterprise-authority-stores.js';

const baseConfig = (): ClientConfig => ({
  domain: 'client.example.com',
  redirect_urls: ['https://client.example.com/callback'],
  enabled_auth_methods: ['email_password'],
  ui_theme: testUiTheme(),
  language_config: 'en',
  user_scope: 'global',
  '2fa_enabled': false,
  debug_enabled: false,
});

describe('Group B Wave 1 security hardening', () => {
  const savedPublicBaseUrl = process.env.PUBLIC_BASE_URL;

  afterEach(() => {
    if (savedPublicBaseUrl === undefined) Reflect.deleteProperty(process.env, 'PUBLIC_BASE_URL');
    else process.env.PUBLIC_BASE_URL = savedPublicBaseUrl;
    vi.restoreAllMocks();
  });

  it('EMAIL-1: POST /email/send rejects missing domain-hash bearer with 401 and rate-limits by domain independent of IP', async () => {
    const app = Fastify();
    registerErrorHandler(app);
    registerEmailSendRoute(app);
    await app.ready();
    try {
      const noAuth = await app.inject({
        method: 'POST',
        url: '/email/send',
        headers: { 'x-uoa-config-jwt': 'not-even-reached' },
        payload: { to: 'victim@example.com', subject: 'hi', text: 'body' },
      });
      expect(noAuth.statusCode).toBe(401);
    } finally {
      await app.close();
    }

    // Domain-only bucket: 60 requests from 60 distinct IPs exhaust the single domain budget.
    const uniqueDomain = `wave1-domain-${Date.now()}.example.com`;
    for (let i = 0; i < 60; i += 1) {
      await emailSendRateLimiter({
        ip: `198.51.100.${i + 1}`,
        config: { domain: uniqueDomain },
      } as never);
    }
    await expect(
      emailSendRateLimiter({
        ip: '203.0.113.99',
        config: { domain: uniqueDomain },
      } as never),
    ).rejects.toMatchObject({ statusCode: 429 });
  });

  it('AUTH-3: suppresses 2FA reset issuance and blocks token consumption for managed enterprise identities', async () => {
    const createToken = vi.fn();
    const sendEmail = vi.fn();
    const timingBudget = vi.fn().mockResolvedValue(undefined);
    const updateUser = vi.fn();

    const managedPrisma = {
      ...enterpriseAuthorityStores(),
      $queryRaw: vi.fn(),
      $transaction: async <T>(fn: (tx: typeof managedPrisma) => Promise<T>) => fn(managedPrisma),
      externalIdentity: { findFirst: vi.fn().mockResolvedValue({ id: 'ext-1' }) },
      organisationEmailDomain: { findFirst: vi.fn().mockResolvedValue(null) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'u-managed',
          email: 'alice@corp.example.com',
          tokenVersion: 3,
          twoFaEnabled: true,
          lifecycleStatus: 'ACTIVE',
          userKey: 'alice@corp.example.com',
        }),
        update: updateUser,
      },
      verificationToken: {
        create: createToken,
        findUnique: vi.fn().mockResolvedValue({
          id: 'tok-1',
          type: 'TWOFA_RESET',
          userKey: 'alice@corp.example.com',
          userId: 'u-managed',
          tokenVersion: 3,
          configUrl: 'https://client.example.com/auth-config',
          expiresAt: new Date('2026-12-30T00:00:00.000Z'),
          usedAt: null,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const env = {
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: 3000,
      PUBLIC_BASE_URL: 'https://auth.example.com',
      DATABASE_URL: 'postgres://example.invalid/db',
      SHARED_SECRET: 'test-shared-secret-with-enough-length',
    } as never;

    await requestTwoFaReset(
      {
        email: 'alice@corp.example.com',
        config: baseConfig(),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env,
        prisma: managedPrisma as never,
        sharedSecret: 'pepper',
        sendTwoFaResetEmail: sendEmail,
        consumeAccountFlowTimingBudget: timingBudget,
      },
    );
    expect(timingBudget).toHaveBeenCalledOnce();
    expect(createToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();

    await expect(
      resetTwoFaWithToken(
        {
          token: 'raw-token',
          config: baseConfig(),
          configUrl: 'https://client.example.com/auth-config',
        },
        {
          env,
          prisma: managedPrisma as never,
          sharedSecret: 'pepper',
          now: () => new Date('2026-12-26T00:00:00.000Z'),
          hashEmailToken: () => 'hashed',
        },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'INDEPENDENT_REAUTH_REQUIRED' });
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('HOLE-8: POST /auth/email/team-invite/decline rejects cross-site browser origins', async () => {
    process.env.PUBLIC_BASE_URL = 'https://auth.example.com';
    const app = Fastify();
    registerErrorHandler(app);
    registerAuthEmailTeamInviteRoute(app);
    await app.ready();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/email/team-invite/decline?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config',
        headers: {
          origin: 'https://evil.example.com',
          'sec-fetch-site': 'cross-site',
        },
        payload: { token: 'some-token' },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
