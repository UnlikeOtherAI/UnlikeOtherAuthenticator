import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type Stripe from 'stripe';

import {
  applyStripeIdentityWebhookEvent,
  createStripeKycSession,
  getOrgMembersKycStatus,
  mapStripeErrorToRefusal,
  refreshStripeKycSession,
  validateKycReturnUrl,
  type StripeIdentityClient,
} from './kyc-verification.service.js';
import {
  askOrgContractSigner,
  getOrgContractStatus,
  signOrgContract,
} from './org-contract.service.js';

function createFakeDb() {
  const users = new Map<string, { id: string; name: string | null; email: string | null }>([
    ['u1', { id: 'u1', name: 'Alice Director', email: 'alice@example.com' }],
    ['u2', { id: 'u2', name: 'Bob Engineer', email: 'bob@example.com' }],
    ['u3', { id: 'u3', name: 'Carol Outside', email: 'carol@other.com' }],
  ]);
  const orgs = new Map<string, { id: string; name: string; lifecycleStatus: string }>([
    ['org1', { id: 'org1', name: 'Northwind Ltd', lifecycleStatus: 'ACTIVE' }],
  ]);
  const memberships = new Map<string, { orgId: string; userId: string; status: string; role: string }>([
    ['org1:u1', { orgId: 'org1', userId: 'u1', status: 'ACTIVE', role: 'owner' }],
    ['org1:u2', { orgId: 'org1', userId: 'u2', status: 'ACTIVE', role: 'member' }],
  ]);
  type KycRow = {
    userId: string;
    status: string;
    refusalReason: string | null;
    verifiedName: string | null;
    verifiedAt: Date | null;
    stripeVerificationSessionId: string | null;
    stripeLivemode: boolean;
    lastErrorCode: string | null;
  };
  type ContractWhere = { orgId: string; contractKey: string; contractVersion?: string };
  const kyc = new Map<string, {
    userId: string;
    status: string;
    refusalReason: string | null;
    verifiedName: string | null;
    verifiedAt: Date | null;
    stripeVerificationSessionId: string | null;
    stripeLivemode: boolean;
    lastErrorCode: string | null;
  }>();
  const signatures: Array<{
    id: string;
    orgId: string;
    contractKey: string;
    contractVersion: string;
    documentSha256: string;
    signedByUserId: string;
    signerRole: string;
    authorityDeclared: boolean;
    scopeDeclared: boolean;
    signerVerifiedAt: Date;
    verificationReference: string;
    signedAt: Date;
    revokedAt: Date | null;
  }> = [];
  const signRequests: Array<{
    id: string;
    orgId: string;
    contractKey: string;
    requestedByUserId: string;
    requestedToUserId: string;
    requestedAt: Date;
    resolvedAt: Date | null;
  }> = [];
  const auditLogs: unknown[] = [];

  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null,
    },
    organisation: {
      findUnique: async ({ where }: { where: { id: string } }) => orgs.get(where.id) ?? null,
    },
    orgMember: {
      findUnique: async ({ where }: { where: { orgId_userId: { orgId: string; userId: string } } }) =>
        memberships.get(`${where.orgId_userId.orgId}:${where.orgId_userId.userId}`) ?? null,
      findMany: async ({ where }: { where: { orgId: string; userId: { in: string[] }; status: string } }) =>
        where.userId.in
          .map((uid) => memberships.get(`${where.orgId}:${uid}`))
          .filter((m): m is NonNullable<typeof m> => Boolean(m && m.status === where.status)),
    },
    userIdentityVerification: {
      findUnique: async ({ where }: { where: { userId?: string; stripeVerificationSessionId?: string } }) => {
        if (where.userId) return kyc.get(where.userId) ?? null;
        if (where.stripeVerificationSessionId) {
          for (const row of kyc.values()) {
            if (row.stripeVerificationSessionId === where.stripeVerificationSessionId) return row;
          }
        }
        return null;
      },
      findMany: async ({ where }: { where: { userId: { in: string[] } } }) =>
        where.userId.in.map((id) => kyc.get(id)).filter(Boolean),
      upsert: async ({ where, create, update }: { where: { userId: string }; create: KycRow; update: Partial<KycRow> }) => {
        const existing = kyc.get(where.userId);
        const next = existing ? { ...existing, ...update } : { ...create };
        kyc.set(where.userId, next);
        return next;
      },
      update: async ({ where, data }: { where: { userId: string }; data: Partial<KycRow> }) => {
        const existing = kyc.get(where.userId);
        if (!existing) throw new Error('missing');
        const next = { ...existing, ...data };
        kyc.set(where.userId, next);
        return next;
      },
    },
    organisationContractSignature: {
      findFirst: async ({ where }: { where: ContractWhere }) => {
        const match = signatures.find(
          (s) =>
            s.orgId === where.orgId &&
            s.contractKey === where.contractKey &&
            s.contractVersion === where.contractVersion &&
            s.revokedAt === null,
        );
        if (!match) return null;
        const signer = users.get(match.signedByUserId);
        return { ...match, signedBy: { name: signer?.name ?? null, email: signer?.email ?? null } };
      },
      create: async ({ data }: { data: Omit<(typeof signatures)[number], 'id' | 'signedAt' | 'revokedAt'> }) => {
        const row = {
          id: `sig_${signatures.length + 1}`,
          signedAt: new Date(),
          revokedAt: null,
          ...data,
        };
        signatures.push(row);
        return row;
      },
    },
    organisationContractSignRequest: {
      findFirst: async ({ where }: { where: ContractWhere }) => {
        const match = [...signRequests]
          .reverse()
          .find(
            (r) =>
              r.orgId === where.orgId &&
              r.contractKey === where.contractKey &&
              r.resolvedAt === null,
          );
        if (!match) return null;
        const target = users.get(match.requestedToUserId);
        return { ...match, requestedTo: { name: target?.name ?? null, email: target?.email ?? null } };
      },
      create: async ({ data }: { data: Omit<(typeof signRequests)[number], 'id' | 'requestedAt' | 'resolvedAt'> }) => {
        const row = {
          id: `req_${signRequests.length + 1}`,
          requestedAt: new Date(),
          resolvedAt: null,
          ...data,
        };
        signRequests.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: ContractWhere; data: { resolvedAt: Date } }) => {
        for (const r of signRequests) {
          if (r.orgId === where.orgId && r.contractKey === where.contractKey && r.resolvedAt === null) {
            r.resolvedAt = data.resolvedAt;
          }
        }
        return { count: 1 };
      },
    },
    orgAuditLog: {
      create: async ({ data }: { data: unknown }) => {
        auditLogs.push(data);
        return data;
      },
    },
  };

  return { prisma: prisma as unknown as PrismaClient, kyc, signatures, signRequests, auditLogs };
}

