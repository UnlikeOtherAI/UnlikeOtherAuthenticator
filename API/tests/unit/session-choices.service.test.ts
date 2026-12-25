import { describe, expect, it, vi } from 'vitest';

import type { ClientConfig } from '../../src/services/config.service.js';
import { buildSessionChoices, shouldPresentTeamChooser } from '../../src/services/first-login.service.js';
import { CLIENT_DOMAIN_TEAM_POLICY } from '../../src/services/product-team-policy.service.js';
import { testUiTheme } from '../helpers/test-config.js';

// The team row's updatedAt versions the public avatar URL (Docs/Auth/avatars.md §11.4).
const TEAM_UPDATED_AT = new Date('2026-10-01T00:00:00.000Z');

function makeConfig(overrides?: Partial<ClientConfig>): ClientConfig {
  const { org_features: orgFeaturesOverride, ...rest } = overrides ?? {};
  return {
    domain: 'client.example.com',
    redirect_urls: ['https://client.example.com/oauth/callback'],
    enabled_auth_methods: ['email_password'],
    ui_theme: testUiTheme(),
    language_config: 'en',
    user_scope: 'global',
    allow_registration: true,
    registration_mode: 'password_required',
    '2fa_enabled': false,
    debug_enabled: false,
    ...rest,
    org_features: {
      enabled: true,
      groups_enabled: false,
      user_needs_team: false,
      auto_create_personal_org_on_first_login: false,
      allow_user_create_org: false,
      pending_invites_block_auto_create: true,
      max_teams_per_org: 100,
      max_groups_per_org: 20,
      max_members_per_org: 1000,
      max_members_per_team: 200,
      max_members_per_group: 500,
      max_team_memberships_per_user: 50,
      org_roles: ['owner', 'admin', 'member'],
      ...(orgFeaturesOverride ?? {}),
    },
  };
}

