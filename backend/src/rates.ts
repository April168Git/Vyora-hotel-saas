/**
 * Room pricing. Order per night:
 *   weekday/weekend base -> SEASON (or FESTIVAL, which replaces it) -> DAILY price (replaces both)
 *   -> + extra guests beyond the type's base occupancy -> - length-of-stay discount.
 * Every step is returned so the screen can show where a price came from.
 */
import type { Tx } from './db.ts';
import { ApiError } from './http.ts';

const DAY = 86_400_000;
export const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
export const nightsBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
export const isoDow = (d: string) => ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

export interface QuoteInput { room_type_id: string; check_in: string; check_out: string; adults: number; children: number }
export interface Night {
  date: string; weekend: boolean; base: number; rule: { kind: string; name: string } | null;
  room: number; extra_guests: number; los_off: number; total: number;
}
export interface Violation { code: 'STOP_SELL' | 'MIN_STAY'; dates?: string[]; min_stay?: number; note?: string | null }
export interface Quote { nights: Night[]; total: number; los: { min_nights: number; percent_bp: number } | null; violations: Violation[] }

interface Rule { kind: string; name: string; room_type_id: string | null; start_date: string; end_date: string; adjust: string; value: number }

/** Highest-priority rule covering a date: a room-type rule beats an all-types rule; newer beats older. */
function pick(rules: Rule[], kind: string, date: string) {
  return rules.filter((r) => r.kind === kind && r.start_date <= date && r.end_date >= date)
    .sort((a, b) => Number(!!b.room_type_id) - Number(!!a.room_type_id))[0];
}

export async function quote(tx: Tx, q: QuoteInput): Promise<Quote> {
  const n = nightsBetween(q.check_in, q.check_out);
  if (n < 1) throw new ApiError(422, 'CHECK_OUT_MUST_BE_AFTER_CHECK_IN');
  const { rows: [type] } = await tx.query(
    `SELECT t.base_rate_satang, t.weekend_rate_satang, t.base_occupancy, t.extra_adult_satang, t.extra_child_satang, h.weekend_days
       FROM room_types t JOIN hotels h ON h.id = t.hotel_id WHERE t.id = $1`, [q.room_type_id]);
  if (!type) throw new ApiError(422, 'INVALID_REFERENCE');
  const last = addDays(q.check_out, -1);
  const span = [q.check_in, last, q.room_type_id];
  const { rows: rules } = await tx.query<Rule>(
    `SELECT kind, name, room_type_id, start_date::text, end_date::text, adjust, value FROM rate_rules
      WHERE is_active AND start_date <= $2 AND end_date >= $1 AND (room_type_id IS NULL OR room_type_id = $3)
      ORDER BY created_at DESC`, span);
  const { rows: stay } = await tx.query(
    `SELECT start_date::text, end_date::text, min_stay, stop_sell, note FROM stay_rules
      WHERE is_active AND start_date <= $2 AND end_date >= $1 AND (room_type_id IS NULL OR room_type_id = $3)`, span);
  const { rows: [los] } = await tx.query(
    `SELECT min_nights, percent_bp FROM los_discounts WHERE is_active AND min_nights <= $1 AND (room_type_id IS NULL OR room_type_id = $2)
      ORDER BY percent_bp DESC LIMIT 1`, [n, q.room_type_id]);

  // Guests up to base_occupancy are included; adults fill those places first.
  const extraAdults = Math.max(0, q.adults - type.base_occupancy);
  const extraChildren = Math.max(0, q.children - Math.max(0, type.base_occupancy - q.adults));
  const extraGuests = extraAdults * type.extra_adult_satang + extraChildren * type.extra_child_satang;

  const nights: Night[] = [];
  for (let i = 0; i < n; i++) {
    const date = addDays(q.check_in, i);
    const weekend = (type.weekend_days as number[]).includes(isoDow(date));
    const base = weekend && type.weekend_rate_satang !== null ? type.weekend_rate_satang : type.base_rate_satang;
    const rule = pick(rules, 'DAILY', date) ?? pick(rules, 'FESTIVAL', date) ?? pick(rules, 'SEASON', date);
    const room = !rule ? base : rule.adjust === 'FIXED' ? rule.value : Math.round((base * (10_000 + rule.value)) / 10_000);
    const before = room + extraGuests;
    const losOff = los ? Math.round((before * los.percent_bp) / 10_000) : 0;
    nights.push({ date, weekend, base, rule: rule ? { kind: rule.kind, name: rule.name } : null, room, extra_guests: extraGuests, los_off: losOff, total: before - losOff });
  }

  const violations: Violation[] = [];
  const stopped = nights.map((x) => x.date).filter((d) => stay.some((s) => s.stop_sell && s.start_date <= d && s.end_date >= d));
  if (stopped.length) violations.push({ code: 'STOP_SELL', dates: stopped, note: stay.find((s) => s.stop_sell && s.note)?.note ?? null });
  const minStay = Math.max(0, ...stay.filter((s) => s.min_stay && s.start_date <= q.check_in && s.end_date >= q.check_in).map((s) => s.min_stay));
  if (minStay > n) violations.push({ code: 'MIN_STAY', min_stay: minStay });

  return { nights, total: nights.reduce((s, x) => s + x.total, 0), los: los ?? null, violations };
}

/** Refuses a stay that breaks stop sell / minimum stay, unless an allowed user explicitly overrides. */
export function enforce(violations: Violation[], override: boolean) {
  if (!violations.length || override) return;
  const v = violations[0];
  if (v.code === 'STOP_SELL') throw new ApiError(409, 'STOP_SELL', `ปิดรับจองคืนวันที่ ${v.dates!.join(', ')}${v.note ? ` (${v.note})` : ''}`);
  throw new ApiError(409, 'MIN_STAY', `ช่วงนี้ต้องพักอย่างน้อย ${v.min_stay} คืน`);
}
