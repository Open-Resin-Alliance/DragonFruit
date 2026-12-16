import { bakeAndAttachOcclusionForGeometry } from '@/features/scene/bakedOcclusion';
import { getSavedWorkspaceCameraSettings } from '@/components/settings/workspaceCameraPreferences';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { Fast3MFLoader, fast3mfBuilder } from 'fast-3mf-loader';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  loadResidentMesh,
  loadResidentMeshBytes,
  loadTauriCore,
  type ResidentLoadResult,
  type StepTolerance,
  type TauriCoreModule,
} from '@/utils/tauriMeshBridge';
import { dropNativeMeshes, openNativeMeshClient } from '@/utils/nativeMeshStore';
import { geometryFromResident, withResidentMesh } from '@/utils/residentMesh';
import type { VoxlMeshRange } from '@/features/scene/voxl/types';
import { accelerateGeometry } from '@/utils/bvh';
import { logToNativeFile } from '@/utils/nativeLog';
import {
  extractTriangleRange,
  geometryFromIndexedMesh,
  weldExactGeometry,
  weldExactPositions,
} from '@/utils/indexedGeometry';
import { computeFlatteningPlanes, type FlatteningPlane } from '@/features/placeOnFace/logic/computeFlatteningPlanes';
import {
  analyzeStoredMesh,
  classifyStoredMesh,
  isHeavyRepair,
  repairFromPath,
  repairPartsFromPath,
  repairStoredMesh,
  type MeshAnalysisJson,
  type MeshHealthReport,
  type MeshRepairOptions,
  type MeshRepairProgressSink,
  type StoredRepairResult,
} from '@/utils/meshRepair';
import { reportAddressesTriangleSoup } from '@/features/scene/voxl/classification';

export type MeshDefects = {
  /** Whether any non-finite vertex position values were found */
  hasDefects: boolean;
  /** Number of individual float components (x/y/z) replaced with 0 */
  repairedFloats: number;
  /** Total vertex count in the position buffer */
  totalVertices: number;
  /** Full health report from the native Rust repair engine (Tauri only) */
  nativeRepairReport?: MeshHealthReport;
  /** When the repaired mesh has a model/support split (model_triangle_count in the report),
   *  this geometry holds only the support-section triangles for separate orange rendering. */
  supportSectionGeometry?: THREE.BufferGeometry;
  /** When the repaired mesh has a model/support split, this geometry holds only the
   *  model-section (part) triangles, so overlays such as the non-manifold red flag can
   *  be scoped to the part alone and never stripe the supports. */
  modelSectionGeometry?: THREE.BufferGeometry;
};

export type GeometryWithBounds = {
  /**
   * The model's mesh as the file or the last operation left it. Saving, export,
   * slicing, scans and every mesh operation read this one.
   */
  geometry: THREE.BufferGeometry;
  /**
   * What the viewport draws, when it is not `geometry` itself: the same surface
   * with its long faces split so the per-vertex AO has vertices to land on.
   *
   * Derived, never written anywhere, and never indexed by anything that outlives
   * a frame — triangle ids address `geometry`. Absent means the mesh needed no
   * refinement (or there is no AO to refine for), and `geometry` is drawn as is.
   * See {@link displayGeometryOf}.
   */
  displayGeometry?: THREE.BufferGeometry;
  bbox: THREE.Box3;
  center: THREE.Vector3;
  size: THREE.Vector3;
  flatteningPlanes: FlatteningPlane[];
  /** Present when defective vertex data was detected and auto-repaired */
  meshDefects?: MeshDefects;
  /**
   * Hard-edge geometry (30°) for the Higher Contrast Model Edges overlay.
   *
   * Only built when the user has the overlay enabled — see
   * {@link buildModelEdgeGeometry} for why it is never built otherwise. It
   * caches on the geometry so every consumer and every remount reuses one
   * build, and so a geometry swap (hollow, punch, mirror, split) rebuilds
   * exactly once.
   */
  edgeGeometry?: THREE.EdgesGeometry;
  /** Present when an oversized native source was reduced for interactive use. */
  nativePreview?: {
    originalTriangleCount: number;
    previewTriangleCount: number;
  };
};

/**
 * Scans the geometry's position attribute for NaN/Inf values and replaces them
 * with 0, preventing Three.js bbox/sphere computations from producing NaN.
 * Returns a summary of what was repaired (or a clean result if nothing was wrong).
 */
function sanitizePositionAttribute(geometry: THREE.BufferGeometry): MeshDefects {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute | null;
  if (!posAttr) return { hasDefects: false, repairedFloats: 0, totalVertices: 0 };

  const arr = posAttr.array as Float32Array;
  let repairedFloats = 0;

  for (let i = 0; i < arr.length; i++) {
    if (!Number.isFinite(arr[i])) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (arr as any)[i] = 0;
      repairedFloats++;
    }
  }

  if (repairedFloats > 0) {
    posAttr.needsUpdate = true;
  }

  return {
    hasDefects: repairedFloats > 0,
    repairedFloats,
    totalVertices: arr.length / 3,
  };
}

/** What the caller decided when a heavy repair was offered. */
export type HeavyRepairChoice = 'repair' | 'repair_parts' | 'skip';

export interface ProcessGeometryOptions {
  center?: boolean;
  /**
   * Controls native Tauri mesh processing behavior:
   * - `auto` (default): standard flow; may run repair path.
   * - `classify-only`: lightweight shell split classification (no heavy repair).
    * - `none`: skip native repair/classification entirely.
   * - `repair`: force full repair/classification path.
   */
    nativeProcessingMode?: 'auto' | 'classify-only' | 'none' | 'repair';
  /**
   * Called when analysis indicates a heavy solidification repair is needed.
   *
   * `'repair'` runs the whole-file pipeline, `'repair_parts'` repairs the file's separate objects
   * each on their own (which is what a plate needs: one verdict for 25 objects says nothing about
   * which object is the problem), and `'skip'` loads it as it came.
   * Only invoked when running under Tauri.
   */
  onConfirmHeavyRepair?: (analysis: MeshAnalysisJson) => Promise<HeavyRepairChoice>;
  /**
   * Optional status callback for native mesh processing stages.
   * Useful for surfacing progress text in import loading overlays.
   */
  onNativeProcessingStage?: (stage: 'analyzing' | 'repairing' | 'classifying' | 'postprocess') => void;
  /**
   * When running in Tauri, the on-disk file path for native (Rust-side) mesh
   * loading. If provided, `loadStlGeometry` will use a Tauri IPC command to
   * parse and weld the STL in Rust,
   * avoiding holding the raw file data in webview memory.
   */
  filePath?: string;
  assumeSupportGeometry?: boolean;
  /**
   * Hears each repair stage as it starts, and receives the run's token so the
   * caller can cancel it. Ignored when the geometry does not go through the
   * native repair.
   */
  repairProgressSink?: MeshRepairProgressSink;
  /**
   * The file this geometry came from, when it came from one.
   *
   * With a path the repair reads the file through the native loader, which is the same
   * path the import took: it classifies the mesh at load and keeps the file's own
   * indexing. Without one the geometry is staged as it is, which costs an upload.
   */
  sourcePath?: string;
  /** Skip nonessential analysis for a native reduced-detail preview. @internal */
  _isNativePreview?: boolean;
  /** Model section boundary the native loader reported for a preview. @internal */
  _nativeModelTriangleCount?: number;
  /** Skip classification/repair in Tauri when loading a pre-repaired mesh */
  skipClassification?: boolean;
  /**
   * Tessellation tolerance for a STEP import (Import Defaults → STEP quality).
   * Only the native STEP readers consume it; other formats ignore it.
   */
  stepTolerance?: StepTolerance;
  /**
   * Classification the source container already carries for this exact
   * geometry (VOXL V3.3 model entries). When present the native classify pass
   * is skipped — the report describes the triangles as they are, so re-running
   * the classifier over the same bytes could only reproduce it. The report is
   * consumed exactly where a native classify-only result would be, including
   * the model/support section split.
   */
  bakedClassification?: MeshHealthReport;
  /**
   * Build the Higher Contrast Model Edges overlay geometry. Defaults to the
   * user's `higherContrastModelEdges` setting; pass `false` from a context that
   * knows the overlay is unwanted (e.g. a slicing-only geometry).
   */
  computeEdgeGeometry?: boolean;
  /**
   * Take the occlusion bake's promise instead of waiting for it.
   *
   * The bake is started at the same point either way — as soon as the geometry's
   * positions are final, before the BVH and the flattening planes — so it always
   * overlaps this model's own tail. This only moves the *wait*: a multi-model
   * import (a VOXL scene, a drop of several files) keeps every model's bake in
   * flight while the remaining meshes are still being prepared, and awaits them
   * before the models reach the scene.
   *
   * The caller MUST await it before the geometry is cloned or shown: the bake
   * attaches its attribute to the geometry it was handed, and anything cloned
   * from it before then misses the attribute. @internal
   */
  _deferOcclusionBake?: (bake: Promise<boolean>) => void;
  /** The native side to prepare on; defaults to the Tauri runtime's. @internal */
  _core?: TauriCoreModule;
  _classifyResident?: (core: TauriCoreModule, meshId: string, options: MeshRepairOptions) => Promise<StoredRepairResult | null>;
  _repairResident?: (
    core: TauriCoreModule,
    meshId: string,
    options: MeshRepairOptions,
    sink?: MeshRepairProgressSink,
  ) => Promise<StoredRepairResult | null>;
  _repairPartsFromPath?: typeof repairPartsFromPath;
  _analyzeResident?: (core: TauriCoreModule, meshId: string) => Promise<MeshAnalysisJson | null>;
}

