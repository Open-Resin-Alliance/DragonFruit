import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { geometryFromSnapshot, restoreGeometryFromSnapshot, snapshotGeometryPositions, snapshotOrReference } from '../geometrySnapshot';
import { encodeDfim } from '../dfim';
import { ensureResidentMesh, residentMeshId } from '../residentMesh';
import { fakeMeshStoreCore } from './helpers/fakeMeshStoreCore';
import { installFakeWindow } from './helpers/fakeWindow';

const store = fakeMeshStoreCore((cmd, args) => {
  if (cmd === 'mesh_store_reweld_exact') return { meshId: args.meshId };
  if (cmd === 'voxl_load_modifier_mesh') return { meshId: 'voxl-snapshot', vertexCount: 3, triangleCount: 1 };
  return undefined;
});
// One welded triangle, as the native side loads a 36-byte snapshot chunk.
store.entries.set('voxl-snapshot', encodeDfim({
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
  index: new Uint32Array([0, 1, 2]),
}));
const restoreWindow = installFakeWindow({ __TAURI_INTERNALS__: { invoke: store.core.invoke } });
test.after(() => restoreWindow());

function triangle(offset: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    offset, 0, 0, offset + 1, 0, 0, offset, 1, 0,
  ], 3));
  geometry.setIndex([0, 1, 2]);
  return geometry;
}

const reweldCount = () => store.calls.filter(({ cmd }) => cmd === 'mesh_store_reweld_exact').length;

test('a snapshot of a resident geometry is restored from its resident copy once', async () => {
  const geometry = triangle(0);
  const meshId = await ensureResidentMesh(store.core, geometry);
  const snapshot = snapshotGeometryPositions(geometry);
  const before = reweldCount();

  const restored = await restoreGeometryFromSnapshot(snapshot);
  assert.ok(restored);
  assert.equal(reweldCount(), before + 1);
  assert.equal(residentMeshId(restored), meshId);
  assert.deepEqual(
    [...restored.getAttribute('position').array],
    [...geometryFromSnapshot(snapshot)!.getAttribute('position').array],
  );

  const again = await restoreGeometryFromSnapshot(snapshot);
  assert.equal(reweldCount(), before + 1, 'the entry is used up');
  assert.equal(again && residentMeshId(again), null);
});

test('the oldest of more than sixteen snapshots is built in TypeScript', async () => {
  const snapshots = [];
  for (let i = 0; i < 17; i += 1) {
    const geometry = triangle(10 + i);
    await ensureResidentMesh(store.core, geometry);
    snapshots.push(snapshotGeometryPositions(geometry));
  }
  const before = reweldCount();
  const oldest = await restoreGeometryFromSnapshot(snapshots[0]);
  assert.equal(reweldCount(), before);
  assert.equal(oldest && residentMeshId(oldest), null);

  const newest = await restoreGeometryFromSnapshot(snapshots[16]);
  assert.equal(reweldCount(), before + 1);
  assert.ok(newest && residentMeshId(newest));
});

test('a resident copy the store lost falls back to the TypeScript restore', async () => {
  const geometry = triangle(100);
  const meshId = await ensureResidentMesh(store.core, geometry);
  const snapshot = snapshotGeometryPositions(geometry);
  store.entries.delete(meshId);

  const restored = await restoreGeometryFromSnapshot(snapshot);
  assert.ok(restored);
  assert.equal(residentMeshId(restored), null);
  assert.deepEqual([...restored.getAttribute('position').array], [100, 0, 0, 101, 0, 0, 100, 1, 0]);
});

const snapshotRange = { sourceId: 'v1', offset: 64, compressedSize: 30, compression: 1, uncompressedSize: 36 };

test('a snapshot in the scene file is loaded natively and stays a reference while unchanged', async () => {
  const restored = await restoreGeometryFromSnapshot({ sourcePositionsRange: snapshotRange, sourcePositionCount: 3 });
  assert.ok(restored);
  assert.deepEqual([...restored.getAttribute('position').array], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.deepEqual(snapshotOrReference(restored), { sourcePositionsRange: snapshotRange, sourcePositionCount: 3 });

  restored.getAttribute('position').needsUpdate = true;
  const edited = snapshotOrReference(restored);
  assert.equal(edited.sourcePositionsRange, undefined);
  assert.ok(edited.sourcePositionsBase64);
  assert.equal(edited.sourcePositionCount, 3);
});

test('a snapshot chunk whose triangles disagree with its count restores nothing', async () => {
  assert.equal(await restoreGeometryFromSnapshot({ sourcePositionsRange: snapshotRange, sourcePositionCount: 6 }), null);
});
