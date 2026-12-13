import * as THREE from 'three';
import { getOrBuildAdjacencyMap, type ClientAdjacencyMap } from '../brushes/meshAdjacency';
import { isEffectiveRegionVisible } from '../builder/painterSupportBuilder';
import { getTriangleCount, getTriangleVertexIndices } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { ColorSlot, ColorSlotIndex, IsolationState, PaintRegion } from '../core/types';
import { parseTransientStrokeSlotId } from '../state/topologyReconciler';

export interface OverlayBufferPool {
  geometry: THREE.BufferGeometry;
  capacity: number;
  posAttr: THREE.BufferAttribute;
  normalAttr: THREE.BufferAttribute;
  colorAttr: THREE.BufferAttribute;
  baryAttr: THREE.BufferAttribute;
  boundAttr: THREE.BufferAttribute;
  activeAttr: THREE.BufferAttribute;
}

export interface HoverBufferPool {
  geometry: THREE.BufferGeometry;
  capacity: number;
  indexAttr: THREE.Uint32BufferAttribute;
  boundBaseGeometry: THREE.BufferGeometry | null;
}

export interface PopulateOverlayPoolParams {
  pool: OverlayBufferPool;
  baseGeometry: THREE.BufferGeometry;
  treeManager: OverlayTreeManager;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  activeRegionId: string | null;
  isPainterActive: boolean;
  isolation: IsolationState;
  adjacencyMap?: ClientAdjacencyMap;
}

const DEFAULT_RGB: [number, number, number] = [0.22, 0.74, 0.97];

function parseHexToRgb(hexColor: string): [number, number, number] {
  const clean = hexColor.replace('#', '');
  if (clean.length !== 6) return DEFAULT_RGB;
  const r = parseInt(clean.substring(0, 2), 16) / 255;
  const g = parseInt(clean.substring(2, 4), 16) / 255;
  const b = parseInt(clean.substring(4, 6), 16) / 255;
  return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? [r, g, b] : DEFAULT_RGB;
}

function makeDynamicAttr(length: number, itemSize: number): THREE.BufferAttribute {
  const attr = new THREE.BufferAttribute(new Float32Array(length * itemSize), itemSize);
  attr.setUsage(THREE.DynamicDrawUsage);
  return attr;
}

function resizeDynamicAttr(attr: THREE.BufferAttribute, newCapacity: number, itemSize: number): THREE.BufferAttribute {
  const nextArr = new Float32Array(newCapacity * itemSize);
  nextArr.set(attr.array as Float32Array);
  const nextAttr = new THREE.BufferAttribute(nextArr, itemSize);
  nextAttr.setUsage(THREE.DynamicDrawUsage);
  return nextAttr;
}

export function createOverlayBufferPool(initialCapacity = 4096): OverlayBufferPool {
  const capacity = Math.max(3, initialCapacity);
  const geometry = new THREE.BufferGeometry();
  const posAttr = makeDynamicAttr(capacity, 3);
  const normalAttr = makeDynamicAttr(capacity, 3);
  const colorAttr = makeDynamicAttr(capacity, 3);
  const baryAttr = makeDynamicAttr(capacity, 3);
  const boundAttr = makeDynamicAttr(capacity, 3);
  const activeAttr = makeDynamicAttr(capacity, 1);

  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('normal', normalAttr);
  geometry.setAttribute('color', colorAttr);
  geometry.setAttribute('aBarycentric', baryAttr);
  geometry.setAttribute('aBoundaryEdges', boundAttr);
  geometry.setAttribute('aIsActiveRoi', activeAttr);
  geometry.setDrawRange(0, 0);
  return { geometry, capacity, posAttr, normalAttr, colorAttr, baryAttr, boundAttr, activeAttr };
}

export function ensureOverlayCapacity(pool: OverlayBufferPool, minCapacity: number): void {
  if (pool.capacity >= minCapacity) return;
  const nextCap = Math.max(pool.capacity * 2, minCapacity);
  pool.posAttr = resizeDynamicAttr(pool.posAttr, nextCap, 3);
  pool.normalAttr = resizeDynamicAttr(pool.normalAttr, nextCap, 3);
  pool.colorAttr = resizeDynamicAttr(pool.colorAttr, nextCap, 3);
  pool.baryAttr = resizeDynamicAttr(pool.baryAttr, nextCap, 3);
  pool.boundAttr = resizeDynamicAttr(pool.boundAttr, nextCap, 3);
  pool.activeAttr = resizeDynamicAttr(pool.activeAttr, nextCap, 1);
  pool.geometry.setAttribute('position', pool.posAttr);
  pool.geometry.setAttribute('normal', pool.normalAttr);
  pool.geometry.setAttribute('color', pool.colorAttr);
  pool.geometry.setAttribute('aBarycentric', pool.baryAttr);
  pool.geometry.setAttribute('aBoundaryEdges', pool.boundAttr);
  pool.geometry.setAttribute('aIsActiveRoi', pool.activeAttr);
  pool.capacity = nextCap;
}

