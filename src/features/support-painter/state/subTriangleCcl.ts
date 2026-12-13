import type * as THREE from 'three';
import type { ClientAdjacencyMap } from '../brushes/meshAdjacency';
import { getTriangleVertexIndices, resolvePainterGeometry } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import { classifyMacroEdgeSegment } from '../core/overlayTreeSubdivision';
import { collectRawLeaves } from '../core/overlayTreeUtils';
import type { BaryCoord, OverlayTreeNode, PaintRegion } from '../core/types';

const OVERLAP_EPS = 1e-5;
const LINE_CLUSTER_EPS = 1e-4;

class IntDisjointSet {
  private parent: Int32Array;
  private rank: Uint8Array;
  constructor(size: number) {
    this.parent = new Int32Array(size);
    this.rank = new Uint8Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }
  find(x: number): number {
    let r = x;
    while (this.parent[r] !== r) r = this.parent[r];
    let cur = x;
    while (cur !== r) { const next = this.parent[cur]; this.parent[cur] = r; cur = next; }
    return r;
  }
  union(a: number, b: number): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra] < this.rank[rb]) this.parent[ra] = rb;
    else if (this.rank[ra] > this.rank[rb]) this.parent[rb] = ra;
    else { this.parent[rb] = ra; this.rank[ra]++; }
  }
}

interface EdgeInterval { leafIdx: number; lo: number; hi: number; }
interface InternalSeg { theta: number; d: number; lo: number; hi: number; leafIdx: number; }

export interface CclLeafMeta {
  faceId: number;
  node: OverlayTreeNode;
  regionId: string;
  uvA?: BaryCoord;
  uvB?: BaryCoord;
  uvC?: BaryCoord;
}

export interface CclComponent {
  leafIndices: number[];
  faceIds: Set<number>;
  minFaceId: number;
  regionCounts: Map<string, number>;
}

function resolveFallbackNeighborEdge(
  geometry: THREE.BufferGeometry | undefined,
  faceA: number, eA: number, faceB: number,
): { eB: number; rev: boolean } | null {
  if (!geometry) return null;
  const vA = getTriangleVertexIndices(geometry, faceA);
  const vB = getTriangleVertexIndices(geometry, faceB);
  const a0 = vA[eA], a1 = vA[(eA + 1) % 3];
  for (let eB = 0; eB < 3; eB++) {
    const b0 = vB[eB], b1 = vB[(eB + 1) % 3];
    if (a0 === b0 && a1 === b1) return { eB, rev: false };
    if (a0 === b1 && a1 === b0) return { eB, rev: true };
  }
  return null;
}

function sweepIntraFaceSegments(segs: InternalSeg[], unionFn: (a: number, b: number) => void): void {
  if (segs.length < 2) return;
  segs.sort((a, b) => a.theta - b.theta);
  let i = 0;
  while (i < segs.length) {
    let j = i + 1;
    while (j < segs.length && segs[j].theta - segs[j - 1].theta <= LINE_CLUSTER_EPS) j++;
    if (j - i >= 2) {
      const dirSlice = segs.slice(i, j).sort((a, b) => a.d - b.d);
      let k = 0;
      while (k < dirSlice.length) {
        let m = k + 1;
        while (m < dirSlice.length && dirSlice[m].d - dirSlice[m - 1].d <= LINE_CLUSTER_EPS) m++;
        if (m - k >= 2) {
          const col = dirSlice.slice(k, m).sort((a, b) => a.lo - b.lo);
          let bestHi = col[0].hi;
          let bestLeaf = col[0].leafIdx;
          for (let p = 1; p < col.length; p++) {
            const s = col[p];
            if (s.lo + OVERLAP_EPS < bestHi) unionFn(bestLeaf, s.leafIdx);
            if (s.hi > bestHi) { bestHi = s.hi; bestLeaf = s.leafIdx; }
          }
        }
        k = m;
      }
    }
    i = j;
  }
}

