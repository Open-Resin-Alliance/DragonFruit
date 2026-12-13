'use client';

import React, { useState } from 'react';
import { Eye, EyeOff, Lock, Plus, Shield, SlidersHorizontal, Unlock } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getPresetById } from '@/supports/Settings/presets';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import { DEFAULT_COLOR_SLOTS, type ColorSlot, type ColorSlotIndex, type SlotPipelineConfig } from '../core/types';
import { slotMatchesV4Default } from '../state/presetLibrary';
import { formatCompactCount } from './brushSliderMath';
import { painterLitChipStyle } from './PainterLitToggle';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const DEFAULT_SLOT_LABELS: Record<ColorSlotIndex, MessageDescriptor> = {
  0: msg({ message: 'Support Blocker', comment: 'Support Painter Slot 0 default name' }),
  1: msg({ message: 'Heavy Anchor', comment: 'Support Painter Slot 1 default name' }),
  2: msg({ message: 'Structure', comment: 'Support Painter Slot 2 default name' }),
  3: msg({ message: 'Free Region', comment: 'Support Painter Slot 3 default name' }),
  4: msg({ message: 'Path Follow', comment: 'Support Painter Slot 4 default name' }),
  5: msg({ message: 'Contour', comment: 'Support Painter Slot 5 default name' }),
  6: msg({ message: 'Crevice', comment: 'Support Painter Slot 6 default name' }),
  7: msg({ message: 'Medium Foundation', comment: 'Support Painter Slot 7 default name' }),
  8: msg({ message: 'Snap Line', comment: 'Support Painter Slot 8 default name' }),
  9: msg({ message: 'Perimeter Demo', comment: 'Support Painter Slot 9 default name' }),
  10: msg({ message: 'Custom Slot 1', comment: 'Support Painter Custom Slot 1 default name' }),
  11: msg({ message: 'Custom Slot 2', comment: 'Support Painter Custom Slot 2 default name' }),
  12: msg({ message: 'Custom Slot 3', comment: 'Support Painter Custom Slot 3 default name' }),
  13: msg({ message: 'Custom Slot 4', comment: 'Support Painter Custom Slot 4 default name' }),
  14: msg({ message: 'Custom Slot 5', comment: 'Support Painter Custom Slot 5 default name' }),
  15: msg({ message: 'Custom Slot 6', comment: 'Support Painter Custom Slot 6 default name' }),
};

export function getTranslatedSlotName(slot: ColorSlot, translate: TranslateFn): string {
  const defaultEntry = DEFAULT_COLOR_SLOTS.find((d) => d.id === slot.id);
  const descriptor = DEFAULT_SLOT_LABELS[slot.id];
  if (descriptor && defaultEntry && slot.name === defaultEntry.name) return translate(descriptor);
  return slot.name;
}

const formatSlotAriaLabel = (id: number, name: string, t: TranslateFn) => t(msg`Slot ${id}: ${name}`);
const formatToggleVisibleLabel = (name: string, visible: boolean, t: TranslateFn) =>
  visible ? t(msg`Hide ${name}`) : t(msg`Show ${name}`);
const formatToggleLockLabel = (name: string, locked: boolean, t: TranslateFn) =>
  locked ? t(msg`Unlock ${name}`) : t(msg`Lock ${name}`);
const formatStagesSummary = (count: number, spacing: string, t: TranslateFn) => t(msg`${count} stages · ${spacing}`);
const formatStagesCountOnly = (count: number, t: TranslateFn) => t(msg`${count} stages`);

export interface ColorSlotBarProps {
  slots: ColorSlot[];
  activeSlotId: ColorSlotIndex;
  slotStats?: Partial<Record<ColorSlotIndex, { faceCount: number; areaMm2?: number }>>;
  slotConfigs?: Record<ColorSlotIndex, SlotPipelineConfig>;
  onSelectSlot: (slotId: ColorSlotIndex) => void;
  onToggleVisible?: (slotId: ColorSlotIndex) => void;
  onToggleLocked?: (slotId: ColorSlotIndex) => void;
  onEditStack?: (slotId: ColorSlotIndex) => void;
  className?: string;
}

