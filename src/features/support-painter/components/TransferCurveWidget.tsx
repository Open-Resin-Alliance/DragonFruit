'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { NumberInput } from '@/components/ui/NumberInput';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import type { TransferCurveConfig, TransferCurveType } from '../core/types';
import { evaluateTransferCurve } from '../engine/CurveEvaluator';
import { painterLitChipStyle } from './PainterLitToggle';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const CURVE_MODES: ReadonlyArray<{ id: TransferCurveType; label: MessageDescriptor }> = [
  { id: 'linear', label: msg`Linear` },
  { id: 'sigmoid', label: msg`Sigmoid` },
  { id: 'parabolic', label: msg`Parabolic` },
  { id: 'cubicBezier', label: msg`Bezier` },
];
const DEFAULT_HANDLES: [number, number, number, number] = [0.42, 0.0, 0.58, 1.0];

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const clampSpacing = (v: number) => (Number.isFinite(v) ? Math.max(0.2, Math.min(20, Math.round(v * 100) / 100)) : 1.0);

function formatHoverSummary(pct: number, spacingFormatted: string, translate: TranslateFn): string {
  return translate(msg`Height ${pct}%: ${spacingFormatted}`);
}

export interface TransferCurveWidgetProps {
  value: TransferCurveConfig;
  onChange: (next: TransferCurveConfig) => void;
  readOnly?: boolean;
  width?: number;
  height?: number;
  className?: string;
}

