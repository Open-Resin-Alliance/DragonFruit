import { isTauriRuntime } from '@/utils/tauriRuntime';
import { clampSliceJobNumber } from '../sliceJobLimits';
import { clampSupportHaloNumber, SUPPORT_HALO_DEFAULTS, type SupportHaloProfile, type SupportHaloScope } from '../supportHalo';
import { beginNativeUpload, dropNativeMeshes } from '@/utils/nativeMeshStore';
import { loadTauriCore as loadMeshStoreCore } from '@/utils/tauriMeshBridge';

type TauriCoreModule = {
  invoke: <T>(cmd: string, args?: Record<string, unknown> | ArrayBuffer | Uint8Array, options?: { headers: HeadersInit }) => Promise<T>;
};

type TauriEventModule = {
  listen: <T>(event: string, handler: (event: { payload: T }) => void) => Promise<() => void>;
};

export type AntiAliasingLevel = 'Off' | `${number}x`;

export type NativeSolidSliceJobEnvelope = {
  outputFormat: string;
  formatVersion?: string | null;
  outputPath?: string | null;
  sourceWidthPx: number;
  sourceHeightPx: number;
  widthPx: number;
  heightPx: number;
  xPackingMode: 'none' | 'rgb8_div3' | 'gray3_div2';
  pngCompressionStrategy: 'fastest' | 'balanced' | 'smallest' | 'optimal';
  antiAliasingLevel: AntiAliasingLevel;
  antiAliasingMode: 'Blur' | '3DAA' | 'Vertical2' | 'Coverage';
  blurBrushRadiusPx: number;
  blurBrushKernel?: 'box' | 'gaussian';
  blurBrushSigma?: number;
  blurBrushSigmaX?: number;
  blurBrushSigmaY?: number;
  zBlurRadiusLayers?: number;
  zBlurKernel?: 'box' | 'gaussian';
  zBlurSigma?: number;
  aaOnSupports: boolean;
  aaPreserveMaterialBoundaries?: boolean;
  minimumAaAlphaPercent: number;
  mirrorX: boolean;
  mirrorY: boolean;
  zBlendLookBack?: number;
  zBlendMinimumAlphaPercent?: number;
  zBlendMaxAlphaPercent?: number;
  zBlendCustomLut?: number[];
  zaaKernel?: 'perturb';
  zaaPattern?: 'uniform' | 'halton' | 'base2';
  zaaDuplicateZ?: boolean;
  modelTriangleCount: number;
  /** Resin tanks this job prints; `1` on a single-material printer. */
  tankCount?: number;
  /** Tank per triangle, aligned with `trianglesXYZ`. */
  triangleTankIndex?: Uint32Array | number[];
  supportHaloEnabled?: boolean;
  supportHaloRadiusMm?: number;
  supportHaloInverseScalePercent?: number;
  supportHaloMaxIntensityPercent?: number;
  supportHaloProfile?: SupportHaloProfile;
  supportHaloScope?: SupportHaloScope;
  supportHaloMaxTipDiameterMm?: number;
  containerCompressionLevel?: number;
  buildWidthMm: number;
  buildDepthMm: number;
  layerHeightMm: number;
  totalLayers: number;
  exportThumbnailPngBase64?: string | null;
  trianglesXYZ: Float32Array;
  meshEncoding?: 'raw_f32' | 'quantized_u16';
  meshQuantization?: {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  } | null;
  metadataJson: string;
  ditherEnabled?: boolean;
  ditherBitDepth?: number;
  ditherDeviceGamma?: number;
};

