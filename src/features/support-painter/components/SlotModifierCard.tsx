'use client';

import React, { useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Compass, GitBranch, Grid3X3, Target, Trash2 } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { IconButton, Select, Toggle } from '@/components/atoms';
import { NumberInput } from '@/components/ui/NumberInput';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getSettings } from '@/supports/Settings/state';
import type { SupportPreset } from '@/supports/Settings/types';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import { resolveEffectiveSupportPresetId } from '../builder/presetMapping';
import {
  STAGE_COLORS,
  type InfillPatternType, type ModifierOperationType, type ModifierStageConfig, type PerimeterPlacementMode,
  type SuppressionScope, type TransferCurveConfig,
} from '../core/types';
import { SupportSpacingGauge } from './SupportSpacingGauge';
import { TransferCurveWidget } from './TransferCurveWidget';

export function isTransferCurveRamped(tc: TransferCurveConfig): boolean {
  return tc.type !== 'linear' || Math.abs(tc.baseSpacingMm - tc.endSpacingMm) > 1e-4;
}

const STAGE_META: Record<ModifierOperationType, { color: string; label: MessageDescriptor; icon: React.ComponentType<{ className?: string }> }> = {
  minima: { color: STAGE_COLORS.minima, label: msg`Local Minima`, icon: Target },
  perimeter: { color: STAGE_COLORS.perimeter, label: msg`Perimeter`, icon: Compass },
  infill: { color: STAGE_COLORS.infill, label: msg`Infill`, icon: Grid3X3 },
};
const PERIMETER_MODES: ReadonlyArray<{ id: PerimeterPlacementMode; label: MessageDescriptor }> = [
  { id: 'boundary', label: msg`Boundary` }, { id: 'midline', label: msg`Midline` }, { id: 'ridge', label: msg`Ridge` },
];
const INFILL_PATTERNS: ReadonlyArray<{ id: InfillPatternType; label: MessageDescriptor }> = [
  { id: 'poisson', label: msg`Poisson` }, { id: 'grid', label: msg`Grid` },
  { id: 'honeycomb', label: msg`Honeycomb` }, { id: 'concentric', label: msg`Concentric` },
];
const SUPPRESSION_SCOPES: ReadonlyArray<{ id: SuppressionScope; label: MessageDescriptor }> = [
  { id: 'none', label: msg`None` }, { id: 'current', label: msg`Same Slot` }, { id: 'all', label: msg`All Slots` },
];
const SUPPRESS_KEYS = [
  { key: 'suppressMinima', label: msg`Minima` },
  { key: 'suppressPerimeter', label: msg`Perimeter` },
  { key: 'suppressInfill', label: msg`Infill` },
] as const;

const pillStyle = (active: boolean): React.CSSProperties => ({
  background: active ? 'var(--surface-2)' : 'var(--surface-1)',
  borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
  color: active ? 'var(--text-strong)' : 'var(--text-muted)',
});

export interface SlotModifierCardProps {
  stage: ModifierStageConfig;
  index: number;
  totalCount: number;
  studioPresets: readonly SupportPreset[];
  inheritedSizingPresetId?: string | null;
  defaultExpanded?: boolean;
  onUpdate: (patch: Partial<ModifierStageConfig>) => void;
  onRemove: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
}

