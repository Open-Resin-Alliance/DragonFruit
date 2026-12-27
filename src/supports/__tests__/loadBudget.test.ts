/**
 * The load budget is report only, so its tests are about the numbers it prints:
 * what an island is responsible for, what its supports are credited with, and
 * which way the difference points.
 *
 * Units are mm² of unsupported surface on both sides, with a support credited the
 * area the run's own density knob assigns one of its band. A structure support at
 * `areaPerSupportMm2` 10 is therefore worth exactly 10, which is what makes these
 * assertions readable rather than arbitrary.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { maxCavityBridgeMm } from '../autoSupport/constants';

import { computeLoadBudget } from '../autoSupport/loadBudget';
import { SIZING_BANDS } from '../autoSupport/settings';
import { footprintFromPoints, type VoxelFootprint } from '../../volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

const AREA_PER_SUPPORT_MM2 = 10;

/** A square footprint centred on (x, y), sampled on the detector's 0.25 mm grid. */
function square(x: number, y: number, sizeMm: number, z: number): VoxelFootprint {
    const points: { x: number; y: number; z: number }[] = [];
    const half = sizeMm / 2;
    for (let dx = -half; dx <= half + 1e-9; dx += 0.25) {
        for (let dy = -half; dy <= half + 1e-9; dy += 0.25) points.push({ x: x + dx, y: y + dy, z });
    }
    return footprintFromPoints(points);
}

function island(overrides: Partial<DetectedIsland> & { id: string; baseZ: number }): DetectedIsland {
    return {
        source: 'overhang',
        class: 'voxelOnly',
        contact: new THREE.Vector3(0, 0, overrides.baseZ),
        ...overrides,
    } as DetectedIsland;
}

