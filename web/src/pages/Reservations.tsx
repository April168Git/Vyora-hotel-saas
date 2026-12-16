import { ChevronLeft, ChevronRight, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { addDays, api, baht, fmtDate, nights, toSatang } from '../api';
import { Badge, CHANNELS, Field, Form, Modal, options, Page, State, STATUS, Tabs, useApp, useCan, useCanWrite, useLoad } from '../ui';

const localToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());

function NewReservation({ onClose }: { onClose: () => void }) {
  const can = useCan();
  const navigate = useNavigate();
  const { toast } = useApp();
  const today = localToday();
  const [checkIn, setIn] = useState(today);
  const [checkOut, setOut] = useState(addDays(today, 1));
  const [typeId, setType] = useState('');
  const [guestId, setGuest] = useState('');
  const [walkIn, setWalkIn] = useState(false);
  const [adults, setAdults] = useState(1);
  const [children, setChildren] = useState(0);
  const [extras, setExtras] = useState<Record<string, number>>({});
  const types = useLoad(() => api<any[]>('GET', '/room-types'), []);
  const setup = useLoad(() => api('GET', '/rates/setup'), []);
  const guests = useLoad(() => api<any[]>('GET', '/guests'), []);
  const valid = checkOut > checkIn;
  const rooms = useLoad(() => (valid ? api<any[]>('GET', `/availability?from=${checkIn}&to=${checkOut}`) : Promise.resolve([])), [checkIn, checkOut]);
  const type = types.data?.find((t) => t.id === typeId) ?? types.data?.[0];
  const free = rooms.data?.filter((r) => r.room_type_id === type?.id) ?? [];
  const start = walkIn ? today : checkIn;
  const price = useLoad(() => (valid && type && adults > 0
    ? api('GET', `/rates/quote?room_type_id=${type.id}&check_in=${start}&check_out=${checkOut}&adults=${adults}&children=${children}`)
    : Promise.resolve(undefined)), [type?.id, start, checkOut, adults, children]);
  const items = (setup.data?.extra_items ?? []).filter((i: any) => i.is_active);
  const n = valid ? nights(start, checkOut) : 0;
  const extrasTotal = items.reduce((t: number, i: any) => t + (extras[i.id] ?? 0) * i.price_satang * (i.charge_per === 'NIGHT' ? n : 1), 0);
  const [search, setSearch] = useState('');
  const matches = guests.data?.filter((g) => `${g.full_name} ${g.phone ?? ''}`.toLowerCase().includes(search.toLowerCase())) ?? [];

  if (types.data && types.data.length === 0) {
    return <Modal title="จองใหม่" onClose={onClose}><p>ยังไม่มีประเภทห้อง</p>{can('room:manage') && <Link className="btn primary" to="/rooms">เพิ่มประเภทห้องและห้องพัก</Link>}</Modal>;
  }

  const submit = async (v: Record<string, string>) => {
    let guest = guestId;
    if (!guest) {
      guest = (await api('POST', '/guests', { full_name: v.full_name, phone: v.phone || null })).id;
      setGuest(guest); // a retry after a failed booking reuses this guest
      await guests.reload();
    }
    const res = await api('POST', '/reservations', {
      guest_id: guest, room_type_id: type!.id, room_id: v.room_id || null, check_in: walkIn ? today : checkIn, check_out: checkOut,
      adults, children, override_restrictions: v.override === 'on',
      extras: Object.entries(extras).filter(([, q]) => q > 0).map(([item_id, quantity]) => ({ item_id, quantity })),
      ...(v.rate && v.rate !== '' && { nightly_rate_satang: toSatang(v.rate) }),
      discount_satang: v.discount ? toSatang(v.discount) : 0, channel: walkIn ? 'WALK_IN' : v.channel, notes: v.notes || null, walk_in: walkIn,
    });
    toast(walkIn ? 'Check-in แล้ว' : 'บันทึกการจองแล้ว');
    navigate(`/reservations/${res.id}`);
  };

  return (
    <Modal title="จองใหม่" onClose={onClose}>
      <Tabs value={walkIn ? 'walk' : 'book'} options={[['book', 'จองล่วงหน้า'], ['walk', 'Walk-in เข้าพักเลย']]}
        onChange={(v) => { setWalkIn(v === 'walk'); if (v === 'walk') { setIn(today); if (checkOut <= today) setOut(addDays(today, 1)); } }} />
      <Form submit={walkIn ? 'บันทึกและ Check-in' : 'บันทึกการจอง'} onSubmit={submit}>
        <div className="grid2">
          <Field label="วันเข้าพัก"><input type="date" value={checkIn} min={today} disabled={walkIn} required
            onChange={(e) => { setIn(e.target.value); if (e.target.value && checkOut <= e.target.value) setOut(addDays(e.target.value, 1)); }} /></Field>
          <Field label="วันออก"><input type="date" value={checkOut} min={checkIn && addDays(checkIn, 1)} required onChange={(e) => setOut(e.target.value)} /></Field>
          <Field label="ประเภทห้อง">
            <select value={type?.id ?? ''} onChange={(e) => setType(e.target.value)}>{types.data?.map((t) => <option key={t.id} value={t.id}>{t.name} (สูงสุด {t.capacity} คน)</option>)}</select>
          </Field>
          <Field label={`หมายเลขห้อง (ว่าง ${free.length})`}>
            <select name="room_id" key={`${type?.id}${checkIn}${checkOut}`} required={walkIn}>
              <option value="">{walkIn ? 'เลือกห้อง' : 'ยังไม่ระบุ'}</option>{free.map((r) => <option key={r.id} value={r.id}>{r.number}</option>)}
            </select>
          </Field>
          <Field label="ผู้ใหญ่"><input type="number" min="1" max={type?.capacity} value={adults} required onChange={(e) => setAdults(Math.max(1, Number(e.target.value)))} /></Field>
          <Field label="เด็ก"><input type="number" min="0" value={children} required onChange={(e) => setChildren(Math.max(0, Number(e.target.value)))} /></Field>
          {can('rates:manage') && <>
            <Field label="ราคาต่อคืน (บาท) เว้นว่าง = ราคาตามระบบ"><input name="rate" type="number" min="0" step="0.01" key={type?.id} placeholder="ตามระบบ" /></Field>
            <Field label="ส่วนลดรวม (บาท)"><input name="discount" type="number" min="0" step="0.01" defaultValue="0" /></Field>
          </>}
        </div>
        <Field label="ค้นหาลูกค้าเดิม"><input value={search} onChange={(e) => { setSearch(e.target.value); setGuest(''); }} placeholder="ชื่อหรือเบอร์โทร" /></Field>
        <Field label="ลูกค้า">
          <select value={guestId} onChange={(e) => setGuest(e.target.value)}>
            <option value="">ลูกค้าใหม่</option>{matches.map((g) => <option key={g.id} value={g.id}>{g.full_name} {g.phone}</option>)}
          </select>
        </Field>
        {!guestId && <div className="grid2">
          <Field label="ชื่อ-นามสกุล"><input name="full_name" required maxLength={150} /></Field>
          <Field label="เบอร์โทร"><input name="phone" type="tel" maxLength={30} /></Field>
        </div>}
        {!walkIn && <Field label="ช่องทางการจอง"><select name="channel" defaultValue="PHONE">{options(CHANNELS)}</select></Field>}
        <Field label="หมายเหตุ"><textarea name="notes" maxLength={2000} /></Field>
        {items.length > 0 && <fieldset className="extras-pick">
          <legend>คำขอเพิ่มเติม</legend>
          {items.map((i: any) => (
            <label key={i.id} className="row between">
              <span>{i.name} <small>{i.price_satang ? `${baht(i.price_satang)} ${i.charge_per === 'NIGHT' ? 'ต่อคืน' : 'ต่อครั้ง'}` : 'ฟรี'}</small></span>
              <input type="number" min="0" max={i.max_qty} value={extras[i.id] ?? 0} aria-label={`จำนวน ${i.name}`}
                onChange={(e) => setExtras({ ...extras, [i.id]: Math.min(i.max_qty, Math.max(0, Number(e.target.value))) })} />
            </label>
          ))}
        </fieldset>}
        {price.data && <PriceBox q={price.data} extras={extrasTotal} />}
        {price.data?.violations.length > 0 && can('restriction:override') && <label className="check"><input type="checkbox" name="override" />ยกเว้นเงื่อนไขนี้ (ระบบจะบันทึกชื่อผู้อนุมัติ)</label>}
      </Form>
    </Modal>
  );
}

