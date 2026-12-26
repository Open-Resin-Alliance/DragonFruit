import assert from 'node:assert/strict';
import test from 'node:test';

import { clearHistory, getHistoryStackBytes, peekUndo, redo, undo } from '../../history/historyStore';
import type { SupportDeltaPayload } from '../history/actionTypes';
import { captureSupportEditSnapshot, pushSupportEditHistory } from '../history/supportEditHistory';
import { registerSupportHistoryHandlers } from '../history/useSupportHistoryHandlers';
import { getSnapshot, resetStore, setSnapshot, updateKnot } from '../state';
import { createEmptySupportCollections, SUPPORT_COLLECTION_KEYS } from '../supportTypeRegistry';
import type { Knot, Roots, SupportState, Trunk } from '../types';

const TRUNKS = 500;
const KNOTS_PER_TRUNK = 2;

/** 500 roots, 500 trunks and 1,000 knots hosted on them. */
function seedLargeState(): void {
    const state: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null, selectedCategory: null, hoveredId: null, hoveredCategory: 'none', interactionWarning: null,
    };
    for (let i = 0; i < TRUNKS; i += 1) {
        const root: Roots = {
            id: `root-${i}`,
            modelId: 'model-a',
            transform: { pos: { x: i, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 3,
            diskHeight: 0.5,
            coneHeight: 0.5,
        };
        const trunk: Trunk = {
            id: `trunk-${i}`,
            modelId: 'model-a',
            rootId: root.id,
            segments: [{
                id: `seg-${i}`,
                diameter: 1,
                bottomJoint: { id: `bottom-${i}`, pos: { x: i, y: 0, z: 0 }, diameter: 1.2 },
                topJoint: { id: `top-${i}`, pos: { x: i, y: 0, z: 10 }, diameter: 1.2 },
            }],
        };
        state.roots[root.id] = root;
        state.trunks[trunk.id] = trunk;
        for (let k = 0; k < KNOTS_PER_TRUNK; k += 1) {
            const knot: Knot = {
                id: `knot-${i}-${k}`,
                parentShaftId: `seg-${i}`,
                t: (k + 1) / (KNOTS_PER_TRUNK + 1),
                pos: { x: i, y: 0, z: (10 * (k + 1)) / (KNOTS_PER_TRUNK + 1) },
                diameter: 1.125,
            };
            state.knots[knot.id] = knot;
        }
    }
    setSnapshot(state);
}

function entityMap(state: SupportState): Map<string, unknown> {
    const entities = new Map<string, unknown>();
    for (const key of SUPPORT_COLLECTION_KEYS) {
        const record = state[key] as Record<string, unknown>;
        for (const id in record) entities.set(`${key}/${id}`, record[id]);
    }
    return entities;
}

test('a support edit records only the entities it changed and restores them by identity', () => {
    resetStore();
    clearHistory();
    const dispose = registerSupportHistoryHandlers();
    try {
        seedLargeState();
        const original = entityMap(getSnapshot());
        assert.ok(original.size >= 2000, 'the state holds 2,000 entities');

        const knotId = 'knot-250-0';
        const knot = getSnapshot().knots[knotId];
        const before = captureSupportEditSnapshot();
        updateKnot({ ...knot, pos: { ...knot.pos, z: knot.pos.z + 1 } });
        pushSupportEditHistory({ id: 'Move knot' }, before, captureSupportEditSnapshot());
        const moved = getSnapshot().knots[knotId];
        const edited = entityMap(getSnapshot());

        const payload = peekUndo()?.payload as SupportDeltaPayload;
        assert.ok(payload.changes.length >= 1 && payload.changes.length <= 5, `${payload.changes.length} changes`);
        assert.ok(getHistoryStackBytes().total < 10_000, `${getHistoryStackBytes().total} payload bytes`);

        undo();
        assert.equal(getSnapshot().knots[knotId], knot, 'undo restores the exact knot object');
        for (const [id, entity] of entityMap(getSnapshot())) {
            assert.equal(entity, original.get(id), `${id} keeps its identity across undo`);
        }

        redo();
        assert.equal(getSnapshot().knots[knotId], moved, 'redo restores the moved knot');
        for (const [id, entity] of entityMap(getSnapshot())) {
            assert.equal(entity, edited.get(id), `${id} keeps its identity across redo`);
        }
    } finally {
        dispose();
        resetStore();
        clearHistory();
    }
});
