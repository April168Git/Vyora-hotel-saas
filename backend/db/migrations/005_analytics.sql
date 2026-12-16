-- DIRECT = cost of serving guests (amenities, laundry, OTA commission); OVERHEAD = everything else.
ALTER TABLE expenses ADD COLUMN kind text NOT NULL DEFAULT 'OVERHEAD' CHECK (kind IN ('DIRECT','OVERHEAD'));
CREATE INDEX ON reservations (hotel_id, created_at);
CREATE INDEX ON folio_charges (reservation_id);
