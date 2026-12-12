import * as THREE from 'three';
import { getSceneClip, type SceneClip } from '@/features/slicing/sceneClipStore';

/** Returns `true` when `worldZ` lies outside the active `[lower, upper]` clip band. */
export function isWorldZClipped(worldZ: number, clip: SceneClip = getSceneClip()): boolean {
  return (clip.lower !== null && worldZ < clip.lower) || (clip.upper !== null && worldZ > clip.upper);
}

/** Raycasts against a mesh and drops intersections clipped away by the active Z-clip planes. */
export function intersectMeshClipAware(
  raycaster: THREE.Raycaster,
  mesh: THREE.Mesh,
  clip: SceneClip = getSceneClip(),
): THREE.Intersection[] {
  const hits = raycaster.intersectObject(mesh, false);
  if (clip.lower === null && clip.upper === null) return hits;
  return hits.filter((hit) => !isWorldZClipped(hit.point.z, clip));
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
