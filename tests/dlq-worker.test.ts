import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { findJob, jobTargetIdentity } from '../src/jobs.js';
import {
  handleQueue, handleRequest, handleScheduled, jobEnvelope,
  type DlqRecovery, type Env, type JobEnvelope, type MessageLike,
} from '../src/worker.js';
import * as worker from '../src/worker.js';

const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = (async () => { throw new Error('unexpected fixture fetch'); }) as typeof fetch; });
afterEach(() => { globalThis.fetch = originalFetch; });

const fixture = 'jobs-fixture';
const job = findJob('jobs-marts')!;
const slot = new Date('2026-12-02T04:47:00Z');

function env(state: Partial<DlqRecovery> = {}): Env {
  return {
    GITHUB_DISPATCH_TOKEN: fixture,
    JOBS_QUEUE: { async send() {} },
    JOBS_DLQ: { async send() {}, async metrics() { return { backlogCount: 0 }; } },
    DLQ_STATE_REQUIRED: 'true',
    DLQ_CAPTURE_ENABLED: 'true',
    DLQ_STATE: {
      getByName: () => ({
        async outstandingCount() { return 0; },
        async rememberFailure() {},
        async rememberDispatch() {},
        async recheckDue() {},
        ...state,
      }),
    },
  };
}

function message() {
  const actions: string[] = [];
  const value: MessageLike<JobEnvelope> = {
    body: jobEnvelope(job, 'jobs-marts:fixture', slot, 'jobs-cron'),
    id: 'fixture-id',
    timestamp: new Date(),
    attempts: 1,
    ack() { actions.push('ack'); },
    retry() { actions.push('retry'); },
  };
  return { actions, value };
}

test('a DLQ delivery is acknowledged only after the outstanding state is committed', async () => {
  const { actions, value } = message();
  let complete!: () => void;
  const saving = new Promise<void>((resolve) => { complete = resolve; });
  const settings = env({
    async rememberFailure(name, failedAt, target) {
      assert.equal(name, job.name);
      assert.equal(failedAt, slot.getTime());
      assert.equal(target, jobTargetIdentity(job.target));
      actions.push('saving');
      await saving;
      actions.push('saved');
    },
  });
  const delivery = handleQueue({ queue: 'jobs-dlq', messages: [value] }, settings);
  assert.deepEqual(actions, ['saving']);
  complete();
  await delivery;
  assert.deepEqual(actions, ['saving', 'saved', 'ack']);

  const failed = message();
  await handleQueue({ queue: 'jobs-dlq', messages: [failed.value] }, env({
    async rememberFailure() { throw new Error('fixture storage failure'); },
  }));
  assert.deepEqual(failed.actions, ['retry']);
});

test('health stays degraded for persisted incidents and for unavailable state', async () => {
  const request = new Request('https://jobs.example.test/healthz');
  const outstanding = await handleRequest(request, env({ async outstandingCount() { return 1; } }));
  assert.equal(outstanding.status, 503);
  assert.deepEqual(await outstanding.json(), { ok: false, dlq_backlog: 0, unresolved_jobs: 1 });
  const unavailable = await handleRequest(request, env({ async outstandingCount() { throw new Error('offline'); } }));
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { ok: false, dlq_backlog: 0, unresolved_jobs: null });
  const missing = await handleRequest(request, { ...env(), DLQ_STATE: undefined });
  assert.equal(missing.status, 503);
});

test('pausing capture retains the durable health signal and keeps new failed deliveries parked', async () => {
  let saved = 0;
  const settings: Env = {
    ...env({
      async outstandingCount() { return 1; },
      async rememberFailure() { saved++; },
    }),
    DLQ_CAPTURE_ENABLED: 'false',
  };
  const { actions, value } = message();
  await handleQueue({ queue: 'jobs-dlq', messages: [value] }, settings);
  assert.equal(saved, 0);
  assert.deepEqual(actions, ['retry']);
  const health = await handleRequest(new Request('https://jobs.example.test/healthz'), settings);
  assert.equal(health.status, 503);
  assert.deepEqual(await health.json(), { ok: false, dlq_backlog: 0, unresolved_jobs: 1 });
});