// Cloning extremely large position buffers can require hundreds of MB and can
// fail with `RangeError: Array buffer allocation failed` on constrained heaps.
// Above this threshold we process the source geometry in place to avoid
// allocating a second full copy before BVH work begins.
const IN_PLACE_PROCESSING_VERTEX_THRESHOLD = 12_000_000;
// Native analyze/repair on extremely large meshes can take minutes with little
// practical benefit in auto-import flows. In auto mode, skip native processing
// beyond this size and let users opt-in via manual Repair.
const AUTO_NATIVE_PROCESSING_TRIANGLE_THRESHOLD = 3_000_000;
// EdgesGeometry builds an internal hash map keyed by unique vertex positions
// using a plain object, then iterates it with `for...in`. V8 throws "Too many
// properties to enumerate" when the hash map exceeds ~2M entries, so meshes
// above this threshold get no Higher Contrast Model Edges overlay at all.
const EDGE_GEOMETRY_MAX_TRIANGLES = 800_000;
// Loading an STL file larger than this will be rejected with a user-facing
// error. A 300 MB binary STL contains ~6M triangles, which after Three.js
// processing (positions + index + BVH) can consume 1-2 GB of RAM.
// STL files above this vertex count skip non-critical post-processing
// (flattening planes) to keep memory pressure manageable.
const HUGE_STL_VERTEX_THRESHOLD = 15_000_000;

type NativeRepairQualityGateDecision = {
  reject: boolean;
  reason?: string;
};

function computeReductionRatio(before: number, after: number): number {
  if (!Number.isFinite(before) || before <= 0) return 1;
  if (!Number.isFinite(after)) return 0;
  return Math.max(0, (before - after) / before);
}

/**
 * Guardrail against "repairs" that introduce large open boundaries with little
 * meaningful reduction in severe defects. These cases can visibly shred side
 * walls/rims while only nudging self-intersection counts.
 */
export function evaluateNativeRepairQualityGate(report: MeshHealthReport): NativeRepairQualityGateDecision {
  const pre = report.pre;
  const post = report.post;

  if (post.vertex_count <= 0 || post.triangle_count <= 0) {
    return {
      reject: true,
      reason: `invalid repaired topology size (triangles=${post.triangle_count}, vertices=${post.vertex_count})`,
    };
  }

  const boundaryIncrease = Math.max(0, post.boundary_edges - pre.boundary_edges);
  const selfIntersectionReduction = computeReductionRatio(pre.self_intersections, post.self_intersections);

  const introducedLargeBoundaryFromClosedMesh = pre.boundary_edges === 0
    && post.boundary_edges >= 64
    && post.boundary_loops > 0;

  if (introducedLargeBoundaryFromClosedMesh && selfIntersectionReduction < 0.35) {
    return {
      reject: true,
      reason: `introduced large boundary on previously closed mesh (${pre.boundary_edges}→${post.boundary_edges}) with low self-intersection reduction (${(selfIntersectionReduction * 100).toFixed(1)}%)`,
    };
  }

  const explosiveBoundaryIncrease = boundaryIncrease >= 256
    && post.boundary_edges >= Math.max(128, pre.boundary_edges * 4);
  if (explosiveBoundaryIncrease && selfIntersectionReduction < 0.2) {
    return {
      reject: true,
      reason: `boundary edges increased too aggressively (${pre.boundary_edges}→${post.boundary_edges}) without enough self-intersection relief (${(selfIntersectionReduction * 100).toFixed(1)}%)`,
    };
  }

  return { reject: false };
}

function stripEmbeddedColorAttributes(geometry: THREE.BufferGeometry): void {
  // DragonFruit controls model tinting centrally via mesh settings.
  // Ignore per-file embedded colors (e.g. binary STL color extension).
  if (geometry.getAttribute('color')) {
    geometry.deleteAttribute('color');
  }

  const withLoaderMetadata = geometry as THREE.BufferGeometry & {
    hasColors?: boolean;
    alpha?: number;
  };

  if ('hasColors' in withLoaderMetadata) {
    delete withLoaderMetadata.hasColors;
  }

  if ('alpha' in withLoaderMetadata) {
    delete withLoaderMetadata.alpha;
  }
}

/**
 * Splits the geometry's triangles at `modelTriangleCount` into the two
 * section geometries the scene renders: the support section (orange overlay)
 * and the model section (scopes the non-manifold red flag to the part, so it
 * never stripes the supports). Both classifiers and baked classifications
 * produce the same model-first ordering, so this is their single consumer.
 *
 * Returns null when the boundary does not address this geometry — out of
 * range, or the whole mesh is one section.
 */
function buildSectionGeometries(
  geometry: THREE.BufferGeometry,
  modelTriangleCount: number,
): Pick<MeshDefects, 'supportSectionGeometry' | 'modelSectionGeometry'> | null {
  const index = geometry.getIndex();
  if (!index) return null;
  const triangleCount = index.count / 3;
  if (modelTriangleCount >= triangleCount) return null;

  return {
    supportSectionGeometry: extractTriangleRange(geometry, modelTriangleCount, triangleCount),
    modelSectionGeometry: extractTriangleRange(geometry, 0, modelTriangleCount),
  };
}

/** The geometry the viewport draws for a model: its display mesh, or the mesh itself. */
export function displayGeometryOf(entry: Pick<GeometryWithBounds, 'geometry' | 'displayGeometry'>): THREE.BufferGeometry {
  return entry.displayGeometry ?? entry.geometry;
}

/**
 * Builds the Higher Contrast Model Edges overlay geometry, or returns undefined
 * when the mesh is too large for it (see `EDGE_GEOMETRY_MAX_TRIANGLES`).
 *
 * This is the single most expensive thing an import does — measured ~1.9 s per
 * 500k-triangle non-indexed model, ~93% of all post-processing — and the overlay
 * is off by default, so every caller must gate it on
 * `higherContrastModelEdges`. Building it speculatively (which is what import
 * did) is what made a six-model scene take 18 s of long tasks.
 */
/**
 * The model edge overlay is disabled while its build path is reworked. It was
 * O(triangles) per model (about 1.9 s for a 500k-triangle mesh), and enabling it
 * turned imports, geometry swaps and duplication into long idle tasks. The
 * builder stays here for the replacement; every caller funnels through it, so
 * this flag is the single switch.
 */
export const MODEL_EDGE_OVERLAY_ENABLED = false;

export function buildModelEdgeGeometry(geometry: THREE.BufferGeometry): THREE.EdgesGeometry | undefined {
  if (!MODEL_EDGE_OVERLAY_ENABLED) return undefined;
  const triangleCount = (geometry.getIndex()?.count ?? geometry.getAttribute('position')?.count ?? 0) / 3;
  if (triangleCount >= EDGE_GEOMETRY_MAX_TRIANGLES) return undefined;

  try {
    return new THREE.EdgesGeometry(geometry, 30);
  } catch (edgeError) {
    console.warn('[useStlGeometry] Edge geometry build failed; the model edge overlay stays off.', edgeError);
    return undefined;
  }
}

/**
 * Prepares a mesh for the scene. Under Tauri the mesh is prepared in the native mesh
 * store and the geometry returned views the final resident mesh, which nothing here
 * changes afterwards; elsewhere it is prepared on a copy.
 */
export async function processGeometry(bufferGeometry: THREE.BufferGeometry, options: ProcessGeometryOptions = { center: true }): Promise<GeometryWithBounds> {
  const sourceIndex = bufferGeometry.getIndex();
  if (!sourceIndex) throw new Error('processGeometry: geometry must be indexed');
  console.log(`[${new Date().toISOString()}] [processGeometry] Starting Geometry Prep`);
  const startPrep = performance.now();

  const core = options._core ?? await loadTauriCore();
  if (core) {
    let uploaded = '';
    const sanitized = await withResidentMesh(core, bufferGeometry, (meshId) => {
      uploaded = meshId;
      return core.invoke<{ meshId: string; repairedFloats: number; totalVertices: number }>(
        'mesh_store_sanitize',
        { meshId },
      );
    });
    return prepareResident(core, sanitized.meshId, sanitized.meshId !== uploaded, {
      repairedFloats: sanitized.repairedFloats,
      totalVertices: sanitized.totalVertices,
      triangleCount: sourceIndex.count / 3,
    }, options, startPrep);
  }

  const sourcePosition = bufferGeometry.getAttribute('position') as THREE.BufferAttribute | null;
  const sourceVertexCount = sourcePosition?.count ?? 0;

  let geometry: THREE.BufferGeometry;
  if (sourceVertexCount >= IN_PLACE_PROCESSING_VERTEX_THRESHOLD) {
    console.warn(
      `[processGeometry] Large geometry detected (${sourceVertexCount.toLocaleString()} vertices).` +
      ' Processing in place to avoid copy-time allocation spikes.',
    );
    geometry = bufferGeometry;
  } else {
    geometry = new THREE.BufferGeometry();
    try {
      geometry.copy(bufferGeometry);
    } catch (error) {
      if (error instanceof RangeError) {
        console.warn(
          '[processGeometry] Geometry copy allocation failed; falling back to in-place processing.',
          error,
        );
        geometry = bufferGeometry;
      } else {
        throw error;
      }
    }
  }

  stripEmbeddedColorAttributes(geometry);

  // Sanitize any non-finite position values before any Three.js computation
  // to prevent NaN bbox/sphere and subsequent renderer crashes.
  let meshDefects = sanitizePositionAttribute(geometry);
  warnMeshDefects(meshDefects);

  const bakedClassification = options.bakedClassification ?? null;
  // Baked classification: restore what a native classify-only pass would have
  // produced, minus the round trip. Everything downstream reads the report
  // (Split Supports, orange support tint, shells, non-manifold red flag, slicing).
  if (bakedClassification) {
    const sections = bakedClassification.model_triangle_count != null
      && bakedClassification.model_triangle_count > 0
      ? buildSectionGeometries(geometry, bakedClassification.model_triangle_count)
      : null;
    meshDefects = {
      ...meshDefects,
      nativeRepairReport: bakedClassification,
      ...(sections ?? {}),
    };
    logRestoredClassification(bakedClassification);
  }

  // Yield to let the loading indicator repaint before each heavy synchronous op
  await new Promise<void>(r => setTimeout(r, 0));

  console.log(`[${new Date().toISOString()}] [processGeometry] Computing BBox`);
  geometry.computeBoundingBox();

  const preBBox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3();
  const preCenter = preBBox.getCenter(new THREE.Vector3());

  // Normalize: center X/Z at 0 and set bottom (minY) to 0 in local space
  if (options.center) {
    geometry.translate(-preCenter.x, -preBBox.min.y, -preCenter.z);
  }
  geometry.computeBoundingBox();
  return finishGeometryPrep(geometry, { meshDefects, sourceVertexCount, startPrep, nativeMs: 0 }, options);
}

