'use client';

import React, { useMemo, useState } from 'react';
import { Check, Lock, Plus, Save, Shield, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton, Input, Select } from '@/components/atoms';
import { NumberInput } from '@/components/ui/NumberInput';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import type { SupportPreset } from '@/supports/Settings/types';
import {
  STAGE_COLORS, isBuiltInColorSlotId, type ColorSlot, type ModifierOperationType, type ModifierStageConfig,
  type SlotBrushConfig, type SlotPipelineConfig,
} from '../core/types';
import {
  BUILT_IN_PRESET_IDS, modifierStagesStructurallyEqual, resolvePresetDefaults, resolvePresetOperations, type SavedPainterPipelinePreset,
} from '../state/presetLibrary';
import { clampBlockerBufferMm } from './brushSliderMath';
import { getTranslatedSlotName } from './ColorSlotBar';
import { PainterLitToggle } from './PainterLitToggle';
import { BUILT_IN_PRESET_LABELS } from './PresetManagerPane';
import { SlotAssociatedBrushCard } from './SlotAssociatedBrushCard';
import { SlotModifierCard } from './SlotModifierCard';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const ADD_STAGE_BUTTONS: ReadonlyArray<{ type: ModifierOperationType; label: MessageDescriptor }> = [
  { type: 'minima', label: msg`Minima` },
  { type: 'perimeter', label: msg`Perimeter` },
  { type: 'infill', label: msg`Infill` },
];

const formatContacts = (n: string, t: TranslateFn) => t(msg`${n} contacts`);

function isSlotConfigModified(
  isBlocker: boolean,
  slot: ColorSlot,
  slotConfig: SlotPipelineConfig,
  savedPresets: readonly SavedPainterPipelinePreset[],
): boolean {
  if (isBlocker || !slot.presetId) return false;
  const baseOps = resolvePresetOperations(slot.id, slot.presetId, savedPresets);
  if (baseOps === null) return false;
  if (!modifierStagesStructurallyEqual(slotConfig.operations, baseOps)) return true;
  const baseMeta = resolvePresetDefaults(slot.presetId, savedPresets);
  if (baseMeta === null) return false;
  return (
    (slotConfig.supportPresetId ?? null) !== (baseMeta.supportPresetId ?? null) ||
    Boolean(slotConfig.autoBrace) !== baseMeta.autoBrace
  );
}

export interface PlacementStackEditorPaneProps {
  slot: ColorSlot;
  slotConfig: SlotPipelineConfig;
  savedPresets: readonly SavedPainterPipelinePreset[];
  studioPresets: readonly SupportPreset[];
  slotContactCount: number | null;
  onApplyPreset: (presetId: string) => void;
  onSaveCustomPreset: (name: string) => SavedPainterPipelinePreset | null;
  onUpdateBlockerBuffer: (bufferMm: number) => void;
  onUpdateSupportPreset: (presetId: string | null) => void;
  onUpdateAutoBrace: (enabled: boolean) => void;
  onUpdateSlotBrush?: (brush: SlotBrushConfig | undefined) => void;
  onToggleSidebarVisible?: (visible: boolean) => void;
  onAddOperation: (type: ModifierOperationType) => void;
  onUpdateOperation: (stageId: string, patch: Partial<ModifierStageConfig>) => void;
  onRemoveOperation: (stageId: string) => void;
  onReorderOperation: (fromIndex: number, toIndex: number) => void;
}

