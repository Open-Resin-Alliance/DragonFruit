import type {
    Brace,
    Branch,
    Kickstand,
    Leaf,
    Segment,
    Stick,
    SupportOrigin,
    SupportState,
    Twig,
    Vec3,
} from '../types';
import {
    collectOwnedRootIds,
    getSupportTypeDescriptor,
    GRID_HOST_TYPES,
    SHAFT_HOSTED_MEMBER_TYPES,
    SUPPORT_TYPES,
    type SupportCollectionKey,
    type ShaftHostedMemberTypeId,
    type SupportTypeId,
} from '../supportTypeRegistry';
import {
    createOwnedDraft,
    draftAddEntity,
    draftAddPrimitive,
    draftMutationsSince,
    draftRemoveEntity,
    draftRemovePrimitive,
    draftVersion,
    isDraftCacheSafe,
    isOwnedDraft,
    markReadOnlyDraftView,
    type DraftMutationLogEntry,
} from './supportDraft';
import { maxStableAngleForSpanDeg } from './treeSynthesis';
import { perfMark, perfMeasure } from '../PlacementLogic/Pathfinding/pathfindingPerf';

export interface FanShaftSampleLike {
    hostTypeId: SupportTypeId;
    hostId: string;
    segmentId?: string;
    t?: number;
    pos: Vec3;
    diameter: number;
}

export interface ContinuousSegmentProjection {
    t: number;
    pos: Vec3;
    dist2: number;
    spanMm: number;
    lateralMm: number;
    angleDeg: number;
}

export type ContinuousProjectionOutcome =
    | { hit: ContinuousSegmentProjection; refusal: null }
    | { hit: null; refusal: 'noHost' | 'sameZ' | 'angle' };

export interface ContinuousOrKnottedCandidate<T extends FanShaftSampleLike = FanShaftSampleLike> {
    sp: T;
    dist2: number;
    angleDeg: number;
    reuseKnotId?: string;
}

export interface CollectContinuousCandidatesResult<T extends FanShaftSampleLike = FanShaftSampleLike> {
    candidates: Array<ContinuousOrKnottedCandidate<T>>;
    rescue: Array<ContinuousOrKnottedCandidate<T>>;
    refusal: 'noHost' | 'sameZ' | 'angle';
    nearestHostMm: number;
    nearestSteepMm: number;
    steepAngleDeg: number;
}

const MAX_SHARED_KNOT_HOSTED_MEMBERS = 4;
const KNOT_SNAP_SPAN_SLACK_MM = 0.35;
const KNOT_AZIMUTH_MIN_SEP_COS = Math.cos((35 * Math.PI) / 180);
const TAPER_PATH_CELL_MM = 8;
const SEGMENT_GROUP_GRID_CELL_MM = 8;
const SEGMENT_GROUP_GRID_MIN_GROUPS = 24;
const GRID_HOST_COLLECTION_KEYS = new Set<string>(GRID_HOST_TYPES.map((d) => d.location.key as string));

type DraftKnot = SupportState['knots'][string];
interface HostedKnotMember {
    memberId: string;
    dirX: number;
    dirY: number;
}

interface DraftHostEntity {
    modelId?: string;
    origin?: SupportOrigin;
    rootId?: string;
    parentKnotId?: string;
    segments: Segment[];
    contactCone?: { pos: Vec3 };
}

interface ContinuousSegmentGroup<T extends FanShaftSampleLike> {
    key: string;
    hostTypeId: SupportTypeId;
    hostId: string;
    segmentId: string;
    entity: DraftHostEntity;
    segment: Segment;
    segmentIndex: number;
    minT: number;
    maxT: number;
    sampleCount: number;
    singleSample: T;
    samples: T[];
    diameter: number;
    span: { start: Vec3; end: Vec3 } | null;
}

interface CachedHostGroupCheck {
    hostTypeId: SupportTypeId;
    hostId: string;
    entity: DraftHostEntity | undefined;
    valid: boolean;
    segmentsArray: Segment[] | undefined;
    segmentRefs: Segment[] | undefined;
}

interface SegmentGroupCacheEntry<T extends FanShaftSampleLike = FanShaftSampleLike> {
    draft: SupportState;
    draftVersion: number;
    modelId: string;
    shaftPointsLength: number;
    excludedSnapshot: string[];
    hostChecks: CachedHostGroupCheck[];
    segGroups: ContinuousSegmentGroup<T>[];
    singleSampleGroups: ContinuousSegmentGroup<T>[];
    grid: Map<number, number[]> | null;
    seenStamp: Int32Array | null;
    queryStamp: number;
    discreteOnly: T[];
}

const continuousSegmentGroupCache = new WeakMap<readonly FanShaftSampleLike[], SegmentGroupCacheEntry>();

const EMPTY_EXCLUDED_SNAPSHOT: string[] = [];

function snapshotHostIdSet(s: ReadonlySet<string> | undefined): string[] {
    if (!s || s.size === 0) return EMPTY_EXCLUDED_SNAPSHOT;
    return s.size === 1 ? [s.values().next().value as string] : [...s].sort();
}

function matchesExcludedSnapshot(snapshot: string[], live: ReadonlySet<string> | undefined): boolean {
    const liveSize = live?.size ?? 0;
    if (snapshot.length !== liveSize) return false;
    if (liveSize === 0 || !live) return true;
    for (let i = 0; i < snapshot.length; i++) {
        if (!live.has(snapshot[i])) return false;
    }
    return true;
}

function segmentGridCellKey(cx: number, cy: number): number {
    return (cx + 4096) * 8192 + (cy + 4096);
}

function segmentGroupCacheValid<T extends FanShaftSampleLike>(
    entry: SegmentGroupCacheEntry<T>,
    draft: SupportState,
    modelId: string,
    shaftPointsLength: number,
    excluded: ReadonlySet<string> | undefined,
): boolean {
    if (
        entry.draft !== draft
        || entry.modelId !== modelId
        || entry.shaftPointsLength !== shaftPointsLength
        || !matchesExcludedSnapshot(entry.excludedSnapshot, excluded)
    ) {
        return false;
    }
    const curVer = draftVersion(draft);
    if (curVer === entry.draftVersion) return true;
    if (isOwnedDraft(draft)) {
        const ops = draftMutationsSince(draft, entry.draftVersion);
        if (
            ops
            && ops.every(
                (op) =>
                    op.kind !== 'invalidate'
                    && !GRID_HOST_COLLECTION_KEYS.has(op.collectionKey)
                    && (op.collectionKey !== 'roots' || op.kind === 'addPrimitive'),
            )
        ) {
            entry.draftVersion = curVer;
            return true;
        }
    }
    for (const check of entry.hostChecks) {
        const entity = excluded?.has(check.hostId)
            ? undefined
            : hostEntityInDraft(draft, check.hostTypeId, check.hostId);
        if (entity !== check.entity) return false;
        const segments = entity?.segments;
        if (segments !== check.segmentsArray) return false;
        if (segments && check.segmentRefs) {
            if (segments.length !== check.segmentRefs.length) return false;
            for (let i = 0; i < segments.length; i++) {
                if (segments[i] !== check.segmentRefs[i]) return false;
            }
        }
        const valid = Boolean(entity && entity.modelId === modelId);
        if (valid !== check.valid) return false;
    }
    for (const group of entry.segGroups) {
        group.span = group.sampleCount === 1 ? null : resolveHostSegmentSpan(draft, group.entity, group.segment);
    }
    if (entry.grid) {
        entry.grid.clear();
        for (let gi = 0; gi < entry.segGroups.length; gi++) {
            const group = entry.segGroups[gi];
            if (group.sampleCount === 1 || !group.span) continue;
            const { start, end } = group.span;
            const cx0 = Math.floor(Math.min(start.x, end.x) / SEGMENT_GROUP_GRID_CELL_MM);
            const cx1 = Math.floor(Math.max(start.x, end.x) / SEGMENT_GROUP_GRID_CELL_MM);
            const cy0 = Math.floor(Math.min(start.y, end.y) / SEGMENT_GROUP_GRID_CELL_MM);
            const cy1 = Math.floor(Math.max(start.y, end.y) / SEGMENT_GROUP_GRID_CELL_MM);
            for (let cx = cx0; cx <= cx1; cx++) {
                for (let cy = cy0; cy <= cy1; cy++) {
                    const key = segmentGridCellKey(cx, cy);
                    const bucket = entry.grid.get(key);
                    if (bucket) bucket.push(gi);
                    else entry.grid.set(key, [gi]);
                }
            }
        }
    }
    entry.draftVersion = curVer;
    return true;
}

function buildContinuousSegmentGroups<T extends FanShaftSampleLike>(
    shaftPoints: readonly T[],
    draft: SupportState,
    modelId: string,
    excludedCandidateHostIds: ReadonlySet<string> | undefined,
): Pick<SegmentGroupCacheEntry<T>, 'hostChecks' | 'segGroups' | 'singleSampleGroups' | 'grid' | 'seenStamp' | 'queryStamp' | 'discreteOnly'> {
    const hostChecks: CachedHostGroupCheck[] = [];
    const segGroups: ContinuousSegmentGroup<T>[] = [];
    const segGroupByKey = new Map<string, ContinuousSegmentGroup<T>>();
    const discreteOnly: T[] = [];

    let cachedHostId: string | null = null;
    let cachedHostTypeId: SupportTypeId | null = null;
    let cachedHostEntity: DraftHostEntity | undefined;
    let cachedHostValid = false;
    let cachedSegmentId: string | null = null;
    let cachedSegment: Segment | undefined;
    let cachedSegmentIndex = -1;
    let lastGroup: ContinuousSegmentGroup<T> | undefined;
    let lastHostTypeId: SupportTypeId | null = null;
    let lastHostId: string | null = null;
    let lastSegmentId: string | null = null;

    for (const sp of shaftPoints) {
        if (sp.hostId !== cachedHostId || sp.hostTypeId !== cachedHostTypeId) {
            cachedHostId = sp.hostId;
            cachedHostTypeId = sp.hostTypeId;
            const excluded = excludedCandidateHostIds?.has(sp.hostId) ?? false;
            cachedHostEntity = excluded ? undefined : hostEntityInDraft(draft, sp.hostTypeId, sp.hostId);
            cachedHostValid = Boolean(cachedHostEntity && cachedHostEntity.modelId === modelId);
            cachedSegmentId = null;
            cachedSegment = undefined;
            cachedSegmentIndex = -1;
            const segments = cachedHostEntity?.segments;
            hostChecks.push({
                hostTypeId: sp.hostTypeId,
                hostId: sp.hostId,
                entity: cachedHostEntity,
                valid: cachedHostValid,
                segmentsArray: segments,
                segmentRefs: segments ? [...segments] : undefined,
            });
        }
        if (!cachedHostValid || !cachedHostEntity) continue;
        if (!sp.segmentId) {
            discreteOnly.push(sp);
            continue;
        }
        if (sp.segmentId !== cachedSegmentId) {
            cachedSegmentId = sp.segmentId;
            cachedSegmentIndex = (cachedHostEntity.segments ?? []).findIndex((s) => s.id === sp.segmentId);
            cachedSegment = cachedSegmentIndex >= 0 ? cachedHostEntity.segments[cachedSegmentIndex] : undefined;
        }
        if (!cachedSegment) continue;
        const tVal = typeof sp.t === 'number' ? sp.t : 0;
        let group = lastGroup
            && lastHostTypeId === sp.hostTypeId
            && lastHostId === sp.hostId
            && lastSegmentId === sp.segmentId
            ? lastGroup
            : undefined;
        if (!group) {
            const key = `${sp.hostTypeId}:${sp.hostId}:${sp.segmentId}`;
            group = segGroupByKey.get(key);
            if (!group) {
                const created: ContinuousSegmentGroup<T> = {
                    key,
                    hostTypeId: sp.hostTypeId,
                    hostId: sp.hostId,
                    segmentId: sp.segmentId,
                    entity: cachedHostEntity,
                    segment: cachedSegment,
                    segmentIndex: cachedSegmentIndex,
                    minT: typeof sp.t === 'number' ? tVal : 0,
                    maxT: typeof sp.t === 'number' ? tVal : 1,
                    sampleCount: 0,
                    singleSample: sp,
                    samples: [],
                    diameter: sp.diameter,
                    span: null,
                };
                segGroupByKey.set(key, created);
                segGroups.push(created);
                group = created;
            }
            lastGroup = group;
            lastHostTypeId = sp.hostTypeId;
            lastHostId = sp.hostId;
            lastSegmentId = sp.segmentId;
        }
        group.sampleCount++;
        group.samples.push(sp);
        if (typeof sp.t === 'number') {
            if (tVal < group.minT) group.minT = tVal;
            if (tVal > group.maxT) group.maxT = tVal;
        }
    }

    const singleSampleGroups: ContinuousSegmentGroup<T>[] = [];
    const useGrid = segGroups.length >= SEGMENT_GROUP_GRID_MIN_GROUPS;
    const grid = useGrid ? new Map<number, number[]>() : null;
    for (let gi = 0; gi < segGroups.length; gi++) {
        const group = segGroups[gi];
        if (group.sampleCount === 1) {
            singleSampleGroups.push(group);
            continue;
        }
        const span = resolveHostSegmentSpan(draft, group.entity, group.segment);
        group.span = span;
        if (grid && span) {
            const { start, end } = span;
            const cx0 = Math.floor(Math.min(start.x, end.x) / SEGMENT_GROUP_GRID_CELL_MM);
            const cx1 = Math.floor(Math.max(start.x, end.x) / SEGMENT_GROUP_GRID_CELL_MM);
            const cy0 = Math.floor(Math.min(start.y, end.y) / SEGMENT_GROUP_GRID_CELL_MM);
            const cy1 = Math.floor(Math.max(start.y, end.y) / SEGMENT_GROUP_GRID_CELL_MM);
            for (let cx = cx0; cx <= cx1; cx++) {
                for (let cy = cy0; cy <= cy1; cy++) {
                    const cellKey = segmentGridCellKey(cx, cy);
                    const bucket = grid.get(cellKey);
                    if (bucket) bucket.push(gi);
                    else grid.set(cellKey, [gi]);
                }
            }
        }
    }

    return {
        hostChecks,
        segGroups,
        singleSampleGroups,
        grid,
        seenStamp: grid ? new Int32Array(segGroups.length) : null,
        queryStamp: 0,
        discreteOnly,
    };
}

interface PendingKnotHostMember {
    knotId: string;
    member: Record<string, unknown>;
    entry: HostedKnotMember;
}

interface DraftKnotLookup {
    version: number;
    knotsByShaftId: Map<string, DraftKnot[]>;
    knotShaftById: Map<string, string>;
    hostedByModel: Map<string, Map<string, HostedKnotMember[]>>;
    pendingByModel: Map<string, PendingKnotHostMember[]>;
    memberMetaByEntityKey: Map<string, { modelId: string; knotId: string }>;
}

const draftKnotLookupCache = new WeakMap<SupportState, DraftKnotLookup>();
const sharedDraftKnotLookups = new WeakSet<DraftKnotLookup>();

