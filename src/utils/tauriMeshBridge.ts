import type { MeshHealthReport } from './meshRepair';
import { openNativeMeshClient } from './nativeMeshStore';
import { isTauriRuntime } from './tauriRuntime';

export type TauriInvoke = <T>(
  cmd: string,
  args?: Record<string, unknown> | ArrayBuffer | ArrayBufferView,
  opts?: { headers?: Record<string, string> },
) => Promise<T>;

/** Subscribe to a backend event. Returns the unsubscribe function. */
export type TauriListen = <T>(
  event: string,
  handler: (event: { payload: T }) => void,
) => Promise<() => void>;

export interface TauriCoreModule {
  invoke: TauriInvoke;
  listen: TauriListen;
}

let tauriCorePromise: Promise<TauriCoreModule | null> | null = null;

/**
 * Resolve the Tauri bindings this bridge needs, or null in the browser. Cached.
 *
 * Both modules are loaded together so a caller cannot end up with an `invoke` and no
 * way to hear back from the command it invoked.
 */
export async function loadTauriCore(): Promise<TauriCoreModule | null> {
  if (!isTauriRuntime()) return null;
  if (!tauriCorePromise) {
    tauriCorePromise = Promise.all([
      import('@tauri-apps/api/core'),
      import('@tauri-apps/api/event'),
    ])
      .then(([core, event]) => ({
        invoke: core.invoke as TauriInvoke,
        listen: event.listen as TauriListen,
      }))
      .catch(() => null);
  }
  return tauriCorePromise;
}

/**
 * Decode raw little-endian f32 bytes returned over IPC. `label` names the source
 * in the error message. The bytes are copied into an aligned buffer so the
 * result is self-contained.
 */
export function decodeF32(bytes: ArrayBuffer | Uint8Array | number[], label: string): Float32Array {
  let u8: Uint8Array;
  if (bytes instanceof ArrayBuffer) {
    u8 = new Uint8Array(bytes);
  } else if (bytes instanceof Uint8Array) {
    u8 = bytes;
  } else if (Array.isArray(bytes)) {
    u8 = new Uint8Array(bytes);
  } else {
    throw new Error(`${label} returned unexpected type`);
  }

  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return new Float32Array(copy.buffer);
}

/**
 * Options for the native shrinkwrap resampler. Field names are the Rust
 * `ShrinkWrapOptions` struct's, which parses this JSON as-is.
 */
export interface ShrinkWrapOptions {
  /** Voxel size in mesh units; detail finer than this does not survive. */
  voxel_mm: number;
  /** Push the surface out by this much before extraction, closing gaps up to twice as wide. */
  gap_fill_mm: number;
  /** Push it out by this much more; additive with `gap_fill_mm`. */
  thickness_mm: number;
  /** Simplify the result to at most this many triangles. Zero keeps all of them. */
  max_triangles: number;
}

/** The native shrinkwrap report. Field names are the Rust `ShrinkWrapReport` struct's. */
export interface ShrinkWrapReport {
  input_triangles: number;
  /** Triangles before simplification. */
  isosurface_triangles: number;
  output_triangles: number;
  voxel_mm: number;
  offset_mm: number;
  band_points: number;
  ms: number;
  /** True when the run was stopped at a phase boundary; the mesh is then the input unchanged. */
  cancelled: boolean;
}

/**
 * One phase of a shrinkwrap run, as the engine announces it.
 *
 * The phases are the resampler's own: marking the cells the surface passes through, growing that
 * band, measuring a distance at each band point, extracting the isosurface, welding it, smoothing
 * it, orienting it, closing it, and — when the triangle budget is set — simplifying it and closing
 * that again. `index` is the 1-based position among the phases announced so far; the last two are
 * conditional, so the total is not fixed.
 */
export interface ShrinkWrapProgress {
  token: string;
  name: string;
  index: number;
}

/** A surfacing report with the id of the stored result, which the caller collects. */
export type StoredSurfacingReport<R> = R & { meshId: string };

/**
 * Resample the stored mesh `meshId` into a closed one and return the report.
 *
 * The command rebuilds the surface from a signed distance field, so the result
 * has no relation to the input beyond its shape — every triangle is new. The
 * result goes into the store for the input's owner and its id comes back as
 * `meshId`; the input stays for the caller to drop.
 *
 * When `progressToken` is given, the engine announces each phase on the
 * `mesh-shrinkwrap-progress` event carrying that token, and the same token can be
 * passed to `mesh_repair_cancel` to stop the run at a phase boundary.
 */
