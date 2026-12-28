CREATE TABLE "domain_security_events" (
  "id" UUID NOT NULL PRIMARY KEY,
  "domain_id" TEXT NOT NULL,
  "org_id" TEXT,
  "subject_id" TEXT,
  "action" TEXT NOT NULL,
  "result" TEXT NOT NULL,
  "category" TEXT,
  "ip" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "domain_security_events_delivery_idx" ON "domain_security_events" ("domain_id", "created_at", "id");
ALTER TABLE "domain_security_events" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "domain_security_events" FROM PUBLIC;
REVOKE ALL ON "domain_security_events" FROM uoa_app;
GRANT SELECT, INSERT, DELETE ON "domain_security_events" TO uoa_admin;
