import { msg } from '@lingui/core/macro';
import type * as THREE from 'three';
import {
  buildCavityBridge,
  classifyLocalNarrowEscapeFeature,
  resolveGrazedSteepAnglePlacement,
  shouldFallbackFromGridRejection,
} from '@/supports/PlacementLogic/cavityBridgePlacement';
import { isSupportBlockedContact } from '@/supports/autoSupport/supportBlockers';
import { roiCascadeSeeds } from '@/supports/PlacementLogic/SupportModelLinker';
import { SUPPORT_EDIT_REPLACE } from '@/supports/history/actionTypes';
import { pushSupportHistory } from '@/supports/history/supportHistory';
import { cloneSupportState, getSnapshot, setSnapshot } from '@/supports/state';
import { buildContactOverride, selectTypeForPlacement } from '@/supports/supportTypeRegistry';
import type { SupportState, Vec3 } from '@/supports/types';
import { resolvePainterSourceMesh } from '../core/geometryUtils';
import type {
  ColorSlot,
  ColorSlotIndex,
  FailedPlacementCandidate,
  PaintRegion,
  PipelineExecutionResult,
  SlotPipelineConfig,
  SupportCandidate,
} from '../core/types';
import { executePipeline, extractWorldRoiGeometry } from '../engine';
import { resolveEffectiveRegionSlotConfig } from '../state/roiStackOptions';
import { useSupportPainterStore } from '../state/store';
import { clearModelDirtySinceBuild } from '../viewport/viewportHoverState';
import {
  refineCandidateContact,
  tryGetMeshSDFCache,
  tryPerturbFailedCandidate,
} from './candidateContactRefiner';
import {
  applyBridgeToDraft,
  applyPlacedDecisionToDraft,
  applyTrunkBuildToDraft,
  collectExistingTrunksFromSnapshot,
  tryCavityBridgeFallback,
  tryPrimaryBuildAtContact,
} from './draftSupportOps';
import {
  autoBraceRoiSupportsInDraft,
  expandTargetRoisForCascadedDependents,
  getModelPainterData,
  purgeRoiSupportsAndRepairHostsInDraft,
  resolveStoredPipelineResult,
  runPainterConsolidationStep,
} from './painterBuildHelpers';

export const PAINTER_BUILD_HISTORY_MSG = msg`Generate Painter Supports`;

export interface PainterPreviewOptions {
  regionIds?: string[];
  seed?: number;
  slotConfigsOverride?: Record<ColorSlotIndex, SlotPipelineConfig>;
  slotsOverride?: readonly ColorSlot[];
}

export interface PainterBuildOptions extends PainterPreviewOptions {
  replaceExistingRoiSupports?: boolean;
  autoBrace?: boolean;
  skipHistory?: boolean;
}

export interface PainterBuildOutcome {
  pipelineResult: PipelineExecutionResult;
  placedCount: number;
  failedCandidates: FailedPlacementCandidate[];
  purgedCount: number;
  bracesAdded: number;
}

export function isEffectiveRegionVisible(
  region: Pick<PaintRegion, 'visible' | 'slotId'>,
  slots: readonly Pick<ColorSlot, 'id' | 'visible'>[],
): boolean {
  return region.visible && (slots.find((s) => s.id === region.slotId)?.visible !== false);
}

function selectRegionsForRun(
  regions: readonly PaintRegion[],
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>,
  slots: readonly Pick<ColorSlot, 'id' | 'visible'>[],
  snapshotForTrunks: SupportState,
  isBuildRun: boolean,
  regionIds?: readonly string[],
): { runRegions: PaintRegion[]; targetEnforcerIds: string[] } {
  const filterSet = regionIds && regionIds.length > 0 ? new Set(regionIds) : null;
  const runRegions: PaintRegion[] = [];
  const targetEnforcerIds: string[] = [];

  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    if (r.kind === 'islands') continue;
    const cfg = slotConfigs[r.slotId];
    if (cfg?.isBlocker || r.slotId === 0) {
      runRegions.push(r);
      continue;
    }
    if (!isEffectiveRegionVisible(r, slots)) continue;
    if (filterSet && !filterSet.has(r.id)) continue;
    if (r.locked && isBuildRun) {
      if (filterSet !== null || roiCascadeSeeds({ collections: snapshotForTrunks, roiIds: [r.id] }).length > 0) continue;
    }
    runRegions.push(r);
    targetEnforcerIds.push(r.id);
  }
  return { runRegions, targetEnforcerIds };
}

