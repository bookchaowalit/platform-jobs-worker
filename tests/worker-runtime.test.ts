import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare, Response, type Request } from 'miniflare';
import { unstable_readConfig, type Unstable_Config } from 'wrangler';
import { findJob, jobTargetIdentity } from '../src/jobs.js';
import { jobEnvelope, type DlqRecovery, type JobEnvelope } from '../src/worker.js';

const run = promisify(execFile);
const fixtureCredential = 'test-only-jobs-worker';
const workflowPath = '/repos/bookchaowalit/data-lake-pipelines/actions/workflows/jobs-marts.yml';
const workerOrigin = 'http://jobs-worker.test';

async function fixture(t: TestContext, withLegacyRetry: boolean) {
  const bundleDir = await mkdtemp(join(tmpdir(), 'jobs-worker-runtime-'));
  t.after(() => rm(bundleDir, { recursive: true, force: true }));
  await run(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', bundleDir,
  ], { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, timeout: 30_000 });

  const config: Unstable_Config = unstable_readConfig({ config: 'wrangler.toml' });
  assert.ok(config.queues.producers);
  assert.ok(config.queues.consumers);
  const producers = Object.fromEntries(config.queues.producers.map(({ binding, queue }) => {
    assert.ok(queue);
    return [binding, queue];
  }));
  const consumers = Object.fromEntries(config.queues.consumers.map((consumer) => [
    consumer.queue,
    {
      maxBatchSize: consumer.max_batch_size,
      // Keep one real, minute-long retry and leave time to observe the DLQ before its consumer runs.
      maxBatchTimeout: withLegacyRetry && !consumer.dead_letter_queue ? 8 : 0,
      maxRetries: consumer.dead_letter_queue ? Number(withLegacyRetry) : consumer.max_retries,
      deadLetterQueue: consumer.dead_letter_queue,
    },
  ]));
  const worker = {
    modules: true as const,
    modulesRoot: bundleDir,
    scriptPath: join(bundleDir, 'index.js'),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
  };
  return { bundleDir, config, producers, consumers, worker };
}

