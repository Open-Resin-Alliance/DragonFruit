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
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings } from '../Settings/state';
import { encodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import type { SupportSettings } from '../Settings/types';
import type { SupportTipProfile } from '../SupportPrimitives/ContactCone/types';
import {
    getSupportTypeDescriptor,
    typeIdForCollection,
    type SupportCollectionKey,
    type SupportTypeId,
} from '../supportTypeRegistry';
import type { SupportState } from '../types';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type { AutoSupportSettings, ResolvedIslandPlacementPolicy } from './settings';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';
import { applySizingOverridesToSettings } from './parameterSizing';
import {
    registerEntityTips,
    unregisterEntityTips,
    type PlacedTipSpatialIndex,
} from './placedTipSpatialIndex';
import {
    createOwnedDraft,
    draftAddEntity,
    draftAddPrimitive,
    draftMutationsSince,
    draftRemoveEntity,
    draftRemovePrimitive,
    draftReplaceEntity,
    draftReplacePrimitive,
    draftVersion,
    isOwnedDraft,
    sealOwnedDraft,
    type DraftMutationLogEntry,
} from './supportDraft';

export const PLACEMENT_SESSION_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';

/**
 * Per-item native ops that cross the sync RPC once per candidate or contact.
 * On desktop each call is a WebView2 round trip, so when the transport
 * disables single-item ops these fall back to JS while batch/coarse session
 * operations stay native.
 */
const SINGLE_ITEM_SESSION_OPS: Record<string, true> = {
    check_trunk_blocked: true,
    check_grid_trunk_collision: true,
    generate_contact_perturbations: true,
    check_contact_blocked: true,
    check_unresolved_tip: true,
    compute_thin_wall_probe: true,
    build_branch: true,
    extract_leaf_cap_anchor: true,
    select_grid_attachment: true,
    try_build_grid_leaf: true,
    build_leaf: true,
    check_surface_contact: true,
    check_cone_frustum: true,
    build_trunk: true,
};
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
    type?: string;
    controlPoint1?: Vec3Tuple;
    controlPoint2?: Vec3Tuple;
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
    generatedBy?: string;
    startKnotId: string;
    endKnotId: string;
    profile?: { diameter: number };
    debugSection?: string;
}

export interface PlacementSessionKickstandDto {
    id: string;
    typeId?: string;
    modelId?: string;
    generatedBy?: string;
    hostId?: string;
    hostKnotId?: string;
    hostSegmentId?: string;
    rootId?: string;
    segments?: PlacementSessionSegmentDto[];
    hostMinT?: number;
    profile?: {
        bodyDiameterMm: number;
        terminalStartDiameterMm: number;
        terminalEndDiameterMm: number;
    };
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
    validateLeafFrustum?: boolean;
}

export interface PlacementSessionFanPlaceJob {
    modelId: string;
    target: Vec3Tuple;
    /** When set, later jobs sharing the same groupKey skip once one succeeds. */
    groupKey?: string;
    tipNormal?: Vec3Tuple;
    tipDiameterMm?: number;
    shaftPoints?: PlacementSessionShaftPoint[];
    /** Native-side collector radius when `shaftPoints` is omitted. */
    shaftPoolRadiusMm?: number;
    /** Try this single trunk host first in native code before falling back. */
    preferredHostId?: string;
    /** Optional native-side local pool radius to retry when `preferredHostId` misses. */
    fallbackShaftPoolRadiusMm?: number;
    /** Include branch shaft samples alongside trunks when collecting native pools. */
    includeBranches?: boolean;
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

export interface PlacementSessionRehostOptions {
    preserveManual: boolean;
    rehostRadiusMm: number;
    minSpanToConsiderMm?: number;
    minSpanReductionMm?: number;
    maxAngleDeg: number;
    maxAttachments: number;
    gridHostIds: string[];
    autoSettingsBand: PlacementSessionAutoSettingsBand;
    leafCapOrbit: boolean;
    leafRimSlackDeg: number;
    edgeSafeguards: boolean;
    normalSynthesisMode?: string;
    memberHostShaftRatio?: number;
    useTipIndex: boolean;
}

export interface PlacementSessionRehostResult {
    rehostedCount: number;
    replacements: Array<{ oldId: string; newKind: string; newId: string }>;
    delta: PlacementSessionDelta;
}

export interface PlacementSessionCrossOrphanInput {
    id: string;
    kind: string;
    reason: string;
    hostId?: string;
    knotId?: string;
}

export interface PlacementSessionCrossOrphanContact {
    id: string;
    kind: string;
    tipPos: Vec3Tuple | { x: number; y: number; z: number };
    tipNormal?: Vec3Tuple | { x: number; y: number; z: number };
    origin?: string;
    tipDiameterMm?: number;
    hostId?: string;
    knotId?: string;
}

export interface PlacementSessionResolveCrossOrphansOptions {
    orphans: PlacementSessionCrossOrphanInput[];
    preserveManual: boolean;
    crossRehostRadiusMm: number;
    crossMaxAngleDeg: number;
    maxAttachments: number;
    gridHostIds: string[];
    autoSettingsBand: PlacementSessionAutoSettingsBand;
    leafCapOrbit: boolean;
    leafRimSlackDeg: number;
    edgeSafeguards: boolean;
    normalSynthesisMode?: string;
    memberHostShaftRatio?: number;
    useTipIndex: boolean;
}

export interface PlacementSessionResolveCrossOrphansResult {
    resolved: Array<{
        oldId: string;
        newKind: string;
        newId: string;
        contact: PlacementSessionCrossOrphanContact;
    }>;
    needStandalone: PlacementSessionCrossOrphanContact[];
    delta: PlacementSessionDelta;
}

export interface PlacementSessionConsolidateCandidate {
    hostId: string;
    hostTypeId: string;
    originKind: string;
    hostConRadiusMm: number;
    hostMaxChunk: number;
    consolidatedOrigin: string;
}

export interface PlacementSessionConsolidateOptions {
    candidates: PlacementSessionConsolidateCandidate[];
    conFanRadiusMm: number;
    conFanMaxAngleDeg: number;
    gridHostIds: string[];
    autoSettingsBand: PlacementSessionAutoSettingsBand;
    leafCapOrbit: boolean;
    leafRimSlackDeg: number;
    edgeSafeguards: boolean;
    normalSynthesisMode?: string;
    memberHostShaftRatio?: number;
    useTipIndex: boolean;
    maxPasses?: number;
}

export interface PlacementSessionConsolidateResult {
    converted: Array<{
        hostId: string;
        hostTypeId: string;
        originKind: string;
        newKind: string;
        newId: string;
    }>;
    failed: Array<{
        hostId: string;
        hostTypeId: string;
        originKind: string;
        consolidatedOrigin: string;
        reason: string;
    }>;
    refusals: Record<string, number>;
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
    if (!isSingleItemNativeRpcEnabled()
        && typeof request.op === 'string'
        && SINGLE_ITEM_SESSION_OPS[request.op] === true) {
        return null;
    }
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
    if (typeof segment.type === 'string' && segment.type !== 'straight') dto.type = segment.type;
    if (segment.controlPoint1 !== undefined) dto.controlPoint1 = vec3Tuple(segment.controlPoint1);
    if (segment.controlPoint2 !== undefined) dto.controlPoint2 = vec3Tuple(segment.controlPoint2);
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
    optionalString(dto as unknown as AnyRecord, 'generatedBy', value.generatedBy);
    const profile = value.profile && typeof value.profile === 'object'
        ? value.profile as AnyRecord
        : null;
    if (profile) {
        const diameter = finiteNumber(profile.diameter);
        if (diameter !== undefined) dto.profile = { diameter };
    }
    optionalString(dto as unknown as AnyRecord, 'debugSection', value.debugSection);
    return dto;
}

function toKickstandDto(value: Record<string, unknown>): PlacementSessionKickstandDto {
    const dto: PlacementSessionKickstandDto = {
        id: typeof value.id === 'string' ? value.id : '',
    };
    optionalString(dto as unknown as AnyRecord, 'typeId', value.typeId);
    optionalString(dto as unknown as AnyRecord, 'modelId', value.modelId);
    optionalString(dto as unknown as AnyRecord, 'generatedBy', value.generatedBy);
    optionalString(dto as unknown as AnyRecord, 'hostId', value.hostId);
    optionalString(dto as unknown as AnyRecord, 'hostKnotId', value.hostKnotId);
    optionalString(dto as unknown as AnyRecord, 'hostSegmentId', value.hostSegmentId);
    optionalString(dto as unknown as AnyRecord, 'rootId', value.rootId);
    optionalNumber(dto as unknown as AnyRecord, 'hostMinT', value.hostMinT);
    if (Array.isArray(value.segments)) dto.segments = value.segments.map(toSegmentDto);
    if (value.profile && typeof value.profile === 'object') {
        const profile = value.profile as AnyRecord;
        dto.profile = {
            bodyDiameterMm: finiteNumber(profile.bodyDiameterMm) ?? 0,
            terminalStartDiameterMm: finiteNumber(profile.terminalStartDiameterMm) ?? 0,
            terminalEndDiameterMm: finiteNumber(profile.terminalEndDiameterMm) ?? 0,
        };
    }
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
    options?: { omitBraces?: boolean },
): PlacementSessionDraft {
    // The mirror holds every model's entities; the session filters per op.
    void modelId;
    void settings;
    const collectionKey = (typeId: SupportTypeId): string =>
        getSupportTypeDescriptor(typeId).location.key;

    const roots = collectionValues(state, 'roots').map(toRootDto);
    const hostDtos = (typeId: SupportTypeId): PlacementSessionHostDto[] =>
        collectionValues(state, collectionKey(typeId)).map((entity) => toHostDto(typeId, entity));
    const branchDtos = hostDtos('branch');
    const leafDtos = collectionValues(state, collectionKey('leaf')).map(toLeafDto);
    const omitBraces = options?.omitBraces === true;
    let knots = collectionValues(state, 'knots').map(toKnotDto);
    if (omitBraces) {
        const usedKnotIds = new Set<string>();
        for (const leaf of leafDtos) {
            if (leaf.parentKnotId) usedKnotIds.add(leaf.parentKnotId);
        }
        for (const branch of branchDtos) {
            if (branch.parentKnotId) usedKnotIds.add(branch.parentKnotId);
        }
        knots = knots.filter((knot) => usedKnotIds.has(knot.id));
    }

    return {
        roots,
        knots,
        hosts: {
            trunk: hostDtos('trunk'),
            branch: branchDtos,
            stick: hostDtos('stick'),
            twig: hostDtos('twig'),
        },
        leaves: leafDtos,
        braces: omitBraces ? [] : collectionValues(state, collectionKey('brace')).map(toBraceDto),
        kickstands: omitBraces ? [] : collectionValues(state, collectionKey('kickstand')).map(toKickstandDto),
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
        // Stumps are not part of the native draft mirror. Skip their
        // no-op mutation entries while still advancing the session to the
        // draft's final version below.
        if (collectionKey === 'stumps') continue;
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
    if (handle.version === toVersion) return true;
    const mutations = draftMutationsSince(state, handle.version);
    if (mutations === null) {
        return resetNativePlacementDraft(handle, state, settings, modelId, toVersion);
    }
    const mapped = mapDraftMutations(state, mutations);
    if (!mapped.ok) {
        return resetNativePlacementDraft(handle, state, settings, modelId, toVersion);
    }
    // No-op mutations (skipped stumps, transient add+remove pairs) still send
    // an empty sync so the session version advances in lockstep without a
    // full reset_draft snapshot.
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

export function nativeRehostLongLeaves(
    handle: PlacementSessionHandle,
    options: PlacementSessionRehostOptions,
): PlacementSessionRehostResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'rehost_long_leaves',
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
    return {
        rehostedCount: finiteNumber(response.rehostedCount) ?? 0,
        replacements: Array.isArray(response.replacements)
            ? response.replacements as PlacementSessionRehostResult['replacements']
            : [],
        delta: normalizeDelta(response.delta, version),
    };
}

export function nativeResolveCrossOrphans(
    handle: PlacementSessionHandle,
    options: PlacementSessionResolveCrossOrphansOptions,
): PlacementSessionResolveCrossOrphansResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'resolve_cross_orphans',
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
    return {
        resolved: Array.isArray(response.resolved)
            ? response.resolved as PlacementSessionResolveCrossOrphansResult['resolved']
            : [],
        needStandalone: Array.isArray(response.needStandalone)
            ? response.needStandalone as PlacementSessionCrossOrphanContact[]
            : [],
        delta: normalizeDelta(response.delta, version),
    };
}

export function nativeConsolidateTrunks(
    handle: PlacementSessionHandle,
    options: PlacementSessionConsolidateOptions,
): PlacementSessionConsolidateResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'consolidate_trunks',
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
    return {
        converted: Array.isArray(response.converted)
            ? response.converted as PlacementSessionConsolidateResult['converted']
            : [],
        failed: Array.isArray(response.failed)
            ? response.failed as PlacementSessionConsolidateResult['failed']
            : [],
        refusals: asNumberRecord(response.refusals),
        delta: normalizeDelta(response.delta, version),
    };
}

