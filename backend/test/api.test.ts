// Runs against a real PostgreSQL. TEST_ADMIN_URL must be a superuser connection; the test database is recreated.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import '../src/db.ts';
import { trustHops, buildApp } from '../src/app.ts';
import { migrate } from '../scripts/migrate.ts';
import { runBilling } from '../src/billing/engine.ts';
import { runEmailWorker } from '../src/email.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { crc16, promptPayPayload } from '../src/billing/promptpay.ts';

const adminUrl = process.env.TEST_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const DB = 'hotel_saas_test';
const urlFor = (user?: string, password?: string) => {
  const u = new URL(adminUrl);
  u.pathname = `/${DB}`;
  if (user) { u.username = user; u.password = password!; }
  return u.toString();
};

let app: Awaited<ReturnType<typeof buildApp>>;
let pools: { app: pg.Pool; platform: pg.Pool };
let admin: pg.Client;
let seq = 0;

const day = (offset: number) =>
  new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10); // Asia/Bangkok

async function call(token: string | null, hotel: string | null, method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method, url, payload: body,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(hotel && { 'x-hotel-id': hotel }), ...headers },
  });
  return { status: res.statusCode, body: res.json() };
}

async function newHotel(planCode = 'STARTER') {
  const n = ++seq;
  const r = await call(null, null, 'POST', '/api/auth/register-hotel',
    { hotelName: `Hotel ${n}`, ownerName: 'Owner', email: `owner${n}@example.com`, password: 'correct-horse-battery', planCode, acceptTerms: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const { token, hotelId } = r.body;
  const as = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, headers?: Record<string, string>) =>
    call(token, hotelId, method, url, body, headers);
  const type = (await as('POST', '/api/room-types', { name: 'Deluxe', base_rate_satang: 100000, capacity: 2 })).body.id;
  const room = async (number: string) => (await as('POST', '/api/rooms', { room_type_id: type, number })).body.id as string;
  const guest = (await as('POST', '/api/guests', { full_name: 'Somchai', phone: '0800000000' })).body.id;
  const book = (roomId: string | null, from: number, to: number, extra: object = {}) =>
    as('POST', '/api/reservations', {
      guest_id: guest, room_type_id: type, room_id: roomId, check_in: day(from), check_out: day(to), channel: 'PHONE', ...extra,
    });
  const staff = async (role: string) => {
    const email = `staff${++seq}@example.com`;
    const created = await as('POST', '/api/staff', { email, fullName: role, password: 'correct-horse-battery', role });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await call(null, null, 'POST', '/api/auth/login', { email, password: 'correct-horse-battery' });
    return (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, headers?: Record<string, string>) =>
      call(login.body.token, hotelId, method, url, body, headers);
  };
  return { token, hotelId, as, type, room, guest, book, staff };
}

const pay = (key: string) => ({ 'idempotency-key': key });

before(async () => {
  const root = new pg.Client({ connectionString: adminUrl });
  await root.connect();
  await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await root.query(`CREATE DATABASE ${DB}`);
  await root.end();
  const setup = new pg.Client({ connectionString: urlFor() });
  await setup.connect();
  for (const r of ['anon', 'authenticated']) {
    await setup.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN CREATE ROLE ${r} NOLOGIN; END IF; END $$`);
    await setup.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${r}`);   // what Supabase does
  }
  await setup.end();
  await migrate(urlFor(), 'test-app-pw', 'test-platform-pw');
  await migrate(urlFor(), 'test-app-pw', 'test-platform-pw'); // re-running is safe
  pools = {
    app: new pg.Pool({ connectionString: urlFor('hotel_app', 'test-app-pw') }),
    platform: new pg.Pool({ connectionString: urlFor('hotel_platform', 'test-platform-pw') }),
  };
  admin = new pg.Client({ connectionString: urlFor() });
  await admin.connect();
  app = await buildApp(pools, { loginLimit: 1000, requestLimit: 100_000, logger: !!process.env.LOG, exposeToken: true });
});

after(async () => {
  await app.close();
  await Promise.all([pools.app.end(), pools.platform.end(), admin.end()]);
});

describe('tenant isolation', () => {
  it('a user cannot enter or reference another hotel', async () => {
    const a = await newHotel();
    const b = await newHotel();
    const roomB = await b.room('101');

    assert.equal((await call(a.token, b.hotelId, 'GET', '/api/rooms')).status, 403);
    assert.equal((await a.as('GET', '/api/rooms')).body.length, 0);
    assert.equal((await a.as('PATCH', `/api/rooms/${roomB}`, { number: 'x' })).status, 404);
    assert.equal((await a.as('GET', `/api/guests/${b.guest}`)).status, 404);
    assert.notEqual((await a.book(roomB, 1, 2)).status, 201);
    assert.equal((await a.as('POST', '/api/rooms', { room_type_id: b.type, number: '9' })).status, 422);
  });

  it('the database blocks cross-tenant reads even without an application filter', async () => {
    const a = await newHotel();
    await a.room('101');
    const { rows: none } = await pools.app.query('SELECT * FROM rooms');
    assert.equal(none.length, 0, 'no tenant set means no rows');
  });
});

describe('auth and roles', () => {
  it('rejects anonymous, wrong password and logged-out tokens', async () => {
    const h = await newHotel();
    assert.equal((await call(null, h.hotelId, 'GET', '/api/rooms')).status, 401);
    assert.equal((await call(null, null, 'POST', '/api/auth/login', { email: 'owner1@example.com', password: 'nope' })).status, 401);
    await call(h.token, null, 'POST', '/api/auth/logout');
    assert.equal((await h.as('GET', '/api/rooms')).status, 401);
  });

  it('limits what each role can do', async () => {
    const h = await newHotel();
    const roomId = await h.room('101');
    const reception = await h.staff('RECEPTION');
    const housekeeping = await h.staff('HOUSEKEEPING');
    assert.equal((await reception('POST', '/api/rooms', { room_type_id: h.type, number: '2' })).status, 403);
    assert.equal((await reception('GET', '/api/dashboard')).body.revenue, null);
    assert.equal((await housekeeping('GET', '/api/reservations')).status, 403);
    assert.equal((await housekeeping('GET', '/api/guests')).status, 403);
    const booking = (await h.book(roomId, 1, 2)).body.id;
    assert.equal((await reception('POST', `/api/reservations/${booking}/payments`,
      { kind: 'REFUND', method: 'CASH', amount_satang: 1 }, pay('refund-key-1'))).status, 403);
  });
});

