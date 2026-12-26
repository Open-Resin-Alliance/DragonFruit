/**
 * Which geometries have a copy in the native mesh store, so a command can name it instead of
 * uploading the geometry again. A record stays valid while the geometry's position and index
 * arrays and their versions are the ones it was recorded with; any edit invalidates it and the
 * next command uploads. See `docs/dev/native-mesh-store.md`.
 */
import type * as THREE from 'three';
import { meshContentHash } from './dfim';
import { geometryFromIndexedMesh, indexedMeshFromGeometry } from './indexedGeometry';
import {
  asNativeMeshStoreError,
  dropNativeMeshes,
  NativeMeshStoreError,
  openNativeMeshClient,
  putNativeMesh,
  readNativeMesh,
  rethrowNativeMeshStoreError,
} from './nativeMeshStore';
import { loadTauriCore, type TauriCoreModule } from './tauriMeshBridge';

type ResidentRecord = {
  meshId: string;
  positions: ArrayLike<number>;
  positionVersion: number;
  index: ArrayLike<number>;
  indexVersion: number;
  auditedVersion?: string;
};

/**
 * How a scan command places a resident mesh in world space: `matrix · (p − center)`.
 * `oneRounding` rounds once and rewinds mirrored triangles (`transformedIndexedMesh`);
 * `translateThenMatrix` rounds after the translation and again after the matrix
 * (`BufferGeometry.translate` then `applyMatrix4`). `WorldTransform` in Rust.
 */
export type ResidentWorldTransform = {
  center: [number, number, number];
  matrix: number[];
  mode: 'oneRounding' | 'translateThenMatrix';
};

const records = new WeakMap<THREE.BufferGeometry, ResidentRecord>();
const uploads = new WeakMap<THREE.BufferGeometry, Promise<string>>();
/** Geometries naming each id; an id is dropped when the last one lets go. */
const holders = new Map<string, number>();
const collected =
  typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<string>(releaseId) : null;

function releaseId(meshId: string): void {
  const count = (holders.get(meshId) ?? 0) - 1;
  if (count > 0) {
    holders.set(meshId, count);
    return;
  }
  holders.delete(meshId);
  void loadTauriCore()
    .then((core) => (core ? dropNativeMeshes(core, [meshId]) : undefined))
    .catch((error: unknown) => console.warn('[residentMesh] could not drop', meshId, error));
}

function validRecord(geometry: THREE.BufferGeometry): ResidentRecord | null {
  const record = records.get(geometry);
  if (!record) return null;
  const position = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  const index = geometry.getIndex();
  if (
    !position || !index
    || position.array !== record.positions || position.version !== record.positionVersion
    || index.array !== record.index || index.version !== record.indexVersion
  ) {
    return null;
  }
  return record;
}

export function residentMeshId(geometry: THREE.BufferGeometry): string | null {
  return validRecord(geometry)?.meshId ?? null;
}

/** Records that the store holds `geometry` as it is now under `meshId`. */
export function rememberResidentMesh(geometry: THREE.BufferGeometry, meshId: string): void {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  const index = geometry.getIndex();
  if (!position || !index) return;
  forgetResidentMesh(geometry);
  const record: ResidentRecord = {
    meshId,
    positions: position.array,
    positionVersion: position.version,
    index: index.array,
    indexVersion: index.version,
  };
  records.set(geometry, record);
  holders.set(meshId, (holders.get(meshId) ?? 0) + 1);
  collected?.register(geometry, meshId, record);
}

export function forgetResidentMesh(geometry: THREE.BufferGeometry): void {
  const record = records.get(geometry);
  if (!record) return;
  records.delete(geometry);
  collected?.unregister(record);
  releaseId(record.meshId);
}

/** Points an existing record at the geometry's current arrays, keeping its holder. */
export function refreshResidentRecord(geometry: THREE.BufferGeometry): void {
  const record = records.get(geometry);
  const position = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  const index = geometry.getIndex();
  if (!record || !position || !index) return;
  record.positions = position.array;
  record.positionVersion = position.version;
  record.index = index.array;
  record.indexVersion = index.version;
}

/** Leases `meshIds` for the history step `key`, so the store keeps them; returns the ids it no longer has. */
export async function pinResidentMeshes(core: TauriCoreModule, key: string, meshIds: string[]): Promise<string[]> {
  const clientId = await openNativeMeshClient(core);
  const { missing } = await core.invoke<{ missing: string[] }>(
    'mesh_store_lease',
    { leaseId: `history:${key}`, meshIds, clientId },
  );
  return missing;
}

/** Releases the lease `pinResidentMeshes` took for `key`. */
export function unpinResidentMeshes(key: string): void {
  void loadTauriCore()
    .then((core) => core?.invoke('mesh_store_release_lease', { leaseId: `history:${key}` }))
    .catch((error: unknown) => console.warn('[residentMesh] could not release history lease', key, error));
}

/** `geometry.clone()`, recorded against the same resident copy when `geometry` has one. */
export function cloneResidentGeometry(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const copy = geometry.clone();
  const meshId = residentMeshId(geometry);
  if (meshId) rememberResidentMesh(copy, meshId);
  return copy;
}

