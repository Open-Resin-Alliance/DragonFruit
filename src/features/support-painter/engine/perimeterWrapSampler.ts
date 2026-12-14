import * as THREE from 'three';
import type { ColorSlotIndex, PerimeterPlacementMode, SupportCandidate, TransferCurveConfig } from '../core/types';
import { evaluateTransferCurve } from './CurveEvaluator';
import { solveSharedZWaterlineIntervals, type WaterlineInterval } from './perimeterWaterlineSolver';
import { resampleAndSmoothClosedLoop, snapPointToRoiTriangles, type RoiTriangle } from './roiSurfaceHelpers';

export interface PerimeterSampleMeta {
  slotId: ColorSlotIndex; regionId?: string; stageId: string; presetId?: string | null; idCounter: () => number;
}
export interface ClosedLoopSymmetricSampleOptions {
  points: THREE.Vector3[]; normals: THREE.Vector3[]; islandTris: RoiTriangle[];
  evalSpacing: (z: number) => number; wrapFraction?: number; apexIndices?: ReadonlySet<number>;
  precomputedIntervals?: WaterlineInterval[]; meta: PerimeterSampleMeta;
}
export interface OpenPolylineSymmetricSampleOptions {
  points: THREE.Vector3[]; normals: THREE.Vector3[]; triangles: RoiTriangle[];
  evalSpacing: (z: number) => number; wrapFraction?: number; mode: PerimeterPlacementMode; priority: number;
  precomputedIntervals?: WaterlineInterval[]; meta: PerimeterSampleMeta;
}

const DEFAULT_NORMAL = new THREE.Vector3(0, 0, -1);
const wrapArc = (s: number, L: number): number => { const r = s % L; return r < 0 ? r + L : r; };

function evalArcSeg(cumLen: number[], s: number, maxSegIdx: number): { segIdx: number; alpha: number } {
  let lo = 0, hi = maxSegIdx;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cumLen[mid] <= s) lo = mid; else hi = mid - 1; }
  const segLen = cumLen[lo + 1] - cumLen[lo];
  return { segIdx: lo, alpha: segLen > 1e-8 ? Math.max(0, Math.min(1, (s - cumLen[lo]) / segLen)) : 0 };
}

function emitSnappedCandidate(
  pt: THREE.Vector3, norm: THREE.Vector3, tris: RoiTriangle[], evalSpacing: (z: number) => number,
  mode: PerimeterPlacementMode, priority: number, meta: PerimeterSampleMeta, isInflection?: boolean,
): SupportCandidate {
  const snapped = snapPointToRoiTriangles(pt, norm.lengthSq() > 1e-8 ? norm.normalize() : DEFAULT_NORMAL, tris);
  return {
    id: `${meta.stageId}_s${meta.slotId}_${meta.idCounter()}`,
    position: snapped.point, normal: snapped.normal, faceId: snapped.faceId,
    stage: 'perimeter', stageId: meta.stageId, slotId: meta.slotId, regionId: meta.regionId,
    spacingMm: evalSpacing(snapped.point.z), priority, presetId: meta.presetId,
    ...(isInflection !== undefined ? { isInflection } : {}), placementMode: mode,
  };
}

function marchArcSteps(
  startArc: number, dir: 1 | -1, budget: number, maxIters: number,
  evalSpacing: (z: number) => number, zAtArc: (s: number) => number, onStep: (s: number) => void,
): void {
  for (let dist = 0, iter = 0; iter < maxIters; iter++) {
    const d1 = Math.max(0.1, evalSpacing(zAtArc(startArc + dir * dist)));
    const step = Math.max(0.1, evalSpacing(zAtArc(startArc + dir * (dist + 0.5 * d1))));
    if (dist + step > budget + 1e-6) break;
    dist += step;
    onStep(startArc + dir * dist);
  }
}

