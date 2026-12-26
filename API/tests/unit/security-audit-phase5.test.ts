import type { PrismaClient } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createRateLimiter,
  normalizeRateLimitIp,
  reserveAttempt,
} from '../../src/middleware/rate-limiter.js';
import { requireSameOriginBrowserRequest } from '../../src/middleware/same-origin-browser.js';
import { orgTeamMemberEndpoints } from '../../src/routes/root/schema.org.js';
import { renderAuthEntrypointHtml } from '../../src/services/auth-ui.service.js';
import { matchesRule } from '../../src/services/ban-policy.service.js';
import { applyRecurringAddonWebhook } from '../../src/services/billing-recurring-addon-webhook-apply.service.js';
import { validateConfigFields, type ClientConfig } from '../../src/services/config.service.js';
import { createRefreshTokenRotationPolicyGuard } from '../../src/services/refresh-token-rotation-policy.service.js';
import { getAuthUiTranslationsWithDeps } from '../../src/services/translation.service.js';
import { testUiTheme } from '../helpers/test-config.js';
import { makeConfig } from './helpers/token-service-test-helpers.js';

describe('Phase 5 adversarial review hardening', () => {
  const savedPublicBaseUrl = process.env.PUBLIC_BASE_URL;

  afterEach(() => {
    if (savedPublicBaseUrl === undefined) Reflect.deleteProperty(process.env, 'PUBLIC_BASE_URL');
    else process.env.PUBLIC_BASE_URL = savedPublicBaseUrl;
    vi.restoreAllMocks();
  });

  it('normalizes IPv6 to /64, unwraps ::ffff: IPv4-mapped IPv6, blocks :global suffix spoofing, and protects identity lockouts from IP floods', async () => {
    expect(normalizeRateLimitIp('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(normalizeRateLimitIp('2001:db8:abcd:12::1')).toBe('2001:0db8:abcd:0012::/64');
    expect(normalizeRateLimitIp('2001:db8:abcd:12:ffff:9999:8888:7777')).toBe(
      '2001:0db8:abcd:0012::/64',
    );

    // Two distinct interface IDs in the same IPv6 /64 share one per-IP bucket even in ad-hoc keyBuilders.
    const adHocLimiter = createRateLimiter({
      keyBuilder: (req) => `ad-hoc:${req.ip}`,
      limit: 1,
      windowMs: 60_000,
    });
    await adHocLimiter({ ip: '2001:db8:aaaa:1111::1' } as FastifyRequest);
    await expect(
      adHocLimiter({ ip: '2001:db8:aaaa:1111::2' } as FastifyRequest),
    ).rejects.toMatchObject({ statusCode: 429 });

    // A non-global limiter whose key ends in ':global' must NOT land in globalStore.
    const spoofed = createRateLimiter({
      keyBuilder: () => 'phase5:spoof-test:global',
      limit: 1,
      windowMs: 60_000,
    });
    const realGlobal = createRateLimiter({
      keyBuilder: () => 'phase5:spoof-test:global',
      scope: 'global',
      limit: 1,
      windowMs: 60_000,
    });
    await spoofed({} as FastifyRequest);
    await expect(realGlobal({} as FastifyRequest)).resolves.toBeUndefined();

    // Separate IP and identity stores: IP-attempt flood cannot evict an identity lockout.
    const victimKey = 'phase5:password:identity:victim-hash';
    for (let i = 0; i < 5; i += 1) {
      const settle = reserveAttempt(victimKey, 5, 60_000, 'identity');
      settle('failure');
    }
    for (let i = 0; i < 100; i += 1) {
      const settle = reserveAttempt(`phase5:password:ip:198.51.100.${i}`, 10, 60_000, 'ip');
      settle('failure');
    }
    expect(() => reserveAttempt(victimKey, 5, 60_000, 'identity')).toThrow();
  });

  it('strips percent-encoded handoff%5ftarget across /auth and sub-routes while honoring trustedHandoffTarget', async () => {
    const config = {
      domain: 'client.example.com',
      redirect_urls: ['https://client.example.com/callback'],
      enabled_auth_methods: ['email_password'],
      ui_theme: testUiTheme(),
      language_config: 'en',
    } as unknown as ClientConfig;

    const htmlSubRoute = await renderAuthEntrypointHtml({
      config,
      configUrl: 'https://client.example.com/config',
      requestUrl:
        '/auth/%6dachines?config_url=https%3A%2F%2Fclient.example.com%2Fconfig&handoff%5ftarget=intent%3A%2F%2Fevil',
    });
    expect(htmlSubRoute).not.toContain('handoff_target');
    expect(htmlSubRoute).not.toContain('intent');

    const htmlTrusted = await renderAuthEntrypointHtml({
      config,
      configUrl: 'https://client.example.com/config',
      requestUrl: '/auth?handoff%5ftarget=evil%3A%2F%2Fattacker',
      trustedHandoffTarget: 'kelpie://callback?code=abc',
    });
    expect(htmlTrusted).toContain('kelpie');
    expect(htmlTrusted).not.toContain('attacker');
  });

  it('rejects Origin: null on same-origin browser mutation guard', async () => {
    process.env.PUBLIC_BASE_URL = 'https://auth.example.com';
    await expect(
      requireSameOriginBrowserRequest({
        headers: { origin: 'null', 'sec-fetch-site': 'same-origin' },
      } as unknown as FastifyRequest),
    ).rejects.toMatchObject({ statusCode: 403, message: 'CROSS_SITE_REQUEST_REJECTED' });
  });

  it('matches ban globs in linear time without ReDoS and supports IPv4-mapped IPv6 and IPv6 CIDRs', () => {
    const pathological = `${'*a'.repeat(80)}b`;
    const target = `${'a'.repeat(160)}@example.com`;
    const start = performance.now();
    expect(matchesRule({ type: 'PATTERN', value: pathological }, { email: target, userId: null, ip: null })).toBe(
      false,
    );
    expect(performance.now() - start).toBeLessThan(50);

    expect(
      matchesRule(
        { type: 'IP', value: '203.0.113.5' },
        { email: 'a@b.test', userId: null, ip: '::ffff:203.0.113.5' },
      ),
    ).toBe(true);
    expect(
      matchesRule(
        { type: 'IP', value: '203.0.113.0/24' },
        { email: 'a@b.test', userId: null, ip: '::ffff:203.0.113.42' },
      ),
    ).toBe(true);
    expect(
      matchesRule(
        { type: 'IP', value: '2001:db8::/32' },
        { email: 'a@b.test', userId: null, ip: '2001:0db8:1234::9' },
      ),
    ).toBe(true);
    expect(
      matchesRule(
        { type: 'IP', value: '2001:db8::/32' },
        { email: 'a@b.test', userId: null, ip: '2001:0db9::1' },
      ),
    ).toBe(false);
  });

  it('locks and re-reads live recurring add-on state and clamps deactivation chronologically', async () => {
    const activatedAt = new Date('2026-12-25T10:05:00.000Z');
    const earlierCancelEventAt = new Date('2026-12-25T10:00:00.000Z');
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const queryRaw = vi.fn().mockResolvedValue([
      {
        status: 'active',
        initial_invoice_paid_at: activatedAt,
        initial_invoice_id: 'in_1',
        entitlement_activated_at: activatedAt,
        entitlement_deactivated_at: null,
      },
    ]);
    const tx = {
      $queryRaw: queryRaw,
      billingRecurringAddonSubscription: { updateMany },
    } as never;

    await applyRecurringAddonWebhook(
      tx,
      {
        kind: 'subscription_sync',
        eventAt: earlierCancelEventAt,
        // Stale prepare snapshot before concurrent invoice_paid committed:
        local: {
          id: 'sub_local_race',
          status: 'incomplete',
          initialInvoicePaidAt: null,
          initialInvoiceId: null,
          entitlementActivatedAt: null,
          entitlementDeactivatedAt: null,
        } as never,
        remote: {
          id: 'sub_stripe_race',
          status: 'canceled',
          cancel_at_period_end: true,
          items: { data: [{ current_period_start: 1700000000, current_period_end: 1702592000 }] },
        } as never,
      },
      'evt_cancel_race',
      { id: 'acct_1', livemode: false } as never,
    );

    expect(queryRaw).toHaveBeenCalledOnce();
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'canceled',
          entitlementDeactivatedAt: activatedAt,
        }),
      }),
    );
  });

  it('accepts RFC 5646 extension/private-use language tags and keeps published teamRole schema aligned', async () => {
    const parsed = validateConfigFields({
      domain: 'client.example.com',
      redirect_urls: ['https://client.example.com/callback'],
      enabled_auth_methods: ['email_password'],
      ui_theme: testUiTheme(),
      language_config: 'de-CH-x-phonebk',
    });
    expect(parsed.language_config).toBe('de-CH-x-phonebk');

    const translations = await getAuthUiTranslationsWithDeps(
      { language: 'de-CH-x-phonebk' },
      {
        env: { NODE_ENV: 'test', DATABASE_URL: undefined } as never,
        prisma: null,
        source: { hello: 'Hello' },
        translate: async ({ targetLanguage }) => ({ hello: `translated:${targetLanguage}` }),
      },
    );
    expect(translations).toEqual({ hello: 'translated:de-CH-x-phonebk' });

    const putTeamMember = orgTeamMemberEndpoints.find(
      (ep) =>
        ep.method === 'PUT' &&
        ep.path === '/org/organisations/:orgId/teams/:teamId/members/:userId',
    );
    expect(putTeamMember?.body).toHaveProperty('teamRole');
    expect(putTeamMember?.body).not.toHaveProperty('team_role');
  });

  it('blocks banned users during refresh-token rotation with opaque 401 INVALID_REFRESH_TOKEN', async () => {
    const prisma = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      orgMember: { findFirst: vi.fn().mockResolvedValue({ id: 'om-1' }) },
      team: { findFirst: vi.fn().mockResolvedValue({ id: 'team-1' }) },
      teamMember: { findFirst: vi.fn().mockResolvedValue({ id: 'tm-1' }) },
      clientDomain: { findUnique: vi.fn().mockResolvedValue({ allowedEmailDomains: [], allowedEmails: [] }) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          lifecycleStatus: 'ACTIVE',
          accountExpiresAt: null,
          email: 'banned@example.com',
          domainRoles: [{ role: 'USER' }],
          orgMembers: [{ orgId: 'org-1', org: { allowedEmailDomains: [], allowedEmails: [] } }],
          teamMembers: [{ teamId: 'team-1', team: { allowedEmailDomains: [], allowedEmails: [] } }],
        }),
      },
      ban: {
        findMany: vi.fn().mockResolvedValue([{ type: 'USER', value: 'user-banned' }]),
      },
      domainSignatureSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    const guard = createRefreshTokenRotationPolicyGuard({ prisma });
    await expect(
      guard({
        userId: 'user-banned',
        domain: 'client.example.com',
        orgId: 'org-1',
        teamId: 'team-1',
        twoFaCompleted: true,
      }),
    ).rejects.toMatchObject({ statusCode: 401, message: 'INVALID_REFRESH_TOKEN' });
    expect(makeConfig().domain).toBe('client.example.com');
  });
});
