/**
 * Worker-side sync client for the combined native merge-host flow
 * (`resolve_merge_member`): `findMergeHost` + the steep-knot scan + the
 * leaf/branch member build in one session-backed op.
 *
 * `placeOneCandidate` replaces its staged merge-host calls with the one-shot
 * result; `null` is returned for an unavailable bridge, stale session, missing
 * geometry, failed request or malformed response so the caller falls back to
 * the existing staged native/JS path unchanged. A successful op with no host
 * returns `{ host: null, ... }`, and a host without a legal steep sample
 * returns `knot: null, refusal: 'noSteepAttachment'` with the diagnostic
 * angles, both definitive outcomes the JS path can act on without a retry.
 */
import { SUPPORT_TYPES, type SupportTypeId } from '../supportTypeRegistry';
import type { Branch, Knot, Leaf, Vec3 } from '../types';
import type { SizeOverrides } from './parameterSizing';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';
import type { NativeMergeHostMatch } from './nativeMergeHost';
import type { NativeMergeAttachmentKnot } from './nativeMergeAttachment';
import type {
    NativeBuildMergeMemberResult,
    NativeMergeMemberKind,
    NativeMergeMemberRefusalReason,
    NativeMergeMemberSettings,
} from './nativeMergeMember';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const RESOLVE_MERGE_MEMBER_OP = 'resolve_merge_member';
/** A branch with segments and joints fits comfortably in 256 KiB. */
const RESOLVE_MERGE_MEMBER_RESPONSE_MAX_BYTES = 256 * 1024;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const SUPPORT_TYPE_IDS = new Set<string>(SUPPORT_TYPES.map((descriptor) => descriptor.id));

export type NativeMergeFlowSource =
    | 'voxel'
    | 'minima'
    | 'intersection'
    | 'overhang'
    | 'stabilization'
    | 'reinforcement';

export type NativeMergeFlowRefusal = 'noSteepAttachment';

/** Inputs known at the `placeOneCandidate` merge-host branch. */
export interface NativeMergeFlowCandidateInput {
    candidateId: string;
    modelId: string;
    source: NativeMergeFlowSource;
    tipPos: Vec3;
    tipNormal: Vec3;
    /** `candidate.tipDiameterMm`; absent leaves the cone uncapped. */
    tipDiameterMm?: number;
    /** Current JS `gridHostIds` set; a winning host listed here is dropped. */
    gridHostIds: ReadonlyArray<string>;
    settings: NativeMergeMemberSettings;
}

/** Full request for `resolve_merge_member`. */
export interface NativeResolveMergeMemberInput extends NativeMergeFlowCandidateInput {
    sessionId: number;
    /** JS draft version the session was synced to before this query. */
    expectedVersion: number;
    cacheKey: string;
    reachMm: number;
    loadWeight: number;
}

export interface NativeResolveMergeMemberResult {
    host: NativeMergeHostMatch | null;
    knot: NativeMergeAttachmentKnot | null;
    maxRiseDeg: number;
    steepMinRiseDeg: number;
    /** Present whenever a knot was found; may itself hold a refusal reason. */
    memberResult: NativeBuildMergeMemberResult | null;
    /** `'noSteepAttachment'` when the host yielded no legal knot. */
    refusal: NativeMergeFlowRefusal | null;
}

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native merge flow request failed', detail);
    else console.warn('[AutoSupport] native merge flow request failed');
}

/** True when the worker's sync native RPC bridge is active. */
export function canUseNativeMergeFlow(): boolean {
    return canUseNativeRpc();
}

function finiteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function parseVec3(value: unknown): Vec3 | null {
    if (!value || typeof value !== 'object') return null;
    if (!('x' in value) || !('y' in value) || !('z' in value)) return null;
    const { x, y, z } = value;
    if (!finiteNumber(x) || !finiteNumber(y) || !finiteNumber(z)) return null;
    return { x, y, z };
}

function parseHostMatch(value: unknown): NativeMergeHostMatch | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!('hostTypeId' in value) || !('hostId' in value) || !('tipPos' in value)) return null;
    const { hostTypeId, hostId, tipPos } = value;
    if (typeof hostTypeId !== 'string' || !SUPPORT_TYPE_IDS.has(hostTypeId)) return null;
    if (typeof hostId !== 'string' || hostId.length === 0) return null;
    const parsedTip = parseVec3(tipPos);
    if (!parsedTip) return null;
    return {
        hostTypeId: hostTypeId as SupportTypeId,
        hostId,
        tipPos: parsedTip,
    };
}

