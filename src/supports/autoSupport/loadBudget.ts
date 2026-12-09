/**
 * The load budget: how much surface each island's contacts are responsible for,
 * against what they can carry, as a report only.
 *
 * Why it exists. Today the plan decides how many supports exist by area (the
 * density knob modulates spacing), then chases an area-coverage target, then
 * dedupes and consolidates. None of those steps can say *which* region is short
 * and which has capacity to spare, so a change to density is a global bet. A
 * deficit budget is the field's answer (PrusaSlicer's SLA generator allocates
 * contacts from a per-island force deficit inherited down an island graph), and
 * this module computes that deficit for us **without changing any placement**:
 * the run reports what a budget would add and what it would cull, and nothing
 * moves until those numbers have been read.
 *
 * Units are mm² of unsupported surface, on both sides of the subtraction:
 *
 * - **Demand** is the island's own footprint area, plus a share of the demand of
 *   the islands it sits under (the load path: what hangs above it), plus, when
 *   the pose needs topple coverage, a share of the forest's demand proportional
 *   to the drag moment the patch carries.
 * - **Capacity** credits each placed support with the area the run's own density
 *   knob already assigns one support (`areaPerSupportMm2`), scaled by its band's
 *   cross-section relative to the structure band. So a region the current density
 *   serves evenly reads near zero, and a deficit reads as "this many mm² of this
 *   region are carried by nothing".
 *
 * That choice of unit is deliberate: it makes the model comparable to the density
 * we ship today, so the first reading of it is a measurement of our own model
 * rather than of PrusaSlicer's arbitrary constants. A calibrated capacity (a
 * printed matrix: what a 0.22 mm tip and a 1 mm shaft actually hold) replaces the
 * knob later, and only then does the budget become a count we can defend rather
 * than a redistribution of the supports we already place.
 *
 * What it is not: a simulation. No peel force, no weight of print, no FEA. The
 * demand is a share of a quantity the plan already computes, and the capacity is
 * a knob, which is why this reports instead of placing.
 */

import { footprintX, footprintY } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type { Vec3 } from '../types';
import { resolveSizingBand } from './parameterSizing';
import type { SizingPreset } from './settings';
import type { LoadBudgetIsland, LoadBudgetReport } from './types';

/** Footprint cells are the detector's own 0.25 mm grid, as `voxelFootprint` defines it. */
const FOOTPRINT_CELL_MM = 0.25;
/** Rise above another island below which two islands are treated as one level. */
const LEVEL_EPSILON_MM = 0.05;
/** Within this plan distance of a footprint, a contact counts as serving it. */
const CONTACT_ASSIGNMENT_MM = 1;
/** 2D XY spatial hash cell size (mm) for support tip indexing. */
const TIP_HASH_CELL_MM = 2.0;

interface FootprintIndexEntry {
    cells: Set<number>;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
}

export interface PlacedContact {
    tip: Vec3;
    /** The tier the support's island falls in, for capacity. */
    preset: SizingPreset;
    /** Actual placed shaft diameter (mm), when known; overrides tier-preset diameter for capacity scaling. */
    shaftDiameterMm?: number;
    /** Optional nominal band shaft diameter (mm); clamps `shaftDiameterMm` from above so anti-buckling thickening does not inflate surface capacity. */
    bandShaftDiameterMm?: number;
}

export interface LoadBudgetInput {
    islands: DetectedIsland[];
    contacts: PlacedContact[];
    /** From the settings the run used: the area one support is expected to cover. */
    areaPerSupportMm2: number;
    /** Optional nominal band shaft diameter (mm) applied when a contact omits `bandShaftDiameterMm`; clamps `shaftDiameterMm` from above. */
    bandShaftDiameterMm?: number;
    /** The pose's total drag moment (mm³), when the scan reported one. */
    poseDragMomentMm3?: number;
    /** The pose's unprojected total drag moment (mm³), matching island.dragMomentMm3's unprojected sum. */
    poseTotalDragMomentMm3?: number;
    /** Whether the pose's verdict asked for anti-topple coverage at all. */
    toppleCoverageNeeded: boolean;
    /** Optional fulcrum edge point in world XY for downward cantilever moment lever calculation. */
    fulcrumPointXY?: { x: number; y: number };
    /** Optional outward overturning unit normal in world XY. */
    overturnDirXY?: { x: number; y: number };
    /** Optional already-placed tips (pos + areaMm2) anchored below cantilever islands. */
    existingTips?: ReadonlyArray<{ pos: Vec3; areaMm2: number }>;
    /** Optional overall model height (mm) for downward lever weighting. */
    modelHeightMm?: number;
}

