import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { clearHistory } from '../../../history/historyStore';
import { buildSupportExportGroup } from '../../exportGeometry/seam';
import { accelerateGeometry, initializeBVH } from '../../../utils/bvh';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { getSnapshot, resetKickstandsInState, resetStore } from '../../state';
import { getSettings, setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import { createEmptySupportCollections } from '../../supportTypeRegistry';
import type { SupportState } from '../../types';
import { buildCavityBridge } from '../../SupportTypes/Trunk/useTrunkPlacement';
import { buildForestReport, closeResidualSliceIslands, commitAutoPlacePlan, computeAutoSupportPlan, forestReportToText, preFanResidualSliceIslandsNative, type PreFannedResidualClosureData, type ResidentResidualClosureSession } from '../autoPlace';
import { getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { collectSupportTips } from '../coverage';
import { deduplicateCandidates, generateCandidates } from '../candidateGeneration';
import { createDefaultAutoSupportSettings } from '../settings';
import { buildSupportTriangleSoup, mapResidualToDetectedIsland, resolveSliceVerificationGrid, verifyAndCloseSliceIslands, withSliceVerificationReport } from '../sliceVerification';
import {
    buildSupportPrimitiveDelta,
    collectSupportPrimitiveChunks,
    extractSupportPrimitivesFromGroup,
    SUPPORT_PRIMITIVE_RECORD_BYTES,
} from '../supportSlicePrimitives';
import { installFakeWindow } from '../../../utils/__tests__/helpers/fakeWindow';
import { mergeIndexedPositionOnly } from '@/utils/__tests__/helpers/indexedGeometryFixtures';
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
    const box = new THREE.BoxGeometry(6, 6, 4);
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
    const primitiveChunks = collectSupportPrimitiveChunks(state, 'model-soup', new Map());
    assert.ok(primitiveChunks && primitiveChunks.length === 1, 'supported export shapes must encode as primitives');
    assert.ok(primitiveChunks[0].primitives.byteLength > 0);
    assert.equal(primitiveChunks[0].primitives.byteLength % SUPPORT_PRIMITIVE_RECORD_BYTES, 0);
    assert.ok(
        primitiveChunks[0].primitives.byteLength < soup.byteLength,
        'compact primitives must be smaller than the support triangle soup',
    );
    const builtGroup = buildSupportExportGroup('trunk', state.trunks['t-1'] as never, {
        supportState: state,
        modelIdOf: () => 'model-soup',
    });
    assert.ok(builtGroup);
    const fullPrimitives = extractSupportPrimitivesFromGroup(builtGroup);
    assert.ok(fullPrimitives);
    assert.deepEqual(
        Array.from(primitiveChunks[0].primitives),
        Array.from(fullPrimitives),
        'descriptor-only mode must emit identical primitive bytes to full Three.js export geometry',
    );
});

test('collectSupportPrimitiveChunks direct leaf encoder matches Three.js export group byte-for-byte', () => {
    const leafState = {
        trunks: {},
        branches: {},
        leaves: {
            'l-1': {
                id: 'l-1',
                modelId: 'model-leaf',
                parentKnotId: 'k-1',
                contactCone: {
                    id: 'cone-leaf-1',
                    pos: { x: 1.5, y: -2.3, z: 12.4 },
                    normal: { x: 0.2, y: -0.3, z: -0.9327379053088815 },
                    surfaceNormal: { x: 0.1, y: -0.1, z: -0.9899494936611666 },
                    profile: {
                        type: 'disk',
                        contactDiameterMm: 0.28,
                        bodyDiameterMm: 1.0,
                        lengthMm: 2.5,
                        penetrationMm: 0.05,
                        diskThicknessMm: 0.1,
                        maxStandoffMm: 1.5,
                        standoffAngleThreshold: Math.PI / 4,
                    },
                },
            },
        },
        braces: {},
        twigs: {},
        sticks: {},
        stumps: {},
        kickstands: {},
        roots: {},
        knots: {},
    } as unknown as SupportState;

    const primitiveChunks = collectSupportPrimitiveChunks(leafState, 'model-leaf', new Map());
    assert.ok(primitiveChunks && primitiveChunks.length === 1);
    const builtGroup = buildSupportExportGroup('leaf', leafState.leaves['l-1'] as never, {
        supportState: leafState,
        modelIdOf: () => 'model-leaf',
    });
    assert.ok(builtGroup);
    const fullPrimitives = extractSupportPrimitivesFromGroup(builtGroup);
    assert.ok(fullPrimitives);
    assert.deepEqual(
        Array.from(primitiveChunks[0].primitives),
        Array.from(fullPrimitives),
        'direct leaf primitive encoder must match SupportGeometryGenerator byte-for-byte',
    );
});

