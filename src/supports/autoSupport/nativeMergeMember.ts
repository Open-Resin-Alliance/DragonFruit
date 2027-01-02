/**
 * Worker-side sync client for the native merge-host member build
 * (`build_merge_member`): the leaf/branch decision and build that follows
 * `find_merge_host` + `find_merge_attachment_knot` in `placeOneCandidate`.
 *
 * Receives the resolved host knot plus the active sizing band / live settings
 * snapshot, and returns the built `Leaf` or `Branch` entity (or the refusal
 * flags) from Rust. Mirrors `nativeCavityBridge.ts`: a tiny JSON RPC over
 * `auto_support_placement_session_raw` with no persistent-session lifecycle.
 * Any transport failure, disabled bridge, missing native geometry or malformed
 * response returns null so the caller keeps its JS path unchanged.
 *
 * Not covered by this op (JS-side draft work): knot-id allocation, attachment
 * counting (pass `host.attachmentCount`), draft insertion, tip-index commit,
 * settings-hex encoding (`sizingOverrides` is returned for
 * `applySizingOverridesToSettings`), and the standalone-trunk fallback when
 * the merge member is refused.
 */
import * as THREE from 'three';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import type { Branch, Knot, Leaf, SupportOrigin, Vec3 } from '../types';
import type { SizeOverrides } from './parameterSizing';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const BUILD_MERGE_MEMBER_OP = 'build_merge_member';
/** A branch with segments and joints fits comfortably in 256 KiB. */
const BUILD_MERGE_MEMBER_RESPONSE_MAX_BYTES = 256 * 1024;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface NativeMergeMemberSettings {
    /** `activeSizingBand(auto).shaftDiameterMm`. */
    shaftDiameterMm: number;
    /** `activeSizingBand(auto).tipContactDiameterMm`. */
    tipContactDiameterMm: number;
    /** `activeSizingBand(auto).tipLengthMm`. */
    tipLengthMm: number;
    /** `activeSizingBand(auto).tipPenetrationMm`. */
    tipPenetrationMm: number;
    /** `activeSizingBand(auto).rootDiameterMm`. */
    rootsDiameterMm?: number;
    /** Live `settings.tip.bodyDiameterMm` (branch cone search). */
    tipBodyDiameterMm?: number;
    /** Live `settings.tip.coneAngleMode ?? 'normal'`. */
    tipConeAngleMode?: string;
    /** Live `settings.tip.adaptiveConeAngleOffsetDeg ?? 30`. */
    tipAdaptiveConeAngleOffsetDeg?: number;
    /** `resolveEffectiveAutoNormalSynthesis(auto, ...).leafCapOrbit`. */
    leafCapOrbit?: boolean;
    /** `resolveEffectiveAutoNormalSynthesis(auto, ...).leafRimSlackDeg`. */
    leafRimSlackDeg?: number;
    /** `memberMaxAngleFromVerticalDeg(gridEnabled)` — resolved in JS. */
    memberMaxAngleFromVerticalDeg?: number;
    /** `auto.memberHostShaftRatio ?? live ?? 0.7`. */
    memberHostShaftRatio?: number;
    /** `auto.maxAttachmentsPerTrunk ?? 12`; omitted/null -> 12, <= 0 disables. */
    maxAttachmentsPerTrunk?: number | null;
    /** Support-blocker mask triangles (`isSupportBlockedContactPoint`). */
    blockedTriangleIndices?: ReadonlyArray<number>;
}

export interface NativeMergeMemberHost {
    hostId: string;
    /** `countAttachmentsOnHost(hostTypeId, hostId, draft)` at call time. */
    attachmentCount: number;
}

export interface NativeMergeMemberKnot {
    /** `freeKnotId(draft, 'auto-merge-<candidateId>')`; generated when omitted. */
    id?: string;
    pos: Vec3;
    /** Raw host segment diameter (`find_merge_attachment_knot`'s `diameter`). */
    diameterMm?: number;
    segmentId?: string;
    t?: number;
}

export interface NativeBuildMergeMemberInput {
    modelId: string;
    tipPos: Vec3;
    tipNormal: Vec3;
    /** `candidate.tipDiameterMm`; absent leaves the cone uncapped. */
    tipDiameterMm?: number;
    host: NativeMergeMemberHost;
    knot: NativeMergeMemberKnot;
    /** `hostedOriginForSource(candidate.source)`. */
    origin?: SupportOrigin;
    settings: NativeMergeMemberSettings;
}

export type NativeMergeMemberKind = 'leaf' | 'branch';

export type NativeMergeMemberRefusalReason =
    | 'knotAboveTip'
    | 'tooShallow'
    | 'leafCollision'
    | 'cantileverUnstable'
    | 'branchContactBlocked'
    | 'branchCollision'
    | 'departureUnstable'
    | 'capacity';

