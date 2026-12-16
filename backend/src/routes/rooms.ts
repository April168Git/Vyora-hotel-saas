import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, date, idParams, notFound, satang, setClause, tenantRouter, uuid, type Ctx, type Pools } from '../http.ts';

const typeBody = z.object({
  name: z.string().trim().min(1).max(100),
  base_rate_satang: satang,
  capacity: z.number().int().min(1).max(50),
  amenities: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
  weekend_rate_satang: satang.nullable().default(null),
  base_occupancy: z.number().int().min(1).max(50).default(2),
  extra_adult_satang: satang.default(0),
  extra_child_satang: satang.default(0),
}).strict();
const TYPE_COLS = 'id, name, base_rate_satang, capacity, amenities, weekend_rate_satang, base_occupancy, extra_adult_satang, extra_child_satang';

const roomBody = z.object({
  room_type_id: uuid,
  number: z.string().trim().min(1).max(20),
  floor: z.number().int().min(-5).max(200).default(1),
}).strict();

/** One status per room, derived from reservations + housekeeping so it can never drift. $1 = today */
export const ROOM_STATUS_SQL = `
  SELECT r.id, r.number, r.floor, r.room_type_id, t.name AS room_type, t.base_rate_satang,
         r.cleanliness, r.service_status,
         CASE
           WHEN r.service_status = 'OUT_OF_SERVICE' THEN 'OUT_OF_SERVICE'
           WHEN EXISTS (SELECT 1 FROM reservations v WHERE v.room_id = r.id AND v.status = 'CHECKED_IN') THEN 'OCCUPIED'
           WHEN r.service_status = 'MAINTENANCE' THEN 'MAINTENANCE'
           WHEN r.cleanliness <> 'CLEAN' THEN 'CLEANING'
           WHEN EXISTS (SELECT 1 FROM reservations v WHERE v.room_id = r.id AND v.status IN ('PENDING','CONFIRMED')
                         AND v.check_in <= $1::date AND v.check_out > $1::date) THEN 'RESERVED'
           ELSE 'AVAILABLE'
         END AS status
    FROM rooms r JOIN room_types t ON t.id = r.room_type_id
   WHERE r.is_active`;

async function assertRoomLimit({ tx, hotelId, plan }: Ctx) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [hotelId]);
  const { rows: [{ n }] } = await tx.query('SELECT count(*)::int AS n FROM rooms WHERE is_active');
  if (plan.max_rooms !== null && n >= plan.max_rooms) throw new ApiError(403, 'PLAN_ROOM_LIMIT');
}

