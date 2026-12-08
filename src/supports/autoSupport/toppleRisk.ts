/**
 * Topple risk from the solved demand side.
 *
 * The pose report (`poseStability.ts` / the Rust `StabilityReport`) answers the
 * topple question geometrically: a drag moment summed from face areas at a
 * nominal peel pressure, against gravity's lever. The solved Screened Stefan
 * field replaces that nominal moment with the actual one — per sampled layer,
 * its peel force at its own centre of pressure — measured about the pose's
 * worst bearing edge, and the plate pressure the pose would need to lift.
 *
 * The output is a pressure, not a verdict, and deliberately so: plate adhesion
 * `σ` is a material constant that is not calibrated yet. `requiredAdhesionMpa`
 * is directly comparable to the 10–50 kPa peel band and to a measured pull-off,
 * so the number means something before `σ` exists.
 *
 * `complianceMm` is the frame solve's fitted rigid-body rocking under the same
 * peel: a pose that rocks more than `ROCKING_THRESHOLD_MM` fails dimensionally
 * even when the contact never lifts.
 */

import { computeLayerPeelForceAndCop, computePeelLayerSamples } from './supportGraphStress';
import { DEFAULT_SUPPORT_BREAK_STRENGTH_MPA } from './greenMaterialCalibration';
import type { RepresentativeLayerProfile, RepresentativeLayer } from './tractionOptimization';
import type { Vec3 } from '../types';

/** A fitted part rotation differential above this is reported as elastic
 *  rocking for layer-shift reference; it is not a support break limit. */
export const ROCKING_THRESHOLD_MM = 0.15;
/** Conservative plate adhesion ceiling (MPa = 300 kPa; NOMINAL_PEEL_PRESSURE_MPA / CONSERVATIVE_P_SIGMA). */
export const TOPPLE_ADHESION_THRESHOLD_MPA = 0.3;

export interface ToppleEdge {
    /** A point on the bearing edge line, world XY (mm). */
    point: { x: number; y: number };
    /** Outward unit normal of that edge, world XY. */
    normal: { x: number; y: number };
}

export interface TopplePlacedTip {
    pos: Vec3;
    contactDiameterMm: number;
}

export interface ToppleRiskInput {
    profile?: RepresentativeLayerProfile;
    /** World-space centre of mass (`z` optional; used to filter below-COM support tips). */
    centroid: { x: number; y: number; z?: number };
    edge: ToppleEdge;
    /** XY area of the bearing patch (mm²). */
    bearingAreaMm2: number;
    /** How far the bearing patch's own centroid sits inside the edge (mm). */
    contactDepthMm: number;
    /** Optional grounded bearing hull in world XY (mm) for active-hull expansion with `placedTips`. */
    bearingHull?: ReadonlyArray<{ x: number; y: number }>;
    /** Frame rocking: the fitted rigid-body rotation range along the
     *  drag direction under the same peel (mm), from `SupportFrameStressReport.maxTipRockingMm`. */
    frameRockingMm?: number;
    /** Optional placed support tips resisting below-slice overturning torque. */
    placedTips?: ReadonlyArray<TopplePlacedTip>;
    /** Support tip break strength (MPa); defaults to `DEFAULT_SUPPORT_BREAK_STRENGTH_MPA`. */
    supportStrengthMpa?: number;
}

export type ToppleOutcome = 'pastEdge' | 'rocking' | 'adhesionBound';

export interface ToppleRiskReport {
    /** How far the centre of mass sits inside the edge (mm); negative = past it. */
    comDepthMm: number;
    /** Solved Stefan peel moment about the edge (N·mm). */
    peelMomentNmm: number;
    /** Peel force of the single layer that governs `peelMomentNmm` (N). Layers
     *  peel one at a time, so the moment is the worst layer's, not a sum. */
    peakLayerForceN: number;
    /** Plate pressure that would lift the contact patch (MPa). */
    requiredAdhesionMpa: number;
    /** Rocking displacement (mm): the frame's contact differential, not a single
     *  tip's elastic sag; 0 when no frame was solved. */
    complianceMm: number;
    outcome: ToppleOutcome;
}

/** The verdict from the two margins: COM depth and frame compliance. Exported
 *  so the panel can re-classify with a fresher deflection after support edits. */
