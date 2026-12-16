import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { transaction, type Tx } from '../db.ts';
import { ApiError, authenticate, idParams, isWritable, notFound, setClause, tenantRouter, type Pools } from '../http.ts';
import { hashPassword, hashToken, newToken, permissionsFor, ROLES, verifyPassword } from '../security.ts';
import { appUrl, enqueue, render } from '../email.ts';

const email = z.string().email().max(200);
const password = z.string().min(10).max(200);
const name = z.string().trim().min(1).max(150);

const SESSION_HOURS = 12;
const LOCK_AFTER = 5;          // failed logins
const LOCK_MINUTES = 15;

async function createSession(tx: Tx, userId: string) {
  const token = newToken();
  await tx.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + make_interval(hours => $3))`,
    [hashToken(token), userId, SESSION_HOURS]);
  return token;
}

/** One-time link token; only its hash is stored. */
async function issueToken(tx: Tx | pg.Pool, userId: string, purpose: 'RESET' | 'VERIFY', hours: number) {
  const token = newToken();
  await tx.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`, [userId, purpose]);
  await tx.query(`INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1,$2,$3, now() + make_interval(hours => $4))`,
    [hashToken(token), userId, purpose, hours]);
  return token;
}

async function sendVerify(tx: Tx, user: { id: string; email: string; full_name: string }) {
  const token = await issueToken(tx, user.id, 'VERIFY', 72);
  await enqueue(tx, user.email, 'ยืนยันอีเมลของคุณ',
    render(`สวัสดี ${user.full_name}`, ['กดปุ่มด้านล่างเพื่อยืนยันอีเมลที่ใช้เข้าสู่ระบบ ลิงก์ใช้ได้ 3 วัน'], { label: 'ยืนยันอีเมล', href: `${appUrl()}/verify?token=${token}` }));
}

const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export interface AuthOptions { loginLimit: number; secureCookies: boolean; exposeToken: boolean }