export function roomRoutes(app: FastifyInstance, pools: Pools) {
  const route = tenantRouter(app, pools);

  route('get', '/api/room-types', 'room:read', async ({ tx }) =>
    (await tx.query(`SELECT ${TYPE_COLS} FROM room_types ORDER BY name`)).rows);

  route('post', '/api/room-types', 'room:manage', async ({ tx, req, hotelId, audit }) => {
    const b = typeBody.parse(req.body);
    const { rows: [row] } = await tx.query(
      `INSERT INTO room_types (hotel_id, name, base_rate_satang, capacity, amenities, weekend_rate_satang, base_occupancy,
         extra_adult_satang, extra_child_satang) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [hotelId, b.name, b.base_rate_satang, b.capacity, b.amenities, b.weekend_rate_satang, b.base_occupancy, b.extra_adult_satang, b.extra_child_satang]);
    await audit('room_type.create', 'room_type', row.id, b);
    return row;
  });

  route('patch', '/api/room-types/:id', 'room:manage', async ({ tx, req, audit }) => {
    const { id } = idParams.parse(req.params);
    const s = typeBody.shape;
    const b = typeBody.extend({
      amenities: s.amenities.removeDefault(), weekend_rate_satang: s.weekend_rate_satang.removeDefault(),
      base_occupancy: s.base_occupancy.removeDefault(), extra_adult_satang: s.extra_adult_satang.removeDefault(),
      extra_child_satang: s.extra_child_satang.removeDefault(),
    }).partial().parse(req.body);
    const set = setClause(b, 2);
    const { rows } = await tx.query(`UPDATE room_types SET ${set.sql} WHERE id = $1 RETURNING id`, [id, ...set.values]);
    notFound(rows[0]);
    await audit('room_type.update', 'room_type', id, b);
    return rows[0];
  });

  route('get', '/api/rooms', 'room:read', async ({ tx, today, req }) => {
    const { inactive } = z.object({ inactive: z.literal('1').optional() }).parse(req.query);
    if (inactive) return (await tx.query('SELECT id, number, floor FROM rooms WHERE NOT is_active ORDER BY number')).rows;
    return (await tx.query(`${ROOM_STATUS_SQL} ORDER BY r.floor, r.number`, [today])).rows;
  });

  route('post', '/api/rooms', 'room:manage', async (ctx) => {
    const b = roomBody.parse(ctx.req.body);
    await assertRoomLimit(ctx);
    const { rows: [row] } = await ctx.tx.query(
      'INSERT INTO rooms (hotel_id, room_type_id, number, floor) VALUES ($1,$2,$3,$4) RETURNING id',
      [ctx.hotelId, b.room_type_id, b.number, b.floor]);
    await ctx.audit('room.create', 'room', row.id, b);
    return row;
  });

  route('patch', '/api/rooms/:id', 'room:manage', async (ctx) => {
    const { tx, req, today, audit } = ctx;
    const { id } = idParams.parse(req.params);
    const b = roomBody.extend({ floor: roomBody.shape.floor.removeDefault() }).partial().extend({
      service_status: z.enum(['IN_SERVICE', 'MAINTENANCE', 'OUT_OF_SERVICE']).optional(),
      is_active: z.boolean().optional(),
    }).strict().parse(req.body);
    const { rows: [room] } = await tx.query('SELECT is_active FROM rooms WHERE id = $1 FOR UPDATE', [id]);
    notFound(room);
    if (b.is_active === true && !room.is_active) await assertRoomLimit(ctx);
    if (b.is_active === false || (b.service_status && b.service_status !== 'IN_SERVICE')) {
      const { rowCount } = await tx.query(
        `SELECT 1 FROM reservations WHERE room_id = $1 AND (status = 'CHECKED_IN'
           OR (status IN ('PENDING','CONFIRMED') AND check_out > $2::date)) LIMIT 1`, [id, today]);
      if (rowCount) throw new ApiError(409, 'ROOM_HAS_BOOKINGS', 'Move or cancel this room\'s bookings first');
    }
    const set = setClause(b, 2);
    await tx.query(`UPDATE rooms SET ${set.sql} WHERE id = $1`, [id, ...set.values]);
    await audit('room.update', 'room', id, b);
    return { id };
  });

  route('get', '/api/rooms/:id/history', 'reservation:read', async ({ tx, req }) => {
    const { id } = idParams.parse(req.params);
    return (await tx.query(
      `SELECT v.id, v.code, v.check_in, v.check_out, v.status, g.full_name AS guest
         FROM reservations v JOIN guests g ON g.id = v.guest_id
        WHERE v.room_id = $1 ORDER BY v.check_in DESC LIMIT 100`, [id])).rows;
  });

  route('get', '/api/availability', 'reservation:read', async ({ tx, req, today }) => {
    const q = z.object({ from: date, to: date, room_type_id: uuid.optional() })
      .refine((v) => v.to > v.from, { message: 'to must be after from', path: ['to'] }).parse(req.query);
    return (await tx.query(
      `SELECT r.id, r.number, r.floor, t.id AS room_type_id, t.name AS room_type, t.base_rate_satang, t.capacity
         FROM rooms r JOIN room_types t ON t.id = r.room_type_id
        WHERE r.is_active AND r.service_status = 'IN_SERVICE'
          AND ($3::uuid IS NULL OR t.id = $3)
          AND NOT EXISTS (SELECT 1 FROM reservations v WHERE v.room_id = r.id AND (
                (v.status IN ('PENDING','CONFIRMED','CHECKED_IN')
                   AND daterange(v.check_in, v.check_out, '[)') && daterange($1::date, $2::date, '[)'))
                OR (v.status = 'CHECKED_IN' AND v.check_out <= $4::date AND $1::date <= $4::date)))  -- overstay
        ORDER BY r.floor, r.number`, [q.from, q.to, q.room_type_id ?? null, today])).rows;
  });
}
