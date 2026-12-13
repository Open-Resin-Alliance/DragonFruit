import * as THREE from 'three';
import { countOverlayLeaves, hasLockedLeaf } from './overlayTreeUtils';
import type {
  BaryCoord,
  EdgeAdjacencyLookup,
  OverlayTreeNode,
} from './types';

export interface ChildTriangleSpec {
  node: OverlayTreeNode;
  a: BaryCoord;
  b: BaryCoord;
  c: BaryCoord;
}

export interface WorldBrushClassifier {
  /** Classify world-space triangle `(A, B, C)` against the brush footprint. */
  classifyTriangle(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
  ): 'inside' | 'outside' | 'intersect';
  /** Exact world-space point inclusion test used strictly on terminal leaf centroids. */
  containsPoint(x: number, y: number, z: number): boolean;
  /** Effective characteristic radius (mm) driving adaptive world edge target `hMin`. */
  effectiveRadiusMm: number;
}

export const MAX_TREE_DEPTH = 10;
export const MAX_FACE_LEAF_BUDGET = 1024;
export const BARY_EPS = 1e-5;
export const ROOT_A: BaryCoord = [1, 0, 0];
export const ROOT_B: BaryCoord = [0, 1, 0];
export const ROOT_C: BaryCoord = [0, 0, 1];

/** Adaptive world-space edge target `hMin` (mm) bounded to `[0.12, 0.35]` mm. */
export function computeAdaptiveTargetEdgeMm(effectiveRadiusMm: number): number {
  const safeR = Number.isFinite(effectiveRadiusMm) && effectiveRadiusMm > 0 ? effectiveRadiusMm : 0.5;
  return Math.max(0.12, Math.min(0.35, 0.35 * safeR));
}

export function lerpBary(p: BaryCoord, q: BaryCoord, t: number): BaryCoord {
  const s = 1 - t;
  return [p[0] * s + q[0] * t, p[1] * s + q[1] * t, p[2] * s + q[2] * t];
}

export function evalBaryPoint(
  vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3, bary: BaryCoord, out: THREE.Vector3,
): THREE.Vector3 {
  return out.set(
    vA.x * bary[0] + vB.x * bary[1] + vC.x * bary[2],
    vA.y * bary[0] + vB.y * bary[1] + vC.y * bary[2],
    vA.z * bary[0] + vB.z * bary[1] + vC.z * bary[2],
  );
}

function splitTwoEdgeSpecs(
  left: OverlayTreeNode, right: OverlayTreeNode,
  a: BaryCoord, b: BaryCoord, c: BaryCoord, edge: 0 | 1 | 2, ratio: number,
): ChildTriangleSpec[] {
  if (edge === 0) {
    const m = lerpBary(a, b, ratio);
    return [{ node: left, a, b: m, c }, { node: right, a: m, b, c }];
  }
  if (edge === 1) {
    const m = lerpBary(b, c, ratio);
    return [{ node: left, a, b, c: m }, { node: right, a, b: m, c }];
  }
  const m = lerpBary(c, a, ratio);
  return [{ node: left, a, b, c: m }, { node: right, a: m, b, c }];
}

/** Returns local child nodes and macro-barycentric sub-triangles for an internal node. */
export function getChildTriangleSpecs(
  node: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord,
): ChildTriangleSpec[] {
  const kids = node.children;
  if (kids?.length === 4) {
    const m01 = lerpBary(a, b, 0.5), m12 = lerpBary(b, c, 0.5), m20 = lerpBary(c, a, 0.5);
    return [
      { node: kids[0], a, b: m01, c: m20 },
      { node: kids[1], a: m01, b, c: m12 },
      { node: kids[2], a: m20, b: m12, c },
      { node: kids[3], a: m01, b: m12, c: m20 },
    ];
  }
  if (kids?.length === 2) {
    const edge: 0 | 1 | 2 = node.splitEdge ?? (node.splitEdges ? (node.splitEdges[0] ? 0 : node.splitEdges[1] ? 1 : 2) : 0);
    return splitTwoEdgeSpecs(kids[0], kids[1], a, b, c, edge, 0.5);
  }
  if (kids?.length === 3) {
    const edges = node.splitEdges ?? [true, true, false];
    if (edges[0] && edges[1]) {
      const m01 = lerpBary(a, b, 0.5), m12 = lerpBary(b, c, 0.5);
      return [{ node: kids[0], a, b: m01, c: m12 }, { node: kids[1], a: m01, b, c: m12 }, { node: kids[2], a, b: m12, c }];
    }
    if (edges[1] && edges[2]) {
      const m12 = lerpBary(b, c, 0.5), m20 = lerpBary(c, a, 0.5);
      return [{ node: kids[0], a, b, c: m12 }, { node: kids[1], a: m12, b: c, c: m20 }, { node: kids[2], a, b: m12, c: m20 }];
    }
    const m20 = lerpBary(c, a, 0.5), m01 = lerpBary(a, b, 0.5);
    return [{ node: kids[0], a, b: m01, c: m20 }, { node: kids[1], a: m01, b, c }, { node: kids[2], a: m20, b: m01, c }];
  }
  if (node.leftChild && node.rightChild) {
    return splitTwoEdgeSpecs(node.leftChild, node.rightChild, a, b, c, node.splitEdge ?? 0, node.splitRatio ?? 0.5);
  }
  return [];
}

