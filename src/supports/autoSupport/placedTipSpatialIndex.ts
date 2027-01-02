import {
    contactEndpointsFor,
    SHAFT_HOSTED_MEMBER_TYPES,
    SUPPORT_STATE_TYPES,
    type SupportTypeId,
} from '../supportTypeRegistry';
import type { SupportOrigin, SupportState, Vec3 } from '../types';
import {
    canUseNativeTipConflict,
    findTipConflictNative,
    type NativeTipConflictEntry,
} from './nativeTipConflict';
import { draftRemoveEntity, draftRemovePrimitive } from './supportDraft';

export const CELL_SIZE_MM = 0.5;
/** Guard against cell-boundary rounding in bounded nearby snapshot bounds. */
const NEARBY_SNAPSHOT_MARGIN_MM = 1e-6;

function matchesNativeTipConflict(entry: PlacedTipEntry, matched: NativeTipConflictEntry): boolean {
    return entry.id === matched.id
        && entry.kind === matched.kind
        && (entry.entityId ?? null) === (matched.entityId ?? null)
        && entry.pos.x === matched.pos.x
        && entry.pos.y === matched.pos.y
        && entry.pos.z === matched.pos.z
        && entry.radiusMm === matched.radiusMm
        && (entry.origin ?? null) === (matched.origin ?? null)
        && Boolean(entry.isPreExisting) === Boolean(matched.isPreExisting);
}

/**
 * Map the native match back to the exact stored JS entry (preserving identity,
 * stored normal and optional-property presence). Construction is only a
 * defensive fallback for an impossible native mismatch.
 */
function resolveNativeTipConflict(
    candidates: readonly PlacedTipEntry[],
    matched: NativeTipConflictEntry | null,
): PlacedTipEntry | null {
    if (matched === null) return null;
    for (const entry of candidates) {
        if (matchesNativeTipConflict(entry, matched)) return entry;
    }
    for (const entry of candidates) {
        if (entry.id === matched.id
            && entry.pos.x === matched.pos.x
            && entry.pos.y === matched.pos.y
            && entry.pos.z === matched.pos.z) {
            return entry;
        }
    }
    const fallback: PlacedTipEntry = {
        id: matched.id,
        kind: matched.kind as PlacedTipEntry['kind'],
        pos: { x: matched.pos.x, y: matched.pos.y, z: matched.pos.z },
        normal: { x: matched.normal.x, y: matched.normal.y, z: matched.normal.z },
        radiusMm: matched.radiusMm,
    };
    if (matched.entityId !== undefined) fallback.entityId = matched.entityId;
    if (matched.origin !== undefined) fallback.origin = matched.origin as SupportOrigin;
    if (matched.isPreExisting !== undefined) fallback.isPreExisting = matched.isPreExisting;
    return fallback;
}

export interface PlacedTipEntry {
    id: string;
    entityId?: string;
    kind: SupportTypeId | 'candidate';
    pos: Vec3;
    normal: Vec3;
    radiusMm: number;
    origin?: SupportOrigin;
    isPreExisting?: boolean;
}

export interface TipConflictFindOptions {
    excludeEntityIds?: ReadonlySet<string>;
    allowColocatedBrace?: boolean;
    relaxedProtectedPacking?: boolean;
}

const FALLBACK_NORMAL: Vec3 = { x: 0, y: 0, z: -1 };
/** Above this many nearby entries the RPC+JSON cost exceeds the JS scan. */
const MAX_NATIVE_TIP_CONFLICT_ENTRIES = 2048;

function isFiniteVec3(v: Vec3 | undefined): v is Vec3 {
    return Boolean(v)
        && Number.isFinite(v!.x)
        && Number.isFinite(v!.y)
        && Number.isFinite(v!.z);
}

