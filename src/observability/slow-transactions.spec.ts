import {
  TransactionStepTimer,
  resetSlowTransactions,
  slowTransactionSnapshot,
  slowTransactionThresholdMs,
} from './slow-transactions';

describe('slow transaction recorder', () => {
  beforeEach(() => resetSlowTransactions());

  it('defaults the threshold to 100 ms', () => {
    expect(slowTransactionThresholdMs(undefined)).toBe(100);
    expect(slowTransactionThresholdMs('0')).toBe(100);
    expect(slowTransactionThresholdMs('250')).toBe(250);
  });

  it('records step timings only for slow transactions', async () => {
    process.env.SLOW_TRANSACTION_LOG_MS = '20';
    const fast = new TransactionStepTimer(true);
    fast.mark('begin');
    fast.finish('committed');

    const slow = new TransactionStepTimer(true);
    slow.mark('begin');
    await new Promise((resolve) => setTimeout(resolve, 30));
    slow.mark('seat_update');
    slow.finish('committed');
    delete process.env.SLOW_TRANSACTION_LOG_MS;

    const snapshot = slowTransactionSnapshot();
    expect(snapshot.records).toHaveLength(1);
    const [record] = snapshot.records;
    expect(record.outcome).toBe('committed');
    expect(record.totalMs).toBeGreaterThanOrEqual(20);
    expect(Object.keys(record.steps)).toEqual(['begin', 'seat_update']);
    expect(record.steps.seat_update).toBeGreaterThanOrEqual(20);
  });

  it('does nothing when disabled', () => {
    process.env.SLOW_TRANSACTION_LOG_MS = '1';
    const timer = new TransactionStepTimer(false);
    timer.mark('begin');
    timer.finish('committed');
    delete process.env.SLOW_TRANSACTION_LOG_MS;
    expect(slowTransactionSnapshot().records).toHaveLength(0);
  });
});