function cloneDraftKnotLookupForExtension(src: DraftKnotLookup): DraftKnotLookup {
    const knotsByShaftId = new Map<string, DraftKnot[]>();
    for (const [k, list] of src.knotsByShaftId) knotsByShaftId.set(k, list.slice());
    const hostedByModel = new Map<string, Map<string, HostedKnotMember[]>>();
    for (const [mId, byKnot] of src.hostedByModel) {
        const inner = new Map<string, HostedKnotMember[]>();
        for (const [kId, list] of byKnot) inner.set(kId, list.map((e) => ({ ...e })));
        hostedByModel.set(mId, inner);
    }
    const pendingByModel = new Map<string, PendingKnotHostMember[]>();
    for (const [mId, list] of src.pendingByModel) {
        pendingByModel.set(mId, list.slice());
    }
    return {
        version: src.version,
        knotsByShaftId,
        knotShaftById: new Map(src.knotShaftById),
        hostedByModel,
        pendingByModel,
        memberMetaByEntityKey: new Map(src.memberMetaByEntityKey),
    };
}

const SHAFT_HOSTED_MEMBER_BY_COLLECTION_KEY = new Map<string, { knotField: string }>(
    SHAFT_HOSTED_MEMBER_TYPES.map(({ collectionKey, knotField }) => [collectionKey as string, { knotField }]),
);

function compareDraftKnotOrder(a: DraftKnot, b: DraftKnot): number {
    return (a.t ?? 0) - (b.t ?? 0)
        || a.pos.z - b.pos.z
        || a.pos.x - b.pos.x
        || a.pos.y - b.pos.y;
}

function hostedKnotDirection(
    knot: DraftKnot | undefined,
    member: Record<string, unknown>,
): { dirX: number; dirY: number } {
    const tip = (member.contactCone as { pos?: Vec3 } | undefined)?.pos;
    if (!knot || !tip) return { dirX: 0, dirY: 0 };
    const vx = tip.x - knot.pos.x;
    const vy = tip.y - knot.pos.y;
    const vLen = Math.hypot(vx, vy);
    return vLen > 1e-4 ? { dirX: vx / vLen, dirY: vy / vLen } : { dirX: 0, dirY: 0 };
}

function buildDraftKnotLookup(draft: SupportState, version: number): DraftKnotLookup {
    const knots = draft.knots ?? {};
    const knotsByShaftId = new Map<string, DraftKnot[]>();
    const knotShaftById = new Map<string, string>();
    for (const knot of Object.values(knots)) {
        if (!knot) continue;
        knotShaftById.set(knot.id, knot.parentShaftId);
        const list = knotsByShaftId.get(knot.parentShaftId);
        if (list) list.push(knot);
        else knotsByShaftId.set(knot.parentShaftId, [knot]);
    }
    for (const list of knotsByShaftId.values()) list.sort(compareDraftKnotOrder);
    return {
        version,
        knotsByShaftId,
        knotShaftById,
        hostedByModel: new Map(),
        pendingByModel: new Map(),
        memberMetaByEntityKey: new Map(),
    };
}

function buildHostedModelLookup(
    draft: SupportState,
    modelId: string,
    memberMetaByEntityKey: Map<string, { modelId: string; knotId: string }>,
): { hostedByKnotId: Map<string, HostedKnotMember[]>; pending: PendingKnotHostMember[] } {
    const hostedByKnotId = new Map<string, HostedKnotMember[]>();
    const pending: PendingKnotHostMember[] = [];
    const knots = draft.knots ?? {};
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        if (!coll) continue;
        for (const [mId, member] of Object.entries(coll)) {
            if (member.modelId !== modelId) continue;
            const kid = memberKnotIdFromRecord(member, knotField);
            if (!kid) continue;
            const knot = knots[kid];
            const { dirX, dirY } = hostedKnotDirection(knot, member);
            const entry: HostedKnotMember = { memberId: mId, dirX, dirY };
            const list = hostedByKnotId.get(kid);
            if (list) list.push(entry);
            else hostedByKnotId.set(kid, [entry]);
            memberMetaByEntityKey.set(`${collectionKey}\0${mId}`, { modelId, knotId: kid });
            if (!knot) pending.push({ knotId: kid, member, entry });
        }
    }
    return { hostedByKnotId, pending };
}

function removeMemberFromKnotLookup(lookup: DraftKnotLookup, collectionKey: string, id: string): void {
    const key = `${collectionKey}\0${id}`;
    const meta = lookup.memberMetaByEntityKey.get(key);
    if (!meta) return;
    lookup.memberMetaByEntityKey.delete(key);
    const hostedByKnotId = lookup.hostedByModel.get(meta.modelId);
    const list = hostedByKnotId?.get(meta.knotId);
    if (list) {
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].memberId === id) {
                list.splice(i, 1);
                break;
            }
        }
        if (list.length === 0) hostedByKnotId!.delete(meta.knotId);
    }
    const pending = lookup.pendingByModel.get(meta.modelId);
    if (pending && pending.length > 0) {
        for (let i = pending.length - 1; i >= 0; i--) {
            if (pending[i].entry.memberId === id) pending.splice(i, 1);
        }
    }
}

function applyKnotLookupMutation(
    draft: SupportState,
    lookup: DraftKnotLookup,
    op: DraftMutationLogEntry,
): boolean {
    if (op.kind === 'invalidate') return false;
    if (op.kind === 'addPrimitive' || op.kind === 'replacePrimitive' || op.kind === 'removePrimitive') {
        if (op.collectionKey === 'roots') return true;
        if (op.collectionKey !== 'knots') return false;
        const oldShaftId = lookup.knotShaftById.get(op.id);
        if (oldShaftId !== undefined) {
            lookup.knotShaftById.delete(op.id);
            const oldList = lookup.knotsByShaftId.get(oldShaftId);
            if (oldList) {
                for (let i = oldList.length - 1; i >= 0; i--) {
                    if (oldList[i].id === op.id) {
                        oldList.splice(i, 1);
                        break;
                    }
                }
                if (oldList.length === 0) lookup.knotsByShaftId.delete(oldShaftId);
            }
        }
        const knot = op.kind === 'removePrimitive' ? undefined : draft.knots?.[op.id];
        if (knot) {
            lookup.knotShaftById.set(op.id, knot.parentShaftId);
            const list = lookup.knotsByShaftId.get(knot.parentShaftId);
            if (list) {
                list.push(knot);
                list.sort(compareDraftKnotOrder);
            } else {
                lookup.knotsByShaftId.set(knot.parentShaftId, [knot]);
            }
        }
        for (const pending of lookup.pendingByModel.values()) {
            if (pending.length === 0) continue;
            let write = 0;
            for (const item of pending) {
                if (item.knotId !== op.id) {
                    pending[write++] = item;
                    continue;
                }
                const { dirX, dirY } = hostedKnotDirection(knot, item.member);
                item.entry.dirX = dirX;
                item.entry.dirY = dirY;
            }
            if (knot) pending.length = write;
        }
        return true;
    }
    if (op.kind === 'removeEntity' || op.kind === 'replaceEntity') {
        removeMemberFromKnotLookup(lookup, op.collectionKey, op.id);
        if (op.kind === 'removeEntity') return true;
    }
    const memberType = SHAFT_HOSTED_MEMBER_BY_COLLECTION_KEY.get(op.collectionKey);
    if (!memberType) return true;
    const collections = draft as unknown as Record<string, Record<string, Record<string, unknown>> | undefined>;
    const member = collections[op.collectionKey]?.[op.id];
    if (!member) return true;
    const modelId = member.modelId;
    if (typeof modelId !== 'string') return true;
    const hostedByKnotId = lookup.hostedByModel.get(modelId);
    if (!hostedByKnotId) return true;
    const kid = memberKnotIdFromRecord(member, memberType.knotField);
    if (!kid) return true;
    const knot = draft.knots?.[kid];
    const { dirX, dirY } = hostedKnotDirection(knot, member);
    const entry: HostedKnotMember = { memberId: op.id, dirX, dirY };
    const list = hostedByKnotId.get(kid);
    if (list) list.push(entry);
    else hostedByKnotId.set(kid, [entry]);
    lookup.memberMetaByEntityKey.set(`${op.collectionKey}\0${op.id}`, { modelId, knotId: kid });
    if (!knot) {
        const pending = lookup.pendingByModel.get(modelId);
        if (pending) pending.push({ knotId: kid, member, entry });
        else lookup.pendingByModel.set(modelId, [{ knotId: kid, member, entry }]);
    }
    return true;
}

function draftKnotLookupFor(
    draft: SupportState,
    modelId: string,
): { hostedByKnotId: Map<string, HostedKnotMember[]>; knotsByShaftId: Map<string, DraftKnot[]> } {
    const cacheable = isDraftCacheSafe(draft);
    const version = draftVersion(draft);
    let lookup = cacheable ? draftKnotLookupCache.get(draft) : undefined;
    if (!lookup || lookup.version !== version) {
        let nextLookup: DraftKnotLookup | undefined;
        if (lookup && cacheable) {
            const ops = draftMutationsSince(draft, lookup.version);
            if (ops) {
                let targetLookup = lookup;
                if (ops.length > 0 && sharedDraftKnotLookups.has(targetLookup)) {
                    targetLookup = cloneDraftKnotLookupForExtension(targetLookup);
                }
                let extended = true;
                for (const op of ops) {
                    if (!applyKnotLookupMutation(draft, targetLookup, op)) {
                        extended = false;
                        break;
                    }
                }
                if (extended) {
                    targetLookup.version = version;
                    nextLookup = targetLookup;
                    if (targetLookup !== lookup) {
                        draftKnotLookupCache.set(draft, targetLookup);
                    }
                }
            }
        }
        if (!nextLookup) {
            nextLookup = buildDraftKnotLookup(draft, version);
            if (cacheable) draftKnotLookupCache.set(draft, nextLookup);
        }
        lookup = nextLookup;
    }
    let hostedByKnotId = lookup.hostedByModel.get(modelId);
    if (!hostedByKnotId) {
        const built = buildHostedModelLookup(draft, modelId, lookup.memberMetaByEntityKey);
        hostedByKnotId = built.hostedByKnotId;
        lookup.hostedByModel.set(modelId, hostedByKnotId);
        if (built.pending.length > 0) lookup.pendingByModel.set(modelId, built.pending);
    }
    return { hostedByKnotId, knotsByShaftId: lookup.knotsByShaftId };
}

/**
 * Returns true if any hosted member, brace, or kickstand in `draft` still references `knotId`.
 */
