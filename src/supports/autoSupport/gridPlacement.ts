import { VoxelFootprintBuilder, cellKey, footprintBounds, footprintToPoints, footprintX, footprintY, footprintZ, type VoxelFootprint } from '@/volumeAnalysis/Islands/voxelFootprint';
import * as THREE from 'three';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { CandidatePoint, PlacementNormalRegime, PlacementNormalSynthesisMode } from './types';
import {
    OVERHANG_SELF_SUPPORT_ANGLE_DEG,
    GRID_SPACING_MIN_FACTOR,
    SLOPE_RELAX_RAMP_START,
    GRID_SPACING_MAX_FACTOR,
    OVERHANG_GRID_MIN_SPAN_MM,
    INTERIOR_CAVITY_SPACING_SCALE,
} from './constants';
import { resolveEffectiveAutoNormalSynthesis, resolveIslandPlacementPolicy, type AutoSupportSettings } from './settings';
import { applyContactTipCaps } from './contactTipCap';
import { measureCandidateCantileverStandoffMm } from './candidateGeneration';
import { hasSolidSurfaceBridge } from './coverage';
import { isSupportBlockedContact } from './supportBlockers';
import { activeSizingBand } from './parameterSizing';
import {
    computeDchar,
    meshWorldScaleInvariants,
    smoothGridBezierSpacingFactor,
    smoothGridRegionBudget,
} from './smoothScale';
import { getSettings } from '../Settings/state';
import { intraRegionZSpacingScale } from './zDensityBudget';
import type { ColumnBasePadInfo } from './tractionOptimization';
import {
    synthesizePlacementNormal,
    type PlacementNormalSynthesisOptions,
    type PlacementNormalSynthesisResult,
} from '../PlacementLogic/PlacementNormalSynthesis';

const _gridSynthResult: PlacementNormalSynthesisResult = {
    normal: new THREE.Vector3(),
    regime: 'raw',
    acceptedSphereTris: 0,
};

/** Build BVH placement normal synthesis options from an active mode, band tip diameter, and gated DevTools overrides. */
export function buildPlacementNormalSynthesisOptions(
    mode: PlacementNormalSynthesisMode,
    contactDiameterMm: number,
): PlacementNormalSynthesisOptions | undefined {
    if (mode === 'raw') return undefined;
    const appSettings = getSettings();
    const devTools = appSettings.devToolsEnabled === true ? appSettings.devTools : undefined;
    return {
        mode,
        contactRadiusMm: contactDiameterMm * 0.5,
        ...(devTools
            ? {
                sampleRadiusScale: devTools.normalSampleRadiusScale,
                flatThresholdDeg: devTools.normalFlatThresholdDeg,
                ...(devTools.normalCreaseThresholdDeg > 0
                    ? { creaseThresholdDeg: devTools.normalCreaseThresholdDeg }
                    : {}),
                deadbandScale: devTools.normalDeadbandScale,
            }
            : {}),
    };
}

const FOOTPRINT_TOLERANCE_MM = 0.25;

/**
 * Boundary voxels of a region's footprint (mask voxel with a missing
 * 8-neighbor), in deterministic loop order (sorted by angle around the
 * footprint centroid), sub-sampled at `spacing` intervals. Used by the
 * boundary-fill pass: the dynamic grid's outer ring covers straight edges
 * exactly; fill only where the boundary curves away from the lattice
 * (corners, holes, rotated edges) and no grid point is within `spacing`.
 */
export function buildBoundaryPoints(
    voxels: VoxelFootprint,
    spacing: number,
    fallbackZ: number,
): Array<{ x: number; y: number; z: number }> {
    if (voxels.count === 0) return [];
    const set = new Set<number>();
    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < voxels.count; i++) {
        set.add(cellKey(Math.round(footprintX(voxels, i) * 4), Math.round(footprintY(voxels, i) * 4)));
        sumX += footprintX(voxels, i);
        sumY += footprintY(voxels, i);
    }
    const cx = sumX / voxels.count;
    const cy = sumY / voxels.count;

    const boundary: Array<{ x: number; y: number; z?: number }> = [];
    for (let i = 0; i < voxels.count; i++) {
        const kx = Math.round(footprintX(voxels, i) * 4);
        const ky = Math.round(footprintY(voxels, i) * 4);
        let onEdge = false;
        for (let dx = -1; dx <= 1 && !onEdge; dx++) {
            for (let dy = -1; dy <= 1 && !onEdge; dy++) {
                if (dx === 0 && dy === 0) continue;
                if (!set.has(cellKey(kx + dx, ky + dy))) onEdge = true;
            }
        }
        if (onEdge) boundary.push({ x: footprintX(voxels, i), y: footprintY(voxels, i), z: footprintZ(voxels, i) ?? undefined });
    }
    if (boundary.length === 0) return [];

    boundary.sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    const step = Math.max(1, Math.round(spacing / 0.25));
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let i = 0; i < boundary.length; i += step) {
        pts.push({ x: boundary[i].x, y: boundary[i].y, z: boundary[i].z ?? fallbackZ });
    }
    return pts;
}

/** Absolute floor on grid/poisson spacing (mm) — no combination of factors may
 *  push past proven commercial practice (heaviest documented preset ≈ 1.5 mm). */
export const GRID_SPACING_FLOOR_MM = 1.2;

/** Surface sampler: resolve a footprint point to its surface Z, or null when
 *  the point lies outside the region. The triangle path also reports the
 *  contact face and its world-space normal so callers can honor the
 *  support-blocker mask and local surface inclination with no extra raycast. */
export interface SurfaceSample {
    z: number;
    faceIndex?: number;
    normal?: { x: number; y: number; z: number };
}

export type SurfaceSampler = (x: number, y: number) => SurfaceSample | null;

const _surfaceRaycaster = new THREE.Raycaster();
const DOUBLE_SIDED_SURFACE_MATERIAL = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });

/**
 * Triangle-accurate surface sampler for one region: an upward raycast from
 * just below the region's base, accepted only when the hit face belongs to
 * that region (`triangleIds`, same indexing as IslandOverhangOverlay).
 * Containment and Z are exact mesh quantities — the 0.25 mm voxel
 * quantization of the fallback disappears. Returns null when the mesh or the
 * region's triangle list is unavailable; callers fall back to the voxel
 * sampler.
 *
 * Upward direction matches resolveSurfaceNormal in autoPlace (support
 * contacts sit on undersides); the faceIndex filter makes occluding geometry
 * above or below the region irrelevant, and the double-sided material swap
 * keeps mixed-orientation regions fully reachable.
 */
export function createTriangleSurfaceAt(
    island: DetectedIsland,
    mesh?: THREE.Mesh,
): SurfaceSampler | null {
    const ids = island.triangleIds;
    if (!mesh || !ids || ids.length === 0) return null;
    const triSet = new Set(ids);
    let normalByFace: Map<number, { x: number; y: number; z: number } | null> | null = null;
    return (x: number, y: number): SurfaceSample | null => {
        _surfaceRaycaster.set(
            new THREE.Vector3(x, y, island.baseZ - 2),
            new THREE.Vector3(0, 0, 1),
        );
        const originalMaterial = mesh.material;
        mesh.material = DOUBLE_SIDED_SURFACE_MATERIAL;
        try {
            for (const hit of _surfaceRaycaster.intersectObject(mesh, false)) {
                if (hit.faceIndex != null && triSet.has(hit.faceIndex)) {
                    if (!normalByFace) normalByFace = new Map();
                    let faceNormal = normalByFace.get(hit.faceIndex);
                    if (faceNormal === undefined) {
                        faceNormal = faceNormalAt(mesh, hit.faceIndex);
                        normalByFace.set(hit.faceIndex, faceNormal);
                    }
                    return faceNormal
                        ? { z: hit.point.z, faceIndex: hit.faceIndex, normal: faceNormal }
                        : { z: hit.point.z, faceIndex: hit.faceIndex };
                }
            }
        } finally {
            mesh.material = originalMaterial;
        }
        return null;
    };
}

/**
 * Voxel fallback sampler: the nearest footprint voxel within 0.25 mm
 * supplies containment and Z (pre-triangle behavior). The spatial hash is
 * built lazily so regions served by the triangle sampler never pay for it.
 */
export function createVoxelSurfaceAt(
    voxels: Array<{ x: number; y: number; z?: number }>,
    cellSize: number,
    minZ: number,
): SurfaceSampler {
    const tolSq = FOOTPRINT_TOLERANCE_MM * FOOTPRINT_TOLERANCE_MM;
    let hash: Map<string, Array<{ x: number; y: number; z?: number }>> | null = null;
    return (x: number, y: number): { z: number } | null => {
        if (!hash) {
            hash = new Map();
            for (const p of voxels) {
                const key = `${Math.floor(p.x / cellSize)},${Math.floor(p.y / cellSize)}`;
                const bucket = hash.get(key);
                if (bucket) bucket.push(p);
                else hash.set(key, [p]);
            }
        }
        const gx = Math.floor(x / cellSize);
        const gy = Math.floor(y / cellSize);
        let bestD2 = Infinity;
        let bestZ = minZ;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                const bucket = hash.get(`${gx + dx},${gy + dy}`);
                if (!bucket) continue;
                for (const p of bucket) {
                    const ddx = x - p.x;
                    const ddy = y - p.y;
                    const d2 = ddx * ddx + ddy * ddy;
                    if (d2 <= tolSq && d2 < bestD2) {
                        bestD2 = d2;
                        if (p.z != null) bestZ = p.z;
                    }
                }
            }
        }
        return bestD2 <= tolSq ? { z: bestZ } : null;
    };
}

/**
 * Sample triangle-accurate perimeter loops at uniform spacing.
 * Loops are already inset by 0.25 mm (Rust) so no erosion is needed.
 * Each loop is closed — segment n-1 wraps to 0. Returns points with
 * interpolated Z.
 */
export function samplePerimeterLoops(
    loops: Array<Array<[number, number, number]>>,
    spacing: number,
    minZ: number,
): Array<{ x: number; y: number; z: number }> {
    const out: Array<{ x: number; y: number; z: number }> = [];
    if (!loops || loops.length === 0 || spacing <= 0) return out;
    for (const loop of loops) {
        if (!loop || loop.length < 2) continue;
        // Compute total length (XY Euclidean — overhangs are shallow, Z drift small)
        let total = 0;
        const segLen: number[] = [];
        for (let i = 0; i < loop.length; i++) {
            const a = loop[i];
            const b = loop[(i + 1) % loop.length];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const dz = b[2] - a[2];
            const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
            segLen.push(len);
            total += len;
        }
        if (total < 1e-6) {
            // Degenerate — emit centroid
            const a = loop[0];
            out.push({ x: a[0], y: a[1], z: a[2] ?? minZ });
            continue;
        }
        const steps = Math.max(1, Math.round(total / spacing));
        const stepDist = total / steps;
        let segIdx = 0;
        let segStart = 0;
        let segEnd = segLen[0];
        for (let s = 0; s < steps; s++) {
            const target = s * stepDist;
            while (target > segEnd + 1e-9 && segIdx + 1 < segLen.length) {
                segIdx++;
                segStart = segEnd;
                segEnd += segLen[segIdx];
            }
            const a = loop[segIdx];
            const b = loop[(segIdx + 1) % loop.length];
            const t = segLen[segIdx] > 1e-9 ? (target - segStart) / segLen[segIdx] : 0;
            const x = a[0] + (b[0] - a[0]) * t;
            const y = a[1] + (b[1] - a[1]) * t;
            const z = (a[2] ?? minZ) + ((b[2] ?? minZ) - (a[2] ?? minZ)) * t;
            out.push({ x, y, z });
        }
    }
    return out;
}

/** Perimeter contact inset (mm): a support centered ON the region boundary
 *  hangs half its contact disc past the edge — half attached to air. The
 *  perimeter ring (and grid outer ring / boundary fill) is generated on the
 *  footprint ERODED by this amount (1 mask pixel = 0.25 mm): covers the max
 *  standard tip-contact radius (anchor 0.4 mm → 0.2 mm) plus a 0.05 mm
 *  margin — fully on the surface, not over-inset. */
export const PERIMETER_CONTACT_INSET_MM = 0.25;

/** Mask pixels eroded per side = PERIMETER_CONTACT_INSET_MM / 0.25. */
const PERIMETER_ERODE_PIXELS = 1;

/**
 * Interior voxels of a footprint: mask pixels whose 2-pixel neighborhood is
 * fully present (morphological erosion). The region shrunken so a support
 * centered on its boundary keeps its whole contact disc on the surface.
 * Erosion (not centroid offsetting) so concave edges and holes inset in the
 * correct local direction. Empty for regions thinner than the inset — callers
 * fall back to the raw boundary.
 */
export function erodeFootprint(voxels: VoxelFootprint): VoxelFootprint {
    const set = new Set<number>();
    for (let i = 0; i < voxels.count; i++) {
        set.add(cellKey(Math.round(footprintX(voxels, i) * 4), Math.round(footprintY(voxels, i) * 4)));
    }
    const interior = new VoxelFootprintBuilder(voxels.count, voxels.z !== null);
    for (let i = 0; i < voxels.count; i++) {
        const kx = Math.round(footprintX(voxels, i) * 4);
        const ky = Math.round(footprintY(voxels, i) * 4);
        let all = true;
        for (let dx = -PERIMETER_ERODE_PIXELS; dx <= PERIMETER_ERODE_PIXELS && all; dx++) {
            for (let dy = -PERIMETER_ERODE_PIXELS; dy <= PERIMETER_ERODE_PIXELS && all; dy++) {
                if (dx === 0 && dy === 0) continue;
                if (!set.has(cellKey(kx + dx, ky + dy))) all = false;
            }
        }
        if (all) interior.push(footprintX(voxels, i), footprintY(voxels, i), footprintZ(voxels, i) ?? undefined);
    }
    return interior.build();
}

/** Boundary-ring spacing relative to the infill spacing. */
export const PERIMETER_RING_FACTOR = 0.85;

/** Floor on the boundary-ring spacing (mm). */
export const PERIMETER_SPACING_FLOOR_MM = 1.5;

/** Per-region candidate cap: the placement pipeline pathfinds every candidate
 *  synchronously, so densification must never silently exceed this. */
export const MAX_GRID_CANDIDATES_PER_REGION = 800;

/**
 * Target spacing for a region — the shared density formula used by the grid
 * phase (and later the Poisson sampler). Empirical curve, no load model:
 *
 *   spacing = max(floor, √areaPerSupport × (flat + angleT × (relax − flat)) × anchor)
 *   flat    = flatDensityBoost × (threshold / area)^suctionAreaExponent   (area > threshold)
 *   flat    = flatDensityBoost × (threshold / area)^suctionAreaExponent   (area > threshold)
 *
 * - Angle term: flat ceilings (0°) densest, slopes at the self-support angle
 *   sparsest — direction from peel physics (force ∝ cross-section), values are
 *   calibration knobs.
 * - Suction term: large shallow ceilings densify sublinearly with projected
 *   area (peel grows with cross-section; direction physical, curve empirical).
 */
/** Reference footprint area (mm²) above which suction densification kicks in.
 *  Decoupled from `gridAreaThresholdMm2` (4 mm²) so small miniature soles get
 *  perimeter sampling without triggering large-slab suction compaction. */
const SUCTION_REFERENCE_AREA_MM2 = 25;

export function computeAngleSpacingForIsland(
    island: DetectedIsland,
    settings: AutoSupportSettings,
    localAngleDeg: number,
): number {
    const baseSpacing = Math.sqrt(Math.max(settings.areaPerSupportMm2, 0.5));
    const selfSupportAngleDeg = settings.overhangSelfSupportAngleDeg
        ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG;
    // Relaxation is a last-stretch effect, not a ramp from flat (see
    // `SLOPE_RELAX_RAMP_START`): below the start the region keeps the flat spacing,
    // because a shallow underside is a formation overhang like any other ceiling.
    const relaxStartDeg = selfSupportAngleDeg * SLOPE_RELAX_RAMP_START;
    const rampDeg = Math.max(1e-6, selfSupportAngleDeg - relaxStartDeg);
    const angleT = Math.min(1, Math.max(0, (localAngleDeg - relaxStartDeg) / rampDeg));
    const minFactor = settings.flatDensityBoost ?? GRID_SPACING_MIN_FACTOR;
    const maxFactor = settings.slopeRelaxFactor ?? GRID_SPACING_MAX_FACTOR;

    const area = island.areaMm2 ?? 0;
    const threshold = Math.max(SUCTION_REFERENCE_AREA_MM2, settings.gridAreaThresholdMm2);
    const exponent = settings.suctionAreaExponent ?? 0;
    const areaScale = exponent > 0 && area > threshold
        ? Math.pow(threshold / area, exponent)
        : 1;

    const flatFactor = minFactor * areaScale;
    const spacing = baseSpacing
        * (flatFactor + angleT * (maxFactor - flatFactor));
    return Math.max(GRID_SPACING_FLOOR_MM, spacing);
}

export function computeRegionSpacing(
    island: DetectedIsland,
    settings: AutoSupportSettings,
): number {
    return computeAngleSpacingForIsland(island, settings, island.overhangAngleDeg ?? 0);
}

/**
 * Resample a region's perimeter loops as a 2D-projected boundary ring.
 *
 * The Rust classifier's loops are 3D and wind up tall regions; projecting to
 * the XY plane and resampling at fixed arc-length spacing means a sliver's
 * ring is a short line and a sole's ring follows its outline — the ring can
 * never climb a limb, because Z does not lengthen the boundary. Each sample's
 * Z comes from the region's surface sampler (triangle-exact when available).
 * Points that resolve outside the footprint are dropped; near-duplicates
 * across overlapping projected loops are deduped. Returns null when the
 * region carries no usable loops (caller falls back to the voxel boundary).
 */
