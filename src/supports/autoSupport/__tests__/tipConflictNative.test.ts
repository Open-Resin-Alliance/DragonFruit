import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import {
    canUseNativeTipConflict,
    findTipConflictNative,
    type NativeTipConflictEntry,
} from '../nativeTipConflict';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';
import { PlacedTipSpatialIndex, type PlacedTipEntry } from '../placedTipSpatialIndex';
import type { Vec3 } from '../../types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function tip(
    id: string,
    entityId: string,
    pos: Vec3,
    radiusMm = 0.2,
    normal: Vec3 = { x: 0, y: 0, z: 1 },
): PlacedTipEntry {
    return {
        id,
        entityId,
        kind: 'leaf',
        pos,
        normal,
        radiusMm,
        origin: 'overhang',
        isPreExisting: false,
    };
}

function respondWith(value: unknown): void {
    setNativeSolverEnabled(true);
    setNativeRpcTransport(() => encoder.encode(JSON.stringify(value)));
}

function entryPayload(entry: PlacedTipEntry): NativeTipConflictEntry {
    return {
        id: entry.id,
        ...(entry.entityId !== undefined ? { entityId: entry.entityId } : {}),
        kind: entry.kind,
        pos: entry.pos,
        normal: entry.normal,
        radiusMm: entry.radiusMm,
        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
        ...(entry.isPreExisting !== undefined ? { isPreExisting: entry.isPreExisting } : {}),
    };
}

afterEach(() => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
});

test('findConflict runs the JS bucket loop when the native bridge is unavailable', () => {
    const index = new PlacedTipSpatialIndex();
    const stored = tip('a:contactCone', 'a', { x: 0, y: 0, z: 0 });
    index.insert(stored);

    assert.equal(canUseNativeTipConflict(), false);
    assert.equal(findTipConflictNative({
        pos: { x: 0, y: 0, z: 0 },
        normal: { x: 0, y: 0, z: 1 },
        radiusMm: 0.1,
        entries: [stored],
    }), null);
    const hit = index.findConflict({ x: 0.05, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.1);
    assert.equal(hit?.id, stored.id);
    assert.equal(hit?.entityId, stored.entityId);
    assert.equal(hit?.radiusMm, stored.radiusMm);
});

test('findConflict hands only nearby entries to native and returns the exact stored entry', () => {
    const index = new PlacedTipSpatialIndex();
    const near = tip(
        'leaf-1:contactCone',
        'leaf-1',
        { x: 0, y: 0, z: 0 },
        0.2,
        { x: 0, y: 0, z: -1 },
    );
    const far = tip('leaf-2:contactCone', 'leaf-2', { x: 50, y: 0, z: 0 });
    index.insert(near);
    index.insert(far);
    const expected = index.findConflict(
        { x: 0.05, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        Number.NaN,
        { excludeEntityIds: new Set(['skip']), relaxedProtectedPacking: true },
    );
    assert.ok(expected);

    let calls = 0;
    let captured: Record<string, unknown> | null = null;
    setNativeSolverEnabled(true);
    setNativeRpcTransport((command, request) => {
        calls++;
        assert.equal(command, 'auto_support_placement_session_raw');
        captured = JSON.parse(decoder.decode(request)) as Record<string, unknown>;
        const entries = captured.entries as NativeTipConflictEntry[];
        return encoder.encode(JSON.stringify({
            status: 0,
            result: { entry: entries[0] },
        }));
    });

    const hit = index.findConflict(
        { x: 0.05, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        Number.NaN,
        { excludeEntityIds: new Set(['skip']), relaxedProtectedPacking: true },
    );
    assert.equal(hit, expected, 'native match maps back to the original JS entry object');
    assert.equal(calls, 1);
    assert.ok(captured);
    const request = captured as {
        op: string;
        pos: Vec3;
        normal: Vec3;
        radiusMm: number;
        options: {
            excludeEntityIds: string[];
            allowColocatedBrace: boolean;
            relaxedProtectedPacking: boolean;
        };
        entries: NativeTipConflictEntry[];
    };
    assert.equal(request.op, 'find_tip_conflict');
    assert.equal(request.radiusMm, 0);
    assert.deepEqual(request.normal, { x: 0, y: 0, z: 0 });
    assert.deepEqual(request.options, {
        excludeEntityIds: ['skip'],
        allowColocatedBrace: false,
        relaxedProtectedPacking: true,
    });
    assert.equal(request.entries.length, 1, 'far entry is outside the scanned cells');
    assert.equal(request.entries[0].id, 'leaf-1:contactCone');
});

test('findConflict falls back to the JS loop when native replies with a malformed entry', () => {
    const index = new PlacedTipSpatialIndex();
    index.insert(tip('a:contactCone', 'a', { x: 0, y: 0, z: 0 }));
    const expected = index.findConflict({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.1);
    assert.ok(expected);

    respondWith({ status: 0, result: { entry: { id: 7 } } });
    const hit = index.findConflict({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.1);
    assert.equal(hit, expected);
});

test('findConflict trusts a native no-conflict answer for the nearby snapshot', () => {
    const index = new PlacedTipSpatialIndex();
    index.insert(tip('a:contactCone', 'a', { x: 0, y: 0, z: 0 }));

    let calls = 0;
    setNativeSolverEnabled(true);
    setNativeRpcTransport(() => {
        calls++;
        return encoder.encode(JSON.stringify({ status: 0, result: { entry: null } }));
    });

    assert.equal(
        index.findConflict({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.1),
        null,
    );
    assert.equal(calls, 1);
});

test('findConflict skips the RPC when the colocated-brace exemption applies or no entry is nearby', () => {
    const index = new PlacedTipSpatialIndex();
    index.insert(tip('a:contactCone', 'a', { x: 0, y: 0, z: 0 }));

    let calls = 0;
    setNativeSolverEnabled(true);
    setNativeRpcTransport(() => {
        calls++;
        return encoder.encode(JSON.stringify({ status: 0, result: { entry: null } }));
    });

    assert.equal(
        index.findConflict(
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: 1 },
            0.1,
            { allowColocatedBrace: true },
        ),
        null,
    );
    assert.equal(
        index.findConflict({ x: 50, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.1),
        null,
    );
    assert.equal(calls, 0);
});

test('findConflict returns null without RPC when the native snapshot has no entries', () => {
    const index = new PlacedTipSpatialIndex();
    index.insert(tip('a:contactCone', 'a', { x: 0, y: 0, z: 0 }));

    let calls = 0;
    setNativeSolverEnabled(true);
    setNativeRpcTransport(() => {
        calls++;
        return encoder.encode(JSON.stringify({ status: 0, result: { entry: null } }));
    });

    assert.equal(
        findTipConflictNative({
            pos: { x: 0, y: 0, z: 0 },
            normal: { x: 0, y: 0, z: 1 },
            radiusMm: 0.1,
            entries: [],
        })?.entry,
        null,
    );
    assert.equal(calls, 0);
    // Same XY cell, far in Z: the nearby snapshot still goes through native.
    assert.equal(
        index.findConflict({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: 1 }, 0.1),
        null,
    );
    assert.equal(calls, 1, 'the non-empty nearby snapshot uses native even when no conflict exists');
    assert.deepEqual(entryPayload(tip('b:contactCone', 'b', { x: 1, y: 2, z: 3 })), {
        id: 'b:contactCone',
        entityId: 'b',
        kind: 'leaf',
        pos: { x: 1, y: 2, z: 3 },
        normal: { x: 0, y: 0, z: 1 },
        radiusMm: 0.2,
        origin: 'overhang',
        isPreExisting: false,
    });
});
