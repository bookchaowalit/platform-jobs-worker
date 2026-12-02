export interface DispatchReceipt {
  slot: number;
  runId: number;
}

export interface DueReceipt extends DispatchReceipt {
  checkAfter: number;
}

export interface DlqState {
  target: string;
  incident: { firstSlot: number; lastSlot: number } | null;
  receipts: DueReceipt[];
  recoveredThrough: number | null;
}

export function currentTargetState(target: string, previous?: DlqState): DlqState {
  if (previous?.target === target) return previous;
  if (previous?.incident) throw new Error('cannot replace an unresolved target');
  return { target, incident: null, receipts: [], recoveredThrough: null };
}

export function observeFailure(state: DlqState, slot: number): DlqState {
  if (state.recoveredThrough !== null && slot <= state.recoveredThrough) return state;
  const incident = state.incident;
  if (incident && incident.firstSlot <= slot && slot <= incident.lastSlot) return state;
  const lastSlot = Math.max(incident?.lastSlot ?? slot, slot);
  return {
    ...state,
    incident: { firstSlot: Math.min(incident?.firstSlot ?? slot, slot), lastSlot },
    receipts: state.receipts.filter((receipt) => receipt.slot >= lastSlot),
  };
}

export function observeDispatch(state: DlqState, receipt: DispatchReceipt, now: number): DlqState {
  if (state.recoveredThrough !== null && receipt.slot <= state.recoveredThrough) return state;
  if (state.receipts.some((tracked) => tracked.runId === receipt.runId)) return state;
  const candidate = { ...receipt, checkAfter: now };
  if (!state.incident) {
    if (state.receipts.some((tracked) => tracked.slot > receipt.slot)) return state;
    return { ...state, receipts: [candidate] };
  }
  if (receipt.slot < state.incident.lastSlot) return state;
  const [watching, latest] = state.receipts;
  if (!watching) return { ...state, receipts: [candidate] };
  if (latest && latest.slot > receipt.slot) return state;
  // Keep watching the first run across later dispatches and retain the newest alternative.
  return { ...state, receipts: [watching, candidate] };
}

export function dueReceipt(state: DlqState, now: number): DueReceipt | null {
  const incident = state.incident;
  if (!incident) return null;
  return state.receipts.filter((receipt) => receipt.slot >= incident.lastSlot && receipt.checkAfter <= now)
    .sort((a, b) => a.checkAfter - b.checkAfter)[0] ?? null;
}

export function observeSuccess(state: DlqState, receipt: DispatchReceipt): DlqState {
  const recoveredThrough = Math.max(state.recoveredThrough ?? receipt.slot, receipt.slot);
  const incident = state.incident && state.incident.lastSlot > recoveredThrough ? state.incident : null;
  const receipts = state.receipts.filter((tracked) => tracked.slot > recoveredThrough);
  return {
    ...state,
    recoveredThrough,
    incident,
    receipts: incident ? receipts : receipts.sort((a, b) => b.slot - a.slot).slice(0, 1),
  };
}
