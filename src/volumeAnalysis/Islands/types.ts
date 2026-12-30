import type { VoxelFootprint } from './voxelFootprint';
import type * as THREE from 'three';

/**
 * Unified island model for the Support-tab "Islands" panel (PoC).
 *
 * Two detectors feed this shape — the rebuilt voxel/slice scanner (`detect.ts`)
 * and the mesh-minima scanner (`useMeshMinima.ts`). All coordinates are in
 * world / build-plate space (Z-up, millimeters) so both detectors, the
 * intersection step, and the camera math share a single frame.
 */

/** Which detector produced an island. */
export type IslandSource = 'voxel' | 'minima' | 'overhang';

/**
 * Wire shape of the `scan_overhangs` Tauri command (mesh-normal overhang
 * classification — catches shallow slopes the slice-growth detector cannot).
 */
export interface FootprintMask {
  width: number;
  height: number;
  /** World XY of the mask's top-left pixel center (mm). */
  originX: number;
  originY: number;
  pxMm: number;
  /** Row-major pixels (1 = inside the projected region). */
  data?: number[];
  /** Row-major surface Z (mm) on the region's own triangles (parallel to data). */
  surfaceZ?: number[];
  /** Sparse solid-only `[x, y, z, ...]` samples packed for IPC transport. */
  sparseXyz?: number[];
}

export interface OverhangRegion {
  triangleIds: number[];
  /** World-space centroid per triangle id, in the same order. */
  triangleCentroids?: Array<[number, number, number]>;
  areaMm2: number;
  projectedAreaMm2: number;
  angleDeg: number;
  /** Area-weighted mean face normal (world space, points away from the model). */
  normal: [number, number, number];
  xyMin: [number, number];
  xyMax: [number, number];
  minZ: number;
  maxZ: number;
  footprint: FootprintMask;
  /** Peel-drag moment this patch carries (mm³): `Σ A·sinθ·z` above the part's
   *  own base — the same sum the stability report totals for the pose. A steep
   *  face is self-supporting for formation, so contact on it only resists
   *  toppling, and this share is the constant-free measure of how much of that
   *  job the patch owns. */
  dragMomentMm3?: number;
  /** XY direction the patch's drag pushes the part toward (deg, 0 = +X,
   *  90 = +Y) — the side that lifts. */
  dragDirDeg?: number;
  /** True when the patch came from `classify_steep_flats`: a large planar face
   *  past the self-support angle, classified for toppling, not formation. */
  steepFlat?: boolean;
  /** Triangle-accurate perimeter loops, inset by 0.25 mm (world mm, each loop closed). */
  perimeterLoops?: Vec3Loop[];
  /** Maximum 2D horizontal cantilever standoff (mm) to eroded backing core. */
  maxCantileverStandoffMm?: number;
  /** Fraction [0, 1] of overhang footprint pixels within <= 1.25 mm of eroded backing core. */
  coreBackedFraction?: number;
}

export type Vec3Loop = Array<[number, number, number]>;

/** The `scan_overhangs` answer: the regions, plus the topple report for the
 *  pose they were classified in. The overlay needs the verdict to show what the
 *  placement will actually cover, rather than everything it classified. */
export interface OverhangScan {
  regions: OverhangRegion[];
  stability?: PoseStabilityWire | null;
}

/** Wire shape of the Rust `StabilityReport` (camelCase). */
export interface PoseStabilityWire {
  bearingAreaMm2: number;
  bearingEdges: number;
  centroidDepthMm: number;
  contactDepthMm: number;
  dragMomentMm3: number;
  marginMm: number;
  adhesionRatio: number;
  pushDirDeg: number;
  dragTopMm: number;
  bearingIsRaft: boolean;
  /** Worst bearing edge line, world XY (mm): a point on it and its outward unit
   *  normal. The solved topple-risk evaluation measures peel moments about it. */
  worstEdgePointMm?: [number, number];
  worstEdgeNormal?: [number, number];
}

/** Classification once the voxel and minima sets are intersected (Part C). */
export type IslandClass = 'intersection' | 'voxelOnly' | 'minimaOnly';

/** Non-destructive Stage A structural tier classification. */
export type IslandStructuralTier =
  | 'detached_start'
  | 'structural_island'
  | 'cosmetic_relief'
  | 'covered_duplicate';