function sweepCrossFaceIntervals(
  aList: readonly EdgeInterval[], bRaw: readonly EdgeInterval[], reversed: boolean, unionFn: (a: number, b: number) => void,
): void {
  if (aList.length === 0 || bRaw.length === 0) return;
  const bList: EdgeInterval[] = reversed
    ? bRaw.map((s) => ({ leafIdx: s.leafIdx, lo: 1 - s.hi, hi: 1 - s.lo })).sort((x, y) => x.lo - y.lo)
    : [...bRaw].sort((x, y) => x.lo - y.lo);
  let ia = 0, ib = 0;
  while (ia < aList.length && ib < bList.length) {
    const a = aList[ia], b = bList[ib];
    const lo = a.lo > b.lo ? a.lo : b.lo;
    const hi = a.hi < b.hi ? a.hi : b.hi;
    if (hi - lo > OVERLAP_EPS) unionFn(a.leafIdx, b.leafIdx);
    if (a.hi < b.hi) ia++;
    else ib++;
  }
}

/**
 * Runs edge-adjacent sub-triangle connected-component labeling (CCL) over `scopeFaces`
 * restricted to `targetRegionIds`, using an `O(1)` macro-face fast path, an `O(K log K)`
 * canonical-line intra-face sweep, and an asymmetric non-manifold cross-face guard.
 */
