'use client';

import React, { useMemo } from 'react';
import { Copy, Lock, Plus, Trash2 } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, Input, Select } from '@/components/atoms';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import type { SupportPreset } from '@/supports/Settings/types';
import {
  STAGE_COLORS,
  type ModifierOperationType,
  type ModifierStageConfig,
} from '../core/types';
import {
  createBuiltInSlotOperations,
  defaultAutoBraceForBuiltIn,
  defaultSupportPresetForBuiltIn,
  isBuiltInPresetId,
  type BuiltInPainterPresetId,
  type SavedPainterPipelinePreset,
} from '../state/presetLibrary';
import { BUILT_IN_PRESET_LABELS } from '../state/roiStackOptions';
import { PainterLitToggle } from './PainterLitToggle';
import { SlotModifierCard } from './SlotModifierCard';

const ADD_STAGE_BUTTONS: ReadonlyArray<{ type: ModifierOperationType; label: MessageDescriptor }> = [
  { type: 'minima', label: msg`Minima` },
  { type: 'perimeter', label: msg`Perimeter` },
  { type: 'infill', label: msg`Infill` },
];

export interface PlacementStackPresetEditorPaneProps {
  presetId: string;
  savedPresets: readonly SavedPainterPipelinePreset[];
  studioPresets: readonly SupportPreset[];
  onDuplicateBuiltIn: (builtInId: BuiltInPainterPresetId) => void;
  onRenameCustomPreset: (presetId: string, name: string) => void;
  onDeleteCustomPreset: (presetId: string) => void;
  onUpdateSupportPreset: (presetId: string, supportPresetId: string | null) => void;
  onUpdateAutoBrace: (presetId: string, autoBrace: boolean) => void;
  onAddOperation: (presetId: string, type: ModifierOperationType) => void;
  onUpdateOperation: (presetId: string, stageId: string, patch: Partial<ModifierStageConfig>) => void;
  onRemoveOperation: (presetId: string, stageId: string) => void;
  onReorderOperation: (presetId: string, fromIndex: number, toIndex: number) => void;
}