export interface PlacementSessionStressBraceRequest {
    aEntityId: string;
    bEntityId?: string;
    atZMm: number;
    near?: Vec3Tuple | { x: number; y: number; z: number };
    maxSpanMm?: number;
}

export interface PlacementSessionStressBraceOptions {
    requests: readonly PlacementSessionStressBraceRequest[];
    braceDiameterMm: number;
    maxBraceLengthMm: number;
    allowedModelIds?: Iterable<string>;
    braceMaxZ?: number;
}

export interface PlacementSessionStressBraceReasons {
    noEndpoints?: number;
    noHost?: number;
    noLegalLink?: number;
    duplicate?: number;
    blocked?: number;
}

export interface PlacementSessionStressBraceResult {
    added: number;
    skipped: number;
    changed: boolean;
    reasons: PlacementSessionStressBraceReasons;
    bracedEntityIds: string[];
    delta: PlacementSessionDelta;
}

export interface PlacementSessionAutoBracingSettings {
    braceDiameterMm: number;
    initialPattern: string;
    initialDistanceMm: number;
    repeatingPattern: string;
    patternIntervalMm: number;
    seedSpacingMm: number;
    seedJitterMm: number;
    maxBraceLengthMm: number;
    removeExistingBracing?: boolean;
}

export interface PlacementSessionAutoBracingOptions {
    modelId?: string;
    grid?: { enabled: boolean; spacingMm: number };
    braceMaxZ?: number;
    rootDiameterMm?: number;
    rootDiskHeightMm?: number;
    rootConeHeightMm?: number;
}

export interface PlacementSessionAutoBraceResult {
    generatedBraceCount: number;
    removedBraceCount: number;
    skippedSupportCount: number;
    changed: boolean;
    status: 'no-eligible-supports' | 'complete';
    delta: PlacementSessionDelta;
}

export function nativeBuildAutoBracedSnapshot(
    handle: PlacementSessionHandle,
    settings: PlacementSessionAutoBracingSettings,
    options?: PlacementSessionAutoBracingOptions,
): PlacementSessionAutoBraceResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'build_auto_braced_snapshot',
        sessionId: handle.id,
        settings: {
            braceDiameterMm: settings.braceDiameterMm,
            initialPattern: settings.initialPattern,
            initialDistanceMm: settings.initialDistanceMm,
            repeatingPattern: settings.repeatingPattern,
            patternIntervalMm: settings.patternIntervalMm,
            seedSpacingMm: settings.seedSpacingMm,
            seedJitterMm: settings.seedJitterMm,
            maxBraceLengthMm: settings.maxBraceLengthMm,
            removeExistingBracing: settings.removeExistingBracing !== false,
        },
        ...(options ? {
            options: {
                ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
                ...(options.grid !== undefined ? { grid: options.grid } : {}),
                ...(options.braceMaxZ !== undefined ? { braceMaxZ: options.braceMaxZ } : {}),
                ...(options.rootDiameterMm !== undefined ? { rootDiameterMm: options.rootDiameterMm } : {}),
                ...(options.rootDiskHeightMm !== undefined ? { rootDiskHeightMm: options.rootDiskHeightMm } : {}),
                ...(options.rootConeHeightMm !== undefined ? { rootConeHeightMm: options.rootConeHeightMm } : {}),
            },
        } : {}),
    });
    if (!response) return null;
    if (response.status !== 0) {
        warnOnce(errorDetail(response));
        return null;
    }
    const version = finiteNumber(response.version) ?? handle.version;
    handle.version = version;
    return {
        generatedBraceCount: finiteNumber(response.generatedBraceCount) ?? 0,
        removedBraceCount: finiteNumber(response.removedBraceCount) ?? 0,
        skippedSupportCount: finiteNumber(response.skippedSupportCount) ?? 0,
        changed: response.changed === true,
        status: response.autoBraceStatus === 'complete' ? 'complete' : 'no-eligible-supports',
        delta: normalizeDelta(response.delta, version),
    };
}

export function nativeAddStressBraces(
    handle: PlacementSessionHandle,
    options: PlacementSessionStressBraceOptions,
): PlacementSessionStressBraceResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'add_stress_braces',
        sessionId: handle.id,
        options: {
            requests: options.requests.map((request) => ({
                aEntityId: request.aEntityId,
                atZMm: request.atZMm,
                ...(request.bEntityId !== undefined ? { bEntityId: request.bEntityId } : {}),
                ...(request.near !== undefined ? { near: vec3Tuple(request.near) } : {}),
                ...(request.maxSpanMm !== undefined ? { maxSpanMm: request.maxSpanMm } : {}),
            })),
            braceDiameterMm: options.braceDiameterMm,
            maxBraceLengthMm: options.maxBraceLengthMm,
            ...(options.allowedModelIds !== undefined
                ? { allowedModelIds: [...options.allowedModelIds] }
                : {}),
            ...(options.braceMaxZ !== undefined ? { braceMaxZ: options.braceMaxZ } : {}),
        },
    });
    if (!response) return null;
    if (response.status !== 0) {
        warnOnce(errorDetail(response));
        return null;
    }
    const version = finiteNumber(response.version) ?? handle.version;
    handle.version = version;
    const reasonsRaw = response.reasons && typeof response.reasons === 'object'
        ? response.reasons as Record<string, unknown>
        : {};
    const reasons: PlacementSessionStressBraceReasons = {};
    for (const key of ['noEndpoints', 'noHost', 'noLegalLink', 'duplicate', 'blocked'] as const) {
        const value = finiteNumber(reasonsRaw[key]);
        if (value !== undefined) reasons[key] = value;
    }
    return {
        added: finiteNumber(response.added) ?? 0,
        skipped: finiteNumber(response.skipped) ?? 0,
        changed: response.changed === true,
        reasons,
        bracedEntityIds: Array.isArray(response.bracedEntityIds)
            ? response.bracedEntityIds.filter((id): id is string => typeof id === 'string')
            : [],
        delta: normalizeDelta(response.delta, version),
    };
}

type AsyncSessionInvoke = <T>(
    cmd: string,
    args?: Uint8Array,
    opts?: { headers?: Record<string, string> },
) => Promise<T>;

async function invokeSessionAsync<T extends RawSessionResponse>(
    invoke: AsyncSessionInvoke,
    payload: Record<string, unknown>,
): Promise<T | null> {
    try {
        const encoded = TEXT_ENCODER.encode(JSON.stringify(payload));
        const raw = await invoke<ArrayBuffer | Uint8Array | number[] | string>(
            PLACEMENT_SESSION_COMMAND,
            encoded,
            { headers: { 'Content-Type': 'application/octet-stream' } },
        );
        if (typeof raw === 'string') return JSON.parse(raw) as T;
        const bytes = raw instanceof Uint8Array
            ? raw
            : raw instanceof ArrayBuffer
                ? new Uint8Array(raw)
                : Array.isArray(raw)
                    ? Uint8Array.from(raw)
                    : ArrayBuffer.isView(raw)
                        ? new Uint8Array((raw as ArrayBufferView).buffer, (raw as ArrayBufferView).byteOffset, (raw as ArrayBufferView).byteLength)
                        : null;
        if (!bytes) return null;
        return JSON.parse(TEXT_DECODER.decode(bytes)) as T;
    } catch {
        return null;
    }
}

