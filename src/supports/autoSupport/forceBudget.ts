/**
 * The force budget: the peel each placed support carries, in newtons, against
 * the load that support can hold, in newtons.
 *
 * Why it exists. `loadBudget` and the Phase 1c Voronoi pass both budget in
 * **mm²**: demand is area times a unitless traction multiplier, and capacity is
 * the density knob's own spacing rescaled. Neither can see the two quantities
 * that decide whether a support breaks — the newtons the layer puts on it, and
 * the newtons its contact (or its own shaft) can hold. This module evaluates
 * the forest we actually placed:
 *
 * - **Demand** is the representative layer's peel force — the same
 *   `computeLayerPeelForceAndCop` the frame solver uses — split across that
 *   layer's Stefan pressure mask and charged cell by cell to the nearest active
 *   tip in plan (the nearest-support / Voronoi assumption Cao et al. 2025 use).
 * - **Capacity** is `strength × min(contact area, thinnest section of the tip's
 *   own entity)`. The strength is the support break strength the frame solver
 *   divides by, so a budget reading and a stress reading cannot disagree.
 *
 * That makes this the capacity-constrained covering test for the tips we placed:
 * a row above 100% is a contact that would pull off before the layer releases.
 * Each over-budget row carries the farthest cell point it serves and the nearest
 * down-facing surface point to it, which is where an added contact removes the
 * most load per millimetre of new support.
 *
 * What it is not: a replacement for the frame solve. This is a local,
 * nearest-support allocation (each cell is one support's job); the frame solve
 * is the global redistribution (how the cured layer as a diaphragm shares the
 * same layer force across every tip and every brace). Both readings are kept
 * because they fail differently: a local cell can exceed a contact's strength
 * while the global frame still balances, and a member can overload under the
 * frame while every local cell sits inside its support's share.
 */

import {
    footprintBounds,
    footprintX,
    footprintY,
    footprintZ,
} from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type { Vec3 } from '../types';
import { MAX_SIDE_WALL_CONTACT_LEAN_DEG } from '@/supports/PlacementLogic/ConeAxisPolicy';
import { DEFAULT_SUPPORT_BREAK_STRENGTH_MPA } from './greenMaterialCalibration';
import {
    computeRegionSpacing,
    steepFlatAnchorBandTop,
    steepFlatSpacingMultiplier,
} from './gridPlacement';
import {
    computeCuredDeadWeightN,
    computeLayerPeelForceAndCop,
    LATERAL_PEEL_DRAG_RATIO,
    type SupportGraph,
} from './supportGraphStress';
import { NOMINAL_PEEL_PRESSURE_MPA } from './treeSynthesis';
import { maxSelfSupportingLedgeMm, type AutoSupportSettings } from './settings';
import {
    labelStefanComponents,
    type RepresentativeLayer,
    type RepresentativeLayerProfile,
    type StefanPressureField,
} from './tractionOptimization';
import type { ForceBudgetReport, ForceBudgetTipRow } from './types';
import type { RegionDensityBudget } from './zDensityBudget';

/** Critical layers evaluated per call, highest layer force first. */
export const FORCE_BUDGET_MAX_LAYERS = 3;
/** Maximum extra pre-merge column peak layers appended by `selectForceBudgetLayers`. */
export const MAX_COLUMN_FORCE_BUDGET_LAYERS = 4;
/** Target tip utilization ceiling (accounts for 3-DOF COP eccentricity + lateral shear). */
export const FORCE_BUDGET_UTILIZATION_TARGET = 0.85;
/** Von Mises amplification from 8% lateral peel drag: sqrt(1 + 3 * 0.08²). */
export const VON_MISES_SHEAR_FACTOR = Math.sqrt(1 + 3 * LATERAL_PEEL_DRAG_RATIO * LATERAL_PEEL_DRAG_RATIO);
/** Surfaces slightly above the layer plane (contact at the layer's own base). */
const ISLAND_WINDOW_ABOVE_MM = 1.0;
/** Plan bucket size for the nearest-tip lookup (mm). */
const TIP_BUCKET_MM = 2.0;
/** Ring cap for the nearest-tip lookup; beyond this the layer is treated as unserved. */
const MAX_BUCKET_RINGS = 512;
/** Contact diameters below this are treated as the smallest printable tip. */
const MIN_CONTACT_DIAMETER_MM = 0.1;
/** +15% linear-Z density envelope buffer matching zDensityBudget. */
const Z_DENSITY_BUFFER = 0.15;
/** Per-pass force-budget contact addition cap bounds `[32, 180]`. */
export const FORCE_BUDGET_PASS_CAP_MIN = 32;
export const FORCE_BUDGET_PASS_CAP_MAX = 180;

/**
 * Scale the per-pass force-budget contact addition cap smoothly by peak layer
 * area and preset support area within `[32, 180]`, keeping small models bounded
 * while giving large/chunky models enough per-pass structural headroom.
 */
export function computeForceBudgetPassCap(
    peakAreaMm2: number,
    areaPerSupportMm2: number = 10,
): number {
    if (!Number.isFinite(peakAreaMm2) || peakAreaMm2 <= 0) {
        return FORCE_BUDGET_PASS_CAP_MIN;
    }
    const safeAreaPerSupport = Number.isFinite(areaPerSupportMm2) && areaPerSupportMm2 > 0
        ? areaPerSupportMm2
        : 10;
    const raw = Math.round(peakAreaMm2 / safeAreaPerSupport);
    return Math.min(FORCE_BUDGET_PASS_CAP_MAX, Math.max(FORCE_BUDGET_PASS_CAP_MIN, raw));
}

/** Reports carry rounded values: two runs of the same plan (main thread and
 *  worker, or two identical runs) must serialize identically, and the last
 *  bits of a Float32-derived pressure are noise, not physics. */
function roundTo(value: number, decimals: number): number {
    const scale = 10 ** decimals;
    return Math.round(value * scale) / scale;
}

export interface ForceBudgetTipInput {
    entityId?: string;
    pos: Vec3;
    contactDiameterMm: number;
    /** Narrowest member section on the tip's own entity (mm), when the graph knows one. */
    memberDiameterMm?: number;
}

export interface ForceBudgetInput {
    tips: readonly ForceBudgetTipInput[];
    profile: RepresentativeLayerProfile | undefined;
    /** Down-facing surfaces an added contact may land on. */
    islands: readonly DetectedIsland[];
    /** Support break strength (MPa), already derated from the datasheet. */
    strengthMpa?: number;
    maxLayers?: number;
    /** Optional per-surface upper Z ceilings (e.g. steepFlatAnchorBandTop on steepFlat faces). */
    maxZBySurfaceId?: ReadonlyMap<string, number>;
}

function bucketCell(x: number, y: number): number {
    const cx = Math.floor(x / TIP_BUCKET_MM);
    const cy = Math.floor(y / TIP_BUCKET_MM);
    return (cx + 32768) * 65536 + (cy + 32768);
}

