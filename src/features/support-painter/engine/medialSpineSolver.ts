import * as THREE from 'three';
import { getTriangleCount, getTriangleVertices } from '../core/geometryUtils';

export interface MedialSpinePolyline { points: THREE.Vector3[]; normals: THREE.Vector3[]; faceIds: number[]; }
interface SpineNode { faceId: number; verts: [number, number, number]; centroid: THREE.Vector3; normal: THREE.Vector3; }

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

function bfsGraph(start: number, adj: Map<number, Set<number>>) {
  const q = [start];
  const visited = new Set<number>([start]);
  const parent = new Map<number, number>();
  let furthest = start;
  for (let h = 0; h < q.length; h++) {
    const cur = q[h];
    furthest = cur;
    adj.get(cur)?.forEach((nb) => {
      if (!visited.has(nb)) {
        visited.add(nb);
        parent.set(nb, cur);
        q.push(nb);
      }
    });
  }
  return { furthest, parent, visited };
}

function findTerminalBoundaryPoint(
  termFaceId: number,
  neighborFaceId: number | undefined,
  islandEdgeCounts: Map<string, number>,
  nodes: Map<number, SpineNode>,
  vertPositions: THREE.Vector3[],
  faceAdj: Map<number, number[]>,
  boundaryFaces: Set<number>,
  distHop: Map<number, number>,
): { point: THREE.Vector3; normal: THREE.Vector3; faceId: number } | null {
  const termNode = nodes.get(termFaceId);
  if (!termNode) return null;

  let outDir: THREE.Vector3 | null = null;
  if (neighborFaceId !== undefined) {
    const nbNode = nodes.get(neighborFaceId);
    if (nbNode) {
      const d = termNode.centroid.clone().sub(nbNode.centroid);
      if (d.lengthSq() > 1e-12) outDir = d.normalize();
    }
  }

  const candFaces = new Set<number>();
  if (boundaryFaces.has(termFaceId)) candFaces.add(termFaceId);
  for (const nb of faceAdj.get(termFaceId) ?? []) {
    if (boundaryFaces.has(nb)) candFaces.add(nb);
  }

  if (!boundaryFaces.has(termFaceId)) {
    let curr = termFaceId;
    const walked = new Set<number>([curr]);
    for (let step = 0; step < 32 && !boundaryFaces.has(curr); step++) {
      const currDist = distHop.get(curr) ?? 0;
      const currC = nodes.get(curr)!.centroid;
      let bestNb = -1;
      let bestScore = -Infinity;
      for (const nb of faceAdj.get(curr) ?? []) {
        if (walked.has(nb)) continue;
        const nbDist = distHop.get(nb) ?? 0;
        if (nbDist > currDist) continue;
        const nbC = nodes.get(nb)!.centroid;
        if (outDir) {
          const dir = nbC.clone().sub(currC);
          const dLen = dir.length();
          const cos = dLen > 1e-8 ? dir.dot(outDir) / dLen : 0;
          if (nbDist === currDist && cos <= 0.25) continue;
          const score = cos + (currDist - nbDist) * 0.3;
          if (score > bestScore) { bestScore = score; bestNb = nb; }
        } else if (nbDist < currDist) {
          const score = -nbC.z;
          if (score > bestScore) { bestScore = score; bestNb = nb; }
        }
      }
      if (bestNb === -1) break;
      walked.add(bestNb);
      curr = bestNb;
    }
    if (boundaryFaces.has(curr)) {
      candFaces.add(curr);
      for (const nb of faceAdj.get(curr) ?? []) {
        if (boundaryFaces.has(nb)) candFaces.add(nb);
      }
    }
  }

  let bestHit: { point: THREE.Vector3; normal: THREE.Vector3; faceId: number } | null = null;
  let bestProj = -Infinity;
  let bestCos = -Infinity;
  let bestZ = Infinity;

  candFaces.forEach((bf) => {
    const bNode = nodes.get(bf);
    if (!bNode) return;
    const [a, b, c] = bNode.verts;
    const edges: Array<[number, number]> = [[a, b], [b, c], [c, a]];
    for (let i = 0; i < 3; i++) {
      const [u, v] = edges[i];
      if (u === v || islandEdgeCounts.get(edgeKey(u, v)) !== 1) continue;
      const mid = vertPositions[u].clone().add(vertPositions[v]).multiplyScalar(0.5);
      if (mid.distanceToSquared(termNode.centroid) <= 1e-8) continue;

      if (outDir) {
        const delta = mid.clone().sub(termNode.centroid);
        const proj = delta.dot(outDir);
        if (proj <= 1e-4) continue;
        const cos = proj / Math.max(1e-8, delta.length());
        const better = proj > bestProj + 1e-4
          || (Math.abs(proj - bestProj) <= 1e-4 && (cos > bestCos + 1e-4 || (Math.abs(cos - bestCos) <= 1e-4 && mid.z < bestZ)));
        if (better) {
          bestProj = proj; bestCos = cos; bestZ = mid.z;
          bestHit = { point: mid, normal: bNode.normal.clone(), faceId: bf };
        }
      } else if (mid.z < bestZ) {
        bestZ = mid.z;
        bestHit = { point: mid, normal: bNode.normal.clone(), faceId: bf };
      }
    }
  });
  return bestHit;
}

