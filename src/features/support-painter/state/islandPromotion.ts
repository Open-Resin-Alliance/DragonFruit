import * as THREE from 'three';
import { cloneSupportState, getSnapshot } from '@/supports/state';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { getOrBuildAdjacencyMap, type ClientAdjacencyMap } from '../brushes/meshAdjacency';
import {
  captureGeometryTopologyStamp,
  getTriangleVertices,
  matchesGeometryTopologyStamp,
  resolvePainterGeometry,
  type GeometryTopologyStamp,
} from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { ColorSlot, ColorSlotIndex, PaintRegion, SerializedPaintRegion } from '../core/types';
import { computeMatrixWorldSignature } from '../engine/worldRoiExtractor';
import { applyInstantModeAfterStroke } from '../viewport/strokeHistorySession';
import { isModelDirtySinceBuild } from '../viewport/viewportHoverState';
import { serializePaintRegions } from './serialization';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from './store';
import { makeTransientStrokeId, reconcilePaintTopology } from './topologyReconciler';
import { pushSupportPainterStrokeHistory } from './useSupportPainterHistoryHandlers';

export interface OverhangComponent {
  id: number; sourceIslandId: string; faceIds: number[]; areaMm2: number;
  centroidLocal: [number, number, number]; steepFlat: boolean; minZ: number;
}
export interface OverhangComponentIndex {
  components: OverhangComponent[]; faceToComponent: Int32Array;
}
export interface PromoteOverhangComponentParams {
  modelId: string; mesh: THREE.Mesh; component: OverhangComponent;
  treeManager?: OverlayTreeManager; adjacencyMap?: ClientAdjacencyMap;
}
export interface PromoteOverhangComponentResult {
  slotId: ColorSlotIndex; activeRegionId: string | null; paintedFaces: number;
}
export interface PromoteUncoveredOverhangsParams {
  modelId: string; mesh: THREE.Mesh; index: OverhangComponentIndex;
  treeManager?: OverlayTreeManager; adjacencyMap?: ClientAdjacencyMap;
  minAreaMm2?: number; coveredThreshold?: number;
}
export interface PromoteUncoveredOverhangsResult {
  slotId: ColorSlotIndex | null; promotedComponents: number; paintedFaces: number;
}
interface CachedOverhangIndex {
  stamp: GeometryTopologyStamp;
  overhangIslands: readonly DetectedIsland[]; matrixSignature: string; index: OverhangComponentIndex;
}

const IDENTITY_SIG = computeMatrixWorldSignature(new THREE.Matrix4());
const indexCache = new WeakMap<THREE.BufferGeometry, CachedOverhangIndex>();
const _v0 = new THREE.Vector3(), _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3();
const _e1 = new THREE.Vector3(), _e2 = new THREE.Vector3(), _cross = new THREE.Vector3();

function areSerializedEqual(a: readonly SerializedPaintRegion[], b: readonly SerializedPaintRegion[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const rA = a[i], rB = b[i];
    if (rA.id !== rB.id || rA.slotId !== rB.slotId || rA.visible !== rB.visible || rA.locked !== rB.locked || rA.faceIds.length !== rB.faceIds.length) return false;
    for (let j = 0; j < rA.faceIds.length; j++) if (rA.faceIds[j] !== rB.faceIds[j]) return false;
  }
  return true;
}