function normalizeVec3(v: Vec3 | undefined): Vec3 {
    if (!isFiniteVec3(v)) return FALLBACK_NORMAL;
    const len = Math.hypot(v.x, v.y, v.z);
    if (len < 1e-9) return FALLBACK_NORMAL;
    return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function hashCellKey(cx: number, cy: number): string {
    return `${cx}:${cy}`;
}

/**
 * Spatial hash of placed contact tips for radius-scaled coplanar duplicate checks.
 * Exempts opposing/orthogonal faces (dot < 0.35) and staircase shelves (|d_perp| > max).
 */
export class PlacedTipSpatialIndex {
    private readonly grid = new Map<string, PlacedTipEntry[]>();
    private readonly byEntityId = new Map<string, Array<{ key: string; entry: PlacedTipEntry }>>();
    private maxRadiusMm = 0;
    private entryCount = 0;

    get size(): number {
        return this.entryCount;
    }

    get maxTipRadiusMm(): number {
        return this.maxRadiusMm;
    }

    insert(entry: PlacedTipEntry): void {
        if (!isFiniteVec3(entry.pos)) return;
        const radiusMm = Number.isFinite(entry.radiusMm) && entry.radiusMm > 0 ? entry.radiusMm : 0;
        const stored: PlacedTipEntry = {
            ...entry,
            pos: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
            normal: normalizeVec3(entry.normal),
            radiusMm,
        };
        const cx = Math.floor(stored.pos.x / CELL_SIZE_MM);
        const cy = Math.floor(stored.pos.y / CELL_SIZE_MM);
        const key = hashCellKey(cx, cy);
        const bucket = this.grid.get(key);
        if (bucket) bucket.push(stored);
        else this.grid.set(key, [stored]);

        if (stored.entityId) {
            const list = this.byEntityId.get(stored.entityId);
            if (list) list.push({ key, entry: stored });
            else this.byEntityId.set(stored.entityId, [{ key, entry: stored }]);
        }
        if (radiusMm > this.maxRadiusMm) this.maxRadiusMm = radiusMm;
        this.entryCount++;
    }

    private snapshotEntry(entry: PlacedTipEntry): PlacedTipEntry {
        return {
            ...entry,
            pos: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
            normal: { x: entry.normal.x, y: entry.normal.y, z: entry.normal.z },
        };
    }

    snapshotEntries(): PlacedTipEntry[] {
        const out: PlacedTipEntry[] = [];
        for (const bucket of this.grid.values()) {
            for (const entry of bucket) {
                out.push(this.snapshotEntry(entry));
            }
        }
        return out;
    }

    /**
     * Snapshot only entries within the 3D Euclidean radius around `origin`.
     * Grid buckets are restricted to the covering XY cell rectangle; when that
     * rectangle is larger than the populated grid, scanning the buckets is
     * cheaper. Returned entries are copies with the same fields as
     * `snapshotEntries`.
     */
    snapshotEntriesNear(origin: Vec3, radiusMm: number): PlacedTipEntry[] {
        if (this.entryCount === 0
            || !isFiniteVec3(origin)
            || !Number.isFinite(radiusMm)
            || radiusMm < 0) {
            return [];
        }
        const radius = radiusMm + NEARBY_SNAPSHOT_MARGIN_MM;
        const radiusSq = radius * radius;
        const minCx = Math.floor((origin.x - radius) / CELL_SIZE_MM);
        const maxCx = Math.floor((origin.x + radius) / CELL_SIZE_MM);
        const minCy = Math.floor((origin.y - radius) / CELL_SIZE_MM);
        const maxCy = Math.floor((origin.y + radius) / CELL_SIZE_MM);

        const out: PlacedTipEntry[] = [];
        const collect = (bucket: readonly PlacedTipEntry[] | undefined): void => {
            if (!bucket) return;
            for (const entry of bucket) {
                const dx = entry.pos.x - origin.x;
                const dy = entry.pos.y - origin.y;
                const dz = entry.pos.z - origin.z;
                if (dx * dx + dy * dy + dz * dz <= radiusSq) {
                    out.push(this.snapshotEntry(entry));
                }
            }
        };

        const cellCount = (maxCx - minCx + 1) * (maxCy - minCy + 1);
        if (cellCount > this.grid.size) {
            for (const bucket of this.grid.values()) collect(bucket);
        } else {
            for (let cx = minCx; cx <= maxCx; cx++) {
                for (let cy = minCy; cy <= maxCy; cy++) {
                    collect(this.grid.get(hashCellKey(cx, cy)));
                }
            }
        }
        return out;
    }

    removeByEntityId(entityId: string): boolean {
        const records = this.byEntityId.get(entityId);
        if (!records || records.length === 0) return false;
        this.byEntityId.delete(entityId);

        let removedMax = false;
        for (const { key, entry } of records) {
            const bucket = this.grid.get(key);
            if (!bucket) continue;
            const idx = bucket.indexOf(entry);
            if (idx >= 0) {
                bucket.splice(idx, 1);
                this.entryCount--;
                if (entry.radiusMm >= this.maxRadiusMm - 1e-12) removedMax = true;
            }
            if (bucket.length === 0) this.grid.delete(key);
        }

        if (removedMax) {
            let nextMax = 0;
            for (const bucket of this.grid.values()) {
                for (const item of bucket) {
                    if (item.radiusMm > nextMax) nextMax = item.radiusMm;
                }
            }
            this.maxRadiusMm = nextMax;
        }
        return true;
    }

    findConflict(
        pos: Vec3,
        normal: Vec3,
        radiusMm: number,
        options?: TipConflictFindOptions,
    ): PlacedTipEntry | null {
        if (options?.allowColocatedBrace === true) return null;
        if (this.entryCount === 0 || !isFiniteVec3(pos)) return null;

        const r2 = Number.isFinite(radiusMm) && radiusMm > 0 ? radiusMm : 0;
        const n2 = normalizeVec3(normal);
        const maxSum = r2 + this.maxRadiusMm;
        const cellSpan = Math.max(
            1,
            Math.ceil((Math.max(0.24, 1.10 * maxSum) + Math.max(0.22, 0.75 * maxSum)) / CELL_SIZE_MM),
        );
        const cx = Math.floor(pos.x / CELL_SIZE_MM);
        const cy = Math.floor(pos.y / CELL_SIZE_MM);

        if (canUseNativeTipConflict()) {
            const candidates: PlacedTipEntry[] = [];
            let overflow = false;
            outer: for (let dx = -cellSpan; dx <= cellSpan; dx++) {
                for (let dy = -cellSpan; dy <= cellSpan; dy++) {
                    const bucket = this.grid.get(hashCellKey(cx + dx, cy + dy));
                    if (!bucket) continue;
                    for (const entry of bucket) {
                        if (candidates.length >= MAX_NATIVE_TIP_CONFLICT_ENTRIES) {
                            overflow = true;
                            break outer;
                        }
                        candidates.push(entry);
                    }
                }
            }
            if (!overflow && candidates.length > 0) {
                const native = findTipConflictNative({
                    pos,
                    normal,
                    radiusMm,
                    options,
                    entries: candidates,
                });
                if (native) return resolveNativeTipConflict(candidates, native.entry);
            }
        }

        let best: PlacedTipEntry | null = null;
        let bestTan = Infinity;
        let bestDSq = Infinity;

        for (let dx = -cellSpan; dx <= cellSpan; dx++) {
            for (let dy = -cellSpan; dy <= cellSpan; dy++) {
                const bucket = this.grid.get(hashCellKey(cx + dx, cy + dy));
                if (!bucket) continue;
                for (const entry of bucket) {
                    if (entry.entityId && options?.excludeEntityIds?.has(entry.entityId)) continue;
                    const r1 = entry.radiusMm;
                    const n1 = entry.normal;
                    const dot = n1.x * n2.x + n1.y * n2.y + n1.z * n2.z;
                    if (dot < 0.35) continue;

                    const nAvg = normalizeVec3({
                        x: n1.x + n2.x,
                        y: n1.y + n2.y,
                        z: n1.z + n2.z,
                    });
                    const vx = pos.x - entry.pos.x;
                    const vy = pos.y - entry.pos.y;
                    const vz = pos.z - entry.pos.z;
                    const dSq = vx * vx + vy * vy + vz * vz;
                    const dPerp = vx * nAvg.x + vy * nAvg.y + vz * nAvg.z;
                    if (Math.abs(dPerp) > Math.max(0.22, 0.75 * (r1 + r2))) continue;

                    const dTan = Math.sqrt(Math.max(0, dSq - dPerp * dPerp));
                    const tanThreshold = options?.relaxedProtectedPacking
                        ? Math.max(0.14, 0.60 * (r1 + r2))
                        : Math.max(0.24, 1.10 * (r1 + r2));
                    if (dTan < tanThreshold) {
                        if (
                            dTan < bestTan - 1e-12
                            || (Math.abs(dTan - bestTan) <= 1e-12
                                && (dSq < bestDSq - 1e-12
                                    || (Math.abs(dSq - bestDSq) <= 1e-12 && best !== null && entry.id.localeCompare(best.id) < 0)))
                        ) {
                            best = entry;
                            bestTan = dTan;
                            bestDSq = dSq;
                        }
                    }
                }
            }
        }
        return best;
    }
}

function extractEntityTipEntries(
    typeId: SupportTypeId,
    entity: unknown,
    defaultTipDiameterMm: number,
    isPreExisting: boolean,
): PlacedTipEntry[] {
    if (!entity || typeof entity !== 'object') return [];
    const record = entity as Record<string, unknown>;
    const entityId = typeof record.id === 'string' ? record.id : undefined;
    if (!entityId) return [];
    const origin = record.origin as SupportOrigin | undefined;

    const entries: PlacedTipEntry[] = [];
    for (const endpoint of contactEndpointsFor(typeId)) {
        const contact = record[endpoint.field];
        if (!contact || typeof contact !== 'object') continue;
        const c = contact as Record<string, unknown>;
        const pos = c.pos as Vec3 | undefined;
        if (!isFiniteVec3(pos)) continue;

        let normal: Vec3 | undefined;
        let diaMm: number | undefined;
        if (endpoint.kind === 'cone') {
            normal = (c.surfaceNormal as Vec3 | undefined) ?? (c.normal as Vec3 | undefined);
            const profile = c.profile as { contactDiameterMm?: number; maxContactDiameterMm?: number } | undefined;
            diaMm = profile?.contactDiameterMm ?? profile?.maxContactDiameterMm;
        } else {
            normal = (c.surfaceNormal as Vec3 | undefined) ?? (c.coneAxis as Vec3 | undefined);
            diaMm = typeof c.contactDiameterMm === 'number' ? c.contactDiameterMm : undefined;
        }
        const effectiveDia = typeof diaMm === 'number' && Number.isFinite(diaMm) && diaMm > 0
            ? diaMm
            : defaultTipDiameterMm;
        entries.push({
            id: `${entityId}:${endpoint.field}`,
            entityId,
            kind: typeId,
            pos,
            normal: normalizeVec3(normal),
            radiusMm: Math.max(0.01, effectiveDia * 0.5),
            origin,
            isPreExisting,
        });
    }
    return entries;
}

export function seedTipIndexFromSupportState(
    before: SupportState,
    modelId: string | undefined,
    defaultTipDiameterMm: number,
): PlacedTipSpatialIndex {
    const index = new PlacedTipSpatialIndex();
    for (const descriptor of SUPPORT_STATE_TYPES) {
        if (contactEndpointsFor(descriptor.id).length === 0) continue;
        const collection = before[descriptor.location.key] as unknown as
            | Record<string, { modelId?: string }>
            | undefined;
        for (const entity of Object.values(collection ?? {})) {
            if (modelId !== undefined && entity.modelId !== modelId) continue;
            for (const entry of extractEntityTipEntries(descriptor.id, entity, defaultTipDiameterMm, true)) {
                index.insert(entry);
            }
        }
    }
    return index;
}

export function registerEntityTips(
    index: PlacedTipSpatialIndex,
    typeId: SupportTypeId,
    entity: unknown,
    defaultTipDiameterMm: number,
): void {
    if (!entity || typeof entity !== 'object') return;
    const id = (entity as { id?: unknown }).id;
    if (typeof id === 'string') index.removeByEntityId(id);
    for (const entry of extractEntityTipEntries(typeId, entity, defaultTipDiameterMm, false)) {
        index.insert(entry);
    }
}

export function unregisterEntityTips(index: PlacedTipSpatialIndex, entityId: string): boolean {
    return index.removeByEntityId(entityId);
}

export function isKnotReferenced(draft: SupportState, knotId: string): boolean {
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        for (const member of Object.values(coll ?? {})) {
            if (member[knotField] === knotId) return true;
        }
    }
    for (const brace of Object.values(draft.braces ?? {})) {
        if (brace.startKnotId === knotId || brace.endKnotId === knotId) return true;
    }
    for (const kickstand of Object.values(draft.kickstands ?? {})) {
        if (kickstand.hostKnotId === knotId) return true;
    }
    return false;
}

