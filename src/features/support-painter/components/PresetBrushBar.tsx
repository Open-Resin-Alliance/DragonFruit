'use client';

import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Eye, EyeOff, Lock, Plus, Shield, SlidersHorizontal, Unlock } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import {
  FIRST_CUSTOM_SLOT_ID, isBuiltInColorSlotId, type ColorSlot, type ColorSlotIndex,
  type ModifierOperationType, type SlotPipelineConfig,
} from '../core/types';
import { PRESET_BRUSHES, type PresetBrushId } from '../state/presetBrushes';
import { formatCompactCount } from './brushSliderMath';
import { getTranslatedSlotName } from './ColorSlotBar';
import { painterLitChipStyle } from './PainterLitToggle';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const PRESET_BRUSH_LABELS: Record<PresetBrushId, MessageDescriptor> = {
  'medium-foundation': msg`Medium Foundation`,
  structure: msg`Structure`,
  'path-follow': msg`Path Follow`,
  'snap-line': msg`Snap Line`,
  contour: msg`Contour`,
  crevice: msg`Crevice`,
  'perimeter-demo': msg`Perimeter Demo`,
  'free-region': msg`Free Region`,
  'heavy-anchor': msg`Heavy Anchor`,
  'support-blocker': msg`Support Blocker`,
};

const STAGE_SHORT_LABELS: Record<ModifierOperationType, MessageDescriptor> = {
  minima: msg`Minima`,
  perimeter: msg`Perimeter`,
  infill: msg`Infill`,
};

const formatToggleVisibleLabel = (name: string, visible: boolean, t: TranslateFn) =>
  visible ? t(msg`Hide ${name}`) : t(msg`Show ${name}`);
const formatToggleLockLabel = (name: string, locked: boolean, t: TranslateFn) =>
  locked ? t(msg`Unlock ${name}`) : t(msg`Lock ${name}`);
const formatBlockerStandoff = (dist: string, t: TranslateFn) => t(msg`${dist} standoff`);

export interface PresetBrushBarProps {
  slots: readonly ColorSlot[];
  activeSlotId: ColorSlotIndex;
  activePresetBrushId: PresetBrushId | null;
  slotStats?: Partial<Record<ColorSlotIndex, { faceCount: number; areaMm2?: number }>>;
  slotConfigs?: Record<ColorSlotIndex, SlotPipelineConfig>;
  onSelectPresetBrush: (presetBrushId: PresetBrushId) => void;
  onSelectCustomSlot: (slotId: ColorSlotIndex) => void;
  onToggleVisible?: (slotId: ColorSlotIndex) => void;
  onToggleLocked?: (slotId: ColorSlotIndex) => void;
  onEditStack?: (slotId: ColorSlotIndex) => void;
  className?: string;
}

