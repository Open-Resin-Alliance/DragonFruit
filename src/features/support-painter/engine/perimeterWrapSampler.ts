import * as THREE from 'three';
import type { ColorSlotIndex, PerimeterPlacementMode, SupportCandidate, TransferCurveConfig } from '../core/types';
import { evaluateTransferCurve } from './CurveEvaluator';
import { snapPointToRoiTriangles, type RoiTriangle } from './roiSurfaceHelpers';

export interface PerimeterSampleMeta {
  slotId: ColorSlotIndex; regionId?: string; stageId: string; presetId?: string | null; idCounter: () => number;
}
export interface ClosedLoopSymmetricSampleOptions {
  points: THREE.Vector3[]; normals: THREE.Vector3[]; islandTris: RoiTriangle[];
  evalSpacing: (z: number) => number; wrapFraction?: number; apexIndices?: ReadonlySet<number>; meta: PerimeterSampleMeta;
}
export interface OpenPolylineSymmetricSampleOptions {
  points: THREE.Vector3[]; normals: THREE.Vector3[]; triangles: RoiTriangle[];
  evalSpacing: (z: number) => number; wrapFraction?: number; mode: PerimeterPlacementMode; priority: number; meta: PerimeterSampleMeta;
}

const Z_SMOOTH_KERNEL = [0.0625, 0.25, 0.375, 0.25, 0.0625] as const;
const DEFAULT_NORMAL = new THREE.Vector3(0, 0, -1);
const wrapArc = (s: number, L: number): number => { const r = s % L; return r < 0 ? r + L : r; };

function findLexMinIndex(points: THREE.Vector3[]): number {
  let best = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i], b = points[best];
    if (Math.abs(a.z - b.z) > 1e-9 ? a.z < b.z : Math.abs(a.x - b.x) > 1e-9 ? a.x < b.x : a.y < b.y) best = i;
  }
  return best;
}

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

function detectClosedLoopZMinimaSeeds(points: THREE.Vector3[], cumLen: number[], L: number, evalSpacing: (z: number) => number): number[] {
  const m = points.length;
  let loopMinZ = Infinity, loopMaxZ = -Infinity;
  for (let i = 0; i < m; i++) { loopMinZ = Math.min(loopMinZ, points[i].z); loopMaxZ = Math.max(loopMaxZ, points[i].z); }
  const zSpan = loopMaxZ - loopMinZ;
  if (zSpan < 1e-3) return [cumLen[findLexMinIndex(points)]];

  const runs: Array<{ startIdx: number; endIdx: number; z: number; midArc: number }> = [];
  for (let i = 0; i < m; i++) {
    let z = 0;
    for (let k = -2; k <= 2; k++) z += points[(i + k + m) % m].z * Z_SMOOTH_KERNEL[k + 2];
    if (runs.length > 0 && Math.abs(z - runs[runs.length - 1].z) <= 1e-7) runs[runs.length - 1].endIdx = i;
    else runs.push({ startIdx: i, endIdx: i, z, midArc: cumLen[i] });
  }
  if (runs.length > 1 && Math.abs(runs[0].z - runs[runs.length - 1].z) <= 1e-7) {
    runs[0].startIdx = runs[runs.length - 1].startIdx; runs.pop();
  }
  const rCount = runs.length;
  if (rCount < 2) return [cumLen[findLexMinIndex(points)]];

  let maxRunZ = -Infinity;
  const isMinRun = new Uint8Array(rCount);
  for (let r = 0; r < rCount; r++) {
    const run = runs[r];
    if (run.z > maxRunZ) maxRunZ = run.z;
    const plateauArc = run.startIdx === run.endIdx ? 0 : wrapArc(cumLen[run.endIdx] - cumLen[run.startIdx], L);
    run.midArc = wrapArc(cumLen[run.startIdx] + 0.5 * plateauArc, L);
    if (runs[(r - 1 + rCount) % rCount].z > run.z && runs[(r + 1) % rCount].z > run.z) isMinRun[r] = 1;
  }

  const promThreshold = Math.max(0.35, 0.08 * zSpan);
  const minArcSep = Math.max(0.2, evalSpacing(loopMinZ));
  const minima: Array<{ arc: number; z: number }> = [];
  for (let r = 0; r < rCount; r++) {
    if (!isMinRun[r]) continue;
    const baseZ = runs[r].z;
    const isDeeper = (q: number) => runs[q].z < baseZ - 1e-9 || (Math.abs(runs[q].z - baseZ) <= 1e-9 && isMinRun[q] === 1 && q < r);
    const walkMax = (dir: 1 | -1): { peak: number; found: boolean } => {
      let peak = baseZ;
      for (let step = 1; step < rCount; step++) {
        const q = (r + dir * step + rCount) % rCount;
        if (isDeeper(q)) return { peak, found: true };
        if (runs[q].z > peak) peak = runs[q].z;
      }
      return { peak, found: false };
    };
    const right = walkMax(1);
    const prom = (right.found ? Math.min(walkMax(-1).peak, right.peak) : maxRunZ) - baseZ;
    if (prom >= promThreshold) minima.push({ arc: runs[r].midArc, z: baseZ });
  }

  minima.sort((a, b) => (a.z - b.z) || (a.arc - b.arc));
  const selected: number[] = [];
  for (const c of minima) {
    if (selected.every((sAcc) => Math.min(Math.abs(c.arc - sAcc), L - Math.abs(c.arc - sAcc)) >= minArcSep)) selected.push(c.arc);
  }
  return selected.length > 0 ? selected.sort((a, b) => a - b) : [cumLen[findLexMinIndex(points)]];
}

