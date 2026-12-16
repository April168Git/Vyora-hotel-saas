import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, baht, fmtDate } from '../api';
import { Field, Form, Modal, Page, State, Tabs, useApp, useLoad } from '../ui';
import { Plans } from './Admin';
import { SubBadge } from './Billing';

type Tab = 'overview' | 'hotels' | 'payments' | 'plans' | 'account';

export default function Platform() {
  const [tab, setTab] = useState<Tab>('overview');
  return (
    <Page title="หลังบ้านแพลตฟอร์ม" actions={<Tabs value={tab} onChange={setTab}
      options={[['overview', 'ภาพรวม'], ['hotels', 'โรงแรม'], ['payments', 'ตรวจสลิป'], ['plans', 'แพ็กเกจ'], ['account', 'บัญชีรับเงิน']]} />}>
      {tab === 'overview' && <Overview />}
      {tab === 'hotels' && <Hotels />}
      {tab === 'payments' && <Payments />}
      {tab === 'plans' && <Plans embedded />}
      {tab === 'account' && <Account />}
    </Page>
  );
}

function Overview() {
  const { toast } = useApp();
  const [running, setRunning] = useState(false);
  const s = useLoad(() => api('GET', '/admin/overview'), []);
  const run = async () => {
    setRunning(true);
    try { const r = await api('POST', '/admin/jobs/billing'); toast(`ตรวจ ${r.checked} โรงแรม${r.failed ? ` ผิดพลาด ${r.failed}` : ''}`); await s.reload(); }
    catch (e) { toast((e as Error).message); } finally { setRunning(false); }
  };
  return (
    <State {...s} retry={s.reload}>{() => {
      const d = s.data;
      const tile = (label: string, value: string | number, tone = '') => <div className={`card ${tone}`}><small>{label}</small><p className="big-s">{value}</p></div>;
      return (
        <>
          <div className="cards">
            {tile('MRR (รายได้ประจำต่อเดือน)', baht(d.mrr), 'hero-dark')}
            {tile('ARR (ต่อปี)', baht(d.arr), 'sky-card')}
            {tile('รายได้ที่อนุมัติแล้วทั้งหมด', baht(d.revenue), 'mint-card')}
            {tile('สลิปรอตรวจ', d.pending, d.pending ? 'pink-card' : '')}
          </div>
          <div className="cards">
            {tile('โรงแรมทั้งหมด', d.hotels)}{tile('ใช้งานอยู่', d.active)}{tile('ทดลองใช้', d.trial)}{tile('ค้างชำระ', d.past_due)}
            {tile('ระงับ', d.suspended)}{tile('สมัครใหม่ 30 วัน', d.new_30d)}{tile('Churn 30 วัน', `${d.churn_rate}%`)}
          </div>
          <p className="muted">MRR คิดจากราคาแพ็กเกจหลังส่วนลด หารด้วยจำนวนเดือนต่อรอบ ของโรงแรมที่ใช้งานอยู่หรือค้างชำระ · Churn = โรงแรมที่จ่ายเงินแล้วหลุดเป็นระงับ/ยกเลิก/หมดอายุ ใน 30 วัน ÷ (ที่จ่ายอยู่ + ที่หลุด)</p>
          <div className="row"><button className="btn" disabled={running} onClick={run}>{running ? 'กำลังตรวจ' : 'ตรวจรอบบิลตอนนี้'}</button>
            <span className="muted">ระบบตรวจเองทุก 10 นาที</span></div>
        </>
      );
    }}</State>
  );
}

function Hotels() {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<any>();
  const s = useLoad(() => api<any[]>('GET', `/admin/hotels?q=${encodeURIComponent(q)}`), [q]);
  return (
    <>
      <div className="search"><Search size={18} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ชื่อโรงแรมหรืออีเมลเจ้าของ" aria-label="ค้นหาโรงแรม" /></div>
      <State {...s} retry={s.reload} empty="ไม่พบโรงแรม">{() => (
        <div className="stack">{s.data!.map((h) => (
          <button key={h.id} className="card list-item clickable" onClick={() => setOpen(h)}>
            <span><strong>{h.name}</strong><small>{h.email}</small></span>
            <span><strong>{h.plan_name}</strong><small>ถึง {h.ends_at ? fmtDate(h.ends_at, { dateStyle: 'medium' }) : '—'}</small></span>
            <SubBadge status={h.status} />
          </button>
        ))}</div>
      )}</State>
      {open && <HotelDetail id={open.id} ownerEmail={open.email} onClose={() => { setOpen(undefined); void s.reload(); }} />}
    </>
  );
}

