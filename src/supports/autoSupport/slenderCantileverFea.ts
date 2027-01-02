import {
    DEFAULT_RESIN_TENSILE_STRENGTH_MPA,
    GREEN_RESIN_BULK_MODULUS_MPA,
    greenSectionModulusMpa,
    greenSectionStrengthMpa,
    peelTractionFactorForArea,
    roundBarInertiaMm4,
} from './greenMaterialCalibration';

const DEFAULT_PEEL_PRESSURE_MPA = 0.015;
const DEFAULT_DELTA_TOL_MM = 0.06;
const DEFAULT_LATERAL_FACTOR = 0.25;
const PINNED_NECK_SAFETY_FACTOR = 1.35;
const PINNED_MAX_STEP_MM = 3.2;
const CLAMPED_MIN_STEP_MM = 1.5;
const CLAMPED_MAX_STEP_MM = 18.0;
const BUCKLING_SAFETY_FACTOR = 1.5;

function clamp(v: number, lo: number, hi: number): number {
    return v <= lo ? lo : v >= hi ? hi : v;
}

export interface TipNeckRotationalStiffnessInput {
    tipDiameterMm: number;
    bodyDiameterMm?: number;
    coneLengthMm?: number;
    neckCylLengthMm?: number;
    bulkGreenModulusMpa?: number;
}

export interface TipNeckRotationalStiffnessResult {
    kThetaNmmPerRad: number;
    lNeckEffMm: number;
    iTipMm4: number;
    wTipMm3: number;
    aTipMm2: number;
}

/**
 * Rotational stiffness of a support tip neck (cylindrical neck + linear tapered cone)
 * under pure bending: `k_theta = E_tip * I_tip / L_neck_eff`.
 */
export function computeTipNeckRotationalStiffness(
    input: TipNeckRotationalStiffnessInput,
): TipNeckRotationalStiffnessResult {
    const dTip = Math.max(0.05, input.tipDiameterMm);
    const dBody = Math.max(dTip, input.bodyDiameterMm ?? Math.max(dTip, 0.80));
    const coneLengthMm = Math.max(0, input.coneLengthMm ?? 1.25);
    const neckCylLengthMm = Math.max(0, input.neckCylLengthMm ?? 0.20);
    const bulkGreenModulusMpa = input.bulkGreenModulusMpa ?? GREEN_RESIN_BULK_MODULUS_MPA;

    const iTipMm4 = roundBarInertiaMm4(dTip);
    const wTipMm3 = (Math.PI * dTip ** 3) / 32;
    const aTipMm2 = Math.PI * (dTip * 0.5) ** 2;

    const r = dTip / dBody;
    const lConeEffMm = (coneLengthMm / 3) * r * (1 + r + r * r);
    const lNeckEffMm = Math.max(1e-6, neckCylLengthMm + lConeEffMm);
    const eTipMpa = greenSectionModulusMpa(dTip, bulkGreenModulusMpa);
    const kThetaNmmPerRad = (eTipMpa * iTipMm4) / lNeckEffMm;

    return {
        kThetaNmmPerRad,
        lNeckEffMm,
        iTipMm4,
        wTipMm3,
        aTipMm2,
    };
}

export interface SlenderRungStepInput {
    /** True for pinned-tip inverted pendulum (floating tip); false for moment-restrained/clamped cantilever. */
    pinnedTip: boolean;
    /** Governing minimum cross-section thickness (mm). */
    thicknessMinorMm: number;
    /** Cross-section area (mm^2). Used to derive peel force when `fPeelN` is omitted. */
    areaMm2: number;
    /** Governing minimum second moment of area I_min (mm^4). */
    iGovMm4: number;
    /** Governing section modulus Z_min = I_min / (d_min / 2) (mm^3). Defaults to `2 * iGovMm4 / thicknessMinorMm`. */
    zModGovMm3?: number;
    /** Tilt angle from vertical Z axis (radians, default 0). */
    tiltRad?: number;
    /** Explicit axial/peel force (N). Overrides `peelPressureMpa * areaMm2 * tractionFactor`. */
    fPeelN?: number;
    /** Explicit lateral peel/drag force (N). Overrides `lateralFactor * fPeelN`. */
    fLatN?: number;
    /** Nominal peel pressure at 10 mm^2 reference disc (MPa, default 0.015). */
    peelPressureMpa?: number;
    /** Lateral-to-peel force ratio when `fLatN` is omitted (default 0.25). */
    lateralFactor?: number;
    /** Distributed lateral drag load per unit Z height (N/mm, default 0). */
    dragLoadNPerMm?: number;
    /** Base overturning moment at dz = 0 (N*mm, default 0). */
    baseMomentNmm?: number;
    /** Initial tip eccentricity (mm, default 0). */
    tipEccentricityMm?: number;
    /** Allowable lateral deflection tolerance (mm, default 0.06). */
    deltaTolMm?: number;
    /** Datasheet tensile strength (MPa, default 24). */
    datasheetTensileMpa?: number;
    /** Bulk green resin modulus (MPa, default 850). */
    bulkGreenModulusMpa?: number;

