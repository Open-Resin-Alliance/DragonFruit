import { msg } from '@lingui/core/macro';
import * as THREE from 'three';
import { cloneSupportState, getSnapshot, setSnapshot } from '@/supports/state';
import type { SupportState, Vec3 } from '@/supports/types';
import type { ModelIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { resolvePainterSourceMesh } from '../core/geometryUtils';
import type { PaintRegion, SlotPipelineConfig, SupportCandidate } from '../core/types';
import { pushPainterHistoryEntry } from '../state/roiSupportSync';
import { createRegionUuid, serializePaintRegions } from '../state/serialization';
import { useSupportPainterStore } from '../state/store';
import { tryGetMeshSDFCache } from './candidateContactRefiner';
import { placeSingleCandidateOnDraft } from './painterSupportBuilder';
import { resolveSlotAndStageSettings } from './presetMapping';
import {
  autoBraceRoiSupportsInDraft,
  consolidateSupportsInDraft,
  purgeRoiSupportsAndRepairHostsInDraft,
} from './supportConsolidation';

export const ISLAND_SUPPRESSION_DISTANCE_MM = 0.3;
export const SUPPORT_ISLANDS_HISTORY_MSG = msg`Support Islands`;

const PURGED_TIP_REINCLUDE_RADIUS_SQ = 1.5 * 1.5;

export function isVirtualIslandsRegion(region: Pick<PaintRegion, 'kind'>): boolean {
  return region.kind === 'islands';
}

export interface SupportIslandsOptions {
  modelId: string;
  mesh: THREE.Mesh;
  snapshot: ModelIslandAnalysisSnapshot;
  includeCoincident: boolean;
  includeMinima: boolean;
  includeVoxel: boolean;
  supportPresetId: string;
  suppressionMm?: number;
  consolidateLeafBranch?: boolean;
  autoBrace?: boolean;
}

export interface SupportIslandsOutcome {
  placedCount: number;
  failedCount: number;
  suppressedCount: number;
  regionId: string | null;
  blockedByLock?: boolean;
  consolidatedCount?: number;
  bracesAdded?: number;
}

function distSq3(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

function collectSupportContactTips(
  state: SupportState,
  modelId: string,
  filterRoiId?: string,
): Vec3[] {
  const tips: Vec3[] = [];
  const matches = (entity: { modelId: string; roiId?: string }) =>
    entity.modelId === modelId && (filterRoiId === undefined || entity.roiId === filterRoiId);

  for (const trunk of Object.values(state.trunks)) {
    if (matches(trunk) && trunk.contactCone?.pos) tips.push(trunk.contactCone.pos);
  }
  for (const branch of Object.values(state.branches)) {
    if (matches(branch) && branch.contactCone?.pos) tips.push(branch.contactCone.pos);
  }
  for (const leaf of Object.values(state.leaves)) {
    if (matches(leaf) && leaf.contactCone?.pos) tips.push(leaf.contactCone.pos);
  }
  for (const stump of Object.values(state.stumps)) {
    if (matches(stump) && stump.contactCone?.pos) tips.push(stump.contactCone.pos);
  }
  for (const twig of Object.values(state.twigs)) {
    if (!matches(twig)) continue;
    if (twig.contactDiskA?.pos) tips.push(twig.contactDiskA.pos);
    if (twig.contactDiskB?.pos) tips.push(twig.contactDiskB.pos);
  }
  for (const stick of Object.values(state.sticks)) {
    if (!matches(stick)) continue;
    if (stick.contactConeA?.pos) tips.push(stick.contactConeA.pos);
    if (stick.contactConeB?.pos) tips.push(stick.contactConeB.pos);
  }
  return tips;
}

function isNearAnyTip(point: Vec3, tips: readonly Vec3[], radiusSq: number): boolean {
  for (let i = 0; i < tips.length; i++) {
    if (distSq3(point, tips[i]) <= radiusSq) return true;
  }
  return false;
}

function isNearAnyPurgedTip(island: DetectedIsland, purgedTips: readonly Vec3[]): boolean {
  if (purgedTips.length === 0) return false;
  if (isNearAnyTip(island.contact, purgedTips, PURGED_TIP_REINCLUDE_RADIUS_SQ)) return true;
  if (island.subApexes) {
    for (let i = 0; i < island.subApexes.length; i++) {
      if (isNearAnyTip(island.subApexes[i], purgedTips, PURGED_TIP_REINCLUDE_RADIUS_SQ)) return true;
    }
  }
  return false;
}

function isIslandEligible(
  island: DetectedIsland,
  unsupportedSet: ReadonlySet<DetectedIsland> | null,
  purgedTips: readonly Vec3[],
): boolean {
  if (island.grounded) return false;
  if (unsupportedSet !== null) {
    return unsupportedSet.has(island) || isNearAnyPurgedTip(island, purgedTips);
  }
  const legacySupported = (island as DetectedIsland & { isSupported?: boolean }).isSupported;
  const unsupported = !island.supported && !island.fullySupported && !legacySupported;
  return unsupported || isNearAnyPurgedTip(island, purgedTips);
}

function appendCategoryPoints(
  target: Vec3[],
  islands: readonly DetectedIsland[],
  unsupportedList: readonly DetectedIsland[] | undefined,
  purgedTips: readonly Vec3[],
  includeSubApexes: boolean,
): void {
  const unsupportedSet = unsupportedList ? new Set(unsupportedList) : null;
  const eligible = islands
    .filter((island) => isIslandEligible(island, unsupportedSet, purgedTips))
    .sort((a, b) => a.contact.z - b.contact.z);

  for (let i = 0; i < eligible.length; i++) {
    const island = eligible[i];
    target.push({ x: island.contact.x, y: island.contact.y, z: island.contact.z });
    if (includeSubApexes && island.subApexes && island.subApexes.length > 0) {
      for (let j = 0; j < island.subApexes.length; j++) {
        const sub = island.subApexes[j];
        target.push({ x: sub.x, y: sub.y, z: sub.z });
      }
    }
  }
}

function computeBoundsFromTips(
  tips: readonly Vec3[],
  fallback?: PaintRegion,
): { worldCenter?: [number, number, number]; minZ?: number; boundingRadiusMm?: number } {
  if (tips.length === 0) {
    return {
      worldCenter: fallback?.worldCenter ? [...fallback.worldCenter] : undefined,
      minZ: fallback?.minZ,
      boundingRadiusMm: fallback?.boundingRadiusMm,
    };
  }
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let minZ = Infinity;
  for (let i = 0; i < tips.length; i++) {
    const p = tips[i];
    sx += p.x;
    sy += p.y;
    sz += p.z;
    if (p.z < minZ) minZ = p.z;
  }
  const inv = 1 / tips.length;
  const cx = sx * inv;
  const cy = sy * inv;
  const cz = sz * inv;
  let maxDistSq = 0;
  for (let i = 0; i < tips.length; i++) {
    const p = tips[i];
    const dSq = (p.x - cx) ** 2 + (p.y - cy) ** 2 + (p.z - cz) ** 2;
    if (dSq > maxDistSq) maxDistSq = dSq;
  }
  return {
    worldCenter: [cx, cy, cz],
    minZ,
    boundingRadiusMm: Math.max(1.0, Math.sqrt(maxDistSq)),
  };
}

/**
 * Places supports on selected island classes using the painter's manual contact
 * pipeline, deduplicates against existing supports (`0.3 mm` default), and
 * records a single virtual `"Islands"` ROI + compound undo step.
 */
export function supportSelectedIslands(options: SupportIslandsOptions): SupportIslandsOutcome {
  const sourceMesh = resolvePainterSourceMesh(options.mesh);
  const store = useSupportPainterStore.getState();
  const isCurrent = store.currentModelId === options.modelId;
  const currentRegions = isCurrent ? store.regions : (store.regionsByModel.get(options.modelId) ?? []);
  const currentActiveRegionId = isCurrent
    ? store.activeRegionId
    : (store.activeRegionIdByModel.get(options.modelId) ?? null);

  const existing = currentRegions.find((r) => isVirtualIslandsRegion(r));
  if (existing?.locked) {
    return { placedCount: 0, failedCount: 0, suppressedCount: 0, regionId: existing.id, blockedByLock: true };
  }

  const beforeSupports = cloneSupportState(getSnapshot());
  let draft = cloneSupportState(beforeSupports);

  const purgedIslandTips = existing ? collectSupportContactTips(draft, options.modelId, existing.id) : [];
  if (existing) purgeRoiSupportsAndRepairHostsInDraft(draft, [existing.id]);

  const occupiedTips = collectSupportContactTips(draft, options.modelId);

  const candidatePoints: Vec3[] = [];
  if (options.includeCoincident) {
    appendCategoryPoints(
      candidatePoints,
      options.snapshot.coincidentIslands ?? [],
      options.snapshot.coincidentUnsupportedIslands,
      purgedIslandTips,
      true,
    );
  }
  if (options.includeMinima) {
    appendCategoryPoints(
      candidatePoints,
      options.snapshot.minimaOnlyIslands ?? options.snapshot.minimaIslands,
      options.snapshot.minimaUnsupportedIslands,
      purgedIslandTips,
      false,
    );
  }
  if (options.includeVoxel) {
    appendCategoryPoints(
      candidatePoints,
      options.snapshot.voxelOnlyIslands ?? options.snapshot.voxelIslands,
      options.snapshot.voxelUnsupportedIslands,
      purgedIslandTips,
      true,
    );
  }

  const roiId = existing?.id ?? createRegionUuid();
  const suppressionMm = options.suppressionMm ?? ISLAND_SUPPRESSION_DISTANCE_MM;
  const minDistSq = suppressionMm * suppressionMm;
  const virtualSlotConfig: SlotPipelineConfig = {
    slotId: 3,
    isBlocker: false,
    blockerBufferMm: 0.1,
    supportPresetId: options.supportPresetId,
    autoBrace: false,
    operations: [],
  };
  const sdf = tryGetMeshSDFCache(sourceMesh);
  const placedTips: Vec3[] = [];
  let placedCount = 0;
  let failedCount = 0;
  let suppressedCount = 0;

  for (let idx = 0; idx < candidatePoints.length; idx++) {
    const pt = candidatePoints[idx];
    let tooClose = false;
    for (let j = 0; j < occupiedTips.length; j++) {
      if (distSq3(pt, occupiedTips[j]) < minDistSq) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) {
      suppressedCount++;
      continue;
    }

    const candidate: SupportCandidate = {
      id: `island-${roiId}-${idx}`,
      position: new THREE.Vector3(pt.x, pt.y, pt.z),
      normal: new THREE.Vector3(0, 0, -1),
      faceId: -1,
      stage: 'minima',
      stageId: `island-${roiId}`,
      slotId: 3,
      regionId: roiId,
      spacingMm: suppressionMm,
      priority: 0,
      presetId: options.supportPresetId,
    };

    const res = placeSingleCandidateOnDraft(
      candidate,
      draft,
      options.modelId,
      sourceMesh,
      sdf,
      placedTips,
      virtualSlotConfig,
    );
    if (res.ok) {
      placedCount++;
      occupiedTips.push(placedTips[placedTips.length - 1] ?? pt);
    } else {
      failedCount++;
    }
  }

  if (placedCount === 0 && !existing) {
    return { placedCount: 0, failedCount, suppressedCount, regionId: null, consolidatedCount: 0, bracesAdded: 0 };
  }

  let consolidatedCount = 0;
  let bracesAdded = 0;
  if (placedCount > 0) {
    if (options.consolidateLeafBranch) {
      const candidateTrunkIds = new Set<string>();
      const lockedRoiIds = new Set(
        currentRegions.filter((r) => r.locked && r.id !== roiId && r.kind !== 'islands').map((r) => r.id),
      );
      const lockedHostTrunkIds = new Set<string>();
      for (const trunk of Object.values(draft.trunks)) {
        if (trunk.modelId !== options.modelId) continue;
        if (trunk.roiId === roiId) candidateTrunkIds.add(trunk.id);
        else if (trunk.roiId && lockedRoiIds.has(trunk.roiId)) lockedHostTrunkIds.add(trunk.id);
      }
      const islandSettings = resolveSlotAndStageSettings(
        options.modelId, 3, options.supportPresetId, virtualSlotConfig,
      ).effectiveSettings;
      const cons = consolidateSupportsInDraft({
        draft,
        modelId: options.modelId,
        mesh: sourceMesh,
        candidateTrunkIds,
        eligibleHostTrunkIds: new Set<string>([...candidateTrunkIds, ...lockedHostTrunkIds]),
        lockedHostTrunkIds,
        allowCrossRoiWithinCandidates: false,
        resolveSettingsForRoi: () => islandSettings,
      });
      consolidatedCount = cons.consolidatedToLeaf + cons.consolidatedToBranch;
    }

    if (options.autoBrace) {
      const islandBraceableIds = new Set<string>();
      const entityRoiMap = new Map<string, string>();
      for (const trunk of Object.values(draft.trunks)) {
        if (trunk.modelId === options.modelId && trunk.roiId === roiId) {
          islandBraceableIds.add(trunk.id);
          entityRoiMap.set(trunk.id, roiId);
        }
      }
      for (const branch of Object.values(draft.branches)) {
        if (branch.modelId === options.modelId && branch.roiId === roiId) {
          islandBraceableIds.add(branch.id);
          entityRoiMap.set(branch.id, roiId);
        }
      }
      if (islandBraceableIds.size >= 2) {
        const braced = autoBraceRoiSupportsInDraft(draft, options.modelId, islandBraceableIds, entityRoiMap, roiId);
        draft = braced.draft;
        bracesAdded = braced.bracesAdded;
      }
    }
  }

  let nextRegions: PaintRegion[];
  let nextActiveId: string | null;

  if (placedCount === 0 && existing) {
    nextRegions = currentRegions.filter((r) => r.id !== existing.id);
    nextActiveId = currentActiveRegionId === existing.id
      ? (nextRegions[0]?.id ?? null)
      : currentActiveRegionId;
  } else {
    const { worldCenter, minZ, boundingRadiusMm } = computeBoundsFromTips(placedTips, existing);
    const islandsRegion: PaintRegion = {
      id: roiId,
      modelId: options.modelId,
      name: existing?.name ?? 'Islands',
      kind: 'islands',
      slotId: 3,
      visible: existing?.visible ?? true,
      locked: false,
      faceIds: new Set<number>(),
      subTriangleCount: 0,
      surfaceAreaMm2: 0,
      worldCenter,
      minZ,
      boundingRadiusMm,
      createdAt: existing?.createdAt ?? Date.now(),
      virtualIslandMeta: {
        includeCoincident: options.includeCoincident,
        includeMinima: options.includeMinima,
        includeVoxel: options.includeVoxel,
        supportPresetId: options.supportPresetId,
        suppressionMm,
        tipCount: placedCount,
        consolidateLeafBranch: Boolean(options.consolidateLeafBranch),
        autoBrace: Boolean(options.autoBrace),
      },
    };
    nextRegions = existing
      ? currentRegions.map((r) => (r.id === existing.id ? islandsRegion : r))
      : [...currentRegions, islandsRegion];
    nextActiveId = roiId;
  }

  setSnapshot(draft);
  store.applyReconciledRegions(options.modelId, nextRegions, nextActiveId);
  pushPainterHistoryEntry(
    {
      modelId: options.modelId,
      faceDeltas: [],
      beforeRegions: serializePaintRegions(currentRegions),
      afterRegions: serializePaintRegions(nextRegions),
      beforeActiveRegionId: currentActiveRegionId,
      afterActiveRegionId: nextActiveId,
      supportReplace: {
        before: beforeSupports,
        after: cloneSupportState(draft),
      },
    },
    SUPPORT_ISLANDS_HISTORY_MSG,
  );

  return {
    placedCount,
    failedCount,
    suppressedCount,
    regionId: placedCount > 0 ? roiId : null,
    consolidatedCount,
    bracesAdded,
  };
}
