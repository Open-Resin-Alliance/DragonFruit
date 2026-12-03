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
import {
    findOverhangBackingPoint,
    generateCandidates,
    isLowZNoiseMicroTextureIsland,
    OverhangBackingIndex,
} from '../autoSupport/candidateGeneration';
import {
    classifyAndRouteSpikeTwig,
    measureHorizontalCrossSectionAtZ,
} from '../autoSupport/spikeTwigRouter';
import { resolveNativeSubVolumeBranches } from '@/volumeAnalysis/Islands/useIslands';
import {
    bridgeOpenChainsSpatial,
    computeMicroRasterGrid,
    MAX_MICRO_GRID_DIM,
    microRasterizeGroup,
} from '../autoSupport/slenderSubVolume';
import { extractMeshContourSlices } from '../autoSupport/tractionOptimization';
import {
    getTaperPathIndexBuildCount,
    leafConeCrossesSupports,
    rehostLongLeavesToCloserHosts,
} from '../autoSupport/leafConsolidation';
import { findOffsetSilhouetteRoute } from '../autoSupport/treeSynthesis';
import { linePassesMeshClearance } from '../autoBracing/meshClearance';
import {
    getMeshEntryForAutoBrace,
    registerMeshForAutoBrace,
    unregisterMeshForAutoBrace,
} from '../autoBracing/meshGeometryStore';
import { createOwnedDraft, draftAddEntity, draftAddPrimitive } from '../autoSupport/supportDraft';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import type { CandidatePoint } from '../autoSupport/types';
import type { SupportState, Vec3 } from '../types';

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

// ---------------------------------------------------------------------------
// L3.1: candidateGeneration OverhangBackingIndex parity & micro-island dedup
// ---------------------------------------------------------------------------

test('L3: OverhangBackingIndex matches linear findOverhangBackingPoint bit-for-bit including tie-breaking', () => {
    // Region A: voxels across multiple 2.0 mm grid cells with deliberate distance ties
    // across cell boundaries (x = 1.75 in cell 0 vs x = 2.25 in cell 1 around query x = 2.0).
    const regionA: DetectedIsland = {
        id: 'oh-a',
        source: 'overhang',
        contact: new THREE.Vector3(2.0, 0.25, 10.0), // exact tie at d = 0.25 with voxel (2.0, -0.25)
        baseZ: 10.0,
        areaMm2: 12,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([
            { x: 2.25, y: 0.0, z: 10.0 },  // index 0, cell (1, 0), dist 0.25 from (2.0, 0.0)
            { x: 1.75, y: 0.0, z: 10.0 },  // index 1, cell (0, 0), dist 0.25 from (2.0, 0.0) -> index 0 MUST win!
            { x: 2.0, y: -0.25, z: 10.0 }, // index 2, tie with contact (2.0, 0.25) from (2.0, 0.0) -> contact MUST win!
            { x: 0.25, y: 0.25, z: 10.05 },
            { x: 4.5, y: 3.75, z: 10.1 },
            { x: -1.75, y: -2.25, z: 9.95 },
        ]),
    };
    const regionB = rectRegion('oh-b', 5, 9, -2, 2, 12.0);
    const overhangs = [regionA, regionB];
    const index = new OverhangBackingIndex(overhangs);

    const queries: Vec3[] = [
        { x: 2.0, y: 0.0, z: 10.0 },    // contact tie + cross-cell voxel tie
        { x: 2.0, y: -0.01, z: 10.0 },  // cross-cell tie between index 0 (2.25,0) and index 1 (1.75,0)
        { x: 0.3, y: 0.2, z: 10.0 },
        { x: 4.4, y: 3.7, z: 10.0 },
        { x: 7.0, y: 0.0, z: 12.0 },
        { x: 20.0, y: 20.0, z: 10.0 },  // outside AABB
        { x: 7.0, y: 0.0, z: 10.0 },    // outside Z AABB for regionB
    ];

    for (const oh of overhangs) {
        assert.equal(index.getById(oh.id), oh);
        for (const q of queries) {
            for (const maxXy of [0.35, 0.50, 2.5]) {
                const expected = findOverhangBackingPoint(q, oh, maxXy, 0.25);
                const actual = index.findBackingPoint(q, oh.id, maxXy, 0.25);
                assert.deepEqual(
                    actual,
                    expected,
                    `backing mismatch for ${oh.id} at (${q.x},${q.y},${q.z}) maxXy=${maxXy}`,
                );
            }
        }
    }
});

