import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_BRUSH_SETTINGS, DEFAULT_COLOR_SLOTS, createDefaultSlotConfigs } from '../core/types';
import type {
  ColorSlot, ColorSlotIndex, FailedPlacementCandidate, ModifierStageConfig, PaintRegion,
  PipelineExecutionResult, SlotPipelineConfig, StageExecutionMetric,
} from '../core/types';
import type { PresetBrushId } from './presetBrushes';
import type { SavedPainterPipelinePreset } from './presetLibrary';
import {
  cloneColorSlots, clonePaintRegions, cloneSlotConfigs, createInitialEyedropperState,
  createResetProjectionFields, deserializePaintRegions, isColorSlotIndex,
  painterSlotConfigsMatchDefault, painterSlotsMatchDefault, serializePaintRegions,
} from './serialization';
import type {
  ModelConsolidationSettings,
  SupportPainterModelSnapshot,
  SupportPainterVoxlExtensionPayload,
} from './serialization';
import { migrateLegacy10SlotSnapshot, migrateLegacy10SlotVoxlPayload } from './slotMigration';

export interface PerModelMapsSlice {
  overlayTreesByModel: Map<string, OverlayTreeManager>;
  regionsByModel: Map<string, PaintRegion[]>;
  slotsByModel: Map<string, ColorSlot[]>;
  slotConfigsByModel: Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>;
  pipelineResultsByModel: Map<string, PipelineExecutionResult | null>;
  failedCandidatesByModel: Map<string, FailedPlacementCandidate[]>;
  activeRegionIdByModel: Map<string, string | null>;
  activeSlotIdByModel: Map<string, ColorSlotIndex>;
  consolidationByModel: Map<string, ModelConsolidationSettings>;
  currentModelId: string | null;
  regions: PaintRegion[];
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  lastPipelineResult: PipelineExecutionResult | null;
  failedCandidates: FailedPlacementCandidate[];
  activeRegionId: string | null;
  activeSlotId: ColorSlotIndex;
  consolidateOntoLockedRois: boolean;
  globalLeafBranchConsolidation: boolean;
  overlayVersion: number;
}

const mSet = <K, V>(m: Map<K, V>, k: K, v: V) => { const n = new Map(m); n.set(k, v); return n; };
const mDel = <K, V>(m: Map<K, V>, k: K) => { const n = new Map(m); n.delete(k); return n; };

/** Filters a PipelineExecutionResult to candidates matching `keepRegion`, returning `null` if empty. */
export function prunePipelineResultByRegionIds(
  result: PipelineExecutionResult | null,
  keepRegion: (regionId: string | undefined) => boolean,
): PipelineExecutionResult | null {
  if (!result) return null;
  const acceptedCandidates = result.acceptedCandidates.filter((c) => keepRegion(c.regionId));
  const suppressedCandidates = result.suppressedCandidates.filter((r) => keepRegion(r.candidate.regionId));
  const blockedCandidates = result.blockedCandidates.filter((r) => keepRegion(r.candidate.regionId));
  if (acceptedCandidates.length === 0 && suppressedCandidates.length === 0 && blockedCandidates.length === 0) {
    return null;
  }
  const metricMap = new Map<string, StageExecutionMetric>();
  for (const m of result.stageMetrics) {
    metricMap.set(`${m.slotId}:${m.stageId}`, { ...m, generatedCount: 0, acceptedCount: 0, suppressedCount: 0, blockedCount: 0 });
  }
  const bump = (slotId: ColorSlotIndex, stageId: string, field: 'acceptedCount' | 'suppressedCount' | 'blockedCount') => {
    const entry = metricMap.get(`${slotId}:${stageId}`);
    if (!entry) return;
    entry[field]++;
    entry.generatedCount++;
  };
  for (const c of acceptedCandidates) bump(c.slotId, c.stageId, 'acceptedCount');
  for (const r of suppressedCandidates) bump(r.candidate.slotId, r.candidate.stageId, 'suppressedCount');
  for (const r of blockedCandidates) bump(r.candidate.slotId, r.candidate.stageId, 'blockedCount');
  return {
    acceptedCandidates,
    suppressedCandidates,
    blockedCandidates,
    stageMetrics: Array.from(metricMap.values()),
    totalDurationMs: result.totalDurationMs,
  };
}

