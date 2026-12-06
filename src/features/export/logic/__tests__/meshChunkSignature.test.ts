import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';

import { ExportManager } from '../ExportManager';
import { MeshChunkStore } from '@/features/scene/voxl/meshChunkStore';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';

/**
 * The chunk store keys each model's mesh bytes on `computeModelGeometrySignature`,
 * and the VOXL writer stamps the model's classification beside those bytes. The two
 * have to describe the same triangle order, and the signature is the only thing that
 * can notice when they do not: a classify pass replaces the position attribute and index
 * with a reordered mesh of exactly the same size, on the same `BufferGeometry`.
 */

function modelWith(geometry: THREE.BufferGeometry): LoadedModel {
  // The signature reads nothing but the geometry, so the rest of the model is not
  // part of this test.
  return { geometry: { geometry } } as unknown as LoadedModel;
}

const quadPositions = (): Float32Array => new Float32Array([
  0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0,
]);

test('a replaced index array is a different signature, at the same counts', () => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(quadPositions(), 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2, 0, 2, 3]), 1));
  const before = ExportManager.computeModelGeometrySignature(modelWith(geometry));
  assert.equal(ExportManager.computeModelGeometrySignature(modelWith(geometry)), before);

  // The classifier reordering the triangles: a new index, the same counts, version 0.
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 2, 3, 0, 1, 2]), 1));

  assert.notEqual(
    ExportManager.computeModelGeometrySignature(modelWith(geometry)),
    before,
    'bytes baked before the classifier ran must not be offered as this geometry\'s',
  );
});

test('an in-place edit keeps its own signature change', () => {
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(quadPositions(), 3);
  geometry.setAttribute('position', position);
  const before = ExportManager.computeModelGeometrySignature(modelWith(geometry));

  position.needsUpdate = true;
  assert.notEqual(ExportManager.computeModelGeometrySignature(modelWith(geometry)), before);
});

test('the chunk store refuses the bytes it baked before a reorder', async () => {
  // The save-time sequence behind a mis-sliced VOXL: a chunk is baked, the
  // classifier then installs its reordered mesh, and the writer asks the store for
  // the model's chunk again. A signature that cannot see the reorder serves the
  // pre-classification bytes, which the writer then stamps with the
  // post-classification boundary — a file whose boundary cuts the model in half.
  const store = new MeshChunkStore();
  const positions = new Float32Array(54);
  for (let triangle = 0; triangle < 6; triangle += 1) {
    positions.set([0, 0, triangle + 1, 1, 0, triangle + 1, 0, 1, triangle + 1], triangle * 9);
  }
  const index = Uint32Array.from({ length: 18 }, (_, i) => i);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  geometry.computeBoundingBox();
  const model = {
    id: 'm1',
    geometry: {
      geometry,
      center: new THREE.Vector3(),
      bbox: geometry.boundingBox,
      size: new THREE.Vector3(1, 1, 6),
      flatteningPlanes: [],
    },
  } as unknown as LoadedModel;

  const chunk = new Uint8Array([1, 2, 3]);
  const before = ExportManager.computeModelGeometrySignature(model);
  await store.bake({ modelId: 'm1', signature: before, encode: () => chunk });
  assert.notEqual(store.lookup('m1', before), null, 'the bake is served while nothing moved');

  // What a classify pass does: same vertices, model-first triangle order, same counts.
  const reordered = new Uint32Array(index);
  reordered.set(index.subarray(3), 0);
  reordered.set(index.subarray(0, 3), 15);
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
  geometry.setIndex(new THREE.BufferAttribute(reordered, 1));

  const after = ExportManager.computeModelGeometrySignature(model);
  assert.equal(store.lookup('m1', after), null, 'the reorder must force a fresh bake');
});

test('a duplicate adopts the source chunk instead of encoding the same geometry again', async () => {
  const store = new MeshChunkStore();
  const signature = 'geometry:1:2:3:4';
  let encodes = 0;
  await store.bake({
    modelId: 'source',
    signature,
    encode: () => {
      encodes += 1;
      return new Uint8Array([1, 2, 3, 4]);
    },
  });

  const adopted = store.adoptForModel('copy', signature);

  assert.notEqual(adopted, null, 'the shared signature has a chunk to adopt');
  assert.equal(adopted?.sha256, store.lookup('source', signature)?.sha256);
  assert.notEqual(store.lookup('copy', signature), null, 'the copy is now served without an encode');
  assert.equal(encodes, 1, 'only the source encoded');
  assert.equal(store.adoptForModel('other', 'geometry:9:9:9:9'), null, 'a different signature is not adopted');
});
