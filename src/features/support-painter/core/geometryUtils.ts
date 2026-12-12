import * as THREE from 'three';
import { getWorldScale } from '@/utils/coordinateTransform';

const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _edgeAB = new THREE.Vector3();
const _edgeAC = new THREE.Vector3();

/**
 * Returns the number of triangles in a BufferGeometry, supporting both
 * indexed (`geometry.index !== null`) and non-indexed (`geometry.index === null`) buffers.
 */
export function getTriangleCount(geometry: THREE.BufferGeometry): number {
  const pos = geometry.getAttribute('position');
  if (!pos) return 0;
  return geometry.index
    ? Math.floor(geometry.index.count / 3)
    : Math.floor(pos.count / 3);
}

/**
 * Returns the three vertex attribute indices `[i0, i1, i2]` for triangle `faceId`.
 * Callers must guard `faceId >= 0 && faceId < getTriangleCount(geometry)` and `i0, i1, i2 < pos.count`.
 */
export function getTriangleVertexIndices(
  geometry: THREE.BufferGeometry,
  faceId: number,
): [number, number, number] {
  const idx = geometry.index;
  const base = faceId * 3;
  if (idx) {
    return [idx.getX(base), idx.getX(base + 1), idx.getX(base + 2)];
  }
  return [base, base + 1, base + 2];
}

/**
 * Populates `outA`, `outB`, `outC` with the local-space vertex positions of triangle `faceId`.
 * Returns `false` if `faceId` or any resolved vertex index is out of bounds.
 */
export function getTriangleVertices(
  geometry: THREE.BufferGeometry,
  faceId: number,
  outA: THREE.Vector3,
  outB: THREE.Vector3,
  outC: THREE.Vector3,
): boolean {
  const pos = geometry.getAttribute('position');
  if (!pos) return false;
  const triCount = getTriangleCount(geometry);
  if (faceId < 0 || faceId >= triCount) return false;

  const [i0, i1, i2] = getTriangleVertexIndices(geometry, faceId);
  if (
    i0 < 0 || i0 >= pos.count ||
    i1 < 0 || i1 >= pos.count ||
    i2 < 0 || i2 >= pos.count
  ) {
    return false;
  }

  outA.fromBufferAttribute(pos, i0);
  outB.fromBufferAttribute(pos, i1);
  outC.fromBufferAttribute(pos, i2);
  return true;
}

/**
 * Computes the unit local-space geometric face normal `(vB - vA) x (vC - vA)` for triangle `faceId`.
 * Returns `null` if `faceId` is out of bounds or the triangle is degenerate (zero area).
 */
export function computeTriangleFaceNormal(
  geometry: THREE.BufferGeometry,
  faceId: number,
  outNormal: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 | null {
  if (!getTriangleVertices(geometry, faceId, _vA, _vB, _vC)) {
    outNormal.set(0, 0, 0);
    return null;
  }

  _edgeAB.subVectors(_vB, _vA);
  _edgeAC.subVectors(_vC, _vA);
  outNormal.crossVectors(_edgeAB, _edgeAC);

  const lenSq = outNormal.lengthSq();
  if (!Number.isFinite(lenSq) || lenSq <= 1e-18) {
    outNormal.set(0, 0, 0);
    return null;
  }

  return outNormal.multiplyScalar(1 / Math.sqrt(lenSq));
}

/**
 * Computes printed millimetres per local mesh unit from `object.matrixWorld`.
 * Uses the geometric mean scale `cbrt(|sx * sy * sz|)` so non-uniformly scaled
 * or rotated meshes convert brush radii accurately between world mm and local units.
 */
export function mmPerMeshUnit(object: THREE.Object3D): number {
  return getWorldScale(object.matrixWorld);
}
