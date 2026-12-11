# jobs-worker (`solo-empire-jobs`)

Cloudflare Worker for the ADR-0008 **queue plane**
(`architecture-docs:docs/architecture/decisions/ADR-0008-messaging-queue-and-event-broker.md`).
Schedulers only enqueue; this Worker's queue consumer runs the job with retries and parks a job
that keeps failing in a dead-letter queue.

```
Cloudflare cron ─┐                                      ┌─ github_workflow → workflow_dispatch
POST /enqueue ───┴─► queue `jobs` ─► consumer (retry) ──┤
                                         │              └─ http → target via gateway (bearer)
                                         └─ after 5 retries ─► `jobs-dlq` ─► outstanding state per job
                                                                                  └─ /healthz 503 ─► uptime alert
```

## Behavior

| Route / handler | Behavior |
|---|---|
| `scheduled` | The every-minute cron enqueues jobs due in UTC with ID `<job>:<slot ISO time>`. It also checks at most one due recovery receipt. |
| `POST /enqueue` | Bearer `JOBS_TOKEN`; body `{"job":"<name>"}`. Only jobs in the registry are accepted (`404 unknown_job`), so it can never call an arbitrary URL. `202 {"queued":true,"id":...}`. |
| `queue` (`jobs`) | Dispatches each job target with its configured inputs. The Worker stores GitHub's run ID from a `200` response for recovery. A legacy `204` is accepted without a receipt. HTTP targets receive the envelope and its `idempotency-key` and are acknowledged on 2xx. Failed deliveries retry at 60 s × attempt and move to `jobs-dlq` after five retries. |
| `queue` (`jobs-dlq`) | Stores the first and latest observed failure slots for each job in the SQLite-backed `DLQ_STATE` Durable Object, then acknowledges the message. A storage outage or paused capture keeps deliveries on the queue retry path. A registered HTTP job requires operator recovery. |
| `GET /healthz` | Returns `200` when both `dlq_backlog` and `unresolved_jobs` are zero. A nonzero or unavailable count returns `503`. A `null` count identifies the unavailable source. The uptime Worker uses this status for Telegram alerts. |

Message body = ADR-0008 envelope: `{id,type:"job.<name>.requested",version,occurred_at,producer,correlation_id,causation_id,data:{job}}`.

## Add a job

1. Add a `JobDef` to `src/jobs.ts` (name, optional UTC `cron`, target). No `wrangler.toml` change: the every-minute trigger covers every cron.
2. Check the target first: a dispatch to a ref that does not exist must answer `422 No ref found` (token can dispatch; nothing runs). `Cannot trigger ... disabled workflow` = leave it out.
3. Read the workflow for `github.event_name` checks: a dispatch is not a `schedule` event. Give it an input (as `jobs-marts` has `source: jobs-queue`) when the behavior differs.
4. Replace the workflow's `schedule:` with a comment naming the job, in the same change.

## GitHub credentials

`github_workflow` jobs (dispatch, and the `jobs-dlq` run lookup) authenticate one of two ways:

| Worker secrets set | Token used |
|---|---|
| `GITHUB_APP_ID` **and** `GITHUB_APP_PRIVATE_KEY` | GitHub App installation token (wins over the PAT) |
| neither (or only one of them) | `GITHUB_DISPATCH_TOKEN` (PAT), unchanged behaviour |

With the App (`src/github-app.ts`), the Worker signs an RS256 App JWT with WebCrypto
(`iat` now−60 s, `exp` now+540 s, `iss` = App id), finds the installation for the job repo's owner
(`GET /orgs/{owner}/installation`, then `GET /users/{owner}/installation`), and mints a token with
`POST /app/installations/{id}/access_tokens` down-scoped to **that one repository** and
`permissions: {actions: write, metadata: read}`. Installation ids and tokens are cached in module
scope; a token is re-minted once less than 5 minutes of its hour remain. Both caches belong to the
configured App: a new `GITHUB_APP_ID` or key (a secret update can keep the same isolate) gets a new
cache, and a call still running for the old App writes only to the old one. A `401` on a dispatch
or run read drops that token, so the retry mints a new one.

- `GITHUB_APP_PRIVATE_KEY` must be **PKCS#8** (`-----BEGIN PRIVATE KEY-----`): WebCrypto cannot import
  PKCS#1. GitHub hands out PKCS#1 (`BEGIN RSA PRIVATE KEY`); convert it once with
  `openssl pkcs8 -topk8 -nocrypt -in app.pem -out app.pkcs8.pem`. Literal `\n` sequences are read as newlines.
- The App must be installed for **every repository** in the job registry (see the checklist below), with Actions: write.
- Errors log as `jobs: GitHub App token mint failed for <owner/repo> (HTTP <status>)` (or the
  installation lookup for `<owner>`); the key, JWT and tokens are never logged. The job retries as
  before and parks in `jobs-dlq` after 5 tries.
