import { SUPPORT_TYPES } from './supportTypeRegistry';

/**
 * Rewrite a support payload written under a type's former names or former shape
 * into what the store reads today. Without this pass those entities load into no
 * collection and are dropped with no error. The old spellings are declared on
 * each descriptor as `renamedFrom`; the old nesting as `serialisedAsBundle`.
 */

/** A payload keyed by support collection, as the wire format writes it. */
type SupportPayload = Record<string, unknown>;

/** Every descriptor's former collection key, mapped to the key in use now. */
const COLLECTION_KEY_MIGRATIONS: readonly { from: string; to: string }[] =
    SUPPORT_TYPES.flatMap((descriptor) => (
        (descriptor.renamedFrom?.collectionKeys ?? []).map((from) => ({
            from,
            to: descriptor.location.key,
        }))
    ));

/** Every former type id, mapped to the id in use now. */
const TYPE_ID_MIGRATIONS: readonly { from: string; to: string }[] =
    SUPPORT_TYPES.flatMap((descriptor) => (
        (descriptor.renamedFrom?.ids ?? []).map((from) => ({ from, to: descriptor.id }))
    ));

/** The current id for a possibly-former one. */
function currentTypeId(typeId: unknown): string | undefined {
    if (typeof typeId !== 'string') return undefined;
    return TYPE_ID_MIGRATIONS.find((m) => m.from === typeId)?.to;
}

/** Types once written as `{ <singular>, root, hostKnot }` rather than as entities. */
const BUNDLED_TYPES = SUPPORT_TYPES.filter((descriptor) => descriptor.serialisedAsBundle);

const isBundle = (value: unknown, singular: string): boolean =>
    !!value && typeof value === 'object' && singular in (value as object);

/**
 * Unwrap a nested entry into its entity, recovering the primitives it nests.
 *
 * The entity already references its root and host knot by id, so the nesting
 * duplicated the flat collections. One writer filled neither, so the nested
 * copies are moved rather than dropped.
 */
function flattenBundles(source: SupportPayload): SupportPayload | null {
    const nested = BUNDLED_TYPES.filter((descriptor) => {
        const entities = source[descriptor.location.key];
        return Array.isArray(entities) && entities.some((entity) => isBundle(entity, descriptor.singular));
    });
    if (nested.length === 0) return null;

    const roots = [...(source.roots as { id: string }[] ?? [])];
    const knots = [...(source.knots as { id: string }[] ?? [])];
    const rootIds = new Set(roots.map((item) => item.id));
    const knotIds = new Set(knots.map((item) => item.id));
    const flattened: SupportPayload = { ...source };

    for (const descriptor of nested) {
        flattened[descriptor.location.key] = (source[descriptor.location.key] as unknown[]).map((entry) => {
            if (!isBundle(entry, descriptor.singular)) return entry;
            const bundle = entry as Record<string, { id: string } | undefined>;
            const root = bundle.root;
            const hostKnot = bundle.hostKnot;
            if (root && !rootIds.has(root.id)) { rootIds.add(root.id); roots.push(root); }
            if (hostKnot && !knotIds.has(hostKnot.id)) { knotIds.add(hostKnot.id); knots.push(hostKnot); }
            return bundle[descriptor.singular];
        });
    }

    flattened.roots = roots;
    flattened.knots = knots;
    return flattened;
}

/**
 * Migrate a support payload. Idempotent; an already-current payload is returned
 * by identity, and the input is never mutated.
 */
export function migrateLegacySupportPayload<T>(payload: T): T {
    if (!payload || typeof payload !== 'object') return payload;
    const source = payload as SupportPayload;

    // Nothing to do unless a former collection key is present, or some entity
    // still carries a former type id.
    const hasFormerKey = COLLECTION_KEY_MIGRATIONS.some(({ from }) => from in source);
    const hasFormerStamp = !hasFormerKey && SUPPORT_TYPES.some((descriptor) => {
        const entities = source[descriptor.location.key];
        return Array.isArray(entities) && entities.some((entity) => {
            const record = entity as { typeId?: unknown; origin?: unknown } | null;
            return currentTypeId(record?.typeId) || currentTypeId(record?.origin);
        });
    });
    const flattened = flattenBundles(source);
    if (!hasFormerKey && !hasFormerStamp && !flattened) return payload;

    const migrated: SupportPayload = { ...(flattened ?? source) };

    for (const { from, to } of COLLECTION_KEY_MIGRATIONS) {
        if (!(from in migrated)) continue;
        const legacy = migrated[from];
        // A payload carrying both keys has stale residue under the former one.
        if (!(to in migrated)) migrated[to] = legacy;
        delete migrated[from];
    }

    for (const descriptor of SUPPORT_TYPES) {
        const entities = migrated[descriptor.location.key];
        if (!Array.isArray(entities)) continue;
        if (!entities.some((entity) => {
            const record = entity as { typeId?: unknown; origin?: unknown } | null;
            return currentTypeId(record?.typeId) || currentTypeId(record?.origin);
        })) continue;
        migrated[descriptor.location.key] = entities.map((entity) => {
            const record = entity as { typeId?: unknown; origin?: unknown } | null;
            const to = currentTypeId(record?.typeId);
            // `origin` is a separate vocabulary that can carry the same former
            // name, so it migrates separately.
            const originTo = currentTypeId(record?.origin);
            if (!to && !originTo) return entity;
            return {
                ...(entity as object),
                ...(to ? { typeId: to } : {}),
                ...(originTo ? { origin: originTo } : {}),
            };
        });
    }

    return migrated as T;
}