function warnMeshDefects(meshDefects: MeshDefects): void {
  if (!meshDefects.hasDefects) return;
  console.warn(
    `[processGeometry] Defective mesh detected: ${meshDefects.repairedFloats} non-finite position` +
    ` values (out of ${meshDefects.totalVertices * 3} floats) replaced with 0.`,
  );
}

function logRestoredClassification(report: MeshHealthReport): void {
  console.log(
    `[${new Date().toISOString()}] [processGeometry] Restored baked mesh classification ` +
    `(model section: ${report.model_triangle_count ?? 'none'}t).`,
  );
}

/** A resident mesh about to be prepared: already sanitised, with what that found. */
export type ResidentPrepSource = {
  repairedFloats: number;
  totalVertices: number;
  triangleCount: number;
};

function residentTriangleCount(load: ResidentLoadResult): number {
  return load.bodies.reduce((sum, body) => sum + body.triangleCount, 0);
}

export function residentPrepSource(load: ResidentLoadResult): ResidentPrepSource {
  return {
    repairedFloats: load.repairedFloats,
    totalVertices: load.totalVertices,
    triangleCount: residentTriangleCount(load),
  };
}

function dropResident(core: TauriCoreModule, meshIds: string[]): void {
  void dropNativeMeshes(core, meshIds)
    .catch((error: unknown) => console.warn('[processGeometry] could not drop', meshIds, error));
}

/** One resident mesh holding `meshIds`' meshes in order. */
async function concatResident(core: TauriCoreModule, meshIds: string[]): Promise<string> {
  const clientId = await openNativeMeshClient(core);
  const { meshId } = await core.invoke<{ meshId: string }>('mesh_store_concat', { meshIds, clientId });
  return meshId;
}

/**
 * Prepares the meshes a native load left resident: its bodies joined into one, then the
 * prep {@link processGeometry} runs under Tauri. The ids are this call's to drop.
 */
export async function processResidentMesh(
  core: TauriCoreModule,
  meshIds: string[],
  source: ResidentPrepSource,
  options: ProcessGeometryOptions = { center: true },
): Promise<GeometryWithBounds> {
  console.log(`[${new Date().toISOString()}] [processGeometry] Starting Geometry Prep`);
  const startPrep = performance.now();
  let meshId = meshIds[0];
  if (meshIds.length > 1) {
    try {
      meshId = await concatResident(core, meshIds);
    } finally {
      dropResident(core, meshIds);
    }
  }
  return prepareResident(core, meshId, true, source, options, startPrep);
}

/**
 * The native prep of a resident mesh: classify or repair, centre, then read the final
 * mesh once for the scene. `owned` says whether `meshId` is this call's to drop once a
 * later step replaces it; the id a geometry's own record holds is not.
 */
async function prepareResident(
  core: TauriCoreModule,
  meshId: string,
  owned: boolean,
  source: ResidentPrepSource,
  options: ProcessGeometryOptions,
  startPrep: number,
): Promise<GeometryWithBounds> {
  let meshDefects: MeshDefects = {
    hasDefects: source.repairedFloats > 0,
    repairedFloats: source.repairedFloats,
    totalVertices: source.totalVertices,
  };
  warnMeshDefects(meshDefects);

  let current = meshId;
  let ownsCurrent = owned;
  const advance = (next: string) => {
    if (next === current) return;
    if (ownsCurrent) dropResident(core, [current]);
    current = next;
    ownsCurrent = true;
  };

  // Time spent in the native pass — the analysis, the user's answer to the heavy
  // repair prompt, the repair and its round trip — kept out of the prep figure.
  // A five-minute repair logged as "prep 319008ms" sent the reading the wrong way.
  let nativeMs = 0;
  let modelTriangleCount: number | null = null;
  // A baked classification is the answer the native classify pass would
  // produce for this geometry, so there is nothing left to compute.
  const bakedClassification = options.bakedClassification ?? null;
  const skipAll = options.skipClassification === true || bakedClassification != null;
  let geometry: THREE.BufferGeometry;
  try {
    if (!skipAll) {
      // For gigantic meshes, auto mode skips this expensive path and leaves the
      // mesh as-is unless the user explicitly requests manual repair.
      if ((options.nativeProcessingMode ?? 'auto') === 'auto'
        && source.triangleCount >= AUTO_NATIVE_PROCESSING_TRIANGLE_THRESHOLD) {
        console.warn(
          `[processGeometry] Skipping native auto repair/classification for gigantic mesh (` +
          `${source.triangleCount.toLocaleString()} triangles). Use manual Repair to force.`
        );
      } else {
        const nativePhaseStart = performance.now();
        const prep = await runNativePrep(core, current, options);
        nativeMs = performance.now() - nativePhaseStart;
        const { report } = prep;
        if (report) {
          advance(prep.meshId);
          meshDefects = {
            ...meshDefects,
            hasDefects: prep.classifyOnly
              ? meshDefects.hasDefects
              : (meshDefects.hasDefects || !report.fully_repaired || report.residual_issues.length > 0),
            nativeRepairReport: report,
          };
          // If the prepared mesh has a model/support split, the support section is
          // drawn as a separate geometry for the orange overlay.
          const effectiveModelTriCount = report.model_triangle_count ?? options._nativeModelTriangleCount;
          if (prep.applied && effectiveModelTriCount != null && effectiveModelTriCount > 0) {
            if (!report.model_triangle_count) {
              report.model_triangle_count = effectiveModelTriCount;
            }
            modelTriangleCount = effectiveModelTriCount;
          }
        }
      }
    }

    if (bakedClassification) {
      meshDefects = { ...meshDefects, nativeRepairReport: bakedClassification };
      modelTriangleCount = bakedClassification.model_triangle_count ?? null;
      logRestoredClassification(bakedClassification);
    }

    const finalized = await core.invoke<{ meshId: string; translation: [number, number, number] }>(
      'mesh_scene_finalize',
      { meshId: current, center: Boolean(options.center) },
    );
    advance(finalized.meshId);
    geometry = await geometryFromResident(core, current);
  } catch (error) {
    if (ownsCurrent) dropResident(core, [current]);
    throw error;
  }

  return finishGeometryPrep(geometry, {
    meshDefects,
    modelTriangleCount,
    sourceVertexCount: source.totalVertices,
    startPrep,
    nativeMs,
  }, options);
}

interface NativePrepResult {
  /** The pass's result when it was applied, otherwise the input. */
  meshId: string;
  /** Null when no pass produced a report. */
  report: MeshHealthReport | null;
  applied: boolean;
  classifyOnly: boolean;
}

/**
 * The native analysis, heavy-repair prompt, classify or repair, and quality gate over the
 * resident mesh `meshId`, which stays as it was. A rejected or failed pass returns the input.
 */
