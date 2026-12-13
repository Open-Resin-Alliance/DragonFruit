'use client';

import React, { useState } from 'react';
import { Bookmark, ChevronDown, ChevronRight, EyeOff, FolderSync, Lock, Plus, Shield } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Button } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import {
  DEFAULT_COLOR_SLOTS,
  FIRST_CUSTOM_SLOT_ID,
  isBuiltInColorSlotId,
  type ColorSlot,
  type ColorSlotIndex,
  type SlotPipelineConfig,
} from '../core/types';
import {
  BUILT_IN_PAINTER_PRESETS,
  BUILT_IN_PRESET_IDS,
  PRESET_BRUSHES,
  slotMatchesV4Default,
  type SavedPainterPipelinePreset,
} from '../state/presetLibrary';
import { BUILT_IN_PRESET_LABELS } from '../state/roiStackOptions';
import { getTranslatedSlotName } from './ColorSlotBar';

export type PlacementStackModalSelection =
  | { kind: 'slot'; slotId: ColorSlotIndex }
  | { kind: 'preset'; presetId: string }
  | { kind: 'preset-io' };

const BUILT_IN_SLOT_DISPLAY_ORDER: readonly ColorSlotIndex[] = PRESET_BRUSHES.map((p) => p.slotId);

export interface PlacementStackRailProps {
  slots: readonly ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  savedPresets: readonly SavedPainterPipelinePreset[];
  selection: PlacementStackModalSelection;
  activeSlotId: ColorSlotIndex;
  slotFaceCounts: Partial<Record<ColorSlotIndex, number>>;
  revealedSlots: ReadonlySet<ColorSlotIndex>;
  onSelect: (next: PlacementStackModalSelection) => void;
  onCreateNewPreset: () => void;
  onRevealNextCustomSlot: () => void;
}

