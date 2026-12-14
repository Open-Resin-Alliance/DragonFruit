import * as THREE from 'three';
import { getTriangleCount, getTriangleVertexIndices, getTriangleVertices } from '../core/geometryUtils';

export interface RoiTriangle {
  faceId: number;
  v0: THREE.Vector3;
  v1: THREE.Vector3;
  v2: THREE.Vector3;
  n0: THREE.Vector3;
  n1: THREE.Vector3;
  n2: THREE.Vector3;
  normal: THREE.Vector3;
  area: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface LocalPlaneBasis {
  origin: THREE.Vector3;
  uAxis: THREE.Vector3;
  vAxis: THREE.Vector3;
  planeNormal: THREE.Vector3;
}

const _tri = new THREE.Triangle();
const _closest = new THREE.Vector3();
const _bary = new THREE.Vector3();

/** Extracts world-space ROI triangle records with vertex normals, area, and AABB bounds. */
export function extractRoiTriangles(
  geometry: THREE.BufferGeometry,
  triangleIds: Set<number> | number[],
): RoiTriangle[] {
  const triCount = getTriangleCount(geometry);
  const selected = triangleIds instanceof Set ? Array.from(triangleIds) : triangleIds;
  const normAttr = geometry.getAttribute('normal');
  const out: RoiTriangle[] = [];
  const seen = new Set<number>();

  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cross = new THREE.Vector3();

  for (let i = 0; i < selected.length; i++) {
    const faceId = selected[i];
    if (faceId < 0 || faceId >= triCount || seen.has(faceId)) continue;
    seen.add(faceId);
    if (!getTriangleVertices(geometry, faceId, v0, v1, v2)) continue;

    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    cross.crossVectors(e1, e2);
    const len = cross.length();
    const area = 0.5 * len;
    if (area <= 1e-8) continue;

    const normal = cross.clone().multiplyScalar(1 / len);
    const [i0, i1, i2] = getTriangleVertexIndices(geometry, faceId);
    const readN = (idx: number): THREE.Vector3 => {
      if (!normAttr) return normal.clone();
      const n = new THREE.Vector3(normAttr.getX(idx), normAttr.getY(idx), normAttr.getZ(idx));
      return n.lengthSq() > 1e-8 ? n.normalize() : normal.clone();
    };

    const p0 = v0.clone();
    const p1 = v1.clone();
    const p2 = v2.clone();
    out.push({
      faceId, v0: p0, v1: p1, v2: p2,
      n0: readN(i0), n1: readN(i1), n2: readN(i2),
      normal, area,
      minX: Math.min(p0.x, p1.x, p2.x), maxX: Math.max(p0.x, p1.x, p2.x),
      minY: Math.min(p0.y, p1.y, p2.y), maxY: Math.max(p0.y, p1.y, p2.y),
      minZ: Math.min(p0.z, p1.z, p2.z), maxZ: Math.max(p0.z, p1.z, p2.z),
    });
  }
  return out;
}

/** Snaps an arbitrary 3D point onto the closest location on the ROI triangle manifold. */
export function snapPointToRoiTriangles(
  point: THREE.Vector3,
  fallbackNormal: THREE.Vector3,
  triangles: RoiTriangle[],
): { point: THREE.Vector3; normal: THREE.Vector3; faceId: number; distSq: number } {
  let bestDistSq = Infinity;
  let bestPt = point.clone();
  let bestNorm = fallbackNormal.clone();
  let bestFaceId = triangles.length > 0 ? triangles[0].faceId : 0;

  for (let i = 0; i < triangles.length; i++) {
    const t = triangles[i];
    const dx = point.x < t.minX ? t.minX - point.x : point.x > t.maxX ? point.x - t.maxX : 0;
    const dy = point.y < t.minY ? t.minY - point.y : point.y > t.maxY ? point.y - t.maxY : 0;
    const dz = point.z < t.minZ ? t.minZ - point.z : point.z > t.maxZ ? point.z - t.maxZ : 0;
    if (dx * dx + dy * dy + dz * dz >= bestDistSq) continue;

    _tri.set(t.v0, t.v1, t.v2);
    _tri.closestPointToPoint(point, _closest);
    const d2 = point.distanceToSquared(_closest);
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestPt = _closest.clone();
      bestFaceId = t.faceId;
      _tri.getBarycoord(_closest, _bary);
      if (Number.isFinite(_bary.x) && Number.isFinite(_bary.y) && Number.isFinite(_bary.z)) {
        const interp = new THREE.Vector3()
          .addScaledVector(t.n0, _bary.x)
          .addScaledVector(t.n1, _bary.y)
          .addScaledVector(t.n2, _bary.z);
        bestNorm = interp.lengthSq() > 1e-8 ? interp.normalize() : t.normal.clone();
      } else {
        bestNorm = t.normal.clone();
      }
    }
  }
  return { point: bestPt, normal: bestNorm, faceId: bestFaceId, distSq: bestDistSq };
}

