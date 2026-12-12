import * as THREE from 'three';
import { getTriangleVertices } from '../core/geometryUtils';
import { getOrBuildAdjacencyMap, type ClientAdjacencyMap } from './meshAdjacency';

export interface Point2D { x: number; y: number; }

export interface PolygonLassoOptions {
  seedFaceId?: number;
  connectedOnly?: boolean;
  frontFacingOnly?: boolean;
  frontFacingDotThreshold?: number;
  overhangOnly?: boolean;
  overhangAngleDeg?: number;
  tangentOrigin?: THREE.Vector3;
  tangentNormal?: THREE.Vector3;
  includeEdgeOverlap?: boolean;
}

class FaceMinHeap {
  private f: number[] = [];
  private c: number[] = [];
  public get size(): number { return this.f.length; }

  public push(face: number, cost: number): void {
    let i = this.f.length;
    this.f.push(face);
    this.c.push(cost);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.c[p] <= this.c[i]) break;
      [this.f[i], this.f[p]] = [this.f[p], this.f[i]];
      [this.c[i], this.c[p]] = [this.c[p], this.c[i]];
      i = p;
    }
  }

  public pop(): { face: number; cost: number } | undefined {
    const n = this.f.length;
    if (n === 0) return undefined;
    const face = this.f[0], cost = this.c[0];
    const lf = this.f.pop()!, lc = this.c.pop()!;
    if (n > 1) {
      this.f[0] = lf;
      this.c[0] = lc;
      for (let i = 0, len = n - 1; ;) {
        const l = (i << 1) + 1, r = l + 1;
        let s = i;
        if (l < len && this.c[l] < this.c[s]) s = l;
        if (r < len && this.c[r] < this.c[s]) s = r;
        if (s === i) break;
        [this.f[i], this.f[s]] = [this.f[s], this.f[i]];
        [this.c[i], this.c[s]] = [this.c[s], this.c[i]];
        i = s;
      }
    }
    return { face, cost };
  }
}

function centroidDistance(adj: ClientAdjacencyMap, fA: number, fB: number): number {
  const a = fA * 3, b = fB * 3;
  return Math.hypot(
    adj.flatCentroids[b] - adj.flatCentroids[a],
    adj.flatCentroids[b + 1] - adj.flatCentroids[a + 1],
    adj.flatCentroids[b + 2] - adj.flatCentroids[a + 2],
  );
}

/**
 * Computes the shortest geodesic face path between `startFaceId` and `endFaceId` via
 * Dijkstra's algorithm over face-centroid Euclidean edge distances.
 */
export function computeGeodesicFacePath(
  adj: ClientAdjacencyMap,
  startFaceId: number,
  endFaceId: number,
  maxVisited: number = adj.faceCount,
): number[] {
  if (startFaceId < 0 || startFaceId >= adj.faceCount || endFaceId < 0 || endFaceId >= adj.faceCount) return [];
  if (startFaceId === endFaceId) return [startFaceId];

  const visitLimit = Math.max(1, Math.floor(maxVisited));
  const dists = new Map<number, number>([[startFaceId, 0]]);
  const prev = new Map<number, number>();
  const heap = new FaceMinHeap();
  heap.push(startFaceId, 0);

  let settled = 0;
  while (heap.size > 0) {
    const top = heap.pop()!;
    if (top.cost > (dists.get(top.face) ?? Infinity)) continue;
    if (top.face === endFaceId) break;
    if (++settled >= visitLimit) break;

    const neighbors = adj.faceToFaces[top.face];
    if (!neighbors) continue;
    for (let i = 0; i < neighbors.length; i++) {
      const nb = neighbors[i], nextCost = top.cost + centroidDistance(adj, top.face, nb);
      if (nextCost < (dists.get(nb) ?? Infinity)) { dists.set(nb, nextCost); prev.set(nb, top.face); heap.push(nb, nextCost); }
    }
  }

  if (!prev.has(endFaceId)) return [];
  const path: number[] = [];
  for (let curr: number | undefined = endFaceId; curr !== undefined; curr = prev.get(curr)) path.push(curr);
  return path.reverse();
}