/** Computes minimum local barycentric coordinate of `p` inside `(a, b, c)`. */
export function minSubTriangleBary(p: BaryCoord, a: BaryCoord, b: BaryCoord, c: BaryCoord): number {
  const v0x = b[0] - a[0], v0y = b[1] - a[1];
  const v1x = c[0] - a[0], v1y = c[1] - a[1];
  const v2x = p[0] - a[0], v2y = p[1] - a[1];
  const det = v0x * v1y - v1x * v0y;
  if (Math.abs(det) < 1e-12) return -Infinity;
  const invDet = 1 / det;
  const beta = (v2x * v1y - v1x * v2y) * invDet;
  const gamma = (v0x * v2y - v2x * v0y) * invDet;
  return Math.min(1 - beta - gamma, beta, gamma);
}

/** Returns `[macroEdgeIdx, t0, t1]` if segment `(p, q)` lies on a macro-edge, else `null`. */
export function classifyMacroEdgeSegment(p: BaryCoord, q: BaryCoord): [0 | 1 | 2, number, number] | null {
  if (p[2] < BARY_EPS && q[2] < BARY_EPS) return [0, p[1], q[1]];
  if (p[0] < BARY_EPS && q[0] < BARY_EPS) return [1, p[2], q[2]];
  if (p[1] < BARY_EPS && q[1] < BARY_EPS) return [2, p[0], q[0]];
  return null;
}

/** Applies a conforming 1-to-2, 1-to-3, or 1-to-4 midpoint split to a leaf node. */
export function splitLeafConforming(leaf: OverlayTreeNode, splitEdges: [boolean, boolean, boolean]): void {
  const count = (splitEdges[0] ? 1 : 0) + (splitEdges[1] ? 1 : 0) + (splitEdges[2] ? 1 : 0);
  if (count === 0) return;
  const inherited = leaf.regionId;
  leaf.regionId = undefined;
  leaf.splitEdges = [splitEdges[0], splitEdges[1], splitEdges[2]];
  leaf.splitType = count as 1 | 2 | 3;
  leaf.splitEdge = count === 1 ? (splitEdges[0] ? 0 : splitEdges[1] ? 1 : 2) : undefined;
  leaf.children = Array.from({ length: count + 1 }, () => ({ regionId: inherited }));
}

export function pickLeafRegionInNode(root: OverlayTreeNode, barycentric: BaryCoord | THREE.Vector3): string | null {
  const u = Math.max(0, Array.isArray(barycentric) ? barycentric[0] : barycentric.x);
  const v = Math.max(0, Array.isArray(barycentric) ? barycentric[1] : barycentric.y);
  const w = Math.max(0, Array.isArray(barycentric) ? barycentric[2] : barycentric.z);
  const sum = u + v + w;
  const query: BaryCoord = sum > 1e-6 ? [u / sum, v / sum, w / sum] : [1 / 3, 1 / 3, 1 / 3];

  const findLeaf = (node: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord): string | null => {
    const children = getChildTriangleSpecs(node, a, b, c);
    if (children.length === 0) return node.regionId && node.regionId !== 'erase' ? node.regionId : null;
    let bestSpec = children[0];
    let bestMinBary = -Infinity;
    for (let i = 0; i < children.length; i++) {
      const minB = minSubTriangleBary(query, children[i].a, children[i].b, children[i].c);
      if (minB > bestMinBary) { bestMinBary = minB; bestSpec = children[i]; }
    }
    return findLeaf(bestSpec.node, bestSpec.a, bestSpec.b, bestSpec.c);
  };
  return findLeaf(root, ROOT_A, ROOT_B, ROOT_C);
}

