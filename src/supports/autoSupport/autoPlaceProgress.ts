/**
 * Progress for one auto-support run: what it reports, and where each report
 * sits in the run.
 *
 * `done`/`total` count inside one pass, so a bar driven by them alone restarts
 * at every pass and reads as a sequence of separate bars. `phaseNumber`/
 * `phaseCount` place the pass in `AUTO_PLACE_STEPS`, the ordered list the run
 * reports through — that is what lets the modal show one bar for the whole run.
 */
export type AutoPlaceProgress = {
  phase: string;
  done: number;
  total: number;
  /** 1-based pass index; absent for a pass the step list does not know. */
  phaseNumber?: number;
  phaseCount?: number;
};

/**
 * The run's passes, in the order `computeAutoSupportPlan` runs them.
 *
 * The Generating Supports modal counts the whole run — the island scan's passes
 * first when the model had to be scanned, then these — so this list is the one
 * ordered source of truth for "step n of m". A pass missing from the list
 * reports no number, and the bar falls back to that pass's own fraction.
 */
export const AUTO_PLACE_STEPS = [
  'Preparing model',
  'Finding candidates',
  'Removing duplicates',
  'Filtering supports',
  'Placing supports',
  'Consolidating supports',
  'Filling gaps',
  'Analysing supports',
  'Fanning leaves',
  'Checking coverage',
  'Merging trunk roots',
  'Resizing supports',
  'Compiling report',
  'Bracing supports',
  'Verifying slice islands',
] as const;

export const AUTO_PLACE_STEP_COUNT = AUTO_PLACE_STEPS.length;

/** 1-based position of a pass, or 0 when the run does not report it. */
export function autoPlaceStepNumber(phase: string): number {
  const index = AUTO_PLACE_STEPS.indexOf(phase as typeof AUTO_PLACE_STEPS[number]);
  return index < 0 ? 0 : index + 1;
}

/**
 * A report for one pass. Goes through here rather than through a bare object
 * literal so the step number cannot drift from the list — the one place every
 * emitter in the run (the plan, the worker's seed, the client's pre-post tick)
 * has to agree on.
 */
export function autoPlaceProgress(phase: string, done: number, total: number): AutoPlaceProgress {
  const phaseNumber = autoPlaceStepNumber(phase);
  return phaseNumber > 0
    ? { phase, done, total, phaseNumber, phaseCount: AUTO_PLACE_STEP_COUNT }
    : { phase, done, total };
}
