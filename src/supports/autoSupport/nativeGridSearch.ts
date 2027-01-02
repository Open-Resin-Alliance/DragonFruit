/**
 * Worker-side sync client for the native grid host-search orchestration
 * (`resolve_grid_host_search`): host index construction, near-node hosts,
 * node/near-host attachment, and neighbour search in one RPC round trip.
 *
 * Mirrors `nativePlacementSession.ts`'s tiny request/response transport
 * without importing its private helpers. When the bridge or native geometry is
 * unavailable every call returns null so `gridPlacement.ts` runs its JS path.
 */
import type * as THREE from 'three';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';
import type {
    NativeGridAttachmentDecision,
    NativeGridAttachmentHost,
    NativeSelectGridAttachmentRequest,
} from './nativePlacementSession';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const PLACEMENT_SESSION_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

type Vec3Like = { x: number; y: number; z: number };
type Vec3Tuple = [number, number, number];

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native grid host search request failed', detail);
    else console.warn('[AutoSupport] native grid host search request failed');
}

interface SessionResponseBase {
    status: number;
    error?: string;
}

type RawSessionResponse = Record<string, unknown> & SessionResponseBase;

function errorDetail(response: SessionResponseBase): string {
    return response.error ?? `status ${response.status}`;
}

function vec3Tuple(value: Vec3Like): Vec3Tuple {
    return [value.x, value.y, value.z];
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
            warnOnce('malformed native grid host search response');
            return null;
        }
        return decoded as T;
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}

type GridAttachmentSettings = NativeSelectGridAttachmentRequest['settings'];

function gridAttachmentSettingsPayload(
    settings: GridAttachmentSettings,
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

export interface NativeResolveGridHostSearchRequest {
    hosts: readonly NativeGridAttachmentHost[];
    spacingMm: number;
    nodeKey: string;
    tipPos: Vec3Like;
    tipNormal: Vec3Like;
    modelId: string;
    minAngleDeg: number;
    attachStepMm: number;
    tipContactDiameterMm?: number;
    settings: GridAttachmentSettings;
}

export type NativeGridSearchOutcome =
    | 'attachment'
    | 'noHostSegment'
    | 'occupiedNoAttachment'
    | 'freeNode';

export interface NativeGridSearchHit {
    nodeKey: string;
    hostTypeId: string;
    hostId: string;
    decision: NativeGridAttachmentDecision;
}

export interface NativeGridSearchResult {
    outcome: NativeGridSearchOutcome;
    attachment: NativeGridSearchHit | null;
    neighborDecision: NativeGridSearchHit | null;
}

function parseHit(raw: unknown): NativeGridSearchHit | null {
    if (!raw || typeof raw !== 'object') return null;
    const record = raw as Record<string, unknown>;
    if (typeof record.nodeKey !== 'string'
        || typeof record.hostTypeId !== 'string'
        || typeof record.hostId !== 'string'
        || !record.decision
        || typeof record.decision !== 'object') {
        return null;
    }
    return {
        nodeKey: record.nodeKey,
        hostTypeId: record.hostTypeId,
        hostId: record.hostId,
        decision: record.decision as NativeGridAttachmentDecision,
    };
}

export function resolveGridHostSearchNative(
    mesh: THREE.Mesh | undefined,
    request: NativeResolveGridHostSearchRequest,
): NativeGridSearchResult | null {
    if (!mesh || !canUseNativeRpc() || !isSingleItemNativeRpcEnabled() || request.hosts.length === 0) return null;
    let cacheKey: string | undefined;
    try {
        cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    } catch {
        return null;
    }
    if (!cacheKey) return null;
    const response = sendRequest<RawSessionResponse>({
        op: 'resolve_grid_host_search',
        cacheKey,
        hosts: request.hosts.map((host) => ({
            hostTypeId: host.hostTypeId,
            hostId: host.hostId,
            hostEntity: host.hostEntity,
            hostRootPos: vec3Tuple(host.hostRootPos),
        })),
        spacingMm: request.spacingMm,
        nodeKey: request.nodeKey,
        tipPos: vec3Tuple(request.tipPos),
        tipNormal: vec3Tuple(request.tipNormal),
        modelId: request.modelId,
        minAngleDeg: request.minAngleDeg,
        attachStepMm: request.attachStepMm,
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
        outcome?: unknown;
        attachment?: unknown;
        neighborDecision?: unknown;
    };
    const outcome = result.outcome;
    if (outcome !== 'attachment'
        && outcome !== 'noHostSegment'
        && outcome !== 'occupiedNoAttachment'
        && outcome !== 'freeNode') {
        warnOnce('malformed native grid host search outcome');
        return null;
    }
    const attachment = parseHit(result.attachment);
    const neighborDecision = parseHit(result.neighborDecision);
    if (outcome === 'attachment' && !attachment) return null;
    if (outcome !== 'attachment' && attachment) return null;
    return { outcome, attachment, neighborDecision };
}