test('demand is an island own area plus what sits above it', () => {
    const lower = island({ id: 'lower', baseZ: 10, areaMm2: 100, contactVoxels: square(0, 0, 10, 10) });
    const upper = island({ id: 'upper', baseZ: 20, areaMm2: 16, contactVoxels: square(0, 0, 4, 20) });
    const budget = computeLoadBudget({
        islands: [lower, upper],
        contacts: [],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    const lowerRow = budget.rows.find((row) => row.islandId === 'lower')!;
    const upperRow = budget.rows.find((row) => row.islandId === 'upper')!;
    assert.equal(upperRow.demandMm2, 16, 'the upper island carries only itself');
    assert.equal(lowerRow.demandMm2, 116, 'the lower one also carries everything landing on it');
    assert.equal(budget.totalDemandMm2, 132);
    assert.equal(budget.totalCapacityMm2, 0, 'nothing placed yet, nothing credited');
});

test('a support is credited the area the density knob assigns its band', () => {
    const lower = island({ id: 'lower', baseZ: 10, areaMm2: 100, contactVoxels: square(0, 0, 10, 10) });
    const upper = island({ id: 'upper', baseZ: 20, areaMm2: 16, contactVoxels: square(0, 0, 4, 20) });
    const budget = computeLoadBudget({
        islands: [lower, upper],
        contacts: [
            { tip: { x: 0, y: 0, z: 10 }, preset: 'structure' },
            { tip: { x: 3, y: 3, z: 20 }, preset: 'anchor' },
        ],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    const baseline = SIZING_BANDS.structure.shaftDiameterMm;
    const anchor = (1.4 / baseline) ** 2 * AREA_PER_SUPPORT_MM2;
    assert.ok(Math.abs(budget.totalCapacityMm2 - (AREA_PER_SUPPORT_MM2 + anchor)) < 1e-9);

    // The structure support landed on the platform and the anchor on the patch
    // above it, so the rows read: 116 - 10 short, and 16 - 19.6 slack.
    const lowerRow = budget.rows.find((row) => row.islandId === 'lower')!;
    const upperRow = budget.rows.find((row) => row.islandId === 'upper')!;
    assert.equal(lowerRow.deficitMm2, 106);
    assert.equal(Math.round(upperRow.deficitMm2 * 10) / 10, -3.6);
    assert.equal(budget.islandsInDeficit, 1, 'the lower one is in deficit');
    assert.equal(budget.wouldAdd, 11, 'eleven supports at the structure band');
    assert.equal(
        budget.islandsInSurplus,
        0,
        '3.6mm² of slack is under half a support, so it is not called cullable',
    );
    assert.equal(budget.worst?.islandId, 'lower');
});

test('an island with no area of its own is never counted as surplus', () => {
    const minima = island({ id: 'minima', baseZ: 10, source: 'minima' });
    const patch = island({ id: 'patch', baseZ: 10, areaMm2: 4, contactVoxels: square(0, 0, 2, 10) });
    const budget = computeLoadBudget({
        islands: [minima, patch],
        contacts: [{ tip: { x: 0, y: 0, z: 10 }, preset: 'detail' }],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    assert.equal(budget.islandsWithoutArea, 1);
    assert.equal(budget.wouldCull, 0, 'a minima carries no area, so it cannot be redundant');
    assert.ok(!budget.rows.some((row) => row.islandId === 'minima'), 'and it gets no row');
});

test('the topple channel charges a patch by its drag share, and only when the verdict asks', () => {
    const patch = island({
        id: 'steep', baseZ: 10, areaMm2: 100, contactVoxels: square(0, 0, 10, 10),
        dragMomentMm3: 500, steepFlat: true,
    });
    const withoutVerdict = computeLoadBudget({
        islands: [patch],
        contacts: [],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        poseDragMomentMm3: 1000,
        toppleCoverageNeeded: false,
    });
    const withVerdict = computeLoadBudget({
        islands: [patch],
        contacts: [],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        poseDragMomentMm3: 1000,
        toppleCoverageNeeded: true,
    });

    assert.equal(withoutVerdict.rows[0].demandMm2, 100, 'a stable pose charges nothing extra');
    assert.equal(withVerdict.rows[0].demandMm2, 150, 'half the pose drag is charged half the forest demand');
});

test('a contact that lands on no footprint is credited to nothing', () => {
    const patch = island({ id: 'patch', baseZ: 10, areaMm2: 4, contactVoxels: square(0, 0, 2, 10) });
    const budget = computeLoadBudget({
        islands: [patch],
        contacts: [
            { tip: { x: 0, y: 0, z: 10 }, preset: 'structure' },
            { tip: { x: 500, y: 500, z: 10 }, preset: 'structure' },
        ],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    assert.equal(budget.totalCapacityMm2, AREA_PER_SUPPORT_MM2, 'only the contact on the patch counts');
});

test('BUG-LB-01: 4 vertically stacked shelves cascade linearly without 2^(K-1) blowup', () => {
    const s10 = island({ id: 'z10', baseZ: 10, areaMm2: 16, contactVoxels: square(0, 0, 4, 10) });
    const s20 = island({ id: 'z20', baseZ: 20, areaMm2: 16, contactVoxels: square(0, 0, 4, 20) });
    const s30 = island({ id: 'z30', baseZ: 30, areaMm2: 16, contactVoxels: square(0, 0, 4, 30) });
    const s40 = island({ id: 'z40', baseZ: 40, areaMm2: 16, contactVoxels: square(0, 0, 4, 40) });

    const budget = computeLoadBudget({
        islands: [s10, s20, s30, s40],
        contacts: [],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    const demandOf = (id: string) => budget.rows.find((r) => r.islandId === id)!.demandMm2;
    assert.equal(demandOf('z40'), 16);
    assert.equal(demandOf('z30'), 32);
    assert.equal(demandOf('z20'), 48);
    assert.equal(demandOf('z10'), 64, 'bottom shelf carries K * A = 64, not 2^(K-1) * A = 128');
    assert.equal(budget.totalDemandMm2, 160);
});

test('BUG-LB-01: partial shelf occlusion conserves upper load across split lower shelves', () => {
    const gridRect = (colStart: number, colEnd: number, z: number): VoxelFootprint => {
        const pts: { x: number; y: number; z: number }[] = [];
        for (let c = colStart; c < colEnd; c++) {
            for (let r = 0; r < 16; r++) {
                pts.push({ x: c * 0.25, y: r * 0.25, z });
            }
        }
        return footprintFromPoints(pts);
    };

    // z=30 (16 cols, 16 mm²) overhangs half onto z=20 (left 8 cols, 8 mm²) and half directly onto z=10 (all 16 cols, 16 mm²).
    const s30 = island({ id: 'z30', baseZ: 30, areaMm2: 16, contactVoxels: gridRect(0, 16, 30) });
    const s20 = island({ id: 'z20', baseZ: 20, areaMm2: 8, contactVoxels: gridRect(0, 8, 20) });
    const s10 = island({ id: 'z10', baseZ: 10, areaMm2: 16, contactVoxels: gridRect(0, 16, 10) });

    const budget = computeLoadBudget({
        islands: [s10, s20, s30],
        contacts: [],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    const demandOf = (id: string) => budget.rows.find((r) => r.islandId === id)!.demandMm2;
    assert.equal(demandOf('z30'), 16);
    assert.equal(demandOf('z20'), 16, 'z=20 intercepts half of z=30 (8 + 8 = 16)');
    assert.equal(demandOf('z10'), 40, 'z=10 receives unoccluded half of z=30 (8) plus z=20 total (16) plus own (16) = 40');
});

test('BUG-LB-01: PlacedContact honours actual shaftDiameterMm and poseTotalDragMomentMm3 overrides projected denominator', () => {
    const patch = island({
        id: 'patch',
        baseZ: 10,
        areaMm2: 100,
        contactVoxels: square(0, 0, 10, 10),
        dragMomentMm3: 500,
    });

    const budget = computeLoadBudget({
        islands: [patch],
        contacts: [
            // Anchor tier preset (1.4 mm -> 19.6 mm²), but actual placed shaft is detail-sized (0.8 mm -> 6.4 mm²).
            { tip: { x: 0, y: 0, z: 10 }, preset: 'anchor', shaftDiameterMm: 0.8 },
            // Contact 0.75 mm outside the [-5, 5] footprint boundary tests the Chebyshev ring probe.
            { tip: { x: 5.75, y: 0, z: 10 }, preset: 'structure', shaftDiameterMm: 1.0 },
        ],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        poseDragMomentMm3: 500,
        poseTotalDragMomentMm3: 2000,
        toppleCoverageNeeded: true,
    });

    const baseline = SIZING_BANDS.structure.shaftDiameterMm;
    const expectedCapacity = AREA_PER_SUPPORT_MM2 * ((0.8 / baseline) ** 2 + (1.0 / baseline) ** 2);
    assert.ok(
        Math.abs(budget.totalCapacityMm2 - expectedCapacity) < 1e-9,
        `expected ${expectedCapacity.toFixed(4)} mm² capacity, got ${budget.totalCapacityMm2}`,
    );
    assert.equal(
        budget.rows[0].demandMm2,
        125,
        'unprojected poseTotalDragMomentMm3 (500 / 2000 = 0.25) overrides projected poseDragMomentMm3',
    );
});

test('sloped overhang credits contacts across [baseZ, maxZ] over co-located micro voxel starts', () => {
    const overhang = island({
        id: 'sloped-ov',
        source: 'overhang',
        baseZ: 35.0,
        maxZ: 37.5,
        areaMm2: 10,
        contactVoxels: square(0, 0, 4, 35.0),
    });
    const voxelStart = island({
        id: 'v-start',
        source: 'voxel',
        baseZ: 36.0,
        areaMm2: 0.03,
        contactVoxels: square(0, 0, 0.25, 36.0),
    });

    const budget = computeLoadBudget({
        islands: [voxelStart, overhang],
        contacts: [{ tip: { x: 0, y: 0, z: 36.0 }, preset: 'structure' }],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    const ovRow = budget.rows.find((r) => r.islandId === 'sloped-ov')!;
    assert.equal(ovRow.capacityMm2, AREA_PER_SUPPORT_MM2);
    assert.ok(ovRow.deficitMm2 <= 0.05, `expected near-zero deficit, got ${ovRow.deficitMm2}`);
    assert.equal(budget.islandsInDeficit, 0);
});

test('stacked upper shelf wins exact loadBudget tie over tall lower face', () => {
    const lowerTallFace = island({
        id: 'lower-tall',
        source: 'overhang',
        baseZ: 5.0,
        maxZ: 85.0,
        areaMm2: 1000,
        contactVoxels: square(0, 0, 10, 5.0),
    });
    const upperShelf = island({
        id: 'upper-shelf',
        source: 'overhang',
        baseZ: 30.0,
        maxZ: 31.0,
        areaMm2: 25,
        contactVoxels: square(0, 0, 4, 30.0),
    });

    const budget = computeLoadBudget({
        islands: [lowerTallFace, upperShelf],
        contacts: [{ tip: { x: 0, y: 0, z: 30.5 }, preset: 'structure' }],
        areaPerSupportMm2: AREA_PER_SUPPORT_MM2,
        toppleCoverageNeeded: false,
    });

    const upperRow = budget.rows.find((r) => r.islandId === 'upper-shelf')!;
    const lowerRow = budget.rows.find((r) => r.islandId === 'lower-tall')!;
    assert.equal(upperRow.capacityMm2, AREA_PER_SUPPORT_MM2);
    assert.equal(lowerRow.capacityMm2, 0);
});

test('maxCavityBridgeMm scales from 12 mm baseline to 35 mm cap on tall models', () => {
    assert.equal(maxCavityBridgeMm(0), 12);
    assert.equal(maxCavityBridgeMm(20), 12);
    assert.equal(maxCavityBridgeMm(100), 35);
    assert.equal(maxCavityBridgeMm(200), 35);
});
