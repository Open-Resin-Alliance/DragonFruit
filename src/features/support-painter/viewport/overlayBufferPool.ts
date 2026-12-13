import * as THREE from 'three';
import { getOrBuildAdjacencyMap, type ClientAdjacencyMap } from '../brushes/meshAdjacency';
import {
  captureGeometryTopologyStamp,
  getTriangleCount,
  matchesGeometryTopologyStamp,
  type GeometryTopologyStamp,
} from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { ColorSlot, IsolationState, PaintRegion } from '../core/types';
import {
  createOverlayBufferArena,
  disposeOverlayBufferArena,
  ensureArenaCapacity,
  syncOverlayBufferArena,
  type OverlayBufferArena,
} from './overlayBufferArena';

export type OverlayBufferPool = OverlayBufferArena;

export interface HoverBufferPool {
  geometry: THREE.BufferGeometry;
  capacity: number;
  indexAttr: THREE.Uint32BufferAttribute;
  boundBaseGeometry: THREE.BufferGeometry | null;
  boundStamp: GeometryTopologyStamp | null;
}

export interface PopulateOverlayPoolParams {
  pool: OverlayBufferPool;
  baseGeometry: THREE.BufferGeometry;
  treeManager: OverlayTreeManager;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  activeRegionId: string | null;
  selectedRegionIds?: ReadonlySet<string>;
  isPainterActive: boolean;
  isolation: IsolationState;
  adjacencyMap?: ClientAdjacencyMap;
}

export function createOverlayBufferPool(initialCapacity = 4096): OverlayBufferPool {
  return createOverlayBufferArena(initialCapacity);
}

export function ensureOverlayCapacity(pool: OverlayBufferPool, minCapacity: number): void {
  ensureArenaCapacity(pool, minCapacity);
}

export function disposeOverlayBufferPool(pool: OverlayBufferPool | null): void {
  disposeOverlayBufferArena(pool);
}

export function populateOverlayPool({
  pool, baseGeometry, treeManager, regions, slots, activeRegionId, selectedRegionIds, isPainterActive, isolation, adjacencyMap,
}: PopulateOverlayPoolParams): number {
  return syncOverlayBufferArena({
    arena: pool,
    baseGeometry,
    treeManager,
    regions,
    slots,
    activeRegionId,
    selectedRegionIds,
    isPainterActive,
    isolation,
    adjacencyMap,
    forceFullRebuild: true,
  });
}

/**
 * Safely disposes a geometry that borrows `position`/`normal` BufferAttributes from a base mesh.
 * Deletes shared attributes BEFORE `geom.dispose()` so Three.js never destroys the base mesh's GPU VBOs.
 */
export function disposeSharedPositionGeometry(geom: THREE.BufferGeometry | null | undefined): void {
  if (!geom) return;
  geom.deleteAttribute('position');
  geom.deleteAttribute('normal');
  geom.dispose();
}

export function createHoverBufferPool(initialCapacity = 3072): HoverBufferPool {
  const capacity = Math.max(3, initialCapacity);
  const geometry = new THREE.BufferGeometry();
  const indexAttr = new THREE.Uint32BufferAttribute(new Uint32Array(capacity), 1);
  indexAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setIndex(indexAttr);
  geometry.setDrawRange(0, 0);
  return { geometry, capacity, indexAttr, boundBaseGeometry: null, boundStamp: null };
}

export function ensureHoverCapacity(pool: HoverBufferPool, minCapacity: number): void {
  if (pool.capacity >= minCapacity) return;
  const nextCap = Math.max(pool.capacity * 2, minCapacity);
  const nextArr = new Uint32Array(nextCap);
  nextArr.set(pool.indexAttr.array as Uint32Array);
  const nextAttr = new THREE.Uint32BufferAttribute(nextArr, 1);
  nextAttr.setUsage(THREE.DynamicDrawUsage);
  pool.indexAttr = nextAttr;
  pool.geometry.setIndex(nextAttr);
  pool.capacity = nextCap;
}

export function disposeHoverBufferPool(pool: HoverBufferPool | null): void {
  if (!pool) return;
  disposeSharedPositionGeometry(pool.geometry);
  pool.boundBaseGeometry = null;
  pool.boundStamp = null;
}

