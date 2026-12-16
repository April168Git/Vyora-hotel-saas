import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, date, tenantRouter, type Ctx, type Pools } from '../http.ts';

const DAY = 86_400_000;
const shift = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
const span = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / DAY + 1;

export function requireFeature(ctx: Ctx, feature: string) {
  // Trials get every feature so hotels can try what they would buy.
  if (ctx.plan.status !== 'TRIAL' && !ctx.plan.features.includes(feature)) throw new ApiError(403, 'PLAN_FEATURE', feature);
}

// VAT inside a charge depends on the rate captured on its booking.
const VAT_IN = `CASE WHEN v.vat_mode = 'INCLUDED' THEN round(c.amount_satang * v.vat_rate_bp::numeric / (10000 + v.vat_rate_bp)) ELSE 0 END`;
const VAT_ADDED = `CASE WHEN v.vat_mode = 'ADDED' THEN round(c.amount_satang * v.vat_rate_bp::numeric / 10000) ELSE 0 END`;
const NET = `(c.amount_satang - ${VAT_IN})`;

/** One row per local date. Every money figure excludes VAT. $1 from, $2 to. */
const DAILY = `
WITH tz AS (SELECT timezone FROM hotels LIMIT 1),
days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day),
charges AS (
  SELECT c.service_date AS day,
         count(*) FILTER (WHERE c.category = 'ROOM') AS room_nights,
         sum(${NET}) FILTER (WHERE c.category = 'ROOM') AS room_rev,
         sum(${NET}) FILTER (WHERE c.category <> 'ROOM') AS extra_rev,
         sum(${VAT_IN} + ${VAT_ADDED}) AS vat
    FROM folio_charges c JOIN reservations v ON v.id = c.reservation_id
   WHERE c.voided_at IS NULL AND c.service_date BETWEEN $1 AND $2 GROUP BY 1),
cash AS (
  SELECT (p.received_at AT TIME ZONE tz.timezone)::date AS day,
         sum(CASE WHEN p.kind = 'REFUND' THEN -p.amount_satang ELSE p.amount_satang END) AS received
    FROM folio_payments p, tz WHERE (p.received_at AT TIME ZONE tz.timezone)::date BETWEEN $1 AND $2 GROUP BY 1),
spend AS (
  SELECT spent_on AS day, sum(amount_satang) FILTER (WHERE kind = 'DIRECT') AS direct_cost,
         sum(amount_satang) FILTER (WHERE kind = 'OVERHEAD') AS overhead
    FROM expenses WHERE spent_on BETWEEN $1 AND $2 GROUP BY 1),
booked AS (
  SELECT (v.created_at AT TIME ZONE tz.timezone)::date AS day, count(*) AS bookings,
         count(*) FILTER (WHERE v.status = 'CANCELLED') AS cancellations
    FROM reservations v, tz WHERE (v.created_at AT TIME ZONE tz.timezone)::date BETWEEN $1 AND $2 GROUP BY 1)
SELECT to_char(d.day, 'YYYY-MM-DD') AS date, extract(isodow FROM d.day)::int AS dow,
       coalesce(c.room_nights, 0)::int AS room_nights, coalesce(c.room_rev, 0)::bigint AS room_rev,
       coalesce(c.extra_rev, 0)::bigint AS extra_rev, coalesce(c.vat, 0)::bigint AS vat,
       coalesce(m.received, 0)::bigint AS received,
       coalesce(s.direct_cost, 0)::bigint AS direct_cost, coalesce(s.overhead, 0)::bigint AS overhead,
       coalesce(b.bookings, 0)::int AS bookings, coalesce(b.cancellations, 0)::int AS cancellations
  FROM days d LEFT JOIN charges c USING (day) LEFT JOIN cash m USING (day) LEFT JOIN spend s USING (day) LEFT JOIN booked b USING (day)
 ORDER BY d.day`;

type Day = Record<'room_nights' | 'room_rev' | 'extra_rev' | 'vat' | 'received' | 'direct_cost' | 'overhead' | 'bookings' | 'cancellations', number>
  & { date: string; dow: number };

const sum = (rows: Day[], k: keyof Day) => rows.reduce((s, r) => s + (r[k] as number), 0);
const ratio = (a: number, b: number) => (b ? a / b : null);

async function stays(ctx: Ctx, from: string, to: string) {
  const { rows: [r] } = await ctx.tx.query(
    `WITH tz AS (SELECT timezone FROM hotels LIMIT 1),
     made AS (SELECT v.* FROM reservations v, tz WHERE (v.created_at AT TIME ZONE tz.timezone)::date BETWEEN $1 AND $2)
     SELECT (SELECT count(*) FROM made)::int AS bookings,
            (SELECT count(*) FROM made WHERE status = 'CANCELLED')::int AS cancellations,
            (SELECT count(*) FROM made WHERE channel = 'WALK_IN')::int AS walk_ins,
            (SELECT count(*) FROM made WHERE status IN ('CHECKED_IN','CHECKED_OUT'))::int AS stayed,
            (SELECT count(*) FROM made WHERE status IN ('PENDING','CONFIRMED'))::int AS upcoming,
            (SELECT avg(check_in - (created_at AT TIME ZONE tz.timezone)::date) FROM made, tz WHERE channel <> 'WALK_IN')::float AS lead_days,
            (SELECT avg(check_out - check_in) FROM reservations WHERE status = 'CHECKED_OUT' AND check_out BETWEEN $1 AND $2)::float AS alos,
            (SELECT count(DISTINCT v.guest_id) FROM folio_charges c JOIN reservations v ON v.id = c.reservation_id
              WHERE c.voided_at IS NULL AND c.service_date BETWEEN $1 AND $2)::int AS guests`, [from, to]);
  return r;
}

