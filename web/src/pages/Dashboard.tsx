import { Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, baht, fmtDate } from '../api';
import { Buddy } from '../buddy';
import { Badge, State, STATUS, Tabs, useApp, useCanWrite, useLoad } from '../ui';

/** Smooth area chart with a pill tooltip, after the mood chart in the reference. */
function Chart({ points, format }: { points: { date: string; value: number }[]; format: (n: number) => string }) {
  const [active, setActive] = useState(points.length - 1);
  const max = Math.max(1, ...points.map((p) => p.value));
  const x = (i: number) => 30 + (i * 540) / Math.max(1, points.length - 1);
  const y = (v: number) => 170 - (v / max) * 120;
  const line = points.map((p, i) => (i ? `C ${x(i - 0.5)} ${y(points[i - 1].value)} ${x(i - 0.5)} ${y(p.value)} ${x(i)} ${y(p.value)}` : `M ${x(0)} ${y(p.value)}`)).join(' ');
  const a = points[active];
  return (
    <div className="chart">
      <svg viewBox="0 0 600 180" aria-hidden="true">
        <defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#98E2F5" stopOpacity=".65" /><stop offset="1" stopColor="#98E2F5" stopOpacity="0" /></linearGradient></defs>
        <path d={`${line} L ${x(points.length - 1)} 178 L ${x(0)} 178 Z`} fill="url(#fill)" />
        <path d={line} fill="none" stroke="#35BFDD" strokeWidth="3" strokeLinecap="round" />
        <line x1={x(active)} x2={x(active)} y1={y(a.value)} y2="178" stroke="#1C1C1C" strokeDasharray="3 4" />
        <circle cx={x(active)} cy={y(a.value)} r="6" fill="#fff" stroke="#1C1C1C" strokeWidth="3" />
      </svg>
      <span className="tip" style={{ left: `${(x(active) / 600) * 100}%`, top: `${(y(a.value) / 180) * 100}%` }}>{format(a.value)}</span>
      <div className="days">
        {points.map((p, i) => (
          <button key={p.date} className={i === active ? 'on' : ''} style={{ left: `${(x(i) / 600) * 100}%` }} onClick={() => setActive(i)}
            aria-label={`${fmtDate(p.date)} ${format(p.value)}`}>{fmtDate(p.date, { weekday: 'short' })}</button>
        ))}
      </div>
    </div>
  );
}

export default function Dashboard() {
  const { me, hotel } = useApp();
  const can = useCanWrite();
  const navigate = useNavigate();
  const [metric, setMetric] = useState<'room_nights' | 'earned' | 'received'>('room_nights');
  const s = useLoad(() => api('GET', '/dashboard'), [hotel?.id]);

  return (
    <>
      <header className="page-head">
        <h1>สวัสดี {me.fullName.split(' ')[0]} <span aria-hidden="true">👋</span></h1>
        {can('reservation:write') && <Link className="btn primary" to="/reservations?new=1"><Plus size={18} />จองใหม่</Link>}
      </header>
      <form className="search" role="search" onSubmit={(e) => { e.preventDefault(); navigate(`/reservations?q=${encodeURIComponent(new FormData(e.currentTarget).get('q') as string)}`); }}>
        <Search size={18} /><input name="q" placeholder="ค้นหาการจองจากชื่อ เบอร์โทร หรือเลขห้อง" aria-label="ค้นหาการจอง" />
      </form>
      <State {...s} retry={s.reload}>{() => {
        const d = s.data;
        const metrics: [typeof metric, string][] = [['room_nights', 'ห้องที่ขายได้'], ...(d.revenue ? [['earned', 'รายได้'], ['received', 'เงินที่รับ']] as [typeof metric, string][] : [])];
        return (
          <div className="dash">
            <section className="card hero-dark">
              <div className="row between"><h2>อัตราเข้าพัก</h2>
                <Buddy size={72} tone={d.occupancy_rate >= 70 ? 'mint' : d.occupancy_rate >= 30 ? 'sky' : 'lilac'}
                  mood={d.occupancy_rate >= 70 ? 'happy' : d.occupancy_rate >= 30 ? 'calm' : 'sleepy'}
                  label={d.occupancy_rate >= 70 ? 'คึกคัก' : d.occupancy_rate >= 30 ? 'กำลังดี' : 'เงียบ ๆ'} /></div>
              <p className="big">{d.occupancy_rate}%</p>
              <p>{d.rooms.occupied} จาก {d.rooms.total - d.rooms.out_of_service} ห้อง</p>
              <p className="muted">{fmtDate(d.date, { dateStyle: 'full' })}</p>
            </section>
            <section className="card sky-card">
              <h2>วันนี้</h2>
              <Link className="stat" to="/reservations"><span>Check-in</span><strong>{d.arrivals_today}</strong></Link>
              <Link className="stat" to="/reservations"><span>Check-out</span><strong>{d.departures_today}</strong></Link>
              {d.revenue && <>
                <div className="stat"><span>รายได้วันนี้</span><strong>{baht(d.revenue.earned_today)}</strong></div>
                <div className="stat"><span>รายได้เดือนนี้</span><strong>{baht(d.revenue.earned_month)}</strong></div>
                <div className="stat"><span>เงินรับวันนี้</span><strong>{baht(d.revenue.received_today)}</strong></div>
              </>}
            </section>
            <section className="room-chips" aria-label="สถานะห้อง">
              {(['available', 'occupied', 'reserved', 'cleaning', 'maintenance', 'out_of_service'] as const).map((k) => (
                <Link key={k} to="/rooms" className={`chip ${STATUS[k.toUpperCase()][1]}`}><strong>{d.rooms[k]}</strong>{STATUS[k.toUpperCase()][0]}</Link>
              ))}
            </section>
            <section className="card span">
              <div className="row between wrap"><h2>7 วันล่าสุด</h2><Tabs value={metric} options={metrics} onChange={setMetric} /></div>
              <Chart points={d.series.map((p: any) => ({ date: p.date, value: p[metric] ?? 0 }))} format={metric === 'room_nights' ? (n) => `${n} ห้อง` : baht} />
            </section>
            <section className="card">
              <div className="row between"><h2>จองล่าสุด</h2><Link to="/reservations">ดูทั้งหมด</Link></div>
              {d.recent_reservations.length === 0 && <p className="muted">ยังไม่มีการจอง</p>}
              {d.recent_reservations.map((r: any) => (
                <Link key={r.id} to={`/reservations/${r.id}`} className="list-item">
                  <span><strong>{r.guest_name}</strong><small>{fmtDate(r.check_in)} – {fmtDate(r.check_out)}</small></span><Badge status={r.status} />
                </Link>
              ))}
            </section>
            <section className="card">
              <h2>งานที่ต้องทำ</h2>
              <Link to="/housekeeping" className="list-item sky"><strong>ทำความสะอาด</strong><span className="count">{d.open_tasks.cleaning}</span></Link>
              <Link to="/housekeeping" className="list-item pink"><strong>ซ่อมบำรุง</strong><span className="count">{d.open_tasks.maintenance}</span></Link>
            </section>
          </div>
        );
      }}</State>
    </>
  );
}
