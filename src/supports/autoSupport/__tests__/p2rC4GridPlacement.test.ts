import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { createDefaultAutoSupportSettings } from '../settings';
import {
    generateGridCandidates,
    sampleBoundary2D,
    steepFlatLowZSpacingMultiplierAt,
} from '../gridPlacement';

test('P2R-C4-1: sampleBoundary2D integrates per-subsegment ds/localSpacingAt, pins minZIdx, and scale-bounds macroHalfW', () => {
    // (a) Smooth tilted oval (36 vertices, no sharp corners) spanning z = 5..11 along X:
    //     Single closed chain must still place strictly more samples on the low-Z half than the high-Z half.
    const rx = 12;
    const ry = 8;
    const nVerts = 36;
    const ovalLoop: Array<[number, number, number]> = [];
    const zAtX = (x: number): number => 5.0 + ((x + rx) / (2 * rx)) * 6.0;
    for (let i = 0; i < nVerts; i++) {
        const theta = (2 * Math.PI * i) / nVerts;
        const x = rx * Math.cos(theta);
        const y = ry * Math.sin(theta);
        ovalLoop.push([x, y, zAtX(x)]);
    }

    const ovalSamples = sampleBoundary2D(
        [ovalLoop],
        2.6,
        (x) => ({ z: zAtX(x) }),
        { tiltEnabled: true },
    );
    assert.ok(ovalSamples && ovalSamples.length >= 12, 'oval loop sampled');

    // Lowest-Z vertex (-rx, 0, 5.0) must be pinned directly.
    assert.ok(
        ovalSamples.some((p) => Math.hypot(p.x - (-rx), p.y) < 1e-4 && Math.abs(p.z - 5.0) < 1e-4),
        'minZIdx vertex (-12, 0, 5.0) must be directly pinned on smooth tilted oval',
    );

    const lowHalfCount = ovalSamples.filter((p) => p.x < -1.0).length;
    const highHalfCount = ovalSamples.filter((p) => p.x > 1.0).length;
    assert.ok(
        lowHalfCount > highHalfCount,
        `per-subsegment Z-spacing integration must densify low-Z half (${lowHalfCount}) over high-Z half (${highHalfCount})`,
    );

    // (b) Teardrop loop with a sharp corner at the high-Z tip (+12, 0) and a smooth low-Z heel at (-12, 0):
    //     Even though hasPins === true from the high-Z corner, minZIdx (-12, 0, 5.0) must STILL be pinned!
    const teardropLoop: Array<[number, number, number]> = [];
    teardropLoop.push([rx, 0, zAtX(rx)]); // sharp high-Z corner
    for (let i = 1; i <= 17; i++) {
        const phi = (Math.PI * i) / 18; // upper arc from +rx to -rx
        const x = rx * Math.cos(phi);
        const y = ry * Math.sin(phi) * (1 - 0.35 * Math.max(0, Math.cos(phi)));
        teardropLoop.push([x, y, zAtX(x)]);
    }
    teardropLoop.push([-rx, 0, zAtX(-rx)]); // smooth low-Z heel apex (minZIdx)
    for (let i = 17; i >= 1; i--) {
        const phi = (Math.PI * i) / 18; // lower arc from -rx back to +rx
        const x = rx * Math.cos(phi);
        const y = -ry * Math.sin(phi) * (1 - 0.35 * Math.max(0, Math.cos(phi)));
        teardropLoop.push([x, y, zAtX(x)]);
    }

    const tearSamples = sampleBoundary2D(
        [teardropLoop],
        2.6,
        (x) => ({ z: zAtX(x) }),
        { tiltEnabled: true },
    );
    assert.ok(tearSamples && tearSamples.length >= 10, 'teardrop loop sampled');
    assert.ok(
        tearSamples.some((p) => Math.hypot(p.x - (-rx), p.y) < 1e-4),
        'minZIdx at smooth low-Z heel (-12, 0) must be pinned even when high-Z sharp corner is pinned',
    );
});

