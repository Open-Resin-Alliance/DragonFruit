import * as THREE from 'three';
import { getTriangleVertices, resolvePainterGeometry } from '../core/geometryUtils';
import { isSmartFillBrushShape, type BrushSettings, type SmartFillMode } from '../core/types';
import { getOrBuildAdjacencyMap, getOrComputeMacroNormals, type ClientAdjacencyMap } from './meshAdjacency';
import { getFloodScratchPool, infillSliversAndHoles, nextStampGen, type InfillOptions } from './smartFillInfill';

export { infillSliversAndHoles, type InfillOptions };
export type RidgeConvexity = 'convex' | 'concave' | 'both';

export interface SmartFillOptions {
  mode?: SmartFillMode;
  dihedralAngleDeg?: number;
  overhangOnly?: boolean;
  overhangAngleDeg?: number;
  matrixWorld?: THREE.Matrix4;
  ridgeAngleDeg?: number;
  ridgeConvexity?: RidgeConvexity;
  infillSlivers?: boolean;
  infillHoles?: boolean;
  maxHoleFaces?: number;
  useMacroNormals?: boolean;
  macroNormalIterations?: number;
  macroNormalLambda?: number;
  normalsOverride?: Float32Array;
  maxFaces?: number;
  maxDurationMs?: number;
}

export interface SmartFillFloodResult {
  faces: number[];
  coreStamp: Uint32Array;
  coreGen: number;
  truncated: boolean;
  seedNormal: [number, number, number];
  seedPlaneDist: number;
  maxSeedDevRad: number;
}

export interface SmartSurfaceOptions {
  dihedralAngleDeg?: number;
  cameraDir?: THREE.Vector3;
  overhangOnly?: boolean;
  overhangAngleDeg?: number;
  useMacroNormals?: boolean;
}

const EMPTY_STAMP = new Uint32Array(0);

function getLocalDownVector(matrixWorld?: THREE.Matrix4): THREE.Vector3 {
  const down = new THREE.Vector3(0, 0, -1);
  if (!matrixWorld) return down;
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrixWorld);
  const invNormal = new THREE.Matrix3().copy(normalMatrix).invert();
  return down.applyMatrix3(invNormal).normalize();
}

function isFaceOverhangAllowed(
  normals: Float32Array, faceId: number, localDown: THREE.Vector3, cosOverhang: number,
): boolean {
  const b = faceId * 3;
  return normals[b] * localDown.x + normals[b + 1] * localDown.y + normals[b + 2] * localDown.z >= cosOverhang - 1e-6;
}

function normalDot(normals: Float32Array, fA: number, fB: number): number {
  const a = fA * 3, b = fB * 3;
  const dot = normals[a] * normals[b] + normals[a + 1] * normals[b + 1] + normals[a + 2] * normals[b + 2];
  return dot > 1 ? 1 : dot < -1 ? -1 : dot;
}

function isCreasePair(
  map: ClientAdjacencyMap, normals: Float32Array, fA: number, fB: number,
  minDihedralRad: number, convexity: RidgeConvexity,
): boolean {
  if (Math.acos(normalDot(normals, fA, fB)) < minDihedralRad) return false;
  if (convexity === 'both') return true;
  const a = fA * 3, b = fB * 3;
  const signedProj =
    (map.flatCentroids[b] - map.flatCentroids[a]) * normals[a] +
    (map.flatCentroids[b + 1] - map.flatCentroids[a + 1]) * normals[a + 1] +
    (map.flatCentroids[b + 2] - map.flatCentroids[a + 2]) * normals[a + 2];
  return convexity === 'convex' ? signedProj < -1e-4 : signedProj > 1e-4;
}

function isFaceOnRidge(
  map: ClientAdjacencyMap, normals: Float32Array, faceId: number,
  minDihedralRad: number, convexity: RidgeConvexity,
): boolean {
  const offsets = map.neighborOffsets, data = map.neighborData;
  for (let i = offsets[faceId], end = offsets[faceId + 1]; i < end; i++) {
    if (isCreasePair(map, normals, faceId, data[i], minDihedralRad, convexity)) return true;
  }
  return false;
}

