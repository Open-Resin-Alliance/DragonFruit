/**
 * Worker-side client for the persistent native placement session.
 *
 * One native session owns a mirror of the JS support draft plus a spatial tip
 * index and runs coarse placement batches (fan placement, root merge) inside
 * Rust. Requests and responses are UTF-8 JSON carried over the worker's sync
 * native RPC bridge; when the bridge is unavailable every call returns null so
 * the planner runs its JS path unchanged.
 */
import type * as THREE from 'three';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings } from '../Settings/state';
import { encodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import type { SupportSettings } from '../Settings/types';
import {
    getSupportTypeDescriptor,
    typeIdForCollection,
    type SupportCollectionKey,
    type SupportTypeId,
} from '../supportTypeRegistry';
import type { SupportState } from '../types';
import { callNativeSyncRpc, canUseNativeRpc } from './nativeRpcClient';
import { applySizingOverridesToSettings } from './parameterSizing';
import {
    registerEntityTips,
    unregisterEntityTips,
    type PlacedTipSpatialIndex,
} from './placedTipSpatialIndex';
import {
    draftAddEntity,
    draftAddPrimitive,
    draftMutationsSince,
    draftRemoveEntity,
    draftRemovePrimitive,
    draftReplaceEntity,
    draftReplacePrimitive,
    draftVersion,
    type DraftMutationLogEntry,
} from './supportDraft';

export const PLACEMENT_SESSION_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

type Vec3Tuple = [number, number, number];
type AnyRecord = Record<string, unknown>;

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native placement session request failed', detail);
    else console.warn('[AutoSupport] native placement session request failed');
}

// ---------------------------------------------------------------------------
// Protocol DTOs (camelCase JSON matching Rust placement_session::protocol)
// ---------------------------------------------------------------------------

export interface PlacementSessionHandle {
    id: number;
    version: number;
    cacheKey: string;
}

export interface PlacementSessionSettings {
    shaftDiameterMm: number;
    tipContactDiameterMm: number;
    tipBodyDiameterMm: number;
    tipLengthMm: number;
    tipPenetrationMm: number;
    rootsDiameterMm: number;
    rootsDiskHeightMm: number;
    rootsConeHeightMm: number;
    tipConeAngleMode: string;
    tipAdaptiveConeAngleOffsetDeg: number;
    memberHostShaftRatio: number;
    normalSynthesisMode: string;
    leafCapOrbit: boolean;
    leafRimSlackDeg: number;
    edgeSafeguards: boolean;
    gridEnabled: boolean;
    gridMinBranchAngleDeg: number;
    maxMemberAngleFromVerticalDeg: number;
    normalSampleRadiusScale?: number | null;
    normalFlatThresholdDeg?: number | null;
    normalCreaseThresholdDeg?: number | null;
    normalDeadbandScale?: number | null;
    blockedTriangleIndices: number[];
}

export interface PlacementSessionTipProfileDto {
    type?: string;
    contactDiameterMm: number;
    maxContactDiameterMm?: number;
    maxBodyDiameterMm?: number;
    maxSafePenetrationMm?: number;
    bodyDiameterMm: number;
    lengthMm: number;
    penetrationMm: number;
    diskThicknessMm?: number;
    maxStandoffMm?: number;
    standoffAngleThreshold?: number;
    sphereRadiusRatio?: number;
}

export interface PlacementSessionLeafCapAnchorDto {
    nMean: Vec3Tuple;
    baseNormal: Vec3Tuple;
    thetaSpreadRad: number;
    rimSlackRad: number;
    thetaCapRad: number;
    coneAngleLimitRad: number;
    isConcave: boolean;
    downwardTriCount: number;
    tipPos: Vec3Tuple;
}

export interface PlacementSessionContactConeDto {
    id?: string;
    pos: Vec3Tuple;
    normal: Vec3Tuple;
    surfaceNormal?: Vec3Tuple;
    capAnchor?: PlacementSessionLeafCapAnchorDto;
    diskLengthOverride?: number;
    placementSurface?: string;
    profile: PlacementSessionTipProfileDto;
    socketJointId?: string;
}

export interface PlacementSessionJointDto {
    id: string;
    pos: Vec3Tuple;
    diameter: number;
}

export interface PlacementSessionSegmentDto {
    id: string;
    diameter: number;
    bottomJoint?: PlacementSessionJointDto;
    topJoint?: PlacementSessionJointDto;
}

export interface PlacementSessionRootDto {
    id: string;
    modelId?: string;
    pos: Vec3Tuple;
    diskHeight: number;
    coneHeight: number;
    diameter?: number;
}

export interface PlacementSessionKnotDto {
    id: string;
    parentShaftId: string;
    t?: number;
    pos: Vec3Tuple;
    diameter?: number;
}

