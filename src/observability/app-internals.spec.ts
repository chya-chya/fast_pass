import Redis from 'ioredis';
import { Pool } from 'pg';
import { register } from 'prom-client';
import {
  instrumentPool,
  instrumentRedis,
  redisCommandLabel,
  startEventLoopUtilizationSampler,
  stopEventLoopUtilizationSampler,
} from './app-internals';

async function histogramCount(
  name: string,
  labels: Record<string, string> = {},
) {
  const metric = register.getSingleMetric(name);
  if (!metric) return 0;
  const data = await metric.get();
  const values = data.values as Array<
    (typeof data.values)[number] & { metricName?: string }
  >;
  return values
    .filter(
      (value) =>
        value.metricName === `${name}_count` &&
        Object.entries(labels).every(([key, v]) => value.labels[key] === v),
    )
    .reduce((sum, value) => sum + value.value, 0);
}

describe('app internals', () => {
  afterAll(() => stopEventLoopUtilizationSampler());

  it('groups unknown Redis commands', () => {
    expect(redisCommandLabel('GET')).toBe('get');
    expect(redisCommandLabel('xautoclaim')).toBe('xautoclaim');
    expect(redisCommandLabel('flushall')).toBe('other');
    expect(redisCommandLabel(undefined)).toBe('other');
  });

  it('times Redis commands without changing their results', async () => {
    const fake = {
      sendCommand: jest.fn((command: { promise: Promise<unknown> }) => {
        return command.promise;
      }),
    };
    instrumentRedis(fake as unknown as Redis);
    const before = await histogramCount('app_redis_command_seconds', {
      command: 'get',
    });
    const result = await (
      fake.sendCommand as unknown as (c: unknown) => Promise<unknown>
    )({ name: 'get', promise: Promise.resolve('value') });
    await Promise.resolve();
    expect(result).toBe('value');
    expect(
      await histogramCount('app_redis_command_seconds', { command: 'get' }),
    ).toBe(before + 1);
  });

  it('times pool acquisition for promise and callback callers', async () => {
    const client = { release: jest.fn() };
    const fakePool = {
      connect: jest.fn((callback?: (e: unknown, c: unknown) => void) => {
        if (callback) {
          callback(null, client);
          return undefined;
        }
        return Promise.resolve(client);
      }),
    };
    instrumentPool(fakePool as unknown as Pool);
    const before = await histogramCount('app_db_pool_acquire_seconds');
    await expect(
      (fakePool.connect as unknown as () => Promise<unknown>)(),
    ).resolves.toBe(client);
    await new Promise<void>((resolve) =>
      (fakePool.connect as unknown as (cb: () => void) => void)(() =>
        resolve(),
      ),
    );
    expect(await histogramCount('app_db_pool_acquire_seconds')).toBe(
      before + 2,
    );
  });

  it('samples event loop utilization', async () => {
    startEventLoopUtilizationSampler(10);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await histogramCount('app_event_loop_utilization')).toBeGreaterThan(
      0,
    );
  });

  const liveRedis = process.env.APP_INTERNALS_LIVE_REDIS_PORT;
  (liveRedis ? it : it.skip)('times real ioredis commands', async () => {
    const redis = instrumentRedis(
      new Redis({ port: Number(liveRedis), lazyConnect: true }),
    );
    await redis.connect();
    const before = await histogramCount('app_redis_command_seconds', {
      command: 'set',
    });
    await redis.set('app-internals-test', '1');
    await redis.pipeline().set('app-internals-test', '2').get('x').exec();
    expect(await redis.get('app-internals-test')).toBe('2');
    expect(
      await histogramCount('app_redis_command_seconds', { command: 'set' }),
    ).toBeGreaterThanOrEqual(before + 1);
    await redis.quit();
  });

  const liveDatabase = process.env.APP_INTERNALS_LIVE_DATABASE_URL;
  (liveDatabase ? it : it.skip)('times real pg pool acquisition', async () => {
    const pool = instrumentPool(
      new Pool({ connectionString: liveDatabase, max: 1 }),
    );
    const before = await histogramCount('app_db_pool_acquire_seconds');
    const rows = await Promise.all([
      pool.query<{ one: number }>('select 1 as one'),
      pool.query('select pg_sleep(0.05)'),
    ]);
    expect(rows[0].rows[0].one).toBe(1);
    expect(await histogramCount('app_db_pool_acquire_seconds')).toBe(
      before + 2,
    );
    await pool.end();
  });
});
