import { describe, expect, it } from 'vitest';

import {
  deactivateOrganisationMember,
  reactivateOrganisationMember,
} from '../../src/services/organisation.service.lifecycle.js';
import {
  baseOrg,
  makeConfig,
  makePrismaMock,
  useOrganisationMembershipLifecycleTestEnv,
} from './helpers/organisation-service-membership-test-helpers.js';

// CLAUDE.md 500-line split of the original organisation.service.membership.test.ts:
// deactivate/reactivate lifecycle. See organisation.service.membership.test.ts (add/list/
// role-change/remove), organisation.service.ownership.test.ts (ownership transfer) and
// organisation.service.membership.active-only.test.ts (activeOnly filter) for the rest. Only the location changed — no assertion here was altered
// from the pre-split file.
describe('Organisation service: member lifecycle (deactivate/reactivate)', () => {
  useOrganisationMembershipLifecycleTestEnv();

  it('deactivates an ACTIVE member and atomically revokes exact-org sessions and scoped downstream grants', async () => {
    const prisma = makePrismaMock();

    prisma.organisation.findFirst.mockResolvedValue(baseOrg);
    // Actor lookup (owner), then target member lookup (ACTIVE member).
    prisma.orgMember.findFirst.mockImplementation((args: { where: { userId: string } }) => Promise.resolve({
      id: args.where.userId === 'u-owner' ? 'm-owner' : 'member-target', orgId: 'org-1', userId: args.where.userId,
      role: args.where.userId === 'u-owner' ? 'owner' : 'member',
    }));
    prisma.orgMember.update.mockResolvedValue({ id: 'member-target', status: 'DEACTIVATED' });
    prisma.teamMember.updateMany.mockResolvedValue({ count: 1 });

    const result = await deactivateOrganisationMember(
      {
        orgId: 'org-1',
        domain: 'acme.example.com',
        actorUserId: 'u-owner',
        userId: 'u-member',
        config: makeConfig(),
      },
      { prisma },
    );

    expect(result).toEqual({ deactivated: true });
    expect(prisma.orgMember.update).toHaveBeenCalledWith({
      where: { id: 'member-target' },
      data: { status: 'DEACTIVATED', statusChangedAt: expect.any(Date) },
    });
    expect(prisma.teamMember.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u-member', team: { orgId: 'org-1' }, status: 'ACTIVE' },
      data: { status: 'DEACTIVATED', statusChangedAt: expect.any(Date) },
    });
    expect(prisma.refreshToken.updateMany).toHaveBeenNthCalledWith(1, {
      where: { userId: 'u-member', orgId: 'org-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(prisma.refreshToken.updateMany).toHaveBeenNthCalledWith(2, {
      where: { userId: 'u-member', domain: 'acme.example.com', orgId: 'org-1' },
      data: { revokedAt: expect.any(Date) },
    });
    expect(prisma.orgRevocationEvent.create).toHaveBeenCalledWith({ data: {
      clientDomain: 'acme.example.com', scope: 'organisation', orgId: 'org-1', userId: 'u-member', revision: 1,
    } });
  });

  it('rejects deactivating an owner', async () => {
    const prisma = makePrismaMock();

    prisma.organisation.findFirst.mockResolvedValue(baseOrg);
    prisma.orgMember.findFirst
      .mockResolvedValueOnce({ id: 'm-owner', orgId: 'org-1', userId: 'u-owner', role: 'owner' })
      .mockResolvedValueOnce({ id: 'member-owner', role: 'owner' });

    const promise = deactivateOrganisationMember(
      {
        orgId: 'org-1',
        domain: 'acme.example.com',
        actorUserId: 'u-owner',
        userId: 'u-owner-2',
        config: makeConfig(),
      },
      { prisma },
    );

    await expect(promise).rejects.toMatchObject({ code: 'BAD_REQUEST', statusCode: 400 });
    expect(prisma.orgMember.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when the target member is not ACTIVE', async () => {
    const prisma = makePrismaMock();

    prisma.organisation.findFirst.mockResolvedValue(baseOrg);
    prisma.orgMember.findFirst
      .mockResolvedValueOnce({ id: 'm-owner', orgId: 'org-1', userId: 'u-owner', role: 'owner' })
      .mockResolvedValueOnce(null);

    const promise = deactivateOrganisationMember(
      {
        orgId: 'org-1',
        domain: 'acme.example.com',
        actorUserId: 'u-owner',
        userId: 'u-member',
        config: makeConfig(),
      },
      { prisma },
    );

    await expect(promise).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
  });

  it('reactivates a DEACTIVATED member without touching sessions', async () => {
    const prisma = makePrismaMock();

    prisma.organisation.findFirst.mockResolvedValue(baseOrg);
    prisma.orgMember.findFirst.mockImplementation((args: { where: { userId: string } }) =>
      Promise.resolve(
        args.where.userId === 'u-owner'
          ? { id: 'm-owner', orgId: 'org-1', userId: 'u-owner', role: 'owner' }
          : { id: 'member-target', orgId: 'org-1', userId: 'u-member', role: 'member' },
      ),
    );
    prisma.user.findUnique.mockResolvedValue({ id: 'u-member', lifecycleStatus: 'ACTIVE' });
    prisma.orgMember.count.mockResolvedValue(1);
    prisma.orgMember.update.mockResolvedValue({ id: 'member-target', status: 'ACTIVE' });
    prisma.teamMember.updateMany.mockResolvedValue({ count: 1 });

    const result = await reactivateOrganisationMember(
      {
        orgId: 'org-1',
        domain: 'acme.example.com',
        actorUserId: 'u-owner',
        userId: 'u-member',
        config: makeConfig(),
      },
      { prisma },
    );

    expect(result).toEqual({ reactivated: true });
    expect(prisma.orgMember.update).toHaveBeenCalledWith({
      where: { id: 'member-target' },
      data: { status: 'ACTIVE', statusChangedAt: expect.any(Date) },
    });
    expect(prisma.teamMember.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u-member', team: { orgId: 'org-1' }, status: 'DEACTIVATED' },
      data: { status: 'ACTIVE', statusChangedAt: expect.any(Date) },
    });
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('rolls back deactivation when scoped session revocation fails', async () => {
    const prisma = makePrismaMock();

    prisma.organisation.findFirst.mockResolvedValue(baseOrg);
    prisma.orgMember.findFirst.mockImplementation((args: { where: { userId: string } }) => Promise.resolve({
      id: args.where.userId === 'u-owner' ? 'm-owner' : 'member-target', orgId: 'org-1', userId: args.where.userId,
      role: args.where.userId === 'u-owner' ? 'owner' : 'member',
    }));
    prisma.orgMember.update.mockResolvedValue({ id: 'member-target', status: 'DEACTIVATED' });
    prisma.teamMember.updateMany.mockResolvedValue({ count: 1 });
    prisma.refreshToken.updateMany.mockRejectedValueOnce(new Error('revocation failed'));

    await expect(
      deactivateOrganisationMember(
        {
          orgId: 'org-1',
          domain: 'acme.example.com',
          actorUserId: 'u-owner',
          userId: 'u-member',
          config: makeConfig(),
        },
        { prisma },
      ),
    ).rejects.toThrow('revocation failed');
  });
});
