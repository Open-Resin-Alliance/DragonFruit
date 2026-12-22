import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { clearHistory } from '../../../history/historyStore';
import { accelerateGeometry, initializeBVH } from '../../../utils/bvh';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { getSnapshot, resetKickstandsInState, resetStore } from '../../state';
import { getSettings, setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import { createEmptySupportCollections } from '../../supportTypeRegistry';
import type { SupportState } from '../../types';
import { buildCavityBridge } from '../../SupportTypes/Trunk/useTrunkPlacement';
import { buildForestReport, closeResidualSliceIslands, commitAutoPlacePlan, computeAutoSupportPlan, forestReportToText } from '../autoPlace';
import { collectSupportTips } from '../coverage';
import { deduplicateCandidates, generateCandidates } from '../candidateGeneration';
import { createDefaultAutoSupportSettings } from '../settings';
import { buildSupportTriangleSoup, mapResidualToDetectedIsland, resolveSliceVerificationGrid, verifyAndCloseSliceIslands, withSliceVerificationReport } from '../sliceVerification';
import { installFakeWindow } from '../../../utils/__tests__/helpers/fakeWindow';
import { optimizeContactsByTraction } from '../tractionOptimization';
import type { CandidatePoint } from '../types';

test('deduplicateCandidates protects detached starts from 0.50 mm dedup while merging co-located same-layer starts', () => {
    const settings = { ...createDefaultAutoSupportSettings(), tipInfluenceRadiusMm: 0.5 };
    const mk = (
        id: string,
        x: number,
        y: number,
        z: number,
        priority: number,
        isStart: boolean,
        source: CandidatePoint['source'] = 'voxel',
    ): CandidatePoint => ({
        id,
        tipPos: { x, y, z },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source,
        islandAreaMm2: 0.03,
        zHeight: z,
        priority,
        ...(isStart ? { isStart: true } : {}),
    });

    // Existing tip sits 0.30 mm in XY and 0.20 mm lower in Z — would drop a normal
    // candidate inside the 0.50 mm ball, but must preserve a detached slice start.
    const preserved = deduplicateCandidates([
        mk('lower-host', 0, 0, 10.0, 0.9, false, 'overhang'),
        mk('v-start', 0.30, 0, 10.20, 0.5, true, 'voxel'),
    ], settings);
    assert.ok(preserved.some((c) => c.id === 'v-start'), 'detached start must survive 0.30mm / -0.20mmZ neighbor');

    // Truly co-located same-layer start (<= 0.18 mm XY, <= 0.08 mm Z) is deduplicated.
    const merged = deduplicateCandidates([
        mk('anchor-same', 0, 0, 10.0, 0.9, true, 'voxel'),
        mk('dup-same', 0.10, 0.05, 10.02, 0.5, true, 'voxel'),
    ], settings);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].id, 'anchor-same');
});

