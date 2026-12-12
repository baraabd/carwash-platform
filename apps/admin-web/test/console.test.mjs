/**
 * Pure console rules, executed on the TypeScript sources with Node's built-in
 * type stripping (no bundler, no DOM). Browser behaviour is covered by
 * tests/production/D/admin-operations.browser.mjs.
 */
/* global crypto, Response -- Node 24 web globals */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { capabilities, canOpen, defaultScreen, isStaff } from '../src/domain/access.ts';
import {
  STATUS_TONE,
  bookingReference,
  isDerivedStatus,
  periodWindow,
  shortRef,
} from '../src/domain/bookings.ts';
import { MAX_VALIDITY_DAYS, approval, isProblem, rejection } from '../src/domain/review.ts';
import {
  csrfToken,
  idempotencyKey,
  integer,
  list,
  object,
  oneOf,
  request,
  text,
  bindSessionRequests,
} from '../src/api/http.ts';

const session = (permissions, principalKind = 'account') => ({
  subject: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  authVersion: 1,
  principalKind,
  roles: [],
  permissions,
});

test('refresh never rebinds an old console command to a replacement cookie session', async () => {
  const originalFetch = globalThis.fetch;
  const originalDocument = globalThis.document;
  const original = session(['billing.reconcile']);
  const replacement = session(['billing.reconcile']);
  const expected = `account:${original.subject}:${original.sessionId}:${original.authVersion}`;
  const seen = [];
  globalThis.document = { cookie: 'wg_csrf=current-cookie' };
  bindSessionRequests(original);
  globalThis.fetch = async (url, options) => {
    if (url === '/api/v1/auth/refresh') {
      // A different tab/session may have refreshed while the old command was in flight.
      bindSessionRequests(replacement);
      return new Response(JSON.stringify(replacement), { status: 200 });
    }
    seen.push(options);
    return new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED' } }), { status: 401 });
  };
  try {
    const result = await request('/admin/billing/obligations', {
      method: 'POST',
      body: { prepared: 'original session' },
      idempotencyKey: 'session_command_1234567890',
      read: (value) => value,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'UNAUTHENTICATED');
    assert.equal(seen.length, 2);
    for (const attempt of seen) {
      assert.equal(attempt.headers['x-wg-session-binding'], expected);
      assert.equal(attempt.headers['idempotency-key'], 'session_command_1234567890');
    }
  } finally {
    bindSessionRequests(null);
    globalThis.fetch = originalFetch;
    globalThis.document = originalDocument;
  }
});

test('access: each role sees only its screens; customers, technicians and guests see none', () => {
  const operations = capabilities(session(['operations.dispatch']));
  assert.deepEqual(operations, {
    bookings: true,
    resources: true,
    reviewDecisions: false,
    assignmentActions: true,
    payments: false,
    reconcile: false,
    reviewModeration: false,
    services: false,
    coverage: true,
    support: true,
    custody: false,
    subscriptions: false,
  });
  assert.equal(defaultScreen(operations), 'dashboard');
  assert.equal(canOpen('payments', operations), false);

  const reviewer = capabilities(session(['verification.review']));
  assert.deepEqual(reviewer, {
    bookings: false,
    resources: true,
    reviewDecisions: true,
    assignmentActions: false,
    payments: false,
    reconcile: false,
    reviewModeration: false,
    services: false,
    coverage: false,
    support: false,
    custody: false,
    subscriptions: false,
  });
  assert.equal(defaultScreen(reviewer), 'technicians');
  assert.equal(canOpen('bookings', reviewer), false);

  for (const permissions of [
    ['profile.read:self', 'bookings.read:self'],
    ['work.read:assigned', 'work.execute:assigned'],
    [],
  ]) {
    const caps = capabilities(session(permissions));
    assert.equal(isStaff(caps), false);
    assert.equal(defaultScreen(caps), null);
  }
  // A guest principal never gains staff capabilities, whatever it claims.
  assert.equal(isStaff(capabilities(session(['operations.dispatch'], 'guest'))), false);
});

test('bookings: periods use Reporting UTC calendar windows within the 31-day bound', () => {
  const now = new Date('2026-10-07T15:00:00.000Z');
  const day = periodWindow('today', now);
  assert.equal(new Date(day.from).getTime(), Date.UTC(2026, 9, 7));
  assert.equal(new Date(day.to).getTime(), Date.UTC(2026, 9, 8));
  const week = periodWindow('week', now);
  assert.equal(new Date(week.from).getUTCDay(), 6, 'weeks start on Saturday');
  assert.equal(new Date(week.from).getTime(), Date.UTC(2026, 9, 3));
  const month = periodWindow('month', now);
  assert.equal(new Date(month.from).getTime(), Date.UTC(2026, 9, 1));
  assert.equal(new Date(month.to).getTime(), Date.UTC(2026, 10, 1));
  for (const w of [day, week, month]) {
    assert.match(w.from, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(Date.parse(w.to) - Date.parse(w.from) <= 31 * 86_400_000);
  }
});

test('bookings: DST and viewer timezone cannot change Reporting periods or exceed its bound', () => {
  const source = new URL('../src/domain/bookings.ts', import.meta.url).href;
  const script = `import { periodWindow } from ${JSON.stringify(source)};
    console.log(JSON.stringify({
      october: periodWindow('month', new Date('2026-10-07T15:00:00Z')),
      midnight: periodWindow('today', new Date('2026-10-31T23:30:00-02:00')),
      year: periodWindow('week', new Date('2026-01-01T00:30:00Z'))
    }));`;
  for (const TZ of ['Europe/Stockholm', 'Asia/Damascus', 'America/New_York']) {
    const result = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, TZ },
        encoding: 'utf8',
        timeout: 10_000,
      }),
    );
    assert.deepEqual(
      result,
      {
        october: { from: '2026-10-01T00:00:00Z', to: '2026-11-01T00:00:00Z' },
        midnight: { from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' },
        year: { from: '2025-12-27T00:00:00Z', to: '2026-01-03T00:00:00Z' },
      },
      TZ,
    );
  }
});

