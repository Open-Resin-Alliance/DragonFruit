import assert from 'node:assert/strict';
import test, { describe, beforeEach } from 'node:test';
import { zlibSync } from 'fflate';

import { bytesToBase64 } from '@/utils/base64';
import type { ModelHollowingModifier } from '@/features/mesh-modifiers/types';

import {
  serializeVoxlDocumentV2,
  serializeVoxlDocumentV2Streaming,
  parseVoxlBinaryV2,
  resetVoxlCodecStats,
  voxlCodecStats,
} from '../codec-v2';
import type { VoxlFileRange } from '../types';
import { countVoxlChunks, meshLike, readVoxlChunkText, testInput, testModel, withFrozenClock } from './voxlTestSupport';

/**
 * Streaming assembly (Ph0.1 sub-phase E).
 *
 * The writer allocated ONE contiguous `ArrayBuffer` the size of the whole
 * document and memcpy'd every chunk into it on the MAIN thread — 172 MiB for a
 * single 4M-tri model, 515 MiB for a 3-model plate — on the one code path that
 * runs unattended every 30 seconds. It is both a jank source and an OOM
 * candidate, and Ph5's original-mesh embed roughly triples it.
 *
 * It is removable because the chunk directory is computed BEFORE assembly: every
 * chunk's offset is already known when the first byte is emitted, so nothing
 * needs a second pass.
 */

const MESH_A = meshLike(11);
const MESH_B = meshLike(12);

function collectingSink() {
  const parts: Uint8Array[] = [];
  return {
    parts,
    sink: async (bytes: Uint8Array) => {
      // Copy: the streaming writer is allowed to reuse a scratch buffer for the
      // header/directory, and a sink that retained it would see it mutated.
      parts.push(new Uint8Array(bytes));
    },
    concat(): Uint8Array {
      const total = parts.reduce((n, p) => n + p.length, 0);
      const out = new Uint8Array(total);
      let cursor = 0;
      for (const part of parts) {
        out.set(part, cursor);
        cursor += part.length;
      }
      return out;
    },
  };
}

/** Where chunk `type[index]` sits in a serialized container, as a range of source `v1`. */
function chunkRange(bytes: Uint8Array, type: string, index: number): VoxlFileRange {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < view.getUint32(8, true); i += 1) {
    const base = 16 + i * 20;
    const tag = String.fromCharCode(...bytes.subarray(base, base + 4));
    if (tag !== type || view.getUint16(base + 4, true) !== index) continue;
    return {
      sourceId: 'v1',
      compression: view.getUint16(base + 6, true),
      offset: view.getUint32(base + 8, true),
      compressedSize: view.getUint32(base + 12, true),
      uncompressedSize: view.getUint32(base + 16, true),
    };
  }
  throw new Error(`chunk ${type}[${index}] not found`);
}

const SNAPSHOT = new Uint8Array(new Float32Array(90).fill(1.5).buffer);

const hollowedModel = (snapshot: Pick<ModelHollowingModifier, 'sourcePositionsBase64' | 'sourcePositionsRange'>) => testModel('m0', {
  meshModifiers: {
    hollowing: {
      enabled: true,
      bakedIntoGeometry: true,
      ...snapshot,
      sourcePositionCount: 30,
      mode: 'cavity',
      voxelSizeMm: 1,
      shellThicknessMm: 2,
      openFace: 'z_min',
    },
  },
});

/** A scene whose MESH and HSRC chunks are bytes, and the same scene with both as ranges of its file. */
async function rangeScene() {
  const meshChunk = { data: zlibSync(MESH_A, { level: 6 }), compression: 1, uncompressedSize: MESH_A.length };
  const source = await serializeVoxlDocumentV2(
    testInput([hollowedModel({ sourcePositionsBase64: bytesToBase64(SNAPSHOT) })]),
    new Map(),
    undefined,
    { precompressed: new Map([[0, meshChunk]]) },
  );
  const meshRange = chunkRange(source, 'MESH', 0);
  const hsrcRange = chunkRange(source, 'HSRC', 0);
  return {
    source,
    meshRange,
    hsrcRange,
    input: testInput([hollowedModel({ sourcePositionsRange: hsrcRange })]),
    options: {
      precompressed: new Map([[0, { data: meshRange, compression: meshRange.compression, uncompressedSize: meshRange.uncompressedSize }]]),
    },
    read: async (range: VoxlFileRange) => source.slice(range.offset, range.offset + range.compressedSize),
  };
}

