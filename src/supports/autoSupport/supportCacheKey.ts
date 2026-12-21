import { SUPPORT_COLLECTION_KEYS } from '../supportTypeRegistry';
import type { SupportState } from '../types';

/**
 * Geometry-relevant support-state key: every support collection plus the
 * intentional-uncovered policy. Interaction fields (selection, hover, warning)
 * are deliberately excluded: moving the pointer over Generate changes them,
 * and they never influence placement or verification geometry.
 */
export function canonicalSupportStateKey(
    state: SupportState | null | undefined,
    modelId?: string,
): string {
    if (!state) return '';
    const collections: Record<string, unknown> = {};
    for (const key of SUPPORT_COLLECTION_KEYS) {
        collections[key] = state[key] ?? {};
    }
    let uncovered = state.intentionallyUncoveredIslandIdsByModel ?? null;
    if (uncovered && modelId) {
        const remaining: Record<string, string[]> = {};
        for (const [id, ids] of Object.entries(uncovered)) {
            if (id !== modelId) remaining[id] = ids;
        }
        uncovered = Object.keys(remaining).length > 0 ? remaining : null;
    }
    return JSON.stringify({
        collections,
        intentionallyUncoveredIslandIdsByModel: uncovered,
    });
}

/** Carry the current interaction fields onto a cached plan/draft snapshot. */
export function copySupportInteractionState(target: SupportState | null | undefined, source: SupportState): void {
    if (!target) return;
    const from = source as unknown as Record<string, unknown>;
    const to = target as unknown as Record<string, unknown>;
    for (const key of ['selectedId', 'selectedCategory', 'hoveredId', 'hoveredCategory', 'interactionWarning']) {
        if (Object.prototype.hasOwnProperty.call(from, key)) to[key] = from[key];
        else delete to[key];
    }
}
