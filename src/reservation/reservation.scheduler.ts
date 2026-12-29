import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression, Interval } from '@nestjs/schedule';
import { ReservationService } from './reservation.service';
import { ReservationMetricsService } from './reservation-metrics.service';
import { SchedulerLockService } from './scheduler-lock.service';

const SCHEDULER_LOCK_DURATION_MS = 30_000;
const SEAT_SYNC_INTERVAL_MS = 5_000;
const QUEUE_BATCH_LIMIT = 50;
// 동시 처리(3건)는 300 RPS에서 단계별 시간이 2~10배 늘어 오히려 큐가 쌓였다
// (auto-202612290330). 원인을 확인하기 전까지 기본은 순차 처리로 둔다.
const DEFAULT_QUEUE_CONCURRENCY = 1;

export function queueConcurrency(
  value = process.env.RESERVATION_QUEUE_CONCURRENCY,
): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_QUEUE_CONCURRENCY;
  }
  return Math.min(parsed, QUEUE_BATCH_LIMIT);
}

@Injectable()
export class ReservationScheduler {
  private readonly logger = new Logger(ReservationScheduler.name);
  private isProcessing = false;

  constructor(
    private readonly reservationService: ReservationService,
    private readonly schedulerLock: SchedulerLockService,
    @Optional()
    private readonly reservationMetrics?: ReservationMetricsService,
  ) {}

  private lockResource(task: 'expiration' | 'seat-sync'): string {
    const prefix = process.env.REDIS_KEY_PREFIX || '';
    return `${prefix}locks:reservation-scheduler:${task}`;
  }

  private intervalResource(task: 'seat-sync'): string {
    const prefix = process.env.REDIS_KEY_PREFIX || '';
    return `${prefix}slots:reservation-scheduler:${task}`;
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async handleExpiredReservations() {
    try {
      await this.schedulerLock.runExclusive(
        this.lockResource('expiration'),
        SCHEDULER_LOCK_DURATION_MS,
        async (signal) => {
          this.logger.log('Checking for expired reservations...');
          const startedAt = process.hrtime.bigint();
          const threshold = new Date(Date.now() - 10 * 60 * 1000);
          const count = await this.reservationService.expireOverdueReservations(
            threshold,
            signal,
          );
          this.reservationMetrics?.observeExpirationRun(
            count,
            Number(process.hrtime.bigint() - startedAt) / 1_000_000_000,
          );
          if (count > 0) {
            this.logger.log(`Expired ${count} pending reservations.`);
          }
        },
      );
    } catch (error) {
      this.logger.error('Failed to expire reservations', error);
    }
  }

  @Interval(100)
  async handleReservationQueue() {
    if (this.isProcessing) {
      return;
    }
    this.isProcessing = true;
    const startedAt = process.hrtime.bigint();
    let processedCount = 0;

    try {
      // 한 번에 최대 50개씩, RESERVATION_QUEUE_CONCURRENCY 건까지 동시에 처리한다.
      let remaining = QUEUE_BATCH_LIMIT;
      let queueEmpty = false;
      const lane = async () => {
        while (!queueEmpty && remaining > 0) {
          remaining -= 1;
          const processed =
            await this.reservationService.processNextReservation();
          if (!processed) {
            queueEmpty = true;
            return;
          }
          processedCount += 1;
        }
      };
      const results = await Promise.allSettled(
        Array.from({ length: queueConcurrency() }, () => lane()),
      );
      const failure = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      if (failure) throw failure.reason;
    } catch (error) {
      this.logger.error('Failed to handle reservation queue', error);
    } finally {
      this.isProcessing = false;
      const durationSeconds =
        Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
      this.reservationMetrics?.observeSchedulerBatch(
        processedCount,
        durationSeconds,
      );
    }
  }

  // 클러스터 전체에서 5초에 한 번 잔여 좌석 수 동기화 (Eventual Consistency)
  // 모든 worker가 같은 타이머를 돌리므로, 락만으로는 앞 실행이 끝나는 즉시
  // 다른 worker가 이어서 실행해 사실상 쉬지 않고 집계가 돌았다.
  @Interval(SEAT_SYNC_INTERVAL_MS)
  async handleSeatSync() {
    try {
      const claimed = await this.schedulerLock.claimInterval(
        this.intervalResource('seat-sync'),
        SEAT_SYNC_INTERVAL_MS,
      );
      if (!claimed) return;
      await this.schedulerLock.runExclusive(
        this.lockResource('seat-sync'),
        SCHEDULER_LOCK_DURATION_MS,
        (signal) => this.reservationService.syncAvailableSeats(signal),
      );
    } catch (error) {
      this.logger.error('Failed to sync available seats', error);
    }
  }
}
