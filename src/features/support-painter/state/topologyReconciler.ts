import type * as THREE from 'three';
import { getSnapshot } from '@/supports/state';
import type { ClientAdjacencyMap } from '../brushes/meshAdjacency';
import { resolvePainterGeometry } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import {
  cloneOverlayTreeNodeWithLeafMap,
  collapseHomogeneousSubtrees,
  hasPaintedLeaf,
} from '../core/overlayTreeUtils';
import type { BrushShape, ColorSlot, ColorSlotIndex, OverlayTreeNode, PaintRegion } from '../core/types';
import { countLinkedSupportsForRoi, reconcileSupportGraphForTopology } from './reconcileSupportGraph';
import type { SupportReplaceSnapshot } from './roiSupportSync';
import { cloneRegionStackOverride, createRegionUuid, isColorSlotIndex } from './serialization';
import {
  computeComponentMetrics,
  runSubTriangleCCL,
  type CclComponent,
  type CclLeafMeta,
} from './subTriangleCcl';

export const TRANSIENT_STROKE_PREFIX = '__stroke__:';
export const DEGENERATE_ORPHAN_MAX_LEAVES = 3;
export const DEGENERATE_ORPHAN_MAX_AREA_MM2 = 0.035;
export const DEGENERATE_ORPHAN_HARD_AREA_MM2 = 0.005;

export function isDegenerateMicroComponent(
  metrics: { subTriangleCount: number; surfaceAreaMm2: number },
): boolean {
  if (metrics.surfaceAreaMm2 < DEGENERATE_ORPHAN_HARD_AREA_MM2) return true;
  return (
    metrics.subTriangleCount <= DEGENERATE_ORPHAN_MAX_LEAVES &&
    metrics.surfaceAreaMm2 < DEGENERATE_ORPHAN_MAX_AREA_MM2
  );
}

export function makeTransientStrokeId(slotId: ColorSlotIndex): string {
  return `${TRANSIENT_STROKE_PREFIX}${slotId}:${createRegionUuid()}`;
}

export function parseTransientStrokeSlotId(regionId: string | undefined): ColorSlotIndex | null {
  if (!regionId || !regionId.startsWith(TRANSIENT_STROKE_PREFIX)) return null;
  const rest = regionId.slice(TRANSIENT_STROKE_PREFIX.length);
  const colonIdx = rest.indexOf(':');
  const slotStr = colonIdx >= 0 ? rest.slice(0, colonIdx) : rest;
  if (slotStr.length < 1 || slotStr.length > 2) return null;
  const num = Number(slotStr);
  return isColorSlotIndex(num) ? num : null;
}

export interface ReconcilePaintTopologyInput {
  modelId: string;
  mesh: THREE.Mesh;
  treeManager: OverlayTreeManager;
  adjacencyMap: ClientAdjacencyMap;
  touchedFaces: ReadonlySet<number>;
  strokeRegionId: string;
  strokeSlotId: ColorSlotIndex;
  mode: 'paint' | 'erase';
  brushShape?: BrushShape;
  newSeamLock: boolean;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  lockedRegionIds: ReadonlySet<string>;
  activeRegionId?: string | null;
  activeBrushName?: string | null;
}

export interface ReconcilePaintTopologyResult {
  nextRegions: PaintRegion[];
  nextActiveRegionId: string | null;
  affectedRegionIds: string[];
  supportReplace?: SupportReplaceSnapshot;
  mergedCount: number;
  splitCount: number;
  createdCount: number;
}

function setsIntersect(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const v of small) if (large.has(v)) return true;
  return false;
}

function nextMonotonicSlotSeq(regions: readonly PaintRegion[], slotId: ColorSlotIndex): number {
  let maxSeq = 0;
  let count = 0;
  for (let i = 0; i < regions.length; i++) {
    if (regions[i].slotId !== slotId || regions[i].kind === 'islands') continue;
    count++;
    const match = /#(\d+)$/.exec(regions[i].name.trim());
    if (match) maxSeq = Math.max(maxSeq, Number(match[1]));
  }
  return Math.max(maxSeq, count) + 1;
}

/**
 * Incrementally reconciles painted sub-triangle connected components within a local
 * candidate neighborhood, resolving deterministic merges, splits, metrics, and
 * support-graph attribution in one atomic pass.
 */
