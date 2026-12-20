import { beforeEach, describe, expect, it, vi } from 'vitest';

import { acceptTeamInviteWithinTransaction } from '../../src/services/team-invite.service.acceptance.js';
import { makeAcceptanceTx, makeConfig } from '../helpers/team-invite-fixtures.js';

/**
 * Accepting guest invitations (role-grants.ts GUEST_ROLE): a guest invitation gives a NEW org
 * membership the org role `guest`, never lowers an existing one, and a full invitation into a team
 * where the person is a guest upgrades them. Lifting the org role itself is the database's job
 * (migration 20261220190000_team_guest_role), so it is not asserted here.
 */
const guestConfig = () => makeConfig({
  org_features: {
    enabled: true,
    groups_enabled: false,
    max_teams_per_org: 100,
    max_groups_per_org: 20,
    max_members_per_org: 1000,
    max_members_per_team: 200,
    max_members_per_group: 500,
    max_team_memberships_per_user: 50,
    org_roles: ['owner', 'admin', 'member', 'guest'],
    team_roles: ['owner', 'admin', 'member', 'guest'],
  },
} as never);

function invite(teamRole: string) {
  return {
    id: 'invite-1', orgId: 'org-1', teamId: 'team-1', email: 'guest@outside.example', inviteName: null,
    // Issued by another product than the organisation's own (guest-membership.ts).
    teamRole, issuerDomain: 'nessie.example', acceptedUserId: null, acceptedAt: null, declinedAt: null, revokedAt: null, expiresAt: null,
    approvalStatus: 'NOT_REQUIRED', org: { id: 'org-1', domain: 'client.example.com' },
  };
}

function acceptanceTx() {
  const tx = makeAcceptanceTx() as unknown as ReturnType<typeof makeAcceptanceTx> & {
    teamMember: { update: ReturnType<typeof vi.fn> };
    orgAuditLog: { create: ReturnType<typeof vi.fn> };
  };
  Object.assign(tx.teamMember, { update: vi.fn().mockResolvedValue({ id: 'team-member-1' }) });
  Object.assign(tx, { orgAuditLog: { create: vi.fn().mockResolvedValue({ id: 'audit-1' }) } });
  const mocked = tx as unknown as {
    user: { findUnique: ReturnType<typeof vi.fn> };
    teamInvite: { update: ReturnType<typeof vi.fn> };
  };
  mocked.user.findUnique.mockResolvedValue({
    id: 'user-1', email: 'guest@outside.example', name: 'Guest', lifecycleStatus: 'ACTIVE', accountExpiresAt: null,
  });
  mocked.teamInvite.update.mockResolvedValue({ id: 'invite-1' });
  return tx;
}

type Mocked = {
  teamInvite: { findUnique: ReturnType<typeof vi.fn> };
  orgMember: { findFirst: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
  teamMember: {
    findFirst: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>;
  };
  orgAuditLog: { create: ReturnType<typeof vi.fn> };
};

const accept = (tx: unknown, config = guestConfig()) => acceptTeamInviteWithinTransaction({
  prisma: tx as never, teamInviteId: 'invite-1', userId: 'user-1', config,
  now: new Date('2026-12-17T10:00:00.000Z'),
});

describe('accepting guest invitations', () => {
  beforeEach(() => vi.clearAllMocks());

  it('makes a newcomer a guest of the organisation and of the invited team', async () => {
    const tx = acceptanceTx();
    const m = tx as unknown as Mocked;
    m.teamInvite.findUnique.mockResolvedValue(invite('guest'));
    m.orgMember.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: 'org-member-1' });
    m.orgMember.count.mockResolvedValue(1);
    m.orgMember.create.mockResolvedValue({ id: 'org-member-1' });
    m.teamMember.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: 'team-member-1' });
    m.teamMember.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    m.teamMember.create.mockResolvedValue({ id: 'team-member-1' });

    await accept(tx);

    expect(m.orgMember.create).toHaveBeenCalledWith({
      data: { orgId: 'org-1', userId: 'user-1', role: 'guest' }, select: { id: true },
    });
    expect(m.teamMember.create).toHaveBeenCalledWith({
      data: { teamId: 'team-1', userId: 'user-1', teamRole: 'guest', guestDomain: 'nessie.example' },
      select: { id: true },
    });
  });

  it('leaves an existing member of the organisation at their org role', async () => {
    const tx = acceptanceTx();
    const m = tx as unknown as Mocked;
    m.teamInvite.findUnique.mockResolvedValue(invite('guest'));
    m.orgMember.findFirst.mockResolvedValue({ id: 'org-member-1', orgId: 'org-1', role: 'member', status: 'ACTIVE' });
    m.teamMember.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: 'team-member-1' });
    m.teamMember.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    m.teamMember.create.mockResolvedValue({ id: 'team-member-1' });

    await accept(tx);

    expect(m.orgMember.create).not.toHaveBeenCalled();
    expect(m.teamMember.create).toHaveBeenCalledWith({
      data: { teamId: 'team-1', userId: 'user-1', teamRole: 'guest', guestDomain: 'nessie.example' },
      select: { id: true },
    });
  });

  it('upgrades a guest of the team when a full invitation is accepted', async () => {
    const tx = acceptanceTx();
    const m = tx as unknown as Mocked;
    m.teamInvite.findUnique.mockResolvedValue(invite('member'));
    m.orgMember.findFirst.mockResolvedValue({ id: 'org-member-1', orgId: 'org-1', role: 'guest', status: 'ACTIVE' });
    m.teamMember.findFirst.mockResolvedValue({ id: 'team-member-1', status: 'ACTIVE', teamRole: 'guest' });

    await accept(tx);

    expect(m.teamMember.create).not.toHaveBeenCalled();
    expect(m.teamMember.update).toHaveBeenCalledWith({
      where: { id: 'team-member-1' }, data: { teamRole: 'member', guestDomain: null }, select: { id: true },
    });
    expect(m.orgAuditLog.create).toHaveBeenCalledTimes(1);
  });

  it('never lowers a full member of the team to guest', async () => {
    const tx = acceptanceTx();
    const m = tx as unknown as Mocked;
    m.teamInvite.findUnique.mockResolvedValue(invite('guest'));
    m.orgMember.findFirst.mockResolvedValue({ id: 'org-member-1', orgId: 'org-1', role: 'member', status: 'ACTIVE' });
    m.teamMember.findFirst.mockResolvedValue({ id: 'team-member-1', status: 'ACTIVE', teamRole: 'member' });

    await accept(tx);

    expect(m.teamMember.create).not.toHaveBeenCalled();
    expect(m.teamMember.update).not.toHaveBeenCalled();
  });

  it('refuses a stored guest invitation once the domain no longer names the role', async () => {
    const tx = acceptanceTx();
    const m = tx as unknown as Mocked;
    m.teamInvite.findUnique.mockResolvedValue(invite('guest'));

    await expect(accept(tx, makeConfig())).rejects.toMatchObject({ statusCode: 400 });
    expect(m.orgMember.create).not.toHaveBeenCalled();
  });
});
