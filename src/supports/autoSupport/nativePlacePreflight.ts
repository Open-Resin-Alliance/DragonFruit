/**
 * Worker-side native preflight for placement candidates
 * (`placeOneCandidate`, `src/supports/autoSupport/autoPlace.ts:3849-3945`).
 *
 * One JSON RPC to `auto_support_placement_session_raw` replaces the
 * per-candidate round trips for surface-normal resolution, moved-contact tip
 * capping, blocked-face rejection and the buried-tip check. Tip-conflict /
 * supersede (`PlacedTipSpatialIndex`) stays in JS.
 *
 * `preflightPlaceCandidateNative` resolves one candidate
 * (`preflight_place_candidate`); `preflightPlaceCandidatesNative` resolves a
 * whole wave in one request (`preflight_place_candidates_batch`), sharing the
 * batch-level settings/cap/synthesis so prefetch does not pay one RPC per
 * candidate.
 *
 * Mirrors `nativeMergeHost.ts` / `nativeCavityBridge.ts`: any missing mesh,
 * inactive bridge, missing native geometry, transport failure or malformed
 * response returns null so the caller keeps the JS preflight unchanged.
 */
import type * as THREE from 'three';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings } from '../Settings/state';
import type { SupportSettings } from '../Settings/types';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';
import { activeSizingBand, activeSizingBandForCandidate, smallIslandTipDiameterMm } from './parameterSizing';
import { AUTO_SUPPORT_CONSTRAINTS, MIN_CONTACT_TIP_DIAMETER_MM } from './settings';
import type { AutoSupportSettings } from './settings';
import { getSupportBlockedCount, getSupportBlockersVersion, snapshotSupportBlockers } from './supportBlockers';
import type { CandidatePoint, RejectReason } from './types';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const PREFLIGHT_OP = 'preflight_place_candidate';
const PREFLIGHT_BATCH_OP = 'preflight_place_candidates_batch';
const PREFLIGHT_RESPONSE_MAX_BYTES = 16 * 1024;
/** Per-candidate JSON result headroom (~300 B worst case today) for batches. */
const PREFLIGHT_BATCH_BYTES_PER_CANDIDATE = 1024;
/** Upper bound matching the placement-session transport buffer. */
const PREFLIGHT_BATCH_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_CONTACT_RADIUS_MM = 0.14;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface NativePreflightVec3 {
    x: number;
    y: number;
    z: number;
}

export interface NativePreflightCandidate {
    tipPos: NativePreflightVec3;
    tipNormal: NativePreflightVec3;
    source: CandidatePoint['source'];
    interior?: boolean;
    gridPoint?: boolean;
    tipDiameterMm?: number;
}

/** `synthesisOptions` slice read by `resolveSurfaceNormal`; defaults `"raw"`, `0.14`. */
export interface NativePreflightSynthesisOptions {
    mode?: string;
    contactRadiusMm?: number;
}

export interface NativePlacePreflightInput {
    modelId: string;
    candidate: NativePreflightCandidate;
    /** `preResolvedCandidates.has(candidate)` at the JS call site. */
    preResolved: boolean;
    /** `const auto = autoSettings ?? supportSettings.autoSupport ?? {}`. */
    autoSettings?: Partial<AutoSupportSettings>;
    /** `synthesisOptions` passed to `placeOneCandidate`. */
    synthesisOptions?: NativePreflightSynthesisOptions;
    /** Override for tests; defaults to the live support-blocker mask for `modelId`. */
    blockedTriangleIndices?: readonly number[];
}

export interface NativePlacePreflightResult {
    /** Effective contact point (post discrete-anchor keep). */
    tipPos: NativePreflightVec3;
    tipNormal: NativePreflightVec3;
    hit: boolean;
    preResolved: boolean;
    keepDiscreteAnchor: boolean;
    rawNormal?: NativePreflightVec3;
    synthesisRegime?: string;
    faceIndex?: number;
    capApplied: boolean;
    /** Effective `candidate.tipDiameterMm` after the shrink-only cap replacement. */
    tipDiameterMm?: number;
    blockedContact: boolean;
    unresolvedInsideMesh: boolean;
    rejectedReason?: RejectReason;
}

