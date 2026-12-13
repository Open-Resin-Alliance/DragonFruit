import * as THREE from 'three';
import { getOrBuildAdjacencyMap, type ClientAdjacencyMap } from '../brushes/meshAdjacency';
import { isEffectiveRegionVisible } from '../builder/painterSupportBuilder';
import { getTriangleCount } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import { computeMacroFaceEdgeMask, emitFaceLeavesScalar } from '../core/overlayTreeLeafEmitter';
import type { ColorSlot, ColorSlotIndex, IsolationState, PaintRegion } from '../core/types';
import { parseTransientStrokeSlotId } from '../state/topologyReconciler';

export interface FaceSlice { offset: number; bucket: number; usedVerts: number; }

/** 28 B/vert dirty-face bucketed arena (`position` 12 B + `normal` 12 B + normalized `aPackedStyle` 4 B). */
export interface OverlayBufferArena {
  geometry: THREE.BufferGeometry;
  capacity: number;
  posAttr: THREE.BufferAttribute;
  normalAttr: THREE.BufferAttribute;
  styleAttr: THREE.BufferAttribute;
  faceSlices: Map<number, FaceSlice>;
  freeLists: number[][];
  highWaterVerts: number;
  activeVertCount: number;
}

export interface SyncOverlayArenaParams {
  arena: OverlayBufferArena;
  baseGeometry: THREE.BufferGeometry;
  treeManager: OverlayTreeManager;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  activeRegionId: string | null;
  selectedRegionIds?: ReadonlySet<string>;
  isPainterActive: boolean;
  isolation: IsolationState;
  adjacencyMap?: ClientAdjacencyMap;
  forceFullRebuild?: boolean;
  dirtyFaces?: Iterable<number>;
}

const DEFAULT_RGB_U8: [number, number, number] = [0x38, 0xbd, 0xf8];
const MAX_UPDATE_RANGES = 64;

let scratchUv = new Float32Array(9 * 64);
let scratchEdge = new Uint8Array(64);
const scratchRegion: string[] = [];

function ensureLeafScratch(leafCount: number): void {
  if (leafCount <= scratchEdge.length) return;
  let nextCap = scratchEdge.length * 2;
  while (nextCap < leafCount) nextCap *= 2;
  const nextUv = new Float32Array(nextCap * 9); nextUv.set(scratchUv); scratchUv = nextUv;
  const nextEdge = new Uint8Array(nextCap); nextEdge.set(scratchEdge); scratchEdge = nextEdge;
}

function parseHexToRgbU8(hexColor: string): [number, number, number] {
  const clean = hexColor.startsWith('#') ? hexColor.slice(1) : hexColor;
  if (clean.length !== 6) return DEFAULT_RGB_U8;
  const r = parseInt(clean.substring(0, 2), 16), g = parseInt(clean.substring(2, 4), 16), b = parseInt(clean.substring(4, 6), 16);
  return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? [r & 255, g & 255, b & 255] : DEFAULT_RGB_U8;
}

export function packStyleFlags(
  e0: 0 | 1, e1: 0 | 1, e2: 0 | 1, corner: 0 | 1 | 2,
  isActiveRoi: boolean, isBlocker: boolean, isDimmed: boolean,
): number {
  return (e0 & 1) | ((e1 & 1) << 1) | ((e2 & 1) << 2) | ((corner & 3) << 3)
    | (isActiveRoi ? 32 : 0) | (isBlocker ? 64 : 0) | (isDimmed ? 128 : 0);
}

export function unpackStyleFlags(byte: number): {
  e0: 0 | 1; e1: 0 | 1; e2: 0 | 1; corner: 0 | 1 | 2;
  isActiveRoi: boolean; isBlocker: boolean; isDimmed: boolean;
} {
  return {
    e0: (byte & 1) as 0 | 1, e1: ((byte >> 1) & 1) as 0 | 1, e2: ((byte >> 2) & 1) as 0 | 1,
    corner: ((byte >> 3) & 3) as 0 | 1 | 2,
    isActiveRoi: (byte & 32) !== 0, isBlocker: (byte & 64) !== 0, isDimmed: (byte & 128) !== 0,
  };
}

export function getBucketIndex(vertCount: number): number {
  if (vertCount <= 3) return 0;
  let bucket = 1, size = 12;
  while (size < vertCount) { size <<= 1; bucket++; }
  return bucket;
}

export const getBucketVertSize = (bucket: number): number => (bucket === 0 ? 3 : 6 << bucket);

