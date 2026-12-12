'use client';

import React, { useState } from 'react';
import { Bookmark, Download, Trash2, Upload, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton, Input } from '@/components/atoms';
import {
  BUILT_IN_PRESET_IDS,
  type BuiltInPainterPresetId,
  type ImportPresetsResult,
  type SavedPainterPipelinePreset,
} from '../state/presetLibrary';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const BUILT_IN_LABELS: Record<BuiltInPainterPresetId, MessageDescriptor> = {
  anchor: msg`Anchor`,
  structure: msg`Structure`,
  detail: msg`Detail`,
  contour: msg`Contour`,
  micro: msg`Micro`,
};

function formatImportedCountMessage(count: number, translate: TranslateFn): string {
  return translate(msg`Imported ${count} preset(s).`);
}

function formatSavedMessage(name: string, translate: TranslateFn): string {
  return translate(msg`Saved "${name}".`);
}

export interface PresetLibraryPopoverProps {
  savedPresets: readonly SavedPainterPipelinePreset[];
  onApplyPreset: (presetId: string) => void;
  onSaveCurrentAsPreset: (name: string) => SavedPainterPipelinePreset | null;
  onDeleteCustomPreset: (presetId: string) => void;
  onExportJson: () => string;
  onImportJson: (rawJson: string) => ImportPresetsResult;
  onClose: () => void;
}

export const PresetLibraryPopover: React.FC<PresetLibraryPopoverProps> = ({
  savedPresets,
  onApplyPreset,
  onSaveCurrentAsPreset,
  onDeleteCustomPreset,
  onExportJson,
  onImportJson,
  onClose,
}) => {
  const { _ } = useLingui();
  const [presetName, setPresetName] = useState('');
  const [showJsonTools, setShowJsonTools] = useState(false);
  const [jsonBuffer, setJsonBuffer] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const handleSave = () => {
    const trimmed = presetName.trim();
    if (!trimmed) return;
    const saved = onSaveCurrentAsPreset(trimmed);
    if (saved) {
      setPresetName('');
      setFeedback({ ok: true, text: formatSavedMessage(saved.name, _) });
    }
  };

  const handleExport = () => {
    const payload = onExportJson();
    setJsonBuffer(payload);
    setShowJsonTools(true);
    setFeedback({ ok: true, text: _(msg`Exported custom presets to JSON below.`) });
  };

  const handleImport = () => {
    const res = onImportJson(jsonBuffer);
    if (res.ok) {
      setFeedback({ ok: true, text: formatImportedCountMessage(res.presets.length, _) });
    } else {
      setFeedback({ ok: false, text: res.error });
    }
  };

  return (
    <div
      data-testid="preset-library-popover"
      className="flex flex-col gap-2 rounded-md border p-2 text-[11px]"
      style={{ background: 'var(--surface-0)', borderColor: 'var(--border-strong)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1 font-semibold text-[11px]" style={{ color: 'var(--text-strong)' }}>
          <Bookmark className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
          <Trans>Pipeline Presets</Trans>
        </span>
        <IconButton variant="ghost" size="xs" aria-label={_(msg`Close presets`)} onClick={onClose}>
          <X className="w-3.5 h-3.5" />
        </IconButton>
      </div>

      {/* Built-in Presets */}
      <div className="grid grid-cols-5 gap-1">
        {BUILT_IN_PRESET_IDS.map((id) => (
          <Button
            key={id}
            variant="secondary"
            size="xs"
            data-testid={`apply-preset-${id}`}
            onClick={() => onApplyPreset(id)}
            className="w-full"
          >
            {_(BUILT_IN_LABELS[id])}
          </Button>
        ))}
      </div>

      {/* Custom Saved Presets */}
      {savedPresets.length > 0 && (
        <div className="flex flex-col gap-1 border-t pt-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
          {savedPresets.map((preset) => (
            <div
              key={preset.id}
              className="flex items-center justify-between gap-1 px-1.5 py-1 rounded border"
              style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
            >
              <button
                type="button"
                data-testid={`apply-custom-preset-${preset.id}`}
                onClick={() => onApplyPreset(preset.id)}
                className="flex-1 text-left truncate font-medium"
                style={{ color: 'var(--text-strong)' }}
              >
                {preset.name}
              </button>
              <span className="font-mono tabular-nums text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                {preset.operations.length}
              </span>
              <IconButton
                variant="ghost"
                size="xs"
                aria-label={_(msg`Delete custom preset`)}
                onClick={() => onDeleteCustomPreset(preset.id)}
              >
                <Trash2 className="w-3 h-3" style={{ color: 'var(--danger)' }} />
              </IconButton>
            </div>
          ))}
        </div>
      )}

      {/* Save Current Stack */}
      <div className="flex items-center gap-1 border-t pt-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <Input
          data-testid="save-preset-name-input"
          value={presetName}
          onChange={(e) => setPresetName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') handleSave(); }}
          placeholder={_(msg`New preset name...`)}
          className="h-7 flex-1 text-[11px]"
        />
        <Button
          variant="primary"
          size="xs"
          data-testid="save-preset-submit-btn"
          disabled={!presetName.trim()}
          onClick={handleSave}
        >
          <Trans>Save</Trans>
        </Button>
      </div>

      {/* JSON Import/Export */}
      <div className="flex items-center justify-between gap-1">
        <Button variant="secondary" size="xs" onClick={handleExport} className="flex-1 gap-1">
          <Download className="w-3 h-3" />
          <Trans>Export JSON</Trans>
        </Button>
        <Button
          variant="secondary"
          size="xs"
          onClick={() => setShowJsonTools((v) => !v)}
          className="flex-1 gap-1"
        >
          <Upload className="w-3 h-3" />
          <Trans>Import JSON</Trans>
        </Button>
      </div>

      {showJsonTools && (
        <div className="flex flex-col gap-1">
          <textarea
            aria-label={_(msg`Preset JSON payload`)}
            data-testid="preset-json-textarea"
            rows={4}
            value={jsonBuffer}
            onChange={(e) => setJsonBuffer(e.target.value)}
            className="ui-input w-full p-1.5 font-mono text-[10px] resize-y"
          />
          <Button
            variant="secondary"
            size="xs"
            data-testid="preset-json-import-btn"
            disabled={!jsonBuffer.trim()}
            onClick={handleImport}
          >
            <Trans>Apply JSON</Trans>
          </Button>
        </div>
      )}

      {feedback && (
        <div
          data-testid="preset-feedback"
          className="text-[10px] font-medium"
          style={{ color: feedback.ok ? 'var(--success)' : 'var(--danger)' }}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
};