async function runNativePrep(
  core: TauriCoreModule,
  meshId: string,
  options: ProcessGeometryOptions,
): Promise<NativePrepResult> {
  const nativeMode = options.nativeProcessingMode ?? 'auto';
  let classifyOnly = nativeMode === 'classify-only' || nativeMode === 'none';
  try {
    const forceRepair = nativeMode === 'repair';
    let repairParts = false;

    // If a confirmation callback is wired up, run a quick pre-repair analysis
    // so we can ask the user before committing to a heavy solidification pass.
    if (!classifyOnly && !forceRepair && options.onConfirmHeavyRepair) {
      try {
        options.onNativeProcessingStage?.('analyzing');
        console.log(`[${new Date().toISOString()}] [processGeometry] Running pre-repair analysis`);
        const runAnalysis = options._analyzeResident ?? analyzeStoredMesh;
        const analysis = await runAnalysis(core, meshId);
        if (analysis && isHeavyRepair(analysis)) {
          console.log(
            `[processGeometry] Heavy repair detected (components=${analysis.component_count}, ` +
            `self_intersections=${analysis.self_intersections}). Requesting user confirmation.`,
          );
          const choice = await options.onConfirmHeavyRepair(analysis);
          if (choice === 'skip') {
            console.log('[processGeometry] User declined heavy repair — running classify-only shell split pass.');
            classifyOnly = true;
          } else if (choice === 'repair_parts') {
            console.log('[processGeometry] Repairing the file part by part.');
            repairParts = Boolean(options.sourcePath);
            if (!repairParts) {
              console.warn(
                '[processGeometry] A part-by-part repair needs the source file, and this import has no path; repairing whole instead.',
              );
            }
          }
        }
      } catch (analysisErr) {
        const analysisErrMsg = analysisErr instanceof Error ? analysisErr.message : String(analysisErr);
        if (analysisErrMsg === 'MESH_IMPORT_CANCELLED_BY_USER') {
          throw analysisErr; // Propagate cancellation — do not proceed with repair.
        }
        console.warn('[processGeometry] Pre-repair analysis failed; proceeding with repair.', analysisErr);
      }
    }

    options.onNativeProcessingStage?.(classifyOnly ? 'classifying' : 'repairing');
    console.log(`[${new Date().toISOString()}] [processGeometry] Running native ${classifyOnly ? 'classification' : 'repair/classification'}`);
    const nativeStart = performance.now();
    const repairOpts = options.assumeSupportGeometry != null
      ? { assumeSupportGeometry: options.assumeSupportGeometry }
      : {};
    const runClassify = options._classifyResident ?? classifyStoredMesh;
    const runRepair = options._repairResident ?? repairStoredMesh;
    const runParts = options._repairPartsFromPath ?? repairPartsFromPath;
    const useLoaderPath = !options._repairResident && Boolean(options.sourcePath);
    const result = classifyOnly
      ? await runClassify(core, meshId, repairOpts)
      : repairParts && useLoaderPath
        ? await runParts(options.sourcePath!, repairOpts, options.repairProgressSink)
        : useLoaderPath
          ? await repairFromPath(options.sourcePath!, repairOpts, options.repairProgressSink)
          : await runRepair(core, meshId, repairOpts, options.repairProgressSink);
    if (!result) return { meshId, report: null, applied: false, classifyOnly };

    let effectiveResult = result;
    let usedFallbackClassification = false;
    let applied = true;

    if (!classifyOnly) {
      const qualityGate = evaluateNativeRepairQualityGate(result.report);
      if (qualityGate.reject) {
        console.warn(`[processGeometry] Rejecting native auto-repair result: ${qualityGate.reason}. Falling back to classify-only pass.`);
        dropResident(core, [result.meshId]);
        try {
          options.onNativeProcessingStage?.('classifying');
          const fallbackClassification = await runClassify(core, meshId, repairOpts);
          if (fallbackClassification) {
            effectiveResult = fallbackClassification;
            usedFallbackClassification = true;
          } else {
            effectiveResult = {
              ...result,
              report: {
                ...result.report,
                fully_repaired: false,
                residual_issues: [
                  ...result.report.residual_issues,
                  `Auto-repair output discarded: ${qualityGate.reason}`,
                ],
              },
            };
            applied = false;
          }
        } catch (fallbackError) {
          console.warn('[processGeometry] Fallback classify-only pass failed after rejecting repair output; keeping original geometry.', fallbackError);
          effectiveResult = {
            ...result,
            report: {
              ...result.report,
              fully_repaired: false,
              residual_issues: [
                ...result.report.residual_issues,
                `Auto-repair output discarded: ${qualityGate.reason}`,
                'Fallback classify-only pass failed; geometry kept as-is.',
              ],
            },
          };
          applied = false;
        }
      }
    }

    const { report } = effectiveResult;
    const nativeSummary =
      `[processGeometry] Native ${classifyOnly ? 'classification' : usedFallbackClassification ? 'repair/classification (fallback classify applied)' : 'repair/classification'} finished in ${(performance.now() - nativeStart).toFixed(0)}ms ` +
      `(rust ${report.total_ms.toFixed(0)}ms; the rest is IPC). ` +
      `pre=${report.pre.triangle_count}t/${report.pre.non_manifold_edges}nme/${report.pre.boundary_edges}be, ` +
      `post=${report.post.triangle_count}t/${report.post.non_manifold_edges}nme/${report.post.boundary_edges}be, ` +
      `watertight=${report.post.is_watertight}`;
    console.log(nativeSummary);
    void logToNativeFile('info', nativeSummary);
    return { meshId: applied ? effectiveResult.meshId : meshId, report, applied, classifyOnly };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg === 'MESH_IMPORT_CANCELLED_BY_USER') {
      throw err; // Propagate cancellation — do not fall back to loading the model.
    }
    console.warn('[processGeometry] Native mesh repair failed; falling back to sanitized geometry.', err);
    return { meshId, report: null, applied: false, classifyOnly };
  } finally {
    options.onNativeProcessingStage?.('postprocess');
  }
}

/** What the prep before {@link finishGeometryPrep} found. */
type GeometryPrep = {
  meshDefects: MeshDefects;
  /** Model-section triangles to split the support section off at, when it is not split yet. */
  modelTriangleCount?: number | null;
  sourceVertexCount: number;
  startPrep: number;
  nativeMs: number;
};

/** The tail every prep shares, on a geometry whose mesh is final: sections, AO, BVH, planes, edges. */
async function finishGeometryPrep(
  geometry: THREE.BufferGeometry,
  prep: GeometryPrep,
  options: ProcessGeometryOptions,
): Promise<GeometryWithBounds> {
  let { meshDefects } = prep;
  if (prep.modelTriangleCount) {
    const sections = buildSectionGeometries(geometry, prep.modelTriangleCount);
    if (sections) meshDefects = { ...meshDefects, ...sections };
  }
  const { sourceVertexCount, nativeMs } = prep;
  const prepMs = performance.now() - prep.startPrep;
  console.log(`[${new Date().toISOString()}] [processGeometry] Geometry Prep finished. Took ${prepMs.toFixed(2)}ms`);
  void logToNativeFile(
    'info',
    `[processGeometry] prep ${(prepMs - nativeMs).toFixed(0)}ms`
      + (nativeMs > 0 ? ` (plus ${nativeMs.toFixed(0)}ms in the native analyze/repair pass)` : ''),
  );

  // Yield before BVH (expensive synchronous tree build)
  await new Promise<void>(r => setTimeout(r, 0));

  // The occlusion bake starts here, not at the end of prep: it is native work —
  // a GPU kernel where the machine has one, 0.4-1.2 s per model on the scene
  // measured below — while the BVH, the flattening planes and the edge overlay
  // are main-thread work. Both are wanted before the model reaches the scene, and
  // in that order they were one after the other; started here the bake runs during
  // them. It reads the geometry's final mesh; the indirect BVH leaves the index as it is.
  //
  // Deferring the bake to idle was tried and reverted: paying it while the user is
  // already waiting beats stuttering while they are interacting. Moving the *wait*
  // is a different thing, and only a caller that owns the rest of the batch
  // (`_deferOcclusionBake`) does that.
  const occlusionBake = bakeAndAttachOcclusionForGeometry(geometry).catch((error) => {
    console.warn('[ao] bake during prep failed', error);
    return false;
  });

  // Add BVH acceleration for fast raycasting (critical for support placement)
  console.log(`[${new Date().toISOString()}] [processGeometry] Starting BVH Construction`);
  const startBVH = performance.now();
  accelerateGeometry(geometry);
  const bvhMs = performance.now() - startBVH;
  console.log(`[${new Date().toISOString()}] [processGeometry] BVH Construction finished. Took ${bvhMs.toFixed(2)}ms`);
  void logToNativeFile('info', `[processGeometry] bvh ${bvhMs.toFixed(0)}ms`);

  const bbox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3();
  const center = bbox.getCenter(new THREE.Vector3());
  const size = bbox.getSize(new THREE.Vector3());

  // Yield before ConvexHull / flattening planes computation
  await new Promise<void>(r => setTimeout(r, 0));

  // Skip flattening planes for gigantic meshes — the ConvexHull + grid
  // decimation still processes every vertex, adding measurable time and
  // allocations for meshes with 15M+ vertices.
  let flatteningPlanes: FlatteningPlane[];
  if (options._isNativePreview || sourceVertexCount >= HUGE_STL_VERTEX_THRESHOLD) {
    console.warn(
      `[processGeometry] Skipping flattening planes for huge mesh (` +
      `${sourceVertexCount.toLocaleString()} vertices).`,
    );
    flatteningPlanes = [];
  } else {
    console.log(`[${new Date().toISOString()}] [processGeometry] Computing Flattening Planes`);
    const startPlanes = performance.now();
    flatteningPlanes = computeFlatteningPlanes(geometry);
    const planesMs = performance.now() - startPlanes;
  console.log(`[${new Date().toISOString()}] [processGeometry] Flattening Planes finished. Took ${planesMs.toFixed(2)}ms`);
  void logToNativeFile('info', `[processGeometry] planes ${planesMs.toFixed(0)}ms`);
  }

  // Yield before the optional edge overlay build
  await new Promise<void>(r => setTimeout(r, 0));

  // Built only when the user actually has the overlay on: it costs ~1.9 s for a
  // 500k-triangle model and is off by default, so a scene that never enables it
  // must never pay for it. A later toggle is handled by the scene
  // (useSceneCollectionManager's ensure pass), which builds for already-loaded
  // models one at a time.
  const computeEdgeGeometry = options.computeEdgeGeometry
    ?? getSavedWorkspaceCameraSettings().higherContrastModelEdges;
  let edgeGeometry: THREE.EdgesGeometry | undefined;
  if (MODEL_EDGE_OVERLAY_ENABLED && computeEdgeGeometry) {
    console.log(`[${new Date().toISOString()}] [processGeometry] Computing Edge Geometry`);
    const startEdges = performance.now();
    edgeGeometry = buildModelEdgeGeometry(geometry);
    console.log(`[${new Date().toISOString()}] [processGeometry] Edge Geometry finished. Took ${(performance.now() - startEdges).toFixed(2)}ms`);
  }

  const shouldSurfaceDefects = meshDefects.hasDefects || meshDefects.nativeRepairReport != null;
  // The model is not added to the scene until this resolves, so its first frame
  // already carries the occlusion, and the import's progress modal is still up
  // while it runs. A batch import takes the promise instead and awaits every
  // model's bake before it places any of them — same guarantee, one wait.
  if (options._deferOcclusionBake) {
    options._deferOcclusionBake(occlusionBake);
  } else if (await occlusionBake) {
    console.log(`[${new Date().toISOString()}] [processGeometry] Baked occlusion attached during prep`);
  }

  return { geometry, bbox, center, size, flatteningPlanes, edgeGeometry, ...(shouldSurfaceDefects ? { meshDefects } : {}) };
}

