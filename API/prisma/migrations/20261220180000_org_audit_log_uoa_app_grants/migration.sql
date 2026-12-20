-- Ensure `uoa_app` holds append-only SELECT/INSERT table privileges on `org_audit_log`
-- regardless of which role ran `prisma migrate deploy` (matching the existing tenant-scoped
-- RLS policies `org_audit_log_insert` and `org_audit_log_select` from 20260707104937).
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'uoa_app') THEN
    GRANT SELECT, INSERT ON TABLE "org_audit_log" TO "uoa_app";
  END IF;
END
$$;