export function collectSplitParametersOnMacroEdges(
  node: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord,
  edgeParams: [Set<number>, Set<number>, Set<number>],
): void {
  const children = getChildTriangleSpecs(node, a, b, c);
  if (children.length === 0) return;

  let mask: [boolean, boolean, boolean] = [false, false, false];
  if (node.children?.length === 4) {
    mask = [true, true, true];
  } else if (node.children?.length === 2) {
    const edge = node.splitEdge ?? (node.splitEdges?.[0] ? 0 : node.splitEdges?.[1] ? 1 : 2);
    mask = [edge === 0, edge === 1, edge === 2];
  } else if (node.children?.length === 3) {
    mask = node.splitEdges ?? [true, true, false];
  } else if (node.leftChild && node.rightChild && (node.splitRatio ?? 0.5) === 0.5) {
    const edge = node.splitEdge ?? 0;
    mask = [edge === 0, edge === 1, edge === 2];
  }

  const pairs: [BaryCoord, BaryCoord][] = [[a, b], [b, c], [c, a]];
  for (let i = 0; i < 3; i++) {
    if (!mask[i]) continue;
    const seg = classifyMacroEdgeSegment(pairs[i][0], pairs[i][1]);
    if (seg) edgeParams[seg[0]].add(Math.round(0.5 * (seg[1] + seg[2]) * 1e6) / 1e6);
  }
  for (let i = 0; i < children.length; i++) {
    collectSplitParametersOnMacroEdges(children[i].node, children[i].a, children[i].b, children[i].c, edgeParams);
  }
}

/** Builds a world-space 3D sphere `WorldBrushClassifier` with reusable scratch objects. */
export function createWorldSphereClassifier(center: THREE.Vector3, radiusMm: number): WorldBrushClassifier {
  const cx = center.x, cy = center.y, cz = center.z;
  const r = Math.max(1e-4, radiusMm);
  const rSq = r * r;
  const tri = new THREE.Triangle();
  const closest = new THREE.Vector3();
  const cVec = new THREE.Vector3(cx, cy, cz);
  return {
    effectiveRadiusMm: r,
    containsPoint(x, y, z) {
      const dx = x - cx, dy = y - cy, dz = z - cz;
      return dx * dx + dy * dy + dz * dz <= rSq;
    },
    classifyTriangle(ax, ay, az, bx, by, bz, cx0, cy0, cz0) {
      const da = (ax - cx) * (ax - cx) + (ay - cy) * (ay - cy) + (az - cz) * (az - cz);
      const db = (bx - cx) * (bx - cx) + (by - cy) * (by - cy) + (bz - cz) * (bz - cz);
      const dc = (cx0 - cx) * (cx0 - cx) + (cy0 - cy) * (cy0 - cy) + (cz0 - cz) * (cz0 - cz);
      if (da <= rSq && db <= rSq && dc <= rSq) return 'inside';
      tri.a.set(ax, ay, az);
      tri.b.set(bx, by, bz);
      tri.c.set(cx0, cy0, cz0);
      tri.closestPointToPoint(cVec, closest);
      return closest.distanceToSquared(cVec) > rSq ? 'outside' : 'intersect';
    },
  };
}

function assignUniformLeaf(node: OverlayTreeNode, regionId: string | undefined): void {
  node.regionId = regionId;
  delete node.children;
  delete node.leftChild;
  delete node.rightChild;
  delete node.splitType;
  delete node.splitEdge;
  delete node.splitEdges;
  delete node.splitRatio;
}

/**
 * Whisker-free adaptive world-length subdivision (`k=1/2/3` edge bisection) using
 * exact world-space edge thresholds `hMin` and strict terminal centroid inclusion.
 */
