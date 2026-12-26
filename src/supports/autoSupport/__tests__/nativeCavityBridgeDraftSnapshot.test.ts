import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '../../../utils/bvh';
import { resetStore } from '../../state';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import type { SupportState } from '../../types';
import { buildDraftSnapshotDto, type PlacementSessionDraft } from '../nativePlacementSession';
import { buildAngledProbeDraftSnapshot, probeAngledBridgeNative } from '../nativeCavityBridge';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeState(collections: Record<string, Record<string, unknown>>): SupportState {
    return {
        roots: {},
        knots: {},
        trunks: {},
        branches: {},
        leaves: {},
        twigs: {},
        sticks: {},
        braces: {},
        stumps: {},
        kickstands: {},
        ...collections,
        selectedId: null,
        hoveredId: null,
    } as unknown as SupportState;
}

function segment(
    id: string,
    diameter: number,
    bottom: [number, number, number] | null,
    top: [number, number, number] | null,
): Record<string, unknown> {
    return {
        id,
        diameter,
        ...(bottom ? { bottomJoint: { id: `${id}:bottom`, pos: bottom, diameter } } : {}),
        ...(top ? { topJoint: { id: `${id}:top`, pos: top, diameter } } : {}),
    };
}

function contactCone(pos: [number, number, number], body = 0.3, contact = 0.3): Record<string, unknown> {
    return {
        id: `${pos.join('-')}:cone`,
        pos,
        normal: [1, 0, 0],
        capAnchor: { nMean: [1, 0, 0], tipPos: pos },
        profile: {
            bodyDiameterMm: body,
            contactDiameterMm: contact,
            lengthMm: 1,
            penetrationMm: 0.1,
        },
    };
}

