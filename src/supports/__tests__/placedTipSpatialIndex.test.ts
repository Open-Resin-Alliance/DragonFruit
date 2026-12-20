import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { clearHistory } from '../../history/historyStore';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { createDefaultSettings } from '../Settings/types';
import { getSettings, setSettings } from '../Settings/state';
import { resetKickstandsInState, resetStore } from '../state';
import { setModelMesh } from '../autoSupport/meshStore';
import { createOwnedDraft } from '../autoSupport/supportDraft';
import {
    CELL_SIZE_MM,
    PlacedTipSpatialIndex,
    canSupersedeOverhangLeaf,
    hasEntityDependentsOrBraces,
    isKnotReferenced,
    registerEntityTips,
    removeLeafAndUnusedKnot,
    seedTipIndexFromSupportState,
    unregisterEntityTips,
} from '../autoSupport/placedTipSpatialIndex';
import {
    collectFanShaftPoints,
    computeAutoSupportPlan,
    fanLeafToHost,
    mergeNearbyTrunkRoots,
    MID_SHAFT_MERGE_DISTANCE_MM,
} from '../autoSupport/autoPlace';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { SupportState } from '../types';

function makeCone(id: string, x: number, y: number, z: number, contactDia = 0.28, normal = { x: 0, y: 0, z: -1 }) {
    return {
        id,
        pos: { x, y, z },
        normal,
        surfaceNormal: normal,
        profile: { type: 'disk' as const, contactDiameterMm: contactDia, bodyDiameterMm: 1, lengthMm: 2, penetrationMm: 0 },
    };
}

function makeTrunk(id: string, x: number, y: number, tipZ: number, contactDia = 0.28) {
    return {
        id,
        modelId: 'm',
        origin: 'island' as const,
        rootId: `r-${id}`,
        segments: [{
            id: `seg-${id}`,
            diameter: 1,
            bottomJoint: { id: `jb-${id}`, pos: { x, y, z: 1 }, diameter: 1 },
            topJoint: { id: `jt-${id}`, pos: { x, y, z: tipZ - 2 }, diameter: 1 },
        }],
        contactCone: makeCone(`c-${id}`, x, y, tipZ, contactDia),
    };
}

function baseSupportState(): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
    } as unknown as SupportState;
}