describe('subscription gate and plan limits', () => {
  it('an expired trial is read-only and data is kept', async () => {
    const h = await newHotel();
    await h.room('101');
    await admin.query(`UPDATE subscriptions SET trial_ends_at = now() - interval '1 minute' WHERE hotel_id = $1`, [h.hotelId]);
    assert.equal((await h.as('POST', '/api/guests', { full_name: 'x' })).status, 402);
    assert.equal((await h.as('GET', '/api/rooms')).body.length, 1);
    await admin.query(`UPDATE subscriptions SET status = 'ACTIVE' WHERE hotel_id = $1`, [h.hotelId]);
    assert.equal((await h.as('POST', '/api/guests', { full_name: 'x' })).status, 201);
  });

  it('enforces the room limit under concurrent requests', async () => {
    const h = await newHotel();
    for (let i = 0; i < 19; i++) await h.room(String(100 + i));
    const results = await Promise.all(['200', '201', '202'].map((number) =>
      h.as('POST', '/api/rooms', { room_type_id: h.type, number })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 403, 403]);
  });
});

describe('reservations', () => {
  it('prevents double booking, including simultaneous requests, and allows back-to-back', async () => {
    const h = await newHotel();
    const r = await h.room('101');
    const race = await Promise.all([h.book(r, 1, 3), h.book(r, 2, 4), h.book(r, 1, 3)]);
    assert.equal(race.filter((x) => x.status === 201).length, 1);
    const winner = (await h.as('GET', '/api/reservations')).body[0];
    assert.equal((await h.as('POST', '/api/reservations/' + winner.id + '/cancel', { reason: 'test' })).status, 201);
    assert.equal((await h.book(r, 1, 3)).status, 201);
    assert.equal((await h.book(r, 3, 5)).status, 201, 'check-out day can be the next check-in day');
    assert.equal((await h.as('GET', `/api/availability?from=${day(2)}&to=${day(3)}`)).body.length, 0);
    assert.equal((await h.as('GET', `/api/availability?from=${day(5)}&to=${day(6)}`)).body.length, 1);
  });

  it('validates dates, capacity and input', async () => {
    const h = await newHotel();
    const r = await h.room('101');
    assert.equal((await h.book(r, 3, 3)).status, 422);
    assert.equal((await h.book(r, -1, 1)).status, 422);
    assert.equal((await h.book(r, 1, 2, { adults: 3 })).status, 422);
    assert.equal((await h.book(r, 1, 2, { nightly_rate_satang: -1 })).status, 400);
    assert.equal((await h.book(r, 1, 2, { discount_satang: 100001 })).status, 422);
  });
});

describe('front desk', () => {
  it('walk-in, extra charge, extend, pay, check out, clean, inspect', async () => {
    const h = await newHotel();
    const r = await h.room('101');
    const walkIn = await h.book(r, 0, 2, { walk_in: true, discount_satang: 10001 });
    assert.equal(walkIn.status, 201, JSON.stringify(walkIn.body));
    const url = `/api/reservations/${walkIn.body.id}`;

    assert.equal((await h.as('POST', `${url}/charges`, { category: 'MINIBAR', description: 'Water', amount_satang: 5000 })).status, 201);
    assert.equal((await h.as('POST', `${url}/extend`, { check_out: day(3) })).status, 201);
    let folio = (await h.as('GET', `${url}/folio`)).body;
    assert.equal(folio.total_satang, 3 * 100000 - 10001 + 5000);

    // Leaving on arrival day: one night + extras.
    assert.equal((await h.as('POST', `${url}/check-out`, {})).body.error, 'BALANCE_DUE');
    const due = 100000 - 5001 + 5000;
    const body = { kind: 'PAYMENT', method: 'PROMPTPAY', amount_satang: due };
    const first = await h.as('POST', `${url}/payments`, body, pay('pay-key-0001'));
    const again = await h.as('POST', `${url}/payments`, body, pay('pay-key-0001'));
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.id, first.body.id);
    assert.equal((await h.as('POST', `${url}/payments`, { ...body, amount_satang: 1 }, pay('pay-key-0001'))).status, 409);

    const out = await h.as('POST', `${url}/check-out`, {});
    assert.equal(out.status, 201, JSON.stringify(out.body));
    folio = (await h.as('GET', `${url}/folio`)).body;
    assert.equal(folio.balance_satang, 0);

    const dash = (await h.as('GET', '/api/dashboard')).body;
    assert.equal(dash.rooms.cleaning, 1);
    assert.equal(dash.revenue.earned_today, due);
    assert.equal(dash.revenue.received_today, due);
    assert.equal(dash.departures_today, 1, 'same-day departure is counted');

    assert.equal((await h.book(r, 0, 1, { walk_in: true })).body.error, 'ROOM_NOT_CLEAN');
    const task = (await h.as('GET', '/api/housekeeping')).body[0].id;
    for (const status of ['IN_PROGRESS', 'DONE', 'INSPECTED']) {
      assert.equal((await h.as('PATCH', `/api/housekeeping/${task}`, { status })).status, 200);
    }
    assert.equal((await h.as('GET', '/api/rooms')).body[0].status, 'AVAILABLE');
  });

  it('change room keeps the price; extend cannot overlap another booking', async () => {
    const h = await newHotel();
    const r1 = await h.room('101');
    const r2 = await h.room('102');
    const stay = (await h.book(r1, 0, 1, { walk_in: true })).body.id;
    await h.book(r2, 1, 2);
    assert.equal((await h.as('POST', `/api/reservations/${stay}/change-room`, { room_id: r2 })).status, 201);
    assert.equal((await h.as('POST', `/api/reservations/${stay}/extend`, { check_out: day(2) })).body.error, 'ROOM_ALREADY_BOOKED');
    const folio = (await h.as('GET', `/api/reservations/${stay}/folio`)).body;
    assert.equal(folio.total_satang, 100000, 'failed extension adds no charge');
    assert.equal(folio.reservation.room_number, '102');
  });

  it('a deposit is cash received, not revenue', async () => {
    const h = await newHotel();
    const booking = (await h.book(await h.room('101'), 2, 3)).body.id;
    await h.as('POST', `/api/reservations/${booking}/payments`, { kind: 'DEPOSIT', method: 'CASH', amount_satang: 30000 }, pay('deposit-0001'));
    const { revenue } = (await h.as('GET', '/api/dashboard')).body;
    assert.equal(revenue.earned_today, 0);
    assert.equal(revenue.received_today, 30000);
    assert.equal((await h.as('POST', `/api/reservations/${booking}/payments`,
      { kind: 'REFUND', method: 'CASH', amount_satang: 30001 }, pay('refund-0001'))).status, 422);
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM audit_logs WHERE hotel_id = $1', [h.hotelId]);
    assert.ok(rows[0].n >= 4);
  });
});

