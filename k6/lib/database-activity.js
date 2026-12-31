// Diagnostics for slow persistence: what non-idle sessions in the test
// database are waiting on, and which statements used the most time. These
// are recorded alongside watchdog samples and never trigger an abort.

export const DATABASE_ACTIVITY_SQL = `SELECT backend_type,
       COALESCE(wait_event_type, 'CPU') AS wait_event_type,
       COALESCE(wait_event, 'running') AS wait_event,
       COUNT(*)::int AS sessions
  FROM pg_stat_activity
 WHERE pid <> pg_backend_pid()
   AND (datname = current_database() OR backend_type = 'autovacuum worker')
   AND backend_type IN ('client backend', 'autovacuum worker')
   AND state IS DISTINCT FROM 'idle'
 GROUP BY 1, 2, 3`;

export const STATEMENT_RESET_SQL = [
  'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
  'SELECT pg_stat_statements_reset()',
];

// Normalized statements carry placeholders instead of literal values.
export const TOP_STATEMENTS_SQL = `SELECT LEFT(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query,
       calls::bigint AS calls,
       ROUND(total_exec_time::numeric, 1)::float8 AS total_ms,
       ROUND(mean_exec_time::numeric, 3)::float8 AS mean_ms,
       rows::bigint AS rows
  FROM pg_stat_statements
 WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
 ORDER BY total_exec_time DESC
 LIMIT 10`;

export function summarizeDatabaseActivity(rows) {
  const waits = {};
  let activeSessions = 0;
  let autovacuumWorkers = 0;
  for (const row of rows) {
    const sessions = Number(row.sessions) || 0;
    if (row.backend_type === 'autovacuum worker') {
      autovacuumWorkers += sessions;
      continue;
    }
    activeSessions += sessions;
    const key = `${row.wait_event_type}:${row.wait_event}`;
    waits[key] = (waits[key] || 0) + sessions;
  }
  return { activeSessions, autovacuumWorkers, waits };
}

export function emptyDatabaseActivityTotals() {
  return {
    samples: 0,
    probeFailures: 0,
    maxActiveSessions: 0,
    maxAutovacuumWorkers: 0,
    samplesWithAutovacuum: 0,
    sessionWaitCounts: {},
  };
}

export function accumulateDatabaseActivity(totals, activity) {
  totals.samples += 1;
  totals.maxActiveSessions = Math.max(
    totals.maxActiveSessions,
    activity.activeSessions,
  );
  totals.maxAutovacuumWorkers = Math.max(
    totals.maxAutovacuumWorkers,
    activity.autovacuumWorkers,
  );
  if (activity.autovacuumWorkers > 0) totals.samplesWithAutovacuum += 1;
  for (const [key, sessions] of Object.entries(activity.waits)) {
    totals.sessionWaitCounts[key] =
      (totals.sessionWaitCounts[key] || 0) + sessions;
  }
  return totals;
}
