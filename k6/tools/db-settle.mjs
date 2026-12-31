#!/usr/bin/env node

// Runs after a bulk fixture seed and before load. Large inserts leave tables
// without fresh statistics or a visibility map, and autovacuum then competes
// with the persistence workers. Vacuum the fixture tables up front and wait
// until autovacuum is idle. This never fails the run: problems are reported
// and the run continues, because the watchdog still guards the load itself.

import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { loadConfig } from '../lib/config.js';
import {
  AUTOVACUUM_SQL,
  createSettleTracker,
  SETTLE_TABLES,
} from '../lib/db-settle.js';

const { Pool } = pg;
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const POLL_MS = 10_000;
const REQUIRED_QUIET_POLLS = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--execute') {
    throw new Error('usage: db-settle.mjs --execute');
  }
  const config = loadConfig(process.env, { requireExecution: true });
  if (config.isLocal || config.fixtureSeedMode !== 'chunked-bulk') {
    throw new Error('database settle is remote chunked-bulk only');
  }
  const maxSeconds = Number(process.env.DB_SETTLE_MAX_SECONDS || 900);
  const startedAt = Date.now();
  const report = {
    runId: config.runId,
    vacuumed: [],
    vacuumErrors: [],
    settled: false,
    polls: 0,
  };
  const pool = new Pool({
    connectionString: process.env.AUDIT_DATABASE_URL,
    ssl:
      config.expectedDbTlsMode === 'require'
        ? { rejectUnauthorized: true }
        : false,
    max: 1,
    connectionTimeoutMillis: 10_000,
  });
  try {
    for (const table of SETTLE_TABLES) {
      try {
        await pool.query(`VACUUM (ANALYZE) "${table}"`);
        report.vacuumed.push(table);
      } catch (error) {
        report.vacuumErrors.push({
          table,
          reason: String(error?.message || error).slice(0, 120),
        });
      }
    }
    report.vacuumSeconds = (Date.now() - startedAt) / 1000;
    const quietEnough = createSettleTracker(REQUIRED_QUIET_POLLS);
    while ((Date.now() - startedAt) / 1000 < maxSeconds) {
      const { rows } = await pool.query(AUTOVACUUM_SQL);
      report.polls += 1;
      if (quietEnough(rows[0].workers)) {
        report.settled = true;
        break;
      }
      await sleep(POLL_MS);
    }
  } finally {
    report.elapsedSeconds = (Date.now() - startedAt) / 1000;
    await pool.end().catch(() => undefined);
    process.stdout.write(`database settle: ${JSON.stringify(report)}\n`);
    // Kept beside the watchdog output so the audit can archive it with the
    // run's server metrics.
    const target = path.join(
      repositoryRoot,
      config.resultDir,
      '.db-settle.json.tmp',
    );
    await writeFile(`${target}.partial`, `${JSON.stringify(report, null, 2)}\n`)
      .then(() => rename(`${target}.partial`, target))
      .catch((error) =>
        process.stderr.write(
          `database settle report was not saved: ${String(error?.message || error)}\n`,
        ),
      );
  }
}

main().catch((error) => {
  process.stderr.write(
    `database settle skipped: ${String(error?.message || error)}\n`,
  );
});
