# booking-service

**Status: implemented, not accepted for production (`BUSINESS_READY = false`, readiness 503).**

Owns the booking lifecycle: the Booking aggregate, its immutable snapshots
(contact, vehicle, address/service area, priced catalog selection, slot), the
idempotent create command and the durable creation saga (process manager) that
validates the quote, creates the Billing obligation, commits the Scheduling hold
(pivot) and publishes `booking.created.v1` through the transactional outbox.
Technician assignment is Dispatch's and is never stored here. The assigned
technician reads a purpose-limited view
(`GET /internal/v1/booking/bookings/:id/technician-view`, `work.read:assigned`),
authorized by asking Dispatch on every request; unknown means 503, never allow.

Database: `cw_booking` (tables `booking`, `booking_request`, `booking_saga`,
`outbox_message`, `audit_entry`). No other service may read or write them.

Processes:
- API: `node dist/main.js` (`/internal/v1/booking/bookings`).
- Saga worker: `node dist/workers/saga.main.js [--interval-ms 500] [--batch 20]`.

Configuration: `DATABASE_URL`, `IDENTITY_URL`, `PRICING_URL`, `SCHEDULING_URL`,
`VEHICLE_URL`, `CUSTOMER_URL`, `BILLING_URL`, `BOOKING_TOKEN_<OWNER>` (interim
per-owner service credentials), `BOOKING_OWNER_TIMEOUT_MS`, `BOOKING_SAGA_LEASE_MS`,
`BOOKING_INLINE_SAGA_BUDGET_MS`, `BOOKING_CLAIM_LEASE_MS`,
`BOOKING_USER_REQUESTS_PER_MINUTE`, `BOOKING_DISPATCH_URL`, `BOOKING_DISPATCH_CLIENT_ID`,
`BOOKING_DISPATCH_CLIENT_TOKEN`, `BOOKING_DISPATCH_TIMEOUT_MS`. A missing owner URL or
credential fails closed; a partial or malformed `BOOKING_DISPATCH_*` stops startup.

Design, invariants, evidence and blockers: `docs/production/C/P02-C2-booking.md`
and `docs/production/C/contract-requests/CR-P02-C2-booking-v1.md`; technician view:
`docs/production/C/P03-C3-booking-technician-view.md` and
`docs/production/C/contract-requests/CR-P03-C3-booking-technician-view.md`.

## Ambiguous create recovery

`POST /internal/v1/booking/bookings/by-request/:idempotencyKey/abandon` requires
the authenticated principal's `bookings.create:self` permission, an empty JSON
object and an `Idempotency-Key` header equal to the target key. The receipt is
`{ requestKey, outcome: 'ABANDONED', bookingId: null }`, or
`{ requestKey, outcome: 'BOUND', bookingId }` when a booking already exists.
`BOUND` recovers the existing booking; it does not cancel it or repeat its saga.

An absent/capturing key is retired under the same unique key and row lock used
by create binding. Snapshot capture makes owner reads only. A retired capture
cannot bind a booking or start external money/capacity effects, and cleanup
cannot delete the terminal fence. A database trigger protects the tombstone
against older replica lease updates or deletion. The retirement timestamp and
correlation ID remain in the owner database; no personal command payload is
needed in browser storage.

Migration `20261212090000_booking_create_recovery_fence` is additive. Its follow-up
`20261212091000_booking_create_recovery_function_acl` removes direct PUBLIC
execution of the guard and disables PUBLIC execution for future functions owned
by the Booking migration identity. The trigger retains invoker rights and works
for Booking runtime writes without granting the runtime direct EXECUTE. These
database ACLs have no Prisma schema-model representation.

Apply both migrations before the new Booking API and customer bundle. Keep them
and their tombstones when rolling application code back; deleting a tombstone could
permit an old delayed create. Older replicas may return a conflict for a retired
key but cannot bind it. Readiness, hosted acceptance and rollout remain separate
from these local implementation guarantees.
