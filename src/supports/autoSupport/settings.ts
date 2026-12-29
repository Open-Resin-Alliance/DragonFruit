import {
    INITIAL_ISLAND_RING_RADIUS_MM,
    MIN_LEAF_FAN_RADIUS_MM,
    MINIMA_RING_COUNT,
} from './constants';
import type { PlacementNormalSynthesisMode } from './types';
import type { DetectedIsland, PlacementSuppressionReason } from '@/volumeAnalysis/Islands/types';
import {
    AUTO_BRACING_CONSTRAINTS,
    createDefaultAutoBracingSettings,
    type AutoBracingPattern,
    type AutoBracingSettings,
} from '../autoBracing/settings';

export interface AutoSupportBracingSettings {
    enabled: boolean;
    braceDiameterMm: number;
    initialPattern: AutoBracingPattern;
    initialDistanceMm: number;
    repeatingPattern: AutoBracingPattern;
    patternIntervalMm: number;
    maxBraceLengthMm: number;
    seedSpacingMm: number;
}


/**
 * The seven numbers a run sizes every shaft, tip and root from.
 *
 * Stored directly on each auto-support preset as self-contained data; a user
 * can copy values from a Support Studio preset once via the settings UI without
 * keeping an ongoing link to that preset.
 */
export interface SizingBand {
    shaftDiameterMm: number;
    tipContactDiameterMm: number;
    tipLengthMm: number;
    tipPenetrationMm: number;
    rootDiameterMm: number;
    rootDiskHeightMm: number;
    rootConeHeightMm: number;
}

export type SizingBandFieldKey = keyof SizingBand;

/** The four support needs a category preset can tune independently. */
export const AUTO_SUPPORT_SIZING_CATEGORIES = ['island', 'reinforcement', 'overhang', 'stabilization'] as const;
export type AutoSupportSizingCategory = typeof AUTO_SUPPORT_SIZING_CATEGORIES[number];

/** Optional category overrides; missing fields inherit the global autoSupport block. */
export interface AutoSupportCategoryPreset {
    /** Support Studio preset id for this category's tip, shaft and roots. */
    sizingPreset?: string;
    /**
     * Per-field sizing overrides for this category. Missing fields inherit the
     * category's Support Studio preset, then the global sizingBand.
     */
    sizingBand?: Partial<SizingBand>;
    /** Per-field shaft and contact diameter bounds for this category. */
    sizingBounds?: SizingBounds;
    islandCoverageSlider?: number;
    areaPerSupportMm2?: number;
    overhangSelfSupportAngleDeg?: number;
    reinforcementRingRadiusMm?: number;
    reinforcementRingCount?: number;
    stabilizationSpacingMm?: number;
    stabilizationButtressSpacingMm?: number;
}

export type AutoSupportStructureStyle = 'tree' | 'hybrid' | 'lattice';

/**
 * Structure styles still accepted by persisted settings and the engine, but
 * temporarily unavailable in the UI while their scaffold generation is reworked.
 */
export const DISABLED_STRUCTURE_STYLES: Record<AutoSupportStructureStyle, boolean> = {
    tree: false,
    hybrid: true,
    lattice: true,
};

/** Collapse a parked structure style to Tree for an automatic-support run or save. */
export function withAvailableStructureStyle(settings: AutoSupportSettings): AutoSupportSettings {
    return DISABLED_STRUCTURE_STYLES[settings.structureStyle]
        ? { ...settings, structureStyle: 'tree' }
        : settings;
}

/**
 * The three factory Support Studio presets, whose bands `SIZING_BANDS` mirrors.
 * `presetForArea` still names the tier a supported area falls in for the forest
 * ledger, and the load budget weighs a support's cross-section against them.
 */
export type SizingPreset = 'detail' | 'structure' | 'anchor';

/**
 * The factory bands, mirroring what the three factory Support Studio presets
 * carry (detail / structure / anchor). Two consumers: the auto-support built-in
 * presets name these tiers, and the *fallback* `activeSizingBand()` uses when the
 * id in the settings names no preset at all (`structure` is the baseline).
 */
/**
 * The smallest contact tip an auto-support run may produce (mm).
 *
 * A Support Studio preset is an open id and its tip field can be edited below
 * this; the run floors the resolved band, the angle-scaled contact and every
 * per-point override here. Manual placement keeps the profile the user set.
 */
export const MIN_CONTACT_TIP_DIAMETER_MM = 0.26;
/** Automatic tip caps (angle, free width, stress) stay inside printable bounds. */
export const MAX_AUTO_CONTACT_TIP_DIAMETER_MM = 0.9;

export const SIZING_BANDS: Record<SizingPreset, SizingBand> = {
    detail: {
        shaftDiameterMm: 0.8,
        tipContactDiameterMm: 0.26,
        tipLengthMm: 2.5,
        tipPenetrationMm: 0,
        rootDiameterMm: 2.0,
        rootDiskHeightMm: 0.5,
        rootConeHeightMm: 1.0,
    },
    structure: {
        shaftDiameterMm: 1.0,
        tipContactDiameterMm: 0.28,
        tipLengthMm: 2.5,
        tipPenetrationMm: 0,
        rootDiameterMm: 2.0,
        rootDiskHeightMm: 0.5,
        rootConeHeightMm: 1.0,
    },
    anchor: {
        shaftDiameterMm: 1.4,
        tipContactDiameterMm: 0.4,
        tipLengthMm: 2.5,
        tipPenetrationMm: 0,
        rootDiameterMm: 2.3,
        rootDiskHeightMm: 0.5,
        rootConeHeightMm: 1.0,
    },
};

