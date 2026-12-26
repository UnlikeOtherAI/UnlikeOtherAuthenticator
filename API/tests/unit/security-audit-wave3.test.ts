import { BillingAppKeyPurpose } from '@prisma/client';
import { generateKeyPairSync } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wave3Mocks = vi.hoisted(() => ({
  configJwt: null as string | null,
  adminDb: null as unknown,
  domainAuth: null as { clientId: string; clientDomainId: string; domain: string; hashPrefix: string } | null,
}));

vi.mock('../../src/services/config-jwt-source.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/config-jwt-source.service.js')>();
  return {
    ...actual,
    readConfigJwtFromTrustedSource: async (url: string) =>
      wave3Mocks.configJwt ?? actual.readConfigJwtFromTrustedSource(url),
  };
});

vi.mock('../../src/services/domain-secret.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/domain-secret.service.js')>();
  return {
    ...actual,
    verifyDomainAuthToken: async (params: Parameters<typeof actual.verifyDomainAuthToken>[0]) =>
      wave3Mocks.domainAuth ?? actual.verifyDomainAuthToken(params),
  };
});

vi.mock('../../src/db/prisma.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/prisma.js')>();
  return {
    ...actual,
    getAdminPrisma: () => (wave3Mocks.adminDb ?? actual.getAdminPrisma()) as ReturnType<typeof actual.getAdminPrisma>,
  };
});

import { createApp } from '../../src/app.js';
import { ACCESS_TOKEN_AUDIENCE } from '../../src/config/constants.js';
import {
  deleteCreditBudget,
  putCreditBudget,
} from '../../src/services/billing-credit-budget-management.service.js';
import { validateConfigFields } from '../../src/services/config.service.js';
import {
  askOrgContractSigner,
  getOrgContractStatus,
  signOrgContract,
} from '../../src/services/org-contract.service.js';
import { verifyPendingRegistrationLink } from '../../src/services/pending-registration.service.js';
import { createRefreshTokenRotationPolicyGuard } from '../../src/services/refresh-token-rotation-policy.service.js';
import {
  registrationCookieName,
  registrationDigest,
} from '../../src/services/registration-credentials.js';
import { createClientId } from '../../src/utils/hash.js';
import {
  baseClientConfigPayload,
  createTestConfigFetchHandler,
  signTestConfigJwt,
} from '../helpers/test-config.js';

