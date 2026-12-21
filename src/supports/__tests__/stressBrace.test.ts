import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { createEmptySupportCollections } from '../supportTypeRegistry';
import type { SupportState } from '../types';
import { addTargetedStressBraces, BRACE_CANOPY_KEEP_OUT_MM } from '../autoBracing/autoBrace';
import { buttressTrunkWithKickstand, promoteOverloadedLeaf, tryPromoteMemberToStandaloneTrunk } from '../autoSupport/autoPlace';
import { createDefaultAutoBracingSettings } from '../autoBracing/settings';

function twoTrunks(distanceMm = 5): SupportState {
    const cone = (x: number, id: string) => ({
        id,
        pos: { x, y: 0, z: 22 },
        normal: { x: 0, y: 0, z: -1 },
        profile: {
            type: 'disk' as const,
            contactDiameterMm: 0.3,
            bodyDiameterMm: 1.0,
            lengthMm: 2.5,
            penetrationMm: 0,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.5,
            standoffAngleThreshold: Math.PI / 4,
        },
    });
    const trunk = (id: string, x: number, rootId: string, segId: string) => ({
        id,
        modelId: 'model-a',
        rootId,
        segments: [{
            id: segId,
            diameter: 1.0,
            bottomJoint: { id: `${segId}-b`, pos: { x, y: 0, z: 1 }, diameter: 1.0 },
            topJoint: { id: `${segId}-t`, pos: { x, y: 0, z: 20 }, diameter: 1.0 },
        }],
        contactCone: cone(x, `${id}-c`),
    });
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            rA: { id: 'rA', modelId: 'model-a', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2, diskHeight: 0.5, coneHeight: 0.5 },
            rB: { id: 'rB', modelId: 'model-a', transform: { pos: { x: distanceMm, y: 0, z: 0 } }, diameter: 2, diskHeight: 0.5, coneHeight: 0.5 },
        },
        trunks: {
            tA: trunk('tA', 0, 'rA', 'sA'),
            tB: trunk('tB', distanceMm, 'rB', 'sB'),
        },
    } as never;
}

test('a targeted stress brace spans the two requested supports with knots on their shafts', () => {
    const settings = createDefaultAutoBracingSettings();
    const result = addTargetedStressBraces(
        twoTrunks(),
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 5 }],
        settings,
        new Set(['model-a']),
    );

    assert.equal(result.changed, true);
    assert.equal(result.added, 1);
    assert.equal(result.skipped, 0);
    assert.equal(Object.keys(result.snapshot.braces).length, 1);
    assert.equal(Object.keys(result.snapshot.knots).length, 2);
    const brace = Object.values(result.snapshot.braces)[0]!;
    const start = result.snapshot.knots[brace.startKnotId]!;
    const end = result.snapshot.knots[brace.endKnotId]!;
    assert.equal(start.parentShaftId, 'sA');
    assert.equal(end.parentShaftId, 'sB');
    assert.ok(Math.abs(start.pos.z - 5) < 1e-9, `low knot at requested height, got ${start.pos.z}`);
    const hDist = Math.hypot(end.pos.x - start.pos.x, end.pos.y - start.pos.y);
    const vDist = Math.abs(end.pos.z - start.pos.z);
    const climbDeg = (Math.atan2(vDist, hDist) * 180) / Math.PI;
    assert.ok(climbDeg >= 40 - 1e-6, `stress brace must climb >= 40° diagonally, got ${climbDeg.toFixed(1)}°`);
});

test('a second pass does not duplicate the same brace', () => {
    const settings = createDefaultAutoBracingSettings();
    const first = addTargetedStressBraces(
        twoTrunks(),
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 5 }],
        settings,
        new Set(['model-a']),
    );
    const second = addTargetedStressBraces(
        first.snapshot,
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 5 }],
        settings,
        new Set(['model-a']),
    );

    assert.equal(second.added, 0);
    assert.equal(second.reasons.duplicate, 1);
    assert.equal(Object.keys(second.snapshot.braces).length, 1);
});

test('a member action finds a nearby host when no explicit partner is given', () => {
    const settings = createDefaultAutoBracingSettings();
    const result = addTargetedStressBraces(
        twoTrunks(4),
        [{ aEntityId: 'tA', atZMm: 6, near: { x: 0, y: 0, z: 10 } }],
        settings,
        new Set(['model-a']),
    );

    assert.equal(result.added, 1);
    assert.equal(Object.keys(result.snapshot.braces).length, 1);
});

test('no partner within the brace length is skipped, not invented', () => {
    const settings = { ...createDefaultAutoBracingSettings(), maxBraceLengthMm: 1 };
    const result = addTargetedStressBraces(
        twoTrunks(8),
        [{ aEntityId: 'tA', atZMm: 5, near: { x: 0, y: 0, z: 5 } }],
        settings,
        new Set(['model-a']),
    );

    assert.equal(result.added, 0);
    assert.equal(result.changed, false);
    assert.equal(result.reasons.noHost, 1);
});