export interface PlacementSessionHostDto {
    typeId: string;
    id: string;
    modelId?: string;
    origin?: string;
    generatedBy?: string;
    rootId?: string;
    parentKnotId?: string;
    segments: PlacementSessionSegmentDto[];
    contactCone?: PlacementSessionContactConeDto;
}

export interface PlacementSessionLeafDto {
    id: string;
    modelId: string;
    origin?: string;
    generatedBy?: string;
    parentKnotId: string;
    contactCone: PlacementSessionContactConeDto;
}

export interface PlacementSessionBraceDto {
    id: string;
    modelId?: string;
    startKnotId: string;
    endKnotId: string;
    profile?: { diameter: number };
}

export interface PlacementSessionKickstandDto {
    id: string;
    modelId?: string;
    hostKnotId?: string;
    hostSegmentId?: string;
    rootId?: string;
}

export interface PlacementSessionDraft {
    roots: PlacementSessionRootDto[];
    knots: PlacementSessionKnotDto[];
    hosts: {
        trunk: PlacementSessionHostDto[];
        branch: PlacementSessionHostDto[];
        stick: PlacementSessionHostDto[];
        twig: PlacementSessionHostDto[];
    };
    leaves: PlacementSessionLeafDto[];
    braces: PlacementSessionBraceDto[];
    kickstands: PlacementSessionKickstandDto[];
}

export interface PlacementSessionSizingOverrides {
    shaftDiameterMm?: number;
    tipContactDiameterMm?: number;
    tipBodyDiameterMm?: number;
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    rootsDiameterMm?: number;
}

export interface PlacementSessionDeltaOp {
    kind: string;
    collectionKey?: string;
    id: string;
    typeId?: string;
    entity?: unknown;
    settingsOverride?: PlacementSessionSizingOverrides;
}

export interface PlacementSessionDelta {
    version: number;
    ops: PlacementSessionDeltaOp[];
}

interface PlacementSessionSyncOp {
    kind: string;
    collectionKey: string;
    id: string;
    typeId?: string;
    entity?: unknown;
}

export interface PlacementSessionAutoSettingsBand {
    shaftDiameterMm: number;
    tipContactDiameterMm: number;
    tipLengthMm: number;
    tipPenetrationMm: number;
    rootDiameterMm: number;
}

export interface PlacementSessionShaftPoint {
    hostTypeId: string;
    hostId: string;
    segmentId?: string;
    t?: number;
    pos: Vec3Tuple;
    diameter: number;
}

export interface PlacementSessionTipOptions {
    tipIndex: boolean;
    excludeEntityIds?: string[];
    excludeCandidateHostIds?: string[];
    allowColocatedBrace?: boolean;
    relaxedProtectedPacking?: boolean;
    deferTipIndexUpdate?: boolean;
    allowSupersede?: boolean;
    preResolvedTip?: boolean;
    preResolvedNormal?: Vec3Tuple;
    skipSurfaceRaycast?: boolean;
    minKnotZ?: number;
    rejectNonLeaf?: boolean;
    maxAcceptedSpanMm?: number;
}

export interface PlacementSessionFanPlaceJob {
    modelId: string;
    target: Vec3Tuple;
    tipNormal?: Vec3Tuple;
    tipDiameterMm?: number;
    shaftPoints?: PlacementSessionShaftPoint[];
    /** Native-side collector radius when `shaftPoints` is omitted. */
    shaftPoolRadiusMm?: number;
    gridHostIds: string[];
    knotIdPrefix: string;
    fanRadiusMm: number;
    gridHostFanRadiusMm: number;
    maxAngleDeg: number;
    maxAttachments: number;
    origin?: string;
    hostOrder?: 'steepest' | 'nearest';
    /** `null` means `Number.POSITIVE_INFINITY`; omit to derive reach. */
    rescueSpanOverrideMm?: number | null;
    excludeHostIds?: string[];
    excludeMemberId?: string;
    autoSettingsBand: PlacementSessionAutoSettingsBand;
    leafCapOrbit: boolean;
    leafRimSlackDeg: number;
    edgeSafeguards: boolean;
    normalSynthesisMode?: string;
    memberHostShaftRatio?: number;
    tipOptions?: PlacementSessionTipOptions;
}

export interface PlacementSessionFanPlaceResult {
    ok: boolean;
    kind?: string;
    hostTypeId?: string;
    hostId?: string;
    entityId?: string;
    distMm?: number;
    angleDeg?: number;
    reason?: string;
    nearestHostMm?: number;
    nearestSteepMm?: number;
    steepAngleDeg?: number;
}

export interface PlacementSessionFanPlaceBatchResult {
    results: PlacementSessionFanPlaceResult[];
    delta: PlacementSessionDelta;
}