test('generateCandidates drops low-persistence standalone minimaOnly noise when voxel scan exists and tractionOptimization preserves isStart', () => {
    const settings = createDefaultAutoSupportSettings();
    const islands: DetectedIsland[] = [
        {
            id: 'v0',
            source: 'voxel',
            class: 'voxelOnly',
            isDetached: true,
            contact: new THREE.Vector3(0, 0, 10),
            baseZ: 10,
            areaMm2: 0.01,
        },
        {
            id: 'm-noise',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(4, 0, 12),
            baseZ: 12,
            persistenceMm: 0.12,
            basinAreaMm2: 0.10,
        },
        {
            id: 'm-real',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(8, 0, 12),
            baseZ: 12,
            persistenceMm: 0.60,
            basinAreaMm2: 0.40,
        },
    ];

    const cands = generateCandidates(islands, settings);
    assert.ok(cands.some((c) => c.id === 'v0' && c.isStart === true));
    assert.ok(!cands.some((c) => c.id === 'm-noise'), 'shallow standalone minimaOnly noise must be filtered');
    assert.ok(cands.some((c) => c.id === 'm-real'), 'deep minimaOnly tip must be kept');

    // Pass C global Voronoi pruning must never drop `isStart` candidates.
    const box = new THREE.BoxGeometry(6, 6, 4).toNonIndexed();
    box.translate(0, 0, 12);
    box.computeVertexNormals();
    accelerateGeometry(box);
    const mesh = new THREE.Mesh(box);
    mesh.updateMatrixWorld(true);

    const startCand: CandidatePoint = {
        id: 'v-start-protected',
        tipPos: { x: 0.35, y: 0, z: 10.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'voxel',
        isStart: true,
        islandAreaMm2: 0.03,
        zHeight: 10.0,
        priority: 0.2,
    };
    const neighborAnchor: CandidatePoint = {
        id: 'ov-big',
        tipPos: { x: 0, y: 0, z: 10.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 2.0,
        zHeight: 10.0,
        priority: 0.9,
    };
    const overhangRegion: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        maxZ: 10,
        areaMm2: 6,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([
            { x: -1, y: -1, z: 10 },
            { x: 0, y: 0, z: 10 },
            { x: 1, y: 0, z: 10 },
            { x: 1, y: 1, z: 10 },
        ]),
    };

    const opt = optimizeContactsByTraction(
        [neighborAnchor, startCand],
        [overhangRegion],
        settings,
        mesh,
    );
    assert.ok(
        opt.candidates.some((c) => c.id === 'v-start-protected'),
        'Voronoi optimization must never prune an isStart candidate',
    );
});

test('buildSupportTriangleSoup extracts world-space triangles from placed supports', () => {
    const state = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        selectedCategory: null,
        hoveredCategory: 'none',
        interactionWarning: null,
        roots: {
            'r-1': {
                id: 'r-1',
                modelId: 'model-soup',
                transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
                diameter: 3,
                diskHeight: 0.6,
                coneHeight: 1.0,
            },
        },
        trunks: {
            't-1': {
                id: 't-1',
                modelId: 'model-soup',
                typeId: 'trunk',
                rootId: 'r-1',
                segments: [
                    {
                        id: 's-1',
                        diameter: 1.0,
                        bottomJoint: { id: 'bj-1', pos: { x: 0, y: 0, z: 0.6 }, diameter: 1.0 },
                        topJoint: { id: 'tj-1', pos: { x: 0, y: 0, z: 8.0 }, diameter: 0.8 },
                    },
                ],
                contactCone: {
                    id: 'cc-1',
                    pos: { x: 0, y: 0, z: 10.0 },
                    normal: { x: 0, y: 0, z: -1 },
                    surfaceNormal: { x: 0, y: 0, z: -1 },
                    profile: {
                        type: 'disk',
                        contactDiameterMm: 0.3,
                        bodyDiameterMm: 0.8,
                        lengthMm: 2.0,
                        penetrationMm: 0.08,
                    },
                },
            },
        },
    } as unknown as SupportState;

    const soup = buildSupportTriangleSoup(state, 'model-soup');
    assert.ok(soup.length > 0 && soup.length % 9 === 0, 'expected valid 9-float-per-triangle support soup');
});