test('P2R-C4-2: emitSymmetricHeelFlanks emits symmetric flanks when actualLoopZSpan >= 0.45 and is a no-op when < 0.45', () => {
    // Asymmetric tilted heel loop: minZIdx at (0, 0, 5.0), left side shorter (7 mm), right side longer (15 mm).
    // Without symmetric heel flanks, chain subdivision places unequal first steps on left vs right of (0, 0).
    const heelLoop: Array<[number, number, number]> = [
        [0, 0, 5.0],
        [3.5, 1.8, 5.6],
        [7.0, 4.2, 6.4],
        [10.0, 8.0, 7.6],
        [6.0, 12.0, 8.6],
        [-3.0, 10.0, 8.2],
        [-6.0, 5.5, 6.8],
        [-3.5, 1.8, 5.6],
    ];
    const zTilted = (_x: number, y: number): number => 5.0 + 0.3 * y;

    const tiltedSamples = sampleBoundary2D(
        [heelLoop],
        2.4,
        (x, y) => ({ z: zTilted(x, y) }),
        { tiltEnabled: true },
    );
    assert.ok(tiltedSamples && tiltedSamples.length >= 6, 'tilted heel sampled');
    assert.ok(
        tiltedSamples.some((p) => Math.hypot(p.x, p.y) < 1e-4),
        'heel minZIdx (0, 0) pinned',
    );

    const leftNear = tiltedSamples
        .filter((p) => p.x < -0.5)
        .map((p) => Math.hypot(p.x, p.y))
        .sort((a, b) => a - b)[0];
    const rightNear = tiltedSamples
        .filter((p) => p.x > 0.5)
        .map((p) => Math.hypot(p.x, p.y))
        .sort((a, b) => a - b)[0];
    assert.ok(leftNear !== undefined && rightNear !== undefined, 'both left and right heel flanks emitted');
    assert.ok(
        Math.abs(leftNear - rightNear) <= 0.25,
        `heel flanks around minZIdx must be symmetric (left=${leftNear.toFixed(2)} mm, right=${rightNear.toFixed(2)} mm)`,
    );

    // Flat horizontal loop with actualLoopZSpan === 0 (< 0.45, matching E2-10 contract):
    // must NOT emit heel flank points near vertex 0.
    const flatSquare: Array<[number, number, number]> = [
        [-4, -4, 14],
        [4, -4, 14],
        [4, 4, 14],
        [-4, 4, 14],
    ];
    const flatSamples = sampleBoundary2D(
        [flatSquare],
        2.5,
        () => ({ z: 14.0 }),
        { tiltEnabled: true },
    );
    assert.ok(flatSamples && flatSamples.length > 0, 'flat square sampled');
    // For an 8 mm edge with spacing 2.5 mm, uniform subdivision gives 3 steps (2.67 mm apart) -> 12 total points.
    assert.equal(
        flatSamples.length,
        12,
        `flat loop (actualLoopZSpan === 0) must stay uniform with no extra heel flanks (got ${flatSamples.length})`,
    );
});

test('P2R-C4-3: Expansion 1B (lowZInteriorTiltActive) compacts interior spacing toward low-Z corner on ~10°/10° tilted planar overhang', () => {
    // 30 x 30 mm planar overhang tilted 10° in X and 10° in Y:
    // normal = normalize((-tan10, -tan10, -1)) -> cosTheta ≈ 0.970 >= 0.94, tiltSin ≈ 0.242 >= 0.087.
    const tan10 = Math.tan((10 * Math.PI) / 180);
    const nLen = Math.hypot(tan10, tan10, 1);
    const surfaceNormal = { x: -tan10 / nLen, y: -tan10 / nLen, z: -1 / nLen };
    const zPlane = (x: number, y: number): number => 5.0 + (x + 15) * tan10 + (y + 15) * tan10;

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -15; x <= 15 + 1e-9; x += 0.25) {
        for (let y = -15; y <= 15 + 1e-9; y += 0.25) {
            voxels.push({ x, y, z: zPlane(x, y) });
        }
    }
    const maxZ = zPlane(15, 15);
    const midZ = 0.5 * (5.0 + maxZ);

    const island: DetectedIsland = {
        id: 'tilted-cube-10-10',
        source: 'overhang',
        steepFlat: false,
        overhangAngleDeg: 14,
        surfaceNormal,
        contact: new THREE.Vector3(0, 0, midZ),
        baseZ: 5.0,
        maxZ,
        areaMm2: 900,
        contactVoxels: footprintFromPoints(voxels),
        perimeterLoops: [[
            [-15, -15, zPlane(-15, -15)],
            [15, -15, zPlane(15, -15)],
            [15, 15, zPlane(15, 15)],
            [-15, 15, zPlane(-15, 15)],
        ]],
    };

    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 12,
        gridAreaThresholdMm2: 4,
        suctionAreaExponent: 0,
    };

    const out = generateGridCandidates([island], settings, undefined, undefined, false, 0, 5.0, 3.0);
    const interior = out.filter((c) => c.id.startsWith('grid-'));
    assert.ok(interior.length >= 16, `expected >= 16 interior points (got ${interior.length})`);

    const lowHalf = interior.filter((c) => c.tipPos.z < midZ - 0.1).length;
    const highHalf = interior.filter((c) => c.tipPos.z > midZ + 0.1).length;
    assert.ok(
        lowHalf > highHalf,
        `Expansion 1B must compact interior spacing toward low-Z corner (lowHalf=${lowHalf} <= highHalf=${highHalf})`,
    );
});

