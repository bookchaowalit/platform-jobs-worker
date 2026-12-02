import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare, Response, type Request } from 'miniflare';
import { unstable_readConfig, type Unstable_Config } from 'wrangler';

const run = promisify(execFile);
const fixtureCredential = 'test-only-jobs-worker';
const workflowPath = '/repos/bookchaowalit/data-lake-pipelines/actions/workflows/jobs-marts.yml';
const workerOrigin = 'http://jobs-worker.test';

test('workerd retries a failed dispatch, parks it, and clears the DLQ after recovery', { timeout: 105_000 }, async (t) => {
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
      maxBatchTimeout: consumer.dead_letter_queue ? 0 : 8,
      maxRetries: consumer.dead_letter_queue ? 1 : consumer.max_retries,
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
