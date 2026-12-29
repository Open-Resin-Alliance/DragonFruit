/**
 * Live printability: is every part of this model supported well enough to print
 * right now?
 *
 * The support-frame solver (`supportGraphStress.ts`) answers the other half of
 * that question — "do the supports hold?" — from the graph of members that
 * exist. It cannot see demand that nothing is attached to: delete half the
 * supports and the beam solve simply has less to carry. This module evaluates
 * the demand side in the same live refresh path, from the island scan's own
 * overhang footprints:
 *
 * - **Geometric sufficiency** — each overhang footprint's coverage by the tips
 *   actually placed (`computeRegionCoverage`), and the uncovered area that no
 *   disc reaches.
 * - **Budget context** — the same deficit the placement run reports
 *   (`computeLoadBudget`): demand mm² against the capacity the placed shafts
 *   are credited with. It is reported per region but is not a verdict term: a
 *   fully covered region whose own row has no assigned capacity is not a
 *   coverage failure.
 * - **Unsupported span** — plan distance from each footprint cell to the
 *   nearest holding tip below it, capped at `MAX_FREE_SPAN_MM`. This is the
 *   Tier 1 cantilever proxy: a long unbraced extension keeps its moment no
 *   matter how well-covered a point at one end is.
 *
 * What it is not: a force balance. Peel demand per region needs the 2D Stefan
 * field of *that region's* slice, which the representative-layer profile only
 * retains for a handful of global layers; until the per-layer XY texture lands
 * the frame report owns tip-load sufficiency. The profile's peak peel force and
 * peak area-jump are reported as context, not folded into the verdict.
 *
 * Everything here is pure: same inputs, same report, no allocation per voxel
 * beyond the counters.
 */

import type * as THREE from 'three';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { freeSpanForRegion, HoldingTipIndex, MAX_FREE_SPAN_MM, HIGH_LEVERAGE_SPAN_MM } from './supportSpan';
import type { ContactCone } from '../SupportPrimitives/ContactCone/types';
import type { ContactDisk, Segment, SupportState, Vec3 } from '../types';
import {
    REGION_COVERAGE_TARGET,
    computeRegionCoverage,
    coverageRadiusForRegion,
} from './coverage';
import { computeLoadBudget, type PlacedContact } from './loadBudget';
import type { LoadBudgetReport } from './types';
import type { RepresentativeLayerProfile } from './tractionOptimization';
import { computePeelLayerSamples, type FrameMemberEvaluation, type LayerPeelPoint } from './supportGraphStress';
import {
    selectIslandsForPlacement,
    type IslandPlacementPolicySettings,
    type ResolvedIslandPlacementPolicy,
} from './settings';

/** Footprint cells are the detector's 0.25 mm grid. */
const FOOTPRINT_CELL_AREA_MM2 = 0.25 * 0.25;
/** Contact Z at or below this is a plate contact, which needs no support. */
const PLATE_EPSILON_MM = 0.5;
/** Longest span we distinguish; beyond this the exact number stops mattering. */
export { MAX_FREE_SPAN_MM, HIGH_LEVERAGE_SPAN_MM } from './supportSpan';
/** Uncovered fraction of the scan's footprint area that reads as critical. */
const CRITICAL_UNCOVERED_FRACTION = 0.25;
/** An uncovered footprint at least this large is a hole, not a cosmetic rim. */
const CRITICAL_UNCOVERED_AREA_MM2 = 8;
/** Below this uncovered area a rim is cosmetic when its free span is short;
 *  0.25 mm² on a 331 mm² footprint must not make the whole model unsupported. */
export const MIN_MATERIAL_UNCOVERED_MM2 = 0.5;
/** Threshold (mm²) splitting minor (warn) vs larger (critical) residual voxel islands. */
export const LARGE_RESIDUAL_VOXEL_ISLAND_MM2 = MIN_MATERIAL_UNCOVERED_MM2;
/** Smallest peel texel: one texel per 0.5 mm of plan surface. */
const OVERLAY_MIN_CELL_MM = 0.5;
/** Hard cap on an overlay side, so a large model cannot allocate a giant texture. */
const OVERLAY_MAX_SIDE = 1024;
/** Full-intensity byte of the peel channel. */
const PEEL_FULL = 255;

