'use client';

import React from 'react';
import { createPortal } from 'react-dom';
import { Pipette } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { useSupportPainterStore } from '../state/store';
import { getTranslatedSlotName } from './ColorSlotBar';

export const EyedropperLoupeHUD: React.FC = () => {
  const { _ } = useLingui();
  const isActive = useSupportPainterStore((s) => s.isActive);
  const eyedropper = useSupportPainterStore((s) => s.eyedropper);
  const slots = useSupportPainterStore((s) => s.slots);

  if (!isActive || !eyedropper.active || typeof document === 'undefined') return null;

  const slot = eyedropper.hoveredSlotId !== null
    ? slots.find((s) => s.id === eyedropper.hoveredSlotId)
    : undefined;
  const color = eyedropper.hoveredColor || 'var(--text-strong)';

  return createPortal(
    <div
      data-testid="eyedropper-loupe-hud"
      className="fixed pointer-events-none z-50 select-none -translate-x-1/2 -translate-y-1/2"
      style={{
        left: `${eyedropper.screenPosition.x}px`,
        top: `${eyedropper.screenPosition.y - 48}px`,
      }}
    >
      <div className="flex flex-col items-center gap-1">
        <div
          className="relative w-16 h-16 rounded-full border-2 shadow-2xl overflow-hidden flex items-center justify-center"
          style={{ borderColor: 'var(--text-strong)', background: 'var(--surface-0)' }}
        >
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="w-full h-px opacity-45" style={{ background: 'var(--text-strong)' }} />
            <div className="absolute h-full w-px opacity-45" style={{ background: 'var(--text-strong)' }} />
            <div
              className="w-3 h-3 rounded-full border-2 shadow"
              style={{ backgroundColor: color, borderColor: 'var(--text-strong)' }}
            />
          </div>
          <Pipette
            className="absolute top-1 right-1 w-3 h-3 opacity-80"
            style={{ color: 'var(--text-strong)' }}
          />
        </div>

        <div
          className="flex items-center gap-1.5 px-2 py-0.5 rounded-full border shadow-lg text-[10px]"
          style={{
            background: 'var(--surface-0)',
            borderColor: 'var(--border-strong)',
            color: 'var(--text-strong)',
          }}
        >
          <div
            className="w-2 h-2 rounded-full border"
            style={{ backgroundColor: color, borderColor: 'var(--border-strong)' }}
          />
          <span className="font-semibold">
            {slot ? getTranslatedSlotName(slot, _) : _(msg`Unpainted`)}
          </span>
          {slot && (
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
              [{slot.id}]
            </span>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