test('closeResidualSliceIslands closes residual detached island while preserving plan.before', () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();

    try {
        const box = new THREE.BoxGeometry(6, 6, 4).toNonIndexed();
        box.translate(0, 0, 12);
        box.computeVertexNormals();
        accelerateGeometry(box);
        const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
        mesh.updateMatrixWorld(true);

        const baseIsland = mapResidualToDetectedIsland({
            id: 'v-base',
            source: 'voxel',
            contact: { x: 2, y: 2, z: 10 },
            baseZ: 10,
            areaMm2: 0.05,
            isDetached: true,
        });
        const basePlan = computeAutoSupportPlan(
            [baseIsland],
            'slice-close-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(basePlan);
        assert.ok(basePlan.analytics.forestReport);
        const beforeSnapshot = basePlan.before;

        const residual = mapResidualToDetectedIsland({
            id: 'rv0',
            source: 'voxel',
            contact: { x: 0, y: 0, z: 10 },
            baseZ: 10,
            areaMm2: 0.03,
            isDetached: true,
        });

        const closed = closeResidualSliceIslands(
            basePlan,
            [residual],
            'slice-close-model',
            mesh,
            { debugSkipAutoBracing: true },
        );
        assert.equal(closed.placed, 1);
        assert.equal(closed.unresolved.length, 0);
        assert.equal(closed.plan.result.changed, true);
        assert.equal(closed.plan.before, beforeSnapshot);
        assert.equal(Object.keys(beforeSnapshot.trunks).length, 0);
        const totalPlaced =
            Object.keys(closed.plan.support.trunks).length
            + Object.keys(closed.plan.support.leaves).length
            + Object.keys(closed.plan.support.branches).length;
        assert.ok(totalPlaced >= 2, `expected at least 2 placed entities after closure, got ${totalPlaced}`);

        assert.equal(closed.plan.analytics.forestReport?.staleAfterSliceClosure, true);
        assert.equal(closed.plan.result.analytics?.forestReport?.staleAfterSliceClosure, true);

        const withVerify = withSliceVerificationReport(closed.plan, {
            verified: true,
            passes: 2,
            residualCount: 1,
            closedCount: 1,
            unresolvedCount: 0,
        });
        const expectedSummary = {
            verified: true,
            passes: 2,
            residualCount: 1,
            closedCount: 1,
            unresolvedCount: 0,
        };
        assert.deepEqual(withVerify.analytics.forestReport?.sliceVerification, expectedSummary);
        assert.deepEqual(
            withVerify.result.analytics?.forestReport?.sliceVerification,
            expectedSummary,
            'the committed result must carry the slice-verification summary',
        );
        const reportText = forestReportToText(withVerify.analytics.forestReport!);
        assert.ok(
            reportText.includes('→ slice verify: 2 pass(es) · 1 residual closed · 0 remaining'),
            `expected slice verify line in report:\n${reportText}`,
        );
        assert.ok(
            reportText.includes('predate the slice-closure additions'),
            `expected stale-analytics note in report:\n${reportText}`,
        );
    } finally {
        setSettings(prevSettings);
    }
});

function installVerifyScanner(responses: Array<() => unknown>): {
    verifyCalls: () => number;
    restore: () => void;
} {
    let verifyCalls = 0;
    let meshSeq = 0;
    const restore = installFakeWindow({
        dispatchEvent: () => true,
        __TAURI_INTERNALS__: {
            invoke: async (cmd: string) => {
                if (cmd === 'mesh_store_open_client') return 0;
                if (cmd === 'mesh_store_put') return `mesh-${++meshSeq}`;
                if (cmd === 'mesh_store_transform') return {
                    meshId: `mesh-${++meshSeq}`,
                    minX: -100,
                    maxX: 100,
                    minY: -100,
                    maxY: 100,
                };
                if (cmd === 'mesh_store_drop') return null;
                if (cmd === 'verify_supports_slice_islands_reusable') {
                    const respond = responses[verifyCalls] ?? responses[responses.length - 1];
                    verifyCalls += 1;
                    return respond();
                }
                throw new Error(`Unexpected command ${cmd}`);
            },
        },
    });
    return { verifyCalls: () => verifyCalls, restore };
}

test('verifyAndCloseSliceIslands reuses a cached verified plan without re-running the scanner', async () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();
    const scanner = installVerifyScanner([() => []]);
    try {
        const box = new THREE.BoxGeometry(6, 6, 4).toNonIndexed();
        box.translate(0, 0, 12);
        box.computeVertexNormals();
        accelerateGeometry(box);
        const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
        mesh.updateMatrixWorld(true);
        const island = mapResidualToDetectedIsland({
            id: 'v-cache-base',
            source: 'voxel',
            contact: { x: 2, y: 2, z: 10 },
            baseZ: 10,
            areaMm2: 0.05,
            isDetached: true,
        });
        const plan = computeAutoSupportPlan(
            [island],
            'slice-verify-cache-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan);
        const options = {
            settingsOverride: { debugSkipAutoBracing: true, stabilizationEnabled: false },
        };
        const first = await verifyAndCloseSliceIslands(plan, 'slice-verify-cache-model', mesh, options);
        assert.equal(first.verified, true);
        assert.equal(scanner.verifyCalls(), 1);
        const second = await verifyAndCloseSliceIslands(plan, 'slice-verify-cache-model', mesh, options);
        assert.equal(second.verified, true);
        assert.equal(scanner.verifyCalls(), 1, 'second verification must hit the verified-plan cache');
        assert.notEqual(second, first);
        assert.notEqual(second.plan.support, first.plan.support, 'cache hit returns an owned clone');
    } finally {
        scanner.restore();
        setSettings(prevSettings);
    }
});

