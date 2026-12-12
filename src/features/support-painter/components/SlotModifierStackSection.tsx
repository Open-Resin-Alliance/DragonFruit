'use client';

import React, { useEffect, useState } from 'react';
import { Bookmark, Plus, Shield } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, Toggle } from '@/components/atoms';
import { NumberInput } from '@/components/ui/NumberInput';
import { getPresetList, subscribeToPresets } from '@/supports/Settings/presets';
import type { SupportPreset } from '@/supports/Settings/types';
import type {
  ColorSlot,
  ModifierOperationType,
  ModifierStageConfig,
  SlotPipelineConfig,
} from '../core/types';
import type { ImportPresetsResult, SavedPainterPipelinePreset } from '../state/presetLibrary';
import { clampBlockerBufferMm } from './brushSliderMath';
import { getTranslatedSlotName } from './ColorSlotBar';
import { PresetLibraryPopover } from './PresetLibraryPopover';
import { SlotModifierCard } from './SlotModifierCard';

type TranslateFn = (descriptor: MessageDescriptor) => string;

function formatSlotRulesHeading(slotId: number, slotName: string, translate: TranslateFn): string {
  return translate(msg`Slot ${slotId}: ${slotName}`);
}

const ADD_OP_BUTTONS: ReadonlyArray<{ type: ModifierOperationType; label: MessageDescriptor }> = [
  { type: 'minima', label: msg`Minima` },
  { type: 'perimeter', label: msg`Perimeter` },
  { type: 'infill', label: msg`Infill` },
];

export interface SlotModifierStackSectionProps {
  activeSlot: ColorSlot;
  slotConfig: SlotPipelineConfig;
  savedPresets: readonly SavedPainterPipelinePreset[];
  autoBraceGeneratedSupports: boolean;
  onAddOperation: (type: ModifierOperationType) => void;
  onUpdateOperation: (stageId: string, patch: Partial<ModifierStageConfig>) => void;
  onRemoveOperation: (stageId: string) => void;
  onReorderOperation: (fromIndex: number, toIndex: number) => void;
  onUpdateBlockerBuffer: (bufferMm: number) => void;
  onApplyPreset: (presetId: string) => void;
  onSavePreset: (name: string) => SavedPainterPipelinePreset | null;
  onDeleteCustomPreset: (presetId: string) => void;
  onExportPresetsJson: () => string;
  onImportPresetsJson: (rawJson: string) => ImportPresetsResult;
  onToggleAutoBrace: (enabled: boolean) => void;
}

