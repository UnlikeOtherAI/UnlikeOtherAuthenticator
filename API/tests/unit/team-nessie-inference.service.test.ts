import type { PrismaClient } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import { readTeamInferenceAccess, setTeamInferenceAccess } from '../../src/services/team-nessie-inference.service.js';

function fixture() {
  const team = { nessieInferenceGrant: null as string | null, lifecycleStatus: 'ACTIVE',
    org: { lifecycleStatus: 'ACTIVE' } };
  const audit = vi.fn();
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    user: { findUnique: async () => ({ email: 'operator@example.com', lifecycleStatus: 'ACTIVE', tokenVersion: 1 }) },
    domainRole: { findUnique: async () => ({ role: 'SUPERUSER' }) },
    clientDomain: { findUnique: async () => ({ status: 'active' }) },
    billingAppKey: { findMany: async () => [{ serviceId: 'product', service: { identifier: 'nessie' } }] },
    team: {
      findFirst: async ({ where }: { where: { orgId: string; id: string; lifecycleStatus?: string } }) =>
        where.orgId === 'org' && where.id === 'team' && (!where.lifecycleStatus || where.lifecycleStatus === team.lifecycleStatus)
          ? team : null,
      update: async ({ data }: { data: { nessieInferenceGrant: string | null } }) => Object.assign(team, data),
    },
    adminAuditLog: { create: audit },
  };
  const db = { $transaction: (run: (client: typeof tx) => unknown) => run(tx) } as unknown as PrismaClient;
  const scope = { orgId: 'org', teamId: 'team' };
  return { audit, team, tx, read: (orgId = 'org') => readTeamInferenceAccess({ ...scope, orgId, domain: 'api.nessie.works' }, db),
    write: (allowed: boolean, tokenVersion = 1) => setTeamInferenceAccess({
      ...scope, allowed, actor: { userId: 'admin', tokenVersion },
    }, db) };
}

it('denies by default, isolates teams, audits changes and never resurrects old grants', async () => {
  const f = fixture();
  await expect(f.read()).resolves.toEqual({ allowed: false, grant: null });
  await f.write(true);
  const first = await f.read();
  expect(first.allowed).toBe(true);
  await f.write(true);
  expect(await f.read()).toEqual(first);
  expect((await f.read('other')).allowed).toBe(false);
  await f.write(false);
  expect((await f.read()).grant).toBeNull();
  await f.write(true);
  expect((await f.read()).grant).not.toBe(first.grant);
  expect(f.audit).toHaveBeenCalledTimes(3);
});

it('rejects stale operators, inactive teams and other products', async () => {
  const f = fixture();
  await expect(f.write(true, 0)).rejects.toMatchObject({ statusCode: 403 });
  f.team.lifecycleStatus = 'DISABLED';
  await expect(f.write(true)).rejects.toMatchObject({ statusCode: 403 });
  f.tx.billingAppKey.findMany = async () => [];
  await expect(f.read()).rejects.toMatchObject({ statusCode: 403 });
  expect(f.audit).not.toHaveBeenCalled();
});