export type CoverageCheckStatus = 'ok' | 'warn' | 'fail';

export type PrintabilityVerdict = 'ready' | 'underSupported' | 'overloaded' | 'critical';
export type PrintabilitySeverity = 'ok' | 'warn' | 'critical';

export interface UnsupportedIslandBreakdown {
    detached: number;
    minima: number;
    residualVoxel: number;
    minorResidualVoxel: number;
    largeResidualVoxel: number;
    structuralCritical: number;
    critical: number;
    total: number;
    maxResidualVoxelAreaMm2?: number;
}

export function isResidualVoxelIsland(island: DetectedIsland): boolean {
    return island.source === 'voxel'
        && island.class !== 'intersection'
        && island.isDetached !== true
        && island.startIsland !== true;
}

export function effectiveResidualVoxelAreaMm2(island: DetectedIsland): number | undefined {
    if (island.areaMm2 !== undefined || island.peakAreaMm2 !== undefined) {
        return Math.max(island.areaMm2 ?? 0, island.peakAreaMm2 ?? 0);
    }
    if (island.contactVoxels && island.contactVoxels.count > 0) {
        return island.contactVoxels.count * FOOTPRINT_CELL_AREA_MM2;
    }
    return undefined;
}

export interface SummarizeUnsupportedIslandsOptions {
    placementPolicy?: Partial<IslandPlacementPolicySettings> | ResolvedIslandPlacementPolicy | null;
    excludedIslandIds?: ReadonlySet<string> | readonly string[];
}

export function summarizeUnsupportedIslands(
    islands: readonly DetectedIsland[] | undefined,
    options?: SummarizeUnsupportedIslandsOptions,
): UnsupportedIslandBreakdown {
    if (!islands || islands.length === 0) {
        return {
            detached: 0,
            minima: 0,
            residualVoxel: 0,
            minorResidualVoxel: 0,
            largeResidualVoxel: 0,
            structuralCritical: 0,
            critical: 0,
            total: 0,
        };
    }

    const policySelected = options?.placementPolicy
        ? selectIslandsForPlacement(islands, options.placementPolicy).selected
        : islands;
    const excluded = options?.excludedIslandIds
        ? new Set(options.excludedIslandIds)
        : null;
    const filtered = excluded
        ? policySelected.filter((island) => !excluded.has(island.id))
        : policySelected;

    const voxelIds = new Set<string>();
    for (const island of filtered) {
        if (island.source === 'voxel') voxelIds.add(island.id);
    }

    let detached = 0;
    let minima = 0;
    let residualVoxel = 0;
    let minorResidualVoxel = 0;
    let largeResidualVoxel = 0;
    let maxResidualArea: number | undefined;
    let allResidualVoxelHaveArea = true;

    for (const island of filtered) {
        if (island.source === 'overhang') continue;
        if (island.grounded === true) continue;
        if (island.supported === true || (island.supportCount ?? 0) > 0) continue;
        if (
            island.source === 'minima'
            && island.class === 'intersection'
            && (!island.matchedWith || voxelIds.has(island.matchedWith))
        ) {
            continue;
        }
        if (island.isDetached === true || island.startIsland === true) {
            detached++;
        } else if (island.source === 'minima' || island.class === 'intersection') {
            minima++;
        } else if (isResidualVoxelIsland(island)) {
            residualVoxel++;
            const area = effectiveResidualVoxelAreaMm2(island);
            if (area === undefined) {
                allResidualVoxelHaveArea = false;
                minorResidualVoxel++;
            } else {
                maxResidualArea = maxResidualArea === undefined ? area : Math.max(maxResidualArea, area);
                if (area > LARGE_RESIDUAL_VOXEL_ISLAND_MM2) {
                    largeResidualVoxel++;
                } else {
                    minorResidualVoxel++;
                }
            }
        }
    }

    const structuralCritical = detached + minima;
    const critical = structuralCritical + largeResidualVoxel;
    const total = structuralCritical + residualVoxel;
    return {
        detached,
        minima,
        residualVoxel,
        minorResidualVoxel,
        largeResidualVoxel,
        structuralCritical,
        critical,
        total,
        ...(allResidualVoxelHaveArea && maxResidualArea !== undefined
            ? { maxResidualVoxelAreaMm2: maxResidualArea }
            : {}),
    };
}

