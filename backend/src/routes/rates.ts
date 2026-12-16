import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, date, idParams, notFound, satang, setClause, tenantRouter, uuid, type Pools } from '../http.ts';
import { addDays, isoDow, nightsBetween, quote } from '../rates.ts';

const typeId = uuid.nullable().default(null);
const range = <T extends z.ZodRawShape>(shape: T) => z.object({ start_date: date, end_date: date, ...shape }).strict()
  .refine((r: any) => r.end_date >= r.start_date && nightsBetween(r.start_date, r.end_date) <= 400, { message: 'invalid date range', path: ['end_date'] });

const rateRule = range({
  kind: z.enum(['SEASON', 'FESTIVAL']), name: z.string().trim().min(1).max(80), room_type_id: typeId,
  adjust: z.enum(['PERCENT', 'FIXED']), value: z.number().int().min(-9000).max(100_000_000_00),
}).refine((r) => (r.adjust === 'PERCENT' ? r.value <= 50000 : r.value >= 0), { message: 'invalid value', path: ['value'] });
const stayRule = range({
  room_type_id: typeId, min_stay: z.number().int().min(2).max(60).nullable().default(null),
  stop_sell: z.boolean().default(false), note: z.string().max(200).nullable().default(null),
}).refine((r) => r.min_stay !== null || r.stop_sell, { message: 'set minimum stay or stop sell', path: ['min_stay'] });
const losBody = z.object({ room_type_id: typeId, min_nights: z.number().int().min(2).max(365), percent_bp: z.number().int().min(1).max(9000) }).strict();
const itemBody = z.object({
  name: z.string().trim().min(1).max(80), price_satang: satang, charge_per: z.enum(['STAY', 'NIGHT']),
  max_qty: z.number().int().min(1).max(50).default(5), is_active: z.boolean().default(true),
}).strict();
const toggle = z.object({ is_active: z.boolean() }).strict();

/** Rule-based price suggestion: on-the-books demand first, then how the same weekday usually sells. */
export function recommend(onBooks: number, history: number | null, daysAhead: number) {
  if (onBooks >= 0.85) return { pct: 20, reason: `จองแล้ว ${Math.round(onBooks * 100)}% ห้องใกล้เต็ม` };
  if (onBooks >= 0.6 && daysAhead > 7) return { pct: 10, reason: `ยังเหลือ ${daysAhead} วันแต่จองแล้ว ${Math.round(onBooks * 100)}%` };
  if (history !== null && history >= 0.8) return { pct: 10, reason: `วันนี้ของสัปดาห์ปกติเข้าพัก ${Math.round(history * 100)}%` };
  if (daysAhead <= 7 && onBooks < 0.3 && (history ?? 0) < 0.5) return { pct: -10, reason: `อีก ${daysAhead} วัน จองเพียง ${Math.round(onBooks * 100)}%` };
  if (daysAhead <= 21 && history !== null && history < 0.3 && onBooks < 0.2) return { pct: -5, reason: `วันนี้ของสัปดาห์มักว่าง (${Math.round(history * 100)}%)` };
  return null;
}