export const PlacementStackPresetEditorPane: React.FC<PlacementStackPresetEditorPaneProps> = ({
  presetId,
  savedPresets,
  studioPresets,
  onDuplicateBuiltIn,
  onRenameCustomPreset,
  onDeleteCustomPreset,
  onUpdateSupportPreset,
  onUpdateAutoBrace,
  onAddOperation,
  onUpdateOperation,
  onRemoveOperation,
  onReorderOperation,
}) => {
  const { _ } = useLingui();
  const isBuiltIn = isBuiltInPresetId(presetId);
  const builtInId: BuiltInPainterPresetId | null = isBuiltIn ? presetId : null;
  const customPreset = useMemo(
    () => (isBuiltIn ? null : savedPresets.find((p) => p.id === presetId) ?? null),
    [isBuiltIn, presetId, savedPresets],
  );

  const builtInOps = useMemo(
    () => (builtInId ? createBuiltInSlotOperations(builtInId) : []),
    [builtInId],
  );

  if (!builtInId && !customPreset) {
    return (
      <div
        data-testid="placement-stack-preset-editor-pane"
        className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-6 flex items-center justify-center text-xs"
        style={{ color: 'var(--text-muted)' }}
      >
        <Trans>Select a placement stack preset to inspect or edit.</Trans>
      </div>
    );
  }

  const readOnly = builtInId !== null;
  const operations = builtInId ? builtInOps : customPreset!.operations;
  const supportPresetId = builtInId
    ? defaultSupportPresetForBuiltIn(builtInId)
    : (customPreset!.supportPresetId ?? 'studio');
  const autoBrace = builtInId
    ? defaultAutoBraceForBuiltIn(builtInId)
    : Boolean(customPreset!.autoBrace);

  return (
    <div
      data-testid="placement-stack-preset-editor-pane"
      className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-4 flex flex-col gap-3"
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        {builtInId ? (
          <>
            <div className="flex items-center gap-2 min-w-0">
              <Lock className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
              <h3 className="text-sm font-semibold truncate" style={{ color: 'var(--text-strong)' }}>
                {_(BUILT_IN_PRESET_LABELS[builtInId])}
              </h3>
              <span
                data-testid="builtin-preset-locked-badge"
                className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded"
                style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
              >
                <Trans>Built-in (Locked)</Trans>
              </span>
            </div>
            <Button
              variant="secondary"
              size="xs"
              data-testid="duplicate-builtin-preset-btn"
              onClick={() => onDuplicateBuiltIn(builtInId)}
              className="gap-1.5"
            >
              <Copy className="w-3 h-3" />
              <Trans>Duplicate to Custom Preset</Trans>
            </Button>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <Input
                data-testid="preset-editor-name-input"
                aria-label={_(msg`Preset name`)}
                value={customPreset!.name}
                onChange={(e) => onRenameCustomPreset(customPreset!.id, e.target.value)}
                placeholder={_(msg`Preset name...`)}
                className="h-7 max-w-xs text-xs font-semibold"
              />
            </div>
            <Button
              variant="danger"
              size="xs"
              data-testid="preset-editor-delete-btn"
              onClick={() => onDeleteCustomPreset(customPreset!.id)}
              className="gap-1"
            >
              <Trash2 className="w-3 h-3" />
              <Trans>Delete Preset</Trans>
            </Button>
          </>
        )}
      </div>

      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs"
        style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
      >
        <label className="flex items-center gap-2">
          <span className="font-medium" style={{ color: 'var(--text-muted)' }}>
            <Trans>Support Size</Trans>
          </span>
          <Select
            data-testid="stack-support-size-select"
            aria-label={_(msg`Support Size`)}
            disabled={readOnly}
            value={supportPresetId ?? 'studio'}
            onChange={(e) => {
              if (!readOnly && customPreset) onUpdateSupportPreset(customPreset.id, e.target.value);
            }}
            className="h-7 w-36 text-xs"
          >
            {studioPresets.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {translatePresetName(preset, _)}
              </option>
            ))}
            <option value="studio">{_(msg`Active Studio`)}</option>
          </Select>
        </label>
        <div className="flex items-center gap-2">
          <span className="font-medium" style={{ color: 'var(--text-muted)' }}>
            <Trans>Auto-Brace</Trans>
          </span>
          <PainterLitToggle
            size="sm"
            data-testid="stack-auto-brace-toggle"
            label={_(msg`Auto-Brace`)}
            disabled={readOnly}
            checked={autoBrace}
            onChange={(enabled) => {
              if (!readOnly && customPreset) onUpdateAutoBrace(customPreset.id, enabled);
            }}
          />
        </div>
      </div>

      {operations.length === 0 ? (
        <div
          className="rounded-lg border border-dashed p-5 text-center text-xs"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <Trans>No placement stages in this preset. Add a stage below.</Trans>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {operations.map((stage, index) => (
            <SlotModifierCard
              key={stage.id}
              stage={stage}
              index={index}
              totalCount={operations.length}
              studioPresets={studioPresets}
              inheritedSizingPresetId={supportPresetId ?? null}
              defaultExpanded={index < 2}
              readOnly={readOnly}
              onUpdate={(patch) => {
                if (!readOnly && customPreset) onUpdateOperation(customPreset.id, stage.id, patch);
              }}
              onRemove={() => {
                if (!readOnly && customPreset) onRemoveOperation(customPreset.id, stage.id);
              }}
              onMoveUp={() => {
                if (!readOnly && customPreset) onReorderOperation(customPreset.id, index, index - 1);
              }}
              onMoveDown={() => {
                if (!readOnly && customPreset) onReorderOperation(customPreset.id, index, index + 1);
              }}
            />
          ))}
        </div>
      )}

      {!readOnly && customPreset && (
        <div className="grid grid-cols-3 gap-2 pt-1">
          {ADD_STAGE_BUTTONS.map((btn) => (
            <Button
              key={btn.type}
              variant="secondary"
              size="sm"
              data-testid={`add-op-${btn.type}`}
              onClick={() => onAddOperation(customPreset.id, btn.type)}
              className="gap-1.5"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: STAGE_COLORS[btn.type] }}
              />
              <Plus className="w-3.5 h-3.5" />
              <span>{_(btn.label)}</span>
            </Button>
          ))}
        </div>
      )}
    </div>
  );
};
