import type * as THREE from 'three';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import { footprintBounds, footprintX, footprintY } from '../../volumeAnalysis/Islands/voxelFootprint';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { CONTACT_WIDTH_PROBE_MM } from './constants';
import { localFreeWidthMm } from './contactTipCap';
import { computeRegionCoverage } from './coverage';

/**
 * First-cross-section ("island start") support recipe.
 *
 * Why this exists. Placement is overhang/area-driven: a candidate must clear
 * the perimeter/infill area floors or the 1.5 mm² gap-cluster floor, and the
 * generic dedupe drops anything within 3 mm in 3D of an existing contact. A
 * start is the opposite shape: it is the first cross-section of a detached
 * island, it has nothing below it, and its peel-initiation patch is often a
 * sub-5% corner that the overhang coverage target (95%) is designed to leave
 * alone. A start with too few contacts prints as a pancake: the first layers
 * peel off the plate before the island's own cross-section can carry anything.
 *
 * The recipe is deliberately separate from the overhang constants: one start
 * contact may be enough for a 0.3 mm² speck, but a 20 mm² flat start needs a
 * three-point base, and its coverage must be effectively complete, not 95%.
 */
export const START_SUPPORT_CONSTANTS = {
    /** A footprint at or below this is a speck: one contact carries it. */
    tinyMaxAreaMm2: 0.5,
    /** A footprint at or below this is small: two contacts form a base. */
    smallMaxAreaMm2: 3,
    tinyMinContacts: 1,
    smallMinContacts: 2,
    /** Anything larger needs a three-point base; a single trunk is a pancake. */
    largeMinContacts: 3,
    /** Starts are peel-initiation surfaces; the overhang 95% target is not enough. */
    coverageTarget: 0.99,
    /**
     * Contacts on the same cross-section only. 0.75 mm covers one layer plus
     * the surface-snap error seen on real LYS/refined meshes: the scan contact
     * sits at the voxel birth layer, the support cone lands on the rendered
     * face ~0.4 mm above it. 0.25 rejected that valid contact, so the closure
     * added it again every pass and never counted it.
     */
    sameLayerBandMm: 0.75,
    /** Coverage discs: small footprint, dense patch; large footprint, wider base. */
    tinyRadiusMm: 1.2,
    smallRadiusMm: 1.8,
    largeRadiusMm: 2.5,
    /** Passes the start filler may run before it gives up. */
    maxPasses: 3,
} as const;

export interface StartRecipe {
    minContacts: number;
    coverageRadiusMm: number;
    coverageTarget: number;
}

/** The typed "this is an island start" marker decision. */
export function isStartIsland(island: DetectedIsland): boolean {
    if (island.startIsland !== undefined) return island.startIsland;
    // `isDetached` is the voxel scan's own "0-bridge to layer L-1 or L=0"
    // answer, and `contactVoxels`/`contact` are the BIRTH footprint, so the
    // detached island is the lowest connected cross-section by construction.
    return island.source === 'voxel' && island.isDetached === true;
}

/** Stamp every island so placement, reporting and tests share one definition. */
export function markStartIslands(islands: DetectedIsland[]): DetectedIsland[] {
    return islands.map((island) =>
        island.startIsland === undefined
            ? { ...island, startIsland: isStartIsland(island) }
            : island);
}

export function startRecipeForArea(areaMm2: number): StartRecipe {
    const c = START_SUPPORT_CONSTANTS;
    if (areaMm2 <= c.tinyMaxAreaMm2) {
        return { minContacts: c.tinyMinContacts, coverageRadiusMm: c.tinyRadiusMm, coverageTarget: c.coverageTarget };
    }
    if (areaMm2 <= c.smallMaxAreaMm2) {
        return { minContacts: c.smallMinContacts, coverageRadiusMm: c.smallRadiusMm, coverageTarget: c.coverageTarget };
    }
    return { minContacts: c.largeMinContacts, coverageRadiusMm: c.largeRadiusMm, coverageTarget: c.coverageTarget };
}

/** Tips that belong to the same cross-section as the start (same Z band). */
export function sameLayerStartTips<T extends { x: number; y: number; z: number }>(
    tips: readonly T[],
    baseZ: number,
    bandMm: number = START_SUPPORT_CONSTANTS.sameLayerBandMm,
): T[] {
    return tips.filter((tip) => Math.abs(tip.z - baseZ) <= bandMm);
}

/** Footprint area of a start, with a sensible fallback for point-only islands. */
export function startFootprintAreaMm2(island: DetectedIsland): number {
    if (island.areaMm2 && island.areaMm2 > 0) return island.areaMm2;
    const voxels = island.contactVoxels;
    if (voxels && voxels.count > 0) return voxels.count * 0.25 * 0.25;
    return 0.01;
}



/** Contacts that can actually touch this footprint (bbox padded by the disc). */
export function countIslandContacts(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
): number {
    const bounds = island.contactVoxels ? footprintBounds(island.contactVoxels) : null;
    let contacts = 0;
    for (const tip of tips) {
        if (bounds) {
            if (tip.x >= bounds.minX - radiusMm && tip.x <= bounds.maxX + radiusMm
                && tip.y >= bounds.minY - radiusMm && tip.y <= bounds.maxY + radiusMm) {
                contacts += 1;
            }
        } else if (Math.hypot(tip.x - island.contact.x, tip.y - island.contact.y) <= radiusMm * 1.5) {
            contacts += 1;
        }
    }
    return contacts;
}

