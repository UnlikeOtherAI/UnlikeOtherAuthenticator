-- Per-user Stripe Identity KYC status and per-organisation DeepTest authorization contracts.
-- The foreign keys lock users and organisations briefly; bound the wait so a
-- deploy aborts instead of queueing live sign-ins behind it (Docs/deploy.md).
SET lock_timeout = '5s';
SET statement_timeout = '120s';

CREATE TABLE "user_identity_verifications" (
  "user_id" TEXT NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'none',
  "refusal_reason" VARCHAR(32),
  "verified_name" VARCHAR(200),
  "verified_at" TIMESTAMP(3),
  "stripe_verification_session_id" VARCHAR(128),
  "stripe_livemode" BOOLEAN NOT NULL DEFAULT false,
  "last_error_code" VARCHAR(128),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "user_identity_verifications_pkey" PRIMARY KEY ("user_id"),
  CONSTRAINT "user_identity_verifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "user_identity_verifications_stripe_verification_session_id_key"
  ON "user_identity_verifications"("stripe_verification_session_id")
  WHERE "stripe_verification_session_id" IS NOT NULL;
CREATE INDEX "user_identity_verifications_status_idx" ON "user_identity_verifications"("status");

CREATE TABLE "organisation_contract_signatures" (
  "id" TEXT NOT NULL,
  "org_id" TEXT NOT NULL,
  "contract_key" VARCHAR(80) NOT NULL,
  "contract_version" VARCHAR(40) NOT NULL,
  "document_sha256" VARCHAR(64) NOT NULL,
  "signed_by_user_id" TEXT NOT NULL,
  "signer_role" VARCHAR(120) NOT NULL,
  "authority_declared" BOOLEAN NOT NULL DEFAULT true,
  "scope_declared" BOOLEAN NOT NULL DEFAULT true,
  "signer_verified_at" TIMESTAMP(3) NOT NULL,
  "verification_reference" VARCHAR(64) NOT NULL,
  "signed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revoked_at" TIMESTAMP(3),
  "revoked_by_user_id" TEXT,
  CONSTRAINT "organisation_contract_signatures_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "organisation_contract_signatures_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "organisation_contract_signatures_signed_by_user_id_fkey" FOREIGN KEY ("signed_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "organisation_contract_signatures_verification_reference_key"
  ON "organisation_contract_signatures"("verification_reference");
CREATE UNIQUE INDEX "organisation_contract_signatures_active_unique"
  ON "organisation_contract_signatures"("org_id", "contract_key", "contract_version")
  WHERE "revoked_at" IS NULL;
CREATE INDEX "organisation_contract_signatures_org_key_version_idx"
  ON "organisation_contract_signatures"("org_id", "contract_key", "contract_version");
CREATE INDEX "organisation_contract_signatures_signed_by_user_id_idx"
  ON "organisation_contract_signatures"("signed_by_user_id");

CREATE TABLE "organisation_contract_sign_requests" (
  "id" TEXT NOT NULL,
  "org_id" TEXT NOT NULL,
  "contract_key" VARCHAR(80) NOT NULL,
  "requested_by_user_id" TEXT NOT NULL,
  "requested_to_user_id" TEXT NOT NULL,
  "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMP(3),
  CONSTRAINT "organisation_contract_sign_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "organisation_contract_sign_requests_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "organisation_contract_sign_requests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "organisation_contract_sign_requests_requested_to_user_id_fkey" FOREIGN KEY ("requested_to_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "organisation_contract_sign_requests_org_key_resolved_idx"
  ON "organisation_contract_sign_requests"("org_id", "contract_key", "resolved_at");
