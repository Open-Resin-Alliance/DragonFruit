import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createNativeFrameSystemKey,
    setNativeRpcTransport,
    setNativeSolverEnabled,
    solveFrameCgNative,
    type NativeFrameSystemInput,
} from '../autoSupport/nativeRpcClient';
import { solveEscapeJointNative } from '../PlacementLogicV3/nativeEscapeJoint';
import type { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';

function systemFixture(): NativeFrameSystemInput {
    return {
        freeCount: 1,
        elementCount: 0,
        invDiag: new Float64Array(36),
        freeA: new Int32Array(0),
        freeB: new Int32Array(0),
        rot: new Float64Array(0),
        stiff: new Float64Array(0),
    };
}

function responseBytes(status: number, u: number[]): Uint8Array {
    const bytes = new Uint8Array(16 + u.length * 8);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, status, true);
    view.setUint32(4, u.length, true);
    for (let i = 0; i < u.length; i++) view.setFloat64(16 + i * 8, u[i], true);
    return bytes;
}

test('native frame RPC is skipped while the solver bridge is disabled', () => {
    let calls = 0;
    setNativeRpcTransport(() => {
        calls += 1;
        return null;
    });
    setNativeSolverEnabled(false);
    try {
        const result = solveFrameCgNative(
            createNativeFrameSystemKey(),
            systemFixture(),
            new Float64Array([1, 0, 0, 0, 0, 0]),
            10,
        );
        assert.equal(result, null);
        assert.equal(calls, 0);
    } finally {
        setNativeRpcTransport(null);
    }
});

function escapeOptions() {
    return {
        clearanceMm: 0.98,
        stepMm: 0.5,
        maxLateralMm: 48,
        leanFromVerticalDeg: 45,
        minVerticalLegMm: 1,
        directions: [{ x: 1, y: 0 }],
        baseFitsAt: () => true,
        native: {
            roots: {
                diskHeightMm: 0.5,
                coneHeightMm: 1.5,
                rootsRadiusMm: 1.5,
                shaftRadiusMm: 0.5,
                safetyMm: 0.48,
                perimeterSamples: 16,
            },
        },
    };
}

function fakeSdf(options?: { hasGrid?: boolean; hasColumnMap?: boolean }) {
    let invalidated = false;
    const sdf = {
        getNativeQueryContext: () => ({ cacheKey: 'router-key' }),
        hasNativeDistanceGrid: () => options?.hasGrid ?? true,
        hasColumnMap: () => options?.hasColumnMap ?? true,
        invalidateNativeQueryContext: () => {
            invalidated = true;
        },
    };
    return {
        sdf: sdf as unknown as SDFCache,
        wasInvalidated: () => invalidated,
    };
}

