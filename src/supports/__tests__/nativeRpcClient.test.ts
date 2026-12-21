import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createNativeFrameSystemKey,
    setNativeRpcTransport,
    setNativeSolverEnabled,
    solveFrameCgNative,
    type NativeFrameSystemInput,
} from '../autoSupport/nativeRpcClient';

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