export async function createNativePlacementSessionAsync(
    invoke: AsyncSessionInvoke,
    input: CreateNativePlacementSessionInput,
): Promise<PlacementSessionHandle | null> {
    const response = await invokeSessionAsync<RawSessionResponse>(invoke, {
        op: 'create',
        cacheKey: input.cacheKey,
        modelId: input.modelId,
        settings: input.settings,
        gridHostIds: [...input.gridHostIds],
        draft: input.draft,
        version: input.version,
    });
    if (!response || response.status !== 0) return null;
    const sessionId = finiteNumber(response.sessionId);
    if (sessionId === undefined) return null;
    return {
        id: sessionId,
        version: finiteNumber(response.version) ?? input.version,
        cacheKey: input.cacheKey,
    };
}

export async function resetNativePlacementDraftAsync(
    invoke: AsyncSessionInvoke,
    handle: PlacementSessionHandle,
    state: SupportState,
    settings: PlacementSessionSettings,
    modelId: string,
    version: number,
    options?: { omitBraces?: boolean },
): Promise<boolean> {
    const response = await invokeSessionAsync<RawSessionResponse>(invoke, {
        op: 'reset_draft',
        sessionId: handle.id,
        draft: buildDraftSnapshotDto(state, modelId, settings, options),
        version,
    });
    if (!response || response.status !== 0) return false;
    handle.version = finiteNumber(response.version) ?? version;
    return true;
}

export async function nativeFanPlaceBatchAsync(
    invoke: AsyncSessionInvoke,
    handle: PlacementSessionHandle,
    jobs: readonly PlacementSessionFanPlaceJob[],
    options?: { stopOnFailure?: boolean },
): Promise<PlacementSessionFanPlaceBatchResult | null> {
    const response = await invokeSessionAsync<RawSessionResponse>(invoke, {
        op: 'fan_place_batch',
        sessionId: handle.id,
        jobs,
        ...(options?.stopOnFailure ? { stopOnFailure: true } : {}),
    });
    if (!response || response.status !== 0 || !Array.isArray(response.results)) return null;
    const version = finiteNumber(response.version) ?? handle.version;
    handle.version = version;
    return {
        results: response.results as PlacementSessionFanPlaceResult[],
        delta: normalizeDelta(response.delta, version),
    };
}

export async function destroyNativePlacementSessionAsync(
    invoke: AsyncSessionInvoke,
    handle: PlacementSessionHandle | null | undefined,
): Promise<void> {
    if (!handle) return;
    await invokeSessionAsync(invoke, { op: 'destroy', sessionId: handle.id });
}

export async function nativeFanPlaceOneshotAsync(
    invoke: <T>(
        cmd: string,
        args?: Uint8Array,
        opts?: { headers?: Record<string, string> },
    ) => Promise<T>,
    input: {
        cacheKey: string;
        modelId: string;
        settings: PlacementSessionSettings;
        gridHostIds: Iterable<string>;
        draft: PlacementSessionDraft;
        version: number;
        jobs: readonly PlacementSessionFanPlaceJob[];
        stopOnFailure?: boolean;
    },
): Promise<PlacementSessionFanPlaceBatchResult | null> {
    try {
        const encoded = TEXT_ENCODER.encode(JSON.stringify({
            op: 'fan_place_oneshot',
            cacheKey: input.cacheKey,
            modelId: input.modelId,
            settings: input.settings,
            gridHostIds: [...input.gridHostIds],
            draft: input.draft,
            version: input.version,
            jobs: input.jobs,
            ...(input.stopOnFailure ? { stopOnFailure: true } : {}),
        }));
        const raw = await invoke<ArrayBuffer | Uint8Array | number[]>(
            PLACEMENT_SESSION_COMMAND,
            encoded,
            { headers: { 'Content-Type': 'application/octet-stream' } },
        );
        const bytes = raw instanceof Uint8Array
            ? raw
            : raw instanceof ArrayBuffer
                ? new Uint8Array(raw)
                : Array.isArray(raw)
                    ? Uint8Array.from(raw)
                    : ArrayBuffer.isView(raw)
                        ? new Uint8Array((raw as ArrayBufferView).buffer, (raw as ArrayBufferView).byteOffset, (raw as ArrayBufferView).byteLength)
                        : null;
        if (!bytes) return null;
        const response = JSON.parse(TEXT_DECODER.decode(bytes)) as RawSessionResponse;
        if (!response || response.status !== 0 || !Array.isArray(response.results)) {
            return null;
        }
        const version = finiteNumber(response.version) ?? input.version;
        return {
            results: response.results as PlacementSessionFanPlaceResult[],
            delta: normalizeDelta(response.delta, version),
        };
    } catch {
        return null;
    }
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
        if (typeof entity.id === 'string') {
            if (op.collectionKey === 'roots' && !entity.transform) {
                const pos = vec3Tuple(entity.pos);
                return {
                    ...entity,
                    transform: {
                        pos: { x: pos[0], y: pos[1], z: pos[2] },
                        rot: { x: 0, y: 0, z: 0, w: 1 },
                    },
                } as unknown as { id: string };
            }
            return entity as { id: string };
        }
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
export function resolveNativeSurfaceNormalSingle(
    mesh: THREE.Mesh | undefined,
    settings: PlacementSessionSettings,
    query: ResolveNormalQueryDto,
): ResolvedNormalDto | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'resolve_normals_batch',
        cacheKey,
        settings,
        queries: [query],
    });
    if (!response || response.status !== 0 || !Array.isArray(response.results)) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return (response.results[0] as ResolvedNormalDto | undefined) ?? null;
}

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

export interface NativeTrunkBlockedSegmentDto {
    start: Vec3Tuple | { x: number; y: number; z: number };
    end: Vec3Tuple | { x: number; y: number; z: number };
    diameter?: number;
}

export function checkTrunkBlockedNative(
    mesh: THREE.Mesh | undefined,
    segments: readonly NativeTrunkBlockedSegmentDto[],
    shaftDiameterMm: number,
    clearanceMm?: number,
): boolean | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || segments.length === 0 || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'check_trunk_blocked',
        cacheKey,
        segments: segments.map((segment) => ({
            start: vec3Tuple(segment.start),
            end: vec3Tuple(segment.end),
            ...(segment.diameter !== undefined ? { diameter: segment.diameter } : {}),
        })),
        shaftDiameterMm,
        ...(clearanceMm !== undefined ? { clearanceMm } : {}),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { blocked?: unknown };
    return typeof result.blocked === 'boolean' ? result.blocked : null;
}

export interface NativeCheckGridTrunkCollisionRequest {
    trunk: Record<string, unknown>;
    rootPos: { x: number; y: number; z: number };
    shaftDiameterMm: number;
    diskHeightMm: number;
    coneHeightMm: number;
    baseFlareEnabled?: boolean;
    baseFlareHeightMm?: number;
}

export function checkGridTrunkCollisionNative(
    mesh: THREE.Mesh | undefined,
    request: NativeCheckGridTrunkCollisionRequest,
): boolean | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'check_grid_trunk_collision',
        cacheKey,
        trunk: request.trunk,
        rootPos: vec3Tuple(request.rootPos),
        shaftDiameterMm: request.shaftDiameterMm,
        diskHeightMm: request.diskHeightMm,
        coneHeightMm: request.coneHeightMm,
        baseFlareEnabled: request.baseFlareEnabled ?? false,
        baseFlareHeightMm: request.baseFlareHeightMm ?? 0,
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { blocked?: unknown };
    return typeof result.blocked === 'boolean' ? result.blocked : null;
}

export interface NativePerturbationTipEntry {
    id: string;
    entityId?: string;
    pos: { x: number; y: number; z: number };
    normal: { x: number; y: number; z: number };
    radiusMm: number;
}

export interface NativePerturbationSynthesisOptions {
    mode: string;
    contactRadiusMm: number;
    sampleRadiusScale?: number;
    flatThresholdDeg?: number;
    creaseThresholdDeg?: number;
    deadbandScale?: number;
}

export interface NativeGeneratePerturbationsRequest {
    originPos: { x: number; y: number; z: number };
    tipDiameterMm: number;
    maxCandidates?: number;
    extendedSearch?: boolean;
    relaxedConflictPacking?: boolean;
    excludeEntityIds?: readonly string[];
    tipEntries?: readonly NativePerturbationTipEntry[];
    synthesisOptions?: NativePerturbationSynthesisOptions;
}

export interface NativePerturbedContact {
    pos: { x: number; y: number; z: number };
    rawNormal: { x: number; y: number; z: number };
    synthNormal: { x: number; y: number; z: number };
    synthesisRegime?: string;
    offsetMm: number;
    score: number;
}

export function generateContactPerturbationsNative(
    mesh: THREE.Mesh | undefined,
    request: NativeGeneratePerturbationsRequest,
): NativePerturbedContact[] | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'generate_contact_perturbations',
        cacheKey,
        originPos: vec3Tuple(request.originPos),
        tipDiameterMm: request.tipDiameterMm,
        ...(request.maxCandidates !== undefined
            ? { maxCandidates: request.maxCandidates }
            : {}),
        extendedSearch: request.extendedSearch ?? false,
        relaxedConflictPacking: request.relaxedConflictPacking ?? false,
        ...(request.excludeEntityIds
            ? { excludeEntityIds: [...request.excludeEntityIds] }
            : {}),
        ...(request.tipEntries
            ? {
                tipEntries: request.tipEntries.map((entry) => ({
                    id: entry.id,
                    ...(entry.entityId !== undefined ? { entityId: entry.entityId } : {}),
                    pos: vec3Tuple(entry.pos),
                    normal: vec3Tuple(entry.normal),
                    radiusMm: entry.radiusMm,
                })),
            }
            : {}),
        ...(request.synthesisOptions
            ? {
                synthesisOptions: {
                    mode: request.synthesisOptions.mode,
                    contactRadiusMm: request.synthesisOptions.contactRadiusMm,
                    ...(request.synthesisOptions.sampleRadiusScale !== undefined
                        ? { sampleRadiusScale: request.synthesisOptions.sampleRadiusScale }
                        : {}),
                    ...(request.synthesisOptions.flatThresholdDeg !== undefined
                        ? { flatThresholdDeg: request.synthesisOptions.flatThresholdDeg }
                        : {}),
                    ...(request.synthesisOptions.creaseThresholdDeg !== undefined
                        ? { creaseThresholdDeg: request.synthesisOptions.creaseThresholdDeg }
                        : {}),
                    ...(request.synthesisOptions.deadbandScale !== undefined
                        ? { deadbandScale: request.synthesisOptions.deadbandScale }
                        : {}),
                },
            }
            : {}),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { candidates?: unknown };
    if (!Array.isArray(result.candidates)) return null;
    return result.candidates as NativePerturbedContact[];
}

