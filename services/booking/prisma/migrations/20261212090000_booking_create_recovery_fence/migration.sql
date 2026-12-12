-- Retire ambiguous, unbound create keys without persisting customer details in
-- browser storage. The existing principal/key row serializes this command with
-- claim capture and the atomic booking+saga binding. No bound booking is cancelled.
ALTER TABLE "booking_request"
  ADD COLUMN "abandoned_at" TIMESTAMPTZ(3),
  ADD COLUMN "abandoned_correlation_id" UUID;

ALTER TABLE "booking_request" DROP CONSTRAINT "booking_request_state_ck";
ALTER TABLE "booking_request" ADD CONSTRAINT "booking_request_state_ck"
  CHECK ("state" IN ('CAPTURING', 'BOUND', 'ABANDONED'));
ALTER TABLE "booking_request" ADD CONSTRAINT "booking_request_abandoned_ck"
  CHECK (("state" = 'ABANDONED' AND "abandoned_at" IS NOT NULL AND "abandoned_correlation_id" IS NOT NULL)
      OR ("state" <> 'ABANDONED' AND "abandoned_at" IS NULL AND "abandoned_correlation_id" IS NULL));

-- Keep the fence terminal even with a delayed pre-upgrade replica. In particular,
-- no stale capture cleanup or lease takeover may erase/reactivate a retired key.
CREATE FUNCTION "guard_abandoned_booking_request"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."state" = 'ABANDONED' THEN
    RAISE EXCEPTION 'BOOKING_REQUEST_ABANDONMENT_IMMUTABLE';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."state" = 'ABANDONED'
     AND (OLD."state" <> 'CAPTURING' OR NEW."fence" <> OLD."fence" + 1) THEN
    RAISE EXCEPTION 'BOOKING_REQUEST_ABANDONMENT_INVALID';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "booking_request_guard_abandonment"
  BEFORE UPDATE OR DELETE ON "booking_request"
  FOR EACH ROW EXECUTE FUNCTION "guard_abandoned_booking_request"();
