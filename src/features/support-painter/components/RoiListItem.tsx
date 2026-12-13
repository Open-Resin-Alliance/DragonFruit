'use client';

import React, { useState } from 'react';
import { Check, GitMerge, Lock, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { IconButton, Input } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import type { SupportPreset } from '@/supports/Settings/types';
import { resolveEffectiveSupportPresetId } from '../builder/presetMapping';
import type { ColorSlot, ColorSlotIndex, PaintRegion, SlotPipelineConfig } from '../core/types';
import type { SavedPainterPipelinePreset } from '../state/presetLibrary';
import {
  buildRoiStackDropdownOptions,
  getRegionStackOptionValue,
  resolveEffectiveRegionSlotConfig,
} from '../state/roiStackOptions';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const formatFallbackRoiName = (shortId: string, t: TranslateFn) => t(msg`ROI ${shortId}`);
const formatTrisArea = (trisFormatted: string, areaFormatted: string, t: TranslateFn) =>
  t(msg`${trisFormatted} tris · ${areaFormatted}`);
const formatSupCount = (countFormatted: string, t: TranslateFn) => t(msg`${countFormatted} sup`);
export const formatIslandsBadge = (sizeLabel: string, t: TranslateFn) => t(msg`Islands · ${sizeLabel}`);
const formatBlockerTooltip = (bufferMm: string, t: TranslateFn) => t(msg`Support Blocker · ${bufferMm} mm standoff`);
const formatPerimeterStage = (mode: string, t: TranslateFn) => t(msg`Perimeter [${mode}]`);
const formatStageWithSize = (stageLabel: string, spacing: string, sizeLabel: string, t: TranslateFn) =>
  t(msg`${stageLabel} ${spacing} (${sizeLabel})`);

const FALLBACK_SIZE_LABELS: Readonly<Record<string, MessageDescriptor>> = {
  anchor: msg`Anchor`,
  structure: msg`Structure`,
  detail: msg`Detail`,
};

const PERIMETER_MODE_LABELS: Readonly<Record<string, MessageDescriptor>> = {
  boundary: msg`boundary`,
  midline: msg`midline`,
  ridge: msg`ridge`,
};

export function resolveSizeLabel(
  effectiveId: string,
  studioPresets: readonly SupportPreset[],
  t: TranslateFn,
): string {
  if (effectiveId === 'studio') return t(msg`Active Studio`);
  const found = studioPresets.find((p) => p.id === effectiveId);
  if (found) return translatePresetName(found, t);
  const fallback = FALLBACK_SIZE_LABELS[effectiveId];
  return fallback ? t(fallback) : effectiveId;
}

/**
 * Formats a concise human-readable stack summary listing every enabled stage,
 * spacing (flat or ramped), and resolved support size (including mixed per-stage
 * overrides such as Chunky Solid).
 */
export function formatStackSummaryTooltip(
  slot: ColorSlot | undefined,
  slotConfig: SlotPipelineConfig | undefined,
  studioPresets: readonly SupportPreset[],
  t: TranslateFn,
  fallbackPresetId?: string | null,
): string {
  if (slot?.id === 0 || slot?.isBlocker || slotConfig?.isBlocker) {
    const buf = (slot?.blockerBufferMm ?? slotConfig?.blockerBufferMm ?? 0.1).toFixed(2);
    return formatBlockerTooltip(buf, t);
  }
  const enabledOps = (slotConfig?.operations ?? []).filter((op) => op.enabled);
  if (enabledOps.length === 0) return t(msg`No active stages`);

  return enabledOps.map((stage) => {
    const stageLabel = stage.type === 'minima'
      ? t(msg`Minima`)
      : stage.type === 'perimeter'
        ? formatPerimeterStage(t(PERIMETER_MODE_LABELS[stage.placementMode ?? 'boundary'] ?? msg`boundary`), t)
        : t(msg`Infill`);
    const base = stage.transferCurve.baseSpacingMm;
    const end = stage.transferCurve.endSpacingMm;
    const spacing = Math.abs(base - end) > 1e-4 ? `${base.toFixed(1)}–${end.toFixed(1)}mm` : `${base.toFixed(1)}mm`;
    const effectiveId = resolveEffectiveSupportPresetId(
      stage.presetId,
      slotConfig?.supportPresetId,
      fallbackPresetId !== undefined ? fallbackPresetId : slot?.presetId,
    );
    const sizeLabel = resolveSizeLabel(effectiveId, studioPresets, t);
    return formatStageWithSize(stageLabel, spacing, sizeLabel, t);
  }).join(' · ');
}

export interface RoiListItemProps {
  region: PaintRegion;
  slots: readonly ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  savedPresets: readonly SavedPainterPipelinePreset[];
  studioPresets: readonly SupportPreset[];
  supportCount?: number;
  isSelected: boolean;
  isIsolated?: boolean;
  isRenaming?: boolean;
  onSelect: (e: React.MouseEvent) => void;
  onStartRename?: () => void;
  onCancelRename?: () => void;
  onRename: (name: string) => void;
  onAssignStack: (optionValue: string) => void;
}

export const RoiListItem: React.FC<RoiListItemProps> = ({
  region, slots, slotConfigs, savedPresets, studioPresets, supportCount, isSelected, isIsolated = false, isRenaming = false,
  onSelect, onStartRename, onCancelRename, onRename, onAssignStack,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [localRenaming, setLocalRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [stackHovered, setStackHovered] = useState(false);

  const isVirtualIslands = region.kind === 'islands';
  const slot = slots.find((s) => s.id === region.slotId);
  const displayName = region.name || formatFallbackRoiName(region.id.slice(0, 6), _);
  const renaming = !region.locked && (isRenaming || localRenaming);
  const effectiveConfig = resolveEffectiveRegionSlotConfig(region, slotConfigs);
  const stackTooltip = formatStackSummaryTooltip(slot, effectiveConfig, studioPresets, _, region.stackOverride?.presetId ?? slot?.presetId);
  const stackOptions = isVirtualIslands ? [] : buildRoiStackDropdownOptions(slots, slotConfigs, savedPresets, region, _);
  const stackOptionValue = isVirtualIslands ? '' : getRegionStackOptionValue(region, slots, slotConfigs, savedPresets);
  const metricText = isVirtualIslands
    ? formatSupCount(fmt.number(supportCount ?? region.virtualIslandMeta?.tipCount ?? 0), _)
    : formatTrisArea(fmt.number(region.faceIds.size), fmt.quantity(region.surfaceAreaMm2, 1, 'mm2'), _);
  const islandsBadgeLabel = isVirtualIslands
    ? formatIslandsBadge(resolveSizeLabel(region.virtualIslandMeta?.supportPresetId ?? 'detail', studioPresets, _), _)
    : '';

  const beginRename = () => {
    if (region.locked) return;
    setDraftName(displayName);
    if (onStartRename) onStartRename();
    else setLocalRenaming(true);
  };

  const cancelRename = () => {
    setLocalRenaming(false);
    setDraftName('');
    onCancelRename?.();
  };

  const commitRename = () => {
    const trimmed = (draftName || displayName).trim();
    if (trimmed && trimmed !== displayName) onRename(trimmed);
    setLocalRenaming(false);
    setDraftName('');
    onCancelRename?.();
  };

  return (
    <div
      data-testid={`roi-item-${region.id}`}
      data-selected={isSelected ? 'true' : 'false'}
      data-locked={region.locked ? 'true' : 'false'}
      aria-selected={isSelected}
      onClick={onSelect}
      className="relative flex flex-col gap-1 rounded-md border px-2 py-1.5 cursor-pointer transition-colors select-none"
      style={{
        background: isSelected ? 'color-mix(in srgb, var(--accent), var(--surface-0) 86%)' : 'var(--surface-0)',
        borderColor: isSelected ? 'var(--accent)' : (isIsolated ? 'var(--accent-secondary)' : 'var(--border-subtle)'),
        opacity: region.locked ? 0.58 : undefined,
      }}
    >
      {/* Line 1: Color pip + Entry Name (left) | Triangles · Area (right) */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <span
            data-testid={`roi-pip-${region.id}`}
            className="w-2.5 h-2.5 rounded-full shrink-0 border"
            style={{ backgroundColor: isVirtualIslands ? '#ff0000' : (slot?.color ?? 'var(--accent)'), borderColor: 'var(--border-strong)' }}
          />
          {renaming ? (
            <div className="flex items-center gap-1 flex-1 min-w-0" onClick={(e) => e.stopPropagation()}>
              <Input
                data-testid={`roi-rename-input-${region.id}`}
                aria-label={_(msg`Region name`)}
                value={draftName || displayName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename();
                  if (e.key === 'Escape') cancelRename();
                }}
                className="h-5 flex-1 text-[11px]"
                autoFocus
              />
              <IconButton variant="ghost" size="xs" aria-label={_(msg`Save name`)} onClick={commitRename}>
                <Check className="w-3 h-3" style={{ color: 'var(--success)' }} />
              </IconButton>
              <IconButton variant="ghost" size="xs" aria-label={_(msg`Cancel rename`)} onClick={cancelRename}>
                <X className="w-3 h-3" />
              </IconButton>
            </div>
          ) : (
            <>
              <span
                onDoubleClick={(e) => { e.stopPropagation(); beginRename(); }}
                title={displayName}
                className="text-left text-[11px] font-medium truncate flex-1"
                style={{ color: 'var(--text-strong)' }}
              >
                {displayName}
              </span>
              {region.consolidateLeafBranch && (
                <GitMerge
                  data-testid={`roi-consolidated-badge-${region.id}`}
                  className="w-3 h-3 shrink-0"
                  style={{ color: 'var(--accent)' }}
                />
              )}
              {region.locked && (
                <Lock
                  data-testid={`roi-locked-badge-${region.id}`}
                  className="w-3 h-3 shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                />
              )}
            </>
          )}
        </div>

        {!renaming && (
          <span
            data-testid={`roi-metrics-${region.id}`}
            className="font-mono tabular-nums text-[9.5px] shrink-0"
            style={{ color: 'var(--text-muted)' }}
          >
            {metricText}
          </span>
        )}
      </div>

      {/* Line 2: Compact Stack Name dropdown (or static badge for virtual Islands ROI) */}
      <div className="flex items-center justify-between gap-1.5 min-w-0" onClick={(e) => e.stopPropagation()}>
        {isVirtualIslands ? (
          <div
            data-testid={`roi-islands-badge-${region.id}`}
            className="flex-1 min-w-0 truncate rounded border px-2 py-0.5 text-[10.5px] font-medium"
            style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            {islandsBadgeLabel}
          </div>
        ) : (
          <div
            className="relative flex-1 min-w-0"
            onMouseEnter={() => setStackHovered(true)}
            onMouseLeave={() => setStackHovered(false)}
          >
            <select
              data-testid={`roi-stack-select-${region.id}`}
              aria-label={_(msg`Assign region stack`)}
              title={stackTooltip}
              disabled={region.locked}
              value={stackOptionValue}
              onChange={(e) => onAssignStack(e.target.value)}
              className="ui-select ui-select-filled !h-6 !min-h-0 !py-0 !pl-2 !pr-6 !text-[10.5px] w-full"
            >
              {stackOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            {stackHovered && (
              <div
                role="tooltip"
                data-testid={`roi-stack-tooltip-${region.id}`}
                className="pointer-events-none absolute left-0 bottom-full mb-1 z-30 max-w-[260px] rounded border px-2 py-1 text-[10px] leading-snug shadow-lg"
                style={{ background: 'var(--surface-0)', borderColor: 'var(--border-strong)', color: 'var(--text-strong)' }}
              >
                {stackTooltip}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
