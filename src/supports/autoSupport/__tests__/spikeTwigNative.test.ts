import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { getOrCreateSDFCache, clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';
import { PlacedTipSpatialIndex } from '../placedTipSpatialIndex';
import { classifyAndRouteSpikeTwig } from '../spikeTwigRouter';
import { getSnapshot, resetStore } from '../../state';
import type { CandidatePoint } from '../types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeSpikeMesh(): THREE.Mesh {
    const segments = 12;
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const topRing: Array<[number, number, number]> = [];
    for (let i = 0; i < segments; i++) {
        const ang = (i / segments) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        topRing.push([c * 0.65, s * 0.65, 13.8]);
    }
    const topCenter: [number, number, number] = [0, 0, 13.8];
    const botCenter: [number, number, number] = [0, 0, 12.0];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        pushTri(topCenter, topRing[i], topRing[next]);
        pushTri(botCenter, topRing[next], topRing[i]);
    }
    const cone = new THREE.BufferGeometry();
    cone.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));

    const geometries = [
        cone,
        new THREE.BoxGeometry(2.0, 2.0, 2.0).translate(0, 0, 14.6),
        new THREE.BoxGeometry(2.0, 2.5, 2.0).translate(-0.6, 0, 8.0),
    ];
    initializeBVH();
    const normalized = geometries.map((g) => {
        const nonIdx = g.index ? g.toNonIndexed() : g;
        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', nonIdx.getAttribute('position'));
        return posOnly;
    });
    const merged: number[] = [];
    for (const g of normalized) {
        merged.push(...Array.from(g.getAttribute('position').array as ArrayLike<number>));
    }
    const soup = new THREE.BufferGeometry();
    soup.setAttribute('position', new THREE.Float32BufferAttribute(merged, 3));
    soup.computeVertexNormals();
    accelerateGeometry(soup);
    const mesh = new THREE.Mesh(soup);
    mesh.updateMatrixWorld(true);
    return mesh;
}

