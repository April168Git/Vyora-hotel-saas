-- Money is stored as integer satang (bigint). Stay dates are local hotel dates.
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------- Platform ----------
CREATE TABLE plans (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text NOT NULL UNIQUE,
  name          text NOT NULL,
  price_satang  bigint NOT NULL CHECK (price_satang >= 0),
  billing_months int NOT NULL DEFAULT 1 CHECK (billing_months > 0),
  max_rooms     int CHECK (max_rooms > 0),      -- NULL = unlimited
  max_staff     int CHECK (max_staff > 0),
  storage_mb    int CHECK (storage_mb > 0),
  features      text[] NOT NULL DEFAULT '{}',
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hotels (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  timezone   text NOT NULL DEFAULT 'Asia/Bangkok',
  currency   char(3) NOT NULL DEFAULT 'THB',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             citext NOT NULL UNIQUE,
  full_name         text NOT NULL,
  password_hash     text NOT NULL,
  is_platform_admin boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sessions (user_id);

CREATE TABLE hotel_memberships (
  hotel_id  uuid NOT NULL REFERENCES hotels(id),
  user_id   uuid NOT NULL REFERENCES users(id),
  role      text NOT NULL CHECK (role IN ('OWNER','MANAGER','RECEPTION','HOUSEKEEPING','ACCOUNTANT')),
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (hotel_id, user_id)
);
CREATE INDEX ON hotel_memberships (user_id);

-- ---------- Subscription & billing ----------
CREATE TABLE subscriptions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id             uuid NOT NULL REFERENCES hotels(id),
  plan_id              uuid NOT NULL REFERENCES plans(id),
  status               text NOT NULL CHECK (status IN
                       ('TRIAL','ACTIVE','PAST_DUE','GRACE_PERIOD','SUSPENDED','CANCELLED','EXPIRED')),
  trial_ends_at        timestamptz,
  current_period_start timestamptz,
  current_period_end   timestamptz,
  grace_ends_at        timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hotel_id),
  UNIQUE (hotel_id, id)
);
CREATE INDEX ON subscriptions (status, current_period_end);

CREATE TABLE subscription_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id        uuid NOT NULL,
  subscription_id uuid NOT NULL,
  description     text NOT NULL,
  quantity        int NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_satang     bigint NOT NULL,
  FOREIGN KEY (hotel_id, subscription_id) REFERENCES subscriptions(hotel_id, id)
);

CREATE TABLE invoices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id        uuid NOT NULL,
  subscription_id uuid NOT NULL,
  number          text NOT NULL UNIQUE,
  status          text NOT NULL CHECK (status IN ('OPEN','PAID','VOID')),
  period_start    timestamptz NOT NULL,
  period_end      timestamptz NOT NULL,
  total_satang    bigint NOT NULL CHECK (total_satang >= 0),
  due_at          timestamptz NOT NULL,
  paid_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end > period_start),
  UNIQUE (subscription_id, period_start),   -- invoice generation is idempotent
  UNIQUE (hotel_id, id),
  FOREIGN KEY (hotel_id, subscription_id) REFERENCES subscriptions(hotel_id, id)
);
CREATE INDEX ON invoices (hotel_id, status);

CREATE TABLE invoice_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid NOT NULL,
  invoice_id  uuid NOT NULL,
  description text NOT NULL,
  quantity    int NOT NULL CHECK (quantity > 0),
  unit_satang bigint NOT NULL,
  FOREIGN KEY (hotel_id, invoice_id) REFERENCES invoices(hotel_id, id)
);

-- SaaS subscription payments (guest payments live in folio_payments)
CREATE TABLE payments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid NOT NULL,
  invoice_id  uuid NOT NULL,
  method      text NOT NULL CHECK (method IN ('BANK_TRANSFER','PROMPTPAY','GATEWAY','CREDIT_CARD','DEBIT_CARD')),
  status      text NOT NULL CHECK (status IN ('PENDING','VERIFIED','REJECTED','FAILED')),
  amount_satang bigint NOT NULL CHECK (amount_satang > 0),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hotel_id, id),
  FOREIGN KEY (hotel_id, invoice_id) REFERENCES invoices(hotel_id, id)
);
CREATE INDEX ON payments (status, created_at);

