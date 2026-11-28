import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import { setSettings, getSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { MAX_LEAF_FALLBACK_SPAN_MM } from '../autoSupport/constants';
import { setModelMesh } from '../autoSupport/meshStore';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import { computeForestDiameterProfile } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { isShaftBlocked } from '../PlacementLogic/CollisionAvoidance';
import { draftAddEntity, draftAddPrimitive } from '../autoSupport/supportDraft';
import * as autoPlace from '../autoSupport/autoPlace';
import type { FanShaftPoint } from '../autoSupport/autoPlace';
import type { SupportState } from '../types';
import { corpusEntry } from '../../../scripts/bench-auto-support-corpus';
import * as benchAutoSupports from '../../../scripts/bench-auto-supports';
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

    // Box underside sits at z = 19.2 while raw target sits at z = 14.5.
    // Over host sample (0, 0, 12.0):
    //   raw span      = hypot(2.2, 2.5) = 3.33 mm (<= 4.5 branch threshold!)
    //   resolved span = hypot(2.2, 7.2) = 7.53 mm (> 5.9 slim-leaf cap!)
    const slabGeo = new THREE.BoxGeometry(20, 20, 1).translate(0, 0, 19.7);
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

    // Case A: tight reach where 7.53 mm exceeds even derived rescue (5.2 / sin(45°) = 7.35 mm).
    // Before 4C-1 this built a 7.53 mm Leaf; after 4C-1 it must refuse cleanly.
    const gatedOut = autoPlace.fanLeafToHost(
        { x: 2.2, y: 0, z: 14.5 },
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

    // Case B: wider reach (8 mm) must promote 7.53 mm to a Branch, never a 7.53 mm Leaf.
    const promoted = autoPlace.fanLeafToHost(
        { x: 2.2, y: 0, z: 14.5 },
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
    assert.equal(promoted.ok, true, '8 mm reach promotes resolved 7.53 mm span');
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
                    areaMm2: 0.05,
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
