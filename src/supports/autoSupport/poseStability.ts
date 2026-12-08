/**
 * Pose stability, for the orientation advisor.
 *
 * The advisor ranks candidate poses by the support contact they will demand.
 * It had no term for the question a pose actually fails on: can the part stand
 * on the plate at all? A cube auto-oriented onto a corner wins the contact-area
 * ranking and then needs a stabilization anchor at every edge — the exact pose
 * `computeStabilizationAnchors` exists to patch.
 *
 * This is the same model as `compute_stability_report`
 * (`src-tauri/src/overhang.rs`), which logs it for the *placed* pose: the
 * driving moment about a bearing-hull edge is `M_e = Σ A·(n_xy·u)·z`, the
 * gravity restoring moment is `ρg·V·d_e`, and the plate-adhesion restoring
 * moment is `σ·A_contact·d̄_e`. Both collapse to one constant each
 * (`margin = V·d_e/M_e` against a length `L* = p/(ρg)`, and
 * `adhesion_ratio = A_contact·d̄_e/M_e` against the dimensionless `p/σ`), so
 * this module reports the geometry and the constants stay in one place. The
 * advisor only needs the constant-free part: whether the pose has a bearing
 * polygon at all and whether the mass is over it.
 *
 * The two implementations are deliberately separate — the report is Rust, on
 * the posed mesh the scan already holds, and the advisor is a synchronous pure
 * function over triangle soup that must stay testable without IPC — and they
 * are pinned to the same closed-form fixtures on both sides (a flat 20 mm cube
 * reads `bearing 400 mm² over 4 edges, depth 10` in both).
 *
 * Rotation convention matches `measureBoundingBox` and `rotatedNz`: Rx(a) then
 * Ry(b), i.e. `y1 = y·ca − z·sa; z1 = y·sa + z·ca; x2 = x·cb + z1·sb;
 * z2 = −x·sb + z1·cb`.
 */

import * as THREE from 'three';

import { convexHull2d } from '@/supports/Rafts/Crenelated/geometry/convexHull2d';

/** Plate-contact band (mm) the bearing hull is measured over — the same band
 *  `computeStabilizationAnchors` and `compute_stability_report` use. */
const BEARING_BAND_MM = 2.0;
/** Band points are quantized to this XY cell before hulling, so a finely
 *  tessellated base costs one hull point per cell instead of per vertex. */
const BAND_CELL_MM = 0.5;
/** ...and so is the XY shadow, for the same reason. */
const SHADOW_CELL_MM = 0.5;
/** Below this enclosed volume there is no mass to restore anything. */
const MIN_VOLUME_MM3 = 1e-9;

export interface PlateAdhesionContact {
    x: number;
    y: number;
    areaMm2: number;
}

/** Maximum world-Z height (mm) above z=0 at which a model's bottom still has
 *  direct build-plate contact (S-A2). Auto-Lifted models sit at z = 5mm and
 *  transfer 100% of peel load through support tips, even when a raft is enabled. */
const MAX_DIRECT_PLATE_CONTACT_Z_MM = 0.10;

/** The plate's adhesion footprint as contact points for the rigid peel solve. */
export function plateContactsFromStability(
    stability: PoseStability | null | undefined,
    maxDirectContactZMm: number = MAX_DIRECT_PLATE_CONTACT_Z_MM,
): PlateAdhesionContact[] | undefined {
    const hull = stability?.bearingHull;
    if (!stability || !hull || hull.length === 0 || !(stability.bearingAreaMm2 > 0)) return undefined;
    if (stability.plateZMm > maxDirectContactZMm) return undefined;
    const areaMm2 = stability.bearingAreaMm2 / hull.length;
    return hull.map((point) => ({ x: point.x, y: point.y, areaMm2 }));
}

