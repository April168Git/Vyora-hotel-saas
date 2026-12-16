-- ===== Rates =====
-- weekend_days: ISO weekday of the NIGHT (5 = Friday night, 6 = Saturday night).
ALTER TABLE hotels
  ADD COLUMN weekend_days int[] NOT NULL DEFAULT '{5,6}' CHECK (weekend_days <@ '{1,2,3,4,5,6,7}'),
  ADD COLUMN closed_through date;   -- last business date closed by night audit
GRANT UPDATE (weekend_days, closed_through) ON hotels TO hotel_app;

ALTER TABLE room_types
  ADD COLUMN weekend_rate_satang bigint CHECK (weekend_rate_satang >= 0),
  ADD COLUMN base_occupancy int NOT NULL DEFAULT 2 CHECK (base_occupancy > 0),
  ADD COLUMN extra_adult_satang bigint NOT NULL DEFAULT 0 CHECK (extra_adult_satang >= 0),
  ADD COLUMN extra_child_satang bigint NOT NULL DEFAULT 0 CHECK (extra_child_satang >= 0);

-- SEASON (high/low) < FESTIVAL < DAILY (a single date's price, e.g. an applied recommendation).
CREATE TABLE rate_rules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id     uuid NOT NULL REFERENCES hotels(id),
  kind         text NOT NULL CHECK (kind IN ('SEASON','FESTIVAL','DAILY')),
  name         text NOT NULL,
  room_type_id uuid,                                   -- NULL = every room type
  start_date   date NOT NULL,
  end_date     date NOT NULL,                          -- inclusive night
  adjust       text NOT NULL CHECK (adjust IN ('PERCENT','FIXED')),
  value        bigint NOT NULL,                        -- PERCENT: basis points (+2000 = +20%); FIXED: satang per night
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date AND end_date - start_date <= 400),
  CHECK (adjust <> 'PERCENT' OR value BETWEEN -9000 AND 50000),
  CHECK (adjust <> 'FIXED' OR value >= 0),
  CHECK (kind <> 'DAILY' OR (room_type_id IS NOT NULL AND start_date = end_date AND adjust = 'FIXED')),
  FOREIGN KEY (hotel_id, room_type_id) REFERENCES room_types(hotel_id, id)
);
CREATE INDEX ON rate_rules (hotel_id, start_date, end_date) WHERE is_active;
CREATE UNIQUE INDEX one_daily_rate ON rate_rules (room_type_id, start_date) WHERE kind = 'DAILY' AND is_active;

-- Minimum stay (by arrival date) and stop sell (any night in the range).
CREATE TABLE stay_rules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id     uuid NOT NULL REFERENCES hotels(id),
  room_type_id uuid,
  start_date   date NOT NULL,
  end_date     date NOT NULL,
  min_stay     int CHECK (min_stay BETWEEN 2 AND 60),
  stop_sell    boolean NOT NULL DEFAULT false,
  note         text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date AND end_date - start_date <= 400),
  CHECK (min_stay IS NOT NULL OR stop_sell),
  FOREIGN KEY (hotel_id, room_type_id) REFERENCES room_types(hotel_id, id)
);
CREATE INDEX ON stay_rules (hotel_id, start_date, end_date) WHERE is_active;

CREATE TABLE los_discounts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id     uuid NOT NULL REFERENCES hotels(id),
  room_type_id uuid,
  min_nights   int NOT NULL CHECK (min_nights BETWEEN 2 AND 365),
  percent_bp   int NOT NULL CHECK (percent_bp BETWEEN 1 AND 9000),
  is_active    boolean NOT NULL DEFAULT true,
  FOREIGN KEY (hotel_id, room_type_id) REFERENCES room_types(hotel_id, id)
);
CREATE UNIQUE INDEX one_los_tier ON los_discounts (hotel_id, room_type_id, min_nights) NULLS NOT DISTINCT WHERE is_active;

-- Each night's agreed price. NULL on bookings made before this migration (they use nightly_rate_satang).
ALTER TABLE reservations
  ADD COLUMN night_rates bigint[],
  ADD COLUMN rate_override boolean NOT NULL DEFAULT false,
  ADD COLUMN restriction_override boolean NOT NULL DEFAULT false;
-- With per-night prices the discount limit is checked in code against their sum.
ALTER TABLE reservations DROP CONSTRAINT reservations_check1;

-- ===== Extra requests =====
CREATE TABLE extra_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id     uuid NOT NULL REFERENCES hotels(id),
  name         text NOT NULL,
  price_satang bigint NOT NULL CHECK (price_satang >= 0),
  charge_per   text NOT NULL CHECK (charge_per IN ('STAY','NIGHT')),
  max_qty      int NOT NULL DEFAULT 5 CHECK (max_qty BETWEEN 1 AND 50),
  is_active    boolean NOT NULL DEFAULT true,
  UNIQUE (hotel_id, name),
  UNIQUE (hotel_id, id)
);

