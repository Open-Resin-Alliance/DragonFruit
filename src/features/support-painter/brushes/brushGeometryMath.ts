import * as THREE from 'three';
import { getSceneClip } from '@/features/slicing/sceneClipStore';
import { getTriangleVertices, resolvePainterGeometry } from '../core/geometryUtils';
import type { BrushSettings } from '../core/types';
import { isLocalTriangleFullyClipped } from './clipAwareRaycast';
import { warmSupportPainterGeometry, type ClientAdjacencyMap, type SupportPainterBufferGeometry } from './meshAdjacency';

export interface TangentFrame {
  tangent: THREE.Vector3;
  bitangent: THREE.Vector3;
  normal: THREE.Vector3;
}

export interface SurfacePatchCandidateOptions {
  normalDotThreshold?: number;
  overhangOnly?: boolean;
  overhangAngleDeg?: number;
}

export function pointToSegment2DSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax, aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-18) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  const dx = px - (ax + t * abx), dy = py - (ay + t * aby);
  return dx * dx + dy * dy;
}

export function pointInTriangle2D(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): boolean {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  return !((d1 < -1e-10 || d2 < -1e-10 || d3 < -1e-10) && (d1 > 1e-10 || d2 > 1e-10 || d3 > 1e-10));
}

export function pointToTriangle2DSq(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  if (pointInTriangle2D(px, py, ax, ay, bx, by, cx, cy)) return 0;
  return Math.min(
    pointToSegment2DSq(px, py, ax, ay, bx, by),
    pointToSegment2DSq(px, py, bx, by, cx, cy),
    pointToSegment2DSq(px, py, cx, cy, ax, ay),
  );
}

function segmentsIntersect2D(
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number,
): boolean {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const o1 = orient(ax, ay, bx, by, cx, cy), o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay), o4 = orient(cx, cy, dx, dy, bx, by);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}

export function segmentToTriangle2DSq(
  s0x: number, s0y: number, s1x: number, s1y: number,
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number,
): number {
  if (
    pointInTriangle2D(s0x, s0y, ax, ay, bx, by, cx, cy) ||
    pointInTriangle2D(s1x, s1y, ax, ay, bx, by, cx, cy) ||
    segmentsIntersect2D(s0x, s0y, s1x, s1y, ax, ay, bx, by) ||
    segmentsIntersect2D(s0x, s0y, s1x, s1y, bx, by, cx, cy) ||
    segmentsIntersect2D(s0x, s0y, s1x, s1y, cx, cy, ax, ay)
  ) return 0;
  return Math.min(
    pointToTriangle2DSq(s0x, s0y, ax, ay, bx, by, cx, cy),
    pointToTriangle2DSq(s1x, s1y, ax, ay, bx, by, cx, cy),
    pointToSegment2DSq(ax, ay, s0x, s0y, s1x, s1y),
    pointToSegment2DSq(bx, by, s0x, s0y, s1x, s1y),
    pointToSegment2DSq(cx, cy, s0x, s0y, s1x, s1y),
  );
}

export function pointInConvexPoly2D(px: number, py: number, vx: Float64Array, vy: Float64Array, n: number): boolean {
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if ((vx[j] - vx[i]) * (py - vy[i]) - (vy[j] - vy[i]) * (px - vx[i]) < -1e-9) return false;
  }
  return true;
}

function separatedOnAxis2D(
  nx: number, ny: number, vx: Float64Array, vy: Float64Array, n: number,
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number,
): boolean {
  let pMin = Infinity, pMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const d = vx[i] * nx + vy[i] * ny;
    if (d < pMin) pMin = d;
    if (d > pMax) pMax = d;
  }
  const ta = ax * nx + ay * ny, tb = bx * nx + by * ny, tc = cx * nx + cy * ny;
  return pMax < Math.min(ta, tb, tc) - 1e-9 || Math.max(ta, tb, tc) < pMin - 1e-9;
}

export function convexPolyTriangleSAT2D(
  vx: Float64Array, vy: Float64Array, n: number,
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number,
): boolean {
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if (separatedOnAxis2D(-(vy[j] - vy[i]), vx[j] - vx[i], vx, vy, n, ax, ay, bx, by, cx, cy)) return false;
  }
  if (separatedOnAxis2D(-(by - ay), bx - ax, vx, vy, n, ax, ay, bx, by, cx, cy)) return false;
  if (separatedOnAxis2D(-(cy - by), cx - bx, vx, vy, n, ax, ay, bx, by, cx, cy)) return false;
  if (separatedOnAxis2D(-(ay - cy), ax - cx, vx, vy, n, ax, ay, bx, by, cx, cy)) return false;
  return true;
}

