import { Plus } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api';
import { Field, Form, Modal, Page, State, useApp, useCanWrite, useLoad } from '../ui';

const COLUMNS = [
  { status: 'OPEN', title: 'รอดำเนินการ', tone: 'pink', next: 'IN_PROGRESS', action: 'เริ่มงาน', perm: 'housekeeping:work' },
  { status: 'IN_PROGRESS', title: 'กำลังทำ', tone: 'sky', next: 'DONE', action: 'ทำเสร็จแล้ว', perm: 'housekeeping:work' },
  { status: 'DONE', title: 'รอตรวจห้อง', tone: 'mint', next: 'INSPECTED', action: 'ตรวจผ่าน', perm: 'housekeeping:assign' },
];

export default function Housekeeping() {
  const { toast } = useApp();
  const write = useCanWrite();
  const [adding, setAdding] = useState(false);
  const assign = write('housekeeping:assign');
  const s = useLoad(async () => {
    const [tasks, staff, rooms] = await Promise.all([
      api<any[]>('GET', '/housekeeping'), assign ? api<any[]>('GET', '/assignees') : Promise.resolve([]), api<any[]>('GET', '/rooms')]);
    return { tasks, staff, rooms };
  }, [assign]);
  const update = async (id: string, body: object, message: string) => {
    try { await api('PATCH', `/housekeeping/${id}`, body); toast(message); } catch (e) { toast((e as Error).message); }
    await s.reload();
  };
  return (
    <Page title="งานแม่บ้าน" actions={write('housekeeping:read') && <button className="btn primary" onClick={() => setAdding(true)}><Plus size={18} />แจ้งงาน</button>}>
      <State {...s} retry={s.reload}>{() => (
        <div className="board">
          {COLUMNS.map((c) => {
            const tasks = s.data!.tasks.filter((t) => t.status === c.status);
            return (
              <section key={c.status} className="stack">
                <h2>{c.title} <span className="count">{tasks.length}</span></h2>
                {tasks.length === 0 && <p className="muted">ไม่มีงาน</p>}
                {tasks.map((t) => (
                  <article key={t.id} className={`card task ${c.tone}`}>
                    <div className="row between"><strong>ห้อง {t.room_number}</strong><span className="badge grey">{({ CLEANING: 'ทำความสะอาด', MAINTENANCE: 'ซ่อมบำรุง', REQUEST: 'คำขอแขก' } as Record<string, string>)[t.kind]}</span></div>
                    {t.note && <p>{t.note}</p>}
                    {assign ? (
                      <select aria-label="ผู้รับผิดชอบ" value={t.assignee_id ?? ''} onChange={(e) => update(t.id, { assignee_id: e.target.value || null }, 'มอบหมายงานแล้ว')}>
                        <option value="">ยังไม่มอบหมาย</option>{s.data!.staff.map((u) => <option key={u.id} value={u.id}>{u.full_name}</option>)}
                      </select>
                    ) : <small>{t.assignee ?? 'ยังไม่มอบหมาย'}</small>}
                    {write(c.perm) && <button className="btn primary" onClick={() => update(t.id, { status: c.next }, 'อัปเดตงานแล้ว')}>{c.action}</button>}
                  </article>
                ))}
              </section>
            );
          })}
        </div>
      )}</State>
      {adding && <Modal title="แจ้งงาน" onClose={() => setAdding(false)}>
        <Form submit="สร้างงาน" onSubmit={async (v) => { await api('POST', '/housekeeping', { room_id: v.room_id, kind: v.kind, note: v.note || null }); setAdding(false); toast('สร้างงานแล้ว'); await s.reload(); }}>
          <Field label="ห้อง"><select name="room_id" required>{s.data?.rooms.map((r) => <option key={r.id} value={r.id}>{r.number}</option>)}</select></Field>
          <Field label="ประเภทงาน"><select name="kind"><option value="CLEANING">ทำความสะอาด</option><option value="MAINTENANCE">แจ้งซ่อม</option></select></Field>
          <Field label="รายละเอียด"><textarea name="note" maxLength={500} /></Field>
        </Form>
      </Modal>}
    </Page>
  );
}