export function rateRoutes(app: FastifyInstance, pools: Pools) {
  const route = tenantRouter(app, pools);

  route('get', '/api/rates/quote', 'reservation:read', async ({ tx, req }) => {
    const q = z.object({
      room_type_id: uuid, check_in: date, check_out: date,
      adults: z.coerce.number().int().min(1).max(50).default(1), children: z.coerce.number().int().min(0).max(50).default(0),
    }).parse(req.query);
    if (nightsBetween(q.check_in, q.check_out) > 365) throw new ApiError(422, 'STAY_TOO_LONG');
    return quote(tx, q);
  });

  route('get', '/api/rates/setup', 'reservation:read', async ({ tx }) => {
    const [rules, stay, los, items, hotel] = await Promise.all([
      tx.query(`SELECT r.id, r.kind, r.name, r.room_type_id, t.name AS room_type, r.start_date::text, r.end_date::text, r.adjust, r.value
                  FROM rate_rules r LEFT JOIN room_types t ON t.id = r.room_type_id
                 WHERE r.is_active AND r.kind <> 'DAILY' ORDER BY r.start_date`),
      tx.query(`SELECT s.id, s.room_type_id, t.name AS room_type, s.start_date::text, s.end_date::text, s.min_stay, s.stop_sell, s.note
                  FROM stay_rules s LEFT JOIN room_types t ON t.id = s.room_type_id WHERE s.is_active ORDER BY s.start_date`),
      tx.query(`SELECT l.id, l.room_type_id, t.name AS room_type, l.min_nights, l.percent_bp
                  FROM los_discounts l LEFT JOIN room_types t ON t.id = l.room_type_id WHERE l.is_active ORDER BY l.min_nights`),
      tx.query('SELECT id, name, price_satang, charge_per, max_qty, is_active FROM extra_items ORDER BY is_active DESC, name'),
      tx.query('SELECT weekend_days FROM hotels'),
    ]);
    return { rules: rules.rows, stay_rules: stay.rows, los: los.rows, extra_items: items.rows, weekend_days: hotel.rows[0].weekend_days };
  });

  // ----- Seasons & festivals -----
  route('post', '/api/rate-rules', 'rates:manage', async ({ tx, req, hotelId, audit }) => {
    const b = rateRule.parse(req.body);
    const { rows: [row] } = await tx.query(
      `INSERT INTO rate_rules (hotel_id, kind, name, room_type_id, start_date, end_date, adjust, value)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [hotelId, b.kind, b.name, b.room_type_id, b.start_date, b.end_date, b.adjust, b.value]);
    await audit('rate.rule_create', 'rate_rule', row.id, b);
    return row;
  });

  route('patch', '/api/rate-rules/:id', 'rates:manage', async ({ tx, req, audit }) => {
    const { id } = idParams.parse(req.params);
    const b = toggle.parse(req.body);
    notFound((await tx.query(`UPDATE rate_rules SET is_active = $2 WHERE id = $1 AND kind <> 'DAILY' RETURNING id`, [id, b.is_active])).rows[0]);
    await audit('rate.rule_update', 'rate_rule', id, b);
    return { id };
  });

  /** Sets (or clears with null) one price per date for a room type; used by the calendar and "apply suggestion". */
  route('post', '/api/rate-rules/daily', 'rates:manage', async ({ tx, req, hotelId, audit }) => {
    const b = z.object({
      room_type_id: uuid, rate_satang: satang.nullable(),
      dates: z.array(date).min(1).max(92).transform((d) => [...new Set(d)]),
    }).strict().parse(req.body);
    for (const d of b.dates) {
      await tx.query(`UPDATE rate_rules SET is_active = false WHERE kind = 'DAILY' AND is_active AND room_type_id = $1 AND start_date = $2`, [b.room_type_id, d]);
      if (b.rate_satang !== null) {
        await tx.query(`INSERT INTO rate_rules (hotel_id, kind, name, room_type_id, start_date, end_date, adjust, value)
                        VALUES ($1,'DAILY','ราคารายวัน',$2,$3,$3,'FIXED',$4)`, [hotelId, b.room_type_id, d, b.rate_satang]);
      }
    }
    await audit('rate.daily', 'room_type', b.room_type_id, b);
    return { updated: b.dates.length };
  });

  // ----- Minimum stay & stop sell -----
  route('post', '/api/stay-rules', 'rates:manage', async ({ tx, req, hotelId, audit }) => {
    const b = stayRule.parse(req.body);
    const { rows: [row] } = await tx.query(
      `INSERT INTO stay_rules (hotel_id, room_type_id, start_date, end_date, min_stay, stop_sell, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [hotelId, b.room_type_id, b.start_date, b.end_date, b.min_stay, b.stop_sell, b.note]);
    await audit('rate.stay_rule_create', 'stay_rule', row.id, b);
    return row;
  });

  route('patch', '/api/stay-rules/:id', 'rates:manage', async ({ tx, req, audit }) => {
    const { id } = idParams.parse(req.params);
    const b = toggle.parse(req.body);
    notFound((await tx.query('UPDATE stay_rules SET is_active = $2 WHERE id = $1 RETURNING id', [id, b.is_active])).rows[0]);
    await audit('rate.stay_rule_update', 'stay_rule', id, b);
    return { id };
  });

  // ----- Length-of-stay discounts -----
  route('post', '/api/los-discounts', 'rates:manage', async ({ tx, req, hotelId, audit }) => {
    const b = losBody.parse(req.body);
    const { rows: [row] } = await tx.query(
      'INSERT INTO los_discounts (hotel_id, room_type_id, min_nights, percent_bp) VALUES ($1,$2,$3,$4) RETURNING id',
      [hotelId, b.room_type_id, b.min_nights, b.percent_bp]);
    await audit('rate.los_create', 'los_discount', row.id, b);
    return row;
  });

  route('patch', '/api/los-discounts/:id', 'rates:manage', async ({ tx, req, audit }) => {
    const { id } = idParams.parse(req.params);
    const b = toggle.parse(req.body);
    notFound((await tx.query('UPDATE los_discounts SET is_active = $2 WHERE id = $1 RETURNING id', [id, b.is_active])).rows[0]);
    await audit('rate.los_update', 'los_discount', id, b);
    return { id };
  });

  // ----- Extra request items -----
  route('post', '/api/extra-items', 'rates:manage', async ({ tx, req, hotelId, audit }) => {
    const b = itemBody.parse(req.body);
    const { rows: [row] } = await tx.query(
      'INSERT INTO extra_items (hotel_id, name, price_satang, charge_per, max_qty, is_active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [hotelId, b.name, b.price_satang, b.charge_per, b.max_qty, b.is_active]);
    await audit('extra_item.create', 'extra_item', row.id, b);
    return row;
  });

  route('patch', '/api/extra-items/:id', 'rates:manage', async ({ tx, req, audit }) => {
    const { id } = idParams.parse(req.params);
    const s = itemBody.shape;
    const b = itemBody.extend({ max_qty: s.max_qty.removeDefault(), is_active: s.is_active.removeDefault() }).partial().parse(req.body);
    const set = setClause(b, 2);
    notFound((await tx.query(`UPDATE extra_items SET ${set.sql} WHERE id = $1 RETURNING id`, [id, ...set.values])).rows[0]);
    await audit('extra_item.update', 'extra_item', id, b);
    return { id };
  });

  // ----- Rate calendar: price, demand, last year and a suggestion per date -----
  route('get', '/api/rates/calendar', 'rates:manage', async ({ tx, req, today }) => {
    const q = z.object({ room_type_id: uuid, from: date, to: date }).parse(req.query);
    const days = nightsBetween(q.from, q.to) + 1;
    if (days < 1 || days > 92) throw new ApiError(422, 'RANGE_INVALID');
    const { rows: [type] } = await tx.query('SELECT base_occupancy FROM room_types WHERE id = $1', [q.room_type_id]);
    notFound(type);
    const { rows: [{ rooms }] } = await tx.query(
      `SELECT count(*)::int AS rooms FROM rooms WHERE room_type_id = $1 AND is_active AND service_status <> 'OUT_OF_SERVICE'`, [q.room_type_id]);

    // Price per night as the engine would charge one standard booking, without length-of-stay discounts.
    const price = await quote(tx, { room_type_id: q.room_type_id, check_in: q.from, check_out: addDays(q.to, 1), adults: type.base_occupancy, children: 0 });
    const { rows: stay } = await tx.query(
      `SELECT start_date::text, end_date::text, min_stay, stop_sell FROM stay_rules
        WHERE is_active AND start_date <= $2 AND end_date >= $1 AND (room_type_id IS NULL OR room_type_id = $3)`, [q.from, q.to, q.room_type_id]);
    const { rows: daily } = await tx.query(
      `SELECT start_date::text AS date FROM rate_rules WHERE kind = 'DAILY' AND is_active AND room_type_id = $1 AND start_date BETWEEN $2 AND $3`,
      [q.room_type_id, q.from, q.to]);

    // Demand: rooms of this type booked (or stayed) per night, plus the actual average price where nights were posted.
    const start = [addDays(q.from, -364), addDays(today, -56)].sort()[0];
    const { rows: demand } = await tx.query(
      `WITH d AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day)
       SELECT d.day::text AS date,
         (SELECT count(*) FROM reservations v WHERE v.room_type_id = $3 AND v.status IN ('PENDING','CONFIRMED','CHECKED_IN','CHECKED_OUT')
             AND v.check_in <= d.day AND v.check_out > d.day)::int AS sold,
         (SELECT round(avg(c.amount_satang)) FROM folio_charges c JOIN reservations v ON v.id = c.reservation_id
           WHERE c.category = 'ROOM' AND c.voided_at IS NULL AND c.service_date = d.day AND v.room_type_id = $3)::bigint AS adr
       FROM d`, [start, q.to, q.room_type_id]);
    const byDate = new Map(demand.map((r) => [r.date, r]));
    const occ = (d: string) => (rooms ? Math.min(1, (byDate.get(d)?.sold ?? 0) / rooms) : null);

    // Usual occupancy of each weekday over the last 8 weeks.
    const usual = new Map<number, number>();
    for (let dow = 1; dow <= 7; dow++) {
      const past = Array.from({ length: 56 }, (_, i) => addDays(today, -1 - i)).filter((d) => isoDow(d) === dow).map(occ).filter((x) => x !== null) as number[];
      if (past.length && rooms) usual.set(dow, past.reduce((a, b) => a + b, 0) / past.length);
    }

    return {
      rooms, today,
      days: price.nights.map((n) => {
        const ly = addDays(n.date, -364); // same weekday last year
        const ahead = nightsBetween(today, n.date);
        const onBooks = occ(n.date) ?? 0;
        const rec = ahead >= 0 && ahead <= 180 && rooms ? recommend(onBooks, usual.get(isoDow(n.date)) ?? null, ahead) : null;
        return {
          date: n.date, weekend: n.weekend, price: n.room, base: n.base, rule: n.rule,
          daily_override: daily.some((x) => x.date === n.date),
          stop_sell: stay.some((s) => s.stop_sell && s.start_date <= n.date && s.end_date >= n.date),
          min_stay: Math.max(0, ...stay.filter((s) => s.min_stay && s.start_date <= n.date && s.end_date >= n.date).map((s) => s.min_stay)) || null,
          sold: byDate.get(n.date)?.sold ?? 0, occupancy: occ(n.date), adr: byDate.get(n.date)?.adr ?? null,
          last_year: { date: ly, sold: byDate.get(ly)?.sold ?? 0, occupancy: occ(ly), adr: byDate.get(ly)?.adr ?? null },
          suggestion: rec && { ...rec, price: Math.round((n.room * (100 + rec.pct)) / 100 / 1000) * 1000 },
        };
      }),
    };
  });
}
