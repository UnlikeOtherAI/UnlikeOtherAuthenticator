import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { ATTACKER_DOMAIN as domain, VICTIM_DOMAIN as otherDomain, useBackendRlsFixture } from '../helpers/backend-rls-fixture.js';
import { seedDomainSecret } from '../helpers/domain-secret.js';
import { hasDatabase } from '../helpers/org-user-endpoints-helper.js';

describe.skipIf(!hasDatabase)('membership pages under user row-level security', () => {
  const { state, stubConfigs, url, seedOrg } = useBackendRlsFixture();

  it.each(['organisation', 'team'])('keeps the %s list readable when a profile is out of scope', async (scope) => {
    const { orgId, teamId, ownerId } = await seedOrg({
      domain, name: 'Roster', slug: 'roster', ownerEmail: 'owner@example.com',
    });
    const db = state.handle!.prisma;
    const hidden = await db.user.create({
      data: { domain: otherDomain, userKey: 'private-person', email: 'hidden@example.com', name: 'Private Person' },
      select: { id: true },
    });
    await db.orgMember.create({ data: { orgId, userId: hidden.id, role: 'member' } });
    await db.teamMember.create({ data: { teamId, userId: hidden.id, teamRole: 'member' } });
    await stubConfigs();
    const app = await createApp();
    const bearer = await seedDomainSecret(db, domain);
    const root = `/org/organisations/${orgId}`;
    const path = scope === 'team' ? `${root}/teams/${teamId}/members` : `${root}/members`;
    const get = (query = '') => app.inject({
      method: 'GET', url: url(path + query), headers: { authorization: `Bearer ${bearer}` },
    });

    try {
      const response = await get();
      expect(response.statusCode).toBe(200);
      const page = response.json();
      expect(page).toMatchObject({ total: 2, permissions: { viewMemberEmail: true } });
      expect(page.data).toHaveLength(2);
      expect(page.data).toEqual(expect.arrayContaining([
        expect.objectContaining({ subject: ownerId, identity: expect.objectContaining({ email: 'owner@example.com' }) }),
        expect.objectContaining({
          subject: hidden.id, userId: hidden.id, role: 'member', status: 'ACTIVE',
          ...(scope === 'team' ? { orgRole: 'member' } : {}),
          identity: { displayName: null, avatarImageUrl: expect.any(String) },
        }),
      ]));
      expect(response.body).not.toContain('hidden@example.com');
      expect(response.body).not.toContain('Private Person');

      const first = await get('?status=all&limit=1');
      expect(first.statusCode).toBe(200);
      const { nextCursor } = first.json().meta;
      expect(nextCursor).toBeTruthy();
      const second = await get(`?status=all&limit=1&cursor=${encodeURIComponent(nextCursor)}`);
      expect(second.statusCode).toBe(200);
      expect([first.json().data[0].subject, second.json().data[0].subject].sort()).toEqual([ownerId, hidden.id].sort());
      expect(second.json().meta.nextCursor).toBeNull();
      expect(second.json().meta.prevCursor).toBeTruthy();

      const back = await get(`?status=all&limit=1&direction=backward&cursor=${encodeURIComponent(second.json().meta.prevCursor)}`);
      expect(back.statusCode).toBe(200);
      expect(back.json().data[0].subject).toBe(first.json().data[0].subject);
    } finally {
      await app.close();
    }
  });
});