test('L3: generateCandidates evaluates isLowZNoiseMicroTextureIsland once when microAttractors absent and 0 times when provided', () => {
    const slabMesh = makeBoxMesh(20, 20, 2, 0, 0, 11);
    const overhang = rectRegion('oh-main', -6, 6, -6, 6, 10.0);

    // Non-micro minima island (prominence < 0.16, backed by overhang, but fails/passes mesh check)
    // and a second minima island with prominence < 0.16 so isLowZNoiseMicroTextureIsland actually
    // reaches the BVH probe on each call.
    const minimaA: DetectedIsland = {
        id: 'min-a',
        source: 'minima',
        contact: new THREE.Vector3(0, 0, 10.0),
        baseZ: 10.0,
        areaMm2: 0.04,
        prominenceMm: 0.08,
        coveredByOverhangId: 'oh-main',
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const minimaB: DetectedIsland = {
        id: 'min-b',
        source: 'minima',
        contact: new THREE.Vector3(2.0, 0, 10.0),
        baseZ: 10.0,
        areaMm2: 0.04,
        prominenceMm: 0.10,
        coveredByOverhangId: 'oh-main',
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    const settings = createDefaultAutoSupportSettings();
    const bvh = (slabMesh.geometry as THREE.BufferGeometry & {
        boundsTree?: { raycastFirst: (...a: unknown[]) => unknown };
    }).boundsTree!;
    const origRaycast = bvh.raycastFirst.bind(bvh);

    // 1. Measure baseline 1x raycast count for classifying the two minima islands.
    let singlePassRays = 0;
    bvh.raycastFirst = ((...args: unknown[]) => {
        singlePassRays++;
        return origRaycast(...args);
    }) as typeof bvh.raycastFirst;
    try {
        isLowZNoiseMicroTextureIsland(minimaA, [overhang], slabMesh);
        isLowZNoiseMicroTextureIsland(minimaB, [overhang], slabMesh);
    } finally {
        bvh.raycastFirst = origRaycast;
    }
    assert.ok(singlePassRays > 0, 'expected BVH raycasts during micro-texture check');

    // 2. When prune.microAttractors is PROVIDED, generateCandidates must run 0 micro-texture checks.
    // Note: generateCandidates may still call raycasts for other things only if needed; here we pass
    // a clean overhang + minimaA/minimaB with microAttractors=[minimaA, minimaB].
    let providedRays = 0;
    bvh.raycastFirst = ((...args: unknown[]) => {
        providedRays++;
        return origRaycast(...args);
    }) as typeof bvh.raycastFirst;
    try {
        generateCandidates([overhang, minimaA, minimaB], settings, {
            mesh: slabMesh,
            microAttractors: [minimaA, minimaB],
        });
    } finally {
        bvh.raycastFirst = origRaycast;
    }
    assert.equal(providedRays, 0, `expected 0 micro-texture BVH raycasts when microAttractors provided, got ${providedRays}`);

    // 3. When prune.microAttractors is ABSENT, use an island that returns FALSE from
    // isLowZNoiseMicroTextureIsland (after hitting BVH) so a 2x double-check would double raycasts!
    // Place minimaC at z = 11.95 (only 0.05 mm thick above -> fails hasSolidThicknessAbove(0.20) after raycastFirst!).
    const thinOh = rectRegion('oh-thin', -4, 4, -4, 4, 11.95);
    const minimaFalse: DetectedIsland = {
        id: 'min-false',
        source: 'minima',
        contact: new THREE.Vector3(0, 0, 11.95),
        baseZ: 11.95,
        areaMm2: 0.04,
        prominenceMm: 0.08,
        coveredByOverhangId: 'oh-thin',
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    let onceFalseRays = 0;
    bvh.raycastFirst = ((...args: unknown[]) => {
        onceFalseRays++;
        return origRaycast(...args);
    }) as typeof bvh.raycastFirst;
    try {
        const res = isLowZNoiseMicroTextureIsland(minimaFalse, [thinOh], slabMesh);
        assert.equal(res, false);
    } finally {
        bvh.raycastFirst = origRaycast;
    }
    assert.ok(onceFalseRays > 0, 'expected raycast on minimaFalse');

    let absentRays = 0;
    bvh.raycastFirst = ((...args: unknown[]) => {
        absentRays++;
        return origRaycast(...args);
    }) as typeof bvh.raycastFirst;
    try {
        generateCandidates([thinOh, minimaFalse], settings, { mesh: slabMesh });
    } finally {
        bvh.raycastFirst = origRaycast;
    }
    assert.equal(
        absentRays,
        onceFalseRays,
        `expected 1x micro-texture evaluation (${onceFalseRays} rays, not 2x=${onceFalseRays * 2}), got ${absentRays}`,
    );
});

// ---------------------------------------------------------------------------
// L3.2: spikeTwigRouter G3 hoist & 1-Lipschitz measureHorizontalCrossSectionAtZ
// ---------------------------------------------------------------------------

function makeDownwardConeGeometry(
    cx: number,
    cy: number,
    zBottom: number,
    zTop: number,
    rBottom: number,
    rTop: number,
    segments = 12,
): THREE.BufferGeometry {
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const topRing: Array<[number, number, number]> = [];
    const botRing: Array<[number, number, number]> = [];
    for (let i = 0; i < segments; i++) {
        const ang = (i / segments) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        topRing.push([cx + c * rTop, cy + s * rTop, zTop]);
        botRing.push([cx + c * rBottom, cy + s * rBottom, zBottom]);
    }
    const topCenter: [number, number, number] = [cx, cy, zTop];
    const botCenter: [number, number, number] = [cx, cy, zBottom];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        pushTri(topCenter, topRing[i], topRing[next]);
        if (rBottom > 1e-6) {
            pushTri(botCenter, botRing[next], botRing[i]);
            pushTri(botRing[i], botRing[next], topRing[next]);
            pushTri(botRing[i], topRing[next], topRing[i]);
        } else {
            pushTri(botCenter, topRing[next], topRing[i]);
        }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return geom;
}

function emptyDraft(): SupportState {
    return {
        roots: {},
        knots: {},
        trunks: {},
        branches: {},
        leaves: {},
        twigs: {},
        sticks: {},
        braces: {},
        anchors: {},
        kickstands: {},
        selectedId: null,
        selectedCategory: null,
        hoveredId: null,
        hoveredCategory: 'none',
        interactionWarning: null,
    } as unknown as SupportState;
}

test('L3: spikeTwigRouter hoists G3 ahead of G2/G2b SDF probes and preserves valid twig routing', () => {
    // 1. Flat box bottom fails G3 -> must fire 0 SDF probes!
    const boxMesh = makeBoxMesh(4, 4, 4, 0, 0, 14.0); // bottom at z = 12.0
    const boxSdf = getOrCreateSDFCache(boxMesh);
    boxSdf.refreshMatrix();

    const origBoxSdf = boxSdf.exactSignedDistanceAt.bind(boxSdf);
    let boxSdfCalls = 0;
    boxSdf.exactSignedDistanceAt = (x, y, z) => {
        boxSdfCalls++;
        return origBoxSdf(x, y, z);
    };

    const flatCandidate: CandidatePoint = {
        id: 'flat-1',
        tipPos: { x: 0, y: 0, z: 12.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'minima',
        islandAreaMm2: 0.05,
        zHeight: 12.0,
        priority: 0.5,
    };

    let flatRes: ReturnType<typeof classifyAndRouteSpikeTwig>;
    try {
        flatRes = classifyAndRouteSpikeTwig(flatCandidate, {
            mesh: boxMesh,
            sdf: boxSdf,
            draft: emptyDraft(),
            defaultTipDiameterMm: 0.28,
            stickVsTwigCutoffMm: 5.0,
        });
    } finally {
        boxSdf.exactSignedDistanceAt = origBoxSdf;
    }

    assert.equal(flatRes.kind, 'reject');
    assert.equal(flatRes.failedGate, 'G3');
    assert.equal(boxSdfCalls, 0, `expected 0 SDF probes on G3-rejected cap, got ${boxSdfCalls}`);

    // 2. Valid acute cone over lower body still routes to 'twig' identically.
    const bodyGeom = new THREE.BoxGeometry(6, 6, 3).translate(2.0, 0, 7.5);
    const coneGeom = makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.91, 12);
    const normalized = [coneGeom, bodyGeom].map((g) => {
        const nonIdx = g.index ? g.toNonIndexed() : g;
        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', nonIdx.getAttribute('position'));
        return posOnly;
    });
    const merged = mergeGeometries(normalized, false)!;
    merged.computeVertexNormals();
    accelerateGeometry(merged);
    const acuteMesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    acuteMesh.updateMatrixWorld(true);
    const acuteSdf = getOrCreateSDFCache(acuteMesh);
    acuteSdf.refreshMatrix();

    const validRes = classifyAndRouteSpikeTwig(flatCandidate, {
        mesh: acuteMesh,
        sdf: acuteSdf,
        draft: emptyDraft(),
        defaultTipDiameterMm: 0.28,
        stickVsTwigCutoffMm: 5.0,
    });
    assert.equal(validRes.kind, 'twig');
    assert.ok(validRes.bridge.spanMm >= 0.8 && validRes.bridge.spanMm <= 5.0);
});

test('L3: measureHorizontalCrossSectionAtZ 1-Lipschitz stepping matches reference radius while cutting SDF queries', () => {
    // 1. Wide solid block (10x10x10 centered at (0,0,10)): radius >> 1.8 mm -> saturated in 1 SDF query (vs 144).
    const wideMesh = makeBoxMesh(10, 10, 10, 0, 0, 10);
    const wideSdf = getOrCreateSDFCache(wideMesh);
    wideSdf.refreshMatrix();

    const origWide = wideSdf.exactSignedDistanceAt.bind(wideSdf);
    let wideCalls = 0;
    wideSdf.exactSignedDistanceAt = (x, y, z) => {
        wideCalls++;
        return origWide(x, y, z);
    };
    let wideCross: ReturnType<typeof measureHorizontalCrossSectionAtZ>;
    try {
        wideCross = measureHorizontalCrossSectionAtZ(wideSdf, 0, 0, 10, 1.8);
    } finally {
        wideSdf.exactSignedDistanceAt = origWide;
    }
    assert.equal(wideCross.saturatedHalfAxes, 16);
    assert.ok(Math.abs(wideCross.minSpanMm - 3.6) < 1e-6);
    assert.ok(Math.abs(wideCross.maxSpanMm - 3.6) < 1e-6);
    assert.ok(wideCalls <= 20, `expected 1-Lipschitz early saturation (<= 20 calls, vs 144), got ${wideCalls}`);

    // 2. Cylinder of radius 1.1 mm (diameter 2.2 mm): matches reference diameter within 0.05 mm with far fewer queries.
    const cylGeom = new THREE.CylinderGeometry(1.1, 1.1, 6, 32);
    cylGeom.rotateX(Math.PI / 2); // align cylinder axis with Z
    cylGeom.translate(0, 0, 10);
    accelerateGeometry(cylGeom);
    const cylMesh = new THREE.Mesh(cylGeom, new THREE.MeshBasicMaterial());
    cylMesh.updateMatrixWorld(true);
    const cylSdf = getOrCreateSDFCache(cylMesh);
    cylSdf.refreshMatrix();

    const origCyl = cylSdf.exactSignedDistanceAt.bind(cylSdf);
    let cylCalls = 0;
    cylSdf.exactSignedDistanceAt = (x, y, z) => {
        cylCalls++;
        return origCyl(x, y, z);
    };
    let cylCross: ReturnType<typeof measureHorizontalCrossSectionAtZ>;
    try {
        cylCross = measureHorizontalCrossSectionAtZ(cylSdf, 0, 0, 10, 1.8);
    } finally {
        cylSdf.exactSignedDistanceAt = origCyl;
    }
    assert.equal(cylCross.saturatedHalfAxes, 0);
    assert.ok(Math.abs(cylCross.minSpanMm - 2.2) <= 0.06, `expected minSpanMm ≈ 2.2, got ${cylCross.minSpanMm}`);
    assert.ok(Math.abs(cylCross.maxSpanMm - 2.2) <= 0.06, `expected maxSpanMm ≈ 2.2, got ${cylCross.maxSpanMm}`);
    // Fixed 0.20mm stepping took 6 steps * 16 half-axes = 96 queries; 1-Lipschitz should take <= 45.
    assert.ok(cylCalls <= 45, `expected 1-Lipschitz stepping <= 45 SDF calls (vs 96), got ${cylCalls}`);
});

// ---------------------------------------------------------------------------
// L4: useIslands K6 undefined preservation + slenderSubVolume optimizations
// ---------------------------------------------------------------------------

test('L4: resolveNativeSubVolumeBranches preserves undefined (K6) and marks explicit [] as subVolumeScanned=true', () => {
    // 1. Native scan omits Rust branch tracker -> preserve undefined, subVolumeScanned: false.
    const omitted = resolveNativeSubVolumeBranches({ subVolumeBranches: undefined });
    assert.equal(omitted.subVolumeBranches, undefined);
    assert.equal(omitted.subVolumeScanned, false);

    // 2. Explicit empty Rust result [] -> preserve [], subVolumeScanned: true (0 ms TS re-scan).
    const emptyRes = resolveNativeSubVolumeBranches({ subVolumeBranches: [] });
    assert.deepEqual(emptyRes.subVolumeBranches, []);
    assert.equal(emptyRes.subVolumeScanned, true);

    // 3. Explicit non-empty Rust result -> preserve array ref, subVolumeScanned: true.
    const dummyBranch = { id: 'b1' } as unknown as import('@/volumeAnalysis/Islands/types').SubVolumeBranch;
    const populated = resolveNativeSubVolumeBranches({ subVolumeBranches: [dummyBranch] });
    assert.equal(populated.subVolumeBranches?.length, 1);
    assert.equal(populated.subVolumeBranches?.[0].id, 'b1');
    assert.equal(populated.subVolumeScanned, true);
});

function legacyBridgeOpenChains(
    openChains: Array<{ coords: number[]; alive: boolean }>,
    closedRings: number[][],
    maxGapMm: number,
): void {
    const maxGapSq = maxGapMm * maxGapMm;
    while (true) {
        let bestI = -1;
        let bestJ = -1;
        let bestD2 = maxGapSq;
        for (let i = 0; i < openChains.length; i++) {
            const ci = openChains[i];
            if (!ci.alive) continue;
            const im = ci.coords.length;
            const ex = ci.coords[im - 2];
            const ey = ci.coords[im - 1];
            for (let j = 0; j < openChains.length; j++) {
                const cj = openChains[j];
                if (!cj.alive) continue;
                if (i === j && ci.coords.length < 6) continue;
                const dx = cj.coords[0] - ex;
                const dy = cj.coords[1] - ey;
                const d2 = dx * dx + dy * dy;
                if (d2 <= bestD2) {
                    bestD2 = d2;
                    bestI = i;
                    bestJ = j;
                }
            }
        }
        if (bestI < 0) break;
        if (bestI === bestJ) {
            openChains[bestI].alive = false;
            closedRings.push(openChains[bestI].coords);
        } else {
            const dst = openChains[bestI].coords;
            const src = openChains[bestJ].coords;
            for (let k = 0; k < src.length; k++) dst.push(src[k]);
            openChains[bestJ].alive = false;
        }
    }
}

function polygonArea2D(coords: number[]): number {
    const n = coords.length >>> 1;
    let s = 0;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        s += coords[i * 2] * coords[j * 2 + 1] - coords[j * 2] * coords[i * 2 + 1];
    }
    return 0.5 * s;
}

test('L4: bridgeOpenChainsSpatial matches legacy while(true) closure on multi-chain open contours', () => {
    // Two disjoint squares broken into 4 and 3 open chains with <= 0.05 mm gaps,
    // plus one stray open segment > 0.5 mm away.
    const makeChains = () => [
        // Square A (0..10, 0..10) split into 4 chains (scrambled order)
        { coords: [10, 0.02, 10, 10], alive: true },
        { coords: [0, 0, 9.97, 0], alive: true },
        { coords: [0.02, 9.98, 0, 0.03], alive: true },
        { coords: [9.98, 10.02, 0.04, 10], alive: true },
        // Square B (20..26, 0..6) split into 3 chains
        { coords: [26, 0.01, 26, 6, 20.02, 6], alive: true },
        { coords: [20, 0, 25.97, 0], alive: true },
        { coords: [20, 5.97, 20, 0.02], alive: true },
        // Stray unclosed chain
        { coords: [50, 50, 52, 50], alive: true },
    ];

    const refChains = makeChains();
    const refRings: number[][] = [];
    legacyBridgeOpenChains(refChains, refRings, 0.08);

    const optChains = makeChains();
    const optRings: number[][] = [];
    bridgeOpenChainsSpatial(optChains, optRings, 0.08);

    assert.equal(optRings.length, refRings.length);
    assert.equal(optRings.length, 2);

    const refAreas = refRings.map(polygonArea2D).sort((a, b) => a - b);
    const optAreas = optRings.map(polygonArea2D).sort((a, b) => a - b);
    for (let i = 0; i < refAreas.length; i++) {
        assert.ok(Math.abs(optAreas[i] - refAreas[i]) < 1e-6, `ring ${i} area mismatch: ${optAreas[i]} vs ${refAreas[i]}`);
    }
    const refAlive = refChains.filter((c) => c.alive).length;
    const optAlive = optChains.filter((c) => c.alive).length;
    assert.equal(optAlive, refAlive);
});

test('L4: microRasterizeGroup caps grid at MAX_MICRO_GRID_DIM=256 and extractMeshContourSlices supports uniformSchedule in O(T)', () => {
    assert.equal(MAX_MICRO_GRID_DIM, 256);
    const grid = computeMicroRasterGrid(0, 100, 0, 100);
    assert.ok(grid.w <= 256 && grid.h <= 256, `expected <=256x256, got ${grid.w}x${grid.h}`);
    assert.ok(grid.px >= 100 / 256 - 1e-9);

    // Two overlapping 60x60 rectangles spanning 100mm wide: [0,60]x[0,60] U [40,100]x[0,60] = [0,100]x[0,60] (area = 6000 mm^2).
    const makeRectLoop = (x0: number, y0: number, x1: number, y1: number) => ({
        pts: new Float64Array([x0, y0, x1, y0, x1, y1, x0, y1]),
        signedArea: (x1 - x0) * (y1 - y0),
        minX: x0,
        maxX: x1,
        minY: y0,
        maxY: y1,
        interiorPt: [(x0 + x1) * 0.5, (y0 + y1) * 0.5] as [number, number],
    });
    const r1 = makeRectLoop(0, 0, 60, 60);
    const r2 = makeRectLoop(40, 0, 100, 60);
    const comp = microRasterizeGroup([r1, r2], r1, []);
    assert.ok(Math.abs(comp.areaMm2 - 6000) / 6000 < 0.02, `expected union area ~6000, got ${comp.areaMm2}`);
    assert.ok(Math.abs(comp.cXy[0] - 50) < 0.5, `expected cx ~50, got ${comp.cXy[0]}`);
    assert.ok(Math.abs(comp.cXy[1] - 30) < 0.5, `expected cy ~30, got ${comp.cXy[1]}`);

    // Uniform schedule parity with binary search in extractMeshContourSlices (including non-uniform clamped top plane).
    const boxMesh = makeBoxMesh(10, 10, 12, 0, 0, 6); // z in [0, 12]
    const baseZMm = 0.05 + 1e-6;
    const stepMm = 0.25;
    const planes: number[] = [];
    for (let k = 0; k < 48; k++) {
        planes.push(baseZMm + k * stepMm);
    }
    // Add clamped top plane (non-uniform last step, matching slenderSubVolume).
    planes.push(12 - 1e-6);

    const refSliced = extractMeshContourSlices(boxMesh, planes);
    const optSliced = extractMeshContourSlices(boxMesh, () => ({
        planes,
        uniformSchedule: { baseZMm, stepMm },
    }));

    assert.equal(optSliced.slices.length, refSliced.slices.length);
    for (let k = 0; k < refSliced.slices.length; k++) {
        assert.equal(optSliced.slices[k].zMm, refSliced.slices[k].zMm);
        assert.deepEqual(optSliced.slices[k].segments, refSliced.slices[k].segments, `slice ${k} mismatch`);
    }
});

// ---------------------------------------------------------------------------
// L5: leafConsolidation parent TaperPathIndex reuse, columnBlocked riser, firstHitOnly
// ---------------------------------------------------------------------------

test('L5: rehostLongLeavesToCloserHosts reuses parent TaperPathIndex with 0 rebuilds on rejected candidates and 0 OwnedDraft aliasing', () => {
    const modelId = 'model-l5';
    const base = createOwnedDraft(emptyDraft());
    // Add one trunk host
    const trunk = {
        id: 'trunk-1',
        modelId,
        rootId: 'root-1',
        segments: [{ id: 'seg-1', start: { x: 0, y: 0, z: 0.8 }, end: { x: 0, y: 0, z: 12 }, diameter: 1.0 }],
        contactCone: { pos: { x: 0, y: 0, z: 12 }, normal: { x: 0, y: 0, z: -1 } },
    };
    draftAddEntity(base, 'trunk', trunk as unknown as SupportState['trunks'][string]);

    // Add 3 long leaves (> 3.2 mm span): leaf-1 and leaf-2 will be rejected, leaf-3 will commit.
    const makeLongLeaf = (id: string, knotId: string, tipX: number, tipZ: number) => {
        draftAddPrimitive(base, 'knots', {
            id: knotId,
            parentShaftId: 'seg-1',
            t: 0.5,
            pos: { x: 0, y: 0, z: tipZ - 4.0 },
            diameter: 1.0,
        } as unknown as SupportState['knots'][string]);
        draftAddEntity(base, 'leaf', {
            id,
            modelId,
            parentKnotId: knotId,
            contactCone: {
                pos: { x: tipX, y: 0, z: tipZ },
                normal: { x: 0, y: 0, z: -1 },
                profile: { bodyDiameterMm: 0.8, contactDiameterMm: 0.3 },
            },
        } as unknown as SupportState['leaves'][string]);
    };
    makeLongLeaf('leaf-1', 'k-1', 2.0, 10.0);
    makeLongLeaf('leaf-2', 'k-2', 2.2, 11.0);
    makeLongLeaf('leaf-3', 'k-3', 2.5, 12.0);

    // Pre-warm TaperPathIndex on parent OwnedDraft.
    leafConeCrossesSupports(
        { x: 0, y: 0, z: 6 },
        { x: 2, y: 0, z: 10 },
        0.4,
        0.15,
        base,
        'trunk-1',
        { excludeMemberId: 'leaf-1' },
    );
    const buildsBefore = getTaperPathIndexBuildCount();

    let buildsAfterRejected = -1;
    let rejectedCount = 0;

    const result = rehostLongLeavesToCloserHosts(base, modelId, {
        rehostRadiusMm: 8,
        collectShaftPoints: () => [{
            hostTypeId: 'trunk' as const,
            hostId: 'trunk-1',
            segmentId: 'seg-1',
            t: 0.8,
            pos: { x: 0, y: 0, z: 10 },
            diameter: 1.0,
        }],
        tryAttachCloserLeaf: ({ draftWithoutOld, tipPos, oldLeafId }) => {
            // Exercise TaperPathIndex crossing query with excludeMemberId: oldLeafId.
            leafConeCrossesSupports(
                { x: 0, y: 0, z: tipPos.z - 2.0 },
                tipPos,
                0.4,
                0.15,
                draftWithoutOld,
                'trunk-1',
                { excludeMemberId: oldLeafId },
            );

            if (oldLeafId === 'leaf-1' || oldLeafId === 'leaf-2') {
                // Attempt speculative mutation onto draftWithoutOld then reject — must NEVER alias `base`!
                draftAddEntity(draftWithoutOld, 'leaf', {
                    id: `speculative-${oldLeafId}`,
                    modelId,
                    parentKnotId: 'k-1',
                    contactCone: { pos: tipPos, normal: { x: 0, y: 0, z: -1 } },
                } as unknown as SupportState['leaves'][string]);
                rejectedCount++;
                buildsAfterRejected = getTaperPathIndexBuildCount();
                return { ok: false as const };
            }

            // Commit winning rehost for leaf-3 onto a new knot k-new-3.
            let committed = draftAddPrimitive(draftWithoutOld, 'knots', {
                id: 'k-new-3',
                parentShaftId: 'seg-1',
                t: 0.85,
                pos: { x: 0, y: 0, z: 10.5 },
                diameter: 1.0,
            } as unknown as SupportState['knots'][string]);
            committed = draftAddEntity(committed, 'leaf', {
                id: 'leaf-3-rehosted',
                modelId,
                parentKnotId: 'k-new-3',
                contactCone: {
                    pos: tipPos,
                    normal: { x: 0, y: 0, z: -1 },
                    profile: { bodyDiameterMm: 0.8, contactDiameterMm: 0.3 },
                },
            } as unknown as SupportState['leaves'][string]);
            return {
                ok: true as const,
                kind: 'leaf' as const,
                draft: committed,
                entityId: 'leaf-3-rehosted',
                distMm: 2.0,
            };
        },
    });

    assert.equal(rejectedCount, 2);
    assert.equal(
        buildsAfterRejected - buildsBefore,
        0,
        `expected 0 TaperPathIndex rebuilds on rejected candidates, got ${buildsAfterRejected - buildsBefore}`,
    );
    // Zero OwnedDraft aliasing: speculative leaves must NOT exist on `base` or `result.draft`.
    assert.equal(base.leaves['speculative-leaf-1'], undefined, 'speculative mutation aliased parent OwnedDraft');
    assert.equal(base.leaves['speculative-leaf-2'], undefined, 'speculative mutation aliased parent OwnedDraft');
    assert.equal(result.rehostedCount, 1);
    assert.ok(result.draft.leaves['leaf-1'], 'rejected leaf-1 must remain');
    assert.ok(result.draft.leaves['leaf-2'], 'rejected leaf-2 must remain');
    assert.equal(result.draft.leaves['leaf-3'], undefined, 'old rehosted leaf-3 must be removed');
    assert.equal(result.draft.knots['k-3'], undefined, 'unreferenced old knot k-3 must be removed');
    assert.ok(result.draft.leaves['leaf-3-rehosted'], 'new rehosted leaf must exist');
    assert.ok(result.draft.knots['k-new-3'], 'new knot must exist');
});

test('L5: findOffsetSilhouetteRoute uses sdf.columnBlocked and sdf.segmentBlocked instead of dense exactSignedDistanceAt', () => {
    // Blocking pillar centered at (0, 0, 5) of 3x3x8 (z in [1, 9]) underneath socket at (0, 0, 12).
    const mesh = makeBoxMesh(3, 3, 8, 0, 0, 5);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();

    const origExact = sdf.exactSignedDistanceAt.bind(sdf);
    const origCol = sdf.columnBlocked.bind(sdf);
    const origSeg = sdf.segmentBlocked.bind(sdf);
    let exactCalls = 0;
    let colCalls = 0;
    let segCalls = 0;

    sdf.exactSignedDistanceAt = (x, y, z) => {
        exactCalls++;
        return origExact(x, y, z);
    };
    sdf.columnBlocked = (x, y, zTop, zBot, c) => {
        colCalls++;
        return origCol(x, y, zTop, zBot, c);
    };
    sdf.segmentBlocked = (ax, ay, az, bx, by, bz, c) => {
        segCalls++;
        return origSeg(ax, ay, az, bx, by, bz, c);
    };

    let route: ReturnType<typeof findOffsetSilhouetteRoute>;
    try {
        route = findOffsetSilhouetteRoute(
            { x: 0, y: 0, z: 12 },
            mesh,
            0.4,
            65,
            [],
        );
    } finally {
        sdf.exactSignedDistanceAt = origExact;
        sdf.columnBlocked = origCol;
        sdf.segmentBlocked = origSeg;
    }

    assert.ok(route !== null, 'expected a valid offset silhouette route around blocking pillar');
    assert.ok(colCalls > 0, `expected sdf.columnBlocked calls > 0, got ${colCalls}`);
    assert.ok(segCalls > 0, `expected sdf.segmentBlocked calls > 0, got ${segCalls}`);
    assert.equal(exactCalls, 0, `expected 0 direct exactSignedDistanceAt calls, got ${exactCalls}`);
    // Verify route base clears the 3x3 pillar (half-width 1.5 + clearance 0.55 = 2.05 mm).
    assert.ok(Math.hypot(route.basePos.x, route.basePos.y) >= 2.0);
});

test('L5: meshClearance sets scratchRaycaster.firstHitOnly = true on brace whisker rays', () => {
    const modelId = 'brace-l5-test';
    const box = makeBoxMesh(4, 4, 4, 0, 0, 10);
    registerMeshForAutoBrace(modelId, box.geometry, box.matrixWorld);
    try {
        const entry = getMeshEntryForAutoBrace(modelId);
        assert.ok(entry, 'mesh entry should be registered');
        const origRaycast = entry.mesh.raycast.bind(entry.mesh);
        const seenFirstHitOnly: boolean[] = [];
        entry.mesh.raycast = (raycaster, intersects) => {
            seenFirstHitOnly.push(Boolean((raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly));
            return origRaycast(raycaster, intersects);
        };
        try {
            // Segment piercing through the box at z = 10 -> blocked.
            const blocked = linePassesMeshClearance(
                { x: -5, y: 0, z: 10 },
                { x: 5, y: 0, z: 10 },
                modelId,
                0.8,
            );
            assert.equal(blocked, false);
            assert.ok(seenFirstHitOnly.length > 0, 'expected raycast calls');
            assert.ok(
                seenFirstHitOnly.every((v) => v === true),
                `expected firstHitOnly=true on all whisker rays, saw ${JSON.stringify(seenFirstHitOnly)}`,
            );

            // Segment completely outside box -> clear.
            const clear = linePassesMeshClearance(
                { x: -5, y: 10, z: 10 },
                { x: 5, y: 10, z: 10 },
                modelId,
                0.8,
            );
            assert.equal(clear, true);
        } finally {
            entry.mesh.raycast = origRaycast;
        }
    } finally {
        unregisterMeshForAutoBrace(modelId);
    }
});
