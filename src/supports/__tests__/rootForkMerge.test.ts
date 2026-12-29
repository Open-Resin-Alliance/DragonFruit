import assert from 'node:assert/strict';
import test from 'node:test';

import { forkNearbyTrunkRoots } from '../autoSupport/autoPlace';
import type { SupportState, Trunk } from '../types';

function makeEmptyState(): SupportState {
    return {
        roots: {},
        trunks: {},
        knots: {},
        branches: {},
        leaves: {},
        twigs: {},
        sticks: {},
        braces: {},
        stumps: {},
        kickstands: {},
        version: 1,
    } as SupportState;
}

function addTrunk(
    state: SupportState,
    id: string,
    x: number,
    y: number,
    tipZ: number,
    options?: { diameter?: number; rootDiameter?: number; generatedBy?: string },
) {
    const rootId = `root-${id}`;
    const segId = `seg-${id}`;
    state.roots[rootId] = {
        id: rootId,
        modelId: 'm',
        transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
        diameter: options?.rootDiameter ?? 2.0,
        diskHeight: 0.4,
        coneHeight: 0.8,
    };
    const trunk: Trunk = {
        id,
        modelId: 'm',
        rootId,
        segments: [
            {
                id: segId,
                diameter: options?.diameter ?? 1.0,
            },
        ],
        contactCone: {
            id: `cone-${id}`,
            pos: { x, y, z: tipZ },
            normal: { x: 0, y: 0, z: -1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.28,
                bodyDiameterMm: options?.diameter ?? 1.0,
                lengthMm: 2.0,
                penetrationMm: 0.1,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
        ...(options?.generatedBy ? { generatedBy: options.generatedBy } : {}),
    } as Trunk;
    state.trunks[id] = trunk;
    return { rootId, segId };
}

test('forkNearbyTrunkRoots merges co-located bare victim into a branch on the taller survivor', () => {
    const state = makeEmptyState();
    const surv = addTrunk(state, 'tall', 0, 0, 26, { generatedBy: 'autoSupport' });
    const vic = addTrunk(state, 'short', 0.8, 0, 25, { generatedBy: 'autoSupport' });

    const { draft, forked } = forkNearbyTrunkRoots(state, 'm');
    assert.equal(forked, 1);
    assert.ok(draft.trunks['tall'], 'survivor stays a trunk');
    assert.ok(!draft.trunks['short'], 'victim trunk removed');
    assert.ok(!draft.roots[vic.rootId], 'victim plate root deleted');

    const branch = draft.branches['short'];
    assert.ok(branch, 'victim converted to branch');
    assert.deepEqual(branch.contactCone?.pos, { x: 0.8, y: 0, z: 25 }, 'tip stays fixed');

    const knot = draft.knots[branch.parentKnotId];
    assert.ok(knot, 'branch attached to new knot');
    assert.equal(knot.parentShaftId, surv.segId, 'knot sits on survivor shaft');
    assert.ok(knot.pos.z < 25 && knot.pos.z > 10, `knot attached high on survivor (got Z=${knot.pos.z.toFixed(2)})`);
});

test('forkNearbyTrunkRoots preserves knots on victim segment 0 by inserting a bend below them', () => {
    const state = makeEmptyState();
    addTrunk(state, 'tall', 0, 0, 30, { generatedBy: 'autoSupport' });
    const vic = addTrunk(state, 'host', 1.0, 0, 28, { generatedBy: 'autoSupport' });
    state.knots['k-leaf'] = { id: 'k-leaf', parentShaftId: vic.segId, pos: { x: 1.0, y: 0, z: 26 }, diameter: 1.1 };

    const { draft, forked } = forkNearbyTrunkRoots(state, 'm');
    assert.equal(forked, 1);
    const branch = draft.branches['host'];
    assert.ok(branch, 'victim host converted to branch');
    assert.equal(branch.segments.length, 2, 'fork leg + preserved upper segment');
    assert.equal(branch.segments[1].id, vic.segId, 'original segment id preserved so knot stays attached');
    assert.deepEqual(draft.knots['k-leaf'].pos, { x: 1.0, y: 0, z: 26 }, 'existing knot stays at original position');
    assert.ok(branch.segments[0].topJoint!.pos.z < 26, 'fork bend sits below lowest knot');
});

test('forkNearbyTrunkRoots leaves manual trunks untouched', () => {
    const state = makeEmptyState();
    addTrunk(state, 'manual', 0, 0, 26);
    addTrunk(state, 'auto', 0.8, 0, 25, { generatedBy: 'autoSupport' });

    const { forked } = forkNearbyTrunkRoots(state, 'm');
    assert.equal(forked, 0);
});
