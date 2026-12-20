import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runInTransaction } from '../../src/db/tenant-context.js';
import { validateConfigFields } from '../../src/services/config.service.js';
import {
  productOrgMemberWhere,
  productTeamAuthorityWhere,
  productTeamInviteWhere,
  productTeamMemberWhere,
} from '../../src/services/guest-membership.js';
import { getActiveUserOrgContext } from '../../src/services/org-context.service.js';
import { acceptTeamInviteWithinTransaction } from '../../src/services/team-invite.service.js';
import { baseClientConfigPayload } from '../helpers/test-config.js';
import { createTestDb } from '../helpers/test-db.js';

const hasDatabase = Boolean(process.env.DATABASE_URL);
/** The product that invites the guest (the test config's domain). */
const domain = 'client.example.com';
/** The product that created the organisation: it serves the team, but never invited the guest. */
const ownerDomain = 'owner-product.example';

/**
 * Accepting a guest invitation against a real database (role-grants.ts GUEST_ROLE). The unit tests
 * mock Prisma, so they could not see that the final membership check hid the guest row it had just
 * written: on 2026-12-20 every guest invitation in production failed with AUTHENTICATION_FAILED.
 * The organisation belongs to another product than the one that invites, as Nessie's teams in
 * DeepWater's organisations do: the guest must reach the inviting product, and only it.
 */
