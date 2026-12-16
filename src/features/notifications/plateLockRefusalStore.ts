'use client';

/**
 * A refusal is a moment, not a condition: the same plate can refuse twice in a row
 * and each refusal has to restart the notice's timer. The counter makes repeats
 * distinguishable, which a plate id alone is not.
 */
export type PlateLockRefusal = {
  plateId: string | null;
  count: number;
};

export const INITIAL_PLATE_LOCK_REFUSAL: PlateLockRefusal = { plateId: null, count: 0 };

let state: PlateLockRefusal = INITIAL_PLATE_LOCK_REFUSAL;

const listeners = new Set<() => void>();

export function subscribeToPlateLockRefusals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPlateLockRefusalSnapshot(): PlateLockRefusal {
  return state;
}

/** Stable reference, so the hydration pass agrees with the server render. */
export function getPlateLockRefusalServerSnapshot(): PlateLockRefusal {
  return INITIAL_PLATE_LOCK_REFUSAL;
}

/**
 * Records that a locked plate refused an operation. A refusal is not always about
 * the plate being worked on — a row for another plate, or a drag landing on a
 * locked one — so the plate reports itself; `null` means the active one.
 */
export function publishPlateLockRefusal(plateId?: string): void {
  state = { plateId: plateId ?? null, count: state.count + 1 };
  listeners.forEach((listener) => listener());
}

/** Test seam: drops the module state back to its initial value. */
export function resetPlateLockRefusalsForTest(): void {
  state = INITIAL_PLATE_LOCK_REFUSAL;
  listeners.forEach((listener) => listener());
}