/** Metadata-only payload for the binary mesh staging path (no inline triangles). */
type NativeSolidSliceMetadataPayload = {
  output_format: string;
  format_version?: string | null;
  output_path?: string | null;
  source_width_px: number;
  source_height_px: number;
  width_px: number;
  height_px: number;
  x_packing_mode: 'none' | 'rgb8_div3' | 'gray3_div2';
  png_compression_strategy: 'fastest' | 'balanced' | 'smallest' | 'optimal';
  anti_aliasing_level: AntiAliasingLevel;
  anti_aliasing_mode: 'Blur' | '3DAA' | 'Vertical2' | 'Coverage';
  blur_brush_radius_px: number;
  blur_brush_kernel: 'box' | 'gaussian';
  blur_brush_sigma_x: number;
  blur_brush_sigma_y: number;
  z_blur_radius_layers: number;
  z_blur_kernel: 'box' | 'gaussian';
  z_blur_sigma: number;
  aa_on_supports: boolean;
  aa_preserve_material_boundaries?: boolean;
  minimum_aa_alpha_percent: number;
  mirror_x: boolean;
  mirror_y: boolean;
  z_blend_look_back?: number;
  z_blend_minimum_alpha_percent?: number;
  z_blend_max_alpha_percent?: number;
  z_blend_custom_lut?: number[];
  zaa_kernel?: 'perturb';
  zaa_pattern?: 'uniform' | 'halton' | 'base2';
  zaa_duplicate_z?: boolean;
  model_triangle_count: number;
  /** Present only for a multi-tank job; absent keeps a single-material payload byte-identical. */
  tank_count?: number;
  triangle_tank_index?: number[];
  support_halo_enabled: boolean;
  support_halo_radius_mm: number;
  support_halo_inverse_scale_percent: number;
  support_halo_max_intensity_percent: number;
  support_halo_profile: SupportHaloProfile;
  support_halo_scope: SupportHaloScope;
  support_halo_max_tip_diameter_mm: number;
  container_compression_level: number;
  build_width_mm: number;
  build_depth_mm: number;
  layer_height_mm: number;
  total_layers: number;
  export_thumbnail_png_base64?: string | null;
  mesh_encoding?: 'raw_f32' | 'quantized_u16';
  mesh_quantization?: {
    min_x: number;
    min_y: number;
    min_z: number;
    max_x: number;
    max_y: number;
    max_z: number;
  } | null;
  metadata_json: string;
  dither_enabled?: boolean;
  dither_bit_depth?: number | null;
  dither_device_gamma?: number;
};

type SliceProgressEvent = {
  done: number;
  total: number;
  phase?: string;
};

let tauriCorePromise: Promise<TauriCoreModule | null> | null = null;
let tauriEventPromise: Promise<TauriEventModule | null> | null = null;

