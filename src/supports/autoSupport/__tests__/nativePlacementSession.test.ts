import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { getOrCreateSDFCache, clearAllSDFCaches } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { createDefaultSettings } from '../../Settings/types';
import { encodeSupportSettingsHex } from '../../Settings/supportSettingsCodec';
import { createEmptySupportCollections } from '../../supportTypeRegistry';
import type { SupportState } from '../../types';
import {
    applyPlacementDelta,
    buildDraftSnapshotDto,
    buildNativeBranch,
    buildNativeLeaf,
    buildNativeTrunk,
    checkConeFrustumClearNative,
    checkGridTrunkCollisionNative,
    checkSurfaceContactValidNative,
    checkTrunkBlockedNative,
    computeThinWallProbeNative,
    createNativePlacementSession,
    destroyNativePlacementSession,
    extractLeafCapAnchorNative,
    generateContactPerturbationsNative,
    isNativePlacementSessionAvailable,
    isSupportBlockedContactNative,
    isUnresolvedTipInsideNative,
    nativeFanPlaceBatch,
    nativeRootMerge,
    nativeValidateAndCullOrphans,
    resolveNativeSurfaceNormalSingle,
    resolveNativeSurfaceNormalsBatch,
    selectGridAttachmentNative,
    syncNativePlacementDraft,
    tryBuildGridLeafNative,
    type PlacementSessionDelta,
    type PlacementSessionHandle,
    type PlacementSessionRootMergeOptions,
    type PlacementSessionSettings,
} from '../nativePlacementSession';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';
import { applySizingOverridesToSettings } from '../parameterSizing';
import { seedTipIndexFromSupportState } from '../placedTipSpatialIndex';
import {
    createOwnedDraft,
    draftAddEntity,
    draftMutationsSince,
    draftRemoveEntity,
    draftReplaceEntity,
    draftVersion,
    isOwnedDraft,
} from '../supportDraft';

function testSessionSettings(): PlacementSessionSettings {
    return {
        shaftDiameterMm: 1,
        tipContactDiameterMm: 0.28,
        tipBodyDiameterMm: 1,
        tipLengthMm: 2.5,
        tipPenetrationMm: 0.05,
        rootsDiameterMm: 2.4,
        rootsDiskHeightMm: 0.4,
        rootsConeHeightMm: 1.2,
        tipConeAngleMode: 'normal',
        tipAdaptiveConeAngleOffsetDeg: 30,
        memberHostShaftRatio: 0.7,
        normalSynthesisMode: 'bisector',
        leafCapOrbit: true,
        leafRimSlackDeg: 0,
        edgeSafeguards: true,
        gridEnabled: false,
        gridMinBranchAngleDeg: 60,
        maxMemberAngleFromVerticalDeg: 45,
        normalSampleRadiusScale: 1,
        normalFlatThresholdDeg: 5,
        normalCreaseThresholdDeg: 0,
        normalDeadbandScale: 1,
        blockedTriangleIndices: [],
    };
}

function emptyState(): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
    };
}

function coneAt(id: string, x: number, y: number, z: number) {
    return {
        id,
        pos: { x, y, z },
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        profile: {
            type: 'disk' as const,
            contactDiameterMm: 0.3,
            bodyDiameterMm: 1,
            lengthMm: 2,
            penetrationMm: 0.05,
        },
    };
}