describe('settings, VAT and plans', () => {
  it('VAT is off by default, per hotel, and applies only to new bookings', async () => {
    const h = await newHotel();
    const r = await h.room('101');
    const before = (await h.book(r, 1, 2)).body.id;
    assert.equal((await h.as('PATCH', '/api/settings', { vat_rate_bp: 700, vat_mode: 'ADDED' })).status, 200);
    const added = (await h.book(r, 2, 3)).body.id;
    await h.as('PATCH', '/api/settings', { vat_mode: 'INCLUDED' });
    const included = (await h.book(r, 3, 4)).body.id;
    const get = async (id: string) => (await h.as('GET', `/api/reservations/${id}/folio`)).body;
    assert.deepEqual([(await get(before)).vat_satang, (await get(before)).total_satang], [0, 100000]);
    assert.deepEqual([(await get(added)).vat_satang, (await get(added)).total_satang], [7000, 107000]);
    assert.deepEqual([(await get(included)).vat_satang, (await get(included)).total_satang], [6542, 100000]);
    const manager = await h.staff('MANAGER');
    assert.equal((await manager('PATCH', '/api/settings', { vat_rate_bp: 0 })).status, 403);
  });

  it('only a platform admin can edit plans; new limits apply', async () => {
    const h = await newHotel();
    const plan = (await call(null, null, 'GET', '/api/plans')).body.find((p: any) => p.code === 'ENTERPRISE');
    assert.equal((await h.as('PATCH', `/api/admin/plans/${plan.id}`, { price_satang: 1 })).status, 403);
    const me = (await h.as('GET', '/api/me')).body;
    await admin.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [me.id]);
    assert.equal((await h.as('PATCH', `/api/admin/plans/${plan.id}`, { price_satang: 1234500 })).status, 200);
    const created = await h.as('POST', '/api/admin/plans', {
      code: 'TINY', name: 'Tiny', price_satang: 100, billing_months: 1, max_rooms: 1, max_staff: 1, storage_mb: null, features: [], is_active: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const tiny = await newHotel('TINY');
    await tiny.room('1');
    assert.equal((await tiny.as('POST', '/api/rooms', { room_type_id: tiny.type, number: '2' })).status, 403);
  });

  it('dashboard and finance report real totals', async () => {
    const h = await newHotel();
    const stay = (await h.book(await h.room('101'), 0, 1, { walk_in: true })).body.id;
    await h.as('POST', `/api/reservations/${stay}/payments`, { kind: 'PAYMENT', method: 'CASH', amount_satang: 100000 }, pay('fin-pay-01'));
    await h.as('POST', '/api/expenses', { category: 'ซักรีด', description: 'x', amount_satang: 2500, spent_on: day(0) });
    const f = (await h.as('GET', `/api/finance?from=${day(0)}&to=${day(0)}`)).body;
    assert.deepEqual([f.earned_satang, f.received_satang, f.expense_satang], [100000, 100000, 2500]);
    const last = (await h.as('GET', '/api/dashboard')).body.series.at(-1);
    assert.deepEqual([last.room_nights, last.earned, last.received], [1, 100000, 100000]);
    const reception = await h.staff('RECEPTION');
    assert.equal((await reception('GET', '/api/dashboard')).body.series[0].earned, undefined);
  });
});

describe('subscription billing', () => {
  const PNG = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, n, n]).toString('base64');
  const inDays = (d: number) => new Date(Date.now() + d * 86_400_000);
  let n = 0;

  async function platformAdmin() {
    const h = await newHotel();
    const me = (await h.as('GET', '/api/me')).body;
    await admin.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [me.id]);
    return h;
  }
  const state = async (hotelId: string) => (await admin.query('SELECT * FROM subscriptions WHERE hotel_id = $1', [hotelId])).rows[0];
  const open = async (h: any) => (await h.as('GET', '/api/billing')).body.invoices.find((i: any) => i.status === 'OPEN');
  const submit = (h: any, invoice: string) =>
    h.as('POST', '/api/billing/payments', { invoice_id: invoice, method: 'BANK_TRANSFER', mime: 'image/png', slip_base64: PNG(++n) });

  it('builds a PromptPay payload matching the published reference', () => {
    assert.equal(promptPayPayload('000-000-0000', 422),
      '00020101021229370016A000000677010111011300660000000005802TH530376454044.226304E469');
    assert.equal(crc16('123456789'), '29B1');
  });

  it('trial: reminder and one invoice, then expiry, then payment reactivates', async () => {
    const boss = await platformAdmin();
    const h = await newHotel();
    await runBilling(pools.platform, inDays(1));
    assert.equal(await open(h), undefined, 'too early to bill');
    await runBilling(pools.platform, inDays(5));
    await runBilling(pools.platform, inDays(5));
    let data = (await h.as('GET', '/api/billing')).body;
    assert.equal(data.invoices.length, 1);
    assert.equal(data.invoices[0].total_satang, 99000);
    assert.equal(data.notifications.filter((x: any) => x.kind === 'EXPIRING').length, 1);

    await runBilling(pools.platform, inDays(8));
    assert.equal((await state(h.hotelId)).status, 'EXPIRED');
    assert.equal((await h.as('POST', '/api/guests', { full_name: 'x' })).status, 402);

    const invoice = (await open(h)).id;
    assert.equal((await submit(h, invoice)).status, 201, 'can still pay while read-only');
    assert.equal((await submit(h, invoice)).body.error, 'PAYMENT_PENDING');
    const pending = (await boss.as('GET', '/api/admin/payments')).body[0];
    assert.equal((await boss.as('GET', `/api/admin/payments/${pending.id}/slip`)).body.mime, 'image/png');
    assert.equal((await h.as('POST', `/api/admin/payments/${pending.id}/review`, { decision: 'approve' })).status, 403);
    assert.equal((await boss.as('POST', `/api/admin/payments/${pending.id}/review`, { decision: 'approve' })).status, 200);
    assert.equal((await boss.as('POST', `/api/admin/payments/${pending.id}/review`, { decision: 'approve' })).status, 409);
    const s = await state(h.hotelId);
    assert.equal(s.status, 'ACTIVE');
    assert.ok(s.current_period_end > inDays(27) && s.current_period_end < inDays(32));
    assert.equal((await h.as('POST', '/api/guests', { full_name: 'x' })).status, 201);
  });

  it('paid plan: PAST_DUE -> GRACE_PERIOD -> SUSPENDED, data kept, late payment restores', async () => {
    const boss = await platformAdmin();
    const h = await newHotel();
    await h.room('101');
    await boss.as('POST', `/api/admin/hotels/${h.hotelId}/actions`, { action: 'renew', months: 1 });
    const end = (await state(h.hotelId)).current_period_end as Date;
    const after = (days: number) => new Date(end.getTime() + days * 86_400_000);
    for (const [days, status] of [[0.1, 'PAST_DUE'], [2, 'GRACE_PERIOD'], [6.9, 'GRACE_PERIOD'], [7.1, 'SUSPENDED']] as const) {
      await runBilling(pools.platform, after(days));
      assert.equal((await state(h.hotelId)).status, status);
    }
    assert.equal((await h.as('GET', '/api/rooms')).body.length, 1);
    await submit(h, (await open(h)).id);
    const id = (await boss.as('GET', '/api/admin/payments')).body[0].id;
    await boss.as('POST', `/api/admin/payments/${id}/review`, { decision: 'approve' });
    assert.equal((await state(h.hotelId)).status, 'ACTIVE');
  });

  it('reject, discount, plan change, admin suspension and cancellation', async () => {
    const boss = await platformAdmin();
    const h = await newHotel();
    const act = (body: object) => boss.as('POST', `/api/admin/hotels/${h.hotelId}/actions`, body);
    const plans = (await h.as('GET', '/api/plans')).body;
    const pro = plans.find((p: any) => p.code === 'PROFESSIONAL');

    assert.equal((await h.as('POST', '/api/billing/invoices', { plan_id: pro.id })).status, 201);
    await act({ action: 'discount', percent: 50 });
    assert.equal((await open(h)).total_satang, pro.price_satang / 2);
    const slip = { invoice_id: (await open(h)).id, method: 'PROMPTPAY', mime: 'image/png', slip_base64: PNG(200) };
    await h.as('POST', '/api/billing/payments', slip);
    const pid = (await boss.as('GET', '/api/admin/payments')).body[0].id;
    await boss.as('POST', `/api/admin/payments/${pid}/review`, { decision: 'reject', reason: 'ยอดไม่ตรง' });
    assert.equal((await h.as('POST', '/api/billing/payments', slip)).body.error, 'SLIP_ALREADY_USED');
    assert.equal((await h.as('POST', '/api/billing/payments', { ...slip, slip_base64: Buffer.from('<script>').toString('base64') })).body.error, 'SLIP_BAD_FILE');

    await act({ action: 'suspend', reason: 'test' });
    assert.equal((await h.as('POST', '/api/guests', { full_name: 'x' })).status, 402);
    await submit(h, (await open(h)).id);
    const second = (await boss.as('GET', '/api/admin/payments')).body[0].id;
    assert.equal((await boss.as('POST', `/api/admin/payments/${second}/review`, { decision: 'approve' })).body.error, 'ADMIN_SUSPENDED');
    await act({ action: 'activate' });
    assert.equal((await boss.as('POST', `/api/admin/payments/${second}/review`, { decision: 'approve' })).status, 200);
    let s = await state(h.hotelId);
    assert.equal(s.plan_id, pro.id);

    assert.equal((await h.as('POST', '/api/billing/cancel', { cancel: true })).status, 200);
    await runBilling(pools.platform, new Date(s.current_period_end.getTime() + 1000));
    s = await state(h.hotelId);
    assert.equal(s.status, 'CANCELLED');

    const overview = (await boss.as('GET', '/api/admin/overview')).body;
    assert.ok(overview.revenue >= pro.price_satang / 2 && overview.arr === overview.mrr * 12);
    const detail = (await boss.as('GET', `/api/admin/hotels/${h.hotelId}`)).body;
    assert.ok(detail.events.length >= 3);
    assert.equal((await h.as('GET', '/api/admin/hotels')).status, 403);
  });

  it('only the owner can see billing', async () => {
    const h = await newHotel();
    const manager = await h.staff('MANAGER');
    assert.equal((await manager('GET', '/api/billing')).status, 403);
  });
});

