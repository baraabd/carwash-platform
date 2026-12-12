-- Repair already-applied recovery fences without rewriting their migration.
-- Owner-created triggers invoke this function without granting direct EXECUTE
-- to the runtime identity. Keep invoker rights and the existing trigger intact.
BEGIN;

REVOKE ALL ON FUNCTION "app"."guard_abandoned_booking_request"() FROM PUBLIC;

-- The current migration identity owns future Booking functions, including in
-- shadow replay. A schema-local default revoke cannot remove PostgreSQL's
-- global PUBLIC EXECUTE default; future runtime-callable helpers need an
-- explicit grant from their owning migration.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

COMMIT;