/** Splits Rust overhang regions into edge-connected contiguous patches with O(1) face lookup. */
export function getOrBuildOverhangComponentIndex(
  geometry: THREE.BufferGeometry,
  overhangIslands: readonly DetectedIsland[],
  matrixWorld?: THREE.Matrix4,
): OverhangComponentIndex {
  const matrixSignature = matrixWorld ? computeMatrixWorldSignature(matrixWorld) : IDENTITY_SIG;
  const cached = indexCache.get(geometry);
  if (
    cached &&
    matchesGeometryTopologyStamp(cached.stamp, geometry) &&
    cached.overhangIslands === overhangIslands &&
    cached.matrixSignature === matrixSignature
  ) return cached.index;

  const adj = getOrBuildAdjacencyMap(geometry);
  const faceCount = adj.faceCount;
  const faceToComponent = new Int32Array(faceCount).fill(-1);
  const sourceIdx = new Int32Array(faceCount).fill(-1);
  const steepFlags = new Uint8Array(faceCount);
  let stampedCount = 0;

  for (let r = 0; r < overhangIslands.length; r++) {
    const tris = overhangIslands[r].triangleIds;
    if (!tris?.length) continue;
    const isSteep = overhangIslands[r].steepFlat ? 1 : 0;
    for (let i = 0; i < tris.length; i++) {
      const f = tris[i];
      if (f >= 0 && f < faceCount && sourceIdx[f] === -1) { sourceIdx[f] = r; steepFlags[f] = isSteep; stampedCount++; }
    }
  }
  if (stampedCount === 0) {
    const empty: OverhangComponentIndex = { components: [], faceToComponent };
    indexCache.set(geometry, { stamp: captureGeometryTopologyStamp(geometry), overhangIslands, matrixSignature, index: empty });
    return empty;
  }

  const visited = new Uint8Array(faceCount);
  const queue = new Int32Array(stampedCount);
  const components: OverhangComponent[] = [];
  const { faceEdgeNeighbors: neighbors, flatAreas, flatCentroids, flatZMin } = adj;

  for (let r = 0; r < overhangIslands.length; r++) {
    const tris = overhangIslands[r].triangleIds;
    if (!tris) continue;
    for (let i = 0; i < tris.length; i++) {
      const seed = tris[i];
      if (seed < 0 || seed >= faceCount || visited[seed] || sourceIdx[seed] < 0) continue;
      const seedSteep = steepFlags[seed], seedSourceIdx = sourceIdx[seed];
      let head = 0, tail = 0;
      visited[seed] = 1;
      queue[tail++] = seed;

      const faceIds: number[] = [];
      let areaSum = 0, cxW = 0, cyW = 0, czW = 0, cxU = 0, cyU = 0, czU = 0, minZ = Infinity;
      while (head < tail) {
        const f = queue[head++];
        faceIds.push(f);
        let triArea = flatAreas[f], triMinZ = flatZMin[f];
        if (matrixWorld && getTriangleVertices(geometry, f, _v0, _v1, _v2)) {
          _v0.applyMatrix4(matrixWorld); _v1.applyMatrix4(matrixWorld); _v2.applyMatrix4(matrixWorld);
          triArea = 0.5 * _cross.crossVectors(_e1.subVectors(_v1, _v0), _e2.subVectors(_v2, _v0)).length();
          triMinZ = Math.min(_v0.z, _v1.z, _v2.z);
        }
        const b = f * 3;
        const cx = flatCentroids[b], cy = flatCentroids[b + 1], cz = flatCentroids[b + 2];
        areaSum += triArea; cxW += cx * triArea; cyW += cy * triArea; czW += cz * triArea;
        cxU += cx; cyU += cy; czU += cz;
        if (triMinZ < minZ) minZ = triMinZ;
        for (let e = 0; e < 3; e++) {
          const nb = neighbors[b + e];
          if (nb >= 0 && !visited[nb] && sourceIdx[nb] >= 0 && steepFlags[nb] === seedSteep) { visited[nb] = 1; queue[tail++] = nb; }
        }
      }
      const centroidLocal: [number, number, number] = areaSum > 1e-12
        ? [cxW / areaSum, cyW / areaSum, czW / areaSum]
        : [cxU / faceIds.length, cyU / faceIds.length, czU / faceIds.length];
      components.push({
        id: 0, sourceIslandId: overhangIslands[seedSourceIdx].id, faceIds, areaMm2: areaSum,
        centroidLocal, steepFlat: seedSteep === 1, minZ: Number.isFinite(minZ) ? minZ : 0,
      });
    }
  }

  components.sort((a, b) => (b.areaMm2 - a.areaMm2) || (a.minZ - b.minZ) || (a.faceIds[0] - b.faceIds[0]));
  for (let c = 0; c < components.length; c++) {
    components[c].id = c;
    for (let i = 0; i < components[c].faceIds.length; i++) faceToComponent[components[c].faceIds[i]] = c;
  }
  const index: OverhangComponentIndex = { components, faceToComponent };
  indexCache.set(geometry, { stamp: captureGeometryTopologyStamp(geometry), overhangIslands, matrixSignature, index });
  return index;
}