/** Traverses contiguous sharp ridge/crease faces where adjacent dihedral >= `minDihedralDeg`. */
export function walkRidgeEdge(
  map: ClientAdjacencyMap,
  seedFace: number,
  minDihedralDeg: number = 30,
  convexity: RidgeConvexity = 'convex',
  maxTurnAngleDeg: number = 45,
  normalsOverride?: Float32Array,
  maxFaces?: number,
  maxDurationMs?: number,
): number[] {
  return walkRidgeEdgeInternal(map, seedFace, minDihedralDeg, convexity, maxTurnAngleDeg, normalsOverride, maxFaces, maxDurationMs).faces;
}

function walkRidgeEdgeInternal(
  map: ClientAdjacencyMap, seedFace: number, minDihedralDeg: number, convexity: RidgeConvexity,
  maxTurnAngleDeg: number, normalsOverride?: Float32Array, maxFaces?: number, maxDurationMs?: number,
): { faces: number[]; truncated: boolean } {
  if (seedFace < 0 || seedFace >= map.faceCount) return { faces: [], truncated: false };
  const normals = normalsOverride ?? map.flatNormals;
  const minDihedralRad = THREE.MathUtils.DEG2RAD * minDihedralDeg;
  const cosMaxTurn = Math.cos(THREE.MathUtils.DEG2RAD * maxTurnAngleDeg);
  if (!isFaceOnRidge(map, normals, seedFace, minDihedralRad, convexity)) return { faces: [], truncated: false };

  const pool = getFloodScratchPool(map);
  pool.visitedGen = nextStampGen(pool.visited, pool.visitedGen);
  const vGen = pool.visitedGen, visited = pool.visited, queue = pool.queue;
  const offsets = map.neighborOffsets, data = map.neighborData;
  const t0 = maxDurationMs !== undefined ? performance.now() : 0;

  visited[seedFace] = vGen;
  queue[0] = seedFace;
  let tail = 1;
  let truncated = false;

  for (let head = 0; head < tail; head++) {
    if (maxDurationMs !== undefined && head > 0 && (head & 255) === 0 && performance.now() - t0 > maxDurationMs) {
      truncated = true; break;
    }
    const curr = queue[head];
    for (let i = offsets[curr], end = offsets[curr + 1]; i < end; i++) {
      const adj = data[i];
      if (visited[adj] === vGen) continue;
      if (
        isCreasePair(map, normals, curr, adj, minDihedralRad, convexity) ||
        (isFaceOnRidge(map, normals, adj, minDihedralRad, convexity) && normalDot(normals, curr, adj) >= cosMaxTurn - 1e-6)
      ) {
        if (maxFaces !== undefined && tail >= maxFaces) { truncated = true; break; }
        visited[adj] = vGen;
        queue[tail++] = adj;
      }
    }
    if (truncated) break;
  }

  const faces = new Array<number>(tail);
  for (let i = 0; i < tail; i++) faces[i] = queue[i];
  return { faces, truncated };
}

