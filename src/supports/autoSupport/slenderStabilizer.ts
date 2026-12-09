import * as THREE from 'three';
import { INTERSECTED, NOT_INTERSECTED, type MeshBVH } from 'three-mesh-bvh';
import type {
    SubVolumeBranch,
    SubVolumeSliceEnvelope,
} from '../../volumeAnalysis/Islands/types';
import { hasSolidSurfaceBridge } from './coverage';
import { DEFAULT_RESIN_TENSILE_STRENGTH_MPA } from './greenMaterialCalibration';
import { modelGeometryOf } from './meshStore';
import { solveSlenderRungStep, type SlenderRungStepResult } from './slenderCantileverFea';
import { LATERAL_PEEL_DRAG_RATIO } from './supportGraphStress';
import { GREEN_RESIN_MODULUS_MPA, NOMINAL_PEEL_PRESSURE_MPA } from './treeSynthesis';

export const MAX_TIP_DEFLECTION_MM = 0.14;
export const POST_ELIGIBLE_RUNG_STEP_SCALE = 0.76;
const SHEET_ASPECT_THRESHOLD = 5.5;
const SHEET_WIDTH_THRESHOLD_MM = 4.0;
const WIDE_HOLLOW_RADIUS_THRESHOLD_MM = 3.5;
const MIN_ELIGIBLE_SPAN_MM = 4.5;
const MIN_ELIGIBLE_VOL_MM3 = 1.0;
const MIN_SPLIT_SPAN_MM = 6.2;
const MIN_FOLD_LOOP_SPAN_MM = 8.0;
const MIN_AXIAL_SLENDERNESS_RATIO = 4.0;
const SLICE_Z_BAND_HALF_MM = 0.75;
const CONTOUR_XY_MARGIN_MM = 0.20;
const OBB_XY_MARGIN_MM = 0.20;
const DEFAULT_MAX_RUNGS_PER_BRANCH = 16;
const DEFAULT_MAX_TOTAL_RUNGS = 64;
const CREST_Z_PROBE_OFFSETS_MM = [0, 0.4, -0.3, 0.8] as const;
const MAX_CREST_NORMAL_Z = 0.31; // cos(72 deg)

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

function orientedObbGapMm(
    px: number,
    py: number,
    slice: SubVolumeSliceEnvelope,
): number {
    const dx = px - slice.cXy[0];
    const dy = py - slice.cXy[1];
    const [wx, wy] = slice.weakAxisXy;
    const wLen = Math.hypot(wx, wy) || 1;
    const nx = wx / wLen;
    const ny = wy / wLen;
    const tx = -ny;
    const ty = nx;
    const minorExcess = Math.max(0, Math.abs(dx * nx + dy * ny) - slice.halfMinorMm);
    const majorExcess = Math.max(0, Math.abs(dx * tx + dy * ty) - slice.halfMajorMm);
    return Math.hypot(minorExcess, majorExcess);
}

function isRigidParentSplit(
    branch: SubVolumeBranch,
    allBranches: readonly SubVolumeBranch[],
): boolean {
    if (!branch.splitFromParent) return false;
    if (branch.birthAreaMm2 < 3.0 || branch.thicknessMinorMm < 1.6) return false;
    if (branch.parentBranchId !== undefined) {
        const parent = allBranches.find((b) => b.id === branch.parentBranchId);
        if (parent) {
            return (
                parent.bottomAnchored ||
                parent.grounded ||
                parent.thicknessMinorMm >= 2.2 ||
                parent.areaP50Mm2 >= 3.5
            );
        }
    }
    return true;
}

function filterOwnedTips(
    branch: SubVolumeBranch,
    existingSupports: readonly { x: number; y: number; z: number }[],
    mesh?: THREE.Mesh,
): Array<{ x: number; y: number; z: number }> {
    const owned: Array<{ x: number; y: number; z: number }> = [];
    for (const s of existingSupports) {
        if (s.z < branch.zBirthMm - 0.25 || s.z > branch.zMergeMm + 0.25) continue;
        const sliceAtS = interpolateSliceEnvelope(branch, s.z);
        if (!pointInSliceEnvelope(s.x, s.y, sliceAtS, 0.22, 0.22)) continue;
        if (
            mesh &&
            !hasSolidSurfaceBridge(mesh, s, {
                x: sliceAtS.cXy[0],
                y: sliceAtS.cXy[1],
                z: s.z,
            })
        ) {
            continue;
        }
        owned.push(s);
    }
    return owned;
}

