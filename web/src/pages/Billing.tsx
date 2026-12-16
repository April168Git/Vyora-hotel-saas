import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { api, baht, fmtDate } from '../api';
import { Printer } from 'lucide-react';
import { Field, Form, Modal, Page, State, useApp, useLoad } from '../ui';

export const SUB_STATUS: Record<string, [string, string]> = {
  TRIAL: ['ทดลองใช้', 'butter'], ACTIVE: ['ใช้งานอยู่', 'mint'], PAST_DUE: ['ค้างชำระ', 'pink'], GRACE_PERIOD: ['ช่วงผ่อนผัน', 'pink'],
  SUSPENDED: ['ระงับ', 'dark'], CANCELLED: ['ยกเลิกแล้ว', 'grey'], EXPIRED: ['หมดอายุ', 'grey'],
};
const INVOICE: Record<string, string> = { OPEN: 'รอชำระ', PAID: 'ชำระแล้ว', VOID: 'ยกเลิก' };
const PAYMENT: Record<string, [string, string]> = { PENDING: ['รอตรวจสอบ', 'butter'], VERIFIED: ['อนุมัติแล้ว', 'mint'], REJECTED: ['ไม่ผ่าน', 'pink'] };
export const SubBadge = ({ status }: { status: string }) => <span className={`badge ${SUB_STATUS[status]?.[1] ?? 'grey'}`}>{SUB_STATUS[status]?.[0] ?? status}</span>;

const readFile = (file: File) => new Promise<string>((done, fail) => {
  const r = new FileReader();
  r.onload = () => done(String(r.result).split(',')[1]);
  r.onerror = () => fail(new Error('อ่านไฟล์ไม่ได้'));
  r.readAsDataURL(file);
});

function Qr({ payload }: { payload: string }) {
  const [src, setSrc] = useState('');
  useEffect(() => { QRCode.toDataURL(payload, { margin: 1, width: 240 }).then(setSrc).catch(() => setSrc('')); }, [payload]);
  return src ? <img className="qr" src={src} alt="QR PromptPay สำหรับชำระใบแจ้งหนี้นี้" /> : null;
}

