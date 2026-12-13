import { create } from 'zustand';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import type {
  BrushSettings, ChalkAnchor, ColorSlot, ColorSlotIndex, EntityHUDState, EyedropperState,
  FailedPlacementCandidate, IsolationState, ModifierOperationType, ModifierStageConfig,
  PaintRegion, PipelineExecutionResult, SlotPipelineConfig,
} from '../core/types';
import {
  buildSelectPresetBrushPatch, findPresetBrushForSlot, type PresetBrushId,
} from './presetBrushes';
import {
  createDefaultOperation, exportPresetsToJson, loadSavedPresets, mergeImportedPresets,
  patchModifierStage, persistSavedPresets, renameCustomPreset as renameCustomPresetInList,
  resolvePresetDefaults, resolvePresetOperations, resolveStageIndex, upsertCustomPreset,
} from './presetLibrary';
import type { ImportPresetsResult, SavedPainterPipelinePreset } from './presetLibrary';
import {
  SUPPORT_PAINTER_CLEAR_ALL_MSG, SUPPORT_PAINTER_CLEAR_SLOT_MSG, SUPPORT_PAINTER_REMOVE_REGION_MSG,
  SUPPORT_PAINTER_REMOVE_REGIONS_MSG, buildApplyDraftSlotConfigsPatch, buildClearModelDataPatch,
  buildCommitSlotConfigOpsPatch, buildModelSwitchState, buildRestoreFromVoxlPatch, buildRestoreModelDataPatch,
  buildSnapshotModelData, computeClearAllPaintWithSupports, computeClearSlotPaintWithSupports,
  computeRemoveRegionsWithSupports, createInitialPainterStoreFields, pushPainterHistoryEntry,
} from './roiSupportSync';
import {
  cloneColorSlots, cloneModifierStage, clonePaintRegions, cloneSlotConfigs,
  computeNextRegionSelection, createRegionUuid, pruneRegionSelection,
} from './serialization';
import type { SupportPainterModelSnapshot, SupportPainterVoxlExtensionPayload } from './serialization';
import { markModelDirtySinceBuild } from '../viewport/viewportHoverState';

export interface SupportPainterStoreState {
  overlayTreesByModel: Map<string, OverlayTreeManager>;
  regionsByModel: Map<string, PaintRegion[]>;
  slotsByModel: Map<string, ColorSlot[]>;
  slotConfigsByModel: Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>;
  pipelineResultsByModel: Map<string, PipelineExecutionResult | null>;
  failedCandidatesByModel: Map<string, FailedPlacementCandidate[]>;
  activeRegionIdByModel: Map<string, string | null>;
  activeSlotIdByModel: Map<string, ColorSlotIndex>;

  isActive: boolean;
  currentModelId: string | null;
  activeSlotId: ColorSlotIndex;
  activePresetBrushId: PresetBrushId | null;
  activeBrushName: string | null;
  activeRegionId: string | null;
  selectedRegionIds: string[];
  selectionAnchorRegionId: string | null;
  brush: BrushSettings;
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  regions: PaintRegion[];
  entityHud: EntityHUDState | null;
  eyedropper: EyedropperState;
  isolation: IsolationState;
  chalkAnchor: ChalkAnchor | null;
  lastPipelineResult: PipelineExecutionResult | null;
  failedCandidates: FailedPlacementCandidate[];
  activeFailureIndex: number | null;
  isolatedStage: string | null;
  showCandidatePreview: boolean;
  instantMode: boolean;
  autoBraceGeneratedSupports: boolean;
  savedPresets: SavedPainterPipelinePreset[];
  overlayVersion: number;

