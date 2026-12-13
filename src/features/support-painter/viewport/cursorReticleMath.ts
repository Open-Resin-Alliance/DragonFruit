import * as THREE from 'three';
import type { TangentFrame } from '../brushes/stamp2dClassifiers';
import { mmPerMeshUnit } from '../core/geometryUtils';
import type { BrushSettings, BrushShape } from '../core/types';

const _meshWorldQuat = new THREE.Quaternion();
const _normalQuat = new THREE.Quaternion();
const _stampPt = new THREE.Vector3();
const Z_UP = new THREE.Vector3(0, 0, 1);

/** Pre-allocated vertex capacity for the `2D Stamp` surface cursor outline loop. */
export const STAMP2D_MAX_LOOP_VERTS = 128;
const STAMP2D_SURFACE_OFFSET_MM = 0.08;

/** Target screen-space radius (CSS px) for click/region dot reticles (~11 CSS px diameter). */
export const POINT_RETICLE_RADIUS_PX = 5.5;

/** Target screen-space radius (CSS px) for the center hit dot inside area brush rings. */
export const AREA_CENTER_DOT_RADIUS_PX = 2.5;

/** Minimum world-space reticle radius (mm) under extreme zoom-in. */
export const MIN_WORLD_RADIUS_MM = 0.04;

/** Maximum world-space reticle radius (mm) under extreme zoom-out. */
export const MAX_WORLD_RADIUS_MM = 15.0;

/** Returns `true` for point/region tools rendered with a screen-space dot reticle. */
export function isPointReticleShape(shape: BrushShape): boolean {
  return shape === 'smartFill' || shape === 'extraFill' || shape === 'facet' || shape === 'lasso';
}

/** Orients a mesh-local group as a camera-facing billboard so it never collapses at grazing angles. */
export function applyBillboardOrientation(
  group: THREE.Group,
  mesh: THREE.Object3D,
  camera: THREE.Camera,
): void {
  mesh.getWorldQuaternion(_meshWorldQuat);
  group.quaternion.copy(_meshWorldQuat).invert().multiply(camera.quaternion);
}

/**
 * Converts a desired screen-space radius (CSS px) at `worldPoint` into local mesh units,
 * clamped to `[MIN_WORLD_RADIUS_MM, MAX_WORLD_RADIUS_MM]` mm in world space.
 */
export function computeScreenSpaceLocalRadius(
  camera: THREE.Camera,
  worldPoint: THREE.Vector3,
  viewportHeightPx: number,
  targetRadiusPx: number,
  mesh: THREE.Object3D,
): number {
  const safeH = Math.max(1, viewportHeightPx);
  let worldHeight: number;
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
    const ortho = camera as THREE.OrthographicCamera;
    worldHeight = Math.abs(ortho.top - ortho.bottom) / Math.max(1e-6, ortho.zoom);
  } else {
    const persp = camera as THREE.PerspectiveCamera;
    const dist = Math.max(1e-4, persp.position.distanceTo(worldPoint));
    worldHeight = 2 * dist * Math.tan(THREE.MathUtils.degToRad(persp.fov) * 0.5);
  }
  const rWorldMm = THREE.MathUtils.clamp(
    (worldHeight / safeH) * targetRadiusPx,
    MIN_WORLD_RADIUS_MM,
    MAX_WORLD_RADIUS_MM,
  );
  return Math.max(1e-4, rWorldMm / Math.max(1e-6, mmPerMeshUnit(mesh)));
}

/** Hides primary cursor reticle, area center dot, and optional stamp outline loop. */
export function hideCursorNodes(
  cursor: THREE.Group | null,
  centerDot: THREE.Group | null,
  stampLoop?: THREE.LineLoop | null,
): void {
  if (cursor?.visible) cursor.visible = false;
  if (centerDot?.visible) centerDot.visible = false;
  if (stampLoop?.visible) stampLoop.visible = false;
}

/**
 * Fills pre-allocated local-space vertex buffer for the `2D Stamp` cursor outline loop
 * (`rectangle` 32 verts, `oval` 48 verts, `ngon` `sides*4`, `star` `points*2`) with zero per-frame allocations.
 */
