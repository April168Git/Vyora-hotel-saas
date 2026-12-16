/**
 * Email: messages are queued in email_outbox inside the same transaction as the change that caused them,
 * then a worker sends them through Resend (RESEND_API_KEY) with retries. Without a key they are logged,
 * which is what local development and the demo use.
 */
import type pg from 'pg';
import type { Tx } from './db.ts';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// RENDER_EXTERNAL_URL is set by Render, so links work before a custom domain exists.
export const appUrl = () => (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:5173').replace(/\/$/, '');

/** Plain, readable layout that works in every mail client. `lines` are text; `link` becomes one button. */
export function render(title: string, lines: string[], link?: { label: string; href: string }) {
  const html = `<!doctype html><html lang="th"><body style="margin:0;background:#CEE7EC;font-family:Arial,sans-serif;color:#1C1C1C">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
<table role="presentation" width="100%" style="max-width:520px;background:#F7F9F9;border-radius:24px" cellpadding="0" cellspacing="0"><tr><td style="padding:28px">
<h1 style="font-size:20px;margin:0 0 16px">${esc(title)}</h1>
${lines.map((l) => `<p style="font-size:15px;line-height:1.6;margin:0 0 12px">${esc(l)}</p>`).join('')}
${link ? `<p style="margin:20px 0"><a href="${esc(link.href)}" style="background:#1C1C1C;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;display:inline-block">${esc(link.label)}</a></p>
<p style="font-size:12px;color:#66707A;word-break:break-all">${esc(link.href)}</p>` : ''}
</td></tr></table></td></tr></table></body></html>`;
  const text = [title, '', ...lines, ...(link ? ['', `${link.label}: ${link.href}`] : [])].join('\n');
  return { html, text };
}

export async function enqueue(tx: Tx | pg.Pool, to: string, subject: string, body: { html: string; text: string }, dedupeKey?: string) {
  await tx.query(
    `INSERT INTO email_outbox (to_email, subject, html, text_body, dedupe_key) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (dedupe_key) DO NOTHING`, [to, subject, body.html, body.text, dedupeKey ?? null]);
}

const NOTICE_SUBJECT: Record<string, string> = {
  INVOICE: 'ใบแจ้งหนี้ค่าแพ็กเกจ', EXPIRING: 'แพ็กเกจใกล้หมดอายุ', PAST_DUE: 'ค้างชำระค่าแพ็กเกจ', EXPIRED: 'ช่วงทดลองใช้สิ้นสุดแล้ว',
  SUSPENDED: 'บัญชีถูกระงับการใช้งาน', PAID: 'ได้รับชำระเงินแล้ว', REJECTED: 'สลิปไม่ผ่านการตรวจสอบ',
};

/** Turns new billing notifications into emails for each hotel owner. */
async function queueNotificationEmails(db: pg.Pool) {
  for (let round = 0; round < 10; round++) {
    if ((await queueBatch(db)) < 50) return;
  }
}

async function queueBatch(db: pg.Pool) {
  const { rows } = await db.query(
    `UPDATE notifications n SET emailed_at = now()
      WHERE n.id IN (SELECT id FROM notifications WHERE emailed_at IS NULL ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING n.id, n.hotel_id, n.kind, n.message, (SELECT name FROM hotels WHERE id = n.hotel_id) AS hotel`);
  for (const n of rows) {
    if (!NOTICE_SUBJECT[n.kind]) continue;
    const { rows: owners } = await db.query(
      `SELECT u.email FROM hotel_memberships m JOIN users u ON u.id = m.user_id WHERE m.hotel_id = $1 AND m.role = 'OWNER' AND m.is_active`, [n.hotel_id]);
    for (const o of owners) {
      await enqueue(db, o.email, `${NOTICE_SUBJECT[n.kind]} · ${n.hotel}`,
        render(NOTICE_SUBJECT[n.kind], [n.hotel, n.message], { label: 'ดูแพ็กเกจและบิล', href: `${appUrl()}/billing` }), `notice:${n.id}:${o.email}`);
    }
  }
  return rows.length;
}

async function send(to: string, subject: string, html: string, text: string) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    // The body holds one-time links, so production logs only who it was for.
    if (process.env.NODE_ENV === 'production') console.log(`[email not configured] not sent: To: ${to} Subject: ${subject}`);
    else console.log(`\n[email not configured] To: ${to}\nSubject: ${subject}\n${text}\n`);
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM ?? 'Hotel <onboarding@resend.dev>', to: [to], subject, html, text }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** One pass: queue notification emails, then send up to 20 messages. Safe to run on several instances. */
export async function runEmailWorker(db: pg.Pool) {
  await queueNotificationEmails(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM email_outbox WHERE sent_at IS NULL AND attempts < 6 AND created_at > now() - interval '3 days'
        ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED`);
    for (const m of rows) {
      try {
        await send(m.to_email, m.subject, m.html, m.text_body);
        await client.query('UPDATE email_outbox SET sent_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1', [m.id]);
      } catch (err) {
        await client.query('UPDATE email_outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1', [m.id, String(err).slice(0, 500)]);
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