export function isKnotReferencedInDraft(draft: SupportState, knotId: string): boolean {
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        if (!coll) continue;
        for (const member of Object.values(coll)) {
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

/**
 * World-space `(start, end)` span of a host/branch segment, matching `validateAndCullOrphans` endpoints.
 */
export function resolveHostSegmentSpan(
    draft: SupportState,
    host: {
        rootId?: string;
        parentKnotId?: string;
        segments: Array<{
            bottomJoint?: { pos: Vec3 } | null;
            topJoint?: { pos: Vec3 } | null;
        }>;
        contactCone?: { pos: Vec3 };
    },
    seg: {
        bottomJoint?: { pos: Vec3 } | null;
        topJoint?: { pos: Vec3 } | null;
    },
): { start: Vec3; end: Vec3 } | null {
    const root = draft.roots[host.rootId ?? ''];
    const parentKnot = host.parentKnotId ? draft.knots[host.parentKnotId] : undefined;
    const start = seg.bottomJoint?.pos ?? (root ? {
        x: root.transform.pos.x,
        y: root.transform.pos.y,
        z: root.transform.pos.z + (root.diskHeight ?? 0) + (root.coneHeight ?? 0),
    } : parentKnot?.pos);
    const end = seg.topJoint?.pos ?? host.contactCone?.pos;
    return start && end ? { start, end } : null;
}

function hostEntityInDraft(
    draft: SupportState,
    hostTypeId: SupportTypeId,
    hostId: string,
): DraftHostEntity | undefined {
    for (const descriptor of SUPPORT_TYPES) {
        if (descriptor.id !== hostTypeId) continue;
        const coll = draft[descriptor.location.key] as unknown as Record<string, unknown> | undefined;
        return coll?.[hostId] as never;
    }
    return undefined;
}

function memberKnotIdFromRecord(member: Record<string, unknown>, knotField: string): string | undefined {
    const raw = member[knotField];
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function clipConvexQuadraticInterval(
    lo: number,
    hi: number,
    qa: number,
    qb: number,
    qc: number,
    eps = 1e-10,
): [number, number] | null {
    const evalQ = (t: number) => (qa * t + qb) * t + qc;
    if (Math.abs(qa) <= 1e-12) {
        if (Math.abs(qb) <= 1e-12) {
            return qc <= eps ? [lo, hi] : null;
        }
        const root = -qc / qb;
        const nextLo = qb > 0 ? lo : Math.max(lo, root);
        const nextHi = qb > 0 ? Math.min(hi, root) : hi;
        if (nextLo > nextHi + 1e-9) return null;
        return nextLo > nextHi ? [0.5 * (nextLo + nextHi), 0.5 * (nextLo + nextHi)] : [nextLo, nextHi];
    }

    if (qa > 0) {
        const disc = qb * qb - 4 * qa * qc;
        if (disc < 0) {
            const mid = 0.5 * (lo + hi);
            return disc > -1e-9 && evalQ(mid) <= 1e-7 ? [mid, mid] : null;
        }
        const sqrtD = Math.sqrt(Math.max(0, disc));
        const r1 = (-qb - sqrtD) / (2 * qa);
        const r2 = (-qb + sqrtD) / (2 * qa);
        const nextLo = Math.max(lo, r1);
        const nextHi = Math.min(hi, r2);
        if (nextLo > nextHi + 1e-9) return null;
        return nextLo > nextHi ? [0.5 * (nextLo + nextHi), 0.5 * (nextLo + nextHi)] : [nextLo, nextHi];
    }

    // Concave case (upper-nappe cone intersection restricted to W_z >= vMin > 0).
    const disc = qb * qb - 4 * qa * qc;
    if (disc <= 0) return [lo, hi];
    const sqrtD = Math.sqrt(disc);
    const inv2a = 1 / (2 * qa); // negative since qa < 0
    const r1 = (-qb + sqrtD) * inv2a;
    const r2 = (-qb - sqrtD) * inv2a;
    const leftEnd = Math.min(hi, r1);
    const rightStart = Math.max(lo, r2);
    const hasLeft = leftEnd >= lo - 1e-9 && evalQ(0.5 * (lo + Math.max(lo, leftEnd))) <= 1e-6;
    const hasRight = rightStart <= hi + 1e-9 && evalQ(0.5 * (Math.min(hi, rightStart) + hi)) <= 1e-6;
    if (hasLeft && hasRight) {
        // Only possible when r1 ~= r2 (tangential touch inside interval).
        return Math.abs(r2 - r1) <= 1e-4 ? [lo, hi] : (leftEnd - lo >= hi - rightStart ? [lo, Math.max(lo, leftEnd)] : [Math.min(hi, rightStart), hi]);
    }
    if (hasLeft) return [lo, Math.max(lo, leftEnd)];
    if (hasRight) return [Math.min(hi, rightStart), hi];
    return null;
}

/**
 * Exact continuous-`t*` projection of `tip` onto a shaft segment `(start, end)`
 * inside the legal attachment cone (`vDist >= vMinMm`, `lateral <= limitMm`,
 * `span <= maxSpanMm`, `angle <= effectiveMaxAngleDeg`).
 */
export function projectTipOntoSegmentCone(params: {
    start: Vec3;
    end: Vec3;
    tip: Vec3;
    limitMm: number;
    maxSpanMm: number;
    maxAngleDeg: number;
    shaftDiaMm: number;
    tipLenMm: number;
    tMin?: number;
    tMax?: number;
    vMinMm?: number;
    explicitUnlimitedRescue?: boolean;
}): ContinuousProjectionOutcome {
    const {
        start,
        end,
        tip,
        limitMm,
        maxSpanMm,
        maxAngleDeg,
        shaftDiaMm,
        tipLenMm,
        tMin = 0,
        tMax = 1,
        vMinMm = 0.4,
        explicitUnlimitedRescue = false,
    } = params;

    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dz = end.z - start.z;
    const ax = tip.x - start.x;
    const ay = tip.y - start.y;
    const az = tip.z - start.z;

    let lo = tMin;
    let hi = tMax;
    if (lo > hi) return { hit: null, refusal: 'noHost' };

    // 1. Vertical rise constraint: W_z(t) = az - t * dz >= vMinMm
    if (Math.abs(dz) <= 1e-12) {
        if (az < vMinMm - 1e-6) return { hit: null, refusal: 'sameZ' };
    } else if (dz > 0) {
        hi = Math.min(hi, (az - vMinMm) / dz);
    } else {
        lo = Math.max(lo, (az - vMinMm) / dz);
    }
    if (lo > hi + 1e-7) return { hit: null, refusal: 'sameZ' };
    if (lo > hi) lo = hi = 0.5 * (lo + hi);

    // 2. Lateral reach cylinder: (ax - t*dx)^2 + (ay - t*dy)^2 <= limitMm^2
    const latA = dx * dx + dy * dy;
    const latB = -2 * (ax * dx + ay * dy);
    const latC = ax * ax + ay * ay - limitMm * limitMm;
    const latInterval = clipConvexQuadraticInterval(lo, hi, latA, latB, latC);
    if (!latInterval) return { hit: null, refusal: 'noHost' };
    [lo, hi] = latInterval;

    // 3. 3D span sphere: ||W(t)||^2 <= maxSpanMm^2
    const dd = latA + dz * dz;
    const aDotD = ax * dx + ay * dy + az * dz;
    const aa = ax * ax + ay * ay + az * az;
    if (Number.isFinite(maxSpanMm)) {
        const spanInterval = clipConvexQuadraticInterval(lo, hi, dd, -2 * aDotD, aa - maxSpanMm * maxSpanMm);
        if (!spanInterval) return { hit: null, refusal: 'noHost' };
        [lo, hi] = spanInterval;
    }

    // 4. Cone angle constraint + buckling stability fixed-point refinement
    const solveAngleOnLoHi = (angleCapDeg: number): [number, number] | null => {
        if (angleCapDeg >= 89.99) return [lo, hi];
        const k = Math.tan((angleCapDeg * Math.PI) / 180);
        const k2 = k * k;
        const qa = latA - k2 * dz * dz;
        const qb = -2 * (ax * dx + ay * dy - k2 * az * dz);
        const qc = ax * ax + ay * ay - k2 * az * az;
        return clipConvexQuadraticInterval(lo, hi, qa, qb, qc);
    };

    let currentCapDeg = maxAngleDeg;
    let angleInterval = solveAngleOnLoHi(currentCapDeg);
    if (!angleInterval) return { hit: null, refusal: 'angle' };

    const pickClosestIn = (cLo: number, cHi: number): number => {
        if (dd <= 1e-12) return cLo;
        const tUnc = aDotD / dd;
        return Math.min(cHi, Math.max(cLo, tUnc));
    };

    let t = pickClosestIn(angleInterval[0], angleInterval[1]);
    if (!explicitUnlimitedRescue) {
        for (let iter = 0; iter < 2; iter++) {
            const wx = ax - t * dx;
            const wy = ay - t * dy;
            const wz = az - t * dz;
            const spanMm = Math.hypot(wx, wy, wz);
            const estShaftLenMm = Math.max(0.5, spanMm - tipLenMm);
            const stableDeg = maxStableAngleForSpanDeg(estShaftLenMm, maxAngleDeg, shaftDiaMm);
            if (stableDeg >= currentCapDeg - 1e-4) break;
            currentCapDeg = stableDeg;
            angleInterval = solveAngleOnLoHi(currentCapDeg);
            if (!angleInterval) return { hit: null, refusal: 'angle' };
            t = pickClosestIn(angleInterval[0], angleInterval[1]);
        }
    }

    const pos: Vec3 = {
        x: start.x + t * dx,
        y: start.y + t * dy,
        z: start.z + t * dz,
    };
    const wdx = tip.x - pos.x;
    const wdy = tip.y - pos.y;
    const vDist = tip.z - pos.z;
    const lateral2 = wdx * wdx + wdy * wdy;
    const dist2 = lateral2 + vDist * vDist;
    const spanMm = Math.sqrt(dist2);
    const lateralMm = Math.sqrt(lateral2);
    if (vDist < vMinMm - 1e-4) return { hit: null, refusal: 'sameZ' };
    if (lateralMm > limitMm + 1e-4) return { hit: null, refusal: 'noHost' };
    if (Number.isFinite(maxSpanMm) && spanMm > maxSpanMm + 1e-4) return { hit: null, refusal: 'noHost' };

    const angleDeg = (Math.atan2(lateralMm, vDist) * 180) / Math.PI;
    if (angleDeg > currentCapDeg + 1e-3) return { hit: null, refusal: 'angle' };

    return {
        hit: { t, pos, dist2, spanMm, lateralMm, angleDeg },
        refusal: null,
    };
}

function minPlanDistanceToSegment(p: Vec3, a: Vec3, b: Vec3): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-12 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq)) : 0;
    return Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y);
}

/**
 * Collect continuous-`t*` and `draft.knots`-snapped attachment candidates for
 * `'nearest'` ordering, while preserving discrete fallbacks when shaft samples
 * omit `segmentId` or provide only a single isolated sample point.
 */
export function collectContinuousAndKnottedCandidates<T extends FanShaftSampleLike>(params: {
    shaftPoints: readonly T[];
    draft: SupportState;
    modelId: string;
    target: Vec3;
    gridHostIds: ReadonlySet<string>;
    fanRadiusMm: number;
    gridHostFanRadiusMm: number;
    maxAngleDeg: number;
    shaftDiaMm: number;
    tipLenMm: number;
    maxUnbracedSpanMm: number;
    rescueSpanOverrideMm?: number;
    explicitUnlimitedRescue: boolean;
    excludedCandidateHostIds?: ReadonlySet<string>;
    excludeMemberId?: string;
}): CollectContinuousCandidatesResult<T> {
    const {
        shaftPoints,
        draft,
        modelId,
        target,
        gridHostIds,
        fanRadiusMm,
        gridHostFanRadiusMm,
        maxAngleDeg,
        shaftDiaMm,
        tipLenMm,
        maxUnbracedSpanMm,
        rescueSpanOverrideMm,
        explicitUnlimitedRescue,
        excludedCandidateHostIds,
        excludeMemberId,
    } = params;

    const cacheableGroups = isDraftCacheSafe(draft);
    const cachedGroups = cacheableGroups
        ? continuousSegmentGroupCache.get(shaftPoints) as SegmentGroupCacheEntry<T> | undefined
        : undefined;
    let segmentGroups: SegmentGroupCacheEntry<T>;
    if (
        cachedGroups
        && segmentGroupCacheValid(cachedGroups, draft, modelId, shaftPoints.length, excludedCandidateHostIds)
    ) {
        segmentGroups = cachedGroups;
    } else {
        const builtGroups = buildContinuousSegmentGroups(shaftPoints, draft, modelId, excludedCandidateHostIds);
        segmentGroups = {
            draft,
            draftVersion: draftVersion(draft),
            modelId,
            shaftPointsLength: shaftPoints.length,
            excludedSnapshot: snapshotHostIdSet(excludedCandidateHostIds),
            ...builtGroups,
        };
        if (cacheableGroups) {
            continuousSegmentGroupCache.set(shaftPoints, segmentGroups);
        }
    }
    const segGroups = segmentGroups.segGroups;
    const discreteOnly = segmentGroups.discreteOnly.slice();
    for (const group of segmentGroups.singleSampleGroups) {
        discreteOnly.push(group.singleSample);
    }

    const { hostedByKnotId, knotsByShaftId } = draftKnotLookupFor(draft, modelId);

    const candidates: Array<ContinuousOrKnottedCandidate<T>> = [];
    const rescue: Array<ContinuousOrKnottedCandidate<T>> = [];
    let refusal: 'noHost' | 'sameZ' | 'angle' = 'noHost';
    let nearestHostMm = Infinity;
    let nearestSteepMm = Infinity;
    let steepAngleDeg = Infinity;

    const recordRefusal = (r: 'noHost' | 'sameZ' | 'angle') => {
        if (refusal === 'noHost' && r !== 'noHost') refusal = r;
    };

    const trySnapToExistingKnot = (
        segmentKnots: ReadonlyArray<DraftKnot>,
        hostKnots: ReadonlyArray<DraftKnot> | undefined,
        limitMm: number,
        maxSpanMm: number,
        minT: number,
        maxT: number,
        spanStart: Vec3,
        spanEnd: Vec3,
        continuousSpanMm: number | null,
    ): { knot: DraftKnot; dist2: number; angleDeg: number } | null => {
        if (segmentKnots.length === 0 && (!hostKnots || hostKnots.length === 0)) return null;
        const segDx = spanEnd.x - spanStart.x;
        const segDy = spanEnd.y - spanStart.y;
        const segDz = spanEnd.z - spanStart.z;
        const segLenSq = segDx * segDx + segDy * segDy + segDz * segDz;
        let best: { knot: DraftKnot; dist2: number; angleDeg: number } | null = null;
        const maxSpanSq = Number.isFinite(maxSpanMm) ? maxSpanMm * maxSpanMm : Infinity;
        const limitSq = limitMm * limitMm;

        for (let pass = 0; pass < 2; pass++) {
            const knotsToCheck = pass === 0 ? segmentKnots : hostKnots;
            if (!knotsToCheck || knotsToCheck.length === 0) continue;
            for (const knot of knotsToCheck) {
                const sibs = hostedByKnotId.get(knot.id) ?? [];
                let sibCount = sibs.length;
                if (excludeMemberId) {
                    sibCount = 0;
                    for (const sib of sibs) {
                        if (sib.memberId !== excludeMemberId) sibCount++;
                    }
                }
                if (sibCount >= MAX_SHARED_KNOT_HOSTED_MEMBERS) continue;

                const kT = typeof knot.t === 'number'
                    ? knot.t
                    : segLenSq > 1e-9
                        ? ((knot.pos.x - spanStart.x) * segDx + (knot.pos.y - spanStart.y) * segDy + (knot.pos.z - spanStart.z) * segDz) / segLenSq
                        : 0;
                if (kT < minT - 1e-4 || kT > maxT + 1e-4) continue;

                const vDist = target.z - knot.pos.z;
                if (vDist < 0.4) continue;
                const ddx = knot.pos.x - target.x;
                const ddy = knot.pos.y - target.y;
                const lateral2 = ddx * ddx + ddy * ddy;
                if (lateral2 > limitSq) continue;
                const ddz = knot.pos.z - target.z;
                const dist2 = lateral2 + ddz * ddz;
                if (dist2 > maxSpanSq) continue;

                const spanMm = Math.sqrt(dist2);
                if (continuousSpanMm !== null && spanMm > continuousSpanMm + KNOT_SNAP_SPAN_SLACK_MM) continue;

                const lateralMm = Math.sqrt(lateral2);
                const angleDeg = (Math.atan2(lateralMm, vDist) * 180) / Math.PI;
                const estLen = Math.max(0.5, spanMm - tipLenMm);
                const effCap = explicitUnlimitedRescue
                    ? maxAngleDeg
                    : maxStableAngleForSpanDeg(estLen, maxAngleDeg, shaftDiaMm);
                if (angleDeg > effCap + 1e-4) continue;

                if (lateralMm > 1e-4 && sibCount > 0) {
                    const ux = (target.x - knot.pos.x) / lateralMm;
                    const uy = (target.y - knot.pos.y) / lateralMm;
                    let tooCloseAzimuth = false;
                    for (const sib of sibs) {
                        if (sib.memberId === excludeMemberId) continue;
                        if (Math.hypot(sib.dirX, sib.dirY) < 1e-4) continue;
                        if (ux * sib.dirX + uy * sib.dirY > KNOT_AZIMUTH_MIN_SEP_COS) {
                            tooCloseAzimuth = true;
                            break;
                        }
                    }
                    if (tooCloseAzimuth) continue;
                }

                if (!best || dist2 < best.dist2 - 1e-12) {
                    best = { knot, dist2, angleDeg };
                }
            }
        }
        return best;
    };

    let queryGroupIndices: number[] | null = null;
    if (segmentGroups.grid && segmentGroups.seenStamp) {
        const maxLimit = Math.max(fanRadiusMm, gridHostFanRadiusMm);
        const cx0 = Math.floor((target.x - maxLimit) / SEGMENT_GROUP_GRID_CELL_MM);
        const cx1 = Math.floor((target.x + maxLimit) / SEGMENT_GROUP_GRID_CELL_MM);
        const cy0 = Math.floor((target.y - maxLimit) / SEGMENT_GROUP_GRID_CELL_MM);
        const cy1 = Math.floor((target.y + maxLimit) / SEGMENT_GROUP_GRID_CELL_MM);
        let stamp = ++segmentGroups.queryStamp;
        const seenStamp = segmentGroups.seenStamp;
        if (stamp <= 0) {
            seenStamp.fill(0);
            segmentGroups.queryStamp = 1;
            stamp = 1;
        }
        const matched: number[] = [];
        for (let cx = cx0; cx <= cx1; cx++) {
            for (let cy = cy0; cy <= cy1; cy++) {
                const bucket: number[] | undefined = segmentGroups.grid.get(segmentGridCellKey(cx, cy));
                if (!bucket) continue;
                for (let bi = 0; bi < bucket.length; bi++) {
                    const gi = bucket[bi];
                    if (seenStamp[gi] === stamp) continue;
                    seenStamp[gi] = stamp;
                    matched.push(gi);
                }
            }
        }
        matched.sort((a, b) => a - b);
        queryGroupIndices = matched;
    }

    const groupCount = queryGroupIndices ? queryGroupIndices.length : segGroups.length;
    for (let iter = 0; iter < groupCount; iter++) {
        const group = segGroups[queryGroupIndices ? queryGroupIndices[iter] : iter];
        const { segment: seg, segmentIndex: segIdx } = group;

        const isGrid = gridHostIds.has(group.hostId);
        const limit = isGrid ? gridHostFanRadiusMm : fanRadiusMm;
        const derivedRescueSpanMm = rescueSpanOverrideMm
            ?? (maxAngleDeg > 0 ? limit / Math.sin((maxAngleDeg * Math.PI) / 180) : maxUnbracedSpanMm);
        const rescueSpanMm = explicitUnlimitedRescue
            ? Number.POSITIVE_INFINITY
            : Math.min(maxUnbracedSpanMm, derivedRescueSpanMm);
        const maxTier1SpanMm = Math.min(limit, maxUnbracedSpanMm);

        if (group.sampleCount === 1) continue;

        const span = group.span;
        if (!span) continue;
        const segMinLateral = minPlanDistanceToSegment(target, span.start, span.end);
        if (segMinLateral < nearestHostMm) nearestHostMm = segMinLateral;
        // Both tiers project onto the same lateral cylinder, so a segment whose
        // whole span sits outside `limit` cannot produce a tier-1 or rescue hit.
        if (segMinLateral > limit + 1e-6) {
            recordRefusal('noHost');
            continue;
        }

        const segKnots = knotsByShaftId.get(seg.id);
        const hostKnots = segIdx === 0 ? knotsByShaftId.get(group.hostId) : undefined;

        const t1 = projectTipOntoSegmentCone({
            start: span.start,
            end: span.end,
            tip: target,
            limitMm: limit,
            maxSpanMm: maxTier1SpanMm,
            maxAngleDeg,
            shaftDiaMm,
            tipLenMm,
            tMin: group.minT,
            tMax: group.maxT,
            explicitUnlimitedRescue,
        });
        if (t1.hit) {
            if (t1.hit.lateralMm < nearestSteepMm) {
                nearestSteepMm = t1.hit.lateralMm;
                steepAngleDeg = t1.hit.angleDeg;
            }
            const snapped = trySnapToExistingKnot(
                segKnots ?? [],
                hostKnots,
                limit,
                maxTier1SpanMm,
                group.minT,
                group.maxT,
                span.start,
                span.end,
                t1.hit.spanMm,
            );
            if (snapped) {
                const kT = typeof snapped.knot.t === 'number' ? snapped.knot.t : t1.hit.t;
                candidates.push({
                    sp: {
                        ...group.singleSample,
                        t: kT,
                        pos: { ...snapped.knot.pos },
                        diameter: group.diameter,
                    },
                    dist2: snapped.dist2,
                    angleDeg: snapped.angleDeg,
                    reuseKnotId: snapped.knot.id,
                });
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < kT - 0.03) discreteOnly.push(s);
                }
            } else {
                candidates.push({
                    sp: {
                        ...group.singleSample,
                        t: t1.hit.t,
                        pos: t1.hit.pos,
                        diameter: group.diameter,
                    },
                    dist2: t1.hit.dist2,
                    angleDeg: t1.hit.angleDeg,
                });
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < t1.hit.t - 0.03) discreteOnly.push(s);
                }
            }
            continue;
        }

        recordRefusal(t1.refusal);
        const t2 = projectTipOntoSegmentCone({
            start: span.start,
            end: span.end,
            tip: target,
            limitMm: limit,
            maxSpanMm: rescueSpanMm,
            maxAngleDeg,
            shaftDiaMm,
            tipLenMm,
            tMin: group.minT,
            tMax: group.maxT,
            explicitUnlimitedRescue,
        });
        if (t2.hit) {
            if (t2.hit.lateralMm < nearestSteepMm) {
                nearestSteepMm = t2.hit.lateralMm;
                steepAngleDeg = t2.hit.angleDeg;
            }
            const snapped = trySnapToExistingKnot(
                segKnots ?? [],
                hostKnots,
                limit,
                rescueSpanMm,
                group.minT,
                group.maxT,
                span.start,
                span.end,
                t2.hit.spanMm,
            );
            if (snapped) {
                const kT = typeof snapped.knot.t === 'number' ? snapped.knot.t : t2.hit.t;
                rescue.push({
                    sp: {
                        ...group.singleSample,
                        t: kT,
                        pos: { ...snapped.knot.pos },
                        diameter: group.diameter,
                    },
                    dist2: snapped.dist2,
                    angleDeg: snapped.angleDeg,
                    reuseKnotId: snapped.knot.id,
                });
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < kT - 0.03) discreteOnly.push(s);
                }
            } else {
                rescue.push({
                    sp: {
                        ...group.singleSample,
                        t: t2.hit.t,
                        pos: t2.hit.pos,
                        diameter: group.diameter,
                    },
                    dist2: t2.hit.dist2,
                    angleDeg: t2.hit.angleDeg,
                });
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < t2.hit.t - 0.03) discreteOnly.push(s);
                }
            }
        } else {
            recordRefusal(t2.refusal);
        }
    }

    // Fallback discrete evaluation for synthetic sample pools omitting segmentId or
    // single-sample segment inputs.
    const maxUnbracedSpanSq = maxUnbracedSpanMm * maxUnbracedSpanMm;
    for (const sp of discreteOnly) {
        const isGrid = gridHostIds.has(sp.hostId);
        const limit = isGrid ? gridHostFanRadiusMm : fanRadiusMm;
        const ddx = sp.pos.x - target.x;
        const ddy = sp.pos.y - target.y;
        const ddz = sp.pos.z - target.z;
        const dist2 = ddx * ddx + ddy * ddy + ddz * ddz;
        const lateral2 = ddx * ddx + ddy * ddy;
        const lateralMm = Math.sqrt(lateral2);
        if (lateralMm < nearestHostMm) nearestHostMm = lateralMm;
        if (lateral2 > limit * limit) continue;

        const inReach = dist2 <= limit * limit && dist2 <= maxUnbracedSpanSq;
        const derivedRescueSpanMm = rescueSpanOverrideMm
            ?? (maxAngleDeg > 0 ? limit / Math.sin((maxAngleDeg * Math.PI) / 180) : maxUnbracedSpanMm);
        const rescueSpanMm = explicitUnlimitedRescue
            ? Number.POSITIVE_INFINITY
            : Math.min(maxUnbracedSpanMm, derivedRescueSpanMm);
        const inRescue = dist2 <= rescueSpanMm * rescueSpanMm;
        if (!inReach && !inRescue) continue;

        const vDist = target.z - sp.pos.z;
        if (vDist < 0.4) {
            recordRefusal('sameZ');
            continue;
        }
        const spanMm = Math.sqrt(dist2);
        const angleDeg = (Math.atan2(lateralMm, vDist) * 180) / Math.PI;
        const estShaftLenMm = Math.max(0.5, spanMm - tipLenMm);
        const effectiveMaxAngleDeg = explicitUnlimitedRescue
            ? maxAngleDeg
            : maxStableAngleForSpanDeg(estShaftLenMm, maxAngleDeg, shaftDiaMm);
        if (angleDeg > effectiveMaxAngleDeg) {
            recordRefusal('angle');
            continue;
        }
        if (lateralMm < nearestSteepMm) {
            nearestSteepMm = lateralMm;
            steepAngleDeg = angleDeg;
        }
        (inReach ? candidates : rescue).push({ sp, dist2, angleDeg });
    }

    return {
        candidates,
        rescue,
        refusal,
        nearestHostMm,
        nearestSteepMm,
        steepAngleDeg,
    };
}