test('workerd retries a failed dispatch, parks it, and clears the DLQ after recovery', { timeout: 105_000 }, async (t) => {
  const { producers, consumers, worker } = await fixture(t, true);
  const dispatches: { at: number; body: unknown; authorization: string | null }[] = [];
  const historyReads: URL[] = [];
  const unexpectedRequests: string[] = [];
  const dlqBatchResults: string[] = [];
  const log = new class extends Log {
    override logWithLevel(level: LogLevel, message: string): void {
      const result = /^QUEUE jobs-dlq (\d+\/\d+)/.exec(stripVTControlCharacters(message));
      if (result) dlqBatchResults.push(result[1]);
      super.logWithLevel(level, message);
    }
  }(LogLevel.WARN);
  const mf = new Miniflare(convertV4MiniflareOptions({
    log,
    workers: [
      {
        ...worker,
        name: 'queue-runtime',
        bindings: { JOBS_TOKEN: fixtureCredential, GITHUB_DISPATCH_TOKEN: fixtureCredential },
        queueProducers: producers,
        queueConsumers: consumers,
        outboundService: async (request: Request) => {
          const url = new URL(request.url);
          if (url.origin === 'https://api.github.com' && request.method === 'POST' && url.pathname === workflowPath + '/dispatches') {
            dispatches.push({
              at: Date.now(),
              body: await request.json(),
              authorization: request.headers.get('authorization'),
            });
            return new Response(null, { status: 503 });
          }
          if (url.origin === 'https://api.github.com' && request.method === 'GET' && url.pathname === workflowPath + '/runs') {
            historyReads.push(url);
            return Response.json({ total_count: 1 });
          }
          unexpectedRequests.push(`${request.method} ${url.origin}${url.pathname}`);
          return new Response(null, { status: 500 });
        },
      },
    ],
  }));
  try {
    const healthy = await mf.dispatchFetch(workerOrigin + '/healthz');
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { ok: true, dlq_backlog: 0 });

    const unbound = new Miniflare(convertV4MiniflareOptions(worker));
    try {
      const misconfigured = await unbound.dispatchFetch(workerOrigin + '/healthz');
      assert.equal(misconfigured.status, 503);
      assert.deepEqual(await misconfigured.json(), { ok: false, dlq_backlog: null });
    } finally {
      await unbound.dispose();
    }

    const enqueued = await mf.dispatchFetch(workerOrigin + '/enqueue', {
      method: 'POST',
      headers: { authorization: `Bearer ${fixtureCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ job: 'jobs-marts' }),
    });
    assert.equal(enqueued.status, 202);
    assert.match((await enqueued.json() as { id: string }).id, /^jobs-marts:manual:/);

    const deadline = Date.now() + 78_000;
    let sawParked = false;
    while (Date.now() < deadline) {
      const health = await mf.dispatchFetch(workerOrigin + '/healthz');
      const payload = await health.json();
      if (health.status === 503) {
        assert.deepEqual(payload, { ok: false, dlq_backlog: 1 });
        sawParked = true;
      } else {
        assert.equal(health.status, 200);
        assert.deepEqual(payload, { ok: true, dlq_backlog: 0 });
        if (sawParked && dlqBatchResults.length > 0) break;
      }
      await pause(250);
    }
    assert.equal(sawParked, true, 'the failed dispatch was routed to the configured DLQ');
    assert.equal(dispatches.length, 2, 'exactly one initial dispatch and one retry');
    assert.ok(dispatches[1].at - dispatches[0].at >= 59_000, 'the consumer used its retry delay');
    for (const dispatch of dispatches) {
      assert.deepEqual(dispatch.body, { ref: 'main', inputs: { source: 'jobs-queue' } });
      assert.equal(dispatch.authorization, `Bearer ${fixtureCredential}`);
    }
    assert.equal(historyReads.length, 1, 'the DLQ queried recovery without redispatching');
    // Miniflare reports zero pending messages during delivery and while a retry is delayed.
    assert.deepEqual(dlqBatchResults, ['1/1'], 'the broker acknowledged the recovered message');
    assert.equal(historyReads[0].searchParams.get('event'), 'workflow_dispatch');
    assert.equal(historyReads[0].searchParams.get('status'), 'success');
    assert.equal(historyReads[0].searchParams.get('branch'), 'main');
    assert.ok(historyReads[0].searchParams.get('created')?.startsWith('>='));
    assert.deepEqual(unexpectedRequests, []);
    const recovered = await mf.dispatchFetch(workerOrigin + '/healthz');
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { ok: true, dlq_backlog: 0 });
  } finally {
    await mf.dispose();
  }
});

test('workerd persists coalesced DLQ state and cron verifies exact dispatch receipts', { timeout: 30_000 }, async (t) => {
  const { bundleDir, config, consumers, producers, worker } = await fixture(t, false);
  const persisted = join(bundleDir, 'persist');
  assert.equal(config.vars.DLQ_CAPTURE_ENABLED, 'false');
  assert.ok(config.durable_objects.bindings.some((binding) => binding.name === 'DLQ_STATE'
    && binding.class_name === 'JobsDlqState'));
  assert.ok(config.migrations.some((migration) => migration.new_sqlite_classes?.includes('JobsDlqState')));
  const runs = new Map<number, string>();
  const runLookups: number[] = [];
  const dispatchVersions: (string | null)[] = [];
  const primaryAcks: number[] = [];
  const deadLetterAcks: number[] = [];
  const log = new class extends Log {
    override logWithLevel(level: LogLevel, message: string): void {
      const row = /^QUEUE (jobs|jobs-dlq) (\d+)\/(\d+)/.exec(stripVTControlCharacters(message));
      if (row) (row[1] === 'jobs' ? primaryAcks : deadLetterAcks).push(Number(row[2]));
      super.logWithLevel(level, message);
    }
  }(LogLevel.WARN);

  function start(captureEnabled = config.vars.DLQ_CAPTURE_ENABLED): Miniflare {
    return new Miniflare({
      ...convertV4MiniflareOptions({
        ...worker,
        name: 'queue-runtime',
        log,
        bindings: {
          JOBS_TOKEN: fixtureCredential, GITHUB_DISPATCH_TOKEN: fixtureCredential,
          DLQ_STATE_REQUIRED: config.vars.DLQ_STATE_REQUIRED,
          DLQ_CAPTURE_ENABLED: captureEnabled,
        },
        queueProducers: producers,
        queueConsumers: consumers,
        durableObjects: { DLQ_STATE: { className: 'JobsDlqState', useSQLite: true } },
        outboundService: async (request: Request) => {
          const url = new URL(request.url);
          assert.equal(url.origin, 'https://api.github.com');
          const dispatch = /^\/repos\/bookchaowalit\/data-lake-pipelines\/actions\/workflows\/(jobs-marts|news-marts)\.yml\/dispatches$/.exec(url.pathname);
          if (request.method === 'POST' && dispatch) {
            dispatchVersions.push(request.headers.get('x-github-api-version'));
            const id = runs.size + 101;
            runs.set(id, dispatch[1]);
            return Response.json({ workflow_run_id: id });
          }
          const lookup = /^\/repos\/bookchaowalit\/data-lake-pipelines\/actions\/runs\/(\d+)$/.exec(url.pathname);
          if (request.method === 'GET' && lookup) {
            const id = Number(lookup[1]);
            runLookups.push(id);
            const job = runs.get(id);
            assert.ok(job);
            return Response.json({
              id, path: `.github/workflows/${job}.yml@main`, head_branch: 'main',
              event: 'workflow_dispatch', status: 'completed', conclusion: id < 103 ? 'failure' : 'success',
            });
          }
          throw new Error('unexpected fixture request');
        },
      }),
      resourcePersistencePath: persisted,
      unsafeTriggerHandlers: true,
    });
  }

  async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition() && Date.now() < deadline) await pause(40);
    assert.ok(condition(), 'queue recorded the expected ACK count');
  }

  let mf = start('true');
  try {
    const parked = await mf.getQueueProducer<JobEnvelope>('JOBS_DLQ');
    const slot = Date.parse('2026-11-25T08:47:00Z');
    const beforeRestart = ['jobs-marts', 'jobs-marts', 'news-marts', 'jobs-marts'].map((name, index) => {
      const occurredAt = new Date(slot + (index % 2) * 60_000);
      return { body: jobEnvelope(findJob(name)!, `${name}:fixture-${index}`, occurredAt, 'jobs-cron'), contentType: 'json' as const };
    });
    await parked.sendBatch(beforeRestart);
    await until(() => deadLetterAcks.reduce((sum, count) => sum + count, 0) === 4);

    async function expectHealth(unresolved: number): Promise<void> {
      const response = await mf.dispatchFetch(workerOrigin + '/healthz');
      assert.equal(response.status, unresolved ? 503 : 200);
      assert.deepEqual(await response.json(), { ok: unresolved === 0, dlq_backlog: 0, unresolved_jobs: unresolved });
    }

    await expectHealth(2);
    await mf.dispose();
    mf = start();
    await expectHealth(2);
    const namespace = await mf.getDurableObjectNamespace('DLQ_STATE');
    const ledger = namespace.get(namespace.idFromName('jobs')) as unknown as DlqRecovery;
    const target = findJob('jobs-marts')!.target;
    assert.equal(target.kind, 'github_workflow');
    const previousTarget = jobTargetIdentity({ ...target, inputs: { source: 'previous-target-fixture' } });
    await assert.rejects(
      ledger.rememberDispatch('jobs-marts', { slot: Date.now(), runId: 99 }, previousTarget),
      /job target differs/,
    );
    await expectHealth(2);

    for (const [index, name] of ['jobs-marts', 'jobs-marts', 'jobs-marts', 'news-marts'].entries()) {
      const accepted = await mf.dispatchFetch(workerOrigin + '/enqueue', {
        method: 'POST',
        headers: { authorization: `Bearer ${fixtureCredential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ job: name }),
      });
      assert.equal(accepted.status, 202);
      await until(() => primaryAcks.reduce((sum, count) => sum + count, 0) === index + 1);
    }
    for (const [index, unresolved] of [2, 1, 0].entries()) {
      const timer = await mf.dispatchFetch(workerOrigin + '/cdn-cgi/local/scheduled?time=1795478760000');
      const outcome = await timer.text();
      assert.equal(timer.status, 200, outcome);
      assert.deepEqual(runLookups, [101, 103, 104].slice(0, index + 1));
      await expectHealth(unresolved);
    }
    assert.equal(dispatchVersions.length, 4);
    assert.ok(dispatchVersions.every((version) => version === '2026-03-10'));

    await mf.dispose();
    mf = start('true');
    const late = await mf.getQueueProducer<JobEnvelope>('JOBS_DLQ');
    await late.sendBatch(beforeRestart);
    await until(() => deadLetterAcks.reduce((sum, count) => sum + count, 0) === 8);
    await expectHealth(0);
  } finally {
    await mf.dispose();
  }
});
