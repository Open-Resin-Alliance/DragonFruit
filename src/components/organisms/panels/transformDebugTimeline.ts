// Module level so the transform handlers can stamp it without Home holding a
// ref for the overlay's benefit. A readout only: nothing here feeds behaviour.

type DebugStamp = { perfMs: number; epochMs: number };

export type TransformDebugTimeline = {
    lastOperation: 'move' | 'rotate' | 'scale' | null;
    dragReleasedAt: DebugStamp | null;
    liveCalculatedAt: DebugStamp | null;
    storeUpdateStartedAt: DebugStamp | null;
    storeUpdatedAt: DebugStamp | null;
    supportStoreUpdatedAt: DebugStamp | null;
    kickstandStoreUpdatedAt: DebugStamp | null;
    activeModelStoreObservedAt: DebugStamp | null;
};

const timeline: TransformDebugTimeline = {
    lastOperation: null,
    dragReleasedAt: null,
    liveCalculatedAt: null,
    storeUpdateStartedAt: null,
    storeUpdatedAt: null,
    supportStoreUpdatedAt: null,
    kickstandStoreUpdatedAt: null,
    activeModelStoreObservedAt: null,
};

export function stampNow(): DebugStamp {
    return { perfMs: performance.now(), epochMs: Date.now() };
}

export function recordTransformDebug<K extends keyof TransformDebugTimeline>(
    key: K,
    value: TransformDebugTimeline[K],
): void {
    timeline[key] = value;
}

/** A copy, so the overlay cannot be torn by a write mid-render. */
export function readTransformDebugTimeline(): TransformDebugTimeline {
    return { ...timeline };
}