test('an unknown entity is reported instead of creating an orphan brace', () => {
    const result = addTargetedStressBraces(
        twoTrunks(),
        [{ aEntityId: 'missing', bEntityId: 'tB', atZMm: 5 }],
        createDefaultAutoBracingSettings(),
        new Set(['model-a']),
    );

    assert.equal(result.added, 0);
    assert.equal(result.reasons.noEndpoints, 1);
    assert.equal(Object.keys(result.snapshot.knots).length, 0);
});

test('an overloaded leaf is promoted to a branch on the same host knot', () => {
    const snapshot = twoTrunks();
    const withLeaf = {
        ...snapshot,
        knots: {
            k1: { id: 'k1', parentShaftId: 'sA', t: 0.5, pos: { x: 0, y: 0, z: 10 }, diameter: 1 },
        },
        leaves: {
            l1: {
                id: 'l1',
                modelId: 'model-a',
                parentKnotId: 'k1',
                contactCone: {
                    id: 'l1-c',
                    pos: { x: 0.2, y: 0, z: 15 },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: {
                        type: 'disk' as const,
                        contactDiameterMm: 0.3,
                        bodyDiameterMm: 1.0,
                        lengthMm: 2.5,
                        penetrationMm: 0,
                        diskThicknessMm: 0.1,
                        maxStandoffMm: 1.5,
                        standoffAngleThreshold: Math.PI / 4,
                    },
                },
            },
        },
    } as never;

    const result = promoteOverloadedLeaf(withLeaf, 'l1', undefined, {});

    assert.equal(result.promoted, true, result.reason);
    assert.equal(Object.keys(result.draft.leaves).length, 0, 'leaf removed');
    assert.equal(Object.keys(result.draft.branches).length, 1, 'branch added');
    const branch = Object.values(result.draft.branches)[0]!;
    assert.equal(branch.parentKnotId, 'k1', 'same host knot');
    assert.ok(branch.segments.length > 0, 'branch has a real shaft');
});

test('promotion reports a missing leaf instead of mutating the draft', () => {
    const snapshot = twoTrunks();
    const result = promoteOverloadedLeaf(snapshot, 'missing', undefined, {});
    assert.equal(result.promoted, false);
    assert.equal(result.reason, 'missingLeaf');
    assert.equal(result.draft, snapshot);
});

test('a leaf pair resolves to the support trees that host it', () => {
    const base = twoTrunks(5);
    const withLeaves: SupportState = {
        ...base,
        knots: {
            kA: { id: 'kA', parentShaftId: 'sA', pos: { x: 0, y: 0, z: 12 }, diameter: 1 },
            kB: { id: 'kB', parentShaftId: 'sB', pos: { x: 5, y: 0, z: 12 }, diameter: 1 },
        },
        leaves: {
            leafA: {
                id: 'leafA', modelId: 'model-a', parentKnotId: 'kA',
                contactCone: { id: 'cA', pos: { x: 0, y: 0, z: 20 }, normal: { x: 0, y: 0, z: -1 }, profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2.5, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 } },
            },
            leafB: {
                id: 'leafB', modelId: 'model-a', parentKnotId: 'kB',
                contactCone: { id: 'cB', pos: { x: 5, y: 0, z: 20 }, normal: { x: 0, y: 0, z: -1 }, profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2.5, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 } },
            },
        },
    };
    const settings = createDefaultAutoBracingSettings();
    const result = addTargetedStressBraces(
        withLeaves,
        [{ aEntityId: 'leafA', bEntityId: 'leafB', atZMm: 5 }],
        settings,
        new Set(['model-a']),
    );

    assert.equal(result.added, 1);
    assert.equal(result.reasons.noEndpoints ?? 0, 0);
    const brace = Object.values(result.snapshot.braces)[0]!;
    const start = result.snapshot.knots[brace.startKnotId]!;
    const end = result.snapshot.knots[brace.endKnotId]!;
    assert.deepEqual([start.parentShaftId, end.parentShaftId].sort(), ['sA', 'sB']);
});


test('a targeted brace stays below the contact canopy', () => {
    const result = addTargetedStressBraces(
        twoTrunks(),
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 19.8 }],
        createDefaultAutoBracingSettings(),
        new Set(['model-a']),
    );
    assert.equal(result.added, 1);
    const brace = Object.values(result.snapshot.braces)[0]!;
    for (const knotId of [brace.startKnotId, brace.endKnotId]) {
        const knot = result.snapshot.knots[knotId]!;
        assert.ok(knot.pos.z <= 20 - BRACE_CANOPY_KEEP_OUT_MM + 1e-6,
            `brace knot ${knot.pos.z.toFixed(2)} stays ${BRACE_CANOPY_KEEP_OUT_MM}mm below the shaft top`);
    }
});

