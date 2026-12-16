import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, date, satang, tenantRouter, uuid, type Ctx, type Pools } from '../http.ts';
import { addDays } from '../rates.ts';

const TRANSFER = ['BANK_TRANSFER', 'PROMPTPAY'];
const signed = (p: { kind: string; amount_satang: number }) => (p.kind === 'REFUND' ? -p.amount_satang : p.amount_satang);

/** Everything a night auditor checks for one business date. All figures come straight from the ledger. */
export async function nightAudit({ tx }: Ctx, day: string) {
  const local = `(SELECT timezone FROM hotels LIMIT 1)`;
  const [revenue, rooms, payments, arrivals, departures, inHouse, unpaid, voids, expenses, staff] = await Promise.all([
    tx.query(`SELECT category, count(*)::int AS items, sum(amount_satang)::bigint AS amount FROM folio_charges
               WHERE voided_at IS NULL AND service_date = $1 GROUP BY 1 ORDER BY 3 DESC`, [day]),
    tx.query(`SELECT (SELECT count(*) FROM rooms WHERE is_active AND service_status <> 'OUT_OF_SERVICE')::int AS available,
                     (SELECT count(*) FROM folio_charges WHERE category = 'ROOM' AND voided_at IS NULL AND service_date = $1)::int AS sold,
                     (SELECT coalesce(sum(amount_satang), 0) FROM folio_charges WHERE category = 'ROOM' AND voided_at IS NULL AND service_date = $1)::bigint AS room_revenue`, [day]),
    tx.query(`SELECT p.id, p.kind, p.method, p.amount_satang, p.reference, p.received_at, v.id AS reservation_id, v.code,
                     g.full_name AS guest, u.full_name AS staff
                FROM folio_payments p JOIN reservations v ON v.id = p.reservation_id JOIN guests g ON g.id = v.guest_id
                LEFT JOIN users u ON u.id = p.received_by
               WHERE p.business_date = $1 ORDER BY p.received_at`, [day]),
    tx.query(`SELECT v.id, v.code, v.status, v.check_in, v.check_out, g.full_name AS guest, r.number AS room
                FROM reservations v JOIN guests g ON g.id = v.guest_id LEFT JOIN rooms r ON r.id = v.room_id
               WHERE v.status IN ('PENDING','CONFIRMED') AND v.check_in <= $1 ORDER BY v.check_in`, [day]),
    tx.query(`SELECT v.id, v.code, v.check_in, v.check_out, g.full_name AS guest, r.number AS room
                FROM reservations v JOIN guests g ON g.id = v.guest_id LEFT JOIN rooms r ON r.id = v.room_id
               WHERE v.status = 'CHECKED_IN' AND v.check_out <= $1 ORDER BY v.check_out`, [day]),
    tx.query(`SELECT count(*)::int AS n FROM reservations WHERE status = 'CHECKED_IN'`),
    // Balance = posted charges (+ VAT when it is added on top) - money received.
    tx.query(`WITH ch AS (SELECT reservation_id, sum(amount_satang) AS s FROM folio_charges WHERE voided_at IS NULL GROUP BY 1),
                   pay AS (SELECT reservation_id, sum(CASE WHEN kind = 'REFUND' THEN -amount_satang ELSE amount_satang END) AS s FROM folio_payments GROUP BY 1),
                   b AS (SELECT v.id, v.code, v.status, v.check_out, g.full_name AS guest, r.number AS room,
                                coalesce(ch.s, 0) + CASE WHEN v.vat_mode = 'ADDED' THEN round(coalesce(ch.s, 0) * v.vat_rate_bp / 10000.0) ELSE 0 END
                                  - coalesce(pay.s, 0) AS balance
                           FROM reservations v JOIN guests g ON g.id = v.guest_id LEFT JOIN rooms r ON r.id = v.room_id
                           LEFT JOIN ch ON ch.reservation_id = v.id LEFT JOIN pay ON pay.reservation_id = v.id
                          WHERE v.status IN ('CHECKED_IN','CHECKED_OUT'))
              SELECT id, code, status, check_out, guest, room, balance::bigint FROM b WHERE balance <> 0 ORDER BY status, check_out`),
    tx.query(`SELECT c.description, c.amount_satang, c.service_date, v.code, v.id AS reservation_id FROM folio_charges c
                JOIN reservations v ON v.id = c.reservation_id
               WHERE c.voided_at IS NOT NULL AND (c.voided_at AT TIME ZONE ${local})::date = $1`, [day]),
    tx.query(`SELECT category, description, amount_satang, kind FROM expenses WHERE spent_on = $1 ORDER BY amount_satang DESC`, [day]),
    tx.query(`SELECT u.id, u.full_name, count(*)::int AS actions FROM audit_logs a JOIN users u ON u.id = a.actor_user_id
               WHERE (a.created_at AT TIME ZONE ${local})::date = $1 GROUP BY 1, 2 ORDER BY 3 DESC`, [day]),
  ]);

  const methods = new Map<string, { method: string; received: number; refunded: number; net: number }>();
  for (const p of payments.rows) {
    const m = methods.get(p.method) ?? { method: p.method, received: 0, refunded: 0, net: 0 };
    if (p.kind === 'REFUND') m.refunded += p.amount_satang; else m.received += p.amount_satang;
    m.net += signed(p);
    methods.set(p.method, m);
  }
  const net = (list: string[]) => payments.rows.filter((p) => list.includes(p.method)).reduce((s, p) => s + signed(p), 0);
  const r = rooms.rows[0];
  return {
    date: day,
    revenue: { by_category: revenue.rows, total: revenue.rows.reduce((s, x) => s + Number(x.amount), 0) },
    rooms: { ...r, in_house: inHouse.rows[0].n, occupancy: r.available ? r.sold / r.available : null, adr: r.sold ? Math.round(r.room_revenue / r.sold) : null },
    money: {
      by_method: [...methods.values()], cash: net(['CASH']), transfer: net(TRANSFER), gateway: net(['GATEWAY']),
      total: payments.rows.reduce((s, p) => s + signed(p), 0),
      deposits: payments.rows.filter((p) => p.kind === 'DEPOSIT').reduce((s, p) => s + p.amount_satang, 0),
    },
    payments: payments.rows,
    blocking: { arrivals: arrivals.rows, departures: departures.rows },
    unpaid: { checked_out: unpaid.rows.filter((x) => x.status === 'CHECKED_OUT' && x.balance > 0),
              in_house: unpaid.rows.filter((x) => x.status === 'CHECKED_IN' && x.balance > 0),
              overpaid: unpaid.rows.filter((x) => x.balance < 0) },
    voids: voids.rows, expenses: expenses.rows, staff: staff.rows,
  };
}