export interface NativeBuildMergeMemberResult {
    /** `"leaf"`/`"branch"` once the span decision reached a kind, else null. */
    memberKind: NativeMergeMemberKind | null;
    /** Built entity, present only when ready to commit. */
    memberEntity: Leaf | Branch | null;
    /** Resolved knot with the +0.125 render offset. */
    parentKnot: Knot | null;
    capacityBlocked: boolean;
    collisionBlocked: boolean;
    refusalReason: NativeMergeMemberRefusalReason | null;
    /** Knot -> tip 3D span (`leafSpanMm`). */
    spanMm: number;
    /** Knot -> tip chord angle from vertical. */
    angleDeg: number;
    /** Raw host segment diameter used as cone body / branch host floor. */
    knotDiameterMm: number;
    /** Branch first-shaft departure angle from vertical. */
    departureAngleDeg: number | null;
    /** Branch chord stability limit (`maxMergeAngleDeg`). */
    maxAngleDeg: number | null;
    /** Overrides for `applySizingOverridesToSettings` (settingsCodeHex). */
    sizingOverrides: SizeOverrides | null;
}

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native merge member request failed', detail);
    else console.warn('[AutoSupport] native merge member request failed');
}

/** True when the worker can reach native geometry for this mesh. */
export function isNativeMergeMemberAvailable(mesh: THREE.Mesh | undefined): boolean {
    if (!mesh || !canUseNativeRpc()) return false;
    try {
        return Boolean(getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey);
    } catch {
        return false;
    }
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

function parseResult(raw: unknown): NativeBuildMergeMemberResult | null {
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
        warnOnce('malformed native merge member kind');
        return null;
    }
    const kind: NativeMergeMemberKind | null = memberKind ?? null;
    if (typeof capacityBlocked !== 'boolean' || typeof collisionBlocked !== 'boolean') {
        warnOnce('malformed native merge member gates');
        return null;
    }
    if (!finiteNumber(spanMm) || !finiteNumber(angleDeg) || !finiteNumber(knotDiameterMm)) {
        warnOnce('malformed native merge member metrics');
        return null;
    }
    if (departureAngleDeg !== null && departureAngleDeg !== undefined && !finiteNumber(departureAngleDeg)) {
        warnOnce('malformed native merge member departure angle');
        return null;
    }
    if (maxAngleDeg !== null && maxAngleDeg !== undefined && !finiteNumber(maxAngleDeg)) {
        warnOnce('malformed native merge member max angle');
        return null;
    }
    const reason = parseRefusalReason(refusalReason);
    if (reason === undefined) {
        warnOnce('malformed native merge member refusal reason');
        return null;
    }

    let parsedParentKnot: Knot | null = null;
    if (parentKnot !== null && parentKnot !== undefined) {
        parsedParentKnot = parseKnot(parentKnot);
        if (!parsedParentKnot) {
            warnOnce('malformed native merge member parent knot');
            return null;
        }
    }

    let parsedEntity: Leaf | Branch | null = null;
    if (memberEntity !== null && memberEntity !== undefined) {
        if (!kind) {
            warnOnce('malformed native merge member entity without kind');
            return null;
        }
        parsedEntity = parseMemberEntity(memberEntity, kind);
        if (!parsedEntity) {
            warnOnce('malformed native merge member entity');
            return null;
        }
    }

    const parsedOverrides = parseSizingOverrides(sizingOverrides);
    if (sizingOverrides !== null && sizingOverrides !== undefined && !parsedOverrides) {
        warnOnce('malformed native merge member sizing overrides');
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

/**
 * Ask Rust to decide and build the merge-host leaf/branch member for one
 * resolved knot. Returns null when native is unavailable, the geometry cache
 * key is missing, the request fails or the response is malformed; callers
 * fall back to the JS merge-host build unchanged.
 */
export function buildMergeMemberNative(
    mesh: THREE.Mesh | undefined,
    input: NativeBuildMergeMemberInput,
): NativeBuildMergeMemberResult | null {
    if (!mesh || !canUseNativeRpc() || !isSingleItemNativeRpcEnabled()) return null;
    let cacheKey: string | undefined;
    try {
        cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    } catch {
        return null;
    }
    if (!cacheKey) return null;

    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify({
                op: BUILD_MERGE_MEMBER_OP,
                cacheKey,
                modelId: input.modelId,
                tipPos: input.tipPos,
                tipNormal: input.tipNormal,
                ...(input.tipDiameterMm !== undefined
                    ? { tipDiameterMm: input.tipDiameterMm }
                    : {}),
                host: input.host,
                knot: {
                    ...(input.knot.id !== undefined ? { id: input.knot.id } : {}),
                    pos: input.knot.pos,
                    ...(input.knot.diameterMm !== undefined
                        ? { diameterMm: input.knot.diameterMm }
                        : {}),
                    ...(input.knot.segmentId !== undefined
                        ? { segmentId: input.knot.segmentId }
                        : {}),
                    ...(input.knot.t !== undefined ? { t: input.knot.t } : {}),
                },
                ...(input.origin !== undefined ? { origin: input.origin } : {}),
                settings: input.settings,
            })),
            BUILD_MERGE_MEMBER_RESPONSE_MAX_BYTES,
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
            warnOnce('malformed native merge member response');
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
        return parseResult(decoded.result);
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}
