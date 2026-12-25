-- Additive optional organisation role and identity-scope binding for
-- platform-admin / onboarding invitations. NULL preserves the existing default
-- ('member') on acceptance.
-- The cadeom fork already added both columns as 20261218100000_team_invite_org_role,
-- so this must also succeed on a database that has them.
SET lock_timeout = '5s';
SET statement_timeout = '120s';

ALTER TABLE "team_invites" ADD COLUMN IF NOT EXISTS "org_role" TEXT;
ALTER TABLE "team_invites" ADD COLUMN IF NOT EXISTS "expected_user_key" TEXT;