test('verifyAndCloseSliceIslands rescans repaired geometry and reports remaining residuals on the committed result', async () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();

    const residualRaw = {
        id: 'rv-persist',
        source: 'voxel',
        contact: { x: 0, y: 0, z: 10 },
        baseZ: 10,
        areaMm2: 0.03,
        isDetached: true,
    };
    const scanner = installVerifyScanner([
        () => [residualRaw],
        () => [residualRaw],
        () => [residualRaw],
    ]);

    try {
        const box = new THREE.BoxGeometry(6, 6, 4).toNonIndexed();
        box.translate(0, 0, 12);
        box.computeVertexNormals();
        accelerateGeometry(box);
        const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
        mesh.updateMatrixWorld(true);

        const baseIsland = mapResidualToDetectedIsland({
            id: 'v-base',
            source: 'voxel',
            contact: { x: 2, y: 2, z: 10 },
            baseZ: 10,
            areaMm2: 0.05,
            isDetached: true,
        });
        const basePlan = computeAutoSupportPlan(
            [baseIsland],
            'slice-verify-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(basePlan?.analytics.forestReport);

        const outcome = await verifyAndCloseSliceIslands(
            basePlan!,
            'slice-verify-model',
            mesh,
            {
                settingsOverride: { debugSkipAutoBracing: true, stabilizationEnabled: false },
            },
        );

        assert.equal(outcome.verified, true);
        assert.equal(scanner.verifyCalls(), 3, 'two repair passes plus a final read-only scan');
        assert.equal(outcome.passes, 3);
        assert.equal(outcome.residualCount, 1, 'the final scan still finds the residual');
        assert.equal(outcome.unresolved.length, 1);
        assert.ok(outcome.closedCount >= 1, 'closure added supports in the repair passes');

        const committedSummary = outcome.plan.result.analytics?.forestReport?.sliceVerification;
        assert.deepEqual(committedSummary, {
            verified: true,
            passes: 3,
            residualCount: 1,
            closedCount: outcome.closedCount,
            unresolvedCount: 1,
            layerHeightMm: 0.05,
            pxMm: 0.05,
            approximateSampling: true,
        });
        const metadataReportText = forestReportToText(outcome.plan.result.analytics!.forestReport!);
        assert.ok(
            metadataReportText.includes('lh 0.05mm / px 0.050mm'),
            `expected verification sampling metadata in report:\n${metadataReportText}`,
        );
        assert.equal(outcome.plan.result.analytics?.forestReport?.staleAfterSliceClosure, true);
        commitAutoPlacePlan(outcome.plan);
        const committed = getSnapshot();
        const rebuilt = buildForestReport(committed, [], 'slice-verify-model');
        const report = outcome.plan.result.analytics?.forestReport;
        assert.equal(report?.modelId, 'slice-verify-model', 'report carries the assessed model id');
        assert.equal(rebuilt.modelId, report?.modelId);
        assert.equal(report?.tipCount, rebuilt.tipCount, 'tip count matches the committed support state');
        assert.equal(report?.tipCount, collectSupportTips(committed, 'slice-verify-model').length);
        assert.equal(report?.hostCount, rebuilt.hostCount, 'host count matches committed state');
        assert.equal(report?.leafCount, rebuilt.leafCount);
        assert.equal(report?.branchCount, rebuilt.branchCount);
        assert.equal(
            report?.sliceVerification?.unresolvedCount,
            outcome.unresolved.length,
            'reported unresolved slice starts match the final read-only scan',
        );
        assert.ok(report?.frameStress?.solverMode, 'frame solver mode is carried on the report');
        assert.equal(
            outcome.plan.result.analytics?.forestReport?.frameStress?.solverMode,
            outcome.plan.analytics.forestReport?.frameStress?.solverMode,
            'result and plan carry the same solver mode',
        );

        const reportText = forestReportToText(outcome.plan.result.analytics!.forestReport!);
        assert.ok(reportText.includes('1 remaining'), `expected remaining residual in report:\n${reportText}`);
        assert.ok(
            reportText.includes('predate the slice-closure additions'),
            `expected stale-analytics note in report:\n${reportText}`,
        );
    } finally {
        scanner.restore();
        setSettings(prevSettings);
    }
});

