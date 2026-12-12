import * as THREE from 'three';
import type {
  BaryCoord,
  BoundaryEdgeFlags,
  EdgeAdjacencyLookup,
  OverlayTreeNode,
  SubTriangleLeaf,
} from './types';

export interface ChildTriangleSpec {
  node: OverlayTreeNode;
  a: BaryCoord;
  b: BaryCoord;
  c: BaryCoord;
}

export type ContainmentClassification = 'inside' | 'outside' | 'subdivide' | 'promote';

export const BARY_EPS = 1e-5;
export const ROOT_A: BaryCoord = [1, 0, 0];
export const ROOT_B: BaryCoord = [0, 1, 0];
export const ROOT_C: BaryCoord = [0, 0, 1];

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

export function hasPaintedLeaf(node: OverlayTreeNode): boolean {
  if (node.children && node.children.length > 0) return node.children.some(hasPaintedLeaf);
  if (node.leftChild || node.rightChild) {
    return Boolean((node.leftChild && hasPaintedLeaf(node.leftChild)) || (node.rightChild && hasPaintedLeaf(node.rightChild)));
  }
  return Boolean(node.regionId && node.regionId !== 'erase');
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

export function testSphereSubTriangleContainment(
  pA: THREE.Vector3, pB: THREE.Vector3, pC: THREE.Vector3,
  center: THREE.Vector3, radius: number, rSq: number, depth: number, maxDepth: number,
  triScratch: THREE.Triangle, closestScratch: THREE.Vector3, centScratch: THREE.Vector3,
): ContainmentClassification {
  const inA = pA.distanceToSquared(center) <= rSq;
  const inB = pB.distanceToSquared(center) <= rSq;
  const inC = pC.distanceToSquared(center) <= rSq;
  if (inA && inB && inC) return 'inside';

  triScratch.set(pA, pB, pC);
  triScratch.closestPointToPoint(center, closestScratch);
  const closestDistSq = closestScratch.distanceToSquared(center);
  if (closestDistSq > rSq) return 'outside';

  if (depth >= maxDepth) {
    centScratch.copy(pA).add(pB).add(pC).multiplyScalar(1 / 3);
    const centerDistSq = centScratch.distanceToSquared(center);
    const insideCount = (inA ? 1 : 0) + (inB ? 1 : 0) + (inC ? 1 : 0);
    const radius95Sq = (radius * 0.95) * (radius * 0.95);
    return insideCount >= 2 || (insideCount === 1 && centerDistSq <= rSq) || centerDistSq <= radius95Sq || closestDistSq <= 1e-6
      ? 'promote' : 'outside';
  }
  return 'subdivide';
}

export function testPlanarHalfSpaceContainment(
  pA: THREE.Vector3, pB: THREE.Vector3, pC: THREE.Vector3,
  planePoint: THREE.Vector3, planeNormal: THREE.Vector3,
  depth: number, maxDepth: number, centScratch: THREE.Vector3,
): ContainmentClassification {
  const dot = (p: THREE.Vector3) =>
    (p.x - planePoint.x) * planeNormal.x + (p.y - planePoint.y) * planeNormal.y + (p.z - planePoint.z) * planeNormal.z;
  const inA = dot(pA) >= -1e-6, inB = dot(pB) >= -1e-6, inC = dot(pC) >= -1e-6;
  if (inA && inB && inC) return 'inside';
  if (!inA && !inB && !inC) return 'outside';

  if (depth >= maxDepth) {
    centScratch.copy(pA).add(pB).add(pC).multiplyScalar(1 / 3);
    const insideCount = (inA ? 1 : 0) + (inB ? 1 : 0) + (inC ? 1 : 0);
    return insideCount >= 2 || (insideCount === 1 && dot(centScratch) >= 0) ? 'promote' : 'outside';
  }
  return 'subdivide';
}

function subdivideNodeByClassifier(
  root: OverlayTreeNode, vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3, regionId: string,
  classify: (pA: THREE.Vector3, pB: THREE.Vector3, pC: THREE.Vector3, depth: number) => ContainmentClassification,
  lockedRegionIds?: ReadonlySet<string>,
): void {
  const pA = new THREE.Vector3(), pB = new THREE.Vector3(), pC = new THREE.Vector3();
  const isErase = regionId === 'erase';

  const walk = (node: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord, depth: number): void => {
    const children = getChildTriangleSpecs(node, a, b, c);
    if (children.length > 0) {
      for (let i = 0; i < children.length; i++) walk(children[i].node, children[i].a, children[i].b, children[i].c, depth + 1);
      return;
    }
    if (node.regionId && lockedRegionIds?.has(node.regionId)) return;
    evalBaryPoint(vA, vB, vC, a, pA);
    evalBaryPoint(vA, vB, vC, b, pB);
    evalBaryPoint(vA, vB, vC, c, pC);

    const status = classify(pA, pB, pC, depth);
    if (status === 'inside' || status === 'promote') { node.regionId = isErase ? undefined : regionId; return; }
    if (status === 'outside') return;

    splitLeafConforming(node, [true, true, true]);
    const next = getChildTriangleSpecs(node, a, b, c);
    for (let i = 0; i < next.length; i++) walk(next[i].node, next[i].a, next[i].b, next[i].c, depth + 1);
  };
  walk(root, ROOT_A, ROOT_B, ROOT_C, 0);
}

export function subdivideFaceBySphere(
  root: OverlayTreeNode, vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3,
  center: THREE.Vector3, radius: number, regionId: string, maxDepth: number = 5,
  lockedRegionIds?: ReadonlySet<string>,
): void {
  const rSq = radius * radius, tri = new THREE.Triangle(), closest = new THREE.Vector3(), cent = new THREE.Vector3();
  subdivideNodeByClassifier(root, vA, vB, vC, regionId, (pA, pB, pC, depth) =>
    testSphereSubTriangleContainment(pA, pB, pC, center, radius, rSq, depth, maxDepth, tri, closest, cent),
    lockedRegionIds,
  );
}

export function subdivideFaceByPlane(
  root: OverlayTreeNode, vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3,
  planePoint: THREE.Vector3, planeNormal: THREE.Vector3, regionId: string, maxDepth: number = 5,
  lockedRegionIds?: ReadonlySet<string>,
): void {
  const cent = new THREE.Vector3();
  subdivideNodeByClassifier(root, vA, vB, vC, regionId, (pA, pB, pC, depth) =>
    testPlanarHalfSpaceContainment(pA, pB, pC, planePoint, planeNormal, depth, maxDepth, cent),
    lockedRegionIds,
  );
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
      const uN = nEdge === 0 ? 1 - tN : nEdge === 2 ? tN : 0;
      const vN = nEdge === 0 ? tN : nEdge === 1 ? 1 - tN : 0;
      const wN = nEdge === 1 ? tN : nEdge === 2 ? 1 - tN : 0;
      const sample: BaryCoord = [0.98 * uN + 0.02 / 3, 0.98 * vN + 0.02 / 3, 0.98 * wN + 0.02 / 3];
      return resolveKey(pickLeafRegionInNode(nRoot, sample) ?? undefined) === currentKey ? 0 : 1;
    }

    const mx = (v1[0] + v2[0]) * 0.5, my = (v1[1] + v2[1]) * 0.5, mz = (v1[2] + v2[2]) * 0.5;
    let sx = Math.max(0, mx + 0.05 * (mx - vOpp[0]));
    let sy = Math.max(0, my + 0.05 * (my - vOpp[1]));
    let sz = Math.max(0, mz + 0.05 * (mz - vOpp[2]));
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