/** Filters failed candidate markers to entries matching `keepRegion`. */
export function pruneFailedCandidatesByRegionIds(
  failures: readonly FailedPlacementCandidate[],
  keepRegion: (regionId: string | undefined) => boolean,
): FailedPlacementCandidate[] {
  return failures.filter((f) => keepRegion(f.candidate.regionId));
}

/** Builds a store patch pruning staged preview & failure markers for `targetId` to `nextRegions`. */
export function buildPrunedModelStagingPatch(
  s: {
    currentModelId: string | null;
    pipelineResultsByModel?: Map<string, PipelineExecutionResult | null>;
    failedCandidatesByModel?: Map<string, FailedPlacementCandidate[]>;
    lastPipelineResult?: PipelineExecutionResult | null;
    failedCandidates?: FailedPlacementCandidate[];
    activeFailureIndex?: number | null;
  },
  targetId: string,
  nextRegions: readonly PaintRegion[],
) {
  if (!s.pipelineResultsByModel || !s.failedCandidatesByModel) return {};
  const isCurrent = s.currentModelId === targetId;
  const validNextIds = new Set(nextRegions.map((r) => r.id));
  const curPipeline = isCurrent ? (s.lastPipelineResult ?? null) : (s.pipelineResultsByModel.get(targetId) ?? null);
  let prunedPipeline = prunePipelineResultByRegionIds(curPipeline, (rid) => rid === undefined || validNextIds.has(rid));
  if (prunedPipeline && prunedPipeline.acceptedCandidates.length === 0 && prunedPipeline.suppressedCandidates.length === 0) {
    prunedPipeline = null;
  }
  const curFailures = isCurrent ? (s.failedCandidates ?? []) : (s.failedCandidatesByModel.get(targetId) ?? []);
  const prunedFailures = pruneFailedCandidatesByRegionIds(curFailures, (rid) => (rid !== undefined ? validNextIds.has(rid) : nextRegions.length > 0));
  const prevIdx = s.activeFailureIndex ?? null;
  const nextActiveFailureIndex = prunedFailures.length === 0
    ? null
    : (prevIdx !== null ? Math.min(prevIdx, prunedFailures.length - 1) : null);
  return {
    pipelineResultsByModel: mSet(s.pipelineResultsByModel, targetId, prunedPipeline),
    failedCandidatesByModel: mSet(s.failedCandidatesByModel, targetId, prunedFailures),
    ...(isCurrent ? { lastPipelineResult: prunedPipeline, failedCandidates: prunedFailures, activeFailureIndex: nextActiveFailureIndex } : {}),
  };
}

function modelPresentInMaps(s: PerModelMapsSlice, id: string): boolean {
  return (
    s.overlayTreesByModel.has(id) || s.regionsByModel.has(id) || s.slotsByModel.has(id) ||
    s.slotConfigsByModel.has(id) || s.pipelineResultsByModel.has(id) ||
    s.failedCandidatesByModel.has(id) || s.activeRegionIdByModel.has(id) ||
    s.activeSlotIdByModel.has(id) || s.consolidationByModel.has(id)
  );
}