test('resolveSliceVerificationGrid aligns anisotropic or isotropic crops to the printer raster', () => {
    const soup = new Float32Array([
        10, 10, 0,
        20, 10, 0,
        10, 20, 0,
    ]);
    const isotropic = resolveSliceVerificationGrid(soup, undefined, {
        buildWidthMm: 200,
        buildDepthMm: 200,
        sourceWidthPx: 1001,
        sourceHeightPx: 1001,
    });
    assert.equal(isotropic.approximate, false, 'equal XY pitches align exactly');
    assert.ok(Math.abs(isotropic.pxMm - 0.2) < 1e-9, 'spacing comes from build size over resolution-1');
    assert.ok(isotropic.originXMm !== undefined && isotropic.originZMm !== undefined);
    assert.ok(isotropic.originXMm <= 10 && isotropic.originXMm + isotropic.pxMm > 9.8);
    assert.ok(-isotropic.originZMm >= 20, 'top row edge sits above the model');
    // Every scanner cell center lies on a production plate pixel center.
    const cellCenterX = isotropic.originXMm + 0.5 * isotropic.pxMm;
    const latticeIndex = (cellCenterX + 100) / isotropic.pxMm - 0.5;
    assert.ok(Math.abs(latticeIndex - Math.round(latticeIndex)) < 1e-9);
    const plateX = -100 + (Math.round(latticeIndex) + 0.5) * isotropic.pxMm;
    assert.ok(Math.abs(cellCenterX - plateX) < 1e-9);

    const anisotropic = resolveSliceVerificationGrid(soup, undefined, {
        buildWidthMm: 200,
        buildDepthMm: 180,
        sourceWidthPx: 1001,
        sourceHeightPx: 801,
    });
    assert.equal(anisotropic.approximate, true, 'different pitches are labelled approximate');
    assert.ok(anisotropic.pxMm <= isotropic.pxMm);
});

test('verifyAndCloseSliceIslands marks a plan not verified when the desktop scanner is unavailable', async () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();
    const restoreWindow = installFakeWindow({});

    try {
        const box = new THREE.BoxGeometry(6, 6, 4).toNonIndexed();
        box.translate(0, 0, 12);
        box.computeVertexNormals();
        accelerateGeometry(box);
        const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
        mesh.updateMatrixWorld(true);
        const baseIsland = mapResidualToDetectedIsland({
            id: 'v-base',
            source: 'voxel',
            contact: { x: 2, y: 2, z: 10 },
            baseZ: 10,
            areaMm2: 0.05,
            isDetached: true,
        });
        const basePlan = computeAutoSupportPlan(
            [baseIsland],
            'slice-verify-unavailable-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(basePlan?.analytics.forestReport);

        const outcome = await verifyAndCloseSliceIslands(
            basePlan!,
            'slice-verify-unavailable-model',
            mesh,
            { settingsOverride: { debugSkipAutoBracing: true, stabilizationEnabled: false } },
        );

        assert.equal(outcome.verified, false);
        assert.equal(outcome.passes, 0);
        assert.equal(outcome.plan.result.analytics?.forestReport?.sliceVerification?.verified, false);
        assert.equal(outcome.plan.result.analytics?.forestReport?.sliceVerification?.passes, 0);
        const reportText = forestReportToText(outcome.plan.result.analytics!.forestReport!);
        assert.ok(reportText.includes('not verified'), `expected not verified in report:\n${reportText}`);
    } finally {
        restoreWindow();
        setSettings(prevSettings);
    }
});