- A cold isolate costs up to 3 extra subrequests per owner (org lookup, user lookup, mint), well
  under the 50-per-invocation limit for a batch.

### Activation checklist

The App wins over the PAT and there is no per-repository fallback: a repository the App cannot
mint for retries until its job parks in `jobs-dlq`. So, before `GITHUB_APP_ID` is set:

1. List every target repository: `grep -o "gh('[^']*'" src/jobs.ts | sort -u` (all under
   `bookchaowalit/` today; `gh()` adds the owner).
2. Confirm the App is installed on each owner, and, if the installation uses **Only select
   repositories**, that **every** repository from step 1 is selected. The App's repository
   permissions must include **Actions: Read and write** (Metadata: read comes with it).
3. Store `GITHUB_APP_ID` and the PKCS#8 key in Infisical.
4. Set the key first, as the whole PEM file on stdin:
   `npx wrangler secret put GITHUB_APP_PRIVATE_KEY < app.pkcs8.pem`. Do not paste the PEM at the
   interactive prompt: the first newline submits it and only the `BEGIN PRIVATE KEY` line is stored.
   With only the key set, the Worker still uses the PAT.
5. Set the id last: `npx wrangler secret put GITHUB_APP_ID`. From now on the App is used.
6. Smoke: `POST /enqueue` one job per owner, check each run starts (`workflow_dispatch`), and watch
   `wrangler tail` for `GitHub App ... failed` lines over the next scheduled hour; `/healthz` stays `200`.
7. Only after a clean day: `npx wrangler secret delete GITHUB_DISPATCH_TOKEN`, then revoke the PAT.

To back out while the PAT is still set: `npx wrangler secret delete GITHUB_APP_ID` (the Worker
falls back to `GITHUB_DISPATCH_TOKEN` at once).

### Rolling back to a Worker without App support

A Worker version older than this change only reads `GITHUB_DISPATCH_TOKEN`. After step 7 that PAT
is gone, so a plain rollback dispatches nothing and every GitHub job parks. Before rolling back:

1. Create a working PAT (fine-grained, Actions: write on the job repositories), store it in
   Infisical `/jobs`, and set it: `npx wrangler secret put GITHUB_DISPATCH_TOKEN`.
2. Delete the App secrets: `npx wrangler secret delete GITHUB_APP_ID` and
   `npx wrangler secret delete GITHUB_APP_PRIVATE_KEY` (with them gone, this version already runs
   on the PAT, so step 1 is proven before the rollback).
3. Check one `POST /enqueue` dispatch works, then roll back (`npx wrangler rollback`, minding the
   `jobs-dlq` note under State). If the rolled-back version does not see the new PAT, redeploy
   that older commit with `npx wrangler deploy` instead, so it runs with the current secrets.

## Local checks

```bash
npm ci
npm test
npm run typecheck
```

The tests run the Wrangler dry-run bundle on local workerd with fixture credentials and queues.
The queue tests exercise retry, transfer from the DLQ to SQLite, recovery after a process restart,
and cron verification of the GitHub run ID.

## DLQ recovery and rollout

The state has one record per registered job and tracks an in-progress run and the latest alternative.
Queue messages and state updates include the configured target identity. A recovery check uses the
saved GitHub run ID and verifies the workflow, ref, event, and conclusion. A successful run can cover failure slots up
through its own dispatch slot. Late deliveries that it covers preserve the resolved state. A
target change with an open incident preserves the original incident for operator review.
This records delivery incidents. Downstream owners handle backfill for missed scheduled work.

A dispatch that GitHub accepted without a usable receipt is acknowledged on the primary queue.
The incident remains outstanding until a later verified dispatch covers it. When the ledger write
fails, a DLQ delivery remains on the existing retry path. The consumer re-parks a copy before the
next retry would pass 18 hours of its age.

Before rollout, exercise the jobs-dlq-state-v1 SQLite migration on a hosted staging worker
with separate queues and a staging GitHub workflow. Keep `DLQ_STATE_REQUIRED` set to `true`.
The configuration starts with `DLQ_CAPTURE_ENABLED=false` and keeps both health sources and
receipt checks active. Verify the alert with queued and persisted work across the deployed versions,
then enable capture with `DLQ_CAPTURE_ENABLED=true`
and verify the original DLQ delivery is acknowledged and its job stays visible until recovery.
Pause capture again while an incident is open and verify that its health signal stays visible.
Any rollback release must keep reading the same Durable Object until its incidents are resolved.

