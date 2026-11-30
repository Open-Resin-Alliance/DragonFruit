import * as THREE from 'three';
import { INTERSECTED, NOT_INTERSECTED, type MeshBVH } from 'three-mesh-bvh';
import type {
    SubVolumeBranch,
    SubVolumeSliceEnvelope,
} from '../../volumeAnalysis/Islands/types';
import { modelGeometryOf } from './meshStore';
import { LATERAL_PEEL_DRAG_RATIO } from './supportGraphStress';
import { GREEN_RESIN_MODULUS_MPA, NOMINAL_PEEL_PRESSURE_MPA } from './treeSynthesis';

export const MAX_TIP_DEFLECTION_MM = 0.14;
const DEFAULT_BULK_TENSILE_MPA = 24;
const SHEET_ASPECT_THRESHOLD = 5.5;
const SHEET_WIDTH_THRESHOLD_MM = 4.0;
const WIDE_HOLLOW_RADIUS_THRESHOLD_MM = 3.5;
const MIN_ELIGIBLE_SPAN_MM = 4.5;
const MIN_ELIGIBLE_VOL_MM3 = 1.0;
const MIN_SPLIT_SPAN_MM = 6.5;
const MIN_FOLD_LOOP_SPAN_MM = 8.0;
const MIN_AXIAL_SLENDERNESS_RATIO = 4.0;
const F_LAT_EFF_FLOOR_N = 0.002;
const SLICE_Z_BAND_HALF_MM = 0.75;
const CONTOUR_XY_MARGIN_MM = 0.20;
const OBB_XY_MARGIN_MM = 0.20;
const DEFAULT_MAX_RUNGS_PER_BRANCH = 12;
const DEFAULT_MAX_TOTAL_RUNGS = 48;

export interface CantileverQuotaResult {
    eligible: boolean;
    skipReason?: string;
    lDeflectMm: number;
    lStressMm: number;
    lCritMm: number;
    fLatEffN: number;
    nMinSupports: number;
    rungCount: number;
    rungZMm: number[];
}

export interface SlenderStabilizerCrestCandidate {
    tipPos: { x: number; y: number; z: number };
    tipNormal: { x: number; y: number; z: number };
    sideSign: 1 | -1;
    score: number;
}

export interface SlenderStabilizerRung {
    branchId: string;
    zMm: number;
    lCritMm: number;
    hSpanMm: number;
    bottomAnchored: boolean;
    sliceCenterXy: [number, number];
    sliceRadiusMm: number;
    sliceHalfMajorMm: number;
    sliceHalfMinorMm: number;
    candidates: SlenderStabilizerCrestCandidate[];
}

/** Linear-interpolated p-th percentile in [0, 1] over numeric samples. */
function percentileOf(values: readonly number[], p: number): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(1, p)) * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const t = idx - lo;
    return sorted[lo]! * (1 - t) + sorted[hi]! * t;
}

/** True when cross-section is a wide thin sheet rather than a slender stem/blade. */
export function isSheetCrossSection(widthMajorMm: number, thicknessMinorMm: number): boolean {
    const aspect = widthMajorMm / Math.max(0.05, thicknessMinorMm);
    return aspect > SHEET_ASPECT_THRESHOLD && widthMajorMm > SHEET_WIDTH_THRESHOLD_MM;
}