/**
 * Parent-scoped oriented-gap sheet-child filter.
 * Suppresses pleats/folds directly attached to a wide thin sheet parent while
 * preventing wide capes across an air gap from shadowing separate weapons/limbs.
 */
export function isSheetParentChild(
    branch: SubVolumeBranch,
    allBranches: readonly SubVolumeBranch[],
): boolean {
    if (!branch.splitFromParent || allBranches.length === 0) return false;
    const [bx, by] = branch.cBirthXy;
    const branchHalfMinor = branch.thicknessMinorMm * 0.5;

    for (const other of allBranches) {
        if (other === branch || other.id === branch.id) continue;
        if (branch.parentBranchId !== undefined && other.id !== branch.parentBranchId) {
            continue;
        }
        if (other.zBirthMm - 0.6 > branch.zBirthMm || other.zMergeMm + 0.6 < branch.zBirthMm) {
            continue;
        }

        const otherAtBirth = interpolateSliceEnvelope(other, branch.zBirthMm);
        const sw = otherAtBirth.halfMajorMm * 2;
        const st = otherAtBirth.halfMinorMm * 2;
        if (!isSheetCrossSection(sw, st)) continue;

        const parentSheetWidthMm = Math.max(sw, other.widthMajorMm);
        const parentSheetThicknessMm = Math.max(st, other.thicknessMinorMm);
        if (!(parentSheetWidthMm > branch.widthMajorMm)) continue;

        const birthGapMm = orientedObbGapMm(bx, by, otherAtBirth) - branchHalfMinor;
        if (birthGapMm > 0.60) continue;

        if (branch.hSpanMm < Math.min(5.0, 1.2 * parentSheetThicknessMm)) {
            return true;
        }

        const zCheck = Math.min(branch.zMergeMm, other.zMergeMm, branch.zBirthMm + 3.0);
        const branchAtCheck = interpolateSliceEnvelope(branch, zCheck);
        const otherAtCheck = interpolateSliceEnvelope(other, zCheck);
        const checkGapMm =
            orientedObbGapMm(branchAtCheck.cXy[0], branchAtCheck.cXy[1], otherAtCheck) -
            branchAtCheck.halfMinorMm;
        if (checkGapMm <= 0.80 && branch.hSpanMm < 3.0 * parentSheetWidthMm) {
            return true;
        }
    }
    return false;
}

interface BranchFeaEval {
    eligible: boolean;
    skipReason?: string;
    isPinnedTip: boolean;
    rigidBase: boolean;
    iGov: number;
    zModGov: number;
    tiltRad: number;
    dragLoadNPerMm: number;
    bulkTensileMpa: number;
    firstStep?: SlenderRungStepResult;
    lDeflectMm: number;
    lStressMm: number;
    lCritMm: number;
    fLatEffN: number;
    ownedTips: Array<{ x: number; y: number; z: number }>;
}

function solveBranchStep(
    branch: SubVolumeBranch,
    evalCtx: Pick<BranchFeaEval, 'rigidBase' | 'iGov' | 'zModGov' | 'tiltRad' | 'dragLoadNPerMm' | 'bulkTensileMpa'>,
    zSupported: number,
    hasMomentRestraint: boolean,
): SlenderRungStepResult {
    const pinnedTip = !hasMomentRestraint;
    const thinSectionScale = Math.max(0, Math.min(1, (1.85 - branch.thicknessMinorMm) / 1.15));
    return solveSlenderRungStep({
        pinnedTip,
        thicknessMinorMm: branch.thicknessMinorMm,
        areaMm2: branch.areaP50Mm2,
        iGovMm4: evalCtx.iGov,
        zModGovMm3: evalCtx.zModGov,
        tiltRad: evalCtx.tiltRad,
        peelPressureMpa: NOMINAL_PEEL_PRESSURE_MPA,
        lateralFactor: LATERAL_PEEL_DRAG_RATIO + (0.22 - LATERAL_PEEL_DRAG_RATIO) * thinSectionScale,
        dragLoadNPerMm: evalCtx.dragLoadNPerMm,
        datasheetTensileMpa: evalCtx.bulkTensileMpa,
        bulkGreenModulusMpa: GREEN_RESIN_MODULUS_MPA,
        rigidBase: evalCtx.rigidBase,
        kBracePerpNPerMm: evalCtx.rigidBase ? undefined : 0.85,
        hCoupleMm: Math.max(1.60, Math.min(6.00, zSupported - branch.zBirthMm)),
        lEstMm: Math.max(1.80, Math.min(6.00, branch.zMergeMm - zSupported)),
    });
}