test('braces meeting the same shaft at the same rung share one knot', () => {
    const base = twoTrunks(4) as unknown as {
        roots: Record<string, unknown>;
        trunks: Record<string, unknown>;
    };
    const withThird = {
        ...(base as object),
        roots: {
            ...base.roots,
            rC: { id: 'rC', modelId: 'model-a', transform: { pos: { x: -4, y: 0, z: 0 } }, diameter: 2, diskHeight: 0.5, coneHeight: 0.5 },
        },
        trunks: {
            ...base.trunks,
            tC: {
                id: 'tC', modelId: 'model-a', rootId: 'rC',
                segments: [{
                    id: 'sC', diameter: 1.0,
                    bottomJoint: { id: 'sC-b', pos: { x: -4, y: 0, z: 1 }, diameter: 1.0 },
                    topJoint: { id: 'sC-t', pos: { x: -4, y: 0, z: 20 }, diameter: 1.0 },
                }],
                contactCone: {
                    id: 'tC-c', pos: { x: -4, y: 0, z: 22 }, normal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 1.0, lengthMm: 2.5, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
                },
            },
        },
    } as never;
    const settings = createDefaultAutoBracingSettings();

    const first = addTargetedStressBraces(
        withThird,
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 5 }],
        settings,
        new Set(['model-a']),
    );
    const second = addTargetedStressBraces(
        first.snapshot,
        [{ aEntityId: 'tA', bEntityId: 'tC', atZMm: 5 }],
        settings,
        new Set(['model-a']),
    );

    assert.equal(second.added, 1);
    const knotsOnA = Object.values(second.snapshot.knots).filter((k) => k.parentShaftId === 'sA');
    assert.equal(knotsOnA.length, 1, 'both braces meet A at one shared knot');
    const braces = Object.values(second.snapshot.braces);
    assert.equal(braces.length, 2);
    const sharedId = knotsOnA[0].id;
    assert.equal(
        braces.filter((b) => b.startKnotId === sharedId || b.endKnotId === sharedId).length,
        2,
        'both braces reference the shared knot',
    );
});


test('a trunk with no brace host gets a plate kickstand at a buttress angle', () => {
    const snapshot = twoTrunks();
    const result = buttressTrunkWithKickstand(snapshot, 'model-a', 'tA', 8);
    assert.equal(result.added, true, 'a buttress is added');
    const kickstand = Object.values(result.draft.kickstands)[0]!;
    assert.equal(kickstand.hostSegmentId, 'sA');
    const knot = result.draft.knots[kickstand.hostKnotId]!;
    assert.equal(knot.parentShaftId, 'sA');
    assert.ok(knot.pos.z <= 20 - 2.5 + 1e-6, 'the host knot stays below the canopy');
    const root = result.draft.roots[kickstand.rootId]!;
    const run = Math.hypot(root.transform.pos.x - knot.pos.x, root.transform.pos.y - knot.pos.y);
    const rise = knot.pos.z - root.transform.pos.z;
    const angleFromVertical = (Math.atan2(run, rise) * 180) / Math.PI;
    assert.ok(angleFromVertical >= 25 && angleFromVertical <= 50,
        `buttress leans 30-45° from vertical (got ${angleFromVertical.toFixed(1)}°)`);

    const again = buttressTrunkWithKickstand(result.draft, 'model-a', 'tA', 8);
    assert.equal(again.added, false, 'one buttress per trunk');
});