test('buildDraftSnapshotDto includes kernel fields and omits unrelated entity fields', () => {
    const state = emptyState();
    state.roots = {
        'root-1': {
            id: 'root-1',
            modelId: 'm',
            origin: 'island',
            settingsCodeHex: 'deadbeef',
            transform: {
                pos: { x: 1, y: 2, z: 3 },
                rot: { x: 0, y: 0, z: 0, w: 1 },
                scale: { x: 1, y: 1, z: 1 },
            },
            diameter: 2.4,
            diskHeight: 0.4,
            coneHeight: 1.2,
        } as never,
        'root-min': {
            id: 'root-min',
            modelId: 'm',
            transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diskHeight: 0.5,
            coneHeight: 0.6,
        } as never,
    };
    state.knots = {
        'knot-1': {
            id: 'knot-1',
            parentShaftId: 'seg-1',
            t: 0.5,
            pos: { x: 4, y: 5, z: 6 },
            diameter: 1.1,
            normalizationHint: 'preserve',
        } as never,
        'knot-min': {
            id: 'knot-min',
            parentShaftId: 'seg-1',
            pos: { x: 0, y: 0, z: 1 },
        } as never,
    };
    const anchor = {
        nMean: { x: 0, y: 0, z: -1 },
        baseNormal: { x: 0, y: 0, z: -1 },
        thetaSpreadRad: 0.1,
        rimSlackRad: 0.2,
        thetaCapRad: 0.3,
        coneAngleLimitRad: 0.4,
        isConcave: true,
        downwardTriCount: 3,
        tipPos: { x: 0, y: 0, z: 12.1 },
    };
    const fullCone = {
        id: 'cone-1',
        pos: { x: 0, y: 0, z: 12 },
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        profile: {
            type: 'disk' as const,
            contactDiameterMm: 0.28,
            maxContactDiameterMm: 0.3,
            maxBodyDiameterMm: 1.2,
            maxSafePenetrationMm: 0.08,
            bodyDiameterMm: 1,
            lengthMm: 2.5,
            penetrationMm: 0.05,
            diskThicknessMm: 0.1,
            maxStandoffMm: 0.25,
            standoffAngleThreshold: Math.PI / 4,
            sphereRadiusRatio: 1.5,
        },
        diskLengthOverride: 0.12,
        capAnchor: anchor,
        placementSurface: 'exterior' as const,
        socketJointId: 'j-top',
    };
    const segment = {
        id: 'seg-1',
        type: 'straight' as const,
        diameter: 1.0,
        bottomJoint: { id: 'j-bot', pos: { x: 0, y: 0, z: 1 }, diameter: 1.2 },
        topJoint: { id: 'j-top', pos: { x: 0, y: 0, z: 11 }, diameter: 1.0 },
        tension: 0.5,
    };
    state.trunks = {
        'trunk-1': {
            id: 'trunk-1',
            modelId: 'm',
            origin: 'island',
            generatedBy: 'autoSupport',
            rootId: 'root-1',
            settingsCodeHex: 'ignored',
            segments: [segment],
            contactCone: fullCone,
        } as never,
    };
    state.branches = {
        'branch-1': {
            id: 'branch-1',
            modelId: 'm',
            origin: 'overhang',
            generatedBy: 'autoSupport',
            parentKnotId: 'knot-1',
            segments: [segment],
            contactCone: coneAt('cone-b', 1, 2, 3),
        } as never,
    };
    state.sticks = {
        'stick-1': {
            id: 'stick-1',
            modelId: 'm',
            generatedBy: 'autoSupport',
            segments: [segment],
            contactConeA: coneAt('sa', 0, 0, 1),
            contactConeB: coneAt('sb', 0, 0, 2),
        } as never,
    };
    state.twigs = {
        'twig-1': {
            id: 'twig-1',
            modelId: 'm',
            generatedBy: 'autoSupport',
            segments: [segment],
            contactDiskA: { id: 'da', pos: { x: 0, y: 0, z: 1 }, surfaceNormal: { x: 0, y: 0, z: -1 }, coneAxis: { x: 0, y: 0, z: -1 }, contactDiameterMm: 0.4 },
            contactDiskB: { id: 'db', pos: { x: 0, y: 0, z: 2 }, surfaceNormal: { x: 0, y: 0, z: -1 }, coneAxis: { x: 0, y: 0, z: -1 }, contactDiameterMm: 0.4 },
        } as never,
    };
    state.leaves = {
        'leaf-1': {
            id: 'leaf-1',
            modelId: 'm',
            origin: 'overhang',
            generatedBy: 'autoSupport',
            typeId: 'leaf',
            settingsCodeHex: 'ignored',
            parentKnotId: 'knot-1',
            contactCone: coneAt('cone-l', 2, 3, 4),
        } as never,
    };
    state.braces = {
        'brace-1': {
            id: 'brace-1',
            modelId: 'm',
            startKnotId: 'knot-1',
            endKnotId: 'knot-min',
            profile: { diameter: 0.6 },
            debugSection: 'initial',
            curve: { type: 'bezier', tension: 0.5 },
        } as never,
    };
    state.kickstands = {
        'kick-1': {
            id: 'kick-1',
            modelId: 'm',
            hostKnotId: 'knot-1',
            hostSegmentId: 'seg-1',
            rootId: 'root-1',
            hostMinT: 0.4,
            segments: [segment],
            profile: { bodyDiameterMm: 1, terminalStartDiameterMm: 0.8, terminalEndDiameterMm: 0.8 },
        } as never,
    };

    const dto = buildDraftSnapshotDto(state, 'm');

    const leanDto = buildDraftSnapshotDto(state, 'm', undefined, { omitBraces: true });
    assert.deepEqual(leanDto.braces, []);
    assert.deepEqual(leanDto.kickstands, []);
    assert.deepEqual(leanDto.knots.map((k) => k.id), ['knot-1']);

    assert.deepEqual(dto.roots, [
        { id: 'root-1', modelId: 'm', pos: [1, 2, 3], diskHeight: 0.4, coneHeight: 1.2, diameter: 2.4 },
        { id: 'root-min', modelId: 'm', pos: [0, 0, 0], diskHeight: 0.5, coneHeight: 0.6 },
    ]);
    assert.equal('settingsCodeHex' in dto.roots[0], false);
    assert.equal('origin' in dto.roots[0], false);

    assert.deepEqual(dto.knots, [
        { id: 'knot-1', parentShaftId: 'seg-1', pos: [4, 5, 6], t: 0.5, diameter: 1.1 },
        { id: 'knot-min', parentShaftId: 'seg-1', pos: [0, 0, 1] },
    ]);
    assert.equal('normalizationHint' in dto.knots[0], false);

    assert.equal(dto.hosts.trunk.length, 1);
    const trunk = dto.hosts.trunk[0];
    assert.equal(trunk.typeId, 'trunk');
    assert.equal(trunk.id, 'trunk-1');
    assert.equal(trunk.modelId, 'm');
    assert.equal(trunk.origin, 'island');
    assert.equal(trunk.generatedBy, 'autoSupport');
    assert.equal(trunk.rootId, 'root-1');
    assert.deepEqual(trunk.segments, [{
        id: 'seg-1',
        diameter: 1,
        bottomJoint: { id: 'j-bot', pos: [0, 0, 1], diameter: 1.2 },
        topJoint: { id: 'j-top', pos: [0, 0, 11], diameter: 1 },
    }]);
    assert.equal('type' in trunk.segments[0], false);
    assert.equal(trunk.contactCone?.id, 'cone-1');
    assert.deepEqual(trunk.contactCone?.pos, [0, 0, 12]);
    assert.equal(trunk.contactCone?.diskLengthOverride, 0.12);
    assert.equal(trunk.contactCone?.placementSurface, 'exterior');
    assert.equal(trunk.contactCone?.socketJointId, 'j-top');
    assert.deepEqual(trunk.contactCone?.profile, {
        type: 'disk',
        contactDiameterMm: 0.28,
        maxContactDiameterMm: 0.3,
        maxBodyDiameterMm: 1.2,
        maxSafePenetrationMm: 0.08,
        bodyDiameterMm: 1,
        lengthMm: 2.5,
        penetrationMm: 0.05,
        diskThicknessMm: 0.1,
        maxStandoffMm: 0.25,
        standoffAngleThreshold: Math.PI / 4,
        sphereRadiusRatio: 1.5,
    });
    assert.deepEqual(trunk.contactCone?.capAnchor, {
        nMean: [0, 0, -1],
        baseNormal: [0, 0, -1],
        thetaSpreadRad: 0.1,
        rimSlackRad: 0.2,
        thetaCapRad: 0.3,
        coneAngleLimitRad: 0.4,
        isConcave: true,
        downwardTriCount: 3,
        tipPos: [0, 0, 12.1],
    });

    assert.equal(dto.hosts.branch[0].parentKnotId, 'knot-1');
    assert.equal(dto.hosts.branch[0].contactCone?.id, 'cone-b');
    assert.equal(dto.hosts.stick[0].typeId, 'stick');
    assert.equal(dto.hosts.stick[0].contactCone, undefined);
    assert.equal(dto.hosts.twig[0].typeId, 'twig');
    assert.equal(dto.hosts.twig[0].segments.length, 1);
    assert.equal(dto.hosts.twig[0].contactCone, undefined);

    assert.deepEqual(dto.leaves, [{
        id: 'leaf-1',
        modelId: 'm',
        origin: 'overhang',
        generatedBy: 'autoSupport',
        parentKnotId: 'knot-1',
        contactCone: {
            id: 'cone-l',
            pos: [2, 3, 4],
            normal: [0, 0, -1],
            surfaceNormal: [0, 0, -1],
            profile: {
                type: 'disk',
                contactDiameterMm: 0.3,
                bodyDiameterMm: 1,
                lengthMm: 2,
                penetrationMm: 0.05,
            },
        },
    }]);
    assert.equal('settingsCodeHex' in dto.leaves[0], false);
    assert.equal('typeId' in dto.leaves[0], false);

    assert.deepEqual(dto.braces, [{
        id: 'brace-1',
        modelId: 'm',
        startKnotId: 'knot-1',
        endKnotId: 'knot-min',
        profile: { diameter: 0.6 },
        debugSection: 'initial',
    }]);
    assert.deepEqual(dto.kickstands, [{
        id: 'kick-1',
        modelId: 'm',
        hostKnotId: 'knot-1',
        hostSegmentId: 'seg-1',
        rootId: 'root-1',
        hostMinT: 0.4,
        profile: { bodyDiameterMm: 1, terminalStartDiameterMm: 0.8, terminalEndDiameterMm: 0.8 },
        segments: [{
            id: 'seg-1',
            diameter: 1,
            bottomJoint: { id: 'j-bot', pos: [0, 0, 1], diameter: 1.2 },
            topJoint: { id: 'j-top', pos: [0, 0, 11], diameter: 1 },
        }],
    }]);
});

