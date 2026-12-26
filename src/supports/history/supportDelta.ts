import type { MessageDescriptor } from '@lingui/core';
import { SUPPORT_COLLECTION_KEYS, type SupportCollectionKey } from '../supportTypeRegistry';
import type { SupportState } from '../types';
import type { SupportDeltaActionType } from './actionTypes';
import { pushSupportHistory } from './supportHistory';

/** One entity that differs between two support states; `undefined` is absent. */
export type SupportEntityChange = { key: SupportCollectionKey; id: string; before: unknown; after: unknown };

/** Bytes history charges per support entity it retains. */
export const SUPPORT_ENTITY_BYTES = 700;

/**
 * The entities that differ between two support states, held by reference. The
 * store is copy-on-write, so an unchanged entity is the same object in both and
 * a changed one keeps its previous object in `before`.
 */
export function diffSupportStates(before: SupportState, after: SupportState): SupportEntityChange[] {
    const changes: SupportEntityChange[] = [];
    for (const key of SUPPORT_COLLECTION_KEYS) {
        const b = before[key] as Record<string, unknown>;
        const a = after[key] as Record<string, unknown>;
        if (b === a) continue;
        for (const id in b) {
            if (b[id] !== a[id]) changes.push({ key, id, before: b[id], after: a[id] });
        }
        for (const id in a) {
            if (b[id] === undefined) changes.push({ key, id, before: undefined, after: a[id] });
        }
    }
    return changes;
}

/** Pushes the entities that differ between two states as one step; pushes nothing when none do. */
export function pushSupportDelta(
    type: SupportDeltaActionType,
    before: SupportState,
    after: SupportState,
    description?: MessageDescriptor,
): void {
    const changes = diffSupportStates(before, after);
    if (changes.length === 0) return;
    pushSupportHistory(
        { type, description, payload: { changes } },
        { payloadOwned: true, bytes: changes.length * SUPPORT_ENTITY_BYTES },
    );
}