export const PlacementStackEditorPane: React.FC<PlacementStackEditorPaneProps> = ({
  slot, slotConfig, savedPresets, studioPresets, slotContactCount,
  onApplyPreset, onSaveCustomPreset, onUpdateBlockerBuffer, onUpdateSupportPreset, onUpdateAutoBrace, onUpdateSlotBrush, onToggleSidebarVisible,
  onAddOperation, onUpdateOperation, onRemoveOperation, onReorderOperation,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [savingNew, setSavingNew] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');

  const isBlocker = slot.id === 0 || slot.isBlocker;
  const isBuiltInLocked = isBuiltInColorSlotId(slot.id);
  const slotName = getTranslatedSlotName(slot, _);
  const activeCustomPreset = useMemo(
    () => (slot.presetId ? savedPresets.find((p) => p.id === slot.presetId) ?? null : null),
    [savedPresets, slot.presetId],
  );
  const isModified = useMemo(
    () => isSlotConfigModified(isBlocker, slot, slotConfig, savedPresets),
    [isBlocker, slot, slotConfig, savedPresets],
  );

  const commitSaveNew = () => {
    const trimmed = newPresetName.trim();
    if (!trimmed) return;
    if (onSaveCustomPreset(trimmed)) { setNewPresetName(''); setSavingNew(false); }
  };

  return (
    <div data-testid="placement-stack-editor-pane" className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-3.5 h-3.5 rounded-full shrink-0 border flex items-center justify-center" style={{ backgroundColor: slot.color, borderColor: 'var(--border-strong)' }}>
            {isBlocker && <Shield className="w-2.5 h-2.5" style={{ color: 'var(--accent-contrast)' }} />}
          </span>
          <span className="font-mono tabular-nums text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>[{slot.id}]</span>
          <h3 className="text-sm font-semibold truncate" style={{ color: 'var(--text-strong)' }}>{slotName}</h3>
          {isBuiltInLocked && (
            <span
              data-testid="builtin-slot-locked-badge"
              className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded"
              style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
            >
              <Lock className="w-2.5 h-2.5" />
              <Trans>Built-in (Locked)</Trans>
            </span>
          )}
          {!isBuiltInLocked && isModified && (
            <span data-testid="slot-modified-pill" className="text-[10px] font-semibold px-1.5 py-0.5 rounded" style={{ color: 'var(--accent)', background: 'color-mix(in srgb, var(--accent), var(--surface-0) 84%)' }}>
              <Trans>Modified</Trans>
            </span>
          )}
          {slotContactCount !== null && !isBlocker && (
            <span data-testid="editor-slot-contacts-badge" className="font-mono tabular-nums text-[10.5px] px-2 py-0.5 rounded border" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)', color: 'var(--text-strong)' }}>
              {formatContacts(fmt.number(slotContactCount), _)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {isBuiltInLocked && onToggleSidebarVisible && (
            <div className="flex items-center gap-1.5 pr-1">
              <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
                <Trans>Show in Sidebar</Trans>
              </span>
              <PainterLitToggle
                size="sm"
                data-testid={`modal-slot-sidebar-visible-${slot.id}`}
                label={_(msg`Show in Sidebar`)}
                checked={slot.sidebarVisible !== false}
                onChange={onToggleSidebarVisible}
              />
            </div>
          )}

          {!isBlocker && (
            <>
              <Select data-testid="editor-preset-select" aria-label={_(msg`Slot placement preset`)} disabled={isBuiltInLocked} value={slot.presetId ?? ''} onChange={(e) => { if (!isBuiltInLocked && e.target.value) onApplyPreset(e.target.value); }} className="h-7 w-64 sm:w-72 text-xs" style={{ minWidth: 260 }}>
                <option value="">{_(msg`Custom`)}</option>
                <optgroup label={_(msg`Built-in Presets`)}>
                  {BUILT_IN_PRESET_IDS.map((id) => <option key={id} value={id}>{_(BUILT_IN_PRESET_LABELS[id])}</option>)}
                </optgroup>
                {savedPresets.length > 0 && (
                  <optgroup label={_(msg`Custom Presets`)}>
                    {savedPresets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </optgroup>
                )}
              </Select>

              {!isBuiltInLocked && activeCustomPreset && (
                <Button variant="secondary" size="xs" data-testid="editor-save-preset-btn" onClick={() => onSaveCustomPreset(activeCustomPreset.name)} className="gap-1">
                  <Save className="w-3 h-3" /><Trans>Save</Trans>
                </Button>
              )}

              {!isBuiltInLocked && (savingNew ? (
                <div className="flex items-center gap-1">
                  <Input data-testid="editor-save-preset-name-input" aria-label={_(msg`New preset name`)} value={newPresetName} onChange={(e) => setNewPresetName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') commitSaveNew(); }} placeholder={_(msg`Preset name...`)} className="h-7 w-36 text-xs" />
                  <IconButton variant="surface" size="xs" data-testid="editor-save-preset-confirm-btn" aria-label={_(msg`Confirm save preset`)} disabled={!newPresetName.trim()} onClick={commitSaveNew}><Check className="w-3.5 h-3.5" /></IconButton>
                  <IconButton variant="ghost" size="xs" aria-label={_(msg`Cancel save preset`)} onClick={() => { setSavingNew(false); setNewPresetName(''); }}><X className="w-3.5 h-3.5" /></IconButton>
                </div>
              ) : (
                <Button variant="secondary" size="xs" data-testid="editor-save-new-preset-btn" onClick={() => setSavingNew(true)}><Trans>Save to New</Trans></Button>
              ))}
            </>
          )}
        </div>
      </div>

      {onUpdateSlotBrush && <SlotAssociatedBrushCard slot={slot} readOnly={isBuiltInLocked} onChangeBrush={onUpdateSlotBrush} />}

      {isBlocker ? (
        <div data-testid="modal-blocker-card" className="flex flex-col gap-3 rounded-xl border p-4 text-xs" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}>
          <p className="leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            <Trans>Slot 0 marks no-support regions. Any support contact within the standoff buffer is culled during preview, build, and automatic placement.</Trans>
          </p>
          <div className="flex items-center justify-between gap-3 pt-2 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
            <span className="font-medium" style={{ color: 'var(--text-strong)' }}><Trans>Standoff Buffer</Trans></span>
            <div className="flex items-center gap-1.5">
              <NumberInput data-testid="modal-blocker-buffer-input" aria-label={_(msg`Standoff Buffer`)} disabled={isBuiltInLocked} value={slot.blockerBufferMm ?? slotConfig.blockerBufferMm} min={0} max={10} step={0.05} onChange={(v) => onUpdateBlockerBuffer(clampBlockerBufferMm(v))} className="ui-input h-7 w-20 px-2 pr-5 text-right font-mono tabular-nums text-xs" />
              {/* i18n-ignore: SI unit */}
              <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>mm</span>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}>
            <label className="flex items-center gap-2">
              <span className="font-medium" style={{ color: 'var(--text-muted)' }}><Trans>Support Size</Trans></span>
              <Select
                data-testid="stack-support-size-select"
                aria-label={_(msg`Support Size`)}
                disabled={isBuiltInLocked}
                value={slotConfig.supportPresetId ?? 'studio'}
                onChange={(e) => { if (!isBuiltInLocked) onUpdateSupportPreset(e.target.value); }}
                className="h-7 w-36 text-xs"
              >
                {studioPresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>{translatePresetName(preset, _)}</option>
                ))}
                <option value="studio">{_(msg`Active Studio`)}</option>
              </Select>
            </label>
            <div className="flex items-center gap-2">
              <span className="font-medium" style={{ color: 'var(--text-muted)' }}><Trans>Auto-Brace</Trans></span>
              <PainterLitToggle
                size="sm"
                data-testid="stack-auto-brace-toggle"
                label={_(msg`Auto-Brace`)}
                disabled={isBuiltInLocked}
                checked={Boolean(slotConfig.autoBrace)}
                onChange={onUpdateAutoBrace}
              />
            </div>
          </div>

          {slotConfig.operations.length === 0 ? (
            <div className="rounded-lg border border-dashed p-5 text-center text-xs" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
              <Trans>No placement stages in this slot. Add a stage below.</Trans>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {slotConfig.operations.map((stage, index) => (
                <SlotModifierCard
                  key={stage.id}
                  stage={stage}
                  index={index}
                  totalCount={slotConfig.operations.length}
                  studioPresets={studioPresets}
                  inheritedSizingPresetId={slotConfig.supportPresetId ?? null}
                  defaultExpanded={index < 2}
                  readOnly={isBuiltInLocked}
                  onUpdate={(patch) => onUpdateOperation(stage.id, patch)}
                  onRemove={() => onRemoveOperation(stage.id)}
                  onMoveUp={() => onReorderOperation(index, index - 1)}
                  onMoveDown={() => onReorderOperation(index, index + 1)}
                />
              ))}
            </div>
          )}

          <div className="grid grid-cols-3 gap-2 pt-1">
            {ADD_STAGE_BUTTONS.map((btn) => (
              <Button key={btn.type} variant="secondary" size="sm" disabled={isBuiltInLocked} data-testid={`add-op-${btn.type}`} onClick={() => { if (!isBuiltInLocked) onAddOperation(btn.type); }} className="gap-1.5">
                <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: STAGE_COLORS[btn.type] }} />
                <Plus className="w-3.5 h-3.5" />
                <span>{_(btn.label)}</span>
              </Button>
            ))}
          </div>
        </>
      )}
    </div>
  );
};