/** Number of bytes per triangle in a binary STL: 12 byte normal + 36 byte vertices + 2 byte attribute */
const BINARY_STL_TRIANGLE_BYTES = 50;
/** Offset of the triangle count in a binary STL header */
const STL_HEADER_TRIANGLE_COUNT_OFFSET = 80;
/** Total binary STL header size: 80 byte comment + 4 byte count */
const STL_HEADER_SIZE = 84;
/**
 * Binary STL triangle: vertices start at byte 12 (after 12-byte normal),
 * span 36 bytes (3 vertices × 3 floats × 4 bytes).
 */
const STL_TRIANGLE_VERTEX_OFFSET = 12;
const STL_TRIANGLE_VERTEX_BYTES = 36;
// Leave headroom for normals, BVH nodes, renderer uploads, and the rest of the
// application. Chromium terminates the process with 0xe0000008 when a typed
// array allocation cannot be satisfied, so this must be checked beforehand.
const MAX_WEBVIEW_STL_POSITION_BYTES = 1_000_000_000;

class StlWebviewMemoryError extends Error {}

/**
 * Parse complete binary STL triangles from a Uint8Array and write their
 * vertex positions into the target Float32Array starting at `posIndex`.
 * `posIndex` is the float-offset into `target`, updated in-place.
 */
function parseStlTrianglesInto(
  target: Float32Array,
  data: Uint8Array,
  startFloatIndex: number,
): number {
  const triCount = Math.floor(data.byteLength / BINARY_STL_TRIANGLE_BYTES);
  let fi = startFloatIndex;
  for (let t = 0; t < triCount; t++) {
    const triByteOffset = t * BINARY_STL_TRIANGLE_BYTES + STL_TRIANGLE_VERTEX_OFFSET;
    const dv = new DataView(data.buffer, data.byteOffset + triByteOffset, STL_TRIANGLE_VERTEX_BYTES);
    target[fi++] = dv.getFloat32(0, true);
    target[fi++] = dv.getFloat32(4, true);
    target[fi++] = dv.getFloat32(8, true);
    target[fi++] = dv.getFloat32(12, true);
    target[fi++] = dv.getFloat32(16, true);
    target[fi++] = dv.getFloat32(20, true);
    target[fi++] = dv.getFloat32(24, true);
    target[fi++] = dv.getFloat32(28, true);
    target[fi++] = dv.getFloat32(32, true);
  }
  return fi;
}

/** Concatenate two Uint8Arrays into a new one. */
function concatUint8Arrays(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.byteLength + b.byteLength);
  result.set(a, 0);
  result.set(b, a.byteLength);
  return result;
}

/**
 * Streams a binary STL file, parsing triangles incrementally into a
 * pre-allocated Float32Array. Avoids holding the entire file in memory
 * as a single ArrayBuffer (can save ~1GB for a 20M-triangle file).
 *
 * Falls back to null on any error (caller should use STLLoader).
 */