/** Samples a closed boundary loop symmetrically outward from prominent local Z-minima. */
export function sampleClosedLoopSymmetricFromZMinima(options: ClosedLoopSymmetricSampleOptions): SupportCandidate[] {
  const { points, normals, islandTris, evalSpacing, apexIndices, meta } = options;
  const m = points.length, wrap = Math.max(0, Math.min(1, options.wrapFraction ?? 1));
  if (m < 3 || wrap <= 1e-6) return [];

  const cumLen: number[] = [0];
  for (let i = 0; i < m; i++) cumLen.push(cumLen[i] + points[i].distanceTo(points[(i + 1) % m]));
  const L = cumLen[m];
  if (L <= 1e-5) return [];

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

  const seeds = detectClosedLoopZMinimaSeeds(points, cumLen, L, evalSpacing);
  const K = seeds.length, fullWrap = wrap >= 1 - 1e-6, nominalHalf = (wrap * L) / (2 * K);
  const maxIters = Math.max(64, Math.ceil(L / 0.1) + 4);
  const seedArms = seeds.map((sSeed, j) => {
    const dPrev = K === 1 ? L : (wrapArc(sSeed - seeds[(j - 1 + K) % K], L) || L);
    const dNext = K === 1 ? L : (wrapArc(seeds[(j + 1) % K] - sSeed, L) || L);
    const plusArm: SupportCandidate[] = [], minusArm: SupportCandidate[] = [];
    const anchor = emitAtArc(sSeed);
    marchArcSteps(sSeed, 1, fullWrap ? 0.5 * dNext : Math.min(nominalHalf, 0.5 * dNext), maxIters, evalSpacing, zAtArc, (s) => plusArm.push(emitAtArc(s)));
    marchArcSteps(sSeed, -1, fullWrap ? 0.5 * dPrev : Math.min(nominalHalf, 0.5 * dPrev), maxIters, evalSpacing, zAtArc, (s) => minusArm.push(emitAtArc(s)));
    return { anchor, plusArm, minusArm };
  });

  // Antipode & tiny-loop seam collision guard: drop colliding tip vs anchor, then higher-Z (or '-' on tie) opposing tip.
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

/** Samples an open ridge/midline polyline symmetrically outward from its Z-minimum. */
export function sampleOpenPolylineSymmetricFromZMinima(options: OpenPolylineSymmetricSampleOptions): SupportCandidate[] {
  const { points, normals, triangles, evalSpacing, mode, priority, meta } = options;
  const count = points.length, wrap = Math.max(0, Math.min(1, options.wrapFraction ?? 1));
  if (count === 0 || wrap <= 1e-6) return [];

  const cumLen: number[] = [0];
  for (let i = 0; i < count - 1; i++) cumLen.push(cumLen[i] + points[i].distanceTo(points[i + 1]));
  const L = cumLen[count - 1];
  if (L < 1e-4) return [emitSnappedCandidate(points[0], normals[0] ?? DEFAULT_NORMAL, triangles, evalSpacing, mode, priority, meta)];

  const W = wrap * L, sMin = cumLen[findLexMinIndex(points)];
  if (W <= 1e-6) return [];
  let hMinus = Math.min(sMin, 0.5 * W), hPlus = Math.min(L - sMin, 0.5 * W);
  if (hMinus < 0.5 * W) hPlus = Math.min(L - sMin, W - hMinus);
  else if (hPlus < 0.5 * W) hMinus = Math.min(sMin, W - hPlus);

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

  const anchor = sampleAt(sMin), out: SupportCandidate[] = [anchor];
  const maxIters = Math.max(64, Math.ceil(L / 0.1) + 4);
  for (const [dir, budget] of [[1, hPlus], [-1, hMinus]] as const) {
    let lastPos = anchor.position;
    marchArcSteps(sMin, dir, budget, maxIters, evalSpacing, zAtArc, (s) => {
      const cand = sampleAt(s);
      if (cand.position.distanceTo(lastPos) >= Math.max(0.2, cand.spacingMm * 0.45)) { out.push(cand); lastPos = cand.position; }
    });
  }
  return out;
}
