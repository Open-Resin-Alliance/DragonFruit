import { msg } from '@lingui/core/macro';
import type * as THREE from 'three';
import { getSettings } from '@/supports/Settings/state';
import {
  buildCavityBridge,
  classifyLocalNarrowEscapeFeature,
  resolveGrazedSteepAnglePlacement,
  shouldFallbackFromGridRejection,
} from '@/supports/PlacementLogic/cavityBridgePlacement';
import { isSupportBlockedContact } from '@/supports/autoSupport/supportBlockers';
import { buildAutoBracedSnapshot } from '@/supports/autoBracing/autoBrace';
import { roiCascadeSeeds } from '@/supports/PlacementLogic/SupportModelLinker';
import { SUPPORT_EDIT_REPLACE } from '@/supports/history/actionTypes';
import { pushSupportHistory } from '@/supports/history/supportHistory';
import { cloneSupportState, getSnapshot, setSnapshot } from '@/supports/state';
import { buildContactOverride, selectTypeForPlacement } from '@/supports/supportTypeRegistry';
import type { SupportState, Vec3 } from '@/supports/types';
import type {
  ColorSlot,
  ColorSlotIndex,
  FailedPlacementCandidate,
  PaintRegion,
  PipelineExecutionResult,
  SlotPipelineConfig,
  SupportCandidate,
} from '../core/types';
import { executePipeline, extractWorldRoiGeometry, mergePartialPipelineResult } from '../engine';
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
  purgeRoiSupportsInDraft,
  tryCavityBridgeFallback,
  tryPrimaryBuildAtContact,
} from './draftSupportOps';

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