export async function loadStlBinaryStreaming(fileUrl: string): Promise<THREE.BufferGeometry | null> {
  let response: Response;
  try {
    response = await fetch(fileUrl);
  } catch {
    return null;
  }

  const reader = response.body?.getReader();
  if (!reader) return null;

  try {
    // --- Phase 1: Read first chunk — must contain the 84-byte header ---
    const firstRead = await reader.read();
    if (firstRead.done || !firstRead.value || firstRead.value.byteLength < STL_HEADER_SIZE) return null;

    const firstChunk = new Uint8Array(firstRead.value.buffer, firstRead.value.byteOffset, firstRead.value.byteLength);

    // Check for ASCII STL signature ("solid ")
    const asciiSig = 'solid ';
    let isAscii = true;
    for (let i = 0; i < asciiSig.length; i++) {
      if (String.fromCharCode(firstChunk[i]) !== asciiSig[i]) {
        isAscii = false;
        break;
      }
    }
    if (isAscii) return null; // ASCII STL — fall back to STLLoader

    // Read triangle count from bytes 80-83
    const triCount = new DataView(firstChunk.buffer, firstChunk.byteOffset + STL_HEADER_TRIANGLE_COUNT_OFFSET, 4).getUint32(0, true);
    if (triCount === 0) return null;

    const expectedStlSize = STL_HEADER_SIZE + triCount * BINARY_STL_TRIANGLE_BYTES;
    const positionBytes = triCount * 9 * Float32Array.BYTES_PER_ELEMENT;
    if (!Number.isSafeInteger(positionBytes) || positionBytes > MAX_WEBVIEW_STL_POSITION_BYTES) {
      throw new StlWebviewMemoryError(
        `This STL contains ${triCount.toLocaleString()} triangles and needs at least ` +
        `${(positionBytes / 1_000_000_000).toFixed(2)} GB for positions in the WebView. ` +
        'Open it from a desktop file path so DragonFruit can use the native STL loader.',
      );
    }
    console.warn(
      `[loadStlGeometry] Streaming ${triCount.toLocaleString()} triangles ` +
      `(${(expectedStlSize / 1_000_000_000).toFixed(2)} GB file). ` +
      `Pre-allocating ${((triCount * 9 * 4) / 1_000_000_000).toFixed(2)} GB position buffer.`,
    );

    // Pre-allocate the position buffer (9 floats per triangle: 3 vertices × 3 coords)
    const positions = new Float32Array(triCount * 9);
    let posIndex = 0;

    // --- Phase 2: Process any triangle data already in the first chunk (after the 84-byte header) ---
    const firstTriData = firstChunk.subarray(STL_HEADER_SIZE);
    const firstCompleteBytes = Math.floor(firstTriData.byteLength / BINARY_STL_TRIANGLE_BYTES)
      * BINARY_STL_TRIANGLE_BYTES;
    if (firstCompleteBytes > 0) {
      posIndex = parseStlTrianglesInto(
        positions,
        firstTriData.subarray(0, firstCompleteBytes),
        posIndex,
      );
    }

    // --- Phase 3: Stream remaining chunks ---
    const firstRemaining = firstTriData.byteLength - firstCompleteBytes;
    let pendingBuffer: Uint8Array | null = firstRemaining > 0
      ? firstTriData.slice(firstCompleteBytes)
      : null;

    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      if (!chunk) continue;

      // Combine with any pending bytes from previous iteration
      const data: Uint8Array = pendingBuffer
        ? concatUint8Arrays(pendingBuffer, new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);

      // Count complete triangles in this buffer
      const completeBytes = Math.floor(data.byteLength / BINARY_STL_TRIANGLE_BYTES) * BINARY_STL_TRIANGLE_BYTES;
      if (completeBytes > 0) {
        posIndex = parseStlTrianglesInto(positions, data.subarray(0, completeBytes), posIndex);
      }

      // Keep leftover bytes for next chunk
      const remaining: number = data.byteLength - completeBytes;
      pendingBuffer = remaining > 0 ? data.slice(completeBytes) : null;
    }

    if (pendingBuffer?.byteLength || posIndex !== positions.length) {
      console.warn(
        `[loadStlGeometry] Expected ${positions.length} position floats but got ${posIndex}. ` +
        `STL file may be truncated.`,
      );
    }

    return geometryFromIndexedMesh(weldExactPositions(
      posIndex === positions.length ? positions : positions.slice(0, posIndex),
    ));
  } catch (error) {
    if (error instanceof StlWebviewMemoryError) throw error;
    console.warn('[loadStlGeometry] Streaming STL failed; falling back to STLLoader.', error);
    void logToNativeFile('warn', `[loadStlGeometry] Streaming STL failed; falling back to STLLoader: ${String(error)}`);
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Use the Rust-side mesh loader via Tauri IPC; the bodies stay resident in the native mesh store. */
async function loadStlViaTauri(core: TauriCoreModule, filePath: string, classify: boolean): Promise<ResidentLoadResult> {
  try {
    const load = await loadResidentMesh(core, { kind: 'path', path: filePath }, classify);
    const triangles = residentTriangleCount(load);
    console.log(`[loadStlGeometry] Native loader loaded ${triangles.toLocaleString()} triangles.`);
    if (load.isPreview) {
      console.warn(
        `[loadStlGeometry] Using a reduced native preview: ` +
        `${load.originalTriangleCount.toLocaleString()} -> ` +
        `${triangles.toLocaleString()} triangles.`,
      );
    }
    return load;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[loadStlGeometry] Native STL loading failed.', error);
    void logToNativeFile('error', `[loadStlGeometry] Native STL loading failed: ${message}`);
    throw new Error(message || 'Native STL loading failed.');
  }
}

/** A native load's resident bodies, and the core that holds them. */
type NativeLoad = { core: TauriCoreModule; load: ResidentLoadResult };

/**
 * Load every body of a mesh file natively. Tauri with an on-disk path only;
 * returns null everywhere else (and on any failure) so the caller falls back to
 * the renderer's own loaders.
 */
async function loadNativeMeshBodies(filePath: string | undefined): Promise<NativeLoad | null> {
  const core = await loadTauriCore();
  if (!core) return null;
  if (!filePath) {
    // The native loader reads from disk, so a File with no path — a zip entry or
    // a synthesized file — can only go through the renderer's own loaders.
    console.warn('[loadMeshFile] no on-disk path for this file; using the renderer loaders.');
    void logToNativeFile('warn', '[loadMeshFile] no on-disk path for this file; using the renderer loaders.');
    return null;
  }
  try {
    // This path does not consume the report yet, so do not pay for the classify.
    const load = await loadResidentMesh(core, { kind: 'path', path: filePath }, false);
    if (load.bodies.length === 0) return null;
    console.log(
      `[${new Date().toISOString()}] [loadMeshFile] native loader returned ${load.bodies.length} bodies`,
    );
    return { core, load };
  } catch (error) {
    console.warn('[loadMeshFile] native mesh load failed; falling back to the renderer loaders.', error);
    void logToNativeFile('warn', `[loadMeshFile] native mesh load failed; using the renderer loaders: ${String(error)}`);
    return null;
  }
}

/**
 * Whether this import wants the loader's classification.
 *
 * A classify-only import does: it has nothing else to run. One that may
 * auto-repair does not, because that pass classifies too. Nor does a mesh already
 * known to be support-only, which skips classification entirely. Nor, finally,
 * one whose report is *already in hand*: a VOXL scene stores a classification per
 * model (V3.3), and paying the loader's whole pass — 0.6-1.7 s on a
 * million-triangle model, measured on a 13-model scene where it was the largest
 * single cost — to replace the stored answer with an identical one is the wrong
 * trade. {@link classificationForPayload} still checks the stored report against
 * the payload that comes back, and drops it when the two do not fit.
 */
function wantsLoaderClassification(options: ProcessGeometryOptions): boolean {
  if (options.skipClassification) return false;
  if (options.bakedClassification) return false;
  const mode = options.nativeProcessingMode ?? 'auto';
  return mode === 'none' || mode === 'classify-only';
}

/**
 * Whether a model-only import may skip the native pass.
 *
 * {@link ProcessGeometryOptions.skipClassification} suppresses repair as well as
 * classification, so a mesh that carries no support section can only claim it
 * while the import is not auto-repairing. A LYS scene supplies its supports
 * separately and is not pre-repaired, which is the case this separates.
 */
export function skipsNativePassForModelOnly(
  modelOnly: boolean,
  autoRepair: boolean,
): boolean {
  return modelOnly && !autoRepair;
}

/**
 * The classification report that describes the payload the loader just produced.
 *
 * The loader's own report when it classified, since it describes exactly what it
 * built. Otherwise a caller's stored one — a VOXL model carries the report its
 * file was written with, and the format requires a reader that honours it *not*
 * to re-run the classifier — but only while it still addresses this payload:
 * `reportAddressesTriangleSoup` compares the boundary's `post.triangle_count`,
 * the mesh the pass ended with, against the triangles just loaded. A section
 * boundary is a triangle index, so a file whose stored mesh is not the one this
 * build loads — one written while the loaders still refined, read back now that
 * they do not — describes a mesh this build does not produce.
 *
 * A split boundary in a stored report is honoured as written. The writer's rule
 * (same document) is that a report is stamped only when that same predicate holds
 * for the bytes it stores — and the classifier reorders the mesh as it reports —
 * so the payload is in the order the boundary addresses, and the sections can be
 * sliced by count alone.
 *
 * Dropping the report is safe: prep falls back to the classify pass, which is a
 * round trip and the cost this reuse exists to avoid, paid only by a file whose
 * stored mesh no longer matches what the app loads.
 */
export function classificationForPayload(
  loaderReport: MeshHealthReport | undefined,
  storedReport: MeshHealthReport | undefined,
  triangles: number,
): MeshHealthReport | undefined {
  if (loaderReport) return loaderReport;
  if (!storedReport) return undefined;
  if (!reportAddressesTriangleSoup(storedReport, triangles)) {
    console.warn(
      `[loadMeshFile] Ignoring the stored mesh classification: its boundary addresses ` +
      `${storedReport.post.triangle_count} triangles and this mesh has ${triangles}. Running the classify pass.`,
    );
    return undefined;
  }
  return storedReport;
}

/** The byte-source twin of {@link loadNativeMeshBodies}: null means fall back. */
async function loadNativeMeshBytes(
  buffer: Uint8Array,
  classify: boolean,
): Promise<NativeLoad | null> {
  const core = await loadTauriCore();
  if (!core) return null;
  try {
    // The phase nobody else can see, and the one a scene of print-sized models
    // waits on. "Round trip", not "transfer": the window contains the native
    // command too (parse, classify and store, whose duration the Rust log line has
    // on its own). The wire is not the problem — measured with a plain
    // `read_print_file_bytes` from the page, it delivers 110-135 MB/s with about
    // 3 ms of latency — so the interesting half of this number is the native side.
    // Logged to the file as well: it is what the import is argued with.
    const requested = performance.now();
    const load = await loadResidentMeshBytes(core, buffer, classify);
    const timing =
      `[loadMeshFile] native load round trip ${(performance.now() - requested).toFixed(0)}ms ` +
      `(${load.bodies.length} bodies, ${residentTriangleCount(load).toLocaleString()} triangles)`;
    console.log(timing);
    void logToNativeFile('info', timing);
    return load.bodies.length > 0 ? { core, load } : null;
  } catch (error) {
    console.warn('[loadMeshFile] native byte load failed; falling back to the renderer loaders.', error);
    void logToNativeFile('warn', `[loadMeshFile] native byte load failed; using the renderer loaders: ${String(error)}`);
    return null;
  }
}

/**
 * Load a mesh from a byte range of a file on disk, natively.
 *
 * The VOXL twin of the byte-source loader: the container already told us where each
 * model's mesh chunk sits, so the native side reads, inflates and keeps it, and
 * nothing crosses the IPC but the prepared mesh. Same load, same prep as every
 * other native load — which is what keeps the two paths from drifting.
 */
export async function loadMeshGeometryFromRange(
  sourcePath: string,
  range: VoxlMeshRange,
  fileName: string | undefined,
  options: ProcessGeometryOptions = {},
): Promise<GeometryWithBounds> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native mesh loading is only available in DragonFruit Desktop (Tauri runtime).');
  }
  const load = await loadResidentMesh(core, {
    kind: 'range',
    path: sourcePath,
    offset: range.offset,
    length: range.compressedSize,
    compression: range.compression,
  }, wantsLoaderClassification(options));
  return processResidentMesh(core, load.bodies.map((body) => body.meshId), residentPrepSource(load), {
    ...options,
    bakedClassification: classificationForPayload(
      load.report ?? undefined,
      options.bakedClassification,
      residentTriangleCount(load),
    ),
  });
}

export async function loadStlGeometry(fileUrl: string, options: ProcessGeometryOptions = {}): Promise<GeometryWithBounds> {
  // In Tauri with a file path, use the Rust-side STL parser.
  // It reads the file directly from disk, welds it, and avoids
  // holding the raw STL bytes in webview memory — critical for huge files.
  const core = options.filePath ? await loadTauriCore() : null;
  if (core && options.filePath) {
    // A classify-only import has nothing left to run: ask the loader to classify
    // so it ships the report and the mesh already section-ordered, rather
    // than running the same pass again.
    const load = await loadStlViaTauri(core, options.filePath, wantsLoaderClassification(options));
    const triangles = residentTriangleCount(load);
    const processed = await processResidentMesh(core, load.bodies.map((body) => body.meshId), residentPrepSource(load), {
      ...options,
      _isNativePreview: load.isPreview,
      _nativeModelTriangleCount: load.modelTriangleCount ?? undefined,
      // The loader's report when it classified, the caller's stored one when it
      // still fits this payload, and nothing when neither holds: that last case
      // is what sends prep down the classify pass.
      bakedClassification: classificationForPayload(
        load.report ?? undefined,
        options.bakedClassification,
        triangles,
      ),
      ...(load.isPreview ? { nativeProcessingMode: 'none' as const } : {}),
    });
    if (load.isPreview) {
      processed.nativePreview = {
        originalTriangleCount: load.originalTriangleCount,
        previewTriangleCount: triangles,
      };
    }
    return processed;
  }

  // Try streaming binary STL parser — avoids holding the entire file as ArrayBuffer
  const streamed = await loadStlBinaryStreaming(fileUrl);
  if (streamed) {
    console.log(`[${new Date().toISOString()}] [loadStlGeometry] Streaming parser succeeded, processing geometry.`);
    return processGeometry(streamed, options);
  }

  // Fall back to Three.js STLLoader (handles ASCII STL, edge cases, etc.)
  return new Promise((resolve, reject) => {
    const loader = new STLLoader();
    console.log(`[${new Date().toISOString()}] [loadStlGeometry] Starting STLLoader load for ${fileUrl}`);
    const startLoad = performance.now();

    loader.load(
      fileUrl,
      (bufferGeometry) => {
        console.log(`[${new Date().toISOString()}] [loadStlGeometry] STLLoader finished. Took ${(performance.now() - startLoad).toFixed(2)}ms`);
        processGeometry(weldExactGeometry(bufferGeometry), options).then(resolve).catch(reject);
      },
      undefined,
      (error) => {
        reject(error);
      }
    );
  });
}

/**
 * Parse a complete binary STL already in memory and prepare it for the scene.
 *
 * This is where a VOXL scene's embedded mesh arrives: the MESH chunk is the
 * original STL bytes, and `loadMeshGeometry` routes them here rather than to the
 * native file loaders. The mesh is kept as written; its display mesh, if it needs
 * one, is derived later like every other model's (`displayMesh.ts`).
 */