export interface PlacementSessionRootMergeOptions {
    maxRootDistanceMm?: number;
    maxShaftDistanceMm?: number;
    maxAngleDeg: number;
    maxAttachments: number;
    fanRadiusMm: number;
    gridHostFanRadiusMm: number;
    gridHostIds: string[];
    preserveGridColumns?: boolean;
    preserveManual?: boolean;
    worldGridSpacingMm?: number;
    autoSettingsBand: PlacementSessionAutoSettingsBand;
    leafCapOrbit: boolean;
    leafRimSlackDeg: number;
    edgeSafeguards: boolean;
    normalSynthesisMode?: string;
    memberHostShaftRatio?: number;
    useTipIndex: boolean;
    blockedTriangleIndices?: number[];
}

export interface PlacementSessionRootMergeTimings {
    pairs: number;
    discoverMs: number;
    prefetchMs: number;
    loopMs: number;
    poolMs: number;
    passMs: number;
    dissolveMs: number;
    totalMs: number;
    collisionQueries: number;
    collisionHits: number;
}

export interface PlacementSessionRootMergeResult {
    merged: number;
    mergedTrunkIds: string[];
    refusals: Record<string, number>;
    timings?: PlacementSessionRootMergeTimings;
    delta: PlacementSessionDelta;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

interface SessionResponseBase {
    status: number;
    error?: string;
}

type RawSessionResponse = Record<string, unknown> & SessionResponseBase;

function errorDetail(response: SessionResponseBase): string {
    return response.error ?? `status ${response.status}`;
}

function sendRequest<T extends SessionResponseBase>(request: Record<string, unknown>): T | null {
    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify(request)),
            PLACEMENT_SESSION_RESPONSE_MAX_BYTES,
        );
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
    if (!bytes) {
        warnOnce('native RPC bridge returned no response');
        return null;
    }
    try {
        const decoded: unknown = JSON.parse(TEXT_DECODER.decode(bytes));
        if (!decoded || typeof decoded !== 'object'
            || !('status' in decoded)
            || typeof decoded.status !== 'number') {
            warnOnce('malformed native placement session response');
            return null;
        }
        return decoded as T;
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}

function normalizeDelta(
    raw: unknown,
    fallbackVersion: number,
): PlacementSessionDelta {
    const record = raw && typeof raw === 'object' ? raw as AnyRecord : {};
    const ops = Array.isArray(record.ops) ? record.ops as PlacementSessionDeltaOp[] : [];
    const version = typeof record.version === 'number' ? record.version : fallbackVersion;
    return { version, ops };
}

function asNumberRecord(value: unknown): Record<string, number> {
    const out: Record<string, number> = {};
    if (!value || typeof value !== 'object') return out;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (typeof entry === 'number' && Number.isFinite(entry)) out[key] = entry;
    }
    return out;
}

// ---------------------------------------------------------------------------
// Snapshot conversion
// ---------------------------------------------------------------------------

function vec3Tuple(value: unknown): Vec3Tuple {
    if (Array.isArray(value)) {
        const x = typeof value[0] === 'number' && Number.isFinite(value[0]) ? value[0] : 0;
        const y = typeof value[1] === 'number' && Number.isFinite(value[1]) ? value[1] : 0;
        const z = typeof value[2] === 'number' && Number.isFinite(value[2]) ? value[2] : 0;
        return [x, y, z];
    }
    if (value && typeof value === 'object') {
        const v = value as { x?: unknown; y?: unknown; z?: unknown };
        return [
            typeof v.x === 'number' && Number.isFinite(v.x) ? v.x : 0,
            typeof v.y === 'number' && Number.isFinite(v.y) ? v.y : 0,
            typeof v.z === 'number' && Number.isFinite(v.z) ? v.z : 0,
        ];
    }
    return [0, 0, 0];
}

function finiteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function numberOrZero(value: unknown): number {
    return finiteNumber(value) ?? 0;
}

function optionalString(target: AnyRecord, field: string, value: unknown): void {
    if (typeof value === 'string') target[field] = value;
}

function optionalNumber(target: AnyRecord, field: string, value: unknown): void {
    const number = finiteNumber(value);
    if (number !== undefined) target[field] = number;
}

