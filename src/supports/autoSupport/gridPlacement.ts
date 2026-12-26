import { VoxelFootprintBuilder, cellKey, footprintBounds, footprintToPoints, footprintX, footprintY, footprintZ, type VoxelFootprint } from '@/volumeAnalysis/Islands/voxelFootprint';
import { round } from '@/utils/math';
import * as THREE from 'three';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { CandidatePoint, PlacementNormalRegime, PlacementNormalSynthesisMode } from './types';
import {
    ANCHOR_HEIGHT_THRESHOLD_MM,
    ISLAND_ROOT_TIP_SCALE,
    ISLAND_ROOT_ZONE_MM,
    OVERHANG_GRID_MIN_AREA_MM2,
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
import { getSupportBlockedTriangles, isSupportBlockedContact } from './supportBlockers';
import { activeSizingBand } from './parameterSizing';
import {
    generateGridCandidatesNative,
    NativeGenerateGridCandidatesRequest,
} from './nativePlacementSession';
import { getSettings } from '../Settings/state';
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
 *  contact face so callers can honor the support-blocker mask with no extra
 *  raycast. */
export type SurfaceSampler = (x: number, y: number) => { z: number; faceIndex?: number } | null;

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
    return (x: number, y: number): { z: number; faceIndex?: number } | null => {
        _surfaceRaycaster.set(
            new THREE.Vector3(x, y, island.baseZ - 2),
            new THREE.Vector3(0, 0, 1),
        );
        const originalMaterial = mesh.material;
        mesh.material = DOUBLE_SIDED_SURFACE_MATERIAL;
        try {
            for (const hit of _surfaceRaycaster.intersectObject(mesh, false)) {
                if (hit.faceIndex != null && triSet.has(hit.faceIndex)) {
                    return { z: hit.point.z, faceIndex: hit.faceIndex };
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

export function computeRegionSpacing(
    island: DetectedIsland,
    settings: AutoSupportSettings,
): number {
    const baseSpacing = Math.sqrt(Math.max(settings.areaPerSupportMm2, 0.5));
    const selfSupportAngleDeg = settings.overhangSelfSupportAngleDeg
        ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG;
    // Relaxation is a last-stretch effect, not a ramp from flat (see
    // `SLOPE_RELAX_RAMP_START`): below the start the region keeps the flat spacing,
    // because a shallow underside is a formation overhang like any other ceiling.
    const relaxStartDeg = selfSupportAngleDeg * SLOPE_RELAX_RAMP_START;
    const rampDeg = Math.max(1e-6, selfSupportAngleDeg - relaxStartDeg);
    const angleT = Math.min(1, Math.max(0,
        ((island.overhangAngleDeg ?? 0) - relaxStartDeg) / rampDeg));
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
const BOUNDARY_CORNER_MIN_EDGE_MM = 0.25;

export interface BoundarySampleOptions {
    /** Spacing multiplier on the low leading edge of tilted flat-ish loops (`0.72` default). */
    leadingEdgeFactor?: number;
    /** Spacing multiplier on the high trailing edge of tilted flat-ish loops (`1.12` default). */
    trailingEdgeFactor?: number;
    /** Enable Z-graded leading/trailing spacing when loop Z span >= 0.4 mm (default `true`). */
    tiltEnabled?: boolean;
    /** When set, apply an intra-region birth-zone Z-gradient for dz = z - baseZ <= 1.40 mm. */
    birthZoneBaseZ?: number;
}

export const LEADING_EDGE_TILT_MAX_ANGLE_DEG = 55;
export const LEADING_EDGE_SPACING_FACTOR = 0.72;
export const TRAILING_EDGE_SPACING_FACTOR = 1.22;

/** Spacing multiplier for Z-graded interior infill on tilted overhangs. */
export function zGradedInfillSpacingMultiplier(zFrac: number): number {
    const t = Math.min(1, Math.max(0, Number.isFinite(zFrac) ? zFrac : 0));
    if (t <= 0.5) return 1.0;
    return 1.0 + 0.35 * ((t - 0.5) / 0.5);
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
    const cornerMinDist = Math.max(1.4, spacing * 0.6);
    const cornerMinDistSq = cornerMinDist * cornerMinDist;
    const tiltEnabled = options?.tiltEnabled !== false;
    const leadFactor = options?.leadingEdgeFactor ?? LEADING_EDGE_SPACING_FACTOR;
    const trailFactor = options?.trailingEdgeFactor ?? TRAILING_EDGE_SPACING_FACTOR;

    const tryPush = (p: { x: number; y: number; z: number; faceIndex?: number }, distSq: number): boolean => {
        for (const q of deduped) {
            const dx = p.x - q.x;
            const dy = p.y - q.y;
            if (dx * dx + dy * dy < distSq) return false;
        }
        deduped.push(p);
        return true;
    };

    const perLoopMeta: Array<{
        sampledVerts: Array<{ x: number; y: number; z: number; faceIndex?: number } | null>;
        pinnedIndices: number[];
        loopMinZ: number;
        loopZSpan: number;
        minZIdx: number;
    }> = [];

    // Pass 1: Pin sharp convex corners and local Z minima along each closed loop
    // first so scalloped leading edges (toe tips, heel crests, sharp cuffs) are
    // anchored before subdividing every corner-to-corner edge chain evenly.
    for (let li = 0; li < loops.length; li++) {
        const loop = loops[li];
        const n = loop.length;
        if (n < 3) {
            perLoopMeta.push({ sampledVerts: [], pinnedIndices: [], loopMinZ: 0, loopZSpan: 0, minZIdx: 0 });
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
        const windingSign = area2 >= 0 ? 1 : -1;

        const sampledVerts: Array<{ x: number; y: number; z: number; faceIndex?: number } | null> = new Array(n);
        let loopMinZ = Infinity;
        let loopMaxZ = -Infinity;
        let minZIdx = 0;
        for (let i = 0; i < n; i++) {
            const s = surfaceAt(loop[i][0], loop[i][1]);
            const v = s ? { x: loop[i][0], y: loop[i][1], z: s.z, faceIndex: s.faceIndex } : null;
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

        const priorityCorners: Array<{
            idx: number;
            pt: { x: number; y: number; z: number; faceIndex?: number };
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
            const len1 = Math.hypot(e1x, e1y);
            const len2 = Math.hypot(e2x, e2y);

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
            const isLocalZMin = loopZSpan >= 0.35
                && prevS !== null && nextS !== null
                && cur.z <= prevS.z - 0.05
                && cur.z <= nextS.z - 0.05;

            if (isConvexCorner || isLocalZMin) {
                priorityCorners.push({
                    idx: i,
                    pt: cur,
                    score: (isLocalZMin ? 2 : 0) + sharpness,
                });
            }
        }
        priorityCorners.sort((a, b) => b.score - a.score || a.pt.z - b.pt.z);
        const pinnedIndices: number[] = [];
        for (const item of priorityCorners) {
            if (tryPush(item.pt, cornerMinDistSq)) {
                pinnedIndices.push(item.idx);
            }
        }
        pinnedIndices.sort((a, b) => a - b);
        perLoopMeta.push({ sampledVerts, pinnedIndices, loopMinZ, loopZSpan, minZIdx });
    }

    // Pass 2: Split each loop at its pinned vertices and subdivide every chain uniformly,
    // tightening spacing on the peel-leading low edge of tilted flat-ish surfaces.
    for (let li = 0; li < loops.length; li++) {
        const loop = loops[li];
        const n = loop.length;
        if (n < 2) continue;

        if (n < 3) {
            const a = loop[0];
            const b = loop[1];
            const s0 = surfaceAt(a[0], a[1]);
            if (s0) tryPush({ x: a[0], y: a[1], z: s0.z, faceIndex: s0.faceIndex }, (spacing * 0.5) ** 2);
            const s1 = surfaceAt(b[0], b[1]);
            if (s1) tryPush({ x: b[0], y: b[1], z: s1.z, faceIndex: s1.faceIndex }, (spacing * 0.5) ** 2);
            continue;
        }

        const { sampledVerts, pinnedIndices, loopMinZ, loopZSpan, minZIdx } = perLoopMeta[li];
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

            let chainLen = 0;
            let zSum = 0;
            let zWeight = 0;
            const segLens: number[] = [];
            for (const vi of segIndices) {
                const a = loop[vi];
                const b = loop[(vi + 1) % n];
                const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
                segLens.push(len);
                chainLen += len;
                const sa = sampledVerts[vi];
                const sb = sampledVerts[(vi + 1) % n];
                const za = sa?.z ?? a[2];
                const zb = sb?.z ?? b[2];
                if (Number.isFinite(za) && Number.isFinite(zb) && len > 1e-6) {
                    zSum += 0.5 * (za + zb) * len;
                    zWeight += len;
                }
            }
            if (chainLen < 1e-6) continue;

            let localSpacing = spacing;
            if (tiltEnabled && loopZSpan >= 0.4 && zWeight > 0) {
                const meanZ = zSum / zWeight;
                const leadThreshold = loopMinZ + Math.max(0.8, 0.22 * loopZSpan);
                const trailThreshold = loopMinZ + 0.72 * loopZSpan;
                if (meanZ <= leadThreshold) {
                    localSpacing = Math.max(PERIMETER_SPACING_FLOOR_MM * LEADING_EDGE_SPACING_FACTOR, spacing * leadFactor);
                } else if (meanZ >= trailThreshold) {
                    localSpacing = spacing * trailFactor;
                }
            }
            if (options?.birthZoneBaseZ !== undefined && zWeight > 0) {
                const meanDz = (zSum / zWeight) - options.birthZoneBaseZ;
                if (meanDz <= 1.40) {
                    const t = Math.max(0, Math.min(1, (meanDz - 0.15) / 1.25));
                    const birthScale = 0.68 + 0.32 * t;
                    const birthSpacing = Math.max(PERIMETER_SPACING_FLOOR_MM * 0.68, spacing * birthScale);
                    if (birthSpacing < localSpacing) {
                        localSpacing = birthSpacing;
                    }
                }
            }

            const steps = Math.max(1, Math.round(chainLen / localSpacing));
            const stepDist = chainLen / steps;
            const localMinDistSq = (localSpacing * 0.48) ** 2;

            const firstStep = hasPins ? 1 : 0;
            let walkIdx = 0;
            let walkStart = 0;
            let walkEnd = segLens[0] ?? 0;

            for (let s = firstStep; s < steps; s++) {
                const targetDist = s * stepDist;
                while (targetDist > walkEnd + 1e-9 && walkIdx + 1 < segIndices.length) {
                    walkIdx++;
                    walkStart = walkEnd;
                    walkEnd += segLens[walkIdx];
                }
                const vi = segIndices[walkIdx];
                const a = loop[vi];
                const b = loop[(vi + 1) % n];
                const segLen = segLens[walkIdx];
                const t = segLen > 1e-9 ? Math.min(1, Math.max(0, (targetDist - walkStart) / segLen)) : 0;
                const x = a[0] + (b[0] - a[0]) * t;
                const y = a[1] + (b[1] - a[1]) * t;
                const surf = surfaceAt(x, y);
                if (surf) {
                    tryPush({ x, y, z: surf.z, faceIndex: surf.faceIndex }, localMinDistSq);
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
export const STEEP_FLAT_FULL_SPARSE_ANGLE_DEG = 62;
export const STEEP_FLAT_ANCHOR_BAND_MIN_ANGLE_DEG = 58;
export const STEEP_FLAT_LARGE_AREA_START_MM2 = 400;
export const STEEP_FLAT_LARGE_AREA_FULL_MM2 = 1500;
export const STEEP_FLAT_LARGE_AREA_MAX_MULT = 1.35;
export const STEEP_FLAT_FULL_HEIGHT_AREA_MM2 = 600;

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
export function steepFlatSpacingMultiplier(
    island: { steepFlat?: boolean; overhangAngleDeg?: number; areaMm2?: number },
    baseSpacingMm: number,
    partThicknessMm = 0,
): number {
    if (!island.steepFlat) return 1;
    let angleSparse = STEEP_FLAT_SPACING_MULTIPLIER;
    if (island.overhangAngleDeg !== undefined && Number.isFinite(island.overhangAngleDeg)) {
        const t = Math.min(
            1,
            Math.max(
                0,
                (island.overhangAngleDeg - OVERHANG_SELF_SUPPORT_ANGLE_DEG)
                    / (STEEP_FLAT_FULL_SPARSE_ANGLE_DEG - OVERHANG_SELF_SUPPORT_ANGLE_DEG),
            ),
        );
        angleSparse = 1 + (STEEP_FLAT_SPACING_MULTIPLIER - 1) * t;
    }
    let areaCap = STEEP_FLAT_SPACING_MULTIPLIER;
    if (
        island.areaMm2 !== undefined
        && Number.isFinite(island.areaMm2)
        && island.areaMm2 > STEEP_FLAT_LARGE_AREA_START_MM2
    ) {
        const aT = Math.min(
            1,
            (island.areaMm2 - STEEP_FLAT_LARGE_AREA_START_MM2)
                / (STEEP_FLAT_LARGE_AREA_FULL_MM2 - STEEP_FLAT_LARGE_AREA_START_MM2),
        );
        areaCap = STEEP_FLAT_SPACING_MULTIPLIER
            - (STEEP_FLAT_SPACING_MULTIPLIER - STEEP_FLAT_LARGE_AREA_MAX_MULT) * aT;
    }
    const sparse = Math.min(angleSparse, areaCap);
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
    island: { steepFlat?: boolean; baseZ: number; maxZ?: number; overhangAngleDeg?: number; areaMm2?: number },
    slenderPart = false,
): number {
    if (!island.steepFlat || slenderPart) return Infinity;
    if (
        island.overhangAngleDeg !== undefined
        && Number.isFinite(island.overhangAngleDeg)
        && island.overhangAngleDeg < STEEP_FLAT_ANCHOR_BAND_MIN_ANGLE_DEG
    ) {
        return Infinity;
    }
    if (
        island.areaMm2 !== undefined
        && Number.isFinite(island.areaMm2)
        && island.areaMm2 >= STEEP_FLAT_FULL_HEIGHT_AREA_MM2
    ) {
        return Infinity;
    }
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
): boolean {
    if (island.source !== 'overhang') return false;
    if ((island.areaMm2 ?? 0) >= settings.gridAreaThresholdMm2) return true;

    const voxels = island.contactVoxels;
    const bounds = voxels ? footprintBounds(voxels) : null;
    if (!bounds) return false;
    const { minX, minY, maxX, maxY } = bounds;
    const major = Math.max(maxX - minX, maxY - minY);
    if (!island.interior
        && !island.steepFlat
        && settings.gridAreaThresholdMm2 <= 25
        && (island.contact.z - modelMinZ) <= baseWindowMm
        && ((island.maxZ ?? island.contact.z) - modelMinZ) <= baseWindowMm * 1.5
        && voxels !== undefined && voxels.count > 1
        && ((island.areaMm2 ?? 0) >= 2.0 || major >= 2.0)) {
        return true;
    }
    if (!island.interior
        && !island.steepFlat
        && (island.overhangAngleDeg ?? 0) <= 45
        && voxels !== undefined && voxels.count > 1
        && (
            (island.areaMm2 ?? 0) >= Math.max(2.5, settings.gridAreaThresholdMm2 * 0.5)
            || major >= Math.max(2.5, 1.1 * Math.sqrt(Math.max(0, settings.gridAreaThresholdMm2)))
        )) {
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

/** Detect dominant straight-edge angle in [0, pi/2) for rotated planar faces. */
function detectDominantGridAngleRad(loops: Array<Array<[number, number, number]>>): number {
    const halfPi = Math.PI * 0.5;
    const bins = new Float64Array(90);
    let totalLen = 0;

    for (const loop of loops) {
        const n = loop.length;
        if (n < 2) continue;
        for (let i = 0; i < n; i++) {
            const a = loop[i];
            const b = loop[(i + 1) % n];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const len = Math.hypot(dx, dy);
            totalLen += len;
            if (len < 1.5) continue;
            const raw = Math.atan2(dy, dx);
            const ang = ((raw % halfPi) + halfPi) % halfPi;
            const bin = Math.floor((ang / halfPi) * 90) % 90;
            bins[bin] += len;
        }
    }

    if (totalLen <= 0) return 0;
    let bestBin = 0;
    let bestSum = -1;
    for (let b = 0; b < 90; b++) {
        const sum = bins[(b + 89) % 90] + bins[b] + bins[(b + 1) % 90];
        if (sum > bestSum) {
            bestSum = sum;
            bestBin = b;
        }
    }
    if (bestSum < 8.0 || bestSum / totalLen < 0.35) return 0;

    let sumSin = 0;
    let sumCos = 0;
    for (const off of [-1, 0, 1]) {
        const b = (bestBin + off + 90) % 90;
        const w = bins[b];
        if (w <= 0) continue;
        const ang4 = (((b + 0.5) / 90) * halfPi) * 4;
        sumSin += Math.sin(ang4) * w;
        sumCos += Math.cos(ang4) * w;
    }
    const meanRaw = Math.atan2(sumSin, sumCos) * 0.25;
    const meanAng = ((meanRaw % halfPi) + halfPi) % halfPi;
    const snapTol = (0.5 * Math.PI) / 180;
    if (meanAng <= snapTol || halfPi - meanAng <= snapTol) return 0;
    return meanAng;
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
): CandidatePoint[] {
    const baseSpacing = Math.sqrt(Math.max(settings.areaPerSupportMm2, 0.5));
    if (baseSpacing <= 0) return [];

    const bandTipDia = activeSizingBand(settings).tipContactDiameterMm;
    const placementPolicy = resolveIslandPlacementPolicy({ ...settings, tipContactDiameterMm: bandTipDia });
    const targetInsetMm = computePerimeterInsetMm(bandTipDia);
    const extraLoopInsetMm = Math.max(0, targetInsetMm - SCAN_PERIMETER_BASE_INSET_MM);
    const effective = resolveEffectiveAutoNormalSynthesis(settings);
    const synthesisOpts = buildPlacementNormalSynthesisOptions(effective.mode, bandTipDia);

    const meshZ = (modelMinZ === undefined || baseWindowMm === undefined)
        ? meshWorldZBounds(mesh)
        : null;
    const resolvedMinZ = modelMinZ ?? meshZ!.minZ;
    const resolvedWindowMm = baseWindowMm ?? baseOverhangWindowMm(meshZ!.heightMm);

    let nativeFallbackSummary: { nativeCandidates: CandidatePoint[] } | null = null;
    if (mesh && !(worldGrid?.enabled && (worldGrid.spacingMm ?? 0) > 0)) {
        const nativeRequest: NativeGenerateGridCandidatesRequest = {
            islands: overhangIslands,
            pinnedIslands: pinnedIslands ?? [],
            microAttractors: microAttractors ?? [],
            areaPerSupportMm2: settings.areaPerSupportMm2,
            gridAreaThresholdMm2: settings.gridAreaThresholdMm2,
            overhangSelfSupportAngleDeg: settings.overhangSelfSupportAngleDeg ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG,
            flatDensityBoost: settings.flatDensityBoost ?? GRID_SPACING_MIN_FACTOR,
            slopeRelaxFactor: settings.slopeRelaxFactor ?? GRID_SPACING_MAX_FACTOR,
            suctionAreaExponent: settings.suctionAreaExponent ?? 0,
            tipInfluenceRadiusMm: settings.tipInfluenceRadiusMm,
            bandTipDiameterMm: bandTipDia,
            supportAllIslands: placementPolicy.supportAllIslands,
            suppressTrivialOverhangLedges: placementPolicy.suppressTrivialOverhangLedges,
            sOverhang: placementPolicy.sOverhang,
            layerHeightMm: placementPolicy.layerHeightMm,
            resinModulusMpa: placementPolicy.resinModulusMpa,
            slenderPart,
            partThicknessMm,
            modelMinZ: resolvedMinZ,
            baseWindowMm: resolvedWindowMm,
            claimedMicroIds: claimedMicroIds ?? new Set<string>(),
            blockedTriangleIndices: modelId ? [...getSupportBlockedTriangles(modelId)] : [],
            synthesisMode: synthesisOpts?.mode ?? 'raw',
            synthesisContactRadiusMm: synthesisOpts?.contactRadiusMm ?? bandTipDia * 0.5,
            extraLoopInsetMm,
            ...(synthesisOpts?.sampleRadiusScale !== undefined
                ? { synthesisSampleRadiusScale: synthesisOpts.sampleRadiusScale }
                : {}),
            ...(synthesisOpts?.flatThresholdDeg !== undefined
                ? { synthesisFlatThresholdDeg: synthesisOpts.flatThresholdDeg }
                : {}),
            ...(synthesisOpts?.creaseThresholdDeg !== undefined
                ? { synthesisCreaseThresholdDeg: synthesisOpts.creaseThresholdDeg }
                : {}),
            ...(synthesisOpts?.deadbandScale !== undefined
                ? { synthesisDeadbandScale: synthesisOpts.deadbandScale }
                : {}),
        };
        const nativeGrid = generateGridCandidatesNative(mesh, nativeRequest);
        if (nativeGrid) {
            const nativeCandidates = nativeGrid.candidates as unknown as CandidatePoint[];
            if (overhangIslands.length >= 4 && nativeCandidates.length <= overhangIslands.length) {
                nativeFallbackSummary = { nativeCandidates };
            } else {
                if (claimedMicroIds) {
                    for (const id of nativeGrid.claimedMicroIds) claimedMicroIds.add(id);
                }
                applyContactTipCaps(nativeCandidates, mesh, settings.tipContactMarginScale, settings);
                return nativeCandidates;
            }
        }
    }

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

    for (const island of overhangIslands) {
        if (!shouldUseDensityGrid(island, settings, resolvedMinZ, resolvedWindowMm)) continue;
        const baseSpacing = computeRegionSpacing(island, settings);
        // An internal ceiling is bridged to the cavity floor, not carried to
        // the plate; the short strut needs far fewer contacts, capped at 5.4 mm
        // so shallow hollow ceilings do not sag under coarse Light settings.
        let spacing = baseSpacing
            * steepFlatSpacingMultiplier(island, baseSpacing, partThicknessMm)
            * (island.interior ? INTERIOR_CAVITY_SPACING_SCALE : 1);
        if (island.interior && !island.steepFlat) {
            spacing = Math.min(spacing, 5.4);
        }
        const nearPlateFlat = !island.interior
            && !island.steepFlat
            && (island.contact.z - resolvedMinZ) <= resolvedWindowMm
            && ((island.maxZ ?? island.contact.z) - resolvedMinZ) <= resolvedWindowMm * 1.5;
        const isCompactNearPlate = nearPlateFlat && (island.areaMm2 ?? 0) <= 64;
        if (isCompactNearPlate) {
            spacing = Math.max(1.8, Math.min(spacing * 0.9, 2.4));
        } else if (
            !island.interior
            && !island.steepFlat
            && (island.overhangAngleDeg ?? 0) <= 35
            && (island.areaMm2 ?? 0) <= 25
        ) {
            const shallowCompactCap = 2.2 * Math.sqrt(Math.max(settings.areaPerSupportMm2, 0.5) / 10);
            spacing = Math.max(1.5, Math.min(spacing, shallowCompactCap));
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

        // Candidate-cap guard: on overflow, fall back to the angle-only
        // spacing, then subsample evenly — never silently denser than the cap.
        const width = maxX - minX;
        const height = maxY - minY;
        const minDim = Math.min(width, height);
        const inset = minDim < 1.0 ? Math.min(targetInsetMm, 0.25 * minDim) : PERIMETER_CONTACT_INSET_MM;
        const spanX = Math.max(0.5, width - 2 * inset);
        const spanY = Math.max(0.5, height - 2 * inset);
        const stride = 1;
        let nx: number;
        let ny: number;
        const estimate = (Math.floor(spanX / spacing) + 2) * (Math.floor(spanY / spacing) + 2);
        if (estimate > MAX_GRID_CANDIDATES_PER_REGION) {
            const fallbackBaseSpacing = computeRegionSpacing(island, { ...settings, suctionAreaExponent: 0 });
            const fallbackSpacing = fallbackBaseSpacing
                * steepFlatSpacingMultiplier(island, fallbackBaseSpacing, partThicknessMm)
                * (island.interior ? INTERIOR_CAVITY_SPACING_SCALE : 1);
            spacing = fallbackSpacing;
            nx = Math.max(1, Math.round(spanX / spacing));
            ny = Math.max(1, Math.round(spanY / spacing));
            const baseEstimate = (Math.floor(spanX / fallbackSpacing) + 2) * (Math.floor(spanY / fallbackSpacing) + 2);
            if (baseEstimate > MAX_GRID_CANDIDATES_PER_REGION) {
                spacing = fallbackSpacing * Math.sqrt(baseEstimate / MAX_GRID_CANDIDATES_PER_REGION);
                nx = Math.max(1, Math.round(spanX / spacing));
                ny = Math.max(1, Math.round(spanY / spacing));
                let hexNy = Math.max(1, Math.round(spanY / (spacing * Math.sqrt(3) / 2)));
                while ((nx + 1) * (Math.max(ny, hexNy) + 1) > MAX_GRID_CANDIDATES_PER_REGION) {
                    spacing *= 1.04;
                    nx = Math.max(1, Math.round(spanX / spacing));
                    ny = Math.max(1, Math.round(spanY / spacing));
                    hexNy = Math.max(1, Math.round(spanY / (spacing * Math.sqrt(3) / 2)));
                }
            }
        } else {
            nx = Math.max(1, Math.round(spanX / spacing));
            ny = Math.max(1, Math.round(spanY / spacing));
        }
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
        const ringSpacing = Math.max(ringFloor, spacing * PERIMETER_RING_FACTOR) * stride;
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

        // Birth-zone rapid early-layer XY expansion detector (regions >= 6 mm²).
        let birthZoneActive = false;
        const isBottomRoot = (island.baseZ - resolvedMinZ) <= ANCHOR_HEIGHT_THRESHOLD_MM;
        const rootTipDiaMm = round(bandTipDia * ISLAND_ROOT_TIP_SCALE, 3);
        const birthContourPixels: Array<{ x: number; y: number; z: number }> = [];
        const birthContourFallback: Array<{ x: number; y: number; z: number }> = [];
        if ((island.areaMm2 ?? 0) >= OVERHANG_GRID_MIN_AREA_MM2 && (!island.steepFlat || (island.overhangAngleDeg ?? 90) <= LEADING_EDGE_TILT_MAX_ANGLE_DEG) && voxels.count > 0) {
            let bMinX = Infinity;
            let bMaxX = -Infinity;
            let bMinY = Infinity;
            let bMaxY = -Infinity;
            let birthCount = 0;
            for (let i = 0; i < voxels.count; i++) {
                const vz = footprintZ(voxels, i) ?? island.baseZ;
                const dz = vz - island.baseZ;
                if (dz <= 0.08 || dz > 1.25) continue;
                const vx = footprintX(voxels, i);
                const vy = footprintY(voxels, i);
                if (dz <= 0.60) {
                    birthCount++;
                    if (vx < bMinX) bMinX = vx;
                    if (vx > bMaxX) bMaxX = vx;
                    if (vy < bMinY) bMinY = vy;
                    if (vy > bMaxY) bMaxY = vy;
                }
                if (dz >= 0.15 && dz <= 0.55) {
                    birthContourPixels.push({ x: vx, y: vy, z: vz });
                } else if (dz > 0.55 && dz <= 0.95) {
                    birthContourFallback.push({ x: vx, y: vy, z: vz });
                }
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
            kind: 'grid' | 'fill',
            faceIndex?: number | null,
            priority = 0,
            forceRootTip = false,
        ) => {
            let emitX = x;
            let emitY = y;
            let emitZ = z;
            let emitFaceIndex = faceIndex;
            let snappedMicroIslandId: string | undefined;

            const lockedPrimary = useWorldLattice && (priority === 2 || isPrimaryWorldNode(x, y));
            if (!lockedPrimary && sortedMicroAttractors.length > 0 && z <= anchorBandTop) {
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
            const isRootZoneContact = forceRootTip || (birthZoneActive && (emitZ - island.baseZ) <= ISLAND_ROOT_ZONE_MM);
            emittedForRegion++;
            candidates.push({
                id: `${kind}-${island.id}-${emitX.toFixed(2)}-${emitY.toFixed(2)}`,
                tipPos: { x: emitX, y: emitY, z: emitZ },
                tipNormal,
                surfaceNormal: { x: rawSurfaceNormal.x, y: rawSurfaceNormal.y, z: rawSurfaceNormal.z },
                ...(synthesisRegime ? { synthesisRegime } : {}),
                ...(mesh && emitFaceIndex != null ? { preResolved: true } : {}),
                ...(snappedMicroIslandId ? { snappedMicroIslandId } : {}),
                ...(isRootZoneContact ? { tipDiameterMm: rootTipDiaMm } : {}),
                modelId: '',
                source: 'overhang',
                islandAreaMm2: settings.areaPerSupportMm2,
                zHeight: emitZ,
                priority,
                gridPoint: true,
                interior: island.interior,
                nearBase: (isCompactNearPlate && (emitZ - resolvedMinZ) <= resolvedWindowMm) || undefined,
            });
            regionEmittedXY.push({ x: emitX, y: emitY });
        };

        const majorDim = Math.max(width, height);
        const narrowRibMode = minDim >= 0.6
            && minDim < Math.min(2.6, ringSpacing * 0.9)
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
        if (!centerlineUsed && useWorldLattice) {
            let sSub: number;
            if (spacing <= sGrid) {
                let nSub = Math.max(1, Math.ceil(sGrid / spacing));
                while (
                    nSub > 1
                    && (Math.floor(spanX / (sGrid / nSub)) + 2) * (Math.floor(spanY / (sGrid / nSub)) + 2) > MAX_GRID_CANDIDATES_PER_REGION
                ) {
                    nSub -= 1;
                }
                if (
                    nSub === 1
                    && (Math.floor(spanX / sGrid) + 2) * (Math.floor(spanY / sGrid) + 2) > MAX_GRID_CANDIDATES_PER_REGION
                ) {
                    let kStride = 2;
                    while ((Math.floor(spanX / (sGrid * kStride)) + 2) * (Math.floor(spanY / (sGrid * kStride)) + 2) > MAX_GRID_CANDIDATES_PER_REGION) {
                        kStride += 1;
                    }
                    sSub = sGrid * kStride;
                } else {
                    sSub = sGrid / nSub;
                }
            } else {
                let kStride = Math.max(1, Math.round(spacing / sGrid));
                while ((Math.floor(spanX / (sGrid * kStride)) + 2) * (Math.floor(spanY / (sGrid * kStride)) + 2) > MAX_GRID_CANDIDATES_PER_REGION) {
                    kStride += 1;
                }
                sSub = sGrid * kStride;
            }

            const emittedLattice: Array<{ x: number; y: number }> = [];

            if (!isSliver) {
                const kxMin = Math.ceil((minX + inset - 1e-6) / sSub);
                const kxMax = Math.floor((maxX - inset + 1e-6) / sSub);
                const kyMin = Math.ceil((minY + inset - 1e-6) / sSub);
                const kyMax = Math.floor((maxY - inset + 1e-6) / sSub);
                for (let kx = kxMin; kx <= kxMax; kx++) {
                    const x = kx * sSub;
                    for (let ky = kyMin; ky <= kyMax; ky++) {
                        const y = ky * sSub;
                        const s = surfaceAt(x, y);
                        if (s && !isNearPinnedAnchor(x, y, s.z)) {
                            emittedLattice.push({ x, y });
                            emitPoint(x, y, s.z, 'grid', s.faceIndex, isPrimaryWorldNode(x, y) ? 2 : 1);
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
                        emittedLattice.push({ x: nx0, y: ny0 });
                        emitPoint(nx0, ny0, s0.z, 'grid', s0.faceIndex, 2);
                    } else if (Math.min(width, height) < 2.5 * sGrid) {
                        const sc = surfaceAt(cx, cy);
                        if (sc && !isNearPinnedAnchor(cx, cy, sc.z)) {
                            emittedLattice.push({ x: cx, y: cy });
                            emitPoint(cx, cy, sc.z, 'grid', sc.faceIndex, 1);
                        }
                    }
                }
            }

            const latticeExclusionSq = (0.45 * Math.min(ringSpacing, sSub)) ** 2;
            const isNearEmittedLattice = (x: number, y: number): boolean => {
                for (const lp of emittedLattice) {
                    const dx = x - lp.x;
                    const dy = y - lp.y;
                    if (dx * dx + dy * dy <= latticeExclusionSq) return true;
                }
                return false;
            };

            if (hasPolygonLoops) {
                const boundary = sampleBoundary2D(
                    insetPolygonLoops2D(island.perimeterLoops, extraLoopInsetMm),
                    ringSpacing,
                    surfaceAt,
                    { tiltEnabled: (island.overhangAngleDeg ?? 0) <= LEADING_EDGE_TILT_MAX_ANGLE_DEG },
                ) ?? [];
                for (const b of boundary) {
                    if (isNearEmittedLattice(b.x, b.y) || isNearPinnedAnchor(b.x, b.y, b.z)) continue;
                    emitPoint(b.x, b.y, b.z, 'fill', b.faceIndex ?? null, 0);
                }
            } else {
                const boundary: Array<{ x: number; y: number; z: number; faceIndex?: number }> = buildBoundaryPoints(
                    eroded.count > 0 ? eroded : voxels,
                    ringSpacing,
                    minZ,
                );
                for (const b of boundary) {
                    if (isNearEmittedLattice(b.x, b.y)) continue;
                    const sampled = surfaceAt(b.x, b.y);
                    if (!sampled || isNearPinnedAnchor(b.x, b.y, sampled.z)) continue;
                    emitPoint(b.x, b.y, sampled.z, 'fill', sampled.faceIndex ?? b.faceIndex ?? null, 0);
                }
            }
        } else if (!centerlineUsed && hasPolygonLoops) {
            // Perimeter-first + hexagonal interior infill on real mesh boundaries:
            // emit the corner-pinned, leading-edge-graded boundary ring first so
            // infill never eats edge supports, then pack interior with staggered hex cells.
            const ringPoints: Array<{ x: number; y: number; z: number }> = [];
            const boundary = sampleBoundary2D(
                insetPolygonLoops2D(island.perimeterLoops, extraLoopInsetMm),
                ringSpacing,
                surfaceAt,
                {
                    tiltEnabled: (island.overhangAngleDeg ?? 0) <= LEADING_EDGE_TILT_MAX_ANGLE_DEG,
                    birthZoneBaseZ: birthZoneActive ? island.baseZ : undefined,
                },
            ) ?? [];
            for (const b of boundary) {
                if (isNearPinnedAnchor(b.x, b.y, b.z)) continue;
                ringPoints.push({ x: b.x, y: b.y, z: b.z });
                emitPoint(b.x, b.y, b.z, 'fill', b.faceIndex ?? null);
            }

            if (!isSliver && Math.min(width, height) >= spacing) {
                const hexRowTarget = spacing * Math.sqrt(3) * 0.5;
                const centerX = (minX + maxX) * 0.5;
                const centerY = (minY + maxY) * 0.5;
                const ringExclusionSq = (ringSpacing * 0.50) ** 2;
                const gridAngleRad = detectDominantGridAngleRad(island.perimeterLoops!);

                const isNearRing = (x: number, y: number): boolean => {
                    for (const rp of ringPoints) {
                        const dx = x - rp.x;
                        const dy = y - rp.y;
                        if (dx * dx + dy * dy <= ringExclusionSq) return true;
                    }
                    return false;
                };

                const regionZSpan = Math.max(0, (island.maxZ ?? minZ) - minZ);
                const zGradeActive = !useWorldLattice && !island.interior && regionZSpan >= 4.0 && (island.overhangAngleDeg ?? 0) >= 15;
                const leadBandTopZ = minZ + Math.min(6.0, regionZSpan * 0.18);
                const rawInfill: Array<{ x: number; y: number; z: number; faceIndex?: number | null }> = [];
                const pushInfill = (x: number, y: number, z: number, faceIndex?: number | null) => {
                    if (zGradeActive) {
                        rawInfill.push({ x, y, z, faceIndex });
                    } else {
                        emitPoint(x, y, z, 'grid', faceIndex);
                        emittedInfill++;
                    }
                };

                let emittedInfill = 0;
                if (gridAngleRad !== 0) {
                    const cosA = Math.cos(gridAngleRad);
                    const sinA = Math.sin(gridAngleRad);
                    let uMin = Infinity;
                    let uMax = -Infinity;
                    let vMin = Infinity;
                    let vMax = -Infinity;
                    for (const loop of island.perimeterLoops!) {
                        for (let i = 0; i < loop.length; i++) {
                            const dx = loop[i][0] - centerX;
                            const dy = loop[i][1] - centerY;
                            const u = dx * cosA + dy * sinA;
                            const v = -dx * sinA + dy * cosA;
                            if (u < uMin) uMin = u;
                            if (u > uMax) uMax = u;
                            if (v < vMin) vMin = v;
                            if (v > vMax) vMax = v;
                        }
                    }
                    const uDim = uMax - uMin;
                    const vDim = vMax - vMin;
                    if (Math.min(uDim, vDim) >= spacing) {
                        const spanU = Math.max(0.5, uDim - 2 * inset);
                        const spanV = Math.max(0.5, vDim - 2 * inset);
                        const nu = Math.max(1, Math.round(spanU / spacing));
                        const nv = Math.max(1, Math.round(spanV / hexRowTarget));
                        const stepU = (spanU / nu) * stride;
                        const stepV = (spanV / nv) * stride;
                        const uCenter = (uMin + uMax) * 0.5;
                        const vCenter = (vMin + vMax) * 0.5;
                        const uLo = uMin + inset - 1e-6;
                        const uHi = uMax - inset + 1e-6;
                        const vLo = vMin + inset - 1e-6;
                        const vHi = vMax - inset + 1e-6;
                        const maxRj = stepV > 1e-6 ? Math.floor((0.5 * spanV + 1e-6) / stepV) : 0;
                        const maxRi = stepU > 1e-6 ? Math.floor((0.5 * spanU + 1e-6) / stepU) : 0;
                        for (let rj = -maxRj; rj <= maxRj; rj++) {
                            const v = vCenter + rj * stepV;
                            if (v < vLo || v > vHi) continue;
                            const oddRow = (Math.abs(rj) % 2) === 1;
                            const iStart = oddRow ? -maxRi - 1 : -maxRi;
                            for (let ri = iStart; ri <= maxRi; ri++) {
                                const u = uCenter + (oddRow ? (ri + 0.5) * stepU : ri * stepU);
                                if (u < uLo || u > uHi) continue;
                                const x = centerX + u * cosA - v * sinA;
                                const y = centerY + u * sinA + v * cosA;
                                if (isNearRing(x, y)) continue;
                                const s = surfaceAt(x, y);
                                if (s && !isNearPinnedAnchor(x, y, s.z)) {
                                    pushInfill(x, y, s.z, s.faceIndex);
                                }
                                if (zGradeActive && s && s.z <= leadBandTopZ) {
                                    const um = u + 0.5 * stepU;
                                    const vm = v + 0.5 * stepV;
                                    if (um >= uLo && um <= uHi && vm >= vLo && vm <= vHi) {
                                        const mx = centerX + um * cosA - vm * sinA;
                                        const my = centerY + um * sinA + vm * cosA;
                                        if (!isNearRing(mx, my)) {
                                            const sm = surfaceAt(mx, my);
                                            if (sm && sm.z <= leadBandTopZ && !isNearPinnedAnchor(mx, my, sm.z)) {
                                                pushInfill(mx, my, sm.z, sm.faceIndex);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    const nyHex = Math.max(1, Math.round(spanY / hexRowTarget));
                    const hexRowStep = spanY / nyHex;
                    const stepY = hexRowStep * stride;
                    const stepX = spacingX * stride;
                    const xLo = minX + inset - 1e-6;
                    const xHi = maxX - inset + 1e-6;
                    const yLo = minY + inset - 1e-6;
                    const yHi = maxY - inset + 1e-6;
                    const maxRj = stepY > 1e-6 ? Math.floor((0.5 * spanY + 1e-6) / stepY) : 0;
                    const maxRi = stepX > 1e-6 ? Math.floor((0.5 * spanX + 1e-6) / stepX) : 0;
                    for (let rj = -maxRj; rj <= maxRj; rj++) {
                        const y = centerY + rj * stepY;
                        if (y < yLo || y > yHi) continue;
                        const oddRow = (Math.abs(rj) % 2) === 1;
                        const iStart = oddRow ? -maxRi - 1 : -maxRi;
                        for (let ri = iStart; ri <= maxRi; ri++) {
                            const x = centerX + (oddRow ? (ri + 0.5) * stepX : ri * stepX);
                            if (x < xLo || x > xHi) continue;
                            if (isNearRing(x, y)) continue;
                            const s = surfaceAt(x, y);
                            if (s && !isNearPinnedAnchor(x, y, s.z)) {
                                pushInfill(x, y, s.z, s.faceIndex);
                            }
                            if (zGradeActive && s && s.z <= leadBandTopZ) {
                                const mx = x + 0.5 * stepX;
                                const my = y + 0.5 * stepY;
                                if (mx >= xLo && mx <= xHi && my >= yLo && my <= yHi && !isNearRing(mx, my)) {
                                    const sm = surfaceAt(mx, my);
                                    if (sm && sm.z <= leadBandTopZ && !isNearPinnedAnchor(mx, my, sm.z)) {
                                        pushInfill(mx, my, sm.z, sm.faceIndex);
                                    }
                                }
                            }
                        }
                    }
                }
                if (zGradeActive && rawInfill.length > 0) {
                    rawInfill.sort((a, b) => a.z - b.z || a.x - b.x || a.y - b.y);
                    const accepted: Array<{ x: number; y: number }> = [];
                    const leadMinDistSq = Math.max(GRID_SPACING_FLOOR_MM, spacing * 0.68) ** 2;
                    for (const pt of rawInfill) {
                        if (accepted.length >= MAX_GRID_CANDIDATES_PER_REGION) break;
                        const minDistSq = pt.z <= leadBandTopZ
                            ? leadMinDistSq
                            : (spacing * zGradedInfillSpacingMultiplier((pt.z - minZ) / regionZSpan) * 0.90) ** 2;
                        let tooClose = false;
                        for (const q of accepted) {
                            const dx = pt.x - q.x;
                            const dy = pt.y - q.y;
                            if (dx * dx + dy * dy < minDistSq) {
                                tooClose = true;
                                break;
                            }
                        }
                        if (tooClose) continue;
                        accepted.push({ x: pt.x, y: pt.y });
                        emitPoint(pt.x, pt.y, pt.z, 'grid', pt.faceIndex);
                        emittedInfill++;
                    }
                }
                if (emittedInfill === 0) {
                    const cx = minX + inset + 0.5 * spanX;
                    const cy = minY + inset + 0.5 * spanY;
                    const centerExclusionSq = (ringSpacing * 0.55) ** 2;
                    let nearRing = false;
                    for (const rp of ringPoints) {
                        const dx = cx - rp.x;
                        const dy = cy - rp.y;
                        if (dx * dx + dy * dy <= centerExclusionSq) {
                            nearRing = true;
                            break;
                        }
                    }
                    if (!nearRing) {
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
                for (let i = 0; i <= nx; i += stride) {
                    for (let j = 0; j <= ny; j += stride) {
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

        if (birthZoneActive) {
            const contourPool = birthContourPixels.length > 0
                ? [...birthContourPixels, ...birthContourFallback]
                : birthContourFallback;
            if (contourPool.length > 0) {
                let cMinX = Infinity;
                let cMaxX = -Infinity;
                let cMinY = Infinity;
                let cMaxY = -Infinity;
                for (const p of contourPool) {
                    if (p.x < cMinX) cMinX = p.x;
                    if (p.x > cMaxX) cMaxX = p.x;
                    if (p.y < cMinY) cMinY = p.y;
                    if (p.y > cMaxY) cMaxY = p.y;
                }
                const sortByY = (cMaxY - cMinY) >= (cMaxX - cMinX);
                contourPool.sort((a, b) =>
                    (a.z - b.z)
                    || (sortByY ? a.y - b.y || a.x - b.x : a.x - b.x || a.y - b.y),
                );
                const minDistMm = isBottomRoot
                    ? Math.max(0.95, 0.45 * spacing)
                    : Math.max(1.15, 0.55 * spacing);
                const minDistSq = minDistMm * minDistMm;
                const maxContour = isBottomRoot ? 12 : 8;
                let contourEmitted = 0;
                for (const p of contourPool) {
                    if (contourEmitted >= maxContour) break;
                    let covered = false;
                    for (const existing of regionEmittedXY) {
                        const dx = p.x - existing.x;
                        const dy = p.y - existing.y;
                        if (dx * dx + dy * dy < minDistSq) {
                            covered = true;
                            break;
                        }
                    }
                    if (covered) continue;
                    const s = surfaceAt(p.x, p.y);
                    if (!s || isNearPinnedAnchor(p.x, p.y, s.z)) continue;
                    emitPoint(p.x, p.y, s.z, 'fill', s.faceIndex, 0, true);
                    contourEmitted++;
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

    if (nativeFallbackSummary && candidates.length > nativeFallbackSummary.nativeCandidates.length) {
        const countByIsland = (list: CandidatePoint[]): Map<string, number> => {
            const counts = new Map<string, number>();
            for (const c of list) {
                const m = /^(?:grid|fill)-([^-]+)-/.exec(c.id);
                if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
            }
            return counts;
        };
        const nativeCounts = countByIsland(nativeFallbackSummary.nativeCandidates);
        const jsCounts = countByIsland(candidates);
        const sample: Array<Record<string, unknown>> = [];
        for (const island of overhangIslands) {
            const nativeCount = nativeCounts.get(island.id) ?? 0;
            const jsCount = jsCounts.get(island.id) ?? 0;
            if (jsCount > nativeCount) {
                sample.push({
                    id: island.id,
                    interior: Boolean(island.interior),
                    areaMm2: island.areaMm2 ?? 0,
                    triIds: island.triangleIds?.length ?? 0,
                    loops: island.perimeterLoops?.length ?? 0,
                    voxels: island.contactVoxels?.count ?? 0,
                    nativeCount,
                    jsCount,
                });
                if (sample.length >= 3) break;
            }
        }
        console.warn('[AutoSupport] native grid_candidates under-emitted', {
            eligible: overhangIslands.length,
            native: nativeFallbackSummary.nativeCandidates.length,
            js: candidates.length,
            sample,
        });
    }

    // Cap every lattice/ring contact by the local free width at its contact,
    // the same pass the island path runs: a tip must fit the feature it lands
    // on, and the lattice used to take the full band contact whatever it hit.
    applyContactTipCaps(candidates, mesh, settings.tipContactMarginScale, settings);
    return candidates;
}
