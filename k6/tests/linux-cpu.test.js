import assert from 'node:assert/strict';
import test from 'node:test';

import {
  calculateLinuxCpuPercent,
  calculateProcessCpuPercent,
  parseLinuxCpuCounters,
  parseLinuxProcessCpuTicks,
} from '../lib/linux-cpu.js';

test('calculates aggregate Linux host CPU instead of watchdog process CPU', () => {
  const first = parseLinuxCpuCounters('cpu  100 20 30 850 0 0 0 0 0 0\n');
  const second = parseLinuxCpuCounters('cpu  150 20 50 880 0 0 0 0 0 0\n');
  assert.equal(calculateLinuxCpuPercent(first, second), 70);
});

test('rejects missing or non-increasing aggregate CPU counters', () => {
  assert.throws(() => parseLinuxCpuCounters('cpu0 1 2 3 4 5\n'));
  assert.throws(() =>
    calculateLinuxCpuPercent(
      { total: 100, idle: 50 },
      { total: 100, idle: 50 },
    ),
  );
});

const processStat = (utime, stime) =>
  `4242 (k6 run (x)) S 1 4242 4242 0 -1 4194560 100 0 0 0 ${utime} ${stime} 7 8 20 0 12 0 99 0 0\n`;

test('reads utime and stime even when the command name has spaces', () => {
  assert.equal(parseLinuxProcessCpuTicks(processStat(30, 12)), 42);
  assert.throws(() => parseLinuxProcessCpuTicks('4242 k6 S 1'));
});

test('measures only the k6 process share of host capacity', () => {
  const first = {
    host: parseLinuxCpuCounters('cpu  100 0 0 900 0 0 0 0 0 0\n'),
    processTicks: parseLinuxProcessCpuTicks(processStat(10, 0)),
  };
  // The host was 70% busy (mostly the watchdog), but k6 used 6 of 100 ticks.
  const second = {
    host: parseLinuxCpuCounters('cpu  170 0 0 930 0 0 0 0 0 0\n'),
    processTicks: parseLinuxProcessCpuTicks(processStat(14, 2)),
  };
  assert.equal(calculateProcessCpuPercent(first, second), 6);
  assert.equal(calculateLinuxCpuPercent(first.host, second.host), 70);
  assert.throws(() => calculateProcessCpuPercent(second, first));
});
