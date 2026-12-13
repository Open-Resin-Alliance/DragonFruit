'use client';

import React, { useState } from 'react';
import {
  ChevronDown, ChevronRight, Circle, Eraser, Globe, Lasso, Layers, Minus, MousePointer2,
  Paintbrush, Pipette, Sparkles, Stamp, Triangle,
} from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { SegmentedControl } from '@/components/atoms';
import { NumberInput } from '@/components/ui/NumberInput';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import type { BrushSettings, BrushShape, ColorSlot, PainterToolMode, SmartFillMode } from '../core/types';
import { toggleNewSeamLock, useNewSeamLock } from '../viewport/viewportHoverState';
import {
  clampAngleDeg, clampBlockerBufferMm, clampBrushRadius, radiusToSliderValue, sliderValueToRadius,
} from './brushSliderMath';
import { PainterLitToggle, painterLitChipStyle } from './PainterLitToggle';
import { Stamp2DControls } from './Stamp2DControls';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const PRIMARY_TOOLS: ReadonlyArray<{ value: PainterToolMode; label: MessageDescriptor; icon: React.ComponentType<{ className?: string }> }> = [
  { value: 'paint', label: msg`Paint`, icon: Paintbrush },
  { value: 'erase', label: msg`Erase`, icon: Eraser },
  { value: 'select', label: msg`Select`, icon: MousePointer2 },
];
const PRIMARY_SHAPES: ReadonlyArray<{ id: BrushShape; label: MessageDescriptor; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'smartFill', label: msg`SmartFill`, icon: Sparkles },
  { id: 'circle', label: msg`Circle`, icon: Circle },
  { id: 'sphere', label: msg`Sphere`, icon: Globe },
  { id: 'chalkLine', label: msg`Chalk Line`, icon: Minus },
];
const SECONDARY_SHAPES: ReadonlyArray<{ id: BrushShape; label: MessageDescriptor; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'extraFill', label: msg`ExtraFill`, icon: Layers },
  { id: 'stamp2d', label: msg`2D Stamp`, icon: Stamp },
  { id: 'lasso', label: msg`Lasso`, icon: Lasso },
  { id: 'facet', label: msg`Facet`, icon: Triangle },
];
const EXTRA_FILL_MODES: ReadonlyArray<{ id: Exclude<SmartFillMode, 'planar'>; label: MessageDescriptor }> = [
  { id: 'smooth', label: msg`Smooth` },
  { id: 'shell', label: msg`Shell` },
  { id: 'coplanar', label: msg`Coplanar` },
  { id: 'ridge', label: msg`Ridge` },
];
const RIDGE_CONVEXITIES: ReadonlyArray<{ id: 'convex' | 'concave' | 'both'; label: MessageDescriptor }> = [
  { id: 'convex', label: msg`Convex` },
  { id: 'concave', label: msg`Concave` },
  { id: 'both', label: msg`Both` },
];

const formatMoreActiveLabel = (name: string, t: TranslateFn) => t(msg`More: ${name}`);

export interface BrushControlsSectionProps {
  brush: BrushSettings;
  activeSlot: ColorSlot;
  onUpdateBrush: (patch: Partial<BrushSettings>) => void;
  onUpdateBlockerBuffer: (bufferMm: number) => void;
}

