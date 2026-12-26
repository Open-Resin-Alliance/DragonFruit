import * as THREE from 'three';
import { invoke } from '@tauri-apps/api/core';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import { dropNativeMeshes, openNativeMeshClient, putNativeMesh } from '@/utils/nativeMeshStore';
import { logToNativeFile } from '@/utils/nativeLog';

/**
 * Model ambient occlusion, baked per vertex by the native side and attached to
 * the geometry as an attribute.
 *
 * The native bake (`bake_vertex_occlusion`, see
 * `dragonfruit-mesh-core::vertex_occlusion`) fires a hemisphere fan per vertex
 * from the mesh's own normal and returns one `f32` per vertex in the geometry's
 * own order, so this module's whole job is to fetch it and set the attribute.
 *
 * Why per-vertex, rather than the volumetric or screen-space approaches that
 * were tried first (all three measured, see `docs/dev/backlog.md`): a volumetric
 * grid is smooth but its grid *is* the resolution, so sub-voxel relief — a
 * figurine's feather scallops — bakes away to nothing, and a screen-space pass
 * doubles the frame time while compositing the whole scene. Per-vertex sampling
 * resolves whatever the mesh resolves, and it is affordable only because the
 * bake is native and parallel: 12 ms / 56 ms / 263 ms for 40k / 160k / 640k
 * triangle meshes, against ~15 µs *per vertex* in TypeScript before.
 */

/** The geometry attribute the bake's values are attached as. */
export const BAKED_OCCLUSION_ATTRIBUTE = 'aBakedAo';

/** `unorm8`: one byte a vertex, read as a [0, 1] float; `float32`: the bake's exact values. */
export const BAKED_OCCLUSION_STORAGE: 'float32' | 'unorm8' = 'unorm8';

export function occlusionAttribute(
  values: Float32Array,
  storage: typeof BAKED_OCCLUSION_STORAGE = BAKED_OCCLUSION_STORAGE,
): THREE.BufferAttribute {
  if (storage === 'float32') return new THREE.BufferAttribute(values, 1);
  const bytes = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    bytes[i] = Math.round(Math.min(Math.max(values[i], 0), 1) * 255);
  }
  return new THREE.BufferAttribute(bytes, 1, true);
}

/**
 * How much of the baked occlusion the material applies.
 *
 * Paired with the falloff in `dragonfruit-mesh-core`: this maps the weighted
 * field's range back to the contrast the surface wants. Measured on the model the
 * report came from, 0.75 renders its deepest 5% at 0.57 against 0.55 for the
 * unweighted bake at 0.6, so folds look as they did, while a flat base under them
 * renders at 0.98 against 0.95, which is the part that was reading as dirt.
 * Changing either constant without the other makes the model flat or dirty.
 */
export const BAKED_OCCLUSION_STRENGTH = 0.75;

/**
 * What the Ambient Occlusion slider starts at, and what Restore Defaults sets it
 * to. With the strength below, 0.85 renders a little lighter than the value the
 * two constants were tuned to match, which is the default the shading was asked
 * for.
 */
export const DEFAULT_BAKED_OCCLUSION_INTENSITY = 0.85;

/** How much of the baked occlusion to apply for a user-set intensity. */
export function bakedOcclusionStrength(intensity: number): number {
  if (!Number.isFinite(intensity)) return BAKED_OCCLUSION_STRENGTH;
  return BAKED_OCCLUSION_STRENGTH * Math.min(Math.max(intensity, 0), 2);
}

