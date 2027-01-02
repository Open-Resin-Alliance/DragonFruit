"use client";

/**
 * The automatic run's two actions, side by side at 1:1: whether the selected
 * models sit clear of the plate, and the run itself.
 *
 * Lift is the app's one flag for that gap (`useTransformManager`) — Prepare →
 * Transform keeps its own control over the same state, and both write it. The
 * button names the action a press performs, not the state it leaves behind: a
 * model sitting on the plate offers `Lift`, a lifted one offers `Drop`. The
 * accent fill carries the state visually, `aria-pressed` carries it for assistive
 * tech, and the tooltip says what the press will do.
 *
 * Presentational: every input arrives as a prop, which is what lets the row be
 * asserted without a DOM.
 */
import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';

import { ArrowDownToLine, ArrowUpFromLine, Hammer } from 'lucide-react';

import { Button } from '@/components/atoms';

/** Labels are module level so the Lingui ids survive React Compiler. */
const LIFT = msg({ message: 'Lift Model', comment: 'Button next to Generate. The models sit on the plate; pressing holds them clear of it so a support can stand under them.' });
const DROP = msg({ message: 'Drop Model', comment: 'Button next to Generate. The models are held clear of the plate; pressing returns them to the height they came in at.' });

/** What each press does, in the terms an auto-support run cares about. Mirrors
 *  the Prepare panel's own hint: lifting seats the selection at the lift
 *  distance, dropping returns it to the height it came from. */
const LIFT_HINT = msg`Lift the selected models to the lift distance so a support can stand under them.`;
const DROP_HINT = msg`Return the selected models to the height they came in at.`;

/**
 * The standard DragonFruit toggle treatment: the theme accent behind the button
 * while it is on, the same `--surface-1` fill the dropdown above carries while it
 * is off, so the row reads as one control group rather than a lit button beside a
 * dark one.
 */
const ON_STYLE: React.CSSProperties = {
  borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 30%)',
  background: 'color-mix(in srgb, var(--accent), var(--surface-1) 85%)',
  color: 'var(--text-strong)',
};

const OFF_STYLE: React.CSSProperties = {
  background: 'var(--surface-1)',
};

type AutoSupportActionsRowProps = {
  /** Auto-lift, the app's one flag for it (`useTransformManager`). */
  autoLift: boolean;
  onAutoLiftChange: (enabled: boolean) => void;
  /** A run is in flight; Generate reads `Running…` and is disabled. */
  busy: boolean;
  canRun: boolean;
  onRun: () => void;
  /** Generate's tooltip: what a run will do to this model. */
  runTitle: string;
};

export function AutoSupportActionsRow({
  autoLift,
  onAutoLiftChange,
  busy,
  canRun,
  onRun,
  runTitle,
}: AutoSupportActionsRowProps) {
  const { _ } = useLingui();

  return (
    <div className="flex items-center gap-1.5">
      <Button
        onClick={() => onAutoLiftChange(!autoLift)}
        aria-pressed={autoLift}
        title={_(autoLift ? DROP_HINT : LIFT_HINT)}
        variant="secondary"
        size="auto"
        className="min-w-0 flex-1 !h-8 px-2 text-[11px] inline-flex items-center justify-center gap-1"
        style={autoLift ? ON_STYLE : OFF_STYLE}
      >
        {autoLift
          ? <ArrowDownToLine className="h-3 w-3 shrink-0" aria-hidden="true" />
          : <ArrowUpFromLine className="h-3 w-3 shrink-0" aria-hidden="true" />}
        <span className="truncate">{_(autoLift ? DROP : LIFT)}</span>
      </Button>
      {/* The panel's one filled control: it is the action the whole panel
          exists for, and the solid primary is what separates it from the two
          quiet controls above rather than adding a fourth grey box. */}
      <Button
        onClick={onRun}
        disabled={!canRun}
        title={runTitle}
        variant="primary"
        size="auto"
        className="min-w-0 flex-1 !h-8 text-[11px] disabled:opacity-50 inline-flex items-center justify-center gap-1"
      >
        {/* Filled: at 12 px the stroke-only glyph reads as a smudge. */}
        <Hammer className="h-3 w-3 shrink-0" fill="currentColor" strokeWidth={1.5} aria-hidden="true" />
        <span className="truncate">{busy ? _(msg`Running…`) : _(msg`Generate`)}</span>
      </Button>
    </div>
  );
}