/** Projects per-model maps onto active fields while guarding against resurrecting a deleted model. */
export function buildModelSwitchState(s: PerModelMapsSlice, nextId: string | null) {
  let {
    regionsByModel, slotsByModel, slotConfigsByModel, pipelineResultsByModel,
    failedCandidatesByModel, activeRegionIdByModel, activeSlotIdByModel, consolidationByModel,
  } = s;
  if (s.currentModelId !== null && modelPresentInMaps(s, s.currentModelId)) {
    regionsByModel = mSet(regionsByModel, s.currentModelId, clonePaintRegions(s.regions));
    slotsByModel = mSet(slotsByModel, s.currentModelId, cloneColorSlots(s.slots));
    slotConfigsByModel = mSet(slotConfigsByModel, s.currentModelId, cloneSlotConfigs(s.slotConfigs));
    pipelineResultsByModel = mSet(pipelineResultsByModel, s.currentModelId, s.lastPipelineResult);
    failedCandidatesByModel = mSet(failedCandidatesByModel, s.currentModelId, [...s.failedCandidates]);
    activeRegionIdByModel = mSet(activeRegionIdByModel, s.currentModelId, s.activeRegionId);
    activeSlotIdByModel = mSet(activeSlotIdByModel, s.currentModelId, s.activeSlotId);
    consolidationByModel = mSet(consolidationByModel, s.currentModelId, {
      ontoLockedRois: s.consolidateOntoLockedRois,
      global: s.globalLeafBranchConsolidation,
    });
  }
  const proj = createResetProjectionFields();
  let lastPipelineResult: PipelineExecutionResult | null = null;
  let failedCandidates: FailedPlacementCandidate[] = [];
  if (nextId !== null) {
    proj.regions = regionsByModel.has(nextId) ? clonePaintRegions(regionsByModel.get(nextId)!) : [];
    if (!regionsByModel.has(nextId)) regionsByModel = mSet(regionsByModel, nextId, []);
    proj.slots = slotsByModel.has(nextId) ? cloneColorSlots(slotsByModel.get(nextId)!) : cloneColorSlots(DEFAULT_COLOR_SLOTS);
    if (!slotsByModel.has(nextId)) slotsByModel = mSet(slotsByModel, nextId, cloneColorSlots(proj.slots));
    proj.slotConfigs = slotConfigsByModel.has(nextId) ? cloneSlotConfigs(slotConfigsByModel.get(nextId)!) : createDefaultSlotConfigs();
    if (!slotConfigsByModel.has(nextId)) slotConfigsByModel = mSet(slotConfigsByModel, nextId, cloneSlotConfigs(proj.slotConfigs));
    lastPipelineResult = pipelineResultsByModel.get(nextId) ?? null;
    failedCandidates = [...(failedCandidatesByModel.get(nextId) ?? [])];
    const savedReg = activeRegionIdByModel.get(nextId) ?? null;
    proj.activeRegionId = savedReg && proj.regions.some((r) => r.id === savedReg) ? savedReg : (proj.regions[0]?.id ?? null);
    proj.selectedRegionIds = proj.activeRegionId ? [proj.activeRegionId] : [];
    proj.selectionAnchorRegionId = proj.activeRegionId;
    activeRegionIdByModel = mSet(activeRegionIdByModel, nextId, proj.activeRegionId);
    const savedSlot = activeSlotIdByModel.get(nextId);
    proj.activeSlotId = savedSlot !== undefined && isColorSlotIndex(savedSlot) ? savedSlot : 7;
    activeSlotIdByModel = mSet(activeSlotIdByModel, nextId, proj.activeSlotId);
    const savedCons = consolidationByModel.get(nextId);
    proj.consolidateOntoLockedRois = Boolean(savedCons?.ontoLockedRois);
    proj.globalLeafBranchConsolidation = Boolean(savedCons?.global);
  }
  return {
    currentModelId: nextId, regionsByModel, slotsByModel, slotConfigsByModel,
    pipelineResultsByModel, failedCandidatesByModel, activeRegionIdByModel, activeSlotIdByModel, consolidationByModel,
    ...proj, lastPipelineResult, failedCandidates, overlayVersion: s.overlayVersion + 1,
  };
}

