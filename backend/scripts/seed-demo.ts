// Demo only: gives the test hotel ~120 days of believable history so analytics has something to show,
// and keeps the test hotel active. Safe to run on every start: it does nothing once history exists.
import pg from 'pg';

const email = process.argv[2];
const db = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL });
await db.connect();
try {
  const { rows: [h] } = await db.query(
    `SELECT m.hotel_id, u.id AS user_id, h.timezone FROM users u JOIN hotel_memberships m ON m.user_id = u.id AND m.role = 'OWNER'
       JOIN hotels h ON h.id = m.hotel_id WHERE u.email = $1 LIMIT 1`, [email]);
  if (!h) throw new Error('demo account not found');
  await db.query('UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE email = $1', [email]);
  // Keep the shared test hotel usable instead of locking it after the 7-day trial.
  await db.query(
    `UPDATE subscriptions SET status = 'ACTIVE', plan_id = (SELECT id FROM plans WHERE code = 'BUSINESS'),
            current_period_start = now(), current_period_end = now() + interval '1 year'
      WHERE hotel_id = $1 AND (current_period_end IS NULL OR current_period_end < now() + interval '30 days')`, [h.hotel_id]);
  const { rows: [{ today }] } = await db.query(`SELECT (now() AT TIME ZONE $1)::date::text AS today`, [h.timezone]);
  const done = await db.query('SELECT 1 FROM reservations WHERE hotel_id = $1 AND check_in < $2::date LIMIT 1', [h.hotel_id, today]);
  if (done.rowCount) process.exit(0);

  let seed = 20261215;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = <T,>(list: [T, number][]) => { let r = rnd() * list.reduce((s, [, w]) => s + w, 0); for (const [v, w] of list) if ((r -= w) <= 0) return v; return list[0][0]; };
  const day = (offset: number) => new Date(Date.parse(today) + offset * 86_400_000).toISOString().slice(0, 10);
  const at = (d: string, hour: number) => `${d} ${String(hour).padStart(2, '0')}:${String(Math.floor(rnd() * 60)).padStart(2, '0')}:00`;

  const { rows: rooms } = await db.query(
    `SELECT r.id, r.room_type_id, t.base_rate_satang AS rate FROM rooms r JOIN room_types t ON t.id = r.room_type_id
      WHERE r.hotel_id = $1 AND r.is_active ORDER BY r.number`, [h.hotel_id]);
  const names = ['สมชาย ใจดี', 'สุดา แสงทอง', 'วิทยา รุ่งเรือง', 'นภา ศรีสุข', 'Emma Wilson', 'Kenji Sato', 'ปิยะ บุญมา', 'กมลา วงศ์ไทย',
    'David Lee', 'อรุณี พรหมมา', 'ธนา มีสุข', 'Lisa Chen', 'ชัยวัฒน์ ทองดี', 'มาลี ชื่นใจ', 'Tom Becker', 'จิราพร คำแก้ว'];
  const guests: string[] = [];
  for (const n of names) {
    guests.push((await db.query(`INSERT INTO guests (hotel_id, full_name, phone) VALUES ($1,$2,$3) RETURNING id`,
      [h.hotel_id, n, `08${Math.floor(10_000_000 + rnd() * 89_999_999)}`])).rows[0].id);
  }
  await db.query('BEGIN');
  let n = 0;
  const book = async (room: any, from: string, nights: number, status: string) => {
    const channel = pick<string>([['WALK_IN', 2], ['PHONE', 3], ['OTA', 5], ['LINE', 3], ['WEBSITE', 2], ['FACEBOOK', 1]]);
    const lead = channel === 'WALK_IN' ? 0 : Math.floor(rnd() * 21) + 1;
    const offset = Math.round((Date.parse(from) - Date.parse(today)) / 86_400_000);
    const created = at(day(Math.min(offset - lead, 0)), offset - lead >= 0 ? 8 : channel === 'WALK_IN' ? 14 : 8 + Math.floor(rnd() * 14));
    const to = new Date(Date.parse(from) + nights * 86_400_000).toISOString().slice(0, 10);
    const discount = rnd() < 0.2 ? Math.round(room.rate * nights * 0.1) : 0;
    const { rows: [v] } = await db.query(
      `INSERT INTO reservations (hotel_id, code, guest_id, room_type_id, room_id, check_in, check_out, adults, nightly_rate_satang,
         discount_satang, channel, status, created_at, checked_in_at, checked_out_at, cancelled_at, cancel_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,2,$8,$9,$10,$11,$12::timestamp AT TIME ZONE $13,
         CASE WHEN $11 IN ('CHECKED_OUT','CHECKED_IN') THEN ($6::date + time '14:00') AT TIME ZONE $13 END,
         CASE WHEN $11 = 'CHECKED_OUT' THEN ($7::date + time '11:00') AT TIME ZONE $13 END,
         CASE WHEN $11 = 'CANCELLED' THEN $12::timestamp AT TIME ZONE $13 + interval '2 days' END,
         CASE WHEN $11 = 'CANCELLED' THEN 'ลูกค้าเปลี่ยนแผน' END) RETURNING id`,
      [h.hotel_id, `D${String(++n).padStart(5, '0')}`, guests[Math.floor(rnd() * guests.length)], room.room_type_id,
        status === 'CANCELLED' ? null : room.id, from, to, room.rate, discount, channel, status, created, h.timezone]);
    if (!['CHECKED_IN', 'CHECKED_OUT'].includes(status)) return; // room nights post at check-in
    let total = 0;
    for (let i = 0; i < nights; i++) {
      const amount = room.rate - Math.floor(discount / nights);
      total += amount;
      await db.query(`INSERT INTO folio_charges (hotel_id, reservation_id, category, description, amount_satang, service_date, created_by)
        VALUES ($1,$2,'ROOM',$3,$4,$5,$6)`, [h.hotel_id, v.id, `Room night ${day(0)}`, amount, new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10), h.user_id]);
    }
    if (rnd() < 0.45) {
      const [category, description, amount] = pick<[string, string, number]>([[['FOOD', 'อาหารเช้าเพิ่ม', 15000], 4], [['MINIBAR', 'มินิบาร์', 8000], 3], [['LAUNDRY', 'ซักรีด', 12000], 2], [['SERVICE', 'รถรับส่งสนามบิน', 50000], 1]]);
      total += amount;
      await db.query(`INSERT INTO folio_charges (hotel_id, reservation_id, category, description, amount_satang, service_date, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [h.hotel_id, v.id, category, description, amount, from, h.user_id]);
    }
    if (status === 'CHECKED_OUT') {
      await db.query(`INSERT INTO folio_payments (hotel_id, reservation_id, kind, method, amount_satang, idempotency_key, received_by, received_at)
        VALUES ($1,$2,'PAYMENT',$3,$4,$5,$6, ($7::date + time '10:30') AT TIME ZONE $8)`,
        [h.hotel_id, v.id, pick<string>([['CASH', 3], ['PROMPTPAY', 5], ['BANK_TRANSFER', 2]]), total, `seed-${v.id}`, h.user_id, to, h.timezone]);
    }
  };

  for (const room of rooms) {
    for (let d = -120; d < -1;) {
      const date = day(d);
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      const busy = (dow === 5 || dow === 6 ? 0.8 : 0.4) + (d > -45 ? 0.1 : 0); // weekends and recent weeks are busier
      if (rnd() < busy) {
        const nights = Math.min(-1 - d, pick([[1, 5], [2, 3], [3, 2]]));
        await book(room, date, nights, 'CHECKED_OUT');
        if (rnd() < 0.12) await book(room, date, 1, 'CANCELLED');
        d += nights;
      } else d++;
    }
  }
  // Today: some guests in house, arrivals coming, one room waiting for housekeeping.
  for (const [i, room] of rooms.entries()) {
    if (i % 2 === 0) await book(room, day(i % 4 === 0 ? -1 : 0), 2 + (i % 2), 'CHECKED_IN');
    else if (i === 1) {
      await db.query(`UPDATE rooms SET cleanliness = 'DIRTY' WHERE id = $1`, [room.id]);
      await db.query(`INSERT INTO housekeeping_tasks (hotel_id, room_id, kind) VALUES ($1,$2,'CLEANING')`, [h.hotel_id, room.id]);
    } else await book(room, day(1 + (i % 3)), 2, 'CONFIRMED');
  }
  for (let m = 0; m < 5; m++) {
    const first = `${day(-30 * m).slice(0, 8)}01`;
    if (first > today) continue;
    for (const [category, kind, amount] of [['เงินเดือน', 'OVERHEAD', 4500000], ['ค่าไฟ', 'OVERHEAD', 850000], ['ค่าน้ำ', 'OVERHEAD', 120000], ['การตลาด', 'OVERHEAD', 300000]] as const) {
      await db.query(`INSERT INTO expenses (hotel_id, category, description, amount_satang, spent_on, created_by, kind) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [h.hotel_id, category, `${category}ประจำเดือน`, amount, first, h.user_id, kind]);
    }
  }
  for (let d = -119; d < 0; d += 7) {
    for (const [category, amount] of [['ของใช้ในห้อง', 180000], ['ซักรีดผ้าปู', 140000], ['ค่าคอมมิชชัน OTA', 220000]] as const) {
      await db.query(`INSERT INTO expenses (hotel_id, category, description, amount_satang, spent_on, created_by, kind) VALUES ($1,$2,$3,$4,$5,$6,'DIRECT')`,
        [h.hotel_id, category, category, amount, day(d), h.user_id]);
    }
  }
  // Pricing examples: weekend prices, a festival, a high season, a long-stay discount and an extra bed.
  const { rows: types } = await db.query('SELECT id, base_rate_satang FROM room_types WHERE hotel_id = $1', [h.hotel_id]);
  for (const t of types) {
    await db.query(`UPDATE room_types SET weekend_rate_satang = $2, extra_adult_satang = 30000, extra_child_satang = 15000, capacity = greatest(capacity, 3)
                     WHERE id = $1`, [t.id, Math.round(t.base_rate_satang * 1.25 / 1000) * 1000]);
  }
  const year = Number(today.slice(0, 4));
  const rule = (kind: string, name: string, start: string, end: string, adjust: string, value: number) => db.query(
    `INSERT INTO rate_rules (hotel_id, kind, name, start_date, end_date, adjust, value) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [h.hotel_id, kind, name, start, end, adjust, value]);
  await rule('SEASON', 'High Season', `${year}-11-01`, `${year + 1}-02-28`, 'PERCENT', 1500);
  await rule('SEASON', 'Low Season', `${year + 1}-05-01`, `${year + 1}-09-30`, 'PERCENT', -1500);
  await rule('FESTIVAL', 'ปีใหม่', `${year}-12-30`, `${year + 1}-01-01`, 'PERCENT', 5000);
  await rule('FESTIVAL', 'สงกรานต์', `${year + 1}-04-12`, `${year + 1}-04-15`, 'PERCENT', 4000);
  await db.query(`INSERT INTO stay_rules (hotel_id, start_date, end_date, min_stay, note) VALUES ($1,$2,$3,2,'ช่วงปีใหม่พักขั้นต่ำ 2 คืน')`,
    [h.hotel_id, `${year}-12-30`, `${year + 1}-01-01`]);
  await db.query(`INSERT INTO los_discounts (hotel_id, min_nights, percent_bp) VALUES ($1,3,500), ($1,7,1500)`, [h.hotel_id]);
  await db.query('COMMIT');
  console.log(`Demo history added (${n} bookings)`);
} catch (e) {
  await db.query('ROLLBACK').catch(() => {});
  throw e;
} finally {
  await db.end();
}
