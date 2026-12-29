import * as THREE from 'three';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { buildScopedSupportGeometryGroup, extractScopedSupportPayload } from '@/features/export/logic/supportExportReconstruction';
import { buildSupportExportGroup } from '@/supports/exportGeometry/seam';
import { getModelIdForSupportEntityId } from '@/supports/state';
import { SUPPORT_TYPES } from '@/supports/supportTypeRegistry';
import { putNativeBuffer, dropNativeMeshes } from '@/utils/nativeMeshStore';
import { loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import { ensureCachedWorldMesh, recordNativeMeshUsage, runWithCachedWorldMesh } from '@/utils/nativeMeshCache';
import {
    appendGeometryWorldTriangles,
    geometryTriangleCount,
    triangleSoupBounds,
    worldMeshKey,
    type TriangleSoupBounds,
} from '@/utils/modelTriangleSoup';
import type { SupportState } from '../types';
import { getSettings } from '../Settings/state';
import { prefetchBranchConePlacementsAsync } from '../SupportTypes/Branch/branchBuilder';
import {
    closeResidualSliceIslands,
    collectResidualClosureConeQueries,
    forestReportSnapshotSummary,
    preFanResidualSliceIslandsNative,
    reinforcePostClosureStressTips,
    type ClosureTimingBreakdown,
    type PreFannedResidualClosureData,
    type ResidentResidualClosureSession,
} from './autoPlace';
import { destroyNativePlacementSessionAsync } from './nativePlacementSession';
import { canonicalSupportStateKey, copySupportInteractionState } from './supportCacheKey';
import {
    buildSupportPrimitiveDelta,
    collectSupportPrimitiveChunks,
    entityExportDependencies,
    entitySoupSignature,
    putNativePrimitiveBuffer,
    type SupportPrimitiveBaseline,
    type SupportPrimitiveSessionCache,
} from './supportSlicePrimitives';
import type { AutoSupportSettings } from './settings';
import type { AutoSupportPlan, ForestReport } from './types';

export interface NativeResidualVoxelIsland {
    id: string;
    source: string;
    contact: { x: number; y: number; z: number };
    baseZ: number;
    rawBaseZ?: number;
    areaMm2: number;
    peakAreaMm2?: number;
    isDetached?: boolean;
    layerSpan?: [number, number];
}

export interface SliceRasterGrid {
    buildWidthMm: number;
    buildDepthMm: number;
    sourceWidthPx: number;
    sourceHeightPx: number;
}

export interface SliceVerificationOptions {
    layerHeightMm?: number;
    pxMm?: number;
    /** Active printer raster layout; aligns verification pixel centers with production. */
    rasterGrid?: SliceRasterGrid;
    supportBufferMm?: number;
    maxPasses?: number;
    settingsOverride?: Partial<AutoSupportSettings>;
    resinTensileMpa?: number;
    /** Defer post-closure stress reinforcement to a caller (e.g. worker RPC). */
    skipPostClosureStress?: boolean;
}

export interface SliceVerificationGrid {
    pxMm: number;
    /** Global grid origin passed to the scanner (scanner center = origin + (i + 0.5) * px). */
    originXMm?: number;
    /** GridRef.origin_z (world Y center = -(origin_z + (row + 0.5) * px)). */
    originZMm?: number;
    approximate: boolean;
}

/**
 * Resolve the verification crop grid. With active printer metadata the crop is
 * anchored to the production plate lattice (plate corner origin, resolution
 * spacing) so each scanner cell matches a printer pixel center. A square
 * scanner cannot represent anisotropic XY pixels; it uses the finer pitch and
 * marks the result approximate instead of claiming equivalence.
 */
export function resolveSliceVerificationGrid(
    soupOrBounds: Float32Array | TriangleSoupBounds,
    requestedPxMm?: number,
    rasterGrid?: SliceRasterGrid,
): SliceVerificationGrid {
    const fallbackPx = Math.max(0.02, requestedPxMm ?? 0.05);
    if (!rasterGrid
        || !(rasterGrid.buildWidthMm > 0)
        || !(rasterGrid.buildDepthMm > 0)
        || !(rasterGrid.sourceWidthPx > 1)
        || !(rasterGrid.sourceHeightPx > 1)) {
        return { pxMm: fallbackPx, approximate: true };
    }
    const bounds = soupOrBounds instanceof Float32Array
        ? triangleSoupBounds(soupOrBounds)
        : soupOrBounds;
    if (!Number.isFinite(bounds.minX) || !Number.isFinite(bounds.minY)) {
        return { pxMm: fallbackPx, approximate: true };
    }
    const resX = Math.max(1, Math.round(rasterGrid.sourceWidthPx));
    const resY = Math.max(1, Math.round(rasterGrid.sourceHeightPx));
    // The production raster projects plate corners onto pixel indices 0..res-1.
    const pxX = rasterGrid.buildWidthMm / Math.max(1, resX - 1);
    const pxY = rasterGrid.buildDepthMm / Math.max(1, resY - 1);
    if (!(pxX > 0) || !(pxY > 0) || !Number.isFinite(pxX) || !Number.isFinite(pxY)) {
        return { pxMm: fallbackPx, approximate: true };
    }
    const isotropic = Math.abs(pxX - pxY) <= Math.max(pxX, pxY) * 1e-6;
    const pxMm = isotropic ? (pxX + pxY) / 2 : Math.min(pxX, pxY);
    const halfW = rasterGrid.buildWidthMm / 2;
    const halfD = rasterGrid.buildDepthMm / 2;
    const colStart = Math.floor((bounds.minX + halfW) / pxMm) - 1;
    const rowStart = Math.floor((halfD - bounds.maxY) / pxMm) - 1;
    return {
        pxMm,
        originXMm: -halfW + colStart * pxMm,
        // GridRef.origin_z stores -top_world_y for the row grid.
        originZMm: -halfD + rowStart * pxMm,
        approximate: !isotropic,
    };
}

export interface SliceVerifyNativeTimingDetail {
    patch: boolean;
    layers: number;
    dirtyLayers: number;
    modelOnlyHit: boolean;
    modelMasksMs: number;
    supportRasterMs: number;
    mergeMs: number;
    dirtyMs: number;
    rescanMs: number;
    trackerMs: number;
    finishMs: number;
    islands: number;
}

export interface SliceVerificationBreakdown {
    scanMs: number;
    closeMs: number;
    scans: number;
    closures: number;
    soupMs?: number;
    uploadMs?: number;
    uploadBytes?: number;
    uploadCount?: number;
    nativeScanMs?: number;
    dropMs?: number;
    closurePoolMs?: number;
    closureNormalMs?: number;
    closureFanMs?: number;
    closurePlaceMs?: number;
    closureBridgeMs?: number;
    cacheHit?: boolean;
    nativeDetails?: SliceVerifyNativeTimingDetail[];
}

export interface SliceVerificationOutcome {
    plan: AutoSupportPlan;
    /** Number of scanner passes, including the final read-only scan. */
    passes: number;
    /** Residual detached starts from the last scan (the final geometry when `verified`). */
    residualCount: number;
    closedCount: number;
    /** Residual detached starts from the last scan, not placement leftovers. */
    unresolved: DetectedIsland[];
    /** True when the reported residuals were measured on the final geometry. */
    verified: boolean;
}

const LOG_PREFIX = '[AutoSupport]';

const verifiedPlanCache = new Map<string, SliceVerificationOutcome>();
const MAX_VERIFIED_PLAN_CACHE = 4;

function hashVerificationKey(value: string): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < value.length; i++) {
        const ch = value.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function verificationCacheKey(
    plan: AutoSupportPlan,
    modelId: string,
    mesh: THREE.Mesh,
    layerHeightMm: number,
    grid: SliceVerificationGrid,
    supportBufferMm: number | undefined,
    settingsOverride: Partial<AutoSupportSettings> | undefined,
): string {
    return hashVerificationKey([
        modelId,
        worldMeshKey(modelId, mesh),
        layerHeightMm,
        grid.pxMm,
        grid.originXMm ?? '',
        grid.originZMm ?? '',
        grid.approximate ? 1 : 0,
        supportBufferMm ?? '',
        JSON.stringify(settingsOverride ?? null),
        canonicalSupportStateKey(plan.support, modelId),
        JSON.stringify(settingsSnapshotForVerification()),
    ].join('|'));
}

let _settingsForVerification: () => unknown = () => '';

/** Installed by the worker client so verification cache keys see live settings. */
export function configureVerificationSettingsSnapshot(reader: () => unknown): void {
    _settingsForVerification = reader;
}

function settingsSnapshotForVerification(): unknown {
    return _settingsForVerification();
}

export function clearVerifiedPlanCache(): void {
    verifiedPlanCache.clear();
}

let lastVerificationBreakdown: SliceVerificationBreakdown | undefined;

/** Timing split for the verification call just completed (diagnostics only). */
export function consumeSliceVerificationBreakdown(): SliceVerificationBreakdown | undefined {
    const breakdown = lastVerificationBreakdown;
    lastVerificationBreakdown = undefined;
    return breakdown;
}

export { buildWorldMeshTriangleSoup } from '@/utils/modelTriangleSoup';

export type SupportSoupSessionCache = Map<object, {
    signature: string;
    triangles: Float32Array;
}>;

interface SupportSoupChunk {
    entity: object;
    signature: string | null;
    triangles: Float32Array;
}

function concatenateChunks(chunks: ReadonlyArray<Float32Array>): Float32Array {
    if (chunks.length === 0) return new Float32Array(0);
    if (chunks.length === 1) return chunks[0];
    let total = 0;
    for (const chunk of chunks) total += chunk.length;
    const out = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

function collectSupportSoupChunks(
    state: SupportState,
    modelId: string,
    sessionCache: SupportSoupSessionCache,
): SupportSoupChunk[] {
    const payload = extractScopedSupportPayload(state, [modelId]) as unknown as Record<string, readonly { id: string }[]>;
    const context = {
        supportState: state,
        modelIdOf: getModelIdForSupportEntityId,
    };
    const chunks: SupportSoupChunk[] = [];
    for (const descriptor of SUPPORT_TYPES) {
        const rows = payload[descriptor.location.key] ?? [];
        for (const entity of rows) {
            const deps = entityExportDependencies(state, descriptor.id, entity);
            const signature = entitySoupSignature(entity, deps);
            const cached = sessionCache.get(entity);
            let triangles: Float32Array;
            if (cached && signature !== null && cached.signature === signature) {
                triangles = cached.triangles;
            } else {
                const built = buildSupportExportGroup(descriptor.id, entity as never, context);
                if (!built) {
                    triangles = new Float32Array(0);
                } else {
                    triangles = trianglesForExportGroup(built).triangles;
                }
                if (signature !== null) sessionCache.set(entity, { signature, triangles });
            }
            chunks.push({ entity: entity as object, signature, triangles });
        }
    }
    return chunks;
}

type SupportSoupBaseline = Map<object, string | null>;

function buildSupportSoupDelta(
    state: SupportState,
    modelId: string,
    sessionCache: SupportSoupSessionCache,
    baseline: SupportSoupBaseline | null,
): { soup: Float32Array | null; delta: Float32Array | null; signatures: SupportSoupBaseline } {
    const chunks = collectSupportSoupChunks(state, modelId, sessionCache);
    const signatures: SupportSoupBaseline = new Map();
    for (const chunk of chunks) signatures.set(chunk.entity, chunk.signature);
    if (!baseline) {
        return {
            soup: concatenateChunks(chunks.filter((chunk) => chunk.triangles.length > 0).map((chunk) => chunk.triangles)),
            delta: null,
            signatures,
        };
    }
    const current = new Set(chunks.map((chunk) => chunk.entity));
    for (const entity of baseline.keys()) {
        if (!current.has(entity)) {
            return {
                soup: concatenateChunks(chunks.filter((chunk) => chunk.triangles.length > 0).map((chunk) => chunk.triangles)),
                delta: null,
                signatures,
            };
        }
    }
    const deltaChunks: Float32Array[] = [];
    for (const chunk of chunks) {
        const previous = baseline.get(chunk.entity);
        if (previous === undefined) {
            // Added entities only gain geometry; the native verifier unions
            // patches onto its cached base mask.
            if (chunk.triangles.length > 0) deltaChunks.push(chunk.triangles);
        } else if (previous !== chunk.signature) {
            // A changed existing entity cannot be represented by a union patch:
            // the base mask would keep the old geometry too. Re-upload full.
            return {
                soup: concatenateChunks(
                    chunks.filter((chunk) => chunk.triangles.length > 0).map((chunk) => chunk.triangles),
                ),
                delta: null,
                signatures,
            };
        }
    }
    return {
        // The full concatenation is only needed if a fallback upload runs.
        soup: null,
        delta: concatenateChunks(deltaChunks),
        signatures,
    };
}

function trianglesForExportGroup(group: THREE.Group): { triangles: Float32Array; count: number } {
    const meshes: THREE.Mesh[] = [];
    const geometriesToDispose = new Set<THREE.BufferGeometry>();
    try {
        group.updateMatrixWorld(true);
        group.traverse((obj) => {
            if (obj instanceof THREE.Mesh && obj.geometry) {
                geometriesToDispose.add(obj.geometry);
                meshes.push(obj);
            }
        });
        let count = 0;
        for (const mesh of meshes) count += geometryTriangleCount(mesh.geometry as THREE.BufferGeometry);
        if (count === 0) return { triangles: new Float32Array(0), count: 0 };
        const triangles = new Float32Array(count * 9);
        let offset = 0;
        for (const mesh of meshes) {
            offset = appendGeometryWorldTriangles(mesh.geometry as THREE.BufferGeometry, mesh.matrixWorld, triangles, offset);
        }
        return { triangles, count };
    } finally {
        for (const geometry of geometriesToDispose) geometry.dispose();
    }
}

/**
 * Flatten a model's authored/generated supports into a world-space triangle soup
 * using the export geometry builder (shafts, joints, roots, contact cones, kickstands).
 */
export function buildSupportTriangleSoup(
    state: SupportState,
    modelId: string,
    sessionCache?: SupportSoupSessionCache,
): Float32Array {
    if (sessionCache) {
        const chunks = collectSupportSoupChunks(state, modelId, sessionCache)
            .filter((chunk) => chunk.triangles.length > 0)
            .map((chunk) => chunk.triangles);
        return concatenateChunks(chunks);
    }
    const group = buildScopedSupportGeometryGroup(state, [modelId]);
    const meshes: THREE.Mesh[] = [];
    const geometriesToDispose = new Set<THREE.BufferGeometry>();

    try {
        group.updateMatrixWorld(true);
        group.traverse((obj) => {
            if (obj instanceof THREE.Mesh && obj.geometry) {
                geometriesToDispose.add(obj.geometry);
                meshes.push(obj);
            }
        });
        let triangles = 0;
        for (const mesh of meshes) triangles += geometryTriangleCount(mesh.geometry as THREE.BufferGeometry);
        const out = new Float32Array(triangles * 9);
        let offset = 0;
        for (const mesh of meshes) {
            offset = appendGeometryWorldTriangles(mesh.geometry as THREE.BufferGeometry, mesh.matrixWorld, out, offset);
        }
        return out;
    } finally {
        for (const geometry of geometriesToDispose) {
            geometry.dispose();
        }
    }
}

export function mapResidualToDetectedIsland(raw: NativeResidualVoxelIsland): DetectedIsland {
    return {
        id: raw.id,
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        interior: false,
        grounded: false,
        contact: new THREE.Vector3(raw.contact.x, raw.contact.y, raw.contact.z),
        baseZ: raw.baseZ,
        rawBaseZ: raw.rawBaseZ ?? raw.baseZ,
        areaMm2: Math.max(0.01, raw.areaMm2 ?? 0.01),
        peakAreaMm2: raw.peakAreaMm2 ?? raw.areaMm2 ?? 0.01,
        layerSpan: raw.layerSpan,
    };
}

function attachSliceVerification(
    analytics: AutoSupportPlan['analytics'],
    summary: NonNullable<ForestReport['sliceVerification']>,
    support?: SupportState,
): AutoSupportPlan['analytics'] {
    if (!analytics.forestReport) return analytics;
    const counts = support && analytics.forestReport.modelId !== undefined
        ? forestReportSnapshotSummary(support, analytics.forestReport.modelId)
        : {};
    return {
        ...analytics,
        forestReport: {
            ...analytics.forestReport,
            ...counts,
            sliceVerification: summary,
        },
    };
}

const UNVERIFIED_SUMMARY: NonNullable<ForestReport['sliceVerification']> = {
    verified: false,
    passes: 0,
    residualCount: 0,
    closedCount: 0,
    unresolvedCount: 0,
};

export function withSliceVerificationReport(
    plan: AutoSupportPlan,
    summary: NonNullable<ForestReport['sliceVerification']>,
): AutoSupportPlan {
    const resultAnalytics = plan.result.analytics
        ? attachSliceVerification(plan.result.analytics, summary, plan.support)
        : undefined;
    return {
        ...plan,
        analytics: attachSliceVerification(plan.analytics, summary, plan.support),
        result: resultAnalytics
            ? { ...plan.result, analytics: resultAnalytics }
            : plan.result,
    };
}

interface SupportSoupUploadState {
    baseMeshId: string | null;
    signatures: SupportSoupBaseline | null;
}

interface SupportPrimitiveUploadState {
    baseId: string | null;
    signatures: SupportPrimitiveBaseline | null;
    disabled: boolean;
}

function primitiveFallbackMessage(error: unknown): boolean {
    const message = typeof error === 'string'
        ? error
        : error instanceof Error
            ? error.message
            : '';
    return message.includes('support-primitives:');
}

async function scanSliceResidualsWithPrimitives(
    core: TauriCoreModule,
    modelMeshId: string,
    support: SupportState,
    modelId: string,
    layerHeightMm: number,
    grid: SliceVerificationGrid,
    supportBufferMm: number | undefined,
    breakdown: SliceVerificationBreakdown | undefined,
    sessionCache: SupportPrimitiveSessionCache,
    uploadState: SupportPrimitiveUploadState,
): Promise<NativeResidualVoxelIsland[] | null> {
    const prepStartedAt = performance.now();
    const chunks = collectSupportPrimitiveChunks(support, modelId, sessionCache);
    if (!chunks) {
        if (breakdown) breakdown.soupMs = (breakdown.soupMs ?? 0) + (performance.now() - prepStartedAt);
        return null;
    }
    const built = buildSupportPrimitiveDelta(
        chunks,
        uploadState.baseId ? uploadState.signatures : null,
    );
    if (breakdown) breakdown.soupMs = (breakdown.soupMs ?? 0) + (performance.now() - prepStartedAt);

    const oldBase = uploadState.baseId;
    let nextBase = oldBase;
    let uploadedBase: string | null = null;
    let patchId: string | null = null;
    let scanSucceeded = false;

    try {
        if (built.full !== null) {
            if (built.full.byteLength > 0) {
                const uploadStartedAt = performance.now();
                try {
                    uploadedBase = await putNativePrimitiveBuffer(core, built.full);
                } catch {
                    return null;
                }
                nextBase = uploadedBase;
                recordNativeMeshUsage('verificationSupports', 'upload');
                if (breakdown) {
                    breakdown.uploadBytes = (breakdown.uploadBytes ?? 0) + built.full.byteLength;
                    breakdown.uploadCount = (breakdown.uploadCount ?? 0) + 1;
                    breakdown.uploadMs = (breakdown.uploadMs ?? 0) + (performance.now() - uploadStartedAt);
                }
            } else {
                nextBase = null;
            }
        } else if (built.delta !== null && built.delta.byteLength > 0 && nextBase) {
            const uploadStartedAt = performance.now();
            try {
                patchId = await putNativePrimitiveBuffer(core, built.delta);
            } catch {
                return null;
            }
            recordNativeMeshUsage('verificationSupports', 'upload');
            if (breakdown) {
                breakdown.uploadBytes = (breakdown.uploadBytes ?? 0) + built.delta.byteLength;
                breakdown.uploadCount = (breakdown.uploadCount ?? 0) + 1;
                breakdown.uploadMs = (breakdown.uploadMs ?? 0) + (performance.now() - uploadStartedAt);
            }
        }

        const scanStartedAt = performance.now();
        let result: NativeResidualVoxelIsland[];
        try {
            result = await core.invoke<NativeResidualVoxelIsland[]>(
                'verify_supports_slice_islands_reusable',
                {
                    modelMeshId,
                    supportMeshId: null,
                    ...(nextBase !== null ? { supportPrimitivesId: nextBase } : {}),
                    ...(patchId !== null ? { supportPrimitivesPatchId: patchId } : {}),
                    layerHeightMm,
                    pxMm: grid.pxMm,
                    supportBufferMm: supportBufferMm ?? null,
                    ...(grid.originXMm !== undefined && grid.originZMm !== undefined
                        ? { gridOriginXMm: grid.originXMm, gridOriginZMm: grid.originZMm }
                        : {}),
                },
            );
        } catch (error) {
            if (primitiveFallbackMessage(error)) return null;
            throw error;
        }
        scanSucceeded = true;
        if (breakdown) breakdown.nativeScanMs = (breakdown.nativeScanMs ?? 0) + (performance.now() - scanStartedAt);

        if (nextBase !== oldBase) {
            uploadState.baseId = nextBase;
            if (oldBase && oldBase !== nextBase) {
                const dropStartedAt = performance.now();
                await dropNativeMeshes(core, [oldBase]).catch(() => undefined);
                if (breakdown) breakdown.dropMs = (breakdown.dropMs ?? 0) + (performance.now() - dropStartedAt);
            }
        }
        uploadState.signatures = nextBase ? built.signatures : null;
        return result;
    } finally {
        if (patchId !== null) {
            await dropNativeMeshes(core, [patchId]).catch(() => undefined);
        }
        if (!scanSucceeded && uploadedBase !== null && uploadState.baseId !== uploadedBase) {
            await dropNativeMeshes(core, [uploadedBase]).catch(() => undefined);
        }
    }
}

async function scanSliceResiduals(
    core: TauriCoreModule,
    modelMeshId: string,
    support: SupportState,
    modelId: string,
    layerHeightMm: number,
    grid: SliceVerificationGrid,
    supportBufferMm: number | undefined,
    breakdown?: SliceVerificationBreakdown,
    supportSoupCache?: SupportSoupSessionCache,
    uploadState?: SupportSoupUploadState,
    supportPrimitiveCache?: SupportPrimitiveSessionCache,
    primitiveUploadState?: SupportPrimitiveUploadState,
): Promise<NativeResidualVoxelIsland[]> {
    if (supportPrimitiveCache && primitiveUploadState && !primitiveUploadState.disabled) {
        const primitiveResult = await scanSliceResidualsWithPrimitives(
            core,
            modelMeshId,
            support,
            modelId,
            layerHeightMm,
            grid,
            supportBufferMm,
            breakdown,
            supportPrimitiveCache,
            primitiveUploadState,
        );
        if (primitiveResult !== null) return primitiveResult;
        if (primitiveUploadState.baseId) {
            const baseId = primitiveUploadState.baseId;
            primitiveUploadState.baseId = null;
            primitiveUploadState.signatures = null;
            const dropStartedAt = performance.now();
            await dropNativeMeshes(core, [baseId]).catch(() => undefined);
            if (breakdown) breakdown.dropMs = (breakdown.dropMs ?? 0) + (performance.now() - dropStartedAt);
        }
        primitiveUploadState.disabled = true;
    }
    const soupStartedAt = performance.now();
    let supportSoup: Float32Array | null = null;
    let delta: Float32Array | null = null;
    let nextSignatures = uploadState?.signatures ?? null;
    if (uploadState && supportSoupCache) {
        const built = buildSupportSoupDelta(
            support,
            modelId,
            supportSoupCache,
            uploadState.baseMeshId ? uploadState.signatures : null,
        );
        supportSoup = built.soup;
        delta = built.delta;
        nextSignatures = built.signatures;
    } else {
        supportSoup = buildSupportTriangleSoup(support, modelId, supportSoupCache);
    }
    if (breakdown) breakdown.soupMs = (breakdown.soupMs ?? 0) + (performance.now() - soupStartedAt);
    let supportMeshId: string | null = null;
    let patchMeshId: string | null = null;
    let nextBaseId: string | null = null;
    let uploadedThisPass = false;
    let reusedBase = false;
    let scanSucceeded = false;
    try {
        const fullSoup = (): Float32Array =>
            supportSoup ?? buildSupportTriangleSoup(support, modelId, supportSoupCache);
        if ((uploadState && uploadState.baseMeshId && delta !== null) || (supportSoup && supportSoup.length >= 9)) {
            const uploadStartedAt = performance.now();
            if (uploadState && uploadState.baseMeshId && delta !== null) {
                if (delta.length >= 9) {
                    patchMeshId = await putNativeBuffer(
                        core,
                        new Uint8Array(delta.buffer, delta.byteOffset, delta.byteLength),
                    );
                    supportMeshId = uploadState.baseMeshId;
                    uploadedThisPass = true;
                    if (breakdown) {
                        breakdown.uploadBytes = (breakdown.uploadBytes ?? 0) + delta.byteLength;
                        breakdown.uploadCount = (breakdown.uploadCount ?? 0) + 1;
                    }
                } else {
                    supportMeshId = uploadState.baseMeshId;
                    reusedBase = true;
                }
            } else {
                const uploadedSoup = supportSoup ?? fullSoup();
                supportMeshId = await putNativeBuffer(
                    core,
                    new Uint8Array(uploadedSoup.buffer, uploadedSoup.byteOffset, uploadedSoup.byteLength),
                );
                uploadedThisPass = true;
                if (breakdown) {
                    breakdown.uploadBytes = (breakdown.uploadBytes ?? 0) + uploadedSoup.byteLength;
                    breakdown.uploadCount = (breakdown.uploadCount ?? 0) + 1;
                }
                if (uploadState) nextBaseId = supportMeshId;
            }
            if (breakdown) breakdown.uploadMs = (breakdown.uploadMs ?? 0) + (performance.now() - uploadStartedAt);
            if (uploadedThisPass) recordNativeMeshUsage('verificationSupports', 'upload');
            if (reusedBase) recordNativeMeshUsage('verificationSupports', 'reuse');
        }
        const scanStartedAt = performance.now();
        const result = await core.invoke<NativeResidualVoxelIsland[]>(
            'verify_supports_slice_islands_reusable',
            {
                modelMeshId,
                supportMeshId,
                ...(patchMeshId !== null ? { supportPatchMeshId: patchMeshId } : {}),
                layerHeightMm,
                pxMm: grid.pxMm,
                supportBufferMm: supportBufferMm ?? null,
                ...(grid.originXMm !== undefined && grid.originZMm !== undefined
                    ? { gridOriginXMm: grid.originXMm, gridOriginZMm: grid.originZMm }
                    : {}),
            },
        );
        scanSucceeded = true;
        if (breakdown) breakdown.nativeScanMs = (breakdown.nativeScanMs ?? 0) + (performance.now() - scanStartedAt);
        return result;
    } finally {
        if (patchMeshId !== null) {
            await dropNativeMeshes(core, [patchMeshId]).catch(() => undefined);
        }
        if (uploadState) {
            if (nextBaseId !== null) {
                const oldBase = uploadState.baseMeshId;
                uploadState.baseMeshId = nextBaseId;
                uploadState.signatures = nextSignatures;
                if (oldBase && oldBase !== nextBaseId) {
                    await dropNativeMeshes(core, [oldBase]).catch(() => undefined);
                }
            } else if (uploadState.baseMeshId && scanSucceeded) {
                // The native base stayed in place and either the delta was
                // applied as a patch or nothing changed; advance the signatures
                // so the next pass only sends newer geometry.
                uploadState.signatures = nextSignatures;
            } else if (!reusedBase && supportMeshId !== null && supportMeshId !== uploadState.baseMeshId) {
                await dropNativeMeshes(core, [supportMeshId]).catch(() => undefined);
            }
        } else if (supportMeshId !== null) {
            const dropStartedAt = performance.now();
            await dropNativeMeshes(core, [supportMeshId]).catch(() => undefined);
            if (breakdown) breakdown.dropMs = (breakdown.dropMs ?? 0) + (performance.now() - dropStartedAt);
        }
    }
}

/**
 * Verify the combined `Model ∪ Supports` slice stack through the native Rust
 * island scanner and run targeted closure for any remaining detached starts.
 * No-ops gracefully outside a Tauri runtime.
 */
export async function verifyAndCloseSliceIslands(
    initialPlan: AutoSupportPlan,
    modelId: string,
    mesh: THREE.Mesh,
    options?: SliceVerificationOptions,
): Promise<SliceVerificationOutcome> {
    const breakdown: SliceVerificationBreakdown = {
        scanMs: 0,
        closeMs: 0,
        scans: 0,
        closures: 0,
    };
    lastVerificationBreakdown = breakdown;
    const core = await loadTauriCore();
    if (!core || typeof core.invoke !== 'function') {
        return {
            plan: withSliceVerificationReport(initialPlan, UNVERIFIED_SUMMARY),
            passes: 0,
            residualCount: 0,
            closedCount: 0,
            unresolved: [],
            verified: false,
        };
    }

    const layerHeightMm = Math.max(0.01, options?.layerHeightMm ?? 0.05);
    const maxPasses = Math.max(1, options?.maxPasses ?? 2);
    if (geometryTriangleCount(mesh.geometry as THREE.BufferGeometry) === 0) {
        return {
            plan: withSliceVerificationReport(initialPlan, UNVERIFIED_SUMMARY),
            passes: 0,
            residualCount: 0,
            closedCount: 0,
            unresolved: [],
            verified: false,
        };
    }
    const supportBufferMm = options?.supportBufferMm;
    // Uploading and measuring the model soup now yields bounds shared across
    // every pass; the native store keeps it for cached scans and precompute.
    const cachedModel = await ensureCachedWorldMesh(core, modelId, mesh, 'verification');
    const verificationGrid = resolveSliceVerificationGrid(cachedModel.bounds, options?.pxMm, options?.rasterGrid);
    const supportSoupCache: SupportSoupSessionCache = new Map();
    const supportUploadState: SupportSoupUploadState = {
        baseMeshId: null,
        signatures: null,
    };
    const supportPrimitiveCache: SupportPrimitiveSessionCache = new Map();
    const supportPrimitiveUploadState: SupportPrimitiveUploadState = {
        baseId: null,
        signatures: null,
        disabled: false,
    };
    const cacheKey = verificationCacheKey(
        initialPlan,
        modelId,
        mesh,
        layerHeightMm,
        verificationGrid,
        supportBufferMm,
        options?.settingsOverride,
    );
    const cachedVerified = verifiedPlanCache.get(cacheKey);
    if (cachedVerified) {
        verifiedPlanCache.delete(cacheKey);
        verifiedPlanCache.set(cacheKey, cachedVerified);
        lastVerificationBreakdown = { scanMs: 0, closeMs: 0, scans: 0, closures: 0, cacheHit: true };
        console.log(LOG_PREFIX, 'Slice verification cache hit — reusing verified plan.');
        const cloned = typeof structuredClone === 'function' ? structuredClone(cachedVerified) : cachedVerified;
        copySupportInteractionState(cloned.plan.support, initialPlan.support);
        if (cloned.plan.before && cloned.plan.before !== cloned.plan.support) {
            copySupportInteractionState(cloned.plan.before, initialPlan.support);
        }
        return cloned;
    }
    const scanResidualsOnCachedModel = (
        support: SupportState,
    ) => runWithCachedWorldMesh(
        core,
        modelId,
        mesh,
        (modelMeshId) => scanSliceResiduals(
            core,
            modelMeshId,
            support,
            modelId,
            layerHeightMm,
            verificationGrid,
            supportBufferMm,
            breakdown,
            supportSoupCache,
            supportUploadState,
            supportPrimitiveCache,
            supportPrimitiveUploadState,
        ),
        'verification',
    );

    let plan = initialPlan;
    const residentClosureSession: ResidentResidualClosureSession = { handle: null };
    let passes = 0;
    let totalClosed = 0;
    let residualCount = 0;
    let unresolved: DetectedIsland[] = [];
    let verified = false;

    try {
    for (let pass = 0; pass < maxPasses; pass++) {
        const scanStartedAt = performance.now();
        const residualsRaw = await scanResidualsOnCachedModel(plan.support);
        breakdown.scanMs += performance.now() - scanStartedAt;
        breakdown.scans++;
        passes++;
        residualCount = residualsRaw.length;
        if (residualsRaw.length === 0) {
            unresolved = [];
            verified = true;
            break;
        }

        const residualIslands = residualsRaw.map(mapResidualToDetectedIsland);
        unresolved = residualIslands;
        const closeStartedAt = performance.now();
        const closureTiming: ClosureTimingBreakdown = {};
        let preFanned: PreFannedResidualClosureData | null = null;
        if (residualIslands.length >= 2) {
            preFanned = await preFanResidualSliceIslandsNative(
                core.invoke,
                plan,
                residualIslands,
                modelId,
                mesh,
                options?.settingsOverride,
                closureTiming,
                residentClosureSession,
            );
            if (!preFanned) {
                const prefetchStartedAt = performance.now();
                const coneQueries = collectResidualClosureConeQueries(
                    residualIslands,
                    mesh,
                    options?.settingsOverride,
                );
                await prefetchBranchConePlacementsAsync(core, {
                    mesh,
                    settings: getSettings(),
                    queries: coneQueries,
                });
                closureTiming.fanMs = (closureTiming.fanMs ?? 0) + (performance.now() - prefetchStartedAt);
            }
        }
        const closed = closeResidualSliceIslands(
            plan,
            residualIslands,
            modelId,
            mesh,
            options?.settingsOverride,
            closureTiming,
            preFanned,
        );
        breakdown.closurePoolMs = (breakdown.closurePoolMs ?? 0) + (closureTiming.poolMs ?? 0);
        breakdown.closureNormalMs = (breakdown.closureNormalMs ?? 0) + (closureTiming.normalMs ?? 0);
        breakdown.closureFanMs = (breakdown.closureFanMs ?? 0) + (closureTiming.fanMs ?? 0);
        breakdown.closurePlaceMs = (breakdown.closurePlaceMs ?? 0) + (closureTiming.placeMs ?? 0);
        breakdown.closureBridgeMs = (breakdown.closureBridgeMs ?? 0) + (closureTiming.bridgeMs ?? 0);
        breakdown.closeMs += performance.now() - closeStartedAt;
        breakdown.closures++;
        totalClosed += closed.placed;
        console.log(
            LOG_PREFIX,
            `Slice verify pass ${pass}: ${residualIslands.length} residual detached island(s) → `
            + `closed ${closed.placed} (${closed.unresolved.length} unresolved)`,
        );
        if (closed.placed === 0) {
            // The geometry did not change after this scan, so its residuals stand.
            verified = true;
            break;
        }
        plan = closed.plan;

        // A repair changed the geometry, so the next pass re-measures it. On the
        // last allowed pass, run one read-only scan instead of trusting placement.
        if (pass === maxPasses - 1) {
            try {
                const finalScanStartedAt = performance.now();
                const finalRaw = await scanResidualsOnCachedModel(plan.support);
                breakdown.scanMs += performance.now() - finalScanStartedAt;
                breakdown.scans++;
                passes++;
                residualCount = finalRaw.length;
                unresolved = finalRaw.map(mapResidualToDetectedIsland);
                verified = true;
            } catch (error) {
                // The last scan's residuals are kept for context, but `verified`
                // says they were not measured on the repaired geometry.
                verified = false;
                console.warn(
                    LOG_PREFIX,
                    'Final slice verification scan failed; remaining islands are not verified.',
                    error,
                );
            }
        }
    }
    } finally {
        await destroyNativePlacementSessionAsync(core.invoke, residentClosureSession.handle).catch(() => undefined);
        residentClosureSession.handle = null;
        if (passes > 0) {
            const nativeDetails = await core.invoke<SliceVerifyNativeTimingDetail[]>('take_slice_verify_timings').catch(() => []);
            if (Array.isArray(nativeDetails) && nativeDetails.length > 0) {
                breakdown.nativeDetails = nativeDetails;
            }
        }
        if (supportUploadState.baseMeshId) {
            await dropNativeMeshes(core, [supportUploadState.baseMeshId]).catch(() => undefined);
            supportUploadState.baseMeshId = null;
        }
        if (supportPrimitiveUploadState.baseId) {
            await dropNativeMeshes(core, [supportPrimitiveUploadState.baseId]).catch(() => undefined);
            supportPrimitiveUploadState.baseId = null;
        }
    }

    const summary = passes > 0
        ? {
            verified,
            passes,
            residualCount,
            closedCount: totalClosed,
            unresolvedCount: unresolved.length,
            layerHeightMm,
            pxMm: verificationGrid.pxMm,
            approximateSampling: verificationGrid.approximate,
        }
        : undefined;
    const withClosurePlan = summary
        ? withSliceVerificationReport(plan, summary)
        : plan;
    const finalPlan = totalClosed > 0 && !options.skipPostClosureStress
        ? reinforcePostClosureStressTips(withClosurePlan, modelId, mesh, {
            layerHeightMm,
            settingsOverride: options.settingsOverride,
            resinTensileMpa: options.resinTensileMpa,
        })
        : withClosurePlan;

    const outcome: SliceVerificationOutcome = {
        plan: finalPlan,
        passes,
        residualCount,
        closedCount: totalClosed,
        unresolved,
        verified,
    };
    if (passes > 0) {
        if (verifiedPlanCache.size >= MAX_VERIFIED_PLAN_CACHE) {
            const oldest = verifiedPlanCache.keys().next().value;
            if (oldest !== undefined) verifiedPlanCache.delete(oldest);
        }
        verifiedPlanCache.set(cacheKey, outcome);
    }
    return outcome;
}