/** 5-mode flood-fill returning pre-infill core generation stamps, seed metadata, and truncation flag. */
export function walkSmartFillWithMeta(
  map: ClientAdjacencyMap, seed: number, options: SmartFillOptions = {},
): SmartFillFloodResult {
  if (seed < 0 || seed >= map.faceCount) {
    return { faces: [], coreStamp: EMPTY_STAMP, coreGen: 0, truncated: false, seedNormal: [0, 0, 1], seedPlaneDist: 0, maxSeedDevRad: 0 };
  }

  const mode: SmartFillMode = options.mode ?? 'planar';
  const dihedralAngleDeg = options.dihedralAngleDeg ?? 40;
  const overhangOnly = options.overhangOnly ?? false;
  const overhangAngleDeg = options.overhangAngleDeg ?? 45;
  const ridgeAngleDeg = options.ridgeAngleDeg ?? 30;
  const ridgeConvexity: RidgeConvexity = options.ridgeConvexity ?? 'convex';
  const infillSlivers = options.infillSlivers ?? true;
  const infillHoles = options.infillHoles ?? true;
  const maxFaces = options.maxFaces;
  const maxDurationMs = options.maxDurationMs;

  const normals = options.normalsOverride
    ?? (options.useMacroNormals
      ? getOrComputeMacroNormals(map, options.macroNormalIterations ?? 15, options.macroNormalLambda ?? 0.5)
      : map.flatNormals);

  const s = seed * 3;
  const sNx = normals[s], sNy = normals[s + 1], sNz = normals[s + 2];
  const seedNormal: [number, number, number] = [sNx, sNy, sNz];
  const seedPlaneDist = map.flatCentroids[s] * sNx + map.flatCentroids[s + 1] * sNy + map.flatCentroids[s + 2] * sNz;

  const pool = getFloodScratchPool(map);
  pool.coreGen = nextStampGen(pool.coreStamp, pool.coreGen);
  const coreGen = pool.coreGen, coreStamp = pool.coreStamp;

  const localDown = getLocalDownVector(options.matrixWorld);
  const cosOverhang = Math.cos(overhangAngleDeg * THREE.MathUtils.DEG2RAD);
  if (overhangOnly && !isFaceOverhangAllowed(normals, seed, localDown, cosOverhang)) {
    return { faces: [], coreStamp, coreGen, truncated: false, seedNormal, seedPlaneDist, maxSeedDevRad: 0 };
  }

  let results: number[] = [];
  let truncated = false;
  let minSeedDot = 1;

  if (mode === 'ridge') {
    const ridgeRes = walkRidgeEdgeInternal(map, seed, ridgeAngleDeg, ridgeConvexity, 45, normals, maxFaces, maxDurationMs);
    truncated = ridgeRes.truncated;
    results = overhangOnly ? ridgeRes.faces.filter((f) => isFaceOverhangAllowed(normals, f, localDown, cosOverhang)) : ridgeRes.faces;
    for (let i = 0; i < results.length; i++) coreStamp[results[i]] = coreGen;
  } else if (mode === 'coplanar') {
    const cosTol = Math.cos(2.0 * THREE.MathUtils.DEG2RAD), distTol = 0.10;
    const sCx = map.flatCentroids[s], sCy = map.flatCentroids[s + 1], sCz = map.flatCentroids[s + 2];
    const t0 = maxDurationMs !== undefined ? performance.now() : 0;

    for (let f = 0; f < map.faceCount; f++) {
      if (maxDurationMs !== undefined && f > 0 && (f & 255) === 0 && performance.now() - t0 > maxDurationMs) {
        truncated = true; break;
      }
      const b = f * 3;
      const dot = normals[b] * sNx + normals[b + 1] * sNy + normals[b + 2] * sNz;
      if (dot < cosTol) continue;
      const planeDist = Math.abs(
        (map.flatCentroids[b] - sCx) * sNx + (map.flatCentroids[b + 1] - sCy) * sNy + (map.flatCentroids[b + 2] - sCz) * sNz,
      );
      if (planeDist > distTol) continue;
      if (overhangOnly && !isFaceOverhangAllowed(normals, f, localDown, cosOverhang)) continue;
      if (maxFaces !== undefined && results.length >= maxFaces) { truncated = true; break; }
      coreStamp[f] = coreGen;
      results.push(f);
      if (dot < minSeedDot) minSeedDot = dot;
    }
  } else {
    const cosMaxDihedral = Math.cos(THREE.MathUtils.DEG2RAD * dihedralAngleDeg);
    const offsets = map.neighborOffsets, data = map.neighborData, queue = pool.queue;
    const t0 = maxDurationMs !== undefined ? performance.now() : 0;

    coreStamp[seed] = coreGen;
    queue[0] = seed;
    let tail = 1;

    for (let head = 0; head < tail; head++) {
      if (maxDurationMs !== undefined && head > 0 && (head & 255) === 0 && performance.now() - t0 > maxDurationMs) {
        truncated = true; break;
      }
      const curr = queue[head];
      for (let i = offsets[curr], end = offsets[curr + 1]; i < end; i++) {
        const nb = data[i];
        if (coreStamp[nb] === coreGen) continue;
        if (mode === 'smooth' && normalDot(normals, curr, nb) < cosMaxDihedral - 1e-6) continue;
        if (mode === 'planar') {
          const seedDot = normalDot(normals, seed, nb);
          if (seedDot < cosMaxDihedral - 1e-6 || normalDot(normals, curr, nb) < cosMaxDihedral - 1e-6) continue;
          if (seedDot < minSeedDot) minSeedDot = seedDot;
        }
        if (overhangOnly && !isFaceOverhangAllowed(normals, nb, localDown, cosOverhang)) continue;
        if (maxFaces !== undefined && tail >= maxFaces) { truncated = true; break; }
        coreStamp[nb] = coreGen;
        queue[tail++] = nb;
      }
      if (truncated) break;
    }
    results = new Array<number>(tail);
    for (let i = 0; i < tail; i++) results[i] = queue[i];
  }

  if (!truncated && (infillSlivers || infillHoles) && mode !== 'ridge' && mode !== 'shell' && results.length > 0) {
    const cosMaxDihedral = mode === 'coplanar'
      ? Math.cos(2.0 * THREE.MathUtils.DEG2RAD)
      : Math.cos(THREE.MathUtils.DEG2RAD * dihedralAngleDeg);
    results = infillSliversAndHoles(map, results, {
      infillSlivers,
      infillHoles,
      maxHoleFaces: options.maxHoleFaces,
      normals,
      seedNormal,
      cosMaxDihedral,
      requireSeedDot: mode === 'planar' || mode === 'coplanar',
      coplanarPlane: mode === 'coplanar'
        ? { dist: seedPlaneDist, centroids: map.flatCentroids, distTol: 0.10 }
        : undefined,
    });
    if (overhangOnly) results = results.filter((f) => isFaceOverhangAllowed(normals, f, localDown, cosOverhang));
  }

  const maxSeedDevRad = Math.acos(minSeedDot > 1 ? 1 : minSeedDot < -1 ? -1 : minSeedDot);
  return { faces: results, coreStamp, coreGen, truncated, seedNormal, seedPlaneDist, maxSeedDevRad };
}