/** Reason an island is suppressed by Stage B placement policy. */
export type PlacementSuppressionReason =
  | 'covered_by_overhang'
  | 'below_min_area'
  | 'micro_prominence_relief'
  | 'crowd_shadowed_by_anchor'
  | 'trivial_backed_overhang_ledge'
  | 'steep_flat_stabilization_only';

/** Non-destructive Stage A structural metadata attached to a DetectedIsland. */
export interface DetectedIslandStructuralMeta {
  structuralTier?: IslandStructuralTier;
  prominenceCapped?: boolean;
  defaultPlacementSuppressed?: boolean;
  suppressionReason?: PlacementSuppressionReason;
}

export interface DetectedIsland {
  /** Stable unique id across sources, e.g. "v12" (voxel) or "m7" (minima). */
  id: string;
  /** Owning scene model id when islands are aggregated across multiple models. */
  modelId?: string;
  /** Explicit numeric marker id override (for cross-model uniqueness within float32 exact integer range). */
  markerId?: number;
  source: IslandSource;
  /**
   * Representative contact point — the lowest-Z point of the unsupported
   * region (voxel) or the minimum vertex (minima), in world mm.
   */
  contact: THREE.Vector3;
  /** Z-ordering sort key, equal to `contact.z` (world mm). */
  baseZ: number;
  /** Unsnapped layer base Z (world mm) before surface snap, from native scan. */
  rawBaseZ?: number;
  /** Contact lies on a cavity (internal) surface. Filled by the auto-support
   *  run from the cavity mesh; absent on scan output. */
  interior?: boolean;
  /** Lowest connected cross-section of a detached island, i.e. a start with
   *  nothing below it. Stamped by the auto-support run from `isDetached`; the
   *  start recipe and the forest report read this one field. */
  startIsland?: boolean;

  // --- voxel-detector extras (undefined for minima) ---
  /** Contact footprint area at the island's base layer (mm^2). */
  areaMm2?: number;
  /** Peak pre-merge layer area across the island's span (mm^2). */
  peakAreaMm2?: number;
  /** True when the enclosing solid component is mid-air detached (0-bridge to layer L-1, or L=0). */
  isDetached?: boolean;
  // --- overhang-detector extras (undefined for others) ---
  /** Mean surface angle from horizontal (degrees) — set by the overhang detector. */
  overhangAngleDeg?: number;
  /** Peel-drag moment this overhang patch carries (mm³) — see OverhangRegion. */
  dragMomentMm3?: number;
  /** Direction its drag pushes the part (deg) — the side that lifts. */
  dragDirDeg?: number;
  /** 3D surface area of the patch (mm²). A steep face's PROJECTED area is a
   *  thin strip, so anything asking how big the flat is has to use this one. */
  surfaceAreaMm2?: number;
  /** Highest point of the patch (mm). The anchoring band on a steep flat is
   *  measured from `baseZ` up to a fraction of this. */
  maxZ?: number;
  /** True when the patch is a large planar face past the self-support angle:
   *  it forms fine on its own, so it is a toppling patch, not a formation one,
   *  and the stabilization braces own it instead of the density grid. */
  steepFlat?: boolean;
  /** Model-triangle indices of the overhang region (for surface highlighting). */
  triangleIds?: number[];
  /** Region mean surface normal (world space, away from the model) — lets the
   *  placement pipeline skip whole-mesh raycasts that hit the wrong face on
   *  sloped geometry. */
  surfaceNormal?: { x: number; y: number; z: number };
  /** Inclusive [firstLayer, lastLayer] of the unsupported contact region. */
  layerSpan?: readonly [number, number];
  /** Contact voxel 2D positions (x, y coordinates in world mm) at the base layer.
   *  Overhang regions also carry the surface Z at each voxel. */
  contactVoxels?: VoxelFootprint;
  /** Triangle-accurate perimeter loops, inset by 0.25 mm (world mm). Present for
   *  overhang regions when `scan_overhangs` supplied them; used by the Poisson
   *  anchor ring and grid boundary fill instead of voxel erosion for organic shapes. */
  perimeterLoops?: Vec3Loop[];
  /** Maximum 2D horizontal cantilever standoff (mm) to eroded backing core (overhang). */
  maxCantileverStandoffMm?: number;
  /** Fraction [0, 1] of overhang footprint pixels within <= 1.25 mm of eroded backing core. */
  coreBackedFraction?: number;