export function classifyToppleRisk(comDepthMm: number, complianceMm: number): ToppleOutcome {
    if (comDepthMm <= 0) return 'pastEdge';
    if (complianceMm > ROCKING_THRESHOLD_MM) return 'rocking';
    return 'adhesionBound';
}

/** True when solved Stefan topple risk indicates the pose needs anti-topple
 *  support coverage. Elastic rocking does not: it flexes during peel and
 *  recovers, and the tip/member/adhesion checks own the failure surface. */
export function toppleRiskNeedsCoverage(report: ToppleRiskReport): boolean {
    return report.outcome === 'pastEdge' || report.requiredAdhesionMpa >= TOPPLE_ADHESION_THRESHOLD_MPA;
}

/** Inward depth of a plan point from the edge line; negative = outside. */
function edgeDepth(point: { x: number; y: number }, edge: ToppleEdge): number {
    return (edge.point.x - point.x) * edge.normal.x + (edge.point.y - point.y) * edge.normal.y;
}

/** 2D convex hull (Monotone Chain, CCW) for active bearing + below-COM support footprint. */
function convexHull2dXY(points: ReadonlyArray<{ x: number; y: number }>): Array<{ x: number; y: number }> {
    if (points.length <= 2) return [...points];
    const sorted = [...points].sort((a, b) => (a.x - b.x) || (a.y - b.y));
    const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
        (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower: Array<{ x: number; y: number }> = [];
    for (const p of sorted) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
        lower.push(p);
    }
    const upper: Array<{ x: number; y: number }> = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
        const p = sorted[i];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
}

/** Minimum inward depth of a point across all edges of a CCW convex polygon. */
function minInwardDepthInHull(point: { x: number; y: number }, hull: ReadonlyArray<{ x: number; y: number }>): number {
    if (hull.length < 3) return -Infinity;
    let minDepth = Infinity;
    for (let i = 0; i < hull.length; i++) {
        const p = hull[i];
        const q = hull[(i + 1) % hull.length];
        const ex = q.x - p.x;
        const ey = q.y - p.y;
        const len = Math.hypot(ex, ey);
        if (len <= 1e-9) continue;
        const nx = ey / len;
        const ny = -ex / len;
        const d = (p.x - point.x) * nx + (p.y - point.y) * ny;
        if (d < minDepth) minDepth = d;
    }
    return minDepth;
}

/** Von Mises shear-derating factor `sqrt(1 + 3 * mu_lat^2)` with `mu_lat = 0.25`. */
const VON_MISES_LATERAL_FACTOR = Math.sqrt(1 + 3 * 0.25 * 0.25);

/**
 * Evaluate topple risk for one pose from the solved peel field. Call after a
 * frame solve (for `complianceMm`) and with the pose's worst edge.
 */
