import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api, baht, session } from '../api';
import { Buddy } from '../buddy';
import { Field, Form, Modal, useLoad, type Me } from '../ui';

const PASSWORD_HINT = 'อย่างน้อย 10 ตัวอักษร';

function Shell({ title, children, mood = 'happy' as const }: { title: string; children: ReactNode; mood?: 'happy' | 'calm' | 'sleepy' | 'wow' }) {
  return (
    <div className="auth">
      <section className="auth-hero">
        <div className="hero-circle"><Buddy size={260} tone="pink" mood={mood} label="บัดดี้ พนักงานต้อนรับประจำระบบ" /></div>
        <h2>วันนี้โรงแรมของคุณ<br />เป็นอย่างไร</h2>
      </section>
      <section className="auth-panel fade-in">
        <h1>{title}</h1>
        {children}
      </section>
    </div>
  );
}

function Login() {
  const navigate = useNavigate();
  return (
    <Shell title="เข้าสู่ระบบ">
      <Form submit="เข้าสู่ระบบ" onSubmit={async (v) => { await api('POST', '/auth/login', v); navigate('/'); }}>
        <Field label="อีเมล"><input name="email" type="email" required autoComplete="email" /></Field>
        <Field label="รหัสผ่าน"><input name="password" type="password" required autoComplete="current-password" /></Field>
      </Form>
      <p className="row between wrap"><Link to="/forgot">ลืมรหัสผ่าน</Link><span>ยังไม่มีบัญชี <Link to="/register">สมัครทดลองใช้</Link></span></p>
    </Shell>
  );
}

function Register() {
  const navigate = useNavigate();
  const s = useLoad(async () => {
    const [plans, config] = await Promise.all([api<any[]>('GET', '/plans'), api('GET', '/config')]);
    return { plans, config };
  }, []);
  return (
    <Shell title="สมัครทดลองใช้ 7 วัน">
      <Form submit="สร้างบัญชีโรงแรม" onSubmit={async (v) => {
        session.setHotel(null);
        const res = await api('POST', '/auth/register-hotel', {
          hotelName: v.hotelName, ownerName: v.ownerName, email: v.email, password: v.password, planCode: v.planCode,
          acceptTerms: v.acceptTerms === 'on', ...(v.signupCode && { signupCode: v.signupCode.trim() }),
        });
        session.setHotel(res.hotelId);
        navigate('/');
      }}>
        {s.data?.config.signupCodeRequired && <Field label="รหัสเชิญ (ขอได้จากผู้ให้บริการ)"><input name="signupCode" required autoComplete="off" /></Field>}
        <Field label="ชื่อโรงแรม"><input name="hotelName" required maxLength={150} /></Field>
        <Field label="ชื่อของคุณ"><input name="ownerName" required maxLength={150} autoComplete="name" /></Field>
        <Field label="อีเมล"><input name="email" type="email" required autoComplete="email" /></Field>
        <Field label={`รหัสผ่าน (${PASSWORD_HINT})`}><input name="password" type="password" required minLength={10} autoComplete="new-password" /></Field>
        <Field label="แพ็กเกจหลังทดลองใช้">
          <select name="planCode" key={s.data?.plans.length}>
            {s.data?.plans.map((p) => (
              <option key={p.id} value={p.code}>{p.name} · {baht(p.price_satang)}/{p.billing_months === 1 ? 'เดือน' : `${p.billing_months} เดือน`} · {p.max_rooms ? `${p.max_rooms} ห้อง` : 'ไม่จำกัดห้อง'}</option>
            ))}
          </select>
        </Field>
        <label className="check"><input type="checkbox" name="acceptTerms" required />
          <span>ยอมรับ <Link to="/terms" target="_blank">เงื่อนไขการใช้งาน</Link> และ <Link to="/privacy" target="_blank">นโยบายความเป็นส่วนตัว</Link></span></label>
        {s.error && <p className="error">{s.error}</p>}
      </Form>
      <p>มีบัญชีแล้ว <Link to="/login">เข้าสู่ระบบ</Link></p>
    </Shell>
  );
}

