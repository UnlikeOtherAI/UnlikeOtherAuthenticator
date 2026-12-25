import type { Prisma, PrismaClient } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma.js', () => ({
  getPrisma: () => {
    throw new Error('getPrisma() must not be reached');
  },
  getAdminPrisma: () => {
    throw new Error('getAdminPrisma() must not be reached');
  },
}));

import {
  DEFAULT_TX_MAX_WAIT_MS,
  DEFAULT_TX_TIMEOUT_MS,
  HTTP_CONNECTION_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  LEASE_MAX_WAIT_MS,
  LEASE_TIMEOUT_MS,
  TENANT_TX_MAX_WAIT_MS,
  TENANT_TX_TIMEOUT_MS,
} from '../../src/db/transaction-timeouts.js';
import { auditOrg } from '../../src/services/organisation.service.base.js';
import { leaseAdminConnection } from '../../src/db/admin-connection-lease.js';
import { runInTransaction, runWithTenantContext } from '../../src/db/tenant-context.js';
import { runEnterpriseAuthorityTransaction } from '../../src/services/enterprise-authority-transaction.service.js';
import { assertTenantEffectAuthority } from '../../src/services/tenant-effect-authority.service.js';
import {
  addTeamMember,
  changeTeamMemberRole,
  listTeamMembers,
  updateTeam,
} from '../../src/services/team.service.js';
import { digestDomainClientHash } from '../../src/utils/client-hash.js';
import {
  makeConfig,
  makePrismaMock,
  now,
  useTeamServiceTestEnv,
} from './helpers/team-service-test-helpers.js';

const ORG = {
  id: 'org-1',
  domain: 'acme.example.com',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'u-owner',
  createdAt: now,
  updatedAt: now,
};