/** 5-mode flood-fill (`planar`, `smooth`, `shell`, `coplanar`, `ridge`) from `seed`. */
export function walkSmartFill(map: ClientAdjacencyMap, seed: number, options: SmartFillOptions = {}): number[] {
  return walkSmartFillWithMeta(map, seed, options).faces;
}

/** Traverses a local surface neighborhood within `maxRadius` (mesh local units) of `seedPoint`. */
export function walkSmartSurface(
  seedFace: number, maxRadius: number, seedPoint: THREE.Vector3, mesh: THREE.Mesh, options: SmartSurfaceOptions = {},
): { faceIds: Set<number>; boundaryFaceIds: Set<number> } {
  const faceIds = new Set<number>(), boundaryFaceIds = new Set<number>();
  const geom = resolvePainterGeometry(mesh);
  if (!geom) return { faceIds, boundaryFaceIds };

  const map = getOrBuildAdjacencyMap(geom);
  if (seedFace < 0 || seedFace >= map.faceCount) return { faceIds, boundaryFaceIds };

  const dihedralAngleDeg = options.dihedralAngleDeg ?? 40;
  const overhangOnly = options.overhangOnly ?? false;
  const overhangAngleDeg = options.overhangAngleDeg ?? 45;
  const normals = options.useMacroNormals ? getOrComputeMacroNormals(map) : map.flatNormals;

  const cosMaxDihedral = Math.cos(THREE.MathUtils.DEG2RAD * dihedralAngleDeg);
  const towardsCamera = options.cameraDir ? options.cameraDir.clone().negate().normalize() : null;
  const localDown = getLocalDownVector(mesh.matrixWorld);
  const cosOverhang = Math.cos(overhangAngleDeg * THREE.MathUtils.DEG2RAD);
  if (overhangOnly && !isFaceOverhangAllowed(normals, seedFace, localDown, cosOverhang)) {
    return { faceIds, boundaryFaceIds };
  }

  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
  const tri = new THREE.Triangle(), closest = new THREE.Vector3();
  const pool = getFloodScratchPool(map);
  pool.visitedGen = nextStampGen(pool.visited, pool.visitedGen);
  const vGen = pool.visitedGen, visited = pool.visited, queue = pool.queue;
  const offsets = map.neighborOffsets, data = map.neighborData;

  visited[seedFace] = vGen;
  queue[0] = seedFace;
  let tail = 1;

  for (let head = 0; head < tail; head++) {
    const curr = queue[head];
    if (!getTriangleVertices(geom, curr, vA, vB, vC)) continue;
    tri.set(vA, vB, vC);
    const allInside = vA.distanceTo(seedPoint) <= maxRadius && vB.distanceTo(seedPoint) <= maxRadius && vC.distanceTo(seedPoint) <= maxRadius;
    tri.closestPointToPoint(seedPoint, closest);
    if (allInside) faceIds.add(curr);
    else if (closest.distanceTo(seedPoint) <= maxRadius || curr === seedFace) boundaryFaceIds.add(curr);

    for (let i = offsets[curr], end = offsets[curr + 1]; i < end; i++) {
      const nb = data[i];
      if (visited[nb] === vGen) continue;
      if (overhangOnly && !isFaceOverhangAllowed(normals, nb, localDown, cosOverhang)) continue;
      if (normalDot(normals, curr, nb) < cosMaxDihedral - 1e-6) continue;
      if (towardsCamera) {
        const n = nb * 3;
        if (map.flatNormals[n] * towardsCamera.x + map.flatNormals[n + 1] * towardsCamera.y + map.flatNormals[n + 2] * towardsCamera.z <= 0.05) continue;
      }
      if (!getTriangleVertices(geom, nb, vA, vB, vC)) continue;
      tri.set(vA, vB, vC).closestPointToPoint(seedPoint, closest);
      if (closest.distanceTo(seedPoint) <= maxRadius) {
        visited[nb] = vGen;
        queue[tail++] = nb;
      }
    }
  }
  return { faceIds, boundaryFaceIds };
}

