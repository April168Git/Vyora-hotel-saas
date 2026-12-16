import { Plus } from 'lucide-react';
import { useState } from 'react';
import { api, baht, fmtDate, toSatang } from '../api';
import { Buddy } from '../buddy';
import { Badge, Field, Form, Modal, Page, State, STATUS, Tabs, useApp, useCan, useCanWrite, useLoad } from '../ui';

export default function Rooms() {
  const { toast } = useApp();
  const can = useCan();
  const write = useCanWrite();
  const [view, setView] = useState<'grid' | 'floor' | 'types'>('grid');
  const [room, setRoom] = useState<any>();       // {} = new room
  const [type, setType] = useState<any>();
  const s = useLoad(async () => {
    const [rooms, types, inactive] = await Promise.all([api<any[]>('GET', '/rooms'), api<any[]>('GET', '/room-types'), api<any[]>('GET', '/rooms?inactive=1')]);
    return { rooms, types, inactive };
  }, []);
  const manage = write('room:manage');
  const saved = async (m: string) => { setRoom(undefined); setType(undefined); toast(m); await s.reload(); };
  const tile = (r: any) => (
    <button key={r.id} className={`room ${STATUS[r.status][1]}`} onClick={() => setRoom(r)}>
      <strong>{r.number}</strong><span>{r.room_type}</span><small>{STATUS[r.status][0]}</small>
    </button>
  );
  return (
    <Page title="ห้องพัก" actions={<>
      <Tabs value={view} options={[['grid', 'ตาราง'], ['floor', 'ผังชั้น'], ['types', 'ประเภทห้อง']]} onChange={setView} />
      {manage && view === 'types' && <button className="btn primary" onClick={() => setType({})}><Plus size={18} />เพิ่มประเภท</button>}
      {manage && view !== 'types' && !!s.data?.types.length && <button className="btn primary" onClick={() => setRoom({})}><Plus size={18} />เพิ่มห้อง</button>}
    </>}>
      <State {...s} retry={s.reload}>{() => {
        const { rooms, types, inactive } = s.data!;
        if (view === 'types') return types.length === 0 ? <div className="card state"><Buddy mood="sleepy" tone="mint" />ยังไม่มีประเภทห้อง เริ่มจากเพิ่มประเภทแรก</div> : (
          <div className="cards">
            {types.map((t) => (
              <div className="card" key={t.id}>
                <h2>{t.name}</h2><p className="big-s">{baht(t.base_rate_satang)}<small> ต่อคืน</small></p>
                {t.weekend_rate_satang != null && <p>วันหยุด {baht(t.weekend_rate_satang)}</p>}
                <p>พักได้ {t.capacity} คน (รวมในราคา {t.base_occupancy} คน{t.extra_adult_satang ? ` · ผู้ใหญ่เพิ่ม ${baht(t.extra_adult_satang)}` : ''}{t.extra_child_satang ? ` · เด็กเพิ่ม ${baht(t.extra_child_satang)}` : ''})</p>
                <div className="row wrap">{t.amenities.map((a: string) => <span key={a} className="badge grey">{a}</span>)}</div>
                {manage && <button className="btn" onClick={() => setType(t)}>แก้ไข</button>}
              </div>
            ))}
          </div>
        );
        if (rooms.length === 0 && inactive.length === 0) return <div className="card state"><Buddy mood="sleepy" tone="mint" />{types.length ? 'ยังไม่มีห้อง กด “เพิ่มห้อง”' : 'เพิ่มประเภทห้องก่อน แล้วจึงเพิ่มห้อง'}{!types.length && manage && <button className="btn primary" onClick={() => { setView('types'); setType({}); }}>เพิ่มประเภทห้อง</button>}</div>;
        return (
          <>
            {view === 'grid' ? <div className="rooms">{rooms.map(tile)}</div> : (
              <div className="stack">{[...new Set(rooms.map((r) => r.floor))].map((f) => (
                <section key={f} className="card floor"><h2>ชั้น {f}</h2><div className="corridor">{rooms.filter((r) => r.floor === f).map(tile)}</div></section>
              ))}</div>
            )}
            {manage && inactive.length > 0 && <section className="card"><h2>ห้องที่ปิดใช้งาน</h2>
              {inactive.map((r) => <div key={r.id} className="list-item"><strong>{r.number}</strong>
                <button className="btn" onClick={async () => { try { await api('PATCH', `/rooms/${r.id}`, { is_active: true }); await saved('เปิดใช้งานห้องแล้ว'); } catch (e) { toast((e as Error).message); } }}>เปิดใช้งาน</button></div>)}
            </section>}
          </>
        );
      }}</State>

      {type && <Modal title={type.id ? 'แก้ไขประเภทห้อง' : 'เพิ่มประเภทห้อง'} onClose={() => setType(undefined)}>
        <Form submit="บันทึกประเภทห้อง" onSubmit={async (v) => {
          const body = {
            name: v.name, base_rate_satang: toSatang(v.rate), capacity: Number(v.capacity), amenities: v.amenities.split(',').map((a) => a.trim()).filter(Boolean),
            weekend_rate_satang: v.weekend === '' ? null : toSatang(v.weekend), base_occupancy: Number(v.base_occupancy),
            extra_adult_satang: toSatang(v.extra_adult), extra_child_satang: toSatang(v.extra_child),
          };
          await api(type.id ? 'PATCH' : 'POST', type.id ? `/room-types/${type.id}` : '/room-types', body);
          await saved('บันทึกประเภทห้องแล้ว');
        }}>
          <Field label="ชื่อประเภท"><input name="name" required maxLength={100} defaultValue={type.name} /></Field>
          <div className="grid2">
            <Field label="ราคาวันธรรมดา (บาท)"><input name="rate" type="number" min="0" step="0.01" required defaultValue={type.id ? type.base_rate_satang / 100 : ''} /></Field>
            <Field label="ราคาวันหยุด (ว่าง = เท่าวันธรรมดา)"><input name="weekend" type="number" min="0" step="0.01" defaultValue={type.weekend_rate_satang != null ? type.weekend_rate_satang / 100 : ''} /></Field>
            <Field label="จำนวนคนสูงสุด"><input name="capacity" type="number" min="1" max="50" required defaultValue={type.capacity ?? 2} /></Field>
            <Field label="รวมในราคาแล้ว (คน)"><input name="base_occupancy" type="number" min="1" max="50" required defaultValue={type.base_occupancy ?? 2} /></Field>
            <Field label="ผู้ใหญ่เพิ่ม (บาท/คน/คืน)"><input name="extra_adult" type="number" min="0" step="0.01" required defaultValue={(type.extra_adult_satang ?? 0) / 100} /></Field>
            <Field label="เด็กเพิ่ม (บาท/คน/คืน)"><input name="extra_child" type="number" min="0" step="0.01" required defaultValue={(type.extra_child_satang ?? 0) / 100} /></Field>
          </div>
          <Field label="สิ่งอำนวยความสะดวก (คั่นด้วย ,)"><input name="amenities" defaultValue={type.amenities?.join(', ')} /></Field>
        </Form>
      </Modal>}

      {room && <Modal title={room.id ? `ห้อง ${room.number}` : 'เพิ่มห้อง'} onClose={() => setRoom(undefined)}>
        {room.id && <Badge status={room.status} />}
        {manage ? (
          <Form submit="บันทึกห้อง" onSubmit={async (v) => {
            const body = { number: v.number, floor: Number(v.floor), room_type_id: v.room_type_id, ...(room.id && { service_status: v.service_status }) };
            await api(room.id ? 'PATCH' : 'POST', room.id ? `/rooms/${room.id}` : '/rooms', body);
            await saved('บันทึกห้องแล้ว');
          }}>
            <div className="grid2">
              <Field label="หมายเลขห้อง"><input name="number" required maxLength={20} defaultValue={room.number} /></Field>
              <Field label="ชั้น"><input name="floor" type="number" min="-5" max="200" required defaultValue={room.floor ?? 1} /></Field>
            </div>
            <Field label="ประเภทห้อง"><select name="room_type_id" defaultValue={room.room_type_id}>{s.data?.types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
            {room.id && <Field label="การให้บริการ"><select name="service_status" defaultValue={room.service_status}><option value="IN_SERVICE">เปิดขาย</option><option value="MAINTENANCE">ซ่อมบำรุง</option><option value="OUT_OF_SERVICE">งดใช้งาน</option></select></Field>}
          </Form>
        ) : <p>{room.room_type} ชั้น {room.floor}</p>}
        {room.id && can('reservation:read') && <History id={room.id} />}
        {room.id && manage && <button className="btn" onClick={async () => {
          if (!confirm(`ปิดใช้งานห้อง ${room.number}?`)) return;
          try { await api('PATCH', `/rooms/${room.id}`, { is_active: false }); await saved('ปิดใช้งานห้องแล้ว'); } catch (e) { toast((e as Error).message); setRoom(undefined); }
        }}>ปิดใช้งานห้องนี้</button>}
      </Modal>}
    </Page>
  );
}

function History({ id }: { id: string }) {
  const s = useLoad(() => api<any[]>('GET', `/rooms/${id}/history`), [id]);
  return (
    <div><h3>ประวัติการใช้ห้อง</h3>
      <State {...s} retry={s.reload}>{() => s.data!.length === 0 ? <p className="muted">ยังไม่มีประวัติ</p> : <>{s.data!.slice(0, 10).map((v) => (
        <a key={v.id} href={`/reservations/${v.id}`} className="list-item"><span><strong>{v.guest}</strong><small>{fmtDate(v.check_in)} – {fmtDate(v.check_out)}</small></span><Badge status={v.status} /></a>
      ))}</>}</State>
    </div>
  );
}
