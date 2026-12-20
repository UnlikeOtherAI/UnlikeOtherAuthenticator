import { beforeEach, describe, expect, it, vi } from 'vitest';

import { acceptTeamInviteWithinTransaction } from '../../src/services/team-invite.service.acceptance.js';
import { makeAcceptanceTx, makeConfig } from '../helpers/team-invite-fixtures.js';

describe('team invite acceptance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('accepts a pending invite by creating memberships and marking the invite accepted', async () => {
    const tx = makeAcceptanceTx();
    tx.teamInvite.findUnique.mockResolvedValue({
      id: 'invite-1',
      orgId: 'org-1',
      teamId: 'team-1',
      email: 'invited@example.com',
      inviteName: 'Invited User',
      teamRole: 'admin',
      acceptedUserId: null,
      acceptedAt: null,
      declinedAt: null,
      revokedAt: null,
      expiresAt: null,
      approvalStatus: 'NOT_REQUIRED',
      org: {
        id: 'org-1',
        domain: 'client.example.com',
      },
    });
    tx.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'invited@example.com',
      name: null,
      lifecycleStatus: 'ACTIVE',
    });
    tx.user.updateMany.mockResolvedValue({ count: 1 });
    tx.orgMember.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'org-member-1' });
    tx.orgMember.count.mockResolvedValue(1);
    tx.orgMember.create.mockResolvedValue({ id: 'org-member-1' });
    tx.teamMember.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'team-member-1' });
    tx.teamMember.count
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    tx.teamMember.create.mockResolvedValue({ id: 'team-member-1' });
    tx.teamInvite.update.mockResolvedValue({ id: 'invite-1' });

    const result = await acceptTeamInviteWithinTransaction({
      prisma: tx,
      teamInviteId: 'invite-1',
      userId: 'user-1',
      config: makeConfig(),
      now: new Date('2026-03-02T00:00:00.000Z'),
    });

    expect(result).toEqual({ orgId: 'org-1', teamId: 'team-1' });

    expect(tx.orgMember.create).toHaveBeenCalledWith({
      data: {
        orgId: 'org-1',
        userId: 'user-1',
        role: 'member',
      },
      select: { id: true },
    });
    expect(tx.teamMember.create).toHaveBeenCalledWith({
      data: {
        teamId: 'team-1',
        userId: 'user-1',
        teamRole: 'admin',
        guestDomain: null,
      },
      select: { id: true },
    });
    expect(tx.teamInvite.update).toHaveBeenCalledWith({
      where: { id: 'invite-1' },
      data: {
        acceptedAt: new Date('2026-03-02T00:00:00.000Z'),
        acceptedUserId: 'user-1',
      },
      select: { id: true },
    });

    // The inviter's guess fills a blank name, and the write is guarded on the name still
    // being blank: a name the invitee typed on the registration screen can commit between
    // the read above and this write, and must win.
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', OR: [{ name: null }, { name: '' }] },
      data: { name: 'Invited User' },
    });
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('never backfills over a name the user already has', async () => {
    const tx = makeAcceptanceTx();
    tx.teamInvite.findUnique.mockResolvedValue({
      id: 'invite-1',
      orgId: 'org-1',
      teamId: 'team-1',
      email: 'invited@example.com',
      inviteName: 'Inviter Guess',
      teamRole: 'member',
      acceptedUserId: null,
      acceptedAt: null,
      declinedAt: null,
      revokedAt: null,
      expiresAt: null,
      approvalStatus: 'NOT_REQUIRED',
      org: { id: 'org-1', domain: 'client.example.com' },
    });
    tx.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'invited@example.com',
      name: 'Nessie Test A',
      lifecycleStatus: 'ACTIVE',
    });
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    tx.orgMember.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: 'org-member-1' });
    tx.orgMember.count.mockResolvedValue(1);
    tx.orgMember.create.mockResolvedValue({ id: 'org-member-1' });
    tx.teamMember.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: 'team-member-1' });
    tx.teamMember.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    tx.teamMember.create.mockResolvedValue({ id: 'team-member-1' });
    tx.teamInvite.update.mockResolvedValue({ id: 'invite-1' });

    await acceptTeamInviteWithinTransaction({
      prisma: tx,
      teamInviteId: 'invite-1',
      userId: 'user-1',
      config: makeConfig(),
      now: new Date('2026-03-02T00:00:00.000Z'),
    });

    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('accepts an invite into a second organisation on the same domain', async () => {
    const tx = makeAcceptanceTx();
    tx.teamInvite.findUnique.mockResolvedValue({
      id: 'invite-1',
      orgId: 'org-1',
      teamId: 'team-1',
      email: 'invited@example.com',
      inviteName: null,
      teamRole: 'member',
      acceptedUserId: null,
      acceptedAt: null,
      declinedAt: null,
      revokedAt: null,
      expiresAt: null,
      approvalStatus: 'NOT_REQUIRED',
      org: { id: 'org-1', domain: 'client.example.com' },
    });
    tx.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'invited@example.com',
      name: 'Invited User',
      lifecycleStatus: 'ACTIVE',
    });
    // Another membership on this domain is deliberately irrelevant: the lookup is scoped to the
    // target organisation, where this user has no row yet.
    tx.orgMember.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'org-member-1' });
    tx.orgMember.count.mockResolvedValue(1);
    tx.orgMember.create.mockResolvedValue({ id: 'org-member-1' });
    tx.teamMember.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'team-member-1' });
    tx.teamMember.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    tx.teamMember.create.mockResolvedValue({ id: 'team-member-1' });
    tx.teamInvite.update.mockResolvedValue({ id: 'invite-1' });

    await expect(
      acceptTeamInviteWithinTransaction({
        prisma: tx,
        teamInviteId: 'invite-1',
        userId: 'user-1',
        config: makeConfig(),
        now: new Date('2026-03-02T00:00:00.000Z'),
      }),
    ).resolves.toEqual({ orgId: 'org-1', teamId: 'team-1' });

    expect(tx.orgMember.findFirst).toHaveBeenCalledWith({
      where: { userId: 'user-1', orgId: 'org-1' },
      select: { id: true, orgId: true, role: true, status: true },
    });
    expect(tx.orgMember.create).toHaveBeenCalled();
    expect(tx.teamMember.create).toHaveBeenCalled();
    expect(tx.teamInvite.update).toHaveBeenCalled();
  });

  it('accepting an invite never overwrites an existing team membership role', async () => {
    const tx = makeAcceptanceTx();
    tx.teamInvite.findUnique.mockResolvedValue({
      id: 'invite-1', orgId: 'org-1', teamId: 'team-1', email: 'invited@example.com',
      inviteName: null, teamRole: 'member', acceptedUserId: null, acceptedAt: null,
      declinedAt: null, revokedAt: null, expiresAt: null, approvalStatus: 'NOT_REQUIRED',
      org: { id: 'org-1', domain: 'client.example.com' },
    });
    tx.user.findUnique.mockResolvedValue({ id: 'user-1', email: 'invited@example.com', name: 'Invited', lifecycleStatus: 'ACTIVE' });
    tx.orgMember.findFirst.mockResolvedValue({ id: 'org-member-1', orgId: 'org-1' });
    tx.teamMember.findFirst.mockResolvedValue({ id: 'team-member-1', teamRole: 'admin' });
    tx.teamInvite.update.mockResolvedValue({ id: 'invite-1' });

    await expect(acceptTeamInviteWithinTransaction({
      prisma: tx, teamInviteId: 'invite-1', userId: 'user-1', config: makeConfig(),
      now: new Date('2026-03-02T00:00:00.000Z'),
    })).resolves.toEqual({ orgId: 'org-1', teamId: 'team-1' });

    expect(tx.teamMember.create).not.toHaveBeenCalled();
  });

  it('rejects accepting an expired invite with a generic error', async () => {
    const tx = makeAcceptanceTx();
    tx.teamInvite.findUnique.mockResolvedValue({
      id: 'invite-1',
      orgId: 'org-1',
      teamId: 'team-1',
      email: 'invited@example.com',
      inviteName: null,
      teamRole: 'member',
      acceptedUserId: null,
      acceptedAt: null,
      revokedAt: null,
      expiresAt: new Date('2026-01-01T00:00:00.000Z'),
      approvalStatus: 'NOT_REQUIRED',
      org: { id: 'org-1', domain: 'client.example.com' },
    });

    await expect(
      acceptTeamInviteWithinTransaction({
        prisma: tx,
        teamInviteId: 'invite-1',
        userId: 'user-1',
        config: makeConfig(),
        now: new Date('2026-02-01T00:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', statusCode: 400 });

    expect(tx.orgMember.create).not.toHaveBeenCalled();
    expect(tx.teamMember.create).not.toHaveBeenCalled();
  });

  it('rejects accepting a PENDING (unapproved member-invite) invite with a generic error', async () => {
    const tx = makeAcceptanceTx();
    tx.teamInvite.findUnique.mockResolvedValue({
      id: 'invite-1',
      orgId: 'org-1',
      teamId: 'team-1',
      email: 'invited@example.com',
      inviteName: null,
      teamRole: 'member',
      acceptedUserId: null,
      acceptedAt: null,
      revokedAt: null,
      expiresAt: null,
      approvalStatus: 'PENDING',
      org: { id: 'org-1', domain: 'client.example.com' },
    });

    await expect(
      acceptTeamInviteWithinTransaction({
        prisma: tx,
        teamInviteId: 'invite-1',
        userId: 'user-1',
        config: makeConfig(),
        now: new Date('2026-02-01T00:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', statusCode: 400 });

    expect(tx.orgMember.create).not.toHaveBeenCalled();
  });

  it.each([
    ['archived team', { lifecycleStatus: 'ARCHIVED' }, { id: 'org-1', domain: 'client.example.com', lifecycleStatus: 'ACTIVE' }],
    ['disabled team', { lifecycleStatus: 'DISABLED' }, { id: 'org-1', domain: 'client.example.com', lifecycleStatus: 'ACTIVE' }],
    ['disabled org', { lifecycleStatus: 'ACTIVE' }, { id: 'org-1', domain: 'client.example.com', lifecycleStatus: 'DISABLED' }],
  ])('rejects accepting an invite on a %s with 400 INVITE_INVALID before any writes', async (_label, team, org) => {
    const tx = makeAcceptanceTx();
    tx.teamInvite.findUnique.mockResolvedValue({
      id: 'invite-1',
      orgId: 'org-1',
      teamId: 'team-1',
      email: 'invited@example.com',
      inviteName: 'Invited User',
      teamRole: 'member',
      acceptedUserId: null,
      acceptedAt: null,
      declinedAt: null,
      revokedAt: null,
      expiresAt: null,
      approvalStatus: 'NOT_REQUIRED',
      team,
      org,
    });

    await expect(
      acceptTeamInviteWithinTransaction({
        prisma: tx,
        teamInviteId: 'invite-1',
        userId: 'user-1',
        config: makeConfig(),
        now: new Date('2026-03-02T00:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', statusCode: 400, message: 'INVITE_INVALID' });

    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(tx.orgMember.create).not.toHaveBeenCalled();
    expect(tx.teamMember.create).not.toHaveBeenCalled();
    expect(tx.teamInvite.update).not.toHaveBeenCalled();
  });
});