describe('analytics', () => {
  it('computes KPIs from real data, excludes VAT and deposits, and compares periods', async () => {
    const h = await newHotel();
    await h.as('PATCH', '/api/settings', { vat_rate_bp: 700, vat_mode: 'ADDED' });
    const r1 = await h.room('101');
    await h.room('102');
    const stay = (await h.book(r1, 0, 2, { walk_in: true })).body.id;           // 2 nights x 1000 (+7% VAT added)
    await h.as('POST', `/api/reservations/${stay}/charges`, { category: 'FOOD', description: 'x', amount_satang: 20000 });
    await h.as('POST', `/api/reservations/${stay}/payments`, { kind: 'PAYMENT', method: 'CASH', amount_satang: 50000 }, pay('an-pay-01'));
    const later = (await h.book(null, 5, 6)).body.id;
    await h.as('POST', `/api/reservations/${later}/payments`, { kind: 'DEPOSIT', method: 'PROMPTPAY', amount_satang: 30000 }, pay('an-dep-01'));
    await h.as('POST', `/api/reservations/${(await h.book(null, 7, 8)).body.id}/cancel`, { reason: 'x' });
    await h.as('POST', '/api/expenses', { category: 'ของใช้', description: 'x', amount_satang: 10000, spent_on: day(0), kind: 'DIRECT' });
    await h.as('POST', '/api/expenses', { category: 'ค่าไฟ', description: 'x', amount_satang: 5000, spent_on: day(0) });

    const a = (await h.as('GET', `/api/analytics?from=${day(0)}&to=${day(1)}`)).body;
    const k = a.kpi;
    assert.equal(a.rooms, 2);
    assert.deepEqual([k.room_nights, k.available_room_nights, k.occupancy], [2, 4, 0.5]);
    assert.deepEqual([k.room_revenue, k.extra_revenue, k.revenue, k.vat], [200000, 20000, 220000, 15400]);
    assert.deepEqual([k.adr, k.revpar], [100000, 50000]);
    assert.equal(k.received, 80000, 'deposit is cash received, not revenue');
    assert.deepEqual([k.gross_profit, k.net_profit], [210000, 205000]);
    assert.deepEqual([k.bookings, k.cancellations, k.walk_ins], [3, 1, 1]);
    assert.equal(k.cancellation_rate, 1 / 3);
    assert.equal(k.revenue_per_guest, 220000);
    assert.equal(a.daily.length, 2);
    assert.equal(a.previous.kpi.revenue, 0);
    assert.deepEqual(a.revenue_by_category, [{ label: 'FOOD', value: 20000 }]);

    const reception = await h.staff('RECEPTION');
    assert.equal((await reception('GET', `/api/analytics?from=${day(0)}&to=${day(1)}`)).status, 403);
    await admin.query(`UPDATE subscriptions SET status = 'ACTIVE', current_period_end = now() + interval '30 days',
      plan_id = (SELECT id FROM plans WHERE code = 'STARTER') WHERE hotel_id = $1`, [h.hotelId]);
    assert.equal((await h.as('GET', `/api/analytics?from=${day(0)}&to=${day(1)}`)).body.error, 'PLAN_FEATURE');
  });
});

