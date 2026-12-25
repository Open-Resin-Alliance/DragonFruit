import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as THREE from 'three';

import { clearAllSDFCaches, getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { getSnapshot, resetStore } from '../../state';
import { findMergeAttachmentKnotNative } from '../nativeMergeAttachment';
import { resolveMergeMemberNative } from '../nativeMergeFlow';
import { findMergeHostFullNative, findMergeHostNative } from '../nativeMergeHost';
import { buildMergeMemberNative, type NativeMergeMemberSettings } from '../nativeMergeMember';
import { buildCavityBridgeNative, probeAngledBridgeNative } from '../nativeCavityBridge';
import { solveNativeBranchConePlacement, solveNativeBranchConePlacementBatch } from '../nativeConeSearch';
import {
    preflightPlaceCandidateNative,
    preflightPlaceCandidatesNative,
} from '../nativePlacePreflight';
import { resolveGridHostSearchNative } from '../nativeGridSearch';
import { findTipConflictNative } from '../nativeTipConflict';
import {
    isSingleItemNativeRpcEnabled,
    setNativeRpcTransport,
    setNativeSolverEnabled,
} from '../nativeRpcClient';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SETTINGS: NativeMergeMemberSettings = {
    shaftDiameterMm: 1.0,
    tipContactDiameterMm: 0.28,
    tipLengthMm: 2.5,
    tipPenetrationMm: 0.05,
    rootsDiameterMm: 2.4,
    tipBodyDiameterMm: 1.0,
    tipConeAngleMode: 'normal',
    tipAdaptiveConeAngleOffsetDeg: 30.0,
    leafCapOrbit: false,
    leafRimSlackDeg: 0.0,
    memberMaxAngleFromVerticalDeg: 45.0,
    memberHostShaftRatio: 0.7,
    maxAttachmentsPerTrunk: 12.0,
    blockedTriangleIndices: [],
};

const TIP = { x: 2.0, y: 0.0, z: 10.0 };
const NORMAL = { x: 0.0, y: 0.0, z: -1.0 };

const meshes: THREE.Mesh[] = [];

function warmMesh(cacheKey: string): THREE.Mesh {
    const geometry = new THREE.BoxGeometry(2, 2, 2).toNonIndexed();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh).installNativeQueryContext(cacheKey);
    meshes.push(mesh);
    return mesh;
}

afterEach(() => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
    clearAllSDFCaches();
    while (meshes.length > 0) meshes.pop()!.geometry.dispose();
});

test('single-item sync wrappers return null without calling the native RPC when singleItemOps is disabled', () => {
    resetStore();
    const mesh = warmMesh('quarantine-key');
    let calls = 0;
    setNativeSolverEnabled(true);
    setNativeRpcTransport(() => {
        calls += 1;
        return encoder.encode(JSON.stringify({ status: 0, result: { entry: null } }));
    }, { singleItemOps: false });
    assert.equal(isSingleItemNativeRpcEnabled(), false);

    assert.equal(findMergeHostFullNative({
        sessionId: 1,
        expectedVersion: 2,
        tipPos: TIP,
        modelId: 'm',
        reachMm: 4,
        loadWeight: 0.5,
    }), null);

    assert.equal(findMergeHostNative({
        tipPos: TIP,
        modelId: 'm',
        reachMm: 4,
        loadWeight: 0.5,
        candidates: [{
            hostTypeId: 'trunk',
            hostId: 'trunk-1',
            jointPositions: [{ x: 0, y: 0, z: 8 }],
            maxSpanMm: 3,
        }],
    }), null);

    assert.equal(resolveMergeMemberNative({
        sessionId: 1,
        expectedVersion: 2,
        cacheKey: 'quarantine-key',
        candidateId: 'c1',
        modelId: 'm',
        source: 'voxel',
        tipPos: TIP,
        tipNormal: NORMAL,
        gridHostIds: [],
        reachMm: 4,
        loadWeight: 0.5,
        settings: SETTINGS,
    }), null);

    assert.equal(findMergeAttachmentKnotNative({
        tipPos: TIP,
        modelId: 'm',
        memberMaxAngleFromVerticalDeg: 45,
        segments: [{
            id: 'seg-1',
            start: { x: 0, y: 0, z: 7 },
            end: { x: 0, y: 0, z: 9 },
        }],
    }), null);

    assert.equal(buildMergeMemberNative(mesh, {
        modelId: 'm',
        tipPos: TIP,
        tipNormal: NORMAL,
        host: { hostId: 'trunk-1', attachmentCount: 0 },
        knot: { pos: { x: 0, y: 0, z: 8 } },
        settings: SETTINGS,
    }), null);

    assert.equal(findTipConflictNative({
        pos: TIP,
        normal: NORMAL,
        radiusMm: 0.1,
        entries: [{
            id: 'tip-1',
            kind: 'leaf',
            pos: TIP,
            normal: NORMAL,
            radiusMm: 0.2,
        }],
    }), null);

    assert.deepEqual(buildCavityBridgeNative(mesh, {
        tipPos: TIP,
        tipNormal: NORMAL,
        modelId: 'm',
    }), { status: 'unavailable' });

    assert.deepEqual(probeAngledBridgeNative(mesh, {
        tipPos: TIP,
        tipNormal: NORMAL,
        modelId: 'm',
        twigRadiusMm: 0.14,
        draft: getSnapshot(),
        tipContactDiameterMm: 0.3,
    }), { status: 'unavailable' });

    assert.equal(preflightPlaceCandidateNative(mesh, {
        modelId: 'm',
        candidate: {
            tipPos: { x: 0, y: 0, z: 0 },
            tipNormal: { x: 0, y: 0, z: -1 },
            source: 'overhang',
        },
        preResolved: false,
    }), null);

    assert.equal(resolveGridHostSearchNative(mesh, {
        hosts: [{
            hostTypeId: 'trunk',
            hostId: 'trunk-1',
            hostEntity: {},
            hostRootPos: { x: 0, y: 0, z: 0 },
        }],
        spacingMm: 1,
        nodeKey: 'n1',
        tipPos: TIP,
        tipNormal: NORMAL,
        modelId: 'm',
        minAngleDeg: 45,
        attachStepMm: 0.5,
        settings: {
            shaftDiameterMm: 1,
            shaftMaxAngleDeg: 45,
            memberHostShaftRatio: 0.7,
            tipContactDiameterMm: 0.28,
            tipBodyDiameterMm: 1,
            tipLengthMm: 2.5,
            tipPenetrationMm: 0.05,
            tipConeAngleMode: 'normal',
            tipAdaptiveConeAngleOffsetDeg: 30,
            rootsDiskHeightMm: 0.5,
            rootsConeHeightMm: 1.5,
        },
    }), null);

    assert.equal(solveNativeBranchConePlacement({
        tipPos: TIP,
        tipNormal: NORMAL,
        effectiveConeAxis: NORMAL,
        tipProfile: {
            type: 'sphere',
            sphereRadiusRatio: 1,
            contactDiameterMm: 0.3,
            bodyDiameterMm: 1.0,
            lengthMm: 2.5,
            penetrationMm: 0.1,
        },
        mesh,
        edgeSafeguards: false,
        manual: false,
    }), null);

    assert.equal(calls, 0, 'no sync native RPC should be issued while single-item ops are disabled');
});

