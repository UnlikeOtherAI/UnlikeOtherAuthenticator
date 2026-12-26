import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrationRoleFixture } from '../helpers/invitation-migration-role.js';
import { createTestDb } from '../helpers/test-db.js';

type TestDb = NonNullable<Awaited<ReturnType<typeof createTestDb>>>;

const HARDENING_MIGRATION = '20261226100000_harden_admin_table_rls_and_definer_search_path';

describe.skipIf(!process.env.DATABASE_URL)('PostgreSQL RLS & privilege catalog authority', () => {
  let db: TestDb;

  beforeAll(async () => {
    const created = await createTestDb();
    if (!created) throw new Error('DATABASE_URL_REQUIRED');
    db = created;
  });

  afterAll(async () => {
    await db?.cleanup();
  });

  it('enforces forced RLS and revokes uoa_app privileges on all admin-only tables', async () => {
    const tables = await db.prisma.$queryRaw<
      Array<{
        relname: string;
        rls: boolean;
        force_rls: boolean;
        app_can_dml: boolean;
        policy_count: number;
      }>
    >`
      SELECT
        c.relname,
        c.relrowsecurity AS rls,
        c.relforcerowsecurity AS force_rls,
        has_table_privilege('uoa_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS app_can_dml,
        (
          SELECT count(*)::int
          FROM pg_policies p
          WHERE p.schemaname = current_schema()
            AND p.tablename = c.relname
        ) AS policy_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()
        AND c.relkind = 'r'
        AND c.relname NOT IN ('_prisma_migrations', 'ai_translations')
      ORDER BY c.relname
    `;

    expect(tables.length).toBeGreaterThan(200);
    for (const table of tables) {
      expect(table.rls, `${table.relname} missing ENABLE ROW LEVEL SECURITY`).toBe(true);
      expect(table.force_rls, `${table.relname} missing FORCE ROW LEVEL SECURITY`).toBe(true);
      if (table.app_can_dml) {
        expect(
          table.policy_count,
          `${table.relname} grants uoa_app DML without an RLS policy`,
        ).toBeGreaterThan(0);
      }
    }

    const byName = new Map(tables.map((t) => [t.relname, t]));
    for (const adminTable of [
      'domain_email_configs',
      'billing_ledger_runtime_keys',
      'user_identity_verifications',
      'organisation_contract_signatures',
      'organisation_contract_sign_requests',
      'billing_credit_budget_policies',
      'billing_seat_subscriptions',
      'organisation_slug_claims',
    ]) {
      const row = byName.get(adminTable);
      expect(row, `expected ${adminTable} in schema`).toBeDefined();
      expect(row?.app_can_dml, `${adminTable} must not grant DML to uoa_app`).toBe(false);
      expect(row?.rls, `${adminTable} must have RLS enabled`).toBe(true);
      expect(row?.force_rls, `${adminTable} must have FORCE RLS enabled`).toBe(true);
    }
  });

  it('applies cleanly under the non-superuser BYPASSRLS migration role', async () => {
    const fixture = await migrationRoleFixture();
    try {
      await fixture.admin.query(`ALTER ROLE "${fixture.name}" SET role TO uoa_admin`);
      await fixture.copyRemaining(HARDENING_MIGRATION);
      expect(await fixture.deploy()).toBe(0);
      await fixture.copyMigration(HARDENING_MIGRATION);
      expect(await fixture.deploy()).toBe(0);

      const snapshotConfig = await fixture.admin.query<{ proconfig: string[] | null }>(
        `SELECT proconfig FROM pg_proc WHERE pronamespace = $1::regnamespace AND proname = 'billing_checkout_seat_snapshot'`,
        [`"${fixture.name}"`],
      );
      expect(snapshotConfig.rows).toHaveLength(1);
      expect(snapshotConfig.rows[0]?.proconfig?.join(' ')).toContain(
        `search_path=pg_catalog, ${fixture.name}, pg_temp`,
      );
    } finally {
      await fixture.cleanup();
    }
  }, 180_000);
});