CREATE TABLE payment_slips (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid NOT NULL,
  payment_id  uuid NOT NULL,
  storage_key text NOT NULL,
  sha256      text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hotel_id, sha256),
  FOREIGN KEY (hotel_id, payment_id) REFERENCES payments(hotel_id, id)
);

CREATE TABLE payment_gateway_transactions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid REFERENCES hotels(id),
  payment_id  uuid REFERENCES payments(id),
  provider    text NOT NULL,
  event_id    text NOT NULL,
  payload     jsonb NOT NULL,
  processed_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, event_id)               -- duplicate webhook protection
);

CREATE TABLE subscription_events (
  id          bigserial PRIMARY KEY,
  hotel_id    uuid NOT NULL REFERENCES hotels(id),
  from_status text,
  to_status   text NOT NULL,
  reason      text NOT NULL,
  actor_user_id uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing_logs (
  id              bigserial PRIMARY KEY,
  hotel_id        uuid REFERENCES hotels(id),
  job             text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  result          text NOT NULL,
  detail          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id   uuid NOT NULL REFERENCES hotels(id),
  kind       text NOT NULL,
  message    text NOT NULL,
  dedupe_key text NOT NULL,
  sent_at    timestamptz,
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hotel_id, dedupe_key)
);

CREATE TABLE audit_logs (
  id            bigserial PRIMARY KEY,
  hotel_id      uuid REFERENCES hotels(id),
  actor_user_id uuid REFERENCES users(id),
  action        text NOT NULL,
  entity        text NOT NULL,
  entity_id     text,
  detail        jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_logs (hotel_id, created_at DESC);
CREATE INDEX ON audit_logs (hotel_id, entity, entity_id);

-- ---------- PMS ----------
-- Composite FKs (hotel_id, x_id) stop rows pointing at another hotel's data.
CREATE TABLE room_types (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid NOT NULL REFERENCES hotels(id),
  name        text NOT NULL,
  base_rate_satang bigint NOT NULL CHECK (base_rate_satang >= 0),
  capacity    int NOT NULL CHECK (capacity > 0),
  amenities   text[] NOT NULL DEFAULT '{}',
  UNIQUE (hotel_id, name),
  UNIQUE (hotel_id, id)
);

CREATE TABLE rooms (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id     uuid NOT NULL,
  room_type_id uuid NOT NULL,
  number       text NOT NULL,
  floor        int NOT NULL DEFAULT 1,
  cleanliness  text NOT NULL DEFAULT 'CLEAN' CHECK (cleanliness IN ('CLEAN','DIRTY','CLEANING','INSPECTION')),
  service_status text NOT NULL DEFAULT 'IN_SERVICE' CHECK (service_status IN ('IN_SERVICE','MAINTENANCE','OUT_OF_SERVICE')),
  is_active    boolean NOT NULL DEFAULT true,
  UNIQUE (hotel_id, number),
  UNIQUE (hotel_id, id),
  FOREIGN KEY (hotel_id, room_type_id) REFERENCES room_types(hotel_id, id)
);

CREATE TABLE guests (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id   uuid NOT NULL REFERENCES hotels(id),
  full_name  text NOT NULL,
  phone      text,
  email      citext,
  notes      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hotel_id, id)
);
CREATE INDEX ON guests (hotel_id, phone);

CREATE TABLE reservations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id     uuid NOT NULL,
  code         text NOT NULL,
  guest_id     uuid NOT NULL,
  room_type_id uuid NOT NULL,
  room_id      uuid,
  check_in     date NOT NULL,
  check_out    date NOT NULL,
  adults       int NOT NULL DEFAULT 1 CHECK (adults > 0),
  children     int NOT NULL DEFAULT 0 CHECK (children >= 0),
  nightly_rate_satang bigint NOT NULL CHECK (nightly_rate_satang >= 0),
  discount_satang     bigint NOT NULL DEFAULT 0 CHECK (discount_satang >= 0),
  channel      text NOT NULL CHECK (channel IN ('WALK_IN','PHONE','WEBSITE','OTA','LINE','FACEBOOK','OTHER')),
  status       text NOT NULL DEFAULT 'CONFIRMED'
               CHECK (status IN ('PENDING','CONFIRMED','CHECKED_IN','CHECKED_OUT','CANCELLED','NO_SHOW')),
  cancel_reason text,
  notes        text,
  checked_in_at  timestamptz,
  checked_out_at timestamptz,
  cancelled_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (check_out > check_in),
  CHECK (discount_satang <= nightly_rate_satang * (check_out - check_in)),
  UNIQUE (hotel_id, code),
  UNIQUE (hotel_id, id),
  FOREIGN KEY (hotel_id, guest_id) REFERENCES guests(hotel_id, id),
  FOREIGN KEY (hotel_id, room_type_id) REFERENCES room_types(hotel_id, id),
  FOREIGN KEY (hotel_id, room_id) REFERENCES rooms(hotel_id, id),
  -- The database itself refuses double bookings, even under concurrent requests.
  CONSTRAINT no_double_booking EXCLUDE USING gist
    (room_id WITH =, daterange(check_in, check_out, '[)') WITH &&)
    WHERE (room_id IS NOT NULL AND status IN ('PENDING','CONFIRMED','CHECKED_IN'))
);
CREATE UNIQUE INDEX one_guest_in_room ON reservations (room_id) WHERE status = 'CHECKED_IN';
CREATE INDEX ON reservations (hotel_id, check_in, check_out);
CREATE INDEX ON reservations (hotel_id, status);
CREATE INDEX ON reservations (hotel_id, guest_id);