The five-day schedule fixture peaks at 594 slots per UTC day. The scheduled workload models
6,534 Queue operations on that day when SQLite accepts each failed delivery on its first DLQ
read. Compare actual queue and Durable Object usage against the account allocation during
staging. Include persistent storage failure, an outage across all scheduled jobs, and workflow
recovery on the selected staging target.

## State (2026-11-03)

Deployed with the Infisical `/cloudflare` token: queues `jobs` and `jobs-dlq`, one cron trigger
`* * * * *`, secrets `JOBS_TOKEN` and `GITHUB_DISPATCH_TOKEN` (both in Infisical `/jobs`).
Watched by the uptime Worker as `jobs-worker`.

| Job | Cron (UTC) | Workflow | Moved |
|---|---|---|---|
| `jobs-marts` | `47 */2 * * *` | data-lake-pipelines `jobs-marts.yml` (input `source=jobs-queue`) | 2026-11-03 |
| `news-marts` | `35 */2 * * *` | data-lake-pipelines `news-marts.yml` (input `source=jobs-queue`) | 2026-11-09 |
| `sales-marts` | `20 * * * *` | data-lake-pipelines `sales-marts.yml` (input `source=jobs-queue`) | 2026-11-09 |
| `github-activity` | `10 3 * * *` | data-lake-pipelines `github-activity.yml` | 2026-11-12 (new) |
| `hf-trending` | `40 3 * * *` | data-lake-pipelines `hf-trending.yml` | 2026-11-12 (new) |
| `career-job-capture` | `17 */6 * * *` | career-job-scraper `scheduled-capture.yml` | 2026-11-03 |
| `org-hub-sync` | `0 2 * * *` | platform-ops-cli `org-hub-sync.yml` | 2026-11-03 |
| `data-lake-cloud-contract` | `30 2 * * 1` | data-lake-pipelines | 2026-11-03 |
| `free-cloud-e2e` | `17 3 * * 1` | data-lake-pipelines | 2026-11-03 |
| `polyglot-bench` | `0 2 * * 1` | devtools-polyglot-benchmark `bench.yml` | 2026-11-03 |
| `mcp-catalog-refresh` | `30 2 * * 1` | bookchaowalit-empire (solo-empire until 2026-11-12) | 2026-11-03 |
| `event-sink` | `5 * * * *` | data-lake-pipelines `event-sink.yml` (input `source=jobs-queue`) | 2026-11-04 |
| `posture-monitor` | `23 */6 * * *` | platform-posture-monitor `posture.yml` | 2026-11-17 |
| `monitor-watchdog` | `49 * * * *` | platform-uptime-worker `watchdog.yml` (its `:17` schedule stays) | 2026-11-17 (added) |
| `knowledge-relay` | `55 * * * *` | platform-knowledge-api `relay-outbox.yml` (input `source=jobs-queue`) | 2026-11-04 |
| `intake-relay` | `53 * * * *` | platform-intake-api `relay-outbox.yml` (input `source=jobs-queue`) | 2026-11-04 |
| `event-notifier` | `58 * * * *` | platform-event-notifier `notify.yml` (input `source=jobs-queue`) | 2026-11-04 |
| `vuln-digest` | `17 1 * * *` | platform-vuln-digest `digest.yml` (new, no inputs) | 2026-11-04 |
| `ai-fallback-watch` | `12 * * * *` | platform-ai-gateway-api `fallback-watch.yml` (input `source=jobs-queue`) | 2026-11-29 (new) |
| `ai-fallback-probe` | `42 1 * * 1` | platform-ai-gateway-api `fallback-probe.yml` (input `source=jobs-queue`) | 2026-11-29 (new) |

Kept on the GitHub cron on purpose: life-dashboard-web `autopilot.yml` (a dispatch skips the
`AUTOPILOT_ENABLED` gate and defaults to dry-run) and platform-ops-cli `ci-runner-failover.yml`
(a dispatch defaults to dry-run; it is the CI runner fallback). a2n-api `source-watch.yml` is a
disabled workflow.

Smoke: `/enqueue jobs-marts` → `202` → run 41678398137 (`workflow_dispatch`, `source=jobs-queue`)
completed `success`; unknown job `404`, no bearer `401`; `/healthz` `200` with `dlq_backlog: 0`.

`GITHUB_DISPATCH_TOKEN` is the existing all-repo fine-grained token (`REGISTRY_EXPORT_GITHUB_TOKEN`).
Owner item (2026-11-28): replace it with the GitHub App (see [GitHub credentials](#github-credentials)); the code path is ready and falls back to this token until the App secrets are set.

The queue-only version grouped incidents through workflow run history and retained parked
messages for rechecks. See [DLQ recovery and rollout](#dlq-recovery-and-rollout) for preserving
incidents during the SQLite migration and subsequent rollback.
