'use client';

import React, { useRef, useState } from 'react';
import { Check, Download, Pencil, Trash2, Upload, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton, Input } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { attemptAsync } from '@/utils/compilerControlFlow';
import {
  BUILT_IN_PRESET_IDS, type BuiltInPainterPresetId, type ImportPresetsResult, type SavedPainterPipelinePreset,
} from '../state/presetLibrary';

type TranslateFn = (descriptor: MessageDescriptor) => string;

export const BUILT_IN_PRESET_LABELS: Record<BuiltInPainterPresetId, MessageDescriptor> = {
  anchor: msg`Anchor`, structure: msg`Structure`, detail: msg`Detail`, 'path-follow': msg`Path Follow`,
  contour: msg`Contour`, crevice: msg`Crevice`, micro: msg`Micro`,
  'dense-infill': msg`Dense Infill (Detail)`, 'gradient-infill': msg`Gradient Infill (Structure)`, 'chunky-solid': msg`Chunky Solid (Mixed)`,
};

const formatImported = (n: string, t: TranslateFn) => t(msg`Imported ${n} preset(s).`);
const formatDeleteSub = (name: string, t: TranslateFn) => t(msg`Delete custom preset "${name}"? This cannot be undone.`);

async function readUploadedText(file: File): Promise<string> {
  return typeof file.text === 'function' ? file.text() : new Response(file).text();
}

function triggerJsonDownload(json: string): void {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof document === 'undefined') return;
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'dragonfruit-support-painter-presets.json';
  a.click();
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
}

export interface PresetManagerPaneProps {
  savedPresets: readonly SavedPainterPipelinePreset[];
  targetSlotLabel: string;
  canApplyToTargetSlot: boolean;
  onApplyPreset: (presetId: string) => void;
  onRenameCustomPreset: (presetId: string, nextName: string) => boolean;
  onDeleteCustomPreset: (presetId: string) => void;
  onExportPresetsJson: () => string;
  onImportPresetsJson: (rawJson: string) => ImportPresetsResult;
  onExportedJson?: (json: string) => void;
}