// ---------------------------------------------------------------------------
// Tapered-Frustum Leaf/Cone Crossing Check
// ---------------------------------------------------------------------------

type TaperPathRecord =
    | {
        kind: 'host';
        id: string;
        segments: Array<{ start: Vec3; end: Vec3; radius: number }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'branch';
        id: string;
        parentShaftId?: string;
        segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number; isCone?: boolean }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'leaf';
        id: string;
        parentShaftId?: string;
        parentKnotPos: Vec3;
        tip: Vec3;
        baseRadiusMm: number;
        tipRadiusMm: number;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'brace';
        id: string;
        a: Vec3;
        b: Vec3;
        radius: number;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'tapered';
        id: string;
        segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    };

interface TaperPathIndex {
    records: Array<TaperPathRecord | null>;
    buckets: Map<number, number[]>;
    indexById: Map<string, number>;
    entitiesByRootId: Map<string, Set<string>>;
    entitiesByKnotId: Map<string, Set<string>>;
    seenStamp: Int32Array;
    queryStamp: number;
}

const taperPathIndexCache = new WeakMap<SupportState, { version: number; index: TaperPathIndex }>();
const sharedTaperPathIndexes = new WeakSet<TaperPathIndex>();
let taperPathIndexBuildCount = 0;
let activeRehostExcludedMemberId: string | undefined;

export function getTaperPathIndexBuildCount(): number {
    return taperPathIndexBuildCount;
}

const TAPER_CELL_BIAS = 1 << 16;
const TAPER_CELL_RANGE = 1 << 17;

function taperCellKey(ix: number, iy: number, iz: number): number {
    return ((ix + TAPER_CELL_BIAS) * TAPER_CELL_RANGE + (iy + TAPER_CELL_BIAS)) * TAPER_CELL_RANGE
        + (iz + TAPER_CELL_BIAS);
}

type HostSegmentPath = { rootId?: string; parentKnotId?: string; segments: Segment[]; contactCone?: { pos: Vec3 } };
type TaperedSegment = { start: Vec3; end: Vec3; startRadius: number; endRadius: number };

function buildHostTaperRecord(draft: SupportState, id: string, entity: HostSegmentPath): TaperPathRecord | null {
    const segments: Array<{ start: Vec3; end: Vec3; radius: number }> = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const seg of entity.segments ?? []) {
        const span = resolveHostSegmentSpan(draft, entity, seg);
        if (!span) continue;
        const radius = (seg.diameter ?? 1.0) * 0.5;
        segments.push({ start: span.start, end: span.end, radius });
        minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
        minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
        minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
        maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
        maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
        maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
    }
    if (segments.length === 0) return null;
    return { kind: 'host', id, segments, minX, minY, minZ, maxX, maxY, maxZ };
}

function buildBranchTaperRecord(
    draft: SupportState,
    id: string,
    branch: Branch,
    knots: SupportState['knots'],
): TaperPathRecord | null {
    const parentShaftId = branch.parentKnotId ? knots[branch.parentKnotId]?.parentShaftId : undefined;
    const segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number; isCone?: boolean }> = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let lastEnd: Vec3 | undefined;
    let lastRadius = 0.45;
    for (const seg of branch.segments ?? []) {
        const span = resolveHostSegmentSpan(draft, branch, seg);
        if (!span) continue;
        const radius = (seg.diameter ?? 0.9) * 0.5;
        segments.push({ start: span.start, end: span.end, startRadius: radius, endRadius: radius });
        lastEnd = span.end;
        lastRadius = radius;
        minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
        minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
        minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
        maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
        maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
        maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
    }
    const tipPos = branch.contactCone?.pos;
    if (tipPos && lastEnd && Math.hypot(tipPos.x - lastEnd.x, tipPos.y - lastEnd.y, tipPos.z - lastEnd.z) > 1e-3) {
        const coneProfile = branch.contactCone?.profile;
        const coneBaseR = Math.max(0.18, (coneProfile?.bodyDiameterMm ?? lastRadius * 2) * 0.5);
        const coneTipR = Math.max(0.1, (coneProfile?.contactDiameterMm ?? 0.28) * 0.5);
        const coneMaxR = Math.max(coneBaseR, coneTipR);
        segments.push({ start: lastEnd, end: tipPos, startRadius: coneBaseR, endRadius: coneTipR, isCone: true });
        minX = Math.min(minX, lastEnd.x - coneMaxR, tipPos.x - coneMaxR);
        minY = Math.min(minY, lastEnd.y - coneMaxR, tipPos.y - coneMaxR);
        minZ = Math.min(minZ, lastEnd.z - coneMaxR, tipPos.z - coneMaxR);
        maxX = Math.max(maxX, lastEnd.x + coneMaxR, tipPos.x + coneMaxR);
        maxY = Math.max(maxY, lastEnd.y + coneMaxR, tipPos.y + coneMaxR);
        maxZ = Math.max(maxZ, lastEnd.z + coneMaxR, tipPos.z + coneMaxR);
    }
    if (segments.length === 0) return null;
    return { kind: 'branch', id, parentShaftId, segments, minX, minY, minZ, maxX, maxY, maxZ };
}

function buildLeafTaperRecord(
    id: string,
    leaf: Leaf,
    knots: SupportState['knots'],
): TaperPathRecord | null {
    const tip = leaf.contactCone?.pos;
    const parentKnot = leaf.parentKnotId ? knots[leaf.parentKnotId] : undefined;
    if (!tip || !parentKnot) return null;
    const baseRadiusMm = (leaf.contactCone.profile?.bodyDiameterMm ?? 0.8) * 0.5;
    const tipRadiusMm = (leaf.contactCone.profile?.contactDiameterMm ?? 0.28) * 0.5;
    const maxR = Math.max(baseRadiusMm, tipRadiusMm);
    return {
        kind: 'leaf',
        id,
        parentShaftId: parentKnot.parentShaftId,
        parentKnotPos: parentKnot.pos,
        tip,
        baseRadiusMm,
        tipRadiusMm,
        minX: Math.min(parentKnot.pos.x, tip.x) - maxR,
        minY: Math.min(parentKnot.pos.y, tip.y) - maxR,
        minZ: Math.min(parentKnot.pos.z, tip.z) - maxR,
        maxX: Math.max(parentKnot.pos.x, tip.x) + maxR,
        maxY: Math.max(parentKnot.pos.y, tip.y) + maxR,
        maxZ: Math.max(parentKnot.pos.z, tip.z) + maxR,
    };
}

function buildBraceTaperRecord(
    id: string,
    brace: Brace,
    knots: SupportState['knots'],
): TaperPathRecord | null {
    const a = knots[brace.startKnotId]?.pos;
    const b = knots[brace.endKnotId]?.pos;
    if (!a || !b) return null;
    const radius = (brace.profile?.diameter ?? 0.9) * 0.5;
    return {
        kind: 'brace',
        id,
        a,
        b,
        radius,
        minX: Math.min(a.x, b.x) - radius,
        minY: Math.min(a.y, b.y) - radius,
        minZ: Math.min(a.z, b.z) - radius,
        maxX: Math.max(a.x, b.x) + radius,
        maxY: Math.max(a.y, b.y) + radius,
        maxZ: Math.max(a.z, b.z) + radius,
    };
}

function buildTwigTaperRecord(id: string, twig: Twig): TaperPathRecord | null {
    const seg = twig.segments?.[0];
    const a = seg?.bottomJoint?.pos ?? twig.contactDiskA?.pos;
    const b = seg?.topJoint?.pos ?? twig.contactDiskB?.pos;
    if (!a || !b) return null;
    const radius = Math.max(0.08, (seg?.diameter ?? twig.contactDiskA?.contactDiameterMm ?? 0.22) * 0.5);
    return {
        kind: 'brace',
        id,
        a,
        b,
        radius,
        minX: Math.min(a.x, b.x) - radius,
        minY: Math.min(a.y, b.y) - radius,
        minZ: Math.min(a.z, b.z) - radius,
        maxX: Math.max(a.x, b.x) + radius,
        maxY: Math.max(a.y, b.y) + radius,
        maxZ: Math.max(a.z, b.z) + radius,
    };
}