function runPainterPipelineForModel(
  modelId: string,
  mesh: THREE.Mesh,
  snapshotForTrunks: SupportState,
  isBuildRun: boolean,
  options?: PainterPreviewOptions,
): { pipelineResult: PipelineExecutionResult; targetEnforcerIds: string[] } {
  const { regions, slots, slotConfigs } = getModelPainterData(modelId);
  const effectiveSlots = options?.slotsOverride ?? slots;
  const effectiveSlotConfigs = options?.slotConfigsOverride ?? slotConfigs;
  const { runRegions, targetEnforcerIds } = selectRegionsForRun(
    regions,
    effectiveSlotConfigs,
    effectiveSlots,
    snapshotForTrunks,
    isBuildRun,
    options?.regionIds,
  );
  const treeManager = useSupportPainterStore.getState().peekOverlayTreeManager(modelId);

  if (targetEnforcerIds.length === 0) {
    return {
      pipelineResult: {
        acceptedCandidates: [],
        suppressedCandidates: [],
        blockedCandidates: [],
        stageMetrics: [],
        totalDurationMs: 0,
      },
      targetEnforcerIds,
    };
  }

  const slotByRegion = new Map<string, ColorSlotIndex>();
  for (let i = 0; i < runRegions.length; i++) slotByRegion.set(runRegions[i].id, runRegions[i].slotId);

  const extracted = extractWorldRoiGeometry({
    mesh,
    regions: runRegions,
    overlayTreeManager: treeManager,
    getSlotForRegion: (regionId) => (regionId ? slotByRegion.get(regionId) : undefined),
  });

  try {
    const pipelineResult = executePipeline({
      worldGeometry: extracted.worldGeometry,
      slotConfigs: effectiveSlotConfigs,
      regionFaceIndices: extracted.regionFaceIndices,
      regions: runRegions,
      fullMeshTopology: extracted.fullMeshTopology,
      existingTrunks: collectExistingTrunksFromSnapshot(snapshotForTrunks, modelId),
      seed: options?.seed,
    });
    return { pipelineResult, targetEnforcerIds };
  } finally {
    extracted.worldGeometry.dispose();
  }
}