export function subdivideFaceByWorldClassifier(
  root: OverlayTreeNode,
  vAWorld: THREE.Vector3, vBWorld: THREE.Vector3, vCWorld: THREE.Vector3,
  classifier: WorldBrushClassifier,
  regionId: string,
  maxDepth: number = MAX_TREE_DEPTH,
  lockedRegionIds?: ReadonlySet<string>,
): void {
  const isErase = regionId === 'erase';
  const targetRegion = isErase ? undefined : regionId;
  const clampedMaxDepth = Math.max(0, Math.min(MAX_TREE_DEPTH, Math.floor(maxDepth)));
  const hMin = computeAdaptiveTargetEdgeMm(classifier.effectiveRadiusMm);
  const hMinSq = hMin * hMin;
  const pA = new THREE.Vector3(), pB = new THREE.Vector3(), pC = new THREE.Vector3();
  const budget = { leaves: countOverlayLeaves(root) };

  const walk = (node: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord, depth: number): void => {
    evalBaryPoint(vAWorld, vBWorld, vCWorld, a, pA);
    evalBaryPoint(vAWorld, vBWorld, vCWorld, b, pB);
    evalBaryPoint(vAWorld, vBWorld, vCWorld, c, pC);
    const cls = classifier.classifyTriangle(pA.x, pA.y, pA.z, pB.x, pB.y, pB.z, pC.x, pC.y, pC.z);
    if (cls === 'outside') return;

    const children = getChildTriangleSpecs(node, a, b, c);
    if (cls === 'inside') {
      if (children.length > 0 && hasLockedLeaf(node, lockedRegionIds)) {
        for (let i = 0; i < children.length; i++) walk(children[i].node, children[i].a, children[i].b, children[i].c, depth + 1);
        return;
      }
      if (children.length === 0 && node.regionId && lockedRegionIds?.has(node.regionId)) return;
      assignUniformLeaf(node, targetRegion);
      return;
    }

    if (children.length > 0) {
      for (let i = 0; i < children.length; i++) walk(children[i].node, children[i].a, children[i].b, children[i].c, depth + 1);
      return;
    }
    if (node.regionId && lockedRegionIds?.has(node.regionId)) return;

    const e0 = pA.distanceToSquared(pB) > hMinSq;
    const e1 = pB.distanceToSquared(pC) > hMinSq;
    const e2 = pC.distanceToSquared(pA) > hMinSq;
    const splitCount = (e0 ? 1 : 0) + (e1 ? 1 : 0) + (e2 ? 1 : 0);

    if (splitCount > 0 && depth < clampedMaxDepth && budget.leaves + splitCount <= MAX_FACE_LEAF_BUDGET) {
      splitLeafConforming(node, [e0, e1, e2]);
      budget.leaves += splitCount;
      const next = getChildTriangleSpecs(node, a, b, c);
      for (let i = 0; i < next.length; i++) walk(next[i].node, next[i].a, next[i].b, next[i].c, depth + 1);
      return;
    }

    const cx = (pA.x + pB.x + pC.x) / 3;
    const cy = (pA.y + pB.y + pC.y) / 3;
    const cz = (pA.z + pB.z + pC.z) / 3;
    if (classifier.containsPoint(cx, cy, cz)) node.regionId = targetRegion;
  };
  walk(root, ROOT_A, ROOT_B, ROOT_C, 0);
}

export function subdivideFaceBySphere(
  root: OverlayTreeNode, vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3,
  center: THREE.Vector3, radius: number, regionId: string, maxDepth: number = MAX_TREE_DEPTH,
  lockedRegionIds?: ReadonlySet<string>,
): void {
  subdivideFaceByWorldClassifier(root, vA, vB, vC, createWorldSphereClassifier(center, radius), regionId, maxDepth, lockedRegionIds);
}

export function subdivideFaceByPlane(
  root: OverlayTreeNode, vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3,
  planePoint: THREE.Vector3, planeNormal: THREE.Vector3, regionId: string, maxDepth: number = 5,
  lockedRegionIds?: ReadonlySet<string>,
): void {
  const dot = (x: number, y: number, z: number) =>
    (x - planePoint.x) * planeNormal.x + (y - planePoint.y) * planeNormal.y + (z - planePoint.z) * planeNormal.z;
  const classifier: WorldBrushClassifier = {
    effectiveRadiusMm: 0.5,
    containsPoint: (x, y, z) => dot(x, y, z) >= 0,
    classifyTriangle: (ax, ay, az, bx, by, bz, cx, cy, cz) => {
      const inA = dot(ax, ay, az) >= -1e-6, inB = dot(bx, by, bz) >= -1e-6, inC = dot(cx, cy, cz) >= -1e-6;
      if (inA && inB && inC) return 'inside';
      if (!inA && !inB && !inC) return 'outside';
      return 'intersect';
    },
  };
  subdivideFaceByWorldClassifier(root, vA, vB, vC, classifier, regionId, maxDepth, lockedRegionIds);
}