test('bookings: a future slot belongs only to its own UTC day across midnight, month and year boundaries', () => {
  for (const [createdAt, expectedDay] of [
    ['2026-12-11T21:43:00Z', '2026-12-12'],
    ['2026-11-30T23:59:59Z', '2026-12-01'],
    ['2026-12-31T23:59:59Z', '2027-01-01'],
    ['2028-02-28T23:59:59Z', '2028-02-29'],
  ]) {
    const created = new Date(createdAt);
    const startsAt = new Date(created.getTime() + 3 * 3_600_000);
    const prior = periodWindow('today', created);
    const selected = periodWindow('today', startsAt);
    assert.equal(selected.from, `${expectedDay}T00:00:00Z`, createdAt);
    assert.ok(startsAt.getTime() >= Date.parse(prior.to), createdAt);
    assert.ok(startsAt.getTime() >= Date.parse(selected.from), createdAt);
    assert.ok(startsAt.getTime() < Date.parse(selected.to), createdAt);
    assert.equal(Date.parse(selected.to) - Date.parse(selected.from), 86_400_000, createdAt);
    // A midnight boundary starts the following window; it is not included in
    // the previous day's half-open interval.
    assert.equal(periodWindow('today', new Date(selected.to)).from, selected.to, createdAt);
  }
});

test('bookings: search accepts only a full reference; statuses map to the reference palette', () => {
  const id = crypto.randomUUID();
  assert.equal(bookingReference(`  ${id.toUpperCase()} `), id);
  for (const bad of ['', 'WG-1001', id.slice(0, 8), `${id}x`])
    assert.equal(bookingReference(bad), null);
  assert.equal(shortRef(id), `#${id.slice(0, 8).toUpperCase()}`);
  assert.equal(isDerivedStatus('SCHEDULED'), true);
  assert.equal(isDerivedStatus('COMPLETED'), false);
  assert.deepEqual(
    new Set(Object.values(STATUS_TONE)),
    new Set(['s-green', 's-amber', 's-blue', 's-red']),
  );
});