export interface AutoSupportSettings {
    minIslandAreaMm2: number;
    tipInfluenceRadiusMm: number;
    prioritizeIntersection: boolean;
    /** Max combined leaves + branches that can attach to a single trunk. */
    maxAttachmentsPerTrunk: number;
    /** Projected surface area each grid support carries (mm²) — the density knob.
     *  Grid spacing = √areaPerSupportMm2. */
    areaPerSupportMm2: number;
    /** Overhang regions at or above this projected area (mm²) get a density
     *  grid; smaller regions get a single support. */
    gridAreaThresholdMm2: number;
    /** Surface angle from horizontal (deg) at and below which a face counts
     *  as an overhang needing supports. 0° = flat ceiling; the resin standard
     *  is 45°. Steeper faces are considered self-supporting. */
    overhangSelfSupportAngleDeg: number;
    /** Master multiplier over the preset sizing bands (shaft/tip/root). */
    sizeScale: number;
    /** Grid spacing multiplier on flat ceilings (0°) — the densest case.
     *  <1 = denser than the area setting implies. */
    flatDensityBoost: number;
    /** Grid spacing multiplier at the self-support angle — the sparsest case.
     *  >1 = sparser than the area setting implies. */
    slopeRelaxFactor: number;
        /** Area-scaling exponent for flat-region density: spacing ∝ (threshold/area)^exp
     *  on the flat end. Higher = denser on large shallow ceilings (peel force
     *  grows with cross-section — direction physical, values calibration).
     *  0 disables area scaling. */
    suctionAreaExponent: number;
            /** Percentage of each region's projected footprint the auto grid must
     *  cover before gap-fill stops (75–100). */
    coverageTargetPercent: number;
    /** Self-contained geometry band auto supports are sized with (shaft, tip
     *  contact/length/penetration and root pad). Independent of Support Studio
     *  manual presets. */
    sizingBand: SizingBand;
    /** Optional global shaft and contact diameter bounds; absent fields fall back to band-derived defaults. */
    sizingBounds: SizingBounds;
    /** Optional per-category Support Studio geometry presets and density overrides. */
    categoryPresets: Partial<Record<AutoSupportSizingCategory, AutoSupportCategoryPreset>>;
    /** Optional spacing overrides; absent values keep the engine constants. */
    reinforcementRingRadiusMm?: number;
    reinforcementRingCount?: number;
    stabilizationSpacingMm?: number;
    stabilizationButtressSpacingMm?: number;
    /** Support structure topology for auto-support generation. */
    structureStyle: AutoSupportStructureStyle;
    /** Column spacing (mm) for Full Lattice and Hybrid Lattice modes. */
    latticeSpacingMm: number;
    /** Self-contained auto-bracing settings used by auto-support runs. */
    bracing: AutoSupportBracingSettings;
    /** Leaf fanning: max horizontal reach from a trunk shaft (mm). */
    leafFanRadiusMm: number;
    /** Leaf fanning: max angle from vertical for a fan leaf (deg). */
    leafFanMaxAngleDeg: number;
    /** Debug: color supports by placement origin (anchor/overhang/island/
     *  standalone) in the scene instead of the model color. */
    debugSupportOriginColors: boolean;
    debugSkipAutoBracing: boolean;
    /** Debug: tint consolidated island clusters teal in the 3D island overlay
     *  instead of the voxel blue. Off by default: a merged cluster reads as an
     *  ordinary island unless the clustering itself is being inspected. */
    debugConsolidatedIslandTint: boolean;
    /** Debug: highlight slender protrusions on the model surface in the overhang overlay (default off). */
    debugSlenderProtrusionOverlay: boolean;
    /** Add stabilization anchors for poses bearing on a point/edge (default on). */
    stabilizationEnabled: boolean;
    /** Ring mesh minima (the first point of a section) with reinforcement
     *  contacts on their own flank (default on). */
    minimaReinforcementEnabled: boolean;
    /** Fraction of the local free width a contact tip may occupy so the
     *  rendered disc fits the feature it lands on. **Calibration, not a
     *  preference**: 0.9 is measured — at 0.6 the cap shrank a 0.28 mm band tip
     *  to the old 0.22 mm minimum inside a 0.30–0.45 mm feature (the "tips read a little thin"
     *  report) for no fit benefit, so the value here is the published middle.
     *  Read by `applyContactTipCap`. */
    tipContactMarginScale: number;
    /** Least shaft diameter a hosted member takes, as a fraction of the host
     *  shaft it sprouts from. **Calibration, not a preference**: 0.7 is measured
     *  — at ×1.6 (host 1.62 mm) the member/host ratio ran 0.62 with no floor
     *  (*a little thin*) and 0.80 with the first attempt (*a little thick*), so
     *  0.7 sits between them. Read by `memberShaftDiameterMm`. */
    memberHostShaftRatio: number;
    /** Master switch for the run-level model-scale sizing (size × load ×
     *  height factors). Off pins every one of them to ×1, so sizing is exactly
     *  the active band plus the local terms. */
    modelScaleEnabled: boolean;
    /** Ceiling of the run-level size factor
     *  `(bbox diagonal / SIZE_REFERENCE_MM)^SIZE_EXPONENT`. **Calibration, not a
     *  preference** — the measured bound that keeps a large part's trunk growth
     *  sub-linear. Read by `modelSizingFactors`. */
    modelSizeFactorCap: number;
    /** Ceiling of the run-level load factor
     *  `(resin grams per support / SHARE_REFERENCE_G)^SHARE_EXPONENT`.
     *  **Calibration, not a preference.** Read by `modelSizingFactors`. */
    modelLoadFactorCap: number;
    /** Ceiling of the height factor
     *  `(zHeight / HEIGHT_REFERENCE_MM)^HEIGHT_EXPONENT` — a column's buckling
     *  load falls with L², so the cap bounds how much a tall support thickens.
     *  **Calibration, not a preference.** Read by `sizeParameters`. */
    heightFactorCap: number;
    /** Wave D knot-weighted leaf cap orbit. */
    knotWeightedLeafNormals: boolean;
    /** Stage B island coverage slider s ∈ [0, 1] (0 = conservative, 1 = support all). */
    islandCoverageSlider: number;
    /** Stage B hard override: support all detected islands (equivalent to s = 1.0 + keep covered voxel duplicates). */
    supportAllIslands: boolean;
    /** Stage B override: force s_minima = 1.0 while keeping trivial overhang suppression active. */
    supportAllMinimaIslands: boolean;
    /** Stage B toggle: suppress self-supporting core-backed overhang ledges within w_ledge(θ, s). */
    suppressTrivialOverhangLedges: boolean;
    /** Optional A/B placement normal synthesis mode (never in defaults). */
    normalSynthesisMode?: PlacementNormalSynthesisMode;
    /** Optional A/B leaf cap orbit toggle (never in defaults). */
    leafCapOrbit?: boolean;
    /** Optional CLI/diagnostic leaf cap rim slack in degrees [0, 35] (never in defaults). */
    leafRimSlackDeg?: number;
    /** Optional CLI/A-B edge safeguards toggle (Pen-A1/A2, Safe-B1/B2; never in defaults). */
    edgeSafeguards?: boolean;
}

/**
 * The block's diagnostic keys: switches a user flips to look *at* a run (color
 * supports by origin, skip bracing to read the forest). They are stored with the
 * block like any other key, but they are not run policy, so they are treated
 * differently in three places:
 *
 * - the settings dialog applies them the moment they are toggled, instead of
 *   staging them for `Save` (they are there to be flipped while reading the
 *   scene, and a diagnostic that needs a commit is a diagnostic nobody uses);
 * - they never mark the dialog dirty, so closing it does not ask whether to
 *   discard a view switch;
 * - they never make the active preset read as modified.
 *
 * `docs/dev/auto-supports.md` carries the same list in prose; the test beside
 * `isAutoSupportPresetDirty` fails if a new debug switch is added without a
 * decision about which side of this line it is on.
 */
export const DIAGNOSTIC_AUTO_SUPPORT_KEYS = [
    'debugSupportOriginColors',
    'debugSkipAutoBracing',
    'debugConsolidatedIslandTint',
    'debugSlenderProtrusionOverlay',
] as const satisfies readonly (keyof AutoSupportSettings)[];

/** A key from {@link DIAGNOSTIC_AUTO_SUPPORT_KEYS}. */
export type AutoSupportDiagnosticKey = (typeof DIAGNOSTIC_AUTO_SUPPORT_KEYS)[number];

export type NumericConstraint = {
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    integer?: boolean;
};

export type NumericAutoSupportSettingKey =
    | 'minIslandAreaMm2'
    | 'tipInfluenceRadiusMm'
    | 'maxAttachmentsPerTrunk'
    | 'areaPerSupportMm2'
    | 'gridAreaThresholdMm2'
    | 'overhangSelfSupportAngleDeg'
    | 'sizeScale'
    | 'flatDensityBoost'
    | 'slopeRelaxFactor'
        | 'suctionAreaExponent'
          | 'coverageTargetPercent'
    | 'leafFanRadiusMm'
    | 'leafFanMaxAngleDeg'
    | 'tipContactMarginScale'
    | 'memberHostShaftRatio'
    | 'modelSizeFactorCap'
    | 'modelLoadFactorCap'
    | 'heightFactorCap'
    | 'islandCoverageSlider'
    | 'latticeSpacingMm';