/** Index of the footprint cells and XY bbox one island occupies, or null when it carries none. */
function footprintCells(island: DetectedIsland): FootprintIndexEntry | null {
    const footprint = island.contactVoxels;
    if (!footprint || footprint.count === 0) return null;
    const cells = new Set<number>();
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < footprint.count; i++) {
        const fx = footprintX(footprint, i);
        const fy = footprintY(footprint, i);
        if (fx < minX) minX = fx;
        if (fx > maxX) maxX = fx;
        if (fy < minY) minY = fy;
        if (fy > maxY) maxY = fy;
        const cx = Math.round(fx / FOOTPRINT_CELL_MM);
        const cy = Math.round(fy / FOOTPRINT_CELL_MM);
        cells.add((cx + 32768) * 65536 + (cy + 32768));
    }
    return { cells, minX, maxX, minY, maxY };
}

function tipBucketKey(bx: number, by: number): number {
    return (bx + 32768) * 65536 + (by + 32768);
}

function cellOf(x: number, y: number): number {
    return (Math.round(x / FOOTPRINT_CELL_MM) + 32768) * 65536 + (Math.round(y / FOOTPRINT_CELL_MM) + 32768);
}

/** A support's capacity: the area one support is expected to cover, credited by
 *  the cross-section of its actual placed shaft (when known, clamped from above
 *  by `bandShaftDiameterMm` so anti-buckling shaft thickening does not inflate
 *  tip/surface capacity) or the tier its island falls in relative to the
 *  structure band. */
export function capacityFor(
    tier: SizingPreset,
    areaPerSupportMm2: number,
    shaftDiameterMm?: number,
    bandShaftDiameterMm?: number,
): number {
    const baseline = resolveSizingBand('structure').shaftDiameterMm;
    const rawDiameter =
        shaftDiameterMm !== undefined && shaftDiameterMm > 0
            ? shaftDiameterMm
            : resolveSizingBand(tier).shaftDiameterMm;
    const effectiveDiameter =
        bandShaftDiameterMm !== undefined && bandShaftDiameterMm > 0
            ? Math.min(rawDiameter, bandShaftDiameterMm)
            : rawDiameter;
    return areaPerSupportMm2 * (effectiveDiameter / baseline) ** 2;
}

/**
 * Areas and the load path are stated per island, and every island keeps its own
 * row even when it ends up balanced: the report's value is in which regions sit
 * at the edges, not in the forest total.
 */
