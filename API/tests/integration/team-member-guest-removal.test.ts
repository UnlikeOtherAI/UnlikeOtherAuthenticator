import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { validateConfigFields } from '../../src/services/config.service.js';
import { removeTeamMember } from '../../src/services/team.service.members.js';
import { baseClientConfigPayload } from '../helpers/test-config.js';
import { createTestDb } from '../helpers/test-db.js';

const hasDatabase = Boolean(process.env.DATABASE_URL);
const domain = 'client.example.com';

/**
 * A guest belongs to the organisation only through the teams it was invited to. Before this, the
 * "cannot leave your last team" rule refused every removal of a guest of one team, which is almost
 * every guest: products could invite a guest and never take them out again.
 */
describe.skipIf(!hasDatabase)('removing a guest from a team', () => {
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
    await handle.prisma.refreshToken.deleteMany();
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

  /** An organisation with two teams, its owner in both, and `person` in the given teams. */
  async function seed(person: { orgRole: string; teamRoles: string[] }) {
    const owner = await handle.prisma.user.create({
      data: { email: 'owner@example.com', userKey: 'owner@example.com' }, select: { id: true },
    });
    const target = await handle.prisma.user.create({
      data: { email: 'person@outside.example', userKey: 'person@outside.example' }, select: { id: true },
    });
    const org = await handle.prisma.organisation.create({
      data: { domain, name: 'Org', slug: 'org', ownerId: owner.id }, select: { id: true },
    });
    await handle.prisma.orgMember.create({ data: { orgId: org.id, userId: owner.id, role: 'owner' } });
    await handle.prisma.orgMember.create({ data: { orgId: org.id, userId: target.id, role: person.orgRole } });
    const teams: string[] = [];
    for (const name of ['Client Work', 'Second Client']) {
      const team = await handle.prisma.team.create({
        data: { orgId: org.id, name, slug: name.toLowerCase().replace(' ', '-') }, select: { id: true },
      });
      teams.push(team.id);
      await handle.prisma.teamMember.create({ data: { teamId: team.id, userId: owner.id, teamRole: 'owner' } });
    }
    for (const [index, teamRole] of person.teamRoles.entries()) {
      await handle.prisma.teamMember.create({
        data: { teamId: teams[index]!, userId: target.id, teamRole,
          ...(teamRole === 'guest' ? { guestDomain: domain } : {}) },
      });
    }
    return { ownerId: owner.id, userId: target.id, orgId: org.id, teamIds: teams };
  }

  const remove = (seeded: Awaited<ReturnType<typeof seed>>, teamId: string) => removeTeamMember(
    { orgId: seeded.orgId, teamId, domain, actorUserId: seeded.ownerId, userId: seeded.userId, config },
    { prisma: handle.prisma },
  );

  const standing = async (seeded: Awaited<ReturnType<typeof seed>>) => ({
    org: (await handle.prisma.orgMember.findUniqueOrThrow({
      where: { orgId_userId: { orgId: seeded.orgId, userId: seeded.userId } }, select: { status: true },
    })).status,
    teams: (await handle.prisma.teamMember.findMany({
      where: { userId: seeded.userId }, orderBy: { teamId: 'asc' }, select: { teamId: true, status: true },
    })).map((row) => row.status),
  });

  it('ends a guest of one team in the organisation too, with their sessions', async () => {
    const seeded = await seed({ orgRole: 'guest', teamRoles: ['guest'] });
    const session = await handle.prisma.refreshToken.create({
      data: {
        userId: seeded.userId, orgId: seeded.orgId, teamId: seeded.teamIds[0]!, domain,
        clientId: 'client', configUrl: 'https://client.example.com/config', tokenHash: 'hash-guest-session',
        familyId: 'family-guest-session',
        expiresAt: new Date(Date.now() + 60_000),
      },
      select: { id: true },
    });

    await expect(remove(seeded, seeded.teamIds[0]!)).resolves.toEqual({ removed: true });

    expect(await standing(seeded)).toEqual({ org: 'REMOVED', teams: ['REMOVED'] });
    const revoked = await handle.prisma.refreshToken.findUniqueOrThrow({
      where: { id: session.id }, select: { revokedAt: true },
    });
    expect(revoked.revokedAt).not.toBeNull();
    const audit = await handle.prisma.orgAuditLog.findMany({
      where: { orgId: seeded.orgId }, select: { action: true },
    });
    expect(audit.map((row) => row.action).sort()).toEqual(['member.removed', 'team_member.removed']);
  });

  it('keeps a guest of two teams in the organisation when one team removes them', async () => {
    const seeded = await seed({ orgRole: 'guest', teamRoles: ['guest', 'guest'] });

    await remove(seeded, seeded.teamIds[0]!);

    expect(await standing(seeded)).toEqual({ org: 'ACTIVE', teams: expect.arrayContaining(['REMOVED', 'ACTIVE']) });
  });

  it('still refuses to take a member out of their last team', async () => {
    const seeded = await seed({ orgRole: 'member', teamRoles: ['member'] });

    await expect(remove(seeded, seeded.teamIds[0]!)).rejects.toMatchObject({ statusCode: 400 });

    expect(await standing(seeded)).toEqual({ org: 'ACTIVE', teams: ['ACTIVE'] });
  });

  it('still refuses a member of the organisation who is a guest of their only team', async () => {
    const seeded = await seed({ orgRole: 'member', teamRoles: ['guest'] });

    await expect(remove(seeded, seeded.teamIds[0]!)).rejects.toMatchObject({ statusCode: 400 });

    expect(await standing(seeded)).toEqual({ org: 'ACTIVE', teams: ['ACTIVE'] });
  });
});