export function createOverlayBufferArena(initialCapacity = 4096): OverlayBufferArena {
  const capacity = Math.max(3, initialCapacity), geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(new Float32Array(capacity * 3), 3); posAttr.setUsage(THREE.DynamicDrawUsage);
  const normalAttr = new THREE.BufferAttribute(new Float32Array(capacity * 3), 3); normalAttr.setUsage(THREE.DynamicDrawUsage);
  const styleAttr = new THREE.BufferAttribute(new Uint8Array(capacity * 4), 4, true); styleAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', posAttr); geometry.setAttribute('normal', normalAttr); geometry.setAttribute('aPackedStyle', styleAttr);
  geometry.setDrawRange(0, 0);
  return { geometry, capacity, posAttr, normalAttr, styleAttr, faceSlices: new Map(), freeLists: [], highWaterVerts: 0, activeVertCount: 0 };
}

export function ensureArenaCapacity(arena: OverlayBufferArena, minCapacity: number): boolean {
  if (arena.capacity >= minCapacity) return false;
  const nextCap = Math.max(arena.capacity * 2, minCapacity);
  const nextPos = new Float32Array(nextCap * 3); nextPos.set(arena.posAttr.array as Float32Array);
  const nextNorm = new Float32Array(nextCap * 3); nextNorm.set(arena.normalAttr.array as Float32Array);
  const nextStyle = new Uint8Array(nextCap * 4); nextStyle.set(arena.styleAttr.array as Uint8Array);
  arena.posAttr = new THREE.BufferAttribute(nextPos, 3); arena.posAttr.setUsage(THREE.DynamicDrawUsage);
  arena.normalAttr = new THREE.BufferAttribute(nextNorm, 3); arena.normalAttr.setUsage(THREE.DynamicDrawUsage);
  arena.styleAttr = new THREE.BufferAttribute(nextStyle, 4, true); arena.styleAttr.setUsage(THREE.DynamicDrawUsage);
  arena.geometry.setAttribute('position', arena.posAttr);
  arena.geometry.setAttribute('normal', arena.normalAttr);
  arena.geometry.setAttribute('aPackedStyle', arena.styleAttr);
  arena.capacity = nextCap;
  return true;
}

export function disposeOverlayBufferArena(arena: OverlayBufferArena | null): void {
  if (!arena) return;
  arena.geometry.dispose(); arena.faceSlices.clear(); arena.freeLists.length = 0; arena.highWaterVerts = 0; arena.activeVertCount = 0;
}

export function clearOverlayBufferArena(arena: OverlayBufferArena): void {
  const prevHigh = arena.highWaterVerts;
  arena.posAttr.clearUpdateRanges(); arena.normalAttr.clearUpdateRanges(); arena.styleAttr.clearUpdateRanges();
  if (prevHigh > 0) {
    zeroArenaVerts(arena, 0, prevHigh);
    addAllUpdateRanges(arena, 0, prevHigh);
    arena.posAttr.needsUpdate = true; arena.normalAttr.needsUpdate = true; arena.styleAttr.needsUpdate = true;
  }
  arena.faceSlices.clear(); arena.freeLists.length = 0; arena.highWaterVerts = 0; arena.activeVertCount = 0;
  arena.geometry.setDrawRange(0, 0);
}

function zeroArenaVerts(arena: OverlayBufferArena, startVert: number, countVert: number): void {
  if (countVert <= 0) return;
  (arena.posAttr.array as Float32Array).fill(0, startVert * 3, (startVert + countVert) * 3);
  (arena.styleAttr.array as Uint8Array).fill(0, startVert * 4, (startVert + countVert) * 4);
}

function writeTriToArena(
  pArr: Float32Array, nArr: Float32Array, sArr: Uint8Array, vertOffset: number,
  x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, x3: number, y3: number, z3: number,
  nx: number, ny: number, nz: number, rgb: [number, number, number], baseFlags: number,
): void {
  const po = vertOffset * 3, so = vertOffset * 4, r = rgb[0], g = rgb[1], b = rgb[2];
  pArr[po] = x1; pArr[po + 1] = y1; pArr[po + 2] = z1; pArr[po + 3] = x2; pArr[po + 4] = y2; pArr[po + 5] = z2; pArr[po + 6] = x3; pArr[po + 7] = y3; pArr[po + 8] = z3;
  nArr[po] = nx; nArr[po + 1] = ny; nArr[po + 2] = nz; nArr[po + 3] = nx; nArr[po + 4] = ny; nArr[po + 5] = nz; nArr[po + 6] = nx; nArr[po + 7] = ny; nArr[po + 8] = nz;
  sArr[so] = r; sArr[so + 1] = g; sArr[so + 2] = b; sArr[so + 3] = baseFlags;
  sArr[so + 4] = r; sArr[so + 5] = g; sArr[so + 6] = b; sArr[so + 7] = baseFlags | 8;
  sArr[so + 8] = r; sArr[so + 9] = g; sArr[so + 10] = b; sArr[so + 11] = baseFlags | 16;
}