function parseAttachmentKnot(value: unknown): NativeMergeAttachmentKnot | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!('segmentId' in value) || !('t' in value) || !('pos' in value)
        || !('diameter' in value) || !('hostSpanMm' in value)) return null;
    const { segmentId, t, pos, diameter, hostSpanMm } = value;
    if (typeof segmentId !== 'string' || segmentId.length === 0) return null;
    if (!finiteNumber(t) || !finiteNumber(diameter) || !finiteNumber(hostSpanMm)) return null;
    const parsedPos = parseVec3(pos);
    if (!parsedPos) return null;
    return { segmentId, t, pos: parsedPos, diameter, hostSpanMm };
}

function parseKnot(value: unknown): Knot | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!('id' in value) || !('parentShaftId' in value) || !('pos' in value)) return null;
    if (typeof value.id !== 'string' || typeof value.parentShaftId !== 'string') return null;
    const pos = parseVec3(value.pos);
    if (!pos) return null;
    const knot: Knot = { id: value.id, parentShaftId: value.parentShaftId, pos };
    if ('t' in value && value.t !== undefined) {
        if (!finiteNumber(value.t)) return null;
        knot.t = value.t;
    }
    if ('diameter' in value && value.diameter !== undefined) {
        if (!finiteNumber(value.diameter)) return null;
        knot.diameter = value.diameter;
    }
    return knot;
}

function parseMemberEntity(value: unknown, kind: NativeMergeMemberKind): Leaf | Branch | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) return null;
    if (typeof record.parentKnotId !== 'string' || record.parentKnotId.length === 0) return null;
    if (!record.contactCone || typeof record.contactCone !== 'object') return null;
    if (kind === 'leaf') return value as Leaf;
    if (!Array.isArray(record.segments) || record.segments.length === 0) return null;
    return value as Branch;
}

function parseSizingOverrides(value: unknown): SizeOverrides | null {
    if (value === null || value === undefined) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const keys = [
        'shaftDiameterMm',
        'tipContactDiameterMm',
        'tipBodyDiameterMm',
        'tipLengthMm',
        'tipPenetrationMm',
        'rootsDiameterMm',
    ] as const;
    const overrides: SizeOverrides = {};
    for (const key of keys) {
        const raw = record[key];
        if (raw === undefined) continue;
        if (!finiteNumber(raw)) return null;
        overrides[key] = raw;
    }
    return overrides;
}

function parseRefusalReason(value: unknown): NativeMergeMemberRefusalReason | null | undefined {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') return undefined;
    switch (value) {
        case 'knotAboveTip':
        case 'tooShallow':
        case 'leafCollision':
        case 'cantileverUnstable':
        case 'branchContactBlocked':
        case 'branchCollision':
        case 'departureUnstable':
        case 'capacity':
            return value;
        default:
            return undefined;
    }
}

function parseMemberResult(raw: unknown): NativeBuildMergeMemberResult | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const {
        memberKind,
        memberEntity,
        parentKnot,
        capacityBlocked,
        collisionBlocked,
        refusalReason,
        spanMm,
        angleDeg,
        knotDiameterMm,
        departureAngleDeg,
        maxAngleDeg,
        sizingOverrides,
    } = raw as Record<string, unknown>;

    if (memberKind !== null && memberKind !== undefined
        && memberKind !== 'leaf' && memberKind !== 'branch') {
        warnOnce('malformed native merge flow member kind');
        return null;
    }
    const kind: NativeMergeMemberKind | null = memberKind ?? null;
    if (typeof capacityBlocked !== 'boolean' || typeof collisionBlocked !== 'boolean') {
        warnOnce('malformed native merge flow member gates');
        return null;
    }
    if (!finiteNumber(spanMm) || !finiteNumber(angleDeg) || !finiteNumber(knotDiameterMm)) {
        warnOnce('malformed native merge flow member metrics');
        return null;
    }
    if (departureAngleDeg !== null && departureAngleDeg !== undefined
        && !finiteNumber(departureAngleDeg)) {
        warnOnce('malformed native merge flow member departure angle');
        return null;
    }
    if (maxAngleDeg !== null && maxAngleDeg !== undefined && !finiteNumber(maxAngleDeg)) {
        warnOnce('malformed native merge flow member max angle');
        return null;
    }
    const reason = parseRefusalReason(refusalReason);
    if (reason === undefined) {
        warnOnce('malformed native merge flow member refusal reason');
        return null;
    }

    let parsedParentKnot: Knot | null = null;
    if (parentKnot !== null && parentKnot !== undefined) {
        parsedParentKnot = parseKnot(parentKnot);
        if (!parsedParentKnot) {
            warnOnce('malformed native merge flow member parent knot');
            return null;
        }
    }

    let parsedEntity: Leaf | Branch | null = null;
    if (memberEntity !== null && memberEntity !== undefined) {
        if (!kind) {
            warnOnce('malformed native merge flow member entity without kind');
            return null;
        }
        parsedEntity = parseMemberEntity(memberEntity, kind);
        if (!parsedEntity) {
            warnOnce('malformed native merge flow member entity');
            return null;
        }
    }

    const parsedOverrides = parseSizingOverrides(sizingOverrides);
    if (sizingOverrides !== null && sizingOverrides !== undefined && !parsedOverrides) {
        warnOnce('malformed native merge flow member sizing overrides');
        return null;
    }

    return {
        memberKind: kind,
        memberEntity: parsedEntity,
        parentKnot: parsedParentKnot,
        capacityBlocked,
        collisionBlocked,
        refusalReason: reason,
        spanMm,
        angleDeg,
        knotDiameterMm,
        departureAngleDeg: departureAngleDeg ?? null,
        maxAngleDeg: maxAngleDeg ?? null,
        sizingOverrides: parsedOverrides,
    };
}

