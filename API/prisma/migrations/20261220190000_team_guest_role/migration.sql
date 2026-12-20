-- Guests: external people admitted to chosen teams only (role-grants.ts GUEST_ROLE).
--
-- Touches live tables, so it aborts rather than queue normal traffic behind its locks.
SET lock_timeout = '5s';
SET statement_timeout = '120s';

-- 1. `team_invites.client_reference` — an opaque reference the inviting product attaches to a
--    named invitation, so it can recognise the membership that invitation produced (Nessie maps it
--    to the projects a guest was invited to). One actionable invitation per (team, reference): a
--    retried create finds the first and changes nothing, and a resend carries the reference onto
--    its replacement after revoking the original, so the predicate below never sees both.
ALTER TABLE "team_invites" ADD COLUMN "client_reference" TEXT;

ALTER TABLE "team_invites" ADD CONSTRAINT "team_invites_client_reference_length"
  CHECK ("client_reference" IS NULL OR char_length("client_reference") BETWEEN 1 AND 200);

CREATE UNIQUE INDEX "team_invites_one_actionable_per_team_client_reference"
  ON "team_invites"("team_id", "client_reference")
  WHERE "client_reference" IS NOT NULL
    AND "accepted_at" IS NULL
    AND "declined_at" IS NULL
    AND "revoked_at" IS NULL
    AND "approval_status" <> 'DENIED';

-- 2. A full team membership lifts an org guest to `member`.
--
--    The org role is `guest` exactly while the person holds no full team membership in that
--    organisation. Every path that writes a team membership — invitations, invite links, access
--    requests, manager adds and role changes, SCIM, admin tools — would otherwise have to restate
--    the rule; the database holds it once instead. It runs as the writing role, so the update is
--    subject to the same org-scoped RLS as the team write that fired it (both rows belong to the
--    same organisation). Guest-enabled domains must name `member` in `org_roles`; config
--    validation refuses a guest vocabulary without it.
CREATE FUNCTION team_member_lifts_org_guest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "org_members" om
     SET "role" = 'member', "updated_at" = now()
    FROM "teams" t
   WHERE t."id" = NEW."team_id"
     AND om."org_id" = t."org_id"
     AND om."user_id" = NEW."user_id"
     AND om."status" = 'ACTIVE'
     AND om."role" = 'guest';
  RETURN NULL;
END
$$;

CREATE TRIGGER team_member_lifts_org_guest
  AFTER INSERT OR UPDATE OF "team_role", "status" ON "team_members"
  FOR EACH ROW
  WHEN (NEW."status" = 'ACTIVE' AND NEW."team_role" <> 'guest')
  EXECUTE FUNCTION team_member_lifts_org_guest();
