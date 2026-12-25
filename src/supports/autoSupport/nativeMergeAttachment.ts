/**
 * Worker-side native merge attachment knot scan.
 *
 * The JS planner still resolves each host segment's world span through
 * `hostSegmentSpan`, decides leaf vs branch, checks capacity/collisions and
 * commits the member. This wrapper hands the resolved spans to the Rust
 * `find_merge_attachment_knot` op, which reproduces the steep-sample shaft walk
 * exactly. Any transport failure, disabled bridge or malformed response returns
 * null so the caller keeps the JS scan unchanged.
 */
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const FIND_MERGE_ATTACHMENT_KNOT_OP = 'find_merge_attachment_knot';
/** The response carries at most one knot, so a small fixed buffer is enough. */
const FIND_MERGE_ATTACHMENT_KNOT_RESPONSE_MAX_BYTES = 4096;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface NativeMergeAttachmentVec3 {
    x: number;
    y: number;
    z: number;
}

export interface NativeMergeAttachmentSegment {
    id: string;
    start: NativeMergeAttachmentVec3;
    end: NativeMergeAttachmentVec3;
    diameter?: number;
}

export interface NativeFindMergeAttachmentKnotInput {
    tipPos: NativeMergeAttachmentVec3;
    modelId: string;
    memberMaxAngleFromVerticalDeg: number;
    segments: ReadonlyArray<NativeMergeAttachmentSegment>;
}

export interface NativeMergeAttachmentKnot {
    segmentId: string;
    t: number;
    pos: NativeMergeAttachmentVec3;
    diameter: number;
    hostSpanMm: number;
}

export interface NativeMergeAttachmentResult {
    knot: NativeMergeAttachmentKnot | null;
    maxRiseDeg: number;
    steepMinRiseDeg: number;
}

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native merge attachment request failed', detail);
    else console.warn('[AutoSupport] native merge attachment request failed');
}

/** True when the worker's sync native RPC bridge is active. */
export function canUseNativeMergeAttachment(): boolean {
    return canUseNativeRpc();
}

function finiteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function parseVec3(value: unknown): NativeMergeAttachmentVec3 | null {
    if (!value || typeof value !== 'object') return null;
    if (!('x' in value) || !('y' in value) || !('z' in value)) return null;
    const { x, y, z } = value;
    if (!finiteNumber(x) || !finiteNumber(y) || !finiteNumber(z)) return null;
    return { x, y, z };
}

function parseKnot(value: unknown): NativeMergeAttachmentKnot | null {
    if (!value || typeof value !== 'object') return null;
    if (!('segmentId' in value) || !('t' in value) || !('pos' in value)
        || !('diameter' in value) || !('hostSpanMm' in value)) return null;
    const { segmentId, t, pos, diameter, hostSpanMm } = value;
    if (typeof segmentId !== 'string' || segmentId.length === 0) return null;
    if (!finiteNumber(t) || !finiteNumber(diameter) || !finiteNumber(hostSpanMm)) return null;
    const parsedPos = parseVec3(pos);
    if (!parsedPos) return null;
    return { segmentId, t, pos: parsedPos, diameter, hostSpanMm };
}

/**
 * Ask Rust to walk the merge host's resolved segment spans and pick the highest
 * legal knot below the candidate tip. Returns null when native is unavailable,
 * the request fails, the response is malformed, or there are no spans; callers
 * fall back to their JS scan. A successful scan with no legal knot returns a
 * result with `knot: null` (and the diagnostic `maxRiseDeg`).
 */
export function findMergeAttachmentKnotNative(
    input: NativeFindMergeAttachmentKnotInput,
): NativeMergeAttachmentResult | null {
    if (!canUseNativeRpc() || !isSingleItemNativeRpcEnabled() || input.segments.length === 0) return null;

    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify({
                op: FIND_MERGE_ATTACHMENT_KNOT_OP,
                tipPos: input.tipPos,
                modelId: input.modelId,
                memberMaxAngleFromVerticalDeg: input.memberMaxAngleFromVerticalDeg,
                segments: input.segments,
            })),
            FIND_MERGE_ATTACHMENT_KNOT_RESPONSE_MAX_BYTES,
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
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)
            || !('status' in decoded) || typeof decoded.status !== 'number') {
            warnOnce('malformed native merge attachment response');
            return null;
        }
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
        if (!result || typeof result !== 'object' || Array.isArray(result)
            || !('knot' in result) || !('maxRiseDeg' in result) || !('steepMinRiseDeg' in result)) {
            warnOnce('malformed native merge attachment result');
            return null;
        }
        const { knot, maxRiseDeg, steepMinRiseDeg } = result;
        if (!finiteNumber(maxRiseDeg) || !finiteNumber(steepMinRiseDeg)) {
            warnOnce('malformed native merge attachment result');
            return null;
        }
        if (knot === null || knot === undefined) {
            return { knot: null, maxRiseDeg, steepMinRiseDeg };
        }
        const parsedKnot = parseKnot(knot);
        if (!parsedKnot) {
            warnOnce('malformed native merge attachment knot');
            return null;
        }
        return { knot: parsedKnot, maxRiseDeg, steepMinRiseDeg };
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}
