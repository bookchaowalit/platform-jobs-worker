# 06 — C4 Container

คิวกลางของงานตั้งเวลา ส่งงานไปรันที่ GitHub Actions และลองใหม่เมื่อพลาด โค้ดรองรับปลายทาง HTTP ด้วย แต่ยังไม่มีงานใดใช้ การจดจำงานที่ค้างยังปิดอยู่ (`DLQ_CAPTURE_ENABLED = "false"`) ขั้นตอนธุรกิจอยู่ใน [01](01-business-process.md)

อ่านจาก commit `447c40b2a6` เมื่อ 2026-12-31

```mermaid
flowchart TB
  EXT["ผู้สั่งงานเอง: POST /enqueue"]
  subgraph CF["Cloudflare"]
    W["solo-empire-jobs: cron ทุกนาที, consumer, /healthz"]
    Q[["คิว jobs"]]
    DLQ[["คิว jobs-dlq"]]
    DO[("Durable Object JobsDlqState: SQLite")]
  end
  GH["GitHub Actions: workflow ของแต่ละ repo"]
  UP["platform-uptime-worker"]
  EXT -->|Bearer JOBS_TOKEN| W
  W -->|ใส่งานที่ถึงเวลา| Q
  Q -->|ทีละชุด| W
  W -->|workflow_dispatch| GH
  Q -->|ลองครบ 5 ครั้งแล้วไม่ผ่าน| DLQ
  DLQ --> W
  W -->|ใบรับการสั่งงาน| DO
  UP -->|GET /healthz| W
```

## ส่วนประกอบ

| ส่วน | รันที่ไหน | ทำอะไร |
|---|---|---|
| ตัวตั้งเวลา (`cron.ts`) | cron ทุกนาที | เทียบเวลา UTC ของแต่ละงานใน `src/jobs.ts` |
| consumer (`worker.ts`) | คิว `jobs` | ส่งงาน ลองใหม่ห่างขึ้นทีละ 60 วินาที ไม่เกิน 5 ครั้ง |
| `JobsDlqState` | Durable Object | ตอนนี้เก็บใบรับการสั่งงาน เมื่อเปิด `DLQ_CAPTURE_ENABLED` จะจำงานที่ยังไม่สำเร็จจนกว่ารอบหลังจะสำเร็จ |
| `github-app.ts` | ใน Worker | ขอ token เฉพาะ repo ของงานนั้น เมื่อตั้งค่า GitHub App แล้ว |

## ข้อมูล

- รายชื่องานอยู่ในโค้ด (`src/jobs.ts`) งานนอกรายชื่อสั่งไม่ได้
- Durable Object เก็บใบรับการส่ง ไม่เก็บเนื้อหางาน งานที่ค้างอยู่ในคิว `jobs-dlq` จนกว่าจะเปิดการจดจำ

## เมื่อบางส่วนล่ม

| ล่ม | ผล |
|---|---|
| GitHub | ลองใหม่ 5 ครั้ง แล้วค้างในคิว `jobs-dlq` `/healthz` ตอบ 503 ตัวเฝ้าเตือน |
| Durable Object | ข้อความอยู่ในคิว `jobs-dlq` ต่อ และ `/healthz` ตอบ 503 |
| Worker หยุด | งานตั้งเวลาของหลาย repo ไม่เริ่ม งานที่หายไปต้องสั่งเอง |

## ปล่อยและย้อนกลับ

การรวมเข้า `main` ไม่ปล่อยเอง ต้องสั่ง `npx wrangler deploy` ผ่าน Infisical ตาม README ย้อนกลับด้วย `npx wrangler rollback` ซึ่งเป็นคำสั่งของ Wrangler แต่รุ่นที่ย้อนไปต้องอ่าน Durable Object เดิมได้ และต้องมีวิธีเข้า GitHub ที่รุ่นนั้นใช้ อ่าน `README.md` ก่อนทุกครั้ง

Sources: `wrangler.toml`, `README.md`, `src/index.ts`, `cron.ts`, `jobs.ts`, `worker.ts`, `dlq-object.ts`, `dlq-state.ts`, `github-app.ts`
