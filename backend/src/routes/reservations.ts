import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ApiError, date, idParams, notFound, satang, setClause, tenantRouter, uuid, type Ctx, type Pools } from '../http.ts';
import { can } from '../security.ts';
import { addDays, enforce, nightsBetween, quote } from '../rates.ts';

const createBody = z.object({
  guest_id: uuid,
  room_type_id: uuid,
  room_id: uuid.nullable().default(null),
  check_in: date,
  check_out: date,
  adults: z.number().int().min(1).max(50).default(1),
  children: z.number().int().min(0).max(50).default(0),
  nightly_rate_satang: satang.optional(),
  discount_satang: satang.default(0),
  channel: z.enum(['WALK_IN', 'PHONE', 'WEBSITE', 'OTA', 'LINE', 'FACEBOOK', 'OTHER']),
  notes: z.string().max(2000).nullable().default(null),
  walk_in: z.boolean().default(false),   // create and check in in one transaction
  override_restrictions: z.boolean().default(false),
  extras: z.array(z.object({ item_id: uuid, quantity: z.number().int().min(1).max(50), note: z.string().max(200).nullable().default(null) }).strict())
    .max(20).default([]),
}).strict();

const updateBody = z.object({
  room_type_id: uuid, room_id: uuid.nullable(), check_in: date, check_out: date,
  adults: z.number().int().min(1).max(50), children: z.number().int().min(0).max(50),
  nightly_rate_satang: satang, discount_satang: satang, notes: z.string().max(2000).nullable(),
  override_restrictions: z.boolean(),
}).partial().strict();

const paymentBody = z.object({
  kind: z.enum(['DEPOSIT', 'PAYMENT', 'REFUND']),
  method: z.enum(['CASH', 'BANK_TRANSFER', 'PROMPTPAY', 'GATEWAY']),
  amount_satang: satang.min(1),
  reference: z.string().max(200).nullable().default(null),
}).strict();

const MAX_NIGHTS = 365;
const total = (r: number[]) => r.reduce((a, b) => a + b, 0);
const fill = (rate: number, n: number) => Array.from({ length: n }, () => rate);
/** Agreed price of each night. Bookings made before per-night pricing fall back to one flat rate. */
export const ratesOf = (v: any): number[] =>
  v.night_rates?.map(Number) ?? fill(v.nightly_rate_satang, nightsBetween(v.check_in, v.check_out));
const avg = (r: number[]) => (r.length ? Math.round(total(r) / r.length) : 0);
const extraAmount = (x: any, nights: number) => x.quantity * x.unit_satang * (x.charge_per === 'NIGHT' ? nights : 1);

function assertStay(checkIn: string, checkOut: string) {
  const n = nightsBetween(checkIn, checkOut);
  if (n < 1) throw new ApiError(422, 'CHECK_OUT_MUST_BE_AFTER_CHECK_IN');
  if (n > MAX_NIGHTS) throw new ApiError(422, 'STAY_TOO_LONG');
}