describe('KYC verification and organisation contracts', () => {
  it('validates return URLs against the verified domain and allows loopback dev URLs', () => {
    expect(validateKycReturnUrl('https://app.nessie.works/dev/deeptest?kyc=return', 'api.nessie.works')).toBe(
      'https://app.nessie.works/dev/deeptest?kyc=return',
    );
    expect(validateKycReturnUrl('http://localhost:5455/dev/deeptest?kyc=return', 'api.nessie.works')).toBe(
      'http://localhost:5455/dev/deeptest?kyc=return',
    );
    expect(() =>
      validateKycReturnUrl('https://evil.example.com/phish', 'api.nessie.works'),
    ).toThrow();
  });

  it('maps Stripe Identity errors to actionable refusal reasons', () => {
    expect(mapStripeErrorToRefusal('document_expired')).toBe('expired');
    expect(mapStripeErrorToRefusal('selfie_face_mismatch')).toBe('mismatch');
    expect(mapStripeErrorToRefusal('document_unverified_other')).toBe('unreadable');
  });

  it('starts Stripe Identity session, projects webhook verified event, and gates org contract signing behind KYC', async () => {
    const db = createFakeDb();
    const stripe = {
      identity: {
        verificationSessions: {
          create: vi.fn().mockResolvedValue({
            id: 'vs_test_1',
            url: 'https://verify.stripe.com/start/vs_test_1',
            status: 'requires_input',
            livemode: false,
          }),
          retrieve: vi.fn().mockResolvedValue({
            id: 'vs_test_1',
            status: 'verified',
            livemode: false,
            verified_outputs: { first_name: 'Alice', last_name: 'Director' },
          }),
        },
      },
    };

    // Ordinary org member cannot sign an org contract or be targeted as a signer (RBAC-3).
    await expect(
      signOrgContract(
        {
          orgId: 'org1',
          contractKey: 'deeptest_authorization',
          callerUserId: 'u2',
          signerRole: 'Engineer',
          contractVersion: '1.0',
          authorityDeclared: true,
          scopeDeclared: true,
        },
        { prisma: db.prisma },
      ),
    ).rejects.toMatchObject({ message: 'ACCESS_DENIED', statusCode: 403 });

    await expect(
      askOrgContractSigner(
        { orgId: 'org1', contractKey: 'deeptest_authorization', callerUserId: 'u1', targetUserId: 'u2' },
        { prisma: db.prisma },
      ),
    ).rejects.toMatchObject({ message: 'ACCESS_DENIED', statusCode: 403 });

    // Signing before KYC is refused with KYC_REQUIRED.
    await expect(
      signOrgContract(
        {
          orgId: 'org1',
          contractKey: 'deeptest_authorization',
          callerUserId: 'u1',
          signerRole: 'Managing Director',
          contractVersion: '1.0',
          authorityDeclared: true,
          scopeDeclared: true,
        },
        { prisma: db.prisma },
      ),
    ).rejects.toMatchObject({ message: 'KYC_REQUIRED', statusCode: 403 });

    // Start Stripe KYC session.
    const started = await createStripeKycSession(
      { userId: 'u1', domain: 'api.nessie.works', returnUrl: 'https://app.nessie.works/dev/deeptest?kyc=return' },
      { prisma: db.prisma, stripe: stripe as unknown as StripeIdentityClient },
    );
    expect(started.status).toBe('checking');
    expect(started.url).toContain('verify.stripe.com');

    // Ask colleague before signing.
    const asked = await askOrgContractSigner(
      { orgId: 'org1', contractKey: 'deeptest_authorization', callerUserId: 'u2', targetUserId: 'u1' },
      { prisma: db.prisma },
    );
    expect(asked.agreement.state).toBe('asked');

    // Webhook marks u1 verified.
    const applied = await applyStripeIdentityWebhookEvent(
      {
        type: 'identity.verification_session.verified',
        data: {
          object: {
            id: 'vs_test_1',
            status: 'verified',
            livemode: false,
            metadata: { uoa_user_id: 'u1' },
            verified_outputs: { first_name: 'Alice', last_name: 'Director' },
          },
        },
      } as unknown as Stripe.Event,
      { prisma: db.prisma },
    );
    expect(applied).toBe(true);

    // Refresh confirms verified state without downgrading.
    const refreshed = await refreshStripeKycSession({ userId: 'u1' }, { prisma: db.prisma, stripe: stripe as unknown as StripeIdentityClient });
    expect(refreshed.state).toBe('verified');
    expect(refreshed.verified_name).toBe('Alice Director');

    // Signing now succeeds once per organisation.
    const signed = await signOrgContract(
      {
        orgId: 'org1',
        contractKey: 'deeptest_authorization',
        callerUserId: 'u1',
        signerRole: 'Managing Director',
        contractVersion: '1.0',
        authorityDeclared: true,
        scopeDeclared: true,
      },
      { prisma: db.prisma },
    );
    expect(signed.agreement.state).toBe('signed');
    expect(signed.viewer_can_sign).toBe(true);
    if (signed.agreement.state === 'signed') {
      expect(signed.agreement.signer_role).toBe('Managing Director');
      expect(signed.agreement.signed_by_user_id).toBe('u1');
    }

    // Second signature for the same org version is refused with 409.
    await expect(
      signOrgContract(
        {
          orgId: 'org1',
          contractKey: 'deeptest_authorization',
          callerUserId: 'u1',
          signerRole: 'Director',
          contractVersion: '1.0',
          authorityDeclared: true,
          scopeDeclared: true,
        },
        { prisma: db.prisma },
      ),
    ).rejects.toMatchObject({ message: 'CONTRACT_ALREADY_SIGNED', statusCode: 409 });

    // Member KYC status lookup returns only active org members and never leaks outsiders.
    const memberStates = await getOrgMembersKycStatus(
      { orgId: 'org1', callerUserId: 'u2', userIds: ['u1', 'u2', 'u3'] },
      { prisma: db.prisma },
    );
    expect(memberStates['u1']?.state).toBe('verified');
    expect(memberStates['u2']?.state).toBe('none');
    expect(memberStates['u3']).toBeUndefined();

    // Another member in the org sees the signed org agreement immediately.
    const statusForBob = await getOrgContractStatus(
      { orgId: 'org1', contractKey: 'deeptest_authorization', callerUserId: 'u2' },
      { prisma: db.prisma },
    );
    expect(statusForBob.agreement.state).toBe('signed');
    expect(statusForBob.viewer_kyc.state).toBe('none');
    expect(statusForBob.viewer_can_sign).toBe(false);
  });
});
