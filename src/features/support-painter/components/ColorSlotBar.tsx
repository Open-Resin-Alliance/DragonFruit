'use client';

import React from 'react';
import { Eye, EyeOff, Lock, Shield, Unlock } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getPresetById } from '@/supports/Settings/presets';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import { DEFAULT_COLOR_SLOTS, type ColorSlot, type ColorSlotIndex } from '../core/types';
import { formatCompactCount } from './brushSliderMath';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const DEFAULT_SLOT_LABELS: Record<ColorSlotIndex, MessageDescriptor> = {
  0: msg({ message: 'Support Blocker', comment: 'Support Painter Slot 0 default name' }),
  1: msg({ message: 'Base & Anchor', comment: 'Support Painter Slot 1 default name' }),
  2: msg({ message: 'Structural', comment: 'Support Painter Slot 2 default name' }),
  3: msg({ message: 'Detail', comment: 'Support Painter Slot 3 default name' }),
  4: msg({ message: 'Fillet & Contour', comment: 'Support Painter Slot 4 default name' }),
  5: msg({ message: 'Custom Slot 5', comment: 'Support Painter Slot 5 default name' }),
  6: msg({ message: 'Custom Slot 6', comment: 'Support Painter Slot 6 default name' }),
  7: msg({ message: 'Custom Slot 7', comment: 'Support Painter Slot 7 default name' }),
  8: msg({ message: 'Custom Slot 8', comment: 'Support Painter Slot 8 default name' }),
  9: msg({ message: 'Custom Slot 9', comment: 'Support Painter Slot 9 default name' }),
};

export function getTranslatedSlotName(slot: ColorSlot, translate: TranslateFn): string {
  const defaultEntry = DEFAULT_COLOR_SLOTS.find((d) => d.id === slot.id);
  const descriptor = DEFAULT_SLOT_LABELS[slot.id];
  if (descriptor && defaultEntry && slot.name === defaultEntry.name) {
    return translate(descriptor);
  }
  return slot.name;
}

function formatSlotAriaLabel(slotId: number, slotName: string, translate: TranslateFn): string {
  return translate(msg`Slot ${slotId}: ${slotName}`);
}

function formatToggleVisibleLabel(slotName: string, visible: boolean, translate: TranslateFn): string {
  return visible ? translate(msg`Hide ${slotName}`) : translate(msg`Show ${slotName}`);
}

function formatToggleLockLabel(slotName: string, locked: boolean, translate: TranslateFn): string {
  return locked ? translate(msg`Unlock ${slotName}`) : translate(msg`Lock ${slotName}`);
}

export interface ColorSlotBarProps {
  slots: ColorSlot[];
  activeSlotId: ColorSlotIndex;
  slotStats?: Partial<Record<ColorSlotIndex, { faceCount: number; areaMm2?: number }>>;
  onSelectSlot: (slotId: ColorSlotIndex) => void;
  onToggleVisible?: (slotId: ColorSlotIndex) => void;
  onToggleLocked?: (slotId: ColorSlotIndex) => void;
  className?: string;
}

