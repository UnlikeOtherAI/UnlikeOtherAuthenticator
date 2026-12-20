import { randomUUID } from 'node:crypto';

import { ConfidentialDelegationScope } from '@prisma/client';
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { disconnectPrisma, getPrisma } from '../../src/db/prisma.js';
import { asPrismaClient, runWithTenantContext } from '../../src/db/tenant-context.js';
import { HTTP_CONNECTION_TIMEOUT_MS } from '../../src/db/transaction-timeouts.js';
import { ORG_SUBJECT_ASSERTION_AUDIENCE } from '../../src/middleware/org-role-guard.js';
import { previewEntityDeletion } from '../../src/services/entity-deletion-preview.service.js';
import { eraseOperationalIdentity, sweepDeletion } from '../../src/services/entity-deletion-sweep.service.js';
import { getTeamInvite, listTeamInvites } from '../../src/services/team-invite.service.management.js';
import { resetAccessTokenKeyCache } from '../../src/services/oauth/access-token.service.js';
import { auditOrg } from '../../src/services/organisation.service.base.js';
import { issueSessionAssurance } from '../../src/services/session-assurance.service.js';
import { seedDomainSecret } from '../helpers/domain-secret.js';
import { captureTestOrganisationFinancialBinding } from '../helpers/organisation-financial-binding.js';
import { createRlsTestDb } from '../helpers/test-db.js';
import {
  baseClientConfigPayload,
  createTestConfigFetchHandler,
  signTestConfigJwt,
  TEST_SHARED_SECRET,
} from '../helpers/test-config.js';

const gates = vi.hoisted(() => ({
  onTelephoneRead: undefined as undefined | (() => Promise<void>),
  jwks: { keys: [] as unknown[] },
}));

vi.mock('../../src/services/jwks-fetch.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/jwks-fetch.service.js')>()),
  fetchPartnerJwks: async () => gates.jwks,
}));

vi.mock('../../src/services/telephone-directory.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/telephone-directory.service.js')>();
  return {
    ...actual,
    teamTelephoneNumbers: async (...args: Parameters<typeof actual.teamTelephoneNumbers>) => {
      await gates.onTelephoneRead?.();
      return actual.teamTelephoneNumbers(...args);
    },
  };
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function boundedPoolUrl(value: string, connections: number): string {
  const url = new URL(value);
  url.searchParams.set('connection_limit', String(connections));
  url.searchParams.set('pool_timeout', '20');
  return url.toString();
}

const DOMAIN = 'roster-audit-pool.example.com';
const CONFIG_URL = `https://${DOMAIN}/auth/config`;
const ISSUER = 'https://authentication.unlikeotherai.com';
const RESOURCE = 'https://ledger.unlikeotherai.com';
const SOURCE_KID = 'roster-audit-source';

if (!process.env.DATABASE_URL) throw new Error('Real PostgreSQL DATABASE_URL is required');