/** Normalizes transfer curve over each loop/polyline's Z span unless explicit bounds override. */
export function createLoopSpacingEvaluator(
  curve: TransferCurveConfig, points: THREE.Vector3[], fallbackZMin: number, fallbackZMax: number,
  explicitZMin?: number, explicitZMax?: number,
): (z: number) => number {
  let loopMinZ = Infinity, loopMaxZ = -Infinity;
  for (let i = 0; i < points.length; i++) { loopMinZ = Math.min(loopMinZ, points[i].z); loopMaxZ = Math.max(loopMaxZ, points[i].z); }
  const hasSpan = Number.isFinite(loopMinZ) && loopMaxZ - loopMinZ >= 1e-3;
  const effZMin = explicitZMin ?? (hasSpan ? loopMinZ : fallbackZMin);
  const effZMax = explicitZMax ?? (hasSpan ? loopMaxZ : fallbackZMax);
  return (z: number) => Math.max(0.1, evaluateTransferCurve(curve, z, effZMin, effZMax));
}

/** Samples a closed boundary loop symmetrically outward across Z-waterline sublevel intervals. */
export function sampleClosedLoopSymmetricFromZMinima(options: ClosedLoopSymmetricSampleOptions): SupportCandidate[] {
  const { islandTris, evalSpacing, meta } = options;
  const wrap = Math.max(0, Math.min(1, options.wrapFraction ?? 1));
  if (options.points.length < 3 || wrap <= 1e-6) return [];

  let points = options.points;
  let normals = options.normals;
  let apexIndices = options.apexIndices;

  if (!options.precomputedIntervals) {
    const rawM = points.length;
    let needsResample = false;
    for (let i = 0; i < rawM; i++) {
      if (points[i].distanceToSquared(points[(i + 1) % rawM]) > 0.35 * 0.35) { needsResample = true; break; }
    }
    if (needsResample) {
      const resampled = resampleAndSmoothClosedLoop(points, normals, 0.20, 0.0);
      points = resampled.points;
      normals = resampled.normals;
      apexIndices = undefined;
    }
  }

  const m = points.length;
  const cumLen: number[] = [0];
  for (let i = 0; i < m; i++) cumLen.push(cumLen[i] + points[i].distanceTo(points[(i + 1) % m]));
  const L = cumLen[m];
  if (L <= 1e-5) return [];

  const intervals = options.precomputedIntervals ?? solveSharedZWaterlineIntervals([{ points, closed: true }], wrap)[0];
  if (!intervals || intervals.length === 0) return [];

  const zAtArc = (sRaw: number): number => {
    const { segIdx, alpha } = evalArcSeg(cumLen, wrapArc(sRaw, L), m - 1);
    return points[segIdx].z + (points[(segIdx + 1) % m].z - points[segIdx].z) * alpha;
  };
  const emitAtArc = (sRaw: number): SupportCandidate => {
    const { segIdx, alpha } = evalArcSeg(cumLen, wrapArc(sRaw, L), m - 1);
    const nextIdx = (segIdx + 1) % m;
    const pt = new THREE.Vector3().lerpVectors(points[segIdx], points[nextIdx], alpha);
    const norm = new THREE.Vector3().lerpVectors(normals[segIdx] ?? DEFAULT_NORMAL, normals[nextIdx] ?? DEFAULT_NORMAL, alpha);
    return emitSnappedCandidate(pt, norm, islandTris, evalSpacing, 'boundary', 500, meta, Boolean(apexIndices && (apexIndices.has(segIdx) || apexIndices.has(nextIdx))));
  };

  const K = intervals.length;
  const maxIters = Math.max(64, Math.ceil(L / 0.1) + 4);
  const seedArms = intervals.map(({ sStart, sEnd, sSeed }) => {
    const plusArm: SupportCandidate[] = [], minusArm: SupportCandidate[] = [];
    const anchor = emitAtArc(sSeed);
    marchArcSteps(sSeed, 1, Math.max(0, sEnd - sSeed), maxIters, evalSpacing, zAtArc, (s) => plusArm.push(emitAtArc(s)));
    marchArcSteps(sSeed, -1, Math.max(0, sSeed - sStart), maxIters, evalSpacing, zAtArc, (s) => minusArm.push(emitAtArc(s)));
    return { anchor, plusArm, minusArm };
  });

  // Antipode & seam collision guard: drop colliding tip vs anchor, then higher-Z (or '-' on tie) opposing tip.
  for (let j = 0; j < K; j++) {
    for (const arm of [seedArms[j].plusArm, seedArms[j].minusArm]) {
      while (arm.length > 0) {
        const tip = arm[arm.length - 1];
        if (!seedArms.some((sa) => tip.position.distanceTo(sa.anchor.position) < 0.55 * Math.min(tip.spacingMm, sa.anchor.spacingMm))) break;
        arm.pop();
      }
    }
  }
  for (let j = 0; j < K; j++) {
    const plusArm = seedArms[j].plusArm, nextMinus = seedArms[(j + 1) % K].minusArm;
    if (plusArm.length > 0 && nextMinus.length > 0) {
      const tipP = plusArm[plusArm.length - 1], tipM = nextMinus[nextMinus.length - 1];
      if (tipP.position.distanceTo(tipM.position) < 0.55 * Math.min(tipP.spacingMm, tipM.spacingMm)) {
        if (tipP.position.z > tipM.position.z + 1e-5) plusArm.pop(); else nextMinus.pop();
      }
    }
  }
  return seedArms.flatMap((sa) => [sa.anchor, ...sa.plusArm, ...sa.minusArm]);
}

