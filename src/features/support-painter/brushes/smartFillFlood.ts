import * as THREE from 'three';
import { getTriangleVertices } from '../core/geometryUtils';
import type { BrushSettings, SmartFillMode } from '../core/types';
import {
  getOrBuildAdjacencyMap,
  getOrComputeMacroNormals,
  type ClientAdjacencyMap,
} from './meshAdjacency';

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
}

export interface SmartSurfaceOptions {
  dihedralAngleDeg?: number;
  cameraDir?: THREE.Vector3;
  overhangOnly?: boolean;
  overhangAngleDeg?: number;
  useMacroNormals?: boolean;
}

export interface InfillOptions {
  infillSlivers?: boolean;
  infillHoles?: boolean;
  maxHoleFaces?: number;
}

function getLocalDownVector(matrixWorld?: THREE.Matrix4): THREE.Vector3 {
  const down = new THREE.Vector3(0, 0, -1);
  if (!matrixWorld) return down;
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrixWorld);
  const invNormal = new THREE.Matrix3().copy(normalMatrix).invert();
  return down.applyMatrix3(invNormal).normalize();
}

function isFaceOverhangAllowed(
  normals: Float32Array,
  faceId: number,
  localDown: THREE.Vector3,
  cosOverhang: number,
): boolean {
  const b = faceId * 3;
  return normals[b] * localDown.x + normals[b + 1] * localDown.y + normals[b + 2] * localDown.z >= cosOverhang - 1e-6;
}

function normalDot(normals: Float32Array, fA: number, fB: number): number {
  const a = fA * 3;
  const b = fB * 3;
  const dot = normals[a] * normals[b] + normals[a + 1] * normals[b + 1] + normals[a + 2] * normals[b + 2];
  return Math.max(-1, Math.min(1, dot));
}

function isCreasePair(
  map: ClientAdjacencyMap,
  normals: Float32Array,
  fA: number,
  fB: number,
  minDihedralRad: number,
  convexity: RidgeConvexity,
): boolean {
  if (Math.acos(normalDot(normals, fA, fB)) < minDihedralRad) return false;
  if (convexity === 'both') return true;
  const a = fA * 3;
  const b = fB * 3;
  const signedProj =
    (map.flatCentroids[b] - map.flatCentroids[a]) * normals[a] +
    (map.flatCentroids[b + 1] - map.flatCentroids[a + 1]) * normals[a + 1] +
    (map.flatCentroids[b + 2] - map.flatCentroids[a + 2]) * normals[a + 2];
  return convexity === 'convex' ? signedProj < -1e-4 : signedProj > 1e-4;
}

