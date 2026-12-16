import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ChartNoAxesCombined, BedDouble, BookCheck, History, Tags, CalendarDays, CreditCard, Ellipsis, Home, LogOut, ShieldCheck, Settings, SprayCan, UserCog, Users, Wallet } from 'lucide-react';
import '@fontsource/plus-jakarta-sans/400.css';
import '@fontsource/plus-jakarta-sans/600.css';
import '@fontsource/plus-jakarta-sans/700.css';
import '@fontsource/anuphan/400.css';
import '@fontsource/anuphan/600.css';
import '@fontsource/anuphan/700.css';
import './styles.css';
import { api, PUBLIC_PATHS, session } from './api';
import Legal from './pages/Legal';
import { AccountModal } from './pages/Auth';
import { Buddy } from './buddy';
import { AppContext, Modal, ROLE_NAMES, type Me } from './ui';
import Auth from './pages/Auth';
import Dashboard from './pages/Dashboard';
import Reservations from './pages/Reservations';
import ReservationDetail from './pages/ReservationDetail';
import Rooms from './pages/Rooms';
import Guests from './pages/Guests';
import Housekeeping from './pages/Housekeeping';
import { Finance, SettingsPage, Staff } from './pages/Admin';
import Billing from './pages/Billing';
import Analytics from './pages/Analytics';
import Rates from './pages/Rates';
import NightAudit from './pages/NightAudit';
import Activity from './pages/Activity';
import Platform from './pages/Platform';

const NAV = [
  { to: '/', label: 'หน้าหลัก', icon: Home, perm: 'dashboard:read', tone: 'sky' },
  { to: '/reservations', label: 'การจอง', icon: CalendarDays, perm: 'reservation:read', tone: 'pink' },
  { to: '/rooms', label: 'ห้องพัก', icon: BedDouble, perm: 'room:read', tone: 'mint' },
  { to: '/housekeeping', label: 'แม่บ้าน', icon: SprayCan, perm: 'housekeeping:read', tone: 'butter' },
  { to: '/guests', label: 'ลูกค้า', icon: Users, perm: 'guest:read', tone: 'lilac' },
  { to: '/rates', label: 'ราคาห้อง', icon: Tags, perm: 'rates:manage', tone: 'pink' },
  { to: '/night-audit', label: 'ปิดยอดประจำวัน', icon: BookCheck, perm: 'audit:read', tone: 'butter' },
  { to: '/analytics', label: 'วิเคราะห์', icon: ChartNoAxesCombined, perm: 'analytics:read', tone: 'sky' },
  { to: '/finance', label: 'การเงิน', icon: Wallet, perm: 'finance:read', tone: 'mint' },
  { to: '/activity', label: 'ประวัติการทำรายการ', icon: History, perm: 'audit:read', tone: 'sky' },
  { to: '/staff', label: 'พนักงาน', icon: UserCog, perm: 'staff:manage', tone: 'pink' },
  { to: '/billing', label: 'แพ็กเกจและบิล', icon: CreditCard, perm: 'billing:manage', tone: 'butter' },
  { to: '/settings', label: 'ตั้งค่า', icon: Settings, perm: 'settings:manage', tone: 'lilac' },
];

