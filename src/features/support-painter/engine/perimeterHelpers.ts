import * as THREE from 'three';
import { insetLoopsByEdt2D, type Loop2DWithZ } from './edtLoopInset2D';
import {
  computeLocalPlaneBasis,
  extractRoiTriangles,
  projectPlanePointOntoTriangles,
  resampleAndSmoothClosedLoop,
  snapPointToRoiTriangles,
  type LocalPlaneBasis,
  type RoiTriangle,
} from './roiSurfaceHelpers';
import { SpatialVertexWelder } from './spatialVertexWelder';

export { computeLocalPlaneBasis, extractRoiTriangles, snapPointToRoiTriangles, type LocalPlaneBasis, type RoiTriangle };

export interface BoundaryIsland {
  islandFaceIds: number[];
  loops: Array<{ points: THREE.Vector3[]; normals: THREE.Vector3[] }>;
}

function buildWeldedLookup(triangles: RoiTriangle[], weldEpsMm: number) {
  const welder = new SpatialVertexWelder(weldEpsMm);
  const triVerts: Array<[number, number, number]> = triangles.map((t) => [
    welder.addVertex(t.v0, t.n0),
    welder.addVertex(t.v1, t.n1),
    welder.addVertex(t.v2, t.n2),
  ]);
  const nArr = welder.buildNormalArray();
  const vertPositions: THREE.Vector3[] = [];
  const vertNormals: THREE.Vector3[] = [];
  for (let i = 0; i < welder.vertexCount; i++) {
    vertPositions.push(new THREE.Vector3(welder.positions[i * 3], welder.positions[i * 3 + 1], welder.positions[i * 3 + 2]));
    vertNormals.push(new THREE.Vector3(nArr[i * 3], nArr[i * 3 + 1], nArr[i * 3 + 2]));
  }
  return { vertPositions, vertNormals, triVerts };
}

/** Multi-island directed half-edge boundary cycle extractor with 50 um vertex welding. */
export function extractBoundaryIslands(
  triangles: RoiTriangle[],
  weldEpsMm: number = 0.05,
): BoundaryIsland[] {
  if (triangles.length === 0) return [];
  const { vertPositions, vertNormals, triVerts } = buildWeldedLookup(triangles, weldEpsMm);

  const edgeToTriIdx = new Map<string, number[]>();
  for (let i = 0; i < triVerts.length; i++) {
    const [a, b, c] = triVerts[i];
    const edges: Array<[number, number]> = [[a, b], [b, c], [c, a]];
    for (let e = 0; e < 3; e++) {
      const [u, v] = edges[e];
      const ek = u < v ? `${u}_${v}` : `${v}_${u}`;
      let list = edgeToTriIdx.get(ek);
      if (!list) edgeToTriIdx.set(ek, (list = []));
      list.push(i);
    }
  }

  const triAdj: number[][] = Array.from({ length: triangles.length }, () => []);
  edgeToTriIdx.forEach((list) => {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        triAdj[list[i]].push(list[j]);
        triAdj[list[j]].push(list[i]);
      }
    }
  });

  const visited = new Uint8Array(triangles.length);
  const islands: BoundaryIsland[] = [];

  for (let start = 0; start < triangles.length; start++) {
    if (visited[start]) continue;
    const comp: number[] = [];
    const q: number[] = [start];
    visited[start] = 1;
    for (let h = 0; h < q.length; h++) {
      const curr = q[h];
      comp.push(curr);
      for (const nb of triAdj[curr]) {
        if (!visited[nb]) { visited[nb] = 1; q.push(nb); }
      }
    }

    const directed = new Set<string>();
    const halfEdges: Array<[number, number]> = [];
    for (const ti of comp) {
      const [a, b, c] = triVerts[ti];
      for (const [u, v] of [[a, b], [b, c], [c, a]] as Array<[number, number]>) {
        if (u === v) continue;
        directed.add(`${u}->${v}`);
        halfEdges.push([u, v]);
      }
    }

    const nextMap = new Map<number, number[]>();
    for (const [u, v] of halfEdges) {
      if (directed.has(`${v}->${u}`)) continue;
      let list = nextMap.get(u);
      if (!list) nextMap.set(u, (list = []));
      list.push(v);
    }

    const usedEdge = new Set<string>();
    const loops: Array<{ points: THREE.Vector3[]; normals: THREE.Vector3[] }> = [];

    nextMap.forEach((outs, startV) => {
      for (const firstNext of outs) {
        const firstKey = `${startV}->${firstNext}`;
        if (usedEdge.has(firstKey)) continue;
        const cycle: number[] = [startV];
        usedEdge.add(firstKey);
        let curr = firstNext;
        let guard = 0;
        while (curr !== startV && guard < halfEdges.length + 2) {
          cycle.push(curr);
          const chosen = (nextMap.get(curr) ?? []).find((c) => !usedEdge.has(`${curr}->${c}`));
          if (chosen === undefined) break;
          usedEdge.add(`${curr}->${chosen}`);
          curr = chosen;
          guard++;
        }
        if (curr === startV && cycle.length >= 3) {
          loops.push({
            points: cycle.map((vid) => vertPositions[vid].clone()),
            normals: cycle.map((vid) => vertNormals[vid].clone()),
          });
        }
      }
    });

    islands.push({ islandFaceIds: comp.map((idx) => triangles[idx].faceId), loops });
  }
  return islands;
}