export function resolveTargetEnforcerSlotId(activeSlotId: ColorSlotIndex, slots: readonly ColorSlot[]): ColorSlotIndex | null {
  if (activeSlotId !== 0) {
    const active = slots.find((s) => s.id === activeSlotId);
    if (active && !active.locked && !active.isBlocker) return activeSlotId;
  }
  return slots.find((s) => s.id >= 1 && !s.locked && !s.isBlocker)?.id ?? null;
}

function readPainterCtx(modelId: string) {
  const s = useSupportPainterStore.getState();
  const cur = s.currentModelId === modelId;
  return {
    slots: cur ? s.slots : (s.slotsByModel.get(modelId) ?? s.slots),
    regions: cur ? s.regions : (s.regionsByModel.get(modelId) ?? []),
    activeSlotId: cur ? s.activeSlotId : (s.activeSlotIdByModel.get(modelId) ?? s.activeSlotId),
    activeRegionId: cur ? s.activeRegionId : (s.activeRegionIdByModel.get(modelId) ?? null),
  };
}

function commitPromotedFaces(
  modelId: string, mesh: THREE.Mesh, faceIds: Iterable<number>, targetSlotId: ColorSlotIndex,
  treeManager: OverlayTreeManager, adjacencyMap: ClientAdjacencyMap,
  regions: readonly PaintRegion[], slots: readonly ColorSlot[], activeRegionId: string | null,
): { activeRegionId: string | null; deltaCount: number } | null {
  const touchedFaces = new Set<number>(faceIds);
  if (touchedFaces.size === 0) return null;
  const lockedSlots = new Set<number>(slots.filter((s) => s.locked).map((s) => s.id));
  const lockedRegionIds = new Set<string>(regions.filter((r) => r.locked || lockedSlots.has(r.slotId)).map((r) => r.id));
  const beforeRegions = serializePaintRegions(regions);
  const strokeRegionId = makeTransientStrokeId(targetSlotId);
  const wasDirtyBeforeStroke = isModelDirtySinceBuild(modelId);
  const beforeSupports = cloneSupportState(getSnapshot());

  treeManager.beginDeltaCapture();
  treeManager.paintMacroFacesBatch(touchedFaces, strokeRegionId, lockedRegionIds);
  const reconciled = reconcilePaintTopology({
    modelId, mesh, treeManager, adjacencyMap, touchedFaces, strokeRegionId,
    strokeSlotId: targetSlotId, mode: 'paint', newSeamLock: false, regions, slots, lockedRegionIds, activeRegionId,
  });
  const faceDeltas = treeManager.endDeltaCapture();
  const afterRegions = serializePaintRegions(reconciled.nextRegions);
  if (faceDeltas.length === 0 && !reconciled.supportReplace && activeRegionId === reconciled.nextActiveRegionId && areSerializedEqual(beforeRegions, afterRegions)) return null;

  useSupportPainterStore.getState().applyReconciledRegions(modelId, reconciled.nextRegions, reconciled.nextActiveRegionId);
  treeManager.notify();
  const supportReplace = applyInstantModeAfterStroke(
    modelId, mesh, reconciled.nextRegions, reconciled.affectedRegionIds, beforeSupports, wasDirtyBeforeStroke, reconciled.supportReplace,
  );
  pushSupportPainterStrokeHistory({
    modelId, faceDeltas, beforeRegions, afterRegions,
    beforeActiveRegionId: activeRegionId, afterActiveRegionId: reconciled.nextActiveRegionId,
    ...(supportReplace ? { supportReplace } : {}),
  });
  return { activeRegionId: reconciled.nextActiveRegionId, deltaCount: faceDeltas.length };
}

