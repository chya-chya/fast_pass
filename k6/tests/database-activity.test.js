import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accumulateDatabaseActivity,
  emptyDatabaseActivityTotals,
  summarizeDatabaseActivity,
} from '../lib/database-activity.js';

test('separates autovacuum from client session waits', () => {
  const activity = summarizeDatabaseActivity([
    {
      backend_type: 'client backend',
      wait_event_type: 'Lock',
      wait_event: 'transactionid',
      sessions: 3,
    },
    {
      backend_type: 'client backend',
      wait_event_type: 'CPU',
      wait_event: 'running',
      sessions: 2,
    },
    {
      backend_type: 'autovacuum worker',
      wait_event_type: 'IO',
      wait_event: 'DataFileRead',
      sessions: 1,
    },
  ]);
  assert.deepEqual(activity, {
    activeSessions: 5,
    autovacuumWorkers: 1,
    waits: { 'Lock:transactionid': 3, 'CPU:running': 2 },
  });
});

test('accumulates wait counts and autovacuum presence across samples', () => {
  const totals = emptyDatabaseActivityTotals();
  accumulateDatabaseActivity(totals, {
    activeSessions: 4,
    autovacuumWorkers: 2,
    waits: { 'IO:DataFileRead': 4 },
  });
  accumulateDatabaseActivity(totals, {
    activeSessions: 1,
    autovacuumWorkers: 0,
    waits: { 'IO:DataFileRead': 1 },
  });
  assert.equal(totals.samples, 2);
  assert.equal(totals.maxActiveSessions, 4);
  assert.equal(totals.maxAutovacuumWorkers, 2);
  assert.equal(totals.samplesWithAutovacuum, 1);
  assert.deepEqual(totals.sessionWaitCounts, { 'IO:DataFileRead': 5 });
});
