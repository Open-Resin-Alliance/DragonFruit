import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { pushHistory } from '@/history/historyStore';
import { cloneSupportState, getSnapshot, removeSupportEntitiesForRoi } from '@/supports/state';
import type { SupportState } from '@/supports/types';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_BRUSH_SETTINGS, DEFAULT_COLOR_SLOTS, createDefaultSlotConfigs } from '../core/types';
import type {
  ColorSlot, ColorSlotIndex, FailedPlacementCandidate, ModifierStageConfig, OverlayFaceDelta, PaintRegion,
  PipelineExecutionResult, SerializedPaintRegion, SlotPipelineConfig,
} from '../core/types';
import type { PresetBrushId } from './presetBrushes';
import type { SavedPainterPipelinePreset } from './presetLibrary';
import {
  cloneColorSlots, clonePaintRegions, cloneSlotConfigs, createInitialEyedropperState,
  createResetProjectionFields, deserializePaintRegions, isColorSlotIndex,
  painterSlotConfigsMatchDefault, painterSlotsMatchDefault, serializePaintRegions,
} from './serialization';
import type { SupportPainterModelSnapshot, SupportPainterVoxlExtensionPayload } from './serialization';
import { migrateLegacy10SlotSnapshot, migrateLegacy10SlotVoxlPayload } from './slotMigration';

export const SUPPORT_PAINTER_STROKE_ACTION = 'SUPPORT_PAINTER_STROKE' as const;
export const SUPPORT_PAINTER_STROKE_MSG = msg`Support Paint Stroke`;
export const SUPPORT_PAINTER_REMOVE_REGION_MSG = msg`Remove Painted Region`;
export const SUPPORT_PAINTER_REMOVE_REGIONS_MSG = msg`Remove Painted Regions`;
export const SUPPORT_PAINTER_CLEAR_ALL_MSG = msg`Clear Painted Regions`;
export const SUPPORT_PAINTER_CLEAR_SLOT_MSG = msg`Clear Slot Paint`;

export interface SupportReplaceSnapshot {
  before: SupportState;
  after: SupportState;
}

export interface SupportPainterHistoryPayload {
  modelId: string;
  beforeTree?: string;
  afterTree?: string;
  faceDeltas?: OverlayFaceDelta[];
  beforeRegions: SerializedPaintRegion[];
  afterRegions: SerializedPaintRegion[];
  beforeActiveRegionId: string | null;
  afterActiveRegionId: string | null;
  supportReplace?: SupportReplaceSnapshot;
}

/**
 * Removes every support entity tagged with any ROI in `roiIds` and captures a
 * compound before/after support snapshot ONLY when at least one entity was removed.
 */
