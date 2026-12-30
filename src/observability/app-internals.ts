import { performance } from 'node:perf_hooks';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { Histogram, register } from 'prom-client';

// Diagnostics for where time goes inside one app process: Redis round trips
// as the client sees them (including queueing behind other commands on the
// shared connection), waits for a pooled DB connection, and how busy the
// event loop is. Server-side metrics alone could not explain why every worker
// stage slowed down when messages were processed concurrently.

const REDIS_COMMAND_HISTOGRAM = 'app_redis_command_seconds';
const DB_POOL_ACQUIRE_HISTOGRAM = 'app_db_pool_acquire_seconds';
const EVENT_LOOP_UTILIZATION_HISTOGRAM = 'app_event_loop_utilization';

const LATENCY_BUCKETS = [
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
];
const UTILIZATION_BUCKETS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

// Commands the app issues; anything else is grouped to keep label values bounded.
const KNOWN_REDIS_COMMANDS = new Set([
  'eval',
  'evalsha',
  'get',
  'set',
  'del',
  'exists',
  'incr',
  'expire',
  'setbit',
  'getbit',
  'xadd',
  'xack',
  'xdel',
  'xclaim',
  'xautoclaim',
  'xreadgroup',
  'xpending',
  'xinfo',
  'xlen',
  'xrange',
  'xgroup',
  'ping',
  'command',
  'multi',
  'exec',
]);

function existingHistogram(name: string): Histogram<string> | undefined {
  return register.getSingleMetric(name) as Histogram<string> | undefined;
}

function histogram(
  name: string,
  help: string,
  buckets: number[],
  labelNames: string[] = [],
): Histogram<string> {
  return (
    existingHistogram(name) ??
    new Histogram({ name, help, buckets, labelNames })
  );
}

export function appInternalsEnabled(
  value = process.env.APP_INTERNAL_METRICS_ENABLED,
): boolean {
  return value === 'true';
}

export function redisCommandLabel(name: unknown): string {
  const command = typeof name === 'string' ? name.toLowerCase() : '';
  return KNOWN_REDIS_COMMANDS.has(command) ? command : 'other';
}

type SendCommand = Redis['sendCommand'];
type RedisCommand = Parameters<SendCommand>[0];

const instrumentedRedis = new WeakSet<object>();

export function instrumentRedis(client: Redis): Redis {
  if (instrumentedRedis.has(client)) return client;
  instrumentedRedis.add(client);
  const metric = histogram(
    REDIS_COMMAND_HISTOGRAM,
    'Redis command round trip seen by the app, by command',
    LATENCY_BUCKETS,
    ['command'],
  );
  const original = client.sendCommand.bind(client) as SendCommand;
  client.sendCommand = ((command: RedisCommand, stream?: unknown) => {
    const startedAt = performance.now();
    const label = redisCommandLabel(command?.name);
    const observe = () =>
      metric.observe(
        { command: label },
        (performance.now() - startedAt) / 1000,
      );
    const result = (original as (c: RedisCommand, s?: unknown) => unknown)(
      command,
      stream,
    );
    const promise = command?.promise as Promise<unknown> | undefined;
    if (promise instanceof Promise) {
      promise.then(observe, observe);
    }
    return result;
  }) as SendCommand;
  return client;
}

const instrumentedPools = new WeakSet<object>();

export function instrumentPool(pool: Pool): Pool {
  if (instrumentedPools.has(pool)) return pool;
  instrumentedPools.add(pool);
  const metric = histogram(
    DB_POOL_ACQUIRE_HISTOGRAM,
    'Time waiting for a pooled database connection',
    LATENCY_BUCKETS,
  );
  const original = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (
    ...args: unknown[]
  ) => {
    const startedAt = performance.now();
    const observe = () =>
      metric.observe((performance.now() - startedAt) / 1000);
    const callback = args[0];
    if (typeof callback === 'function') {
      return original((error: unknown, ...rest: unknown[]) => {
        observe();
        (callback as (...values: unknown[]) => void)(error, ...rest);
      });
    }
    const result = original() as Promise<unknown>;
    result.then(observe, observe);
    return result;
  };
  return pool;
}

let eventLoopTimer: NodeJS.Timeout | undefined;

export function startEventLoopUtilizationSampler(intervalMs = 1000): void {
  if (eventLoopTimer) return;
  const metric = histogram(
    EVENT_LOOP_UTILIZATION_HISTOGRAM,
    'Share of each sampling interval the event loop spent busy',
    UTILIZATION_BUCKETS,
  );
  let previous = performance.eventLoopUtilization();
  eventLoopTimer = setInterval(() => {
    const current = performance.eventLoopUtilization();
    metric.observe(
      performance.eventLoopUtilization(current, previous).utilization,
    );
    previous = current;
  }, intervalMs);
  eventLoopTimer.unref();
}

export function stopEventLoopUtilizationSampler(): void {
  if (eventLoopTimer) clearInterval(eventLoopTimer);
  eventLoopTimer = undefined;
}
