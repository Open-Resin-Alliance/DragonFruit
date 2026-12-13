import * as THREE from 'three';
import type {
  ColorSlotIndex,
  InfillPatternType,
  SupportCandidate,
  TransferCurveConfig,
} from '../core/types';
import { evaluateTransferCurve } from './CurveEvaluator';
import { extractBoundaryIslands, insetIslandLoops3D } from './perimeterHelpers';
import {
  computeLocalPlaneBasis,
  distanceSqPointToSegment3D,
  extractRoiTriangles,
  projectPlanePointOntoTriangles,
  snapPointToRoiTriangles,
  type RoiTriangle,
} from './roiSurfaceHelpers';

export interface InfillMinimaSeed {
  position: THREE.Vector3;
  normal: THREE.Vector3;
  regionId?: string;
  keepOutMm: number;
}

export interface ProcessInfillOptions {
  geometry: THREE.BufferGeometry;
  triangleIds: Set<number> | number[];
  pattern?: InfillPatternType;
  baseSpacingMm?: number;
  transferCurve?: TransferCurveConfig;
  zMin?: number;
  zMax?: number;
  insetMarginMm?: number;
  minOverhangNormalZ?: number;
  seed?: number;
  slotId?: ColorSlotIndex;
  regionId?: string;
  stageId?: string;
  presetId?: string | null;
  minimaSeeds?: readonly InfillMinimaSeed[];
}

const DEFAULT_CURVE: TransferCurveConfig = { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 };

/**
 * 3D spatial hash with symmetric variable-density spacing (`Math.max(required, existing)`)
 * and dynamic search radius `ceil(maxSpacing / cellSize)`.
 */
export class SymmetricSpatialHash3D {
  private readonly cellSize: number;
  private readonly grid = new Map<number, Array<{ point: THREE.Vector3; spacing: number }>>();
  private maxInsertedSpacing = 0;

  constructor(cellSizeMm: number) {
    this.cellSize = Math.max(0.2, cellSizeMm);
  }

  private hash(cx: number, cy: number, cz: number): number {
    return (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(cz, 83492791)) >>> 0;
  }

  public isTooClose(p: THREE.Vector3, requiredSpacing: number): boolean {
    const searchRadius = Math.max(requiredSpacing, this.maxInsertedSpacing);
    if (searchRadius <= 0) return false;
    const cx = Math.floor(p.x / this.cellSize);
    const cy = Math.floor(p.y / this.cellSize);
    const cz = Math.floor(p.z / this.cellSize);
    const rCells = Math.ceil(searchRadius / this.cellSize);

    for (let dx = -rCells; dx <= rCells; dx++) {
      for (let dy = -rCells; dy <= rCells; dy++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const bucket = this.grid.get(this.hash(cx + dx, cy + dy, cz + dz));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const item = bucket[i];
            const minDist = Math.max(requiredSpacing, item.spacing);
            if (p.distanceToSquared(item.point) < minDist * minDist - 1e-6) return true;
          }
        }
      }
    }
    return false;
  }

  public insert(p: THREE.Vector3, spacing: number): void {
    if (spacing > this.maxInsertedSpacing) this.maxInsertedSpacing = spacing;
    const key = this.hash(
      Math.floor(p.x / this.cellSize),
      Math.floor(p.y / this.cellSize),
      Math.floor(p.z / this.cellSize),
    );
    let bucket = this.grid.get(key);
    if (!bucket) this.grid.set(key, (bucket = []));
    bucket.push({ point: p.clone(), spacing });
  }
}