function buildStickTaperRecord(id: string, stick: Stick): TaperPathRecord | null {
    const segs: TaperedSegment[] = [];
    const stickSegs = stick.segments ?? [];
    let prevEnd = stick.contactConeA?.pos;
    let firstStart: Vec3 | undefined;
    let firstR = 0.5;
    let lastEnd: Vec3 | undefined;
    let lastR = 0.5;
    for (let i = 0; i < stickSegs.length; i++) {
        const seg = stickSegs[i];
        const isLast = i === stickSegs.length - 1;
        const start = seg.bottomJoint?.pos ?? prevEnd;
        const end = seg.topJoint?.pos ?? (isLast ? stick.contactConeB?.pos : undefined);
        if (!start || !end) {
            prevEnd = seg.topJoint?.pos ?? prevEnd;
            continue;
        }
        const radius = Math.max(0.08, (seg.diameter ?? stick.contactConeA?.profile?.bodyDiameterMm ?? 1.0) * 0.5);
        segs.push({ start, end, startRadius: radius, endRadius: radius });
        if (!firstStart) {
            firstStart = start;
            firstR = radius;
        }
        lastEnd = end;
        lastR = radius;
        prevEnd = end;
    }
    const coneA = stick.contactConeA;
    const coneB = stick.contactConeB;
    if (stickSegs.length === 0 && coneA?.pos && coneB?.pos) {
        const rA = Math.max(0.08, (coneA.profile?.bodyDiameterMm ?? coneA.profile?.contactDiameterMm ?? 1.0) * 0.5);
        const rB = Math.max(0.08, (coneB.profile?.bodyDiameterMm ?? coneB.profile?.contactDiameterMm ?? 1.0) * 0.5);
        segs.push({ start: coneA.pos, end: coneB.pos, startRadius: rA, endRadius: rB });
    } else {
        if (coneA?.pos && firstStart && Math.hypot(coneA.pos.x - firstStart.x, coneA.pos.y - firstStart.y, coneA.pos.z - firstStart.z) > 1e-3) {
            const tipR = Math.max(0.08, (coneA.profile?.contactDiameterMm ?? 0.28) * 0.5);
            const bodyR = Math.max(tipR, (coneA.profile?.bodyDiameterMm ?? firstR * 2) * 0.5);
            segs.push({ start: coneA.pos, end: firstStart, startRadius: tipR, endRadius: bodyR });
        }
        if (coneB?.pos && lastEnd && Math.hypot(coneB.pos.x - lastEnd.x, coneB.pos.y - lastEnd.y, coneB.pos.z - lastEnd.z) > 1e-3) {
            const bodyR = Math.max(0.08, (coneB.profile?.bodyDiameterMm ?? lastR * 2) * 0.5);
            const tipR = Math.max(0.08, (coneB.profile?.contactDiameterMm ?? 0.28) * 0.5);
            segs.push({ start: lastEnd, end: coneB.pos, startRadius: bodyR, endRadius: tipR });
        }
    }
    return buildTaperedTaperRecord(id, segs);
}

function buildKickstandTaperRecord(
    draft: SupportState,
    id: string,
    ks: Kickstand,
    knots: SupportState['knots'],
): TaperPathRecord | null {
    const root = ks.rootId ? draft.roots?.[ks.rootId] : undefined;
    const rootTop = root ? {
        x: root.transform.pos.x,
        y: root.transform.pos.y,
        z: root.transform.pos.z + (root.diskHeight ?? 0) + (root.coneHeight ?? 0),
    } : undefined;
    const hostKnotPos = ks.hostKnotId ? knots[ks.hostKnotId]?.pos : undefined;
    const ksSegs = ks.segments ?? [];
    const segs: TaperedSegment[] = [];
    let prevEnd: Vec3 | undefined;
    for (let i = 0; i < ksSegs.length; i++) {
        const seg = ksSegs[i];
        const isFirst = i === 0;
        const isLast = i === ksSegs.length - 1;
        const start = seg.bottomJoint?.pos ?? (isFirst ? rootTop : prevEnd);
        const end = seg.topJoint?.pos ?? (isLast ? hostKnotPos : undefined);
        if (!start || !end) {
            prevEnd = seg.topJoint?.pos ?? prevEnd;
            continue;
        }
        const baseR = Math.max(0.08, (seg.diameter ?? ks.profile?.bodyDiameterMm ?? 1.0) * 0.5);
        const startRadius = isLast && ks.profile
            ? Math.max(0.08, (ks.profile.terminalStartDiameterMm ?? seg.diameter ?? ks.profile.bodyDiameterMm ?? 1.0) * 0.5)
            : baseR;
        const endRadius = isLast && ks.profile
            ? Math.max(0.08, (ks.profile.terminalEndDiameterMm ?? seg.diameter ?? ks.profile.bodyDiameterMm ?? 1.0) * 0.5)
            : baseR;
        segs.push({ start, end, startRadius, endRadius });
        prevEnd = end;
    }
    return buildTaperedTaperRecord(id, segs);
}

function buildTaperedTaperRecord(id: string, segments: TaperedSegment[]): TaperPathRecord | null {
    if (segments.length === 0) return null;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const s of segments) {
        const r = Math.max(s.startRadius, s.endRadius);
        minX = Math.min(minX, s.start.x - r, s.end.x - r);
        minY = Math.min(minY, s.start.y - r, s.end.y - r);
        minZ = Math.min(minZ, s.start.z - r, s.end.z - r);
        maxX = Math.max(maxX, s.start.x + r, s.end.x + r);
        maxY = Math.max(maxY, s.start.y + r, s.end.y + r);
        maxZ = Math.max(maxZ, s.start.z + r, s.end.z + r);
    }
    return { kind: 'tapered', id, segments, minX, minY, minZ, maxX, maxY, maxZ };
}

function removeTaperRecordById(index: TaperPathIndex, id: string): void {
    const existing = index.indexById.get(id);
    if (existing === undefined) return;
    index.records[existing] = null;
    index.indexById.delete(id);
}

function addEntityDependencyRef(map: Map<string, Set<string>>, keyId: string | undefined, ref: string): void {
    if (!keyId) return;
    let set = map.get(keyId);
    if (!set) {
        set = new Set();
        map.set(keyId, set);
    }
    set.add(ref);
}

function registerTaperEntityDeps(index: TaperPathIndex, collectionKey: string, id: string, entity: unknown): void {
    if (!entity || typeof entity !== 'object') return;
    const ref = `${collectionKey}\0${id}`;
    const rec = entity as {
        rootId?: string;
        parentKnotId?: string;
        startKnotId?: string;
        endKnotId?: string;
        hostKnotId?: string;
    };
    addEntityDependencyRef(index.entitiesByRootId, rec.rootId, ref);
    addEntityDependencyRef(index.entitiesByKnotId, rec.parentKnotId, ref);
    addEntityDependencyRef(index.entitiesByKnotId, rec.startKnotId, ref);
    addEntityDependencyRef(index.entitiesByKnotId, rec.endKnotId, ref);
    addEntityDependencyRef(index.entitiesByKnotId, rec.hostKnotId, ref);
}

function appendTaperRecord(index: TaperPathIndex, record: TaperPathRecord): void {
    removeTaperRecordById(index, record.id);
    const recordIndex = index.records.length;
    index.records.push(record);
    index.indexById.set(record.id, recordIndex);
    const x0 = Math.floor(record.minX / TAPER_PATH_CELL_MM);
    const x1 = Math.floor(record.maxX / TAPER_PATH_CELL_MM);
    const y0 = Math.floor(record.minY / TAPER_PATH_CELL_MM);
    const y1 = Math.floor(record.maxY / TAPER_PATH_CELL_MM);
    const z0 = Math.floor(record.minZ / TAPER_PATH_CELL_MM);
    const z1 = Math.floor(record.maxZ / TAPER_PATH_CELL_MM);
    for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
            for (let iz = z0; iz <= z1; iz++) {
                const key = taperCellKey(ix, iy, iz);
                const list = index.buckets.get(key);
                if (list) list.push(recordIndex);
                else index.buckets.set(key, [recordIndex]);
            }
        }
    }
}

function createEmptyTaperPathIndex(): TaperPathIndex {
    return {
        records: [],
        buckets: new Map(),
        indexById: new Map(),
        entitiesByRootId: new Map(),
        entitiesByKnotId: new Map(),
        seenStamp: new Int32Array(256),
        queryStamp: 0,
    };
}

function buildTaperPathIndex(draft: SupportState): TaperPathIndex {
    const index = createEmptyTaperPathIndex();
    for (const descriptor of GRID_HOST_TYPES) {
        const key = descriptor.location.key as string;
        const collection = draft[descriptor.location.key] as unknown as
            Record<string, HostSegmentPath> | undefined;
        if (!collection) continue;
        for (const candidateId in collection) {
            const entity = collection[candidateId];
            registerTaperEntityDeps(index, key, candidateId, entity);
            const record = buildHostTaperRecord(draft, candidateId, entity);
            if (record) appendTaperRecord(index, record);
        }
    }

    const knots = draft.knots ?? {};
    for (const branchId in draft.branches ?? {}) {
        const branch = draft.branches[branchId];
        if (!branch) continue;
        registerTaperEntityDeps(index, 'branches', branchId, branch);
        const record = buildBranchTaperRecord(draft, branchId, branch, knots);
        if (record) appendTaperRecord(index, record);
    }

    for (const leafId in draft.leaves ?? {}) {
        const leaf = draft.leaves[leafId];
        if (!leaf) continue;
        registerTaperEntityDeps(index, 'leaves', leafId, leaf);
        const record = buildLeafTaperRecord(leafId, leaf, knots);
        if (record) appendTaperRecord(index, record);
    }

    for (const braceId in draft.braces ?? {}) {
        const brace = draft.braces[braceId];
        if (!brace) continue;
        registerTaperEntityDeps(index, 'braces', braceId, brace);
        const record = buildBraceTaperRecord(braceId, brace, knots);
        if (record) appendTaperRecord(index, record);
    }

    for (const twigId in draft.twigs ?? {}) {
        const twig = draft.twigs[twigId];
        if (!twig) continue;
        const record = buildTwigTaperRecord(twigId, twig);
        if (record) appendTaperRecord(index, record);
    }

    for (const stickId in draft.sticks ?? {}) {
        const stick = draft.sticks[stickId];
        if (!stick) continue;
        const record = buildStickTaperRecord(stickId, stick);
        if (record) appendTaperRecord(index, record);
    }

    for (const ksId in draft.kickstands ?? {}) {
        const ks = draft.kickstands[ksId];
        if (!ks) continue;
        registerTaperEntityDeps(index, 'kickstands', ksId, ks);
        const record = buildKickstandTaperRecord(draft, ksId, ks, knots);
        if (record) appendTaperRecord(index, record);
    }

    return index;
}

const _scratchTaperQueryOut: TaperPathRecord[] = [];

function queryTaperPathIndex(
    index: TaperPathIndex,
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
): TaperPathRecord[] {
    const x0 = Math.floor(minX / TAPER_PATH_CELL_MM);
    const x1 = Math.floor(maxX / TAPER_PATH_CELL_MM);
    const y0 = Math.floor(minY / TAPER_PATH_CELL_MM);
    const y1 = Math.floor(maxY / TAPER_PATH_CELL_MM);
    const z0 = Math.floor(minZ / TAPER_PATH_CELL_MM);
    const z1 = Math.floor(maxZ / TAPER_PATH_CELL_MM);
    const neededLen = index.records.length;
    if (index.seenStamp.length < neededLen) {
        const nextLen = Math.max(neededLen * 2, 256);
        index.seenStamp = new Int32Array(nextLen);
        index.queryStamp = 0;
    }
    let stamp = ++index.queryStamp;
    if (stamp <= 0) {
        index.seenStamp.fill(0);
        index.queryStamp = 1;
        stamp = 1;
    }
    const seenStamp = index.seenStamp;
    _scratchTaperQueryOut.length = 0;
    for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
            for (let iz = z0; iz <= z1; iz++) {
                const list = index.buckets.get(taperCellKey(ix, iy, iz));
                if (!list) continue;
                for (let li = 0; li < list.length; li++) {
                    const idx = list[li];
                    if (seenStamp[idx] === stamp) continue;
                    seenStamp[idx] = stamp;
                    const r = index.records[idx];
                    if (!r || r.maxX < minX || r.minX > maxX || r.maxY < minY || r.minY > maxY || r.maxZ < minZ || r.minZ > maxZ) continue;
                    _scratchTaperQueryOut.push(r);
                }
            }
        }
    }
    return _scratchTaperQueryOut;
}

function cloneDependencyMap(src: Map<string, Set<string>>): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const [key, set] of src) out.set(key, new Set(set));
    return out;
}

function cloneTaperPathIndexForExtension(index: TaperPathIndex): TaperPathIndex {
    const buckets = new Map<number, number[]>();
    for (const [key, list] of index.buckets) buckets.set(key, list.slice());
    return {
        records: index.records.slice(),
        buckets,
        indexById: new Map(index.indexById),
        entitiesByRootId: cloneDependencyMap(index.entitiesByRootId),
        entitiesByKnotId: cloneDependencyMap(index.entitiesByKnotId),
        seenStamp: new Int32Array(Math.max(index.records.length, 256)),
        queryStamp: 0,
    };
}

const GRID_HOST_COLLECTION_KEY_SET = new Set<string>(
    GRID_HOST_TYPES.map((descriptor) => descriptor.location.key as string),
);

function rebuildTaperEntity(
    draft: SupportState,
    index: TaperPathIndex,
    collectionKey: string,
    id: string,
): boolean {
    removeTaperRecordById(index, id);
    if (GRID_HOST_COLLECTION_KEY_SET.has(collectionKey)) {
        const collections = draft as unknown as Record<string, Record<string, HostSegmentPath> | undefined>;
        const entity = collections[collectionKey]?.[id];
        if (entity) {
            registerTaperEntityDeps(index, collectionKey, id, entity);
            const record = buildHostTaperRecord(draft, id, entity);
            if (record) appendTaperRecord(index, record);
        }
        return true;
    }
    const knots = draft.knots ?? {};
    if (collectionKey === 'branches') {
        const branch = draft.branches?.[id];
        if (branch) {
            registerTaperEntityDeps(index, collectionKey, id, branch);
            const record = buildBranchTaperRecord(draft, id, branch, knots);
            if (record) appendTaperRecord(index, record);
        }
        return true;
    }
    if (collectionKey === 'leaves') {
        const leaf = draft.leaves?.[id];
        if (leaf) {
            registerTaperEntityDeps(index, collectionKey, id, leaf);
            const record = buildLeafTaperRecord(id, leaf, knots);
            if (record) appendTaperRecord(index, record);
        }
        return true;
    }
    if (collectionKey === 'braces') {
        const brace = draft.braces?.[id];
        if (brace) {
            registerTaperEntityDeps(index, collectionKey, id, brace);
            const record = buildBraceTaperRecord(id, brace, knots);
            if (record) appendTaperRecord(index, record);
        }
        return true;
    }
    if (collectionKey === 'twigs') {
        const twig = draft.twigs?.[id];
        if (twig) {
            const record = buildTwigTaperRecord(id, twig);
            if (record) appendTaperRecord(index, record);
        }
        return true;
    }
    if (collectionKey === 'sticks') {
        const stick = draft.sticks?.[id];
        if (stick) {
            const record = buildStickTaperRecord(id, stick);
            if (record) appendTaperRecord(index, record);
        }
        return true;
    }
    if (collectionKey === 'kickstands') {
        const ks = draft.kickstands?.[id];
        if (ks) {
            registerTaperEntityDeps(index, collectionKey, id, ks);
            const record = buildKickstandTaperRecord(draft, id, ks, knots);
            if (record) appendTaperRecord(index, record);
        }
        return true;
    }
    if (collectionKey === 'stumps') return true;
    return false;
}

function applyTaperMutation(
    draft: SupportState,
    index: TaperPathIndex,
    op: DraftMutationLogEntry,
): boolean {
    if (op.kind === 'invalidate') return false;
    if (op.kind === 'removeEntity') {
        removeTaperRecordById(index, op.id);
        return true;
    }
    if (op.kind === 'addEntity' || op.kind === 'replaceEntity') {
        return rebuildTaperEntity(draft, index, op.collectionKey, op.id);
    }
    const deps = op.collectionKey === 'knots'
        ? index.entitiesByKnotId.get(op.id)
        : op.collectionKey === 'roots'
            ? index.entitiesByRootId.get(op.id)
            : undefined;
    if (!deps || deps.size === 0) return true;
    for (const ref of deps) {
        const sep = ref.indexOf('\0');
        if (sep < 0) continue;
        const collKey = ref.slice(0, sep);
        const entityId = ref.slice(sep + 1);
        if (!rebuildTaperEntity(draft, index, collKey, entityId)) return false;
    }
    return true;
}