function toTipProfileDto(value: unknown): PlacementSessionTipProfileDto {
    const profile = value && typeof value === 'object' ? value as AnyRecord : {};
    const dto: PlacementSessionTipProfileDto = {
        contactDiameterMm: numberOrZero(profile.contactDiameterMm),
        bodyDiameterMm: numberOrZero(profile.bodyDiameterMm),
        lengthMm: numberOrZero(profile.lengthMm),
        penetrationMm: numberOrZero(profile.penetrationMm),
    };
    optionalString(dto as unknown as AnyRecord, 'type', profile.type);
    optionalNumber(dto as unknown as AnyRecord, 'maxContactDiameterMm', profile.maxContactDiameterMm);
    optionalNumber(dto as unknown as AnyRecord, 'maxBodyDiameterMm', profile.maxBodyDiameterMm);
    optionalNumber(dto as unknown as AnyRecord, 'maxSafePenetrationMm', profile.maxSafePenetrationMm);
    optionalNumber(dto as unknown as AnyRecord, 'diskThicknessMm', profile.diskThicknessMm);
    optionalNumber(dto as unknown as AnyRecord, 'maxStandoffMm', profile.maxStandoffMm);
    optionalNumber(dto as unknown as AnyRecord, 'standoffAngleThreshold', profile.standoffAngleThreshold);
    optionalNumber(dto as unknown as AnyRecord, 'sphereRadiusRatio', profile.sphereRadiusRatio);
    return dto;
}

function toCapAnchorDto(value: unknown): PlacementSessionLeafCapAnchorDto | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const anchor = value as AnyRecord;
    return {
        nMean: vec3Tuple(anchor.nMean),
        baseNormal: vec3Tuple(anchor.baseNormal),
        thetaSpreadRad: numberOrZero(anchor.thetaSpreadRad),
        rimSlackRad: numberOrZero(anchor.rimSlackRad),
        thetaCapRad: numberOrZero(anchor.thetaCapRad),
        coneAngleLimitRad: numberOrZero(anchor.coneAngleLimitRad),
        isConcave: anchor.isConcave === true,
        downwardTriCount: numberOrZero(anchor.downwardTriCount),
        tipPos: vec3Tuple(anchor.tipPos),
    };
}

function toContactConeDto(value: unknown): PlacementSessionContactConeDto {
    const cone = value && typeof value === 'object' ? value as AnyRecord : {};
    const dto: PlacementSessionContactConeDto = {
        pos: vec3Tuple(cone.pos),
        normal: vec3Tuple(cone.normal),
        profile: toTipProfileDto(cone.profile),
    };
    optionalString(dto as unknown as AnyRecord, 'id', cone.id);
    if (cone.surfaceNormal !== undefined) dto.surfaceNormal = vec3Tuple(cone.surfaceNormal);
    const capAnchor = toCapAnchorDto(cone.capAnchor);
    if (capAnchor) dto.capAnchor = capAnchor;
    optionalNumber(dto as unknown as AnyRecord, 'diskLengthOverride', cone.diskLengthOverride);
    optionalString(dto as unknown as AnyRecord, 'placementSurface', cone.placementSurface);
    optionalString(dto as unknown as AnyRecord, 'socketJointId', cone.socketJointId);
    return dto;
}

function toJointDto(value: unknown): PlacementSessionJointDto {
    const joint = value && typeof value === 'object' ? value as AnyRecord : {};
    return {
        id: typeof joint.id === 'string' ? joint.id : '',
        pos: vec3Tuple(joint.pos),
        diameter: numberOrZero(joint.diameter),
    };
}

function toSegmentDto(value: unknown): PlacementSessionSegmentDto {
    const segment = value && typeof value === 'object' ? value as AnyRecord : {};
    const dto: PlacementSessionSegmentDto = {
        id: typeof segment.id === 'string' ? segment.id : '',
        diameter: numberOrZero(segment.diameter),
    };
    if (segment.bottomJoint) dto.bottomJoint = toJointDto(segment.bottomJoint);
    if (segment.topJoint) dto.topJoint = toJointDto(segment.topJoint);
    return dto;
}

function toHostDto(typeId: string, value: Record<string, unknown>): PlacementSessionHostDto {
    const dto: PlacementSessionHostDto = {
        typeId,
        id: typeof value.id === 'string' ? value.id : '',
        segments: Array.isArray(value.segments)
            ? value.segments.map(toSegmentDto)
            : [],
    };
    optionalString(dto as unknown as AnyRecord, 'modelId', value.modelId);
    optionalString(dto as unknown as AnyRecord, 'origin', value.origin);
    optionalString(dto as unknown as AnyRecord, 'generatedBy', value.generatedBy);
    optionalString(dto as unknown as AnyRecord, 'rootId', value.rootId);
    optionalString(dto as unknown as AnyRecord, 'parentKnotId', value.parentKnotId);
    if (value.contactCone) dto.contactCone = toContactConeDto(value.contactCone);
    return dto;
}

function toRootDto(value: Record<string, unknown>): PlacementSessionRootDto {
    const transform = value.transform && typeof value.transform === 'object'
        ? value.transform as AnyRecord
        : {};
    const dto: PlacementSessionRootDto = {
        id: typeof value.id === 'string' ? value.id : '',
        pos: vec3Tuple(transform.pos),
        diskHeight: numberOrZero(value.diskHeight),
        coneHeight: numberOrZero(value.coneHeight),
    };
    optionalString(dto as unknown as AnyRecord, 'modelId', value.modelId);
    optionalNumber(dto as unknown as AnyRecord, 'diameter', value.diameter);
    return dto;
}