export const PresetBrushBar: React.FC<PresetBrushBarProps> = ({
  slots, activeSlotId, activePresetBrushId, slotStats, slotConfigs,
  onSelectPresetBrush, onSelectCustomSlot, onToggleVisible, onToggleLocked, onEditStack, className = '',
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [customOpen, setCustomOpen] = useState(false);

  const customSlots = slots.filter((s) => s.id >= FIRST_CUSTOM_SLOT_ID);
  const showCustomSlots = customOpen || activeSlotId >= FIRST_CUSTOM_SLOT_ID;
  const activeSlot = slots.find((s) => s.id === activeSlotId) ?? slots[0];
  const activeIsBlocker = activeSlot.id === 0 || activeSlot.isBlocker;
  const activeIsBuiltIn = isBuiltInColorSlotId(activeSlot.id);
  const isUnconfiguredCustom = activeSlot.id >= FIRST_CUSTOM_SLOT_ID && !activeSlot.stackConfigured;
  const activeSlotLabel = getTranslatedSlotName(activeSlot, _);

  const visiblePresets = PRESET_BRUSHES.filter((preset) => {
    const slot = slots.find((s) => s.id === preset.slotId);
    return slot?.sidebarVisible !== false;
  });
  const visibleEnforcerCount = visiblePresets.filter((preset) => {
    const slot = slots.find((s) => s.id === preset.slotId);
    return preset.slotId !== 0 && !slot?.isBlocker;
  }).length;
  const blockerSpanFull = visibleEnforcerCount % 2 === 0;

  const activeSummaryText = (() => {
    if (activeIsBlocker) return formatBlockerStandoff(fmt.quantity(activeSlot.blockerBufferMm ?? 0.1, 1, 'mm'), _);
    const ops = slotConfigs?.[activeSlot.id]?.operations;
    if (!ops) return activeSlotLabel;
    const enabled = ops.filter((op) => op.enabled);
    if (enabled.length === 0) return _(msg`No active stages`);
    return enabled.map((op) => _(STAGE_SHORT_LABELS[op.type])).join(' · ');
  })();

  return (
    <div
      data-testid="preset-brush-bar"
      className={`flex flex-col gap-1.5 p-1.5 rounded-md border select-none ${className}`}
      style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="grid grid-cols-2 gap-1" role="group" aria-label={_(msg`Preset Brushes`)}>
        {visiblePresets.map((preset) => {
          const slot = slots.find((s) => s.id === preset.slotId);
          const color = slot?.color ?? 'var(--accent)';
          const isBlocker = preset.slotId === 0 || Boolean(slot?.isBlocker);
          const isActive = activePresetBrushId === preset.id || (activePresetBrushId === null && activeSlotId === preset.slotId);
          const faceCount = slotStats?.[preset.slotId]?.faceCount ?? 0;
          const label = _(PRESET_BRUSH_LABELS[preset.id]);

          return (
            <button
              key={preset.id}
              type="button"
              data-testid={`preset-brush-${preset.id}`}
              data-active={isActive ? 'true' : 'false'}
              aria-pressed={isActive}
              title={`${label} [${preset.slotId}]`}
              onClick={() => onSelectPresetBrush(preset.id)}
              onDoubleClick={() => onEditStack?.(preset.slotId)}
              className={`relative flex items-center gap-1.5 h-7 px-2 rounded border text-[10.5px] font-medium text-left transition-colors ${isBlocker && blockerSpanFull ? 'col-span-2' : ''}`}
              style={{ ...painterLitChipStyle(isActive, color), opacity: slot?.visible === false ? 0.55 : 1 }}
            >
              <span
                className="w-3 h-3 rounded-full flex items-center justify-center border shrink-0"
                style={{ backgroundColor: color, borderColor: isActive ? 'var(--text-strong)' : 'var(--border-strong)' }}
              >
                {isBlocker && <Shield className="w-2 h-2" style={{ color: 'var(--accent-contrast)' }} />}
              </span>
              <span className="flex-1 min-w-0 whitespace-nowrap overflow-hidden text-ellipsis">{label}</span>
              {faceCount > 0 && (
                <span
                  data-testid={`slot-face-count-${preset.slotId}`}
                  className="font-mono tabular-nums text-[8.5px] px-1 rounded shrink-0"
                  style={{ background: 'var(--surface-0)', color: 'var(--text-muted)' }}
                >
                  {formatCompactCount(faceCount)}
                </span>
              )}
              {slot && (!slot.visible || slot.locked) && (
                <span className="flex items-center gap-0.5 shrink-0">
                  {!slot.visible && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: 'var(--danger)' }} />}
                  {slot.locked && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: 'var(--accent)' }} />}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {customSlots.length > 0 && (
        <div className="flex flex-col gap-1">
          <button
            type="button"
            data-testid="custom-slots-toggle-btn"
            aria-expanded={showCustomSlots}
            onClick={() => setCustomOpen((v) => !v)}
            className="flex items-center justify-between gap-1 px-1 py-0.5 text-[10px] font-medium transition-colors"
            style={{ color: 'var(--text-muted)' }}
          >
            <span className="inline-flex items-center gap-1">
              <Plus className="w-3 h-3" />
              <Trans>Custom Slots</Trans>
            </span>
            {showCustomSlots ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          </button>

          {showCustomSlots && (
            <div data-testid="custom-slots-strip" className="grid grid-cols-3 gap-1">
              {customSlots.map((slot) => {
                const isActive = activeSlotId === slot.id;
                const slotLabel = getTranslatedSlotName(slot, _);
                return (
                  <button
                    key={slot.id}
                    type="button"
                    data-testid={`custom-slot-${slot.id}`}
                    data-active={isActive ? 'true' : 'false'}
                    aria-pressed={isActive}
                    title={`${slotLabel} [${slot.id}]`}
                    onClick={() => onSelectCustomSlot(slot.id)}
                    onDoubleClick={() => onEditStack?.(slot.id)}
                    className="flex items-center gap-1 h-6 px-1.5 rounded border text-[9.5px] font-medium min-w-0 transition-colors"
                    style={painterLitChipStyle(isActive, slot.color)}
                  >
                    <span className="w-2.5 h-2.5 rounded-full border shrink-0" style={{ backgroundColor: slot.color, borderColor: 'var(--border-strong)' }} />
                    <span className="truncate">{slotLabel}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div data-testid="active-slot-summary" className="flex flex-col gap-1 pt-1.5 border-t text-[10.5px]" style={{ borderColor: 'var(--border-subtle)' }}>
        <div data-testid="active-slot-summary-row-1" className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <span className="w-2.5 h-2.5 rounded-full shrink-0 border" style={{ backgroundColor: activeSlot.color, borderColor: 'var(--border-strong)' }} />
            <span className="font-semibold truncate" style={{ color: 'var(--text-strong)' }}>{activeSlotLabel}</span>
            {activeIsBuiltIn && (
              <Lock className="w-2.5 h-2.5 shrink-0" style={{ color: 'var(--text-muted)' }} aria-hidden="true" />
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {onToggleLocked && !activeIsBuiltIn && (
              <button
                type="button"
                data-testid={`slot-lock-${activeSlot.id}`}
                aria-pressed={activeSlot.locked}
                aria-label={formatToggleLockLabel(activeSlotLabel, activeSlot.locked, _)}
                title={formatToggleLockLabel(activeSlotLabel, activeSlot.locked, _)}
                onClick={() => onToggleLocked(activeSlot.id)}
                className="inline-flex items-center justify-center h-6 w-6 rounded border transition-colors"
                style={painterLitChipStyle(activeSlot.locked)}
              >
                {activeSlot.locked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
              </button>
            )}
            {onEditStack && (
              <Button variant="tinted-accent" size="xs" data-testid="edit-slot-stack-btn" onClick={() => onEditStack(activeSlot.id)} className="!h-6 px-1.5 text-[10px] gap-1">
                {isUnconfiguredCustom ? (
                  <><Plus className="w-2.5 h-2.5" /><Trans>Add Stack</Trans></>
                ) : (
                  <><SlidersHorizontal className="w-2.5 h-2.5" /><Trans>Edit Stack</Trans></>
                )}
              </Button>
            )}
          </div>
        </div>

        <div data-testid="active-slot-summary-row-2" className="flex items-center justify-between gap-1.5">
          <span
            data-testid={activeIsBlocker ? 'blocker-standoff-badge' : `slot-badge-${activeSlot.id}`}
            className="text-[10px] truncate flex-1 min-w-0"
            style={{ color: 'var(--text-muted)' }}
          >
            {activeSummaryText}
          </span>
          {onToggleVisible && (
            <button
              type="button"
              data-testid={`slot-visible-${activeSlot.id}`}
              aria-pressed={activeSlot.visible}
              aria-label={formatToggleVisibleLabel(activeSlotLabel, activeSlot.visible, _)}
              title={formatToggleVisibleLabel(activeSlotLabel, activeSlot.visible, _)}
              onClick={() => onToggleVisible(activeSlot.id)}
              className="inline-flex items-center justify-center h-6 w-6 rounded border shrink-0 transition-colors"
              style={painterLitChipStyle(activeSlot.visible)}
            >
              {activeSlot.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" style={{ color: 'var(--danger)' }} />}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
