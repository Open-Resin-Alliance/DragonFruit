import * as THREE from 'three';
import {
  BARY_EPS,
  classifyMacroEdgeSegment,
  evalBaryPoint,
  getChildTriangleSpecs,
  pickLeafRegionInNode,
  ROOT_A,
  ROOT_B,
  ROOT_C,
} from './overlayTreeSubdivision';
import type { BaryCoord, BoundaryEdgeFlags, EdgeAdjacencyLookup, OverlayTreeNode, SubTriangleLeaf } from './types';

function minSubBaryScalar(
  pu: number, pv: number,
  au: number, av: number, bu: number, bv: number, cu: number, cv: number,
): number {
  const v0x = bu - au, v0y = bv - av, v1x = cu - au, v1y = cv - av;
  const det = v0x * v1y - v1x * v0y;
  if (Math.abs(det) < 1e-12) return -Infinity;
  const invDet = 1 / det, v2x = pu - au, v2y = pv - av;
  const beta = (v2x * v1y - v1x * v2y) * invDet;
  const gamma = (v0x * v2y - v2x * v0y) * invDet;
  const alpha = 1 - beta - gamma;
  return alpha < beta ? (alpha < gamma ? alpha : gamma) : (beta < gamma ? beta : gamma);
}

/** Zero-allocation scalar descent picking the leaf `regionId` at barycentric `(u, v, w)`. */
export function pickLeafRegionScalar(root: OverlayTreeNode, u: number, v: number, w: number): string | null {
  let qu = u > 0 ? u : 0, qv = v > 0 ? v : 0;
  const sum = qu + qv + (w > 0 ? w : 0);
  if (sum > 1e-6) { qu /= sum; qv /= sum; } else { qu = 1 / 3; qv = 1 / 3; }

  let node = root;
  let au = 1, av = 0, bu = 0, bv = 1, cu = 0, cv = 0;

  while (true) {
    const kids = node.children;
    if (kids && kids.length === 4) {
      const m01u = 0.5 * (au + bu), m01v = 0.5 * (av + bv);
      const m12u = 0.5 * (bu + cu), m12v = 0.5 * (bv + cv);
      const m20u = 0.5 * (cu + au), m20v = 0.5 * (cv + av);
      const v0x = bu - au, v0y = bv - av, v1x = cu - au, v1y = cv - av;
      const det = v0x * v1y - v1x * v0y;
      const invDet = Math.abs(det) >= 1e-12 ? 1 / det : 0;
      const beta = ((qu - au) * v1y - v1x * (qv - av)) * invDet;
      const gamma = (v0x * (qv - av) - (qu - au) * v0y) * invDet;
      const alpha = 1 - beta - gamma;
      if (alpha >= 0.5 && alpha >= beta && alpha >= gamma) { bu = m01u; bv = m01v; cu = m20u; cv = m20v; node = kids[0]; }
      else if (beta >= 0.5 && beta >= gamma) { au = m01u; av = m01v; cu = m12u; cv = m12v; node = kids[1]; }
      else if (gamma >= 0.5) { au = m20u; av = m20v; bu = m12u; bv = m12v; node = kids[2]; }
      else { au = m01u; av = m01v; bu = m12u; bv = m12v; cu = m20u; cv = m20v; node = kids[3]; }
      continue;
    }
    if ((kids && kids.length === 2) || (node.leftChild && node.rightChild)) {
      const left = kids ? kids[0] : node.leftChild!, right = kids ? kids[1] : node.rightChild!;
      const edge: 0 | 1 | 2 = kids
        ? (node.splitEdge ?? (node.splitEdges ? (node.splitEdges[0] ? 0 : node.splitEdges[1] ? 1 : 2) : 0))
        : (node.splitEdge ?? 0);
      const r = kids ? 0.5 : (node.splitRatio ?? 0.5), s = 1 - r;
      if (edge === 0) {
        const mu = au * s + bu * r, mv = av * s + bv * r;
        if (minSubBaryScalar(qu, qv, au, av, mu, mv, cu, cv) >= minSubBaryScalar(qu, qv, mu, mv, bu, bv, cu, cv)) {
          bu = mu; bv = mv; node = left;
        } else { au = mu; av = mv; node = right; }
      } else if (edge === 1) {
        const mu = bu * s + cu * r, mv = bv * s + cv * r;
        if (minSubBaryScalar(qu, qv, au, av, bu, bv, mu, mv) >= minSubBaryScalar(qu, qv, au, av, mu, mv, cu, cv)) {
          cu = mu; cv = mv; node = left;
        } else { bu = mu; bv = mv; node = right; }
      } else {
        const mu = cu * s + au * r, mv = cv * s + av * r;
        if (minSubBaryScalar(qu, qv, au, av, bu, bv, mu, mv) >= minSubBaryScalar(qu, qv, mu, mv, bu, bv, cu, cv)) {
          cu = mu; cv = mv; node = left;
        } else { au = mu; av = mv; node = right; }
      }
      continue;
    }
    if (kids && kids.length === 3) {
      const edges = node.splitEdges ?? [true, true, false];
      const m01u = 0.5 * (au + bu), m01v = 0.5 * (av + bv);
      const m12u = 0.5 * (bu + cu), m12v = 0.5 * (bv + cv);
      const m20u = 0.5 * (cu + au), m20v = 0.5 * (cv + av);
      const a0u = au, a0v = av;
      let b0u = m01u, b0v = m01v, c0u = m20u, c0v = m20v;
      let a1u = m01u, a1v = m01v, b1u = bu, b1v = bv, c1u = cu, c1v = cv;
      let a2u = m20u, a2v = m20v, b2u = m01u, b2v = m01v, c2u = cu, c2v = cv;
      if (edges[0] && edges[1]) {
        c0u = m12u; c0v = m12v; c1u = m12u; c1v = m12v; a2u = au; a2v = av; b2u = m12u; b2v = m12v;
      } else if (edges[1] && edges[2]) {
        b0u = bu; b0v = bv; c0u = m12u; c0v = m12v;
        a1u = m12u; a1v = m12v; b1u = cu; b1v = cv; c1u = m20u; c1v = m20v;
        a2u = au; a2v = av; b2u = m12u; b2v = m12v; c2u = m20u; c2v = m20v;
      }
      const m0 = minSubBaryScalar(qu, qv, a0u, a0v, b0u, b0v, c0u, c0v);
      const m1 = minSubBaryScalar(qu, qv, a1u, a1v, b1u, b1v, c1u, c1v);
      const m2 = minSubBaryScalar(qu, qv, a2u, a2v, b2u, b2v, c2u, c2v);
      if (m0 >= m1 && m0 >= m2) { au = a0u; av = a0v; bu = b0u; bv = b0v; cu = c0u; cv = c0v; node = kids[0]; }
      else if (m1 >= m2) { au = a1u; av = a1v; bu = b1u; bv = b1v; cu = c1u; cv = c1v; node = kids[1]; }
      else { au = a2u; av = a2v; bu = b2u; bv = b2v; cu = c2u; cv = c2v; node = kids[2]; }
      continue;
    }
    return node.regionId && node.regionId !== 'erase' ? node.regionId : null;
  }
}

