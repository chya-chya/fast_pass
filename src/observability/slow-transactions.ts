import { performance } from 'node:perf_hooks';
import { appInternalsEnabled } from './app-internals';

// Step-by-step timing for worker DB transactions that run longer than a
// threshold. Only slow ones are kept, in a bounded in-memory buffer that the
// load-test watchdog reads from the worker metrics port at the end of a run.

const DEFAULT_THRESHOLD_MS = 100;
const MAX_RECORDS = 2000;

export type SlowTransactionRecord = {
  at: string;
  totalMs: number;
  steps: Record<string, number>;
  outcome: string;
  pid: number;
};

const records: SlowTransactionRecord[] = [];
let dropped = 0;

export function slowTransactionThresholdMs(
  value = process.env.SLOW_TRANSACTION_LOG_MS,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_THRESHOLD_MS;
}

export function recordSlowTransaction(record: SlowTransactionRecord): void {
  if (records.length >= MAX_RECORDS) {
    records.shift();
    dropped += 1;
  }
  records.push(record);
}

export function slowTransactionSnapshot(): {
  thresholdMs: number;
  dropped: number;
  records: SlowTransactionRecord[];
} {
  return {
    thresholdMs: slowTransactionThresholdMs(),
    dropped,
    records: [...records],
  };
}

export function resetSlowTransactions(): void {
  records.length = 0;
  dropped = 0;
}

// Marks named points in a transaction and, when it finishes slowly, records
// how long each step took (time since the previous mark).
export class TransactionStepTimer {
  private readonly startedAt = performance.now();
  private last = this.startedAt;
  private readonly steps: Record<string, number> = {};

  constructor(private readonly enabled = appInternalsEnabled()) {}

  mark(step: string): void {
    if (!this.enabled) return;
    const now = performance.now();
    this.steps[step] = Math.round((now - this.last) * 10) / 10;
    this.last = now;
  }

  finish(outcome: string): void {
    if (!this.enabled) return;
    const totalMs = performance.now() - this.startedAt;
    if (totalMs < slowTransactionThresholdMs()) return;
    recordSlowTransaction({
      at: new Date().toISOString(),
      totalMs: Math.round(totalMs * 10) / 10,
      steps: { ...this.steps },
      outcome,
      pid: process.pid,
    });
  }
}