function interpolateSliceEnvelope(
    branch: SubVolumeBranch,
    zMm: number,
): SubVolumeSliceEnvelope {
    const slices = branch.slices;
    if (slices.length === 0) {
        const t = branch.hSpanMm > 1e-6
            ? Math.max(0, Math.min(1, (zMm - branch.zBirthMm) / branch.hSpanMm))
            : 0.5;
        return {
            zMm,
            cXy: [
                branch.cBirthXy[0] + (branch.cMergeXy[0] - branch.cBirthXy[0]) * t,
                branch.cBirthXy[1] + (branch.cMergeXy[1] - branch.cBirthXy[1]) * t,
            ],
            radiusMm: branch.radiusP50Mm,
            halfMajorMm: branch.widthMajorMm * 0.5,
            halfMinorMm: branch.thicknessMinorMm * 0.5,
            areaMm2: branch.areaP50Mm2,
            iMinMm4: branch.iMinP10Mm4,
            iMaxMm4: branch.iMaxP50Mm4,
            hasHole: branch.hasInteriorHole,
            weakAxisXy: branch.weakAxisXy,
        };
    }

    if (zMm <= slices[0]!.zMm) return slices[0]!;
    const last = slices[slices.length - 1]!;
    if (zMm >= last.zMm) return last;

    let lo = 0;
    let hi = slices.length - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (slices[mid]!.zMm <= zMm) lo = mid;
        else hi = mid;
    }

    const a = slices[lo]!;
    const b = slices[hi]!;
    const dz = b.zMm - a.zMm;
    const t = dz > 1e-9 ? Math.max(0, Math.min(1, (zMm - a.zMm) / dz)) : 0;

    // Align weakAxisXy sign before lerping so opposite eigenvectors do not cancel.
    const dotW = a.weakAxisXy[0] * b.weakAxisXy[0] + a.weakAxisXy[1] * b.weakAxisXy[1];
    const bSign = dotW < 0 ? -1 : 1;
    const wx = a.weakAxisXy[0] + (b.weakAxisXy[0] * bSign - a.weakAxisXy[0]) * t;
    const wy = a.weakAxisXy[1] + (b.weakAxisXy[1] * bSign - a.weakAxisXy[1]) * t;
    const wLen = Math.hypot(wx, wy) || 1;
    const cx = a.cXy[0] + (b.cXy[0] - a.cXy[0]) * t;
    const cy = a.cXy[1] + (b.cXy[1] - a.cXy[1]) * t;
    const refSlice = t <= 0.5 ? a : b;
    let contourXy = refSlice.contourXy;
    if (contourXy && contourXy.length >= 6) {
        const shiftX = cx - refSlice.cXy[0];
        const shiftY = cy - refSlice.cXy[1];
        if (Math.hypot(shiftX, shiftY) > 1e-5) {
            const shifted = new Array<number>(contourXy.length);
            for (let i = 0; i < contourXy.length; i += 2) {
                shifted[i] = contourXy[i]! + shiftX;
                shifted[i + 1] = contourXy[i + 1]! + shiftY;
            }
            contourXy = shifted;
        }
    }

    return {
        zMm,
        cXy: [cx, cy],
        radiusMm: a.radiusMm + (b.radiusMm - a.radiusMm) * t,
        halfMajorMm: a.halfMajorMm + (b.halfMajorMm - a.halfMajorMm) * t,
        halfMinorMm: a.halfMinorMm + (b.halfMinorMm - a.halfMinorMm) * t,
        areaMm2: a.areaMm2 + (b.areaMm2 - a.areaMm2) * t,
        iMinMm4: a.iMinMm4 + (b.iMinMm4 - a.iMinMm4) * t,
        iMaxMm4: a.iMaxMm4 + (b.iMaxMm4 - a.iMaxMm4) * t,
        hasHole: t < 0.5 ? a.hasHole : b.hasHole,
        weakAxisXy: [wx / wLen, wy / wLen],
        contourXy,
    };
}

function pointInSliceEnvelope(
    px: number,
    py: number,
    slice: SubVolumeSliceEnvelope,
    obbMarginMm: number,
    contourMarginMm: number,
): boolean {
    const dx = px - slice.cXy[0];
    const dy = py - slice.cXy[1];
    const [wx, wy] = slice.weakAxisXy;
    const wLen = Math.hypot(wx, wy) || 1;
    const nx = wx / wLen;
    const ny = wy / wLen;
    const tx = -ny;
    const ty = nx;
    const minorProj = Math.abs(dx * nx + dy * ny);
    const majorProj = Math.abs(dx * tx + dy * ty);
    if (minorProj > slice.halfMinorMm + obbMarginMm || majorProj > slice.halfMajorMm + obbMarginMm) {
        return false;
    }

    const contour = slice.contourXy;
    if (!contour || contour.length < 6) {
        return true;
    }

    const nPts = contour.length >> 1;
    let inside = false;
    const marginSq = contourMarginMm * contourMarginMm;
    for (let i = 0, j = nPts - 1; i < nPts; j = i++) {
        const xi = contour[i * 2]!;
        const yi = contour[i * 2 + 1]!;
        const xj = contour[j * 2]!;
        const yj = contour[j * 2 + 1]!;
        if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi)) {
            inside = !inside;
        }
        const ex = xj - xi;
        const ey = yj - yi;
        const eLenSq = ex * ex + ey * ey;
        const u = eLenSq > 1e-12
            ? Math.max(0, Math.min(1, ((px - xi) * ex + (py - yi) * ey) / eLenSq))
            : 0;
        const qx = xi + u * ex;
        const qy = yi + u * ey;
        const dSq = (px - qx) * (px - qx) + (py - qy) * (py - qy);
        if (dSq <= marginSq) return true;
    }
    return inside;
}