export interface NativePlacePreflightBatchItem {
    candidate: NativePreflightCandidate;
    /** `preResolvedCandidates.has(candidate)` at the JS call site. */
    preResolved: boolean;
    /** Per-candidate override; defaults to the batch `autoSettings`. */
    autoSettings?: Partial<AutoSupportSettings>;
    /** Per-candidate override; defaults to the batch `synthesisOptions`. */
    synthesisOptions?: NativePreflightSynthesisOptions;
    /** Per-candidate override; defaults to the batch blocker mask. */
    blockedTriangleIndices?: readonly number[];
    /**
     * Original JS candidate object this batch result may be reused for by
     * `placeOneCandidate`. Keyed by identity and validated against the
     * placement-time fingerprint, so copies/retries never inherit a stale hit.
     */
    cacheTarget?: CandidatePoint;
}

export interface NativePlacePreflightBatchInput {
    modelId: string;
    /** Candidates in placement order; results come back in the same order. */
    items: readonly NativePlacePreflightBatchItem[];
    /** `autoSettings` applied to every item without its own override. */
    autoSettings?: Partial<AutoSupportSettings>;
    /** `synthesisOptions` applied to every item without its own override. */
    synthesisOptions?: NativePreflightSynthesisOptions;
    /** Blocker-mask override applied to every item without its own override. */
    blockedTriangleIndices?: readonly number[];
}

export interface NativePlacePreflightCacheEntry {
    /** Canonical placement-input fingerprint the result was computed for. */
    fingerprint: string;
    result: NativePlacePreflightResult;
}

/**
 * Run-scoped reuse cache for batch preflight results. Keyed by the original
 * `CandidatePoint` object identity; each entry carries the fingerprint of the
 * effective request inputs so `placeOneCandidate` can prove its placement-time
 * inputs match before skipping the single preflight RPC. One instance per
 * `computeAutoSupportPlan` run (never module-global).
 */
export interface NativePlacePreflightCache {
    readonly entries: WeakMap<object, NativePlacePreflightCacheEntry>;
}

export function createNativePlacePreflightCache(): NativePlacePreflightCache {
    return { entries: new WeakMap() };
}

/** Cache lookup context for `preflightPlaceCandidateNative`. */
export interface NativePlacePreflightCacheContext {
    cache: NativePlacePreflightCache;
    /** Original candidate object the batch result was prefetched for. */
    candidate: CandidatePoint;
}

interface SessionResponseBase {
    status: number;
    error?: string;
    result?: unknown;
    results?: unknown;
}

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native place preflight request failed', detail);
    else console.warn('[AutoSupport] native place preflight request failed');
}

/** True when the worker can reach native geometry for this mesh. */
export function isNativePlacePreflightAvailable(mesh: THREE.Mesh | undefined): boolean {
    if (!mesh || !canUseNativeRpc()) return false;
    try {
        return Boolean(getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey);
    } catch {
        return false;
    }
}

function resolvePreflightCacheKey(mesh: THREE.Mesh | undefined): string | null {
    if (!mesh || !canUseNativeRpc()) return null;
    let cacheKey: string | undefined;
    try {
        cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    } catch {
        return null;
    }
    return cacheKey ?? null;
}

function finiteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function parseVec3(value: unknown): NativePreflightVec3 | null {
    if (Array.isArray(value)) {
        if (value.length !== 3 || !finiteNumber(value[0]) || !finiteNumber(value[1]) || !finiteNumber(value[2])) {
            return null;
        }
        return { x: value[0], y: value[1], z: value[2] };
    }
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    const { x, y, z } = record;
    if (!finiteNumber(x) || !finiteNumber(y) || !finiteNumber(z)) return null;
    return { x, y, z };
}

