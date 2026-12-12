import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { getTriangleVertices, mmPerMeshUnit } from '../core/geometryUtils';
import type { BrushSettings } from '../core/types';
import {
  warmSupportPainterGeometry,
  type SupportPainterBufferGeometry,
} from './meshAdjacency';

export type StraightLineStampCallback = (
  hitWorldPoint: THREE.Vector3,
  hitWorldNormal: THREE.Vector3,
  faceIndex: number,
) => void;

export interface StraightLineOptions {
  /** Maximum permitted view-depth jump in mm before a ray hit is rejected as a discontinuity. */
  maxDepthJumpMm?: number;
  /** Minimum dot product between face normal and vector toward camera (default: `0.05`). */
  frontFacingDotThreshold?: number;
  /** Maximum NDC spacing between consecutive ray samples (default: `0.005`). */
  minScreenStepNdc?: number;
}

export interface StraightLineStrokeStats {
  paintedSamples: number;
  skippedDepthJumps: number;
  skippedBackfaces: number;
  missedRays: number;
}

/**
 * Projects a straight Chalk Line segment between `startPoint` and `endPoint` (mesh local coordinates)
 * into camera NDC space and raycasts across the BVH manifold.
 *
 * Enforces:
 * - front-facing normal culling (`dot > 0.05`)
 * - view-depth discontinuity rejection (prevents bleeding onto occluded or deep background surfaces)
 * - scale-invariant step density via `mmPerMeshUnit(mesh)`
 */
export function paintStraightLineScreenSpace(
  mesh: THREE.Mesh,
  startPoint: THREE.Vector3,
  endPoint: THREE.Vector3,
  settings: Pick<BrushSettings, 'radiusMm'>,
  camera: THREE.Camera,
  onStamp: StraightLineStampCallback,
  options: StraightLineOptions = {},
): StraightLineStrokeStats {
  const stats: StraightLineStrokeStats = {
    paintedSamples: 0,
    skippedDepthJumps: 0,
    skippedBackfaces: 0,
    missedRays: 0,
  };
  if (!mesh.geometry) return stats;

  const geom = mesh.geometry as SupportPainterBufferGeometry;
  if (!geom.boundsTree) {
    warmSupportPainterGeometry(geom);
  }
  if (!geom.boundsTree) return stats;

  mesh.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  const invMatrix = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);

  const pAWorld = startPoint.clone().applyMatrix4(mesh.matrixWorld);
  const pBWorld = endPoint.clone().applyMatrix4(mesh.matrixWorld);
  const pAScreen = pAWorld.clone().project(camera);
  const pBScreen = pBWorld.clone().project(camera);

  const mA = new THREE.Vector2(pAScreen.x, pAScreen.y);
  const mB = new THREE.Vector2(pBScreen.x, pBScreen.y);

  const scaleFactor = mmPerMeshUnit(mesh);
  const radiusMm = Math.max(0.05, settings.radiusMm || 0.5);
  const rLocal = Math.max(0.01, radiusMm / scaleFactor);
  const d3D = startPoint.distanceTo(endPoint);
  const dScreen = mA.distanceTo(mB);
  const minScreenStep = Math.max(1e-4, options.minScreenStepNdc ?? 0.005);
  const nSteps = Math.max(2, Math.ceil(d3D / (0.5 * rLocal)), Math.ceil(dScreen / minScreenStep));

  const frontDotThreshold = options.frontFacingDotThreshold ?? 0.05;
  const maxDepthJumpMm = options.maxDepthJumpMm ?? Math.max(radiusMm * 3, 2.0);

  const camOrigin = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
  const camForward = new THREE.Vector3(0, 0, -1).transformDirection(camera.matrixWorld).normalize();
  const viewDepth = (pt: THREE.Vector3): number =>
    (pt.x - camOrigin.x) * camForward.x +
    (pt.y - camOrigin.y) * camForward.y +
    (pt.z - camOrigin.z) * camForward.z;

  const depthA = viewDepth(pAWorld);
  const depthB = viewDepth(pBWorld);

  const bvh: MeshBVH = geom.boundsTree;
  const tempRaycaster = new THREE.Raycaster();
  const currentNDC = new THREE.Vector2();
  const localRay = new THREE.Ray();
  const faceNormal = new THREE.Vector3();
  const towardsCamLocal = new THREE.Vector3();
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const edge1 = new THREE.Vector3();
  const edge2 = new THREE.Vector3();
  const hitWorldPoint = new THREE.Vector3();
  const hitWorldNormal = new THREE.Vector3();

  let prevHitDepth: number | null = null;
  let prevHitStep = -2;

  for (let i = 0; i <= nSteps; i++) {
    const t = i / nSteps;
    currentNDC.lerpVectors(mA, mB, t);
    tempRaycaster.setFromCamera(currentNDC, camera);

    localRay.origin.copy(tempRaycaster.ray.origin).applyMatrix4(invMatrix);
    localRay.direction.copy(tempRaycaster.ray.direction).transformDirection(invMatrix).normalize();

    const hit = bvh.raycastFirst(localRay);
    if (!hit || hit.faceIndex === undefined || hit.faceIndex === null) {
      stats.missedRays++;
      continue;
    }

    if (hit.face && hit.face.normal) {
      faceNormal.copy(hit.face.normal);
    } else if (getTriangleVertices(geom, hit.faceIndex, v0, v1, v2)) {
      edge1.subVectors(v1, v0);
      edge2.subVectors(v2, v0);
      faceNormal.crossVectors(edge1, edge2).normalize();
    } else {
      stats.missedRays++;
      continue;
    }

    towardsCamLocal.copy(localRay.direction).negate();
    if (faceNormal.dot(towardsCamLocal) <= frontDotThreshold) {
      stats.skippedBackfaces++;
      continue;
    }

    hitWorldPoint.copy(hit.point).applyMatrix4(mesh.matrixWorld);
    const hitDepth = viewDepth(hitWorldPoint);
    const expectedDepth = depthA + (depthB - depthA) * t;
    const exceedsChord = Math.abs(hitDepth - expectedDepth) > maxDepthJumpMm;
    const isConsecutive = prevHitDepth !== null && prevHitStep === i - 1;
    const exceedsStep = prevHitDepth !== null && Math.abs(hitDepth - prevHitDepth) > maxDepthJumpMm;

    if ((isConsecutive && exceedsStep && exceedsChord) || (!isConsecutive && exceedsChord)) {
      stats.skippedDepthJumps++;
      continue;
    }

    prevHitDepth = hitDepth;
    prevHitStep = i;
    stats.paintedSamples++;

    hitWorldNormal.copy(faceNormal).applyMatrix3(normalMatrix).normalize();
    onStamp(hitWorldPoint.clone(), hitWorldNormal.clone(), hit.faceIndex);
  }

  return stats;
}
