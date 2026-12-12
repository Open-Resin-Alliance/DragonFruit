import { create } from 'zustand';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_BRUSH_SETTINGS, DEFAULT_COLOR_SLOTS, createDefaultSlotConfigs } from '../core/types';
import type {
  BrushSettings, ChalkAnchor, ColorSlot, ColorSlotIndex, EntityHUDState, EyedropperState,
  FailedPlacementCandidate, IsolationState, ModifierOperationType, ModifierStageConfig,
  PaintRegion, PipelineExecutionResult, SlotPipelineConfig,
} from '../core/types';
import {
  createDefaultOperation, exportPresetsToJson, loadSavedPresets, mergeImportedPresets,
  patchModifierStage, persistSavedPresets, resolvePresetOperations, resolveStageIndex, upsertCustomPreset,
} from './presetLibrary';
import type { ImportPresetsResult, SavedPainterPipelinePreset } from './presetLibrary';
import {
  SUPPORT_PAINTER_CLEAR_ALL_MSG, SUPPORT_PAINTER_REMOVE_REGION_MSG, buildModelSwitchState,
  computeClearAllPaintWithSupports, computeRemoveRegionWithSupports, pushPainterHistoryEntry,
} from './roiSupportSync';
import {
  cloneColorSlots, cloneModifierStage, clonePaintRegions, cloneSlotConfigs,
  createInitialEyedropperState, createRegionUuid, createResetProjectionFields,
  deserializePaintRegions, isColorSlotIndex, painterSlotConfigsMatchDefault,
  painterSlotsMatchDefault, serializePaintRegions,
} from './serialization';
import type { SupportPainterModelSnapshot, SupportPainterVoxlExtensionPayload } from './serialization';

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
  activeRegionId: string | null;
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
  autoBraceGeneratedSupports: boolean;
  savedPresets: SavedPainterPipelinePreset[];
  overlayVersion: number;

  peekOverlayTreeManager: (modelId: string) => OverlayTreeManager | undefined;
  getOrCreateOverlayTreeManager: (modelId: string) => OverlayTreeManager;
  setCurrentModelId: (nextModelId: string | null) => void;
  clearModelData: (modelId: string) => void;
  setIsActive: (isActive: boolean) => void;
  setActiveSlotId: (slotId: ColorSlotIndex) => void;
  setActiveRegionId: (regionId: string | null) => void;
  updateBrush: (patch: Partial<BrushSettings>) => void;
  updateSlot: (slotId: ColorSlotIndex, patch: Partial<ColorSlot>) => void;
  setEntityHud: (hud: EntityHUDState | null) => void;
  setEyedropper: (patch: Partial<EyedropperState>) => void;
  setIsolation: (patch: Partial<IsolationState>) => void;
  setChalkAnchor: (anchor: ChalkAnchor | null) => void;
  addRegion: (region: PaintRegion) => void;
  updateRegion: (regionId: string, patch: Partial<PaintRegion>) => void;
  setRegionFaceIds: (regionId: string, faceIds: Iterable<number>) => void;
  reassignRegionSlot: (regionId: string, nextSlotId: ColorSlotIndex) => void;
  removeRegionWithSupports: (regionId: string, modelId?: string) => void;
  clearAllPaintWithSupports: (modelId?: string) => void;
  bumpOverlayVersion: () => void;
  addSlotOperation: (slotId: ColorSlotIndex, type: ModifierOperationType, overrides?: Partial<ModifierStageConfig>) => ModifierStageConfig;
  updateSlotOperation: (slotId: ColorSlotIndex, stageIdOrIndex: string | number, patch: Partial<ModifierStageConfig>) => void;
  removeSlotOperation: (slotId: ColorSlotIndex, stageIdOrIndex: string | number) => void;
  reorderSlotOperations: (slotId: ColorSlotIndex, fromIndex: number, toIndex: number) => void;
  applyPipelinePresetToSlot: (slotId: ColorSlotIndex, presetId: string) => void;
  saveSlotAsCustomPreset: (slotId: ColorSlotIndex, name: string) => SavedPainterPipelinePreset | null;
  deleteCustomPreset: (presetId: string) => void;
  importCustomPresetsJson: (rawJson: string) => ImportPresetsResult;
  exportCustomPresetsJson: () => string;
  hydrateSavedPresets: () => void;
  setPipelineResult: (result: PipelineExecutionResult | null, modelId?: string) => void;
  setFailedCandidates: (candidates: FailedPlacementCandidate[], modelId?: string) => void;
  setActiveFailureIndex: (index: number | null) => void;
  setIsolatedStage: (stageId: string | null) => void;
  setShowCandidatePreview: (show: boolean) => void;
  setAutoBraceGeneratedSupports: (enabled: boolean) => void;
  clearStagingPreview: (modelId?: string) => void;
  snapshotModelData: (modelId: string) => SupportPainterModelSnapshot | null;
  restoreModelData: (modelId: string, snapshot: SupportPainterModelSnapshot | null) => void;
  restoreFromVoxl: (modelId: string, payload: SupportPainterVoxlExtensionPayload | null | undefined) => void;
  resetAllPainterState: () => void;
}

