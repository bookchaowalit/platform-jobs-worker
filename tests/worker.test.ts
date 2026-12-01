import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { parseCron } from '../src/cron.js';
import { JOBS } from '../src/jobs.js';
import { DLQ_LATER_SLOT_GRACE_MS, DLQ_MAX_RECHECK_SECONDS, hasLaterSlot, DLQ_MIN_RECHECK_SECONDS, DLQ_RESEND_AFTER_MS, dlqRecheckDelay, handleQueue, handleRequest, handleScheduled, jobEnvelope, type Env, type JobEnvelope, type MessageLike } from '../src/worker.js';

// Test-only fixtures; not real credentials.
const jobsCredential = ['fixture', 'jobs', 'value'].join('-');
const dispatchCredential = ['fixture', 'dispatch', 'value'].join('-');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function makeEnv(extra: Partial<Env> = {}) {
  const sent: JobEnvelope[] = [];
  const env: Env = {
    JOBS_QUEUE: { async send(body) { sent.push(body as JobEnvelope); return null; } },
    JOBS_TOKEN: jobsCredential,
    GITHUB_DISPATCH_TOKEN: dispatchCredential,
    ...extra,
  };
  return { env, sent };
}

function enqueue(body: unknown, credential = jobsCredential) {
  return new Request('https://jobs.example.com/enqueue', {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function message(body: JobEnvelope, attempts = 1, timestamp = new Date()) {
  const state = { acked: false, retryDelay: undefined as number | undefined };
  const m: MessageLike<JobEnvelope> = {
    id: 'm1', body, attempts, timestamp,
    ack() { state.acked = true; },
    retry(options) { state.retryDelay = options?.delaySeconds ?? 0; },
  };
  return { m, state };
}

test('schedules the ten finance outbox relays hourly at :36-:45 (SPEC-005)', () => {
  const cells = ['budgets', 'accounts', 'transactions', 'cash-flow', 'reconciliations', 'business-assets', 'investments', 'liabilities', 'subscriptions', 'tax'];
  cells.forEach((cell, n) => {
    const job = JOBS.find((j) => j.name === `finance-relay-${cell}`);
    assert.ok(job, cell);
    assert.equal(job.cron, `${36 + n} * * * *`);
    assert.deepEqual(job.target, { kind: 'github_workflow', repo: `bookchaowalit/finance-${cell}-api`, workflow: 'relay-outbox.yml', ref: 'main', inputs: { source: 'jobs-queue' } });
  });
});

const marts = JOBS.find((j) => j.name === 'jobs-marts')!;

test('the Worker has one every-minute trigger and every registry cron parses', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.deepEqual(JSON.parse(/crons = (\[.*\])/.exec(toml)![1]), ['* * * * *']);
  for (const job of JOBS) if (job.cron) assert.ok(parseCron(job.cron), `${job.name}: ${job.cron}`);
  assert.equal(new Set(JOBS.map((j) => j.name)).size, JOBS.length, 'job names are unique');
});

test('a minute tick enqueues only the jobs due then, with a deterministic id per slot', async () => {
  const { env, sent } = makeEnv();
  const slot = Date.UTC(2026, 10, 3, 14, 47, 12); // seconds are dropped from the slot
  assert.equal(await handleScheduled(slot, env), 1);
  assert.equal(sent[0].id, 'jobs-marts:2026-11-03T14:47:00.000Z');
  assert.equal(sent[0].type, 'job.jobs-marts.requested');
  assert.equal(sent[0].producer, 'jobs-cron');
  assert.equal(await handleScheduled(Date.UTC(2026, 10, 3, 14, 48), env), 0);
  // Monday 2026-11-02 02:30 UTC: two weekly jobs share the slot.
  sent.length = 0;
  assert.equal(await handleScheduled(Date.UTC(2026, 10, 2, 2, 30), env), 2);
  assert.deepEqual(sent.map((m) => m.data.job).sort(), ['data-lake-cloud-contract', 'mcp-catalog-refresh']);
  // security-signals runs every 15 min at :07/:22/:37/:52.
  sent.length = 0;
  assert.equal(await handleScheduled(Date.UTC(2026, 10, 3, 14, 52), env), 1);
  assert.equal(sent[0].data.job, 'security-signals');
  // The uptime watchdog at :49 and the posture monitor every 6 h at :23 (moved off GitHub schedules).
  sent.length = 0;
  assert.equal(await handleScheduled(Date.UTC(2026, 10, 3, 14, 49), env), 1);
  assert.equal(sent[0].data.job, 'monitor-watchdog');
  sent.length = 0;
  assert.equal(await handleScheduled(Date.UTC(2026, 10, 3, 18, 23), env), 1);
  assert.equal(sent[0].data.job, 'posture-monitor');
});

test('/enqueue needs the bearer credential and a registered job', async () => {
  const { env, sent } = makeEnv();
  assert.equal((await handleRequest(enqueue({ job: 'jobs-marts' }, 'wrong'), env)).status, 401);
  assert.equal((await handleRequest(enqueue({ job: 'https://evil.example.com' }), env)).status, 404);
  const ok = await handleRequest(enqueue({ job: 'jobs-marts' }), env);
  assert.equal(ok.status, 202);
  assert.equal(sent.length, 1);
  assert.match(sent[0].id, /^jobs-marts:manual:/);
  for (const bad of [null, [], 'jobs-marts', 7]) {
    assert.equal((await handleRequest(enqueue(bad), env)).status, 400, `rejects ${JSON.stringify(bad)}`);
  }
  const off = makeEnv({ JOBS_TOKEN: undefined });
  assert.equal((await handleRequest(enqueue({ job: 'jobs-marts' }), off.env)).status, 503);
});

test('consumer dispatches the GitHub workflow and acks on 204', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(null, { status: 204 }); }) as typeof fetch;
  const { env } = makeEnv();
  const { m, state } = message(jobEnvelope(marts, 'jobs-marts:x', new Date(), 'test'));
  await handleQueue({ queue: 'jobs', messages: [m] }, env);
  assert.equal(state.acked, true);
  assert.equal(calls[0].url, 'https://api.github.com/repos/bookchaowalit/data-lake-pipelines/actions/workflows/jobs-marts.yml/dispatches');
  assert.deepEqual(JSON.parse(calls[0].init.body as string), { ref: 'main', inputs: { source: 'jobs-queue' } });
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, `Bearer ${dispatchCredential}`);
  assert.ok(calls[0].init.signal instanceof AbortSignal, 'dispatch is bounded by a timeout');
});

