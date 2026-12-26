import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '../../../utils/bvh';
import { getSnapshot, resetStore } from '../../state';
import { getSettings, setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import { buildCavityBridge } from '../../SupportTypes/Trunk/useTrunkPlacement';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { buildCavityBridgeNative, probeAngledBridgeNative } from '../nativeCavityBridge';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeShallowGapMesh(): THREE.Mesh {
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
    return mesh;
}

function installMockTransport(
    requests: Array<Record<string, unknown>>,
    respond: (request: Record<string, unknown>) => Record<string, unknown>,
): void {
    setNativeRpcTransport((_command, request) => {
        const parsed = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
        requests.push(parsed);
        return encoder.encode(JSON.stringify(respond(parsed)));
    });
}

const validTwigBridge = {
    kind: 'twig',
    entity: {
        id: 'native-twig-1',
        segments: [],
        contactDiskA: { pos: { x: 0, y: 0, z: 10.35 } },
        contactDiskB: { pos: { x: 0, y: 0, z: 9 } },
    },
    bPos: { x: 0, y: 0, z: 9.0 },
    bNormal: { x: 0, y: 0, z: 1 },
};

test('buildCavityBridgeNative returns result/none/unavailable and callers only fall back on unavailable', () => {
    const prevSettings = getSettings();
    setSettings(createDefaultSettings());
    resetStore();
    initializeBVH();

    const mesh = makeShallowGapMesh();
    const tipPos = { x: 0, y: 0, z: 10.35 };
    const tipNormal = { x: 0, y: 0, z: -1 };
    const requests: Array<Record<string, unknown>> = [];

    try {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        const jsBaseline = buildCavityBridge(tipPos, tipNormal, 'native-cavity-test-model', mesh);
        assert.ok(jsBaseline, 'JS baseline should build across the shallow gap');

        getOrCreateSDFCache(mesh).installNativeQueryContext('native-cavity-test-key');
        setNativeSolverEnabled(true);

        installMockTransport(requests, () => ({
            status: 0,
            result: { bridge: validTwigBridge },
        }));
        const nativeResult = buildCavityBridgeNative(mesh, {
            tipPos,
            tipNormal,
            modelId: 'native-cavity-test-model',
            idSeed: 'native-seed',
        });
        assert.equal(nativeResult.status, 'result');
        assert.equal(nativeResult.result.kind, 'twig');
        assert.equal(nativeResult.result.entity.id, 'native-twig-1');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].op, 'build_cavity_bridge');

        const nativeBuilt = buildCavityBridge(tipPos, tipNormal, 'native-cavity-test-model', mesh);
        assert.ok(nativeBuilt);
        assert.equal(nativeBuilt.kind, 'twig');
        assert.equal(nativeBuilt.entity.id, 'native-twig-1');
        assert.equal(nativeBuilt.supportData.id, 'native-twig-1');

        requests.length = 0;
        installMockTransport(requests, () => ({ status: 0, result: { bridge: null } }));
        const nativeNone = buildCavityBridgeNative(mesh, {
            tipPos,
            tipNormal,
            modelId: 'native-cavity-test-model',
        });
        assert.equal(nativeNone.status, 'none');

        requests.length = 0;
        const noneBuilt = buildCavityBridge(tipPos, tipNormal, 'native-cavity-test-model', mesh);
        assert.equal(noneBuilt, null, 'native none is authoritative and must not rerun JS');
        assert.equal(requests.length, 1, 'only the native request should run on native none');

        requests.length = 0;
        installMockTransport(requests, () => ({ status: 1, error: 'native geometry unavailable' }));
        const nativeUnavailable = buildCavityBridgeNative(mesh, {
            tipPos,
            tipNormal,
            modelId: 'native-cavity-test-model',
        });
        assert.equal(nativeUnavailable.status, 'unavailable');

        const fallbackBuilt = buildCavityBridge(tipPos, tipNormal, 'native-cavity-test-model', mesh);
        assert.ok(fallbackBuilt, 'native unavailable should run the exact JS fallback');
        assert.equal(fallbackBuilt.kind, jsBaseline.kind);

        requests.length = 0;
        installMockTransport(requests, () => ({ status: 0, result: {} }));
        const malformedOutcome = buildCavityBridgeNative(mesh, {
            tipPos,
            tipNormal,
            modelId: 'native-cavity-test-model',
        });
        assert.equal(malformedOutcome.status, 'unavailable', 'missing bridge field is malformed');

        const malformedBuilt = buildCavityBridge(tipPos, tipNormal, 'native-cavity-test-model', mesh);
        assert.ok(malformedBuilt, 'malformed native response should run the JS fallback');
        assert.equal(malformedBuilt.kind, jsBaseline.kind);
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        setSettings(prevSettings);
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('probeAngledBridgeNative distinguishes result, none, unavailable, and malformed responses', () => {
    resetStore();
    initializeBVH();
    const mesh = makeShallowGapMesh();
    const requests: Array<Record<string, unknown>> = [];

    try {
        getOrCreateSDFCache(mesh).installNativeQueryContext('native-probe-test-key');
        setNativeSolverEnabled(true);

        const input = {
            tipPos: { x: 0, y: 0, z: 10.35 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'native-probe-test-model',
            twigRadiusMm: 0.135,
            minSpanMm: 0.35,
            maxSpanMm: 4.5,
            minDropZMm: 0.4,
            maxCantDeg: 45,
            draft: getSnapshot(),
            tipContactDiameterMm: 0.3,
            idSeed: 'probe-seed',
        } as const;

        installMockTransport(requests, () => ({
            status: 0,
            result: { bridge: validTwigBridge },
        }));
        const result = probeAngledBridgeNative(mesh, input);
        assert.equal(result.status, 'result');
        assert.equal(result.result.kind, 'twig');
        assert.deepEqual(result.result.bPos, { x: 0, y: 0, z: 9.0 });
        assert.equal(requests.length, 1);
        assert.equal(requests[0].op, 'probe_angled_bridge');

        installMockTransport(requests, () => ({ status: 0, result: { bridge: null } }));
        assert.equal(probeAngledBridgeNative(mesh, input).status, 'none');

        installMockTransport(requests, () => ({ status: 1, error: 'native geometry unavailable' }));
        assert.equal(probeAngledBridgeNative(mesh, input).status, 'unavailable');

        installMockTransport(requests, () => ({ status: 0, result: {} }));
        assert.equal(probeAngledBridgeNative(mesh, input).status, 'unavailable');

        installMockTransport(requests, () => ({
            status: 0,
            result: { bridge: { kind: 'twig', entity: { id: 'bad' } } },
        }));
        assert.equal(probeAngledBridgeNative(mesh, input).status, 'unavailable');
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        clearSDFCacheForMesh(mesh.uuid);
    }
});
