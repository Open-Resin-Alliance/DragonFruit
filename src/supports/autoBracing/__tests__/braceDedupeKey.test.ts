import assert from 'node:assert/strict';
import test from 'node:test';

import { braceDedupeKey, buildAutoBracedSnapshot } from '../autoBrace';
import { createDefaultAutoBracingSettings } from '../settings';
import { createEmptySupportCollections } from '../../supportTypeRegistry';
import type { Roots, SupportState, Trunk } from '../../types';

function makeRoot(id: string, modelId: string, x: number, y: number): Roots {
    return {
        id,
        modelId,
        transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 3,
        diskHeight: 0.5,
        coneHeight: 0.5,
    };
}

function makeTrunk(id: string, modelId: string, rootId: string, x: number, y: number, topZ: number): Trunk {
    return {
        id,
        typeId: 'trunk',
        modelId,
        rootId,
        segments: [
            {
                id: `seg-${id}`,
                diameter: 1,
                topJoint: { id: `joint-${id}`, pos: { x, y, z: topZ }, diameter: 1.2 },
            },
        ],
    };
}

test('braceDedupeKey distinguishes opposite cross-brace legs while collapsing duplicates', () => {
    const ab = braceDedupeKey('seg-a', 'seg-b', 2, 6);
    const ba = braceDedupeKey('seg-b', 'seg-a', 2, 6);
    assert.notEqual(ab, ba, 'opposite diagonal legs of a cross must have distinct keys');
    assert.equal(braceDedupeKey('seg-a', 'seg-b', 2, 6), braceDedupeKey('seg-b', 'seg-a', 6, 2), 'reversed endpoint order with matching Z is the same brace');
});

test('crossDiagonal emits twice as many trunk-trunk braces as singleDiagonal', () => {
    const snapshot: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
    };
    const modelId = 'm-cross';
    for (const [id, x, y] of [['a', 0, 0], ['b', 4, 0], ['c', 0, 4], ['d', 4, 4]] as const) {
        snapshot.roots[`r-${id}`] = makeRoot(`r-${id}`, modelId, x, y);
        snapshot.trunks[`t-${id}`] = makeTrunk(`t-${id}`, modelId, `r-${id}`, x, y, 20);
    }
    const base = createDefaultAutoBracingSettings();
    const single = buildAutoBracedSnapshot(snapshot, {
        ...base,
        initialPattern: 'singleDiagonal',
        repeatingPattern: 'singleDiagonal',
    }, { modelId });
    const cross = buildAutoBracedSnapshot(snapshot, {
        ...base,
        initialPattern: 'crossDiagonal',
        repeatingPattern: 'crossDiagonal',
    }, { modelId });

    assert.ok(single.generatedBraceCount > 0);
    assert.equal(cross.generatedBraceCount, single.generatedBraceCount * 2);
});