/** O(1) macro-leaf seam bitmask (bits 0..2) with zero recursive descents when neighbors are macro/unpainted. */
export function computeMacroFaceEdgeMask(
  faceId: number,
  regionId: string,
  trees: Map<number, OverlayTreeNode>,
  adjacencyMap: EdgeAdjacencyLookup | undefined,
  resolveKey: (rId?: string) => string | number | undefined,
): number {
  if (!adjacencyMap || faceId * 3 + 2 >= adjacencyMap.faceEdgeNeighbors.length) return 7;
  const currentKey = resolveKey(regionId);
  const neighbors = adjacencyMap.faceEdgeNeighbors;
  const neighborEdges = adjacencyMap.faceNeighborEdges;
  let mask = 0;

  for (let e = 0; e < 3; e++) {
    const idx = faceId * 3 + e;
    const nFace = neighbors[idx];
    const nRoot = nFace >= 0 ? trees.get(nFace) : undefined;
    if (!nRoot) { mask |= 1 << e; continue; }
    if (!nRoot.children && !nRoot.leftChild && !nRoot.rightChild) {
      if (resolveKey(nRoot.regionId) !== currentKey) mask |= 1 << e;
      continue;
    }
    const nEdge = neighborEdges[idx];
    const uN = nEdge === 0 || nEdge === 2 ? 0.5 : 0;
    const vN = nEdge === 0 || nEdge === 1 ? 0.5 : 0;
    const wN = nEdge === 1 || nEdge === 2 ? 0.5 : 0;
    const eps = 1e-4;
    const oneMinusEps = 1 - eps;
    const nRegion = pickLeafRegionScalar(nRoot, oneMinusEps * uN + eps / 3, oneMinusEps * vN + eps / 3, oneMinusEps * wN + eps / 3);
    if (resolveKey(nRegion ?? undefined) !== currentKey) mask |= 1 << e;
  }
  return mask;
}