/** Turning angle (deg) above which a 2D boundary vertex counts as a sharp convex corner (e.g. toe tips, rim corners). */
const BOUNDARY_CONVEX_CORNER_COS = Math.cos((35 * Math.PI) / 180);
const BOUNDARY_MACRO_CORNER_COS = Math.cos((30 * Math.PI) / 180);
const BOUNDARY_SAWTOOTH_CONCAVE_COS = Math.cos((20 * Math.PI) / 180);
const BOUNDARY_CORNER_MIN_EDGE_MM = 0.25;
const BOUNDARY_LOCAL_SLOPE_ABS_NZ_MAX = 0.90;
const BOUNDARY_LOCAL_SLOPE_DZ_RATIO_MIN = 0.35;
const BOUNDARY_RIM_TIGHTEN_START_NZ = Math.cos((25 * Math.PI) / 180);
const BOUNDARY_RIM_TIGHTEN_FULL_NZ = Math.cos((42 * Math.PI) / 180);
const BOUNDARY_RIM_TIGHTEN_FACTOR = 0.78;
const BOUNDARY_MAX_CHAIN_STEP_STRETCH = 1.15;
export const BOUNDARY_MIN_INTERNAL_HOLE_AREA_MM2 = 3.0;
export const BOUNDARY_TORTUOSITY_NOOP_MAX = 1.06;
export const BOUNDARY_TORTUOSITY_FULL_MIN = 1.12;
const COLLAR_ANGLE_MIN_DEG = 48;
const COLLAR_ANGLE_MAX_DEG = 63;
const COLLAR_NEG_NZ_MAX = Math.cos((COLLAR_ANGLE_MIN_DEG * Math.PI) / 180);
const COLLAR_NEG_NZ_MIN = Math.cos((COLLAR_ANGLE_MAX_DEG * Math.PI) / 180);
const COLLAR_TARGET_NEG_NZ = Math.cos((((COLLAR_ANGLE_MIN_DEG + COLLAR_ANGLE_MAX_DEG) * 0.5) * Math.PI) / 180);
const _collarRaycaster = new THREE.Raycaster();
const _collarRayOrigin = new THREE.Vector3();
const _collarUpDir = new THREE.Vector3(0, 0, 1);
const BOUNDARY_HEEL_FLANK_MIN_Z_SPAN_MM = 0.45;
const LOW_Z_INTERIOR_TILT_LEAD_SCALE = 0.78;
const LOW_Z_INTERIOR_TILT_TRAIL_SCALE = 1.08;
const STEEP_FLAT_LOW_Z_TAPER_MIN_MM = 18.0;
const STEEP_FLAT_LOW_Z_TAPER_MAX_MM = 45.0;
const STEEP_FLAT_LOW_Z_TAPER_FRACTION = 0.22;
const BUMPER_LEAD_SMALL_MM = 4.0;
const BUMPER_LEAD_MEDIUM_MM = 16.0;
const BUMPER_LEAD_LARGE_MM = 40.0;

/**
 * 3-regime smooth C1 leading-edge anti-curl backing bumper density scale:
 *  - Regime 1 (L_lead <= 4 mm):  0 (tiny/narrow features need no backing row)
 *  - Regime 2 (4 < L_lead < 16): smoothstep 0 -> 0.5
 *  - Regime 3 (16 <= L_lead < 40): smoothstep 0.5 -> 1.0
 *  - Broad (L_lead >= 40 mm):   1.0 (full backing row proportional to L_lead, no 8-tip cliff)
 */
export function leadingEdgeBumperScale(lLeadMm: number): number {
    if (!(lLeadMm > BUMPER_LEAD_SMALL_MM)) return 0;
    if (lLeadMm < BUMPER_LEAD_MEDIUM_MM) {
        const u = (lLeadMm - BUMPER_LEAD_SMALL_MM) / (BUMPER_LEAD_MEDIUM_MM - BUMPER_LEAD_SMALL_MM);
        return 0.5 * u * u * (3 - 2 * u);
    }
    if (lLeadMm < BUMPER_LEAD_LARGE_MM) {
        const u = (lLeadMm - BUMPER_LEAD_MEDIUM_MM) / (BUMPER_LEAD_LARGE_MM - BUMPER_LEAD_MEDIUM_MM);
        return 0.5 + 0.5 * u * u * (3 - 2 * u);
    }
    return 1.0;
}

export interface BoundarySampleOptions {
    /** Spacing multiplier on the low leading edge of tilted flat-ish loops (`0.72` default). */
    leadingEdgeFactor?: number;
    /** Spacing multiplier on the high trailing edge of tilted flat-ish loops (`1.12` default). */
    trailingEdgeFactor?: number;
    /** Enable Z-graded leading/trailing spacing when loop Z span >= 0.4 mm (default `true`). */
    tiltEnabled?: boolean;
    /** When set, apply an intra-region birth-zone Z-gradient for dz = z - baseZ <= 1.40 mm. */
    birthZoneBaseZ?: number;
    /** When true, measure chain arc length and dedup spacing in 3D surface metric (for steep tilted flats). */
    use3DArcLength?: boolean;
    /** When true, tighten corner dedup floor so compact elevated column-base soles pin all corners. */
    columnBasePad?: boolean;
    /** Minimum 2D area (mm²) for internal hole loops to emit boundary rings (0 = keep all holes). */
    minHoleAreaMm2?: number;
}

type BoundarySampledVert = {
    x: number;
    y: number;
    z: number;
    faceIndex?: number;
    normal?: { x: number; y: number; z: number };
};

function emitSymmetricHeelFlanks(
    loop: Array<[number, number, number]>,
    sampledVerts: Array<BoundarySampledVert | null>,
    minZIdx: number,
    flankDist: number,
    use3DArc: boolean,
    isSlopedNormal: (n?: { x: number; y: number; z: number }) => boolean,
    surfaceAt: SurfaceSampler,
    tryPush: (
        p: { x: number; y: number; z: number; faceIndex?: number },
        distSq: number,
        pIsSloped?: boolean,
    ) => boolean,
): void {
    const n = loop.length;
    if (n < 3 || flankDist <= 1e-6) return;
    const flankMinDistSq = (flankDist * 0.45) ** 2;
    for (const dir of [1, -1] as const) {
        let acc = 0;
        let curIdx = minZIdx;
        for (let step = 0; step < n; step++) {
            const nextIdx = dir === 1 ? (curIdx + 1) % n : (curIdx + n - 1) % n;
            const a = loop[curIdx]!;
            const b = loop[nextIdx]!;
            const sa = sampledVerts[curIdx];
            const sb = sampledVerts[nextIdx];
            const za = sa?.z ?? a[2];
            const zb = sb?.z ?? b[2];
            const len2d = Math.hypot(b[0] - a[0], b[1] - a[1]);
            const dzAbs = Number.isFinite(za) && Number.isFinite(zb) ? Math.abs(zb - za) : 0;
            const segUse3D = use3DArc
                || isSlopedNormal(sa?.normal)
                || isSlopedNormal(sb?.normal)
                || (len2d > 1e-4 && dzAbs / len2d > BOUNDARY_LOCAL_SLOPE_DZ_RATIO_MIN);
            const segLen = segUse3D && Number.isFinite(za) && Number.isFinite(zb)
                ? Math.min(len2d / 0.35, Math.hypot(b[0] - a[0], b[1] - a[1], zb - za))
                : len2d;
            if (acc + segLen >= flankDist - 1e-9 && segLen > 1e-9) {
                const t = Math.min(1, Math.max(0, (flankDist - acc) / segLen));
                const x = a[0] + (b[0] - a[0]) * t;
                const y = a[1] + (b[1] - a[1]) * t;
                const surf = surfaceAt(x, y);
                if (surf) {
                    tryPush(
                        { x, y, z: surf.z, faceIndex: surf.faceIndex },
                        flankMinDistSq,
                        isSlopedNormal(surf.normal),
                    );
                }
                break;
            }
            acc += segLen;
            curIdx = nextIdx;
        }
    }
}