test('extractSupportPrimitivesFromGroup encodes cylinders/spheres and rejects unsupported geometry', () => {
    const group = new THREE.Group();
    const cylinder = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.55, 3.0, 8));
    cylinder.position.set(1.2, -0.7, 2.5);
    cylinder.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0.3, 0.2, 0.9).normalize(),
    );
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(0.35, 8, 6));
    sphere.position.set(-0.4, 1.1, 4.2);
    group.add(cylinder, sphere);
    group.updateMatrixWorld(true);

    const cylinderMatrix = Array.from(cylinder.matrixWorld.elements);
    const sphereMatrix = Array.from(sphere.matrixWorld.elements);
    const encoded = extractSupportPrimitivesFromGroup(group);
    assert.ok(encoded, 'cylinder and sphere must be supported');
    assert.equal(encoded.byteLength, 2 * SUPPORT_PRIMITIVE_RECORD_BYTES);
    const view = new DataView(encoded.buffer);
    let offset = 0;
    assert.equal(view.getUint32(offset, true), 1);
    assert.equal(view.getUint32(offset + 4, true), 8);
    assert.equal(view.getUint32(offset + 8, true), 1);
    assert.equal(view.getUint32(offset + 12, true), 0);
    assert.equal(view.getFloat64(offset + 16, true), 0.4);
    assert.equal(view.getFloat64(offset + 24, true), 0.55);
    assert.equal(view.getFloat64(offset + 32, true), 3.0);
    for (let i = 0; i < 16; i += 1) {
        assert.equal(view.getFloat64(offset + 40 + i * 8, true), cylinderMatrix[i]);
    }
    offset += SUPPORT_PRIMITIVE_RECORD_BYTES;
    assert.equal(view.getUint32(offset, true), 2);
    assert.equal(view.getUint32(offset + 4, true), 8);
    assert.equal(view.getUint32(offset + 8, true), 6);
    assert.equal(view.getFloat64(offset + 16, true), 0.35);
    for (let i = 0; i < 16; i += 1) {
        assert.equal(view.getFloat64(offset + 40 + i * 8, true), sphereMatrix[i]);
    }

    const exotic = new THREE.Group();
    exotic.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
    assert.equal(extractSupportPrimitivesFromGroup(exotic), null, 'box geometry must fall back to soup');

    const multiSegment = new THREE.Group();
    multiSegment.add(new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 2, 8, 2)));
    assert.equal(extractSupportPrimitivesFromGroup(multiSegment), null, 'unsupported cylinder params must fall back');

    const partialSphere = new THREE.Group();
    partialSphere.add(new THREE.Mesh(new THREE.SphereGeometry(0.3, 8, 6, 0, Math.PI)));
    assert.equal(extractSupportPrimitivesFromGroup(partialSphere), null, 'unsupported sphere params must fall back');
});