export interface PrintabilityRegion {
    islandId: string;
    source: DetectedIsland['source'];
    contact: Vec3;
    baseZ: number;
    /** Detector footprint area (mm²) at the contact layer. */
    footprintAreaMm2: number;
    /** Fraction of the footprint within a placed tip's disc (0–1). */
    coverage: number;
    /** Effective disc radius the coverage test used (mm). */
    coverageRadiusMm: number;
    /** Footprint area no tip reaches (mm²). */
    uncoveredAreaMm2: number;
    /** Plan distance from the furthest footprint cell to a holding tip, capped. */
    freeSpanMm: number;
    /** Demand row from the load budget (mm²), when the island carries area. */
    demandMm2: number;
    capacityMm2: number;
    deficitMm2: number;
    severity: PrintabilitySeverity;
}

export interface PeelOverlayLayer {
    zMm: number;
    peel: Uint8Array;
}

/**
 * Plan-resolution paint target for the model shader: the Screened Stefan
 * adhesion pressure, max-projected over the representative layers, plus the
 * individual sampled layers so the cross-section cap can show pressure at Z.
 */
export interface PeelOverlay {
    minX: number;
    minY: number;
    cellMm: number;
    nx: number;
    ny: number;
    /** Peak peel pressure over the representative layers, 0–255. */
    peel: Uint8Array;
    /** Individual sampled layers on the same grid, sorted ascending by `zMm`. */
    layers?: PeelOverlayLayer[];
}

export interface PrintabilityReport {
    verdict: PrintabilityVerdict;
    regions: PrintabilityRegion[];
    uncoveredRegions: number;
    deficientRegions: number;
    criticalRegions: number;
    totalFootprintAreaMm2: number;
    uncoveredAreaMm2: number;
    uncoveredFraction: number;
    worst: PrintabilityRegion | null;
    loadBudget: LoadBudgetReport;
    /** Peel force per sampled layer; utilization is zero until a frame is solved. */
    peelCurve: LayerPeelPoint[];
    /** Peak peel force across the sampled layers (N). */
    peakPeelForceN: number;
    peakPeelLayerZMm: number;
    /** Largest cross-section expansion shock in the profile (unitless, 1 = none). */
    peakAreaJumpRatio: number;
    /** Worst free span across all regions (mm, capped at `MAX_FREE_SPAN_MM`). */
    maxFreeSpanMm: number;
    /** Frame utilization supplied by the caller, when the solver has run. */
    frameMaxUtilizationPct: number;
    /** Stefan adhesion paint for the model shader; absent without sampled peel fields. */
    peelOverlay?: PeelOverlay;
    /** Discrete unsupported-island breakdown derived from the evaluated scan list. */
    islandBreakdown?: UnsupportedIslandBreakdown;
    /** Islands excluded by placement policy before scoring. */
    policyExcludedIslands: number;
    /** Islands intentionally excluded from the checks by the run. */
    excludedIslands: number;
    /** Islands not scored for structural reasons (covered duplicates, grounded, no voxels). */
    unscoredIslands: number;
}

export interface PrintabilityInput {
    /** Overhang/voxel islands from the live scan (`filteredIslands` or `structuralIslands`). */
    islands: readonly DetectedIsland[];
    /** Live support state; tips and shaft sizes are read from it. */
    snapshot: SupportState;
    modelId?: string;
    /** The density knob the run used: one support's share of surface (mm²). */
    areaPerSupportMm2: number;
    profile?: RepresentativeLayerProfile;
    poseDragMomentMm3?: number;
    poseTotalDragMomentMm3?: number;
    toppleCoverageNeeded?: boolean;
    /** Frame solver result, when one exists for the same edit. */
    frame?: {
        maxTipUtilizationPct: number;
        maxMemberUtilizationPct: number;
        /** Absent defaults to `evaluated` for callers with only numbers; reports
         *  from the solver always carry it. */
        memberEvaluation?: FrameMemberEvaluation;
        /** False when the peel load's first moments are not balanced by contacts. */
        peelMomentsBalanced?: boolean;
    };
    /** Optional occluding mesh for the coverage test; omitted on the live path for speed. */
    mesh?: THREE.Mesh;
    /** The placement policy the run used: islands it suppresses are not scored. */
    placementPolicy?: Partial<IslandPlacementPolicySettings> | ResolvedIslandPlacementPolicy | null;
    /** Island ids intentionally left uncovered by the run (cull, policy, micro). */
    excludedIslandIds?: ReadonlySet<string> | readonly string[];
}

