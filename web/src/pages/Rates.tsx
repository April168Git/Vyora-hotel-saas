import { ChevronLeft, ChevronRight, Plus, Sparkles } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { addDays, api, baht, fmtDate, localToday, toSatang } from '../api';
import { Buddy } from '../buddy';
import { BarChart } from '../charts';
import { Field, Form, Modal, Page, State, Tabs, useApp, useCan, useLoad } from '../ui';

type Tab = 'calendar' | 'seasons' | 'rules' | 'los' | 'extras';
const KIND: Record<string, string> = { SEASON: 'Season', FESTIVAL: 'เทศกาล', DAILY: 'ราคารายวัน' };
const DOW = ['', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์'];
const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const shortBaht = (s: number) => (s >= 100000 ? `฿${(s / 100000).toLocaleString('th-TH', { maximumFractionDigits: 1 })}K` : baht(s));
const typeName = (r: { room_type: string | null }) => r.room_type ?? 'ทุกประเภทห้อง';
const range = (a: string, b: string) => (a === b ? fmtDate(a, { dateStyle: 'medium' }) : `${fmtDate(a)} – ${fmtDate(b, { dateStyle: 'medium' })}`);

export default function Rates() {
  const [tab, setTab] = useState<Tab>('calendar');
  const s = useLoad(async () => {
    const [setup, types] = await Promise.all([api('GET', '/rates/setup'), api<any[]>('GET', '/room-types')]);
    return { ...setup, types };
  }, []);
  return (
    <Page title="ราคาห้องและเงื่อนไข" actions={<Tabs value={tab} onChange={setTab}
      options={[['calendar', 'ปฏิทินราคา'], ['seasons', 'Season และเทศกาล'], ['rules', 'Min stay / ปิดขาย'], ['los', 'ส่วนลดพักหลายคืน'], ['extras', 'คำขอเพิ่มเติม']]} />}>
      <State {...s} retry={s.reload}>{() => {
        const d = s.data!;
        if (!d.types.length) return <div className="card state"><Buddy mood="sleepy" tone="mint" />เพิ่มประเภทห้องในหน้า “ห้องพัก” ก่อน แล้วจึงตั้งราคา</div>;
        return (
          <div key={tab} className="fade-in stack">
            {tab === 'calendar' && <Calendar types={d.types} onChanged={s.reload} />}
            {tab === 'seasons' && <Seasons data={d} onChanged={s.reload} />}
            {tab === 'rules' && <StayRules data={d} onChanged={s.reload} />}
            {tab === 'los' && <Los data={d} onChanged={s.reload} />}
            {tab === 'extras' && <Extras items={d.extra_items} onChanged={s.reload} />}
          </div>
        );
      }}</State>
    </Page>
  );
}

const TypeSelect = ({ types, name = 'room_type_id', all = true }: { types: any[]; name?: string; all?: boolean }) => (
  <select name={name} defaultValue="">{all && <option value="">ทุกประเภทห้อง</option>}{types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
);

// ---------------- Calendar: price, demand vs last year, suggestions ----------------
function Calendar({ types, onChanged }: { types: any[]; onChanged: () => void }) {
  const { toast } = useApp();
  const [typeId, setTypeId] = useState(types[0].id);
  const [month, setMonth] = useState(localToday().slice(0, 7));
  const [open, setOpen] = useState<any>();
  const [busy, setBusy] = useState(false);
  const first = `${month}-01`;
  const last = addDays(new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 1)).toISOString().slice(0, 10), -1);
  const s = useLoad(() => api('GET', `/rates/calendar?room_type_id=${typeId}&from=${first}&to=${last}`), [typeId, month]);
  const shift = (n: number) => { const [y, m] = month.split('-').map(Number); setMonth(new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7)); };
  const setDaily = async (dates: string[], rate: number | null, message: string) => {
    await api('POST', '/rate-rules/daily', { room_type_id: typeId, dates, rate_satang: rate });
    toast(message); setOpen(undefined); await s.reload(); onChanged();
  };
  const applyAll = async (days: any[]) => {
    setBusy(true);
    try {
      const byPrice = new Map<number, string[]>();
      for (const d of days) byPrice.set(d.suggestion.price, [...(byPrice.get(d.suggestion.price) ?? []), d.date]);
      for (const [price, dates] of byPrice) await api('POST', '/rate-rules/daily', { room_type_id: typeId, dates, rate_satang: price });
      toast(`ใช้ราคาแนะนำ ${days.length} วันแล้ว`); await s.reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <>
      <div className="row wrap between">
        <div className="row wrap">
          <select aria-label="ประเภทห้อง" value={typeId} onChange={(e) => setTypeId(e.target.value)}>{types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <div className="row">
            <button className="icon-btn" aria-label="เดือนก่อน" onClick={() => shift(-1)}><ChevronLeft size={18} /></button>
            <strong className="month">{fmtDate(first, { month: 'long', year: 'numeric' })}</strong>
            <button className="icon-btn" aria-label="เดือนถัดไป" onClick={() => shift(1)}><ChevronRight size={18} /></button>
          </div>
        </div>
      </div>
      <State {...s} retry={s.reload}>{() => {
        const c = s.data;
        const suggested = c.days.filter((d: any) => d.suggestion && d.suggestion.price !== d.price);
        const past = c.days.filter((d: any) => d.date < c.today);
        const avg = (list: any[], f: (d: any) => number | null) => {
          const v = list.map(f).filter((x) => x !== null) as number[];
          return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
        };
        const lead = c.days[0].date.slice(0, 7) === localToday().slice(0, 7) ? past : c.days;
        return (
          <div key={`${typeId}${month}`} className="fade-in stack">
            <div className="stat-row">
              <div><small>ห้องประเภทนี้</small><strong>{c.rooms} ห้อง</strong></div>
              <div><small>เข้าพักเฉลี่ย {lead === past ? 'ที่ผ่านมาเดือนนี้' : 'ทั้งเดือน'}</small><strong>{pct(avg(lead, (d) => d.occupancy))}</strong><small>ปีที่แล้ว {pct(avg(lead, (d) => d.last_year.occupancy))}</small></div>
              <div><small>ราคาขายจริงเฉลี่ย (ADR)</small><strong>{avg(lead, (d) => d.adr) === null ? '—' : baht(Math.round(avg(lead, (d) => d.adr)!))}</strong>
                <small>ปีที่แล้ว {avg(lead, (d) => d.last_year.adr) === null ? '—' : baht(Math.round(avg(lead, (d) => d.last_year.adr)!))}</small></div>
              <div><small>วันที่มีราคาแนะนำ</small><strong>{suggested.length} วัน</strong>
                {suggested.length > 0 && <button className="btn sky" disabled={busy} onClick={() => applyAll(suggested)}><Sparkles size={16} />ใช้ทั้งหมด</button>}</div>
            </div>
            <div className="card">
              <div className="rate-cal">
                {['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'].map((d) => <span key={d} className="muted">{d}</span>)}
                {Array.from({ length: new Date(`${first}T00:00:00Z`).getUTCDay() }, (_, i) => <span key={`b${i}`} />)}
                {c.days.map((d: any) => (
                  <button key={d.date} className={`rate-day ${d.stop_sell ? 'stopped' : ''} ${d.date < c.today ? 'past' : ''} ${d.date === c.today ? 'today' : ''}`} onClick={() => setOpen(d)}>
                    <span className="row between"><b>{Number(d.date.slice(8))}</b>{d.rule && <i className={`dot k-${d.rule.kind}`} title={d.rule.name} />}</span>
                    <strong>{shortBaht(d.price)}</strong>
                    <span className="occ" aria-label={`เข้าพัก ${pct(d.occupancy)}`}><i style={{ width: `${(d.occupancy ?? 0) * 100}%` }} /></span>
                    <small>{pct(d.occupancy)}{d.last_year.occupancy !== null && d.last_year.sold > 0 ? ` · ปีก่อน ${pct(d.last_year.occupancy)}` : ''}</small>
                    {d.stop_sell && <em className="tag pink">ปิดขาย</em>}
                    {!d.stop_sell && d.min_stay && <em className="tag butter">≥{d.min_stay} คืน</em>}
                    {d.suggestion && d.suggestion.price !== d.price && <em className={`tag ${d.suggestion.pct > 0 ? 'mint' : 'lilac'}`}>{d.suggestion.pct > 0 ? '▲' : '▼'} {Math.abs(d.suggestion.pct)}%</em>}
                  </button>
                ))}
              </div>
              <p className="muted legend-row"><i className="dot k-SEASON" /> Season <i className="dot k-FESTIVAL" /> เทศกาล <i className="dot k-DAILY" /> ราคารายวัน · แถบ = สัดส่วนห้องที่ขายได้ · ▲▼ = ราคาแนะนำ</p>
            </div>
            <section className="card">
              <h2>อัตราเข้าพักเทียบปีที่แล้ว</h2>
              <BarChart series={['เดือนนี้', 'ปีที่แล้ว (วันเดียวกันในสัปดาห์)']} format={(v) => `${Math.round(v * 100)}%`}
                buckets={c.days.map((d: any) => ({ label: String(Number(d.date.slice(8))), title: fmtDate(d.date, { weekday: 'short', day: 'numeric', month: 'short' }), values: [d.occupancy ?? 0, d.last_year.occupancy ?? 0] }))} />
            </section>
            {open && <DayEditor day={open} today={c.today} rooms={c.rooms} typeId={typeId} onClose={() => setOpen(undefined)} onSave={setDaily} onChanged={async () => { setOpen(undefined); await s.reload(); onChanged(); }} />}
          </div>
        );
      }}</State>
    </>
  );
}

function DayEditor({ day: d, today, rooms, typeId, onClose, onSave, onChanged }: {
  day: any; today: string; rooms: number; typeId: string; onClose: () => void;
  onSave: (dates: string[], rate: number | null, m: string) => Promise<void>; onChanged: () => Promise<void>;
}) {
  const { toast } = useApp();
  const past = d.date < today;
  return (
    <Modal title={fmtDate(d.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} onClose={onClose}>
      <dl>
        <dt>ราคาตอนนี้</dt><dd>{baht(d.price)}</dd>
        <dt>ที่มา</dt><dd>{d.rule ? `${KIND[d.rule.kind]}: ${d.rule.name}` : d.weekend ? 'ราคาวันหยุด' : 'ราคาวันธรรมดา'} (ฐาน {baht(d.base)})</dd>
        <dt>ขายได้</dt><dd>{d.sold} จาก {rooms} ห้อง ({pct(d.occupancy)})</dd>
        <dt>ราคาขายจริง</dt><dd>{d.adr ? baht(d.adr) : '—'}</dd>
        <dt>ปีที่แล้ว</dt><dd>{fmtDate(d.last_year.date, { dateStyle: 'medium' })}: ขาย {d.last_year.sold} ห้อง ({pct(d.last_year.occupancy)}){d.last_year.adr ? ` · ${baht(d.last_year.adr)}` : ''}</dd>
        {d.min_stay && <><dt>Min stay</dt><dd>อย่างน้อย {d.min_stay} คืน</dd></>}
        {d.stop_sell && <><dt>สถานะ</dt><dd>ปิดรับจอง</dd></>}
      </dl>
      {d.suggestion && d.suggestion.price !== d.price && (
        <div className={`suggest ${d.suggestion.pct > 0 ? 'up' : 'down'}`}>
          <Buddy size={48} mood={d.suggestion.pct > 0 ? 'happy' : 'calm'} tone={d.suggestion.pct > 0 ? 'mint' : 'lilac'} />
          <div><strong>แนะนำ {baht(d.suggestion.price)} ({d.suggestion.pct > 0 ? '+' : ''}{d.suggestion.pct}%)</strong><small>{d.suggestion.reason}</small></div>
          <button className="btn primary" onClick={() => onSave([d.date], d.suggestion.price, 'ใช้ราคาแนะนำแล้ว')}>ใช้ราคานี้</button>
        </div>
      )}
      {!past && <>
        <Form submit="ตั้งราคาวันนี้" onSubmit={(v) => onSave([d.date], toSatang(v.rate), 'บันทึกราคาแล้ว')}>
          <Field label="ราคาเฉพาะวันนี้ (บาท ต่อคืน)"><input name="rate" type="number" min="0" step="1" required defaultValue={d.price / 100} /></Field>
        </Form>
        <div className="row wrap">
          {d.daily_override && <button className="btn" onClick={() => onSave([d.date], null, 'กลับไปใช้ราคาตามกฎแล้ว')}>ล้างราคาเฉพาะวัน</button>}
          {!d.stop_sell && <button className="btn" onClick={async () => {
            try {
              await api('POST', '/stay-rules', { room_type_id: typeId, start_date: d.date, end_date: d.date, stop_sell: true, note: null });
              toast('ปิดรับจองวันนี้แล้ว'); await onChanged();
            } catch (e) { toast((e as Error).message); }
          }}>ปิดรับจองวันนี้</button>}
        </div>
        {d.stop_sell && <p className="muted">ยกเลิกการปิดขายได้ที่แท็บ “Min stay / ปิดขาย”</p>}
      </>}
    </Modal>
  );
}

function RuleList({ rows, render, onRemove, empty }: { rows: any[]; render: (r: any) => ReactNode; onRemove: (r: any) => Promise<void>; empty: string }) {
  const { toast } = useApp();
  if (!rows.length) return <p className="muted">{empty}</p>;
  return (
    <div className="stack">{rows.map((r) => (
      <div key={r.id} className="card list-item">
        {render(r)}
        <button className="btn" onClick={async () => { if (!confirm('ลบรายการนี้?')) return; try { await onRemove(r); toast('ลบแล้ว'); } catch (e) { toast((e as Error).message); } }}>ลบ</button>
      </div>
    ))}</div>
  );
}

// ---------------- Seasons & festivals + weekend days ----------------
function Seasons({ data, onChanged }: { data: any; onChanged: () => Promise<void> }) {
  const { toast } = useApp();
  const can = useCan();
  const [adding, setAdding] = useState(false);
  const [adjust, setAdjust] = useState('PERCENT');
  const [weekend, setWeekend] = useState<number[]>(data.weekend_days);
  const describe = (r: any) => (r.adjust === 'FIXED' ? `ราคา ${baht(r.value)} ต่อคืน` : `${r.value > 0 ? '+' : ''}${r.value / 100}% จากราคาปกติ`);
  return (
    <>
      <section className="card">
        <h2>ราคาวันธรรมดาและวันหยุด</h2>
        <p className="muted">ตั้งราคาวันหยุดของแต่ละประเภทห้องได้ที่หน้า “ห้องพัก” แท็บประเภทห้อง ส่วนนี้เลือกว่าคืนไหนนับเป็นวันหยุด</p>
        <div className="row wrap">
          {[1, 2, 3, 4, 5, 6, 7].map((d) => (
            <button key={d} className={`tab ${weekend.includes(d) ? 'on' : ''}`} aria-pressed={weekend.includes(d)} disabled={!can('settings:manage')}
              onClick={() => setWeekend(weekend.includes(d) ? weekend.filter((x) => x !== d) : [...weekend, d])}>คืนวัน{DOW[d]}</button>
          ))}
        </div>
        {can('settings:manage') && <div><button className="btn" onClick={async () => {
          try { await api('PATCH', '/settings', { weekend_days: weekend }); toast('บันทึกวันหยุดแล้ว'); await onChanged(); } catch (e) { toast((e as Error).message); }
        }}>บันทึกวันหยุด</button></div>}
      </section>
      <div className="row between"><h2>Season และเทศกาล</h2><button className="btn primary" onClick={() => setAdding(true)}><Plus size={18} />เพิ่ม</button></div>
      <p className="muted">ถ้าวันเดียวกันมีทั้ง Season และเทศกาล ระบบใช้ราคาเทศกาล ถ้ากฎของประเภทห้องซ้อนกับกฎของทุกห้อง ระบบใช้กฎของประเภทห้อง</p>
      <RuleList rows={data.rules} empty="ยังไม่มี Season หรือเทศกาล ราคาจะเป็นราคาปกติทั้งปี"
        onRemove={async (r) => { await api('PATCH', `/rate-rules/${r.id}`, { is_active: false }); await onChanged(); }}
        render={(r) => <span><strong><span className={`badge ${r.kind === 'FESTIVAL' ? 'pink' : 'sky'}`}>{KIND[r.kind]}</span> {r.name}</strong>
          <small>{range(r.start_date, r.end_date)} · {typeName(r)} · {describe(r)}</small></span>} />
      {adding && <Modal title="เพิ่ม Season หรือเทศกาล" onClose={() => setAdding(false)}>
        <Form submit="บันทึก" onSubmit={async (v) => {
          await api('POST', '/rate-rules', {
            kind: v.kind, name: v.name, room_type_id: v.room_type_id || null, start_date: v.start_date, end_date: v.end_date, adjust,
            value: adjust === 'PERCENT' ? Math.round(Number(v.value) * 100) : toSatang(v.value),
          });
          setAdding(false); toast('บันทึกแล้ว'); await onChanged();
        }}>
          <div className="grid2">
            <Field label="ชนิด"><select name="kind"><option value="SEASON">Season (High / Low)</option><option value="FESTIVAL">เทศกาล</option></select></Field>
            <Field label="ชื่อ"><input name="name" required maxLength={80} placeholder="เช่น High Season, สงกรานต์" /></Field>
            <Field label="ตั้งแต่คืนวันที่"><input name="start_date" type="date" required /></Field>
            <Field label="ถึงคืนวันที่"><input name="end_date" type="date" required /></Field>
            <Field label="ใช้กับ"><TypeSelect types={data.types} /></Field>
            <Field label="วิธีกำหนดราคา"><select value={adjust} onChange={(e) => setAdjust(e.target.value)}><option value="PERCENT">ปรับเป็น % จากราคาปกติ</option><option value="FIXED">กำหนดราคาตายตัว</option></select></Field>
          </div>
          <Field label={adjust === 'PERCENT' ? 'ปรับกี่ % (ลดราคาใส่ติดลบ เช่น -15)' : 'ราคาต่อคืน (บาท)'}>
            <input name="value" type="number" step={adjust === 'PERCENT' ? '1' : '0.01'} min={adjust === 'PERCENT' ? -90 : 0} max={adjust === 'PERCENT' ? 500 : undefined} required /></Field>
        </Form>
      </Modal>}
    </>
  );
}

// ---------------- Minimum stay & stop sell ----------------
function StayRules({ data, onChanged }: { data: any; onChanged: () => Promise<void> }) {
  const { toast } = useApp();
  const [adding, setAdding] = useState(false);
  return (
    <>
      <div className="row between"><h2>Minimum stay และปิดรับจอง</h2><button className="btn primary" onClick={() => setAdding(true)}><Plus size={18} />เพิ่ม</button></div>
      <p className="muted">Minimum stay ดูจากวันเข้าพัก ส่วนการปิดรับจองมีผลถ้าคืนใดคืนหนึ่งของการจองตรงกับวันที่ปิด เจ้าของและผู้จัดการกดยกเว้นได้ตอนจอง</p>
      <RuleList rows={data.stay_rules} empty="ยังไม่มีเงื่อนไข รับจองได้ทุกวันโดยไม่จำกัดจำนวนคืน"
        onRemove={async (r) => { await api('PATCH', `/stay-rules/${r.id}`, { is_active: false }); await onChanged(); }}
        render={(r) => <span><strong>{r.stop_sell && <span className="badge pink">ปิดรับจอง</span>} {r.min_stay && <span className="badge butter">อย่างน้อย {r.min_stay} คืน</span>}</strong>
          <small>{range(r.start_date, r.end_date)} · {typeName(r)}{r.note && ` · ${r.note}`}</small></span>} />
      {adding && <Modal title="เพิ่มเงื่อนไขการจอง" onClose={() => setAdding(false)}>
        <Form submit="บันทึก" onSubmit={async (v) => {
          await api('POST', '/stay-rules', {
            room_type_id: v.room_type_id || null, start_date: v.start_date, end_date: v.end_date,
            min_stay: v.min_stay ? Number(v.min_stay) : null, stop_sell: v.stop_sell === 'on', note: v.note || null,
          });
          setAdding(false); toast('บันทึกแล้ว'); await onChanged();
        }}>
          <div className="grid2">
            <Field label="ตั้งแต่"><input name="start_date" type="date" required /></Field>
            <Field label="ถึง"><input name="end_date" type="date" required /></Field>
          </div>
          <Field label="ใช้กับ"><TypeSelect types={data.types} /></Field>
          <Field label="ต้องพักอย่างน้อย (คืน) ว่างไว้ถ้าไม่จำกัด"><input name="min_stay" type="number" min="2" max="60" /></Field>
          <label className="check"><input type="checkbox" name="stop_sell" />ปิดรับจองช่วงนี้ (Stop Sell)</label>
          <Field label="หมายเหตุ"><input name="note" maxLength={200} placeholder="เช่น ปิดปรับปรุงห้อง" /></Field>
        </Form>
      </Modal>}
    </>
  );
}

// ---------------- Length-of-stay discounts ----------------
function Los({ data, onChanged }: { data: any; onChanged: () => Promise<void> }) {
  const { toast } = useApp();
  return (
    <>
      <h2>ส่วนลดตามจำนวนคืน</h2>
      <p className="muted">ระบบใช้ส่วนลดขั้นที่ได้มากที่สุดที่การจองเข้าเงื่อนไข เช่น ตั้ง 3 คืนลด 5% และ 7 คืนลด 15% การพัก 8 คืนจะได้ 15%</p>
      <RuleList rows={data.los} empty="ยังไม่มีส่วนลดพักหลายคืน"
        onRemove={async (r) => { await api('PATCH', `/los-discounts/${r.id}`, { is_active: false }); await onChanged(); }}
        render={(r) => <span><strong>พัก {r.min_nights} คืนขึ้นไป ลด {r.percent_bp / 100}%</strong><small>{typeName(r)}</small></span>} />
      <div className="card narrow">
        <Form submit="เพิ่มส่วนลด" onSubmit={async (v) => {
          await api('POST', '/los-discounts', { room_type_id: v.room_type_id || null, min_nights: Number(v.min_nights), percent_bp: Math.round(Number(v.percent) * 100) });
          toast('เพิ่มส่วนลดแล้ว'); await onChanged();
        }}>
          <div className="grid2">
            <Field label="พักตั้งแต่ (คืน)"><input name="min_nights" type="number" min="2" max="365" required defaultValue="3" /></Field>
            <Field label="ลด (%)"><input name="percent" type="number" min="1" max="90" step="0.5" required defaultValue="10" /></Field>
          </div>
          <Field label="ใช้กับ"><TypeSelect types={data.types} /></Field>
        </Form>
      </div>
    </>
  );
}

// ---------------- Extra request items ----------------
function Extras({ items, onChanged }: { items: any[]; onChanged: () => Promise<void> }) {
  const { toast } = useApp();
  const [edit, setEdit] = useState<any>();
  const sorted = useMemo(() => items, [items]);
  return (
    <>
      <div className="row between"><h2>คำขอเพิ่มเติม</h2><button className="btn primary" onClick={() => setEdit({})}><Plus size={18} />เพิ่มรายการ</button></div>
      <p className="muted">พนักงานเลือกได้ตอนจองหรือระหว่างเข้าพัก ระบบบวกราคาเข้าบิลและส่งงานให้แม่บ้านอัตโนมัติ</p>
      <div className="cards">{sorted.map((i) => (
        <button key={i.id} className={`card person ${i.is_active ? '' : 'off'}`} onClick={() => setEdit(i)}>
          <strong>{i.name}</strong>
          <span className="big-s">{i.price_satang ? baht(i.price_satang) : 'ฟรี'}<small> {i.price_satang ? (i.charge_per === 'NIGHT' ? 'ต่อคืน' : 'ต่อการเข้าพัก') : ''}</small></span>
          <small>สูงสุด {i.max_qty} ชิ้น{!i.is_active && ' · ปิดใช้งาน'}</small>
        </button>
      ))}</div>
      {edit && <Modal title={edit.id ? `แก้ไข ${edit.name}` : 'เพิ่มรายการ'} onClose={() => setEdit(undefined)}>
        <Form submit="บันทึกรายการ" onSubmit={async (v) => {
          const body = { name: v.name, price_satang: toSatang(v.price), charge_per: v.charge_per, max_qty: Number(v.max_qty), is_active: v.is_active === 'on' };
          await api(edit.id ? 'PATCH' : 'POST', edit.id ? `/extra-items/${edit.id}` : '/extra-items', body);
          setEdit(undefined); toast('บันทึกรายการแล้ว'); await onChanged();
        }}>
          <Field label="ชื่อ"><input name="name" required maxLength={80} defaultValue={edit.name} placeholder="เช่น หมอนเพิ่ม, เตียงเด็ก" /></Field>
          <div className="grid2">
            <Field label="ราคา (บาท, 0 = ฟรี)"><input name="price" type="number" min="0" step="0.01" required defaultValue={edit.id ? edit.price_satang / 100 : 0} /></Field>
            <Field label="คิดราคา"><select name="charge_per" defaultValue={edit.charge_per ?? 'STAY'}><option value="STAY">ครั้งเดียวต่อการเข้าพัก</option><option value="NIGHT">ต่อคืน</option></select></Field>
            <Field label="จำนวนสูงสุดต่อการจอง"><input name="max_qty" type="number" min="1" max="50" required defaultValue={edit.max_qty ?? 5} /></Field>
          </div>
          <label className="check"><input type="checkbox" name="is_active" defaultChecked={edit.is_active ?? true} />เปิดให้เลือก</label>
        </Form>
      </Modal>}
    </>
  );
}
