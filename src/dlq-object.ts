import { DurableObject } from 'cloudflare:workers';
import {
  currentTargetState, dueReceipt, observeDispatch, observeFailure, observeSuccess,
  type DispatchReceipt, type DlqState,
} from './dlq-state.js';
import { findJob, type JobTarget } from './jobs.js';
import { runReceiptSucceeded, type DlqRecovery, type Env } from './worker.js';

const RECHECK_MS = 5 * 60_000;

function targetIdentity(target: JobTarget): string {
  return JSON.stringify(target.kind === 'github_workflow'
    ? [target.kind, target.repo, target.workflow, target.ref, Object.entries(target.inputs ?? {}).sort()]
    : [target.kind, target.url, target.tokenSecret]);
}

export class JobsDlqState extends DurableObject<Env> implements DlqRecovery {
  async outstandingCount(): Promise<number> {
    return [...this.ctx.storage.kv.list<DlqState>()].filter(([, state]) => state.incident !== null).length;
  }

  async #update(jobName: string, update: (state: DlqState) => DlqState): Promise<void> {
    const job = findJob(jobName);
    if (!job) throw new Error('job is missing from the registry');
    const { storage } = this.ctx;
    const previous = storage.kv.get<DlqState>(jobName);
    const next = update(currentTargetState(targetIdentity(job.target), previous));
    if (next !== previous) storage.kv.put(jobName, next);
    await storage.sync();
  }

  async rememberFailure(jobName: string, slot: number): Promise<void> {
    if (!Number.isSafeInteger(slot)) throw new Error('invalid failure slot');
    await this.#update(jobName, (state) => observeFailure(state, slot));
  }

  async rememberDispatch(jobName: string, receipt: DispatchReceipt): Promise<void> {
    if (!Number.isSafeInteger(receipt.slot) || !Number.isSafeInteger(receipt.runId) || receipt.runId <= 0) {
      throw new Error('invalid workflow receipt');
    }
    await this.#update(jobName, (state) => observeDispatch(state, receipt, Date.now()));
  }

  async recheckDue(): Promise<void> {
    const now = Date.now();
    const { storage } = this.ctx;
    const entries = [...storage.kv.list<DlqState>()].sort((a, b) => a[1].checkAfter - b[1].checkAfter);
    for (const [name, state] of entries) {
      const receipt = dueReceipt(state, now);
      if (!receipt) continue;
      const job = findJob(name);
      if (!job || state.target !== targetIdentity(job.target)) continue;
      // Advance the due time before yielding so concurrent cron deliveries cannot claim this run.
      storage.kv.put(name, { ...state, checkAfter: now + RECHECK_MS });
      await storage.sync();
      let succeeded = false;
      try {
        succeeded = await runReceiptSucceeded(job, receipt.runId, this.env);
      } catch {
        console.warn('jobs-dlq: recovery lookup unavailable', name);
      }
      if (succeeded) {
        const current = storage.kv.get<DlqState>(name);
        if (current?.target === state.target) {
          storage.kv.put(name, observeSuccess(current, receipt));
          await storage.sync();
        }
      }
      return;
    }
  }
}