    // --- Pinned-tip neck parameters ---
    /** Support tip diameter at pinned start (mm, default 0.25). */
    tipDiameterMm?: number;
    /** Support body diameter below cone (mm, default max(tipDiameterMm, 0.80)). */
    bodyDiameterMm?: number;
    /** Support tip cone length (mm, default 1.25). */
    coneLengthMm?: number;
    /** Support tip neck cylinder length (mm, default 0.20). */
    neckCylLengthMm?: number;

    // --- Clamped/moment-restrained cantilever parameters ---
    /** True if rigidly clamped to build plate or heavy root (sets etaC = 1.0). */
    rigidBase?: boolean;
    /** Lateral stiffness of bracing couple (N/mm) when not rigidly clamped. */
    kBracePerpNPerMm?: number;
    /** Couple lever height between bracing rungs (mm, default 2.0). */
    hCoupleMm?: number;
    /** Estimated unsupported cantilever span for compliance ratio (mm, default 6.0). */
    lEstMm?: number;
}

export interface SlenderRungStepResult {
    regime: 'pinned_tip' | 'clamped_cantilever';
    /** Final clamped vertical rung spacing deltaZ (mm). */
    deltaZMm: number;
    /** Unclamped critical length (mm). For pinned-tip equals deltaZMm. */
    lCritRawMm: number;
    /** Green-state section modulus used (MPa). */
    eGreenMpa: number;
    /** Green-state section strength used (MPa). */
    sigmaGreenMpa: number;
    /** Effective peel force used (N). */
    fPeelN: number;
    /** Effective lateral force used (N). */
    fLatEffN: number;

    // Pinned-tip diagnostics (populated when pinnedTip = true)
    m0Nmm?: number;
    f1N?: number;
    q2NPerMm?: number;
    dzRockMm?: number;
    dzNeckMm?: number;
    coupleMinMm?: number;
    kThetaNmmPerRad?: number;

    // Clamped cantilever diagnostics (populated when pinnedTip = false)
    etaC?: number;
    lDeflectMm?: number;
    lStressMm?: number;
    lBuckleMm?: number;
}

/**
 * Solve positive root `x > 0` of `q2 * x^3 + f1 * x^2 + m0 * x = rhs`
 * for `q2 >= 0, f1 >= 0, m0 >= 0, rhs > 0`.
 */
function solveMonotoneCubicPositive(q2: number, f1: number, m0: number, rhs: number): number {
    if (!(rhs > 0)) return 0;
    if (q2 <= 1e-18 && f1 <= 1e-18 && m0 <= 1e-18) return Infinity;
    if (q2 <= 1e-18 && f1 <= 1e-18) return rhs / m0;
    if (q2 <= 1e-18) {
        const disc = m0 * m0 + 4 * f1 * rhs;
        return (-m0 + Math.sqrt(Math.max(0, disc))) / (2 * f1);
    }

    let hi = 1.0;
    while ((q2 * hi * hi + f1 * hi + m0) * hi < rhs && hi < 1e4) {
        hi *= 2;
    }
    let lo = 0;
    for (let iter = 0; iter < 50; iter++) {
        const mid = 0.5 * (lo + hi);
        const val = (q2 * mid * mid + f1 * mid + m0) * mid;
        if (val < rhs) lo = mid;
        else hi = mid;
    }
    return 0.5 * (lo + hi);
}

/**
 * Solve positive root `x > 0` of `q2 * x^2 + f1 * x + m0 = rhs`
 * for `q2 >= 0, f1 >= 0, m0 >= 0`.
 */
function solveMonotoneQuadraticPositive(q2: number, f1: number, m0: number, rhs: number): number {
    const rem = rhs - m0;
    if (!(rem > 0)) return 0;
    if (q2 <= 1e-18 && f1 <= 1e-18) return Infinity;
    if (q2 <= 1e-18) return rem / f1;
    const disc = f1 * f1 + 4 * q2 * rem;
    return (-f1 + Math.sqrt(Math.max(0, disc))) / (2 * q2);
}

/**
 * Dual-regime FEA rung-spacing solver for slender sub-volumes:
 * - `pinnedTip = true`: inverted pendulum rocking & tip-neck bending strength.
 * - `pinnedTip = false`: moment-restrained / base-clamped cantilever deflection,
 *   bending stress, and Euler buckling.
 */