export interface NativeGeneratePerturbationsBatchItem {
    originPos: { x: number; y: number; z: number };
    tipDiameterMm: number;
    maxCandidates?: number;
    extendedSearch?: boolean;
    relaxedConflictPacking?: boolean;
    excludeEntityIds?: readonly string[];
}

export interface NativeGeneratePerturbationsBatchRequest {
    tipEntries?: readonly NativePerturbationTipEntry[];
    synthesisOptions?: NativePerturbationSynthesisOptions;
    items: readonly NativeGeneratePerturbationsBatchItem[];
}

export interface NativeDoglegRouteQueryItem {
    socketPos: { x: number; y: number; z: number };
    shaftRadiusMm: number;
    maxAngleFromVerticalDeg: number;
    rootTopZMm?: number;
}

export interface NativeDoglegRoutesBatchRequest {
    items: readonly NativeDoglegRouteQueryItem[];
    existingRoots: ReadonlyArray<{ x: number; y: number }>;
    grid?: { enabled: boolean; spacingMm: number };
    minTrunkSpacingMm: number;
}

export interface NativeDoglegEscapeRoute {
    basePos: { x: number; y: number; z: number };
    bendJoint: { x: number; y: number; z: number };
}

export function findOffsetSilhouetteRoutesBatchNative(
    mesh: THREE.Mesh | undefined,
    request: NativeDoglegRoutesBatchRequest,
): Array<NativeDoglegEscapeRoute | null> | null {
    if (request.items.length < 2) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'find_offset_silhouette_routes_batch',
        cacheKey,
        items: request.items.map((item) => ({
            socketPos: vec3Tuple(item.socketPos),
            shaftRadiusMm: item.shaftRadiusMm,
            maxAngleFromVerticalDeg: item.maxAngleFromVerticalDeg,
            ...(item.rootTopZMm !== undefined ? { rootTopZMm: item.rootTopZMm } : {}),
        })),
        existingRoots: request.existingRoots.map((r) => [r.x, r.y]),
        ...(request.grid ? { grid: request.grid } : {}),
        minTrunkSpacingMm: request.minTrunkSpacingMm,
    });
    if (!response || response.status !== 0 || !Array.isArray(response.routes)) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return response.routes.map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const r = entry as {
            basePos?: { x: number; y: number; z: number };
            bendJoint?: { x: number; y: number; z: number };
        };
        if (!r.basePos || !r.bendJoint) return null;
        return { basePos: r.basePos, bendJoint: r.bendJoint };
    });
}

export function generateContactPerturbationsBatchNative(
    mesh: THREE.Mesh | undefined,
    request: NativeGeneratePerturbationsBatchRequest,
): NativePerturbedContact[][] | null {
    if (request.items.length < 2) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'generate_contact_perturbations_batch',
        cacheKey,
        ...(request.tipEntries
            ? {
                tipEntries: request.tipEntries.map((entry) => ({
                    id: entry.id,
                    ...(entry.entityId !== undefined ? { entityId: entry.entityId } : {}),
                    pos: vec3Tuple(entry.pos),
                    normal: vec3Tuple(entry.normal),
                    radiusMm: entry.radiusMm,
                })),
            }
            : {}),
        ...(request.synthesisOptions
            ? {
                synthesisOptions: {
                    mode: request.synthesisOptions.mode,
                    contactRadiusMm: request.synthesisOptions.contactRadiusMm,
                    ...(request.synthesisOptions.sampleRadiusScale !== undefined
                        ? { sampleRadiusScale: request.synthesisOptions.sampleRadiusScale }
                        : {}),
                    ...(request.synthesisOptions.flatThresholdDeg !== undefined
                        ? { flatThresholdDeg: request.synthesisOptions.flatThresholdDeg }
                        : {}),
                    ...(request.synthesisOptions.creaseThresholdDeg !== undefined
                        ? { creaseThresholdDeg: request.synthesisOptions.creaseThresholdDeg }
                        : {}),
                    ...(request.synthesisOptions.deadbandScale !== undefined
                        ? { deadbandScale: request.synthesisOptions.deadbandScale }
                        : {}),
                },
            }
            : {}),
        items: request.items.map((item) => ({
            originPos: vec3Tuple(item.originPos),
            tipDiameterMm: item.tipDiameterMm,
            ...(item.maxCandidates !== undefined
                ? { maxCandidates: item.maxCandidates }
                : {}),
            extendedSearch: item.extendedSearch ?? false,
            relaxedConflictPacking: item.relaxedConflictPacking ?? false,
            ...(item.excludeEntityIds
                ? { excludeEntityIds: [...item.excludeEntityIds] }
                : {}),
        })),
    });
    if (!response || response.status !== 0 || !Array.isArray(response.results)) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return response.results as NativePerturbedContact[][];
}

export interface NativeClusterUncoveredCellsRequest {
    regionOverhangAngleDeg: number;
    regionBaseZ: number;
    cells: ReadonlyArray<{ x: number; y: number; z?: number }>;
    minClusterMm2: number;
    layerHeightMm: number;
    minClusterSpanMm: number;
}

export interface NativeUncoveredCluster {
    x: number;
    y: number;
    z: number;
}

export function clusterUncoveredCellsNative(
    request: NativeClusterUncoveredCellsRequest,
): NativeUncoveredCluster[] | null {
    if (!canUseNativeRpc()) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'cluster_uncovered_cells',
        regionOverhangAngleDeg: request.regionOverhangAngleDeg,
        regionBaseZ: request.regionBaseZ,
        cells: request.cells.map((cell) => ({
            x: cell.x,
            y: cell.y,
            ...(cell.z !== undefined ? { z: cell.z } : {}),
        })),
        minClusterMm2: request.minClusterMm2,
        layerHeightMm: request.layerHeightMm,
        minClusterSpanMm: request.minClusterSpanMm,
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { clusters?: unknown };
    if (!Array.isArray(result.clusters)) return null;
    return result.clusters as NativeUncoveredCluster[];
}

export interface NativeBuildLeafCapAnchorDto {
    nMean: { x: number; y: number; z: number };
    baseNormal: { x: number; y: number; z: number };
    thetaSpreadRad: number;
    rimSlackRad: number;
    thetaCapRad: number;
    coneAngleLimitRad: number;
    isConcave: boolean;
    downwardTriCount: number;
    tipPos: { x: number; y: number; z: number };
}

export interface NativeBuildBranchRequest {
    modelId: string;
    tipPos: { x: number; y: number; z: number };
    tipNormal: { x: number; y: number; z: number };
    parentKnot: { id: string; pos: { x: number; y: number; z: number } };
    shaftDiameterMm: number;
    settingsTipContactDiameterMm: number;
    settingsTipBodyDiameterMm: number;
    settingsTipLengthMm: number;
    settingsTipPenetrationMm: number;
    settingsTipConeAngleMode: string;
    settingsTipAdaptiveConeAngleOffsetDeg: number;
    tipContactDiameterMm?: number;
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    tipProfile?: {
        type?: string;
        contactDiameterMm: number;
        bodyDiameterMm: number;
        lengthMm: number;
        penetrationMm: number;
        maxContactDiameterMm?: number;
        maxBodyDiameterMm?: number;
        maxSafePenetrationMm?: number;
        diskThicknessMm?: number;
        maxStandoffMm?: number;
        standoffAngleThreshold?: number;
        sphereRadiusRatio?: number;
    };
    manual: boolean;
    precomputedConePlacement?: {
        cone: unknown;
        socketPos: { x: number; y: number; z: number };
        rerouted: boolean;
        blocked: boolean;
    };
}

export function isSupportBlockedContactNative(
    mesh: THREE.Mesh | undefined,
    pos: { x: number; y: number; z: number },
    knownFaceIndex: number | null | undefined,
    blockedTriangleIndices: readonly number[],
): boolean | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || blockedTriangleIndices.length === 0 || !isNativePlacementSessionAvailable(mesh)) {
        return null;
    }
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'check_contact_blocked',
        cacheKey,
        pos: vec3Tuple(pos),
        ...(knownFaceIndex != null ? { knownFaceIndex } : {}),
        blockedTriangleIndices: [...blockedTriangleIndices],
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { blocked?: unknown };
    return typeof result.blocked === 'boolean' ? result.blocked : null;
}

export function isUnresolvedTipInsideNative(
    mesh: THREE.Mesh | undefined,
    tipPos: { x: number; y: number; z: number },
    isMinima: boolean,
): boolean | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'check_unresolved_tip',
        cacheKey,
        pos: vec3Tuple(tipPos),
        isMinima,
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { inside?: unknown };
    return typeof result.inside === 'boolean' ? result.inside : null;
}

export function computeThinWallProbeNative(
    mesh: THREE.Mesh | undefined,
    worldPoint: { x: number; y: number; z: number },
    surfaceNormal: { x: number; y: number; z: number },
    maxProbeMm: number,
): { value: number | null } | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'compute_thin_wall_probe',
        cacheKey,
        pos: vec3Tuple(worldPoint),
        normal: vec3Tuple(surfaceNormal),
        maxProbeMm,
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { value?: number | null };
    if (result.value === undefined) return null;
    return { value: result.value ?? null };
}

export function buildNativeBranch(
    mesh: THREE.Mesh | undefined,
    request: NativeBuildBranchRequest,
): { branch: Record<string, unknown>; blocked: boolean } | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'build_branch',
        cacheKey,
        modelId: request.modelId,
        tipPos: vec3Tuple(request.tipPos),
        tipNormal: vec3Tuple(request.tipNormal),
        parentKnot: {
            id: request.parentKnot.id,
            pos: vec3Tuple(request.parentKnot.pos),
        },
        shaftDiameterMm: request.shaftDiameterMm,
        settingsTipContactDiameterMm: request.settingsTipContactDiameterMm,
        settingsTipBodyDiameterMm: request.settingsTipBodyDiameterMm,
        settingsTipLengthMm: request.settingsTipLengthMm,
        settingsTipPenetrationMm: request.settingsTipPenetrationMm,
        settingsTipConeAngleMode: request.settingsTipConeAngleMode,
        settingsTipAdaptiveConeAngleOffsetDeg: request.settingsTipAdaptiveConeAngleOffsetDeg,
        ...(request.tipContactDiameterMm !== undefined
            ? { tipContactDiameterMm: request.tipContactDiameterMm }
            : {}),
        ...(request.tipLengthMm !== undefined ? { tipLengthMm: request.tipLengthMm } : {}),
        ...(request.tipPenetrationMm !== undefined
            ? { tipPenetrationMm: request.tipPenetrationMm }
            : {}),
        ...(request.tipProfile ? { tipProfile: toTipProfileDto(request.tipProfile) } : {}),
        manual: request.manual,
        ...(request.precomputedConePlacement ? {
            precomputed: {
                cone: toContactConeDto(request.precomputedConePlacement.cone),
                socketPos: vec3Tuple(request.precomputedConePlacement.socketPos),
                rerouted: request.precomputedConePlacement.rerouted,
                blocked: request.precomputedConePlacement.blocked,
            },
        } : {}),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { branch?: unknown; blocked?: unknown };
    if (!result.branch || typeof result.branch !== 'object') return null;
    return {
        branch: result.branch as Record<string, unknown>,
        blocked: result.blocked === true,
    };
}