export interface PoseStability {
    /** World Z of the lowest point under this pose (mm). */
    plateZMm: number;
    volumeMm3: number;
    /** XY area of the bearing hull (mm²); 0 = no bearing polygon. */
    bearingAreaMm2: number;
    /** Convex bearing hull in world XY (mm), CCW; the plate contact points. */
    bearingHull?: Array<{ x: number; y: number }>;
    /** Hull edge count; 0 = a point or edge contact. */
    bearingEdges: number;
    /** How far the volume centroid sits inside the worst edge (mm). Negative
     *  means the mass is already outside the base — the pose cannot stand. */
    centroidDepthMm: number;
    /** The same for the bearing patch's own centroid (mm). Always positive. */
    contactDepthMm: number;
    /** Driving moment about the worst edge (mm³); 0 when nothing leans. */
    dragMomentMm3: number;
    /** Slow-drift bulk-damped driving moment about the worst edge (mm³). Equals `dragMomentMm3` on small models (`V <= 2500 mm³`) and thin horizontal cantilevers. */
    effectiveDragMomentMm3?: number;
    /** Unprojected scalar peel-drag moment `Σ A·|n_xy|·z` across all down-facing faces (mm³); matches Rust `StabilityReport.drag_moment_mm3`. */
    totalDragMomentMm3: number;
    /** Slow-drift bulk-damped unprojected peel-drag moment (mm³). */
    effectiveTotalDragMomentMm3?: number;
    /** Net world-space volume centroid (outer minus live cavity when provided). */
    worldCentroid?: { x: number; y: number; z: number };
    /** `V·d_e/M_e` (mm) — the gravity verdict's geometry. `Infinity` when the
     *  pose carries no lateral drag. */
    marginMm: number;
    /** `A_contact·d̄_e/M_e` (dimensionless) — the adhesion verdict's geometry. */
    adhesionRatio: number;
    /** Part height above the bearing plane (mm). */
    heightMm: number;
    /** How thick the part is on average: `volume / footprint` (mm). The spacing
     *  between anchoring contacts up a face is a beam span, and the sag between
     *  two of them goes as the span to the fourth power, so this is the length
     *  that spacing has to stay under. */
    thicknessMm: number;
    /** How many times taller the part is than thick: `height / thicknessMm`. A
     *  wall over `SLENDER_RATIO` sways under the peel's lateral load while it
     *  prints, which is a different failure from toppling and needs contact up
     *  its height rather than a band at the bottom. */
    slenderness: number;
    /** Height (mm, above the part's own base) of the TOP of the highest face
     *  that drags — not its centroid. The moment grows with height, so the
     *  load is at the top edge of that face and a brace only resists once it
     *  reaches there; `dragMomentMm3` alone cannot say how tall that is. */
    dragTopMm: number;
    /** Worst bearing edge, world XY (mm): a point on the edge line and its
     *  outward unit normal. The topple-risk evaluation measures solved peel
     *  moments about this line, so it needs the line, not just the azimuth. */
    worstEdgePoint?: { x: number; y: number };
    worstEdgeNormal?: { x: number; y: number };
    /** Azimuth of the worst edge's outward normal (deg, 0 = +X, 90 = +Y): the
     *  direction the drag pushes the part, i.e. the side the tipping edge is
     *  on. Braces belong on the opposite side — that is where the lever arm
     *  from the tipping edge is longest, and the face that pushes is the worst
     *  place to put them. */
    pushDirDeg: number;
    /** Down-facing area that lies in the contact band, split the way the
     *  advisor's cost splits its terms. This is the plate contact, so it is NOT
     *  an overhang: it needs no support. Charging it made the search prefer
     *  poses that balance on a corner — a corner-down cube's faces all sit
     *  above the self-support angle and scored 0, while the flat pose was
     *  charged its own base twice over, which is why a cube came back oriented
     *  onto a corner. */
    restingContact: RestingContact;
}

/** Down-facing area in the contact band, by the advisor's cost buckets. */
export interface RestingContact {
    overhangAreaMm2: number;
    cupAreaMm2: number;
    scarAreaMm2: number;
    blockedAreaMm2: number;
}

/** The advisor's per-triangle inputs, needed to split the resting contact the
 *  same way its cost does. Optional: without it the resting sums are zero and
 *  the caller keeps the raw areas. */
export interface SupportTerms {
    normals: Float64Array;
    areas: Float64Array;
    details: Float64Array;
    blocked: Set<number> | null;
    /** cos(self-support angle) — the advisor's `threshold`. */
    threshold: number;
    /** cos of the near-flat cutoff — the advisor's `CUP_FLAT_COS`. */
    cupCos: number;
}

const EMPTY_RESTING: RestingContact = {
    overhangAreaMm2: 0,
    cupAreaMm2: 0,
    scarAreaMm2: 0,
    blockedAreaMm2: 0,
};

/** Conservative `p/σ` for the adhesion verdict: treat a pose as needing
 *  anti-topple contact whenever it would lift below this, i.e. whenever it is
 *  even close to marginal. The report's ratio is computed from the model's own
 *  bearing patch, which is smaller than the printed contact whenever a raft is
 *  used, so the true ratio is larger and this errs toward bracing. Calibration
 *  will replace it. */
export const CONSERVATIVE_P_SIGMA = 0.05;

/** How many times taller than thick a part may be before it counts as slender.
 *  A wall past this sways under the peel's lateral load while it prints, which
 *  is a different failure from toppling: anchoring it needs contacts up its
 *  height, because a contact only stops the sway at its own height. Below the
 *  ratio, anchoring wants the low band instead, since a squat part's problem is
 *  rigid-body motion and low contacts are short, stiff and cheap. */
export const SLENDER_RATIO = 4;

/** Is this part tall enough that sway matters? */
export function isSlenderPart(s: {
    heightMm: number;
    volumeMm3: number;
    bearingAreaMm2: number;
}): boolean {
    if (!(s.bearingAreaMm2 > 0) || !(s.volumeMm3 > 0)) return false;
    return s.heightMm / (s.volumeMm3 / s.bearingAreaMm2) >= SLENDER_RATIO;
}