test('consumer retries with growing delay on failure, a missing credential, or a network error', async () => {
  globalThis.fetch = (async () => new Response('no', { status: 422 })) as typeof fetch;
  const failed = message(jobEnvelope(marts, 'a', new Date(), 'test'), 2);
  await handleQueue({ queue: 'jobs', messages: [failed.m] }, makeEnv().env);
  assert.equal(failed.state.acked, false);
  assert.equal(failed.state.retryDelay, 120);

  const noCredential = message(jobEnvelope(marts, 'b', new Date(), 'test'));
  await handleQueue({ queue: 'jobs', messages: [noCredential.m] }, makeEnv({ GITHUB_DISPATCH_TOKEN: undefined }).env);
  assert.equal(noCredential.state.retryDelay, 60);

  globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
  const offline = message(jobEnvelope(marts, 'c', new Date(), 'test'), 3);
  await handleQueue({ queue: 'jobs', messages: [offline.m] }, makeEnv().env);
  assert.equal(offline.state.retryDelay, 180);
});

test('consumer acks a job that is no longer registered', async () => {
  const body = { ...jobEnvelope(marts, 'd', new Date(), 'test'), data: { job: 'removed-job' } };
  const { m, state } = message(body);
  await handleQueue({ queue: 'jobs', messages: [m] }, makeEnv().env);
  assert.equal(state.acked, true);
});