export interface NativeBuildLeafRequest {
    modelId: string;
    tipPos: { x: number; y: number; z: number };
    surfaceNormal: { x: number; y: number; z: number };
    parentKnot: { id: string; pos: { x: number; y: number; z: number } };
    hostDiameterMm: number;
    settingsTipContactDiameterMm: number;
    settingsTipLengthMm: number;
    settingsTipPenetrationMm: number;
    tipContactDiameterMm?: number;
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    capAnchor?: NativeBuildLeafCapAnchorDto;
    orbitCapAnchorTowardParentKnot?: boolean;
}

export function extractLeafCapAnchorNative(
    mesh: THREE.Mesh | undefined,
    tipPos: { x: number; y: number; z: number },
    normal: { x: number; y: number; z: number },
    contactRadiusMm: number,
    leafRimSlackDeg: number,
): { anchor: NativeBuildLeafCapAnchorDto | null } | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'extract_leaf_cap_anchor',
        cacheKey,
        tipPos: vec3Tuple(tipPos),
        normal: vec3Tuple(normal),
        contactRadiusMm,
        leafRimSlackDeg,
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { anchor?: NativeBuildLeafCapAnchorDto | null };
    if (result.anchor === undefined) return null;
    return { anchor: result.anchor ?? null };
}

export interface NativeSelectGridAttachmentRequest {
    hostEntity: Record<string, unknown>;
    hostRootPos: { x: number; y: number; z: number };
    tipPos: { x: number; y: number; z: number };
    tipNormal: { x: number; y: number; z: number };
    modelId: string;
    minAngleDeg: number;
    attachStepMm: number;
    occupiedPoint?: boolean;
    tipContactDiameterMm?: number;
    settings: {
        shaftDiameterMm: number;
        shaftMaxAngleDeg: number;
        memberHostShaftRatio: number;
        tipContactDiameterMm: number;
        tipBodyDiameterMm: number;
        tipLengthMm: number;
        tipPenetrationMm: number;
        tipConeAngleMode: string;
        tipAdaptiveConeAngleOffsetDeg: number;
        rootsDiskHeightMm: number;
        rootsConeHeightMm: number;
        baseFlareEnabled?: boolean;
        baseFlareHeightMm?: number;
        leafCapOrbit?: boolean;
        leafRimSlackDeg?: number;
    };
}

export interface NativeGridAttachmentDecision {
    memberKind: 'leaf' | 'branch';
    member: Record<string, unknown>;
    knot: { id: string; pos: { x: number; y: number; z: number }; parentShaftId?: string; t?: number; diameter?: number };
    blocked?: boolean;
}

function gridAttachmentSettingsPayload(
    settings: NativeSelectGridAttachmentRequest['settings'],
): Record<string, unknown> {
    return {
        shaftDiameterMm: settings.shaftDiameterMm,
        shaftMaxAngleDeg: settings.shaftMaxAngleDeg,
        memberHostShaftRatio: settings.memberHostShaftRatio,
        tipContactDiameterMm: settings.tipContactDiameterMm,
        tipBodyDiameterMm: settings.tipBodyDiameterMm,
        tipLengthMm: settings.tipLengthMm,
        tipPenetrationMm: settings.tipPenetrationMm,
        tipConeAngleMode: settings.tipConeAngleMode,
        tipAdaptiveConeAngleOffsetDeg: settings.tipAdaptiveConeAngleOffsetDeg,
        rootsDiskHeightMm: settings.rootsDiskHeightMm,
        rootsConeHeightMm: settings.rootsConeHeightMm,
        baseFlareEnabled: settings.baseFlareEnabled ?? false,
        baseFlareHeightMm: settings.baseFlareHeightMm ?? 0,
        leafCapOrbit: settings.leafCapOrbit ?? true,
        leafRimSlackDeg: settings.leafRimSlackDeg ?? 0,
    };
}

export interface NativeGridAttachmentHost {
    hostTypeId: string;
    hostId: string;
    hostEntity: Record<string, unknown>;
    hostRootPos: { x: number; y: number; z: number };
}

export type NativeSelectGridAttachmentBatchRequest = Omit<
    NativeSelectGridAttachmentRequest,
    'hostEntity' | 'hostRootPos'
> & {
    hosts: NativeGridAttachmentHost[];
};

export function selectGridAttachmentNative(
    mesh: THREE.Mesh | undefined,
    request: NativeSelectGridAttachmentRequest,
): { decision: NativeGridAttachmentDecision | null } | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'select_grid_attachment',
        cacheKey,
        hostEntity: request.hostEntity,
        hostRootPos: vec3Tuple(request.hostRootPos),
        tipPos: vec3Tuple(request.tipPos),
        tipNormal: vec3Tuple(request.tipNormal),
        modelId: request.modelId,
        minAngleDeg: request.minAngleDeg,
        attachStepMm: request.attachStepMm,
        occupiedPoint: request.occupiedPoint ?? false,
        ...(request.tipContactDiameterMm !== undefined
            ? { tipContactDiameterMm: request.tipContactDiameterMm }
            : {}),
        settings: gridAttachmentSettingsPayload(request.settings),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { decision?: NativeGridAttachmentDecision | null };
    if (result.decision === undefined) return null;
    return { decision: result.decision };
}

export function selectGridAttachmentBatchNative(
    mesh: THREE.Mesh | undefined,
    request: NativeSelectGridAttachmentBatchRequest,
): {
    decision: NativeGridAttachmentDecision | null;
    hostTypeId: string | null;
    hostId: string | null;
} | null {
    if (!mesh || !isNativePlacementSessionAvailable(mesh) || request.hosts.length === 0) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'select_grid_attachment_batch',
        cacheKey,
        hosts: request.hosts.map((host) => ({
            hostTypeId: host.hostTypeId,
            hostId: host.hostId,
            hostEntity: host.hostEntity,
            hostRootPos: vec3Tuple(host.hostRootPos),
        })),
        tipPos: vec3Tuple(request.tipPos),
        tipNormal: vec3Tuple(request.tipNormal),
        modelId: request.modelId,
        minAngleDeg: request.minAngleDeg,
        attachStepMm: request.attachStepMm,
        occupiedPoint: request.occupiedPoint ?? false,
        ...(request.tipContactDiameterMm !== undefined
            ? { tipContactDiameterMm: request.tipContactDiameterMm }
            : {}),
        settings: gridAttachmentSettingsPayload(request.settings),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as {
        decision?: NativeGridAttachmentDecision | null;
        hostTypeId?: string | null;
        hostId?: string | null;
    };
    if (result.decision === undefined) return null;
    return {
        decision: result.decision,
        hostTypeId: result.hostTypeId ?? null,
        hostId: result.hostId ?? null,
    };
}

export interface NativeGridAttachmentHostGroup {
    nodeKey: string;
    hosts: NativeGridAttachmentHost[];
}

export type NativeSelectGridNearbyAttachmentBatchRequest = Omit<
    NativeSelectGridAttachmentBatchRequest,
    'hosts'
> & {
    groups: NativeGridAttachmentHostGroup[];
};

export function selectGridNearbyAttachmentBatchNative(
    mesh: THREE.Mesh | undefined,
    request: NativeSelectGridNearbyAttachmentBatchRequest,
): {
    decision: NativeGridAttachmentDecision | null;
    nodeKey: string | null;
    hostTypeId: string | null;
    hostId: string | null;
} | null {
    if (!mesh || !isNativePlacementSessionAvailable(mesh) || request.groups.length === 0) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'select_grid_nearby_attachment_batch',
        cacheKey,
        groups: request.groups.map((group) => ({
            nodeKey: group.nodeKey,
            hosts: group.hosts.map((host) => ({
                hostTypeId: host.hostTypeId,
                hostId: host.hostId,
                hostEntity: host.hostEntity,
                hostRootPos: vec3Tuple(host.hostRootPos),
            })),
        })),
        tipPos: vec3Tuple(request.tipPos),
        tipNormal: vec3Tuple(request.tipNormal),
        modelId: request.modelId,
        minAngleDeg: request.minAngleDeg,
        attachStepMm: request.attachStepMm,
        occupiedPoint: request.occupiedPoint ?? false,
        ...(request.tipContactDiameterMm !== undefined
            ? { tipContactDiameterMm: request.tipContactDiameterMm }
            : {}),
        settings: gridAttachmentSettingsPayload(request.settings),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as {
        decision?: NativeGridAttachmentDecision | null;
        nodeKey?: string | null;
        hostTypeId?: string | null;
        hostId?: string | null;
    };
    if (result.decision === undefined) return null;
    return {
        decision: result.decision,
        nodeKey: result.nodeKey ?? null,
        hostTypeId: result.hostTypeId ?? null,
        hostId: result.hostId ?? null,
    };
}

export interface NativeTryBuildGridLeafRequest {
    modelId: string;
    tipPos: { x: number; y: number; z: number };
    tipNormal: { x: number; y: number; z: number };
    knotId: string;
    knotPos: { x: number; y: number; z: number };
    knotDiameter?: number;
    shaftDiameterMm: number;
    maxAngleDeg: number;
    settingsTipContactDiameterMm: number;
    settingsTipLengthMm: number;
    settingsTipPenetrationMm: number;
    tipContactDiameterMm?: number;
    capAnchor?: NativeBuildLeafCapAnchorDto;
}

