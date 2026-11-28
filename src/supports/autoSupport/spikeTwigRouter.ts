import * as THREE from 'three';
import type { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';
import {
    extractSphericalCapDescriptor,
    type SphericalCapDescriptor,
} from '../PlacementLogic/PlacementNormalSynthesis';
import {
    probeAngledShortBridge,
    type ProbeAngledShortBridgeResult,
} from '../PlacementLogic/shortBridgeProbe';
import { leafConeCrossesSupports } from './leafConsolidation';
import type { PlacedTipSpatialIndex } from './placedTipSpatialIndex';
import { MIN_CONTACT_TIP_DIAMETER_MM } from './settings';
import type { CandidatePoint } from './types';
import type { SupportState, Vec3 } from '../types';

export const SPIKE_G2_PROBE_MM = 0.50;
export const SPIKE_G2_MIN_SPAN_MM = 0.55;
export const SPIKE_G2_MAX_SPAN_MM = 0.70;
export const SPIKE_G1_MAX_AREA_MM2 = 0.50;
export const SPIKE_G1_MAX_PEAK_AREA_MM2 = 0.65;
export const SPIKE_G3_MAX_MEAN_NZ = -0.75;
export const SPIKE_G3_MIN_SPREAD_RAD = 0.38;
export const SPIKE_G3_MAX_CONCAVITY = -0.20;
export const SPIKE_TWIG_MAX_TIP_DIAMETER_MM = 0.40;

const TANGENT_AZIMUTH_STEPS = 8;
const TANGENT_AZIMUTH_COS = Array.from({ length: TANGENT_AZIMUTH_STEPS }, (_, i) => Math.cos((i * Math.PI) / TANGENT_AZIMUTH_STEPS));
const TANGENT_AZIMUTH_SIN = Array.from({ length: TANGENT_AZIMUTH_STEPS }, (_, i) => Math.sin((i * Math.PI) / TANGENT_AZIMUTH_STEPS));

const _g2Normal = new THREE.Vector3();
const _g2Ref = new THREE.Vector3();
const _g2T1 = new THREE.Vector3();
const _g2T2 = new THREE.Vector3();
const _capDescriptorScratch: SphericalCapDescriptor = {
    nMean: new THREE.Vector3(),
    thetaSpreadRad: 0,
    rimSlackRad: 0,
    thetaCapRad: 0,
    coneAngleLimitRad: Math.PI / 4,
    concavityRatio: 0,
    isConcave: false,
    capRadiusMm: 0.45,
    downwardTriCount: 0,
};
const DOWNWARD_AXIS: Readonly<Vec3> = { x: 0, y: 0, z: -1 };

export interface LocalFreeWidthBounds {
    minSpanMm: number;
    maxSpanMm: number;
}

/**
 * Independent 0.50 mm 8-axis tangent SDF bounds probe (`C6` isolation — keeps
 * `contactTipCap.ts`'s 0.30 mm `localFreeWidthMm` untouched for non-spike islands).
 */
export function measureLocalFreeWidthBoundsMm(
    sdf: SDFCache,
    x: number,
    y: number,
    z: number,
    normal: Vec3,
    reachMm: number = SPIKE_G2_PROBE_MM,
): LocalFreeWidthBounds {
    _g2Normal.set(normal.x, normal.y, normal.z);
    if (_g2Normal.lengthSq() < 1e-12) _g2Normal.set(0, 0, -1);
    else _g2Normal.normalize();

    _g2Ref.set(0, 0, 1);
    if (Math.abs(_g2Normal.z) > 0.9) _g2Ref.set(1, 0, 0);
    _g2T1.crossVectors(_g2Normal, _g2Ref).normalize();
    _g2T2.crossVectors(_g2Normal, _g2T1).normalize();

    let minSpanMm = 2 * reachMm;
    let maxSpanMm = 0;

    for (let axis = 0; axis < TANGENT_AZIMUTH_STEPS; axis++) {
        const ca = TANGENT_AZIMUTH_COS[axis];
        const sa = TANGENT_AZIMUTH_SIN[axis];
        const tx = _g2T1.x * ca + _g2T2.x * sa;
        const ty = _g2T1.y * ca + _g2T2.y * sa;
        const tz = _g2T1.z * ca + _g2T2.z * sa;
        let spanMm = 0;
        for (let sign = 1; sign >= -1; sign -= 2) {
            const d = sdf.exactSignedDistanceAt(x + tx * reachMm * sign, y + ty * reachMm * sign, z + tz * reachMm * sign);
            spanMm += Number.isFinite(d) && d > 0 ? Math.max(0, reachMm - d) : reachMm;
        }
        if (spanMm < minSpanMm) minSpanMm = spanMm;
        if (spanMm > maxSpanMm) maxSpanMm = spanMm;
    }

    return {
        minSpanMm: Math.max(0, minSpanMm),
        maxSpanMm: Math.max(0, maxSpanMm),
    };
}

interface HorizontalCrossSection {
    minSpanMm: number;
    maxSpanMm: number;
    areaEstMm2: number;
    saturatedHalfAxes: number;
}

/**
 * Multi-slice horizontal cross-section width/area probe (`G2b`) using `SDFCache`
 * along the XY plane at height `z` (`reachMm = 1.0` default). Detects rounded lobes
 * and shallow overhangs whose area flares before merging into greater model bulk.
 */
function measureHorizontalCrossSectionAtZ(
    sdf: SDFCache,
    x: number,
    y: number,
    z: number,
    reachMm: number = 1.0,
): HorizontalCrossSection {
    const numSteps = 5;
    const stepMm = reachMm / numSteps;
    let minSpanMm = 2 * reachMm;
    let maxSpanMm = 0;
    let saturatedHalfAxes = 0;

    for (let axis = 0; axis < TANGENT_AZIMUTH_STEPS; axis++) {
        const tx = TANGENT_AZIMUTH_COS[axis];
        const ty = TANGENT_AZIMUTH_SIN[axis];
        let spanMm = 0;
        for (let sign = 1; sign >= -1; sign -= 2) {
            let prevR = 0;
            let prevD = -0.05;
            let halfReach = reachMm;
            let exitedAir = false;
            for (let s = 1; s <= numSteps; s++) {
                const r = s * stepMm;
                const d = sdf.exactSignedDistanceAt(x + tx * r * sign, y + ty * r * sign, z);
                if (Number.isFinite(d) && d > 0.02) {
                    const denom = d - prevD;
                    const frac = prevD <= 0 && denom > 1e-6 ? Math.min(1, Math.max(0, -prevD / denom)) : 0;
                    halfReach = Math.max(prevR, Math.min(r, prevR + frac * stepMm));
                    exitedAir = true;
                    break;
                }
                prevR = r;
                prevD = Number.isFinite(d) ? d : -0.05;
            }
            if (!exitedAir) saturatedHalfAxes++;
            spanMm += halfReach;
        }
        if (spanMm < minSpanMm) minSpanMm = spanMm;
        if (spanMm > maxSpanMm) maxSpanMm = spanMm;
    }

    const clampedMin = Math.max(0, minSpanMm);
    const clampedMax = Math.max(0, maxSpanMm);
    return {
        minSpanMm: clampedMin,
        maxSpanMm: clampedMax,
        areaEstMm2: (Math.PI / 4) * clampedMin * clampedMax,
        saturatedHalfAxes,
    };
}

export interface SpikeTwigRouterContext {
    mesh: THREE.Mesh;
    sdf: SDFCache;
    draft: SupportState;
    tipIndex?: PlacedTipSpatialIndex;
    defaultTipDiameterMm: number;
    stickVsTwigCutoffMm?: number;
}

export type SpikeTwigRouteResult =
    | {
        kind: 'twig';
        tipDiameterMm: number;
        bridge: ProbeAngledShortBridgeResult;
        failedGate?: undefined;
    }
    | {
        kind: 'spike_open_fallback';
        failedGate: 'G4';
        tipDiameterMm: number;
    }
    | {
        kind: 'reject';
        failedGate: 'G1' | 'G2' | 'G3';
    };

/**
 * 4-gate classifier (`G1`–`G4`) separating discrete downward spikes from flat
 * overhangs, box edges/corners, and concave valleys, and routing valid spikes
 * with a clean lower-body landing to uniform Auto-Twigs (`Q8(a)` >= 0.22 mm).
 */
export function classifyAndRouteSpikeTwig(
    candidate: CandidatePoint,
    ctx: SpikeTwigRouterContext,
): SpikeTwigRouteResult {
    // G1: Discrete tiny non-overhang spike only (never grid infill, cavity interior,
    // braces, overhang-backed regions, or multi-layer growing islands).
    const effectivePeakAreaMm2 = candidate.peakAreaMm2 ?? candidate.islandAreaMm2;
    if (
        candidate.gridPoint
        || candidate.interior
        || candidate.source === 'stabilization'
        || candidate.source === 'reinforcement'
        || candidate.source === 'overhang'
        || candidate.backsOverhangRegion === true
        || candidate.coveredByOverhangId !== undefined
        || candidate.islandAreaMm2 > SPIKE_G1_MAX_AREA_MM2
        || effectivePeakAreaMm2 > SPIKE_G1_MAX_PEAK_AREA_MM2
        || (candidate.isDetached === true && (effectivePeakAreaMm2 > 0.25 || (candidate.unmergedSpanMm ?? 0) > 1.2))
    ) {
        return { kind: 'reject', failedGate: 'G1' };
    }

    const { mesh, sdf, draft, tipIndex, defaultTipDiameterMm, stickVsTwigCutoffMm = 5.0 } = ctx;
    const { tipPos, tipNormal } = candidate;

    // Q8(a): Floor at 0.22 mm so Twig's 0.9x taper yields >= 0.198 mm physical contact.
    const tipDiameterMm = Math.max(
        MIN_CONTACT_TIP_DIAMETER_MM,
        Math.min(candidate.tipDiameterMm ?? defaultTipDiameterMm, SPIKE_TWIG_MAX_TIP_DIAMETER_MM),
    );
    const contactRadiusMm = tipDiameterMm * 0.5;

    // Extract symmetric cap before G2 so faceted cone apices probe perpendicular to cap.nMean.
    const cap = extractSphericalCapDescriptor(
        mesh,
        tipPos,
        DOWNWARD_AXIS,
        contactRadiusMm,
        0,
        _capDescriptorScratch,
    );
    const g2AxisNormal: Vec3 = (cap.downwardTriCount >= 3 && cap.nMean.z <= SPIKE_G3_MAX_MEAN_NZ)
        ? { x: cap.nMean.x, y: cap.nMean.y, z: cap.nMean.z }
        : tipNormal;

    // G2: Isotropic narrowness (0.50 mm reach) + solid core directly above tip.
    const bounds = measureLocalFreeWidthBoundsMm(sdf, tipPos.x, tipPos.y, tipPos.z, g2AxisNormal, SPIKE_G2_PROBE_MM);
    const coreAboveDist = sdf.exactSignedDistanceAt(tipPos.x, tipPos.y, tipPos.z + SPIKE_G2_PROBE_MM);
    if (
        bounds.minSpanMm > SPIKE_G2_MIN_SPAN_MM
        || bounds.maxSpanMm > SPIKE_G2_MAX_SPAN_MM
        || !(coreAboveDist < 0)
    ) {
        return { kind: 'reject', failedGate: 'G2' };
    }

    // G2b: Multi-slice unmerged cross-section growth guard (0.50 mm and 1.00 mm above tip).
    // Rejects overhangs / flared lobes whose cross-section & volume expand before merging
    // into greater model bulk (`saturatedHalfAxes < 6`), while keeping true 70-80 deg spikes.
    const slice50 = measureHorizontalCrossSectionAtZ(sdf, tipPos.x, tipPos.y, tipPos.z + 0.50, 1.0);
    if (
        slice50.saturatedHalfAxes < 6
        && (slice50.minSpanMm > 0.75 || slice50.maxSpanMm > 0.85 || slice50.areaEstMm2 > 0.50)
    ) {
        return { kind: 'reject', failedGate: 'G2' };
    }
    const core100Dist = sdf.exactSignedDistanceAt(tipPos.x, tipPos.y, tipPos.z + 1.00);
    if (core100Dist < 0) {
        const slice100 = measureHorizontalCrossSectionAtZ(sdf, tipPos.x, tipPos.y, tipPos.z + 1.00, 1.0);
        if (slice100.saturatedHalfAxes < 6 && (slice100.minSpanMm > 1.05 || slice100.areaEstMm2 > 1.15)) {
            return { kind: 'reject', failedGate: 'G2' };
        }
    }

    // G3: Steep downward convex cone via PlacementNormalSynthesis spherical cap.
    if (
        cap.downwardTriCount < 3
        || cap.nMean.z > SPIKE_G3_MAX_MEAN_NZ
        || cap.thetaSpreadRad < SPIKE_G3_MIN_SPREAD_RAD
        || cap.concavityRatio > SPIKE_G3_MAX_CONCAVITY
    ) {
        return { kind: 'reject', failedGate: 'G3' };
    }

    // G4: Clear lower-wall short-bridge probe (`twigRadiusMm` matches buildTwig physical radius).
    const twigRadiusMm = (tipDiameterMm * 0.9) * 0.5;
    const bridge = probeAngledShortBridge({
        mesh,
        sdf,
        aPos: tipPos,
        aNormal: g2AxisNormal,
        twigRadiusMm,
        minSpanMm: 0.8,
        maxSpanMm: Math.min(stickVsTwigCutoffMm, 5.0),
        minDropZMm: 0.50,
        maxCantDeg: 45,
        requireInteriorBacking: true,
        isBridgeClear: (a, b, bNorm) => {
            if (tipIndex) {
                if (tipIndex.findConflict(a, tipNormal, twigRadiusMm)) return false;
                if (tipIndex.findConflict(b, bNorm, twigRadiusMm)) return false;
            }
            return !leafConeCrossesSupports(a, b, twigRadiusMm, twigRadiusMm, draft, null, { marginMm: 0.05 });
        },
    });

    if (!bridge) {
        return { kind: 'spike_open_fallback', failedGate: 'G4', tipDiameterMm };
    }

    return { kind: 'twig', tipDiameterMm, bridge };
}
