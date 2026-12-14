import * as THREE from 'three';
import type {
  ColorSlotIndex,
  PerimeterPlacementMode,
  SupportCandidate,
  TransferCurveConfig,
} from '../core/types';
import { computeGeodesicMedialSpines } from './medialSpineSolver';
import {
  detectInflectionApexes,
  extractBoundaryIslands,
  extractDihedralRidgePaths,
  extractOpposingPairMidline,
  extractRoiTriangles,
  insetIslandLoops3D,
  snapPointToRoiTriangles,
  type RoiTriangle,
} from './perimeterHelpers';
import { solveSharedZWaterlineIntervals } from './perimeterWaterlineSolver';
import {
  createLoopSpacingEvaluator,
  sampleClosedLoopSymmetricFromZMinima,
  sampleOpenPolylineSymmetricFromZMinima,
} from './perimeterWrapSampler';
import { resampleAndSmoothClosedLoop } from './roiSurfaceHelpers';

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
  baseSpacingMm: 2.0,
  endSpacingMm: 2.0,
};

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
    baseSpacingMm = 2.0,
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

  const activeCurve: TransferCurveConfig = transferCurve ?? {
    ...DEFAULT_CURVE,
    baseSpacingMm,
    endSpacingMm: baseSpacingMm,
  };
  const makeSpacingFn = (pts: THREE.Vector3[]) =>
    createLoopSpacingEvaluator(activeCurve, pts, autoZMin, autoZMax, options.zMin, options.zMax);

  let seq = 0;
  const meta = { slotId, regionId, stageId, presetId, idCounter: () => ++seq };
  const candidates: SupportCandidate[] = [];

  // --- RIDGE MODE ---
  if (placementMode === 'ridge') {
    const ridgePaths = extractDihedralRidgePaths(triangles, ridgeAngleThresholdDeg);
    const intervalsByPath = solveSharedZWaterlineIntervals(
      ridgePaths.map((p) => ({ points: p.points, closed: false })),
      wrapFraction,
    );
    const roiPts = ridgePaths.length > 1 ? ridgePaths.flatMap((p) => p.points) : null;
    for (let i = 0; i < ridgePaths.length; i++) {
      const path = ridgePaths[i];
      const ridgeCands = sampleOpenPolylineSymmetricFromZMinima({
        points: path.points,
        normals: path.normals,
        triangles,
        evalSpacing: makeSpacingFn(roiPts ?? path.points),
        wrapFraction,
        precomputedIntervals: intervalsByPath[i],
        mode: 'ridge',
        priority: 520,
        meta,
      });
      for (let k = 0; k < ridgeCands.length; k++) candidates.push(ridgeCands[k]);
    }
    return candidates;
  }

  const islands = extractBoundaryIslands(triangles);
  const faceToTri = new Map<number, RoiTriangle>();
  for (let i = 0; i < triangles.length; i++) faceToTri.set(triangles[i].faceId, triangles[i]);

  // --- MIDLINE MODE ---
  if (placementMode === 'midline') {
    const collectedPolylines: Array<{
      points: THREE.Vector3[];
      normals: THREE.Vector3[];
      triangles: RoiTriangle[];
    }> = [];

    for (let islIdx = 0; islIdx < islands.length; islIdx++) {
      const island = islands[islIdx];
      const islandTris = island.islandFaceIds
        .map((fid) => faceToTri.get(fid))
        .filter((t): t is RoiTriangle => t !== undefined);
      if (islandTris.length === 0) continue;

      let useGeodesicFallback = island.loops.length !== 1;
      let opposingMidline: { points: THREE.Vector3[]; normals: THREE.Vector3[] } | null = null;

      if (!useGeodesicFallback) {
        const primary = island.loops[0];
        const resampled = resampleAndSmoothClosedLoop(primary.points, primary.normals, 0.20, 0.8);
        opposingMidline = extractOpposingPairMidline(resampled.points, resampled.normals);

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
          collectedPolylines.push({ points: spines[s].points, normals: spines[s].normals, triangles: islandTris });
        }
      } else {
        collectedPolylines.push({ points: opposingMidline.points, normals: opposingMidline.normals, triangles: islandTris });
      }
    }

    const intervalsByPoly = solveSharedZWaterlineIntervals(
      collectedPolylines.map((p) => ({ points: p.points, closed: false })),
      wrapFraction,
    );
    const roiPts = collectedPolylines.length > 1 ? collectedPolylines.flatMap((p) => p.points) : null;
    for (let i = 0; i < collectedPolylines.length; i++) {
      const poly = collectedPolylines[i];
      const polyCands = sampleOpenPolylineSymmetricFromZMinima({
        points: poly.points,
        normals: poly.normals,
        triangles: poly.triangles,
        evalSpacing: makeSpacingFn(roiPts ?? poly.points),
        wrapFraction,
        precomputedIntervals: intervalsByPoly[i],
        mode: 'midline',
        priority: 500,
        meta,
      });
      for (let k = 0; k < polyCands.length; k++) candidates.push(polyCands[k]);
    }
    return candidates;
  }

  // --- BOUNDARY MODE ---
  const collectedLoops: Array<{
    points: THREE.Vector3[];
    normals: THREE.Vector3[];
    islandTris: RoiTriangle[];
  }> = [];

  for (let islIdx = 0; islIdx < islands.length; islIdx++) {
    const island = islands[islIdx];
    const islandTris = island.islandFaceIds
      .map((fid) => faceToTri.get(fid))
      .filter((t): t is RoiTriangle => t !== undefined);
    if (islandTris.length === 0) continue;

    const activeLoops = insetDistanceMm > 1e-4
      ? insetIslandLoops3D(island.loops, insetDistanceMm, islandTris, false)
      : island.loops;

    for (let li = 0; li < activeLoops.length; li++) {
      const rawLoop = activeLoops[li];
      if (rawLoop.points.length < 3) continue;
      const resampled = resampleAndSmoothClosedLoop(rawLoop.points, rawLoop.normals, 0.20, 0.8);
      collectedLoops.push({ points: resampled.points, normals: resampled.normals, islandTris });
    }
  }

  if (collectedLoops.length === 0) return candidates;

  const sens = Math.max(0, Math.min(1, inflectionSensitivity));
  const inflectionDeg = 35 - sens * 25;
  const roiPts = collectedLoops.length > 1 ? collectedLoops.flatMap((l) => l.points) : null;
  const intervalsByLoop = solveSharedZWaterlineIntervals(
    collectedLoops.map((l) => ({ points: l.points, closed: true })),
    wrapFraction,
  );

  for (let i = 0; i < collectedLoops.length; i++) {
    const loop = collectedLoops[i];
    const apexIndices = new Set(detectInflectionApexes(loop.points, loop.normals, inflectionDeg));
    const loopCandidates = sampleClosedLoopSymmetricFromZMinima({
      points: loop.points,
      normals: loop.normals,
      islandTris: loop.islandTris,
      evalSpacing: makeSpacingFn(roiPts ?? loop.points),
      wrapFraction,
      precomputedIntervals: intervalsByLoop[i],
      apexIndices,
      meta,
    });
    for (let k = 0; k < loopCandidates.length; k++) candidates.push(loopCandidates[k]);
  }

  return candidates;
}