/** Propagates shared-edge midpoint splits across adjacent faces to prevent T-junctions. */
export function propagateConformingSplits(
  trees: Map<number, OverlayTreeNode>,
  seedFaces: Iterable<number>,
  adjacencyMap: EdgeAdjacencyLookup,
  maxPasses: number,
  onBeforeMutateFace?: (faceId: number) => void,
): void {
  let frontier = new Set<number>();
  for (const f of seedFaces) {
    if (trees.has(f)) frontier.add(f);
    for (let e = 0; e < 3; e++) {
      const nFace = f * 3 + e < adjacencyMap.faceEdgeNeighbors.length ? adjacencyMap.faceEdgeNeighbors[f * 3 + e] : -1;
      if (nFace >= 0 && trees.has(nFace)) frontier.add(nFace);
    }
  }

  for (let pass = 0; pass < maxPasses && frontier.size > 0; pass++) {
    const pendingSplits = new Map<number, Map<OverlayTreeNode, [boolean, boolean, boolean]>>();
    const pendingRoots = new Map<number, OverlayTreeNode>();

    for (const faceA of frontier) {
      const rootA = trees.get(faceA);
      if (!rootA) continue;
      const edgeParamsA: [Set<number>, Set<number>, Set<number>] = [new Set(), new Set(), new Set()];
      collectSplitParametersOnMacroEdges(rootA, ROOT_A, ROOT_B, ROOT_C, edgeParamsA);

      for (let eA = 0; eA < 3; eA++) {
        const idx = faceA * 3 + eA;
        if (edgeParamsA[eA].size === 0 || idx >= adjacencyMap.faceEdgeNeighbors.length) continue;
        const faceB = adjacencyMap.faceEdgeNeighbors[idx], eB = adjacencyMap.faceNeighborEdges[idx];
        if (faceB < 0 || eB < 0 || eB > 2) continue;

        const existingB = trees.get(faceB) ?? pendingRoots.get(faceB);
        const rootB: OverlayTreeNode = existingB ?? {};
        const isNewRootB = !existingB;
        const rev = adjacencyMap.faceEdgeReversed[idx] === 1;
        const targetParams = new Set<number>();
        for (const tA of edgeParamsA[eA]) targetParams.add(Math.round((rev ? 1 - tA : tA) * 1e6) / 1e6);

        const visitB = (n: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord) => {
          const children = getChildTriangleSpecs(n, a, b, c);
          if (children.length > 0) {
            for (let i = 0; i < children.length; i++) visitB(children[i].node, children[i].a, children[i].b, children[i].c);
            return;
          }
          const edges: [BaryCoord, BaryCoord][] = [[a, b], [b, c], [c, a]];
          for (let localEdge = 0; localEdge < 3; localEdge++) {
            const seg = classifyMacroEdgeSegment(edges[localEdge][0], edges[localEdge][1]);
            if (!seg || seg[0] !== eB) continue;
            const lo = Math.min(seg[1], seg[2]), hi = Math.max(seg[1], seg[2]);
            const mid = Math.round(0.5 * (lo + hi) * 1e6) / 1e6;
            if (targetParams.has(mid) && hi - lo > 1e-4) {
              if (isNewRootB) pendingRoots.set(faceB, rootB);
              let faceMap = pendingSplits.get(faceB);
              if (!faceMap) { faceMap = new Map(); pendingSplits.set(faceB, faceMap); }
              const flags = faceMap.get(n) ?? [false, false, false];
              flags[localEdge] = true;
              faceMap.set(n, flags);
            }
          }
        };
        visitB(rootB, ROOT_A, ROOT_B, ROOT_C);
      }
    }

    if (pendingSplits.size === 0) break;
    const nextFrontier = new Set<number>();
    for (const [faceB, leafMap] of pendingSplits.entries()) {
      onBeforeMutateFace?.(faceB);
      const pendingRoot = pendingRoots.get(faceB);
      if (pendingRoot && !trees.has(faceB)) trees.set(faceB, pendingRoot);
      for (const [leaf, flags] of leafMap.entries()) splitLeafConforming(leaf, flags);
      nextFrontier.add(faceB);
    }
    frontier = nextFrontier;
  }
}
