import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { bakeOcclusionForGeometry } from '../bakedOcclusion';
import { rememberResidentMesh } from '../../../utils/residentMesh';
import { installFakeWindow } from '../../../utils/__tests__/helpers/fakeWindow';

const baked: string[] = [];
let uploads = 0;
const invoke = async (cmd: string, args?: unknown) => {
  switch (cmd) {
    case 'ao_available':
      return true;
    case 'mesh_store_open_client':
      return 0;
    case 'mesh_store_put':
      uploads += 1;
      return `u${uploads}`;
    case 'bake_vertex_occlusion': {
      const { meshId, expectedVertices } = args as { meshId: string; expectedVertices: number };
      baked.push(meshId);
      return new Float32Array(expectedVertices).fill(0.5).buffer;
    }
    default:
      throw new Error(`unexpected command ${cmd}`);
  }
};
const restoreWindow = installFakeWindow({ __TAURI_INTERNALS__: { invoke } });
test.after(() => restoreWindow());

test('a resident geometry is baked by its id, and an edited one is uploaded first', async () => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2]), 1));
  rememberResidentMesh(geometry, 'r1');

  assert.deepEqual(Array.from((await bakeOcclusionForGeometry(geometry))!), [0.5, 0.5, 0.5]);
  assert.deepEqual(baked, ['r1']);
  assert.equal(uploads, 0);

  geometry.getAttribute('position').needsUpdate = true;
  await bakeOcclusionForGeometry(geometry);
  assert.equal(uploads, 1, 'the resident copy no longer matches the edited geometry');
  assert.deepEqual(baked, ['r1', 'u1']);
});