/** Builds a serializable snapshot of a model's painter state, or `null` if unpainted/default. */
export function buildSnapshotModelData(s: PerModelMapsSlice, modelId: string): SupportPainterModelSnapshot | null {
  const isCurrent = s.currentModelId === modelId;
  const tree = s.overlayTreesByModel.get(modelId);
  const regions = isCurrent ? s.regions : s.regionsByModel.get(modelId);
  const slots = isCurrent ? s.slots : s.slotsByModel.get(modelId);
  const slotConfigs = isCurrent ? s.slotConfigs : s.slotConfigsByModel.get(modelId);
  const activeRegionId = isCurrent ? s.activeRegionId : (s.activeRegionIdByModel.get(modelId) ?? null);
  const cons = isCurrent
    ? { ontoLockedRois: s.consolidateOntoLockedRois, global: s.globalLeafBranchConsolidation }
    : (s.consolidationByModel.get(modelId) ?? { ontoLockedRois: false, global: false });
  if (
    !(tree && tree.getFaceCount() > 0) && !(regions && regions.length > 0) &&
    !(slots && !painterSlotsMatchDefault(slots)) && !(slotConfigs && !painterSlotConfigsMatchDefault(slotConfigs)) &&
    !cons.ontoLockedRois && !cons.global
  ) return null;
  return {
    treeJson: tree ? tree.serialize() : '',
    regions: regions ? serializePaintRegions(regions) : [],
    slots: slots ? cloneColorSlots(slots) : cloneColorSlots(DEFAULT_COLOR_SLOTS),
    slotConfigs: slotConfigs ? cloneSlotConfigs(slotConfigs) : createDefaultSlotConfigs(),
    activeRegionId,
    ...(cons.ontoLockedRois ? { consolidateOntoLockedRois: true } : {}),
    ...(cons.global ? { globalLeafBranchConsolidation: true } : {}),
  };
}

/** Builds the store patch to restore a model's painter snapshot onto per-model maps and active projection. */
export function buildRestoreModelDataPatch(
  s: PerModelMapsSlice,
  modelId: string,
  snapshot: SupportPainterModelSnapshot,
) {
  const migrated = migrateLegacy10SlotSnapshot(snapshot);
  const regions = deserializePaintRegions(migrated.regions, modelId);
  const slots = migrated.slots.length > 0 ? cloneColorSlots(migrated.slots) : cloneColorSlots(DEFAULT_COLOR_SLOTS);
  const slotConfigs = cloneSlotConfigs(migrated.slotConfigs);
  const activeRegionId = migrated.activeRegionId && regions.some((r) => r.id === migrated.activeRegionId)
    ? migrated.activeRegionId : (regions[0]?.id ?? null);
  const cons: ModelConsolidationSettings = {
    ontoLockedRois: Boolean(migrated.consolidateOntoLockedRois),
    global: Boolean(migrated.globalLeafBranchConsolidation),
  };
  const validIds = new Set(regions.map((r) => r.id));
  const prevPipeline = s.currentModelId === modelId ? s.lastPipelineResult : (s.pipelineResultsByModel.get(modelId) ?? null);
  let prunedPipeline = prunePipelineResultByRegionIds(prevPipeline, (rid) => rid !== undefined && validIds.has(rid));
  if (prunedPipeline && prunedPipeline.acceptedCandidates.length === 0 && prunedPipeline.suppressedCandidates.length === 0) {
    prunedPipeline = null;
  }
  const prevFailures = s.currentModelId === modelId ? s.failedCandidates : (s.failedCandidatesByModel.get(modelId) ?? []);
  const prunedFailures = pruneFailedCandidatesByRegionIds(prevFailures, (rid) => rid !== undefined && validIds.has(rid));
  return {
    regionsByModel: mSet(s.regionsByModel, modelId, clonePaintRegions(regions)),
    slotsByModel: mSet(s.slotsByModel, modelId, cloneColorSlots(slots)),
    slotConfigsByModel: mSet(s.slotConfigsByModel, modelId, cloneSlotConfigs(slotConfigs)),
    pipelineResultsByModel: mSet(s.pipelineResultsByModel, modelId, prunedPipeline),
    failedCandidatesByModel: mSet(s.failedCandidatesByModel, modelId, prunedFailures),
    activeRegionIdByModel: mSet(s.activeRegionIdByModel, modelId, activeRegionId),
    consolidationByModel: mSet(s.consolidationByModel, modelId, cons),
    ...(s.currentModelId === modelId
      ? {
          regions, slots, slotConfigs, activeRegionId,
          lastPipelineResult: prunedPipeline,
          failedCandidates: prunedFailures,
          activeFailureIndex: prunedFailures.length > 0 ? 0 : null,
          selectedRegionIds: activeRegionId ? [activeRegionId] : [],
          selectionAnchorRegionId: activeRegionId,
          consolidateOntoLockedRois: cons.ontoLockedRois,
          globalLeafBranchConsolidation: cons.global,
        }
      : {}),
    overlayVersion: s.overlayVersion + 1,
  };
}

