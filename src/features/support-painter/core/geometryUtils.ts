import * as THREE from 'three';
import { modelGeometryOf } from '@/supports/autoSupport/meshStore';
import { getWorldScale } from '@/utils/coordinateTransform';
import type { BrushSettings } from './types';

const _sourceMeshProxyCache = new WeakMap<THREE.Mesh, THREE.Mesh>();

/**
 * Resolves the authoritative model geometry for a mesh (its own raycast/model
 * geometry when the mesh draws a separate display geometry, else `mesh.geometry`).
 */
export function resolvePainterGeometry(
  mesh: THREE.Mesh | null | undefined,
): THREE.BufferGeometry | undefined {
  if (!mesh) return undefined;
  return modelGeometryOf(mesh) ?? (mesh.geometry as THREE.BufferGeometry | undefined);
}

/**
 * Returns `mesh` when it already draws its authoritative model geometry, or a
 * cached detached proxy `THREE.Mesh(own)` synced to `mesh.matrixWorld` and
 * `mesh.userData` (preserving a stable `.uuid` for downstream caches).
 */
export function resolvePainterSourceMesh(mesh: THREE.Mesh): THREE.Mesh {
  const own = resolvePainterGeometry(mesh);
  if (!own || own === mesh.geometry) return mesh;
  let proxy = _sourceMeshProxyCache.get(mesh);
  if (!proxy) {
    proxy = new THREE.Mesh(own);
    _sourceMeshProxyCache.set(mesh, proxy);
  } else if (proxy.geometry !== own) {
    proxy.geometry = own;
  }
  mesh.updateWorldMatrix(true, false);
  proxy.matrix.copy(mesh.matrixWorld);
  proxy.matrix.decompose(proxy.position, proxy.quaternion, proxy.scale);
  proxy.matrixWorld.copy(mesh.matrixWorld);
  proxy.matrixAutoUpdate = false;
  proxy.userData = mesh.userData;
  return proxy;
}

/**
 * Lightweight O(1) topology/BVH stamp for detecting in-place geometry mutations
 * (deferred `computeBoundsTree()` index permutation, re-BVH, or buffer repair)
 * on the same `THREE.BufferGeometry` instance.
 */
export interface GeometryTopologyStamp {
  geometry: THREE.BufferGeometry;
  posArray: ArrayLike<number> | null;
  posVersion: number;
  idxArray: ArrayLike<number> | null;
  idxVersion: number;
  boundsTree: unknown;
}

export function captureGeometryTopologyStamp(
  geometry: THREE.BufferGeometry,
): GeometryTopologyStamp {
  const posAttr = geometry.getAttribute('position');
  const posData = posAttr && 'data' in posAttr ? posAttr.data : posAttr;
  const idx = geometry.index;
  return {
    geometry,
    posArray: posData ? posData.array : null,
    posVersion: posData ? posData.version : -1,
    idxArray: idx ? idx.array : null,
    idxVersion: idx ? idx.version : -1,
    boundsTree: (geometry as { boundsTree?: unknown }).boundsTree ?? null,
  };
}

export function matchesGeometryTopologyStamp(
  stamp: GeometryTopologyStamp | null | undefined,
  geometry: THREE.BufferGeometry | null | undefined,
): boolean {
  if (!stamp || !geometry || stamp.geometry !== geometry) return false;
  const posAttr = geometry.getAttribute('position');
  const posData = posAttr && 'data' in posAttr ? posAttr.data : posAttr;
  const idx = geometry.index;
  return (
    stamp.posArray === (posData ? posData.array : null) &&
    stamp.posVersion === (posData ? posData.version : -1) &&
    stamp.idxArray === (idx ? idx.array : null) &&
    stamp.idxVersion === (idx ? idx.version : -1) &&
    stamp.boundsTree === ((geometry as { boundsTree?: unknown }).boundsTree ?? null)
  );
}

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

/** Deterministic signature of SmartFill/ExtraFill brush parameters that govern flood output. */
export function formatSmartFillHoverSignature(
  b: Pick<
    BrushSettings,
    | 'shape'
    | 'smartFillMode'
    | 'dihedralAngleDeg'
    | 'overhangOnly'
    | 'overhangAngleDeg'
    | 'ridgeAngleDeg'
    | 'ridgeConvexity'
    | 'infillSlivers'
    | 'infillHoles'
    | 'useMacroNormals'
  >,
): string {
  const mode = b.shape === 'smartFill' ? 'planar' : b.smartFillMode;
  return [
    b.shape,
    mode,
    b.dihedralAngleDeg,
    b.overhangOnly ? 1 : 0,
    b.overhangAngleDeg,
    b.ridgeAngleDeg ?? 30,
    b.ridgeConvexity ?? 'convex',
    b.infillSlivers ? 1 : 0,
    b.infillHoles ? 1 : 0,
    b.useMacroNormals ? 1 : 0,
  ].join('|');
}
