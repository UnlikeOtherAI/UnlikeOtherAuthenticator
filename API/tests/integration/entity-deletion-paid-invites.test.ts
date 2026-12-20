import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { previewEntityDeletion } from '../../src/services/entity-deletion-preview.service.js';
import { eraseOperationalIdentity, sweepDeletion } from '../../src/services/entity-deletion-sweep.service.js';
import { getTeamInvite, listTeamInvites } from '../../src/services/team-invite.service.management.js';
import { captureTestOrganisationFinancialBinding } from '../helpers/organisation-financial-binding.js';
import { createTestDb } from '../helpers/test-db.js';

const DOMAIN = 'paid-invite-deletion.example.test';
if (!process.env.DATABASE_URL) throw new Error('Real PostgreSQL DATABASE_URL is required');

describe('entity deletion with paid, funded-replacement, and cross-team invitations', () => {
  let db: NonNullable<Awaited<ReturnType<typeof createTestDb>>>;
  const saved = {
    DATABASE_URL: process.env.DATABASE_URL,
    SHARED_SECRET: process.env.SHARED_SECRET,
  };

  beforeAll(async () => {
    const created = await createTestDb();
    if (!created) throw new Error('Real PostgreSQL DATABASE_URL is required');
    db = created;
    process.env.DATABASE_URL = db.databaseUrl;
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    if (db) await db.cleanup();
  });

  it('closes initially-funded invitations and pending funded replacements with exact -1 seat reductions under active Nessie triggers', async () => {
    const now = new Date();
    const endedAt = new Date(now.getTime() + 60_000);
    const [owner, acceptedUser, erasedUser] = await Promise.all([
      db.prisma.user.create({ data: { email: `owner-${randomUUID()}@example.test`, userKey: randomUUID(), domain: DOMAIN } }),
      db.prisma.user.create({ data: { email: `acc-${randomUUID()}@example.test`, userKey: randomUUID(), domain: DOMAIN } }),
      db.prisma.user.create({ data: { email: `erased-${randomUUID()}@example.test`, userKey: randomUUID(), domain: DOMAIN } }),
    ]);
    const org = await db.prisma.organisation.create({
      data: { domain: DOMAIN, name: 'Paid Org', slug: `paid-${randomUUID().slice(0, 8)}`, ownerId: owner.id },
    });
    const [activeTeam, delTeam, crossTeamA, crossTeamB] = await Promise.all([
      db.prisma.team.create({ data: { orgId: org.id, name: 'Active', slug: 'active', isDefault: true } }),
      db.prisma.team.create({ data: { orgId: org.id, name: 'Paid Sweep', slug: 'paid-sweep' } }),
      db.prisma.team.create({ data: { orgId: org.id, name: 'Cross A', slug: 'cross-a' } }),
      db.prisma.team.create({ data: { orgId: org.id, name: 'Cross B', slug: 'cross-b' } }),
    ]);
    await db.prisma.orgMember.create({ data: { orgId: org.id, userId: owner.id, role: 'owner' } });

    const service = await db.prisma.billingService.create({
      data: { identifier: 'nessie', name: 'Nessie', active: true },
    });
    const manualTariff = await db.prisma.billingTariff.create({
      data: {
        serviceId: service.id, key: `manual-${randomUUID().slice(0, 8)}`, version: 1, name: 'Manual',
        mode: 'CUSTOM', collectionMode: 'MANUAL', markupBps: 0, currency: 'USD',
        monthlyChargeBasis: 'PER_SEAT', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        anniversarySeats: false, monthlyAmountMinor: 1000n,
      },
    });
    const annivTariff = await db.prisma.billingTariff.create({
      data: {
        serviceId: service.id, key: `anniv-${randomUUID().slice(0, 8)}`, version: 1, name: 'Anniv',
        mode: 'CUSTOM', collectionMode: 'STRIPE', usagePaymentMode: 'PREPAID', markupBps: 0, currency: 'USD',
        monthlyChargeBasis: 'PER_SEAT', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        anniversarySeats: true, monthlyAmountMinor: 1000n,
      },
    });
    const contract = await db.prisma.billingOrganisationContract.create({
      data: { ...(await captureTestOrganisationFinancialBinding(db.prisma, org.id)), orgId: org.id, reference: `ref-${randomUUID().slice(0, 8)}`, name: 'Contract' },
    });
    const version = await db.prisma.billingOrganisationContractVersion.create({
      data: { contractId: contract.id, version: 1, usageMarkupBps: 0, currency: 'USD', paymentTermsDays: 30, effectiveFromMonth: '2030-11' },
    });
    const term = await db.prisma.billingContractServiceTerm.create({
      data: { contractVersionId: version.id, serviceId: service.id, tariffId: manualTariff.id, monthlyAmountMinor: 1000n },
    });
    const seatSub = await db.prisma.billingSeatSubscription.create({
      data: {
        contractServiceTermId: term.id, serviceId: service.id, tariffId: manualTariff.id,
        orgId: org.id, teamId: null, scope: 'ORGANISATION', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        unitAmountMinor: 1000n, currency: 'USD', activatedAt: now, baselineCapturedAt: now,
        commercialEffectiveAt: now, endedAt,
      },
    });

    const invAccRoot = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: delTeam.id, email: 'acc@example.test', inviteName: 'Root',
        invitedByName: 'Inviter', billingSeatRequired: true, revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now,
      },
    });
    const invAccPaid = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: delTeam.id, email: 'acc@example.test', inviteName: 'Accepted',
        resendOfId: invAccRoot.id, billingSeatSourceInviteId: invAccRoot.id, billingSeatRequired: true,
        acceptedAt: now, acceptedUserId: acceptedUser.id, lastSentAt: now,
      },
    });
    // Standalone initially-funded pending invitation (no BillingAutomaticSeatChange row).
    const invInitial = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: delTeam.id, email: 'initial@example.test', inviteName: 'Initial',
        billingSeatRequired: true, billingSeatSubscriptionId: seatSub.id, billingSeatFundedAt: now, lastSentAt: now,
      },
    });
    // Funded root marked REPLACED + pending replacement carrying only billingSeatSourceInviteId.
    const invFundedRoot = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: delTeam.id, email: 'resent-funded@example.test', inviteName: 'Funded Root',
        billingSeatRequired: true, billingSeatSubscriptionId: seatSub.id, billingSeatFundedAt: now,
        revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now,
      },
    });
    const invFundedReplacement = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: delTeam.id, email: 'resent-funded@example.test', inviteName: 'Funded Replacement',
        billingSeatRequired: true, resendOfId: invFundedRoot.id, billingSeatSourceInviteId: invFundedRoot.id,
        lastSentAt: now,
      },
    });
    const invFreeRoot = await db.prisma.teamInvite.create({
      data: { orgId: org.id, teamId: delTeam.id, email: 'free@example.test', revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now },
    });
    const invFreeLeaf = await db.prisma.teamInvite.create({
      data: { orgId: org.id, teamId: delTeam.id, email: 'free@example.test', resendOfId: invFreeRoot.id, lastSentAt: now },
    });
    const invCrossRoot = await db.prisma.teamInvite.create({
      data: { orgId: org.id, teamId: crossTeamA.id, email: 'cross@example.test', revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now },
    });
    await db.prisma.teamInvite.create({
      data: { orgId: org.id, teamId: crossTeamB.id, email: 'cross@example.test', billingSeatSourceInviteId: invCrossRoot.id, lastSentAt: now },
    });
    const invErasedUser = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: activeTeam.id, email: erasedUser.email ?? 'missing@example.test',
        inviteName: 'Erased', billingSeatRequired: true, lastSentAt: now,
      },
    });
    await db.prisma.billingAutomaticSeatChange.createMany({
      data: [
        // Represent 4 active seats (2 initial-checkout seats + 2 additional invitation seats) so
        // closing 3 pending paid invitations reduces 4 -> 3 -> 2 -> 1 without going negative.
        { seatSubscriptionId: seatSub.id, inviteId: invAccPaid.id, delta: 1, fromQuantity: 2, toQuantity: 3, effectiveAt: now },
        { seatSubscriptionId: seatSub.id, inviteId: invErasedUser.id, delta: 1, fromQuantity: 3, toQuantity: 4, effectiveAt: now },
      ],
    });
    // Activate Nessie anniversary paid-seat scope so `billing_anniversary_admission` fires on UPDATE.
    const assignment = await db.prisma.billingTariffAssignment.create({
      data: { serviceId: service.id, tariffId: annivTariff.id, orgId: org.id, scope: 'ORGANISATION', scopeKey: org.id },
    });
    await db.prisma.billingTariffTermEvent.create({
      data: {
        serviceId: service.id, source: 'ORGANISATION', scopeKey: org.id,
        effectiveFromMonth: '2020-01', tariffId: annivTariff.id, assignmentId: assignment.id, reason: 'test',
      },
    });
    const scopeRows = await db.prisma.$queryRaw<{ tariff_id: string }[]>`
      SELECT tariff_id FROM billing_nessie_paid_seat_scope(${org.id}, ${delTeam.id})
    `;
    expect(scopeRows).toHaveLength(1);

    // 1) Sweep delTeam: closes initial-funded + funded-replacement with exactly one -1 reduction each.
    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'TEAM', delTeam.id, 'RETAIN_REFERENCE');
      expect(preview.retainedEvidence.some((e) => e.model === 'BillingAutomaticSeatChange')).toBe(true);
      await sweepDeletion(tx as typeof db.prisma, preview, false);
    });
    expect((await db.prisma.team.findUniqueOrThrow({ where: { id: delTeam.id } })).lifecycleStatus).toBe('DELETED');
    const kept = await db.prisma.teamInvite.findMany({
      where: { teamId: delTeam.id },
      select: { id: true, inviteName: true, acceptedUserId: true, revokedAt: true, billingSeatEndedAt: true, identityErasedAt: true },
    });
    expect(kept.map((r) => r.id).sort()).toEqual(
      [invAccPaid.id, invAccRoot.id, invFundedReplacement.id, invFundedRoot.id, invInitial.id].sort(),
    );
    expect(kept.every((r) => r.inviteName === null && r.identityErasedAt !== null)).toBe(true);
    expect(kept.find((r) => r.id === invAccPaid.id)?.acceptedUserId).toBe(acceptedUser.id);
    expect(kept.find((r) => r.id === invInitial.id)?.billingSeatEndedAt).not.toBeNull();
    expect(kept.find((r) => r.id === invFundedRoot.id)?.billingSeatEndedAt).not.toBeNull();
    expect(kept.find((r) => r.id === invFundedReplacement.id)?.revokedAt).not.toBeNull();
    const reductions = await db.prisma.billingAutomaticSeatChange.findMany({
      where: { seatSubscriptionId: seatSub.id, delta: -1 },
      select: { inviteId: true },
    });
    expect(reductions.map((r) => r.inviteId).sort()).toEqual([invFundedRoot.id, invInitial.id].sort());
    expect(await db.prisma.teamInvite.count({ where: { id: { in: [invFreeRoot.id, invFreeLeaf.id] } } })).toBe(0);

    // 2) Single-team deletion of crossTeamA retains cross-team root and soft-deletes crossTeamA.
    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'TEAM', crossTeamA.id, 'RETAIN_REFERENCE');
      expect(preview.retainedEvidence.length).toBeGreaterThan(0);
      await sweepDeletion(tx as typeof db.prisma, preview, false);
    });
    expect((await db.prisma.team.findUniqueOrThrow({ where: { id: crossTeamA.id } })).lifecycleStatus).toBe('DELETED');

    // 3) User erasure under active Nessie trigger hides retained paid invite from operational reads.
    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'USER', erasedUser.id, 'ERASE_REFERENCE');
      expect(preview.retainedEvidence.some((e) => e.model === 'BillingAutomaticSeatChange')).toBe(true);
      await eraseOperationalIdentity(tx as typeof db.prisma, erasedUser.id, 'ERASE_REFERENCE');
    });
    const list = await listTeamInvites({ orgId: org.id, teamId: activeTeam.id, domain: DOMAIN }, { prisma: db.prisma });
    expect(list.data.some((i) => i.id === invErasedUser.id)).toBe(false);
    await expect(
      getTeamInvite({ orgId: org.id, teamId: activeTeam.id, inviteId: invErasedUser.id, domain: DOMAIN }, { prisma: db.prisma }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('agrees between organisation preview and sweep for sibling-team unfunded invite chains', async () => {
    const now = new Date();
    const owner = await db.prisma.user.create({
      data: { email: `org-owner-${randomUUID()}@example.test`, userKey: randomUUID(), domain: DOMAIN },
    });
    const org = await db.prisma.organisation.create({
      data: { domain: DOMAIN, name: 'Cross Org', slug: `cross-org-${randomUUID().slice(0, 8)}`, ownerId: owner.id },
    });
    const [teamA, teamB] = await Promise.all([
      db.prisma.team.create({ data: { orgId: org.id, name: 'Team A', slug: 'team-a', isDefault: true } }),
      db.prisma.team.create({ data: { orgId: org.id, name: 'Team B', slug: 'team-b' } }),
    ]);
    await db.prisma.orgMember.create({ data: { orgId: org.id, userId: owner.id, role: 'owner' } });
    const root = await db.prisma.teamInvite.create({
      data: { orgId: org.id, teamId: teamA.id, email: 'sib@example.test', revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now },
    });
    const child = await db.prisma.teamInvite.create({
      data: { orgId: org.id, teamId: teamB.id, email: 'sib@example.test', billingSeatSourceInviteId: root.id, lastSentAt: now },
    });

    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'ORGANISATION', org.id, 'ERASE_REFERENCE');
      // Sibling-team unfunded invites within the same org deletion must NOT overstate retained evidence.
      expect(preview.retainedEvidence).toEqual([]);
      await tx.organisation.update({ where: { id: org.id }, data: { lifecycleStatus: 'DELETING' } });
      await sweepDeletion(tx as typeof db.prisma, preview, false);
    });

    expect(await db.prisma.teamInvite.count({ where: { id: { in: [root.id, child.id] } } })).toBe(0);
    expect(await db.prisma.team.count({ where: { id: { in: [teamA.id, teamB.id] } } })).toBe(0);
    expect(await db.prisma.organisation.findUnique({ where: { id: org.id } })).toBeNull();
  });

  it('closes replacements of queued +1 seat additions and soft-deletes mixed sibling teams during org deletion', async () => {
    const now = new Date();
    const endedAt = new Date(now.getTime() + 60_000);
    const owner = await db.prisma.user.create({
      data: { email: `mix-owner-${randomUUID()}@example.test`, userKey: randomUUID(), domain: DOMAIN },
    });
    const org = await db.prisma.organisation.create({
      data: { domain: DOMAIN, name: 'Mixed Org', slug: `mix-org-${randomUUID().slice(0, 8)}`, ownerId: owner.id },
    });
    const [teamA, teamB] = await Promise.all([
      db.prisma.team.create({ data: { orgId: org.id, name: 'Team Alpha', slug: 'team-alpha', isDefault: true } }),
      db.prisma.team.create({ data: { orgId: org.id, name: 'Team Beta', slug: 'team-beta' } }),
    ]);
    await db.prisma.orgMember.create({ data: { orgId: org.id, userId: owner.id, role: 'owner' } });

    const service = await db.prisma.billingService.create({
      data: { identifier: `mix-svc-${randomUUID().slice(0, 8)}`, name: 'Mix Svc', active: true },
    });
    const tariff = await db.prisma.billingTariff.create({
      data: {
        serviceId: service.id, key: `mix-t-${randomUUID().slice(0, 8)}`, version: 1, name: 'Mix Manual',
        mode: 'CUSTOM', collectionMode: 'MANUAL', markupBps: 0, currency: 'USD',
        monthlyChargeBasis: 'PER_SEAT', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        anniversarySeats: false, monthlyAmountMinor: 1000n,
      },
    });
    const contract = await db.prisma.billingOrganisationContract.create({
      data: { ...(await captureTestOrganisationFinancialBinding(db.prisma, org.id)), orgId: org.id, reference: `mix-${randomUUID().slice(0, 8)}`, name: 'Mix' },
    });
    const version = await db.prisma.billingOrganisationContractVersion.create({
      data: { contractId: contract.id, version: 1, usageMarkupBps: 0, currency: 'USD', paymentTermsDays: 30, effectiveFromMonth: '2030-11' },
    });
    const term = await db.prisma.billingContractServiceTerm.create({
      data: { contractVersionId: version.id, serviceId: service.id, tariffId: tariff.id, monthlyAmountMinor: 1000n },
    });
    const seatSub = await db.prisma.billingSeatSubscription.create({
      data: {
        contractServiceTermId: term.id, serviceId: service.id, tariffId: tariff.id,
        orgId: org.id, teamId: null, scope: 'ORGANISATION', seatPolicy: 'AUTOMATIC', seatChargeTiming: 'PRORATED',
        unitAmountMinor: 1000n, currency: 'USD', activatedAt: now, baselineCapturedAt: now,
        commercialEffectiveAt: now, endedAt,
      },
    });

    // Team A holds an unfunded root with a queued (uncompleted) +1 addition; Team B holds its
    // pending replacement carrying only `billingSeatSourceInviteId`.
    const queuedRoot = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: teamA.id, email: 'queued-mix@example.test',
        billingSeatRequired: true, revokedAt: now, revokedReason: 'REPLACED', lastSentAt: now,
      },
    });
    const queuedReplacement = await db.prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: teamB.id, email: 'queued-mix@example.test',
        billingSeatRequired: true, resendOfId: queuedRoot.id, billingSeatSourceInviteId: queuedRoot.id,
        lastSentAt: now,
      },
    });
    await db.prisma.billingAutomaticSeatChange.create({
      data: {
        seatSubscriptionId: seatSub.id, inviteId: queuedRoot.id,
        delta: 1, fromQuantity: 1, toQuantity: 2, effectiveAt: now,
      },
    });

    await db.prisma.$transaction(async (tx) => {
      const preview = await previewEntityDeletion(tx as typeof db.prisma, 'ORGANISATION', org.id, 'RETAIN_REFERENCE');
      // Both Team A (root) and Team B (replacement) must appear in retained evidence.
      expect(preview.retainedEvidence.some((e) => e.scope === 'TEAM' && e.targetId === teamA.id)).toBe(true);
      expect(preview.retainedEvidence.some((e) => e.scope === 'TEAM' && e.targetId === teamB.id)).toBe(true);
      await tx.organisation.update({ where: { id: org.id }, data: { lifecycleStatus: 'DELETING' } });
      await sweepDeletion(tx as typeof db.prisma, preview, false);
    });

    expect((await db.prisma.team.findUniqueOrThrow({ where: { id: teamA.id } })).lifecycleStatus).toBe('DELETED');
    expect((await db.prisma.team.findUniqueOrThrow({ where: { id: teamB.id } })).lifecycleStatus).toBe('DELETED');
    const updatedRoot = await db.prisma.teamInvite.findUniqueOrThrow({ where: { id: queuedRoot.id } });
    const updatedRepl = await db.prisma.teamInvite.findUniqueOrThrow({ where: { id: queuedReplacement.id } });
    expect(updatedRoot.billingSeatEndedAt).not.toBeNull();
    expect(updatedRepl.revokedAt).not.toBeNull();
    expect(updatedRepl.identityErasedAt).not.toBeNull();
    // Unattempted adjacent +1 and -1 are cancelled together without charge by `billing_end_invitation_seat`.
    const changes = await db.prisma.billingAutomaticSeatChange.findMany({
      where: { seatSubscriptionId: seatSub.id, inviteId: queuedRoot.id },
      orderBy: { id: 'asc' },
      select: { delta: true, cancelledWithoutCharge: true, completedAt: true },
    });
    expect(changes).toHaveLength(2);
    expect(changes.map((c) => c.delta)).toEqual([1, -1]);
    expect(changes.every((c) => c.cancelledWithoutCharge && c.completedAt !== null)).toBe(true);
  });
});
