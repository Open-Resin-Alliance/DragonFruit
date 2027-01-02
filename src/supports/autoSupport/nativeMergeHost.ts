/**
 * Worker-side native merge-host selector.
 *
 * The JS planner still builds and caches the merge-host spatial index, runs
 * the 3x3 cell query, filters by model/origin and sorts candidates by `seq`.
 * This wrapper hands that ordered candidate list to the Rust
 * `find_merge_host` op, which scores host tips and joints exactly like the JS
 * loop in `findMergeHost`. Any transport failure, disabled bridge or malformed
 * response returns null so the caller keeps the JS scoring loop unchanged.
 */
import { SUPPORT_TYPES, type SupportTypeId } from '../supportTypeRegistry';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const FIND_MERGE_HOST_OP = 'find_merge_host';
const FIND_MERGE_HOST_FULL_OP = 'find_merge_host_full';
/** The response carries one host match, so a small fixed buffer is enough. */
const FIND_MERGE_HOST_RESPONSE_MAX_BYTES = 4096;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const SUPPORT_TYPE_IDS = new Set<string>(SUPPORT_TYPES.map((descriptor) => descriptor.id));

export interface NativeMergeHostVec3 {
    x: number;
    y: number;
    z: number;
}

export interface NativeMergeHostCandidate {
    hostTypeId: SupportTypeId;
    hostId: string;
    tipPos?: NativeMergeHostVec3;
    jointPositions: ReadonlyArray<NativeMergeHostVec3>;
    maxSpanMm: number;
}

export interface NativeFindMergeHostInput {
    tipPos: NativeMergeHostVec3;
    modelId: string;
    reachMm: number;
    loadWeight: number;
    candidates: ReadonlyArray<NativeMergeHostCandidate>;
}

export interface NativeFindMergeHostFullInput {
    sessionId: number;
    expectedVersion: number;
    tipPos: NativeMergeHostVec3;
    modelId: string;
    reachMm: number;
    loadWeight: number;
}

export interface NativeMergeHostMatch {
    hostTypeId: SupportTypeId;
    hostId: string;
    tipPos: NativeMergeHostVec3;
}

/** A completed native query; `host` is null when no host is in reach. */
export interface NativeMergeHostQueryResult {
    host: NativeMergeHostMatch | null;
}

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native merge host request failed', detail);
    else console.warn('[AutoSupport] native merge host request failed');
}

/** True when the worker's sync native RPC bridge is active. */
export function canUseNativeMergeHost(): boolean {
    return canUseNativeRpc();
}

function finiteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isSupportTypeId(value: string): value is SupportTypeId {
    return SUPPORT_TYPE_IDS.has(value);
}

function parseVec3(value: unknown): NativeMergeHostVec3 | null {
    if (!value || typeof value !== 'object') return null;
    if (!('x' in value) || !('y' in value) || !('z' in value)) return null;
    const { x, y, z } = value;
    if (!finiteNumber(x) || !finiteNumber(y) || !finiteNumber(z)) return null;
    return { x, y, z };
}

function parseMatch(value: unknown): NativeMergeHostMatch | null {
    if (!value || typeof value !== 'object') return null;
    if (!('hostTypeId' in value) || !('hostId' in value) || !('tipPos' in value)) return null;
    const { hostTypeId, hostId, tipPos } = value;
    if (typeof hostTypeId !== 'string' || !isSupportTypeId(hostTypeId)) return null;
    if (typeof hostId !== 'string' || hostId.length === 0) return null;
    const parsedTipPos = parseVec3(tipPos);
    if (!parsedTipPos) return null;
    return { hostTypeId, hostId, tipPos: parsedTipPos };
}

function decodeMergeHostResponse(bytes: Uint8Array): NativeMergeHostQueryResult | null {
    try {
        const decoded: unknown = JSON.parse(TEXT_DECODER.decode(bytes));
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)
            || !('status' in decoded) || typeof decoded.status !== 'number') {
            warnOnce('malformed native merge host response');
            return null;
        }
        if (decoded.status === 1) return null;
        if (decoded.status !== 0) {
            warnOnce(
                'error' in decoded && typeof decoded.error === 'string'
                    ? decoded.error
                    : `status ${decoded.status}`,
            );
            return null;
        }
        if (!('result' in decoded)) return null;
        const result = decoded.result;
        if (!result || typeof result !== 'object' || Array.isArray(result) || !('host' in result)) {
            return null;
        }
        const host = result.host;
        if (host === null || host === undefined) return { host: null };
        const match = parseMatch(host);
        if (!match) {
            warnOnce('malformed native merge host result');
            return null;
        }
        return { host: match };
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}

/**
 * Ask Rust to run the complete `findMergeHost` query against a session draft
 * synced to `expectedVersion`. Returns null when native is unavailable, the
 * request fails, the response is malformed, or the session mirror is stale;
 * otherwise `{ host }` (with a null host for a real miss) so the caller skips
 * the JS fallback index.
 */
export function findMergeHostFullNative(
    input: NativeFindMergeHostFullInput,
): NativeMergeHostQueryResult | null {
    if (!canUseNativeRpc() || !isSingleItemNativeRpcEnabled()) return null;
    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify({
                op: FIND_MERGE_HOST_FULL_OP,
                sessionId: input.sessionId,
                expectedVersion: input.expectedVersion,
                tipPos: input.tipPos,
                modelId: input.modelId,
                reachMm: input.reachMm,
                loadWeight: input.loadWeight,
            })),
            FIND_MERGE_HOST_RESPONSE_MAX_BYTES,
        );
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
    if (!bytes) {
        warnOnce('native RPC bridge returned no response');
        return null;
    }
    return decodeMergeHostResponse(bytes);
}

/**
 * Ask Rust to score an ordered, prefiltered merge-host candidate list.
 * Returns null when native is unavailable, the request fails, the response is
 * malformed, or no candidate is in reach; callers fall back to their JS loop.
 */
export function findMergeHostNative(input: NativeFindMergeHostInput): NativeMergeHostMatch | null {
    if (!canUseNativeRpc() || !isSingleItemNativeRpcEnabled() || input.candidates.length === 0) return null;

    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify({
                op: FIND_MERGE_HOST_OP,
                tipPos: input.tipPos,
                modelId: input.modelId,
                reachMm: input.reachMm,
                loadWeight: input.loadWeight,
                candidates: input.candidates,
            })),
            FIND_MERGE_HOST_RESPONSE_MAX_BYTES,
        );
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
    if (!bytes) {
        warnOnce('native RPC bridge returned no response');
        return null;
    }

    const decoded = decodeMergeHostResponse(bytes);
    if (!decoded || !decoded.host) return null;
    return decoded.host;
}