export function disposeOverlayBufferPool(pool: OverlayBufferPool | null): void {
  pool?.geometry.dispose();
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
  return { geometry, capacity, indexAttr, boundBaseGeometry: null };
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

  if (pool.boundBaseGeometry !== baseGeometry || pool.geometry.getAttribute('position') !== posAttr) {
    pool.geometry.setAttribute('position', posAttr);
    const normAttr = baseGeometry.getAttribute('normal');
    if (normAttr) pool.geometry.setAttribute('normal', normAttr);
    else pool.geometry.deleteAttribute('normal');
    pool.boundBaseGeometry = baseGeometry;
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
      const a = srcIndex[base];
      const b = srcIndex[base + 1];
      const c = srcIndex[base + 2];
      if (a < 0 || a >= vertLimit || b < 0 || b >= vertLimit || c < 0 || c >= vertLimit) continue;
      dst[idxCount++] = a;
      dst[idxCount++] = b;
      dst[idxCount++] = c;
    }
  } else {
    for (let i = 0; i < faceIds.length; i++) {
      const f = faceIds[i];
      if (f < 0 || f >= faceCount) continue;
      const a = f * 3;
      if (a + 2 >= vertLimit) continue;
      dst[idxCount++] = a;
      dst[idxCount++] = a + 1;
      dst[idxCount++] = a + 2;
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

export function populateOverlayPool({
  pool, baseGeometry, treeManager, regions, slots, activeRegionId, isPainterActive, isolation, adjacencyMap,
}: PopulateOverlayPoolParams): number {
  const posAttr = baseGeometry.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  const tree = treeManager.getTree().trees;
  if (!posAttr || tree.size === 0) {
    pool.geometry.setDrawRange(0, 0);
    return 0;
  }

  const adj = adjacencyMap ?? getOrBuildAdjacencyMap(baseGeometry);
  const triCount = getTriangleCount(baseGeometry);
  const vertCount = posAttr.count;

  const regionById = new Map<string, PaintRegion>();
  for (let i = 0; i < regions.length; i++) regionById.set(regions[i].id, regions[i]);

  const slotById = new Map<number, ColorSlot>();
  for (let i = 0; i < slots.length; i++) slotById.set(slots[i].id, slots[i]);

  const colorCache = new Map<string, [number, number, number]>();
  const resolveSlotId = (regionId?: string): ColorSlotIndex | undefined => {
    if (!regionId || regionId === 'erase') return undefined;
    const reg = regionById.get(regionId);
    if (reg) return reg.slotId;
    const transientSlot = parseTransientStrokeSlotId(regionId);
    return transientSlot !== null ? transientSlot : undefined;
  };
  const isRegionVisible = (regionId: string): boolean => {
    const reg = regionById.get(regionId);
    if (reg) return isEffectiveRegionVisible(reg, slots);
    const transientSlot = parseTransientStrokeSlotId(regionId);
    if (transientSlot !== null) return slotById.get(transientSlot)?.visible !== false;
    return true;
  };
  const getRegionRgb = (regionId: string): [number, number, number] => {
    const cached = colorCache.get(regionId);
    if (cached) return cached;
    const slotId = resolveSlotId(regionId);
    const slot = slotId !== undefined ? slotById.get(slotId) : undefined;
    const rgb = slot ? parseHexToRgb(slot.color) : DEFAULT_RGB;
    colorCache.set(regionId, rgb);
    return rgb;
  };
  const getSlotForRegion = (rId?: string) => (rId ? (resolveSlotId(rId) ?? 1) : undefined);
  const isolateActive = isPainterActive && isolation.isIsolated && Boolean(isolation.isolatedRegionId);

  let vertIdx = 0;
  let pArr = pool.posAttr.array as Float32Array;
  let nArr = pool.normalAttr.array as Float32Array;
  let cArr = pool.colorAttr.array as Float32Array;
  let bArr = pool.baryAttr.array as Float32Array;
  let boundArr = pool.boundAttr.array as Float32Array;
  let aArr = pool.activeAttr.array as Float32Array;

  for (const faceId of tree.keys()) {
    if (faceId < 0 || faceId >= triCount) continue;
    const [vA, vB, vC] = getTriangleVertexIndices(baseGeometry, faceId);
    if (vA < 0 || vA >= vertCount || vB < 0 || vB >= vertCount || vC < 0 || vC >= vertCount) continue;

    const leaves = treeManager.getLeafTriangles(faceId, adj, getSlotForRegion);
    if (leaves.length === 0) continue;

    const ax = posAttr.getX(vA), ay = posAttr.getY(vA), az = posAttr.getZ(vA);
    const bx = posAttr.getX(vB), by = posAttr.getY(vB), bz = posAttr.getZ(vB);
    const cx = posAttr.getX(vC), cy = posAttr.getY(vC), cz = posAttr.getZ(vC);

    for (let i = 0; i < leaves.length; i++) {
      const leaf = leaves[i];
      if (!isRegionVisible(leaf.regionId)) continue;
      if (isolateActive) {
        const matches = leaf.regionId === isolation.isolatedRegionId;
        if (isolation.isInverted ? matches : !matches) continue;
      }

      if (vertIdx + 3 > pool.capacity) {
        ensureOverlayCapacity(pool, vertIdx + 3);
        pArr = pool.posAttr.array as Float32Array;
        nArr = pool.normalAttr.array as Float32Array;
        cArr = pool.colorAttr.array as Float32Array;
        bArr = pool.baryAttr.array as Float32Array;
        boundArr = pool.boundAttr.array as Float32Array;
        aArr = pool.activeAttr.array as Float32Array;
      }

      const [r, g, b] = getRegionRgb(leaf.regionId);
      const isActive = isPainterActive && activeRegionId !== null && leaf.regionId === activeRegionId ? 1.0 : 0.0;
      const bFlags = leaf.boundaryEdges ?? [1, 1, 1];

      const x1 = leaf.uvA[0] * ax + leaf.uvA[1] * bx + leaf.uvA[2] * cx;
      const y1 = leaf.uvA[0] * ay + leaf.uvA[1] * by + leaf.uvA[2] * cy;
      const z1 = leaf.uvA[0] * az + leaf.uvA[1] * bz + leaf.uvA[2] * cz;
      const x2 = leaf.uvB[0] * ax + leaf.uvB[1] * bx + leaf.uvB[2] * cx;
      const y2 = leaf.uvB[0] * ay + leaf.uvB[1] * by + leaf.uvB[2] * cy;
      const z2 = leaf.uvB[0] * az + leaf.uvB[1] * bz + leaf.uvB[2] * cz;
      const x3 = leaf.uvC[0] * ax + leaf.uvC[1] * bx + leaf.uvC[2] * cx;
      const y3 = leaf.uvC[0] * ay + leaf.uvC[1] * by + leaf.uvC[2] * cy;
      const z3 = leaf.uvC[0] * az + leaf.uvC[1] * bz + leaf.uvC[2] * cz;

      const cbx = x3 - x2, cby = y3 - y2, cbz = z3 - z2;
      const abx = x1 - x2, aby = y1 - y2, abz = z1 - z2;
      const nx = cby * abz - cbz * aby, ny = cbz * abx - cbx * abz, nz = cbx * aby - cby * abx;
      const nlen = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      const normX = nx / nlen, normY = ny / nlen, normZ = nz / nlen;

      const writeVert = (vx: number, vy: number, vz: number, b0: number, b1: number, b2: number) => {
        const o = vertIdx * 3;
        pArr[o] = vx; pArr[o + 1] = vy; pArr[o + 2] = vz;
        nArr[o] = normX; nArr[o + 1] = normY; nArr[o + 2] = normZ;
        cArr[o] = r; cArr[o + 1] = g; cArr[o + 2] = b;
        bArr[o] = b0; bArr[o + 1] = b1; bArr[o + 2] = b2;
        boundArr[o] = bFlags[0]; boundArr[o + 1] = bFlags[1]; boundArr[o + 2] = bFlags[2];
        aArr[vertIdx] = isActive;
        vertIdx++;
      };

      writeVert(x1, y1, z1, 1, 0, 0);
      writeVert(x2, y2, z2, 0, 1, 0);
      writeVert(x3, y3, z3, 0, 0, 1);
    }
  }

  pool.geometry.setDrawRange(0, vertIdx);
  pool.posAttr.needsUpdate = true;
  pool.normalAttr.needsUpdate = true;
  pool.colorAttr.needsUpdate = true;
  pool.baryAttr.needsUpdate = true;
  pool.boundAttr.needsUpdate = true;
  pool.activeAttr.needsUpdate = true;
  return vertIdx;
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
  geom.setIndex(new THREE.Uint32BufferAttribute(tempIndices.slice(0, idxCount), 1));
  geom.setDrawRange(0, idxCount);
  return geom;
}