function createPrng(seed: number): () => number {
  let state = (seed >>> 0) || 42;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function buildTangentFrame(normal: THREE.Vector3): { t1: THREE.Vector3; t2: THREE.Vector3 } {
  const ref = Math.abs(normal.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const t1 = new THREE.Vector3().crossVectors(ref, normal).normalize();
  return { t1, t2: new THREE.Vector3().crossVectors(normal, t1).normalize() };
}

/**
 * Generates surface infill candidates using `'poisson'` (symmetric variable-density with
 * Bridson local active-list expansion), `'grid'`, `'honeycomb'`, or `'concentric'` (2D EDT).
 */
export function processInfill(
  options: ProcessInfillOptions,
  minimaSeedsArg?: readonly InfillMinimaSeed[],
): SupportCandidate[] {
  const {
    geometry,
    triangleIds,
    pattern = 'poisson',
    baseSpacingMm = 2.0,
    transferCurve,
    insetMarginMm = 0,
    minOverhangNormalZ,
    seed = 42,
    slotId = 1,
    regionId,
    stageId = 'infill',
    presetId = null,
  } = options;
  const minimaSeeds = minimaSeedsArg ?? options.minimaSeeds;

  let triangles = extractRoiTriangles(geometry, triangleIds);
  if (minOverhangNormalZ !== undefined) {
    triangles = triangles.filter((t) => t.normal.z <= minOverhangNormalZ + 1e-5);
  }
  if (triangles.length === 0) return [];

  let autoZMin = Infinity, autoZMax = -Infinity, totalArea = 0;
  for (const t of triangles) {
    if (t.minZ < autoZMin) autoZMin = t.minZ;
    if (t.maxZ > autoZMax) autoZMax = t.maxZ;
    totalArea += t.area;
  }

  const zMin = options.zMin ?? autoZMin;
  const zMax = options.zMax ?? autoZMax;
  const activeCurve: TransferCurveConfig = transferCurve ?? {
    ...DEFAULT_CURVE,
    baseSpacingMm,
    endSpacingMm: baseSpacingMm,
  };
  const getSpacingAtZ = (z: number) => Math.max(0.15, evaluateTransferCurve(activeCurve, z, zMin, zMax));
  const minCurveSpacing = Math.max(0.15, Math.min(activeCurve.baseSpacingMm, activeCurve.endSpacingMm));
  const spatialHash = new SymmetricSpatialHash3D(Math.max(0.5, minCurveSpacing));

  interface ActiveAnchor {
    point: THREE.Vector3;
    normal: THREE.Vector3;
    spacing: number;
  }
  const minimaWavefrontSeeds: ActiveAnchor[] = [];
  if (minimaSeeds && minimaSeeds.length > 0) {
    for (let i = 0; i < minimaSeeds.length; i++) {
      const seedItem = minimaSeeds[i];
      const rSeed = Math.max(0.1, Math.max(getSpacingAtZ(seedItem.position.z), seedItem.keepOutMm));
      spatialHash.insert(seedItem.position, rSeed);
      const seedNormal = seedItem.normal.lengthSq() > 1e-8
        ? seedItem.normal.clone().normalize()
        : new THREE.Vector3(0, 0, -1);
      minimaWavefrontSeeds.push({ point: seedItem.position.clone(), normal: seedNormal, spacing: rSeed });
    }
  }

  const boundarySegs: Array<[THREE.Vector3, THREE.Vector3]> = [];
  if (insetMarginMm > 1e-4 && pattern !== 'concentric') {
    for (const isl of extractBoundaryIslands(triangles)) {
      for (const lp of isl.loops) {
        for (let i = 0, m = lp.points.length; i < m; i++) {
          boundarySegs.push([lp.points[i], lp.points[(i + 1) % m]]);
        }
      }
    }
  }

  const marginSq = insetMarginMm * insetMarginMm;
  const passesMargin = (pt: THREE.Vector3): boolean => {
    if (boundarySegs.length === 0 || marginSq <= 1e-8) return true;
    for (let i = 0; i < boundarySegs.length; i++) {
      if (distanceSqPointToSegment3D(pt, boundarySegs[i][0], boundarySegs[i][1]) < marginSq) return false;
    }
    return true;
  };

  const candidates: SupportCandidate[] = [];
  const tryAccept = (pt: THREE.Vector3, norm: THREE.Vector3, faceId: number): SupportCandidate | null => {
    if (!passesMargin(pt)) return null;
    const reqSpacing = getSpacingAtZ(pt.z);
    if (spatialHash.isTooClose(pt, reqSpacing)) return null;
    spatialHash.insert(pt, reqSpacing);
    const cand: SupportCandidate = {
      id: `${stageId}_s${slotId}_${candidates.length + 1}`,
      position: pt.clone(),
      normal: norm.clone(),
      faceId,
      stage: 'infill',
      stageId,
      slotId,
      regionId,
      spacingMm: reqSpacing,
      priority: 300,
      presetId,
    };
    candidates.push(cand);
    return cand;
  };

  if (pattern === 'concentric') {
    const faceMap = new Map<number, RoiTriangle>();
    for (const t of triangles) faceMap.set(t.faceId, t);

    for (const isl of extractBoundaryIslands(triangles)) {
      const islTris = isl.islandFaceIds
        .map((fid) => faceMap.get(fid))
        .filter((t): t is RoiTriangle => t !== undefined);
      if (islTris.length === 0 || isl.loops.length === 0) continue;

      const startOffset = Math.max(insetMarginMm, minCurveSpacing);
      for (let ringIdx = 0; ringIdx < 64; ringIdx++) {
        const insetLoops = insetIslandLoops3D(isl.loops, startOffset + ringIdx * minCurveSpacing, islTris, true);
        if (insetLoops.length === 0) break;

        for (const lp of insetLoops) {
          const m = lp.points.length;
          if (m < 3) continue;
          const cum: number[] = [0];
          for (let i = 0; i < m; i++) cum.push(cum[i] + lp.points[i].distanceTo(lp.points[(i + 1) % m]));
          if (cum[m] < 1e-4) continue;

          for (let s = 0; s < cum[m]; ) {
            let idx = 0;
            while (idx < m - 1 && cum[idx + 1] < s) idx++;
            const seg = cum[idx + 1] - cum[idx];
            const alpha = seg > 1e-6 ? Math.max(0, Math.min(1, (s - cum[idx]) / seg)) : 0;
            const pt = new THREE.Vector3().lerpVectors(lp.points[idx], lp.points[(idx + 1) % m], alpha);
            const norm = new THREE.Vector3().lerpVectors(lp.normals[idx], lp.normals[(idx + 1) % m], alpha);
            if (norm.lengthSq() > 1e-8) norm.normalize();
            const snapped = snapPointToRoiTriangles(pt, norm, islTris);
            tryAccept(snapped.point, snapped.normal, snapped.faceId);
            s += getSpacingAtZ(snapped.point.z);
          }
        }
      }
    }
    return candidates;
  }

  if (pattern === 'grid' || pattern === 'honeycomb') {
    const allPts: THREE.Vector3[] = [];
    const allNorms: THREE.Vector3[] = [];
    for (const t of triangles) { allPts.push(t.v0, t.v1, t.v2); allNorms.push(t.normal); }
    const basis = computeLocalPlaneBasis(allPts, allNorms);
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of allPts) {
      const rel = new THREE.Vector3().subVectors(p, basis.origin);
      const u = rel.dot(basis.uAxis), v = rel.dot(basis.vAxis);
      if (u < minU) minU = u; if (u > maxU) maxU = u;
      if (v < minV) minV = v; if (v > maxV) maxV = v;
    }
    const colPitch = minCurveSpacing;
    const rowPitch = pattern === 'honeycomb' ? colPitch * (Math.sqrt(3) * 0.5) : colPitch;
    let row = 0;
    for (let v = minV + rowPitch * 0.5; v <= maxV; v += rowPitch, row++) {
      const uOffset = pattern === 'honeycomb' && (row & 1) === 1 ? colPitch * 0.5 : 0;
      for (let u = minU + colPitch * 0.5 + uOffset; u <= maxU; u += colPitch) {
        const hit = projectPlanePointOntoTriangles(u, v, basis, triangles);
        if (hit) tryAccept(hit.point, hit.normal, hit.faceId);
      }
    }
    return candidates;
  }

  // --- POISSON MODE: Area-weighted CDF seeding + Bridson local active-list expansion ---
  const random = createPrng(seed);
  const cdf: number[] = [];
  let areaAcc = 0;
  for (const t of triangles) { areaAcc += t.area; cdf.push(areaAcc); }

  const pickRandomPoint = () => {
    const target = random() * totalArea;
    let lo = 0, hi = cdf.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] >= target) hi = mid;
      else lo = mid + 1;
    }
    const tri = triangles[lo];
    let r1 = random(), r2 = random();
    if (r1 + r2 > 1) { r1 = 1 - r1; r2 = 1 - r2; }
    const w = 1 - r1 - r2;
    const pt = new THREE.Vector3().addScaledVector(tri.v0, w).addScaledVector(tri.v1, r1).addScaledVector(tri.v2, r2);
    const norm = new THREE.Vector3().addScaledVector(tri.n0, w).addScaledVector(tri.n1, r1).addScaledVector(tri.n2, r2);
    return { pt, norm: norm.lengthSq() > 1e-8 ? norm.normalize() : tri.normal.clone(), faceId: tri.faceId };
  };

  const maxSteps = Math.min(12_000, Math.max(500, Math.ceil((totalArea / (minCurveSpacing * minCurveSpacing)) * 6)));
  const drainBridson = (activeList: ActiveAnchor[]) => {
    for (let step = 0; activeList.length > 0 && step < maxSteps; step++) {
      const pickIdx = Math.floor(random() * activeList.length);
      const anchor = activeList[pickIdx];
      const r = anchor.spacing;
      const { t1, t2 } = buildTangentFrame(anchor.normal);
      const maxSnapSq = (1.5 * r) ** 2;
      let spawned = false;

      for (let k = 0; k < 20; k++) {
        const angle = random() * Math.PI * 2;
        const dist = r * (1.0 + random());
        const probe = anchor.point.clone()
          .addScaledVector(t1, Math.cos(angle) * dist)
          .addScaledVector(t2, Math.sin(angle) * dist);
        const snapped = snapPointToRoiTriangles(probe, anchor.normal, triangles);
        if (snapped.distSq > maxSnapSq) continue;
        const acc = tryAccept(snapped.point, snapped.normal, snapped.faceId);
        if (acc) {
          activeList.push({ point: acc.position, normal: acc.normal, spacing: acc.spacingMm });
          spawned = true;
          break;
        }
      }

      if (!spawned) {
        activeList[pickIdx] = activeList[activeList.length - 1];
        activeList.pop();
      }
    }
  };

  if (minimaWavefrontSeeds.length > 0) {
    drainBridson([...minimaWavefrontSeeds]);
  }

  const activeList: ActiveAnchor[] = [];
  const seedBudget = Math.min(200, Math.max(24, triangles.length));
  for (let s = 0; s < seedBudget; s++) {
    const sample = pickRandomPoint();
    const acc = tryAccept(sample.pt, sample.norm, sample.faceId);
    if (acc) activeList.push({ point: acc.position, normal: acc.normal, spacing: acc.spacingMm });
  }
  drainBridson(activeList);

  const extraAttempts = Math.min(2500, Math.max(250, Math.ceil((totalArea / (minCurveSpacing * minCurveSpacing)) * 4)));
  for (let i = 0; i < extraAttempts; i++) {
    const sample = pickRandomPoint();
    tryAccept(sample.pt, sample.norm, sample.faceId);
  }
  return candidates;
}
