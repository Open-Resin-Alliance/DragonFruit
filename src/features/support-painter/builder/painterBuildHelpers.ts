import type * as THREE from 'three';
import { getSettings } from '@/supports/Settings/state';
import { computeAndApplySupportDiameterProfile } from '@/supports/SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { roiCascadeSeeds } from '@/supports/PlacementLogic/SupportModelLinker';
import { collectCascade, groupByCollection } from '@/supports/supportCascade';
import { buildAutoBracedSnapshot } from '@/supports/autoBracing/autoBrace';
import type { SupportState } from '@/supports/types';
import type {
  ColorSlot,
  ColorSlotIndex,
  FailedPlacementCandidate,
  PaintRegion,
  PipelineExecutionResult,
  SlotPipelineConfig,
} from '../core/types';
import { mergePartialPipelineResult } from '../engine';
import { pruneFailedCandidatesByRegionIds, prunePipelineResultByRegionIds } from '../state/modelSnapshotSync';
import { collectExternalHostTrunksForRoiPurge } from '../state/roiSupportSync';
import { useSupportPainterStore } from '../state/store';
import { purgeRoiSupportsInDraft } from './draftSupportOps';
import { resolveSlotAndStageSettings } from './presetMapping';
import { consolidateSupportsInDraft } from './supportConsolidation';

/**
 * Purges ROI supports from `draft` and restores stepwise diameter profiles on
 * any surviving external host trunks whose grafted child branches were removed.
 */