const mapSet = <K, V>(m: Map<K, V>, k: K, v: V) => { const n = new Map(m); n.set(k, v); return n; };
const mapDel = <K, V>(m: Map<K, V>, k: K) => { const n = new Map(m); n.delete(k); return n; };

function createInitialFields() {
  return {
    overlayTreesByModel: new Map<string, OverlayTreeManager>(),
    regionsByModel: new Map<string, PaintRegion[]>(),
    slotsByModel: new Map<string, ColorSlot[]>(),
    slotConfigsByModel: new Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>(),
    pipelineResultsByModel: new Map<string, PipelineExecutionResult | null>(),
    failedCandidatesByModel: new Map<string, FailedPlacementCandidate[]>(),
    activeRegionIdByModel: new Map<string, string | null>(),
    activeSlotIdByModel: new Map<string, ColorSlotIndex>(),
    isActive: false,
    currentModelId: null as string | null,
    brush: { ...DEFAULT_BRUSH_SETTINGS },
    eyedropper: createInitialEyedropperState(),
    showCandidatePreview: true,
    autoBraceGeneratedSupports: true,
    savedPresets: [] as SavedPainterPipelinePreset[],
    overlayVersion: 0,
    ...createResetProjectionFields(),
  };
}

function commitSlotConfigOps(
  s: SupportPainterStoreState,
  slotId: ColorSlotIndex,
  operations: ModifierStageConfig[],
  slotsOverride?: ColorSlot[],
) {
  const slotConfigs = { ...s.slotConfigs, [slotId]: { ...s.slotConfigs[slotId], operations } };
  const slots = slotsOverride ?? s.slots;
  return {
    slots,
    slotConfigs,
    slotConfigsByModel: s.currentModelId ? mapSet(s.slotConfigsByModel, s.currentModelId, cloneSlotConfigs(slotConfigs)) : s.slotConfigsByModel,
    slotsByModel: slotsOverride && s.currentModelId ? mapSet(s.slotsByModel, s.currentModelId, cloneColorSlots(slots)) : s.slotsByModel,
    overlayVersion: s.overlayVersion + 1,
  };
}

