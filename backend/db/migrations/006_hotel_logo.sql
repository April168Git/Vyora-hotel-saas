-- Small logo per hotel (the browser resizes before upload). SVG is not accepted: it can carry script.
ALTER TABLE hotels
  ADD COLUMN logo bytea CHECK (octet_length(logo) <= 204800),
  ADD COLUMN logo_mime text CHECK (logo_mime IN ('image/png','image/jpeg','image/webp')),
  ADD COLUMN logo_updated_at timestamptz,
  ADD CONSTRAINT logo_complete CHECK ((logo IS NULL) = (logo_mime IS NULL));
GRANT UPDATE (logo, logo_mime, logo_updated_at) ON hotels TO hotel_app;