export function hasEntityDependentsOrBraces(draft: SupportState, entityId: string): boolean {
    const ownedIds = new Set<string>([entityId]);
    for (const descriptor of SUPPORT_STATE_TYPES) {
        const coll = draft[descriptor.location.key] as unknown as
            | Record<string, { segments?: Array<{ id: string }> }>
            | undefined;
        const entity = coll?.[entityId];
        if (entity) {
            for (const seg of entity.segments ?? []) ownedIds.add(seg.id);
            break;
        }
    }

    const hostedKnotIds = new Set<string>();
    for (const [kid, knot] of Object.entries(draft.knots ?? {})) {
        if (ownedIds.has(knot.parentShaftId)) hostedKnotIds.add(kid);
    }

    for (const kickstand of Object.values(draft.kickstands ?? {})) {
        if (ownedIds.has(kickstand.hostSegmentId) || hostedKnotIds.has(kickstand.hostKnotId)) {
            return true;
        }
    }
    if (hostedKnotIds.size === 0) return false;

    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        for (const member of Object.values(coll ?? {})) {
            if (member.id === entityId) continue;
            const knotId = member[knotField];
            if (typeof knotId === 'string' && hostedKnotIds.has(knotId)) return true;
        }
    }
    for (const brace of Object.values(draft.braces ?? {})) {
        if (hostedKnotIds.has(brace.startKnotId) || hostedKnotIds.has(brace.endKnotId)) return true;
    }
    return false;
}

export function canSupersedeOverhangLeaf(
    draft: SupportState,
    conflict: PlacedTipEntry,
    newZMm: number,
): boolean {
    return !conflict.isPreExisting
        && conflict.kind === 'leaf'
        && conflict.origin === 'overhang'
        && Boolean(conflict.entityId)
        && newZMm < conflict.pos.z - 0.15
        && !hasEntityDependentsOrBraces(draft, conflict.entityId!);
}

export function removeLeafAndUnusedKnot(draft: SupportState, leafId: string): SupportState {
    const leaf = draft.leaves?.[leafId];
    if (!leaf) return draft;
    const knotId = leaf.parentKnotId;
    let next = draftRemoveEntity(draft, 'leaf', leafId);
    if (knotId && !isKnotReferenced(next, knotId)) {
        next = draftRemovePrimitive(next, 'knots', knotId);
    }
    return next;
}
