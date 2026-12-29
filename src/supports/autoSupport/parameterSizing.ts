import { clamp, round } from '@/utils/math';
import type { CandidatePoint } from './types';
import { getSettings } from '../Settings/state';
import { getPresetById, getPresetListSnapshot } from '../Settings/presets';
import {
    AUTO_SUPPORT_CONSTRAINTS,
    MAX_AUTO_CONTACT_TIP_DIAMETER_MM,
    MIN_CONTACT_TIP_DIAMETER_MM,
    SIZING_BANDS,
    SIZING_BOUNDS_CONSTRAINTS,
    normalizeAutoSupportSettings,
    normalizeSizingBand,
    settingsForSizingCategory,
} from './settings';
import type { AutoSupportSettings, AutoSupportSizingCategory, SizingBand, SizingPreset } from './settings';
import {
    DEFAULT_RESIN_TENSILE_STRENGTH_MPA,
    opticalMinTipDiameterMm,
    peelLiftSpeedFactor,
    requiredTipDiameterForLoadMm,
    type HardwareMaterialSizingContext,
} from './greenMaterialCalibration';
import type { SupportPreset, SupportSettings } from '../Settings/types';
import type { SupportOrigin } from '../types';
import { GRIDLESS_MERGE_RADIUS_MM } from './constants';

// ---------------------------------------------------------------------------
// Empirical sizing (locked: no physics pretense)
// ---------------------------------------------------------------------------
//
// The band is BORROWED from a Support Studio preset: `autoSupport.sizingPreset`
// names it, and `activeSizingBand()` resolves that id on every run (a deleted
// preset falls back to the factory `structure` band). The old area-derived shaft
// curve inverted the profiles — a light 16 mm² cell sized THICKER (1.28 mm) than
// a heavy 5 mm² cell (1.12 mm) because the curve rose with the cell area — so
// sizing reads the resolved band, never a tier name. The
// merged-cluster tail, the height factor and the model factor (print scale ×
// mass per support) ride on top of the band, all three floored at ×1 so the
// light end is untouched.
//
// Tip contact: band × underside angle (flat ceilings get the full contact,
// steeper slopes less), floored at 25% of the shaft so a thick shaft keeps a
// proportional tip and never forms a brittle stress-concentrated needle. Roots
// ride with the shaft; tip length and penetration are the band, flat.
//
// The forest resize pass (post-placement, before commit) thickens trunks
// that actually carry branches — a trunk with four branches gets thicker, a
// lone trunk stays at its placed diameter.

/** Merge sizing overrides into a settings snapshot. The settingsCodeHex
 *  stamped on a placed support must describe the geometry ACTUALLY built
 *  (tier band after overrides), not the global band — otherwise Support
 *  Studio loads the wrong parameters for the selected support and any edit
 *  clobbers the sized geometry. */
export function applySizingOverridesToSettings(
    settings: SupportSettings,
    overrides?: Partial<SizeOverrides>,
): SupportSettings {
    if (!overrides) return settings;
    return {
        ...settings,
        shaft: {
            ...settings.shaft,
            diameterMm: overrides.shaftDiameterMm ?? settings.shaft.diameterMm,
        },
        tip: {
            ...settings.tip,
            contactDiameterMm: overrides.tipContactDiameterMm ?? settings.tip.contactDiameterMm,
            bodyDiameterMm: overrides.tipBodyDiameterMm ?? settings.tip.bodyDiameterMm,
            lengthMm: overrides.tipLengthMm ?? settings.tip.lengthMm,
            penetrationMm: overrides.tipPenetrationMm ?? settings.tip.penetrationMm,
        },
        roots: {
            ...settings.roots,
            diameterMm: overrides.rootsDiameterMm ?? settings.roots.diameterMm,
            diskHeightMm: overrides.rootsDiskHeightMm ?? settings.roots.diskHeightMm,
            coneHeightMm: overrides.rootsConeHeightMm ?? settings.roots.coneHeightMm,
        },
    };
}

