import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { pushHistory } from '@/history/historyStore';
import { cloneSupportState, getSnapshot, removeSupportEntitiesForRoi, setSnapshot } from '@/supports/state';
import { computeAndApplySupportDiameterProfile } from '@/supports/SupportTypes/Trunk/TrunkReplacement';
import type { SupportState } from '@/supports/types';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type {
  ColorSlot, ColorSlotIndex, OverlayFaceDelta, PaintRegion, SerializedPaintRegion,
} from '../core/types';
import { clonePaintRegions, serializePaintRegions } from './serialization';

export * from './modelSnapshotSync';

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

/** Finds surviving external host trunks whose branches belong to `roiIds`. */
export function collectExternalHostTrunksForRoiPurge(
  state: SupportState,
  roiIds: ReadonlySet<string>,
): Set<string> {
  const segToExternalTrunk = new Map<string, string>();
  for (const trunk of Object.values(state.trunks)) {
    if (trunk.roiId && roiIds.has(trunk.roiId)) continue;
    for (let i = 0; i < trunk.segments.length; i++) segToExternalTrunk.set(trunk.segments[i].id, trunk.id);
  }
  const hostTrunkIds = new Set<string>();
  for (const branch of Object.values(state.branches)) {
    if (!branch.roiId || !roiIds.has(branch.roiId)) continue;
    const knot = state.knots[branch.parentKnotId];
    const hostId = knot ? segToExternalTrunk.get(knot.parentShaftId) : undefined;
    if (hostId) hostTrunkIds.add(hostId);
  }
  return hostTrunkIds;
}

/**
 * Removes every support entity tagged with any ROI in `roiIds`, repairs any
 * external host trunk diameter profiles, and captures a compound snapshot.
 */
export function purgeRoiSupportsWithSnapshot(
  roiIds: readonly string[],
): { supportReplace?: SupportReplaceSnapshot; removedCount: number } {
  const uniqueIds = Array.from(new Set(roiIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (uniqueIds.length === 0) return { removedCount: 0 };

  const before = cloneSupportState(getSnapshot());
  const externalHostTrunks = collectExternalHostTrunksForRoiPurge(before, new Set(uniqueIds));
  let removedCount = 0;
  for (const roiId of uniqueIds) removedCount += removeSupportEntitiesForRoi(roiId);
  if (removedCount === 0) return { removedCount: 0 };

  if (externalHostTrunks.size > 0) {
    const repaired = cloneSupportState(getSnapshot());
    let changed = false;
    for (const hostId of externalHostTrunks) {
      if (!repaired.trunks[hostId]) continue;
      const applied = computeAndApplySupportDiameterProfile(repaired, hostId);
      if (!applied) continue;
      repaired.trunks[applied.trunk.id] = applied.trunk;
      for (const u of applied.knotUpdates) repaired.knots[u.after.id] = u.after;
      changed = true;
    }
    if (changed) setSnapshot(repaired);
  }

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

function buildCompoundDeleteResult(
  modelId: string,
  beforeTree: string,
  beforeRegions: SerializedPaintRegion[],
  currentActiveRegionId: string | null,
  nextRegions: PaintRegion[],
  removedIds: readonly string[],
  tree: OverlayTreeManager | undefined,
): CompoundDeleteResult {
  const nextSet = new Set(nextRegions.map((r) => r.id));
  const nextActiveRegionId = currentActiveRegionId && nextSet.has(currentActiveRegionId)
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

/** Pure coordinator for deleting one or more ROIs and their linked supports in one undo step. */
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
  return buildCompoundDeleteResult(modelId, beforeTree, beforeRegions, currentActiveRegionId, nextRegions, validIds, tree);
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

/** Pure coordinator for clearing all unlocked painted regions in a single slot in one undo step. */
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
  return buildCompoundDeleteResult(modelId, beforeTree, beforeRegions, currentActiveRegionId, nextRegions, removedIds, tree);
}

/** Pure coordinator for clearing all painted regions and linked supports for a model. */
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
  return buildCompoundDeleteResult(modelId, beforeTree, beforeRegions, currentActiveRegionId, nextRegions, removedIds, tree);
}