export function auditRoutes(app: FastifyInstance, pools: Pools) {
  const route = tenantRouter(app, pools);
  const nextOpen = (ctx: Ctx) => (ctx.closedThrough ? addDays(ctx.closedThrough, 1) : ctx.today);

  route('get', '/api/night-audit', 'audit:read', async (ctx) => {
    const { date: asked } = z.object({ date: date.optional() }).parse(ctx.req.query);
    const next = nextOpen(ctx);
    const day = asked ?? (next > ctx.today ? ctx.closedThrough! : next);
    const { rows: [closed] } = await ctx.tx.query(
      `SELECT d.closed_at, d.cash_expected, d.cash_counted, d.note, u.full_name AS closed_by FROM day_closes d
         JOIN users u ON u.id = d.closed_by WHERE d.business_date = $1`, [day]);
    const report = await nightAudit(ctx, day);
    return {
      ...report, today: ctx.today, closed_through: ctx.closedThrough, next_open: next,
      closed: closed ?? null, can_close: !closed && day === next && day <= ctx.today,
    };
  });

  route('post', '/api/night-audit/close', 'audit:close', async (ctx) => {
    const b = z.object({ date, cash_counted: satang, note: z.string().max(500).nullable().default(null) }).strict().parse(ctx.req.body);
    // Serialise closings and re-read the closed date under the lock.
    const { rows: [h] } = await ctx.tx.query('SELECT closed_through::text FROM hotels FOR UPDATE');
    const next = h.closed_through ? addDays(h.closed_through, 1) : ctx.today;
    if (b.date > ctx.today) throw new ApiError(422, 'CANNOT_CLOSE_FUTURE');
    if (b.date !== next) throw new ApiError(409, 'CLOSE_IN_ORDER', `Next day to close is ${next}`);
    const report = await nightAudit(ctx, b.date);
    if (report.blocking.arrivals.length || report.blocking.departures.length) {
      throw new ApiError(409, 'AUDIT_BLOCKED', 'Handle pending arrivals and departures first');
    }
    await ctx.tx.query(
      `INSERT INTO day_closes (hotel_id, business_date, closed_by, cash_expected, cash_counted, note, report) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ctx.hotelId, b.date, ctx.userId, report.money.cash, b.cash_counted, b.note, report]);
    await ctx.tx.query('UPDATE hotels SET closed_through = $1', [b.date]);
    await ctx.audit('audit.close_day', 'business_date', b.date, { cash_expected: report.money.cash, cash_counted: b.cash_counted, note: b.note });
    return { date: b.date, cash_variance: b.cash_counted - report.money.cash };
  });

  route('get', '/api/night-audit/history', 'audit:read', async ({ tx }) =>
    (await tx.query(
      `SELECT d.business_date::text AS date, d.closed_at, d.cash_expected, d.cash_counted, d.note, u.full_name AS closed_by,
              (d.report->'revenue'->>'total')::bigint AS revenue, (d.report->'money'->>'total')::bigint AS received
         FROM day_closes d JOIN users u ON u.id = d.closed_by ORDER BY d.business_date DESC LIMIT 120`)).rows);

  route('get', '/api/night-audit/history/:date', 'audit:read', async ({ tx, req }) => {
    const { date: day } = z.object({ date }).parse(req.params);
    const { rows: [d] } = await tx.query(
      `SELECT d.report, d.closed_at, d.cash_expected, d.cash_counted, d.note, u.full_name AS closed_by
         FROM day_closes d JOIN users u ON u.id = d.closed_by WHERE d.business_date = $1`, [day]);
    if (!d) throw new ApiError(404, 'NOT_FOUND');
    return d;
  });

  route('get', '/api/audit-logs', 'audit:read', async ({ tx, req }) => {
    const q = z.object({
      from: date, to: date, user_id: uuid.optional(), q: z.string().max(60).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(200),
    }).parse(req.query);
    const like = q.q ? `%${q.q.replace(/[\\%_]/g, '\\$&')}%` : null;
    return (await tx.query(
      `SELECT a.id, a.created_at, a.action, a.entity, a.entity_id, a.detail, u.id AS user_id, u.full_name AS user_name,
              CASE WHEN a.entity = 'reservation' THEN (SELECT code FROM reservations WHERE id::text = a.entity_id) END AS code
         FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id, (SELECT timezone FROM hotels LIMIT 1) h
        WHERE (a.created_at AT TIME ZONE h.timezone)::date BETWEEN $1 AND $2
          AND ($3::uuid IS NULL OR a.actor_user_id = $3)
          AND ($4::text IS NULL OR a.action ILIKE $4 OR a.detail::text ILIKE $4)
        ORDER BY a.created_at DESC LIMIT $5`, [q.from, q.to, q.user_id ?? null, like, q.limit])).rows;
  });
}
