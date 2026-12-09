BEGIN;
SET LOCAL lock_timeout='5s';

-- Nessie budgets are advice and alerts, never stops. Convert every Nessie
-- enforce/degrade policy to warn and record its previous mode and version.
-- Other products' policies are untouched. Re-running converts nothing twice.
--
-- Revert (restores only rows nobody has edited since):
--   UPDATE billing_credit_budget_policies AS p
--     SET mode = m.previous_mode, version = p.version + 1, updated_at = CURRENT_TIMESTAMP
--     FROM billing_credit_budget_mode_migrations AS m
--     WHERE m.migration = 'nessie-warn-2026-12' AND m.policy_id = p.id
--       AND p.mode = 'warn' AND p.version = m.migrated_version;
WITH moved AS (
  INSERT INTO billing_credit_budget_mode_migrations
    (policy_id, migration, previous_mode, previous_version, migrated_version)
  SELECT id, 'nessie-warn-2026-12', mode, version, version + 1
    FROM billing_credit_budget_policies
    WHERE product = 'nessie' AND mode IN ('enforce','degrade')
  ON CONFLICT (policy_id, migration) DO NOTHING
  RETURNING policy_id, migrated_version
)
UPDATE billing_credit_budget_policies AS p
  SET mode = 'warn', version = moved.migrated_version, updated_at = CURRENT_TIMESTAMP
  FROM moved
  WHERE p.id = moved.policy_id;

COMMIT;