function parseResult(raw: unknown): NativePlacePreflightResult | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;

    const tipPos = parseVec3(record.tipPos);
    const tipNormal = parseVec3(record.tipNormal);
    if (!tipPos || !tipNormal) return null;

    const hit = record.hit;
    const preResolved = record.preResolved;
    const keepDiscreteAnchor = record.keepDiscreteAnchor;
    const capApplied = record.capApplied;
    const blockedContact = record.blockedContact;
    const unresolvedInsideMesh = record.unresolvedInsideMesh;
    if (
        typeof hit !== 'boolean'
        || typeof preResolved !== 'boolean'
        || typeof keepDiscreteAnchor !== 'boolean'
        || typeof capApplied !== 'boolean'
        || typeof blockedContact !== 'boolean'
        || typeof unresolvedInsideMesh !== 'boolean'
    ) {
        return null;
    }

    let rawNormal: NativePreflightVec3 | undefined;
    if (record.rawNormal !== undefined && record.rawNormal !== null) {
        const parsed = parseVec3(record.rawNormal);
        if (!parsed) return null;
        rawNormal = parsed;
    }

    let synthesisRegime: string | undefined;
    if (record.synthesisRegime !== undefined && record.synthesisRegime !== null) {
        if (typeof record.synthesisRegime !== 'string') return null;
        synthesisRegime = record.synthesisRegime;
    }

    let faceIndex: number | undefined;
    if (record.faceIndex !== undefined && record.faceIndex !== null) {
        if (typeof record.faceIndex !== 'number' || !Number.isInteger(record.faceIndex) || record.faceIndex < 0) {
            return null;
        }
        faceIndex = record.faceIndex;
    }

    let tipDiameterMm: number | undefined;
    if (record.tipDiameterMm !== undefined && record.tipDiameterMm !== null) {
        if (!finiteNumber(record.tipDiameterMm)) return null;
        tipDiameterMm = record.tipDiameterMm;
    }

    let rejectedReason: RejectReason | undefined;
    if (record.rejectedReason !== undefined && record.rejectedReason !== null) {
        if (typeof record.rejectedReason !== 'string') return null;
        rejectedReason = record.rejectedReason as RejectReason;
    }

    return {
        tipPos,
        tipNormal,
        hit,
        preResolved,
        keepDiscreteAnchor,
        ...(rawNormal !== undefined ? { rawNormal } : {}),
        ...(synthesisRegime !== undefined ? { synthesisRegime } : {}),
        ...(faceIndex !== undefined ? { faceIndex } : {}),
        capApplied,
        ...(tipDiameterMm !== undefined ? { tipDiameterMm } : {}),
        blockedContact,
        unresolvedInsideMesh,
        ...(rejectedReason !== undefined ? { rejectedReason } : {}),
    };
}

function sendRequest(
    request: Record<string, unknown>,
    responseMaxBytes = PREFLIGHT_RESPONSE_MAX_BYTES,
): SessionResponseBase | null {
    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify(request)),
            responseMaxBytes,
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
        if (
            !decoded || typeof decoded !== 'object' || Array.isArray(decoded)
            || !('status' in decoded) || typeof decoded.status !== 'number'
        ) {
            warnOnce('malformed native place preflight response');
            return null;
        }
        const response = decoded as SessionResponseBase;
        if (response.status !== 0) {
            warnOnce(response.error ?? `status ${response.status}`);
            return null;
        }
        return response;
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}

function buildCandidatePayload(candidate: NativePreflightCandidate): Record<string, unknown> {
    return {
        tipPos: [candidate.tipPos.x, candidate.tipPos.y, candidate.tipPos.z],
        tipNormal: [candidate.tipNormal.x, candidate.tipNormal.y, candidate.tipNormal.z],
        source: candidate.source,
        interior: candidate.interior === true,
        gridPoint: candidate.gridPoint === true,
        ...(candidate.tipDiameterMm !== undefined ? { tipDiameterMm: candidate.tipDiameterMm } : {}),
    };
}

function buildSynthesisPayload(options?: NativePreflightSynthesisOptions): Record<string, unknown> {
    return {
        mode: options?.mode ?? 'raw',
        contactRadiusMm: options?.contactRadiusMm ?? DEFAULT_CONTACT_RADIUS_MM,
    };
}

function buildCapPayload(
    auto: Partial<AutoSupportSettings>,
    appSettings: SupportSettings,
    candidate?: Pick<NativePreflightCandidate, 'source'>,
): Record<string, unknown> {
    const band = candidate ? activeSizingBandForCandidate(candidate, auto) : activeSizingBand(auto);
    const marginScale = auto.tipContactMarginScale
        ?? appSettings.autoSupport?.tipContactMarginScale
        ?? AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale.defaultValue;
    return {
        bandTipContactDiameterMm: band.tipContactDiameterMm,
        smallIslandTipDiameterMm: smallIslandTipDiameterMm(),
        tipContactMarginScale: marginScale,
        minContactTipDiameterMm: MIN_CONTACT_TIP_DIAMETER_MM,
    };
}

interface BuiltSettingsPayload {
    payload: Record<string, unknown>;
    /** Stable identity of the effective blocker mask (live version vs override). */
    blockerKey: string;
}