export function runSubTriangleCCL(
  scopeFaces: ReadonlySet<number>,
  targetRegionIds: ReadonlySet<string>,
  treeManager: OverlayTreeManager,
  adjacencyMap: ClientAdjacencyMap,
  geometry: THREE.BufferGeometry | undefined,
  lockedRegionIds?: ReadonlySet<string>,
): { leaves: CclLeafMeta[]; components: CclComponent[] } {
  const trees = treeManager.getTree().trees;
  const leaves: CclLeafMeta[] = [];
  const useDense = adjacencyMap.faceCount > 0 && scopeFaces.size * 16 >= adjacencyMap.faceCount;
  const denseMacro = useDense ? new Int32Array(adjacencyMap.faceCount).fill(-1) : null;
  const sparseMacro = useDense ? null : new Map<number, number>();
  const subMacroEdges = new Map<number, [EdgeInterval[], EdgeInterval[], EdgeInterval[]]>();
  const activeFaces: number[] = [];
  const intraWork: Array<{ faceId: number; segs: InternalSeg[] }> = [];

  const getMacroLeaf = (f: number): number => (denseMacro ? (f < denseMacro.length ? denseMacro[f] : -1) : (sparseMacro!.get(f) ?? -1));
  const isFaceActive = (f: number): boolean => getMacroLeaf(f) >= 0 || subMacroEdges.has(f);

  for (const faceId of scopeFaces) {
    const root = trees.get(faceId);
    if (!root) continue;
    if (!root.children && !root.leftChild && !root.rightChild) {
      if (!root.regionId || !targetRegionIds.has(root.regionId)) continue;
      const idx = leaves.length;
      leaves.push({ faceId, node: root, regionId: root.regionId });
      if (denseMacro && faceId < denseMacro.length) denseMacro[faceId] = idx;
      else sparseMacro!.set(faceId, idx);
      activeFaces.push(faceId);
      continue;
    }

    const raw = collectRawLeaves(root, targetRegionIds);
    if (raw.length === 0) continue;
    const edgeLists: [EdgeInterval[], EdgeInterval[], EdgeInterval[]] = [[], [], []];
    const internalSegs: InternalSeg[] = [];

    for (let r = 0; r < raw.length; r++) {
      const leaf = raw[r];
      const leafIdx = leaves.length;
      leaves.push({ faceId, node: leaf.node, regionId: leaf.node.regionId!, uvA: leaf.a, uvB: leaf.b, uvC: leaf.c });
      const verts: [BaryCoord, BaryCoord, BaryCoord] = [leaf.a, leaf.b, leaf.c];
      for (let e = 0; e < 3; e++) {
        const p = verts[e], q = verts[(e + 1) % 3];
        const macro = classifyMacroEdgeSegment(p, q);
        if (macro) {
          const lo = Math.min(macro[1], macro[2]), hi = Math.max(macro[1], macro[2]);
          if (hi - lo > OVERLAP_EPS) edgeLists[macro[0]].push({ leafIdx, lo, hi });
          continue;
        }
        const du = q[0] - p[0], dv = q[1] - p[1];
        const len = Math.hypot(du, dv);
        if (len < 1e-8) continue;
        let nx = -dv / len, ny = du / len;
        if (nx < -1e-9 || (Math.abs(nx) <= 1e-9 && ny < 0)) { nx = -nx; ny = -ny; }
        const d = nx * p[0] + ny * p[1];
        const tx = -ny, ty = nx;
        const t1 = tx * p[0] + ty * p[1], t2 = tx * q[0] + ty * q[1];
        const lo = Math.min(t1, t2), hi = Math.max(t1, t2);
        if (hi - lo > OVERLAP_EPS) internalSegs.push({ theta: Math.atan2(ny, nx), d, lo, hi, leafIdx });
      }
    }
    for (let e = 0; e < 3; e++) if (edgeLists[e].length > 1) edgeLists[e].sort((a, b) => a.lo - b.lo);
    subMacroEdges.set(faceId, edgeLists);
    activeFaces.push(faceId);
    if (internalSegs.length >= 2) intraWork.push({ faceId, segs: internalSegs });
  }

  if (leaves.length === 0) return { leaves, components: [] };
  const dsu = new IntDisjointSet(leaves.length);
  const hasLocked = Boolean(lockedRegionIds && lockedRegionIds.size > 0);
  const unionLeaves = hasLocked
    ? (a: number, b: number) => {
        const rA = leaves[a].regionId, rB = leaves[b].regionId;
        if ((lockedRegionIds!.has(rA) || lockedRegionIds!.has(rB)) && rA !== rB) return;
        dsu.union(a, b);
      }
    : (a: number, b: number) => dsu.union(a, b);
  for (let i = 0; i < intraWork.length; i++) sweepIntraFaceSegments(intraWork[i].segs, unionLeaves);

  const fNeighbors = adjacencyMap.faceEdgeNeighbors;
  const fNbEdges = adjacencyMap.faceNeighborEdges;
  const fReversed = adjacencyMap.faceEdgeReversed;
  const nonManifoldBridges = new Map<number, Array<{ face: number; edge: number; revToHost: boolean }>>();

  if (subMacroEdges.size === 0 && denseMacro) {
    // Pure O(1) macro-face fast path: zero closure/map lookups per edge
    const denseLen = denseMacro.length;
    const fnLen = fNeighbors.length;
    for (let i = 0; i < activeFaces.length; i++) {
      const faceA = activeFaces[i];
      const base = faceA * 3;
      if (base + 2 >= fnLen) continue;
      const mA = denseMacro[faceA];
      for (let eA = 0; eA < 3; eA++) {
        const idx = base + eA;
        const faceB = fNeighbors[idx];
        if (faceB < 0) continue;
        const eB = fNbEdges[idx];
        const bIdx = eB >= 0 && eB <= 2 ? faceB * 3 + eB : -1;
        const symmetric = bIdx >= 0 && bIdx < fnLen && fNeighbors[bIdx] === faceA;
        const mB = faceB < denseLen ? denseMacro[faceB] : -1;
        if (mB >= 0) {
          if (!symmetric || faceB > faceA) unionLeaves(mA, mB);
        } else if (!symmetric && bIdx >= 0) {
          let list = nonManifoldBridges.get(bIdx);
          if (!list) { list = []; nonManifoldBridges.set(bIdx, list); }
          list.push({ face: faceA, edge: eA, revToHost: fReversed[idx] === 1 });
          const hostNb = bIdx < fnLen ? fNeighbors[bIdx] : -1;
          if (hostNb >= 0 && hostNb !== faceA && hostNb < denseLen && denseMacro[hostNb] >= 0) {
            unionLeaves(mA, denseMacro[hostNb]);
          }
        }
      }
    }
    for (const group of nonManifoldBridges.values()) {
      const m0 = denseMacro[group[0].face];
      for (let k = 1; k < group.length; k++) unionLeaves(m0, denseMacro[group[k].face]);
    }
  } else {
    const connectFaceEdges = (faceA: number, eA: number, faceB: number, eB: number, rev: boolean) => {
      const mA = getMacroLeaf(faceA), mB = getMacroLeaf(faceB);
      if (mA >= 0 && mB >= 0) { unionLeaves(mA, mB); return; }
      if (mA >= 0) {
        const segsB = subMacroEdges.get(faceB)?.[eB];
        if (segsB) for (let k = 0; k < segsB.length; k++) unionLeaves(mA, segsB[k].leafIdx);
        return;
      }
      if (mB >= 0) {
        const segsA = subMacroEdges.get(faceA)?.[eA];
        if (segsA) for (let k = 0; k < segsA.length; k++) unionLeaves(mB, segsA[k].leafIdx);
        return;
      }
      const segsA = subMacroEdges.get(faceA)?.[eA];
      const segsB = subMacroEdges.get(faceB)?.[eB];
      if (segsA && segsB) sweepCrossFaceIntervals(segsA, segsB, rev, unionLeaves);
    };

    for (let i = 0; i < activeFaces.length; i++) {
      const faceA = activeFaces[i];
      const base = faceA * 3;
      if (base + 2 >= fNeighbors.length) continue;
      for (let eA = 0; eA < 3; eA++) {
        const idx = base + eA;
        const faceB = fNeighbors[idx];
        if (faceB < 0) continue;
        let eB = fNbEdges[idx];
        let rev = fReversed[idx] === 1;
        if (eB < 0 || eB > 2) {
          const fb = resolveFallbackNeighborEdge(geometry, faceA, eA, faceB);
          if (!fb) continue;
          eB = fb.eB;
          rev = fb.rev;
        }
        const bIdx = faceB * 3 + eB;
        const symmetric = bIdx < fNeighbors.length && fNeighbors[bIdx] === faceA;
        if (!isFaceActive(faceB)) {
          if (!symmetric) {
            let list = nonManifoldBridges.get(bIdx);
            if (!list) { list = []; nonManifoldBridges.set(bIdx, list); }
            list.push({ face: faceA, edge: eA, revToHost: rev });
            const hostNb = bIdx < fNeighbors.length ? fNeighbors[bIdx] : -1;
            if (hostNb >= 0 && hostNb !== faceA && isFaceActive(hostNb)) {
              const hostNbEdge = fNbEdges[bIdx];
              if (hostNbEdge >= 0 && hostNbEdge <= 2) {
                connectFaceEdges(faceA, eA, hostNb, hostNbEdge, rev !== (fReversed[bIdx] === 1));
              }
            }
          }
          continue;
        }
        if (symmetric && faceB < faceA) continue;
        connectFaceEdges(faceA, eA, faceB, eB, rev);
      }
    }

    for (const group of nonManifoldBridges.values()) {
      for (let k = 1; k < group.length; k++) {
        connectFaceEdges(group[0].face, group[0].edge, group[k].face, group[k].edge, group[0].revToHost !== group[k].revToHost);
      }
    }
  }

  const byRoot = new Map<number, CclComponent>();
  for (let i = 0; i < leaves.length; i++) {
    const root = dsu.find(i);
    const leaf = leaves[i];
    let comp = byRoot.get(root);
    if (!comp) {
      comp = { leafIndices: [], faceIds: new Set<number>(), minFaceId: leaf.faceId, regionCounts: new Map() };
      byRoot.set(root, comp);
    }
    comp.leafIndices.push(i);
    comp.faceIds.add(leaf.faceId);
    if (leaf.faceId < comp.minFaceId) comp.minFaceId = leaf.faceId;
    comp.regionCounts.set(leaf.regionId, (comp.regionCounts.get(leaf.regionId) ?? 0) + 1);
  }
  const components = Array.from(byRoot.values()).sort((a, b) =>
    (b.leafIndices.length - a.leafIndices.length) || (a.minFaceId - b.minFaceId),
  );
  return { leaves, components };
}