export const PresetManagerPane: React.FC<PresetManagerPaneProps> = ({
  savedPresets, targetSlotLabel, canApplyToTargetSlot,
  onApplyPreset, onRenameCustomPreset, onDeleteCustomPreset,
  onExportPresetsJson, onImportPresetsJson, onExportedJson,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<SavedPainterPipelinePreset | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const readRes = await attemptAsync(() => readUploadedText(file));
    if (!readRes.ok) { setFeedback({ ok: false, text: _(msg`Failed to read preset JSON file.`) }); return; }
    const res = onImportPresetsJson(readRes.value);
    setFeedback(res.ok ? { ok: true, text: formatImported(fmt.number(res.presets.length), _) } : { ok: false, text: res.error });
  };

  const handleExport = () => {
    const json = onExportPresetsJson();
    onExportedJson?.(json);
    triggerJsonDownload(json);
    setFeedback({ ok: true, text: _(msg`Exported custom presets to JSON.`) });
  };

  const commitRename = (presetId: string) => {
    if (onRenameCustomPreset(presetId, editingName)) {
      setEditingId(null);
      setFeedback({ ok: true, text: _(msg`Renamed preset.`) });
    } else {
      setFeedback({ ok: false, text: _(msg`Name is empty or already in use.`) });
    }
  };

  return (
    <div data-testid="preset-manager-pane" className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-4 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2 pb-2 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}><Trans>Placement Presets</Trans></h3>
          <p className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}><Trans>Apply to: {targetSlotLabel}</Trans></p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden" data-testid="preset-import-file-input" onChange={handleImportFile} />
          <Button variant="secondary" size="xs" data-testid="preset-import-btn" onClick={() => fileInputRef.current?.click()} className="gap-1"><Upload className="w-3 h-3" /><Trans>Import</Trans></Button>
          <Button variant="secondary" size="xs" data-testid="preset-export-btn" onClick={handleExport} className="gap-1"><Download className="w-3 h-3" /><Trans>Export</Trans></Button>
        </div>
      </div>

      {feedback && (
        <div data-testid="preset-manager-feedback" className="rounded-md border px-2.5 py-1.5 text-[11px] font-medium" style={{ borderColor: feedback.ok ? 'var(--success)' : 'var(--danger)', color: feedback.ok ? 'var(--success)' : 'var(--danger)', background: 'var(--surface-1)' }}>
          {feedback.text}
        </div>
      )}

      <section className="flex flex-col gap-1.5">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}><Trans>Built-in Presets</Trans></h4>
        {BUILT_IN_PRESET_IDS.map((id) => (
          <div key={id} className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}>
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-semibold truncate" style={{ color: 'var(--text-strong)' }}>{_(BUILT_IN_PRESET_LABELS[id])}</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}><Trans>Built-in</Trans></span>
            </div>
            <Button variant="secondary" size="xs" data-testid={`preset-apply-${id}`} disabled={!canApplyToTargetSlot} onClick={() => onApplyPreset(id)}><Trans>Apply</Trans></Button>
          </div>
        ))}
      </section>

      <section className="flex flex-col gap-1.5">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}><Trans>Custom Presets</Trans></h4>
        {savedPresets.length === 0 ? (
          <div className="rounded-lg border border-dashed p-4 text-center text-xs" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
            <Trans>No custom presets yet. Save a slot stack or import a JSON file.</Trans>
          </div>
        ) : savedPresets.map((preset) => (
          <div key={preset.id} data-testid={`custom-preset-row-${preset.id}`} className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}>
            {editingId === preset.id ? (
              <div className="flex items-center gap-1.5 flex-1 min-w-0">
                <Input data-testid={`preset-rename-input-${preset.id}`} aria-label={_(msg`Preset name`)} value={editingName} onChange={(e) => setEditingName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') commitRename(preset.id); }} className="h-7 flex-1 text-xs" />
                <IconButton variant="surface" size="xs" data-testid={`preset-rename-save-${preset.id}`} aria-label={_(msg`Save preset name`)} onClick={() => commitRename(preset.id)}><Check className="w-3.5 h-3.5" /></IconButton>
                <IconButton variant="ghost" size="xs" aria-label={_(msg`Cancel rename`)} onClick={() => setEditingId(null)}><X className="w-3.5 h-3.5" /></IconButton>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs font-semibold truncate" style={{ color: 'var(--text-strong)' }}>{preset.name}</span>
                  <span className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>{fmt.number(preset.operations.length)}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button variant="secondary" size="xs" data-testid={`preset-apply-${preset.id}`} disabled={!canApplyToTargetSlot} onClick={() => onApplyPreset(preset.id)}><Trans>Apply</Trans></Button>
                  <IconButton variant="ghost" size="xs" data-testid={`preset-rename-btn-${preset.id}`} aria-label={_(msg`Rename custom preset`)} onClick={() => { setEditingId(preset.id); setEditingName(preset.name); }}><Pencil className="w-3.5 h-3.5" /></IconButton>
                  <IconButton variant="ghost" size="xs" data-testid={`preset-delete-btn-${preset.id}`} aria-label={_(msg`Delete custom preset`)} onClick={() => setPendingDelete(preset)}><Trash2 className="w-3.5 h-3.5" style={{ color: 'var(--danger)' }} /></IconButton>
                </div>
              </>
            )}
          </div>
        ))}
      </section>

      <StructuredDialogModal
        open={pendingDelete !== null}
        zIndexClassName="z-[70]"
        iconTone="danger"
        icon={<Trash2 className="w-4 h-4" />}
        ariaLabel={_(msg`Delete custom preset`)}
        title={<Trans>Delete Custom Preset</Trans>}
        subtitle={pendingDelete ? formatDeleteSub(pendingDelete.name, _) : undefined}
        onClose={() => setPendingDelete(null)}
        actions={(
          <>
            <Button variant="secondary" size="sm" onClick={() => setPendingDelete(null)}><Trans>Cancel</Trans></Button>
            <Button variant="danger" size="sm" data-testid="confirm-delete-preset-btn" onClick={() => { if (pendingDelete) { onDeleteCustomPreset(pendingDelete.id); setPendingDelete(null); } }}><Trans>Delete</Trans></Button>
          </>
        )}
      />
    </div>
  );
};
