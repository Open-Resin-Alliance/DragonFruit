import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import { setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { MAX_LEAF_FALLBACK_SPAN_MM } from '../autoSupport/constants';
import * as autoPlace from '../autoSupport/autoPlace';
import type { FanShaftPoint } from '../autoSupport/autoPlace';
import type { SupportState } from '../types';
import { corpusEntry } from '../../../scripts/bench-auto-support-corpus';
import * as benchAutoSupports from '../../../scripts/bench-auto-supports';
import { footprintX, footprintY, footprintZ } from '../../volumeAnalysis/Islands/voxelFootprint';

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
