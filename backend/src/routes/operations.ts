import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, date, idParams, notFound, satang, setClause, tenantRouter, uuid, type Pools } from '../http.ts';
import { can } from '../security.ts';
import { ROOM_STATUS_SQL } from './rooms.ts';

const guestBody = z.object({
  full_name: z.string().trim().min(1).max(150),
  phone: z.string().trim().max(30).nullable().optional(),
  email: z.string().email().max(200).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
}).strict();

export function operationRoutes(app: FastifyInstance, pools: Pools) {
  const route = tenantRouter(app, pools);

  // ----- Guests -----
  route('get', '/api/guests', 'guest:read', async ({ tx, req }) => {
    const { q } = z.object({ q: z.string().max(100).default('') }).parse(req.query);
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    return (await tx.query(
      `SELECT id, full_name, phone, email, notes FROM guests
        WHERE full_name ILIKE $1 OR phone ILIKE $1 OR email::text ILIKE $1 ORDER BY full_name LIMIT 100`, [like])).rows;
  });

  route('get', '/api/guests/:id', 'guest:read', async ({ tx, req }) => {
    const { id } = idParams.parse(req.params);
    const { rows: [guest] } = await tx.query('SELECT id, full_name, phone, email, notes FROM guests WHERE id = $1', [id]);
    notFound(guest);
    const { rows: stays } = await tx.query(
      `SELECT v.id, v.code, v.check_in, v.check_out, v.status, r.number AS room_number
         FROM reservations v LEFT JOIN rooms r ON r.id = v.room_id WHERE v.guest_id = $1 ORDER BY v.check_in DESC`, [id]);
    const { rows: services } = await tx.query(
      `SELECT c.category, c.description, c.amount_satang, c.service_date FROM folio_charges c
         JOIN reservations v ON v.id = c.reservation_id
        WHERE v.guest_id = $1 AND c.category <> 'ROOM' AND c.voided_at IS NULL ORDER BY c.service_date DESC`, [id]);
    return { ...guest, stays, services };
  });

  route('post', '/api/guests', 'guest:write', async ({ tx, req, hotelId, audit }) => {
    const b = guestBody.parse(req.body);
    const { rows: [row] } = await tx.query(
      'INSERT INTO guests (hotel_id, full_name, phone, email, notes) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [hotelId, b.full_name, b.phone ?? null, b.email ?? null, b.notes ?? null]);
    await audit('guest.create', 'guest', row.id);
    return row;
  });

  route('patch', '/api/guests/:id', 'guest:write', async ({ tx, req, audit }) => {
    const { id } = idParams.parse(req.params);
    const set = setClause(guestBody.partial().parse(req.body), 2);
    const { rows } = await tx.query(`UPDATE guests SET ${set.sql} WHERE id = $1 RETURNING id`, [id, ...set.values]);
    notFound(rows[0]);
    await audit('guest.update', 'guest', id);
    return rows[0];
  });

  // ----- Housekeeping -----
  route('get', '/api/housekeeping', 'housekeeping:read', async ({ tx }) =>
    (await tx.query(
      `SELECT k.id, k.kind, k.status, k.note, k.assignee_id, u.full_name AS assignee, r.number AS room_number, k.created_at
         FROM housekeeping_tasks k JOIN rooms r ON r.id = k.room_id LEFT JOIN users u ON u.id = k.assignee_id
        WHERE k.status <> 'INSPECTED' ORDER BY k.created_at`)).rows);

  route('post', '/api/housekeeping', 'housekeeping:read', async ({ tx, req, hotelId, audit }) => {
    const b = z.object({ room_id: uuid, kind: z.enum(['CLEANING', 'MAINTENANCE']), note: z.string().max(500).nullable().default(null) })
      .strict().parse(req.body);
    const { rows: [row] } = await tx.query(
      'INSERT INTO housekeeping_tasks (hotel_id, room_id, kind, note) VALUES ($1,$2,$3,$4) RETURNING id',
      [hotelId, b.room_id, b.kind, b.note]);
    if (b.kind === 'CLEANING') await tx.query(`UPDATE rooms SET cleanliness = 'DIRTY' WHERE id = $1`, [b.room_id]);
    await audit('housekeeping.create', 'housekeeping_task', row.id, b);
    return row;
  });

  route('patch', '/api/housekeeping/:id', 'housekeeping:work', async ({ tx, req, role, audit }) => {
    const { id } = idParams.parse(req.params);
    const b = z.object({
      status: z.enum(['IN_PROGRESS', 'DONE', 'INSPECTED']).optional(),
      assignee_id: uuid.nullable().optional(),
    }).strict().parse(req.body);
    const { rows: [task] } = await tx.query('SELECT * FROM housekeeping_tasks WHERE id = $1 FOR UPDATE', [id]);
    notFound(task);
    if (b.assignee_id !== undefined && !can(role, 'housekeeping:assign')) throw new ApiError(403, 'FORBIDDEN');
    if (b.status === 'INSPECTED' && !can(role, 'housekeeping:assign')) throw new ApiError(403, 'FORBIDDEN');
    const allowed: Record<string, string[]> = { OPEN: ['IN_PROGRESS'], IN_PROGRESS: ['DONE'], DONE: ['INSPECTED'], INSPECTED: [] };
    if (b.status && !allowed[task.status].includes(b.status)) throw new ApiError(409, 'INVALID_STATUS');

    const stamp = { IN_PROGRESS: 'started_at', DONE: 'done_at', INSPECTED: 'inspected_at' } as const;
    const set = setClause(b, 2);
    await tx.query(
      `UPDATE housekeeping_tasks SET ${set.sql}${b.status ? `, ${stamp[b.status]} = now()` : ''} WHERE id = $1`,
      [id, ...set.values]);
    if (b.status && task.kind === 'CLEANING') {
      const cleanliness = { IN_PROGRESS: 'CLEANING', DONE: 'INSPECTION', INSPECTED: 'CLEAN' }[b.status];
      await tx.query('UPDATE rooms SET cleanliness = $2 WHERE id = $1', [task.room_id, cleanliness]);
    }
    await audit('housekeeping.update', 'housekeeping_task', id, b);
    return { id };
  });

  // ----- Expenses & dashboard -----
  route('post', '/api/expenses', 'finance:read', async ({ tx, req, hotelId, userId, audit }) => {
    const b = z.object({
      category: z.string().trim().min(1).max(60), description: z.string().trim().min(1).max(300),
      amount_satang: satang.min(1), spent_on: date,
      kind: z.enum(['DIRECT', 'OVERHEAD']).default('OVERHEAD'),
    }).strict().parse(req.body);
    const { rows: [row] } = await tx.query(
      `INSERT INTO expenses (hotel_id, category, description, amount_satang, spent_on, created_by, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [hotelId, b.category, b.description, b.amount_satang, b.spent_on, userId, b.kind]);
    await audit('expense.create', 'expense', row.id, b);
    return row;
  });

  route('get', '/api/dashboard', 'dashboard:read', async ({ tx, today, role }) => {
    const { rows: rooms } = await tx.query(ROOM_STATUS_SQL, [today]);
    const count = (s: string) => rooms.filter((r) => r.status === s).length;
    const sellable = rooms.length - count('OUT_OF_SERVICE');
    const { rows: [moves] } = await tx.query(
      `SELECT count(*) FILTER (WHERE check_in = $1 AND status IN ('PENDING','CONFIRMED','CHECKED_IN','CHECKED_OUT'))::int AS arrivals,
              count(*) FILTER (WHERE (status = 'CHECKED_IN' AND check_out = $1) OR (status = 'CHECKED_OUT'
                AND (checked_out_at AT TIME ZONE (SELECT timezone FROM hotels LIMIT 1))::date = $1))::int AS departures
         FROM reservations`, [today]);
    const { rows: recent } = await tx.query(
      `SELECT v.id, v.code, v.status, v.check_in, v.check_out, g.full_name AS guest_name
         FROM reservations v JOIN guests g ON g.id = v.guest_id ORDER BY v.created_at DESC LIMIT 8`);
    const { rows: [tasks] } = await tx.query(
      `SELECT count(*) FILTER (WHERE kind = 'CLEANING')::int AS cleaning,
              count(*) FILTER (WHERE kind = 'MAINTENANCE')::int AS maintenance
         FROM housekeeping_tasks WHERE status IN ('OPEN','IN_PROGRESS','DONE')`);

    let revenue = null;
    if (can(role, 'finance:read')) {
      // "earned" = charges by service date; "received" = cash movements. Never added together.
      const { rows: [money] } = await tx.query(
        `WITH tz AS (SELECT timezone FROM hotels LIMIT 1)
         SELECT
           (SELECT coalesce(sum(amount_satang),0)::bigint FROM folio_charges WHERE voided_at IS NULL AND service_date = $1::date) AS earned_today,
           (SELECT coalesce(sum(amount_satang),0)::bigint FROM folio_charges WHERE voided_at IS NULL
              AND service_date BETWEEN date_trunc('month', $1::date)::date AND $1::date) AS earned_month,
           (SELECT coalesce(sum(CASE WHEN kind = 'REFUND' THEN -amount_satang ELSE amount_satang END),0)::bigint
              FROM folio_payments, tz WHERE (received_at AT TIME ZONE tz.timezone)::date = $1::date) AS received_today`, [today]);
      revenue = money;
    }
    // Last 7 days for the chart. Money only for roles allowed to see it.
    const { rows: series } = await tx.query(
      `WITH tz AS (SELECT timezone FROM hotels LIMIT 1),
            d AS (SELECT generate_series($1::date - 6, $1::date, interval '1 day')::date AS day)
       SELECT to_char(d.day,'YYYY-MM-DD') AS date,
         (SELECT count(*)::int FROM folio_charges c WHERE c.category = 'ROOM' AND c.voided_at IS NULL AND c.service_date = d.day) AS room_nights,
         (SELECT coalesce(sum(amount_satang),0)::bigint FROM folio_charges c WHERE c.voided_at IS NULL AND c.service_date = d.day) AS earned,
         (SELECT coalesce(sum(CASE WHEN kind = 'REFUND' THEN -amount_satang ELSE amount_satang END),0)::bigint
            FROM folio_payments p, tz WHERE (p.received_at AT TIME ZONE tz.timezone)::date = d.day) AS received
       FROM d ORDER BY d.day`, [today]);
    const money_ok = can(role, 'finance:read');
    return {
      series: series.map((s) => (money_ok ? s : { date: s.date, room_nights: s.room_nights })),
      date: today,
      rooms: {
        total: rooms.length, available: count('AVAILABLE'), occupied: count('OCCUPIED'), reserved: count('RESERVED'),
        cleaning: count('CLEANING'), maintenance: count('MAINTENANCE'), out_of_service: count('OUT_OF_SERVICE'),
      },
      occupancy_rate: sellable ? Math.round((count('OCCUPIED') / sellable) * 1000) / 10 : 0,
      arrivals_today: moves.arrivals, departures_today: moves.departures,
      open_tasks: tasks, recent_reservations: recent, revenue,
    };
  });
}
