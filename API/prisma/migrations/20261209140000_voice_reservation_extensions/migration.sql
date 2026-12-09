BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='120s';

-- A live call leg may be extended by a fresh quote for the extra seconds. The
-- leg's maximum duration, hold and raw cost bound are always the original
-- quote plus the sum of its immutable extensions; nothing else may change them.
ALTER TABLE billing_voice_reservations
  ADD COLUMN extension_raw_cost_bound decimal(38,18) NOT NULL DEFAULT 0,
  ADD CONSTRAINT voice_reservation_extension_bound CHECK (extension_raw_cost_bound >= 0);

CREATE TABLE billing_voice_reservation_extensions (
  id text PRIMARY KEY,
  reservation_id text NOT NULL REFERENCES billing_voice_reservations(id) ON DELETE RESTRICT,
  extension_id varchar(160) NOT NULL,
  quote_id text NOT NULL UNIQUE REFERENCES billing_voice_quotes(id) ON DELETE RESTRICT,
  additional_seconds integer NOT NULL,
  raw_cost_bound decimal(38,18) NOT NULL,
  reserved_microcredits bigint NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (reservation_id, extension_id),
  CONSTRAINT voice_extension_shape CHECK (additional_seconds BETWEEN 1 AND 14400
    AND raw_cost_bound >= 0 AND reserved_microcredits >= 0)
);
ALTER TABLE billing_voice_reservation_extensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_voice_reservation_extensions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON billing_voice_reservation_extensions FROM PUBLIC, uoa_app;
GRANT SELECT, INSERT ON billing_voice_reservation_extensions TO uoa_admin;

CREATE FUNCTION billing_voice_extension_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Voice extension history is retained' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS (SELECT 1 FROM billing_voice_reservations r JOIN billing_voice_quotes q ON q.id=NEW.quote_id
   JOIN billing_voice_quotes o ON o.id=r.quote_id
   WHERE r.id=NEW.reservation_id AND r.state='dispatching' AND q.id <> r.quote_id
     AND q.service_id=r.service_id AND q.grant_id=r.grant_id AND q.account_sid=r.account_sid
     AND q."from"=r."from" AND q."to"=r."to" AND q.direction=r.direction
     AND q.stream_enabled=o.stream_enabled AND q.markup_bps=o.markup_bps
     AND q.max_duration_seconds=NEW.additional_seconds AND q.raw_cost_bound=NEW.raw_cost_bound
     AND q.reserved_microcredits=NEW.reserved_microcredits
     AND NOT EXISTS (SELECT 1 FROM billing_voice_reservations u WHERE u.quote_id=NEW.quote_id)) THEN
   RAISE EXCEPTION 'Voice extension lacks an exact live leg and fresh quote' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER voice_extension_guard BEFORE INSERT OR UPDATE OR DELETE ON billing_voice_reservation_extensions
 FOR EACH ROW EXECUTE FUNCTION billing_voice_extension_guard();

CREATE OR REPLACE FUNCTION billing_voice_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed TEXT[];
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Voice financial history is retained' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='billing_voice_quotes' THEN RAISE EXCEPTION 'Voice quote is immutable' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='billing_voice_grants' THEN
   IF to_jsonb(NEW)-'revoked_at' IS DISTINCT FROM to_jsonb(OLD)-'revoked_at' OR OLD.revoked_at IS NOT NULL THEN
     RAISE EXCEPTION 'Voice grant is immutable' USING ERRCODE='23514';
   END IF;
 ELSE
   allowed:=ARRAY['state','updated_at','call_sid','dispatch_token_digest','dispatch_claimed_at','debited_microcredits','actual_amount','actual_duration_seconds'];
   -- An extension may raise duration, hold and bound of a live leg only to
   -- exactly the original quote plus all of its recorded extensions.
   IF (NEW.max_duration_seconds, NEW.reserved_microcredits, NEW.extension_raw_cost_bound)
       IS DISTINCT FROM (OLD.max_duration_seconds, OLD.reserved_microcredits, OLD.extension_raw_cost_bound) THEN
     IF OLD.state <> 'dispatching' OR NEW.state <> 'dispatching' OR NOT EXISTS (
       SELECT 1 FROM billing_voice_quotes q
         CROSS JOIN LATERAL (SELECT COALESCE(SUM(e.additional_seconds),0) AS seconds,
           COALESCE(SUM(e.reserved_microcredits),0) AS held, COALESCE(SUM(e.raw_cost_bound),0) AS bound
           FROM billing_voice_reservation_extensions e WHERE e.reservation_id=NEW.id) x
         WHERE q.id=NEW.quote_id AND x.seconds > 0
           AND NEW.max_duration_seconds = q.max_duration_seconds + x.seconds
           AND NEW.reserved_microcredits = q.reserved_microcredits + x.held
           AND NEW.extension_raw_cost_bound = x.bound) THEN
       RAISE EXCEPTION 'Voice reservation extension lacks exact recorded evidence' USING ERRCODE='23514';
     END IF;
     allowed:=allowed || ARRAY['max_duration_seconds','reserved_microcredits','extension_raw_cost_bound'];
   END IF;
   IF to_jsonb(NEW)-allowed IS DISTINCT FROM to_jsonb(OLD)-allowed OR OLD.state IN ('settled','released') OR
      (OLD.call_sid IS NOT NULL AND NEW.call_sid IS DISTINCT FROM OLD.call_sid) OR
      (OLD.dispatch_claimed_at IS NOT NULL AND (NEW.dispatch_claimed_at IS DISTINCT FROM OLD.dispatch_claimed_at OR
        NEW.dispatch_token_digest IS DISTINCT FROM OLD.dispatch_token_digest)) OR
      (OLD.state <> 'reserved' AND NEW.state='reserved') OR
      (NEW.state='dispatching' AND NEW.dispatch_claimed_at IS NULL) THEN
     RAISE EXCEPTION 'Voice reservation binding or terminal evidence changed' USING ERRCODE='23514';
   END IF;
 END IF;
 RETURN NEW;
END $$;

COMMIT;
