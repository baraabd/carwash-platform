import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bookingV1 } from '@carwash/contracts';
import { BookingError } from '../../src/domain';
import { mapError } from '../../src/transport/http/http-errors';

test('create retirement wire contract contains only a key and an authoritative outcome', () => {
  const requestKey = randomUUID();
  assert.deepEqual(bookingV1.parseAbandonBookingRequestV1({}), {});
  for (const body of [
    null,
    [],
    { bookingId: randomUUID() },
    { principal: 'other' },
    { contact: {} },
  ])
    assert.throws(() => bookingV1.parseAbandonBookingRequestV1(body));
  for (const receipt of [
    { requestKey, outcome: 'ABANDONED', bookingId: null },
    { requestKey, outcome: 'BOUND', bookingId: randomUUID() },
  ])
    assert.deepEqual(bookingV1.parseAbandonBookingResultV1(receipt), receipt);
  for (const receipt of [
    { requestKey, outcome: 'ABANDONED', bookingId: randomUUID() },
    { requestKey, outcome: 'BOUND', bookingId: null },
    { requestKey, outcome: 'NOT_FOUND', bookingId: null },
    { requestKey: 'short', outcome: 'ABANDONED', bookingId: null },
    { requestKey, outcome: 'ABANDONED', bookingId: null, contact: {} },
  ])
    assert.throws(() => bookingV1.parseAbandonBookingResultV1(receipt));
});

test('a permanently retired create key has a definitive public conflict reason', () => {
  assert.deepEqual(mapError(new BookingError('BOOKING_REQUEST_ABANDONED', 'retired')), {
    code: 'CONFLICT',
    status: 409,
    reason: 'BOOKING_REQUEST_ABANDONED',
  });
});
