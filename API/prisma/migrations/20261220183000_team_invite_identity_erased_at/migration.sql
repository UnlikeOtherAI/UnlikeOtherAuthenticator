-- Mark retained payment-bound invitation tombstones whose subject/team was erased so
-- operational invitation history excludes them while immutable billing evidence stays intact.
ALTER TABLE "team_invites"
  ADD COLUMN IF NOT EXISTS "identity_erased_at" TIMESTAMPTZ(3);