interface HoldingTip {
    tip: Vec3;
    contactDiameterMm: number;
}

/** A tip's own contact width, which is what its pull-off limit scales with. */
function coneContact(cone: ContactCone | undefined): { pos: Vec3; contactDiameterMm: number; bodyDiameterMm?: number } | null {
    if (!cone?.pos) return null;
    return {
        pos: cone.pos,
        contactDiameterMm: cone.profile?.contactDiameterMm ?? 0.28,
        bodyDiameterMm: cone.profile?.bodyDiameterMm,
    };
}

function diskContact(disk: ContactDisk | undefined): { pos: Vec3; contactDiameterMm: number } | null {
    if (!disk?.pos) return null;
    return { pos: disk.pos, contactDiameterMm: disk.contactDiameterMm ?? 0.28 };
}

function lastSegmentDiameter(segments: Segment[] | undefined): number | undefined {
    return segments?.[segments.length - 1]?.diameter;
}

/**
 * Tips and the shaft width behind each one, read from the snapshot's typed
 * collections. Mirrors the contact set the auto-place run builds for its own
 * load budget: trunks, branches, stumps and leaves carry a cone, sticks and
 * twigs bridge with two; braces and kickstands carry no model contact.
 */
function collectHoldingTips(snapshot: SupportState, modelId?: string): { tips: HoldingTip[]; contacts: PlacedContact[] } {
    const tips: HoldingTip[] = [];
    const contacts: PlacedContact[] = [];
    const add = (contact: { pos: Vec3; contactDiameterMm: number; bodyDiameterMm?: number } | null, shaftDiameterMm?: number): void => {
        if (!contact) return;
        tips.push({ tip: contact.pos, contactDiameterMm: contact.contactDiameterMm });
        contacts.push({ tip: contact.pos, preset: 'structure', shaftDiameterMm: shaftDiameterMm ?? contact.bodyDiameterMm });
    };

    for (const trunk of Object.values(snapshot.trunks ?? {})) {
        if (modelId !== undefined && trunk.modelId !== modelId) continue;
        add(coneContact(trunk.contactCone), lastSegmentDiameter(trunk.segments));
    }
    for (const branch of Object.values(snapshot.branches ?? {})) {
        if (modelId !== undefined && branch.modelId !== modelId) continue;
        add(coneContact(branch.contactCone), lastSegmentDiameter(branch.segments));
    }
    for (const leaf of Object.values(snapshot.leaves ?? {})) {
        if (modelId !== undefined && leaf.modelId !== modelId) continue;
        add(coneContact(leaf.contactCone));
    }
    for (const stump of Object.values(snapshot.stumps ?? {})) {
        if (modelId !== undefined && stump.modelId !== modelId) continue;
        add(coneContact(stump.contactCone), lastSegmentDiameter(stump.segments));
    }
    for (const stick of Object.values(snapshot.sticks ?? {})) {
        if (modelId !== undefined && stick.modelId !== modelId) continue;
        const a = coneContact(stick.contactConeA);
        const b = coneContact(stick.contactConeB);
        add(a && b ? (b.pos.z > a.pos.z ? b : a) : (a ?? b), lastSegmentDiameter(stick.segments));
    }
    for (const twig of Object.values(snapshot.twigs ?? {})) {
        if (modelId !== undefined && twig.modelId !== modelId) continue;
        const a = diskContact(twig.contactDiskA);
        const b = diskContact(twig.contactDiskB);
        add(a && b ? (b.pos.z > a.pos.z ? b : a) : (a ?? b), lastSegmentDiameter(twig.segments));
    }
    return { tips, contacts };
}