function isFaceOnRidge(
  map: ClientAdjacencyMap,
  normals: Float32Array,
  faceId: number,
  minDihedralRad: number,
  convexity: RidgeConvexity,
): boolean {
  const neighbors = map.faceToFaces[faceId];
  if (!neighbors) return false;
  for (let i = 0; i < neighbors.length; i++) {
    if (isCreasePair(map, normals, faceId, neighbors[i], minDihedralRad, convexity)) return true;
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
): number[] {
  if (seedFace < 0 || seedFace >= map.faceCount) return [];
  const normals = normalsOverride ?? map.flatNormals;
  const minDihedralRad = THREE.MathUtils.DEG2RAD * minDihedralDeg;
  const cosMaxTurn = Math.cos(THREE.MathUtils.DEG2RAD * maxTurnAngleDeg);
  if (!isFaceOnRidge(map, normals, seedFace, minDihedralRad, convexity)) return [];

  const visited = new Set<number>([seedFace]);
  const queue: number[] = [seedFace];
  for (let head = 0; head < queue.length; head++) {
    const curr = queue[head];
    const neighbors = map.faceToFaces[curr];
    if (!neighbors) continue;
    for (let i = 0; i < neighbors.length; i++) {
      const adj = neighbors[i];
      if (visited.has(adj)) continue;
      if (
        isCreasePair(map, normals, curr, adj, minDihedralRad, convexity) ||
        (isFaceOnRidge(map, normals, adj, minDihedralRad, convexity) && normalDot(normals, curr, adj) >= cosMaxTurn - 1e-6)
      ) {
        visited.add(adj);
        queue.push(adj);
      }
    }
  }
  return Array.from(visited);
}

/** Closes thin unpainted sliver triangles (>= 2 painted neighbors) and enclosed holes (<= `maxHoleFaces`). */
export function infillSliversAndHoles(
  map: ClientAdjacencyMap,
  faceIds: number[],
  options: InfillOptions = {},
): number[] {
  if (!faceIds || faceIds.length === 0) return [];
  const doSlivers = options.infillSlivers ?? true;
  const doHoles = options.infillHoles ?? true;
  const maxHoleFaces = options.maxHoleFaces ?? 10;
  const painted = new Set<number>(faceIds);

  if (doSlivers) {
    let frontier = faceIds;
    for (let iter = 0; iter < 3 && frontier.length > 0; iter++) {
      const candidates = new Set<number>();
      for (let i = 0; i < frontier.length; i++) {
        const neighbors = map.faceToFaces[frontier[i]];
        if (!neighbors) continue;
        for (let j = 0; j < neighbors.length; j++) {
          if (!painted.has(neighbors[j])) candidates.add(neighbors[j]);
        }
      }
      const newlyAdded: number[] = [];
      for (const cand of candidates) {
        const neighbors = map.faceToFaces[cand];
        if (!neighbors) continue;
        let count = 0;
        for (let j = 0; j < neighbors.length; j++) {
          if (painted.has(neighbors[j])) count++;
        }
        if (count >= 2) {
          painted.add(cand);
          newlyAdded.push(cand);
        }
      }
      frontier = newlyAdded;
    }
  }

  if (doHoles && maxHoleFaces > 0) {
    const borderUnpainted = new Set<number>();
    for (const f of painted) {
      const neighbors = map.faceToFaces[f];
      if (!neighbors) continue;
      for (let j = 0; j < neighbors.length; j++) {
        if (!painted.has(neighbors[j])) borderUnpainted.add(neighbors[j]);
      }
    }

    const visitedHoles = new Set<number>();
    for (const start of borderUnpainted) {
      if (visitedHoles.has(start) || painted.has(start)) continue;
      const pocket: number[] = [];
      const pocketQueue: number[] = [start];
      visitedHoles.add(start);
      let enclosed = true;

      for (let pHead = 0; pHead < pocketQueue.length; pHead++) {
        const curr = pocketQueue[pHead];
        pocket.push(curr);
        if (pocket.length > maxHoleFaces) enclosed = false;

        const eBase = curr * 3;
        if (
          map.faceEdgeNeighbors[eBase] === -1 ||
          map.faceEdgeNeighbors[eBase + 1] === -1 ||
          map.faceEdgeNeighbors[eBase + 2] === -1
        ) {
          enclosed = false;
        }

        const neighbors = map.faceToFaces[curr];
        if (!neighbors) continue;
        for (let j = 0; j < neighbors.length; j++) {
          const adj = neighbors[j];
          if (!painted.has(adj) && !visitedHoles.has(adj)) {
            visitedHoles.add(adj);
            pocketQueue.push(adj);
          }
        }
      }

      if (enclosed && pocket.length <= maxHoleFaces) {
        for (let j = 0; j < pocket.length; j++) painted.add(pocket[j]);
      }
    }
  }

  return Array.from(painted);
}

/**
 * 5-mode flood-fill (`planar`, `smooth`, `shell`, `coplanar`, `ridge`) from `seed`.
 * Honors `options.useMacroNormals` to compare Laplacian-smoothed macro-normals across textured meshes.
 */
export function walkSmartFill(
  map: ClientAdjacencyMap,
  seed: number,
  options: SmartFillOptions = {},
): number[] {
  if (seed < 0 || seed >= map.faceCount) return [];

  const mode: SmartFillMode = options.mode ?? 'planar';
  const dihedralAngleDeg = options.dihedralAngleDeg ?? 40;
  const overhangOnly = options.overhangOnly ?? false;
  const overhangAngleDeg = options.overhangAngleDeg ?? 45;
  const ridgeAngleDeg = options.ridgeAngleDeg ?? 30;
  const ridgeConvexity: RidgeConvexity = options.ridgeConvexity ?? 'convex';
  const infillSlivers = options.infillSlivers ?? true;
  const infillHoles = options.infillHoles ?? true;

  const normals = options.useMacroNormals
    ? getOrComputeMacroNormals(map, options.macroNormalIterations ?? 15, options.macroNormalLambda ?? 0.5)
    : map.flatNormals;

  const localDown = getLocalDownVector(options.matrixWorld);
  const cosOverhang = Math.cos(overhangAngleDeg * THREE.MathUtils.DEG2RAD);
  if (overhangOnly && !isFaceOverhangAllowed(normals, seed, localDown, cosOverhang)) return [];

  let results: number[] = [];

  if (mode === 'ridge') {
    results = walkRidgeEdge(map, seed, ridgeAngleDeg, ridgeConvexity, 45, normals);
    if (overhangOnly) results = results.filter((f) => isFaceOverhangAllowed(normals, f, localDown, cosOverhang));
  } else if (mode === 'coplanar') {
    const cosTol = Math.cos(2.0 * THREE.MathUtils.DEG2RAD);
    const distTol = 0.10;
    const s = seed * 3;
    const sNx = normals[s];
    const sNy = normals[s + 1];
    const sNz = normals[s + 2];
    const sCx = map.flatCentroids[s];
    const sCy = map.flatCentroids[s + 1];
    const sCz = map.flatCentroids[s + 2];

    for (let f = 0; f < map.faceCount; f++) {
      const b = f * 3;
      if (normals[b] * sNx + normals[b + 1] * sNy + normals[b + 2] * sNz < cosTol) continue;
      const planeDist = Math.abs(
        (map.flatCentroids[b] - sCx) * sNx +
        (map.flatCentroids[b + 1] - sCy) * sNy +
        (map.flatCentroids[b + 2] - sCz) * sNz,
      );
      if (planeDist > distTol) continue;
      if (overhangOnly && !isFaceOverhangAllowed(normals, f, localDown, cosOverhang)) continue;
      results.push(f);
    }
  } else {
    const cosMaxDihedral = Math.cos(THREE.MathUtils.DEG2RAD * dihedralAngleDeg);
    const visited = new Set<number>([seed]);
    const queue: number[] = [seed];

    for (let head = 0; head < queue.length; head++) {
      const curr = queue[head];
      const neighbors = map.faceToFaces[curr];
      if (!neighbors) continue;
      for (let i = 0; i < neighbors.length; i++) {
        const nb = neighbors[i];
        if (visited.has(nb)) continue;
        if (mode === 'smooth' && normalDot(normals, curr, nb) < cosMaxDihedral - 1e-6) continue;
        if (
          mode === 'planar' &&
          (normalDot(normals, seed, nb) < cosMaxDihedral - 1e-6 || normalDot(normals, curr, nb) < cosMaxDihedral - 1e-6)
        ) {
          continue;
        }
        if (overhangOnly && !isFaceOverhangAllowed(normals, nb, localDown, cosOverhang)) continue;
        visited.add(nb);
        queue.push(nb);
      }
    }
    results = Array.from(visited);
  }

  if ((infillSlivers || infillHoles) && mode !== 'ridge' && mode !== 'shell' && results.length > 0) {
    results = infillSliversAndHoles(map, results, { infillSlivers, infillHoles, maxHoleFaces: options.maxHoleFaces });
    if (overhangOnly) results = results.filter((f) => isFaceOverhangAllowed(normals, f, localDown, cosOverhang));
  }

  return results;
}

/**
 * Traverses a local surface neighborhood within `maxRadius` (mesh local units) of `seedPoint`,
 * respecting dihedral creases, camera front-facing culling, and overhang angle bounds.
 */
export function walkSmartSurface(
  seedFace: number,
  maxRadius: number,
  seedPoint: THREE.Vector3,
  mesh: THREE.Mesh,
  options: SmartSurfaceOptions = {},
): { faceIds: Set<number>; boundaryFaceIds: Set<number> } {
  const faceIds = new Set<number>();
  const boundaryFaceIds = new Set<number>();
  if (!mesh.geometry) return { faceIds, boundaryFaceIds };

  const map = getOrBuildAdjacencyMap(mesh.geometry);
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

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const tri = new THREE.Triangle();
  const closest = new THREE.Vector3();

  const visited = new Set<number>([seedFace]);
  const queue: number[] = [seedFace];

  for (let head = 0; head < queue.length; head++) {
    const curr = queue[head];
    if (!getTriangleVertices(mesh.geometry, curr, vA, vB, vC)) continue;
    tri.set(vA, vB, vC);
    const allInside =
      vA.distanceTo(seedPoint) <= maxRadius &&
      vB.distanceTo(seedPoint) <= maxRadius &&
      vC.distanceTo(seedPoint) <= maxRadius;
    tri.closestPointToPoint(seedPoint, closest);
    if (allInside) faceIds.add(curr);
    else if (closest.distanceTo(seedPoint) <= maxRadius || curr === seedFace) boundaryFaceIds.add(curr);

    const neighbors = map.faceToFaces[curr];
    if (!neighbors) continue;
    for (let i = 0; i < neighbors.length; i++) {
      const nb = neighbors[i];
      if (visited.has(nb)) continue;
      if (overhangOnly && !isFaceOverhangAllowed(normals, nb, localDown, cosOverhang)) continue;
      if (normalDot(normals, curr, nb) < cosMaxDihedral - 1e-6) continue;
      if (towardsCamera) {
        const n = nb * 3;
        const camDot =
          map.flatNormals[n] * towardsCamera.x +
          map.flatNormals[n + 1] * towardsCamera.y +
          map.flatNormals[n + 2] * towardsCamera.z;
        if (camDot <= 0.05) continue;
      }
      if (!getTriangleVertices(mesh.geometry, nb, vA, vB, vC)) continue;
      tri.set(vA, vB, vC).closestPointToPoint(seedPoint, closest);
      if (closest.distanceTo(seedPoint) <= maxRadius) {
        visited.add(nb);
        queue.push(nb);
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
  if (settings.shape !== 'smartFill') return [seedFaceIndex];
  return walkSmartFill(map, seedFaceIndex, {
    mode: settings.smartFillMode,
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