export type ScalarLeafVisitor = (
  au: number, av: number, aw: number,
  bu: number, bv: number, bw: number,
  cu: number, cv: number, cw: number,
  regionId: string,
  edgeMask: number,
) => void;

/** Zero-allocation scalar leaf emitter for both macro leaves (O(1) fast path) and subdivided quadtrees. */
export function emitFaceLeavesScalar(
  faceId: number,
  trees: Map<number, OverlayTreeNode>,
  adjacencyMap: EdgeAdjacencyLookup | undefined,
  resolveKey: (rId?: string) => string | number | undefined,
  onLeaf: ScalarLeafVisitor,
): void {
  const root = trees.get(faceId);
  if (!root) return;
  if (!root.children && !root.leftChild && !root.rightChild) {
    if (!root.regionId || root.regionId === 'erase') return;
    onLeaf(1, 0, 0, 0, 1, 0, 0, 0, 1, root.regionId, computeMacroFaceEdgeMask(faceId, root.regionId, trees, adjacencyMap, resolveKey));
    return;
  }

  const edgeFlag = (
    p0: number, p1: number, p2: number, q0: number, q1: number, q2: number,
    o0: number, o1: number, o2: number, currentKey: string | number | undefined,
  ): 0 | 1 => {
    let macroEdge = -1, t0 = 0, t1 = 0;
    if (p2 < BARY_EPS && q2 < BARY_EPS) { macroEdge = 0; t0 = p1; t1 = q1; }
    else if (p0 < BARY_EPS && q0 < BARY_EPS) { macroEdge = 1; t0 = p2; t1 = q2; }
    else if (p1 < BARY_EPS && q1 < BARY_EPS) { macroEdge = 2; t0 = p0; t1 = q0; }

    if (macroEdge >= 0) {
      const idx = faceId * 3 + macroEdge;
      if (!adjacencyMap || idx >= adjacencyMap.faceEdgeNeighbors.length) return 1;
      const nFace = adjacencyMap.faceEdgeNeighbors[idx];
      const nRoot = nFace >= 0 ? trees.get(nFace) : undefined;
      if (!nRoot) return 1;
      if (!nRoot.children && !nRoot.leftChild && !nRoot.rightChild) return resolveKey(nRoot.regionId) === currentKey ? 0 : 1;
      const nEdge = adjacencyMap.faceNeighborEdges[idx];
      const tLocal = 0.5 * (t0 + t1);
      const tN = adjacencyMap.faceEdgeReversed[idx] === 1 ? 1 - tLocal : tLocal;
      const dt = Math.abs(t1 - t0);
      const eps = Math.min(1e-4, 0.05 * Math.max(dt, 1e-6));
      const oneMinusEps = 1 - eps;
      const uN = nEdge === 0 ? 1 - tN : nEdge === 2 ? tN : 0;
      const vN = nEdge === 0 ? tN : nEdge === 1 ? 1 - tN : 0;
      const wN = nEdge === 1 ? tN : nEdge === 2 ? 1 - tN : 0;
      const nReg = pickLeafRegionScalar(nRoot, oneMinusEps * uN + eps / 3, oneMinusEps * vN + eps / 3, oneMinusEps * wN + eps / 3);
      return resolveKey(nReg ?? undefined) === currentKey ? 0 : 1;
    }

    const mx = 0.5 * (p0 + q0), my = 0.5 * (p1 + q1), mz = 0.5 * (p2 + q2);
    const dx = mx - o0, dy = my - o1, dz = mz - o2;
    const dirLen = Math.hypot(dx, dy, dz);
    const edgeLen = Math.hypot(q0 - p0, q1 - p1, q2 - p2);
    const delta = Math.min(1e-4, 0.05 * Math.min(dirLen / 3, edgeLen));
    const scale = dirLen > 1e-12 ? delta / dirLen : 0;
    const nReg = pickLeafRegionScalar(root, Math.max(0, mx + scale * dx), Math.max(0, my + scale * dy), Math.max(0, mz + scale * dz));
    return resolveKey(nReg ?? undefined) === currentKey ? 0 : 1;
  };

  const visit = (
    n: OverlayTreeNode,
    au: number, av: number, aw: number, bu: number, bv: number, bw: number, cu: number, cv: number, cw: number,
  ): void => {
    const kids = n.children;
    if (kids && kids.length === 4) {
      const m01u = 0.5 * (au + bu), m01v = 0.5 * (av + bv), m01w = 0.5 * (aw + bw);
      const m12u = 0.5 * (bu + cu), m12v = 0.5 * (bv + cv), m12w = 0.5 * (bw + cw);
      const m20u = 0.5 * (cu + au), m20v = 0.5 * (cv + av), m20w = 0.5 * (cw + aw);
      visit(kids[0], au, av, aw, m01u, m01v, m01w, m20u, m20v, m20w);
      visit(kids[1], m01u, m01v, m01w, bu, bv, bw, m12u, m12v, m12w);
      visit(kids[2], m20u, m20v, m20w, m12u, m12v, m12w, cu, cv, cw);
      visit(kids[3], m01u, m01v, m01w, m12u, m12v, m12w, m20u, m20v, m20w);
      return;
    }
    if ((kids && kids.length === 2) || (n.leftChild && n.rightChild)) {
      const left = kids ? kids[0] : n.leftChild!, right = kids ? kids[1] : n.rightChild!;
      const edge: 0 | 1 | 2 = kids
        ? (n.splitEdge ?? (n.splitEdges ? (n.splitEdges[0] ? 0 : n.splitEdges[1] ? 1 : 2) : 0))
        : (n.splitEdge ?? 0);
      const r = kids ? 0.5 : (n.splitRatio ?? 0.5), s = 1 - r;
      if (edge === 0) {
        const mu = au * s + bu * r, mv = av * s + bv * r, mw = aw * s + bw * r;
        visit(left, au, av, aw, mu, mv, mw, cu, cv, cw);
        visit(right, mu, mv, mw, bu, bv, bw, cu, cv, cw);
      } else if (edge === 1) {
        const mu = bu * s + cu * r, mv = bv * s + cv * r, mw = bw * s + cw * r;
        visit(left, au, av, aw, bu, bv, bw, mu, mv, mw);
        visit(right, au, av, aw, mu, mv, mw, cu, cv, cw);
      } else {
        const mu = cu * s + au * r, mv = cv * s + av * r, mw = cw * s + aw * r;
        visit(left, au, av, aw, bu, bv, bw, mu, mv, mw);
        visit(right, mu, mv, mw, bu, bv, bw, cu, cv, cw);
      }
      return;
    }
    if (kids && kids.length === 3) {
      const edges = n.splitEdges ?? [true, true, false];
      const m01u = 0.5 * (au + bu), m01v = 0.5 * (av + bv), m01w = 0.5 * (aw + bw);
      const m12u = 0.5 * (bu + cu), m12v = 0.5 * (bv + cv), m12w = 0.5 * (bw + cw);
      const m20u = 0.5 * (cu + au), m20v = 0.5 * (cv + av), m20w = 0.5 * (cw + aw);
      if (edges[0] && edges[1]) {
        visit(kids[0], au, av, aw, m01u, m01v, m01w, m12u, m12v, m12w);
        visit(kids[1], m01u, m01v, m01w, bu, bv, bw, m12u, m12v, m12w);
        visit(kids[2], au, av, aw, m12u, m12v, m12w, cu, cv, cw);
      } else if (edges[1] && edges[2]) {
        visit(kids[0], au, av, aw, bu, bv, bw, m12u, m12v, m12w);
        visit(kids[1], m12u, m12v, m12w, cu, cv, cw, m20u, m20v, m20w);
        visit(kids[2], au, av, aw, m12u, m12v, m12w, m20u, m20v, m20w);
      } else {
        visit(kids[0], au, av, aw, m01u, m01v, m01w, m20u, m20v, m20w);
        visit(kids[1], m01u, m01v, m01w, bu, bv, bw, cu, cv, cw);
        visit(kids[2], m20u, m20v, m20w, m01u, m01v, m01w, cu, cv, cw);
      }
      return;
    }
    if (n.regionId && n.regionId !== 'erase') {
      const key = resolveKey(n.regionId);
      const e0 = edgeFlag(au, av, aw, bu, bv, bw, cu, cv, cw, key);
      const e1 = edgeFlag(bu, bv, bw, cu, cv, cw, au, av, aw, key);
      const e2 = edgeFlag(cu, cv, cw, au, av, aw, bu, bv, bw, key);
      onLeaf(au, av, aw, bu, bv, bw, cu, cv, cw, n.regionId, e0 | (e1 << 1) | (e2 << 2));
    }
  };
  visit(root, 1, 0, 0, 0, 1, 0, 0, 0, 1);
}