/** Builds an orthonormal local projection plane for an island or ROI patch. */
export function computeLocalPlaneBasis(
  points: THREE.Vector3[],
  normals: THREE.Vector3[],
): LocalPlaneBasis {
  const origin = new THREE.Vector3();
  for (let i = 0; i < points.length; i++) origin.add(points[i]);
  if (points.length > 0) origin.multiplyScalar(1 / points.length);

  const avgN = new THREE.Vector3();
  for (let i = 0; i < normals.length; i++) avgN.add(normals[i]);
  if (avgN.lengthSq() < 1e-8) avgN.set(0, 0, -1);
  else avgN.normalize();

  if (Math.abs(avgN.z) >= 0.92) {
    const uAxis = new THREE.Vector3(1, 0, 0).addScaledVector(avgN, -avgN.x).normalize();
    const vAxis = new THREE.Vector3().crossVectors(avgN, uAxis).normalize();
    return { origin, uAxis, vAxis, planeNormal: avgN };
  }

  const ref = Math.abs(avgN.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const uAxis = new THREE.Vector3().crossVectors(ref, avgN).normalize();
  const vAxis = new THREE.Vector3().crossVectors(avgN, uAxis).normalize();
  return { origin, uAxis, vAxis, planeNormal: avgN };
}

/** Squared Euclidean distance from 3D point `p` to segment `(a, b)`. */
export function distanceSqPointToSegment3D(
  p: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const lenSq = abx * abx + aby * aby + abz * abz;
  if (lenSq <= 1e-12) return p.distanceToSquared(a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / lenSq));
  const qx = a.x + t * abx - p.x;
  const qy = a.y + t * aby - p.y;
  const qz = a.z + t * abz - p.z;
  return qx * qx + qy * qy + qz * qz;
}

/** Projects a 2D plane coordinate `(u, v)` along `planeNormal` onto the ROI triangle set. */
export function projectPlanePointOntoTriangles(
  u: number,
  v: number,
  basis: LocalPlaneBasis,
  triangles: RoiTriangle[],
): { point: THREE.Vector3; normal: THREE.Vector3; faceId: number } | null {
  const rayOrig = basis.origin.clone().addScaledVector(basis.uAxis, u).addScaledVector(basis.vAxis, v);
  const dir = basis.planeNormal;
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const pvec = new THREE.Vector3();
  const tvec = new THREE.Vector3();
  const qvec = new THREE.Vector3();

  let bestAbsT = Infinity;
  let bestHit: { point: THREE.Vector3; normal: THREE.Vector3; faceId: number } | null = null;

  for (let i = 0; i < triangles.length; i++) {
    const tri = triangles[i];
    e1.subVectors(tri.v1, tri.v0);
    e2.subVectors(tri.v2, tri.v0);
    pvec.crossVectors(dir, e2);
    const det = e1.dot(pvec);
    if (Math.abs(det) < 1e-10) continue;
    const invDet = 1 / det;

    tvec.subVectors(rayOrig, tri.v0);
    const bu = tvec.dot(pvec) * invDet;
    if (bu < -1e-5 || bu > 1 + 1e-5) continue;

    qvec.crossVectors(tvec, e1);
    const bv = dir.dot(qvec) * invDet;
    if (bv < -1e-5 || bu + bv > 1 + 1e-5) continue;

    const t = e2.dot(qvec) * invDet;
    if (Math.abs(t) < bestAbsT) {
      bestAbsT = Math.abs(t);
      const bw = Math.max(0, 1 - bu - bv);
      const hitN = new THREE.Vector3()
        .addScaledVector(tri.n0, bw)
        .addScaledVector(tri.n1, bu)
        .addScaledVector(tri.n2, bv);
      if (hitN.lengthSq() > 1e-8) hitN.normalize();
      else hitN.copy(tri.normal);
      bestHit = { point: rayOrig.clone().addScaledVector(dir, t), normal: hitN, faceId: tri.faceId };
    }
  }
  return bestHit;
}