function taperPathIndexFor(draft: SupportState): TaperPathIndex {
    const version = draftVersion(draft);
    const cached = taperPathIndexCache.get(draft);
    if (cached && cached.version === version) return cached.index;
    if (cached && isOwnedDraft(draft)) {
        const ops = draftMutationsSince(draft, cached.version);
        if (ops) {
            let index = cached.index;
            if (sharedTaperPathIndexes.has(index)) index = cloneTaperPathIndexForExtension(index);
            let applied = true;
            for (const op of ops) {
                if (!applyTaperMutation(draft, index, op)) {
                    applied = false;
                    break;
                }
            }
            if (applied) {
                taperPathIndexCache.set(draft, { version, index });
                return index;
            }
        }
    }
    perfMark('leaf:taper-index');
    const index = buildTaperPathIndex(draft);
    perfMeasure('leaf:taper-index', 'leaf:taper-index');
    taperPathIndexBuildCount++;
    taperPathIndexCache.set(draft, { version, index });
    return index;
}

function segmentClosestPair(
    p1: Vec3,
    p2: Vec3,
    p3: Vec3,
    p4: Vec3,
): { distSq: number; s: number; t: number } {
    const d1x = p2.x - p1.x, d1y = p2.y - p1.y, d1z = p2.z - p1.z;
    const d2x = p4.x - p3.x, d2y = p4.y - p3.y, d2z = p4.z - p3.z;
    const rx = p1.x - p3.x, ry = p1.y - p3.y, rz = p1.z - p3.z;
    const a = d1x * d1x + d1y * d1y + d1z * d1z;
    const e = d2x * d2x + d2y * d2y + d2z * d2z;
    const f = d2x * rx + d2y * ry + d2z * rz;
    const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

    let s = 0;
    let t = 0;
    if (a < 1e-9) {
        if (e >= 1e-9) t = clamp01(f / e);
    } else {
        const c = d1x * rx + d1y * ry + d1z * rz;
        if (e < 1e-9) {
            s = clamp01(-c / a);
        } else {
            const b = d1x * d2x + d1y * d2y + d1z * d2z;
            const denom = a * e - b * b;
            if (denom !== 0) s = clamp01((b * f - c * e) / denom);
            t = (b * s + f) / e;
            if (t < 0) {
                t = 0;
                s = clamp01(-c / a);
            } else if (t > 1) {
                t = 1;
                s = clamp01((b - c) / a);
            }
        }
    }

    const c1x = p1.x + d1x * s, c1y = p1.y + d1y * s, c1z = p1.z + d1z * s;
    const c2x = p3.x + d2x * t, c2y = p3.y + d2y * t, c2z = p3.z + d2z * t;
    const dx = c1x - c2x, dy = c1y - c2y, dz = c1z - c2z;
    return { distSq: dx * dx + dy * dy + dz * dz, s, t };
}

function frustumCrossesTaperedObstacle(
    kStart: Vec3,
    kEnd: Vec3,
    r1Start: number,
    r1End: number,
    oStart: Vec3,
    oEnd: Vec3,
    r2Start: number,
    r2End: number,
): boolean {
    const maxR1 = Math.max(r1Start, r1End);
    const maxR2 = Math.max(r2Start, r2End);
    const bound = maxR1 + maxR2;
    const minX = Math.min(kStart.x, kEnd.x), maxX = Math.max(kStart.x, kEnd.x);
    if (maxX + bound < Math.min(oStart.x, oEnd.x) || minX - bound > Math.max(oStart.x, oEnd.x)) return false;
    const minY = Math.min(kStart.y, kEnd.y), maxY = Math.max(kStart.y, kEnd.y);
    if (maxY + bound < Math.min(oStart.y, oEnd.y) || minY - bound > Math.max(oStart.y, oEnd.y)) return false;
    const minZ = Math.min(kStart.z, kEnd.z), maxZ = Math.max(kStart.z, kEnd.z);
    if (maxZ + bound < Math.min(oStart.z, oEnd.z) || minZ - bound > Math.max(oStart.z, oEnd.z)) return false;

    const closest = segmentClosestPair(kStart, kEnd, oStart, oEnd);
    if (closest.distSq >= bound * bound) return false;

    const minR1 = Math.min(r1Start, r1End);
    const minR2 = Math.min(r2Start, r2End);
    const inner = minR1 + minR2;
    if (closest.distSq < inner * inner) return true;

    const dx = kEnd.x - kStart.x;
    const dy = kEnd.y - kStart.y;
    const dz = kEnd.z - kStart.z;
    const odx = oEnd.x - oStart.x;
    const ody = oEnd.y - oStart.y;
    const odz = oEnd.z - oStart.z;
    const oLenSq = odx * odx + ody * ody + odz * odz;
    const dr1 = r1End - r1Start;
    const dr2 = r2End - r2Start;
    const gapAt = (u: number): number => {
        const px = kStart.x + dx * u;
        const py = kStart.y + dy * u;
        const pz = kStart.z + dz * u;
        const vx = px - oStart.x;
        const vy = py - oStart.y;
        const vz = pz - oStart.z;
        const ht = oLenSq > 1e-12
            ? Math.min(1, Math.max(0, (vx * odx + vy * ody + vz * odz) / oLenSq))
            : 0;
        const qx = oStart.x + odx * ht - px;
        const qy = oStart.y + ody * ht - py;
        const qz = oStart.z + odz * ht - pz;
        const dist = Math.hypot(qx, qy, qz);
        return dist - (r1Start + dr1 * u + r2Start + dr2 * ht);
    };

    let bestU = closest.s;
    let bestGap = gapAt(bestU);
    if (bestGap < 0) return true;

    const STEPS = 8;
    for (let i = 0; i <= STEPS; i++) {
        const u = i / STEPS;
        const g = gapAt(u);
        if (g < 0) return true;
        if (g < bestGap) {
            bestGap = g;
            bestU = u;
        }
    }

    // Refine around tightest sample using local ternary search over 1/(2*STEPS) bracket.
    let lo = Math.max(0, bestU - 1 / STEPS);
    let hi = Math.min(1, bestU + 1 / STEPS);
    for (let iter = 0; iter < 6; iter++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        const g1 = gapAt(m1);
        const g2 = gapAt(m2);
        if (g1 < 0 || g2 < 0) return true;
        if (g1 < g2) hi = m2;
        else lo = m1;
    }
    return gapAt(0.5 * (lo + hi)) < 0;
}

function trimLaunchStart(start: Vec3, end: Vec3): Vec3 {
    const sx = end.x - start.x;
    const sy = end.y - start.y;
    const sz = end.z - start.z;
    const len = Math.hypot(sx, sy, sz);
    const frac = len > 0.5 ? Math.min(0.45, 1.5 / len) : 0;
    return frac > 0 ? { x: start.x + sx * frac, y: start.y + sy * frac, z: start.z + sz * frac } : start;
}

const _scratchSameHostSegmentIds = new Set<string>();
const _scratchExcludeOwnSegmentIds = new Set<string>();

/**
 * Tapered-frustum clearance check between a contact cone `(knotPos -> tipPos)`
 * (`r_base` at `knotPos`, `r_tip` at `tipPos`) and all other support members
 * in `draft`. `excludedObstacleHostIds` ONLY skips pillars being deleted
 * immediately (never standing candidate-excluded hosts).
 */
export function leafConeCrossesSupports(
    knotPos: Vec3,
    tipPos: Vec3,
    baseRadiusMm: number,
    tipRadiusMm: number,
    draft: SupportState,
    hostId: string | null,
    options?: {
        excludedObstacleHostIds?: ReadonlySet<string>;
        excludeMemberId?: string;
        marginMm?: number;
    },
): boolean {
    const excludedObstacleHostIds = options?.excludedObstacleHostIds;
    const excludeMemberId = options?.excludeMemberId ?? activeRehostExcludedMemberId;
    const marginMm = options?.marginMm ?? 0.05;

    const rBase = Math.max(0.05, baseRadiusMm) + marginMm;
    const rTipCyl = Math.max(0.05, tipRadiusMm) + marginMm;
    const rTipLeaf = Math.max(0.05, tipRadiusMm);
    const queryPad = Math.max(rBase, rTipCyl);

    const pMinX = Math.min(knotPos.x, tipPos.x);
    const pMaxX = Math.max(knotPos.x, tipPos.x);
    const pMinY = Math.min(knotPos.y, tipPos.y);
    const pMaxY = Math.max(knotPos.y, tipPos.y);
    const pMinZ = Math.min(knotPos.z, tipPos.z);
    const pMaxZ = Math.max(knotPos.z, tipPos.z);

    _scratchSameHostSegmentIds.clear();
    if (hostId) {
        _scratchSameHostSegmentIds.add(hostId);
        const hostTrunk = draft.trunks?.[hostId];
        if (hostTrunk) {
            for (const s of hostTrunk.segments ?? []) _scratchSameHostSegmentIds.add(s.id);
        } else {
            const hostBranch = draft.branches?.[hostId];
            if (hostBranch) {
                for (const s of hostBranch.segments ?? []) _scratchSameHostSegmentIds.add(s.id);
            }
        }
    }

    _scratchExcludeOwnSegmentIds.clear();
    if (excludeMemberId) {
        _scratchExcludeOwnSegmentIds.add(excludeMemberId);
        const exBranch = draft.branches?.[excludeMemberId];
        if (exBranch) {
            for (const s of exBranch.segments ?? []) _scratchExcludeOwnSegmentIds.add(s.id);
        } else {
            const exTrunk = draft.trunks?.[excludeMemberId];
            if (exTrunk) {
                for (const s of exTrunk.segments ?? []) _scratchExcludeOwnSegmentIds.add(s.id);
            }
        }
    }
    const sameHostSegmentIds = _scratchSameHostSegmentIds;
    const excludeOwnSegmentIds = _scratchExcludeOwnSegmentIds;

    const trimmedStart = trimLaunchStart(knotPos, tipPos);
    const index = taperPathIndexFor(draft);
    const records = queryTaperPathIndex(
        index,
        pMinX - queryPad,
        pMinY - queryPad,
        pMinZ - queryPad,
        pMaxX + queryPad,
        pMaxY + queryPad,
        pMaxZ + queryPad,
    );

    for (const record of records) {
        if (record.kind === 'host') {
            if (record.id === hostId || record.id === excludeMemberId) continue;
            if (excludedObstacleHostIds?.has(record.id)) continue;
            for (const seg of record.segments) {
                if (frustumCrossesTaperedObstacle(knotPos, tipPos, rBase, rTipCyl, seg.start, seg.end, seg.radius, seg.radius)) {
                    return true;
                }
            }
            continue;
        }

        if (record.kind === 'branch') {
            if (record.id === hostId || record.id === excludeMemberId) continue;
            if (excludedObstacleHostIds?.has(record.id)) continue;
            const parentShaftId = record.parentShaftId;
            if (parentShaftId && (excludedObstacleHostIds?.has(parentShaftId) || excludeOwnSegmentIds.has(parentShaftId))) {
                continue;
            }
            const sameHost = Boolean(parentShaftId && sameHostSegmentIds.has(parentShaftId));
            for (let segIdx = 0; segIdx < record.segments.length; segIdx++) {
                const seg = record.segments[segIdx];
                if (sameHost) {
                    if (seg.isCone) continue;
                    const segStart = segIdx === 0 ? trimLaunchStart(seg.start, seg.end) : seg.start;
                    const pathR = Math.min(Math.max(baseRadiusMm, tipRadiusMm), 0.18);
                    const segR = 0.18;
                    if (frustumCrossesTaperedObstacle(trimmedStart, tipPos, pathR, pathR, segStart, seg.end, segR, segR)) {
                        return true;
                    }
                } else if (
                    frustumCrossesTaperedObstacle(
                        knotPos,
                        tipPos,
                        rBase,
                        seg.isCone ? rTipLeaf : rTipCyl,
                        seg.start,
                        seg.end,
                        seg.startRadius,
                        seg.endRadius,
                    )
                ) {
                    return true;
                }
            }
            continue;
        }

        if (record.kind === 'leaf') {
            if (record.id === excludeMemberId) continue;
            const pShaft = record.parentShaftId ?? '';
            if (excludedObstacleHostIds?.has(pShaft) || excludeOwnSegmentIds.has(pShaft)) continue;
            const sameHost = Boolean(record.parentShaftId && sameHostSegmentIds.has(record.parentShaftId));
            if (sameHost) {
                const sibStart = trimLaunchStart(record.parentKnotPos, record.tip);
                const pathR = Math.min(Math.max(baseRadiusMm, tipRadiusMm), 0.18);
                const sibR = 0.18;
                if (frustumCrossesTaperedObstacle(trimmedStart, tipPos, pathR, pathR, sibStart, record.tip, sibR, sibR)) {
                    return true;
                }
            } else if (
                frustumCrossesTaperedObstacle(
                    knotPos,
                    tipPos,
                    rBase,
                    rTipLeaf,
                    record.parentKnotPos,
                    record.tip,
                    record.baseRadiusMm,
                    record.tipRadiusMm,
                )
            ) {
                return true;
            }
            continue;
        }

        if (record.id === excludeMemberId) continue;
        if (record.kind === 'tapered') {
            for (const seg of record.segments) {
                if (frustumCrossesTaperedObstacle(knotPos, tipPos, rBase, rTipCyl, seg.start, seg.end, seg.startRadius, seg.endRadius)) {
                    return true;
                }
            }
            continue;
        }
        if (frustumCrossesTaperedObstacle(knotPos, tipPos, rBase, rTipCyl, record.a, record.b, record.radius, record.radius)) {
            return true;
        }
    }

    return false;
}

// ---------------------------------------------------------------------------
// Phase 4 Closer-Host Leaf Rehosting & Uncapped Cross Repair
// ---------------------------------------------------------------------------

export interface RehostLongLeavesOptions<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike> {
    rehostRadiusMm: number;
    /** When true and `draft` is owned, `tryAttachCloserLeaf` guarantees it only mutates `draftWithoutOld` when returning an accepted shorter leaf, avoiding read-only scratch views and index clones. */
    directOwnedAttach?: boolean;
    collectShaftPoints: (draft: SupportState, near: { x: number; y: number }, radiusMm: number) => TPoolSample[];
    tryAttachCloserLeaf: (params: {
        draftWithoutOld: SupportState;
        tipPos: Vec3;
        tipNormal?: Vec3;
        oldSpanMm: number;
        origin?: SupportOrigin;
        tipDiameterMm?: number;
        oldLeafId: string;
        pool: TPoolSample[];
    }) => { ok: true; kind: SupportTypeId; draft: SupportState; entityId: string; distMm: number } | { ok: false };
    onBeforeMemberRemove?: (entityId: string) => void;
    onMemberAdded?: (kind: SupportTypeId, entityId: string, entity: unknown) => void;
    onEntityReplacedInLedger?: (oldEntityId: string, newKind: SupportTypeId, newEntityId: string) => void;
    minSpanToConsiderMm?: number;
    minSpanReductionMm?: number;
    /** Never re-parent leaves without a tool provenance tag (hand-placed). */
    preserveManual?: boolean;
}