function evaluateBranchFea(
    branch: SubVolumeBranch,
    allBranches: readonly SubVolumeBranch[],
    existingSupports: readonly { x: number; y: number; z: number }[],
    options?: { bulkTensileMpa?: number; mesh?: THREE.Mesh },
): BranchFeaEval {
    const fail = (
        skipReason: string,
        lDeflectMm = 0,
        lStressMm = 0,
        lCritMm = 0,
        fLatEffN = 0,
    ): BranchFeaEval => ({
        eligible: false,
        skipReason,
        isPinnedTip: false,
        rigidBase: false,
        iGov: 0,
        zModGov: 0,
        tiltRad: 0,
        dragLoadNPerMm: 0,
        bulkTensileMpa: Math.max(0.01, options?.bulkTensileMpa ?? DEFAULT_RESIN_TENSILE_STRENGTH_MPA),
        lDeflectMm,
        lStressMm,
        lCritMm,
        fLatEffN,
        ownedTips: [],
    });

    const [ax, ay, az] = branch.axisUnit;
    const sArc = branch.arcLengthMm ?? (branch.hSpanMm / Math.max(0.25, Math.abs(az)));
    const lambda = sArc / Math.max(0.05, branch.thicknessMinorMm);
    const spanOk = branch.hSpanMm >= MIN_ELIGIBLE_SPAN_MM || (!branch.bottomAnchored && sArc >= 3.2);
    const volOk = branch.volMm3 >= MIN_ELIGIBLE_VOL_MM3 || (lambda >= 6.5 && branch.volMm3 >= 0.15);
    if (!spanOk || !volOk) {
        return fail('min-span-or-vol');
    }
    if (isSheetCrossSection(branch.widthMajorMm, branch.thicknessMinorMm)) {
        return fail('sheet');
    }
    if (branch.hasInteriorHole && branch.radiusP50Mm > WIDE_HOLLOW_RADIUS_THRESHOLD_MM) {
        return fail('wide-hollow');
    }
    if (branch.splitFromParent && branch.mergedIntoRoot && branch.hSpanMm < MIN_FOLD_LOOP_SPAN_MM) {
        return fail('short-fold-loop');
    }
    if (isSheetParentChild(branch, allBranches)) {
        return fail('sheet-parent-child');
    }

    const axialSpanMm = branch.hSpanMm / Math.max(0.25, Math.abs(az));
    if (axialSpanMm / Math.max(0.1, branch.thicknessMinorMm) < MIN_AXIAL_SLENDERNESS_RATIO) {
        return fail('non-slender-block');
    }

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

    const ownedTips = filterOwnedTips(branch, existingSupports, options?.mesh);
    const birthTips = ownedTips.filter((s) => s.z <= branch.zBirthMm + 0.85);
    const birthSupportCount = birthTips.length;
    let maxBirthPairwiseSpanMm = 0;
    for (let i = 0; i < birthTips.length; i++) {
        for (let j = i + 1; j < birthTips.length; j++) {
            const d = Math.hypot(
                birthTips[i]!.x - birthTips[j]!.x,
                birthTips[i]!.y - birthTips[j]!.y,
                birthTips[i]!.z - birthTips[j]!.z,
            );
            if (d > maxBirthPairwiseSpanMm) maxBirthPairwiseSpanMm = d;
        }
    }

    const rigidParentSplit = isRigidParentSplit(branch, allBranches);
    const isPinnedTip =
        !branch.bottomAnchored &&
        !branch.splitFromParent &&
        branch.birthAreaMm2 < 3.5 &&
        branch.thicknessMinorMm < 2.2 &&
        (birthSupportCount < 2 || maxBirthPairwiseSpanMm < 1.2);
    const rigidBase =
        branch.bottomAnchored ||
        rigidParentSplit ||
        (!branch.splitFromParent && branch.thicknessMinorMm >= 2.2 && branch.birthAreaMm2 >= 3.5) ||
        (!isPinnedTip && !branch.splitFromParent && birthSupportCount >= 2 && maxBirthPairwiseSpanMm >= 1.2 && branch.thicknessMinorMm >= 1.85);

    const tiltRad = Math.acos(Math.max(0, Math.min(1, Math.abs(az))));
    const wEff = Math.min(branch.widthMajorMm, 2.0 * branch.radiusP50Mm);
    const dragLoadNPerMm = NOMINAL_PEEL_PRESSURE_MPA * 0.25 * wEff;
    const bulkTensileMpa = Math.max(0.01, options?.bulkTensileMpa ?? DEFAULT_RESIN_TENSILE_STRENGTH_MPA);

    const baseCtx = {
        rigidBase,
        iGov,
        zModGov,
        tiltRad,
        dragLoadNPerMm,
        bulkTensileMpa,
    };
    const firstStep = solveBranchStep(branch, baseCtx, branch.zBirthMm, !isPinnedTip);
    const lCrit = isPinnedTip ? firstStep.deltaZMm : firstStep.lCritRawMm;
    const lDeflect = firstStep.lDeflectMm ?? firstStep.dzRockMm ?? lCrit;
    const lStress = firstStep.lStressMm ?? firstStep.dzNeckMm ?? lCrit;
    const fLatEff = firstStep.fLatEffN;

    if (!(branch.hSpanMm > lCrit)) {
        return fail('below-lcrit', lDeflect, lStress, lCrit, fLatEff);
    }
    if (branch.splitFromParent && branch.hSpanMm < Math.max(MIN_SPLIT_SPAN_MM, 1.05 * lCrit)) {
        return fail('below-split-lcrit', lDeflect, lStress, lCrit, fLatEff);
    }

    const tanAlpha = Math.hypot(ax, ay) / Math.max(0.15, Math.abs(az));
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
        return fail('grounded-compact-pedestal', lDeflect, lStress, lCrit, fLatEff);
    }

    return {
        eligible: true,
        isPinnedTip,
        rigidBase,
        iGov,
        zModGov,
        tiltRad,
        dragLoadNPerMm,
        bulkTensileMpa,
        firstStep,
        lDeflectMm: lDeflect,
        lStressMm: lStress,
        lCritMm: lCrit,
        fLatEffN: fLatEff,
        ownedTips,
    };
}