describe('the streaming VOXL serializer', () => {
  beforeEach(() => {
    resetVoxlCodecStats();
  });

  test('emits bytes identical to the buffered serializer (all-unique scene)', async () => {
    await withFrozenClock(async () => {
      const meshBytes = new Map([[0, MESH_A], [1, MESH_B]]);
      const sha = new Map([[0, 'sha-a'], [1, 'sha-b']]);

      const buffered = await serializeVoxlDocumentV2(testInput(['m0', 'm1']), meshBytes, sha);
      const streamed = collectingSink();
      await serializeVoxlDocumentV2Streaming(testInput(['m0', 'm1']), meshBytes, sha, streamed.sink);

      assert.deepEqual([...streamed.concat()], [...buffered], 'streaming changed the on-disk bytes');
    });
  });

  test('emits bytes identical to the buffered serializer (deduped scene)', async () => {
    await withFrozenClock(async () => {
      const meshBytes = new Map([[0, MESH_A], [1, MESH_A], [2, MESH_B]]);
      const sha = new Map([[0, 'sha-a'], [1, 'sha-a'], [2, 'sha-b']]);

      const buffered = await serializeVoxlDocumentV2(testInput(['m0', 'm1', 'm2']), meshBytes, sha);
      const streamed = collectingSink();
      await serializeVoxlDocumentV2Streaming(testInput(['m0', 'm1', 'm2']), meshBytes, sha, streamed.sink);

      const bytes = streamed.concat();
      assert.deepEqual([...bytes], [...buffered]);

      // And it is a real file, not just an equal byte string.
      const { meshBytes: out } = await parseVoxlBinaryV2(bytes);
      assert.deepEqual([...out.get('m1')!], [...MESH_A]);
    });
  });

  test('never allocates a buffer the size of the document', async () => {
    const meshBytes = new Map([[0, MESH_A], [1, MESH_B]]);
    const sha = new Map([[0, 'sha-a'], [1, 'sha-b']]);

    const streamed = collectingSink();
    const result = await serializeVoxlDocumentV2Streaming(
      testInput(['m0', 'm1']),
      meshBytes,
      sha,
      streamed.sink,
    );

    assert.ok(result.totalSize > MESH_A.length, 'sanity: the document is bigger than one mesh');
    assert.ok(
      voxlCodecStats.largestContiguousAllocation < result.totalSize,
      'the streaming path still allocated the whole document contiguously',
    );
    assert.ok(
      streamed.parts.length > 2,
      'the payload must arrive as separate chunks, not one buffer handed to the sink',
    );
    assert.equal(
      streamed.concat().length,
      result.totalSize,
      'the reported total must match what actually reached the sink',
    );
  });

  test('the buffered serializer remains available for the browser download path', async () => {
    const bytes = await serializeVoxlDocumentV2(
      testInput(['m0']),
      new Map([[0, MESH_A]]),
      new Map([[0, 'sha-a']]),
    );
    assert.ok(bytes instanceof Uint8Array);
    assert.equal(voxlCodecStats.largestContiguousAllocation, bytes.length);
  });

  test('a sink failure propagates instead of producing a half-written file', async () => {
    await assert.rejects(
      () => serializeVoxlDocumentV2Streaming(
        testInput(['m0']),
        new Map([[0, MESH_A]]),
        new Map([[0, 'sha-a']]),
        async () => {
          throw new Error('disk full');
        },
      ),
      /disk full/,
    );
  });

  test('chunks still in the opened file are copied by range, between the same bytes', async () => {
    await withFrozenClock(async () => {
      const scene = await rangeScene();
      const emitted: VoxlFileRange[] = [];
      const streamed = collectingSink();
      await serializeVoxlDocumentV2Streaming(scene.input, new Map(), undefined, streamed.sink, {
        ...scene.options,
        emitFileRange: async (range) => {
          emitted.push(range);
          streamed.parts.push(await scene.read(range));
        },
      });

      assert.deepEqual(emitted, [scene.meshRange, scene.hsrcRange]);
      assert.deepEqual([...streamed.concat()], [...scene.source]);
    });
  });

  test('the buffered serializer reads file ranges into the same bytes', async () => {
    await withFrozenClock(async () => {
      const scene = await rangeScene();
      const buffered = await serializeVoxlDocumentV2(scene.input, new Map(), undefined, {
        ...scene.options,
        readFileRange: scene.read,
      });

      assert.deepEqual([...buffered], [...scene.source]);
    });
  });

  test('a snapshot range is written as a chunk even when inline snapshots are asked for', async () => {
    const scene = await rangeScene();
    const out = await serializeVoxlDocumentV2(scene.input, new Map(), undefined, {
      ...scene.options,
      chunkModifierSnapshots: false,
      readFileRange: scene.read,
    });

    assert.equal(countVoxlChunks(out, 'HSRC'), 1);
    const modl = readVoxlChunkText(out, 'MODL');
    assert.equal(modl.includes('sourcePositionsRange'), false);
    assert.equal(modl.includes('sourcePositionsBase64'), false);
  });
});