function buildSettingsPayload(
    appSettings: SupportSettings,
    modelId: string,
    blockedTriangleIndicesOverride?: readonly number[],
): BuiltSettingsPayload {
    const devTools = appSettings.devTools;
    let blockedTriangleIndices: number[];
    let blockerKey: string;
    if (blockedTriangleIndicesOverride !== undefined) {
        blockedTriangleIndices = [...blockedTriangleIndicesOverride];
        blockerKey = `override:${JSON.stringify(blockedTriangleIndices)}`;
    } else {
        // `getSupportBlockersVersion` increments on every blocker mutation, so
        // equal keys prove the live mask is unchanged without hashing it.
        const blockerVersion = getSupportBlockersVersion();
        const blockedCount = getSupportBlockedCount(modelId);
        blockedTriangleIndices = blockedCount > 0
            ? snapshotSupportBlockers(modelId)
            : [];
        blockerKey = `live:${blockerVersion}:${modelId}:${blockedCount}`;
    }
    // Mirrors `buildSurfaceNormalNativeSettings`: the native resolver reads
    // dev overrides straight from `getSettings().devTools`.
    return {
        blockerKey,
        payload: {
            normalSampleRadiusScale: devTools?.normalSampleRadiusScale ?? null,
            normalFlatThresholdDeg: devTools?.normalFlatThresholdDeg ?? null,
            normalCreaseThresholdDeg: devTools?.normalCreaseThresholdDeg ?? null,
            normalDeadbandScale: devTools?.normalDeadbandScale ?? null,
            blockedTriangleIndices,
        },
    };
}

function buildPreflightFingerprint(input: {
    cacheKey: string;
    modelId: string;
    candidatePayload: Record<string, unknown>;
    preResolved: boolean;
    synthesisPayload: Record<string, unknown>;
    capPayload: Record<string, unknown>;
    settings: BuiltSettingsPayload;
}): string {
    const settings = input.settings.payload;
    return JSON.stringify({
        cacheKey: input.cacheKey,
        modelId: input.modelId,
        candidate: input.candidatePayload,
        preResolved: input.preResolved,
        synthesis: input.synthesisPayload,
        cap: input.capPayload,
        settings: {
            normalSampleRadiusScale: settings.normalSampleRadiusScale,
            normalFlatThresholdDeg: settings.normalFlatThresholdDeg,
            normalCreaseThresholdDeg: settings.normalCreaseThresholdDeg,
            normalDeadbandScale: settings.normalDeadbandScale,
        },
        blockers: input.settings.blockerKey,
    });
}

/**
 * Run the native per-candidate preflight: resolution (unless pre-resolved),
 * discrete-anchor keep, moved-contact tip cap, blocker check and buried-tip
 * check. Returns null when native is unavailable or the response is invalid;
 * callers keep the JS path.
 *
 * When `cacheContext` names an original candidate with a batch-prefetched
 * entry whose fingerprint matches this call's effective inputs, the cached
 * result is returned without a single RPC. A mismatch or absence falls through
 * to the normal single preflight request.
 */
export function preflightPlaceCandidateNative(
    mesh: THREE.Mesh | undefined,
    input: NativePlacePreflightInput,
    cacheContext?: NativePlacePreflightCacheContext,
): NativePlacePreflightResult | null {
    if (!isSingleItemNativeRpcEnabled()) return null;
    const cacheKey = resolvePreflightCacheKey(mesh);
    if (!cacheKey) return null;

    const appSettings = getSettings();
    const auto: Partial<AutoSupportSettings> = input.autoSettings ?? appSettings.autoSupport ?? {};
    const candidatePayload = buildCandidatePayload(input.candidate);
    const synthesisPayload = buildSynthesisPayload(input.synthesisOptions);
    const capPayload = buildCapPayload(auto, appSettings, input.candidate);
    const settings = buildSettingsPayload(appSettings, input.modelId, input.blockedTriangleIndices);

    if (cacheContext) {
        const cached = cacheContext.cache.entries.get(cacheContext.candidate);
        if (cached) {
            const fingerprint = buildPreflightFingerprint({
                cacheKey,
                modelId: input.modelId,
                candidatePayload,
                preResolved: input.preResolved,
                synthesisPayload,
                capPayload,
                settings,
            });
            if (fingerprint === cached.fingerprint) return cached.result;
        }
    }

    const response = sendRequest({
        op: PREFLIGHT_OP,
        cacheKey,
        modelId: input.modelId,
        candidate: candidatePayload,
        preResolved: input.preResolved,
        synthesis: synthesisPayload,
        cap: capPayload,
        settings: settings.payload,
    });
    if (!response) return null;

    const parsed = parseResult(response.result);
    if (!parsed) {
        warnOnce('malformed native place preflight result');
        return null;
    }
    return parsed;
}