export function sampleBoundary2D(
    loops: Array<Array<[number, number, number]>> | undefined,
    spacing: number,
    surfaceAt: SurfaceSampler,
    options?: BoundarySampleOptions,
): Array<{ x: number; y: number; z: number; faceIndex?: number }> | null {
    if (!loops || loops.length === 0 || spacing <= 0) return null;
    if (!loops.some((l) => l.length >= 2)) return null;

    const deduped: Array<{ x: number; y: number; z: number; faceIndex?: number }> = [];
    const dedupedSloped: boolean[] = [];
    const cornerMinDist = options?.columnBasePad ? Math.max(1.10, spacing * 0.55) : Math.max(1.4, spacing * 0.6);
    const cornerMinDistSq = cornerMinDist * cornerMinDist;
    const tiltEnabled = options?.tiltEnabled !== false;
    const leadFactor = options?.leadingEdgeFactor ?? 0.85;
    const trailFactor = options?.trailingEdgeFactor ?? 1.12;

    const use3DArc = options?.use3DArcLength === true;
    const isSlopedNormal = (n?: { x: number; y: number; z: number }): boolean =>
        n !== undefined && Math.abs(n.z) < BOUNDARY_LOCAL_SLOPE_ABS_NZ_MAX;

    const tryPush = (
        p: { x: number; y: number; z: number; faceIndex?: number },
        distSq: number,
        pIsSloped = false,
    ): boolean => {
        for (let qi = 0; qi < deduped.length; qi++) {
            const q = deduped[qi]!;
            const dx = p.x - q.x;
            const dy = p.y - q.y;
            const use3D = use3DArc || pIsSloped || dedupedSloped[qi]!;
            const dz = use3D ? (p.z - q.z) : 0;
            if (dx * dx + dy * dy + dz * dz < distSq) return false;
        }
        deduped.push(p);
        dedupedSloped.push(pIsSloped);
        return true;
    };

    const perLoopMeta: Array<{
        sampledVerts: Array<BoundarySampledVert | null>;
        pinnedIndices: number[];
        loopMinZ: number;
        loopZSpan: number;
        minZIdx: number;
        isHole: boolean;
        totalPerim2D: number;
        macroHalfW: number;
        skipLoop: boolean;
    }> = [];

    const localSpacingAt = (
        z: number,
        absNz: number | undefined,
        loopMinZ: number,
        loopZSpan: number,
    ): number => {
        let localSpacing = spacing;
        let appliedTiltGrading = false;
        if (tiltEnabled && loopZSpan >= 0.4 && Number.isFinite(z)) {
            const leadThreshold = loopMinZ + Math.max(0.8, 0.22 * loopZSpan);
            const trailThreshold = loopMinZ + 0.72 * loopZSpan;
            const leadSpacing = Math.max(PERIMETER_SPACING_FLOOR_MM * 0.85, spacing * leadFactor);
            const trailSpacing = spacing * trailFactor;
            if (z <= leadThreshold) {
                localSpacing = leadSpacing;
                appliedTiltGrading = true;
            } else if (z >= trailThreshold) {
                localSpacing = trailSpacing;
                appliedTiltGrading = true;
            } else if (trailThreshold > leadThreshold + 1e-6) {
                const t = (z - leadThreshold) / (trailThreshold - leadThreshold);
                localSpacing = leadSpacing + (trailSpacing - leadSpacing) * t;
                appliedTiltGrading = true;
            }
        }
        if (!appliedTiltGrading && absNz !== undefined && absNz < BOUNDARY_RIM_TIGHTEN_START_NZ) {
            const tSlope = Math.min(
                1,
                Math.max(
                    0,
                    (BOUNDARY_RIM_TIGHTEN_START_NZ - absNz)
                        / (BOUNDARY_RIM_TIGHTEN_START_NZ - BOUNDARY_RIM_TIGHTEN_FULL_NZ),
                ),
            );
            const slopeScale = 1 - (1 - BOUNDARY_RIM_TIGHTEN_FACTOR) * tSlope;
            localSpacing = Math.max(PERIMETER_SPACING_FLOOR_MM * 0.85, localSpacing * slopeScale);
        }
        if (options?.birthZoneBaseZ !== undefined && Number.isFinite(z)) {
            const dz = z - options.birthZoneBaseZ;
            if (dz <= 1.40) {
                const t = Math.max(0, Math.min(1, (dz - 0.15) / 1.25));
                const birthScale = 0.68 + 0.32 * t;
                const birthSpacing = Math.max(PERIMETER_SPACING_FLOOR_MM * 0.68, spacing * birthScale);
                if (birthSpacing < localSpacing) {
                    localSpacing = birthSpacing;
                }
            }
        }
        return Math.max(PERIMETER_SPACING_FLOOR_MM * 0.68, localSpacing);
    };

    // Pass 1: Pin sharp convex corners and local Z minima along each closed loop
    // first so scalloped leading edges (toe tips, heel crests, sharp cuffs) are
    // anchored before subdividing every corner-to-corner edge chain.
    // On dense mesh-cutoff loops, filter high-frequency 45° triangle-boundary
    // sawtooth teeth/notches via a scale-bounded ±W macro window so spherical/curved
    // rims do not fragment into uneven greedy pin clusters while small regions retain detail.
    const baseMacroHalfW = Math.max(1.5, 0.65 * spacing);

    for (let li = 0; li < loops.length; li++) {
        const loop = loops[li];
        const n = loop.length;
        if (n < 3) {
            perLoopMeta.push({ sampledVerts: [], pinnedIndices: [], loopMinZ: 0, loopZSpan: 0, minZIdx: 0, isHole: false, totalPerim2D: 0, macroHalfW: 0, skipLoop: false });
            continue;
        }

        let depth = 0;
        const sx = loop[0][0];
        const sy = loop[0][1];
        for (let lj = 0; lj < loops.length; lj++) {
            if (lj === li || loops[lj].length < 3) continue;
            if (pointInPolygon2D(sx, sy, loops[lj])) depth++;
        }
        const isHole = depth % 2 === 1;

        let area2 = 0;
        const edge2d = new Float64Array(n);
        let totalPerim2D = 0;
        for (let i = 0; i < n; i++) {
            const a = loop[i];
            const b = loop[(i + 1) % n];
            area2 += a[0] * b[1] - b[0] * a[1];
            const d2 = Math.hypot(b[0] - a[0], b[1] - a[1]);
            edge2d[i] = d2;
            totalPerim2D += d2;
        }
        const windingSign = area2 >= 0 ? 1 : -1;
        const absLoopArea2D = 0.5 * Math.abs(area2);
        const minHoleArea = options?.minHoleAreaMm2 ?? 0;
        const skipMicroHole = isHole
            && minHoleArea > 0
            && absLoopArea2D < minHoleArea
            && totalPerim2D < Math.max(6.0, 2.25 * spacing);
        if (skipMicroHole) {
            perLoopMeta.push({
                sampledVerts: [],
                pinnedIndices: [],
                loopMinZ: 0,
                loopZSpan: 0,
                minZIdx: 0,
                isHole,
                totalPerim2D,
                macroHalfW: 0,
                skipLoop: true,
            });
            continue;
        }

        const sampledVerts: Array<BoundarySampledVert | null> = new Array(n);
        let loopMinZ = Infinity;
        let loopMaxZ = -Infinity;
        let minZIdx = 0;
        for (let i = 0; i < n; i++) {
            const s = surfaceAt(loop[i][0], loop[i][1]);
            const v: BoundarySampledVert | null = s
                ? { x: loop[i][0], y: loop[i][1], z: s.z, faceIndex: s.faceIndex, normal: s.normal }
                : null;
            sampledVerts[i] = v;
            if (v) {
                if (v.z < loopMinZ) {
                    loopMinZ = v.z;
                    minZIdx = i;
                }
                if (v.z > loopMaxZ) loopMaxZ = v.z;
            }
        }
        const loopZSpan = Number.isFinite(loopMinZ) && Number.isFinite(loopMaxZ)
            ? Math.max(0, loopMaxZ - loopMinZ)
            : 0;

        const macroHalfW = Math.max(0.75, Math.min(baseMacroHalfW, totalPerim2D / 16, 3.5));
        const macroFullW = 2 * macroHalfW;
        const useMacroFilter = n >= 8 && totalPerim2D >= 4 * macroFullW;
        const vertZ = (idx: number): number => sampledVerts[idx]?.z ?? loop[idx]![2];
        const integrateLoopWindow = (
            startIdx: number,
            dir: 1 | -1,
            dStart: number,
            dEnd: number,
        ): { meanX: number; meanY: number; meanZ: number; minZ: number; signFlips: number } => {
            let acc = 0;
            let wx = 0;
            let wy = 0;
            let wz = 0;
            let wSum = 0;
            let minZVal = Infinity;
            let prevDzSign = 0;
            let signFlips = 0;
            let curIdx = startIdx;
            for (let step = 0; step < n && acc < dEnd - 1e-9; step++) {
                const nextIdx = dir === 1 ? (curIdx + 1) % n : (curIdx + n - 1) % n;
                const segLen = dir === 1 ? edge2d[curIdx]! : edge2d[nextIdx]!;
                const a = loop[curIdx]!;
                const b = loop[nextIdx]!;
                const az = vertZ(curIdx);
                const bz = vertZ(nextIdx);
                const dzEdge = bz - az;
                if (Math.abs(dzEdge) > 0.03) {
                    const sgn = dzEdge > 0 ? 1 : -1;
                    if (prevDzSign !== 0 && sgn !== prevDzSign) signFlips++;
                    prevDzSign = sgn;
                }
                const s0 = acc;
                const s1 = acc + segLen;
                const lo = Math.max(s0, dStart);
                const hi = Math.min(s1, dEnd);
                if (hi > lo + 1e-9 && segLen > 1e-9) {
                    const t0 = (lo - s0) / segLen;
                    const t1 = (hi - s0) / segLen;
                    const tm = 0.5 * (t0 + t1);
                    const w = hi - lo;
                    wx += w * (a[0] + (b[0] - a[0]) * tm);
                    wy += w * (a[1] + (b[1] - a[1]) * tm);
                    wz += w * (az + (bz - az) * tm);
                    wSum += w;
                    const z0 = az + (bz - az) * t0;
                    const z1 = az + (bz - az) * t1;
                    if (z0 < minZVal) minZVal = z0;
                    if (z1 < minZVal) minZVal = z1;
                }
                acc = s1;
                curIdx = nextIdx;
            }
            if (wSum <= 1e-9) {
                const p = loop[startIdx]!;
                const pz = vertZ(startIdx);
                return { meanX: p[0], meanY: p[1], meanZ: pz, minZ: pz, signFlips };
            }
            return {
                meanX: wx / wSum,
                meanY: wy / wSum,
                meanZ: wz / wSum,
                minZ: Number.isFinite(minZVal) ? minZVal : wz / wSum,
                signFlips,
            };
        };

        const priorityCorners: Array<{
            idx: number;
            pt: { x: number; y: number; z: number; faceIndex?: number };
            sloped: boolean;
            score: number;
        }> = [];
        for (let i = 0; i < n; i++) {
            const cur = sampledVerts[i];
            if (!cur) continue;
            const prev = loop[(i + n - 1) % n];
            const curr = loop[i];
            const next = loop[(i + 1) % n];
            const e1x = curr[0] - prev[0];
            const e1y = curr[1] - prev[1];
            const e2x = next[0] - curr[0];
            const e2y = next[1] - curr[1];
            const len1 = edge2d[(i + n - 1) % n]!;
            const len2 = edge2d[i]!;

            let isConvexCorner = false;
            let sharpness = 0;
            if (len1 >= BOUNDARY_CORNER_MIN_EDGE_MM && len2 >= BOUNDARY_CORNER_MIN_EDGE_MM) {
                const dot = (e1x * e2x + e1y * e2y) / (len1 * len2);
                const cross = (e1x * e2y - e1y * e2x) * windingSign;
                const outwardTurn = isHole ? cross < 0 : cross > 0;
                if (outwardTurn && dot <= BOUNDARY_CONVEX_CORNER_COS) {
                    isConvexCorner = true;
                    sharpness = 1 - dot; // [0.18, 2.0] — sharper tips score higher
                }
            }

            const prevS = sampledVerts[(i + n - 1) % n];
            const nextS = sampledVerts[(i + 1) % n];
            let isLocalZMin = loopZSpan >= 0.35
                && prevS !== null && nextS !== null
                && cur.z <= prevS.z - 0.05
                && cur.z <= nextS.z - 0.05;

            if (useMacroFilter && (isConvexCorner || isLocalZMin)) {
                const backInner = integrateLoopWindow(i, -1, 0, macroHalfW);
                const backOuter = integrateLoopWindow(i, -1, macroHalfW, macroFullW);
                const fwdInner = integrateLoopWindow(i, 1, 0, macroHalfW);
                const fwdOuter = integrateLoopWindow(i, 1, macroHalfW, macroFullW);

                if (isConvexCorner) {
                    const t1x = backInner.meanX - backOuter.meanX;
                    const t1y = backInner.meanY - backOuter.meanY;
                    const t2x = fwdOuter.meanX - fwdInner.meanX;
                    const t2y = fwdOuter.meanY - fwdInner.meanY;
                    const tLen1 = Math.hypot(t1x, t1y);
                    const tLen2 = Math.hypot(t2x, t2y);
                    if (tLen1 > 1e-6 && tLen2 > 1e-6) {
                        const macroDot = (t1x * t2x + t1y * t2y) / (tLen1 * tLen2);
                        const macroCross = (t1x * t2y - t1y * t2x) * windingSign;
                        const macroOutward = isHole ? macroCross < 0 : macroCross > 0;
                        const prev2 = loop[(i + n - 2) % n]!;
                        const next2 = loop[(i + 2) % n]!;
                        const e0x = prev[0] - prev2[0];
                        const e0y = prev[1] - prev2[1];
                        const e3x = next2[0] - next[0];
                        const e3y = next2[1] - next[1];
                        const len0 = edge2d[(i + n - 2) % n]!;
                        const len3 = edge2d[(i + 1) % n]!;
                        const cPrev = (e0x * e1y - e0y * e1x) * windingSign;
                        const cNext = (e2x * e3y - e2y * e3x) * windingSign;
                        const prevConcave = len0 > 1e-6 && len1 > 1e-6 && len1 <= spacing * 1.25
                            && (isHole ? cPrev > 0 : cPrev < 0)
                            && ((e0x * e1x + e0y * e1y) / (len0 * len1) <= BOUNDARY_SAWTOOTH_CONCAVE_COS);
                        const nextConcave = len2 > 1e-6 && len3 > 1e-6 && len2 <= spacing * 1.25
                            && (isHole ? cNext > 0 : cNext < 0)
                            && ((e2x * e3x + e2y * e3y) / (len2 * len3) <= BOUNDARY_SAWTOOTH_CONCAVE_COS);
                        const reqCos = (prevConcave && nextConcave)
                            ? Math.cos((45 * Math.PI) / 180)
                            : BOUNDARY_MACRO_CORNER_COS;
                        if (!macroOutward || macroDot > reqCos) {
                            isConvexCorner = false;
                            sharpness = 0;
                        } else {
                            sharpness = Math.min(sharpness, 1 - macroDot);
                        }
                    }
                }

                if (isLocalZMin) {
                    const zMeanMinus = 0.5 * (backInner.meanZ + backOuter.meanZ);
                    const zMeanPlus = 0.5 * (fwdInner.meanZ + fwdOuter.meanZ);
                    const hasZigzag = backOuter.signFlips >= 2 || fwdOuter.signFlips >= 2;
                    const macroDropOk =
                        (zMeanMinus - cur.z) >= 0.12
                        && (zMeanPlus - cur.z) >= 0.12
                        && (backOuter.meanZ - backInner.meanZ) >= 0.06
                        && (fwdOuter.meanZ - fwdInner.meanZ) >= 0.06
                        && (!hasZigzag || (
                            (backOuter.minZ - cur.z) >= 0.10
                            && (fwdOuter.minZ - cur.z) >= 0.10
                        ));
                    if (!macroDropOk) {
                        isLocalZMin = false;
                    }
                }
            }

            if (isConvexCorner || isLocalZMin) {
                priorityCorners.push({
                    idx: i,
                    pt: { x: cur.x, y: cur.y, z: cur.z, faceIndex: cur.faceIndex },
                    sloped: isSlopedNormal(cur.normal),
                    score: (isLocalZMin ? 2 : 0) + sharpness,
                });
            }
        }
        const minZVert = sampledVerts[minZIdx];
        if (!isHole && loopZSpan >= 0.35 && minZVert) {
            const existingMinZ = priorityCorners.find((c) => c.idx === minZIdx);
            if (existingMinZ) {
                existingMinZ.score = Math.max(existingMinZ.score, 3.5);
            } else {
                priorityCorners.push({
                    idx: minZIdx,
                    pt: { x: minZVert.x, y: minZVert.y, z: minZVert.z, faceIndex: minZVert.faceIndex },
                    sloped: isSlopedNormal(minZVert.normal),
                    score: 3.5,
                });
            }
        }
        priorityCorners.sort((a, b) => b.score - a.score || a.pt.z - b.pt.z);
        const pinnedIndices: number[] = [];
        for (const item of priorityCorners) {
            if (tryPush(item.pt, cornerMinDistSq, item.sloped)) {
                pinnedIndices.push(item.idx);
            }
        }
        pinnedIndices.sort((a, b) => a - b);
        perLoopMeta.push({ sampledVerts, pinnedIndices, loopMinZ, loopZSpan, minZIdx, isHole, totalPerim2D, macroHalfW, skipLoop: false });
    }

    // Pass 1b: Emit symmetric flanking contacts around minZIdx on tilted heel loops
    // (gated strictly on actualLoopZSpan >= 0.45 mm so flat loops like E2-10 stay untouched).
    for (let li = 0; li < loops.length; li++) {
        const loop = loops[li];
        if (loop.length < 3) continue;
        const { sampledVerts, loopMinZ, loopZSpan: actualLoopZSpan, minZIdx, isHole, totalPerim2D, skipLoop } = perLoopMeta[li]!;
        if (skipLoop || !tiltEnabled || isHole || actualLoopZSpan < BOUNDARY_HEEL_FLANK_MIN_Z_SPAN_MM) continue;
        const minZVert = sampledVerts[minZIdx];
        if (!minZVert) continue;
        const minZAbsNz = minZVert.normal ? Math.abs(minZVert.normal.z) : undefined;
        const flankDist = localSpacingAt(minZVert.z, minZAbsNz, loopMinZ, actualLoopZSpan);
        if (totalPerim2D >= 3 * flankDist) {
            emitSymmetricHeelFlanks(
                loop,
                sampledVerts,
                minZIdx,
                flankDist,
                use3DArc,
                isSlopedNormal,
                surfaceAt,
                tryPush,
            );
        }
    }

    // Pass 2: Split each loop at its pinned vertices and subdivide every chain by
    // integrating ∫ ds / localSpacingAt(p) so lower-Z segments of tilted perimeters
    // receive proportionally denser samples.
    for (let li = 0; li < loops.length; li++) {
        const loop = loops[li];
        const n = loop.length;
        if (n < 2) continue;

        if (n < 3) {
            const a = loop[0];
            const b = loop[1];
            const s0 = surfaceAt(a[0], a[1]);
            if (s0) tryPush({ x: a[0], y: a[1], z: s0.z, faceIndex: s0.faceIndex }, (spacing * 0.5) ** 2, isSlopedNormal(s0.normal));
            const s1 = surfaceAt(b[0], b[1]);
            if (s1) tryPush({ x: b[0], y: b[1], z: s1.z, faceIndex: s1.faceIndex }, (spacing * 0.5) ** 2, isSlopedNormal(s1.normal));
            continue;
        }

        const { sampledVerts, pinnedIndices, loopMinZ, loopZSpan, minZIdx, macroHalfW, skipLoop } = perLoopMeta[li];
        if (skipLoop) continue;
        const hasPins = pinnedIndices.length > 0;
        const chainStarts = hasPins ? pinnedIndices : [minZIdx];
        const numChains = chainStarts.length;

        for (let ci = 0; ci < numChains; ci++) {
            const startIdx = chainStarts[ci];
            const endIdx = hasPins ? chainStarts[(ci + 1) % numChains] : startIdx;

            const segIndices: number[] = [];
            let cur = startIdx;
            for (let guard = 0; guard < n; guard++) {
                segIndices.push(cur);
                cur = (cur + 1) % n;
                if (cur === endIdx) break;
            }

            const m = segIndices.length;
            const vx = new Float64Array(m + 1);
            const vy = new Float64Array(m + 1);
            const vz = new Float64Array(m + 1);
            const cum2d = new Float64Array(m + 1);
            const cum3d = new Float64Array(m + 1);
            const intX = new Float64Array(m + 1);
            const intY = new Float64Array(m + 1);
            const intZ = new Float64Array(m + 1);
            const edgeLenRaw = new Float64Array(m);
            const edgeUse3D = new Uint8Array(m);

            for (let k = 0; k <= m; k++) {
                const vIdx = k < m ? segIndices[k]! : (segIndices[m - 1]! + 1) % n;
                const p = loop[vIdx]!;
                const sv = sampledVerts[vIdx];
                vx[k] = p[0];
                vy[k] = p[1];
                const zv = sv?.z ?? p[2];
                vz[k] = Number.isFinite(zv) ? zv : 0;
            }
            for (let k = 0; k < m; k++) {
                const vi = segIndices[k]!;
                const nextVi = (vi + 1) % n;
                const sa = sampledVerts[vi];
                const sb = sampledVerts[nextVi];
                const za = sa?.z ?? loop[vi]![2];
                const zb = sb?.z ?? loop[nextVi]![2];
                const dx = vx[k + 1]! - vx[k]!;
                const dy = vy[k + 1]! - vy[k]!;
                const len2d = Math.hypot(dx, dy);
                const finiteZ = Number.isFinite(za) && Number.isFinite(zb);
                const dz = finiteZ ? (zb - za) : 0;
                const dzAbs = Math.abs(dz);
                const segUse3D = use3DArc
                    || isSlopedNormal(sa?.normal)
                    || isSlopedNormal(sb?.normal)
                    || (len2d > 1e-4 && dzAbs / len2d > BOUNDARY_LOCAL_SLOPE_DZ_RATIO_MIN);
                edgeUse3D[k] = segUse3D && finiteZ ? 1 : 0;
                const len3d = finiteZ ? Math.hypot(dx, dy, dz) : len2d;
                edgeLenRaw[k] = segUse3D && finiteZ ? Math.min(len2d / 0.35, len3d) : len2d;
                cum2d[k + 1] = cum2d[k]! + len2d;
                cum3d[k + 1] = cum3d[k]! + len3d;
                intX[k + 1] = intX[k]! + 0.5 * (vx[k]! + vx[k + 1]!) * len2d;
                intY[k + 1] = intY[k]! + 0.5 * (vy[k]! + vy[k + 1]!) * len2d;
                intZ[k + 1] = intZ[k]! + 0.5 * (vz[k]! + vz[k + 1]!) * len2d;
            }
            const chainLen2d = cum2d[m]!;
            const canMacroProject = m >= 4 && macroHalfW > 0 && chainLen2d >= 2 * macroHalfW;

            const interpChainAt = (sTarget: number): {
                x: number;
                y: number;
                z: number;
                arc3d: number;
                ix: number;
                iy: number;
                iz: number;
            } => {
                if (sTarget <= 0) {
                    return { x: vx[0]!, y: vy[0]!, z: vz[0]!, arc3d: 0, ix: 0, iy: 0, iz: 0 };
                }
                if (sTarget >= chainLen2d) {
                    return {
                        x: vx[m]!,
                        y: vy[m]!,
                        z: vz[m]!,
                        arc3d: cum3d[m]!,
                        ix: intX[m]!,
                        iy: intY[m]!,
                        iz: intZ[m]!,
                    };
                }
                let lo = 0;
                let hi = m - 1;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (cum2d[mid + 1]! < sTarget) {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                const segStart = cum2d[lo]!;
                const segEnd = cum2d[lo + 1]!;
                const segSpan = segEnd - segStart;
                const frac = segSpan > 1e-12 ? Math.min(1, Math.max(0, (sTarget - segStart) / segSpan)) : 0;
                const x = vx[lo]! + (vx[lo + 1]! - vx[lo]!) * frac;
                const y = vy[lo]! + (vy[lo + 1]! - vy[lo]!) * frac;
                const z = vz[lo]! + (vz[lo + 1]! - vz[lo]!) * frac;
                const ds = sTarget - segStart;
                return {
                    x,
                    y,
                    z,
                    arc3d: cum3d[lo]! + (cum3d[lo + 1]! - cum3d[lo]!) * frac,
                    ix: intX[lo]! + 0.5 * (vx[lo]! + x) * ds,
                    iy: intY[lo]! + 0.5 * (vy[lo]! + y) * ds,
                    iz: intZ[lo]! + 0.5 * (vz[lo]! + z) * ds,
                };
            };

            const subSteps: Array<{
                vi: number;
                t0: number;
                t1: number;
                u0: number;
                u1: number;
                sp: number;
            }> = [];
            let totalU = 0;
            const maxSubLen = Math.max(0.5, spacing * 0.25);

            for (let k = 0; k < m; k++) {
                const vi = segIndices[k]!;
                const nextVi = (vi + 1) % n;
                const a = loop[vi];
                const b = loop[nextVi];
                const sa = sampledVerts[vi];
                const sb = sampledVerts[nextVi];
                const za = sa?.z ?? a[2];
                const zb = sb?.z ?? b[2];
                const lenRaw = edgeLenRaw[k]!;
                if (lenRaw <= 1e-9) continue;

                let len = lenRaw;
                if (canMacroProject) {
                    const sMid = 0.5 * (cum2d[k]! + cum2d[k + 1]!);
                    let sMinus: number;
                    let sPlus: number;
                    let wrapped = false;
                    if (hasPins) {
                        sMinus = Math.max(0, sMid - macroHalfW);
                        sPlus = Math.min(chainLen2d, sMid + macroHalfW);
                    } else {
                        wrapped = (sMid - macroHalfW < 0) || (sMid + macroHalfW > chainLen2d);
                        sMinus = ((sMid - macroHalfW) % chainLen2d + chainLen2d) % chainLen2d;
                        sPlus = ((sMid + macroHalfW) % chainLen2d + chainLen2d) % chainLen2d;
                    }
                    const pMinus = interpChainAt(sMinus);
                    const pPlus = interpChainAt(sPlus);
                    const cx = pPlus.x - pMinus.x;
                    const cy = pPlus.y - pMinus.y;
                    const cz = pPlus.z - pMinus.z;
                    const use3DWin = edgeUse3D[k] === 1;
                    const chordLen = use3DWin ? Math.hypot(cx, cy, cz) : Math.hypot(cx, cy);
                    const lRawWin = use3DWin
                        ? (wrapped ? (cum3d[m]! - pMinus.arc3d) + pPlus.arc3d : pPlus.arc3d - pMinus.arc3d)
                        : (hasPins ? (sPlus - sMinus) : 2 * macroHalfW);
                    const tauWin = lRawWin / Math.max(1e-6, chordLen);
                    const blend = Math.max(
                        0,
                        Math.min(
                            1,
                            (tauWin - BOUNDARY_TORTUOSITY_NOOP_MAX)
                                / (BOUNDARY_TORTUOSITY_FULL_MIN - BOUNDARY_TORTUOSITY_NOOP_MAX),
                        ),
                    );
                    if (blend > 0 && chordLen > 1e-6) {
                        // Use window-averaged half-chord means (Bartlett filter) for phase-unbiased
                        // macro tangent direction on periodic sawtooth boundaries.
                        const pMid = interpChainAt(sMid);
                        const lenBack = hasPins ? (sMid - sMinus) : macroHalfW;
                        const lenFwd = hasPins ? (sPlus - sMid) : macroHalfW;
                        let tanX = cx;
                        let tanY = cy;
                        let tanZ = cz;
                        if (lenBack > 1e-6 && lenFwd > 1e-6) {
                            const backWrap = !hasPins && sMid - macroHalfW < 0;
                            const fwdWrap = !hasPins && sMid + macroHalfW > chainLen2d;
                            const backIx = backWrap ? (intX[m]! - pMinus.ix) + pMid.ix : pMid.ix - pMinus.ix;
                            const backIy = backWrap ? (intY[m]! - pMinus.iy) + pMid.iy : pMid.iy - pMinus.iy;
                            const backIz = backWrap ? (intZ[m]! - pMinus.iz) + pMid.iz : pMid.iz - pMinus.iz;
                            const fwdIx = fwdWrap ? (intX[m]! - pMid.ix) + pPlus.ix : pPlus.ix - pMid.ix;
                            const fwdIy = fwdWrap ? (intY[m]! - pMid.iy) + pPlus.iy : pPlus.iy - pMid.iy;
                            const fwdIz = fwdWrap ? (intZ[m]! - pMid.iz) + pPlus.iz : pPlus.iz - pMid.iz;
                            tanX = fwdIx / lenFwd - backIx / lenBack;
                            tanY = fwdIy / lenFwd - backIy / lenBack;
                            tanZ = fwdIz / lenFwd - backIz / lenBack;
                        }
                        const tanLen = use3DWin ? Math.hypot(tanX, tanY, tanZ) : Math.hypot(tanX, tanY);
                        const useLen = tanLen > 1e-6 ? tanLen : chordLen;
                        const invTan = 1 / useLen;
                        const tx = (tanLen > 1e-6 ? tanX : cx) * invTan;
                        const ty = (tanLen > 1e-6 ? tanY : cy) * invTan;
                        const tz = (tanLen > 1e-6 ? tanZ : cz) * invTan;
                        const dx = vx[k + 1]! - vx[k]!;
                        const dy = vy[k + 1]! - vy[k]!;
                        const dz = vz[k + 1]! - vz[k]!;
                        const dsProj = Math.max(
                            0,
                            use3DWin ? (dx * tx + dy * ty + dz * tz) : (dx * tx + dy * ty),
                        );
                        len = (1 - blend) * lenRaw + blend * dsProj;
                    }
                }
                if (len <= 1e-9) continue;

                const hasNormals = sa?.normal !== undefined || sb?.normal !== undefined;
                const nza = sa?.normal ? Math.abs(sa.normal.z) : (sb?.normal ? Math.abs(sb.normal.z) : 1);
                const nzb = sb?.normal ? Math.abs(sb.normal.z) : nza;
                const subN = Math.max(1, Math.ceil(len / maxSubLen));
                const subLen = len / subN;

                for (let j = 0; j < subN; j++) {
                    const t0 = j / subN;
                    const t1 = (j + 1) / subN;
                    const tm = 0.5 * (t0 + t1);
                    const zMid = Number.isFinite(za) && Number.isFinite(zb)
                        ? za + (zb - za) * tm
                        : (Number.isFinite(za) ? za : zb);
                    const absNzMid = hasNormals ? (nza + (nzb - nza) * tm) : undefined;
                    const sp = localSpacingAt(zMid, absNzMid, loopMinZ, loopZSpan);
                    const du = subLen / sp;
                    subSteps.push({ vi, t0, t1, u0: totalU, u1: totalU + du, sp });
                    totalU += du;
                }
            }
            if (totalU <= 1e-9 || subSteps.length === 0) continue;

            const steps = Math.max(
                1,
                Math.round(totalU),
                Math.ceil(totalU / BOUNDARY_MAX_CHAIN_STEP_STRETCH),
            );
            const stepU = totalU / steps;

            const firstStep = hasPins ? 1 : 0;
            let walkIdx = 0;

            for (let s = firstStep; s < steps; s++) {
                const targetU = s * stepU;
                while (walkIdx + 1 < subSteps.length && targetU > subSteps[walkIdx]!.u1 + 1e-9) {
                    walkIdx++;
                }
                const sub = subSteps[walkIdx]!;
                const du = sub.u1 - sub.u0;
                const frac = du > 1e-9 ? Math.min(1, Math.max(0, (targetU - sub.u0) / du)) : 0;
                const t = sub.t0 + (sub.t1 - sub.t0) * frac;
                const a = loop[sub.vi]!;
                const b = loop[(sub.vi + 1) % n]!;
                const x = a[0] + (b[0] - a[0]) * t;
                const y = a[1] + (b[1] - a[1]) * t;
                const surf = surfaceAt(x, y);
                if (surf) {
                    const localMinDistSq = (Math.min(sub.sp, sub.sp * stepU) * 0.38) ** 2;
                    tryPush({ x, y, z: surf.z, faceIndex: surf.faceIndex }, localMinDistSq, isSlopedNormal(surf.normal));
                }
            }
        }
    }

    return deduped.length > 0 ? deduped : null;
}

/**
 * Unified distribution: fixed-density boundary ring + grid infill for every
 * overhang region above `gridAreaThresholdMm2`.
 *
 * One scheme for all surfaces — no anchor selection, no bake-off, no Z
 * bands. A big sole earns a carpet because it is big; a sliver earns a thin
 * line because its 2D-projected boundary is short; a tiny patch stays on the
 * single-pillar path (below threshold). Density knobs are the shared
 * `computeRegionSpacing` curve (angle + suction); every point's Z is the
 * exact surface height (triangle sampler, voxel fallback).
 *
 * Shape handles the degenerate cases:
 *  - sliver (nothing survives footprint erosion): ring only, no infill;
 *  - ring samples come from the 2D-projected loops so the boundary can never
 *    climb a limb in Z;
 *  - the per-region candidate cap subsamples evenly, never silently denser.
 */
/**
 * Does this overhang region get the ring + lattice treatment?
 *
 * Area is the density question, but SHAPE decides whether the region can be
 * carried by the single-candidate path at all: a thin footprint (a plank's
 * underside, a fin edge) erodes away, so the lattice has nothing to infill —
 * yet its boundary ring is exactly the line of supports it needs. Under the
 * area threshold those slivers used to fall through to one centre pillar: a
 * 19 mm² plank underside of 15 × 1.3 mm got a single support with both ends
 * of the anchoring edge unsupported. Anything longer than the two-point band
 * (`ISLAND_TWO_POINT_MAX_MM`, which already splits 1.5–6 mm islands into a
 * symmetric pair) is long enough to want its perimeter sampled.
 */
/**
 * Spacing multiplier for a steep flat. Such a face forms fine on its own, so
 * the density curve — which is tuned for formation, densest on flat ceilings —
 * overstates what it needs: the only thing contact on it buys is toppling
 * resistance, and that wants a sparse field of contacts spread over the face,
 * not a lattice. On a low-poly model the face IS the patch (a 12-triangle
 * plank's 81° side is 500 mm², a big model's 64° shoulder is 11000 mm²), so
 * this multiplier is the difference between a carpet and a brace field.
 * Removing the coverage outright was wrong: a huge face left bare overhangs its
 * own weight and peel.
 */
export const STEEP_FLAT_SPACING_MULTIPLIER = 2.5;

/** How much of a steep flat's height its anchoring contacts may occupy: the
 *  lowest third, or 6mm, whichever is more, so a thin region still gets a line
 *  and a tall one does not sprout supports up to where the print is nearly
 *  finished. */
export const STEEP_FLAT_ANCHOR_BAND_FRACTION = 0.35;
export const STEEP_FLAT_ANCHOR_BAND_MM = 6.0;

/**
 * Spacing multiplier for a steep flat.
 *
 * The 2.5x exists because a steep face needs no formation contact: it forms on
 * its own, so a sparse field is enough for anchoring. A SLENDER part is the
 * exception, and for the opposite reason: its problem is sway, and the sag
 * between two contacts goes as the span to the fourth power, so the spacing is
 * the whole knob. There the flat gets the formation density.
 */
export const STEEP_FLAT_LOW_Z_MIN_MULTIPLIER = 1.5;
export const STEEP_FLAT_LOW_Z_FLOOR_OFFSET_MM = 2.0;
export const STEEP_FLAT_LOW_Z_TAPER_SPAN_MM = 25.0;

/**
 * Smooth low-Z steep-flat spacing multiplier taper for lifted / zero-bearing
 * anti-topple poses: `1.50` at `z <= modelMinZ + 2.0 mm` ramping smoothly to
 * `nominalMultiplier` at `z >= modelMinZ + 27.0 mm`.
 */
export function steepFlatLowZSpacingMultiplierAt(
    zMm: number,
    modelMinZ: number,
    nominalMultiplier: number,
    taperSpanMm = STEEP_FLAT_LOW_Z_TAPER_SPAN_MM,
): number {
    if (!(nominalMultiplier > STEEP_FLAT_LOW_Z_MIN_MULTIPLIER)) {
        return nominalMultiplier;
    }
    const span = Math.max(1e-3, taperSpanMm);
    const dz = zMm - (modelMinZ + STEEP_FLAT_LOW_Z_FLOOR_OFFSET_MM);
    if (dz <= 0) return STEEP_FLAT_LOW_Z_MIN_MULTIPLIER;
    if (dz >= span) return nominalMultiplier;
    const t = dz / span;
    const smooth = t * t * (3 - 2 * t);
    return STEEP_FLAT_LOW_Z_MIN_MULTIPLIER + (nominalMultiplier - STEEP_FLAT_LOW_Z_MIN_MULTIPLIER) * smooth;
}

export function steepFlatSpacingMultiplier(
    island: { steepFlat?: boolean },
    baseSpacingMm: number,
    partThicknessMm = 0,
): number {
    if (!island.steepFlat) return 1;
    // The rung spacing up a face is a beam span: the sag between two contacts
    // goes as the span to the fourth power, so it has to stay under the part's
    // own thickness whatever the sparse field would like to do. That makes the
    // density a function of the part rather than a switch on its shape: a 7mm
    // wall lands at 7mm and a 30mm-thick one keeps the full sparse field.
    const sparse = STEEP_FLAT_SPACING_MULTIPLIER;
    if (!(partThicknessMm > 0) || !(baseSpacingMm > 0)) return sparse;
    return Math.max(1, Math.min(sparse, partThicknessMm / baseSpacingMm));
}

/**
 * Top of the band a steep flat's anchoring contacts may occupy (mm), or
 * `Infinity` for anything that is not a steep flat. The lowest third of the
 * face, or 6mm, whichever is more, so a thin region still gets a line and a
 * tall one does not sprout supports up to where the print is nearly finished.
 */
export function steepFlatAnchorBandTop(
    island: { steepFlat?: boolean; baseZ: number; maxZ?: number },
    slenderPart = false,
): number {
    if (!island.steepFlat) return Infinity;
    // A slender part sways under the peel's lateral load, and a contact only
    // stops the sway at its own height. Anchoring a wall therefore wants a
    // ladder up its face, not a band at the bottom: the band is for parts whose
    // problem is rigid-body motion.
    if (slenderPart) return Infinity;
    const top = island.maxZ ?? island.baseZ;
    return (
        island.baseZ +
        Math.max(STEEP_FLAT_ANCHOR_BAND_MM, (top - island.baseZ) * STEEP_FLAT_ANCHOR_BAND_FRACTION)
    );
}

export const BASE_OVERHANG_WINDOW_MIN_MM = 1.8;
export const BASE_OVERHANG_WINDOW_MAX_MM = 3.5;
export const BASE_OVERHANG_WINDOW_DEFAULT_MM = 3.0;
export const BASE_OVERHANG_HEIGHT_FRACTION = 0.1;

/** Base-overhang densification window (mm) scaled by oriented model height. */
export function baseOverhangWindowMm(modelHeightMm = 0): number {
    if (!(modelHeightMm > 0)) return BASE_OVERHANG_WINDOW_DEFAULT_MM;
    return Math.min(
        BASE_OVERHANG_WINDOW_MAX_MM,
        Math.max(BASE_OVERHANG_WINDOW_MIN_MM, modelHeightMm * BASE_OVERHANG_HEIGHT_FRACTION),
    );
}

/** World-space Z bottom and height (mm) of an oriented mesh bounding box. */
export function meshWorldZBounds(mesh?: THREE.Mesh): { minZ: number; heightMm: number } {
    if (!mesh) return { minZ: 0, heightMm: 0 };
    mesh.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(mesh);
    const minZ = Number.isFinite(box.min.z) ? box.min.z : 0;
    const maxZ = Number.isFinite(box.max.z) ? box.max.z : minZ;
    return { minZ, heightMm: Math.max(0, maxZ - minZ) };
}

export function shouldUseDensityGrid(
    island: DetectedIsland,
    settings: AutoSupportSettings,
    modelMinZ = 0,
    baseWindowMm = BASE_OVERHANG_WINDOW_DEFAULT_MM,
    columnBaseInfo?: ColumnBasePadInfo,
): boolean {
    if (island.source !== 'overhang') return false;
    if ((island.areaMm2 ?? 0) >= settings.gridAreaThresholdMm2) return true;

    const voxels = island.contactVoxels;
    const bounds = voxels ? footprintBounds(voxels) : null;
    if (!bounds) return false;
    const { minX, minY, maxX, maxY } = bounds;
    const major = Math.max(maxX - minX, maxY - minY);
    const angle = island.overhangAngleDeg ?? 0;
    const area = island.areaMm2 ?? 0;
    if (
        !island.interior
        && !island.steepFlat
        && columnBaseInfo !== undefined
        && angle <= 38
        && area >= 2.5
        && ((island.maxZ ?? island.contact.z) - columnBaseInfo.zBirthMm) <= columnBaseInfo.windowMm * 1.65
        && voxels !== undefined && voxels.count > 1
    ) {
        return true;
    }
    if (!island.interior
        && !island.steepFlat
        && settings.gridAreaThresholdMm2 <= 25
        && (island.contact.z - modelMinZ) <= baseWindowMm
        && ((island.maxZ ?? island.contact.z) - modelMinZ) <= baseWindowMm * 1.5
        && voxels !== undefined && voxels.count > 1
        && (area >= 2.0 || major >= 2.0)) {
        return true;
    }
    // Any overhang spanning at least the scaled threshold span (3mm at default
    // gridAreaThresholdMm2=4; scales with sqrt(gridAreaThresholdMm2) so higher
    // thresholds keep compact ribs/pads on the discrete path) gets perimeter sampling.
    const minSpanMm = Math.max(OVERHANG_GRID_MIN_SPAN_MM, 1.5 * Math.sqrt(Math.max(0, settings.gridAreaThresholdMm2)));
    return major >= minSpanMm;
}

/**
 * World-space normal of one mesh face. The region carries a SINGLE
 * `surfaceNormal`, but its cells land on a surface that curves or bends across
 * the region — measured on a cylinder underside, every contact's axis sat a
 * median 26° (worst 41°) from the surface it was touching, so the contact disc
 * dug in on one edge and floated on the other. The sampler already reports the
 * face it hit, so the per-cell normal is free.
 */
function faceNormalAt(
    mesh: THREE.Mesh,
    faceIndex: number,
): { x: number; y: number; z: number } | null {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const position = geometry.getAttribute('position');
    if (!position) return null;
    const index = geometry.getIndex();
    const i0 = index ? index.getX(faceIndex * 3) : faceIndex * 3;
    const i1 = index ? index.getX(faceIndex * 3 + 1) : faceIndex * 3 + 1;
    const i2 = index ? index.getX(faceIndex * 3 + 2) : faceIndex * 3 + 2;
    if (i0 < 0 || i1 < 0 || i2 < 0) return null;

    const a = new THREE.Vector3().fromBufferAttribute(position, i0);
    const b = new THREE.Vector3().fromBufferAttribute(position, i1);
    const c = new THREE.Vector3().fromBufferAttribute(position, i2);
    const normal = b.sub(a).cross(c.sub(a));
    if (normal.lengthSq() < 1e-12) return null;
    normal.applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld)).normalize();
    return { x: normal.x, y: normal.y, z: normal.z };
}