/** Bucketed nearest-tip lookup, exact for ties broken by the lower tip index. */
class TipPlanIndex {
    private readonly buckets = new Map<number, number[]>();
    private readonly tips: readonly ForceBudgetTipInput[];

    constructor(tips: readonly ForceBudgetTipInput[], active: readonly number[]) {
        this.tips = tips;
        for (const index of active) {
            const tip = tips[index];
            const key = bucketCell(tip.pos.x, tip.pos.y);
            const list = this.buckets.get(key);
            if (list) list.push(index);
            else this.buckets.set(key, [index]);
        }
    }

    nearest(x: number, y: number): number {
        let bestD2 = Infinity;
        let bestIndex = -1;
        const cx = Math.floor(x / TIP_BUCKET_MM);
        const cy = Math.floor(y / TIP_BUCKET_MM);
        for (let ring = 0; ring <= MAX_BUCKET_RINGS; ring++) {
            for (let dx = -ring; dx <= ring; dx++) {
                for (let dy = -ring; dy <= ring; dy++) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
                    const list = this.buckets.get((cx + dx + 32768) * 65536 + (cy + dy + 32768));
                    if (!list) continue;
                    for (const index of list) {
                        const tip = this.tips[index];
                        const d2 = (tip.pos.x - x) ** 2 + (tip.pos.y - y) ** 2;
                        if (d2 < bestD2 || (d2 === bestD2 && index < bestIndex)) {
                            bestD2 = d2;
                            bestIndex = index;
                        }
                    }
                }
            }
            if (bestIndex >= 0 && bestD2 <= (ring * TIP_BUCKET_MM) ** 2) break;
            if (bestD2 === 0) break;
        }
        return bestIndex;
    }
}

interface IslandSurface {
    island: DetectedIsland;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    /** Highest surface voxel Z (mm). A steep flat spans many mm and its
     *  `baseZ` alone cannot tell whether the face is at a layer. */
    maxZMm: number;
    voxelCount: number;
}

function isTrivialCoreBackedLedge(island: DetectedIsland): boolean {
    if (island.source !== 'overhang' || island.steepFlat || island.startIsland || island.isDetached) {
        return false;
    }
    if (
        island.maxCantileverStandoffMm === undefined
        || !Number.isFinite(island.maxCantileverStandoffMm)
        || (island.coreBackedFraction ?? 0) < 0.85
    ) {
        return false;
    }
    const wLedge = maxSelfSupportingLedgeMm(island.overhangAngleDeg ?? 0);
    return wLedge > 0 && island.maxCantileverStandoffMm <= wLedge;
}

function downFacingSurfaces(islands: readonly DetectedIsland[]): IslandSurface[] {
    const out: IslandSurface[] = [];
    for (const island of islands) {
        if (island.interior) continue;
        if (
            island.source !== 'overhang'
            && island.source !== 'minima'
            && island.source !== 'voxel'
            && island.source !== 'intersection'
        ) {
            continue;
        }
        if (isTrivialCoreBackedLedge(island)) continue;
        const footprint = island.contactVoxels;
        if (footprint && footprint.count > 0) {
            const bounds = footprintBounds(footprint);
            if (!bounds) continue;
            let maxZMm = island.baseZ;
            for (let index = 0; index < footprint.count; index++) {
                const z = footprintZ(footprint, index) ?? island.baseZ;
                if (z > maxZMm) maxZMm = z;
            }
            out.push({ island, ...bounds, maxZMm, voxelCount: footprint.count });
        } else {
            out.push({
                island,
                minX: island.contact.x,
                maxX: island.contact.x,
                minY: island.contact.y,
                maxY: island.contact.y,
                maxZMm: island.contact.z,
                voxelCount: 0,
            });
        }
    }
    return out;
}

/** Distance from a plan point to an axis-aligned box, in plan (mm). */
function planDistanceToBox(x: number, y: number, box: IslandSurface): number {
    const dx = x < box.minX ? box.minX - x : x > box.maxX ? x - box.maxX : 0;
    const dy = y < box.minY ? box.minY - y : y > box.maxY ? y - box.maxY : 0;
    return Math.hypot(dx, dy);
}

/**
 * The surfaces an added force-budget contact may land on: the covered
 * formation overhangs plus class-2 force-augmented steep flats. A steep flat
 * forms on its own, so it is never a formation target; it becomes an add
 * target only when an over-budget cell has no closer formation surface. Flats
 * past the side-wall contact bound are dropped because their cone would be
 * refused at placement; interiors are excluded for the same reason.
 */
export function collectForceBudgetSurfaces(
    islands: readonly DetectedIsland[],
    formationIslands: readonly DetectedIsland[],
): DetectedIsland[] {
    const byId = new Map<string, DetectedIsland>();
    for (const island of formationIslands) {
        if (isTrivialCoreBackedLedge(island)) continue;
        byId.set(island.id, island);
    }
    for (const island of islands) {
        if (island.source !== 'overhang' || !island.steepFlat || island.interior) continue;
        if (isTrivialCoreBackedLedge(island)) continue;
        if ((island.overhangAngleDeg ?? 0) > MAX_SIDE_WALL_CONTACT_LEAN_DEG) continue;
        const footprint = island.contactVoxels;
        if (!footprint || footprint.count === 0) continue;
        byId.set(island.id, island);
    }
    return [...byId.values()];
}

/**
 * 3-tier priority for force-budget surface selection (Option 4A):
 * - Tier 0: Uncovered (`placedCnt === 0`) or under-target (`placedCnt < nZTarget`) `< 45°` formation overhangs (`!steepFlat`).
 * - Tier 1: Covered `< 45°` formation overhangs (`!steepFlat`) with remaining `nMax` headroom.
 * - Tier 2: Self-supporting `steepFlat` surfaces (last-resort backup even when `placedCnt === 0`).
 */
export function forceBudgetSurfaceTier(
    surface: Pick<DetectedIsland, 'id' | 'steepFlat'>,
    placedByRegion: ReadonlyMap<string, number>,
    regionBudgets: ReadonlyMap<string, RegionDensityBudget>,
): 0 | 1 | 2 {
    if (surface.steepFlat) return 2;
    const placedCnt = placedByRegion.get(surface.id) ?? 0;
    const b = regionBudgets.get(surface.id);
    if (placedCnt === 0 || (b !== undefined && placedCnt < b.nZTarget)) return 0;
    return 1;
}

/** Build per-surface Z ceilings (`steepFlatAnchorBandTop`) for `steepFlat` surfaces when `!slenderPart`. */
export function buildForceBudgetMaxZBySurfaceId(
    surfaces: readonly DetectedIsland[],
    slenderPart: boolean,
): Map<string, number> {
    const out = new Map<string, number>();
    if (slenderPart) return out;
    for (const s of surfaces) {
        if (!s.steepFlat) continue;
        const capZ = steepFlatAnchorBandTop(s, false);
        if (Number.isFinite(capZ)) out.set(s.id, capZ);
    }
    return out;
}

