import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { footprintFromPoints } from '../../volumeAnalysis/Islands/voxelFootprint';
import {
    FORCE_COVERING_DEFAULTS,
    forceDrivenContactCount,
    selectForceCoveragePoints,
} from '../autoSupport/tractionCovering';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

function slabIsland(sizeX = 10, sizeY = 10, z = 20): DetectedIsland {
    const voxels: Array<{ x: number; y: number; z?: number }> = [];
    for (let x = -sizeX / 2; x <= sizeX / 2 + 1e-9; x += 0.25) {
        for (let y = -sizeY / 2; y <= sizeY / 2 + 1e-9; y += 0.25) {
            voxels.push({ x, y, z });
        }
    }
    return {
        id: 'slab',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, z),
        baseZ: z,
        areaMm2: sizeX * sizeY,
        contactVoxels: footprintFromPoints(voxels),
    };
}

test('force deficit yields a capacity-based contact count', () => {
    assert.equal(forceDrivenContactCount(0, 10), 0);
    assert.equal(forceDrivenContactCount(1, 10), 1, 'any deficit needs at least one contact');
    assert.equal(forceDrivenContactCount(21, 10), 3, 'ceil(deficit / capacity)');
    assert.equal(forceDrivenContactCount(100, 0), 0, 'no capacity, no derivation');
});

test('new contacts spread over the traction field instead of stacking', () => {
    const island = slabIsland();
    const points = selectForceCoveragePoints(
        island,
        [{ x: 0, y: 0, demandN: 30, capacityN: 10 }],
        [{ x: -4.5, y: -4.5 }, { x: 4.5, y: 4.5 }],
        2,
        { minSpacingMm: FORCE_COVERING_DEFAULTS.minSpacingMm },
    );
    assert.equal(points.length, 2);
    for (const p of points) {
        assert.ok(Math.abs(p.x) <= 5.01 && Math.abs(p.y) <= 5.01, 'point stays on the footprint');
        assert.ok(Math.abs(p.z - 20) < 1e-6, 'footprint Z carried');
        for (const tip of [{ x: -4.5, y: -4.5 }, { x: 4.5, y: 4.5 }]) {
            assert.ok(Math.hypot(p.x - tip.x, p.y - tip.y) >= FORCE_COVERING_DEFAULTS.minSpacingMm - 1e-6,
                'new point keeps the spacing from existing tips');
        }
    }
    assert.ok(Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y)
        >= FORCE_COVERING_DEFAULTS.minSpacingMm - 1e-6,
    'the two new points keep the spacing from each other');
});

test('a point-only island falls back to its contact', () => {
    const island: DetectedIsland = {
        id: 'point', source: 'minima',
        contact: new THREE.Vector3(1, 2, 30), baseZ: 30, areaMm2: 0.01,
    };
    const points = selectForceCoveragePoints(
        island,
        [{ x: 1, y: 2, demandN: 5, capacityN: 2 }],
        [],
        1,
    );
    assert.equal(points.length, 1);
    assert.deepEqual({ x: points[0].x, y: points[0].y, z: points[0].z }, { x: 1, y: 2, z: 30 });
});

test('P1-C7: selectForceCoveragePoints respects maxZMm (steepFlatAnchorBandTop) and rejects bare voxels above ceiling', () => {
    const voxels: Array<{ x: number; y: number; z: number }> = [];
    // Tilted steepFlat face spanning Y in [0..25], Z in [10..60] (dz/dy = 2.0), X in [-5..5].
    for (let x = -5; x <= 5 + 1e-9; x += 0.5) {
        for (let y = 0; y <= 25 + 1e-9; y += 0.5) {
            voxels.push({ x, y, z: 10 + y * 2.0 });
        }
    }
    const steepFace: DetectedIsland = {
        id: 'steep-band',
        source: 'overhang',
        steepFlat: true,
        overhangAngleDeg: 63.4,
        contact: new THREE.Vector3(0, 12.5, 35),
        baseZ: 10,
        maxZ: 60,
        areaMm2: 10 * 25,
        contactVoxels: footprintFromPoints(voxels),
    };
    const anchorBandTop = 10 + 0.35 * (60 - 10); // 27.5 mm

    // Existing tips cluster near the bottom (Y=0..2, Z=10..14) while COP seed sits high at Y=22 (Z=54),
    // strongly pulling unconstrained greedy picks above anchorBandTop = 27.5 mm.
    const seeds = [{ x: 0, y: 22, demandN: 40, capacityN: 10 }];
    const existingTips = [{ x: -3, y: 1 }, { x: 3, y: 1 }];

    const clipped = selectForceCoveragePoints(
        steepFace,
        seeds,
        existingTips,
        3,
        { sigmaMm: 12, minSpacingMm: 1.6, maxZMm: anchorBandTop },
    );
    assert.equal(clipped.length, 3, 'selects eligible bare voxels inside the anchor band');
    for (const p of clipped) {
        assert.ok(
            p.z <= anchorBandTop + 1e-6,
            `selected voxel Z=${p.z.toFixed(2)} mm must not exceed maxZMm=${anchorBandTop.toFixed(2)} mm`,
        );
    }

    // Entire island above maxZMm -> 0 points emitted (both voxel and point-only fallback).
    const aboveAll = selectForceCoveragePoints(
        steepFace,
        seeds,
        existingTips,
        2,
        { sigmaMm: 12, maxZMm: 8.0 },
    );
    assert.equal(aboveAll.length, 0, 'returns 0 points when every footprint voxel is above maxZMm');

    const pointAbove: DetectedIsland = {
        id: 'pt-high',
        source: 'minima',
        contact: new THREE.Vector3(0, 0, 45),
        baseZ: 45,
        areaMm2: 0.05,
    };
    const pointClipped = selectForceCoveragePoints(
        pointAbove,
        [{ x: 0, y: 0, demandN: 5, capacityN: 2 }],
        [],
        1,
        { maxZMm: 27.5 },
    );
    assert.equal(pointClipped.length, 0, 'point-only fallback also respects maxZMm');
});