export async function loadStlGeometryFromBuffer(buffer: Uint8Array, options: ProcessGeometryOptions = {}): Promise<GeometryWithBounds> {
  // Native first when there is one: a single round trip parses, classifies and keeps
  // the bytes, where the renderer path parses in JS and then uploads the
  // mesh for the classifier. A VOXL model or a file out of a zip arrives as
  // bytes, so it never has a path for `mesh_load_resident` to use.
  const native = await loadNativeMeshBytes(buffer, wantsLoaderClassification(options));
  if (native) {
    const { core, load } = native;
    return processResidentMesh(core, load.bodies.map((body) => body.meshId), residentPrepSource(load), {
      ...options,
      bakedClassification: classificationForPayload(
        load.report ?? undefined,
        options.bakedClassification,
        residentTriangleCount(load),
      ),
    });
  }

  const loader = new STLLoader();
  const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  const geometry = weldExactGeometry(loader.parse(arrayBuffer));

  // No native decode here, so nothing produced a report to check the stored one
  // against — check it against what three parsed: the same rule the native paths
  // apply, because a boundary that does not address these triangles would slice them
  // at the wrong index. Dropping it just means the classify pass runs.
  const triangles = geometry.getIndex()!.count / 3;
  return processGeometry(geometry, {
    ...options,
    bakedClassification: classificationForPayload(undefined, options.bakedClassification, triangles),
  });
}

function collectMergedGeometryFromObject3d(root: THREE.Object3D, sourceLabel: '3MF' | 'OBJ'): THREE.BufferGeometry {
  root.updateMatrixWorld(true);

  const geometries: THREE.BufferGeometry[] = [];

  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (!(mesh.geometry instanceof THREE.BufferGeometry)) return;

    const cloned = mesh.geometry.clone();
    cloned.applyMatrix4(mesh.matrixWorld);
    geometries.push(weldExactGeometry(cloned));
  });

  if (geometries.length === 0) {
    throw new Error(`${sourceLabel} contains no mesh geometry.`);
  }

  if (geometries.length === 1) {
    return geometries[0];
  }

  const merged = mergeGeometries(geometries, false);
  geometries.forEach((g) => {
    if (g !== merged) {
      try {
        g.dispose();
      } catch {
        // ignore
      }
    }
  });

  if (!merged) {
    throw new Error(`Failed to merge ${sourceLabel} meshes.`);
  }

  return merged;
}

/**
 * Loads a 3MF file using the fast-3mf-loader (SAX parsing + WebWorkers).
 * Falls back to ThreeMFLoader if the fast loader fails or encounters
 * unsupported features (e.g. metallic display properties, print tickets).
 */
async function tryLoadFast3mf(fileUrl: string): Promise<THREE.Group | null> {
  try {
    const response = await fetch(fileUrl);
    const buffer = await response.arrayBuffer();
    // Its unzip worker swallows any error and never answers, so a file it cannot
    // open hangs the import instead of failing it. An empty one is the case seen.
    if (buffer.byteLength === 0) throw new Error('3MF file is empty.');

    const loader = new Fast3MFLoader();
    const data3mf = await loader.parse(buffer);
    const group = fast3mfBuilder(data3mf);

    if (group && group.type === 'Group' && group.children.length > 0) {
      return group;
    }
    return null;
  } catch (fastError) {
    console.warn('[load3mfGeometry] fast-3mf-loader failed; falling back to ThreeMFLoader.', fastError);
    void logToNativeFile('warn', `[load3mfGeometry] fast-3mf-loader failed; falling back to ThreeMFLoader: ${String(fastError)}`);
    return null;
  }
}

export async function load3mfGeometry(fileUrl: string, options?: ProcessGeometryOptions): Promise<GeometryWithBounds> {
  const native = await loadNativeMeshBodies(options?.filePath);
  if (native) {
    const { core, load } = native;
    return processResidentMesh(core, load.bodies.map((body) => body.meshId), residentPrepSource(load), options);
  }

  // Try the fast SAX/worker-based loader first for large archives
  const fastGroup = await tryLoadFast3mf(fileUrl);
  if (fastGroup) {
    console.log(`[${new Date().toISOString()}] [load3mfGeometry] fast-3mf-loader succeeded, processing geometry.`);
    try {
      const mergedGeometry = collectMergedGeometryFromObject3d(fastGroup, '3MF');
      return await processGeometry(mergedGeometry, options);
    } catch (error) {
      console.warn('[load3mfGeometry] fast-3mf-loader geometry processing failed; falling back to ThreeMFLoader.', error);
      void logToNativeFile('warn', `[load3mfGeometry] fast-3mf-loader geometry processing failed; falling back to ThreeMFLoader: ${String(error)}`);
    }
  }

  // Fall back to the original ThreeMFLoader
  return new Promise((resolve, reject) => {
    const loader = new ThreeMFLoader();
    console.log(`[${new Date().toISOString()}] [load3mfGeometry] Starting ThreeMFLoader load for ${fileUrl}`);
    const startLoad = performance.now();

    loader.load(
      fileUrl,
      (object) => {
        console.log(`[${new Date().toISOString()}] [load3mfGeometry] ThreeMFLoader finished. Took ${(performance.now() - startLoad).toFixed(2)}ms`);

        try {
          const mergedGeometry = collectMergedGeometryFromObject3d(object, '3MF');
          void processGeometry(mergedGeometry, options)
            .then(resolve)
            .catch(reject);
        } catch (error) {
          reject(error);
        }
      },
      undefined,
      (error) => {
        reject(error);
      }
    );
  });
}

/**
 * Collects individual geometries from a 3MF scene group, preserving each
 * mesh's world transform. Returns one geometry per mesh child — used for
 * multi-body 3MF import where each body becomes a separate model.
 */
function collectIndividualGeometriesFromObject3d(root: THREE.Object3D): THREE.BufferGeometry[] {
  root.updateMatrixWorld(true);

  const geometries: THREE.BufferGeometry[] = [];

  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (!(mesh.geometry instanceof THREE.BufferGeometry)) return;

    const cloned = mesh.geometry.clone();
    cloned.applyMatrix4(mesh.matrixWorld);
    geometries.push(weldExactGeometry(cloned));
  });

  return geometries;
}

/**
 * Loads a 3MF file and returns individual geometries for each mesh body,
 * processing each one independently (centering, auto-lift etc.) like loading
 * separate files. Used for multi-body 3MF import where each body becomes a
 * separate `LoadedModel` with auto-grouping.
 *
 * Returns an array of `GeometryWithBounds` — one per mesh found in the 3MF.
 * If the file contains a single mesh, returns a single-element array.
 */
export async function load3mfGeometryMulti(fileUrl: string, options?: ProcessGeometryOptions): Promise<GeometryWithBounds[]> {
  // Try the fast SAX/worker-based loader first for large archives
  const fastGroup = await tryLoadFast3mf(fileUrl);
  if (fastGroup) {
    console.log(`[${new Date().toISOString()}] [load3mfGeometryMulti] fast-3mf-loader succeeded, processing individual geometries.`);
    try {
      const individualGeometries = collectIndividualGeometriesFromObject3d(fastGroup);
      if (individualGeometries.length === 0) {
        throw new Error('3MF contains no mesh geometry.');
      }
      const results: GeometryWithBounds[] = [];
      for (const geom of individualGeometries) {
        results.push(await processGeometry(geom, options));
      }
      return results;
    } catch (error) {
      console.warn('[load3mfGeometryMulti] fast-3mf-loader geometry processing failed; falling back to ThreeMFLoader.', error);
      void logToNativeFile('warn', `[load3mfGeometryMulti] fast-3mf-loader geometry processing failed; falling back to ThreeMFLoader: ${String(error)}`);
    }
  }

  // Fall back to the original ThreeMFLoader
  return new Promise((resolve, reject) => {
    const loader = new ThreeMFLoader();
    console.log(`[${new Date().toISOString()}] [load3mfGeometryMulti] Starting ThreeMFLoader load for ${fileUrl}`);
    const startLoad = performance.now();

    loader.load(
      fileUrl,
      async (object) => {
        console.log(`[${new Date().toISOString()}] [load3mfGeometryMulti] ThreeMFLoader finished. Took ${(performance.now() - startLoad).toFixed(2)}ms`);

        try {
          const individualGeometries = collectIndividualGeometriesFromObject3d(object);
          if (individualGeometries.length === 0) {
            reject(new Error('3MF contains no mesh geometry.'));
            return;
          }
          const results: GeometryWithBounds[] = [];
          for (const geom of individualGeometries) {
            results.push(await processGeometry(geom, options));
          }
          resolve(results);
        } catch (error) {
          reject(error);
        }
      },
      undefined,
      (error) => {
        reject(error);
      }
    );
  });
}

/**
 * Loads a 3MF file and returns both a single merged geometry (all bodies
 * combined, preserving their relative positions) and individually-processed
 * body geometries for instant splitting.
 *
 * The merged result is used for the initial single-model import. The
 * `splitBodies` array stores each body independently centered (as if
 * imported separately) so "Split to Bodies" is instantaneous.
 */
