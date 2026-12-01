# platform-jobs-worker product contract

## Users and outcome

`bookchaowalit` operates the `solo-empire-jobs` Cloudflare Worker for Solo Empire service owners and authorized automation. A scheduled or manual request for a registered job goes through a queue with retries. Operators can see dispatch failures that reach the dead-letter queue through the uptime monitor. Target repositories own the work, completion checks and downstream data. [Job registry](src/jobs.ts) · [Worker configuration](wrangler.toml) · [Operator guide](README.md)

## Interfaces

| Interface | Contract |
| --- | --- |
| UTC scheduler | A single every-minute trigger looks up matching jobs in the checked-in registry and enqueues them with a deterministic ID based on job name and slot. The registry declares each job's schedule, target, ref and any inputs. [Registry](src/jobs.ts) · [Cron matcher](src/cron.ts) · [Scheduler tests](tests/worker.test.ts) |
| `POST /enqueue` | Requires `Authorization: Bearer <JOBS_TOKEN>` and `{"job":"<name>"}`. Responds with `202` and an ID when the request is queued, `401` for invalid authorization, `404` for an unknown job and `503` when the credential is unset. Callers can select a registered name only. [Request handler](src/worker.ts) · [Enqueue tests](tests/worker.test.ts) |
| `jobs` queue | Consumes the versioned `job.<name>.requested` envelope. For GitHub workflows, `204` acknowledges dispatch acceptance. An HTTP target configured in the registry uses a bearer token and the message ID as `idempotency-key`, with `2xx` acknowledging acceptance. The current registry contains GitHub workflow targets. Failed dispatch attempts retry after 60 seconds multiplied by the attempt number. The queue allows five retries before routing to `jobs-dlq`. [Queue handler](src/worker.ts) · [Queue configuration](wrangler.toml) · [Dispatch tests](tests/worker.test.ts) |
| `jobs-dlq` and `GET /healthz` | The dead-letter consumer checks for a successful `workflow_dispatch` for the same workflow and ref at or after the parked slot. It rechecks and re-parks unresolved messages before queue retention can remove them. An older slot can be acknowledged when a newer slot is at least an hour old and other messages remain parked. The health endpoint returns `200` when the backlog is confirmed empty, `503` with the count when the backlog is positive, and `503` with `dlq_backlog: null` when the count is unavailable. [Dead-letter handler](src/worker.ts) · [Dead-letter and health tests](tests/worker.test.ts) |

## Operational boundaries and verification

- The Worker acknowledges GitHub's acceptance of a dispatch. Target repositories track execution success. Multiple attempts can dispatch the same workflow, and a successful manual **Run workflow** can satisfy the dead-letter check because GitHub records it as `workflow_dispatch`. A burst of dispatch failures can exhaust the shared queue quota. [Dispatch code](src/worker.ts) · [Known limits](README.md#state-2026-11-03)
- When both GitHub App settings are present, the Worker uses installation tokens restricted to the target repository with Actions write and Metadata read permissions. Otherwise it uses `GITHUB_DISPATCH_TOKEN`. Optional Sentry reporting removes request and user data from error events. [App credential tests](tests/github-app.test.ts) · [Sentry tests](tests/sentry.test.ts)
- `npm test` verifies registry and cron matching, permitted enqueue requests, dispatch and retry behavior, dead-letter handling, token scoping and error scrubbing with local fixtures. CI also type-checks and bundles the Worker with a dry run. Deployment is a separate manual Wrangler operation. [Test scripts](package.json) · [CI workflow](.github/workflows/ci.yml)
