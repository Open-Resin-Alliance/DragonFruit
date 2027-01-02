import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import type { Vec3 } from '../../types';
import type { NativeMergeMemberSettings } from '../nativeMergeMember';
import {
    canUseNativeMergeFlow,
    resolveMergeMemberNative,
    type NativeResolveMergeMemberInput,
} from '../nativeMergeFlow';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SETTINGS: NativeMergeMemberSettings = {
    shaftDiameterMm: 1.0,
    tipContactDiameterMm: 0.28,
    tipLengthMm: 2.5,
    tipPenetrationMm: 0.05,
    rootsDiameterMm: 2.4,
    tipBodyDiameterMm: 1.0,
    tipConeAngleMode: 'normal',
    tipAdaptiveConeAngleOffsetDeg: 30.0,
    leafCapOrbit: false,
    leafRimSlackDeg: 0.0,
    memberMaxAngleFromVerticalDeg: 45.0,
    memberHostShaftRatio: 0.7,
    maxAttachmentsPerTrunk: 12.0,
    blockedTriangleIndices: [],
};

const TIP: Vec3 = { x: 2.0, y: 0.0, z: 10.0 };
const NORMAL: Vec3 = { x: 0.0, y: 0.0, z: -1.0 };

function input(overrides: Partial<NativeResolveMergeMemberInput> = {}): NativeResolveMergeMemberInput {
    return {
        sessionId: 4,
        expectedVersion: 9,
        cacheKey: 'cache-1',
        candidateId: 'c1',
        modelId: 'm',
        source: 'voxel',
        tipPos: TIP,
        tipNormal: NORMAL,
        gridHostIds: ['grid-host'],
        reachMm: 4.0,
        loadWeight: 0.5,
        settings: SETTINGS,
        ...overrides,
    };
}

function respondWith(value: unknown): void {
    setNativeSolverEnabled(true);
    setNativeRpcTransport(() => encoder.encode(JSON.stringify(value)));
}

function hostMatch(): Record<string, unknown> {
    return {
        hostTypeId: 'trunk',
        hostId: 'host-1',
        tipPos: { x: 0.0, y: 0.0, z: 7.5 },
    };
}

function knotPayload(): Record<string, unknown> {
    return {
        segmentId: 'seg-host',
        t: 1.0,
        pos: { x: 0.0, y: 0.0, z: 7.5 },
        diameter: 1.0,
        hostSpanMm: 3.2,
    };
}

function parentKnot(): Record<string, unknown> {
    return {
        id: 'auto-merge-c1',
        parentShaftId: 'seg-host',
        t: 1.0,
        pos: { x: 0.0, y: 0.0, z: 7.5 },
        diameter: 1.125,
    };
}

function leafResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        memberKind: 'leaf',
        memberEntity: {
            id: 'leaf-1',
            parentKnotId: 'auto-merge-c1',
            contactCone: { pos: TIP },
        },
        parentKnot: parentKnot(),
        capacityBlocked: false,
        collisionBlocked: false,
        refusalReason: null,
        spanMm: 3.2,
        angleDeg: 51.3,
        knotDiameterMm: 1.0,
        departureAngleDeg: null,
        maxAngleDeg: null,
        sizingOverrides: {
            tipContactDiameterMm: 0.28,
            tipBodyDiameterMm: 1.0,
            tipLengthMm: 2.5,
            tipPenetrationMm: 0.05,
        },
        ...overrides,
    };
}

afterEach(() => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
});

test('resolveMergeMemberNative serializes the combined request and accepts a host miss', () => {
    let captured: Record<string, unknown> | null = null;
    setNativeSolverEnabled(true);
    setNativeRpcTransport((command, request) => {
        assert.equal(command, 'auto_support_placement_session_raw');
        captured = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
        return encoder.encode(JSON.stringify({
            status: 0,
            result: {
                host: null,
                knot: null,
                maxRiseDeg: 0,
                steepMinRiseDeg: 45,
                memberResult: null,
                refusal: null,
            },
        }));
    });

    assert.equal(canUseNativeMergeFlow(), true);
    const result = resolveMergeMemberNative(input({ tipDiameterMm: 0.4 }));
    assert.deepEqual(result, {
        host: null,
        knot: null,
        maxRiseDeg: 0,
        steepMinRiseDeg: 45,
        memberResult: null,
        refusal: null,
    });

    assert.ok(captured);
    const request = captured as {
        op: string;
        sessionId: number;
        expectedVersion: number;
        cacheKey: string;
        candidateId: string;
        modelId: string;
        source: string;
        tipPos: Vec3;
        tipNormal: Vec3;
        tipDiameterMm: number;
        reachMm: number;
        loadWeight: number;
        gridHostIds: string[];
        settings: NativeMergeMemberSettings;
    };
    assert.equal(request.op, 'resolve_merge_member');
    assert.equal(request.sessionId, 4);
    assert.equal(request.expectedVersion, 9);
    assert.equal(request.cacheKey, 'cache-1');
    assert.equal(request.candidateId, 'c1');
    assert.equal(request.modelId, 'm');
    assert.equal(request.source, 'voxel');
    assert.deepEqual(request.tipPos, TIP);
    assert.deepEqual(request.tipNormal, NORMAL);
    assert.equal(request.tipDiameterMm, 0.4);
    assert.equal(request.reachMm, 4.0);
    assert.equal(request.loadWeight, 0.5);
    assert.deepEqual(request.gridHostIds, ['grid-host']);
    assert.deepEqual(request.settings, SETTINGS);
});