  // --- minima-detector extras (undefined for voxel) ---
  /** Source mesh vertex index. */
  vertexIndex?: number;
  /** Seed triangle id. */
  seedTriangleId?: number;
  /** Vertical saddle-to-minimum persistence (mm). */
  persistenceMm?: number;
  /** Accumulated sub-saddle surface area (mm²). */
  basinAreaMm2?: number;
  /** Vertical Z prominence above minimum to nearest escaping saddle (mm). */
  prominenceMm?: number;
  /** Escape saddle height above minimum (mm) when distinct from prominenceMm. */
  escapeHeightMm?: number;
  /** Horizontal distance (mm) from minimum to nearest lateral solid wall. */
  lateralWallDistMm?: number;

  // --- Stage A non-destructive structural metadata ---
  structuralTier?: IslandStructuralTier;
  prominenceCapped?: boolean;
  defaultPlacementSuppressed?: boolean;
  suppressionReason?: PlacementSuppressionReason;

  // --- filtering flags (set by `filtering.ts`, default-ON filter) ---
  /** Contact is within `SUPPORTED_RADIUS_MM` of an existing support tip. */
  supported?: boolean;
  /** Contact sits on the build-plate plane. */
  grounded?: boolean;

  // --- classification + grouping (set by `intersection.ts` / `ordering.ts` / overhang merge) ---
  /** Id of the matched island from the other detector, or null if none. */
  matchedWith?: string | null;
  class?: IslandClass;
  /** Additional coincident mesh minima grouped onto this `'intersection'` island (plain `{x,y,z}` points). */
  subApexes?: Array<{ x: number; y: number; z: number }>;
  /** Non-destructive annotation identifying a covering overhang region on `'voxel'` or `'minima'` islands. */
  coveredByOverhangId?: string;
  /** Cluster-walk grouping index. */
  clusterId?: number;

  // --- support analysis (set by hook for area retention logic) ---
  supportCount?: number;
  fullySupported?: boolean;
  members?: DetectedIsland[];
}

export interface TipInfo {
  pos: THREE.Vector3;
  diameterMm: number;
}

/** Wire shape of a 2D slice envelope inside `SubVolumeBranch` (camelCase). */
export interface SubVolumeSliceEnvelope {
  zMm: number;
  cXy: [number, number];
  radiusMm: number;
  halfMajorMm: number;
  halfMinorMm: number;
  areaMm2: number;
  iMinMm4: number;
  iMaxMm4: number;
  hasHole: boolean;
  weakAxisXy: [number, number];
  contourXy?: number[];
}

/** Wire shape of a Reeb solid sub-volume branch emitted by Rust native scan (camelCase). */
export interface SubVolumeBranch {
  id: string;
  zBirthMm: number;
  zMergeMm: number;
  hSpanMm: number;
  arcLengthMm?: number;
  parentBranchId?: string;
  volMm3: number;
  birthAreaMm2: number;
  minAreaMm2: number;
  areaP50Mm2: number;
  iMinP10Mm4: number;
  iMaxP50Mm4: number;
  widthMajorMm: number;
  thicknessMinorMm: number;
  radiusP50Mm: number;
  grounded: boolean;
  bottomAnchored: boolean;
  splitFromParent: boolean;
  mergedIntoRoot: boolean;
  hasInteriorHole: boolean;
  cBirthXy: [number, number];
  cMergeXy: [number, number];
  axisUnit: [number, number, number];
  weakAxisXy: [number, number];
  slices: SubVolumeSliceEnvelope[];
}

/**
 * Default proximity (mm) for the "already supported" dedupe. Applies to both
 * detectors; mirrors the alt-branch Support Painter minima filter. Tunable in
 * the advanced modal.
 */
export const SUPPORTED_RADIUS_MM = 0.3;

/** Self-support angle for mesh-normal overhang detection (surfaces flatter
 *  than this from horizontal get supports). Tunable per resin later. */
export const OVERHANG_SELF_SUPPORT_ANGLE_DEG = 45;

/** Resolution of the projected-footprint masks emitted by the classifier. */
export const OVERHANG_FOOTPRINT_PX_MM = 0.25;
