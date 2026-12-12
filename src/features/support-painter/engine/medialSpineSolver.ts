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

function solveIslandSpines(
  island: number[],
  nodes: Map<number, SpineNode>,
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

  const toPoly = (faces: number[]): MedialSpinePolyline => ({
    points: faces.map((f) => nodes.get(f)!.centroid.clone()),
    normals: faces.map((f) => nodes.get(f)!.normal.clone()),
    faceIds: faces,
  });

  const polylines: MedialSpinePolyline[] = [toPoly(mainFaces)];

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
    if (branch.length >= 2) polylines.push(toPoly(branch));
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
  let nextId = 0;
  const weldPos = (p: THREE.Vector3): number => {
    const k = `${Math.round(p.x * invCell)}_${Math.round(p.y * invCell)}_${Math.round(p.z * invCell)}`;
    const existing = weldMap.get(k);
    if (existing !== undefined) return existing;
    weldMap.set(k, nextId);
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
    allSpines.push(...solveIslandSpines(island, nodes, faceAdj, vertToFaces, boundaryFaces));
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