export function placeSingleCandidateOnDraft(
  candidate: SupportCandidate,
  draft: SupportState,
  modelId: string,
  mesh: THREE.Mesh,
  sdf: ReturnType<typeof tryGetMeshSDFCache>,
  placedTips: Vec3[],
  slotConfig?: SlotPipelineConfig,
): { ok: true; placedEntityIds: string[] } | { ok: false; failure: FailedPlacementCandidate } {
  const sourceMesh = resolvePainterSourceMesh(mesh);
  const { tipPos, tipNormal, overrides, effectiveSettings } = refineCandidateContact(candidate, modelId, sourceMesh, sdf, slotConfig);
  const roiId = candidate.regionId;

  if (isSupportBlockedContact(modelId, sourceMesh, tipPos.x, tipPos.y, tipPos.z)) {
    return {
      ok: false,
      failure: { candidate, reason: 'Contact blocked by Support Blocker region', code: 'BLOCKED_BY_SLOT_0' },
    };
  }

  const primary = tryPrimaryBuildAtContact({
    draft, tipPos, tipNormal, modelId, mesh: sourceMesh, effectiveSettings, overrides, roiId,
  });
  if (primary.placed) {
    placedTips.push(primary.tipPos);
    return { ok: true, placedEntityIds: primary.placedEntityIds };
  }

  const isGridMode = Boolean(effectiveSettings.grid?.enabled && effectiveSettings.grid.spacingMm > 0);
  const claimedType = selectTypeForPlacement('tipHeight', tipPos.z);
  const isOverriddenBand = Boolean(claimedType && buildContactOverride(claimedType));

  if (
    primary.trunkRes.error === 'ANGLE_TOO_STEEP' ||
    (primary.trunkRes.error === 'COLLISION_WITH_MODEL' && tipNormal.z > -0.35)
  ) {
    const grazed = resolveGrazedSteepAnglePlacement({
      hit: null,
      tipPos,
      tipNormal,
      modelId,
      mesh: sourceMesh,
      settings: effectiveSettings,
      contactOverrideSettings: effectiveSettings,
      overrides,
      snapshot: draft,
      isGridMode,
      isOverriddenBand,
      isPreview: false,
      resolveBridge: (epPos, epNormal, escapeOpts) =>
        buildCavityBridge(
          epPos,
          epNormal,
          modelId,
          sourceMesh,
          { tipContactDiameterMm: effectiveSettings.tip.contactDiameterMm, shaftDiameterMm: effectiveSettings.shaft.diameterMm },
          { ...escapeOpts, isPreview: false, settings: effectiveSettings },
        ),
    });
    if (grazed.kind === 'trunk') {
      const placedEntityIds = applyTrunkBuildToDraft(draft, grazed.trunkBuild, roiId);
      placedTips.push(grazed.trunkBuild.trunk.contactCone?.pos ?? tipPos);
      return { ok: true, placedEntityIds };
    }
    if (grazed.kind === 'grid_decision' && grazed.decision.kind === 'place' && !grazed.decision.supportData?.error) {
      const placedEntityIds = applyPlacedDecisionToDraft(draft, grazed.decision, roiId);
      placedTips.push(tipPos);
      return { ok: true, placedEntityIds };
    }
    if (grazed.kind === 'bridge') {
      const id = applyBridgeToDraft(draft, grazed.bridge, roiId);
      placedTips.push(tipPos);
      return { ok: true, placedEntityIds: [id] };
    }
  }

  const perturbations = tryPerturbFailedCandidate(candidate, sourceMesh, sdf, effectiveSettings, placedTips, modelId);
  for (let i = 0; i < perturbations.length; i++) {
    const p = perturbations[i];
    const retry = tryPrimaryBuildAtContact({
      draft, tipPos: p.tipPos, tipNormal: p.tipNormal, modelId, mesh: sourceMesh, effectiveSettings, overrides, roiId,
    });
    if (retry.placed) {
      placedTips.push(retry.tipPos);
      return { ok: true, placedEntityIds: retry.placedEntityIds };
    }
  }

  const canTryBridge = primary.trunkRes.error !== 'OUT_OF_BOUNDS' || (
    primary.gridDecision?.kind === 'reject' &&
    shouldFallbackFromGridRejection({
      decision: primary.gridDecision,
      result: primary.trunkRes,
      mesh: sourceMesh,
      narrowFeature: classifyLocalNarrowEscapeFeature(sourceMesh, tipPos, tipNormal, effectiveSettings, false),
    })
  );
  if (canTryBridge) {
    const bridge = tryCavityBridgeFallback({ tipPos, tipNormal, modelId, mesh: sourceMesh, effectiveSettings });
    if (bridge) {
      const id = applyBridgeToDraft(draft, bridge, roiId);
      placedTips.push(tipPos);
      return { ok: true, placedEntityIds: [id] };
    }
  }

  return { ok: false, failure: { candidate, reason: primary.reason, code: primary.code } };
}

/**
 * Dry-run preview: extracts painted world ROI geometry, executes the candidate
 * pipeline, stores results for preview visualization, and mutates ZERO support entities.
 */
export function previewSupportsFromPainter(
  modelId: string,
  mesh: THREE.Mesh,
  options?: PainterPreviewOptions,
): PipelineExecutionResult {
  const sourceMesh = resolvePainterSourceMesh(mesh);
  const { regions } = getModelPainterData(modelId);
  const { pipelineResult } = runPainterPipelineForModel(modelId, sourceMesh, getSnapshot(), false, options);
  const store = useSupportPainterStore.getState();
  store.setPipelineResult(resolveStoredPipelineResult(modelId, pipelineResult, regions, options?.regionIds), modelId);
  store.setShowCandidatePreview(true);
  return pipelineResult;
}

/**
 * Headless manual support builder for Support Painter ROIs.
 * Replaces prior ROI-linked supports (optional), builds physical supports directly
 * on a working draft via C1 manual builders, optionally auto-braces, and commits
 * everything in ONE atomic undo/redo step.
 */