export interface SteepFlatForceBudgetOptions {
    slenderPart?: boolean;
    partThicknessMm?: number;
    /** Optional explicit Z ceiling override (defaults to `steepFlatAnchorBandTop(surface, slenderPart)`). */
    maxZMm?: number;
}

/**
 * Deterministic density-scaled contact ceiling `nMaxSteep` for an unbudgeted
 * Tier-2 `steepFlat` surface: `(bandSurfaceAreaMm2 / sSteep²) * (1 + Z_DENSITY_BUFFER)`.
 * Returns `0` when the surface lies entirely above `anchorBandTop`, and at least `1`
 * whenever `bandSurfaceAreaMm2 > 0`.
 */
export function computeSteepFlatForceBudgetMaxContacts(
    surface: DetectedIsland,
    settings: AutoSupportSettings,
    options?: SteepFlatForceBudgetOptions,
): number {
    const slenderPart = options?.slenderPart ?? false;
    const anchorBandTop = options?.maxZMm !== undefined
        ? options.maxZMm
        : steepFlatAnchorBandTop(surface, slenderPart);
    if (surface.baseZ > anchorBandTop) return 0;

    const fp = surface.contactVoxels;
    const pFp = fp?.pxMm ?? 0.25;
    let cosTheta = 1.0;
    if (surface.surfaceNormal) {
        const nLen = Math.hypot(surface.surfaceNormal.x, surface.surfaceNormal.y, surface.surfaceNormal.z);
        if (nLen > 1e-6) {
            cosTheta = Math.min(1.0, Math.max(0.25, Math.abs(surface.surfaceNormal.z) / nLen));
        }
    } else if (Number.isFinite(surface.overhangAngleDeg)) {
        cosTheta = Math.min(1.0, Math.max(0.25, Math.cos(((surface.overhangAngleDeg as number) * Math.PI) / 180)));
    }

    const projAreaMm2 = Math.max(surface.areaMm2 ?? 0, fp ? fp.count * pFp * pFp : 0);
    const totalSurfaceAreaMm2 = surface.surfaceAreaMm2 !== undefined && surface.surfaceAreaMm2 > 0
        ? surface.surfaceAreaMm2
        : projAreaMm2 / cosTheta;
    if (!(totalSurfaceAreaMm2 > 0)) return 0;

    let bandFraction = 1.0;
    if (fp && fp.count > 0) {
        if (Number.isFinite(anchorBandTop)) {
            let inBand = 0;
            for (let i = 0; i < fp.count; i++) {
                const vz = footprintZ(fp, i) ?? surface.baseZ;
                if (vz <= anchorBandTop) inBand++;
            }
            if (inBand === 0) return 0;
            bandFraction = inBand / fp.count;
        }
    } else if (Number.isFinite(anchorBandTop)) {
        const maxZ = Number.isFinite(surface.maxZ) ? (surface.maxZ as number) : surface.baseZ;
        bandFraction = maxZ <= anchorBandTop
            ? 1.0
            : Math.min(1.0, Math.max(0, (anchorBandTop - surface.baseZ) / Math.max(1e-3, maxZ - surface.baseZ)));
    }

    const bandSurfaceAreaMm2 = totalSurfaceAreaMm2 * bandFraction;
    if (!(bandSurfaceAreaMm2 > 0)) return 0;

    const baseSpacing = computeRegionSpacing(surface, settings);
    const steepMult = steepFlatSpacingMultiplier(surface, baseSpacing, options?.partThicknessMm ?? 0);
    const sSteep = Math.max(0.5, baseSpacing * steepMult);
    const rawCells = bandSurfaceAreaMm2 / (sSteep * sSteep);
    return Math.max(1, Math.round(rawCells * (1 + Z_DENSITY_BUFFER)));
}

/**
 * Remaining contact headroom for `surface` in Force Budget Step 2a and Step 2b:
 * - Enforces `regionBudgets.get(id).nMaxStructural - curPlaced` when `id` is in `regionBudgets` (`0` if `steepFlat` above `maxZMm`).
 * - Enforces `computeSteepFlatForceBudgetMaxContacts - curPlaced` for unbudgeted Tier-2 `steepFlat` surfaces.
 * - Allows up to `needed` for unbudgeted deferred `< 45°` formation islands.
 */
export function computeForceBudgetRegionHeadroom(
    surface: DetectedIsland | undefined,
    islandId: string,
    needed: number,
    placedByRegion: ReadonlyMap<string, number>,
    regionBudgets: ReadonlyMap<string, RegionDensityBudget>,
    settings: AutoSupportSettings,
    options?: {
        slenderPart?: boolean;
        partThicknessMm?: number;
        maxZBySurfaceId?: ReadonlyMap<string, number>;
    },
): number {
    if (needed <= 0) return 0;
    const curPlaced = placedByRegion.get(islandId) ?? 0;
    const maxZMm = options?.maxZBySurfaceId?.get(islandId)
        ?? (surface?.steepFlat ? steepFlatAnchorBandTop(surface, options?.slenderPart ?? false) : undefined);
    if (surface && maxZMm !== undefined && surface.baseZ > maxZMm) {
        return 0;
    }
    const rb = regionBudgets.get(islandId);
    if (rb) {
        if (surface?.steepFlat && maxZMm !== undefined && Number.isFinite(maxZMm) && surface.contactVoxels && surface.contactVoxels.count > 0) {
            let anyInBand = false;
            for (let i = 0; i < surface.contactVoxels.count; i++) {
                if ((footprintZ(surface.contactVoxels, i) ?? surface.baseZ) <= maxZMm) {
                    anyInBand = true;
                    break;
                }
            }
            if (!anyInBand) return 0;
        }
        const maxAllowed = surface?.steepFlat ? rb.nMax : rb.nMaxStructural;
        return Math.max(0, maxAllowed - curPlaced);
    }
    if (surface?.steepFlat) {
        const maxSteep = computeSteepFlatForceBudgetMaxContacts(surface, settings, {
            slenderPart: options?.slenderPart,
            partThicknessMm: options?.partThicknessMm,
            maxZMm,
        });
        return Math.max(0, maxSteep - curPlaced);
    }
    return needed;
}

/** Check whether world `(x, y)` lies on or within `marginMm` of any active component in `field`. */
function pointMatchesActiveComponents(
    field: StefanPressureField,
    activeComps: ReadonlySet<number>,
    x: number,
    y: number,
    marginMm: number,
): boolean {
    if (activeComps.size === 0) return false;
    const { labels } = labelStefanComponents(field);
    const fi = (x - field.minX) / field.cellMm - 0.5;
    const fj = (y - field.minY) / field.cellMm - 0.5;
    const ci = Math.round(fi);
    const cj = Math.round(fj);
    if (ci >= 0 && ci < field.nx && cj >= 0 && cj < field.ny) {
        const direct = labels[cj * field.nx + ci];
        if (direct > 0 && activeComps.has(direct)) return true;
    }
    const rCells = Math.max(1, Math.ceil(marginMm / field.cellMm));
    const marginSq = marginMm * marginMm;
    const i0 = Math.max(0, ci - rCells);
    const i1 = Math.min(field.nx - 1, ci + rCells);
    const j0 = Math.max(0, cj - rCells);
    const j1 = Math.min(field.ny - 1, cj + rCells);
    for (let jj = j0; jj <= j1; jj++) {
        const dy = (fj - jj) * field.cellMm;
        const dySq = dy * dy;
        if (dySq > marginSq) continue;
        const row = jj * field.nx;
        for (let ii = i0; ii <= i1; ii++) {
            const lbl = labels[row + ii];
            if (lbl <= 0 || !activeComps.has(lbl)) continue;
            const dx = (fi - ii) * field.cellMm;
            if (dx * dx + dySq <= marginSq) return true;
        }
    }
    return false;
}

