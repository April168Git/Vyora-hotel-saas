import { Plus } from 'lucide-react';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, baht, fmtDate, toSatang, withDayOverride } from '../api';
import { Buddy } from '../buddy';
import { Field, Form, KINDS, METHODS, Modal, Page, ROLE_NAMES, State, useApp, useCanWrite, useLoad } from '../ui';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());

export function Finance() {
  const { toast, hotel } = useApp();
  const write = useCanWrite();
  const [from, setFrom] = useState(`${today().slice(0, 7)}-01`);
  const [to, setTo] = useState(today());
  const [adding, setAdding] = useState(false);
  const s = useLoad(() => api('GET', `/finance?from=${from}&to=${to}`), [from, to]);
  return (
    <Page title="การเงิน" actions={write('finance:read') && <button className="btn primary" onClick={() => setAdding(true)}><Plus size={18} />บันทึกค่าใช้จ่าย</button>}>
      <div className="row wrap">
        <Field label="ตั้งแต่"><input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        <Field label="ถึง"><input type="date" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
      </div>
      <State {...s} retry={s.reload}>{() => (
        <>
          <div className="cards">
            <div className="card sky-card"><h2>รายได้ที่เกิดขึ้น</h2><p className="big-s">{baht(s.data.earned_satang)}</p></div>
            <div className="card mint-card"><h2>เงินที่รับจริง</h2><p className="big-s">{baht(s.data.received_satang)}</p></div>
            <div className="card pink-card"><h2>ค่าใช้จ่าย</h2><p className="big-s">{baht(s.data.expense_satang)}</p></div>
          </div>
          <div className="detail">
            <section className="card"><h2>การรับและคืนเงิน</h2>
              {s.data.payments.length === 0 && <p className="muted">ไม่มีรายการในช่วงนี้</p>}
              {s.data.payments.map((p: any) => <Link to={`/reservations/${p.reservation_id}`} className="list-item" key={p.id}><span><strong>{p.guest_name}</strong><small>{KINDS[p.kind]} · {METHODS[p.method]} · {fmtDate(p.received_at)}</small></span><strong>{p.kind === 'REFUND' ? '−' : ''}{baht(p.amount_satang)}</strong></Link>)}
            </section>
            <section className="card"><h2>ค่าใช้จ่าย</h2>
              {s.data.expenses.length === 0 && <p className="muted">ไม่มีรายการในช่วงนี้</p>}
              {s.data.expenses.map((e: any) => <div className="list-item" key={e.id}><span><strong>{e.description}</strong><small>{e.category} · {e.kind === 'DIRECT' ? 'ต้นทุนตรง' : 'ดำเนินงาน'} · {fmtDate(e.spent_on)}</small></span><strong>{baht(e.amount_satang)}</strong></div>)}
            </section>
          </div>
        </>
      )}</State>
      {adding && <Modal title="บันทึกค่าใช้จ่าย" onClose={() => setAdding(false)}>
        <Form submit="บันทึกค่าใช้จ่าย" onSubmit={async (v) => {
          await withDayOverride(!!hotel?.permissions.includes('audit:override'), (h) => api('POST', '/expenses', { category: v.category, description: v.description, amount_satang: toSatang(v.amount), spent_on: v.spent_on, kind: v.kind }, h));
          setAdding(false); toast('บันทึกค่าใช้จ่ายแล้ว'); await s.reload();
        }}>
          <Field label="หมวด"><input name="category" required maxLength={60} list="expense-categories" /></Field>
          <datalist id="expense-categories">{['ค่าน้ำ', 'ค่าไฟ', 'เงินเดือน', 'ซ่อมบำรุง', 'ของใช้ในห้อง', 'การตลาด'].map((c) => <option key={c} value={c} />)}</datalist>
          <Field label="รายการ"><input name="description" required maxLength={300} /></Field>
          <Field label="จำนวนเงิน (บาท)"><input name="amount" type="number" min="0.01" step="0.01" required /></Field>
          <Field label="ประเภทค่าใช้จ่าย"><select name="kind" defaultValue="OVERHEAD"><option value="DIRECT">ต้นทุนตรง (ของใช้แขก ซักรีด ค่าคอม OTA)</option><option value="OVERHEAD">ค่าใช้จ่ายดำเนินงาน (เงินเดือน ค่าน้ำไฟ การตลาด)</option></select></Field>
          <Field label="วันที่จ่าย"><input name="spent_on" type="date" required defaultValue={today()} /></Field>
        </Form>
      </Modal>}
    </Page>
  );
}

