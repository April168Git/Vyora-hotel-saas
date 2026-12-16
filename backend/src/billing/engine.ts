/**
 * Subscription state machine. Callers run these inside a platform-role transaction
 * after locking the subscription row, so jobs and admin actions cannot interleave.
 */
import type pg from 'pg';
import { transaction, type Tx } from '../db.ts';

export const REMINDER_DAYS = 3;
export const GRACE_DAYS = 7;
const DAY = 86_400_000;

export interface Subscription {
  id: string; hotel_id: string; plan_id: string; next_plan_id: string | null; status: string;
  trial_ends_at: Date | null; current_period_start: Date | null; current_period_end: Date | null; grace_ends_at: Date | null;
  discount_percent: number; cancel_at_period_end: boolean; suspended_by_admin: boolean;
}

export function addMonths(from: Date, months: number) {
  const d = new Date(from);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last)); // 31 Jan + 1 month = end of February
  return d;
}

/** Date the hotel's current entitlement runs out. */
export const endsAt = (s: Subscription) => s.current_period_end ?? s.trial_ends_at;

export async function lockSubscription(tx: Tx, hotelId: string): Promise<Subscription | undefined> {
  return (await tx.query('SELECT * FROM subscriptions WHERE hotel_id = $1 FOR UPDATE', [hotelId])).rows[0];
}

export async function setStatus(tx: Tx, s: Subscription, to: string, reason: string, actor: string | null = null) {
  if (s.status === to) return;
  await tx.query('UPDATE subscriptions SET status = $2 WHERE id = $1', [s.id, to]);
  await tx.query(
    'INSERT INTO subscription_events (hotel_id, from_status, to_status, reason, actor_user_id) VALUES ($1,$2,$3,$4,$5)',
    [s.hotel_id, s.status, to, reason, actor]);
  s.status = to;
}

export async function notify(tx: Tx, hotelId: string, kind: string, message: string, dedupeKey: string) {
  await tx.query(
    `INSERT INTO notifications (hotel_id, kind, message, dedupe_key, sent_at) VALUES ($1,$2,$3,$4, now())
     ON CONFLICT (hotel_id, dedupe_key) DO NOTHING`, [hotelId, kind, message, dedupeKey]);
}

async function log(tx: Tx, hotelId: string, job: string, key: string, result: string, detail?: unknown) {
  await tx.query(
    `INSERT INTO billing_logs (hotel_id, job, idempotency_key, result, detail) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (idempotency_key) DO NOTHING`, [hotelId, job, key, result, detail ?? null]);
}

/**
 * Creates the open invoice, or re-prices it. Returns the invoice id.
 * An invoice with a payment waiting for review is left untouched.
 */
export async function upsertInvoice(tx: Tx, s: Subscription, planId: string, now = new Date()) {
  const { rows: [plan] } = await tx.query('SELECT name, price_satang, billing_months FROM plans WHERE id = $1', [planId]);
  const total = Math.round((plan.price_satang * (100 - s.discount_percent)) / 100);
  const end = endsAt(s);
  const start = end && end > now ? end : now;
  const periodEnd = addMonths(start, plan.billing_months);
  const due = start;
  const description = `${plan.name} ${plan.billing_months} เดือน${s.discount_percent ? ` (ส่วนลด ${s.discount_percent}%)` : ''}`;

  const { rows: [open] } = await tx.query(`SELECT * FROM invoices WHERE subscription_id = $1 AND status = 'OPEN' FOR UPDATE`, [s.id]);
  if (open) {
    const pending = await tx.query(`SELECT 1 FROM payments WHERE invoice_id = $1 AND status = 'PENDING'`, [open.id]);
    if (pending.rowCount || (open.plan_id === planId && open.total_satang === total)) return open.id as string;
    await tx.query(
      `UPDATE invoices SET plan_id = $2, total_satang = $3, period_end = $4::timestamptz WHERE id = $1`,
      [open.id, planId, total, addMonths(open.period_start, plan.billing_months)]);
    await tx.query('UPDATE invoice_items SET description = $2, unit_satang = $3 WHERE invoice_id = $1', [open.id, description, total]);
    return open.id as string;
  }
  const { rows: [{ n }] } = await tx.query(`SELECT nextval('invoice_number_seq') AS n`);
  const number = `INV-${now.toISOString().slice(0, 7).replace('-', '')}-${String(n).padStart(5, '0')}`;
  const { rows: [invoice] } = await tx.query(
    `INSERT INTO invoices (hotel_id, subscription_id, plan_id, number, status, period_start, period_end, total_satang, due_at)
     VALUES ($1,$2,$3,$4,'OPEN',$5,$6,$7,$8) RETURNING id`,
    [s.hotel_id, s.id, planId, number, start, periodEnd, total, due]);
  await tx.query('INSERT INTO invoice_items (hotel_id, invoice_id, description, quantity, unit_satang) VALUES ($1,$2,$3,1,$4)',
    [s.hotel_id, invoice.id, description, total]);
  await notify(tx, s.hotel_id, 'INVOICE', `ออกใบแจ้งหนี้ ${number} แล้ว`, `invoice:${invoice.id}`);
  return invoice.id as string;
}

