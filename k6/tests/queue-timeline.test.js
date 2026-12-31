import assert from 'node:assert/strict';
import test from 'node:test';

import { recordQueueTimeline } from '../tools/queue-timeline.mjs';

test('queue timeline keeps one point per 30 seconds', () => {
  const state = { queueTimeline: [] };
  const start = Date.parse('2026-12-30T00:00:00Z');
  recordQueueTimeline(state, start, 5, 100, 12.4);
  recordQueueTimeline(state, start + 2_000, 9, 140, 10);
  recordQueueTimeline(state, start + 30_000, 40, 400, 20.6);
  assert.deepEqual(state.queueTimeline, [
    {
      at: '2026-12-30T00:00:00.000Z',
      queueDepth: 5,
      processedTotal: 100,
      eventLoopLagMs: 12,
    },
    {
      at: '2026-12-30T00:00:30.000Z',
      queueDepth: 40,
      processedTotal: 400,
      eventLoopLagMs: 21,
    },
  ]);
});
