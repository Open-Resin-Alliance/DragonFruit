import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { clearRaftSettingsForModel, getRaftSettingsForModel, setRaftSettingsForModel } from '../../Rafts/Crenelated/RaftState';
import { getSettings, updateGridSettings } from '../../Settings/state';
import { resetKickstandsInState, resetStore } from '../../state';
import { buildContactOverride } from '../../supportTypeRegistry';
import type { Stump } from '../../types';
import { closeResidualSliceIslands, computeAutoSupportPlan } from '../autoPlace';
import { setModelMesh } from '../meshStore';
import { mapResidualToDetectedIsland } from '../sliceVerification';
import { summarizeSupportStress } from '../supportStressReport';
import { findOffsetSilhouetteRoute } from '../treeSynthesis';

initializeBVH();

function makeBoxMesh(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): THREE.Mesh {
    const geom = new THREE.BoxGeometry(sx, sy, sz);
    geom.translate(cx, cy, cz);
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('B2-Fix2-1: unobstructed z=3.5mm tilted-sole auto-stump drops <= 25 deg from vertical', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'b2fix2-tilted-sole-stump';
    // Floating box well above z=3.5 so the vertical path down to plate is unobstructed.
    const mesh = makeBoxMesh(0, 0, 5.5, 10, 10, 4.0);
    setModelMesh(modelId, mesh);

    const override = buildContactOverride('stump');
    assert.ok(override, 'stump contact override registered');

    // 40 deg tilted underside normal: (-sin40, 0, -cos40)
    const tiltRad = (40 * Math.PI) / 180;
    const tipNormal = { x: -Math.sin(tiltRad), y: 0, z: -Math.cos(tiltRad) };
    const result = override({
        tipPos: { x: 0, y: 0, z: 3.5 },
        tipNormal,
        modelId,
        mesh,
        overrides: { shaftDiameterMm: 1.0, tipContactDiameterMm: 0.35, rootsDiameterMm: 2.0 },
    });

    assert.ok(result, 'Expected override decision');
    assert.equal(result.refusal, undefined, `Expected valid auto-stump, got refusal=${result.refusal}`);
    const stump = result.placed.entity as Stump;
    const rootPos = stump.rootPos;
    const dx = rootPos.x - 0;
    const dy = rootPos.y - 0;
    const dz = 3.5 - rootPos.z;
    const leanDeg = (Math.atan2(Math.hypot(dx, dy), Math.max(1e-6, dz)) * 180) / Math.PI;
    assert.ok(
        leanDeg <= 25.5,
        `Expected unobstructed auto-stump lean <= 25 deg, got ${leanDeg.toFixed(1)} deg (rootPos=${JSON.stringify(rootPos)})`,
    );
    clearSDFCacheForMesh(mesh.geometry.uuid);
});

test('B2-Fix2-2: low-Z z=1.6mm contact on 1.5mm raft places short auto-stump (no STUMP_BELOW_ROOT)', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'b2fix2-lowz-raft-stump';
    const prevRaft = getRaftSettingsForModel(modelId);
    setRaftSettingsForModel(modelId, { ...prevRaft, bottomMode: 'solid', thickness: 1.5 });
    const mesh = makeBoxMesh(0, 0, 3.6, 8, 8, 4.0);
    setModelMesh(modelId, mesh);

    try {
        const override = buildContactOverride('stump');
        assert.ok(override, 'stump contact override registered');
        const result = override({
            tipPos: { x: 0, y: 0, z: 1.6 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId,
            mesh,
            overrides: { shaftDiameterMm: 0.9, tipContactDiameterMm: 0.3, rootsDiameterMm: 1.8 },
        });
        assert.ok(result, 'Expected override decision');
        assert.equal(
            result.refusal,
            undefined,
            `Expected low-Z z=1.6mm on 1.5mm raft to place short auto-stump, got refusal=${result.refusal}`,
        );
        const stump = result.placed.entity as Stump;
        assert.ok(stump.rootPos.z < 1.6, 'Stump root must stay below tipPos');
    } finally {
        clearRaftSettingsForModel(modelId);
        clearSDFCacheForMesh(mesh.geometry.uuid);
    }
});