function toKnotDto(value: Record<string, unknown>): PlacementSessionKnotDto {
    const dto: PlacementSessionKnotDto = {
        id: typeof value.id === 'string' ? value.id : '',
        parentShaftId: typeof value.parentShaftId === 'string' ? value.parentShaftId : '',
        pos: vec3Tuple(value.pos),
    };
    optionalNumber(dto as unknown as AnyRecord, 't', value.t);
    optionalNumber(dto as unknown as AnyRecord, 'diameter', value.diameter);
    return dto;
}

function toLeafDto(value: Record<string, unknown>): PlacementSessionLeafDto {
    const dto: PlacementSessionLeafDto = {
        id: typeof value.id === 'string' ? value.id : '',
        modelId: typeof value.modelId === 'string' ? value.modelId : '',
        parentKnotId: typeof value.parentKnotId === 'string' ? value.parentKnotId : '',
        contactCone: toContactConeDto(value.contactCone),
    };
    optionalString(dto as unknown as AnyRecord, 'origin', value.origin);
    optionalString(dto as unknown as AnyRecord, 'generatedBy', value.generatedBy);
    return dto;
}

function toBraceDto(value: Record<string, unknown>): PlacementSessionBraceDto {
    const dto: PlacementSessionBraceDto = {
        id: typeof value.id === 'string' ? value.id : '',
        startKnotId: typeof value.startKnotId === 'string' ? value.startKnotId : '',
        endKnotId: typeof value.endKnotId === 'string' ? value.endKnotId : '',
    };
    optionalString(dto as unknown as AnyRecord, 'modelId', value.modelId);
    const profile = value.profile && typeof value.profile === 'object'
        ? value.profile as AnyRecord
        : null;
    if (profile) {
        const diameter = finiteNumber(profile.diameter);
        if (diameter !== undefined) dto.profile = { diameter };
    }
    return dto;
}

function toKickstandDto(value: Record<string, unknown>): PlacementSessionKickstandDto {
    const dto: PlacementSessionKickstandDto = {
        id: typeof value.id === 'string' ? value.id : '',
    };
    optionalString(dto as unknown as AnyRecord, 'modelId', value.modelId);
    optionalString(dto as unknown as AnyRecord, 'hostKnotId', value.hostKnotId);
    optionalString(dto as unknown as AnyRecord, 'hostSegmentId', value.hostSegmentId);
    optionalString(dto as unknown as AnyRecord, 'rootId', value.rootId);
    return dto;
}

function collectionValues(state: SupportState, collectionKey: string): Record<string, unknown>[] {
    const collections = state as unknown as Record<string, Record<string, unknown> | undefined>;
    const collection = collections[collectionKey];
    if (!collection || typeof collection !== 'object') return [];
    return Object.values(collection).filter((value): value is Record<string, unknown> =>
        Boolean(value) && typeof value === 'object');
}

/**
 * Derive the native draft mirror from the JS `SupportState`: only fields the
 * native kernels read, with vectors as `[x, y, z]` tuples.
 */
export function buildDraftSnapshotDto(
    state: SupportState,
    modelId: string,
    settings?: PlacementSessionSettings,
): PlacementSessionDraft {
    // The mirror holds every model's entities; the session filters per op.
    void modelId;
    void settings;
    const collectionKey = (typeId: SupportTypeId): string =>
        getSupportTypeDescriptor(typeId).location.key;

    const roots = collectionValues(state, 'roots').map(toRootDto);
    const knots = collectionValues(state, 'knots').map(toKnotDto);
    const hostDtos = (typeId: SupportTypeId): PlacementSessionHostDto[] =>
        collectionValues(state, collectionKey(typeId)).map((entity) => toHostDto(typeId, entity));

    return {
        roots,
        knots,
        hosts: {
            trunk: hostDtos('trunk'),
            branch: hostDtos('branch'),
            stick: hostDtos('stick'),
            twig: hostDtos('twig'),
        },
        leaves: collectionValues(state, collectionKey('leaf')).map(toLeafDto),
        braces: collectionValues(state, collectionKey('brace')).map(toBraceDto),
        kickstands: collectionValues(state, collectionKey('kickstand')).map(toKickstandDto),
    };
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

/**
 * True when the worker can reach the native placement session and this mesh
 * has a native precomputed geometry cache carrying a query context key.
 */
export function isNativePlacementSessionAvailable(mesh: THREE.Mesh | undefined): boolean {
    if (!canUseNativeRpc() || !mesh) return false;
    try {
        return Boolean(getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey);
    } catch {
        return false;
    }
}

export interface CreateNativePlacementSessionInput {
    cacheKey: string;
    modelId: string;
    settings: PlacementSessionSettings;
    gridHostIds: Iterable<string>;
    draft: PlacementSessionDraft;
    version: number;
}

export function createNativePlacementSession(
    input: CreateNativePlacementSessionInput,
): PlacementSessionHandle | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'create',
        cacheKey: input.cacheKey,
        modelId: input.modelId,
        settings: input.settings,
        gridHostIds: [...input.gridHostIds],
        draft: input.draft,
        version: input.version,
    });
    if (!response) return null;
    if (response.status !== 0) {
        warnOnce(errorDetail(response));
        return null;
    }
    const sessionId = finiteNumber(response.sessionId);
    if (sessionId === undefined) {
        warnOnce('create response missing sessionId');
        return null;
    }
    return {
        id: sessionId,
        version: finiteNumber(response.version) ?? input.version,
        cacheKey: input.cacheKey,
    };
}