export function fillStamp2DCursorLoopPositions(
  outPositions: Float32Array,
  centerWorld: THREE.Vector3,
  frame: TangentFrame,
  brush: Pick<BrushSettings, 'stampKind' | 'stampLengthMm' | 'stampWidthMm' | 'stampSides' | 'stampPoints' | 'stampInnerRatio'>,
  invMeshMatrixWorld: THREE.Matrix4,
): number {
  const halfL = Math.max(0.1, brush.stampLengthMm * 0.5);
  const halfW = Math.max(0.1, brush.stampWidthMm * 0.5);
  const maxVerts = Math.min(STAMP2D_MAX_LOOP_VERTS, Math.floor(outPositions.length / 3));
  let count = 0;

  const pushUV = (uNorm: number, vNorm: number): void => {
    if (count >= maxVerts) return;
    _stampPt.copy(centerWorld)
      .addScaledVector(frame.tangent, uNorm * halfL)
      .addScaledVector(frame.bitangent, vNorm * halfW)
      .addScaledVector(frame.normal, STAMP2D_SURFACE_OFFSET_MM)
      .applyMatrix4(invMeshMatrixWorld);
    const o = count * 3;
    outPositions[o] = _stampPt.x;
    outPositions[o + 1] = _stampPt.y;
    outPositions[o + 2] = _stampPt.z;
    count++;
  };

  if (brush.stampKind === 'oval') {
    const segs = Math.min(48, maxVerts);
    for (let i = 0; i < segs; i++) {
      const a = (2 * Math.PI * i) / segs;
      pushUV(Math.cos(a), Math.sin(a));
    }
    return count;
  }

  if (brush.stampKind === 'rectangle') {
    const corners: readonly [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const perEdge = 8;
    for (let e = 0; e < 4; e++) {
      const [u0, v0] = corners[e];
      const [u1, v1] = corners[(e + 1) % 4];
      for (let s = 0; s < perEdge; s++) {
        const t = s / perEdge;
        pushUV(u0 + (u1 - u0) * t, v0 + (v1 - v0) * t);
      }
    }
    return count;
  }

  if (brush.stampKind === 'ngon') {
    const sides = Math.max(3, Math.min(24, Math.round(brush.stampSides || 6)));
    const perEdge = 4;
    for (let e = 0; e < sides; e++) {
      const a0 = (2 * Math.PI * e) / sides;
      const a1 = (2 * Math.PI * ((e + 1) % sides)) / sides;
      const u0 = Math.cos(a0), v0 = Math.sin(a0), u1 = Math.cos(a1), v1 = Math.sin(a1);
      for (let s = 0; s < perEdge; s++) {
        const t = s / perEdge;
        pushUV(u0 + (u1 - u0) * t, v0 + (v1 - v0) * t);
      }
    }
    return count;
  }

  const pts = Math.max(3, Math.min(16, Math.round(brush.stampPoints || 5)));
  const ir = Math.max(0.15, Math.min(0.9, brush.stampInnerRatio || 0.45));
  for (let k = 0; k < pts; k++) {
    const aOut = (2 * Math.PI * k) / pts;
    const aIn = (2 * Math.PI * (k + 0.5)) / pts;
    pushUV(Math.cos(aOut), Math.sin(aOut));
    pushUV(ir * Math.cos(aIn), ir * Math.sin(aIn));
  }
  return count;
}

export interface IdleGateSnapshot {
  valid: boolean; meshUuid: string; ndcX: number; ndcY: number;
  camWorld: Float64Array; camProj: Float64Array; meshWorld: Float64Array;
  brushShape: BrushSettings['shape']; toolMode: BrushSettings['toolMode']; radiusMm: number;
  stampKind: BrushSettings['stampKind']; stampLengthMm: number; stampWidthMm: number;
  stampRotationDeg: number; stampSides: number; stampPoints: number; stampInnerRatio: number;
  smartFillMode: BrushSettings['smartFillMode']; smartSurface: boolean; smartFillAngleDeg: number;
  overhangOnly: boolean; overhangAngleDeg: number; ridgeAngleDeg: number | undefined;
  ridgeConvexity: BrushSettings['ridgeConvexity']; useMacroNormals: boolean | undefined;
  normalsRef: Float32Array | null;
  clipLower: number | null; clipUpper: number | null; activeSlotId: number;
  overhangPromoteMode: boolean; strokeActive: boolean;
}

export function createIdleGateSnapshot(): IdleGateSnapshot {
  return {
    valid: false, meshUuid: '', ndcX: NaN, ndcY: NaN,
    camWorld: new Float64Array(16), camProj: new Float64Array(16), meshWorld: new Float64Array(16),
    brushShape: 'smartFill', toolMode: 'paint', radiusMm: 0,
    stampKind: 'rectangle', stampLengthMm: 2, stampWidthMm: 1, stampRotationDeg: 0, stampSides: 6, stampPoints: 5, stampInnerRatio: 0.45,
    smartFillMode: 'planar', smartSurface: true, smartFillAngleDeg: 0, overhangOnly: false, overhangAngleDeg: 0,
    ridgeAngleDeg: undefined, ridgeConvexity: undefined, useMacroNormals: undefined, normalsRef: null,
    clipLower: null, clipUpper: null, activeSlotId: -1, overhangPromoteMode: false, strokeActive: false,
  };
}

function mat16Eq(a: Float64Array, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

function mat16Set(dst: Float64Array, src: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) dst[i] = src[i];
}

export function matchesIdleGate(
  gate: IdleGateSnapshot, mesh: THREE.Mesh, pointerPos: THREE.Vector2, brush: BrushSettings,
  activeNormalsRef: Float32Array | null, clipLower: number | null, clipUpper: number | null,
  activeSlotId: number, overhangPromoteMode: boolean, strokeActive: boolean,
  camW: ArrayLike<number>, camP: ArrayLike<number>, meshW: ArrayLike<number>,
): boolean {
  return (
    gate.valid && gate.meshUuid === mesh.uuid && gate.ndcX === pointerPos.x && gate.ndcY === pointerPos.y &&
    gate.brushShape === brush.shape && gate.toolMode === brush.toolMode && gate.radiusMm === brush.radiusMm &&
    gate.stampKind === brush.stampKind && gate.stampLengthMm === brush.stampLengthMm &&
    gate.stampWidthMm === brush.stampWidthMm && gate.stampRotationDeg === brush.stampRotationDeg &&
    gate.stampSides === brush.stampSides && gate.stampPoints === brush.stampPoints &&
    gate.stampInnerRatio === brush.stampInnerRatio &&
    gate.smartFillMode === brush.smartFillMode && gate.smartSurface === brush.smartSurface &&
    gate.smartFillAngleDeg === brush.dihedralAngleDeg && gate.overhangOnly === brush.overhangOnly &&
    gate.overhangAngleDeg === brush.overhangAngleDeg && gate.ridgeAngleDeg === brush.ridgeAngleDeg &&
    gate.ridgeConvexity === brush.ridgeConvexity && gate.useMacroNormals === brush.useMacroNormals &&
    gate.normalsRef === activeNormalsRef && gate.clipLower === clipLower && gate.clipUpper === clipUpper &&
    gate.activeSlotId === activeSlotId && gate.overhangPromoteMode === overhangPromoteMode &&
    gate.strokeActive === strokeActive &&
    mat16Eq(gate.camWorld, camW) && mat16Eq(gate.camProj, camP) && mat16Eq(gate.meshWorld, meshW)
  );
}

export function writeIdleGate(
  gate: IdleGateSnapshot, mesh: THREE.Mesh, pointerPos: THREE.Vector2, brush: BrushSettings,
  activeNormalsRef: Float32Array | null, clipLower: number | null, clipUpper: number | null,
  activeSlotId: number, overhangPromoteMode: boolean, strokeActive: boolean,
  camW: ArrayLike<number>, camP: ArrayLike<number>, meshW: ArrayLike<number>,
): void {
  gate.valid = true; gate.meshUuid = mesh.uuid; gate.ndcX = pointerPos.x; gate.ndcY = pointerPos.y;
  gate.brushShape = brush.shape; gate.toolMode = brush.toolMode; gate.radiusMm = brush.radiusMm;
  gate.stampKind = brush.stampKind; gate.stampLengthMm = brush.stampLengthMm;
  gate.stampWidthMm = brush.stampWidthMm; gate.stampRotationDeg = brush.stampRotationDeg;
  gate.stampSides = brush.stampSides; gate.stampPoints = brush.stampPoints; gate.stampInnerRatio = brush.stampInnerRatio;
  gate.smartFillMode = brush.smartFillMode; gate.smartSurface = brush.smartSurface;
  gate.smartFillAngleDeg = brush.dihedralAngleDeg; gate.overhangOnly = brush.overhangOnly;
  gate.overhangAngleDeg = brush.overhangAngleDeg; gate.ridgeAngleDeg = brush.ridgeAngleDeg;
  gate.ridgeConvexity = brush.ridgeConvexity; gate.useMacroNormals = brush.useMacroNormals;
  gate.normalsRef = activeNormalsRef; gate.clipLower = clipLower; gate.clipUpper = clipUpper;
  gate.activeSlotId = activeSlotId; gate.overhangPromoteMode = overhangPromoteMode; gate.strokeActive = strokeActive;
  mat16Set(gate.camWorld, camW); mat16Set(gate.camProj, camP); mat16Set(gate.meshWorld, meshW);
}

/** Updates local transform and screen/world scale of the cursor reticle and area center dot. */
export function updateCursorNodes(
  cursor: THREE.Group | null,
  centerDot: THREE.Group | null,
  localPoint: THREE.Vector3,
  worldPoint: THREE.Vector3,
  brushRadiusLocal: number,
  isPointReticle: boolean,
  shape: BrushShape,
  mesh: THREE.Object3D,
  camera: THREE.Camera,
  viewportHeightPx: number,
  faceNormal?: THREE.Vector3,
): void {
  if (cursor) {
    cursor.visible = true;
    cursor.position.copy(localPoint);
    if (isPointReticle) {
      applyBillboardOrientation(cursor, mesh, camera);
      cursor.scale.setScalar(computeScreenSpaceLocalRadius(camera, worldPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh));
    } else {
      if (shape === 'sphere') cursor.quaternion.identity();
      else if (faceNormal) { _normalQuat.setFromUnitVectors(Z_UP, faceNormal); cursor.quaternion.copy(_normalQuat); }
      cursor.scale.setScalar(brushRadiusLocal);
    }
  }
  if (!centerDot) return;
  if (!isPointReticle && shape !== 'sphere') {
    centerDot.visible = true;
    centerDot.position.copy(localPoint);
    applyBillboardOrientation(centerDot, mesh, camera);
    centerDot.scale.setScalar(computeScreenSpaceLocalRadius(camera, worldPoint, viewportHeightPx, AREA_CENTER_DOT_RADIUS_PX, mesh));
  } else if (centerDot.visible) {
    centerDot.visible = false;
  }
}
