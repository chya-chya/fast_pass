// Decides when the disposable database has settled after a bulk fixture seed:
// no autovacuum worker for the required number of consecutive polls.
export const SETTLE_TABLES = Object.freeze(['Seat', 'Reservation', 'User']);

export const AUTOVACUUM_SQL = `SELECT COUNT(*)::int AS workers
  FROM pg_stat_activity
 WHERE backend_type = 'autovacuum worker'
   AND datname = current_database()`;

export function createSettleTracker(requiredQuietPolls) {
  let quiet = 0;
  return (autovacuumWorkers) => {
    quiet = autovacuumWorkers === 0 ? quiet + 1 : 0;
    return quiet >= requiredQuietPolls;
  };
}