export const BrushControlsSection: React.FC<BrushControlsSectionProps> = ({
  brush, activeSlot, onUpdateBrush, onUpdateBlockerBuffer,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const newSeamLock = useNewSeamLock();
  const [moreOpen, setMoreOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);

  const isBlockerSlot = activeSlot.id === 0 || activeSlot.isBlocker;
  const isPaintOrErase = brush.toolMode === 'paint' || brush.toolMode === 'erase';
  const isSampleActive = brush.toolMode === 'eyedropper';
  const showRadius = brush.shape === 'circle' || brush.shape === 'sphere' || brush.shape === 'chalkLine';
  const activeSecondary = SECONDARY_SHAPES.find((s) => s.id === brush.shape) ?? null;
  const ActiveSecondaryIcon = activeSecondary?.icon ?? null;
  const autoHealEnabled = Boolean(brush.infillSlivers && brush.infillHoles);

  const handleSelectShape = (shape: BrushShape) => {
    if (shape === 'smartFill') {
      onUpdateBrush({ shape: 'smartFill', smartFillMode: 'planar' });
    } else if (shape === 'extraFill') {
      onUpdateBrush({ shape: 'extraFill', smartFillMode: brush.smartFillMode === 'planar' ? 'smooth' : brush.smartFillMode });
    } else {
      onUpdateBrush({ shape });
    }
    setMoreOpen(false);
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border p-2" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}>
      <div className="flex items-center gap-1">
        <SegmentedControl<PainterToolMode>
          label={_(msg`Painter tool mode`)}
          size="sm"
          fullWidth
          value={brush.toolMode}
          onChange={(toolMode) => onUpdateBrush({ toolMode })}
          optionClassName="px-1.5 text-[10px]"
          className="flex-1 min-w-0"
          options={PRIMARY_TOOLS.map((m) => {
            const Icon = m.icon;
            return { value: m.value, title: _(m.label), label: <span className="inline-flex items-center gap-1"><Icon className="w-3 h-3" /><span>{_(m.label)}</span></span> };
          })}
        />
        <button
          type="button"
          data-testid="tool-sample-btn"
          aria-pressed={isSampleActive}
          title={_(msg`Sample slot color from mesh (Alt)`)}
          onClick={() => onUpdateBrush({ toolMode: isSampleActive ? 'paint' : 'eyedropper' })}
          className="inline-flex items-center justify-center gap-1 h-7 px-2 rounded-sm border text-[10px] font-semibold uppercase tracking-wide shrink-0 transition-colors"
          style={painterLitChipStyle(isSampleActive)}
        >
          <Pipette className="w-3 h-3 shrink-0" />
          <span><Trans>Sample</Trans></span>
        </button>
      </div>

      {isPaintOrErase && (
        <>
          <div className="relative flex flex-col gap-1">
            <div className="grid grid-cols-4 gap-1">
              {PRIMARY_SHAPES.map((shape) => {
                const Icon = shape.icon;
                const active = brush.shape === shape.id;
                return (
                  <button
                    key={shape.id}
                    type="button"
                    data-testid={`brush-shape-${shape.id}`}
                    aria-pressed={active}
                    onClick={() => handleSelectShape(shape.id)}
                    className="flex items-center justify-center gap-1 h-7 px-1 rounded border text-[10px] font-medium transition-colors min-w-0"
                    style={painterLitChipStyle(active)}
                  >
                    <Icon className="w-3 h-3 shrink-0" />
                    <span className="truncate">{_(shape.label)}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              data-testid="brush-shape-more-btn"
              aria-expanded={moreOpen}
              aria-pressed={Boolean(activeSecondary)}
              onClick={() => setMoreOpen((v) => !v)}
              className="flex items-center justify-center gap-1 h-6 w-full px-2 rounded border text-[10px] font-medium transition-colors"
              style={painterLitChipStyle(Boolean(activeSecondary) || moreOpen)}
            >
              {ActiveSecondaryIcon && <ActiveSecondaryIcon className="w-3 h-3 shrink-0" />}
              <span className="truncate">{activeSecondary ? formatMoreActiveLabel(_(activeSecondary.label), _) : <Trans>More</Trans>}</span>
              <ChevronDown className="w-2.5 h-2.5 shrink-0" />
            </button>

            {moreOpen && (
              <div data-testid="brush-shape-more-popover" className="grid grid-cols-2 gap-1 rounded border p-1 shadow-md" style={{ background: 'var(--surface-0)', borderColor: 'var(--border-strong)' }}>
                {SECONDARY_SHAPES.map((shape) => {
                  const Icon = shape.icon;
                  const active = brush.shape === shape.id;
                  return (
                    <button
                      key={shape.id}
                      type="button"
                      data-testid={`brush-shape-${shape.id}`}
                      aria-pressed={active}
                      onClick={() => handleSelectShape(shape.id)}
                      className="flex items-center justify-center gap-1 h-6 px-1.5 rounded border text-[10px] font-medium transition-colors"
                      style={painterLitChipStyle(active)}
                    >
                      <Icon className="w-3 h-3 shrink-0" />
                      <span className="truncate">{_(shape.label)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {showRadius && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}><Trans>Brush Radius</Trans></span>
                <div className="flex items-center gap-1">
                  <NumberInput aria-label={_(msg`Brush Radius`)} data-testid="brush-radius-input" value={brush.radiusMm} min={0.1} max={100} step={0.1} onChange={(v) => onUpdateBrush({ radiusMm: clampBrushRadius(v) })} className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[11px]" />
                  {/* i18n-ignore: SI unit */}
                  <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>mm</span>
                </div>
              </div>
              <input type="range" aria-label={_(msg`Brush Radius Slider`)} min={0} max={100} value={radiusToSliderValue(brush.radiusMm)} onChange={(e) => onUpdateBrush({ radiusMm: sliderValueToRadius(Number(e.target.value)) })} className="ui-range w-full" />
            </div>
          )}

          {brush.shape === 'stamp2d' && (
            <Stamp2DControls brush={brush} onUpdateBrush={onUpdateBrush} />
          )}

          {brush.shape === 'smartFill' && (
            <div className="flex flex-col gap-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}><Trans>Dihedral Angle</Trans></span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(brush.dihedralAngleDeg, 0, 'degree')}</span>
              </div>
              <input type="range" aria-label={_(msg`Dihedral Angle`)} min={1} max={90} value={brush.dihedralAngleDeg} onChange={(e) => onUpdateBrush({ dihedralAngleDeg: clampAngleDeg(Number(e.target.value)) })} className="ui-range w-full" />
            </div>
          )}

          {brush.shape === 'extraFill' && (
            <div className="flex flex-col gap-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="grid grid-cols-4 gap-1">
                {EXTRA_FILL_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`smartfill-mode-${m.id}`}
                    aria-pressed={brush.smartFillMode === m.id}
                    onClick={() => onUpdateBrush({ smartFillMode: m.id })}
                    className="h-6 px-1 rounded border text-[10px] font-medium truncate transition-colors"
                    style={painterLitChipStyle(brush.smartFillMode === m.id)}
                  >
                    {_(m.label)}
                  </button>
                ))}
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}><Trans>Dihedral Angle</Trans></span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(brush.dihedralAngleDeg, 0, 'degree')}</span>
              </div>
              <input type="range" aria-label={_(msg`Dihedral Angle`)} min={1} max={90} value={brush.dihedralAngleDeg} onChange={(e) => onUpdateBrush({ dihedralAngleDeg: clampAngleDeg(Number(e.target.value)) })} className="ui-range w-full" />
              {brush.smartFillMode === 'ridge' && (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span style={{ color: 'var(--text-muted)' }}><Trans>Ridge Angle</Trans></span>
                    <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(brush.ridgeAngleDeg ?? 30, 0, 'degree')}</span>
                  </div>
                  <input type="range" data-testid="ridge-angle-slider" aria-label={_(msg`Ridge Angle`)} min={5} max={85} value={brush.ridgeAngleDeg ?? 30} onChange={(e) => onUpdateBrush({ ridgeAngleDeg: clampAngleDeg(Number(e.target.value), 5, 85) })} className="ui-range w-full" />
                  <SegmentedControl<'convex' | 'concave' | 'both'>
                    label={_(msg`Ridge convexity`)}
                    size="sm"
                    fullWidth
                    value={brush.ridgeConvexity ?? 'convex'}
                    onChange={(ridgeConvexity) => onUpdateBrush({ ridgeConvexity })}
                    optionClassName="px-1.5 text-[10px]"
                    options={RIDGE_CONVEXITIES.map((c) => ({ value: c.id, label: _(c.label) }))}
                  />
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col gap-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
            <button type="button" data-testid="brush-options-toggle" aria-expanded={optionsOpen} onClick={() => setOptionsOpen((v) => !v)} className="flex items-center justify-between gap-1 text-[10.5px] font-medium text-left" style={{ color: 'var(--text-muted)' }}>
              <span className="flex items-center gap-1 shrink-0">
                {optionsOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                <Trans>Brush Options</Trans>
              </span>
              <span className="flex items-center gap-1 flex-wrap justify-end">
                {brush.overhangOnly && <span className="px-1 rounded text-[9px]" style={{ background: 'var(--surface-2)', color: 'var(--accent)' }}><Trans>Overhang</Trans></span>}
                {brush.useMacroNormals && <span className="px-1 rounded text-[9px]" style={{ background: 'var(--surface-2)', color: 'var(--accent)' }}><Trans>Textured</Trans></span>}
                {newSeamLock && <span className="px-1 rounded text-[9px]" style={{ background: 'var(--surface-2)', color: 'var(--accent)' }}><Trans>Seam Lock</Trans></span>}
              </span>
            </button>

            {optionsOpen && (
              <div className="flex flex-col gap-1.5 pt-0.5 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--text-strong)' }}><Trans>Auto-Heal Gaps</Trans></span>
                  <PainterLitToggle data-testid="auto-heal-gaps-toggle" label={_(msg`Auto-Heal Gaps`)} checked={autoHealEnabled} onChange={(v) => onUpdateBrush({ infillSlivers: v, infillHoles: v })} />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--text-strong)' }}><Trans>Clip Paint to Overhangs</Trans></span>
                  <PainterLitToggle data-testid="overhang-only-toggle" label={_(msg`Clip Paint to Overhangs`)} checked={brush.overhangOnly} onChange={(overhangOnly) => onUpdateBrush({ overhangOnly })} />
                </div>
                {brush.overhangOnly && (
                  <div className="flex flex-col gap-1 pl-2">
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span style={{ color: 'var(--text-muted)' }}><Trans>Max Overhang</Trans></span>
                      <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(brush.overhangAngleDeg, 0, 'degree')}</span>
                    </div>
                    <input type="range" aria-label={_(msg`Max Overhang Angle`)} min={5} max={85} value={brush.overhangAngleDeg} onChange={(e) => onUpdateBrush({ overhangAngleDeg: clampAngleDeg(Number(e.target.value), 5, 85) })} className="ui-range w-full" />
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--text-strong)' }}><Trans>Textured Surface</Trans></span>
                  <PainterLitToggle data-testid="macro-normals-toggle" label={_(msg`Textured Surface`)} checked={Boolean(brush.useMacroNormals)} onChange={(useMacroNormals) => onUpdateBrush({ useMacroNormals })} />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--text-strong)' }}><Trans>New-Seam Lock (N)</Trans></span>
                  <PainterLitToggle data-testid="new-seam-lock-toggle" label={_(msg`New-Seam Lock (N)`)} checked={newSeamLock} onChange={() => toggleNewSeamLock()} />
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {isBlockerSlot && (
        <div className="flex items-center justify-between gap-2 pt-1.5 border-t text-[11px]" style={{ borderColor: 'var(--border-subtle)' }}>
          <span style={{ color: 'var(--text-strong)' }}><Trans>Blocker buffer</Trans></span>
          <div className="flex items-center gap-1">
            <NumberInput aria-label={_(msg`Blocker buffer`)} data-testid="blocker-buffer-input" value={activeSlot.blockerBufferMm ?? brush.blockerBufferMm} min={0} max={10} step={0.05} onChange={(v) => onUpdateBlockerBuffer(clampBlockerBufferMm(v))} className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[11px]" />
            {/* i18n-ignore: SI unit */}
            <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>mm</span>
          </div>
        </div>
      )}
    </div>
  );
};