export function pointToSegment3DSq(
  px: number, py: number, pz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const lenSq = abx * abx + aby * aby + abz * abz;
  if (lenSq <= 1e-18) return (px - ax) * (px - ax) + (py - ay) * (py - ay) + (pz - az) * (pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / lenSq));
  const dx = px - (ax + t * abx), dy = py - (ay + t * aby), dz = pz - (az + t * abz);
  return dx * dx + dy * dy + dz * dz;
}

export function segmentToSegment3DSq(
  p1x: number, p1y: number, p1z: number, q1x: number, q1y: number, q1z: number,
  p2x: number, p2y: number, p2z: number, q2x: number, q2y: number, q2z: number,
): number {
  const d1x = q1x - p1x, d1y = q1y - p1y, d1z = q1z - p1z;
  const d2x = q2x - p2x, d2y = q2y - p2y, d2z = q2z - p2z;
  const rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z, e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0, t = 0;
  if (a <= 1e-18 && e <= 1e-18) return rx * rx + ry * ry + rz * rz;
  if (a <= 1e-18) { t = Math.max(0, Math.min(1, f / e)); }
  else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-18) { s = Math.max(0, Math.min(1, -c / a)); }
    else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z, denom = a * e - b * b;
      s = denom > 1e-18 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.max(0, Math.min(1, -c / a)); }
      else if (t > 1) { t = 1; s = Math.max(0, Math.min(1, (b - c) / a)); }
    }
  }
  const cx = p1x + d1x * s - (p2x + d2x * t), cy = p1y + d1y * s - (p2y + d2y * t), cz = p1z + d1z * s - (p2z + d2z * t);
  return cx * cx + cy * cy + cz * cz;
}

export function computeWorldBrushAabb(centerWorld: THREE.Vector3, extentMm: number, out = new THREE.Box3()): THREE.Box3 {
  const e = Math.max(0.05, extentMm);
  out.min.set(centerWorld.x - e, centerWorld.y - e, centerWorld.z - e);
  out.max.set(centerWorld.x + e, centerWorld.y + e, centerWorld.z + e);
  return out;
}

export function computeWorldCapsuleAabb(p0: THREE.Vector3, p1: THREE.Vector3, extentMm: number, out = new THREE.Box3()): THREE.Box3 {
  const e = Math.max(0.05, extentMm);
  out.min.set(Math.min(p0.x, p1.x) - e, Math.min(p0.y, p1.y) - e, Math.min(p0.z, p1.z) - e);
  out.max.set(Math.max(p0.x, p1.x) + e, Math.max(p0.y, p1.y) + e, Math.max(p0.z, p1.z) + e);
  return out;
}

export function computeStamp2DAabb(
  centerWorld: THREE.Vector3, frame: TangentFrame,
  settings: Pick<BrushSettings, 'stampLengthMm' | 'stampWidthMm'>, out = new THREE.Box3(),
): THREE.Box3 {
  const halfL = Math.max(0.1, settings.stampLengthMm * 0.5), halfW = Math.max(0.1, settings.stampWidthMm * 0.5);
  const slab = Math.max(1.5 * Math.max(halfL, halfW), 1.0);
  const ex = Math.abs(frame.tangent.x) * halfL + Math.abs(frame.bitangent.x) * halfW + Math.abs(frame.normal.x) * slab;
  const ey = Math.abs(frame.tangent.y) * halfL + Math.abs(frame.bitangent.y) * halfW + Math.abs(frame.normal.y) * slab;
  const ez = Math.abs(frame.tangent.z) * halfL + Math.abs(frame.bitangent.z) * halfW + Math.abs(frame.normal.z) * slab;
  out.min.set(centerWorld.x - ex, centerWorld.y - ey, centerWorld.z - ez);
  out.max.set(centerWorld.x + ex, centerWorld.y + ey, centerWorld.z + ez);
  return out;
}

