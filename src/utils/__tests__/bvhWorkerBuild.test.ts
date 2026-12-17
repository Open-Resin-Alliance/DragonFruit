import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

import { BVH_OPTIONS } from '../bvh';
import { adoptBvh, buildBvh, bvhBuildRequest } from '../bvhWorkerBuild';

/** What a worker hands back, after the request and the response have crossed the thread. */
function builtOffThread(geometry: THREE.BufferGeometry): void {
  const request = bvhBuildRequest(geometry);
  assert.ok(request, 'an indexed Float32 geometry makes a request');
  adoptBvh(geometry, buildBvh(structuredClone(request)));
}

function bytes(buffers: ArrayBuffer[]): Uint8Array[] {
  return buffers.map((buffer) => new Uint8Array(buffer));
}

test('the worker builds the tree accelerateGeometry builds, and the geometry keeps its arrays', () => {
  const geometry = new THREE.TorusKnotGeometry(10, 3, 160, 24);
  const reference = geometry.clone();
  const expected = MeshBVH.serialize(new MeshBVH(reference, BVH_OPTIONS)) as ReturnType<typeof MeshBVH.serialize>
    & { indirectBuffer: Uint32Array | null };
  const positions = geometry.getAttribute('position').array;
  const index = geometry.getIndex()!.array;
  const indexBefore = index.slice();

  builtOffThread(geometry);

  const tree = geometry.boundsTree;
  assert.ok(tree, 'the geometry carries a tree');
  const actual = MeshBVH.serialize(tree) as typeof expected;
  assert.deepEqual(bytes(actual.roots), bytes(expected.roots));
  assert.ok(expected.indirectBuffer, 'BVH_OPTIONS builds an indirect tree');
  assert.deepEqual(actual.indirectBuffer, expected.indirectBuffer);
  assert.equal(geometry.getAttribute('position').array, positions, 'positions are the geometry\'s own');
  assert.equal(geometry.getIndex()!.array, index, 'the index is the geometry\'s own');
  assert.deepEqual(index, indexBefore, 'the index is left in its order');
  assert.ok(geometry.boundingBox?.equals(reference.boundingBox!), 'the bounding box is the one the tree sets');
});

test('groups and a draw range reach the worker, so the tree covers what the main thread\'s covers', () => {
  const geometry = new THREE.TorusKnotGeometry(10, 3, 64, 12);
  geometry.addGroup(0, 900, 0);
  geometry.addGroup(900, 900, 1);
  geometry.setDrawRange(0, 1800);
  const expected = MeshBVH.serialize(new MeshBVH(geometry.clone(), BVH_OPTIONS)) as ReturnType<typeof MeshBVH.serialize>
    & { indirectBuffer: Uint32Array | null };
  const unranged = geometry.clone();
  unranged.setDrawRange(0, Infinity);
  const wholeMesh = MeshBVH.serialize(new MeshBVH(unranged, BVH_OPTIONS));
  assert.notDeepEqual(bytes(expected.roots), bytes(wholeMesh.roots), 'the draw range changes the tree');

  builtOffThread(geometry);

  const actual = MeshBVH.serialize(geometry.boundsTree!) as typeof expected;
  assert.deepEqual(bytes(actual.roots), bytes(expected.roots));
  assert.deepEqual(actual.indirectBuffer, expected.indirectBuffer);
});

test('a ray through the adopted tree hits the triangle the main-thread tree hits', () => {
  const geometry = new THREE.TorusKnotGeometry(10, 3, 160, 24);
  const reference = new MeshBVH(geometry.clone(), BVH_OPTIONS);
  builtOffThread(geometry);

  const positions = geometry.getAttribute('position');
  for (const vertex of [0, 1500, 3000]) {
    // From well outside, aimed at a vertex of the mesh, so the ray hits it.
    const target = new THREE.Vector3().fromBufferAttribute(positions, vertex);
    const origin = target.clone().multiplyScalar(4).add(new THREE.Vector3(0, 0, 30));
    const ray = new THREE.Ray(origin, target.clone().sub(origin).normalize());
    const expected = reference.raycastFirst(ray, THREE.DoubleSide);
    const actual = geometry.boundsTree!.raycastFirst(ray, THREE.DoubleSide);
    assert.ok(expected, 'the reference ray hits the mesh');
    assert.equal(actual?.faceIndex, expected.faceIndex);
    assert.ok(actual.point.equals(expected.point));
  }
});