async function lockReservation({ tx }: Ctx, id: string) {
  return notFound((await tx.query('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [id])).rows[0]);
}

/** Room must exist, be sellable, match the type and fit the party. */
async function assertRoomFits({ tx }: Ctx, v: { room_id: string | null; room_type_id: string; adults: number; children: number }) {
  const { rows: [type] } = await tx.query('SELECT base_rate_satang, capacity FROM room_types WHERE id = $1', [v.room_type_id]);
  if (!type) throw new ApiError(422, 'INVALID_REFERENCE');
  if (v.adults + v.children > type.capacity) throw new ApiError(422, 'OVER_CAPACITY');
  if (v.room_id) {
    const { rows: [room] } = await tx.query('SELECT room_type_id, is_active, service_status FROM rooms WHERE id = $1', [v.room_id]);
    if (!room || !room.is_active || room.service_status !== 'IN_SERVICE') throw new ApiError(409, 'ROOM_NOT_SELLABLE');
    if (room.room_type_id !== v.room_type_id) throw new ApiError(422, 'ROOM_TYPE_MISMATCH');
  }
  return type as { base_rate_satang: number };
}

/** Posts one room-night charge per night from `from`. Discount is split across the nights given. */
async function postNights(ctx: Ctx, id: string, from: string, rates: number[], discount = 0) {
  const n = rates.length;
  for (let i = 0; i < n; i++) {
    const share = Math.floor(discount / n) + (i < discount % n ? 1 : 0);
    const night = addDays(from, i);
    await ctx.tx.query(
      `INSERT INTO folio_charges (hotel_id, reservation_id, category, description, amount_satang, service_date, created_by)
       VALUES ($1,$2,'ROOM',$3,$4,$5,$6)`,
      [ctx.hotelId, id, `Room night ${night}`, rates[i] - share, night, ctx.userId]);
  }
}

/** Charges an extra request to the folio and hands it to housekeeping. Per-night items count the remaining nights. */
async function postExtra(ctx: Ctx, v: any, x: any) {
  const from = v.check_in > ctx.today ? v.check_in : ctx.today;
  const amount = extraAmount(x, Math.max(1, nightsBetween(from, v.check_out)));
  let chargeId = null;
  if (amount > 0) {
    chargeId = (await ctx.tx.query(
      `INSERT INTO folio_charges (hotel_id, reservation_id, category, description, amount_satang, service_date, created_by)
       VALUES ($1,$2,'EXTRA',$3,$4,$5,$6) RETURNING id`,
      [ctx.hotelId, v.id, `${x.name} ×${x.quantity}`, amount, ctx.postingDate, ctx.userId])).rows[0].id;
  }
  await ctx.tx.query(`UPDATE reservation_extras SET status = 'POSTED', charge_id = $2 WHERE id = $1`, [x.id, chargeId]);
  if (v.room_id) {
    await ctx.tx.query(`INSERT INTO housekeeping_tasks (hotel_id, room_id, kind, note) VALUES ($1,$2,'REQUEST',$3)`,
      [ctx.hotelId, v.room_id, `${x.name} ×${x.quantity}${x.note ? ` · ${x.note}` : ''}`]);
  }
}

async function addExtra(ctx: Ctx, v: any, e: { item_id: string; quantity: number; note: string | null }) {
  const { rows: [item] } = await ctx.tx.query('SELECT * FROM extra_items WHERE id = $1 AND is_active', [e.item_id]);
  if (!item) throw new ApiError(422, 'INVALID_REFERENCE');
  if (e.quantity > item.max_qty) throw new ApiError(422, 'TOO_MANY', `${item.name} สูงสุด ${item.max_qty}`);
  const { rows: [x] } = await ctx.tx.query(
    `INSERT INTO reservation_extras (hotel_id, reservation_id, item_id, name, quantity, unit_satang, charge_per, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [ctx.hotelId, v.id, item.id, item.name, e.quantity, item.price_satang, item.charge_per, e.note, ctx.userId]);
  if (v.status === 'CHECKED_IN') await postExtra(ctx, v, x);
  return x;
}

/** Override only counts for roles allowed to break stop sell / minimum stay. */
const overrideOk = (ctx: Ctx, asked?: boolean) => !!asked && can(ctx.role, 'restriction:override');

async function checkIn(ctx: Ctx, id: string) {
  const v = await lockReservation(ctx, id);
  if (!['PENDING', 'CONFIRMED'].includes(v.status)) throw new ApiError(409, 'INVALID_STATUS');
  if (ctx.today < v.check_in || ctx.today >= v.check_out) throw new ApiError(409, 'NOT_ARRIVAL_DATE');
  if (!v.room_id) throw new ApiError(409, 'ASSIGN_ROOM_FIRST');
  const { rows: [room] } = await ctx.tx.query('SELECT cleanliness, service_status FROM rooms WHERE id = $1 FOR UPDATE', [v.room_id]);
  if (room.service_status !== 'IN_SERVICE') throw new ApiError(409, 'ROOM_NOT_SELLABLE');
  if (room.cleanliness !== 'CLEAN') throw new ApiError(409, 'ROOM_NOT_CLEAN');
  const { rowCount } = await ctx.tx.query(`SELECT 1 FROM reservations WHERE room_id = $1 AND status = 'CHECKED_IN'`, [v.room_id]);
  if (rowCount) throw new ApiError(409, 'ROOM_OCCUPIED');
  await ctx.tx.query(`UPDATE reservations SET status = 'CHECKED_IN', checked_in_at = now() WHERE id = $1`, [id]);
  await postNights(ctx, id, v.check_in, ratesOf(v), v.discount_satang);
  const { rows: pending } = await ctx.tx.query(`SELECT * FROM reservation_extras WHERE reservation_id = $1 AND status = 'REQUESTED'`, [id]);
  for (const x of pending) await postExtra(ctx, v, x);
  await ctx.audit('reservation.check_in', 'reservation', id);
}

export async function folio({ tx }: Ctx, id: string) {
  const { rows: [reservation] } = await tx.query(
    `SELECT v.*, g.full_name AS guest_name, g.phone AS guest_phone, r.number AS room_number
       FROM reservations v JOIN guests g ON g.id = v.guest_id LEFT JOIN rooms r ON r.id = v.room_id
      WHERE v.id = $1`, [id]);
  notFound(reservation);
  const { rows: charges } = await tx.query(
    `SELECT id, category, description, amount_satang, service_date FROM folio_charges
      WHERE reservation_id = $1 AND voided_at IS NULL ORDER BY service_date, created_at`, [id]);
  const { rows: payments } = await tx.query(
    `SELECT id, kind, method, amount_satang, reference, received_at FROM folio_payments
      WHERE reservation_id = $1 ORDER BY received_at`, [id]);
  const { rows: extras } = await tx.query(
    `SELECT id, name, quantity, unit_satang, charge_per, status, note, created_at FROM reservation_extras
      WHERE reservation_id = $1 ORDER BY created_at`, [id]);
  const charged = charges.reduce((s, c) => s + c.amount_satang, 0);
  const paid = payments.reduce((s, p) => s + (p.kind === 'REFUND' ? -p.amount_satang : p.amount_satang), 0);
  // Before check-in nothing is posted yet, so quote the agreed nights and requested extras.
  const booked = ['PENDING', 'CONFIRMED'].includes(reservation.status);
  const nights = ratesOf(reservation);
  const extrasQuoted = booked
    ? extras.filter((x) => x.status === 'REQUESTED').reduce((s, x) => s + extraAmount(x, nights.length), 0) : 0;
  const quoted = booked ? total(nights) - reservation.discount_satang + extrasQuoted : 0;
  // VAT uses the rate captured on the booking. INCLUDED = already inside the prices; ADDED = on top.
  const subtotal = charged + quoted;
  const rate = reservation.vat_rate_bp;
  const added = reservation.vat_mode === 'ADDED';
  const vat = Math.round((subtotal * rate) / (added ? 10_000 : 10_000 + rate));
  const grand = added ? subtotal + vat : subtotal;
  return {
    reservation: { ...reservation, night_rates: nights }, charges, payments, extras, subtotal_satang: subtotal, vat_satang: vat,
    total_satang: grand, paid_satang: paid, balance_satang: grand - paid,
  };
}

/** Typing a price or a discount by hand changes what the guest owes: managers and owners only. */
function assertPriceAuthority(ctx: Ctx, changesPrice: boolean) {
  if (changesPrice && !can(ctx.role, 'rates:manage')) throw new ApiError(403, 'PRICE_NEEDS_MANAGER');
}

export function reservationRoutes(app: FastifyInstance, pools: Pools) {
  const route = tenantRouter(app, pools);

  route('get', '/api/reservations', 'reservation:read', async ({ tx, req }) => {
    const q = z.object({
      q: z.string().max(100).optional(),
      status: z.enum(['PENDING', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'NO_SHOW']).optional(),
      from: date.optional(), to: date.optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const like = q.q ? `%${q.q.replace(/[\\%_]/g, '\\$&')}%` : null;
    return (await tx.query(
      `SELECT v.id, v.code, v.status, v.check_in, v.check_out, v.channel, v.room_id, r.number AS room_number,
              g.full_name AS guest_name, t.name AS room_type, v.nightly_rate_satang, v.discount_satang
         FROM reservations v JOIN guests g ON g.id = v.guest_id JOIN room_types t ON t.id = v.room_type_id
         LEFT JOIN rooms r ON r.id = v.room_id
        WHERE ($1::text IS NULL OR v.code ILIKE $1 OR g.full_name ILIKE $1 OR g.phone ILIKE $1 OR r.number ILIKE $1)
          AND ($2::text IS NULL OR v.status = $2)
          AND ($3::date IS NULL OR v.check_out > $3)
          AND ($4::date IS NULL OR v.check_in < $4)
        ORDER BY v.check_in DESC, v.created_at DESC LIMIT $5 OFFSET $6`,
      [like, q.status ?? null, q.from ?? null, q.to ?? null, q.limit, q.offset])).rows;
  });

  route('post', '/api/reservations', 'reservation:write', async (ctx) => {
    const b = createBody.parse(ctx.req.body);
    assertStay(b.check_in, b.check_out);
    if (b.walk_in ? b.check_in !== ctx.today : b.check_in < ctx.today) throw new ApiError(422, 'INVALID_CHECK_IN_DATE');
    await assertRoomFits(ctx, b);
    const q = await quote(ctx.tx, b);
    const override = overrideOk(ctx, b.override_restrictions);
    enforce(q.violations, override);
    const manual = b.nightly_rate_satang !== undefined;
    assertPriceAuthority(ctx, manual || b.discount_satang > 0);
    const rates = manual ? fill(b.nightly_rate_satang!, q.nights.length) : q.nights.map((x) => x.total);
    if (b.discount_satang > total(rates)) throw new ApiError(422, 'DISCOUNT_TOO_LARGE');
    const code = `R${randomBytes(4).toString('hex').toUpperCase()}`;
    const { rows: [row] } = await ctx.tx.query(
      `INSERT INTO reservations (hotel_id, code, guest_id, room_type_id, room_id, check_in, check_out, adults, children,
                                 nightly_rate_satang, discount_satang, channel, notes, vat_rate_bp, vat_mode,
                                 night_rates, rate_override, restriction_override)
       SELECT $1::uuid,$2,$3::uuid,$4::uuid,$5::uuid,$6::date,$7::date,$8::int,$9::int,$10::bigint,$11::bigint,$12,$13, vat_rate_bp, vat_mode,
              $14::bigint[], $15, $16
         FROM hotels WHERE id = $1 RETURNING *`,
      [ctx.hotelId, code, b.guest_id, b.room_type_id, b.room_id, b.check_in, b.check_out, b.adults, b.children,
        avg(rates), b.discount_satang, b.walk_in ? 'WALK_IN' : b.channel, b.notes, rates, manual, q.violations.length > 0]);
    await ctx.audit('reservation.create', 'reservation', row.id, { ...b, night_rates: rates, overridden: q.violations.map((v) => v.code) });
    for (const e of b.extras) await addExtra(ctx, row, e);
    if (b.walk_in) await checkIn(ctx, row.id);
    return { id: row.id, code: row.code };
  });

  route('patch', '/api/reservations/:id', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const b = updateBody.parse(ctx.req.body);
    const v = await lockReservation(ctx, id);
    // In-house stays change through change-room / extend so the folio stays consistent.
    if (!['PENDING', 'CONFIRMED'].includes(v.status)) throw new ApiError(409, 'INVALID_STATUS');
    const { override_restrictions, ...fields } = b;
    const next = { ...v, ...fields };
    assertStay(next.check_in, next.check_out);
    if (b.check_in && b.check_in !== v.check_in && b.check_in < ctx.today) throw new ApiError(422, 'INVALID_CHECK_IN_DATE');
    await assertRoomFits(ctx, next);
    const stayChanged = ['check_in', 'check_out', 'room_type_id', 'adults', 'children'].some((k) => k in b && (b as any)[k] !== v[k]);
    const q = await quote(ctx.tx, next);
    if (stayChanged && ['check_in', 'check_out', 'room_type_id'].some((k) => k in b && (b as any)[k] !== v[k])) {
      enforce(q.violations, overrideOk(ctx, override_restrictions));
    }
    assertPriceAuthority(ctx,
      (b.nightly_rate_satang !== undefined && Number(b.nightly_rate_satang) !== Number(v.nightly_rate_satang))
      || (b.discount_satang !== undefined && Number(b.discount_satang) !== Number(v.discount_satang)));
    let rates = ratesOf(v);
    let manual = v.rate_override;
    if (b.nightly_rate_satang !== undefined) { rates = fill(b.nightly_rate_satang, q.nights.length); manual = true; }
    else if (stayChanged) rates = manual ? fill(v.nightly_rate_satang, q.nights.length) : q.nights.map((x) => x.total);
    if (next.discount_satang > total(rates)) throw new ApiError(422, 'DISCOUNT_TOO_LARGE');
    const set = setClause({ ...fields, night_rates: rates, nightly_rate_satang: avg(rates), rate_override: manual }, 2);
    await ctx.tx.query(`UPDATE reservations SET ${set.sql} WHERE id = $1`, [id, ...set.values]);
    await ctx.audit('reservation.update', 'reservation', id, { ...b, night_rates: rates });
    return { id };
  });

  route('post', '/api/reservations/:id/cancel', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(ctx.req.body);
    const v = await lockReservation(ctx, id);
    if (!['PENDING', 'CONFIRMED'].includes(v.status)) throw new ApiError(409, 'INVALID_STATUS');
    await ctx.tx.query(
      `UPDATE reservations SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = $2 WHERE id = $1`, [id, reason]);
    await ctx.tx.query(`UPDATE reservation_extras SET status = 'CANCELLED' WHERE reservation_id = $1 AND status = 'REQUESTED'`, [id]);
    await ctx.audit('reservation.cancel', 'reservation', id, { reason });
    return { id };
  });

  route('post', '/api/reservations/:id/no-show', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const v = await lockReservation(ctx, id);
    if (!['PENDING', 'CONFIRMED'].includes(v.status)) throw new ApiError(409, 'INVALID_STATUS');
    if (v.check_in > ctx.today) throw new ApiError(409, 'NOT_ARRIVAL_DATE');
    await ctx.tx.query(`UPDATE reservations SET status = 'NO_SHOW', cancelled_at = now() WHERE id = $1`, [id]);
    await ctx.tx.query(`UPDATE reservation_extras SET status = 'CANCELLED' WHERE reservation_id = $1 AND status = 'REQUESTED'`, [id]);
    await ctx.audit('reservation.no_show', 'reservation', id);
    return { id };
  });

  route('post', '/api/reservations/:id/check-in', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    await checkIn(ctx, id);
    return { id };
  });

  route('post', '/api/reservations/:id/check-out', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const { allow_balance } = z.object({ allow_balance: z.boolean().default(false) }).parse(ctx.req.body ?? {});
    const v = await lockReservation(ctx, id);
    if (v.status !== 'CHECKED_IN') throw new ApiError(409, 'INVALID_STATUS');
    if (ctx.today > v.check_out) throw new ApiError(409, 'OVERSTAY', 'Extend the stay before checking out');

    // Early departure: drop unused nights (at least one night is always charged).
    const lastNight = ctx.today > v.check_in ? ctx.today : addDays(v.check_in, 1);
    await ctx.tx.query(
      `UPDATE folio_charges SET voided_at = now()
        WHERE reservation_id = $1 AND category = 'ROOM' AND service_date >= $2 AND voided_at IS NULL`, [id, lastNight]);
    const { balance_satang } = await folio(ctx, id);
    if (balance_satang < 0) throw new ApiError(409, 'REFUND_DUE', `Refund ${-balance_satang} satang before check-out`);
    if (balance_satang > 0 && !(allow_balance && can(ctx.role, 'checkout:unpaid'))) {
      throw new ApiError(409, 'BALANCE_DUE', `Outstanding ${balance_satang} satang`);
    }
    const departure = lastNight < v.check_out ? lastNight : v.check_out;
    // A shorter stay keeps only the nights used; the discount can't exceed what is left.
    const kept = ratesOf(v).slice(0, nightsBetween(v.check_in, departure));
    await ctx.tx.query(
      `UPDATE reservations SET status = 'CHECKED_OUT', checked_out_at = now(), check_out = $2::date, night_rates = $3::bigint[],
              nightly_rate_satang = $4, discount_satang = LEAST(discount_satang, $5) WHERE id = $1`,
      [id, departure, kept, avg(kept), total(kept)]);
    await ctx.tx.query(`UPDATE rooms SET cleanliness = 'DIRTY' WHERE id = $1`, [v.room_id]);
    await ctx.tx.query(`INSERT INTO housekeeping_tasks (hotel_id, room_id, kind) VALUES ($1,$2,'CLEANING')`, [ctx.hotelId, v.room_id]);
    await ctx.audit('reservation.check_out', 'reservation', id, { balance_satang });
    return { id, balance_satang };
  });

  route('post', '/api/reservations/:id/change-room', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const { room_id } = z.object({ room_id: uuid }).parse(ctx.req.body);
    const v = await lockReservation(ctx, id);
    if (!['PENDING', 'CONFIRMED', 'CHECKED_IN'].includes(v.status)) throw new ApiError(409, 'INVALID_STATUS');
    if (room_id === v.room_id) throw new ApiError(422, 'SAME_ROOM');
    const { rows: [room] } = await ctx.tx.query('SELECT * FROM rooms WHERE id = $1 FOR UPDATE', [room_id]);
    notFound(room);
    // Upgrades/downgrades are allowed; the agreed price does not change.
    await assertRoomFits(ctx, { room_id, room_type_id: room.room_type_id, adults: v.adults, children: v.children });
    if (v.status === 'CHECKED_IN') {
      if (room.cleanliness !== 'CLEAN') throw new ApiError(409, 'ROOM_NOT_CLEAN');
      const { rowCount } = await ctx.tx.query(`SELECT 1 FROM reservations WHERE room_id = $1 AND status = 'CHECKED_IN'`, [room_id]);
      if (rowCount) throw new ApiError(409, 'ROOM_OCCUPIED');
      await ctx.tx.query(`UPDATE rooms SET cleanliness = 'DIRTY' WHERE id = $1`, [v.room_id]);
      await ctx.tx.query(`INSERT INTO housekeeping_tasks (hotel_id, room_id, kind) VALUES ($1,$2,'CLEANING')`, [ctx.hotelId, v.room_id]);
    }
    await ctx.tx.query('UPDATE reservations SET room_id = $2, room_type_id = $3 WHERE id = $1', [id, room_id, room.room_type_id]);
    await ctx.audit('reservation.change_room', 'reservation', id, { from: v.room_id, to: room_id });
    return { id };
  });

  route('post', '/api/reservations/:id/extend', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const { check_out, override_restrictions } = z.object({ check_out: date, override_restrictions: z.boolean().default(false) })
      .parse(ctx.req.body);
    const v = await lockReservation(ctx, id);
    if (v.status !== 'CHECKED_IN') throw new ApiError(409, 'INVALID_STATUS');
    if (check_out <= v.check_out || check_out <= ctx.today) throw new ApiError(422, 'NEW_DATE_MUST_BE_LATER');
    assertStay(v.check_in, check_out);
    // The added nights are priced on their own dates; minimum stay does not apply to an extension.
    const q = await quote(ctx.tx, { ...v, check_in: v.check_out, check_out });
    enforce(q.violations.filter((x) => x.code === 'STOP_SELL'), overrideOk(ctx, override_restrictions));
    const added = v.rate_override ? fill(v.nightly_rate_satang, q.nights.length) : q.nights.map((x) => x.total);
    const rates = [...ratesOf(v), ...added];
    await ctx.tx.query('UPDATE reservations SET check_out = $2, night_rates = $3::bigint[], nightly_rate_satang = $4 WHERE id = $1',
      [id, check_out, rates, avg(rates)]); // overlap -> 409
    await postNights(ctx, id, v.check_out, added);
    await ctx.audit('reservation.extend', 'reservation', id, { from: v.check_out, to: check_out });
    return { id };
  });

  route('get', '/api/reservations/:id/folio', 'reservation:read', async (ctx) =>
    folio(ctx, idParams.parse(ctx.req.params).id));

  route('post', '/api/reservations/:id/charges', 'folio:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const b = z.object({
      category: z.enum(['FOOD', 'MINIBAR', 'LAUNDRY', 'SERVICE', 'DAMAGE', 'OTHER']),
      description: z.string().trim().min(1).max(200),
      amount_satang: satang.min(1),
    }).strict().parse(ctx.req.body);
    const v = await lockReservation(ctx, id);
    if (v.status !== 'CHECKED_IN') throw new ApiError(409, 'INVALID_STATUS');
    const { rows: [row] } = await ctx.tx.query(
      `INSERT INTO folio_charges (hotel_id, reservation_id, category, description, amount_satang, service_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [ctx.hotelId, id, b.category, b.description, b.amount_satang, ctx.postingDate, ctx.userId]);
    await ctx.audit('folio.charge', 'reservation', id, b);
    return row;
  });

  route('post', '/api/reservations/:id/extras', 'reservation:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const e = z.object({ item_id: uuid, quantity: z.number().int().min(1).max(50), note: z.string().max(200).nullable().default(null) })
      .strict().parse(ctx.req.body);
    const v = await lockReservation(ctx, id);
    if (!['PENDING', 'CONFIRMED', 'CHECKED_IN'].includes(v.status)) throw new ApiError(409, 'INVALID_STATUS');
    const x = await addExtra(ctx, v, e);
    await ctx.audit('reservation.extra_add', 'reservation', id, e);
    return { id: x.id };
  });

  route('post', '/api/reservations/:id/extras/:extraId/cancel', 'reservation:write', async (ctx) => {
    const { id, extraId } = z.object({ id: uuid, extraId: uuid }).parse(ctx.req.params);
    await lockReservation(ctx, id);
    const { rows: [x] } = await ctx.tx.query(
      'SELECT * FROM reservation_extras WHERE id = $1 AND reservation_id = $2 FOR UPDATE', [extraId, id]);
    notFound(x);
    if (x.status === 'CANCELLED') throw new ApiError(409, 'INVALID_STATUS');
    if (x.charge_id) await ctx.tx.query('UPDATE folio_charges SET voided_at = now() WHERE id = $1 AND voided_at IS NULL', [x.charge_id]);
    await ctx.tx.query(`UPDATE reservation_extras SET status = 'CANCELLED' WHERE id = $1`, [extraId]);
    await ctx.audit('reservation.extra_cancel', 'reservation', id, { name: x.name, quantity: x.quantity });
    return { id: extraId };
  });

  route('post', '/api/reservations/:id/payments', 'folio:write', async (ctx) => {
    const { id } = idParams.parse(ctx.req.params);
    const b = paymentBody.parse(ctx.req.body);
    const key = z.string().min(8).max(100).parse(ctx.req.headers['idempotency-key']);
    if (b.kind === 'REFUND' && !can(ctx.role, 'folio:refund')) throw new ApiError(403, 'FORBIDDEN');
    await lockReservation(ctx, id);   // serialises payments on the same folio
    const { rows: [prior] } = await ctx.tx.query(
      'SELECT id, reservation_id, kind, method, amount_satang FROM folio_payments WHERE idempotency_key = $1', [key]);
    if (prior) {
      if (prior.reservation_id !== id || prior.kind !== b.kind || prior.method !== b.method || prior.amount_satang !== b.amount_satang) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED');
      }
      return { id: prior.id, duplicate: true };
    }
    if (b.kind === 'REFUND' && b.amount_satang > (await folio(ctx, id)).paid_satang) {
      throw new ApiError(422, 'REFUND_EXCEEDS_PAID');
    }
    const { rows: [row] } = await ctx.tx.query(
      `INSERT INTO folio_payments (hotel_id, reservation_id, kind, method, amount_satang, reference, idempotency_key, received_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.hotelId, id, b.kind, b.method, b.amount_satang, b.reference, key, ctx.userId]);
    await ctx.audit('folio.payment', 'reservation', id, b);
    return { id: row.id, duplicate: false };
  });
}