-- Revenue (what was earned) is kept apart from cash (what was received).
CREATE TABLE folio_charges (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id       uuid NOT NULL,
  reservation_id uuid NOT NULL,
  category       text NOT NULL CHECK (category IN ('ROOM','FOOD','MINIBAR','LAUNDRY','SERVICE','DAMAGE','OTHER')),
  description    text NOT NULL,
  amount_satang  bigint NOT NULL CHECK (amount_satang >= 0),
  service_date   date NOT NULL,
  voided_at      timestamptz,
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (hotel_id, reservation_id) REFERENCES reservations(hotel_id, id)
);
CREATE UNIQUE INDEX one_room_charge_per_night ON folio_charges (reservation_id, service_date)
  WHERE category = 'ROOM' AND voided_at IS NULL;
CREATE INDEX ON folio_charges (hotel_id, service_date);

CREATE TABLE folio_payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id       uuid NOT NULL,
  reservation_id uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('DEPOSIT','PAYMENT','REFUND')),
  method         text NOT NULL CHECK (method IN ('CASH','BANK_TRANSFER','PROMPTPAY','GATEWAY')),
  amount_satang  bigint NOT NULL CHECK (amount_satang > 0),
  reference      text,
  idempotency_key text NOT NULL,
  received_by    uuid NOT NULL REFERENCES users(id),
  received_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hotel_id, idempotency_key),
  FOREIGN KEY (hotel_id, reservation_id) REFERENCES reservations(hotel_id, id)
);
CREATE INDEX ON folio_payments (hotel_id, received_at);
CREATE INDEX ON folio_payments (reservation_id);

CREATE TABLE expenses (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id      uuid NOT NULL REFERENCES hotels(id),
  category      text NOT NULL,
  description   text NOT NULL,
  amount_satang bigint NOT NULL CHECK (amount_satang > 0),
  spent_on      date NOT NULL,
  created_by    uuid NOT NULL REFERENCES users(id)
);
CREATE INDEX ON expenses (hotel_id, spent_on);

CREATE TABLE housekeeping_tasks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid NOT NULL,
  room_id     uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('CLEANING','MAINTENANCE')),
  status      text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','DONE','INSPECTED')),
  assignee_id uuid,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  done_at     timestamptz,
  inspected_at timestamptz,
  FOREIGN KEY (hotel_id, room_id) REFERENCES rooms(hotel_id, id),
  FOREIGN KEY (hotel_id, assignee_id) REFERENCES hotel_memberships(hotel_id, user_id)
);
CREATE INDEX ON housekeeping_tasks (hotel_id, status);

-- Seed plans are ordinary rows: add or change plans with SQL / Super Admin, no code change.
INSERT INTO plans (code, name, price_satang, max_rooms, max_staff, storage_mb, features) VALUES
  ('STARTER',      'Starter',       99000,   20,    5,  1024, '{pms}'),
  ('PROFESSIONAL', 'Professional', 249000,   60,   20,  5120, '{pms,analytics}'),
  ('BUSINESS',     'Business',     499000,  200,   60, 20480, '{pms,analytics,export}'),
  ('ENTERPRISE',   'Enterprise',   999000, NULL, NULL,  NULL, '{pms,analytics,export}');