export function extractLeafTriangles(
  faceId: number,
  trees: Map<number, OverlayTreeNode>,
  adjacencyMap?: EdgeAdjacencyLookup,
  getSlotForRegion?: (regionId?: string) => number | string | undefined,
): SubTriangleLeaf[] {
  const root = trees.get(faceId);
  if (!root) return [];
  const leaves: SubTriangleLeaf[] = [];
  const resolveKey = (rId?: string): string | number | undefined =>
    !rId || rId === 'erase' ? undefined : getSlotForRegion ? getSlotForRegion(rId) : rId;

  const getEdgeFlag = (v1: BaryCoord, v2: BaryCoord, vOpp: BaryCoord, currentRegionId: string): 0 | 1 => {
    const currentKey = resolveKey(currentRegionId);
    const seg = classifyMacroEdgeSegment(v1, v2);
    if (seg) {
      if (!adjacencyMap || faceId * 3 + seg[0] >= adjacencyMap.faceEdgeNeighbors.length) return 1;
      const nFace = adjacencyMap.faceEdgeNeighbors[faceId * 3 + seg[0]];
      const nRoot = nFace >= 0 ? trees.get(nFace) : undefined;
      if (!nRoot) return 1;
      const nEdge = adjacencyMap.faceNeighborEdges[faceId * 3 + seg[0]];
      const tLocal = 0.5 * (seg[1] + seg[2]);
      const tN = adjacencyMap.faceEdgeReversed[faceId * 3 + seg[0]] === 1 ? 1 - tLocal : tLocal;
      const dt = Math.abs(seg[2] - seg[1]);
      const eps = Math.min(1e-4, 0.05 * Math.max(dt, 1e-6));
      const oneMinusEps = 1 - eps;
      const uN = nEdge === 0 ? 1 - tN : nEdge === 2 ? tN : 0;
      const vN = nEdge === 0 ? tN : nEdge === 1 ? 1 - tN : 0;
      const wN = nEdge === 1 ? tN : nEdge === 2 ? 1 - tN : 0;
      const sample: BaryCoord = [oneMinusEps * uN + eps / 3, oneMinusEps * vN + eps / 3, oneMinusEps * wN + eps / 3];
      return resolveKey(pickLeafRegionInNode(nRoot, sample) ?? undefined) === currentKey ? 0 : 1;
    }

    const mx = (v1[0] + v2[0]) * 0.5, my = (v1[1] + v2[1]) * 0.5, mz = (v1[2] + v2[2]) * 0.5;
    const dx = mx - vOpp[0], dy = my - vOpp[1], dz = mz - vOpp[2];
    const dirLen = Math.hypot(dx, dy, dz);
    const edgeLen = Math.hypot(v2[0] - v1[0], v2[1] - v1[1], v2[2] - v1[2]);
    const delta = Math.min(1e-4, 0.05 * Math.min(dirLen / 3, edgeLen));
    const scale = dirLen > 1e-12 ? delta / dirLen : 0;
    let sx = Math.max(0, mx + scale * dx);
    let sy = Math.max(0, my + scale * dy);
    let sz = Math.max(0, mz + scale * dz);
    const sum = sx + sy + sz;
    if (sum > 1e-6) { sx /= sum; sy /= sum; sz /= sum; }
    return resolveKey(pickLeafRegionInNode(root, [sx, sy, sz]) ?? undefined) === currentKey ? 0 : 1;
  };

  const visit = (n: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord) => {
    const children = getChildTriangleSpecs(n, a, b, c);
    if (children.length > 0) {
      for (let i = 0; i < children.length; i++) visit(children[i].node, children[i].a, children[i].b, children[i].c);
    } else if (n.regionId && n.regionId !== 'erase') {
      const boundaryEdges: BoundaryEdgeFlags = [
        getEdgeFlag(a, b, c, n.regionId), getEdgeFlag(b, c, a, n.regionId), getEdgeFlag(c, a, b, n.regionId),
      ];
      leaves.push({ faceId, uvA: a, uvB: b, uvC: c, regionId: n.regionId, boundaryEdges });
    }
  };
  visit(root, ROOT_A, ROOT_B, ROOT_C);
  return leaves;
}

export function extractLeafPositions(
  leaf: Pick<SubTriangleLeaf, 'uvA' | 'uvB' | 'uvC'>,
  vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3,
): [THREE.Vector3, THREE.Vector3, THREE.Vector3] {
  return [
    evalBaryPoint(vA, vB, vC, leaf.uvA, new THREE.Vector3()),
    evalBaryPoint(vA, vB, vC, leaf.uvB, new THREE.Vector3()),
    evalBaryPoint(vA, vB, vC, leaf.uvC, new THREE.Vector3()),
  ];
}