/** Find the 4-connected component label in `field` nearest to world `(x, y)` within `maxRadiusMm`. */
function nearestComponentLabelAt(
    field: StefanPressureField,
    x: number,
    y: number,
    maxRadiusMm: number,
): number {
    const { labels } = labelStefanComponents(field);
    const fi = (x - field.minX) / field.cellMm - 0.5;
    const fj = (y - field.minY) / field.cellMm - 0.5;
    const ci = Math.round(fi);
    const cj = Math.round(fj);
    if (ci >= 0 && ci < field.nx && cj >= 0 && cj < field.ny) {
        const direct = labels[cj * field.nx + ci];
        if (direct > 0) return direct;
    }
    const rCells = Math.max(1, Math.ceil(maxRadiusMm / field.cellMm));
    let bestD2 = maxRadiusMm * maxRadiusMm;
    let bestLbl = 0;
    const i0 = Math.max(0, ci - rCells);
    const i1 = Math.min(field.nx - 1, ci + rCells);
    const j0 = Math.max(0, cj - rCells);
    const j1 = Math.min(field.ny - 1, cj + rCells);
    for (let jj = j0; jj <= j1; jj++) {
        const dy = (fj - jj) * field.cellMm;
        const dySq = dy * dy;
        if (dySq > bestD2) continue;
        const row = jj * field.nx;
        for (let ii = i0; ii <= i1; ii++) {
            const lbl = labels[row + ii];
            if (lbl <= 0) continue;
            const dx = (fi - ii) * field.cellMm;
            const d2 = dx * dx + dySq;
            if (d2 <= bestD2) {
                bestD2 = d2;
                bestLbl = lbl;
            }
        }
    }
    return bestLbl;
}

/**
 * Trace causal 3D slice-overlap ancestry downward from `(targetLayerIdx, targetCompLabel)`
 * through lower representative layers `C_k -> C_{k-1} -> ...`.
 * Returns a map from representative layer index `l <= targetLayerIdx` to the set of
 * 4-connected component labels in `layers[l]` that physically feed into `(targetLayerIdx, targetCompLabel)`.
 */
function traceComponentAncestry(
    layers: readonly RepresentativeLayer[],
    targetLayerIdx: number,
    targetCompLabel: number,
): Map<number, Set<number>> {
    const ancestry = new Map<number, Set<number>>();
    if (targetLayerIdx < 0 || targetLayerIdx >= layers.length || targetCompLabel <= 0) {
        return ancestry;
    }
    ancestry.set(targetLayerIdx, new Set([targetCompLabel]));

    for (let l = targetLayerIdx - 1; l >= 0; l--) {
        const upperLayer = layers[l + 1];
        const lowerLayer = layers[l];
        const upperField = upperLayer?.stefanField;
        const lowerField = lowerLayer?.stefanField;
        const upperComps = ancestry.get(l + 1);
        if (!upperField || !lowerField || !upperComps || upperComps.size === 0) break;

        const { labels: lowerLabels } = labelStefanComponents(lowerField);
        const { labels: upperLabels } = labelStefanComponents(upperField);
        const dilateMm = Math.max(0.75, 0.5 * (upperField.cellMm + lowerField.cellMm));
        const dilateSq = dilateMm * dilateMm;
        const matched = new Set<number>();

        for (let j = 0; j < lowerField.ny; j++) {
            const y = lowerField.minY + (j + 0.5) * lowerField.cellMm;
            const uj0 = Math.max(0, Math.floor((y - dilateMm - upperField.minY) / upperField.cellMm));
            const uj1 = Math.min(upperField.ny - 1, Math.floor((y + dilateMm - upperField.minY) / upperField.cellMm));
            if (uj0 > uj1) continue;
            const lRow = j * lowerField.nx;
            for (let i = 0; i < lowerField.nx; i++) {
                const lComp = lowerLabels[lRow + i];
                if (lComp <= 0 || matched.has(lComp)) continue;
                const x = lowerField.minX + (i + 0.5) * lowerField.cellMm;
                const ui0 = Math.max(0, Math.floor((x - dilateMm - upperField.minX) / upperField.cellMm));
                const ui1 = Math.min(upperField.nx - 1, Math.floor((x + dilateMm - upperField.minX) / upperField.cellMm));
                if (ui0 > ui1) continue;
                let hit = false;
                for (let uj = uj0; uj <= uj1 && !hit; uj++) {
                    const uy = upperField.minY + (uj + 0.5) * upperField.cellMm;
                    const dy = y - uy;
                    const dySq = dy * dy;
                    if (dySq > dilateSq) continue;
                    const uRow = uj * upperField.nx;
                    for (let ui = ui0; ui <= ui1; ui++) {
                        const uComp = upperLabels[uRow + ui];
                        if (uComp <= 0 || !upperComps.has(uComp)) continue;
                        const ux = upperField.minX + (ui + 0.5) * upperField.cellMm;
                        const dx = x - ux;
                        if (dx * dx + dySq <= dilateSq) {
                            hit = true;
                            break;
                        }
                    }
                }
                if (hit) matched.add(lComp);
            }
        }
        if (matched.size === 0) break;
        ancestry.set(l, matched);
    }
    return ancestry;
}

/** Find the closest ancestor representative layer index `l` to height `zMm`. */
function closestAncestorLayerIndex(
    layers: readonly RepresentativeLayer[],
    ancestry: ReadonlyMap<number, Set<number>>,
    zMm: number,
): number {
    let bestIdx = -1;
    let bestDz = Infinity;
    for (const l of ancestry.keys()) {
        const dz = Math.abs(layers[l].zMm - zMm);
        if (dz < bestDz) {
            bestDz = dz;
            bestIdx = l;
        }
    }
    return bestIdx;
}

/** Check if a 3D point `(x, y, z)` belongs to the traced component ancestry. */
function pointBelongsToAncestry(
    layers: readonly RepresentativeLayer[],
    ancestry: ReadonlyMap<number, Set<number>>,
    pos: Vec3,
): boolean {
    const l = closestAncestorLayerIndex(layers, ancestry, pos.z);
    if (l < 0) return false;
    const field = layers[l].stefanField;
    const comps = ancestry.get(l);
    if (!field || !comps || comps.size === 0) return false;
    const marginMm = Math.max(1.5, 2.0 * field.cellMm);
    return pointMatchesActiveComponents(field, comps, pos.x, pos.y, marginMm);
}

