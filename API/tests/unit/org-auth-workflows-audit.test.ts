import fastify, { type FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/config/env.js';
import type { ClientConfig } from '../../src/services/config.service.js';
import { sweepDeletion } from '../../src/services/entity-deletion-sweep.service.js';
import type { DeletionPreview } from '../../src/services/entity-deletion-preview.service.js';
import { listPendingApprovalInvites } from '../../src/services/team-invite.service.member.js';
import { testUiTheme } from '../helpers/test-config.js';

const routeMocks = vi.hoisted(() => ({
  access: vi.fn(),
  listPending: vi.fn(),
  approve: vi.fn(),
  deny: vi.fn(),
  tenant: vi.fn(),
  funding: vi.fn(),
  collect: vi.fn(),
  prisma: {
    organisation: { findFirst: vi.fn() },
    orgMember: { findFirst: vi.fn() },
  },
}));

const routeConfig = {
  domain: 'product.example.com',
  redirect_urls: ['https://product.example.com/callback'],
  enabled_auth_methods: ['email_password'],
  ui_theme: testUiTheme(),
  language_config: 'en',
  user_scope: 'global',
  allow_registration: true,
  registration_mode: 'password_required',
  '2fa_enabled': false,
  debug_enabled: false,
  org_features: {
    enabled: true,
    backend_org_management: true,
    groups_enabled: false,
    max_teams_per_org: 100,
    max_groups_per_org: 20,
    max_members_per_org: 1000,
    max_members_per_team: 200,
    max_members_per_group: 500,
    max_team_memberships_per_user: 50,
    org_roles: ['owner', 'admin', 'member'],
  },
} as ClientConfig;

vi.mock('../../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/env.js')>();
  return {
    ...actual,
    getEnv: () => ({ ...actual.getEnv(), DATABASE_URL: 'postgresql://example.invalid/test' }),
  };
});

vi.mock('../../src/middleware/domain-hash-auth.js', () => ({
  default: () => async (request: FastifyRequest) => {
    request.domainAuthClientDomainId = 'domain-1';
  },
}));

vi.mock('../../src/middleware/config-verifier.js', () => ({
  configVerifier: async (request: FastifyRequest) => {
    request.config = routeConfig;
    request.configJwt = 'verified-config';
    request.configUrl = 'https://product.example.com/config';
  },
}));

vi.mock('../../src/services/access-token.service.js', () => ({
  verifyAccessToken: (...args: unknown[]) => routeMocks.access(...args),
}));

vi.mock('../../src/plugins/tenant-context.plugin.js', () => ({
  setTenantContextFromRequest: (...args: unknown[]) => routeMocks.tenant(...args),
}));

vi.mock('../../src/services/billing-invitation-seat.service.js', () => ({
  invitationFundingRequest: (...args: unknown[]) => routeMocks.funding(...args),
  collectInvitationPayment: (...args: unknown[]) => routeMocks.collect(...args),
}));

vi.mock('../../src/services/team-invite.service.js', () => ({
  listPendingApprovalInvites: (...args: unknown[]) => routeMocks.listPending(...args),
  approveInvite: (...args: unknown[]) => routeMocks.approve(...args),
  denyInvite: (...args: unknown[]) => routeMocks.deny(...args),
}));

vi.mock('../../src/services/entity-deletion-preview.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/entity-deletion-preview.service.js')>();
  return {
    ...actual,
    retainedEvidence: vi.fn().mockResolvedValue([]),
  };
});

const TEST_ENV = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: 3000,
  PUBLIC_BASE_URL: 'https://auth.example.com',
  LOG_LEVEL: 'info',
  SHARED_SECRET: 'test-shared-secret-with-enough-length',
  AUTH_SERVICE_IDENTIFIER: 'uoa-auth-service',
  DATABASE_URL: 'postgres://example.invalid/db',
  ACCESS_TOKEN_TTL: '30m',
  LOG_RETENTION_DAYS: 90,
  AI_TRANSLATION_PROVIDER: 'disabled',
} as unknown as Env;

