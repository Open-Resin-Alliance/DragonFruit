/**
 * Native geometry precompute for desktop auto-supports.
 *
 * Uploads the model's world-space soup once to the persistent native mesh
 * store and asks Rust to build the exact quantized SDF grid and column-clearance
 * maps. The resulting typed arrays are cached per mesh pose + profile/settings
 * key so later Generate clicks skip both the native compute and the JS mesh
 * rebuild until the model, layer height, raster pitch or shaft clearances change.
 */
import type * as THREE from 'three';
import { getActiveMaterialProfile, getActivePrinterProfile } from '@/features/profiles/profileStore';
import {
    COLUMN_MAP_CELL_MM,
    supportColumnMapClearances,
} from '@/supports/PlacementLogicV3/SmartPlacementV3';
import { ensureCachedWorldMesh } from '@/utils/nativeMeshCache';
import { decodeF32, loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import { worldMeshKey } from '@/utils/modelTriangleSoup';
import { resolveSliceVerificationGrid } from './sliceVerification';
import type {
    NativeAutoSupportPrecompute,
    NativeColumnMapPrecompute,
    NativeSdfGridSnapshot,
} from './nativePrecomputeTypes';

export interface NativePrecomputeOptions {
    layerHeightMm: number;
    pxMm: number;
    clearances: Array<{ clearanceMm: number; cellMm: number }>;
    rasterGrid?: {
        buildWidthMm: number;
        buildDepthMm: number;
        sourceWidthPx: number;
        sourceHeightPx: number;
    };
    cellSizeMm?: number;
    marginCells?: number;
    maxSdfCells?: number;
}

interface NativeColumnMapMetadata {
    clearanceMm: number;
    cellMm: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
    radiusMm: number;
    vertexCount: number;
    buildMs: number;
    bufferId: string;
}

interface NativeSdfGridMetadata {
    cellSizeMm: number;
    minQx: number;
    minQy: number;
    minQz: number;
    nx: number;
    ny: number;
    nz: number;
    buildMs: number;
    bufferId: string;
}

interface NativePrecomputeMetadata {
    cacheKey: string;
    meshId: string;
    sdfGrid: NativeSdfGridMetadata | null;
    columnMaps: NativeColumnMapMetadata[];
    buildMs: number;
}

const MAX_PRECOMPUTE_CACHE_BYTES = 128 * 1024 * 1024;
const precomputeCache = new Map<string, Promise<NativeAutoSupportPrecompute | null>>();
const precomputeBytes = new Map<string, number>();
const precomputeOrder: string[] = [];
let cachedBytes = 0;

function nestedError(error: unknown): unknown {
    if (error && typeof error === 'object' && 'error' in error) {
        return (error as { error?: unknown }).error ?? error;
    }
    return error;
}

async function readPrecomputeBuffer(
    core: TauriCoreModule,
    cacheKey: string,
    bufferId: string,
    label: string,
): Promise<Float32Array> {
    const bytes = await core.invoke<ArrayBuffer | Uint8Array | number[]>(
        'auto_support_precompute_read',
        { cacheKey, bufferId },
    );
    return decodeF32(bytes, label);
}

function estimatePrecomputeBytes(result: NativeAutoSupportPrecompute): number {
    let bytes = result.sdfGrid?.values.byteLength ?? 0;
    for (const map of result.columnMaps) bytes += map.snapshot.lowestZ.byteLength;
    return bytes;
}

function rememberCacheEntry(
    key: string,
    promise: Promise<NativeAutoSupportPrecompute | null>,
): void {
    precomputeCache.set(key, promise);
    precomputeOrder.push(key);
    void promise.then((result) => {
        if (!result || precomputeCache.get(key) !== promise) return;
        precomputeBytes.set(key, estimatePrecomputeBytes(result));
        cachedBytes += precomputeBytes.get(key) ?? 0;
        while (cachedBytes > MAX_PRECOMPUTE_CACHE_BYTES && precomputeOrder.length > 1) {
            const oldest = precomputeOrder.shift();
            if (oldest === undefined || oldest === key) continue;
            const oldPromise = precomputeCache.get(oldest);
            if (!oldPromise) continue;
            precomputeCache.delete(oldest);
            cachedBytes -= precomputeBytes.get(oldest) ?? 0;
            precomputeBytes.delete(oldest);
        }
    });
}

/** Clear the main-thread native precompute cache (tests / model teardown). */
export function clearNativePrecomputeCache(): void {
    precomputeCache.clear();
    precomputeBytes.clear();
    precomputeOrder.length = 0;
    cachedBytes = 0;
}

async function computeNativePrecompute(
    core: TauriCoreModule,
    modelId: string,
    mesh: THREE.Mesh,
    options: NativePrecomputeOptions,
): Promise<NativeAutoSupportPrecompute | null> {
    const { meshId, bounds: cachedBounds } = await ensureCachedWorldMesh(core, modelId, mesh, 'precompute');
    const cellSizeMm = options.cellSizeMm ?? 0.5;
    const marginCells = options.marginCells ?? 2;
    const maxSdfCells = options.maxSdfCells ?? 12_000_000;
    const cacheKey = [
        'auto-support-native-v1',
        modelId,
        worldMeshKey(modelId, mesh),
        options.layerHeightMm.toFixed(4),
        options.pxMm.toFixed(4),
        options.rasterGrid
            ? `${options.rasterGrid.buildWidthMm.toFixed(4)}x${options.rasterGrid.buildDepthMm.toFixed(4)}@${options.rasterGrid.sourceWidthPx}x${options.rasterGrid.sourceHeightPx}`
            : 'no-raster',
        cellSizeMm.toFixed(4),
        marginCells,
        maxSdfCells,
        ...options.clearances
            .map((entry) => `${entry.clearanceMm.toFixed(4)}@${entry.cellMm.toFixed(4)}`)
            .sort(),
    ].join('|');
    const verificationGrid = resolveSliceVerificationGrid(
        cachedBounds,
        options.pxMm,
        options.rasterGrid,
    );
    const determinantSign = mesh.matrixWorld.determinant() < 0 ? -1 : 1;
    const metadata = await core.invoke<NativePrecomputeMetadata>('auto_support_precompute', {
        request: {
            cacheKey,
            meshId,
            cellSizeMm,
            marginCells,
            maxSdfCells,
            determinantSign,
            clearances: options.clearances.map((entry) => ({
                clearanceMm: entry.clearanceMm,
                cellMm: entry.cellMm,
            })),
            verification: {
                layerHeightMm: options.layerHeightMm,
                pxMm: verificationGrid.pxMm,
                originXMm: verificationGrid.originXMm ?? null,
                originZMm: verificationGrid.originZMm ?? null,
            },
        },
    });

    let sdfGrid: NativeSdfGridSnapshot | undefined;
    if (metadata.sdfGrid) {
        const grid = metadata.sdfGrid;
        const values = await readPrecomputeBuffer(core, cacheKey, grid.bufferId, 'auto_support_precompute_read');
        const expected = grid.nx * grid.ny * grid.nz;
        if (values.length !== expected) {
            throw new Error(`native SDF grid length ${values.length} != ${expected}`);
        }
        sdfGrid = {
            cellSizeMm: grid.cellSizeMm,
            minQx: grid.minQx,
            minQy: grid.minQy,
            minQz: grid.minQz,
            nx: grid.nx,
            ny: grid.ny,
            nz: grid.nz,
            values,
        };
    }
    const columnMaps: NativeColumnMapPrecompute[] = [];
    for (const map of metadata.columnMaps) {
        const lowestZ = await readPrecomputeBuffer(core, cacheKey, map.bufferId, 'auto_support_precompute_read');
        const expected = map.width * map.height;
        if (lowestZ.length !== expected) {
            throw new Error(`native column map length ${lowestZ.length} != ${expected}`);
        }
        columnMaps.push({
            clearanceMm: map.clearanceMm,
            snapshot: {
                cellMm: map.cellMm,
                originX: map.originX,
                originY: map.originY,
                width: map.width,
                height: map.height,
                lowestZ,
                radiusMm: map.radiusMm,
                vertexCount: map.vertexCount,
                buildMs: map.buildMs,
            },
        });
    }
    return {
        cacheKey,
        ...(sdfGrid ? { sdfGrid } : {}),
        columnMaps,
        diagnostics: {
            cacheHit: false,
            nativeBuildMs: metadata.buildMs,
            sdfGrid: Boolean(sdfGrid),
            columnMapCount: columnMaps.length,
        },
    };
}

/**
 * Resolve native precompute for the current desktop model/settings, caching
 * both in-flight and completed results. Returns null outside Tauri or on any
 * failure so the planner falls back to its JS geometry path unchanged.
 */
export function prepareNativeAutoSupportPrecompute(
    modelId: string,
    mesh: THREE.Mesh,
    options: NativePrecomputeOptions,
): Promise<NativeAutoSupportPrecompute | null> {
    const cacheKey = [
        'auto-support-native-v1',
        modelId,
        worldMeshKey(modelId, mesh),
        options.layerHeightMm.toFixed(4),
        options.pxMm.toFixed(4),
        options.rasterGrid
            ? `${options.rasterGrid.buildWidthMm.toFixed(4)}x${options.rasterGrid.buildDepthMm.toFixed(4)}@${options.rasterGrid.sourceWidthPx}x${options.rasterGrid.sourceHeightPx}`
            : 'no-raster',
        (options.cellSizeMm ?? 0.5).toFixed(4),
        options.marginCells ?? 2,
        options.maxSdfCells ?? 2_000_000,
        ...options.clearances
            .map((entry) => `${entry.clearanceMm.toFixed(4)}@${entry.cellMm.toFixed(4)}`)
            .sort(),
    ].join('|');
    const cached = precomputeCache.get(cacheKey);
    if (cached) {
        return cached.then((result) => {
            if (!result) return null;
            const diagnostics = result.diagnostics ?? {
                cacheHit: false,
                sdfGrid: Boolean(result.sdfGrid),
                columnMapCount: result.columnMaps.length,
            };
            return {
                ...result,
                diagnostics: {
                    cacheHit: true,
                    sdfGrid: diagnostics.sdfGrid,
                    columnMapCount: diagnostics.columnMapCount,
                },
            };
        });
    }
    const promise = (async (): Promise<NativeAutoSupportPrecompute | null> => {
        const core = await loadTauriCore();
        if (!core) return null;
        try {
            return await computeNativePrecompute(core, modelId, mesh, options);
        } catch (error) {
            const detail = nestedError(error);
            console.warn('[AutoSupport] Native geometry precompute skipped:', detail);
            return null;
        }
    })();
    rememberCacheEntry(cacheKey, promise);
    return promise;
}

/** Current profile/settings inputs to the native precompute cache key. */
export function autoSupportNativePrecomputeOptions(): NativePrecomputeOptions {
    const material = getActiveMaterialProfile();
    const printer = getActivePrinterProfile();
    let pxMm = 0.05;
    if (printer?.buildVolumeMm && printer.display) {
        const resX = Math.max(1, Math.round(printer.display.resolutionX));
        const resY = Math.max(1, Math.round(printer.display.resolutionY));
        const pxX = printer.buildVolumeMm.width / Math.max(1, resX - 1);
        const pxY = printer.buildVolumeMm.depth / Math.max(1, resY - 1);
        if (Number.isFinite(pxX) && Number.isFinite(pxY) && pxX > 0 && pxY > 0) {
            pxMm = Math.min(pxX, pxY);
        }
    }
    const rasterGrid = printer?.buildVolumeMm && printer?.display
        ? {
            buildWidthMm: printer.buildVolumeMm.width,
            buildDepthMm: printer.buildVolumeMm.depth,
            sourceWidthPx: printer.display.resolutionX,
            sourceHeightPx: printer.display.resolutionY,
        }
        : undefined;
    return {
        layerHeightMm: material?.layerHeightMm ?? 0.05,
        pxMm,
        ...(rasterGrid ? { rasterGrid } : {}),
        clearances: supportColumnMapClearances().map((clearanceMm) => ({
            clearanceMm,
            cellMm: COLUMN_MAP_CELL_MM,
        })),
    };
}