export function Staff() {
  const { toast, me } = useApp();
  const write = useCanWrite();
  const [adding, setAdding] = useState(false);
  const s = useLoad(() => api<any[]>('GET', '/staff'), []);
  const roles = Object.entries(ROLE_NAMES).filter(([k]) => k !== 'OWNER').map(([k, l]) => <option key={k} value={k}>{l}</option>);
  const update = async (id: string, body: object) => {
    try { await api('PATCH', `/staff/${id}`, body); toast('บันทึกสิทธิ์แล้ว'); } catch (e) { toast((e as Error).message); }
    await s.reload();
  };
  return (
    <Page title="พนักงาน" actions={write('staff:manage') && <button className="btn primary" onClick={() => setAdding(true)}><Plus size={18} />เพิ่มพนักงาน</button>}>
      <State {...s} retry={s.reload}>{() => (
        <div className="stack">{s.data!.map((u) => (
          <div className="card list-item" key={u.id}>
            <span><strong>{u.full_name}{!u.is_active && ' (ปิดบัญชี)'}</strong><small>{u.email}</small></span>
            {u.role === 'OWNER' || u.id === me.id ? <span className="badge sky">{ROLE_NAMES[u.role]}</span> : (
              <span className="row">
                <select aria-label={`บทบาทของ ${u.full_name}`} value={u.role} disabled={!write('staff:manage')} onChange={(e) => update(u.id, { role: e.target.value })}>{roles}</select>
                {write('staff:manage') && <button className="btn" onClick={() => update(u.id, { is_active: !u.is_active })}>{u.is_active ? 'ปิดบัญชี' : 'เปิดบัญชี'}</button>}
              </span>
            )}
          </div>
        ))}</div>
      )}</State>
      {adding && <Modal title="เพิ่มพนักงาน" onClose={() => setAdding(false)}>
        <Form submit="สร้างบัญชีพนักงาน" onSubmit={async (v) => { await api('POST', '/staff', v); setAdding(false); toast('เพิ่มพนักงานแล้ว'); await s.reload(); }}>
          <Field label="ชื่อ"><input name="fullName" required maxLength={150} /></Field>
          <Field label="อีเมล"><input name="email" type="email" required autoComplete="off" /></Field>
          <Field label="รหัสผ่านเริ่มต้น (อย่างน้อย 10 ตัว)"><input name="password" type="password" minLength={10} required autoComplete="new-password" /></Field>
          <Field label="บทบาท"><select name="role" defaultValue="RECEPTION">{roles}</select></Field>
        </Form>
      </Modal>}
    </Page>
  );
}

/** Fits the image into 256×256 in the browser, so any photo becomes a small logo before upload. */
async function shrink(file: File) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('เลือกรูป PNG, JPG หรือ WebP');
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('เปิดรูปนี้ไม่ได้'); });
  const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  for (const [mime, q] of [['image/png', 1], ['image/webp', 0.9], ['image/jpeg', 0.85]] as const) {
    const url = canvas.toDataURL(mime, q);
    const base64 = url.split(',')[1];
    if (url.startsWith(`data:${mime}`) && base64.length * 0.75 < 190_000) return { mime, base64 };
  }
  throw new Error('รูปนี้ใหญ่เกินไป ลองรูปที่เรียบง่ายกว่านี้');
}

