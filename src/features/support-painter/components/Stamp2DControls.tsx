'use client';

import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { NumberInput } from '@/components/ui/NumberInput';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import type { BrushSettings, Stamp2DKind } from '../core/types';
import { clampStampDimMm, STAMP2D_MAX_DIM_MM, STAMP2D_MIN_DIM_MM, wrapStampRotationDeg } from '../viewport/strokeSamplingHelpers';
import { painterLitChipStyle } from './PainterLitToggle';

const STAMP_KINDS: ReadonlyArray<{ id: Stamp2DKind; label: MessageDescriptor }> = [
  { id: 'rectangle', label: msg`Line / Rect` },
  { id: 'oval', label: msg`Oval` },
  { id: 'ngon', label: msg`N-gon` },
  { id: 'star', label: msg`Star` },
];

const clampInt = (v: number, min: number, max: number, fb: number) =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fb;

const clampInnerRatio = (v: number) =>
  Number.isFinite(v) ? Math.max(0.15, Math.min(0.9, Math.round(v * 100) / 100)) : 0.45;

interface DimensionRowProps {
  label: React.ReactNode;
  inputAriaLabel: string;
  sliderAriaLabel: string;
  testId: string;
  value: number;
  fallback: number;
  disabled?: boolean;
  onChange: (next: number) => void;
}

const DimensionRow: React.FC<DimensionRowProps> = ({
  label, inputAriaLabel, sliderAriaLabel, testId, value, fallback, disabled = false, onChange,
}) => (
  <div className="flex flex-col gap-1">
    <div className="flex items-center justify-between gap-2 text-[11px]">
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <div className="flex items-center gap-1">
        <NumberInput
          aria-label={inputAriaLabel}
          data-testid={testId}
          value={value}
          min={STAMP2D_MIN_DIM_MM}
          max={STAMP2D_MAX_DIM_MM}
          step={0.1}
          disabled={disabled}
          onChange={(v) => onChange(clampStampDimMm(v, fallback))}
          className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[11px]"
        />
        {/* i18n-ignore: SI unit */}
        <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>mm</span>
      </div>
    </div>
    <input
      type="range"
      aria-label={sliderAriaLabel}
      min={STAMP2D_MIN_DIM_MM}
      max={25}
      step={0.1}
      disabled={disabled}
      value={Math.min(25, value)}
      onChange={(e) => onChange(clampStampDimMm(Number(e.target.value), fallback))}
      className="ui-range w-full disabled:opacity-50"
    />
  </div>
);

export interface Stamp2DControlsProps {
  brush: BrushSettings;
  readOnly?: boolean;
  onUpdateBrush: (patch: Partial<BrushSettings>) => void;
}

export const Stamp2DControls: React.FC<Stamp2DControlsProps> = ({ brush, readOnly = false, onUpdateBrush }) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();

  return (
    <div data-testid="stamp2d-controls" className="flex flex-col gap-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
      <div className="grid grid-cols-4 gap-1">
        {STAMP_KINDS.map((kind) => {
          const active = brush.stampKind === kind.id;
          return (
            <button
              key={kind.id}
              type="button"
              data-testid={`stamp-kind-${kind.id}`}
              aria-pressed={active}
              disabled={readOnly}
              onClick={() => onUpdateBrush({ stampKind: kind.id })}
              className="h-6 px-1 rounded border text-[10px] font-medium truncate transition-colors disabled:opacity-50"
              style={painterLitChipStyle(active)}
            >
              {_(kind.label)}
            </button>
          );
        })}
      </div>

      <DimensionRow
        label={<Trans>Length</Trans>}
        inputAriaLabel={_(msg`Stamp Length`)}
        sliderAriaLabel={_(msg`Stamp Length Slider`)}
        testId="stamp-length-input"
        value={brush.stampLengthMm}
        fallback={2.0}
        disabled={readOnly}
        onChange={(stampLengthMm) => onUpdateBrush({ stampLengthMm })}
      />
      <DimensionRow
        label={<Trans>Width</Trans>}
        inputAriaLabel={_(msg`Stamp Width`)}
        sliderAriaLabel={_(msg`Stamp Width Slider`)}
        testId="stamp-width-input"
        value={brush.stampWidthMm}
        fallback={1.0}
        disabled={readOnly}
        onChange={(stampWidthMm) => onUpdateBrush({ stampWidthMm })}
      />

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span style={{ color: 'var(--text-muted)' }}><Trans>Rotation</Trans></span>
          <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(brush.stampRotationDeg, 0, 'degree')}</span>
        </div>
        <input
          type="range"
          aria-label={_(msg`Stamp Rotation`)}
          data-testid="stamp-rotation-slider"
          min={-180}
          max={180}
          step={1}
          disabled={readOnly}
          value={brush.stampRotationDeg}
          onChange={(e) => onUpdateBrush({ stampRotationDeg: wrapStampRotationDeg(Number(e.target.value)) })}
          className="ui-range w-full disabled:opacity-50"
        />
      </div>

      {brush.stampKind === 'ngon' && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Sides</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{brush.stampSides}</span>
          </div>
          <input type="range" disabled={readOnly} aria-label={_(msg`Polygon Sides`)} data-testid="stamp-sides-slider" min={3} max={24} step={1} value={brush.stampSides} onChange={(e) => onUpdateBrush({ stampSides: clampInt(Number(e.target.value), 3, 24, 6) })} className="ui-range w-full disabled:opacity-50" />
        </div>
      )}

      {brush.stampKind === 'star' && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Points</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{brush.stampPoints}</span>
          </div>
          <input type="range" disabled={readOnly} aria-label={_(msg`Star Points`)} data-testid="stamp-points-slider" min={3} max={16} step={1} value={brush.stampPoints} onChange={(e) => onUpdateBrush({ stampPoints: clampInt(Number(e.target.value), 3, 16, 5) })} className="ui-range w-full disabled:opacity-50" />
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Inner Ratio</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{brush.stampInnerRatio.toFixed(2)}</span>
          </div>
          <input type="range" disabled={readOnly} aria-label={_(msg`Star Inner Ratio`)} data-testid="stamp-inner-ratio-slider" min={0.15} max={0.9} step={0.05} value={brush.stampInnerRatio} onChange={(e) => onUpdateBrush({ stampInnerRatio: clampInnerRatio(Number(e.target.value)) })} className="ui-range w-full disabled:opacity-50" />
        </div>
      )}

      <p className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
        <Trans>Shift+Wheel: resize · Ctrl+Shift+Wheel: rotate</Trans>
      </p>
    </div>
  );
};