export async function load3mfGeometryMergedWithSplitData(
  fileUrl: string,
  options?: ProcessGeometryOptions,
): Promise<{ merged: GeometryWithBounds; splitBodies: GeometryWithBounds[] }> {
  /**
   * Processes each 3MF body so it lands in the *merged model's* local space, which
   * is what lets the scene draw a body on its own (its own resin colour) without
   * splitting the model. `processGeometry(..., { center: false })` keeps the raw
   * coordinates; the merged model was normalised by its own prep, so the same
   * translation is applied to every body.
   *
   * The bodies still work with "Split to Bodies": that math derives each part's
   * transform from its own bbox, which this shift moves with it.
   */
  const processBodiesInModelSpace = async (
    bodies: THREE.BufferGeometry[],
    mergedGeometry: GeometryWithBounds,
    rawMerged: THREE.BufferGeometry,
  ): Promise<GeometryWithBounds[]> => {
    // With one body the merged geometry *is* that body, and the split result is
    // discarded by the caller. Re-processing it would run prep (and the AO bake)
    // a second time on the same geometry.
    if (bodies.length <= 1) return [];

    if (!rawMerged.boundingBox) rawMerged.computeBoundingBox();
    const rawBox = rawMerged.boundingBox;
    const offset = rawBox
      ? mergedGeometry.bbox.min.clone().sub(rawBox.min)
      : new THREE.Vector3();

    const result: GeometryWithBounds[] = [];
    for (const body of bodies) {
      const local = body.clone();
      local.translate(offset.x, offset.y, offset.z);
      result.push(await processGeometry(local, { ...options, center: false }));
    }
    return result;
  };

  const native = await loadNativeMeshBodies(options?.filePath);
  if (native) {
    const { core, load } = native;
    const bodyIds = load.bodies.map((body) => body.meshId);
    if (bodyIds.length === 1) {
      return { merged: await processResidentMesh(core, bodyIds, residentPrepSource(load), options), splitBodies: [] };
    }
    // The bodies stay resident until each is placed in the merged model's space, as
    // `processBodiesInModelSpace` does for the renderer's bodies.
    const unplaced = new Set(bodyIds);
    try {
      const mergedId = await concatResident(core, bodyIds);
      let rawMin: [number, number, number];
      try {
        ({ min: rawMin } = await core.invoke<{ min: [number, number, number]; max: [number, number, number] }>(
          'mesh_store_bbox',
          { meshId: mergedId },
        ));
      } catch (error) {
        dropResident(core, [mergedId]);
        throw error;
      }
      const merged = await processResidentMesh(core, [mergedId], residentPrepSource(load), options);
      const offset = merged.bbox.min.clone().sub(new THREE.Vector3(...rawMin));
      const matrix = new THREE.Matrix4().makeTranslation(offset.x, offset.y, offset.z).elements;
      const splitBodies: GeometryWithBounds[] = [];
      for (const body of load.bodies) {
        const placed = await core.invoke<{ meshId: string }>('mesh_store_transform', {
          meshId: body.meshId,
          pre: null,
          matrix,
          post: null,
          mode: 'oneRounding',
          swapWhenMirrored: false,
        });
        unplaced.delete(body.meshId);
        if (placed.meshId !== body.meshId) dropResident(core, [body.meshId]);
        splitBodies.push(await processResidentMesh(
          core,
          [placed.meshId],
          { repairedFloats: 0, totalVertices: body.vertexCount, triangleCount: body.triangleCount },
          { ...options, center: false },
        ));
      }
      return { merged, splitBodies };
    } finally {
      if (unplaced.size > 0) dropResident(core, [...unplaced]);
    }
  }

  // Get raw individual geometries with their world transforms applied
  const getRawGeometries = async (group: THREE.Group): Promise<THREE.BufferGeometry[]> => {
    group.updateMatrixWorld(true);
    const geoms: THREE.BufferGeometry[] = [];
    group.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (!(mesh.geometry instanceof THREE.BufferGeometry)) return;
      const cloned = mesh.geometry.clone();
      cloned.applyMatrix4(mesh.matrixWorld);
      geoms.push(weldExactGeometry(cloned));
    });
    return geoms;
  };

  // Try fast loader first
  const fastGroup = await tryLoadFast3mf(fileUrl);
  if (fastGroup) {
    console.log(`[${new Date().toISOString()}] [load3mfGeometryMerged] fast-3mf-loader succeeded.`);
    try {
      const rawGeoms = await getRawGeometries(fastGroup);
      if (rawGeoms.length === 0) throw new Error('3MF contains no mesh geometry.');

      // Merge raw geometries (preserving relative positions) → single model
      const mergedBuf = rawGeoms.length === 1
        ? rawGeoms[0]
        : mergeGeometries(rawGeoms, false);
      if (!mergedBuf) throw new Error('Failed to merge 3MF bodies.');
      const merged = await processGeometry(mergedBuf, options);
      const splitBodies = await processBodiesInModelSpace(rawGeoms, merged, mergedBuf);

      return { merged, splitBodies };
    } catch (error) {
      console.warn('[load3mfGeometryMerged] fast-3mf-loader failed; falling back to ThreeMFLoader.', error);
      void logToNativeFile('warn', `[load3mfGeometryMerged] fast-3mf-loader failed; falling back to ThreeMFLoader: ${String(error)}`);
    }
  }

  // Fall back to ThreeMFLoader
  return new Promise((resolve, reject) => {
    const loader = new ThreeMFLoader();
    console.log(`[${new Date().toISOString()}] [load3mfGeometryMerged] ThreeMFLoader fallback for ${fileUrl}`);

    loader.load(
      fileUrl,
      async (object) => {
        try {
          const rawGeoms = await getRawGeometries(object);
          if (rawGeoms.length === 0) {
            reject(new Error('3MF contains no mesh geometry.'));
            return;
          }

          const mergedBuf = rawGeoms.length === 1
            ? rawGeoms[0]
            : mergeGeometries(rawGeoms, false);
          if (!mergedBuf) {
            reject(new Error('Failed to merge 3MF bodies.'));
            return;
          }
          const merged = await processGeometry(mergedBuf, options);
          const splitBodies = await processBodiesInModelSpace(rawGeoms, merged, mergedBuf);

          resolve({ merged, splitBodies });
        } catch (error) {
          reject(error);
        }
      },
      undefined,
      reject,
    );
  });
}

export async function loadObjGeometry(fileUrl: string, options?: ProcessGeometryOptions): Promise<GeometryWithBounds> {
  const native = await loadNativeMeshBodies(options?.filePath);
  if (native) {
    const { core, load } = native;
    return processResidentMesh(core, load.bodies.map((body) => body.meshId), residentPrepSource(load), options);
  }

  return new Promise((resolve, reject) => {
    const loader = new OBJLoader();
    console.log(`[${new Date().toISOString()}] [loadObjGeometry] OBJLoader load for ${fileUrl}`);
    const startLoad = performance.now();

    loader.load(
      fileUrl,
      (object) => {
        console.log(`[${new Date().toISOString()}] [loadObjGeometry] OBJLoader finished. Took ${(performance.now() - startLoad).toFixed(2)}ms`);

        try {
          const mergedGeometry = collectMergedGeometryFromObject3d(object, 'OBJ');
          void processGeometry(mergedGeometry, options)
            .then(resolve)
            .catch(reject);
        } catch (error) {
          reject(error);
        }
      },
      undefined,
      (error) => {
        reject(error);
      }
    );
  });
}

/** The Tauri core a STEP load needs: a B-rep cannot be drawn without the native CAD readers. */
async function stepCore(): Promise<TauriCoreModule> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('STEP import needs the desktop app. Export STL or 3MF to import it here.');
  }
  return core;
}

/** Prepares a native STEP load's resident bodies as one model; a file with none is refused. */
function processStepLoad(
  core: TauriCoreModule,
  load: ResidentLoadResult,
  options?: ProcessGeometryOptions,
): Promise<GeometryWithBounds> {
  if (load.bodies.length === 0) {
    throw new Error('STEP: the file has no solid bodies.');
  }
  return processResidentMesh(core, load.bodies.map((body) => body.meshId), residentPrepSource(load), options);
}

/**
 * Load a STEP file through the native tessellator. There is no renderer
 * fallback, so a refusal (or the web build, which has no native side)
 * surfaces as an error naming the reason.
 */
export async function loadStepGeometry(fileUrl: string, options?: ProcessGeometryOptions): Promise<GeometryWithBounds> {
  const core = await stepCore();
  const filePath = options?.filePath;
  const load = filePath
    ? await loadResidentMesh(core, { kind: 'path', path: filePath }, false, options?.stepTolerance)
    : await loadResidentMeshBytes(
      core,
      new Uint8Array(await (await fetch(fileUrl)).arrayBuffer()),
      false,
      options?.stepTolerance,
    );
  return processStepLoad(core, load, options);
}

export async function loadMeshGeometry(fileUrlOrBuffer: string | Uint8Array, fileName?: string, options?: ProcessGeometryOptions): Promise<GeometryWithBounds> {
  const lowerName = (fileName ?? '').trim().toLowerCase();
  const isStep = lowerName.endsWith('.step') || lowerName.endsWith('.stp');
  // A STEP is CAD geometry: nothing in it is a support section, so neither the
  // classifier nor the repair it gates runs on it.
  const stepOptions = isStep ? { ...options, skipClassification: true } : options;
  const opts = stepOptions?.skipClassification ? { ...stepOptions, nativeProcessingMode: 'none' as const } : stepOptions;

  if (fileUrlOrBuffer instanceof Uint8Array) {
    if (isStep) {
      const core = await stepCore();
      return processStepLoad(core, await loadResidentMeshBytes(core, fileUrlOrBuffer, false, opts?.stepTolerance), opts);
    }
    return loadStlGeometryFromBuffer(fileUrlOrBuffer, opts);
  }

  const fileUrl = fileUrlOrBuffer;
  const ext = lowerName;
  if (ext.endsWith('.3mf')) {
    return load3mfGeometry(fileUrl, opts);
  }
  if (ext.endsWith('.obj')) {
    return loadObjGeometry(fileUrl, opts);
  }
  if (isStep) {
    return loadStepGeometry(fileUrl, opts);
  }
  return loadStlGeometry(fileUrl, opts);
}
