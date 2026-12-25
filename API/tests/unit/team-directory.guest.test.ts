import { describe, expect, it, vi } from 'vitest';

import { buildSidebarTeams } from '../../src/services/team-directory.service.js';

/**
 * `GET /org/me` team_directory[] for a guest: the entry names the accepted invitation behind the
 * standing, so the owning product can recognise it (Docs/brief.md, guests).
 */
const team = (teamId: string, teamRole: string) => ({
  teamId, teamRole,
  team: { orgId: 'org-1', name: teamId, slug: teamId, iconUrl: null, updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    org: { name: 'Acme', slug: 'acme' } },
});

function prismaWith(rows: unknown[], accepted: unknown[]) {
  return {
    team: { findMany: vi.fn(async () => []) },
    teamMember: { findMany: vi.fn(async () => rows) },
    refreshToken: { groupBy: vi.fn(async () => []) },
    user: { findUnique: vi.fn() },
    teamInvite: { findMany: vi.fn(async () => accepted) },
  };
}

describe('team directory: guest standing', () => {
  it('names the newest accepted invitation on guest entries only', async () => {
    const prisma = prismaWith([team('team-guest', 'guest'), team('team-full', 'member')], [
      { id: 'invite-new', teamId: 'team-guest', clientReference: 'ref-new' },
      { id: 'invite-old', teamId: 'team-guest', clientReference: 'ref-old' },
    ]);

    const entries = await buildSidebarTeams({ userId: 'user-1', domain: 'acme.example.com' }, { prisma });

    expect(prisma.teamInvite.findMany).toHaveBeenCalledWith({
      where: { teamId: { in: ['team-guest'] }, acceptedUserId: 'user-1', acceptedAt: { not: null } },
      orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, teamId: true, clientReference: true },
    });
    const byTeam = Object.fromEntries(entries.map((entry) => [entry.teamId, entry]));
    expect(byTeam['team-guest'].guestInvitation).toEqual({ inviteId: 'invite-new', clientReference: 'ref-new' });
    expect(byTeam['team-full']).not.toHaveProperty('guestInvitation');
  });

  it('reports null when no accepted invitation is on record, and skips the read without guests', async () => {
    const guest = prismaWith([team('team-guest', 'guest')], []);
    const [entry] = await buildSidebarTeams({ userId: 'user-1', domain: 'acme.example.com' }, { prisma: guest });
    expect(entry.guestInvitation).toBeNull();

    const members = prismaWith([team('team-full', 'member')], []);
    await buildSidebarTeams({ userId: 'user-1', domain: 'acme.example.com' }, { prisma: members });
    expect(members.teamInvite.findMany).not.toHaveBeenCalled();
  });
});