test('verifyAndCloseSliceIslands reports not verified when the final read-only scan fails', async () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();

    const residualRaw = {
        id: 'rv-persist',
        source: 'voxel',
        contact: { x: 0, y: 0, z: 10 },
        baseZ: 10,
        areaMm2: 0.03,
        isDetached: true,
    };
    const scanner = installVerifyScanner([
        () => [residualRaw],
        () => [residualRaw],
        () => {
            throw new Error('native scanner unavailable');
        },
    ]);

    try {
        const box = new THREE.BoxGeometry(6, 6, 4).toNonIndexed();
        box.translate(0, 0, 12);
        box.computeVertexNormals();
        accelerateGeometry(box);
        const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
        mesh.updateMatrixWorld(true);

        const baseIsland = mapResidualToDetectedIsland({
            id: 'v-base',
            source: 'voxel',
            contact: { x: 2, y: 2, z: 10 },
            baseZ: 10,
            areaMm2: 0.05,
            isDetached: true,
        });
        const basePlan = computeAutoSupportPlan(
            [baseIsland],
            'slice-verify-unverified-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(basePlan?.analytics.forestReport);

        const outcome = await verifyAndCloseSliceIslands(
            basePlan!,
            'slice-verify-unverified-model',
            mesh,
            {
                settingsOverride: { debugSkipAutoBracing: true, stabilizationEnabled: false },
            },
        );

        assert.equal(outcome.verified, false);
        assert.equal(scanner.verifyCalls(), 3);
        const committedSummary = outcome.plan.result.analytics?.forestReport?.sliceVerification;
        assert.equal(committedSummary?.verified, false);

        const reportText = forestReportToText(outcome.plan.result.analytics!.forestReport!);
        assert.ok(
            reportText.includes('not verified'),
            `expected unverified status in report:\n${reportText}`,
        );
    } finally {
        scanner.restore();
        setSettings(prevSettings);
    }
});

test('buildCavityBridge builds a non-inverted twig across a shallow 0.35 mm vertical gap', () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    initializeBVH();

    try {
        const lower = new THREE.BoxGeometry(6, 6, 2).toNonIndexed();
        lower.translate(0, 0, 9);
        const upper = new THREE.BoxGeometry(6, 6, 2).toNonIndexed();
        upper.translate(0, 0, 11.35);

        const pLower = lower.getAttribute('position') as THREE.BufferAttribute;
        const pUpper = upper.getAttribute('position') as THREE.BufferAttribute;
        const combined = new Float32Array((pLower.count + pUpper.count) * 3);
        combined.set(pLower.array as Float32Array, 0);
        combined.set(pUpper.array as Float32Array, pLower.count * 3);
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(combined, 3));
        geom.computeVertexNormals();
        accelerateGeometry(geom);
        const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
        mesh.updateMatrixWorld(true);

        const bridge = buildCavityBridge(
            { x: 0, y: 0, z: 10.35 },
            { x: 0, y: 0, z: -1 },
            'shallow-gap-model',
            mesh,
        );
        assert.ok(bridge, 'expected cavity bridge across 0.35 mm gap');
        assert.equal(bridge.kind, 'twig');
        const seg = bridge.entity.segments[0];
        assert.ok(seg.bottomJoint && seg.topJoint);
        assert.ok(
            seg.topJoint.pos.z >= seg.bottomJoint.pos.z,
            `twig joints must not invert: bottom=${seg.bottomJoint.pos.z}, top=${seg.topJoint.pos.z}`,
        );
    } finally {
        setSettings(prevSettings);
    }
});