/** Multi-source Dijkstra dilation expanding `seedFaces` into a geodesic ribbon within `radiusMm`. */
export function dilateFacesByRadiusMm(
  adj: ClientAdjacencyMap,
  seedFaces: Iterable<number>,
  radiusMm: number,
  scaleMmPerUnit: number = 1,
): number[] {
  const validSeeds = new Set<number>();
  for (const f of seedFaces) {
    if (f >= 0 && f < adj.faceCount) validSeeds.add(f);
  }
  if (validSeeds.size === 0) return [];
  if (radiusMm <= 0) return Array.from(validSeeds);

  const scale = Math.max(1e-6, scaleMmPerUnit);
  const dists = new Map<number, number>();
  const heap = new FaceMinHeap();
  for (const seed of validSeeds) {
    dists.set(seed, 0);
    heap.push(seed, 0);
  }

  const result: number[] = [];
  const emitted = new Set<number>();
  while (heap.size > 0) {
    const top = heap.pop()!;
    if (top.cost > radiusMm) break;
    if (top.cost > (dists.get(top.face) ?? Infinity)) continue;
    if (!emitted.has(top.face)) {
      emitted.add(top.face);
      result.push(top.face);
    }

    const neighbors = adj.faceToFaces[top.face];
    if (!neighbors) continue;
    for (let i = 0; i < neighbors.length; i++) {
      const nb = neighbors[i];
      const nextCost = top.cost + centroidDistance(adj, top.face, nb) * scale;
      if (nextCost <= radiusMm && nextCost < (dists.get(nb) ?? Infinity)) {
        dists.set(nb, nextCost);
        heap.push(nb, nextCost);
      }
    }
  }
  return result;
}

