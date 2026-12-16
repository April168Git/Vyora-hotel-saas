-- Per-hotel details and optional VAT. Rate 0 = no VAT (default).
ALTER TABLE hotels
  ADD COLUMN address text,
  ADD COLUMN phone text,
  ADD COLUMN tax_id text,
  ADD COLUMN vat_rate_bp int NOT NULL DEFAULT 0 CHECK (vat_rate_bp BETWEEN 0 AND 3000),  -- 700 = 7%
  ADD COLUMN vat_mode text NOT NULL DEFAULT 'INCLUDED' CHECK (vat_mode IN ('INCLUDED','ADDED'));

-- Snapshot at booking time, so changing the setting never rewrites old folios.
ALTER TABLE reservations
  ADD COLUMN vat_rate_bp int NOT NULL DEFAULT 0 CHECK (vat_rate_bp BETWEEN 0 AND 3000),
  ADD COLUMN vat_mode text NOT NULL DEFAULT 'INCLUDED' CHECK (vat_mode IN ('INCLUDED','ADDED'));

GRANT UPDATE (name, address, phone, tax_id, vat_rate_bp, vat_mode) ON hotels TO hotel_app;