describe.skipIf(!hasDatabase)('accepting a guest invitation', () => {
  let handle: Awaited<ReturnType<typeof createTestDb>>;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    handle = await createTestDb();
    if (!handle) throw new Error('DATABASE_URL is required for DB-backed tests');
    process.env.DATABASE_URL = handle.databaseUrl;
  });

  afterAll(async () => {
    if (originalDatabaseUrl === undefined) Reflect.deleteProperty(process.env, 'DATABASE_URL');
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (handle) await handle.cleanup();
  });

  beforeEach(async () => {
    await handle.prisma.teamInvite.deleteMany();
    await handle.prisma.teamMember.deleteMany();
    await handle.prisma.orgMember.deleteMany();
    await handle.prisma.team.deleteMany();
    await handle.prisma.organisation.deleteMany();
    await handle.prisma.user.deleteMany();
  });

  const config = validateConfigFields(
    baseClientConfigPayload({
      org_features: {
        enabled: true,
        max_members_per_org: 100,
        max_members_per_team: 100,
        max_team_memberships_per_user: 100,
        org_roles: ['owner', 'admin', 'member', 'guest'],
        team_roles: ['owner', 'admin', 'member', 'guest'],
      },
    }),
  );

  async function seed() {
    const owner = await handle.prisma.user.create({
      data: { email: 'owner@example.com', userKey: 'owner@example.com' },
      select: { id: true },
    });
    const guest = await handle.prisma.user.create({
      data: { email: 'guest@outside.example', userKey: 'guest@outside.example' },
      select: { id: true },
    });
    const org = await handle.prisma.organisation.create({
      data: { domain: ownerDomain, name: 'Guest Org', slug: 'guest-org', ownerId: owner.id },
      select: { id: true },
    });
    await handle.prisma.orgMember.create({ data: { orgId: org.id, userId: owner.id, role: 'owner' } });
    const team = await handle.prisma.team.create({
      data: { orgId: org.id, name: 'Client Work', slug: 'client-work' },
      select: { id: true },
    });
    const otherTeam = await handle.prisma.team.create({
      data: { orgId: org.id, name: 'Internal', slug: 'internal' },
      select: { id: true },
    });
    for (const teamId of [team.id, otherTeam.id]) {
      await handle.prisma.teamMember.create({ data: { teamId, userId: owner.id, teamRole: 'owner' } });
    }
    const now = new Date();
    const invite = await handle.prisma.teamInvite.create({
      data: {
        orgId: org.id,
        teamId: team.id,
        email: 'guest@outside.example',
        teamRole: 'guest',
        clientReference: 'project-guest-1',
        issuerDomain: domain,
        invitedByUserId: owner.id,
        lastSentAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      },
      select: { id: true },
    });
    return { guestId: guest.id, orgId: org.id, teamId: team.id, otherTeamId: otherTeam.id, inviteId: invite.id };
  }

  const accept = (inviteId: string, userId: string) => runInTransaction(handle.prisma, (tx) =>
    acceptTeamInviteWithinTransaction({ prisma: tx, teamInviteId: inviteId, userId, config, now: new Date() }));

  const standing = async (orgId: string, teamId: string, userId: string) => ({
    org: await handle.prisma.orgMember.findUnique({
      where: { orgId_userId: { orgId, userId } }, select: { role: true, status: true },
    }),
    team: await handle.prisma.teamMember.findFirst({
      where: { teamId, userId }, select: { teamRole: true, status: true, guestDomain: true },
    }),
  });

  it('makes a newcomer a guest of the organisation and of the invited team, and repeats safely', async () => {
    const seeded = await seed();

    await expect(accept(seeded.inviteId, seeded.guestId)).resolves.toEqual({
      orgId: seeded.orgId, teamId: seeded.teamId,
    });
    expect(await standing(seeded.orgId, seeded.teamId, seeded.guestId)).toEqual({
      org: { role: 'guest', status: 'ACTIVE' },
      team: { teamRole: 'guest', status: 'ACTIVE', guestDomain: domain },
    });
    const invite = await handle.prisma.teamInvite.findUniqueOrThrow({
      where: { id: seeded.inviteId }, select: { acceptedUserId: true, clientReference: true },
    });
    expect(invite).toEqual({ acceptedUserId: seeded.guestId, clientReference: 'project-guest-1' });

    // Following the same link again is idempotent success for the person who accepted it.
    await expect(accept(seeded.inviteId, seeded.guestId)).resolves.toEqual({
      orgId: seeded.orgId, teamId: seeded.teamId,
    });
  });

  it('lifts an org guest to member once they hold a full membership of any team', async () => {
    const seeded = await seed();
    await accept(seeded.inviteId, seeded.guestId);

    await handle.prisma.teamMember.create({
      data: { teamId: seeded.otherTeamId, userId: seeded.guestId, teamRole: 'member' },
    });

    expect(await standing(seeded.orgId, seeded.teamId, seeded.guestId)).toEqual({
      org: { role: 'member', status: 'ACTIVE' },
      team: { teamRole: 'guest', status: 'ACTIVE', guestDomain: domain },
    });
  });

  it('shows the guest to the product that invited them, and to no other', async () => {
    const seeded = await seed();
    await accept(seeded.inviteId, seeded.guestId);
    const userId = seeded.guestId;

    await expect(getActiveUserOrgContext({ userId, domain, allowCrossDomain: true }, { prisma: handle.prisma }))
      .resolves.toMatchObject({
        org_id: seeded.orgId, org_role: 'guest', teams: [seeded.teamId], team_roles: { [seeded.teamId]: 'guest' },
      });
    // The organisation's own product never admitted this person.
    await expect(getActiveUserOrgContext({ userId, domain: ownerDomain }, { prisma: handle.prisma }))
      .resolves.toBeNull();

    for (const [product, visible] of [[domain, 1], [ownerDomain, 0]] as const) {
      expect(await handle.prisma.teamMember.count({ where: { userId, AND: [productTeamMemberWhere(product)] } }))
        .toBe(visible);
      expect(await handle.prisma.orgMember.count({ where: { userId, AND: [productOrgMemberWhere(userId, product)] } }))
        .toBe(visible);
      expect(await handle.prisma.team.count({
        where: { id: seeded.teamId, AND: [productTeamAuthorityWhere(userId, product)] },
      })).toBe(visible);
    }
  });

  it('offers a pending guest invitation only to the product that issued it', async () => {
    const seeded = await seed();
    for (const [product, visible] of [[domain, 1], [ownerDomain, 0]] as const) {
      expect(await handle.prisma.teamInvite.count({
        where: { id: seeded.inviteId, AND: [productTeamInviteWhere(product)] },
      })).toBe(visible);
    }
  });

  it('drops the guest product when a full invitation upgrades the membership', async () => {
    const seeded = await seed();
    await accept(seeded.inviteId, seeded.guestId);
    const now = new Date();
    const full = await handle.prisma.teamInvite.create({
      data: {
        orgId: seeded.orgId, teamId: seeded.teamId, email: 'guest@outside.example', teamRole: 'member',
        issuerDomain: ownerDomain, lastSentAt: now, expiresAt: new Date(now.getTime() + 60_000),
      },
      select: { id: true },
    });

    await accept(full.id, seeded.guestId);

    expect(await standing(seeded.orgId, seeded.teamId, seeded.guestId)).toEqual({
      org: { role: 'member', status: 'ACTIVE' },
      team: { teamRole: 'member', status: 'ACTIVE', guestDomain: null },
    });
  });

  it('refuses a guest invitation or membership that names no product', async () => {
    const seeded = await seed();
    const now = new Date();
    await expect(handle.prisma.teamInvite.create({
      data: {
        orgId: seeded.orgId, teamId: seeded.otherTeamId, email: 'other@outside.example', teamRole: 'guest',
        lastSentAt: now, expiresAt: new Date(now.getTime() + 60_000),
      },
    })).rejects.toThrow(/team_invites_guest_issuer_domain/);
    await expect(handle.prisma.teamMember.create({
      data: { teamId: seeded.otherTeamId, userId: seeded.guestId, teamRole: 'guest' },
    })).rejects.toThrow(/team_members_guest_domain/);
  });
});
