import * as THREE from 'three';
import type {
  ColorSlotIndex,
  PerimeterPlacementMode,
  SupportCandidate,
  TransferCurveConfig,
} from '../core/types';
import { evaluateTransferCurve } from './CurveEvaluator';
import { computeGeodesicMedialSpines } from './medialSpineSolver';
import {
  detectInflectionApexes,
  extractBoundaryIslands,
  extractDihedralRidgePaths,
  extractOpposingPairMidline,
  extractRoiTriangles,
  insetIslandLoops3D,
  smoothLoop1DGaussian,
  snapPointToRoiTriangles,
  type RoiTriangle,
} from './perimeterHelpers';

export interface ProcessPerimeterOptions {
  geometry: THREE.BufferGeometry;
  triangleIds: Set<number> | number[];
  placementMode?: PerimeterPlacementMode;
  insetDistanceMm?: number;
  wrapFraction?: number;
  ridgeAngleThresholdDeg?: number;
  inflectionSensitivity?: number;
  transferCurve?: TransferCurveConfig;
  zMin?: number;
  zMax?: number;
  baseSpacingMm?: number;
  slotId?: ColorSlotIndex;
  regionId?: string;
  stageId?: string;
  presetId?: string | null;
}

const DEFAULT_CURVE: TransferCurveConfig = {
  type: 'linear',
  baseSpacingMm: 2.5,
  endSpacingMm: 2.5,
};

function sampleOpenPolyline(
  points: THREE.Vector3[],
  normals: THREE.Vector3[],
  triangles: RoiTriangle[],
  getSpacingAtZ: (z: number) => number,
  mode: PerimeterPlacementMode,
  priority: number,
  meta: {
    slotId: ColorSlotIndex;
    regionId?: string;
    stageId: string;
    presetId?: string | null;
    idCounter: () => number;
  },
): SupportCandidate[] {
  const count = points.length;
  if (count === 0) return [];

  const cum: number[] = [0];
  for (let i = 0; i < count - 1; i++) {
    cum.push(cum[i] + points[i].distanceTo(points[i + 1]));
  }
  const totalLen = cum[cum.length - 1];
  const out: SupportCandidate[] = [];

  if (totalLen < 1e-4) {
    const snapped = snapPointToRoiTriangles(points[0], normals[0] ?? new THREE.Vector3(0, 0, -1), triangles);
    out.push({
      id: `${meta.stageId}_s${meta.slotId}_${meta.idCounter()}`,
      position: snapped.point,
      normal: snapped.normal,
      faceId: snapped.faceId,
      stage: 'perimeter',
      stageId: meta.stageId,
      slotId: meta.slotId,
      regionId: meta.regionId,
      spacingMm: getSpacingAtZ(snapped.point.z),
      priority,
      presetId: meta.presetId,
      placementMode: mode,
    });
    return out;
  }

  let s = 0;
  let lastAccepted: THREE.Vector3 | null = null;
  while (s <= totalLen + 1e-4) {
    const clamped = Math.min(s, totalLen);
    let idx = 0;
    while (idx < count - 2 && cum[idx + 1] < clamped) idx++;
    const segLen = cum[idx + 1] - cum[idx];
    const alpha = segLen > 1e-6 ? Math.max(0, Math.min(1, (clamped - cum[idx]) / segLen)) : 0;

    const rawPt = new THREE.Vector3().lerpVectors(points[idx], points[idx + 1], alpha);
    const rawN = new THREE.Vector3()
      .lerpVectors(normals[idx] ?? new THREE.Vector3(0, 0, -1), normals[idx + 1] ?? new THREE.Vector3(0, 0, -1), alpha);
    if (rawN.lengthSq() > 1e-8) rawN.normalize();
    else rawN.set(0, 0, -1);

    const spacing = getSpacingAtZ(rawPt.z);
    const snapped = snapPointToRoiTriangles(rawPt, rawN, triangles);
    const minDist = Math.max(0.2, spacing * 0.45);

    if (!lastAccepted || snapped.point.distanceTo(lastAccepted) >= minDist) {
      out.push({
        id: `${meta.stageId}_s${meta.slotId}_${meta.idCounter()}`,
        position: snapped.point,
        normal: snapped.normal,
        faceId: snapped.faceId,
        stage: 'perimeter',
        stageId: meta.stageId,
        slotId: meta.slotId,
        regionId: meta.regionId,
        spacingMm: spacing,
        priority,
        presetId: meta.presetId,
        placementMode: mode,
      });
      lastAccepted = snapped.point.clone();
    }

    if (s >= totalLen) break;
    s += Math.max(0.1, spacing);
  }
  return out;
}

/**
 * Generates perimeter contour, dihedral ridge, or on-manifold midline support candidates.
 */