test('buildSupportPrimitiveDelta sends full on edits/removals and deltas only for additions', () => {
    const entityA = { id: 'a' };
    const entityB = { id: 'b' };
    const entityC = { id: 'c' };
    const bytesA = new Uint8Array(SUPPORT_PRIMITIVE_RECORD_BYTES).fill(1);
    const bytesB = new Uint8Array(SUPPORT_PRIMITIVE_RECORD_BYTES).fill(2);
    const bytesC = new Uint8Array(SUPPORT_PRIMITIVE_RECORD_BYTES).fill(3);
    const chunks = [
        { entity: entityA, signature: 'sig-a', primitives: bytesA, count: 1 },
        { entity: entityB, signature: 'sig-b', primitives: bytesB, count: 1 },
    ];
    const full = buildSupportPrimitiveDelta(chunks, null);
    assert.equal(full.full?.byteLength, 2 * SUPPORT_PRIMITIVE_RECORD_BYTES);
    assert.equal(full.delta, null);

    const unchanged = buildSupportPrimitiveDelta(chunks, full.signatures);
    assert.equal(unchanged.full, null);
    assert.equal(unchanged.delta?.byteLength, 0);

    // A changed existing entity would leave stale geometry in a union-only
    // native mask patch, so it must re-send the full payload.
    const changed = [
        chunks[0],
        { ...chunks[1], signature: 'sig-b2' },
    ];
    const changedResult = buildSupportPrimitiveDelta(changed, full.signatures);
    assert.equal(changedResult.delta, null);
    assert.equal(changedResult.full?.byteLength, 2 * SUPPORT_PRIMITIVE_RECORD_BYTES);

    // A newly added entity is additive, so only its primitives need sending.
    const added = [
        ...chunks,
        { entity: entityC, signature: 'sig-c', primitives: bytesC, count: 1 },
    ];
    const addedResult = buildSupportPrimitiveDelta(added, full.signatures);
    assert.equal(addedResult.full, null);
    assert.equal(addedResult.delta?.byteLength, SUPPORT_PRIMITIVE_RECORD_BYTES);
    assert.deepEqual(Array.from(addedResult.delta ?? []), Array.from(bytesC));

    const removed = buildSupportPrimitiveDelta([chunks[0]], full.signatures);
    assert.equal(removed.full?.byteLength, SUPPORT_PRIMITIVE_RECORD_BYTES);
    assert.equal(removed.delta, null);
});