export const SIZING_BAND_CONSTRAINTS: Record<SizingBandFieldKey, NumericConstraint> = {
    shaftDiameterMm: { min: 0.4, max: 3.0, step: 0.05, defaultValue: 1.0 },
    tipContactDiameterMm: { min: MIN_CONTACT_TIP_DIAMETER_MM, max: 1.5, step: 0.02, defaultValue: 0.28 },
    tipLengthMm: { min: 0.5, max: 10.0, step: 0.1, defaultValue: 2.5 },
    tipPenetrationMm: { min: 0, max: 1.0, step: 0.05, defaultValue: 0 },
    rootDiameterMm: { min: 1.0, max: 6.0, step: 0.1, defaultValue: 2.0 },
    rootDiskHeightMm: { min: 0.2, max: 2.0, step: 0.05, defaultValue: 0.5 },
    rootConeHeightMm: { min: 0.2, max: 3.0, step: 0.1, defaultValue: 1.0 },
};

export interface SizingBounds {
    minShaftDiameterMm?: number;
    maxShaftDiameterMm?: number;
    minTipContactDiameterMm?: number;
    maxTipContactDiameterMm?: number;
}

export type SizingBoundsFieldKey = keyof SizingBounds;

export const SIZING_BOUNDS_KEYS = [
    'minShaftDiameterMm',
    'maxShaftDiameterMm',
    'minTipContactDiameterMm',
    'maxTipContactDiameterMm',
] as const satisfies readonly SizingBoundsFieldKey[];

export const SIZING_BOUNDS_CONSTRAINTS: Record<SizingBoundsFieldKey, NumericConstraint> = {
    minShaftDiameterMm: { min: 0.35, max: 3.0, step: 0.05, defaultValue: 0.72 },
    maxShaftDiameterMm: { min: 0.4, max: 3.0, step: 0.05, defaultValue: 1.3 },
    minTipContactDiameterMm: { min: 0.18, max: 1.5, step: 0.02, defaultValue: MIN_CONTACT_TIP_DIAMETER_MM },
    maxTipContactDiameterMm: { min: 0.26, max: 1.5, step: 0.02, defaultValue: MAX_AUTO_CONTACT_TIP_DIAMETER_MM },
};

export const AUTO_SUPPORT_CATEGORY_CONSTRAINTS = {
    reinforcementRingRadiusMm: { min: 0.5, max: 10, step: 0.25, defaultValue: INITIAL_ISLAND_RING_RADIUS_MM },
    reinforcementRingCount: { min: 1, max: 12, step: 1, defaultValue: MINIMA_RING_COUNT, integer: true },
    stabilizationSpacingMm: { min: 0.5, max: 20, step: 0.5, defaultValue: 2.5 },
    stabilizationButtressSpacingMm: { min: 1, max: 30, step: 0.5, defaultValue: 8 },
} satisfies Record<
    'reinforcementRingRadiusMm' | 'reinforcementRingCount' | 'stabilizationSpacingMm' | 'stabilizationButtressSpacingMm',
    NumericConstraint
>;

export const AUTO_SUPPORT_CONSTRAINTS = {
    minIslandAreaMm2: { min: 0.01, max: 10, step: 0.01, defaultValue: 0.02 },
    tipInfluenceRadiusMm: { min: 0.1, max: 10, step: 0.1, defaultValue: 0.5 },
    maxAttachmentsPerTrunk: { min: 2, max: 50, step: 1, defaultValue: 12, integer: true },
    areaPerSupportMm2: { min: 1, max: 30, step: 0.5, defaultValue: 10 },
    gridAreaThresholdMm2: { min: 2, max: 200, step: 1, defaultValue: 6 },
    overhangSelfSupportAngleDeg: { min: 20, max: 75, step: 5, defaultValue: 45 },
    sizeScale: { min: 0.5, max: 2, step: 0.05, defaultValue: 1 },
    flatDensityBoost: { min: 0.5, max: 1, step: 0.05, defaultValue: 0.85 },
    slopeRelaxFactor: { min: 1, max: 2, step: 0.1, defaultValue: 1.3 },
    suctionAreaExponent: { min: 0, max: 0.4, step: 0.05, defaultValue: 0 },
    coverageTargetPercent: { min: 75, max: 100, step: 5, defaultValue: 95, integer: true },
    leafFanRadiusMm: { min: MIN_LEAF_FAN_RADIUS_MM, max: 15, step: 0.5, defaultValue: MIN_LEAF_FAN_RADIUS_MM },
    leafFanMaxAngleDeg: { min: 20, max: 80, step: 5, defaultValue: 45, integer: true },
    tipContactMarginScale: { min: 0.4, max: 1, step: 0.05, defaultValue: 0.9 },
    memberHostShaftRatio: { min: 0.5, max: 1, step: 0.05, defaultValue: 0.7 },
    modelSizeFactorCap: { min: 1, max: 2, step: 0.05, defaultValue: 1.45 },
    modelLoadFactorCap: { min: 1, max: 2, step: 0.05, defaultValue: 1.3 },
    heightFactorCap: { min: 1, max: 2, step: 0.05, defaultValue: 1.35 },
    islandCoverageSlider: { min: 0, max: 1, step: 0.05, defaultValue: 0.30 },
    latticeSpacingMm: { min: 2, max: 12, step: 0.5, defaultValue: 5 },
} satisfies Record<NumericAutoSupportSettingKey, NumericConstraint>;

function precisionFromStep(step: number): number {
    const text = String(step);
    const parts = text.split('.');
    return parts[1] ? parts[1].length : 0;
}

