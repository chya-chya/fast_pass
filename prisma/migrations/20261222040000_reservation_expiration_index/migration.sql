-- The expiration job looks up PENDING reservations older than ten minutes
-- every minute. Without this index it scanned the whole Reservation table.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Reservation_status_reservedAt_idx" ON "Reservation"("status", "reservedAt");
