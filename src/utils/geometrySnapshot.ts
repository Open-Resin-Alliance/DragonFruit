import * as THREE from 'three';
import { base64ToBytes, bytesToBase64 } from '@/utils/base64';
import { geometryFromIndexedMesh, indexedMeshFromGeometry, weldExactPositions } from '@/utils/indexedGeometry';
import { asNativeMeshStoreError, dropNativeMeshes } from '@/utils/nativeMeshStore';
import { geometryFromResident, residentMeshId } from '@/utils/residentMesh';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import { loadVoxlModifierMesh } from '@/features/scene/voxl/voxlSource';
import type { VoxlFileRange } from '@/features/scene/voxl/types';

const RESIDENT_SNAPSHOT_LIMIT = 16;
/** Snapshot key → the resident id of the geometry it was taken from, oldest first. */
const residentSnapshots = new Map<string, string>();
/** Geometries restored from a snapshot chunk of the opened scene file, and that chunk. */
const restoredFrom = new WeakMap<THREE.BufferGeometry, VoxlFileRange>();

/** `${length}:${fnv1a32}` over the snapshot's UTF-16 code units. */
function snapshotKey(base64: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < base64.length; i++) {
    hash ^= base64.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${base64.length}:${hash >>> 0}`;
}

/** Capture an indexed geometry as a base64 Float32 corner snapshot in triangle order (for history/undo). */
export function snapshotGeometryPositions(geometry: THREE.BufferGeometry): {
  sourcePositionsBase64: string;
  sourcePositionCount: number;
} {
  const { positions, index } = indexedMeshFromGeometry(geometry);
  const corners = new Float32Array(index.length * 3);
  for (let i = 0; i < index.length; i++) {
    const vertex = index[i] * 3;
    corners[i * 3] = positions[vertex];
    corners[i * 3 + 1] = positions[vertex + 1];
    corners[i * 3 + 2] = positions[vertex + 2];
  }

  const sourcePositionsBase64 = bytesToBase64(new Uint8Array(corners.buffer));
  const meshId = residentMeshId(geometry);
  if (meshId) {
    const key = snapshotKey(sourcePositionsBase64);
    residentSnapshots.delete(key);
    residentSnapshots.set(key, meshId);
    if (residentSnapshots.size > RESIDENT_SNAPSHOT_LIMIT) {
      residentSnapshots.delete(residentSnapshots.keys().next().value as string);
    }
  }
  return {
    sourcePositionsBase64,
    sourcePositionCount: index.length,
  };
}

/** Rebuild an indexed BufferGeometry from a base64 corner snapshot. Returns null if invalid. */
export function geometryFromSnapshot(snapshot: {
  sourcePositionsBase64?: string;
  sourcePositionCount?: number;
}): THREE.BufferGeometry | null {
  const base64 = snapshot.sourcePositionsBase64;
  const count = snapshot.sourcePositionCount;
  if (!base64 || !Number.isFinite(count) || (count as number) <= 0) {
    return null;
  }

  const bytes = base64ToBytes(base64);
  if (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
    return null;
  }

  const corners = new Float32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength / Float32Array.BYTES_PER_ELEMENT,
  );
  if (corners.length !== (count as number) * 3 || (count as number) % 3 !== 0) {
    return null;
  }

  const geometry = geometryFromIndexedMesh(weldExactPositions(corners));
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * {@link geometryFromSnapshot}, built in the native mesh store from the resident copy of the
 * geometry the snapshot was taken from while the store still has it, so the result is resident.
 * A snapshot still in the opened scene file is loaded natively from it.
 */
export async function restoreGeometryFromSnapshot(snapshot: {
  sourcePositionsBase64?: string;
  sourcePositionsRange?: VoxlFileRange;
  sourcePositionCount?: number;
}): Promise<THREE.BufferGeometry | null> {
  const range = snapshot.sourcePositionsRange;
  if (range) {
    const loaded = await loadVoxlModifierMesh(range);
    const rangeCore = (await loadTauriCore())!;
    if (loaded.triangleCount * 3 !== snapshot.sourcePositionCount) {
      void dropNativeMeshes(rangeCore, [loaded.meshId]).catch(() => undefined);
      return null;
    }
    const geometry = await geometryFromResident(rangeCore, loaded.meshId);
    geometry.computeBoundingSphere();
    restoredFrom.set(geometry, range);
    return geometry;
  }
  const base64 = snapshot.sourcePositionsBase64;
  const key = base64 && residentSnapshots.size > 0 ? snapshotKey(base64) : null;
  const meshId = key ? residentSnapshots.get(key) : undefined;
  const core = meshId ? await loadTauriCore() : null;
  if (key && meshId && core) {
    residentSnapshots.delete(key);
    try {
      const rewelded = await core.invoke<{ meshId: string }>('mesh_store_reweld_exact', { meshId });
      const geometry = await geometryFromResident(core, rewelded.meshId);
      geometry.computeBoundingSphere();
      return geometry;
    } catch (error) {
      if (!asNativeMeshStoreError(error)) throw error;
    }
  }
  return geometryFromSnapshot(snapshot);
}

/**
 * The snapshot to store for `geometry`: the scene-file chunk it was restored from while it
 * is unchanged, so a save copies that chunk, and otherwise {@link snapshotGeometryPositions}.
 */
export function snapshotOrReference(geometry: THREE.BufferGeometry): {
  sourcePositionsBase64?: string;
  sourcePositionsRange?: VoxlFileRange;
  sourcePositionCount: number;
} {
  const range = restoredFrom.get(geometry);
  if (range && residentMeshId(geometry)) {
    return { sourcePositionsRange: range, sourcePositionCount: geometry.getIndex()!.count };
  }
  return snapshotGeometryPositions(geometry);
}

/** Whether a modifier carries a source snapshot, inline or in the opened scene file. */
export function hasStoredSnapshot(snapshot: {
  sourcePositionsBase64?: string;
  sourcePositionsRange?: VoxlFileRange;
  sourcePositionCount?: number;
}): boolean {
  return Boolean(
    (snapshot.sourcePositionsBase64 || snapshot.sourcePositionsRange)
    && Number.isInteger(snapshot.sourcePositionCount)
    && snapshot.sourcePositionCount! > 0,
  );
}
