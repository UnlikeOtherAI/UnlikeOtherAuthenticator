-- Additive performance indexes for hot auth/org request paths and background pollers.
-- Eliminates sequential full-table scans on assurance validation, sidebar/org context,
-- product team policy resolution, enterprise maintenance pruning, and delivery queues.
SET lock_timeout = '5s';
SET statement_timeout = '120s';

-- Session assurance & independent credential admission hot path
CREATE INDEX IF NOT EXISTS "external_identities_user_id_idx"
  ON "external_identities" ("user_id");
CREATE INDEX IF NOT EXISTS "external_identities_proof_auth_evidence_idx"
  ON "external_identities" ("proof_authentication_evidence_id")
  WHERE "proof_authentication_evidence_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "org_email_domains_verified_domain_idx"
  ON "organisation_email_domains" ("email_domain")
  WHERE "verified_at" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "org_email_domains_status_checked_at_idx"
  ON "organisation_email_domains" ("status", "checked_at");
CREATE INDEX IF NOT EXISTS "org_email_domains_pending_challenge_exp_idx"
  ON "organisation_email_domains" ("challenge_expires_at")
  WHERE "status" = 'PENDING';
CREATE INDEX IF NOT EXISTS "scim_resource_links_connection_user_idx"
  ON "scim_resource_links" ("connection_id", "user_id");
CREATE INDEX IF NOT EXISTS "org_sso_connections_client_domain_org_idx"
  ON "org_sso_connections" ("client_domain", "org_id");

-- Assurance & evidence hierarchy + retention pruning (prevents O(N^2) NOT EXISTS scans)
CREATE INDEX IF NOT EXISTS "session_assurances_parent_id_idx"
  ON "session_assurances" ("parent_id")
  WHERE "parent_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "session_assurances_expires_at_idx"
  ON "session_assurances" ("expires_at");
CREATE INDEX IF NOT EXISTS "authentication_evidence_parent_id_idx"
  ON "authentication_evidence" ("parent_id")
  WHERE "parent_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "authorization_codes_auth_evidence_id_idx"
  ON "authorization_codes" ("authentication_evidence_id")
  WHERE "authentication_evidence_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "signing_continuations_auth_evidence_id_idx"
  ON "signing_continuations" ("authentication_evidence_id")
  WHERE "authentication_evidence_id" IS NOT NULL;

-- /org/me sidebar, refresh-token family & product team policy hot paths
CREATE INDEX IF NOT EXISTS "refresh_tokens_user_domain_team_idx"
  ON "refresh_tokens" ("user_id", "domain", "team_id");
CREATE INDEX IF NOT EXISTS "refresh_tokens_active_family_expires_idx"
  ON "refresh_tokens" ("family_id", "expires_at")
  WHERE "revoked_at" IS NULL;
CREATE INDEX IF NOT EXISTS "team_invites_email_idx"
  ON "team_invites" ("email");
CREATE INDEX IF NOT EXISTS "team_invites_accepted_user_team_idx"
  ON "team_invites" ("accepted_user_id", "team_id")
  WHERE "accepted_user_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "billing_app_keys_active_purpose_issuer_idx"
  ON "billing_app_keys" ("purpose", "actor_issuer")
  WHERE "revoked_at" IS NULL;
CREATE INDEX IF NOT EXISTS "oauth_clients_native_app_id_idx"
  ON "oauth_clients" ("native_app_id")
  WHERE "native_app_id" IS NOT NULL;

-- High-frequency background poller queues
CREATE INDEX IF NOT EXISTS "directory_webhook_events_pending_idx"
  ON "directory_webhook_events" ("domain", "next_attempt_at", "created_at", "id")
  WHERE "delivered_at" IS NULL;
CREATE INDEX IF NOT EXISTS "billing_auto_seat_changes_pending_idx"
  ON "billing_automatic_seat_changes" ("next_attempt_at", "id")
  WHERE "completed_at" IS NULL;
CREATE INDEX IF NOT EXISTS "billing_auto_seat_changes_invite_id_idx"
  ON "billing_automatic_seat_changes" ("invite_id")
  WHERE "invite_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "org_revocation_consumers_enabled_next_idx"
  ON "org_revocation_consumers" ("enabled", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "org_revocation_consumers_machine_due_idx"
  ON "org_revocation_consumers" ("enabled", "machine_capability_version", "machine_next_attempt_at");
CREATE INDEX IF NOT EXISTS "product_erasure_jobs_notice_due_idx"
  ON "product_erasure_jobs" ("notice_due_at")
  WHERE "completed_at" IS NOT NULL AND "notice_due_at" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "product_erasure_jobs_pending_created_idx"
  ON "product_erasure_jobs" ("created_at")
  WHERE "completed_at" IS NULL;
CREATE INDEX IF NOT EXISTS "billing_seat_subscriptions_org_id_idx"
  ON "billing_seat_subscriptions" ("org_id");
CREATE INDEX IF NOT EXISTS "billing_seat_subscriptions_commercial_end_idx"
  ON "billing_seat_subscriptions" ("commercial_ends_at", "id")
  WHERE "contract_service_term_id" IS NOT NULL AND "ended_at" IS NULL;