function syntheticDraft(): SupportState {
    return makeState({
        roots: {
            'root-near': {
                id: 'root-near',
                modelId: 'm',
                transform: { pos: [0.6, 0, -2] },
                diskHeight: 0.2,
                coneHeight: 0.3,
            },
            'root-far': {
                id: 'root-far',
                modelId: 'm',
                transform: { pos: [50, 0, -2] },
                diskHeight: 0.2,
                coneHeight: 0.3,
            },
        },
        knots: {
            'knot-near-1': {
                id: 'knot-near-1',
                parentShaftId: 'T1:segment',
                pos: [0.4, 0, 0.5],
            },
            'knot-near-2': {
                id: 'knot-near-2',
                parentShaftId: 'T1:segment',
                pos: [0.4, 0, 1.5],
            },
            'knot-far': {
                id: 'knot-far',
                parentShaftId: 'T-far:segment',
                pos: [50, 0, 0],
            },
            'knot-other-far': {
                id: 'knot-other-far',
                parentShaftId: 'T-far:segment',
                pos: [60, 0, 0],
            },
            'knot-unused': {
                id: 'knot-unused',
                parentShaftId: 'T-unused:segment',
                pos: [0.1, 0, 0.1],
            },
        },
        trunks: {
            'trunk-near': {
                id: 'trunk-near',
                modelId: 'm',
                rootId: 'root-near',
                origin: 'island',
                segments: [segment('T1:segment', 0.2, [0.6, 0, -1], [0.6, 0, 2.5])],
                contactCone: contactCone([0.6, 0, 0.75], 0.2, 0.2),
            },
            // Bounds min x = 5.2 - 0.5 = 4.7 <= window max 4.731: kept.
            'trunk-edge-in': {
                id: 'trunk-edge-in',
                modelId: 'm',
                segments: [segment('edge-in:segment', 1.0, [5.2, 0, 2], [5.2, 0, 2.2])],
            },
            // Bounds min x = 5.3 - 0.5 = 4.8 > window max 4.731: dropped.
            'trunk-edge-out': {
                id: 'trunk-edge-out',
                modelId: 'm',
                segments: [segment('edge-out:segment', 1.0, [5.3, 0, 2], [5.3, 0, 2.2])],
            },
            'trunk-far': {
                id: 'trunk-far',
                modelId: 'm',
                rootId: 'root-far',
                segments: [segment('T-far:segment', 0.2, [50, 0, -1], [50, 0, 2.5])],
                contactCone: contactCone([50, 0, 0.75], 0.2, 0.2),
            },
        },
        branches: {
            'branch-near': {
                id: 'branch-near',
                modelId: 'm',
                parentKnotId: 'knot-near-1',
                segments: [segment('B-near:segment', 0.9, [0.4, 0, 0.6], [0.4, 0, 1.4])],
                contactCone: contactCone([0.4, 0, 1.8], 1.0, 0.3),
            },
            'branch-far': {
                id: 'branch-far',
                modelId: 'm',
                parentKnotId: 'knot-other-far',
                segments: [segment('B-far:segment', 0.9, [60, 0, 0.6], [60, 0, 1.4])],
            },
        },
        leaves: {
            // Tip is local while its parent knot is far; the record spans both,
            // so the leaf and its far parent knot must both be kept.
            'leaf-near-far-parent': {
                id: 'leaf-near-far-parent',
                modelId: 'm',
                origin: 'island',
                parentKnotId: 'knot-far',
                contactCone: contactCone([0.5, 0, 1.5], 0.8, 0.28),
            },
            'leaf-far': {
                id: 'leaf-far',
                modelId: 'm',
                parentKnotId: 'knot-other-far',
                contactCone: contactCone([60, 0, 1], 0.8, 0.28),
            },
        },
        braces: {
            'brace-near': {
                id: 'brace-near',
                modelId: 'm',
                startKnotId: 'knot-near-1',
                endKnotId: 'knot-near-2',
                profile: { diameter: 0.9 },
            },
            'brace-far': {
                id: 'brace-far',
                modelId: 'm',
                startKnotId: 'knot-far',
                endKnotId: 'knot-other-far',
                profile: { diameter: 0.9 },
            },
        },
        twigs: {
            'twig-near': {
                id: 'twig-near',
                modelId: 'm',
                segments: [segment('W-near:segment', 0.2, [0.5, 0, 0.5], [0.5, 0, 1.5])],
                contactDiskA: { pos: [0.5, 0, 0.5] },
                contactDiskB: { pos: [0.5, 0, 1.5] },
            },
            'twig-far': {
                id: 'twig-far',
                modelId: 'm',
                segments: [segment('W-far:segment', 0.2, [50, 0, 0.5], [50, 0, 1.5])],
            },
        },
        sticks: {
            'stick-near': {
                id: 'stick-near',
                modelId: 'm',
                segments: [
                    segment('S-near:0', 1.0, [0.5, 0, 0.5], [0.5, 0, 1.0]),
                    segment('S-near:1', 1.0, [0.5, 0, 1.0], [0.5, 0, 1.5]),
                ],
            },
            'stick-far': {
                id: 'stick-far',
                modelId: 'm',
                segments: [segment('S-far:0', 1.0, [50, 0, 0.5], [50, 0, 1.5])],
            },
        },
        kickstands: {
            'kickstand-near': {
                id: 'kickstand-near',
                modelId: 'm',
                hostKnotId: 'knot-near-1',
                segments: [segment('K-near:0', 1.0, [0.3, 0, 0.5], [0.3, 0, 1.5])],
            },
        },
    });
}

test('buildAngledProbeDraftSnapshot keeps only local taper obstacles and referenced knots/roots', () => {
    const state = syntheticDraft();
    const tipPos = { x: 0, y: 0, z: 2 };
    const filtered = buildAngledProbeDraftSnapshot(state, tipPos, 0.18, 4.5, 'm');
    const full = buildDraftSnapshotDto(state, 'm');

    assert.deepEqual(filtered.hosts.trunk.map((host) => host.id), ['trunk-near', 'trunk-edge-in']);
    assert.deepEqual(filtered.hosts.branch.map((host) => host.id), ['branch-near']);
    assert.deepEqual(filtered.hosts.twig.map((host) => host.id), ['twig-near']);
    assert.deepEqual(filtered.hosts.stick.map((host) => host.id), ['stick-near']);
    assert.deepEqual(filtered.leaves.map((leaf) => leaf.id), ['leaf-near-far-parent']);
    assert.deepEqual(filtered.braces.map((brace) => brace.id), ['brace-near']);
    assert.deepEqual(filtered.kickstands, [], 'kickstands are not read by the probe');

    const knotIds = new Set(filtered.knots.map((knot) => knot.id));
    assert.deepEqual(
        knotIds,
        new Set(['knot-near-1', 'knot-near-2', 'knot-far']),
        'referenced knots are kept even when far; unused knots are dropped',
    );
    assert.deepEqual(filtered.roots.map((root) => root.id), ['root-near']);

    // Kept entities are trimmed to the fields the probe crossing check uses.
    const nearLeaf = filtered.leaves[0];
    assert.equal(nearLeaf.modelId, '');
    assert.equal(nearLeaf.origin, undefined);
    assert.deepEqual(nearLeaf.contactCone.profile, {
        contactDiameterMm: 0.28,
        bodyDiameterMm: 0.8,
        lengthMm: 0,
        penetrationMm: 0,
    });
    const nearTrunk = filtered.hosts.trunk[0];
    assert.equal(nearTrunk.modelId, undefined);
    assert.equal(nearTrunk.origin, undefined);
    assert.equal(nearTrunk.contactCone?.capAnchor, undefined);
    assert.equal(nearTrunk.segments[0].id, '');
    assert.equal(nearTrunk.segments[0].diameter, 0.2);

    assert.ok(
        JSON.stringify(filtered).length < JSON.stringify(full).length,
        'filtered payload must be smaller than the full draft',
    );
});

