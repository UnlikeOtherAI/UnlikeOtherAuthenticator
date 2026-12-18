-- Additive optional organisation role and identity-scope binding for
-- platform-admin / onboarding invitations. NULL preserves the existing default
-- ('member') on acceptance.
ALTER TABLE "team_invites" ADD COLUMN "org_role" TEXT;
ALTER TABLE "team_invites" ADD COLUMN "expected_user_key" TEXT;