/** Extract and clamp a self-contained sizing band from a Support Studio preset's settings. */
export function sizingBandFromSupportSettings(
    settings: Pick<SupportSettings, 'tip' | 'shaft' | 'roots'>,
): SizingBand {
    return normalizeSizingBand({
        shaftDiameterMm: settings.shaft.diameterMm,
        tipContactDiameterMm: settings.tip.contactDiameterMm,
        tipLengthMm: settings.tip.lengthMm,
        tipPenetrationMm: settings.tip.penetrationMm,
        rootDiameterMm: settings.roots.diameterMm,
        rootDiskHeightMm: settings.roots.diskHeightMm,
        rootConeHeightMm: settings.roots.coneHeightMm,
    });
}

/** Optional worker-provided overrides for Support Studio preset bands. */
let resolvedSizingBands: Record<string, SizingBand> | null = null;

export function setResolvedSizingBands(bands: Record<string, SizingBand> | null): void {
    resolvedSizingBands = bands;
}

/** Resolve a Support Studio preset on the main thread, or use the worker's resolved copy. */
function sizingBandOfPreset(
    id: string | null | undefined,
    presetList?: ReadonlyArray<SupportPreset>,
): SizingBand | null {
    const preset = id
        ? presetList
            ? presetList.find((candidate) => candidate.id === id)
            : getPresetById(id)
        : undefined;
    if (!preset) return null;
    return sizingBandFromSupportSettings(preset.settings);
}

function withMinimumTipContact(band: SizingBand): SizingBand {
    return band.tipContactDiameterMm >= MIN_CONTACT_TIP_DIAMETER_MM
        ? band
        : { ...band, tipContactDiameterMm: MIN_CONTACT_TIP_DIAMETER_MM };
}

function resolveCategoryPresetBand(
    id: string | null | undefined,
    presetList?: ReadonlyArray<SupportPreset>,
): SizingBand | null {
    const band = (id ? resolvedSizingBands?.[id] : undefined) ?? sizingBandOfPreset(id, presetList);
    return band ? withMinimumTipContact(band) : null;
}

/** Resolve the bands a worker run may name, including live Support Studio presets. */
export function resolvedSizingBandsForRun(
    settingsOverride?: Partial<AutoSupportSettings>,
): Record<string, SizingBand> {
    const live = getSettings().autoSupport;
    const defined = settingsOverride
        ? Object.fromEntries(Object.entries(settingsOverride).filter(([, value]) => value !== undefined))
        : {};
    const effective = normalizeAutoSupportSettings({ ...(live ?? {}), ...defined });
    const ids = new Set<string>(['detail', 'structure', 'anchor']);
    for (const preset of getPresetListSnapshot()) {
        if (preset.id) ids.add(preset.id);
    }
    for (const preset of Object.values(effective.categoryPresets)) {
        const id = preset?.sizingPreset;
        if (id) ids.add(id);
    }
    const bands: Record<string, SizingBand> = {};
    for (const id of ids) {
        const liveBand = sizingBandOfPreset(id);
        const band = liveBand
            ? withMinimumTipContact(liveBand)
            : (id === 'detail' || id === 'structure' || id === 'anchor' ? resolveSizingBand(id) : resolveCategoryPresetBand(id));
        if (band) bands[id] = band;
    }
    return bands;
}

/** Resolve one of the factory analytic tier ids (`detail` / `structure` / `anchor`). */
export function resolveSizingBand(id: string | null | undefined): SizingBand {
    const factory = id && Object.hasOwn(SIZING_BANDS, id) ? SIZING_BANDS[id as SizingPreset] : undefined;
    return withMinimumTipContact(factory ?? SIZING_BANDS.structure);
}

/** The self-contained sizing band the run sizes with. */
export function activeSizingBand(autoSettings?: Partial<AutoSupportSettings>): SizingBand {
    const raw = autoSettings?.sizingBand ?? getSettings().autoSupport?.sizingBand;
    if (!raw) return SIZING_BANDS.structure;
    return normalizeSizingBand(raw, SIZING_BANDS.structure);
}

/** Map a candidate to the four user-facing support categories. */
export function sizingCategoryForCandidate(
    candidate: Pick<CandidatePoint, 'source'>,
): AutoSupportSizingCategory {
    if (candidate.source === 'overhang') return 'overhang';
    if (candidate.source === 'reinforcement') return 'reinforcement';
    if (candidate.source === 'stabilization') return 'stabilization';
    return 'island';
}