const RULE: Record<string, string> = { SEASON: 'Season', FESTIVAL: 'เทศกาล', DAILY: 'ราคารายวัน' };

/** The calculated price, night by night, so staff can explain it to the guest. */
function PriceBox({ q, extras }: { q: any; extras: number }) {
  const extraGuests = q.nights[0]?.extra_guests ?? 0;
  const losOff = q.nights.reduce((s: number, n: any) => s + n.los_off, 0);
  return (
    <div className="price-box fade-in" aria-live="polite">
      {q.violations.map((v: any) => (
        <p key={v.code} className="warn">{v.code === 'STOP_SELL' ? `ปิดรับจองคืนวันที่ ${v.dates.map((d: string) => fmtDate(d)).join(', ')}${v.note ? ` (${v.note})` : ''}` : `ช่วงนี้ต้องพักอย่างน้อย ${v.min_stay} คืน`}</p>
      ))}
      {q.nights.slice(0, 14).map((n: any) => (
        <div className="line" key={n.date}><span>{fmtDate(n.date, { weekday: 'short', day: 'numeric', month: 'short' })} · {n.rule ? `${RULE[n.rule.kind]} ${n.rule.name}` : n.weekend ? 'วันหยุด' : 'วันธรรมดา'}</span><span>{baht(n.room)}</span></div>
      ))}
      {q.nights.length > 14 && <div className="line muted"><span>และอีก {q.nights.length - 14} คืน</span><span /></div>}
      {extraGuests > 0 && <div className="line"><span>ผู้เข้าพักเพิ่ม {baht(extraGuests)} × {q.nights.length} คืน</span><span>{baht(extraGuests * q.nights.length)}</span></div>}
      {q.los && <div className="line"><span>ส่วนลดพัก {q.los.min_nights} คืนขึ้นไป {q.los.percent_bp / 100}%</span><span>−{baht(losOff)}</span></div>}
      {extras > 0 && <div className="line"><span>คำขอเพิ่มเติม</span><span>{baht(extras)}</span></div>}
      <div className="line total"><span>รวม {q.nights.length} คืน (ก่อนส่วนลดที่กรอกเอง)</span><span>{baht(q.total + extras)}</span></div>
    </div>
  );
}