function createAbortError(message = 'Slicing canceled by user.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }

  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

async function loadTauriCore(): Promise<TauriCoreModule | null> {
  if (!isTauriRuntime()) return null;
  if (!tauriCorePromise) {
    tauriCorePromise = import('@tauri-apps/api/core')
      .then((mod) => ({ invoke: mod.invoke }))
      .catch(() => null);
  }

  return tauriCorePromise;
}

async function loadTauriEvent(): Promise<TauriEventModule | null> {
  if (!isTauriRuntime()) return null;
  if (!tauriEventPromise) {
    tauriEventPromise = import('@tauri-apps/api/event')
      .then((mod) => ({ listen: mod.listen }))
      .catch(() => null);
  }

  return tauriEventPromise;
}

/**
 * Build the snake_case payload the Rust `SliceJobMetadata` command deserializes.
 *
 * Exported for the crossing contract test: this mapper, not the type above, is
 * what decides which fields actually reach the engine. A field can be declared
 * on both sides and still be dropped here.
 */
export function toNativeMetadataPayload(job: NativeSolidSliceJobEnvelope): NativeSolidSliceMetadataPayload {
  return {
    output_format: job.outputFormat,
    format_version: job.formatVersion ?? null,
    output_path: job.outputPath?.trim() || null,
    source_width_px: job.sourceWidthPx,
    source_height_px: job.sourceHeightPx,
    width_px: job.widthPx,
    height_px: job.heightPx,
    x_packing_mode: job.xPackingMode,
    png_compression_strategy: job.pngCompressionStrategy,
    anti_aliasing_level: job.antiAliasingLevel,
    anti_aliasing_mode: job.antiAliasingMode,
    blur_brush_radius_px: clampSliceJobNumber('blurBrushRadiusPx', job.blurBrushRadiusPx),
    blur_brush_kernel: job.blurBrushKernel ?? 'gaussian',
    blur_brush_sigma_x: clampSliceJobNumber('blurBrushSigmaX', job.blurBrushSigmaX ?? job.blurBrushSigma),
    blur_brush_sigma_y: clampSliceJobNumber('blurBrushSigmaY', job.blurBrushSigmaY ?? job.blurBrushSigma),
    z_blur_radius_layers: clampSliceJobNumber('zBlurRadiusLayers', job.zBlurRadiusLayers),
    z_blur_kernel: job.zBlurKernel ?? 'box',
    z_blur_sigma: clampSliceJobNumber('zBlurSigma', job.zBlurSigma),
    aa_on_supports: job.aaOnSupports,
    minimum_aa_alpha_percent: clampSliceJobNumber('minimumAaAlphaPercent', job.minimumAaAlphaPercent),
    mirror_x: job.mirrorX,
    mirror_y: job.mirrorY,
    z_blend_look_back: clampSliceJobNumber('zBlendLookBack', job.zBlendLookBack),
    z_blend_minimum_alpha_percent: clampSliceJobNumber('zBlendMinimumAlphaPercent', job.zBlendMinimumAlphaPercent),
    z_blend_max_alpha_percent: clampSliceJobNumber('zBlendMaxAlphaPercent', job.zBlendMaxAlphaPercent),
    z_blend_custom_lut: job.zBlendCustomLut,
    zaa_kernel: job.zaaKernel,
    zaa_pattern: job.zaaPattern,
    zaa_duplicate_z: job.zaaDuplicateZ,
    model_triangle_count: clampSliceJobNumber('modelTriangleCount', job.modelTriangleCount),
    ...((job.tankCount ?? 1) > 1
      ? {
        tank_count: job.tankCount,
        triangle_tank_index: job.triangleTankIndex ? Array.from(job.triangleTankIndex) : [],
        aa_preserve_material_boundaries: job.aaPreserveMaterialBoundaries ?? true,
      }
      : {}),
    support_halo_enabled: job.supportHaloEnabled ?? false,
    support_halo_radius_mm: clampSupportHaloNumber('supportHaloRadiusMm', job.supportHaloRadiusMm),
    support_halo_inverse_scale_percent: clampSupportHaloNumber('supportHaloInverseScalePercent', job.supportHaloInverseScalePercent),
    support_halo_max_intensity_percent: clampSupportHaloNumber('supportHaloMaxIntensityPercent', job.supportHaloMaxIntensityPercent),
    support_halo_profile: job.supportHaloProfile ?? SUPPORT_HALO_DEFAULTS.supportHaloProfile,
    support_halo_scope: job.supportHaloScope ?? SUPPORT_HALO_DEFAULTS.supportHaloScope,
    support_halo_max_tip_diameter_mm: clampSupportHaloNumber('supportHaloMaxTipDiameterMm', job.supportHaloMaxTipDiameterMm),
    container_compression_level: clampSliceJobNumber('containerCompressionLevel', job.containerCompressionLevel),
    build_width_mm: job.buildWidthMm,
    build_depth_mm: job.buildDepthMm,
    layer_height_mm: job.layerHeightMm,
    total_layers: job.totalLayers,
    export_thumbnail_png_base64: job.exportThumbnailPngBase64 ?? null,
    mesh_encoding: job.meshEncoding ?? 'raw_f32',
    mesh_quantization: job.meshQuantization
      ? {
          min_x: job.meshQuantization.minX,
          min_y: job.meshQuantization.minY,
          min_z: job.meshQuantization.minZ,
          max_x: job.meshQuantization.maxX,
          max_y: job.meshQuantization.maxY,
          max_z: job.meshQuantization.maxZ,
        }
      : null,
    metadata_json: job.metadataJson,
    dither_enabled: job.ditherEnabled ?? false,
    dither_bit_depth: job.ditherBitDepth ?? null,
    dither_device_gamma: job.ditherDeviceGamma ?? 3.0,
  };
}

export async function isNativeSlicerAvailable(): Promise<boolean> {
  const core = await loadTauriCore();
  return Boolean(core);
}

export async function getSlicerEngineVersion(): Promise<string | null> {
  const core = await loadTauriCore();
  if (!core) return null;
  return core.invoke<string>('get_slicer_engine_version');
}

export type SlicerProgressCallback = (done: number, total: number, phase: string) => void;

/** How the slice took its mesh out of the native mesh store. */
export type NativeSliceMeshInput = {
  bytes: number;
  /** Another holder still shared the bytes, so the slice had to copy them. */
  takeCopied: boolean;
  takeNs: number;
};

export type NativeSliceTempPathArtifact = {
  tempPath: string;
  byteLen: number;
  perf: NativeSlicerPerfMetrics | null;
  runtime: NativeSlicerRuntimeMetrics | null;
  meshInput: NativeSliceMeshInput | null;
  bridge: NativeSlicerBridgeMetrics;
};

type NativeSliceTempPathResult = {
  tempPath: string;
  byteLen: number;
  perf?: NativeSlicerPerfMetrics | null;
  runtime?: NativeSlicerRuntimeMetrics | null;
  meshInput?: NativeSliceMeshInput | null;
};

export type NativeOpenDialogCategory = 'mesh' | 'scene' | 'bundle';

export type NativeSaveDialogFilter = {
  name: string;
  extensions: string[];
};

export type NativePickedOpenFile = {
  path: string;
  name: string;
};

export type NativeSlicerBridgeMetrics = {
  payloadBuildMs: number;
  invokeRoundTripMs: number;
  bridgeTotalMs: number;
  payloadChars: number;
  triangleFloatCount: number;
  /** Raw binary mesh size in bytes (Float32Array.byteLength). */
  meshBytesLen: number;
  /** Time to stage mesh binary via IPC (ms). */
  stageMeshMs: number;
};

export type NativeSlicerPerfMetrics = {
  totalNs: number;
  indexBuildNs: number;
  renderWallNs: number;
  renderNs: number;
  pngEncodeNs: number;
  archiveEncodeNs: number;
  zBlendBackwardNs: number;
  zBlendForwardNs: number;
  crossBlendNs: number;
  crossBlendTouchedPixels: number;
  crossBlendContributingLayers: number;
  postBlurNs: number;
  supportMergeNs: number;
  layers: number;
};

export type NativeSlicerRuntimeMetrics = {
  poolThreads: number;
  maxConcurrent: number;
  queueBuffer: number;
  daaPostThreads?: number;
  daaPostBufferDepth?: number;
  buildProfile?: 'debug' | 'release' | string;
  artifactDir?: string;
  metadataParseNs?: number;
  meshDecodeNs?: number;
  artifactMetadataNs?: number;
  wrapperTotalNs?: number;
  wrapperOverheadNs?: number;
};
/**
 * Invoke the native slicer and keep the encoded artifact on disk,
 * returning temp file metadata instead of the full byte buffer.
 *
 * The mesh is already in the native mesh store under `meshId` (the orchestrator puts or
 * uploads it); the slice takes that entry, so the id is spent once this is called. Only the
 * job's metadata travels as JSON. An abort cancels this run alone, by its own token.
 */
export async function sliceSolidAndEncodeWithNativeSlicerToTempPath(
  job: NativeSolidSliceJobEnvelope,
  meshId: string,
  abortSignal?: AbortSignal,
  onProgress?: SlicerProgressCallback,
): Promise<NativeSliceTempPathArtifact> {
  const bridgeStart = performance.now();
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native slicer is only available in DragonFruit Desktop (Tauri runtime).');
  }

  if (abortSignal?.aborted) {
    throw createAbortError();
  }

  const eventModule = await loadTauriEvent();
  let unlistenProgress: (() => void) | null = null;

  if (eventModule && onProgress) {
    unlistenProgress = await eventModule.listen<SliceProgressEvent>(
      'slicer://progress',
      (event) => {
        onProgress(event.payload.done, event.payload.total, event.payload.phase ?? 'Slicing');
      },
    );
  }

  const triangleFloatCount = job.trianglesXYZ.length;

  const cleanup = () => {
    if (unlistenProgress) {
      unlistenProgress();
      unlistenProgress = null;
    }
  };

  try {
    // --- Step 1: Compute Payload Stats ---
    const payloadBuildStart = performance.now();
    const metadataJson = JSON.stringify(toNativeMetadataPayload(job));

    const meshBytesLen = job.trianglesXYZ.byteLength;
    const stageMeshMs = 0; // Handled concurrently by Orchestrator now!

    // Release the JS-side empty array 
    job.trianglesXYZ = new Float32Array(0);

    const payloadBuildMs = performance.now() - payloadBuildStart;

    if (abortSignal?.aborted) {
      cleanup();
      throw createAbortError();
    }

    // --- Step 2: Send tiny metadata JSON to kick off slicing ---

    if (abortSignal?.aborted) {
      cleanup();
      throw createAbortError();
    }

    let settled = false;
    const cancelToken = crypto.randomUUID();
    const invokeStart = performance.now();
    const resultPromise = core.invoke<NativeSliceTempPathResult>('slice_solid_native_to_temp_path', {
      jobJson: metadataJson,
      meshId,
      cancelToken,
    });

    const buildResult = (result: NativeSliceTempPathResult): NativeSliceTempPathArtifact => ({
      tempPath: result.tempPath,
      byteLen: Number.isFinite(result.byteLen) ? result.byteLen : 0,
      perf: result.perf ?? null,
      runtime: result.runtime ?? null,
      meshInput: result.meshInput ?? null,
      bridge: {
        payloadBuildMs,
        invokeRoundTripMs: performance.now() - invokeStart,
        bridgeTotalMs: performance.now() - bridgeStart,
        payloadChars: metadataJson.length,
        triangleFloatCount,
        meshBytesLen,
        stageMeshMs,
      },
    });

    if (!abortSignal) {
      const result = await resultPromise;
      cleanup();
      return buildResult(result);
    }

    const result = await new Promise<NativeSliceTempPathResult>((resolve, reject) => {
      const handleAbort = () => {
        if (settled) return;
        settled = true;
        core.invoke('cancel_slicing', { cancelToken }).catch(() => {});
        reject(createAbortError());
      };

      abortSignal.addEventListener('abort', handleAbort, { once: true });

      resultPromise
        .then((res) => {
          if (settled) return;
          settled = true;
          abortSignal.removeEventListener('abort', handleAbort);
          resolve(res);
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          abortSignal.removeEventListener('abort', handleAbort);
          if (typeof err === 'string' && err.includes('cancelled')) {
            reject(createAbortError());
          } else {
            reject(err);
          }
        });
    });

    cleanup();
    return buildResult(result);
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function savePrintArtifactWithNativeDialog(
  bytes: Uint8Array,
  defaultFilename: string,
): Promise<string> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native save dialog is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const path = await core.invoke<string>('save_print_file', {
    args: {
      defaultFilename,
      bytes: Uint8Array.from(bytes),
    },
  });

  return path;
}

export async function savePrintArtifactPathWithNativeDialog(
  sourcePath: string,
  defaultFilename: string,
): Promise<string> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native save dialog is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const path = await core.invoke<string>('save_print_file_from_path', {
    args: {
      defaultFilename,
      sourcePath,
    },
  });

  return path;
}