/** 5-tap 1D Gaussian smoothing for a closed 3D polygon loop. */
export function smoothLoop1DGaussian(loop: THREE.Vector3[], sigma: number = 1.0): THREE.Vector3[] {
  const m = loop.length;
  if (m < 3) return loop.map((p) => p.clone());
  const s = Math.max(0.1, sigma);
  const weights = [-2, -1, 0, 1, 2].map((j) => Math.exp(-(j * j) / (2 * s * s)));
  const wSum = weights.reduce((a, b) => a + b, 0);
  return loop.map((_p, i) => {
    const acc = new THREE.Vector3();
    for (let j = -2; j <= 2; j++) acc.addScaledVector(loop[(i + j + m) % m], weights[j + 2]);
    return acc.multiplyScalar(1 / wSum);
  });
}

/** Detects convex turning peaks and curvature inflection crossings along a closed loop. */
export function detectInflectionApexes(
  loop: THREE.Vector3[],
  normals?: THREE.Vector3[],
  thresholdDeg: number = 15.0,
): number[] {
  const m = loop.length;
  if (m < 3) return [0];

  const rawAngles = loop.map((curr, i) => {
    const prev = loop[(i - 1 + m) % m];
    const next = loop[(i + 1) % m];
    const n = normals?.[i] ?? new THREE.Vector3(0, 0, -1);
    const ePrev = new THREE.Vector3().subVectors(curr, prev);
    const eNext = new THREE.Vector3().subVectors(next, curr);
    if (ePrev.lengthSq() < 1e-12 || eNext.lengthSq() < 1e-12) return 0;
    ePrev.normalize();
    eNext.normalize();
    return Math.atan2(
      new THREE.Vector3().crossVectors(ePrev, eNext).dot(n),
      Math.max(-1, Math.min(1, ePrev.dot(eNext))),
    );
  });

  const kernel = [0.06136, 0.24477, 0.38774, 0.24477, 0.06136];
  const smoothed = rawAngles.map((_a, i) => {
    let sum = 0;
    for (let k = -2; k <= 2; k++) sum += rawAngles[(i + k + m) % m] * kernel[k + 2];
    return sum;
  });

  const thresholdRad = (thresholdDeg * Math.PI) / 180;
  const apexes = new Set<number>();
  for (let i = 0; i < m; i++) {
    const prev = smoothed[(i - 1 + m) % m];
    const curr = smoothed[i];
    if (Math.abs(curr) >= thresholdRad) {
      let isPeak = true;
      for (let k = -2; k <= 2; k++) {
        if (k !== 0 && Math.abs(curr) < Math.abs(smoothed[(i + k + m) % m])) { isPeak = false; break; }
      }
      if (isPeak) apexes.add(i);
    }
    if (prev * curr < 0 && Math.abs(curr - prev) > Math.min(0.04, thresholdRad * 0.2)) {
      apexes.add(Math.abs(curr) < Math.abs(prev) ? i : (i - 1 + m) % m);
    }
  }
  return apexes.size > 0 ? Array.from(apexes).sort((a, b) => a - b) : [0];
}