  peekOverlayTreeManager: (modelId: string) => OverlayTreeManager | undefined;
  getOrCreateOverlayTreeManager: (modelId: string) => OverlayTreeManager;
  setCurrentModelId: (nextModelId: string | null) => void;
  clearModelData: (modelId: string) => void;
  setIsActive: (isActive: boolean) => void;
  setActiveSlotId: (slotId: ColorSlotIndex) => void;
  selectPresetBrush: (presetBrushId: PresetBrushId) => void;
  setActiveRegionId: (regionId: string | null) => void;
  selectRegion: (regionId: string, opts?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; orderedIds?: readonly string[] }) => void;
  setSelectedRegionIds: (ids: readonly string[]) => void;
  updateBrush: (patch: Partial<BrushSettings>) => void;
  updateSlot: (slotId: ColorSlotIndex, patch: Partial<ColorSlot>) => void;
  setEntityHud: (hud: EntityHUDState | null) => void;
  setEyedropper: (patch: Partial<EyedropperState>) => void;
  setIsolation: (patch: Partial<IsolationState>) => void;
  setChalkAnchor: (anchor: ChalkAnchor | null) => void;
  addRegion: (region: PaintRegion) => void;
  updateRegion: (regionId: string, patch: Partial<PaintRegion>) => void;
  applyReconciledRegions: (modelId: string, nextRegions: PaintRegion[], nextActiveRegionId: string | null) => void;
  setRegionFaceIds: (regionId: string, faceIds: Iterable<number>) => void;
  reassignRegionSlot: (regionId: string, nextSlotId: ColorSlotIndex) => void;
  removeRegionWithSupports: (regionId: string, modelId?: string) => void;
  removeRegionsWithSupports: (regionIds: readonly string[], modelId?: string) => void;
  clearSlotPaintWithSupports: (slotId: ColorSlotIndex, modelId?: string) => void;
  clearAllPaintWithSupports: (modelId?: string) => void;
  bumpOverlayVersion: () => void;
  addSlotOperation: (slotId: ColorSlotIndex, type: ModifierOperationType, overrides?: Partial<ModifierStageConfig>) => ModifierStageConfig;
  updateSlotOperation: (slotId: ColorSlotIndex, stageIdOrIndex: string | number, patch: Partial<ModifierStageConfig>) => void;
  removeSlotOperation: (slotId: ColorSlotIndex, stageIdOrIndex: string | number) => void;
  reorderSlotOperations: (slotId: ColorSlotIndex, fromIndex: number, toIndex: number) => void;
  updateSlotConfig: (slotId: ColorSlotIndex, patch: Partial<Pick<SlotPipelineConfig, 'supportPresetId' | 'autoBrace' | 'blockerBufferMm'>>) => void;
  applyPipelinePresetToSlot: (slotId: ColorSlotIndex, presetId: string) => void;
  applyDraftSlotConfigs: (slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>, slots?: ColorSlot[]) => void;
  saveSlotAsCustomPreset: (slotId: ColorSlotIndex, name: string) => SavedPainterPipelinePreset | null;
  renameCustomPreset: (presetId: string, nextName: string) => boolean;
  deleteCustomPreset: (presetId: string) => void;
  importCustomPresetsJson: (rawJson: string) => ImportPresetsResult;
  exportCustomPresetsJson: () => string;
  hydrateSavedPresets: () => void;
  setPipelineResult: (result: PipelineExecutionResult | null, modelId?: string) => void;
  setFailedCandidates: (candidates: FailedPlacementCandidate[], modelId?: string) => void;
  setActiveFailureIndex: (index: number | null) => void;
  setIsolatedStage: (stageId: string | null) => void;
  setShowCandidatePreview: (show: boolean) => void;
  setInstantMode: (enabled: boolean) => void;
  setAutoBraceGeneratedSupports: (enabled: boolean) => void;
  clearStagingPreview: (modelId?: string) => void;
  snapshotModelData: (modelId: string) => SupportPainterModelSnapshot | null;
  restoreModelData: (modelId: string, snapshot: SupportPainterModelSnapshot | null) => void;
  restoreFromVoxl: (modelId: string, payload: SupportPainterVoxlExtensionPayload | null | undefined) => void;
  resetAllPainterState: () => void;
}