export async function pickSavePathWithNativeDialog(defaultFilename: string): Promise<string> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native save dialog is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return core.invoke<string>('pick_save_path', {
    args: {
      defaultFilename,
    },
  });
}

export async function pickSavePathWithNativeDialogOptions(
  defaultFilename: string,
  options?: {
    filters?: NativeSaveDialogFilter[];
  },
): Promise<string> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native save dialog is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return core.invoke<string>('pick_save_path', {
    args: {
      defaultFilename,
      filters: options?.filters,
    },
  });
}

export async function pickDirectoryWithNativeDialog(currentPath?: string): Promise<string> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native folder picker is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return core.invoke<string>('local_backup_pick_directory', {
    currentPath: currentPath?.trim() || undefined,
  });
}

export async function pickOpenFilesWithNativeDialog(
  category: NativeOpenDialogCategory,
  multiple = false,
  sceneExtensions?: string[],
): Promise<NativePickedOpenFile[]> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native open dialog is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return core.invoke<NativePickedOpenFile[]>('pick_open_files', {
    args: {
      category,
      multiple,
      ...(sceneExtensions !== undefined ? { sceneExtensions } : {}),
    },
  });
}

/**
 * The IPC layer hands back an `ArrayBuffer` over the custom protocol, but its
 * `postMessage` fallback — taken when that protocol fails — returns a view or a
 * plain number array. Normalise so a caller reads the payload one way.
 */
