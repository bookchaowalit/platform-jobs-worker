import { DurableObject } from 'cloudflare:workers';
import {
  currentTargetState, dueReceipt, observeDispatch, observeFailure, observeSuccess,
  type DispatchReceipt, type DlqState, type DueReceipt,
} from './dlq-state.js';
import { findJob, jobTargetIdentity, type JobDef } from './jobs.js';
import { readReceiptStatus, type DlqRecovery, type Env } from './worker.js';

const RECHECK_MS = 5 * 60_000;

export class JobsDlqState extends DurableObject<Env> implements DlqRecovery {
  async outstandingCount(): Promise<number> {
    return [...this.ctx.storage.kv.list<DlqState>()].filter(([, state]) => state.incident !== null).length;
  }

  async #update(jobName: string, target: string, update: (state: DlqState) => DlqState): Promise<void> {
    const job = findJob(jobName);
    if (!job || jobTargetIdentity(job.target) !== target) throw new Error('job target differs from the registry');
    const { storage } = this.ctx;
    const previous = storage.kv.get<DlqState>(jobName);
    const next = update(currentTargetState(target, previous));
    if (next !== previous) storage.kv.put(jobName, next);
    await storage.sync();
  }

  async rememberFailure(jobName: string, slot: number, target: string): Promise<void> {
    if (!Number.isSafeInteger(slot)) throw new Error('invalid failure slot');
    await this.#update(jobName, target, (state) => observeFailure(state, slot));
  }

  async rememberDispatch(jobName: string, receipt: DispatchReceipt, target: string): Promise<void> {
    if (!Number.isSafeInteger(receipt.slot) || !Number.isSafeInteger(receipt.runId) || receipt.runId <= 0) {
      throw new Error('invalid workflow receipt');
    }
    await this.#update(jobName, target, (state) => observeDispatch(state, receipt, Date.now()));
  }

  async recheckDue(): Promise<void> {
    const now = Date.now();
    const { storage } = this.ctx;
    let candidate: { job: JobDef; state: DlqState; receipt: DueReceipt } | undefined;
    for (const [name, state] of storage.kv.list<DlqState>()) {
      const receipt = dueReceipt(state, now);
      if (!receipt || (candidate && receipt.checkAfter >= candidate.receipt.checkAfter)) continue;
      const job = findJob(name);
      if (job && state.target === jobTargetIdentity(job.target)) candidate = { job, state, receipt };
    }
    if (!candidate) return;

    const { job, state, receipt } = candidate;
    // Advance the due time before yielding so concurrent cron deliveries cannot claim this run.
    storage.kv.put(job.name, {
      ...state,
      receipts: state.receipts.map((tracked) => tracked.runId === receipt.runId
        ? { ...tracked, checkAfter: now + RECHECK_MS }
        : tracked),
    });
    await storage.sync();
    let status: Awaited<ReturnType<typeof readReceiptStatus>>;
    try {
      status = await readReceiptStatus(job, receipt.runId, this.env);
    } catch {
      console.warn('jobs-dlq: recovery lookup unavailable', job.name);
      return;
    }
    if (status === 'waiting') return;
    const current = storage.kv.get<DlqState>(job.name);
    if (current?.target !== state.target) return;
    const next = status === 'succeeded'
      ? observeSuccess(current, receipt)
      : { ...current, receipts: current.receipts.filter((tracked) => tracked.runId !== receipt.runId) };
    storage.kv.put(job.name, next);
    await storage.sync();
  }
}
