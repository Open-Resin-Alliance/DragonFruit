/**
 * Worker-side sync client for the native cavity-bridge rescue
 * (`build_cavity_bridge`): all three paths of `buildCavityBridge` from
 * `useTrunkPlacement.ts` — the `mode: 'auto'` path used by `placeOneCandidate`
 * and the manual escape/preview modes (`manualNarrowEscape` /
 * `manualBroadCavity`, including the manual hover probe + `buildTwig` call).
 *
 * Mirrors `nativeMergeHost.ts` / `nativeGridSearch.ts`: a tiny JSON RPC over
 * `auto_support_placement_session_raw` with no dependency on the persistent
 * placement-session lifecycle. Each call returns a tri-state outcome:
 * `unavailable` (native geometry/RPC missing, request error, malformed
 * response) so the caller keeps its JS path, `none` (native succeeded and
 * found no bridge, so the JS search must not be rerun), or `result`.
 *
 * `probeAngledBridgeNative` covers the non-overhang angled short-bridge rescue
 * from `tryCavityBridgeRescue` (`probe_angled_bridge`): it runs
 * `probeAngledShortBridge`'s ray search and `isBridgeClear` callback in Rust
 * (over a bounded tip-index snapshot plus the draft snapshot) and builds the
 * `buildTwig` entity when a landing clears. The Tier 4a / Pass 2b callers in
 * `autoPlace.ts` and G4 in `spikeTwigRouter.ts` use the same tri-state outcome
 * and only fall back to JS when native is unavailable.
 */
import * as THREE from 'three';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { getScopedTipConeOverrides, getSettings } from '../Settings/state';
import type { Stick, SupportOrigin, SupportState, Twig } from '../types';
import { buildDraftSnapshotDto, type PlacementSessionDraft } from './nativePlacementSession';
import type { PlacedTipEntry, PlacedTipSpatialIndex } from './placedTipSpatialIndex';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const BUILD_CAVITY_BRIDGE_OP = 'build_cavity_bridge';
const BUILD_CAVITY_BRIDGES_BATCH_OP = 'build_cavity_bridges_batch';
const PROBE_ANGLED_BRIDGE_OP = 'probe_angled_bridge';
const CAVITY_BRIDGE_RESPONSE_MAX_BYTES = 256 * 1024;
const CAVITY_BRIDGE_BATCH_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

const cavityBridgePrefetchCache = new Map<string, NativeCavityBridgeResult | null>();

function cavityBridgeCacheKey(input: NativeBuildCavityBridgeInput): string {
    const q = (v: number) => v.toFixed(4);
    const mode = input.mode ?? 'auto';
    const tipDia = input.tipContactDiameterMm !== undefined ? q(input.tipContactDiameterMm) : '';
    return `${input.modelId}|${mode}|${q(input.tipPos.x)},${q(input.tipPos.y)},${q(input.tipPos.z)}|${q(input.tipNormal.x)},${q(input.tipNormal.y)},${q(input.tipNormal.z)}|${tipDia}`;
}

export function clearNativeCavityBridgeCache(): void {
    cavityBridgePrefetchCache.clear();
}

export function seedNativeCavityBridgeCache(
    input: NativeBuildCavityBridgeInput,
    result: NativeCavityBridgeResult | null,
): void {
    cavityBridgePrefetchCache.set(cavityBridgeCacheKey(input), result);
}
/** Above this many nearby tip entries the RPC cost exceeds the JS probe. */
const MAX_PROBE_ANGLED_TIP_ENTRIES = 2048;
/** Safety pad on the bounded draft window against JS/Rust rounding. */
const ANGLE_PROBE_DRAFT_EPSILON_MM = 1e-3;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface NativeCavityBridgeVec3 {
    x: number;
    y: number;
    z: number;
}

/**
 * Settings snapshot read by JS `buildCavityBridge`'s auto path at call time.
 * Defaults are filled from the live settings store.
 */
export interface NativeCavityBridgeSettings {
    /** `settings.meshToMesh.stickVsTwigCutoffMm ?? 5`. */
    stickVsTwigCutoffMm: number;
    tipContactDiameterMm: number;
    tipBodyDiameterMm: number;
    tipLengthMm: number;
    tipPenetrationMm: number;
    tipDiskThicknessMm: number;
    tipMaxStandoffMm: number;
    tipStandoffAngleThreshold: number;
    shaftDiameterMm: number;
    /** `getScopedTipConeOverrides()?.maxConeAxisDeviationDeg ?? 30` (stick build). */
    maxConeAxisDeviationDeg: number;
    edgeSafeguards: boolean;
    thinWallMaxProbeMm: number;
    /** Cull back faces in the downward scan; defaults to the mesh material's side. */
    scanFrontFaceOnly?: boolean;
}

export type NativeCavityBridgeMode = 'auto' | 'manualBroadCavity' | 'manualNarrowEscape';

export interface NativeBuildCavityBridgeInput {
    tipPos: NativeCavityBridgeVec3;
    tipNormal: NativeCavityBridgeVec3;
    modelId: string;
    /** `options.mode ?? 'auto'`. */
    mode?: NativeCavityBridgeMode;
    /** `sizing.shaftDiameterMm` (twig ignores it; stick sizes its shaft with it). */
    shaftDiameterMm?: number;
    /** `sizing.tipContactDiameterMm`; falls back to `settings.tip.contactDiameterMm`. */
    tipContactDiameterMm?: number;
    /** `sizing.origin`; only twig carries it (matching `twigRegistration`). */
    origin?: SupportOrigin;
    /** `options.isPreview === true` (manual modes). */
    isPreview?: boolean;
    /** `options.probeNormal ?? tipNormal` (manual narrow escape). */
    probeNormal?: NativeCavityBridgeVec3;
    /** `options.wasGrazedSteepFlank === true` (manual narrow -> broad fallback). */
    wasGrazedSteepFlank?: boolean;
    /** `options.residualFlankCapMm` (manual modes). */
    residualFlankCapMm?: number;
    /** Optional entity id; a random UUID is generated when omitted. */
    idSeed?: string;
    /** Optional overrides for the live settings snapshot (mostly for tests). */
    settings?: Partial<NativeCavityBridgeSettings>;
}

