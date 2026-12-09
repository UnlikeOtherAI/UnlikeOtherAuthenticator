BEGIN;
SET LOCAL lock_timeout='5s';

-- A warn policy is advice with a finite limit. NOT VALID checks every new or
-- changed row without scanning history; no warn row could be stored before.
ALTER TABLE billing_credit_budget_policies
  ADD COLUMN updated_by_user_id text,
  ADD CONSTRAINT billing_credit_budget_warn_limit
    CHECK (mode <> 'warn' OR limit_microcredits IS NOT NULL) NOT VALID;

-- One signed delivery obligation per warn policy version, window and level.
-- It commits with the dispatch that crossed the level and never blocks it.
CREATE TABLE billing_credit_budget_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id text NOT NULL,
  policy_version integer NOT NULL,
  window_start timestamp(3) NOT NULL,
  window_end timestamp(3),
  level varchar(16) NOT NULL,
  domain text NOT NULL,
  product varchar(100) NOT NULL,
  org_id text NOT NULL,
  team_id text NOT NULL,
  dispatch_id varchar(160) NOT NULL,
  scope_type varchar(24) NOT NULL,
  scope_id varchar(256) NOT NULL,
  period varchar(24) NOT NULL,
  limit_microcredits bigint NOT NULL,
  warn_threshold_percent integer NOT NULL,
  used_microcredits bigint NOT NULL,
  owner_user_id text,
  set_by_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT billing_credit_budget_alert_level CHECK (level IN ('threshold','limit')),
  CONSTRAINT billing_credit_budget_alert_amounts CHECK (
    limit_microcredits >= 0 AND used_microcredits >= 0
    AND warn_threshold_percent BETWEEN 0 AND 100)
);
CREATE UNIQUE INDEX billing_credit_budget_alerts_policy_version_window_start_level_key
  ON billing_credit_budget_alerts (policy_id, policy_version, window_start, level);
CREATE INDEX billing_credit_budget_alerts_due
  ON billing_credit_budget_alerts (next_attempt_at, created_at) WHERE delivered_at IS NULL;
ALTER TABLE billing_credit_budget_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_credit_budget_alerts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON billing_credit_budget_alerts FROM uoa_app;
GRANT SELECT, INSERT, UPDATE ON billing_credit_budget_alerts TO uoa_admin;
CREATE POLICY billing_credit_budget_alerts_deny_app ON billing_credit_budget_alerts
  TO uoa_app USING (false) WITH CHECK (false);

CREATE TABLE billing_credit_budget_mode_migrations (
  policy_id text NOT NULL,
  migration varchar(64) NOT NULL,
  previous_mode varchar(24) NOT NULL,
  previous_version integer NOT NULL,
  migrated_version integer NOT NULL,
  migrated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (policy_id, migration)
);
ALTER TABLE billing_credit_budget_mode_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_credit_budget_mode_migrations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON billing_credit_budget_mode_migrations FROM uoa_app;
GRANT SELECT, INSERT, UPDATE ON billing_credit_budget_mode_migrations TO uoa_admin;
CREATE POLICY billing_credit_budget_mode_migrations_deny_app
  ON billing_credit_budget_mode_migrations TO uoa_app USING (false) WITH CHECK (false);

COMMIT;
