import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
initializeBVH();
import {
    buildGapFillCandidates,
    collectCoverageAndUncoveredCells,
    computeRegionCoverage,
    findUncoveredClusters,
    hasSolidSurfaceBridge,
} from '../autoSupport/coverage';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { HoldingTipIndex, MAX_FREE_SPAN_MM } from '../autoSupport/supportSpan';
import type { Vec3 } from '../types';

function makeBoxMesh(
    sx: number,
    sy: number,
    sz: number,
    cx = 0,
    cy = 0,
    cz = 0,
): THREE.Mesh {
    const geom = new THREE.BoxGeometry(sx, sy, sz);
    geom.translate(cx, cy, cz);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeSplitSlabMesh(): THREE.Mesh {
    // Two disjoint horizontal plates at z in [10, 12] separated by a 2mm air gap along X:
    // Left slab: x in [-15, -1], Right slab: x in [1, 15], y in [-15, 15].
    const left = new THREE.BoxGeometry(14, 30, 2);
    left.translate(-8, 0, 11);
    const right = new THREE.BoxGeometry(14, 30, 2);
    right.translate(8, 0, 11);
    const merged = mergeGeometries([left, right], false);
    assert.ok(merged, 'mergeGeometries should succeed');
    accelerateGeometry(merged);
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function rectRegion(
    id: string,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    z: number = 10,
): DetectedIsland {
    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = minX; x <= maxX; x += 0.25) {
        for (let y = minY; y <= maxY; y += 0.25) {
            contactVoxels.push({ x, y, z });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, z),
        baseZ: z,
        areaMm2: (maxX - minX) * (maxY - minY),
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(contactVoxels),
    };
}

function bruteForceNearestBelow(
    tips: readonly Vec3[],
    x: number,
    y: number,
    zMm: number,
    mesh?: THREE.Mesh,
): number {
    let best = MAX_FREE_SPAN_MM * MAX_FREE_SPAN_MM;
    for (const tip of tips) {
        if (tip.z > zMm + 0.5) continue;
        const dx = x - tip.x;
        const dy = y - tip.y;
        const d2 = dx * dx + dy * dy;
        if (d2 >= best) continue;
        if (mesh && (d2 > 0.35 * 0.35 || Math.abs(zMm - tip.z) > 0.25)) {
            if (!hasSolidSurfaceBridge(mesh, { x, y, z: zMm }, tip)) continue;
        }
        best = d2;
    }
    return Math.min(MAX_FREE_SPAN_MM, Math.sqrt(best));
}

// ---------------------------------------------------------------------------
// L2.1: HoldingTipIndex nearest-first sorting & 2.5mm ring parity
// ---------------------------------------------------------------------------

test('L2: HoldingTipIndex matches brute-force bit-for-bit and fires 1 bridge check on nearest clear neighbor', () => {
    // Solid 30x30x2 slab with underside at z = 10.
    const solidMesh = makeBoxMesh(30, 30, 2, 0, 0, 11);

    // Insert tips in descending distance order (9.0 mm down to 0.8 mm) so an
    // unsorted insertion-order scan would check every progressively closer tip.
    const tips: Vec3[] = [
        { x: 9.0, y: 0.0, z: 10 },
        { x: 0.0, y: 7.5, z: 10 },
        { x: -6.2, y: 1.0, z: 10 },
        { x: 4.5, y: -2.0, z: 10 },
        { x: -3.1, y: 0.5, z: 10 },
        { x: 1.9, y: 0.0, z: 10 },
        { x: 0.0, y: 0.8, z: 10 },
    ];

    const expected = bruteForceNearestBelow(tips, 0, 0, 10, solidMesh);
    assert.equal(expected, 0.8);

    const bvh = (solidMesh.geometry as THREE.BufferGeometry & { boundsTree?: { closestPointToPoint: (...a: unknown[]) => unknown } }).boundsTree!;
    const origCp = bvh.closestPointToPoint.bind(bvh);
    let cpCalls = 0;
    bvh.closestPointToPoint = ((...args: unknown[]) => {
        cpCalls++;
        return origCp(...args);
    }) as typeof bvh.closestPointToPoint;

    try {
        const index = new HoldingTipIndex(tips);
        const actual = index.nearestBelow(0, 0, 10, solidMesh);
        assert.equal(actual, expected);
        // For L = 0.8 mm, K = max(3, ceil(0.8 / 0.28) - 1) = 3 samples -> 3 closestPointToPoint calls for 1 bridge check.
        // An unsorted scan of 9.0 -> 7.5 -> 6.2 -> 4.5 -> 3.1 -> 1.9 -> 0.8 would fire 50+ calls.
        assert.equal(cpCalls, 3, `expected exactly 1 bridge check (3 BVH probes), got ${cpCalls}`);
    } finally {
        bvh.closestPointToPoint = origCp;
    }

    // Split slab: nearest tip across the air gap (-1.5, 0) is rejected, second nearest (2.4, 0) on same slab wins.
    const splitMesh = makeSplitSlabMesh();
    const splitTips: Vec3[] = [
        { x: -2.0, y: 0, z: 10 }, // across gap from x=+1.5 (dist 3.5)
        { x: 8.5, y: 0, z: 10 },  // same slab (dist 7.0)
        { x: 4.0, y: 0, z: 10 },  // same slab (dist 2.5)
        { x: -1.5, y: 0, z: 10 }, // across gap (dist 3.0)
        { x: 1.6, y: 0, z: 11.2 }, // above zMm + 0.5 -> excluded by Z
    ];
    const splitIndex = new HoldingTipIndex(splitTips);
    for (const qx of [1.5, 2.0, 5.0, -2.0, -6.0]) {
        const ref = bruteForceNearestBelow(splitTips, qx, 0, 10, splitMesh);
        const got = splitIndex.nearestBelow(qx, 0, 10, splitMesh);
        assert.equal(got, ref, `parity mismatch at qx=${qx}`);
    }
});

// ---------------------------------------------------------------------------
// L2.2: hasSolidSurfaceBridge transform cache & tight orthogonal invScaleBound
// ---------------------------------------------------------------------------

test('L2: hasSolidSurfaceBridge uses tight orthogonal invScaleBound, handles shear, and invalidates on matrixWorld mutation', () => {
    // 1. Rigid transform: verify tight invScaleBound (<= 1.01, not sqrt(3) = 1.732).
    const rigidMesh = makeBoxMesh(20, 20, 2, 0, 0, 1);
    rigidMesh.position.set(5, -3, 10);
    rigidMesh.rotation.set(0, 0, Math.PI / 6);
    rigidMesh.updateMatrixWorld(true);

    const rigidBvh = (rigidMesh.geometry as THREE.BufferGeometry & {
        boundsTree?: {
            closestPointToPoint: (p: THREE.Vector3, t: unknown, min?: number, max?: number) => unknown;
        };
    }).boundsTree!;
    const origRigidCp = rigidBvh.closestPointToPoint.bind(rigidBvh);
    const seenMaxThresholds: number[] = [];
    rigidBvh.closestPointToPoint = ((p: THREE.Vector3, t: unknown, min?: number, max?: number) => {
        if (typeof max === 'number') seenMaxThresholds.push(max);
        return origRigidCp(p, t, min, max);
    }) as typeof rigidBvh.closestPointToPoint;

    try {
        // Two points on the underside of the rigid box (world z = 10).
        const a = { x: 5, y: -3, z: 10 };
        const b = { x: 7, y: -3, z: 10 };
        assert.equal(hasSolidSurfaceBridge(rigidMesh, a, b), true);
        assert.ok(seenMaxThresholds.length > 0);
        // For L = 2.0, sagCap = min(0.42, 4/22.4) = 0.17857, max tauSag at t=0.5 is 0.035 + 0.17857 = 0.21357.
        // With tight orthogonal invScaleBound = 1.0, maxThreshold <= 0.215.
        // With Frobenius sqrt(3) = 1.732, maxThreshold would be ~0.370.
        const maxSeen = Math.max(...seenMaxThresholds);
        assert.ok(
            maxSeen <= 0.22,
            `expected tight orthogonal invScaleBound (maxThreshold <= 0.22), got ${maxSeen.toFixed(4)}`,
        );
    } finally {
        rigidBvh.closestPointToPoint = origRigidCp;
    }

    // 2. Uniform scale (2x): underside of box z in [0, 2] scaled 2x -> z in [0, 4], local center (0,0,1) -> world (0,0,2).
    const uniformMesh = makeBoxMesh(10, 10, 2, 0, 0, 1);
    uniformMesh.scale.set(2, 2, 2);
    uniformMesh.updateMatrixWorld(true);
    assert.equal(hasSolidSurfaceBridge(uniformMesh, { x: -4, y: 0, z: 0 }, { x: 4, y: 0, z: 0 }), true);
    assert.equal(hasSolidSurfaceBridge(uniformMesh, { x: -4, y: 0, z: 10 }, { x: 4, y: 0, z: 10 }), false);

    // 3. Non-uniform scale + rotation: T * R * S (rows of invMat orthogonal).
    const nonUniformMesh = makeBoxMesh(10, 10, 2, 0, 0, 1);
    nonUniformMesh.scale.set(2, 0.5, 1.5);
    nonUniformMesh.rotation.set(0, 0, Math.PI / 4);
    nonUniformMesh.position.set(1, 2, 5);
    nonUniformMesh.updateMatrixWorld(true);
    assert.equal(hasSolidSurfaceBridge(nonUniformMesh, { x: 1, y: 2, z: 5 }, { x: 3, y: 4, z: 5 }), true);
    assert.equal(hasSolidSurfaceBridge(nonUniformMesh, { x: 1, y: 2, z: 15 }, { x: 3, y: 4, z: 15 }), false);

    // 4. Sheared transform (Frobenius fallback): shear X by +0.5*Z.
    const shearMesh = makeBoxMesh(20, 20, 2, 0, 0, 1);
    shearMesh.matrixAutoUpdate = false;
    shearMesh.matrixWorld.set(
        1, 0, 0.5, 0,
        0, 1, 0, 0,
        0, 0, 1, 10,
        0, 0, 0, 1,
    );
    assert.equal(hasSolidSurfaceBridge(shearMesh, { x: -2, y: 0, z: 10 }, { x: 2, y: 0, z: 10 }), true);
    assert.equal(hasSolidSurfaceBridge(shearMesh, { x: -2, y: 0, z: 20 }, { x: 2, y: 0, z: 20 }), false);

    // 5. Cache invalidation on matrixWorld mutation.
    const mutMesh = makeBoxMesh(20, 20, 2, 0, 0, 1);
    mutMesh.position.set(0, 0, 10);
    mutMesh.updateMatrixWorld(true);
    assert.equal(hasSolidSurfaceBridge(mutMesh, { x: -2, y: 0, z: 10 }, { x: 2, y: 0, z: 10 }), true);

    // Move mesh away in Z -> same world chord is now in air.
    mutMesh.position.set(0, 0, 30);
    mutMesh.updateMatrixWorld(true);
    assert.equal(hasSolidSurfaceBridge(mutMesh, { x: -2, y: 0, z: 10 }, { x: 2, y: 0, z: 10 }), false);

    // Move mesh back -> solid bridge restored.
    mutMesh.position.set(0, 0, 10);
    mutMesh.updateMatrixWorld(true);
    assert.equal(hasSolidSurfaceBridge(mutMesh, { x: -2, y: 0, z: 10 }, { x: 2, y: 0, z: 10 }), true);
});

// ---------------------------------------------------------------------------
// L2.3: Single-pass collectCoverageAndUncoveredCells parity & 1-pass check
// ---------------------------------------------------------------------------

test('L2: collectCoverageAndUncoveredCells matches computeRegionCoverage + findUncoveredClusters bit-for-bit in 1 pass', () => {
    const mesh = makeBoxMesh(24, 24, 2, 0, 0, 11);
    const region = rectRegion('o-cov', -8, 8, -4, 4, 10);
    const tips = [
        { x: -6, y: 0, z: 10 },
        { x: 6, y: 0, z: 10 },
    ];
    const radius = 2.5;

    const refCov = computeRegionCoverage(region, tips, radius, mesh);
    const refClusters = findUncoveredClusters(region, tips, radius, 1.5, true, 0.05, mesh);

    const combined = collectCoverageAndUncoveredCells(region, tips, radius, mesh);
    assert.equal(combined.coverage, refCov);
    assert.equal(
        combined.uncoveredCells.length,
        Math.round((1 - refCov) * region.contactVoxels!.count),
    );

    // Verify buildGapFillCandidates runs voxel coverage ONCE instead of twice by
    // counting BVH closestPointToPoint calls on the mesh during buildGapFillCandidates
    // (with coverageTarget = 0.99 and minClusterMm2 = 1.5, no perimeter loops).
    const bvh = (mesh.geometry as THREE.BufferGeometry & { boundsTree?: { closestPointToPoint: (...a: unknown[]) => unknown } }).boundsTree!;
    const origCp = bvh.closestPointToPoint.bind(bvh);

    let singlePassProbes = 0;
    let twoPassProbes = 0;
    let fusedProbes = 0;
    let fused: ReturnType<typeof collectCoverageAndUncoveredCells>;
    try {
        bvh.closestPointToPoint = ((...args: unknown[]) => {
            singlePassProbes++;
            return origCp(...args);
        }) as typeof bvh.closestPointToPoint;
        computeRegionCoverage(region, tips, radius, mesh);

        bvh.closestPointToPoint = ((...args: unknown[]) => {
            twoPassProbes++;
            return origCp(...args);
        }) as typeof bvh.closestPointToPoint;
        computeRegionCoverage(region, tips, radius, mesh);
        findUncoveredClusters(region, tips, radius, 1.5, true, 0.05, mesh);

        bvh.closestPointToPoint = ((...args: unknown[]) => {
            fusedProbes++;
            return origCp(...args);
        }) as typeof bvh.closestPointToPoint;
        fused = collectCoverageAndUncoveredCells(region, tips, radius, mesh);
    } finally {
        bvh.closestPointToPoint = origCp;
    }

    const gapCandidates = buildGapFillCandidates(
        [region],
        createDefaultAutoSupportSettings(),
        tips,
        0.05,
        mesh,
        { radiusMm: radius, coverageTarget: 0.99, minClusterMm2: 1.5 },
    );

    assert.ok(singlePassProbes > 0, 'expected BVH bridge probes during coverage');
    assert.equal(twoPassProbes, singlePassProbes * 2, 'separate calls should run visitVoxelCoverage twice');
    assert.equal(fusedProbes, singlePassProbes, 'fused collectCoverageAndUncoveredCells must run visitVoxelCoverage once');
    assert.equal(fused.coverage, refCov);

    const gapOnly = gapCandidates.filter((c) => c.id.startsWith('gap-'));
    assert.equal(gapOnly.length, refClusters.length);
    for (let i = 0; i < refClusters.length; i++) {
        assert.equal(gapOnly[i].tipPos.x, refClusters[i].x);
        assert.equal(gapOnly[i].tipPos.y, refClusters[i].y);
        assert.equal(gapOnly[i].tipPos.z, refClusters[i].z);
    }
});
