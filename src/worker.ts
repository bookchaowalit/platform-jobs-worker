// Job queue Worker (ADR-0008 queue plane). Schedulers only enqueue; this Worker's queue consumer
// runs each job's target with retries, and after max_retries the message moves to jobs-dlq.
// The DLQ consumer hands failed slots to durable job state. The cron checks a saved run receipt
// for recovery. When capture is unavailable, the consumer retries and refreshes the parked message
// before queue retention can remove it.

import { findJob, jobsDueAt, jobTargetIdentity, type JobDef } from './jobs.js';
import { GitHubAppError, appConfigured, dropInstallationToken, githubHeaders, githubToken } from './github-app.js';
import type { DispatchReceipt } from './dlq-state.js';

export interface DlqRecovery {
  outstandingCount(): Promise<number>;
  rememberFailure(jobName: string, slot: number, target: string): Promise<void>;
  rememberDispatch(jobName: string, receipt: DispatchReceipt, target: string): Promise<void>;
  recheckDue(): Promise<void>;
}

export interface QueueLike {
  send(body: unknown, options?: { contentType?: 'json'; delaySeconds?: number }): Promise<unknown>;
  metrics?(): Promise<{ backlogCount: number }>;
}

export interface Env {
  JOBS_QUEUE: QueueLike;
  JOBS_DLQ?: QueueLike;
  DLQ_STATE?: { getByName(name: string): DlqRecovery };
  DLQ_STATE_REQUIRED?: string;
  DLQ_CAPTURE_ENABLED?: string;
  JOBS_TOKEN?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  // GitHub App (both set = App installation tokens win over GITHUB_DISPATCH_TOKEN; src/github-app.ts).
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GATEWAY_TOKEN?: string;
  SENTRY_DSN?: string;
}