/** Computes world-space area, centroid, and bounding radius for a connected component. */
export function computeComponentMetrics(
  comp: CclComponent, leaves: readonly CclLeafMeta[], mesh: THREE.Mesh,
): Pick<PaintRegion, 'faceIds' | 'subTriangleCount' | 'surfaceAreaMm2' | 'worldCenter' | 'boundingRadiusMm' | 'minZ'> {
  const geom = resolvePainterGeometry(mesh);
  const posAttr = geom?.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  if (!geom || !posAttr) return { faceIds: comp.faceIds, subTriangleCount: comp.leafIndices.length, surfaceAreaMm2: 0, minZ: 0 };

  const idxAttr = geom.index;
  const idxArr = idxAttr?.array;
  const posArr = 'isInterleavedBufferAttribute' in posAttr && posAttr.isInterleavedBufferAttribute ? null : (posAttr.array as Float32Array);
  const vertLimit = posAttr.count;
  const e = mesh.matrixWorld.elements;
  const isIdent = e[0] === 1 && e[1] === 0 && e[2] === 0 && e[3] === 0 && e[4] === 0 && e[5] === 1 && e[6] === 0 && e[7] === 0 &&
    e[8] === 0 && e[9] === 0 && e[10] === 1 && e[11] === 0 && e[12] === 0 && e[13] === 0 && e[14] === 0 && e[15] === 1;
  let totalArea = 0, wCx = 0, wCy = 0, wCz = 0, rawCx = 0, rawCy = 0, rawCz = 0, validCount = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let i = 0; i < comp.leafIndices.length; i++) {
    const leaf = leaves[comp.leafIndices[i]];
    const base = leaf.faceId * 3;
    const i0 = idxArr ? idxArr[base] : base;
    const i1 = idxArr ? idxArr[base + 1] : base + 1;
    const i2 = idxArr ? idxArr[base + 2] : base + 2;
    if (i0 < 0 || i0 >= vertLimit || i1 < 0 || i1 >= vertLimit || i2 < 0 || i2 >= vertLimit) continue;

    let ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx0: number, cy0: number, cz0: number;
    if (posArr) {
      const o0 = i0 * 3, o1 = i1 * 3, o2 = i2 * 3;
      ax = posArr[o0]; ay = posArr[o0 + 1]; az = posArr[o0 + 2];
      bx = posArr[o1]; by = posArr[o1 + 1]; bz = posArr[o1 + 2];
      cx0 = posArr[o2]; cy0 = posArr[o2 + 1]; cz0 = posArr[o2 + 2];
    } else {
      ax = posAttr.getX(i0); ay = posAttr.getY(i0); az = posAttr.getZ(i0);
      bx = posAttr.getX(i1); by = posAttr.getY(i1); bz = posAttr.getZ(i1);
      cx0 = posAttr.getX(i2); cy0 = posAttr.getY(i2); cz0 = posAttr.getZ(i2);
    }
    if (!isIdent) {
      const wax = e[0] * ax + e[4] * ay + e[8] * az + e[12], way = e[1] * ax + e[5] * ay + e[9] * az + e[13], waz = e[2] * ax + e[6] * ay + e[10] * az + e[14];
      const wbx = e[0] * bx + e[4] * by + e[8] * bz + e[12], wby = e[1] * bx + e[5] * by + e[9] * bz + e[13], wbz = e[2] * bx + e[6] * by + e[10] * bz + e[14];
      const wcx = e[0] * cx0 + e[4] * cy0 + e[8] * cz0 + e[12], wcy = e[1] * cx0 + e[5] * cy0 + e[9] * cz0 + e[13], wcz = e[2] * cx0 + e[6] * cy0 + e[10] * cz0 + e[14];
      ax = wax; ay = way; az = waz; bx = wbx; by = wby; bz = wbz; cx0 = wcx; cy0 = wcy; cz0 = wcz;
    }

    let pAx = ax, pAy = ay, pAz = az, pBx = bx, pBy = by, pBz = bz, pCx = cx0, pCy = cy0, pCz = cz0;
    if (leaf.uvA && leaf.uvB && leaf.uvC) {
      const uA = leaf.uvA, uB = leaf.uvB, uC = leaf.uvC;
      pAx = ax * uA[0] + bx * uA[1] + cx0 * uA[2]; pAy = ay * uA[0] + by * uA[1] + cy0 * uA[2]; pAz = az * uA[0] + bz * uA[1] + cz0 * uA[2];
      pBx = ax * uB[0] + bx * uB[1] + cx0 * uB[2]; pBy = ay * uB[0] + by * uB[1] + cy0 * uB[2]; pBz = az * uB[0] + bz * uB[1] + cz0 * uB[2];
      pCx = ax * uC[0] + bx * uC[1] + cx0 * uC[2]; pCy = ay * uC[0] + by * uC[1] + cy0 * uC[2]; pCz = az * uC[0] + bz * uC[1] + cz0 * uC[2];
    }
    const e1x = pBx - pAx, e1y = pBy - pAy, e1z = pBz - pAz;
    const e2x = pCx - pAx, e2y = pCy - pAy, e2z = pCz - pAz;
    const kx = e1y * e2z - e1z * e2y, ky = e1z * e2x - e1x * e2z, kz = e1x * e2y - e1y * e2x;
    const area = 0.5 * Math.hypot(kx, ky, kz);
    const mx = (pAx + pBx + pCx) / 3, my = (pAy + pBy + pCy) / 3, mz = (pAz + pBz + pCz) / 3;
    if (Number.isFinite(area) && area > 0) { totalArea += area; wCx += mx * area; wCy += my * area; wCz += mz * area; }
    rawCx += mx; rawCy += my; rawCz += mz; validCount++;
    if (pAx < minX) minX = pAx; if (pAy < minY) minY = pAy; if (pAz < minZ) minZ = pAz;
    if (pAx > maxX) maxX = pAx; if (pAy > maxY) maxY = pAy; if (pAz > maxZ) maxZ = pAz;
    if (pBx < minX) minX = pBx; if (pBy < minY) minY = pBy; if (pBz < minZ) minZ = pBz;
    if (pBx > maxX) maxX = pBx; if (pBy > maxY) maxY = pBy; if (pBz > maxZ) maxZ = pBz;
    if (pCx < minX) minX = pCx; if (pCy < minY) minY = pCy; if (pCz < minZ) minZ = pCz;
    if (pCx > maxX) maxX = pCx; if (pCy > maxY) maxY = pCy; if (pCz > maxZ) maxZ = pCz;
  }
  const center: [number, number, number] = totalArea > 0
    ? [wCx / totalArea, wCy / totalArea, wCz / totalArea]
    : validCount > 0 ? [rawCx / validCount, rawCy / validCount, rawCz / validCount] : [0, 0, 0];
  const boundingRadiusMm = validCount > 0 ? 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) : 0;
  const resolvedMinZ = validCount > 0 && Number.isFinite(minZ) ? minZ : 0;
  return { faceIds: comp.faceIds, subTriangleCount: comp.leafIndices.length, surfaceAreaMm2: totalArea, worldCenter: center, boundingRadiusMm, minZ: resolvedMinZ };
}
