import * as THREE from 'three';
import { mmPerMeshUnit } from '../core/geometryUtils';
import type { BrushShape } from '../core/types';

const _meshWorldQuat = new THREE.Quaternion();
const _normalQuat = new THREE.Quaternion();
const Z_UP = new THREE.Vector3(0, 0, 1);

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
  return shape === 'smartFill' || shape === 'facet' || shape === 'lasso';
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

/** Hides both primary cursor reticle and secondary area center dot groups. */
export function hideCursorNodes(cursor: THREE.Group | null, centerDot: THREE.Group | null): void {
  if (cursor?.visible) cursor.visible = false;
  if (centerDot?.visible) centerDot.visible = false;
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