function solveIslandSpines(
  island: number[],
  nodes: Map<number, SpineNode>,
  vertPositions: THREE.Vector3[],
  faceAdj: Map<number, number[]>,
  vertToFaces: Map<number, number[]>,
  boundaryFaces: Set<number>,
): MedialSpinePolyline[] {
  if (island.length === 0) return [];

  // 1. Multi-source BFS inward from boundary triangles.
  const distHop = new Map<number, number>();
  const q: number[] = [];
  for (const f of island) {
    if (boundaryFaces.has(f)) { distHop.set(f, 0); q.push(f); }
  }
  if (q.length === 0) { distHop.set(island[0], 0); q.push(island[0]); }

  let maxHop = 0;
  for (let h = 0; h < q.length; h++) {
    const cur = q[h];
    const nd = distHop.get(cur)! + 1;
    for (const nb of faceAdj.get(cur) ?? []) {
      if (!distHop.has(nb)) {
        distHop.set(nb, nd);
        if (nd > maxHop) maxHop = nd;
        q.push(nb);
      }
    }
  }

  // 2. Interior medial ridge extraction (clean fallback on 1-triangle-wide strips).
  const ridgeSet = new Set<number>();
  if (maxHop >= 1) {
    for (const f of island) {
      const d = distHop.get(f) ?? 0;
      if (d < 1) continue;
      let maxNb = 0;
      for (const nb of faceAdj.get(f) ?? []) maxNb = Math.max(maxNb, distHop.get(nb) ?? 0);
      if (d >= maxNb) ridgeSet.add(f);
    }
  }
  if (ridgeSet.size === 0) for (const f of island) ridgeSet.add(f);

  // 3. Build ridge adjacency (shared-edge + shared-vertex touches for diagonal corners).
  const ridgeAdj = new Map<number, Set<number>>();
  const connect = (a: number, b: number) => {
    if (a === b) return;
    if (!ridgeAdj.has(a)) ridgeAdj.set(a, new Set());
    if (!ridgeAdj.has(b)) ridgeAdj.set(b, new Set());
    ridgeAdj.get(a)!.add(b);
    ridgeAdj.get(b)!.add(a);
  };

  ridgeSet.forEach((f) => {
    if (!ridgeAdj.has(f)) ridgeAdj.set(f, new Set());
    for (const nb of faceAdj.get(f) ?? []) if (ridgeSet.has(nb)) connect(f, nb);
    for (const v of nodes.get(f)!.verts) {
      for (const vf of vertToFaces.get(v) ?? []) if (ridgeSet.has(vf)) connect(f, vf);
    }
  });

  // Bridge disconnected ridge fragments via shortest ROI face-BFS paths.
  const ridgeList = Array.from(ridgeSet);
  const connected = new Set<number>(bfsGraph(ridgeList[0], ridgeAdj).visited);
  for (const seed of ridgeList) {
    if (connected.has(seed)) continue;
    const bq = [seed];
    const seen = new Set<number>([seed]);
    const prev = new Map<number, number>();
    let target = -1;
    for (let h = 0; h < bq.length && target === -1; h++) {
      const cur = bq[h];
      for (const nb of faceAdj.get(cur) ?? []) {
        if (seen.has(nb)) continue;
        seen.add(nb);
        prev.set(nb, cur);
        if (connected.has(nb)) { target = nb; break; }
        bq.push(nb);
      }
    }
    if (target !== -1) {
      for (let cur = target; cur !== seed; ) {
        const p = prev.get(cur)!;
        ridgeSet.add(p);
        connect(cur, p);
        connected.add(p);
        cur = p;
      }
    }
    bfsGraph(seed, ridgeAdj).visited.forEach((f) => connected.add(f));
  }

  // 4. Double-BFS topological diameter across ridge triangles.
  const first = bfsGraph(ridgeList[0], ridgeAdj);
  const second = bfsGraph(first.furthest, ridgeAdj);
  const mainFaces: number[] = [];
  for (let cur: number | undefined = second.furthest; cur !== undefined; cur = second.parent.get(cur)) {
    mainFaces.push(cur);
    if (cur === first.furthest) break;
  }
  mainFaces.reverse();

  const islandEdgeCounts = new Map<string, number>();
  for (const f of island) {
    const [a, b, c] = nodes.get(f)!.verts;
    for (const ek of [edgeKey(a, b), edgeKey(b, c), edgeKey(c, a)]) {
      islandEdgeCounts.set(ek, (islandEdgeCounts.get(ek) ?? 0) + 1);
    }
  }

  const toPoly = (faces: number[], extendStart: boolean, extendEnd: boolean): MedialSpinePolyline => {
    const points = faces.map((f) => nodes.get(f)!.centroid.clone());
    const normals = faces.map((f) => nodes.get(f)!.normal.clone());
    const faceIds = [...faces];
    if (extendStart && faces.length >= 1) {
      const startRim = findTerminalBoundaryPoint(
        faces[0], faces.length >= 2 ? faces[1] : undefined,
        islandEdgeCounts, nodes, vertPositions, faceAdj, boundaryFaces, distHop,
      );
      if (startRim) {
        points.unshift(startRim.point);
        normals.unshift(startRim.normal);
        faceIds.unshift(startRim.faceId);
      }
    }
    if (extendEnd && faces.length >= 2) {
      const endRim = findTerminalBoundaryPoint(
        faces[faces.length - 1], faces[faces.length - 2],
        islandEdgeCounts, nodes, vertPositions, faceAdj, boundaryFaces, distHop,
      );
      if (endRim) {
        points.push(endRim.point);
        normals.push(endRim.normal);
        faceIds.push(endRim.faceId);
      }
    }
    return { points, normals, faceIds };
  };

  const polylines: MedialSpinePolyline[] = [toPoly(mainFaces, true, true)];

  // 5. Preserve Y-shaped side branches (>= 2 ridge hops off primary diameter).
  const trunkSet = new Set<number>(mainFaces);
  const branchDist = new Map<number, number>();
  const branchParent = new Map<number, number>();
  const bq: number[] = [];
  trunkSet.forEach((f) => { branchDist.set(f, 0); bq.push(f); });

  let deepest = -1, deepestDist = 0;
  for (let h = 0; h < bq.length; h++) {
    const f = bq[h];
    const nd = branchDist.get(f)! + 1;
    ridgeAdj.get(f)?.forEach((nb) => {
      if (!branchDist.has(nb)) {
        branchDist.set(nb, nd);
        branchParent.set(nb, f);
        if (nd > deepestDist) { deepestDist = nd; deepest = nb; }
        bq.push(nb);
      }
    });
  }

  if (deepest !== -1 && deepestDist >= 2) {
    const branch: number[] = [];
    for (let bf: number | undefined = deepest; bf !== undefined; bf = branchParent.get(bf)) {
      branch.push(bf);
      if (trunkSet.has(bf)) break;
    }
    branch.reverse();
    if (branch.length >= 2) polylines.push(toPoly(branch, false, true));
  }

  return polylines;
}