export function computeLoadBudget(input: LoadBudgetInput): LoadBudgetReport {
    const { islands, contacts, areaPerSupportMm2, poseDragMomentMm3, toppleCoverageNeeded } = input;

    const withArea = islands.filter((island) => (island.areaMm2 ?? 0) > 0);
    const islandsWithoutArea = islands.length - withArea.length;
    const forestDemandMm2 = withArea.reduce((sum, island) => sum + (island.areaMm2 ?? 0), 0);

    // Demand, top down: an island's own area plus the share of what sits above it
    // that lands directly on its footprint without an intermediate shelf occluding
    // the load path. Iterating lower shelves in descending baseZ order ensures the
    // highest shelf below intercepts first and carries the accumulated load down.
    const demandById = new Map<string, number>();
    for (const island of withArea) demandById.set(island.id, island.areaMm2 ?? 0);

    const fpEntryById = new Map<string, FootprintIndexEntry | null>();
    const cellsById = new Map<string, Set<number> | null>();
    for (const island of withArea) {
        const entry = footprintCells(island);
        fpEntryById.set(island.id, entry);
        cellsById.set(island.id, entry ? entry.cells : null);
    }
    const withCells = withArea.filter((island) => cellsById.get(island.id) !== null);
    const descending = [...withCells].sort((a, b) => b.baseZ - a.baseZ);

    // Cell → the islands that carry it, in descending baseZ order. A cell is
    // credited to the first lower island that intercepts it, so this replaces a
    // full island × island × cell scan with one walk of the upper island's own
    // cells. Same numbers, same tie order (`descending` is stable).
    const ownerIndicesByCell = new Map<number, number[]>();
    for (let index = 0; index < descending.length; index++) {
        const cells = cellsById.get(descending[index].id)!;
        for (const cell of cells) {
            const owners = ownerIndicesByCell.get(cell);
            if (owners) owners.push(index);
            else ownerIndicesByCell.set(cell, [index]);
        }
    }

    for (let upperIndex = 0; upperIndex < descending.length; upperIndex++) {
        const upper = descending[upperIndex];
        if (upper.baseZ <= LEVEL_EPSILON_MM) continue;
        const upperCells = cellsById.get(upper.id)!;
        if (upperCells.size === 0) continue;
        const carried = demandById.get(upper.id) ?? 0;
        const interceptedBy = new Map<number, number>();
        for (const cell of upperCells) {
            const owners = ownerIndicesByCell.get(cell);
            if (!owners) continue;
            for (const lowerIndex of owners) {
                if (lowerIndex === upperIndex) continue;
                const lower = descending[lowerIndex];
                if (lower.baseZ >= upper.baseZ - LEVEL_EPSILON_MM) continue;
                interceptedBy.set(lowerIndex, (interceptedBy.get(lowerIndex) ?? 0) + 1);
                break;
            }
        }
        for (const [lowerIndex, intercepted] of interceptedBy) {
            const lower = descending[lowerIndex];
            demandById.set(lower.id, (demandById.get(lower.id) ?? 0) + carried * (intercepted / upperCells.size));
        }
    }

    // Topple channel: route unanchored cantilever drag demand strictly downward
    // to reaction islands at `z_i <= z_m + 0.5 mm`, subtracting already-anchored
    // below-`z_m` support moment capacity. Single-island inputs preserve exact
    // `forestDemandMm2 * share` identity to machine precision.
    const totalPoseDrag = input.poseTotalDragMomentMm3 ?? poseDragMomentMm3;
    if (toppleCoverageNeeded && totalPoseDrag && totalPoseDrag > 0) {
        const heightMm = Math.max(
            10.0,
            input.modelHeightMm ?? withArea.reduce((maxZ, isl) => Math.max(maxZ, isl.baseZ), 0),
        );
        const fulcrum = input.fulcrumPointXY;
        const dir = input.overturnDirXY;
        const existingTips = input.existingTips;
        const leverForXY = (x: number, y: number): number => {
            if (!fulcrum || !dir) return 1.0;
            return Math.max(0.25, (fulcrum.x - x) * dir.x + (fulcrum.y - y) * dir.y);
        };

        for (const island of withArea) {
            const drag = island.dragMomentMm3 ?? 0;
            if (drag <= 0) continue;
            const share = Math.min(1, drag / totalPoseDrag);
            let unanchoredFraction = 1.0;
            if (existingTips && existingTips.length > 0) {
                let anchoredMoment = 0;
                for (const tip of existingTips) {
                    if (tip.pos.z > island.baseZ - 0.5) continue;
                    anchoredMoment += tip.areaMm2 * leverForXY(tip.pos.x, tip.pos.y) * Math.max(1.0, island.baseZ - tip.pos.z);
                }
                let dragBelowOrAt = 0;
                for (const other of withArea) {
                    if (other.baseZ <= island.baseZ + 0.5) {
                        dragBelowOrAt += other.dragMomentMm3 ?? 0;
                    }
                }
                if (dragBelowOrAt > 1e-6) {
                    unanchoredFraction = Math.min(1, Math.max(0, 1 - anchoredMoment / dragBelowOrAt));
                }
            }
            const deltaD = forestDemandMm2 * share * unanchoredFraction;
            if (deltaD <= 0) continue;

            const reactionCandidates = withArea.filter((cand) => cand.baseZ <= island.baseZ + 0.5);
            if (reactionCandidates.length <= 1) {
                demandById.set(island.id, (demandById.get(island.id) ?? 0) + deltaD);
                continue;
            }
            let weightSum = 0;
            const weights = reactionCandidates.map((cand) => {
                const area = Math.max(1e-6, cand.areaMm2 ?? 0);
                const lever = leverForXY(cand.contact?.x ?? 0, cand.contact?.y ?? 0);
                const zAdvantage = 1.0 + Math.max(0, island.baseZ - cand.baseZ) / heightMm;
                const w = area * lever * zAdvantage;
                weightSum += w;
                return w;
            });
            if (weightSum <= 1e-9) {
                demandById.set(island.id, (demandById.get(island.id) ?? 0) + deltaD);
                continue;
            }
            for (let ri = 0; ri < reactionCandidates.length; ri++) {
                const cand = reactionCandidates[ri];
                demandById.set(cand.id, (demandById.get(cand.id) ?? 0) + deltaD * (weights[ri] / weightSum));
            }
        }
    }

    // Capacity: each placed contact is credited to the island whose footprint it
    // landed on (rarely, to the nearest one within a contact radius).
    // Index support tips in a 2.0 mm 2D XY spatial hash grid and query only
    // cells overlapping each region's XY bbox (±margin) while preserving exact
    // `withArea` tie-breaking order.
    const capacityById = new Map<string, number>(withArea.map((island) => [island.id, 0]));
    if (contacts.length > 0 && withArea.length > 0) {
        const contactCells = new Float64Array(contacts.length);
        const tipBuckets = new Map<number, number[]>();
        for (let ci = 0; ci < contacts.length; ci++) {
            const tip = contacts[ci].tip;
            contactCells[ci] = cellOf(tip.x, tip.y);
            const key = tipBucketKey(
                Math.floor(tip.x / TIP_HASH_CELL_MM),
                Math.floor(tip.y / TIP_HASH_CELL_MM),
            );
            const bucket = tipBuckets.get(key);
            if (bucket) bucket.push(ci);
            else tipBuckets.set(key, [ci]);
        }

        const bestOwnerIdx = new Int32Array(contacts.length).fill(-1);
        const bestScoreByContact = new Float64Array(contacts.length).fill(Infinity);
        const bboxMarginMm = CONTACT_ASSIGNMENT_MM + FOOTPRINT_CELL_MM * 2;

        for (let ri = 0; ri < withArea.length; ri++) {
            const island = withArea[ri];
            const fpEntry = fpEntryById.get(island.id);
            if (!fpEntry) continue;
            const cells = fpEntry.cells;
            const islandMaxZ = Number.isFinite(island.maxZ) ? (island.maxZ as number) : island.baseZ;
            const maxZ = Math.max(island.baseZ, island.maxZ ?? island.baseZ);
            const candidateIsOverhang = island.source === 'overhang';
            const candidateIsTinyNonOverhang =
                !candidateIsOverhang && (island.areaMm2 ?? 0) <= 0.5;

            const bxMin = Math.floor((fpEntry.minX - bboxMarginMm) / TIP_HASH_CELL_MM);
            const bxMax = Math.floor((fpEntry.maxX + bboxMarginMm) / TIP_HASH_CELL_MM);
            const byMin = Math.floor((fpEntry.minY - bboxMarginMm) / TIP_HASH_CELL_MM);
            const byMax = Math.floor((fpEntry.maxY + bboxMarginMm) / TIP_HASH_CELL_MM);

            for (let bx = bxMin; bx <= bxMax; bx++) {
                for (let by = byMin; by <= byMax; by++) {
                    const bucket = tipBuckets.get(tipBucketKey(bx, by));
                    if (!bucket) continue;
                    for (let bi = 0; bi < bucket.length; bi++) {
                        const ci = bucket[bi];
                        const contact = contacts[ci];
                        if (contact.tip.z > islandMaxZ + 0.35 || contact.tip.z < island.baseZ - 0.50) continue;
                        const cell = contactCells[ci];
                        const distanceMm = cells.has(cell) ? 0 : nearestCellDistanceMm(cells, cell);
                        if (distanceMm > CONTACT_ASSIGNMENT_MM) continue;
                        // A contact belongs to the surface it landed on, not to the platform
                        // under it: plan distance decides, and the island whose Z span
                        // contains the tip breaks ties in favor of the sheet over a co-located speck.
                        const heightMm = contact.tip.z < island.baseZ
                            ? island.baseZ - contact.tip.z
                            : contact.tip.z > maxZ
                                ? contact.tip.z - maxZ
                                : 0;
                        const score = distanceMm + heightMm;
                        const prevOwnerIdx = bestOwnerIdx[ci];
                        const owner = prevOwnerIdx >= 0 ? withArea[prevOwnerIdx] : null;
                        const bestScoreMm = bestScoreByContact[ci];
                        const ownerIsTinyNonOverhang =
                            owner !== null && owner.source !== 'overhang' && (owner.areaMm2 ?? 0) <= 0.5;
                        const ownerIsOverhang = owner !== null && owner.source === 'overhang';

                        const wins = owner === null
                            || (candidateIsOverhang && ownerIsTinyNonOverhang && score <= bestScoreMm + 0.15)
                            || (!(ownerIsOverhang && candidateIsTinyNonOverhang && bestScoreMm <= score + 0.15)
                                && score < bestScoreMm);
                        if (wins) {
                            bestScoreByContact[ci] = score;
                            bestOwnerIdx[ci] = ri;
                        }
                    }
                }
            }
        }

        for (let ci = 0; ci < contacts.length; ci++) {
            const ownerIdx = bestOwnerIdx[ci];
            if (ownerIdx < 0) continue;
            const owner = withArea[ownerIdx];
            const contact = contacts[ci];
            capacityById.set(
                owner.id,
                (capacityById.get(owner.id) ?? 0) + capacityFor(
                    contact.preset,
                    areaPerSupportMm2,
                    contact.shaftDiameterMm,
                    contact.bandShaftDiameterMm ?? input.bandShaftDiameterMm,
                ),
            );
        }
    }

    const structureCapacity = capacityFor('structure', areaPerSupportMm2);
    const rows: LoadBudgetIsland[] = withArea.map((island) => {
        const demandMm2 = demandById.get(island.id) ?? 0;
        const capacityMm2 = capacityById.get(island.id) ?? 0;
        return { islandId: island.id, demandMm2, capacityMm2, deficitMm2: demandMm2 - capacityMm2 };
    });

    const inDeficit = rows.filter((row) => row.deficitMm2 > structureCapacity * 0.5);
    const inSurplus = rows.filter((row) => row.deficitMm2 < -structureCapacity * 0.5);
    const worst = inDeficit.reduce<LoadBudgetIsland | null>(
        (current, row) => (current === null || row.deficitMm2 > current.deficitMm2 ? row : current),
        null,
    );

    return {
        rows,
        totalDemandMm2: rows.reduce((sum, row) => sum + row.demandMm2, 0),
        totalCapacityMm2: rows.reduce((sum, row) => sum + row.capacityMm2, 0),
        wouldAdd: inDeficit.reduce((sum, row) => sum + Math.ceil(row.deficitMm2 / structureCapacity), 0),
        wouldCull: inSurplus.reduce((sum, row) => sum + Math.floor(-row.deficitMm2 / structureCapacity), 0),
        islandsInDeficit: inDeficit.length,
        islandsInSurplus: inSurplus.length,
        islandsWithoutArea,
        worst,
    };
}

