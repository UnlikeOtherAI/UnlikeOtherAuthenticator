import { BillingAppKeyPurpose } from '@prisma/client';
import { generateKeyPairSync } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { requireDomainHashAuth } from '../../src/middleware/domain-hash-auth.js';
import { tokenExchangePreAuthRateLimiter } from '../../src/routes/auth/rate-limit-keys.js';
import { verifyBillingActor } from '../../src/services/billing-actor.service.js';
import { deleteCreditBudget } from '../../src/services/billing-credit-budget-management.service.js';
import { readBoundedResponseText } from '../../src/services/billing-ledger-http.service.js';
import { applyRecurringAddonWebhook } from '../../src/services/billing-recurring-addon-webhook-apply.service.js';
import { confirmAuthenticatedDirectBillingServiceAccess } from '../../src/services/billing-service-access.service.js';
import { getOrgMembersKycStatus } from '../../src/services/kyc-verification.service.js';
import {
  askOrgContractSigner,
  getOrgContractStatus,
  signOrgContract,
} from '../../src/services/org-contract.service.js';
import { transferOrganisationOwnership } from '../../src/services/organisation.service.ownership.js';
import { createAgreement, updateAgreement } from '../../src/services/signature-admin.service.js';
import { verifyFacebookEmailProof } from '../../src/services/social/facebook-email-proof.service.js';
import { ensureUserHasRequiredTeam } from '../../src/services/user-team-requirement.service.js';