export function populateHoverPool(
  pool: HoverBufferPool,
  baseGeometry: THREE.BufferGeometry,
  faceIds: readonly number[],
): number {
  const posAttr = baseGeometry.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  if (!posAttr || faceIds.length === 0) {
    pool.geometry.setDrawRange(0, 0);
    return 0;
  }

  if (
    pool.boundBaseGeometry !== baseGeometry ||
    !matchesGeometryTopologyStamp(pool.boundStamp, baseGeometry) ||
    pool.geometry.getAttribute('position') !== posAttr
  ) {
    pool.geometry.setAttribute('position', posAttr);
    const normAttr = baseGeometry.getAttribute('normal');
    if (normAttr) pool.geometry.setAttribute('normal', normAttr);
    else pool.geometry.deleteAttribute('normal');
    if (baseGeometry.boundingSphere) {
      pool.geometry.boundingSphere = baseGeometry.boundingSphere.clone();
    }
    if (baseGeometry.boundingBox) {
      pool.geometry.boundingBox = baseGeometry.boundingBox.clone();
    }
    pool.boundBaseGeometry = baseGeometry;
    pool.boundStamp = captureGeometryTopologyStamp(baseGeometry);
  }

  const faceCount = getTriangleCount(baseGeometry);
  const vertLimit = posAttr.count;
  ensureHoverCapacity(pool, faceIds.length * 3);

  const dst = pool.indexAttr.array as Uint32Array;
  const srcIndex = baseGeometry.index?.array;
  let idxCount = 0;

  if (srcIndex) {
    for (let i = 0; i < faceIds.length; i++) {
      const f = faceIds[i];
      if (f < 0 || f >= faceCount) continue;
      const base = f * 3;
      const a = srcIndex[base], b = srcIndex[base + 1], c = srcIndex[base + 2];
      if (a < 0 || a >= vertLimit || b < 0 || b >= vertLimit || c < 0 || c >= vertLimit) continue;
      dst[idxCount++] = a; dst[idxCount++] = b; dst[idxCount++] = c;
    }
  } else {
    for (let i = 0; i < faceIds.length; i++) {
      const f = faceIds[i];
      if (f < 0 || f >= faceCount) continue;
      const a = f * 3;
      if (a + 2 >= vertLimit) continue;
      dst[idxCount++] = a; dst[idxCount++] = a + 1; dst[idxCount++] = a + 2;
    }
  }

  pool.indexAttr.clearUpdateRanges();
  if (idxCount > 0) {
    pool.indexAttr.addUpdateRange(0, idxCount);
    pool.indexAttr.needsUpdate = true;
  }
  pool.geometry.setDrawRange(0, idxCount);
  return idxCount;
}

const _overhangNormalMat = new THREE.Matrix3();

export function buildOverhangMaskGeometry(
  baseGeometry: THREE.BufferGeometry,
  overhangAngleDeg: number,
  matrixWorld?: THREE.Matrix4,
  adjacencyMap?: ClientAdjacencyMap,
): THREE.BufferGeometry | null {
  const posAttr = baseGeometry.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  if (!posAttr) return null;

  const adj = adjacencyMap ?? getOrBuildAdjacencyMap(baseGeometry);
  const faceCount = adj.faceCount;
  const vertLimit = posAttr.count;
  if (faceCount === 0) return null;

  const negCosThreshold = -Math.cos(overhangAngleDeg * THREE.MathUtils.DEG2RAD);
  const flatNormals = adj.flatNormals;
  const srcIndex = baseGeometry.index?.array;
  const tempIndices = new Uint32Array(faceCount * 3);
  let idxCount = 0;

  if (matrixWorld) {
    _overhangNormalMat.getNormalMatrix(matrixWorld);
    const nm = _overhangNormalMat.elements;
    const m0 = nm[0], m1 = nm[1], m2 = nm[2];
    const m3 = nm[3], m4 = nm[4], m5 = nm[5];
    const m6 = nm[6], m7 = nm[7], m8 = nm[8];
    for (let f = 0; f < faceCount; f++) {
      const nb = f * 3;
      const nx = flatNormals[nb], ny = flatNormals[nb + 1], nz = flatNormals[nb + 2];
      const wx = m0 * nx + m3 * ny + m6 * nz;
      const wy = m1 * nx + m4 * ny + m7 * nz;
      const wz = m2 * nx + m5 * ny + m8 * nz;
      const lenSq = wx * wx + wy * wy + wz * wz;
      if (lenSq <= 1e-18) continue;
      if (wz <= negCosThreshold * Math.sqrt(lenSq) + 1e-6) {
        if (srcIndex) {
          const a = srcIndex[nb], b = srcIndex[nb + 1], c = srcIndex[nb + 2];
          if (a < 0 || a >= vertLimit || b < 0 || b >= vertLimit || c < 0 || c >= vertLimit) continue;
          tempIndices[idxCount++] = a; tempIndices[idxCount++] = b; tempIndices[idxCount++] = c;
        } else if (nb + 2 < vertLimit) {
          tempIndices[idxCount++] = nb; tempIndices[idxCount++] = nb + 1; tempIndices[idxCount++] = nb + 2;
        }
      }
    }
  } else {
    for (let f = 0; f < faceCount; f++) {
      const nb = f * 3;
      const nx = flatNormals[nb], ny = flatNormals[nb + 1], nz = flatNormals[nb + 2];
      if (nx * nx + ny * ny + nz * nz <= 1e-18) continue;
      if (nz <= negCosThreshold + 1e-6) {
        if (srcIndex) {
          const a = srcIndex[nb], b = srcIndex[nb + 1], c = srcIndex[nb + 2];
          if (a < 0 || a >= vertLimit || b < 0 || b >= vertLimit || c < 0 || c >= vertLimit) continue;
          tempIndices[idxCount++] = a; tempIndices[idxCount++] = b; tempIndices[idxCount++] = c;
        } else if (nb + 2 < vertLimit) {
          tempIndices[idxCount++] = nb; tempIndices[idxCount++] = nb + 1; tempIndices[idxCount++] = nb + 2;
        }
      }
    }
  }

  if (idxCount === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', posAttr);
  const normAttr = baseGeometry.getAttribute('normal');
  if (normAttr) geom.setAttribute('normal', normAttr);
  if (baseGeometry.boundingSphere) {
    geom.boundingSphere = baseGeometry.boundingSphere.clone();
  }
  if (baseGeometry.boundingBox) {
    geom.boundingBox = baseGeometry.boundingBox.clone();
  }
  geom.setIndex(new THREE.Uint32BufferAttribute(tempIndices.slice(0, idxCount), 1));
  geom.setDrawRange(0, idxCount);
  return geom;
}