export function buildSupportsFromPainter(
  modelId: string,
  mesh: THREE.Mesh,
  options?: PainterBuildOptions,
): PainterBuildOutcome {
  const sourceMesh = resolvePainterSourceMesh(mesh);
  const before = cloneSupportState(getSnapshot());
  let draft = cloneSupportState(before);

  const { regions, slots, slotConfigs } = getModelPainterData(modelId);
  const effectiveSlots = options?.slotsOverride ?? slots;
  const effectiveSlotConfigs = options?.slotConfigsOverride ?? slotConfigs;
  const initialSelection = selectRegionsForRun(
    regions,
    effectiveSlotConfigs,
    effectiveSlots,
    before,
    true,
    options?.regionIds,
  );
  const targetEnforcerIds = options?.regionIds && options.regionIds.length > 0
    ? expandTargetRoisForCascadedDependents(draft, initialSelection.targetEnforcerIds, regions, effectiveSlots, effectiveSlotConfigs)
    : initialSelection.targetEnforcerIds;
  const effectiveOptions = options?.regionIds && targetEnforcerIds.length !== initialSelection.targetEnforcerIds.length
    ? { ...options, regionIds: targetEnforcerIds }
    : options;

  let purgedCount = 0;
  if (effectiveOptions?.replaceExistingRoiSupports !== false && targetEnforcerIds.length > 0) {
    purgedCount = purgeRoiSupportsAndRepairHostsInDraft(draft, targetEnforcerIds);
  }

  const { pipelineResult } = runPainterPipelineForModel(modelId, sourceMesh, draft, true, effectiveOptions);
  const sdf = tryGetMeshSDFCache(sourceMesh);
  const placedTips: Vec3[] = [];
  const failedCandidates: FailedPlacementCandidate[] = [];
  const braceableSupportIds = new Set<string>();
  const placedTrunkIds = new Set<string>();
  const entityRoiById = new Map<string, string>();
  let placedCount = 0;

  const regionById = new Map<string, PaintRegion>();
  const regionOverrideConfigById = new Map<string, SlotPipelineConfig>();
  for (let i = 0; i < regions.length; i++) {
    regionById.set(regions[i].id, regions[i]);
    if (regions[i].stackOverride) {
      regionOverrideConfigById.set(regions[i].id, resolveEffectiveRegionSlotConfig(regions[i], effectiveSlotConfigs));
    }
  }
  const slotAllowsBraceFor = (slotCfg?: SlotPipelineConfig) =>
    effectiveOptions?.autoBrace === true || (effectiveOptions?.autoBrace !== false && slotCfg?.autoBrace === true);

  for (let i = 0; i < pipelineResult.acceptedCandidates.length; i++) {
    const candidate = pipelineResult.acceptedCandidates[i];
    const slotCfg = (candidate.regionId ? regionOverrideConfigById.get(candidate.regionId) : undefined)
      ?? effectiveSlotConfigs[candidate.slotId];
    const outcome = placeSingleCandidateOnDraft(candidate, draft, modelId, sourceMesh, sdf, placedTips, slotCfg);
    if (outcome.ok) {
      placedCount++;
      for (let k = 0; k < outcome.placedEntityIds.length; k++) {
        const id = outcome.placedEntityIds[k];
        if (draft.trunks[id]) placedTrunkIds.add(id);
        if (slotAllowsBraceFor(slotCfg)) {
          braceableSupportIds.add(id);
          if (candidate.regionId) entityRoiById.set(id, candidate.regionId);
        }
      }
    } else {
      failedCandidates.push(outcome.failure);
    }
  }

  runPainterConsolidationStep({
    draft,
    modelId,
    mesh: sourceMesh,
    targetEnforcerIds,
    placedTrunkIds,
    regionById,
    regionOverrideConfigById,
    effectiveSlotConfigs,
    slotAllowsBraceFor,
    braceableSupportIds,
    entityRoiById,
  });

  const braced = autoBraceRoiSupportsInDraft(
    draft,
    modelId,
    braceableSupportIds,
    entityRoiById,
    targetEnforcerIds.length === 1 ? targetEnforcerIds[0] : undefined,
  );
  draft = braced.draft;
  const bracesAdded = braced.bracesAdded;

  if (placedCount > 0 || purgedCount > 0) {
    const afterCommit = cloneSupportState(draft);
    setSnapshot(draft);
    if (!effectiveOptions?.skipHistory) {
      pushSupportHistory(
        {
          type: SUPPORT_EDIT_REPLACE,
          description: PAINTER_BUILD_HISTORY_MSG,
          payload: { before, after: afterCommit },
        },
        { payloadOwned: true },
      );
    }
  }

  const store = useSupportPainterStore.getState();
  store.setPipelineResult(resolveStoredPipelineResult(modelId, pipelineResult, regions, effectiveOptions?.regionIds), modelId);
  store.setFailedCandidates(failedCandidates, modelId);
  store.setShowCandidatePreview(false);
  if (!effectiveOptions?.skipHistory) clearModelDirtySinceBuild(modelId);

  return { pipelineResult, placedCount, failedCandidates, purgedCount, bracesAdded };
}