test('applyPlacementDelta mutates the owned draft and tip index in lockstep', () => {
    const settings = createDefaultSettings();
    const settingsCodec = encodeSupportSettingsHex(applySizingOverridesToSettings(settings, {
        tipContactDiameterMm: 0.4,
        tipBodyDiameterMm: 0.8,
        tipLengthMm: 2.2,
        tipPenetrationMm: 0.05,
    }));

    const source = emptyState();
    source.roots = {
        'r-keep': {
            id: 'r-keep',
            modelId: 'm',
            transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 2.4,
            diskHeight: 0.4,
            coneHeight: 1.2,
        } as never,
    };
    source.trunks = {
        't-keep': {
            id: 't-keep',
            modelId: 'm',
            rootId: 'r-keep',
            generatedBy: 'autoSupport',
            segments: [],
        } as never,
    };
    source.knots = {
        kOld: { id: 'kOld', parentShaftId: 'seg-0', pos: { x: 0, y: 0, z: 5 }, diameter: 1.1 } as never,
    };
    source.leaves = {
        lOld: {
            id: 'lOld',
            modelId: 'm',
            parentKnotId: 'kOld',
            contactCone: coneAt('cOld', 0, 0, 5),
        } as never,
    };
    source.braces = {
        bKeep: {
            id: 'bKeep',
            modelId: 'm',
            startKnotId: 'kOld',
            endKnotId: 'kOld',
            profile: { diameter: 0.6 },
        } as never,
    };

    const draft = createOwnedDraft(source);
    const untouchedTrunks = draft.trunks;
    const untouchedBraces = draft.braces;
    const tipIndex = seedTipIndexFromSupportState(source, 'm', 0.28);
    const startVersion = draftVersion(draft);
    const newKnot = { id: 'kNew', parentShaftId: 'seg-0', t: 0.5, pos: { x: 10, y: 0, z: 10 }, diameter: 1.1 };
    const newLeaf = {
        id: 'lNew',
        modelId: 'm',
        generatedBy: 'autoSupport',
        parentKnotId: 'kNew',
        contactCone: coneAt('cNew', 10, 0, 9),
    };
    const replacedLeaf = {
        ...newLeaf,
        contactCone: coneAt('cNew', 11, 0, 9),
    };
    const newRoot = {
        id: 'r-new',
        modelId: 'm',
        transform: { pos: { x: 3, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2.4,
        diskHeight: 0.4,
        coneHeight: 1.2,
    };
    const delta: PlacementSessionDelta = {
        version: startVersion + 7,
        ops: [
            { kind: 'addPrimitive', collectionKey: 'knots', id: 'kNew', entity: newKnot },
            { kind: 'addEntity', collectionKey: 'leaves', id: 'lNew', typeId: 'leaf', entity: newLeaf },
            {
                kind: 'replaceEntity',
                collectionKey: 'leaves',
                id: 'lNew',
                typeId: 'leaf',
                entity: replacedLeaf,
                settingsOverride: {
                    tipContactDiameterMm: 0.4,
                    tipBodyDiameterMm: 0.8,
                    tipLengthMm: 2.2,
                    tipPenetrationMm: 0.05,
                },
            },
            {
                kind: 'replacePrimitive',
                collectionKey: 'knots',
                id: 'kNew',
                entity: { ...newKnot, pos: { x: 11, y: 0, z: 10 } },
            },
            { kind: 'removeEntity', collectionKey: 'leaves', id: 'lOld', typeId: 'leaf' },
            { kind: 'addPrimitive', collectionKey: 'roots', id: 'r-new', entity: newRoot },
            { kind: 'removePrimitive', collectionKey: 'roots', id: 'r-new' },
        ],
    };

    const next = applyPlacementDelta(draft, delta, tipIndex, 0.28, settings);

    assert.equal(next, draft, 'owned draft is mutated in place');
    assert.equal(next.selectedId, null);
    assert.equal(next.trunks, untouchedTrunks, 'untouched collections keep their identity');
    assert.equal(next.braces, untouchedBraces, 'untouched collections keep their identity');
    assert.ok(next.roots['r-keep']);
    assert.equal(next.roots['r-new'], undefined);
    assert.equal(next.leaves.lOld, undefined);
    assert.equal(next.knots.kNew.pos.x, 11);
    assert.equal(next.leaves.lNew.settingsCodeHex, settingsCodec);
    assert.equal(next.leaves.lNew.contactCone.pos.x, 11);

    assert.equal(draftVersion(next), startVersion + delta.ops.length);
    const log = draftMutationsSince(next, startVersion);
    assert.ok(log, 'mutation log stays continuous');
    assert.deepEqual(log.map((entry) => entry.kind), [
        'addPrimitive',
        'addEntity',
        'replaceEntity',
        'replacePrimitive',
        'removeEntity',
        'addPrimitive',
        'removePrimitive',
    ]);

    const reference = seedTipIndexFromSupportState(next, 'm', 0.28);
    assert.equal(tipIndex.size, reference.size);
    assert.equal(tipIndex.maxTipRadiusMm, reference.maxTipRadiusMm);
    const oldTip = tipIndex.findConflict({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: -1 }, 0.05);
    assert.equal(oldTip, null, 'removed leaf tip is unregistered');
    const newTip = tipIndex.findConflict({ x: 11, y: 0, z: 9 }, { x: 0, y: 0, z: -1 }, 0.05);
    const referenceTip = reference.findConflict({ x: 11, y: 0, z: 9 }, { x: 0, y: 0, z: -1 }, 0.05);
    assert.equal(newTip?.entityId, 'lNew');
    assert.equal(newTip?.entityId, referenceTip?.entityId);
    assert.equal(newTip?.radiusMm, referenceTip?.radiusMm);
});

test('draft sync skips stump mutations and no-op pairs without reset_draft', () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const requests: Array<Record<string, unknown>> = [];
    setNativeSolverEnabled(true);
    setNativeRpcTransport((_command, requestBytes) => {
        const body = JSON.parse(decoder.decode(requestBytes)) as Record<string, unknown>;
        requests.push(body);
        if (body.op === 'sync') {
            return encoder.encode(JSON.stringify({ status: 0, version: body.toVersion }));
        }
        return encoder.encode(JSON.stringify({ status: 2, error: `unexpected op ${String(body.op)}` }));
    });
    try {
        const draft = createOwnedDraft(emptyState());
        const handle: PlacementSessionHandle = { id: 1, version: 0, cacheKey: 'stumps-key' };
        draftAddEntity(draft, 'stump', { id: 's1', modelId: 'm' } as never);
        draftReplaceEntity(draft, 'stump', { id: 's1', modelId: 'm' } as never);
        draftAddEntity(draft, 'leaf', { id: 'l1', modelId: 'm', parentKnotId: 'k1' } as never);
        draftAddEntity(draft, 'stump', { id: 's2', modelId: 'm' } as never);
        draftRemoveEntity(draft, 'stump', 's2');
        assert.equal(draftVersion(draft), 5);

        assert.equal(
            syncNativePlacementDraft(handle, draft, testSessionSettings(), 'm'),
            true,
        );
        assert.equal(requests.length, 1, 'stump sync must not fall back to reset_draft');
        assert.equal(requests[0].op, 'sync');
        assert.equal(requests[0].fromVersion, 0);
        assert.equal(requests[0].toVersion, 5);
        const ops = requests[0].ops as Array<Record<string, unknown>>;
        assert.equal(ops.length, 1, 'only the non-stump leaf mutation streams');
        assert.equal(ops[0].kind, 'addEntity');
        assert.equal(ops[0].collectionKey, 'leaves');
        assert.equal(ops[0].id, 'l1');
        assert.equal(handle.version, 5);

        // A transient add+remove leaf pair is also a no-op streamed by an empty sync.
        draftAddEntity(draft, 'leaf', { id: 'l2', modelId: 'm', parentKnotId: 'k1' } as never);
        draftRemoveEntity(draft, 'leaf', 'l2');
        assert.equal(draftVersion(draft), 7);
        assert.equal(
            syncNativePlacementDraft(handle, draft, testSessionSettings(), 'm'),
            true,
        );
        assert.equal(requests.length, 2);
        assert.equal(requests[1].op, 'sync');
        assert.equal(requests[1].fromVersion, 5);
        assert.equal(requests[1].toVersion, 7);
        assert.deepEqual(requests[1].ops, []);
        assert.equal(handle.version, 7);
        assert.equal(requests.some((request) => request.op === 'reset_draft'), false);
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
    }
});

test('single-item session ops return null while batch and coarse ops stay native', () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const geometry = new THREE.BoxGeometry(2, 2, 2).toNonIndexed();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh).installNativeQueryContext('single-item-quarantine-key');
    const seenOps: string[] = [];
    setNativeSolverEnabled(true);
    setNativeRpcTransport((_command, requestBytes) => {
        const body = JSON.parse(decoder.decode(requestBytes)) as {
            op?: string;
            queries?: unknown[];
            jobs?: unknown[];
        };
        seenOps.push(body.op ?? '');
        if (body.op === 'resolve_normals_batch') {
            return encoder.encode(JSON.stringify({
                status: 0,
                results: (body.queries ?? []).map(() => ({
                    point: [0, 0, 0],
                    normal: [0, 0, -1],
                    hit: true,
                })),
            }));
        }
        if (body.op === 'fan_place_batch') {
            return encoder.encode(JSON.stringify({
                status: 0,
                version: 0,
                results: (body.jobs ?? []).map(() => ({ ok: false, reason: 'noHost' })),
                delta: { version: 0, ops: [] },
            }));
        }
        if (body.op === 'validate_and_cull_orphans') {
            return encoder.encode(JSON.stringify({
                status: 0,
                version: 0,
                orphans: [],
                delta: { version: 0, ops: [] },
            }));
        }
        return encoder.encode(JSON.stringify({ status: 2, error: 'unexpected op' }));
    }, { singleItemOps: false });

    try {
        const settings = testSessionSettings();
        const handle: PlacementSessionHandle = { id: 3, version: 0, cacheKey: 'single-item-quarantine-key' };

        assert.equal(resolveNativeSurfaceNormalSingle(mesh, settings, {
            target: [0, 0, 1],
            normalSynthesisMode: 'raw',
            contactRadiusMm: 0.14,
        }), null);
        assert.equal(checkTrunkBlockedNative(mesh, [{
            start: { x: 0, y: 0, z: 0 },
            end: { x: 0, y: 0, z: 1 },
        }], 1), null);
        assert.equal(checkGridTrunkCollisionNative(mesh, {} as never), null);
        assert.equal(generateContactPerturbationsNative(mesh, {} as never), null);
        assert.equal(isSupportBlockedContactNative(mesh, { x: 0, y: 0, z: 0 }, null, [0]), null);
        assert.equal(isUnresolvedTipInsideNative(mesh, { x: 0, y: 0, z: 0 }, false), null);
        assert.equal(computeThinWallProbeNative(
            mesh,
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: -1 },
            1,
        ), null);
        assert.equal(buildNativeBranch(mesh, {} as never), null);
        assert.equal(extractLeafCapAnchorNative(
            mesh,
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: -1 },
            0.14,
            0,
        ), null);
        assert.equal(selectGridAttachmentNative(mesh, {} as never), null);
        assert.equal(tryBuildGridLeafNative(mesh, {} as never), null);
        assert.equal(buildNativeLeaf(mesh, {} as never), null);
        assert.equal(checkSurfaceContactValidNative(
            mesh,
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: -1 },
        ), null);
        assert.equal(checkConeFrustumClearNative(mesh, {} as never), null);
        assert.equal(buildNativeTrunk(mesh, {} as never), null);
        assert.deepEqual(seenOps, [], 'no single-item op may reach the transport');

        const queries = Array.from({ length: 8 }, () => ({
            target: [0, 0, 1] as [number, number, number],
            normalSynthesisMode: 'raw',
            contactRadiusMm: 0.14,
        }));
        const normals = resolveNativeSurfaceNormalsBatch(mesh, settings, queries);
        assert.equal(normals?.length, 8);
        const fan = nativeFanPlaceBatch(handle, []);
        assert.deepEqual(fan?.results, []);
        const culled = nativeValidateAndCullOrphans(handle, { modelId: 'm' });
        assert.deepEqual(culled?.orphans, []);
        assert.deepEqual(seenOps, [
            'resolve_normals_batch',
            'fan_place_batch',
            'validate_and_cull_orphans',
        ]);
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        clearAllSDFCaches();
        geometry.dispose();
    }
});

