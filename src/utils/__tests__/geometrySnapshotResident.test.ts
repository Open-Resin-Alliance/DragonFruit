import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { geometryFromSnapshot, restoreGeometryFromSnapshot, snapshotGeometryPositions } from '../geometrySnapshot';
import { ensureResidentMesh, residentMeshId } from '../residentMesh';
import { fakeMeshStoreCore } from './helpers/fakeMeshStoreCore';
import { installFakeWindow } from './helpers/fakeWindow';

const store = fakeMeshStoreCore((cmd, args) => (
  cmd === 'mesh_store_reweld_exact' ? { meshId: args.meshId } : undefined
));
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