function LogoEditor({ hotelId, version, onDone }: { hotelId: string; version: number | null; onDone: (m: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (body: () => Promise<object>, message: string) => {
    setBusy(true); setError('');
    try { await api('POST', '/settings/logo', await body()); await onDone(message); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      <h2>โลโก้โรงแรม</h2>
      <div className="logo-edit">
        {version ? <img className="logo" src={`/api/hotels/${hotelId}/logo?v=${version}`} alt="โลโก้ปัจจุบัน" /> : <Buddy size={88} tone="pink" />}
        <div className="stack">
          <label className="btn">{busy ? 'กำลังอัปโหลด' : version ? 'เปลี่ยนโลโก้' : 'อัปโหลดโลโก้'}
            <input type="file" accept="image/png,image/jpeg,image/webp" hidden disabled={busy}
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void run(() => shrink(f), 'บันทึกโลโก้แล้ว'); }} /></label>
          {version && <button className="btn" disabled={busy} onClick={() => run(async () => ({ remove: true }), 'ลบโลโก้แล้ว')}>ลบโลโก้</button>}
        </div>
      </div>
      <p className="muted">แสดงที่เมนูและบนใบเสร็จ PNG, JPG หรือ WebP ระบบย่อรูปให้อัตโนมัติ รูปสี่เหลี่ยมจัตุรัสพื้นใสจะดูดีที่สุด</p>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

export function SettingsPage() {
  const { toast, reload, hotel } = useApp();
  const write = useCanWrite();
  const s = useLoad(() => api('GET', '/settings'), []);
  return (
    <Page title="ตั้งค่าโรงแรม">
      <State {...s} retry={s.reload}>{() => (
        <div className="card narrow">
          {write('settings:manage') && hotel && <LogoEditor hotelId={hotel.id} version={s.data.logo_version}
            onDone={async (m) => { toast(m); await Promise.all([s.reload(), reload()]); }} />}
          {!write('settings:manage') ? <p>ดูได้อย่างเดียว</p> : (
            <Form submit="บันทึกการตั้งค่า" onSubmit={async (v) => {
              const rate = v.vat_on === 'on' ? Math.round(Number(v.vat) * 100) : 0;
              await api('PATCH', '/settings', { name: v.name, address: v.address || null, phone: v.phone || null, tax_id: v.tax_id || null, vat_rate_bp: rate, vat_mode: v.vat_mode });
              toast('บันทึกการตั้งค่าแล้ว'); await Promise.all([s.reload(), reload()]);
            }}>
              <Field label="ชื่อโรงแรม"><input name="name" required maxLength={150} defaultValue={s.data.name} /></Field>
              <Field label="ที่อยู่ (แสดงบนใบเสร็จ)"><textarea name="address" maxLength={500} defaultValue={s.data.address ?? ''} /></Field>
              <div className="grid2">
                <Field label="เบอร์โทร"><input name="phone" maxLength={30} defaultValue={s.data.phone ?? ''} /></Field>
                <Field label="เลขผู้เสียภาษี"><input name="tax_id" maxLength={30} defaultValue={s.data.tax_id ?? ''} /></Field>
              </div>
              <h2>ภาษีมูลค่าเพิ่ม</h2>
              <label className="check"><input type="checkbox" name="vat_on" defaultChecked={s.data.vat_rate_bp > 0} />คิด VAT</label>
              <div className="grid2">
                <Field label="อัตรา (%)"><input name="vat" type="number" min="0" max="30" step="0.01" defaultValue={s.data.vat_rate_bp ? s.data.vat_rate_bp / 100 : 7} /></Field>
                <Field label="วิธีคิด"><select name="vat_mode" defaultValue={s.data.vat_mode}><option value="INCLUDED">ราคารวม VAT แล้ว</option><option value="ADDED">บวก VAT เพิ่มจากราคา</option></select></Field>
              </div>
              <p className="muted">มีผลกับการจองที่สร้างหลังบันทึกเท่านั้น รายการเดิมไม่เปลี่ยน</p>
            </Form>
          )}
        </div>
      )}</State>
    </Page>
  );
}

export function Plans({ embedded = false }: { embedded?: boolean }) {
  const { toast } = useApp();
  const [plan, setPlan] = useState<any>();
  const s = useLoad(() => api<any[]>('GET', '/admin/plans'), []);
  const num = (v: string) => (v === '' ? null : Number(v));
  return (
    <Wrap embedded={embedded} actions={<button className="btn primary" onClick={() => setPlan({})}><Plus size={18} />เพิ่มแพ็กเกจ</button>}>
      <State {...s} retry={s.reload}>{() => (
        <div className="cards">{s.data!.map((p, i) => (
          <div className={`card ${['', 'sky-card', 'hero-dark', 'pink-card'][i % 4]}`} key={p.id}>
            <h2>{p.name}{!p.is_active && ' (ปิดรับ)'}</h2>
            <p className="big-s">{baht(p.price_satang)}<small> / {p.billing_months} เดือน</small></p>
            <p>ห้อง {p.max_rooms ?? 'ไม่จำกัด'} · พนักงาน {p.max_staff ?? 'ไม่จำกัด'}<br />พื้นที่ {p.storage_mb ? `${p.storage_mb} MB` : 'ไม่จำกัด'}</p>
            <button className="btn" onClick={() => setPlan(p)}>แก้ไข</button>
          </div>
        ))}</div>
      )}</State>
      {plan && <Modal title={plan.id ? `แก้ไข ${plan.name}` : 'เพิ่มแพ็กเกจ'} onClose={() => setPlan(undefined)}>
        <Form submit="บันทึกแพ็กเกจ" onSubmit={async (v) => {
          const body = {
            name: v.name, price_satang: toSatang(v.price), billing_months: Number(v.months), max_rooms: num(v.rooms), max_staff: num(v.staff),
            storage_mb: num(v.storage), features: v.features.split(',').map((f) => f.trim()).filter(Boolean), is_active: v.active === 'on',
          };
          await api(plan.id ? 'PATCH' : 'POST', plan.id ? `/admin/plans/${plan.id}` : '/admin/plans', plan.id ? body : { ...body, code: v.code });
          setPlan(undefined); toast('บันทึกแพ็กเกจแล้ว'); await s.reload();
        }}>
          {!plan.id && <Field label="รหัส (A-Z, 0-9)"><input name="code" required pattern="[A-Z0-9_]{2,30}" /></Field>}
          <Field label="ชื่อแพ็กเกจ"><input name="name" required maxLength={60} defaultValue={plan.name} /></Field>
          <div className="grid2">
            <Field label="ราคา (บาท)"><input name="price" type="number" min="0" step="0.01" required defaultValue={plan.id ? plan.price_satang / 100 : ''} /></Field>
            <Field label="รอบบิล (เดือน)"><input name="months" type="number" min="1" max="36" required defaultValue={plan.billing_months ?? 1} /></Field>
            <Field label="จำนวนห้อง (ว่าง = ไม่จำกัด)"><input name="rooms" type="number" min="1" defaultValue={plan.max_rooms ?? ''} /></Field>
            <Field label="จำนวนพนักงาน (ว่าง = ไม่จำกัด)"><input name="staff" type="number" min="1" defaultValue={plan.max_staff ?? ''} /></Field>
            <Field label="พื้นที่ MB (ว่าง = ไม่จำกัด)"><input name="storage" type="number" min="1" defaultValue={plan.storage_mb ?? ''} /></Field>
            <Field label="ฟีเจอร์ (คั่นด้วย ,)"><input name="features" defaultValue={plan.features?.join(', ') ?? 'pms'} /></Field>
          </div>
          <label className="check"><input type="checkbox" name="active" defaultChecked={plan.is_active ?? true} />เปิดให้สมัคร</label>
        </Form>
      </Modal>}
    </Wrap>
  );
}

function Wrap({ embedded, actions, children }: { embedded: boolean; actions: React.ReactNode; children: React.ReactNode }) {
  return embedded ? <><div className="row">{actions}</div>{children}</> : <Page title="แพ็กเกจสมาชิก" actions={actions}>{children}</Page>;
}
