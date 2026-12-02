# platform-jobs-worker product contract

## Users and outcome

`bookchaowalit` operates the `solo-empire-jobs` Cloudflare Worker for Solo Empire service owners and authorized automation. A scheduled or manual request for a registered job goes through a queue with retries. Operators can see dispatch failures that reach the dead-letter queue through the uptime monitor. Target repositories own the work, completion checks and downstream data. [Job registry](src/jobs.ts) · [Worker configuration](wrangler.toml) · [Operator guide](README.md)

## Interfaces

| Interface | Contract |
| --- | --- |
| UTC scheduler | A single every-minute trigger looks up matching jobs in the checked-in registry and enqueues them with a deterministic ID based on job name and slot. The registry declares each job's schedule, target, ref and any inputs. [Registry](src/jobs.ts) · [Cron matcher](src/cron.ts) · [Scheduler tests](tests/worker.test.ts) |
| `POST /enqueue` | Requires `Authorization: Bearer <JOBS_TOKEN>` and `{"job":"<name>"}`. Responds with `202` and an ID when the request is queued, `401` for invalid authorization, `404` for an unknown job and `503` when the credential is unset. Callers can select a registered name only. [Request handler](src/worker.ts) · [Enqueue tests](tests/worker.test.ts) |
| `jobs` queue | Consumes the versioned `job.<name>.requested` envelope. For GitHub workflows, `200` acknowledges acceptance and provides the run ID for recovery. A legacy `204` acknowledges acceptance without a run ID. An HTTP target configured in the registry uses a bearer token and the message ID as `idempotency-key`, with `2xx` acknowledging acceptance. The current registry contains GitHub workflow targets. Failed dispatch attempts retry after 60 seconds multiplied by the attempt number. The queue allows five retries before routing to `jobs-dlq`. [Queue handler](src/worker.ts) · [Queue configuration](wrangler.toml) · [Dispatch tests](tests/worker.test.ts) |
| `jobs-dlq` and `GET /healthz` | The dead-letter consumer saves outstanding state by job before acknowledging the message. It retries deliveries when storage is unavailable. Cron verifies the recorded GitHub run ID, workflow and ref before clearing any incident. The health endpoint returns `200` when `dlq_backlog` and `unresolved_jobs` are both zero and `503` when either is positive or unknown. [Queue handler](src/worker.ts) · [Durable state](src/dlq-object.ts) · [Runtime test](tests/worker-runtime.test.ts) |

## Operational boundaries and verification

- The Worker records dispatch acceptance and uses verified run completion for incident recovery. Job retries can cause repeated dispatch. Target repositories own workflow completion checks and backfill of missed scheduled work. [Dispatch code](src/worker.ts) · [Rollout and capacity](README.md#dlq-recovery-and-rollout)
- When both GitHub App settings are present, the Worker uses installation tokens restricted to the target repository with Actions write and Metadata read permissions. Otherwise it uses `GITHUB_DISPATCH_TOKEN`. Optional Sentry reporting removes request and user data from error events. [App credential tests](tests/github-app.test.ts) · [Sentry tests](tests/sentry.test.ts)
- `npm test` verifies registry and cron matching, permitted enqueue requests, dispatch and retry behavior, dead-letter handling, token scoping and error scrubbing with local fixtures. CI also type-checks and bundles the Worker with a dry run. Deployment is a separate manual Wrangler operation. [Test scripts](package.json) · [CI workflow](.github/workflows/ci.yml)