function isSheetParentChild(
    branch: SubVolumeBranch,
    allBranches: readonly SubVolumeBranch[],
): boolean {
    if (!branch.splitFromParent || allBranches.length === 0) return false;
    const [bx, by] = branch.cBirthXy;
    for (const other of allBranches) {
        if (other === branch || other.id === branch.id) continue;
        if (other.zBirthMm - 0.6 > branch.zBirthMm || other.zMergeMm + 0.6 < branch.zBirthMm) {
            continue;
        }
        let parentSheetWidthMm = 0;
        let hasSheetNearBirth = false;
        let nearestSliceRadiusMm = other.radiusP50Mm;
        let nearestSliceCx = other.cBirthXy[0];
        let nearestSliceCy = other.cBirthXy[1];

        for (const s of other.slices) {
            if (Math.abs(s.zMm - branch.zBirthMm) > 0.6) continue;
            const sw = s.halfMajorMm * 2;
            const st = s.halfMinorMm * 2;
            if (isSheetCrossSection(sw, st)) {
                const dist = Math.hypot(s.cXy[0] - bx, s.cXy[1] - by);
                if (dist <= s.radiusMm + other.widthMajorMm + 0.5) {
                    hasSheetNearBirth = true;
                    parentSheetWidthMm = Math.max(parentSheetWidthMm, sw, other.widthMajorMm);
                    nearestSliceRadiusMm = s.radiusMm;
                    nearestSliceCx = s.cXy[0];
                    nearestSliceCy = s.cXy[1];
                }
            }
        }

        if (!hasSheetNearBirth && isSheetCrossSection(other.widthMajorMm, other.thicknessMinorMm)) {
            const interp = interpolateSliceEnvelope(other, branch.zBirthMm);
            const dist = Math.hypot(interp.cXy[0] - bx, interp.cXy[1] - by);
            if (dist <= interp.radiusMm + other.widthMajorMm + 0.5) {
                hasSheetNearBirth = true;
                parentSheetWidthMm = Math.max(other.widthMajorMm, interp.halfMajorMm * 2);
                nearestSliceRadiusMm = interp.radiusMm;
                nearestSliceCx = interp.cXy[0];
                nearestSliceCy = interp.cXy[1];
            }
        }

        if (
            hasSheetNearBirth &&
            parentSheetWidthMm > branch.widthMajorMm &&
            Math.hypot(nearestSliceCx - bx, nearestSliceCy - by) <= nearestSliceRadiusMm + parentSheetWidthMm + 0.5 &&
            branch.hSpanMm < 3.0 * parentSheetWidthMm
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Evaluate Opt C lateral-drag cantilever FEA and anti-spam gates for a branch.
 * Returns critical unsupported height `L_crit` and filtered rung Z heights.
 */
export function computeSlenderCantileverQuota(
    branch: SubVolumeBranch,
    allBranches: readonly SubVolumeBranch[] = [],
    existingSupports: readonly { x: number; y: number; z: number }[] = [],
    options?: { bulkTensileMpa?: number },
): CantileverQuotaResult {
    const empty = (
        skipReason: string,
        lDeflectMm = 0,
        lStressMm = 0,
        lCritMm = 0,
        fLatEffN = 0,
    ): CantileverQuotaResult => ({
        eligible: false,
        skipReason,
        lDeflectMm,
        lStressMm,
        lCritMm,
        fLatEffN,
        nMinSupports: 0,
        rungCount: 0,
        rungZMm: [],
    });

    if (branch.hSpanMm < MIN_ELIGIBLE_SPAN_MM || branch.volMm3 < MIN_ELIGIBLE_VOL_MM3) {
        return empty('min-span-or-vol');
    }
    if (isSheetCrossSection(branch.widthMajorMm, branch.thicknessMinorMm)) {
        return empty('sheet');
    }
    if (branch.hasInteriorHole && branch.radiusP50Mm > WIDE_HOLLOW_RADIUS_THRESHOLD_MM) {
        return empty('wide-hollow');
    }
    if (branch.splitFromParent && branch.mergedIntoRoot && branch.hSpanMm < MIN_FOLD_LOOP_SPAN_MM) {
        return empty('short-fold-loop');
    }
    if (isSheetParentChild(branch, allBranches)) {
        return empty('sheet-parent-child');
    }

    const [ax, ay, az] = branch.axisUnit;
    const axialSpanMm = branch.hSpanMm / Math.max(0.25, Math.abs(az));
    if (axialSpanMm / Math.max(0.1, branch.thicknessMinorMm) < MIN_AXIAL_SLENDERNESS_RATIO) {
        return empty('non-slender-block');
    }

    const fPeel = NOMINAL_PEEL_PRESSURE_MPA * branch.areaP50Mm2;
    const tanAlpha = Math.hypot(ax, ay) / Math.max(0.15, Math.abs(az));
    const wEff = Math.min(branch.widthMajorMm, 2.0 * branch.radiusP50Mm);
    const qW = NOMINAL_PEEL_PRESSURE_MPA * 0.25;
    const fLatEff = Math.max(
        F_LAT_EFF_FLOOR_N,
        LATERAL_PEEL_DRAG_RATIO * fPeel +
            0.25 * fPeel * Math.min(0.8, tanAlpha) +
            qW * wEff * Math.min(branch.hSpanMm, 10),
    );

    let iGov: number;
    let zModGov: number;
    if (branch.slices.length >= 5) {
        const trim = Math.floor(branch.slices.length * 0.10);
        const coreSlices = branch.slices.slice(trim, branch.slices.length - trim);
        iGov = Math.max(1e-5, percentileOf(coreSlices.map((s) => s.iMinMm4), 0.20));
        zModGov = Math.max(
            1e-5,
            percentileOf(
                coreSlices.map((s) => s.iMinMm4 / Math.max(0.25, s.halfMinorMm)),
                0.20,
            ),
        );
    } else {
        iGov = Math.max(1e-5, branch.iMinP10Mm4);
        const effHalfMinor = Math.max(
            0.25,
            Math.min(
                branch.thicknessMinorMm * 0.5,
                2 * Math.sqrt(iGov / Math.max(0.05, branch.areaP50Mm2)),
            ),
        );
        zModGov = iGov / effHalfMinor;
    }

    const lDeflect = Math.cbrt((3 * GREEN_RESIN_MODULUS_MPA * iGov * MAX_TIP_DEFLECTION_MM) / fLatEff);
    const sigmaTensile = Math.max(0.01, options?.bulkTensileMpa ?? DEFAULT_BULK_TENSILE_MPA);
    const lStress = (0.5 * sigmaTensile * zModGov) / fLatEff;
    const lCrit = Math.min(lDeflect, lStress);

    if (!(branch.hSpanMm > lCrit)) {
        return empty('below-lcrit', lDeflect, lStress, lCrit, fLatEff);
    }
    if (branch.splitFromParent && branch.hSpanMm < Math.max(MIN_SPLIT_SPAN_MM, 1.15 * lCrit)) {
        return empty('below-split-lcrit', lDeflect, lStress, lCrit, fLatEff);
    }

    const aspect = branch.widthMajorMm / Math.max(0.05, branch.thicknessMinorMm);
    // ponytail: compact grounded >=2.0 mm plate-bonded columns (e.g. narrow-rib pedestal) hold below 1.5*L_crit; widen if tall slender post failures arise
    if (
        branch.grounded &&
        branch.bottomAnchored &&
        !branch.splitFromParent &&
        !branch.mergedIntoRoot &&
        branch.thicknessMinorMm >= 2.0 &&
        aspect < 2.0 &&
        tanAlpha < 0.08 &&
        branch.hSpanMm < 1.5 * lCrit
    ) {
        return empty('grounded-compact-pedestal', lDeflect, lStress, lCrit, fLatEff);
    }

    const nMin = 1 + Math.ceil(Math.max(0, branch.hSpanMm - lCrit) / lCrit);
    const rawCount = Math.min(DEFAULT_MAX_RUNGS_PER_BRANCH, Math.max(0, nMin - 1));
    const rungZMm: number[] = [];

    for (let i = 1; i <= rawCount; i++) {
        const zRung = branch.zBirthMm + (i / (rawCount + 1)) * (branch.zMergeMm - branch.zBirthMm);
        const slice = interpolateSliceEnvelope(branch, zRung);
        // Skip wide non-slender foot/cap regions on composite grounded stems.
        if (slice.halfMinorMm * 2 > 3.5 && isSheetCrossSection(slice.halfMajorMm * 2, slice.halfMinorMm * 2)) {
            continue;
        }
        const zTol = 0.55 * lCrit;
        let covered = false;
        for (const s of existingSupports) {
            if (Math.abs(s.z - zRung) > zTol) continue;
            if (pointInSliceEnvelope(s.x, s.y, slice, 0.65, 0.65)) {
                covered = true;
                break;
            }
        }
        if (!covered) {
            rungZMm.push(zRung);
        }
    }

    return {
        eligible: rungZMm.length > 0,
        ...(rungZMm.length === 0 ? { skipReason: 'already-supported' } : {}),
        lDeflectMm: lDeflect,
        lStressMm: lStress,
        lCritMm: lCrit,
        fLatEffN: fLatEff,
        nMinSupports: nMin,
        rungCount: rungZMm.length,
        rungZMm,
    };
}

function getWorldBvh(mesh: THREE.Mesh): MeshBVH | undefined {
    const geom = modelGeometryOf(mesh) as THREE.BufferGeometry & { boundsTree?: MeshBVH };
    return geom?.boundsTree && typeof geom.boundsTree.shapecast === 'function'
        ? geom.boundsTree
        : undefined;
}

function clipTriangleEdgeToZ(
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    zPlane: number,
    out: THREE.Vector3,
): boolean {
    const d0 = p0.z - zPlane;
    const d1 = p1.z - zPlane;
    if ((d0 > 0 && d1 > 0) || (d0 < 0 && d1 < 0)) return false;
    const denom = p1.z - p0.z;
    if (Math.abs(denom) <= 1e-9) return false;
    const t = Math.max(0, Math.min(1, -d0 / denom));
    out.set(
        p0.x + (p1.x - p0.x) * t,
        p0.y + (p1.y - p0.y) * t,
        zPlane,
    );
    return true;
}

function extractCrestsAtZ(
    mesh: THREE.Mesh,
    bvh: MeshBVH,
    invMatrix: THREE.Matrix4,
    detSign: number,
    branch: SubVolumeBranch,
    slice: SubVolumeSliceEnvelope,
    zRung: number,
): SlenderStabilizerCrestCandidate[] {
    const [cx, cy] = slice.cXy;
    const [ax, ay, az] = branch.axisUnit;
    const xyTiltLen = Math.hypot(ax, ay);
    const isTilted = xyTiltLen > 0.03;

    const [wxRaw, wyRaw] = slice.weakAxisXy;
    const wLen = Math.hypot(wxRaw, wyRaw) || 1;
    const wx = wxRaw / wLen;
    const wy = wyRaw / wLen;

    const queryHalfXy = Math.max(slice.halfMajorMm, slice.radiusMm) + 0.65;
    const zMin = zRung - SLICE_Z_BAND_HALF_MM;
    const zMax = zRung + SLICE_Z_BAND_HALF_MM;

    const worldBox = new THREE.Box3(
        new THREE.Vector3(cx - queryHalfXy, cy - queryHalfXy, zMin),
        new THREE.Vector3(cx + queryHalfXy, cy + queryHalfXy, zMax),
    );
    const localQueryBox = worldBox.clone().applyMatrix4(invMatrix);

    const wa = new THREE.Vector3();
    const wb = new THREE.Vector3();
    const wc = new THREE.Vector3();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const nrm = new THREE.Vector3();
    const hitA = new THREE.Vector3();
    const hitB = new THREE.Vector3();
    const sample = new THREE.Vector3();

    // Tilted g_perp = gravity projected orthogonal to upward axisUnit -> points toward tilted underside.
    const gx = isTilted ? (ax / xyTiltLen) * az : 0;
    const gy = isTilted ? (ay / xyTiltLen) * az : 0;
    const gz = isTilted ? -xyTiltLen : 0;

    let bestTilted: SlenderStabilizerCrestCandidate | null = null;
    let bestPosWeak: SlenderStabilizerCrestCandidate | null = null;
    let bestNegWeak: SlenderStabilizerCrestCandidate | null = null;

    bvh.shapecast({
        intersectsBounds: (box) => (localQueryBox.intersectsBox(box) ? INTERSECTED : NOT_INTERSECTED),
        intersectsTriangle: (tri) => {
            wa.copy(tri.a).applyMatrix4(mesh.matrixWorld);
            wb.copy(tri.b).applyMatrix4(mesh.matrixWorld);
            wc.copy(tri.c).applyMatrix4(mesh.matrixWorld);

            const triMinZ = Math.min(wa.z, wb.z, wc.z);
            const triMaxZ = Math.max(wa.z, wb.z, wc.z);
            if (triMaxZ < zMin || triMinZ > zMax) return false;

            ab.subVectors(wb, wa);
            ac.subVectors(wc, wa);
            nrm.crossVectors(ab, ac);
            if (detSign < 0) nrm.negate();
            const nLen = nrm.length();
            if (nLen <= 1e-8) return false;
            nrm.multiplyScalar(1 / nLen);

            if (nrm.z < -0.75 || nrm.z > 0.20) return false;

            // Sample point at zRung intersection if triangle crosses zRung; otherwise centroid inside [zMin, zMax].
            let hitCount = 0;
            if (triMinZ <= zRung && triMaxZ >= zRung) {
                if (clipTriangleEdgeToZ(wa, wb, zRung, hitA)) hitCount++;
                if (clipTriangleEdgeToZ(wb, wc, zRung, hitCount === 0 ? hitA : hitB)) hitCount++;
                if (hitCount < 2 && clipTriangleEdgeToZ(wc, wa, zRung, hitCount === 0 ? hitA : hitB)) hitCount++;
            }
            if (hitCount >= 2) {
                sample.set((hitA.x + hitB.x) * 0.5, (hitA.y + hitB.y) * 0.5, zRung);
            } else {
                sample.set(
                    (wa.x + wb.x + wc.x) / 3,
                    (wa.y + wb.y + wc.y) / 3,
                    (wa.z + wb.z + wc.z) / 3,
                );
                if (sample.z < zMin || sample.z > zMax) return false;
            }

            if (!pointInSliceEnvelope(sample.x, sample.y, slice, OBB_XY_MARGIN_MM, CONTOUR_XY_MARGIN_MM)) {
                return false;
            }

            const rx = sample.x - cx;
            const ry = sample.y - cy;
            const radialDot = rx * nrm.x + ry * nrm.y;

            if (slice.hasHole && Math.hypot(rx, ry) < 0.65 * slice.halfMinorMm && radialDot < 0) {
                return false;
            }
            if (radialDot <= 0) {
                return false;
            }

            const weakDot = nrm.x * wx + nrm.y * wy;

            if (isTilted && nrm.z <= 0.08) {
                const gPerpDot = nrm.x * gx + nrm.y * gy + nrm.z * gz;
                if (gPerpDot >= 0.25) {
                    const score = gPerpDot + 0.25 * Math.abs(weakDot) + 0.1 * Math.max(0, -nrm.z);
                    if (!bestTilted || score > bestTilted.score) {
                        bestTilted = {
                            tipPos: { x: sample.x, y: sample.y, z: sample.z },
                            tipNormal: { x: nrm.x, y: nrm.y, z: nrm.z },
                            sideSign: weakDot >= 0 ? 1 : -1,
                            score,
                        };
                    }
                }
            }

            if (Math.abs(weakDot) >= 0.45) {
                const flatScore = Math.abs(weakDot) - 0.15 * Math.abs(nrm.z) + 0.05 * Math.hypot(rx, ry);
                if (weakDot >= 0) {
                    if (!bestPosWeak || flatScore > bestPosWeak.score) {
                        bestPosWeak = {
                            tipPos: { x: sample.x, y: sample.y, z: sample.z },
                            tipNormal: { x: nrm.x, y: nrm.y, z: nrm.z },
                            sideSign: 1,
                            score: flatScore,
                        };
                    }
                } else {
                    if (!bestNegWeak || flatScore > bestNegWeak.score) {
                        bestNegWeak = {
                            tipPos: { x: sample.x, y: sample.y, z: sample.z },
                            tipNormal: { x: nrm.x, y: nrm.y, z: nrm.z },
                            sideSign: -1,
                            score: flatScore,
                        };
                    }
                }
            }

            return false;
        },
    });

    const out: SlenderStabilizerCrestCandidate[] = [];
    if (bestTilted) {
        out.push(bestTilted);
    }

    const bilateral: SlenderStabilizerCrestCandidate[] = [];
    if (bestPosWeak && bestNegWeak) {
        if ((bestPosWeak as SlenderStabilizerCrestCandidate).score >= (bestNegWeak as SlenderStabilizerCrestCandidate).score) {
            bilateral.push(bestPosWeak, bestNegWeak);
        } else {
            bilateral.push(bestNegWeak, bestPosWeak);
        }
    } else if (bestPosWeak) {
        bilateral.push(bestPosWeak);
    } else if (bestNegWeak) {
        bilateral.push(bestNegWeak);
    }

    for (const c of bilateral) {
        if (
            bestTilted &&
            Math.hypot(
                c.tipPos.x - (bestTilted as SlenderStabilizerCrestCandidate).tipPos.x,
                c.tipPos.y - (bestTilted as SlenderStabilizerCrestCandidate).tipPos.y,
            ) < 0.05
        ) {
            continue;
        }
        out.push(c);
    }
    return out;
}

/**
 * Extract ordered BVH surface crest stabilizer rungs for all FEA-eligible branches.
 */
export function extractSlenderStabilizerRungs(
    mesh: THREE.Mesh,
    branches: readonly SubVolumeBranch[],
    existingSupports: readonly { x: number; y: number; z: number }[] = [],
    options?: { bulkTensileMpa?: number; maxTotalRungs?: number },
): SlenderStabilizerRung[] {
    if (!mesh || branches.length === 0) return [];
    const bvh = getWorldBvh(mesh);
    if (!bvh) return [];

    mesh.updateMatrixWorld(true);
    const invMatrix = mesh.matrixWorld.clone().invert();
    const detSign = mesh.matrixWorld.determinant() < 0 ? -1 : 1;
    const maxTotal = options?.maxTotalRungs ?? DEFAULT_MAX_TOTAL_RUNGS;

    const rungs: SlenderStabilizerRung[] = [];
    for (const branch of branches) {
        if (rungs.length >= maxTotal) break;
        const quota = computeSlenderCantileverQuota(branch, branches, existingSupports, options);
        if (!quota.eligible) continue;

        // Place highest rungs first per branch so upper free spans take priority under budget caps.
        const descZs = [...quota.rungZMm].sort((a, b) => b - a);
        for (const zMm of descZs) {
            if (rungs.length >= maxTotal) break;
            const slice = interpolateSliceEnvelope(branch, zMm);
            const candidates = extractCrestsAtZ(
                mesh,
                bvh,
                invMatrix,
                detSign,
                branch,
                slice,
                zMm,
            );
            if (candidates.length === 0) continue;
            rungs.push({
                branchId: branch.id,
                zMm,
                lCritMm: quota.lCritMm,
                hSpanMm: branch.hSpanMm,
                bottomAnchored: branch.bottomAnchored,
                sliceCenterXy: slice.cXy,
                sliceRadiusMm: slice.radiusMm,
                sliceHalfMajorMm: slice.halfMajorMm,
                sliceHalfMinorMm: slice.halfMinorMm,
                candidates,
            });
        }
    }
    return rungs;
}