/** Check if a candidate surface belongs to the traced component ancestry (at `z <= layerZMm + 0.5`). */
function surfaceBelongsToAncestry(
    layers: readonly RepresentativeLayer[],
    ancestry: ReadonlyMap<number, Set<number>>,
    surface: IslandSurface,
    layerZMm: number,
    maxZBySurfaceId?: ReadonlyMap<string, number>,
): boolean {
    const island = surface.island;
    if (island.baseZ > layerZMm + ISLAND_WINDOW_ABOVE_MM) return false;
    const surfaceMaxZ = maxZBySurfaceId?.get(island.id);
    if (surfaceMaxZ !== undefined && island.baseZ > surfaceMaxZ) return false;
    const zCap = surfaceMaxZ !== undefined ? Math.min(layerZMm + 0.5, surfaceMaxZ) : layerZMm + 0.5;
    const fp = island.contactVoxels;
    if (fp && fp.count > 0) {
        // Sample up to 32 evenly-spaced footprint voxels for fast causal membership check.
        const step = Math.max(1, Math.floor(fp.count / 32));
        for (let idx = 0; idx < fp.count; idx += step) {
            const vz = footprintZ(fp, idx) ?? island.baseZ;
            if (vz > zCap) continue;
            if (pointBelongsToAncestry(layers, ancestry, {
                x: footprintX(fp, idx),
                y: footprintY(fp, idx),
                z: vz,
            })) {
                return true;
            }
        }
        return false;
    }
    if (island.contact.z > zCap) return false;
    return pointBelongsToAncestry(layers, ancestry, island.contact);
}

/** Nearest down-facing surface voxel on causal ancestor surfaces of `(layerIndex, compLabel)`. */
function nearestCausalSurfacePoint(
    surfaces: readonly IslandSurface[],
    layers: readonly RepresentativeLayer[],
    ancestry: ReadonlyMap<number, Set<number>> | null,
    targetX: number,
    targetY: number,
    layerZMm: number,
    maxZBySurfaceId?: ReadonlyMap<string, number>,
): { island: DetectedIsland; pos: Vec3; snapMm: number } | null {
    let bestD2 = Infinity;
    let best: { island: DetectedIsland; pos: Vec3 } | null = null;
    for (const surface of surfaces) {
        const island = surface.island;
        if (island.baseZ > layerZMm + ISLAND_WINDOW_ABOVE_MM) continue;
        const surfaceMaxZ = maxZBySurfaceId?.get(island.id);
        if (surfaceMaxZ !== undefined && island.baseZ > surfaceMaxZ) continue;
        if (ancestry && !surfaceBelongsToAncestry(layers, ancestry, surface, layerZMm, maxZBySurfaceId)) continue;
        if (planDistanceToBox(targetX, targetY, surface) > Math.sqrt(bestD2)) continue;
        const zCap = surfaceMaxZ !== undefined ? Math.min(layerZMm + 0.5, surfaceMaxZ) : layerZMm + 0.5;
        const footprint = island.contactVoxels;
        if (footprint && footprint.count > 0) {
            for (let index = 0; index < footprint.count; index++) {
                const vx = footprintX(footprint, index);
                const vy = footprintY(footprint, index);
                const d2 = (vx - targetX) ** 2 + (vy - targetY) ** 2;
                if (d2 >= bestD2) continue;
                const vz = footprintZ(footprint, index) ?? island.baseZ;
                if (vz > zCap) continue;
                bestD2 = d2;
                best = { island, pos: { x: vx, y: vy, z: vz } };
            }
        } else if (island.contact.z <= zCap) {
            const d2 = (island.contact.x - targetX) ** 2 + (island.contact.y - targetY) ** 2;
            if (d2 < bestD2) {
                bestD2 = d2;
                best = { island, pos: { x: island.contact.x, y: island.contact.y, z: island.contact.z } };
            }
        }
    }
    if (!best) return null;
    return { ...best, snapMm: Math.sqrt(bestD2) };
}

/** Break load of one placed tip: the weaker of its contact and its own shaft. */
function tipCapacityN(tip: ForceBudgetTipInput, strengthMpa: number): number {
    const contactDiameter = Math.max(MIN_CONTACT_DIAMETER_MM, tip.contactDiameterMm);
    const contactArea = Math.PI * 0.25 * contactDiameter * contactDiameter;
    const memberArea = tip.memberDiameterMm !== undefined && tip.memberDiameterMm > 0
        ? Math.PI * 0.25 * tip.memberDiameterMm ** 2
        : Infinity;
    return strengthMpa * Math.min(contactArea, memberArea);
}

/**
 * Select the critical representative layers for force-budget evaluation:
 * global top `maxLayers` by total peel force, plus up to
 * `MAX_COLUMN_FORCE_BUDGET_LAYERS` pre-merge peak layers for elevated
 * ungrounded columns (sorted by descending `peakPreMergeAreaMm2`).
 */
export function selectForceBudgetLayers(
    profile: RepresentativeLayerProfile | undefined,
    layers: readonly RepresentativeLayer[],
    maxLayers: number = FORCE_BUDGET_MAX_LAYERS,
): Array<{ layer: RepresentativeLayer; layerIdx: number; forceN: number }> {
    const cap = Math.max(1, maxLayers);
    const allEntries = layers.map((layer, layerIdx) => {
        const field = layer.stefanField;
        if (!field || field.maskAreaMm2 <= 0) {
            return { layer, layerIdx, forceN: 0, ungroundedForceN: 0 };
        }
        const forceN = computeLayerPeelForceAndCop(
            layer,
            layer.areaMm2,
            computeCuredDeadWeightN(profile, layer.zMm),
        ).forceN;
        const groundedMask = field.coreGroundedMask;
        let totalW = 0;
        let ungroundedW = 0;
        for (let i = 0; i < field.pressure.length; i++) {
            const p = field.pressure[i];
            if (p > 0) {
                totalW += p;
                if (!groundedMask || groundedMask[i] !== 1) {
                    ungroundedW += p;
                }
            }
        }
        const ungroundedForceN = totalW > 0 ? forceN * (ungroundedW / totalW) : 0;
        return { layer, layerIdx, forceN, ungroundedForceN };
    });

    const selected = allEntries
        .filter((entry) => entry.forceN > 0)
        .sort((a, b) => b.forceN - a.forceN || a.layer.zMm - b.layer.zMm)
        .slice(0, cap)
        .map(({ layer, layerIdx, forceN }) => ({ layer, layerIdx, forceN }));

    const columns = profile?.ungroundedColumns;
    if (!columns || columns.length === 0) return selected;

    const selectedIdx = new Set(selected.map((e) => e.layerIdx));
    const sortedCols = [...columns].sort((a, b) => b.peakPreMergeAreaMm2 - a.peakPreMergeAreaMm2);
    let addedColumnLayers = 0;
    for (const col of sortedCols) {
        if (addedColumnLayers >= MAX_COLUMN_FORCE_BUDGET_LAYERS) break;
        const zLo = col.zBirthMm - 0.25;
        const zHi = col.mergedIntoBase ? col.zMergeMm - 0.05 : col.zMergeMm + 0.25;
        let best: (typeof allEntries)[number] | null = null;
        for (const entry of allEntries) {
            if (entry.forceN <= 0 || entry.ungroundedForceN <= 0) continue;
            if (entry.layer.zMm < zLo || entry.layer.zMm > zHi) continue;
            if (
                !best
                || entry.ungroundedForceN > best.ungroundedForceN
                || (entry.ungroundedForceN === best.ungroundedForceN && entry.forceN > best.forceN)
            ) {
                best = entry;
            }
        }
        if (best && !selectedIdx.has(best.layerIdx)) {
            selected.push({ layer: best.layer, layerIdx: best.layerIdx, forceN: best.forceN });
            selectedIdx.add(best.layerIdx);
            addedColumnLayers++;
        }
    }

    return selected;
}

