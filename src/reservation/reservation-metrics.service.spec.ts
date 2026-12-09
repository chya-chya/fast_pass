import { ReservationMetricsService } from './reservation-metrics.service';
import {
  RESERVATION_CONSUMER_GROUP,
  RESERVATION_DLQ_STREAM,
  RESERVATION_STREAM,
} from './test-run-tracker.service';

describe('ReservationMetricsService', () => {
  const originalCollector = process.env.RESERVATION_QUEUE_METRICS_COLLECTOR;
  const originalNodeAppInstance = process.env.NODE_APP_INSTANCE;
  const originalPmId = process.env.pm_id;

  afterEach(() => {
    if (originalCollector === undefined) {
      delete process.env.RESERVATION_QUEUE_METRICS_COLLECTOR;
    } else {
      process.env.RESERVATION_QUEUE_METRICS_COLLECTOR = originalCollector;
    }
    if (originalNodeAppInstance === undefined) {
      delete process.env.NODE_APP_INSTANCE;
    } else {
      process.env.NODE_APP_INSTANCE = originalNodeAppInstance;
    }
    if (originalPmId === undefined) {
      delete process.env.pm_id;
    } else {
      process.env.pm_id = originalPmId;
    }
    jest.useRealTimers();
  });

  function metric() {
    return {
      inc: jest.fn(),
      labels: jest.fn().mockReturnThis(),
      observe: jest.fn(),
      set: jest.fn(),
    };
  }

  function createService(redis: Record<string, jest.Mock>) {
    const metrics = {
      requestOutcome: metric(),
      lua: metric(),
      enqueue: metric(),
      processed: metric(),
      persistence: metric(),
      batchSize: metric(),
      batchDuration: metric(),
      depth: metric(),
      processing: metric(),
      retry: metric(),
      dlq: metric(),
      oldest: metric(),
      collectionUp: metric(),
      retryComplete: metric(),
    };
    const service = new ReservationMetricsService(
      redis as never,
      metrics.requestOutcome as never,
      metrics.lua as never,
      metrics.enqueue as never,
      metrics.processed as never,
      metrics.persistence as never,
      metrics.batchSize as never,
      metrics.batchDuration as never,
      metrics.depth as never,
      metrics.processing as never,
      metrics.retry as never,
      metrics.dlq as never,
      metrics.oldest as never,
      metrics.collectionUp as never,
      metrics.retryComplete as never,
    );
    return { service, metrics };
  }

  it('publishes stream, PEL, retry, DLQ, and oldest-message gauges', async () => {
    const now = 1_700_000_005_000;
    const redis = {
      xlen: jest.fn((key) =>
        Promise.resolve(key === RESERVATION_DLQ_STREAM ? 1 : 3),
      ),
      xrange: jest
        .fn()
        .mockResolvedValue([[`${now - 5000}-0`, ['payload', '{}']]]),
      xinfo: jest
        .fn()
        .mockResolvedValue([
          ['name', RESERVATION_CONSUMER_GROUP, 'pending', 2],
        ]),
      xpending: jest.fn().mockResolvedValue([
        ['1-0', 'worker-1', 10, 1],
        ['2-0', 'worker-1', 10, 2],
      ]),
    };
    const { service, metrics } = createService(redis);

    await service.refreshQueueMetrics(now);

    expect(redis.xlen).toHaveBeenCalledWith(RESERVATION_STREAM);
    expect(metrics.depth.set).toHaveBeenCalledWith(3);
    expect(metrics.processing.set).toHaveBeenCalledWith(2);
    expect(metrics.retry.set).toHaveBeenCalledWith(1);
    expect(metrics.dlq.set).toHaveBeenCalledWith(1);
    expect(metrics.oldest.set).toHaveBeenCalledWith(5);
    expect(metrics.retryComplete.set).toHaveBeenCalledWith(1);
    expect(metrics.collectionUp.set).toHaveBeenCalledWith(1);
  });

  it('keeps the retry scan complete when entries are acked between XINFO and XPENDING', async () => {
    const redis = {
      xlen: jest.fn().mockResolvedValue(5),
      xrange: jest.fn().mockResolvedValue([]),
      xinfo: jest
        .fn()
        .mockResolvedValue([
          ['name', RESERVATION_CONSUMER_GROUP, 'pending', 5],
        ]),
      xpending: jest.fn().mockResolvedValue([['4-0', 'worker-1', 10, 1]]),
    };
    const { service, metrics } = createService(redis);

    await service.refreshQueueMetrics();

    expect(metrics.retryComplete.set).toHaveBeenCalledWith(1);
    expect(metrics.collectionUp.set).toHaveBeenCalledWith(1);
  });

  it('reports an incomplete retry scan only when the scan limit truncates it', async () => {
    process.env.RESERVATION_METRICS_PEL_SCAN_LIMIT = '100';
    const redis = {
      xlen: jest.fn().mockResolvedValue(500),
      xrange: jest.fn().mockResolvedValue([]),
      xinfo: jest
        .fn()
        .mockResolvedValue([
          ['name', RESERVATION_CONSUMER_GROUP, 'pending', 500],
        ]),
      xpending: jest
        .fn()
        .mockResolvedValue(
          Array.from({ length: 100 }, (_, index) => [
            `${index}-0`,
            'worker-1',
            10,
            1,
          ]),
        ),
    };
    const { service, metrics } = createService(redis);

    try {
      await service.refreshQueueMetrics();
    } finally {
      delete process.env.RESERVATION_METRICS_PEL_SCAN_LIMIT;
    }

    expect(metrics.retryComplete.set).toHaveBeenCalledWith(0);
  });

  it('marks collection unavailable without replacing gauges with false zeroes', async () => {
    const redis = {
      xlen: jest.fn().mockRejectedValue(new Error('redis unavailable')),
      xrange: jest.fn(),
      xinfo: jest.fn(),
      xpending: jest.fn(),
    };
    const { service, metrics } = createService(redis);

    await expect(service.refreshQueueMetrics()).resolves.toBeUndefined();

    expect(metrics.collectionUp.set).toHaveBeenCalledWith(0);
    expect(metrics.depth.set).not.toHaveBeenCalled();
  });

  it('records only stable outcome labels and stream-based persistence latency', () => {
    const { service, metrics } = createService({} as never);
    service.recordRequestOutcome('accepted');
    service.recordLuaResult('MISS', 2);
    service.observePersistenceLatency('1700000000000-0', 1_700_000_001_500);
    service.observeSchedulerBatch(3, 0.25);

    expect(metrics.requestOutcome.labels).toHaveBeenCalledWith('accepted');
    expect(metrics.lua.labels).toHaveBeenCalledWith('MISS');
    expect(metrics.lua.inc).toHaveBeenCalledWith(2);
    expect(metrics.persistence.observe).toHaveBeenCalledWith(1.5);
    expect(metrics.batchSize.observe).toHaveBeenCalledWith(3);
    expect(metrics.batchDuration.observe).toHaveBeenCalledWith(0.25);
  });

  it('collects expensive queue metrics only on the designated PM2 worker zero', async () => {
    jest.useFakeTimers();
    process.env.RESERVATION_QUEUE_METRICS_COLLECTOR = 'true';
    process.env.NODE_APP_INSTANCE = '0';
    const redis = {
      xlen: jest.fn().mockResolvedValue(0),
      xrange: jest.fn().mockResolvedValue([]),
      xinfo: jest.fn().mockRejectedValue(new Error('no such key')),
      xpending: jest.fn(),
    };
    const { service } = createService(redis);

    await service.onModuleInit();

    expect(redis.xlen).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
  });

  it.each([
    ['a non-designated host', 'false', '0'],
    ['a non-zero PM2 worker', 'true', '1'],
  ])('does not scan Redis on %s', async (_name, collector, worker) => {
    process.env.RESERVATION_QUEUE_METRICS_COLLECTOR = collector;
    process.env.NODE_APP_INSTANCE = worker;
    const redis = {
      xlen: jest.fn(),
      xrange: jest.fn(),
      xinfo: jest.fn(),
      xpending: jest.fn(),
    };
    const { service } = createService(redis);

    await service.onModuleInit();

    expect(redis.xlen).not.toHaveBeenCalled();
    service.onModuleDestroy();
  });
});