/** Map a placed support origin to the corresponding support category. */
export function sizingCategoryForOrigin(
    origin?: SupportOrigin,
): AutoSupportSizingCategory {
    if (origin === 'overhang' || origin === 'standalone') return 'overhang';
    if (origin === 'reinforcement') return 'reinforcement';
    if (origin === 'stabilizer') return 'stabilization';
    return 'island';
}

/** Resolve one category's sizing band, falling back to the run's global sizingBand. */
export function activeSizingBandForCategory(
    category: AutoSupportSizingCategory,
    autoSettings?: Partial<AutoSupportSettings>,
    presetList?: ReadonlyArray<SupportPreset>,
): SizingBand {
    const settings = autoSettings ?? getSettings().autoSupport;
    const preset = settings?.categoryPresets?.[category];
    const presetId = preset?.sizingPreset;
    const baseBand = presetId ? resolveCategoryPresetBand(presetId, presetList) : null;
    const fallbackBand = baseBand ?? activeSizingBand(autoSettings);
    if (!preset?.sizingBand) return fallbackBand;
    return normalizeSizingBand({ ...fallbackBand, ...preset.sizingBand }, fallbackBand);
}

/** Resolve category geometry, falling back to the run's self-contained band when no preset resolves. */
export function activeSizingBandForCandidate(
    candidate: Pick<CandidatePoint, 'source'>,
    autoSettings?: Partial<AutoSupportSettings>,
): SizingBand {
    return activeSizingBandForCategory(sizingCategoryForCandidate(candidate), autoSettings);
}

/** Effective density + resolved sizingBand settings for one support category. */
export function effectiveSettingsForCategory(
    category: AutoSupportSizingCategory,
    settings: AutoSupportSettings,
): AutoSupportSettings {
    const categoryPreset = settings.categoryPresets[category];
    if (!categoryPreset) return settings;
    const densitySettings = settingsForSizingCategory(category, settings);
    const categoryBounds = categoryPreset.sizingBounds;
    const effective = categoryBounds
        ? { ...densitySettings, sizingBounds: { ...settings.sizingBounds, ...categoryBounds } }
        : densitySettings;
    const band = activeSizingBandForCategory(category, settings);
    if (band === settings.sizingBand) return effective;
    return {
        ...effective,
        sizingBand: { ...band },
    };
}

/** Hardware/material terms a worker run sizes contacts against, set from its payload. */
let activeHardwareSizingContext: HardwareMaterialSizingContext | null = null;

export function setActiveHardwareSizingContext(ctx: HardwareMaterialSizingContext | null): void {
    activeHardwareSizingContext = ctx;
}

export function getActiveHardwareSizingContext(): HardwareMaterialSizingContext | null {
    return activeHardwareSizingContext;
}

/** The four shaft and contact diameter bounds sizing runs within (mm). */
export interface ResolvedSizingBounds {
    minShaftDiameterMm: number;
    maxShaftDiameterMm: number;
    minTipContactDiameterMm: number;
    maxTipContactDiameterMm: number;
}

/**
 * Merge category over global overrides over band-derived defaults. With no
 * override and no hardware context the result is the old floor/ceiling pair:
 * shaft `[0.72 × band, band + headroom]`, tip `[0.26, max(0.9, band tip)]`.
 */
