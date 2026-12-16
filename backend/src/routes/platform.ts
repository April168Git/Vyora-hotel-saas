import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { transaction } from '../db.ts';
import { ApiError, authenticate, date, idParams, notFound, satang, setClause, tenantRouter, type Pools } from '../http.ts';

const limit = z.number().int().min(1).max(100_000).nullable();
const planBody = z.object({
  name: z.string().trim().min(1).max(60),
  price_satang: satang,
  billing_months: z.number().int().min(1).max(36),
  max_rooms: limit,
  max_staff: limit,
  storage_mb: z.number().int().min(1).max(10_000_000).nullable(),
  features: z.array(z.string().trim().min(1).max(40)).max(30),
  is_active: z.boolean(),
}).strict();
const PLAN_COLS = 'id, code, name, price_satang, billing_months, max_rooms, max_staff, storage_mb, features, is_active';

export function platformRoutes(app: FastifyInstance, pools: Pools) {
  async function requireAdmin(req: FastifyRequest) {
    const user = await authenticate(pools, req);
    const { rowCount } = await pools.platform.query('SELECT 1 FROM users WHERE id = $1 AND is_platform_admin', [user.id]);
    if (!rowCount) throw new ApiError(403, 'FORBIDDEN');
    return user;
  }

  app.get('/api/plans', async () =>
    (await pools.platform.query(`SELECT ${PLAN_COLS} FROM plans WHERE is_active ORDER BY price_satang`)).rows);

  app.get('/api/admin/plans', async (req) => {
    await requireAdmin(req);
    return (await pools.platform.query(`SELECT ${PLAN_COLS} FROM plans ORDER BY price_satang`)).rows;
  });

  app.post('/api/admin/plans', async (req, reply) => {
    const admin = await requireAdmin(req);
    const b = planBody.extend({ code: z.string().regex(/^[A-Z0-9_]{2,30}$/) }).parse(req.body);
    const row = await transaction(pools.platform, async (tx) => {
      const { rows: [plan] } = await tx.query(
        `INSERT INTO plans (code, name, price_satang, billing_months, max_rooms, max_staff, storage_mb, features, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [b.code, b.name, b.price_satang, b.billing_months, b.max_rooms, b.max_staff, b.storage_mb, b.features, b.is_active]);
      await tx.query(`INSERT INTO audit_logs (actor_user_id, action, entity, entity_id, detail) VALUES ($1,'plan.create','plan',$2,$3)`,
        [admin.id, plan.id, b]);
      return plan;
    });
    reply.status(201);
    return row;
  });

  app.patch('/api/admin/plans/:id', async (req) => {
    const admin = await requireAdmin(req);
    const { id } = idParams.parse(req.params);
    const b = planBody.partial().parse(req.body);
    const set = setClause(b, 2);
    return transaction(pools.platform, async (tx) => {
      const { rows } = await tx.query(`UPDATE plans SET ${set.sql} WHERE id = $1 RETURNING id`, [id, ...set.values]);
      notFound(rows[0]);
      await tx.query(`INSERT INTO audit_logs (actor_user_id, action, entity, entity_id, detail) VALUES ($1,'plan.update','plan',$2,$3)`,
        [admin.id, id, b]);
      return rows[0];
    });
  });

  // ----- Hotel-scoped: settings, finance, assignees -----
  const route = tenantRouter(app, pools);

  route('get', '/api/settings', 'room:read', async ({ tx }) =>
    (await tx.query(`SELECT name, address, phone, tax_id, vat_rate_bp, vat_mode, timezone, weekend_days, closed_through::text,
       CASE WHEN logo IS NOT NULL THEN extract(epoch FROM logo_updated_at)::bigint END AS logo_version FROM hotels`)).rows[0]);

  const LOGO_MAGIC: Record<string, (b: Buffer) => boolean> = {
    'image/png': (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  };
  route('post', '/api/settings/logo', 'settings:manage', async ({ tx, req, hotelId, audit }) => {
    const b = z.union([
      z.object({ remove: z.literal(true) }).strict(),
      z.object({ mime: z.enum(['image/png', 'image/jpeg', 'image/webp']), base64: z.string().min(8).max(280_000).base64() }).strict(),
    ]).parse(req.body);
    if ('remove' in b) {
      await tx.query('UPDATE hotels SET logo = NULL, logo_mime = NULL, logo_updated_at = now() WHERE id = $1', [hotelId]);
    } else {
      const image = Buffer.from(b.base64, 'base64');
      if (image.length > 204_800) throw new ApiError(413, 'LOGO_TOO_LARGE');
      if (!LOGO_MAGIC[b.mime](image)) throw new ApiError(422, 'LOGO_BAD_FILE');
      await tx.query('UPDATE hotels SET logo = $2, logo_mime = $3, logo_updated_at = now() WHERE id = $1', [hotelId, image, b.mime]);
    }
    await audit('remove' in b ? 'hotel.logo_remove' : 'hotel.logo_upload', 'hotel', hotelId);
    return { ok: true };
  });

  // Public on purpose so <img> tags work without a token; a logo is not secret and the id is unguessable.
  app.get('/api/hotels/:id/logo', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const { rows: [h] } = await pools.platform.query('SELECT logo, logo_mime FROM hotels WHERE id = $1 AND logo IS NOT NULL', [id]);
    notFound(h);
    reply.header('content-type', h.logo_mime).header('cache-control', 'public, max-age=31536000, immutable')
      .header('content-security-policy', "default-src 'none'").header('cross-origin-resource-policy', 'same-site');
    return reply.send(h.logo);
  });

  route('patch', '/api/settings', 'settings:manage', async ({ tx, req, hotelId, audit }) => {
    const b = z.object({
      name: z.string().trim().min(1).max(150),
      address: z.string().max(500).nullable(),
      phone: z.string().max(30).nullable(),
      tax_id: z.string().max(30).nullable(),
      vat_rate_bp: z.number().int().min(0).max(3000),
      vat_mode: z.enum(['INCLUDED', 'ADDED']),
      weekend_days: z.array(z.number().int().min(1).max(7)).max(7).transform((d) => [...new Set(d)].sort()),
    }).partial().strict().parse(req.body);
    const set = setClause(b, 2);
    await tx.query(`UPDATE hotels SET ${set.sql} WHERE id = $1`, [hotelId, ...set.values]);
    await audit('hotel.update', 'hotel', hotelId, b);
    return { id: hotelId };
  });

  route('get', '/api/finance', 'finance:read', async ({ tx, req }) => {
    const q = z.object({ from: date, to: date }).parse(req.query);
    const { rows: payments } = await tx.query(
      `SELECT p.id, p.kind, p.method, p.amount_satang, p.received_at, v.code, v.id AS reservation_id, g.full_name AS guest_name
         FROM folio_payments p JOIN reservations v ON v.id = p.reservation_id JOIN guests g ON g.id = v.guest_id,
              (SELECT timezone FROM hotels LIMIT 1) h
        WHERE (p.received_at AT TIME ZONE h.timezone)::date BETWEEN $1 AND $2 ORDER BY p.received_at DESC`, [q.from, q.to]);
    const { rows: expenses } = await tx.query(
      `SELECT id, category, description, amount_satang, spent_on, kind FROM expenses
        WHERE spent_on BETWEEN $1 AND $2 ORDER BY spent_on DESC`, [q.from, q.to]);
    const { rows: [{ earned }] } = await tx.query(
      `SELECT coalesce(sum(amount_satang),0)::bigint AS earned FROM folio_charges
        WHERE voided_at IS NULL AND service_date BETWEEN $1 AND $2`, [q.from, q.to]);
    const received = payments.reduce((s, p) => s + (p.kind === 'REFUND' ? -p.amount_satang : p.amount_satang), 0);
    const spent = expenses.reduce((s, e) => s + e.amount_satang, 0);
    return { earned_satang: earned, received_satang: received, expense_satang: spent, payments, expenses };
  });

  route('get', '/api/assignees', 'housekeeping:assign', async ({ tx }) =>
    (await tx.query(
      `SELECT u.id, u.full_name, m.role FROM hotel_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.is_active AND m.role IN ('HOUSEKEEPING','MANAGER','OWNER') ORDER BY u.full_name`)).rows);
}
