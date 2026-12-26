import assert from 'node:assert/strict';
import test, { describe, it } from 'node:test';
import * as THREE from 'three';
import {
  BAKED_OCCLUSION_ATTRIBUTE,
  bakeAndAttachOcclusionForGeometry,
  keptMeshForGeometry,
  occlusionAttribute,
  rememberKeptMesh,
} from '../bakedOcclusion';
import { installFakeWindow } from '../../../utils/__tests__/helpers/fakeWindow';

const bakes: unknown[] = [];
const invoke = async (cmd: string, args?: unknown) => {
  switch (cmd) {
    case 'ao_available':
      return true;
    case 'mesh_store_open_client':
      return 0;
    case 'mesh_store_put':
      return 'u1';
    case 'bake_vertex_occlusion':
      bakes.push(args);
      return new Float32Array([0, 0.5, 1, 0.25]).buffer;
    default:
      throw new Error(`unexpected command ${cmd}`);
  }
};
const restoreWindow = installFakeWindow({ __TAURI_INTERNALS__: { invoke } });
test.after(() => restoreWindow());

function quadIndexed(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0,
    ]), 3),
  );
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2, 0, 2, 3]), 1));
  return geometry;
}

test('a bake attaches one normalized byte per vertex', async () => {
  const geometry = quadIndexed();
  assert.equal(await bakeAndAttachOcclusionForGeometry(geometry), true);
  assert.deepEqual(bakes.at(-1), { meshId: 'u1', expectedVertices: 4 });

  const attribute = geometry.getAttribute(BAKED_OCCLUSION_ATTRIBUTE) as THREE.BufferAttribute;
  assert.equal(attribute.count, 4);
  assert.ok(attribute.array instanceof Uint8Array);
  assert.deepEqual(Array.from(attribute.array), [0, 128, 255, 64]);
  assert.equal(attribute.normalized, true);
});

test('float32 storage keeps the bake values unchanged', () => {
  const values = new Float32Array([0, 0.5, 1, 0.25]);
  const attribute = occlusionAttribute(values, 'float32');
  assert.equal(attribute.array, values);
  assert.equal(attribute.normalized, false);
});

test('unorm8 storage clamps out-of-range values', () => {
  const attribute = occlusionAttribute(new Float32Array([-0.5, 1.5]), 'unorm8');
  assert.deepEqual(Array.from(attribute.array), [0, 255]);
});

test('a vertex count mismatch is refused rather than attached', async () => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  geometry.setIndex([0, 1, 2]);
  assert.equal(await bakeAndAttachOcclusionForGeometry(geometry), false);
  assert.equal(geometry.getAttribute(BAKED_OCCLUSION_ATTRIBUTE), undefined);
});

describe('kept loader meshes', () => {
  it('drops the kept mesh when the geometry is no longer the mesh the loader produced', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    rememberKeptMesh(geometry, 'm7');
    assert.deepEqual(keptMeshForGeometry(geometry), { meshId: 'm7', positions });

    // A repair installs a new position attribute: same geometry, different mesh.
    geometry.setAttribute('position', new THREE.BufferAttribute(positions.slice(), 3));
    assert.equal(keptMeshForGeometry(geometry), null, 'a replaced position array invalidates it');

    // A clone is another geometry, with arrays of its own.
    const clone = geometry.clone();
    assert.equal(keptMeshForGeometry(clone), null, 'a clone is not the loaded mesh');

    // And a geometry the loader never touched has no kept mesh to use.
    assert.equal(keptMeshForGeometry(new THREE.BufferGeometry()), null);
  });

  it('goes stale when a prep pass reorders the mesh after the loader recorded it', () => {
    const positions = new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      2, 0, 0, 3, 0, 0, 2, 1, 0,
    ]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    rememberKeptMesh(geometry, 'm11');
    assert.equal(keptMeshForGeometry(geometry)?.meshId, 'm11');

    // What a classify pass does (`applyRepairedMesh`): same vertex count, the
    // vertices in a different order. The count alone cannot tell them apart, so the
    // array identity is the whole guard.
    const reordered = new Float32Array(positions);
    reordered.set(positions.subarray(9), 0);
    reordered.set(positions.subarray(0, 9), 9);
    geometry.setAttribute('position', new THREE.BufferAttribute(reordered, 3));
    assert.equal(
      keptMeshForGeometry(geometry),
      null,
      'a reordered mesh must be uploaded, not baked in the loader\'s order',
    );
  });

  it('keeps the kept mesh through an in-place translate', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    rememberKeptMesh(geometry, 'm5');

    // Centering translates the same buffer, and occlusion does not change when the
    // whole mesh moves.
    geometry.translate(0, -1, 0);
    assert.equal(keptMeshForGeometry(geometry)?.meshId, 'm5');
  });
});