export const useSupportPainterStore = create<SupportPainterStoreState>((set, get) => ({
  ...createInitialFields(),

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
    set({
      overlayTreesByModel: mapDel(s.overlayTreesByModel, modelId),
      regionsByModel: mapDel(s.regionsByModel, modelId),
      slotsByModel: mapDel(s.slotsByModel, modelId),
      slotConfigsByModel: mapDel(s.slotConfigsByModel, modelId),
      pipelineResultsByModel: mapDel(s.pipelineResultsByModel, modelId),
      failedCandidatesByModel: mapDel(s.failedCandidatesByModel, modelId),
      activeRegionIdByModel: mapDel(s.activeRegionIdByModel, modelId),
      activeSlotIdByModel: mapDel(s.activeSlotIdByModel, modelId),
      ...(s.currentModelId === modelId ? { currentModelId: null, ...createResetProjectionFields() } : {}),
      overlayVersion: s.overlayVersion + 1,
    });
  },

  setIsActive: (isActive) => { if (get().isActive !== isActive) set({ isActive }); },
  setActiveSlotId: (activeSlotId) => set((s) =>
    s.activeSlotId === activeSlotId && (!s.currentModelId || s.activeSlotIdByModel.get(s.currentModelId) === activeSlotId)
      ? s
      : { activeSlotId, activeSlotIdByModel: s.currentModelId ? mapSet(s.activeSlotIdByModel, s.currentModelId, activeSlotId) : s.activeSlotIdByModel },
  ),
  setActiveRegionId: (activeRegionId) => set((s) =>
    s.activeRegionId === activeRegionId && (!s.currentModelId || (s.activeRegionIdByModel.get(s.currentModelId) ?? null) === activeRegionId)
      ? s
      : { activeRegionId, activeRegionIdByModel: s.currentModelId ? mapSet(s.activeRegionIdByModel, s.currentModelId, activeRegionId) : s.activeRegionIdByModel },
  ),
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
      ...(isCurrent ? { regions: nextRegions, activeRegionId: cloned.id } : {}),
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
  setRegionFaceIds: (regionId, faceIds) => get().updateRegion(regionId, { faceIds: new Set(faceIds) }),
  reassignRegionSlot: (regionId, nextSlotId) => get().updateRegion(regionId, { slotId: nextSlotId }),

  removeRegionWithSupports: (regionId, modelId) => {
    const s = get();
    const targetId = modelId ?? s.currentModelId;
    if (!targetId) return;
    const isCurrent = s.currentModelId === targetId;
    const res = computeRemoveRegionWithSupports(
      targetId, regionId,
      isCurrent ? s.regions : (s.regionsByModel.get(targetId) ?? []),
      isCurrent ? s.activeRegionId : (s.activeRegionIdByModel.get(targetId) ?? null),
      s.overlayTreesByModel.get(targetId),
    );
    if (!res) return;
    set({
      regionsByModel: mapSet(s.regionsByModel, targetId, clonePaintRegions(res.nextRegions)),
      activeRegionIdByModel: mapSet(s.activeRegionIdByModel, targetId, res.nextActiveRegionId),
      ...(isCurrent ? { regions: res.nextRegions, activeRegionId: res.nextActiveRegionId } : {}),
      overlayVersion: s.overlayVersion + 1,
    });
    pushPainterHistoryEntry(res.historyPayload, SUPPORT_PAINTER_REMOVE_REGION_MSG);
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
      ...(isCurrent ? { regions: [], activeRegionId: null, lastPipelineResult: null, failedCandidates: [], activeFailureIndex: null, isolatedStage: null } : {}),
      overlayVersion: s.overlayVersion + 1,
    });
    pushPainterHistoryEntry(res.historyPayload, SUPPORT_PAINTER_CLEAR_ALL_MSG);
  },

  bumpOverlayVersion: () => set((s) => ({ overlayVersion: s.overlayVersion + 1 })),

  addSlotOperation: (slotId, type, overrides) => {
    const created = cloneModifierStage({ ...createDefaultOperation(type, slotId), ...overrides });
    set((s) => commitSlotConfigOps(s, slotId, [...s.slotConfigs[slotId].operations, created]));
    return created;
  },
  updateSlotOperation: (slotId, stageIdOrIndex, patch) => set((s) => {
    const ops = s.slotConfigs[slotId].operations;
    const idx = resolveStageIndex(ops, stageIdOrIndex);
    if (idx === -1) return s;
    const nextOps = [...ops];
    nextOps[idx] = patchModifierStage(ops[idx], patch);
    return commitSlotConfigOps(s, slotId, nextOps);
  }),
  removeSlotOperation: (slotId, stageIdOrIndex) => set((s) => {
    const ops = s.slotConfigs[slotId].operations;
    const idx = resolveStageIndex(ops, stageIdOrIndex);
    return idx === -1 ? s : commitSlotConfigOps(s, slotId, ops.filter((_, i) => i !== idx));
  }),
  reorderSlotOperations: (slotId, fromIndex, toIndex) => set((s) => {
    const ops = s.slotConfigs[slotId].operations;
    if (fromIndex < 0 || toIndex < 0 || fromIndex >= ops.length || toIndex >= ops.length || fromIndex === toIndex) return s;
    const nextOps = [...ops];
    const [moved] = nextOps.splice(fromIndex, 1);
    nextOps.splice(toIndex, 0, moved);
    return commitSlotConfigOps(s, slotId, nextOps);
  }),
  applyPipelinePresetToSlot: (slotId, presetId) => set((s) => {
    const nextOps = resolvePresetOperations(slotId, presetId, s.savedPresets);
    if (!nextOps) return s;
    return commitSlotConfigOps(s, slotId, nextOps, s.slots.map((slot) => (slot.id === slotId ? { ...slot, presetId } : slot)));
  }),
  saveSlotAsCustomPreset: (slotId, name) => {
    const res = upsertCustomPreset(get().savedPresets, name, get().slotConfigs[slotId].operations, createRegionUuid);
    if (!res) return null;
    set({ savedPresets: res.nextPresets });
    return res.preset;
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
  setAutoBraceGeneratedSupports: (autoBraceGeneratedSupports) => { if (get().autoBraceGeneratedSupports !== autoBraceGeneratedSupports) set({ autoBraceGeneratedSupports }); },
  clearStagingPreview: (modelId) => set((s) => {
    const id = modelId ?? s.currentModelId;
    return {
      pipelineResultsByModel: id ? mapSet(s.pipelineResultsByModel, id, null) : s.pipelineResultsByModel,
      failedCandidatesByModel: id ? mapSet(s.failedCandidatesByModel, id, []) : s.failedCandidatesByModel,
      ...(id === null || id === s.currentModelId ? { lastPipelineResult: null, failedCandidates: [], activeFailureIndex: null, isolatedStage: null } : {}),
    };
  }),

  snapshotModelData: (modelId) => {
    const s = get();
    const isCurrent = s.currentModelId === modelId;
    const tree = s.overlayTreesByModel.get(modelId);
    const regions = isCurrent ? s.regions : s.regionsByModel.get(modelId);
    const slots = isCurrent ? s.slots : s.slotsByModel.get(modelId);
    const slotConfigs = isCurrent ? s.slotConfigs : s.slotConfigsByModel.get(modelId);
    const activeRegionId = isCurrent ? s.activeRegionId : (s.activeRegionIdByModel.get(modelId) ?? null);
    if (
      !(tree && tree.getFaceCount() > 0) && !(regions && regions.length > 0) &&
      !(slots && !painterSlotsMatchDefault(slots)) && !(slotConfigs && !painterSlotConfigsMatchDefault(slotConfigs))
    ) return null;
    return {
      treeJson: tree ? tree.serialize() : '',
      regions: regions ? serializePaintRegions(regions) : [],
      slots: slots ? cloneColorSlots(slots) : cloneColorSlots(DEFAULT_COLOR_SLOTS),
      slotConfigs: slotConfigs ? cloneSlotConfigs(slotConfigs) : createDefaultSlotConfigs(),
      activeRegionId,
    };
  },

  restoreModelData: (modelId, snapshot) => {
    if (!snapshot) return;
    const tree = get().getOrCreateOverlayTreeManager(modelId);
    if (snapshot.treeJson) tree.deserialize(snapshot.treeJson);
    else tree.clearAll();
    tree.notify();
    const regions = deserializePaintRegions(snapshot.regions, modelId);
    const slots = snapshot.slots.length > 0 ? cloneColorSlots(snapshot.slots) : cloneColorSlots(DEFAULT_COLOR_SLOTS);
    const slotConfigs = cloneSlotConfigs(snapshot.slotConfigs);
    const activeRegionId = snapshot.activeRegionId && regions.some((r) => r.id === snapshot.activeRegionId)
      ? snapshot.activeRegionId : (regions[0]?.id ?? null);
    set((s) => ({
      regionsByModel: mapSet(s.regionsByModel, modelId, clonePaintRegions(regions)),
      slotsByModel: mapSet(s.slotsByModel, modelId, cloneColorSlots(slots)),
      slotConfigsByModel: mapSet(s.slotConfigsByModel, modelId, cloneSlotConfigs(slotConfigs)),
      activeRegionIdByModel: mapSet(s.activeRegionIdByModel, modelId, activeRegionId),
      ...(s.currentModelId === modelId ? { regions, slots, slotConfigs, activeRegionId } : {}),
      overlayVersion: s.overlayVersion + 1,
    }));
  },

  restoreFromVoxl: (modelId, payload) => {
    if (!payload || payload.version !== 1) return;
    const slots = payload.slots.length > 0 ? cloneColorSlots(payload.slots) : cloneColorSlots(DEFAULT_COLOR_SLOTS);
    const slotConfigs = payload.slotConfigs ? cloneSlotConfigs(payload.slotConfigs) : createDefaultSlotConfigs();
    const activeSlotId: ColorSlotIndex = isColorSlotIndex(payload.activeSlotId) ? payload.activeSlotId : 1;
    set((s) => ({
      slotsByModel: mapSet(s.slotsByModel, modelId, cloneColorSlots(slots)),
      slotConfigsByModel: mapSet(s.slotConfigsByModel, modelId, cloneSlotConfigs(slotConfigs)),
      activeSlotIdByModel: mapSet(s.activeSlotIdByModel, modelId, activeSlotId),
      ...(s.currentModelId === modelId ? { slots, slotConfigs, activeSlotId } : {}),
      overlayVersion: s.overlayVersion + 1,
    }));
  },

  resetAllPainterState: () => {
    get().overlayTreesByModel.forEach((tree) => { tree.clearAll(); tree.dispose(); });
    set(createInitialFields());
  },
}));

export const peekOverlayTreeManager = (modelId: string) => useSupportPainterStore.getState().peekOverlayTreeManager(modelId);
export const getOrCreateOverlayTreeManager = (modelId: string) => useSupportPainterStore.getState().getOrCreateOverlayTreeManager(modelId);