describe('Group B Wave 3 security hardening', () => {
  const savedEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    SHARED_SECRET: process.env.SHARED_SECRET,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
    BILLING_ACTOR_AUDIENCE_MODE: process.env.BILLING_ACTOR_AUDIENCE_MODE,
    ORG_ACCESS_REQUESTS_BACKEND_MODE: process.env.ORG_ACCESS_REQUESTS_BACKEND_MODE,
    AUTH_SERVICE_IDENTIFIER: process.env.AUTH_SERVICE_IDENTIFIER,
  };

  beforeEach(() => {
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
    process.env.PUBLIC_BASE_URL = 'https://auth.example.com';
    process.env.AUTH_SERVICE_IDENTIFIER = 'uoa-auth-service';
    Reflect.deleteProperty(process.env, 'BILLING_ACTOR_AUDIENCE_MODE');
    Reflect.deleteProperty(process.env, 'ORG_ACCESS_REQUESTS_BACKEND_MODE');
  });

  afterEach(() => {
    wave3Mocks.configJwt = null;
    wave3Mocks.adminDb = null;
    wave3Mocks.domainAuth = null;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('AUTH-1: createRefreshTokenRotationPolicyGuard rejects unverified 2FA sessions with INVALID_REFRESH_TOKEN when requested by ordinary refresh', async () => {
    const config = validateConfigFields(
      baseClientConfigPayload({
        domain: 'client.example.com',
        '2fa_enabled': true,
      }),
    );
    const prisma = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      clientDomain: { findUnique: vi.fn().mockResolvedValue(null) },
      organisation: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'u-1',
          email: 'user@example.com',
          lifecycleStatus: 'ACTIVE',
          accountExpiresAt: null,
          twoFaEnabled: true,
          domainRoles: [],
          orgMembers: [],
        }),
      },
      ban: { findMany: vi.fn().mockResolvedValue([]) },
      domainSignatureSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as never;

    const guard = createRefreshTokenRotationPolicyGuard({
      prisma,
      validateSource: false,
      twoFa: { config, error: 'INVALID_REFRESH_TOKEN' },
    });

    await expect(
      guard({
        userId: 'u-1',
        domain: 'client.example.com',
        orgId: null,
        teamId: null,
        twoFaCompleted: false,
      }),
    ).rejects.toMatchObject({ statusCode: 401, message: 'INVALID_REFRESH_TOKEN' });

    await expect(
      guard({
        userId: 'u-1',
        domain: 'client.example.com',
        orgId: null,
        teamId: null,
        twoFaCompleted: true,
      }),
    ).resolves.toBeUndefined();
  });

  it('OPUS-W1: verifyPendingRegistrationLink holds browserAuthorizedAt on cross-device LOGIN_LINK but grants it on same-browser or new-user link', async () => {
    const regId = 'reg-login-link-1';
    const browserSecret = 'browser-secret-value';
    const linkToken = 'link-secret-value';
    const cookieName = registrationCookieName(regId);

    const makeRow = () => ({
      id: regId,
      domain: 'client.example.com',
      credentialHash: registrationDigest('browser', browserSecret),
      linkHash: registrationDigest('link', linkToken),
      codeHash: 'code-hash',
      completionHash: 'comp-hash',
      contextHash: 'ctx-hash',
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 0,
      emailVerifiedAt: null,
      browserAuthorizedAt: null,
      linkUsedAt: null,
    });

    const runCase = async (params: {
      tokenType: 'LOGIN_LINK' | 'VERIFY_EMAIL_SET_PASSWORD';
      userId: string | null;
      cookies?: Record<string, string | undefined>;
    }) => {
      const updates: Array<Record<string, unknown>> = [];
      const row = makeRow();
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ lockResult: '' }]),
        pendingRegistration: {
          findUnique: vi.fn().mockResolvedValue(row),
          update: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
            updates.push(data);
            return row;
          }),
        },
        verificationToken: {
          findUnique: vi.fn().mockResolvedValue({ type: params.tokenType, userId: params.userId }),
        },
      };
      const prisma = {
        pendingRegistration: { findUnique: vi.fn().mockResolvedValue(row) },
        authFunnelDailyCount: { upsert: vi.fn().mockResolvedValue({}) },
        $transaction: vi.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)),
      } as never;

      await verifyPendingRegistrationLink(linkToken, prisma, params.cookies);
      return updates[0];
    };

    const crossDeviceLogin = await runCase({ tokenType: 'LOGIN_LINK', userId: 'u-existing', cookies: {} });
    expect(crossDeviceLogin?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(crossDeviceLogin?.browserAuthorizedAt).toBeNull();

    const sameBrowserLogin = await runCase({
      tokenType: 'LOGIN_LINK',
      userId: 'u-existing',
      cookies: { [cookieName]: browserSecret },
    });
    expect(sameBrowserLogin?.browserAuthorizedAt).toBeInstanceOf(Date);

    const crossDeviceNewSignup = await runCase({
      tokenType: 'VERIFY_EMAIL_SET_PASSWORD',
      userId: null,
      cookies: {},
    });
    expect(crossDeviceNewSignup?.browserAuthorizedAt).toBeInstanceOf(Date);
  });

  it('RBAC-3: org contract signing and signer delegation require org-scope organisation.manage and surface viewer_can_sign', async () => {
    const makePrisma = (callerRole: string, targetRole = 'member') => ({
      organisation: { findUnique: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Acme', lifecycleStatus: 'ACTIVE' }) },
      orgMember: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { orgId_userId: { userId: string } } }) => {
          const uid = where.orgId_userId.userId;
          if (uid === 'u-caller') return Promise.resolve({ status: 'ACTIVE', role: callerRole });
          if (uid === 'u-target') return Promise.resolve({ status: 'ACTIVE', role: targetRole });
          return Promise.resolve(null);
        }),
      },
      user: { findUnique: vi.fn().mockResolvedValue({ name: 'User', email: 'u@example.com' }) },
      userIdentityVerification: { findUnique: vi.fn().mockResolvedValue(null) },
      organisationContractSignature: { findFirst: vi.fn().mockResolvedValue(null) },
      organisationContractSignRequest: { findFirst: vi.fn().mockResolvedValue(null) },
    }) as never;

    const memberStatus = await getOrgContractStatus(
      { orgId: 'org-1', contractKey: 'deeptest_authorization', callerUserId: 'u-caller' },
      { prisma: makePrisma('member') },
    );
    expect(memberStatus.viewer_can_sign).toBe(false);

    const adminStatus = await getOrgContractStatus(
      { orgId: 'org-1', contractKey: 'deeptest_authorization', callerUserId: 'u-caller' },
      { prisma: makePrisma('admin') },
    );
    expect(adminStatus.viewer_can_sign).toBe(true);

    await expect(
      signOrgContract(
        {
          orgId: 'org-1',
          contractKey: 'deeptest_authorization',
          callerUserId: 'u-caller',
          signerRole: 'Staff',
          contractVersion: '1.0',
          authorityDeclared: true,
          scopeDeclared: true,
        },
        { prisma: makePrisma('member') },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'ACCESS_DENIED' });

    await expect(
      askOrgContractSigner(
        { orgId: 'org-1', contractKey: 'deeptest_authorization', callerUserId: 'u-caller', targetUserId: 'u-target' },
        { prisma: makePrisma('member', 'member') },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'ACCESS_DENIED' });
  });

  it('APP-1: /apps/startup ignores unauthenticated or mismatched userId/teamId and honors verified matching X-UOA-Access-Token', async () => {
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    const domain = 'app.example.com';
    const configUrl = `https://${domain}/auth-config`;
    const jwt = await signTestConfigJwt(
      baseClientConfigPayload({
        domain,
        redirect_urls: [`https://${domain}/oauth/callback`],
      }),
    );
    vi.stubGlobal('fetch', vi.fn(await createTestConfigFetchHandler(jwt)));
    wave3Mocks.configJwt = jwt;

    const appRow = {
      id: 'app-1',
      orgId: 'org-1',
      identifier: 'my-app',
      domains: [domain],
      active: true,
      featureFlagsEnabled: true,
      roleFlagMatrixEnabled: false,
      storeUrl: null,
    };
    const adminDb = {
      clientDomain: { findUnique: vi.fn().mockResolvedValue(null) },
      app: { findMany: vi.fn().mockResolvedValue([appRow]) },
      featureFlagDefinition: {
        findMany: vi.fn().mockResolvedValue([{ key: 'beta', defaultState: false }]),
      },
      featureFlagRoleValue: { findMany: vi.fn().mockResolvedValue([]) },
      featureFlagUserOverride: {
        findMany: vi.fn().mockImplementation(({ where }: { where: { userId: string } }) =>
          Promise.resolve(where.userId === 'u-victim' ? [{ flagKey: 'beta', value: true }] : []),
        ),
      },
      killSwitchEntry: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'ks-1',
            appId: 'app-1',
            type: 'maintenance',
            platform: 'both',
            versionField: 'versionName',
            versionScheme: 'semver',
            operator: 'eq',
            versionValue: '1.0.0',
            versionMax: null,
            active: false,
            activateAt: null,
            deactivateAt: null,
            priority: 10,
            testUserIds: ['u-victim'],
            titleKey: null,
            title: 'Test Kill',
            messageKey: null,
            message: 'Test',
            primaryButtonKey: null,
            primaryButton: null,
            secondaryButtonKey: null,
            secondaryButton: null,
            storeUrl: null,
            latestVersion: null,
            cacheTtl: 60,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'u-victim',
          lifecycleStatus: 'ACTIVE',
          accountExpiresAt: null,
          tokenVersion: 0,
        }),
      },
      organisation: { findUnique: vi.fn().mockResolvedValue({ id: 'org-1', lifecycleStatus: 'ACTIVE' }) },
      team: { findUnique: vi.fn().mockResolvedValue({ id: 't-1', lifecycleStatus: 'ACTIVE' }) },
      orgMember: { findUnique: vi.fn().mockResolvedValue({ role: 'member', status: 'ACTIVE' }) },
      teamMember: { findMany: vi.fn().mockResolvedValue([{ teamId: 't-1', teamRole: 'member', createdAt: new Date() }]) },
      productErasureParticipation: { findUnique: vi.fn().mockResolvedValue(null) },
      enterpriseProductReadiness: { findUnique: vi.fn().mockResolvedValue(null) },
      orgSsoPolicy: { findUnique: vi.fn().mockResolvedValue(null) },
    };

    const app = await createApp();
    wave3Mocks.adminDb = adminDb;
    app.addHook('onRequest', async (request) => {
      request.adminDb = adminDb as never;
    });
    process.env.DATABASE_URL = 'postgres://test-unused';
    try {
      const url = `/apps/startup?config_url=${encodeURIComponent(configUrl)}&appIdentifier=my-app&platform=web&userId=u-victim`;

      // Unauthenticated request with spoofed ?userId= receives anonymous defaults only.
      const anonRes = await app.inject({ method: 'GET', url });
      expect(anonRes.statusCode, anonRes.body).toBe(200);
      expect(anonRes.json().flags).toEqual({ beta: false });
      expect(anonRes.json().killSwitch).toBeNull();
      expect(anonRes.headers['cache-control']).toBe('private, no-store');

      // Token for another user does not match ?userId=u-victim -> anonymous defaults only.
      const signUserToken = (userId: string, email: string) =>
        new SignJWT({
          email,
          domain,
          client_id: createClientId(domain, process.env.SHARED_SECRET!),
          role: 'user',
          tv: 0,
        })
          .setProtectedHeader({ alg: 'HS256' })
          .setIssuer(process.env.AUTH_SERVICE_IDENTIFIER!)
          .setAudience(ACCESS_TOKEN_AUDIENCE)
          .setSubject(userId)
          .setIssuedAt()
          .setExpirationTime('15m')
          .sign(new TextEncoder().encode(process.env.SHARED_SECRET!));

      const otherToken = await signUserToken('u-other', 'other@example.com');
      const mismatchRes = await app.inject({
        method: 'GET',
        url,
        headers: { 'x-uoa-access-token': otherToken },
      });
      expect(mismatchRes.statusCode, mismatchRes.body).toBe(200);
      expect(mismatchRes.json().flags).toEqual({ beta: false });
      expect(mismatchRes.json().killSwitch).toBeNull();

      // Verified token for u-victim on the matching domain applies overrides and kill-switch test targeting.
      const victimToken = await signUserToken('u-victim', 'victim@example.com');
      const authedRes = await app.inject({
        method: 'GET',
        url,
        headers: { 'x-uoa-access-token': victimToken },
      });
      expect(authedRes.statusCode, authedRes.body).toBe(200);
      expect(authedRes.json().flags).toEqual({ beta: true });
      expect(authedRes.json().killSwitch?.id).toBe('ks-1');
    } finally {
      await app.close();
    }
  });

  it('AUTH-1-RBAC: access-request routes warn under default mode and enforce requireOrgBackendOnly under enforce mode', async () => {
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    const domain = 'org-access.example.com';
    const configUrl = `https://${domain}/auth-config`;
    const jwt = await signTestConfigJwt(
      baseClientConfigPayload({
        domain,
        redirect_urls: [`https://${domain}/oauth/callback`],
        org_features: { enabled: true, backend_org_management: false },
        access_requests: {
          enabled: true,
          target_org_id: 'org-1',
          target_team_id: 'team-1',
        },
      }),
    );
    vi.stubGlobal('fetch', vi.fn(await createTestConfigFetchHandler(jwt)));
    wave3Mocks.configJwt = jwt;
    wave3Mocks.domainAuth = {
      clientId: 'cid-1',
      clientDomainId: 'cd-1',
      domain,
      hashPrefix: 'abcdef',
    };

    const app = await createApp();
    let tenantTxCalls = 0;
    app.addHook('onRequest', async (request) => {
      request.withTenantTx = (async (fn: (tx: unknown) => unknown) => {
        tenantTxCalls += 1;
        process.env.DATABASE_URL = 'postgres://test-unused';
        try {
          return await fn({
            organisation: {
              findFirst: vi.fn().mockResolvedValue({
                id: 'org-1',
                domain,
                name: 'Acme',
                slug: 'acme',
                ownerId: 'u-owner',
                lifecycleStatus: 'ACTIVE',
                createdAt: new Date(),
                updatedAt: new Date(),
              }),
            },
            team: { findFirst: vi.fn().mockResolvedValue({ id: 'team-1' }) },
            accessRequest: { findMany: vi.fn().mockResolvedValue([]) },
          });
        } finally {
          Reflect.deleteProperty(process.env, 'DATABASE_URL');
        }
      }) as never;
    });
    const domainSecret = createClientId(domain, process.env.SHARED_SECRET!);
    const url = `/org/organisations/org-1/teams/team-1/access-requests?domain=${domain}&config_url=${encodeURIComponent(configUrl)}`;
    try {
      // Default mode = warn: logs and allows legacy callers without backend_org_management.
      const warnRes = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${domainSecret}` },
      });
      expect(warnRes.statusCode, warnRes.body).toBe(200);
      expect(tenantTxCalls).toBe(1);

      // Enforce mode: rejects missing backend_org_management with 401 MISSING_ACCESS_TOKEN.
      process.env.ORG_ACCESS_REQUESTS_BACKEND_MODE = 'enforce';
      const enforceNoBackendRes = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${domainSecret}` },
      });
      expect(enforceNoBackendRes.statusCode).toBe(401);
      expect(tenantTxCalls).toBe(1);

      // Enforce mode: rejects forwarded X-UOA-Access-Token with 401 ACCESS_TOKEN_NOT_ALLOWED.
      const enforceForwardedRes = await app.inject({
        method: 'GET',
        url,
        headers: {
          authorization: `Bearer ${domainSecret}`,
          'x-uoa-access-token': 'some-forwarded-token',
        },
      });
      expect(enforceForwardedRes.statusCode).toBe(401);
      expect(tenantTxCalls).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('BILL-2: credit-budget mutations enforce signed budget_request on mismatch in both modes and require it under enforce mode', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = {
      ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'k-budget-wave3',
      alg: 'RS256',
      use: 'sig',
    };
    const now = Math.floor(Date.now() / 1000);
    const signActor = (extra: Record<string, unknown>) =>
      new SignJWT({
        product: 'deepwater',
        organisation_id: 'org-1',
        team_id: 'team-1',
        tv: 0,
        ...extra,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k-budget-wave3', typ: 'uoa-actor+jwt' })
        .setIssuer('https://app.example.com')
        .setAudience('https://auth.example.com/billing/v1/credit-budgets')
        .setSubject('usr-owner')
        .setJti('jti-budget-wave3')
        .setIssuedAt(now)
        .setExpirationTime(now + 45)
        .sign(privateKey);

    const credential = {
      id: 'app-key-1',
      purpose: BillingAppKeyPurpose.CUSTOMER_LIFECYCLE,
      actorIssuer: 'https://app.example.com',
      actorAudience: 'https://auth.example.com/billing/v1/effective-tariff',
      actorKeyId: 'k-budget-wave3',
      actorPublicJwk: publicJwk,
      service: { id: 'svc-1', identifier: 'deepwater' },
    } as never;

    const basePrisma = () => ({
      user: {
        findFirst: vi.fn().mockResolvedValue({ id: 'usr-owner' }),
        findUnique: vi.fn().mockResolvedValue({ id: 'usr-owner', name: 'Owner' }),
      },
      organisation: { findUnique: vi.fn().mockResolvedValue({ id: 'org-1', lifecycleStatus: 'ACTIVE' }) },
      orgMember: {
        findUnique: vi.fn().mockResolvedValue({
          status: 'ACTIVE',
          role: 'owner',
          org: { ownerId: 'usr-owner', lifecycleStatus: 'ACTIVE' },
        }),
      },
      team: {
        findUnique: vi.fn().mockResolvedValue({ id: 'team-1', orgId: 'org-1', lifecycleStatus: 'ACTIVE' }),
        findFirst: vi.fn().mockResolvedValue({ id: 'team-1' }),
      },
      teamMember: { findUnique: vi.fn().mockResolvedValue({ status: 'ACTIVE', teamRole: 'admin' }) },
      billingCreditBudgetPolicy: { findUnique: vi.fn().mockResolvedValue(null) },
      enterpriseProductReadiness: { findUnique: vi.fn().mockResolvedValue(null) },
      orgSsoPolicy: { findUnique: vi.fn().mockResolvedValue(null) },
    }) as never;

    const requestSubject = {
      product: 'deepwater',
      organisationId: 'org-1',
      teamId: 'team-1',
      userId: 'usr-owner',
    };

    const putPayload = {
      product: 'deepwater',
      organization_id: 'org-1',
      team_id: 'team-1',
      scope_type: 'team' as const,
      scope_id: 'team-1',
      period: 'monthly' as const,
      mode: 'enforce' as const,
      limit_credits: '100',
      warn_threshold_percent: 80,
      block_humans_when_over: false,
      degrade_model: null,
      degrade_provider: null,
      expected_version: null,
    };

    // Even in default warn mode, a mismatched budget_request (or cross-method PUT->DELETE replay) is rejected immediately.
    const wrongLimitToken = await signActor({
      budget_request: { method: 'PUT', ...putPayload, limit_credits: '999999' },
    });
    await expect(
      putCreditBudget(
        { credential, actorToken: wrongLimitToken, request: requestSubject },
        putPayload,
        { prisma: basePrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'BUDGET_REQUEST_MISMATCH' });

    const putTokenForDelete = await signActor({
      budget_request: { method: 'PUT', ...putPayload },
    });
    await expect(
      deleteCreditBudget(
        { credential, actorToken: putTokenForDelete, request: requestSubject },
        'pol-1',
        2,
        { prisma: basePrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'BUDGET_REQUEST_MISMATCH' });

    // Under enforce mode, omitting budget_request (e.g. replaying a GET list assertion) is refused with 403.
    process.env.BILLING_ACTOR_AUDIENCE_MODE = 'enforce';
    const getStyleToken = await signActor({});
    await expect(
      putCreditBudget(
        { credential, actorToken: getStyleToken, request: requestSubject },
        putPayload,
        { prisma: basePrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'BUDGET_REQUEST_CLAIM_REQUIRED' });
    await expect(
      deleteCreditBudget(
        { credential, actorToken: getStyleToken, request: requestSubject },
        'pol-1',
        2,
        { prisma: basePrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'BUDGET_REQUEST_CLAIM_REQUIRED' });

    // Under enforce mode, an exact matching DELETE budget_request passes claim verification (reaches 404 policy lookup).
    const validDeleteToken = await signActor({
      budget_request: { method: 'DELETE', policy_id: 'pol-1', expected_version: 2 },
    });
    await expect(
      deleteCreditBudget(
        { credential, actorToken: validDeleteToken, request: requestSubject },
        'pol-1',
        2,
        { prisma: basePrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 404, message: 'BUDGET_POLICY_NOT_FOUND' });
  });
});