/** Insets island loops using 2D Meijster EDT on local plane (tangent fallback for curved shells). */
export function insetIslandLoops3D(
  islandLoops: Array<{ points: THREE.Vector3[]; normals: THREE.Vector3[] }>,
  insetMm: number,
  islandTriangles: RoiTriangle[],
  strictDropIfCollapsed: boolean = false,
): Array<{ points: THREE.Vector3[]; normals: THREE.Vector3[] }> {
  if (islandLoops.length === 0 || !(insetMm > 1e-6)) return islandLoops;

  const allPts: THREE.Vector3[] = [];
  const allNorms: THREE.Vector3[] = [];
  for (const lp of islandLoops) {
    for (let i = 0; i < lp.points.length; i++) {
      allPts.push(lp.points[i]);
      allNorms.push(lp.normals[i] ?? new THREE.Vector3(0, 0, -1));
    }
  }

  const basis = computeLocalPlaneBasis(allPts, allNorms);
  let maxOutOfPlane = 0;
  let maxRadius = 0;

  const loops2D: Loop2DWithZ[] = islandLoops.map((lp) =>
    lp.points.map((p) => {
      const rel = new THREE.Vector3().subVectors(p, basis.origin);
      const u = rel.dot(basis.uAxis);
      const v = rel.dot(basis.vAxis);
      const h = rel.dot(basis.planeNormal);
      maxOutOfPlane = Math.max(maxOutOfPlane, Math.abs(h));
      maxRadius = Math.max(maxRadius, Math.hypot(u, v));
      return [u, v, h];
    }),
  );

  const tmpRel = new THREE.Vector3();
  for (const tri of islandTriangles) {
    for (const tv of [tri.v0, tri.v1, tri.v2]) maxOutOfPlane = Math.max(maxOutOfPlane, Math.abs(tmpRel.subVectors(tv, basis.origin).dot(basis.planeNormal)));
  }

  if (maxRadius > 1e-4 && maxOutOfPlane / maxRadius > 0.65 && !strictDropIfCollapsed) {
    const invWeld = 1 / 0.05;
    const vKey = (p: THREE.Vector3) => `${Math.round(p.x * invWeld)}_${Math.round(p.y * invWeld)}_${Math.round(p.z * invWeld)}`;
    const edgeToTri = new Map<string, Array<{ tri: RoiTriangle; vOpp: THREE.Vector3 }>>();
    for (const tri of islandTriangles) {
      const verts: [THREE.Vector3, THREE.Vector3, THREE.Vector3] = [tri.v0, tri.v1, tri.v2];
      const ks = [vKey(tri.v0), vKey(tri.v1), vKey(tri.v2)];
      for (const [ia, ib, ic] of [[0, 1, 2], [1, 2, 0], [2, 0, 1]] as const) {
        const ek = ks[ia] < ks[ib] ? `${ks[ia]}|${ks[ib]}` : `${ks[ib]}|${ks[ia]}`;
        let list = edgeToTri.get(ek);
        if (!list) edgeToTri.set(ek, (list = []));
        list.push({ tri, vOpp: verts[ic] });
      }
    }
    const edgeInward = (pA: THREE.Vector3, pB: THREE.Vector3): THREE.Vector3 | null => {
      const edgeDir = new THREE.Vector3().subVectors(pB, pA);
      if (edgeDir.lengthSq() < 1e-10) return null;
      edgeDir.normalize();
      const kA = vKey(pA), kB = vKey(pB);
      const hit = edgeToTri.get(kA < kB ? `${kA}|${kB}` : `${kB}|${kA}`)?.[0];
      if (!hit) return null;
      const inward = new THREE.Vector3().crossVectors(hit.tri.normal, edgeDir);
      if (inward.lengthSq() < 1e-10) return null;
      inward.normalize();
      const edgeMid = new THREE.Vector3().addVectors(pA, pB).multiplyScalar(0.5);
      if (new THREE.Vector3().subVectors(hit.vOpp, edgeMid).dot(inward) < 0) inward.negate();
      return inward;
    };

    return islandLoops.map((lpRaw) => {
      const lp = resampleAndSmoothClosedLoop(lpRaw.points, lpRaw.normals, 0.25, 0.5);
      const m = lp.points.length;
      const outPts: THREE.Vector3[] = [];
      const outNorms: THREE.Vector3[] = [];
      for (let i = 0; i < m; i++) {
        const pPrev = lp.points[(i - 1 + m) % m];
        const pCurr = lp.points[i];
        const pNext = lp.points[(i + 1) % m];
        const surfN = lp.normals[i] ?? basis.planeNormal;
        const inPrev = edgeInward(pPrev, pCurr);
        const inNext = edgeInward(pCurr, pNext);
        const inward = new THREE.Vector3();
        if (inPrev) inward.add(inPrev);
        if (inNext) inward.add(inNext);
        if (inward.lengthSq() > 1e-10) {
          inward.normalize();
        } else {
          const tangent = new THREE.Vector3().subVectors(pNext, pPrev);
          if (tangent.lengthSq() < 1e-10) tangent.set(1, 0, 0);
          else tangent.normalize();
          inward.crossVectors(surfN, tangent);
          if (inward.lengthSq() > 1e-10) inward.normalize();
          if (inward.dot(new THREE.Vector3().subVectors(basis.origin, pCurr)) < 0) inward.negate();
        }
        const shifted = pCurr.clone().addScaledVector(inward, Math.min(insetMm, 0.5 * maxRadius));
        const snapped = snapPointToRoiTriangles(shifted, surfN, islandTriangles);
        outPts.push(snapped.point);
        outNorms.push(snapped.normal);
      }
      return { points: outPts, normals: outNorms };
    });
  }

  const inset2D = insetLoopsByEdt2D(loops2D, insetMm, { strictDropIfCollapsed });
  return inset2D.map((ring) => {
    const pts: THREE.Vector3[] = [];
    const norms: THREE.Vector3[] = [];
    for (const [u, v, h] of ring) {
      const projected = projectPlanePointOntoTriangles(u, v, basis, islandTriangles);
      if (projected) { pts.push(projected.point); norms.push(projected.normal); continue; }
      const worldPt = basis.origin.clone()
        .addScaledVector(basis.uAxis, u)
        .addScaledVector(basis.vAxis, v)
        .addScaledVector(basis.planeNormal, h);
      const snapped = snapPointToRoiTriangles(worldPt, basis.planeNormal, islandTriangles);
      pts.push(snapped.point);
      norms.push(snapped.normal);
    }
    return { points: pts, normals: norms };
  });
}

