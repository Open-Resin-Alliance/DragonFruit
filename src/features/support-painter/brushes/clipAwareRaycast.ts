import * as THREE from 'three';
import { getSceneClip, type SceneClip } from '@/features/slicing/sceneClipStore';
import {
  captureGeometryTopologyStamp,
  matchesGeometryTopologyStamp,
  resolvePainterGeometry,
  type GeometryTopologyStamp,
} from '../core/geometryUtils';

type FirstHitRaycaster = THREE.Raycaster & { firstHitOnly?: boolean };

const Z_SLAB_EPS = 1e-4;
const PARALLEL_DZ_EPS = 1e-9;

// 1-slot per-frame raycast cache (zero heap allocs on lookup)
const _cacheCamWorld = new Float64Array(16);
const _cacheCamProj = new Float64Array(16);
const _cacheMeshWorld = new Float64Array(16);
const _scratchNdc = new THREE.Vector2();
let _cacheValid = false;
let _cacheMeshUuid = '';
let _cacheGeomStamp: GeometryTopologyStamp | null = null;
let _cacheNdcX = NaN;
let _cacheNdcY = NaN;
let _cacheClipLower: number | null = null;
let _cacheClipUpper: number | null = null;
let _cacheHit: THREE.Intersection | null = null;

function mat16Equals(cached: Float64Array, elements: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) {
    if (cached[i] !== elements[i]) return false;
  }
  return true;
}

function mat16Copy(dst: Float64Array, elements: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) dst[i] = elements[i];
}

function resolveClipBounds(
  clipLower?: number | null,
  clipUpper?: number | null,
): { lower: number | null; upper: number | null } {
  if (clipLower === undefined && clipUpper === undefined) {
    return getSceneClip();
  }
  return { lower: clipLower ?? null, upper: clipUpper ?? null };
}

/** Clears the 1-slot shared per-frame clip-aware raycast cache. */
export function clearClipAwareRaycastCache(): void {
  _cacheValid = false;
  _cacheMeshUuid = '';
  _cacheGeomStamp = null;
  _cacheHit = null;
}

/** Returns `true` when `worldZ` lies outside the active `[lower, upper]` clip band. */
export function isWorldZClipped(worldZ: number, clip: SceneClip = getSceneClip()): boolean {
  return (clip.lower !== null && worldZ < clip.lower) || (clip.upper !== null && worldZ > clip.upper);
}

/**
 * Raycasts directly via `THREE.Mesh.prototype.raycast` against `modelGeometryOf(mesh)`,
 * bypassing any temporary `mesh.raycast` R3F-disable shim (e.g. `StlMesh` post-orbit suppression).
 */
export function raycastMeshDirect(
  raycaster: THREE.Raycaster,
  mesh: THREE.Mesh,
): THREE.Intersection[] {
  if (!mesh.visible || !raycaster.layers.test(mesh.layers)) return [];
  const own = resolvePainterGeometry(mesh);
  if (!own) return [];
  const drawn = mesh.geometry;
  const hits: THREE.Intersection[] = [];
  if (own !== drawn) mesh.geometry = own;
  try {
    THREE.Mesh.prototype.raycast.call(mesh, raycaster, hits);
  } finally {
    if (mesh.geometry !== drawn) mesh.geometry = drawn;
  }
  if (hits.length > 1) hits.sort((a, b) => a.distance - b.distance);
  return hits;
}

/** Raycasts against a mesh and drops intersections clipped away by the active Z-clip planes. */
export function intersectMeshClipAware(
  raycaster: THREE.Raycaster,
  mesh: THREE.Mesh,
  clip: SceneClip = getSceneClip(),
): THREE.Intersection[] {
  if (clip.lower === null && clip.upper === null) {
    return raycastMeshDirect(raycaster, mesh);
  }
  const r = raycaster as FirstHitRaycaster;
  const prevFirst = r.firstHitOnly;
  r.firstHitOnly = false;
  try {
    const hits = raycastMeshDirect(raycaster, mesh);
    return hits.filter((hit) => !isWorldZClipped(hit.point.z, clip));
  } finally {
    r.firstHitOnly = prevFirst;
  }
}

/**
 * Analytically clamps the ray `[near, far]` to the active world Z-slab `[clipLower, clipUpper]`
 * and runs `firstHitOnly = true` BVH traversal, restoring `near`, `far`, and `firstHitOnly`
 * in `finally`. Falls back to `intersectMeshClipAware` if a straddling triangle hits in the
 * boundary epsilon margin outside `[clipLower, clipUpper]`.
 */
