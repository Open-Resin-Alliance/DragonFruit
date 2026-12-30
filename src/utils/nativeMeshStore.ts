/**
 * The frontend's side of the native mesh store: the only module that puts meshes into it,
 * reads them back and drops them.
 *
 * The staging register held one mesh for the whole process, so two passes in flight on
 * different meshes read each other's. The store holds any number:
 * a mesh goes in, an id comes back, each command is told which id to work on, and a command
 * that produces a mesh returns its result's id as `meshId` in its JSON. See
 * `docs/dev/native-mesh-store.md`.
 *
 * Every entry belongs to this page load's client id. The first use in a page load opens the
 * client, which drops whatever an earlier load left behind.
 */
import * as THREE from 'three';
import { decodeDfim, encodeDfim, type IndexedMeshArrays } from './dfim';
import { encodeGeometryDfim } from './indexedGeometry';
import { logToNativeFile } from './nativeLog';
import type { TauriCoreModule } from './tauriMeshBridge';

/** Why an id did not resolve, as the store's error strings name it. */
export type NativeMeshStoreErrorCode = 'expired' | 'unknown' | 'missing' | 'wrong_kind';

/**
 * A store id that did not resolve. `expired` means the store released the entry to stay
 * inside its budget; `unknown` means it was never stored or was already dropped; `missing`
 * lists the ids a multi-id command found expired or unknown; `wrong_kind` means it holds
 * another kind of entry than the command needs (a session where a mesh was expected, say).
 * Only `residentMesh.ts` retries, by uploading the geometry it has a record for.
 */
export class NativeMeshStoreError extends Error {
  readonly code: NativeMeshStoreErrorCode;

  constructor(code: NativeMeshStoreErrorCode, message: string) {
    super(message);
    this.name = 'NativeMeshStoreError';
    this.code = code;
  }
}

const STORE_ERROR_PATTERN = /^mesh-store\/(expired|unknown|missing|wrong_kind):/;

/** The store error a rejected command carries, or null when it is some other failure. */
export function asNativeMeshStoreError(error: unknown): NativeMeshStoreError | null {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  const match = STORE_ERROR_PATTERN.exec(message);
  if (!match) return null;
  return new NativeMeshStoreError(match[1] as NativeMeshStoreErrorCode, message);
}

/** Rethrows a store error as a {@link NativeMeshStoreError}, logged; anything else unchanged. */
export function rethrowNativeMeshStoreError(error: unknown): never {
  const storeError = asNativeMeshStoreError(error);
  if (storeError) {
    void logToNativeFile('warn', `[nativeMeshStore] ${storeError.message}`);
    throw storeError;
  }
  throw error;
}

let clientId: string | null = null;
let clientOpened: Promise<string> | null = null;

/**
 * This page load's client id, opened in the store on first call. Opening drops the entries
 * of earlier page loads, so it runs once, before the first put.
 */
export function openNativeMeshClient(core: TauriCoreModule): Promise<string> {
  if (!clientOpened) {
    clientId ??= crypto.randomUUID();
    const id = clientId;
    clientOpened = core
      .invoke<number>('mesh_store_open_client', { clientId: id })
      .then(() => id)
      .catch((error: unknown) => {
        clientOpened = null;
        throw error;
      });
  }
  return clientOpened;
}

export async function putNativeMesh(
  core: TauriCoreModule,
  geometry: THREE.BufferGeometry,
): Promise<string> {
  return putNativeDfim(core, encodeGeometryDfim(geometry));
}

/** For a caller that changes the positions first, such as scaling them to printed size. */
export async function putNativeIndexedMesh(core: TauriCoreModule, mesh: IndexedMeshArrays): Promise<string> {
  return putNativeDfim(core, encodeDfim(mesh));
}

/** Stores DFIM bytes already encoded as an indexed mesh. */
export async function putNativeDfim(core: TauriCoreModule, bytes: Uint8Array): Promise<string> {
  const client = await openNativeMeshClient(core);
  return core.invoke<string>('mesh_store_put', bytes, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-mesh-client-id': client,
    },
  });
}

/** Stores raw bytes as a buffer entry, for a command that reads its own format from them. */
export async function putNativeBuffer(core: TauriCoreModule, bytes: Uint8Array): Promise<string> {
  const client = await openNativeMeshClient(core);
  return core.invoke<string>('mesh_store_put', bytes, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-mesh-client-id': client,
      'x-mesh-kind': 'buffer',
    },
  });
}

/**
 * Reads a stored mesh. With `release`, the entry is dropped as it is read, and the bytes
 * leave Rust without a copy; that is how a result is collected.
 */
export async function readNativeMesh(
  core: TauriCoreModule,
  meshId: string,
  { release = false }: { release?: boolean } = {},
): Promise<IndexedMeshArrays> {
  try {
    const bytes = await core.invoke<ArrayBuffer | Uint8Array | number[]>('mesh_store_read', {
      meshId,
      release,
    });
    return decodeDfim(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  } catch (error) {
    return rethrowNativeMeshStoreError(error);
  }
}

/**
 * Reads a stored buffer (or a mesh as DFIM) as raw bytes, copied into a buffer of its own so a
 * typed view of any element size lines up. With `release`, the entry is dropped as it is read.
 */
export async function readNativeBuffer(
  core: TauriCoreModule,
  bufferId: string,
  { release = false }: { release?: boolean } = {},
): Promise<ArrayBuffer> {
  try {
    const bytes = await core.invoke<ArrayBuffer | Uint8Array | number[]>('mesh_store_read', {
      meshId: bufferId,
      release,
    });
    const u8 = bytes instanceof ArrayBuffer || Array.isArray(bytes)
      ? new Uint8Array(bytes)
      : bytes instanceof Uint8Array
        ? bytes
        : null;
    if (!u8) throw new Error('mesh_store_read returned unexpected type');
    const copy = new Uint8Array(u8.byteLength);
    copy.set(u8);
    return copy.buffer;
  } catch (error) {
    return rethrowNativeMeshStoreError(error);
  }
}

/** Drops ids. One already gone is not an error. */
export async function dropNativeMeshes(core: TauriCoreModule, meshIds: string[]): Promise<void> {
  if (meshIds.length === 0) return;
  await core.invoke<number>('mesh_store_drop', { meshIds });
}

/**
 * The result id a command reported as `meshId` in its JSON. Throws when it is missing.
 */
export function resultMeshId(commandResult: unknown, command: string): string {
  const meshId = commandResult != null && typeof commandResult === 'object'
    ? (commandResult as { meshId?: unknown }).meshId
    : undefined;
  if (typeof meshId !== 'string' || meshId.length === 0) {
    throw new Error(`${command} returned no meshId: it did not run on the native mesh store`);
  }
  return meshId;
}

/** The store's counters: entries, bytes, peak, evictions, expired reads, and the packed and spilled tiers. */
export interface NativeMeshStoreStats {
  entries: number;
  bytes: number;
  peakBytes: number;
  budgetBytes: number;
  evictions: number;
  expiredReads: number;
  /** Budget bytes held by packed meshes. */
  packedBytes: number;
  /** Disk bytes held by spilled meshes. */
  spilledBytes: number;
  packs: number;
  spills: number;
}

export function nativeMeshStoreStats(core: TauriCoreModule): Promise<NativeMeshStoreStats> {
  return core.invoke<NativeMeshStoreStats>('mesh_store_stats');
}