function isPointInPolygon2D(px: number, py: number, poly: ReadonlyArray<Point2D>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInTriangle2D(
  px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number,
): boolean {
  const v0x = cx - ax, v0y = cy - ay, v1x = bx - ax, v1y = by - ay, v2x = px - ax, v2y = py - ay;
  const d00 = v0x * v0x + v0y * v0y, d01 = v0x * v1x + v0y * v1y, d02 = v0x * v2x + v0y * v2y;
  const d11 = v1x * v1x + v1y * v1y, d12 = v1x * v2x + v1y * v2y;
  const denom = d00 * d11 - d01 * d01;
  if (Math.abs(denom) < 1e-10) return false;
  const inv = 1 / denom;
  const u = (d11 * d02 - d01 * d12) * inv;
  const v = (d00 * d12 - d01 * d02) * inv;
  return u >= -1e-5 && v >= -1e-5 && u + v <= 1 + 1e-5;
}

function segmentsIntersect2D(
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number,
): boolean {
  const det = (bx - ax) * (dy - cy) - (dx - cx) * (by - ay);
  if (Math.abs(det) < 1e-10) return false;
  const t = ((cx - ax) * (dy - cy) - (dx - cx) * (cy - ay)) / det;
  const u = ((cx - ax) * (by - ay) - (bx - ax) * (cy - ay)) / det;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

function triangleOverlapsPolygon2D(
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number, poly: ReadonlyArray<Point2D>,
): boolean {
  if (isPointInPolygon2D(ax, ay, poly) || isPointInPolygon2D(bx, by, poly) || isPointInPolygon2D(cx, cy, poly)) {
    return true;
  }
  for (let i = 0; i < poly.length; i++) {
    if (pointInTriangle2D(poly[i].x, poly[i].y, ax, ay, bx, by, cx, cy)) return true;
  }
  const tx = [ax, bx, cx], ty = [ay, by, cy];
  for (let i = 0; i < 3; i++) {
    const ni = (i + 1) % 3;
    for (let j = 0; j < poly.length; j++) {
      const nj = (j + 1) % poly.length;
      if (segmentsIntersect2D(tx[i], ty[i], tx[ni], ty[ni], poly[j].x, poly[j].y, poly[nj].x, poly[nj].y)) return true;
    }
  }
  return false;
}

/**
 * Selects mesh faces inside a 2D closed polygon lasso in camera NDC space (when `camera` is provided)
 * or local tangent-plane space (when `camera` is omitted), with front-facing culling and optional
 * connected-component filtering from `options.seedFaceId`.
 */
export function walkPolygonLasso(
  geometry: THREE.BufferGeometry,
  mesh: THREE.Mesh,
  camera: THREE.Camera | null | undefined,
  polygon2D: ReadonlyArray<Point2D>,
  options: PolygonLassoOptions = {},
): number[] {
  if (polygon2D.length < 3) return [];
  const adj = getOrBuildAdjacencyMap(geometry);
  if (adj.faceCount === 0) return [];

  mesh.updateMatrixWorld(true);
  if (camera) camera.updateMatrixWorld(true);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < polygon2D.length; i++) {
    const { x, y } = polygon2D[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  const frontFacingOnly = options.frontFacingOnly ?? true;
  const frontDotThreshold = options.frontFacingDotThreshold ?? 0.05;
  const includeEdgeOverlap = options.includeEdgeOverlap ?? true;
  const overhangOnly = options.overhangOnly ?? false;
  const cosOverhang = Math.cos((options.overhangAngleDeg ?? 45) * THREE.MathUtils.DEG2RAD);

  const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const worldDown = new THREE.Vector3(0, 0, -1);
  const isOrtho = Boolean(camera && (camera as THREE.OrthographicCamera).isOrthographicCamera);
  const camPos = camera ? new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld) : null;
  const orthoToCam = camera && isOrtho
    ? new THREE.Vector3(0, 0, 1).transformDirection(camera.matrixWorld).normalize()
    : null;

  const seedValid = options.seedFaceId !== undefined && options.seedFaceId >= 0 && options.seedFaceId < adj.faceCount;
  const tangentOrigin = options.tangentOrigin
    ? options.tangentOrigin.clone()
    : seedValid ? adj.faceCentroids[options.seedFaceId!].clone() : new THREE.Vector3();
  const tangentNormal = (
    options.tangentNormal
      ? options.tangentNormal.clone()
      : seedValid ? adj.faceNormals[options.seedFaceId!].clone() : new THREE.Vector3(0, 0, 1)
  ).normalize();
  const refAxis = Math.abs(tangentNormal.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  const tangentU = new THREE.Vector3().crossVectors(refAxis, tangentNormal).normalize();
  const tangentV = new THREE.Vector3().crossVectors(tangentNormal, tangentU).normalize();

  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
  const cLocal = new THREE.Vector3(), cWorld = new THREE.Vector3();
  const nLocal = new THREE.Vector3(), nWorld = new THREE.Vector3();
  const toCam = new THREE.Vector3(), rel = new THREE.Vector3();

  const projectPoint = (localPt: THREE.Vector3, out: Point2D): boolean => {
    if (camera) {
      cWorld.copy(localPt).applyMatrix4(mesh.matrixWorld).project(camera);
      if (cWorld.z < -1 || cWorld.z > 1) return false;
      out.x = cWorld.x;
      out.y = cWorld.y;
      return true;
    }
    rel.subVectors(localPt, tangentOrigin);
    out.x = rel.dot(tangentU);
    out.y = rel.dot(tangentV);
    return true;
  };

  const pCenter: Point2D = { x: 0, y: 0 }, pA: Point2D = { x: 0, y: 0 }, pB: Point2D = { x: 0, y: 0 }, pC: Point2D = { x: 0, y: 0 };
  const matched = new Set<number>();

  for (let f = 0; f < adj.faceCount; f++) {
    const base = f * 3;
    nLocal.set(adj.flatNormals[base], adj.flatNormals[base + 1], adj.flatNormals[base + 2]);
    if (nLocal.lengthSq() <= 1e-12) continue;
    nWorld.copy(nLocal).applyMatrix3(normalMatrix).normalize();
    if (overhangOnly && nWorld.dot(worldDown) < cosOverhang - 1e-6) continue;

    cLocal.set(adj.flatCentroids[base], adj.flatCentroids[base + 1], adj.flatCentroids[base + 2]);
    if (frontFacingOnly) {
      if (camera && camPos) {
        if (orthoToCam) {
          if (orthoToCam.dot(nWorld) <= frontDotThreshold) continue;
        } else {
          toCam.copy(cLocal).applyMatrix4(mesh.matrixWorld).subVectors(camPos, toCam).normalize();
          if (toCam.dot(nWorld) <= frontDotThreshold) continue;
        }
      } else if (nLocal.dot(tangentNormal) <= frontDotThreshold) {
        continue;
      }
    }

    if (
      projectPoint(cLocal, pCenter) &&
      pCenter.x >= minX && pCenter.x <= maxX && pCenter.y >= minY && pCenter.y <= maxY &&
      isPointInPolygon2D(pCenter.x, pCenter.y, polygon2D)
    ) {
      matched.add(f);
      continue;
    }

    if (!includeEdgeOverlap || !getTriangleVertices(geometry, f, vA, vB, vC)) continue;
    if (!projectPoint(vA, pA) || !projectPoint(vB, pB) || !projectPoint(vC, pC)) continue;
    if (
      Math.max(pA.x, pB.x, pC.x) < minX || Math.min(pA.x, pB.x, pC.x) > maxX ||
      Math.max(pA.y, pB.y, pC.y) < minY || Math.min(pA.y, pB.y, pC.y) > maxY
    ) {
      continue;
    }
    if (triangleOverlapsPolygon2D(pA.x, pA.y, pB.x, pB.y, pC.x, pC.y, polygon2D)) matched.add(f);
  }

  const connectedOnly = options.connectedOnly ?? (options.seedFaceId !== undefined);
  if (!connectedOnly || options.seedFaceId === undefined) return Array.from(matched);
  if (!matched.has(options.seedFaceId)) return [];

  const connected: number[] = [];
  const visited = new Set<number>([options.seedFaceId]);
  const queue: number[] = [options.seedFaceId];
  for (let head = 0; head < queue.length; head++) {
    const curr = queue[head];
    connected.push(curr);
    for (const nb of adj.faceToFaces[curr] ?? []) {
      if (!visited.has(nb) && matched.has(nb)) {
        visited.add(nb);
        queue.push(nb);
      }
    }
  }
  return connected;
}
