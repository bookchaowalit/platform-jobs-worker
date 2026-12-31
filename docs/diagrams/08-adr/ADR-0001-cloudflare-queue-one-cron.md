# ADR-0001 — ใช้คิวของ Cloudflare กับ cron ตัวเดียว

- Status: accepted (บันทึกย้อนหลัง 2026-12-31 จากโค้ดที่ใช้อยู่)
- Date of decision: 2026-11-03 (commit แรก `7dc33cf`)

## Context

งานตั้งเวลาอยู่กระจายใน GitHub Actions ของหลาย repo พลาดแล้วไม่มีใครลองใหม่ บัญชีแบบฟรีมี cron ได้ 5 ตัว ข้อตกลงกลางคือ ADR-0008 ใน `architecture-docs`

## Decision

- cron ทุกนาทีตัวเดียว แล้วเทียบเวลาของแต่ละงานในโค้ด
- ตัวตั้งเวลาแค่ใส่คิว ตัวรับคิวเป็นคนส่งและลองใหม่
- เตรียม Durable Object ไว้จำงานที่ไม่สำเร็จ แต่ยังไม่เปิดใช้ ต้องทดสอบตาม `README.md` ก่อน

## Consequences

- Worker นี้เป็นจุดเดียวที่งานหลายตัวพึ่งพา จึงต้องมีตัวเฝ้าภายนอก
- เพิ่มงานต้องแก้โค้ดและปล่อยใหม่
- งานอาจถูกส่งซ้ำ ปลายทางต้องรับซ้ำได้

## Alternatives considered

[ต้องยืนยัน] ไม่พบบันทึกทางเลือกอื่นใน repo นี้

## Evidence

`wrangler.toml`, `README.md`, `src/index.ts`, `cron.ts`, `jobs.ts`, `worker.ts`, `dlq-object.ts`, `dlq-state.ts`, `github-app.ts`