export default function Billing() {
  const { toast, reload } = useApp();
  const [busy, setBusy] = useState('');
  const [doc, setDoc] = useState<any>();
  const s = useLoad(async () => {
    const [billing, plans] = await Promise.all([api('GET', '/billing'), api<any[]>('GET', '/plans')]);
    return { ...billing, plans };
  }, []);
  const refresh = async (message: string) => { toast(message); await Promise.all([s.reload(), reload()]); };
  const act = async (key: string, fn: () => Promise<unknown>, message: string) => {
    setBusy(key);
    try { await fn(); await refresh(message); } catch (e) { toast((e as Error).message); } finally { setBusy(''); }
  };

  return (
    <Page title="แพ็กเกจและการชำระเงิน">
      <State {...s} retry={s.reload}>{() => {
        const { subscription: sub, invoices, payments, notifications, account, buyer, qr, plans } = s.data;
        const open = invoices.find((i: any) => i.status === 'OPEN');
        const pending = payments.find((p: any) => p.status === 'PENDING');
        const ends = sub.current_period_end ?? sub.trial_ends_at;
        const next = plans.find((p: any) => p.id === sub.next_plan_id);
        const unread = notifications.filter((n: any) => !n.read_at).length;
        return (
          <>
            <div className="detail">
              <section className="card hero-dark">
                <div className="row between"><h2>แพ็กเกจปัจจุบัน</h2><SubBadge status={sub.status} /></div>
                <p className="big-s">{sub.plan_name}</p>
                <p>{['ACTIVE', 'TRIAL'].includes(sub.status) ? 'ใช้งานได้ถึง' : 'หมดอายุเมื่อ'} {ends ? fmtDate(ends, { dateStyle: 'long' }) : '—'}</p>
                {sub.grace_ends_at && ['PAST_DUE', 'GRACE_PERIOD'].includes(sub.status) && <p>ชำระภายใน {fmtDate(sub.grace_ends_at, { dateStyle: 'long' })} เพื่อไม่ให้ถูกระงับ</p>}
                {sub.discount_percent > 0 && <p>ส่วนลด {sub.discount_percent}% ทุกรอบบิล</p>}
                {next && <p>เปลี่ยนเป็น {next.name} เมื่อเริ่มรอบถัดไป</p>}
                {sub.suspended_by_admin && <p>บัญชีถูกระงับโดยผู้ดูแลแพลตฟอร์ม ติดต่อผู้ดูแลเพื่อเปิดใช้งาน</p>}
                {sub.cancel_at_period_end && <p>จะยกเลิกเมื่อครบรอบ ข้อมูลยังเก็บไว้</p>}
                {['TRIAL', 'ACTIVE'].includes(sub.status) && (
                  <button className="btn" disabled={busy === 'cancel'} onClick={() => {
                    if (!sub.cancel_at_period_end && !confirm('ยกเลิกการต่ออายุเมื่อครบรอบนี้?')) return;
                    act('cancel', () => api('POST', '/billing/cancel', { cancel: !sub.cancel_at_period_end }), sub.cancel_at_period_end ? 'ใช้งานต่อตามปกติ' : 'ตั้งยกเลิกเมื่อครบรอบแล้ว');
                  }}>{sub.cancel_at_period_end ? 'ใช้งานต่อ' : 'ยกเลิกเมื่อครบรอบ'}</button>
                )}
              </section>

              {open ? (
                <section className="card">
                  <div className="row between"><h2>ใบแจ้งหนี้ {open.number}</h2><span className="badge butter">รอชำระ</span></div>
                  <p>{open.description}</p>
                  <p className="big-s">{baht(open.total_satang)}</p>
                  <p className="muted">รอบ {fmtDate(open.period_start, { dateStyle: 'medium' })} – {fmtDate(open.period_end, { dateStyle: 'medium' })}</p>
                  {pending ? (
                    <div className="balance"><span>ส่งสลิปแล้ว รอผู้ดูแลตรวจสอบ</span></div>
                  ) : (
                    <>
                      {qr && <Qr payload={qr} />}
                      {account.bank_account_number && <dl>
                        <dt>ธนาคาร</dt><dd>{account.bank_name}</dd><dt>ชื่อบัญชี</dt><dd>{account.bank_account_name}</dd><dt>เลขบัญชี</dt><dd>{account.bank_account_number}</dd>
                      </dl>}
                      {!qr && !account.bank_account_number && <p className="error">ผู้ดูแลแพลตฟอร์มยังไม่ได้ตั้งบัญชีรับเงิน</p>}
                      <Form submit="ส่งสลิป" label="ส่งสลิปการโอน" onSubmit={async (v) => {
                        const file = (document.getElementById('slip') as HTMLInputElement).files?.[0];
                        if (!file) throw new Error('เลือกไฟล์สลิปก่อน');
                        if (file.size > 3 * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน 3 MB');
                        await api('POST', '/billing/payments', {
                          invoice_id: open.id, method: v.method, note: v.note || null, mime: file.type, slip_base64: await readFile(file),
                        });
                        await refresh('ส่งสลิปแล้ว รอตรวจสอบ');
                      }}>
                        <Field label="ช่องทาง"><select name="method">{qr && <option value="PROMPTPAY">PromptPay</option>}<option value="BANK_TRANSFER">โอนเข้าบัญชีธนาคาร</option></select></Field>
                        <Field label="สลิป (JPG, PNG หรือ PDF ไม่เกิน 3 MB)"><input id="slip" type="file" accept="image/jpeg,image/png,application/pdf" required /></Field>
                        <Field label="หมายเหตุ (ถ้ามี)"><input name="note" maxLength={300} /></Field>
                      </Form>
                    </>
                  )}
                </section>
              ) : (
                <section className="card">
                  <h2>{sub.status === 'TRIAL' ? 'เลือกแพ็กเกจเพื่อใช้งานต่อ' : 'ต่ออายุหรือเปลี่ยนแพ็กเกจ'}</h2>
                  <p className="muted">ระบบออกใบแจ้งหนี้ให้อัตโนมัติ 3 วันก่อนหมดอายุ หรือกดเลือกแพ็กเกจเพื่อชำระล่วงหน้า</p>
                  {plans.map((p: any) => (
                    <div key={p.id} className="list-item">
                      <span><strong>{p.name}</strong><small>{baht(p.price_satang)} / {p.billing_months} เดือน · {p.max_rooms ? `${p.max_rooms} ห้อง` : 'ไม่จำกัดห้อง'} · {p.max_staff ? `${p.max_staff} พนักงาน` : 'ไม่จำกัดพนักงาน'}</small></span>
                      <button className={`btn ${p.id === sub.plan_id ? 'primary' : ''}`} disabled={!!busy}
                        onClick={() => act(p.id, () => api('POST', '/billing/invoices', { plan_id: p.id }), 'ออกใบแจ้งหนี้แล้ว')}>
                        {p.id === sub.plan_id ? 'ต่ออายุ' : 'เลือก'}
                      </button>
                    </div>
                  ))}
                </section>
              )}
            </div>

            <div className="detail">
              <section className="card">
                <div className="row between"><h2>การแจ้งเตือน {unread > 0 && <span className="count">{unread}</span>}</h2>
                  {unread > 0 && <button className="btn" onClick={() => act('read', () => api('POST', '/billing/notifications/read', {}), 'อ่านทั้งหมดแล้ว')}>อ่านทั้งหมด</button>}</div>
                {notifications.length === 0 && <p className="muted">ยังไม่มีการแจ้งเตือน</p>}
                {notifications.map((n: any) => <div key={n.id} className="list-item"><span><strong className={n.read_at ? 'quiet' : ''}>{n.message}</strong><small>{fmtDate(n.created_at, { dateStyle: 'medium' })}</small></span></div>)}
              </section>
              <section className="card">
                <h2>ประวัติใบแจ้งหนี้</h2>
                {invoices.length === 0 && <p className="muted">ยังไม่มีใบแจ้งหนี้</p>}
                {invoices.map((i: any) => <div key={i.id} className="list-item"><span><strong>{i.number}</strong><small>{i.description}{i.paid_at && ` · ชำระ ${fmtDate(i.paid_at)}`}</small></span><span className="row"><strong>{baht(i.total_satang)}</strong><span className="badge grey">{INVOICE[i.status]}</span>
                  {i.status !== 'VOID' && <button className="icon-btn" aria-label={`พิมพ์ ${i.number}`} onClick={() => setDoc(i)}><Printer size={16} /></button>}</span></div>)}
                {doc && <InvoiceDoc invoice={doc} seller={account} buyer={buyer} onClose={() => setDoc(undefined)} />}
                <h2>ประวัติการชำระ</h2>
                {payments.length === 0 && <p className="muted">ยังไม่มีการชำระ</p>}
                {payments.map((p: any) => <div key={p.id} className="list-item"><span><strong>{p.number} · {baht(p.amount_satang)}</strong><small>{fmtDate(p.created_at, { dateStyle: 'medium' })}{p.reject_reason && ` · เหตุผล: ${p.reject_reason}`}</small></span><span className={`badge ${PAYMENT[p.status][1]}`}>{PAYMENT[p.status][0]}</span></div>)}
              </section>
            </div>
          </>
        );
      }}</State>
    </Page>
  );
}

/** Printable invoice (unpaid) or receipt (paid) for a subscription bill. Seller details come from the platform admin. */
function InvoiceDoc({ invoice: i, seller, buyer, onClose }: { invoice: any; seller: any; buyer: any; onClose: () => void }) {
  const paid = i.status === 'PAID';
  return (
    <Modal title={paid ? 'ใบเสร็จรับเงิน' : 'ใบแจ้งหนี้'} onClose={onClose}>
      <div className="invoice-doc">
        <h2>{paid ? 'ใบเสร็จรับเงิน' : 'ใบแจ้งหนี้'} เลขที่ {i.number}</h2>
        <p className="muted">ออกเมื่อ {fmtDate(i.period_start, { dateStyle: 'long' })}{paid && ` · ชำระเมื่อ ${fmtDate(i.paid_at, { dateStyle: 'long' })}`}</p>
        <div className="parties">
          <div><small>ผู้ให้บริการ</small><strong>{seller.seller_name ?? '—'}</strong><p>{seller.seller_address}</p>{seller.seller_tax_id && <p>เลขผู้เสียภาษี {seller.seller_tax_id}</p>}</div>
          <div><small>ลูกค้า</small><strong>{buyer.name}</strong><p>{buyer.address}</p>{buyer.tax_id && <p>เลขผู้เสียภาษี {buyer.tax_id}</p>}</div>
        </div>
        <div className="line"><span>{i.description}<br /><small>รอบ {fmtDate(i.period_start, { dateStyle: 'medium' })} – {fmtDate(i.period_end, { dateStyle: 'medium' })}</small></span><span>{baht(i.total_satang)}</span></div>
        <div className="line total"><span>รวมทั้งสิ้น</span><span>{baht(i.total_satang)}</span></div>
        {!seller.seller_name && <p className="error no-print">ผู้ให้บริการยังไม่ได้กรอกข้อมูลผู้ขาย เอกสารนี้ยังใช้อ้างอิงทางภาษีไม่ได้</p>}
        <button className="btn primary no-print" onClick={() => window.print()}><Printer size={18} />พิมพ์ / บันทึกเป็น PDF</button>
      </div>
    </Modal>
  );
}