/**
 * Peel force per sampled layer, plus the peaks the panel and shader read. This
 * is the curve that exists with no supports at all: the demand side never needs
 * a solved frame, so adhesion is available on a freshly imported model.
 * Utilization fields are zero because no tip is being loaded here; the panel
 * only shows them when a solved report exists.
 */
function buildPeelCurve(profile: RepresentativeLayerProfile | undefined): {
    curve: LayerPeelPoint[];
    peakPeelForceN: number;
    peakPeelLayerZMm: number;
    peakAreaJumpRatio: number;
} {
    if (!profile || profile.layers.length === 0) {
        return { curve: [], peakPeelForceN: 0, peakPeelLayerZMm: 0, peakAreaJumpRatio: 1 };
    }
    const fallbackAreaMm2 = Math.max(1, profile.peakAreaMm2);
    const samples = profile.samples ?? profile.layers.map((layer) => ({ zMm: layer.zMm, areaMm2: layer.areaMm2 }));
    const sampled = computePeelLayerSamples(samples, profile.layers, fallbackAreaMm2);

    const points: Array<{ zMm: number; areaMm2: number; peelForceN: number }> = [];
    let peakPeelForceN = 0;
    let peakPeelLayerZMm = 0;
    for (const sample of sampled) {
        const zMm = Math.round(sample.zMm * 1000) / 1000;
        points.push({
            zMm,
            areaMm2: Math.round(sample.areaMm2 * 100) / 100,
            peelForceN: Math.round(sample.forceN * 1000) / 1000,
        });
        if (sample.forceN > peakPeelForceN) {
            peakPeelForceN = sample.forceN;
            peakPeelLayerZMm = zMm;
        }
    }

    let peakAreaJumpRatio = 1;
    for (const layer of profile.layers) {
        if (layer.areaJumpRatio > peakAreaJumpRatio) peakAreaJumpRatio = layer.areaJumpRatio;
    }
    const curve: LayerPeelPoint[] = points.map((point) => ({
        ...point,
        maxTipUtilPct: 0,
        maxMemberUtilPct: 0,
        critical: Math.abs(point.zMm - peakPeelLayerZMm) < 1e-6,
    }));
    return { curve, peakPeelForceN, peakPeelLayerZMm, peakAreaJumpRatio };
}

function severityFor(region: PrintabilityRegion): PrintabilitySeverity {
    // A hole is critical only when it is both large and beyond the bridgeable
    // span. An 8 mm² rim with a 3.9 mm span is a warning: the hand-supported
    // Puck print has a 13.3 mm² uncovered patch at 3.9 mm and prints.
    if (
        region.uncoveredAreaMm2 >= CRITICAL_UNCOVERED_AREA_MM2
        && region.freeSpanMm >= HIGH_LEVERAGE_SPAN_MM
    ) return 'critical';
    if (
        region.uncoveredAreaMm2 < MIN_MATERIAL_UNCOVERED_MM2
        && region.coverage >= 0.90
    ) {
        return 'ok';
    }
    if (region.freeSpanMm < HIGH_LEVERAGE_SPAN_MM
        && (region.coverage >= REGION_COVERAGE_TARGET
            || region.uncoveredAreaMm2 < MIN_MATERIAL_UNCOVERED_MM2)) {
        return 'ok';
    }
    return 'warn';
}

/**
 * Rasterize the Screened Stefan adhesion pressure into a plan overlay. The field
 * exists per representative layer, so this is a max projection normalized to the
 * model's own hottest cell: it answers "where does the part peel", not "at which
 * Z" (the peak/hover rings still carry Z). No fields → no overlay.
 */
const peelOverlayCache = new WeakMap<
    Float32Array,
    {
        layerCount: number;
        lastPressure: Float32Array;
        cellMm: number;
        nx: number;
        ny: number;
        peel: Uint8Array;
        layers: PeelOverlayLayer[];
    }
>();