test('closeResidualSliceIslands closes residual detached island while preserving plan.before', () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();

    try {
        const box = new THREE.BoxGeometry(6, 6, 4);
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

test('closeResidualSliceIslands retains entities placed by preFanResidualSliceIslandsNative', () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();

    try {
        const box = new THREE.BoxGeometry(6, 6, 4);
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
            'slice-prefan-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(basePlan);

        const prefannedIsland = mapResidualToDetectedIsland({
            id: 'rv-prefan',
            source: 'voxel',
            contact: { x: 1, y: 1, z: 10 },
            baseZ: 10,
            areaMm2: 0.03,
            isDetached: true,
        });
        const fallbackIsland = mapResidualToDetectedIsland({
            id: 'rv-fallback',
            source: 'voxel',
            contact: { x: -2, y: -2, z: 10 },
            baseZ: 10,
            areaMm2: 0.03,
            isDetached: true,
        });

        const hostTrunk = Object.values(basePlan.support.trunks)[0];
        assert.ok(hostTrunk, 'expected base trunk');
        const preFannedKnotId = 'slice-close-rv-prefan-knot';
        const preFannedLeafId = 'slice-close-rv-prefan-leaf';
        const preFannedSupport: SupportState = {
            ...basePlan.support,
            knots: {
                ...basePlan.support.knots,
                [preFannedKnotId]: {
                    id: preFannedKnotId,
                    parentShaftId: hostTrunk.segments[0].id,
                    t: 0.7,
                    pos: { x: 2, y: 2, z: 7 },
                },
            },
            leaves: {
                ...basePlan.support.leaves,
                [preFannedLeafId]: {
                    id: preFannedLeafId,
                    typeId: 'leaf',
                    modelId: 'slice-prefan-model',
                    origin: 'island',
                    generatedBy: 'autoSupport',
                    parentKnotId: preFannedKnotId,
                    contactCone: {
                        id: 'cone-prefan',
                        pos: { x: 1, y: 1, z: 10 },
                        normal: { x: 0, y: 0, z: -1 },
                        surfaceNormal: { x: 0, y: 0, z: -1 },
                        profile: {
                            type: 'disk',
                            contactDiameterMm: 0.3,
                            bodyDiameterMm: 0.8,
                            lengthMm: 1.5,
                            penetrationMm: 0.05,
                            diskThicknessMm: 0.1,
                            maxStandoffMm: 1.5,
                            standoffAngleThreshold: Math.PI / 4,
                        },
                    },
                },
            },
        };
        const preFanned: PreFannedResidualClosureData = {
            plan: {
                ...basePlan,
                support: preFannedSupport,
                result: {
                    ...basePlan.result,
                    placed: {
                        ...basePlan.result.placed,
                        leaf: basePlan.result.placed.leaf + 1,
                    },
                    changed: true,
                },
            },
            resolvedClosures: [
                {
                    island: prefannedIsland,
                    resolved: { hit: true, point: { x: 1, y: 1, z: 10 }, normal: { x: 0, y: 0, z: -1 } },
                    keepDiscreteAnchor: false,
                    primaryPos: { x: 1, y: 1, z: 10 },
                },
                {
                    island: fallbackIsland,
                    resolved: { hit: true, point: { x: -2, y: -2, z: 10 }, normal: { x: 0, y: 0, z: -1 } },
                    keepDiscreteAnchor: false,
                    primaryPos: { x: -2, y: -2, z: 10 },
                },
            ],
            results: [
                {
                    ok: true,
                    kind: 'leaf',
                    hostTypeId: 'trunk',
                    hostId: hostTrunk.id,
                    entityId: preFannedLeafId,
                    distMm: 1.4,
                    angleDeg: 25,
                    draft: preFannedSupport,
                },
                { ok: false, reason: 'noHost' },
            ],
            placedHere: 1,
        };

        const closed = closeResidualSliceIslands(
            basePlan,
            [prefannedIsland, fallbackIsland],
            'slice-prefan-model',
            mesh,
            { debugSkipAutoBracing: true },
            undefined,
            preFanned,
        );
        assert.equal(closed.placed, 2);
        assert.equal(closed.unresolved.length, 0);
        assert.ok(
            closed.plan.support.leaves[preFannedLeafId],
            'pre-fanned leaf must remain in the closed support state',
        );
        assert.ok(
            closed.plan.support.knots[preFannedKnotId],
            'pre-fanned knot must remain in the closed support state',
        );
        assert.equal(
            basePlan.support.leaves[preFannedLeafId],
            undefined,
            'original plan.support must not be mutated',
        );
    } finally {
        setSettings(prevSettings);
    }
});

function installVerifyScanner(
    responses: Array<() => unknown>,
    options?: { primitiveUploadFails?: boolean },
): {
    verifyCalls: () => number;
    verifyArgs: () => Array<Record<string, unknown>>;
    primitiveUploads: () => number;
    primitiveUploadedBytes: () => number;
    restore: () => void;
} {
    let verifyCalls = 0;
    let meshSeq = 0;
    let primitiveSeq = 0;
    let primitiveUploads = 0;
    let primitiveUploadedBytes = 0;
    let primitiveUploadFailed = false;
    const verifyArgs: Array<Record<string, unknown>> = [];
    const restore = installFakeWindow({
        dispatchEvent: () => true,
        __TAURI_INTERNALS__: {
            invoke: async (cmd: string, args?: unknown, invokeOptions?: { headers?: Record<string, string> }) => {
                if (cmd === 'mesh_store_open_client') return 0;
                if (cmd === 'mesh_store_put') {
                    if (invokeOptions?.headers?.['x-mesh-kind'] === 'buffer') {
                        if (options?.primitiveUploadFails && !primitiveUploadFailed) {
                            primitiveUploadFailed = true;
                            throw new Error('mesh_store_put(buffer) unavailable');
                        }
                        if (options?.primitiveUploadFails) {
                            // The soup fallback shares the buffer transport command; only the primitive upload fails.
                            return `mesh-${++meshSeq}`;
                        }
                        const bytes = args as Uint8Array;
                        primitiveUploads += 1;
                        primitiveUploadedBytes += bytes.byteLength;
                        return `prim-${++primitiveSeq}`;
                    }
                    return `mesh-${++meshSeq}`;
                }
                if (cmd === 'mesh_store_transform') return {
                    meshId: `mesh-${++meshSeq}`,
                };
                if (cmd === 'mesh_store_bbox') return {
                    min: [-100, -100, 0],
                    max: [100, 100, 100],
                };
                if (cmd === 'mesh_store_drop') return null;
                if (cmd === 'verify_supports_slice_islands_reusable') {
                    verifyArgs.push((args ?? {}) as Record<string, unknown>);
                    const respond = responses[verifyCalls] ?? responses[responses.length - 1];
                    verifyCalls += 1;
                    return respond();
                }
                throw new Error(`Unexpected command ${cmd}`);
            },
        },
    });
    return {
        verifyCalls: () => verifyCalls,
        verifyArgs: () => verifyArgs,
        primitiveUploads: () => primitiveUploads,
        primitiveUploadedBytes: () => primitiveUploadedBytes,
        restore,
    };
}

function makeVerificationPlan(modelId: string, mesh: THREE.Mesh) {
    const baseIsland = mapResidualToDetectedIsland({
        id: `v-base-${modelId}`,
        source: 'voxel',
        contact: { x: 2, y: 2, z: 10 },
        baseZ: 10,
        areaMm2: 0.05,
        isDetached: true,
    });
    const plan = computeAutoSupportPlan(
        [baseIsland],
        modelId,
        { debugSkipAutoBracing: true, stabilizationEnabled: false },
        undefined,
        mesh,
    );
    assert.ok(plan);
    return plan;
}

function makeVerificationMesh() {
    const box = new THREE.BoxGeometry(6, 6, 4);
    box.translate(0, 0, 12);
    box.computeVertexNormals();
    accelerateGeometry(box);
    const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('verifyAndCloseSliceIslands prefers compact primitives and falls back to soup when unavailable', async () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();
    try {
        const modelId = 'slice-verify-primitives-model';
        const mesh = makeVerificationMesh();
        const plan = makeVerificationPlan(modelId, mesh);
        const soup = buildSupportTriangleSoup(plan.support, modelId);
        const scanner = installVerifyScanner([() => []]);
        try {
            const outcome = await verifyAndCloseSliceIslands(plan, modelId, mesh, {
                settingsOverride: { debugSkipAutoBracing: true, stabilizationEnabled: false },
            });
            assert.equal(outcome.verified, true);
            assert.equal(scanner.verifyCalls(), 1);
            assert.ok(scanner.primitiveUploads() >= 1, 'primitive path must upload compact primitives');
            assert.ok(
                scanner.primitiveUploadedBytes() < soup.byteLength,
                `primitive payload ${scanner.primitiveUploadedBytes()}B must be smaller than soup ${soup.byteLength}B`,
            );
            const args = scanner.verifyArgs()[0];
            assert.equal(args.supportMeshId, null);
            assert.ok(typeof args.supportPrimitivesId === 'string');
            assert.equal(args.supportPrimitivesPatchId, undefined);
        } finally {
            scanner.restore();
        }

        const fallbackId = 'slice-verify-primitives-fallback-model';
        const fallbackMesh = makeVerificationMesh();
        const fallbackPlan = makeVerificationPlan(fallbackId, fallbackMesh);
        const fallbackScanner = installVerifyScanner([() => []], { primitiveUploadFails: true });
        try {
            const outcome = await verifyAndCloseSliceIslands(fallbackPlan, fallbackId, fallbackMesh, {
                settingsOverride: { debugSkipAutoBracing: true, stabilizationEnabled: false },
            });
            assert.equal(outcome.verified, true);
            assert.equal(fallbackScanner.verifyCalls(), 1);
            assert.equal(fallbackScanner.primitiveUploads(), 0);
            const args = fallbackScanner.verifyArgs()[0];
            assert.equal(args.supportPrimitivesId, undefined);
            assert.ok(typeof args.supportMeshId === 'string', 'fallback must upload the support soup');
        } finally {
            fallbackScanner.restore();
        }
    } finally {
        setSettings(prevSettings);
    }
});

test('verifyAndCloseSliceIslands reuses a cached verified plan without re-running the scanner', async () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();
    const scanner = installVerifyScanner([() => []]);
    try {
        const box = new THREE.BoxGeometry(6, 6, 4);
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

test('pre-fanned residual closure keeps native placement counts in the returned plan', async () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();

    try {
        const mesh = makeVerificationMesh();
        const plan = makeVerificationPlan('prefan-model', mesh);
        getOrCreateSDFCache(mesh).installNativeQueryContext('prefan-test');
        const residuals = [
            mapResidualToDetectedIsland({
                id: 'rv-a',
                source: 'voxel',
                contact: { x: 0, y: 0, z: 10 },
                baseZ: 10,
                areaMm2: 0.03,
                isDetached: true,
            }),
            mapResidualToDetectedIsland({
                id: 'rv-b',
                source: 'voxel',
                contact: { x: 1, y: 0, z: 10 },
                baseZ: 10,
                areaMm2: 0.03,
                isDetached: true,
            }),
        ];
        let seenCommand = '';
        let seenJobCount = 0;
        const seenOps: string[] = [];
        const invoke = (async <T>(cmd: string, args?: Uint8Array): Promise<T> => {
            seenCommand = cmd;
            const payload = JSON.parse(new TextDecoder().decode(args)) as {
                op: string;
                version: number;
                jobs?: unknown[];
            };
            seenOps.push(payload.op);
            if (payload.op === 'create') {
                return new TextEncoder().encode(JSON.stringify({
                    status: 0,
                    sessionId: 42,
                    version: payload.version,
                })) as unknown as T;
            }
            if (payload.op === 'reset_draft' || payload.op === 'destroy') {
                return new TextEncoder().encode(JSON.stringify({
                    status: 0,
                    version: payload.version,
                })) as unknown as T;
            }
            const jobs = payload.jobs ?? [];
            seenJobCount = jobs.length;
            const body = {
                status: 0,
                version: payload.version,
                results: jobs.map(() => ({
                    ok: true,
                    kind: 'leaf',
                    hostTypeId: 'trunk',
                    hostId: 'host',
                    entityId: 'leaf',
                    distMm: 1,
                    angleDeg: 10,
                })),
                delta: { version: payload.version, ops: [] },
            };
            return new TextEncoder().encode(JSON.stringify(body)) as unknown as T;
        }) as Parameters<typeof preFanResidualSliceIslandsNative>[0];

        const preFanned = await preFanResidualSliceIslandsNative(
            invoke,
            plan,
            residuals,
            'prefan-model',
            mesh,
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
        );
        assert.ok(preFanned, 'native oneshot response should produce pre-fanned closure data');
        assert.equal(seenCommand, 'auto_support_placement_session_raw');
        assert.equal(seenJobCount, 2);
        assert.deepEqual(seenOps, ['fan_place_oneshot']);
        seenOps.length = 0;

        const resident: ResidentResidualClosureSession = { handle: null };
        const firstResident = await preFanResidualSliceIslandsNative(
            invoke,
            plan,
            residuals,
            'prefan-model',
            mesh,
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            resident,
        );
        assert.ok(firstResident);
        assert.equal(resident.handle?.id, 42);
        const secondResident = await preFanResidualSliceIslandsNative(
            invoke,
            plan,
            residuals,
            'prefan-model',
            mesh,
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            resident,
        );
        assert.ok(secondResident);
        assert.deepEqual(seenOps, ['create', 'fan_place_batch', 'reset_draft', 'fan_place_batch']);
        assert.equal(preFanned.plan.result.placed.leaf, plan.result.placed.leaf + 2);

        const closed = closeResidualSliceIslands(
            plan,
            residuals,
            'prefan-model',
            mesh,
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            {},
            preFanned,
        );
        assert.equal(closed.placed, 2);
        assert.equal(closed.plan.result.placed.leaf, plan.result.placed.leaf + 2);
    } finally {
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
        const box = new THREE.BoxGeometry(6, 6, 4);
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
        const primitiveArgs = scanner.verifyArgs();
        assert.equal(primitiveArgs.length, 3);
        const basePrimitivesId = primitiveArgs[0].supportPrimitivesId;
        assert.ok(typeof basePrimitivesId === 'string');
        for (const args of primitiveArgs) {
            assert.equal(args.supportMeshId, null);
            assert.equal(args.supportPrimitivesId, basePrimitivesId);
        }
        assert.ok(
            primitiveArgs.some((args) => typeof args.supportPrimitivesPatchId === 'string'),
            'closure pass must send only the changed support primitives as a patch',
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
        const box = new THREE.BoxGeometry(6, 6, 4);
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
        const box = new THREE.BoxGeometry(6, 6, 4);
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
        const lower = new THREE.BoxGeometry(6, 6, 2);
        lower.translate(0, 0, 9);
        const upper = new THREE.BoxGeometry(6, 6, 2);
        upper.translate(0, 0, 11.35);

        const geom = mergeIndexedPositionOnly([lower, upper]);
        lower.dispose();
        upper.dispose();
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