/** Samples an open ridge/midline polyline symmetrically outward across Z-waterline sublevel intervals. */
export function sampleOpenPolylineSymmetricFromZMinima(options: OpenPolylineSymmetricSampleOptions): SupportCandidate[] {
  const { points, normals, triangles, evalSpacing, mode, priority, meta } = options;
  const count = points.length, wrap = Math.max(0, Math.min(1, options.wrapFraction ?? 1));
  if (count === 0 || wrap <= 1e-6) return [];

  const cumLen: number[] = [0];
  for (let i = 0; i < count - 1; i++) cumLen.push(cumLen[i] + points[i].distanceTo(points[i + 1]));
  const L = cumLen[count - 1];
  if (L < 1e-4) {
    if (options.precomputedIntervals && options.precomputedIntervals.length === 0) return [];
    return [emitSnappedCandidate(points[0], normals[0] ?? DEFAULT_NORMAL, triangles, evalSpacing, mode, priority, meta)];
  }

  const intervals = options.precomputedIntervals ?? solveSharedZWaterlineIntervals([{ points, closed: false }], wrap)[0];
  if (!intervals || intervals.length === 0) return [];

  const zAtArc = (sRaw: number): number => {
    const { segIdx, alpha } = evalArcSeg(cumLen, Math.max(0, Math.min(L, sRaw)), count - 2);
    return points[segIdx].z + (points[segIdx + 1].z - points[segIdx].z) * alpha;
  };
  const sampleAt = (sRaw: number): SupportCandidate => {
    const { segIdx, alpha } = evalArcSeg(cumLen, Math.max(0, Math.min(L, sRaw)), count - 2);
    const pt = new THREE.Vector3().lerpVectors(points[segIdx], points[segIdx + 1], alpha);
    const norm = new THREE.Vector3().lerpVectors(normals[segIdx] ?? DEFAULT_NORMAL, normals[segIdx + 1] ?? DEFAULT_NORMAL, alpha);
    return emitSnappedCandidate(pt, norm, triangles, evalSpacing, mode, priority, meta);
  };

  const out: SupportCandidate[] = [];
  const maxIters = Math.max(64, Math.ceil(L / 0.1) + 4);
  const isClear = (cand: SupportCandidate): boolean =>
    out.every((prev) => cand.position.distanceTo(prev.position) >= Math.max(0.2, Math.min(cand.spacingMm, prev.spacingMm) * 0.45));

  for (const { sStart, sEnd, sSeed } of intervals) {
    const anchor = sampleAt(sSeed);
    if (out.length === 0 || isClear(anchor)) out.push(anchor);
    for (const [dir, budget] of [[1, Math.max(0, sEnd - sSeed)], [-1, Math.max(0, sSeed - sStart)]] as const) {
      let lastPos = anchor.position;
      marchArcSteps(sSeed, dir, budget, maxIters, evalSpacing, zAtArc, (s) => {
        const cand = sampleAt(s);
        if (cand.position.distanceTo(lastPos) >= Math.max(0.2, cand.spacingMm * 0.45) && isClear(cand)) {
          out.push(cand);
          lastPos = cand.position;
        }
      });
    }
  }
  return out;
}