export function destroyNativePlacementSession(handle: PlacementSessionHandle | null | undefined): void {
    if (!handle) return;
    const response = sendRequest<RawSessionResponse>({
        op: 'destroy',
        sessionId: handle.id,
    });
    // A missing session is already destroyed; only surface a real failure.
    if (response && response.status !== 0 && response.status !== 1) {
        warnOnce(errorDetail(response));
    }
}

function resetNativePlacementDraft(
    handle: PlacementSessionHandle,
    state: SupportState,
    settings: PlacementSessionSettings,
    modelId: string,
    version: number,
): boolean {
    const response = sendRequest<RawSessionResponse>({
        op: 'reset_draft',
        sessionId: handle.id,
        draft: buildDraftSnapshotDto(state, modelId, settings),
        version,
    });
    if (!response || response.status !== 0) {
        if (response) warnOnce(errorDetail(response));
        destroyNativePlacementSession(handle);
        return false;
    }
    handle.version = finiteNumber(response.version) ?? version;
    return true;
}

type MappedDraftMutation =
    | { ok: true; ops: PlacementSessionSyncOp[] }
    | { ok: false };

function mapDraftMutations(
    state: SupportState,
    mutations: readonly DraftMutationLogEntry[],
): MappedDraftMutation {
    const collections = state as unknown as Record<string, Record<string, unknown> | undefined>;
    const skippedAdds = new Set<string>();
    const ops: PlacementSessionSyncOp[] = [];
    const keyOf = (collectionKey: string, id: string): string => `${collectionKey}:${id}`;

    for (const mutation of mutations) {
        if (mutation.kind === 'invalidate') return { ok: false };
        const collectionKey = mutation.collectionKey;
        const id = mutation.id;
        const collection = collections[collectionKey] ?? {};
        const existing = collection[id];
        const key = keyOf(collectionKey, id);

        switch (mutation.kind) {
            case 'addEntity':
            case 'replaceEntity': {
                const typeId = typeIdForCollection(collectionKey as SupportCollectionKey);
                if (existing === undefined) {
                    // An added-then-removed entity never reaches the native draft;
                    // skip both its add and the later remove.
                    if (mutation.kind === 'addEntity') skippedAdds.add(key);
                    continue;
                }
                ops.push({
                    kind: mutation.kind,
                    collectionKey,
                    id,
                    typeId,
                    entity: existing,
                });
                break;
            }
            case 'removeEntity': {
                if (skippedAdds.has(key)) continue;
                const typeId = typeIdForCollection(collectionKey as SupportCollectionKey);
                ops.push({ kind: 'removeEntity', collectionKey, id, typeId });
                break;
            }
            case 'addPrimitive':
            case 'replacePrimitive': {
                if (existing === undefined) {
                    if (mutation.kind === 'addPrimitive') skippedAdds.add(key);
                    continue;
                }
                ops.push({
                    kind: mutation.kind,
                    collectionKey,
                    id,
                    entity: existing,
                });
                break;
            }
            case 'removePrimitive': {
                if (skippedAdds.has(key)) continue;
                ops.push({ kind: 'removePrimitive', collectionKey, id });
                break;
            }
            default:
                return { ok: false };
        }
    }
    return { ok: true, ops };
}

/**
 * Bring the native draft mirror up to `state` (its current `draftVersion`).
 * Uses the owned draft's sequential mutation log when possible; any gap falls
 * back to a full `reset_draft` snapshot. A version mismatch (`status: 1`)
 * resets once before failing.
 */