export function reconcilePaintTopology(input: ReconcilePaintTopologyInput): ReconcilePaintTopologyResult {
  const {
    modelId, mesh, treeManager, adjacencyMap, touchedFaces, strokeRegionId,
    strokeSlotId, mode, newSeamLock, regions, slots, lockedRegionIds,
  } = input;
  if (touchedFaces.size === 0) {
    return {
      nextRegions: regions.map((r) => ({ ...r, faceIds: new Set(r.faceIds) })),
      nextActiveRegionId: input.activeRegionId ?? regions[0]?.id ?? null,
      affectedRegionIds: [],
      mergedCount: 0,
      splitCount: 0,
      createdCount: 0,
    };
  }

  mesh.updateWorldMatrix(true, false);
  const ownGeom = resolvePainterGeometry(mesh);
  const effectiveLockedIds = new Set<string>(lockedRegionIds ?? []);
  for (let i = 0; i < regions.length; i++) if (regions[i].locked) effectiveLockedIds.add(regions[i].id);
  const regionMap = new Map<string, PaintRegion>();
  for (let i = 0; i < regions.length; i++) regionMap.set(regions[i].id, { ...regions[i], faceIds: new Set(regions[i].faceIds) });

  // Step 1: Local candidate scope S (never scans entire mesh)
  const candidates: PaintRegion[] = [];
  const candidateIds = new Set<string>();
  if (mode === 'paint' && !newSeamLock) {
    let hasSameSlotCandidate = false;
    for (let i = 0; i < regions.length; i++) {
      if (regions[i].kind !== 'islands' && regions[i].slotId === strokeSlotId && !effectiveLockedIds.has(regions[i].id)) {
        hasSameSlotCandidate = true;
        break;
      }
    }
    if (hasSameSlotCandidate) {
      const touchedPlus1Ring = new Set<number>(touchedFaces);
      for (const f of touchedFaces) {
        const nbs = adjacencyMap.faceToFaces[f];
        if (nbs) for (let i = 0; i < nbs.length; i++) touchedPlus1Ring.add(nbs[i]);
      }
      for (let i = 0; i < regions.length; i++) {
        const r = regions[i];
        if (r.kind !== 'islands' && r.slotId === strokeSlotId && !r.stackOverride && !effectiveLockedIds.has(r.id) && setsIntersect(r.faceIds, touchedPlus1Ring)) {
          candidates.push(r);
          candidateIds.add(r.id);
        }
      }
    }
  }

  const mergeRemap = new Map<string, string>();
  const purgedRegionIds = new Set<string>();
  const affectedRegionIds = new Set<string>();
  const survivingVictims = new Map<string, { childIds: Set<string>; preStrokeFaceIds: ReadonlySet<number> }>();
  const macroRewrites: Array<{ faceId: number; node: OverlayTreeNode | null }> = [];
  const subRewritesByFace = new Map<number, Map<OverlayTreeNode, string | undefined>>();
  const queueRewrite = (
    faceId: number,
    node: OverlayTreeNode,
    nextId: string | undefined,
    isSubLeaf: boolean,
  ) => {
    if (node.regionId === nextId) return;
    if (!isSubLeaf) {
      macroRewrites.push({ faceId, node: nextId !== undefined ? { regionId: nextId } : null });
      return;
    }
    let map = subRewritesByFace.get(faceId);
    if (!map) { map = new Map(); subRewritesByFace.set(faceId, map); }
    map.set(node, nextId);
  };
  const stripComponentLeaves = (comp: CclComponent, leaves: readonly CclLeafMeta[]) => {
    for (let k = 0; k < comp.leafIndices.length; k++) {
      const lf = leaves[comp.leafIndices[k]];
      queueRewrite(lf.faceId, lf.node, undefined, Boolean(lf.uvA));
    }
  };
  const allowOrphanPrune = input.brushShape !== 'facet';

  let mergedCount = 0, splitCount = 0, createdCount = 0;
  let nextActiveRegionId: string | null = null;
  let bestStrokeLeafCount = 0;
  let slotSeq = nextMonotonicSlotSeq(regions, strokeSlotId);
  const slotName = slots.find((s) => s.id === strokeSlotId)?.name ?? `Slot ${strokeSlotId}`;
  const regionNamePrefix = input.activeBrushName?.trim() || slotName;
  const supportSnap = getSnapshot();

  // Step 2 & 3: Paint-mode sub-triangle CCL + deterministic merge survivor
  if (mode === 'paint') {
    const scopeFaces: ReadonlySet<number> = candidates.length === 0
      ? touchedFaces
      : (() => {
          const merged = new Set<number>(touchedFaces);
          for (let i = 0; i < candidates.length; i++) for (const f of candidates[i].faceIds) merged.add(f);
          return merged;
        })();
    const targetIds = new Set<string>(candidateIds);
    targetIds.add(strokeRegionId);

    const { leaves, components } = runSubTriangleCCL(scopeFaces, targetIds, treeManager, adjacencyMap, ownGeom, effectiveLockedIds);
    const supportCounts = new Map<string, number>();
    for (let i = 0; i < candidates.length; i++) supportCounts.set(candidates[i].id, countLinkedSupportsForRoi(supportSnap, candidates[i].id));

    // Each existing candidate is claimed by at most one component (by leaf count, or by face overlap if fully overwritten)
    const claimedByComp = Array.from({ length: components.length }, () => [] as PaintRegion[]);
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      let bestComp = -1, bestCount = 0;
      for (let c = 0; c < components.length; c++) {
        const cnt = components[c].regionCounts.get(cand.id) ?? 0;
        if (cnt > bestCount) { bestCount = cnt; bestComp = c; }
      }
      if (bestComp < 0) {
        for (let c = 0; c < components.length; c++) {
          let overlap = 0;
          const compFaces = components[c].faceIds;
          const [small, large] = cand.faceIds.size <= compFaces.size ? [cand.faceIds, compFaces] : [compFaces, cand.faceIds];
          for (const f of small) if (large.has(f)) overlap++;
          if (overlap > bestCount) { bestCount = overlap; bestComp = c; }
        }
      }
      if (bestComp >= 0) {
        const reg = regionMap.get(cand.id);
        if (reg) claimedByComp[bestComp].push(reg);
      } else {
        purgedRegionIds.add(cand.id);
        regionMap.delete(cand.id);
      }
    }

    const compMetrics = components.map((comp) => computeComponentMetrics(comp, leaves, mesh));
    const hasSurvivingAnchor = components.some(
      (_, c) => claimedByComp[c].length > 0 || !isDegenerateMicroComponent(compMetrics[c]),
    );

    const splitSiblingCounter = new Map<string, number>();
    for (let c = 0; c < components.length; c++) {
      const comp = components[c];
      const claimable = claimedByComp[c];
      let assignedId: string;
      const metrics = compMetrics[c];

      if (claimable.length === 0) {
        const isNearZero = metrics.surfaceAreaMm2 < 1e-6;
        if (allowOrphanPrune && (isNearZero || (hasSurvivingAnchor && isDegenerateMicroComponent(metrics)))) {
          stripComponentLeaves(comp, leaves);
          continue;
        }
        assignedId = createRegionUuid();
        let originReg: PaintRegion | undefined;
        for (const rId of comp.regionCounts.keys()) {
          if (rId !== strokeRegionId && regionMap.has(rId)) { originReg = regionMap.get(rId); break; }
        }
        const name = originReg
          ? `${originReg.name} (${(splitSiblingCounter.set(originReg.id, (splitSiblingCounter.get(originReg.id) ?? 1) + 1), splitSiblingCounter.get(originReg.id))})`
          : `${regionNamePrefix} #${slotSeq++}`;
        regionMap.set(assignedId, {
          id: assignedId, modelId, name, slotId: originReg?.slotId ?? strokeSlotId,
          ...(originReg?.stackOverride ? { stackOverride: cloneRegionStackOverride(originReg.stackOverride) } : {}),
          visible: originReg?.visible ?? true, locked: false, createdAt: Date.now(), ...metrics,
        });
        if (originReg) splitCount++; else createdCount++;
      } else {
        claimable.sort((a, b) =>
          ((supportCounts.get(b.id) ?? 0) - (supportCounts.get(a.id) ?? 0)) ||
          (a.createdAt - b.createdAt) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        const survivor = claimable[0];
        assignedId = survivor.id;
        regionMap.set(assignedId, { ...survivor, ...metrics });
        for (let k = 1; k < claimable.length; k++) {
          mergeRemap.set(claimable[k].id, assignedId);
          regionMap.delete(claimable[k].id);
          mergedCount++;
        }
      }

      for (let k = 0; k < comp.leafIndices.length; k++) {
        const lf = leaves[comp.leafIndices[k]];
        queueRewrite(lf.faceId, lf.node, assignedId, Boolean(lf.uvA));
      }
      const strokeLeaves = comp.regionCounts.get(strokeRegionId) ?? 0;
      if (claimable.length === 0 || claimable.length > 1 || strokeLeaves > 0) affectedRegionIds.add(assignedId);
      if (strokeLeaves > bestStrokeLeafCount) { bestStrokeLeafCount = strokeLeaves; nextActiveRegionId = assignedId; }
    }
  }

  // Step 4: Symmetric victim reconciliation (erase mode, cross-slot bisect, or newSeamLock overwrite)
  for (let i = 0; i < regions.length; i++) {
    const v = regions[i];
    if (v.kind === 'islands' || effectiveLockedIds.has(v.id) || candidateIds.has(v.id) || !setsIntersect(v.faceIds, touchedFaces)) continue;
    const { leaves, components } = runSubTriangleCCL(v.faceIds, new Set([v.id]), treeManager, adjacencyMap, ownGeom, effectiveLockedIds);
    if (components.length === 0) {
      purgedRegionIds.add(v.id);
      regionMap.delete(v.id);
      continue;
    }
    const victimMetrics = components.map((comp) => computeComponentMetrics(comp, leaves, mesh));
    if (
      mode === 'erase' &&
      components.length === 1 &&
      victimMetrics[0].surfaceAreaMm2 < DEGENERATE_ORPHAN_HARD_AREA_MM2 &&
      victimMetrics[0].subTriangleCount <= 2
    ) {
      stripComponentLeaves(components[0], leaves);
      purgedRegionIds.add(v.id);
      regionMap.delete(v.id);
      continue;
    }
    const childIds = new Set<string>([v.id]);
    affectedRegionIds.add(v.id);
    regionMap.set(v.id, { ...v, ...victimMetrics[0] });
    for (let k = 1; k < components.length; k++) {
      if (allowOrphanPrune && isDegenerateMicroComponent(victimMetrics[k])) {
        stripComponentLeaves(components[k], leaves);
        continue;
      }
      const childId = createRegionUuid();
      childIds.add(childId);
      affectedRegionIds.add(childId);
      regionMap.set(childId, {
        id: childId, modelId, name: `${v.name} (${k + 1})`, slotId: v.slotId,
        ...(v.stackOverride ? { stackOverride: cloneRegionStackOverride(v.stackOverride) } : {}),
        visible: v.visible, locked: false, createdAt: Date.now(), ...victimMetrics[k],
      });
      splitCount++;
      for (let li = 0; li < components[k].leafIndices.length; li++) {
        const lf = leaves[components[k].leafIndices[li]];
        queueRewrite(lf.faceId, lf.node, childId, Boolean(lf.uvA));
      }
    }
    survivingVictims.set(v.id, { childIds, preStrokeFaceIds: v.faceIds });
  }

  const blockerSlotSet = new Set<number>([0, ...slots.filter((s) => s.isBlocker).map((s) => s.id)]);
  if (mode === 'paint' && blockerSlotSet.has(strokeSlotId)) {
    const affectedBlockers = Array.from(affectedRegionIds).map((id) => regionMap.get(id)).filter((r): r is PaintRegion => Boolean(r && blockerSlotSet.has(r.slotId) && r.worldCenter && r.boundingRadiusMm !== undefined));
    for (const blk of affectedBlockers) {
      const buf = (slots.find((s) => s.id === blk.slotId)?.blockerBufferMm ?? 1.0) + 1.5;
      for (const other of regionMap.values()) {
        if (!other.visible || other.locked || other.kind === 'islands' || blockerSlotSet.has(other.slotId) || !other.worldCenter || other.boundingRadiusMm === undefined) continue;
        const d = Math.hypot(blk.worldCenter![0] - other.worldCenter[0], blk.worldCenter![1] - other.worldCenter[1], blk.worldCenter![2] - other.worldCenter[2]);
        if (d <= blk.boundingRadiusMm! + other.boundingRadiusMm + buf) affectedRegionIds.add(other.id);
      }
    }
  }

  // Step 5a: Single-pass leaf rewrite (clones before mutating so OverlayTreeManager delta capture is lossless)
  if (macroRewrites.length > 0 || subRewritesByFace.size > 0) {
    if (macroRewrites.length > 0) treeManager.applyFaceNodeBatch(macroRewrites);
    if (subRewritesByFace.size > 0) {
      const updates: Array<{ faceId: number; node: OverlayTreeNode | null }> = [];
      for (const [faceId, leafMap] of subRewritesByFace.entries()) {
        const root = treeManager.getFaceNode(faceId);
        if (!root) continue;
        const collapsed = collapseHomogeneousSubtrees(cloneOverlayTreeNodeWithLeafMap(root, leafMap));
        updates.push({ faceId, node: hasPaintedLeaf(collapsed) ? collapsed : null });
      }
      treeManager.applyFaceNodeBatch(updates);
    }
  }

  // Step 5b: Support graph attribution (merges, purges, split/erase tip re-evaluation, roots, braces)
  const supportReplace = reconcileSupportGraphForTopology({
    mesh, treeManager, adjacencyMap, mergeRemap, purgedRegionIds, survivingVictims,
  });

  const nextRegions = Array.from(regionMap.values());
  if (!nextActiveRegionId || !regionMap.has(nextActiveRegionId)) {
    const prevActive = input.activeRegionId;
    const remapped = prevActive ? (mergeRemap.get(prevActive) ?? prevActive) : null;
    nextActiveRegionId = remapped && regionMap.has(remapped) ? remapped : (nextRegions[0]?.id ?? null);
  }
  return {
    nextRegions, nextActiveRegionId,
    affectedRegionIds: Array.from(affectedRegionIds).filter((id) => regionMap.has(id)),
    ...(supportReplace ? { supportReplace } : {}), mergedCount, splitCount, createdCount,
  };
}
