import assert from 'node:assert/strict';
import test from 'node:test';

import type { Vec3 } from '../../types';
import type { NativeBuildMergeMemberResult } from '../nativeMergeMember';
import {
    resolveNativeMergeMemberRefusal,
    type NativeMergeMemberRefusalContext,
} from '../autoPlace';

function result(overrides: Partial<NativeBuildMergeMemberResult>): NativeBuildMergeMemberResult {
    return {
        memberKind: 'leaf',
        memberEntity: null,
        parentKnot: {
            id: 'auto-merge-c',
            parentShaftId: 'host-seg',
            t: 0.5,
            pos: { x: 0, y: 0, z: 0 },
            diameter: 1.125,
        },
        capacityBlocked: false,
        collisionBlocked: false,
        refusalReason: null,
        spanMm: 0,
        angleDeg: 0,
        knotDiameterMm: 1.0,
        departureAngleDeg: null,
        maxAngleDeg: null,
        sizingOverrides: null,
        ...overrides,
    };
}

function context(
    knotPos: Vec3,
    tipPos: Vec3,
    leafSpanMm: number,
    overrides: Partial<NativeMergeMemberRefusalContext> = {},
): NativeMergeMemberRefusalContext {
    return {
        candidateId: 'c',
        hostId: 'host-1',
        tipPos,
        knotPos,
        leafSpanMm,
        bandShaftMm: 1.0,
        baseMaxAngleDeg: 45,
        atCapacity: false,
        capacityLimit: 12,
        ...overrides,
    };
}

const LEAF_KNOT = { x: 0, y: 0, z: 6.5 };
const LEAF_TIP = { x: 0, y: 0, z: 10 };
const BRANCH_KNOT = { x: 0, y: 0, z: 0 };
const BRANCH_TIP = { x: 0, y: 0, z: 6 };
const UNSTABLE_KNOT = { x: 0, y: 0, z: 0 };
const UNSTABLE_TIP = {
    x: 4.6 * Math.sin(Math.PI / 3),
    y: 0,
    z: 4.6 * Math.cos(Math.PI / 3),
};

test('leaf refusals short-circuit with the exact JS merge log', () => {
    const knotAbove = resolveNativeMergeMemberRefusal(
        result({ memberKind: 'leaf', refusalReason: 'knotAboveTip', spanMm: 0.5 }),
        context({ x: 0, y: 0, z: 10.5 }, { x: 0, y: 0, z: 10 }, 0.5),
    );
    assert.deepEqual(knotAbove, {
        handled: true,
        logMessage: 'Merge skip c: knot above tip (kZ=10.5 tZ=10.0)',
    });

    const tooShallow = resolveNativeMergeMemberRefusal(
        result({ memberKind: 'leaf', refusalReason: 'tooShallow', spanMm: 1.0 }),
        context({ x: 0, y: 0, z: 9.0 }, { x: 0, y: 0, z: 10 }, 1.0),
    );
    assert.deepEqual(tooShallow, {
        handled: true,
        logMessage: 'Leaf (merge) c: too shallow (vDist=1.0mm), trying branch...',
    });

    const collision = resolveNativeMergeMemberRefusal(
        result({
            memberKind: 'leaf',
            refusalReason: 'leafCollision',
            collisionBlocked: true,
            spanMm: 3.5,
        }),
        context(LEAF_KNOT, LEAF_TIP, 3.5),
    );
    assert.deepEqual(collision, {
        handled: true,
        logMessage: 'Leaf (merge) c: triangle collision, trying branch...',
    });

    const capacity = resolveNativeMergeMemberRefusal(
        result({
            memberKind: 'leaf',
            refusalReason: 'capacity',
            capacityBlocked: true,
            spanMm: 3.5,
        }),
        context(LEAF_KNOT, LEAF_TIP, 3.5, { atCapacity: true }),
    );
    assert.deepEqual(capacity, {
        handled: true,
        logMessage: 'Merge skip c: host host-1 at capacity (12 attachments)',
    });
});