export function syncNativePlacementDraft(
    handle: PlacementSessionHandle,
    state: SupportState,
    settings: PlacementSessionSettings,
    modelId: string,
): boolean {
    const toVersion = draftVersion(state);
    const mutations = draftMutationsSince(state, handle.version);
    if (mutations === null) {
        return resetNativePlacementDraft(handle, state, settings, modelId, toVersion);
    }
    if (mutations.length === 0) {
        if (handle.version === toVersion) return true;
        return resetNativePlacementDraft(handle, state, settings, modelId, toVersion);
    }
    const mapped = mapDraftMutations(state, mutations);
    if (!mapped.ok) {
        return resetNativePlacementDraft(handle, state, settings, modelId, toVersion);
    }
    const response = sendRequest<RawSessionResponse>({
        op: 'sync',
        sessionId: handle.id,
        fromVersion: handle.version,
        toVersion,
        ops: mapped.ops,
    });
    if (!response) return false;
    if (response.status === 0) {
        handle.version = finiteNumber(response.version) ?? toVersion;
        return true;
    }
    if (response.status === 1) {
        return resetNativePlacementDraft(handle, state, settings, modelId, toVersion);
    }
    warnOnce(errorDetail(response));
    return false;
}

// ---------------------------------------------------------------------------
// Native ops
// ---------------------------------------------------------------------------

export function nativeFanPlaceBatch(
    handle: PlacementSessionHandle,
    jobs: readonly PlacementSessionFanPlaceJob[],
    options?: { stopOnFailure?: boolean },
): PlacementSessionFanPlaceBatchResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'fan_place_batch',
        sessionId: handle.id,
        jobs,
        ...(options?.stopOnFailure ? { stopOnFailure: true } : {}),
    });
    if (!response) return null;
    if (response.status !== 0) {
        warnOnce(errorDetail(response));
        return null;
    }
    const version = finiteNumber(response.version) ?? handle.version;
    handle.version = version;
    if (!Array.isArray(response.results)) {
        warnOnce('fan_place_batch response missing results');
        return null;
    }
    return {
        results: response.results as PlacementSessionFanPlaceResult[],
        delta: normalizeDelta(response.delta, version),
    };
}

export function nativeRootMerge(
    handle: PlacementSessionHandle,
    options: PlacementSessionRootMergeOptions,
): PlacementSessionRootMergeResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'root_merge',
        sessionId: handle.id,
        options,
    });
    if (!response) return null;
    if (response.status !== 0) {
        warnOnce(errorDetail(response));
        return null;
    }
    const version = finiteNumber(response.version) ?? handle.version;
    handle.version = version;
    const rawTimings = response.timings;
    const timings = rawTimings && typeof rawTimings === 'object'
        ? {
            pairs: finiteNumber((rawTimings as AnyRecord).pairs) ?? 0,
            discoverMs: finiteNumber((rawTimings as AnyRecord).discoverMs) ?? 0,
            prefetchMs: finiteNumber((rawTimings as AnyRecord).prefetchMs) ?? 0,
            loopMs: finiteNumber((rawTimings as AnyRecord).loopMs) ?? 0,
            poolMs: finiteNumber((rawTimings as AnyRecord).poolMs) ?? 0,
            passMs: finiteNumber((rawTimings as AnyRecord).passMs) ?? 0,
            dissolveMs: finiteNumber((rawTimings as AnyRecord).dissolveMs) ?? 0,
            totalMs: finiteNumber((rawTimings as AnyRecord).totalMs) ?? 0,
            collisionQueries: finiteNumber((rawTimings as AnyRecord).collisionQueries) ?? 0,
            collisionHits: finiteNumber((rawTimings as AnyRecord).collisionHits) ?? 0,
        }
        : undefined;
    return {
        merged: finiteNumber(response.merged) ?? 0,
        mergedTrunkIds: Array.isArray(response.mergedTrunkIds)
            ? response.mergedTrunkIds.filter((id): id is string => typeof id === 'string')
            : [],
        refusals: asNumberRecord(response.refusals),
        ...(timings ? { timings } : {}),
        delta: normalizeDelta(response.delta, version),
    };
}

// ---------------------------------------------------------------------------
// Applying native deltas to the JS owned draft
// ---------------------------------------------------------------------------

function primitiveKeyOf(op: PlacementSessionDeltaOp): 'roots' | 'knots' {
    if (op.collectionKey === 'roots' || op.collectionKey === 'knots') return op.collectionKey;
    throw new Error(`placement delta primitive op has invalid collectionKey '${String(op.collectionKey)}'`);
}

function primitiveEntityOf(op: PlacementSessionDeltaOp): { id: string } {
    if (op.entity && typeof op.entity === 'object') {
        const entity = op.entity as Record<string, unknown>;
        if (typeof entity.id === 'string') return entity as { id: string };
    }
    throw new Error(`placement delta primitive op '${op.kind}' for ${op.id} is missing entity`);
}