export const ColorSlotBar: React.FC<ColorSlotBarProps> = ({
  slots,
  activeSlotId,
  slotStats,
  onSelectSlot,
  onToggleVisible,
  onToggleLocked,
  className = '',
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();

  return (
    <div
      className={`grid grid-cols-5 gap-1 p-1.5 rounded-md border select-none ${className}`}
      style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}
      role="tablist"
      aria-label={_(msg`Color Slots`)}
    >
      {slots.map((slot) => {
        const isActive = slot.id === activeSlotId;
        const stats = slotStats?.[slot.id];
        const faceCount = stats?.faceCount ?? 0;
        const isBlocker = slot.id === 0 || slot.isBlocker;
        const slotLabel = getTranslatedSlotName(slot, _);
        const preset = !isBlocker && slot.presetId ? getPresetById(slot.presetId) : undefined;
        const badgeText = isBlocker
          ? fmt.quantity(slot.blockerBufferMm ?? 0.1, 1, 'mm')
          : preset
            ? translatePresetName(preset, _)
            : slotLabel;

        return (
          <div
            key={slot.id}
            className="relative flex flex-col rounded border transition-colors min-w-0"
            style={{
              background: isActive ? 'var(--surface-2)' : 'var(--surface-1)',
              borderColor: isActive ? 'var(--accent)' : 'var(--border-subtle)',
              opacity: slot.visible ? 1 : 0.55,
            }}
          >
            <button
              type="button"
              role="tab"
              data-testid={`color-slot-${slot.id}`}
              data-active={isActive ? 'true' : 'false'}
              aria-selected={isActive}
              aria-label={formatSlotAriaLabel(slot.id, slotLabel, _)}
              title={`${slotLabel} [${slot.id}]`}
              onClick={() => onSelectSlot(slot.id)}
              className="flex flex-col items-center justify-between w-full min-w-0 px-1 pt-1 pb-0.5 text-left"
            >
              <div className="flex items-center justify-between w-full gap-0.5">
                <span
                  data-testid={`slot-hotkey-${slot.id}`}
                  className="font-mono tabular-nums text-[9px] font-semibold"
                  style={{ color: isActive ? 'var(--text-strong)' : 'var(--text-muted)' }}
                >
                  [{slot.id}]
                </span>
                {faceCount > 0 && (
                  <span
                    data-testid={`slot-face-count-${slot.id}`}
                    className="font-mono tabular-nums text-[8.5px] px-1 rounded"
                    style={{ background: 'var(--surface-0)', color: 'var(--text-muted)' }}
                  >
                    {formatCompactCount(faceCount)}
                  </span>
                )}
              </div>

              <div className="my-1 flex items-center justify-center">
                <span
                  className="w-4 h-4 rounded-full flex items-center justify-center border shrink-0"
                  style={{
                    backgroundColor: slot.color,
                    borderColor: isActive ? 'var(--text-strong)' : 'var(--border-strong)',
                  }}
                >
                  {isBlocker && (
                    <Shield className="w-2.5 h-2.5" style={{ color: 'var(--accent-contrast)' }} />
                  )}
                </span>
              </div>

              <span
                data-testid={isBlocker ? 'blocker-standoff-badge' : `slot-badge-${slot.id}`}
                className={`w-full text-center text-[9px] leading-tight truncate ${isBlocker ? 'font-mono tabular-nums' : 'font-medium'}`}
                style={{ color: isActive ? 'var(--text-strong)' : 'var(--text-muted)' }}
              >
                {badgeText}
              </span>
            </button>

            {(onToggleVisible || onToggleLocked) && (
              <div
                className="flex items-center justify-between px-1 pb-0.5 pt-0.5 border-t"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                {onToggleVisible && (
                  <button
                    type="button"
                    data-testid={`slot-visible-${slot.id}`}
                    aria-label={formatToggleVisibleLabel(slotLabel, slot.visible, _)}
                    title={formatToggleVisibleLabel(slotLabel, slot.visible, _)}
                    onClick={(e) => { e.stopPropagation(); onToggleVisible(slot.id); }}
                    className="p-0.5 rounded hover:bg-white/10"
                    style={{ color: slot.visible ? 'var(--text-muted)' : 'var(--danger)' }}
                  >
                    {slot.visible ? <Eye className="w-2.5 h-2.5" /> : <EyeOff className="w-2.5 h-2.5" />}
                  </button>
                )}
                {onToggleLocked && (
                  <button
                    type="button"
                    data-testid={`slot-lock-${slot.id}`}
                    aria-label={formatToggleLockLabel(slotLabel, slot.locked, _)}
                    title={formatToggleLockLabel(slotLabel, slot.locked, _)}
                    onClick={(e) => { e.stopPropagation(); onToggleLocked(slot.id); }}
                    className="p-0.5 rounded hover:bg-white/10"
                    style={{ color: slot.locked ? 'var(--accent)' : 'var(--text-muted)' }}
                  >
                    {slot.locked ? <Lock className="w-2.5 h-2.5" /> : <Unlock className="w-2.5 h-2.5" />}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
