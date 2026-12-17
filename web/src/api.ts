// Thin client for the REST API. Money crosses the wire as integer satang.
const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => {
  try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ }
};

/** The login itself lives in an httpOnly cookie the page can't read; only the chosen hotel is kept here. */
export const session: { hotelId: string | null; setHotel(id: string | null): void } = {
  hotelId: read('hotelId'),
  setHotel(id) { this.hotelId = id; write('hotelId', id); },
};
try { localStorage.removeItem('token'); } catch { /* older versions kept the token here */ }
export const PUBLIC_PATHS = ['/login', '/register', '/forgot', '/reset', '/verify', '/privacy', '/terms'];

const MESSAGES: Record<string, string> = {
  INVALID_CREDENTIALS: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง',
  ACCOUNT_LOCKED: 'ใส่รหัสผิดหลายครั้ง บัญชีถูกล็อกชั่วคราว 15 นาที หรือกด “ลืมรหัสผ่าน”',
  SIGNUP_CODE_INVALID: 'รหัสเชิญไม่ถูกต้อง',
  LINK_INVALID: 'ลิงก์หมดอายุหรือถูกใช้ไปแล้ว ขอลิงก์ใหม่อีกครั้ง',
  WRONG_PASSWORD: 'รหัสผ่านปัจจุบันไม่ถูกต้อง',
  CSRF: 'หน้าเว็บเก่าเกินไป โหลดหน้าใหม่แล้วลองอีกครั้ง',
  EMAIL_TAKEN: 'อีเมลนี้มีบัญชีอยู่แล้ว',
  VALIDATION: 'ข้อมูลไม่ถูกต้อง กรุณาตรวจช่องที่กรอก',
  ROOM_ALREADY_BOOKED: 'ห้องนี้ถูกจองในช่วงวันดังกล่าวแล้ว เลือกห้องหรือวันอื่น',
  ROOM_NOT_CLEAN: 'ห้องยังทำความสะอาดไม่เสร็จ ตรวจห้องในหน้าแม่บ้านก่อน',
  ROOM_OCCUPIED: 'ห้องนี้ยังมีผู้เข้าพักอยู่',
  ROOM_NOT_SELLABLE: 'ห้องนี้ปิดใช้งานหรือกำลังซ่อม',
  ROOM_TYPE_MISMATCH: 'ห้องที่เลือกไม่ตรงกับประเภทห้อง',
  ROOM_HAS_BOOKINGS: 'ห้องนี้ยังมีการจอง ย้ายหรือยกเลิกการจองก่อน',
  ASSIGN_ROOM_FIRST: 'เลือกหมายเลขห้องก่อน Check-in',
  NOT_ARRIVAL_DATE: 'ยังไม่ถึงหรือเลยวันเข้าพักแล้ว',
  INVALID_CHECK_IN_DATE: 'วันเข้าพักไม่ถูกต้อง (ย้อนหลังไม่ได้)',
  CHECK_OUT_MUST_BE_AFTER_CHECK_IN: 'วันออกต้องหลังวันเข้าพัก',
  STAY_TOO_LONG: 'เข้าพักได้ไม่เกิน 365 คืน',
  OVER_CAPACITY: 'จำนวนผู้เข้าพักเกินความจุของห้อง',
  BALANCE_DUE: 'ยังมียอดค้างชำระ รับชำระก่อน Check-out',
  REFUND_DUE: 'รับเงินเกินยอด คืนเงินก่อน Check-out',
  REFUND_EXCEEDS_PAID: 'คืนเงินเกินยอดที่รับไว้ไม่ได้',
  OVERSTAY: 'เลยวันออกแล้ว ต่อวันพักก่อน Check-out',
  NEW_DATE_MUST_BE_LATER: 'วันออกใหม่ต้องหลังวันเดิม',
  INVALID_STATUS: 'สถานะปัจจุบันทำรายการนี้ไม่ได้ ลองโหลดหน้าใหม่',
  READ_ONLY: 'แพ็กเกจหมดอายุ ดูข้อมูลได้อย่างเดียว',
  PLAN_ROOM_LIMIT: 'จำนวนห้องเต็มตามแพ็กเกจแล้ว',
  PLAN_STAFF_LIMIT: 'จำนวนพนักงานเต็มตามแพ็กเกจแล้ว',
  DUPLICATE: 'มีข้อมูลนี้อยู่แล้ว (ชื่อหรือหมายเลขซ้ำ)',
  CONSTRAINT_VIOLATION: 'ตัวเลขไม่ถูกต้อง เช่น ส่วนลดมากกว่าค่าห้อง',
  FORBIDDEN: 'บัญชีของคุณไม่มีสิทธิ์ทำรายการนี้',
  PAYMENT_PENDING: 'มีสลิปรอตรวจสอบอยู่แล้ว รอผลก่อน',
  SLIP_ALREADY_USED: 'สลิปนี้เคยส่งแล้ว',
  SLIP_BAD_FILE: 'ไฟล์ไม่ใช่รูป JPG, PNG หรือ PDF ที่ถูกต้อง',
  SLIP_TOO_LARGE: 'ไฟล์ใหญ่เกิน 3 MB',
  PLAN_OVER_LIMIT: 'ห้องหรือพนักงานเกินแพ็กเกจปัจจุบัน ปิดห้องหรือบัญชีพนักงานที่ไม่ใช้ หรืออัปเกรดแพ็กเกจก่อน',
  PRICE_NEEDS_MANAGER: 'การแก้ราคาหรือให้ส่วนลดต้องเป็นผู้จัดการหรือเจ้าของ',
  STAFF_DAILY_LIMIT: 'เพิ่มพนักงานครบจำนวนต่อวันแล้ว ลองใหม่พรุ่งนี้',
  PLAN_TOO_SMALL: 'แพ็กเกจนี้รองรับห้องหรือพนักงานน้อยกว่าที่ใช้อยู่ ปิดห้องหรือบัญชีพนักงานก่อน',
  UNKNOWN_PLAN: 'ไม่พบแพ็กเกจนี้',
  ADMIN_SUSPENDED: 'โรงแรมนี้ถูกระงับโดยผู้ดูแล เปิดใช้งานก่อนอนุมัติ',
  INVOICE_NOT_OPEN: 'ใบแจ้งหนี้นี้ไม่ได้รอชำระแล้ว',
  ALREADY_REVIEWED: 'รายการนี้ถูกตรวจไปแล้ว',
  RENEW_FIRST: 'หมดอายุแล้ว ใช้ “ต่ออายุให้” แทน',
  DAY_CLOSED: 'วันนี้ปิดยอดไปแล้ว แก้ไขย้อนหลังได้เฉพาะเจ้าของโรงแรม',
  AUDIT_BLOCKED: 'ยังมีแขกที่ต้อง Check-in หรือ Check-out ก่อนปิดวัน',
  CLOSE_IN_ORDER: 'ต้องปิดยอดตามลำดับวัน',
  CANNOT_CLOSE_FUTURE: 'ปิดยอดวันที่ยังมาไม่ถึงไม่ได้',
  DISCOUNT_TOO_LARGE: 'ส่วนลดมากกว่าค่าห้องรวม',
  RANGE_INVALID: 'ช่วงวันที่ไม่ถูกต้อง',
  LOGO_BAD_FILE: 'ไฟล์โลโก้ต้องเป็นรูป PNG, JPG หรือ WebP',
  LOGO_TOO_LARGE: 'ไฟล์โลโก้ใหญ่เกินไป',
  NOT_A_TRIAL: 'โรงแรมนี้ไม่ได้อยู่ในช่วงทดลอง',
  RATE_LIMITED: 'ใช้งานถี่เกินไป รอประมาณ 1 นาทีแล้วลองใหม่',
  NOT_A_MEMBER: 'บัญชีนี้ไม่ได้อยู่ในโรงแรมที่เลือก ออกจากระบบแล้วเข้าใหม่',
  INTERNAL: 'ระบบขัดข้อง ลองอีกครั้ง ถ้ายังไม่ได้ แจ้งผู้ดูแลพร้อมเวลาที่เกิด',
};

