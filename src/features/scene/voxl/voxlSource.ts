/**
 * The native side of a path-backed `.voxl`: Rust opens the file once and keeps it open,
 * and every chunk past the document (MESH, BODY, ORIG, the modifier snapshots) is loaded
 * into the native mesh store, or copied into a save, by range.
 */
import { openNativeMeshClient } from '@/utils/nativeMeshStore';
import {
  loadTauriCore,
  type ResidentLoadBody,
  type ResidentLoadResult,
  type TauriCoreModule,
} from '@/utils/tauriMeshBridge';
import { VOXL_V2_INLINE_REVISION, VOXL_V3_SEMANTIC_REVISION } from './codec-v2';
import {
  VOXL_MAGIC,
  type ParsedVoxlResult,
  type VoxlChunkRange,
  type VoxlFileRange,
  type VoxlOpenResult,
} from './types';

async function requireCore(): Promise<TauriCoreModule> {
  const core = await loadTauriCore();
  if (!core) throw new Error('VOXL file access needs DragonFruit Desktop');
  return core;
}

/** Open `path` natively: its document, and the ranges of the chunks left in the file. */
export async function openVoxlNative(path: string): Promise<VoxlOpenResult> {
  const core = await requireCore();
  return core.invoke<VoxlOpenResult>('voxl_open_file', { path });
}

/** The parsed scene of a native open: the native twin of `parseVoxlBinaryV2`'s result. */
export function voxlDocumentFromNative(result: VoxlOpenResult): ParsedVoxlResult {
  const { sourceId } = result;
  const fileRange = (range: VoxlChunkRange): VoxlFileRange => ({ sourceId, ...range });
  const models = result.models ?? [];
  const modifierRanges = new Map(
    result.modifiers.map(({ kind, index, range }) => [`${kind}:${index}`, fileRange(range)]),
  );
  const byIndex = (chunks: VoxlOpenResult['meshes']) => new Map(chunks.map(({ index, range }) => [index, fileRange(range)]));
  const meshByChunk = byIndex(result.meshes);
  const bodyByModel = byIndex(result.bodies);
  const originalByChunk = byIndex(result.originals);
  const meshRanges = new Map<string, VoxlFileRange>();
  const bodyRanges = new Map<string, VoxlFileRange>();
  const originalRanges = new Map<string, VoxlFileRange>();

  for (let i = 0; i < models.length; i += 1) {
    const model = models[i];
    const chunkIndex = typeof model.mesh?.chunkIndex === 'number' ? model.mesh.chunkIndex : i;
    const meshRange = model.mesh?.mode === 'embedded-chunk' ? meshByChunk.get(chunkIndex) : undefined;
    if (meshRange) meshRanges.set(model.id, meshRange);
    const bodyRange = bodyByModel.get(i);
    if (bodyRange) bodyRanges.set(model.id, bodyRange);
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
    native: { sourceId, meshRanges, bodyRanges, originalRanges },
    sourceVersion: result.modifiers.length > 0 ? VOXL_V3_SEMANTIC_REVISION : VOXL_V2_INLINE_REVISION,
  };
}

/** Load a MESH chunk into the native mesh store, classified when asked, as `loadResidentMesh` does a file. */
export async function loadVoxlMesh(range: VoxlFileRange, classify: boolean): Promise<ResidentLoadResult> {
  const core = await requireCore();
  const clientId = await openNativeMeshClient(core);
  const json = await core.invoke<string>('voxl_load_mesh', { sourceId: range.sourceId, range, classify, clientId });
  return JSON.parse(json) as ResidentLoadResult;
}

/** Load a BODY chunk's bodies into the native mesh store, moved to sit around `targetCenter`. */
export async function loadVoxlBodies(
  range: VoxlFileRange,
  targetCenter: { x: number; y: number; z: number },
): Promise<ResidentLoadBody[]> {
  const core = await requireCore();
  const clientId = await openNativeMeshClient(core);
  return core.invoke<ResidentLoadBody[]>('voxl_load_bodies', {
    sourceId: range.sourceId,
    range,
    targetCenter: [targetCenter.x, targetCenter.y, targetCenter.z],
    clientId,
  });
}

/** Load a modifier snapshot chunk into the native mesh store as a welded mesh. */
export async function loadVoxlModifierMesh(range: VoxlFileRange): Promise<ResidentLoadBody> {
  const core = await requireCore();
  const clientId = await openNativeMeshClient(core);
  return core.invoke<ResidentLoadBody>('voxl_load_modifier_mesh', { sourceId: range.sourceId, range, clientId });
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