export const PlacementStackRail: React.FC<PlacementStackRailProps> = ({
  slots,
  slotConfigs,
  savedPresets,
  selection,
  activeSlotId,
  slotFaceCounts,
  revealedSlots,
  onSelect,
  onCreateNewPreset,
  onRevealNextCustomSlot,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [presetsExpanded, setPresetsExpanded] = useState(true);

  const selectedSlotId = selection.kind === 'slot' ? selection.slotId : null;
  const slotById = new Map<ColorSlotIndex, ColorSlot>(slots.map((s) => [s.id, s]));

  const orderedBuiltInSlots: ColorSlot[] = [];
  for (const id of BUILT_IN_SLOT_DISPLAY_ORDER) {
    const found = slotById.get(id);
    if (found) orderedBuiltInSlots.push(found);
  }

  const allCustomSlots = slots.filter((s) => s.id >= FIRST_CUSTOM_SLOT_ID);
  const visibleCustomSlots = allCustomSlots.filter((slot) => {
    const defaultSlot = DEFAULT_COLOR_SLOTS[slot.id];
    const config = slotConfigs[slot.id];
    return (
      slot.id === selectedSlotId ||
      slot.id === activeSlotId ||
      (slotFaceCounts[slot.id] ?? 0) > 0 ||
      revealedSlots.has(slot.id) ||
      (defaultSlot !== undefined && config !== undefined && !slotMatchesV4Default(slot, config, defaultSlot))
    );
  });

  const visibleSlots = [...orderedBuiltInSlots, ...visibleCustomSlots];
  const hasHiddenCustomSlots = visibleCustomSlots.length < allCustomSlots.length;
  const totalPresetCount = BUILT_IN_PRESET_IDS.length + savedPresets.length;
  const presetIoActive = selection.kind === 'preset-io';

  return (
    <aside
      aria-label={_(msg`Placement stack navigation`)}
      className="w-64 min-h-0 p-2.5 flex flex-col gap-2 overflow-y-auto custom-scrollbar shrink-0"
      style={{
        borderRight: '1px solid var(--border-subtle)',
        background:
          'linear-gradient(180deg, color-mix(in srgb, var(--surface-1), transparent 6%), color-mix(in srgb, var(--accent-secondary), var(--surface-1) 96%))',
      }}
    >
      <div className="flex flex-col gap-1">
        <button
          type="button"
          data-testid="modal-rail-presets-rollup"
          aria-expanded={presetsExpanded}
          onClick={() => setPresetsExpanded((v) => !v)}
          className="flex items-center justify-between gap-2 w-full rounded-lg border px-2.5 py-2 text-left transition-colors"
          style={{
            background: selection.kind === 'preset' || presetIoActive
              ? 'color-mix(in srgb, var(--accent), var(--surface-0) 88%)'
              : 'var(--surface-0)',
            borderColor: selection.kind === 'preset' || presetIoActive ? 'var(--accent)' : 'var(--border-subtle)',
            color: 'var(--text-strong)',
          }}
        >
          <span className="flex items-center gap-1.5 text-xs font-semibold min-w-0">
            {presetsExpanded
              ? <ChevronDown className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
              : <ChevronRight className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />}
            <Bookmark className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
            <span className="truncate"><Trans>Placement Stack Presets</Trans></span>
          </span>
          <span
            className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded shrink-0"
            style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
          >
            {fmt.number(totalPresetCount)}
          </span>
        </button>

        {presetsExpanded && (
          <div data-testid="modal-rail-presets-list" className="flex flex-col gap-1 pl-1.5 pt-0.5">
            {BUILT_IN_PRESET_IDS.map((id) => {
              const isSelected = selection.kind === 'preset' && selection.presetId === id;
              const stageCount = BUILT_IN_PAINTER_PRESETS[id].stages.length;
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`modal-rail-preset-${id}`}
                  aria-current={isSelected ? 'page' : undefined}
                  onClick={() => onSelect({ kind: 'preset', presetId: id })}
                  className="flex items-center justify-between gap-1.5 w-full rounded-md border px-2 py-1.5 text-left transition-colors"
                  style={{
                    background: isSelected
                      ? 'color-mix(in srgb, var(--accent), var(--surface-0) 84%)'
                      : 'var(--surface-0)',
                    borderColor: isSelected ? 'var(--accent)' : 'var(--border-subtle)',
                    color: isSelected ? 'var(--text-strong)' : 'var(--text-muted)',
                  }}
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    <Lock className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                    <span className="text-[11px] font-medium truncate" style={{ color: 'var(--text-strong)' }}>
                      {_(BUILT_IN_PRESET_LABELS[id])}
                    </span>
                  </span>
                  <span
                    className="font-mono tabular-nums text-[9.5px] px-1.5 py-0.5 rounded shrink-0"
                    style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                  >
                    {fmt.number(stageCount)}
                  </span>
                </button>
              );
            })}

            {savedPresets.map((preset) => {
              const isSelected = selection.kind === 'preset' && selection.presetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`modal-rail-preset-${preset.id}`}
                  aria-current={isSelected ? 'page' : undefined}
                  onClick={() => onSelect({ kind: 'preset', presetId: preset.id })}
                  className="flex items-center justify-between gap-1.5 w-full rounded-md border px-2 py-1.5 text-left transition-colors"
                  style={{
                    background: isSelected
                      ? 'color-mix(in srgb, var(--accent), var(--surface-0) 84%)'
                      : 'var(--surface-0)',
                    borderColor: isSelected ? 'var(--accent)' : 'var(--border-subtle)',
                    color: isSelected ? 'var(--text-strong)' : 'var(--text-muted)',
                  }}
                >
                  <span className="text-[11px] font-medium truncate" style={{ color: 'var(--text-strong)' }}>
                    {preset.name}
                  </span>
                  <span
                    className="font-mono tabular-nums text-[9.5px] px-1.5 py-0.5 rounded shrink-0"
                    style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                  >
                    {fmt.number(preset.operations.length)}
                  </span>
                </button>
              );
            })}

            <div className="grid grid-cols-1 gap-1 pt-0.5">
              <Button
                variant="secondary"
                size="xs"
                data-testid="modal-rail-new-preset-btn"
                onClick={onCreateNewPreset}
                className="w-full justify-start gap-1.5"
              >
                <Plus className="w-3 h-3" />
                <Trans>New Stack Preset</Trans>
              </Button>
              <Button
                variant="secondary"
                size="xs"
                data-testid="modal-rail-presets-tab"
                aria-current={presetIoActive ? 'page' : undefined}
                onClick={() => onSelect({ kind: 'preset-io' })}
                className="w-full justify-start gap-1.5"
                style={presetIoActive ? { borderColor: 'var(--accent)', color: 'var(--text-strong)' } : undefined}
              >
                <FolderSync className="w-3 h-3" />
                <Trans>Import / Export</Trans>
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="pt-1 flex flex-col gap-1">
        <div
          className="px-1 text-[10px] font-semibold uppercase tracking-wider"
          style={{ color: 'var(--text-muted)' }}
        >
          <Trans>Color Slots</Trans>
        </div>

        {visibleSlots.map((slot) => {
          const isSelected = selection.kind === 'slot' && slot.id === selection.slotId;
          const isBlocker = slot.id === 0 || slot.isBlocker;
          const isBuiltIn = isBuiltInColorSlotId(slot.id);
          const isHiddenInSidebar = slot.sidebarVisible === false;
          const enabledStages = (slotConfigs[slot.id]?.operations ?? []).filter((op) => op.enabled).length;
          const slotLabel = getTranslatedSlotName(slot, _);

          return (
            <button
              key={slot.id}
              type="button"
              data-testid={`modal-rail-slot-${slot.id}`}
              aria-current={isSelected ? 'page' : undefined}
              onClick={() => onSelect({ kind: 'slot', slotId: slot.id })}
              className="flex items-center justify-between gap-1.5 w-full rounded-lg border px-2.5 py-2 text-left transition-colors"
              style={{
                background: isSelected
                  ? `color-mix(in srgb, ${slot.color}, var(--surface-0) 84%)`
                  : 'var(--surface-0)',
                borderColor: isSelected ? slot.color : 'var(--border-subtle)',
                color: isSelected ? 'var(--text-strong)' : 'var(--text-muted)',
                opacity: isHiddenInSidebar ? 0.65 : 1,
              }}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className="w-3 h-3 rounded-full shrink-0 border flex items-center justify-center"
                  style={{ backgroundColor: slot.color, borderColor: 'var(--border-strong)' }}
                >
                  {isBlocker && <Shield className="w-2 h-2" style={{ color: 'var(--accent-contrast)' }} />}
                </span>
                {isBuiltIn && (
                  <Lock className="w-2.5 h-2.5 shrink-0" style={{ color: 'var(--text-muted)' }} aria-hidden="true" />
                )}
                <span className="text-xs font-medium truncate" style={{ color: 'var(--text-strong)' }}>
                  {slotLabel}
                </span>
                {isHiddenInSidebar && (
                  <EyeOff
                    data-testid={`modal-rail-slot-hidden-${slot.id}`}
                    className="w-3 h-3 shrink-0"
                    style={{ color: 'var(--text-muted)' }}
                    aria-hidden="true"
                  />
                )}
              </div>

              <span
                className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded shrink-0"
                style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
              >
                {isBlocker ? <Trans>Blocker</Trans> : fmt.number(enabledStages)}
              </span>
            </button>
          );
        })}

        {hasHiddenCustomSlots && (
          <Button
            variant="secondary"
            size="xs"
            data-testid="modal-reveal-custom-slot-btn"
            onClick={onRevealNextCustomSlot}
            className="w-full mt-1 gap-1"
          >
            <Plus className="w-3 h-3" />
            <Trans>Add Custom Slot</Trans>
          </Button>
        )}
      </div>
    </aside>
  );
};
