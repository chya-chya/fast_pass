import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import Redlock, { ResourceLockedError } from 'redlock';
import type { RedlockAbortSignal } from 'redlock';

export type DistributedLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false };

const AUTOMATIC_EXTENSION_THRESHOLD_MS = 5_000;

@Injectable()
export class SchedulerLockService {
  private readonly logger = new Logger(SchedulerLockService.name);
  private readonly redlock: Redlock;

  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {
    this.redlock = new Redlock([redis], {
      driftFactor: 0.01,
      retryCount: 0,
      retryDelay: 200,
      retryJitter: 200,
      automaticExtensionThreshold: AUTOMATIC_EXTENSION_THRESHOLD_MS,
    });
    this.redlock.on('error', (error) => {
      if (!(error instanceof ResourceLockedError)) {
        this.logger.warn('Scheduler distributed lock Redis error');
      }
    });
  }

  /**
   * Claims one cluster-wide slot per interval. Every worker process runs the
   * same @Interval timer, and a lock alone only stops overlap: the next
   * process starts as soon as the previous run releases it. The slot key
   * expires on its own, so at most one claim succeeds per interval. A Redis
   * error is treated as "not claimed" so the tick is skipped.
   */
  async claimInterval(resource: string, intervalMs: number): Promise<boolean> {
    if (!resource || !Number.isInteger(intervalMs) || intervalMs <= 0) {
      throw new Error('scheduler interval configuration is invalid');
    }
    try {
      const claimed = await this.redis.set(
        resource,
        String(Date.now()),
        'PX',
        intervalMs,
        'NX',
      );
      return claimed === 'OK';
    } catch {
      this.logger.warn('Scheduler interval slot could not be claimed');
      return false;
    }
  }

  async runExclusive<T>(
    resource: string,
    durationMs: number,
    routine: (signal: RedlockAbortSignal) => Promise<T>,
  ): Promise<DistributedLockResult<T>> {
    if (
      !resource ||
      !Number.isInteger(durationMs) ||
      durationMs <= AUTOMATIC_EXTENSION_THRESHOLD_MS
    ) {
      throw new Error('scheduler distributed lock configuration is invalid');
    }

    let entered = false;
    try {
      const value = await this.redlock.using(
        [resource],
        durationMs,
        { retryCount: 0 },
        async (signal) => {
          entered = true;
          return routine(signal);
        },
      );
      return { acquired: true, value };
    } catch (error) {
      // Redlock invokes the routine only after acquiring the lock. A failure
      // before entry therefore means another process owns it (or Redis could
      // not establish a quorum); fail closed and skip this scheduler tick.
      if (!entered) return { acquired: false };
      throw error;
    }
  }
}
