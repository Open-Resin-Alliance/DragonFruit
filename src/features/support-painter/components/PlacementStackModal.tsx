'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Eye, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import { getPresetList, subscribeToPresets } from '@/supports/Settings/presets';
import type { SupportPreset } from '@/supports/Settings/types';
import { buildSupportsFromPainter, previewSupportsFromPainter } from '../builder/painterSupportBuilder';
import {
  DEFAULT_COLOR_SLOTS, FIRST_CUSTOM_SLOT_ID, isBuiltInColorSlotId, type ColorSlot,
  type ColorSlotIndex, type ModifierOperationType, type ModifierStageConfig, type PipelineExecutionResult,
} from '../core/types';
import {
  cloneSavedPresets, createNewDraftPreset, duplicateBuiltInDraftPreset,
  findFirstVisibleSidebarPreset, reorderModifierStages,
} from '../state/modalDraftHelpers';
import {
  cloneModifierStage, createDefaultOperation, createDefaultSlotPipelineConfig, patchModifierStage,
  resolvePresetDefaults, resolvePresetOperations, resolveSlotAssociatedBrush, slotBrushEquals,
  type BuiltInPainterPresetId, type SavedPainterPipelinePreset,
} from '../state/presetLibrary';
import { BUILT_IN_PRESET_LABELS } from '../state/roiStackOptions';
import { cloneColorSlots, cloneSlotConfigs, createRegionUuid } from '../state/serialization';
import { useSupportPainterStore } from '../state/store';
import { getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { closePlacementStackModal, setModalPeeking, usePlacementStackModal } from '../viewport/viewportHoverState';
import { getTranslatedSlotName } from './ColorSlotBar';
import { PlacementStackEditorPane } from './PlacementStackEditorPane';
import { PlacementStackPresetEditorPane } from './PlacementStackPresetEditorPane';
import { PlacementStackRail, type PlacementStackModalSelection } from './PlacementStackRail';
import { PresetManagerPane } from './PresetManagerPane';

type TranslateFn = (descriptor: MessageDescriptor) => string;
const formatResetSub = (id: number, name: string, t: TranslateFn) => t(msg`Reset Slot ${id} (${name}) back to V4 factory defaults?`);
const formatCustomCopyName = (name: string, t: TranslateFn) => t(msg`${name} (Custom)`);

export interface PlacementStackModalProps { onExportedJson?: (json: string) => void; }

export const PlacementStackModal: React.FC<PlacementStackModalProps> = ({ onExportedJson }) => {
  const { _ } = useLingui();
  const modalState = usePlacementStackModal();

  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const activeSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const regions = useSupportPainterStore((s) => s.regions);
  const lastPipelineResult = useSupportPainterStore((s) => s.lastPipelineResult);

  const [draftSlotConfigs, setDraftSlotConfigs] = useState(() => cloneSlotConfigs(useSupportPainterStore.getState().slotConfigs));
  const [draftSlots, setDraftSlots] = useState<ColorSlot[]>(() => cloneColorSlots(useSupportPainterStore.getState().slots));
  const [draftSavedPresets, setDraftSavedPresets] = useState<SavedPainterPipelinePreset[]>(() => cloneSavedPresets(useSupportPainterStore.getState().savedPresets));
  const [lastSlotId, setLastSlotId] = useState<ColorSlotIndex>(() => modalState.initialSlotId ?? useSupportPainterStore.getState().activeSlotId);
  const [selection, setSelection] = useState<PlacementStackModalSelection>(() =>
    modalState.initialTab === 'presets'
      ? { kind: 'preset-io' }
      : { kind: 'slot', slotId: modalState.initialSlotId ?? useSupportPainterStore.getState().activeSlotId },
  );
  const [revealedSlots, setRevealedSlots] = useState<Set<ColorSlotIndex>>(() => new Set());
  const [isPeeking, setIsPeeking] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [studioPresets, setStudioPresets] = useState<SupportPreset[]>(() => getPresetList());

  const wasOpenRef = useRef(false);
  const draftRevRef = useRef(0);
  const draftPresetsDirtyRef = useRef(false);
  const previewedRevRef = useRef(-1);
  const previewSnapRef = useRef<{ prevPipelineResult: PipelineExecutionResult | null; prevShowPreview: boolean; ranDraftPreview: boolean }>({
    prevPipelineResult: null, prevShowPreview: true, ranDraftPreview: false,
  });

  useEffect(() => subscribeToPresets(() => setStudioPresets(getPresetList())), []);

  useEffect(() => {
    if (modalState.open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      const s = useSupportPainterStore.getState();
      const initSlot = modalState.initialSlotId ?? s.activeSlotId;
      setDraftSlotConfigs(cloneSlotConfigs(s.slotConfigs));
      setDraftSlots(cloneColorSlots(s.slots));
      setDraftSavedPresets(cloneSavedPresets(s.savedPresets));
      setLastSlotId(initSlot);
      setSelection(modalState.initialTab === 'presets' ? { kind: 'preset-io' } : { kind: 'slot', slotId: initSlot });
      setRevealedSlots(new Set());
      setResetConfirmOpen(false);
      setIsPeeking(false);
      setModalPeeking(false);
      draftRevRef.current = 0;
      draftPresetsDirtyRef.current = false;
      previewedRevRef.current = -1;
      previewSnapRef.current = { prevPipelineResult: s.lastPipelineResult, prevShowPreview: s.showCandidatePreview, ranDraftPreview: false };
    } else if (!modalState.open) {
      wasOpenRef.current = false;
      setModalPeeking(false);
    }
  }, [modalState.open, modalState.initialSlotId, modalState.initialTab]);

  useEffect(() => {
    if (!isPeeking) return;
    const stop = () => { setIsPeeking(false); setModalPeeking(false); };
    const events = ['pointerup', 'pointercancel', 'blur'] as const;
    events.forEach((ev) => window.addEventListener(ev, stop));
    return () => {
      events.forEach((ev) => window.removeEventListener(ev, stop));
      setModalPeeking(false);
    };
  }, [isPeeking]);

  const handleCancel = () => {
    if (previewSnapRef.current.ranDraftPreview) {
      const store = useSupportPainterStore.getState();
      store.setPipelineResult(previewSnapRef.current.prevPipelineResult, currentModelId ?? undefined);
      store.setShowCandidatePreview(previewSnapRef.current.prevShowPreview);
    }
    setIsPeeking(false); setModalPeeking(false); setResetConfirmOpen(false); closePlacementStackModal();
  };

  useEscapeToClose(modalState.open, handleCancel);

  const slotFaceCounts = useMemo(() => {
    const counts: Partial<Record<ColorSlotIndex, number>> = {};
    for (const r of regions) counts[r.slotId] = (counts[r.slotId] ?? 0) + r.faceIds.size;
    return counts;
  }, [regions]);

  const selectedSlotId: ColorSlotIndex = selection.kind === 'slot' ? selection.slotId : lastSlotId;

  const slotContactCount = useMemo(() => {
    if (!lastPipelineResult) return null;
    const regionToSlot = new Map<string, ColorSlotIndex>(regions.map((r) => [r.id, r.slotId]));
    return lastPipelineResult.acceptedCandidates.filter((c) => (c.regionId ? (regionToSlot.get(c.regionId) ?? c.slotId) : c.slotId) === selectedSlotId).length;
  }, [lastPipelineResult, regions, selectedSlotId]);

  if (!modalState.open || typeof document === 'undefined') return null;

  const selectedSlot = draftSlots.find((s) => s.id === selectedSlotId) ?? draftSlots[1] ?? DEFAULT_COLOR_SLOTS[1];
  const selectedConfig = draftSlotConfigs[selectedSlot.id];
  const selectedSlotLabel = getTranslatedSlotName(selectedSlot, _);
  const selectedSlotIsLocked = isBuiltInColorSlotId(selectedSlot.id);

  const handleSelect = (next: PlacementStackModalSelection) => {
    if (next.kind === 'slot') setLastSlotId(next.slotId);
    setSelection(next);
  };

  const markCustomSlotConfigured = (slotId: ColorSlotIndex) => {
    if (slotId < FIRST_CUSTOM_SLOT_ID) return;
    setDraftSlots((prev) => prev.map((s) => (s.id === slotId && !s.stackConfigured ? { ...s, stackConfigured: true } : s)));
  };

  const updateSelectedOps = (updater: (ops: ModifierStageConfig[]) => ModifierStageConfig[]) => {
    if (selectedSlotIsLocked) return;
    draftRevRef.current += 1;
    setDraftSlotConfigs((prev) => ({ ...prev, [selectedSlot.id]: { ...prev[selectedSlot.id], operations: updater(prev[selectedSlot.id].operations) } }));
    markCustomSlotConfigured(selectedSlot.id);
  };

  const handleApplyPreset = (presetId: string) => {
    if (selectedSlot.id === 0 || selectedSlot.isBlocker || selectedSlotIsLocked) return;
    const nextOps = resolvePresetOperations(selectedSlot.id, presetId, draftSavedPresets);
    if (!nextOps) return;
    const defaults = resolvePresetDefaults(presetId, draftSavedPresets);
    draftRevRef.current += 1;
    setDraftSlotConfigs((prev) => ({ ...prev, [selectedSlot.id]: { ...prev[selectedSlot.id], ...(defaults ?? {}), operations: nextOps } }));
    setDraftSlots((prev) => prev.map((s) => (s.id === selectedSlot.id ? { ...s, presetId, stackConfigured: true } : s)));
    handleSelect({ kind: 'slot', slotId: selectedSlot.id });
  };

  const handleSavePresetFromSlot = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const existing = draftSavedPresets.find((p) => p.name.toLowerCase() === trimmed.toLowerCase());
    const preset: SavedPainterPipelinePreset = {
      id: existing?.id ?? `custom-${createRegionUuid()}`,
      name: trimmed,
      supportPresetId: selectedConfig.supportPresetId,
      autoBrace: selectedConfig.autoBrace,
      operations: selectedConfig.operations.map(cloneModifierStage),
      updatedAt: Date.now(),
    };
    draftPresetsDirtyRef.current = true;
    draftRevRef.current += 1;
    setDraftSavedPresets((prev) => [...prev.filter((p) => p.id !== preset.id), preset]);
    setDraftSlots((prev) => prev.map((s) => (s.id === selectedSlot.id ? { ...s, presetId: preset.id } : s)));
    return preset;
  };

  const handleCreateNewPreset = () => {
    const created = createNewDraftPreset(draftSavedPresets, _(msg`New Stack Preset`));
    draftPresetsDirtyRef.current = true;
    draftRevRef.current += 1;
    setDraftSavedPresets((prev) => [...prev, created]);
    handleSelect({ kind: 'preset', presetId: created.id });
  };

  const handleDuplicateBuiltIn = (builtInId: BuiltInPainterPresetId) => {
    const baseName = formatCustomCopyName(_(BUILT_IN_PRESET_LABELS[builtInId]), _);
    const created = duplicateBuiltInDraftPreset(draftSavedPresets, builtInId, baseName);
    draftPresetsDirtyRef.current = true;
    draftRevRef.current += 1;
    setDraftSavedPresets((prev) => [...prev, created]);
    handleSelect({ kind: 'preset', presetId: created.id });
  };

  const updateDraftPreset = (presetId: string, updater: (preset: SavedPainterPipelinePreset) => SavedPainterPipelinePreset) => {
    draftPresetsDirtyRef.current = true;
    draftRevRef.current += 1;
    setDraftSavedPresets((prev) => prev.map((p) => (p.id === presetId ? { ...updater(p), updatedAt: Date.now() } : p)));
  };

  const handleDeleteDraftPreset = (presetId: string) => {
    draftPresetsDirtyRef.current = true;
    draftRevRef.current += 1;
    setDraftSavedPresets((prev) => prev.filter((p) => p.id !== presetId));
    handleSelect({ kind: 'slot', slotId: lastSlotId });
  };

  const handleRevealCustomSlot = () => {
    const nextId = ([10, 11, 12, 13, 14, 15] as const).find(
      (id) => !revealedSlots.has(id) && id !== selectedSlotId && id !== activeSlotId && (slotFaceCounts[id] ?? 0) === 0,
    );
    if (nextId === undefined) return;
    setRevealedSlots((prev) => new Set(prev).add(nextId));
    handleSelect({ kind: 'slot', slotId: nextId });
  };

  const handlePreview = () => {
    const ctx = currentModelId ? getPainterViewportContext(currentModelId) : null;
    if (!currentModelId || !ctx) return;
    previewSupportsFromPainter(currentModelId, ctx.mesh, { slotConfigsOverride: draftSlotConfigs, slotsOverride: draftSlots });
    previewSnapRef.current.ranDraftPreview = true;
    previewedRevRef.current = draftRevRef.current;
  };

  const handleStartPeek = (e: React.PointerEvent) => {
    e.preventDefault();
    setIsPeeking(true);
    setModalPeeking(true);
    const s = useSupportPainterStore.getState();
    if (!previewSnapRef.current.ranDraftPreview || previewedRevRef.current !== draftRevRef.current || !s.showCandidatePreview) {
      handlePreview();
    }
  };

  const handleApply = () => {
    const store = useSupportPainterStore.getState();
    const prevSlotConfigs = store.slotConfigs;
    const prevSlots = store.slots;
    const draftChanged = draftRevRef.current > 0;
    const shouldRefreshPreview = previewSnapRef.current.prevShowPreview;
    const configuredId = selection.kind === 'slot' && selection.slotId >= FIRST_CUSTOM_SLOT_ID && draftSlotConfigs[selection.slotId].operations.length > 0 ? selection.slotId : null;
    const nextDraftSlots = configuredId !== null ? draftSlots.map((sl) => (sl.id === configuredId ? { ...sl, stackConfigured: true } : sl)) : draftSlots;

    if (draftPresetsDirtyRef.current) store.setSavedPresets(draftSavedPresets);
    store.applyDraftSlotConfigs(draftSlotConfigs, nextDraftSlots);

    const prevActiveSlot = prevSlots.find((p) => p.id === store.activeSlotId);
    const nextActiveSlot = nextDraftSlots.find((p) => p.id === store.activeSlotId);
    if (!slotBrushEquals(prevActiveSlot?.associatedBrush, nextActiveSlot?.associatedBrush)) {
      useSupportPainterStore.getState().updateBrush(resolveSlotAssociatedBrush(nextActiveSlot, store.activeSlotId));
    }
    if (isBuiltInColorSlotId(store.activeSlotId) && nextActiveSlot?.sidebarVisible === false) {
      const fallback = findFirstVisibleSidebarPreset(nextDraftSlots);
      if (fallback) useSupportPainterStore.getState().selectPresetBrush(fallback.id);
    }

    const ctx = currentModelId ? getPainterViewportContext(currentModelId) : null;
    if (currentModelId && ctx) {
      if (store.instantMode && draftChanged) {
        const changedSlots = new Set<ColorSlotIndex>();
        for (const slot of nextDraftSlots) {
          const prevSlot = prevSlots.find((p) => p.id === slot.id);
          if (JSON.stringify(prevSlotConfigs[slot.id]) !== JSON.stringify(draftSlotConfigs[slot.id]) || prevSlot?.blockerBufferMm !== slot.blockerBufferMm) {
            changedSlots.add(slot.id);
          }
        }
        const regs = useSupportPainterStore.getState().regions;
        const targetIds = changedSlots.has(0)
          ? regs.filter((r) => r.slotId !== 0 && !draftSlotConfigs[r.slotId]?.isBlocker).map((r) => r.id)
          : regs.filter((r) => changedSlots.has(r.slotId) && r.slotId !== 0 && !draftSlotConfigs[r.slotId]?.isBlocker).map((r) => r.id);
        if (targetIds.length > 0) buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: targetIds, replaceExistingRoiSupports: true });
      } else if (shouldRefreshPreview) {
        previewSupportsFromPainter(currentModelId, ctx.mesh);
      } else if (previewSnapRef.current.ranDraftPreview) {
        store.setPipelineResult(previewSnapRef.current.prevPipelineResult, currentModelId);
        store.setShowCandidatePreview(false);
      }
    }
    setIsPeeking(false);
    setModalPeeking(false);
    closePlacementStackModal();
  };

  return createPortal(
    <div
      data-testid="placement-stack-modal"
      data-peeking={isPeeking ? 'true' : 'false'}
      role="dialog"
      aria-modal="true"
      aria-label={_(msg`Support Placement Stacks`)}
      className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/60 backdrop-blur-sm p-5 ui-modal-backdrop-enter transition-opacity"
      style={isPeeking ? { opacity: 0.08, pointerEvents: 'none' } : undefined}
      onMouseDown={(e) => { if (e.target === e.currentTarget) handleCancel(); }}
    >
      <div
        className="w-full max-w-[72rem] h-full max-h-[88vh] self-center flex flex-col rounded-2xl shadow-2xl border overflow-hidden ui-modal-panel-enter"
        style={{ background: 'var(--surface-0)', borderColor: 'var(--border-strong)' }}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border" style={{ borderColor: 'var(--border-subtle)', background: 'linear-gradient(135deg, color-mix(in srgb, var(--accent), var(--surface-1) 84%), color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%))' }}>
              <SlidersHorizontal className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold leading-tight" style={{ color: 'var(--text-strong)' }}><Trans>Support Placement Stacks</Trans></h2>
              <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}><Trans>Configure per-slot placement stages, spacing gauges, and custom presets.</Trans></p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button variant="secondary" size="xs" data-testid="modal-hold-peek-btn" title={_(msg`Hold to peek at 3D viewport`)} onPointerDown={handleStartPeek} className="gap-1.5">
              <Eye className="w-3.5 h-3.5" /><Trans>Hold to Peek</Trans>
            </Button>
            <IconButton variant="surface" size="sm" aria-label={_(msg`Close`)} onClick={handleCancel}><X className="w-4 h-4" /></IconButton>
          </div>
        </div>

        <div className="flex-1 min-h-0 flex">
          <PlacementStackRail
            slots={draftSlots} slotConfigs={draftSlotConfigs} savedPresets={draftSavedPresets} selection={selection}
            activeSlotId={activeSlotId} slotFaceCounts={slotFaceCounts} revealedSlots={revealedSlots}
            onSelect={handleSelect} onCreateNewPreset={handleCreateNewPreset} onRevealNextCustomSlot={handleRevealCustomSlot}
          />
          {selection.kind === 'preset-io' ? (
            <PresetManagerPane
              savedPresets={draftSavedPresets} targetSlotLabel={selectedSlotLabel}
              canApplyToTargetSlot={!selectedSlotIsLocked && selectedSlot.id !== 0 && !selectedSlot.isBlocker}
              onApplyPreset={handleApplyPreset}
              onRenameCustomPreset={(id, name) => {
                const ok = useSupportPainterStore.getState().renameCustomPreset(id, name);
                if (ok) setDraftSavedPresets(cloneSavedPresets(useSupportPainterStore.getState().savedPresets));
                return ok;
              }}
              onDeleteCustomPreset={(id) => {
                useSupportPainterStore.getState().deleteCustomPreset(id);
                setDraftSavedPresets(cloneSavedPresets(useSupportPainterStore.getState().savedPresets));
              }}
              onExportPresetsJson={() => useSupportPainterStore.getState().exportCustomPresetsJson()}
              onImportPresetsJson={(raw) => {
                const res = useSupportPainterStore.getState().importCustomPresetsJson(raw);
                if (res.ok) setDraftSavedPresets(cloneSavedPresets(useSupportPainterStore.getState().savedPresets));
                return res;
              }}
              onExportedJson={onExportedJson}
            />
          ) : selection.kind === 'preset' ? (
            <PlacementStackPresetEditorPane
              presetId={selection.presetId} savedPresets={draftSavedPresets} studioPresets={studioPresets}
              onDuplicateBuiltIn={handleDuplicateBuiltIn}
              onRenameCustomPreset={(id, name) => updateDraftPreset(id, (p) => ({ ...p, name }))}
              onDeleteCustomPreset={handleDeleteDraftPreset}
              onUpdateSupportPreset={(id, supportPresetId) => updateDraftPreset(id, (p) => ({ ...p, supportPresetId }))}
              onUpdateAutoBrace={(id, autoBrace) => updateDraftPreset(id, (p) => ({ ...p, autoBrace }))}
              onAddOperation={(id, type) => updateDraftPreset(id, (p) => ({ ...p, operations: [...p.operations, createDefaultOperation(type)] }))}
              onUpdateOperation={(id, stageId, patch) => updateDraftPreset(id, (p) => ({ ...p, operations: p.operations.map((op) => (op.id === stageId ? patchModifierStage(op, patch) : op)) }))}
              onRemoveOperation={(id, stageId) => updateDraftPreset(id, (p) => ({ ...p, operations: p.operations.filter((op) => op.id !== stageId) }))}
              onReorderOperation={(id, from, to) => updateDraftPreset(id, (p) => ({ ...p, operations: reorderModifierStages(p.operations, from, to) }))}
            />
          ) : (
            <PlacementStackEditorPane
              slot={selectedSlot} slotConfig={selectedConfig} savedPresets={draftSavedPresets} studioPresets={studioPresets}
              slotContactCount={slotContactCount} onApplyPreset={handleApplyPreset} onSaveCustomPreset={handleSavePresetFromSlot}
              onToggleSidebarVisible={(sidebarVisible) => {
                draftRevRef.current += 1;
                setDraftSlots((prev) => prev.map((s) => (s.id === selectedSlot.id ? { ...s, sidebarVisible } : s)));
              }}
              onUpdateBlockerBuffer={(blockerBufferMm) => {
                if (selectedSlotIsLocked) return;
                draftRevRef.current += 1;
                setDraftSlots((prev) => prev.map((s) => (s.id === 0 ? { ...s, blockerBufferMm } : s)));
                setDraftSlotConfigs((prev) => ({ ...prev, 0: { ...prev[0], blockerBufferMm } }));
              }}
              onUpdateSupportPreset={(supportPresetId) => {
                if (selectedSlotIsLocked) return;
                draftRevRef.current += 1;
                setDraftSlotConfigs((prev) => ({ ...prev, [selectedSlot.id]: { ...prev[selectedSlot.id], supportPresetId } }));
                markCustomSlotConfigured(selectedSlot.id);
              }}
              onUpdateAutoBrace={(autoBrace) => {
                if (selectedSlotIsLocked) return;
                draftRevRef.current += 1;
                setDraftSlotConfigs((prev) => ({ ...prev, [selectedSlot.id]: { ...prev[selectedSlot.id], autoBrace } }));
                markCustomSlotConfigured(selectedSlot.id);
              }}
              onUpdateSlotBrush={(associatedBrush) => {
                if (selectedSlotIsLocked) return;
                draftRevRef.current += 1;
                setDraftSlots((prev) => prev.map((s) => (s.id === selectedSlot.id ? { ...s, associatedBrush } : s)));
              }}
              onAddOperation={(type: ModifierOperationType) => updateSelectedOps((ops) => [...ops, createDefaultOperation(type, selectedSlot.id)])}
              onUpdateOperation={(id, patch) => updateSelectedOps((ops) => ops.map((op) => (op.id === id ? patchModifierStage(op, patch) : op)))}
              onRemoveOperation={(id) => updateSelectedOps((ops) => ops.filter((op) => op.id !== id))}
              onReorderOperation={(from, to) => updateSelectedOps((ops) => reorderModifierStages(ops, from, to))}
            />
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}>
          <Button variant="secondary" size="sm" data-testid="modal-reset-slot-btn" disabled={selection.kind !== 'slot' || selectedSlotIsLocked} onClick={() => setResetConfirmOpen(true)} className="gap-1.5">
            <RotateCcw className="w-3.5 h-3.5" /><Trans>Reset Slot</Trans>
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" data-testid="modal-preview-btn" disabled={!currentModelId} onClick={handlePreview}><Trans>Preview</Trans></Button>
            <Button variant="secondary" size="sm" data-testid="modal-cancel-btn" onClick={handleCancel}><Trans>Cancel</Trans></Button>
            <Button variant="primary" size="sm" data-testid="modal-apply-btn" onClick={handleApply}><Trans>Apply</Trans></Button>
          </div>
        </div>
      </div>

      <StructuredDialogModal
        open={resetConfirmOpen} zIndexClassName="z-[70]" iconTone="warning" icon={<RotateCcw className="w-4 h-4" />}
        ariaLabel={_(msg`Reset slot to defaults`)} title={<Trans>Reset Slot to Defaults</Trans>}
        subtitle={formatResetSub(selectedSlot.id, selectedSlotLabel, _)} onClose={() => setResetConfirmOpen(false)}
        actions={(
          <>
            <Button variant="secondary" size="sm" onClick={() => setResetConfirmOpen(false)}><Trans>Cancel</Trans></Button>
            <Button variant="primary" size="sm" data-testid="confirm-reset-slot-btn" onClick={() => {
              const id = selectedSlot.id;
              draftRevRef.current += 1;
              setDraftSlotConfigs((prev) => ({ ...prev, [id]: createDefaultSlotPipelineConfig(id) }));
              setDraftSlots((prev) => prev.map((s) => (s.id === id ? { ...DEFAULT_COLOR_SLOTS[id] } : s)));
              setResetConfirmOpen(false);
            }}><Trans>Reset</Trans></Button>
          </>
        )}
      />
    </div>,
    document.body,
  );
};