/**
 * Evaluate dual-regime green-state cantilever FEA and anti-spam gates for a branch.
 * Returns critical unsupported height `L_crit` and causally-filtered bottom-up rung Z heights.
 */
export function computeSlenderCantileverQuota(
    branch: SubVolumeBranch,
    allBranches: readonly SubVolumeBranch[] = [],
    existingSupports: readonly { x: number; y: number; z: number }[] = [],
    options?: { bulkTensileMpa?: number; mesh?: THREE.Mesh },
): CantileverQuotaResult {
    const evalCtx = evaluateBranchFea(branch, allBranches, existingSupports, options);
    if (!evalCtx.eligible) {
        return {
            eligible: false,
            skipReason: evalCtx.skipReason,
            lDeflectMm: evalCtx.lDeflectMm,
            lStressMm: evalCtx.lStressMm,
            lCritMm: evalCtx.lCritMm,
            fLatEffN: evalCtx.fLatEffN,
            nMinSupports: 0,
            rungCount: 0,
            rungZMm: [],
        };
    }

    const rungZMm: number[] = [];
    let zSupported = branch.zBirthMm;
    let hasMomentRestraint = !evalCtx.isPinnedTip;
    let iterations = 0;
    const maxIterations = DEFAULT_MAX_RUNGS_PER_BRANCH * 4;

    while (
        rungZMm.length < DEFAULT_MAX_RUNGS_PER_BRANCH &&
        iterations < maxIterations
    ) {
        iterations++;
        const step = solveBranchStep(branch, evalCtx, zSupported, hasMomentRestraint);
        const minStepMm = !hasMomentRestraint ? (step.coupleMinMm ?? 1.25) : 1.15;
        const effDeltaZMm = Math.max(minStepMm, step.deltaZMm * POST_ELIGIBLE_RUNG_STEP_SCALE);
        const topLimitZ = branch.zMergeMm - 0.45;
        let zTarget = zSupported + effDeltaZMm;
        if (zTarget > topLimitZ) {
            const remSpan = topLimitZ - zSupported;
            if (remSpan >= Math.max(1.40, 0.58 * effDeltaZMm) && topLimitZ >= zSupported + 1.15) {
                zTarget = topLimitZ;
            } else {
                break;
            }
        }

        const coupleMinMm = !hasMomentRestraint ? (step.coupleMinMm ?? 1.25) : 0.40;
        const minCoverZ = Math.max(zSupported + 0.40, branch.zBirthMm + coupleMinMm);
        const maxCoverZ = zTarget + 0.25;
        let maxCoveredZ = -Infinity;
        for (const s of evalCtx.ownedTips) {
            if (s.z >= minCoverZ && s.z <= maxCoverZ) {
                if (s.z > maxCoveredZ) maxCoveredZ = s.z;
            }
        }
        if (maxCoveredZ > -Infinity) {
            zSupported = Math.max(zSupported + 0.40, maxCoveredZ);
            hasMomentRestraint = true;
            continue;
        }

        const slice = interpolateSliceEnvelope(branch, zTarget);
        // Skip wide non-slender foot/cap regions on composite grounded stems.
        if (slice.halfMinorMm * 2 > 3.5 && isSheetCrossSection(slice.halfMajorMm * 2, slice.halfMinorMm * 2)) {
            zSupported = zTarget;
            continue;
        }

        rungZMm.push(zTarget);
        zSupported = zTarget;
        hasMomentRestraint = true;
    }

    const nMin = 1 + Math.max(rungZMm.length, Math.ceil(Math.max(0, branch.hSpanMm - evalCtx.lCritMm) / Math.max(0.5, evalCtx.lCritMm)));

    return {
        eligible: rungZMm.length > 0,
        ...(rungZMm.length === 0 ? { skipReason: 'already-supported' } : {}),
        lDeflectMm: evalCtx.lDeflectMm,
        lStressMm: evalCtx.lStressMm,
        lCritMm: evalCtx.lCritMm,
        fLatEffN: evalCtx.fLatEffN,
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

            if (nrm.z < -0.75 || nrm.z > MAX_CREST_NORMAL_Z) return false;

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

            if (isTilted && nrm.z <= MAX_CREST_NORMAL_Z) {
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

export interface CausalRungPlacementFeedback {
    placed: boolean;
    zPlacedMm?: number;
}

function extractCrestsNearZ(
    mesh: THREE.Mesh,
    bvh: MeshBVH,
    invMatrix: THREE.Matrix4,
    detSign: number,
    branch: SubVolumeBranch,
    zTarget: number,
): { zMm: number; slice: SubVolumeSliceEnvelope; candidates: SlenderStabilizerCrestCandidate[] } | null {
    for (const dz of CREST_Z_PROBE_OFFSETS_MM) {
        const zProbe = zTarget + dz;
        if (zProbe < branch.zBirthMm + 0.15 || zProbe > branch.zMergeMm - 0.15) continue;
        const slice = interpolateSliceEnvelope(branch, zProbe);
        if (slice.halfMinorMm * 2 > 3.5 && isSheetCrossSection(slice.halfMajorMm * 2, slice.halfMinorMm * 2)) {
            continue;
        }
        const candidates = extractCrestsAtZ(
            mesh,
            bvh,
            invMatrix,
            detSign,
            branch,
            slice,
            zProbe,
        );
        if (candidates.length > 0) {
            return { zMm: zProbe, slice, candidates };
        }
    }
    return null;
}

/**
 * Causal bottom-up stabilizer march with per-rung placement feedback.
 * Advances `zSupported` to `zPlaced` and enables moment restraint on success;
 * advances by `+0.60 mm` without setting moment restraint when routing fails.
 */
export function visitCausalSlenderStabilizerRungs(
    mesh: THREE.Mesh,
    branches: readonly SubVolumeBranch[],
    existingSupports: readonly { x: number; y: number; z: number }[] = [],
    onRung: (rung: SlenderStabilizerRung) => CausalRungPlacementFeedback,
    options?: { bulkTensileMpa?: number; maxTotalRungs?: number },
): void {
    if (!mesh || branches.length === 0) return;
    const bvh = getWorldBvh(mesh);
    if (!bvh) return;

    mesh.updateMatrixWorld(true);
    const invMatrix = mesh.matrixWorld.clone().invert();
    const detSign = mesh.matrixWorld.determinant() < 0 ? -1 : 1;
    const maxTotal = options?.maxTotalRungs ?? DEFAULT_MAX_TOTAL_RUNGS;

    let totalEmitted = 0;
    for (const branch of branches) {
        if (totalEmitted >= maxTotal) break;
        const evalCtx = evaluateBranchFea(branch, branches, existingSupports, {
            bulkTensileMpa: options?.bulkTensileMpa,
            mesh,
        });
        if (!evalCtx.eligible) continue;

        let zSupported = branch.zBirthMm;
        let hasMomentRestraint = !evalCtx.isPinnedTip;
        let branchRungs = 0;
        let iterations = 0;
        const maxIterations = DEFAULT_MAX_RUNGS_PER_BRANCH * 6;

        while (
            totalEmitted < maxTotal &&
            branchRungs < DEFAULT_MAX_RUNGS_PER_BRANCH &&
            iterations < maxIterations
        ) {
            iterations++;
            const step = solveBranchStep(branch, evalCtx, zSupported, hasMomentRestraint);
            const minStepMm = !hasMomentRestraint ? (step.coupleMinMm ?? 1.25) : 1.15;
            const effDeltaZMm = Math.max(minStepMm, step.deltaZMm * POST_ELIGIBLE_RUNG_STEP_SCALE);
            const topLimitZ = branch.zMergeMm - 0.45;
            let zTarget = zSupported + effDeltaZMm;
            if (zTarget > topLimitZ) {
                const remSpan = topLimitZ - zSupported;
                if (remSpan >= Math.max(1.40, 0.58 * effDeltaZMm) && topLimitZ >= zSupported + 1.15) {
                    zTarget = topLimitZ;
                } else {
                    break;
                }
            }

            const coupleMinMm = !hasMomentRestraint ? (step.coupleMinMm ?? 1.25) : 0.40;
            const minCoverZ = Math.max(zSupported + 0.40, branch.zBirthMm + coupleMinMm);
            const maxCoverZ = zTarget + 0.25;
            let maxCoveredZ = -Infinity;
            for (const s of evalCtx.ownedTips) {
                if (s.z >= minCoverZ && s.z <= maxCoverZ) {
                    if (s.z > maxCoveredZ) maxCoveredZ = s.z;
                }
            }
            if (maxCoveredZ > -Infinity) {
                zSupported = Math.max(zSupported + 0.40, maxCoveredZ);
                hasMomentRestraint = true;
                continue;
            }

            const probed = extractCrestsNearZ(mesh, bvh, invMatrix, detSign, branch, zTarget);
            if (!probed) {
                zSupported += 0.60;
                continue;
            }

            const rung: SlenderStabilizerRung = {
                branchId: branch.id,
                zMm: probed.zMm,
                lCritMm: evalCtx.lCritMm,
                hSpanMm: branch.hSpanMm,
                bottomAnchored: branch.bottomAnchored,
                sliceCenterXy: probed.slice.cXy,
                sliceRadiusMm: probed.slice.radiusMm,
                sliceHalfMajorMm: probed.slice.halfMajorMm,
                sliceHalfMinorMm: probed.slice.halfMinorMm,
                candidates: probed.candidates,
            };

            const feedback = onRung(rung);
            if (feedback.placed) {
                zSupported = Math.max(zSupported + 0.40, feedback.zPlacedMm ?? probed.zMm);
                hasMomentRestraint = true;
                branchRungs++;
                totalEmitted++;
            } else {
                zSupported += 0.60;
            }
        }
    }
}

/**
 * Extract ordered causal bottom-up BVH surface crest stabilizer rungs for all FEA-eligible branches.
 */
export function extractSlenderStabilizerRungs(
    mesh: THREE.Mesh,
    branches: readonly SubVolumeBranch[],
    existingSupports: readonly { x: number; y: number; z: number }[] = [],
    options?: { bulkTensileMpa?: number; maxTotalRungs?: number },
): SlenderStabilizerRung[] {
    const rungs: SlenderStabilizerRung[] = [];
    visitCausalSlenderStabilizerRungs(
        mesh,
        branches,
        existingSupports,
        (rung) => {
            rungs.push(rung);
            return { placed: true, zPlacedMm: rung.zMm };
        },
        options,
    );
    return rungs;
}

/**
 * Extract deduplicated, sorted face indices on FEA-eligible slender protrusions
 * in the 0°–90° downward surface normal band (zero top wrap) for the pale
 * periwinkle viewport overlay layered under overhang paint.
 */
export function extractSlenderProtrusionPaintTriangles(
    mesh: THREE.Mesh,
    branches: readonly SubVolumeBranch[],
    options?: {
        bulkTensileMpa?: number;
        selfSupportAngleDeg?: number;
        minNormalZ?: number;
        maxNormalZ?: number;
    },
): Uint32Array {
    if (!mesh || branches.length === 0) return new Uint32Array(0);
    const geom = modelGeometryOf(mesh) as THREE.BufferGeometry & { boundsTree?: MeshBVH };
    const posAttr = geom?.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!posAttr || posAttr.count < 3) return new Uint32Array(0);

    if (mesh.matrixAutoUpdate) {
        mesh.updateMatrixWorld(true);
    }

    const eligibleBranches = branches.filter(
        (b) =>
            computeSlenderCantileverQuota(b, branches, [], {
                mesh,
                bulkTensileMpa: options?.bulkTensileMpa,
            }).eligible,
    );
    if (eligibleBranches.length === 0) return new Uint32Array(0);

    const minNormalZ = options?.minNormalZ ?? -1.0;
    const maxNormalZ = options?.maxNormalZ ?? 0.0;

    const invMatrix = mesh.matrixWorld.clone().invert();
    const detSign = mesh.matrixWorld.determinant() < 0 ? -1 : 1;
    const bvh = getWorldBvh(mesh);
    const indexAttr = geom.getIndex();

    const wa = new THREE.Vector3();
    const wb = new THREE.Vector3();
    const wc = new THREE.Vector3();
    const la = new THREE.Vector3();
    const lb = new THREE.Vector3();
    const lc = new THREE.Vector3();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const nrm = new THREE.Vector3();

    const hitSet = new Set<number>();

    for (const branch of eligibleBranches) {
        const zLo = branch.zBirthMm - 0.15;
        const zHi = branch.zMergeMm - 0.10;
        if (zHi <= zLo) continue;

        let minX = Math.min(branch.cBirthXy[0], branch.cMergeXy[0]);
        let maxX = Math.max(branch.cBirthXy[0], branch.cMergeXy[0]);
        let minY = Math.min(branch.cBirthXy[1], branch.cMergeXy[1]);
        let maxY = Math.max(branch.cBirthXy[1], branch.cMergeXy[1]);
        let maxPadXy = Math.max(branch.widthMajorMm * 0.5, branch.radiusP50Mm) + 0.65;

        for (const s of branch.slices) {
            if (s.cXy[0] < minX) minX = s.cXy[0];
            if (s.cXy[0] > maxX) maxX = s.cXy[0];
            if (s.cXy[1] < minY) minY = s.cXy[1];
            if (s.cXy[1] > maxY) maxY = s.cXy[1];
            const pad = Math.max(s.halfMajorMm, s.radiusMm) + 0.65;
            if (pad > maxPadXy) maxPadXy = pad;
        }

        const worldBox = new THREE.Box3(
            new THREE.Vector3(minX - maxPadXy, minY - maxPadXy, zLo),
            new THREE.Vector3(maxX + maxPadXy, maxY + maxPadXy, zHi),
        );
        const localQueryBox = worldBox.clone().applyMatrix4(invMatrix);

        const [ax, ay, az] = branch.axisUnit;
        const xyTiltLen = Math.hypot(ax, ay);
        const isTilted = xyTiltLen > 0.03;
        const gx = isTilted ? (ax / xyTiltLen) * az : 0;
        const gy = isTilted ? (ay / xyTiltLen) * az : 0;
        const gz = isTilted ? -xyTiltLen : 0;

        const testTriangle = (
            aLocal: THREE.Vector3,
            bLocal: THREE.Vector3,
            cLocal: THREE.Vector3,
            faceIndex: number,
        ): void => {
            if (hitSet.has(faceIndex)) return;
            wa.copy(aLocal).applyMatrix4(mesh.matrixWorld);
            wb.copy(bLocal).applyMatrix4(mesh.matrixWorld);
            wc.copy(cLocal).applyMatrix4(mesh.matrixWorld);

            const cz = (wa.z + wb.z + wc.z) / 3;
            if (cz < zLo || cz > zHi) return;

            ab.subVectors(wb, wa);
            ac.subVectors(wc, wa);
            nrm.crossVectors(ab, ac);
            if (detSign < 0) nrm.negate();
            const nLen = nrm.length();
            if (nLen <= 1e-8) return;
            nrm.multiplyScalar(1 / nLen);

            if (nrm.z < minNormalZ || nrm.z > maxNormalZ) return;

            const slice = interpolateSliceEnvelope(branch, cz);
            if (slice.halfMinorMm * 2 > 3.5 && isSheetCrossSection(slice.halfMajorMm * 2, slice.halfMinorMm * 2)) {
                return;
            }

            const cxTri = (wa.x + wb.x + wc.x) / 3;
            const cyTri = (wa.y + wb.y + wc.y) / 3;
            if (!pointInSliceEnvelope(cxTri, cyTri, slice, OBB_XY_MARGIN_MM, CONTOUR_XY_MARGIN_MM)) {
                return;
            }

            if (Math.hypot(nrm.x, nrm.y) > 0.15) {
                const rx = cxTri - slice.cXy[0];
                const ry = cyTri - slice.cXy[1];
                const radialDot = rx * nrm.x + ry * nrm.y;
                if (radialDot <= 0) return;
            }

            if (nrm.z <= -0.174) {
                hitSet.add(faceIndex);
                return;
            }

            const [wxRaw, wyRaw] = slice.weakAxisXy;
            const wLen = Math.hypot(wxRaw, wyRaw) || 1;
            const wx = wxRaw / wLen;
            const wy = wyRaw / wLen;
            const weakDot = nrm.x * wx + nrm.y * wy;
            const gPerpDot = isTilted ? (nrm.x * gx + nrm.y * gy + nrm.z * gz) : 0;

            if ((isTilted && gPerpDot >= 0.15) || Math.abs(weakDot) >= 0.40) {
                hitSet.add(faceIndex);
            }
        };

        if (bvh) {
            bvh.shapecast({
                intersectsBounds: (box) => (localQueryBox.intersectsBox(box) ? INTERSECTED : NOT_INTERSECTED),
                intersectsTriangle: (tri, faceIndex) => {
                    testTriangle(tri.a, tri.b, tri.c, faceIndex);
                    return false;
                },
            });
        } else {
            const triCount = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(posAttr.count / 3);
            for (let fi = 0; fi < triCount; fi++) {
                const i0 = indexAttr ? indexAttr.getX(fi * 3) : fi * 3;
                const i1 = indexAttr ? indexAttr.getX(fi * 3 + 1) : fi * 3 + 1;
                const i2 = indexAttr ? indexAttr.getX(fi * 3 + 2) : fi * 3 + 2;
                la.fromBufferAttribute(posAttr, i0);
                lb.fromBufferAttribute(posAttr, i1);
                lc.fromBufferAttribute(posAttr, i2);
                testTriangle(la, lb, lc, fi);
            }
        }
    }

    if (hitSet.size === 0) return new Uint32Array(0);
    const sorted = Array.from(hitSet).sort((a, b) => a - b);
    return Uint32Array.from(sorted);
}