/** OP-1 #1: Promotes one contiguous overhang patch into the active enforcer slot (1 atomic undo step). */
export function promoteOverhangComponent(params: PromoteOverhangComponentParams): PromoteOverhangComponentResult | null {
  if (params.component.faceIds.length === 0) return null;
  const ctx = readPainterCtx(params.modelId);
  const targetSlotId = resolveTargetEnforcerSlotId(ctx.activeSlotId, ctx.slots);
  if (targetSlotId === null) return null;
  const ownGeom = resolvePainterGeometry(params.mesh);
  const adjacencyMap = params.adjacencyMap ?? (ownGeom ? getOrBuildAdjacencyMap(ownGeom) : null);
  if (!adjacencyMap) return null;
  const res = commitPromotedFaces(
    params.modelId, params.mesh, params.component.faceIds, targetSlotId,
    params.treeManager ?? getOrCreateOverlayTreeManager(params.modelId),
    adjacencyMap,
    ctx.regions, ctx.slots, ctx.activeRegionId,
  );
  return res ? { slotId: targetSlotId, activeRegionId: res.activeRegionId, paintedFaces: res.deltaCount } : null;
}

/** OP-1 #2: Promotes all uncovered non-steep overhang patches (>= 0.5 mm², < 80% enforcer-covered) in 1 compound undo step. */
export function promoteUncoveredOverhangs(params: PromoteUncoveredOverhangsParams): PromoteUncoveredOverhangsResult {
  const { modelId, mesh, index, minAreaMm2 = 0.5, coveredThreshold = 0.8 } = params;
  const ctx = readPainterCtx(modelId);
  const targetSlotId = resolveTargetEnforcerSlotId(ctx.activeSlotId, ctx.slots);
  if (targetSlotId === null) return { slotId: null, promotedComponents: 0, paintedFaces: 0 };
  const tree = params.treeManager ?? getOrCreateOverlayTreeManager(modelId);
  const blockerSlots = new Set<number>([0, ...ctx.slots.filter((s) => s.isBlocker).map((s) => s.id)]);
  const enforcerIds = new Set<string>(ctx.regions.filter((r) => !blockerSlots.has(r.slotId)).map((r) => r.id));

  const facesToPaint = new Set<number>();
  let promotedComponents = 0;
  for (const comp of index.components) {
    if (comp.steepFlat || comp.areaMm2 < minAreaMm2 || comp.faceIds.length === 0) continue;
    let enforcerCovered = 0;
    const unpainted: number[] = [];
    for (const f of comp.faceIds) {
      const existing = tree.getRegionsForFace(f);
      if (existing.length === 0) unpainted.push(f);
      else if (existing.some((rid) => enforcerIds.has(rid))) enforcerCovered++;
    }
    if (enforcerCovered / comp.faceIds.length >= coveredThreshold || unpainted.length === 0) continue;
    promotedComponents++;
    for (const f of unpainted) facesToPaint.add(f);
  }
  if (facesToPaint.size === 0) return { slotId: targetSlotId, promotedComponents: 0, paintedFaces: 0 };
  const ownGeom = resolvePainterGeometry(mesh);
  const adjacencyMap = params.adjacencyMap ?? (ownGeom ? getOrBuildAdjacencyMap(ownGeom) : null);
  if (!adjacencyMap) return { slotId: targetSlotId, promotedComponents: 0, paintedFaces: 0 };
  const res = commitPromotedFaces(
    modelId, mesh, facesToPaint, targetSlotId, tree,
    adjacencyMap, ctx.regions, ctx.slots, ctx.activeRegionId,
  );
  return { slotId: targetSlotId, promotedComponents: res ? promotedComponents : 0, paintedFaces: res ? res.deltaCount : 0 };
}