export const SlotModifierStackSection: React.FC<SlotModifierStackSectionProps> = ({
  activeSlot,
  slotConfig,
  savedPresets,
  autoBraceGeneratedSupports,
  onAddOperation,
  onUpdateOperation,
  onRemoveOperation,
  onReorderOperation,
  onUpdateBlockerBuffer,
  onApplyPreset,
  onSavePreset,
  onDeleteCustomPreset,
  onExportPresetsJson,
  onImportPresetsJson,
  onToggleAutoBrace,
}) => {
  const { _ } = useLingui();
  const [showPresets, setShowPresets] = useState(false);
  const [studioPresets, setStudioPresets] = useState<SupportPreset[]>(() => getPresetList());

  useEffect(() => {
    return subscribeToPresets(() => setStudioPresets(getPresetList()));
  }, []);

  const isBlocker = activeSlot.id === 0 || activeSlot.isBlocker;
  const slotTitle = formatSlotRulesHeading(activeSlot.id, getTranslatedSlotName(activeSlot, _), _);

  if (isBlocker) {
    return (
      <div
        data-testid="blocker-slot-rules"
        className="flex flex-col gap-2 rounded-md border p-2 text-[11px]"
        style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--text-strong)' }}>
          <Shield className="w-3.5 h-3.5" style={{ color: 'var(--danger)' }} />
          <span>{slotTitle}</span>
        </div>
        <p className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
          <Trans>
            Slot 0 marks no-support regions. Any support contact within the standoff buffer is culled during preview, build, and automatic placement.
          </Trans>
        </p>
        <div className="flex items-center justify-between gap-2 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
          <span style={{ color: 'var(--text-strong)' }}><Trans>Standoff Buffer</Trans></span>
          <div className="flex items-center gap-1">
            <NumberInput
              aria-label={_(msg`Standoff Buffer`)}
              value={activeSlot.blockerBufferMm ?? slotConfig.blockerBufferMm}
              min={0}
              max={10}
              step={0.05}
              onChange={(v) => onUpdateBlockerBuffer(clampBlockerBufferMm(v))}
              className="ui-input h-6 w-16 px-1.5 pr-5 text-right font-mono tabular-nums text-[11px]"
            />
            {/* i18n-ignore: SI unit */}
            <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>mm</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="slot-modifier-stack"
      className="flex flex-col gap-2 rounded-md border p-2"
      style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="w-2.5 h-2.5 rounded-full shrink-0 border"
            style={{ backgroundColor: activeSlot.color, borderColor: 'var(--border-strong)' }}
          />
          <span className="text-[11px] font-semibold truncate" style={{ color: 'var(--text-strong)' }}>
            {slotTitle}
          </span>
        </div>
        <Button
          variant={showPresets ? 'tinted-accent' : 'secondary'}
          size="xs"
          data-testid="toggle-preset-library-btn"
          onClick={() => setShowPresets((v) => !v)}
          className="gap-1 shrink-0"
        >
          <Bookmark className="w-3 h-3" />
          <Trans>Presets</Trans>
        </Button>
      </div>

      {showPresets && (
        <PresetLibraryPopover
          savedPresets={savedPresets}
          onApplyPreset={(presetId) => { onApplyPreset(presetId); setShowPresets(false); }}
          onSaveCurrentAsPreset={onSavePreset}
          onDeleteCustomPreset={onDeleteCustomPreset}
          onExportJson={onExportPresetsJson}
          onImportJson={onImportPresetsJson}
          onClose={() => setShowPresets(false)}
        />
      )}

      {/* Ordered Modifier Cards */}
      {slotConfig.operations.length === 0 ? (
        <div
          className="rounded border border-dashed p-2 text-center text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <Trans>No modifier stages. Add an operation below to generate support candidates.</Trans>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {slotConfig.operations.map((stage, idx) => (
            <SlotModifierCard
              key={stage.id}
              stage={stage}
              index={idx}
              totalCount={slotConfig.operations.length}
              studioPresets={studioPresets}
              onUpdate={(patch) => onUpdateOperation(stage.id, patch)}
              onRemove={() => onRemoveOperation(stage.id)}
              onMoveUp={() => onReorderOperation(idx, idx - 1)}
              onMoveDown={() => onReorderOperation(idx, idx + 1)}
            />
          ))}
        </div>
      )}

      {/* Add Operation Bar */}
      <div className="grid grid-cols-3 gap-1">
        {ADD_OP_BUTTONS.map((btn) => (
          <Button
            key={btn.type}
            variant="secondary"
            size="xs"
            data-testid={`add-op-${btn.type}`}
            onClick={() => onAddOperation(btn.type)}
            className="gap-1"
          >
            <Plus className="w-3 h-3" />
            <span>{_(btn.label)}</span>
          </Button>
        ))}
      </div>

      {/* Auto-Brace Generated Supports Toggle */}
      <div
        className="flex items-center justify-between gap-2 pt-1.5 border-t text-[11px]"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span style={{ color: 'var(--text-muted)' }}><Trans>Auto-Brace Generated Supports</Trans></span>
        <Toggle
          size="sm"
          data-testid="auto-brace-toggle"
          label={_(msg`Auto-Brace Generated Supports`)}
          checked={autoBraceGeneratedSupports}
          onChange={onToggleAutoBrace}
        />
      </div>
    </div>
  );
};
