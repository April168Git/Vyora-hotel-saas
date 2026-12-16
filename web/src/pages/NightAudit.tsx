import { Printer } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, baht, fmtDate, toSatang } from '../api';
import { Buddy } from '../buddy';
import { CATEGORIES, Field, Form, KINDS, METHODS, Page, State, useApp, useCanWrite, useLoad } from '../ui';

const time = (t: string) => new Date(t).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });

export default function NightAudit() {
  const { toast } = useApp();
  const write = useCanWrite();
  const [date, setDate] = useState<string>();
  const [counted, setCounted] = useState<string>();
  const s = useLoad(() => api('GET', `/night-audit${date ? `?date=${date}` : ''}`), [date]);
  const history = useLoad(() => api<any[]>('GET', '/night-audit/history'), []);
  const noShow = async (id: string) => {
    if (!confirm('บันทึกว่าแขกไม่มาเข้าพัก (No-show)?')) return;
    try { await api('POST', `/reservations/${id}/no-show`, {}); toast('บันทึก No-show แล้ว'); await s.reload(); } catch (e) { toast((e as Error).message); }
  };

  return (
    <Page title="ปิดยอดประจำวัน" actions={<button className="btn" onClick={() => window.print()}><Printer size={18} />พิมพ์รายงาน</button>}>
      <State {...s} retry={s.reload}>{() => {
        const r = s.data;
        const blocked = r.blocking.arrivals.length + r.blocking.departures.length;
        const variance = counted === undefined || counted === '' ? null : toSatang(counted) - r.money.cash;
        return (
          <div key={r.date} className="fade-in stack">
            <section className={`card audit-head ${r.closed ? 'mint-card' : 'hero-dark'}`}>
              <div>
                <small>วันทำการ</small>
                <h2 className="big-s">{fmtDate(r.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</h2>
                <p>{r.closed ? `ปิดยอดแล้วโดย ${r.closed.closed_by} เมื่อ ${new Date(r.closed.closed_at).toLocaleString('th-TH')}`
                  : r.can_close ? 'ยังไม่ได้ปิดยอด' : 'ดูรายงานย้อนหลัง'}</p>
              </div>
              <Buddy size={72} tone={r.closed ? 'butter' : blocked ? 'lilac' : 'sky'} mood={r.closed ? 'happy' : blocked ? 'wow' : 'calm'} />
            </section>
            <div className="row wrap no-print">
              <label className="field"><span>ดูวันที่</span><input type="date" value={r.date} max={r.today} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
              {date && <button className="btn" onClick={() => setDate(undefined)}>กลับไปวันที่ต้องปิด</button>}
            </div>

            {!r.closed && (
              <section className="card">
                <h2>ต้องจัดการก่อนปิดวัน</h2>
                {blocked === 0 && <p>ไม่มีแขกค้าง Check-in หรือ Check-out</p>}
                {r.blocking.arrivals.map((v: any) => (
                  <div key={v.id} className="list-item">
                    <span><strong>{v.guest}</strong><small>ยังไม่ Check-in · กำหนดเข้า {fmtDate(v.check_in)} · {v.room ? `ห้อง ${v.room}` : 'ยังไม่ระบุห้อง'} · {v.code}</small></span>
                    <span className="row"><Link className="btn" to={`/reservations/${v.id}`}>เปิดการจอง</Link>
                      {write('reservation:write') && <button className="btn" onClick={() => noShow(v.id)}>No-show</button>}</span>
                  </div>
                ))}
                {r.blocking.departures.map((v: any) => (
                  <div key={v.id} className="list-item">
                    <span><strong>{v.guest}</strong><small>ยังไม่ Check-out · กำหนดออก {fmtDate(v.check_out)} · ห้อง {v.room} · {v.code}</small></span>
                    <Link className="btn" to={`/reservations/${v.id}`}>Check-out / ต่อวันพัก</Link>
                  </div>
                ))}
              </section>
            )}

            <div className="detail">
              <section className="card">
                <h2>สรุปรายได้ประจำวัน</h2>
                {r.revenue.by_category.length === 0 && <p className="muted">ไม่มีรายได้ในวันนี้</p>}
                {r.revenue.by_category.map((c: any) => <div className="line" key={c.category}><span>{CATEGORIES[c.category]} ({c.items} รายการ)</span><span>{baht(Number(c.amount))}</span></div>)}
                <div className="line total"><span>รวมรายได้ (รวม VAT ถ้ามี)</span><span>{baht(r.revenue.total)}</span></div>
                <div className="stat-row">
                  <div><small>ห้องที่ขายได้</small><strong>{r.rooms.sold}/{r.rooms.available}</strong></div>
                  <div><small>อัตราเข้าพัก</small><strong>{r.rooms.occupancy === null ? '—' : `${Math.round(r.rooms.occupancy * 100)}%`}</strong></div>
                  <div><small>ADR</small><strong>{r.rooms.adr ? baht(r.rooms.adr) : '—'}</strong></div>
                </div>
              </section>
              <section className="card">
                <h2>ตรวจยอดเงินสดและเงินโอน</h2>
                <div className="stat-row">
                  <div><small>เงินสดสุทธิ</small><strong>{baht(r.money.cash)}</strong></div>
                  <div><small>โอน / PromptPay</small><strong>{baht(r.money.transfer)}</strong></div>
                  {r.money.gateway !== 0 && <div><small>Payment Gateway</small><strong>{baht(r.money.gateway)}</strong></div>}
                </div>
                {r.money.by_method.map((m: any) => <div className="line" key={m.method}><span>{METHODS[m.method]} รับ {baht(m.received)}{m.refunded ? ` คืน ${baht(m.refunded)}` : ''}</span><span>{baht(m.net)}</span></div>)}
                <div className="line total"><span>รับเงินสุทธิ (มัดจำ {baht(r.money.deposits)})</span><span>{baht(r.money.total)}</span></div>
                {r.closed && <p>นับเงินสดได้ {baht(r.closed.cash_counted)} · ต่าง {baht(r.closed.cash_counted - r.closed.cash_expected)}{r.closed.note && ` · ${r.closed.note}`}</p>}
              </section>
            </div>

            <section className="card">
              <h2>รายการรับ-คืนเงิน</h2>
              {r.payments.length === 0 && <p className="muted">ไม่มีรายการ</p>}
              <div className="table-wrap"><table className="data">
                {r.payments.length > 0 && <thead><tr><th>เวลา</th><th>แขก</th><th>ประเภท</th><th>ช่องทาง</th><th>จำนวน</th><th>พนักงาน</th></tr></thead>}
                <tbody>{r.payments.map((p: any) => (
                  <tr key={p.id}><td>{time(p.received_at)}</td><td><Link to={`/reservations/${p.reservation_id}`}>{p.guest}</Link></td><td>{KINDS[p.kind]}</td>
                    <td>{METHODS[p.method]}{p.reference && ` · ${p.reference}`}</td><td>{p.kind === 'REFUND' ? '−' : ''}{baht(p.amount_satang)}</td><td>{p.staff}</td></tr>))}</tbody>
              </table></div>
            </section>

            <section className="card">
              <h2>รายการชำระเงินที่ยังไม่สมบูรณ์</h2>
              {[['checked_out', 'ออกไปแล้วแต่ยังค้างชำระ'], ['in_house', 'แขกในโรงแรมที่มียอดค้าง'], ['overpaid', 'รับเงินเกิน ต้องคืนเงิน']].map(([k, label]) => r.unpaid[k].length > 0 && (
                <div key={k}><h3>{label}</h3>
                  {r.unpaid[k].map((v: any) => <Link key={v.id} className="list-item" to={`/reservations/${v.id}`}><span><strong>{v.guest}</strong><small>{v.code}{v.room && ` · ห้อง ${v.room}`}</small></span><strong>{baht(Math.abs(v.balance))}</strong></Link>)}
                </div>
              ))}
              {!r.unpaid.checked_out.length && !r.unpaid.in_house.length && !r.unpaid.overpaid.length && <p>ยอดทุกการเข้าพักครบถ้วน</p>}
            </section>

            <div className="detail">
              <section className="card">
                <h2>รายการที่ถูกยกเลิกวันนี้</h2>
                {r.voids.length === 0 && <p className="muted">ไม่มี</p>}
                {r.voids.map((x: any, i: number) => <div className="line" key={i}><span>{x.description} · {x.code}</span><span>{baht(x.amount_satang)}</span></div>)}
                <h2>ค่าใช้จ่าย</h2>
                {r.expenses.length === 0 && <p className="muted">ไม่มี</p>}
                {r.expenses.map((x: any, i: number) => <div className="line" key={i}><span>{x.category}: {x.description}</span><span>{baht(x.amount_satang)}</span></div>)}
              </section>
              <section className="card">
                <h2>การทำรายการของพนักงาน</h2>
                {r.staff.length === 0 && <p className="muted">ไม่มีการทำรายการ</p>}
                {r.staff.map((u: any) => <Link key={u.id} className="list-item" to={`/activity?user=${u.id}&from=${r.date}&to=${r.date}`}><strong>{u.full_name}</strong><span className="count">{u.actions}</span></Link>)}
              </section>
            </div>

            {r.can_close && write('audit:close') && (
              <section className="card narrow no-print">
                <h2>ปิดยอดวันที่ {fmtDate(r.date, { dateStyle: 'medium' })}</h2>
                {blocked > 0 ? <p className="error">จัดการแขก {blocked} รายการด้านบนก่อน จึงจะปิดยอดได้</p> : (
                  <Form submit="ปิดยอดประจำวัน" onSubmit={async (v) => {
                    const res = await api('POST', '/night-audit/close', { date: r.date, cash_counted: toSatang(v.counted), note: v.note || null });
                    toast(res.cash_variance === 0 ? 'ปิดยอดแล้ว เงินสดตรง' : `ปิดยอดแล้ว เงินสดต่าง ${baht(res.cash_variance)}`);
                    setCounted(undefined); setDate(undefined); await Promise.all([s.reload(), history.reload()]);
                  }}>
                    <Field label={`เงินสดที่นับได้ในลิ้นชัก (ระบบคาดว่า ${baht(r.money.cash)})`}>
                      <input name="counted" type="number" step="0.01" min="0" required value={counted ?? r.money.cash / 100} onChange={(e) => setCounted(e.target.value)} /></Field>
                    {variance !== null && variance !== 0 && <p className="error">เงินสด{variance > 0 ? 'เกิน' : 'ขาด'} {baht(Math.abs(variance))}</p>}
                    <Field label="หมายเหตุ"><input name="note" maxLength={500} /></Field>
                    <p className="muted">หลังปิดยอด รายการเงินของวันนี้จะแก้ไขได้เฉพาะเจ้าของโรงแรม รายการใหม่จะลงในวันทำการถัดไป</p>
                  </Form>
                )}
              </section>
            )}
          </div>
        );
      }}</State>

      <section className="card no-print">
        <h2>ประวัติการปิดยอด</h2>
        <State {...history} retry={history.reload} empty="ยังไม่เคยปิดยอด">{() => (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>วันที่</th><th>รายได้</th><th>รับเงิน</th><th>เงินสดคาด / นับได้</th><th>ผู้ปิดยอด</th></tr></thead>
            <tbody>{history.data!.map((h) => (
              <tr key={h.date} className="clickable-row" onClick={() => setDate(h.date)}><td><button className="link" onClick={() => setDate(h.date)}>{fmtDate(h.date, { dateStyle: 'medium' })}</button></td>
                <td>{baht(Number(h.revenue))}</td><td>{baht(Number(h.received))}</td>
                <td>{baht(h.cash_expected)} / {baht(h.cash_counted)}{h.cash_counted !== h.cash_expected && <span className="badge pink">ต่าง {baht(h.cash_counted - h.cash_expected)}</span>}</td>
                <td>{h.closed_by}</td></tr>))}</tbody>
          </table></div>
        )}</State>
      </section>
    </Page>
  );
}
