-- Deleting or re-keying a Seat checks the Reservation foreign key. The only
-- seatId index is partial (active reservations), which that check cannot use,
-- so every deleted seat scanned the whole Reservation table.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Reservation_seatId_idx" ON "Reservation"("seatId");