/** The geometry's resident id, uploading it first when it has none. */
export function ensureResidentMesh(core: TauriCoreModule, geometry: THREE.BufferGeometry): Promise<string> {
  const valid = validRecord(geometry);
  if (valid) return Promise.resolve(valid.meshId);
  const pending = uploads.get(geometry);
  if (pending) return pending;
  const upload = (async () => {
    try {
      forgetResidentMesh(geometry);
      const meshId = await putNativeMesh(core, geometry);
      rememberResidentMesh(geometry, meshId);
      console.info(`[residentMesh] uploaded ${meshId} (${geometry.getAttribute('position').count} vertices)`);
      return meshId;
    } finally {
      uploads.delete(geometry);
    }
  })();
  uploads.set(geometry, upload);
  return upload;
}

/** A geometry viewing the resident mesh `meshId`, recorded as its resident copy. */
export async function geometryFromResident(core: TauriCoreModule, meshId: string): Promise<THREE.BufferGeometry> {
  const geometry = geometryFromIndexedMesh(await readNativeMesh(core, meshId));
  rememberResidentMesh(geometry, meshId);
  return geometry;
}

function isGone(error: unknown): boolean {
  const code = asNativeMeshStoreError(error)?.code;
  return code === 'expired' || code === 'unknown' || code === 'missing';
}

/** In development, re-uploads a resident copy whose content differs from the geometry. */
async function audited(core: TauriCoreModule, geometry: THREE.BufferGeometry, meshId: string): Promise<string> {
  if (process.env.NODE_ENV !== 'development') return meshId;
  const record = validRecord(geometry);
  const version = `${(geometry.getAttribute('position') as THREE.BufferAttribute).version}:${geometry.getIndex()?.version}`;
  if (record?.auditedVersion === version) return meshId;
  const expected = meshContentHash(indexedMeshFromGeometry(geometry));
  const actual = await core.invoke<number>('mesh_store_hash', { meshId });
  if (actual !== expected) {
    console.error('[residentMesh] resident copy differs from the geometry; re-uploading');
    forgetResidentMesh(geometry);
    meshId = await ensureResidentMesh(core, geometry);
  }
  const current = validRecord(geometry);
  if (current) current.auditedVersion = version;
  return meshId;
}

/**
 * Runs `pass` on the geometry's resident id. When the store no longer has it, uploads the
 * geometry and runs `pass` once more.
 */
export async function withResidentMesh<T>(
  core: TauriCoreModule,
  geometry: THREE.BufferGeometry,
  pass: (meshId: string) => Promise<T>,
): Promise<T> {
  try {
    const meshId = await audited(core, geometry, await ensureResidentMesh(core, geometry));
    try {
      return await pass(meshId);
    } catch (error) {
      if (!isGone(error)) throw error;
      forgetResidentMesh(geometry);
      return await pass(await ensureResidentMesh(core, geometry));
    }
  } catch (error) {
    return rethrowNativeMeshStoreError(error);
  }
}

async function leaseResident(
  core: TauriCoreModule,
  leaseId: string,
  clientId: string,
  geometries: THREE.BufferGeometry[],
): Promise<string[]> {
  const lease = (meshIds: string[]) => core.invoke<{ missing: string[] }>(
    'mesh_store_lease',
    { leaseId, meshIds, clientId },
  );
  const ids = await Promise.all(geometries.map((geometry) => ensureResidentMesh(core, geometry)));
  const { missing } = await lease(ids);
  if (missing.length === 0) return ids;
  const gone = new Set(missing);
  geometries.forEach((geometry, i) => {
    if (gone.has(ids[i])) forgetResidentMesh(geometry);
  });
  const fresh = await Promise.all(geometries.map((geometry) => ensureResidentMesh(core, geometry)));
  const again = await lease(fresh.filter((_, i) => gone.has(ids[i])));
  if (again.missing.length > 0) {
    throw new NativeMeshStoreError('missing', `mesh-store/missing: ${again.missing.join(',')}`);
  }
  return fresh;
}

/**
 * Runs `pass` on the geometries' resident ids, leased so none is evicted while it runs.
 * Uploads whichever the store no longer has, and runs `pass` once more when one went missing
 * during it.
 */
export async function withResidentMeshes<T>(
  core: TauriCoreModule,
  geometries: THREE.BufferGeometry[],
  pass: (meshIds: string[]) => Promise<T>,
): Promise<T> {
  const clientId = await openNativeMeshClient(core);
  const leaseId = crypto.randomUUID();
  try {
    let ids = await leaseResident(core, leaseId, clientId, geometries);
    if (process.env.NODE_ENV === 'development') {
      const checked = await Promise.all(geometries.map((geometry, i) => audited(core, geometry, ids[i])));
      const replaced = checked.filter((id, i) => id !== ids[i]);
      if (replaced.length > 0) {
        await core.invoke('mesh_store_lease', { leaseId, meshIds: replaced, clientId });
      }
      ids = checked;
    }
    try {
      return await pass(ids);
    } catch (error) {
      if (!isGone(error)) throw error;
      return await pass(await leaseResident(core, leaseId, clientId, geometries));
    }
  } catch (error) {
    return rethrowNativeMeshStoreError(error);
  } finally {
    await core.invoke('mesh_store_release_lease', { leaseId }).catch(() => undefined);
  }
}