/** True when the hotel's active rooms and staff fit inside the plan's limits. */
export async function planFits(tx: Tx, hotelId: string, planId: string) {
  const { rows: [r] } = await tx.query(
    `SELECT p.max_rooms, p.max_staff,
            (SELECT count(*)::int FROM rooms WHERE hotel_id = $1 AND is_active) AS rooms,
            (SELECT count(*)::int FROM hotel_memberships WHERE hotel_id = $1 AND is_active) AS staff
       FROM plans p WHERE p.id = $2`, [hotelId, planId]);
  return !!r && (r.max_rooms === null || r.rooms <= r.max_rooms) && (r.max_staff === null || r.staff <= r.max_staff);
}

/** Marks an invoice paid and extends the subscription. Activates it automatically. */
export async function settleInvoice(tx: Tx, s: Subscription, invoiceId: string, actor: string | null, now = new Date()) {
  const { rows: [invoice] } = await tx.query(
    `SELECT i.*, p.billing_months, p.price_satang AS plan_price FROM invoices i JOIN plans p ON p.id = i.plan_id
      WHERE i.id = $1 AND i.status = 'OPEN' FOR UPDATE OF i`, [invoiceId]);
  if (!invoice) return false; // already settled: nothing to do

  const end = endsAt(s);
  const lapsed = !end || end <= now || !['ACTIVE', 'TRIAL'].includes(s.status);
  const onTime = s.status === 'ACTIVE' || s.status === 'TRIAL';
  // Paid late but still inside grace: continue from the old end so the grace days are not free.
  const inGrace = ['PAST_DUE', 'GRACE_PERIOD'].includes(s.status) || (onTime && end && end <= now && s.current_period_end);
  const start = !lapsed || inGrace ? end! : now;
  const periodEnd = addMonths(start, invoice.billing_months);

  const { rows: [current] } = await tx.query('SELECT price_satang, billing_months FROM plans WHERE id = $1', [s.plan_id]);
  const monthly = (price: number, months: number) => price / months;
  const downgradeLater = s.status === 'ACTIVE' && !lapsed
    && monthly(invoice.plan_price, invoice.billing_months) < monthly(current.price_satang, current.billing_months);

  await tx.query(`UPDATE invoices SET status = 'PAID', paid_at = $2, period_start = $3, period_end = $4 WHERE id = $1`,
    [invoiceId, now, start, periodEnd]);
  await tx.query(
    `UPDATE subscriptions SET plan_id = $2, next_plan_id = $3, current_period_start = $4, current_period_end = $5,
            grace_ends_at = NULL, cancel_at_period_end = false WHERE id = $1`,
    [s.id, downgradeLater ? s.plan_id : invoice.plan_id, downgradeLater ? invoice.plan_id : null,
      // While a paid period is still running, its start stays put.
      !lapsed && s.current_period_start ? s.current_period_start : start, periodEnd]);
  s.current_period_end = periodEnd;
  await setStatus(tx, s, 'ACTIVE', `payment for ${invoice.number}`, actor);
  await notify(tx, s.hotel_id, 'PAID', `รับชำระ ${invoice.number} แล้ว ใช้งานได้ถึง ${periodEnd.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' })}`,
    `paid:${invoiceId}`);
  return true;
}