describe('buildSessionChoices', () => {
  it.each(['family', 'work'] as const)('filters %s choices and enables creation only without a matching team', async (scope) => {
    const other = scope === 'family' ? 'work' : 'family';
    const secret = 'dedicated-test-directory-secret-long-enough';
    vi.stubEnv('DIRECTORY_WEBHOOK_TARGETS_JSON', JSON.stringify([{ domain: 'client.example.com',
      url: 'https://client.example.com/api/auth/uoa/directory-webhook', secret }]));
    const fetch = vi.fn(async (_url: unknown, request: RequestInit) => {
      const body = JSON.parse(String(request.body)) as { teams: Array<{ orgId: string; teamId: string }> };
      for (const team of body.teams) expect(Object.keys(team).sort()).toEqual(['orgId', 'teamId']);
      return Response.json({ teams: body.teams.map((team) => ({ ...team,
        interface: team.teamId.startsWith('family') ? 'family' : 'work' })) });
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const teamRow = (name: string) => ({ teamId: name, teamRole: 'member',
        team: { name, slug: name, orgId: name, iconUrl: null, updatedAt: TEAM_UPDATED_AT, org: { name } } });
      const inviteRow = (name: string) => ({ id: name, teamId: name, orgId: name,
        team: { name }, org: { name }, invitedByUserId: null, invitedByName: null });
      const prisma = {
        orgMember: { findMany: vi.fn(async () => []) },
        user: { findUnique: vi.fn(async () => ({ email: 'jane@acme.com' })) },
        team: { findMany: vi.fn(async () => []) },
        teamMember: { findMany: vi.fn(async () => [teamRow(scope), teamRow(other)]) },
        teamInvite: { findMany: vi.fn(async () => [inviteRow(scope + '-invite'), inviteRow(other + '-invite')]) },
      };
      const config = makeConfig({ login_flow: { team_interface: scope, email_code_enabled: true, team_selection: 'auto' },
        org_features: { allow_user_create_org: true } });
      const read = () => buildSessionChoices({ userId: 'user-1', config }, { policy: CLIENT_DOMAIN_TEAM_POLICY, prisma });
      const mixed = await read();
      expect(mixed.teams.map(({ name }) => name)).toEqual([scope]);
      expect(mixed.pending_invites.map(({ inviteId }) => inviteId)).toEqual([scope + '-invite']);
      expect(mixed.can_create_org).toBe(false);
      prisma.teamMember.findMany.mockResolvedValueOnce([teamRow(other)]);
      const empty = await read();
      expect(empty.teams).toEqual([]);
      expect(empty.can_create_org).toBe(true);
      expect(shouldPresentTeamChooser(empty)).toBe(true);
      fetch.mockResolvedValueOnce(Response.json({ teams: [] }));
      await expect(read()).rejects.toMatchObject({ statusCode: 503, message: 'TEAM_CHOICES_UNAVAILABLE' });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('returns empty choices when the user cannot be found', async () => {
    const prisma = {
      orgMember: { findMany: vi.fn(async () => []) },
      user: { findUnique: vi.fn(async () => null) },
      team: { findMany: vi.fn(async () => []) }, teamMember: { findMany: vi.fn() },
      teamInvite: { findMany: vi.fn() },
    };

    const result = await buildSessionChoices(
      { userId: 'user-1', config: makeConfig() },
      { policy: CLIENT_DOMAIN_TEAM_POLICY, prisma },
    );

    expect(result).toEqual({
      teams: [],
      pending_invites: [],
      can_create_org: false,
      creatable_orgs: [],
    });
    expect(prisma.teamMember.findMany).not.toHaveBeenCalled();
  });

  it('only queries ACTIVE team memberships — DEACTIVATED/REMOVED never surface', async () => {
    const prisma = {
      orgMember: { findMany: vi.fn(async () => []) },
      user: { findUnique: vi.fn(async () => ({ email: 'jane@acme.com' })) },
      team: { findMany: vi.fn(async () => []) }, teamMember: {
        findMany: vi.fn(async () => [
          {
            teamId: 'team-1',
            teamRole: 'owner',
            team: {
              name: 'Backend Team',
              slug: 'backend-team',
              orgId: 'org-1',
              iconUrl: 'https://cdn.example.com/a.png',
              updatedAt: TEAM_UPDATED_AT,
              org: { name: 'Acme' },
            },
          },
        ]),
      },
      teamInvite: { findMany: vi.fn(async () => []) },
    };

    const result = await buildSessionChoices(
      { userId: 'user-1', config: makeConfig({ org_features: { allow_user_create_org: true } }) },
      { policy: CLIENT_DOMAIN_TEAM_POLICY, prisma },
    );

    expect(result).toEqual({
      teams: [
        {
          teamId: 'team-1',
          orgId: 'org-1',
          name: 'Backend Team',
          role: 'owner',
          iconUrl: 'https://cdn.example.com/a.png',
          // Docs/Auth/avatars.md §11.4: the public, credential-free avatar form the chooser can
          // actually fetch. Always present, and independent of whether iconUrl is set — the route
          // resolves uploaded → proxied iconUrl → generated behind this one URL.
          avatarImageUrl: '/teams/team-1/avatar?v=muorpc00',
          orgName: 'Acme',
          slug: 'backend-team',
        },
      ],
      pending_invites: [],
      can_create_org: true,
      // The domain has not set `allow_user_create_team`, so no org is offered for creation and
      // the org-membership read never runs.
      creatable_orgs: [],
    });
    expect(prisma.teamMember.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        status: 'ACTIVE',
        AND: [{ OR: [{ teamRole: { not: 'guest' } }, { guestDomain: 'client.example.com' }] }],
        team: { lifecycleStatus:'ACTIVE',org: { domain: 'client.example.com',lifecycleStatus:'ACTIVE',members:{some:{userId:'user-1',status:'ACTIVE'}} } },
      },
      select: {
        teamId: true,
        teamRole: true,
        team: {
          select: {
            name: true,
            slug: true,
            orgId: true,
            iconUrl: true,
            updatedAt: true,
            org: { select: { name: true, ownerId: true } },
          },
        },
      },
    });
  });

  it('maps pending invites, naming the organisation and resolving the inviter', async () => {
    const prisma = {
      orgMember: { findMany: vi.fn(async () => []) },
      user: {
        findUnique: vi.fn(async () => ({ email: 'jane@acme.com', userKey: 'jane@acme.com' })),
        // The inviter of a member-initiated invitation is recorded as a user id alone.
        findMany: vi.fn(async () => [{ id: 'user-9', name: 'Carol Owner' }]),
      },
      team: { findMany: vi.fn(async () => []) }, teamMember: { findMany: vi.fn(async () => []) },
      teamInvite: {
        findMany: vi.fn(async () => [
          {
            id: 'invite-1',
            team: { name: 'Design' },
            org: { name: 'Acme Inc' },
            invitedByName: 'Alice Admin',
            invitedByUserId: null,
          },
          {
            id: 'invite-2',
            team: { name: 'Ops' },
            org: { name: 'Acme Inc' },
            // Only an e-mail address was recorded for this inviter; it is never a label.
            invitedByName: null,
            invitedByUserId: null,
          },
          {
            id: 'invite-3',
            team: { name: 'General' },
            org: { name: 'Bravo Org' },
            invitedByName: null,
            invitedByUserId: 'user-9',
          },
        ]),
      },
    };

    const result = await buildSessionChoices(
      { userId: 'user-1', config: makeConfig() },
      { policy: CLIENT_DOMAIN_TEAM_POLICY, prisma },
    );

    expect(result.pending_invites).toEqual([
      { inviteId: 'invite-1', teamName: 'Design', orgName: 'Acme Inc', invitedBy: 'Alice Admin' },
      { inviteId: 'invite-2', teamName: 'Ops', orgName: 'Acme Inc', invitedBy: null },
      {
        inviteId: 'invite-3',
        teamName: 'General',
        orgName: 'Bravo Org',
        invitedBy: 'Carol Owner',
      },
    ]);
    // One lookup for the whole page, only for the rows that carry no stored label.
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['user-9'] } } }),
    );
    // Exactly the filter `/org/me` uses (`pendingInviteWhereForCaller`): the chooser and the
    // sidebar must answer with one set, so the reach is composed the same way in both.
    expect(prisma.teamInvite.findMany).toHaveBeenCalledWith({
      where: {
        AND: [
          { email: 'jane@acme.com' },
          {
            OR: [{ expectedUserKey: null }, { expectedUserKey: 'jane@acme.com' }],
          },
          {
            acceptedAt: null,
            declinedAt: null,
            revokedAt: null,
            team: { lifecycleStatus: 'ACTIVE' },
            org: { lifecycleStatus: 'ACTIVE' },
            approvalStatus: { in: ['NOT_REQUIRED', 'APPROVED'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          },
          { OR: [{ org: { domain: 'client.example.com' } }] },
          // A guest invitation is the issuing product's to show.
          { OR: [{ teamRole: { not: 'guest' } }, { issuerDomain: 'client.example.com' }] },
        ],
      },
      select: {
        id: true,
        orgId: true,
        teamId: true,
        team: { select: { name: true } },
        org: { select: { name: true } },
        invitedByName: true,
        invitedByUserId: true,
      },
    });
  });

  it('reaches an all-memberships product’s other organisations for invitations too', async () => {
    const prisma = {
      orgMember: { findMany: vi.fn(async () => []) },
      user: { findUnique: vi.fn(async () => ({ email: 'jane@acme.com' })), findMany: vi.fn() },
      team: { findMany: vi.fn(async () => []) }, teamMember: { findMany: vi.fn(async () => []) },
      teamInvite: { findMany: vi.fn(async () => []) },
    };
    const crossProductPrisma = {
      orgMember: { findMany: vi.fn(async () => []) },
      user: { findUnique: vi.fn(), findMany: vi.fn() },
      team: { findMany: vi.fn(async () => []) }, teamMember: { findMany: vi.fn(async () => []) },
      teamInvite: { findMany: vi.fn(async () => []) },
    };

    await buildSessionChoices(
      { userId: 'user-1', config: makeConfig() },
      {
        policy: { scope: 'all_active_memberships', serviceId: 'service-1', product: 'nessie' },
        prisma,
        crossProductPrisma,
      },
    );

    const where = prisma.teamInvite.findMany.mock.calls[0]![0]!.where as {
      AND: Record<string, unknown>[];
    };
    expect(where.AND[3]).toEqual({
      OR: [
        { org: { domain: 'client.example.com' } },
        { org: { members: { some: { userId: 'user-1', status: 'ACTIVE' } } } },
      ],
    });
  });

  it('lists all exact ACTIVE memberships for one centrally bound product', async () => {
    const prisma = {
      orgMember: { findMany: vi.fn(async () => []) },
      user: { findUnique: vi.fn(async () => ({ email: 'jane@acme.com' })) },
      team: { findMany: vi.fn(async () => []) }, teamMember: { findMany: vi.fn(async () => []) },
      teamInvite: { findMany: vi.fn(async () => []) },
    };
    const crossProductPrisma = {
      orgMember: { findMany: vi.fn(async () => []) },
      user: { findUnique: vi.fn() },
      team: { findMany: vi.fn(async () => []) }, teamMember: {
        findMany: vi.fn(async () => [
          {
            teamId: 'team-nessie',
            teamRole: 'owner',
            team: {
              name: 'Nessie Works',
              slug: 'nessie-works',
              orgId: 'org-nessie',
              iconUrl: null,
              updatedAt: TEAM_UPDATED_AT,
              org: { name: 'Nessie' },
            },
          },
          {
            teamId: 'team-second',
            teamRole: 'member',
            team: {
              name: 'Second Team',
              slug: 'second-team',
              orgId: 'org-second',
              iconUrl: null,
              updatedAt: TEAM_UPDATED_AT,
              org: { name: 'Second Co' },
            },
          },
        ]),
      },
      teamInvite: { findMany: vi.fn() },
    };

    const result = await buildSessionChoices(
      { userId: 'user-1', config: makeConfig({ domain: 'api.deepsignal.live' }) },
      {
        crossProductPrisma,
        policy: {
          scope: 'all_active_memberships',
          serviceId: 'service-deepsignal',
          product: 'deepsignal',
        },
        prisma,
      },
    );

    expect(result.teams.map((team) => team.teamId)).toEqual(['team-nessie', 'team-second']);
    expect(crossProductPrisma.teamMember.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        status: 'ACTIVE',
        team: {
          lifecycleStatus: 'ACTIVE', org: {
            lifecycleStatus: 'ACTIVE', members: {
              some: { userId: 'user-1', status: 'ACTIVE' },
            },
          },
        },
        // Guest memberships stay with the product that issued them.
        AND: [{ OR: [{ teamRole: { not: 'guest' } }, { guestDomain: 'api.deepsignal.live' }] }],
      },
      select: {
        teamId: true,
        teamRole: true,
        team: {
          select: {
            name: true,
            slug: true,
            orgId: true,
            iconUrl: true,
            updatedAt: true,
            org: { select: { name: true, ownerId: true } },
          },
        },
      },
    });
    expect(shouldPresentTeamChooser(result)).toBe(true);
  });
});