test('native placement session client returns null without throwing when the bridge is unavailable', () => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
    clearAllSDFCaches();

    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    const state = emptyState();
    const handle: PlacementSessionHandle = { id: 7, version: -1, cacheKey: 'missing' };
    const settings: PlacementSessionSettings = {
        shaftDiameterMm: 1,
        tipContactDiameterMm: 0.28,
        tipBodyDiameterMm: 1,
        tipLengthMm: 2.5,
        tipPenetrationMm: 0.05,
        rootsDiameterMm: 2.4,
        rootsDiskHeightMm: 0.4,
        rootsConeHeightMm: 1.2,
        tipConeAngleMode: 'normal',
        tipAdaptiveConeAngleOffsetDeg: 30,
        memberHostShaftRatio: 0.7,
        normalSynthesisMode: 'bisector',
        leafCapOrbit: true,
        leafRimSlackDeg: 0,
        edgeSafeguards: true,
        gridEnabled: false,
        gridMinBranchAngleDeg: 60,
        maxMemberAngleFromVerticalDeg: 45,
        normalSampleRadiusScale: 1,
        normalFlatThresholdDeg: 5,
        normalCreaseThresholdDeg: 0,
        normalDeadbandScale: 1,
        blockedTriangleIndices: [],
    };
    const mergeOptions: PlacementSessionRootMergeOptions = {
        maxAngleDeg: 45,
        maxAttachments: 12,
        fanRadiusMm: 8,
        gridHostFanRadiusMm: 2.5,
        gridHostIds: [],
        autoSettingsBand: {
            shaftDiameterMm: 1,
            tipContactDiameterMm: 0.28,
            tipLengthMm: 2.5,
            tipPenetrationMm: 0.05,
            rootDiameterMm: 2.4,
        },
        leafCapOrbit: true,
        leafRimSlackDeg: 0,
        edgeSafeguards: true,
        useTipIndex: true,
    };

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
    };
    try {
        assert.equal(isNativePlacementSessionAvailable(undefined), false);
        assert.equal(isNativePlacementSessionAvailable(mesh), false);
        assert.equal(getOrCreateSDFCache(mesh).getNativeQueryContext(), null);
        assert.doesNotThrow(() => {
            assert.equal(createNativePlacementSession({
                cacheKey: 'missing',
                modelId: 'm',
                settings,
                gridHostIds: [],
                draft: buildDraftSnapshotDto(state, 'm'),
                version: 0,
            }), null);
            assert.equal(syncNativePlacementDraft(handle, state, settings, 'm'), false);
            assert.equal(nativeFanPlaceBatch(handle, []), null);
            assert.equal(nativeRootMerge(handle, mergeOptions), null);
            destroyNativePlacementSession(handle);
            destroyNativePlacementSession(null);
        });
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1, 'failure warns once');
    assert.match(warnings[0], /native placement session request failed/);
});