export function tryBuildGridLeafNative(
    mesh: THREE.Mesh | undefined,
    request: NativeTryBuildGridLeafRequest,
): { leaf: Record<string, unknown> | null } | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const cap = request.capAnchor;
    const response = sendRequest<RawSessionResponse>({
        op: 'try_build_grid_leaf',
        cacheKey,
        modelId: request.modelId,
        tipPos: vec3Tuple(request.tipPos),
        tipNormal: vec3Tuple(request.tipNormal),
        knotId: request.knotId,
        knotPos: vec3Tuple(request.knotPos),
        ...(request.knotDiameter !== undefined ? { knotDiameter: request.knotDiameter } : {}),
        shaftDiameterMm: request.shaftDiameterMm,
        maxAngleDeg: request.maxAngleDeg,
        settingsTipContactDiameterMm: request.settingsTipContactDiameterMm,
        settingsTipLengthMm: request.settingsTipLengthMm,
        settingsTipPenetrationMm: request.settingsTipPenetrationMm,
        ...(request.tipContactDiameterMm !== undefined
            ? { tipContactDiameterMm: request.tipContactDiameterMm }
            : {}),
        ...(cap ? {
            capAnchor: {
                nMean: vec3Tuple(cap.nMean),
                baseNormal: vec3Tuple(cap.baseNormal),
                thetaSpreadRad: cap.thetaSpreadRad,
                rimSlackRad: cap.rimSlackRad,
                thetaCapRad: cap.thetaCapRad,
                coneAngleLimitRad: cap.coneAngleLimitRad,
                isConcave: cap.isConcave,
                downwardTriCount: cap.downwardTriCount,
                tipPos: vec3Tuple(cap.tipPos),
            },
        } : {}),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { leaf?: unknown };
    if (result.leaf === undefined) return null;
    return {
        leaf: result.leaf && typeof result.leaf === 'object' ? result.leaf as Record<string, unknown> : null,
    };
}

export function buildNativeLeaf(
    mesh: THREE.Mesh | undefined,
    request: NativeBuildLeafRequest,
): Record<string, unknown> | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const cap = request.capAnchor;
    const response = sendRequest<RawSessionResponse>({
        op: 'build_leaf',
        cacheKey,
        modelId: request.modelId,
        tipPos: vec3Tuple(request.tipPos),
        surfaceNormal: vec3Tuple(request.surfaceNormal),
        parentKnot: {
            id: request.parentKnot.id,
            pos: vec3Tuple(request.parentKnot.pos),
        },
        hostDiameterMm: request.hostDiameterMm,
        settingsTipContactDiameterMm: request.settingsTipContactDiameterMm,
        settingsTipLengthMm: request.settingsTipLengthMm,
        settingsTipPenetrationMm: request.settingsTipPenetrationMm,
        ...(request.tipContactDiameterMm !== undefined ? { tipContactDiameterMm: request.tipContactDiameterMm } : {}),
        ...(request.tipLengthMm !== undefined ? { tipLengthMm: request.tipLengthMm } : {}),
        ...(request.tipPenetrationMm !== undefined ? { tipPenetrationMm: request.tipPenetrationMm } : {}),
        ...(cap ? {
            capAnchor: {
                nMean: vec3Tuple(cap.nMean),
                baseNormal: vec3Tuple(cap.baseNormal),
                thetaSpreadRad: cap.thetaSpreadRad,
                rimSlackRad: cap.rimSlackRad,
                thetaCapRad: cap.thetaCapRad,
                coneAngleLimitRad: cap.coneAngleLimitRad,
                isConcave: cap.isConcave,
                downwardTriCount: cap.downwardTriCount,
                tipPos: vec3Tuple(cap.tipPos),
            },
        } : {}),
        ...(request.orbitCapAnchorTowardParentKnot ? { orbitCapAnchorTowardParent: true } : {}),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const leaf = (response.result as { leaf?: unknown }).leaf;
    return leaf && typeof leaf === 'object' ? leaf as Record<string, unknown> : null;
}

export interface NativeConeSweepDto {
    start: Vec3Tuple | { x: number; y: number; z: number };
    end: Vec3Tuple | { x: number; y: number; z: number };
    startRadius: number;
    endRadius: number;
}

export function checkSurfaceContactValidNative(
    mesh: THREE.Mesh | undefined,
    pos: { x: number; y: number; z: number },
    normal: { x: number; y: number; z: number },
): boolean | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'check_surface_contact',
        cacheKey,
        pos: vec3Tuple(pos),
        normal: vec3Tuple(normal),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { valid?: unknown };
    return typeof result.valid === 'boolean' ? result.valid : null;
}

export function checkConeFrustumClearNative(
    mesh: THREE.Mesh | undefined,
    sweep: NativeConeSweepDto,
): boolean | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'check_cone_frustum',
        cacheKey,
        start: vec3Tuple(sweep.start),
        end: vec3Tuple(sweep.end),
        startRadiusMm: sweep.startRadius,
        endRadiusMm: sweep.endRadius,
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { clear?: unknown };
    return typeof result.clear === 'boolean' ? result.clear : null;
}

export interface NativeTrunkRouteRequestDto {
    tipPos: Vec3Tuple | { x: number; y: number; z: number };
    tipNormal: Vec3Tuple | { x: number; y: number; z: number };
    tipProfile: SupportTipProfile;
    rootsTopZ: number;
    shaftDiameterMm: number;
    rootsDiameterMm: number;
    diskHeightMm: number;
    coneHeightMm: number;
    gridEnabled: boolean;
    gridSpacingMm: number;
    minRoutedTrunkAngleDeg: number;
    coneAngleMode: string;
    adaptiveConeAngleOffsetDeg: number;
    ignoreGrid: boolean;
    scopedMaxConeAxisDeviationDeg?: number;
    scopedMinAllowedSurfaceAngleFromUpDeg?: number;
}

export interface NativeTrunkRouteResultDto {
    basePos: { x: number; y: number; z: number };
    socketPos: { x: number; y: number; z: number };
    unsnappedBottomPos?: { x: number; y: number; z: number };
    snappedNodeKey?: string | null;
    joints: Array<{ x: number; y: number; z: number }>;
    constructionJoints: Array<{ x: number; y: number; z: number }>;
    error?: string;
    warning?: string;
    angle?: number;
    coneAxis?: { x: number; y: number; z: number };
    gridIgnored: boolean;
    probes: number;
    rootsChecks: number;
    rootsSamples: number;
}

/**
 * Route a batch of V3 trunks in parallel in Rust via Rayon.
 * Returns `null` when native geometry is unavailable.
 */
export interface NativeTrunkBuildRequestDto {
    modelId: string;
    tipPos: Vec3Tuple | { x: number; y: number; z: number };
    tipNormal: Vec3Tuple | { x: number; y: number; z: number };
    tipProfile: SupportTipProfile;
    placement?: NativeTrunkRouteResultDto | null;
    route: NativeTrunkRouteRequestDto;
    shaftDiameterMm: number;
    rootsDiameterMm: number;
    diskHeightMm: number;
    coneHeightMm: number;
    tipDiskLengthOverrideMm?: number;
    isSmallIsland?: boolean;
    edgeSafeguards?: boolean;
    gridEnabled?: boolean;
    settingsCodeHex?: string;
}

export interface NativeCandidateDedupDto {
    id: string;
    tipPos: Vec3Tuple | { x: number; y: number; z: number };
    tipNormal: Vec3Tuple | { x: number; y: number; z: number };
    surfaceNormal?: Vec3Tuple | { x: number; y: number; z: number };
    synthesisRegime?: string;
    source: string;
    gridPoint?: boolean;
    isStart?: boolean;
    isDetached?: boolean;
    nearBase?: boolean;
    priority: number;
    islandAreaMm2: number;
    peakAreaMm2?: number;
    tipDiameterMm?: number;
    backsOverhangRegion?: boolean;
}

export interface NativeCandidateDedupSettingsDto {
    baseRadiusMm: number;
    crowdRadiusXyMm: number;
    crowdRadiusZMm: number;
    supportAllIslands?: boolean;
    supportAllMinimaIslands?: boolean;
    smallIslandTipDiameterMm?: number;
}

export interface NativeCandidateDedupResultDto {
    retainedIds: string[];
    updates: Record<string, { backsOverhangRegion: boolean; peakAreaMm2: number }>;
}

export interface NativeTrunkBuildResultDto {
    root: Record<string, unknown>;
    trunk: Record<string, unknown>;
    route: NativeTrunkRouteResultDto & {
        kind?: string;
        snappedRootPos?: { x: number; y: number; z: number } | null;
        validity?: string;
        snappedValidity?: string;
    };
    error?: string;
    warning?: string;
    stagnated?: boolean;
    exhaustedBudget?: boolean;
}

export function deduplicateCandidatesNative(
    mesh: THREE.Mesh | undefined,
    candidates: readonly NativeCandidateDedupDto[],
    settings: NativeCandidateDedupSettingsDto,
): NativeCandidateDedupResultDto | null {
    if (!canUseNativeRpc()) return null;
    if (candidates.length <= 1) {
        return {
            retainedIds: candidates.map((candidate) => candidate.id),
            updates: {},
        };
    }
    const cacheKey = mesh && hasWarmSDFCache(mesh)
        ? getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey
        : undefined;
    if (mesh && !cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'deduplicate_candidates',
        ...(cacheKey ? { cacheKey } : {}),
        candidates: candidates.map((candidate) => ({
            ...candidate,
            tipPos: vec3Tuple(candidate.tipPos),
            tipNormal: vec3Tuple(candidate.tipNormal),
            ...(candidate.surfaceNormal !== undefined
                ? { surfaceNormal: vec3Tuple(candidate.surfaceNormal) }
                : {}),
        })),
        settings,
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return response.result as NativeCandidateDedupResultDto;
}

export interface NativeSupportedFilterCandidate {
    id: string;
    tipPos: { x: number; y: number; z: number };
}

export function filterAlreadySupportedNative(
    mesh: THREE.Mesh | undefined,
    candidates: readonly NativeSupportedFilterCandidate[],
    existingTips: readonly { x: number; y: number; z: number }[],
): string[] | null {
    if (!mesh || candidates.length === 0 || existingTips.length === 0) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'filter_supported_candidates',
        cacheKey,
        candidates: candidates.map((candidate) => ({
            id: candidate.id,
            tipPos: vec3Tuple(candidate.tipPos),
        })),
        existingTips: existingTips.map((tip) => vec3Tuple(tip)),
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as { retainedIds?: unknown };
    if (!Array.isArray(result.retainedIds)) return null;
    return result.retainedIds as string[];
}

export function buildNativeTrunk(
    mesh: THREE.Mesh | undefined,
    request: NativeTrunkBuildRequestDto,
): NativeTrunkBuildResultDto | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    if (!mesh || !isNativePlacementSessionAvailable(mesh)) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'build_trunk',
        cacheKey,
        request: {
            ...request,
            tipPos: vec3Tuple(request.tipPos),
            tipNormal: vec3Tuple(request.tipNormal),
            ...(request.placement ? {
                placement: {
                    ...request.placement,
                    basePos: vec3Tuple(request.placement.basePos),
                    socketPos: vec3Tuple(request.placement.socketPos),
                    ...(request.placement.unsnappedBottomPos
                        ? { unsnappedBottomPos: vec3Tuple(request.placement.unsnappedBottomPos) }
                        : {}),
                    joints: request.placement.joints.map(vec3Tuple),
                    constructionJoints: request.placement.constructionJoints.map(vec3Tuple),
                    ...(request.placement.coneAxis
                        ? { coneAxis: vec3Tuple(request.placement.coneAxis) }
                        : {}),
                },
            } : {}),
            route: {
                ...request.route,
                tipPos: vec3Tuple(request.route.tipPos),
                tipNormal: vec3Tuple(request.route.tipNormal),
            },
        },
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return response.result as NativeTrunkBuildResultDto;
}