function HotelDetail({ id, ownerEmail, onClose }: { id: string; ownerEmail: string; onClose: () => void }) {
  const { toast } = useApp();
  const [resetLink, setResetLink] = useState('');
  const [action, setAction] = useState('renew');
  const s = useLoad(async () => {
    const [hotel, plans] = await Promise.all([api('GET', `/admin/hotels/${id}`), api<any[]>('GET', '/admin/plans')]);
    return { hotel, plans };
  }, [id]);
  const ACTIONS: Record<string, string> = {
    renew: 'ต่ออายุให้', extend_trial: 'เพิ่มวันทดลอง', change_plan: 'เปลี่ยนแพ็กเกจ', discount: 'กำหนดส่วนลด', suspend: 'ระงับ', activate: 'เปิดใช้งาน',
  };
  return (
    <Modal title="รายละเอียดโรงแรม" onClose={onClose}>
      <State {...s} retry={s.reload}>{() => {
        const { hotel: h, plans } = s.data!;
        const plan = plans.find((p) => p.id === h.plan_id);
        return (
          <>
            <div className="row between"><h2>{h.name}</h2><SubBadge status={h.status} /></div>
            <dl>
              <dt>แพ็กเกจ</dt><dd>{plan?.name}{h.discount_percent > 0 && ` (ส่วนลด ${h.discount_percent}%)`}</dd>
              <dt>ใช้ได้ถึง</dt><dd>{fmtDate(h.current_period_end ?? h.trial_ends_at, { dateStyle: 'medium' })}</dd>
              <dt>ห้อง / พนักงาน</dt><dd>{h.rooms} / {h.staff}</dd>
              <dt>สมัครเมื่อ</dt><dd>{fmtDate(h.created_at, { dateStyle: 'medium' })}</dd>
              {h.suspended_by_admin && <><dt>หมายเหตุ</dt><dd>ระงับโดยผู้ดูแล</dd></>}
            </dl>
            <Field label="ทำรายการ"><select value={action} onChange={(e) => setAction(e.target.value)}>
              {Object.entries(ACTIONS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
            <Form key={action} submit={ACTIONS[action]} onSubmit={async (v) => {
              const body: Record<string, unknown> = { action };
              if (action === 'renew') body.months = Number(v.months);
              if (action === 'extend_trial') body.days = Number(v.days);
              if (action === 'change_plan') body.plan_id = v.plan_id;
              if (action === 'discount') body.percent = Number(v.percent);
              if (action === 'suspend') body.reason = v.reason;
              await api('POST', `/admin/hotels/${id}/actions`, body);
              toast('บันทึกแล้ว'); await s.reload();
            }}>
              {action === 'renew' && <Field label="จำนวนเดือน (ไม่ออกใบแจ้งหนี้ ใช้กรณีรับเงินนอกระบบ)"><input name="months" type="number" min="1" max="36" defaultValue="1" required /></Field>}
              {action === 'extend_trial' && <Field label="เพิ่มกี่วัน"><input name="days" type="number" min="1" max="365" defaultValue="7" required /></Field>}
              {action === 'change_plan' && <Field label="แพ็กเกจใหม่ (มีผลทันที)"><select name="plan_id" defaultValue={h.plan_id}>{plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>}
              {action === 'discount' && <Field label="ส่วนลดทุกรอบบิล (%)"><input name="percent" type="number" min="0" max="100" defaultValue={h.discount_percent} required /></Field>}
              {action === 'suspend' && <Field label="เหตุผล (โรงแรมจะดูข้อมูลได้อย่างเดียว)"><input name="reason" required maxLength={300} /></Field>}
              {action === 'activate' && <p className="muted">เปิดคืนเฉพาะเวลาที่ยังเหลืออยู่ ถ้าหมดอายุแล้วให้ใช้ “ต่ออายุให้”</p>}
            </Form>
            <h3>บัญชีเจ้าของ {ownerEmail}</h3>
            {resetLink ? <div className="price-box"><small>ส่งลิงก์นี้ให้เจ้าของโรงแรม ใช้ได้ 24 ชั่วโมง ครั้งเดียว</small><code className="break">{resetLink}</code>
              <button className="btn" onClick={() => navigator.clipboard?.writeText(resetLink).then(() => toast('คัดลอกแล้ว'))}>คัดลอกลิงก์</button></div>
              : <button className="btn" onClick={async () => {
                try { setResetLink((await api('POST', '/admin/users/reset-link', { email: ownerEmail })).link); } catch (e) { toast((e as Error).message); }
              }}>สร้างลิงก์ตั้งรหัสผ่านใหม่</button>}
            <h3>ใบแจ้งหนี้</h3>
            {h.invoices.length === 0 && <p className="muted">ยังไม่มี</p>}
            {h.invoices.map((i: any) => <div className="line" key={i.id}><span>{i.number} · {i.status}</span><span>{baht(i.total_satang)}</span></div>)}
            <h3>ประวัติสถานะ</h3>
            {h.events.map((e: any) => <div className="line" key={e.id}><span>{fmtDate(e.created_at, { dateStyle: 'short' })} {e.from_status ?? '—'} → {e.to_status} · {e.reason}{e.actor && ` (${e.actor})`}</span></div>)}
          </>
        );
      }}</State>
    </Modal>
  );
}

function Slip({ id }: { id: string }) {
  const [url, setUrl] = useState<{ src: string; pdf: boolean }>();
  const [error, setError] = useState('');
  useEffect(() => {
    let src = '';
    api('GET', `/admin/payments/${id}/slip`).then((r) => {
      const bytes = Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0));
      src = URL.createObjectURL(new Blob([bytes], { type: r.mime }));
      setUrl({ src, pdf: r.mime === 'application/pdf' });
    }).catch((e) => setError(e.message));
    return () => { if (src) URL.revokeObjectURL(src); };
  }, [id]);
  if (error) return <p className="error">{error}</p>;
  if (!url) return <span className="spinner" />;
  return url.pdf ? <a className="btn" href={url.src} target="_blank" rel="noreferrer">เปิดสลิป PDF</a> : <img className="slip" src={url.src} alt="สลิปการโอน" />;
}

function Payments() {
  const { toast } = useApp();
  const [status, setStatus] = useState<'PENDING' | 'VERIFIED' | 'REJECTED'>('PENDING');
  const [review, setReview] = useState<any>();
  const s = useLoad(() => api<any[]>('GET', `/admin/payments?status=${status}`), [status]);
  const decide = async (body: object, message: string) => { await api('POST', `/admin/payments/${review.id}/review`, body); setReview(undefined); toast(message); await s.reload(); };
  return (
    <>
      <Tabs value={status} onChange={setStatus} options={[['PENDING', 'รอตรวจ'], ['VERIFIED', 'อนุมัติแล้ว'], ['REJECTED', 'ไม่ผ่าน']]} />
      <State {...s} retry={s.reload} empty={status === 'PENDING' ? 'ไม่มีสลิปรอตรวจ' : 'ยังไม่มีรายการ'}>{() => (
        <div className="stack">{s.data!.map((p) => (
          <button key={p.id} className="card list-item clickable" onClick={() => setReview(p)}>
            <span><strong>{p.hotel_name}</strong><small>{p.number} · {p.method === 'PROMPTPAY' ? 'PromptPay' : 'โอนธนาคาร'} · {fmtDate(p.created_at, { dateStyle: 'medium' })}</small></span>
            <span><strong>{baht(p.amount_satang)}</strong>{p.verified_by_name && <small>โดย {p.verified_by_name} {fmtDate(p.verified_at)}</small>}</span>
            {p.slip_seen_elsewhere && <span className="badge pink">สลิปซ้ำกับโรงแรมอื่น</span>}
          </button>
        ))}</div>
      )}</State>
      {review && <Modal title={`สลิป ${review.hotel_name}`} onClose={() => setReview(undefined)}>
        <p>{review.number} · ยอดที่ต้องได้รับ <strong>{baht(review.amount_satang)}</strong></p>
        {review.note && <p>หมายเหตุจากโรงแรม: {review.note}</p>}
        {review.slip_seen_elsewhere && <p className="error">สลิปนี้เคยถูกส่งโดยโรงแรมอื่น ตรวจสอบก่อนอนุมัติ</p>}
        {review.reject_reason && <p>เหตุผลที่ไม่ผ่าน: {review.reject_reason}</p>}
        <Slip id={review.id} />
        {review.status === 'PENDING' && <>
          <Form submit="อนุมัติและเปิดใช้งาน" onSubmit={() => decide({ decision: 'approve' }, 'อนุมัติแล้ว')}>
            <p className="muted">ตรวจยอดและบัญชีปลายทางให้ตรงก่อนอนุมัติ</p>
          </Form>
          <Form submit="ไม่อนุมัติ" onSubmit={(v) => decide({ decision: 'reject', reason: v.reason }, 'บันทึกว่าไม่ผ่านแล้ว')}>
            <Field label="เหตุผล (แจ้งให้โรงแรมเห็น)"><input name="reason" required maxLength={300} /></Field>
          </Form>
        </>}
      </Modal>}
    </>
  );
}

function Account() {
  const { toast } = useApp();
  const s = useLoad(() => api('GET', '/admin/account'), []);
  return (
    <State {...s} retry={s.reload}>{() => (
      <div className="card narrow">
        <p className="muted">โรงแรมจะเห็นบัญชีนี้ในหน้าชำระเงิน และระบบสร้าง QR PromptPay ตามยอดใบแจ้งหนี้ให้อัตโนมัติ</p>
        <Form submit="บันทึกบัญชีรับเงิน" onSubmit={async (v) => {
          await api('PATCH', '/admin/account', {
            bank_name: v.bank_name || null, bank_account_name: v.bank_account_name || null,
            bank_account_number: v.bank_account_number || null, promptpay_id: v.promptpay_id.replace(/\D/g, '') || null,
            seller_name: v.seller_name || null, seller_address: v.seller_address || null, seller_tax_id: v.seller_tax_id || null, support_email: v.support_email || null,
          });
          toast('บันทึกบัญชีรับเงินแล้ว'); await s.reload();
        }}>
          <Field label="PromptPay (เบอร์มือถือ 10 หลัก หรือเลขผู้เสียภาษี 13 หลัก)"><input name="promptpay_id" inputMode="numeric" defaultValue={s.data.promptpay_id ?? ''} /></Field>
          <Field label="ธนาคาร"><input name="bank_name" maxLength={100} defaultValue={s.data.bank_name ?? ''} /></Field>
          <Field label="ชื่อบัญชี"><input name="bank_account_name" maxLength={100} defaultValue={s.data.bank_account_name ?? ''} /></Field>
          <Field label="เลขบัญชี"><input name="bank_account_number" maxLength={100} defaultValue={s.data.bank_account_number ?? ''} /></Field>
          <h2>ข้อมูลผู้ขาย (พิมพ์บนใบแจ้งหนี้ และหน้านโยบาย)</h2>
          <Field label="ชื่อบริษัทหรือชื่อผู้ให้บริการ"><input name="seller_name" maxLength={200} defaultValue={s.data.seller_name ?? ''} /></Field>
          <Field label="ที่อยู่"><textarea name="seller_address" maxLength={500} defaultValue={s.data.seller_address ?? ''} /></Field>
          <div className="grid2">
            <Field label="เลขผู้เสียภาษี"><input name="seller_tax_id" maxLength={30} defaultValue={s.data.seller_tax_id ?? ''} /></Field>
            <Field label="อีเมลติดต่อ"><input name="support_email" type="email" maxLength={200} defaultValue={s.data.support_email ?? ''} /></Field>
          </div>
        </Form>
      </div>
    )}</State>
  );
}
