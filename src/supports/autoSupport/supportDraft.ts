import { getSupportTypeDescriptor, type PlacementPrimitives, type SupportEntityFor, type SupportTypeId } from '../supportTypeRegistry';
import type { Knot, Roots, SupportState } from '../types';

/**
 * Immutable draft mutations for the auto-support PLAN phase.
 *
 * The auto pipeline must compute the whole placement against a LOCAL draft
 * state (no store commits, no notify()) so the run is one atomic commit and
 * the computation can later move into a worker. These mirror the entity-add
 * arm of the store's `addSupportEntity` (state.ts), minus the settings-code-hex
 * cache and the `notify()` side effects.
 *
 * A draft the run owns outright is marked by `createOwnedDraft`. Its
 * collections are copied once, on their first write, and mutated in place
 * afterwards: copying a 600-entry collection for every placement was two
 * thirds of an auto-support run's time, and the copies bought nothing because
 * the run is the only holder of the draft.
 */

const OWNED_DRAFT = Symbol('dragonfruitOwnedSupportDraft');
const DRAFT_VERSION = Symbol('dragonfruitSupportDraftVersion');
const READ_ONLY_DRAFT_VIEW = new WeakSet<SupportState>();

/** A shallow snapshot that is never mutated, so derived indexes can cache on
 *  its object identity even though it carries no draft version. */
export function markReadOnlyDraftView<T extends SupportState>(view: T): T {
    READ_ONLY_DRAFT_VIEW.add(view);
    return view;
}

export function isDraftCacheSafe(state: SupportState): boolean {
    return isOwnedDraft(state) || READ_ONLY_DRAFT_VIEW.has(state);
}

/** Collections this draft may mutate directly; they are its own copies. */
type OwnedCollections = Set<string>;

/**
 * A draft the plan owns outright, safe to mutate in place.
 *
 * The spread reads the source's collection views once, so the new state has
 * its own top level; each collection is still the source's object until the
 * first write copies it. Never hand the source to anything else afterwards.
 */