export const SlotModifierCard: React.FC<SlotModifierCardProps> = ({
  stage, index, totalCount, studioPresets, inheritedSizingPresetId = null, defaultExpanded = false, onUpdate, onRemove, onMoveUp, onMoveDown,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const ramped = isTransferCurveRamped(stage.transferCurve);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [rampOpen, setRampOpen] = useState(() => ramped);
  const [suppressionOpen, setSuppressionOpen] = useState(() => stage.suppression.scope !== 'none');
  const showRamp = rampOpen || ramped;
  const meta = STAGE_META[stage.type];
  const StageIcon = meta.icon;
  const inheritedResolvedId = resolveEffectiveSupportPresetId(null, inheritedSizingPresetId);
  const inheritedPreset = inheritedResolvedId === 'studio'
    ? null
    : studioPresets.find((p) => p.id === inheritedResolvedId) ?? null;
  const inheritedName = inheritedPreset ? translatePresetName(inheritedPreset, _) : _(msg`Active Studio`);
  const effectivePresetId = resolveEffectiveSupportPresetId(stage.presetId, inheritedSizingPresetId);
  const tipDiameterMm = effectivePresetId === 'studio'
    ? (getSettings().tip.contactDiameterMm ?? 0.35)
    : (studioPresets.find((p) => p.id === effectivePresetId)?.settings.tip.contactDiameterMm
      ?? getSettings().tip.contactDiameterMm ?? 0.35);
  const spacingSummary = ramped
    ? `${stage.transferCurve.baseSpacingMm.toFixed(1)}–${stage.transferCurve.endSpacingMm.toFixed(1)} mm`
    : fmt.quantity(stage.transferCurve.baseSpacingMm, 1, 'mm');
  const currentScopeLabel = _(SUPPRESSION_SCOPES.find((s) => s.id === stage.suppression.scope)?.label ?? msg`None`);

  const setFlatSpacing = (raw: number) => {
    const v = Number.isFinite(raw) ? Math.max(0.2, Math.min(20, Math.round(raw * 100) / 100)) : 2.0;
    onUpdate({ transferCurve: { ...stage.transferCurve, type: 'linear', baseSpacingMm: v, endSpacingMm: v } });
  };

  return (
    <div
      data-testid={`modifier-card-${stage.id}`}
      data-stage-type={stage.type}
      className="rounded-md border overflow-hidden transition-opacity"
      style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)', opacity: stage.enabled ? 1 : 0.62 }}
    >
      <div className="flex items-center justify-between gap-1 px-2 py-1.5" style={{ background: 'var(--surface-1)' }}>
        <button
          type="button"
          data-testid={`modifier-expand-${stage.id}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
        >
          {expanded
            ? <ChevronDown className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
            : <ChevronRight className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />}
          <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: meta.color }} />
          <StageIcon className="w-3 h-3 shrink-0" />
          <span className="text-[11px] font-semibold truncate" style={{ color: 'var(--text-strong)' }}>{_(meta.label)}</span>
          <span className="ml-auto font-mono tabular-nums text-[9.5px] px-1 rounded shrink-0" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
            {spacingSummary}
          </span>
        </button>

        <div className="flex items-center gap-0.5 shrink-0">
          <Toggle size="sm" data-testid={`modifier-toggle-${stage.id}`} label={_(msg`Enable modifier stage`)} checked={stage.enabled} onChange={(enabled) => onUpdate({ enabled })} />
          <IconButton variant="ghost" size="xs" disabled={index === 0} aria-label={_(msg`Move stage up`)} title={_(msg`Move stage up`)} onClick={onMoveUp}>
            <ArrowUp className="w-3 h-3" />
          </IconButton>
          <IconButton variant="ghost" size="xs" disabled={index >= totalCount - 1} aria-label={_(msg`Move stage down`)} title={_(msg`Move stage down`)} onClick={onMoveDown}>
            <ArrowDown className="w-3 h-3" />
          </IconButton>
          <IconButton variant="ghost" size="xs" data-testid={`modifier-delete-${stage.id}`} aria-label={_(msg`Remove modifier stage`)} title={_(msg`Remove modifier stage`)} onClick={onRemove}>
            <Trash2 className="w-3 h-3" style={{ color: 'var(--danger)' }} />
          </IconButton>
        </div>
      </div>

      {expanded && (
        <div className="flex flex-col gap-2 p-2.5 border-t text-[11px]" style={{ borderColor: 'var(--border-subtle)' }}>
          <label className="flex items-center justify-between gap-2">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Sizing Preset</Trans></span>
            <Select aria-label={_(msg`Support sizing preset`)} value={stage.presetId ?? ''} onChange={(e) => onUpdate({ presetId: e.target.value || null })} className="h-6 w-36 text-[11px]">
              <option value="">{_(msg`Inherit (${inheritedName})`)}</option>
              <option value="studio">{_(msg`Active Studio`)}</option>
              {studioPresets.map((preset) => (
                <option key={preset.id} value={preset.id}>{translatePresetName(preset, _)}</option>
              ))}
            </Select>
          </label>

          {stage.type === 'minima' && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1" style={{ color: 'var(--text-muted)' }}>
                  <GitBranch className="w-3 h-3" /><Trans>Branch Consolidation</Trans>
                </span>
                <Toggle
                  size="sm"
                  data-testid={`branch-toggle-${stage.id}`}
                  label={_(msg`Branch Consolidation`)}
                  checked={Boolean(stage.branchConsolidation?.enabled)}
                  onChange={(enabled) => onUpdate({
                    branchConsolidation: {
                      searchRadiusMm: stage.branchConsolidation?.searchRadiusMm ?? 4.0,
                      maxBranchAngleDeg: stage.branchConsolidation?.maxBranchAngleDeg ?? 45,
                      enabled,
                    },
                  })}
                />
              </div>
              {stage.branchConsolidation?.enabled && (
                <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
                  <label className="flex items-center justify-between gap-1">
                    <span style={{ color: 'var(--text-muted)' }}><Trans>Radius</Trans></span>
                    <NumberInput aria-label={_(msg`Branch search radius`)} value={stage.branchConsolidation.searchRadiusMm} min={0.5} max={15} step={0.5} onChange={(searchRadiusMm) => onUpdate({ branchConsolidation: { ...stage.branchConsolidation!, searchRadiusMm } })} className="ui-input h-6 w-14 px-1 pr-4 text-right font-mono tabular-nums text-[10.5px]" />
                  </label>
                  <label className="flex items-center justify-between gap-1">
                    <span style={{ color: 'var(--text-muted)' }}><Trans>Angle</Trans></span>
                    <NumberInput aria-label={_(msg`Max branch angle`)} value={stage.branchConsolidation.maxBranchAngleDeg} min={10} max={85} step={5} onChange={(maxBranchAngleDeg) => onUpdate({ branchConsolidation: { ...stage.branchConsolidation!, maxBranchAngleDeg } })} className="ui-input h-6 w-14 px-1 pr-4 text-right font-mono tabular-nums text-[10.5px]" />
                  </label>
                </div>
              )}
            </div>
          )}

          {stage.type === 'perimeter' && (
            <div className="flex flex-col gap-1.5">
              <div className="grid grid-cols-3 gap-1">
                {PERIMETER_MODES.map((m) => (
                  <button key={m.id} type="button" aria-pressed={(stage.placementMode ?? 'boundary') === m.id} onClick={() => onUpdate({ placementMode: m.id })} className="h-6 px-1 rounded border text-[10px] font-medium" style={pillStyle((stage.placementMode ?? 'boundary') === m.id)}>
                    {_(m.label)}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
                <label className="flex items-center justify-between gap-1">
                  <span style={{ color: 'var(--text-muted)' }}><Trans>Inset</Trans></span>
                  <NumberInput aria-label={_(msg`Perimeter inset distance`)} value={stage.insetDistanceMm ?? 0.35} min={0} max={5} step={0.05} onChange={(insetDistanceMm) => onUpdate({ insetDistanceMm })} className="ui-input h-6 w-16 px-1 pr-5 text-right font-mono tabular-nums text-[10.5px]" />
                </label>
                <label className="flex items-center justify-between gap-1">
                  <span style={{ color: 'var(--text-muted)' }}><Trans>Wrap</Trans></span>
                  <NumberInput aria-label={_(msg`Perimeter wrap fraction`)} value={stage.wrapFraction ?? 1.0} min={0.1} max={1.0} step={0.05} onChange={(wrapFraction) => onUpdate({ wrapFraction })} className="ui-input h-6 w-16 px-1 pr-5 text-right font-mono tabular-nums text-[10.5px]" />
                </label>
              </div>
              {stage.placementMode === 'ridge' && (
                <label className="flex items-center justify-between gap-2 text-[10.5px]">
                  <span style={{ color: 'var(--text-muted)' }}><Trans>Ridge Angle</Trans></span>
                  <NumberInput aria-label={_(msg`Ridge angle threshold`)} value={stage.ridgeAngleThresholdDeg ?? 30} min={5} max={85} step={5} onChange={(ridgeAngleThresholdDeg) => onUpdate({ ridgeAngleThresholdDeg })} className="ui-input h-6 w-16 px-1 pr-5 text-right font-mono tabular-nums text-[10.5px]" />
                </label>
              )}
            </div>
          )}

          {stage.type === 'infill' && (
            <div className="flex flex-col gap-1.5">
              <div className="grid grid-cols-2 gap-1">
                {INFILL_PATTERNS.map((p) => (
                  <button key={p.id} type="button" aria-pressed={(stage.infillPattern ?? 'poisson') === p.id} onClick={() => onUpdate({ infillPattern: p.id })} className="h-6 px-1 rounded border text-[10px] font-medium" style={pillStyle((stage.infillPattern ?? 'poisson') === p.id)}>
                    {_(p.label)}
                  </button>
                ))}
              </div>
              <label className="flex items-center justify-between gap-2 text-[10.5px]">
                <span style={{ color: 'var(--text-muted)' }}><Trans>Inset Margin</Trans></span>
                <NumberInput aria-label={_(msg`Infill inset margin`)} value={stage.insetMarginMm ?? 0.5} min={0} max={5} step={0.1} onChange={(insetMarginMm) => onUpdate({ insetMarginMm })} className="ui-input h-6 w-16 px-1 pr-5 text-right font-mono tabular-nums text-[10.5px]" />
              </label>
            </div>
          )}

          <div className="flex flex-col gap-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
            {!showRamp && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--text-muted)' }}><Trans>Spacing (mm)</Trans></span>
                  <NumberInput aria-label={_(msg`Stage spacing in millimeters`)} data-testid={`stage-flat-spacing-${stage.id}`} value={stage.transferCurve.baseSpacingMm} min={0.2} max={20} step={0.1} onChange={setFlatSpacing} className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[10.5px]" />
                </div>
                <input type="range" min={0.2} max={10} step={0.1} aria-label={_(msg`Stage spacing slider`)} value={Math.min(10, stage.transferCurve.baseSpacingMm)} onChange={(e) => setFlatSpacing(Number(e.target.value))} className="w-full h-1.5 cursor-pointer" style={{ accentColor: meta.color }} />
                <SupportSpacingGauge spacingMm={stage.transferCurve.baseSpacingMm} tipDiameterMm={tipDiameterMm} accentColor={meta.color} />
              </>
            )}
            <div className="flex items-center justify-between gap-2">
              <span style={{ color: 'var(--text-muted)' }}><Trans>Z-Height Ramp</Trans></span>
              <Toggle
                size="sm"
                data-testid={`stage-ramp-toggle-${stage.id}`}
                label={_(msg`Z-Height Ramp`)}
                checked={showRamp}
                onChange={(next) => {
                  setRampOpen(next);
                  if (!next) onUpdate({ transferCurve: { ...stage.transferCurve, type: 'linear', endSpacingMm: stage.transferCurve.baseSpacingMm } });
                }}
              />
            </div>
            {showRamp && (
              <TransferCurveWidget value={stage.transferCurve} width={420} height={150} onChange={(transferCurve) => onUpdate({ transferCurve })} />
            )}
          </div>

          <div className="flex flex-col gap-1 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
            <button type="button" data-testid={`stage-suppression-toggle-${stage.id}`} aria-expanded={suppressionOpen} onClick={() => setSuppressionOpen((v) => !v)} className="flex items-center justify-between gap-2 text-[10.5px] py-0.5 text-left">
              <span className="flex items-center gap-1 font-medium" style={{ color: 'var(--text-muted)' }}>
                {suppressionOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                <Trans>Suppression & Advanced</Trans>
              </span>
              <span className="text-[9.5px] px-1.5 py-0.5 rounded" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>{currentScopeLabel}</span>
            </button>
            {suppressionOpen && (
              <div className="flex flex-col gap-1.5 pt-1">
                <div className="flex items-center justify-between gap-2 text-[10.5px]">
                  <span style={{ color: 'var(--text-muted)' }}><Trans>Scope</Trans></span>
                  <Select aria-label={_(msg`Suppression scope`)} value={stage.suppression.scope} onChange={(e) => onUpdate({ suppression: { ...stage.suppression, scope: e.target.value as SuppressionScope } })} className="h-6 w-28 text-[10.5px]">
                    {SUPPRESSION_SCOPES.map((s) => <option key={s.id} value={s.id}>{_(s.label)}</option>)}
                  </Select>
                </div>
                {stage.suppression.scope !== 'none' && (
                  <div className="grid grid-cols-3 gap-1">
                    {SUPPRESS_KEYS.map((item) => {
                      const active = stage.suppression[item.key];
                      return (
                        <button key={item.key} type="button" aria-pressed={active} onClick={() => onUpdate({ suppression: { ...stage.suppression, [item.key]: !active } })} className="h-5 px-1 rounded border text-[9.5px] font-medium" style={pillStyle(active)}>
                          {_(item.label)}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