const _fallbackLoopNormal = new THREE.Vector3(0, 0, -1);

/** Uniformly arc-length resamples a closed 3D loop and optionally applies 5-tap circular Gaussian smoothing. */
export function resampleAndSmoothClosedLoop(
  points: THREE.Vector3[],
  normals: THREE.Vector3[],
  targetStepMm: number = 0.20,
  sigmaSteps: number = 0.8,
): { points: THREE.Vector3[]; normals: THREE.Vector3[] } {
  const m = points.length;
  if (m < 3) {
    return {
      points: points.map((p) => p.clone()),
      normals: points.map((_, i) => (normals[i] ?? _fallbackLoopNormal).clone()),
    };
  }

  const cum: number[] = [0];
  for (let i = 0; i < m; i++) cum.push(cum[i] + points[i].distanceTo(points[(i + 1) % m]));
  const L = cum[m];
  if (L <= 1e-5) {
    return {
      points: points.map((p) => p.clone()),
      normals: points.map((_, i) => (normals[i] ?? _fallbackLoopNormal).clone()),
    };
  }

  const step = Math.max(0.05, targetStepMm);
  const N = Math.max(16, Math.min(2048, Math.ceil(L / step)));
  const resampledPts: THREE.Vector3[] = [];
  const resampledNorms: THREE.Vector3[] = [];

  let seg = 0;
  for (let k = 0; k < N; k++) {
    const s = (k * L) / N;
    while (seg < m - 1 && cum[seg + 1] < s) seg++;
    const segLen = cum[seg + 1] - cum[seg];
    const alpha = segLen > 1e-9 ? Math.max(0, Math.min(1, (s - cum[seg]) / segLen)) : 0;
    const next = (seg + 1) % m;
    resampledPts.push(new THREE.Vector3().lerpVectors(points[seg], points[next], alpha));
    const n = new THREE.Vector3().lerpVectors(
      normals[seg] ?? _fallbackLoopNormal,
      normals[next] ?? _fallbackLoopNormal,
      alpha,
    );
    resampledNorms.push(n.lengthSq() > 1e-8 ? n.normalize() : _fallbackLoopNormal.clone());
  }

  if (sigmaSteps <= 1e-6) return { points: resampledPts, normals: resampledNorms };

  const denom = 2 * sigmaSteps * sigmaSteps;
  const w = [-2, -1, 0, 1, 2].map((j) => Math.exp(-(j * j) / denom));
  const invSum = 1 / (w[0] + w[1] + w[2] + w[3] + w[4]);
  const smoothedPts = resampledPts.map((_, i) => {
    const acc = new THREE.Vector3();
    for (let j = -2; j <= 2; j++) acc.addScaledVector(resampledPts[(i + j + N) % N], w[j + 2]);
    return acc.multiplyScalar(invSum);
  });

  return { points: smoothedPts, normals: resampledNorms };
}
