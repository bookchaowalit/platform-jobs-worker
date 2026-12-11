import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  currentTargetState, dueReceipt, observeDispatch, observeFailure, observeSuccess, type DlqState,
} from '../src/dlq-state.js';
import { jobsDueAt } from '../src/jobs.js';

const target = 'data-lake-pipelines/jobs-marts@main';

test('coalesces repeated and out-of-order failures into one outstanding interval', () => {
  let state = currentTargetState(target);
  for (const slot of [300, 100, 200, 300]) state = observeFailure(state, slot);
  assert.deepEqual(state.incident, { firstSlot: 100, lastSlot: 300 });
  assert.equal(dueReceipt(state, 1000), null);
});

test('requires a receipt for a slot that covers the latest outstanding failure', () => {
  let state = observeFailure(currentTargetState(target), 200);
  state = observeDispatch(state, { slot: 100, runId: 1 }, 1000);
  assert.equal(dueReceipt(state, 1000), null);
  const current = { slot: 300, runId: 2 };
  state = observeDispatch(state, current, 1000);
  state = observeDispatch(state, { slot: 200, runId: 3 }, 1100);
  assert.equal(dueReceipt(state, 1100)?.runId, current.runId);
  assert.equal(dueReceipt({ ...state, receipts: [{ ...current, checkAfter: 1200 }] }, 1199), null);
});

test('keeps a running receipt available while newer slots dispatch', () => {
  let state = observeFailure(currentTargetState(target), 100);
  const running = { slot: 200, runId: 1 };
  state = observeDispatch(state, running, 1000);
  state = observeDispatch(state, { slot: 300, runId: 2 }, 1100);
  state = observeDispatch(state, { slot: 400, runId: 3 }, 1200);
  assert.equal(dueReceipt(state, 1300)?.runId, running.runId);
  assert.deepEqual(state.receipts.map(({ runId }) => runId), [1, 3]);
  assert.equal(observeSuccess(state, running).incident, null);
});

test('a successful receipt covers late failures without clearing a newer outstanding slot', () => {
  const receipt = { slot: 200, runId: 1 };
  let state = observeDispatch(observeFailure(currentTargetState(target), 100), receipt, 1000);
  state = observeFailure(state, 300);
  state = observeSuccess(state, receipt);
  assert.equal(state.recoveredThrough, 200);
  assert.equal(state.incident?.lastSlot, 300);
  const newer = { slot: 350, runId: 2 };
  state = observeSuccess(observeDispatch(state, newer, 1100), newer);
  assert.equal(state.incident, null);
  assert.equal(observeFailure(state, 300), state);
  assert.equal(observeFailure(state, 400).incident?.lastSlot, 400);
});

test('keeps a pending incident tied to its original target during a target change', () => {
  const replacement = 'data-lake-pipelines/jobs-marts@release';
  assert.throws(() => currentTargetState(replacement, observeFailure(currentTargetState(target), 100)), /unresolved target/);
  const settled = observeSuccess(currentTargetState(target), { slot: 100, runId: 1 });
  assert.equal(currentTargetState(replacement, settled).recoveredThrough, null);
});

test('bounds a five-day outage to one record per scheduled job', () => {
  const minute = 60000;
  const start = Date.parse('2026-11-23T00:00:00Z');
  const incidents = new Map<string, DlqState>();
  const dailySlots = [0, 0, 0, 0, 0];
  for (let tick = 0; tick < 5 * 1440; tick++) {
    const slot = start + tick * minute;
    for (const job of jobsDueAt(new Date(slot))) {
      incidents.set(job.name, observeFailure(currentTargetState(job.name, incidents.get(job.name)), slot));
      dailySlots[Math.floor(tick / 1440)]++;
    }
  }
  assert.deepEqual(dailySlots, [594, 589, 589, 589, 589]);
  assert.equal(incidents.size, 34);
  assert.equal([...incidents.values()].filter((state) => dueReceipt(state, start + 5 * 1440 * minute)).length, 0);
  // One primary write, six delivery attempts, removal, and DLQ write/read/removal.
  assert.equal(Math.max(...dailySlots) * 11, 6534);
});
