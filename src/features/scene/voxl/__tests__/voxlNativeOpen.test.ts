import assert from 'node:assert/strict';
import test from 'node:test';

import { voxlDocumentFromNative } from '../voxlSource';
import type { VoxlChunkRange, VoxlModelEntry, VoxlOpenResult } from '../types';
import { EMPTY_SUPPORTS } from './voxlTestSupport';

const chunk = (offset: number): VoxlChunkRange => ({
  offset,
  compressedSize: 100,
  compression: 1,
  uncompressedSize: 360,
});

function model(id: string, overrides: Partial<VoxlModelEntry>): VoxlModelEntry {
  return {
    id,
    name: id,
    visible: true,
    color: '#ffffff',
    polygonCount: 1,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    },
    mesh: { mode: 'embedded-chunk' },
    ...overrides,
  };
}

const hollowing = { enabled: true, mode: 'cavity', voxelSizeMm: 1, shellThicknessMm: 2, openFace: 'z_min' } as const;

/**
 * m0 owns HSRC[0] and MESH[0]; m1 shares both through its chunk pointers; m2 has its own
 * MESH, CAVT, PSRC and ORIG chunks at index 2.
 */
function openResult(): VoxlOpenResult {
  return {
    sourceId: 'v7',
    meta: {
      generator: 'DragonFruit',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      units: 'mm',
      coordinateSystem: 'right-handed-z-up',
    },
    scene: null,
    models: [
      model('m0', { meshModifiers: { hollowing: { ...hollowing, sourcePositionCount: 30 } } }),
      model('m1', {
        mesh: { mode: 'embedded-chunk', chunkIndex: 0 },
        meshModifiers: { hollowing: { ...hollowing, sourcePositionCount: 30, sourceChunkIndex: 0 } },
      }),
      model('m2', {
        meshModifiers: {
          hollowing: { ...hollowing, cavityPositionCount: 12 },
          holePunchSourcePositionCount: 30,
        },
      }),
    ],
    supports: EMPTY_SUPPORTS,
    extensions: null,
    materials: null,
    meshes: [0, 2].map((chunkIndex) => ({
      chunkIndex,
      meshId: `mesh-${chunkIndex}`,
      vertexCount: 3,
      triangleCount: 1,
      report: null,
      repairedFloats: 0,
      totalVertices: 3,
      range: chunk(1000 + chunkIndex),
    })),
    bodies: [{ index: 2, center: [1, 2, 3], meshes: [{ meshId: 'body-2', vertexCount: 3, triangleCount: 1 }] }],
    originals: [{ index: 2, range: chunk(3000) }],
    modifiers: [
      { kind: 'HSRC', index: 0, range: chunk(2000) },
      { kind: 'CAVT', index: 2, range: chunk(2100) },
      { kind: 'PSRC', index: 2, range: chunk(2200) },
    ],
  };
}

test('a native open becomes the document a bytes parse produces, with ranges for the snapshots', () => {
  const parsed = voxlDocumentFromNative(openResult());
  const [m0, m1, m2] = parsed.document.models;

  assert.equal(parsed.document.magic, 'VOXL');
  assert.deepEqual(parsed.document.scene, { activeModelId: null, selectedModelIds: [] });
  assert.deepEqual(parsed.document.extensions, {});
  assert.equal('materials' in parsed.document, false);
  assert.equal(parsed.meshBytes.size, 0);
  assert.equal(parsed.sourceVersion, 3.1);

  assert.deepEqual(m0.meshModifiers?.hollowing?.sourcePositionsRange, { sourceId: 'v7', ...chunk(2000) });
  assert.equal(
    m1.meshModifiers?.hollowing?.sourcePositionsRange,
    m0.meshModifiers?.hollowing?.sourcePositionsRange,
    'a shared HSRC chunk is one range',
  );
  assert.deepEqual(m2.meshModifiers?.hollowing?.cavityPositionsRange, { sourceId: 'v7', ...chunk(2100) });
  assert.deepEqual(m2.meshModifiers?.holePunchSourcePositionsRange, { sourceId: 'v7', ...chunk(2200) });
  assert.equal(m2.meshModifiers?.hollowing?.sourcePositionsRange, undefined);
  for (const entry of [m0, m1, m2]) {
    assert.equal('sourceChunkIndex' in (entry.meshModifiers?.hollowing ?? {}), false);
    assert.equal('cavityChunkIndex' in (entry.meshModifiers?.hollowing ?? {}), false);
    assert.equal('holePunchSourceChunkIndex' in (entry.meshModifiers ?? {}), false);
  }
});

test('the native maps are keyed by chunk index and by model id', () => {
  const native = voxlDocumentFromNative(openResult()).native;
  assert.ok(native);

  assert.equal(native.sourceId, 'v7');
  assert.deepEqual([...native.meshes.keys()], [0, 2]);
  assert.equal(native.meshes.get(2)?.meshId, 'mesh-2');
  assert.deepEqual(native.bodies.get(2)?.meshes.map((mesh) => mesh.meshId), ['body-2']);
  assert.deepEqual(native.meshRanges.get('m0'), { sourceId: 'v7', ...chunk(1000) });
  assert.deepEqual(native.meshRanges.get('m1'), native.meshRanges.get('m0'), 'a duplicate points at the owner chunk');
  assert.deepEqual(native.meshRanges.get('m2'), { sourceId: 'v7', ...chunk(1002) });
  assert.deepEqual([...native.originalRanges.keys()], ['m2']);
  assert.deepEqual(native.originalRanges.get('m2'), { sourceId: 'v7', ...chunk(3000) });
});

test('a file without modifier chunks is the inline revision', () => {
  const result = { ...openResult(), modifiers: [] };
  assert.equal(voxlDocumentFromNative(result).sourceVersion, 2.1);
});
