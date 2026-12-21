import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { ATTACKER_DOMAIN as product, VICTIM_DOMAIN as ownerProduct, useBackendRlsFixture } from '../helpers/backend-rls-fixture.js';
import { seedDomainSecret } from '../helpers/domain-secret.js';
import { hasDatabase, signAccessToken } from '../helpers/org-user-endpoints-helper.js';

/**
 * A guest's product shows them the people of their projects by name. The organisation here was
 * created by ANOTHER product, where backend mode answers 404 by design, so the guest's own named
 * read is the only way to those names.
 */
describe.skipIf(!hasDatabase)('a guest reading a team roster by name', () => {
  const { state, stubConfigs, url, seedOrg } = useBackendRlsFixture();
  let app: Awaited<ReturnType<typeof createApp>>;
  let seeded: Awaited<ReturnType<typeof seed>>;
  let bearer: string;

  async function seed() {
    const db = state.handle!.prisma;
    const org = await seedOrg({ domain: ownerProduct, name: 'Agency', slug: 'agency', ownerEmail: 'owner@example.com' });
    await db.user.update({ where: { id: org.ownerId }, data: { name: 'Olive Owner' } });
    const person = (email: string, name: string) => db.user.create({
      data: { email, userKey: email, name }, select: { id: true },
    });
    const guest = await person('guest@outside.example', 'Gus Guest');
    const colleague = await person('colleague@example.com', 'Cole League');
    const other = await db.team.create({ data: { orgId: org.orgId, name: 'Other', slug: 'other' }, select: { id: true } });
    await db.orgMember.createMany({ data: [
      { orgId: org.orgId, userId: guest.id, role: 'guest' },
      { orgId: org.orgId, userId: colleague.id, role: 'member' },
    ] });
    await db.teamMember.createMany({ data: [
      { teamId: org.teamId, userId: guest.id, teamRole: 'guest', guestDomain: product },
      { teamId: org.teamId, userId: colleague.id, teamRole: 'member' },
      { teamId: other.id, userId: org.ownerId, teamRole: 'owner' },
    ] });
    return { ...org, guestId: guest.id, colleagueId: colleague.id, otherTeamId: other.id };
  }

  beforeEach(async () => {
    seeded = await seed();
    bearer = await seedDomainSecret(state.handle!.prisma, product);
    await stubConfigs();
    app = await createApp();
  });

  afterEach(async () => { await app?.close(); });

  const read = async (path: string, asGuest = true) => {
    const token = await signAccessToken({
      subject: seeded.guestId, email: 'guest@outside.example', domain: product,
      secret: process.env.SHARED_SECRET!, issuer: process.env.AUTH_SERVICE_IDENTIFIER!,
      org: { orgId: seeded.orgId, orgRole: 'guest', teams: [seeded.teamId], team_roles: { [seeded.teamId]: 'guest' } },
    });
    return app.inject({
      method: 'GET', url: url(`/org/organisations/${seeded.orgId}${path}`),
      headers: { authorization: `Bearer ${bearer}`, ...(asGuest ? { 'x-uoa-access-token': `Bearer ${token}` } : {}) },
    });
  };
  const members = (teamId: string, ids?: string[]) =>
    `/teams/${teamId}/members?status=all${ids ? `&subject_ids=${ids.join(',')}` : ''}`;

  it('names the people the product asks about and nobody else', async () => {
    const response = await read(members(seeded.teamId, [seeded.ownerId, seeded.guestId]));

    expect(response.statusCode).toBe(200);
    const page = response.json();
    expect(page.data.map((row: { identity: { displayName: string } }) => row.identity.displayName).sort())
      .toEqual(['Gus Guest', 'Olive Owner']);
    expect(page).toMatchObject({
      total: 2,
      permissions: { addMember: false, removeMember: false, viewMemberEmail: false, searchMemberCandidates: false },
    });
    expect(response.body).not.toContain('@');
    expect(response.body).not.toContain('Cole League');
  });

  it('shows the picture of a person the product names', async () => {
    expect((await read(`/teams/${seeded.teamId}/people/${seeded.ownerId}/avatar`)).statusCode).toBe(200);
    expect((await read(`/teams/${seeded.otherTeamId}/people/${seeded.ownerId}/avatar`)).statusCode).toBe(403);
  });

  it('never says who is in the team', async () => {
    expect((await read(members(seeded.teamId))).statusCode).toBe(403);
    expect((await read('/members')).statusCode).toBe(403);
    expect((await read('/teams')).statusCode).toBe(403);
  });

  it('answers only for the team the guest was invited to', async () => {
    expect((await read(members(seeded.otherTeamId, [seeded.ownerId]))).statusCode).toBe(403);
  });

  it.each([
    ['another product invited them', { guestDomain: ownerProduct }],
    ['the membership has ended', { status: 'REMOVED' as const }],
  ])('refuses a sign-in that still says guest when %s', async (_case, data) => {
    await state.handle!.prisma.teamMember.updateMany({ where: { userId: seeded.guestId }, data });
    expect((await read(members(seeded.teamId, [seeded.ownerId]))).statusCode).toBe(403);
  });

  it('leaves backend mode at the organisations a product created', async () => {
    expect((await read(members(seeded.teamId, [seeded.ownerId]), false)).statusCode).toBe(404);
  });
});