function toPayloadBytes(payload: ArrayBuffer | ArrayBufferView | number[]): Uint8Array {
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  return Uint8Array.from(payload);
}

/**
 * Parse a mesh file of any supported format on the native side and return the
 * `DFMX` payload: a 32-byte header, a body table, then positions and corner
 * normals as 9 `f32` per triangle for each body. The layout is specified in
 * `docs/dev/mesh-wire-formats.md`.
 *
 * The native loader reads the mesh as written and returns each triangle's own face
 * normal, so the geometry matches what every other import path sees. Desktop
 * only — throws outside the Tauri runtime.
 */
export async function loadMeshFileFromNativePath(
  filePath: string,
  classify?: boolean,
  stepTolerance?: { linearMm: number; angularRad: number },
): Promise<Uint8Array> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native mesh loading is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const payload = await core.invoke<ArrayBuffer | Uint8Array | number[]>('load_mesh_file', {
    filePath,
    ...(classify === undefined ? {} : { classify }),
    ...(stepTolerance
      ? { stepLinearMm: stepTolerance.linearMm, stepAngularRad: stepTolerance.angularRad }
      : {}),
  });
  return toPayloadBytes(payload);
}

/**
 * Parse a mesh's bytes with the native loader, for a source that has no on-disk
 * path: a VOXL's embedded mesh chunk, or a file expanded out of a zip. Returns
 * the same `DFMX` payload `loadMeshFileFromNativePath` does.
 *
 * The classify flag and the STEP quality ride in headers, because a raw-body
 * command cannot also take JSON arguments.
 */
export async function loadMeshBytes(
  bytes: Uint8Array,
  classify: boolean,
  stepTolerance?: { linearMm: number; angularRad: number },
): Promise<Uint8Array> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native mesh loading is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const payload = await core.invoke<ArrayBuffer | Uint8Array | number[]>('load_mesh_bytes', bytes, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-mesh-classify': classify ? '1' : '0',
      ...(stepTolerance
        ? {
          'x-mesh-step-linear': String(stepTolerance.linearMm),
          'x-mesh-step-angular': String(stepTolerance.angularRad),
        }
        : {}),
    },
  });
  return toPayloadBytes(payload);
}

export async function writeBytesToNativePath(
  destinationPath: string,
  bytes: Uint8Array,
): Promise<string> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native file writing is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return core.invoke<string>('write_bytes_to_path', {
    args: {
      destinationPath,
      bytes: Uint8Array.from(bytes),
    },
  });
}

/**
 * Minimal `invoke` surface the native write seam needs. Declared separately so
 * the write functions can be driven by a recorder in tests without mocking the
 * `@tauri-apps/api/core` module.
 */
export type NativeWriteInvoke = TauriCoreModule['invoke'];

