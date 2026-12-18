import { ArrowLeft, Printer } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { addDays, api, baht, fmtDate, localToday, randomKey, toSatang, withDayOverride } from '../api';
import { Badge, CATEGORIES, CHANNELS, Field, Form, KINDS, METHODS, Modal, options, State, Stepper, useApp, useCan, useCanWrite, useLoad } from '../ui';

type Action = 'pay' | 'charge' | 'extend' | 'room' | 'cancel' | 'checkout' | 'edit' | 'extra';
const EXTRA_STATUS: Record<string, [string, string]> = { REQUESTED: ['รอเข้าพัก', 'butter'], POSTED: ['ส่งแม่บ้านแล้ว', 'mint'], CANCELLED: ['ยกเลิก', 'outline'] };

export default function ReservationDetail() {
  const { id } = useParams();
  const { toast } = useApp();
  const can = useCan();
  const write = useCanWrite();
  const [action, setAction] = useState<Action>();
  const [payKey, setPayKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const s = useLoad(async () => {
    const [folio, settings, setup] = await Promise.all([api('GET', `/reservations/${id}/folio`), api('GET', '/settings'), api('GET', '/rates/setup')]);
    return { ...folio, hotel: settings, items: setup.extra_items.filter((i: any) => i.is_active) };
  }, [id]);

  const done = async (message: string) => { setAction(undefined); toast(message); await s.reload(); };
  const post = (path: string, body: unknown, headers?: Record<string, string>) => api('POST', `/reservations/${id}/${path}`, body, headers);
  const checkIn = async () => {
    setBusy(true); setError('');
    try { await post('check-in', {}); await done('Check-in แล้ว'); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <State {...s} retry={s.reload}>{() => {
      const { reservation: r, charges, payments, hotel } = s.data;
      const booked = ['PENDING', 'CONFIRMED'].includes(r.status);
      const inHouse = r.status === 'CHECKED_IN';
      const open = (a: Action) => { setError(''); if (a === 'pay') setPayKey(randomKey()); setAction(a); };
      const btn = (a: Action, label: string, cls = '') => <button className={`btn ${cls}`} onClick={() => open(a)}>{label}</button>;
      return (
        <>
          <header className="page-head no-print">
            <div className="row"><Link className="icon-btn" to="/reservations" aria-label="กลับไปหน้าการจอง"><ArrowLeft size={18} /></Link><h1>{r.guest_name}</h1><Badge status={r.status} /></div>
            <button className="btn" onClick={() => window.print()}><Printer size={18} />พิมพ์ใบเสร็จ</button>
          </header>
          <div className="row wrap no-print">
            {write('reservation:write') && booked && <>
              <button className="btn primary" disabled={busy} onClick={checkIn}>Check-in</button>
              {btn('edit', 'แก้ไขการจอง')}{btn('room', r.room_id ? 'เปลี่ยนห้อง' : 'เลือกห้อง')}{btn('cancel', 'ยกเลิกการจอง')}
              {r.check_in <= localToday() && <button className="btn" disabled={busy} onClick={async () => {
                if (!confirm('บันทึกว่าแขกไม่มาเข้าพัก (No-show)?')) return;
                setBusy(true); setError('');
                try { await post('no-show', {}); await done('บันทึก No-show แล้ว'); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
              }}>No-show</button>}
            </>}
            {write('reservation:write') && inHouse && <>{btn('checkout', 'Check-out', 'primary')}{btn('extend', 'ต่อวันพัก')}{btn('room', 'เปลี่ยนห้อง')}</>}
            {write('folio:write') && inHouse && btn('charge', 'เพิ่มค่าบริการ')}
            {write('reservation:write') && (booked || inHouse) && s.data.items.length > 0 && btn('extra', 'เพิ่มคำขอ')}
            {write('folio:write') && btn('pay', 'รับชำระ / คืนเงิน', 'sky')}
          </div>
          {error && <p className="error" role="alert">{error}</p>}

          <div className="detail">
            <section className="card no-print">
              <h2>ข้อมูลการเข้าพัก</h2>
              <dl>
                <dt>รหัสจอง</dt><dd>{r.code}</dd>
                <dt>เบอร์โทร</dt><dd>{r.guest_phone || '—'}</dd>
                <dt>ห้อง</dt><dd>{r.room_number ?? 'ยังไม่ระบุ'}</dd>
                <dt>เข้าพัก</dt><dd>{fmtDate(r.check_in, { dateStyle: 'medium' })}</dd>
                <dt>ออก</dt><dd>{fmtDate(r.check_out, { dateStyle: 'medium' })}</dd>
                <dt>ผู้เข้าพัก</dt><dd>ผู้ใหญ่ {r.adults} เด็ก {r.children}</dd>
                <dt>ช่องทาง</dt><dd>{CHANNELS[r.channel]}</dd>
                {r.notes && <><dt>หมายเหตุ</dt><dd>{r.notes}</dd></>}
                {r.cancel_reason && <><dt>เหตุผลยกเลิก</dt><dd>{r.cancel_reason}</dd></>}
              </dl>
            </section>
            <section className="card receipt">
              <div className="print-only">
                {hotel.logo_version && <img className="logo" src={`/api/hotels/${r.hotel_id}/logo?v=${hotel.logo_version}`} alt="" />}
                <h2>ใบเสร็จรับเงิน</h2>
                <p><strong>{hotel.name}</strong><br />{hotel.address}<br />{hotel.phone}{hotel.tax_id && <><br />เลขผู้เสียภาษี {hotel.tax_id}</>}</p>
                <p>{r.guest_name} · ห้อง {r.room_number ?? '—'} · {r.code}<br />{fmtDate(r.check_in, { dateStyle: 'medium' })} – {fmtDate(r.check_out, { dateStyle: 'medium' })}<br />พิมพ์เมื่อ {new Date().toLocaleString('th-TH')}</p>
              </div>
              <h2>ค่าใช้จ่าย</h2>
              {booked && <>
                {r.night_rates.map((rate: number, i: number) => <div className="line" key={i}><span>ค่าห้องคืน {fmtDate(addDays(r.check_in, i))} (ยังไม่ Check-in)</span><span>{baht(rate)}</span></div>)}
                {r.discount_satang > 0 && <div className="line"><span>ส่วนลด</span><span>−{baht(r.discount_satang)}</span></div>}
                {s.data.extras.filter((x: any) => x.status === 'REQUESTED' && x.unit_satang > 0).map((x: any) => (
                  <div className="line" key={x.id}><span>{x.name} ×{x.quantity}{x.charge_per === 'NIGHT' && ` × ${r.night_rates.length} คืน`}</span>
                    <span>{baht(x.quantity * x.unit_satang * (x.charge_per === 'NIGHT' ? r.night_rates.length : 1))}</span></div>))}
              </>}
              {charges.map((c: any) => <div className="line" key={c.id}><span>{c.category === 'ROOM' ? `ค่าห้องคืน ${fmtDate(c.service_date)}` : `${CATEGORIES[c.category]}: ${c.description}`}</span><span>{baht(c.amount_satang)}</span></div>)}
              {s.data.vat_satang > 0 && <div className="line muted"><span>VAT {r.vat_rate_bp / 100}% {r.vat_mode === 'INCLUDED' ? '(รวมในราคาแล้ว)' : ''}</span><span>{baht(s.data.vat_satang)}</span></div>}
              <div className="line total"><span>รวม</span><span>{baht(s.data.total_satang)}</span></div>
              {payments.map((p: any) => <div className="line" key={p.id}><span>{KINDS[p.kind]} ({METHODS[p.method]}) {fmtDate(p.received_at)}{p.reference && ` · ${p.reference}`}</span><span>{p.kind === 'REFUND' ? '+' : '−'}{baht(p.amount_satang)}</span></div>)}
              <div className="balance">
                <span>{s.data.balance_satang < 0 ? 'ต้องคืนเงิน' : 'ยอดค้างชำระ'}</span><strong>{baht(Math.abs(s.data.balance_satang))}</strong>
              </div>
            </section>
          </div>

          {s.data.extras.length > 0 && <section className="card no-print">
            <h2>คำขอเพิ่มเติม</h2>
            {s.data.extras.map((x: any) => (
              <div key={x.id} className="list-item">
                <span><strong>{x.name} ×{x.quantity}</strong><small>{x.unit_satang ? `${baht(x.unit_satang)} ${x.charge_per === 'NIGHT' ? 'ต่อคืน' : 'ต่อครั้ง'}` : 'ฟรี'}{x.note && ` · ${x.note}`}</small></span>
                <span className="row"><span className={`badge ${EXTRA_STATUS[x.status][1]}`}>{EXTRA_STATUS[x.status][0]}</span>
                  {x.status !== 'CANCELLED' && write('reservation:write') && (booked || inHouse) && <button className="btn" disabled={busy} onClick={async () => {
                    if (!confirm(`ยกเลิก ${x.name}?`)) return;
                    setBusy(true); setError('');
                    try {
                      await withDayOverride(can('audit:override'), (h) => api('POST', `/reservations/${id}/extras/${x.id}/cancel`, {}, h));
                      await done('ยกเลิกคำขอแล้ว');
                    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
                  }}>ยกเลิก</button>}</span>
              </div>
            ))}
          </section>}

          {action === 'extra' && <Modal title="เพิ่มคำขอ" onClose={() => setAction(undefined)}>
            <Form submit="เพิ่มคำขอ" onSubmit={async (v) => {
              await post('extras', { item_id: v.item_id, quantity: Number(v.quantity), note: v.note || null });
              await done(inHouse ? 'เพิ่มคำขอและส่งให้แม่บ้านแล้ว' : 'เพิ่มคำขอแล้ว จะส่งให้แม่บ้านตอน Check-in');
            }}>
              <Field label="รายการ"><select name="item_id">{s.data.items.map((i: any) => <option key={i.id} value={i.id}>{i.name} · {i.price_satang ? `${baht(i.price_satang)} ${i.charge_per === 'NIGHT' ? 'ต่อคืน' : 'ต่อครั้ง'}` : 'ฟรี'}</option>)}</select></Field>
              <Field label="จำนวน"><input name="quantity" type="number" min="1" max="50" defaultValue="1" required /></Field>
              <Field label="หมายเหตุถึงแม่บ้าน"><input name="note" maxLength={200} /></Field>
            </Form>
          </Modal>}
          {action === 'pay' && <Modal title="รับชำระ / คืนเงิน" onClose={() => setAction(undefined)}>
            <Form submit="บันทึกรายการเงิน" onSubmit={async (v) => {
              await post('payments', { kind: v.kind, method: v.method, amount_satang: toSatang(v.amount), reference: v.reference || null }, { 'idempotency-key': payKey });
              await done('บันทึกรายการเงินแล้ว');
            }}>
              <Field label="ประเภท"><select name="kind" defaultValue={booked ? 'DEPOSIT' : 'PAYMENT'}><option value="PAYMENT">รับชำระ</option><option value="DEPOSIT">เงินมัดจำ</option>{can('folio:refund') && <option value="REFUND">คืนเงิน</option>}</select></Field>
              <Field label="ช่องทาง"><select name="method">{options(METHODS)}</select></Field>
              <Field label="จำนวนเงิน (บาท)"><input name="amount" type="number" min="0.01" step="0.01" required defaultValue={s.data.balance_satang > 0 ? s.data.balance_satang / 100 : ''} /></Field>
              <Field label="เลขอ้างอิง (ถ้ามี)"><input name="reference" maxLength={200} /></Field>
            </Form>
          </Modal>}
          {action === 'charge' && <Modal title="เพิ่มค่าบริการ" onClose={() => setAction(undefined)}>
            <Form submit="เพิ่มค่าบริการ" onSubmit={async (v) => { await post('charges', { category: v.category, description: v.description, amount_satang: toSatang(v.amount) }); await done('เพิ่มค่าบริการแล้ว'); }}>
              <Field label="หมวด"><select name="category">{Object.entries(CATEGORIES).filter(([k]) => !['ROOM', 'EXTRA'].includes(k)).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
              <Field label="รายการ"><input name="description" required maxLength={200} /></Field>
              <Field label="จำนวนเงิน (บาท)"><input name="amount" type="number" min="0.01" step="0.01" required /></Field>
            </Form>
          </Modal>}
          {action === 'extend' && <Modal title="ต่อวันพัก" onClose={() => setAction(undefined)}>
            <Form submit="ต่อวันพัก" onSubmit={async (v) => { await post('extend', { check_out: v.check_out }); await done('ต่อวันพักแล้ว'); }}>
              <Field label="วันออกใหม่"><input name="check_out" type="date" min={addDays(r.check_out, 1)} defaultValue={addDays(r.check_out, 1)} required /></Field>
            </Form>
          </Modal>}
          {action === 'room' && <RoomPicker reservation={r} onClose={() => setAction(undefined)} onDone={() => done('บันทึกห้องแล้ว')} />}
          {action === 'edit' && <Modal title="แก้ไขการจอง" onClose={() => setAction(undefined)}>
            <Form submit="บันทึกการแก้ไข" onSubmit={async (v) => {
              await api('PATCH', `/reservations/${id}`, { check_in: v.check_in, check_out: v.check_out, adults: Number(v.adults), children: Number(v.children),
                // Price fields go only to those allowed to change them, and only when changed.
                ...(v.rate && toSatang(v.rate) !== r.nightly_rate_satang && { nightly_rate_satang: toSatang(v.rate) }),
                ...(v.discount && toSatang(v.discount) !== r.discount_satang && { discount_satang: toSatang(v.discount) }),
                notes: v.notes || null });
              await done('แก้ไขการจองแล้ว');
            }}>
              <div className="grid2">
                <Field label="วันเข้าพัก"><input name="check_in" type="date" defaultValue={r.check_in} required /></Field>
                <Field label="วันออก"><input name="check_out" type="date" defaultValue={r.check_out} required /></Field>
                <Field label="ผู้ใหญ่"><Stepper label="ผู้ใหญ่" name="adults" defaultValue={r.adults} min={1} max={20} /></Field>
                <Field label="เด็ก"><Stepper label="เด็ก" name="children" defaultValue={r.children} min={0} max={10} /></Field>
                {can('rates:manage') && <>
                  <Field label="ราคาต่อคืน (บาท)"><input name="rate" type="number" min="0" step="0.01" defaultValue={r.nightly_rate_satang / 100} required /></Field>
                  <Field label="ส่วนลดรวม (บาท)"><input name="discount" type="number" min="0" step="0.01" defaultValue={r.discount_satang / 100} required /></Field>
                </>}
              </div>
              <Field label="หมายเหตุ"><textarea name="notes" defaultValue={r.notes ?? ''} /></Field>
            </Form>
          </Modal>}
          {action === 'cancel' && <Modal title="ยกเลิกการจอง" onClose={() => setAction(undefined)}>
            <Form submit="ยืนยันยกเลิกการจอง" onSubmit={async (v) => { await post('cancel', { reason: v.reason }); await done('ยกเลิกการจองแล้ว'); }}>
              <Field label="เหตุผล"><input name="reason" required maxLength={500} /></Field>
            </Form>
          </Modal>}
          {action === 'checkout' && <Modal title="ยืนยัน Check-out" onClose={() => setAction(undefined)}>
            <Form submit="Check-out" onSubmit={async (v) => { await post('check-out', { allow_balance: v.allow === 'on' }); await done('Check-out แล้ว ห้องถูกส่งให้แม่บ้าน'); }}>
              <p>ยอดค้างตอนนี้ {baht(s.data.balance_satang)} หากออกก่อนกำหนด ระบบจะคิดเฉพาะคืนที่พักจริง</p>
              {can('checkout:unpaid') && <label className="check"><input type="checkbox" name="allow" />อนุญาตให้ออกโดยมียอดค้างชำระ</label>}
            </Form>
          </Modal>}
        </>
      );
    }}</State>
  );
}

function RoomPicker({ reservation: r, onClose, onDone }: { reservation: any; onClose: () => void; onDone: () => Promise<void> }) {
  const s = useLoad(() => api<any[]>('GET', `/availability?from=${r.check_in}&to=${r.check_out}`), []);
  return (
    <Modal title="เลือกห้อง" onClose={onClose}>
      <State {...s} retry={s.reload} empty="ไม่มีห้องอื่นว่างในช่วงวันนี้">{() => (
        <Form submit="ใช้ห้องนี้" onSubmit={async (v) => { await api('POST', `/reservations/${r.id}/change-room`, { room_id: v.room_id }); await onDone(); }}>
          <Field label="ห้องว่าง (ราคาเดิมไม่เปลี่ยน)">
            <select name="room_id">{s.data!.filter((x) => x.id !== r.room_id).map((x) => <option key={x.id} value={x.id}>{x.number} · {x.room_type}</option>)}</select>
          </Field>
        </Form>
      )}</State>
    </Modal>
  );
}
