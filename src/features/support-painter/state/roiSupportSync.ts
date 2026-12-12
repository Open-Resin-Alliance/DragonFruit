import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { pushHistory } from '@/history/historyStore';
import { cloneSupportState, getSnapshot, removeSupportEntitiesForRoi } from '@/supports/state';
import type { SupportState } from '@/supports/types';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_COLOR_SLOTS, createDefaultSlotConfigs } from '../core/types';
import type {
  ColorSlot, ColorSlotIndex, FailedPlacementCandidate, PaintRegion,
  PipelineExecutionResult, SerializedPaintRegion, SlotPipelineConfig,
} from '../core/types';
import {
  cloneColorSlots, clonePaintRegions, cloneSlotConfigs, createResetProjectionFields,
  isColorSlotIndex, serializePaintRegions,
} from './serialization';

export const SUPPORT_PAINTER_STROKE_ACTION = 'SUPPORT_PAINTER_STROKE' as const;
export const SUPPORT_PAINTER_STROKE_MSG = msg`Support Paint Stroke`;
export const SUPPORT_PAINTER_REMOVE_REGION_MSG = msg`Remove Painted Region`;
export const SUPPORT_PAINTER_CLEAR_ALL_MSG = msg`Clear Painted Regions`;

export interface SupportReplaceSnapshot {
  before: SupportState;
  after: SupportState;
}

export interface SupportPainterHistoryPayload {
  modelId: string;
  beforeTree: string;
  afterTree: string;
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
 * Pure coordinator for deleting a single ROI and its linked supports, returning
 * updated regions plus the compound undo payload.
 */
export function computeRemoveRegionWithSupports(
  modelId: string,
  regionId: string,
  currentRegions: readonly PaintRegion[],
  currentActiveRegionId: string | null,
  tree: OverlayTreeManager | undefined,
): CompoundDeleteResult | null {
  if (!currentRegions.some((r) => r.id === regionId)) return null;
  const beforeTree = tree ? tree.serialize() : '';
  const beforeRegions = serializePaintRegions(currentRegions);

  tree?.clearRegion(regionId);
  tree?.notify();
  const nextRegions = clonePaintRegions(currentRegions.filter((r) => r.id !== regionId));
  const nextActiveRegionId = currentActiveRegionId === regionId ? (nextRegions[0]?.id ?? null) : currentActiveRegionId;
  const { supportReplace } = purgeRoiSupportsWithSnapshot([regionId]);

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
    activeRegionIdByModel = mSet(activeRegionIdByModel, nextId, proj.activeRegionId);
    const savedSlot = activeSlotIdByModel.get(nextId);
    proj.activeSlotId = savedSlot !== undefined && isColorSlotIndex(savedSlot) ? savedSlot : 1;
    activeSlotIdByModel = mSet(activeSlotIdByModel, nextId, proj.activeSlotId);
  }
  return {
    currentModelId: nextId, regionsByModel, slotsByModel, slotConfigsByModel,
    pipelineResultsByModel, failedCandidatesByModel, activeRegionIdByModel, activeSlotIdByModel,
    ...proj, lastPipelineResult, failedCandidates, overlayVersion: s.overlayVersion + 1,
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
  if (currentRegions.length === 0 && (!tree || tree.getFaceCount() === 0)) return null;
  const beforeTree = tree ? tree.serialize() : '';
  const beforeRegions = serializePaintRegions(currentRegions);
  const roiIds = currentRegions.map((r) => r.id);

  tree?.clearAll();
  tree?.notify();
  const { supportReplace } = purgeRoiSupportsWithSnapshot(roiIds);

  return {
    nextRegions: [],
    nextActiveRegionId: null,
    historyPayload: {
      modelId,
      beforeTree,
      afterTree: tree ? tree.serialize() : '',
      beforeRegions,
      afterRegions: [],
      beforeActiveRegionId: currentActiveRegionId,
      afterActiveRegionId: null,
      ...(supportReplace ? { supportReplace } : {}),
    },
  };
}
