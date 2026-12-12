'use client';

import React from 'react';
import { Layers, Shield } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { useSupportPainterStore } from '../state/store';
import { getTranslatedSlotName } from './ColorSlotBar';

type TranslateFn = (descriptor: MessageDescriptor) => string;

function formatSlotTooltip(name: string, slotId: number, translate: TranslateFn): string {
  return translate(msg`${name} (Key: ${slotId})`);
}

export interface FloatingColorSlotDockProps {
  isRoiDockOpen: boolean;
  onToggleRoiDock: () => void;
}

export const FloatingColorSlotDock: React.FC<FloatingColorSlotDockProps> = ({
  isRoiDockOpen,
  onToggleRoiDock,
}) => {
  const { _ } = useLingui();
  const isActive = useSupportPainterStore((s) => s.isActive);
  const slots = useSupportPainterStore((s) => s.slots);
  const activeSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const setActiveSlotId = useSupportPainterStore((s) => s.setActiveSlotId);

  if (!isActive) return null;

  return (
    <div
      data-testid="floating-color-slot-dock"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 select-none pointer-events-auto"
    >
      <div
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full border shadow-2xl backdrop-blur-md"
        style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}
      >
        {slots.slice(0, 5).map((slot) => {
          const isSelected = slot.id === activeSlotId;
          const isBlocker = slot.id === 0 || slot.isBlocker;
          const slotLabel = getTranslatedSlotName(slot, _);

          return (
            <button
              key={slot.id}
              type="button"
              onClick={() => setActiveSlotId(slot.id)}
              title={formatSlotTooltip(slotLabel, slot.id, _)}
              aria-pressed={isSelected}
              className="relative flex items-center justify-center h-7 px-2.5 rounded-full transition-colors border"
              style={{
                borderColor: isSelected ? 'var(--accent)' : 'transparent',
                background: isSelected ? 'var(--surface-2)' : 'transparent',
                color: isSelected ? 'var(--text-strong)' : 'var(--text-muted)',
              }}
            >
              <div
                className="w-3 h-3 rounded-full flex items-center justify-center shrink-0 border"
                style={{ backgroundColor: slot.color, borderColor: 'var(--border-strong)' }}
              >
                {isBlocker && (
                  <Shield className="w-2 h-2" style={{ color: 'var(--accent-contrast)' }} />
                )}
              </div>

              <span
                className="ml-1.5 text-[11px] font-medium whitespace-nowrap"
                style={{ color: 'var(--text-strong)' }}
              >
                {slotLabel}
              </span>

              <span
                className="ml-1 text-[9.5px] font-mono tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                [{slot.id}]
              </span>

              {isSelected && (
                <div
                  className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-3.5 h-0.5 rounded-full"
                  style={{ backgroundColor: slot.color }}
                />
              )}
            </button>
          );
        })}

        <div className="w-px h-4 mx-0.5" style={{ background: 'var(--border-subtle)' }} />

        <button
          type="button"
          data-testid="floating-roi-dock-toggle"
          onClick={onToggleRoiDock}
          title={_(msg`Toggle ROI Manager (Hotkey: L)`)}
          aria-pressed={isRoiDockOpen}
          className="flex items-center gap-1 h-7 px-2 rounded-full text-[11px] font-medium transition-colors border"
          style={{
            borderColor: isRoiDockOpen ? 'var(--accent)' : 'transparent',
            background: isRoiDockOpen ? 'var(--surface-2)' : 'transparent',
            color: isRoiDockOpen ? 'var(--text-strong)' : 'var(--text-muted)',
          }}
        >
          <Layers className="w-3.5 h-3.5" />
          <span><Trans>ROIs</Trans></span>
          {/* i18n-ignore: keyboard shortcut key */}
          <span className="text-[9.5px] font-mono tabular-nums opacity-70">[L]</span>
        </button>
      </div>
    </div>
  );
};