export class ApiFailure extends Error {
  constructor(public code: string, public status: number, detail?: string, prefer = false) {
    // Unknown codes still show the code, so a screenshot is enough to find the cause.
    super((prefer && detail) || MESSAGES[code] || detail || `ทำรายการไม่สำเร็จ ลองอีกครั้ง (${code} ${status})`);
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(method !== 'GET' && { 'x-csrf': '1' }),
        ...(session.hotelId && { 'x-hotel-id': session.hotelId }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiFailure('NETWORK', 0, 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data.error === 'UNAUTHENTICATED' && !PUBLIC_PATHS.includes(location.pathname)) location.assign('/login');
    // The dev proxy answers 5xx without our JSON when the API is not running.
    if (res.status >= 500 && !data.error) throw new ApiFailure('NETWORK', res.status, 'ระบบหลังบ้านไม่ทำงาน ตรวจว่าหน้าต่างเซิร์ฟเวอร์ยังเปิดอยู่');
    const detail = data.issues?.map((i: any) => `${i.path}: ${i.message}`).join(', ');
    // These come back with a specific Thai explanation from the server (which dates, how many nights).
    const own = ['STOP_SELL', 'MIN_STAY', 'TOO_MANY'].includes(data.error) ? data.message : undefined;
    throw new ApiFailure(data.error ?? 'UNKNOWN', res.status, own ?? detail, !!own);
  }
  return data as T;
}

export const baht = (satang: number) =>
  `฿${(satang / 100).toLocaleString('th-TH', { minimumFractionDigits: satang % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
export const toSatang = (v: string) => Math.round(Number(v || 0) * 100);
export const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
export const nights = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
export const fmtDate = (d: string, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' }) =>
  new Date(d.length === 10 ? `${d}T00:00:00Z` : d).toLocaleDateString('th-TH', { ...opts, ...(d.length === 10 && { timeZone: 'UTC' }) });
// crypto.randomUUID needs HTTPS; this also works on a LAN address.
export const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Runs a write; if the day is already closed and the user may override, asks once and retries with the override. */
export async function withDayOverride<T>(canOverride: boolean, run: (headers: Record<string, string>) => Promise<T>): Promise<T> {
  try { return await run({}); } catch (e) {
    if (!(e instanceof ApiFailure) || e.code !== 'DAY_CLOSED' || !canOverride) throw e;
    if (!confirm('วันนี้ปิดยอดไปแล้ว ต้องการแก้ไขย้อนหลังหรือไม่? ระบบจะบันทึกว่าคุณเป็นผู้แก้ไข')) throw e;
    return run({ 'x-audit-override': '1' });
  }
}
export const localToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
