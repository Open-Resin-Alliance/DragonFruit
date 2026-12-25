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

export interface PlacedContact {
    tip: Vec3;
    /** The tier the support's island falls in, for capacity. */
    preset: SizingPreset;
    /** Actual placed shaft diameter (mm), when known; overrides tier-preset diameter for capacity scaling. */
    shaftDiameterMm?: number;
}

export interface LoadBudgetInput {
    islands: DetectedIsland[];
    contacts: PlacedContact[];
    /** From the settings the run used: the area one support is expected to cover. */
    areaPerSupportMm2: number;
    /** The pose's total drag moment (mm³), when the scan reported one. */
    poseDragMomentMm3?: number;
    /** The pose's unprojected total drag moment (mm³), matching island.dragMomentMm3's unprojected sum. */
    poseTotalDragMomentMm3?: number;
    /** Whether the pose's verdict asked for anti-topple coverage at all. */
    toppleCoverageNeeded: boolean;
}

/** Index of the footprint cells one island occupies, or null when it carries none. */
const footprintCellsCache = new WeakMap<object, Set<number>>();

function footprintCells(island: DetectedIsland): Set<number> | null {
    const footprint = island.contactVoxels;
    if (!footprint || footprint.count === 0) return null;
    const cached = footprintCellsCache.get(footprint as object);
    if (cached) return cached;
    const cells = new Set<number>();
    for (let i = 0; i < footprint.count; i++) {
        const cx = Math.round(footprintX(footprint, i) / FOOTPRINT_CELL_MM);
        const cy = Math.round(footprintY(footprint, i) / FOOTPRINT_CELL_MM);
        cells.add((cx + 32768) * 65536 + (cy + 32768));
    }
    footprintCellsCache.set(footprint as object, cells);
    return cells;
}

function cellOf(x: number, y: number): number {
    return (Math.round(x / FOOTPRINT_CELL_MM) + 32768) * 65536 + (Math.round(y / FOOTPRINT_CELL_MM) + 32768);
}

/** A support's capacity: the area one support is expected to cover, credited by
 *  the cross-section of its actual placed shaft (when known) or the tier its
 *  island falls in relative to the structure band. */
function capacityFor(tier: SizingPreset, areaPerSupportMm2: number, shaftDiameterMm?: number): number {
    const baseline = resolveSizingBand('structure').shaftDiameterMm;
    const band =
        shaftDiameterMm !== undefined && shaftDiameterMm > 0
            ? shaftDiameterMm
            : resolveSizingBand(tier).shaftDiameterMm;
    return areaPerSupportMm2 * (band / baseline) ** 2;
}

/**
 * Areas and the load path are stated per island, and every island keeps its own
 * row even when it ends up balanced: the report's value is in which regions sit
 * at the edges, not in the forest total.
 */
