'use client';

import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Crosshair, ScanEye } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getPresetById } from '@/supports/Settings/presets';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import { useSupportPainterStore } from '../state/store';
import { focusPainterRoiInViewport } from '../viewport/cameraFocusHelper';
import { subscribePainterHudScreenPos, type HudScreenPos } from '../viewport/viewportHoverState';
import { getTranslatedSlotName } from './ColorSlotBar';
import { painterLitChipStyle } from './PainterLitToggle';

type TranslateFn = (descriptor: MessageDescriptor) => string;

function formatSlotBadge(slotId: number, translate: TranslateFn): string {
  return translate(msg`Slot ${slotId}`);
}

export const ContextualEntityInfoHUD: React.FC = () => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();

  const isActive = useSupportPainterStore((s) => s.isActive);
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const entityHud = useSupportPainterStore((s) => s.entityHud);
  const slots = useSupportPainterStore((s) => s.slots);
  const regions = useSupportPainterStore((s) => s.regions);
  const isolation = useSupportPainterStore((s) => s.isolation);
  const setIsolation = useSupportPainterStore((s) => s.setIsolation);
  const hudRootRef = useRef<HTMLDivElement>(null);
  const isHudVisible = Boolean(isActive && entityHud && entityHud.visible);

  useEffect(() => {
    if (!isHudVisible) return;
    const applyPos = (pos: HudScreenPos) => {
      if (hudRootRef.current) {
        hudRootRef.current.style.transform = `translate3d(${pos.x + 16}px, ${pos.y - 40}px, 0)`;
      }
    };
    return subscribePainterHudScreenPos(applyPos);
  }, [isHudVisible]);

  if (!isHudVisible || !entityHud || typeof document === 'undefined') return null;

  const slot = entityHud.slotId !== undefined
    ? slots.find((s) => s.id === entityHud.slotId)
    : undefined;
  const isIsolated = isolation.isIsolated && isolation.isolatedRegionId === entityHud.regionId;
  const preset = slot && !slot.isBlocker && slot.presetId ? getPresetById(slot.presetId) : undefined;
  const presetDisplay = preset
    ? translatePresetName(preset, _)
    : entityHud.presetLabel
      ? entityHud.presetLabel
      : slot?.isBlocker
        ? _(msg`Blocker`)
        : _(msg`Studio`);

  const handleToggleIsolate = (regionId: string) => {
    if (isIsolated) {
      setIsolation({ isIsolated: false, isolatedRegionId: null, isInverted: false });
    } else {
      setIsolation({ isIsolated: true, isolatedRegionId: regionId, isInverted: false });
    }
  };

  return createPortal(
    <div
      ref={hudRootRef}
      data-testid="contextual-entity-info-hud"
      className="fixed top-0 left-0 z-40 pointer-events-auto select-none"
      style={{
        transform: `translate3d(${entityHud.screenPosition.x + 16}px, ${entityHud.screenPosition.y - 40}px, 0)`,
      }}
    >
      <div
        className="flex flex-col gap-1.5 p-2.5 rounded-lg border shadow-xl text-xs min-w-[216px]"
        style={{
          background: 'var(--surface-0)',
          borderColor: 'var(--border-strong)',
          color: 'var(--text-strong)',
        }}
      >
        <div
          className="flex items-center justify-between gap-2 border-b pb-1.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <div
              className="w-2.5 h-2.5 rounded-full shrink-0 border"
              style={{
                backgroundColor: slot ? slot.color : 'var(--accent)',
                borderColor: 'var(--border-strong)',
              }}
            />
            <span className="font-semibold truncate" style={{ color: 'var(--text-strong)' }}>
              {slot ? getTranslatedSlotName(slot, _) : _(msg`Painted Region`)}
            </span>
          </div>
          {entityHud.slotId !== undefined && (
            <span
              className="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums shrink-0"
              style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
            >
              {formatSlotBadge(entityHud.slotId, _)}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-x-2.5 gap-y-1 text-[11px]">
          <div className="flex items-center justify-between gap-1">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Faces:</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>
              {fmt.number(entityHud.faceCount)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Area:</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>
              {fmt.quantity(entityHud.surfaceAreaMm2, 1, 'mm2')}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Overhang:</Trans></span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>
              {fmt.quantity(entityHud.meanOverhangAngleDeg, 0, 'degree')}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span style={{ color: 'var(--text-muted)' }}><Trans>Guidance:</Trans></span>
            <span className="font-mono tabular-nums truncate" style={{ color: 'var(--text-strong)' }}>
              {presetDisplay}
            </span>
          </div>
        </div>

        {entityHud.regionId && (
          <div
            className="flex items-center gap-1.5 pt-1 border-t"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <Button
              variant="secondary"
              size="xs"
              onClick={() => focusPainterRoiInViewport(entityHud.regionId!, regions, currentModelId)}
              title={_(msg`Snap Camera to ROI (Hotkey: F)`)}
              className="flex-1 gap-1"
            >
              <Crosshair className="w-3 h-3" style={{ color: 'var(--accent)' }} />
              <span><Trans>Snap (F)</Trans></span>
            </Button>

            <button
              type="button"
              data-testid="entity-hud-isolate-btn"
              aria-pressed={isIsolated}
              onClick={() => handleToggleIsolate(entityHud.regionId!)}
              title={_(msg`Solo Region Visibility (Shift+Ctrl+Click)`)}
              className="inline-flex items-center justify-center flex-1 gap-1 h-6 px-2 rounded border text-[10.5px] font-medium transition-colors"
              style={painterLitChipStyle(isIsolated)}
            >
              <ScanEye className="w-3 h-3" />
              <span>{isIsolated ? _(msg`Show All`) : _(msg`Solo`)}</span>
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};
