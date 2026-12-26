import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
  bakeAndAttachOcclusionForGeometry,
  bakeClientForLoad,
  bakeOcclusionForGeometry,
  rememberKeptMesh,
  setBakedOcclusionIntensity,
} from '../bakedOcclusion';
import { installFakeWindow } from '../../../utils/__tests__/helpers/fakeWindow';

/**
 * The native side of the bake: a kept mesh (`m…`) answers 0.5 a vertex, an uploaded
 * one (`u…`) answers 0.25, so a test can tell which path a bake took.
 */
const calls: Array<{ cmd: string; args: unknown }> = [];
const dropped: string[] = [];
let uploads = 0;
const invoke = async (cmd: string, args?: unknown) => {
  calls.push({ cmd, args });
  switch (cmd) {
    case 'ao_available':
      return true;
    case 'mesh_store_open_client':
      return 0;
    case 'mesh_store_drop':
      dropped.push(...(args as { meshIds: string[] }).meshIds);
      return 1;
    case 'mesh_store_put':
      uploads += 1;
      return `u${uploads}`;
    case 'bake_vertex_occlusion': {
      const { meshId, expectedVertices } = args as { meshId: string; expectedVertices: number };
      return new Float32Array(expectedVertices).fill(meshId.startsWith('m') ? 0.5 : 0.25).buffer;
    }
    default:
      throw new Error(`unexpected command ${cmd}`);
  }
};
const restoreWindow = installFakeWindow({ __TAURI_INTERNALS__: { invoke } });
test.after(() => restoreWindow());

function triangle(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2]), 1));
  return geometry;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const bakesOf = (prefix: string) => calls.filter(
  (call) => call.cmd === 'bake_vertex_occlusion' && (call.args as { meshId: string }).meshId.startsWith(prefix),
);

test('a loader is told to keep the mesh only when a bake will follow', async () => {
  const client = await bakeClientForLoad();
  assert.equal(typeof client, 'string');
  setBakedOcclusionIntensity(0);
  try {
    assert.equal(await bakeClientForLoad(), undefined, 'with the slider at zero nothing is baked');
  } finally {
    setBakedOcclusionIntensity(0.85);
  }
});

test('a kept mesh is baked by its id once; the next bake uploads the geometry', async () => {
  const geometry = triangle();
  rememberKeptMesh(geometry, 'm1');

  assert.deepEqual(Array.from((await bakeOcclusionForGeometry(geometry))!), [0.5, 0.5, 0.5]);
  assert.deepEqual(bakesOf('m').at(-1)?.args, { meshId: 'm1', expectedVertices: 3 });

  const before = bakesOf('m').length;
  assert.deepEqual(Array.from((await bakeOcclusionForGeometry(geometry))!), [0.25, 0.25, 0.25]);
  assert.equal(bakesOf('m').length, before, 'the bake took the kept mesh; it is not named twice');
  assert.deepEqual(bakesOf('u').at(-1)?.args, { meshId: `u${uploads}`, expectedVertices: 3 });
});

test('a geometry that moved on is uploaded and drops its kept mesh', async () => {
  const geometry = triangle();
  rememberKeptMesh(geometry, 'm2');
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));

  const before = bakesOf('m').length;
  assert.deepEqual(Array.from((await bakeOcclusionForGeometry(geometry))!), [0.25, 0.25, 0.25]);
  assert.equal(bakesOf('m').length, before);
  await settle();
  assert.ok(dropped.includes('m2'), 'no bake can use it, so the store lets it go');
});

test('a geometry that will not be baked drops its kept mesh', async () => {
  const geometry = triangle();
  rememberKeptMesh(geometry, 'm3');
  setBakedOcclusionIntensity(0);
  try {
    assert.equal(await bakeAndAttachOcclusionForGeometry(geometry), false);
  } finally {
    setBakedOcclusionIntensity(0.85);
  }
  await settle();
  assert.ok(dropped.includes('m3'));
});