const mapSet = <K, V>(m: Map<K, V>, k: K, v: V) => { const n = new Map(m); n.set(k, v); return n; };

export const useSupportPainterStore = create<SupportPainterStoreState>((set, get) => ({
  ...createInitialPainterStoreFields(),

  peekOverlayTreeManager: (modelId) => get().overlayTreesByModel.get(modelId),

  getOrCreateOverlayTreeManager: (modelId) => {
    const existing = get().overlayTreesByModel.get(modelId);
    if (existing) return existing;
    const created = new OverlayTreeManager();
    set((s) => ({ overlayTreesByModel: mapSet(s.overlayTreesByModel, modelId, created) }));
    return created;
  },

  setCurrentModelId: (nextModelId) => {
    const s = get();
    if (s.currentModelId === nextModelId) return;
    set(buildModelSwitchState(s, nextModelId));
  },

  clearModelData: (modelId) => {
    const s = get();
    const tree = s.overlayTreesByModel.get(modelId);
    if (tree) { tree.clearAll(); tree.dispose(); }
    set(buildClearModelDataPatch(s, modelId));
  },

  setIsActive: (isActive) => { if (get().isActive !== isActive) set({ isActive }); },
  setActiveSlotId: (activeSlotId) => set((s) => {
    const match = findPresetBrushForSlot(activeSlotId);
    const nextPresetId = match?.id ?? null;
    const nextBrushName = match?.name ?? null;
    if (s.activeSlotId === activeSlotId && s.activePresetBrushId === nextPresetId && (!s.currentModelId || s.activeSlotIdByModel.get(s.currentModelId) === activeSlotId)) return s;
    return {
      activeSlotId, activePresetBrushId: nextPresetId, activeBrushName: nextBrushName,
      activeSlotIdByModel: s.currentModelId ? mapSet(s.activeSlotIdByModel, s.currentModelId, activeSlotId) : s.activeSlotIdByModel,
    };
  }),
  selectPresetBrush: (presetBrushId) => set((s) => buildSelectPresetBrushPatch(s, presetBrushId)),
  setActiveRegionId: (activeRegionId) => set((s) =>
    s.activeRegionId === activeRegionId && s.selectedRegionIds.length === (activeRegionId ? 1 : 0) && (!activeRegionId || s.selectedRegionIds[0] === activeRegionId) && (!s.currentModelId || (s.activeRegionIdByModel.get(s.currentModelId) ?? null) === activeRegionId)
      ? s
      : { activeRegionId, selectedRegionIds: activeRegionId ? [activeRegionId] : [], selectionAnchorRegionId: activeRegionId, activeRegionIdByModel: s.currentModelId ? mapSet(s.activeRegionIdByModel, s.currentModelId, activeRegionId) : s.activeRegionIdByModel },
  ),
  selectRegion: (regionId, opts) => set((s) => {
    const next = computeNextRegionSelection(s.selectedRegionIds, s.selectionAnchorRegionId, regionId, opts ?? {}, opts?.orderedIds ?? s.regions.map((r) => r.id));
    return { ...next, activeRegionIdByModel: s.currentModelId ? mapSet(s.activeRegionIdByModel, s.currentModelId, next.activeRegionId) : s.activeRegionIdByModel };
  }),
  setSelectedRegionIds: (ids) => set((s) => {
    const valid = new Set(s.regions.map((r) => r.id));
    const selectedRegionIds = Array.from(new Set(ids.filter((id) => valid.has(id))));
    const activeRegionId = selectedRegionIds[selectedRegionIds.length - 1] ?? null;
    return { selectedRegionIds, activeRegionId, selectionAnchorRegionId: selectedRegionIds[0] ?? null, activeRegionIdByModel: s.currentModelId ? mapSet(s.activeRegionIdByModel, s.currentModelId, activeRegionId) : s.activeRegionIdByModel };
  }),
  updateBrush: (patch) => set((s) => ({ brush: { ...s.brush, ...patch } })),
  updateSlot: (slotId, patch) => set((s) => {
    const slots = s.slots.map((slot) => (slot.id === slotId ? { ...slot, ...patch } : slot));
    const prev = s.slotConfigs[slotId];
    const slotConfigs = { ...s.slotConfigs, [slotId]: { ...prev, isBlocker: patch.isBlocker ?? prev.isBlocker, blockerBufferMm: patch.blockerBufferMm ?? prev.blockerBufferMm } };
    return {
      slots, slotConfigs,
      slotsByModel: s.currentModelId ? mapSet(s.slotsByModel, s.currentModelId, cloneColorSlots(slots)) : s.slotsByModel,
      slotConfigsByModel: s.currentModelId ? mapSet(s.slotConfigsByModel, s.currentModelId, cloneSlotConfigs(slotConfigs)) : s.slotConfigsByModel,
      overlayVersion: s.overlayVersion + 1,
    };
  }),
  setEntityHud: (entityHud) => { if (get().entityHud !== entityHud) set({ entityHud }); },
  setEyedropper: (patch) => set((s) => ({ eyedropper: { ...s.eyedropper, ...patch } })),
  setIsolation: (patch) => set((s) => ({ isolation: { ...s.isolation, ...patch } })),
  setChalkAnchor: (chalkAnchor) => { if (get().chalkAnchor !== chalkAnchor) set({ chalkAnchor }); },

  addRegion: (region) => set((s) => {
    const targetId = region.modelId || s.currentModelId;
    const cloned: PaintRegion = { ...region, modelId: targetId ?? '', faceIds: new Set(region.faceIds) };
    const existing = targetId ? (s.currentModelId === targetId ? s.regions : s.regionsByModel.get(targetId) ?? []) : s.regions;
    const nextRegions = [...existing.filter((r) => r.id !== cloned.id), cloned];
    const isCurrent = targetId === null || targetId === s.currentModelId;
    return {
      regionsByModel: targetId ? mapSet(s.regionsByModel, targetId, clonePaintRegions(nextRegions)) : s.regionsByModel,
      activeRegionIdByModel: targetId ? mapSet(s.activeRegionIdByModel, targetId, cloned.id) : s.activeRegionIdByModel,
      ...(isCurrent ? { regions: nextRegions, activeRegionId: cloned.id, selectedRegionIds: [cloned.id], selectionAnchorRegionId: cloned.id } : {}),
      overlayVersion: s.overlayVersion + 1,
    };
  }),
  updateRegion: (regionId, patch) => set((s) => {
    const regions = s.regions.map((r) =>
      r.id === regionId ? { ...r, ...patch, faceIds: patch.faceIds ? new Set(patch.faceIds) : r.faceIds } : r,
    );
    return {
      regions,
      regionsByModel: s.currentModelId ? mapSet(s.regionsByModel, s.currentModelId, clonePaintRegions(regions)) : s.regionsByModel,
      overlayVersion: s.overlayVersion + 1,
    };
  }),
  applyReconciledRegions: (modelId, nextRegions, nextActiveRegionId) => set((s) => {
    const isCurrent = s.currentModelId === modelId;
    return {
      regionsByModel: mapSet(s.regionsByModel, modelId, clonePaintRegions(nextRegions)),
      activeRegionIdByModel: mapSet(s.activeRegionIdByModel, modelId, nextActiveRegionId),
      ...(isCurrent ? { regions: clonePaintRegions(nextRegions), activeRegionId: nextActiveRegionId, ...pruneRegionSelection(s.selectedRegionIds, s.selectionAnchorRegionId, nextRegions, nextActiveRegionId) } : {}),
      overlayVersion: s.overlayVersion + 1,
    };
  }),
  setRegionFaceIds: (regionId, faceIds) => get().updateRegion(regionId, { faceIds: new Set(faceIds) }),
  reassignRegionSlot: (regionId, nextSlotId) => get().updateRegion(regionId, { slotId: nextSlotId }),

  removeRegionWithSupports: (regionId, modelId) => get().removeRegionsWithSupports([regionId], modelId),
  removeRegionsWithSupports: (regionIds, modelId) => {
    const s = get(), targetId = modelId ?? s.currentModelId;
    if (!targetId) return;
    const isCurrent = s.currentModelId === targetId;
    const res = computeRemoveRegionsWithSupports(targetId, regionIds, isCurrent ? s.regions : (s.regionsByModel.get(targetId) ?? []), isCurrent ? s.activeRegionId : (s.activeRegionIdByModel.get(targetId) ?? null), s.overlayTreesByModel.get(targetId));
    if (!res) return;
    set({
      regionsByModel: mapSet(s.regionsByModel, targetId, clonePaintRegions(res.nextRegions)),
      activeRegionIdByModel: mapSet(s.activeRegionIdByModel, targetId, res.nextActiveRegionId),
      ...(isCurrent ? { regions: res.nextRegions, activeRegionId: res.nextActiveRegionId, ...pruneRegionSelection(s.selectedRegionIds, s.selectionAnchorRegionId, res.nextRegions, res.nextActiveRegionId) } : {}),
      overlayVersion: s.overlayVersion + 1,
    });
    pushPainterHistoryEntry(res.historyPayload, regionIds.length > 1 ? SUPPORT_PAINTER_REMOVE_REGIONS_MSG : SUPPORT_PAINTER_REMOVE_REGION_MSG);
  },

  clearSlotPaintWithSupports: (slotId, modelId) => {
    const s = get();
    const targetId = modelId ?? s.currentModelId;
    if (!targetId) return;
    const isCurrent = s.currentModelId === targetId;
    const res = computeClearSlotPaintWithSupports(
      targetId, slotId,
      isCurrent ? s.regions : (s.regionsByModel.get(targetId) ?? []),
      isCurrent ? s.activeRegionId : (s.activeRegionIdByModel.get(targetId) ?? null),
      isCurrent ? s.slots : (s.slotsByModel.get(targetId) ?? s.slots),
      s.overlayTreesByModel.get(targetId),
    );
    if (!res) return;
    set({
      regionsByModel: mapSet(s.regionsByModel, targetId, clonePaintRegions(res.nextRegions)),
      activeRegionIdByModel: mapSet(s.activeRegionIdByModel, targetId, res.nextActiveRegionId),
      ...(isCurrent ? { regions: res.nextRegions, activeRegionId: res.nextActiveRegionId, ...pruneRegionSelection(s.selectedRegionIds, s.selectionAnchorRegionId, res.nextRegions, res.nextActiveRegionId) } : {}),
      overlayVersion: s.overlayVersion + 1,
    });
    pushPainterHistoryEntry(res.historyPayload, SUPPORT_PAINTER_CLEAR_SLOT_MSG);
  },

  clearAllPaintWithSupports: (modelId) => {
    const s = get();
    const targetId = modelId ?? s.currentModelId;
    if (!targetId) return;
    const isCurrent = s.currentModelId === targetId;
    const res = computeClearAllPaintWithSupports(
      targetId,
      isCurrent ? s.regions : (s.regionsByModel.get(targetId) ?? []),
      isCurrent ? s.activeRegionId : (s.activeRegionIdByModel.get(targetId) ?? null),
      s.overlayTreesByModel.get(targetId),
    );
    if (!res) return;
    set({
      regionsByModel: mapSet(s.regionsByModel, targetId, []),
      activeRegionIdByModel: mapSet(s.activeRegionIdByModel, targetId, null),
      pipelineResultsByModel: mapSet(s.pipelineResultsByModel, targetId, null),
      failedCandidatesByModel: mapSet(s.failedCandidatesByModel, targetId, []),
      ...(isCurrent ? { regions: [], activeRegionId: null, selectedRegionIds: [], selectionAnchorRegionId: null, lastPipelineResult: null, failedCandidates: [], activeFailureIndex: null, isolatedStage: null } : {}),
      overlayVersion: s.overlayVersion + 1,
    });
    pushPainterHistoryEntry(res.historyPayload, SUPPORT_PAINTER_CLEAR_ALL_MSG);
  },

  bumpOverlayVersion: () => set((s) => ({ overlayVersion: s.overlayVersion + 1 })),

  addSlotOperation: (slotId, type, overrides) => {
    const created = cloneModifierStage({ ...createDefaultOperation(type, slotId), ...overrides });
    set((s) => buildCommitSlotConfigOpsPatch(s, slotId, [...s.slotConfigs[slotId].operations, created]));
    return created;
  },
  updateSlotOperation: (slotId, stageIdOrIndex, patch) => set((s) => {
    const ops = s.slotConfigs[slotId].operations;
    const idx = resolveStageIndex(ops, stageIdOrIndex);
    if (idx === -1) return s;
    const nextOps = [...ops];
    nextOps[idx] = patchModifierStage(ops[idx], patch);
    return buildCommitSlotConfigOpsPatch(s, slotId, nextOps);
  }),
  removeSlotOperation: (slotId, stageIdOrIndex) => set((s) => {
    const ops = s.slotConfigs[slotId].operations;
    const idx = resolveStageIndex(ops, stageIdOrIndex);
    return idx === -1 ? s : buildCommitSlotConfigOpsPatch(s, slotId, ops.filter((_, i) => i !== idx));
  }),
  reorderSlotOperations: (slotId, fromIndex, toIndex) => set((s) => {
    const ops = s.slotConfigs[slotId].operations;
    if (fromIndex < 0 || toIndex < 0 || fromIndex >= ops.length || toIndex >= ops.length || fromIndex === toIndex) return s;
    const nextOps = [...ops];
    const [moved] = nextOps.splice(fromIndex, 1);
    nextOps.splice(toIndex, 0, moved);
    return buildCommitSlotConfigOpsPatch(s, slotId, nextOps);
  }),
  updateSlotConfig: (slotId, patch) => set((s) =>
    buildCommitSlotConfigOpsPatch(s, slotId, s.slotConfigs[slotId].operations, undefined, patch),
  ),
  applyPipelinePresetToSlot: (slotId, presetId) => set((s) => {
    const nextOps = resolvePresetOperations(slotId, presetId, s.savedPresets);
    if (!nextOps) return s;
    const defaults = resolvePresetDefaults(presetId, s.savedPresets);
    return buildCommitSlotConfigOpsPatch(
      s,
      slotId,
      nextOps,
      s.slots.map((slot) => (slot.id === slotId ? { ...slot, presetId } : slot)),
      defaults ?? undefined,
    );
  }),
  applyDraftSlotConfigs: (slotConfigs, slots) => {
    const modelId = get().currentModelId;
    set((s) => buildApplyDraftSlotConfigsPatch(s, slotConfigs, slots));
    markModelDirtySinceBuild(modelId);
  },
  saveSlotAsCustomPreset: (slotId, name) => {
    const cfg = get().slotConfigs[slotId];
    const res = upsertCustomPreset(get().savedPresets, name, cfg.operations, createRegionUuid, {
      supportPresetId: cfg.supportPresetId,
      autoBrace: cfg.autoBrace,
    });
    if (!res) return null;
    set({ savedPresets: res.nextPresets });
    return res.preset;
  },
  renameCustomPreset: (presetId, nextName) => {
    const prev = get().savedPresets;
    const next = renameCustomPresetInList(prev, presetId, nextName);
    if (!next.some((p, i) => p !== prev[i])) return false;
    persistSavedPresets(next);
    set({ savedPresets: next });
    return true;
  },
  deleteCustomPreset: (presetId) => set((s) => {
    const savedPresets = s.savedPresets.filter((p) => p.id !== presetId);
    persistSavedPresets(savedPresets);
    return { savedPresets };
  }),
  importCustomPresetsJson: (rawJson) => {
    const { result, nextPresets } = mergeImportedPresets(get().savedPresets, rawJson);
    if (nextPresets) set({ savedPresets: nextPresets });
    return result;
  },
  exportCustomPresetsJson: () => exportPresetsToJson(get().savedPresets),
  hydrateSavedPresets: () => { const loaded = loadSavedPresets(); if (loaded.length > 0 || get().savedPresets.length > 0) set({ savedPresets: loaded }); },

  setPipelineResult: (result, modelId) => set((s) => {
    const id = modelId ?? s.currentModelId;
    return {
      pipelineResultsByModel: id ? mapSet(s.pipelineResultsByModel, id, result) : s.pipelineResultsByModel,
      ...(id === null || id === s.currentModelId ? { lastPipelineResult: result } : {}),
    };
  }),
  setFailedCandidates: (candidates, modelId) => set((s) => {
    const id = modelId ?? s.currentModelId;
    return {
      failedCandidatesByModel: id ? mapSet(s.failedCandidatesByModel, id, [...candidates]) : s.failedCandidatesByModel,
      ...(id === null || id === s.currentModelId ? { failedCandidates: [...candidates], activeFailureIndex: candidates.length > 0 ? 0 : null } : {}),
    };
  }),
  setActiveFailureIndex: (activeFailureIndex) => { if (get().activeFailureIndex !== activeFailureIndex) set({ activeFailureIndex }); },
  setIsolatedStage: (isolatedStage) => { if (get().isolatedStage !== isolatedStage) set({ isolatedStage }); },
  setShowCandidatePreview: (showCandidatePreview) => { if (get().showCandidatePreview !== showCandidatePreview) set({ showCandidatePreview }); },
  setInstantMode: (instantMode) => { if (get().instantMode !== instantMode) set({ instantMode }); },
  setAutoBraceGeneratedSupports: (autoBraceGeneratedSupports) => { if (get().autoBraceGeneratedSupports !== autoBraceGeneratedSupports) set({ autoBraceGeneratedSupports }); },
  clearStagingPreview: (modelId) => set((s) => {
    const id = modelId ?? s.currentModelId;
    return {
      pipelineResultsByModel: id ? mapSet(s.pipelineResultsByModel, id, null) : s.pipelineResultsByModel,
      failedCandidatesByModel: id ? mapSet(s.failedCandidatesByModel, id, []) : s.failedCandidatesByModel,
      ...(id === null || id === s.currentModelId ? { lastPipelineResult: null, failedCandidates: [], activeFailureIndex: null, isolatedStage: null } : {}),
    };
  }),

  snapshotModelData: (modelId) => buildSnapshotModelData(get(), modelId),

  restoreModelData: (modelId, snapshot) => {
    if (!snapshot) return;
    const tree = get().getOrCreateOverlayTreeManager(modelId);
    if (snapshot.treeJson) tree.deserialize(snapshot.treeJson);
    else tree.clearAll();
    tree.notify();
    set((s) => buildRestoreModelDataPatch(s, modelId, snapshot));
  },

  restoreFromVoxl: (modelId, payload) => {
    if (!payload || payload.version !== 1) return;
    set((s) => buildRestoreFromVoxlPatch(s, modelId, payload));
  },

  resetAllPainterState: () => {
    get().overlayTreesByModel.forEach((tree) => { tree.clearAll(); tree.dispose(); });
    set(createInitialPainterStoreFields());
  },
}));

export const peekOverlayTreeManager = (modelId: string) => useSupportPainterStore.getState().peekOverlayTreeManager(modelId);
export const getOrCreateOverlayTreeManager = (modelId: string) => useSupportPainterStore.getState().getOrCreateOverlayTreeManager(modelId);