test('native escape-joint RPC decodes a routed result and falls back on cache miss', () => {
    const calls: Array<{ command: string; request: Record<string, unknown> }> = [];
    setNativeRpcTransport((command, request) => {
        const parsed = JSON.parse(new TextDecoder().decode(request)) as Record<string, unknown>;
        calls.push({ command, request: parsed });
        if (parsed.maxLateralMm === 9) {
            return new TextEncoder().encode(JSON.stringify({ status: 2, outcome: 'native-cache-miss' }));
        }
        return new TextEncoder().encode(JSON.stringify({
            status: 0,
            outcome: 'found',
            joint: [1, 2, 3],
            leanFromVerticalDeg: 45,
            lateralMm: 1.25,
            directionIndex: 0,
            probes: 7,
            rootsChecks: 1,
            rootsSamples: 5,
        }));
    });
    setNativeSolverEnabled(true);
    try {
        // The production gate requires a native SDF grid and a matching column map.
        const gated = fakeSdf({ hasGrid: false });
        assert.equal(
            solveEscapeJointNative(gated.sdf, { x: 0, y: 0, z: 10 }, 0, escapeOptions()),
            null,
        );
        assert.equal(calls.length, 0, 'missing grid must not reach the native bridge');

        const fake = fakeSdf();
        const result = solveEscapeJointNative(fake.sdf, { x: 0, y: 0, z: 10 }, 2, escapeOptions());
        assert.ok(result);
        assert.equal(result.outcome, 'found');
        assert.deepEqual(result.joint?.joint, { x: 1, y: 2, z: 3 });
        assert.equal(result.joint?.lateralMm, 1.25);
        assert.equal(result.probes, 7);
        assert.deepEqual(result.rootsChecks, 1);
        assert.deepEqual(result.rootsSamples, 5);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].command, 'auto_support_escape_joint_raw');
        assert.equal(calls[0].request.cacheKey, 'router-key');
        assert.deepEqual(calls[0].request.socket, [0, 0, 10]);
        assert.equal(calls[0].request.rootTopZ, 2);
        assert.equal((calls[0].request.roots as { perimeterSamples: number }).perimeterSamples, 16);

        const missing = solveEscapeJointNative(
            fake.sdf,
            { x: 0, y: 0, z: 10 },
            0,
            { ...escapeOptions(), maxLateralMm: 9 },
        );
        assert.equal(missing, null);
        assert.equal(fake.wasInvalidated(), true, 'cache miss drops the stale native context');
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
    }
});

test('native frame RPC sends the system once per key and decodes the displacement', () => {
    const requests: Array<{ hasSystem: number; magic: number; freeCount: number; key: string }> = [];
    const expected = [0.25, 0, 0, 0, 0, 0];
    setNativeRpcTransport((_command, request, responseBytesExpected) => {
        const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
        const keyLen = view.getUint32(20, true);
        const key = new TextDecoder().decode(request.subarray(24, 24 + keyLen));
        requests.push({
            hasSystem: view.getUint32(4, true),
            magic: view.getUint32(0, true),
            freeCount: view.getUint32(8, true),
            key,
        });
        assert.equal(responseBytesExpected, 16 + expected.length * 8);
        return responseBytes(0, expected);
    });
    setNativeSolverEnabled(true);
    try {
        const key = createNativeFrameSystemKey();
        const system = systemFixture();
        const rhs = new Float64Array([1, 0, 0, 0, 0, 0]);
        const first = solveFrameCgNative(key, system, rhs, 10);
        assert.ok(first);
        assert.equal(first.converged, true);
        assert.deepEqual([...first.u], expected);

        const second = solveFrameCgNative(key, system, rhs, 10);
        assert.ok(second);
        assert.deepEqual(requests.map((entry) => entry.hasSystem), [1, 0]);
        assert.ok(requests.every((entry) => entry.magic === 0x31465341 && entry.freeCount === 1));
        assert.equal(requests[0].key, key);
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
    }
});

test('native frame RPC retries with the system when the backend cache missed', () => {
    const attempts: number[] = [];
    let forceMissingOnNoSystem = false;
    setNativeRpcTransport((_command, request) => {
        const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
        const hasSystem = view.getUint32(4, true);
        if (forceMissingOnNoSystem) attempts.push(hasSystem);
        if (forceMissingOnNoSystem && hasSystem === 0) return responseBytes(2, []);
        return responseBytes(1, [1, 2, 3, 4, 5, 6]);
    });
    setNativeSolverEnabled(true);
    try {
        const key = createNativeFrameSystemKey();
        const system = systemFixture();
        const first = solveFrameCgNative(key, system, new Float64Array(6), 4);
        assert.ok(first);
        assert.equal(first.converged, false);
        forceMissingOnNoSystem = true;
        const result = solveFrameCgNative(key, system, new Float64Array(6), 4);
        assert.ok(result);
        assert.deepEqual([...result.u], [1, 2, 3, 4, 5, 6]);
        assert.deepEqual(attempts, [0, 1], 'retry must resend the system after status 2');
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
    }
});