/**
 * A flat at least this big (mm², 3D) is worth anchoring a part with, whether or
 * not the pose needs rescuing today.
 *
 * A SIZE and not a share of the drag, because anchoring value is about room.
 * Rust classifies steep flats starting at 150mm² so moderate `[150, 200)` mm²
 * faces are available when `verdictNeedsCoverage` fires, while unconditional
 * anchoring starts at 200mm² so medium flat walls (`~14×14 mm` and up) resist
 * elastic peel wobble and Z-banding even on globally stable poses.
 */
export const STEEP_FLAT_ANCHOR_MIN_AREA_MM2 = 200;

/**
 * Should this steep flat be covered, given the pose's verdict?
 *
 * The verdict alone is all-or-nothing: a part the raft holds comfortably gets
 * no contact anywhere, even on the one big face that would anchor it best. But
 * size, not share, is what makes a flat an anchoring surface. It is planar, so
 * a contact on it has a well-defined normal and cannot graze; large, so
 * contacts spread across it instead of crowding an edge; and facing the
 * direction the part would move, so holding it holds the part.
 *
 * A share of the drag does not say that. A 20mm cube's face carries 99% of that
 * part's drag and is 400mm² of nowhere to put anything, and covering it sprouted
 * tall supports two thirds of the way up a part that was nearly finished.
 */
export function steepFlatNeedsCoverage(
    surfaceAreaMm2: number | undefined,
    verdictNeedsCoverage: boolean,
): boolean {
    if (verdictNeedsCoverage) return true;
    return (surfaceAreaMm2 ?? 0) >= STEEP_FLAT_ANCHOR_MIN_AREA_MM2;
}

/**
 * Does this pose need anti-topple contact at all?
 *
 * The adhesion verdict alone, in one place, because two passes need the same
 * answer: the stabilization anchors and the steep-flat coverage.
 *
 * NOT the static "is the centroid over the base" test, which is the FDM frame's
 * rule and over-fires badly here. A bottom-up printer hangs the part from the
 * plate, so the failure is peel, and gravity's share of the peel is tiny: on a
 * 97 cm³ part leaning with its centroid 8.4 mm outside a 310 mm² patch, gravity
 * contributes 4e-5 MPa against a peel of tens of kPa. What actually resists is
 * plate adhesion, and the ratio already covers every case the static test was
 * standing in for: a point or edge contact has almost no area, so its ratio
 * collapses toward zero and it still fires.
 */
export function needsToppleCoverage(s: PoseStability): boolean {
    return s.adhesionRatio < CONSERVATIVE_P_SIGMA;
}

/**
 * The mesh's vertices in world space, which is the frame every stability
 * measurement has to happen in: a model whose transform carries its
 * orientation is upright in its own frame, so measuring the raw attribute
 * array reports a part with no drag and a flat top.
 */