export function authRoutes(app: FastifyInstance, pools: Pools, opt: AuthOptions) {
  const strict = { config: { rateLimit: { max: opt.loginLimit, timeWindow: '1 minute' } } };
  /** The session lives in an httpOnly cookie that page scripts can't read. Tests may also receive the token. */
  const startSession = (reply: FastifyReply, token: string) => {
    reply.setCookie('sid', token, { httpOnly: true, secure: opt.secureCookies, sameSite: 'lax', path: '/', maxAge: SESSION_HOURS * 3600 });
    return opt.exposeToken ? { token } : {};
  };

  app.get('/api/config', async () => ({
    signupCodeRequired: !!process.env.SIGNUP_CODE,
    emailEnabled: !!process.env.RESEND_API_KEY,
    ...(await pools.platform.query('SELECT support_email AS "supportEmail", seller_name AS "sellerName" FROM platform_settings')).rows[0],
  }));

  app.post('/api/auth/register-hotel', strict, async (req, reply) => {
    const body = z.object({
      hotelName: name, ownerName: name, email, password,
      planCode: z.string().max(40).default('STARTER'),
      signupCode: z.string().max(100).optional(),
      acceptTerms: z.literal(true),
    }).parse(req.body);
    const code = process.env.SIGNUP_CODE;
    if (code && !sameSecret(body.signupCode ?? '', code)) throw new ApiError(403, 'SIGNUP_CODE_INVALID');
    const passwordHash = await hashPassword(body.password);

    const result = await transaction(pools.platform, async (tx) => {
      const { rows: [plan] } = await tx.query('SELECT id FROM plans WHERE code = $1 AND is_active', [body.planCode]);
      if (!plan) throw new ApiError(422, 'UNKNOWN_PLAN');
      const { rows: [user] } = await tx.query(
        `INSERT INTO users (email, full_name, password_hash, terms_accepted_at) VALUES ($1,$2,$3, now())
         ON CONFLICT (email) DO NOTHING RETURNING id, email, full_name`, [body.email, body.ownerName, passwordHash]);
      if (!user) throw new ApiError(409, 'EMAIL_TAKEN');
      await sendVerify(tx, user);
      const { rows: [hotel] } = await tx.query('INSERT INTO hotels (name) VALUES ($1) RETURNING id', [body.hotelName]);
      await tx.query(`INSERT INTO hotel_memberships (hotel_id, user_id, role) VALUES ($1,$2,'OWNER')`, [hotel.id, user.id]);
      await tx.query(
        `INSERT INTO subscriptions (hotel_id, plan_id, status, trial_ends_at)
         VALUES ($1,$2,'TRIAL', now() + interval '7 days')`, [hotel.id, plan.id]);
      await tx.query(
        `INSERT INTO subscription_events (hotel_id, to_status, reason, actor_user_id) VALUES ($1,'TRIAL','registration',$2)`,
        [hotel.id, user.id]);
      await tx.query(
        `INSERT INTO extra_items (hotel_id, name, price_satang, charge_per, max_qty) VALUES
           ($1,'หมอนเพิ่ม',0,'STAY',4), ($1,'ผ้าเช็ดตัวเพิ่ม',0,'STAY',6), ($1,'เตียงเด็ก',20000,'NIGHT',2), ($1,'เตียงเสริม',50000,'NIGHT',2)`,
        [hotel.id]);
      return { hotelId: hotel.id, token: await createSession(tx, user.id) };
    });
    reply.status(201);
    return { hotelId: result.hotelId, ...startSession(reply, result.token) };
  });

  app.post('/api/auth/login', strict, async (req, reply) => {
    const body = z.object({ email, password: z.string().max(200) }).parse(req.body);
    const { rows: [user] } = await pools.platform.query(
      'SELECT id, password_hash, locked_until > now() AS locked FROM users WHERE email = $1', [body.email]);
    // Hash even for unknown emails so response time doesn't reveal which emails exist.
    const ok = user ? await verifyPassword(body.password, user.password_hash) : (await hashPassword(body.password), false);
    if (user?.locked) throw new ApiError(429, 'ACCOUNT_LOCKED');
    if (!ok) {
      if (user) {
        await pools.platform.query(
          `UPDATE users SET failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
                  locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
            WHERE id = $1`, [user.id, LOCK_AFTER, LOCK_MINUTES]);
      }
      throw new ApiError(401, 'INVALID_CREDENTIALS');
    }
    const token = await transaction(pools.platform, async (tx) => {
      await tx.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);
      await tx.query('DELETE FROM sessions WHERE user_id = $1 AND expires_at < now()', [user.id]);
      return createSession(tx, user.id);
    });
    return startSession(reply, token);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const user = await authenticate(pools, req);
    await pools.platform.query('DELETE FROM sessions WHERE token_hash = $1', [user.tokenHash]);
    reply.clearCookie('sid', { path: '/' });
    return { ok: true };
  });

  // Always answers the same, so it can't be used to find out which emails have accounts.
  app.post('/api/auth/forgot', strict, async (req) => {
    const body = z.object({ email }).parse(req.body);
    await transaction(pools.platform, async (tx) => {
      const { rows: [user] } = await tx.query('SELECT id, email, full_name FROM users WHERE email = $1', [body.email]);
      if (!user) return;
      // Per-account cap, whatever IP the requests come from: at most 3 reset emails an hour.
      const { rows: [{ n }] } = await tx.query(
        `SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1 AND purpose = 'RESET' AND created_at > now() - interval '1 hour'`, [user.id]);
      if (n >= 3) return;
      const token = await issueToken(tx, user.id, 'RESET', 1);
      await enqueue(tx, user.email, 'ตั้งรหัสผ่านใหม่',
        render(`สวัสดี ${user.full_name}`, ['มีคำขอตั้งรหัสผ่านใหม่สำหรับบัญชีนี้ ลิงก์ใช้ได้ 1 ชั่วโมง', 'ถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร รหัสผ่านเดิมยังใช้ได้'],
          { label: 'ตั้งรหัสผ่านใหม่', href: `${appUrl()}/reset?token=${token}` }));
    });
    return { ok: true };
  });

  app.post('/api/auth/reset', strict, async (req) => {
    const body = z.object({ token: z.string().min(20).max(100), password }).parse(req.body);
    const hash = await hashPassword(body.password);
    await transaction(pools.platform, async (tx) => {
      const { rows: [t] } = await tx.query(
        `UPDATE auth_tokens SET used_at = now() WHERE token_hash = $1 AND purpose = 'RESET' AND used_at IS NULL AND expires_at > now()
         RETURNING user_id`, [hashToken(body.token)]);
      if (!t) throw new ApiError(400, 'LINK_INVALID');
      // Following the emailed link also proves the address.
      await tx.query(`UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL,
                        email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1`, [t.user_id, hash]);
      await tx.query('DELETE FROM sessions WHERE user_id = $1', [t.user_id]);
      await tx.query(`INSERT INTO audit_logs (actor_user_id, action, entity, entity_id) VALUES ($1,'user.password_reset','user',$2)`, [t.user_id, t.user_id]);
    });
    return { ok: true };
  });

  app.post('/api/auth/verify', strict, async (req) => {
    const body = z.object({ token: z.string().min(20).max(100) }).parse(req.body);
    const { rows: [t] } = await pools.platform.query(
      `UPDATE auth_tokens SET used_at = now() WHERE token_hash = $1 AND purpose = 'VERIFY' AND used_at IS NULL AND expires_at > now()
       RETURNING user_id`, [hashToken(body.token)]);
    if (!t) throw new ApiError(400, 'LINK_INVALID');
    await pools.platform.query('UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [t.user_id]);
    return { ok: true };
  });

  app.post('/api/auth/verify/resend', strict, async (req) => {
    const user = await authenticate(pools, req);
    await transaction(pools.platform, async (tx) => {
      const { rows: [u] } = await tx.query('SELECT id, email, full_name, email_verified_at FROM users WHERE id = $1', [user.id]);
      const { rows: [{ n }] } = await tx.query(
        `SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1 AND purpose = 'VERIFY' AND created_at > now() - interval '1 hour'`, [u.id]);
      if (!u.email_verified_at && n < 3) await sendVerify(tx, u);
    });
    return { ok: true };
  });

  app.post('/api/auth/change-password', strict, async (req) => {
    const user = await authenticate(pools, req);
    const body = z.object({ current: z.string().max(200), password }).parse(req.body);
    const { rows: [u] } = await pools.platform.query('SELECT password_hash FROM users WHERE id = $1', [user.id]);
    if (!(await verifyPassword(body.current, u.password_hash))) throw new ApiError(400, 'WRONG_PASSWORD');
    const hash = await hashPassword(body.password);
    await transaction(pools.platform, async (tx) => {
      await tx.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, hash]);
      await tx.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [user.id, user.tokenHash]);   // sign out other devices
      await tx.query(`INSERT INTO audit_logs (actor_user_id, action, entity, entity_id) VALUES ($1,'user.password_change','user',$2)`, [user.id, user.id]);
    });
    return { ok: true };
  });

  /** Platform admin: a reset link to hand over directly (works before outgoing email is set up). */
  app.post('/api/admin/users/reset-link', async (req) => {
    const admin = await authenticate(pools, req);
    if (!(await pools.platform.query('SELECT 1 FROM users WHERE id = $1 AND is_platform_admin', [admin.id])).rowCount) throw new ApiError(403, 'FORBIDDEN');
    const body = z.object({ email }).parse(req.body);
    return transaction(pools.platform, async (tx) => {
      const { rows: [u] } = await tx.query('SELECT id FROM users WHERE email = $1', [body.email]);
      if (!u) throw new ApiError(404, 'NOT_FOUND');
      const token = await issueToken(tx, u.id, 'RESET', 24);
      await tx.query(`INSERT INTO audit_logs (actor_user_id, action, entity, entity_id) VALUES ($1,'admin.reset_link','user',$2)`, [admin.id, u.id]);
      return { link: `${appUrl()}/reset?token=${token}`, expires_hours: 24 };
    });
  });

  app.get('/api/me', async (req) => {
    const user = await authenticate(pools, req);
    const { rows: hotels } = await pools.platform.query(
      `SELECT h.id, h.name, m.role,
              CASE WHEN h.logo IS NOT NULL THEN extract(epoch FROM h.logo_updated_at)::bigint END AS logo_version, s.status AS subscription_status, s.trial_ends_at, s.current_period_end, s.suspended_by_admin, p.code AS plan, p.features
         FROM hotel_memberships m JOIN hotels h ON h.id = m.hotel_id
         JOIN subscriptions s ON s.hotel_id = h.id JOIN plans p ON p.id = s.plan_id
        WHERE m.user_id = $1 AND m.is_active ORDER BY h.name`, [user.id]);
    const { rows: [u] } = await pools.platform.query('SELECT is_platform_admin, email_verified_at FROM users WHERE id = $1', [user.id]);
    return {
      id: user.id, email: user.email, fullName: user.full_name, isPlatformAdmin: u.is_platform_admin, emailVerified: !!u.email_verified_at,
      hotels: hotels.map((h) => ({
        ...h, permissions: permissionsFor(h.role),
        writable: isWritable({ ...h, status: h.subscription_status }),
      })),
    };
  });

  // ----- Staff -----
  const STAFF_PER_DAY = Number(process.env.STAFF_PER_DAY ?? 10);
  const route = tenantRouter(app, pools);
  const role = z.enum(ROLES).exclude(['OWNER']);

  route('get', '/api/staff', 'staff:manage', async ({ tx }) =>
    (await tx.query(
      `SELECT u.id, u.email, u.full_name, m.role, m.is_active
         FROM hotel_memberships m JOIN users u ON u.id = m.user_id ORDER BY u.full_name`)).rows);

  route('post', '/api/staff', 'staff:manage', async ({ tx, req, hotelId, plan, audit }) => {
    const body = z.object({ email, fullName: name, password, role }).parse(req.body);
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [hotelId]); // makes the plan limit race-free
    const { rows: [{ n }] } = await tx.query('SELECT count(*)::int AS n FROM hotel_memberships WHERE is_active');
    if (plan.max_staff !== null && n >= plan.max_staff) throw new ApiError(403, 'PLAN_STAFF_LIMIT');
    // Each new account sends an email: cap it, so "create, deactivate, create again" can't become a mailer.
    const { rows: [{ recent }] } = await tx.query(
      `SELECT count(*)::int AS recent FROM audit_logs WHERE action = 'staff.create' AND created_at > now() - interval '1 day'`);
    if (recent >= STAFF_PER_DAY) throw new ApiError(429, 'STAFF_DAILY_LIMIT');
    // users is not writable by the tenant role, so account creation uses the platform pool.
    // An existing account is never re-passworded or attached without its owner's consent.
    const { rows: [user] } = await pools.platform.query(
      `INSERT INTO users (email, full_name, password_hash) VALUES ($1,$2,$3)
       ON CONFLICT (email) DO NOTHING RETURNING id`, [body.email, body.fullName, await hashPassword(body.password)]);
    if (!user) throw new ApiError(409, 'EMAIL_TAKEN');
    let h: { name: string };
    try {
      await tx.query('INSERT INTO hotel_memberships (hotel_id, user_id, role) VALUES ($1,$2,$3)', [hotelId, user.id, body.role]);
      await audit('staff.create', 'user', user.id, { role: body.role });
      h = (await tx.query('SELECT name FROM hotels')).rows[0];
    } catch (err) {
      // The account was made outside this transaction: don't leave it behind if the membership failed.
      await pools.platform.query('DELETE FROM users WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM hotel_memberships WHERE user_id = $1)', [user.id]);
      throw err;
    }
    await enqueue(pools.platform, body.email, `คุณได้รับสิทธิ์เข้าใช้ระบบของ ${h.name}`, render(`สวัสดี ${body.fullName}`,
      [`${h.name} เพิ่มคุณเป็นพนักงานในระบบจัดการโรงแรม`, 'เข้าสู่ระบบด้วยอีเมลนี้และรหัสผ่านที่ได้รับจากเจ้าของโรงแรม แล้วเปลี่ยนรหัสผ่านเป็นของคุณเองที่เมนูบัญชี'],
      { label: 'เข้าสู่ระบบ', href: `${appUrl()}/login` }));
    return { id: user.id };
  });

  route('patch', '/api/staff/:id', 'staff:manage', async ({ tx, req, userId, hotelId, plan, audit }) => {
    const { id } = idParams.parse(req.params);
    const body = z.object({ role: role.optional(), is_active: z.boolean().optional() }).strict().parse(req.body);
    if (id === userId) throw new ApiError(422, 'CANNOT_CHANGE_SELF');
    if (body.is_active) {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [hotelId]);
      const { rows: [{ n }] } = await tx.query(
        'SELECT count(*)::int AS n FROM hotel_memberships WHERE is_active AND user_id <> $1', [id]);
      if (plan.max_staff !== null && n >= plan.max_staff) throw new ApiError(403, 'PLAN_STAFF_LIMIT');
    }
    const set = setClause(body, 2);
    const { rows } = await tx.query(
      `UPDATE hotel_memberships SET ${set.sql} WHERE user_id = $1 AND role <> 'OWNER' RETURNING user_id, role, is_active`,
      [id, ...set.values]);
    await audit('staff.update', 'user', id, body);
    return notFound(rows[0]);
  });
}