function addAllUpdateRanges(arena: OverlayBufferArena, startVert: number, countVert: number): void {
  arena.posAttr.addUpdateRange(startVert * 3, countVert * 3);
  arena.normalAttr.addUpdateRange(startVert * 3, countVert * 3);
  arena.styleAttr.addUpdateRange(startVert * 4, countVert * 4);
}

function applyAttributeUpdateRanges(
  arena: OverlayBufferArena, spans: Array<{ start: number; end: number }>, fullUpload: boolean, minFullVerts = 0,
): void {
  arena.posAttr.clearUpdateRanges(); arena.normalAttr.clearUpdateRanges(); arena.styleAttr.clearUpdateRanges();
  if (fullUpload) {
    const uploadVerts = Math.max(arena.highWaterVerts, minFullVerts);
    if (uploadVerts > 0) {
      addAllUpdateRanges(arena, 0, uploadVerts);
      arena.posAttr.needsUpdate = true; arena.normalAttr.needsUpdate = true; arena.styleAttr.needsUpdate = true;
    }
    return;
  }
  if (spans.length === 0) return;
  spans.sort((a, b) => a.start - b.start);
  let mergedLen = 1;
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[mergedLen - 1], curr = spans[i];
    if (curr.start <= prev.end) { if (curr.end > prev.end) prev.end = curr.end; }
    else spans[mergedLen++] = curr;
  }
  if (mergedLen > MAX_UPDATE_RANGES) {
    addAllUpdateRanges(arena, spans[0].start, spans[mergedLen - 1].end - spans[0].start);
  } else {
    for (let i = 0; i < mergedLen; i++) addAllUpdateRanges(arena, spans[i].start, spans[i].end - spans[i].start);
  }
  arena.posAttr.needsUpdate = true; arena.normalAttr.needsUpdate = true; arena.styleAttr.needsUpdate = true;
}