test('P2R-C4-4: Expansion 1C (lowZSteepTaperActive) applies height-scaled clamp(0.22*regionZSpan,18,45) taper when poseOptions is provided and stays off when poseOptions is undefined', () => {
    // 220 mm tall, 60 mm wide 65° steep flat back: regionZSpan = 200 mm -> taperSpan = clamp(44, 18, 45) = 44 mm.
    // Anchor band top = 5 + 0.35 * 200 = 75 mm.
    const rad65 = (65 * Math.PI) / 180;
    const sin65 = Math.sin(rad65);
    const cos65 = Math.cos(rad65);
    const tan65 = Math.tan(rad65);
    const ySpan = 200 / tan65; // ~93.26 mm

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -18; x <= 18 + 1e-9; x += 0.25) {
        for (let y = 0; y <= ySpan + 1e-9; y += 0.25) {
            voxels.push({ x, y, z: 5.0 + y * tan65 });
        }
    }

    const tallBack: DetectedIsland = {
        id: 'tall-steep-back-220',
        source: 'overhang',
        steepFlat: true,
        overhangAngleDeg: 65,
        surfaceNormal: { x: 0, y: -sin65, z: -cos65 },
        contact: new THREE.Vector3(0, ySpan * 0.5, 105),
        baseZ: 5.0,
        maxZ: 205.0,
        areaMm2: 36 * ySpan,
        contactVoxels: footprintFromPoints(voxels),
    };

    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 10,
        gridAreaThresholdMm2: 4,
        suctionAreaExponent: 0,
    };
    const worldGrid = { enabled: true, spacingMm: 3.0 };

    // (a) Helper unit check: custom taperSpanMm = 44 mm tapers smoothly over [7, 51] mm.
    const midMult44 = steepFlatLowZSpacingMultiplierAt(29.0, 5.0, 2.5, 44.0);
    assert.ok(
        midMult44 > 1.8 && midMult44 < 2.2,
        `expected midpoint multiplier ~2.0 at z=29 with 44 mm taper span (got ${midMult44.toFixed(3)})`,
    );

    // (b) With poseOptions provided (even with non-zero bearing area on tall flat back):
    //     lowZSteepTaperActive activates and densifies the lower taper band (z <= 49) over upper anchor band (z > 49).
    const withPose = generateGridCandidates(
        [tallBack],
        settings,
        undefined,
        undefined,
        false,
        30,
        5.0,
        3.0,
        undefined,
        worldGrid,
        undefined,
        undefined,
        { toppleCoverageNeeded: false, bearingAreaMm2: 200 },
    );
    const gridWithPose = withPose.filter((c) => c.id.startsWith('grid-'));
    const lowerBandCount = gridWithPose.filter((c) => c.tipPos.z <= 40.0).length;
    const upperBandCount = gridWithPose.filter((c) => c.tipPos.z > 40.0 && c.tipPos.z <= 75.0).length;
    assert.ok(
        lowerBandCount > upperBandCount,
        `Expansion 1C with poseOptions must densify lower taper band (${lowerBandCount}) over upper anchor band (${upperBandCount})`,
    );

    // (c) P1-C5 contract: when poseOptions === undefined, lowZSteepTaperActive MUST stay OFF -> uniform world-lattice strides.
    const withoutPose = generateGridCandidates(
        [tallBack],
        settings,
        undefined,
        undefined,
        false,
        30,
        5.0,
        3.0,
        undefined,
        worldGrid,
    );
    const gridWithoutPose = withoutPose.filter((c) => c.id.startsWith('grid-'));
    const uniqueYs = [...new Set(gridWithoutPose.map((c) => Number(c.tipPos.y.toFixed(4))))].sort((a, b) => a - b);
    assert.ok(uniqueYs.length >= 3, `expected >= 3 rows without poseOptions (got ${uniqueYs.length})`);
    const firstDy = uniqueYs[1]! - uniqueYs[0]!;
    for (let i = 2; i < uniqueYs.length; i++) {
        const dy = uniqueYs[i]! - uniqueYs[i - 1]!;
        assert.ok(
            Math.abs(dy - firstDy) <= 1e-3,
            `P1-C5 contract: without poseOptions, Y stride must remain uniform (${dy} vs ${firstDy})`,
        );
    }
});