test('review: approval needs a real future day within two years; rejection a closed reason', () => {
  const now = new Date(2026, 9, 7, 12, 0, 0);
  const approved = approval('2027-03-01', now);
  assert.equal(isProblem(approved), false);
  assert.equal(approved.decision, 'APPROVE');
  assert.equal(new Date(approved.validUntil).getTime(), new Date(2027, 2, 1, 23, 59, 59).getTime());
  assert.equal(approval('', now), 'VALID_UNTIL_REQUIRED');
  assert.equal(approval('2027-02-30', now), 'VALID_UNTIL_REQUIRED');
  assert.equal(approval('2026-10-06', now), 'VALID_UNTIL_NOT_FUTURE');
  const tooFar = new Date(now.getTime() + (MAX_VALIDITY_DAYS + 2) * 86_400_000);
  assert.equal(approval(tooFar.toISOString().slice(0, 10), now), 'VALID_UNTIL_TOO_FAR');
  assert.deepEqual(rejection('EVIDENCE_INCOMPLETE'), {
    decision: 'REJECT',
    reason: 'EVIDENCE_INCOMPLETE',
  });
  assert.equal(rejection('BECAUSE'), 'REASON_REQUIRED');
  assert.equal(rejection(''), 'REASON_REQUIRED');
});

test('http: CSRF cookie, idempotency key and strict readers', () => {
  assert.equal(csrfToken('a=1; wg_csrf=abc.def; b=2'), 'abc.def');
  assert.equal(csrfToken('__Host-wg_csrf=xyz'), 'xyz');
  assert.equal(csrfToken('other=1'), '');
  const keys = new Set(Array.from({ length: 50 }, idempotencyKey));
  assert.equal(keys.size, 50);
  for (const key of keys) assert.match(key, /^[A-Za-z0-9_-]{16,128}$/);
  assert.throws(() => object([], '$'));
  assert.throws(() => text(1, 'x'));
  assert.throws(() => text('a', 'x', /^b$/));
  assert.throws(() => integer(-1, 'n'));
  assert.throws(() => integer(1.5, 'n'));
  assert.throws(() => oneOf('X', ['A', 'B'], 's'));
  assert.throws(() => list(new Array(501).fill(1), 'l', (v) => v));
});
test('moderation and notification screens keep their distinct owner permissions', () => {
  const moderator = capabilities(session(['reviews.moderate']));
  assert.equal(isStaff(moderator), true);
  assert.equal(defaultScreen(moderator), 'reviews');
  assert.equal(canOpen('reviews', moderator), true);
  assert.equal(canOpen('notifications', moderator), false);
  assert.equal(canOpen('reviews', capabilities(session(['verification.review']))), false);
  assert.equal(canOpen('notifications', capabilities(session(['operations.dispatch']))), true);
  assert.equal(canOpen('reviews', capabilities(session(['reviews.moderate'], 'guest'))), false);
});

/** Runs `request` against a scripted fetch and returns the typed outcome. */
async function withFetch(script, run) {
  const original = globalThis.fetch;
  globalThis.fetch = script;
  // Writes echo the CSRF cookie; outside a browser there is none.
  globalThis.document ??= { cookie: 'wg_csrf=token-from-cookie' };
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

const read = (body) => object(body, '$');
const reply = (status, body) => () =>
  Promise.resolve(new Response(body === undefined ? '' : JSON.stringify(body), { status }));

test('admin refresh shares one request and preserves a rejected write key/body', async () => {
  let refreshed = false;
  let refreshes = 0;
  const writes = [];
  const key = idempotencyKey();
  await withFetch(
    async (url, options) => {
      if (url === '/api/v1/auth/refresh') {
        refreshes++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        refreshed = true;
        return reply(200, {})();
      }
      if (options.method === 'POST') writes.push(options);
      return reply(refreshed ? 200 : 401, {})();
    },
    async () => {
      const results = await Promise.all([
        request('/auth/session', { read }),
        request('/admin/customer-reviews/example/decision', {
          method: 'POST',
          body: { expectedRevision: 2 },
          idempotencyKey: key,
          read,
        }),
      ]);
      assert.ok(results.every((result) => result.ok));
    },
  );
  assert.equal(refreshes, 1);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body, writes[1].body);
  assert.equal(writes[0].headers['idempotency-key'], key);
  assert.equal(writes[1].headers['idempotency-key'], key);
});