/**
 * Keeps scene-file writes in the order they were asked for.
 *
 * Each chunked write has a file handle of its own (`file_write_open`), so two writes to two
 * files never touch each other and need no lock. Two atomic writes to the same scene file
 * (autosave and Ctrl+S) still race to the rename: whichever commits last wins, and that
 * could be the one that started first and holds the older scene. This promise chain makes
 * them commit in call order. The webview runs one JS thread, so every scene write funnels
 * through this module and a promise chain is a process-wide queue for them. A second writer
 * waits rather than failing, so no caller needs to learn to retry.
 *
 * It is a queue, not a fix for reentrancy: never call a queued function from inside another
 * queued function; compose at the `…Unlocked` layer instead.
 */
let nativeWriteQueue: Promise<unknown> = Promise.resolve();

export function runExclusiveNativeWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = nativeWriteQueue.then(task, task);
  // Keep the chain alive after a rejection so one failed write cannot wedge
  // every subsequent one.
  nativeWriteQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Opens `path` for a chunked write and returns a function that appends one chunk and one
 * that closes the file. The path is a JSON argument, so a non-ASCII path (`Tatsächliche
 * Dokumente`) arrives as it is; only the ASCII handle rides in the `x-file-write-handle`
 * header of each chunk.
 */
async function openNativeFile(invoke: NativeWriteInvoke, path: string) {
  const handle = await invoke<string>('file_write_open', { path });
  return {
    append: (chunk: Uint8Array) => invoke<number>('file_write_append', chunk, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-file-write-handle': handle,
      },
    }),
    // Always close, even after a failed chunk, so the OS handle is released at once
    // (Explorer thumbnail reads, and the rename of an atomic write).
    close: async () => {
      try {
        await invoke<number>('file_write_close', { handle });
      } catch (error) {
        console.warn('[nativeSlicerBridge] Failed closing a chunked write.', error);
      }
    },
  };
}

/**
 * Chunked write with an explicit `invoke`. Internal composition seam, exported for the
 * write-seam tests and for `writeFileAtomicUnlocked`.
 */
export async function writeChunkedUnlocked(
  invoke: NativeWriteInvoke,
  destinationPath: string,
  bytes: Uint8Array,
  chunkSize = 4 * 1024 * 1024,
): Promise<void> {
  const file = await openNativeFile(invoke, destinationPath);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
      await file.append(chunk);
      offset += chunk.length;
    }
  } finally {
    await file.close();
  }
}

/**
 * Writes `bytes` to `destinationPath` in chunks of `chunkSize` bytes (default 4 MB), so the
 * buffer never goes through JSON. Opening the file truncates it.
 *
 * **Not crash-safe on its own**: opening truncates the destination, so an interrupted write
 * leaves a truncated file. Callers writing a file the user would miss (scene files) must use
 * `writeFileAtomicToNativePath` instead. This raw form is for new-file exports.
 */
export async function writeChunkedToNativePath(
  destinationPath: string,
  bytes: Uint8Array,
  chunkSize = 4 * 1024 * 1024,
): Promise<void> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Chunked file writing is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return writeChunkedUnlocked(core.invoke, destinationPath, bytes, chunkSize);
}

/**
 * Crash-safe write with an explicit `invoke`, **without** the scene-write queue. Exported
 * for the write-seam tests.
 *
 * Write-to-temp → fsync → atomic rename. The destination is never opened for
 * write until the payload is complete on disk, so a crash, OOM-kill, or power
 * loss at any point leaves the previous good file exactly as it was.
 */
export async function writeFileAtomicUnlocked(
  invoke: NativeWriteInvoke,
  destinationPath: string,
  bytes: Uint8Array,
  chunkSize = 4 * 1024 * 1024,
): Promise<void> {
  const tempPath = await invoke<string>('scene_file_begin_atomic_write', {
    targetPath: destinationPath,
  });

  try {
    await writeChunkedUnlocked(invoke, tempPath, bytes, chunkSize);
  } catch (error) {
    // The destination has not been touched; clean up the staging file so a
    // failed save does not litter the user's project folder.
    try {
      await invoke<void>('scene_file_discard_atomic_temp', { tempPath });
    } catch (discardError) {
      console.warn('[nativeSlicerBridge] Failed discarding atomic-write staging file.', discardError);
    }
    throw error;
  }

  await invoke<void>('scene_file_commit_atomic', {
    tempPath,
    targetPath: destinationPath,
  });
}

/**
 * Streaming counterpart of {@link writeFileAtomicUnlocked} (Ph0.1 sub-phase E), **without**
 * the scene-write queue. Exported for the write-seam tests.
 *
 * `produce` is handed an `emit` function and calls it as many times as it likes;
 * emissions are re-chunked at `chunkSize` and appended in order to one open file,
 * so the caller never has to materialise the whole payload.
 *
 * The atomic contract is unchanged: temp → fsync → rename, destination untouched
 * until the payload is complete.
 */