export async function shrinkwrapStoredMesh(
  invoke: TauriInvoke,
  meshId: string,
  options: ShrinkWrapOptions,
  progressToken?: string | null,
): Promise<StoredSurfacingReport<ShrinkWrapReport>> {
  const json = await invoke<string>('mesh_shrinkwrap_staged', {
    optionsJson: JSON.stringify(options),
    meshId,
    progressToken: progressToken ?? null,
  });
  return JSON.parse(json) as StoredSurfacingReport<ShrinkWrapReport>;
}

/**
 * Options for the native tetrahedral surfacing mode. Field names are the Rust
 * `TetWrapOptions` struct's, which parses this JSON as-is.
 */
export interface TetWrapOptions {
  /**
   * TetGen's own switches. `p` reads the model as a piecewise linear complex, so the decomposition
   * is constrained to contain its triangles; `Q` keeps TetGen quiet.
   */
  switches: string;
  /** Simplify the extracted surface to at most this many triangles. Zero keeps all of it. */
  max_triangles: number;
  /**
   * Simplify the input before decomposing it, on the engine's error scale. Off by default: a value
   * that does real work folds the facets this mode has to constrain.
   */
  tolerance: number;
}

/** The native tetrahedral surfacing report. Field names are the Rust `TetWrapReport` struct's. */
export interface TetWrapReport {
  input_triangles: number;
  /** Distinct points in the decomposition, after welding coincident export corners. */
  points: number;
  /** Tetrahedra in the decomposition. */
  tetrahedra: number;
  /** Tetrahedra the winding number put inside the surface. */
  inside_tetrahedra: number;
  output_triangles: number;
  ms: number;
  /** The tetrahedralisation alone. */
  tetgen_ms: number;
  /** Labelling every tetrahedron by the winding number at its centroid. */
  label_ms: number;
  /** Walking the faces to keep the boundary. */
  extract_ms: number;
  /** True when the run was stopped at a phase boundary; the mesh is then the input unchanged. */
  cancelled: boolean;
}

/**
 * One phase of a tetrahedral surfacing run, as the engine announces it.
 *
 * The phases are the resampler's own: tetrahedralising the welded points, labelling each cell by
 * the winding number at its centroid, and walking the faces to keep the boundary. `index` is the
 * 1-based position among the phases announced so far; all three always run, so the total is fixed.
 */
export interface TetWrapProgress {
  token: string;
  name: string;
  index: number;
}

/**
 * How a shrink-wrap resolves a surface into a solid.
 *
 * `fill_holes_max_edges` caps the loops the hole pass will close; the pass reads zero as "no loop
 * qualifies", so filling every loop is a very large number and that is the default. On a clean
 * closed solid the whole pass is a no-op, which is the point of keeping it beside the other two.
 */
export interface SolidRemeshOptions {
  fill_holes_max_edges: number;
  remove_noise_shells: boolean;
  /**
   * Simplify before resolving, on the engine's error scale. 0.001 removes about a quarter of a dense
   * model and 0.05 leaves almost nothing; zero leaves the surface alone.
   */
  tolerance: number;
}

/** The native shrink-wrap report. Field names are the Rust `SolidRemeshReport` struct's. */
export interface SolidRemeshReport {
  input_triangles: number;
  output_triangles: number;
  /** Shells before and after. The reference's own shrinkwrap is recorded as taking 246 to 1. */
  shells_before: number;
  shells_after: number;
  /** Boundary loops closed before the boolean ran. */
  holes_filled: number;
  /**
   * Vertices the preparation split to make the surface manifold enough for the boolean.
   *
   * Non-zero means the input shared edges between surfaces. A boolean will not take a mesh like that,
   * so without this step the rebuild declines on exactly the files that need it most.
   */
  non_manifold_resolved: number;
  /** Set when the boolean refused the input; the mesh is then the input unchanged. */
  declined: string | null;
  ms: number;
  cancelled: boolean;
}

/** One phase of a shrink-wrap run, as the engine announces it. */
export interface SolidRemeshProgress {
  token: string;
  name: string;
  index: number;
}

/**
 * Rebuild the stored mesh `meshId`'s surface by resolving it into a solid.
 *
 * This is the mode the reference implementation's shrinkwrap uses: close what is open, boolean the
 * mesh with itself so the result is resolved and retriangulated, then drop scrap shells. It moves
 * the surface, where the tetrahedral command conforms to it and hands it back. The result comes back
 * by id as `meshId`, as with {@link shrinkwrapStoredMesh}.
 */
