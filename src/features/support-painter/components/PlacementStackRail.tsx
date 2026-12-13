'use client';

import React from 'react';
import { Bookmark, Plus, Shield } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Button } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { BUILT_IN_SLOT_MAX_ID, DEFAULT_COLOR_SLOTS, type ColorSlot, type ColorSlotIndex, type SlotPipelineConfig } from '../core/types';
import { slotMatchesV4Default } from '../state/presetLibrary';
import type { PlacementStackModalTab } from '../viewport/viewportHoverState';
import { getTranslatedSlotName } from './ColorSlotBar';

export interface PlacementStackRailProps {
  slots: readonly ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  activeTab: PlacementStackModalTab;
  selectedSlotId: ColorSlotIndex;
  activeSlotId: ColorSlotIndex;
  slotFaceCounts: Partial<Record<ColorSlotIndex, number>>;
  customPresetCount: number;
  revealedSlots: ReadonlySet<ColorSlotIndex>;
  onSelectTab: (tab: PlacementStackModalTab) => void;
  onSelectSlot: (slotId: ColorSlotIndex) => void;
  onRevealNextCustomSlot: () => void;
}

export const PlacementStackRail: React.FC<PlacementStackRailProps> = ({
  slots,
  slotConfigs,
  activeTab,
  selectedSlotId,
  activeSlotId,
  slotFaceCounts,
  customPresetCount,
  revealedSlots,
  onSelectTab,
  onSelectSlot,
  onRevealNextCustomSlot,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();

  const visibleSlots = slots.filter((slot) => {
    if (slot.id <= BUILT_IN_SLOT_MAX_ID) return true;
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

  const hasHiddenCustomSlots = visibleSlots.length < slots.length;
  const presetsActive = activeTab === 'presets';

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
      <button
        type="button"
        data-testid="modal-rail-presets-tab"
        aria-current={presetsActive ? 'page' : undefined}
        onClick={() => onSelectTab('presets')}
        className="flex items-center justify-between gap-2 w-full rounded-lg border px-2.5 py-2 text-left transition-colors"
        style={{
          background: presetsActive ? 'color-mix(in srgb, var(--accent), var(--surface-0) 84%)' : 'var(--surface-0)',
          borderColor: presetsActive ? 'var(--accent)' : 'var(--border-subtle)',
          color: presetsActive ? 'var(--text-strong)' : 'var(--text-muted)',
        }}
      >
        <span className="flex items-center gap-2 text-xs font-semibold">
          <Bookmark className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
          <Trans>Placement Stack Presets</Trans>
        </span>
        <span
          className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded"
          style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
        >
          {fmt.number(customPresetCount)}
        </span>
      </button>

      <div className="pt-1 flex flex-col gap-1">
        <div
          className="px-1 text-[10px] font-semibold uppercase tracking-wider"
          style={{ color: 'var(--text-muted)' }}
        >
          <Trans>Color Slots</Trans>
        </div>

        {visibleSlots.map((slot) => {
          const isSelected = activeTab === 'slots' && slot.id === selectedSlotId;
          const isBlocker = slot.id === 0 || slot.isBlocker;
          const enabledStages = (slotConfigs[slot.id]?.operations ?? []).filter((op) => op.enabled).length;
          const slotLabel = getTranslatedSlotName(slot, _);

          return (
            <button
              key={slot.id}
              type="button"
              data-testid={`modal-rail-slot-${slot.id}`}
              aria-current={isSelected ? 'page' : undefined}
              onClick={() => {
                onSelectSlot(slot.id);
                onSelectTab('slots');
              }}
              className="flex items-center justify-between gap-2 w-full rounded-lg border px-2.5 py-2 text-left transition-colors"
              style={{
                background: isSelected
                  ? `color-mix(in srgb, ${slot.color}, var(--surface-0) 84%)`
                  : 'var(--surface-0)',
                borderColor: isSelected ? slot.color : 'var(--border-subtle)',
                color: isSelected ? 'var(--text-strong)' : 'var(--text-muted)',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="w-3 h-3 rounded-full shrink-0 border flex items-center justify-center"
                  style={{ backgroundColor: slot.color, borderColor: 'var(--border-strong)' }}
                >
                  {isBlocker && <Shield className="w-2 h-2" style={{ color: 'var(--accent-contrast)' }} />}
                </span>
                <span className="font-mono tabular-nums text-[10px] font-semibold shrink-0">[{slot.id}]</span>
                <span
                  className="text-xs font-medium truncate"
                  style={{ color: isSelected ? 'var(--text-strong)' : 'var(--text-strong)' }}
                >
                  {slotLabel}
                </span>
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