function clampNumeric(value: unknown, constraint: NumericConstraint): number {
    const raw = typeof value === 'number' && Number.isFinite(value)
        ? value
        : constraint.defaultValue;

    const clamped = Math.min(constraint.max, Math.max(constraint.min, raw));

    if (constraint.integer) {
        return Math.round(clamped);
    }

    const stepsFromMin = Math.round((clamped - constraint.min) / constraint.step);
    const stepped = constraint.min + stepsFromMin * constraint.step;
    const precision = Math.max(0, precisionFromStep(constraint.step));
    const rounded = Number(stepped.toFixed(precision));

    return Math.min(constraint.max, Math.max(constraint.min, rounded));
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

function isPlacementNormalSynthesisMode(value: unknown): value is PlacementNormalSynthesisMode {
    return value === 'raw' || value === 'bisector' || value === 'crease-lock' || value === 'macro-smooth';
}

export function createDefaultAutoSupportSettings(): AutoSupportSettings {
    return {
        minIslandAreaMm2: AUTO_SUPPORT_CONSTRAINTS.minIslandAreaMm2.defaultValue,
        tipInfluenceRadiusMm: AUTO_SUPPORT_CONSTRAINTS.tipInfluenceRadiusMm.defaultValue,
        prioritizeIntersection: false,
        maxAttachmentsPerTrunk: AUTO_SUPPORT_CONSTRAINTS.maxAttachmentsPerTrunk.defaultValue,
        areaPerSupportMm2: AUTO_SUPPORT_CONSTRAINTS.areaPerSupportMm2.defaultValue,
        gridAreaThresholdMm2: AUTO_SUPPORT_CONSTRAINTS.gridAreaThresholdMm2.defaultValue,
        overhangSelfSupportAngleDeg: AUTO_SUPPORT_CONSTRAINTS.overhangSelfSupportAngleDeg.defaultValue,
        sizeScale: AUTO_SUPPORT_CONSTRAINTS.sizeScale.defaultValue,
        flatDensityBoost: AUTO_SUPPORT_CONSTRAINTS.flatDensityBoost.defaultValue,
        slopeRelaxFactor: AUTO_SUPPORT_CONSTRAINTS.slopeRelaxFactor.defaultValue,
        suctionAreaExponent: AUTO_SUPPORT_CONSTRAINTS.suctionAreaExponent.defaultValue,
        coverageTargetPercent: AUTO_SUPPORT_CONSTRAINTS.coverageTargetPercent.defaultValue,
        sizingBand: { ...SIZING_BANDS.structure },
        sizingBounds: {},
        categoryPresets: {},
        structureStyle: 'tree',
        latticeSpacingMm: AUTO_SUPPORT_CONSTRAINTS.latticeSpacingMm.defaultValue,
        bracing: createDefaultAutoSupportBracingSettings(),
        leafFanRadiusMm: AUTO_SUPPORT_CONSTRAINTS.leafFanRadiusMm.defaultValue,
        leafFanMaxAngleDeg: AUTO_SUPPORT_CONSTRAINTS.leafFanMaxAngleDeg.defaultValue,
        tipContactMarginScale: AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale.defaultValue,
        memberHostShaftRatio: AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio.defaultValue,
        modelScaleEnabled: true,
        modelSizeFactorCap: AUTO_SUPPORT_CONSTRAINTS.modelSizeFactorCap.defaultValue,
        modelLoadFactorCap: AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap.defaultValue,
        heightFactorCap: AUTO_SUPPORT_CONSTRAINTS.heightFactorCap.defaultValue,
        debugSupportOriginColors: false,
        debugSkipAutoBracing: false,
        debugConsolidatedIslandTint: false,
        debugSlenderProtrusionOverlay: false,
        stabilizationEnabled: true,
        minimaReinforcementEnabled: true,
        knotWeightedLeafNormals: true,
        islandCoverageSlider: AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider.defaultValue,
        supportAllIslands: false,
        supportAllMinimaIslands: false,
        suppressTrivialOverhangLedges: true,
    };
}

export function normalizeAutoSupportSettings(input?: Partial<AutoSupportSettings> | null): AutoSupportSettings {
    const defaults = createDefaultAutoSupportSettings();
    // A block written by the band-era build carries the seven numbers instead of
    // the preset id: migrating here means every read path (the settings store's own
    // load, a preset payload applied through it, a direct patch) lands on the id.
    const source = migrateLegacySizingPreset(input ?? defaults);
    const cliMode = input?.normalSynthesisMode !== undefined && isPlacementNormalSynthesisMode(source.normalSynthesisMode)
        ? source.normalSynthesisMode
        : undefined;
    const cliLeafCapOrbit = input?.leafCapOrbit !== undefined && typeof source.leafCapOrbit === 'boolean'
        ? source.leafCapOrbit
        : undefined;
    const cliRimSlack = typeof source.leafRimSlackDeg === 'number' && Number.isFinite(source.leafRimSlackDeg)
        ? Math.min(35, Math.max(0, source.leafRimSlackDeg))
        : undefined;
    const cliEdgeSafeguards = input?.edgeSafeguards !== undefined && typeof source.edgeSafeguards === 'boolean'
        ? source.edgeSafeguards
        : undefined;

    return {
        minIslandAreaMm2: clampNumeric(source.minIslandAreaMm2, AUTO_SUPPORT_CONSTRAINTS.minIslandAreaMm2),
        tipInfluenceRadiusMm: clampNumeric(source.tipInfluenceRadiusMm, AUTO_SUPPORT_CONSTRAINTS.tipInfluenceRadiusMm),
        prioritizeIntersection: normalizeBoolean(source.prioritizeIntersection, defaults.prioritizeIntersection),
        maxAttachmentsPerTrunk: clampNumeric(source.maxAttachmentsPerTrunk, AUTO_SUPPORT_CONSTRAINTS.maxAttachmentsPerTrunk),
        areaPerSupportMm2: clampNumeric(source.areaPerSupportMm2, AUTO_SUPPORT_CONSTRAINTS.areaPerSupportMm2),
        gridAreaThresholdMm2: clampNumeric(source.gridAreaThresholdMm2, AUTO_SUPPORT_CONSTRAINTS.gridAreaThresholdMm2),
        overhangSelfSupportAngleDeg: clampNumeric(source.overhangSelfSupportAngleDeg, AUTO_SUPPORT_CONSTRAINTS.overhangSelfSupportAngleDeg),
        sizeScale: clampNumeric(source.sizeScale, AUTO_SUPPORT_CONSTRAINTS.sizeScale),
        flatDensityBoost: clampNumeric(source.flatDensityBoost, AUTO_SUPPORT_CONSTRAINTS.flatDensityBoost),
        slopeRelaxFactor: clampNumeric(source.slopeRelaxFactor, AUTO_SUPPORT_CONSTRAINTS.slopeRelaxFactor),
        suctionAreaExponent: clampNumeric(source.suctionAreaExponent, AUTO_SUPPORT_CONSTRAINTS.suctionAreaExponent),
        coverageTargetPercent: clampNumeric(source.coverageTargetPercent, AUTO_SUPPORT_CONSTRAINTS.coverageTargetPercent),
        sizingBand: normalizeSizingBand(source.sizingBand, defaults.sizingBand),
        sizingBounds: normalizeSizingBounds(source.sizingBounds) ?? {},
        categoryPresets: normalizeCategoryPresets(source.categoryPresets),
        structureStyle: normalizeStructureStyle(source.structureStyle, defaults.structureStyle),
        latticeSpacingMm: clampNumeric(source.latticeSpacingMm, AUTO_SUPPORT_CONSTRAINTS.latticeSpacingMm),
        bracing: normalizeAutoSupportBracingSettings(source.bracing, defaults.bracing),
        leafFanRadiusMm: clampNumeric(source.leafFanRadiusMm, AUTO_SUPPORT_CONSTRAINTS.leafFanRadiusMm),
        leafFanMaxAngleDeg: clampNumeric(source.leafFanMaxAngleDeg, AUTO_SUPPORT_CONSTRAINTS.leafFanMaxAngleDeg),
        tipContactMarginScale: clampNumeric(source.tipContactMarginScale, AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale),
        memberHostShaftRatio: clampNumeric(source.memberHostShaftRatio, AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio),
        modelScaleEnabled: normalizeBoolean(source.modelScaleEnabled, defaults.modelScaleEnabled),
        modelSizeFactorCap: clampNumeric(source.modelSizeFactorCap, AUTO_SUPPORT_CONSTRAINTS.modelSizeFactorCap),
        modelLoadFactorCap: clampNumeric(source.modelLoadFactorCap, AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap),
        heightFactorCap: clampNumeric(source.heightFactorCap, AUTO_SUPPORT_CONSTRAINTS.heightFactorCap),
        debugSupportOriginColors: normalizeBoolean(source.debugSupportOriginColors, defaults.debugSupportOriginColors),
        debugSkipAutoBracing: normalizeBoolean(source.debugSkipAutoBracing, defaults.debugSkipAutoBracing),
        debugConsolidatedIslandTint: normalizeBoolean(
            source.debugConsolidatedIslandTint,
            defaults.debugConsolidatedIslandTint,
        ),
        debugSlenderProtrusionOverlay: normalizeBoolean(
            source.debugSlenderProtrusionOverlay,
            defaults.debugSlenderProtrusionOverlay,
        ),
        stabilizationEnabled: normalizeBoolean(source.stabilizationEnabled, defaults.stabilizationEnabled),
        minimaReinforcementEnabled: normalizeBoolean(
            source.minimaReinforcementEnabled,
            defaults.minimaReinforcementEnabled,
        ),
        knotWeightedLeafNormals: normalizeBoolean(
            source.knotWeightedLeafNormals,
            defaults.knotWeightedLeafNormals,
        ),
        islandCoverageSlider: clampNumeric(
            source.islandCoverageSlider,
            AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider,
        ),
        supportAllIslands: normalizeBoolean(
            source.supportAllIslands,
            defaults.supportAllIslands,
        ),
        supportAllMinimaIslands: normalizeBoolean(
            source.supportAllMinimaIslands,
            defaults.supportAllMinimaIslands,
        ),
        suppressTrivialOverhangLedges: normalizeBoolean(
            source.suppressTrivialOverhangLedges,
            defaults.suppressTrivialOverhangLedges,
        ),
        ...(cliMode !== undefined ? { normalSynthesisMode: cliMode } : {}),
        ...(cliLeafCapOrbit !== undefined ? { leafCapOrbit: cliLeafCapOrbit } : {}),
        ...(cliRimSlack !== undefined ? { leafRimSlackDeg: cliRimSlack } : {}),
        ...(cliEdgeSafeguards !== undefined ? { edgeSafeguards: cliEdgeSafeguards } : {}),
        ...(source.reinforcementRingRadiusMm !== undefined ? {
            reinforcementRingRadiusMm: clampNumeric(source.reinforcementRingRadiusMm, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.reinforcementRingRadiusMm),
        } : {}),
        ...(source.reinforcementRingCount !== undefined ? {
            reinforcementRingCount: clampNumeric(source.reinforcementRingCount, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.reinforcementRingCount),
        } : {}),
        ...(source.stabilizationSpacingMm !== undefined ? {
            stabilizationSpacingMm: clampNumeric(source.stabilizationSpacingMm, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.stabilizationSpacingMm),
        } : {}),
        ...(source.stabilizationButtressSpacingMm !== undefined ? {
            stabilizationButtressSpacingMm: clampNumeric(source.stabilizationButtressSpacingMm, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.stabilizationButtressSpacingMm),
        } : {}),
    };
}

/** Effective density settings for one support category; geometry preset ids stay out of the density patch. */
export function settingsForSizingCategory(
    category: AutoSupportSizingCategory,
    settings: AutoSupportSettings,
): AutoSupportSettings {
    const preset = settings.categoryPresets[category];
    if (!preset) return settings;
    const density = { ...preset };
    delete density.sizingPreset;
    delete density.sizingBand;
    delete density.sizingBounds;
    return normalizeAutoSupportSettings({
        ...settings,
        ...density,
        sizingBand: settings.sizingBand,
        sizingBounds: settings.sizingBounds,
        categoryPresets: settings.categoryPresets,
    });
}

/** Effective overhang self-support angle (deg), honoring the overhang category override when set. */
export function effectiveOverhangSelfSupportAngleDeg(
    settings?: Partial<AutoSupportSettings> | null,
): number {
    const categoryAngle = settings?.categoryPresets?.overhang?.overhangSelfSupportAngleDeg;
    if (typeof categoryAngle === 'number' && Number.isFinite(categoryAngle)) {
        return clampNumeric(categoryAngle, AUTO_SUPPORT_CONSTRAINTS.overhangSelfSupportAngleDeg);
    }
    return clampNumeric(settings?.overhangSelfSupportAngleDeg, AUTO_SUPPORT_CONSTRAINTS.overhangSelfSupportAngleDeg);
}

/**
 * Resolve effective placement normal synthesis mode, leaf cap orbit, rim slack,
 * and edge safeguards.
 *
 * Synthesis is not optional any more: contact normals are always synthesized,
 * and bisector is the mode — it is the one that averages across a crease without
 * smoothing it away. `normalSynthesisMode` survives only as the internal A/B
 * override the bench and tests drive; no UI writes it.
 */
export function resolveEffectiveAutoNormalSynthesis(
    settings?: Partial<AutoSupportSettings> | null,
    devTools?: { enabled?: boolean; leafRimSlackDeg?: number } | null,
): { mode: PlacementNormalSynthesisMode; leafCapOrbit: boolean; leafRimSlackDeg: number; edgeSafeguards: boolean } {
    const mode: PlacementNormalSynthesisMode = isPlacementNormalSynthesisMode(settings?.normalSynthesisMode)
        ? settings.normalSynthesisMode
        : 'bisector';
    const leafCapOrbit = typeof settings?.leafCapOrbit === 'boolean'
        ? settings.leafCapOrbit
        : Boolean(settings?.knotWeightedLeafNormals ?? true);
    let leafRimSlackDeg = 0;
    if (typeof settings?.leafRimSlackDeg === 'number' && Number.isFinite(settings.leafRimSlackDeg)) {
        leafRimSlackDeg = Math.min(35, Math.max(0, settings.leafRimSlackDeg));
    } else if (
        devTools?.enabled === true
        && typeof devTools.leafRimSlackDeg === 'number'
        && Number.isFinite(devTools.leafRimSlackDeg)
    ) {
        leafRimSlackDeg = Math.min(35, Math.max(0, devTools.leafRimSlackDeg));
    }
    const edgeSafeguards = mode !== 'raw' && (typeof settings?.edgeSafeguards === 'boolean' ? settings.edgeSafeguards : true);
    return { mode, leafCapOrbit, leafRimSlackDeg, edgeSafeguards };
}

export function applyAutoSupportSettingsPatch(
    current: AutoSupportSettings,
    patch: Partial<AutoSupportSettings>,
): AutoSupportSettings {
    const categoryPresets = patch.categoryPresets
        ? mergeCategoryPresets(current.categoryPresets, patch.categoryPresets)
        : current.categoryPresets;
    return normalizeAutoSupportSettings({
        ...current,
        ...patch,
        categoryPresets,
        ...(patch.sizingBand ? { sizingBand: { ...current.sizingBand, ...patch.sizingBand } } : {}),
        ...(patch.sizingBounds
            ? {
                sizingBounds: Object.keys(patch.sizingBounds).length === 0
                    ? {}
                    : { ...current.sizingBounds, ...patch.sizingBounds },
            }
            : {}),
        ...(patch.bracing ? { bracing: { ...current.bracing, ...patch.bracing } } : {}),
    });
}

/** Merge category entries without disturbing categories the patch did not mention. */
function mergeCategoryPresets(
    current: AutoSupportSettings['categoryPresets'],
    patch: AutoSupportSettings['categoryPresets'],
): AutoSupportSettings['categoryPresets'] {
    const merged = { ...current };
    for (const category of AUTO_SUPPORT_SIZING_CATEGORIES) {
        const next = patch[category];
        if (next === undefined) continue;
        if (Object.keys(next).length === 0) {
            delete merged[category];
            continue;
        }
        const currentCategory = merged[category] ?? {};
        const mergedCategory: AutoSupportCategoryPreset = { ...currentCategory, ...next };
        if (next.sizingBand !== undefined) {
            const sizingBand = { ...currentCategory.sizingBand, ...next.sizingBand };
            if (Object.keys(sizingBand).length > 0) mergedCategory.sizingBand = sizingBand;
            else delete mergedCategory.sizingBand;
        }
        if (next.sizingBounds !== undefined) {
            if (Object.keys(next.sizingBounds).length === 0) {
                delete mergedCategory.sizingBounds;
            } else {
                mergedCategory.sizingBounds = { ...currentCategory.sizingBounds, ...next.sizingBounds };
            }
        }
        merged[category] = mergedCategory;
    }
    return merged;
}

/** Normalize only known category keys; absent or invalid optional values inherit the global block. */
function normalizeCategoryPresets(
    input: unknown,
): AutoSupportSettings['categoryPresets'] {
    const normalized: AutoSupportSettings['categoryPresets'] = {};
    if (!isPlainBandRecord(input)) return normalized;
    const numericKeys = [
        'islandCoverageSlider',
        'areaPerSupportMm2',
        'overhangSelfSupportAngleDeg',
        'reinforcementRingRadiusMm',
        'reinforcementRingCount',
        'stabilizationSpacingMm',
        'stabilizationButtressSpacingMm',
    ] as const;
    for (const category of AUTO_SUPPORT_SIZING_CATEGORIES) {
        const raw = (input as Record<string, unknown>)[category];
        if (!isPlainBandRecord(raw)) continue;
        const preset: AutoSupportCategoryPreset = {};
        if (typeof raw.sizingPreset === 'string' && raw.sizingPreset.length > 0) {
            preset.sizingPreset = raw.sizingPreset;
        }
        const sizingBand = normalizeCategorySizingBand(raw.sizingBand);
        if (sizingBand) preset.sizingBand = sizingBand;
        const sizingBounds = normalizeSizingBounds(raw.sizingBounds);
        if (sizingBounds) preset.sizingBounds = sizingBounds;
        for (const key of numericKeys) {
            const value = raw[key];
            if (typeof value !== 'number' || !Number.isFinite(value)) continue;
            const constraint = key === 'islandCoverageSlider'
                ? AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider
                : key === 'areaPerSupportMm2'
                    ? AUTO_SUPPORT_CONSTRAINTS.areaPerSupportMm2
                    : key === 'overhangSelfSupportAngleDeg'
                        ? AUTO_SUPPORT_CONSTRAINTS.overhangSelfSupportAngleDeg
                        : AUTO_SUPPORT_CATEGORY_CONSTRAINTS[key];
            Object.assign(preset, { [key]: clampNumeric(value, constraint) });
        }
        if (Object.keys(preset).length > 0) normalized[category] = preset;
    }
    return normalized;
}

/** Normalize only present bounds, clamping each to its constraint and keeping min <= max. */
export function normalizeSizingBounds(input: unknown): SizingBounds | undefined {
    if (!isPlainBandRecord(input)) return undefined;
    const bounds: SizingBounds = {};
    for (const key of SIZING_BOUNDS_KEYS) {
        const value = input[key];
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        bounds[key] = clampNumeric(value, SIZING_BOUNDS_CONSTRAINTS[key]);
    }
    if (bounds.minShaftDiameterMm !== undefined && bounds.maxShaftDiameterMm !== undefined) {
        bounds.maxShaftDiameterMm = Math.max(bounds.minShaftDiameterMm, bounds.maxShaftDiameterMm);
    }
    if (bounds.minTipContactDiameterMm !== undefined && bounds.maxTipContactDiameterMm !== undefined) {
        bounds.maxTipContactDiameterMm = Math.max(bounds.minTipContactDiameterMm, bounds.maxTipContactDiameterMm);
    }
    return Object.keys(bounds).length > 0 ? bounds : undefined;
}

/** Normalize only the explicitly overridden sizing fields; absent fields stay absent. */
function normalizeCategorySizingBand(input: unknown): Partial<SizingBand> | undefined {
    if (!isPlainBandRecord(input)) return undefined;
    const band: Partial<SizingBand> = {};
    for (const key of SIZING_BAND_KEYS) {
        const value = input[key];
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        band[key] = clampNumeric(value, SIZING_BAND_CONSTRAINTS[key]);
    }
    return Object.keys(band).length > 0 ? band : undefined;
}

function normalizeBracingPattern(value: unknown, fallback: AutoBracingPattern): AutoBracingPattern {
    return value === 'singleDiagonal' || value === 'crossDiagonal' || value === 'zigZag' ? value : fallback;
}

export function createDefaultAutoSupportBracingSettings(): AutoSupportBracingSettings {
    return {
        enabled: true,
        braceDiameterMm: AUTO_BRACING_CONSTRAINTS.braceDiameterMm.defaultValue,
        initialPattern: 'crossDiagonal',
        initialDistanceMm: AUTO_BRACING_CONSTRAINTS.initialDistanceMm.defaultValue,
        repeatingPattern: 'crossDiagonal',
        patternIntervalMm: AUTO_BRACING_CONSTRAINTS.patternIntervalMm.defaultValue,
        maxBraceLengthMm: AUTO_BRACING_CONSTRAINTS.maxBraceLengthMm.defaultValue,
        seedSpacingMm: AUTO_BRACING_CONSTRAINTS.seedSpacingMm.defaultValue,
    };
}

export function normalizeAutoSupportBracingSettings(
    value: unknown,
    fallback: AutoSupportBracingSettings = createDefaultAutoSupportBracingSettings(),
): AutoSupportBracingSettings {
    const candidate = isPlainBandRecord(value) ? value : {};
    return {
        enabled: normalizeBoolean(candidate.enabled, fallback.enabled),
        braceDiameterMm: clampNumeric(candidate.braceDiameterMm, {
            ...AUTO_BRACING_CONSTRAINTS.braceDiameterMm,
            defaultValue: fallback.braceDiameterMm,
        }),
        initialPattern: normalizeBracingPattern(candidate.initialPattern, fallback.initialPattern),
        initialDistanceMm: clampNumeric(candidate.initialDistanceMm, {
            ...AUTO_BRACING_CONSTRAINTS.initialDistanceMm,
            defaultValue: fallback.initialDistanceMm,
        }),
        repeatingPattern: normalizeBracingPattern(candidate.repeatingPattern, fallback.repeatingPattern),
        patternIntervalMm: clampNumeric(candidate.patternIntervalMm, {
            ...AUTO_BRACING_CONSTRAINTS.patternIntervalMm,
            defaultValue: fallback.patternIntervalMm,
        }),
        maxBraceLengthMm: clampNumeric(candidate.maxBraceLengthMm, {
            ...AUTO_BRACING_CONSTRAINTS.maxBraceLengthMm,
            defaultValue: fallback.maxBraceLengthMm,
        }),
        seedSpacingMm: clampNumeric(candidate.seedSpacingMm, {
            ...AUTO_BRACING_CONSTRAINTS.seedSpacingMm,
            defaultValue: fallback.seedSpacingMm,
        }),
    };
}

export function toAutoBracingSettings(bracing: AutoSupportBracingSettings): AutoBracingSettings {
    return {
        ...createDefaultAutoBracingSettings(),
        braceDiameterMm: bracing.braceDiameterMm,
        initialPattern: bracing.initialPattern,
        initialDistanceMm: bracing.initialDistanceMm,
        repeatingPattern: bracing.repeatingPattern,
        patternIntervalMm: bracing.patternIntervalMm,
        maxBraceLengthMm: bracing.maxBraceLengthMm,
        seedSpacingMm: bracing.seedSpacingMm,
        removeExistingBracing: true,
    };
}

function isPlainBandRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface NormalizedSizingBandCacheEntry {
    raw: readonly unknown[];
    fallback: readonly number[];
    band: SizingBand;
}

const normalizedSizingBandCache = new WeakMap<object, NormalizedSizingBandCacheEntry>();
const SIZING_BAND_KEYS = [
    'shaftDiameterMm',
    'tipContactDiameterMm',
    'tipLengthMm',
    'tipPenetrationMm',
    'rootDiameterMm',
    'rootDiskHeightMm',
    'rootConeHeightMm',
] as const;

function buildNormalizedSizingBand(candidate: Record<string, unknown>, fallback: SizingBand): SizingBand {
    const band: SizingBand = {
        shaftDiameterMm: clampNumeric(candidate.shaftDiameterMm, { ...SIZING_BAND_CONSTRAINTS.shaftDiameterMm, defaultValue: fallback.shaftDiameterMm }),
        tipContactDiameterMm: clampNumeric(candidate.tipContactDiameterMm, { ...SIZING_BAND_CONSTRAINTS.tipContactDiameterMm, defaultValue: fallback.tipContactDiameterMm }),
        tipLengthMm: clampNumeric(candidate.tipLengthMm, { ...SIZING_BAND_CONSTRAINTS.tipLengthMm, defaultValue: fallback.tipLengthMm }),
        tipPenetrationMm: clampNumeric(candidate.tipPenetrationMm, { ...SIZING_BAND_CONSTRAINTS.tipPenetrationMm, defaultValue: fallback.tipPenetrationMm }),
        rootDiameterMm: clampNumeric(candidate.rootDiameterMm, { ...SIZING_BAND_CONSTRAINTS.rootDiameterMm, defaultValue: fallback.rootDiameterMm }),
        rootDiskHeightMm: clampNumeric(candidate.rootDiskHeightMm, { ...SIZING_BAND_CONSTRAINTS.rootDiskHeightMm, defaultValue: fallback.rootDiskHeightMm }),
        rootConeHeightMm: clampNumeric(candidate.rootConeHeightMm, { ...SIZING_BAND_CONSTRAINTS.rootConeHeightMm, defaultValue: fallback.rootConeHeightMm }),
    };
    if (band.tipContactDiameterMm < MIN_CONTACT_TIP_DIAMETER_MM) {
        band.tipContactDiameterMm = MIN_CONTACT_TIP_DIAMETER_MM;
    }
    return band;
}

/** Clamp and sanitize a sizing band, enforcing the contact tip diameter floor. */
export function normalizeSizingBand(
    value: unknown,
    fallback: SizingBand = SIZING_BANDS.structure,
): SizingBand {
    if (!isPlainBandRecord(value)) {
        return buildNormalizedSizingBand({}, fallback);
    }
    const candidate = value as Record<string, unknown>;
    const cached = normalizedSizingBandCache.get(value);
    if (cached) {
        let same = true;
        for (let i = 0; i < SIZING_BAND_KEYS.length; i++) {
            const key = SIZING_BAND_KEYS[i];
            if (candidate[key] !== cached.raw[i] || fallback[key] !== cached.fallback[i]) {
                same = false;
                break;
            }
        }
        if (same) return cached.band;
    }
    const band = buildNormalizedSizingBand(candidate, fallback);
    normalizedSizingBandCache.set(value, {
        raw: SIZING_BAND_KEYS.map((key) => candidate[key]),
        fallback: SIZING_BAND_KEYS.map((key) => fallback[key]),
        band,
    });
    return band;
}

export function normalizeStructureStyle(
    value: unknown,
    fallback: AutoSupportStructureStyle = 'tree',
): AutoSupportStructureStyle {
    return value === 'tree' || value === 'hybrid' || value === 'lattice' ? value : fallback;
}

/**
 * Rewrite a stored auto-support block off the legacy `sizingPreset` string id:
 * drops `sizingPreset` and preserves an explicit `sizingBand` if present,
 * otherwise maps `'detail' | 'structure' | 'anchor'` to its factory band
 * (falling back to `structure` for unknown/custom ids). Unknown keys pass
 * through untouched.
 */
export function migrateLegacySizingPreset<T extends object>(payload: T): T {
    const record = payload as Record<string, unknown>;
    if (!Object.hasOwn(record, 'sizingPreset')) return payload;
    const { sizingPreset, ...rest } = record;
    if (Object.hasOwn(rest, 'sizingBand') && isPlainBandRecord(rest.sizingBand)) {
        return rest as unknown as T;
    }
    const tier = typeof sizingPreset === 'string' && Object.hasOwn(SIZING_BANDS, sizingPreset)
        ? (sizingPreset as SizingPreset)
        : 'structure';
    return { ...rest, sizingBand: { ...SIZING_BANDS[tier] } } as unknown as T;
}

// ---------------------------------------------------------------------------
// Stage B Island Placement Policy & Anisotropic s-Slider Schedule
// ---------------------------------------------------------------------------

export interface IslandPlacementPolicySettings {
    islandCoverageSlider: number;
    supportAllIslands: boolean;
    supportAllMinimaIslands: boolean;
    suppressTrivialOverhangLedges: boolean;
    tipContactDiameterMm?: number;
    layerHeightMm?: number;
    resinModulusMpa?: number;
}

export interface ResolvedIslandPlacementPolicy {
    s: number;
    sMinima: number;
    sOverhang: number;
    supportAllIslands: boolean;
    supportAllMinimaIslands: boolean;
    suppressTrivialOverhangLedges: boolean;
    minProminenceMm: number;
    lateralWallRadiusMm: number;
    dMinMm: number;
    crowdRadiusXyMm: number;
    crowdRadiusZMm: number;
    tipContactDiameterMm: number;
    layerHeightMm: number;
    resinModulusMpa: number;
    maxSelfSupportingLedgeMm: (angleDeg: number) => number;
}

export interface IslandPlacementSelectionResult {
    selected: DetectedIsland[];
    suppressed: Array<{ island: DetectedIsland; reason: PlacementSuppressionReason }>;
    policy: ResolvedIslandPlacementPolicy;
}

const DEFAULT_POLICY_TIP_DIAMETER_MM = MIN_CONTACT_TIP_DIAMETER_MM;
const DEFAULT_POLICY_LAYER_HEIGHT_MM = 0.05;
const DEFAULT_POLICY_RESIN_MODULUS_MPA = 850;
const CORE_BACKED_LEDGE_FRACTION_MIN = 0.85;

function clampUnit(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(1, Math.max(0, value));
}

export function maxSelfSupportingLedgeMm(
    angleDeg: number,
    settings?: Partial<IslandPlacementPolicySettings> | null,
): number {
    const suppressTrivialOverhangLedges = settings?.suppressTrivialOverhangLedges ?? true;
    const supportAllIslands = settings?.supportAllIslands ?? false;
    if (!suppressTrivialOverhangLedges || supportAllIslands) return 0;

    const sEff = clampUnit(
        settings?.islandCoverageSlider,
        AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider.defaultValue,
    );
    const h =
        typeof settings?.layerHeightMm === 'number' && Number.isFinite(settings.layerHeightMm) && settings.layerHeightMm > 0
            ? settings.layerHeightMm
            : DEFAULT_POLICY_LAYER_HEIGHT_MM;
    const E =
        typeof settings?.resinModulusMpa === 'number' && Number.isFinite(settings.resinModulusMpa) && settings.resinModulusMpa > 0
            ? settings.resinModulusMpa
            : DEFAULT_POLICY_RESIN_MODULUS_MPA;
    const clampedAngle = Number.isFinite(angleDeg) ? Math.min(89, Math.max(0, angleDeg)) : 0;
    const baseCap = Math.min(
        1.20,
        0.58 * Math.pow(h / 0.05, 0.75) * Math.pow(E / 850, 0.25) + 1.05 * Math.tan((clampedAngle * Math.PI) / 180),
    );
    return Math.pow(1 - sEff, 1.15) * baseCap;
}

export function resolveIslandPlacementPolicy(
    input?: Partial<IslandPlacementPolicySettings> | ResolvedIslandPlacementPolicy | null,
): ResolvedIslandPlacementPolicy {
    if (input && 'maxSelfSupportingLedgeMm' in input && typeof input.maxSelfSupportingLedgeMm === 'function') {
        return input;
    }
    const raw = input as Partial<IslandPlacementPolicySettings> | null | undefined;
    const supportAllIslands = raw?.supportAllIslands ?? false;
    const supportAllMinimaIslands = raw?.supportAllMinimaIslands ?? false;
    const suppressTrivialOverhangLedges = raw?.suppressTrivialOverhangLedges ?? true;
    const s = supportAllIslands
        ? 1.0
        : clampUnit(raw?.islandCoverageSlider, AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider.defaultValue);
    const sMinima = supportAllIslands || supportAllMinimaIslands ? 1.0 : s;
    const sOverhang = supportAllIslands ? 1.0 : s;

    const tipContactDiameterMm =
        typeof raw?.tipContactDiameterMm === 'number' && Number.isFinite(raw.tipContactDiameterMm) && raw.tipContactDiameterMm > 0
            ? raw.tipContactDiameterMm
            : DEFAULT_POLICY_TIP_DIAMETER_MM;
    const layerHeightMm =
        typeof raw?.layerHeightMm === 'number' && Number.isFinite(raw.layerHeightMm) && raw.layerHeightMm > 0
            ? raw.layerHeightMm
            : DEFAULT_POLICY_LAYER_HEIGHT_MM;
    const resinModulusMpa =
        typeof raw?.resinModulusMpa === 'number' && Number.isFinite(raw.resinModulusMpa) && raw.resinModulusMpa > 0
            ? raw.resinModulusMpa
            : DEFAULT_POLICY_RESIN_MODULUS_MPA;

    const dMinMm = Math.max(0.25, 1.15 * tipContactDiameterMm);
    const minProminenceMm = 0.35 * Math.pow(1 - sMinima, 1.8);
    const lateralWallRadiusMm = 0.85 * Math.pow(1 - sMinima, 1.25);
    const crowdRadiusXyMm = dMinMm + (1.60 - dMinMm) * Math.pow(1 - sMinima, 0.85);
    const crowdRadiusZMm = 0.10 + 0.90 * Math.pow(1 - sMinima, 1.10);

    const ledgeSettings: IslandPlacementPolicySettings = {
        islandCoverageSlider: sOverhang,
        supportAllIslands,
        supportAllMinimaIslands,
        suppressTrivialOverhangLedges,
        tipContactDiameterMm,
        layerHeightMm,
        resinModulusMpa,
    };

    return {
        s,
        sMinima,
        sOverhang,
        supportAllIslands,
        supportAllMinimaIslands,
        suppressTrivialOverhangLedges,
        minProminenceMm,
        lateralWallRadiusMm,
        dMinMm,
        crowdRadiusXyMm,
        crowdRadiusZMm,
        tipContactDiameterMm,
        layerHeightMm,
        resinModulusMpa,
        maxSelfSupportingLedgeMm: (angleDeg: number) => maxSelfSupportingLedgeMm(angleDeg, ledgeSettings),
    };
}

function isDetachedStart(island: DetectedIsland): boolean {
    return island.isDetached === true || island.startIsland === true;
}

export function isMinimaFamilyIsland(island: Pick<DetectedIsland, 'source' | 'class'>): boolean {
    return island.source === 'minima' || island.class === 'intersection';
}

export function isPolicyProtectedIsland(
    island: Pick<DetectedIsland, 'source' | 'class'>,
    policy: Pick<ResolvedIslandPlacementPolicy, 'supportAllIslands' | 'supportAllMinimaIslands'>,
): boolean {
    return policy.supportAllIslands || (policy.supportAllMinimaIslands && isMinimaFamilyIsland(island));
}

function placementPriorityRank(island: DetectedIsland): number {
    if (isDetachedStart(island)) return 0;
    if (island.class === 'intersection') return 1;
    if (island.source === 'voxel') return 2;
    return 3;
}

export function selectIslandsForPlacement(
    islands: readonly DetectedIsland[],
    policyInput?: Partial<IslandPlacementPolicySettings> | ResolvedIslandPlacementPolicy | null,
): IslandPlacementSelectionResult {
    const policy = resolveIslandPlacementPolicy(policyInput);
    const selected: DetectedIsland[] = [];
    const suppressed: Array<{ island: DetectedIsland; reason: PlacementSuppressionReason }> = [];
    const pointCandidates: DetectedIsland[] = [];

    for (const island of islands) {
        // Hard bypass: 100% of detached/start islands always survive Stage B.
        if (isDetachedStart(island)) {
            pointCandidates.push(island);
            continue;
        }

        // Deduplicate covered non-detached voxelOnly pucks in Stage B unless supportAllIslands is true.
        if (
            !policy.supportAllIslands
            && island.source === 'voxel'
            && island.class !== 'intersection'
            && island.coveredByOverhangId !== undefined
        ) {
            suppressed.push({ island, reason: 'covered_by_overhang' });
            continue;
        }

        if (island.source === 'overhang') {
            if (!island.steepFlat && !policy.supportAllIslands && policy.suppressTrivialOverhangLedges) {
                const wLedge = policy.maxSelfSupportingLedgeMm(island.overhangAngleDeg ?? 0);
                if (
                    wLedge > 0
                    && island.maxCantileverStandoffMm !== undefined
                    && Number.isFinite(island.maxCantileverStandoffMm)
                    && (island.coreBackedFraction ?? 0) >= CORE_BACKED_LEDGE_FRACTION_MIN
                    && island.maxCantileverStandoffMm <= wLedge
                ) {
                    suppressed.push({ island, reason: 'trivial_backed_overhang_ledge' });
                    continue;
                }
            }
            selected.push(island);
            continue;
        }

        // Micro-prominence / wall-relief suppression for non-detached point islands.
        if (
            policy.minProminenceMm > 0
            && island.prominenceMm !== undefined
            && Number.isFinite(island.prominenceMm)
            && island.prominenceMm < policy.minProminenceMm
        ) {
            const wallDist = island.lateralWallDistMm;
            const wallBacked =
                wallDist === undefined
                || !Number.isFinite(wallDist)
                || wallDist <= policy.lateralWallRadiusMm;
            if (wallBacked) {
                suppressed.push({ island, reason: 'micro_prominence_relief' });
                continue;
            }
        }

        pointCandidates.push(island);
    }

    // Anisotropic crowding suppression on surviving point islands (detached starts always kept).
    const orderedPoints = [...pointCandidates].sort((a, b) => {
        const rankDiff = placementPriorityRank(a) - placementPriorityRank(b);
        if (rankDiff !== 0) return rankDiff;
        const promDiff = (b.prominenceMm ?? -1) - (a.prominenceMm ?? -1);
        if (Math.abs(promDiff) > 1e-9) return promDiff;
        const zDiff = a.baseZ - b.baseZ;
        if (Math.abs(zDiff) > 1e-9) return zDiff;
        return a.id.localeCompare(b.id);
    });

    const acceptedPoints: DetectedIsland[] = [];
    const crowdXy2 = policy.crowdRadiusXyMm * policy.crowdRadiusXyMm;
    const crowdZ = policy.crowdRadiusZMm;

    for (const island of orderedPoints) {
        if (isDetachedStart(island) || isPolicyProtectedIsland(island, policy)) {
            acceptedPoints.push(island);
            selected.push(island);
            continue;
        }
        let shadowed = false;
        for (const anchor of acceptedPoints) {
            const dz = Math.abs(island.contact.z - anchor.contact.z);
            if (dz > crowdZ) continue;
            const dx = island.contact.x - anchor.contact.x;
            const dy = island.contact.y - anchor.contact.y;
            if (dx * dx + dy * dy <= crowdXy2) {
                shadowed = true;
                break;
            }
        }
        if (shadowed) {
            suppressed.push({ island, reason: 'crowd_shadowed_by_anchor' });
        } else {
            acceptedPoints.push(island);
            selected.push(island);
        }
    }

    return { selected, suppressed, policy };
}