/**
 * Evaluate the placed forest against the representative-layer peel field.
 * Rows are ordered worst-utilization first; every over-budget row carries an
 * `addPoint` when a down-facing surface is in reach.
 */
export function computeForceBudget(input: ForceBudgetInput): ForceBudgetReport {
    const tips = input.tips;
    const strengthMpa = Math.max(0.01, input.strengthMpa ?? DEFAULT_SUPPORT_BREAK_STRENGTH_MPA);
    const maxLayers = Math.max(1, input.maxLayers ?? FORCE_BUDGET_MAX_LAYERS);
    const layers = input.profile?.layers ?? [];
    const ungroundedColumns = input.profile?.ungroundedColumns ?? [];

    const peakDemandN = new Float64Array(tips.length);
    const tipPeakLayerZMm = new Float64Array(tips.length);
    const tipPeakLayerIdx = new Int32Array(tips.length).fill(-1);
    const peakCellX = new Float64Array(tips.length);
    const peakCellY = new Float64Array(tips.length);
    const peakDistanceMm = new Float64Array(tips.length);

    const layerOrder = selectForceBudgetLayers(input.profile, layers, maxLayers);

    const ancestryCache = new Map<string, Map<number, Set<number>>>();
    const getAncestry = (lIdx: number, compLbl: number): Map<number, Set<number>> => {
        const key = `${lIdx}:${compLbl}`;
        let cached = ancestryCache.get(key);
        if (!cached) {
            cached = traceComponentAncestry(layers, lIdx, compLbl);
            ancestryCache.set(key, cached);
        }
        return cached;
    };

    const isElevatedColumnBaseTip = (z: number): boolean => {
        for (const col of ungroundedColumns) {
            if (z >= col.zBirthMm - 0.5 && z <= col.zBirthMm + col.steppedSoleWindowMm + 0.5) {
                return true;
            }
        }
        return false;
    };

    let unattributedN = 0;
    let layersEvaluated = 0;
    const peakLayerZMm = layerOrder.length > 0 ? layerOrder[0].layer.zMm : 0;

    for (const { layer, layerIdx, forceN } of layerOrder) {
        const field = layer.stefanField;
        if (!field) continue;
        const active: number[] = [];
        for (let index = 0; index < tips.length; index++) {
            if (tips[index].pos.z <= layer.zMm + 0.5) active.push(index);
        }
        if (active.length === 0) {
            unattributedN = Math.max(unattributedN, forceN);
            continue;
        }
        const groundedMask = field.coreGroundedMask;
        let totalWeightSum = 0;
        let ungroundedWeightSum = 0;
        for (let index = 0; index < field.pressure.length; index++) {
            const pressure = field.pressure[index];
            if (pressure > 0) {
                totalWeightSum += pressure;
                if (!groundedMask || groundedMask[index] !== 1) {
                    ungroundedWeightSum += pressure;
                }
            }
        }
        if (!(totalWeightSum > 0)) {
            unattributedN = Math.max(unattributedN, forceN);
            continue;
        }
        // Entire layer is plate-grounded solid core: zero ungrounded peel load for supports.
        if (!(ungroundedWeightSum > 0)) {
            layersEvaluated++;
            continue;
        }

        layersEvaluated++;
        const shareN = forceN / totalWeightSum;
        const nearest = new TipPlanIndex(tips, active);

        // Route interior floating core cells only to base-bearing / elevated
        // column-base / vertically-underneath tips.
        let birthZ = Infinity;
        for (const idx of active) {
            if (tips[idx].pos.z < birthZ) birthZ = tips[idx].pos.z;
        }
        const coreActive: number[] = [];
        for (const idx of active) {
            const tp = tips[idx].pos;
            if (tp.z <= birthZ + 3.0 || isElevatedColumnBaseTip(tp.z)) {
                coreActive.push(idx);
                continue;
            }
            const ci = Math.floor((tp.x - field.minX) / field.cellMm);
            const cj = Math.floor((tp.y - field.minY) / field.cellMm);
            if (ci >= 0 && ci < field.nx && cj >= 0 && cj < field.ny && field.pressure[cj * field.nx + ci] > 0) {
                coreActive.push(idx);
            }
        }
        const coreNearest = coreActive.length > 0 && coreActive.length < active.length
            ? new TipPlanIndex(tips, coreActive)
            : nearest;

        // When a multi-layer slice has >= 2 disconnected components, scope
        // cell-to-tip attribution by 3D component ancestry so disconnected
        // floating-leg cells never charge grounded-foot tips across empty air.
        let sliceCompLabels: Int32Array | null = null;
        let compNearest: Array<TipPlanIndex | null> | null = null;
        let compCoreNearest: Array<TipPlanIndex | null> | null = null;
        if (layers.length > 1 && ungroundedColumns.length > 0) {
            const labeled = labelStefanComponents(field);
            if (labeled.count >= 2) {
                sliceCompLabels = labeled.labels;
                const compHasUngrounded = new Uint8Array(labeled.count + 1);
                for (let idx = 0; idx < field.pressure.length; idx++) {
                    if (field.pressure[idx] <= 0) continue;
                    if (groundedMask && groundedMask[idx] === 1) continue;
                    const c = sliceCompLabels[idx];
                    if (c > 0) compHasUngrounded[c] = 1;
                }
                const coreActiveSet = new Set(coreActive);
                compNearest = new Array<TipPlanIndex | null>(labeled.count + 1).fill(null);
                compCoreNearest = new Array<TipPlanIndex | null>(labeled.count + 1).fill(null);
                for (let comp = 1; comp <= labeled.count; comp++) {
                    if (!compHasUngrounded[comp]) continue;
                    const ancestry = getAncestry(layerIdx, comp);
                    const compActive = active.filter((idx) => pointBelongsToAncestry(layers, ancestry, tips[idx].pos));
                    if (compActive.length === 0) continue;
                    const cNearest = new TipPlanIndex(tips, compActive);
                    const compCoreActive = compActive.filter((idx) => coreActiveSet.has(idx));
                    compNearest[comp] = cNearest;
                    compCoreNearest[comp] = compCoreActive.length > 0 && compCoreActive.length < compActive.length
                        ? new TipPlanIndex(tips, compCoreActive)
                        : cNearest;
                }
            }
        }

        const layerDemandN = new Float64Array(tips.length);
        const layerDistanceMm = new Float64Array(tips.length);
        const layerCellX = new Float64Array(tips.length);
        const layerCellY = new Float64Array(tips.length);
        let cellAreaUnattributedN = 0;

        for (let row = 0; row < field.ny; row++) {
            const y = field.minY + (row + 0.5) * field.cellMm;
            const rowOffset = row * field.nx;
            for (let column = 0; column < field.nx; column++) {
                const cellIdx = rowOffset + column;
                const pressure = field.pressure[cellIdx];
                if (pressure <= 0) continue;
                if (groundedMask && groundedMask[cellIdx] === 1) continue;
                const x = field.minX + (column + 0.5) * field.cellMm;
                const isInteriorCore = row > 0 && row + 1 < field.ny && column > 0 && column + 1 < field.nx
                    && field.pressure[cellIdx - 1] > 0
                    && field.pressure[cellIdx + 1] > 0
                    && field.pressure[cellIdx - field.nx] > 0
                    && field.pressure[cellIdx + field.nx] > 0;
                let tipIndex: number;
                if (sliceCompLabels && compNearest && compCoreNearest) {
                    const comp = sliceCompLabels[cellIdx];
                    const idxer = comp > 0 ? (isInteriorCore ? compCoreNearest[comp] : compNearest[comp]) : null;
                    tipIndex = idxer ? idxer.nearest(x, y) : -1;
                } else {
                    tipIndex = isInteriorCore ? coreNearest.nearest(x, y) : nearest.nearest(x, y);
                }
                const demandN = pressure * shareN;
                if (tipIndex < 0) {
                    cellAreaUnattributedN += demandN;
                    continue;
                }
                layerDemandN[tipIndex] += demandN;
                const distanceMm = Math.hypot(tips[tipIndex].pos.x - x, tips[tipIndex].pos.y - y);
                if (distanceMm > layerDistanceMm[tipIndex]) {
                    layerDistanceMm[tipIndex] = distanceMm;
                    layerCellX[tipIndex] = x;
                    layerCellY[tipIndex] = y;
                }
            }
        }
        unattributedN = Math.max(unattributedN, cellAreaUnattributedN);

        for (let index = 0; index < tips.length; index++) {
            if (layerDemandN[index] <= peakDemandN[index]) continue;
            peakDemandN[index] = layerDemandN[index];
            tipPeakLayerZMm[index] = layer.zMm;
            tipPeakLayerIdx[index] = layerIdx;
            peakCellX[index] = layerCellX[index];
            peakCellY[index] = layerCellY[index];
            peakDistanceMm[index] = layerDistanceMm[index];
        }
    }

    const surfaces = downFacingSurfaces(input.islands);

    const rows: ForceBudgetTipRow[] = [];
    let skippedNoSurface = 0;

    for (let index = 0; index < tips.length; index++) {
        const tip = tips[index];
        const capacityN = tipCapacityN(tip, strengthMpa);
        const demandN = peakDemandN[index];
        const targetCapN = (capacityN / VON_MISES_SHEAR_FACTOR) * FORCE_BUDGET_UTILIZATION_TARGET;
        const deficitN = Math.max(0, demandN - targetCapN);
        const utilizationPct = capacityN > 0 ? (100 * demandN) / capacityN : 0;

        let addPoint: ForceBudgetTipRow['addPoint'];
        if (deficitN > 0) {
            const lIdx = tipPeakLayerIdx[index];
            let ancestry: Map<number, Set<number>> | null = null;
            if (lIdx >= 0 && layers[lIdx]?.stefanField) {
                const field = layers[lIdx].stefanField!;
                const compLbl = nearestComponentLabelAt(
                    field,
                    peakCellX[index],
                    peakCellY[index],
                    Math.max(2.0, 2.5 * field.cellMm),
                );
                if (compLbl > 0) ancestry = getAncestry(lIdx, compLbl);
            }
            const surface = nearestCausalSurfacePoint(
                surfaces,
                layers,
                ancestry,
                peakCellX[index],
                peakCellY[index],
                tipPeakLayerZMm[index],
                input.maxZBySurfaceId,
            );
            if (surface) {
                addPoint = {
                    islandId: surface.island.id,
                    steepFlat: Boolean(surface.island.steepFlat),
                    pos: {
                        x: roundTo(surface.pos.x, 4),
                        y: roundTo(surface.pos.y, 4),
                        z: roundTo(surface.pos.z, 4),
                    },
                    normal: {
                        x: roundTo(surface.island.surfaceNormal?.x ?? 0, 4),
                        y: roundTo(surface.island.surfaceNormal?.y ?? 0, 4),
                        z: roundTo(surface.island.surfaceNormal?.z ?? -1, 4),
                    },
                    snapMm: roundTo(surface.snapMm, 3),
                };
            } else {
                skippedNoSurface++;
            }
        }

        rows.push({
            entityId: tip.entityId,
            pos: {
                x: roundTo(tip.pos.x, 4),
                y: roundTo(tip.pos.y, 4),
                z: roundTo(tip.pos.z, 4),
            },
            contactDiameterMm: roundTo(tip.contactDiameterMm, 4),
            memberDiameterMm: tip.memberDiameterMm === undefined ? undefined : roundTo(tip.memberDiameterMm, 4),
            capacityN: roundTo(capacityN, 6),
            demandN: roundTo(demandN, 6),
            utilizationPct: roundTo(utilizationPct, 2),
            deficitN: roundTo(deficitN, 6),
            layerZMm: roundTo(tipPeakLayerZMm[index], 3),
            maxCellDistanceMm: roundTo(peakDistanceMm[index], 3),
            addPoint,
        });
    }

    rows.sort((a, b) =>
        b.utilizationPct - a.utilizationPct
        || b.demandN - a.demandN
        || a.pos.z - b.pos.z
        || a.pos.x - b.pos.x
        || a.pos.y - b.pos.y
        || (a.entityId ?? '').localeCompare(b.entityId ?? ''));

    let totalDemandN = 0;
    let totalCapacityN = 0;
    let overloadedTips = 0;
    for (const row of rows) {
        totalDemandN += row.demandN;
        totalCapacityN += row.capacityN;
        if (row.utilizationPct > 100) overloadedTips++;
    }

    return {
        rows,
        layersEvaluated,
        peakLayerZMm: roundTo(peakLayerZMm, 3),
        totalDemandN: roundTo(totalDemandN, 6),
        totalCapacityN: roundTo(totalCapacityN, 6),
        overloadedTips,
        unattributedN: roundTo(unattributedN, 6),
        skippedNoSurface,
        strengthMpa,
        referencePressureMpa: NOMINAL_PEEL_PRESSURE_MPA,
        worst: rows[0] ?? null,
    };
}

