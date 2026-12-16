-- ===== Accounts =====
ALTER TABLE users
  ADD COLUMN email_verified_at timestamptz,
  ADD COLUMN failed_logins int NOT NULL DEFAULT 0,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN terms_accepted_at timestamptz;

-- One-time links for password reset and email verification. Only the hash is stored.
CREATE TABLE auth_tokens (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    text NOT NULL CHECK (purpose IN ('RESET','VERIFY')),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON auth_tokens (user_id, purpose);

-- ===== Email outbox: written inside the business transaction, sent by a worker with retries =====
CREATE TABLE email_outbox (
  id          bigserial PRIMARY KEY,
  to_email    citext NOT NULL,
  subject     text NOT NULL,
  html        text NOT NULL,
  text_body   text NOT NULL,
  dedupe_key  text UNIQUE,
  attempts    int NOT NULL DEFAULT 0,
  last_error  text,
  sent_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON email_outbox (created_at) WHERE sent_at IS NULL;

ALTER TABLE notifications ADD COLUMN emailed_at timestamptz;
UPDATE notifications SET emailed_at = now();   -- don't email old notices on first deploy

-- Seller details printed on subscription invoices.
ALTER TABLE platform_settings
  ADD COLUMN seller_name text, ADD COLUMN seller_address text, ADD COLUMN seller_tax_id text, ADD COLUMN support_email text;

GRANT SELECT, INSERT, UPDATE, DELETE ON auth_tokens, email_outbox TO hotel_platform;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO hotel_platform;

-- ===== Supabase: the Data API (PostgREST) must not reach these tables =====
-- The app talks to Postgres directly; anon/authenticated keys are public by design, so they get nothing here.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- RLS on every remaining table too, so a missed grant can never expose rows (owner and BYPASSRLS roles are unaffected).
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
-- hotel_app reads these as part of normal requests:
CREATE POLICY app_read ON plans FOR SELECT TO hotel_app USING (true);
CREATE POLICY app_read ON users FOR SELECT TO hotel_app USING (true);   -- column grant limits it to id, email, full_name