/** Builds the store patch to restore slot metadata and configs from a VOXL `dragonfruit.roi` extension. */
export function buildRestoreFromVoxlPatch(
  s: PerModelMapsSlice,
  modelId: string,
  payload: SupportPainterVoxlExtensionPayload,
) {
  const existingRegions = s.currentModelId === modelId ? s.regions : (s.regionsByModel.get(modelId) ?? []);
  const { payload: migrated, remappedRegions } = migrateLegacy10SlotVoxlPayload(payload, existingRegions);
  const slots = migrated.slots.length > 0 ? cloneColorSlots(migrated.slots) : cloneColorSlots(DEFAULT_COLOR_SLOTS);
  const slotConfigs = migrated.slotConfigs ? cloneSlotConfigs(migrated.slotConfigs) : createDefaultSlotConfigs();
  const activeSlotId: ColorSlotIndex = isColorSlotIndex(migrated.activeSlotId) ? migrated.activeSlotId : 7;
  const hasConsFields = migrated.consolidateOntoLockedRois !== undefined || migrated.globalLeafBranchConsolidation !== undefined;
  const existingCons = s.currentModelId === modelId
    ? { ontoLockedRois: s.consolidateOntoLockedRois, global: s.globalLeafBranchConsolidation }
    : (s.consolidationByModel.get(modelId) ?? { ontoLockedRois: false, global: false });
  const cons: ModelConsolidationSettings = hasConsFields
    ? { ontoLockedRois: Boolean(migrated.consolidateOntoLockedRois), global: Boolean(migrated.globalLeafBranchConsolidation) }
    : existingCons;
  return {
    ...(remappedRegions ? { regionsByModel: mSet(s.regionsByModel, modelId, clonePaintRegions(remappedRegions)) } : {}),
    slotsByModel: mSet(s.slotsByModel, modelId, cloneColorSlots(slots)),
    slotConfigsByModel: mSet(s.slotConfigsByModel, modelId, cloneSlotConfigs(slotConfigs)),
    activeSlotIdByModel: mSet(s.activeSlotIdByModel, modelId, activeSlotId),
    ...(hasConsFields ? { consolidationByModel: mSet(s.consolidationByModel, modelId, cons) } : {}),
    ...(s.currentModelId === modelId
      ? {
          slots, slotConfigs, activeSlotId,
          ...(remappedRegions ? { regions: remappedRegions } : {}),
          ...(hasConsFields ? { consolidateOntoLockedRois: cons.ontoLockedRois, globalLeafBranchConsolidation: cons.global } : {}),
        }
      : {}),
    overlayVersion: s.overlayVersion + 1,
  };
}