function ListView() {
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const status = params.get('status') ?? '';
  const [page, setPage] = useState(0);
  const s = useLoad(() => api<any[]>('GET', `/reservations?limit=50&offset=${page * 50}&q=${encodeURIComponent(q)}${status && `&status=${status}`}`), [q, status, page]);
  const set = (k: string, v: string) => { const p = new URLSearchParams(params); v ? p.set(k, v) : p.delete(k); setParams(p, { replace: true }); setPage(0); };
  return (
    <>
      <div className="row wrap">
        <div className="search grow"><Search size={18} /><input value={q} onChange={(e) => set('q', e.target.value)} placeholder="รหัสจอง ชื่อ เบอร์โทร หรือเลขห้อง" aria-label="ค้นหา" /></div>
        <select value={status} onChange={(e) => set('status', e.target.value)} aria-label="สถานะ">
          <option value="">ทุกสถานะ</option>
          {['PENDING', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED'].map((v) => <option key={v} value={v}>{STATUS[v][0]}</option>)}
        </select>
      </div>
      <State {...s} retry={s.reload} empty={q || status ? 'ไม่พบการจองตามที่ค้นหา' : 'ยังไม่มีการจอง กด “จองใหม่” เพื่อเริ่ม'}>{() => (
        <div className="stack">
          {s.data!.map((r) => (
            <Link key={r.id} to={`/reservations/${r.id}`} className="card list-item">
              <span><strong>{r.guest_name}</strong><small>{r.code} · {CHANNELS[r.channel]}</small></span>
              <span><strong>{r.room_number ? `ห้อง ${r.room_number}` : 'ยังไม่ระบุห้อง'}</strong><small>{r.room_type}</small></span>
              <span><strong>{fmtDate(r.check_in)} – {fmtDate(r.check_out)}</strong><small>{baht(r.nightly_rate_satang)} ต่อคืน</small></span>
              <Badge status={r.status} />
            </Link>
          ))}
        </div>
      )}</State>
      {(page > 0 || s.data?.length === 50) && <div className="row">
        <button className="btn" disabled={page === 0} onClick={() => setPage(page - 1)}>ก่อนหน้า</button>
        <button className="btn" disabled={(s.data?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>ถัดไป</button>
      </div>}
    </>
  );
}

const active = (r: any) => !['CANCELLED', 'NO_SHOW'].includes(r.status);
const Pager = ({ label, move }: { label: string; move: (n: number) => void }) => (
  <div className="row">
    <button className="icon-btn" aria-label="ช่วงก่อนหน้า" onClick={() => move(-1)}><ChevronLeft size={18} /></button>
    <strong>{label}</strong>
    <button className="icon-btn" aria-label="ช่วงถัดไป" onClick={() => move(1)}><ChevronRight size={18} /></button>
  </div>
);

function CalendarView() {
  const [month, setMonth] = useState(localToday().slice(0, 7));
  const first = `${month}-01`;
  const start = addDays(first, -new Date(first).getUTCDay());
  const end = addDays(start, 42);
  const s = useLoad(() => api<any[]>('GET', `/reservations?limit=500&from=${start}&to=${end}`), [month]);
  const [day, setDay] = useState(localToday());
  const stays = (d: string) => (s.data ?? []).filter((r) => active(r) && r.check_in <= d && r.check_out > d);
  const shift = (n: number) => { const [y, m] = month.split('-').map(Number); setMonth(new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7)); };
  return (
    <State {...s} retry={s.reload}>{() => (
      <div className="card">
        <Pager label={fmtDate(first, { month: 'long', year: 'numeric' })} move={shift} />
        {s.data!.length === 500 && <p className="error">ข้อมูลเกิน 500 รายการ แสดงไม่ครบ ใช้มุมมองรายการแทน</p>}
        <div className="calendar">
          {['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'].map((d) => <span key={d} className="muted">{d}</span>)}
          {Array.from({ length: 42 }, (_, i) => addDays(start, i)).map((d) => (
            <button key={d} className={`cal-day ${d === day ? 'on' : ''} ${d.startsWith(month) ? '' : 'off'}`} onClick={() => setDay(d)}>
              <span>{Number(d.slice(8))}</span>{stays(d).length > 0 && <b>{stays(d).length}</b>}
            </button>
          ))}
        </div>
        <h2>{fmtDate(day, { dateStyle: 'long' })}</h2>
        {stays(day).length === 0 && <p className="muted">ไม่มีผู้เข้าพักในคืนนี้</p>}
        {stays(day).map((r) => <Link key={r.id} to={`/reservations/${r.id}`} className="list-item"><span><strong>{r.guest_name}</strong><small>{r.room_number ? `ห้อง ${r.room_number}` : 'ยังไม่ระบุห้อง'}</small></span><Badge status={r.status} /></Link>)}
      </div>
    )}</State>
  );
}

function TimelineView() {
  const [start, setStart] = useState(localToday());
  const end = addDays(start, 14);
  const s = useLoad(async () => {
    const [rooms, list] = await Promise.all([api<any[]>('GET', '/rooms'), api<any[]>('GET', `/reservations?limit=500&from=${start}&to=${end}`)]);
    return { rooms, list: list.filter(active) };
  }, [start]);
  return (
    <State {...s} retry={s.reload}>{() => {
      const { rooms, list } = s.data!;
      const rows = [...rooms, ...(list.some((r) => !r.room_id) ? [{ id: null, number: 'ไม่ระบุ' }] : [])];
      return (
        <div className="card">
          <Pager label={`${fmtDate(start)} – ${fmtDate(addDays(end, -1))}`} move={(n) => setStart(addDays(start, n * 7))} />
          {rows.length === 0 && <p className="muted">ยังไม่มีห้องพัก</p>}
          <div className="timeline-wrap"><div className="timeline">
            <div className="tl-row head"><b>ห้อง</b><div>{Array.from({ length: 14 }, (_, i) => <span key={i}>{fmtDate(addDays(start, i), { day: 'numeric' })}</span>)}</div></div>
            {rows.map((room) => (
              <div className="tl-row" key={room.id ?? 'none'}>
                <b>{room.number}</b>
                <div>
                  {list.filter((r) => r.room_id === room.id).map((r) => {
                    const from = Math.max(0, nights(start, r.check_in));
                    const to = Math.min(14, nights(start, r.check_out));
                    return to > from && (
                      <Link key={r.id} to={`/reservations/${r.id}`} className={`bar ${STATUS[r.status][1]}`} title={`${r.guest_name} ${fmtDate(r.check_in)} – ${fmtDate(r.check_out)}`}
                        style={{ gridColumn: `${from + 1} / ${to + 1}` }}>{r.guest_name}</Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </div></div>
        </div>
      );
    }}</State>
  );
}

export default function Reservations() {
  const can = useCanWrite();
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState<'list' | 'calendar' | 'timeline'>('list');
  const toggle = (open: boolean) => { const p = new URLSearchParams(params); open ? p.set('new', '1') : p.delete('new'); setParams(p, { replace: true }); };
  return (
    <Page title="การจอง" actions={<>
      <Tabs value={view} options={[['list', 'รายการ'], ['calendar', 'ปฏิทิน'], ['timeline', 'ไทม์ไลน์']]} onChange={setView} />
      {can('reservation:write') && <button className="btn primary" onClick={() => toggle(true)}><Plus size={18} />จองใหม่</button>}
    </>}>
      {view === 'list' ? <ListView /> : view === 'calendar' ? <CalendarView /> : <TimelineView />}
      {params.has('new') && can('reservation:write') && <NewReservation onClose={() => toggle(false)} />}
    </Page>
  );
}
