/**
 * Frontend cache of long-lived native mesh-store entries.
 *
 * Native commands such as cached island scans, slice verification and
 * auto-support precompute read the same world-space soup repeatedly. Caching
 * the store id behind a content key removes the multi-megabyte upload and the
 * JS soup rebuild from every rerun while the model geometry stays unchanged.
 */
import * as THREE from 'three';
import {
    asNativeMeshStoreError,
    dropNativeMeshes,
    putNativeSoup,
} from './nativeMeshStore';
import type { TauriCoreModule } from './tauriMeshBridge';
import {
    buildWorldMeshTriangleSoup,
    localMeshKey,
    triangleSoupBounds,
    worldMeshKey,
    type TriangleSoupBounds,
} from './modelTriangleSoup';
import { expandGeometryToTriangleSoup } from './tauriMeshBridge';

const idsByKey = new Map<string, string>();
const worldBoundsByKey = new Map<string, TriangleSoupBounds>();

export type NativeMeshUsageBucket = 'islandScan' | 'precompute' | 'verification' | 'verificationSupports';

export interface NativeMeshUsageCount {
    uploads: number;
    reuses: number;
}

export type NativeMeshCacheUsage = Record<NativeMeshUsageBucket, NativeMeshUsageCount>;

const usage: NativeMeshCacheUsage = {
    islandScan: { uploads: 0, reuses: 0 },
    precompute: { uploads: 0, reuses: 0 },
    verification: { uploads: 0, reuses: 0 },
    verificationSupports: { uploads: 0, reuses: 0 },
};

export function getNativeMeshCacheUsage(): NativeMeshCacheUsage {
    return {
        islandScan: { ...usage.islandScan },
        precompute: { ...usage.precompute },
        verification: { ...usage.verification },
        verificationSupports: { ...usage.verificationSupports },
    };
}

export function recordNativeMeshUsage(bucket: NativeMeshUsageBucket, kind: 'upload' | 'reuse'): void {
    if (kind === 'upload') usage[bucket].uploads += 1;
    else usage[bucket].reuses += 1;
}

/** A cached id, if this content key has already been uploaded this session. */
export function peekCachedNativeMeshId(key: string): string | undefined {
    return idsByKey.get(key);
}

export function invalidateCachedNativeMesh(key: string, expectedId?: string): void {
    const current = idsByKey.get(key);
    if (current === undefined) return;
    if (expectedId !== undefined && current !== expectedId) return;
    idsByKey.delete(key);
    worldBoundsByKey.delete(key);
}

async function ensureCachedNativeMesh(
    core: TauriCoreModule,
    key: string,
    buildSoup: () => Float32Array,
    bucket: NativeMeshUsageBucket,
): Promise<string> {
    const existing = idsByKey.get(key);
    if (existing !== undefined) {
        recordNativeMeshUsage(bucket, 'reuse');
        return existing;
    }
    const soup = buildSoup();
    const id = await putNativeSoup(core, soup);
    // Another caller may have uploaded the same key while this upload ran.
    const raced = idsByKey.get(key);
    if (raced !== undefined && raced !== id) {
        await dropNativeMeshes(core, [id]).catch(() => undefined);
        recordNativeMeshUsage(bucket, 'reuse');
        return raced;
    }
    recordNativeMeshUsage(bucket, 'upload');
    idsByKey.set(key, id);
    return id;
}

/**
 * Run `pass` against a store id cached under `key`, rebuilding once if the
 * native store evicted the entry between runs.
 */
export async function runWithCachedNativeMesh<T>(
    core: TauriCoreModule,
    key: string,
    buildSoup: () => Float32Array,
    pass: (meshId: string) => Promise<T>,
    bucket: NativeMeshUsageBucket = 'verification',
): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const meshId = await ensureCachedNativeMesh(core, key, buildSoup, bucket);
        try {
            return await pass(meshId);
        } catch (error) {
            const storeError = asNativeMeshStoreError(error);
            if (
                attempt === 0
                && storeError
                && (storeError.code === 'expired' || storeError.code === 'unknown')
            ) {
                invalidateCachedNativeMesh(key, meshId);
                continue;
            }
            throw error;
        }
    }
    throw new Error(`native mesh cache rebuild failed for ${key}`);
}

export interface CachedWorldMesh {
    meshId: string;
    bounds: TriangleSoupBounds;
}

/**
 * Resolve (and upload if needed) a model's local-space soup. Reuses the same
 * cached id across the island scan and auto-support precompute, so pose
 * changes never re-upload the model.
 */
export async function ensureCachedLocalMesh(
    core: TauriCoreModule,
    modelId: string,
    mesh: THREE.Mesh,
    bucket: NativeMeshUsageBucket,
): Promise<string> {
    const key = localMeshKey(modelId, mesh.geometry);
    return ensureCachedNativeMesh(
        core,
        key,
        () => expandGeometryToTriangleSoup(mesh.geometry),
        bucket,
    );
}

interface TransformedWorldMesh {
    meshId: string;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
}

/**
 * Resolve (and upload if needed) a model's world-space soup and its bounds.
 * The local soup is uploaded once (shared with the island scan); every pose is
 * a cheap native transform instead of a fresh JS soup build and IPC upload.
 */
export async function ensureCachedWorldMesh(
    core: TauriCoreModule,
    modelId: string,
    mesh: THREE.Mesh,
    bucket: NativeMeshUsageBucket,
): Promise<CachedWorldMesh> {
    const key = worldMeshKey(modelId, mesh);
    const cachedId = idsByKey.get(key);
    let bounds = worldBoundsByKey.get(key);
    if (cachedId !== undefined && bounds) {
        recordNativeMeshUsage(bucket, 'reuse');
        return { meshId: cachedId, bounds };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
        const localKey = localMeshKey(modelId, mesh.geometry);
        const localId = await ensureCachedLocalMesh(core, modelId, mesh, bucket);
        try {
            const transformed = await core.invoke<TransformedWorldMesh>('mesh_store_transform', {
                meshId: localId,
                matrix: Array.from(mesh.matrixWorld.elements),
            });
            bounds = {
                minX: transformed.minX,
                maxX: transformed.maxX,
                minY: transformed.minY,
                maxY: transformed.maxY,
            };
            idsByKey.set(key, transformed.meshId);
            worldBoundsByKey.set(key, bounds);
            return { meshId: transformed.meshId, bounds };
        } catch (error) {
            const storeError = asNativeMeshStoreError(error);
            if (
                attempt === 0
                && storeError
                && (storeError.code === 'expired' || storeError.code === 'unknown')
            ) {
                invalidateCachedNativeMesh(localKey, localId);
                continue;
            }
            throw error;
        }
    }
    throw new Error(`native local mesh transform failed for ${key}`);
}

/** Run a native verification pass against a cached model soup. */
export async function runWithCachedWorldMesh<T>(
    core: TauriCoreModule,
    modelId: string,
    mesh: THREE.Mesh,
    pass: (meshId: string) => Promise<T>,
    bucket: NativeMeshUsageBucket = 'verification',
): Promise<T> {
    const key = worldMeshKey(modelId, mesh);
    return runWithCachedNativeMesh(
        core,
        key,
        () => buildWorldMeshTriangleSoup(mesh),
        pass,
        bucket,
    );
}
