-- A guest belongs to the product that invited them, not to the product that owns the organisation.
--
-- A product mapped to `all_active_memberships` (product-team-policy.service.ts) serves teams of
-- organisations another product created, and invites guests into them. Migration
-- 20261220190000_team_guest_role showed a guest membership only to the organisation's own product,
-- so such a guest could accept but never sign in to the product that invited them, while the owning
-- product, which never admitted them, would have listed the team. Both columns record the issuing
-- product instead, and every membership reader filters on them (guest-membership.ts).
--
-- Touches live tables, so it aborts rather than queue normal traffic behind its locks.
SET lock_timeout = '5s';
SET statement_timeout = '120s';

-- 1. The product (client domain) that created an invitation. Recorded on every new invitation;
--    left NULL on full invitations created before this column.
ALTER TABLE "team_invites" ADD COLUMN "issuer_domain" TEXT;

-- 2. The product a guest membership belongs to, copied from the invitation that granted it.
ALTER TABLE "team_members" ADD COLUMN "guest_domain" TEXT;

-- Guest rows from before this migration keep the visibility they had: their organisation's product.
UPDATE "team_invites" i
   SET "issuer_domain" = o."domain"
  FROM "organisations" o
 WHERE o."id" = i."org_id"
   AND i."team_role" = 'guest';

UPDATE "team_members" m
   SET "guest_domain" = o."domain"
  FROM "teams" t
  JOIN "organisations" o ON o."id" = t."org_id"
 WHERE t."id" = m."team_id"
   AND m."team_role" = 'guest';

-- A guest row with no product would be invisible everywhere; refuse it instead.
ALTER TABLE "team_invites" ADD CONSTRAINT "team_invites_guest_issuer_domain"
  CHECK ("team_role" <> 'guest' OR "issuer_domain" IS NOT NULL);

ALTER TABLE "team_members" ADD CONSTRAINT "team_members_guest_domain"
  CHECK ("team_role" <> 'guest' OR "guest_domain" IS NOT NULL);