test('branch refusals short-circuit with the exact JS merge log', () => {
    const blocked = resolveNativeMergeMemberRefusal(
        result({
            memberKind: 'branch',
            refusalReason: 'branchContactBlocked',
            collisionBlocked: true,
            spanMm: 6,
        }),
        context(BRANCH_KNOT, BRANCH_TIP, 6),
    );
    assert.deepEqual(blocked, {
        handled: true,
        logMessage: 'Branch (merge) c: collision, falling back',
    });

    const collision = resolveNativeMergeMemberRefusal(
        result({
            memberKind: 'branch',
            refusalReason: 'branchCollision',
            collisionBlocked: true,
            spanMm: 6,
        }),
        context(BRANCH_KNOT, BRANCH_TIP, 6),
    );
    assert.deepEqual(collision, {
        handled: true,
        logMessage: 'Branch (merge) c: collision, falling back',
    });

    const unstable = resolveNativeMergeMemberRefusal(
        result({ memberKind: 'branch', refusalReason: 'cantileverUnstable', spanMm: 4.6 }),
        context(UNSTABLE_KNOT, UNSTABLE_TIP, 4.6),
    );
    assert.deepEqual(unstable, {
        handled: true,
        logMessage: 'Merge skip c: cantilever unstable (60° > 45° @ span=4.6mm)',
    });

    const departure = resolveNativeMergeMemberRefusal(
        result({
            memberKind: 'branch',
            refusalReason: 'departureUnstable',
            departureAngleDeg: 52.4,
            spanMm: 6,
        }),
        context(BRANCH_KNOT, BRANCH_TIP, 6),
    );
    assert.deepEqual(departure, {
        handled: true,
        logMessage: 'Merge skip c: shaft leaves the host too flat (52° from vertical) span=6.0mm',
    });

    const capacity = resolveNativeMergeMemberRefusal(
        result({
            memberKind: 'branch',
            refusalReason: 'capacity',
            capacityBlocked: true,
            spanMm: 6,
        }),
        context(BRANCH_KNOT, BRANCH_TIP, 6, { atCapacity: true }),
    );
    assert.deepEqual(capacity, {
        handled: true,
        logMessage: 'Merge skip c: host host-1 at capacity (12 attachments)',
    });
});

test('ambiguous, inconsistent or JS-disagreeing native results keep the JS fallback', () => {
    const leafCtx = context(LEAF_KNOT, LEAF_TIP, 3.5, { atCapacity: true });
    const branchCtx = context(BRANCH_KNOT, BRANCH_TIP, 6, { atCapacity: true });

    assert.deepEqual(resolveNativeMergeMemberRefusal(null, leafCtx), { handled: false });
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(result({ refusalReason: null }), leafCtx),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({
                memberEntity: { id: 'leaf-1', parentKnotId: 'k', contactCone: {} } as never,
                refusalReason: 'leafCollision',
                collisionBlocked: true,
            }),
            leafCtx,
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'leafCollision', collisionBlocked: true, capacityBlocked: true }),
            leafCtx,
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'capacity', capacityBlocked: false }),
            leafCtx,
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'knotAboveTip', memberKind: 'branch' }),
            context({ x: 0, y: 0, z: 10.5 }, { x: 0, y: 0, z: 10 }, 0.5),
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'knotAboveTip', memberKind: 'leaf' }),
            context(LEAF_KNOT, LEAF_TIP, 3.5),
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'tooShallow', memberKind: 'leaf' }),
            leafCtx,
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'capacity', memberKind: 'leaf', capacityBlocked: true }),
            context(LEAF_KNOT, LEAF_TIP, 3.5, { atCapacity: false }),
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'cantileverUnstable', memberKind: 'branch' }),
            branchCtx,
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({
                refusalReason: 'branchCollision',
                memberKind: 'branch',
                collisionBlocked: true,
            }),
            context(UNSTABLE_KNOT, UNSTABLE_TIP, 4.6),
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'departureUnstable', memberKind: 'branch', departureAngleDeg: null }),
            branchCtx,
        ),
        { handled: false },
    );
    assert.deepEqual(
        resolveNativeMergeMemberRefusal(
            result({ refusalReason: 'capacity', memberKind: 'branch', capacityBlocked: true }),
            context(BRANCH_KNOT, BRANCH_TIP, 6, { atCapacity: false }),
        ),
        { handled: false },
    );
});
