import assert from 'node:assert/strict';
import test from 'node:test';

import { createSettleTracker } from '../lib/db-settle.js';

test('settles only after consecutive polls without autovacuum', () => {
  const quietEnough = createSettleTracker(3);
  assert.equal(quietEnough(0), false);
  assert.equal(quietEnough(0), false);
  assert.equal(quietEnough(1), false);
  assert.equal(quietEnough(0), false);
  assert.equal(quietEnough(0), false);
  assert.equal(quietEnough(0), true);
});
