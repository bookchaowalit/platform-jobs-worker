export interface DispatchReceipt {
  slot: number;
  runId: number;
}

export interface DlqState {
  target: string;
  incident: { firstSlot: number; lastSlot: number } | null;
  receipt: DispatchReceipt | null;
  recoveredThrough: number | null;
  checkAfter: number;
}

export function currentTargetState(target: string, previous?: DlqState): DlqState {
  if (previous?.target === target) return previous;
  if (previous?.incident) throw new Error('cannot replace an unresolved target');
  return { target, incident: null, receipt: null, recoveredThrough: null, checkAfter: 0 };
}

export function observeFailure(state: DlqState, slot: number): DlqState {
  if (state.recoveredThrough !== null && slot <= state.recoveredThrough) return state;
  const incident = state.incident;
  if (incident && incident.firstSlot <= slot && slot <= incident.lastSlot) return state;
  return {
    ...state,
    incident: {
      firstSlot: Math.min(incident?.firstSlot ?? slot, slot),
      lastSlot: Math.max(incident?.lastSlot ?? slot, slot),
    },
  };
}

export function observeDispatch(state: DlqState, receipt: DispatchReceipt, now: number): DlqState {
  if (state.recoveredThrough !== null && receipt.slot <= state.recoveredThrough) return state;
  const previous = state.receipt;
  if (previous && (previous.slot > receipt.slot || previous.runId === receipt.runId)) return state;
  return { ...state, receipt, checkAfter: now };
}

export function dueReceipt(state: DlqState, now: number): DispatchReceipt | null {
  if (!state.incident || !state.receipt || state.checkAfter > now) return null;
  return state.receipt.slot >= state.incident.lastSlot ? state.receipt : null;
}

export function observeSuccess(state: DlqState, receipt: DispatchReceipt): DlqState {
  const recoveredThrough = Math.max(state.recoveredThrough ?? receipt.slot, receipt.slot);
  return {
    ...state,
    recoveredThrough,
    incident: state.incident && state.incident.lastSlot > recoveredThrough ? state.incident : null,
  };
}