export function resolveEffectiveSizingBounds(
    category: AutoSupportSizingCategory | null,
    autoSettings?: Partial<AutoSupportSettings>,
    presetList?: ReadonlyArray<SupportPreset>,
    hardwareCtx?: HardwareMaterialSizingContext | null,
): ResolvedSizingBounds {
    const band = category
        ? activeSizingBandForCategory(category, autoSettings, presetList)
        : activeSizingBand(autoSettings);
    const storeSettings = getSettings().autoSupport;
    const globalBounds = autoSettings?.sizingBounds ?? storeSettings?.sizingBounds;
    const categoryBounds = category
        ? (autoSettings ?? storeSettings)?.categoryPresets?.[category]?.sizingBounds
        : undefined;
    const hwCtx = hardwareCtx === undefined ? activeHardwareSizingContext : hardwareCtx;
    const opticalFloorMm = opticalMinTipDiameterMm(hwCtx, MIN_CONTACT_TIP_DIAMETER_MM);

    const derivedMinShaft = round(clamp(
        band.shaftDiameterMm * 0.72,
        SIZING_BOUNDS_CONSTRAINTS.minShaftDiameterMm.min,
        band.shaftDiameterMm,
    ), 2);
    const derivedMaxShaft = round(
        Math.max(band.shaftDiameterMm, curveShaftCapMm(band.shaftDiameterMm)),
        2,
    );
    const derivedMinTip = round(clamp(
        Math.max(opticalFloorMm, Math.min(band.tipContactDiameterMm, MIN_CONTACT_TIP_DIAMETER_MM)),
        SIZING_BOUNDS_CONSTRAINTS.minTipContactDiameterMm.min,
        band.tipContactDiameterMm,
    ), 2);
    const derivedMaxTip = round(
        Math.max(band.tipContactDiameterMm, MAX_AUTO_CONTACT_TIP_DIAMETER_MM),
        2,
    );

    const explicitMinTip = categoryBounds?.minTipContactDiameterMm ?? globalBounds?.minTipContactDiameterMm;
    const minShaftDiameterMm = categoryBounds?.minShaftDiameterMm
        ?? globalBounds?.minShaftDiameterMm
        ?? derivedMinShaft;
    const maxShaftDiameterMm = Math.max(
        minShaftDiameterMm,
        categoryBounds?.maxShaftDiameterMm ?? globalBounds?.maxShaftDiameterMm ?? derivedMaxShaft,
    );
    const minTipContactDiameterMm = explicitMinTip !== undefined
        ? Math.max(
            explicitMinTip,
            hwCtx?.pixelPitchMm
                ? opticalFloorMm
                : SIZING_BOUNDS_CONSTRAINTS.minTipContactDiameterMm.min,
        )
        : derivedMinTip;
    const maxTipContactDiameterMm = Math.max(
        minTipContactDiameterMm,
        categoryBounds?.maxTipContactDiameterMm ?? globalBounds?.maxTipContactDiameterMm ?? derivedMaxTip,
    );

    return {
        minShaftDiameterMm,
        maxShaftDiameterMm,
        minTipContactDiameterMm,
        maxTipContactDiameterMm,
    };
}

/** Bounds for the support category a candidate maps to. */
export function resolveEffectiveSizingBoundsForCandidate(
    candidate: Pick<CandidatePoint, 'source'>,
    autoSettings?: Partial<AutoSupportSettings>,
    hardwareCtx?: HardwareMaterialSizingContext | null,
): ResolvedSizingBounds {
    return resolveEffectiveSizingBounds(
        sizingCategoryForCandidate(candidate),
        autoSettings,
        undefined,
        hardwareCtx,
    );
}

/** Tip contact for small-island candidates: the factory `detail` tier's tip,
 *  resolved the same way, so fine detail gets a shrunk tip without dragging the
 *  shaft down to the detail band. */
export function smallIslandTipDiameterMm(): number {
    return resolveSizingBand('detail').tipContactDiameterMm;
}

/** Area a merged cluster must exceed before the shaft tail engages (mm²).
 *  Grid cells sit FLAT at the band — the lattice reads exactly the band,
 *  whatever its density. */
const CELL_REFERENCE_AREA_MM2 = 8;

/** Maximum shaft diameter (mm) for very large single supports. */
const MAX_SHAFT_DIAMETER_MM = 2.0;
/**
 * Headroom a band's shaft may gain from the height/load curves before bracing
 * takes over. The structure band is 1.0 mm, so its poles stay at or below
 * 1.3 mm; the anchor band (1.4 mm) keeps the full 2.0 mm ceiling because its
 * job is anchoring, not load-carrying. The explicit `sizeScale` multiplier is
 * still allowed past this — it is an instruction, not a curve.
 */
export const STRUCTURE_SHAFT_HEADROOM_MM = 0.3;

function curveShaftCapMm(bandDiameterMm: number): number {
    return bandDiameterMm >= 1.4
        ? MAX_SHAFT_DIAMETER_MM
        : Math.min(MAX_SHAFT_DIAMETER_MM, bandDiameterMm + STRUCTURE_SHAFT_HEADROOM_MM);
}