/** Builds initial empty store state fields for the Support Painter Zustand store. */
export function createInitialPainterStoreFields() {
  return {
    overlayTreesByModel: new Map<string, OverlayTreeManager>(),
    regionsByModel: new Map<string, PaintRegion[]>(),
    slotsByModel: new Map<string, ColorSlot[]>(),
    slotConfigsByModel: new Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>(),
    pipelineResultsByModel: new Map<string, PipelineExecutionResult | null>(),
    failedCandidatesByModel: new Map<string, FailedPlacementCandidate[]>(),
    activeRegionIdByModel: new Map<string, string | null>(),
    activeSlotIdByModel: new Map<string, ColorSlotIndex>(),
    consolidationByModel: new Map<string, ModelConsolidationSettings>(),
    isActive: false,
    currentModelId: null as string | null,
    activePresetBrushId: 'medium-foundation' as PresetBrushId | null,
    activeBrushName: 'Medium Foundation' as string | null,
    brush: { ...DEFAULT_BRUSH_SETTINGS },
    eyedropper: createInitialEyedropperState(),
    showCandidatePreview: true,
    instantMode: false,
    autoBraceGeneratedSupports: true,
    savedPresets: [] as SavedPainterPipelinePreset[],
    overlayVersion: 0,
    ...createResetProjectionFields(),
  };
}

/** Builds the store patch to completely delete a model's entries across all per-model maps. */
export function buildClearModelDataPatch(s: PerModelMapsSlice, modelId: string) {
  return {
    overlayTreesByModel: mDel(s.overlayTreesByModel, modelId),
    regionsByModel: mDel(s.regionsByModel, modelId),
    slotsByModel: mDel(s.slotsByModel, modelId),
    slotConfigsByModel: mDel(s.slotConfigsByModel, modelId),
    pipelineResultsByModel: mDel(s.pipelineResultsByModel, modelId),
    failedCandidatesByModel: mDel(s.failedCandidatesByModel, modelId),
    activeRegionIdByModel: mDel(s.activeRegionIdByModel, modelId),
    activeSlotIdByModel: mDel(s.activeSlotIdByModel, modelId),
    consolidationByModel: mDel(s.consolidationByModel, modelId),
    ...(s.currentModelId === modelId ? { currentModelId: null, ...createResetProjectionFields() } : {}),
    overlayVersion: s.overlayVersion + 1,
  };
}

/** Builds the store patch to update a single slot's modifier operations and optional slots list. */
export function buildCommitSlotConfigOpsPatch(
  s: PerModelMapsSlice,
  slotId: ColorSlotIndex,
  operations: ModifierStageConfig[],
  slotsOverride?: ColorSlot[],
  configPatch?: Partial<Pick<SlotPipelineConfig, 'supportPresetId' | 'autoBrace' | 'blockerBufferMm'>>,
) {
  const slotConfigs = { ...s.slotConfigs, [slotId]: { ...s.slotConfigs[slotId], ...configPatch, operations } };
  const slots = slotsOverride ?? s.slots;
  return {
    slots,
    slotConfigs,
    slotConfigsByModel: s.currentModelId ? mSet(s.slotConfigsByModel, s.currentModelId, cloneSlotConfigs(slotConfigs)) : s.slotConfigsByModel,
    slotsByModel: slotsOverride && s.currentModelId ? mSet(s.slotsByModel, s.currentModelId, cloneColorSlots(slots)) : s.slotsByModel,
    overlayVersion: s.overlayVersion + 1,
  };
}

/** Builds the store patch to atomically commit modal draft slotConfigs and optional slots. */
export function buildApplyDraftSlotConfigsPatch(
  s: PerModelMapsSlice,
  nextSlotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>,
  nextSlots?: ColorSlot[],
) {
  const slotConfigs = cloneSlotConfigs(nextSlotConfigs);
  const slots = nextSlots ? cloneColorSlots(nextSlots) : s.slots;
  return {
    slots,
    slotConfigs,
    slotConfigsByModel: s.currentModelId ? mSet(s.slotConfigsByModel, s.currentModelId, cloneSlotConfigs(slotConfigs)) : s.slotConfigsByModel,
    slotsByModel: nextSlots && s.currentModelId ? mSet(s.slotsByModel, s.currentModelId, cloneColorSlots(slots)) : s.slotsByModel,
    overlayVersion: s.overlayVersion + 1,
  };
}