test('a stress buttress refuses an azimuth whose root-top span crosses a shelf', () => {
    const shelf = new THREE.BoxGeometry(30, 30, 0.5).toNonIndexed();
    shelf.translate(0, 0, 2.75);
    const mesh = new THREE.Mesh(shelf, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const blocked = buttressTrunkWithKickstand(twoTrunks(), 'model-a', 'tA', 8, mesh);
    assert.equal(blocked.added, false, 'the shelf crosses every root→first-joint span, so no buttress is accepted');
});

test('a capped-shaft strut can reach past the normal brace length', () => {
    const settings = createDefaultAutoBracingSettings();
    const narrow = { ...settings, maxBraceLengthMm: 8 };
    const result = addTargetedStressBraces(
        twoTrunks(12),
        [{ aEntityId: 'tA', atZMm: 8, near: { x: 0, y: 0, z: 8 }, maxSpanMm: 16 }],
        narrow,
        new Set(['model-a']),
    );
    assert.equal(result.added, 1, 'extended reach finds the 12mm neighbour');
    assert.equal(Object.keys(result.snapshot.braces).length, 1);
});

test('a capped shaft may take a second opposing kickstand strut, never a third', () => {
    const first = buttressTrunkWithKickstand(twoTrunks(), 'model-a', 'tA', 8);
    assert.equal(first.added, true);
    const second = buttressTrunkWithKickstand(first.draft, 'model-a', 'tA', 8, undefined, { allowAdditional: true });
    assert.equal(second.added, true, 'the second plate strut is allowed');
    assert.equal(Object.keys(second.draft.kickstands).length, 2);
    const third = buttressTrunkWithKickstand(second.draft, 'model-a', 'tA', 8, undefined, { allowAdditional: true });
    assert.equal(third.added, false, 'never more than two');
});

test('stress braces reject flat (< 38°) and overspan (> maxBraceLengthMm) links', () => {
    const settings = createDefaultAutoBracingSettings();
    // Two short trunks 5 mm apart with only 2.0 mm usable vertical band (z = 1..5.5, canopy keep-out 2.5 -> top 3.0)
    // cannot achieve >= 40° climb (needs >= 4.2 mm rise) and must be rejected rather than falling back to 0°.
    const shortTrunks = twoTrunks(5);
    shortTrunks.trunks.tA.segments[0]!.topJoint!.pos.z = 5.5;
    shortTrunks.trunks.tB.segments[0]!.topJoint!.pos.z = 5.5;
    const flatReject = addTargetedStressBraces(
        shortTrunks,
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 2 }],
        settings,
        new Set(['model-a']),
    );
    assert.equal(flatReject.added, 0, 'flat < 38° stress brace is rejected');
    assert.equal(Object.keys(flatReject.snapshot.braces).length, 0);

    // Trunks 10 mm apart require >= 13.05 mm 3D diagonal span at 40°, exceeding default 10 mm maxBraceLengthMm.
    const overspanReject = addTargetedStressBraces(
        twoTrunks(10),
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 5 }],
        settings,
        new Set(['model-a']),
    );
    assert.equal(overspanReject.added, 0, 'overspan > 10 mm stress brace is rejected');
    assert.equal(Object.keys(overspanReject.snapshot.braces).length, 0);
});

test('distant rocking trunks (25 mm apart) are rejected by stress braces and buttressed with a kickstand', () => {
    const settings = createDefaultAutoBracingSettings();
    const distant = twoTrunks(25);
    const braceAttempt = addTargetedStressBraces(
        distant,
        [{ aEntityId: 'tA', bEntityId: 'tB', atZMm: 10 }],
        settings,
        new Set(['model-a']),
    );
    assert.equal(braceAttempt.added, 0, 'no 25 mm horizontal tie between distant rocking trunks');
    assert.equal(Object.keys(braceAttempt.snapshot.braces).length, 0);

    const buttress = buttressTrunkWithKickstand(braceAttempt.snapshot, 'model-a', 'tA', 10);
    assert.equal(buttress.added, true, 'distant rocking trunk receives a plate kickstand instead');
    assert.equal(Object.keys(buttress.draft.kickstands).length, 1);
});

test('an overloaded stretched branch promotes to a 2nd standalone trunk and cleans up its unused parent knot', () => {
    const base = twoTrunks(20);
    const withStretchedBranch: SupportState = {
        ...base,
        knots: {
            kStretch: { id: 'kStretch', parentShaftId: 'sA', t: 0.4, pos: { x: 0, y: 0, z: 8 }, diameter: 1.0 },
        },
        branches: {
            bStretch: {
                id: 'bStretch',
                modelId: 'model-a',
                parentKnotId: 'kStretch',
                segments: [{
                    id: 'sbStretch',
                    diameter: 0.9,
                    bottomJoint: { id: 'sbStretch-b', pos: { x: 0, y: 0, z: 8 }, diameter: 0.9 },
                    topJoint: { id: 'sbStretch-t', pos: { x: 5.5, y: 0, z: 14 }, diameter: 0.9 },
                }],
                contactCone: {
                    id: 'bStretch-c',
                    pos: { x: 5.5, y: 0, z: 16 },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: {
                        type: 'disk',
                        contactDiameterMm: 0.3,
                        bodyDiameterMm: 0.9,
                        lengthMm: 2.0,
                        penetrationMm: 0,
                        diskThicknessMm: 0.1,
                        maxStandoffMm: 1.5,
                        standoffAngleThreshold: Math.PI / 4,
                    },
                },
            },
        },
    } as never;

    const result = tryPromoteMemberToStandaloneTrunk(withStretchedBranch, 'branch', 'bStretch');
    assert.equal(result.promoted, true, result.reason);
    assert.equal(result.draft.branches.bStretch, undefined, 'stretched branch detached');
    assert.equal(result.draft.knots.kStretch, undefined, 'unused parent knot cleaned up');
    assert.equal(Object.keys(result.draft.trunks).length, 3, '2nd standalone trunk added');
    assert.ok(result.trunkId && result.draft.trunks[result.trunkId], 'returned trunkId exists in draft');
});