/**
 * Combined ceiling on the three run-level model factors (mm-equivalent).
 *
 * Each factor has its own cap, but they multiply: 1.45 × 1.3 × 1.35 = 2.54,
 * and a tall support on a large heavy part reached thicknesses the documented
 * "up to ×1.85" never promised. The user's `sizeScale` stays outside this
 * ceiling — that is an explicit instruction, not a curve.
 */
const MAX_MODEL_SCALE_FACTOR = 1.85;

// ---------------------------------------------------------------------------
// Model-scale sizing: the three factors that ride ON TOP of the settings band
// (and under the user's `sizeScale` master multiplier).
//
// Direction is physical, values are calibration — the same deal the bands
// themselves are on. Each factor is a bounded power law of one input, floored
// at 1.0: NONE of them can thin a support below its band, so the light end
// (minis — the tier that already works) is provably untouched, and every
// factor is monotone in its own input. That is the property the removed
// area-derived shaft curve lacked: it inverted the tiers, because a light
// 16 mm² cell sized THICKER than a heavy 5 mm² one.
//
//  - Size: a bigger print is a bigger lever on every support. Euler buckling
//    wants d ∝ L^0.5 under a fixed load and thicker still once the load scales
//    with the part, so the exponent is positive and sub-linear.
//  - Load share: model weight / support count = the resin one trunk carries.
//    Mass per support is a load share, not a force estimate.
//  - Height: a column's buckling load falls with the square of its length, so
//    the same contact needs a thicker column the further it is from the plate.
// ---------------------------------------------------------------------------

/** Model extent (mm, bbox diagonal) at or below which supports are at band. */
export const SIZE_REFERENCE_MM = 60;
export const SIZE_EXPONENT = 0.3;

/** Resin grams per support at or below which supports are at band. */
export const SHARE_REFERENCE_G = 0.6;
export const SHARE_EXPONENT = 0.25;

/** Support height (mm) at or below which supports are at band. */
export const HEIGHT_REFERENCE_MM = 20;
export const HEIGHT_EXPONENT = 0.35;

// The three caps are no longer constants: they are the `autoSupport`
// `modelSizeFactorCap` / `modelLoadFactorCap` / `heightFactorCap` settings, so a
// calibration has one home (`AUTO_SUPPORT_CONSTRAINTS` owns the defaults) and
// cannot drift from a second literal here.

/** Resin density (g/mm³) — 1.1 g/cm³. One figure for the sizing and its reports. */
export const RESIN_DENSITY_G_PER_MM3 = 0.0011;

function powerFactor(ratio: number, exponent: number, maxFactor: number): number {
    if (!(ratio > 1)) return 1;
    return Math.min(maxFactor, Math.pow(ratio, exponent));
}

/**
 * Deterministic order-invariant estimate of standalone host count from candidate XY positions.
 * Uses active grid spacing when grid mode is enabled, or `GRIDLESS_MERGE_RADIUS_MM` otherwise.
 */
export function estimateHostCount(
    candidates: readonly Pick<CandidatePoint, 'tipPos'>[],
    grid?: { enabled?: boolean; spacingMm?: number },
): number {
    if (candidates.length === 0) return 0;
    const cellMm = grid?.enabled && grid.spacingMm && grid.spacingMm > 0
        ? grid.spacingMm
        : GRIDLESS_MERGE_RADIUS_MM;
    const cells = new Set<string>();
    for (const c of candidates) {
        cells.add(`${Math.floor(c.tipPos.x / cellMm)},${Math.floor(c.tipPos.y / cellMm)}`);
    }
    return clamp(cells.size, 1, candidates.length);
}

/** The run-level terms the sizing reads, and what they resolved to. */
export interface ModelSizingFactors {
    /** Model extent (mm) the size term read. */
    sizeMm: number;
    /** Resin grams per support the load term read. */
    loadShareG: number;
    /** Geometric scale of the print, ×1 … the configured size cap. */
    sizeFactor: number;
    /** Mass one support carries, ×1 … the configured load cap. */
    loadFactor: number;
    /** sizeFactor × loadFactor — the run-level multiplier on shaft and roots. */
    trunkScale: number;
}