describe('hotel logo', () => {
  it('owner uploads a checked image; anyone can load it; bad files and other roles are refused', async () => {
    const h = await newHotel();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
    assert.equal((await h.as('POST', '/api/settings/logo', { mime: 'image/png', base64: png })).status, 201);
    const v = (await h.as('GET', '/api/me')).body.hotels[0].logo_version;
    assert.ok(v > 0);
    const res = await app.inject({ method: 'GET', url: `/api/hotels/${h.hotelId}/logo` });
    assert.equal(res.headers['content-type'], 'image/png');
    assert.equal(res.rawPayload.toString('base64'), png);
    const svg = Buffer.from('<svg onload="alert(1)"/>').toString('base64');
    assert.equal((await h.as('POST', '/api/settings/logo', { mime: 'image/png', base64: svg })).body.error, 'LOGO_BAD_FILE');
    assert.equal((await h.as('POST', '/api/settings/logo', { mime: 'image/svg+xml', base64: svg })).status, 400);
    const manager = await h.staff('MANAGER');
    assert.equal((await manager('POST', '/api/settings/logo', { remove: true })).status, 403);
    assert.equal((await h.as('POST', '/api/settings/logo', { remove: true })).status, 201);
    assert.equal((await app.inject({ method: 'GET', url: `/api/hotels/${h.hotelId}/logo` })).statusCode, 404);
  });
});

