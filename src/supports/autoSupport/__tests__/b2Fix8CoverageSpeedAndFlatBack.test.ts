import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { VoxelFootprintBuilder } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { createEmptySupportCollections } from '../../supportTypeRegistry';
import type { SupportState } from '../../types';
import { getSettings, setSettings } from '../../Settings/state';
import { DEFAULT_RAFT_SETTINGS } from '../../Rafts/Crenelated/RaftDefaults';
import { getRaftSettings, setRaftSettings } from '../../Rafts/Crenelated/RaftState';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { collectSupportTips } from '../coverage';
import { computeAutoSupportPlan, mergeNearbyTrunkRoots } from '../autoPlace';
import {
    AUTO_PLACE_STEPS,
    AUTO_PLACE_STEP_COUNT,
    autoPlaceProgress,
    autoPlaceStepNumber,
    type AutoPlaceProgress,
} from '../autoPlaceProgress';
import { steepFlatAnchorBandTop } from '../gridPlacement';
import { createDefaultAutoSupportSettings } from '../settings';
import { optimizeContactsByTraction } from '../tractionOptimization';
import type { CandidatePoint } from '../types';

initializeBVH();

function makeCone(id: string, x: number, y: number, z: number) {
    return {
        id,
        pos: { x, y, z },
        normal: { x: 0, y: 0, z: -1 },
        profile: {
            type: 'disk' as const,
            contactDiameterMm: 0.28,
            bodyDiameterMm: 1.0,
            lengthMm: 2.0,
            penetrationMm: 0,
        },
    };
}