/** The live model-scale calibrations, read from the run's or store's `autoSupport` settings. */
function modelSizingConfig(autoSettings?: Partial<AutoSupportSettings>): { enabled: boolean; sizeCap: number; loadCap: number; heightCap: number } {
    const auto = autoSettings ?? getSettings().autoSupport;
    const live = getSettings().autoSupport;
    return {
        enabled: auto?.modelScaleEnabled ?? live?.modelScaleEnabled ?? true,
        sizeCap: auto?.modelSizeFactorCap ?? live?.modelSizeFactorCap ?? AUTO_SUPPORT_CONSTRAINTS.modelSizeFactorCap.defaultValue,
        loadCap: auto?.modelLoadFactorCap ?? live?.modelLoadFactorCap ?? AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap.defaultValue,
        heightCap: auto?.heightFactorCap ?? live?.heightFactorCap ?? AUTO_SUPPORT_CONSTRAINTS.heightFactorCap.defaultValue,
    };
}

/**
 * Resolve the run-level sizing terms from the model context. Absent context
 * (a bare `sizeParameters` call — tests, callers with no mesh) returns all
 * ones, so sizing is exactly the band. `autoSupport.modelScaleEnabled === false`
 * pins every factor to ×1 the same way.
 */
export function modelSizingFactors(ctx?: ModelSizingContext, autoSettings?: Partial<AutoSupportSettings>): ModelSizingFactors {
    const { enabled, sizeCap, loadCap } = modelSizingConfig(autoSettings);
    const sizeMm = ctx?.modelSizeMm ?? 0;
    const shareG = ctx && ctx.totalCandidates > 0
        ? (ctx.modelVolumeMm3 * RESIN_DENSITY_G_PER_MM3) / ctx.totalCandidates
        : 0;
    const sizeFactor = enabled && sizeMm > 0
        ? powerFactor(sizeMm / SIZE_REFERENCE_MM, SIZE_EXPONENT, sizeCap)
        : 1;
    const loadFactor = enabled && shareG > 0
        ? powerFactor(shareG / SHARE_REFERENCE_G, SHARE_EXPONENT, loadCap)
        : 1;
    return {
        sizeMm,
        loadShareG: shareG,
        sizeFactor,
        loadFactor,
        trunkScale: sizeFactor * loadFactor,
    };
}

/** The tier a supported area (mm²) falls in — the factory bands' own label,
 *  used by the forest ledger and the load budget's relative weighting. Sizing
 *  does NOT read it: the band is the settings' `sizingBand`. */
export function presetForArea(areaMm2: number): SizingPreset {
    if (areaMm2 <= 0.15) return 'detail';
    if (areaMm2 <= 0.5) return 'structure';
    return 'anchor';
}

/** Shaft diameter: the band, then a gentle log tail beyond the cell
 *  reference for merged clusters (sub-linear — strength grows with the
 *  cross-section, not the area). A grid cell is FLAT at the band.
 *  The anchor girth multiplier is declared on the descriptor but not applied
 *  here — see docs/dev/support-registry-findings.md. */
function shaftDiameterForArea(baseDiameterMm: number, areaMm2: number): number {
    const a = Math.max(areaMm2, 0.01);
    const tail = a > CELL_REFERENCE_AREA_MM2
        ? 0.06 * Math.log(a / CELL_REFERENCE_AREA_MM2)
        : 0;
    return Math.min(MAX_SHAFT_DIAMETER_MM, baseDiameterMm + tail);
}

// ---------------------------------------------------------------------------
// Override type
// ---------------------------------------------------------------------------

export interface SizeOverrides {
    shaftDiameterMm?: number;
    tipContactDiameterMm?: number;
    tipBodyDiameterMm?: number;
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    rootsDiameterMm?: number;
    rootsDiskHeightMm?: number;
    rootsConeHeightMm?: number;
}