/**
 * The same budget built from a `SupportGraph`: tip nodes supply the contact
 * diameters, and each tip's own entity supplies its narrowest member section.
 * Shared host shafts are deliberately not charged here — the frame solve owns
 * the load path through them.
 */
export function computeForceBudgetFromGraph(
    graph: SupportGraph,
    profile: RepresentativeLayerProfile | undefined,
    islands: readonly DetectedIsland[],
    strengthMpa: number = DEFAULT_SUPPORT_BREAK_STRENGTH_MPA,
    maxLayers?: number,
    options?: {
        maxZBySurfaceId?: ReadonlyMap<string, number>;
    },
): ForceBudgetReport {
    const narrowestByEntity = new Map<string, number>();
    for (const member of graph.members) {
        const previous = narrowestByEntity.get(member.entityId);
        if (previous === undefined || member.diameterMm < previous) {
            narrowestByEntity.set(member.entityId, member.diameterMm);
        }
    }
    const tips: ForceBudgetTipInput[] = [];
    for (const node of graph.nodes) {
        if (node.kind !== 'tip' || !node.entityId) continue;
        tips.push({
            entityId: node.entityId,
            pos: node.pos,
            contactDiameterMm: node.tipContactDiameterMm ?? 0.28,
            memberDiameterMm: narrowestByEntity.get(node.entityId),
        });
    }
    return computeForceBudget({
        tips,
        profile,
        islands,
        strengthMpa,
        maxLayers,
        maxZBySurfaceId: options?.maxZBySurfaceId,
    });
}

