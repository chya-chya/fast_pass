import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parsePrometheusSnapshot,
  summarizeAppInternals,
  summarizeExpirationRuns,
  summarizePrometheusWindow,
} from '../lib/prometheus.js';

const labels =
  'host="host-1",app_instance="0",pm_id="0",pid="10",worker_generation="0"';

function snapshot(requests, accepted, histogramCount, histogramSum) {
  return parsePrometheusSnapshot(
    [
      `reservation_request_total{${labels}} ${requests}`,
      `reservation_request_outcome_total{outcome="accepted",${labels}} ${accepted}`,
      `reservation_queue_total{status="success",${labels}} ${accepted}`,
      `reservation_processed_total{status="success",${labels}} ${accepted}`,
      `reservation_lua_result_total{result="OK",${labels}} ${accepted}`,
      `reservation_persistence_latency_seconds_bucket{le="0.1",${labels}} 0`,
      `reservation_persistence_latency_seconds_bucket{le="1",${labels}} ${histogramCount}`,
      `reservation_persistence_latency_seconds_bucket{le="+Inf",${labels}} ${histogramCount}`,
      `reservation_persistence_latency_seconds_sum{${labels}} ${histogramSum}`,
      `reservation_persistence_latency_seconds_count{${labels}} ${histogramCount}`,
      `reservation_queue_depth_messages{${labels}} 0`,
      `reservation_queue_processing_messages{${labels}} 0`,
      `reservation_queue_retry_messages{${labels}} 0`,
      `reservation_queue_dlq_messages{${labels}} 0`,
      `reservation_queue_oldest_message_age_seconds{${labels}} 0`,
      `reservation_queue_metrics_collection_up{${labels}} 1`,
      `reservation_queue_retry_scan_complete{${labels}} 1`,
      `process_resident_memory_bytes{${labels}} 100`,
      `nodejs_heap_size_used_bytes{${labels}} 50`,
      `process_start_time_seconds{${labels}} 1`,
      `nodejs_eventloop_lag_seconds{${labels}} 0.01`,
    ].join('\n'),
  );
}

test('summarizes counter deltas, gauges, and histogram bounds', () => {
  const result = summarizePrometheusWindow(
    snapshot(10, 8, 8, 4),
    snapshot(13, 11, 11, 5.5),
  );

  assert.equal(result.counters.requests, 3);
  assert.equal(result.counters.outcomes.accepted, 3);
  assert.equal(result.counters.enqueue.success, 3);
  assert.equal(result.histograms.persistenceLatencySeconds.count, 3);
  assert.equal(result.histograms.persistenceLatencySeconds.sum, 1.5);
  assert.equal(result.histograms.persistenceLatencySeconds.p95UpperBound, 1);
  assert.equal(result.queue.collectionUp, 1);
  assert.equal(result.process.rssBytesSum, 100);
  assert.equal(result.counterResetDetected, false);
});

test('detects counter resets instead of reporting a negative delta', () => {
  const result = summarizePrometheusWindow(
    snapshot(10, 8, 8, 4),
    snapshot(1, 1, 1, 0.5),
  );
  assert.equal(result.counters.requests, null);
  assert.equal(result.counterResetDetected, true);
});

test('preserves the PM2 inventory metrics required by the remote watchdog', () => {
  const result = parsePrometheusSnapshot(
    [
      'pm2_scrape_up 1',
      'pm2_up{name="fast_pass",instance="app-01",pm_id="0",pid="101"} 1',
      'pm2_restarts{name="fast_pass",instance="app-01",pm_id="0",pid="101"} 2',
      'unapproved_metric 999',
    ].join('\n'),
  );

  assert.deepEqual(
    result.series.map((series) => series.name),
    ['pm2_scrape_up', 'pm2_up', 'pm2_restarts'],
  );
});

