# jobs-worker (`solo-empire-jobs`)

Cloudflare Worker for the ADR-0008 **queue plane**
(`architecture-docs:docs/architecture/decisions/ADR-0008-messaging-queue-and-event-broker.md`).
Schedulers only enqueue; this Worker's queue consumer runs the job with retries and parks a job
that keeps failing in a dead-letter queue.

```
Cloudflare cron ─┐                                      ┌─ github_workflow → workflow_dispatch
POST /enqueue ───┴─► queue `jobs` ─► consumer (retry) ──┤
                                         │              └─ http → target via gateway (bearer)
                                         └─ after 5 retries ─► `jobs-dlq` ─► /healthz 503 ─► uptime alert
                                                                 └─ cleared once a later run succeeded
```

## Behavior

| Route / handler | Behavior |
|---|---|
| `scheduled` | One every-minute trigger (Workers Free allows 5 cron triggers per account). Each minute, `src/cron.ts` matches every job's own UTC cron and enqueues the due jobs. Message id = `<job>:<slot ISO time>`. |
| `POST /enqueue` | Bearer `JOBS_TOKEN`; body `{"job":"<name>"}`. Only jobs in the registry are accepted (`404 unknown_job`), so it can never call an arbitrary URL. `202 {"queued":true,"id":...}`. |
| `queue` (`jobs`) | Runs the job target. `github_workflow`: `POST /repos/{repo}/actions/workflows/{wf}/dispatches` with the job's `inputs`, ack on `204`. `http`: POST the envelope with a bearer and `idempotency-key`, ack on 2xx. Otherwise retry after 60 s × attempt; after 5 retries → `jobs-dlq`. |
| `queue` (`jobs-dlq`) | Never runs a job again. On arrival, then after half the parked slot's age (15 min to 6 h), it reads the workflow's runs (`event=workflow_dispatch`, `status=success`, the job's `ref`, `created>=` the slot; a workflow's own GitHub schedule is no proof the queue dispatch works) and acks the message once one exists, so the alert clears by itself. A parked slot is also dropped once a newer scheduled slot of the same job is over 1 h old: that slot was either dispatched (the path works again) or is parked itself and carries the alert, so each failing job keeps about an hour of slots, not one per slot. It is dropped only while `jobs-dlq` holds other messages: the last parked message never goes on the schedule alone (a stopped cron or stuck `jobs` queue would turn `/healthz` green). Until then it stays parked; a copy whose next recheck would land past 18 h of age is sent to `jobs-dlq` again before queue retention (24 h on Workers Free) can drop it, so `/healthz` never turns green on an unresolved job. An `http` job has no run history and stays until purged or superseded; a job no longer in the registry is dropped. |
| `GET /healthz` | Returns `200 {"ok":true,"dlq_backlog":0}` when the dead-letter queue is empty. Returns `503` with `ok:false` and the count when `jobs-dlq` holds messages, or with `dlq_backlog:null` when the count is unavailable. The uptime Worker (`jobs-worker` target) uses this status for Telegram alerts. |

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

Rollback: to a version older than the `jobs-dlq` consumer, first `npx wrangler queues consumer remove jobs-dlq solo-empire-jobs` (keeps the queue and its messages; the old code would otherwise run parked jobs again), then `npx wrangler rollback`, then restore the `schedule:` blocks named in the table.

Known gap: GitHub records a manual **Run workflow** as `workflow_dispatch` too, and the dispatch API returns no run id to match, so a successful manual run clears a parked job even if the Worker's dispatch is still broken. The alert comes back when the job's next scheduled slot fails and parks again (up to a week for a weekly job).

Known gap: a wide outage that parks every scheduled job (~540 a day) can still exhaust the Workers Free Queues quota (10,000 operations a day, shared with `jobs`): the `jobs` retries alone cost about as much. The DLQ rechecks back off to 6 h to keep their share small.