/** Extracts opposing-chain midpoint polyline `(A(s) + B(s)) / 2` across a simple closed loop. */
export function extractOpposingPairMidline(
  loopPoints: THREE.Vector3[],
  loopNormals: THREE.Vector3[],
): { points: THREE.Vector3[]; normals: THREE.Vector3[] } {
  const m = loopPoints.length;
  if (m < 4) return { points: loopPoints.map((p) => p.clone()), normals: loopNormals.map((n) => n.clone()) };

  let bestA = 0;
  let bestB = Math.floor(m / 2);
  let maxDistSq = -1;
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      const d2 = loopPoints[i].distanceToSquared(loopPoints[j]);
      if (d2 > maxDistSq) { maxDistSq = d2; bestA = i; bestB = j; }
    }
  }

  const buildChain = (step: 1 | -1) => {
    const pts: THREE.Vector3[] = [];
    const norms: THREE.Vector3[] = [];
    for (let idx = bestA; ; idx = (idx + step + m) % m) {
      pts.push(loopPoints[idx]);
      norms.push(loopNormals[idx] ?? new THREE.Vector3(0, 0, -1));
      if (idx === bestB) break;
    }
    const cum: number[] = [0];
    for (let i = 0; i < pts.length - 1; i++) cum.push(cum[i] + pts[i].distanceTo(pts[i + 1]));
    return { pts, norms, cum, total: cum[cum.length - 1] };
  };

  const cA = buildChain(1);
  const cB = buildChain(-1);
  const sample = (c: typeof cA, t: number) => {
    const target = t * c.total;
    let idx = 0;
    while (idx < c.pts.length - 2 && c.cum[idx + 1] < target) idx++;
    const seg = c.cum[idx + 1] - c.cum[idx];
    const alpha = seg > 1e-6 ? Math.max(0, Math.min(1, (target - c.cum[idx]) / seg)) : 0;
    const p = new THREE.Vector3().lerpVectors(c.pts[idx], c.pts[idx + 1], alpha);
    const n = new THREE.Vector3().lerpVectors(c.norms[idx], c.norms[idx + 1], alpha);
    return { p, n: n.lengthSq() > 1e-8 ? n.normalize() : new THREE.Vector3(0, 0, -1) };
  };

  const samples = Math.max(8, Math.min(64, Math.floor(m / 2)));
  const points: THREE.Vector3[] = [];
  const normals: THREE.Vector3[] = [];
  for (let k = 0; k <= samples; k++) {
    const a = sample(cA, k / samples);
    const b = sample(cB, k / samples);
    points.push(a.p.add(b.p).multiplyScalar(0.5));
    const n = a.n.add(b.n);
    normals.push(n.lengthSq() > 1e-8 ? n.normalize() : new THREE.Vector3(0, 0, -1));
  }
  return { points, normals };
}