export async function writeFileAtomicStreamedUnlocked(
  invoke: NativeWriteInvoke,
  destinationPath: string,
  produce: (emit: (bytes: Uint8Array) => Promise<void>) => Promise<void>,
  chunkSize = 4 * 1024 * 1024,
): Promise<number> {
  const tempPath = await invoke<string>('scene_file_begin_atomic_write', {
    targetPath: destinationPath,
  });

  let written = 0;
  try {
    const file = await openNativeFile(invoke, tempPath);
    try {
      await produce(async (bytes: Uint8Array) => {
        let local = 0;
        while (local < bytes.length) {
          const chunk = bytes.subarray(local, Math.min(local + chunkSize, bytes.length));
          await file.append(chunk);
          local += chunk.length;
          written += chunk.length;
        }
      });
    } finally {
      // The handle must be released before the commit renames the file.
      await file.close();
    }
  } catch (error) {
    try {
      await invoke<void>('scene_file_discard_atomic_temp', { tempPath });
    } catch (discardError) {
      console.warn('[nativeSlicerBridge] Failed discarding atomic-write staging file.', discardError);
    }
    throw error;
  }

  await invoke<void>('scene_file_commit_atomic', {
    tempPath,
    targetPath: destinationPath,
  });

  return written;
}

/**
 * Crash-safe streaming write. Same seam and same guarantees as
 * {@link writeFileAtomicToNativePath}; use it when the payload can be produced
 * incrementally, so no contiguous copy of the document ever exists.
 */
export async function writeFileAtomicStreamedToNativePath(
  destinationPath: string,
  produce: (emit: (bytes: Uint8Array) => Promise<void>) => Promise<void>,
  chunkSize = 4 * 1024 * 1024,
): Promise<number> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Atomic file writing is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return runExclusiveNativeWrite(() =>
    writeFileAtomicStreamedUnlocked(core.invoke, destinationPath, produce, chunkSize),
  );
}

/**
 * Crash-safe replacement for `writeChunkedToNativePath` on files the user would
 * miss if they were destroyed (scene files).
 *
 * This is the **shared seam**: both autosave and explicit save reach it through
 * `ExportManager.downloadFile`, so neither can regress to a truncate-first
 * overwrite without the other noticing.
 */
export async function writeFileAtomicToNativePath(
  destinationPath: string,
  bytes: Uint8Array,
  chunkSize = 4 * 1024 * 1024,
): Promise<void> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Atomic file writing is only available in DragonFruit Desktop (Tauri runtime).');
  }

  return runExclusiveNativeWrite(() =>
    writeFileAtomicUnlocked(core.invoke, destinationPath, bytes, chunkSize),
  );
}

/** Chunk size for uploading an export's soup to the native mesh store. */
const EXPORT_UPLOAD_CHUNK_BYTES = 64 * 1024 * 1024;

/**
 * Writes a triangle soup (9 × f32 LE per triangle: v0xyz, v1xyz, v2xyz) to a mesh file
 * (STL / 3MF) at `destPath`.
 *
 * The soup goes into the native mesh store as an upload, which costs the store's budget
 * nothing, and `export_mesh_file` takes it from there. For 3MF, Rust uses the `zip` crate
 * with DEFLATE compression: XML text compresses ~10–20×, so the output is compact (often
 * smaller than STL).
 *
 * @returns The destination path on success.
 */
export async function exportSoupToMeshFile(
  soup: Uint8Array,
  destPath: string,
  format: 'stl' | '3mf',
): Promise<string> {
  const core = await loadMeshStoreCore();
  if (!core) {
    throw new Error('exportSoupToMeshFile is only available in DragonFruit Desktop (Tauri runtime).');
  }
  const upload = await beginNativeUpload(core, soup.byteLength);
  try {
    for (let offset = 0; offset < soup.byteLength; offset += EXPORT_UPLOAD_CHUNK_BYTES) {
      await upload.append(soup.subarray(offset, Math.min(offset + EXPORT_UPLOAD_CHUNK_BYTES, soup.byteLength)));
    }
    await upload.finish();
    return await core.invoke<string>('export_mesh_file', {
      meshId: upload.meshId,
      destPath,
      format,
    });
  } finally {
    // The export takes the entry; this only lets go of one left by a failure before it.
    await dropNativeMeshes(core, [upload.meshId]).catch((error: unknown) => {
      console.warn('[nativeSlicerBridge] Failed dropping an export upload.', error);
    });
  }
}

export async function readPrintArtifactBytesFromPath(sourcePath: string): Promise<Uint8Array> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native slicer is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const result = await core.invoke<ArrayBuffer>('read_print_file_bytes', {
    sourcePath,
  });

  return new Uint8Array(result);
}