describe('tenant transaction timeout & cross-pool lease resilience', () => {
  useTeamServiceTestEnv();

  it('keeps lease timeout strictly above tenant maxWait + timeout and total envelope below HTTP socket timeout', () => {
    expect(DEFAULT_TX_TIMEOUT_MS).toBeGreaterThan(5_000);
    expect(TENANT_TX_TIMEOUT_MS).toBeGreaterThan(5_000);
    expect(TENANT_TX_MAX_WAIT_MS).toBeGreaterThanOrEqual(DEFAULT_TX_MAX_WAIT_MS);
    expect(LEASE_TIMEOUT_MS).toBeGreaterThan(TENANT_TX_MAX_WAIT_MS + TENANT_TX_TIMEOUT_MS);
    expect(HTTP_CONNECTION_TIMEOUT_MS).toBe(HTTP_REQUEST_TIMEOUT_MS);
    // Include default PRODUCT_API_QUEUE_WAIT_MS (3_000 ms) in worst-case end-to-end envelope.
    expect(3_000 + LEASE_MAX_WAIT_MS + LEASE_TIMEOUT_MS).toBeLessThan(HTTP_CONNECTION_TIMEOUT_MS);
  });

  it('propagates transactional auditOrg errors when deps.prisma is injected while keeping post-commit best-effort', async () => {
    const failingTx = {
      orgAuditLog: { create: vi.fn().mockRejectedValue(new Error('rls_denied')) },
    } as unknown as Pick<PrismaClient, 'orgAuditLog'>;
    await expect(
      auditOrg(
        {
          orgId: ORG.id,
          actorUserId: 'u-1',
          action: 'team.updated',
          targetType: 'team',
          targetId: 'team-1',
        },
        { prisma: failingTx },
      ),
    ).rejects.toThrow('rls_denied');

    // Without injected prisma, best-effort post-commit audit swallows getAdminPrisma() errors.
    await expect(
      auditOrg({
        orgId: ORG.id,
        actorUserId: 'u-1',
        action: 'org.created',
        targetType: 'organisation',
        targetId: ORG.id,
      }),
    ).resolves.toBeUndefined();
  });

  it('passes explicit maxWait/timeout in runWithTenantContext, runInTransaction, and runEnterpriseAuthorityTransaction', async () => {
    const tx = { $executeRaw: vi.fn(async () => 1) };
    const transactionSpy = vi.fn(
      async (fn: (client: Prisma.TransactionClient) => Promise<unknown>, _opts?: unknown) =>
        fn(tx as unknown as Prisma.TransactionClient),
    );
    const client = { $transaction: transactionSpy } as unknown as PrismaClient;

    await runWithTenantContext(
      { prisma: client, context: { domain: ORG.domain, orgId: ORG.id, userId: 'u-1' } },
      async () => 'ok',
    );
    expect(transactionSpy.mock.calls[0]?.[1]).toEqual({
      maxWait: TENANT_TX_MAX_WAIT_MS,
      timeout: TENANT_TX_TIMEOUT_MS,
    });

    await runWithTenantContext(
      { prisma: client, context: { domain: ORG.domain }, maxWait: 7_000, timeout: 18_000 },
      async () => 'ok',
    );
    expect(transactionSpy.mock.calls[1]?.[1]).toEqual({ maxWait: 7_000, timeout: 18_000 });

    await runInTransaction(client, async () => 'ok');
    expect(transactionSpy.mock.calls[2]?.[1]).toEqual({
      maxWait: TENANT_TX_MAX_WAIT_MS,
      timeout: TENANT_TX_TIMEOUT_MS,
    });

    await runEnterpriseAuthorityTransaction(client, async () => 'ok', { timeout: 20_000 });
    expect(transactionSpy.mock.calls[3]?.[1]).toEqual({
      maxWait: TENANT_TX_MAX_WAIT_MS,
      timeout: 20_000,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
  });

  it('passes explicit maxWait/timeout to adminDb.$transaction in leaseAdminConnection and cleans up idempotently', async () => {
    const leaseTx = { id: 'admin-tx' };
    let capturedOptions: unknown;
    let exited = false;
    const adminDb = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => {
        capturedOptions = opts;
        try {
          return await fn(leaseTx);
        } finally {
          exited = true;
        }
      }),
    } as unknown as PrismaClient;

    const lease = await leaseAdminConnection(adminDb);
    expect(lease.db).toBe(leaseTx);
    expect(capturedOptions).toEqual({ maxWait: LEASE_MAX_WAIT_MS, timeout: LEASE_TIMEOUT_MS });
    expect(exited).toBe(false);

    await lease.release();
    expect(exited).toBe(true);
    await expect(lease.release()).resolves.toBeUndefined();
  });

  it('rejects leaseAdminConnection when opening the admin transaction fails before leasing', async () => {
    const adminDb = {
      $transaction: vi.fn(async () => {
        throw new Error('admin pool exhausted');
      }),
    } as unknown as PrismaClient;

    await expect(leaseAdminConnection(adminDb)).rejects.toThrow('admin pool exhausted');
  });

  it('uses injected telephonePrisma or skips telephones in listTeamMembers without calling getAdminPrisma()', async () => {
    const prisma = makePrismaMock();
    prisma.organisation.findFirst.mockResolvedValue(ORG);
    prisma.orgMember.findFirst.mockResolvedValue({ id: 'om-1', orgId: ORG.id, userId: 'u-member', role: 'admin' });
    prisma.team.findFirst.mockResolvedValue({ id: 'team-1' });
    prisma.teamMember.findMany.mockResolvedValue([
      {
        id: 'tm-1', teamId: 'team-1', userId: 'u-colleague', teamRole: 'member',
        status: 'ACTIVE', createdAt: now, updatedAt: now,
      },
    ]);
    prisma.teamMember.count.mockResolvedValue(1);
    prisma.user.findMany.mockResolvedValue([{ id: 'u-colleague', name: 'Colleague', email: 'c@example.com' }]);
    prisma.orgMember.findMany.mockResolvedValue([{ userId: 'u-colleague', role: 'member' }]);

    const findTelephones = vi.fn(async () => [{ userId: 'u-colleague', number: '+420123456789' }]);
    const telephonePrisma = {
      userTelephone: { findMany: findTelephones },
    } as unknown as Pick<PrismaClient, 'userTelephone'>;

    const withPhones = await listTeamMembers(
      { orgId: ORG.id, teamId: 'team-1', domain: ORG.domain, actorUserId: 'u-member', config: makeConfig() },
      { prisma, telephonePrisma },
    );
    expect(withPhones.data[0]?.identity.telephoneNumber).toBe('+420123456789');
    expect(findTelephones).toHaveBeenCalledTimes(1);
    expect(prisma.team.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.orgMember.findFirst).toHaveBeenCalledTimes(1);

    const withoutPhones = await listTeamMembers(
      {
        orgId: ORG.id, teamId: 'team-1', domain: ORG.domain,
        actorUserId: 'u-member', config: makeConfig(), includeTelephones: false,
      },
      { prisma, telephonePrisma },
    );
    expect(withoutPhones.data[0]?.identity.telephoneNumber).toBeUndefined();
    expect(findTelephones).toHaveBeenCalledTimes(1);
  });

  it('writes org audit rows on deps.auditPrisma for team mutations without calling getAdminPrisma()', async () => {
    const prisma = makePrismaMock();
    const auditLogCreate = vi.fn(async () => ({ id: 'audit-1' }));
    const auditPrisma = { orgAuditLog: { create: auditLogCreate } } as unknown as Pick<PrismaClient, 'orgAuditLog'>;
    prisma.organisation.findFirst.mockResolvedValue(ORG);
    prisma.orgMember.findFirst.mockResolvedValue({ id: 'om-owner', orgId: ORG.id, userId: 'u-owner', role: 'owner' });
    prisma.team.findFirst.mockResolvedValue({ id: 'team-1', slug: 'engineering' });
    prisma.team.update.mockResolvedValue({
      id: 'team-1', orgId: ORG.id, groupId: null, name: 'Platform', slug: 'engineering',
      description: null, isDefault: false, createdAt: now, updatedAt: now,
    });

    await updateTeam(
      { orgId: ORG.id, teamId: 'team-1', domain: ORG.domain, actorUserId: 'u-owner', name: 'Platform', config: makeConfig() },
      { prisma, auditPrisma },
    );

    prisma.teamMember.count.mockResolvedValue(0);
    prisma.teamMember.findFirst.mockResolvedValueOnce(null);
    prisma.teamMember.create.mockResolvedValue({
      id: 'tm-1', teamId: 'team-1', userId: 'u-target', teamRole: 'member', createdAt: now, updatedAt: now,
    });
    await addTeamMember(
      { orgId: ORG.id, teamId: 'team-1', domain: ORG.domain, actorUserId: 'u-owner', userId: 'u-target', config: makeConfig() },
      { prisma, auditPrisma },
    );

    prisma.teamMember.findFirst.mockResolvedValue({ id: 'tm-1', teamRole: 'member' });
    prisma.teamMember.update.mockResolvedValue({
      id: 'tm-1', teamId: 'team-1', userId: 'u-target', teamRole: 'admin', createdAt: now, updatedAt: now,
    });
    await changeTeamMemberRole(
      {
        orgId: ORG.id, teamId: 'team-1', domain: ORG.domain,
        actorUserId: 'u-owner', userId: 'u-target', teamRole: 'admin', config: makeConfig(),
      },
      { prisma, auditPrisma },
    );

    expect(auditLogCreate).toHaveBeenCalledTimes(3);
  });

  it('deduplicates assertEntityAccess queries and takes shared user epoch locks in assertTenantEffectAuthority', async () => {
    const clientHash = 'a'.repeat(64);
    const txSql: string[] = [];
    const tx = {
      $queryRaw: vi.fn(async (query: Prisma.Sql) => {
        txSql.push(query.strings.join('?'));
        return [{ lockResult: '' }];
      }),
    } as unknown as Prisma.TransactionClient;
    const orgFindUnique = vi.fn(async () => ({ lifecycleStatus: 'ACTIVE', domain: ORG.domain }));
    const teamFindUnique = vi.fn(async () => ({ lifecycleStatus: 'ACTIVE', orgId: ORG.id }));
    const adminDb = {
      user: { findUnique: vi.fn(async () => ({ lifecycleStatus: 'ACTIVE', accountExpiresAt: null, tokenVersion: 3 })) },
      organisation: { findUnique: orgFindUnique },
      team: {
        findUnique: teamFindUnique,
        findFirst: vi.fn(async () => ({ id: 'team-1' })),
      },
      orgMember: { findUnique: vi.fn(async () => ({ status: 'ACTIVE' })) },
      clientDomain: {
        findUnique: vi.fn(async () => ({
          id: 'cd-1', domain: ORG.domain, status: 'active',
          secrets: [{ secretDigest: digestDomainClientHash(clientHash), hashPrefix: 'aaaaaaaaaaaa' }],
        })),
      },
    } as unknown as PrismaClient;

    const request = {
      accessTokenClaims: {
        userId: 'u-1', tokenVersion: 3, domain: ORG.domain, active: { orgId: ORG.id, teamId: 'team-1' },
      },
      domainAuthClientDomainId: 'cd-1',
      domainAuthClientId: clientHash,
      params: { orgId: ORG.id, teamId: 'team-1' },
      body: {},
    } as unknown as FastifyRequest;

    await assertTenantEffectAuthority(
      request, { domain: ORG.domain, orgId: ORG.id, userId: 'u-1' }, tx, adminDb, { userEpochLock: 'shared' },
    );
    expect(txSql).toHaveLength(2);
    expect(txSql.every((sql) => sql.includes('pg_advisory_xact_lock_shared'))).toBe(true);
    expect(orgFindUnique).toHaveBeenCalledTimes(1);
    expect(teamFindUnique).toHaveBeenCalledTimes(1);

    (request.params as Record<string, string>).teamId = 'team-2';
    await assertTenantEffectAuthority(
      request, { domain: ORG.domain, orgId: ORG.id, userId: 'u-1' }, tx, adminDb, { userEpochLock: 'shared' },
    );
    expect(teamFindUnique).toHaveBeenCalledTimes(3);
  });
});