export type NativeCavityBridgeResult =
    | { kind: 'twig'; entity: Twig }
    | { kind: 'stick'; entity: Stick };

export type NativeCavityBridgeOutcome =
    | { status: 'unavailable' }
    | { status: 'none' }
    | { status: 'result'; result: NativeCavityBridgeResult };

export interface NativeProbeAngledBridgeInput {
    tipPos: NativeCavityBridgeVec3;
    tipNormal: NativeCavityBridgeVec3;
    modelId: string;
    /** `cappedBridgeTip * 0.5` (the JS probe/callback `twigRadiusMm`). */
    twigRadiusMm: number;
    minSpanMm?: number;
    maxSpanMm?: number;
    minDropZMm?: number;
    maxCantDeg?: number;
    requireInteriorBacking?: boolean;
    offsetsMm?: readonly number[];
    radiiMm?: readonly number[];
    anglesDeg?: readonly number[];
    extraAnglesDeg?: readonly number[];
    minRayNormalDot?: number;
    minFloorNormalZ?: number;
    /** Tip-index snapshot source; omitted when the caller has no tip index. */
    tipIndex?: PlacedTipSpatialIndex;
    excludeEntityIds?: ReadonlySet<string>;
    /** Current draft, snapshotted for `leafConeCrossesSupports`. */
    draft: SupportState;
    /** `cappedBridgeTip` (`buildTwig`'s `tipContactDiameterMm`). */
    tipContactDiameterMm: number;
    origin?: SupportOrigin;
    /** `resolveEffectiveAutoNormalSynthesis(auto).edgeSafeguards` (default true). */
    edgeSafeguards?: boolean;
    idSeed?: string;
    settings?: Partial<NativeCavityBridgeSettings>;
}

export interface NativeProbeAngledBridgeResult {
    kind: 'twig';
    entity: Twig;
    bPos: NativeCavityBridgeVec3;
    bNormal: NativeCavityBridgeVec3;
}

export type NativeProbeAngledBridgeOutcome =
    | { status: 'unavailable' }
    | { status: 'none' }
    | { status: 'result'; result: NativeProbeAngledBridgeResult };

interface SessionResponseBase {
    status: number;
    error?: string;
}

type RawSessionResponse = Record<string, unknown> & SessionResponseBase;

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native cavity bridge request failed', detail);
    else console.warn('[AutoSupport] native cavity bridge request failed');
}

