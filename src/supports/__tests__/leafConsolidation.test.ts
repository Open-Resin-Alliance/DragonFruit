import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import { setSettings, getSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { MAX_LEAF_FALLBACK_SPAN_MM } from '../autoSupport/constants';
import { setModelMesh } from '../autoSupport/meshStore';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import { buildKickstandData } from '../SupportTypes/Kickstand/kickstandBuilder';
import { computeForestDiameterProfile } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { isShaftBlocked } from '../PlacementLogic/CollisionAvoidance';
import { draftAddEntity, draftAddPrimitive } from '../autoSupport/supportDraft';
import * as autoPlace from '../autoSupport/autoPlace';
import type { FanShaftPoint } from '../autoSupport/autoPlace';
import type { SupportState } from '../types';
import { corpusEntry } from '../../../scripts/bench-auto-support-corpus';
import * as benchAutoSupports from '../../../scripts/bench-auto-supports';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import { footprintFromPoints, footprintX, footprintY, footprintZ } from '../../volumeAnalysis/Islands/voxelFootprint';

function emptyDraft(): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        selectedCategory: null,
        hoveredId: null,
        hoveredCategory: 'none',
        interactionWarning: null,
    };
}

function trunkDraft(id: string, x: number, y: number, z0: number, z1: number, diameter = 1): SupportState {
    const s = emptyDraft();
    s.roots[`r-${id}`] = {
        id: `r-${id}`,
        modelId: 'm',
        transform: { pos: { x, y, z: 0 } },
        diameter: 2.5,
        diskHeight: 0.5,
        coneHeight: 0.5,
    } as never;
    s.trunks[id] = {
        id,
        modelId: 'm',
        rootId: `r-${id}`,
        origin: 'island',
        segments: [{
            id: `seg-${id}`,
            diameter,
            bottomJoint: { id: `${id}-b`, pos: { x, y, z: z0 }, diameter: diameter + 0.2 },
            topJoint: { id: `${id}-t`, pos: { x, y, z: z1 }, diameter: diameter + 0.2 },
        }],
        contactCone: {
            id: `c-${id}`,
            pos: { x, y, z: z1 + 0.5 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: diameter, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;
    return s;
}

function leafSpanMm(draft: SupportState, leafId: string): number {
    const leaf = draft.leaves[leafId];
    assert.ok(leaf, `leaf ${leafId} missing`);
    const knot = leaf.parentKnotId ? draft.knots[leaf.parentKnotId] : undefined;
    assert.ok(knot, `knot for leaf ${leafId} missing`);
    const tip = leaf.contactCone.pos;
    return Math.hypot(tip.x - knot.pos.x, tip.y - knot.pos.y, tip.z - knot.pos.z);
}

// ---------------------------------------------------------------------------
// 4C-1 Tests
// ---------------------------------------------------------------------------

test('4C-1: fanLeafToHost gates span and branch-promotion against resolved.point and preserves <= 5.9 mm slim leaves (Q10)', () => {
    initializeBVH();
    setSettings(createDefaultSettings());

    // Box underside sits at z = 17.90 (+1.45 mm <= 1.50 mm upHit cap) while raw target sits at z = 16.45.
    // Over host sample (0, 0, 12.0):
    //   raw span      = hypot(0.5, 4.45) = 4.48 mm (<= 4.5 branch threshold!)
    //   resolved span = hypot(0.5, 5.90) = 5.92 mm (> 5.9 slim-leaf cap!)
    const slabGeo = new THREE.BoxGeometry(20, 20, 1).translate(0, 0, 18.4);
    accelerateGeometry(slabGeo);
    const slabMesh = new THREE.Mesh(slabGeo, new THREE.MeshBasicMaterial());

    const sp: FanShaftPoint = {
        hostTypeId: 'trunk',
        hostId: 'host',
        segmentId: 'seg-host',
        t: 12 / 19,
        pos: { x: 0, y: 0, z: 12.0 },
        diameter: 1.0,
    };
    const draft = trunkDraft('host', 0, 0, 1, 19);

    // Case A: tight reach where 5.92 mm exceeds fanRadiusMm=5.2 (rescue derives <= 7.35 mm).
    // Must promote to Branch or refuse — never emit a > 5.9 mm Leaf from raw target pre-resolution.
    const gatedOut = autoPlace.fanLeafToHost(
        { x: 0.5, y: 0, z: 16.45 },
        'm',
        [sp],
        new Set(),
        'pregate-tight',
        5.2,
        2.5,
        45,
        12,
        draft,
        slabMesh,
    );
    if (gatedOut.ok) {
        assert.notEqual(gatedOut.kind, 'leaf', 'must never emit a > 5.9 mm Leaf from raw target pre-resolution');
        for (const id of Object.keys(gatedOut.draft.leaves)) {
            assert.ok(leafSpanMm(gatedOut.draft, id) <= MAX_LEAF_FALLBACK_SPAN_MM + 1e-6);
        }
    }

    // Case B: wider reach (8 mm) must promote 5.92 mm to a Branch, never a 5.92 mm Leaf.
    const promoted = autoPlace.fanLeafToHost(
        { x: 0.5, y: 0, z: 16.45 },
        'm',
        [sp],
        new Set(),
        'pregate-branch',
        8.0,
        2.5,
        45,
        12,
        draft,
        slabMesh,
    );
    assert.equal(promoted.ok, true, '8 mm reach promotes resolved 5.92 mm span');
    if (promoted.ok) {
        assert.equal(promoted.kind, 'branch', 'resolved > 4.5 mm trunk span promotes to branch instead of oversized leaf');
        assert.equal(Object.keys(promoted.draft.leaves).length, 0);
    }

    // Case C (Q10): valid 5.20 mm slim leaf (<= 5.9 mm) on a branch host stays allowed.
    const lowSlabGeo = new THREE.BoxGeometry(20, 20, 1).translate(0, 0, 17.0); // underside z = 16.5
    accelerateGeometry(lowSlabGeo);
    const lowSlabMesh = new THREE.Mesh(lowSlabGeo, new THREE.MeshBasicMaterial());
    const branchDraft = emptyDraft();
    branchDraft.branches['br-host'] = {
        id: 'br-host',
        modelId: 'm',
        origin: 'island',
        segments: [{
            id: 'bseg-1',
            diameter: 0.9,
            bottomJoint: { id: 'bj0', pos: { x: 0, y: 0, z: 10 }, diameter: 0.9 },
            topJoint: { id: 'bj1', pos: { x: 0, y: 0, z: 14 }, diameter: 0.9 },
        }],
    } as never;
    const brSp: FanShaftPoint = {
        hostTypeId: 'branch',
        hostId: 'br-host',
        segmentId: 'bseg-1',
        t: 0.5,
        pos: { x: 0, y: 0, z: 12.0 },
        diameter: 0.9,
    };
    const slimLeaf = autoPlace.fanLeafToHost(
        { x: 2.6, y: 0, z: 16.5 },
        'm',
        [brSp],
        new Set(),
        'slim-q10',
        8.0,
        2.5,
        45,
        12,
        branchDraft,
        lowSlabMesh,
    );
    assert.equal(slimLeaf.ok, true, 'Q10 slim leaf (5.20 mm <= 5.9 mm) must succeed');
    if (slimLeaf.ok) {
        assert.equal(slimLeaf.kind, 'leaf');
        assert.ok(slimLeaf.distMm > 4.5 && slimLeaf.distMm <= MAX_LEAF_FALLBACK_SPAN_MM);
    }
});

test('4C-1: countAttachmentsOnHost counts actual hosted leaves + branches across shared, orphan, and brace knots', () => {
    const countAttachmentsOnHost = (autoPlace as Record<string, unknown>).countAttachmentsOnHost as
        | ((hostTypeId: 'trunk' | 'branch', hostId: string, draft: SupportState) => number)
        | undefined;
    assert.equal(typeof countAttachmentsOnHost, 'function', 'countAttachmentsOnHost must be exported');

    const draft = trunkDraft('t1', 0, 0, 1, 20);
    // Shared knot hosting 3 leaves
    draft.knots['k-shared'] = { id: 'k-shared', parentShaftId: 'seg-t1', t: 0.5, pos: { x: 0, y: 0, z: 10 }, diameter: 1.1 } as never;
    for (const [id, x, y] of [['l1', 2, 0], ['l2', -2, 0], ['l3', 0, 2]] as const) {
        draft.leaves[id] = {
            id,
            modelId: 'm',
            parentKnotId: 'k-shared',
            contactCone: { id: `c-${id}`, pos: { x, y, z: 13 }, normal: { x: 0, y: 0, z: -1 } },
        } as never;
    }
    // Knot hosting 1 branch
    draft.knots['k-br'] = { id: 'k-br', parentShaftId: 'seg-t1', t: 0.3, pos: { x: 0, y: 0, z: 6 }, diameter: 1.1 } as never;
    draft.branches['b1'] = {
        id: 'b1',
        modelId: 'm',
        parentKnotId: 'k-br',
        segments: [{ id: 'bs1', diameter: 0.9 }],
        contactCone: { id: 'cb1', pos: { x: 4, y: 0, z: 14 }, normal: { x: 0, y: 0, z: -1 } },
    } as never;
    // Orphan knot (0 members) and brace-only knot
    draft.knots['k-orphan'] = { id: 'k-orphan', parentShaftId: 'seg-t1', t: 0.2, pos: { x: 0, y: 0, z: 4 }, diameter: 1.1 } as never;
    draft.knots['k-brace'] = { id: 'k-brace', parentShaftId: 'seg-t1', t: 0.1, pos: { x: 0, y: 0, z: 2 }, diameter: 1.1 } as never;
    draft.braces['br1'] = {
        id: 'br1',
        modelId: 'm',
        startKnotId: 'k-brace',
        endKnotId: 'k-other',
        profile: { diameter: 0.9 },
    } as never;

    assert.equal(countAttachmentsOnHost!('trunk', 't1', draft), 4, '3 shared leaves + 1 branch = 4 (ignores orphan & brace knots)');

    // Only orphan + brace knots remaining => 0
    draft.leaves = {};
    draft.branches = {};
    assert.equal(countAttachmentsOnHost!('trunk', 't1', draft), 0, '0 hosted members when only orphan/brace knots remain');
});

test('4C-1: sloped-cantilever corpus contactVoxels match actual raycasted mesh underside', () => {
    initializeBVH();
    const entry = corpusEntry('sloped-cantilever');
    const geo = entry.geometry();
    accelerateGeometry(geo);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    const island = entry.islands!()[0];
    const voxels = island.contactVoxels!;
    assert.ok(voxels && voxels.count > 0);

    const raycaster = new THREE.Raycaster();
    let checked = 0;
    let maxErrMm = 0;
    for (let i = 0; i < voxels.count; i++) {
        const vx = footprintX(voxels, i);
        const vy = footprintY(voxels, i);
        const vz = footprintZ(voxels, i);
        if (vz === null) continue;
        // Sample exposed overhang strip clear of the back wall (y in [-5, 5], x in [-8, 8]).
        if (Math.abs(vx - Math.round(vx / 4) * 4) > 0.05) continue;
        if (vy < -5 || vy > 5 || Math.abs(vy - Math.round(vy / 2) * 2) > 0.05) continue;

        raycaster.set(new THREE.Vector3(vx, vy, 0.01), new THREE.Vector3(0, 0, 1));
        const hit = raycaster.intersectObject(mesh, false)[0];
        assert.ok(hit, `expected upward ray hit at (${vx}, ${vy})`);
        maxErrMm = Math.max(maxErrMm, Math.abs(hit.point.z - vz));
        checked++;
    }
    assert.ok(checked >= 9, `expected >= 9 parity samples, got ${checked}`);
    assert.ok(maxErrMm <= 0.05, `sloped-cantilever underside Z error ${maxErrMm.toFixed(3)} mm exceeds 0.05 mm`);
});

test('4C-1: computeLeafSpanMetrics returns 0 on empty draft and exact p90/max/count on 10-leaf fixture', () => {
    const computeLeafSpanMetrics = (benchAutoSupports as Record<string, unknown>).computeLeafSpanMetrics as
        | ((support: SupportState) => { leafSpanP90Mm: number; leafSpanMaxMm: number; longLeavesOver35Mm: number })
        | undefined;
    assert.equal(typeof computeLeafSpanMetrics, 'function', 'computeLeafSpanMetrics must be exported');

    assert.deepEqual(computeLeafSpanMetrics!(emptyDraft()), {
        leafSpanP90Mm: 0,
        leafSpanMaxMm: 0,
        longLeavesOver35Mm: 0,
    });

    const draft = emptyDraft();
    const spans = [1.0, 1.5, 2.0, 2.5, 3.0, 3.4, 3.5, 4.0, 4.5, 5.2];
    spans.forEach((span, idx) => {
        const kid = `k-${idx}`;
        const lid = `l-${idx}`;
        draft.knots[kid] = { id: kid, parentShaftId: 'seg-1', pos: { x: 0, y: 0, z: 10 }, diameter: 1 } as never;
        draft.leaves[lid] = {
            id: lid,
            modelId: 'm',
            parentKnotId: kid,
            contactCone: { id: `c-${idx}`, pos: { x: span, y: 0, z: 10 }, normal: { x: 0, y: 0, z: -1 } },
        } as never;
    });

    const metrics = computeLeafSpanMetrics!(draft);
    // 10 items sorted: index Math.floor(0.9 * 9) = 8 => 4.5
    assert.ok(Math.abs(metrics.leafSpanP90Mm - 4.5) < 1e-6, `p90 expected 4.5, got ${metrics.leafSpanP90Mm}`);
    assert.ok(Math.abs(metrics.leafSpanMaxMm - 5.2) < 1e-6, `max expected 5.2, got ${metrics.leafSpanMaxMm}`);
    assert.equal(metrics.longLeavesOver35Mm, 4, 'spans >= 3.5 are [3.5, 4.0, 4.5, 5.2]');
});

// ---------------------------------------------------------------------------
// 4C-2 Tests
// ---------------------------------------------------------------------------

test('4C-2: continuous-t* projection avoids 10-sample discrete overhang and lands at exact cone top in nearest mode', () => {
    setSettings(createDefaultSettings());

    // Tall 1-segment trunk z = 0..30 => collectFanShaftPoints places samples 3.0 mm apart
    // (z = 0, 3, 6, 9, 12, 15, 18, ...). For tip (1.6, 0, 14.9) with maxAngleDeg = 45:
    // z = 15 is invalid (above tip), discrete z = 12 gives span = 3.318 mm,
    // while exact continuous t* sits at z = 13.3 giving span = 2.263 mm.
    const draft = emptyDraft();
    draft.roots['r-tall'] = {
        id: 'r-tall',
        modelId: 'm',
        transform: { pos: { x: 0, y: 0, z: 0 } },
        diameter: 2.5,
        diskHeight: 0.5,
        coneHeight: 0.5,
    } as never;
    draft.trunks['tall'] = {
        id: 'tall',
        modelId: 'm',
        rootId: 'r-tall',
        origin: 'island',
        segments: [{
            id: 'seg-tall',
            diameter: 1.0,
            bottomJoint: { id: 'tall-b', pos: { x: 0, y: 0, z: 0 }, diameter: 1.2 },
            topJoint: { id: 'tall-t', pos: { x: 0, y: 0, z: 30 }, diameter: 1.2 },
        }],
        contactCone: {
            id: 'c-tall',
            pos: { x: 0, y: 0, z: 30.5 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.0, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;

    const pool = autoPlace.collectFanShaftPoints(draft);
    const fan = autoPlace.fanLeafToHost(
        { x: 1.6, y: 0, z: 14.9 },
        'm',
        pool,
        new Set(),
        'cont-t',
        8,
        8,
        45,
        12,
        draft,
        undefined,
        'overhang',
        'nearest',
    );
    assert.equal(fan.ok, true);
    if (fan.ok) {
        const knot = Object.values(fan.draft.knots)[0];
        assert.ok(knot, 'knot created');
        assert.ok(
            Math.abs(knot.pos.z - 13.3) <= 0.15,
            `expected continuous t* knot near z=13.3 (not discrete 12.0), got z=${knot.pos.z.toFixed(3)} (span=${fan.distMm.toFixed(3)})`,
        );
        assert.ok(fan.distMm < 2.45, `expected continuous span ~2.26 mm, got ${fan.distMm.toFixed(3)} mm`);
    }
});

test('4C-2: draft.knots snap reuses qualifying existing knot (<= +0.35 mm, < 4 shared members) and mints fresh knot at >= 4', () => {
    setSettings(createDefaultSettings());

    // Trunk z = 0..20 with an existing knot at z = 12.8 hosting 1 leaf toward +X.
    // Targets at 2.0 mm radius, z = 15.0 have continuous t* at z = 13.0 (span 2.828 mm).
    // Existing knot at z = 12.8 has span = hypot(2.0, 2.2) = 2.973 mm <= 2.828 + 0.35 = 3.178 mm.
    let draft = trunkDraft('host', 0, 0, 0, 20);
    draft.knots['k-existing'] = {
        id: 'k-existing',
        parentShaftId: 'seg-host',
        t: 12.8 / 20,
        pos: { x: 0, y: 0, z: 12.8 },
        diameter: 1.125,
    } as never;
    draft.leaves['l-init'] = {
        id: 'l-init',
        modelId: 'm',
        parentKnotId: 'k-existing',
        contactCone: {
            id: 'c-init',
            pos: { x: 2.0, y: 0, z: 15.0 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.0, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;

    const pool = autoPlace.collectFanShaftPoints(draft);
    for (const [idx, tip] of [
        { x: 0, y: 2.0, z: 15.0 },
        { x: -2.0, y: 0, z: 15.0 },
        { x: 0, y: -2.0, z: 15.0 },
    ].entries()) {
        const res = autoPlace.fanLeafToHost(
            tip,
            'm',
            pool,
            new Set(),
            `snap-${idx}`,
            8,
            8,
            45,
            12,
            draft,
            undefined,
            'overhang',
            'nearest',
        );
        assert.equal(res.ok, true);
        if (res.ok) draft = res.draft;
    }

    assert.equal(Object.keys(draft.knots).length, 1, '3 sibling leaves should snap onto k-existing (total 4 leaves)');
    assert.equal(Object.keys(draft.leaves).length, 4);

    // 5th leaf must NOT share k-existing (cap = 4 hosted members per knot) -> mints a 2nd knot.
    const fifth = autoPlace.fanLeafToHost(
        { x: Math.SQRT2, y: Math.SQRT2, z: 15.0 },
        'm',
        pool,
        new Set(),
        'snap-fifth',
        8,
        8,
        45,
        12,
        draft,
        undefined,
        'overhang',
        'nearest',
    );
    assert.equal(fifth.ok, true);
    if (fifth.ok) {
        assert.equal(Object.keys(fifth.draft.knots).length, 2, '5th leaf must mint a fresh knot once sharedHostedCount == 4');
    }
});

test('4C-2: tapered-frustum leafConeCrossesSupports catches thick cone body clipping neighbor trunk and respects excludeCandidateHostIds', async () => {
    setSettings(createDefaultSettings());

    const draft = emptyDraft();
    // Host trunk T-far at (0, 0) and closer standing trunk T-mid at (2.0, 0.95), both diameter 1.2 (r = 0.60).
    for (const [id, x, y] of [['T-far', 0, 0], ['T-mid', 2.0, 0.95]] as const) {
        draft.roots[`r-${id}`] = {
            id: `r-${id}`,
            modelId: 'm',
            transform: { pos: { x, y, z: 0 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        } as never;
        draft.trunks[id] = {
            id,
            modelId: 'm',
            rootId: `r-${id}`,
            origin: 'island',
            segments: [{
                id: `seg-${id}`,
                diameter: 1.2,
                bottomJoint: { id: `${id}-b`, pos: { x, y, z: 0 }, diameter: 1.2 },
                topJoint: { id: `${id}-t`, pos: { x, y, z: 20 }, diameter: 1.2 },
            }],
            contactCone: {
                id: `c-${id}`,
                pos: { x, y, z: 20.5 },
                normal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;
    }

    // Legacy 0.25 cylinder missed (0.25 + 0.60 = 0.85 < 0.95).
    // Tapered frustum (r_base=0.60, r_tip=0.14): at midpoint u=0.5, r(0.5)+0.05 = 0.42 => 0.42+0.60 = 1.02 > 0.95!
    const lcMod = await import('../autoSupport/leafConsolidation').catch(() => null);
    assert.ok(lcMod && typeof lcMod.leafConeCrossesSupports === 'function', 'leafConsolidation.leafConeCrossesSupports must exist');
    assert.equal(
        lcMod.leafConeCrossesSupports(
            { x: 0, y: 0, z: 10 },
            { x: 4.0, y: 0, z: 14 },
            0.60,
            0.14,
            draft,
            'T-far',
        ),
        true,
        'tapered frustum must catch body clipping standing neighbor trunk at 0.95 mm distance',
    );

    // Via fanLeafToHost with excludeCandidateHostIds: T-mid cannot host, yet STILL stands as physical obstacle!
    const pool = autoPlace.collectFanShaftPoints(draft);
    const blockedByStanding = autoPlace.fanLeafToHost(
        { x: 4.0, y: 0, z: 14 },
        'm',
        pool,
        new Set(),
        'cross-frustum',
        8,
        8,
        60,
        12,
        draft,
        undefined,
        'overhang',
        'nearest',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { excludeCandidateHostIds: new Set(['T-mid']) } as never,
    );
    assert.equal(blockedByStanding.ok, false, 'standing T-mid excluded from candidacy must still block crossing cone from T-far');
    if (!blockedByStanding.ok) {
        assert.equal(blockedByStanding.reason, 'cross');
    }
});

// ---------------------------------------------------------------------------
// 4C-3 Tests
// ---------------------------------------------------------------------------

test('4C-3: omitted hostOrder on fanLeafToHost stays steepest and symmetric gridHostFanRadiusMm admits <= 5.0 mm grid consolidation', () => {
    setSettings(createDefaultSettings());

    // 1. Default omitted hostOrder stays 'steepest' (fanHost.test.ts:325 compat).
    const steepDraft = trunkDraft('host', 0, 0, 0, 19);
    const steepPick = autoPlace.fanLeafToHost(
        { x: 2, y: 0, z: 15 },
        'm',
        [
            { hostTypeId: 'trunk', hostId: 'host', pos: { x: 0, y: 0, z: 13.7 }, diameter: 1 },
            { hostTypeId: 'trunk', hostId: 'host', pos: { x: 0, y: 0, z: 11.0 }, diameter: 1 },
        ],
        new Set(),
        'steep-compat',
        5,
        2.5,
        60,
        12,
        steepDraft,
        undefined,
    );
    assert.equal(steepPick.ok, true);
    if (steepPick.ok) {
        const knot = Object.values(steepPick.draft.knots)[0];
        assert.ok(Math.abs(knot.pos.z - 11.0) < 1e-6, 'omitted hostOrder must keep steepest sample');
    }

    // 2. Full Consolidation pass in grid mode (spacing = 4.0 -> conEffectiveRadiusMm = 5.0):
    //    G1 on (0,0) and G2 on (4,0) stay on world lattice; convertible off-lattice pillar 3.8 mm
    //    from G1 consolidates onto G1 while G1 & G2 remain protected per 4R-7.
    const prev = getSettings();
    try {
        initializeBVH();
        const s = createDefaultSettings();
        s.grid.enabled = true;
        s.grid.spacingMm = 4.0;
        s.autoSupport.structureStyle = 'lattice';
        s.autoSupport.latticeSpacingMm = 4.0;
        setSettings(s);

        const sheetGeo = new THREE.BoxGeometry(7.2, 10, 2).translate(-2.8, 0, 25).toNonIndexed(); // underside z = 24
        const lugGeo = new THREE.BoxGeometry(1.8, 2.0, 2).translate(3.0, 0, 19).toNonIndexed(); // underside z = 18
        const ceilingGeo = new THREE.BufferGeometry();
        const posA = sheetGeo.attributes.position.array as Float32Array;
        const posB = lugGeo.attributes.position.array as Float32Array;
        const mergedPos = new Float32Array(posA.length + posB.length);
        mergedPos.set(posA, 0);
        mergedPos.set(posB, posA.length);
        ceilingGeo.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
        ceilingGeo.computeVertexNormals();
        accelerateGeometry(ceilingGeo);
        const ceilingMesh = new THREE.Mesh(ceilingGeo, new THREE.MeshBasicMaterial());
        ceilingMesh.updateMatrixWorld(true);
        setModelMesh('m-4r7', ceilingMesh);

        const patchPts: Array<{ x: number; y: number; z: number }> = [];
        for (let x = -5; x <= 0.5; x += 0.25) {
            for (let y = -3; y <= 3; y += 0.25) {
                patchPts.push({ x, y, z: 24 });
            }
        }
        const plan = autoPlace.computeAutoSupportPlan(
            [
                {
                    id: 'o-sheet',
                    source: 'overhang',
                    contact: new THREE.Vector3(0, 0, 24),
                    baseZ: 24,
                    areaMm2: 33,
                    overhangAngleDeg: 0,
                    surfaceNormal: { x: 0, y: 0, z: -1 },
                    contactVoxels: footprintFromPoints(patchPts),
                },
                {
                    id: 'o-single',
                    source: 'overhang',
                    contact: new THREE.Vector3(3.0, 0, 18),
                    baseZ: 18,
                    areaMm2: 1.5,
                    prominenceMm: 0.5,
                    overhangAngleDeg: 0,
                    surfaceNormal: { x: 0, y: 0, z: -1 },
                },
            ],
            'm-4r7',
            { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            undefined,
            ceilingMesh,
        );
        assert.ok(plan, 'grid consolidation plan computed');
        const gridRoots = Object.values(plan.support.trunks).map((t) => plan.support.roots[t.rootId]?.transform.pos);
        assert.ok(
            gridRoots.some((p) => p && Math.hypot(p.x - 0, p.y - 0) < 0.05),
            'world-lattice column at (0,0) preserved per 4R-7',
        );
        const hostedAt30 = [...Object.values(plan.support.leaves), ...Object.values(plan.support.branches)]
            .some((m) => m.contactCone && Math.hypot(m.contactCone.pos.x - 3.0, m.contactCone.pos.y) < 0.3);
        assert.equal(hostedAt30, true, 'convertible overhang 3.0 mm from grid host consolidates cleanly');
    } finally {
        setModelMesh('m-4r7', null);
        setSettings(prev);
    }
});

test('4C-3: rehostLongLeavesToCloserHosts shortens >= 0.5 mm onto closer trunk, preserves shared knots, removes solo knots, and syncs host diameter', async () => {
    setSettings(createDefaultSettings());
    const lcMod = await import('../autoSupport/leafConsolidation') as Record<string, unknown>;
    const rehostLongLeavesToCloserHosts = lcMod.rehostLongLeavesToCloserHosts as
        | ((draft: SupportState, modelId: string, opts: Record<string, unknown>) => { draft: SupportState; rehostedCount: number })
        | undefined;
    assert.equal(typeof rehostLongLeavesToCloserHosts, 'function', 'rehostLongLeavesToCloserHosts must be exported');

    const draft = emptyDraft();
    for (const [id, x] of [['T-far', 0], ['T-near', 2.4]] as const) {
        draft.roots[`r-${id}`] = {
            id: `r-${id}`,
            modelId: 'm',
            transform: { pos: { x, y: 0, z: 0 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        } as never;
        draft.trunks[id] = {
            id,
            modelId: 'm',
            rootId: `r-${id}`,
            origin: 'island',
            segments: [{
                id: `seg-${id}`,
                diameter: 1.0,
                bottomJoint: { id: `${id}-b`, pos: { x, y: 0, z: 0 }, diameter: 1.0 },
                topJoint: { id: `${id}-t`, pos: { x, y: 0, z: 20 }, diameter: 1.0 },
            }],
            contactCone: {
                id: `c-${id}`,
                pos: { x, y: 0, z: 20.5 },
                normal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.0, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;
    }

    // Shared knot on T-far: L-long (span 4.81 mm) + L-sib (span 2.12 mm)
    draft.knots['K-shared'] = { id: 'K-shared', parentShaftId: 'seg-T-far', t: 13 / 20, pos: { x: 0, y: 0, z: 13.0 }, diameter: 1.125 } as never;
    draft.leaves['L-long'] = {
        id: 'L-long',
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: 'K-shared',
        contactCone: {
            id: 'c-long',
            pos: { x: 3.4, y: 0, z: 16.4 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.0, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;
    draft.leaves['L-sib'] = {
        id: 'L-sib',
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: 'K-shared',
        contactCone: {
            id: 'c-sib',
            pos: { x: -1.5, y: 0, z: 14.5 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.0, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;
    // Solo knot on T-far hosting L-solo (span 4.98 mm)
    draft.knots['K-solo'] = { id: 'K-solo', parentShaftId: 'seg-T-far', t: 12 / 20, pos: { x: 0, y: 0, z: 12.0 }, diameter: 1.125 } as never;
    draft.leaves['L-solo'] = {
        id: 'L-solo',
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: 'K-solo',
        contactCone: {
            id: 'c-solo',
            pos: { x: 3.4, y: 1.0, z: 15.5 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.0, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;

    const rehostRes = rehostLongLeavesToCloserHosts!(draft, 'm', {
        rehostRadiusMm: 8,
        collectShaftPoints: (d: SupportState, near: { x: number; y: number }, r: number) => autoPlace.collectFanShaftPoints(d, near, r),
        tryAttachCloserLeaf: ({ draftWithoutOld, tipPos, oldSpanMm, origin, tipDiameterMm, oldLeafId, pool }: {
            draftWithoutOld: SupportState;
            tipPos: { x: number; y: number; z: number };
            oldSpanMm: number;
            origin?: string;
            tipDiameterMm?: number;
            oldLeafId: string;
            pool: FanShaftPoint[];
        }) => autoPlace.fanLeafToHost(
            tipPos,
            'm',
            pool,
            new Set(),
            `rehost-${oldLeafId}`,
            8,
            8,
            45,
            12,
            draftWithoutOld,
            undefined,
            origin as never,
            'nearest',
            oldSpanMm - 0.5,
            undefined,
            undefined,
            tipDiameterMm,
        ),
    });

    assert.equal(rehostRes.rehostedCount, 2, 'both L-long and L-solo re-host closer');
    assert.ok(rehostRes.draft.knots['K-shared'], 'shared K-shared must remain for surviving sibling L-sib');
    assert.equal(rehostRes.draft.knots['K-solo'], undefined, 'unreferenced K-solo must be removed');
    assert.equal(Object.keys(rehostRes.draft.leaves).length, 3, 'all 3 leaves preserved');

    const nearSegIds = new Set(['seg-T-near', 'T-near']);
    let onNearCount = 0;
    for (const [lid, leaf] of Object.entries(rehostRes.draft.leaves)) {
        if (lid === 'L-sib') continue;
        const k = rehostRes.draft.knots[leaf.parentKnotId];
        assert.ok(k && nearSegIds.has(k.parentShaftId), `rehosted leaf ${lid} moved onto T-near`);
        assert.ok(leafSpanMm(rehostRes.draft, lid) <= 2.3, `rehosted leaf ${lid} shortened dramatically`);
        onNearCount++;
    }
    assert.equal(onNearCount, 2);

    const resized = computeForestDiameterProfile(rehostRes.draft, 'm');
    assert.ok(autoPlace.countAttachmentsOnHost('trunk', 'T-near', resized) === 2);
});

test('4C-3: resolveCrossOrphansUncapped repairs > 8 cross orphans (10 nearest + 1 standalone trunk + 1 blocked cull -> 0 cross remaining)', async () => {
    initializeBVH();
    setSettings(createDefaultSettings());
    const lcMod = await import('../autoSupport/leafConsolidation') as Record<string, unknown>;
    const resolveCrossOrphansUncapped = lcMod.resolveCrossOrphansUncapped as
        | ((draft: SupportState, crossOrphans: Array<{ id: string; kind: 'leaf' | 'branch'; reason: 'cross'; hostId?: string; knotId?: string }>, opts: Record<string, unknown>) => {
            draft: SupportState;
            resolvedCount: number;
            culledCount: number;
            standaloneTrunkCount: number;
        })
        | undefined;
    assert.equal(typeof resolveCrossOrphansUncapped, 'function', 'resolveCrossOrphansUncapped must be exported');

    const draft = emptyDraft();
    const addTrunk = (id: string, x: number, y: number, zTop = 20, dia = 1.2) => {
        draft.roots[`r-${id}`] = {
            id: `r-${id}`,
            modelId: 'm',
            transform: { pos: { x, y, z: 0 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        } as never;
        draft.trunks[id] = {
            id,
            modelId: 'm',
            rootId: `r-${id}`,
            origin: 'island',
            segments: [{
                id: `seg-${id}`,
                diameter: dia,
                bottomJoint: { id: `${id}-b`, pos: { x, y, z: 0 }, diameter: dia },
                topJoint: { id: `${id}-t`, pos: { x, y, z: zTop }, diameter: dia },
            }],
            contactCone: {
                id: `c-${id}`,
                pos: { x, y, z: zTop + 0.5 },
                normal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: dia, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;
    };

    // 10 crossing leaves in spaced bays along X (spaced 25 mm apart so bays never interfere):
    // For bay i at bx = i * 25:
    //   old host at (bx, 0), blocking obstacle at (bx + 2, 0), clear closer neighbor at (bx + 4, 0),
    //   crossing tip at (bx + 4.5, 0, 14).
    const crossOrphans: Array<{ id: string; kind: 'leaf'; reason: 'cross'; hostId?: string; knotId?: string }> = [];
    for (let i = 0; i < 10; i++) {
        const bx = i * 25;
        addTrunk(`T-old-${i}`, bx, 0);
        addTrunk(`T-blk-${i}`, bx + 2.0, 0);
        addTrunk(`T-clr-${i}`, bx + 4.0, 0);
        const kid = `k-cross-${i}`;
        const lid = `l-cross-${i}`;
        draft.knots[kid] = { id: kid, parentShaftId: `seg-T-old-${i}`, t: 0.5, pos: { x: bx, y: 0, z: 10 }, diameter: 1.2 } as never;
        draft.leaves[lid] = {
            id: lid,
            modelId: 'm',
            origin: 'overhang',
            parentKnotId: kid,
            contactCone: {
                id: `c-l-${i}`,
                pos: { x: bx + 4.5, y: 0, z: 14 },
                normal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;
        crossOrphans.push({ id: lid, kind: 'leaf', reason: 'cross', hostId: `T-old-${i}`, knotId: kid });
    }

    // 2 extra crossing leaves > 8 mm from any host (bay 10 & bay 11):
    // - bay 10 at x = 301: T-old-10 (x = 290, 11 mm away) crossing T-blk-10 (x = 291, 10 mm away) -> standalone trunk!
    // - bay 11 at x = 341: T-old-11 (x = 330, 11 mm away) crossing T-blk-11 (x = 331, 10 mm away), blocked beneath at (341, 0, 7) -> CULLED!
    addTrunk('T-old-10', 290, 0, 22);
    addTrunk('T-blk-10', 291, 0, 22);
    draft.knots['k-cross-10'] = { id: 'k-cross-10', parentShaftId: 'seg-T-old-10', t: 0.4, pos: { x: 290, y: 0, z: 8.8 }, diameter: 1.2 } as never;
    draft.leaves['l-cross-10'] = {
        id: 'l-cross-10',
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: 'k-cross-10',
        contactCone: {
            id: 'c-l-10',
            pos: { x: 301, y: 0, z: 14 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;
    crossOrphans.push({ id: 'l-cross-10', kind: 'leaf', reason: 'cross', hostId: 'T-old-10', knotId: 'k-cross-10' });

    addTrunk('T-old-11', 330, 0, 22);
    addTrunk('T-blk-11', 331, 0, 22);
    draft.knots['k-cross-11'] = { id: 'k-cross-11', parentShaftId: 'seg-T-old-11', t: 0.4, pos: { x: 330, y: 0, z: 8.8 }, diameter: 1.2 } as never;
    draft.leaves['l-cross-11'] = {
        id: 'l-cross-11',
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: 'k-cross-11',
        contactCone: {
            id: 'c-l-11',
            pos: { x: 341, y: 0, z: 14 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;
    crossOrphans.push({ id: 'l-cross-11', kind: 'leaf', reason: 'cross', hostId: 'T-old-11', knotId: 'k-cross-11' });

    // Blocking slab directly under l-cross-11 (x = 341, z = 6..8)
    const blockerGeo = new THREE.BoxGeometry(8, 8, 2).translate(341, 0, 7);
    accelerateGeometry(blockerGeo);
    const blockerMesh = new THREE.Mesh(blockerGeo, new THREE.MeshBasicMaterial());
    blockerMesh.updateMatrixWorld(true);

    const trunksBefore = Object.keys(draft.trunks).length;
    const outcome = resolveCrossOrphansUncapped!(draft, crossOrphans, {
        modelId: 'm',
        collectCrossPool: (d: SupportState, pos: { x: number; y: number }) => autoPlace.collectFanShaftPoints(d, pos, 9),
        tryRehostNearest: (dWithoutOld: SupportState, contact: { id: string; tipPos: { x: number; y: number; z: number }; origin?: string; tipDiameterMm?: number }, pool: FanShaftPoint[]) =>
            autoPlace.fanLeafToHost(
                contact.tipPos,
                'm',
                pool,
                new Set(),
                `auto-cross-${contact.id}`,
                8,
                8,
                60,
                12,
                dWithoutOld,
                undefined,
                (contact.origin as never) ?? 'overhang',
                'nearest',
                undefined,
                undefined,
                undefined,
                contact.tipDiameterMm,
            ),
        tryStandaloneTrunkFallback: (dWithoutOld: SupportState, contact: { tipPos: { x: number; y: number; z: number }; tipNormal?: { x: number; y: number; z: number } }) => {
            const built = buildTrunkData({
                tipPos: contact.tipPos,
                tipNormal: contact.tipNormal ?? { x: 0, y: 0, z: -1 },
                modelId: 'm',
                mesh: blockerMesh,
                ignoreGrid: true,
            });
            if (built.error || !built.root) return null;
            for (const seg of built.trunk.segments) {
                const start = seg.bottomJoint?.pos ?? { x: built.root.transform.pos.x, y: built.root.transform.pos.y, z: 1 };
                const end = seg.topJoint?.pos ?? built.trunk.contactCone?.pos;
                if (start && end && isShaftBlocked(start, end, (seg.diameter ?? 1) * 0.5 + 0.15, blockerMesh)) {
                    return null;
                }
            }
            let next = draftAddPrimitive(dWithoutOld, 'roots', built.root);
            next = draftAddEntity(next, 'trunk', built.trunk);
            return { draft: next, entityId: built.trunk.id };
        },
        mesh: blockerMesh,
    });

    assert.ok(outcome.resolvedCount >= 11, `expected >= 11 resolved (10 nearest + 1 trunk), got ${outcome.resolvedCount}`);
    assert.equal(outcome.standaloneTrunkCount, 1, 'unresolvable open-plate tip falls back to standalone trunk');
    assert.equal(outcome.culledCount, 1, 'mesh-blocked tip culls cleanly');
    assert.equal(Object.keys(outcome.draft.trunks).length, trunksBefore + 1);
    assert.equal(outcome.draft.leaves['l-cross-11'], undefined);
    assert.equal(outcome.draft.knots['k-cross-11'], undefined);

    const check = autoPlace.validateAndCullOrphans(outcome.draft, undefined, 'm');
    const remainingCross = check.orphans.filter((o) => o.reason === 'cross');
    assert.equal(remainingCross.length, 0, 'zero remaining cross orphans after uncapped repair');
});

// ---------------------------------------------------------------------------
// 4I2-4 Tests (Wave H Cross-Orphan Repair, preResolvedTip, Branch Cascade & Analytics)
// ---------------------------------------------------------------------------

function makeMergedMesh4I2(geoms: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const normalized = geoms.map((g) => {
        const nonIdx = g.index ? g.toNonIndexed() : g;
        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', nonIdx.getAttribute('position'));
        return posOnly;
    });
    const soup = normalized.length === 1 ? normalized[0] : mergeGeometries(normalized)!;
    soup.computeVertexNormals();
    accelerateGeometry(soup);
    const mesh = new THREE.Mesh(soup, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeDownwardSpikeGeometry4I2(
    cx: number,
    cy: number,
    zBottom: number,
    zTop: number,
    rBottom: number,
    rTop: number,
    segments = 12,
): THREE.BufferGeometry {
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const topRing: Array<[number, number, number]> = [];
    const botRing: Array<[number, number, number]> = [];
    for (let i = 0; i < segments; i++) {
        const ang = (i / segments) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        topRing.push([cx + c * rTop, cy + s * rTop, zTop]);
        botRing.push([cx + c * rBottom, cy + s * rBottom, zBottom]);
    }
    const topCenter: [number, number, number] = [cx, cy, zTop];
    const botCenter: [number, number, number] = [cx, cy, zBottom];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        pushTri(topCenter, topRing[i], topRing[next]);
        if (rBottom > 1e-6) {
            pushTri(botCenter, botRing[next], botRing[i]);
            pushTri(botRing[i], botRing[next], topRing[next]);
            pushTri(botRing[i], topRing[next], topRing[i]);
        } else {
            pushTri(botCenter, topRing[next], topRing[i]);
        }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return geom;
}

function rectOverhangIsland4I2(
    id: string,
    cx: number,
    cy: number,
    hx: number,
    hy: number,
    z: number,
    over: Partial<DetectedIsland> = {},
): DetectedIsland {
    const pts: Array<{ x: number; y: number; z?: number }> = [];
    for (let x = cx - hx; x <= cx + hx + 1e-9; x += 0.25) {
        for (let y = cy - hy; y <= cy + hy + 1e-9; y += 0.25) {
            pts.push({ x, y, z });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(cx, cy, z),
        baseZ: z,
        areaMm2: (2 * hx) * (2 * hy),
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(pts),
        ...over,
    };
}

test('4I2-4: fanLeafToHost with preResolvedTip on z=8 spike tip beneath z=10/z=22 ceiling does not snap +2..14 mm upward or -0.5 mm downward', () => {
    initializeBVH();
    setSettings(createDefaultSettings());

    // Case A: Overhanging ceiling at z = 10 above spike tip at (0, 0, 8).
    const ceil10Mesh = makeMergedMesh4I2([
        new THREE.BoxGeometry(2.5, 2.5, 1.0).translate(0, 0, 10.5),
    ]);
    const draftA = trunkDraft('host-a', 2.0, 0, 0, 20);
    const spA: FanShaftPoint = {
        hostTypeId: 'trunk',
        hostId: 'host-a',
        segmentId: 'seg-host-a',
        t: 5 / 20,
        pos: { x: 2.0, y: 0, z: 5.0 },
        diameter: 1.0,
    };
    const res10 = autoPlace.fanLeafToHost(
        { x: 0, y: 0, z: 8.0 },
        'm',
        [spA],
        new Set(),
        'pre-ceil10',
        6,
        6,
        60,
        12,
        draftA,
        ceil10Mesh,
        'island',
        'nearest',
        undefined,
        undefined,
        undefined,
        0.28,
        undefined,
        { preResolvedTip: true, preResolvedNormal: { x: 0, y: 0, z: -1 } } as never,
    );
    assert.equal(res10.ok, true, 'preResolvedTip leaf must attach under z=10 ceiling');
    if (res10.ok) {
        assert.equal(res10.kind, 'leaf');
        const leaf = res10.draft.leaves[res10.entityId];
        assert.ok(leaf, 'created leaf present');
        assert.ok(
            Math.abs(leaf.contactCone.pos.z - 8.0) < 1e-6,
            `expected tip z=8.0 (must not snap +2 mm to ceiling z=10), got z=${leaf.contactCone.pos.z}`,
        );
        assert.ok(
            (leaf.contactCone.surfaceNormal?.z ?? 0) < -0.9,
            `preserved preResolvedNormal downward on surfaceNormal, got ${JSON.stringify(leaf.contactCone.surfaceNormal)}`,
        );
    }

    // Also verify a non-vertical preResolvedNormal is preserved verbatim when !resolved.hit.
    const tiltedRes = autoPlace.fanLeafToHost(
        { x: 0, y: 0, z: 8.0 },
        'm',
        [spA],
        new Set(),
        'pre-ceil10-tilted',
        6,
        6,
        60,
        12,
        draftA,
        ceil10Mesh,
        'island',
        'nearest',
        undefined,
        undefined,
        undefined,
        0.28,
        undefined,
        { preResolvedTip: true, preResolvedNormal: { x: 0, y: -0.258819, z: -0.965926 } } as never,
    );
    assert.equal(tiltedRes.ok, true, 'preResolvedTip leaf with tilted preResolvedNormal attaches under z=10 ceiling');
    if (tiltedRes.ok) {
        const leaf = tiltedRes.draft.leaves[tiltedRes.entityId];
        assert.ok(leaf, 'created tilted leaf present');
        assert.ok(Math.abs(leaf.contactCone.pos.z - 8.0) < 1e-6);
        assert.ok(
            Math.abs((leaf.contactCone.surfaceNormal?.y ?? 0) - (-0.258819)) < 1e-4
            && Math.abs((leaf.contactCone.surfaceNormal?.z ?? 0) - (-0.965926)) < 1e-4,
            `expected tilted preResolvedNormal preserved, got ${JSON.stringify(leaf.contactCone.surfaceNormal)}`,
        );
    }

    // Case B: High overhanging ceiling at z = 22 above spike tip at (0, 0, 8).
    const ceil22Mesh = makeMergedMesh4I2([
        new THREE.BoxGeometry(2.5, 2.5, 1.0).translate(0, 0, 22.5),
    ]);
    const res22 = autoPlace.fanLeafToHost(
        { x: 0, y: 0, z: 8.0 },
        'm',
        [spA],
        new Set(),
        'pre-ceil22',
        6,
        6,
        60,
        12,
        draftA,
        ceil22Mesh,
        'island',
        'nearest',
        undefined,
        undefined,
        undefined,
        0.28,
        undefined,
        { preResolvedTip: true, preResolvedNormal: { x: 0, y: 0, z: -1 } } as never,
    );
    assert.equal(res22.ok, true, 'preResolvedTip leaf must attach under z=22 ceiling');
    if (res22.ok) {
        const leaf = res22.draft.leaves[res22.entityId];
        assert.ok(leaf, 'created leaf present');
        assert.ok(
            Math.abs(leaf.contactCone.pos.z - 8.0) < 1e-6,
            `expected tip z=8.0 (must not teleport +14 mm to z=22), got z=${leaf.contactCone.pos.z}`,
        );
    }

    // Case C: Sub-surface tab at (0.03, 0, z=7.5) (-0.5 mm downward) must not pull tip down to z=7.5.
    const downTabMesh = makeMergedMesh4I2([
        new THREE.BoxGeometry(2.5, 2.5, 1.0).translate(0, 0, 10.5),
        new THREE.BoxGeometry(0.48, 0.2, 0.1).translate(0.26, 0, 7.55), // underside z = 7.50 at x in [0.02, 0.50]
    ]);
    const draftC = trunkDraft('host-c', -2.0, 0, 0, 20);
    const spC: FanShaftPoint = {
        hostTypeId: 'trunk',
        hostId: 'host-c',
        segmentId: 'seg-host-c',
        t: 4.5 / 20,
        pos: { x: -2.0, y: 0, z: 4.5 },
        diameter: 1.0,
    };
    const resDown = autoPlace.fanLeafToHost(
        { x: 0, y: 0, z: 8.0 },
        'm',
        [spC],
        new Set(),
        'pre-down05',
        6,
        6,
        60,
        12,
        draftC,
        downTabMesh,
        'island',
        'nearest',
        undefined,
        undefined,
        undefined,
        0.28,
        undefined,
        { preResolvedTip: true, preResolvedNormal: { x: 0, y: 0, z: -1 } } as never,
    );
    assert.equal(resDown.ok, true, 'preResolvedTip leaf must attach cleanly');
    if (resDown.ok) {
        const leaf = resDown.draft.leaves[resDown.entityId];
        assert.ok(leaf, 'created leaf present');
        assert.ok(
            Math.abs(leaf.contactCone.pos.z - 8.0) < 1e-6,
            `expected tip z=8.0 (must not snap -0.5 mm down to z=7.5), got z=${leaf.contactCone.pos.z}`,
        );
    }
});

test('4I2-4: resolveCrossOrphansUncapped cascade-deletes branch brace, peer knot, kickstand, kickstand root, and segment knots with 0 dangling refs', async () => {
    setSettings(createDefaultSettings());
    const lcMod = await import('../autoSupport/leafConsolidation') as Record<string, unknown>;
    const resolveCrossOrphansUncapped = lcMod.resolveCrossOrphansUncapped as (
        draft: SupportState,
        crossOrphans: Array<{ id: string; kind: 'leaf' | 'branch'; reason: string; hostId?: string; knotId?: string }>,
        opts: Record<string, unknown>,
    ) => { draft: SupportState; resolvedCount: number; culledCount: number; standaloneTrunkCount: number };

    const draft = emptyDraft();
    const addTrunk = (id: string, x: number, y: number) => {
        draft.roots[`r-${id}`] = {
            id: `r-${id}`,
            modelId: 'm',
            transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        } as never;
        draft.trunks[id] = {
            id,
            modelId: 'm',
            rootId: `r-${id}`,
            origin: 'island',
            segments: [{
                id: `seg-${id}`,
                diameter: 1.2,
                bottomJoint: { id: `${id}-b`, pos: { x, y, z: 0 }, diameter: 1.2 },
                topJoint: { id: `${id}-t`, pos: { x, y, z: 22 }, diameter: 1.2 },
            }],
            contactCone: {
                id: `c-${id}`,
                pos: { x, y, z: 22.5 },
                normal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;
    };

    addTrunk('T-old', 0, 0);
    addTrunk('T-blk', 2.0, 0);
    addTrunk('T-clr', 4.0, 0);
    addTrunk('T-peer', -3.0, 0);

    // Crossing branch hosted on T-old crossing T-blk to reach (4.5, 0, 15.5)
    draft.knots['k-b-parent'] = {
        id: 'k-b-parent',
        parentShaftId: 'seg-T-old',
        t: 10 / 22,
        pos: { x: 0, y: 0, z: 10 },
        diameter: 1.3,
    } as never;
    draft.branches['b-cross'] = {
        id: 'b-cross',
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: 'k-b-parent',
        segments: [
            {
                id: 'seg-b-1',
                diameter: 0.9,
                bottomJoint: { id: 'jb-1b', pos: { x: 0, y: 0, z: 10 }, diameter: 0.9 },
                topJoint: { id: 'jb-1t', pos: { x: 2.25, y: 0, z: 12.75 }, diameter: 0.9 },
            },
            {
                id: 'seg-b-2',
                diameter: 0.9,
                bottomJoint: { id: 'jb-2b', pos: { x: 2.25, y: 0, z: 12.75 }, diameter: 0.9 },
                topJoint: { id: 'jb-2t', pos: { x: 4.5, y: 0, z: 15.0 }, diameter: 0.9 },
            },
        ],
        contactCone: {
            id: 'c-b-cross',
            pos: { x: 4.5, y: 0, z: 15.5 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.30, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;

    // Segment knots on removed branch
    draft.knots['k-b-seg1'] = { id: 'k-b-seg1', parentShaftId: 'seg-b-1', t: 0.5, pos: { x: 1.125, y: 0, z: 11.375 }, diameter: 1.0 } as never;
    draft.knots['k-b-seg2'] = { id: 'k-b-seg2', parentShaftId: 'seg-b-2', t: 0.4, pos: { x: 3.15, y: 0, z: 13.65 }, diameter: 1.0 } as never;
    draft.knots['k-b-extra'] = { id: 'k-b-extra', parentShaftId: 'seg-b-2', t: 0.8, pos: { x: 4.05, y: 0, z: 14.55 }, diameter: 1.0 } as never;

    // Brace from branch segment knot to orphaned peer trunk knot
    draft.knots['k-peer-only'] = { id: 'k-peer-only', parentShaftId: 'seg-T-peer', t: 0.5, pos: { x: -3.0, y: 0, z: 11.0 }, diameter: 1.3 } as never;
    draft.braces['br-cross'] = {
        id: 'br-cross',
        modelId: 'm',
        startKnotId: 'k-b-seg1',
        endKnotId: 'k-peer-only',
        profile: { diameter: 0.8 },
    } as never;

    // Kickstand on branch segment knot owning dedicated root
    draft.roots['r-ks-cross'] = {
        id: 'r-ks-cross',
        modelId: 'm',
        transform: { pos: { x: 3.5, y: 3.5, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2.0,
        diskHeight: 0.5,
        coneHeight: 0.5,
    } as never;
    draft.kickstands['ks-cross'] = {
        id: 'ks-cross',
        modelId: 'm',
        rootId: 'r-ks-cross',
        hostKnotId: 'k-b-seg2',
        hostSegmentId: 'seg-b-2',
        hostMinT: 0.4,
        segments: [{
            id: 'seg-ks-cross',
            diameter: 0.9,
            bottomJoint: { id: 'jks-b', pos: { x: 3.5, y: 3.5, z: 0 }, diameter: 0.9 },
            topJoint: { id: 'jks-t', pos: { x: 3.15, y: 0, z: 13.65 }, diameter: 0.9 },
        }],
        profile: { bodyDiameterMm: 0.9, terminalStartDiameterMm: 0.9, terminalEndDiameterMm: 0.9 },
    } as never;

    // Unrelated peer brace & kickstand that MUST survive
    draft.knots['k-peer-keep-a'] = { id: 'k-peer-keep-a', parentShaftId: 'seg-T-peer', t: 0.3, pos: { x: -3.0, y: 0, z: 6.6 }, diameter: 1.3 } as never;
    draft.knots['k-peer-keep-b'] = { id: 'k-peer-keep-b', parentShaftId: 'seg-T-clr', t: 0.3, pos: { x: 4.0, y: 0, z: 6.6 }, diameter: 1.3 } as never;
    draft.braces['br-keep'] = {
        id: 'br-keep',
        modelId: 'm',
        startKnotId: 'k-peer-keep-a',
        endKnotId: 'k-peer-keep-b',
        profile: { diameter: 0.8 },
    } as never;
    draft.roots['r-ks-keep'] = {
        id: 'r-ks-keep',
        modelId: 'm',
        transform: { pos: { x: -5.0, y: 2.0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2.0,
        diskHeight: 0.5,
        coneHeight: 0.5,
    } as never;
    draft.knots['k-ks-keep'] = { id: 'k-ks-keep', parentShaftId: 'seg-T-peer', t: 0.2, pos: { x: -3.0, y: 0, z: 4.4 }, diameter: 1.3 } as never;
    draft.kickstands['ks-keep'] = {
        id: 'ks-keep',
        modelId: 'm',
        rootId: 'r-ks-keep',
        hostKnotId: 'k-ks-keep',
        hostSegmentId: 'seg-T-peer',
        hostMinT: 0.2,
        segments: [{
            id: 'seg-ks-keep',
            diameter: 0.9,
            bottomJoint: { id: 'jks2-b', pos: { x: -5.0, y: 2.0, z: 0 }, diameter: 0.9 },
            topJoint: { id: 'jks2-t', pos: { x: -3.0, y: 0, z: 4.4 }, diameter: 0.9 },
        }],
        profile: { bodyDiameterMm: 0.9, terminalStartDiameterMm: 0.9, terminalEndDiameterMm: 0.9 },
    } as never;

    const outcome = resolveCrossOrphansUncapped(
        draft,
        [{ id: 'b-cross', kind: 'branch', reason: 'cross', hostId: 'T-old', knotId: 'k-b-parent' }],
        {
            modelId: 'm',
            collectCrossPool: (d: SupportState, pos: { x: number; y: number }) => autoPlace.collectFanShaftPoints(d, pos, 9),
            tryRehostNearest: (dWithoutOld: SupportState, contact: { id: string; tipPos: { x: number; y: number; z: number }; origin?: string; tipDiameterMm?: number }, pool: FanShaftPoint[]) =>
                autoPlace.fanLeafToHost(
                    contact.tipPos,
                    'm',
                    pool,
                    new Set(),
                    `auto-cross-${contact.id}`,
                    8,
                    8,
                    60,
                    12,
                    dWithoutOld,
                    undefined,
                    (contact.origin as never) ?? 'overhang',
                    'nearest',
                    undefined,
                    undefined,
                    undefined,
                    contact.tipDiameterMm,
                ),
        },
    );

    assert.equal(outcome.resolvedCount, 1);
    const next = outcome.draft;
    assert.equal(next.branches['b-cross'], undefined, 'old crossing branch removed');
    assert.equal(next.braces['br-cross'], undefined, 'brace on deleted branch must be cascade-deleted');
    assert.equal(next.knots['k-peer-only'], undefined, 'orphaned peer trunk knot must be cascade-deleted');
    assert.equal(next.kickstands['ks-cross'], undefined, 'kickstand on deleted branch must be cascade-deleted');
    assert.equal(next.roots['r-ks-cross'], undefined, 'unclaimed kickstand root must be deleted');
    assert.equal(next.knots['k-b-parent'], undefined, 'unreferenced parent knot deleted');
    assert.equal(next.knots['k-b-seg1'], undefined, 'branch segment knot 1 deleted');
    assert.equal(next.knots['k-b-seg2'], undefined, 'branch segment knot 2 deleted');
    assert.equal(next.knots['k-b-extra'], undefined, 'extra branch segment knot deleted');

    assert.ok(next.braces['br-keep'], 'unrelated brace preserved');
    assert.ok(next.kickstands['ks-keep'], 'unrelated kickstand preserved');
    assert.ok(next.roots['r-ks-keep'], 'unrelated kickstand root preserved');

    // Verify 0 dangling references across entire draft
    const validShaftIds = new Set<string>();
    for (const [tid, t] of Object.entries(next.trunks)) {
        validShaftIds.add(tid);
        for (const s of t.segments) validShaftIds.add(s.id);
    }
    for (const [bid, b] of Object.entries(next.branches)) {
        validShaftIds.add(bid);
        for (const s of b.segments) validShaftIds.add(s.id);
    }
    for (const [kid, k] of Object.entries(next.knots)) {
        assert.ok(validShaftIds.has(k.parentShaftId), `dangling knot ${kid} -> ${k.parentShaftId}`);
    }
    for (const [brid, br] of Object.entries(next.braces)) {
        assert.ok(next.knots[br.startKnotId], `dangling brace ${brid} startKnotId ${br.startKnotId}`);
        assert.ok(next.knots[br.endKnotId], `dangling brace ${brid} endKnotId ${br.endKnotId}`);
    }
    for (const [ksid, ks] of Object.entries(next.kickstands)) {
        assert.ok(next.knots[ks.hostKnotId], `dangling kickstand ${ksid} hostKnotId ${ks.hostKnotId}`);
        assert.ok(next.roots[ks.rootId], `dangling kickstand ${ksid} rootId ${ks.rootId}`);
    }
    for (const [lid, lf] of Object.entries(next.leaves)) {
        assert.ok(next.knots[lf.parentKnotId], `dangling leaf ${lid} parentKnotId ${lf.parentKnotId}`);
    }
    for (const [bid, br] of Object.entries(next.branches)) {
        assert.ok(next.knots[br.parentKnotId], `dangling branch ${bid} parentKnotId ${br.parentKnotId}`);
    }
    for (const [tid, tr] of Object.entries(next.trunks)) {
        assert.ok(next.roots[tr.rootId], `dangling trunk ${tid} rootId ${tr.rootId}`);
    }
});

test('4I2-4: Phase 4 cross repair rescues occluded crossing contact via Rung 2 dogleg and Rung 3 cavity bridge instead of dropping to uncovered', () => {
    const prev = getSettings();
    try {
        setSettings(createDefaultSettings());

        // --- Part 1: Rung 2 silhouette dogleg rescue ---
        // Mid-low shelf at z = 7.5 (socketPos.z = 5.0) over occluder (y in [-1.8, 1.8], z in [0.5, 2.1]):
        // Rung 1 SmartPlacementV3 is blocked by the lower slab, while Rung 2 dogleg places bendJoint
        // at y = +/-2.5 mm, z = 2.5 (closest approach to slab edge >= 0.70 mm > 0.65 mm clearance).
        const doglegMesh = makeMergedMesh4I2([
            new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(12.0, 0, 8.5),  // underside z = 7.5
            new THREE.BoxGeometry(6.0, 3.6, 1.6).translate(12.0, 0, 1.3),  // z in [0.5, 2.1], y in [-1.8, 1.8]
            new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(26.0, 0, 16.0), // fresh island shelf
        ]);
        const modelId2 = 'm-4i2-rung2';
        setModelMesh(modelId2, doglegMesh);

        const base2 = emptyDraft();
        for (const [id, x] of [['T-old', 0], ['T-blk', 3.5]] as const) {
            base2.roots[`r-${id}`] = {
                id: `r-${id}`,
                modelId: modelId2,
                transform: { pos: { x, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
                diameter: 2.5,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never;
            base2.trunks[id] = {
                id,
                modelId: modelId2,
                rootId: `r-${id}`,
                origin: 'island',
                segments: [{
                    id: `seg-${id}`,
                    diameter: 1.2,
                    bottomJoint: { id: `${id}-b`, pos: { x, y: 0, z: 0 }, diameter: 1.2 },
                    topJoint: { id: `${id}-t`, pos: { x, y: 0, z: 22 }, diameter: 1.2 },
                }],
                contactCone: {
                    id: `c-${id}`,
                    pos: { x, y: 0, z: 22.5 },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
                },
            } as never;
        }
        base2.knots['k-cross-r2'] = { id: 'k-cross-r2', parentShaftId: 'seg-T-old', t: 3.0 / 22, pos: { x: 0, y: 0, z: 3.0 }, diameter: 1.2 } as never;
        base2.leaves['l-cross-r2'] = {
            id: 'l-cross-r2',
            modelId: modelId2,
            origin: 'minima',
            parentKnotId: 'k-cross-r2',
            contactCone: {
                id: 'c-cross-r2',
                pos: { x: 12.0, y: 0, z: 7.5 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;

        const islands2: DetectedIsland[] = [
            {
                id: 'isl-occ-r2',
                source: 'minima',
                contact: new THREE.Vector3(12.0, 0, 7.5),
                baseZ: 7.5,
                areaMm2: 0.5,
                surfaceNormal: { x: 0, y: 0, z: -1 },
            },
            {
                id: 'isl-fresh-r2',
                source: 'minima',
                contact: new THREE.Vector3(26.0, 0, 15.0),
                baseZ: 15.0,
                areaMm2: 0.5,
                surfaceNormal: { x: 0, y: 0, z: -1 },
            },
        ];

        try {
            const plan2 = autoPlace.computeAutoSupportPlan(
                islands2,
                modelId2,
                { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
                base2,
                doglegMesh,
            );
            assert.ok(plan2, 'Rung 2 plan computed');
            assert.equal(plan2.support.leaves['l-cross-r2'], undefined, 'crossing leaf removed');
            const rescuedR2Trunk = Object.values(plan2.support.trunks).find(
                (t) => t.contactCone && Math.hypot(t.contactCone.pos.x - 12.0, t.contactCone.pos.y) < 0.5 && Math.abs(t.contactCone.pos.z - 7.5) < 0.5,
            );
            assert.ok(rescuedR2Trunk, 'Rung 2 silhouette dogleg trunk rescued occluded crossing contact');
            assert.ok(rescuedR2Trunk.segments.length >= 2, 'dogleg trunk routes around lower occluder');
            const doglegRoot = plan2.support.roots[rescuedR2Trunk.rootId];
            assert.ok(doglegRoot && Math.abs(doglegRoot.transform.pos.y) >= 2.0, 'dogleg trunk root stepped outside occluder footprint');
            assert.equal(plan2.analytics.islandsUncovered, 0);
            assert.equal(plan2.analytics.forestReport?.scan?.uncoveredIslands, 0);
        } finally {
            setModelMesh(modelId2, null);
            clearSDFCacheForMesh(doglegMesh.uuid);
        }

        // --- Part 2: Rung 3 cavity bridge rescue when wide floor blocks dogleg too ---
        const cavityMesh = makeMergedMesh4I2([
            new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(12.5, 0, 15.0),  // underside z = 14.0
            new THREE.BoxGeometry(16.0, 16.0, 2.0).translate(12.5, 0, 9.0),  // wide floor top z = 10.0 (x in [4.5, 20.5])
            new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(30.0, 0, 15.0),  // fresh island shelf
        ]);
        const modelId3 = 'm-4i2-rung3';
        setModelMesh(modelId3, cavityMesh);

        const base3 = emptyDraft();
        for (const [id, x] of [['T-old', 0], ['T-blk', 3.5]] as const) {
            base3.roots[`r-${id}`] = {
                id: `r-${id}`,
                modelId: modelId3,
                transform: { pos: { x, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
                diameter: 2.5,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never;
            base3.trunks[id] = {
                id,
                modelId: modelId3,
                rootId: `r-${id}`,
                origin: 'island',
                segments: [{
                    id: `seg-${id}`,
                    diameter: 1.2,
                    bottomJoint: { id: `${id}-b`, pos: { x, y: 0, z: 0 }, diameter: 1.2 },
                    topJoint: { id: `${id}-t`, pos: { x, y: 0, z: 22 }, diameter: 1.2 },
                }],
                contactCone: {
                    id: `c-${id}`,
                    pos: { x, y: 0, z: 22.5 },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
                },
            } as never;
        }
        base3.knots['k-cross-r3'] = { id: 'k-cross-r3', parentShaftId: 'seg-T-old', t: 9 / 22, pos: { x: 0, y: 0, z: 9.0 }, diameter: 1.2 } as never;
        base3.leaves['l-cross-r3'] = {
            id: 'l-cross-r3',
            modelId: modelId3,
            origin: 'minima',
            parentKnotId: 'k-cross-r3',
            contactCone: {
                id: 'c-cross-r3',
                pos: { x: 12.5, y: 0, z: 14.0 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;

        const islands3: DetectedIsland[] = [
            {
                id: 'isl-occ-r3',
                source: 'minima',
                contact: new THREE.Vector3(12.5, 0, 14.0),
                baseZ: 14.0,
                areaMm2: 0.5,
                surfaceNormal: { x: 0, y: 0, z: -1 },
            },
            {
                id: 'isl-fresh-r3',
                source: 'minima',
                contact: new THREE.Vector3(30.0, 0, 14.0),
                baseZ: 14.0,
                areaMm2: 0.5,
                surfaceNormal: { x: 0, y: 0, z: -1 },
            },
        ];

        try {
            const plan3 = autoPlace.computeAutoSupportPlan(
                islands3,
                modelId3,
                { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
                base3,
                cavityMesh,
            );
            assert.ok(plan3, 'Rung 3 plan computed');
            assert.equal(plan3.support.leaves['l-cross-r3'], undefined, 'crossing leaf removed');
            const bridgedTwig = Object.values(plan3.support.twigs).find(
                (tw) => Math.hypot(tw.contactDiskB.pos.x - 12.5, tw.contactDiskB.pos.y) < 0.5 && Math.abs(tw.contactDiskB.pos.z - 14.0) < 0.5,
            );
            const bridgedStick = Object.values(plan3.support.sticks).find(
                (st) => Math.hypot(st.contactConeB.pos.x - 12.5, st.contactConeB.pos.y) < 0.5 && Math.abs(st.contactConeB.pos.z - 14.0) < 0.5,
            );
            assert.ok(bridgedTwig || bridgedStick, 'Rung 3 cavity bridge (twig/stick) rescued occluded crossing contact');
            assert.equal(plan3.analytics.islandsUncovered, 0);
            assert.equal(plan3.analytics.forestReport?.scan?.uncoveredIslands, 0);
        } finally {
            setModelMesh(modelId3, null);
            clearSDFCacheForMesh(cavityMesh.uuid);
        }
    } finally {
        setSettings(prev);
    }
});

test('4I2-4: Phase 4 cross-rehost preserves slimSpikeCandidateIds bodyDiameterMm <= 0.50 and maxBodyDiameterMm = 0.50', () => {
    const prev = getSettings();
    try {
        setSettings(createDefaultSettings());

        // Open-plate downward spike at (0, 0, 12.0) hanging from a ceiling deck at z = 13.5..15.5.
        // Pre-existing trunks in baseState:
        // - T-far at (-2.0, 0): closest open host (2.0 mm away) during Phase 2 -> spike attaches here as a slim leaf.
        // - T-mid at (-1.0, 0.70): starts slim (0.80 mm -> clear at placement), carries 2 leaves at maxAttachmentsPerTrunk=2
        //   so Phase 2 skips it, then Phase 4 computeForestDiameterProfile thickens T-mid into a `cross` obstacle!
        // - T-near at (+2.4, 0): loaded with 1 leaf (capacity remaining), thickens in Phase 4 -> receives `-rehost` leaf.
        const mesh = makeMergedMesh4I2([
            new THREE.BoxGeometry(10.0, 8.0, 2.0).translate(0, 0, 14.5), // underside z = 13.5
            makeDownwardSpikeGeometry4I2(0, 0, 12.0, 13.6, 0, 0.58, 12),
        ]);
        const modelId = 'm-4i2-slim-rehost';
        setModelMesh(modelId, mesh);

        const base = emptyDraft();
        const addBaseTrunk = (id: string, x: number, y: number, dia: number) => {
            base.roots[`r-${id}`] = {
                id: `r-${id}`,
                modelId,
                transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
                diameter: 2.5,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never;
            base.trunks[id] = {
                id,
                modelId,
                rootId: `r-${id}`,
                origin: 'island',
                segments: [{
                    id: `seg-${id}`,
                    diameter: dia,
                    bottomJoint: { id: `${id}-b`, pos: { x, y, z: 0 }, diameter: dia },
                    topJoint: { id: `${id}-t`, pos: { x, y, z: 11.5 }, diameter: dia },
                }],
                contactCone: {
                    id: `c-${id}`,
                    pos: { x, y, z: 13.5 },
                    normal: { x: 0, y: 0, z: -1 },
                    surfaceNormal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: dia, lengthMm: 2, penetrationMm: 0 },
                },
            } as never;
        };
        addBaseTrunk('T-far', -2.0, 0, 0.9);
        addBaseTrunk('T-mid', -1.0, 0.70, 0.80);
        addBaseTrunk('T-near', 2.4, 0, 1.0);

        // Give T-mid 2 leaves (at maxAttachmentsPerTrunk = 2) so it thickens in Phase 4 and cannot accept spike-open.
        for (const [idx, ly] of [[1, 2.5], [2, -1.2]] as const) {
            const kid = `k-mid-${idx}`;
            base.knots[kid] = { id: kid, parentShaftId: 'seg-T-mid', t: 11.0 / 11.5, pos: { x: -1.0, y: 0.70, z: 11.0 }, diameter: 0.9 } as never;
            base.leaves[`l-mid-${idx}`] = {
                id: `l-mid-${idx}`,
                modelId,
                origin: 'overhang',
                parentKnotId: kid,
                contactCone: {
                    id: `c-mid-${idx}`,
                    pos: { x: -1.0, y: ly, z: 13.5 },
                    normal: { x: 0, y: 0, z: -1 },
                    surfaceNormal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.80, lengthMm: 2, penetrationMm: 0 },
                },
            } as never;
        }
        // Give T-near 1 leaf (capacity left for 1 more) so T-near also carries load > 1.0 mm after resize.
        base.knots['k-near-1'] = { id: 'k-near-1', parentShaftId: 'seg-T-near', t: 11.0 / 11.5, pos: { x: 2.4, y: 0, z: 11.0 }, diameter: 1.1 } as never;
        base.leaves['l-near-1'] = {
            id: 'l-near-1',
            modelId,
            origin: 'overhang',
            parentKnotId: 'k-near-1',
            contactCone: {
                id: 'c-near-1',
                pos: { x: 2.4, y: 1.8, z: 13.5 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.0, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;

        const islands: DetectedIsland[] = [
            {
                id: 'spike-open-rehost',
                source: 'minima',
                contact: new THREE.Vector3(0, 0, 12.0),
                baseZ: 12.0,
                areaMm2: 0.05,
                prominenceMm: 1.5,
            },
        ];

        try {
            const plan = autoPlace.computeAutoSupportPlan(
                islands,
                modelId,
                {
                    debugSkipAutoBracing: true,
                    stabilizationEnabled: false,
                    minimaReinforcementEnabled: false,
                    maxAttachmentsPerTrunk: 2,
                },
                base,
                mesh,
            );
            assert.ok(plan, 'plan computed');

            const spikeLeaf = Object.values(plan.support.leaves).find(
                (l) => l.contactCone && Math.hypot(l.contactCone.pos.x, l.contactCone.pos.y) < 0.4 && Math.abs(l.contactCone.pos.z - 12.0) < 0.4,
            );
            assert.ok(spikeLeaf, 'open-plate spike leaf present after Phase 4');
            assert.ok(
                spikeLeaf.contactCone.profile.bodyDiameterMm <= 0.50 + 1e-6,
                `expected slim spike bodyDiameterMm <= 0.50 after -rehost, got ${spikeLeaf.contactCone.profile.bodyDiameterMm}`,
            );
            assert.equal(
                spikeLeaf.contactCone.profile.maxBodyDiameterMm,
                0.50,
                'expected slim spike maxBodyDiameterMm === 0.50 after -rehost',
            );
            const rehostEntry = plan.analytics.forestReport?.trees
                .flatMap((t) => t.members)
                .find((m) => m.id.endsWith('-rehost'));
            assert.ok(rehostEntry, 'expected spike leaf to have gone through Phase 4 cross-rehost (-rehost ledger entry)');
        } finally {
            setModelMesh(modelId, null);
            clearSDFCacheForMesh(mesh.uuid);
        }
    } finally {
        setSettings(prev);
    }
});

test('4I2-4: Phase 4 post-cull re-closure recovers uncovered non-start islands honoring spikeTwigExclude and syncs plan.analytics & forestReport.scan', () => {
    const prev = getSettings();
    try {
        setSettings(createDefaultSettings());

        // 1) Unrecoverable culled cross orphan updates plan.analytics & forestReport.scan.
        const unrecMesh = makeMergedMesh4I2([
            new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(15.0, 0, 15.0),  // underside z = 14.0
            new THREE.BoxGeometry(24.0, 32.0, 1.2).translate(17.5, 0, 0.65), // wide floor top z = 1.25 (>12mm below 14.0 -> Rung 1/2/3 fail!)
            new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(34.0, 0, 15.0),  // clean shelf for changed=true
        ]);
        const modelA = 'm-4i2-analytics-sync';
        setModelMesh(modelA, unrecMesh);

        const baseA = emptyDraft();
        for (const [id, x] of [['T-old', 0], ['T-blk', 3.5]] as const) {
            baseA.roots[`r-${id}`] = {
                id: `r-${id}`,
                modelId: modelA,
                transform: { pos: { x, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
                diameter: 2.5,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never;
            baseA.trunks[id] = {
                id,
                modelId: modelA,
                rootId: `r-${id}`,
                origin: 'island',
                segments: [{
                    id: `seg-${id}`,
                    diameter: 1.2,
                    bottomJoint: { id: `${id}-b`, pos: { x, y: 0, z: 0 }, diameter: 1.2 },
                    topJoint: { id: `${id}-t`, pos: { x, y: 0, z: 22 }, diameter: 1.2 },
                }],
                contactCone: {
                    id: `c-${id}`,
                    pos: { x, y: 0, z: 22.5 },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
                },
            } as never;
        }
        baseA.knots['k-cross-unrec'] = { id: 'k-cross-unrec', parentShaftId: 'seg-T-old', t: 9 / 22, pos: { x: 0, y: 0, z: 9.0 }, diameter: 1.2 } as never;
        baseA.leaves['l-cross-unrec'] = {
            id: 'l-cross-unrec',
            modelId: modelA,
            origin: 'minima',
            parentKnotId: 'k-cross-unrec',
            contactCone: {
                id: 'c-cross-unrec',
                pos: { x: 15.0, y: 0, z: 14.0 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;

        const islandsA: DetectedIsland[] = [
            {
                id: 'isl-unrec',
                source: 'minima',
                contact: new THREE.Vector3(15.0, 0, 14.0),
                baseZ: 14.0,
                areaMm2: 1.0,
                surfaceNormal: { x: 0, y: 0, z: -1 },
            },
            {
                id: 'isl-fresh-a',
                source: 'minima',
                contact: new THREE.Vector3(34.0, 0, 14.0),
                baseZ: 14.0,
                areaMm2: 1.0,
                surfaceNormal: { x: 0, y: 0, z: -1 },
            },
        ];

        try {
            const planA = autoPlace.computeAutoSupportPlan(
                islandsA,
                modelA,
                { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
                baseA,
                unrecMesh,
            );
            assert.ok(planA, 'planA computed');
            assert.equal(planA.support.leaves['l-cross-unrec'], undefined, 'unrecoverable cross leaf culled');
            assert.equal(planA.analytics.islandsUncovered, 1, 'analytics.islandsUncovered must reflect Phase 4 cull');
            assert.ok(planA.analytics.areaCoverage < 0.6, `analytics.areaCoverage must drop to ~0.5, got ${planA.analytics.areaCoverage}`);
            assert.equal(planA.analytics.forestReport?.scan?.uncoveredIslands, 1, 'forestReport.scan.uncoveredIslands must match analytics');
        } finally {
            setModelMesh(modelA, null);
            clearSDFCacheForMesh(unrecMesh.uuid);
        }

        // 2) Non-start overhang island re-closed after culledTotal > 0 even when a nearby spike twig sits within 4 mm.
        //    Here isl-unrec-b at (15,0,14) triggers culledTotal=1, while non-start oh-nonstart-b at (37,0,14)
        //    loses its invalid leaf (l-blocked-oh) and must NOT be fooled by spike-near-oh's twig at (34.5,0,12.2).
        const recloseMesh = makeMergedMesh4I2([
            new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(15.0, 0, 15.0),
            new THREE.BoxGeometry(24.0, 32.0, 1.2).translate(17.5, 0, 0.65),
            new THREE.BoxGeometry(4.0, 4.0, 2.0).translate(36.0, 0, 15.0),    // underside z = 14.0 (x in [34,38])
            makeDownwardSpikeGeometry4I2(34.5, 0, 12.2, 13.6, 0, 0.58, 12),   // spike twig within 2.5 mm of x=37
            new THREE.BoxGeometry(2.5, 2.5, 2.0).translate(34.5, 0, 8.2),     // lower floor top z=9.2 under spike ONLY (x in [33.25, 35.75])
        ]);
        const modelB = 'm-4i2-reclose-nonstart';
        setModelMesh(modelB, recloseMesh);

        const baseB = emptyDraft();
        for (const [id, x] of [['T-old', 0], ['T-blk', 3.5]] as const) {
            baseB.roots[`r-${id}`] = {
                id: `r-${id}`,
                modelId: modelB,
                transform: { pos: { x, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
                diameter: 2.5,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never;
            baseB.trunks[id] = {
                id,
                modelId: modelB,
                rootId: `r-${id}`,
                origin: 'island',
                segments: [{
                    id: `seg-${id}`,
                    diameter: 1.2,
                    bottomJoint: { id: `${id}-b`, pos: { x, y: 0, z: 0 }, diameter: 1.2 },
                    topJoint: { id: `${id}-t`, pos: { x, y: 0, z: 22 }, diameter: 1.2 },
                }],
                contactCone: {
                    id: `c-${id}`,
                    pos: { x, y: 0, z: 22.5 },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
                },
            } as never;
        }
        baseB.knots['k-cross-b1'] = { id: 'k-cross-b1', parentShaftId: 'seg-T-old', t: 9 / 22, pos: { x: 0, y: 0, z: 9.0 }, diameter: 1.2 } as never;
        baseB.leaves['l-cross-b1'] = {
            id: 'l-cross-b1',
            modelId: modelB,
            origin: 'minima',
            parentKnotId: 'k-cross-b1',
            contactCone: {
                id: 'c-cross-b1',
                pos: { x: 15.0, y: 0, z: 14.0 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;

        // Drift leaf on oh-nonstart-b: knot sits at x=38.5 (3.0 mm drifted from T-old2 at x=41.5, span 2.5 <= 3.2 mm
        // so closer-rehost skips it and validateAndCullOrphans culls it as `drift` without requeue).
        // That leaves oh-nonstart-b uncovered after Phase 3 ONLY if spike-near-oh's twig is excluded!
        baseB.roots['r-T-old2'] = {
            id: 'r-T-old2',
            modelId: modelB,
            transform: { pos: { x: 41.5, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        } as never;
        baseB.trunks['T-old2'] = {
            id: 'T-old2',
            modelId: modelB,
            rootId: 'r-T-old2',
            origin: 'island',
            segments: [{
                id: 'seg-T-old2',
                diameter: 1.2,
                bottomJoint: { id: 'T-old2-b', pos: { x: 41.5, y: 0, z: 0 }, diameter: 1.2 },
                topJoint: { id: 'T-old2-t', pos: { x: 41.5, y: 0, z: 22 }, diameter: 1.2 },
            }],
            contactCone: {
                id: 'c-T-old2',
                pos: { x: 41.5, y: 0, z: 22.5 },
                normal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;
        baseB.knots['k-shallow-oh'] = { id: 'k-shallow-oh', parentShaftId: 'seg-T-old2', t: 12.0 / 22, pos: { x: 38.5, y: 0, z: 12.0 }, diameter: 1.2 } as never;
        baseB.leaves['l-shallow-oh'] = {
            id: 'l-shallow-oh',
            modelId: modelB,
            origin: 'overhang',
            parentKnotId: 'k-shallow-oh',
            contactCone: {
                id: 'c-shallow-oh',
                pos: { x: 37.0, y: 0, z: 14.0 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0 },
            },
        } as never;

        const islandsB: DetectedIsland[] = [
            {
                id: 'isl-unrec-b',
                source: 'minima',
                contact: new THREE.Vector3(15.0, 0, 14.0),
                baseZ: 14.0,
                areaMm2: 1.0,
                surfaceNormal: { x: 0, y: 0, z: -1 },
            },
            rectOverhangIsland4I2('oh-nonstart-b', 37.0, 0, 0.75, 0.75, 14.0, { startIsland: false }),
            {
                id: 'spike-near-oh',
                source: 'minima',
                contact: new THREE.Vector3(34.5, 0, 12.2),
                baseZ: 12.2,
                areaMm2: 0.05,
                prominenceMm: 1.4,
            },
        ];

        try {
            const planB = autoPlace.computeAutoSupportPlan(
                islandsB,
                modelB,
                { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
                baseB,
                recloseMesh,
                undefined,
                undefined,
                undefined,
                200,
            );
            assert.ok(planB, 'planB computed');
            assert.equal(planB.support.leaves['l-shallow-oh'], undefined, 'drift leaf culled in Phase 4');
            assert.ok(Object.keys(planB.support.twigs).length >= 1, 'spike-near-oh routed to a spike twig');
            const postCullEntry = [
                ...(planB.analytics.forestReport?.bareHosts ?? []),
                ...(planB.analytics.forestReport?.trees ?? []).map((t) => ({ id: t.hostId })),
                ...(planB.analytics.forestReport?.trees ?? []).flatMap((t) => t.members),
            ].find((entry) => entry.id.includes('-postcull'));
            assert.ok(postCullEntry, 'Phase 4 non-start post-cull re-closure placed support honoring spikeTwigExclude');
            const ohCoveredTips = [
                ...Object.values(planB.support.trunks).map((e) => e.contactCone?.pos),
                ...Object.values(planB.support.branches).map((e) => e.contactCone?.pos),
                ...Object.values(planB.support.leaves).map((e) => e.contactCone?.pos),
                ...Object.values(planB.support.sticks).flatMap((s) => [s.contactConeA?.pos, s.contactConeB?.pos]),
            ].filter((pos): pos is NonNullable<typeof pos> => !!pos && Math.hypot(pos.x - 37.0, pos.y) < 1.5 && Math.abs(pos.z - 14.0) < 0.5);
            assert.ok(ohCoveredTips.length >= 1, 'non-start overhang island oh-nonstart-b must be re-closed after Phase 4 cull (ignoring nearby spike twig)');
            assert.equal(planB.analytics.islandsUncovered, 1, 'only the truly unrecoverable island isl-unrec-b is counted uncovered');
            assert.equal(planB.analytics.forestReport?.scan?.uncoveredIslands, 1);
        } finally {
            setModelMesh(modelB, null);
            clearSDFCacheForMesh(recloseMesh.uuid);
        }
    } finally {
        setSettings(prev);
    }
});

test('4I3-4: buildTaperPathIndex / leafConeCrossesSupports avoids draft.sticks and draft.kickstands taper envelopes', async () => {
    setSettings(createDefaultSettings());
    const lcMod = await import('../autoSupport/leafConsolidation');
    const leafConeCrossesSupports = lcMod.leafConeCrossesSupports;

    // 1) draft.sticks: shaft + tapered contact cones
    const stickDraft = trunkDraft('T1', 0, 0, 0, 20, 1.0);
    stickDraft.sticks['st-1'] = {
        id: 'st-1',
        modelId: 'm',
        segments: [{
            id: 'st-seg-1',
            diameter: 1.0,
            bottomJoint: { id: 'st-bj', pos: { x: 1.2, y: 0, z: 11.5 }, diameter: 1.1 },
            topJoint: { id: 'st-tj', pos: { x: 1.2, y: 0, z: 14.5 }, diameter: 1.1 },
        }],
        contactConeA: {
            id: 'st-ca',
            pos: { x: 1.2, y: 0, z: 10.0 },
            normal: { x: 0, y: 0, z: 1 },
            surfaceNormal: { x: 0, y: 0, z: 1 },
            profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 1.0, lengthMm: 1.5, penetrationMm: 0 },
        },
        contactConeB: {
            id: 'st-cb',
            pos: { x: 1.2, y: 0, z: 16.0 },
            normal: { x: 0, y: 0, z: -1 },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 1.0, lengthMm: 1.5, penetrationMm: 0 },
        },
    } as never;

    assert.equal(
        leafConeCrossesSupports({ x: 0, y: 0, z: 12.0 }, { x: 2.4, y: 0, z: 14.0 }, 0.45, 0.14, stickDraft, 'T1'),
        true,
        'leaf cone crossing draft.sticks shaft must be detected',
    );
    assert.equal(
        leafConeCrossesSupports({ x: 0, y: 0, z: 14.2 }, { x: 2.4, y: 0, z: 16.2 }, 0.45, 0.14, stickDraft, 'T1'),
        true,
        'leaf cone crossing draft.sticks upper contactConeB taper must be detected',
    );
    assert.equal(
        leafConeCrossesSupports({ x: 0, y: 0, z: 12.0 }, { x: -2.4, y: 0, z: 14.0 }, 0.45, 0.14, stickDraft, 'T1'),
        false,
        'leaf cone clear of stick on opposite side stays allowed',
    );

    // 2) draft.kickstands: column + terminal taper ending at hostKnot.pos
    const ksDraft = trunkDraft('T2', 10, 0, 0, 20, 1.0);
    const ksBuilt = buildKickstandData({
        modelId: 'm',
        rootPos: { x: 13.0, y: 0, z: 0 },
        host: {
            segmentId: 'seg-T2',
            supportKind: 'trunk',
            t: 0.5,
            pos: { x: 10, y: 0, z: 10 },
            diameterMm: 1.0,
        },
        idSeed: 'taper-ks',
    });
    ksDraft.roots[ksBuilt.root.id] = ksBuilt.root as never;
    ksDraft.knots[ksBuilt.hostKnot.id] = ksBuilt.hostKnot as never;
    ksDraft.kickstands[ksBuilt.kickstand.id] = ksBuilt.kickstand as never;

    const j2Pos = ksBuilt.kickstand.segments[1].topJoint!.pos;
    assert.equal(
        leafConeCrossesSupports(
            { x: 10, y: 0, z: j2Pos.z - 0.5 },
            { x: j2Pos.x + 1.5, y: 0, z: j2Pos.z + 1.5 },
            0.45,
            0.14,
            ksDraft,
            'T2',
        ),
        true,
        'leaf cone crossing draft.kickstands shaft must be detected',
    );
    assert.equal(
        leafConeCrossesSupports(
            { x: 10, y: 0, z: 8.0 },
            { x: 13.0, y: 0, z: 10.5 },
            0.45,
            0.14,
            ksDraft,
            'T2',
        ),
        true,
        'leaf cone crossing draft.kickstands terminal taper segment (j3 -> hostKnot) must be detected',
    );
    assert.equal(
        leafConeCrossesSupports(
            { x: 10, y: 0, z: 8.0 },
            { x: 7.0, y: 0, z: 10.5 },
            0.45,
            0.14,
            ksDraft,
            'T2',
        ),
        false,
        'leaf cone clear of kickstand on opposite side stays allowed',
    );
});