test('/healthz answers 503 when the DLQ holds parked jobs', async () => {
  const healthy = makeEnv({ JOBS_DLQ: { async send() { return null; }, async metrics() { return { backlogCount: 0 }; } } });
  const ok = await handleRequest(new Request('https://jobs.example.com/healthz'), healthy.env);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, dlq_backlog: 0 });
  const parked = makeEnv({ JOBS_DLQ: { async send() { return null; }, async metrics() { return { backlogCount: 2 }; } } });
  const bad = await handleRequest(new Request('https://jobs.example.com/healthz'), parked.env);
  assert.equal(bad.status, 503);
  assert.deepEqual(await bad.json(), { ok: false, dlq_backlog: 2 });
});

test('/healthz answers 503 when the DLQ backlog is unknown', async (t) => {
  const queue = { async send() { return null; } };
  const cases: [string, Env['JOBS_DLQ']][] = [
    ['missing binding', undefined],
    ['missing metrics method', queue],
    ['metrics error', { ...queue, async metrics() { throw new Error('synthetic upstream error'); } }],
    ['missing backlog count', { ...queue, async metrics() { return {} as { backlogCount: number }; } }],
    ['invalid backlog count', { ...queue, async metrics() { return { backlogCount: -1 }; } }],
  ];
  for (const [label, binding] of cases) {
    await t.test(label, async () => {
      const { env } = makeEnv({ JOBS_DLQ: binding });
      const response = await handleRequest(new Request('https://jobs.example.com/healthz'), env);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, dlq_backlog: null });
    });
  }
});

// jobs-dlq consumer: a parked job clears itself once a later run of the same job has succeeded.
test('DLQ consumer acks a parked job once a later run of the same workflow succeeded', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Response.json({ total_count: 1, workflow_runs: [{ id: 1 }] });
  }) as typeof fetch;
  const slot = new Date('2026-11-25T15:45:00.000Z');
  const { m, state } = message(jobEnvelope(marts, 'jobs-marts:2026-11-25T15:45:00.000Z', slot, 'jobs-cron'), 1);
  await handleQueue({ queue: 'jobs-dlq', messages: [m] }, makeEnv().env);
  assert.equal(state.acked, true);
  assert.equal(calls.length, 1, 'only reads runs, never dispatches again');
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/repos/bookchaowalit/data-lake-pipelines/actions/workflows/jobs-marts.yml/runs');
  assert.equal(url.searchParams.get('status'), 'success');
  assert.equal(url.searchParams.get('branch'), 'main');
  assert.equal(url.searchParams.get('event'), 'workflow_dispatch', 'a GitHub schedule run is no proof the queue dispatch works');
  assert.equal(url.searchParams.get('created'), '>=2026-11-25T15:45:00.000Z');
  assert.equal(calls[0].init.method ?? 'GET', 'GET');
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, `Bearer ${dispatchCredential}`);
  assert.ok(calls[0].init.signal instanceof AbortSignal, 'the runs read is bounded by a timeout');
});

test('DLQ consumer keeps a parked job (delayed recheck) until a later run succeeds', async () => {
  globalThis.fetch = (async () => Response.json({ total_count: 0, workflow_runs: [] })) as typeof fetch;
  const none = message(jobEnvelope(marts, 'e', new Date(), 'jobs-cron'), 4);
  await handleQueue({ queue: 'jobs-dlq', messages: [none.m] }, makeEnv().env);
  assert.equal(none.state.acked, false);
  assert.equal(none.state.retryDelay, DLQ_MIN_RECHECK_SECONDS);

  globalThis.fetch = (async () => new Response('forbidden', { status: 403 })) as typeof fetch;
  const denied = message(jobEnvelope(marts, 'f', new Date(), 'jobs-cron'));
  await handleQueue({ queue: 'jobs-dlq', messages: [denied.m] }, makeEnv().env);
  assert.equal(denied.state.acked, false);
  assert.equal(denied.state.retryDelay, DLQ_MIN_RECHECK_SECONDS);

  globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
  const offline = message(jobEnvelope(marts, 'g', new Date(), 'jobs-cron'));
  await handleQueue({ queue: 'jobs-dlq', messages: [offline.m] }, makeEnv().env);
  assert.equal(offline.state.acked, false);

  let fetched = false;
  globalThis.fetch = (async () => { fetched = true; return Response.json({ total_count: 1 }); }) as typeof fetch;
  const noCredential = message(jobEnvelope(marts, 'h', new Date(), 'jobs-cron'));
  await handleQueue({ queue: 'jobs-dlq', messages: [noCredential.m] }, makeEnv({ GITHUB_DISPATCH_TOKEN: undefined }).env);
  assert.equal(noCredential.state.acked, false);
  assert.equal(fetched, false);

  globalThis.fetch = (async () => Response.json({ total_count: 1 })) as typeof fetch;
  const badSlot = message({ ...jobEnvelope(marts, 'i', new Date(), 'jobs-cron'), occurred_at: 'not-a-date' });
  await handleQueue({ queue: 'jobs-dlq', messages: [badSlot.m] }, makeEnv().env);
  assert.equal(badSlot.state.acked, false, 'no slot time, no proof of a later run');
});