export function processPerimeter(options: ProcessPerimeterOptions): SupportCandidate[] {
  const {
    geometry,
    triangleIds,
    placementMode = 'boundary',
    insetDistanceMm = 0.0,
    wrapFraction = 1.0,
    ridgeAngleThresholdDeg = 20.0,
    inflectionSensitivity = 0.5,
    baseSpacingMm = 2.5,
    transferCurve,
    slotId = 1,
    regionId,
    stageId = 'perimeter',
    presetId = null,
  } = options;

  const triangles = extractRoiTriangles(geometry, triangleIds);
  if (triangles.length === 0) return [];

  let autoZMin = Infinity;
  let autoZMax = -Infinity;
  for (let i = 0; i < triangles.length; i++) {
    if (triangles[i].minZ < autoZMin) autoZMin = triangles[i].minZ;
    if (triangles[i].maxZ > autoZMax) autoZMax = triangles[i].maxZ;
  }

  const zMin = options.zMin ?? autoZMin;
  const zMax = options.zMax ?? autoZMax;
  const activeCurve: TransferCurveConfig = transferCurve ?? {
    ...DEFAULT_CURVE,
    baseSpacingMm,
    endSpacingMm: baseSpacingMm,
  };
  const getSpacingAtZ = (z: number) => Math.max(0.1, evaluateTransferCurve(activeCurve, z, zMin, zMax));

  let seq = 0;
  const meta = { slotId, regionId, stageId, presetId, idCounter: () => ++seq };
  const candidates: SupportCandidate[] = [];

  // --- RIDGE MODE ---
  if (placementMode === 'ridge') {
    const ridgePaths = extractDihedralRidgePaths(triangles, ridgeAngleThresholdDeg);
    for (let i = 0; i < ridgePaths.length; i++) {
      const path = ridgePaths[i];
      const ridgeCands = sampleOpenPolyline(
        path.points,
        path.normals,
        triangles,
        getSpacingAtZ,
        'ridge',
        520,
        meta,
      );
      for (let k = 0; k < ridgeCands.length; k++) candidates.push(ridgeCands[k]);
    }
    return candidates;
  }

  const islands = extractBoundaryIslands(triangles);
  const faceToTri = new Map<number, RoiTriangle>();
  for (let i = 0; i < triangles.length; i++) faceToTri.set(triangles[i].faceId, triangles[i]);

  for (let islIdx = 0; islIdx < islands.length; islIdx++) {
    const island = islands[islIdx];
    const islandTris = island.islandFaceIds
      .map((fid) => faceToTri.get(fid))
      .filter((t): t is RoiTriangle => t !== undefined);
    if (islandTris.length === 0) continue;

    // --- MIDLINE MODE ---
    if (placementMode === 'midline') {
      let useGeodesicFallback = island.loops.length !== 1;
      let opposingMidline: { points: THREE.Vector3[]; normals: THREE.Vector3[] } | null = null;

      if (!useGeodesicFallback) {
        const primary = island.loops[0];
        const smoothed = smoothLoop1DGaussian(primary.points, 0.8);
        opposingMidline = extractOpposingPairMidline(smoothed, primary.normals);

        // Verify opposing-chain midpoints remain strictly on the ROI manifold.
        const maxDriftTol = Math.max(0.35, 0.15 * activeCurve.baseSpacingMm);
        const maxDriftSq = maxDriftTol * maxDriftTol;
        for (let k = 0; k < opposingMidline.points.length; k++) {
          const snapped = snapPointToRoiTriangles(
            opposingMidline.points[k],
            opposingMidline.normals[k] ?? new THREE.Vector3(0, 0, -1),
            islandTris,
          );
          if (snapped.distSq > maxDriftSq) {
            useGeodesicFallback = true;
            break;
          }
        }
      }

      if (useGeodesicFallback || !opposingMidline || opposingMidline.points.length === 0) {
        const spines = computeGeodesicMedialSpines(geometry, island.islandFaceIds);
        for (let s = 0; s < spines.length; s++) {
          const sp = spines[s];
          const spineCands = sampleOpenPolyline(
            sp.points,
            sp.normals,
            islandTris,
            getSpacingAtZ,
            'midline',
            500,
            meta,
          );
          for (let k = 0; k < spineCands.length; k++) candidates.push(spineCands[k]);
        }
      } else {
        const midCands = sampleOpenPolyline(
          opposingMidline.points,
          opposingMidline.normals,
          islandTris,
          getSpacingAtZ,
          'midline',
          500,
          meta,
        );
        for (let k = 0; k < midCands.length; k++) candidates.push(midCands[k]);
      }
      continue;
    }

    // --- BOUNDARY MODE ---
    const activeLoops = insetDistanceMm > 1e-4
      ? insetIslandLoops3D(island.loops, insetDistanceMm, islandTris, false)
      : island.loops;

    const sens = Math.max(0, Math.min(1, inflectionSensitivity));
    const inflectionDeg = 35 - sens * 25;

    for (let li = 0; li < activeLoops.length; li++) {
      const rawLoop = activeLoops[li];
      const m = rawLoop.points.length;
      if (m < 3) continue;

      const smoothedPts = smoothLoop1DGaussian(rawLoop.points, 0.8);

      // Rotate closed loop so index 0 sits at minimum Z vertex.
      let minZIdx = 0;
      let loopMinZ = Infinity;
      let loopMaxZ = -Infinity;
      for (let i = 0; i < m; i++) {
        const z = smoothedPts[i].z;
        if (z < loopMinZ) { loopMinZ = z; minZIdx = i; }
        if (z > loopMaxZ) loopMaxZ = z;
      }

      const loopPts = minZIdx === 0
        ? smoothedPts
        : [...smoothedPts.slice(minZIdx), ...smoothedPts.slice(0, minZIdx)];
      const loopNorms = minZIdx === 0
        ? rawLoop.normals
        : [...rawLoop.normals.slice(minZIdx), ...rawLoop.normals.slice(0, minZIdx)];

      const apexIndices = new Set(detectInflectionApexes(loopPts, loopNorms, inflectionDeg));

      // Compute cumulative arc length & variable-spacing phase integral I = integral(ds / S(z)).
      const cumLen: number[] = [0];
      const cumPhase: number[] = [0];
      for (let i = 0; i < m; i++) {
        const pA = loopPts[i];
        const pB = loopPts[(i + 1) % m];
        const ds = pA.distanceTo(pB);
        const midZ = 0.5 * (pA.z + pB.z);
        cumLen.push(cumLen[i] + ds);
        cumPhase.push(cumPhase[i] + ds / getSpacingAtZ(midZ));
      }

      const totalPhase = cumPhase[m];
      if (cumLen[m] < 1e-4 || totalPhase < 1e-4) continue;

      const countN = Math.max(3, Math.round(totalPhase));
      const phaseStep = totalPhase / countN;
      const safeWrap = Math.max(0, Math.min(1, wrapFraction));
      const zSpan = loopMaxZ - loopMinZ;
      const zCutoff = loopMinZ + safeWrap * zSpan;

      const loopCandidates: SupportCandidate[] = [];

      for (let k = 0; k < countN; k++) {
        const targetPhase = k * phaseStep;
        let segIdx = 0;
        while (segIdx < m - 1 && cumPhase[segIdx + 1] < targetPhase) segIdx++;

        const ph0 = cumPhase[segIdx];
        const ph1 = cumPhase[segIdx + 1];
        const dPh = ph1 - ph0;
        const alpha = dPh > 1e-8 ? Math.max(0, Math.min(1, (targetPhase - ph0) / dPh)) : 0;

        const pA = loopPts[segIdx];
        const pB = loopPts[(segIdx + 1) % m];
        const nA = loopNorms[segIdx] ?? new THREE.Vector3(0, 0, -1);
        const nB = loopNorms[(segIdx + 1) % m] ?? new THREE.Vector3(0, 0, -1);

        const pt = new THREE.Vector3().lerpVectors(pA, pB, alpha);
        if (zSpan > 1e-4 && safeWrap < 1 - 1e-4 && pt.z > zCutoff + 1e-4) continue;

        const norm = new THREE.Vector3().lerpVectors(nA, nB, alpha);
        if (norm.lengthSq() > 1e-8) norm.normalize();
        else norm.set(0, 0, -1);

        const snapped = snapPointToRoiTriangles(pt, norm, islandTris);
        const spacing = getSpacingAtZ(snapped.point.z);
        const isInflection = apexIndices.has(segIdx) || apexIndices.has((segIdx + 1) % m);

        loopCandidates.push({
          id: `${meta.stageId}_s${meta.slotId}_${meta.idCounter()}`,
          position: snapped.point,
          normal: snapped.normal,
          faceId: snapped.faceId,
          stage: 'perimeter',
          stageId: meta.stageId,
          slotId: meta.slotId,
          regionId: meta.regionId,
          spacingMm: spacing,
          priority: 500,
          presetId: meta.presetId,
          isInflection,
          placementMode: 'boundary',
        });
      }

      // Seam N-1 / 0 collision guard on closed loop.
      if (loopCandidates.length >= 2) {
        const first = loopCandidates[0];
        const last = loopCandidates[loopCandidates.length - 1];
        const seamFloor = 0.5 * Math.min(first.spacingMm, last.spacingMm);
        if (first.position.distanceTo(last.position) < seamFloor) {
          loopCandidates.pop();
        }
      }

      for (let k = 0; k < loopCandidates.length; k++) candidates.push(loopCandidates[k]);
    }
  }

  return candidates;
}