test('dispatch records the exact run receipt and tolerates the legacy accepted response', async () => {
  const recorded: unknown[] = [];
  const settings = env({ async rememberDispatch(name, receipt, target) { recorded.push([name, receipt, target]); } });
  globalThis.fetch = (async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('x-github-api-version'), '2026-03-10');
    return Response.json({ workflow_run_id: 1234, run_url: 'https://example.test/ignored' });
  }) as typeof fetch;
  const delivered = message();
  await handleQueue({ queue: 'jobs', messages: [delivered.value] }, settings);
  assert.deepEqual(recorded, [[job.name, { slot: slot.getTime(), runId: 1234 }, jobTargetIdentity(job.target)]]);
  assert.deepEqual(delivered.actions, ['ack']);

  globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
  const accepted = message();
  await handleQueue({ queue: 'jobs', messages: [accepted.value] }, settings);
  assert.equal(recorded.length, 1);
  assert.deepEqual(accepted.actions, ['ack']);
});

test('a failed receipt save leaves the incident outstanding without repeating an accepted dispatch', async () => {
  globalThis.fetch = (async () => Response.json({ workflow_run_id: 1234 })) as typeof fetch;
  const delivered = message();
  await handleQueue({ queue: 'jobs', messages: [delivered.value] }, env({
    async rememberDispatch() { throw new Error('fixture storage failure'); },
  }));
  assert.deepEqual(delivered.actions, ['ack']);
});

test('checks the exact run ID, workflow, ref, event, status, and conclusion', async () => {
  const valid = {
    id: 1234, path: '.github/workflows/jobs-marts.yml@main', head_branch: 'main',
    event: 'workflow_dispatch', status: 'completed', conclusion: 'success',
  };
  for (const mismatch of [
    { id: 1235 }, { path: '.github/workflows/news-marts.yml' }, { head_branch: 'other' },
    { event: 'schedule' }, { status: 'in_progress' }, { conclusion: 'failure' },
  ]) {
    globalThis.fetch = (async () => Response.json({ ...valid, ...mismatch })) as typeof fetch;
    assert.notEqual(await worker.readReceiptStatus(job, 1234, env()), 'succeeded');
  }
  globalThis.fetch = (async (url) => {
    assert.equal(url, 'https://api.github.com/repos/bookchaowalit/data-lake-pipelines/actions/runs/1234');
    return Response.json(valid);
  }) as typeof fetch;
  assert.equal(await worker.readReceiptStatus(job, 1234, env()), 'succeeded');
});

test('uses the existing cron tick to check one due recovery', async () => {
  let checks = 0;
  const queued = await handleScheduled(slot.getTime(), env({ async recheckDue() { checks++; } }));
  assert.equal(queued, 1);
  assert.equal(checks, 1);
});

test('a delayed delivery for a previous target stays out of the new workflow', async () => {
  const { actions, value } = message();
  value.body.job_target = 'prior-workflow-identity';
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
  await handleQueue({ queue: 'jobs', messages: [value] }, env());
  assert.deepEqual(actions, ['retry']);
  let target: string | undefined;
  await handleQueue({ queue: 'jobs-dlq', messages: [value] }, env({
    async rememberFailure(_name, _slot, identity) { target = identity; throw new Error('mismatch'); },
  }));
  assert.equal(target, 'prior-workflow-identity');
  assert.deepEqual(actions, ['retry', 'retry']);
});

test('the queue target stamp preserves the HTTP target envelope', async () => {
  const http = {
    name: 'http-fixture',
    target: { kind: 'http', url: 'https://jobs.example.test/task', tokenSecret: 'GATEWAY_TOKEN' },
  } as const;
  const envelope = jobEnvelope(http, 'http-fixture:id', slot, 'jobs-cron');
  globalThis.fetch = (async (url, init) => {
    assert.equal(url, http.target.url);
    assert.deepEqual(JSON.parse(String(init?.body)), envelope);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const stamped = { ...envelope, job_target: jobTargetIdentity(http.target) };
  assert.equal(await worker.runJob(http, stamped, { ...env(), GATEWAY_TOKEN: fixture }), true);
});
