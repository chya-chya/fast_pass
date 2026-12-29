import {
  ReservationScheduler,
  queueConcurrency,
} from './reservation.scheduler';
import type { RedlockAbortSignal } from 'redlock';

describe('ReservationScheduler metrics', () => {
  type SchedulerRoutine = (signal: RedlockAbortSignal) => Promise<unknown>;

  const acquiredLock = {
    claimInterval: jest.fn().mockResolvedValue(true),
    runExclusive: jest.fn(
      (_resource: string, _duration: number, routine: SchedulerRoutine) =>
        routine(new AbortController().signal).then((value) => ({
          acquired: true as const,
          value,
        })),
    ),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('records successful batch size and elapsed time', async () => {
    const reservationService = {
      processNextReservation: jest
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
    };
    const metrics = { observeSchedulerBatch: jest.fn() };
    const scheduler = new ReservationScheduler(
      reservationService as never,
      acquiredLock as never,
      metrics as never,
    );

    await scheduler.handleReservationQueue();

    expect(metrics.observeSchedulerBatch).toHaveBeenCalledWith(
      2,
      expect.any(Number),
    );
    expect(acquiredLock.runExclusive).not.toHaveBeenCalled();
  });

  it('processes queue messages concurrently up to the batch limit', async () => {
    process.env.RESERVATION_QUEUE_CONCURRENCY = '3';
    let inFlight = 0;
    let maxInFlight = 0;
    const reservationService = {
      processNextReservation: jest.fn(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return true;
      }),
    };
    const metrics = { observeSchedulerBatch: jest.fn() };
    const scheduler = new ReservationScheduler(
      reservationService as never,
      acquiredLock as never,
      metrics as never,
    );

    await scheduler.handleReservationQueue();

    delete process.env.RESERVATION_QUEUE_CONCURRENCY;
    expect(maxInFlight).toBe(3);
    expect(reservationService.processNextReservation).toHaveBeenCalledTimes(50);
    expect(metrics.observeSchedulerBatch).toHaveBeenCalledWith(
      50,
      expect.any(Number),
    );
  });

  it('reads queue concurrency from the environment with a safe default', () => {
    expect(queueConcurrency(undefined)).toBe(1);
    expect(queueConcurrency('0')).toBe(1);
    expect(queueConcurrency('abc')).toBe(1);
    expect(queueConcurrency('1')).toBe(1);
    expect(queueConcurrency('500')).toBe(50);
  });

  it('runs expiration only inside the distributed lock', async () => {
    const reservationService = {
      expireOverdueReservations: jest.fn().mockResolvedValue(3),
    };
    const scheduler = new ReservationScheduler(
      reservationService as never,
      acquiredLock as never,
    );

    await scheduler.handleExpiredReservations();

    expect(acquiredLock.runExclusive).toHaveBeenCalledWith(
      expect.stringContaining('locks:reservation-scheduler:expiration'),
      30_000,
      expect.any(Function),
    );
    expect(reservationService.expireOverdueReservations).toHaveBeenCalledWith(
      expect.any(Date),
      expect.any(AbortSignal),
    );
  });

  it('records each expiration run when metrics are available', async () => {
    const reservationService = {
      expireOverdueReservations: jest.fn().mockResolvedValue(7),
    };
    const metrics = { observeExpirationRun: jest.fn() };
    const scheduler = new ReservationScheduler(
      reservationService as never,
      acquiredLock as never,
      metrics as never,
    );

    await scheduler.handleExpiredReservations();

    expect(metrics.observeExpirationRun).toHaveBeenCalledWith(
      7,
      expect.any(Number),
    );
  });

  it('does not run maintenance when another process owns the lock', async () => {
    const reservationService = {
      syncAvailableSeats: jest.fn(),
    };
    const skippedLock = {
      claimInterval: jest.fn().mockResolvedValue(true),
      runExclusive: jest.fn().mockResolvedValue({ acquired: false }),
    };
    const scheduler = new ReservationScheduler(
      reservationService as never,
      skippedLock as never,
    );

    await scheduler.handleSeatSync();

    expect(reservationService.syncAvailableSeats).not.toHaveBeenCalled();
  });

  it('skips seat sync when this interval was already claimed cluster-wide', async () => {
    const reservationService = { syncAvailableSeats: jest.fn() };
    const lock = {
      claimInterval: jest.fn().mockResolvedValue(false),
      runExclusive: jest.fn(),
    };
    const scheduler = new ReservationScheduler(
      reservationService as never,
      lock as never,
    );

    await scheduler.handleSeatSync();

    expect(lock.claimInterval).toHaveBeenCalledWith(
      expect.stringContaining('slots:reservation-scheduler:seat-sync'),
      5_000,
    );
    expect(lock.runExclusive).not.toHaveBeenCalled();
    expect(reservationService.syncAvailableSeats).not.toHaveBeenCalled();
  });

  it('runs seat sync inside the lock after claiming the interval', async () => {
    const reservationService = {
      syncAvailableSeats: jest.fn().mockResolvedValue(1),
    };
    const scheduler = new ReservationScheduler(
      reservationService as never,
      acquiredLock as never,
    );

    await scheduler.handleSeatSync();

    expect(acquiredLock.runExclusive).toHaveBeenCalledWith(
      expect.stringContaining('locks:reservation-scheduler:seat-sync'),
      30_000,
      expect.any(Function),
    );
    expect(reservationService.syncAvailableSeats).toHaveBeenCalledTimes(1);
  });
});