export function syncOverlayBufferArena({
  arena, baseGeometry, treeManager, regions, slots, activeRegionId, selectedRegionIds, isPainterActive, isolation,
  adjacencyMap, forceFullRebuild = false, dirtyFaces,
}: SyncOverlayArenaParams): number {
  const posAttr = baseGeometry.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  const trees = treeManager.getTree().trees;
  const consumed = dirtyFaces === undefined ? treeManager.consumeDirtyFaces() : null;

  if (!posAttr || trees.size === 0) {
    clearOverlayBufferArena(arena);
    return 0;
  }

  const isFullRebuild = forceFullRebuild || Boolean(consumed?.fullRebuild) || (arena.faceSlices.size === 0 && trees.size > 0);
  const adj = adjacencyMap ?? getOrBuildAdjacencyMap(baseGeometry);
  const triCount = getTriangleCount(baseGeometry), vertCount = posAttr.count, srcIndex = baseGeometry.index?.array;

  const prevHighWater = isFullRebuild ? arena.highWaterVerts : 0;
  let facesToSync: Iterable<number>;
  if (isFullRebuild) {
    zeroArenaVerts(arena, 0, prevHighWater);
    arena.faceSlices.clear(); arena.freeLists.length = 0; arena.highWaterVerts = 0; arena.activeVertCount = 0;
    facesToSync = trees.keys();
  } else {
    const expanded = new Set<number>();
    const csrOffsets = adj.neighborOffsets, csrData = adj.neighborData;
    for (const f of dirtyFaces ?? consumed!.faces) {
      expanded.add(f);
      if (f >= 0 && f < adj.faceCount) {
        for (let j = csrOffsets[f], end = csrOffsets[f + 1]; j < end; j++) {
          const nb = csrData[j];
          if (trees.has(nb) || arena.faceSlices.has(nb)) expanded.add(nb);
        }
      }
    }
    if (expanded.size === 0) return arena.activeVertCount;
    facesToSync = expanded;
  }

  const regionById = new Map<string, PaintRegion>();
  for (let i = 0; i < regions.length; i++) regionById.set(regions[i].id, regions[i]);
  const slotById = new Map<number, ColorSlot>();
  for (let i = 0; i < slots.length; i++) slotById.set(slots[i].id, slots[i]);
  const styleCache = new Map<string, { rgb: [number, number, number]; isBlocker: boolean }>();

  const resolveSlotId = (regionId?: string): ColorSlotIndex | undefined => {
    if (!regionId || regionId === 'erase') return undefined;
    const reg = regionById.get(regionId);
    if (reg) return reg.slotId;
    const transient = parseTransientStrokeSlotId(regionId);
    return transient !== null ? transient : undefined;
  };
  const resolveKey = (rId?: string): string | undefined => {
    if (!rId || rId === 'erase') return undefined;
    const reg = regionById.get(rId);
    if (reg?.locked) return `roi:${reg.id}`;
    return `slot:${resolveSlotId(rId) ?? 1}`;
  };
  const isolateActive = isPainterActive && isolation.isIsolated && Boolean(isolation.isolatedRegionId);
  const isRegionSelected = (rId: string): boolean =>
    isPainterActive && ((activeRegionId !== null && rId === activeRegionId) || Boolean(selectedRegionIds?.has(rId)));

  const isRegionRendered = (regionId: string): boolean => {
    const reg = regionById.get(regionId);
    let vis = true;
    if (reg) vis = isEffectiveRegionVisible(reg, slots);
    else {
      const transient = parseTransientStrokeSlotId(regionId);
      if (transient !== null) vis = slotById.get(transient)?.visible !== false;
    }
    if (!vis) return false;
    if (isolateActive) {
      const matches = regionId === isolation.isolatedRegionId;
      return isolation.isInverted ? !matches : matches;
    }
    return true;
  };

  const getRegionStyle = (regionId: string) => {
    let cached = styleCache.get(regionId);
    if (!cached) {
      const slot = slotById.get(resolveSlotId(regionId) ?? 1);
      cached = { rgb: slot ? parseHexToRgbU8(slot.color) : DEFAULT_RGB_U8, isBlocker: Boolean(slot?.isBlocker) };
      styleCache.set(regionId, cached);
    }
    return cached;
  };

  const dirtySpans: Array<{ start: number; end: number }> = [];
  let didResize = false;

  const freeFaceSlice = (faceId: number, slice: FaceSlice): void => {
    zeroArenaVerts(arena, slice.offset, slice.usedVerts);
    if (!isFullRebuild) dirtySpans.push({ start: slice.offset, end: slice.offset + slice.usedVerts });
    (arena.freeLists[slice.bucket] ??= []).push(slice.offset);
    arena.activeVertCount -= slice.usedVerts;
    arena.faceSlices.delete(faceId);
  };

  const allocFaceSlice = (faceId: number, prevSlice: FaceSlice | undefined, neededVerts: number): number => {
    const bucket = getBucketIndex(neededVerts);
    if (prevSlice && prevSlice.bucket === bucket) {
      const prevUsed = prevSlice.usedVerts;
      if (neededVerts < prevUsed) zeroArenaVerts(arena, prevSlice.offset + neededVerts, prevUsed - neededVerts);
      arena.activeVertCount += neededVerts - prevUsed;
      prevSlice.usedVerts = neededVerts;
      if (!isFullRebuild) dirtySpans.push({ start: prevSlice.offset, end: prevSlice.offset + Math.max(neededVerts, prevUsed) });
      return prevSlice.offset;
    }
    if (prevSlice) freeFaceSlice(faceId, prevSlice);
    const bucketSize = getBucketVertSize(bucket);
    const list = arena.freeLists[bucket];
    let offset: number;
    let dirtyEnd: number;
    if (list && list.length > 0) {
      offset = list.pop()!;
      dirtyEnd = offset + neededVerts;
    } else {
      offset = arena.highWaterVerts;
      arena.highWaterVerts += bucketSize;
      if (ensureArenaCapacity(arena, arena.highWaterVerts)) didResize = true;
      zeroArenaVerts(arena, offset + neededVerts, bucketSize - neededVerts);
      dirtyEnd = offset + bucketSize;
    }
    arena.faceSlices.set(faceId, { offset, bucket, usedVerts: neededVerts });
    arena.activeVertCount += neededVerts;
    if (!isFullRebuild) dirtySpans.push({ start: offset, end: dirtyEnd });
    return offset;
  };

  const flatNormals = adj.flatNormals;
  for (const faceId of facesToSync) {
    const prevSlice = isFullRebuild ? undefined : arena.faceSlices.get(faceId);
    const root = faceId >= 0 && faceId < triCount ? trees.get(faceId) : undefined;
    if (!root) { if (prevSlice) freeFaceSlice(faceId, prevSlice); continue; }

    const base = faceId * 3;
    const vA = srcIndex ? srcIndex[base] : base, vB = srcIndex ? srcIndex[base + 1] : base + 1, vC = srcIndex ? srcIndex[base + 2] : base + 2;
    if (vA < 0 || vA >= vertCount || vB < 0 || vB >= vertCount || vC < 0 || vC >= vertCount) { if (prevSlice) freeFaceSlice(faceId, prevSlice); continue; }

    let nx = flatNormals[base], ny = flatNormals[base + 1], nz = flatNormals[base + 2];
    if (nx * nx + ny * ny + nz * nz <= 1e-18) { nx = 0; ny = 0; nz = 1; }
    const ax = posAttr.getX(vA), ay = posAttr.getY(vA), az = posAttr.getZ(vA);
    const bx = posAttr.getX(vB), by = posAttr.getY(vB), bz = posAttr.getZ(vB);
    const cx = posAttr.getX(vC), cy = posAttr.getY(vC), cz = posAttr.getZ(vC);

    if (!root.children && !root.leftChild && !root.rightChild) {
      const rId = root.regionId;
      if (!rId || rId === 'erase' || !isRegionRendered(rId)) { if (prevSlice) freeFaceSlice(faceId, prevSlice); continue; }
      const offset = allocFaceSlice(faceId, prevSlice, 3);
      const { rgb, isBlocker } = getRegionStyle(rId);
      const edgeMask = computeMacroFaceEdgeMask(faceId, rId, trees, adj, resolveKey);
      const baseFlags = (edgeMask & 7) | (isRegionSelected(rId) ? 32 : 0) | (isBlocker ? 64 : 0);
      writeTriToArena(
        arena.posAttr.array as Float32Array, arena.normalAttr.array as Float32Array, arena.styleAttr.array as Uint8Array,
        offset, ax, ay, az, bx, by, bz, cx, cy, cz, nx, ny, nz, rgb, baseFlags,
      );
      continue;
    }

    let leafCount = 0;
    emitFaceLeavesScalar(faceId, trees, adj, resolveKey, (au, av, aw, bu, bv, bw, cu, cv, cw, rId, edgeMask) => {
      if (!isRegionRendered(rId)) return;
      ensureLeafScratch(leafCount + 1);
      const uo = leafCount * 9;
      scratchUv[uo] = au; scratchUv[uo + 1] = av; scratchUv[uo + 2] = aw;
      scratchUv[uo + 3] = bu; scratchUv[uo + 4] = bv; scratchUv[uo + 5] = bw;
      scratchUv[uo + 6] = cu; scratchUv[uo + 7] = cv; scratchUv[uo + 8] = cw;
      scratchEdge[leafCount] = edgeMask;
      scratchRegion[leafCount++] = rId;
    });
    if (leafCount === 0) { if (prevSlice) freeFaceSlice(faceId, prevSlice); continue; }

    const offset = allocFaceSlice(faceId, prevSlice, leafCount * 3);
    const pArr = arena.posAttr.array as Float32Array;
    const nArr = arena.normalAttr.array as Float32Array;
    const sArr = arena.styleAttr.array as Uint8Array;
    for (let i = 0; i < leafCount; i++) {
      const rId = scratchRegion[i], { rgb, isBlocker } = getRegionStyle(rId), uo = i * 9;
      const baseFlags = (scratchEdge[i] & 7) | (isRegionSelected(rId) ? 32 : 0) | (isBlocker ? 64 : 0);
      const au = scratchUv[uo], av = scratchUv[uo + 1], aw = scratchUv[uo + 2];
      const bu = scratchUv[uo + 3], bv = scratchUv[uo + 4], bw = scratchUv[uo + 5];
      const cu = scratchUv[uo + 6], cv = scratchUv[uo + 7], cw = scratchUv[uo + 8];
      writeTriToArena(
        pArr, nArr, sArr, offset + i * 3,
        au * ax + av * bx + aw * cx, au * ay + av * by + aw * cy, au * az + av * bz + aw * cz,
        bu * ax + bv * bx + bw * cx, bu * ay + bv * by + bw * cy, bu * az + bv * bz + bw * cz,
        cu * ax + cv * bx + cw * cx, cu * ay + cv * by + cw * cy, cu * az + cv * bz + cw * cz,
        nx, ny, nz, rgb, baseFlags,
      );
    }
  }

  applyAttributeUpdateRanges(arena, dirtySpans, isFullRebuild || didResize, prevHighWater);
  if (arena.activeVertCount === 0) {
    arena.geometry.setDrawRange(0, 0);
    return 0;
  }
  arena.geometry.setDrawRange(0, arena.highWaterVerts);
  return arena.activeVertCount;
}
