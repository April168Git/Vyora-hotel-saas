-- hotel_app: used by tenant requests, restricted by Row-Level Security.
-- hotel_platform: used only by sign-up, login and (later) billing jobs / super admin.
GRANT USAGE ON SCHEMA public TO hotel_app, hotel_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hotel_platform;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO hotel_platform, hotel_app;

-- Least privilege for the tenant role
GRANT SELECT ON plans, hotels, subscriptions, subscription_items, invoices, invoice_items,
                payments, payment_slips, subscription_events TO hotel_app;
GRANT SELECT, UPDATE ON notifications TO hotel_app;
GRANT SELECT, INSERT ON audit_logs TO hotel_app;
GRANT SELECT, INSERT, UPDATE ON room_types, rooms, guests, reservations, folio_charges,
                housekeeping_tasks, hotel_memberships TO hotel_app;
GRANT SELECT, INSERT ON folio_payments, expenses TO hotel_app;   -- financial history is append-only
GRANT SELECT (id, email, full_name) ON users TO hotel_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hotel_memberships','subscriptions','subscription_items','invoices',
    'invoice_items','payments','payment_slips','payment_gateway_transactions','subscription_events',
    'billing_logs','notifications','audit_logs','room_types','rooms','guests','reservations',
    'folio_charges','folio_payments','expenses','housekeeping_tasks']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant ON %I TO hotel_app
      USING (hotel_id = nullif(current_setting('app.hotel_id', true), '')::uuid)
      WITH CHECK (hotel_id = nullif(current_setting('app.hotel_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;

ALTER TABLE hotels ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON hotels TO hotel_app
  USING (id = nullif(current_setting('app.hotel_id', true), '')::uuid);