export function solveSlenderRungStep(input: SlenderRungStepInput): SlenderRungStepResult {
    const dMin = Math.max(0.05, input.thicknessMinorMm);
    const areaMm2 = Math.max(1e-4, input.areaMm2);
    const iGov = Math.max(1e-9, input.iGovMm4);
    const zModGov = Math.max(1e-9, input.zModGovMm3 ?? (2 * iGov) / dMin);
    const tiltRad = clamp(Math.abs(input.tiltRad ?? 0), 0, (75 * Math.PI) / 180);
    const tanTilt = Math.tan(tiltRad);
    const sinTilt = Math.sin(tiltRad);

    const peelPressureMpa = Math.max(1e-6, input.peelPressureMpa ?? DEFAULT_PEEL_PRESSURE_MPA);
    const fPeel = input.fPeelN !== undefined
        ? Math.max(1e-6, input.fPeelN)
        : Math.max(1e-6, peelPressureMpa * areaMm2 * peelTractionFactorForArea(areaMm2));
    const lateralFactor = Math.max(0, input.lateralFactor ?? DEFAULT_LATERAL_FACTOR);
    const fLatBase = input.fLatN !== undefined
        ? Math.max(0, input.fLatN)
        : lateralFactor * fPeel;

    const thinSectionScale = clamp((1.85 - dMin) / 1.15, 0, 1);
    const defaultDeltaTol = 0.032 + (DEFAULT_DELTA_TOL_MM - 0.032) * (1 - thinSectionScale);
    const deltaTol = Math.max(1e-4, input.deltaTolMm ?? defaultDeltaTol);
    const datasheetTensileMpa = input.datasheetTensileMpa ?? DEFAULT_RESIN_TENSILE_STRENGTH_MPA;
    const bulkGreenModulusMpa = input.bulkGreenModulusMpa ?? GREEN_RESIN_BULK_MODULUS_MPA;
    const eGreen = greenSectionModulusMpa(dMin, bulkGreenModulusMpa);
    const sigmaGreen = greenSectionStrengthMpa(dMin, datasheetTensileMpa);

    if (input.pinnedTip) {
        const tipDiameterMm = Math.max(0.10, input.tipDiameterMm ?? 0.25);
        const neck = computeTipNeckRotationalStiffness({
            tipDiameterMm,
            bodyDiameterMm: input.bodyDiameterMm,
            coneLengthMm: input.coneLengthMm,
            neckCylLengthMm: input.neckCylLengthMm,
            bulkGreenModulusMpa,
        });

        const m0 = Math.max(0, input.baseMomentNmm ?? 0)
            + fPeel * Math.max(0, input.tipEccentricityMm ?? 0);
        const f1 = fPeel * tanTilt + fLatBase;
        const q2 = 0.5 * Math.max(0, input.dragLoadNPerMm ?? 0);

        const dzRockMm = solveMonotoneCubicPositive(q2, f1, m0, neck.kThetaNmmPerRad * deltaTol);

        const sigmaTip = greenSectionStrengthMpa(tipDiameterMm, datasheetTensileMpa);
        const sigmaEff = Math.max(0, sigmaTip / PINNED_NECK_SAFETY_FACTOR - fPeel / neck.aTipMm2);
        const mAllowNmm = sigmaEff * neck.wTipMm3;
        const dzNeckMm = solveMonotoneQuadraticPositive(q2, f1, m0, mAllowNmm);

        const coupleMinMm = Math.max(1.25, 3.5 * tipDiameterMm);
        const deltaZMm = clamp(Math.min(dzRockMm, dzNeckMm), coupleMinMm, PINNED_MAX_STEP_MM);

        return {
            regime: 'pinned_tip',
            deltaZMm,
            lCritRawMm: deltaZMm,
            eGreenMpa: eGreen,
            sigmaGreenMpa: sigmaGreen,
            fPeelN: fPeel,
            fLatEffN: f1,
            m0Nmm: m0,
            f1N: f1,
            q2NPerMm: q2,
            dzRockMm,
            dzNeckMm,
            coupleMinMm,
            kThetaNmmPerRad: neck.kThetaNmmPerRad,
        };
    }

    const dragSpanMm = clamp(input.lEstMm ?? 4.0, 2.0, 4.5);
    const fDragB = 0.5 * Math.max(0, input.dragLoadNPerMm ?? 0) * dragSpanMm * thinSectionScale;
    const fLatEff = Math.max(1e-6, fLatBase + fPeel * sinTilt + fDragB);
    const rigidBase = input.rigidBase ?? (input.kBracePerpNPerMm === undefined);
    let etaC = 1.0;
    if (!rigidBase) {
        const kBracePerp = Math.max(1e-6, input.kBracePerpNPerMm ?? 0.85);
        const hCouple = Math.max(0.25, input.hCoupleMm ?? 2.0);
        const lEst = Math.max(0.5, input.lEstMm ?? 6.0);
        etaC = 1 / (1 + (3 * eGreen * iGov) / (kBracePerp * hCouple * hCouple * lEst));
    }

    const lDeflectMm = Math.cbrt((3 * etaC * eGreen * iGov * deltaTol) / fLatEff);
    const lStressMm = (0.5 * sigmaGreen * zModGov) / fLatEff;
    const lBuckleMm = Math.PI * Math.sqrt((eGreen * iGov) / (4 * BUCKLING_SAFETY_FACTOR * fPeel));

    const lCritRawMm = Math.min(lDeflectMm, lStressMm, lBuckleMm);
    const deltaZMm = clamp(lCritRawMm, CLAMPED_MIN_STEP_MM, CLAMPED_MAX_STEP_MM);

    return {
        regime: 'clamped_cantilever',
        deltaZMm,
        lCritRawMm,
        eGreenMpa: eGreen,
        sigmaGreenMpa: sigmaGreen,
        fPeelN: fPeel,
        fLatEffN: fLatEff,
        etaC,
        lDeflectMm,
        lStressMm,
        lBuckleMm,
    };
}