function getModelPainterData(modelId: string): {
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
  const { tipPos, tipNormal, overrides, effectiveSettings } = refineCandidateContact(candidate, modelId, mesh, sdf, slotConfig);
  const roiId = candidate.regionId;

  if (isSupportBlockedContact(modelId, mesh, tipPos.x, tipPos.y, tipPos.z)) {
    return {
      ok: false,
      failure: { candidate, reason: 'Contact blocked by Support Blocker region', code: 'BLOCKED_BY_SLOT_0' },
    };
  }

  const primary = tryPrimaryBuildAtContact({
    draft, tipPos, tipNormal, modelId, mesh, effectiveSettings, overrides, roiId,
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
      mesh,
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
          mesh,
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

  const perturbations = tryPerturbFailedCandidate(candidate, mesh, sdf, effectiveSettings, placedTips, modelId);
  for (let i = 0; i < perturbations.length; i++) {
    const p = perturbations[i];
    const retry = tryPrimaryBuildAtContact({
      draft, tipPos: p.tipPos, tipNormal: p.tipNormal, modelId, mesh, effectiveSettings, overrides, roiId,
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
      mesh,
      narrowFeature: classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, effectiveSettings, false),
    })
  );
  if (canTryBridge) {
    const bridge = tryCavityBridgeFallback({ tipPos, tipNormal, modelId, mesh, effectiveSettings });
    if (bridge) {
      const id = applyBridgeToDraft(draft, bridge, roiId);
      placedTips.push(tipPos);
      return { ok: true, placedEntityIds: [id] };
    }
  }

  return { ok: false, failure: { candidate, reason: primary.reason, code: primary.code } };
}

function resolveStoredPipelineResult(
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

/**
 * Dry-run preview: extracts painted world ROI geometry, executes the candidate
 * pipeline, stores results for preview visualization, and mutates ZERO support entities.
 */
export function previewSupportsFromPainter(
  modelId: string,
  mesh: THREE.Mesh,
  options?: PainterPreviewOptions,
): PipelineExecutionResult {
  const { regions } = getModelPainterData(modelId);
  const { pipelineResult } = runPainterPipelineForModel(modelId, mesh, getSnapshot(), false, options);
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
  const before = cloneSupportState(getSnapshot());
  let draft = cloneSupportState(before);

  const { regions, slots, slotConfigs } = getModelPainterData(modelId);
  const effectiveSlotConfigs = options?.slotConfigsOverride ?? slotConfigs;
  const { targetEnforcerIds } = selectRegionsForRun(
    regions,
    effectiveSlotConfigs,
    options?.slotsOverride ?? slots,
    before,
    true,
    options?.regionIds,
  );

  let purgedCount = 0;
  if (options?.replaceExistingRoiSupports !== false && targetEnforcerIds.length > 0) {
    purgedCount = purgeRoiSupportsInDraft(draft, targetEnforcerIds);
  }

  const { pipelineResult } = runPainterPipelineForModel(modelId, mesh, draft, true, options);
  const sdf = tryGetMeshSDFCache(mesh);
  const placedTips: Vec3[] = [];
  const failedCandidates: FailedPlacementCandidate[] = [];
  const braceableSupportIds = new Set<string>();
  const entityRoiById = new Map<string, string>();
  let placedCount = 0;

  const regionOverrideConfigById = new Map<string, SlotPipelineConfig>();
  for (let i = 0; i < regions.length; i++) {
    if (regions[i].stackOverride) {
      regionOverrideConfigById.set(regions[i].id, resolveEffectiveRegionSlotConfig(regions[i], effectiveSlotConfigs));
    }
  }

  for (let i = 0; i < pipelineResult.acceptedCandidates.length; i++) {
    const candidate = pipelineResult.acceptedCandidates[i];
    const slotCfg = (candidate.regionId ? regionOverrideConfigById.get(candidate.regionId) : undefined)
      ?? effectiveSlotConfigs[candidate.slotId];
    const outcome = placeSingleCandidateOnDraft(candidate, draft, modelId, mesh, sdf, placedTips, slotCfg);
    if (outcome.ok) {
      placedCount++;
      const slotAllowsBrace = options?.autoBrace === true || (options?.autoBrace !== false && slotCfg?.autoBrace === true);
      if (slotAllowsBrace) {
        for (let k = 0; k < outcome.placedEntityIds.length; k++) {
          const id = outcome.placedEntityIds[k];
          braceableSupportIds.add(id);
          if (candidate.regionId) entityRoiById.set(id, candidate.regionId);
        }
      }
    } else {
      failedCandidates.push(outcome.failure);
    }
  }

  let bracesAdded = 0;
  if (braceableSupportIds.size > 0) {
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
    draft = braced.snapshot;
    const segmentRoiById = new Map<string, string>();
    for (const trunk of Object.values(draft.trunks)) {
      const rId = trunk.roiId ?? entityRoiById.get(trunk.id);
      if (rId) for (const seg of trunk.segments) segmentRoiById.set(seg.id, rId);
    }
    for (const branch of Object.values(draft.branches)) {
      const rId = branch.roiId ?? entityRoiById.get(branch.id);
      if (rId) for (const seg of branch.segments) segmentRoiById.set(seg.id, rId);
    }
    const singleTargetRoi = targetEnforcerIds.length === 1 ? targetEnforcerIds[0] : undefined;
    for (const [braceId, brace] of Object.entries(draft.braces)) {
      if (prevBraceIds.has(braceId)) continue;
      bracesAdded++;
      if (!brace.roiId) {
        const startShaft = draft.knots[brace.startKnotId]?.parentShaftId;
        const endShaft = draft.knots[brace.endKnotId]?.parentShaftId;
        const resolvedRoi = (startShaft ? segmentRoiById.get(startShaft) : undefined)
          ?? (endShaft ? segmentRoiById.get(endShaft) : undefined)
          ?? singleTargetRoi;
        if (resolvedRoi) draft.braces[braceId] = { ...brace, roiId: resolvedRoi };
      }
    }
  }

  if (placedCount > 0 || purgedCount > 0) {
    const afterCommit = cloneSupportState(draft);
    setSnapshot(draft);
    if (!options?.skipHistory) {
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
  store.setPipelineResult(resolveStoredPipelineResult(modelId, pipelineResult, regions, options?.regionIds), modelId);
  store.setFailedCandidates(failedCandidates, modelId);
  store.setShowCandidatePreview(false);
  if (!options?.skipHistory) clearModelDirtySinceBuild(modelId);

  return { pipelineResult, placedCount, failedCandidates, purgedCount, bracesAdded };
}