function entityOf(op: PlacementSessionDeltaOp): Record<string, unknown> & { id: string } {
    if (op.entity && typeof op.entity === 'object') {
        const entity = op.entity as Record<string, unknown>;
        if (typeof entity.id === 'string') return { ...entity, id: entity.id };
    }
    throw new Error(`placement delta entity op '${op.kind}' for ${op.id} is missing entity`);
}

function entityTypeIdOf(op: PlacementSessionDeltaOp): SupportTypeId {
    if (!op.typeId) {
        throw new Error(`placement delta entity op '${op.kind}' for ${op.id} is missing typeId`);
    }
    return op.typeId as SupportTypeId;
}

/**
 * Apply one native delta to the JS owned draft and keep the JS tip index in
 * lockstep. Each delta op maps to exactly one draft mutation (and one version
 * bump), matching the native session's version counter.
 */
export interface ResolveNormalQueryDto {
    target: Vec3Tuple;
    normalSynthesisMode: string;
    contactRadiusMm: number;
    extractCap?: boolean;
    leafRimSlackDeg?: number;
    anchorAtRadiusZero?: boolean;
}

export interface ResolvedNormalDto {
    point: Vec3Tuple | { x: number; y: number; z: number };
    normal: Vec3Tuple | { x: number; y: number; z: number };
    hit: boolean;
    rawNormal?: Vec3Tuple | { x: number; y: number; z: number };
    synthesisRegime?: string;
    capAnchor?: {
        nMean: Vec3Tuple | { x: number; y: number; z: number };
        baseNormal: Vec3Tuple | { x: number; y: number; z: number };
        thetaSpreadRad: number;
        rimSlackRad: number;
        thetaCapRad: number;
        coneAngleLimitRad: number;
        isConcave: boolean;
        downwardTriCount: number;
        tipPos: Vec3Tuple | { x: number; y: number; z: number };
    };
    faceIndex?: number;
}

/**
 * Resolve a batch of placement surface normals in parallel in Rust via Rayon.
 * Returns `null` when the native placement session is unavailable or the batch
 * is too small to amortize the sync Worker→Rust RPC round trip.
 */
export function resolveNativeSurfaceNormalsBatch(
    mesh: THREE.Mesh | undefined,
    settings: PlacementSessionSettings,
    queries: readonly ResolveNormalQueryDto[],
): ResolvedNormalDto[] | null {
    if (queries.length < 8 || !isNativePlacementSessionAvailable(mesh) || !mesh) {
        return null;
    }
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'resolve_normals_batch',
        cacheKey,
        settings,
        queries,
    });
    if (!response || response.status !== 0 || !Array.isArray(response.results)) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return response.results as ResolvedNormalDto[];
}

export function applyPlacementDelta(
    draft: SupportState,
    delta: PlacementSessionDelta | null | undefined,
    tipIndex: PlacedTipSpatialIndex | null | undefined,
    defaultTipDiameterMm: number,
    settings?: SupportSettings,
): SupportState {
    if (!delta || !Array.isArray(delta.ops) || delta.ops.length === 0) return draft;
    let next = draft;

    for (const op of delta.ops) {
        switch (op.kind) {
            case 'addEntity':
            case 'replaceEntity': {
                const typeId = entityTypeIdOf(op);
                let entity = entityOf(op);
                if (op.settingsOverride) {
                    const baseSettings = settings ?? getSettings();
                    entity = {
                        ...entity,
                        settingsCodeHex: encodeSupportSettingsHex(
                            applySizingOverridesToSettings(baseSettings, op.settingsOverride),
                        ),
                    };
                }
                next = op.kind === 'addEntity'
                    ? draftAddEntity(next, typeId, entity)
                    : draftReplaceEntity(next, typeId, entity);
                if (tipIndex) {
                    unregisterEntityTips(tipIndex, op.id);
                    registerEntityTips(tipIndex, typeId, entity, defaultTipDiameterMm);
                }
                break;
            }
            case 'removeEntity': {
                const typeId = entityTypeIdOf(op);
                next = draftRemoveEntity(next, typeId, op.id);
                if (tipIndex) unregisterEntityTips(tipIndex, op.id);
                break;
            }
            case 'addPrimitive': {
                next = draftAddPrimitive(next, primitiveKeyOf(op), primitiveEntityOf(op));
                break;
            }
            case 'replacePrimitive': {
                next = draftReplacePrimitive(next, primitiveKeyOf(op), primitiveEntityOf(op));
                break;
            }
            case 'removePrimitive': {
                next = draftRemovePrimitive(next, primitiveKeyOf(op), op.id);
                break;
            }
            default:
                throw new Error(`unsupported placement delta op '${op.kind}'`);
        }
    }
    return next;
}
