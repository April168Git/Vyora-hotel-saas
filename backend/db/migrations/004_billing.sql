ALTER TABLE subscriptions
  ADD COLUMN next_plan_id uuid REFERENCES plans(id),          -- downgrade waiting for the next period
  ADD COLUMN discount_percent int NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  ADD COLUMN cancel_at_period_end boolean NOT NULL DEFAULT false,
  ADD COLUMN suspended_by_admin boolean NOT NULL DEFAULT false;  -- payment alone cannot lift this

ALTER TABLE invoices ADD COLUMN plan_id uuid NOT NULL REFERENCES plans(id);
-- A voided invoice must not block re-issuing the same period.
ALTER TABLE invoices DROP CONSTRAINT invoices_subscription_id_period_start_key;
CREATE UNIQUE INDEX one_invoice_per_period ON invoices (subscription_id, period_start) WHERE status <> 'VOID';
CREATE UNIQUE INDEX one_open_invoice ON invoices (subscription_id) WHERE status = 'OPEN';
CREATE SEQUENCE invoice_number_seq;

ALTER TABLE payments ADD COLUMN reject_reason text, ADD COLUMN note text;
CREATE UNIQUE INDEX one_pending_payment ON payments (invoice_id) WHERE status = 'PENDING';

-- Slips are kept in the database so backups include them.
ALTER TABLE payment_slips
  DROP COLUMN storage_key,
  ADD COLUMN mime text NOT NULL CHECK (mime IN ('image/jpeg','image/png','application/pdf')),
  ADD COLUMN content bytea NOT NULL CHECK (octet_length(content) <= 3145728);

-- Where hotels send subscription money. Exactly one row.
CREATE TABLE platform_settings (
  id             boolean PRIMARY KEY DEFAULT true CHECK (id),
  bank_name      text,
  bank_account_name text,
  bank_account_number text,
  promptpay_id   text
);
INSERT INTO platform_settings DEFAULT VALUES;

GRANT SELECT, INSERT, UPDATE, DELETE ON platform_settings TO hotel_platform;
GRANT USAGE ON SEQUENCE invoice_number_seq TO hotel_platform;
-- payment_slips content is only ever served through the platform role
REVOKE SELECT ON payment_slips FROM hotel_app;