export const SCAN_PERIMETER_BASE_INSET_MM = 0.10;

export function computePerimeterInsetMm(bandTipDiameterMm: number): number {
    return Math.min(0.25, Math.max(0.10, 0.5 * (Number.isFinite(bandTipDiameterMm) ? bandTipDiameterMm : 0.28) + 0.03));
}

function pointInPolygon2D(px: number, py: number, poly: Array<[number, number, number]>): boolean {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const xi = poly[i][0];
        const yi = poly[i][1];
        const xj = poly[j][0];
        const yj = poly[j][1];
        const intersect = ((yi > py) !== (yj > py))
            && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

export function insetPolygonLoops2D(
    loops: Array<Array<[number, number, number]>> | undefined,
    extraInsetMm: number,
): Array<Array<[number, number, number]>> | undefined {
    if (!loops || loops.length === 0 || !(extraInsetMm > 1e-6)) return loops;
    const maxDispSq = (3.0 * extraInsetMm) * (3.0 * extraInsetMm);
    const out: Array<Array<[number, number, number]>> = [];

    for (let li = 0; li < loops.length; li++) {
        const loop = loops[li];
        const n = loop.length;
        if (n < 3) {
            out.push(loop);
            continue;
        }
        let depth = 0;
        const sx = loop[0][0];
        const sy = loop[0][1];
        for (let lj = 0; lj < loops.length; lj++) {
            if (lj === li || loops[lj].length < 3) continue;
            if (pointInPolygon2D(sx, sy, loops[lj])) depth++;
        }
        const isHole = depth % 2 === 1;

        let area2 = 0;
        for (let i = 0; i < n; i++) {
            const a = loop[i];
            const b = loop[(i + 1) % n];
            area2 += a[0] * b[1] - b[0] * a[1];
        }
        if (Math.abs(area2) < 1e-7) {
            out.push(loop);
            continue;
        }
        const ccw = area2 >= 0;
        const sign = isHole ? (ccw ? -1 : 1) : (ccw ? 1 : -1);

        const edgeNormals: Array<[number, number]> = new Array(n);
        for (let i = 0; i < n; i++) {
            const a = loop[i];
            const b = loop[(i + 1) % n];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const len = Math.hypot(dx, dy);
            edgeNormals[i] = len > 1e-9
                ? [sign * (-dy / len), sign * (dx / len)]
                : [0, 0];
        }

        const shifted: Array<[number, number, number]> = new Array(n);
        let dispInvalid = false;
        for (let i = 0; i < n; i++) {
            const p = loop[i];
            const nPrev = edgeNormals[(i + n - 1) % n];
            const nNext = edgeNormals[i];
            const bx = nPrev[0] + nNext[0];
            const by = nPrev[1] + nNext[1];
            const bLen = Math.hypot(bx, by);
            let ox = 0;
            let oy = 0;
            if (bLen > 1e-9) {
                ox = (bx / bLen) * extraInsetMm;
                oy = (by / bLen) * extraInsetMm;
            } else if (nNext[0] !== 0 || nNext[1] !== 0) {
                ox = nNext[0] * extraInsetMm;
                oy = nNext[1] * extraInsetMm;
            } else if (nPrev[0] !== 0 || nPrev[1] !== 0) {
                ox = nPrev[0] * extraInsetMm;
                oy = nPrev[1] * extraInsetMm;
            }
            if (ox * ox + oy * oy > maxDispSq) {
                dispInvalid = true;
                break;
            }
            shifted[i] = [p[0] + ox, p[1] + oy, p[2]];
        }
        if (dispInvalid) {
            out.push(loop);
            continue;
        }

        let newArea2 = 0;
        let totalOrigLen = 0;
        let reversedOrigLen = 0;
        for (let i = 0; i < n; i++) {
            const a = loop[i];
            const b = loop[(i + 1) % n];
            const sa = shifted[i];
            const sb = shifted[(i + 1) % n];
            newArea2 += sa[0] * sb[1] - sb[0] * sa[1];
            const odx = b[0] - a[0];
            const ody = b[1] - a[1];
            const olen = Math.hypot(odx, ody);
            totalOrigLen += olen;
            if (olen > 1e-9 && odx * (sb[0] - sa[0]) + ody * (sb[1] - sa[1]) <= 0) {
                reversedOrigLen += olen;
            }
        }
        const sameSign = (area2 > 0 && newArea2 > 0) || (area2 < 0 && newArea2 < 0);
        const areaValid = isHole
            ? Math.abs(newArea2) > Math.abs(area2)
            : Math.abs(newArea2) < Math.abs(area2);
        const majorityReversed = totalOrigLen > 0 && reversedOrigLen > 0.5 * totalOrigLen;
        if (!sameSign || Math.abs(newArea2) < 1e-5 || !areaValid || majorityReversed) {
            out.push(loop);
        } else {
            out.push(shifted);
        }
    }
    return out;
}

/** Sample a single centerline along the major axis of a narrow sliver/rib footprint. */
function sampleCenterline1D(
    voxels: VoxelFootprint,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    ringSpacing: number,
    inset: number,
    surfaceAt: SurfaceSampler,
): Array<{ x: number; y: number; z: number; faceIndex?: number }> {
    if (voxels.count === 0) return [];
    const extX = maxX - minX;
    const extY = maxY - minY;
    const alongX = extX >= extY;
    const majorMin = alongX ? minX : minY;
    const majorMax = alongX ? maxX : maxY;
    const majorSpan = majorMax - majorMin;
    const numBins = majorSpan >= ringSpacing ? Math.max(2, Math.round(majorSpan / ringSpacing)) : 1;

    const sumX = new Float64Array(numBins);
    const sumY = new Float64Array(numBins);
    const counts = new Int32Array(numBins);
    const binVoxels: number[][] = Array.from({ length: numBins }, () => []);

    for (let i = 0; i < voxels.count; i++) {
        const vx = footprintX(voxels, i);
        const vy = footprintY(voxels, i);
        const val = alongX ? vx : vy;
        const t = majorSpan > 1e-6 ? (val - majorMin) / majorSpan : 0;
        const bin = Math.min(numBins - 1, Math.max(0, Math.floor(t * numBins)));
        sumX[bin] += vx;
        sumY[bin] += vy;
        counts[bin]++;
        binVoxels[bin].push(i);
    }

    const endInset = Math.min(inset, majorSpan * 0.25);
    const clampMin = majorMin + endInset;
    const clampMax = majorMax - endInset;
    const points: Array<{ x: number; y: number; z: number; faceIndex?: number }> = [];

    for (let bin = 0; bin < numBins; bin++) {
        const cnt = counts[bin];
        if (cnt === 0) continue;
        let cx = sumX[bin] / cnt;
        let cy = sumY[bin] / cnt;
        if (numBins >= 2) {
            if (alongX) cx = Math.min(clampMax, Math.max(clampMin, cx));
            else cy = Math.min(clampMax, Math.max(clampMin, cy));
        }

        let sampled = surfaceAt(cx, cy);
        if (!sampled) {
            let bestIdx = -1;
            let bestD2 = Infinity;
            for (const vi of binVoxels[bin]) {
                const dx = footprintX(voxels, vi) - cx;
                const dy = footprintY(voxels, vi) - cy;
                const d2 = dx * dx + dy * dy;
                if (d2 < bestD2) {
                    bestD2 = d2;
                    bestIdx = vi;
                }
            }
            if (bestIdx >= 0) {
                cx = footprintX(voxels, bestIdx);
                cy = footprintY(voxels, bestIdx);
                sampled = surfaceAt(cx, cy);
            }
        }
        if (sampled) {
            points.push({ x: cx, y: cy, z: sampled.z, faceIndex: sampled.faceIndex });
        }
    }
    return points;
}

export function generateGridCandidates(
    overhangIslands: DetectedIsland[],
    settings: AutoSupportSettings,
    mesh?: THREE.Mesh,
    modelId?: string,
    /** The part is tall and thin enough that sway matters, so anchoring
     *  contacts ladder up a steep flat instead of banding low. */
    slenderPart = false,
    /** The part's average thickness (mm), which caps the spacing between those
     *  contacts: the sag between two of them goes as the span to the fourth
     *  power. */
    partThicknessMm = 0,
    /** Lowest world Z (mm) of the oriented model bounding box, so lifted
     *  models keep their base-overhang density window relative to the model. */
    modelMinZ?: number,
    /** Height (mm) of the base-overhang densification window above modelMinZ. */
    baseWindowMm?: number,
    /** Discrete anchors (isDetached / intersection) already placed on these regions. */
    pinnedIslands?: readonly DetectedIsland[],
    /** Optional world-grid alignment parameters when grid placement mode is active. */
    worldGrid?: { enabled?: boolean; spacingMm?: number },
    /** Shallow micro-texture attractors eligible to snap non-primary grid/fill seeds onto apices. */
    microAttractors?: readonly DetectedIsland[],
    /** Optional shared claimed micro-attractor id set to avoid double-claiming across generators. */
    claimedMicroIds?: Set<string>,
    /** Optional pose stability context enabling low-Z steep-flat anti-topple row taper on zero-bearing poses. */
    poseOptions?: {
        toppleCoverageNeeded?: boolean;
        bearingAreaMm2?: number;
        modelHeightMm?: number;
    },
    /** Optional elevated ungrounded column-base pad lookup (keyed by island id). */
    columnBaseByIslandId?: ReadonlyMap<string, ColumnBasePadInfo>,
): CandidatePoint[] {
    const baseSpacing = Math.sqrt(Math.max(settings.areaPerSupportMm2, 0.5));
    if (baseSpacing <= 0) return [];

    const bandTipDia = activeSizingBand(settings).tipContactDiameterMm;
    const placementPolicy = resolveIslandPlacementPolicy({ ...settings, tipContactDiameterMm: bandTipDia });
    const targetInsetMm = computePerimeterInsetMm(bandTipDia);
    const extraLoopInsetMm = Math.max(0, targetInsetMm - SCAN_PERIMETER_BASE_INSET_MM);
    const effective = resolveEffectiveAutoNormalSynthesis(settings);
    const synthesisOpts = buildPlacementNormalSynthesisOptions(effective.mode, bandTipDia);

    const meshZ = (modelMinZ === undefined || baseWindowMm === undefined || poseOptions?.modelHeightMm === undefined)
        ? meshWorldZBounds(mesh)
        : null;
    const resolvedMinZ = modelMinZ ?? meshZ!.minZ;
    const resolvedWindowMm = baseWindowMm ?? baseOverhangWindowMm(meshZ!.heightMm);
    const resolvedModelHeightMm = poseOptions?.modelHeightMm ?? meshZ?.heightMm ?? 0;

    let modelDChar = 0;
    if (mesh) {
        modelDChar = meshWorldScaleInvariants(mesh).dChar;
    } else if (overhangIslands.length > 0) {
        let gMinX = Infinity, gMaxX = -Infinity;
        let gMinY = Infinity, gMaxY = -Infinity;
        let gMinZ = Infinity, gMaxZ = -Infinity;
        for (const isl of overhangIslands) {
            const b = isl.contactVoxels ? footprintBounds(isl.contactVoxels) : null;
            if (b) {
                if (b.minX < gMinX) gMinX = b.minX;
                if (b.maxX > gMaxX) gMaxX = b.maxX;
                if (b.minY < gMinY) gMinY = b.minY;
                if (b.maxY > gMaxY) gMaxY = b.maxY;
            } else {
                if (isl.contact.x < gMinX) gMinX = isl.contact.x;
                if (isl.contact.x > gMaxX) gMaxX = isl.contact.x;
                if (isl.contact.y < gMinY) gMinY = isl.contact.y;
                if (isl.contact.y > gMaxY) gMaxY = isl.contact.y;
            }
            const zLo = isl.baseZ;
            const zHi = isl.maxZ ?? isl.baseZ;
            if (zLo < gMinZ) gMinZ = zLo;
            if (zHi > gMaxZ) gMaxZ = zHi;
        }
        if (Number.isFinite(gMinX) && Number.isFinite(gMaxX)) {
            modelDChar = computeDchar(gMaxX - gMinX, gMaxY - gMinY, Math.max(0, gMaxZ - gMinZ));
        }
    }
    const gridRegionBudget = smoothGridRegionBudget(modelDChar);

    const sortedMicroAttractors = microAttractors && microAttractors.length > 0
        ? [...microAttractors].sort(
            (a, b) =>
                (a.contact.z - b.contact.z)
                || (a.contact.x - b.contact.x)
                || (a.contact.y - b.contact.y)
                || a.id.localeCompare(b.id),
        )
        : [];
    const claimedMicro = claimedMicroIds ?? new Set<string>();
    const snappedMicroPositions: Array<{ x: number; y: number; z: number }> = [];
    const useWorldLattice = Boolean(worldGrid?.enabled && (worldGrid.spacingMm ?? 0) > 0);
    const sGrid = useWorldLattice ? Math.min(10, Math.max(1, worldGrid!.spacingMm!)) : 0;
    const isPrimaryWorldNode = (x: number, y: number): boolean => {
        if (!useWorldLattice || !(sGrid > 0)) return false;
        const gx = Math.round(x / sGrid) * sGrid;
        const gy = Math.round(y / sGrid) * sGrid;
        return Math.hypot(x - gx, y - gy) <= 1e-3;
    };

    const candidates: CandidatePoint[] = [];
    let collarSeq = 0;
    const lowZSteepTaperPoseEligible = Boolean(poseOptions?.toppleCoverageNeeded)
        && (poseOptions?.bearingAreaMm2 ?? 0) <= 1e-3;

    for (const island of overhangIslands) {
        const columnInfo = columnBaseByIslandId?.get(island.id);
        if (!shouldUseDensityGrid(island, settings, resolvedMinZ, resolvedWindowMm, columnInfo)) continue;
        const baseSpacing = computeRegionSpacing(island, settings);
        const nominalSteepMult = steepFlatSpacingMultiplier(island, baseSpacing, partThicknessMm);
        // An internal ceiling is bridged to the cavity floor, not carried to
        // the plate; the short strut needs far fewer contacts, capped at 5.4 mm
        // so shallow hollow ceilings do not sag under coarse Light settings.
        let spacing = baseSpacing
            * nominalSteepMult
            * (island.interior ? INTERIOR_CAVITY_SPACING_SCALE : 1);
        if (island.interior && !island.steepFlat && (island.overhangAngleDeg ?? 0) <= 20) {
            spacing = Math.min(spacing, 5.4);
        }
        const nearPlateFlat = !island.interior
            && !island.steepFlat
            && (island.contact.z - resolvedMinZ) <= resolvedWindowMm
            && ((island.maxZ ?? island.contact.z) - resolvedMinZ) <= resolvedWindowMm * 1.5;
        const isCompactNearPlate = nearPlateFlat && (island.areaMm2 ?? 0) <= 64;
        const isColumnBasePad = !island.interior
            && !island.steepFlat
            && columnInfo !== undefined
            && (island.overhangAngleDeg ?? 0) <= 38
            && (island.areaMm2 ?? 0) >= 2.5
            && ((island.maxZ ?? island.contact.z) - columnInfo.zBirthMm) <= columnInfo.windowMm * 1.65;
        const isCompactColumnBase = isColumnBasePad && (island.areaMm2 ?? 0) <= 64;
        if (isCompactNearPlate || isCompactColumnBase) {
            spacing = Math.max(1.8, Math.min(spacing * 0.9, 2.4));
        }

        const voxels = island.contactVoxels;
        if (!voxels || voxels.count === 0) continue;

        // Footprint bbox (lattice span); the containment/Z hash is built
        // lazily inside the voxel fallback sampler.
        const bounds = footprintBounds(voxels)!;
        const { minX, minY, maxX, maxY } = bounds;
        const cellSize = Math.max(spacing, 1.0);

        const surfaceNormal = island.surfaceNormal ?? { x: 0, y: 0, z: -1 };


        // Triangle-accurate surface resolution when the mesh + region
        // triangles are available; voxel nearest-neighbor is the fallback.
        // The fallback's point objects are built only when it is actually
        // used: materialising a 112k-voxel footprint per region cost more
        // than the placement that reads it.
        const surfaceAt = createTriangleSurfaceAt(island, mesh)
            ?? createVoxelSurfaceAt(footprintToPoints(voxels), cellSize, island.baseZ);
        const minZ = island.baseZ;
        // A steep flat is self-supporting, so its contacts are there to ANCHOR
        // the part, not to hold up material that is still forming. Anchoring
        // wants the low band: a tip's job is to stop the part moving, and low
        // contacts are short, stiff and cheap, while the reach that resists a
        // topple moment is the stabilization braces' job. Left alone the grid
        // climbs the face, because a near-vertical patch has a thin XY
        // footprint whose cells map up its height.
        const anchorBandTop = steepFlatAnchorBandTop(island, slenderPart);
        let emittedForRegion = 0;
        const checkPerPointStandoff = Boolean(
            mesh
            && !placementPolicy.supportAllIslands
            && placementPolicy.suppressTrivialOverhangLedges
            && !isColumnBasePad
            && !island.steepFlat
            && !island.interior
            && !island.isDetached
            && !island.startIsland
            && (
                (island.coreBackedFraction ?? 0) >= 0.25
                || (island.maxCantileverStandoffMm !== undefined && (island.areaMm2 ?? 0) <= 25)
            ),
        );

        // Sliver test: nothing survives footprint erosion → ring only. A rib
        // thinner than one lattice cell is treated the same way — infilling it
        // would stack a second line of supports a millimeter from the edge.
        const eroded = erodeFootprint(voxels);
        const isSliver = eroded.count === 0;

        // Smooth C1 candidate-budget floor over true projected area (no stride cliff).
        // When a steepFlat region extends above anchorBandTop, clip aEff by the active
        // Z-band fraction so sCap is sized for the active anchor band rather than the bare upper face.
        const width = maxX - minX;
        const height = maxY - minY;
        const minDim = Math.min(width, height);
        const inset = minDim < 1.0 ? Math.min(targetInsetMm, 0.25 * minDim) : PERIMETER_CONTACT_INSET_MM;
        const spanX = Math.max(0.5, width - 2 * inset);
        const spanY = Math.max(0.5, height - 2 * inset);
        const pFp = voxels.pxMm ?? 0.25;
        const regionMaxZForBand = Number.isFinite(island.maxZ) ? (island.maxZ as number) : minZ;
        const activeZBandFraction =
            island.steepFlat
            && Number.isFinite(anchorBandTop)
            && regionMaxZForBand > anchorBandTop
            && anchorBandTop > minZ
                ? Math.min(1.0, Math.max(0.15, (anchorBandTop - minZ) / (regionMaxZForBand - minZ)))
                : 1.0;
        const aEff = Math.min(spanX * spanY, Math.max(island.areaMm2 ?? 0, voxels.count * pFp * pFp, 0.5))
            * activeZBandFraction;
        const sCap = Math.sqrt(aEff / ((Math.sqrt(3) * 0.5) * gridRegionBudget));
        const capRatio = spacing > 1e-9 ? sCap / spacing : 1;
        spacing = spacing * smoothGridBezierSpacingFactor(capRatio);
        const regionZSpan = Math.max(0, regionMaxZForBand - minZ);
        const steepTaperSpanMm = Math.min(
            STEEP_FLAT_LOW_Z_TAPER_MAX_MM,
            Math.max(STEEP_FLAT_LOW_Z_TAPER_MIN_MM, STEEP_FLAT_LOW_Z_TAPER_FRACTION * regionZSpan),
        );
        const steepTaperBaseZ = minZ;
        const lowZSteepTaperActive = Boolean(
            poseOptions !== undefined
            && island.steepFlat
            && !island.interior
            && nominalSteepMult > STEEP_FLAT_LOW_Z_MIN_MULTIPLIER
            && (lowZSteepTaperPoseEligible || regionZSpan >= 25.0),
        );
        const localSteepScaleAtZ = (zMm: number): number =>
            lowZSteepTaperActive
                ? steepFlatLowZSpacingMultiplierAt(zMm, steepTaperBaseZ, nominalSteepMult, steepTaperSpanMm) / nominalSteepMult
                : 1.0;
        const nx = Math.max(1, Math.round(spanX / spacing));
        const ny = Math.max(1, Math.round(spanY / spacing));
        const spacingX = spanX / nx;
        const spacingY = spanY / ny;

        const pinnedAnchors: Array<{ x: number; y: number; z: number }> = [];
        if (pinnedIslands && pinnedIslands.length > 0) {
            const regionMaxZ = island.maxZ ?? minZ;
            const addPinAnchor = (x: number, y: number, z: number): void => {
                if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
                if (modelId && mesh && isSupportBlockedContact(modelId, mesh, x, y, z)) return;
                pinnedAnchors.push({ x, y, z });
            };
            for (const p of pinnedIslands) {
                if (p.coveredByOverhangId != null && p.coveredByOverhangId !== island.id) continue;
                const matchedById = p.coveredByOverhangId === island.id;
                const inBox = p.contact.x >= minX - 0.5
                    && p.contact.x <= maxX + 0.5
                    && p.contact.y >= minY - 0.5
                    && p.contact.y <= maxY + 0.5
                    && p.contact.z >= minZ - 0.5
                    && p.contact.z <= regionMaxZ + 0.5;
                if (!matchedById && !inBox) continue;
                addPinAnchor(p.contact.x, p.contact.y, p.contact.z);
                if (p.subApexes) {
                    for (const ap of p.subApexes) {
                        addPinAnchor(ap.x, ap.y, ap.z);
                    }
                }
            }
        }

        const ringFloor = PERIMETER_SPACING_FLOOR_MM;
        const ringSpacing = Math.max(ringFloor, spacing * PERIMETER_RING_FACTOR);
        const anchorBackoff = Math.max(settings.tipInfluenceRadiusMm, 0.6 * ringSpacing);
        const anchorBackoffSq = anchorBackoff * anchorBackoff;
        const relaxedBackoff = Math.max(0.55, 0.42 * ringSpacing);
        const relaxedBackoffSq = relaxedBackoff * relaxedBackoff;
        const isNearPinnedAnchor = (x: number, y: number, z: number): boolean => {
            for (const a of pinnedAnchors) {
                const dx = x - a.x;
                const dy = y - a.y;
                const distSq = dx * dx + dy * dy;
                const dz = z - a.z;
                if (Math.abs(dz) > 1.0) continue;
                if (dz >= 0.18 && distSq >= 0.95 * 0.95) {
                    if (distSq <= relaxedBackoffSq) return true;
                } else if (distSq <= anchorBackoffSq) {
                    return true;
                }
            }
            return false;
        };

        // Birth-zone rapid early-layer XY expansion detector (regions >= 16 mm², or >= 6 mm² for column-base pads).
        let birthZoneActive = false;
        const birthAreaGate = isColumnBasePad ? 6.0 : 16.0;
        if ((island.areaMm2 ?? 0) >= birthAreaGate && !island.steepFlat && voxels.count > 0) {
            let bMinX = Infinity;
            let bMaxX = -Infinity;
            let bMinY = Infinity;
            let bMaxY = -Infinity;
            let birthCount = 0;
            for (let i = 0; i < voxels.count; i++) {
                const vz = footprintZ(voxels, i) ?? island.baseZ;
                const dz = vz - island.baseZ;
                if (dz <= 0.08 || dz > 0.60) continue;
                const vx = footprintX(voxels, i);
                const vy = footprintY(voxels, i);
                birthCount++;
                if (vx < bMinX) bMinX = vx;
                if (vx > bMaxX) bMaxX = vx;
                if (vy < bMinY) bMinY = vy;
                if (vy > bMaxY) bMaxY = vy;
            }
            const cellAreaMm2 = (island.areaMm2 ?? 0) / Math.max(1, voxels.count);
            const birthAreaMm2 = birthCount * cellAreaMm2;
            const birthSpanXY = birthCount > 0 ? Math.hypot(bMaxX - bMinX, bMaxY - bMinY) : 0;
            birthZoneActive = birthSpanXY >= 2.4 || birthAreaMm2 >= 4.0;
        }
        const regionEmittedXY: Array<{ x: number; y: number }> = [];

        const emitPoint = (
            x: number,
            y: number,
            z: number,
            kind: 'grid' | 'fill' | 'fill-bumper',
            faceIndex?: number | null,
            priority = 0,
        ) => {
            let emitX = x;
            let emitY = y;
            let emitZ = z;
            let emitFaceIndex = faceIndex;
            let snappedMicroIslandId: string | undefined;

            const lockedPrimary = useWorldLattice && (priority === 2 || isPrimaryWorldNode(x, y));
            if (!lockedPrimary && kind !== 'fill-bumper' && sortedMicroAttractors.length > 0 && z <= anchorBandTop) {
                const snapReach = Math.min(0.45 * spacing, 0.85);
                const snapReachSq = snapReach * snapReach;
                const minInterSnap = Math.max(0.75 * spacing, 2.5 * bandTipDia);
                const minInterSnapSq = minInterSnap * minInterSnap;
                for (const m of sortedMicroAttractors) {
                    if (claimedMicro.has(m.id)) continue;
                    if (m.coveredByOverhangId !== undefined && m.coveredByOverhangId !== island.id) continue;
                    const dx = m.contact.x - x;
                    const dy = m.contact.y - y;
                    if (dx * dx + dy * dy > snapReachSq) continue;
                    if (m.contact.z > z + 0.03) continue;
                    if (isNearPinnedAnchor(m.contact.x, m.contact.y, m.contact.z)) continue;
                    let tooCloseToPrevSnap = false;
                    for (const sp of snappedMicroPositions) {
                        const sdx = m.contact.x - sp.x;
                        const sdy = m.contact.y - sp.y;
                        if (Math.abs(m.contact.z - sp.z) <= 1.5 && sdx * sdx + sdy * sdy < minInterSnapSq) {
                            tooCloseToPrevSnap = true;
                            break;
                        }
                    }
                    if (tooCloseToPrevSnap) continue;
                    if (mesh && !hasSolidSurfaceBridge(mesh, { x, y, z }, m.contact)) continue;
                    const reSample = surfaceAt(m.contact.x, m.contact.y);
                    if (!reSample && m.coveredByOverhangId !== island.id) continue;
                    const candidateFace = reSample && reSample.faceIndex != null && Math.abs(reSample.z - m.contact.z) <= 0.05
                        ? reSample.faceIndex
                        : null;
                    const candidateZ = candidateFace != null ? reSample!.z : m.contact.z;
                    if (candidateZ > anchorBandTop) continue;
                    if (modelId && mesh && isSupportBlockedContact(modelId, mesh, m.contact.x, m.contact.y, candidateZ, candidateFace)) continue;

                    emitX = m.contact.x;
                    emitY = m.contact.y;
                    emitZ = candidateZ;
                    emitFaceIndex = candidateFace;
                    snappedMicroIslandId = m.id;
                    claimedMicro.add(m.id);
                    snappedMicroPositions.push({ x: emitX, y: emitY, z: emitZ });
                    break;
                }
            }

            if (emitZ > anchorBandTop) return;
            // Support blockers: refuse contacts painted as nogo. Lattice and
            // ring points carry the sampler's face for free; voxel-fallback
            // points resolve it with one raycast. Empty mask → no raycasts.
            if (modelId && mesh && isSupportBlockedContact(modelId, mesh, emitX, emitY, emitZ, emitFaceIndex)) return;
            // The contact leans into the face it actually lands on; the
            // region-wide normal is only the fallback (voxel sampler, blockers).
            const faceNormal = mesh && emitFaceIndex != null ? faceNormalAt(mesh, emitFaceIndex) : null;
            const rawSurfaceNormal = faceNormal ?? surfaceNormal;
            if (checkPerPointStandoff && !snappedMicroIslandId && mesh) {
                const rLen = Math.hypot(rawSurfaceNormal.x, rawSurfaceNormal.y, rawSurfaceNormal.z);
                const localAngleDeg = rLen > 1e-6
                    ? (Math.acos(Math.min(1, Math.abs(rawSurfaceNormal.z) / rLen)) * 180) / Math.PI
                    : (island.overhangAngleDeg ?? 0);
                const wLedge = placementPolicy.maxSelfSupportingLedgeMm(localAngleDeg);
                if (wLedge > 0 && measureCandidateCantileverStandoffMm({ x: emitX, y: emitY, z: emitZ }, rawSurfaceNormal, mesh) <= wLedge) {
                    return;
                }
            }
            let tipNormal = rawSurfaceNormal;
            let synthesisRegime: PlacementNormalRegime | undefined;
            if (mesh && emitFaceIndex != null && faceNormal && synthesisOpts) {
                const synth = synthesizePlacementNormal(mesh, { x: emitX, y: emitY, z: emitZ }, faceNormal, synthesisOpts, _gridSynthResult);
                tipNormal = { x: synth.normal.x, y: synth.normal.y, z: synth.normal.z };
                synthesisRegime = synth.regime;
            }
            emittedForRegion++;
            candidates.push({
                id: `${kind}-${island.id}-${emitX.toFixed(2)}-${emitY.toFixed(2)}`,
                islandId: island.id,
                tipPos: { x: emitX, y: emitY, z: emitZ },
                tipNormal,
                surfaceNormal: { x: rawSurfaceNormal.x, y: rawSurfaceNormal.y, z: rawSurfaceNormal.z },
                ...(synthesisRegime ? { synthesisRegime } : {}),
                ...(mesh && emitFaceIndex != null ? { preResolved: true } : {}),
                ...(snappedMicroIslandId ? { snappedMicroIslandId } : {}),
                modelId: '',
                source: 'overhang',
                islandAreaMm2: settings.areaPerSupportMm2,
                zHeight: emitZ,
                priority,
                gridPoint: true,
                interior: island.interior,
                nearBase: (isCompactNearPlate && (emitZ - resolvedMinZ) <= resolvedWindowMm) || undefined,
                columnBaseProtected: (isCompactColumnBase && columnInfo !== undefined && (emitZ - columnInfo.zBirthMm) <= columnInfo.windowMm * 1.5) || undefined,
            });
            regionEmittedXY.push({ x: emitX, y: emitY });
        };

        const majorDim = Math.max(width, height);
        let obbMinorMm = minDim;
        if (isColumnBasePad && voxels.count >= 2) {
            let sumX = 0;
            let sumY = 0;
            for (let i = 0; i < voxels.count; i++) {
                sumX += footprintX(voxels, i);
                sumY += footprintY(voxels, i);
            }
            const cx = sumX / voxels.count;
            const cy = sumY / voxels.count;
            let sxx = 0;
            let syy = 0;
            let sxy = 0;
            for (let i = 0; i < voxels.count; i++) {
                const dx = footprintX(voxels, i) - cx;
                const dy = footprintY(voxels, i) - cy;
                sxx += dx * dx;
                syy += dy * dy;
                sxy += dx * dy;
            }
            if (sxx + syy >= 1e-12) {
                const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
                const ux = -Math.sin(theta);
                const uy = Math.cos(theta);
                let lo = Infinity;
                let hi = -Infinity;
                for (let i = 0; i < voxels.count; i++) {
                    const proj = footprintX(voxels, i) * ux + footprintY(voxels, i) * uy;
                    if (proj < lo) lo = proj;
                    if (proj > hi) hi = proj;
                }
                obbMinorMm = Math.max(0, hi - lo);
            }
        }
        const suppressNarrowRib = isColumnBasePad && Math.max(minDim, obbMinorMm) >= 1.6 && obbMinorMm >= 1.55;
        const narrowRibMode = !useWorldLattice
            && !suppressNarrowRib
            && minDim >= 0.6
            && minDim < Math.max(2.0, ringSpacing * 1.1)
            && majorDim >= Math.max(3.0, minDim * 2.2);
        let centerlineUsed = false;
        if (narrowRibMode) {
            const centerPts = sampleCenterline1D(
                voxels,
                minX,
                maxX,
                minY,
                maxY,
                ringSpacing,
                inset,
                surfaceAt,
            );
            if (centerPts.length > 0) {
                centerlineUsed = true;
                for (const pt of centerPts) {
                    if (isNearPinnedAnchor(pt.x, pt.y, pt.z)) continue;
                    emitPoint(pt.x, pt.y, pt.z, 'fill', pt.faceIndex ?? null);
                }
            }
        }

        const hasPolygonLoops = Boolean(island.perimeterLoops && island.perimeterLoops.some((l) => l.length >= 2));
        let emittedRingPoints: Array<{ x: number; y: number; z: number }> = [];
        if (!centerlineUsed && useWorldLattice) {
            const rawSurf = island.surfaceNormal ?? { x: 0, y: 0, z: -1 };
            const nSurfLen = Math.hypot(rawSurf.x, rawSurf.y, rawSurf.z);
            const nSurf = nSurfLen > 1e-6
                ? { x: rawSurf.x / nSurfLen, y: rawSurf.y / nSurfLen, z: rawSurf.z / nSurfLen }
                : { x: 0, y: 0, z: -1 };
            const cosTheta = Math.min(1.0, Math.max(0.25, Math.abs(nSurf.z)));
            const tiltSin = Math.hypot(nSurf.x, nSurf.y);
            const gx = tiltSin > 1e-4 ? nSurf.x / tiltSin : 0;
            const gy = tiltSin > 1e-4 ? nSurf.y / tiltSin : 0;
            const surfGradFactor = cosTheta < 0.9999 ? (1 / (cosTheta * cosTheta) - 1) : 0;
            const stretchX = Math.sqrt(1 + surfGradFactor * gx * gx);
            const stretchY = Math.sqrt(1 + surfGradFactor * gy * gy);

            const sProjX = spacing / stretchX;
            const sProjY = spacing / stretchY;
            const useSubHarmonicX = !island.steepFlat && (cosTheta >= 0.9999 ? sProjX <= sGrid : sProjX < sGrid * 0.85);
            const useSubHarmonicY = !island.steepFlat && (cosTheta >= 0.9999 ? sProjY <= sGrid : sProjY < sGrid * 0.85);
            let subDivX = useSubHarmonicX ? Math.max(1, Math.ceil(sGrid / sProjX)) : 1;
            let subDivY = useSubHarmonicY ? Math.max(1, Math.ceil(sGrid / sProjY)) : 1;
            let kStrideX = useSubHarmonicX ? 1 : Math.max(1, Math.round(sProjX / sGrid));
            let kStrideY = useSubHarmonicY ? 1 : Math.max(1, Math.round(sProjY / sGrid));

            const curStepX = (): number => (sGrid * kStrideX) / subDivX;
            const curStepY = (): number => (sGrid * kStrideY) / subDivY;

            while (
                (subDivX > 1 || subDivY > 1)
                && aEff / (curStepX() * curStepY()) > gridRegionBudget
            ) {
                if (subDivX === subDivY) {
                    subDivX -= 1;
                    subDivY -= 1;
                } else if (subDivX > 1 && (subDivY <= 1 || curStepX() * stretchX <= curStepY() * stretchY)) {
                    subDivX -= 1;
                } else {
                    subDivY -= 1;
                }
            }

            let checkerboard = false;
            if (
                subDivX === 1
                && subDivY === 1
                && aEff / (curStepX() * curStepY()) > gridRegionBudget
            ) {
                if (
                    (kStrideX === 1 || kStrideY === 1)
                    && aEff / (2 * curStepX() * curStepY()) <= gridRegionBudget
                ) {
                    checkerboard = true;
                } else {
                    while (aEff / (curStepX() * curStepY()) > gridRegionBudget) {
                        const pitch3DX = curStepX() * stretchX;
                        const pitch3DY = curStepY() * stretchY;
                        if (Math.abs(pitch3DX - pitch3DY) <= 1e-6) {
                            kStrideX += 1;
                            kStrideY += 1;
                        } else if (pitch3DX <= pitch3DY) {
                            kStrideX += 1;
                        } else {
                            kStrideY += 1;
                        }
                    }
                }
            }

            const sSubX = curStepX();
            const sSubY = curStepY();
            const emittedLattice: Array<{ x: number; y: number; z: number }> = [];

            if (!isSliver) {
                if (lowZSteepTaperActive && (sSubX > sGrid || sSubY > sGrid)) {
                    const nominalStrideX = Math.max(1, Math.round(sSubX / sGrid));
                    const nominalStrideY = Math.max(1, Math.round(sSubY / sGrid));
                    const kxMin = Math.ceil((minX + inset - 1e-6) / sGrid);
                    const kxMax = Math.floor((maxX - inset + 1e-6) / sGrid);
                    const kyMin = Math.ceil((minY + inset - 1e-6) / sGrid);
                    const kyMax = Math.floor((maxY - inset + 1e-6) / sGrid);
                    for (let kx = kxMin; kx <= kxMax; kx++) {
                        const x = kx * sGrid;
                        for (let ky = kyMin; ky <= kyMax; ky++) {
                            const y = ky * sGrid;
                            const s = surfaceAt(x, y);
                            if (!s || s.z > anchorBandTop) continue;
                            const localSpacingZ = spacing * localSteepScaleAtZ(s.z);
                            const localProjX = localSpacingZ / stretchX;
                            const localProjY = localSpacingZ / stretchY;
                            const strideX = Math.max(
                                1,
                                Math.min(nominalStrideX, Math.round(localProjX / sGrid)),
                            );
                            const strideY = Math.max(
                                1,
                                Math.min(nominalStrideY, Math.round(localProjY / sGrid)),
                            );
                            let keepNode = false;
                            if (localProjX <= 1.25 * sGrid && localProjY <= 1.25 * sGrid) {
                                keepNode = true;
                            } else if (
                                Math.max(localProjX, localProjY) <= 1.78 * sGrid
                                && Math.min(localProjX, localProjY) > 1.25 * sGrid
                            ) {
                                keepNode = ((kx + ky) & 1) === 0;
                            } else {
                                const mx = ((kx % strideX) + strideX) % strideX;
                                const my = ((ky % strideY) + strideY) % strideY;
                                const qx = Math.trunc(kx / strideX);
                                const qy = Math.trunc(ky / strideY);
                                keepNode = mx === 0 && my === 0 && (!checkerboard || ((qx + qy) & 1) === 0);
                            }
                            if (keepNode && !isNearPinnedAnchor(x, y, s.z)) {
                                emittedLattice.push({ x, y, z: s.z });
                                emitPoint(x, y, s.z, 'grid', s.faceIndex, isPrimaryWorldNode(x, y) ? 2 : 1);
                            }
                        }
                    }
                } else {
                    const kxMin = Math.ceil((minX + inset - 1e-6) / sSubX);
                    const kxMax = Math.floor((maxX - inset + 1e-6) / sSubX);
                    const kyMin = Math.ceil((minY + inset - 1e-6) / sSubY);
                    const kyMax = Math.floor((maxY - inset + 1e-6) / sSubY);
                    for (let kx = kxMin; kx <= kxMax; kx++) {
                        const x = kx * sSubX;
                        for (let ky = kyMin; ky <= kyMax; ky++) {
                            if (checkerboard && ((kx + ky) & 1) !== 0) continue;
                            const y = ky * sSubY;
                            const s = surfaceAt(x, y);
                            if (s && !isNearPinnedAnchor(x, y, s.z)) {
                                emittedLattice.push({ x, y, z: s.z });
                                emitPoint(x, y, s.z, 'grid', s.faceIndex, isPrimaryWorldNode(x, y) ? 2 : 1);
                            }
                        }
                    }
                }
                if (emittedLattice.length === 0) {
                    const cx = minX + 0.5 * width;
                    const cy = minY + 0.5 * height;
                    const nx0 = Math.round(cx / sGrid) * sGrid;
                    const ny0 = Math.round(cy / sGrid) * sGrid;
                    const s0 = surfaceAt(nx0, ny0);
                    if (s0 && !isNearPinnedAnchor(nx0, ny0, s0.z)) {
                        emittedLattice.push({ x: nx0, y: ny0, z: s0.z });
                        emitPoint(nx0, ny0, s0.z, 'grid', s0.faceIndex, 2);
                    } else if (Math.min(width, height) < 2.5 * sGrid) {
                        const sc = surfaceAt(cx, cy);
                        if (sc && !isNearPinnedAnchor(cx, cy, sc.z)) {
                            emittedLattice.push({ x: cx, y: cy, z: sc.z });
                            emitPoint(cx, cy, sc.z, 'grid', sc.faceIndex, 1);
                        }
                    }
                }
            }

            const dSurfSqWorld = (dx: number, dy: number): number => {
                const gProj = dx * gx + dy * gy;
                return dx * dx + dy * dy + surfGradFactor * gProj * gProj;
            };
            const sSub3DMin = Math.min(sSubX * stretchX, sSubY * stretchY);
            const minGridStretch = Math.min(stretchX, stretchY);
            const latticeExclusionSqAtZ = (zMm: number): number => {
                const scaleZ = localSteepScaleAtZ(zMm);
                const localStep = lowZSteepTaperActive
                    ? Math.min(ringSpacing * scaleZ, Math.max(sGrid * minGridStretch, spacing * scaleZ))
                    : Math.min(ringSpacing, sSub3DMin);
                return (0.45 * localStep) ** 2;
            };
            const isNearEmittedLattice = (x: number, y: number, zMm: number): boolean => {
                const exclSq = latticeExclusionSqAtZ(zMm);
                for (const lp of emittedLattice) {
                    const dx = x - lp.x;
                    const dy = y - lp.y;
                    if (dSurfSqWorld(dx, dy) <= exclSq) return true;
                }
                return false;
            };

            const effectiveBoundarySpacing = lowZSteepTaperActive
                ? Math.max(ringFloor, ringSpacing * (STEEP_FLAT_LOW_Z_MIN_MULTIPLIER / nominalSteepMult))
                : ringSpacing;
            if (hasPolygonLoops) {
                const boundary = sampleBoundary2D(
                    insetPolygonLoops2D(island.perimeterLoops, extraLoopInsetMm),
                    effectiveBoundarySpacing,
                    surfaceAt,
                    {
                        tiltEnabled: !island.interior && tiltSin >= 0.087,
                        birthZoneBaseZ: birthZoneActive ? island.baseZ : undefined,
                        use3DArcLength: !isSliver && cosTheta < 0.90,
                        columnBasePad: isCompactColumnBase,
                        minHoleAreaMm2: Math.min(4.5, Math.max(BOUNDARY_MIN_INTERNAL_HOLE_AREA_MM2, 0.30 * spacing * spacing)),
                    },
                ) ?? [];
                const keptWorldRing: Array<{ x: number; y: number; z: number }> = [];
                for (const b of boundary) {
                    if (b.z > anchorBandTop) continue;
                    if (lowZSteepTaperActive && b.z > steepTaperBaseZ + STEEP_FLAT_LOW_Z_FLOOR_OFFSET_MM) {
                        const minStepSq = (ringSpacing * localSteepScaleAtZ(b.z) * 0.80) ** 2;
                        if (keptWorldRing.some((rp) => (b.x - rp.x) ** 2 + (b.y - rp.y) ** 2 + (b.z - rp.z) ** 2 < minStepSq)) {
                            continue;
                        }
                    }
                    if (isNearEmittedLattice(b.x, b.y, b.z) || isNearPinnedAnchor(b.x, b.y, b.z)) continue;
                    keptWorldRing.push({ x: b.x, y: b.y, z: b.z });
                    emitPoint(b.x, b.y, b.z, 'fill', b.faceIndex ?? null, 0);
                }
                emittedRingPoints = keptWorldRing;
            } else {
                const boundary: Array<{ x: number; y: number; z: number; faceIndex?: number }> = buildBoundaryPoints(
                    eroded.count > 0 ? eroded : voxels,
                    effectiveBoundarySpacing,
                    minZ,
                );
                for (const b of boundary) {
                    const sampled = surfaceAt(b.x, b.y);
                    if (!sampled || sampled.z > anchorBandTop) continue;
                    if (isNearEmittedLattice(b.x, b.y, sampled.z) || isNearPinnedAnchor(b.x, b.y, sampled.z)) continue;
                    emitPoint(b.x, b.y, sampled.z, 'fill', sampled.faceIndex ?? b.faceIndex ?? null, 0);
                }
            }
        } else if (!centerlineUsed && hasPolygonLoops) {
            // Perimeter-first + hexagonal interior infill on real mesh boundaries:
            // emit the corner-pinned, leading-edge-graded boundary ring first so
            // infill never eats edge supports, then pack interior with staggered hex cells.
            const nSurf = island.surfaceNormal ?? { x: 0, y: 0, z: -1 };
            const cosTheta = Math.min(1.0, Math.max(0.25, Math.abs(nSurf.z)));
            const tiltSin = Math.hypot(nSurf.x, nSurf.y);
            const gx = tiltSin > 1e-3 ? nSurf.x / tiltSin : 1;
            const gy = tiltSin > 1e-3 ? nSurf.y / tiltSin : 0;
            const tx = -gy;
            const ty = gx;
            const surfGradFactor = cosTheta < 0.999 ? (1 / (cosTheta * cosTheta) - 1) : 0;
            const dSurfSq = (dx: number, dy: number): number => {
                const gProj = dx * gx + dy * gy;
                return dx * dx + dy * dy + surfGradFactor * gProj * gProj;
            };
            const ringPoints: Array<{ x: number; y: number; z: number }> = [];
            const polygonRingSpacing = lowZSteepTaperActive
                ? Math.max(ringFloor, ringSpacing * (STEEP_FLAT_LOW_Z_MIN_MULTIPLIER / nominalSteepMult))
                : ringSpacing;
            const boundary = sampleBoundary2D(
                insetPolygonLoops2D(island.perimeterLoops, extraLoopInsetMm),
                polygonRingSpacing,
                surfaceAt,
                {
                    tiltEnabled: !island.interior && tiltSin >= 0.087,
                    birthZoneBaseZ: birthZoneActive ? island.baseZ : undefined,
                    use3DArcLength: !isSliver && cosTheta < 0.90,
                    columnBasePad: isCompactColumnBase,
                    minHoleAreaMm2: Math.min(4.5, Math.max(BOUNDARY_MIN_INTERNAL_HOLE_AREA_MM2, 0.30 * spacing * spacing)),
                },
            ) ?? [];
            for (const b of boundary) {
                if (b.z > anchorBandTop) continue;
                if (lowZSteepTaperActive && b.z > steepTaperBaseZ + STEEP_FLAT_LOW_Z_FLOOR_OFFSET_MM) {
                    const minStepSq = (ringSpacing * localSteepScaleAtZ(b.z) * 0.80) ** 2;
                    if (ringPoints.some((rp) => (b.x - rp.x) ** 2 + (b.y - rp.y) ** 2 + (b.z - rp.z) ** 2 < minStepSq)) {
                        continue;
                    }
                }
                if (isNearPinnedAnchor(b.x, b.y, b.z)) continue;
                ringPoints.push({ x: b.x, y: b.y, z: b.z });
                emitPoint(b.x, b.y, b.z, 'fill', b.faceIndex ?? null);
            }
            emittedRingPoints = ringPoints;

            const centerX = (minX + maxX) * 0.5;
            const centerY = (minY + maxY) * 0.5;
            const ringExclusionSq = (ringSpacing * 0.62) ** 2;
            const isNearRing2D = (x: number, y: number, exclSq: number): boolean => {
                for (const rp of ringPoints) {
                    if (dSurfSq(x - rp.x, y - rp.y) <= exclSq) return true;
                }
                return false;
            };
            const isNearRing3D = (x: number, y: number, z: number, exclSq: number): boolean => {
                for (const rp of ringPoints) {
                    const dx = x - rp.x;
                    const dy = y - rp.y;
                    const dz = z - rp.z;
                    if (dx * dx + dy * dy + dz * dz <= exclSq) return true;
                }
                return false;
            };

            // Detect 3D curved domes/spheres with significant local normal angle variation across
            // the interior (>= 12° spread), so planar tilted faces keep C4's (t_hat, g_hat) march
            // while curved domes use oversampled pole-outward 3D thinning.
            let useVariableLocalSpacing = false;
            if (
                !useWorldLattice
                && !island.steepFlat
                && !island.interior
                && !isSliver
                && regionZSpan >= 1.0
                && Math.min(width, height) >= spacing
            ) {
                let minAngleDeg = Infinity;
                let maxAngleDeg = -Infinity;
                let normalSamples = 0;
                const probeN = 5;
                for (let px = 0; px < probeN; px++) {
                    const ux = (px + 0.5) / probeN;
                    const x = minX + inset + ux * spanX;
                    for (let py = 0; py < probeN; py++) {
                        const uy = (py + 0.5) / probeN;
                        const y = minY + inset + uy * spanY;
                        const s = surfaceAt(x, y);
                        if (!s?.normal) continue;
                        const nLen = Math.hypot(s.normal.x, s.normal.y, s.normal.z);
                        if (nLen < 1e-6) continue;
                        const deg = (Math.acos(Math.min(1, Math.abs(s.normal.z) / nLen)) * 180) / Math.PI;
                        if (deg < minAngleDeg) minAngleDeg = deg;
                        if (deg > maxAngleDeg) maxAngleDeg = deg;
                        normalSamples++;
                    }
                }
                if (normalSamples >= 5 && (maxAngleDeg - minAngleDeg) >= 12.0) {
                    useVariableLocalSpacing = true;
                }
            }

            const lowZInteriorTiltActive = Boolean(
                !island.steepFlat
                && !island.interior
                && !isSliver
                && !useVariableLocalSpacing
                && tiltSin >= 0.087
                && regionZSpan >= 1.0,
            );

            if (useVariableLocalSpacing) {
                const MAX_VARIABLE_SPACING_PROBES = 4000;
                const capScale = baseSpacing > 1e-6 ? (spacing / baseSpacing) : 1.0;
                const minLocalSp = Math.max(
                    GRID_SPACING_FLOOR_MM,
                    computeAngleSpacingForIsland(island, settings, 0) * capScale * 0.84,
                );
                const sProbeTarget = Math.max(0.55, minLocalSp * 0.45);
                const boxArea = Math.max(1e-6, spanX * spanY);
                const minProbeStepForCap = Math.sqrt(boxArea / (MAX_VARIABLE_SPACING_PROBES * (2 / Math.sqrt(3))));
                const probeStepX = Math.max(sProbeTarget, minProbeStepForCap);
                const probeStepY = probeStepX * Math.sqrt(3) * 0.5;
                const xLo = minX + inset - 1e-6;
                const xHi = maxX - inset + 1e-6;
                const yLo = minY + inset - 1e-6;
                const yHi = maxY - inset + 1e-6;
                const maxRj = probeStepY > 1e-6 ? Math.floor((0.5 * spanY + 1e-6) / probeStepY) : 0;
                const maxRi = probeStepX > 1e-6 ? Math.floor((0.5 * spanX + 1e-6) / probeStepX) : 0;

                const probes: Array<{
                    x: number;
                    y: number;
                    z: number;
                    faceIndex?: number;
                    localSp: number;
                    localAngleDeg: number;
                    r2: number;
                    az: number;
                }> = [];
                let maxLocalSp = minLocalSp;

                outerProbe:
                for (let rj = -maxRj; rj <= maxRj; rj++) {
                    const y = centerY + rj * probeStepY;
                    if (y < yLo || y > yHi) continue;
                    const oddRow = (Math.abs(rj) % 2) === 1;
                    const iStart = oddRow ? -maxRi - 1 : -maxRi;
                    for (let ri = iStart; ri <= maxRi; ri++) {
                        const x = centerX + (oddRow ? (ri + 0.5) * probeStepX : ri * probeStepX);
                        if (x < xLo || x > xHi) continue;
                        const s = surfaceAt(x, y);
                        if (!s || s.z > anchorBandTop) continue;
                        const nLen = s.normal ? Math.hypot(s.normal.x, s.normal.y, s.normal.z) : 0;
                        const localAngleDeg = s.normal && nLen > 1e-6
                            ? (Math.acos(Math.min(1, Math.abs(s.normal.z) / nLen)) * 180) / Math.PI
                            : (island.overhangAngleDeg ?? 0);
                        const zScale = intraRegionZSpacingScale(
                            s.z,
                            minZ,
                            regionMaxZForBand,
                            resolvedMinZ,
                            resolvedModelHeightMm,
                        );
                        const localSp = Math.max(
                            GRID_SPACING_FLOOR_MM,
                            computeAngleSpacingForIsland(island, settings, localAngleDeg) * capScale * zScale,
                        );
                        const localRingExclSq = (Math.min(ringSpacing, localSp * PERIMETER_RING_FACTOR) * 0.58) ** 2;
                        if (isNearRing3D(x, y, s.z, localRingExclSq) || isNearPinnedAnchor(x, y, s.z)) continue;
                        if (localSp > maxLocalSp) maxLocalSp = localSp;
                        const dx = x - centerX;
                        const dy = y - centerY;
                        probes.push({
                            x,
                            y,
                            z: s.z,
                            faceIndex: s.faceIndex,
                            localSp,
                            localAngleDeg,
                            r2: dx * dx + dy * dy,
                            az: Math.atan2(dy, dx),
                        });
                        if (probes.length >= MAX_VARIABLE_SPACING_PROBES) break outerProbe;
                    }
                }

                // Pole-outward sort: lowest Z first, then flatter overhang, then radial/azimuth tie-break.
                probes.sort((a, b) =>
                    (a.z - b.z)
                    || (a.localAngleDeg - b.localAngleDeg)
                    || (a.r2 - b.r2)
                    || (a.az - b.az),
                );

                const hashCell = Math.max(1.0, maxLocalSp);
                const acceptedGrid = new Map<string, Array<{ x: number; y: number; z: number; sp: number }>>();
                const cellId = (cx: number, cy: number, cz: number): string => `${cx},${cy},${cz}`;
                let emittedInfill = 0;

                for (const p of probes) {
                    const cx = Math.floor(p.x / hashCell);
                    const cy = Math.floor(p.y / hashCell);
                    const cz = Math.floor(p.z / hashCell);
                    let blocked = false;
                    for (let dx = -1; dx <= 1 && !blocked; dx++) {
                        for (let dy = -1; dy <= 1 && !blocked; dy++) {
                            for (let dz = -1; dz <= 1 && !blocked; dz++) {
                                const bucket = acceptedGrid.get(cellId(cx + dx, cy + dy, cz + dz));
                                if (!bucket) continue;
                                for (const q of bucket) {
                                    const minDist = 0.5 * (p.localSp + q.sp) * 0.88;
                                    const ddx = p.x - q.x;
                                    const ddy = p.y - q.y;
                                    const ddz = p.z - q.z;
                                    if (ddx * ddx + ddy * ddy + ddz * ddz < minDist * minDist) {
                                        blocked = true;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    if (blocked) continue;
                    const key = cellId(cx, cy, cz);
                    const list = acceptedGrid.get(key);
                    const entry = { x: p.x, y: p.y, z: p.z, sp: p.localSp };
                    if (list) list.push(entry);
                    else acceptedGrid.set(key, [entry]);
                    emitPoint(p.x, p.y, p.z, 'grid', p.faceIndex);
                    emittedInfill++;
                }

                if (emittedInfill === 0) {
                    const centerExclusionSq = (ringSpacing * 0.55) ** 2;
                    if (!isNearRing2D(centerX, centerY, centerExclusionSq)) {
                        const s = surfaceAt(centerX, centerY);
                        if (s && !isNearRing3D(centerX, centerY, s.z, centerExclusionSq) && !isNearPinnedAnchor(centerX, centerY, s.z)) {
                            emitPoint(centerX, centerY, s.z, 'grid', s.faceIndex);
                        }
                    }
                }
            } else if (!useWorldLattice && (cosTheta < 0.94 || lowZInteriorTiltActive)) {
                // Rotated tangent/gradient (t_hat, g_hat) hex infill compensating for
                // 1/cos(theta) XY foreshortening on steep tilted undersides and compacting
                // gently tilted planar interiors toward the low-Z corner/edge (Expansion 1B).
                let tMin = Infinity, tMax = -Infinity;
                let gMin = Infinity, gMax = -Infinity;
                let zAtGMin = Infinity, zAtGMax = -Infinity;
                let gForMinZ = 0, gForMaxZ = 0;
                for (let vi = 0; vi < voxels.count; vi++) {
                    const dx = footprintX(voxels, vi) - centerX;
                    const dy = footprintY(voxels, vi) - centerY;
                    const vz = footprintZ(voxels, vi) ?? minZ;
                    const t = dx * tx + dy * ty;
                    const g = dx * gx + dy * gy;
                    if (t < tMin) tMin = t;
                    if (t > tMax) tMax = t;
                    if (g < gMin) gMin = g;
                    if (g > gMax) gMax = g;
                    if (vz < zAtGMin) {
                        zAtGMin = vz;
                        gForMinZ = g;
                    }
                    if (vz > zAtGMax) {
                        zAtGMax = vz;
                        gForMaxZ = g;
                    }
                }
                const spanT3d = Number.isFinite(tMax - tMin) ? (tMax - tMin) : 0;
                const spanG3d = Number.isFinite(gMax - gMin) ? ((gMax - gMin) / cosTheta) : 0;
                const minRequiredSpan = lowZSteepTaperActive
                    ? spacing * (STEEP_FLAT_LOW_Z_MIN_MULTIPLIER / nominalSteepMult)
                    : (lowZInteriorTiltActive ? spacing * LOW_Z_INTERIOR_TILT_LEAD_SCALE : spacing);
                if (!isSliver && Math.min(spanT3d, spanG3d) >= minRequiredSpan) {
                    const tCenter = 0.5 * (tMin + tMax);
                    const gCenter = 0.5 * (gMin + gMax);
                    let emittedInfill = 0;
                    if (lowZSteepTaperActive || lowZInteriorTiltActive) {
                        const zAscendsWithPlusG = gForMaxZ >= gForMinZ;
                        const gStart = zAscendsWithPlusG ? gMin : gMax;
                        const gEnd = zAscendsWithPlusG ? gMax : gMin;
                        const gSign = zAscendsWithPlusG ? 1 : -1;
                        const gSpan = Math.max(1e-6, gMax - gMin);
                        const zSpanEst = Math.max(0, (Number.isFinite(zAtGMax) ? zAtGMax : regionMaxZForBand) - minZ);
                        const localRowScaleAtZ = (zMm: number): number => {
                            if (lowZSteepTaperActive) return localSteepScaleAtZ(zMm);
                            if (zSpanEst <= 1e-6) return 1.0;
                            const zLo = minZ + Math.max(0.5, 0.15 * zSpanEst);
                            const zHi = minZ + 0.72 * zSpanEst;
                            if (zMm <= zLo) return LOW_Z_INTERIOR_TILT_LEAD_SCALE;
                            if (zMm >= zHi || zHi <= zLo + 1e-6) return LOW_Z_INTERIOR_TILT_TRAIL_SCALE;
                            const u = (zMm - zLo) / (zHi - zLo);
                            const smooth = u * u * (3 - 2 * u);
                            return LOW_Z_INTERIOR_TILT_LEAD_SCALE
                                + (LOW_Z_INTERIOR_TILT_TRAIL_SCALE - LOW_Z_INTERIOR_TILT_LEAD_SCALE) * smooth;
                        };
                        const initialSp = spacing * localRowScaleAtZ(minZ);
                        const initialRowStepG = cosTheta * ((initialSp * Math.sqrt(3)) / 2);
                        let g = gStart + gSign * 0.55 * initialRowStepG;
                        let rowIdx = 0;
                        while (gSign * (gEnd - g) >= -1e-6) {
                            const fracG = Math.min(1, Math.max(0, Math.abs(g - gStart) / gSpan));
                            const midS = surfaceAt(centerX + tCenter * tx + g * gx, centerY + tCenter * ty + g * gy);
                            const rowZ = midS ? midS.z : (minZ + fracG * zSpanEst);
                            if (rowZ > anchorBandTop + 1.0) break;
                            const localSp = spacing * localRowScaleAtZ(rowZ);
                            const localColStepT = localSp;
                            const localRowStepG = Math.max(0.5, cosTheta * ((localSp * Math.sqrt(3)) / 2));
                            const localExclSq = (Math.max(ringFloor, localSp * PERIMETER_RING_FACTOR) * 0.58) ** 2;
                            const maxRt = localColStepT > 1e-6 ? Math.floor((0.5 * (tMax - tMin) + 1e-6) / localColStepT) : 0;
                            const oddRow = (rowIdx & 1) === 1;
                            const tStart = oddRow ? -maxRt - 1 : -maxRt;
                            for (let rt = tStart; rt <= maxRt; rt++) {
                                const t = tCenter + (oddRow ? (rt + 0.5) * localColStepT : rt * localColStepT);
                                if (t < tMin - 1e-6 || t > tMax + 1e-6) continue;
                                const x = centerX + t * tx + g * gx;
                                const y = centerY + t * ty + g * gy;
                                if (isNearRing2D(x, y, localExclSq)) continue;
                                const s = surfaceAt(x, y);
                                if (s && s.z <= anchorBandTop && !isNearRing3D(x, y, s.z, localExclSq) && !isNearPinnedAnchor(x, y, s.z)) {
                                    emitPoint(x, y, s.z, 'grid', s.faceIndex);
                                    emittedInfill++;
                                }
                            }
                            g += gSign * localRowStepG;
                            rowIdx++;
                        }
                    } else {
                        const colStepT = spacing;
                        const rowStepG = cosTheta * ((spacing * Math.sqrt(3)) / 2);
                        const maxRg = rowStepG > 1e-6 ? Math.floor((0.5 * (gMax - gMin) + 1e-6) / rowStepG) : 0;
                        const maxRt = colStepT > 1e-6 ? Math.floor((0.5 * (tMax - tMin) + 1e-6) / colStepT) : 0;
                        for (let rg = -maxRg; rg <= maxRg; rg++) {
                            const g = gCenter + rg * rowStepG;
                            if (g < gMin - 1e-6 || g > gMax + 1e-6) continue;
                            const oddRow = (Math.abs(rg) % 2) === 1;
                            const tStart = oddRow ? -maxRt - 1 : -maxRt;
                            for (let rt = tStart; rt <= maxRt; rt++) {
                                const t = tCenter + (oddRow ? (rt + 0.5) * colStepT : rt * colStepT);
                                if (t < tMin - 1e-6 || t > tMax + 1e-6) continue;
                                const x = centerX + t * tx + g * gx;
                                const y = centerY + t * ty + g * gy;
                                if (isNearRing2D(x, y, ringExclusionSq)) continue;
                                const s = surfaceAt(x, y);
                                if (s && !isNearRing3D(x, y, s.z, ringExclusionSq) && !isNearPinnedAnchor(x, y, s.z)) {
                                    emitPoint(x, y, s.z, 'grid', s.faceIndex);
                                    emittedInfill++;
                                }
                            }
                        }
                    }
                    if (emittedInfill === 0) {
                        const cx = centerX + tCenter * tx + gCenter * gx;
                        const cy = centerY + tCenter * ty + gCenter * gy;
                        const centerExclusionSq = (ringSpacing * 0.55) ** 2;
                        if (!isNearRing2D(cx, cy, centerExclusionSq)) {
                            const s = surfaceAt(cx, cy);
                            if (s && !isNearRing3D(cx, cy, s.z, centerExclusionSq) && !isNearPinnedAnchor(cx, cy, s.z)) {
                                emitPoint(cx, cy, s.z, 'grid', s.faceIndex);
                            }
                        }
                    }
                }
            } else if (!isSliver && Math.min(width, height) >= spacing) {
                const hexRowTarget = spacing * Math.sqrt(3) * 0.5;
                const nyHex = Math.max(1, Math.round(spanY / hexRowTarget));
                const hexRowStep = spanY / nyHex;
                const stepY = hexRowStep;
                const stepX = spacingX;
                const xLo = minX + inset - 1e-6;
                const xHi = maxX - inset + 1e-6;
                const yLo = minY + inset - 1e-6;
                const yHi = maxY - inset + 1e-6;
                const maxRj = stepY > 1e-6 ? Math.floor((0.5 * spanY + 1e-6) / stepY) : 0;
                const maxRi = stepX > 1e-6 ? Math.floor((0.5 * spanX + 1e-6) / stepX) : 0;
                let emittedInfill = 0;
                for (let rj = -maxRj; rj <= maxRj; rj++) {
                    const y = centerY + rj * stepY;
                    if (y < yLo || y > yHi) continue;
                    const oddRow = (Math.abs(rj) % 2) === 1;
                    const iStart = oddRow ? -maxRi - 1 : -maxRi;
                    const iEnd = maxRi;
                    for (let ri = iStart; ri <= iEnd; ri++) {
                        const x = centerX + (oddRow ? (ri + 0.5) * stepX : ri * stepX);
                        if (x < xLo || x > xHi) continue;
                        if (isNearRing2D(x, y, ringExclusionSq)) continue;
                        const s = surfaceAt(x, y);
                        if (s && !isNearPinnedAnchor(x, y, s.z)) {
                            emitPoint(x, y, s.z, 'grid', s.faceIndex);
                            emittedInfill++;
                        }
                    }
                }
                if (emittedInfill === 0) {
                    const cx = minX + inset + 0.5 * spanX;
                    const cy = minY + inset + 0.5 * spanY;
                    const centerExclusionSq = (ringSpacing * 0.55) ** 2;
                    if (!isNearRing2D(cx, cy, centerExclusionSq)) {
                        const s = surfaceAt(cx, cy);
                        if (s && !isNearPinnedAnchor(cx, cy, s.z)) {
                            emitPoint(cx, cy, s.z, 'grid', s.faceIndex);
                        }
                    }
                }
            }
        } else if (!centerlineUsed) {
            // Voxel-only fallback (no perimeter loops): uniform rectangular lattice + voxel perimeter.
            const lattice: Array<{ x: number; y: number; z: number }> = [];
            if (!isSliver && Math.min(width, height) >= spacing) {
                for (let i = 0; i <= nx; i++) {
                    for (let j = 0; j <= ny; j++) {
                        const x = minX + inset + i * spacingX;
                        const y = minY + inset + j * spacingY;
                        const s = surfaceAt(x, y);
                        if (s && !isNearPinnedAnchor(x, y, s.z)) {
                            const pt = { x, y, z: s.z };
                            lattice.push(pt);
                            emitPoint(x, y, s.z, 'grid', s.faceIndex);
                        }
                    }
                }
            }
            const ringCoverageSq = (ringSpacing * 0.5) * (ringSpacing * 0.5);
            const boundary: Array<{ x: number; y: number; z: number; faceIndex?: number }> = buildBoundaryPoints(
                eroded.count > 0 ? eroded : voxels,
                ringSpacing,
                minZ,
            );
            for (const b of boundary) {
                let covered = false;
                for (const p of lattice) {
                    const dx = b.x - p.x;
                    const dy = b.y - p.y;
                    if (dx * dx + dy * dy <= ringCoverageSq) {
                        covered = true;
                        break;
                    }
                }
                if (covered) continue;
                const sampled = surfaceAt(b.x, b.y);
                if (!sampled) continue;
                if (isNearPinnedAnchor(b.x, b.y, sampled.z)) continue;
                emitPoint(b.x, b.y, sampled.z, 'fill', sampled.faceIndex ?? b.faceIndex ?? null);
            }
        }

        // 3-regime smooth C1 leading-edge anti-curl backing bumper (`fill-bumper-*`):
        // replaces the legacy hard 8-tip birthZone cap with an inward-offset outer-loop
        // backing row scaled smoothly across small/medium/large leading-edge lengths L_lead.
        if (!island.steepFlat && !island.interior && !isSliver && hasPolygonLoops && island.perimeterLoops) {
            const bumperLoops = insetPolygonLoops2D(island.perimeterLoops, extraLoopInsetMm) ?? island.perimeterLoops;
            const holeLoops: Array<Array<[number, number, number]>> = [];
            const outerLoopIndices: number[] = [];
            for (let li = 0; li < bumperLoops.length; li++) {
                const lp = bumperLoops[li]!;
                if (lp.length < 3) continue;
                let depth = 0;
                const sx = lp[0]![0];
                const sy = lp[0]![1];
                for (let lj = 0; lj < bumperLoops.length; lj++) {
                    if (lj === li || bumperLoops[lj]!.length < 3) continue;
                    if (pointInPolygon2D(sx, sy, bumperLoops[lj]!)) depth++;
                }
                if (depth % 2 === 1) {
                    holeLoops.push(lp);
                } else {
                    outerLoopIndices.push(li);
                }
            }

            const baseBumperSpacing = Math.max(PERIMETER_SPACING_FLOOR_MM, spacing * 0.85);
            const bumperInsetMm = Math.max(0.85, Math.min(0.55 * spacing, 1.8));
            const bumperDedupDistSq = Math.max(0.65, 0.42 * baseBumperSpacing) ** 2;
            const maxBumpersPerLoop = Math.max(48, Math.floor(gridRegionBudget * 0.35));
            const baseLeadCeilingZ = island.baseZ + Math.max(1.4, 0.25 * regionZSpan);

            for (const li of outerLoopIndices) {
                const loop = bumperLoops[li]!;
                const n = loop.length;
                let area2 = 0;
                const vertZ = new Float64Array(n);
                let loopMinZ = Infinity;
                let loopMaxZ = -Infinity;
                for (let i = 0; i < n; i++) {
                    const a = loop[i]!;
                    const b = loop[(i + 1) % n]!;
                    area2 += a[0] * b[1] - b[0] * a[1];
                    const s = surfaceAt(a[0], a[1]);
                    const z = s ? s.z : a[2];
                    vertZ[i] = z;
                    if (Number.isFinite(z)) {
                        if (z < loopMinZ) loopMinZ = z;
                        if (z > loopMaxZ) loopMaxZ = z;
                    }
                }
                if (!Number.isFinite(loopMinZ) || !Number.isFinite(loopMaxZ)) continue;
                const loopZSpan = Math.max(0, loopMaxZ - loopMinZ);
                if (loopZSpan < 0.4 && !birthZoneActive) continue;

                const windingSign = area2 >= 0 ? 1 : -1;
                const leadZMax = loopZSpan >= 0.4
                    ? (loopMinZ + Math.max(0.8, 0.22 * loopZSpan))
                    : (island.baseZ + 1.25);

                const leadSegments: Array<{
                    ax: number;
                    ay: number;
                    bx: number;
                    by: number;
                    nxIn: number;
                    nyIn: number;
                    s0: number;
                    s1: number;
                }> = [];
                let lLead = 0;
                for (let i = 0; i < n; i++) {
                    const nextIdx = (i + 1) % n;
                    const za = vertZ[i]!;
                    const zb = vertZ[nextIdx]!;
                    if (!Number.isFinite(za) || !Number.isFinite(zb)) continue;
                    const meanZ = 0.5 * (za + zb);
                    if (meanZ > leadZMax || Math.min(za, zb) > baseLeadCeilingZ) continue;
                    const a = loop[i]!;
                    const b = loop[nextIdx]!;
                    const dx = b[0] - a[0];
                    const dy = b[1] - a[1];
                    const len2d = Math.hypot(dx, dy);
                    if (len2d <= 1e-6) continue;
                    const nxIn = -windingSign * (dy / len2d);
                    const nyIn = windingSign * (dx / len2d);
                    leadSegments.push({
                        ax: a[0],
                        ay: a[1],
                        bx: b[0],
                        by: b[1],
                        nxIn,
                        nyIn,
                        s0: lLead,
                        s1: lLead + len2d,
                    });
                    lLead += len2d;
                }

                const scale = leadingEdgeBumperScale(lLead);
                if (!(scale > 1e-6) || leadSegments.length === 0) continue;

                const count = Math.min(
                    maxBumpersPerLoop,
                    Math.max(1, Math.round((lLead / baseBumperSpacing) * scale)),
                );
                let segIdx = 0;
                for (let k = 0; k < count; k++) {
                    const targetS = ((k + 0.5) / count) * lLead;
                    while (segIdx + 1 < leadSegments.length && targetS > leadSegments[segIdx]!.s1 + 1e-9) {
                        segIdx++;
                    }
                    const seg = leadSegments[segIdx]!;
                    const segLen = seg.s1 - seg.s0;
                    const t = segLen > 1e-9 ? Math.min(1, Math.max(0, (targetS - seg.s0) / segLen)) : 0;
                    const ex = seg.ax + (seg.bx - seg.ax) * t;
                    const ey = seg.ay + (seg.by - seg.ay) * t;
                    const bx = ex + seg.nxIn * bumperInsetMm;
                    const by = ey + seg.nyIn * bumperInsetMm;

                    if (!pointInPolygon2D(bx, by, loop)) continue;
                    let inHole = false;
                    for (const h of holeLoops) {
                        if (pointInPolygon2D(bx, by, h)) {
                            inHole = true;
                            break;
                        }
                    }
                    if (inHole) continue;

                    let covered = false;
                    for (const existing of regionEmittedXY) {
                        const dx = bx - existing.x;
                        const dy = by - existing.y;
                        if (dx * dx + dy * dy < bumperDedupDistSq) {
                            covered = true;
                            break;
                        }
                    }
                    if (covered) continue;

                    const s = surfaceAt(bx, by);
                    if (!s || s.z > anchorBandTop || isNearPinnedAnchor(bx, by, s.z)) continue;
                    emitPoint(bx, by, s.z, 'fill-bumper', s.faceIndex, 0);
                }
            }
        }

        // Symmetric half-phase-staggered [48°, 63°] outward curved-overhang stabilizing collar:
        // marches outward along smoothed-chord normals from outer rim midpoints to locate
        // curved downward-facing wall contacts (`collar-*`, source='reinforcement', priority=-1).
        if (
            mesh
            && !island.steepFlat
            && !island.interior
            && !isSliver
            && hasPolygonLoops
            && island.perimeterLoops
            && emittedRingPoints.length >= 4
        ) {
            const collarLoops = insetPolygonLoops2D(island.perimeterLoops, extraLoopInsetMm) ?? island.perimeterLoops;
            const maxMarchR = Math.max(2.5, Math.min(8.0, 0.35 * Math.min(width, height)));
            const dStep = Math.max(0.35, Math.min(0.65, 0.22 * spacing));
            const maxMarchZ = Math.max(4.0, Math.min(12.0, 2.5 * spacing));
            const assocTolSq = Math.max(1.2, 0.55 * ringSpacing) ** 2;
            const collarDedupSq = Math.max(1.0, ringSpacing * BOUNDARY_RIM_TIGHTEN_FACTOR * 0.55) ** 2;
            const rimDedupSq = Math.max(0.75, ringSpacing * 0.45) ** 2;
            const emittedCollar: Array<{ x: number; y: number; z: number }> = [];
            (_collarRaycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;

            for (let li = 0; li < collarLoops.length; li++) {
                const loop = collarLoops[li]!;
                const n = loop.length;
                if (n < 3) continue;

                let depth = 0;
                const sx0 = loop[0]![0];
                const sy0 = loop[0]![1];
                for (let lj = 0; lj < collarLoops.length; lj++) {
                    if (lj === li || collarLoops[lj]!.length < 3) continue;
                    if (pointInPolygon2D(sx0, sy0, collarLoops[lj]!)) depth++;
                }
                if (depth % 2 === 1) continue;

                let area2 = 0;
                const cumS = new Float64Array(n + 1);
                for (let i = 0; i < n; i++) {
                    const a = loop[i]!;
                    const b = loop[(i + 1) % n]!;
                    area2 += a[0] * b[1] - b[0] * a[1];
                    cumS[i + 1] = cumS[i]! + Math.hypot(b[0] - a[0], b[1] - a[1]);
                }
                const windingSign = area2 >= 0 ? 1 : -1;

                const orderedRim: Array<{ x: number; y: number; z: number; s: number }> = [];
                for (const rp of emittedRingPoints) {
                    let bestDistSq = Infinity;
                    let bestS = 0;
                    for (let i = 0; i < n; i++) {
                        const a = loop[i]!;
                        const b = loop[(i + 1) % n]!;
                        const dx = b[0] - a[0];
                        const dy = b[1] - a[1];
                        const lenSq = dx * dx + dy * dy;
                        const t = lenSq > 1e-9
                            ? Math.min(1, Math.max(0, ((rp.x - a[0]) * dx + (rp.y - a[1]) * dy) / lenSq))
                            : 0;
                        const px = a[0] + dx * t;
                        const py = a[1] + dy * t;
                        const dSq = (rp.x - px) ** 2 + (rp.y - py) ** 2;
                        if (dSq < bestDistSq) {
                            bestDistSq = dSq;
                            bestS = cumS[i]! + Math.sqrt(lenSq) * t;
                        }
                    }
                    if (bestDistSq <= assocTolSq) {
                        orderedRim.push({ x: rp.x, y: rp.y, z: rp.z, s: bestS });
                    }
                }
                if (orderedRim.length < 4) continue;
                orderedRim.sort((a, b) => a.s - b.s);

                const m = orderedRim.length;
                for (let k = 0; k < m; k++) {
                    const pPrev = orderedRim[(k + m - 1) % m]!;
                    const p0 = orderedRim[k]!;
                    const p1 = orderedRim[(k + 1) % m]!;
                    const pNext = orderedRim[(k + 2) % m]!;

                    const mx = 0.5 * (p0.x + p1.x);
                    const my = 0.5 * (p0.y + p1.y);
                    const mz = 0.5 * (p0.z + p1.z);

                    let tx = (p1.x - p0.x) + 0.5 * (pNext.x - pPrev.x);
                    let ty = (p1.y - p0.y) + 0.5 * (pNext.y - pPrev.y);
                    let tLen = Math.hypot(tx, ty);
                    if (tLen < 1e-6) {
                        tx = p1.x - p0.x;
                        ty = p1.y - p0.y;
                        tLen = Math.hypot(tx, ty);
                    }
                    if (tLen < 1e-6) continue;
                    const ox = windingSign * (ty / tLen);
                    const oy = -windingSign * (tx / tLen);

                    let bestHit: {
                        x: number;
                        y: number;
                        z: number;
                        faceIndex: number;
                        rawNormal: { x: number; y: number; z: number };
                        score: number;
                    } | null = null;

                    const origCollarMat = mesh.material;
                    mesh.material = DOUBLE_SIDED_SURFACE_MATERIAL;
                    try {
                        for (let d = dStep; d <= maxMarchR + 1e-6; d += dStep) {
                            const qx = mx + d * ox;
                            const qy = my + d * oy;
                            _collarRayOrigin.set(qx, qy, mz - 0.5);
                            _collarRaycaster.near = 0;
                            _collarRaycaster.far = maxMarchZ + 0.5;
                            _collarRaycaster.set(_collarRayOrigin, _collarUpDir);
                            const hits = _collarRaycaster.intersectObject(mesh, false);
                            if (hits.length === 0) {
                                if (bestHit) break;
                                continue;
                            }
                            const hit = hits[0]!;
                            if (hit.faceIndex == null) continue;
                            const rawN = faceNormalAt(mesh, hit.faceIndex);
                            if (!rawN) continue;
                            const nLen = Math.hypot(rawN.x, rawN.y, rawN.z);
                            if (nLen < 1e-6) continue;
                            const nx = rawN.x / nLen;
                            const ny = rawN.y / nLen;
                            const nz = rawN.z / nLen;
                            if (nz >= 0) continue;
                            const negNz = -nz;
                            if (negNz < COLLAR_NEG_NZ_MIN) {
                                break;
                            }
                            if (negNz <= COLLAR_NEG_NZ_MAX && (nx * ox + ny * oy) > 0.25) {
                                const hitZ = hit.point.z;
                                if (hitZ >= mz - 0.25 && hitZ <= mz + maxMarchZ && hitZ <= anchorBandTop) {
                                    const score = Math.abs(negNz - COLLAR_TARGET_NEG_NZ);
                                    if (!bestHit || score < bestHit.score) {
                                        bestHit = {
                                            x: hit.point.x,
                                            y: hit.point.y,
                                            z: hitZ,
                                            faceIndex: hit.faceIndex,
                                            rawNormal: { x: nx, y: ny, z: nz },
                                            score,
                                        };
                                    }
                                }
                            }
                        }
                    } finally {
                        mesh.material = origCollarMat;
                    }

                    if (!bestHit) continue;
                    if (modelId && isSupportBlockedContact(modelId, mesh, bestHit.x, bestHit.y, bestHit.z, bestHit.faceIndex)) {
                        continue;
                    }
                    let tooClose = false;
                    for (const ec of emittedCollar) {
                        const dx = bestHit.x - ec.x;
                        const dy = bestHit.y - ec.y;
                        const dz = bestHit.z - ec.z;
                        if (dx * dx + dy * dy + dz * dz < collarDedupSq) {
                            tooClose = true;
                            break;
                        }
                    }
                    if (tooClose) continue;
                    for (const rp of emittedRingPoints) {
                        const dx = bestHit.x - rp.x;
                        const dy = bestHit.y - rp.y;
                        const dz = bestHit.z - rp.z;
                        if (dx * dx + dy * dy + dz * dz < rimDedupSq) {
                            tooClose = true;
                            break;
                        }
                    }
                    if (tooClose) continue;

                    let tipNormal = bestHit.rawNormal;
                    let synthesisRegime: PlacementNormalRegime | undefined;
                    if (synthesisOpts) {
                        const synth = synthesizePlacementNormal(
                            mesh,
                            { x: bestHit.x, y: bestHit.y, z: bestHit.z },
                            bestHit.rawNormal,
                            synthesisOpts,
                            _gridSynthResult,
                        );
                        tipNormal = { x: synth.normal.x, y: synth.normal.y, z: synth.normal.z };
                        synthesisRegime = synth.regime;
                    }

                    emittedCollar.push({ x: bestHit.x, y: bestHit.y, z: bestHit.z });
                    candidates.push({
                        id: `collar-${collarSeq++}-${bestHit.x.toFixed(2)}-${bestHit.y.toFixed(2)}`,
                        tipPos: { x: bestHit.x, y: bestHit.y, z: bestHit.z },
                        tipNormal,
                        surfaceNormal: { x: bestHit.rawNormal.x, y: bestHit.rawNormal.y, z: bestHit.rawNormal.z },
                        ...(synthesisRegime ? { synthesisRegime } : {}),
                        preResolved: true,
                        modelId: '',
                        source: 'reinforcement',
                        islandAreaMm2: settings.areaPerSupportMm2,
                        zHeight: bestHit.z,
                        priority: -1,
                        interior: false,
                    });
                }
            }
        }

        if (emittedForRegion === 0) {
            const fallbackSample = surfaceAt(island.contact.x, island.contact.y);
            const fallbackZ = fallbackSample?.z ?? island.contact.z;
            if (!isNearPinnedAnchor(island.contact.x, island.contact.y, fallbackZ)) {
                emitPoint(
                    island.contact.x,
                    island.contact.y,
                    fallbackZ,
                    'fill',
                    fallbackSample?.faceIndex ?? null,
                );
            }
        }
    }

    // Cap every lattice/ring contact by the local free width at its contact,
    // the same pass the island path runs: a tip must fit the feature it lands
    // on, and the lattice used to take the full band contact whatever it hit.
    applyContactTipCaps(candidates, mesh, settings.tipContactMarginScale, settings);
    return candidates;
}
