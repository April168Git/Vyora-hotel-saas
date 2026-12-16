import { Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, baht, fmtDate } from '../api';
import { Badge, CATEGORIES, Field, Form, Modal, Page, State, useApp, useCanWrite, useLoad } from '../ui';

export default function Guests() {
  const { toast } = useApp();
  const write = useCanWrite();
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<string>(); // 'new' or guest id
  const s = useLoad(() => api<any[]>('GET', `/guests?q=${encodeURIComponent(q)}`), [q]);
  return (
    <Page title="ลูกค้า" actions={write('guest:write') && <button className="btn primary" onClick={() => setSelected('new')}><Plus size={18} />เพิ่มลูกค้า</button>}>
      <div className="search"><Search size={18} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ชื่อ เบอร์โทร หรืออีเมล" aria-label="ค้นหาลูกค้า" /></div>
      <State {...s} retry={s.reload} empty={q ? 'ไม่พบลูกค้าตามที่ค้นหา' : 'ยังไม่มีข้อมูลลูกค้า'}>{() => (
        <div className="cards">{s.data!.map((g) => (
          <button key={g.id} className="card person" onClick={() => setSelected(g.id)}>
            <span className="avatar">{g.full_name.slice(0, 1)}</span><strong>{g.full_name}</strong><small>{g.phone || g.email || 'ไม่มีข้อมูลติดต่อ'}</small>
          </button>
        ))}</div>
      )}</State>
      {selected && <Guest id={selected} onClose={() => setSelected(undefined)} onSaved={async () => { setSelected(undefined); toast('บันทึกข้อมูลลูกค้าแล้ว'); await s.reload(); }} />}
    </Page>
  );
}

function Guest({ id, onClose, onSaved }: { id: string; onClose: () => void; onSaved: () => Promise<void> }) {
  const write = useCanWrite();
  const isNew = id === 'new';
  const s = useLoad(() => (isNew ? Promise.resolve({} as any) : api('GET', `/guests/${id}`)), [id]);
  return (
    <Modal title={isNew ? 'เพิ่มลูกค้า' : 'ข้อมูลลูกค้า'} onClose={onClose}>
      <State {...s} retry={s.reload}>{() => {
        const g = s.data;
        return <>
          {write('guest:write') ? (
            <Form submit="บันทึกข้อมูลลูกค้า" onSubmit={async (v) => {
              await api(isNew ? 'POST' : 'PATCH', isNew ? '/guests' : `/guests/${id}`, { full_name: v.full_name, phone: v.phone || null, email: v.email || null, notes: v.notes || null });
              await onSaved();
            }}>
              <Field label="ชื่อ-นามสกุล"><input name="full_name" required maxLength={150} defaultValue={g.full_name} /></Field>
              <div className="grid2">
                <Field label="เบอร์โทร"><input name="phone" type="tel" maxLength={30} defaultValue={g.phone ?? ''} /></Field>
                <Field label="อีเมล"><input name="email" type="email" defaultValue={g.email ?? ''} /></Field>
              </div>
              <Field label="หมายเหตุ"><textarea name="notes" maxLength={2000} defaultValue={g.notes ?? ''} /></Field>
            </Form>
          ) : <p><strong>{g.full_name}</strong><br />{g.phone}<br />{g.email}<br />{g.notes}</p>}
          {!isNew && <>
            <h3>ประวัติการเข้าพัก</h3>
            {g.stays.length === 0 && <p className="muted">ยังไม่เคยเข้าพัก</p>}
            {g.stays.map((v: any) => <Link key={v.id} className="list-item" to={`/reservations/${v.id}`}><span><strong>{fmtDate(v.check_in, { dateStyle: 'medium' })}</strong><small>{v.room_number && `ห้อง ${v.room_number}`} {v.code}</small></span><Badge status={v.status} /></Link>)}
            <h3>ประวัติการใช้บริการ</h3>
            {g.services.length === 0 && <p className="muted">ยังไม่มีค่าบริการเสริม</p>}
            {g.services.map((c: any, i: number) => <div className="line" key={i}><span>{CATEGORIES[c.category]}: {c.description} ({fmtDate(c.service_date)})</span><span>{baht(c.amount_satang)}</span></div>)}
          </>}
        </>;
      }}</State>
    </Modal>
  );
}
