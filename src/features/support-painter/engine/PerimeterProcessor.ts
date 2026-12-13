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
  smoothLoop1DGaussian,
  snapPointToRoiTriangles,
  type RoiTriangle,
} from './perimeterHelpers';
import {
  createLoopSpacingEvaluator,
  sampleClosedLoopSymmetricFromZMinima,
  sampleOpenPolylineSymmetricFromZMinima,
} from './perimeterWrapSampler';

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
    for (let i = 0; i < ridgePaths.length; i++) {
      const path = ridgePaths[i];
      const ridgeCands = sampleOpenPolylineSymmetricFromZMinima({
        points: path.points,
        normals: path.normals,
        triangles,
        evalSpacing: makeSpacingFn(path.points),
        wrapFraction,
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
          const spineCands = sampleOpenPolylineSymmetricFromZMinima({
            points: sp.points,
            normals: sp.normals,
            triangles: islandTris,
            evalSpacing: makeSpacingFn(sp.points),
            wrapFraction,
            mode: 'midline',
            priority: 500,
            meta,
          });
          for (let k = 0; k < spineCands.length; k++) candidates.push(spineCands[k]);
        }
      } else {
        const midCands = sampleOpenPolylineSymmetricFromZMinima({
          points: opposingMidline.points,
          normals: opposingMidline.normals,
          triangles: islandTris,
          evalSpacing: makeSpacingFn(opposingMidline.points),
          wrapFraction,
          mode: 'midline',
          priority: 500,
          meta,
        });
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
      if (rawLoop.points.length < 3) continue;

      const smoothedPts = smoothLoop1DGaussian(rawLoop.points, 0.8);
      const apexIndices = new Set(detectInflectionApexes(smoothedPts, rawLoop.normals, inflectionDeg));
      const loopCandidates = sampleClosedLoopSymmetricFromZMinima({
        points: smoothedPts,
        normals: rawLoop.normals,
        islandTris,
        evalSpacing: makeSpacingFn(smoothedPts),
        wrapFraction,
        apexIndices,
        meta,
      });

      for (let k = 0; k < loopCandidates.length; k++) candidates.push(loopCandidates[k]);
    }
  }

  return candidates;
}