export function routeNativeTrunksBatch(
    mesh: THREE.Mesh | undefined,
    requests: readonly NativeTrunkRouteRequestDto[],
): NativeTrunkRouteResultDto[] | null {
    if (requests.length === 1 && !isSingleItemNativeRpcEnabled()) return null;
    if (requests.length === 0 || !isNativePlacementSessionAvailable(mesh) || !mesh) {
        return null;
    }
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'route_trunks_batch',
        cacheKey,
        requests,
    });
    if (!response || response.status !== 0 || !Array.isArray(response.results)) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return response.results as NativeTrunkRouteResultDto[];
}

export interface PlacementSessionOrphanInfoDto {
    id: string;
    kind: string;
    reason: string;
    hostId?: string;
    knotId?: string;
    detail: string;
    hostCulled?: boolean;
}

export interface PlacementSessionValidateOrphansResult {
    orphans: PlacementSessionOrphanInfoDto[];
    delta: PlacementSessionDelta;
}

export function nativeValidateAndCullOrphans(
    handle: PlacementSessionHandle,
    options: { preserveManual?: boolean; modelId?: string; dryRun?: boolean },
): PlacementSessionValidateOrphansResult | null {
    const response = sendRequest<RawSessionResponse>({
        op: 'validate_and_cull_orphans',
        sessionId: handle.id,
        preserveManual: Boolean(options.preserveManual),
        ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
        ...(options.dryRun ? { dryRun: true } : {}),
    });
    if (!response || response.status !== 0 || !Array.isArray(response.orphans)) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const rawDelta = response.delta as PlacementSessionDelta | undefined;
    const delta: PlacementSessionDelta = {
        version: typeof rawDelta?.version === 'number'
            ? rawDelta.version
            : (typeof response.version === 'number' ? response.version : handle.version),
        ops: Array.isArray(rawDelta?.ops) ? rawDelta.ops : [],
    };
    handle.version = delta.version;
    return {
        orphans: response.orphans as PlacementSessionOrphanInfoDto[],
        delta,
    };
}

export function nativeCheckHostShaftsBlocked(
    handle: PlacementSessionHandle,
    trunkIds: readonly string[],
): string[] | null {
    if (trunkIds.length === 0) return [];
    const response = sendRequest<RawSessionResponse>({
        op: 'check_host_shafts_blocked',
        sessionId: handle.id,
        trunkIds: [...trunkIds],
    });
    if (!response || response.status !== 0 || !Array.isArray(response.blockedIds)) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    return response.blockedIds as string[];
}

export interface NativeGenerateCandidatesRequest {
    islands: readonly DetectedIsland[];
    policy: ResolvedIslandPlacementPolicy;
    settings: Pick<AutoSupportSettings, 'minIslandAreaMm2' | 'gridAreaThresholdMm2' | 'prioritizeIntersection'>;
    layerHeightMm?: number;
    microAttractors: readonly DetectedIsland[];
    claimedMicroIds: ReadonlySet<string>;
    modelMinZ: number;
    baseWindowMm?: number;
    smallIslandTipDiameterMm: number;
    blockedTriangleIndices: readonly number[];
}

export interface NativeGeneratedCandidate {
    id: string;
    islandId?: string;
    tipPos: { x: number; y: number; z: number };
    tipNormal: { x: number; y: number; z: number };
    modelId: string;
    source: string;
    islandAreaMm2: number;
    zHeight: number;
    priority: number;
    tipDiameterMm?: number;
    interior?: boolean;
    isStart?: boolean;
    prominenceMm?: number;
    coveredByOverhangId?: string;
    backsOverhangRegion?: boolean;
    peakAreaMm2?: number;
    unmergedSpanMm?: number;
    isDetached?: boolean;
    snappedMicroIslandId?: string;
    surfaceNormal?: { x: number; y: number; z: number };
    gridPoint?: boolean;
    preResolved?: boolean;
    synthesisRegime?: string;
    nearBase?: boolean;
}

export interface NativeGenerateCandidatesResult {
    candidates: NativeGeneratedCandidate[];
    claimedMicroIds: string[];
}

export interface NativeGenerateGridCandidatesRequest {
    islands: readonly DetectedIsland[];
    pinnedIslands: readonly DetectedIsland[];
    microAttractors: readonly DetectedIsland[];
    areaPerSupportMm2: number;
    gridAreaThresholdMm2: number;
    overhangSelfSupportAngleDeg: number;
    flatDensityBoost: number;
    slopeRelaxFactor: number;
    suctionAreaExponent: number;
    tipInfluenceRadiusMm: number;
    bandTipDiameterMm: number;
    supportAllIslands: boolean;
    suppressTrivialOverhangLedges: boolean;
    sOverhang: number;
    layerHeightMm: number;
    resinModulusMpa: number;
    slenderPart: boolean;
    partThicknessMm: number;
    modelMinZ: number;
    baseWindowMm: number;
    claimedMicroIds: ReadonlySet<string>;
    blockedTriangleIndices: readonly number[];
    synthesisMode: string;
    synthesisContactRadiusMm: number;
    extraLoopInsetMm: number;
    synthesisSampleRadiusScale?: number;
    synthesisFlatThresholdDeg?: number;
    synthesisCreaseThresholdDeg?: number;
    synthesisDeadbandScale?: number;
}

export function generateGridCandidatesNative(
    mesh: THREE.Mesh | undefined,
    request: NativeGenerateGridCandidatesRequest,
): NativeGenerateCandidatesResult | null {
    if (!mesh || !canUseNativeRpc() || request.islands.length === 0) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const allIslands = [
        ...request.islands,
        ...request.pinnedIslands,
        ...request.microAttractors,
    ];
    let voxelCount = 0;
    for (const island of allIslands) voxelCount += island.contactVoxels?.count ?? 0;
    if (voxelCount > NATIVE_CANDIDATE_VOXEL_LIMIT) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'generate_grid_candidates',
        cacheKey,
        islands: request.islands.map(serializeIslandForCandidateGeneration),
        settings: {
            areaPerSupportMm2: request.areaPerSupportMm2,
            gridAreaThresholdMm2: request.gridAreaThresholdMm2,
            overhangSelfSupportAngleDeg: request.overhangSelfSupportAngleDeg,
            flatDensityBoost: request.flatDensityBoost,
            slopeRelaxFactor: request.slopeRelaxFactor,
            suctionAreaExponent: request.suctionAreaExponent,
            tipInfluenceRadiusMm: request.tipInfluenceRadiusMm,
            bandTipDiameterMm: request.bandTipDiameterMm,
            supportAllIslands: request.supportAllIslands,
            suppressTrivialOverhangLedges: request.suppressTrivialOverhangLedges,
            sOverhang: request.sOverhang,
            layerHeightMm: request.layerHeightMm,
            resinModulusMpa: request.resinModulusMpa,
            slenderPart: request.slenderPart,
            partThicknessMm: request.partThicknessMm,
            modelMinZ: request.modelMinZ,
            baseWindowMm: request.baseWindowMm,
            pinnedIslands: request.pinnedIslands.map(serializeIslandForCandidateGeneration),
            microAttractors: request.microAttractors.map(serializeIslandForCandidateGeneration),
            claimedMicroIds: [...request.claimedMicroIds],
            blockedTriangleIndices: [...request.blockedTriangleIndices],
            synthesisMode: request.synthesisMode,
            synthesisContactRadiusMm: request.synthesisContactRadiusMm,
            extraLoopInsetMm: request.extraLoopInsetMm,
            ...(request.synthesisSampleRadiusScale !== undefined
                ? { synthesisSampleRadiusScale: request.synthesisSampleRadiusScale }
                : {}),
            ...(request.synthesisFlatThresholdDeg !== undefined
                ? { synthesisFlatThresholdDeg: request.synthesisFlatThresholdDeg }
                : {}),
            ...(request.synthesisCreaseThresholdDeg !== undefined
                ? { synthesisCreaseThresholdDeg: request.synthesisCreaseThresholdDeg }
                : {}),
            ...(request.synthesisDeadbandScale !== undefined
                ? { synthesisDeadbandScale: request.synthesisDeadbandScale }
                : {}),
        },
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as Partial<NativeGenerateCandidatesResult>;
    if (!Array.isArray(result.candidates) || !Array.isArray(result.claimedMicroIds)) return null;
    return {
        candidates: result.candidates,
        claimedMicroIds: result.claimedMicroIds,
    };
}

function float32BufferToBase64(values: Float32Array, length: number): string | null {
    if (length <= 0 || typeof btoa !== 'function') return null;
    const bytes = new Uint8Array(values.buffer, values.byteOffset, length * 4);
    let binary = '';
    const chunk = 0x4000;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
}