function Forgot() {
  const [sent, setSent] = useState('');
  return (
    <Shell title="ลืมรหัสผ่าน" mood="calm">
      {sent ? <>
        <p>ถ้า {sent} มีบัญชีอยู่ ระบบส่งลิงก์ตั้งรหัสผ่านใหม่ไปแล้ว ลิงก์ใช้ได้ 1 ชั่วโมง ตรวจในโฟลเดอร์ Junk ด้วย</p>
        <p className="muted">ไม่ได้รับอีเมล? ติดต่อผู้ดูแลระบบให้สร้างลิงก์ตั้งรหัสผ่านให้</p>
      </> : (
        <Form submit="ส่งลิงก์ตั้งรหัสผ่านใหม่" onSubmit={async (v) => { await api('POST', '/auth/forgot', { email: v.email }); setSent(v.email); }}>
          <Field label="อีเมลที่ใช้เข้าสู่ระบบ"><input name="email" type="email" required autoComplete="email" /></Field>
        </Form>
      )}
      <p><Link to="/login">กลับไปเข้าสู่ระบบ</Link></p>
    </Shell>
  );
}

function Reset() {
  const [params] = useSearchParams();
  const [done, setDone] = useState(false);
  const token = params.get('token') ?? '';
  return (
    <Shell title="ตั้งรหัสผ่านใหม่" mood={done ? 'happy' : 'calm'}>
      {done ? <p>เปลี่ยนรหัสผ่านแล้ว อุปกรณ์อื่นที่เคยเข้าสู่ระบบถูกออกจากระบบทั้งหมด <Link to="/login">เข้าสู่ระบบ</Link></p> : (
        <Form submit="บันทึกรหัสผ่านใหม่" onSubmit={async (v) => {
          if (v.password !== v.confirm) throw new Error('รหัสผ่านสองช่องไม่ตรงกัน');
          await api('POST', '/auth/reset', { token, password: v.password }); setDone(true);
        }}>
          <Field label={`รหัสผ่านใหม่ (${PASSWORD_HINT})`}><input name="password" type="password" required minLength={10} autoComplete="new-password" /></Field>
          <Field label="พิมพ์รหัสผ่านใหม่อีกครั้ง"><input name="confirm" type="password" required minLength={10} autoComplete="new-password" /></Field>
        </Form>
      )}
    </Shell>
  );
}

function Verify() {
  const [params] = useSearchParams();
  const [state, setState] = useState<'wait' | 'ok' | string>('wait');
  useEffect(() => {
    api('POST', '/auth/verify', { token: params.get('token') ?? '' }).then(() => setState('ok')).catch((e) => setState(e.message));
  }, [params]);
  return (
    <Shell title="ยืนยันอีเมล" mood={state === 'ok' ? 'happy' : state === 'wait' ? 'calm' : 'wow'}>
      {state === 'wait' ? <span className="spinner" /> : state === 'ok' ? <p>ยืนยันอีเมลเรียบร้อย</p> : <p className="error">{state}</p>}
      <p><Link to="/">ไปที่ระบบ</Link></p>
    </Shell>
  );
}

export default function Auth() {
  const { pathname } = useLocation();
  if (pathname === '/register') return <Register />;
  if (pathname === '/forgot') return <Forgot />;
  if (pathname === '/reset') return <Reset />;
  if (pathname === '/verify') return <Verify />;
  return <Login />;
}

/** "My account": change password. Shown from the sidebar. */
export function AccountModal({ me, onClose }: { me: Me; onClose: () => void }) {
  const [done, setDone] = useState(false);
  return (
    <Modal title="บัญชีของฉัน" onClose={onClose}>
      <p><strong>{me.fullName}</strong><br />{me.email} {me.emailVerified ? '· ยืนยันแล้ว' : '· ยังไม่ยืนยัน'}</p>
      <h2>เปลี่ยนรหัสผ่าน</h2>
      {done ? <p>เปลี่ยนรหัสผ่านแล้ว อุปกรณ์อื่นถูกออกจากระบบ</p> : (
        <Form submit="เปลี่ยนรหัสผ่าน" onSubmit={async (v) => {
          if (v.password !== v.confirm) throw new Error('รหัสผ่านใหม่สองช่องไม่ตรงกัน');
          await api('POST', '/auth/change-password', { current: v.current, password: v.password }); setDone(true);
        }}>
          <Field label="รหัสผ่านปัจจุบัน"><input name="current" type="password" required autoComplete="current-password" /></Field>
          <Field label={`รหัสผ่านใหม่ (${PASSWORD_HINT})`}><input name="password" type="password" required minLength={10} autoComplete="new-password" /></Field>
          <Field label="พิมพ์รหัสผ่านใหม่อีกครั้ง"><input name="confirm" type="password" required minLength={10} autoComplete="new-password" /></Field>
        </Form>
      )}
    </Modal>
  );
}
