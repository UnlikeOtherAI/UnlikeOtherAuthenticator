-- Additive performance indexes for admin lists, latest-login lookups, keyset rosters,
-- refresh-token revocation, billing tariff reads, and retention pruning.
SET lock_timeout = '5s';
SET statement_timeout = '120s';

-- Latest login per user (DISTINCT ON (user_id) ORDER BY user_id, created_at DESC) & user log lists
CREATE INDEX IF NOT EXISTS "login_logs_user_created_desc_idx"
  ON "login_logs" ("user_id", "created_at" DESC);

-- Sidebar team last-login index-only scan & targeted refresh revocation
CREATE INDEX IF NOT EXISTS "refresh_tokens_user_domain_team_created_idx"
  ON "refresh_tokens" ("user_id", "domain", "team_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "refresh_tokens_user_org_active_idx"
  ON "refresh_tokens" ("user_id", "org_id")
  WHERE "revoked_at" IS NULL;
CREATE INDEX IF NOT EXISTS "refresh_tokens_user_team_active_idx"
  ON "refresh_tokens" ("user_id", "team_id")
  WHERE "revoked_at" IS NULL;

-- Keyset pagination & membership authority lookups
CREATE INDEX IF NOT EXISTS "org_members_org_status_created_idx"
  ON "org_members" ("org_id", "status", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "org_members_user_status_idx"
  ON "org_members" ("user_id", "status");
CREATE INDEX IF NOT EXISTS "team_members_team_status_created_idx"
  ON "team_members" ("team_id", "status", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "team_members_user_status_idx"
  ON "team_members" ("user_id", "status");
CREATE INDEX IF NOT EXISTS "teams_org_lifecycle_created_idx"
  ON "teams" ("org_id", "lifecycle_status", "created_at" DESC, "id" DESC);

-- Actionable team invitations (excludes historical accepted/declined/revoked rows)
CREATE INDEX IF NOT EXISTS "team_invites_actionable_org_team_idx"
  ON "team_invites" ("org_id", "team_id", "created_at" DESC)
  WHERE "accepted_at" IS NULL AND "declined_at" IS NULL AND "revoked_at" IS NULL;
CREATE INDEX IF NOT EXISTS "team_invites_actionable_email_idx"
  ON "team_invites" ("email")
  WHERE "accepted_at" IS NULL AND "declined_at" IS NULL AND "revoked_at" IS NULL;

-- Domain users & Admin list sorting
CREATE INDEX IF NOT EXISTS "domain_roles_domain_created_desc_idx"
  ON "domain_roles" ("domain", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "users_created_desc_idx"
  ON "users" ("created_at" DESC);
CREATE INDEX IF NOT EXISTS "users_deletion_requested_idx"
  ON "users" ("account_deletion_requested_at", "id")
  WHERE "account_deletion_requested_at" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "organisations_created_desc_idx"
  ON "organisations" ("created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "organisations_domain_lifecycle_created_idx"
  ON "organisations" ("domain", "lifecycle_status", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "access_requests_org_team_status_created_idx"
  ON "access_requests" ("org_id", "team_id", "status", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "integration_requests_status_submitted_desc_idx"
  ON "client_domain_integration_requests" ("status", "submitted_at" DESC);

-- Billing tariff admin queries (fixes full table scans on term events & active seat subs)
CREATE INDEX IF NOT EXISTS "billing_tariff_term_events_assignment_seq_idx"
  ON "billing_tariff_term_events" ("assignment_id", "sequence" DESC);
CREATE INDEX IF NOT EXISTS "billing_seat_subscriptions_active_tariff_idx"
  ON "billing_seat_subscriptions" ("tariff_id")
  WHERE "ended_at" IS NULL;

-- Retention pruning indexes for telephone tables
CREATE INDEX IF NOT EXISTS "telephone_call_challenges_created_idx"
  ON "telephone_call_challenges" ("created_at");
CREATE INDEX IF NOT EXISTS "telephone_challenges_created_idx"
  ON "telephone_challenges" ("created_at");
CREATE INDEX IF NOT EXISTS "telephone_sms_admissions_created_idx"
  ON "telephone_sms_admissions" ("created_at");
CREATE INDEX IF NOT EXISTS "telephone_lookups_created_idx"
  ON "telephone_lookups" ("created_at");