/** One pass over one subscription. Safe to run any number of times. */
export async function advance(tx: Tx, s: Subscription, now = new Date()) {
  // A downgrade paid in advance takes effect when the old period would have ended.
  if (s.next_plan_id) {
    const { rows: [paid] } = await tx.query(
      `SELECT period_start FROM invoices WHERE subscription_id = $1 AND status = 'PAID' ORDER BY period_end DESC LIMIT 1`, [s.id]);
    if (paid && paid.period_start <= now) {
      await tx.query('UPDATE subscriptions SET plan_id = next_plan_id, next_plan_id = NULL WHERE id = $1', [s.id]);
      s.plan_id = s.next_plan_id;
    }
  }
  const end = endsAt(s);
  if (!end || ['CANCELLED', 'EXPIRED', 'SUSPENDED'].includes(s.status)) return;
  const key = `${s.id}:${end.toISOString()}`;
  const left = end.getTime() - now.getTime();

  if (left > 0) {
    if (left > REMINDER_DAYS * DAY || s.cancel_at_period_end || s.suspended_by_admin) return;
    const invoiceId = await upsertInvoice(tx, s, s.next_plan_id ?? s.plan_id, now);
    await notify(tx, s.hotel_id, 'EXPIRING', `แพ็กเกจจะหมดอายุใน ${Math.ceil(left / DAY)} วัน ชำระเพื่อใช้งานต่อ`, `expiring:${key}`);
    await log(tx, s.hotel_id, 'reminder', `reminder:${key}`, 'ok', { invoiceId });
    const { rows: [invoice] } = await tx.query('SELECT total_satang, status FROM invoices WHERE id = $1', [invoiceId]);
    if (invoice.total_satang === 0) await settleInvoice(tx, s, invoiceId, null, now); // 100% discount
    return;
  }

  if (s.cancel_at_period_end) {
    await setStatus(tx, s, 'CANCELLED', 'cancelled by owner at period end');
    await tx.query(`UPDATE invoices SET status = 'VOID' WHERE subscription_id = $1 AND status = 'OPEN'`, [s.id]);
  } else if (!s.current_period_end) {
    await setStatus(tx, s, 'EXPIRED', 'trial ended without payment');
    await notify(tx, s.hotel_id, 'EXPIRED', 'ช่วงทดลองใช้สิ้นสุดแล้ว ข้อมูลยังอยู่ครบ ชำระเพื่อใช้งานต่อ', `expired:${key}`);
  } else {
    const graceEnd = new Date(end.getTime() + GRACE_DAYS * DAY);
    if (now >= graceEnd) {
      await setStatus(tx, s, 'SUSPENDED', 'grace period ended');
      await notify(tx, s.hotel_id, 'SUSPENDED', 'ระงับการใช้งานเนื่องจากค้างชำระ ข้อมูลยังอยู่ครบ', `suspended:${key}`);
    } else {
      await upsertInvoice(tx, s, s.next_plan_id ?? s.plan_id, now);
      await tx.query('UPDATE subscriptions SET grace_ends_at = $2 WHERE id = $1', [s.id, graceEnd]);
      // First day is PAST_DUE, then GRACE_PERIOD until grace_ends_at.
      await setStatus(tx, s, now.getTime() - end.getTime() < DAY ? 'PAST_DUE' : 'GRACE_PERIOD', 'period ended unpaid');
      await notify(tx, s.hotel_id, 'PAST_DUE', `ค้างชำระ กรุณาชำระภายใน ${graceEnd.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' })}`, `pastdue:${key}`);
    }
  }
  await log(tx, s.hotel_id, 'lifecycle', `lifecycle:${key}:${s.status}`, s.status);
}

export async function runBilling(platform: pg.Pool, now = new Date()) {
  const { rows } = await platform.query('SELECT hotel_id FROM subscriptions');
  let failed = 0;
  for (const { hotel_id } of rows) {
    try {
      await transaction(platform, async (tx) => advance(tx, (await lockSubscription(tx, hotel_id))!, now));
    } catch (e) {
      failed++; // one broken hotel must not stop the others
      await platform.query(
        `INSERT INTO billing_logs (hotel_id, job, idempotency_key, result, detail) VALUES ($1,'error',$2,'failed',$3)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [hotel_id, `error:${hotel_id}:${now.toISOString().slice(0, 13)}`, { message: (e as Error).message }]);
    }
  }
  return { checked: rows.length, failed };
}
