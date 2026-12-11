# 01 — Business process (As-Is / To-Be)

platform-jobs-worker (`solo-empire-jobs`) คือ Cloudflare Worker ของ queue plane ตาม ADR-0008 ที่รับ cron ทุกนาทีและ `POST /enqueue` ใส่งานลงคิว `jobs` แล้ว consumer สั่ง GitHub `workflow_dispatch` ให้ workflow ของ repo อื่น พร้อม retry และพักงานที่ล้มเหลวไว้ใน `jobs-dlq` ซึ่งทำให้ `/healthz` ตอบ 503 และ uptime Worker แจ้งเตือน Telegram ผู้ใช้คือ owner และระบบ data/ops ที่ต้องการ scheduler ที่ไม่พึ่ง GitHub cron

Last reviewed 2026-12-02

## As-Is ของรุ่นก่อนมีที่เก็บสถานะถาวร

```mermaid
flowchart TD
  CRON["Cloudflare cron every minute"] --> SCHED["handleScheduled: match each job cron in UTC"]
  ENQ["POST /enqueue with bearer JOBS_TOKEN"] --> AUTH{"JOBS_TOKEN set, token ok, body within limit and JSON object, job in registry?"}
  AUTH -->|"503 not_configured, 401, 413, 400 invalid_payload, 404 unknown_job"| REJ["reject, nothing queued"]
  AUTH -->|yes| Q
  SCHED -->|"id job:slot"| Q["queue jobs"]
  Q --> CONS["consumer: findJob in src/jobs.ts"]
  CONS -->|"job removed from registry"| DROP["warn, ack, drop"]
  CONS --> RUN["runJob: POST actions/workflows/wf/dispatches on ref main, 15 s timeout"]
  RUN -->|"204"| ACK["ack"]
  RUN -->|"not 204, no token, error"| RETRY["retry after 60 s x attempt, up to 5 retries"]
  RETRY --> Q
  RETRY -->|"after 5 retries"| DLQ["queue jobs-dlq"]
  DLQ -->|"job removed from registry"| DROP2["warn, ack, drop"]
  DLQ --> CHK{"later workflow_dispatch run succeeded since the slot?"}
  CHK -->|yes| CLEAR["ack: parked job cleared"]
  CHK -->|no| NEWER{"newer slot of the job older than 1 h, and other parked messages exist?"}
  NEWER -->|yes| CLEAR
  NEWER -->|no| WAIT["retry later 15 min to 6 h; resend to jobs-dlq before 18 h age"]
  WAIT --> DLQ
  DLQ --> HEALTH["GET /healthz returns 200 for a verified empty DLQ and 503 when jobs are parked or metrics are unavailable"]
  HEALTH --> UPT["uptime Worker target jobs-worker, Telegram alert, likely after consecutive failed checks [ต้องยืนยัน: อยู่นอก repo นี้]"]
```

Sources: `src/worker.ts` (`handleScheduled`, `handleRequest`, `handleEnqueue`, `handleQueue`, `runJob`, `handleDeadLetters`, `laterRunSucceeded`, `hasLaterSlot`, `dlqRecheckDelay`, `handleHealth`), `src/jobs.ts` (`JOBS`), `src/cron.ts`, `wrangler.toml`, `README.md`

ข้อเท็จจริงสำคัญจากโค้ด:

- registry ใน `src/jobs.ts` มี 31 งาน ทุกงานเป็น `github_workflow` บน ref `main`; ชนิด `http` (ผ่าน gateway ด้วย `GATEWAY_TOKEN`) มีในโค้ดแต่ยังไม่มีงานใดใช้
- งานที่มี `source: jobs-queue` ส่งเป็น input ให้ workflow แยกพฤติกรรมจาก schedule; workflow ที่ย้ายมา ต้องถอด `schedule:` ของตัวเองออก (กติกาใน `README.md`)
- DLQ ไม่รันงานซ้ำเลย: ตรวจจาก run history ของ workflow เท่านั้น; งานชนิด `http` ถ้ามีในอนาคตจะไม่มี run history จึงไม่ถูกเคลียร์ด้วยหลักฐานการรัน และ consumer จะ re-park สำเนาใหม่ก่อนครบอายุ งานจึงค้างต่อเนื่องจนกว่าจะถูก purge, ถูกแทนที่ด้วย slot ใหม่ตามเงื่อนไข หรือถูกถอดจาก registry
- ตาราง "State" ใน `README.md` (ปรับล่าสุด 2026-11-03/17) ไม่ครบเท่า registry: ไม่มี wiki-pageviews, open-feeds, finance-relay-*, security-signals (ดู G2)

## To-Be บนสาขารีวิว

```mermaid
flowchart TD
  JOBS["jobs"] --> POST["Dispatch to registered GitHub workflow"]
  POST -->|"200 with run ID"| RECEIPT["Save dispatch receipt for this job"]
  POST -->|"Retries exhausted"| DLQ["jobs-dlq"]
  DLQ --> WRITE["Save outstanding interval for this job"]
  WRITE -->|"Storage confirmed"| ACK["ACK queue message"]
  WRITE -->|"Storage unavailable or capture paused"| DLQ
  RECEIPT --> STATE["SQLite Durable Object"]
  WRITE --> STATE
  CRON["Every-minute cron"] --> VERIFY["Verify one due run ID, workflow, and ref"]
  STATE --> VERIFY
  VERIFY -->|"Completed successfully"| RESOLVE["Clear failures covered by that dispatch slot"]
  STATE --> HEALTH["Health checks outstanding jobs and queue backlog"]
  DLQ --> HEALTH
```

สถานะเก็บหนึ่งรายการต่อ job และรักษาสัญญาณเตือนระหว่างพัก capture การย้ายคิว การย้อนรุ่น และการวัดโควตาจริงอยู่ในเกณฑ์ทดสอบ hosted staging [โค้ดสถานะ](../../src/dlq-object.ts) · [แผน rollout](../../README.md#dlq-recovery-and-rollout)

## Gap

| ID | As-Is → To-Be | Status | Owner | Evidence |
|---|---|---|---|---|
| G1 | `GITHUB_DISPATCH_TOKEN` เป็น fine-grained token แบบ all-repo → token จำกัด Actions: write เฉพาะ repo ของงาน | todo | owner | `README.md` "Owner item" |
| G2 | ตาราง State ใน README ยังขาดบางงานใน registry → README ตรงกับ `src/jobs.ts` | todo | claude | `src/jobs.ts`; `README.md` §State |
| G3 | ผูกการกู้คืนกับ run ID ที่ Worker ส่งจริง | review | owner | `src/dlq-object.ts` และ `tests/worker-runtime.test.ts` |
| G4 | จำกัดการตรวจซ้ำตามจำนวนงานและวัดการใช้โควตาช่วง outage | review | owner | `tests/dlq-state.test.ts` และเกณฑ์ hosted staging ใน README |
| G5 | กำหนดขั้นตอน operator recovery สำหรับงาน `http` หากเพิ่มใน registry | decide | owner | `README.md` §DLQ recovery and rollout |

## Open questions

- uptime Worker target `jobs-worker` ตั้งค่าและแจ้ง Telegram จากที่ใด (ไม่อยู่ใน repo นี้)
- `GATEWAY_TOKEN` และงานชนิด `http` ตั้งใจเก็บไว้ใช้ในอนาคตหรือเอาออก