test('B2-Fix2-3: findOffsetSilhouetteRoute caps dogleg horizontal offset at <= 8.5mm', () => {
    // Slab obstacle right under socketPos=(0,0,16) from x in [-9.5..9.5], y in [-9.5..9.5], z in [6..10].
    // Previously OFFSET_RADII_MM reached 16mm and routed around a 9.5mm half-width obstacle at ~10.5-12mm;
    // with the <= 8.5mm cap, any returned route must have horizontal offset <= 8.5mm (or return null).
    const obstacle = makeBoxMesh(0, 0, 8.0, 19.0, 19.0, 4.0);
    try {
        const route = findOffsetSilhouetteRoute(
            { x: 0, y: 0, z: 16.0 },
            obstacle,
            0.4,
            70,
            [],
            undefined,
            2.5,
            undefined,
            1.0,
        );
        if (route) {
            const hDist = Math.hypot(route.bendJoint.x, route.bendJoint.y);
            assert.ok(
                hDist <= 8.55,
                `Expected Phase 3 dogleg horizontal offset <= 8.5 mm, got ${hDist.toFixed(2)} mm`,
            );
        }
    } finally {
        clearSDFCacheForMesh(obstacle.geometry.uuid);
    }
});

test('B2-Fix2-4: sub-0.01mm2 grazing residual preserved, exempted from critical at <=1% uncovered, and closure reconciles stressReport', () => {
    // 4a. mapResidualToDetectedIsland preserves sub-0.01 mm2 area
    const mapped = mapResidualToDetectedIsland({
        id: 'rv0',
        source: 'voxel',
        contact: { x: 1, y: 2, z: 8 },
        baseZ: 8,
        areaMm2: 0.0025,
        peakAreaMm2: 0.0025,
        layerSpan: [0, 1],
    });
    assert.ok(
        (mapped.areaMm2 ?? 1) < 0.01 && (mapped.areaMm2 ?? 0) >= 0.0024,
        `Expected mapped areaMm2 ~ 0.0025 (not inflated to 0.01), got ${mapped.areaMm2}`,
    );

    // 4b. summarizeSupportStress exempts grazing < 0.01 mm2 residuals at <= 1% uncovered area
    const grazingVerdict = summarizeSupportStress({
        modelId: 'm1',
        hasScan: true,
        unsupportedIslands: 1,
        maxUnsupportedIslandAreaMm2: 0.0025,
        printability: {
            verdict: 'ready',
            regions: [],
            uncoveredRegions: 0,
            deficientRegions: 0,
            criticalRegions: 0,
            totalFootprintAreaMm2: 100,
            uncoveredAreaMm2: 0.1,
            uncoveredFraction: 0.001,
            worst: null,
            loadBudget: {
                rows: [],
                totalDemandMm2: 100,
                totalCapacityMm2: 150,
                wouldAdd: 0,
                wouldCull: 0,
                islandsInDeficit: 0,
                islandsInSurplus: 1,
                islandsWithoutArea: 0,
                worst: null,
            },
            peelCurve: [],
            maxFreeSpanMm: 0,
            peakPeelForceN: 0,
            peakPeelLayerZMm: 0,
            peakAreaJumpRatio: 1,
            frameMaxUtilizationPct: 0,
        },
    });
    assert.notEqual(
        grazingVerdict.level,
        'critical',
        `Expected <0.01 mm2 grazing speck at 99.9% coverage NOT to force critical, got ${JSON.stringify(grazingVerdict)}`,
    );

    // 4c. closeResidualSliceIslands reconciles placedCounts & forestReport
    resetStore();
    resetKickstandsInState();
    const prevGrid = { ...getSettings().grid };
    const modelId = 'b2fix2-closure-reconcile';
    const mesh = makeBoxMesh(0, 0, 12.0, 12.0, 12.0, 4.0);
    setModelMesh(modelId, mesh);
    try {
        updateGridSettings({ enabled: false });
        const initialIsland: DetectedIsland = {
            id: 'isl-1',
            source: 'voxel',
            class: 'voxelOnly',
            isDetached: true,
            startIsland: true,
            contact: new THREE.Vector3(-4, 0, 10.0),
            baseZ: 10.0,
            areaMm2: 4.0,
        };
        const plan = computeAutoSupportPlan([initialIsland], modelId, {
            areaPerSupportMm2: 10.0,
        });
        assert.ok(plan, 'Expected initial plan');
        const beforeTips = plan.analytics.forestReport?.frameStress?.tipCount ?? 0;

        const residual: DetectedIsland = {
            id: 'rv-extra',
            source: 'voxel',
            class: 'voxelOnly',
            isDetached: true,
            startIsland: true,
            contact: new THREE.Vector3(4, 0, 10.0),
            baseZ: 10.0,
            areaMm2: 1.5,
        };
        const closed = closeResidualSliceIslands(plan, [residual], modelId, mesh);
        assert.ok(closed.placed >= 1, 'Expected residual island to be closed');
        const afterTips = closed.plan.analytics.forestReport?.frameStress?.tipCount ?? 0;
        assert.ok(
            afterTips > beforeTips,
            `Expected post-closure forestReport.frameStress.tipCount (${afterTips}) > before (${beforeTips})`,
        );
    } finally {
        updateGridSettings(prevGrid);
        clearSDFCacheForMesh(mesh.geometry.uuid);
    }
});