export const TransferCurveWidget: React.FC<TransferCurveWidgetProps> = ({
  value, onChange, readOnly = false, width = 240, height = 104, className = '',
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const draggingRef = useRef<0 | 1 | null>(null);
  const latestRef = useRef({ value, onChange });
  const [hoverSample, setHoverSample] = useState<{ u: number; spacing: number } | null>(null);

  useEffect(() => {
    latestRef.current = { value, onChange };
  }, [value, onChange]);

  const padX = 14;
  const padY = 12;
  const innerW = Math.max(10, width - padX * 2);
  const innerH = Math.max(10, height - padY * 2);
  const minS = Math.min(value.baseSpacingMm, value.endSpacingMm, 0.5);
  const maxS = Math.max(value.baseSpacingMm, value.endSpacingMm, 6.0);
  const spanS = Math.max(0.2, maxS - minS);

  const toX = (u: number) => padX + clamp01(u) * innerW;
  const toY = (s: number) => height - padY - ((s - minS) / spanS) * innerH;
  const handles: [number, number, number, number] = value.controlPoints ?? DEFAULT_HANDLES;

  const curvePath = useMemo(() => {
    const parts: string[] = [];
    for (let i = 0; i <= 36; i++) {
      const u = i / 36;
      const s = evaluateTransferCurve(value, u, 0, 1);
      const px = padX + u * innerW;
      const py = height - padY - ((s - minS) / spanS) * innerH;
      parts.push(`${i === 0 ? 'M' : 'L'} ${px.toFixed(1)} ${py.toFixed(1)}`);
    }
    return parts.join(' ');
  }, [value, innerW, innerH, height, minS, spanS]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (draggingRef.current === null || !svgRef.current) return;
      const rect = svgRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const svgX = ((e.clientX - rect.left) / rect.width) * width;
      const svgY = ((e.clientY - rect.top) / rect.height) * height;
      const nx = Math.round(Math.max(0.04, Math.min(0.96, (svgX - padX) / innerW)) * 100) / 100;
      const ny = Math.round(clamp01(1 - (svgY - padY) / innerH) * 100) / 100;

      const { value: cur, onChange: emit } = latestRef.current;
      const next: [number, number, number, number] = [...(cur.controlPoints ?? DEFAULT_HANDLES)];
      if (draggingRef.current === 0) { next[0] = nx; next[1] = ny; }
      else { next[2] = nx; next[3] = ny; }
      emit({ ...cur, type: 'cubicBezier', controlPoints: next });
    };
    const onUp = () => { draggingRef.current = null; };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
  }, [width, height, innerW, innerH]);

  const p0x = toX(0), p0y = toY(value.baseSpacingMm);
  const p3x = toX(1), p3y = toY(value.endSpacingMm);
  const h1x = toX(handles[0]), h1y = height - padY - clamp01(handles[1]) * innerH;
  const h2x = toX(handles[2]), h2y = height - padY - clamp01(handles[3]) * innerH;

  return (
    <div
      data-testid="transfer-curve-widget"
      className={`flex flex-col gap-1.5 rounded border p-1.5 ${className}`}
      style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="grid grid-cols-4 gap-1">
        {CURVE_MODES.map((m) => {
          const active = value.type === m.id;
          return (
            <button
              key={m.id}
              type="button"
              data-testid={`curve-mode-${m.id}`}
              aria-pressed={active}
              disabled={readOnly}
              onClick={() => {
                if (readOnly) return;
                onChange({
                  ...value,
                  type: m.id,
                  ...(m.id === 'cubicBezier' && !value.controlPoints ? { controlPoints: [...DEFAULT_HANDLES] } : {}),
                });
              }}
              className="h-5 px-1 rounded border text-[9.5px] font-medium transition-colors disabled:opacity-50"
              style={painterLitChipStyle(active)}
            >
              {_(m.label)}
            </button>
          );
        })}
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${width} ${height}`}
        className="w-full rounded border select-none touch-none"
        style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)', height: `${Math.max(88, height - 12)}px` }}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const u = clamp01((((e.clientX - rect.left) / rect.width) * width - padX) / innerW);
          setHoverSample({ u, spacing: evaluateTransferCurve(value, u, 0, 1) });
        }}
        onMouseLeave={() => setHoverSample(null)}
        aria-label={_(msg`Transfer curve graph`)}
      >
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={padX} y1={padY + f * innerH} x2={width - padX} y2={padY + f * innerH} stroke="var(--border-subtle)" strokeDasharray="2 2" strokeWidth={1} />
        ))}
        <path d={curvePath} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinecap="round" />
        <circle cx={p0x} cy={p0y} r={3} fill="var(--text-strong)" />
        <circle cx={p3x} cy={p3y} r={3} fill="var(--text-strong)" />
        {value.type === 'cubicBezier' && (
          <>
            <line x1={p0x} y1={p0y} x2={h1x} y2={h1y} stroke="var(--accent-secondary)" strokeWidth={1} strokeDasharray="2 2" />
            <line x1={p3x} y1={p3y} x2={h2x} y2={h2y} stroke="var(--accent-secondary)" strokeWidth={1} strokeDasharray="2 2" />
            <circle data-testid="bezier-handle-1" cx={h1x} cy={h1y} r={4.5} fill="var(--accent-secondary)" stroke="var(--surface-0)" strokeWidth={1.5} className={readOnly ? 'cursor-default' : 'cursor-grab'} onPointerDown={(e) => { if (readOnly) return; e.preventDefault(); draggingRef.current = 0; }} />
            <circle data-testid="bezier-handle-2" cx={h2x} cy={h2y} r={4.5} fill="var(--accent-secondary)" stroke="var(--surface-0)" strokeWidth={1.5} className={readOnly ? 'cursor-default' : 'cursor-grab'} onPointerDown={(e) => { if (readOnly) return; e.preventDefault(); draggingRef.current = 1; }} />
          </>
        )}
        {hoverSample && (
          <circle cx={toX(hoverSample.u)} cy={toY(hoverSample.spacing)} r={3.5} fill="var(--indicator)" stroke="var(--surface-0)" strokeWidth={1} />
        )}
      </svg>

      {hoverSample && (
        <div className="text-[10px] font-mono tabular-nums text-right" style={{ color: 'var(--text-muted)' }}>
          {formatHoverSummary(Math.round(hoverSample.u * 100), fmt.quantity(hoverSample.spacing, 2, 'mm'), _)}
        </div>
      )}

      <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
        <label className="flex items-center justify-between gap-1">
          <span style={{ color: 'var(--text-muted)' }}><Trans>Base</Trans></span>
          <NumberInput
            aria-label={_(msg`Base spacing`)}
            data-testid="curve-base-spacing-input"
            value={value.baseSpacingMm}
            min={0.2}
            max={20}
            step={0.1}
            disabled={readOnly}
            onChange={(v) => onChange({ ...value, baseSpacingMm: clampSpacing(v) })}
            className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[10.5px]"
          />
        </label>
        <label className="flex items-center justify-between gap-1">
          <span style={{ color: 'var(--text-muted)' }}><Trans>End</Trans></span>
          <NumberInput
            aria-label={_(msg`End spacing`)}
            data-testid="curve-end-spacing-input"
            value={value.endSpacingMm}
            min={0.2}
            max={20}
            step={0.1}
            disabled={readOnly}
            onChange={(v) => onChange({ ...value, endSpacingMm: clampSpacing(v) })}
            className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[10.5px]"
          />
        </label>
      </div>
    </div>
  );
};
