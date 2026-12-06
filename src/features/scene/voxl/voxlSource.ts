/**
 * The native side of a path-backed `.voxl`: Rust opens the file once, loads its MESH
 * and BODY chunks into the native mesh store, and keeps the file open so the ORIG
 * and modifier-snapshot chunks are read, or copied into a save, by range.
 */
import { Channel } from '@tauri-apps/api/core';
import { openNativeMeshClient } from '@/utils/nativeMeshStore';
import { loadTauriCore, type ResidentLoadBody, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import { VOXL_V2_INLINE_REVISION, VOXL_V3_SEMANTIC_REVISION } from './codec-v2';
import {
  VOXL_MAGIC,
  type ParsedVoxlResult,
  type VoxlChunkRange,
  type VoxlFileRange,
  type VoxlOpenResult,
} from './types';

export type VoxlOpenProgress = { loaded: number; total: number; name: string };

async function requireCore(): Promise<TauriCoreModule> {
  const core = await loadTauriCore();
  if (!core) throw new Error('VOXL file access needs DragonFruit Desktop');
  return core;
}

/** Open `path` natively; its meshes and bodies stay resident for this page load's client. */
export async function openVoxlNative(
  path: string,
  options: { classify: boolean; onProgress: (progress: VoxlOpenProgress) => void },
): Promise<VoxlOpenResult> {
  const core = await requireCore();
  const clientId = await openNativeMeshClient(core);
  const onProgress = new Channel<VoxlOpenProgress>();
  onProgress.onmessage = options.onProgress;
  return core.invoke<VoxlOpenResult>('voxl_open_file', {
    path,
    clientId,
    classify: options.classify,
    onProgress,
  });
}

/** The parsed scene of a native open: the native twin of `parseVoxlBinaryV2`'s result. */
export function voxlDocumentFromNative(result: VoxlOpenResult): ParsedVoxlResult {
  const { sourceId } = result;
  const fileRange = (range: VoxlChunkRange): VoxlFileRange => ({ sourceId, ...range });
  const models = result.models ?? [];
  const modifierRanges = new Map(
    result.modifiers.map(({ kind, index, range }) => [`${kind}:${index}`, fileRange(range)]),
  );
  const originalByChunk = new Map(result.originals.map(({ index, range }) => [index, fileRange(range)]));
  const meshRangeByChunk = new Map(result.meshes.map((mesh) => [mesh.chunkIndex, fileRange(mesh.range)]));
  const meshRanges = new Map<string, VoxlFileRange>();
  const originalRanges = new Map<string, VoxlFileRange>();

  for (let i = 0; i < models.length; i += 1) {
    const model = models[i];
    const chunkIndex = typeof model.mesh?.chunkIndex === 'number' ? model.mesh.chunkIndex : i;
    const meshRange = model.mesh?.mode === 'embedded-chunk' ? meshRangeByChunk.get(chunkIndex) : undefined;
    if (meshRange) meshRanges.set(model.id, meshRange);
    const originalRange = originalByChunk.get(chunkIndex);
    if (originalRange) originalRanges.set(model.id, originalRange);

    const mm = model.meshModifiers;
    if (!mm) continue;
    const h = mm.hollowing;
    if (h) {
      if (h.sourcePositionCount && !h.sourcePositionsBase64) {
        const range = modifierRanges.get(`HSRC:${h.sourceChunkIndex ?? i}`);
        if (range) h.sourcePositionsRange = range;
      }
      delete h.sourceChunkIndex;
      if (h.cavityPositionCount && !h.cavityPositionsBase64) {
        const range = modifierRanges.get(`CAVT:${h.cavityChunkIndex ?? i}`);
        if (range) h.cavityPositionsRange = range;
      }
      delete h.cavityChunkIndex;
    }
    if (mm.holePunchSourcePositionCount && !mm.holePunchSourcePositionsBase64) {
      const range = modifierRanges.get(`PSRC:${mm.holePunchSourceChunkIndex ?? i}`);
      if (range) mm.holePunchSourcePositionsRange = range;
    }
    delete mm.holePunchSourceChunkIndex;
  }

  return {
    document: {
      magic: VOXL_MAGIC,
      version: 1,
      meta: result.meta,
      scene: result.scene ?? { activeModelId: null, selectedModelIds: [] },
      models,
      supports: result.supports,
      extensions: result.extensions ?? {},
      ...(result.materials ? { materials: result.materials } : {}),
    },
    meshBytes: new Map(),
    native: {
      sourceId,
      meshes: new Map(result.meshes.map((mesh) => [mesh.chunkIndex, mesh])),
      bodies: new Map(result.bodies.map((bodies) => [bodies.index, bodies])),
      meshRanges,
      originalRanges,
    },
    sourceVersion: result.modifiers.length > 0 ? VOXL_V3_SEMANTIC_REVISION : VOXL_V2_INLINE_REVISION,
  };
}

/** Load a modifier snapshot chunk into the native mesh store as a welded mesh. */
export async function loadVoxlModifierMesh(range: VoxlFileRange): Promise<ResidentLoadBody> {
  const core = await requireCore();
  const clientId = await openNativeMeshClient(core);
  return core.invoke<ResidentLoadBody>('voxl_load_modifier_mesh', {
    sourceId: range.sourceId,
    offset: range.offset,
    compressedSize: range.compressedSize,
    compression: range.compression,
    uncompressedSize: range.uncompressedSize,
    clientId,
  });
}

/** The stored (still compressed) bytes of a chunk range. */
export async function readVoxlFileRange(range: VoxlFileRange): Promise<Uint8Array> {
  const core = await requireCore();
  const bytes = new Uint8Array(await core.invoke<ArrayBuffer>('voxl_source_read', {
    sourceId: range.sourceId,
    offset: range.offset,
    length: range.compressedSize,
  }));
  if (bytes.length !== range.compressedSize) {
    throw new Error(`voxl-source: read ${bytes.length} of ${range.compressedSize} bytes`);
  }
  return bytes;
}