describe('rates, restrictions and extras', () => {
  const isoDow = (offset: number) => ((new Date(`${day(offset)}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const nextFriday = () => { let f = 1; while (isoDow(f) !== 5) f++; return f; };

  it('prices each night: weekend -> season -> festival -> daily -> extra guests -> length-of-stay', async () => {
    const h = await newHotel();
    const room = await h.room('101');
    await h.as('PATCH', `/api/room-types/${h.type}`, { capacity: 4, weekend_rate_satang: 150000, extra_adult_satang: 30000, extra_child_satang: 10000 });
    const f = nextFriday();
    const [thu, fri, sat, sun] = [day(f - 1), day(f), day(f + 1), day(f + 2)];
    const rule = (body: object) => h.as('POST', '/api/rate-rules', body);
    assert.equal((await rule({ kind: 'SEASON', name: 'High', room_type_id: null, start_date: day(0), end_date: day(f + 10), adjust: 'PERCENT', value: 2000 })).status, 201);
    assert.equal((await rule({ kind: 'FESTIVAL', name: 'เทศกาล', room_type_id: h.type, start_date: sat, end_date: sat, adjust: 'FIXED', value: 200000 })).status, 201);
    assert.equal((await h.as('POST', '/api/rate-rules/daily', { room_type_id: h.type, dates: [thu], rate_satang: 90000 })).status, 201);
    assert.equal((await h.as('POST', '/api/los-discounts', { room_type_id: null, min_nights: 3, percent_bp: 1000 })).status, 201);

    const q = (await h.as('GET', `/api/rates/quote?room_type_id=${h.type}&check_in=${thu}&check_out=${sun}&adults=3&children=1`)).body;
    assert.deepEqual(q.nights.map((n: any) => [n.room, n.extra_guests, n.total]), [[90000, 40000, 117000], [180000, 40000, 198000], [200000, 40000, 216000]]);
    assert.deepEqual(q.nights.map((n: any) => n.rule?.kind ?? null), ['DAILY', 'SEASON', 'FESTIVAL']);
    assert.equal(q.total, 531000);

    const booking = await h.book(room, f - 1, f + 2, { adults: 3, children: 1 });
    assert.equal(booking.status, 201, JSON.stringify(booking.body));
    const folio = (await h.as('GET', `/api/reservations/${booking.body.id}/folio`)).body;
    assert.deepEqual(folio.reservation.night_rates, [117000, 198000, 216000]);
    assert.equal(folio.total_satang, 531000);
    // A manual price replaces the calculated one.
    await h.as('PATCH', `/api/reservations/${booking.body.id}`, { nightly_rate_satang: 100000 });
    assert.equal((await h.as('GET', `/api/reservations/${booking.body.id}/folio`)).body.total_satang, 300000);
  });

  it('extension nights use their own date prices', async () => {
    const h = await newHotel();
    const stay = (await h.book(await h.room('101'), 0, 1, { walk_in: true })).body.id;
    await h.as('POST', '/api/rate-rules/daily', { room_type_id: h.type, dates: [day(1)], rate_satang: 70000 });
    assert.equal((await h.as('POST', `/api/reservations/${stay}/extend`, { check_out: day(2) })).status, 201);
    const f = (await h.as('GET', `/api/reservations/${stay}/folio`)).body;
    assert.deepEqual(f.charges.filter((c: any) => c.service_date === day(1)).map((c: any) => c.amount_satang), [70000]);
  });

  it('stop sell and minimum stay are enforced; only managers can override', async () => {
    const h = await newHotel();
    const room = await h.room('101');
    await h.as('POST', '/api/stay-rules', { room_type_id: null, start_date: day(10), end_date: day(10), stop_sell: true, note: 'ปิดปรับปรุง' });
    await h.as('POST', '/api/stay-rules', { room_type_id: h.type, start_date: day(20), end_date: day(25), min_stay: 3 });
    assert.equal((await h.book(room, 10, 11)).body.error, 'STOP_SELL');
    const reception = await h.staff('RECEPTION');
    const asReception = { guest_id: h.guest, room_type_id: h.type, room_id: room, check_in: day(9), check_out: day(11), channel: 'PHONE', override_restrictions: true };
    assert.equal((await reception('POST', '/api/reservations', asReception)).body.error, 'STOP_SELL');
    assert.equal((await h.book(room, 9, 11, { override_restrictions: true })).status, 201);
    assert.equal((await h.book(room, 21, 22)).body.error, 'MIN_STAY');
    assert.equal((await h.book(room, 21, 24)).status, 201);
    assert.equal((await reception('POST', '/api/stay-rules', { room_type_id: null, start_date: day(1), end_date: day(1), stop_sell: true })).status, 403);
  });

  it('extra requests: quoted before arrival, charged and sent to housekeeping at check-in, voided on cancel', async () => {
    const h = await newHotel();
    const items = (await h.as('GET', '/api/rates/setup')).body.extra_items;
    const crib = items.find((i: any) => i.name === 'เตียงเด็ก');
    const pillow = items.find((i: any) => i.name === 'หมอนเพิ่ม');
    const later = (await h.book(await h.room('102'), 5, 7, { extras: [{ item_id: crib.id, quantity: 1 }] })).body.id;
    assert.equal((await h.as('GET', `/api/reservations/${later}/folio`)).body.total_satang, 200000 + 40000);

    const stay = (await h.book(await h.room('101'), 0, 2, { walk_in: true, extras: [{ item_id: crib.id, quantity: 1 }, { item_id: pillow.id, quantity: 2, note: 'นุ่ม' }] })).body.id;
    let f = (await h.as('GET', `/api/reservations/${stay}/folio`)).body;
    assert.deepEqual(f.charges.filter((c: any) => c.category === 'EXTRA').map((c: any) => c.amount_satang), [40000]);
    assert.equal(f.extras.filter((x: any) => x.status === 'POSTED').length, 2);
    const tasks = (await h.as('GET', '/api/housekeeping')).body.filter((t: any) => t.kind === 'REQUEST');
    assert.equal(tasks.length, 2);
    assert.ok(tasks.some((t: any) => t.note.includes('นุ่ม')));
    assert.equal((await h.as('POST', `/api/reservations/${stay}/extras`, { item_id: pillow.id, quantity: 9 })).body.error, 'TOO_MANY');
    const x = f.extras.find((e: any) => e.name === 'เตียงเด็ก');
    assert.equal((await h.as('POST', `/api/reservations/${stay}/extras/${x.id}/cancel`, {})).status, 201);
    f = (await h.as('GET', `/api/reservations/${stay}/folio`)).body;
    assert.equal(f.total_satang, 200000);
  });

  it('rate calendar shows demand and suggests a higher price for a nearly full night', async () => {
    const h = await newHotel();
    await h.book(await h.room('101'), 3, 4);
    const cal = (await h.as('GET', `/api/rates/calendar?room_type_id=${h.type}&from=${day(0)}&to=${day(6)}`)).body;
    const d3 = cal.days.find((d: any) => d.date === day(3));
    assert.deepEqual([d3.sold, d3.occupancy, d3.suggestion.pct, d3.suggestion.price], [1, 1, 20, 120000]);
    assert.equal(cal.days.find((d: any) => d.date === day(1)).suggestion.pct, -10);
    await h.as('POST', '/api/rate-rules/daily', { room_type_id: h.type, dates: [day(3)], rate_satang: d3.suggestion.price });
    const again = (await h.as('GET', `/api/rates/calendar?room_type_id=${h.type}&from=${day(3)}&to=${day(3)}`)).body.days[0];
    assert.deepEqual([again.price, again.daily_override], [120000, true]);
  });
});

describe('night audit', () => {
  it('reports the day, blocks on unhandled guests, closes with a cash count and locks the closed day', async () => {
    const h = await newHotel();
    const stay = (await h.book(await h.room('101'), 0, 1, { walk_in: true, nightly_rate_satang: 100000 })).body.id;
    await h.as('POST', `/api/reservations/${stay}/payments`, { kind: 'PAYMENT', method: 'CASH', amount_satang: 100000 }, pay('audit-cash-1'));
    await h.as('POST', `/api/reservations/${stay}/payments`, { kind: 'DEPOSIT', method: 'PROMPTPAY', amount_satang: 5000 }, pay('audit-pp-01'));
    const pillow = (await h.as('GET', '/api/rates/setup')).body.extra_items.find((i: any) => i.name === 'เตียงเสริม');
    const extra = (await h.as('POST', `/api/reservations/${stay}/extras`, { item_id: pillow.id, quantity: 1 })).body.id;
    const arriving = (await h.book(await h.room('102'), 0, 2)).body.id;

    let r = (await h.as('GET', '/api/night-audit')).body;
    assert.equal(r.date, day(0));
    assert.deepEqual([r.rooms.sold, r.rooms.available, r.money.cash, r.money.transfer], [1, 2, 100000, 5000]);
    assert.equal(r.revenue.total, 150000);
    assert.equal(r.blocking.arrivals.length, 1);
    assert.equal(r.unpaid.in_house.length, 1, 'extra bed not yet paid');
    assert.equal((await h.as('POST', '/api/night-audit/close', { date: day(0), cash_counted: 100000 })).body.error, 'AUDIT_BLOCKED');

    assert.equal((await h.as('POST', `/api/reservations/${arriving}/no-show`, {})).status, 201);
    const closed = await h.as('POST', '/api/night-audit/close', { date: day(0), cash_counted: 99000, note: 'ขาด 10 บาท' });
    assert.equal(closed.status, 201, JSON.stringify(closed.body));
    assert.equal(closed.body.cash_variance, -1000);
    assert.equal((await h.as('POST', '/api/night-audit/close', { date: day(0), cash_counted: 0 })).body.error, 'CLOSE_IN_ORDER');
    assert.equal((await h.as('POST', '/api/night-audit/close', { date: day(1), cash_counted: 0 })).body.error, 'CANNOT_CLOSE_FUTURE');
    assert.equal((await h.as('GET', '/api/night-audit/history')).body[0].cash_counted, 99000);

    // After closing, new money lands on the next business date; the closed day can't be changed.
    const minibar = await h.as('POST', `/api/reservations/${stay}/charges`, { category: 'MINIBAR', description: 'น้ำ', amount_satang: 2000 });
    assert.equal(minibar.status, 201, JSON.stringify(minibar.body));
    const f = (await h.as('GET', `/api/reservations/${stay}/folio`)).body;
    assert.equal(f.charges.find((c: any) => c.category === 'MINIBAR').service_date, day(1));
    await h.as('POST', `/api/reservations/${stay}/payments`, { kind: 'PAYMENT', method: 'CASH', amount_satang: 2000 }, pay('audit-cash-2'));
    const { rows } = await admin.query(`SELECT business_date::text FROM folio_payments WHERE idempotency_key = 'audit-cash-2'`);
    assert.equal(rows[0].business_date, day(1));
    assert.equal((await h.as('POST', `/api/reservations/${stay}/extras/${extra}/cancel`, {})).body.error, 'DAY_CLOSED');
    const expense = { category: 'x', description: 'x', amount_satang: 100, spent_on: day(0) };
    assert.equal((await h.as('POST', '/api/expenses', expense)).body.error, 'DAY_CLOSED');
    const manager = await h.staff('MANAGER');
    assert.equal((await manager('POST', '/api/expenses', expense, { 'x-audit-override': '1' })).status, 403);
    assert.equal((await h.as('POST', '/api/expenses', expense, { 'x-audit-override': '1' })).status, 201);

    const me = (await h.as('GET', '/api/me')).body.id;
    const log = (await h.as('GET', `/api/audit-logs?from=${day(0)}&to=${day(1)}&user_id=${me}`)).body;
    assert.ok(log.some((a: any) => a.action === 'audit.close_day'));
    assert.ok(log.some((a: any) => a.action === 'audit.override'));
    assert.equal((await reception(h)('GET', '/api/audit-logs?from=' + day(0) + '&to=' + day(0))).status, 403);
  });
  const reception = (h: any) => (m: any, u: string) => h.staff('RECEPTION').then((s: any) => s(m, u));
});

describe('production accounts and hardening', () => {
  const raw = (method: string, url: string, body?: object, headers: Record<string, string> = {}) =>
    app.inject({ method: method as any, url, payload: body, headers });
  const linkToken = async (to: string, kind: 'reset' | 'verify') => {
    const { rows } = await admin.query(`SELECT text_body FROM email_outbox WHERE to_email = $1 ORDER BY id DESC`, [to]);
    return rows.map((r) => r.text_body.match(new RegExp(`/${kind}\\?token=([\\w-]+)`))?.[1]).find(Boolean) as string;
  };

  it('uses an httpOnly session cookie and refuses cookie writes without the CSRF header', async () => {
    const h = await newHotel();
    const email = (await h.as('GET', '/api/me')).body.email;
    const login = await raw('POST', '/api/auth/login', { email, password: 'correct-horse-battery' });
    const set = String(login.headers['set-cookie']);
    assert.match(set, /sid=[\w-]+;.*HttpOnly/i);
    assert.match(set, /SameSite=Lax/i);
    const sid = set.match(/sid=([\w-]+)/)![1];
    const cookie = { cookie: `sid=${sid}`, 'x-hotel-id': h.hotelId };
    assert.equal((await raw('GET', '/api/me', undefined, cookie)).statusCode, 200);
    assert.equal((await raw('POST', '/api/guests', { full_name: 'x' }, cookie)).json().error, 'CSRF');
    assert.equal((await raw('POST', '/api/guests', { full_name: 'x' }, { ...cookie, 'x-csrf': '1' })).statusCode, 201);
    assert.equal((await raw('POST', '/api/auth/logout', {}, { ...cookie, 'x-csrf': '1' })).statusCode, 200);
    assert.equal((await raw('GET', '/api/me', undefined, cookie)).statusCode, 401);
  });

  it('locks an account after 5 wrong passwords', async () => {
    const h = await newHotel();
    const email = (await h.as('GET', '/api/me')).body.email;
    for (let i = 0; i < 5; i++) assert.equal((await raw('POST', '/api/auth/login', { email, password: 'wrong-password' })).statusCode, 401);
    const locked = await raw('POST', '/api/auth/login', { email, password: 'correct-horse-battery' });
    assert.equal(locked.json().error, 'ACCOUNT_LOCKED');
  });

  it('forgot password -> emailed one-time link -> new password, old sessions revoked, lock cleared', async () => {
    const h = await newHotel();
    const email = (await h.as('GET', '/api/me')).body.email;
    assert.equal((await raw('POST', '/api/auth/forgot', { email: 'nobody@example.com' })).statusCode, 200);
    assert.equal((await raw('POST', '/api/auth/forgot', { email })).statusCode, 200);
    const token = await linkToken(email, 'reset');
    assert.ok(token);
    assert.equal((await raw('POST', '/api/auth/reset', { token, password: 'short' })).statusCode, 400);
    assert.equal((await raw('POST', '/api/auth/reset', { token, password: 'brand-new-password' })).statusCode, 200);
    assert.equal((await raw('POST', '/api/auth/reset', { token, password: 'another-password-1' })).json().error, 'LINK_INVALID');
    assert.equal((await h.as('GET', '/api/me')).status, 401, 'old session revoked');
    assert.equal((await raw('POST', '/api/auth/login', { email, password: 'brand-new-password' })).statusCode, 200);
    for (let i = 0; i < 20; i++) await runEmailWorker(pools.platform);
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM email_outbox WHERE to_email = $1 AND sent_at IS NULL', [email]);
    assert.equal(rows[0].n, 0, 'worker sent (logged) queued mail');
  });

  it('verifies email, changes password, and admin can issue a reset link', async () => {
    const h = await newHotel();
    const me = (await h.as('GET', '/api/me')).body;
    assert.equal(me.emailVerified, false);
    assert.equal((await raw('POST', '/api/auth/verify', { token: await linkToken(me.email, 'verify') })).statusCode, 200);
    assert.equal((await h.as('GET', '/api/me')).body.emailVerified, true);
    assert.equal((await h.as('POST', '/api/auth/change-password', { current: 'nope-nope-nope', password: 'next-password-123' })).body.error, 'WRONG_PASSWORD');
    assert.equal((await h.as('POST', '/api/auth/change-password', { current: 'correct-horse-battery', password: 'next-password-123' })).status, 200);
    assert.equal((await h.as('POST', '/api/admin/users/reset-link', { email: me.email })).status, 403);
    await admin.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [me.id]);
    const link = (await h.as('POST', '/api/admin/users/reset-link', { email: me.email })).body.link;
    assert.match(link, /\/reset\?token=/);
  });

  it('requires the signup code when one is configured, and acceptance of the terms', async () => {
    const body = { hotelName: 'Invite', ownerName: 'X', email: 'invite@example.com', password: 'correct-horse-battery' };
    assert.equal((await raw('POST', '/api/auth/register-hotel', body)).statusCode, 400, 'terms not accepted');
    process.env.SIGNUP_CODE = 'friends-2026';
    try {
      assert.equal((await raw('GET', '/api/config')).json().signupCodeRequired, true);
      assert.equal((await raw('POST', '/api/auth/register-hotel', { ...body, acceptTerms: true, signupCode: 'guess' })).json().error, 'SIGNUP_CODE_INVALID');
      assert.equal((await raw('POST', '/api/auth/register-hotel', { ...body, acceptTerms: true, signupCode: 'friends-2026' })).statusCode, 201);
    } finally { delete process.env.SIGNUP_CODE; }
  });

  it('billing notices are emailed to the owner', async () => {
    const h = await newHotel();
    const email = (await h.as('GET', '/api/me')).body.email;
    await runBilling(pools.platform, new Date(Date.now() + 5 * 86_400_000));
    await runEmailWorker(pools.platform);
    const { rows } = await admin.query(`SELECT subject FROM email_outbox WHERE to_email = $1 AND subject LIKE 'ใบแจ้งหนี้%'`, [email]);
    assert.equal(rows.length, 1);
  });

  it('Supabase API roles cannot read any table', async () => {
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM information_schema.role_table_grants
      WHERE grantee IN ('anon','authenticated') AND table_schema = 'public'`);
    assert.equal(rows[0].n, 0);
    const { rows: noRls } = await admin.query(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity`);
    assert.deepEqual(noRls, [], 'every table has row level security');
  });

  it('serves the web app with SPA fallback and keeps unknown API paths as JSON 404', async () => {
    const dir = mkdtempSync(`${tmpdir()}/web-`);
    writeFileSync(`${dir}/index.html`, '<!doctype html><title>app</title>');
    const web = await buildApp(pools, { webDist: dir });
    assert.match((await web.inject({ method: 'GET', url: '/reservations/123' })).body, /<title>app/);
    assert.equal((await web.inject({ method: 'GET', url: '/api/nope' })).json().error, 'NOT_FOUND');
    const head = (await web.inject({ method: 'GET', url: '/' })).headers;
    assert.match(String(head['content-security-policy']), /frame-ancestors 'none'/);
    await web.close();
  });
});

describe('security review fixes', () => {
  it('CSRF check also covers percent-encoded API paths', async () => {
    const h = await newHotel();
    const email = (await h.as('GET', '/api/me')).body.email;
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'correct-horse-battery' } });
    const sid = String(login.headers['set-cookie']).match(/sid=([\w-]+)/)![1];
    const res = await app.inject({ method: 'POST', url: '/%61pi/guests', payload: { full_name: 'x' }, headers: { cookie: `sid=${sid}`, 'x-hotel-id': h.hotelId } });
    assert.equal(res.json().error, 'CSRF');
  });

  it('a faked X-Forwarded-For does not reset the rate limit', async () => {
    const proxied = await buildApp(pools, { loginLimit: 2, trustProxy: trustHops(2) });
    const codes = [];
    for (let i = 0; i < 3; i++) {
      const r = await proxied.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': `1.2.3.${i}, 203.0.113.9, 104.22.17.40` }, payload: { email: 'nobody@example.com', password: 'wrong-password-1' } });
      codes.push(r.statusCode);
    }
    // Two different clients behind the same Cloudflare edge keep separate limits.
    const other = await proxied.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '10.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.7, 104.22.17.40' }, payload: { email: 'nobody@example.com', password: 'wrong-password-1' } });
    await proxied.close();
    assert.equal(codes[2], 429, codes.join(','));
    assert.equal(other.statusCode, 401);
  });

  it('reception cannot type a price or discount; managers can', async () => {
    const h = await newHotel();
    const reception = await h.staff('RECEPTION');
    const manager = await h.staff('MANAGER');
    const body = { guest_id: h.guest, room_type_id: h.type, check_in: day(3), check_out: day(4), channel: 'PHONE' };
    assert.equal((await reception('POST', '/api/reservations', { ...body, nightly_rate_satang: 0 })).body.error, 'PRICE_NEEDS_MANAGER');
    assert.equal((await reception('POST', '/api/reservations', { ...body, discount_satang: 50000 })).body.error, 'PRICE_NEEDS_MANAGER');
    const ok = await reception('POST', '/api/reservations', body);
    assert.equal(ok.status, 201);
    assert.equal((await reception('PATCH', `/api/reservations/${ok.body.id}`, { nightly_rate_satang: 0 })).body.error, 'PRICE_NEEDS_MANAGER');
    assert.equal((await reception('PATCH', `/api/reservations/${ok.body.id}`, { notes: 'late arrival' })).status, 200);
    assert.equal((await manager('PATCH', `/api/reservations/${ok.body.id}`, { discount_satang: 10000 })).status, 200);
  });

  it('a hotel above its plan can only trim rooms or staff until it fits', async () => {
    const h = await newHotel();
    const a = await h.room('101');
    await h.room('102');
    const { rows: [p] } = await admin.query(`INSERT INTO plans (code, name, price_satang, max_rooms, max_staff, storage_mb, features)
      VALUES ('TINY' || floor(random() * 1e9)::text, 'Tiny', 1000, 1, 5, 100, '{}') RETURNING id`);
    await admin.query('UPDATE subscriptions SET plan_id = $2 WHERE hotel_id = $1', [h.hotelId, p.id]);
    assert.equal((await h.as('POST', '/api/guests', { full_name: 'x' })).body.error, 'PLAN_OVER_LIMIT');
    assert.equal((await h.as('PATCH', `/api/rooms/${a}`, { is_active: false })).status, 200);
    assert.equal((await h.as('POST', '/api/guests', { full_name: 'x' })).status, 201);
  });

  it('tenant connections see only their own hotel\'s users', async () => {
    const a = await newHotel();
    const b = await newHotel();
    const otherEmail = (await b.as('GET', '/api/me')).body.email;
    const c = await pools.app.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.hotel_id', $1, true)`, [a.hotelId]);
      const { rows } = await c.query('SELECT email FROM users');
      assert.ok(rows.length >= 1 && !rows.some((r) => r.email === otherEmail));
      await c.query('ROLLBACK');
    } finally { c.release(); }
  });

  it('no function in public is executable by PUBLIC or the Supabase API roles', async () => {
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))`);
    assert.equal(rows[0].n, 0);
  });

  it('password reset emails are capped per account', async () => {
    const h = await newHotel();
    const email = (await h.as('GET', '/api/me')).body.email;
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/api/auth/forgot', payload: { email } });
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM auth_tokens t JOIN users u ON u.id = t.user_id
      WHERE u.email = $1 AND t.purpose = 'RESET'`, [email]);
    assert.equal(rows[0].n, 3);
  });
});