/** Context passed from the orchestrator for model-level sizing. */
export interface ModelSizingContext {
    /** Estimated model volume (mm³, from the mesh — exact tetrahedron sum). */
    modelVolumeMm3: number;
    /** Model top Z (world mm). */
    modelZMaxMm?: number;
    /** Total number of candidates being placed. */
    totalCandidates: number;
    /** Model extent in mm (world-frame bbox diagonal) — the size term's input. */
    modelSizeMm?: number;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Empirical sizing for an auto-support candidate.
 *
 * - Shaft: the active settings band (`autoSupport.sizingBand`) × height
 *   factor × model factor, then the candidate's OWN island area
 *   rides a gentle log tail above that (sub-linear — strength grows with the
 *   cross-section, not the area), capped at MAX_SHAFT_DIAMETER_MM.
 * - Model factor (`modelSizingFactors`): the run-level geometric scale of the
 *   print and the resin mass one support carries. Absent context = ×1, so a
 *   caller with no mesh gets the band exactly.
 * - Tip contact: band × angle factor — a flat ceiling (normal
 *   straight down, |z| ≈ 1) gets the full band contact; a steep slope is
 *   closer to self-supporting and gets a smaller one (down to 60%). Floored
 *   at 20% of the shaft — unless the candidate carries a per-point
 *   tipDiameterMm (small-island shrunk tip), which bypasses band and floor.
 * - Roots: the band, scaled with the trunk. The pad keeps its ratio to the
 *   shaft it carries; a 2 mm shaft on a 2 mm pad has no flare and no grip.
 * - Tip length / penetration: the band, flat.
 *
 * `sizeScale` (the user's master multiplier) rides on top of all of it, and is
 * the only term allowed past MAX_SHAFT_DIAMETER_MM — it is an explicit
 * instruction, not a curve.
 *
 * @param candidate - The island to size supports for.
 * @param sizeScale - Master multiplier over the sizing bands.
 * @param ctx - Model-level terms (mesh scale, weight per support). Omit for band sizing.
 */
export function sizeParameters(
    candidate: CandidatePoint,
    sizeScale = 1,
    ctx?: ModelSizingContext,
    autoSettings?: Partial<AutoSupportSettings>,
    hardwareCtx?: HardwareMaterialSizingContext | null,
): SizeOverrides {
    const band = activeSizingBandForCandidate(candidate, autoSettings);
    const bounds = resolveEffectiveSizingBoundsForCandidate(candidate, autoSettings, hardwareCtx);
    const storeSettings = getSettings().autoSupport;
    const categoryBounds = (autoSettings ?? storeSettings)?.categoryPresets?.[sizingCategoryForCandidate(candidate)]?.sizingBounds;
    const globalBounds = autoSettings?.sizingBounds ?? storeSettings?.sizingBounds;
    const explicitMaxShaft = categoryBounds?.maxShaftDiameterMm !== undefined
        || globalBounds?.maxShaftDiameterMm !== undefined;

    // The area that drives thickness: the candidate's own supported island.
    // No merge-radius cluster summing — dense regions would double-count
    // the same area onto every trunk (the old 4mm-radius sum inflated a
    // single trunk to 63% of the whole scan).
    const areaInput = Math.max(candidate.islandAreaMm2, 0.01);

    const zHeight = Math.max(candidate.zHeight, 1);
    // Height band: a column's buckling load falls with L², so the same contact
    // needs a thicker column the further it is from the plate. Monotone from
    // the band at HEIGHT_REFERENCE_MM up to the configured `heightFactorCap` —
    // a support shorter than the reference is at band, never below it.
    const { enabled: modelScaleEnabled, heightCap } = modelSizingConfig(autoSettings);
    const heightFactor = modelScaleEnabled
        ? powerFactor(zHeight / HEIGHT_REFERENCE_MM, HEIGHT_EXPONENT, heightCap)
        : 1;
    const trunkScale = modelSizingFactors(ctx, autoSettings).trunkScale;
    const modelScale = Math.min(MAX_MODEL_SCALE_FACTOR, heightFactor * trunkScale);
    // Height, load and area tail all want more girth; cap the curve at the
    // band + headroom so a tall light support cannot become a pole. The stress
    // loop braces/downgrades instead; `sizeScale` below is the explicit escape.
    const curveCap = explicitMaxShaft
        ? bounds.maxShaftDiameterMm
        : curveShaftCapMm(band.shaftDiameterMm);
    const preScaleShaftMm = clamp(
        shaftDiameterForArea(band.shaftDiameterMm, areaInput) * modelScale,
        0.001,
        curveCap,
    );
    const floorShaftMm = bounds.minShaftDiameterMm > band.shaftDiameterMm
        ? Math.max(preScaleShaftMm, bounds.minShaftDiameterMm)
        : preScaleShaftMm;
    const shaftCapMm = explicitMaxShaft
        ? Math.max(MAX_SHAFT_DIAMETER_MM, bounds.maxShaftDiameterMm * sizeScale)
        : MAX_SHAFT_DIAMETER_MM;
    const shaftDiameterMm = round(
        clamp(floorShaftMm * sizeScale, 0.001, shaftCapMm),
        3,
    );
    // Underside normal z = cos(angle from straight-down). Flat ceilings
    // (|nz| ≈ 1) peel hardest → full band contact; steep slopes are closer
    // to self-supporting → smaller contact. Bounded to [0.6, 1.0]× band.
    // Primary initiation and anchoring contacts (minima, stabilization, near-base
    // soles) keep full band contact so peel fracture never shears a lone start point.
    const nz = Math.abs(candidate.tipNormal?.z ?? -1);
    const keepFullTipContact =
        candidate.source === 'minima'
        || candidate.source === 'stabilization'
        || candidate.source === 'reinforcement'
        || candidate.nearBase === true;
    const angleFactor = keepFullTipContact ? 1.0 : clamp(0.6 + 0.4 * nz, 0.6, 1.0);
    // Per-point override (small-island shrunk tip) bypasses the band;
    // explicit means explicit.
    const baseTipMm = candidate.tipDiameterMm ?? band.tipContactDiameterMm * angleFactor;
    let tipTargetMm = baseTipMm;
    const demandActive = candidate.peelDemandN !== undefined
        || (
            candidate.isStart === true
            && (candidate.peakAreaMm2 ?? 0) > candidate.islandAreaMm2 * 1.5
            && candidate.tipDiameterMm === undefined
        );
    if (demandActive && candidate.peelDemandN !== undefined && candidate.peelDemandN > 0) {
        const hw = hardwareCtx === undefined ? activeHardwareSizingContext : hardwareCtx;
        const demandTipMm = requiredTipDiameterForLoadMm(
            candidate.peelDemandN * peelLiftSpeedFactor(hw?.liftSpeedMmMin),
            hw?.tensileStrengthMpa ?? DEFAULT_RESIN_TENSILE_STRENGTH_MPA,
            0.78,
        );
        let fitCapMm = Number.POSITIVE_INFINITY;
        if (candidate.freeWidthMm !== undefined && candidate.freeWidthMm > 0) {
            const marginScale = autoSettings?.tipContactMarginScale
                ?? storeSettings?.tipContactMarginScale
                ?? 0.9;
            fitCapMm = candidate.freeWidthMm * marginScale;
        }
        const ceilingMm = Math.min(bounds.maxTipContactDiameterMm, fitCapMm);
        if (candidate.tipDiameterMm === undefined && demandTipMm > tipTargetMm) {
            tipTargetMm = Math.max(tipTargetMm, Math.min(demandTipMm, ceilingMm));
        } else if (candidate.tipDiameterMm === undefined && nz < 0.75) {
            tipTargetMm = Math.min(
                tipTargetMm,
                Math.max(bounds.minTipContactDiameterMm, demandTipMm),
            );
        }
    }
    const tipContactDiameterMm = round(
        clamp(tipTargetMm, bounds.minTipContactDiameterMm, bounds.maxTipContactDiameterMm),
        3,
    );

    return {
        shaftDiameterMm,
        tipContactDiameterMm,
        tipBodyDiameterMm: shaftDiameterMm,
        tipLengthMm: round(band.tipLengthMm, 3),
        tipPenetrationMm: round(band.tipPenetrationMm, 3),
        rootsDiameterMm: round(band.rootDiameterMm * trunkScale * sizeScale, 3),
        rootsDiskHeightMm: band.rootDiskHeightMm,
        rootsConeHeightMm: band.rootConeHeightMm,
    };
}