/** Extracts continuous dihedral crease ridge polylines from shared internal ROI edges. */
export function extractDihedralRidgePaths(
  triangles: RoiTriangle[],
  thresholdDeg: number = 20.0,
  weldEpsMm: number = 0.05,
): Array<{ points: THREE.Vector3[]; normals: THREE.Vector3[] }> {
  if (triangles.length < 2) return [];
  const { vertPositions, vertNormals, triVerts } = buildWeldedLookup(triangles, weldEpsMm);

  const edgeMap = new Map<string, { a: number; b: number; normals: THREE.Vector3[] }>();
  for (let i = 0; i < triangles.length; i++) {
    const [v0, v1, v2] = triVerts[i];
    for (const [u, v] of [[v0, v1], [v1, v2], [v2, v0]] as Array<[number, number]>) {
      const a = Math.min(u, v);
      const b = Math.max(u, v);
      if (a === b) continue;
      const k = `${a}_${b}`;
      let entry = edgeMap.get(k);
      if (!entry) edgeMap.set(k, (entry = { a, b, normals: [] }));
      entry.normals.push(triangles[i].normal);
    }
  }

  const ridgeAdj = new Map<number, Set<number>>();
  edgeMap.forEach((entry) => {
    if (entry.normals.length < 2) return;
    const dot = Math.max(-1, Math.min(1, entry.normals[0].dot(entry.normals[1])));
    if (Math.acos(dot) * (180 / Math.PI) >= thresholdDeg) {
      if (!ridgeAdj.has(entry.a)) ridgeAdj.set(entry.a, new Set());
      if (!ridgeAdj.has(entry.b)) ridgeAdj.set(entry.b, new Set());
      ridgeAdj.get(entry.a)!.add(entry.b);
      ridgeAdj.get(entry.b)!.add(entry.a);
    }
  });
  if (ridgeAdj.size === 0) return [];

  const visited = new Set<string>();
  const ek = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const paths: Array<{ points: THREE.Vector3[]; normals: THREE.Vector3[] }> = [];

  const traceFrom = (start: number) => {
    const seq: number[] = [start];
    let curr = start;
    while (true) {
      const next = Array.from(ridgeAdj.get(curr) ?? []).find((nb) => !visited.has(ek(curr, nb)));
      if (next === undefined) break;
      visited.add(ek(curr, next));
      seq.push(next);
      curr = next;
      if (curr === start) break;
    }
    if (seq.length >= 2) {
      paths.push({
        points: seq.map((v) => vertPositions[v].clone()),
        normals: seq.map((v) => vertNormals[v].clone()),
      });
    }
  };

  ridgeAdj.forEach((nbs, v) => { if (nbs.size === 1) traceFrom(v); });
  ridgeAdj.forEach((nbs, v) => {
    if (Array.from(nbs).some((nb) => !visited.has(ek(v, nb)))) traceFrom(v);
  });
  return paths;
}