/** Connected-surface BFS broadphase filtering by `dot(nFace, hitNormal) > normalDotThreshold` and world AABB overlap. */
export function collectSurfacePatchCandidates(
  mesh: THREE.Mesh, adj: ClientAdjacencyMap, seedFaces: Iterable<number>,
  hitNormalWorld: THREE.Vector3, aabbWorld: THREE.Box3, options: SurfacePatchCandidateOptions = {},
): number[] {
  const geom = resolvePainterGeometry(mesh) as SupportPainterBufferGeometry | undefined;
  if (!geom || adj.faceCount === 0) return [];
  const normalDotThreshold = options.normalDotThreshold ?? 0.15;
  const cosOverhang = options.overhangOnly ? Math.cos((options.overhangAngleDeg ?? 45) * THREE.MathUtils.DEG2RAD) : -2;
  const clip = getSceneClip(), hasClip = clip.lower !== null || clip.upper !== null;
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3(), faceN = new THREE.Vector3();

  const overlapsAndEligible = (f: number): boolean => {
    if (f < 0 || f >= adj.faceCount) return false;
    faceN.set(adj.flatNormals[f * 3], adj.flatNormals[f * 3 + 1], adj.flatNormals[f * 3 + 2]).applyMatrix3(normalMatrix).normalize();
    if (faceN.dot(hitNormalWorld) <= normalDotThreshold) return false;
    if (options.overhangOnly && -faceN.z < cosOverhang - 1e-6) return false;
    if (!getTriangleVertices(geom, f, vA, vB, vC)) return false;
    if (hasClip && isLocalTriangleFullyClipped(vA, vB, vC, mesh.matrixWorld, clip)) return false;
    vA.applyMatrix4(mesh.matrixWorld); vB.applyMatrix4(mesh.matrixWorld); vC.applyMatrix4(mesh.matrixWorld);
    return (
      Math.max(vA.x, vB.x, vC.x) >= aabbWorld.min.x && Math.min(vA.x, vB.x, vC.x) <= aabbWorld.max.x &&
      Math.max(vA.y, vB.y, vC.y) >= aabbWorld.min.y && Math.min(vA.y, vB.y, vC.y) <= aabbWorld.max.y &&
      Math.max(vA.z, vB.z, vC.z) >= aabbWorld.min.z && Math.min(vA.z, vB.z, vC.z) <= aabbWorld.max.z
    );
  };

  const visited = new Set<number>(), queue: number[] = [], result: number[] = [];
  for (const s of seedFaces) {
    if (s >= 0 && s < adj.faceCount && !visited.has(s) && overlapsAndEligible(s)) { visited.add(s); queue.push(s); }
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    result.push(cur);
    for (let i = adj.neighborOffsets[cur], end = adj.neighborOffsets[cur + 1]; i < end; i++) {
      const nb = adj.neighborData[i];
      if (!visited.has(nb) && overlapsAndEligible(nb)) { visited.add(nb); queue.push(nb); }
    }
  }
  return result;
}

/** BVH shapecast collecting triangles whose local AABB overlaps the inverse-transformed `worldAabb`. */
export function collectWorldAabbFaces(
  mesh: THREE.Mesh, worldAabb: THREE.Box3,
  settings: Pick<BrushSettings, 'overhangOnly' | 'overhangAngleDeg'>, hitNormalFilter?: THREE.Vector3,
): number[] {
  const geom = resolvePainterGeometry(mesh) as SupportPainterBufferGeometry | undefined;
  if (!geom) return [];
  if (!geom.boundsTree) warmSupportPainterGeometry(geom);
  if (!geom.boundsTree) return [];

  const invMatrix = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
  const localBox = new THREE.Box3(), corner = new THREE.Vector3();
  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        corner.set(
          ix ? worldAabb.max.x : worldAabb.min.x,
          iy ? worldAabb.max.y : worldAabb.min.y,
          iz ? worldAabb.max.z : worldAabb.min.z,
        ).applyMatrix4(invMatrix);
        localBox.expandByPoint(corner);
      }
    }
  }

  const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const cosOverhang = Math.cos(settings.overhangAngleDeg * THREE.MathUtils.DEG2RAD);
  const clip = getSceneClip(), faceNormal = new THREE.Vector3(), faces: number[] = [];
  geom.boundsTree.shapecast({
    intersectsBounds: (box) => box.intersectsBox(localBox),
    intersectsTriangle: (tri, faceId) => {
      if (isLocalTriangleFullyClipped(tri.a, tri.b, tri.c, mesh.matrixWorld, clip)) return false;
      if (hitNormalFilter || settings.overhangOnly) {
        tri.getNormal(faceNormal).applyMatrix3(normalMatrix).normalize();
        if (hitNormalFilter && faceNormal.dot(hitNormalFilter) <= 0.15) return false;
        if (settings.overhangOnly && -faceNormal.z < cosOverhang - 1e-6) return false;
      }
      faces.push(faceId);
      return false;
    },
  });
  return faces;
}
