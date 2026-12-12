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
  posAttr: THREE.BufferAttribute;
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

export function createHoverBufferPool(initialCapacity = 3072): HoverBufferPool {
  const capacity = Math.max(3, initialCapacity);
  const geometry = new THREE.BufferGeometry();
  const posAttr = makeDynamicAttr(capacity, 3);
  geometry.setAttribute('position', posAttr);
  geometry.setDrawRange(0, 0);
  return { geometry, capacity, posAttr };
}

export function ensureHoverCapacity(pool: HoverBufferPool, minCapacity: number): void {
  if (pool.capacity >= minCapacity) return;
  const nextCap = Math.max(pool.capacity * 2, minCapacity);
  pool.posAttr = resizeDynamicAttr(pool.posAttr, nextCap, 3);
  pool.geometry.setAttribute('position', pool.posAttr);
  pool.capacity = nextCap;
}

export function disposeHoverBufferPool(pool: HoverBufferPool | null): void {
  pool?.geometry.dispose();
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

  const faceCount = getTriangleCount(baseGeometry);
  const vertLimit = posAttr.count;
  ensureHoverCapacity(pool, faceIds.length * 3);

  const pArr = pool.posAttr.array as Float32Array;
  let vertCount = 0;

  for (let i = 0; i < faceIds.length; i++) {
    const f = faceIds[i];
    if (f < 0 || f >= faceCount) continue;
    const [idxA, idxB, idxC] = getTriangleVertexIndices(baseGeometry, f);
    if (idxA < 0 || idxA >= vertLimit || idxB < 0 || idxB >= vertLimit || idxC < 0 || idxC >= vertLimit) continue;

    const o = vertCount * 3;
    pArr[o] = posAttr.getX(idxA); pArr[o + 1] = posAttr.getY(idxA); pArr[o + 2] = posAttr.getZ(idxA);
    pArr[o + 3] = posAttr.getX(idxB); pArr[o + 4] = posAttr.getY(idxB); pArr[o + 5] = posAttr.getZ(idxB);
    pArr[o + 6] = posAttr.getX(idxC); pArr[o + 7] = posAttr.getY(idxC); pArr[o + 8] = posAttr.getZ(idxC);
    vertCount += 3;
  }

  pool.geometry.setDrawRange(0, vertCount);
  pool.posAttr.needsUpdate = true;
  return vertCount;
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

export function buildOverhangMaskGeometry(
  baseGeometry: THREE.BufferGeometry,
  overhangAngleDeg: number,
  matrixWorld?: THREE.Matrix4,
): THREE.BufferGeometry | null {
  const posAttr = baseGeometry.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  if (!posAttr) return null;

  const faceCount = getTriangleCount(baseGeometry);
  const vertCount = posAttr.count;
  const normalMatrix = new THREE.Matrix3();
  if (matrixWorld) normalMatrix.getNormalMatrix(matrixWorld);
  else normalMatrix.identity();

  const positions: number[] = [];
  const downVector = new THREE.Vector3(0, 0, -1);
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  const normal = new THREE.Vector3(), worldNormal = new THREE.Vector3();

  for (let f = 0; f < faceCount; f++) {
    const [idxA, idxB, idxC] = getTriangleVertexIndices(baseGeometry, f);
    if (idxA < 0 || idxA >= vertCount || idxB < 0 || idxB >= vertCount || idxC < 0 || idxC >= vertCount) continue;
    vA.fromBufferAttribute(posAttr, idxA);
    vB.fromBufferAttribute(posAttr, idxB);
    vC.fromBufferAttribute(posAttr, idxC);
    e1.subVectors(vB, vA);
    e2.subVectors(vC, vA);
    normal.crossVectors(e1, e2);
    if (normal.lengthSq() <= 1e-18) continue;
    worldNormal.copy(normal.normalize()).applyMatrix3(normalMatrix).normalize();

    if (worldNormal.angleTo(downVector) * THREE.MathUtils.RAD2DEG <= overhangAngleDeg) {
      positions.push(vA.x, vA.y, vA.z, vB.x, vB.y, vB.z, vC.x, vC.y, vC.z);
    }
  }

  if (positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  return geom;
}