export function purgeRoiSupportsWithSnapshot(
  roiIds: readonly string[],
): { supportReplace?: SupportReplaceSnapshot; removedCount: number } {
  const uniqueIds = Array.from(new Set(roiIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (uniqueIds.length === 0) return { removedCount: 0 };

  const before = cloneSupportState(getSnapshot());
  let removedCount = 0;
  for (const roiId of uniqueIds) removedCount += removeSupportEntitiesForRoi(roiId);
  if (removedCount === 0) return { removedCount: 0 };

  return { supportReplace: { before, after: cloneSupportState(getSnapshot()) }, removedCount };
}

export function pushPainterHistoryEntry(payload: SupportPainterHistoryPayload, description: MessageDescriptor): void {
  pushHistory({ type: SUPPORT_PAINTER_STROKE_ACTION, description, payload, payloadOwned: true });
}

export interface CompoundDeleteResult {
  nextRegions: PaintRegion[];
  nextActiveRegionId: string | null;
  historyPayload: SupportPainterHistoryPayload;
}

/**
 * Pure coordinator for deleting one or more ROIs and their linked supports in a
 * single atomic compound undo step.
 */
export function computeRemoveRegionsWithSupports(
  modelId: string,
  regionIds: readonly string[],
  currentRegions: readonly PaintRegion[],
  currentActiveRegionId: string | null,
  tree: OverlayTreeManager | undefined,
): CompoundDeleteResult | null {
  const unlockedIds = new Set(currentRegions.filter((r) => !r.locked).map((r) => r.id));
  const validIds = Array.from(new Set(regionIds.filter((id) => unlockedIds.has(id))));
  if (validIds.length === 0) return null;
  const validSet = new Set(validIds);
  const beforeTree = tree ? tree.serialize() : '';
  const beforeRegions = serializePaintRegions(currentRegions);

  if (tree) {
    for (let i = 0; i < validIds.length; i++) tree.clearRegion(validIds[i]);
    tree.notify();
  }
  const nextRegions = clonePaintRegions(currentRegions.filter((r) => !validSet.has(r.id)));
  const nextActiveRegionId = currentActiveRegionId && !validSet.has(currentActiveRegionId)
    ? currentActiveRegionId
    : (nextRegions[0]?.id ?? null);
  const { supportReplace } = purgeRoiSupportsWithSnapshot(validIds);

  return {
    nextRegions,
    nextActiveRegionId,
    historyPayload: {
      modelId,
      beforeTree,
      afterTree: tree ? tree.serialize() : '',
      beforeRegions,
      afterRegions: serializePaintRegions(nextRegions),
      beforeActiveRegionId: currentActiveRegionId,
      afterActiveRegionId: nextActiveRegionId,
      ...(supportReplace ? { supportReplace } : {}),
    },
  };
}

export function computeRemoveRegionWithSupports(
  modelId: string,
  regionId: string,
  currentRegions: readonly PaintRegion[],
  currentActiveRegionId: string | null,
  tree: OverlayTreeManager | undefined,
): CompoundDeleteResult | null {
  return computeRemoveRegionsWithSupports(modelId, [regionId], currentRegions, currentActiveRegionId, tree);
}

export interface PerModelMapsSlice {
  overlayTreesByModel: Map<string, OverlayTreeManager>;
  regionsByModel: Map<string, PaintRegion[]>;
  slotsByModel: Map<string, ColorSlot[]>;
  slotConfigsByModel: Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>;
  pipelineResultsByModel: Map<string, PipelineExecutionResult | null>;
  failedCandidatesByModel: Map<string, FailedPlacementCandidate[]>;
  activeRegionIdByModel: Map<string, string | null>;
  activeSlotIdByModel: Map<string, ColorSlotIndex>;
  currentModelId: string | null;
  regions: PaintRegion[];
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  lastPipelineResult: PipelineExecutionResult | null;
  failedCandidates: FailedPlacementCandidate[];
  activeRegionId: string | null;
  activeSlotId: ColorSlotIndex;
  overlayVersion: number;
}

const mSet = <K, V>(m: Map<K, V>, k: K, v: V) => { const n = new Map(m); n.set(k, v); return n; };
const mDel = <K, V>(m: Map<K, V>, k: K) => { const n = new Map(m); n.delete(k); return n; };

function modelPresentInMaps(s: PerModelMapsSlice, id: string): boolean {
  return (
    s.overlayTreesByModel.has(id) || s.regionsByModel.has(id) || s.slotsByModel.has(id) ||
    s.slotConfigsByModel.has(id) || s.pipelineResultsByModel.has(id) ||
    s.failedCandidatesByModel.has(id) || s.activeRegionIdByModel.has(id) || s.activeSlotIdByModel.has(id)
  );
}

/** Projects per-model maps onto active fields while guarding against resurrecting a deleted model. */
export function buildModelSwitchState(s: PerModelMapsSlice, nextId: string | null) {
  let { regionsByModel, slotsByModel, slotConfigsByModel, pipelineResultsByModel, failedCandidatesByModel, activeRegionIdByModel, activeSlotIdByModel } = s;
  if (s.currentModelId !== null && modelPresentInMaps(s, s.currentModelId)) {
    regionsByModel = mSet(regionsByModel, s.currentModelId, clonePaintRegions(s.regions));
    slotsByModel = mSet(slotsByModel, s.currentModelId, cloneColorSlots(s.slots));
    slotConfigsByModel = mSet(slotConfigsByModel, s.currentModelId, cloneSlotConfigs(s.slotConfigs));
    pipelineResultsByModel = mSet(pipelineResultsByModel, s.currentModelId, s.lastPipelineResult);
    failedCandidatesByModel = mSet(failedCandidatesByModel, s.currentModelId, [...s.failedCandidates]);
    activeRegionIdByModel = mSet(activeRegionIdByModel, s.currentModelId, s.activeRegionId);
    activeSlotIdByModel = mSet(activeSlotIdByModel, s.currentModelId, s.activeSlotId);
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
  }
  return {
    currentModelId: nextId, regionsByModel, slotsByModel, slotConfigsByModel,
    pipelineResultsByModel, failedCandidatesByModel, activeRegionIdByModel, activeSlotIdByModel,
    ...proj, lastPipelineResult, failedCandidates, overlayVersion: s.overlayVersion + 1,
  };
}

/**
 * Pure coordinator for clearing all unlocked painted regions in a single slot
 * and their linked supports in one compound undo step. Returns `null` if the
 * slot is locked or contains no unlocked regions.
 */
export function computeClearSlotPaintWithSupports(
  modelId: string,
  slotId: ColorSlotIndex,
  currentRegions: readonly PaintRegion[],
  currentActiveRegionId: string | null,
  slots: readonly ColorSlot[],
  tree: OverlayTreeManager | undefined,
): CompoundDeleteResult | null {
  const slot = slots.find((s) => s.id === slotId);
  if (slot?.locked) return null;
  const targetRegions = currentRegions.filter((r) => r.slotId === slotId && !r.locked && r.kind !== 'islands');
  if (targetRegions.length === 0) return null;

  const beforeTree = tree ? tree.serialize() : '';
  const beforeRegions = serializePaintRegions(currentRegions);
  const removedIds = targetRegions.map((r) => r.id);
  const removedSet = new Set(removedIds);

  if (tree) {
    for (let i = 0; i < removedIds.length; i++) tree.clearRegion(removedIds[i]);
    tree.notify();
  }
  const nextRegions = clonePaintRegions(currentRegions.filter((r) => !removedSet.has(r.id)));
  const nextActiveRegionId = currentActiveRegionId && !removedSet.has(currentActiveRegionId)
    ? currentActiveRegionId
    : (nextRegions[0]?.id ?? null);
  const { supportReplace } = purgeRoiSupportsWithSnapshot(removedIds);

  return {
    nextRegions,
    nextActiveRegionId,
    historyPayload: {
      modelId,
      beforeTree,
      afterTree: tree ? tree.serialize() : '',
      beforeRegions,
      afterRegions: serializePaintRegions(nextRegions),
      beforeActiveRegionId: currentActiveRegionId,
      afterActiveRegionId: nextActiveRegionId,
      ...(supportReplace ? { supportReplace } : {}),
    },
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
  return {
    regionsByModel: mSet(s.regionsByModel, modelId, clonePaintRegions(regions)),
    slotsByModel: mSet(s.slotsByModel, modelId, cloneColorSlots(slots)),
    slotConfigsByModel: mSet(s.slotConfigsByModel, modelId, cloneSlotConfigs(slotConfigs)),
    activeRegionIdByModel: mSet(s.activeRegionIdByModel, modelId, activeRegionId),
    ...(s.currentModelId === modelId ? { regions, slots, slotConfigs, activeRegionId, selectedRegionIds: activeRegionId ? [activeRegionId] : [], selectionAnchorRegionId: activeRegionId } : {}),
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
  return {
    ...(remappedRegions ? { regionsByModel: mSet(s.regionsByModel, modelId, clonePaintRegions(remappedRegions)) } : {}),
    slotsByModel: mSet(s.slotsByModel, modelId, cloneColorSlots(slots)),
    slotConfigsByModel: mSet(s.slotConfigsByModel, modelId, cloneSlotConfigs(slotConfigs)),
    activeSlotIdByModel: mSet(s.activeSlotIdByModel, modelId, activeSlotId),
    ...(s.currentModelId === modelId
      ? { slots, slotConfigs, activeSlotId, ...(remappedRegions ? { regions: remappedRegions } : {}) }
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

/**
 * Pure coordinator for clearing all painted regions and linked supports for a model,
 * returning the compound undo payload.
 */
export function computeClearAllPaintWithSupports(
  modelId: string,
  currentRegions: readonly PaintRegion[],
  currentActiveRegionId: string | null,
  tree: OverlayTreeManager | undefined,
): CompoundDeleteResult | null {
  const lockedRegions = currentRegions.filter((r) => r.locked);
  const unlockedRegions = currentRegions.filter((r) => !r.locked);
  if (unlockedRegions.length === 0 && (lockedRegions.length > 0 || !tree || tree.getFaceCount() === 0)) return null;
  const beforeTree = tree ? tree.serialize() : '';
  const beforeRegions = serializePaintRegions(currentRegions);
  const removedIds = unlockedRegions.map((r) => r.id);

  if (tree) {
    if (lockedRegions.length > 0) {
      for (let i = 0; i < removedIds.length; i++) tree.clearRegion(removedIds[i]);
    } else {
      tree.clearAll();
    }
    tree.notify();
  }
  const nextRegions = clonePaintRegions(lockedRegions);
  const lockedSet = new Set(lockedRegions.map((r) => r.id));
  const nextActiveRegionId = currentActiveRegionId && lockedSet.has(currentActiveRegionId)
    ? currentActiveRegionId
    : (nextRegions[0]?.id ?? null);
  const { supportReplace } = purgeRoiSupportsWithSnapshot(removedIds);

  return {
    nextRegions,
    nextActiveRegionId,
    historyPayload: {
      modelId,
      beforeTree,
      afterTree: tree ? tree.serialize() : '',
      beforeRegions,
      afterRegions: serializePaintRegions(nextRegions),
      beforeActiveRegionId: currentActiveRegionId,
      afterActiveRegionId: nextActiveRegionId,
      ...(supportReplace ? { supportReplace } : {}),
    },
  };
}
