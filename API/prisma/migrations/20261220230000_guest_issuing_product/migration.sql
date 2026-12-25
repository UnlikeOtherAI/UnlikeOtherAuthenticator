-- A guest belongs to the product that invited them, not to the product that owns the organisation.
--
-- A product mapped to `all_active_memberships` (product-team-policy.service.ts) serves teams of
-- organisations another product created, and invites guests into them. Migration
-- 20261220190000_team_guest_role showed a guest membership only to the organisation's own product,
-- so such a guest could accept but never sign in to the product that invited them, while the owning
-- product, which never admitted them, would have listed the team. Both columns record the issuing
-- product instead, and every membership reader filters on them (guest-membership.ts).
--
-- Adding a nullable column without a default rewrites no rows and fires no triggers. Rows from
-- before this migration are deliberately not backfilled: an UPDATE of `team_invites` or
-- `team_members` fires the billing, directory and provenance triggers for every row it touches,
-- and the deferred `billing_seat_refresh` events it queues make any later ALTER TABLE in this
-- transaction fail. The first version of this file did exactly that and failed in production on
-- 2026-12-20 (55006, rolled back, the attempt kept in `_prisma_migrations`). A guest row with no
-- product is visible to no product; the two that existed, both test accounts, are invited again.
--
-- Touches live tables, so it aborts rather than queue normal traffic behind its locks.
SET lock_timeout = '5s';
SET statement_timeout = '120s';

-- 1. The product (client domain) that created an invitation. Written on every new invitation.
ALTER TABLE "team_invites" ADD COLUMN "issuer_domain" TEXT;

-- 2. The product a guest membership belongs to, copied from the invitation that granted it.
ALTER TABLE "team_members" ADD COLUMN "guest_domain" TEXT;
