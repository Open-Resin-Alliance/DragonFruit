'use client';

import React from 'react';
import { Circle, Globe, Lasso, Layers, Minus, RotateCcw, Sparkles, Stamp, Triangle } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, SegmentedControl } from '@/components/atoms';
import { NumberInput } from '@/components/ui/NumberInput';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import {
  DEFAULT_BRUSH_SETTINGS, type BrushSettings, type BrushShape, type ColorSlot,
  type SlotBrushConfig, type SmartFillMode,
} from '../core/types';
import { normalizeSlotAssociatedBrush, resolveSlotAssociatedBrush } from '../state/presetBrushes';
import { clampAngleDeg, clampBrushRadius, radiusToSliderValue, sliderValueToRadius } from './brushSliderMath';
import { painterLitChipStyle } from './PainterLitToggle';
import { Stamp2DControls } from './Stamp2DControls';

const ALL_SHAPES: ReadonlyArray<{ id: BrushShape; label: MessageDescriptor; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'smartFill', label: msg`SmartFill`, icon: Sparkles },
  { id: 'circle', label: msg`Circle`, icon: Circle },
  { id: 'sphere', label: msg`Sphere`, icon: Globe },
  { id: 'chalkLine', label: msg`Chalk Line`, icon: Minus },
  { id: 'extraFill', label: msg`ExtraFill`, icon: Layers },
  { id: 'stamp2d', label: msg`2D Stamp`, icon: Stamp },
  { id: 'lasso', label: msg`Lasso`, icon: Lasso },
  { id: 'facet', label: msg`Facet`, icon: Triangle },
];

const EXTRA_MODES: ReadonlyArray<{ id: Exclude<SmartFillMode, 'planar'>; label: MessageDescriptor }> = [
  { id: 'smooth', label: msg`Smooth` }, { id: 'shell', label: msg`Shell` },
  { id: 'coplanar', label: msg`Coplanar` }, { id: 'ridge', label: msg`Ridge` },
];

const RIDGE_CONVEXITIES: ReadonlyArray<{ id: 'convex' | 'concave' | 'both'; label: MessageDescriptor }> = [
  { id: 'convex', label: msg`Convex` }, { id: 'concave', label: msg`Concave` }, { id: 'both', label: msg`Both` },
];

export interface SlotAssociatedBrushCardProps {
  slot: ColorSlot;
  readOnly?: boolean;
  onChangeBrush: (next: SlotBrushConfig | undefined) => void;
}