test('splits worker stage time by stage without requiring the metric', () => {
  const stage = (name, fast, slow) => [
    `reservation_worker_stage_seconds_bucket{stage="${name}",le="0.01",${labels}} ${fast}`,
    `reservation_worker_stage_seconds_bucket{stage="${name}",le="1",${labels}} ${fast + slow}`,
    `reservation_worker_stage_seconds_bucket{stage="${name}",le="+Inf",${labels}} ${fast + slow}`,
    `reservation_worker_stage_seconds_sum{stage="${name}",${labels}} ${fast * 0.005 + slow * 0.5}`,
    `reservation_worker_stage_seconds_count{stage="${name}",${labels}} ${fast + slow}`,
  ];
  const start = parsePrometheusSnapshot(
    [...stage('claim', 0, 0), ...stage('db_transaction', 0, 0)].join('\n'),
  );
  const end = parsePrometheusSnapshot(
    [...stage('claim', 10, 0), ...stage('db_transaction', 2, 8)].join('\n'),
  );
  const result = summarizePrometheusWindow(start, end);
  assert.equal(result.workerStageSeconds.claim.count, 10);
  assert.equal(result.workerStageSeconds.claim.p95UpperBound, 0.01);
  assert.equal(result.workerStageSeconds.db_transaction.count, 10);
  assert.equal(result.workerStageSeconds.db_transaction.p95UpperBound, 1);
  assert.equal(result.workerStageSeconds.finalize.count, null);
  assert.equal(
    result.missingMetrics.includes('reservation_worker_stage_seconds'),
    false,
  );
});

test('summarizes expiration runs between two worker snapshots', () => {
  const runs = (count, seconds, rows) =>
    parsePrometheusSnapshot(
      [
        `reservation_expiration_run_seconds_bucket{le="1",${labels}} ${count}`,
        `reservation_expiration_run_seconds_bucket{le="+Inf",${labels}} ${count}`,
        `reservation_expiration_run_seconds_sum{${labels}} ${seconds}`,
        `reservation_expiration_run_seconds_count{${labels}} ${count}`,
        `reservation_expiration_run_rows_bucket{le="1000",${labels}} ${count}`,
        `reservation_expiration_run_rows_bucket{le="+Inf",${labels}} ${count}`,
        `reservation_expiration_run_rows_sum{${labels}} ${rows}`,
        `reservation_expiration_run_rows_count{${labels}} ${count}`,
      ].join('\n'),
    );
  const result = summarizeExpirationRuns(runs(2, 0.4, 100), runs(5, 1.9, 3100));
  assert.equal(result.runSeconds.count, 3);
  assert.equal(result.runRows.count, 3);
  assert.equal(result.runRows.sum, 3000);
});

test('summarizes app-internal Redis, pool, and event loop histograms', () => {
  const internals = (getCount, evalCount, poolCount, loopCount) =>
    parsePrometheusSnapshot(
      [
        `app_redis_command_seconds_bucket{command="get",le="0.001",${labels}} ${getCount}`,
        `app_redis_command_seconds_bucket{command="get",le="+Inf",${labels}} ${getCount}`,
        `app_redis_command_seconds_sum{command="get",${labels}} ${getCount * 0.001}`,
        `app_redis_command_seconds_count{command="get",${labels}} ${getCount}`,
        `app_redis_command_seconds_bucket{command="eval",le="0.05",${labels}} ${evalCount}`,
        `app_redis_command_seconds_bucket{command="eval",le="+Inf",${labels}} ${evalCount}`,
        `app_redis_command_seconds_sum{command="eval",${labels}} ${evalCount * 0.04}`,
        `app_redis_command_seconds_count{command="eval",${labels}} ${evalCount}`,
        `app_db_pool_acquire_seconds_bucket{le="0.01",${labels}} ${poolCount}`,
        `app_db_pool_acquire_seconds_bucket{le="+Inf",${labels}} ${poolCount}`,
        `app_db_pool_acquire_seconds_sum{${labels}} ${poolCount * 0.002}`,
        `app_db_pool_acquire_seconds_count{${labels}} ${poolCount}`,
        `app_event_loop_utilization_bucket{le="0.5",${labels}} ${loopCount}`,
        `app_event_loop_utilization_bucket{le="+Inf",${labels}} ${loopCount}`,
        `app_event_loop_utilization_sum{${labels}} ${loopCount * 0.4}`,
        `app_event_loop_utilization_count{${labels}} ${loopCount}`,
      ].join('\n'),
    );
  const result = summarizeAppInternals(
    internals(10, 5, 4, 2),
    internals(30, 5, 10, 8),
  );
  assert.deepEqual(Object.keys(result.redisCommandSeconds), ['get']);
  assert.equal(result.redisCommandSeconds.get.count, 20);
  assert.equal(result.redisCommandSeconds.get.p95UpperBound, 0.001);
  assert.equal(result.dbPoolAcquireSeconds.count, 6);
  assert.equal(result.eventLoopUtilization.count, 6);
  assert.equal(result.eventLoopUtilization.p50UpperBound, 0.5);
});

test('app-internal summary is null when the app does not export it', () => {
  const empty = parsePrometheusSnapshot('');
  assert.equal(summarizeAppInternals(empty, empty), null);
});
