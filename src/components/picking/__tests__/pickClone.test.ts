import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { clonePickSubtree, shouldExcludeFromPickClone } from '../pickClone';
import { modelGeometryOf, setModelNodeGeometries } from '@/supports/autoSupport/meshStore';

/**
 * three's `clone(true)` deep-copies `userData` through JSON. A model node that
 * carried its own mesh there made the pick clone of a 500k-triangle model take
 * 680 ms, and at 2M triangles it threw `RangeError: Invalid string length` on
 * every frame and left the scene black.
 */

function sphere(): THREE.BufferGeometry {
  return new THREE.SphereGeometry(1, 64, 32);
}

test('a model node with a heavy userData is pick-cloned without serializing a geometry', (t) => {
  const own = sphere();
  const node = new THREE.Mesh(sphere());
  // Whatever lands in userData, the clone must not stringify it.
  node.userData = { modelId: 'm', thumbnailTintTarget: 'modelMesh', stray: own };
  const handle = new THREE.Mesh(sphere());
  handle.userData = { excludeFromPickingClone: true };
  node.add(handle);

  const toJSON = t.mock.method(THREE.BufferGeometry.prototype, 'toJSON');
  const hidden: THREE.Object3D[] = [];
  const clone = clonePickSubtree(node, (source, copy) => {
    if (shouldExcludeFromPickClone(source)) {
      copy.visible = false;
      hidden.push(copy);
    }
  });

  assert.equal(toJSON.mock.callCount(), 0, 'no geometry went through toJSON');

  assert.deepEqual(clone.userData, {}, 'each clone gets a fresh, empty userData');
  assert.notEqual(clone.userData, node.userData);
  assert.equal(node.userData.stray, own, 'the source keeps its userData');
  assert.equal(handle.userData.excludeFromPickingClone, true);

  assert.equal(clone.children.length, 1, 'the clone mirrors the source tree');
  assert.deepEqual(hidden, [clone.children[0]], 'the exclusion flag is read from the source');
  assert.equal((clone as THREE.Mesh).geometry, node.geometry, 'geometry is shared, not copied');

  // Control: three's own deep clone does serialize it, so the spy would catch a regression.
  node.clone(true);
  assert.ok(toJSON.mock.callCount() > 0);
});

test('the model mesh still resolves through the side map, and the clone carries none of it', () => {
  const own = sphere();
  const node = new THREE.Mesh(sphere());
  node.userData = { modelId: 'm' };
  setModelNodeGeometries(node, { raycast: own });

  const clone = clonePickSubtree(node) as THREE.Mesh;
  assert.equal(modelGeometryOf(node), own);
  assert.equal(modelGeometryOf(clone), clone.geometry, 'the pick clone is not a model node');
});

test('a clone that throws leaves the source userData in place', () => {
  const node = new THREE.Object3D();
  const userData = { modelId: 'm' };
  node.userData = userData;
  node.clone = () => {
    throw new RangeError('Invalid string length');
  };

  assert.throws(() => clonePickSubtree(node), RangeError);
  assert.equal(node.userData, userData);
});