export interface MessageLike<T> {
  readonly id: string;
  readonly body: T;
  readonly attempts: number;
  readonly timestamp: Date;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface MessageBatchLike<T> {
  readonly queue: string;
  readonly messages: readonly MessageLike<T>[];
}

export const RETRY_DELAY_SECONDS = 60;
// A parked job is checked again after half its age (time since its slot), from 15 min to 6 h, so a
// wide outage that parks hundreds of jobs costs few queue operations (Workers Free: 10,000 a day).
export const DLQ_MIN_RECHECK_SECONDS = 15 * 60;
export const DLQ_MAX_RECHECK_SECONDS = 6 * 3600;
// Queue retention (24 h on Workers Free) or max_retries would silently drop an unresolved job and
// turn /healthz green; a copy whose next recheck would land past this age is sent to jobs-dlq again.
export const DLQ_RESEND_AFTER_MS = 18 * 3600_000;
export const DLQ_QUEUE = 'jobs-dlq';
export const TARGET_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 4 * 1024;
const RECEIPT_API_VERSION = '2026-03-10';

function recoveryState(env: Env): DlqRecovery | undefined {
  const state = env.DLQ_STATE?.getByName('jobs');
  if (!state && env.DLQ_STATE_REQUIRED === 'true') throw new Error('DLQ state binding unavailable');
  return state;
}

function validCount(count: unknown): count is number {
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const reject = (status: number, error: string) => json({ error }, status);

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ADR-0008 envelope. A scheduled run gets a deterministic id (job + slot), so consumers dedupe on it.
export function jobEnvelope(job: JobDef, id: string, occurredAt: Date, producer: string) {
  return {
    id,
    type: `job.${job.name}.requested`,
    version: 1,
    occurred_at: occurredAt.toISOString(),
    producer,
    correlation_id: id,
    causation_id: null,
    data: { job: job.name },
  };
}

export type JobEnvelope = ReturnType<typeof jobEnvelope> & { job_target?: string };

function enqueueJob(env: Env, job: JobDef, id: string, slot: Date, producer: string): Promise<unknown> {
  const message: JobEnvelope = { ...jobEnvelope(job, id, slot, producer), job_target: jobTargetIdentity(job.target) };
  return env.JOBS_QUEUE.send(message, { contentType: 'json' });
}

async function handleEnqueue(request: Request, env: Env): Promise<Response> {
  if (!env.JOBS_TOKEN) return reject(503, 'not_configured');
  const auth = request.headers.get('authorization') ?? '';
  if (!timingSafeEqual(auth, `Bearer ${env.JOBS_TOKEN}`)) return reject(401, 'unauthorized');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return reject(413, 'payload_too_large');
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reject(400, 'invalid_payload');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return reject(400, 'invalid_payload');
  const name = (body as { job?: unknown }).job;
  const job = typeof name === 'string' ? findJob(name) : undefined;
  if (!job) return reject(404, 'unknown_job');
  const id = `${job.name}:manual:${crypto.randomUUID()}`;
  await enqueueJob(env, job, id, new Date(), 'enqueue-api');
  return json({ queued: true, id }, 202);
}

async function handleHealth(env: Env): Promise<Response> {
  let backlog: number | null = null;
  try {
    const count = (await env.JOBS_DLQ?.metrics?.())?.backlogCount;
    if (validCount(count)) backlog = count;
  } catch {
    // Keep the queue count unknown when metrics are unavailable.
  }
  if (!env.DLQ_STATE && env.DLQ_STATE_REQUIRED !== 'true') {
    return json({ ok: backlog === 0, dlq_backlog: backlog }, backlog === 0 ? 200 : 503);
  }
  let unresolved: number | null = null;
  try {
    const count = await recoveryState(env)?.outstandingCount();
    if (validCount(count)) unresolved = count;
  } catch {
    // Keep the durable count unknown when the binding or storage is unavailable.
  }
  const ok = backlog === 0 && unresolved === 0;
  return json({ ok, dlq_backlog: backlog, unresolved_jobs: unresolved }, ok ? 200 : 503);
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/healthz' && request.method === 'GET') return handleHealth(env);
  if (pathname === '/enqueue') {
    if (request.method !== 'POST') return reject(405, 'method_not_allowed');
    return handleEnqueue(request, env);
  }
  return reject(404, 'not_found');
}

// The every-minute trigger: enqueue the jobs whose cron matches this minute (UTC).
export async function handleScheduled(scheduledTime: number, env: Env): Promise<number> {
  const slot = new Date(Math.floor(scheduledTime / 60_000) * 60_000);
  const jobs = jobsDueAt(slot);
  for (const job of jobs) {
    await enqueueJob(env, job, `${job.name}:${slot.toISOString()}`, slot, 'jobs-cron');
  }
  await recoveryState(env)?.recheckDue();
  return jobs.length;
}

// A 401 on an App installation token means it is no longer valid (revoked early): drop it from the
// cache so the retry mints a fresh one. The PAT path is unchanged.
function rejectedToken(res: Response, env: Env, repo: string, token: string): void {
  if (res.status === 401 && appConfigured(env)) dropInstallationToken(env, repo, token);
}

// Returns true when the target accepted the job.
export async function runJob(job: JobDef, message: JobEnvelope, env: Env): Promise<boolean> {
  const target = job.target;
  const identity = jobTargetIdentity(target);
  if (message.job_target !== undefined && message.job_target !== identity) return false;
  if (target.kind === 'github_workflow') {
    const token = await githubToken(env, target.repo);
    if (!token) return false;
    const state = recoveryState(env);
    const headers: Record<string, string> = { ...githubHeaders(token), 'content-type': 'application/json' };
    if (state) headers['x-github-api-version'] = RECEIPT_API_VERSION;
    const res = await fetch(`https://api.github.com/repos/${target.repo}/actions/workflows/${target.workflow}/dispatches`, {
      method: 'POST',
      headers,
      body: JSON.stringify(target.inputs ? { ref: target.ref, inputs: target.inputs } : { ref: target.ref }),
      signal: AbortSignal.timeout(TARGET_TIMEOUT_MS),
    });
    rejectedToken(res, env, target.repo, token);
    if (res.status === 204) return true;
    if (!state || res.status !== 200) return false;
    try {
      const body = (await res.json()) as { workflow_run_id?: unknown } | null;
      const runId = body?.workflow_run_id;
      const slot = Date.parse(message.occurred_at);
      if (validCount(runId) && runId > 0 && Number.isSafeInteger(slot)) {
        await state.rememberDispatch(job.name, { slot, runId }, identity);
      } else {
        console.warn('jobs: accepted dispatch has no usable recovery receipt', job.name);
      }
    } catch {
      console.warn('jobs: accepted dispatch receipt unavailable', job.name);
    }
    // GitHub accepted the dispatch. A lost receipt leaves recovery pending.
    return true;
  }
  const token = env[target.tokenSecret];
  if (!token) return false;
  const { job_target, ...envelope } = message;
  const res = await fetch(target.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': message.id },
    body: JSON.stringify(envelope),
    signal: AbortSignal.timeout(TARGET_TIMEOUT_MS),
  });
  return res.ok;
}

export async function readReceiptStatus(job: JobDef, runId: number, env: Env): Promise<'waiting' | 'succeeded' | 'failed'> {
  const target = job.target;
  if (target.kind !== 'github_workflow') return 'failed';
  const token = await githubToken(env, target.repo);
  if (!token) return 'waiting';
  const response = await fetch(`https://api.github.com/repos/${target.repo}/actions/runs/${runId}`, {
    headers: githubHeaders(token),
    signal: AbortSignal.timeout(TARGET_TIMEOUT_MS),
  });
  rejectedToken(response, env, target.repo, token);
  if (!response.ok) return 'waiting';
  const run = (await response.json()) as {
    id?: unknown; path?: unknown; head_branch?: unknown; event?: unknown; status?: unknown; conclusion?: unknown;
  } | null;
  const matches = run?.id === runId
    && typeof run.path === 'string'
    && run.path.split('@', 1)[0] === `.github/workflows/${target.workflow}`
    && run.head_branch === target.ref
    && run.event === 'workflow_dispatch';
  if (!matches) return 'failed';
  if (run.status !== 'completed') return 'waiting';
  return run.conclusion === 'success' ? 'succeeded' : 'failed';
}

// True when a run of the job's workflow on its ref, created at or after the parked slot, succeeded.
// HTTP jobs have no run history to read and stay parked until an operator clears them.
export async function laterRunSucceeded(job: JobDef, message: JobEnvelope, env: Env): Promise<boolean> {
  const target = job.target;
  if (target.kind !== 'github_workflow') return false;
  if (message.job_target !== undefined && message.job_target !== jobTargetIdentity(target)) return false;
  const slot = new Date(message.occurred_at);
  if (Number.isNaN(slot.getTime())) return false;
  const token = await githubToken(env, target.repo);
  if (!token) return false;
  const url = new URL(`https://api.github.com/repos/${target.repo}/actions/workflows/${target.workflow}/runs`);
  url.searchParams.set('status', 'success');
  url.searchParams.set('branch', target.ref);
  // Only queue-style dispatches prove the Worker's dispatch path works (a workflow may also keep
  // its own GitHub schedule, as monitor-watchdog does).
  url.searchParams.set('event', 'workflow_dispatch');
  url.searchParams.set('created', `>=${slot.toISOString()}`);
  url.searchParams.set('per_page', '1');
  const res = await fetch(url.toString(), {
    method: 'GET',
    headers: githubHeaders(token),
    signal: AbortSignal.timeout(TARGET_TIMEOUT_MS),
  });
  rejectedToken(res, env, target.repo, token);
  if (!res.ok) return false;
  const body = (await res.json()) as { total_count?: unknown };
  return typeof body.total_count === 'number' && body.total_count > 0;
}

export function dlqRecheckDelay(occurredAt: string, now = Date.now()): number {
  const slot = Date.parse(occurredAt);
  if (Number.isNaN(slot)) return DLQ_MAX_RECHECK_SECONDS;
  const half = Math.floor((now - slot) / 2000);
  return Math.min(DLQ_MAX_RECHECK_SECONDS, Math.max(DLQ_MIN_RECHECK_SECONDS, half));
}

// A GitHubAppError message carries only an HTTP status and owner/repo (never a key or token), so
// it is safe to log; other errors stay unlogged as before.
function logAppError(queue: string, err: unknown): void {
  if (err instanceof GitHubAppError) console.warn(`${queue}: ${err.message}`);
}

async function handleDeadLetters(batch: MessageBatchLike<JobEnvelope>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const name = message.body?.data?.job;
    const job = typeof name === 'string' ? findJob(name) : undefined;
    if (!job) {
      console.warn('jobs-dlq: unknown job dropped', message.id);
      message.ack();
      continue;
    }
    let canAck = false;
    try {
      const state = recoveryState(env);
      if (state) {
        if (env.DLQ_CAPTURE_ENABLED === 'true') {
          const slot = Date.parse(message.body.occurred_at);
          if (!Number.isSafeInteger(slot)) throw new Error('missing DLQ slot time');
          await state.rememberFailure(job.name, slot, message.body.job_target ?? jobTargetIdentity(job.target));
          canAck = true;
        }
      } else if (await laterRunSucceeded(job, message.body, env)) {
        console.log('jobs-dlq: cleared, a later run succeeded', message.body.id);
        canAck = true;
      }
    } catch (err) {
      logAppError('jobs-dlq', err);
    }
    if (canAck) {
      message.ack();
      continue;
    }
    const delaySeconds = dlqRecheckDelay(message.body.occurred_at);
    // Retry only when the next delivery still lands before 18 h of this copy's age (6 h of slack
    // to the 24 h retention); otherwise re-park a fresh copy now.
    if (Date.now() - message.timestamp.getTime() + delaySeconds * 1000 < DLQ_RESEND_AFTER_MS) {
      message.retry({ delaySeconds });
      continue;
    }
    try {
      if (!env.JOBS_DLQ) throw new Error('JOBS_DLQ not bound');
      await env.JOBS_DLQ.send(message.body, { contentType: 'json', delaySeconds });
      message.ack();
    } catch {
      // Keep the old copy and try the re-park again soon; it still has hours of retention.
      message.retry({ delaySeconds: DLQ_MIN_RECHECK_SECONDS });
    }
  }
}

export async function handleQueue(batch: MessageBatchLike<JobEnvelope>, env: Env): Promise<void> {
  if (batch.queue === DLQ_QUEUE) return handleDeadLetters(batch, env);
  for (const message of batch.messages) {
    const name = message.body?.data?.job;
    const job = typeof name === 'string' ? findJob(name) : undefined;
    if (!job) {
      // Removed from the registry after it was queued: nothing to run.
      console.warn('jobs: unknown job dropped', message.id);
      message.ack();
      continue;
    }
    let ok = false;
    try {
      ok = await runJob(job, message.body, env);
    } catch (err) {
      logAppError('jobs', err);
      ok = false;
    }
    if (ok) message.ack();
    else message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
  }
}