export function evaluateToppleRisk(input: ToppleRiskInput): ToppleRiskReport {
    const { profile, edge } = input;
    const placedTips = input.placedTips;
    let comDepthMm = edgeDepth(input.centroid, edge);

    // When below-COM support tips exist, build the active footprint hull
    // (bearingHull ∪ {tips <= z_com}) so supported tilted bases are not flagged
    // as false 'pastEdge' once lower supports enclose the centre of mass.
    if (placedTips && placedTips.length > 0) {
        const zCom = input.centroid.z;
        const activePoints: Array<{ x: number; y: number }> = [];
        if (input.bearingHull && input.bearingHull.length > 0) {
            for (const p of input.bearingHull) activePoints.push(p);
        } else {
            activePoints.push(edge.point);
        }
        for (const tip of placedTips) {
            if (zCom === undefined || tip.pos.z <= zCom + 0.25) {
                activePoints.push({ x: tip.pos.x, y: tip.pos.y });
            }
        }
        const activeHull = convexHull2dXY(activePoints);
        if (activeHull.length >= 3) {
            const hullDepth = minInwardDepthInHull(input.centroid, activeHull);
            if (hullDepth > comDepthMm) {
                comDepthMm = hullDepth;
            }
        } else {
            // Even with collinear tips, extend the edge line along the overturning direction.
            let maxExcursion = 0;
            for (const tip of placedTips) {
                if (zCom === undefined || tip.pos.z <= zCom + 0.25) {
                    const ext = (tip.pos.x - edge.point.x) * edge.normal.x + (tip.pos.y - edge.point.y) * edge.normal.y;
                    if (ext > maxExcursion) maxExcursion = ext;
                }
            }
            comDepthMm += maxExcursion;
        }
    }

    const fallbackAreaMm2 = Math.max(1, profile?.peakAreaMm2 ?? input.bearingAreaMm2);
    const samples = profile?.samples
        ?? profile?.layers.map((layer) => ({ zMm: layer.zMm, areaMm2: layer.areaMm2 }))
        ?? [];
    const sampled = profile ? computePeelLayerSamples(samples, profile.layers, fallbackAreaMm2) : [];

    // Centres of pressure exist only on the solved representative layers; the
    // layers between them take the nearest anchor's CoP, so the force curve and
    // the lever stay in step instead of falling back to one global lever.
    const anchors = (profile?.layers ?? [])
        .filter((layer): layer is RepresentativeLayer & { stefanField: NonNullable<RepresentativeLayer['stefanField']> } =>
            Boolean(layer.stefanField))
        .map((layer) => {
            const cop = computeLayerPeelForceAndCop(layer, fallbackAreaMm2);
            return { zMm: layer.zMm, copX: cop.copX, copY: cop.copY };
        })
        .sort((a, b) => a.zMm - b.zMm);

    const supportStrengthMpa = Math.max(0.01, input.supportStrengthMpa ?? DEFAULT_SUPPORT_BREAK_STRENGTH_MPA);

    let peelMomentNmm = 0;
    let peakLayerForceN = 0;
    for (const sample of sampled) {
        let anchor = anchors[0];
        for (const candidate of anchors) {
            if (Math.abs(candidate.zMm - sample.zMm) <= Math.abs(anchor.zMm - sample.zMm)) anchor = candidate;
        }
        // No solved field: the whole demand behaves as one load at the bearing
        // patch's centroid, which is exactly the geometric ratio's lever.
        const leverMm = anchor
            ? Math.abs(edgeDepth({ x: anchor.copX, y: anchor.copY }, edge))
            : Math.max(0.01, input.contactDepthMm);
        let supportRestoringMomentNmm = 0;
        if (placedTips && placedTips.length > 0) {
            for (const tip of placedTips) {
                if (tip.pos.z > sample.zMm - 0.25) continue;
                const d = Math.max(0, (edge.point.x - tip.pos.x) * edge.normal.x + (edge.point.y - tip.pos.y) * edge.normal.y);
                // Tips on the overhang excursion side (negative inward depth) also act as
                // compression/tension props with lever `|edgeDepth|`, so use whichever arm resists the peel.
                const armMm = d > 0 ? d : Math.abs(edgeDepth(tip.pos, edge));
                if (armMm <= 0) continue;
                const tipDia = Math.max(0.1, tip.contactDiameterMm);
                const fCapN = (supportStrengthMpa / VON_MISES_LATERAL_FACTOR) * (Math.PI * 0.25 * tipDia * tipDia);
                supportRestoringMomentNmm += fCapN * armMm;
            }
        }
        const layerMomentNmm = Math.max(0, sample.forceN * leverMm - supportRestoringMomentNmm);
        if (layerMomentNmm > peelMomentNmm || (layerMomentNmm === peelMomentNmm && sample.forceN > peakLayerForceN)) {
            peelMomentNmm = layerMomentNmm;
            peakLayerForceN = sample.forceN;
        }
    }

    const momentLeverMm = Math.max(0.01, input.contactDepthMm);
    const requiredAdhesionMpa = input.bearingAreaMm2 > 0
        ? peelMomentNmm / (input.bearingAreaMm2 * momentLeverMm)
        : (peelMomentNmm > 0 ? Infinity : 0);

    const complianceMm = input.frameRockingMm ?? 0;
    const outcome = classifyToppleRisk(comDepthMm, complianceMm);

    return {
        comDepthMm,
        peelMomentNmm,
        peakLayerForceN,
        requiredAdhesionMpa,
        complianceMm,
        outcome,
    };
}