describe('bounded pools: concurrent roster reads + transactional uoa_app org audits', () => {
  const realFetch = globalThis.fetch;
  let db: NonNullable<Awaited<ReturnType<typeof createRlsTestDb>>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let baseUrl: string;
  let sourceKey: KeyLike;
  let domainHash: string;
  let ownerId: string;
  let teammateId: string;
  let outsiderId: string;
  let orgId: string;
  let teamId: string;
  let ownerAssuranceRef: string;
  let teammateAssuranceRef: string;
  const saved = Object.fromEntries(
    ['DATABASE_URL', 'DATABASE_ADMIN_URL', 'SHARED_SECRET', 'PUBLIC_BASE_URL',
      'MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK', 'STRIPE_BILLING_ENABLED'].map((k) => [k, process.env[k]]),
  );

  beforeAll(async () => {
    const created = await createRlsTestDb();
    if (!created) throw new Error('Real PostgreSQL DATABASE_URL is required');
    db = created;
    await disconnectPrisma();
    process.env.DATABASE_URL = boundedPoolUrl(db.appDatabaseUrl, 3);
    process.env.DATABASE_ADMIN_URL = boundedPoolUrl(db.adminDatabaseUrl, 2);
    process.env.SHARED_SECRET = TEST_SHARED_SECRET;
    process.env.PUBLIC_BASE_URL = ISSUER;
    process.env.STRIPE_BILLING_ENABLED = 'false';

    const source = await generateKeyPair('RS256');
    sourceKey = source.privateKey;
    gates.jwks.keys = [{ ...(await exportJWK(source.publicKey)), kid: SOURCE_KID, alg: 'RS256', use: 'sig' }];
    const signer = await generateKeyPair('RS256', { extractable: true });
    process.env.MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK = JSON.stringify({
      ...(await exportJWK(signer.privateKey)), kid: 'roster-audit-resource', alg: 'RS256', use: 'sig',
    });
    resetAccessTokenKeyCache();

    domainHash = await seedDomainSecret(db.prisma, DOMAIN, TEST_SHARED_SECRET);
    const client = await db.prisma.clientDomain.findUniqueOrThrow({ where: { domain: DOMAIN } });
    await db.prisma.enterpriseProductReadiness.create({ data: { clientDomain: DOMAIN, minimumAssuranceVersion: 1 } });
    await db.prisma.confidentialDelegationMapping.create({
      data: { clientDomainId: client.id, product: 'nessie', resource: RESOURCE, scopes: [ConfidentialDelegationScope.AI_INVOKE] },
    });

    const [owner, teammate, outsider] = await Promise.all([
      db.prisma.user.create({ data: { email: `owner-${randomUUID()}@example.test`, userKey: randomUUID(), name: 'Owner' } }),
      db.prisma.user.create({ data: { email: `mate-${randomUUID()}@example.test`, userKey: randomUUID(), name: 'Mate' } }),
      db.prisma.user.create({ data: { email: `out-${randomUUID()}@example.test`, userKey: randomUUID(), name: 'Outsider' } }),
    ]);
    ownerId = owner.id;
    teammateId = teammate.id;
    outsiderId = outsider.id;
    await db.prisma.domainRole.createMany({
      data: [ownerId, teammateId, outsiderId].map((userId) => ({ domain: DOMAIN, userId, role: 'USER' })),
    });
    const org = await db.prisma.organisation.create({
      data: { domain: DOMAIN, name: 'Roster Org', slug: `roster-${randomUUID()}`, ownerId },
    });
    orgId = org.id;
    const team = await db.prisma.team.create({ data: { orgId, name: 'Core', slug: 'core', isDefault: true } });
    teamId = team.id;
    await db.prisma.orgMember.createMany({
      data: [{ orgId, userId: ownerId, role: 'owner' }, { orgId, userId: teammateId, role: 'member' }],
    });
    await db.prisma.teamMember.createMany({
      data: [{ teamId, userId: ownerId, teamRole: 'owner' }, { teamId, userId: teammateId, teamRole: 'member' }],
    });
    await db.prisma.userTelephone.create({
      data: { userId: teammateId, number: '+420777123456', visibility: 'team', verifiedAt: new Date() },
    });

    async function seedAssurance(userId: string) {
      const familyId = randomUUID();
      const expiresAt = new Date(Date.now() + 600_000);
      await db.prisma.refreshToken.create({
        data: {
          familyId, userId, domain: DOMAIN, orgId, teamId,
          clientId: 'roster-client', configUrl: CONFIG_URL, tokenHash: randomUUID(),
          expiresAt: new Date(expiresAt.getTime() + 1_000),
        },
      });
      const proof = await db.prisma.$transaction((tx) => issueSessionAssurance({
        familyId, userId, clientDomain: DOMAIN, credentialEpoch: 0, orgId, teamId,
        method: 'independent', observedAt: new Date(), authenticatedAt: null,
        mfaSource: 'none', amr: ['pwd'], expiresAt, policyGeneration: 0,
      }, tx));
      return proof.reference;
    }
    ownerAssuranceRef = await seedAssurance(ownerId);
    teammateAssuranceRef = await seedAssurance(teammateId);

    const config = await signTestConfigJwt(baseClientConfigPayload({
      domain: DOMAIN, jwks_url: `https://${DOMAIN}/.well-known/jwks.json`,
      redirect_urls: [`https://${DOMAIN}/callback`], org_features: { enabled: true },
    }));
    vi.stubGlobal('fetch', await createTestConfigFetchHandler({ [CONFIG_URL]: config }));
    app = await createApp();
    baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    gates.onTelephoneRead = undefined;
    if (app) await app.close();
    await disconnectPrisma();
    resetAccessTokenKeyCache();
    vi.unstubAllGlobals();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    if (db) await db.cleanup();
  });

  function assertion(subject: string, assuranceRef: string, audience: string) {
    return new SignJWT({
      source_domain: DOMAIN, tv: 0, active: { orgId, teamId },
      assurance_ref: assuranceRef, assurance_version: 1,
    })
      .setProtectedHeader({ alg: 'RS256', kid: SOURCE_KID })
      .setIssuer(DOMAIN).setAudience(audience).setSubject(subject)
      .setIssuedAt().setExpirationTime('60s').setJti(randomUUID()).sign(sourceKey);
  }

  it('keeps spare admin pool capacity for /auth/token during simultaneous roster reads and enriches telephones', async () => {
    const releasePhone = deferred();
    let activePhoneReads = 0;
    let peakPhoneReads = 0;
    let enteredFirst = false;
    gates.onTelephoneRead = async () => {
      activePhoneReads += 1;
      peakPhoneReads = Math.max(peakPhoneReads, activePhoneReads);
      enteredFirst = true;
      try {
        await releasePhone.promise;
      } finally {
        activePhoneReads -= 1;
      }
    };

    const [p1, p2, authProof] = await Promise.all([
      assertion(ownerId, ownerAssuranceRef, ORG_SUBJECT_ASSERTION_AUDIENCE),
      assertion(ownerId, ownerAssuranceRef, ORG_SUBJECT_ASSERTION_AUDIENCE),
      assertion(teammateId, teammateAssuranceRef, `${ISSUER}/auth/token`),
    ]);
    const rosterUrl = `${baseUrl}/org/organisations/${orgId}/teams/${teamId}/members?domain=${DOMAIN}&config_url=${encodeURIComponent(CONFIG_URL)}`;
    const read1 = realFetch(rosterUrl, { headers: { authorization: `Bearer ${domainHash}`, 'x-uoa-subject-assertion': p1 } });
    const read2 = realFetch(rosterUrl, { headers: { authorization: `Bearer ${domainHash}`, 'x-uoa-subject-assertion': p2 } });

    try {
      await vi.waitFor(() => expect(enteredFirst).toBe(true), { timeout: 2_000, interval: 10 });
      // While both roster reads are in flight and the telephone enrichment is paused, an unrelated
      // /auth/token exchange must still succeed immediately on the free admin connection.
      const exchangeRes = await realFetch(`${baseUrl}/auth/token?config_url=${encodeURIComponent(CONFIG_URL)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${domainHash}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
          subject_token: authProof,
          product: 'nessie',
          resource: RESOURCE,
          scope: 'ai.invoke',
        }),
      });
      expect(exchangeRes.status).toBe(200);
      expect(peakPhoneReads).toBe(1);
    } finally {
      releasePhone.resolve();
      gates.onTelephoneRead = undefined;
    }

    const [r1, r2] = await Promise.all([read1, read2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const body1 = (await r1.json()) as { data: { userId: string; identity: { telephoneNumber?: string } }[] };
    expect(body1.data.find((m) => m.userId === teammateId)?.identity.telephoneNumber).toBe('+420777123456');
    expect(app.server.timeout).toBe(HTTP_CONNECTION_TIMEOUT_MS);
  });

  it('writes org_audit_log atomically via uoa_app for team and org-member mutations over real HTTP', async () => {
    const [teamProof, memberProof] = await Promise.all([
      assertion(ownerId, ownerAssuranceRef, ORG_SUBJECT_ASSERTION_AUDIENCE),
      assertion(ownerId, ownerAssuranceRef, ORG_SUBJECT_ASSERTION_AUDIENCE),
    ]);

    const teamRes = await realFetch(
      `${baseUrl}/org/organisations/${orgId}/teams?domain=${DOMAIN}&config_url=${encodeURIComponent(CONFIG_URL)}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${domainHash}`,
          'x-uoa-subject-assertion': teamProof,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Platform', slug: 'platform' }),
      },
    );
    expect(teamRes.status).toBe(200);
    const createdTeam = (await teamRes.json()) as { id: string };

    const memberRes = await realFetch(
      `${baseUrl}/org/organisations/${orgId}/members?domain=${DOMAIN}&config_url=${encodeURIComponent(CONFIG_URL)}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${domainHash}`,
          'x-uoa-subject-assertion': memberProof,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ userId: outsiderId, role: 'member' }),
      },
    );
    expect(memberRes.status).toBe(200);

    const audits = await db.prisma.orgAuditLog.findMany({
      where: { orgId, action: { in: ['team.created', 'member.added'] } },
      select: { action: true, targetId: true, actorUserId: true },
    });
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'team.created', targetId: createdTeam.id, actorUserId: ownerId }),
        expect.objectContaining({ action: 'member.added', actorUserId: ownerId }),
      ]),
    );
  });

  it('rolls back the tenant mutation when a transactional uoa_app audit fails RLS', async () => {
    const slug = `rollback-${randomUUID().slice(0, 8)}`;
    await expect(
      runWithTenantContext(
        { prisma: getPrisma(), context: { domain: DOMAIN, orgId, userId: ownerId } },
        async (tx) => {
          const tenant = asPrismaClient(tx);
          const created = await tenant.team.create({
            data: { orgId, name: 'Rolled Back', slug },
          });
          // Wrong orgId violates org_audit_log_insert RLS policy; auditOrg must propagate so
          // PostgreSQL rolls back the entire transaction rather than swallowing the abort.
          await auditOrg(
            {
              orgId: 'wrong-org-id',
              actorUserId: ownerId,
              action: 'team.created',
              targetType: 'team',
              targetId: created.id,
            },
            { prisma: tenant },
          );
        },
      ),
    ).rejects.toThrow();

    const persisted = await db.prisma.team.findFirst({ where: { orgId, slug } });
    expect(persisted).toBeNull();
  });

  it('sweeps paid/cross-team invitations and hides erased user paid invites under active Nessie triggers', async () => {
    const now = new Date();
    const endedAt = new Date(now.getTime() + 60_000);
    const [delTeam, crossTeamA, crossTeamB] = await Promise.all([
      db.prisma.team.create({ data: { orgId, name: 'Paid Sweep Team', slug: `paid-sweep-${randomUUID().slice(0, 8)}` } }),
      db.prisma.team.create({ data: { orgId, name: 'Cross Team A', slug: `cross-a-${randomUUID().slice(0, 8)}` } }),
      db.prisma.team.create({ data: { orgId, name: 'Cross Team B', slug: `cross-b-${randomUUID().slice(0, 8)}` } }),
    ]);
    const erasedEmail = `erased-paid-${randomUUID()}@example.test`;
    const erasedUser = await db.prisma.user.create({
      data: { email: erasedEmail, userKey: randomUUID(), name: 'Erased Paid' },
    });
    const service = await db.prisma.billingService.create({
      data: { identifier: 'nessie', name: 'Nessie', active: true },
    });
    const contractTariff = await db.prisma.billingTariff.create({
      data: {
        serviceId: service.id, key: `nessie-manual-${randomUUID().slice(0, 8)}`, version: 1, name: 'Manual Seat',
        mode: 'CUSTOM', collectionMode: 'MANUAL', markupBps: 0, currency: 'USD',
        monthlyChargeBasis: 'PER_SEAT', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        anniversarySeats: false, monthlyAmountMinor: 1000n,
      },
    });
    const nessieAnnivTariff = await db.prisma.billingTariff.create({
      data: {
        serviceId: service.id, key: `nessie-anniv-${randomUUID().slice(0, 8)}`, version: 1, name: 'Nessie Anniv',
        mode: 'CUSTOM', collectionMode: 'STRIPE', usagePaymentMode: 'PREPAID', markupBps: 0, currency: 'USD',
        monthlyChargeBasis: 'PER_SEAT', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        anniversarySeats: true, monthlyAmountMinor: 1000n,
      },
    });
    const contract = await db.prisma.billingOrganisationContract.create({
      data: { ...(await captureTestOrganisationFinancialBinding(db.prisma, orgId)), orgId, reference: `ref-${randomUUID().slice(0, 8)}`, name: 'Sweep' },
    });
    const version = await db.prisma.billingOrganisationContractVersion.create({
      data: { contractId: contract.id, version: 1, usageMarkupBps: 0, currency: 'USD', paymentTermsDays: 30, effectiveFromMonth: '2030-11' },
    });
    const term = await db.prisma.billingContractServiceTerm.create({
      data: { contractVersionId: version.id, serviceId: service.id, tariffId: contractTariff.id, monthlyAmountMinor: 1000n },
    });
    const seatSub = await db.prisma.billingSeatSubscription.create({
      data: {
        contractServiceTermId: term.id, serviceId: service.id, tariffId: contractTariff.id,
        orgId, teamId: null, scope: 'ORGANISATION', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        unitAmountMinor: 1000n, currency: 'USD', activatedAt: now, baselineCapturedAt: now,
        commercialEffectiveAt: now, endedAt,
      },
    });
    const invRoot = await db.prisma.teamInvite.create({
      data: {
        orgId, teamId: delTeam.id, email: 'paid-accepted@example.test', inviteName: 'Secret Name',
        invitedByName: 'Inviter', invitedByEmail: 'inv@example.test', billingSeatRequired: true,
        revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now,
      },
    });
    const invPaidAccepted = await db.prisma.teamInvite.create({
      data: {
        orgId, teamId: delTeam.id, email: 'paid-accepted@example.test', inviteName: 'Secret Name 2',
        invitedByName: 'Inviter', resendOfId: invRoot.id, billingSeatSourceInviteId: invRoot.id,
        billingSeatRequired: true, acceptedAt: now, acceptedUserId: outsiderId, lastSentAt: now,
      },
    });
    const invPaidPending = await db.prisma.teamInvite.create({
      data: {
        orgId, teamId: delTeam.id, email: 'paid-pending@example.test', inviteName: 'Pending Name',
        billingSeatRequired: true, lastSentAt: now,
      },
    });
    // Standalone initially-funded pending invite (no BillingAutomaticSeatChange row): must close
    // via UPDATE (firing `billing_invitation_seat_closed`) rather than physical DELETE.
    const invInitiallyFunded = await db.prisma.teamInvite.create({
      data: {
        orgId, teamId: delTeam.id, email: 'initial-funded@example.test', inviteName: 'Initial Funded',
        billingSeatRequired: true, billingSeatSubscriptionId: seatSub.id, billingSeatFundedAt: now,
        lastSentAt: now,
      },
    });
    const invFreeRoot = await db.prisma.teamInvite.create({
      data: { orgId, teamId: delTeam.id, email: 'free@example.test', revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now },
    });
    const invFreeLeaf = await db.prisma.teamInvite.create({
      data: { orgId, teamId: delTeam.id, email: 'free@example.test', resendOfId: invFreeRoot.id, lastSentAt: now },
    });
    const invCrossRoot = await db.prisma.teamInvite.create({
      data: { orgId, teamId: crossTeamA.id, email: 'cross@example.test', billingSeatRequired: true, revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now },
    });
    await db.prisma.teamInvite.create({
      data: { orgId, teamId: crossTeamB.id, email: 'cross@example.test', billingSeatRequired: true, billingSeatSourceInviteId: invCrossRoot.id, lastSentAt: now },
    });
    const invErasedUser = await db.prisma.teamInvite.create({
      data: {
        orgId, teamId, email: erasedEmail, inviteName: 'Erased Invitee',
        billingSeatRequired: true, lastSentAt: now,
      },
    });
    await db.prisma.billingAutomaticSeatChange.createMany({
      data: [
        { seatSubscriptionId: seatSub.id, inviteId: invPaidAccepted.id, delta: 1, fromQuantity: 0, toQuantity: 1, effectiveAt: now },
        { seatSubscriptionId: seatSub.id, inviteId: invPaidPending.id, delta: 1, fromQuantity: 1, toQuantity: 2, effectiveAt: now },
        { seatSubscriptionId: seatSub.id, inviteId: invErasedUser.id, delta: 1, fromQuantity: 2, toQuantity: 3, effectiveAt: now },
      ],
    });
    // Activate the Nessie anniversary paid-seat scope so `billing_anniversary_admission` fires on UPDATE.
    const assignment = await db.prisma.billingTariffAssignment.create({
      data: { serviceId: service.id, tariffId: nessieAnnivTariff.id, orgId, scope: 'ORGANISATION', scopeKey: orgId },
    });
    await db.prisma.billingTariffTermEvent.create({
      data: {
        serviceId: service.id, source: 'ORGANISATION', scopeKey: orgId,
        effectiveFromMonth: '2020-01', tariffId: nessieAnnivTariff.id, assignmentId: assignment.id, reason: 'test',
      },
    });
    const paidScope = await db.prisma.$queryRaw<{ tariff_id: string }[]>`
      SELECT tariff_id FROM billing_nessie_paid_seat_scope(${orgId}, ${delTeam.id})
    `;
    expect(paidScope).toHaveLength(1);

    // 1) Sweep team with paid seat changes + initially-funded invite + free resend chain under active Nessie trigger.
    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'TEAM', delTeam.id, 'RETAIN_REFERENCE');
      expect(preview.retainedEvidence.some((e) => e.model === 'BillingAutomaticSeatChange')).toBe(true);
      await sweepDeletion(tx as typeof db.prisma, preview, false);
    });
    expect((await db.prisma.team.findUniqueOrThrow({ where: { id: delTeam.id } })).lifecycleStatus).toBe('DELETED');
    const keptDelInvites = await db.prisma.teamInvite.findMany({
      where: { teamId: delTeam.id },
      select: { id: true, inviteName: true, invitedByName: true, acceptedUserId: true, revokedAt: true, billingSeatEndedAt: true, identityErasedAt: true },
    });
    expect(keptDelInvites.map((r) => r.id).sort()).toEqual(
      [invInitiallyFunded.id, invPaidAccepted.id, invPaidPending.id, invRoot.id].sort(),
    );
    expect(keptDelInvites.every((r) => r.inviteName === null && r.invitedByName === null && r.identityErasedAt !== null)).toBe(true);
    expect(keptDelInvites.find((r) => r.id === invPaidAccepted.id)?.acceptedUserId).toBe(outsiderId);
    expect(keptDelInvites.find((r) => r.id === invPaidPending.id)?.revokedAt).not.toBeNull();
    const closedInitial = keptDelInvites.find((r) => r.id === invInitiallyFunded.id);
    expect(closedInitial?.revokedAt).not.toBeNull();
    expect(closedInitial?.billingSeatEndedAt).not.toBeNull();
    expect(await db.prisma.teamInvite.count({ where: { id: { in: [invFreeRoot.id, invFreeLeaf.id] } } })).toBe(0);

    // 2) Cross-team paid invite dependency (no seat-change row) soft-deletes crossTeamA safely.
    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'TEAM', crossTeamA.id, 'RETAIN_REFERENCE');
      expect(preview.retainedEvidence.length).toBeGreaterThan(0);
      await sweepDeletion(tx as typeof db.prisma, preview, false);
    });
    expect((await db.prisma.team.findUniqueOrThrow({ where: { id: crossTeamA.id } })).lifecycleStatus).toBe('DELETED');

    // 3) User erasure under active Nessie paid-seat trigger retains billing row but hides it from operational history.
    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'USER', erasedUser.id, 'ERASE_REFERENCE');
      expect(preview.retainedEvidence.some((e) => e.model === 'BillingAutomaticSeatChange')).toBe(true);
      await eraseOperationalIdentity(tx as typeof db.prisma, erasedUser.id, 'ERASE_REFERENCE');
    });
    const list = await listTeamInvites({ orgId, teamId, domain: DOMAIN }, { prisma: db.prisma });
    expect(list.data.some((i) => i.id === invErasedUser.id)).toBe(false);
    await expect(
      getTeamInvite({ orgId, teamId, inviteId: invErasedUser.id, domain: DOMAIN }, { prisma: db.prisma }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