export const SlotAssociatedBrushCard: React.FC<SlotAssociatedBrushCardProps> = ({ slot, readOnly = false, onChangeBrush }) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();

  const resolved = resolveSlotAssociatedBrush(slot, slot.id);
  const fullBrush: BrushSettings = { ...DEFAULT_BRUSH_SETTINGS, ...resolved };
  const shape = fullBrush.shape;
  const showRadius = shape === 'circle' || shape === 'sphere' || shape === 'chalkLine';

  const commitPatch = (patch: Partial<BrushSettings>) => {
    if (readOnly) return;
    const nextShape = patch.shape ?? shape;
    const merged: SlotBrushConfig = { ...resolved, ...patch, shape: nextShape };
    onChangeBrush(normalizeSlotAssociatedBrush(slot.id, merged));
  };

  const handleSelectShape = (nextShape: BrushShape) => {
    if (nextShape === 'smartFill') {
      commitPatch({ shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: fullBrush.dihedralAngleDeg });
    } else if (nextShape === 'extraFill') {
      const mode = fullBrush.smartFillMode === 'planar' ? 'smooth' : fullBrush.smartFillMode;
      commitPatch({ shape: 'extraFill', smartFillMode: mode, dihedralAngleDeg: fullBrush.dihedralAngleDeg });
    } else if (nextShape === 'circle' || nextShape === 'sphere' || nextShape === 'chalkLine') {
      commitPatch({ shape: nextShape, radiusMm: fullBrush.radiusMm });
    } else {
      commitPatch({ shape: nextShape });
    }
  };

  return (
    <div
      data-testid="slot-associated-brush-card"
      className="flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
      style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
          <Trans>Associated Brush</Trans>
        </span>
        {!readOnly && slot.associatedBrush !== undefined && (
          <Button variant="secondary" size="xs" data-testid="slot-brush-reset-btn" onClick={() => onChangeBrush(undefined)} className="gap-1 !h-5 px-1.5 text-[10px]">
            <RotateCcw className="w-2.5 h-2.5" /><Trans>Reset</Trans>
          </Button>
        )}
      </div>

      <div className="grid grid-cols-4 gap-1">
        {ALL_SHAPES.map((s) => {
          const Icon = s.icon;
          const active = shape === s.id;
          return (
            <button
              key={s.id}
              type="button"
              data-testid={`slot-brush-shape-${s.id}`}
              aria-pressed={active}
              disabled={readOnly}
              onClick={() => handleSelectShape(s.id)}
              className="flex items-center justify-center gap-1 h-6 px-1.5 rounded border text-[10px] font-medium transition-colors min-w-0 disabled:opacity-50"
              style={painterLitChipStyle(active)}
            >
              <Icon className="w-3 h-3 shrink-0" />
              <span className="truncate">{_(s.label)}</span>
            </button>
          );
        })}
      </div>

      {showRadius && (
        <div className="flex flex-col gap-1 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Brush Radius</Trans></span>
            <div className="flex items-center gap-1">
              <NumberInput aria-label={_(msg`Slot Brush Radius`)} disabled={readOnly} data-testid="slot-brush-radius-input" value={fullBrush.radiusMm} min={0.1} max={100} step={0.1} onChange={(v) => commitPatch({ radiusMm: clampBrushRadius(v) })} className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[11px]" />
              {/* i18n-ignore: SI unit */}
              <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>mm</span>
            </div>
          </div>
          <input type="range" disabled={readOnly} aria-label={_(msg`Slot Brush Radius Slider`)} min={0} max={100} value={radiusToSliderValue(fullBrush.radiusMm)} onChange={(e) => commitPatch({ radiusMm: sliderValueToRadius(Number(e.target.value)) })} className="ui-range w-full disabled:opacity-50" />
        </div>
      )}

      {shape === 'smartFill' && (
        <div className="flex flex-col gap-1 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Dihedral Angle</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(fullBrush.dihedralAngleDeg, 0, 'degree')}</span>
          </div>
          <input type="range" disabled={readOnly} data-testid="slot-brush-dihedral-slider" aria-label={_(msg`Dihedral Angle`)} min={1} max={90} value={fullBrush.dihedralAngleDeg} onChange={(e) => commitPatch({ dihedralAngleDeg: clampAngleDeg(Number(e.target.value)) })} className="ui-range w-full disabled:opacity-50" />
        </div>
      )}

      {shape === 'extraFill' && (
        <div className="flex flex-col gap-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="grid grid-cols-4 gap-1">
            {EXTRA_MODES.map((m) => (
              <button key={m.id} type="button" disabled={readOnly} data-testid={`slot-brush-extramode-${m.id}`} aria-pressed={fullBrush.smartFillMode === m.id} onClick={() => commitPatch({ smartFillMode: m.id })} className="h-6 px-1 rounded border text-[10px] font-medium truncate transition-colors disabled:opacity-50" style={painterLitChipStyle(fullBrush.smartFillMode === m.id)}>
                {_(m.label)}
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Dihedral Angle</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(fullBrush.dihedralAngleDeg, 0, 'degree')}</span>
          </div>
          <input type="range" disabled={readOnly} aria-label={_(msg`Dihedral Angle`)} min={1} max={90} value={fullBrush.dihedralAngleDeg} onChange={(e) => commitPatch({ dihedralAngleDeg: clampAngleDeg(Number(e.target.value)) })} className="ui-range w-full disabled:opacity-50" />
          {fullBrush.smartFillMode === 'ridge' && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}><Trans>Ridge Angle</Trans></span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(fullBrush.ridgeAngleDeg ?? 30, 0, 'degree')}</span>
              </div>
              <input type="range" disabled={readOnly} aria-label={_(msg`Ridge Angle`)} min={5} max={85} value={fullBrush.ridgeAngleDeg ?? 30} onChange={(e) => commitPatch({ ridgeAngleDeg: clampAngleDeg(Number(e.target.value), 5, 85) })} className="ui-range w-full disabled:opacity-50" />
              <SegmentedControl<'convex' | 'concave' | 'both'>
                label={_(msg`Ridge convexity`)}
                size="sm"
                fullWidth
                value={fullBrush.ridgeConvexity ?? 'convex'}
                onChange={(ridgeConvexity) => commitPatch({ ridgeConvexity })}
                optionClassName="px-1.5 text-[10px]"
                options={RIDGE_CONVEXITIES.map((c) => ({ value: c.id, label: _(c.label), disabled: readOnly }))}
              />
            </div>
          )}
        </div>
      )}

      {shape === 'stamp2d' && <Stamp2DControls brush={fullBrush} readOnly={readOnly} onUpdateBrush={commitPatch} />}
    </div>
  );
};
