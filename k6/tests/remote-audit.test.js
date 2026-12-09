import assert from 'node:assert/strict';
import test from 'node:test';

import { expectedAttemptCount } from '../tools/remote-audit.mjs';

const counter = (count) => ({ values: { count } });

test('smoke and consistency attempts are the sum of classified outcomes', () => {
  const summary = {
    metrics: {
      accepted: counter(1),
      expected_conflict: counter(3),
      unexpected_error: counter(1),
      timeout: counter(0),
    },
  };
  assert.equal(expectedAttemptCount('smoke', summary), 5);
  assert.equal(expectedAttemptCount('consistency-inventory', summary), 5);
  assert.equal(
    expectedAttemptCount('smoke', { metrics: { accepted: counter(1) } }),
    1,
  );
});

test('load scenarios keep their dedicated started-request counters', () => {
  const summary = {
    metrics: { reservation_requests: counter(40), accepted: counter(9) },
    rpsLoad: { startedReservationRequests: 70 },
    longRunLoad: { startedReservationRequests: 90 },
  };
  assert.equal(expectedAttemptCount('capacity-vu', summary), 40);
  assert.equal(expectedAttemptCount('capacity-rps', summary), 70);
  assert.equal(expectedAttemptCount('spike', summary), 90);
  assert.equal(expectedAttemptCount('soak', summary), 90);
});