function buildPeelOverlay(profile: RepresentativeLayerProfile | undefined): PeelOverlay | undefined {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let peelPeak = 0;
    const layersWithFields = (profile?.overlayLayers && profile.overlayLayers.length > 0
        ? profile.overlayLayers
        : (profile?.layers ?? [])).filter((layer) => layer.stefanField);
    if (layersWithFields.length === 0) return undefined;
    for (const layer of layersWithFields) {
        const field = layer.stefanField!;
        minX = Math.min(minX, field.minX);
        minY = Math.min(minY, field.minY);
        maxX = Math.max(maxX, field.minX + field.cellMm * Math.max(0, field.nx - 1));
        maxY = Math.max(maxY, field.minY + field.cellMm * Math.max(0, field.ny - 1));
        if (field.peakPressureMm2 > peelPeak) peelPeak = field.peakPressureMm2;
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || peelPeak <= 0) return undefined;

    const firstPressure = layersWithFields[0].stefanField!.pressure;
    const lastPressure = layersWithFields[layersWithFields.length - 1].stefanField!.pressure;
    const cached = peelOverlayCache.get(firstPressure);
    if (cached && cached.layerCount === layersWithFields.length && cached.lastPressure === lastPressure) {
        return {
            minX,
            minY,
            cellMm: cached.cellMm,
            nx: cached.nx,
            ny: cached.ny,
            peel: cached.peel,
            layers: cached.layers,
        };
    }

    const cellMm = Math.max(OVERLAY_MIN_CELL_MM, Math.max(maxX - minX, maxY - minY) / OVERLAY_MAX_SIDE);
    const nx = Math.floor((maxX - minX) / cellMm) + 1;
    const ny = Math.floor((maxY - minY) / cellMm) + 1;
    const peel = new Uint8Array(nx * ny);
    const overlayLayers: PeelOverlayLayer[] = layersWithFields.map((layer) => ({
        zMm: layer.zMm,
        peel: new Uint8Array(nx * ny),
    }));
    let painted = false;

    // Sample the solved field at every texel instead of stamping one texel per
    // field cell: the field grid (~0.75 mm) is coarser than the overlay (0.5 mm),
    // and stamping left the in-between texels at zero, which rendered as a dot
    // lattice. Bilinear keeps the pressure continuous.
    const scale = PEEL_FULL / peelPeak;
    for (let iy = 0; iy < ny; iy++) {
        const y = minY + iy * cellMm;
        for (let ix = 0; ix < nx; ix++) {
            const x = minX + ix * cellMm;
            const outIdx = iy * nx + ix;
            let best = 0;
            for (let li = 0; li < layersWithFields.length; li++) {
                const field = layersWithFields[li].stefanField!;
                const fx = (x - field.minX) / field.cellMm - 0.5;
                const fy = (y - field.minY) / field.cellMm - 0.5;
                if (fx < -1 || fy < -1 || fx > field.nx || fy > field.ny) continue;
                const x0 = Math.floor(fx);
                const y0 = Math.floor(fy);
                const tx = fx - x0;
                const ty = fy - y0;
                const x1 = Math.min(field.nx - 1, Math.max(0, x0 + 1));
                const y1 = Math.min(field.ny - 1, Math.max(0, y0 + 1));
                const cx0 = Math.min(field.nx - 1, Math.max(0, x0));
                const cy0 = Math.min(field.ny - 1, Math.max(0, y0));
                const p00 = field.pressure[cy0 * field.nx + cx0];
                const p10 = field.pressure[cy0 * field.nx + x1];
                const p01 = field.pressure[y1 * field.nx + cx0];
                const p11 = field.pressure[y1 * field.nx + x1];
                const value = (p00 * (1 - tx) + p10 * tx) * (1 - ty) + (p01 * (1 - tx) + p11 * tx) * ty;
                if (value > 0) {
                    overlayLayers[li].peel[outIdx] = Math.min(PEEL_FULL, Math.round(value * scale));
                }
                if (value > best) best = value;
            }
            if (best <= 0) continue;
            const value = Math.min(PEEL_FULL, Math.round(best * scale));
            if (value > 0) {
                peel[outIdx] = value;
                painted = true;
            }
        }
    }

    if (!painted) return undefined;
    overlayLayers.sort((a, b) => a.zMm - b.zMm);
    peelOverlayCache.set(firstPressure, {
        layerCount: layersWithFields.length,
        lastPressure,
        cellMm,
        nx,
        ny,
        peel,
        layers: overlayLayers,
    });
    return { minX, minY, cellMm, nx, ny, peel, layers: overlayLayers };
}