CREATE TABLE reservation_extras (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id       uuid NOT NULL,
  reservation_id uuid NOT NULL,
  item_id        uuid NOT NULL,
  name           text NOT NULL,                        -- snapshot
  quantity       int NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  unit_satang    bigint NOT NULL CHECK (unit_satang >= 0),
  charge_per     text NOT NULL CHECK (charge_per IN ('STAY','NIGHT')),
  status         text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','POSTED','CANCELLED')),
  charge_id      uuid REFERENCES folio_charges(id),
  note           text,
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (hotel_id, reservation_id) REFERENCES reservations(hotel_id, id),
  FOREIGN KEY (hotel_id, item_id) REFERENCES extra_items(hotel_id, id)
);
CREATE INDEX ON reservation_extras (reservation_id);

ALTER TABLE folio_charges DROP CONSTRAINT folio_charges_category_check,
  ADD CONSTRAINT folio_charges_category_check CHECK (category IN ('ROOM','EXTRA','FOOD','MINIBAR','LAUNDRY','SERVICE','DAMAGE','OTHER'));
ALTER TABLE housekeeping_tasks DROP CONSTRAINT housekeeping_tasks_kind_check,
  ADD CONSTRAINT housekeeping_tasks_kind_check CHECK (kind IN ('CLEANING','MAINTENANCE','REQUEST'));

-- ===== Night audit =====
ALTER TABLE folio_payments ADD COLUMN business_date date;
UPDATE folio_payments p SET business_date = (p.received_at AT TIME ZONE h.timezone)::date FROM hotels h WHERE h.id = p.hotel_id;
ALTER TABLE folio_payments ALTER COLUMN business_date SET NOT NULL;
CREATE INDEX ON folio_payments (hotel_id, business_date);

CREATE TABLE day_closes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id      uuid NOT NULL REFERENCES hotels(id),
  business_date date NOT NULL,
  closed_by     uuid NOT NULL REFERENCES users(id),
  closed_at     timestamptz NOT NULL DEFAULT now(),
  cash_expected bigint NOT NULL,
  cash_counted  bigint NOT NULL,
  note          text,
  report        jsonb NOT NULL,                        -- snapshot of the night audit report
  UNIQUE (hotel_id, business_date)
);

-- Money recorded after a day is closed lands on the next open business date.
CREATE FUNCTION fill_payment_business_date() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.business_date IS NULL THEN
    SELECT greatest((NEW.received_at AT TIME ZONE timezone)::date, coalesce(closed_through + 1, '-infinity'::date))
      INTO NEW.business_date FROM hotels WHERE id = NEW.hotel_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_business_date BEFORE INSERT ON folio_payments FOR EACH ROW EXECUTE FUNCTION fill_payment_business_date();

-- Closed days are read-only unless the request explicitly holds the owner's override (app.audit_override = 'on').
CREATE FUNCTION guard_closed_day() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE closed date; d date;
BEGIN
  SELECT closed_through INTO closed FROM hotels WHERE id = NEW.hotel_id;
  IF closed IS NULL OR current_setting('app.audit_override', true) = 'on' THEN RETURN NEW; END IF;
  -- Separate branches: PL/pgSQL resolves every field named in one expression.
  IF TG_TABLE_NAME = 'folio_charges' THEN
    d := NEW.service_date;
    IF TG_OP = 'UPDATE' AND OLD.service_date < d THEN d := OLD.service_date; END IF;
  ELSIF TG_TABLE_NAME = 'expenses' THEN
    d := NEW.spent_on;
    IF TG_OP = 'UPDATE' AND OLD.spent_on < d THEN d := OLD.spent_on; END IF;
  ELSE
    d := NEW.business_date;
  END IF;
  IF d <= closed THEN
    RAISE EXCEPTION 'DAY_CLOSED' USING ERRCODE = 'P0001', DETAIL = d::text;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER charges_closed_day BEFORE INSERT OR UPDATE ON folio_charges FOR EACH ROW EXECUTE FUNCTION guard_closed_day();
CREATE TRIGGER expenses_closed_day BEFORE INSERT OR UPDATE ON expenses FOR EACH ROW EXECUTE FUNCTION guard_closed_day();
CREATE TRIGGER payments_closed_day AFTER INSERT ON folio_payments FOR EACH ROW EXECUTE FUNCTION guard_closed_day();

-- ===== Grants & tenant isolation =====
GRANT SELECT, INSERT, UPDATE ON rate_rules, stay_rules, los_discounts, extra_items, reservation_extras TO hotel_app;
GRANT SELECT, INSERT ON day_closes TO hotel_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_rules, stay_rules, los_discounts, extra_items, reservation_extras, day_closes TO hotel_platform;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rate_rules','stay_rules','los_discounts','extra_items','reservation_extras','day_closes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant ON %I TO hotel_app
      USING (hotel_id = nullif(current_setting('app.hotel_id', true), '')::uuid)
      WITH CHECK (hotel_id = nullif(current_setting('app.hotel_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;

-- Sensible starter items for every hotel; owners edit or switch them off.
INSERT INTO extra_items (hotel_id, name, price_satang, charge_per, max_qty)
SELECT h.id, x.name, x.price, x.per, x.mx FROM hotels h,
  (VALUES ('หมอนเพิ่ม', 0, 'STAY', 4), ('ผ้าเช็ดตัวเพิ่ม', 0, 'STAY', 6),
          ('เตียงเด็ก', 20000, 'NIGHT', 2), ('เตียงเสริม', 50000, 'NIGHT', 2)) AS x(name, price, per, mx);
