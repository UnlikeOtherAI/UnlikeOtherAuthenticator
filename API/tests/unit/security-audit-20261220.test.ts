import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { PrismaClient } from '@prisma/client';
import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/config/env.js';
import type { ClientConfig } from '../../src/services/config.service.js';
import { requestRegistrationInstructions } from '../../src/services/auth-register.service.js';
import { injectSsrIntoRootDiv } from '../../src/services/auth-ui.service.js';
import { readSmsNumber } from '../../src/services/billing-sms-number.service.js';
import type { VerifiedBillingAppKey } from '../../src/services/billing-app-key.service.js';
import { exchangeConfidentialChainedAccessToken } from '../../src/services/confidential-chained-token-exchange.service.js';
import { formatFromHeader } from '../../src/services/email.providers.js';
import { runAnniversarySeatCycle } from '../../src/services/billing-anniversary-seat-scheduler.service.js';
import { verifyLoginCode } from '../../src/services/login-code.service.js';
import { assertOrgAccessPolicy } from '../../src/services/org-sso-policy.service.js';
import { validateDraftSignatureStorageKey } from '../../src/services/signature-storage.service.js';
import { cleanInviteDisplayName } from '../../src/services/team-invite-copy.js';
import { createMemberInvite } from '../../src/services/team-invite.service.member.js';
import { createTeam } from '../../src/services/team.service.teams.js';
import { testUiTheme } from '../helpers/test-config.js';

const BASE_ENV = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: 3000,
  PUBLIC_BASE_URL: 'https://auth.example.com',
  LOG_LEVEL: 'info',
  SHARED_SECRET: 'test-shared-secret-with-enough-length',
  AUTH_SERVICE_IDENTIFIER: 'uoa-auth-service',
  DATABASE_URL: 'postgres://example.invalid/db',
  ACCESS_TOKEN_TTL: '30m',
  LOG_RETENTION_DAYS: 90,
  AI_TRANSLATION_PROVIDER: 'disabled',
  OPENAI_API_KEY: undefined,
  OPENAI_MODEL: undefined,
} as unknown as Env;

function makeConfig(overrides?: Partial<ClientConfig>): ClientConfig {
  return {
    domain: 'client.example.com',
    redirect_urls: ['https://client.example.com/oauth/callback'],
    enabled_auth_methods: ['email_password'],
    ui_theme: testUiTheme(),
    language_config: 'en',
    user_scope: 'global',
    allow_registration: true,
    registration_mode: 'password_required',
    '2fa_enabled': false,
    debug_enabled: false,
    org_features: {
      enabled: true,
      groups_enabled: false,
      max_teams_per_org: 100,
      max_groups_per_org: 20,
      max_members_per_org: 1000,
      max_members_per_team: 200,
      max_members_per_group: 500,
      max_team_memberships_per_user: 50,
      org_roles: ['owner', 'admin', 'member'],
      member_invitable_team_roles: ['member'],
    },
    ...overrides,
  } as ClientConfig;
}