function createIdSeed(): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `cavity-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function liveCavityBridgeSettings(
    overrides?: Partial<NativeCavityBridgeSettings>,
): NativeCavityBridgeSettings {
    const settings = getSettings();
    const overridesMaxDev = getScopedTipConeOverrides()?.maxConeAxisDeviationDeg;
    return {
        stickVsTwigCutoffMm: settings.meshToMesh?.stickVsTwigCutoffMm ?? 5,
        tipContactDiameterMm: settings.tip.contactDiameterMm,
        tipBodyDiameterMm: settings.tip.bodyDiameterMm,
        tipLengthMm: settings.tip.lengthMm,
        tipPenetrationMm: settings.tip.penetrationMm,
        tipDiskThicknessMm: settings.tip.diskThicknessMm ?? 0.1,
        tipMaxStandoffMm: settings.tip.maxStandoffMm ?? 1.5,
        tipStandoffAngleThreshold: settings.tip.standoffAngleThreshold ?? Math.PI / 4,
        shaftDiameterMm: settings.shaft.diameterMm,
        maxConeAxisDeviationDeg: overridesMaxDev ?? 30,
        // buildCavityBridge passes no edgeSafeguards to buildContactBridge, so
        // the twig/stick builders' `edgeSafeguards ?? true` default applies.
        edgeSafeguards: true,
        thinWallMaxProbeMm: 0.8,
        ...overrides,
    };
}

function scanFrontFaceOnlyFor(
    mesh: THREE.Mesh,
    settings: NativeCavityBridgeSettings,
): boolean {
    if (settings.scanFrontFaceOnly !== undefined) return settings.scanFrontFaceOnly;
    const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    return material?.side !== THREE.DoubleSide;
}

/** True when the worker can reach native geometry for this mesh. */
export function isNativeCavityBridgeAvailable(mesh: THREE.Mesh | undefined): boolean {
    if (!mesh || !canUseNativeRpc() || !hasWarmSDFCache(mesh)) return false;
    try {
        return Boolean(getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey);
    } catch {
        return false;
    }
}

function sendRequest<T extends SessionResponseBase>(request: Record<string, unknown>): T | null {
    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify(request)),
            CAVITY_BRIDGE_RESPONSE_MAX_BYTES,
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
            warnOnce('malformed native cavity bridge response');
            return null;
        }
        return decoded as T;
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}

function parseBridge(raw: unknown): NativeCavityBridgeResult | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const kind = record.kind;
    const entity = record.entity;
    if (kind !== 'twig' && kind !== 'stick') {
        warnOnce('malformed native cavity bridge kind');
        return null;
    }
    if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
        warnOnce('malformed native cavity bridge entity');
        return null;
    }
    const fields = entity as Record<string, unknown>;
    if (typeof fields.id !== 'string' || !Array.isArray(fields.segments)) {
        warnOnce('malformed native cavity bridge entity fields');
        return null;
    }
    if (kind === 'twig') {
        if (!fields.contactDiskA || !fields.contactDiskB) {
            warnOnce('malformed native cavity bridge twig contacts');
            return null;
        }
        return { kind, entity: entity as Twig };
    }
    if (!fields.contactConeA || !fields.contactConeB) {
        warnOnce('malformed native cavity bridge stick contacts');
        return null;
    }
    return { kind, entity: entity as Stick };
}

/**
 * Run the native cavity-bridge rescue for one tip contact. Covers the auto
 * mode and the manual `manualNarrowEscape` / `manualBroadCavity` modes.
@@
 *
 * Returns `unavailable` when native is unavailable, the request fails, or the
 * response is malformed; `none` when native ran and found no bridge (no cavity
 * floor, blocked shaft, failed verticality gate, empty narrow probe, ...); or
 * `result`. Only `unavailable` falls back to the JS `buildCavityBridge`.
 */
export function buildCavityBridgeNative(
    mesh: THREE.Mesh | undefined,
    input: NativeBuildCavityBridgeInput,
): NativeCavityBridgeOutcome {
    if (cavityBridgePrefetchCache.size > 0) {
        const key = cavityBridgeCacheKey(input);
        if (cavityBridgePrefetchCache.has(key)) {
            const cached = cavityBridgePrefetchCache.get(key) ?? null;
            return cached ? { status: 'result', result: cached } : { status: 'none' };
        }
    }
    if (!mesh || !canUseNativeRpc() || !isSingleItemNativeRpcEnabled()) return { status: 'unavailable' };
    const mode = input.mode ?? 'auto';
    const warmSdfCache = hasWarmSDFCache(mesh);
    // A cold mesh has no pooled SDF entry and therefore no native query
    // context. Bail for the manual modes before `getOrCreateSDFCache` warms the
    // JS pool, so the JS fallback keeps its cold-preview semantics (BVH parity
    // interior test / coldStickPreview). The auto path keeps its existing call
    // shape unchanged.
    if (mode !== 'auto' && !warmSdfCache) return { status: 'unavailable' };
    let cacheKey: string | undefined;
    try {
        cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    } catch {
        return { status: 'unavailable' };
    }
    if (!cacheKey) return { status: 'unavailable' };

    const settings = liveCavityBridgeSettings(input.settings);
    settings.scanFrontFaceOnly = scanFrontFaceOnlyFor(mesh, settings);
    const response = sendRequest<RawSessionResponse>({
        op: BUILD_CAVITY_BRIDGE_OP,
        cacheKey,
        tipPos: [input.tipPos.x, input.tipPos.y, input.tipPos.z],
        tipNormal: [input.tipNormal.x, input.tipNormal.y, input.tipNormal.z],
        modelId: input.modelId,
        mode,
        isPreview: input.isPreview === true,
        wasGrazedSteepFlank: input.wasGrazedSteepFlank === true,
        hasWarmSdfCache: warmSdfCache,
        ...(input.probeNormal !== undefined
            ? { probeNormal: [input.probeNormal.x, input.probeNormal.y, input.probeNormal.z] }
            : {}),
        ...(input.residualFlankCapMm !== undefined
            ? { residualFlankCapMm: input.residualFlankCapMm }
            : {}),
        ...(input.shaftDiameterMm !== undefined
            ? { shaftDiameterMm: input.shaftDiameterMm }
            : {}),
        ...(input.tipContactDiameterMm !== undefined
            ? { tipContactDiameterMm: input.tipContactDiameterMm }
            : {}),
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        idSeed: input.idSeed ?? createIdSeed(),
        settings,
    });
    if (!response || response.status !== 0 || !response.result
        || typeof response.result !== 'object' || Array.isArray(response.result)) {
        if (response && response.status !== 0) {
            warnOnce(response.error ?? `status ${response.status}`);
        }
        return { status: 'unavailable' };
    }
    const result = response.result as { bridge?: unknown };
    if (result.bridge === null) return { status: 'none' };
    if (result.bridge === undefined) return { status: 'unavailable' };
    const bridge = parseBridge(result.bridge);
    if (!bridge) return { status: 'unavailable' };
    return { status: 'result', result: bridge };
}

export function buildCavityBridgesBatchNative(
    mesh: THREE.Mesh | undefined,
    inputs: readonly NativeBuildCavityBridgeInput[],
): Array<NativeCavityBridgeResult | null> | null {
    if (inputs.length < 2 || !mesh || !canUseNativeRpc()) return null;
    const warmSdfCache = hasWarmSDFCache(mesh);
    let cacheKey: string | undefined;
    try {
        cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    } catch {
        return null;
    }
    if (!cacheKey) return null;

    const baseSettings = liveCavityBridgeSettings();
    const scanFrontFaceOnly = scanFrontFaceOnlyFor(mesh, baseSettings);
    const items = inputs.map((input) => {
        const settings = input.settings
            ? { ...baseSettings, ...input.settings, scanFrontFaceOnly: scanFrontFaceOnlyFor(mesh, { ...baseSettings, ...input.settings }) }
            : { ...baseSettings, scanFrontFaceOnly };
        return {
            cacheKey,
            tipPos: [input.tipPos.x, input.tipPos.y, input.tipPos.z],
            tipNormal: [input.tipNormal.x, input.tipNormal.y, input.tipNormal.z],
            modelId: input.modelId,
            mode: input.mode ?? 'auto',
            isPreview: input.isPreview === true,
            wasGrazedSteepFlank: input.wasGrazedSteepFlank === true,
            hasWarmSdfCache: warmSdfCache,
            ...(input.probeNormal !== undefined
                ? { probeNormal: [input.probeNormal.x, input.probeNormal.y, input.probeNormal.z] }
                : {}),
            ...(input.residualFlankCapMm !== undefined
                ? { residualFlankCapMm: input.residualFlankCapMm }
                : {}),
            ...(input.shaftDiameterMm !== undefined
                ? { shaftDiameterMm: input.shaftDiameterMm }
                : {}),
            ...(input.tipContactDiameterMm !== undefined
                ? { tipContactDiameterMm: input.tipContactDiameterMm }
                : {}),
            ...(input.origin !== undefined ? { origin: input.origin } : {}),
            idSeed: input.idSeed ?? createIdSeed(),
            settings,
        };
    });

    const bytes = callNativeSyncRpc(
        PLACEMENT_SESSION_COMMAND,
        TEXT_ENCODER.encode(JSON.stringify({
            op: BUILD_CAVITY_BRIDGES_BATCH_OP,
            cacheKey,
            items,
        })),
        CAVITY_BRIDGE_BATCH_RESPONSE_MAX_BYTES,
    );
    if (!bytes) return null;
    let decoded: RawSessionResponse;
    try {
        decoded = JSON.parse(TEXT_DECODER.decode(bytes)) as RawSessionResponse;
    } catch {
        return null;
    }
    if (!decoded || decoded.status !== 0 || !Array.isArray(decoded.results)) {
        if (decoded && decoded.status !== 0) {
            warnOnce(decoded.error ?? `status ${decoded.status}`);
        }
        return null;
    }
    return decoded.results.map((raw) => (raw === null ? null : parseBridge(raw)));
}

function parseVec3(raw: unknown): NativeCavityBridgeVec3 | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const { x, y, z } = raw as Record<string, unknown>;
    if (typeof x !== 'number' || !Number.isFinite(x)
        || typeof y !== 'number' || !Number.isFinite(y)
        || typeof z !== 'number' || !Number.isFinite(z)) {
        return null;
    }
    return { x, y, z };
}

function serializeTipEntry(entry: PlacedTipEntry): Record<string, unknown> {
    const serialized: Record<string, unknown> = {
        id: entry.id,
        kind: entry.kind,
        pos: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
        normal: { x: entry.normal.x, y: entry.normal.y, z: entry.normal.z },
        radiusMm: Number.isFinite(entry.radiusMm) && entry.radiusMm > 0 ? entry.radiusMm : 0,
    };
    if (entry.entityId !== undefined) serialized.entityId = entry.entityId;
    if (entry.origin !== undefined) serialized.origin = entry.origin;
    if (entry.isPreExisting !== undefined) serialized.isPreExisting = entry.isPreExisting;
    return serialized;
}

/**
 * Bounded nearby snapshot of the JS tip index. `findConflict` only visits
 * cells within the conflict span of a query, and every probe landing is within
 * `maxSpanMm` of the tip, so entries beyond this horizontal radius can never
 * conflict with `a` or `b`.
 */
function collectAngledTipEntries(
    tipIndex: PlacedTipSpatialIndex,
    tipPos: NativeCavityBridgeVec3,
    twigRadiusMm: number,
    maxSpanMm: number,
): PlacedTipEntry[] | null {
    const entries = tipIndex.snapshotEntries();
    if (entries.length === 0) return [];
    const r2 = Number.isFinite(twigRadiusMm) && twigRadiusMm > 0 ? twigRadiusMm : 0;
    const maxSum = r2 + tipIndex.maxTipRadiusMm;
    const rawSpan = Math.max(0.24, 1.10 * maxSum) + Math.max(0.22, 0.75 * maxSum);
    const radius = maxSpanMm + rawSpan + 0.75;
    const radiusSq = radius * radius;
    const out: PlacedTipEntry[] = [];
    for (const entry of entries) {
        const dx = entry.pos.x - tipPos.x;
        const dy = entry.pos.y - tipPos.y;
        if (dx * dx + dy * dy > radiusSq) continue;
        if (out.length >= MAX_PROBE_ANGLED_TIP_ENTRIES) return null;
        out.push(entry);
    }
    return out;
}

type Vec3Tuple = [number, number, number];

type AngledProbeDraftBounds = {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
    /** A non-finite/negative radius made Rust's real bounds unpredictable. */
    uncertain: boolean;
};

interface ProbeSegmentView {
    bottom?: Vec3Tuple;
    top?: Vec3Tuple;
    diameter: number;
}

interface ProbeConeView {
    pos: Vec3Tuple;
    bodyDiameterMm: number;
    contactDiameterMm: number;
}

interface ProbeRootView {
    id: string;
    pos: Vec3Tuple;
    top: Vec3Tuple;
    diskHeight: number;
    coneHeight: number;
}

interface ProbeKnotView {
    id: string;
    parentShaftId: string;
    pos: Vec3Tuple;
}

interface ProbeHostView {
    id: string;
    rootId?: string;
    parentKnotId?: string;
    segments: ProbeSegmentView[];
    cone?: ProbeConeView;
}

interface ProbeLeafView {
    id: string;
    parentKnotId: string;
    cone: ProbeConeView;
}

interface ProbeBraceView {
    id: string;
    startKnotId: string;
    endKnotId: string;
    diameter?: number;
}

type KnotResolver = (id: string | undefined) => ProbeKnotView | undefined;
type RootResolver = (id: string | undefined) => ProbeRootView | undefined;

function dtoFiniteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function dtoNumberOrZero(value: unknown): number {
    return dtoFiniteNumber(value) ?? 0;
}

/** Mirrors `vec3Tuple` in `nativePlacementSession.ts` (the DTO conversion). */
function dtoVec3Tuple(value: unknown): Vec3Tuple {
    if (Array.isArray(value)) {
        return [
            dtoFiniteNumber(value[0]) ?? 0,
            dtoFiniteNumber(value[1]) ?? 0,
            dtoFiniteNumber(value[2]) ?? 0,
        ];
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        return [
            dtoFiniteNumber(record.x) ?? 0,
            dtoFiniteNumber(record.y) ?? 0,
            dtoFiniteNumber(record.z) ?? 0,
        ];
    }
    return [0, 0, 0];
}

function emptyDraftBounds(): AngledProbeDraftBounds {
    return {
        minX: Number.POSITIVE_INFINITY,
        minY: Number.POSITIVE_INFINITY,
        minZ: Number.POSITIVE_INFINITY,
        maxX: Number.NEGATIVE_INFINITY,
        maxY: Number.NEGATIVE_INFINITY,
        maxZ: Number.NEGATIVE_INFINITY,
        uncertain: false,
    };
}

function includeDraftPoint(bounds: AngledProbeDraftBounds, point: Vec3Tuple, radius: number): void {
    if (!Number.isFinite(radius) || radius < 0) {
        bounds.uncertain = true;
        return;
    }
    bounds.minX = Math.min(bounds.minX, point[0] - radius);
    bounds.minY = Math.min(bounds.minY, point[1] - radius);
    bounds.minZ = Math.min(bounds.minZ, point[2] - radius);
    bounds.maxX = Math.max(bounds.maxX, point[0] + radius);
    bounds.maxY = Math.max(bounds.maxY, point[1] + radius);
    bounds.maxZ = Math.max(bounds.maxZ, point[2] + radius);
}

function readProbeSegment(raw: unknown): ProbeSegmentView {
    const segment = raw && typeof raw === 'object'
        ? raw as Record<string, unknown>
        : {};
    const view: ProbeSegmentView = { diameter: dtoNumberOrZero(segment.diameter) };
    if (segment.bottomJoint) {
        const joint = segment.bottomJoint as Record<string, unknown> | null;
        view.bottom = dtoVec3Tuple(joint && typeof joint === 'object' ? joint.pos : undefined);
    }
    if (segment.topJoint) {
        const joint = segment.topJoint as Record<string, unknown> | null;
        view.top = dtoVec3Tuple(joint && typeof joint === 'object' ? joint.pos : undefined);
    }
    return view;
}

function readProbeCone(raw: unknown): ProbeConeView {
    const cone = raw && typeof raw === 'object'
        ? raw as Record<string, unknown>
        : {};
    const profile = cone.profile && typeof cone.profile === 'object'
        ? cone.profile as Record<string, unknown>
        : {};
    return {
        pos: dtoVec3Tuple(cone.pos),
        bodyDiameterMm: dtoNumberOrZero(profile.bodyDiameterMm),
        contactDiameterMm: dtoNumberOrZero(profile.contactDiameterMm),
    };
}

function readProbeRoot(raw: unknown): ProbeRootView | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const root = raw as Record<string, unknown>;
    const transform = root.transform && typeof root.transform === 'object'
        ? root.transform as Record<string, unknown>
        : {};
    const pos = dtoVec3Tuple(transform.pos);
    const diskHeight = dtoNumberOrZero(root.diskHeight);
    const coneHeight = dtoNumberOrZero(root.coneHeight);
    return {
        id: typeof root.id === 'string' ? root.id : '',
        pos,
        top: [pos[0], pos[1], pos[2] + diskHeight + coneHeight],
        diskHeight,
        coneHeight,
    };
}

function readProbeKnot(raw: unknown): ProbeKnotView | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const knot = raw as Record<string, unknown>;
    return {
        id: typeof knot.id === 'string' ? knot.id : '',
        parentShaftId: typeof knot.parentShaftId === 'string' ? knot.parentShaftId : '',
        pos: dtoVec3Tuple(knot.pos),
    };
}

function readProbeHost(raw: Record<string, unknown>): ProbeHostView {
    const view: ProbeHostView = {
        id: typeof raw.id === 'string' ? raw.id : '',
        segments: Array.isArray(raw.segments)
            ? raw.segments.map((entry) => readProbeSegment(entry))
            : [],
    };
    if (typeof raw.rootId === 'string') view.rootId = raw.rootId;
    if (typeof raw.parentKnotId === 'string') view.parentKnotId = raw.parentKnotId;
    if (raw.contactCone) view.cone = readProbeCone(raw.contactCone);
    return view;
}

function readProbeLeaf(raw: Record<string, unknown>): ProbeLeafView {
    return {
        id: typeof raw.id === 'string' ? raw.id : '',
        parentKnotId: typeof raw.parentKnotId === 'string' ? raw.parentKnotId : '',
        cone: readProbeCone(raw.contactCone),
    };
}

function readProbeBrace(raw: Record<string, unknown>): ProbeBraceView {
    const profile = raw.profile && typeof raw.profile === 'object'
        ? raw.profile as Record<string, unknown>
        : null;
    const diameter = profile ? dtoFiniteNumber(profile.diameter) : undefined;
    const view: ProbeBraceView = {
        id: typeof raw.id === 'string' ? raw.id : '',
        startKnotId: typeof raw.startKnotId === 'string' ? raw.startKnotId : '',
        endKnotId: typeof raw.endKnotId === 'string' ? raw.endKnotId : '',
    };
    if (diameter !== undefined) view.diameter = diameter;
    return view;
}

/**
 * Bounds of one `build_taper_record_*` record for trunks/branches. Mirrors
 * `build_taper_record_host` / `build_taper_record_branch`; the branch contact
 * cone is always included when present (a conservative superset of Rust's
 * `> 1e-3` check, which can only keep extra entities).
 */
function hostRecordBounds(
    view: ProbeHostView,
    branch: boolean,
    resolveRoot: RootResolver,
    resolveKnot: KnotResolver,
): AngledProbeDraftBounds | null {
    const root = resolveRoot(view.rootId);
    const parentKnot = resolveKnot(view.parentKnotId);
    const bounds = emptyDraftBounds();
    let count = 0;
    let lastEnd: Vec3Tuple | undefined;
    let lastRadius = 0.45;
    for (const segment of view.segments) {
        const start = segment.bottom ?? root?.top ?? parentKnot?.pos;
        const end = segment.top ?? view.cone?.pos;
        if (!start || !end) continue;
        const diameter = segment.diameter === 0 ? (branch ? 0.9 : 1.0) : segment.diameter;
        const radius = diameter * 0.5;
        includeDraftPoint(bounds, start, radius);
        includeDraftPoint(bounds, end, radius);
        count++;
        lastEnd = end;
        lastRadius = radius;
    }
    if (branch && view.cone && lastEnd) {
        const body = view.cone.bodyDiameterMm !== 0
            ? view.cone.bodyDiameterMm
            : lastRadius * 2;
        const contact = view.cone.contactDiameterMm !== 0
            ? view.cone.contactDiameterMm
            : 0.28;
        const coneRadius = Math.max(Math.max(0.18, body * 0.5), Math.max(0.1, contact * 0.5));
        includeDraftPoint(bounds, lastEnd, coneRadius);
        includeDraftPoint(bounds, view.cone.pos, coneRadius);
    }
    return count === 0 ? null : bounds;
}

function leafRecordBounds(
    view: ProbeLeafView,
    resolveKnot: KnotResolver,
): AngledProbeDraftBounds | null {
    const knot = resolveKnot(view.parentKnotId);
    if (!knot) return null;
    const body = view.cone.bodyDiameterMm !== 0 ? view.cone.bodyDiameterMm : 0.8;
    const contact = view.cone.contactDiameterMm !== 0 ? view.cone.contactDiameterMm : 0.28;
    const radius = Math.max(body * 0.5, contact * 0.5);
    const bounds = emptyDraftBounds();
    includeDraftPoint(bounds, knot.pos, radius);
    includeDraftPoint(bounds, view.cone.pos, radius);
    return bounds;
}

function braceRecordBounds(
    view: ProbeBraceView,
    resolveKnot: KnotResolver,
): AngledProbeDraftBounds | null {
    const start = resolveKnot(view.startKnotId);
    const end = resolveKnot(view.endKnotId);
    if (!start || !end) return null;
    const radius = (view.diameter ?? 0.9) * 0.5;
    const bounds = emptyDraftBounds();
    includeDraftPoint(bounds, start.pos, radius);
    includeDraftPoint(bounds, end.pos, radius);
    return bounds;
}

function twigRecordBounds(view: ProbeHostView): AngledProbeDraftBounds | null {
    const first = view.segments[0];
    if (!first) return null;
    const a = first.bottom ?? view.cone?.pos;
    const b = first.top ?? view.cone?.pos;
    if (!a || !b) return null;
    const effective = first.diameter !== 0
        ? first.diameter
        : (view.cone && view.cone.contactDiameterMm !== 0 ? view.cone.contactDiameterMm : 0.22);
    const radius = Math.max(0.08, effective * 0.5);
    const bounds = emptyDraftBounds();
    includeDraftPoint(bounds, a, radius);
    includeDraftPoint(bounds, b, radius);
    return bounds;
}

function stickRecordBounds(view: ProbeHostView): AngledProbeDraftBounds | null {
    const bounds = emptyDraftBounds();
    let prevEnd: Vec3Tuple | undefined = view.cone?.pos;
    let count = 0;
    for (let i = 0; i < view.segments.length; i++) {
        const segment = view.segments[i] as ProbeSegmentView;
        const isLast = i + 1 === view.segments.length;
        const start = segment.bottom ?? prevEnd;
        const end = segment.top ?? (isLast ? view.cone?.pos : undefined);
        if (!start || !end) {
            prevEnd = segment.top ?? prevEnd;
            continue;
        }
        const effective = segment.diameter !== 0
            ? segment.diameter
            : (view.cone && view.cone.bodyDiameterMm !== 0 ? view.cone.bodyDiameterMm : 1.0);
        const radius = Math.max(0.08, effective * 0.5);
        includeDraftPoint(bounds, start, radius);
        includeDraftPoint(bounds, end, radius);
        count++;
        prevEnd = end;
    }
    return count === 0 ? null : bounds;
}

function trimmedSegment(segment: ProbeSegmentView): Record<string, unknown> {
    const out: Record<string, unknown> = { diameter: segment.diameter };
    if (segment.bottom) out.bottomJoint = { pos: segment.bottom };
    if (segment.top) out.topJoint = { pos: segment.top };
    return out;
}

function trimmedCone(cone: ProbeConeView): Record<string, unknown> {
    return {
        pos: cone.pos,
        profile: {
            bodyDiameterMm: cone.bodyDiameterMm,
            contactDiameterMm: cone.contactDiameterMm,
        },
    };
}

function trimmedHost(view: ProbeHostView): Record<string, unknown> {
    const out: Record<string, unknown> = {
        id: view.id,
        segments: view.segments.map((segment) => trimmedSegment(segment)),
    };
    if (view.rootId !== undefined) out.rootId = view.rootId;
    if (view.parentKnotId !== undefined) out.parentKnotId = view.parentKnotId;
    if (view.cone) out.contactCone = trimmedCone(view.cone);
    return out;
}

function trimmedRoot(root: ProbeRootView): Record<string, unknown> {
    return {
        id: root.id,
        transform: { pos: root.pos },
        diskHeight: root.diskHeight,
        coneHeight: root.coneHeight,
    };
}

function trimmedKnot(knot: ProbeKnotView): Record<string, unknown> {
    return {
        id: knot.id,
        parentShaftId: knot.parentShaftId,
        pos: knot.pos,
    };
}

function trimmedLeaf(view: ProbeLeafView): Record<string, unknown> {
    return {
        id: view.id,
        parentKnotId: view.parentKnotId,
        contactCone: trimmedCone(view.cone),
    };
}

function trimmedBrace(view: ProbeBraceView): Record<string, unknown> {
    const out: Record<string, unknown> = {
        id: view.id,
        startKnotId: view.startKnotId,
        endKnotId: view.endKnotId,
    };
    if (view.diameter !== undefined) out.profile = { diameter: view.diameter };
    return out;
}

function draftCollection(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object'
        ? value as Record<string, unknown>
        : {};
}

function draftObjectValues(collection: unknown): Record<string, unknown>[] {
    return Object.values(draftCollection(collection)).filter(
        (value): value is Record<string, unknown> =>
            Boolean(value) && typeof value === 'object',
    );
}

function collectionFromEntries(entries: Record<string, unknown>[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    entries.forEach((entry, index) => {
        out[String(index)] = entry;
    });
    return out;
}

/**
 * Build the `probe_angled_bridge` draft snapshot.
 *
 * The native probe reads `draft` only through `leaf_cone_crosses_supports`
 * (the taper-path index) at bridge endpoints that satisfy
 * `dist(tipPos, bPos) <= maxSpanMm`. The crossing query box is the endpoint
 * AABB padded by `max(0.05, twigRadiusMm) + 0.05`, so every point it can query
 * lies inside `tipPos ± (maxSpanMm + that pad)`. Any taper record whose AABB
 * lies outside that window can never be returned by the index and can be
 * dropped; entities that remain are trimmed to the fields the probe's crossing
 * check reads (host endpoints/cone, leaf/brace knots, `contactCone` profiles).
 * Referenced knots/roots are retained so DTO lookup and segment fallbacks are
 * unchanged.
 *
 * Callers must supply finite `tipPos`/`twigRadiusMm`/`maxSpanMm`; the probe
 * wrapper falls back to the full snapshot otherwise.
 */
export function buildAngledProbeDraftSnapshot(
    state: SupportState,
    tipPos: NativeCavityBridgeVec3,
    twigRadiusMm: number,
    maxSpanMm: number,
    modelId: string,
): PlacementSessionDraft {
    const rawState = state as unknown as Record<string, Record<string, unknown> | undefined>;
    const rawRoots = draftCollection(rawState.roots);
    const rawKnots = draftCollection(rawState.knots);
    const queryPad = Math.max(0.05, twigRadiusMm) + 0.05;
    const half = Math.max(0, maxSpanMm) + queryPad + ANGLE_PROBE_DRAFT_EPSILON_MM;
    const windowMinX = tipPos.x - half;
    const windowMinY = tipPos.y - half;
    const windowMinZ = tipPos.z - half;
    const windowMaxX = tipPos.x + half;
    const windowMaxY = tipPos.y + half;
    const windowMaxZ = tipPos.z + half;

    const rootCache = new Map<string, ProbeRootView | undefined>();
    const knotCache = new Map<string, ProbeKnotView | undefined>();
    const resolveRoot: RootResolver = (id) => {
        if (id === undefined) return undefined;
        if (rootCache.has(id)) return rootCache.get(id);
        const raw = Object.prototype.hasOwnProperty.call(rawRoots, id) ? rawRoots[id] : undefined;
        const view = readProbeRoot(raw);
        rootCache.set(id, view);
        return view;
    };
    const resolveKnot: KnotResolver = (id) => {
        if (id === undefined) return undefined;
        if (knotCache.has(id)) return knotCache.get(id);
        const raw = Object.prototype.hasOwnProperty.call(rawKnots, id) ? rawKnots[id] : undefined;
        const view = readProbeKnot(raw);
        knotCache.set(id, view);
        return view;
    };
    const keptRoots = new Map<string, ProbeRootView>();
    const keptKnots = new Map<string, ProbeKnotView>();
    const keepRoot = (id: string | undefined): void => {
        if (id === undefined || keptRoots.has(id)) return;
        const root = resolveRoot(id);
        if (root) keptRoots.set(id, root);
    };
    const keepKnot = (id: string | undefined): void => {
        if (id === undefined || keptKnots.has(id)) return;
        const knot = resolveKnot(id);
        if (knot) keptKnots.set(id, knot);
    };
    const insideWindow = (bounds: AngledProbeDraftBounds): boolean =>
        bounds.uncertain
        || !(bounds.maxX < windowMinX || bounds.minX > windowMaxX
            || bounds.maxY < windowMinY || bounds.minY > windowMaxY
            || bounds.maxZ < windowMinZ || bounds.minZ > windowMaxZ);

    const keptTrunks: Record<string, unknown>[] = [];
    for (const raw of draftObjectValues(rawState.trunks)) {
        const view = readProbeHost(raw);
        const bounds = hostRecordBounds(view, false, resolveRoot, resolveKnot);
        if (!bounds || !insideWindow(bounds)) continue;
        keepRoot(view.rootId);
        keepKnot(view.parentKnotId);
        keptTrunks.push(trimmedHost(view));
    }

    const keptBranches: Record<string, unknown>[] = [];
    for (const raw of draftObjectValues(rawState.branches)) {
        const view = readProbeHost(raw);
        const bounds = hostRecordBounds(view, true, resolveRoot, resolveKnot);
        if (!bounds || !insideWindow(bounds)) continue;
        keepRoot(view.rootId);
        keepKnot(view.parentKnotId);
        keptBranches.push(trimmedHost(view));
    }

    const keptSticks: Record<string, unknown>[] = [];
    for (const raw of draftObjectValues(rawState.sticks)) {
        const view = readProbeHost(raw);
        const bounds = stickRecordBounds(view);
        if (!bounds || !insideWindow(bounds)) continue;
        keptSticks.push(trimmedHost(view));
    }

    const keptTwigs: Record<string, unknown>[] = [];
    for (const raw of draftObjectValues(rawState.twigs)) {
        const view = readProbeHost(raw);
        const bounds = twigRecordBounds(view);
        if (!bounds || !insideWindow(bounds)) continue;
        keptTwigs.push(trimmedHost(view));
    }

    const keptLeaves: Record<string, unknown>[] = [];
    for (const raw of draftObjectValues(rawState.leaves)) {
        const view = readProbeLeaf(raw);
        const bounds = leafRecordBounds(view, resolveKnot);
        if (!bounds || !insideWindow(bounds)) continue;
        keepKnot(view.parentKnotId);
        keptLeaves.push(trimmedLeaf(view));
    }

    const keptBraces: Record<string, unknown>[] = [];
    for (const raw of draftObjectValues(rawState.braces)) {
        const view = readProbeBrace(raw);
        const bounds = braceRecordBounds(view, resolveKnot);
        if (!bounds || !insideWindow(bounds)) continue;
        keepKnot(view.startKnotId);
        keepKnot(view.endKnotId);
        keptBraces.push(trimmedBrace(view));
    }

    const filteredState = {
        roots: collectionFromEntries(Array.from(keptRoots.values()).map(trimmedRoot)),
        knots: collectionFromEntries(Array.from(keptKnots.values()).map(trimmedKnot)),
        trunks: collectionFromEntries(keptTrunks),
        branches: collectionFromEntries(keptBranches),
        sticks: collectionFromEntries(keptSticks),
        twigs: collectionFromEntries(keptTwigs),
        leaves: collectionFromEntries(keptLeaves),
        braces: collectionFromEntries(keptBraces),
        kickstands: {},
    } as unknown as SupportState;
    return buildDraftSnapshotDto(filteredState, modelId);
}

function probeDraftSnapshotForInput(
    input: NativeProbeAngledBridgeInput,
): PlacementSessionDraft {
    const maxSpanMm = input.maxSpanMm ?? 5.0;
    const { tipPos, twigRadiusMm } = input;
    if (!Number.isFinite(maxSpanMm)
        || !Number.isFinite(twigRadiusMm)
        || !Number.isFinite(tipPos.x)
        || !Number.isFinite(tipPos.y)
        || !Number.isFinite(tipPos.z)) {
        return buildDraftSnapshotDto(input.draft, input.modelId);
    }
    try {
        return buildAngledProbeDraftSnapshot(
            input.draft,
            tipPos,
            twigRadiusMm,
            maxSpanMm,
            input.modelId,
        );
    } catch {
        return buildDraftSnapshotDto(input.draft, input.modelId);
    }
}

function parseAngledBridge(raw: unknown): NativeProbeAngledBridgeResult | null {
    const parsed = parseBridge(raw);
    if (!parsed) return null;
    if (parsed.kind !== 'twig') {
        warnOnce('malformed native angled bridge kind');
        return null;
    }
    const record = raw as Record<string, unknown>;
    const bPos = parseVec3(record.bPos);
    const bNormal = parseVec3(record.bNormal);
    if (!bPos || !bNormal) {
        warnOnce('malformed native angled bridge anchors');
        return null;
    }
    return { kind: 'twig', entity: parsed.entity, bPos, bNormal };
}

/**
 * Run the native non-overhang angled short-bridge rescue for one tip contact.
 *
 * Rust runs `probeAngledShortBridge` and the `isBridgeClear` callback
 * (vertical slant, tip conflict over the nearby snapshot, leaf-cone crossing
 * over the draft snapshot), then builds the `buildTwig` entity and applies
 * `buildTwig`'s mesh collision gate. Returns `unavailable` when native is
 * unavailable, the tip snapshot is too large, the request fails, or the
 * response is malformed; `none` when native ran and no landing cleared; or
 * `result`. Only `unavailable` falls back to JS `probeAngledShortBridge` +
 * `buildTwig`.
 */
export function probeAngledBridgeNative(
    mesh: THREE.Mesh | undefined,
    input: NativeProbeAngledBridgeInput,
): NativeProbeAngledBridgeOutcome {
    if (!mesh || !canUseNativeRpc() || !isSingleItemNativeRpcEnabled()) return { status: 'unavailable' };
    let cacheKey: string | undefined;
    try {
        cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    } catch {
        return { status: 'unavailable' };
    }
    if (!cacheKey) return { status: 'unavailable' };

    let tipEntries: Record<string, unknown>[] | undefined;
    if (input.tipIndex) {
        const nearby = collectAngledTipEntries(
            input.tipIndex,
            input.tipPos,
            input.twigRadiusMm,
            input.maxSpanMm ?? 5.0,
        );
        if (!nearby) return { status: 'unavailable' };
        tipEntries = nearby.map(serializeTipEntry);
    }

    const settings = liveCavityBridgeSettings(input.settings);
    if (input.edgeSafeguards !== undefined) settings.edgeSafeguards = input.edgeSafeguards;

    const request: Record<string, unknown> = {
        op: PROBE_ANGLED_BRIDGE_OP,
        cacheKey,
        tipPos: [input.tipPos.x, input.tipPos.y, input.tipPos.z],
        tipNormal: [input.tipNormal.x, input.tipNormal.y, input.tipNormal.z],
        modelId: input.modelId,
        twigRadiusMm: input.twigRadiusMm,
        requireInteriorBacking: input.requireInteriorBacking ?? true,
        extraAnglesDeg: [...(input.extraAnglesDeg ?? [])],
        excludeEntityIds: input.excludeEntityIds ? [...input.excludeEntityIds] : [],
        draft: probeDraftSnapshotForInput(input),
        tipContactDiameterMm: input.tipContactDiameterMm,
        idSeed: input.idSeed ?? createIdSeed(),
        settings,
    };
    if (input.minSpanMm !== undefined) request.minSpanMm = input.minSpanMm;
    if (input.maxSpanMm !== undefined) request.maxSpanMm = input.maxSpanMm;
    if (input.minDropZMm !== undefined) request.minDropZMm = input.minDropZMm;
    if (input.maxCantDeg !== undefined) request.maxCantDeg = input.maxCantDeg;
    if (input.offsetsMm !== undefined) request.offsetsMm = [...input.offsetsMm];
    if (input.radiiMm !== undefined) request.radiiMm = [...input.radiiMm];
    if (input.anglesDeg !== undefined) request.anglesDeg = [...input.anglesDeg];
    if (input.minRayNormalDot !== undefined) request.minRayNormalDot = input.minRayNormalDot;
    if (input.minFloorNormalZ !== undefined) request.minFloorNormalZ = input.minFloorNormalZ;
    if (tipEntries) request.tipEntries = tipEntries;
    if (input.origin !== undefined) request.origin = input.origin;

    const response = sendRequest<RawSessionResponse>(request);
    if (!response || response.status !== 0 || !response.result
        || typeof response.result !== 'object' || Array.isArray(response.result)) {
        if (response && response.status !== 0) {
            warnOnce(response.error ?? `status ${response.status}`);
        }
        return { status: 'unavailable' };
    }
    const result = response.result as { bridge?: unknown };
    if (result.bridge === null) return { status: 'none' };
    if (result.bridge === undefined) return { status: 'unavailable' };
    const bridge = parseAngledBridge(result.bridge);
    if (!bridge) return { status: 'unavailable' };
    return { status: 'result', result: bridge };
}