async function summary(ctx: Ctx, from: string, to: string, rooms: number) {
  const { rows } = await ctx.tx.query<Day>(DAILY, [from, to]);
  const s = await stays(ctx, from, to);
  const available = rooms * rows.length;
  const roomRev = sum(rows, 'room_rev'), revenue = roomRev + sum(rows, 'extra_rev');
  const nights = sum(rows, 'room_nights');
  const direct = sum(rows, 'direct_cost'), overhead = sum(rows, 'overhead');
  const kpi = {
    revenue, room_revenue: roomRev, extra_revenue: sum(rows, 'extra_rev'), vat: sum(rows, 'vat'),
    received: sum(rows, 'received'), direct_cost: direct, overhead, expenses: direct + overhead,
    gross_profit: revenue - direct, net_profit: revenue - direct - overhead, cash_flow: sum(rows, 'received') - direct - overhead,
    room_nights: nights, available_room_nights: available,
    occupancy: ratio(nights, available), adr: ratio(roomRev, nights), revpar: ratio(roomRev, available),
    alos: s.alos, bookings: s.bookings, cancellations: s.cancellations, walk_ins: s.walk_ins, upcoming: s.upcoming,
    cancellation_rate: ratio(s.cancellations, s.bookings), conversion_rate: ratio(s.stayed, s.bookings - s.upcoming),
    lead_days: s.lead_days, guests: s.guests, revenue_per_guest: ratio(revenue, s.guests),
  };
  return { rows, kpi };
}

export function analyticsRoutes(app: FastifyInstance, pools: Pools) {
  const route = tenantRouter(app, pools);

  route('get', '/api/analytics', 'analytics:read', async (ctx) => {
    requireFeature(ctx, 'analytics');
    const q = z.object({ from: date, to: date }).parse(ctx.req.query);
    const days = span(q.from, q.to);
    if (days < 1 || days > 1100) throw new ApiError(422, 'RANGE_INVALID');
    // Rooms that can be sold. Uses today's room list; past room changes are not tracked.
    const { rows: [{ rooms }] } = await ctx.tx.query(
      `SELECT count(*)::int AS rooms FROM rooms WHERE is_active AND service_status <> 'OUT_OF_SERVICE'`);
    const current = await summary(ctx, q.from, q.to, rooms);
    const previous = await summary(ctx, shift(q.from, -days), shift(q.from, -1), rooms);

    const breakdown = async (sql: string) => (await ctx.tx.query(sql, [q.from, q.to])).rows;
    const [byRoomType, byChannel, byCategory, byMethod, expensesByCategory, bookingChannels, bookingHours] = await Promise.all([
      breakdown(`SELECT t.name AS label, sum(${NET})::bigint AS value, count(*)::int AS nights
                   FROM folio_charges c JOIN reservations v ON v.id = c.reservation_id JOIN room_types t ON t.id = v.room_type_id
                  WHERE c.category = 'ROOM' AND c.voided_at IS NULL AND c.service_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`),
      breakdown(`SELECT v.channel AS label, sum(${NET})::bigint AS value
                   FROM folio_charges c JOIN reservations v ON v.id = c.reservation_id
                  WHERE c.voided_at IS NULL AND c.service_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`),
      breakdown(`SELECT c.category AS label, sum(${NET})::bigint AS value
                   FROM folio_charges c JOIN reservations v ON v.id = c.reservation_id
                  WHERE c.category <> 'ROOM' AND c.voided_at IS NULL AND c.service_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`),
      breakdown(`SELECT p.method AS label, sum(CASE WHEN p.kind = 'REFUND' THEN -p.amount_satang ELSE p.amount_satang END)::bigint AS value
                   FROM folio_payments p, (SELECT timezone FROM hotels LIMIT 1) h
                  WHERE (p.received_at AT TIME ZONE h.timezone)::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`),
      breakdown(`SELECT category AS label, kind, sum(amount_satang)::bigint AS value FROM expenses
                  WHERE spent_on BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 3 DESC`),
      breakdown(`SELECT v.channel AS label, count(*)::int AS value FROM reservations v, (SELECT timezone FROM hotels LIMIT 1) h
                  WHERE (v.created_at AT TIME ZONE h.timezone)::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`),
      breakdown(`SELECT extract(hour FROM v.created_at AT TIME ZONE h.timezone)::int AS hour, count(*)::int AS value
                   FROM reservations v, (SELECT timezone FROM hotels LIMIT 1) h
                  WHERE (v.created_at AT TIME ZONE h.timezone)::date BETWEEN $1 AND $2 AND v.channel <> 'WALK_IN' GROUP BY 1 ORDER BY 1`),
    ]);

    // Occupancy per weekday (1 = Monday) to find the strong and weak days.
    const weekdays = [1, 2, 3, 4, 5, 6, 7].map((dow) => {
      const days = current.rows.filter((r) => r.dow === dow);
      return { dow, occupancy: ratio(sum(days, 'room_nights'), rooms * days.length) };
    });

    return {
      from: q.from, to: q.to, rooms,
      previous: { from: shift(q.from, -days), to: shift(q.from, -1), kpi: previous.kpi },
      kpi: current.kpi, daily: current.rows, weekdays,
      revenue_by_room_type: byRoomType, revenue_by_channel: byChannel, revenue_by_category: byCategory,
      received_by_method: byMethod, expenses_by_category: expensesByCategory,
      bookings_by_channel: bookingChannels, bookings_by_hour: bookingHours,
    };
  });
}
