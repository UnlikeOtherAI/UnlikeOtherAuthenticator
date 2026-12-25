import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

import type { ClientConfig } from '../../src/services/config.service.js';
import { createMemberInvite } from '../../src/services/team-invite.service.member.js';
import { makeConfig as baseConfig } from '../helpers/team-invite-fixtures.js';

/**
 * Guest invitations (role-grants.ts GUEST_ROLE) through the single, named invitation: only a
 * manager grants `guest`, a guest never invites anyone, a product reference makes a retried create
 * a no-op, and a removed or guest membership no longer swallows a fresh invitation.
 */
const config = (memberInvitable: string[] = ['member']): ClientConfig => baseConfig({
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
    member_invitable_team_roles: memberInvitable,
  },
} as never);

type Membership = { status: string; teamRole: string } | null;

function makePrisma(params: {
  actorOrgRole: string;
  actorTeamRole?: string;
  invitee?: { id: string; teamMembership: Membership | 'removed' };
  existingReference?: boolean;
}) {
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([{ ready: true }]),
    organisation: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'org-1', domain: 'client.example.com', name: 'Acme', slug: 'acme', ownerId: 'owner-1',
        memberInvites: 'allowed', createdAt: new Date(), updatedAt: new Date(),
      }),
    },
    team: { findFirst: vi.fn().mockResolvedValue({ id: 'team-1', name: 'Core Team' }) },
    orgMember: {
      findFirst: vi.fn().mockResolvedValue({ id: 'm-1', orgId: 'org-1', userId: 'actor-1', role: params.actorOrgRole }),
    },
    teamMember: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string; status?: unknown } }) => {
        if (where.userId === 'actor-1') {
          return params.actorTeamRole ? { status: 'ACTIVE', teamRole: params.actorTeamRole } : null;
        }
        const held = params.invitee?.teamMembership;
        if (held === 'removed') {
          // The lookup must skip tombstones; a REMOVED row only answers an unfiltered query.
          return where.status ? null : { status: 'REMOVED', teamRole: 'member' };
        }
        return held ?? null;
      }),
    },
    teamInvite: {
      findFirst: vi.fn(async ({ where }: { where: { clientReference?: string } }) =>
        where.clientReference && params.existingReference ? { id: 'invite-0' } : null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'invite-1', orgId: 'org-1', teamId: 'team-1', inviteName: null, redirectUrl: null,
        invitedByName: null, invitedByEmail: null, acceptedUserId: null, acceptedAt: null, declinedAt: null,
        revokedAt: null, revokedReason: null, openedAt: null, openCount: 0, lastSentAt: new Date(),
        expiresAt: new Date('2026-12-18T00:00:00.000Z'), requestedByUserId: null, createdAt: new Date(),
        updatedAt: new Date(), clientReference: null, ...data,
      })),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue(
        params.invitee ? { id: params.invitee.id, tokenVersion: 0 } : null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    verificationToken: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn().mockResolvedValue({ id: 'token-row' }),
    },
  };
  return prisma as unknown as PrismaClient & typeof prisma;
}

const deps = (prisma: PrismaClient) => ({
  env: {
    NODE_ENV: 'test' as const, HOST: '127.0.0.1', PORT: 3000, PUBLIC_BASE_URL: 'https://auth.example.com',
    LOG_LEVEL: 'info' as const, SHARED_SECRET: 'test-shared-secret-with-enough-length',
    AUTH_SERVICE_IDENTIFIER: 'uoa-auth-service', DATABASE_URL: 'postgres://example.invalid/db',
    ACCESS_TOKEN_TTL: '30m', LOG_RETENTION_DAYS: 90, AI_TRANSLATION_PROVIDER: 'disabled' as const,
    OPENAI_API_KEY: undefined, OPENAI_MODEL: undefined,
  },
  prisma,
  now: () => new Date('2026-12-17T10:00:00.000Z'),
  sharedSecret: 'test-shared-secret-with-enough-length',
  generateEmailToken: () => 'token-123',
  hashEmailToken: () => 'hash-123',
  sendTeamInviteEmail: vi.fn(async () => undefined),
  inviterPrisma: prisma,
});

const invite = (prisma: PrismaClient, teamRole: string, extra: { clientReference?: string } = {},
  cfg = config()) =>
  createMemberInvite({
    orgId: 'org-1', teamId: 'team-1', domain: 'client.example.com', config: cfg,
    configUrl: 'https://client.example.com/auth-config', actorUserId: 'actor-1',
    invite: { email: 'guest@outside.example', teamRole, ...extra },
  }, deps(prisma) as never);

describe('guest invitations', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a manager invites a guest and the product reference is stored', async () => {
    const prisma = makePrisma({ actorOrgRole: 'admin' });

    await expect(invite(prisma, 'guest', { clientReference: 'ref-1' })).resolves.toEqual({ status: 'ok' });

    expect(prisma.teamInvite.create).toHaveBeenCalledWith(expect.objectContaining({
      // The invitation records the product that issued it: the config's domain.
      data: expect.objectContaining({
        teamRole: 'guest', clientReference: 'ref-1', approvalStatus: 'NOT_REQUIRED', issuerDomain: 'client.example.com',
      }),
    }));
  });

  it('a plain member may not grant guest, even where members may invite', async () => {
    const prisma = makePrisma({ actorOrgRole: 'member', actorTeamRole: 'member' });

    await expect(invite(prisma, 'guest')).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.teamInvite.create).not.toHaveBeenCalled();
  });

  it('a guest invites nobody', async () => {
    const prisma = makePrisma({ actorOrgRole: 'member', actorTeamRole: 'guest' });

    await expect(invite(prisma, 'member')).rejects.toMatchObject({ statusCode: 403 });
    expect(prisma.teamInvite.create).not.toHaveBeenCalled();
  });

  it('a domain that does not name guest refuses it', async () => {
    const prisma = makePrisma({ actorOrgRole: 'admin' });

    await expect(invite(prisma, 'guest', {}, baseConfig())).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a retried create with a reference the team already holds changes nothing', async () => {
    const prisma = makePrisma({ actorOrgRole: 'admin', existingReference: true });

    await expect(invite(prisma, 'guest', { clientReference: 'ref-1' })).resolves.toEqual({ status: 'ok' });
    expect(prisma.teamInvite.create).not.toHaveBeenCalled();
    expect(prisma.teamInvite.updateMany).not.toHaveBeenCalled();
  });

  it('a person removed from the team can be invited again', async () => {
    const prisma = makePrisma({ actorOrgRole: 'admin', invitee: { id: 'user-2', teamMembership: 'removed' } });

    await invite(prisma, 'guest');

    expect(prisma.teamInvite.create).toHaveBeenCalledTimes(1);
  });

  it('an ACTIVE guest may be invited to a full role, which acceptance turns into an upgrade', async () => {
    const prisma = makePrisma({
      actorOrgRole: 'admin', invitee: { id: 'user-2', teamMembership: { status: 'ACTIVE', teamRole: 'guest' } },
    });

    await invite(prisma, 'member');

    expect(prisma.teamInvite.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ teamRole: 'member' }),
    }));
  });

  it('an ACTIVE member is not invited again, as a guest or otherwise', async () => {
    const prisma = makePrisma({
      actorOrgRole: 'admin', invitee: { id: 'user-2', teamMembership: { status: 'ACTIVE', teamRole: 'member' } },
    });

    await expect(invite(prisma, 'guest')).resolves.toEqual({ status: 'ok' });
    expect(prisma.teamInvite.create).not.toHaveBeenCalled();
  });
});