function parseResult(raw: unknown): NativeResolveMergeMemberResult | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    if (!finiteNumber(record.maxRiseDeg) || !finiteNumber(record.steepMinRiseDeg)) {
        warnOnce('malformed native merge flow diagnostics');
        return null;
    }
    if (!('host' in record) || !('knot' in record) || !('memberResult' in record)) {
        warnOnce('malformed native merge flow response shape');
        return null;
    }

    let host: NativeMergeHostMatch | null = null;
    if (record.host !== null && record.host !== undefined) {
        host = parseHostMatch(record.host);
        if (!host) {
            warnOnce('malformed native merge flow host');
            return null;
        }
    }

    let knot: NativeMergeAttachmentKnot | null = null;
    if (record.knot !== null && record.knot !== undefined) {
        knot = parseAttachmentKnot(record.knot);
        if (!knot) {
            warnOnce('malformed native merge flow knot');
            return null;
        }
    }

    let memberResult: NativeBuildMergeMemberResult | null = null;
    if (record.memberResult !== null && record.memberResult !== undefined) {
        memberResult = parseMemberResult(record.memberResult);
        if (!memberResult) return null;
    }

    let refusal: NativeMergeFlowRefusal | null = null;
    if (record.refusal !== null && record.refusal !== undefined) {
        if (record.refusal !== 'noSteepAttachment') {
            warnOnce('malformed native merge flow refusal');
            return null;
        }
        refusal = record.refusal;
    }

    const maxRiseDeg = record.maxRiseDeg;
    const steepMinRiseDeg = record.steepMinRiseDeg;
    if (!host) {
        if (knot || memberResult || refusal) {
            warnOnce('malformed native merge flow host miss');
            return null;
        }
    } else if (!knot) {
        if (memberResult || refusal !== 'noSteepAttachment') {
            warnOnce('malformed native merge flow knot miss');
            return null;
        }
    } else if (refusal !== null || !memberResult) {
        warnOnce('malformed native merge flow member result');
        return null;
    }

    return {
        host,
        knot,
        maxRiseDeg,
        steepMinRiseDeg,
        memberResult,
        refusal,
    };
}

/**
 * Ask Rust to run the complete merge-host placement chain for one candidate
 * against the session draft synced to `expectedVersion`. Returns null when
 * native is unavailable, the session is stale, geometry is missing, the
 * request fails or the response is malformed; callers fall back to the staged
 * `find_merge_host_full` + `find_merge_attachment_knot` + `build_merge_member`
 * (and JS) path unchanged.
 */
export function resolveMergeMemberNative(
    input: NativeResolveMergeMemberInput,
): NativeResolveMergeMemberResult | null {
    if (!canUseNativeRpc() || !isSingleItemNativeRpcEnabled()) return null;
    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify({
                op: RESOLVE_MERGE_MEMBER_OP,
                sessionId: input.sessionId,
                expectedVersion: input.expectedVersion,
                cacheKey: input.cacheKey,
                candidateId: input.candidateId,
                modelId: input.modelId,
                source: input.source,
                tipPos: input.tipPos,
                tipNormal: input.tipNormal,
                ...(input.tipDiameterMm !== undefined
                    ? { tipDiameterMm: input.tipDiameterMm }
                    : {}),
                reachMm: input.reachMm,
                loadWeight: input.loadWeight,
                gridHostIds: [...input.gridHostIds],
                settings: input.settings,
            })),
            RESOLVE_MERGE_MEMBER_RESPONSE_MAX_BYTES,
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
            warnOnce('malformed native merge flow response');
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
        return parseResult(decoded.result);
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}
