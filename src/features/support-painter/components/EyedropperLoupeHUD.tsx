'use client';

import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Pipette } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { useSupportPainterStore } from '../state/store';
import { subscribePainterHudScreenPos, type HudScreenPos } from '../viewport/viewportHoverState';
import { getTranslatedSlotName } from './ColorSlotBar';

export const EyedropperLoupeHUD: React.FC = () => {
  const { _ } = useLingui();
  const isActive = useSupportPainterStore((s) => s.isActive);
  const eyedropper = useSupportPainterStore((s) => s.eyedropper);
  const slots = useSupportPainterStore((s) => s.slots);
  const hudRootRef = useRef<HTMLDivElement>(null);
  const isLoupeVisible = Boolean(isActive && eyedropper.active);

  useEffect(() => {
    if (!isLoupeVisible) return;
    const applyPos = (pos: HudScreenPos) => {
      if (hudRootRef.current) {
        hudRootRef.current.style.transform = `translate3d(${pos.x}px, ${pos.y - 48}px, 0)`;
      }
    };
    return subscribePainterHudScreenPos(applyPos);
  }, [isLoupeVisible]);

  if (!isLoupeVisible || typeof document === 'undefined') return null;

  const slot = eyedropper.hoveredSlotId !== null
    ? slots.find((s) => s.id === eyedropper.hoveredSlotId)
    : undefined;
  const color = eyedropper.hoveredColor || 'var(--text-strong)';

  return createPortal(
    <div
      ref={hudRootRef}
      data-testid="eyedropper-loupe-hud"
      className="fixed top-0 left-0 pointer-events-none z-50 select-none"
      style={{
        transform: `translate3d(${eyedropper.screenPosition.x}px, ${eyedropper.screenPosition.y - 48}px, 0)`,
      }}
    >
      <div className="flex flex-col items-center gap-1 -translate-x-1/2 -translate-y-1/2">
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
