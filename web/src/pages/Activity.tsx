import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { addDays, api, baht, localToday } from '../api';
import { Page, State, useLoad } from '../ui';

const ACTIONS: Record<string, string> = {
  'reservation.create': 'สร้างการจอง', 'reservation.update': 'แก้ไขการจอง', 'reservation.cancel': 'ยกเลิกการจอง',
  'reservation.check_in': 'Check-in', 'reservation.check_out': 'Check-out', 'reservation.change_room': 'เปลี่ยนห้อง',
  'reservation.extend': 'ต่อวันพัก', 'reservation.no_show': 'บันทึก No-show', 'reservation.extra_add': 'เพิ่มคำขอ', 'reservation.extra_cancel': 'ยกเลิกคำขอ',
  'folio.charge': 'เพิ่มค่าบริการ', 'folio.payment': 'รับ/คืนเงิน', 'expense.create': 'บันทึกค่าใช้จ่าย',
  'guest.create': 'เพิ่มลูกค้า', 'guest.update': 'แก้ไขลูกค้า', 'room.create': 'เพิ่มห้อง', 'room.update': 'แก้ไขห้อง',
  'room_type.create': 'เพิ่มประเภทห้อง', 'room_type.update': 'แก้ไขประเภทห้อง', 'housekeeping.create': 'แจ้งงานแม่บ้าน', 'housekeeping.update': 'อัปเดตงานแม่บ้าน',
  'staff.create': 'เพิ่มพนักงาน', 'staff.update': 'แก้ไขพนักงาน', 'hotel.update': 'แก้ไขตั้งค่าโรงแรม', 'hotel.logo_upload': 'อัปโหลดโลโก้', 'hotel.logo_remove': 'ลบโลโก้',
  'rate.rule_create': 'เพิ่ม Season/เทศกาล', 'rate.rule_update': 'ลบ Season/เทศกาล', 'rate.daily': 'ตั้งราคารายวัน',
  'rate.stay_rule_create': 'เพิ่ม Min stay/ปิดขาย', 'rate.stay_rule_update': 'ลบ Min stay/ปิดขาย', 'rate.los_create': 'เพิ่มส่วนลดหลายคืน', 'rate.los_update': 'ลบส่วนลดหลายคืน',
  'extra_item.create': 'เพิ่มรายการคำขอ', 'extra_item.update': 'แก้ไขรายการคำขอ',
  'audit.close_day': 'ปิดยอดประจำวัน', 'audit.override': 'แก้ไขวันที่ปิดยอดแล้ว',
};
const SENSITIVE = new Set(['audit.override', 'reservation.cancel', 'reservation.extra_cancel', 'folio.payment', 'reservation.no_show']);

/** A short human summary of what changed; never the raw JSON. */
function summary(a: any) {
  const d = a.detail ?? {};
  if (a.action === 'folio.payment') return `${d.kind === 'REFUND' ? 'คืน' : 'รับ'} ${baht(d.amount_satang)} · ${d.method}`;
  if (a.action === 'folio.charge') return `${d.description} ${baht(d.amount_satang)}`;
  if (a.action === 'reservation.cancel') return `เหตุผล: ${d.reason}`;
  if (a.action === 'audit.close_day') return `เงินสดคาด ${baht(d.cash_expected)} นับได้ ${baht(d.cash_counted)}`;
  if (a.action === 'audit.override') return `${d.method?.toUpperCase()} ${d.url}`;
  if (a.action === 'reservation.extend') return `ถึง ${d.to}`;
  if (a.action === 'rate.daily') return `${d.dates?.length} วัน ${d.rate_satang === null ? 'ล้างราคา' : baht(d.rate_satang)}`;
  if (a.action === 'expense.create') return `${d.category} ${baht(d.amount_satang)}`;
  if (a.action === 'reservation.create' && d.overridden?.length) return `ยกเว้นเงื่อนไข ${d.overridden.join(', ')}`;
  return '';
}

export default function Activity() {
  const [params, setParams] = useSearchParams();
  const today = localToday();
  const from = params.get('from') ?? addDays(today, -6);
  const to = params.get('to') ?? today;
  const user = params.get('user') ?? '';
  const [q, setQ] = useState('');
  const set = (k: string, v: string) => { const p = new URLSearchParams(params); v ? p.set(k, v) : p.delete(k); setParams(p, { replace: true }); };
  const s = useLoad(() => api<any[]>('GET', `/audit-logs?from=${from}&to=${to}${user && `&user_id=${user}`}${q && `&q=${encodeURIComponent(q)}`}`), [from, to, user, q]);
  const [people, setPeople] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!s.data) return;
    const next = new Map(people);
    for (const a of s.data) if (a.user_id) next.set(a.user_id, a.user_name);
    if (next.size !== people.size) setPeople(next);
  }, [s.data]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Page title="ประวัติการทำรายการ">
      <div className="filters">
        <label className="field"><span>ตั้งแต่</span><input type="date" value={from} max={to} onChange={(e) => e.target.value && set('from', e.target.value)} /></label>
        <label className="field"><span>ถึง</span><input type="date" value={to} min={from} max={today} onChange={(e) => e.target.value && set('to', e.target.value)} /></label>
        <label className="field"><span>พนักงาน</span><select value={user} onChange={(e) => set('user', e.target.value)}>
          <option value="">ทุกคน</option>{[...people].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        <div className="search grow"><Search size={18} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ค้นหารายการ เช่น payment, cancel" aria-label="ค้นหา" /></div>
      </div>
      <State {...s} retry={s.reload} empty="ไม่มีการทำรายการในช่วงนี้">{() => (
        <div className="card"><div className="table-wrap"><table className="data">
          <thead><tr><th>เวลา</th><th>พนักงาน</th><th>รายการ</th><th>อ้างอิง</th><th>รายละเอียด</th></tr></thead>
          <tbody>{s.data!.map((a) => (
            <tr key={a.id} className={SENSITIVE.has(a.action) ? 'flag' : ''}>
              <td>{new Date(a.created_at).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Bangkok' })}</td>
              <td>{a.user_name ?? 'ระบบ'}</td>
              <td>{ACTIONS[a.action] ?? a.action}</td>
              <td>{a.code ? <Link to={`/reservations/${a.entity_id}`}>{a.code}</Link> : a.entity === 'business_date' ? a.entity_id : ''}</td>
              <td>{summary(a)}</td>
            </tr>))}</tbody>
        </table></div>
        {s.data!.length === 200 && <p className="muted">แสดง 200 รายการล่าสุด ใช้ตัวกรองเพื่อดูรายการเก่ากว่านี้</p>}</div>
      )}</State>
    </Page>
  );
}