function Shell() {
  const [me, setMe] = useState<Me>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [more, setMore] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();

  const reload = useCallback(async () => {
    try {
      const data = await api<Me>('GET', '/me');
      if (!data.hotels.some((h) => h.id === session.hotelId)) session.setHotel(data.hotels[0]?.id ?? null);
      setMe(data); setError('');
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { setMore(false); }, [location.pathname]);
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(''), 3000);
    return () => clearTimeout(t);
  }, [message]);

  if (error && !me) return <div className="center"><div className="card state"><p>{error}</p><button className="btn" onClick={reload}>ลองอีกครั้ง</button></div></div>;
  if (!me) return <div className="center"><span className="spinner" /></div>;

  const hotel = me.hotels.find((h) => h.id === session.hotelId);
  const items = NAV.filter((n) => hotel?.permissions.includes(n.perm));
  if (me.isPlatformAdmin) items.push({ to: '/platform', label: 'หลังบ้านแพลตฟอร์ม', icon: ShieldCheck, perm: '', tone: 'pink' });

  const logout = async () => {
    await api('POST', '/auth/logout').catch(() => {});
    session.setHotel(null);
    navigate('/login');
  };
  const link = (n: (typeof items)[number]) => (
    <NavLink key={n.to} to={n.to} end={n.to === '/'} className={`nav-item t-${n.tone}`}><b className="ico"><n.icon size={18} /></b><span>{n.label}</span></NavLink>
  );
  const account = (
    <div className="account">
      {me.hotels.length > 1 && (
        <select aria-label="เลือกโรงแรม" value={hotel?.id} onChange={(e) => { session.setHotel(e.target.value); location.pathname === '/' ? window.location.reload() : window.location.assign('/'); }}>
          {me.hotels.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
        </select>
      )}
      <button className="who" onClick={() => setAccountOpen(true)}><strong>{me.fullName}</strong><small>{hotel ? ROLE_NAMES[hotel.role] : 'ผู้ดูแลแพลตฟอร์ม'} · บัญชีของฉัน</small></button>
      <button className="nav-item" onClick={logout}><b className="ico"><LogOut size={18} /></b><span>ออกจากระบบ</span></button>
    </div>
  );
  const home = items[0]?.to ?? '/';
  const trialDays = hotel?.trial_ends_at ? Math.ceil((Date.parse(hotel.trial_ends_at) - Date.now()) / 86_400_000) : 0;

  return (
    <AppContext.Provider value={{ me, hotel, reload, toast: setMessage }}>
      <div className="shell">
        <aside className="sidebar">
          <div className="brand">{hotel?.logo_version
            ? <img className="logo" src={`/api/hotels/${hotel.id}/logo?v=${hotel.logo_version}`} alt="" />
            : <Buddy size={44} tone="pink" />}<span>{hotel?.name ?? 'StayDesk'}</span></div>
          <nav>{items.map(link)}</nav>
          {account}
        </aside>
        <main key={hotel?.id}>
          {hotel && !hotel.writable && <div className="banner dark row between wrap">แพ็กเกจหมดอายุหรือถูกระงับ ดูข้อมูลได้อย่างเดียว ข้อมูลของคุณยังอยู่ครบ
            {hotel.permissions.includes('billing:manage') ? <NavLink to="/billing">ไปชำระเงิน</NavLink> : <span>แจ้งเจ้าของโรงแรมเพื่อชำระเงิน</span>}</div>}
          {hotel?.writable && ['PAST_DUE', 'GRACE_PERIOD'].includes(hotel.subscription_status) && <div className="banner pink row between wrap">ค้างชำระค่าแพ็กเกจ ชำระก่อนสิ้นช่วงผ่อนผันเพื่อไม่ให้ถูกระงับ
            {hotel.permissions.includes('billing:manage') && <NavLink to="/billing">ไปชำระเงิน</NavLink>}</div>}
          {!me.emailVerified && <div className="banner sky-banner row between wrap">ยังไม่ได้ยืนยันอีเมล {me.email}
            <button className="link" onClick={async () => { await api('POST', '/auth/verify/resend', {}).catch(() => {}); setMessage('ส่งลิงก์ยืนยันแล้ว ตรวจกล่องอีเมล'); }}>ส่งลิงก์อีกครั้ง</button></div>}
          {hotel?.writable && hotel.subscription_status === 'TRIAL' && <div className="banner">ช่วงทดลองใช้ เหลือ {trialDays} วัน</div>}
          <div key={location.pathname} className="page">
          <Routes>
            {hotel && <>
              <Route path="/" element={hotel.permissions.includes('dashboard:read') ? <Dashboard /> : <Navigate to={home === '/' ? '/housekeeping' : home} replace />} />
              <Route path="/reservations" element={<Reservations />} />
              <Route path="/reservations/:id" element={<ReservationDetail />} />
              <Route path="/rooms" element={<Rooms />} />
              <Route path="/housekeeping" element={<Housekeeping />} />
              <Route path="/guests" element={<Guests />} />
              <Route path="/finance" element={<Finance />} />
              <Route path="/analytics" element={<Analytics />} />
              <Route path="/rates" element={<Rates />} />
              <Route path="/night-audit" element={<NightAudit />} />
              <Route path="/activity" element={<Activity />} />
              <Route path="/staff" element={<Staff />} />
              <Route path="/settings" element={<SettingsPage />} />
            </>}
            {hotel && <Route path="/billing" element={<Billing />} />}
            {me.isPlatformAdmin && <Route path="/platform" element={<Platform />} />}
            <Route path="*" element={<Navigate to={home} replace />} />
          </Routes>
          </div>
        </main>
        <nav className="bottom-nav">
          {items.slice(0, 4).map(link)}
          <button className="nav-item" onClick={() => setMore(true)}><b className="ico"><Ellipsis size={18} /></b><span>เพิ่มเติม</span></button>
        </nav>
        {more && <Modal title="เมนู" onClose={() => setMore(false)}><nav className="more-nav">{items.slice(4).map(link)}</nav>{account}</Modal>}
        {accountOpen && <AccountModal me={me} onClose={() => setAccountOpen(false)} />}
        {message && <div className="toast" role="status"><Buddy size={28} tone="mint" />{message}</div>}
      </div>
    </AppContext.Provider>
  );
}

function App() {
  const { pathname } = useLocation();
  if (pathname === '/privacy' || pathname === '/terms') return <Legal />;
  if (PUBLIC_PATHS.includes(pathname)) return <Auth />;
  return <Shell />;   // its /me request sends a signed-out visitor to /login
}

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>);
