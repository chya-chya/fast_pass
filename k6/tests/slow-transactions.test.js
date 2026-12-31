import assert from 'node:assert/strict';
import test from 'node:test';

import { summarizeSlowTransactions } from '../tools/metrics-source.mjs';

test('merges worker slow transactions inside the run window', () => {
  const start = Date.parse('2026-12-31T00:00:00Z');
  const end = Date.parse('2026-12-31T00:10:00Z');
  const record = (at, totalMs, steps) => ({
    at,
    totalMs,
    steps,
    outcome: 'committed',
    pid: 1,
  });
  const result = summarizeSlowTransactions(
    [
      {
        thresholdMs: 100,
        dropped: 2,
        records: [
          record('2026-12-30T23:59:59.000Z', 900, { begin: 900 }),
          record('2026-12-31T00:01:10.000Z', 150, { begin: 5, seat_update: 140 }),
        ],
      },
      null,
      {
        thresholdMs: 100,
        dropped: 0,
        records: [
          record('2026-12-31T00:01:50.000Z', 400, { begin: 390, commit: 10 }),
        ],
      },
    ],
    start,
    end,
    1,
  );
  assert.equal(result.workersReporting, 2);
  assert.equal(result.droppedBeforeCollection, 2);
  assert.equal(result.count, 2);
  assert.deepEqual(result.stepTotalsMs, {
    begin: 395,
    seat_update: 140,
    commit: 10,
  });
  assert.deepEqual(result.perMinute, [{ minute: '2026-12-31T00:01', count: 2 }]);
  assert.equal(result.slowest.length, 1);
  assert.equal(result.slowest[0].totalMs, 400);
  assert.equal(result.totalMs.max, 400);
});

test('returns null when no worker exposes slow transactions', () => {
  assert.equal(summarizeSlowTransactions([null, null], 0, 1), null);
});