/**
 * Clean-room Geodesic Distance-Transform Medial Ridge + Double-BFS Topological Diameter solver.
 */
export function computeGeodesicMedialSpines(
  geometry: THREE.BufferGeometry,
  triangleIds: Set<number> | number[],
  weldEpsMm: number = 0.05,
): MedialSpinePolyline[] {
  const triCount = getTriangleCount(geometry);
  const selected = triangleIds instanceof Set ? Array.from(triangleIds) : triangleIds;
  if (triCount === 0 || selected.length === 0) return [];

  const invCell = 1 / Math.max(1e-4, weldEpsMm);
  const weldMap = new Map<string, number>();
  const vertPositions: THREE.Vector3[] = [];
  let nextId = 0;
  const weldPos = (p: THREE.Vector3): number => {
    const k = `${Math.round(p.x * invCell)}_${Math.round(p.y * invCell)}_${Math.round(p.z * invCell)}`;
    const existing = weldMap.get(k);
    if (existing !== undefined) return existing;
    weldMap.set(k, nextId);
    vertPositions.push(p.clone());
    return nextId++;
  };

  const nodes = new Map<number, SpineNode>();
  const edgeToFaces = new Map<string, number[]>();
  const vertToFaces = new Map<number, number[]>();
  const v0 = new THREE.Vector3(), v1 = new THREE.Vector3(), v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();

  for (const faceId of selected) {
    if (faceId < 0 || faceId >= triCount || nodes.has(faceId)) continue;
    if (!getTriangleVertices(geometry, faceId, v0, v1, v2)) continue;
    const normal = new THREE.Vector3().crossVectors(e1.subVectors(v1, v0), e2.subVectors(v2, v0));
    if (normal.lengthSq() <= 1e-16) continue;
    normal.normalize();

    const w0 = weldPos(v0), w1 = weldPos(v1), w2 = weldPos(v2);
    nodes.set(faceId, {
      faceId,
      verts: [w0, w1, w2],
      centroid: new THREE.Vector3((v0.x + v1.x + v2.x) / 3, (v0.y + v1.y + v2.y) / 3, (v0.z + v1.z + v2.z) / 3),
      normal,
    });

    for (const ek of [edgeKey(w0, w1), edgeKey(w1, w2), edgeKey(w2, w0)]) {
      const b = edgeToFaces.get(ek) ?? [];
      b.push(faceId);
      edgeToFaces.set(ek, b);
    }
    for (const w of [w0, w1, w2]) {
      const b = vertToFaces.get(w) ?? [];
      b.push(faceId);
      vertToFaces.set(w, b);
    }
  }
  if (nodes.size === 0) return [];

  const faceAdj = new Map<number, number[]>();
  nodes.forEach((_n, fid) => faceAdj.set(fid, []));
  const boundaryFaces = new Set<number>();

  edgeToFaces.forEach((faces) => {
    if (faces.length === 1) boundaryFaces.add(faces[0]);
    else {
      for (let i = 0; i < faces.length; i++) {
        for (let j = i + 1; j < faces.length; j++) {
          faceAdj.get(faces[i])!.push(faces[j]);
          faceAdj.get(faces[j])!.push(faces[i]);
        }
      }
    }
  });

  const visited = new Set<number>();
  const allSpines: MedialSpinePolyline[] = [];
  nodes.forEach((_n, startFace) => {
    if (visited.has(startFace)) return;
    const island: number[] = [];
    const iq = [startFace];
    visited.add(startFace);
    for (let h = 0; h < iq.length; h++) {
      const f = iq[h];
      island.push(f);
      for (const nb of faceAdj.get(f) ?? []) {
        if (!visited.has(nb)) { visited.add(nb); iq.push(nb); }
      }
    }
    allSpines.push(...solveIslandSpines(island, nodes, vertPositions, faceAdj, vertToFaces, boundaryFaces));
  });
  return allSpines;
}

/** Convenience wrapper returning the primary topological-diameter medial spine polyline. */
export function computeGeodesicMedialSpine(
  geometry: THREE.BufferGeometry,
  triangleIds: Set<number> | number[],
  weldEpsMm: number = 0.05,
): MedialSpinePolyline {
  return computeGeodesicMedialSpines(geometry, triangleIds, weldEpsMm)[0] ?? { points: [], normals: [], faceIds: [] };
}