/** Proposes a contiguous face selection from `seedFaceIndex` using active `BrushSettings`. */
export function proposeRegionOnClient(
  map: ClientAdjacencyMap,
  seedFaceIndex: number,
  settings: Pick<
    BrushSettings,
    'shape' | 'smartFillMode' | 'dihedralAngleDeg' | 'overhangOnly' | 'overhangAngleDeg' | 'ridgeAngleDeg' | 'ridgeConvexity' | 'infillSlivers' | 'infillHoles' | 'useMacroNormals'
  >,
  matrixWorld?: THREE.Matrix4,
): number[] {
  if (seedFaceIndex < 0 || seedFaceIndex >= map.faceCount) return [];
  if (!isSmartFillBrushShape(settings.shape)) return [seedFaceIndex];
  return walkSmartFill(map, seedFaceIndex, {
    mode: settings.shape === 'smartFill' ? 'planar' : settings.smartFillMode,
    dihedralAngleDeg: settings.dihedralAngleDeg,
    overhangOnly: settings.overhangOnly,
    overhangAngleDeg: settings.overhangAngleDeg,
    matrixWorld,
    ridgeAngleDeg: settings.ridgeAngleDeg,
    ridgeConvexity: settings.ridgeConvexity,
    infillSlivers: settings.infillSlivers,
    infillHoles: settings.infillHoles,
    useMacroNormals: settings.useMacroNormals,
  });
}