export function posedPositions(mesh: { geometry: { getAttribute(name: string): unknown }; matrixWorld: { elements: ArrayLike<number> } }): Float32Array {
    const attribute = mesh.geometry.getAttribute('position') as { array: ArrayLike<number> } | undefined;
    const local = attribute?.array ?? new Float32Array(0);
    const e = mesh.matrixWorld.elements;
    const out = new Float32Array(local.length);
    for (let i = 0; i + 2 < local.length; i += 3) {
        const x = local[i];
        const y = local[i + 1];
        const z = local[i + 2];
        out[i] = e[0] * x + e[4] * y + e[8] * z + e[12];
        out[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
        out[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
    return out;
}

/** A pose with no bearing polygon, or with its mass outside the base, cannot
 *  stand on the plate whatever the drag: no constant has to be calibrated to
 *  say so. This is the only part of the report the advisor gates on.
 *
 *  The mass test needs mass: an open shell (a bare surface with no enclosed
 *  volume) has no volume centroid to be outside anything, and its depth is a
 *  meaningless number rather than a verdict. */
export function isStaticallyUnstable(s: PoseStability): boolean {
    if (s.bearingEdges === 0) return true;
    return s.volumeMm3 > MIN_VOLUME_MM3 && s.centroidDepthMm <= 0;
}

export interface CavityGeometryInput {
    positions: ArrayLike<number>;
    index?: ArrayLike<number> | null;
}

const SLAB_COUNT = 32;
const DRIFT_SCALE_MM = 12.0;
const MASS_ONSET_MM3 = 2500.0;
const MASS_REF_MM3 = 12000.0;
const DRIFT_REF_RATIO = 0.35;
const ETA_MIN = 0.20;

interface SlabStats {
    area2: Float64Array;
    mx: Float64Array;
    my: Float64Array;
    minX: Float64Array;
    maxX: Float64Array;
    minY: Float64Array;
    maxY: Float64Array;
}

function accumulateMeshSlabs(
    positions: ArrayLike<number>,
    index: ArrayLike<number> | null | undefined,
    sa: number,
    ca: number,
    sb: number,
    cb: number,
    zMin: number,
    dz: number,
): SlabStats {
    const area2 = new Float64Array(SLAB_COUNT);
    const mx = new Float64Array(SLAB_COUNT);
    const my = new Float64Array(SLAB_COUNT);
    const minX = new Float64Array(SLAB_COUNT).fill(Infinity);
    const maxX = new Float64Array(SLAB_COUNT).fill(-Infinity);
    const minY = new Float64Array(SLAB_COUNT).fill(Infinity);
    const maxY = new Float64Array(SLAB_COUNT).fill(-Infinity);

    const hasIndex = !!index && index.length > 0;
    const triCount = hasIndex
        ? Math.floor((index as ArrayLike<number>).length / 3)
        : Math.floor(positions.length / 9);
    const tx = [0, 0, 0];
    const ty = [0, 0, 0];
    const tz = [0, 0, 0];
    const ix = [0, 0];
    const iy = [0, 0];

    for (let t = 0; t < triCount; t++) {
        for (let k = 0; k < 3; k++) {
            const corner = t * 3 + k;
            const i = (hasIndex ? (index as ArrayLike<number>)[corner] : corner) * 3;
            const x = positions[i];
            const y = positions[i + 1];
            const z = positions[i + 2];
            const y1 = y * ca - z * sa;
            const z1 = y * sa + z * ca;
            tx[k] = x * cb + z1 * sb;
            ty[k] = y1;
            tz[k] = -x * sb + z1 * cb;
        }
        const tZMin = Math.min(tz[0], tz[1], tz[2]);
        const tZMax = Math.max(tz[0], tz[1], tz[2]);
        if (tZMax - tZMin <= 1e-9) continue;

        const bLo = Math.max(0, Math.floor((tZMin - zMin) / dz));
        const bHi = Math.min(SLAB_COUNT - 1, Math.floor((tZMax - zMin) / dz));
        if (bHi < bLo) continue;

        // Triangle outward normal XY for consistent Green's-theorem segment orientation.
        const ax = tx[1] - tx[0];
        const ay = ty[1] - ty[0];
        const az = tz[1] - tz[0];
        const bx = tx[2] - tx[0];
        const by = ty[2] - ty[0];
        const bz = tz[2] - tz[0];
        const nx = ay * bz - az * by;
        const ny = az * bx - ax * bz;

        for (let b = bLo; b <= bHi; b++) {
            const zPlane = zMin + (b + 0.5) * dz;
            if (zPlane <= tZMin || zPlane >= tZMax) continue;
            let nHits = 0;
            for (let e = 0; e < 3 && nHits < 2; e++) {
                const e2 = (e + 1) % 3;
                const za = tz[e];
                const zb = tz[e2];
                if ((za <= zPlane && zb > zPlane) || (zb <= zPlane && za > zPlane)) {
                    const f = (zPlane - za) / (zb - za);
                    ix[nHits] = tx[e] + f * (tx[e2] - tx[e]);
                    iy[nHits] = ty[e] + f * (ty[e2] - ty[e]);
                    nHits++;
                }
            }
            if (nHits < 2) continue;
            let p0x = ix[0], p0y = iy[0], p1x = ix[1], p1y = iy[1];
            // Orient segment p0->p1 so outward edge normal (p1y-p0y, -(p1x-p0x)) aligns with (nx, ny).
            const ex = p1x - p0x;
            const ey = p1y - p0y;
            if (ey * nx - ex * ny < 0) {
                const tmpX = p0x; p0x = p1x; p1x = tmpX;
                const tmpY = p0y; p0y = p1y; p1y = tmpY;
            }
            const cross = p0x * p1y - p1x * p0y;
            area2[b] += cross;
            mx[b] += (p0x + p1x) * cross;
            my[b] += (p0y + p1y) * cross;
            if (p0x < minX[b]) minX[b] = p0x;
            if (p1x < minX[b]) minX[b] = p1x;
            if (p0x > maxX[b]) maxX[b] = p0x;
            if (p1x > maxX[b]) maxX[b] = p1x;
            if (p0y < minY[b]) minY[b] = p0y;
            if (p1y < minY[b]) minY[b] = p1y;
            if (p0y > maxY[b]) maxY[b] = p0y;
            if (p1y > maxY[b]) maxY[b] = p1y;
        }
    }

    return { area2, mx, my, minX, maxX, minY, maxY };
}

function computeSlowDriftEtaSlabs(
    positions: ArrayLike<number>,
    index: ArrayLike<number> | null | undefined,
    cavity: CavityGeometryInput | null | undefined,
    sa: number,
    ca: number,
    sb: number,
    cb: number,
    zMin: number,
    zMax: number,
    netVolumeMm3: number,
): Float64Array {
    const eta = new Float64Array(SLAB_COUNT).fill(1.0);
    const height = zMax - zMin;
    if (!(netVolumeMm3 > MASS_ONSET_MM3) || !(height > 1e-3)) return eta;

    const dz = height / SLAB_COUNT;
    const outer = accumulateMeshSlabs(positions, index, sa, ca, sb, cb, zMin, dz);
    const cav = cavity
        ? accumulateMeshSlabs(cavity.positions, cavity.index, sa, ca, sb, cb, zMin, dz)
        : null;

    const cX = new Float64Array(SLAB_COUNT);
    const cY = new Float64Array(SLAB_COUNT);
    const hasSlab = new Uint8Array(SLAB_COUNT);
    let vBelow = 0;

    for (let b = 0; b < SLAB_COUNT; b++) {
        const outA = Math.abs(outer.area2[b]) * 0.5;
        const cavA = cav ? Math.min(outA * 0.95, Math.abs(cav.area2[b]) * 0.5) : 0;
        const netA = Math.max(0, outA - cavA);
        vBelow += netA * dz;

        if (outA > 1e-6) {
            const outCx = outer.mx[b] / (3 * outer.area2[b]);
            const outCy = outer.my[b] / (3 * outer.area2[b]);
            if (cav && cavA > 1e-6 && netA > 1e-6 && Math.abs(cav.area2[b]) > 1e-6) {
                const cavCx = cav.mx[b] / (3 * cav.area2[b]);
                const cavCy = cav.my[b] / (3 * cav.area2[b]);
                cX[b] = (outA * outCx - cavA * cavCx) / netA;
                cY[b] = (outA * outCy - cavA * cavCy) / netA;
            } else {
                cX[b] = outCx;
                cY[b] = outCy;
            }
            hasSlab[b] = 1;
        } else if (b > 0 && hasSlab[b - 1]) {
            cX[b] = cX[b - 1];
            cY[b] = cY[b - 1];
            hasSlab[b] = 1;
        }

        const prevIdx = b > 0 && hasSlab[b - 1] ? b - 1 : b;
        const driftDist = hasSlab[b] && hasSlab[prevIdx]
            ? Math.hypot(cX[b] - cX[prevIdx], cY[b] - cY[prevIdx])
            : 0;
        const gamma = driftDist / Math.max(dz, 0.5);
        const spanX = Number.isFinite(outer.maxX[b]) && Number.isFinite(outer.minX[b])
            ? Math.max(0, outer.maxX[b] - outer.minX[b])
            : 0;
        const spanY = Number.isFinite(outer.maxY[b]) && Number.isFinite(outer.minY[b])
            ? Math.max(0, outer.maxY[b] - outer.minY[b])
            : 0;
        const dBulk = Math.max(
            2 * Math.sqrt(Math.max(outA, 0) / Math.PI),
            Math.sqrt((spanX * spanX + spanY * spanY) * 0.5),
        );
        const rhoDrift = (gamma * DRIFT_SCALE_MM) / Math.max(dBulk, 4.0);
        const excessMass = Math.max(0, vBelow - MASS_ONSET_MM3);
        const betaMass = excessMass / (excessMass + MASS_REF_MM3);
        const ratio = rhoDrift / DRIFT_REF_RATIO;
        const etaVal = 1.0 - betaMass * ((1.0 - ETA_MIN) / (1.0 + ratio * ratio));
        eta[b] = Math.min(1.0, Math.max(ETA_MIN, etaVal));
    }

    return eta;
}

export function measurePoseStability(
    positions: ArrayLike<number>,
    index: ArrayLike<number> | null | undefined,
    rotXRad: number,
    rotYRad: number,
    terms?: SupportTerms,
    hasRaft = false,
    cavity?: CavityGeometryInput | null,
): PoseStability {
    const sa = Math.sin(rotXRad);
    const ca = Math.cos(rotXRad);
    const sb = Math.sin(rotYRad);
    const cb = Math.cos(rotYRad);
    const hasIndex = !!index && index.length > 0;
    const triCount = hasIndex
        ? Math.floor((index as ArrayLike<number>).length / 3)
        : Math.floor(positions.length / 9);

    // Rotated vertex scratch, reused across the three passes.
    const vx = [0, 0, 0];
    const vy = [0, 0, 0];
    const vz = [0, 0, 0];
    const load = (t: number): number => {
        let degenerate = 0;
        for (let k = 0; k < 3; k++) {
            const corner = t * 3 + k;
            const i = (hasIndex ? (index as ArrayLike<number>)[corner] : corner) * 3;
            const x = positions[i];
            const y = positions[i + 1];
            const z = positions[i + 2];
            const y1 = y * ca - z * sa;
            const z1 = y * sa + z * ca;
            vx[k] = x * cb + z1 * sb;
            vy[k] = y1;
            vz[k] = -x * sb + z1 * cb;
        }
        // Zero-area triangles are a mesh defect and must not define the plate
        // plane. Tested in the raw frame: the transform preserves collinearity.
        const i0 = (hasIndex ? (index as ArrayLike<number>)[t * 3] : t * 3) * 3;
        const i1 = (hasIndex ? (index as ArrayLike<number>)[t * 3 + 1] : t * 3 + 1) * 3;
        const i2 = (hasIndex ? (index as ArrayLike<number>)[t * 3 + 2] : t * 3 + 2) * 3;
        const ux = positions[i1] - positions[i0];
        const uy = positions[i1 + 1] - positions[i0 + 1];
        const uz = positions[i1 + 2] - positions[i0 + 2];
        const wx = positions[i2] - positions[i0];
        const wy = positions[i2 + 1] - positions[i0 + 1];
        const wz = positions[i2 + 2] - positions[i0 + 2];
        const nx = uy * wz - uz * wy;
        const ny = uz * wx - ux * wz;
        const nz = ux * wy - uy * wx;
        if (nx * nx + ny * ny + nz * nz <= 0) degenerate = 1;
        return degenerate;
    };

    // Pass 1 — plate plane, enclosed volume, volume centroid.
    let zMin = Infinity;
    let zMax = -Infinity;
    let vol6 = 0;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let t = 0; t < triCount; t++) {
        if (load(t)) continue;
        for (let k = 0; k < 3; k++) {
            if (vz[k] < zMin) zMin = vz[k];
            if (vz[k] > zMax) zMax = vz[k];
        }
        const det =
            vx[0] * (vy[1] * vz[2] - vz[1] * vy[2]) -
            vy[0] * (vx[1] * vz[2] - vz[1] * vx[2]) +
            vz[0] * (vx[1] * vy[2] - vy[1] * vx[2]);
        vol6 += det;
        cx += (det * (vx[0] + vx[1] + vx[2])) / 4;
        cy += (det * (vy[0] + vy[1] + vy[2])) / 4;
        cz += (det * (vz[0] + vz[1] + vz[2])) / 4;
    }
    if (!Number.isFinite(zMin)) {
        return {
            plateZMm: 0,
            volumeMm3: 0,
            bearingAreaMm2: 0,
            bearingEdges: 0,
            centroidDepthMm: 0,
            contactDepthMm: 0,
            dragMomentMm3: 0,
            effectiveDragMomentMm3: 0,
            totalDragMomentMm3: 0,
            effectiveTotalDragMomentMm3: 0,
            worldCentroid: { x: 0, y: 0, z: 0 },
            marginMm: 0,
            adhesionRatio: 0,
            pushDirDeg: 0,
            heightMm: 0,
            thicknessMm: 0,
            slenderness: 0,
            dragTopMm: 0,
            restingContact: EMPTY_RESTING,
        };
    }
    const outerVol = Math.abs(vol6 / 6);
    const outerComX = vol6 !== 0 ? cx / vol6 : 0;
    const outerComY = vol6 !== 0 ? cy / vol6 : 0;
    const outerComZ = vol6 !== 0 ? cz / vol6 : 0;

    let cavVol = 0;
    let cavComX = 0;
    let cavComY = 0;
    let cavComZ = 0;
    if (cavity && cavity.positions.length >= 9) {
        const cavHasIdx = !!cavity.index && cavity.index.length > 0;
        const cavTriCount = cavHasIdx
            ? Math.floor((cavity.index as ArrayLike<number>).length / 3)
            : Math.floor(cavity.positions.length / 9);
        let cavVol6 = 0;
        let cavCx = 0;
        let cavCy = 0;
        let cavCz = 0;
        const cvx = [0, 0, 0];
        const cvy = [0, 0, 0];
        const cvz = [0, 0, 0];
        for (let t = 0; t < cavTriCount; t++) {
            for (let k = 0; k < 3; k++) {
                const corner = t * 3 + k;
                const i = (cavHasIdx ? (cavity.index as ArrayLike<number>)[corner] : corner) * 3;
                const x = cavity.positions[i];
                const y = cavity.positions[i + 1];
                const z = cavity.positions[i + 2];
                const y1 = y * ca - z * sa;
                const z1 = y * sa + z * ca;
                cvx[k] = x * cb + z1 * sb;
                cvy[k] = y1;
                cvz[k] = -x * sb + z1 * cb;
            }
            const det =
                cvx[0] * (cvy[1] * cvz[2] - cvz[1] * cvy[2]) -
                cvy[0] * (cvx[1] * cvz[2] - cvz[1] * cvx[2]) +
                cvz[0] * (cvx[1] * cvy[2] - cvy[1] * cvx[2]);
            cavVol6 += det;
            cavCx += (det * (cvx[0] + cvx[1] + cvx[2])) / 4;
            cavCy += (det * (cvy[0] + cvy[1] + cvy[2])) / 4;
            cavCz += (det * (cvz[0] + cvz[1] + cvz[2])) / 4;
        }
        if (Math.abs(cavVol6) > 1e-6) {
            cavVol = Math.min(outerVol * 0.95, Math.abs(cavVol6) / 6);
            cavComX = cavCx / cavVol6;
            cavComY = cavCy / cavVol6;
            cavComZ = cavCz / cavVol6;
        }
    }

    const volumeMm3 = Math.max(0, outerVol - cavVol);
    const comX = volumeMm3 > 1e-6 ? (outerVol * outerComX - cavVol * cavComX) / volumeMm3 : outerComX;
    const comY = volumeMm3 > 1e-6 ? (outerVol * outerComY - cavVol * cavComY) / volumeMm3 : outerComY;
    const comZ = volumeMm3 > 1e-6 ? (outerVol * outerComZ - cavVol * cavComZ) / volumeMm3 : outerComZ;
    const etaSlabs = computeSlowDriftEtaSlabs(positions, index, cavity, sa, ca, sb, cb, zMin, zMax, volumeMm3);
    const slabHeight = Math.max(1e-6, zMax - zMin);

    // Pass 2 — bearing locus, quantized.
    //
    // Without a raft: the hull of the low band. That band makes the patch a
    // spherical cap on a domed base, and the cap's centre WANDERS with the
    // tilt, so the depth is measured from a patch that slides under the part.
    //
    // With a raft: the printed contact is the raft's footprint, not that cap.
    // The raft is built around supports that do not exist yet, so this uses the
    // model's XY shadow as a lower bound on it: smooth under rotation, and it
    // under-estimates the adhesion, which errs toward covering.
    const band = new Map<number, THREE.Vector2>();
    const cell = hasRaft ? SHADOW_CELL_MM : BAND_CELL_MM;
    for (let t = 0; t < triCount; t++) {
        if (load(t)) continue;
        for (let k = 0; k < 3; k++) {
            if (!hasRaft && vz[k] - zMin > BEARING_BAND_MM) continue;
            const qx = Math.round(vx[k] / cell);
            const qy = Math.round(vy[k] / cell);
            const key = qx * 1e7 + qy;
            if (!band.has(key)) band.set(key, new THREE.Vector2(vx[k], vy[k]));
        }
    }
    const hull = convexHull2d(Array.from(band.values()));
    let bearingAreaMm2 = 0;
    let contactX = 0;
    let contactY = 0;
    if (hull.length >= 3) {
        let area2 = 0;
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < hull.length; i++) {
            const p = hull[i];
            const q = hull[(i + 1) % hull.length];
            const cross = p.x * q.y - q.x * p.y;
            area2 += cross;
            sx += (p.x + q.x) * cross;
            sy += (p.y + q.y) * cross;
        }
        bearingAreaMm2 = Math.abs(area2) / 2;
        if (Math.abs(area2) > 1e-9) {
            contactX = sx / (3 * area2);
            contactY = sy / (3 * area2);
        }
    }

    // Pass 3 — driving moment about each hull edge, projected exactly.
    // `hull` is CCW, so an edge's OUTWARD normal is (ey, −ex)/len; depth is
    // measured inward from it, positive inside. A face whose horizontal normal
    // points outward pushes the part outward, and that is the moment that tips
    // it over that edge — the same pairing `compute_stability_report` uses,
    // pinned by the leaning-tower fixture (its underside faces −X, so the worst
    // edge is the −X one and the arm is the centroid's depth from it).
    const edgeNx: number[] = [];
    const edgeNy: number[] = [];
    const edgeX: number[] = [];
    const edgeY: number[] = [];
    const edgeSum: number[] = [];
    const effEdgeSum: number[] = [];
    for (let i = 0; i < hull.length && hull.length >= 3; i++) {
        const p = hull[i];
        const q = hull[(i + 1) % hull.length];
        const ex = q.x - p.x;
        const ey = q.y - p.y;
        const len = Math.hypot(ex, ey);
        if (len <= 1e-9) continue;
        edgeNx.push(ey / len);
        edgeNy.push(-ex / len);
        edgeX.push(p.x);
        edgeY.push(p.y);
        edgeSum.push(0);
        effEdgeSum.push(0);
    }
    let worstMargin = Infinity;
    let worstDepth = 0;
    let worstContactDepth = 0;
    let worstSum = 0;
    let worstEffSum = 0;
    let worstDirDeg = 0;
    let worstEdgePoint = { x: 0, y: 0 };
    let worstEdgeNormal = { x: 0, y: 0 };
    let haveWorst = false;
    let dragTopMm = 0;
    let totalDragMomentMm3 = 0;
    let effectiveTotalDragMomentMm3 = 0;
    let dragVecX = 0;
    let dragVecY = 0;
    let dragQuadX = 0;
    let dragQuadY = 0;
    const resting: RestingContact = { ...EMPTY_RESTING };
    for (let t = 0; t < triCount; t++) {
        if (load(t)) continue;
        const ax = vx[1] - vx[0];
        const ay = vy[1] - vy[0];
        const az = vz[1] - vz[0];
        const bx = vx[2] - vx[0];
        const by = vy[2] - vy[0];
        const bz = vz[2] - vz[0];
        const nx = ay * bz - az * by;
        const ny = az * bx - ax * bz;
        const nz = ax * by - ay * bx;
        const twiceArea = Math.hypot(nx, ny, nz);
        if (twiceArea <= 0) continue;
        // Up-facing and vertical faces do not peel away from the plate, and a
        // flat ceiling's drag is vertical: neither rotates the part.
        if (nz >= 0) continue;
        const height = (vz[0] + vz[1] + vz[2]) / 3 - zMin;
        const area = twiceArea / 2;
        // The plate contact: down-facing area inside the band. It needs no
        // support, so the caller's cost must not charge it.
        if (terms && height <= BEARING_BAND_MM) {
            const nzUnit = nz / twiceArea;
            if (nzUnit < -terms.threshold) {
                resting.overhangAreaMm2 += area;
                resting.scarAreaMm2 += area * terms.details[t];
                if (terms.blocked !== null && terms.blocked.has(t)) {
                    resting.blockedAreaMm2 += area;
                }
            }
            if (nzUnit < -terms.cupCos) resting.cupAreaMm2 += area;
        }
        const sinTheta = Math.hypot(nx, ny) / twiceArea;
        if (sinTheta <= 1e-6) continue;
        // The arm is height above the part's own base, so the moment is the
        // same whether or not the pose leaves the part sitting on the plate.
        if (height <= 0) continue;
        const faceTop = Math.max(vz[0], vz[1], vz[2]) - zMin;
        if (faceTop > dragTopMm) dragTopMm = faceTop;
        const nhx = nx / twiceArea;
        const nhy = ny / twiceArea;
        const slabIdx = Math.min(SLAB_COUNT - 1, Math.max(0, Math.floor((height / slabHeight) * SLAB_COUNT)));
        const eta = etaSlabs[slabIdx];
        totalDragMomentMm3 += area * sinTheta * height;
        effectiveTotalDragMomentMm3 += eta * area * sinTheta * height;
        dragVecX += area * nhx * height;
        dragVecY += area * nhy * height;
        dragQuadX += area * height * (nhx * nhx - nhy * nhy);
        dragQuadY += area * height * (2 * nhx * nhy);
        for (let e = 0; e < edgeSum.length; e++) {
            const proj = nhx * edgeNx[e] + nhy * edgeNy[e];
            if (proj > 0) {
                const rawM = area * proj * height;
                edgeSum[e] += rawM;
                effEdgeSum[e] += eta * rawM;
            }
        }
    }
    for (let e = 0; e < edgeSum.length; e++) {
        // Inward depth: positive while the point is inside the base, i.e.
        // `(edgePoint − point)·outwardNormal` — the sign convention
        // `compute_stability_report` reports.
        const depth = (edgeX[e] - comX) * edgeNx[e] + (edgeY[e] - comY) * edgeNy[e];
        const contactDepth = (edgeX[e] - contactX) * edgeNx[e] + (edgeY[e] - contactY) * edgeNy[e];
        const sum = edgeSum[e];
        const effSum = effEdgeSum[e];
        const margin =
            volumeMm3 <= MIN_VOLUME_MM3 ? 0 : effSum > 1e-9 ? (volumeMm3 * depth) / effSum : Infinity;
        if (!haveWorst || margin < worstMargin) {
            haveWorst = true;
            worstMargin = margin;
            worstDepth = depth;
            worstContactDepth = contactDepth;
            worstSum = sum;
            worstEffSum = effSum;
            worstDirDeg = (Math.atan2(edgeNy[e], edgeNx[e]) * 180) / Math.PI;
            // The edge line the margin was measured about. `edgeX/edgeY` is a
            // point on it; the outward normal is unit by construction.
            worstEdgePoint = { x: edgeX[e], y: edgeY[e] };
            worstEdgeNormal = { x: edgeNx[e], y: edgeNy[e] };
        }
    }
    if (edgeSum.length === 0) {
        worstMargin = 0;
        worstDepth = 0;
        worstContactDepth = 0;
        worstSum = 0;
        worstEffSum = 0;
        if (totalDragMomentMm3 > 1e-9) {
            if (Math.hypot(dragVecX, dragVecY) > 1e-6 * totalDragMomentMm3) {
                worstDirDeg = (Math.atan2(dragVecY, dragVecX) * 180) / Math.PI;
            } else if (Math.hypot(dragQuadX, dragQuadY) > 1e-9) {
                worstDirDeg = (0.5 * Math.atan2(dragQuadY, dragQuadX) * 180) / Math.PI;
            }
        }
    }
    return {
        plateZMm: zMin,
        volumeMm3,
        bearingAreaMm2,
        bearingHull: hull.map((point) => ({ x: point.x, y: point.y })),
        bearingEdges: edgeSum.length,
        centroidDepthMm: worstDepth,
        contactDepthMm: worstContactDepth,
        dragMomentMm3: worstSum,
        effectiveDragMomentMm3: worstEffSum,
        totalDragMomentMm3,
        effectiveTotalDragMomentMm3,
        worldCentroid: { x: comX, y: comY, z: comZ },
        marginMm: worstMargin,
        adhesionRatio:
            worstEffSum > 1e-9
                ? (bearingAreaMm2 * worstContactDepth) / worstEffSum
                : edgeSum.length === 0 && totalDragMomentMm3 > 1e-9
                  ? 0
                  : Infinity,
        worstEdgePoint,
        worstEdgeNormal,
        pushDirDeg: (((worstDirDeg % 360) + 360) % 360) || 0,
        heightMm: Number.isFinite(zMax) ? zMax - zMin : 0,
        thicknessMm: bearingAreaMm2 > 0 ? volumeMm3 / bearingAreaMm2 : 0,
        slenderness:
            bearingAreaMm2 > 0 && volumeMm3 > 0
                ? (Number.isFinite(zMax) ? zMax - zMin : 0) / (volumeMm3 / bearingAreaMm2)
                : 0,
        dragTopMm,
        restingContact: resting,
    };
}