function serializeIslandForCandidateGeneration(island: DetectedIsland): Record<string, unknown> {
    const vox = island.contactVoxels;
    const n = vox ? Math.min(vox.count, Math.floor(vox.xy.length / 2)) : 0;
    return {
        id: island.id,
        source: island.source,
        contact: vec3Tuple([island.contact.x, island.contact.y, island.contact.z]),
        baseZ: island.baseZ,
        ...(island.interior !== undefined ? { interior: island.interior } : {}),
        ...(island.startIsland ? { startIsland: true } : {}),
        ...(island.areaMm2 !== undefined ? { areaMm2: island.areaMm2 } : {}),
        ...(island.peakAreaMm2 !== undefined ? { peakAreaMm2: island.peakAreaMm2 } : {}),
        ...(island.isDetached ? { isDetached: true } : {}),
        ...(island.overhangAngleDeg !== undefined ? { overhangAngleDeg: island.overhangAngleDeg } : {}),
        ...(island.maxZ !== undefined ? { maxZ: island.maxZ } : {}),
        ...(island.steepFlat ? { steepFlat: true } : {}),
        ...(island.surfaceNormal
            ? { surfaceNormal: vec3Tuple([island.surfaceNormal.x, island.surfaceNormal.y, island.surfaceNormal.z]) }
            : {}),
        ...(island.layerSpan ? { layerSpan: [island.layerSpan[0], island.layerSpan[1]] } : {}),
        ...(island.triangleIds?.length ? { triangleIds: island.triangleIds } : {}),
        ...(island.perimeterLoops?.some((loop) => loop.length >= 2)
            ? { perimeterLoops: island.perimeterLoops }
            : {}),
        ...(island.contactVoxels && n > 0 ? (() => {
            const xyBase64 = float32BufferToBase64(vox!.xy, n * 2);
            const zBase64 = vox!.z ? float32BufferToBase64(vox!.z, n) : null;
            return {
                contactVoxels: {
                    count: n,
                    ...(xyBase64
                        ? { xyBase64 }
                        : { xy: Array.from(vox!.xy.subarray(0, n * 2)) }),
                    ...(zBase64
                        ? { zBase64 }
                        : vox!.z
                            ? { z: Array.from(vox!.z.subarray(0, n)) }
                            : {}),
                },
            };
        })() : {}),
        ...(island.maxCantileverStandoffMm !== undefined
            ? { maxCantileverStandoffMm: island.maxCantileverStandoffMm }
            : {}),
        ...(island.coreBackedFraction !== undefined
            ? { coreBackedFraction: island.coreBackedFraction }
            : {}),
        ...(island.prominenceMm !== undefined ? { prominenceMm: island.prominenceMm } : {}),
        ...(island.class !== undefined ? { class: island.class } : {}),
        ...(island.matchedWith !== undefined && island.matchedWith !== null
            ? { matchedWith: island.matchedWith }
            : {}),
        ...(island.subApexes?.length
            ? { subApexes: island.subApexes.map((ap) => vec3Tuple([ap.x, ap.y, ap.z])) }
            : {}),
        ...(island.coveredByOverhangId !== undefined
            ? { coveredByOverhangId: island.coveredByOverhangId }
            : {}),
        ...(island.persistenceMm !== undefined ? { persistenceMm: island.persistenceMm } : {}),
        ...(island.basinAreaMm2 !== undefined ? { basinAreaMm2: island.basinAreaMm2 } : {}),
    };
}

const NATIVE_CANDIDATE_VOXEL_LIMIT = 2_000_000;

export interface NativeGapFillSpanCacheEntry {
    tipCount: number;
    cell: { x: number; y: number; z: number };
    spanMm: number;
}

export interface NativeGapFillRegionRequest {
    island: DetectedIsland;
    radiusMm: number;
    checkPerPointStandoff: boolean;
    regionStandoffLimit: number;
    spanCacheHas: boolean;
    spanCacheEntry: NativeGapFillSpanCacheEntry | null;
}

export interface NativeBuildGapFillCandidatesRequest {
    regions: readonly NativeGapFillRegionRequest[];
    tips: ReadonlyArray<{ x: number; y: number; z: number }>;
    settings: {
        areaPerSupportMm2: number;
        coverageTarget: number;
        minClusterMm2?: number;
        minCandidatesPerRegion: number;
        includeNonOverhang: boolean;
        source: string;
        idPrefix?: string;
        layerHeightMm: number;
        microAttractors: readonly DetectedIsland[];
        claimedMicroIds: ReadonlySet<string> | readonly string[];
    };
}

export interface NativeGapFillCandidate {
    id: string;
    tipPos: { x: number; y: number; z: number };
    tipNormal: { x: number; y: number; z: number };
    modelId: string;
    source: string;
    islandAreaMm2: number;
    zHeight: number;
    priority: number;
    gridPoint: boolean;
    interior?: boolean;
    snappedMicroIslandId?: string;
}

export interface NativeGapFillSpanCacheWrite {
    entry: NativeGapFillSpanCacheEntry | null;
}

export interface NativeGapFillRegionResult {
    id: string;
    emitted: boolean;
    spanCacheWrite?: NativeGapFillSpanCacheWrite;
}

export interface NativeBuildGapFillCandidatesResult {
    candidates: NativeGapFillCandidate[];
    claimedMicroIds: string[];
    regions: NativeGapFillRegionResult[];
}

export function buildGapFillCandidatesNative(
    mesh: THREE.Mesh | undefined,
    request: NativeBuildGapFillCandidatesRequest,
): NativeBuildGapFillCandidatesResult | null {
    if (!mesh || !canUseNativeRpc() || request.regions.length === 0) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const idPrefix = request.settings.idPrefix;
    let voxelCount = 0;
    for (const region of request.regions) voxelCount += region.island.contactVoxels?.count ?? 0;
    if (voxelCount > NATIVE_CANDIDATE_VOXEL_LIMIT) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'build_gap_fill_candidates',
        cacheKey,
        regions: request.regions.map((region) => {
            const cached = region.spanCacheEntry;
            return {
                island: serializeIslandForCandidateGeneration(region.island),
                radiusMm: region.radiusMm,
                checkPerPointStandoff: region.checkPerPointStandoff,
                regionStandoffLimit: region.regionStandoffLimit,
                spanCacheHas: region.spanCacheHas,
                ...(region.spanCacheHas && cached
                    ? {
                        spanCacheEntry: {
                            tipCount: cached.tipCount,
                            cell: vec3Tuple([cached.cell.x, cached.cell.y, cached.cell.z]),
                            spanMm: cached.spanMm,
                        },
                    }
                    : {}),
            };
        }),
        tips: request.tips.map((tip) => vec3Tuple([tip.x, tip.y, tip.z])),
        settings: {
            areaPerSupportMm2: request.settings.areaPerSupportMm2,
            coverageTarget: request.settings.coverageTarget,
            ...(request.settings.minClusterMm2 !== undefined
                ? { minClusterMm2: request.settings.minClusterMm2 }
                : {}),
            minCandidatesPerRegion: request.settings.minCandidatesPerRegion,
            includeNonOverhang: request.settings.includeNonOverhang,
            source: request.settings.source,
            ...(idPrefix ? { idPrefix } : {}),
            layerHeightMm: request.settings.layerHeightMm,
            microAttractors: request.settings.microAttractors.map(serializeIslandForCandidateGeneration),
            claimedMicroIds: [...request.settings.claimedMicroIds],
        },
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as Partial<NativeBuildGapFillCandidatesResult>;
    if (
        !Array.isArray(result.candidates)
        || !Array.isArray(result.claimedMicroIds)
        || !Array.isArray(result.regions)
    ) {
        return null;
    }
    return {
        candidates: result.candidates,
        claimedMicroIds: result.claimedMicroIds,
        regions: result.regions,
    };
}

export function generateCandidatesNative(
    mesh: THREE.Mesh | undefined,
    request: NativeGenerateCandidatesRequest,
): NativeGenerateCandidatesResult | null {
    if (!mesh || !canUseNativeRpc()) return null;
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;
    const allIslands = [...request.islands, ...request.microAttractors];
    let voxelCount = 0;
    for (const island of allIslands) voxelCount += island.contactVoxels?.count ?? 0;
    if (voxelCount > NATIVE_CANDIDATE_VOXEL_LIMIT) return null;
    const policy = request.policy;
    const response = sendRequest<RawSessionResponse>({
        op: 'generate_candidates',
        cacheKey,
        islands: request.islands.map(serializeIslandForCandidateGeneration),
        settings: {
            minIslandAreaMm2: request.settings.minIslandAreaMm2,
            gridAreaThresholdMm2: request.settings.gridAreaThresholdMm2,
            prioritizeIntersection: request.settings.prioritizeIntersection,
            supportAllIslands: policy.supportAllIslands,
            supportAllMinimaIslands: policy.supportAllMinimaIslands,
            suppressTrivialOverhangLedges: policy.suppressTrivialOverhangLedges,
            sOverhang: policy.sOverhang,
            minProminenceMm: policy.minProminenceMm,
            crowdRadiusXyMm: policy.crowdRadiusXyMm,
            crowdRadiusZMm: policy.crowdRadiusZMm,
            layerHeightMm: request.layerHeightMm && request.layerHeightMm > 0
                ? request.layerHeightMm
                : policy.layerHeightMm,
            resinModulusMpa: policy.resinModulusMpa,
            smallIslandTipDiameterMm: request.smallIslandTipDiameterMm,
            modelMinZ: request.modelMinZ,
            ...(request.baseWindowMm !== undefined ? { baseWindowMm: request.baseWindowMm } : {}),
            microAttractors: request.microAttractors.map(serializeIslandForCandidateGeneration),
            claimedMicroIds: [...request.claimedMicroIds],
            blockedTriangleIndices: [...request.blockedTriangleIndices],
        },
    });
    if (!response || response.status !== 0 || !response.result) {
        if (response && response.status !== 0) warnOnce(errorDetail(response));
        return null;
    }
    const result = response.result as Partial<NativeGenerateCandidatesResult>;
    if (!Array.isArray(result.candidates) || !Array.isArray(result.claimedMicroIds)) return null;
    return {
        candidates: result.candidates,
        claimedMicroIds: result.claimedMicroIds,
    };
}

export function applyPlacementDelta(
    draft: SupportState,
    delta: PlacementSessionDelta | null | undefined,
    tipIndex: PlacedTipSpatialIndex | null | undefined,
    defaultTipDiameterMm: number,
    settings?: SupportSettings,
): SupportState {
    if (!delta || !Array.isArray(delta.ops) || delta.ops.length === 0) return draft;
    const wasOwned = isOwnedDraft(draft);
    let next = !wasOwned && delta.ops.length > 1 ? createOwnedDraft(draft) : draft;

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
    if (!wasOwned && isOwnedDraft(next)) {
        return sealOwnedDraft(next);
    }
    return next;
}