test('http: statuses map to typed failures; a failed write is UNKNOWN, never success', async () => {
  for (const [status, failure] of [
    [401, 'UNAUTHENTICATED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [409, 'CONFLICT'],
    [422, 'INVALID'],
    [412, 'CONFLICT'],
    [429, 'RATE_LIMITED'],
    [503, 'UNAVAILABLE'],
  ]) {
    const result = await withFetch(reply(status, { error: { code: 'SOME_CODE' } }), () =>
      request('/x', { read }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.failure, failure, String(status));
  }
  const ok = await withFetch(reply(200, { a: 1 }), () => request('/x', { read }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { a: 1 });
  assert.match(ok.correlationId, /^[0-9a-f-]{36}$/);
  const malformed = await withFetch(reply(200, [1]), () => request('/x', { read }));
  assert.equal(malformed.failure, 'MALFORMED');

  const network = () => Promise.reject(new TypeError('network down'));
  assert.equal((await withFetch(network, () => request('/x', { read }))).failure, 'UNAVAILABLE');
  const write = { method: 'POST', body: {}, read };
  assert.equal((await withFetch(network, () => request('/x', write))).failure, 'UNKNOWN_OUTCOME');
  assert.equal(
    (await withFetch(reply(502, {}), () => request('/x', write))).failure,
    'UNKNOWN_OUTCOME',
  );
  assert.equal(
    (await withFetch(reply(200, 'oops'), () => request('/x', write))).failure,
    'UNKNOWN_OUTCOME',
  );

  let seen;
  await withFetch(
    (url, init) => {
      seen = { url, init };
      return reply(200, {})();
    },
    () => request('/admin/operations/bookings', { query: { from: 'a b', to: undefined }, read }),
  );
  assert.equal(seen.url, '/api/v1/admin/operations/bookings?from=a+b');
  assert.equal(seen.init.credentials, 'same-origin');
  assert.equal(seen.init.redirect, 'error');
  assert.match(seen.init.headers['x-correlation-id'], /^[0-9a-f-]{36}$/);
});

test('domain screen access follows owner read grants and denies guest escalation', () => {
  for (const [permission, screen] of [
    ['catalog.publish', 'services'],
    ['pricing.prices.publish', 'services'],
    ['operations.dispatch', 'coverage'],
    ['support.cases.read', 'disputes'],
    ['billing.read', 'wallets'],
    ['subscription.manage', 'subscriptions'],
  ]) {
    const caps = capabilities(session([permission]));
    assert.equal(isStaff(caps), true, permission);
    assert.equal(canOpen(screen, caps), true, permission);
    assert.equal(canOpen(screen, capabilities(session([permission], 'guest'))), false, permission);
  }
  assert.equal(defaultScreen(capabilities(session(['support.cases.read']))), 'disputes');
  assert.equal(defaultScreen(capabilities(session(['subscription.manage']))), 'subscriptions');
  assert.equal(canOpen('wallets', capabilities(session(['operations.dispatch']))), false);
  assert.equal(canOpen('services', capabilities(session(['subscription.manage']))), false);
});

test('admin session replacement refuses old reads and cannot replay an old write after refresh', async () => {
  const { sessionRequests } = await import('../src/api/http.ts');
  sessionRequests.invalidate();
  let finishRead;
  await withFetch(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    async () => {
      const pending = request('/admin/operations/bookings', { read });
      sessionRequests.invalidate();
      finishRead(new Response(JSON.stringify({ privateValue: 'former-account' })));
      const result = await pending;
      assert.equal(result.ok, false);
      assert.equal(result.code, 'SESSION_CHANGED');
    },
  );
  const calls = [];
  let finishRefresh;
  await withFetch(
    async (url) => {
      calls.push(url);
      if (url.endsWith('/refresh'))
        return new Promise((resolve) => {
          finishRefresh = resolve;
        });
      return new Response('{}', { status: 401 });
    },
    async () => {
      const pending = request('/admin/reviews/decision', {
        method: 'POST',
        body: { decision: 'APPROVE' },
        read,
      });
      while (!finishRefresh) await new Promise((resolve) => setImmediate(resolve));
      sessionRequests.invalidate();
      finishRefresh(new Response('{}'));
      assert.equal((await pending).code, 'SESSION_CHANGED');
    },
  );
  assert.deepEqual(calls, ['/api/v1/admin/reviews/decision', '/api/v1/auth/refresh']);
});