describe('Security audit hardening: RBAC, billing, signatures, facebook proof, HTTP boundaries', () => {
  const savedDb = process.env.DATABASE_URL;
  const savedSecret = process.env.SHARED_SECRET;
  const savedBase = process.env.PUBLIC_BASE_URL;

  beforeEach(() => {
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
    process.env.PUBLIC_BASE_URL = 'https://auth.example.com';
  });

  afterEach(() => {
    if (savedDb === undefined) Reflect.deleteProperty(process.env, 'DATABASE_URL');
    else process.env.DATABASE_URL = savedDb;
    if (savedSecret === undefined) Reflect.deleteProperty(process.env, 'SHARED_SECRET');
    else process.env.SHARED_SECRET = savedSecret;
    if (savedBase === undefined) Reflect.deleteProperty(process.env, 'PUBLIC_BASE_URL');
    else process.env.PUBLIC_BASE_URL = savedBase;
    vi.restoreAllMocks();
  });

  it('RBAC-3: org contracts and org KYC status reject external guests and inactive organisations', async () => {
    const guestPrisma = {
      organisation: { findUnique: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Acme', lifecycleStatus: 'ACTIVE' }) },
      orgMember: {
        findUnique: vi.fn().mockResolvedValue({ status: 'ACTIVE', role: 'guest' }),
        findMany: vi.fn(),
      },
      userIdentityVerification: { findUnique: vi.fn(), findMany: vi.fn() },
    } as never;

    await expect(
      getOrgContractStatus({ orgId: 'org-1', contractKey: 'deeptest_authorization', callerUserId: 'u-guest' }, { prisma: guestPrisma }),
    ).rejects.toMatchObject({ statusCode: 403, message: 'ACCESS_DENIED' });

    await expect(
      signOrgContract(
        {
          orgId: 'org-1',
          contractKey: 'deeptest_authorization',
          callerUserId: 'u-guest',
          signerRole: 'Contractor',
          contractVersion: '1.0',
          authorityDeclared: true,
          scopeDeclared: true,
        },
        { prisma: guestPrisma },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'ACCESS_DENIED' });

    await expect(
      getOrgMembersKycStatus({ orgId: 'org-1', callerUserId: 'u-guest', userIds: ['u-member'] }, { prisma: guestPrisma }),
    ).rejects.toMatchObject({ statusCode: 403, message: 'ACCESS_DENIED' });

    const inactiveOrgPrisma = {
      organisation: { findUnique: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Acme', lifecycleStatus: 'DELETED' }) },
      orgMember: { findUnique: vi.fn().mockResolvedValue({ status: 'ACTIVE', role: 'owner' }) },
    } as never;

    await expect(
      getOrgMembersKycStatus({ orgId: 'org-1', callerUserId: 'u-owner', userIds: ['u-member'] }, { prisma: inactiveOrgPrisma }),
    ).rejects.toMatchObject({ statusCode: 403, message: 'ACCESS_DENIED' });

    const askGuestPrisma = {
      organisation: { findUnique: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Acme', lifecycleStatus: 'ACTIVE' }) },
      orgMember: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ status: 'ACTIVE', role: 'member' })
          .mockResolvedValueOnce({ status: 'ACTIVE', role: 'guest' }),
      },
    } as never;
    await expect(
      askOrgContractSigner(
        { orgId: 'org-1', contractKey: 'deeptest_authorization', callerUserId: 'u-member', targetUserId: 'u-guest' },
        { prisma: askGuestPrisma },
      ),
    ).rejects.toMatchObject({ statusCode: 404, message: 'USER_NOT_FOUND' });
  });

  it('RBAC-4 (guest half): ensureUserHasRequiredTeam never creates a personal team for an org guest', async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'u-guest' }]),
      user: { findUnique: vi.fn().mockResolvedValue({ id: 'u-guest', email: 'g@ext.com', name: 'Guest' }) },
      orgMember: { findFirst: vi.fn().mockResolvedValue({ id: 'om-1', orgId: 'org-1', role: 'guest', status: 'ACTIVE' }) },
      team: { count: vi.fn(), create: vi.fn() },
      teamMember: { count: vi.fn(), create: vi.fn() },
    };
    const prisma = { $transaction: vi.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)) } as never;
    const result = await ensureUserHasRequiredTeam(
      { userId: 'u-guest', config: { domain: 'app.example.com', org_features: { enabled: true, user_needs_team: true } } as never },
      { env: { DATABASE_URL: 'postgres://test' } as never, prisma },
    );
    expect(result).toBeNull();
    expect(tx.team.create).not.toHaveBeenCalled();
  });

  it('TENANT-1: transferOrganisationOwnership rejects transferring ownership to an org guest', async () => {
    const orgRow = { id: 'org-1', domain: 'app.example.com', name: 'Acme', slug: 'acme', ownerId: 'u-owner', lifecycleStatus: 'ACTIVE', createdAt: new Date(), updatedAt: new Date() };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: '1' }]),
      $executeRaw: vi.fn().mockResolvedValue(1),
      organisation: { findFirst: vi.fn().mockResolvedValue(orgRow), updateMany: vi.fn() },
      orgMember: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: 'om-owner', orgId: 'org-1', userId: 'u-owner', role: 'owner', status: 'ACTIVE' })
          .mockResolvedValueOnce({ id: 'om-guest', orgId: 'org-1', userId: 'u-guest', role: 'guest', status: 'ACTIVE' }),
      },
    };
    const prisma = {
      organisation: { findFirst: vi.fn().mockResolvedValue(orgRow) },
      $transaction: vi.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)),
    } as never;

    await expect(
      transferOrganisationOwnership(
        { orgId: 'org-1', domain: 'app.example.com', actorUserId: 'u-owner', newOwnerId: 'u-guest', config: { domain: 'app.example.com', org_features: { enabled: true } } as never },
        { env: { DATABASE_URL: 'postgres://test' } as never, prisma },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(tx.organisation.updateMany).not.toHaveBeenCalled();
  });

  it('BILL-1: verifyBillingActor enforces tokenVersion on team-scoped actors and confirmAuthenticatedDirectBillingServiceAccess rejects inactive users/teams', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'k1', alg: 'RS256', use: 'sig' };
    const now = 1_800_000_000;
    const token = await new SignJWT({
      product: 'deepwater',
      organisation_id: 'org-1',
      team_id: 'team-1',
      tv: 2,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'uoa-actor+jwt' })
      .setIssuer('https://app.example.com')
      .setAudience('https://auth.example.com/billing/v1/cycles/list')
      .setSubject('usr-1')
      .setJti('jti-1')
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(privateKey);

    const credential = {
      id: 'app-key-1',
      purpose: BillingAppKeyPurpose.CUSTOMER_LIFECYCLE,
      actorIssuer: 'https://app.example.com',
      actorAudience: 'https://auth.example.com',
      actorKeyId: 'k1',
      actorPublicJwk: publicJwk,
      service: { id: 'svc-1', identifier: 'deepwater' },
    } as never;

    const staleUserPrisma = {
      user: { findFirst: vi.fn().mockResolvedValue(null) },
      enterpriseProductReadiness: { findUnique: vi.fn().mockResolvedValue(null) },
      orgSsoPolicy: { findUnique: vi.fn().mockResolvedValue(null) },
    } as never;

    await expect(
      verifyBillingActor(
        {
          token,
          credential,
          endpoint: '/billing/v1/cycles/list',
          request: { product: 'deepwater', organisationId: 'org-1', teamId: 'team-1', userId: 'usr-1' },
        },
        { now: () => now, prisma: staleUserPrisma },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'BILLING_SUBJECT_NOT_ENTITLED' });

    const tx = {
      user: { findFirst: vi.fn().mockResolvedValue(null) },
      billingService: { findFirst: vi.fn().mockResolvedValue({ id: 'svc-1' }) },
      orgMember: { findUnique: vi.fn().mockResolvedValue({ status: 'ACTIVE' }) },
      team: { findFirst: vi.fn().mockResolvedValue({ id: 'team-1' }) },
      billingServiceAccess: { upsert: vi.fn() },
      productErasureParticipation: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    const accessPrisma = {
      $transaction: vi.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)),
    } as never;

    await expect(
      confirmAuthenticatedDirectBillingServiceAccess(
        {
          credential,
          actorToken: token,
          endpoint: '/billing/v1/service-access/confirm',
          request: { product: 'deepwater', organisationId: 'org-1', teamId: 'team-1', userId: 'usr-1' },
        },
        {
          prisma: accessPrisma,
          verifyActor: vi.fn().mockResolvedValue({ tv: 2 }) as never,
        },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'BILLING_SUBJECT_NOT_ENTITLED' });
    expect(tx.billingServiceAccess.upsert).not.toHaveBeenCalled();
  });

  it('BILL-3 & BILL-4: addon webhook sets deactivation on already-canceled invoice_paid via conditional updateMany; bounded reader stops oversized streams', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = { billingRecurringAddonSubscription: { updateMany } } as never;
    const eventAt = new Date('2026-12-25T10:00:00.000Z');
    await applyRecurringAddonWebhook(
      tx,
      {
        kind: 'invoice_paid',
        eventAt,
        invoice: { id: 'in_1' } as never,
        local: {
          id: 'sub_local_1',
          status: 'incomplete',
          initialInvoicePaidAt: null,
          initialInvoiceId: null,
          entitlementActivatedAt: null,
          entitlementDeactivatedAt: null,
        } as never,
        remote: {
          id: 'sub_stripe_1',
          status: 'canceled',
          cancel_at_period_end: false,
          items: { data: [{ current_period_start: 1700000000, current_period_end: 1702592000 }] },
        } as never,
      },
      'evt_1',
      { id: 'acct_1', livemode: false } as never,
    );

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'sub_local_1',
          initialInvoicePaidAt: null,
          entitlementDeactivatedAt: null,
          status: { notIn: ['canceled', 'incomplete_expired'] },
        }),
        data: expect.objectContaining({
          entitlementActivatedAt: eventAt,
          entitlementDeactivatedAt: eventAt,
        }),
      }),
    );

    let chunksRead = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead += 1;
        controller.enqueue(new Uint8Array(64));
      },
    });
    const res = new Response(stream, { status: 200 });
    await expect(readBoundedResponseText(res, 100, () => new Error('TOO_LARGE'))).rejects.toThrow('TOO_LARGE');
    expect(chunksRead).toBeLessThanOrEqual(2);
  });

  it('BILL-2: deleteCreditBudget binds org-manager mutations to single-use actor.jti intents and rejects payload-mismatch replays', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'k-bud', alg: 'RS256', use: 'sig' };
    const now = Math.floor(Date.now() / 1000);
    const actorToken = await new SignJWT({
      product: 'deepwater',
      organisation_id: 'org-1',
      team_id: 'team-1',
      tv: 0,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k-bud', typ: 'uoa-actor+jwt' })
      .setIssuer('https://app.example.com')
      .setAudience('https://auth.example.com/billing/v1/credit-budgets')
      .setSubject('usr-owner')
      .setJti('budget-jti-replay-1')
      .setIssuedAt(now)
      .setExpirationTime(now + 45)
      .sign(privateKey);

    const credential = {
      id: 'app-key-1',
      purpose: BillingAppKeyPurpose.CUSTOMER_LIFECYCLE,
      actorIssuer: 'https://app.example.com',
      actorAudience: 'https://auth.example.com',
      actorKeyId: 'k-bud',
      actorPublicJwk: publicJwk,
      service: { id: 'svc-1', identifier: 'deepwater' },
    } as never;

    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([{ token_version: 0, org_role: 'owner', team_role: 'admin' }]),
      billingCreditBudgetPolicy: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'pol-1',
          product: 'deepwater',
          orgId: 'org-1',
          teamId: null,
          scopeType: 'organization',
          version: 2,
        }),
        update: vi.fn(),
      },
      billingCustomerActionIntent: {
        findUnique: vi.fn().mockResolvedValue({
          appKeyId: 'app-key-1',
          serviceId: 'svc-1',
          orgId: 'org-1',
          teamId: null,
          requestedByUserId: 'usr-owner',
          authorityScope: 'ORGANISATION',
          operation: 'credit_budget_delete',
          actorJti: 'budget-jti-replay-1',
          actorTokenVersion: 0,
          actorExpiresAt: new Date((now + 45) * 1000),
          requestDigest: '0'.repeat(64),
        }),
        create: vi.fn(),
      },
    };
    const prisma = {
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
      billingCreditBudgetPolicy: tx.billingCreditBudgetPolicy,
      billingCustomerActionIntent: tx.billingCustomerActionIntent,
      enterpriseProductReadiness: { findUnique: vi.fn().mockResolvedValue(null) },
      orgSsoPolicy: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)),
    } as never;

    await expect(
      deleteCreditBudget(
        {
          credential,
          actorToken,
          request: { product: 'deepwater', organisationId: 'org-1', teamId: 'team-1', userId: 'usr-owner' },
        },
        'pol-1',
        2,
        { prisma },
      ),
    ).rejects.toMatchObject({ statusCode: 409, message: 'BILLING_CUSTOMER_ACTION_REPLAY_CONFLICT' });
    expect(tx.billingCreditBudgetPolicy.update).not.toHaveBeenCalled();
  });

  it('SIG-1 & SIG-2: blocks renaming published agreements and blocks creating required agreement while enabled', async () => {
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      clientDomain: { findUnique: vi.fn().mockResolvedValue({ domain: 'example.com' }) },
      domainSignatureSettings: {
        upsert: vi.fn().mockResolvedValue({ domain: 'example.com', enabled: true }),
        findUnique: vi.fn().mockResolvedValue({ domain: 'example.com', enabled: true }),
      },
      agreement: {
        findFirst: vi.fn().mockResolvedValue({ id: 'agr-1', domain: 'example.com', title: 'Original', requiredForAccess: true }),
        create: vi.fn(),
        update: vi.fn(),
      },
      agreementVersion: { count: vi.fn().mockResolvedValue(1) },
    };
    const prisma = { $transaction: vi.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)) } as never;

    await expect(
      createAgreement(
        { domain: 'example.com', title: 'New Req', description: null, displayOrder: 1, requiredForAccess: true, actorEmail: 'admin@example.com' },
        { prisma },
      ),
    ).rejects.toMatchObject({ statusCode: 409, message: 'AGREEMENT_PUBLISHED_VERSION_REQUIRED' });

    await expect(
      updateAgreement(
        { domain: 'example.com', agreementId: 'agr-1', title: 'Renamed', description: null, displayOrder: 1, requiredForAccess: true, actorEmail: 'admin@example.com' },
        { prisma },
      ),
    ).rejects.toMatchObject({ statusCode: 409, message: 'PUBLISHED_VERSION_IMMUTABLE' });
    expect(tx.agreement.update).not.toHaveBeenCalled();
  });

  it('AUTH-5: verifyFacebookEmailProof uses transactional FOR UPDATE and atomic attempt claim', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ id: '11111111-1111-4111-8111-111111111111' }]);
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const tx = {
      $queryRaw: queryRaw,
      facebookEmailProof: {
        findUnique: vi.fn().mockResolvedValue({
          id: '11111111-1111-4111-8111-111111111111',
          browserHash: 'mismatch',
          codeHash: 'hash',
          usedAt: null,
          verifiedAt: null,
          attempts: 0,
          expiresAt: new Date(Date.now() + 60_000),
        }),
        updateMany,
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)),
      facebookEmailProof: tx.facebookEmailProof,
    } as never;

    await expect(
      verifyFacebookEmailProof({
        cookie: { id: '11111111-1111-4111-8111-111111111111', nonce: 'n'.repeat(43) },
        code: '123456',
        prisma,
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('AUTH-4, DOS-1, INT-1, INFRA-3, INFRA-4: enforces HTTP boundary protections cleanly', async () => {
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    const app = await createApp();
    try {
      const dupForm = await app.inject({
        method: 'POST',
        url: '/sso/saml/conn-1/acs',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'SAMLResponse=a&SAMLResponse=b',
      });
      expect(dupForm.statusCode).toBe(400);

      expect(app.hasContentTypeParser('application/scim+json')).toBe(false);
      const nonScim = await app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: { 'content-type': 'application/scim+json' },
        payload: '{}',
      });
      expect(nonScim.statusCode).toBe(500);

      const crossSiteClaim = await app.inject({
        method: 'POST',
        url: '/integrations/claim/some-token/confirm',
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(crossSiteClaim.statusCode).toBe(403);

      await expect(
        requireDomainHashAuth({ headers: {}, query: {} } as never),
      ).rejects.toMatchObject({ statusCode: 401 });

      const fakeReq = {
        ip: '203.0.113.99',
        body: { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange' },
      } as never;
      await expect(tokenExchangePreAuthRateLimiter(fakeReq)).resolves.toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