/**
 * Build the live printability report for one model. Call after every support
 * edit, in the same debounce as the frame solve.
 */
export function evaluatePrintability(input: PrintabilityInput): PrintabilityReport {
    const { snapshot, modelId, areaPerSupportMm2 } = input;
    // Islands the run intentionally left uncovered (placement policy, load cull,
    // micro noise) are not scored and their demand is not charged to the budget.
    const policySelected = input.placementPolicy
        ? selectIslandsForPlacement(input.islands, input.placementPolicy).selected
        : input.islands;
    const excluded = input.excludedIslandIds
        ? new Set(input.excludedIslandIds)
        : null;
    const islands = excluded
        ? policySelected.filter((island) => !excluded.has(island.id))
        : policySelected;
    const policyExcludedIslands = Math.max(0, input.islands.length - policySelected.length);
    const excludedIslands = Math.max(0, policySelected.length - islands.length);
    const { tips, contacts } = collectHoldingTips(snapshot, modelId);
    const tipIndex = new HoldingTipIndex(tips.map((t) => t.tip));
    const coverageTips = tips.map((t) => t.tip);

    const loadBudget = computeLoadBudget({
        islands: [...islands],
        contacts,
        areaPerSupportMm2,
        poseDragMomentMm3: input.poseDragMomentMm3,
        poseTotalDragMomentMm3: input.poseTotalDragMomentMm3,
        toppleCoverageNeeded: input.toppleCoverageNeeded ?? false,
    });
    const budgetByIsland = new Map(loadBudget.rows.map((row) => [row.islandId, row]));

    const overhangParentIds = new Set(
        islands.filter((island) => island.source === 'overhang').map((island) => island.id),
    );
    const regions: PrintabilityRegion[] = [];
    for (const island of islands) {
        if (
            island.source !== 'overhang'
            && island.coveredByOverhangId !== undefined
            && overhangParentIds.has(island.coveredByOverhangId)
        ) {
            continue;
        }
        const voxels = island.contactVoxels;
        if (!voxels || voxels.count === 0) continue;
        if (island.grounded || island.baseZ <= PLATE_EPSILON_MM) continue;
        // The detector's own area, not `count × 0.25²`: overhang footprints are
        // sampled at the scan's `pxMm` (0.05 mm by default), so counting them at
        // the voxel detector's cell size inflated a 30 mm plate to 21,746 mm².
        const areaMm2 = island.areaMm2 && island.areaMm2 > 0
            ? island.areaMm2
            : voxels.count * FOOTPRINT_CELL_AREA_MM2;
        if (!(areaMm2 > 0)) continue;

        const radiusMm = coverageRadiusForRegion(island);
        // Nothing placed below the region: every cell is bare and at the cap, and
        // the cell visits would only rediscover that. This is the common live state.
        const coverage = tips.length === 0
            ? 0
            : computeRegionCoverage(island, coverageTips, radiusMm, input.mesh);
        const uncoveredAreaMm2 = areaMm2 * (1 - coverage);
        const freeSpanMm = tips.length === 0
            ? MAX_FREE_SPAN_MM
            : freeSpanForRegion(island, tipIndex, island.baseZ);
        const row = budgetByIsland.get(island.id);
        const region: PrintabilityRegion = {
            islandId: island.id,
            source: island.source,
            contact: { x: island.contact.x, y: island.contact.y, z: island.contact.z },
            baseZ: island.baseZ,
            footprintAreaMm2: areaMm2,
            coverage,
            coverageRadiusMm: radiusMm,
            uncoveredAreaMm2,
            freeSpanMm,
            demandMm2: row?.demandMm2 ?? areaMm2,
            capacityMm2: row?.capacityMm2 ?? 0,
            deficitMm2: row?.deficitMm2 ?? areaMm2,
            severity: 'ok',
        };
        region.severity = severityFor(region);
        regions.push(region);
    }

    let totalFootprintAreaMm2 = 0;
    let uncoveredAreaMm2 = 0;
    let uncoveredRegions = 0;
    let deficientRegions = 0;
    let criticalRegions = 0;
    let maxFreeSpanMm = 0;
    let worst: PrintabilityRegion | null = null;
    for (const region of regions) {
        totalFootprintAreaMm2 += region.footprintAreaMm2;
        uncoveredAreaMm2 += region.uncoveredAreaMm2;
        if (region.severity !== 'ok' && region.uncoveredAreaMm2 >= MIN_MATERIAL_UNCOVERED_MM2) uncoveredRegions++;
        if (region.severity === 'warn') deficientRegions++;
        if (region.severity === 'critical') criticalRegions++;
        if (region.freeSpanMm > maxFreeSpanMm) maxFreeSpanMm = region.freeSpanMm;
        if (
            worst === null
            || region.uncoveredAreaMm2 > worst.uncoveredAreaMm2 + 1e-6
            || (Math.abs(region.uncoveredAreaMm2 - worst.uncoveredAreaMm2) <= 1e-6 && region.deficitMm2 > worst.deficitMm2)
        ) {
            worst = region;
        }
    }

    const uncoveredFraction = totalFootprintAreaMm2 > 0 ? uncoveredAreaMm2 / totalFootprintAreaMm2 : 0;
    const memberEvaluated = input.frame?.memberEvaluation === undefined
        || input.frame.memberEvaluation === 'evaluated';
    const frameMaxUtilizationPct = Math.max(
        input.frame?.maxTipUtilizationPct ?? 0,
        memberEvaluated ? input.frame?.maxMemberUtilizationPct ?? 0 : 0,
    );
    // The per-island load budget is a report: a fully covered region whose own
    // row has no assigned capacity is not a coverage failure. Only a material
    // uncovered/warn region decides the verdict.
    const underSupported = uncoveredRegions > 0 || deficientRegions > 0;
    const overloaded = frameMaxUtilizationPct > 100 || input.frame?.peelMomentsBalanced === false;
    const structuralllyHollow = criticalRegions > 0
        || (uncoveredFraction >= CRITICAL_UNCOVERED_FRACTION
            && uncoveredAreaMm2 >= CRITICAL_UNCOVERED_AREA_MM2
            && maxFreeSpanMm >= HIGH_LEVERAGE_SPAN_MM);

    let verdict: PrintabilityVerdict;
    if ((underSupported && overloaded) || structuralllyHollow) {
        verdict = 'critical';
    } else if (overloaded) {
        verdict = 'overloaded';
    } else if (underSupported) {
        verdict = 'underSupported';
    } else {
        verdict = 'ready';
    }

    const peel = buildPeelCurve(input.profile);
    return {
        verdict,
        regions,
        uncoveredRegions,
        deficientRegions,
        criticalRegions,
        totalFootprintAreaMm2,
        uncoveredAreaMm2,
        uncoveredFraction,
        worst,
        loadBudget,
        peelCurve: peel.curve,
        peakPeelForceN: peel.peakPeelForceN,
        peakPeelLayerZMm: peel.peakPeelLayerZMm,
        peakAreaJumpRatio: peel.peakAreaJumpRatio,
        maxFreeSpanMm,
        frameMaxUtilizationPct,
        peelOverlay: buildPeelOverlay(input.profile),
        islandBreakdown: summarizeUnsupportedIslands(islands),
        policyExcludedIslands,
        excludedIslands,
        unscoredIslands: Math.max(0, input.islands.length - policyExcludedIslands - excludedIslands - regions.length),
    };
}

/**
 * The Coverage row's own status, using the same materiality the verdict uses.
 * A sub-material uncovered area (below `MIN_MATERIAL_UNCOVERED_MM2` per
 * region) is reported as a number but is not a coverage failure, so it must
 * not paint the row red while the banner says Checks Passed.
 */
export function coverageCheckStatus(report: PrintabilityReport): CoverageCheckStatus {
    if (report.verdict === 'critical' || report.criticalRegions > 0) return 'fail';
    if (report.uncoveredRegions > 0 || report.deficientRegions > 0 || report.maxFreeSpanMm >= HIGH_LEVERAGE_SPAN_MM) return 'warn';
    return 'ok';
}