/**
 * Conservative lower-bound test for whether any shaft sample/segment in a
 * closer-host fan pool can shorten a leaf to `maxSpanMm`. Segment samples
 * cover their hosted span, so their AABB contains every continuous or knot
 * attachment point; a pool whose lower bound still exceeds the target span
 * cannot yield a shorter rehost and skips the fan build entirely.
 */
function poolMayShortenSpan<TPoolSample extends FanShaftSampleLike>(
    pool: readonly TPoolSample[],
    tipPos: Vec3,
    maxSpanMm: number,
): boolean {
    const limitSq = maxSpanMm * maxSpanMm;
    const boxes = new Map<string, {
        minX: number; minY: number; minZ: number;
        maxX: number; maxY: number; maxZ: number;
    }>();
    for (const sp of pool) {
        const p = sp.pos;
        if (!sp.segmentId) {
            const dx = p.x - tipPos.x;
            const dy = p.y - tipPos.y;
            const dz = p.z - tipPos.z;
            if (dx * dx + dy * dy + dz * dz <= limitSq) return true;
            continue;
        }
        const key = `${sp.hostTypeId}\0${sp.hostId}\0${sp.segmentId}`;
        const box = boxes.get(key);
        if (box) {
            if (p.x < box.minX) box.minX = p.x;
            if (p.y < box.minY) box.minY = p.y;
            if (p.z < box.minZ) box.minZ = p.z;
            if (p.x > box.maxX) box.maxX = p.x;
            if (p.y > box.maxY) box.maxY = p.y;
            if (p.z > box.maxZ) box.maxZ = p.z;
        } else {
            boxes.set(key, { minX: p.x, minY: p.y, minZ: p.z, maxX: p.x, maxY: p.y, maxZ: p.z });
        }
    }
    for (const box of boxes.values()) {
        const dx = tipPos.x < box.minX ? box.minX - tipPos.x : tipPos.x > box.maxX ? tipPos.x - box.maxX : 0;
        const dy = tipPos.y < box.minY ? box.minY - tipPos.y : tipPos.y > box.maxY ? tipPos.y - box.maxY : 0;
        const dz = tipPos.z < box.minZ ? box.minZ - tipPos.z : tipPos.z > box.maxZ ? tipPos.z - box.maxZ : 0;
        if (dx * dx + dy * dy + dz * dz <= limitSq) return true;
    }
    return false;
}

function immutableScratchDraft(draft: SupportState): SupportState {
    if (!isOwnedDraft(draft)) return draft;
    // Strip OWNED_DRAFT symbol via plain shallow clone so speculative scratch
    // removals/adds never mutate the caller's live OwnedDraft on failure.
    return markReadOnlyDraftView({ ...draft } as SupportState);
}

/**
 * Re-parents long (`> 3.2 mm`) leaves onto strictly closer clear hosts before
 * final forest diameter sizing, shortening spans by `>= 0.5 mm` while never
 * deleting knots still shared by surviving siblings.
 */
export function rehostLongLeavesToCloserHosts<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike>(
    draft: SupportState,
    modelId: string,
    options: RehostLongLeavesOptions<TPoolSample>,
): { draft: SupportState; rehostedCount: number } {
    const minSpanToConsiderMm = options.minSpanToConsiderMm ?? 3.2;
    const minSpanReductionMm = options.minSpanReductionMm ?? 0.5;
    const preserveOwned = isOwnedDraft(draft);

    const candidateLeafIds = Object.values(draft.leaves ?? {})
        .filter((leaf) => leaf.modelId === modelId && (!options.preserveManual || Boolean(leaf.generatedBy)))
        .map((leaf, idx) => ({
            id: leaf.id,
            x: leaf.contactCone?.pos?.x ?? 0,
            y: leaf.contactCone?.pos?.y ?? 0,
            z: leaf.contactCone?.pos?.z ?? 0,
            idx,
        }))
        .sort((a, b) => a.z - b.z || a.x - b.x || a.y - b.y || a.idx - b.idx)
        .map((entry) => entry.id);

    const makeReadOnlyParent = (src: SupportState): SupportState => {
        const index = taperPathIndexFor(src);
        draftKnotLookupFor(src, modelId);
        const knotLookup = isDraftCacheSafe(src) ? draftKnotLookupCache.get(src) : undefined;
        const view = immutableScratchDraft(src);
        if (view !== src) {
            const viewVer = draftVersion(view);
            sharedTaperPathIndexes.add(index);
            taperPathIndexCache.set(view, { version: viewVer, index });
            if (knotLookup && knotLookup.version === draftVersion(src)) {
                sharedDraftKnotLookups.add(knotLookup);
                draftKnotLookupCache.set(view, { ...knotLookup, version: viewVer });
            }
        }
        return view;
    };

    const dependentShaftIds = new Set<string>();
    for (const k of Object.values(draft.knots ?? {})) {
        dependentShaftIds.add(k.parentShaftId);
    }

    const knotRefCount = new Map<string, number>();
    const bumpKnotRef = (knotId: string | undefined, delta: number): void => {
        if (!knotId) return;
        const nextVal = (knotRefCount.get(knotId) ?? 0) + delta;
        if (nextVal <= 0) knotRefCount.delete(knotId);
        else knotRefCount.set(knotId, nextVal);
    };
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        if (!coll) continue;
        for (const member of Object.values(coll)) {
            bumpKnotRef(memberKnotIdFromRecord(member, knotField), 1);
        }
    }
    for (const brace of Object.values(draft.braces ?? {})) {
        bumpKnotRef(brace.startKnotId, 1);
        bumpKnotRef(brace.endKnotId, 1);
    }
    for (const ks of Object.values(draft.kickstands ?? {})) {
        bumpKnotRef(ks.hostKnotId, 1);
    }

    const useDirectOwned = preserveOwned && options.directOwnedAttach === true;
    let nextDraft = draft;
    let readOnlyParent = useDirectOwned ? nextDraft : makeReadOnlyParent(nextDraft);
    let rehostedCount = 0;

    for (const leafId of candidateLeafIds) {
        const leaf = nextDraft.leaves[leafId];
        if (!leaf || leaf.modelId !== modelId) continue;
        const tipPos = leaf.contactCone?.pos;
        const oldKnotId = leaf.parentKnotId;
        const oldKnot = oldKnotId ? nextDraft.knots[oldKnotId] : undefined;
        if (!tipPos || !oldKnot) continue;

        const oldSpanMm = Math.hypot(
            tipPos.x - oldKnot.pos.x,
            tipPos.y - oldKnot.pos.y,
            tipPos.z - oldKnot.pos.z,
        );
        if (oldSpanMm <= minSpanToConsiderMm) continue;

        // Never move an anchor leaf whose id or cone host key is referenced by downstream knots.
        const coneHostKey = `${leaf.id}_cone`;
        if (dependentShaftIds.has(leaf.id) || dependentShaftIds.has(coneHostKey)) continue;

        // Reuse the stable parent draft across read-only candidate scans
        // (callers exclude `oldLeafId` via `excludeMemberId` / `excludeEntityIds`).
        const pool = options.collectShaftPoints(
            nextDraft,
            { x: tipPos.x, y: tipPos.y },
            Math.min(options.rehostRadiusMm, Math.max(0.5, oldSpanMm - minSpanReductionMm)),
        );
        if (pool.length === 0) continue;
        // Fan resolution may shift the effective target by up to 0.5 mm in Z;
        // apply the same margin to this conservative span lower bound.
        if (!poolMayShortenSpan(pool, tipPos, oldSpanMm - minSpanReductionMm + 0.5)) continue;

        const prevExcluded = activeRehostExcludedMemberId;
        activeRehostExcludedMemberId = leafId;
        let attachResult: ReturnType<RehostLongLeavesOptions<TPoolSample>['tryAttachCloserLeaf']>;
        try {
            attachResult = options.tryAttachCloserLeaf({
                draftWithoutOld: useDirectOwned ? nextDraft : readOnlyParent,
                tipPos,
                tipNormal: leaf.contactCone?.capAnchor?.baseNormal ?? leaf.contactCone?.surfaceNormal ?? leaf.contactCone?.normal,
                oldSpanMm,
                origin: leaf.origin,
                tipDiameterMm: leaf.contactCone?.profile?.maxContactDiameterMm ?? leaf.contactCone?.profile?.contactDiameterMm,
                oldLeafId: leafId,
                pool,
            });
        } finally {
            activeRehostExcludedMemberId = prevExcluded;
        }
        if (!attachResult.ok || attachResult.kind !== 'leaf') continue;
        if (attachResult.distMm > oldSpanMm - minSpanReductionMm) continue;

        const addedColl = attachResult.draft[getSupportTypeDescriptor(attachResult.kind).location.key] as unknown as
            | Record<string, unknown>
            | undefined;
        const newEntity = addedColl?.[attachResult.entityId];
        if (useDirectOwned && isOwnedDraft(nextDraft) && newEntity) {
            nextDraft = attachResult.draft;
            const newLeaf = newEntity as Leaf;
            const newKnotId = newLeaf.parentKnotId;
            if (newKnotId) {
                bumpKnotRef(newKnotId, 1);
                const newKnot = nextDraft.knots?.[newKnotId];
                if (newKnot?.parentShaftId) dependentShaftIds.add(newKnot.parentShaftId);
            }
            if (nextDraft.leaves?.[leafId]) {
                nextDraft = draftRemoveEntity(nextDraft, 'leaf', leafId);
                bumpKnotRef(oldKnotId, -1);
            }
            if (oldKnotId && nextDraft.knots?.[oldKnotId] && (knotRefCount.get(oldKnotId) ?? 0) <= 0) {
                nextDraft = draftRemovePrimitive(nextDraft, 'knots', oldKnotId);
            }
        } else if (preserveOwned && isOwnedDraft(nextDraft) && newEntity) {
            const newLeaf = newEntity as Leaf;
            const newKnotId = newLeaf.parentKnotId;
            const addedKnot = newKnotId && !nextDraft.knots?.[newKnotId]
                ? attachResult.draft.knots?.[newKnotId]
                : undefined;
            if (nextDraft.leaves?.[leafId]) {
                nextDraft = draftRemoveEntity(nextDraft, 'leaf', leafId);
                bumpKnotRef(oldKnotId, -1);
            }
            if (oldKnotId && nextDraft.knots?.[oldKnotId] && (knotRefCount.get(oldKnotId) ?? 0) <= 0) {
                nextDraft = draftRemovePrimitive(nextDraft, 'knots', oldKnotId);
            }
            if (addedKnot) {
                nextDraft = draftAddPrimitive(nextDraft, 'knots', addedKnot);
                dependentShaftIds.add(addedKnot.parentShaftId);
            }
            if (newKnotId) bumpKnotRef(newKnotId, 1);
            nextDraft = draftAddEntity(nextDraft, attachResult.kind, newLeaf);
        } else {
            let committedDraft = attachResult.draft;
            if (committedDraft.leaves?.[leafId]) {
                committedDraft = draftRemoveEntity(immutableScratchDraft(committedDraft), 'leaf', leafId);
                bumpKnotRef(oldKnotId, -1);
            }
            if (oldKnotId && committedDraft.knots?.[oldKnotId] && (knotRefCount.get(oldKnotId) ?? 0) <= 0) {
                committedDraft = draftRemovePrimitive(committedDraft, 'knots', oldKnotId);
            }
            if (newEntity && typeof (newEntity as Leaf).parentKnotId === 'string') {
                bumpKnotRef((newEntity as Leaf).parentKnotId, 1);
            }
            nextDraft = preserveOwned && !isOwnedDraft(committedDraft)
                ? createOwnedDraft(committedDraft)
                : committedDraft;
        }
        if (!useDirectOwned) {
            readOnlyParent = makeReadOnlyParent(nextDraft);
        }
        options.onBeforeMemberRemove?.(leafId);
        if (newEntity) options.onMemberAdded?.(attachResult.kind, attachResult.entityId, newEntity);
        options.onEntityReplacedInLedger?.(leafId, attachResult.kind, attachResult.entityId);
        rehostedCount++;
    }

    return { draft: nextDraft, rehostedCount };
}

export interface CrossOrphanDescriptor {
    id: string;
    kind: SupportTypeId;
    reason: string;
    hostId?: string;
    knotId?: string;
}

export interface CrossRepairContact {
    id: string;
    kind: SupportTypeId;
    tipPos: Vec3;
    tipNormal?: Vec3;
    origin?: SupportOrigin;
    tipDiameterMm?: number;
    hostId?: string;
    knotId?: string;
}

export interface ResolveCrossOrphansOptions<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike> {
    modelId: string;
    /** Leave crossing members without a tool provenance tag untouched. */
    preserveManual?: boolean;
    collectCrossPool: (draft: SupportState, pos: { x: number; y: number }) => TPoolSample[];
    tryRehostNearest: (
        draftWithoutOld: SupportState,
        contact: CrossRepairContact,
        pool: TPoolSample[],
    ) => { ok: true; kind: SupportTypeId; draft: SupportState; entityId: string } | { ok: false };
    tryStandaloneTrunkFallback?: (
        draftWithoutOld: SupportState,
        contact: CrossRepairContact,
    ) => { draft: SupportState; entityId: string; kind?: SupportTypeId } | null;
    onBeforeMemberRemove?: (entityId: string) => void;
    onMemberAdded?: (kind: SupportTypeId, entityId: string, entity: unknown, contact: CrossRepairContact) => void;
    onMemberCulled?: (kind: SupportTypeId, entityId: string) => void;
}

function liveHostedMemberById(
    draft: SupportState,
    id: string,
): {
    memberTypeId: ShaftHostedMemberTypeId;
    knotField: string;
    member: {
        id: string;
        modelId?: string;
        origin?: SupportOrigin;
        generatedBy?: string;
        segments?: Segment[];
        contactCone?: { pos: Vec3; normal?: Vec3; surfaceNormal?: Vec3; capAnchor?: { baseNormal: Vec3 }; profile?: { maxContactDiameterMm?: number; contactDiameterMm?: number } };
    };
} | null {
    for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, unknown> | undefined;
        const found = coll?.[id];
        if (found) {
            return {
                memberTypeId: typeId,
                knotField,
                member: found as never,
            };
        }
    }
    return null;
}

/**
 * Uncapped Phase 4 resolution for all `cross` orphans:
 * 1) Re-hosts onto unified `'nearest'` pool (`sameHostPool U crossPool`, with
 *    `excludeHostIds = undefined` so standing old hosts remain physical obstacles).
 * 2) Falls back to a validated standalone `Trunk` when no clear host exists in reach.
 * 3) Culls unresolvable crossing members (preserving shared knots still referenced by siblings)
 *    so `0` intersecting `cross` members remain.
 */
