# สถาปัตยกรรม

```mermaid
flowchart LR
  UI[React + Vite] -->|REST + Bearer token| API[Fastify API]
  API -->|role hotel_app<br/>RLS| DB[(PostgreSQL 16)]
  API -->|role hotel_platform<br/>สมัคร/ล็อกอิน| DB
  JOBS[Billing job ใน API<br/>ทุก 10 นาที] -.->|row lock| DB
```

## การตัดสินใจสำคัญ

| เรื่อง | ทางที่เลือก | เหตุผล |
|---|---|---|
| Multi-tenant | ฐานเดียว แยกด้วย `hotel_id` + Row-Level Security | ดูแลง่าย และถ้าโค้ดลืมกรอง ฐานข้อมูลยังกันให้ |
| อ้างอิงข้ามตาราง | Foreign key คู่ `(hotel_id, id)` | กันแถวของโรงแรมหนึ่งชี้ไปข้อมูลของอีกแห่ง |
| จองซ้อน | Exclusion constraint บนช่วงวันที่ | ถูกต้องแม้กดจองพร้อมกัน |
| สถานะห้อง 6 แบบ | คำนวณจากการจอง + ความสะอาด + การซ่อม | ไม่มีสถานะค้างที่ไม่ตรงกับความจริง |
| รายได้กับเงินรับ | `folio_charges` กับ `folio_payments` แยกกัน | มัดจำไม่ถูกนับเป็นรายได้ ไม่นับซ้ำ |
| รับรู้ค่าห้อง | ลงรายการรายคืนตอน Check-in | ใช้คำนวณ ADR / RevPAR ได้ตรง และออกก่อนกำหนดก็ตัดคืนที่เหลือได้ |
| Session | Token สุ่ม เก็บเฉพาะ hash | ยกเลิกได้ทันที |
| รอบบิล | job ตรวจทุกโรงแรม ล็อกแถว subscription และใช้ unique key กันทำซ้ำ | รันซ้ำหรือรันพร้อมกันได้โดยผลไม่เพี้ยน |
| สลิป | เก็บใน PostgreSQL ไม่เกิน 3 MB ตรวจชนิดไฟล์จากเนื้อไฟล์ และ hash กันส่งซ้ำ | สำรองข้อมูลครั้งเดียวได้ครบ |
| บัตรเครดิต | ไม่เก็บข้อมูลบัตร ให้ Gateway จัดการ | ลดความเสี่ยงและภาระ PCI DSS |

## ฐานข้อมูล

นิยามเต็มอยู่ที่ `backend/db/migrations/`

- แพลตฟอร์ม: `plans`, `hotels`, `users`, `sessions`, `hotel_memberships`
- สมาชิก: `subscriptions`, `subscription_items`, `subscription_events`, `invoices`, `invoice_items`, `payments`, `payment_slips`, `payment_gateway_transactions`, `billing_logs`, `notifications`, `audit_logs`
- PMS: `room_types`, `rooms`, `guests`, `reservations`, `folio_charges`, `folio_payments`, `expenses`, `housekeeping_tasks`

## ข้อสมมติที่ควรยืนยัน

1. ทดลองใช้เลือกแพ็กเกจไหนก็ได้ 7 วัน
2. ราคาแพ็กเกจเป็นค่าตั้งต้นสมมติ: 990 / 2,490 / 4,990 / 9,990 บาทต่อเดือน
3. ออกก่อนกำหนดคิดเฉพาะคืนที่พักจริง (อย่างน้อย 1 คืน) โรงแรมที่มีค่าปรับต้องเพิ่มกติกา
4. เปลี่ยนห้อง (รวมอัปเกรด) คงราคาเดิม
5. VAT ปิดเป็นค่าเริ่มต้น ตั้งได้รายโรงแรม (รวมในราคา หรือบวกเพิ่ม) ยังไม่มี Service charge
6. `PAST_DUE` และ `GRACE_PERIOD` ยังแก้ไขข้อมูลได้ เมื่อ `SUSPENDED` จึงเป็น Read-only