export function computeLoadBudget(input: LoadBudgetInput): LoadBudgetReport {
    const { islands, contacts, areaPerSupportMm2, poseDragMomentMm3, toppleCoverageNeeded } = input;

    const overhangParentIds = new Set(
        islands.filter((island) => island.source === 'overhang').map((island) => island.id),
    );
    const accountedIslands = islands.filter(
        (island) =>
            island.coveredByOverhangId === undefined
            || !overhangParentIds.has(island.coveredByOverhangId),
    );
    const withArea = accountedIslands.filter((island) => (island.areaMm2 ?? 0) > 0);
    const islandsWithoutArea = accountedIslands.length - withArea.length;
    const forestDemandMm2 = withArea.reduce((sum, island) => sum + (island.areaMm2 ?? 0), 0);

    // Demand, top down: an island's own area plus the share of what sits above it
    // that lands directly on its footprint without an intermediate shelf occluding
    // the load path. Iterating lower shelves in descending baseZ order ensures the
    // highest shelf below intercepts first and carries the accumulated load down.
    const demandById = new Map<string, number>();
    for (const island of withArea) demandById.set(island.id, island.areaMm2 ?? 0);

    const cellsById = new Map<string, Set<number> | null>();
    for (const island of withArea) cellsById.set(island.id, footprintCells(island));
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

    // Topple channel: a patch that carries drag is charged a share of the forest's
    // demand, and only when the pose's verdict asked for coverage at all.
    const totalPoseDrag = input.poseTotalDragMomentMm3 ?? poseDragMomentMm3;
    if (toppleCoverageNeeded && totalPoseDrag && totalPoseDrag > 0) {
        for (const island of withArea) {
            const drag = island.dragMomentMm3 ?? 0;
            if (drag <= 0) continue;
            const share = Math.min(1, drag / totalPoseDrag);
            demandById.set(island.id, (demandById.get(island.id) ?? 0) + forestDemandMm2 * share);
        }
    }

    // Capacity: each placed contact is credited to the island whose footprint it
    // landed on (rarely, to the nearest one within a contact radius).
    const capacityById = new Map<string, number>(withArea.map((island) => [island.id, 0]));
    if (contacts.length > 0 && withArea.length > 0) {
        const TIP_HASH_CELL_MM = 2.0;
        const tipBuckets = new Map<number, number[]>();
        const tipBucketKey = (bx: number, by: number) => (bx + 32768) * 65536 + (by + 32768);
        const contactCells = new Array<number>(contacts.length);
        for (let ci = 0; ci < contacts.length; ci++) {
            const tip = contacts[ci].tip;
            contactCells[ci] = cellOf(tip.x, tip.y);
            const k = tipBucketKey(Math.floor(tip.x / TIP_HASH_CELL_MM), Math.floor(tip.y / TIP_HASH_CELL_MM));
            let bucket = tipBuckets.get(k);
            if (!bucket) {
                bucket = [];
                tipBuckets.set(k, bucket);
            }
            bucket.push(ci);
        }

        const bestOwnerIdx = new Int32Array(contacts.length).fill(-1);
        const bestScoreByContact = new Float64Array(contacts.length).fill(Infinity);
        const bestZSpanByContact = new Float64Array(contacts.length).fill(Infinity);
        const bestAreaByContact = new Float64Array(contacts.length).fill(Infinity);
        const bboxMarginMm = CONTACT_ASSIGNMENT_MM + 0.5;

        for (let ri = 0; ri < withArea.length; ri++) {
            const island = withArea[ri];
            const cells = cellsById.get(island.id);
            if (!cells || cells.size === 0) continue;
            const fp = island.contactVoxels;
            if (!fp || fp.count === 0) continue;
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (let k = 0; k < fp.count; k++) {
                const vx = footprintX(fp, k);
                const vy = footprintY(fp, k);
                if (vx < minX) minX = vx;
                if (vx > maxX) maxX = vx;
                if (vy < minY) minY = vy;
                if (vy > maxY) maxY = vy;
            }
            const islandMaxZ = Number.isFinite(island.maxZ) ? (island.maxZ as number) : island.baseZ;
            const maxZ = Math.max(island.baseZ, island.maxZ ?? island.baseZ);
            const islandZSpan = Math.max(0, maxZ - island.baseZ);
            const islandArea = island.areaMm2 ?? Infinity;
            const candidateIsOverhang = island.source === 'overhang';
            const candidateIsTinyNonOverhang = !candidateIsOverhang && (island.areaMm2 ?? 0) <= 0.5;

            const bxMin = Math.floor((minX - bboxMarginMm) / TIP_HASH_CELL_MM);
            const bxMax = Math.floor((maxX + bboxMarginMm) / TIP_HASH_CELL_MM);
            const byMin = Math.floor((minY - bboxMarginMm) / TIP_HASH_CELL_MM);
            const byMax = Math.floor((maxY + bboxMarginMm) / TIP_HASH_CELL_MM);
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
                        const tiedPreferNarrow = Math.abs(score - bestScoreMm) <= 1e-4
                            && (
                                islandZSpan < bestZSpanByContact[ci] - 1e-3
                                || (
                                    Math.abs(islandZSpan - bestZSpanByContact[ci]) <= 1e-3
                                    && islandArea < bestAreaByContact[ci] - 1e-3
                                )
                            );
                        const wins = owner === null
                            || (candidateIsOverhang && ownerIsTinyNonOverhang && score <= bestScoreMm + 0.15)
                            || (!(ownerIsOverhang && candidateIsTinyNonOverhang && bestScoreMm <= score + 0.15)
                                && (score < bestScoreMm - 1e-4 || tiedPreferNarrow));
                        if (wins) {
                            bestScoreByContact[ci] = score;
                            bestZSpanByContact[ci] = islandZSpan;
                            bestAreaByContact[ci] = islandArea;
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
                (capacityById.get(owner.id) ?? 0) + capacityFor(contact.preset, areaPerSupportMm2, contact.shaftDiameterMm),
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