test('S1b: spatial hash grid (0.5mm cells) detects coplanar conflicts across cell boundaries via maxRadiusMm cellSpan', () => {
    assert.equal(CELL_SIZE_MM, 0.5);
    const index = new PlacedTipSpatialIndex();
    index.insert({
        id: 't1',
        entityId: 'e1',
        kind: 'trunk',
        pos: { x: 0.49, y: 0.49, z: 10 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 1.2,
    });

    // Across multiple 0.5mm cells: d_tan = 1.91 < max(0.24, 1.10 * (1.2 + 0.8)) = 2.20
    const hit = index.findConflict({ x: 2.40, y: 0.49, z: 10 }, { x: 0, y: 0, z: -1 }, 0.8);
    assert.equal(hit?.entityId, 'e1', 'cellSpan covers multi-cell tangent radius');

    // Outside conflict threshold: d_tan = 2.30 >= 2.20
    const miss = index.findConflict({ x: 2.79, y: 0.49, z: 10 }, { x: 0, y: 0, z: -1 }, 0.8);
    assert.equal(miss, null, 'non-overlapping distant query returns null');

    // Tilted 45° plane crossing cell boundaries
    const invSqrt2 = Math.SQRT1_2;
    const tiltIndex = new PlacedTipSpatialIndex();
    tiltIndex.insert({
        id: 'tilt1',
        entityId: 'e-tilt',
        kind: 'leaf',
        pos: { x: 0.1, y: 0.1, z: 10.1 },
        normal: { x: 0, y: -invSqrt2, z: -invSqrt2 },
        radiusMm: 0.5,
    });
    // Offset purely along tilted tangent (0, 1/sqrt2, -1/sqrt2) by 0.9 mm (< 1.10*(0.5+0.5)=1.10)
    const tiltHit = tiltIndex.findConflict(
        { x: 0.1, y: 0.1 + 0.9 * invSqrt2, z: 10.1 - 0.9 * invSqrt2 },
        { x: 0, y: -invSqrt2, z: -invSqrt2 },
        0.5,
    );
    assert.equal(tiltHit?.entityId, 'e-tilt', 'tilted tangent check stays accurate across cell boundaries');
});

test('S4: opposing thin-fin and orthogonal wall exemption (dot < 0.35)', () => {
    const index = new PlacedTipSpatialIndex();
    index.insert({
        id: 'down',
        entityId: 'e-down',
        kind: 'trunk',
        pos: { x: 0, y: 0, z: 10 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 0.2,
    });

    assert.equal(
        index.findConflict({ x: 0, y: 0, z: 10.05 }, { x: 0, y: 0, z: 1 }, 0.2),
        null,
        'opposing thin-fin normal (dot = -1 < 0.35) does not conflict',
    );
    assert.equal(
        index.findConflict({ x: 0, y: 0, z: 10 }, { x: 1, y: 0, z: 0 }, 0.2),
        null,
        'orthogonal wall normal (dot = 0 < 0.35) does not conflict',
    );
    const sameSide = index.findConflict({ x: 0.05, y: 0, z: 10 }, { x: 0, y: Math.sqrt(1 - 0.36 * 0.36), z: -0.36 }, 0.2);
    assert.equal(sameSide?.entityId, 'e-down', 'dot >= 0.35 triggers conflict check');
});

test('S4: staircase shelf exemption (|d_perp| > max(0.22, 0.75 * (r1 + r2)))', () => {
    const index = new PlacedTipSpatialIndex();
    index.insert({
        id: 'shelf1',
        entityId: 'e-shelf',
        kind: 'trunk',
        pos: { x: 0, y: 0, z: 10 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 0.14,
    });

    // max(0.22, 0.75 * (0.14 + 0.14)) = 0.22
    assert.equal(
        index.findConflict({ x: 0, y: 0, z: 10.35 }, { x: 0, y: 0, z: -1 }, 0.14),
        null,
        'staircase shelf 0.35 mm apart vertically is exempt',
    );
    assert.equal(
        index.findConflict({ x: 0, y: 0, z: 10.15 }, { x: 0, y: 0, z: -1 }, 0.14)?.entityId,
        'e-shelf',
        'vertical separation 0.15 mm <= 0.22 mm conflicts',
    );

    // Radius-scaled perp bound: r1 = 0.4, r2 = 0.4 => 0.75 * 0.8 = 0.60
    index.insert({
        id: 'wide1',
        entityId: 'e-wide',
        kind: 'trunk',
        pos: { x: 5, y: 0, z: 10 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 0.4,
    });
    assert.equal(
        index.findConflict({ x: 5, y: 0, z: 10.45 }, { x: 0, y: 0, z: -1 }, 0.4)?.entityId,
        'e-wide',
        'wider tips scale d_perp threshold to 0.75*(r1+r2)',
    );
    assert.equal(
        index.findConflict({ x: 5, y: 0, z: 10.70 }, { x: 0, y: 0, z: -1 }, 0.4),
        null,
        'beyond 0.75*(r1+r2) does not conflict',
    );
});

test('C1: allowColocatedBrace bypasses tipIndex conflict', () => {
    const index = new PlacedTipSpatialIndex();
    index.insert({
        id: 'c1',
        entityId: 't1',
        kind: 'trunk',
        pos: { x: 2, y: 3, z: 12 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 0.2,
    });
    assert.ok(index.findConflict({ x: 2, y: 3, z: 12 }, { x: 0, y: 0, z: -1 }, 0.2));
    assert.equal(
        index.findConflict({ x: 2, y: 3, z: 12 }, { x: 0, y: 0, z: -1 }, 0.2, { allowColocatedBrace: true }),
        null,
    );
});

test('seedTipIndexFromSupportState, registerEntityTips (cone + disk), unregisterEntityTips, excludeEntityIds', () => {
    const state = {
        ...baseSupportState(),
        trunks: {
            T1: makeTrunk('T1', 1, 2, 10, 0.3),
            TOther: { ...makeTrunk('TOther', 9, 9, 10, 0.3), modelId: 'other' },
        },
        twigs: {
            Tw1: {
                id: 'Tw1',
                modelId: 'm',
                segments: [],
                contactDiskA: {
                    id: 'dA',
                    pos: { x: 4, y: 4, z: 12 },
                    surfaceNormal: { x: 0, y: 0, z: -1 },
                    coneAxis: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk' as const, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
                    contactDiameterMm: 0.32,
                },
                contactDiskB: {
                    id: 'dB',
                    pos: { x: 4, y: 4, z: 8 },
                    surfaceNormal: { x: 0, y: 0, z: 1 },
                    coneAxis: { x: 0, y: 0, z: 1 },
                    profile: { type: 'disk' as const, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
                    contactDiameterMm: 0.32,
                },
            },
        },
    } as unknown as SupportState;

    const index = seedTipIndexFromSupportState(state, 'm', 0.28);
    const trunkHit = index.findConflict({ x: 1, y: 2, z: 10 }, { x: 0, y: 0, z: -1 }, 0.15);
    assert.equal(trunkHit?.entityId, 'T1');
    assert.equal(trunkHit?.isPreExisting, true);
    assert.equal(index.findConflict({ x: 9, y: 9, z: 10 }, { x: 0, y: 0, z: -1 }, 0.15), null, 'other model ignored');

    // Twig disk endpoints indexed
    assert.equal(index.findConflict({ x: 4, y: 4, z: 12 }, { x: 0, y: 0, z: -1 }, 0.16)?.entityId, 'Tw1');
    assert.equal(index.findConflict({ x: 4, y: 4, z: 8 }, { x: 0, y: 0, z: 1 }, 0.16)?.entityId, 'Tw1');

    // excludeEntityIds skips T1
    assert.equal(
        index.findConflict({ x: 1, y: 2, z: 10 }, { x: 0, y: 0, z: -1 }, 0.15, { excludeEntityIds: new Set(['T1']) }),
        null,
    );

    // register & unregister runtime entity
    const runtimeLeaf = {
        id: 'L1',
        modelId: 'm',
        origin: 'overhang' as const,
        parentKnotId: 'k1',
        contactCone: makeCone('cL1', 6, 6, 15, 0.3),
    };
    registerEntityTips(index, 'leaf', runtimeLeaf, 0.28);
    const leafHit = index.findConflict({ x: 6, y: 6, z: 15 }, { x: 0, y: 0, z: -1 }, 0.15);
    assert.equal(leafHit?.entityId, 'L1');
    assert.equal(leafHit?.isPreExisting, false);

    unregisterEntityTips(index, 'L1');
    assert.equal(index.findConflict({ x: 6, y: 6, z: 15 }, { x: 0, y: 0, z: -1 }, 0.15), null);
});

test('S4: lower-minima supersession rules (-0.15mm gate, -0.05mm reject, preExisting/origin/dependents) + shared-knot safety', () => {
    const draft = createOwnedDraft({
        ...baseSupportState(),
        trunks: { T1: makeTrunk('T1', 0, 0, 12) },
        knots: {
            kUnshared: { id: 'kUnshared', parentShaftId: 'seg-T1', t: 0.5, pos: { x: 0, y: 0, z: 6 }, diameter: 1.1 },
            kShared: { id: 'kShared', parentShaftId: 'seg-T1', t: 0.7, pos: { x: 0, y: 0, z: 8 }, diameter: 1.1 },
        },
        leaves: {
            LUnshared: {
                id: 'LUnshared', modelId: 'm', origin: 'overhang', parentKnotId: 'kUnshared',
                contactCone: makeCone('cU', 2, 0, 10, 0.28),
            },
            LShared1: {
                id: 'LShared1', modelId: 'm', origin: 'overhang', parentKnotId: 'kShared',
                contactCone: makeCone('cS1', 2, 2, 10, 0.28),
            },
            LShared2: {
                id: 'LShared2', modelId: 'm', origin: 'island', parentKnotId: 'kShared',
                contactCone: makeCone('cS2', -2, 2, 10, 0.28),
            },
        },
    } as unknown as SupportState);

    const conflictUnshared = {
        id: 'LUnshared:contactCone',
        entityId: 'LUnshared',
        kind: 'leaf' as const,
        origin: 'overhang' as const,
        pos: { x: 2, y: 0, z: 10 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 0.14,
        isPreExisting: false,
    };

    assert.equal(canSupersedeOverhangLeaf(draft, conflictUnshared, 9.80), true, 'z_new < z_old - 0.15 supersedes');
    assert.equal(canSupersedeOverhangLeaf(draft, conflictUnshared, 9.95), false, '-0.05 mm does NOT supersede');
    assert.equal(canSupersedeOverhangLeaf(draft, { ...conflictUnshared, isPreExisting: true }, 9.5), false, 'pre-existing never superseded');
    assert.equal(canSupersedeOverhangLeaf(draft, { ...conflictUnshared, origin: 'island' }, 9.5), false, 'non-overhang leaf never superseded');
    assert.equal(canSupersedeOverhangLeaf(draft, { ...conflictUnshared, kind: 'trunk' }, 9.5), false, 'trunk never superseded');
    assert.equal(hasEntityDependentsOrBraces(draft, 'T1'), true, 'host trunk with leaves has dependents');
    assert.equal(hasEntityDependentsOrBraces(draft, 'LShared1'), false, 'leaf itself has no dependents');

    // Shared knot: remove LShared1 keeps kShared
    const afterShared = removeLeafAndUnusedKnot(draft, 'LShared1');
    assert.equal(afterShared.leaves['LShared1'], undefined);
    assert.ok(afterShared.knots['kShared'], 'shared knot preserved when sibling LShared2 references it');
    assert.equal(isKnotReferenced(afterShared, 'kShared'), true);

    // Unshared knot: remove LUnshared drops kUnshared
    const afterUnshared = removeLeafAndUnusedKnot(afterShared, 'LUnshared');
    assert.equal(afterUnshared.leaves['LUnshared'], undefined);
    assert.equal(afterUnshared.knots['kUnshared'], undefined, 'unused knot removed');

    // Shared with brace: removing last leaf on knot still keeps knot if brace uses it
    const withBrace = createOwnedDraft({
        ...baseSupportState(),
        trunks: { T1: makeTrunk('T1', 0, 0, 12), T2: makeTrunk('T2', 4, 0, 12) },
        knots: {
            kB1: { id: 'kB1', parentShaftId: 'seg-T1', t: 0.5, pos: { x: 0, y: 0, z: 6 }, diameter: 1.1 },
            kB2: { id: 'kB2', parentShaftId: 'seg-T2', t: 0.5, pos: { x: 4, y: 0, z: 6 }, diameter: 1.1 },
        },
        leaves: {
            LBrace: { id: 'LBrace', modelId: 'm', origin: 'overhang', parentKnotId: 'kB1', contactCone: makeCone('cB', 1, 0, 10) },
        },
        braces: {
            Br1: { id: 'Br1', modelId: 'm', startKnotId: 'kB1', endKnotId: 'kB2', profile: { diameter: 0.8 } },
        },
    } as unknown as SupportState);
    const afterBraceLeaf = removeLeafAndUnusedKnot(withBrace, 'LBrace');
    assert.equal(afterBraceLeaf.leaves['LBrace'], undefined);
    assert.ok(afterBraceLeaf.knots['kB1'], 'knot shared with brace is preserved');
});

test('S4: fanLeafToHost supersedes lower overhang leaf only after success and preserves parenting neutrality on non-duplicates', () => {
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);

        const initial = {
            ...baseSupportState(),
            roots: { 'r-T1': { id: 'r-T1', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } },
            trunks: { T1: makeTrunk('T1', 0, 0, 12) },
            knots: { kOld: { id: 'kOld', parentShaftId: 'seg-T1', t: 0.6, pos: { x: 0, y: 0, z: 7 }, diameter: 1.1 } },
            leaves: {
                LOld: {
                    id: 'LOld', modelId: 'm', origin: 'overhang' as const, parentKnotId: 'kOld',
                    contactCone: makeCone('cOld', 2, 0, 10.2, 0.28),
                },
            },
        } as unknown as SupportState;

        const draft = createOwnedDraft(initial);
        const index = new PlacedTipSpatialIndex();
        registerEntityTips(index, 'trunk', draft.trunks.T1, 0.28);
        registerEntityTips(index, 'leaf', draft.leaves.LOld, 0.28);

        const pool = collectFanShaftPoints(draft);
        const auto = createDefaultAutoSupportSettings();

        // -0.05 mm at same XY must NOT supersede
        const nearSameZ = fanLeafToHost(
            { x: 2, y: 0, z: 10.15 }, 'm', pool, new Set(), 'f1', 8, 2.5, 45, 12, draft, undefined, 'island',
            'steepest', undefined, undefined, auto, 0.28, undefined, { tipIndex: index },
        );
        assert.equal(nearSameZ.ok, false, '-0.05 mm duplicate rejected');
        assert.ok(draft.leaves.LOld, 'LOld preserved when duplicate rejected');

        // Lower minima (-0.20 mm, inside max(0.22, 0.75*(r1+r2))=0.22 coplanar band & < z-0.15) supersedes LOld
        const lowerMinima = fanLeafToHost(
            { x: 2, y: 0, z: 10.0 }, 'm', pool, new Set(), 'f2', 8, 2.5, 45, 12, draft, undefined, 'island',
            'steepest', undefined, undefined, auto, 0.28, undefined, { tipIndex: index },
        );
        assert.equal(lowerMinima.ok, true, 'lower minima (-0.20 mm) supersedes overhang leaf');
        assert.equal(lowerMinima.draft.leaves.LOld, undefined, 'superseded overhang leaf removed');
        assert.equal(lowerMinima.draft.knots.kOld, undefined, 'unused knot removed');
        assert.ok(index.findConflict({ x: 2, y: 0, z: 10.0 }, { x: 0, y: 0, z: -1 }, 0.14), 'new tip registered');

        // Non-duplicate at distinct XY fans normally onto T1 with zero parenting change
        const nonDup = fanLeafToHost(
            { x: 0, y: 2.2, z: 10.0 }, 'm', pool, new Set(), 'f3', 8, 2.5, 45, 12, lowerMinima.draft, undefined, 'island',
            'steepest', undefined, undefined, auto, 0.28, undefined, { tipIndex: index },
        );
        assert.equal(nonDup.ok, true, 'non-duplicate fans normally');
        assert.equal(nonDup.hostId, 'T1', 'non-duplicate keeps T1 parent host');
    } finally {
        setSettings(prev);
    }
});

test('S3: mergeNearbyTrunkRoots keeps tipIndex atomic across refusal and commit', () => {
    const mkSnap = (xB: number, tipDX = 0): SupportState => ({
        ...baseSupportState(),
        roots: {
            'r-A': { id: 'r-A', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 },
            'r-B': { id: 'r-B', modelId: 'm', transform: { pos: { x: xB, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 },
        },
        trunks: {
            A: makeTrunk('A', 0, 0, 12),
            B: {
                ...makeTrunk('B', xB, 0, 10),
                contactCone: makeCone('c-B', xB + tipDX, 0, 10),
            },
        },
        knots: { kB: { id: 'kB', parentShaftId: 'seg-B', t: 0.5, pos: { x: xB, y: 0, z: 5 }, diameter: 1.1 } },
        leaves: { lB: { id: 'lB', modelId: 'm', origin: 'standalone', parentKnotId: 'kB', contactCone: makeCone('clB', xB + tipDX, 0, 10.5) } },
    } as unknown as SupportState);

    const opts = {
        maxAttachments: 12,
        maxAngleDeg: 45,
        fanRadiusMm: 8,
        gridHostFanRadiusMm: 2.5,
        gridHostIds: new Set<string>(),
        autoSettings: createDefaultAutoSupportSettings(),
    };

    // Refused merge: tipIndex stays untouched
    const refusedDraft = createOwnedDraft(mkSnap(2, 20));
    const refusedIdx = seedTipIndexFromSupportState(refusedDraft, 'm', 0.28);
    const refusedRes = mergeNearbyTrunkRoots(refusedDraft, 'm', { ...opts, tipIndex: refusedIdx } as never);
    assert.equal(refusedRes.merged, 0);
    assert.equal(refusedIdx.findConflict({ x: 22, y: 0, z: 10 }, { x: 0, y: 0, z: -1 }, 0.14)?.entityId, 'B');
    assert.equal(refusedIdx.findConflict({ x: 22, y: 0, z: 10.5 }, { x: 0, y: 0, z: -1 }, 0.14)?.entityId, 'lB');

    // Committed merge: victim B & old lB unregistered, newly fanned entities registered
    const commitDraft = createOwnedDraft(mkSnap(2, 0));
    const commitIdx = seedTipIndexFromSupportState(commitDraft, 'm', 0.28);
    const commitRes = mergeNearbyTrunkRoots(commitDraft, 'm', { ...opts, tipIndex: commitIdx } as never);
    assert.equal(commitRes.merged, 1);
    const bHit = commitIdx.findConflict({ x: 2, y: 0, z: 10 }, { x: 0, y: 0, z: -1 }, 0.14);
    assert.ok(bHit && bHit.entityId !== 'B', `re-fanned member registered instead of deleted B (got ${bHit?.entityId})`);
    const lHit = commitIdx.findConflict({ x: 2, y: 0, z: 10.5 }, { x: 0, y: 0, z: -1 }, 0.14);
    assert.ok(lHit && lHit.entityId !== 'lB', `re-fanned leaf registered instead of deleted lB (got ${lHit?.entityId})`);
});

test('S1b & S3 & S4 integration: computeAutoSupportPlan suppresses pre-existing duplicates, keeps staircase shelves & non-duplicate parenting', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = true;
        settings.autoSupport.structureStyle = 'lattice';
        settings.autoSupport.latticeSpacingMm = settings.grid.spacingMm;
        setSettings(settings);
        resetStore();
        resetKickstandsInState();
        clearHistory();

        const box = new THREE.BoxGeometry(12, 12, 2).translate(0, 0, 11); // underside at z=10
        accelerateGeometry(box);
        const mesh = new THREE.Mesh(box);
        mesh.updateMatrixWorld(true);
        setModelMesh('m-int', mesh);

        // Pre-existing trunk at (0, 0, 10)
        const before = {
            ...baseSupportState(),
            roots: { 'r-pre': { id: 'r-pre', modelId: 'm-int', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } },
            trunks: { 'T-pre': { ...makeTrunk('T-pre', 0, 0, 10), modelId: 'm-int' } },
        } as unknown as SupportState;

        const islands: DetectedIsland[] = [
            // Exact duplicate of T-pre (suppressed)
            { id: 'v-dup', source: 'minima', contact: new THREE.Vector3(0.05, 0, 10), baseZ: 10, areaMm2: 0.05 },
            // Non-duplicate overhang 3.5mm away (> 3mm support filter, < 8mm fan radius; fans onto T-pre cleanly in grid mode)
            { id: 'v-near', source: 'overhang', contact: new THREE.Vector3(3.5, 0, 10), baseZ: 10, areaMm2: 0.05 },
        ];

        const plan = computeAutoSupportPlan(
            islands,
            'm-int',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            before,
            mesh,
        );
        assert.ok(plan);
        assert.equal(Object.keys(plan.support.trunks).length, 1, 'no duplicate trunk placed on T-pre');
        const totalPlacedNearDup = [...Object.values(plan.support.trunks), ...Object.values(plan.support.leaves), ...Object.values(plan.support.branches)]
            .filter((e) => e.contactCone && Math.hypot(e.contactCone.pos.x, e.contactCone.pos.y) < 0.25);
        assert.equal(totalPlacedNearDup.length, 1, 'only pre-existing T-pre sits at (0,0,10)');

        const nearMembers = [...Object.values(plan.support.leaves), ...Object.values(plan.support.branches)]
            .filter((e) => e.contactCone && Math.hypot(e.contactCone.pos.x - 3.5, e.contactCone.pos.y) < 0.3);
        assert.equal(nearMembers.length, 1, 'non-duplicate 3.5mm away fans onto T-pre with unchanged parenting');
    } finally {
        setModelMesh('m-int', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prev);
    }
});

test('C1 integration: Phase 5 auto-bracing and stress actions run cleanly without tipIndex rejection', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        resetStore();
        resetKickstandsInState();
        clearHistory();

        const box = new THREE.BoxGeometry(16, 8, 2).translate(0, 0, 21); // high underside z=20 triggers bracing
        accelerateGeometry(box);
        const mesh = new THREE.Mesh(box);
        mesh.updateMatrixWorld(true);
        setModelMesh('m-c1', mesh);

        const islands: DetectedIsland[] = [
            // Spaced 12 mm apart (> 8 mm fan radius) so 2 independent tall trunks place and brace
            { id: 'v-a', source: 'minima', contact: new THREE.Vector3(-6, 0, 20), baseZ: 20, areaMm2: 1.0 },
            { id: 'v-b', source: 'minima', contact: new THREE.Vector3(6, 0, 20), baseZ: 20, areaMm2: 1.0 },
        ];
        const plan = computeAutoSupportPlan(
            islands,
            'm-c1',
            { debugSkipAutoBracing: false, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan);
        assert.ok(Object.keys(plan.support.trunks).length >= 2, 'trunks placed');
        assert.ok(Object.keys(plan.support.braces).length >= 1, 'Phase 5 braces generated without tipIndex interference');
    } finally {
        setModelMesh('m-c1', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prev);
    }
});