export const ColorSlotBar: React.FC<ColorSlotBarProps> = ({
  slots, activeSlotId, slotStats, slotConfigs, onSelectSlot, onToggleVisible, onToggleLocked, onEditStack, className = '',
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [revealedSlots, setRevealedSlots] = useState<Set<ColorSlotIndex>>(() => new Set());
  const [overflowOpen, setOverflowOpen] = useState(false);

  const isSlotVisible = (slot: ColorSlot): boolean => {
    if (slot.id <= 4) return true;
    const defaultSlot = DEFAULT_COLOR_SLOTS[slot.id];
    const config = slotConfigs?.[slot.id];
    return (
      slot.id === activeSlotId ||
      (slotStats?.[slot.id]?.faceCount ?? 0) > 0 ||
      revealedSlots.has(slot.id) ||
      (defaultSlot !== undefined && config !== undefined && !slotMatchesV4Default(slot, config, defaultSlot))
    );
  };

  const visibleSlots = slots.filter(isSlotVisible);
  const hiddenSlots = slots.filter((s) => !isSlotVisible(s));
  const activeSlot = slots.find((s) => s.id === activeSlotId) ?? slots[0];
  const activeIsBlocker = activeSlot.id === 0 || activeSlot.isBlocker;
  const activeSlotLabel = getTranslatedSlotName(activeSlot, _);

  const activeSummaryText = (() => {
    if (activeIsBlocker) return fmt.quantity(activeSlot.blockerBufferMm ?? 0.1, 1, 'mm');
    const ops = slotConfigs?.[activeSlot.id]?.operations;
    if (ops) {
      const enabled = ops.filter((op) => op.enabled);
      return enabled.length === 0
        ? formatStagesCountOnly(0, _)
        : formatStagesSummary(enabled.length, fmt.quantity(enabled[0].transferCurve.baseSpacingMm, 1, 'mm'), _);
    }
    const preset = activeSlot.presetId ? getPresetById(activeSlot.presetId) : undefined;
    return preset ? translatePresetName(preset, _) : activeSlotLabel;
  })();

  const handleRevealSlot = (slotId: ColorSlotIndex) => {
    setRevealedSlots((prev) => new Set(prev).add(slotId));
    setOverflowOpen(false);
    onSelectSlot(slotId);
  };

  return (
    <div className={`flex flex-col gap-1.5 p-1.5 rounded-md border select-none ${className}`} style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}>
      <div className="relative">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label={_(msg`Color Slots`)}>
          {visibleSlots.map((slot) => {
            const isActive = slot.id === activeSlotId;
            const faceCount = slotStats?.[slot.id]?.faceCount ?? 0;
            const isBlocker = slot.id === 0 || slot.isBlocker;
            const slotLabel = getTranslatedSlotName(slot, _);

            return (
              <button
                key={slot.id}
                type="button"
                role="tab"
                data-testid={`color-slot-${slot.id}`}
                data-active={isActive ? 'true' : 'false'}
                aria-selected={isActive}
                aria-label={formatSlotAriaLabel(slot.id, slotLabel, _)}
                title={`${slotLabel} [${slot.id}]`}
                onClick={() => onSelectSlot(slot.id)}
                onDoubleClick={() => onEditStack?.(slot.id)}
                className="relative flex items-center gap-1 h-7 px-1.5 rounded border transition-colors"
                style={{ ...painterLitChipStyle(isActive, slot.color), opacity: slot.visible ? 1 : 0.55 }}
              >
                <span data-testid={`slot-hotkey-${slot.id}`} className="font-mono tabular-nums text-[9.5px] font-semibold" style={{ color: isActive ? 'var(--text-strong)' : 'var(--text-muted)' }}>
                  [{slot.id}]
                </span>
                <span className="w-3.5 h-3.5 rounded-full flex items-center justify-center border shrink-0" style={{ backgroundColor: slot.color, borderColor: isActive ? 'var(--text-strong)' : 'var(--border-strong)' }}>
                  {isBlocker && <Shield className="w-2 h-2" style={{ color: 'var(--accent-contrast)' }} />}
                </span>
                {faceCount > 0 && (
                  <span data-testid={`slot-face-count-${slot.id}`} className="font-mono tabular-nums text-[8.5px] px-0.5 rounded" style={{ background: 'var(--surface-0)', color: 'var(--text-muted)' }}>
                    {formatCompactCount(faceCount)}
                  </span>
                )}
                {(!slot.visible || slot.locked) && (
                  <span className="absolute -top-1 -right-1 flex items-center gap-0.5">
                    {!slot.visible && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: 'var(--danger)' }} />}
                    {slot.locked && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: 'var(--accent)' }} />}
                  </span>
                )}
              </button>
            );
          })}

          {hiddenSlots.length > 0 && (
            <button
              type="button"
              data-testid="color-slot-overflow-btn"
              aria-expanded={overflowOpen}
              aria-label={_(msg`Reveal custom color slot`)}
              title={_(msg`Reveal custom color slot`)}
              onClick={() => setOverflowOpen((v) => !v)}
              className="flex items-center justify-center h-7 w-7 rounded border transition-colors"
              style={{ background: overflowOpen ? 'var(--surface-2)' : 'var(--surface-1)', borderColor: overflowOpen ? 'var(--accent)' : 'var(--border-subtle)', color: 'var(--text-muted)' }}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {overflowOpen && hiddenSlots.length > 0 && (
          <div data-testid="color-slot-overflow-popover" className="mt-1 flex flex-col gap-0.5 rounded-md border p-1 shadow-lg" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}>
            {hiddenSlots.map((slot) => (
              <button
                key={slot.id}
                type="button"
                data-testid={`color-slot-overflow-item-${slot.id}`}
                onClick={() => handleRevealSlot(slot.id)}
                className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[10.5px] text-left transition-colors hover:opacity-90"
                style={{ background: 'var(--surface-0)', color: 'var(--text-strong)' }}
              >
                <span className="w-2.5 h-2.5 rounded-full border shrink-0" style={{ backgroundColor: slot.color, borderColor: 'var(--border-strong)' }} />
                <span className="font-mono tabular-nums text-[9.5px]" style={{ color: 'var(--text-muted)' }}>[{slot.id}]</span>
                <span className="truncate font-medium">{getTranslatedSlotName(slot, _)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div data-testid="active-slot-summary" className="flex items-center justify-between gap-1.5 pt-1 border-t text-[10.5px]" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <span className="w-2.5 h-2.5 rounded-full shrink-0 border" style={{ backgroundColor: activeSlot.color, borderColor: 'var(--border-strong)' }} />
          <span className="font-semibold truncate" style={{ color: 'var(--text-strong)' }}>{activeSlotLabel}</span>
          <span data-testid={activeIsBlocker ? 'blocker-standoff-badge' : `slot-badge-${activeSlot.id}`} className="font-mono tabular-nums text-[9.5px] truncate" style={{ color: 'var(--text-muted)' }}>
            {activeSummaryText}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onToggleVisible && (
            <button type="button" data-testid={`slot-visible-${activeSlot.id}`} aria-pressed={activeSlot.visible} aria-label={formatToggleVisibleLabel(activeSlotLabel, activeSlot.visible, _)} title={formatToggleVisibleLabel(activeSlotLabel, activeSlot.visible, _)} onClick={() => onToggleVisible(activeSlot.id)} className="inline-flex items-center justify-center h-6 w-6 rounded border transition-colors" style={painterLitChipStyle(activeSlot.visible)}>
              {activeSlot.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" style={{ color: 'var(--danger)' }} />}
            </button>
          )}
          {onToggleLocked && (
            <button type="button" data-testid={`slot-lock-${activeSlot.id}`} aria-pressed={activeSlot.locked} aria-label={formatToggleLockLabel(activeSlotLabel, activeSlot.locked, _)} title={formatToggleLockLabel(activeSlotLabel, activeSlot.locked, _)} onClick={() => onToggleLocked(activeSlot.id)} className="inline-flex items-center justify-center h-6 w-6 rounded border transition-colors" style={painterLitChipStyle(activeSlot.locked)}>
              {activeSlot.locked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
            </button>
          )}
          {onEditStack && (
            <Button variant="tinted-accent" size="xs" data-testid="edit-slot-stack-btn" onClick={() => onEditStack(activeSlot.id)} className="!h-6 px-1.5 text-[10px] gap-1">
              <SlidersHorizontal className="w-2.5 h-2.5" /><Trans>Edit Stack...</Trans>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};