export function createOwnedDraft(source: SupportState): SupportState {
    const draft = { ...source } as SupportState;
    Object.defineProperty(draft, OWNED_DRAFT, {
        value: new Set<string>() as OwnedCollections,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(draft, DRAFT_VERSION, {
        value: 0,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return draft;
}

/** Monotonic version for the leaf-path broad-phase cache. An owned draft is
 *  mutated in place, so object identity alone does not say it is unchanged. */
export function draftVersion(state: SupportState): number {
    return (state as SupportState & { [DRAFT_VERSION]?: number })[DRAFT_VERSION] ?? 0;
}

export function bumpDraftVersion(state: SupportState): void {
    const record = state as SupportState & { [DRAFT_VERSION]?: number };
    const current = record[DRAFT_VERSION];
    if (typeof current === 'number') {
        record[DRAFT_VERSION] = current + 1;
        return;
    }
    Object.defineProperty(state, DRAFT_VERSION, {
        value: 1,
        enumerable: false,
        configurable: true,
        writable: true,
    });
}

/** Check whether a state is an owned draft that may be mutated in place. */
export function isOwnedDraft(state: SupportState): boolean {
    return Boolean((state as SupportState & { [OWNED_DRAFT]?: OwnedCollections })[OWNED_DRAFT]);
}

/**
 * Strips the owned-draft symbol from `state` so no downstream caller or helper
 * can ever mutate a committed live or history snapshot in place.
 */
export function sealOwnedDraft(state: SupportState): SupportState {
    delete (state as unknown as Record<symbol, unknown>)[OWNED_DRAFT];
    return state;
}


/**
 * The draft's own object for `key`, copied the first time it is written.
 * Returns null for an immutable draft, whose callers fall back to spreading.
 */
function writableCollection(draft: SupportState, key: string): Record<string, unknown> | null {
    const owned = (draft as SupportState & { [OWNED_DRAFT]?: OwnedCollections })[OWNED_DRAFT];
    if (!owned) return null;
    if (owned.has(key)) return (draft as unknown as Record<string, Record<string, unknown>>)[key];
    const copy = { ...((draft as unknown as Record<string, Record<string, unknown> | undefined>)[key] ?? {}) };
    Object.defineProperty(draft, key, { configurable: true, enumerable: true, value: copy, writable: true });
    owned.add(key);
    return copy;
}

/**
 * Add one support entity to a draft, stamped with its type.
 *
 * The plan phase commits with a single `setSnapshot`, so an entity entering
 * the draft unstamped reaches the store unstamped.
 */
export function draftAddEntity(
    draft: SupportState,
    typeId: SupportTypeId,
    entity: { id: string },
): SupportState {
    const key = getSupportTypeDescriptor(typeId).location.key;
    const collection = writableCollection(draft, key);
    const stamped = {
        ...entity,
        typeId,
        generatedBy: 'generatedBy' in entity && typeof entity.generatedBy === 'string'
            ? entity.generatedBy
            : 'autoSupport',
    };
    if (!collection) return { ...draft, [key]: { ...draft[key], [entity.id]: stamped } };
    collection[entity.id] = stamped;
    bumpDraftVersion(draft);
    return draft;
}

/** Primitives are not support types and carry no `typeId`. */
export function draftAddPrimitive<K extends 'roots' | 'knots'>(
    draft: SupportState,
    key: K,
    primitive: { id: string },
): SupportState {
    const collection = writableCollection(draft, key);
    if (!collection) return { ...draft, [key]: { ...draft[key], [primitive.id]: primitive } };
    collection[primitive.id] = primitive;
    bumpDraftVersion(draft);
    return draft;
}

/**
 * Remove one entity from a draft. The owned path mutates; an immutable draft
 * gets the same copy-on-write its adders do.
 */
export function draftRemoveEntity(
    draft: SupportState,
    typeId: SupportTypeId,
    id: string,
): SupportState {
    const key = getSupportTypeDescriptor(typeId).location.key;
    const collection = writableCollection(draft, key);
    if (collection) {
        delete collection[id];
        bumpDraftVersion(draft);
        return draft;
    }
    const copy = { ...(draft[key] as unknown as Record<string, unknown>) };
    delete copy[id];
    bumpDraftVersion(draft);
    return { ...draft, [key]: copy };
}

/** Remove one root or knot from a draft. */
export function draftRemovePrimitive<K extends 'roots' | 'knots'>(
    draft: SupportState,
    key: K,
    id: string,
): SupportState {
    const collection = writableCollection(draft, key);
    if (collection) {
        delete collection[id];
        bumpDraftVersion(draft);
        return draft;
    }
    const copy = { ...draft[key] };
    delete (copy as Record<string, unknown>)[id];
    const next = { ...draft, [key]: copy };
    Object.defineProperty(next, DRAFT_VERSION, {
        value: draftVersion(draft) + 1,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return next;
}

/**
 * Commit one placed support: the entity plus every primitive its declared
 * `edges` point at.
 *
 * `location.key` is the collection the entity joins, and each `edges` entry
 * names a field holding a primitive's id and the collection it lives in.
 * `supplied` is keyed by edge field, matching the declaration.
 */
export function draftCommitSupport(
    draft: SupportState,
    typeId: SupportTypeId,
    entity: SupportEntityFor<typeof typeId>,
    supplied: PlacementPrimitives = {},
): SupportState {
    let next = draftAddEntity(draft, typeId, entity);
    for (const edge of getSupportTypeDescriptor(typeId).edges) {
        // A `segment` edge names part of the entity, not a collection member.
        // Only roots and knots are collections a placement can carry in.
        if (edge.to !== 'roots' && edge.to !== 'knots') continue;
        const primitive = supplied[edge.field];
        if (!primitive) continue;
        // The declared edge says which collection this belongs to. The cast is
        // unavoidable: a value keyed by edge field cannot carry its collection.
        if (edge.to === 'roots') next = draftAddPrimitive(next, 'roots', primitive as Roots);
        else next = draftAddPrimitive(next, 'knots', primitive as Knot);
    }
    return next;
}