export function purgeRoiSupportsAndRepairHostsInDraft(draft: SupportState, roiIds: readonly string[]): number {
  const uniqueIds = Array.from(new Set(roiIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (uniqueIds.length === 0) return 0;

  const externalHosts = collectExternalHostTrunksForRoiPurge(draft, new Set(uniqueIds));
  const purgedCount = purgeRoiSupportsInDraft(draft, uniqueIds);
  if (purgedCount > 0 && externalHosts.size > 0) {
    for (const hostId of externalHosts) {
      if (!draft.trunks[hostId]) continue;
      const applied = computeAndApplySupportDiameterProfile(draft, hostId);
      if (!applied) continue;
      draft.trunks[applied.trunk.id] = applied.trunk;
      for (const u of applied.knotUpdates) draft.knots[u.after.id] = u.after;
    }
  }
  return purgedCount;
}

/**
 * Expands a partial rebuild's target ROI list to include any unlocked, visible,
 * non-blocker painted ROIs whose grafted leaves/branches would be cascade-deleted
 * when rebuilding the initial target ROIs.
 */
export function expandTargetRoisForCascadedDependents(
  draft: SupportState,
  targetEnforcerIds: readonly string[],
  regions: readonly PaintRegion[],
  slots: readonly Pick<ColorSlot, 'id' | 'visible'>[],
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>,
): string[] {
  const expanded = new Set(targetEnforcerIds);
  if (expanded.size === 0) return [];

  const eligibleRois = new Set<string>();
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    if (r.locked || r.kind === 'islands' || r.slotId === 0 || slotConfigs[r.slotId]?.isBlocker) continue;
    if (!r.visible || slots.find((s) => s.id === r.slotId)?.visible === false) continue;
    eligibleRois.add(r.id);
  }

  let added = true;
  while (added) {
    added = false;
    const seeds = roiCascadeSeeds({ collections: draft, roiIds: Array.from(expanded) });
    if (seeds.length === 0) break;
    const byCollection = groupByCollection(collectCascade(draft, seeds));
    for (const leafId of byCollection.get('leaves') ?? []) {
      const depRoi = draft.leaves[leafId]?.roiId;
      if (depRoi && eligibleRois.has(depRoi) && !expanded.has(depRoi)) {
        expanded.add(depRoi);
        added = true;
      }
    }
    for (const branchId of byCollection.get('branches') ?? []) {
      const depRoi = draft.branches[branchId]?.roiId;
      if (depRoi && eligibleRois.has(depRoi) && !expanded.has(depRoi)) {
        expanded.add(depRoi);
        added = true;
      }
    }
  }
  return Array.from(expanded);
}

/** Scoped intra-ROI auto-bracing helper that stamps `roiId` on every newly created brace. */
export function autoBraceRoiSupportsInDraft(
  draft: SupportState,
  modelId: string,
  braceableSupportIds: ReadonlySet<string>,
  entityRoiById: ReadonlyMap<string, string>,
  fallbackRoiId?: string,
): { draft: SupportState; bracesAdded: number } {
  if (braceableSupportIds.size === 0) return { draft, bracesAdded: 0 };

  const prevBraceIds = new Set(Object.keys(draft.braces));
  const braced = buildAutoBracedSnapshot(
    draft,
    { ...getSettings().autoBracing, removeExistingBracing: false },
    {
      modelId,
      supportIds: braceableSupportIds,
      allowLateralStabilisers: false,
      maxEdgesPerSupport: 2,
    },
  );
  const nextDraft = braced.snapshot;

  const segmentRoiById = new Map<string, string>();
  for (const trunk of Object.values(nextDraft.trunks)) {
    const rId = trunk.roiId ?? entityRoiById.get(trunk.id);
    if (rId) for (const seg of trunk.segments) segmentRoiById.set(seg.id, rId);
  }
  for (const branch of Object.values(nextDraft.branches)) {
    const rId = branch.roiId ?? entityRoiById.get(branch.id);
    if (rId) for (const seg of branch.segments) segmentRoiById.set(seg.id, rId);
  }

  let bracesAdded = 0;
  for (const [braceId, brace] of Object.entries(nextDraft.braces)) {
    if (prevBraceIds.has(braceId)) continue;
    bracesAdded++;
    if (!brace.roiId) {
      const startShaft = nextDraft.knots[brace.startKnotId]?.parentShaftId;
      const endShaft = nextDraft.knots[brace.endKnotId]?.parentShaftId;
      const resolvedRoi = (startShaft ? segmentRoiById.get(startShaft) : undefined)
        ?? (endShaft ? segmentRoiById.get(endShaft) : undefined)
        ?? fallbackRoiId;
      if (resolvedRoi) nextDraft.braces[braceId] = { ...brace, roiId: resolvedRoi };
    }
  }
  return { draft: nextDraft, bracesAdded };
}

/** Runs painted-ROI Leaf+Branch consolidation on `draft` and updates `braceableSupportIds` / `entityRoiById`. */
export function runPainterConsolidationStep(args: {
  draft: SupportState;
  modelId: string;
  mesh: THREE.Mesh;
  targetEnforcerIds: readonly string[];
  placedTrunkIds: ReadonlySet<string>;
  regionById: ReadonlyMap<string, PaintRegion>;
  regionOverrideConfigById: ReadonlyMap<string, SlotPipelineConfig>;
  effectiveSlotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  slotAllowsBraceFor: (cfg?: SlotPipelineConfig) => boolean;
  braceableSupportIds: Set<string>;
  entityRoiById: Map<string, string>;
}): void {
  const {
    draft, modelId, mesh, targetEnforcerIds, placedTrunkIds, regionById,
    regionOverrideConfigById, effectiveSlotConfigs, slotAllowsBraceFor,
    braceableSupportIds, entityRoiById,
  } = args;
  if (placedTrunkIds.size === 0) return;

  const storeState = useSupportPainterStore.getState();
  const consOntoLocked = storeState.currentModelId === modelId
    ? storeState.consolidateOntoLockedRois
    : Boolean(storeState.consolidationByModel.get(modelId)?.ontoLockedRois);
  const globalConsolidate = storeState.currentModelId === modelId
    ? storeState.globalLeafBranchConsolidation
    : Boolean(storeState.consolidationByModel.get(modelId)?.global);

  const consolidatingRoiIds = new Set<string>();
  for (let i = 0; i < targetEnforcerIds.length; i++) {
    const rid = targetEnforcerIds[i];
    if (globalConsolidate || regionById.get(rid)?.consolidateLeafBranch) consolidatingRoiIds.add(rid);
  }
  if (consolidatingRoiIds.size === 0) return;

  const candidateTrunkIds = new Set<string>();
  for (const id of placedTrunkIds) {
    const rId = draft.trunks[id]?.roiId;
    if (rId && consolidatingRoiIds.has(rId)) candidateTrunkIds.add(id);
  }
  if (candidateTrunkIds.size === 0) return;

  const allowLockedHosts = consOntoLocked || globalConsolidate;
  const targetSet = new Set(targetEnforcerIds);
  const lockedHostTrunkIds = new Set<string>();
  const eligibleHostTrunkIds = new Set<string>(candidateTrunkIds);
  for (const trunk of Object.values(draft.trunks)) {
    if (trunk.modelId !== modelId || !trunk.roiId) continue;
    const reg = regionById.get(trunk.roiId);
    if (!reg || reg.kind === 'islands' || reg.slotId === 0 || effectiveSlotConfigs[reg.slotId]?.isBlocker) continue;
    if (reg.locked && allowLockedHosts) {
      lockedHostTrunkIds.add(trunk.id);
      eligibleHostTrunkIds.add(trunk.id);
    } else if (!reg.locked && globalConsolidate && !targetSet.has(reg.id)) {
      eligibleHostTrunkIds.add(trunk.id);
    }
  }

  const cons = consolidateSupportsInDraft({
    draft,
    modelId,
    mesh,
    candidateTrunkIds,
    eligibleHostTrunkIds,
    lockedHostTrunkIds,
    allowCrossRoiWithinCandidates: globalConsolidate,
    resolveSettingsForRoi: (roiId) => {
      const reg = roiId ? regionById.get(roiId) : undefined;
      const cfg = (roiId ? regionOverrideConfigById.get(roiId) : undefined)
        ?? (reg ? effectiveSlotConfigs[reg.slotId] : undefined);
      return resolveSlotAndStageSettings(modelId, reg?.slotId ?? 1, null, cfg).effectiveSettings;
    },
  });

  for (const removedId of cons.removedTrunkIds) {
    braceableSupportIds.delete(removedId);
    entityRoiById.delete(removedId);
  }
  for (const [branchId, roiId] of cons.createdBranchIds) {
    const reg = roiId ? regionById.get(roiId) : undefined;
    const cfg = (roiId ? regionOverrideConfigById.get(roiId) : undefined)
      ?? (reg ? effectiveSlotConfigs[reg.slotId] : undefined);
    if (slotAllowsBraceFor(cfg)) {
      braceableSupportIds.add(branchId);
      if (roiId) entityRoiById.set(branchId, roiId);
    }
  }
}

export function resolveStoredPipelineResult(
  modelId: string,
  nextResult: PipelineExecutionResult,
  regions: readonly PaintRegion[],
  regionIds?: readonly string[],
): PipelineExecutionResult {
  if (!regionIds || regionIds.length === 0) return nextResult;
  const store = useSupportPainterStore.getState();
  const prev = store.currentModelId === modelId
    ? store.lastPipelineResult
    : (store.pipelineResultsByModel.get(modelId) ?? null);
  return mergePartialPipelineResult(prev, nextResult, new Set(regionIds), new Set(regions.map((r) => r.id)));
}

export function getModelPainterData(modelId: string): {
  regions: PaintRegion[];
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
} {
  const s = useSupportPainterStore.getState();
  const isCurrent = s.currentModelId === modelId;
  return {
    regions: isCurrent ? s.regions : (s.regionsByModel.get(modelId) ?? []),
    slots: isCurrent ? s.slots : (s.slotsByModel.get(modelId) ?? s.slots),
    slotConfigs: isCurrent ? s.slotConfigs : (s.slotConfigsByModel.get(modelId) ?? s.slotConfigs),
  };
}

/** Prunes staged preview/failure markers for freshly built ROIs and commits any new placement failures. */
export function commitPostBuildStagingState(
  modelId: string,
  builtEnforcerIds: ReadonlySet<string>,
  newFailures: readonly FailedPlacementCandidate[],
): void {
  const s = useSupportPainterStore.getState();
  const isCurrent = s.currentModelId === modelId;
  const regions = isCurrent ? s.regions : (s.regionsByModel.get(modelId) ?? []);
  const validRegionIds = new Set(regions.map((r) => r.id));
  const keepUnbuilt = (rid: string | undefined): boolean =>
    rid !== undefined && validRegionIds.has(rid) && !builtEnforcerIds.has(rid);

  const existingPipeline = isCurrent ? s.lastPipelineResult : (s.pipelineResultsByModel.get(modelId) ?? null);
  let prunedPipeline = prunePipelineResultByRegionIds(existingPipeline, keepUnbuilt);
  if (prunedPipeline && prunedPipeline.acceptedCandidates.length === 0 && prunedPipeline.suppressedCandidates.length === 0) {
    prunedPipeline = null;
  }

  const existingFailures = isCurrent ? s.failedCandidates : (s.failedCandidatesByModel.get(modelId) ?? []);
  const mergedFailures = [...pruneFailedCandidatesByRegionIds(existingFailures, keepUnbuilt), ...newFailures];

  s.setPipelineResult(prunedPipeline, modelId);
  s.setFailedCandidates(mergedFailures, modelId);
  if (prunedPipeline === null && isCurrent) {
    s.setShowCandidatePreview(false);
  }
}
