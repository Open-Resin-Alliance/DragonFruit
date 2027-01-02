/**
 * Frontend cache of long-lived native mesh-store entries.
 *
 * Native commands such as cached island scans, slice verification and
 * auto-support precompute read the same indexed mesh repeatedly. Caching the
 * store id behind a content key removes the repeated upload while the model
 * geometry and pose are unchanged.
 */
import type * as THREE from 'three';
import {
    asNativeMeshStoreError,
    putNativeIndexedMesh,
} from './nativeMeshStore';
import { ensureResidentMesh, forgetResidentMesh, residentMeshId } from './residentMesh';
import { weldExactPositions } from './indexedGeometry';
import type { TauriCoreModule } from './tauriMeshBridge';
import {
    localMeshKey,
    worldMeshKey,
    type TriangleSoupBounds,
} from './modelTriangleSoup';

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

async function ensureCachedSoupMesh(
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
    const indexed = weldExactPositions(buildSoup());
    const id = await putNativeIndexedMesh(core, indexed);
    // Another caller may have uploaded the same key while this upload ran.
    const raced = idsByKey.get(key);
    if (raced !== undefined && raced !== id) {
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
        const meshId = await ensureCachedSoupMesh(core, key, buildSoup, bucket);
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
 * Resolve (and upload if needed) a model's local-space mesh in the native
 * store. Reuses the resident copy across island scans, precompute and
 * verification, so pose changes never re-upload the model.
 */
export async function ensureCachedLocalMesh(
    core: TauriCoreModule,
    modelId: string,
    mesh: THREE.Mesh,
    bucket: NativeMeshUsageBucket,
): Promise<string> {
    const key = localMeshKey(modelId, mesh.geometry);
    const cached = idsByKey.get(key);
    if (cached !== undefined && residentMeshId(mesh.geometry) === cached) {
        recordNativeMeshUsage(bucket, 'reuse');
        return cached;
    }
    const hadResident = residentMeshId(mesh.geometry) !== null;
    const id = await ensureResidentMesh(core, mesh.geometry);
    idsByKey.set(key, id);
    recordNativeMeshUsage(bucket, hadResident ? 'reuse' : 'upload');
    return id;
}

interface TransformedMeshResult {
    meshId: string;
}

interface BboxResult {
    min: [number, number, number];
    max: [number, number, number];
}

/**
 * Resolve (and upload if needed) a model's world-space indexed mesh and its
 * plate bounds. The local resident mesh is kept; every pose is a native
 * transform instead of a fresh JS soup build and IPC upload.
 */
export async function ensureCachedWorldMesh(
    core: TauriCoreModule,
    modelId: string,
    mesh: THREE.Mesh,
    bucket: NativeMeshUsageBucket,
): Promise<CachedWorldMesh> {
    mesh.updateMatrixWorld(true);
    const key = worldMeshKey(modelId, mesh);
    const cachedId = idsByKey.get(key);
    let bounds = worldBoundsByKey.get(key);
    if (cachedId !== undefined && bounds) {
        recordNativeMeshUsage(bucket, 'reuse');
        return { meshId: cachedId, bounds };
    }
    const localKey = localMeshKey(modelId, mesh.geometry);
    for (let attempt = 0; attempt < 2; attempt++) {
        const localId = await ensureCachedLocalMesh(core, modelId, mesh, bucket);
        try {
            const transformed = await core.invoke<TransformedMeshResult>('mesh_store_transform', {
                meshId: localId,
                pre: null,
                matrix: Array.from(mesh.matrixWorld.elements),
                post: null,
                mode: 'translateThenMatrix',
                swapWhenMirrored: false,
            });
            const bbox = await core.invoke<BboxResult>('mesh_store_bbox', { meshId: transformed.meshId });
            bounds = {
                minX: bbox.min[0],
                maxX: bbox.max[0],
                minY: bbox.min[1],
                maxY: bbox.max[1],
            };
            idsByKey.set(key, transformed.meshId);
            worldBoundsByKey.set(key, bounds);
            if (cachedId === undefined) recordNativeMeshUsage(bucket, 'upload');
            return { meshId: transformed.meshId, bounds };
        } catch (error) {
            const storeError = asNativeMeshStoreError(error);
            if (
                attempt === 0
                && storeError
                && (storeError.code === 'expired' || storeError.code === 'unknown')
            ) {
                invalidateCachedNativeMesh(localKey, localId);
                forgetResidentMesh(mesh.geometry);
                continue;
            }
            throw error;
        }
    }
    throw new Error(`native local mesh transform failed for ${key}`);
}

/** Run a native pass against a cached world-space indexed mesh, rebuilding on eviction. */
export async function runWithCachedWorldMesh<T>(
    core: TauriCoreModule,
    modelId: string,
    mesh: THREE.Mesh,
    pass: (meshId: string) => Promise<T>,
    bucket: NativeMeshUsageBucket = 'verification',
): Promise<T> {
    mesh.updateMatrixWorld(true);
    const key = worldMeshKey(modelId, mesh);
    for (let attempt = 0; attempt < 2; attempt++) {
        const { meshId } = await ensureCachedWorldMesh(core, modelId, mesh, bucket);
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
    throw new Error(`native world mesh cache rebuild failed for ${key}`);
}