/** O(1) outward-expanding Chebyshev ring probe up to `CONTACT_ASSIGNMENT_MM`. */
function nearestCellDistanceMm(cells: Set<number>, cell: number): number {
    if (cells.has(cell)) return 0;
    const x = Math.floor(cell / 65536) - 32768;
    const y = (cell % 65536) - 32768;
    const maxRadius = Math.ceil(CONTACT_ASSIGNMENT_MM / FOOTPRINT_CELL_MM);
    for (let r = 1; r <= maxRadius; r++) {
        const yLo = y - r + 32768;
        const yHi = y + r + 32768;
        for (let dx = -r; dx <= r; dx++) {
            const shiftedX = (x + dx + 32768) * 65536;
            if (cells.has(shiftedX + yLo) || cells.has(shiftedX + yHi)) {
                return r * FOOTPRINT_CELL_MM;
            }
        }
        const xLo = (x - r + 32768) * 65536;
        const xHi = (x + r + 32768) * 65536;
        for (let dy = -r + 1; dy <= r - 1; dy++) {
            const shiftedY = y + dy + 32768;
            if (cells.has(xLo + shiftedY) || cells.has(xHi + shiftedY)) {
                return r * FOOTPRINT_CELL_MM;
            }
        }
    }
    return Infinity;
}