test('DLQ consumer never dispatches and drops a job that is no longer registered', async () => {
  let fetched = false;
  globalThis.fetch = (async () => { fetched = true; return new Response(null, { status: 204 }); }) as typeof fetch;
  const body = { ...jobEnvelope(marts, 'j', new Date(), 'jobs-cron'), data: { job: 'removed-job' } };
  const { m, state } = message(body);
  await handleQueue({ queue: 'jobs-dlq', messages: [m] }, makeEnv().env);
  assert.equal(state.acked, true);
  assert.equal(fetched, false);
});

test('wrangler.toml consumes jobs-dlq with the recheck consumer', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const consumers = toml.split('[[queues.consumers]]').slice(1);
  const dlq = consumers.find((block) => /^queue = "jobs-dlq"$/m.test(block));
  assert.ok(dlq, 'jobs-dlq has a consumer');
  assert.doesNotMatch(dlq, /dead_letter_queue/, 'no DLQ of the DLQ');
  assert.match(dlq, /max_retries = 100/);
});

test('DLQ recheck delay grows with the age of the parked slot, 15 min to 6 h', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(dlqRecheckDelay(ago(10 * 60_000), now), DLQ_MIN_RECHECK_SECONDS);
  assert.equal(dlqRecheckDelay(ago(4 * 3600_000), now), 2 * 3600);
  assert.equal(dlqRecheckDelay(ago(3 * 86400_000), now), DLQ_MAX_RECHECK_SECONDS);
  assert.equal(dlqRecheckDelay('not-a-date', now), DLQ_MAX_RECHECK_SECONDS);
});

test('DLQ consumer re-parks an unresolved job before queue retention can drop it', async () => {
  globalThis.fetch = (async () => Response.json({ total_count: 0 })) as typeof fetch;
  const resent: { body: unknown; options: unknown }[] = [];
  const env = makeEnv({ JOBS_DLQ: { async send(body, options) { resent.push({ body, options }); return null; } } }).env;
  // A slot 30 min old has no newer scheduled slot past the grace period, so only age matters.
  const recent = new Date(Date.now() - 30 * 60_000);
  const body = jobEnvelope(marts, `jobs-marts:${recent.toISOString()}`, recent, 'jobs-cron');
  const old = message(body, 9, new Date(Date.now() - DLQ_RESEND_AFTER_MS - 1));
  await handleQueue({ queue: 'jobs-dlq', messages: [old.m] }, env);
  assert.equal(old.state.acked, true, 'the old copy goes only after the new one is queued');
  assert.equal(resent.length, 1);
  assert.deepEqual(resent[0].body, body);
  assert.deepEqual(resent[0].options, { contentType: 'json', delaySeconds: DLQ_MIN_RECHECK_SECONDS });

  const nearing = message(body, 5, new Date(Date.now() - DLQ_RESEND_AFTER_MS + 5 * 60_000));
  await handleQueue({ queue: 'jobs-dlq', messages: [nearing.m] }, env);
  assert.equal(nearing.state.acked, true, 'the next recheck would land past 18 h, so re-park now');
  assert.equal(resent.length, 2);

  const fresh = message(body, 2, new Date());
  await handleQueue({ queue: 'jobs-dlq', messages: [fresh.m] }, env);
  assert.equal(resent.length, 2, 'a young copy is only retried');
  assert.equal(fresh.state.retryDelay, DLQ_MIN_RECHECK_SECONDS);

  const failing = makeEnv({ JOBS_DLQ: { async send() { throw new Error('queue down'); } } }).env;
  const stuck = message(body, 9, new Date(Date.now() - DLQ_RESEND_AFTER_MS - 1));
  await handleQueue({ queue: 'jobs-dlq', messages: [stuck.m] }, failing);
  assert.equal(stuck.state.acked, false, 'keeps the old copy when the re-park fails');
  assert.equal(stuck.state.retryDelay, DLQ_MIN_RECHECK_SECONDS);
});

