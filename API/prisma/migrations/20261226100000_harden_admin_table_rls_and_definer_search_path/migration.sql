-- Harden admin-only tables lacking RLS/uoa_app revokes (HOLE-4) and pin
-- SECURITY DEFINER function search_path (HOLE-5).
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  target_schema text := current_schema();
  tbl record;
  fn record;
  has_bypass boolean;
BEGIN
  SELECT (rolsuper OR rolbypassrls)
    INTO has_bypass
    FROM pg_roles
   WHERE rolname = current_user;

  IF NOT COALESCE(has_bypass, false) THEN
    RAISE EXCEPTION 'Migration requires a superuser or BYPASSRLS role (current_user=%)', current_user;
  END IF;

  -- Preflight: verify ownership over every table we will touch so REVOKE is
  -- never a silent no-op and ALTER TABLE fails fast before partial work.
  FOR tbl IN
    SELECT c.oid, c.relname, c.relowner, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = target_schema
       AND c.relkind = 'r'
       AND c.relname NOT IN ('_prisma_migrations', 'ai_translations')
       AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
     ORDER BY c.relname
  LOOP
    IF NOT pg_has_role(current_user, tbl.relowner, 'MEMBER') THEN
      RAISE EXCEPTION 'Migration role % does not own table %.%',
        current_user, target_schema, tbl.relname;
    END IF;
  END LOOP;

  -- Preflight: verify ownership over any SECURITY DEFINER function whose search_path
  -- does not already start with pg_catalog.
  FOR fn IN
    SELECT p.oid, p.proname, p.proowner
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = target_schema
       AND p.prosecdef
       AND NOT EXISTS (
         SELECT 1
           FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg
          WHERE cfg LIKE 'search_path=pg_catalog,%'
       )
     ORDER BY p.proname, p.oid
  LOOP
    IF NOT pg_has_role(current_user, fn.proowner, 'MEMBER') THEN
      RAISE EXCEPTION 'Migration role % does not own SECURITY DEFINER function %',
        current_user, fn.oid::regprocedure;
    END IF;
  END LOOP;

  -- 1. Harden every non-RLS table (excluding _prisma_migrations and intentionally
  --    readable ai_translations): revoke uoa_app privileges, enable+force RLS,
  --    attach an explicit deny-all policy for uoa_app, and post-assert zero grants.
  FOR tbl IN
    SELECT c.oid, c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = target_schema
       AND c.relkind = 'r'
       AND c.relname NOT IN ('_prisma_migrations', 'ai_translations')
       AND NOT c.relrowsecurity
     ORDER BY c.relname
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM uoa_app', target_schema, tbl.relname);
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', target_schema, tbl.relname);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', target_schema, tbl.relname);

    IF NOT EXISTS (
      SELECT 1
        FROM pg_policies
       WHERE schemaname = target_schema
         AND tablename = tbl.relname
         AND policyname = 'uoa_app_deny_all'
    ) THEN
      EXECUTE format(
        'CREATE POLICY uoa_app_deny_all ON %I.%I FOR ALL TO uoa_app USING (false) WITH CHECK (false)',
        target_schema,
        tbl.relname
      );
    END IF;

    IF has_table_privilege('uoa_app', tbl.oid, 'SELECT, INSERT, UPDATE, DELETE') THEN
      RAISE EXCEPTION 'uoa_app still holds DML privileges on admin table %.%',
        target_schema, tbl.relname;
    END IF;
  END LOOP;

  -- 2. Force RLS on any remaining RLS-enabled tables that lacked FORCE ROW LEVEL SECURITY
  --    (including organisation_slug_claims, bans, and product_erasure_*), and revoke
  --    uoa_app privileges on organisation_slug_claims.
  FOR tbl IN
    SELECT c.oid, c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = target_schema
       AND c.relkind = 'r'
       AND c.relname NOT IN ('_prisma_migrations', 'ai_translations')
       AND c.relrowsecurity
       AND NOT c.relforcerowsecurity
     ORDER BY c.relname
  LOOP
    IF tbl.relname = 'organisation_slug_claims' THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM uoa_app', target_schema, tbl.relname);
      IF has_table_privilege('uoa_app', tbl.oid, 'SELECT, INSERT, UPDATE, DELETE') THEN
        RAISE EXCEPTION 'uoa_app still holds DML privileges on %.organisation_slug_claims',
          target_schema;
      END IF;
    END IF;
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', target_schema, tbl.relname);
  END LOOP;

  -- 3. Stop granting future tables in this schema to uoa_app by default.
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM uoa_app',
    target_schema
  );
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'uoa_admin')
     AND pg_has_role(current_user, 'uoa_admin', 'MEMBER') THEN
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE uoa_admin IN SCHEMA %I REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM uoa_app',
      target_schema
    );
  END IF;

  -- 4. Pin search_path = pg_catalog, <schema>, pg_temp on every SECURITY DEFINER function
  --    whose search_path does not already start with pg_catalog (restoring
  --    billing_checkout_seat_snapshot() and tightening enqueue_directory_person()).
  FOR fn IN
    SELECT p.oid
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = target_schema
       AND p.prosecdef
       AND NOT EXISTS (
         SELECT 1
           FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg
          WHERE cfg LIKE 'search_path=pg_catalog,%'
       )
     ORDER BY p.proname, p.oid
  LOOP
    EXECUTE format(
      'ALTER FUNCTION %s SET search_path = pg_catalog, %I, pg_temp',
      fn.oid::regprocedure,
      target_schema
    );
  END LOOP;

  IF to_regprocedure(format('%I.billing_checkout_seat_snapshot()', target_schema)) IS NOT NULL THEN
    EXECUTE format(
      'REVOKE ALL ON FUNCTION %I.billing_checkout_seat_snapshot() FROM PUBLIC',
      target_schema
    );
  END IF;
END
$$;
