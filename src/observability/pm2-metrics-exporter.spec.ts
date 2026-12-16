import {
  PM2_INVENTORY_MAX_AGE_MS,
  Pm2InventoryCache,
  renderPm2Metrics,
} from './pm2-metrics-exporter';

describe('PM2 metrics exporter', () => {
  it('reports online state and restart totals for FastPass workers only', () => {
    const metrics = renderPm2Metrics(
      [
        {
          name: 'fast_pass',
          pid: 101,
          pm_id: 0,
          pm2_env: { status: 'online', restart_time: 2 },
        },
        {
          name: 'fast_pass',
          pid: 102,
          pm_id: 1,
          pm2_env: { status: 'stopped', restart_time: 3 },
        },
        { name: 'pm2-metrics-exporter', pid: 103, pm_id: 2 },
      ],
      'app-01',
    );

    expect(metrics).toContain(
      'pm2_up{name="fast_pass",instance="app-01",pm_id="0",pid="101"} 1',
    );
    expect(metrics).toContain(
      'pm2_up{name="fast_pass",instance="app-01",pm_id="1",pid="102"} 0',
    );
    expect(metrics).toContain('pm2_restarts{');
    expect(metrics).not.toContain('name="pm2-metrics-exporter"');
  });

  it('escapes instance labels and never emits non-finite values', () => {
    const metrics = renderPm2Metrics(
      [
        {
          name: 'fast_pass',
          pid: Number.NaN,
          pm_id: -1,
          pm2_env: { status: 'online', restart_time: Number.POSITIVE_INFINITY },
        },
      ],
      'host"\\line\nnext',
    );

    expect(metrics).toContain('instance="host\\"\\\\line\\nnext"');
    expect(metrics).not.toContain('NaN');
    expect(metrics).not.toContain('Infinity');
  });

  it('serves the last inventory while it is fresh even if a later read fails', async () => {
    let now = 1_000;
    const read = jest
      .fn()
      .mockResolvedValueOnce([{ name: 'fast_pass', pm_id: 0 }])
      .mockRejectedValue(new Error('pm2 jlist timed out'));
    const cache = new Pm2InventoryCache(read, () => now);

    await expect(cache.current()).resolves.toEqual([
      { name: 'fast_pass', pm_id: 0 },
    ]);
    now += 5_000;
    await cache.refresh();
    await expect(cache.current()).resolves.toEqual([
      { name: 'fast_pass', pm_id: 0 },
    ]);
    now += PM2_INVENTORY_MAX_AGE_MS;
    await expect(cache.current()).resolves.toBeNull();
  });

  it('does not start overlapping pm2 reads', async () => {
    let release: (value: unknown[]) => void = () => undefined;
    const read = jest.fn(
      () => new Promise<unknown[]>((resolve) => (release = resolve)),
    );
    const cache = new Pm2InventoryCache(read as never);

    const first = cache.refresh();
    const second = cache.refresh();
    release([]);
    await Promise.all([first, second]);

    expect(read).toHaveBeenCalledTimes(1);
  });
});