test('batch preflight and batch cone search still use native when singleItemOps is disabled', () => {
    resetStore();
    const mesh = warmMesh('batch-key');
    const commands: string[] = [];
    setNativeSolverEnabled(true);
    setNativeRpcTransport((command, request) => {
        commands.push(command);
        if (command === 'auto_support_placement_session_raw') {
            const body = JSON.parse(decoder.decode(request)) as { op?: string; candidates?: unknown[] };
            if (body.op === 'preflight_place_candidates_batch') {
                return encoder.encode(JSON.stringify({
                    status: 0,
                    results: (body.candidates ?? []).map(() => ({
                        tipPos: { x: 0, y: 0, z: 0 },
                        tipNormal: { x: 0, y: 0, z: -1 },
                        hit: true,
                        preResolved: false,
                        keepDiscreteAnchor: false,
                        capApplied: false,
                        blockedContact: false,
                        unresolvedInsideMesh: false,
                    })),
                }));
            }
            return null;
        }
        if (command === 'auto_support_branch_cone_raw') {
            const response = new Uint8Array(8 + 120);
            const rv = new DataView(response.buffer);
            rv.setUint32(0, 0, true);
            rv.setUint32(4, 1, true);
            rv.setUint32(8, 0, true);
            const values = [
                1, 2, 3,
                0, 0, -1,
                0, 0, -1,
                1, 1, 1,
                2.5,
                0,
            ];
            for (let i = 0; i < values.length; i += 1) {
                rv.setFloat64(16 + i * 8, values[i], true);
            }
            return response;
        }
        return null;
    }, { singleItemOps: false });

    const preflightBatch = preflightPlaceCandidatesNative(mesh, {
        modelId: 'm',
        items: [{
            candidate: {
                tipPos: { x: 0, y: 0, z: 0 },
                tipNormal: { x: 0, y: 0, z: -1 },
                source: 'overhang',
            },
            preResolved: false,
        }],
        autoSettings: { sizeScale: 1 },
        synthesisOptions: { mode: 'raw', contactRadiusMm: 0.14 },
    });
    assert.ok(preflightBatch);
    assert.equal(preflightBatch.length, 1);
    assert.equal(preflightBatch[0].hit, true);

    const coneBatch = solveNativeBranchConePlacementBatch(mesh, [{
        tipPos: { x: 1, y: 2, z: 3 },
        tipNormal: { x: 0, y: 0, z: -1 },
        effectiveConeAxis: { x: 0, y: 0, z: -1 },
        tipProfile: {
            type: 'sphere',
            sphereRadiusRatio: 1,
            contactDiameterMm: 0.3,
            bodyDiameterMm: 1.0,
            lengthMm: 2.5,
            penetrationMm: 0.1,
        },
        manual: false,
    }]);
    assert.ok(coneBatch);
    assert.equal(coneBatch.length, 1);
    assert.equal(coneBatch[0].lengthMm, 2.5);
    assert.deepEqual(commands, [
        'auto_support_placement_session_raw',
        'auto_support_branch_cone_raw',
    ]);
});