test('buildAngledProbeDraftSnapshot handles empty draft and default window boundaries', () => {
    const empty = makeState({});
    const tipPos = { x: 0, y: 0, z: 2 };
    const filtered = buildAngledProbeDraftSnapshot(empty, tipPos, 0.18, 4.5, 'm');
    assert.deepEqual(filtered, {
        roots: [],
        knots: [],
        hosts: { trunk: [], branch: [], stick: [], twig: [] },
        leaves: [],
        braces: [],
        kickstands: [],
    });

    // Segment bounds within the z window but outside x: dropped when maxSpan shrinks.
    const state = makeState({
        trunks: {
            local: {
                id: 'local',
                modelId: 'm',
                segments: [segment('local:segment', 1.0, [2.0, 0, 2], [2.0, 0, 2.2])],
            },
        },
    });
    assert.equal(buildAngledProbeDraftSnapshot(state, tipPos, 0.18, 4.5, 'm').hosts.trunk.length, 1);
    assert.equal(buildAngledProbeDraftSnapshot(state, tipPos, 0.18, 1.0, 'm').hosts.trunk.length, 0);
});

function makeShallowGapMesh(): THREE.Mesh {
    const lower = new THREE.BoxGeometry(2, 2, 2).toNonIndexed();
    lower.translate(0, 0, 9);
    const upper = new THREE.BoxGeometry(2, 2, 2).toNonIndexed();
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

test('probeAngledBridgeNative sends the bounded draft and falls back to full for non-finite spans', () => {
    resetStore();
    initializeBVH();
    const mesh = makeShallowGapMesh();
    const state = syntheticDraft();
    const requestedDrafts: PlacementSessionDraft[] = [];

    setNativeRpcTransport((_command, request) => {
        const parsed = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
        requestedDrafts.push(parsed.draft as PlacementSessionDraft);
        return encoder.encode(JSON.stringify({ status: 0, result: { bridge: validTwigBridge } }));
    });

    try {
        getOrCreateSDFCache(mesh).installNativeQueryContext('native-probe-draft-key');
        setNativeSolverEnabled(true);

        const baseInput = {
            tipPos: { x: 0, y: 0, z: 2 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'm',
            twigRadiusMm: 0.18,
            minSpanMm: 0.35,
            maxSpanMm: 4.5,
            draft: state,
            tipContactDiameterMm: 0.3,
            idSeed: 'probe-draft-seed',
        } as const;
        const bounded = probeAngledBridgeNative(mesh, baseInput);
        assert.equal(bounded.status, 'result');
        assert.deepEqual(
            requestedDrafts[0].hosts.trunk.map((host) => host.id),
            ['trunk-near', 'trunk-edge-in'],
        );
        assert.deepEqual(requestedDrafts[0].leaves.map((leaf) => leaf.id), ['leaf-near-far-parent']);

        const fallbackInput = {
            ...baseInput,
            maxSpanMm: Number.POSITIVE_INFINITY,
        };
        const fallback = probeAngledBridgeNative(mesh, fallbackInput);
        assert.equal(fallback.status, 'result');
        assert.deepEqual(requestedDrafts[1], buildDraftSnapshotDto(state, 'm'));
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        clearSDFCacheForMesh(mesh.uuid);
    }
});