test('applyPlacementDelta seals unowned input and stays fast on large batches', () => {
    const input = emptyState();
    const ops: PlacementSessionDelta['ops'] = [];
    for (let i = 0; i < 2000; i++) {
        ops.push({
            kind: 'addPrimitive',
            collectionKey: 'knots',
            id: `k-${i}`,
            entity: { id: `k-${i}`, parentShaftId: 's-0', t: 0.5, pos: { x: i, y: 0, z: 1 } },
        });
    }
    for (let i = 0; i < 1000; i++) {
        ops.push({
            kind: 'addEntity',
            typeId: 'brace',
            collectionKey: 'braces',
            id: `b-${i}`,
            entity: {
                id: `b-${i}`,
                modelId: 'm',
                startKnotId: `k-${i}`,
                endKnotId: `k-${i + 1}`,
                diameter: 0.8,
            },
        });
    }
    const delta: PlacementSessionDelta = { version: ops.length, ops };
    const started = performance.now();
    const result = applyPlacementDelta(input, delta, null, 0.28);
    const elapsedMs = performance.now() - started;

    assert.equal(Object.keys(input.knots).length, 0);
    assert.equal(Object.keys(input.braces).length, 0);
    assert.equal(Object.keys(result.knots).length, 2000);
    assert.equal(Object.keys(result.braces).length, 1000);
    assert.equal(isOwnedDraft(result), false);
    assert.ok(elapsedMs < 500, `expected < 500ms, got ${elapsedMs.toFixed(1)}ms`);
});

test('applyPlacementDelta mutates owned draft in place and advances draftVersion', () => {
    const owned = createOwnedDraft(emptyState());
    const delta: PlacementSessionDelta = {
        version: 2,
        ops: [
            {
                kind: 'addPrimitive',
                collectionKey: 'knots',
                id: 'k-0',
                entity: { id: 'k-0', parentShaftId: 's-0', t: 0.5, pos: { x: 0, y: 0, z: 1 } },
            },
            {
                kind: 'addEntity',
                typeId: 'brace',
                collectionKey: 'braces',
                id: 'b-0',
                entity: {
                    id: 'b-0',
                    modelId: 'm',
                    startKnotId: 'k-0',
                    endKnotId: 'k-0',
                    diameter: 0.8,
                },
            },
        ],
    };
    const result = applyPlacementDelta(owned, delta, null, 0.28);

    assert.equal(result, owned);
    assert.equal(isOwnedDraft(result), true);
    assert.equal(draftVersion(result), 2);
});
