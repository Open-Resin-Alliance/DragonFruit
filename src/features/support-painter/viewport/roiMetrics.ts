import * as THREE from 'three';
import { toLocalPoint } from '@/utils/coordinateTransform';
import { getIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import { getCachedClipAwareMeshHit } from '../brushes/clipAwareRaycast';
import { getOrBuildAdjacencyMap } from '../brushes/meshAdjacency';
import type { EyedropperPickResult, SupportPainterRaycaster } from '../brushes/SupportPainterRaycaster';
import { getTriangleVertices } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { ColorSlot, EntityHUDState, EyedropperState, PaintRegion } from '../core/types';
import { getOrBuildOverhangComponentIndex, promoteOverhangComponent } from '../state/islandPromotion';
import { useSupportPainterStore } from '../state/store';
import { setPainterHoverState, setPainterHudScreenPos } from './viewportHoverState';

export interface RegionHudMetrics {
  faceCount: number;
  surfaceAreaMm2: number;
  meanOverhangAngleDeg: number;
}

const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _cross = new THREE.Vector3();
const _worldNormal = new THREE.Vector3();
const _normalMatrix = new THREE.Matrix3();
const _downVec = new THREE.Vector3(0, 0, -1);

/**
 * Computes world-space face count, total surface area (`mm²`), and area-weighted mean
 * overhang angle (`°` from world downward `-Z`) for a painted ROI.
 */
export function computeRegionHudMetrics(
  mesh: THREE.Mesh,
  region: PaintRegion,
): RegionHudMetrics {
  const faceCount = region.faceIds.size;
  if (faceCount === 0) {
    return { faceCount: 0, surfaceAreaMm2: 0, meanOverhangAngleDeg: 0 };
  }
  if (
    typeof region.surfaceAreaMm2 === 'number' &&
    Number.isFinite(region.surfaceAreaMm2) &&
    region.surfaceAreaMm2 >= 0 &&
    typeof region.meanOverhangDeg === 'number' &&
    Number.isFinite(region.meanOverhangDeg)
  ) {
    return {
      faceCount,
      surfaceAreaMm2: region.surfaceAreaMm2,
      meanOverhangAngleDeg: region.meanOverhangDeg,
    };
  }
  if (!mesh.geometry) {
    return { faceCount: 0, surfaceAreaMm2: 0, meanOverhangAngleDeg: 0 };
  }

  mesh.updateMatrixWorld();
  const geometry = mesh.geometry;
  const map = getOrBuildAdjacencyMap(geometry);
  _normalMatrix.getNormalMatrix(mesh.matrixWorld);

  let totalAreaMm2 = 0;
  let weightedAngleSum = 0;

  for (const faceId of region.faceIds) {
    if (faceId < 0 || faceId >= map.faceCount) continue;
    if (!getTriangleVertices(geometry, faceId, _vA, _vB, _vC)) continue;

    _vA.applyMatrix4(mesh.matrixWorld);
    _vB.applyMatrix4(mesh.matrixWorld);
    _vC.applyMatrix4(mesh.matrixWorld);

    _e1.subVectors(_vB, _vA);
    _e2.subVectors(_vC, _vA);
    _cross.crossVectors(_e1, _e2);
    const area = 0.5 * _cross.length();
    if (!Number.isFinite(area) || area <= 0) continue;

    const nBase = faceId * 3;
    _worldNormal
      .set(map.flatNormals[nBase], map.flatNormals[nBase + 1], map.flatNormals[nBase + 2])
      .applyMatrix3(_normalMatrix)
      .normalize();

    const dot = Math.max(-1, Math.min(1, _worldNormal.dot(_downVec)));
    const overhangDeg = Math.acos(dot) * THREE.MathUtils.RAD2DEG;

    totalAreaMm2 += area;
    weightedAngleSum += overhangDeg * area;
  }

  return {
    faceCount,
    surfaceAreaMm2: totalAreaMm2,
    meanOverhangAngleDeg: totalAreaMm2 > 0 ? weightedAngleSum / totalAreaMm2 : 0,
  };
}

/** Builds a partial eyedropper loupe state from a raycast pick. */
export function buildEyedropperHoverPatch(
  picked: EyedropperPickResult | null,
  screenPos: { x: number; y: number },
  regions: readonly PaintRegion[],
  slots: readonly ColorSlot[],
): Partial<EyedropperState> {
  const reg = picked?.regionId ? regions.find((r) => r.id === picked.regionId) : undefined;
  const slot = reg ? slots.find((s) => s.id === reg.slotId) : undefined;
  return {
    screenPosition: screenPos,
    hoveredColor: slot?.color ?? null,
    hoveredFaceIndex: picked?.faceIndex ?? null,
    hoveredRegionId: picked?.regionId ?? null,
    hoveredSlotId: reg?.slotId ?? null,
  };
}

/** Returns `true` when semantic eyedropper fields changed (excluding screen pointer coordinates). */
export function hasEyedropperSemanticChange(
  prev: EyedropperState,
  patch: Partial<EyedropperState>,
): boolean {
  return (
    prev.hoveredSlotId !== (patch.hoveredSlotId ?? null) ||
    prev.hoveredRegionId !== (patch.hoveredRegionId ?? null) ||
    prev.hoveredColor !== (patch.hoveredColor ?? null)
  );
}

/** Builds an Entity HUD state payload for Select-mode hover inspection. */
export function buildEntityHudHoverState(
  mesh: THREE.Mesh,
  picked: EyedropperPickResult | null,
  screenPos: { x: number; y: number },
  regions: readonly PaintRegion[],
  slots: readonly ColorSlot[],
): EntityHUDState | null {
  if (!picked?.regionId) return null;
  const reg = regions.find((r) => r.id === picked.regionId);
  if (!reg) return null;
  const metrics = computeRegionHudMetrics(mesh, reg);
  const slot = slots.find((s) => s.id === reg.slotId);
  return {
    visible: true,
    screenPosition: screenPos,
    worldPoint: picked.point.clone(),
    regionId: picked.regionId,
    slotId: reg.slotId,
    faceCount: metrics.faceCount,
    surfaceAreaMm2: metrics.surfaceAreaMm2,
    meanOverhangAngleDeg: metrics.meanOverhangAngleDeg,
    presetLabel: slot?.presetId ?? undefined,
  };
}

/** Promotes the overhang component containing `faceIndex` into a painted ROI when available. */
export function tryPromoteOverhangAtFace(
  modelId: string,
  mesh: THREE.Mesh,
  faceIndex: number,
  treeManager: OverlayTreeManager,
): void {
  const snap = getIslandAnalysisSnapshot(modelId);
  if (!snap || snap.overhangIslands.length === 0 || !mesh.geometry) return;
  const index = getOrBuildOverhangComponentIndex(mesh.geometry, snap.overhangIslands, mesh.matrixWorld);
  const compIdx = index.faceToComponent[faceIndex];
  if (compIdx < 0) return;
  promoteOverhangComponent({
    modelId, mesh, component: index.components[compIdx], treeManager,
    adjacencyMap: getOrBuildAdjacencyMap(mesh.geometry),
  });
}

export const ENABLE_SELECT_ENTITY_HUD = false;

/** Updates chalk-line hover, eyedropper loupe, and select-mode entity HUD during pointer movement. */
export function syncPointerHoverHuds(
  modelId: string,
  mesh: THREE.Mesh,
  camera: THREE.Camera,
  currentMouse: THREE.Vector2,
  screenPos: { x: number; y: number },
  isDragging: boolean,
  testRaycaster: THREE.Raycaster,
  getPainterRaycaster: () => SupportPainterRaycaster,
): void {
  const s = useSupportPainterStore.getState();
  if (s.chalkAnchor) {
    const hit = getCachedClipAwareMeshHit(testRaycaster, mesh, currentMouse.x, currentMouse.y, camera);
    if (hit) {
      setPainterHoverState({
        modelId,
        faceIds: typeof hit.faceIndex === 'number' ? [hit.faceIndex] : [],
        point: toLocalPoint(hit.point, mesh.matrixWorld),
        normal: hit.face?.normal?.clone(),
        faceIndex: hit.faceIndex ?? undefined,
      });
    }
  }
  if (s.eyedropper.active || s.brush.toolMode === 'eyedropper') {
    setPainterHudScreenPos(screenPos.x, screenPos.y);
    const patch = buildEyedropperHoverPatch(getPainterRaycaster().pickAtMouse(currentMouse, camera, mesh), screenPos, s.regions, s.slots);
    if (hasEyedropperSemanticChange(s.eyedropper, patch)) s.setEyedropper(patch);
  }
  if (ENABLE_SELECT_ENTITY_HUD && !isDragging && s.brush.toolMode === 'select' && !s.eyedropper.active) {
    setPainterHudScreenPos(screenPos.x, screenPos.y);
    const picked = getPainterRaycaster().pickAtMouse(currentMouse, camera, mesh);
    if (!picked?.regionId) { if (s.entityHud?.visible) s.setEntityHud(null); }
    else if (!s.entityHud?.visible || s.entityHud.regionId !== picked.regionId) {
      s.setEntityHud(buildEntityHudHoverState(mesh, picked, screenPos, s.regions, s.slots));
    }
  } else if (s.entityHud?.visible) {
    s.setEntityHud(null);
  }
}