export function intersectMeshClipAwareFirst(
  raycaster: THREE.Raycaster,
  mesh: THREE.Mesh,
  clipLower?: number | null,
  clipUpper?: number | null,
): THREE.Intersection | null {
  const { lower: zLow, upper: zHigh } = resolveClipBounds(clipLower, clipUpper);
  const r = raycaster as FirstHitRaycaster;
  const origNear = raycaster.near;
  const origFar = raycaster.far;
  const origFirst = r.firstHitOnly;

  if (zLow === null && zHigh === null) {
    r.firstHitOnly = true;
    try {
      const hits = raycastMeshDirect(raycaster, mesh);
      return hits.length > 0 ? hits[0] : null;
    } finally {
      r.firstHitOnly = origFirst;
    }
  }

  if (zLow !== null && zHigh !== null && zLow > zHigh) {
    return null;
  }

  const oz = raycaster.ray.origin.z;
  const dz = raycaster.ray.direction.z;
  let tMin = origNear;
  let tMax = origFar;

  if (Math.abs(dz) < PARALLEL_DZ_EPS) {
    if ((zLow !== null && oz < zLow) || (zHigh !== null && oz > zHigh)) {
      return null;
    }
  } else if (dz > 0) {
    if (zLow !== null) {
      const tLow = (zLow - Z_SLAB_EPS - oz) / dz;
      if (tLow > tMin) tMin = tLow;
    }
    if (zHigh !== null) {
      const tHigh = (zHigh + Z_SLAB_EPS - oz) / dz;
      if (tHigh < tMax) tMax = tHigh;
    }
  } else {
    if (zLow !== null) {
      const tLow = (zLow - Z_SLAB_EPS - oz) / dz;
      if (tLow < tMax) tMax = tLow;
    }
    if (zHigh !== null) {
      const tHigh = (zHigh + Z_SLAB_EPS - oz) / dz;
      if (tHigh > tMin) tMin = tHigh;
    }
  }

  if (tMin > tMax) {
    return null;
  }

  let candidate: THREE.Intersection | null = null;
  raycaster.near = tMin;
  raycaster.far = tMax;
  r.firstHitOnly = true;
  try {
    const hits = raycastMeshDirect(raycaster, mesh);
    candidate = hits.length > 0 ? hits[0] : null;
  } finally {
    raycaster.near = origNear;
    raycaster.far = origFar;
    r.firstHitOnly = origFirst;
  }

  if (!candidate) return null;
  const clip: SceneClip = { lower: zLow, upper: zHigh };
  if (!isWorldZClipped(candidate.point.z, clip)) {
    return candidate;
  }

  const fallbackHits = intersectMeshClipAware(raycaster, mesh, clip);
  return fallbackHits.length > 0 ? fallbackHits[0] : null;
}

/**
 * 1-slot per-frame clip-aware raycast cache keyed by `(mesh.uuid, geometry.uuid, ndcX, ndcY,
 * camera.matrixWorld, camera.projectionMatrix, mesh.matrixWorld, clipLower, clipUpper)`.
 */
export function getCachedClipAwareMeshHit(
  raycaster: THREE.Raycaster,
  mesh: THREE.Mesh,
  ndcX: number,
  ndcY: number,
  camera: THREE.Camera,
  clipLower?: number | null,
  clipUpper?: number | null,
): THREE.Intersection | null {
  const { lower: zLow, upper: zHigh } = resolveClipBounds(clipLower, clipUpper);
  mesh.updateMatrixWorld();
  camera.updateMatrixWorld();

  const own = resolvePainterGeometry(mesh);
  const camWorldEl = camera.matrixWorld.elements;
  const camProjEl = camera.projectionMatrix.elements;
  const meshWorldEl = mesh.matrixWorld.elements;

  if (
    _cacheValid &&
    _cacheMeshUuid === mesh.uuid &&
    matchesGeometryTopologyStamp(_cacheGeomStamp, own) &&
    _cacheNdcX === ndcX &&
    _cacheNdcY === ndcY &&
    _cacheClipLower === zLow &&
    _cacheClipUpper === zHigh &&
    mat16Equals(_cacheCamWorld, camWorldEl) &&
    mat16Equals(_cacheCamProj, camProjEl) &&
    mat16Equals(_cacheMeshWorld, meshWorldEl)
  ) {
    return _cacheHit;
  }

  _scratchNdc.set(ndcX, ndcY);
  raycaster.setFromCamera(_scratchNdc, camera);
  const hit = intersectMeshClipAwareFirst(raycaster, mesh, zLow, zHigh);

  _cacheValid = true;
  _cacheMeshUuid = mesh.uuid;
  _cacheGeomStamp = own ? captureGeometryTopologyStamp(own) : null;
  _cacheNdcX = ndcX;
  _cacheNdcY = ndcY;
  _cacheClipLower = zLow;
  _cacheClipUpper = zHigh;
  mat16Copy(_cacheCamWorld, camWorldEl);
  mat16Copy(_cacheCamProj, camProjEl);
  mat16Copy(_cacheMeshWorld, meshWorldEl);
  _cacheHit = hit;
  return hit;
}

/**
 * Returns `true` iff all three vertices of a local-space triangle lie strictly
 * outside the active Z-clip band on the same side.
 */
export function isLocalTriangleFullyClipped(
  v0: THREE.Vector3,
  v1: THREE.Vector3,
  v2: THREE.Vector3,
  matrixWorld: THREE.Matrix4,
  clip: SceneClip = getSceneClip(),
): boolean {
  if (clip.lower === null && clip.upper === null) return false;
  const e = matrixWorld.elements;
  const z0 = e[2] * v0.x + e[6] * v0.y + e[10] * v0.z + e[14];
  const z1 = e[2] * v1.x + e[6] * v1.y + e[10] * v1.z + e[14];
  const z2 = e[2] * v2.x + e[6] * v2.y + e[10] * v2.z + e[14];
  if (clip.lower !== null && z0 < clip.lower && z1 < clip.lower && z2 < clip.lower) return true;
  if (clip.upper !== null && z0 > clip.upper && z1 > clip.upper && z2 > clip.upper) return true;
  return false;
}

/** Returns `true` when the centroid of a local-space triangle is clipped in world Z. */
export function isLocalFaceCentroidClipped(
  v0: THREE.Vector3,
  v1: THREE.Vector3,
  v2: THREE.Vector3,
  matrixWorld: THREE.Matrix4,
  clip: SceneClip = getSceneClip(),
): boolean {
  if (clip.lower === null && clip.upper === null) return false;
  const e = matrixWorld.elements;
  const cx = (v0.x + v1.x + v2.x) / 3;
  const cy = (v0.y + v1.y + v2.y) / 3;
  const cz = (v0.z + v1.z + v2.z) / 3;
  const worldZ = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
  return isWorldZClipped(worldZ, clip);
}