export async function solidRemeshStoredMesh(
  invoke: TauriInvoke,
  meshId: string,
  options: SolidRemeshOptions,
  progressToken?: string | null,
): Promise<StoredSurfacingReport<SolidRemeshReport>> {
  const json = await invoke<string>('mesh_solid_remesh_staged', {
    optionsJson: JSON.stringify(options),
    meshId,
    progressToken: progressToken ?? null,
  });
  return JSON.parse(json) as StoredSurfacingReport<SolidRemeshReport>;
}

/**
 * Resample the stored mesh `meshId` by tetrahedralising its points and keeping the inside/outside
 * boundary.
 *
 * Where the shrinkwrap command resamples onto a uniform lattice, this decomposition follows the
 * model's own points, so it keeps detail a voxel size would destroy; the boundary between two
 * labels is closed by construction, so it emits no debris. The result comes back by id as
 * `meshId`, as with {@link shrinkwrapStoredMesh}.
 *
 * When `progressToken` is given, the engine announces each phase on the
 * `mesh-tet-surface-progress` event carrying that token, and the same token can be passed to
 * `mesh_repair_cancel` to stop the run at a phase boundary.
 */
export async function tetSurfaceStoredMesh(
  invoke: TauriInvoke,
  meshId: string,
  options: TetWrapOptions,
  progressToken?: string | null,
): Promise<StoredSurfacingReport<TetWrapReport>> {
  const json = await invoke<string>('mesh_tet_surface_staged', {
    optionsJson: JSON.stringify(options),
    meshId,
    progressToken: progressToken ?? null,
  });
  return JSON.parse(json) as StoredSurfacingReport<TetWrapReport>;
}

/** Where `mesh_load_resident` reads a mesh file: a whole file, or a (packed) byte range of one. */
export type ResidentLoadSource =
  | { kind: 'path'; path: string }
  | { kind: 'range'; path: string; offset: number; length: number; compression: number };

/** One body a native load left resident in the native mesh store. */
export interface ResidentLoadBody {
  meshId: string;
  vertexCount: number;
  triangleCount: number;
}

/** What a native load reports: its bodies by id, and the facts the import needs about them. */
export interface ResidentLoadResult {
  bodies: ResidentLoadBody[];
  /** The bodies are a decimation of the file. */
  isPreview: boolean;
  /** Triangles in the file the bodies were made from. */
  originalTriangleCount: number;
  /** Model-section triangles of a preview, when the loader classified them. */
  modelTriangleCount: number | null;
  /** The classification of a single-body load, when it was asked for. */
  report: MeshHealthReport | null;
  /** Non-finite position components the load replaced with 0, over every body. */
  repairedFloats: number;
  totalVertices: number;
}

/** STEP tessellation quality: chord error in millimetres, angle between neighbouring edges in radians. */
export type StepTolerance = { linearMm: number; angularRad: number };

/**
 * Parse a mesh file natively and keep its bodies resident, for this page load's client.
 *
 * A `range` source is a VOXL's packed mesh chunk at a directory-recorded offset: the
 * native side reads and inflates it, so the bytes never enter the webview. With
 * `classify`, a single-body load is classified and section-ordered, and its report
 * comes back with it. A STEP is tessellated at `stepTolerance` (the native default when
 * absent) and never classified.
 */
export async function loadResidentMesh(
  core: TauriCoreModule,
  source: ResidentLoadSource,
  classify: boolean,
  stepTolerance?: StepTolerance,
): Promise<ResidentLoadResult> {
  const clientId = await openNativeMeshClient(core);
  const json = await core.invoke<string>('mesh_load_resident', {
    source,
    classify,
    clientId,
    ...(stepTolerance
      ? { stepLinearMm: stepTolerance.linearMm, stepAngularRad: stepTolerance.angularRad }
      : {}),
  });
  return JSON.parse(json) as ResidentLoadResult;
}

/**
 * {@link loadResidentMesh} for a source with no on-disk path: a VOXL's embedded mesh
 * chunk, or a file expanded out of a zip. The options ride in headers, because a
 * raw-body command cannot also take JSON arguments.
 */
export async function loadResidentMeshBytes(
  core: TauriCoreModule,
  bytes: Uint8Array,
  classify: boolean,
  stepTolerance?: StepTolerance,
): Promise<ResidentLoadResult> {
  const clientId = await openNativeMeshClient(core);
  const json = await core.invoke<string>('mesh_load_resident_bytes', bytes, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-mesh-client-id': clientId,
      'x-mesh-classify': classify ? '1' : '0',
      ...(stepTolerance
        ? {
          'x-mesh-step-linear': String(stepTolerance.linearMm),
          'x-mesh-step-angular': String(stepTolerance.angularRad),
        }
        : {}),
    },
  });
  return JSON.parse(json) as ResidentLoadResult;
}