/** Whether the native bake is reachable — false in the plain web build. */
export function canBakeOcclusion(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Whether the machine has a discrete GPU.
 *
 * AO is disabled without one: integrated-only machines render unoccluded rather
 * than spending bake time. Cached for the session. A backend that predates the
 * `ao_available` command resolves to `true`, so an older build keeps its CPU
 * fallback instead of silently losing AO.
 */
let aoHardwareAvailability: Promise<boolean> | null = null;

export function canBakeOcclusionAsync(): Promise<boolean> {
  if (!canBakeOcclusion()) return Promise.resolve(false);
  aoHardwareAvailability ??= invoke<boolean>('ao_available').catch(() => true);
  return aoHardwareAvailability;
}

/**
 * Geometries the hardware check skipped.
 *
 * The idle sweep treats "no `aBakedAo`" as "needs a bake"; without this it would
 * re-queue every skipped geometry on every model change and re-run the check.
 */
const aoUnavailableGeometries = new WeakSet<THREE.BufferGeometry>();

export function isOcclusionUnavailable(geometry: THREE.BufferGeometry): boolean {
  return aoUnavailableGeometries.has(geometry);
}

/**
 * Bake one model's occlusion and return its per-vertex values, or `null` when
 * the native bake is unreachable (plain web build), the mesh has no usable
 * vertices, or the returned count does not line up with the geometry. Throws
 * only on a real IPC failure, which the caller logs and degrades from.
 *
 * Bakes the loader's kept mesh while it is still this geometry's, otherwise uploads the geometry.
 */
export async function bakeOcclusionForGeometry(
  geometry: THREE.BufferGeometry,
): Promise<Float32Array | null> {
  if (!canBakeOcclusion()) return null;
  if (!(await canBakeOcclusionAsync())) {
    aoUnavailableGeometries.add(geometry);
    releaseKeptMesh(geometry);
    return null;
  }

  const positions = geometry.getAttribute('position');
  const core = positions && positions.count > 0 ? await loadTauriCore() : null;
  if (!positions || !core) {
    releaseKeptMesh(geometry);
    return null;
  }
  const expectedVertices = positions.count;

  // A refused kept mesh (expired, or no longer this geometry's) falls through to an upload.
  let payload: ArrayBuffer | Uint8Array | number[] | null = null;
  const kept = takeKeptMesh(geometry);
  if (kept) {
    try {
      payload = await core.invoke<ArrayBuffer | Uint8Array | number[]>(
        'bake_vertex_occlusion',
        { meshId: kept.meshId, expectedVertices },
      );
      const note = `[ao] baked via the loader's mesh (${kept.meshId}, ${expectedVertices} vertices)`;
      console.log(note);
      void logToNativeFile('info', note);
    } catch (error) {
      console.warn('[ao] the loader\'s mesh was not usable for this bake; uploading the geometry', error);
    }
  }
  payload ??= await core.invoke<ArrayBuffer | Uint8Array | number[]>(
    'bake_vertex_occlusion',
    { meshId: await putNativeMesh(core, geometry), expectedVertices },
  );

  // A geometry whose positions were replaced while its bake was in flight (a
  // repair landing late, a swap) would take these values onto vertices they were
  // never computed for. Dropping them costs an unoccluded model until the idle
  // sweep re-bakes it, against the geometry that will actually be drawn.
  if (geometry.getAttribute('position') !== positions) {
    console.warn('[ao] geometry changed while its bake was in flight; dropping the values');
    return null;
  }

  const values = toVertexValues(payload);
  if (!values || values.length !== expectedVertices) {
    console.warn(
      '[ao] bake does not match this geometry:',
      `${values?.length ?? 0} values, ${expectedVertices} vertices`,
    );
    return null;
  }
  return values;
}

/**
 * The intensity the store currently has, for the geometry prep that runs outside
 * React and has to decide whether to bake at all. The store pushes it here
 * whenever it changes, so this is never more than one render behind.
 */
let currentIntensity = DEFAULT_BAKED_OCCLUSION_INTENSITY;

export function setBakedOcclusionIntensity(intensity: number): void {
  currentIntensity = intensity;
}

/**
 * Bake this geometry's occlusion and attach it, before it reaches the scene.
 *
 * Geometry prep is the one place every import goes through, and the model is not
 * added to the scene until prep resolves, so baking here means the first frame a
 * model appears in already has its occlusion. Baking after the fact instead, on an
 * idle callback, is what made it pop in a moment after the model showed up. The
 * caller can start this before the rest of prep and await it at the end: the bake
 * is native work while prep is synchronous, so most of it overlaps.
 *
 * Returns whether an attribute was attached.
 */
/**
 * A mesh the *loader* kept in the native mesh store, which the bake can name instead of
 * having the geometry uploaded again.
 *
 * `positions` is the point of the record: a geometry whose position array is no longer
 * the one the loader produced is a different mesh — a repair installs a new attribute,
 * a swap is a new geometry, a clone copies the arrays, and a smoothing pass that writes
 * in place replaces the attribute too — so the kept mesh must not be used for it. The
 * native side checks the vertex count as well, and the caller falls back to uploading
 * the geometry when either disagrees.
 */
type KeptMesh = { meshId: string; positions: ArrayLike<number> };
const keptMeshes = new WeakMap<THREE.BufferGeometry, KeptMesh>();

/**
 * The native mesh store client a loader should keep a model's mesh for, or `undefined`
 * when no bake will follow: the web build, a machine without a discrete GPU, or the
 * Ambient Occlusion slider at zero. Pass it to `load_mesh_range` or `refine_display_mesh`;
 * a mesh kept with no bake to take it would sit in the store until the page reloads.
 */
export async function bakeClientForLoad(): Promise<string | undefined> {
  if (!canBakeOcclusion() || !(currentIntensity > 0)) return undefined;
  try {
    if (!(await canBakeOcclusionAsync())) return undefined;
    const core = await loadTauriCore();
    return core ? await openNativeMeshClient(core) : undefined;
  } catch (error) {
    console.warn('[ao] no store client for the loader to keep the mesh for', error);
    return undefined;
  }
}

/**
 * Record that `geometry` still holds the mesh the loader kept under `meshId`, as the
 * loader produced it.
 *
 * Call this in the loader, immediately after the geometry is built and *before* any
 * prep pass runs; the new position attribute a classify, repair or refine pass installs
 * invalidates the record.
 *
 * A translate (the centering in prep) mutates the array in place and correctly keeps
 * the record: occlusion does not change when the whole mesh moves.
 */
export function rememberKeptMesh(geometry: THREE.BufferGeometry, meshId: string): void {
  const position = geometry.getAttribute('position');
  if (!position) {
    dropKeptMeshId(meshId);
    return;
  }
  keptMeshes.set(geometry, { meshId, positions: position.array });
}

/**
 * The kept mesh `geometry` can be baked with, or null when it must be uploaded.
 *
 * Exported for its test: the identity check is the whole guard, and it is the one
 * thing that must not regress (a stale record means a field computed for a mesh that
 * is no longer there).
 */
export function keptMeshForGeometry(geometry: THREE.BufferGeometry): KeptMesh | null {
  const entry = keptMeshes.get(geometry);
  if (!entry) return null;
  const position = geometry.getAttribute('position');
  if (!position || position.array !== entry.positions) return null;
  return entry;
}

/**
 * Take the kept mesh for this geometry's bake: the record goes either way, and a stale
 * one's entry is dropped from the store, since no bake can use it.
 */
function takeKeptMesh(geometry: THREE.BufferGeometry): KeptMesh | null {
  const usable = keptMeshForGeometry(geometry);
  if (!usable) releaseKeptMesh(geometry);
  keptMeshes.delete(geometry);
  return usable;
}

/**
 * Let go of the mesh the loader kept for `geometry`, for a geometry that will not be
 * baked by it: the slider went to zero, the load failed after it, the guard refused it.
 */
export function releaseKeptMesh(geometry: THREE.BufferGeometry): void {
  const entry = keptMeshes.get(geometry);
  if (!entry) return;
  keptMeshes.delete(geometry);
  dropKeptMeshId(entry.meshId);
}

function dropKeptMeshId(meshId: string): void {
  void loadTauriCore()
    .then((core) => (core ? dropNativeMeshes(core, [meshId]) : undefined))
    .catch((error: unknown) => console.warn('[ao] could not drop a kept mesh', meshId, error));
}

/** One `f32` per vertex; an IPC `ArrayBuffer` is viewed in place, anything else copied. */
function toVertexValues(
  payload: ArrayBuffer | Uint8Array | number[],
): Float32Array | null {
  if (payload instanceof ArrayBuffer && payload.byteLength % 4 === 0) {
    return new Float32Array(payload);
  }
  if (Array.isArray(payload) && payload.length === 0) return null;
  const view = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (view.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return new Float32Array(copy.buffer);
}

export async function bakeAndAttachOcclusionForGeometry(
  geometry: THREE.BufferGeometry,
): Promise<boolean> {
  // Not an experiment any more: what is left is a capability check, since the
  // bake is native and the plain web build has no command to call.
  if (!canBakeOcclusion()) return false;
  if (!(currentIntensity > 0) || !geometry.getAttribute('position')) {
    releaseKeptMesh(geometry);
    return false;
  }

  const occlusion = await bakeOcclusionForGeometry(geometry);
  if (!occlusion) return false;
  geometry.setAttribute(BAKED_OCCLUSION_ATTRIBUTE, occlusionAttribute(occlusion));
  return true;
}

/**
 * Which bake a geometry's `aBakedAo` came from.
 *
 * The attribute lands on a geometry that is already in the scene and keeps its
 * identity, so nothing about the geometry tells React to look again; this is the
 * signal that it changed. Keyed by the geometry, not by the model: the attribute
 * belongs to the geometry, a model's geometry can be swapped, and a model that is
 * deleted takes its counter with it instead of needing one.
 *
 * It used to ride on the `models` entries, which meant every bake that landed
 * replaced that array — and everything derived from it rebuilt: the clearance map
 * and the raft together measured **17 rebuilds in the fifteen seconds after a
 * load**. This is render-only state read by `StlMesh`, so it belongs in a store
 * of its own.
 */
const bakedAoVersionByGeometry = new WeakMap<THREE.BufferGeometry, number>();
const bakedAoVersionListeners = new Set<() => void>();

/** Announce that this geometry now carries a fresh `aBakedAo`. */
export function bumpBakedOcclusionVersion(geometry: THREE.BufferGeometry): void {
  bakedAoVersionByGeometry.set(geometry, bakedOcclusionVersion(geometry) + 1);
  bakedAoVersionListeners.forEach((listener) => listener());
}

export function bakedOcclusionVersion(geometry: THREE.BufferGeometry): number {
  return bakedAoVersionByGeometry.get(geometry) ?? 0;
}

export function subscribeToBakedOcclusionVersions(listener: () => void): () => void {
  bakedAoVersionListeners.add(listener);
  return () => {
    bakedAoVersionListeners.delete(listener);
  };
}

/** The server snapshot: no bake has landed in a render that has no window. */
export function getBakedOcclusionServerVersion(): number {
  return 0;
}