export interface CausalComponentDeficit {
    layerIndex: number;
    layerZMm: number;
    compLabel: number;
    demandN: number;
    capacityN: number;
    targetCapacityN: number;
    deficitN: number;
    copX: number;
    copY: number;
    tipEntityIds: string[];
    ancestorSurfaces: DetectedIsland[];
}

/**
 * Evaluate causal 3D slice-overlap component peel demand vs cumulative tip
 * capacity across the top critical representative layers. Each disconnected
 * cured component at layer `z_k` is traced downward (`C_k -> C_{k-1} -> ...`)
 * to collect its own placed tips and lower candidate surfaces (excluding
 * plate-grounded components).
 */
export function computeCausalComponentDeficits(
    graph: SupportGraph,
    profile: RepresentativeLayerProfile | undefined,
    islands: readonly DetectedIsland[],
    strengthMpa: number = DEFAULT_SUPPORT_BREAK_STRENGTH_MPA,
    maxLayers: number = FORCE_BUDGET_MAX_LAYERS,
    options?: {
        maxZBySurfaceId?: ReadonlyMap<string, number>;
    },
): CausalComponentDeficit[] {
    const layers = profile?.layers ?? [];
    if (layers.length === 0) return [];
    const safeStrength = Math.max(0.01, strengthMpa);

    const narrowestByEntity = new Map<string, number>();
    for (const member of graph.members) {
        const previous = narrowestByEntity.get(member.entityId);
        if (previous === undefined || member.diameterMm < previous) {
            narrowestByEntity.set(member.entityId, member.diameterMm);
        }
    }
    const tips: ForceBudgetTipInput[] = [];
    for (const node of graph.nodes) {
        if (node.kind !== 'tip' || !node.entityId) continue;
        tips.push({
            entityId: node.entityId,
            pos: node.pos,
            contactDiameterMm: node.tipContactDiameterMm ?? 0.28,
            memberDiameterMm: narrowestByEntity.get(node.entityId),
        });
    }
    if (tips.length === 0) return [];

    const surfaces = downFacingSurfaces(islands);
    const layerOrder = selectForceBudgetLayers(profile, layers, maxLayers);

    const deficits: CausalComponentDeficit[] = [];

    for (const { layer, layerIdx, forceN } of layerOrder) {
        const field = layer.stefanField;
        if (!field) continue;
        const { labels, count } = labelStefanComponents(field);
        if (count <= 0) continue;

        const groundedMask = field.coreGroundedMask;
        let totalWeight = 0;
        const compUngroundedWeight = new Float64Array(count + 1);
        const compSumX = new Float64Array(count + 1);
        const compSumY = new Float64Array(count + 1);

        for (let j = 0; j < field.ny; j++) {
            const y = field.minY + (j + 0.5) * field.cellMm;
            const row = j * field.nx;
            for (let i = 0; i < field.nx; i++) {
                const idx = row + i;
                const p = field.pressure[idx];
                if (p <= 0) continue;
                totalWeight += p;
                if (groundedMask && groundedMask[idx] === 1) continue;
                const comp = labels[idx];
                if (comp <= 0) continue;
                const x = field.minX + (i + 0.5) * field.cellMm;
                compUngroundedWeight[comp] += p;
                compSumX[comp] += x * p;
                compSumY[comp] += y * p;
            }
        }
        if (!(totalWeight > 0)) continue;

        for (let comp = 1; comp <= count; comp++) {
            const uW = compUngroundedWeight[comp];
            if (!(uW > 0)) continue;
            const demandN = forceN * (uW / totalWeight);
            const ancestry = traceComponentAncestry(layers, layerIdx, comp);

            const tipEntityIds: string[] = [];
            let capacityN = 0;
            for (const tip of tips) {
                if (tip.pos.z > layer.zMm + 0.5) continue;
                if (layers.length > 1 && !pointBelongsToAncestry(layers, ancestry, tip.pos)) continue;
                if (tip.entityId) tipEntityIds.push(tip.entityId);
                capacityN += tipCapacityN(tip, safeStrength) / VON_MISES_SHEAR_FACTOR;
            }
            if (tipEntityIds.length === 0) continue;

            const targetCapacityN = demandN / FORCE_BUDGET_UTILIZATION_TARGET;
            const deficitN = Math.max(0, targetCapacityN - capacityN);
            if (!(deficitN > 1e-4)) continue;

            const ancestorSurfaces: DetectedIsland[] = [];
            for (const surface of surfaces) {
                const capZ = options?.maxZBySurfaceId?.get(surface.island.id);
                if (capZ !== undefined && surface.island.baseZ > capZ) continue;
                if (layers.length <= 1 || surfaceBelongsToAncestry(layers, ancestry, surface, layer.zMm, options?.maxZBySurfaceId)) {
                    ancestorSurfaces.push(surface.island);
                }
            }
            deficits.push({
                layerIndex: layerIdx,
                layerZMm: layer.zMm,
                compLabel: comp,
                demandN,
                capacityN,
                targetCapacityN,
                deficitN,
                copX: compSumX[comp] / uW,
                copY: compSumY[comp] / uW,
                tipEntityIds,
                ancestorSurfaces,
            });
        }
    }

    deficits.sort((a, b) => b.deficitN - a.deficitN || a.layerZMm - b.layerZMm || a.compLabel - b.compLabel);
    return deficits;
}