export function resolveCrossOrphansUncapped<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike>(
    draftIn: SupportState,
    crossOrphans: ReadonlyArray<CrossOrphanDescriptor>,
    options: ResolveCrossOrphansOptions<TPoolSample>,
): {
    draft: SupportState;
    resolvedCount: number;
    culledCount: number;
    standaloneTrunkCount: number;
    resolvedIds: Set<string>;
    culledIds: Set<string>;
} {
    const preserveOwned = isOwnedDraft(draftIn);
    let draft = draftIn;
    let resolvedCount = 0;
    let culledCount = 0;
    let standaloneTrunkCount = 0;
    const resolvedIds = new Set<string>();
    const culledIds = new Set<string>();

    const knotFieldByMemberType = new Map<ShaftHostedMemberTypeId, string>(
        SHAFT_HOSTED_MEMBER_TYPES.map((d) => [d.typeId, d.knotField]),
    );
    const knotRefCount = new Map<string, number>();
    const bumpKnotRef = (knotId: string | undefined, delta: number): void => {
        if (!knotId) return;
        const nextVal = (knotRefCount.get(knotId) ?? 0) + delta;
        if (nextVal <= 0) knotRefCount.delete(knotId);
        else knotRefCount.set(knotId, nextVal);
    };
    const knotIdsByParentShaft = new Map<string, Set<string>>();
    for (const knot of Object.values(draftIn.knots ?? {})) {
        if (!knot.parentShaftId) continue;
        let set = knotIdsByParentShaft.get(knot.parentShaftId);
        if (!set) {
            set = new Set();
            knotIdsByParentShaft.set(knot.parentShaftId, set);
        }
        set.add(knot.id);
    }
    const membersByKnotId = new Map<string, Array<{
        memberId: string;
        memberTypeId: ShaftHostedMemberTypeId;
        knotField: string;
    }>>();
    for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draftIn[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        if (!coll) continue;
        for (const [mid, member] of Object.entries(coll)) {
            const kId = memberKnotIdFromRecord(member, knotField);
            if (!kId) continue;
            bumpKnotRef(kId, 1);
            if (member.modelId !== options.modelId) continue;
            let list = membersByKnotId.get(kId);
            if (!list) {
                list = [];
                membersByKnotId.set(kId, list);
            }
            list.push({ memberId: mid, memberTypeId: typeId, knotField });
        }
    }
    for (const brace of Object.values(draftIn.braces ?? {})) {
        bumpKnotRef(brace.startKnotId, 1);
        bumpKnotRef(brace.endKnotId, 1);
    }
    for (const ks of Object.values(draftIn.kickstands ?? {})) {
        bumpKnotRef(ks.hostKnotId, 1);
    }

    const recordAddedMemberKnot = (draftState: SupportState, kind: SupportTypeId, entity: unknown): void => {
        const knotField = knotFieldByMemberType.get(kind as ShaftHostedMemberTypeId);
        if (!knotField || !entity || typeof entity !== 'object') return;
        const kId = memberKnotIdFromRecord(entity as Record<string, unknown>, knotField);
        if (!kId) return;
        bumpKnotRef(kId, 1);
        const addedKnot = draftState.knots?.[kId];
        if (addedKnot?.parentShaftId) {
            let set = knotIdsByParentShaft.get(addedKnot.parentShaftId);
            if (!set) {
                set = new Set();
                knotIdsByParentShaft.set(addedKnot.parentShaftId, set);
            }
            set.add(kId);
        }
        const eId = (entity as { id?: string }).id;
        if (eId) {
            let list = membersByKnotId.get(kId);
            if (!list) {
                list = [];
                membersByKnotId.set(kId, list);
            }
            list.push({ memberId: eId, memberTypeId: kind as ShaftHostedMemberTypeId, knotField });
        }
    };

    const removeMemberAndUnusedKnot = (sourceDraft: SupportState, memberTypeId: ShaftHostedMemberTypeId, memberId: string, knotId?: string): SupportState => {
        const branchEntity = memberTypeId === 'branch' ? sourceDraft.branches?.[memberId] : undefined;
        const ownedShaftIds = memberTypeId === 'branch'
            ? new Set<string>([memberId, ...((branchEntity?.segments ?? []).map((s) => s.id))])
            : new Set<string>();
        const branchKnotIds = new Set<string>();
        for (const sid of ownedShaftIds) {
            const kids = knotIdsByParentShaft.get(sid);
            if (!kids) continue;
            for (const kid of kids) {
                if (sourceDraft.knots?.[kid]) branchKnotIds.add(kid);
            }
        }

        const kField = knotFieldByMemberType.get(memberTypeId);
        const collKey = getSupportTypeDescriptor(memberTypeId).location.key;
        const oldEntity = (sourceDraft[collKey] as unknown as Record<string, Record<string, unknown>> | undefined)?.[memberId];
        const removedKnotId = knotId ?? (oldEntity && kField ? memberKnotIdFromRecord(oldEntity, kField) : undefined);

        let next = draftRemoveEntity(
            preserveOwned && isOwnedDraft(sourceDraft) ? sourceDraft : immutableScratchDraft(sourceDraft),
            memberTypeId,
            memberId,
        );
        if (removedKnotId) bumpKnotRef(removedKnotId, -1);

        const candidateOrphanKnots = new Set<string>();
        if (removedKnotId) candidateOrphanKnots.add(removedKnotId);
        for (const bkid of branchKnotIds) candidateOrphanKnots.add(bkid);

        if (branchKnotIds.size > 0 || ownedShaftIds.size > 0) {
            const braceEntries = Object.entries(next.braces ?? {});
            for (const [braceId, brace] of braceEntries) {
                if (!branchKnotIds.has(brace.startKnotId) && !branchKnotIds.has(brace.endKnotId)) continue;
                if (brace.startKnotId) {
                    candidateOrphanKnots.add(brace.startKnotId);
                    bumpKnotRef(brace.startKnotId, -1);
                }
                if (brace.endKnotId) {
                    candidateOrphanKnots.add(brace.endKnotId);
                    bumpKnotRef(brace.endKnotId, -1);
                }
                next = draftRemoveEntity(next, 'brace', braceId);
            }

            const removedKickstandRootIds = new Set<string>();
            for (const [ksId, ks] of Object.entries(next.kickstands ?? {})) {
                const legacyHostId = (ks as { hostId?: string }).hostId ?? '';
                if (!branchKnotIds.has(ks.hostKnotId) && !ownedShaftIds.has(ks.hostSegmentId) && !ownedShaftIds.has(legacyHostId)) {
                    continue;
                }
                if (ks.hostKnotId) {
                    candidateOrphanKnots.add(ks.hostKnotId);
                    bumpKnotRef(ks.hostKnotId, -1);
                }
                if (ks.rootId) removedKickstandRootIds.add(ks.rootId);
                next = draftRemoveEntity(next, 'kickstand', ksId);
            }

            if (removedKickstandRootIds.size > 0) {
                const ownedRootIds = collectOwnedRootIds(
                    next as unknown as Partial<Record<SupportCollectionKey, Record<string, unknown>>>,
                );
                for (const rootId of removedKickstandRootIds) {
                    if (next.roots?.[rootId] && !ownedRootIds.has(rootId)) {
                        next = draftRemovePrimitive(next, 'roots', rootId);
                    }
                }
            }
        }

        for (const kid of candidateOrphanKnots) {
            const oldKnot = next.knots?.[kid];
            if (oldKnot && (knotRefCount.get(kid) ?? 0) <= 0) {
                next = draftRemovePrimitive(next, 'knots', kid);
                if (oldKnot.parentShaftId) {
                    knotIdsByParentShaft.get(oldKnot.parentShaftId)?.delete(kid);
                }
            }
        }
        return next;
    };

    const resolveSingleContact = (
        draftWithoutOld: SupportState,
        contact: CrossRepairContact,
    ): { draft: SupportState; outcome: 'rehosted' | 'standalone' | 'culled' } => {
        const crossPool = options.collectCrossPool(draftWithoutOld, { x: contact.tipPos.x, y: contact.tipPos.y });
        if (crossPool.length > 0) {
            const rehost = options.tryRehostNearest(draftWithoutOld, contact, crossPool);
            if (rehost.ok) {
                const coll = rehost.draft[getSupportTypeDescriptor(rehost.kind).location.key] as unknown as
                    | Record<string, unknown>
                    | undefined;
                const entity = coll?.[rehost.entityId];
                options.onBeforeMemberRemove?.(contact.id);
                if (entity) {
                    recordAddedMemberKnot(rehost.draft, rehost.kind, entity);
                    options.onMemberAdded?.(rehost.kind, rehost.entityId, entity, contact);
                }
                return { draft: rehost.draft, outcome: 'rehosted' };
            }
        }
        if (options.tryStandaloneTrunkFallback) {
            const trunkFallback = options.tryStandaloneTrunkFallback(draftWithoutOld, contact);
            if (trunkFallback) {
                const kind = trunkFallback.kind ?? 'trunk';
                const coll = trunkFallback.draft[getSupportTypeDescriptor(kind).location.key] as unknown as
                    | Record<string, unknown>
                    | undefined;
                const entity = coll?.[trunkFallback.entityId];
                options.onBeforeMemberRemove?.(contact.id);
                if (entity) {
                    recordAddedMemberKnot(trunkFallback.draft, kind, entity);
                    options.onMemberAdded?.(kind, trunkFallback.entityId, entity, contact);
                }
                return { draft: trunkFallback.draft, outcome: 'standalone' };
            }
        }
        options.onBeforeMemberRemove?.(contact.id);
        options.onMemberCulled?.(contact.kind, contact.id);
        return { draft: draftWithoutOld, outcome: 'culled' };
    };

    const orderedCrossOrphans = crossOrphans
        .map((o, idx) => {
            const pos = liveHostedMemberById(draft, o.id)?.member.contactCone?.pos;
            return {
                o,
                idx,
                hasPos: Boolean(pos),
                x: pos?.x ?? 0,
                y: pos?.y ?? 0,
                z: pos?.z ?? 0,
            };
        })
        .sort(
            (a, b) =>
                (a.hasPos === b.hasPos ? 0 : a.hasPos ? -1 : 1)
                || a.z - b.z
                || a.x - b.x
                || a.y - b.y
                || a.idx - b.idx,
        )
        .map((entry) => entry.o);

    for (const o of orderedCrossOrphans) {
        const live = liveHostedMemberById(draft, o.id);
        if (!live || live.member.modelId !== options.modelId || !live.member.contactCone?.pos) continue;
        if (options.preserveManual && !live.member.generatedBy) continue;

        const ownKnotId = o.knotId ?? memberKnotIdFromRecord(live.member as unknown as Record<string, unknown>, live.knotField);
        const ownCone = live.member.contactCone;
        const ownContact: CrossRepairContact = {
            id: o.id,
            kind: live.memberTypeId,
            tipPos: ownCone.pos,
            tipNormal: ownCone.capAnchor?.baseNormal ?? ownCone.surfaceNormal ?? ownCone.normal,
            origin: live.member.origin ?? 'overhang',
            tipDiameterMm: ownCone.profile?.maxContactDiameterMm ?? ownCone.profile?.contactDiameterMm,
            hostId: o.hostId,
            knotId: ownKnotId,
        };

        // Check whether a crossing branch also hosts downstream 2-level children.
        const extractedTree: Array<{ memberId: string; memberTypeId: ShaftHostedMemberTypeId; knotId?: string; contact: CrossRepairContact }> = [];
        if (live.memberTypeId === 'branch') {
            const queueIds: string[] = [
                o.id,
                ...((live.member.segments ?? []).map((s) => s.id)),
            ];
            const collectedChildIds = new Set<string>([o.id]);
            while (queueIds.length > 0) {
                const segIdsBatch = queueIds.splice(0, queueIds.length);
                for (const sid of segIdsBatch) {
                    const batchKnotIds = knotIdsByParentShaft.get(sid);
                    if (!batchKnotIds || batchKnotIds.size === 0) continue;
                    for (const kId of batchKnotIds) {
                        const kidsMembers = membersByKnotId.get(kId);
                        if (!kidsMembers) continue;
                        for (const entry of kidsMembers) {
                            if (collectedChildIds.has(entry.memberId)) continue;
                            const coll = draft[getSupportTypeDescriptor(entry.memberTypeId).location.key] as unknown as
                                | Record<string, Record<string, unknown>>
                                | undefined;
                            const cMember = coll?.[entry.memberId];
                            if (!cMember || cMember.modelId !== options.modelId) continue;
                            collectedChildIds.add(entry.memberId);
                            const cCone = cMember.contactCone as {
                                pos?: Vec3;
                                normal?: Vec3;
                                surfaceNormal?: Vec3;
                                capAnchor?: { baseNormal: Vec3 };
                                profile?: { maxContactDiameterMm?: number; contactDiameterMm?: number };
                            } | undefined;
                            if (cCone?.pos) {
                                extractedTree.push({
                                    memberId: entry.memberId,
                                    memberTypeId: entry.memberTypeId,
                                    knotId: kId,
                                    contact: {
                                        id: entry.memberId,
                                        kind: entry.memberTypeId,
                                        tipPos: cCone.pos,
                                        tipNormal: cCone.capAnchor?.baseNormal ?? cCone.surfaceNormal ?? cCone.normal,
                                        origin: (cMember.origin as SupportOrigin | undefined) ?? 'overhang',
                                        tipDiameterMm: cCone.profile?.maxContactDiameterMm ?? cCone.profile?.contactDiameterMm,
                                        hostId: o.id,
                                        knotId: kId,
                                    },
                                });
                            }
                            if (entry.memberTypeId === 'branch') {
                                queueIds.push(entry.memberId);
                                for (const seg of (cMember.segments as Segment[] | undefined) ?? []) {
                                    queueIds.push(seg.id);
                                }
                            }
                        }
                    }
                }
            }
        }

        if (extractedTree.length === 0) {
            const draftWithoutOld = removeMemberAndUnusedKnot(draft, live.memberTypeId, o.id, ownKnotId);
            const res = resolveSingleContact(draftWithoutOld, ownContact);
            draft = res.draft;
            if (res.outcome === 'rehosted') {
                resolvedCount++;
                resolvedIds.add(o.id);
            } else if (res.outcome === 'standalone') {
                resolvedCount++;
                standaloneTrunkCount++;
                resolvedIds.add(o.id);
            } else {
                culledCount++;
                culledIds.add(o.id);
            }
            continue;
        }

        // Remove the crossing branch and its subtree first (preserving any knots
        // still referenced outside this subtree), then re-resolve the branch contact
        // and each extracted child contact highest-Z first.
        let draftWithoutTree = removeMemberAndUnusedKnot(draft, live.memberTypeId, o.id, ownKnotId);
        for (const child of extractedTree) {
            draftWithoutTree = removeMemberAndUnusedKnot(draftWithoutTree, child.memberTypeId, child.memberId, child.knotId);
        }
        draft = draftWithoutTree;

        const contactsToResolve = [
            ownContact,
            ...extractedTree
                .map((c, idx) => ({ contact: c.contact, idx }))
                .sort(
                    (a, b) =>
                        b.contact.tipPos.z - a.contact.tipPos.z
                        || a.contact.tipPos.x - b.contact.tipPos.x
                        || a.contact.tipPos.y - b.contact.tipPos.y
                        || a.idx - b.idx,
                )
                .map((entry) => entry.contact),
        ];
        for (const contact of contactsToResolve) {
            const res = resolveSingleContact(draft, contact);
            draft = res.draft;
            if (res.outcome === 'rehosted') {
                resolvedCount++;
                resolvedIds.add(contact.id);
            } else if (res.outcome === 'standalone') {
                resolvedCount++;
                standaloneTrunkCount++;
                resolvedIds.add(contact.id);
            } else {
                culledCount++;
                culledIds.add(contact.id);
            }
        }
    }

    return {
        draft: preserveOwned && !isOwnedDraft(draft) ? createOwnedDraft(draft) : draft,
        resolvedCount,
        culledCount,
        standaloneTrunkCount,
        resolvedIds,
        culledIds,
    };
}

