import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { GRACE_DAYS } from './billing/engine.ts';
import { transaction, type Tx } from './db.ts';
import { can, hashToken, type Permission, type Role } from './security.ts';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message = code) { super(message); }
}

export interface Pools { app: pg.Pool; platform: pg.Pool }

export const uuid = z.string().uuid();
export const date = z.string().date();
export const satang = z.number().int().min(0).max(1_000_000_000_00);
export const idParams = z.object({ id: uuid });

export async function authenticate(pools: Pools, req: FastifyRequest) {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? req.cookies?.sid;
  if (!token) throw new ApiError(401, 'UNAUTHENTICATED');
  const { rows } = await pools.platform.query(
    `SELECT u.id, u.email, u.full_name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [hashToken(token)]);
  if (!rows[0]) throw new ApiError(401, 'UNAUTHENTICATED');
  return { ...(rows[0] as { id: string; email: string; full_name: string }), tokenHash: hashToken(token) };
}

export interface Ctx {
  tx: Tx;
  hotelId: string;
  userId: string;
  role: Role;
  today: string;
  /** Last business date closed by night audit (null = never). */
  closedThrough: string | null;
  /** Date new charges post to: today, or the first open day if today is already closed. */
  postingDate: string;
  plan: { max_rooms: number | null; max_staff: number | null; features: string[]; status: string };
  req: FastifyRequest;
  audit: (action: string, entity: string, entityId: string, detail?: unknown) => Promise<void>;
}

/** Effective access, computed on every request so it is right even if the billing job is late. */
export function isWritable(
  s: { status: string; trial_ends_at: Date | null; current_period_end?: Date | null; suspended_by_admin?: boolean },
  now = new Date(),
) {
  if (s.suspended_by_admin) return false;
  if (s.status === 'TRIAL') return !!s.trial_ends_at && s.trial_ends_at > now;
  if (!['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD'].includes(s.status)) return false;
  return !s.current_period_end || now.getTime() < s.current_period_end.getTime() + GRACE_DAYS * 86_400_000;
}

type Method = 'get' | 'post' | 'patch';

/** Writes that let an over-limit hotel get back under its plan. */
const TRIM_ROUTES = new Set(['/api/rooms/:id', '/api/staff/:id']);

/** Every hotel route goes through this: auth -> membership -> permission -> read-only gate -> tenant tx. */
export function tenantRouter(app: FastifyInstance, pools: Pools) {
  return (method: Method, url: string, permission: Permission, handler: (ctx: Ctx) => Promise<unknown>) => {
    app[method](url, async (req, reply) => {
      const user = await authenticate(pools, req);
      const parsed = uuid.safeParse(req.headers['x-hotel-id']);
      if (!parsed.success) throw new ApiError(400, 'HOTEL_ID_REQUIRED');
      const hotelId = parsed.data;

      const result = await transaction(pools.app, async (tx) => {
        const { rows: [m] } = await tx.query(
          `SELECT m.role, s.status, s.trial_ends_at, s.current_period_end, s.suspended_by_admin, p.max_rooms, p.features, p.max_staff,
                  to_char(now() AT TIME ZONE h.timezone, 'YYYY-MM-DD') AS today, h.closed_through::text AS closed_through
             FROM hotel_memberships m
             JOIN hotels h ON h.id = m.hotel_id
             JOIN subscriptions s ON s.hotel_id = m.hotel_id
             JOIN plans p ON p.id = s.plan_id
            WHERE m.hotel_id = $1 AND m.user_id = $2 AND m.is_active`, [hotelId, user.id]);
        if (!m) throw new ApiError(403, 'NOT_A_MEMBER');
        if (!can(m.role, permission)) throw new ApiError(403, 'FORBIDDEN');
        if (method !== 'get' && !isWritable(m)) {
          throw new ApiError(402, 'READ_ONLY', 'Subscription is inactive; data is read-only');
        }
        // A hotel above its plan (after a downgrade) can still read and trim rooms/staff, but nothing else is written.
        if (method !== 'get' && !TRIM_ROUTES.has(url) && (m.max_rooms !== null || m.max_staff !== null)) {
          const { rows: [use] } = await tx.query(
            `SELECT (SELECT count(*) FROM rooms WHERE is_active)::int AS rooms,
                    (SELECT count(*) FROM hotel_memberships WHERE is_active)::int AS staff`);
          if ((m.max_rooms !== null && use.rooms > m.max_rooms) || (m.max_staff !== null && use.staff > m.max_staff)) {
            throw new ApiError(403, 'PLAN_OVER_LIMIT');
          }
        }
        // Owner-only escape hatch for editing a closed day; the database trigger checks this setting, and it is logged.
        if (method !== 'get' && req.headers['x-audit-override'] === '1') {
          if (!can(m.role, 'audit:override')) throw new ApiError(403, 'FORBIDDEN');
          await tx.query("SELECT set_config('app.audit_override', 'on', true)");
          await tx.query(`INSERT INTO audit_logs (hotel_id, actor_user_id, action, entity, entity_id, detail)
                          VALUES ($1,$2,'audit.override','request',null,$3)`, [hotelId, user.id, { method, url: req.url }]);
        }
        const closed: string | null = m.closed_through;
        const postingDate = closed && closed >= m.today
          ? new Date(Date.parse(closed) + 86_400_000).toISOString().slice(0, 10) : m.today;
        return handler({
          tx, hotelId, userId: user.id, role: m.role, today: m.today, closedThrough: closed, postingDate, plan: m, req,
          audit: async (action, entity, entityId, detail) => {
            await tx.query(
              `INSERT INTO audit_logs (hotel_id, actor_user_id, action, entity, entity_id, detail)
               VALUES ($1,$2,$3,$4,$5,$6)`, [hotelId, user.id, action, entity, entityId, detail ?? null]);
          },
        });
      }, hotelId);
      // Sent only after COMMIT succeeded.
      if (method === 'post') reply.status(201);
      return result;
    });
  };
}

export function notFound<T>(row: T | undefined): T {
  if (!row) throw new ApiError(404, 'NOT_FOUND');
  return row;
}

/** Builds "col = $n" pairs from already-validated (whitelisted) zod output. */
export function setClause(data: Record<string, unknown>, start: number) {
  const entries = Object.entries(data).filter(([, v]) => v !== undefined);
  if (!entries.length) throw new ApiError(400, 'NOTHING_TO_UPDATE');
  return { sql: entries.map(([k], i) => `${k} = $${i + start}`).join(', '), values: entries.map(([, v]) => v) };
}
