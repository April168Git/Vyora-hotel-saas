import { FileSpreadsheet, Printer } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { addDays, api, baht, fmtDate } from '../api';
import { Buddy } from '../buddy';
import { BarChart, HBars, LineChart, SERIES } from '../charts';
import { CATEGORIES, CHANNELS, METHODS, Page, Tabs, useApp, useLoad } from '../ui';

type Group = 'day' | 'week' | 'month' | 'year';
type Preset = '7' | '30' | 'month' | 'year' | 'custom';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
const WEEKDAYS = ['', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์'];

const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toLocaleString('th-TH', { maximumFractionDigits: 1 })}%`);
const money = (v: number | null) => (v === null ? '—' : baht(Math.round(v)));
const num = (v: number | null, d = 1) => (v === null ? '—' : v.toLocaleString('th-TH', { maximumFractionDigits: d }));
const short = (satang: number) => {
  const b = satang / 100;
  return b >= 1e6 ? `${num(b / 1e6)}M` : b >= 1e3 ? `${num(b / 1e3)}K` : num(b, 0);
};

function range(p: Preset): [string, string] {
  const t = today();
  if (p === '7') return [addDays(t, -6), t];
  if (p === '30') return [addDays(t, -29), t];
  if (p === 'month') return [`${t.slice(0, 7)}-01`, t];
  return [`${t.slice(0, 4)}-01-01`, t];
}

function bucketKey(d: string, g: Group) {
  if (g === 'day') return d;
  if (g === 'month') return d.slice(0, 7);
  if (g === 'year') return d.slice(0, 4);
  const dow = (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday-start weeks
  return addDays(d, -dow);
}
function bucketLabel(k: string, g: Group) {
  if (g === 'year') return [String(Number(k) + 543), `ปี ${Number(k) + 543}`];
  if (g === 'month') return [fmtDate(`${k}-01`, { month: 'short' }), fmtDate(`${k}-01`, { month: 'long', year: 'numeric' })];
  if (g === 'week') return [fmtDate(k), `สัปดาห์เริ่ม ${fmtDate(k, { dateStyle: 'medium' })}`];
  return [fmtDate(k, { day: 'numeric' }), fmtDate(k, { weekday: 'short', day: 'numeric', month: 'short' })];
}

function Delta({ now, before, fmt }: { now: number | null; before: number | null; fmt: (v: number | null) => string }) {
  if (now === null || before === null) return <small>ไม่มีข้อมูลช่วงก่อนให้เทียบ</small>;
  if (before === 0) return <small>{now === 0 ? 'เท่ากับช่วงก่อน' : 'ช่วงก่อนเป็น 0'}</small>;
  const change = (now - before) / Math.abs(before);
  const arrow = change > 0 ? '▲' : change < 0 ? '▼' : '•';
  return <small>{arrow} {pct(Math.abs(change))} จากช่วงก่อน ({fmt(before)})</small>;
}

const METRICS = [
  ['revenue', 'รายได้ (ไม่รวม VAT)', money, 'ค่าห้อง + บริการเสริม ตามวันที่ให้บริการ', 'รายการค่าใช้จ่ายใน folio ที่ไม่ถูกยกเลิก หัก VAT'],
  ['occupancy', 'อัตราเข้าพัก (Occupancy)', pct, 'ห้องที่ขายได้ ÷ ห้องที่พร้อมขาย', 'คืนที่ลงค่าห้อง ÷ (ห้องเปิดขายปัจจุบัน × จำนวนวัน)'],
  ['adr', 'ADR (ราคาเฉลี่ยต่อห้องต่อคืน)', money, 'รายได้ค่าห้อง ÷ ห้องที่ขายได้', 'ค่าห้องรายคืนใน folio'],
  ['revpar', 'RevPAR (รายได้ต่อห้องที่มี)', money, 'รายได้ค่าห้อง ÷ ห้องที่พร้อมขาย (= ADR × Occupancy)', 'ค่าห้องรายคืน และจำนวนห้องเปิดขาย'],
  ['alos', 'ระยะพักเฉลี่ย (ALOS)', (v: number | null) => (v === null ? '—' : `${num(v)} คืน`), 'จำนวนคืนรวม ÷ จำนวนการเข้าพัก', 'การจองที่ Check-out ในช่วงนี้'],
  ['conversion_rate', 'อัตราการจองที่ได้เข้าพักจริง', pct, 'การจองที่เข้าพัก ÷ การจองที่จบแล้ว (ไม่นับที่ยังรอเข้าพัก)', 'การจองที่สร้างในช่วงนี้'],
  ['cancellation_rate', 'อัตราการยกเลิก', pct, 'การจองที่ยกเลิก ÷ การจองทั้งหมด', 'การจองที่สร้างในช่วงนี้'],
  ['revenue_per_guest', 'รายได้ต่อแขก', money, 'รายได้ ÷ จำนวนแขกที่มีรายการในช่วงนี้', 'folio และข้อมูลลูกค้า'],
] as const;

export default function Analytics() {
  const { hotel, toast } = useApp();
  const [preset, setPreset] = useState<Preset>('30');
  const [custom, setCustom] = useState(range('30'));
  const [from, to] = preset === 'custom' ? custom : range(preset);
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  const [groupChoice, setGroup] = useState<Group>();
  const group: Group = groupChoice ?? (days <= 31 ? 'day' : days <= 186 ? 'week' : 'month');
  const valid = to >= from && days <= 1100;
  const s = useLoad(() => (valid ? api('GET', `/analytics?from=${from}&to=${to}`) : Promise.reject(new Error('ช่วงวันที่ไม่ถูกต้อง (สูงสุด 3 ปี)'))), [from, to]);
  const canExport = hotel?.subscription_status === 'TRIAL' || !!hotel?.features?.includes('export');

  const buckets = useMemo(() => {
    if (!s.data) return [];
    const map = new Map<string, any>();
    for (const d of s.data.daily) {
      const k = bucketKey(d.date, group);
      const b = map.get(k) ?? { key: k, days: 0, room_nights: 0, room_rev: 0, extra_rev: 0, received: 0, direct_cost: 0, overhead: 0, bookings: 0, cancellations: 0 };
      b.days++;
      for (const f of ['room_nights', 'room_rev', 'extra_rev', 'received', 'direct_cost', 'overhead', 'bookings', 'cancellations']) b[f] += d[f];
      map.set(k, b);
    }
    return [...map.values()].map((b) => {
      const [label, title] = bucketLabel(b.key, group);
      return { ...b, label, title, occupancy: s.data.rooms ? b.room_nights / (s.data.rooms * b.days) : null };
    });
  }, [s.data, group]);

  const exportExcel = async () => {
    const { default: writeXlsx } = await import('write-excel-file/browser');
    const d = s.data, k = d.kpi, p = d.previous.kpi;
    const head = (cols: string[]) => cols.map((value) => ({ value, fontWeight: 'bold' as const }));
    const baht2 = (v: number | null) => ({ value: v === null ? null : v / 100, type: Number, format: '#,##0.00' });
    const rows = [
      head(['ตัวชี้วัด', `${from} ถึง ${to}`, `${d.previous.from} ถึง ${d.previous.to}`, 'สูตร']),
      ...METRICS.map(([key, label, , formula]) => {
        const isMoney = ['revenue', 'adr', 'revpar', 'revenue_per_guest'].includes(key);
        const isPct = ['occupancy', 'conversion_rate', 'cancellation_rate'].includes(key);
        const cell = (v: number | null) => (isMoney ? baht2(v) : { value: v, type: Number, format: isPct ? '0.0%' : '0.0' });
        return [{ value: label }, cell(k[key]), cell(p[key]), { value: formula }];
      }),
      ...([['ต้นทุนตรง', 'direct_cost'], ['กำไรขั้นต้น', 'gross_profit'], ['ค่าใช้จ่ายดำเนินงาน', 'overhead'], ['กำไรสุทธิโดยประมาณ', 'net_profit'],
        ['VAT (ไม่นับเป็นรายได้)', 'vat'], ['เงินรับจริง', 'received'], ['กระแสเงินสด', 'cash_flow']] as const)
        .map(([label, key]) => [{ value: label }, baht2(k[key]), baht2(p[key]), { value: '' }]),
    ];
    const series = [
      head(['ช่วง', 'ห้องที่ขายได้', 'Occupancy', 'ค่าห้อง', 'บริการเสริม', 'เงินรับ', 'ต้นทุนตรง', 'ค่าใช้จ่ายดำเนินงาน', 'การจองใหม่', 'ยกเลิก']),
      ...buckets.map((b) => [{ value: b.title }, { value: b.room_nights, type: Number }, { value: b.occupancy, type: Number, format: '0.0%' },
        baht2(b.room_rev), baht2(b.extra_rev), baht2(b.received), baht2(b.direct_cost), baht2(b.overhead),
        { value: b.bookings, type: Number }, { value: b.cancellations, type: Number }]),
    ];
    const split = (title: string, list: any[], names: Record<string, string> = {}, isMoney = true) => [
      head([title, isMoney ? 'บาท' : 'จำนวน']), ...list.map((r) => [{ value: names[r.label] ?? r.label }, isMoney ? baht2(r.value) : { value: r.value, type: Number }]), [],
    ];
    const breakdown = [
      ...split('รายได้ค่าห้องตามประเภทห้อง', d.revenue_by_room_type), ...split('รายได้ตามช่องทางการจอง', d.revenue_by_channel, CHANNELS),
      ...split('รายได้บริการเสริม', d.revenue_by_category, CATEGORIES), ...split('เงินรับตามช่องทางชำระ', d.received_by_method, METHODS),
      ...split('ค่าใช้จ่ายตามหมวด', d.expenses_by_category), ...split('จำนวนการจองตามช่องทาง', d.bookings_by_channel, CHANNELS, false),
    ];
    try {
      await writeXlsx([{ sheet: 'สรุป', data: rows }, { sheet: 'รายช่วง', data: series }, { sheet: 'แยกตามหมวด', data: breakdown }] as any)
        .toFile(`analytics-${from}-${to}.xlsx`);
    } catch (e) { toast(`สร้างไฟล์ไม่สำเร็จ: ${(e as Error).message}`); }
  };

  return (
    <Page title="วิเคราะห์ผลประกอบการ" actions={s.data && <>
      <button className="btn" disabled={!canExport} title={canExport ? undefined : 'ใช้ได้ในแพ็กเกจ Business ขึ้นไป'} onClick={exportExcel}><FileSpreadsheet size={18} />Excel</button>
      <button className="btn" disabled={!canExport} title={canExport ? 'เลือก “บันทึกเป็น PDF” ในหน้าต่างพิมพ์' : 'ใช้ได้ในแพ็กเกจ Business ขึ้นไป'} onClick={() => window.print()}><Printer size={18} />PDF</button>
    </>}>
      <div className="filters no-print">
        <Tabs value={preset} onChange={(v) => { setPreset(v); setGroup(undefined); }}
          options={[['7', '7 วัน'], ['30', '30 วัน'], ['month', 'เดือนนี้'], ['year', 'ปีนี้'], ['custom', 'กำหนดเอง']]} />
        {preset === 'custom' && <div className="row wrap">
          <input type="date" aria-label="ตั้งแต่" value={custom[0]} max={custom[1]} onChange={(e) => e.target.value && setCustom([e.target.value, custom[1]])} />
          <input type="date" aria-label="ถึง" value={custom[1]} min={custom[0]} onChange={(e) => e.target.value && setCustom([custom[0], e.target.value])} />
        </div>}
        <Tabs value={group} onChange={setGroup} options={[['day', 'รายวัน'], ['week', 'รายสัปดาห์'], ['month', 'รายเดือน'], ['year', 'รายปี']]} />
        {!canExport && <small className="muted">Export ใช้ได้ในแพ็กเกจ Business ขึ้นไป <Link to="/billing">ดูแพ็กเกจ</Link></small>}
      </div>
      <p className="print-only">{hotel?.name} · {fmtDate(from, { dateStyle: 'long' })} – {fmtDate(to, { dateStyle: 'long' })}</p>

      {s.error ? (
        <div className="card state">
          <Buddy mood="wow" tone="lilac" />
          {/PLAN_FEATURE|แพ็กเกจ/.test(s.error) || s.error === 'analytics' ? <>
            <p>หน้าวิเคราะห์ใช้ได้ในแพ็กเกจ Professional ขึ้นไป</p><Link className="btn primary" to="/billing">ดูแพ็กเกจ</Link>
          </> : <><p>{s.error}</p><button className="btn" onClick={s.reload}>ลองอีกครั้ง</button></>}
        </div>
      ) : !s.data ? <div className="card state" aria-busy="true"><span className="spinner" />กำลังคำนวณ</div> : (() => {
        const d = s.data, k = d.kpi, p = d.previous.kpi;
        const empty = k.revenue === 0 && k.bookings === 0 && k.expenses === 0;
        const ranked = d.weekdays.filter((w: any) => w.occupancy !== null).sort((a: any, b: any) => b.occupancy - a.occupancy);
        const peakHour = [...d.bookings_by_hour].sort((a: any, b: any) => b.value - a.value)[0];
        const named = (list: any[], names: Record<string, string>) => list.map((r) => ({ ...r, label: names[r.label] ?? r.label }));
        return (
          <div className={`analytics ${s.loading ? 'stale' : ''}`}>
            {empty && <div className="card state"><Buddy mood="sleepy" tone="sky" />ยังไม่มีข้อมูลในช่วงนี้ ลองเลือกช่วงเวลาอื่น</div>}
            <div className="kpis">
              {METRICS.map(([key, label, fmt], i) => (
                <div key={key} className={`card kpi ${['hero-dark', 'sky-card', 'pink-card', 'mint-card'][i] ?? ''}`}>
                  <small>{label}</small><strong>{fmt(k[key])}</strong>
                  <Delta now={k[key]} before={p[key]} fmt={fmt} />
                </div>
              ))}
            </div>

            <section className="card">
              <h2>รายได้</h2>
              <BarChart stacked series={['ค่าห้อง', 'บริการเสริม']} format={short} tipFormat={baht}
                buckets={buckets.map((b) => ({ label: b.label, title: b.title, values: [b.room_rev, b.extra_rev] }))} />
              <p className="muted">ตัวเลขทั้งหมดไม่รวม VAT ({baht(k.vat)} ในช่วงนี้) และนับตามวันที่ให้บริการ เงินมัดจำที่ยังไม่ได้เข้าพักจึงไม่ถูกนับ</p>
              <div className="split3">
                <div><h3>ตามประเภทห้อง</h3><HBars rows={d.revenue_by_room_type.map((r: any) => ({ ...r, note: `${r.nights} คืน` }))} format={baht} /></div>
                <div><h3>ตามช่องทางการจอง</h3><HBars rows={named(d.revenue_by_channel, CHANNELS)} format={baht} /></div>
                <div><h3>บริการเสริม</h3><HBars rows={named(d.revenue_by_category, CATEGORIES)} format={baht} empty="ยังไม่มีรายได้บริการเสริม" /></div>
              </div>
            </section>

            <section className="card">
              <h2>การเข้าพัก</h2>
              <p className="muted">ห้องที่ขายได้ {num(k.room_nights, 0)} จาก {num(k.available_room_nights, 0)} ห้อง-คืน (ห้องเปิดขาย {d.rooms} ห้อง)</p>
              <LineChart max={1} format={(v) => pct(v)} points={buckets.map((b) => ({ label: b.label, title: b.title, value: b.occupancy }))} />
              <h3>แยกตามวันในสัปดาห์</h3>
              {ranked.length > 1 && <p>สูงสุดวัน{WEEKDAYS[ranked[0].dow]} {pct(ranked[0].occupancy)} · ต่ำสุดวัน{WEEKDAYS[ranked.at(-1).dow]} {pct(ranked.at(-1).occupancy)}</p>}
              <HBars rows={d.weekdays.filter((w: any) => w.occupancy !== null).map((w: any) => ({ label: WEEKDAYS[w.dow], value: w.occupancy }))} format={pct} />
            </section>

            <section className="card">
              <h2>การจอง</h2>
              <div className="stat-row">
                <div><small>การจองใหม่</small><strong>{num(k.bookings, 0)}</strong></div>
                <div><small>ยกเลิก</small><strong>{num(k.cancellations, 0)}</strong></div>
                <div><small>Walk-in</small><strong>{num(k.walk_ins, 0)}</strong></div>
                <div><small>จองล่วงหน้าเฉลี่ย</small><strong>{k.lead_days === null ? '—' : `${num(k.lead_days)} วัน`}</strong></div>
              </div>
              <BarChart series={['การจองใหม่', 'ยกเลิก']} format={(v) => num(v, 0)}
                buckets={buckets.map((b) => ({ label: b.label, title: b.title, values: [b.bookings, b.cancellations] }))} />
              <div className="split3">
                <div><h3>ช่องทางที่จองมากที่สุด</h3><HBars rows={named(d.bookings_by_channel, CHANNELS)} format={(v) => `${v} ครั้ง`} /></div>
                <div><h3>ช่วงเวลาที่มีการจอง</h3>
                  {peakHour ? <p>จองมากที่สุดช่วง {String(peakHour.hour).padStart(2, '0')}:00–{String(peakHour.hour + 1).padStart(2, '0')}:00 น.</p> : <p className="muted">ยังไม่มีข้อมูล</p>}
                  <HBars rows={d.bookings_by_hour.map((h: any) => ({ label: `${String(h.hour).padStart(2, '0')}:00`, value: h.value }))} format={(v) => `${v}`} empty="" />
                </div>
              </div>
            </section>

            <section className="card">
              <h2>การเงิน</h2>
              <BarChart series={['รายได้', 'ค่าใช้จ่าย']} format={short} tipFormat={baht}
                buckets={buckets.map((b) => ({ label: b.label, title: b.title, values: [b.room_rev + b.extra_rev, b.direct_cost + b.overhead] }))} />
              <div className="split3">
                <table className="pnl">
                  <tbody>
                    <tr><td>รายได้ (ไม่รวม VAT)</td><td>{baht(k.revenue)}</td></tr>
                    <tr><td>หัก ต้นทุนตรง</td><td>−{baht(k.direct_cost)}</td></tr>
                    <tr className="sum"><td>กำไรขั้นต้น</td><td>{baht(k.gross_profit)}</td></tr>
                    <tr><td>หัก ค่าใช้จ่ายดำเนินงาน</td><td>−{baht(k.overhead)}</td></tr>
                    <tr className="sum"><td>กำไรสุทธิโดยประมาณ</td><td>{baht(k.net_profit)}</td></tr>
                    <tr className="gap"><td>เงินรับจริง (รวมมัดจำ หักคืนเงิน)</td><td>{baht(k.received)}</td></tr>
                    <tr><td>หัก ค่าใช้จ่ายทั้งหมด</td><td>−{baht(k.expenses)}</td></tr>
                    <tr className="sum"><td>กระแสเงินสดสุทธิ</td><td>{baht(k.cash_flow)}</td></tr>
                  </tbody>
                </table>
                <div><h3>เงินรับตามช่องทาง</h3><HBars rows={named(d.received_by_method, METHODS)} format={baht} /></div>
                <div><h3>ค่าใช้จ่ายตามหมวด</h3><HBars rows={d.expenses_by_category.map((e: any) => ({ label: e.label, value: e.value, note: e.kind === 'DIRECT' ? 'ต้นทุนตรง' : 'ดำเนินงาน' }))} format={baht} /></div>
              </div>
              <p className="muted">กำไรเป็นค่าประมาณ ยังไม่หักภาษีเงินได้และค่าเสื่อมราคา รายได้นับตามวันที่ให้บริการ ส่วนเงินรับนับตามวันที่รับเงิน จึงไม่นำสองตัวเลขนี้มาบวกกัน</p>
            </section>

            <section className="card">
              <h2>ตัวชี้วัดและที่มาของตัวเลข</h2>
              <div className="table-wrap"><table className="data">
                <thead><tr><th>ตัวชี้วัด</th><th>ช่วงนี้</th><th>ช่วงก่อน</th><th>สูตร</th><th>มาจาก</th></tr></thead>
                <tbody>{METRICS.map(([key, label, fmt, formula, source]) => (
                  <tr key={key}><td>{label}</td><td>{fmt(k[key])}</td><td>{fmt(p[key])}</td><td>{formula}</td><td>{source}</td></tr>))}</tbody>
              </table></div>
              <p className="muted">ช่วงก่อน = {fmtDate(d.previous.from, { dateStyle: 'medium' })} – {fmtDate(d.previous.to, { dateStyle: 'medium' })} (จำนวนวันเท่ากัน)</p>
            </section>

            <section className="card">
              <h2>ข้อมูลรายช่วง</h2>
              <div className="table-wrap"><table className="data">
                <thead><tr><th>ช่วง</th><th>ห้องที่ขาย</th><th>Occupancy</th><th>ค่าห้อง</th><th>บริการเสริม</th><th>เงินรับ</th><th>ค่าใช้จ่าย</th><th>จองใหม่</th><th>ยกเลิก</th></tr></thead>
                <tbody>{buckets.map((b) => (
                  <tr key={b.key}><td>{b.title}</td><td>{b.room_nights}</td><td>{pct(b.occupancy)}</td><td>{baht(b.room_rev)}</td><td>{baht(b.extra_rev)}</td>
                    <td>{baht(b.received)}</td><td>{baht(b.direct_cost + b.overhead)}</td><td>{b.bookings}</td><td>{b.cancellations}</td></tr>))}</tbody>
              </table></div>
            </section>
          </div>
        );
      })()}
    </Page>
  );
}
export { SERIES };