/**
 * Batched native preflight for a candidate wave/prefetch: one RPC resolves
 * every item and results come back in input order, each identical to
 * `preflightPlaceCandidateNative` on the equivalent single input. Shared
 * batch-level `autoSettings`/`synthesisOptions`/`blockedTriangleIndices` are
 * sent once; an item overrides only the field it sets. Returns null when
 * native is unavailable or any result is malformed; callers keep the JS path
 * for the whole wave.
 */
export function preflightPlaceCandidatesNative(
    mesh: THREE.Mesh | undefined,
    input: NativePlacePreflightBatchInput,
    cache?: NativePlacePreflightCache,
): NativePlacePreflightResult[] | null {
    const cacheKey = resolvePreflightCacheKey(mesh);
    if (!cacheKey) return null;
    if (input.items.length === 0) return [];

    const appSettings = getSettings();
    const batchAuto = input.autoSettings ?? appSettings.autoSupport ?? {};
    const batchSynthesis = buildSynthesisPayload(input.synthesisOptions);
    const batchCap = buildCapPayload(batchAuto, appSettings);
    const batchSettings = buildSettingsPayload(appSettings, input.modelId, input.blockedTriangleIndices);
    const prepared = input.items.map((item) => {
        const candidatePayload = buildCandidatePayload(item.candidate);
        const synthesisPayload = item.synthesisOptions !== undefined
            ? buildSynthesisPayload(item.synthesisOptions)
            : batchSynthesis;
        const itemAuto = item.autoSettings !== undefined
            ? (item.autoSettings ?? appSettings.autoSupport ?? {})
            : batchAuto;
        const candidateCap = buildCapPayload(itemAuto, appSettings, item.candidate);
        const capDiffers = item.autoSettings !== undefined
            || candidateCap.bandTipContactDiameterMm !== batchCap.bandTipContactDiameterMm;
        const capPayload = capDiffers ? candidateCap : batchCap;
        const settings = item.blockedTriangleIndices !== undefined
            ? buildSettingsPayload(appSettings, input.modelId, item.blockedTriangleIndices)
            : batchSettings;
        const requestEntry = {
            candidate: candidatePayload,
            preResolved: item.preResolved,
            ...(item.synthesisOptions !== undefined ? { synthesis: synthesisPayload } : {}),
            ...(capDiffers ? { cap: capPayload } : {}),
            ...(item.blockedTriangleIndices !== undefined ? { settings: settings.payload } : {}),
        };
        return { item, candidatePayload, synthesisPayload, capPayload, settings, requestEntry };
    });
    const candidates = prepared.map((entry) => entry.requestEntry);

    const responseBytes = Math.min(
        PREFLIGHT_BATCH_RESPONSE_MAX_BYTES,
        Math.max(
            PREFLIGHT_RESPONSE_MAX_BYTES,
            input.items.length * PREFLIGHT_BATCH_BYTES_PER_CANDIDATE,
        ),
    );
    const response = sendRequest({
        op: PREFLIGHT_BATCH_OP,
        cacheKey,
        modelId: input.modelId,
        candidates,
        synthesis: batchSynthesis,
        cap: batchCap,
        settings: batchSettings.payload,
    }, responseBytes);
    if (!response) return null;

    const rawResults = response.results;
    if (!Array.isArray(rawResults) || rawResults.length !== input.items.length) {
        warnOnce('malformed native place preflight batch result');
        return null;
    }
    const results: NativePlacePreflightResult[] = [];
    for (const raw of rawResults) {
        const parsed = parseResult(raw);
        if (!parsed) {
            warnOnce('malformed native place preflight batch result');
            return null;
        }
        results.push(parsed);
    }
    if (cache) {
        for (let i = 0; i < prepared.length; i++) {
            const entry = prepared[i];
            const target = entry.item.cacheTarget;
            if (!target) continue;
            cache.entries.set(target, {
                fingerprint: buildPreflightFingerprint({
                    cacheKey,
                    modelId: input.modelId,
                    candidatePayload: entry.candidatePayload,
                    preResolved: entry.item.preResolved,
                    synthesisPayload: entry.synthesisPayload,
                    capPayload: entry.capPayload,
                    settings: entry.settings,
                }),
                result: results[i],
            });
        }
    }
    return results;
}