describe('org and deletion workflow audit regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeMocks.prisma.organisation.findFirst.mockResolvedValue({ id: 'org-1' });
    routeMocks.listPending.mockResolvedValue({ data: [] });
    routeMocks.approve.mockResolvedValue({ id: 'inv-1', approvalStatus: 'approved' });
    routeMocks.deny.mockResolvedValue({ id: 'inv-1', approvalStatus: 'denied' });
  });

  it('filters out invites on archived/non-ACTIVE teams in listPendingApprovalInvites', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = {
      organisation: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'org-1',
          domain: 'product.example.com',
          name: 'Acme',
          ownerId: 'owner-1',
        }),
      },
      teamInvite: { findMany },
    } as unknown as Parameters<typeof listPendingApprovalInvites>[1] extends { prisma?: infer P } ? P : never;

    const now = new Date('2026-04-01T00:00:00.000Z');
    await listPendingApprovalInvites(
      { orgId: 'org-1', domain: 'product.example.com' },
      { env: TEST_ENV, prisma, now: () => now },
    );

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          orgId: 'org-1',
          team: { lifecycleStatus: 'ACTIVE' },
          approvalStatus: 'PENDING',
        }),
      }),
    );
  });

  it('deletes team_invites leaves before predecessors during sweepDeletion to satisfy ON DELETE RESTRICT', async () => {
    const deletedBatches: string[][] = [];
    const tx = {
      teamInvite: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            { id: 'inv-root', resendOfId: null, billingSeatSourceInviteId: null, acceptedAt: null, declinedAt: null, revokedAt: null },
            { id: 'inv-mid', resendOfId: 'inv-root', billingSeatSourceInviteId: 'inv-root', acceptedAt: null, declinedAt: null, revokedAt: null },
            { id: 'inv-leaf', resendOfId: 'inv-mid', billingSeatSourceInviteId: 'inv-root', acceptedAt: null, declinedAt: null, revokedAt: null },
          ])
          .mockResolvedValueOnce([]),
        deleteMany: vi.fn().mockImplementation(async (args: { where: { id?: { in?: string[] } } }) => {
          deletedBatches.push(args.where.id?.in ?? []);
          return { count: args.where.id?.in?.length ?? 0 };
        }),
      },
      billingAutomaticSeatChange: { findMany: vi.fn().mockResolvedValue([]) },
      teamInviteLink: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      accessRequest: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      teamAvatar: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      ban: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      billingServiceAccess: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      teamMember: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      debugLoginGrant: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      authorizationCode: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      refreshToken: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      team: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue({ lifecycleStatus: 'DELETING' }),
        delete: vi.fn().mockResolvedValue({ id: 'team-1' }),
      },
    } as unknown as PrismaClient;

    const preview: DeletionPreview = {
      scope: 'TEAM',
      targetId: 'team-1',
      effectiveScope: 'TEAM',
      effectiveTargetId: 'team-1',
      mode: 'ERASE_REFERENCE',
      name: 'Core',
      teamIds: ['team-1'],
      organisationId: 'org-1',
      deletesEmptyOrganisation: false,
      candidates: [],
      retainedEvidence: [],
      participants: [],
      blockers: [],
      confirmation: 'DELETE team-1',
      digest: 'digest',
      teamDeletionPolicy: 'preserve-org-v2',
    };

    await sweepDeletion(tx, preview, false);

    expect(deletedBatches).toEqual([['inv-leaf'], ['inv-mid'], ['inv-root']]);
  });

  it('scrubs PII on billing-referenced invites and their ancestors while deleting unprotected leaves', async () => {
    const deletedBatches: string[][] = [];
    const scrubbedIds: string[] = [];
    const tx = {
      teamInvite: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            { id: 'inv-root', resendOfId: null, billingSeatSourceInviteId: null, acceptedAt: null, declinedAt: null, revokedAt: new Date() },
            { id: 'inv-paid', resendOfId: 'inv-root', billingSeatSourceInviteId: 'inv-root', acceptedAt: null, declinedAt: null, revokedAt: null },
            { id: 'inv-free', resendOfId: null, billingSeatSourceInviteId: null, acceptedAt: null, declinedAt: null, revokedAt: null },
          ])
          .mockResolvedValueOnce([]),
        update: vi.fn().mockImplementation(async (args: { where: { id: string } }) => {
          scrubbedIds.push(args.where.id);
          return { id: args.where.id };
        }),
        deleteMany: vi.fn().mockImplementation(async (args: { where: { id?: { in?: string[] } } }) => {
          deletedBatches.push(args.where.id?.in ?? []);
          return { count: args.where.id?.in?.length ?? 0 };
        }),
      },
      billingAutomaticSeatChange: { findMany: vi.fn().mockResolvedValue([{ inviteId: 'inv-paid' }]) },
      teamInviteLink: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      accessRequest: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      teamAvatar: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      ban: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      billingServiceAccess: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      teamMember: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      debugLoginGrant: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      authorizationCode: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      refreshToken: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      team: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue({ lifecycleStatus: 'DELETING' }),
        delete: vi.fn().mockResolvedValue({ id: 'team-1' }),
      },
    } as unknown as PrismaClient;

    const preview: DeletionPreview = {
      scope: 'TEAM',
      targetId: 'team-1',
      effectiveScope: 'TEAM',
      effectiveTargetId: 'team-1',
      mode: 'ERASE_REFERENCE',
      name: 'Core',
      teamIds: ['team-1'],
      organisationId: 'org-1',
      deletesEmptyOrganisation: false,
      candidates: [],
      retainedEvidence: [],
      participants: [],
      blockers: [],
      confirmation: 'DELETE team-1',
      digest: 'digest',
      teamDeletionPolicy: 'preserve-org-v2',
    };

    await sweepDeletion(tx, preview, false);

    expect(scrubbedIds.sort()).toEqual(['inv-paid', 'inv-root']);
    expect(deletedBatches).toEqual([['inv-free']]);
  });

  it('resolves inviter display names outside withTenantTx in withInvitationDelivery', async () => {
    const { withInvitationDelivery } = await import('../../src/routes/org/invitation-delivery.js');
    const events: string[] = [];
    let deliveredInviter: string | null | undefined;
    const request = {
      adminDb: {
        user: {
          findMany: vi.fn().mockImplementation(async () => {
            events.push('admin:inviter-lookup');
            return [{ id: 'u-inviter', name: 'Alice Inviter' }];
          }),
        },
      },
      withTenantTx: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
        events.push('tx:enter');
        try {
          return await fn({
            teamInvite: { findUnique: vi.fn().mockResolvedValue(null) },
          });
        } finally {
          events.push('tx:exit');
        }
      }),
    } as unknown as Parameters<typeof withInvitationDelivery>[0];

    await withInvitationDelivery(
      request,
      async (_tx, afterCommit) => {
        afterCommit(
          'inv-1',
          async (_prisma, context) => {
            events.push('deliver');
            deliveredInviter = context?.inviterName;
          },
          { invitedByName: null, invitedByUserId: 'u-inviter' },
        );
        return { ok: true };
      },
      async () => {},
    );

    expect(deliveredInviter).toBe('Alice Inviter');
    const lookupIdx = events.indexOf('admin:inviter-lookup');
    expect(lookupIdx).toBeGreaterThan(-1);
    // Lookup must happen strictly between a `tx:exit` and the next `tx:enter`, never inside a tx.
    expect(events[lookupIdx - 1]).toBe('tx:exit');
    expect(events[lookupIdx + 1]).toBe('tx:enter');
  });

  it('allows backend mode on invitation-approvals routes without requiring an orgMember row, while rejecting demoted users', async () => {
    const { registerInvitationApprovalRoutes } = await import('../../src/routes/org/invitation-approvals.js');
    const app = fastify();
    app.decorateRequest('adminDb', null as unknown as PrismaClient);
    app.decorateRequest('withTenantTx', null as never);
    app.addHook('onRequest', async (request) => {
      request.adminDb = routeMocks.prisma as never;
      request.withTenantTx = async (callback) => callback(routeMocks.prisma as never);
    });
    registerInvitationApprovalRoutes(app);

    try {
      const qs = 'domain=product.example.com&config_url=https%3A%2F%2Fproduct.example.com%2Fconfig';

      // Backend mode: no X-UOA-Access-Token; assertLiveOrgAdmin must be a no-op and succeed.
      const listRes = await app.inject({
        method: 'GET',
        url: `/org/organisations/org-1/invitations?${qs}&approval=pending`,
      });
      expect(listRes.statusCode).toBe(200);
      expect(routeMocks.prisma.orgMember.findFirst).not.toHaveBeenCalled();

      const approveRes = await app.inject({
        method: 'POST',
        url: `/org/organisations/org-1/invitations/inv-1/approve?${qs}`,
      });
      expect(approveRes.statusCode).toBe(200);
      expect(routeMocks.approve).toHaveBeenCalledWith(
        expect.objectContaining({
          actor: { via: 'domain_backend', sourceDomain: 'product.example.com' },
        }),
        expect.any(Object),
      );

      const denyRes = await app.inject({
        method: 'POST',
        url: `/org/organisations/org-1/invitations/inv-1/deny?${qs}`,
      });
      expect(denyRes.statusCode).toBe(200);

      // User mode: stale token claims admin, but live DB shows demoted to plain member -> 403.
      routeMocks.access.mockResolvedValue({
        userId: 'user-1',
        tokenVersion: 0,
        email: 'admin@example.com',
        domain: 'product.example.com',
        clientId: 'client-1',
        role: 'user',
        org: { org_id: 'org-1', org_role: 'admin', teams: ['team-1'], team_roles: { 'team-1': 'admin' } },
      });
      routeMocks.prisma.orgMember.findFirst.mockResolvedValue({
        id: 'om-1',
        orgId: 'org-1',
        userId: 'user-1',
        role: 'member',
      });

      const demotedRes = await app.inject({
        method: 'GET',
        url: `/org/organisations/org-1/invitations?${qs}&approval=pending`,
        headers: { 'x-uoa-access-token': 'stale-admin-token' },
      });
      expect(demotedRes.statusCode).toBe(403);
      expect(routeMocks.listPending).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