function buildStressMergeState(totalTrunks: number, pairCount: number, hostedLeafCount: number): SupportState {
    const state: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
    };
    const baseCount = totalTrunks - pairCount;
    const cols = 54;
    const pitchMm = 4.1;

    for (let i = 0; i < baseCount; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = -108 + col * pitchMm;
        const y = -108 + row * pitchMm;
        const tipZ = 18 + (i % 7) * 0.5;
        const tid = `T-${String(i).padStart(4, '0')}`;
        const rid = `r-${tid}`;
        const segId = `seg-${tid}`;
        state.roots[rid] = {
            id: rid,
            modelId: 'm-bench',
            transform: { pos: { x, y, z: 0 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        } as never;
        state.trunks[tid] = {
            id: tid,
            modelId: 'm-bench',
            origin: 'standalone',
            rootId: rid,
            segments: [{
                id: segId,
                diameter: 1.0,
                bottomJoint: { id: `j0-${tid}`, pos: { x, y, z: 1.0 }, diameter: 1.0 },
                topJoint: { id: `j1-${tid}`, pos: { x, y, z: tipZ - 0.5 }, diameter: 1.0 },
            }],
            contactCone: makeCone(`c-${tid}`, x, y, tipZ),
        } as never;

        if (i < hostedLeafCount) {
            const kid = `k-${tid}`;
            const lid = `l-${tid}`;
            state.knots[kid] = {
                id: kid,
                parentShaftId: segId,
                t: 0.55,
                pos: { x, y, z: tipZ * 0.55 },
                diameter: 1.1,
            } as never;
            state.leaves[lid] = {
                id: lid,
                modelId: 'm-bench',
                origin: 'overhang',
                parentKnotId: kid,
                contactCone: makeCone(`cl-${tid}`, x + 0.8, y + 0.4, tipZ - 1.0),
            } as never;
        }
    }

    // Add co-located victim trunks 1.1 mm from the first `pairCount` base trunks
    for (let p = 0; p < pairCount; p++) {
        const col = p % cols;
        const row = Math.floor(p / cols);
        const x = -108 + col * pitchMm + 1.1;
        const y = -108 + row * pitchMm + 0.2;
        const baseTipZ = 18 + (p % 7) * 0.5;
        const victimTipZ = baseTipZ - 2.5;
        const tid = `V-${String(p).padStart(4, '0')}`;
        const rid = `r-${tid}`;
        const segId = `seg-${tid}`;
        state.roots[rid] = {
            id: rid,
            modelId: 'm-bench',
            transform: { pos: { x, y, z: 0 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        } as never;
        state.trunks[tid] = {
            id: tid,
            modelId: 'm-bench',
            origin: 'standalone',
            rootId: rid,
            segments: [{
                id: segId,
                diameter: 1.0,
                bottomJoint: { id: `j0-${tid}`, pos: { x, y, z: 1.0 }, diameter: 1.0 },
                topJoint: { id: `j1-${tid}`, pos: { x, y, z: victimTipZ - 0.5 }, diameter: 1.0 },
            }],
            contactCone: makeCone(`c-${tid}`, x, y, victimTipZ),
        } as never;
    }

    return state;
}

test('B2-Fix8-A1: mergeNearbyTrunkRoots 3,000-trunk stress benchmark completes in < 300 ms with deterministic output', () => {
    const stateA = buildStressMergeState(3000, 120, 800);
    const stateB = structuredClone(stateA);
    assert.equal(Object.keys(stateA.trunks).length, 3000);

    const options = {
        maxAttachments: 12,
        maxAngleDeg: 45,
        fanRadiusMm: 8.0,
        gridHostFanRadiusMm: 2.5,
        gridHostIds: new Set<string>(),
        autoSettings: createDefaultAutoSupportSettings(),
    };

    const t0 = performance.now();
    const resA = mergeNearbyTrunkRoots(stateA, 'm-bench', options);
    const elapsedMs = performance.now() - t0;

    const resB = mergeNearbyTrunkRoots(stateB, 'm-bench', options);

    assert.ok(resA.merged >= 100, `expected >= 100 colocated trunks merged, got ${resA.merged}`);
    assert.equal(resA.merged, resB.merged, 'deterministic merge count');
    assert.deepEqual(resA.mergedTrunkIds, resB.mergedTrunkIds, 'deterministic mergedTrunkIds order');
    assert.deepEqual(
        Object.keys(resA.draft.trunks).sort(),
        Object.keys(resB.draft.trunks).sort(),
        'deterministic surviving trunk set',
    );
    assert.ok(
        elapsedMs < 300,
        `mergeNearbyTrunkRoots on 3,000 trunks took ${elapsedMs.toFixed(1)} ms, expected < 300 ms`,
    );
});

test('B2-Fix8-B1/B2: lifted 30°-from-vertical large flat-back steepFlat keeps L140-800 interior rows with no > 14 mm vertical gap and lower-half count >= upper-half count', () => {
    // Tilted 30°-from-vertical (60° overhang from horizontal) 120 mm wide slab lifted to z_min = 5.6 mm.
    // Back face spans z = 5.6 .. 165.1 mm -> anchorBandTop ≈ 61.43 mm; overall model zMax ≈ 172 mm.
    const widthX = 120;
    const slopeLen = 184.2; // 184.2 * sin(60°) = 159.52 mm -> face Z = 5.6 .. 165.12 mm
    const thickness = 16.0;
    const overhangDeg = 60;
    const rad = (overhangDeg * Math.PI) / 180;
    const sinA = Math.sin(rad); // sqrt(3)/2
    const cosA = Math.cos(rad); // 0.5
    const tanA = Math.tan(rad); // sqrt(3)

    // Build slab in local space: width along X [-60..60], length along Y [0..slopeLen], thickness along +Z [0..thickness],
    // then rotate +60° around X so the z=0 face becomes a downward-facing 60° overhang with normal (0, sin 60°, -cos 60°):
    // Wait: rotating (0, y, 0) by +60° about X gives (0, y*cos60, y*sin60), and local -Z normal (0, 0, -1) rotates to (0, +sin60, -cos60)!
    const geom = new THREE.BoxGeometry(widthX, slopeLen, thickness);
    geom.translate(0, slopeLen * 0.5, thickness * 0.5);
    geom.rotateX(rad);
    geom.translate(0, 0, 5.6);
    geom.computeBoundingBox();
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    // Identify the downward-facing steep-back triangles (normal ≈ (0, +sin60, -cos60))
    const pos = geom.getAttribute('position');
    const idx = geom.getIndex();
    const triCount = idx ? idx.count / 3 : pos.count / 3;
    const backTriIds: number[] = [];
    const vA = new THREE.Vector3();
    const vB = new THREE.Vector3();
    const vC = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();
    const nVec = new THREE.Vector3();
    for (let f = 0; f < triCount; f++) {
        const i0 = idx ? idx.getX(f * 3) : f * 3;
        const i1 = idx ? idx.getX(f * 3 + 1) : f * 3 + 1;
        const i2 = idx ? idx.getX(f * 3 + 2) : f * 3 + 2;
        vA.fromBufferAttribute(pos, i0);
        vB.fromBufferAttribute(pos, i1);
        vC.fromBufferAttribute(pos, i2);
        e1.subVectors(vB, vA);
        e2.subVectors(vC, vA);
        nVec.crossVectors(e1, e2).normalize();
        if (nVec.y > 0.7 && nVec.z < -0.3 && nVec.z > -0.7) {
            backTriIds.push(f);
        }
    }
    assert.equal(backTriIds.length, 2, 'expected 2 triangles on the steep flat back face');

    const yMaxProj = slopeLen * cosA; // ~92.1 mm
    const faceMaxZ = 5.6 + slopeLen * sinA; // ~165.12 mm
    const pxMm = 0.5;
    const fpBuilder = new VoxelFootprintBuilder(48000, true);
    for (let y = 0.25; y <= yMaxProj - 0.25; y += pxMm) {
        const z = 5.6 + y * tanA;
        for (let x = -widthX * 0.5 + 0.25; x <= widthX * 0.5 - 0.25; x += pxMm) {
            fpBuilder.push(x, y, z);
        }
    }
    const contactVoxels = fpBuilder.build(pxMm);

    const perimeterLoop: Array<[number, number, number]> = [
        [-widthX * 0.5 + 0.1, 0.1, 5.6 + 0.1 * tanA],
        [widthX * 0.5 - 0.1, 0.1, 5.6 + 0.1 * tanA],
        [widthX * 0.5 - 0.1, yMaxProj - 0.1, 5.6 + (yMaxProj - 0.1) * tanA],
        [-widthX * 0.5 + 0.1, yMaxProj - 0.1, 5.6 + (yMaxProj - 0.1) * tanA],
    ];

    const flatBackIsland: DetectedIsland = {
        id: 'o1',
        source: 'overhang',
        steepFlat: true,
        overhangAngleDeg: overhangDeg,
        surfaceNormal: { x: 0, y: sinA, z: -cosA },
        baseZ: 5.6,
        maxZ: faceMaxZ,
        areaMm2: widthX * yMaxProj,
        surfaceAreaMm2: widthX * slopeLen,
        dragMomentMm3: widthX * slopeLen * sinA * (0.5 * (5.6 + faceMaxZ) - 5.6),
        contact: new THREE.Vector3(0, 0.5 * yMaxProj, 5.6 + 0.5 * yMaxProj * tanA),
        triangleIds: backTriIds,
        contactVoxels,
        perimeterLoops: [perimeterLoop],
    };

    const anchorTop = steepFlatAnchorBandTop(flatBackIsland, false);
    assert.ok(anchorTop >= 61.0 && anchorTop <= 62.0, `expected anchorBandTop ≈ 61.4 mm, got ${anchorTop}`);

    const prevSettings = getSettings();
    const prevRaft = getRaftSettings();
    try {
        setRaftSettings({ ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' });
        // Test with 3.0 mm world grid enabled (matching blaidd-base's default grid-assisted run)
        setSettings({
            ...prevSettings,
            grid: { ...prevSettings.grid, enabled: true, spacingMm: 3.0 },
        });

        const plan = computeAutoSupportPlan(
            [flatBackIsland],
            'blaidd-flat-back',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
            undefined,
            undefined,
            0.04,
        );
        assert.ok(plan, 'expected computeAutoSupportPlan to produce a plan');

        const tips = collectSupportTips(plan.support, 'blaidd-flat-back');
        const lowerHalfTips = tips.filter((t) => t.z >= 5.6 - 0.25 && t.z <= 32.0);
        const upperHalfTips = tips.filter((t) => t.z > 32.0 && t.z <= 58.0);

        assert.ok(
            lowerHalfTips.length > upperHalfTips.length,
            `expected lower-half [5.6..32.0 mm] tip count (${lowerHalfTips.length}) > upper-half [32.0..58.0 mm] tip count (${upperHalfTips.length})`,
        );

        // Verify no vertical interior gap > 14.0 mm across [5.6..58.0 mm]
        const anchorZs = tips
            .map((t) => t.z)
            .filter((z) => z >= 5.6 - 0.25 && z <= 58.0)
            .sort((a, b) => a - b);
        assert.ok(anchorZs.length >= 20, `expected dense anchor rows in [5.6..58.0 mm], got ${anchorZs.length}`);

        let maxVerticalGapMm = Math.max(0, anchorZs[0] - 5.6, 32.0 - anchorZs.filter((z) => z <= 32.0).pop()!);
        for (let i = 1; i < anchorZs.length; i++) {
            const gap = anchorZs[i] - anchorZs[i - 1];
            if (gap > maxVerticalGapMm) maxVerticalGapMm = gap;
        }
        assert.ok(
            maxVerticalGapMm <= 14.0,
            `expected max vertical interior gap <= 14.0 mm across L140-800..anchorBand, got ${maxVerticalGapMm.toFixed(2)} mm`,
        );

        // Direct Traction Pass-C lower-band gap protection check:
        // An interior row at z = 16.1 mm sitting 1.9 mm above a sparse z = 14.3 mm anchor row
        // (with next upper row at z = 31.2 mm -> 16.9 mm deadzone if z = 16.1 mm is pruned)
        // must survive Pass C because it lacks >= 2 retained neighbors within 1.85 * nominalSpacing.
        const settings = createDefaultAutoSupportSettings();
        const syntheticRows: CandidatePoint[] = [];
        for (const x of [-24, -12, 0, 12, 24]) {
            const addCand = (tag: string, z: number): CandidatePoint => {
                const y = (z - 5.6) / tanA;
                return {
                    id: `grid-o1-${tag}-${x.toFixed(2)}-${y.toFixed(2)}`,
                    islandId: 'o1',
                    tipPos: { x, y, z },
                    tipNormal: { x: 0, y: sinA, z: -cosA },
                    surfaceNormal: { x: 0, y: sinA, z: -cosA },
                    modelId: 'blaidd-flat-back',
                    source: 'overhang',
                    islandAreaMm2: 1.5,
                    zHeight: z,
                    priority: 1,
                    gridPoint: true,
                };
            };
            syntheticRows.push(addCand('r0', 14.3));
            syntheticRows.push(addCand('r1', 16.1)); // 1.8 mm dz (2.08 mm 3D) from r0, 12 mm along X, 15.1 mm below r2!
            syntheticRows.push(addCand('r2', 31.2));
        }
        const synthProfile = {
            layers: [{ zMm: 20, areaMm2: 400 }],
            samples: [{ zMm: 20, areaMm2: 400 }],
            peakAreaMm2: 400,
        } as unknown as Parameters<typeof optimizeContactsByTraction>[5] extends { profile?: infer P } ? P : never;

        const tractionRes = optimizeContactsByTraction(
            syntheticRows,
            [flatBackIsland],
            settings,
            undefined,
            'blaidd-flat-back',
            {
                profile: synthProfile,
                zRange: { zMin: 5.6, zMax: 172.0 },
            },
        );
        const survivingR1 = tractionRes.candidates.filter((c) => Math.abs(c.tipPos.z - 16.1) < 0.2);
        assert.equal(
            survivingR1.length,
            5,
            `Pass C must not wipe out the sparse z=16.1 mm interior row (kept ${survivingR1.length}/5)`,
        );
    } finally {
        setSettings(prevSettings);
        setRaftSettings(prevRaft);
        clearSDFCacheForMesh(mesh.uuid);
        geom.dispose();
    }
});

test('B2-Fix8-A1c: progress phases include Merging trunk roots and monotonic phaseNumber for Verifying slice islands', () => {
    assert.ok(
        (AUTO_PLACE_STEPS as readonly string[]).includes('Merging trunk roots'),
        'AUTO_PLACE_STEPS must include "Merging trunk roots"',
    );
    assert.ok(
        (AUTO_PLACE_STEPS as readonly string[]).includes('Verifying slice islands'),
        'AUTO_PLACE_STEPS must include "Verifying slice islands"',
    );

    const checkCovStep = autoPlaceStepNumber('Checking coverage');
    const mergeRootsStep = autoPlaceStepNumber('Merging trunk roots');
    const resizeStep = autoPlaceStepNumber('Resizing supports');
    const bracingStep = autoPlaceStepNumber('Bracing supports');
    const verifySliceStep = autoPlaceStepNumber('Verifying slice islands');

    assert.ok(checkCovStep > 0 && mergeRootsStep === checkCovStep + 1, 'Merging trunk roots immediately follows Checking coverage');
    assert.equal(resizeStep, mergeRootsStep + 1, 'Resizing supports immediately follows Merging trunk roots');
    assert.ok(verifySliceStep > bracingStep, 'Verifying slice islands is strictly monotonic after Bracing supports');
    assert.equal(verifySliceStep, AUTO_PLACE_STEP_COUNT, 'Verifying slice islands is the final tracked step');

    const verifyProg = autoPlaceProgress('Verifying slice islands', 1, 2);
    assert.equal(verifyProg.phaseNumber, verifySliceStep);
    assert.equal(verifyProg.phaseCount, AUTO_PLACE_STEP_COUNT);

    // Run a tiny in-process plan and verify progress callback emits 'Merging trunk roots' + timings label 'merge-trunk-roots'
    const boxGeom = new THREE.BoxGeometry(10, 10, 10).translate(0, 0, 10);
    accelerateGeometry(boxGeom);
    const boxMesh = new THREE.Mesh(boxGeom, new THREE.MeshBasicMaterial());
    boxMesh.updateMatrixWorld(true);
    const fpBuilder = new VoxelFootprintBuilder(200, true);
    for (let x = -4; x <= 4; x += 1) {
        for (let y = -4; y <= 4; y += 1) {
            fpBuilder.push(x, y, 5.0);
        }
    }
    const island: DetectedIsland = {
        id: 'o-prog',
        source: 'overhang',
        steepFlat: false,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        baseZ: 5.0,
        maxZ: 5.0,
        areaMm2: 81,
        contact: new THREE.Vector3(0, 0, 5.0),
        contactVoxels: fpBuilder.build(1.0),
    };

    const seen: AutoPlaceProgress[] = [];
    try {
        const plan = computeAutoSupportPlan(
            [island],
            'prog-test-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            boxMesh,
            (p) => seen.push(p),
        );
        assert.ok(plan);
        assert.ok(seen.some((p) => p.phase === 'Merging trunk roots'), 'computeAutoSupportPlan must report Merging trunk roots');
        for (let i = 1; i < seen.length; i++) {
            assert.ok(
                (seen[i].phaseNumber ?? 0) >= (seen[i - 1].phaseNumber ?? 0),
                `progress phaseNumber regressed: ${seen[i - 1].phase}(${seen[i - 1].phaseNumber}) -> ${seen[i].phase}(${seen[i].phaseNumber})`,
            );
        }
        const timingLabels = plan.analytics.timings?.phases.map((ph) => ph.label) ?? [];
        assert.ok(timingLabels.includes('merge-trunk-roots'), `expected merge-trunk-roots timing label in ${JSON.stringify(timingLabels)}`);
    } finally {
        clearSDFCacheForMesh(boxMesh.uuid);
        boxGeom.dispose();
    }
});