export interface StartContactWidthPolicy {
    minContacts: number;
    spreadOffsetMm: number;
    majorAxis: { x: number; y: number } | null;
}

/** Principal XY axis of a start footprint via 2D covariance, normalized with deterministic sign. */
export function computeFootprintMajorAxis(island: DetectedIsland): { x: number; y: number } {
    const voxels = island.contactVoxels;
    if (!voxels || voxels.count < 2) return { x: 1, y: 0 };

    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < voxels.count; i++) {
        sumX += footprintX(voxels, i);
        sumY += footprintY(voxels, i);
    }
    const cx = sumX / voxels.count;
    const cy = sumY / voxels.count;

    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let i = 0; i < voxels.count; i++) {
        const dx = footprintX(voxels, i) - cx;
        const dy = footprintY(voxels, i) - cy;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
    }
    if (sxx + syy < 1e-12) return { x: 1, y: 0 };

    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ax = Math.cos(theta);
    let ay = Math.sin(theta);
    if (Math.abs(ax) < 1e-12) ax = 0;
    if (Math.abs(ay) < 1e-12) ay = 0;
    if (ax < 0 || (ax === 0 && ay < 0)) {
        ax = -ax;
        ay = -ay;
    }
    return { x: ax, y: ay };
}

/**
 * Width-aware contact policy for small starts (`minContacts === 2`).
 * Ribs narrower than `2.4 * tipDiameterMm` cannot host two distinct tips without
 * overlapping, so they fall back to one centered tip; wider small starts spread
 * two tips along their PCA major axis at `±0.65 * tipDiameterMm`.
 */
export function resolveStartContactWidthPolicy(
    island: DetectedIsland,
    tipDiameterMm: number,
    mesh?: THREE.Mesh,
): StartContactWidthPolicy {
    const areaMm2 = startFootprintAreaMm2(island);
    const recipe = startRecipeForArea(areaMm2);
    if (recipe.minContacts !== 2) {
        return { minContacts: recipe.minContacts, spreadOffsetMm: 0, majorAxis: null };
    }

    const geometry = mesh?.geometry as (THREE.BufferGeometry & { boundsTree?: unknown }) | undefined;
    const bounds = island.contactVoxels ? footprintBounds(island.contactVoxels) : null;
    const minorSpanMm = bounds
        ? Math.min(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY)
        : 0;

    let freeWidthMm = 0;
    if (mesh && geometry?.boundsTree) {
        const sdf = getOrCreateSDFCache(mesh);
        sdf.refreshMatrix();
        freeWidthMm = localFreeWidthMm(
            sdf,
            island.contact.x,
            island.contact.y,
            island.baseZ,
            island.surfaceNormal ?? { x: 0, y: 0, z: -1 },
        );
        // `localFreeWidthMm` caps at `2 * CONTACT_WIDTH_PROBE_MM`; when saturated on
        // a wide feature, let a larger voxel minor span confirm full width.
        if (freeWidthMm >= 2 * CONTACT_WIDTH_PROBE_MM - 1e-4 && minorSpanMm > freeWidthMm) {
            freeWidthMm = minorSpanMm;
        }
    } else {
        freeWidthMm = minorSpanMm;
    }

    if (freeWidthMm > 0 && freeWidthMm < 2.4 * tipDiameterMm) {
        return { minContacts: 1, spreadOffsetMm: 0, majorAxis: null };
    }
    return {
        minContacts: 2,
        spreadOffsetMm: 0.65 * tipDiameterMm,
        majorAxis: computeFootprintMajorAxis(island),
    };
}

export interface StartSupportStatus {
    areaMm2: number;
    contacts: number;
    coverage: number;
    uncoveredAreaMm2: number;
    minContacts: number;
    pancakeRisk: boolean;
}

/** Recipe compliance for one start at the current draft. */
export function assessStartSupport(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    mesh?: unknown,
    options?: { tipDiameterMm?: number },
): StartSupportStatus {
    const areaMm2 = startFootprintAreaMm2(island);
    const recipe = startRecipeForArea(areaMm2);
    const minContacts = options?.tipDiameterMm !== undefined
        ? resolveStartContactWidthPolicy(island, options.tipDiameterMm, mesh as THREE.Mesh | undefined).minContacts
        : recipe.minContacts;
    const sameLayer = sameLayerStartTips(tips, island.baseZ);
    const contacts = countIslandContacts(island, sameLayer, recipe.coverageRadiusMm);
    const voxels = island.contactVoxels;
    const coverage = voxels && voxels.count > 0
        ? computeRegionCoverage(island, sameLayer, recipe.coverageRadiusMm, mesh as never)
        : contacts > 0 ? 1 : 0;
    return {
        areaMm2,
        contacts,
        coverage,
        uncoveredAreaMm2: areaMm2 * Math.max(0, 1 - coverage),
        minContacts,
        pancakeRisk: contacts < minContacts || coverage < recipe.coverageTarget,
    };
}