test('hasLaterSlot finds a newer scheduled slot that is past the grace period', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  // jobs-marts runs at :47 every 2 h.
  assert.equal(hasLaterSlot(marts, new Date('2026-11-26T08:47:00Z'), now), true, '10:47 is past and over 1 h old');
  assert.equal(hasLaterSlot(marts, new Date('2026-11-26T10:47:00Z'), now), false, 'no later slot yet');
  assert.equal(hasLaterSlot(marts, new Date('2026-11-26T08:47:00Z'), Date.parse('2026-11-26T11:00:00Z')), false, '10:47 is still inside the grace period');
  const weekly = JOBS.find((j) => j.name === 'polyglot-bench')!;
  assert.equal(hasLaterSlot(weekly, new Date('2026-11-23T02:00:00Z'), now), false, 'next weekly slot is days away');
  assert.equal(hasLaterSlot(weekly, new Date('2026-11-02T02:00:00Z'), now), true, 'an older weekly slot has a newer one');
  assert.equal(hasLaterSlot({ name: 'manual-only', target: marts.target }, new Date('2026-11-01T00:00:00Z'), now), false, 'no cron, no later slot');
  assert.ok(DLQ_LATER_SLOT_GRACE_MS >= 3600_000);
});

test('DLQ consumer drops a parked slot once a newer scheduled slot is past (it carries the alert)', async () => {
  let fetched = 0;
  globalThis.fetch = (async () => { fetched++; return Response.json({ total_count: 0 }); }) as typeof fetch;
  const slot = new Date(Date.now() - 6 * 3600_000);
  slot.setUTCMinutes(47, 0, 0);
  const body = jobEnvelope(marts, `jobs-marts:${slot.toISOString()}`, slot, 'jobs-cron');
  const dlq = (backlogCount: number | Error) => ({
    async send() { return null; },
    async metrics() { if (backlogCount instanceof Error) throw backlogCount; return { backlogCount }; },
  });
  const { m, state } = message(body, 3);
  await handleQueue({ queue: 'jobs-dlq', messages: [m] }, makeEnv({ JOBS_DLQ: dlq(3) }).env);
  assert.equal(state.acked, true, 'other parked messages keep /healthz at 503');
  assert.equal(state.retryDelay, undefined);

  // The last parked message is never dropped on the schedule alone: a stopped cron or a stuck
  // `jobs` queue would otherwise turn /healthz green without any run.
  const alone = message(body, 3);
  await handleQueue({ queue: 'jobs-dlq', messages: [alone.m] }, makeEnv({ JOBS_DLQ: dlq(1) }).env);
  assert.equal(alone.state.acked, false);
  assert.ok((alone.state.retryDelay ?? 0) >= 2 * 3600, "rechecked by age as usual");
  const unknown = message(body, 3);
  await handleQueue({ queue: 'jobs-dlq', messages: [unknown.m] }, makeEnv({ JOBS_DLQ: dlq(new Error('metrics down')) }).env);
  assert.equal(unknown.state.acked, false, 'no backlog reading, no drop');
});
