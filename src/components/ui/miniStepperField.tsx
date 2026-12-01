import React from 'react';
import { NumberInput } from '@/components/ui/NumberInput';
import { wheelStepDirection } from '@/components/ui/wheelStepDirection';
import { clamp } from '@/utils/math';

interface MiniStepperFieldProps {
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  disabled?: boolean;
  ariaLabel?: string;
}

/**
 * A compact integer field with small chevron steppers — the Arrange panel's
 * Manual-mode input for Count/Gap-style rows. Integer-clamped and wheel-scrolls
 * to step — off the dominant axis, since Shift+wheel comes in horizontally —
 * with the same dark `--surface-0` background as the other number fields.
 * Shared by the Arrange and Duplicate panels' array grids.
 */
export function MiniStepperField({
  value,
  onChange,
  min,
  max,
  disabled = false,
  ariaLabel,
}: MiniStepperFieldProps) {
  const safe = Number.isFinite(value) ? value : min;
  const clamped = clamp(Math.round(safe), min, max);

  const apply = React.useCallback((next: number) => {
    const normalized = clamp(Math.round(Number.isFinite(next) ? next : min), min, max);
    onChange(normalized);
  }, [max, min, onChange]);

  // Native and non-passive, unlike React's onWheel, so preventDefault() keeps
  // the panel from scrolling. The input steps itself when focused or with Shift
  // and stops the event there; this steps the row on any other wheel over it.
  const rowRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    const row = rowRef.current;
    if (!row || disabled) return undefined;
    const handleWheel = (event: WheelEvent) => {
      const direction = wheelStepDirection(event);
      if (direction === 0) return;
      event.preventDefault();
      apply(clamped + direction);
    };
    row.addEventListener('wheel', handleWheel, { passive: false });
    return () => row.removeEventListener('wheel', handleWheel);
  }, [apply, clamped, disabled]);

  return (
    <div className="min-w-0" ref={rowRef}>
      <NumberInput
        value={clamped}
        onChange={apply}
        min={min}
        max={max}
        step={1}
        disabled={disabled}
        aria-label={ariaLabel}
        className="ui-input h-8 w-full min-w-0 pl-1.5 pr-5 text-xs text-center no-spinners !bg-[var(--surface-0)]"
      />
    </div>
  );
}