test('resolveMergeMemberNative maps a no-steep-knot refusal with its diagnostics', () => {
    respondWith({
        status: 0,
        result: {
            host: hostMatch(),
            knot: null,
            maxRiseDeg: 12.5,
            steepMinRiseDeg: 45,
            memberResult: null,
            refusal: 'noSteepAttachment',
        },
    });
    const result = resolveMergeMemberNative(input());
    assert.deepEqual(result, {
        host: {
            hostTypeId: 'trunk',
            hostId: 'host-1',
            tipPos: { x: 0.0, y: 0.0, z: 7.5 },
        },
        knot: null,
        maxRiseDeg: 12.5,
        steepMinRiseDeg: 45,
        memberResult: null,
        refusal: 'noSteepAttachment',
    });
});

test('resolveMergeMemberNative parses a ready leaf member and branch member', () => {
    respondWith({
        status: 0,
        result: {
            host: hostMatch(),
            knot: knotPayload(),
            maxRiseDeg: 51.3,
            steepMinRiseDeg: 45,
            memberResult: leafResult(),
            refusal: null,
        },
    });
    const leaf = resolveMergeMemberNative(input());
    assert.ok(leaf);
    assert.equal(leaf.host?.hostId, 'host-1');
    assert.equal(leaf.knot?.segmentId, 'seg-host');
    assert.equal(leaf.memberResult?.memberKind, 'leaf');
    assert.equal(leaf.memberResult?.memberEntity?.id, 'leaf-1');
    assert.equal(leaf.memberResult?.parentKnot?.id, 'auto-merge-c1');
    assert.deepEqual(leaf.memberResult?.sizingOverrides, {
        tipContactDiameterMm: 0.28,
        tipBodyDiameterMm: 1.0,
        tipLengthMm: 2.5,
        tipPenetrationMm: 0.05,
    });

    respondWith({
        status: 0,
        result: {
            host: hostMatch(),
            knot: knotPayload(),
            maxRiseDeg: 71.6,
            steepMinRiseDeg: 45,
            memberResult: leafResult({
                memberKind: 'branch',
                memberEntity: {
                    id: 'branch-1',
                    parentKnotId: 'auto-merge-c1',
                    contactCone: { pos: TIP },
                    segments: [{ id: 'branch-seg', diameter: 1.0 }],
                },
                spanMm: 6.3,
                departureAngleDeg: 18.4,
                maxAngleDeg: 45,
                sizingOverrides: { shaftDiameterMm: 1.0, rootsDiameterMm: 2.4 },
            }),
            refusal: null,
        },
    });
    const branch = resolveMergeMemberNative(input());
    assert.ok(branch);
    assert.equal(branch.memberResult?.memberKind, 'branch');
    assert.equal(branch.memberResult?.departureAngleDeg, 18.4);
    assert.equal(branch.memberResult?.maxAngleDeg, 45);
    assert.deepEqual(branch.memberResult?.sizingOverrides, {
        shaftDiameterMm: 1.0,
        rootsDiameterMm: 2.4,
    });
});

test('resolveMergeMemberNative parses a member refusal result', () => {
    respondWith({
        status: 0,
        result: {
            host: hostMatch(),
            knot: knotPayload(),
            maxRiseDeg: 51.3,
            steepMinRiseDeg: 45,
            memberResult: leafResult({
                memberEntity: null,
                capacityBlocked: true,
                refusalReason: 'capacity',
            }),
            refusal: null,
        },
    });
    const result = resolveMergeMemberNative(input());
    assert.ok(result);
    assert.equal(result.memberResult?.memberKind, 'leaf');
    assert.equal(result.memberResult?.memberEntity, null);
    assert.equal(result.memberResult?.capacityBlocked, true);
    assert.equal(result.memberResult?.collisionBlocked, false);
    assert.equal(result.memberResult?.refusalReason, 'capacity');
});

test('resolveMergeMemberNative returns null for unavailable, stale, failed or malformed responses', () => {
    assert.equal(canUseNativeMergeFlow(), false);
    assert.equal(resolveMergeMemberNative(input()), null);

    respondWith({ status: 1, error: 'draft version mismatch: session=8 expected=9' });
    assert.equal(resolveMergeMemberNative(input()), null);

    respondWith({ status: 3, error: 'native geometry is not prepared for resolve_merge_member' });
    assert.equal(resolveMergeMemberNative(input()), null);

    // Knot present without the required member result is malformed.
    respondWith({
        status: 0,
        result: {
            host: hostMatch(),
            knot: knotPayload(),
            maxRiseDeg: 51.3,
            steepMinRiseDeg: 45,
            memberResult: null,
            refusal: null,
        },
    });
    assert.equal(resolveMergeMemberNative(input()), null);

    // Host miss with stray knot is inconsistent.
    respondWith({
        status: 0,
        result: {
            host: null,
            knot: knotPayload(),
            maxRiseDeg: 0,
            steepMinRiseDeg: 45,
            memberResult: null,
            refusal: null,
        },
    });
    assert.equal(resolveMergeMemberNative(input()), null);

    // Unknown refusal string and malformed host type both fall back.
    respondWith({
        status: 0,
        result: {
            host: hostMatch(),
            knot: null,
            maxRiseDeg: 0,
            steepMinRiseDeg: 45,
            memberResult: null,
            refusal: 'somethingElse',
        },
    });
    assert.equal(resolveMergeMemberNative(input()), null);

    respondWith({
        status: 0,
        result: {
            host: { hostTypeId: 'nope', hostId: 'h', tipPos: { x: 0, y: 0, z: 0 } },
            knot: null,
            maxRiseDeg: 0,
            steepMinRiseDeg: 45,
            memberResult: null,
            refusal: null,
        },
    });
    assert.equal(resolveMergeMemberNative(input()), null);
});