describe('security audit regressions (2026-12-20)', () => {
  it('keeps replacement patterns literal when injecting SSR HTML into root div', () => {
    const base = '<!doctype html><html><body><div id="root"></div><script>ok()</script></body></html>';
    const payload = `<p>$& $\` $' $$1</p>`;
    const rendered = injectSsrIntoRootDiv(base, payload);
    expect(rendered).toBe(
      `<!doctype html><html><body><div id="root">${payload}</div><script>ok()</script></body></html>`,
    );
  });

  it('blocks registration bypasses via requestAccess or disabled email auth methods', async () => {
    const verificationCreate = vi.fn();
    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      verificationToken: { create: verificationCreate },
    } as unknown as PrismaClient;
    const sendEmail = vi.fn();
    const deps = {
      env: BASE_ENV,
      prisma,
      consumeAccountFlowTimingBudget: vi.fn().mockResolvedValue(undefined),
      isPrincipalBannedForRegistration: vi.fn().mockResolvedValue(false),
      sendVerifyEmailSetPasswordEmail: sendEmail,
      sendVerifyEmailEmail: sendEmail,
      sendLoginLinkEmail: sendEmail,
    };

    const closedReg = await requestRegistrationInstructions(
      {
        email: 'outsider@other.test',
        config: makeConfig({ allow_registration: false }),
        configUrl: 'https://client.example.com/auth-config',
        requestAccess: true,
      },
      deps,
    );
    expect(closedReg).toEqual({ status: 'sent', delivery: 'blocked' });

    const domainLocked = await requestRegistrationInstructions(
      {
        email: 'outsider@other.test',
        config: makeConfig({
          allowed_registration_domains: ['company.test'],
          access_requests: { enabled: false, notify_org_roles: ['owner', 'admin'] },
        }),
        configUrl: 'https://client.example.com/auth-config',
        requestAccess: true,
      },
      deps,
    );
    expect(domainLocked).toEqual({ status: 'sent', delivery: 'blocked' });

    const googleOnly = await requestRegistrationInstructions(
      {
        email: 'user@company.test',
        config: makeConfig({ enabled_auth_methods: ['google'] }),
        configUrl: 'https://client.example.com/auth-config',
      },
      deps,
    );
    expect(googleOnly).toEqual({ status: 'sent', delivery: 'blocked' });
    expect(verificationCreate).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('commits failed login-code attemptCount inside $transaction instead of rolling back', async () => {
    let committed = false;
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findFirst = vi.fn().mockResolvedValue({
      id: 'tok-1',
      tokenHash: 'expected-hash',
      userId: 'user-1',
      userKey: 'jane@example.com',
      tokenVersion: 0,
      expiresAt: new Date('2026-03-01T00:10:00.000Z'),
    });
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      user: { findUnique: vi.fn().mockResolvedValue({ id: 'user-1', tokenVersion: 0, userKey: 'jane@example.com', lifecycleStatus: 'ACTIVE' }) },
      verificationToken: { findFirst, updateMany },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
        const result = await fn(tx);
        committed = true;
        return result;
      }),
    } as unknown as PrismaClient;

    await expect(
      verifyLoginCode(
        {
          email: 'jane@example.com',
          config: makeConfig(),
          configUrl: 'https://client.example.com/auth-config',
          code: '000000',
        },
        {
          env: BASE_ENV,
          prisma,
          now: () => new Date('2026-03-01T00:05:00.000Z'),
          hashEmailToken: () => 'wrong-hash',
        },
      ),
    ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORIZED' });

    expect(committed).toBe(true);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ configUrl: 'https://client.example.com/auth-config' }),
      }),
    );
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { attemptCount: { increment: 1 } } }),
    );
  });

  it('blocks an SSO-backed all_teams agent grant from pivoting into another org even when enforcement is off', async () => {
    const db = {
      user: { findUnique: vi.fn() },
      orgSsoPolicy: { findUnique: vi.fn().mockResolvedValue({ enforcement: 'off' }) },
      organisationEmailDomain: { findFirst: vi.fn() },
      sessionAssurance: { findUnique: vi.fn() },
    };

    await expect(
      assertOrgAccessPolicy(
        {
          userId: 'user-1',
          domain: 'api.nessie.works',
          orgId: 'org-b',
          agentGrant: {
            subjectId: 'user-1',
            sourceDomain: 'api.nessie.works',
            method: 'sso',
            orgId: 'org-a',
            teamId: 'team-a',
            allTeams: true,
          } as Parameters<typeof assertOrgAccessPolicy>[0]['agentGrant'],
        },
        db as unknown as Parameters<typeof assertOrgAccessPolicy>[1],
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'SSO_TEAM_REAUTH_REQUIRED' });
    expect(db.orgSsoPolicy.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['agent_connection', { grant_id: 'ag-1' }],
    ['job_authorization', { grant_id: 'jg-1' }],
  ])('rejects chained token exchange for %s tokens', async (claimKey, claimValue) => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k-test', alg: 'RS256', use: 'sig' };
    const now = Math.floor(Date.now() / 1000);
    const subjectToken = await new SignJWT({
      sub: 'user-1',
      tv: 0,
      email: 'user@example.com',
      source_domain: 'api.nessie.works',
      azp: 'api.nessie.works',
      product: 'deeptest',
      scope: 'ai:invoke',
      jti: 'jti-1',
      active: { orgId: 'org-1', teamId: 'team-1' },
      org: { org_id: 'org-1', org_role: 'member', teams: ['team-1'], team_roles: { 'team-1': 'member' } },
      [claimKey]: claimValue,
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'k-test' })
      .setIssuer('https://auth.example.com')
      .setAudience('https://api.deeptest.works')
      .setIssuedAt(now - 5)
      .setExpirationTime(now + 60)
      .sign(privateKey);

    process.env.PUBLIC_BASE_URL = 'https://auth.example.com';
    await expect(
      exchangeConfidentialChainedAccessToken(
        {
          authenticatedClientDomainId: 'cd-1',
          subjectToken,
          product: 'nextprod',
          resource: 'https://api.nextprod.works',
          scope: 'ai:invoke',
          config: makeConfig({ domain: 'api.deeptest.works' }),
        },
        {
          now: () => now,
          getAccessTokenJwks: async () => ({ keys: [jwk] }),
          prisma: {
            $queryRaw: vi.fn().mockResolvedValue([{ denied: false, bootstrap_closed: false }]),
            orgSsoPolicy: { findUnique: vi.fn().mockResolvedValue(null) },
          } as unknown as PrismaClient,
        },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'TOKEN_EXCHANGE_DELEGATION_NOT_ALLOWED' });
  });

  it('prevents non-manager members from revoking or replacing an admin actionable invite', async () => {
    const updateMany = vi.fn();
    const create = vi.fn();
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      organisation: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'org-1',
          domain: 'client.example.com',
          name: 'Acme',
          slug: 'acme',
          ownerId: 'owner-1',
          memberInvites: 'allowed',
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      team: { findFirst: vi.fn().mockResolvedValue({ id: 'team-1', name: 'Core Team' }) },
      orgMember: { findFirst: vi.fn().mockResolvedValue({ id: 'om-1', orgId: 'org-1', userId: 'member-1', role: 'member' }) },
      teamMember: { findFirst: vi.fn().mockResolvedValue({ id: 'tm-1', teamId: 'team-1', userId: 'member-1', teamRole: 'member' }) },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      teamInvite: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'inv-admin',
          approvalStatus: 'NOT_REQUIRED',
          invitedByUserId: 'admin-1',
          teamRole: 'admin',
          acceptedAt: null,
          declinedAt: null,
          revokedAt: null,
          expiresAt: null,
        }),
        updateMany,
        create,
      },
    } as unknown as Parameters<typeof createMemberInvite>[1] extends { prisma?: infer P } ? P : never;

    const result = await createMemberInvite(
      {
        orgId: 'org-1',
        teamId: 'team-1',
        domain: 'client.example.com',
        actorUserId: 'member-1',
        invite: { email: 'target@example.com' },
        config: makeConfig(),
        configUrl: 'https://client.example.com/auth-config',
      },
      { env: BASE_ENV, prisma, now: () => new Date('2026-04-01T00:00:00.000Z') },
    );

    expect(result).toEqual({ status: 'ok' });
    expect(updateMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects cross-organisation SMS number reads before touching quotes or Stripe', async () => {
    const quoteLookup = vi.fn();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'key-1' }]),
      billingAppKey: { findFirst: vi.fn().mockResolvedValue({ id: 'key-1' }) },
      billingSmsNumberResource: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'res-1',
          serviceId: 'svc-1',
          orgId: 'org-owner',
          quoteId: 'quote-1',
          state: 'payment_pending',
        }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
      billingSmsQuote: { findUniqueOrThrow: quoteLookup },
    } as unknown as PrismaClient;
    const stripe = { accounts: { retrieve: vi.fn() } } as unknown as Stripe;

    await expect(
      readSmsNumber(
        {
          product: 'nessie',
          resource_id: 'res-1',
          expectedOrganisationId: 'org-other',
          credential: {
            id: 'key-1',
            service: { id: 'svc-1', identifier: 'nessie' },
          } as unknown as VerifiedBillingAppKey,
        },
        { prisma, stripe, provider: {} as never },
      ),
    ).rejects.toMatchObject({ statusCode: 404, message: 'BILLING_SMS_RESOURCE_NOT_FOUND' });

    expect(quoteLookup).not.toHaveBeenCalled();
    expect(stripe.accounts.retrieve).not.toHaveBeenCalled();
  });

  it('restricts signature draft deletion keys to draft/source prefixes only', () => {
    expect(validateDraftSignatureStorageKey('sources/acme.com/agr-1/v1.pdf')).toBe(
      'sources/acme.com/agr-1/v1.pdf',
    );
    expect(validateDraftSignatureStorageKey('drafts/acme.com/agr-1/v1.pdf')).toBe(
      'drafts/acme.com/agr-1/v1.pdf',
    );
    for (const forbidden of [
      'receipts/acme.com/sig-1.pdf',
      'signed/acme.com/agr-1/final.pdf',
      'evidence/acme.com/agr-1/audit.pdf',
    ]) {
      expect(() => validateDraftSignatureStorageKey(forbidden)).toThrowError(
        'INVALID_SIGNATURE_STORAGE_KEY',
      );
    }
  });

  it('strips control and bidi-override characters from email From headers and invite names', () => {
    const malicious = 'Alice\r\nBcc: evil@attacker.test\u202EAdmin\u2066';
    const cleaned = cleanInviteDisplayName(malicious);
    expect(cleaned).toBe('Alice Bcc: evil@attacker.test Admin');
    expect(cleaned).not.toMatch(/[\r\n\u202E\u2066]/);

    const header = formatFromHeader('noreply@example.com', malicious);
    expect(header).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <noreply@example\.com>$/);
    const encoded = header.slice('=?UTF-8?B?'.length, header.indexOf('?='));
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    expect(decoded).toBe('Alice Bcc: evil@attacker.test Admin');
  });

  it('aligns email-code-only registration issuance with verify-email consumption', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'vt-1' });
    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      verificationToken: { create },
    } as unknown as PrismaClient;
    const sendVerify = vi.fn().mockResolvedValue(undefined);
    const deps = {
      env: BASE_ENV,
      prisma,
      consumeAccountFlowTimingBudget: vi.fn().mockResolvedValue(undefined),
      isPrincipalBannedForRegistration: vi.fn().mockResolvedValue(false),
      sendVerifyEmailSetPasswordEmail: sendVerify,
      sendVerifyEmailEmail: sendVerify,
    };

    const blocked = await requestRegistrationInstructions(
      {
        email: 'new@company.test',
        config: makeConfig({
          enabled_auth_methods: ['google'],
          registration_mode: 'password_required',
          login_flow: { email_code_enabled: true, team_selection: 'auto' },
        }),
        configUrl: 'https://client.example.com/auth-config',
      },
      deps,
    );
    expect(blocked).toEqual({ status: 'sent', delivery: 'blocked' });
    expect(create).not.toHaveBeenCalled();

    const allowed = await requestRegistrationInstructions(
      {
        email: 'new@company.test',
        config: makeConfig({
          enabled_auth_methods: ['google'],
          registration_mode: 'passwordless',
          login_flow: { email_code_enabled: true, team_selection: 'auto' },
        }),
        configUrl: 'https://client.example.com/auth-config',
      },
      deps,
    );
    expect(allowed).toEqual({ status: 'sent', delivery: 'verification_sent' });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'VERIFY_EMAIL' }) }),
    );
  });

  it('assigns isDefault when archived teams cleared default, but preserves a disabled default team', async () => {
    const create = vi.fn().mockResolvedValue({
      id: 'team-2', orgId: 'org-1', groupId: null, name: 'Recovery', slug: 'recovery',
      description: null, isDefault: true, joinPolicy: 'INVITE_ONLY', iconUrl: null,
      createdAt: new Date(), updatedAt: new Date(),
    });
    const count = vi.fn()
      .mockResolvedValueOnce(1) // 1 archived team counted toward quota
      .mockResolvedValueOnce(0) // 0 non-deleted teams with isDefault: true
      .mockResolvedValueOnce(1) // 1 disabled default team counted toward quota
      .mockResolvedValueOnce(1); // 1 non-deleted (disabled) team with isDefault: true
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'org-1', isDefault: false }]),
      organisation: { findFirst: vi.fn().mockResolvedValue({ id: 'org-1', domain: 'client.example.com', ownerId: 'owner-1' }) },
      orgMember: { findFirst: vi.fn().mockResolvedValue({ id: 'om-1', orgId: 'org-1', userId: 'owner-1', role: 'owner' }) },
      team: { count, findFirst: vi.fn().mockResolvedValue(null), create },
      teamMember: { upsert: vi.fn() },
    };
    const prisma = {
      ...tx,
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    await createTeam(
      { orgId: 'org-1', domain: 'client.example.com', actorUserId: 'owner-1', name: 'Recovery', config: makeConfig() },
      { env: BASE_ENV, prisma: prisma as never },
    );
    expect(create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: expect.objectContaining({ isDefault: true }) }),
    );
    expect(count).toHaveBeenNthCalledWith(2, {
      where: { orgId: 'org-1', lifecycleStatus: { not: 'DELETED' }, isDefault: true },
    });

    await createTeam(
      { orgId: 'org-1', domain: 'client.example.com', actorUserId: 'owner-1', name: 'Secondary', config: makeConfig() },
      { env: BASE_ENV, prisma: prisma as never },
    );
    expect(create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: expect.objectContaining({ isDefault: false }) }),
    );
  });

  it('logs sanitized per-account errors in anniversary seat scheduler without halting other accounts', async () => {
    const log = { error: vi.fn() };
    const prisma = {
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ account_id: 'acct-bad' }]),
      billingStripeAccount: {
        findMany: vi.fn().mockResolvedValue([{ id: 'acct-bad', stripeAccountId: 'acct_123', livemode: true }]),
      },
    } as unknown as PrismaClient;

    await expect(runAnniversarySeatCycle({ prisma, log })).resolves.toBe(0);
    expect(log.error).toHaveBeenCalledWith(
      { accountId: 'acct-bad' },
      'Automatic seat collection failed for Stripe account',
    );
  });
});