function spikeCandidate(): CandidatePoint {
    return {
        id: 'spike-native-test',
        modelId: 'spike-native-model',
        tipPos: { x: 0, y: 0, z: 12.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        source: 'minima',
        islandAreaMm2: 0.05,
        zHeight: 12.0,
        priority: 200,
    };
}

test('spike G4 routes through native probe and falls back to the exact JS result', () => {
    resetStore();
    const mesh = makeSpikeMesh();
    const sdf = getOrCreateSDFCache(mesh);
    const candidate = spikeCandidate();
    const draft = getSnapshot();
    const tipIndex = new PlacedTipSpatialIndex();
    tipIndex.insert({
        id: 'tip-nearby',
        entityId: 'entity-nearby',
        kind: 'twig',
        pos: { x: 1.2, y: 0.4, z: 9.4 },
        normal: { x: 0, y: 0, z: 1 },
        radiusMm: 0.18,
    });
    const ctx = {
        mesh,
        sdf,
        draft,
        tipIndex,
        defaultTipDiameterMm: 0.30,
        stickVsTwigCutoffMm: 4.0,
    };

    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
    const jsBaseline = classifyAndRouteSpikeTwig(candidate, ctx);
    assert.equal(jsBaseline.kind, 'twig', 'synthetic spike should pass G1-G4 in JS');

    const requests: Array<Record<string, unknown>> = [];
    sdf.installNativeQueryContext('spike-native-test-key');
    setNativeRpcTransport((command, request) => {
        assert.equal(command, 'auto_support_placement_session_raw');
        const parsed = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
        requests.push(parsed);
        if (parsed.op !== 'probe_angled_bridge') {
            return encoder.encode(JSON.stringify({ status: 1, error: 'unexpected op' }));
        }
        return encoder.encode(JSON.stringify({
            status: 0,
            result: {
                bridge: {
                    kind: 'twig',
                    entity: {
                        id: 'native-twig-1',
                        segments: [],
                        contactDiskA: { pos: { x: 0, y: 0, z: 12 } },
                        contactDiskB: { pos: { x: -0.5, y: 0, z: 9 } },
                    },
                    bPos: { x: -0.5, y: 0, z: 9.0 },
                    bNormal: { x: 0, y: 0, z: 1 },
                },
            },
        }));
    });
    setNativeSolverEnabled(true);
    try {
        const nativeRoute = classifyAndRouteSpikeTwig(candidate, ctx);
        assert.equal(requests.length, 1, 'one native angled-probe request expected');
        const req = requests[0];
        assert.equal(req.op, 'probe_angled_bridge');
        assert.equal(req.cacheKey, 'spike-native-test-key');
        assert.equal(req.modelId, 'spike-native-model');
        assert.equal(req.twigRadiusMm, jsBaseline.tipDiameterMm * 0.9 * 0.5);
        assert.equal(req.minSpanMm, 0.8);
        assert.equal(req.maxSpanMm, 4.0);
        assert.equal(req.minDropZMm, 0.5);
        assert.equal(req.maxCantDeg, 45);
        assert.equal(req.requireInteriorBacking, true);
        assert.equal(req.tipContactDiameterMm, jsBaseline.tipDiameterMm);
        assert.equal(req.origin, 'spike');
        assert.deepEqual(req.tipPos, [0, 0, 12]);
        assert.deepEqual(
            req.tipNormal,
            [jsBaseline.axisNormal.x, jsBaseline.axisNormal.y, jsBaseline.axisNormal.z],
        );
        assert.ok(Array.isArray(req.tipEntries) && req.tipEntries.length === 1, 'nearby tip snapshot forwarded');
        assert.equal((req.tipEntries as Array<Record<string, unknown>>)[0].id, 'tip-nearby');
        assert.ok(req.draft && typeof req.draft === 'object', 'draft snapshot forwarded');

        assert.equal(nativeRoute.kind, 'twig');
        assert.equal(nativeRoute.tipDiameterMm, jsBaseline.tipDiameterMm);
        assert.deepEqual(nativeRoute.axisNormal, jsBaseline.axisNormal);
        assert.deepEqual(nativeRoute.bridge.bPos, { x: -0.5, y: 0, z: 9.0 });
        assert.deepEqual(nativeRoute.bridge.bNormal, { x: 0, y: 0, z: 1 });
        const expectedSpan = Math.hypot(0.5, 0, 3.0);
        assert.ok(Math.abs(nativeRoute.bridge.spanMm - expectedSpan) < 1e-12);
        assert.ok(
            Math.abs(nativeRoute.bridge.cantDeg - Math.acos(3.0 / expectedSpan) * (180 / Math.PI)) < 1e-12,
        );

        requests.length = 0;
        setNativeRpcTransport((_command, request) => {
            const parsed = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
            requests.push(parsed);
            if (parsed.op === 'probe_angled_bridge') {
                return encoder.encode(JSON.stringify({
                    status: 0,
                    result: { bridge: null },
                }));
            }
            return encoder.encode(JSON.stringify({ status: 0, result: { entry: null } }));
        });
        const noneRoute = classifyAndRouteSpikeTwig(candidate, ctx);
        assert.equal(
            requests.filter((r) => r.op === 'probe_angled_bridge').length,
            1,
            'native none should not rerun the JS probe',
        );
        assert.deepEqual(noneRoute, {
            kind: 'spike_open_fallback',
            failedGate: 'G4',
            tipDiameterMm: jsBaseline.tipDiameterMm,
        });

        requests.length = 0;
        setNativeRpcTransport((_command, request) => {
            const parsed = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
            requests.push(parsed);
            if (parsed.op === 'probe_angled_bridge') {
                return encoder.encode(JSON.stringify({ status: 1, error: 'native geometry unavailable' }));
            }
            return encoder.encode(JSON.stringify({ status: 0, result: { entry: null } }));
        });
        const unavailableRoute = classifyAndRouteSpikeTwig(candidate, ctx);
        assert.equal(
            requests.filter((r) => r.op === 'probe_angled_bridge').length,
            1,
            'native unavailable should run the JS fallback probe once',
        );
        assert.deepEqual(unavailableRoute, jsBaseline);

        requests.length = 0;
        setNativeRpcTransport((_command, request) => {
            const parsed = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
            requests.push(parsed);
            if (parsed.op === 'probe_angled_bridge') {
                return encoder.encode(JSON.stringify({ status: 0, result: {} }));
            }
            return encoder.encode(JSON.stringify({ status: 0, result: { entry: null } }));
        });
        const malformedRoute = classifyAndRouteSpikeTwig(candidate, ctx);
        assert.equal(
            requests.filter((r) => r.op === 'probe_angled_bridge').length,
            1,
            'malformed native response should run the JS fallback probe once',
        );
        assert.deepEqual(malformedRoute, jsBaseline);
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        clearSDFCacheForMesh(mesh.uuid);
    }
});
