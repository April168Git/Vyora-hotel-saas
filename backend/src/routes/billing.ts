import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { transaction, type Tx } from '../db.ts';
import { ApiError, authenticate, idParams, notFound, setClause, uuid, type Pools } from '../http.ts';
import { can } from '../security.ts';
import { planFits, lockSubscription, notify, runBilling, setStatus, settleInvoice, upsertInvoice, addMonths, endsAt } from '../billing/engine.ts';
import { promptPayPayload } from '../billing/promptpay.ts';

const MAX_SLIP = 3 * 1024 * 1024;
const MAGIC: Record<string, number[]> = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'application/pdf': [0x25, 0x50, 0x44, 0x46] };

export function billingRoutes(app: FastifyInstance, pools: Pools) {
  const db = pools.platform; // every query below filters by hotel_id explicitly

  /** Owner-only, and deliberately usable while the hotel is read-only: that is when they need to pay. */
  async function owner(req: FastifyRequest) {
    const user = await authenticate(pools, req);
    const hotelId = uuid.safeParse(req.headers['x-hotel-id']);
    if (!hotelId.success) throw new ApiError(400, 'HOTEL_ID_REQUIRED');
    const { rows: [m] } = await db.query(
      'SELECT role FROM hotel_memberships WHERE hotel_id = $1 AND user_id = $2 AND is_active', [hotelId.data, user.id]);
    if (!m) throw new ApiError(403, 'NOT_A_MEMBER');
    if (!can(m.role, 'billing:manage')) throw new ApiError(403, 'FORBIDDEN');
    return { userId: user.id, hotelId: hotelId.data };
  }
  async function admin(req: FastifyRequest) {
    const user = await authenticate(pools, req);
    const { rowCount } = await db.query('SELECT 1 FROM users WHERE id = $1 AND is_platform_admin', [user.id]);
    if (!rowCount) throw new ApiError(403, 'FORBIDDEN');
    return user.id;
  }
  const audit = (tx: Tx, hotelId: string | null, actor: string, action: string, entityId: string | null, detail?: unknown) =>
    tx.query(`INSERT INTO audit_logs (hotel_id, actor_user_id, action, entity, entity_id, detail) VALUES ($1,$2,$3,'billing',$4,$5)`,
      [hotelId, actor, action, entityId, detail ?? null]);

  // ---------- Hotel owner ----------
  app.get('/api/billing', async (req) => {
    const { hotelId } = await owner(req);
    const { rows: [subscription] } = await db.query(
      `SELECT s.status, s.plan_id, p.name AS plan_name, s.next_plan_id, s.trial_ends_at, s.current_period_end, s.grace_ends_at,
              s.discount_percent, s.cancel_at_period_end, s.suspended_by_admin
         FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.hotel_id = $1`, [hotelId]);
    const { rows: invoices } = await db.query(
      `SELECT i.id, i.number, i.status, i.total_satang, i.period_start, i.period_end, i.due_at, i.paid_at, i.plan_id, t.description
         FROM invoices i JOIN invoice_items t ON t.invoice_id = i.id WHERE i.hotel_id = $1 ORDER BY i.created_at DESC LIMIT 36`, [hotelId]);
    const { rows: payments } = await db.query(
      `SELECT y.id, y.invoice_id, i.number, y.method, y.status, y.amount_satang, y.reject_reason, y.created_at, y.verified_at
         FROM payments y JOIN invoices i ON i.id = y.invoice_id WHERE y.hotel_id = $1 ORDER BY y.created_at DESC LIMIT 50`, [hotelId]);
    const { rows: notifications } = await db.query(
      'SELECT id, kind, message, read_at, created_at FROM notifications WHERE hotel_id = $1 ORDER BY created_at DESC LIMIT 20', [hotelId]);
    const { rows: [account] } = await db.query('SELECT bank_name, bank_account_name, bank_account_number, promptpay_id, seller_name, seller_address, seller_tax_id, support_email FROM platform_settings');
    const { rows: [buyer] } = await db.query('SELECT name, address, phone, tax_id FROM hotels WHERE id = $1', [hotelId]);
    const open = invoices.find((i) => i.status === 'OPEN');
    const qr = open && account.promptpay_id && open.total_satang > 0 ? promptPayPayload(account.promptpay_id, open.total_satang) : null;
    return { subscription, invoices, payments, notifications, account, buyer, qr };
  });

  app.post('/api/billing/invoices', async (req, reply) => {
    const { hotelId, userId } = await owner(req);
    const { plan_id } = z.object({ plan_id: uuid }).parse(req.body);
    const result = await transaction(db, async (tx) => {
      const s = (await lockSubscription(tx, hotelId))!;
      const { rows: [plan] } = await tx.query('SELECT max_rooms, max_staff, is_active FROM plans WHERE id = $1', [plan_id]);
      if (!plan || (!plan.is_active && plan_id !== s.plan_id)) throw new ApiError(422, 'UNKNOWN_PLAN');
      const { rows: [use] } = await tx.query(
        `SELECT (SELECT count(*)::int FROM rooms WHERE hotel_id = $1 AND is_active) AS rooms,
                (SELECT count(*)::int FROM hotel_memberships WHERE hotel_id = $1 AND is_active) AS staff`, [hotelId]);
      if ((plan.max_rooms !== null && use.rooms > plan.max_rooms) || (plan.max_staff !== null && use.staff > plan.max_staff)) {
        throw new ApiError(422, 'PLAN_TOO_SMALL');
      }
      const pending = await tx.query(`SELECT 1 FROM payments WHERE hotel_id = $1 AND status = 'PENDING'`, [hotelId]);
      if (pending.rowCount) throw new ApiError(409, 'PAYMENT_PENDING');
      const id = await upsertInvoice(tx, s, plan_id);
      await audit(tx, hotelId, userId, 'invoice.request', id, { plan_id });
      const { rows: [invoice] } = await tx.query('SELECT total_satang FROM invoices WHERE id = $1', [id]);
      if (invoice.total_satang === 0 && !s.suspended_by_admin) await settleInvoice(tx, s, id, userId);
      return { id };
    });
    reply.status(201);
    return result;
  });

  app.post('/api/billing/payments', { bodyLimit: Math.ceil(MAX_SLIP * 1.4), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { hotelId, userId } = await owner(req);
    const b = z.object({
      invoice_id: uuid,
      method: z.enum(['BANK_TRANSFER', 'PROMPTPAY']),
      note: z.string().max(300).nullable().default(null),
      mime: z.enum(['image/jpeg', 'image/png', 'application/pdf']),
      slip_base64: z.string().min(8).base64(),
    }).strict().parse(req.body);
    const content = Buffer.from(b.slip_base64, 'base64');
    if (content.length > MAX_SLIP) throw new ApiError(413, 'SLIP_TOO_LARGE');
    if (!MAGIC[b.mime].every((byte, i) => content[i] === byte)) throw new ApiError(422, 'SLIP_BAD_FILE');
    const sha256 = createHash('sha256').update(content).digest('hex');

    const result = await transaction(db, async (tx) => {
      await lockSubscription(tx, hotelId);
      const { rows: [invoice] } = await tx.query(
        `SELECT total_satang, plan_id FROM invoices WHERE id = $1 AND hotel_id = $2 AND status = 'OPEN' FOR UPDATE`, [b.invoice_id, hotelId]);
      notFound(invoice);
      // Usage may have grown since the invoice was requested.
      if (!(await planFits(tx, hotelId, invoice.plan_id))) throw new ApiError(422, 'PLAN_TOO_SMALL');
      const pending = await tx.query(`SELECT 1 FROM payments WHERE invoice_id = $1 AND status = 'PENDING'`, [b.invoice_id]);
      if (pending.rowCount) throw new ApiError(409, 'PAYMENT_PENDING');
      if ((await tx.query('SELECT 1 FROM payment_slips WHERE hotel_id = $1 AND sha256 = $2', [hotelId, sha256])).rowCount) {
        throw new ApiError(409, 'SLIP_ALREADY_USED');
      }
      // The amount always comes from the invoice, never from the client.
      const { rows: [payment] } = await tx.query(
        `INSERT INTO payments (hotel_id, invoice_id, method, status, amount_satang, note) VALUES ($1,$2,$3,'PENDING',$4,$5) RETURNING id`,
        [hotelId, b.invoice_id, b.method, invoice.total_satang, b.note]);
      await tx.query('INSERT INTO payment_slips (hotel_id, payment_id, mime, content, sha256) VALUES ($1,$2,$3,$4,$5)',
        [hotelId, payment.id, b.mime, content, sha256]);
      await audit(tx, hotelId, userId, 'payment.submit', payment.id);
      return payment;
    });
    reply.status(201);
    return result;
  });

  app.post('/api/billing/cancel', async (req) => {
    const { hotelId, userId } = await owner(req);
    const { cancel } = z.object({ cancel: z.boolean() }).parse(req.body);
    await transaction(db, async (tx) => {
      const s = (await lockSubscription(tx, hotelId))!;
      if (!['TRIAL', 'ACTIVE'].includes(s.status)) throw new ApiError(409, 'INVALID_STATUS');
      await tx.query('UPDATE subscriptions SET cancel_at_period_end = $2 WHERE id = $1', [s.id, cancel]);
      await audit(tx, hotelId, userId, cancel ? 'subscription.cancel' : 'subscription.resume', s.id);
    });
    return { ok: true };
  });

  app.post('/api/billing/notifications/read', async (req) => {
    const { hotelId } = await owner(req);
    await db.query('UPDATE notifications SET read_at = now() WHERE hotel_id = $1 AND read_at IS NULL', [hotelId]);
    return { ok: true };
  });

  // ---------- Platform Super Admin ----------
  app.get('/api/admin/overview', async (req) => {
    await admin(req);
    const { rows: [counts] } = await db.query(
      `SELECT count(*)::int AS hotels,
              count(*) FILTER (WHERE s.status = 'ACTIVE')::int AS active,
              count(*) FILTER (WHERE s.status = 'TRIAL')::int AS trial,
              count(*) FILTER (WHERE s.status IN ('PAST_DUE','GRACE_PERIOD'))::int AS past_due,
              count(*) FILTER (WHERE s.status = 'SUSPENDED' OR s.suspended_by_admin)::int AS suspended,
              count(*) FILTER (WHERE h.created_at > now() - interval '30 days')::int AS new_30d,
              coalesce(round(sum(p.price_satang::numeric / p.billing_months * (100 - s.discount_percent) / 100)
                FILTER (WHERE s.status IN ('ACTIVE','PAST_DUE','GRACE_PERIOD') AND NOT s.suspended_by_admin)), 0)::bigint AS mrr,
              count(*) FILTER (WHERE s.status IN ('ACTIVE','PAST_DUE','GRACE_PERIOD'))::int AS paying
         FROM hotels h JOIN subscriptions s ON s.hotel_id = h.id JOIN plans p ON p.id = s.plan_id`);
    const { rows: [money] } = await db.query(
      `SELECT coalesce(sum(amount_satang) FILTER (WHERE status = 'VERIFIED'), 0)::bigint AS revenue,
              count(*) FILTER (WHERE status = 'PENDING')::int AS pending FROM payments`);
    const { rows: [{ lost }] } = await db.query(
      `SELECT count(DISTINCT hotel_id)::int AS lost FROM subscription_events
        WHERE created_at > now() - interval '30 days' AND from_status IN ('ACTIVE','PAST_DUE','GRACE_PERIOD')
          AND to_status IN ('SUSPENDED','CANCELLED','EXPIRED')`);
    const base = counts.paying + lost;
    return { ...counts, ...money, arr: counts.mrr * 12, lost_30d: lost, churn_rate: base ? Math.round((lost / base) * 1000) / 10 : 0 };
  });

  app.get('/api/admin/hotels', async (req) => {
    await admin(req);
    const { q } = z.object({ q: z.string().max(100).default('') }).parse(req.query);
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    return (await db.query(
      `SELECT h.id, h.name, s.status, s.suspended_by_admin, p.name AS plan_name, coalesce(s.current_period_end, s.trial_ends_at) AS ends_at, u.email
         FROM hotels h JOIN subscriptions s ON s.hotel_id = h.id JOIN plans p ON p.id = s.plan_id
         LEFT JOIN LATERAL (SELECT u.email FROM hotel_memberships m JOIN users u ON u.id = m.user_id
                             WHERE m.hotel_id = h.id AND m.role = 'OWNER' LIMIT 1) u ON true
        WHERE h.name ILIKE $1 OR u.email::text ILIKE $1 ORDER BY h.created_at DESC LIMIT 200`, [like])).rows;
  });

  app.get('/api/admin/hotels/:id', async (req) => {
    await admin(req);
    const { id } = idParams.parse(req.params);
    const { rows: [hotel] } = await db.query(
      `SELECT h.id, h.name, h.phone, h.created_at, s.status, s.plan_id, s.trial_ends_at, s.current_period_end, s.discount_percent,
              s.suspended_by_admin,
              (SELECT count(*)::int FROM rooms WHERE hotel_id = h.id AND is_active) AS rooms,
              (SELECT count(*)::int FROM hotel_memberships WHERE hotel_id = h.id AND is_active) AS staff
         FROM hotels h JOIN subscriptions s ON s.hotel_id = h.id WHERE h.id = $1`, [id]);
    notFound(hotel);
    const { rows: invoices } = await db.query(
      'SELECT id, number, status, total_satang, created_at, paid_at FROM invoices WHERE hotel_id = $1 ORDER BY created_at DESC LIMIT 24', [id]);
    const { rows: events } = await db.query(
      `SELECT e.id, e.from_status, e.to_status, e.reason, e.created_at, u.full_name AS actor
         FROM subscription_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.hotel_id = $1 ORDER BY e.id DESC LIMIT 30`, [id]);
    return { ...hotel, invoices, events };
  });

  app.post('/api/admin/hotels/:id/actions', async (req) => {
    const adminId = await admin(req);
    const { id } = idParams.parse(req.params);
    const b = z.discriminatedUnion('action', [
      z.object({ action: z.literal('suspend'), reason: z.string().trim().min(1).max(300) }),
      z.object({ action: z.literal('activate') }),
      z.object({ action: z.literal('extend_trial'), days: z.number().int().min(1).max(365) }),
      z.object({ action: z.literal('renew'), months: z.number().int().min(1).max(36) }),
      z.object({ action: z.literal('change_plan'), plan_id: uuid }),
      z.object({ action: z.literal('discount'), percent: z.number().int().min(0).max(100) }),
    ]).parse(req.body);

    await transaction(db, async (tx) => {
      const s = notFound(await lockSubscription(tx, id));
      const now = new Date();
      if (b.action === 'suspend') {
        await tx.query('UPDATE subscriptions SET suspended_by_admin = true WHERE id = $1', [s.id]);
        await setStatus(tx, s, 'SUSPENDED', `admin: ${b.reason}`, adminId);
        await notify(tx, id, 'SUSPENDED', 'บัญชีถูกระงับโดยผู้ดูแลแพลตฟอร์ม', `admin-suspend:${now.toISOString()}`);
      } else if (b.action === 'activate') {
        // Restores whatever entitlement is left; it does not give free time.
        const end = endsAt(s);
        if (!end || end <= now) throw new ApiError(422, 'RENEW_FIRST');
        await tx.query('UPDATE subscriptions SET suspended_by_admin = false WHERE id = $1', [s.id]);
        await setStatus(tx, s, s.current_period_end ? 'ACTIVE' : 'TRIAL', 'admin: activated', adminId);
      } else if (b.action === 'extend_trial') {
        if (s.current_period_end) throw new ApiError(422, 'NOT_A_TRIAL');
        const from = s.trial_ends_at && s.trial_ends_at > now ? s.trial_ends_at : now;
        await tx.query('UPDATE subscriptions SET trial_ends_at = $2 WHERE id = $1', [s.id, new Date(from.getTime() + b.days * 86_400_000)]);
        if (!s.suspended_by_admin) await setStatus(tx, s, 'TRIAL', `admin: trial +${b.days} days`, adminId);
      } else if (b.action === 'renew') {
        const end = endsAt(s);
        const from = end && end > now ? end : now;
        await tx.query(
          'UPDATE subscriptions SET current_period_start = coalesce(current_period_start, $2), current_period_end = $3, grace_ends_at = NULL WHERE id = $1',
          [s.id, from, addMonths(from, b.months)]);
        // The unpaid bill for the old period no longer applies.
        await tx.query(`UPDATE invoices SET status = 'VOID' WHERE subscription_id = $1 AND status = 'OPEN'`, [s.id]);
        await tx.query(`UPDATE payments SET status = 'REJECTED', reject_reason = 'ผู้ดูแลต่ออายุให้แล้ว', verified_by = $2, verified_at = now()
                         WHERE hotel_id = $1 AND status = 'PENDING'`, [id, adminId]);
        if (!s.suspended_by_admin) await setStatus(tx, s, 'ACTIVE', `admin: renewed ${b.months} months`, adminId);
      } else if (b.action === 'change_plan') {
        if (!(await tx.query('SELECT 1 FROM plans WHERE id = $1', [b.plan_id])).rowCount) throw new ApiError(422, 'UNKNOWN_PLAN');
        await tx.query('UPDATE subscriptions SET plan_id = $2, next_plan_id = NULL WHERE id = $1', [s.id, b.plan_id]);
        const open = await tx.query(`SELECT 1 FROM invoices WHERE subscription_id = $1 AND status = 'OPEN'`, [s.id]);
        if (open.rowCount) await upsertInvoice(tx, s, b.plan_id);
      } else {
        await tx.query('UPDATE subscriptions SET discount_percent = $2 WHERE id = $1', [s.id, b.percent]);
        s.discount_percent = b.percent;
        const { rows: [open] } = await tx.query(`SELECT plan_id FROM invoices WHERE subscription_id = $1 AND status = 'OPEN'`, [s.id]);
        if (open) await upsertInvoice(tx, s, open.plan_id);
      }
      await audit(tx, id, adminId, `admin.${b.action}`, s.id, b);
    });
    return { ok: true };
  });

  app.get('/api/admin/payments', async (req) => {
    await admin(req);
    const { status } = z.object({ status: z.enum(['PENDING', 'VERIFIED', 'REJECTED']).default('PENDING') }).parse(req.query);
    return (await db.query(
      `SELECT y.id, y.method, y.status, y.amount_satang, y.note, y.reject_reason, y.created_at, y.verified_at, i.number,
              h.name AS hotel_name, u.full_name AS verified_by_name,
              EXISTS (SELECT 1 FROM payment_slips a JOIN payment_slips z ON z.sha256 = a.sha256 AND z.hotel_id <> a.hotel_id
                       WHERE a.payment_id = y.id) AS slip_seen_elsewhere
         FROM payments y JOIN invoices i ON i.id = y.invoice_id JOIN hotels h ON h.id = y.hotel_id
         LEFT JOIN users u ON u.id = y.verified_by
        WHERE y.status = $1 ORDER BY y.created_at DESC LIMIT 200`, [status])).rows;
  });

  app.get('/api/admin/payments/:id/slip', async (req) => {
    await admin(req);
    const { id } = idParams.parse(req.params);
    const { rows: [slip] } = await db.query('SELECT mime, content FROM payment_slips WHERE payment_id = $1', [id]);
    notFound(slip);
    return { mime: slip.mime, base64: (slip.content as Buffer).toString('base64') };
  });

  app.post('/api/admin/payments/:id/review', async (req) => {
    const adminId = await admin(req);
    const { id } = idParams.parse(req.params);
    const b = z.discriminatedUnion('decision', [
      z.object({ decision: z.literal('approve') }),
      z.object({ decision: z.literal('reject'), reason: z.string().trim().min(1).max(300) }),
    ]).parse(req.body);
    await transaction(db, async (tx) => {
      const { rows: [found] } = await tx.query('SELECT hotel_id FROM payments WHERE id = $1', [id]);
      notFound(found);
      const s = (await lockSubscription(tx, found.hotel_id))!; // same lock order as everything else
      const { rows: [payment] } = await tx.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [id]);
      if (payment.status !== 'PENDING') throw new ApiError(409, 'ALREADY_REVIEWED');
      const approve = b.decision === 'approve';
      await tx.query('UPDATE payments SET status = $2, verified_by = $3, verified_at = now(), reject_reason = $4 WHERE id = $1',
        [id, approve ? 'VERIFIED' : 'REJECTED', adminId, b.decision === 'reject' ? b.reason : null]);
      if (approve) {
        if (s.suspended_by_admin) throw new ApiError(409, 'ADMIN_SUSPENDED');
        if (!(await settleInvoice(tx, s, payment.invoice_id, adminId))) throw new ApiError(409, 'INVOICE_NOT_OPEN');
      } else if (b.decision === 'reject') {
        await notify(tx, payment.hotel_id, 'REJECTED', `สลิปไม่ผ่านการตรวจสอบ: ${b.reason}`, `rejected:${id}`);
      }
      await audit(tx, payment.hotel_id, adminId, `payment.${b.decision}`, id, b);
    });
    return { ok: true };
  });

  app.get('/api/admin/account', async (req) => {
    await admin(req);
    return (await db.query('SELECT bank_name, bank_account_name, bank_account_number, promptpay_id, seller_name, seller_address, seller_tax_id, support_email FROM platform_settings')).rows[0];
  });

  app.patch('/api/admin/account', async (req) => {
    const adminId = await admin(req);
    const text = z.string().trim().max(100).nullable();
    const b = z.object({
      bank_name: text, bank_account_name: text, bank_account_number: text,
      promptpay_id: z.string().regex(/^(\d{10}|\d{13}|\d{15})$/).nullable(),
      seller_name: z.string().trim().max(200).nullable(), seller_address: z.string().trim().max(500).nullable(),
      seller_tax_id: z.string().trim().max(30).nullable(), support_email: z.string().email().max(200).nullable(),
    }).partial().strict().parse(req.body);
    const set = setClause(b, 1);
    await transaction(db, async (tx) => {
      await tx.query(`UPDATE platform_settings SET ${set.sql}`, set.values);
      await audit(tx, null, adminId, 'platform.account', null, b);
    });
    return { ok: true };
  });

  app.post('/api/admin/jobs/billing', async (req) => {
    await admin(req);
    return runBilling(db);
  });
}