export async function readPrintLayerPreviewPngFromPath(
  sourcePath: string,
  layerNumber: number,
  formatHint: string,
): Promise<Uint8Array> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native slicer is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const safeLayerNumber = Math.max(1, Math.floor(layerNumber));
  const result = await core.invoke<ArrayBuffer>('read_print_layer_png', {
    sourcePath,
    layerNumber: safeLayerNumber,
    formatHint,
  });

  return new Uint8Array(result);
}

/**
 * Reads several layer previews in one round trip, decoded in parallel on the native side.
 *
 * The native answer is a run of length-prefixed PNGs in the order asked for; an empty entry is a
 * layer that would not decode, and the caller reads those one at a time.
 */
export async function readPrintLayerPreviewPngsFromPath(
  sourcePath: string,
  layerNumbers: readonly number[],
  formatHint: string,
): Promise<Uint8Array[]> {
  const safeLayerNumbers = layerNumbers.map((layerNumber) => Math.max(1, Math.floor(layerNumber)));
  if (safeLayerNumbers.length === 0) return [];

  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native slicer is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const packed = new Uint8Array(await core.invoke<ArrayBuffer>('read_print_layer_pngs', {
    sourcePath,
    layerNumbers: safeLayerNumbers,
    formatHint,
  }));

  const layers: Uint8Array[] = [];
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  let offset = 0;
  while (offset + 4 <= packed.byteLength) {
    const length = view.getUint32(offset, true);
    offset += 4;
    if (offset + length > packed.byteLength) break;
    layers.push(packed.slice(offset, offset + length));
    offset += length;
  }

  return layers;
}

export interface TankLayerPreviewPng {
  tankIndex: number;
  pngBytes: Uint8Array;
}

/** Unpacks `[u32 LE tankIndex][u32 LE byteLength][pngBytes...]` pairs from `read_print_layer_tank_pngs`. */
export function unpackTankLayerPreviewPngs(packed: Uint8Array): TankLayerPreviewPng[] {
  const tanks: TankLayerPreviewPng[] = [];
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  let offset = 0;
  while (offset + 8 <= packed.byteLength) {
    const tankIndex = view.getUint32(offset, true);
    const length = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + length > packed.byteLength) break;
    tanks.push({
      tankIndex,
      pngBytes: packed.slice(offset, offset + length),
    });
    offset += length;
  }
  return tanks;
}

export async function readPrintLayerTankPreviewPngsFromPath(
  sourcePath: string,
  layerNumber: number,
  formatHint: string,
): Promise<TankLayerPreviewPng[]> {
  const core = await loadTauriCore();
  if (!core) {
    throw new Error('Native slicer is only available in DragonFruit Desktop (Tauri runtime).');
  }

  const safeLayerNumber = Math.max(1, Math.floor(layerNumber));
  const packed = new Uint8Array(await core.invoke<ArrayBuffer>('read_print_layer_tank_pngs', {
    sourcePath,
    layerNumber: safeLayerNumber,
    formatHint,
  }));

  return unpackTankLayerPreviewPngs(packed);
}

/**
 * Which of these paths already exist on disk, for a caller about to write over them. Without the
 * desktop runtime nothing is on disk, so nothing exists.
 */
export async function existingNativePaths(paths: readonly string[]): Promise<boolean[]> {
  if (paths.length === 0) return [];

  const core = await loadTauriCore();
  if (!core) return paths.map(() => false);

  return core.invoke<boolean[]>('existing_paths', { paths: [...paths] });
}

export async function deletePrintTempArtifactPath(sourcePath: string): Promise<boolean> {
  const core = await loadTauriCore();
  if (!core) {
    return false;
  }

  return core.invoke<boolean>('delete_print_temp_file', {
    sourcePath,
  });
}

export async function cleanupStalePrintTempArtifacts(maxAgeSeconds: number): Promise<number> {
  const core = await loadTauriCore();
  if (!core) {
    return 0;
  }

  const safeAge = Math.max(60, Math.floor(maxAgeSeconds));
  return core.invoke<number>('cleanup_stale_print_temp_files', {
    maxAgeSeconds: safeAge,
  });
}

export async function cleanupAllPrintTempArtifacts(): Promise<number> {
  const core = await loadTauriCore();
  if (!core) {
    return 0;
  }

  return core.invoke<number>('cleanup_all_print_temp_files');
}

/**
 * Launch an external executable with a file path argument (e.g., UVTools).
 * This is a fire-and-forget spawn — the UI does not wait for the process to exit.
 */
export async function launchExternalProcess(exePath: string, fileArg: string): Promise<void> {
  const core = await loadTauriCore();
  if (!core) {
    console.warn('[launchExternalProcess] Not available outside Tauri runtime.');
    return;
  }

  await core.invoke<void>('launch_external_process', {
    exePath,
    fileArg,
  });
}
