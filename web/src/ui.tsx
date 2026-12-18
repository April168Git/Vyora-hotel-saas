import { Minus, Plus, X } from 'lucide-react';
import { Buddy } from './buddy';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

export interface Hotel {
  id: string; name: string; role: string; plan: string; subscription_status: string; trial_ends_at: string | null;
  permissions: string[]; writable: boolean; features?: string[]; logo_version?: number | null;
}
export interface Me { id: string; email: string; fullName: string; isPlatformAdmin: boolean; emailVerified: boolean; hotels: Hotel[] }
export const AppContext = createContext<{ me: Me; hotel?: Hotel; reload: () => Promise<void>; toast: (m: string) => void }>(null!);
export const useApp = () => useContext(AppContext);
export const useCan = () => {
  const { hotel } = useApp();
  return (p: string) => !!hotel?.permissions.includes(p);
};
/** Permission plus an active subscription: use for anything that writes. */
export const useCanWrite = () => {
  const { hotel } = useApp();
  const can = useCan();
  return (p: string) => !!hotel?.writable && can(p);
};

export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current; // ignore answers that arrive after a newer request
    setLoading(true);
    try {
      const result = await load();
      if (mine === seq.current) { setData(result); setError(undefined); }
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, loading, reload };
}

export function State({ loading, error, data, retry, empty, children }: {
  loading: boolean; error?: string; data: unknown; retry: () => void; empty?: string; children: () => ReactNode;
}) {
  if (error) return <div className="card state" role="alert"><Buddy mood="wow" tone="lilac" /><p>{error}</p><button className="btn" onClick={retry}>ลองอีกครั้ง</button></div>;
  if (data === undefined) return loading ? <div className="card state" aria-busy="true"><span className="spinner" />กำลังโหลด</div> : null;
  if (empty && Array.isArray(data) && data.length === 0) return <div className="card state"><Buddy mood="sleepy" tone="mint" />{empty}</div>;
  return <>{children()}</>;
}

export function Page({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <header className="page-head">
        <h1>{title}</h1>
        {actions && <div className="row wrap">{actions}</div>}
      </header>
      {children}
    </>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} className="modal" onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="row between"><h2>{title}</h2><button type="button" className="icon-btn" aria-label="ปิด" onClick={onClose}><X size={18} /></button></div>
      {children}
    </dialog>
  );
}

/** Form with busy state and inline error. Fields are read by name from FormData. */
export function Form({ submit, label, onSubmit, children }: {
  submit: string; label?: string; onSubmit: (v: Record<string, string>) => Promise<unknown>; children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const handle = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true); setError('');
    try { await onSubmit(values); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={handle} className="form" aria-label={label}>
      {children}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn primary wide" disabled={busy}>{busy ? 'กำลังบันทึก' : submit}</button>
    </form>
  );
}

export const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className="field"><span>{label}</span>{children}</label>
);

export function Tabs<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="tabs">
      {options.map(([v, label]) => (
        <button key={v} type="button" aria-pressed={v === value} className={v === value ? 'tab on' : 'tab'} onClick={() => onChange(v)}>{label}</button>
      ))}
    </div>
  );
}

export const STATUS: Record<string, [string, string]> = {
  AVAILABLE: ['ว่าง', 'mint'], OCCUPIED: ['มีผู้เข้าพัก', 'sky'], RESERVED: ['จองแล้ว', 'pink'], CLEANING: ['รอทำความสะอาด', 'butter'],
  MAINTENANCE: ['ซ่อมบำรุง', 'dark'], OUT_OF_SERVICE: ['งดใช้งาน', 'grey'],
  PENDING: ['รอยืนยัน', 'butter'], CONFIRMED: ['ยืนยันแล้ว', 'pink'], CHECKED_IN: ['เข้าพักอยู่', 'sky'], CHECKED_OUT: ['ออกแล้ว', 'grey'],
  CANCELLED: ['ยกเลิก', 'outline'], NO_SHOW: ['ไม่มาเข้าพัก', 'outline'],
};
export const Badge = ({ status }: { status: string }) => {
  const [label, tone] = STATUS[status] ?? [status, 'grey'];
  return <span className={`badge ${tone}`}>{label}</span>;
};
export const CHANNELS: Record<string, string> = {
  WALK_IN: 'Walk-in', PHONE: 'โทรศัพท์', WEBSITE: 'เว็บไซต์', OTA: 'OTA', LINE: 'LINE', FACEBOOK: 'Facebook', OTHER: 'อื่น ๆ',
};
export const METHODS: Record<string, string> = { CASH: 'เงินสด', BANK_TRANSFER: 'โอนธนาคาร', PROMPTPAY: 'PromptPay', GATEWAY: 'Payment Gateway' };
export const KINDS: Record<string, string> = { DEPOSIT: 'เงินมัดจำ', PAYMENT: 'รับชำระ', REFUND: 'คืนเงิน' };
export const CATEGORIES: Record<string, string> = {
  ROOM: 'ค่าห้อง', EXTRA: 'คำขอเพิ่มเติม', FOOD: 'อาหารและเครื่องดื่ม', MINIBAR: 'มินิบาร์', LAUNDRY: 'ซักรีด', SERVICE: 'บริการ', DAMAGE: 'ค่าเสียหาย', OTHER: 'อื่น ๆ',
};
export const ROLE_NAMES: Record<string, string> = {
  OWNER: 'เจ้าของ', MANAGER: 'ผู้จัดการ', RECEPTION: 'ต้อนรับ', HOUSEKEEPING: 'แม่บ้าน', ACCOUNTANT: 'บัญชี',
};
export const options = (map: Record<string, string>) => Object.entries(map).map(([v, l]) => <option key={v} value={v}>{l}</option>);

/** Whole-number +/− control. Pass `name` to send the value with a Form; `onChange` for controlled use. */
export function Stepper({ name, value, defaultValue = 0, min = 0, max, onChange, label }: {
  name?: string; value?: number; defaultValue?: number; min?: number; max?: number;
  onChange?: (n: number) => void; label: string;
}) {
  const [own, setOwn] = useState(defaultValue);
  const n = value ?? own;
  const set = (v: number) => {
    const next = Math.min(max ?? Infinity, Math.max(min, v));
    if (value === undefined) setOwn(next);
    onChange?.(next);
  };
  return (
    <div className="stepper" role="group" aria-label={label}>
      <button type="button" className="step-btn" onClick={() => set(n - 1)} disabled={n <= min} aria-label={`ลด${label}`}><Minus size={18} /></button>
      <output aria-live="polite">{n}</output>
      <button type="button" className="step-btn" onClick={() => set(n + 1)} disabled={max !== undefined && n >= max} aria-label={`เพิ่ม${label}`}><Plus size={18} /></button>
      {name && <input type="hidden" name={name} value={n} />}
    </div>
  );
}
