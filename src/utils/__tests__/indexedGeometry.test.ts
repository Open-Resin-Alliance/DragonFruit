import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { decodeDfim } from '../dfim';
import {
  encodeGeometryDfim,
  extractTriangleRange,
  geometryFromIndexedMesh,
  indexedMeshFromGeometry,
  transformedIndexedMesh,
  weldExactGeometry,
  weldExactPositions,
} from '../indexedGeometry';

const QUAD_SOUP = new Float32Array([
  0, 0, 0, 1, 0, 0, 0, 1, 0,
  0, 1, 0, 1, 0, 0, 1, 1, 0,
]);

test('weldExactPositions welds a two-triangle quad into four vertices in first-occurrence order', () => {
  const mesh = weldExactPositions(QUAD_SOUP);
  assert.deepEqual(mesh.positions, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]));
  assert.deepEqual(mesh.index, new Uint32Array([0, 1, 2, 2, 1, 3]));
});

test('weldExactPositions merges -0 with 0 and keeps adjacent floats apart', () => {
  const next = new Float32Array([1 + 2 ** -23])[0];
  const mesh = weldExactPositions(new Float32Array([
    0, 0, 0, 1, 0, 0, 1, 1, 0,
    -0, 0, -0, 1, 0, 0, next, 1, 0,
  ]));
  assert.deepEqual(mesh.index, new Uint32Array([0, 1, 2, 0, 1, 3]));
  assert.ok(!Object.is(mesh.positions[0], -0));
});

test('weldExactGeometry drops every attribute but position', () => {
  const soup = new THREE.BufferGeometry();
  soup.setAttribute('position', new THREE.BufferAttribute(QUAD_SOUP, 3));
  soup.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(18), 3));
  const welded = weldExactGeometry(soup);
  assert.deepEqual(Object.keys(welded.attributes), ['position']);
  assert.equal(welded.getAttribute('position').count, 4);
  assert.deepEqual(welded.getIndex()!.array, new Uint32Array([0, 1, 2, 2, 1, 3]));
});

test('indexedMeshFromGeometry widens a Uint16 index and refuses an unindexed geometry', () => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  assert.throws(() => indexedMeshFromGeometry(geometry), /indexedMeshFromGeometry: geometry has no index/);
  geometry.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1));
  assert.deepEqual(indexedMeshFromGeometry(geometry).index, new Uint32Array([0, 1, 2]));
});

test('encodeGeometryDfim round-trips through geometryFromIndexedMesh', () => {
  const geometry = geometryFromIndexedMesh(weldExactPositions(QUAD_SOUP));
  const decoded = decodeDfim(encodeGeometryDfim(geometry));
  assert.deepEqual(decoded, indexedMeshFromGeometry(geometry));
  assert.deepEqual(geometry.boundingBox, new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 1, 0)));
});

test('extractTriangleRange keeps triangle order and compacts vertices by first reference', () => {
  const geometry = geometryFromIndexedMesh({
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0, 4, 0, 0]),
    index: new Uint32Array([0, 1, 2, 4, 3, 1, 2, 4, 0]),
  });
  const range = extractTriangleRange(geometry, 1, 3);
  assert.deepEqual(range.getAttribute('position').array, new Float32Array([4, 0, 0, 3, 0, 0, 1, 0, 0, 2, 0, 0, 0, 0, 0]));
  assert.deepEqual(range.getIndex()!.array, new Uint32Array([0, 1, 2, 3, 0, 4]));
});

test('transformedIndexedMesh shares the index unless the matrix mirrors', () => {
  const geometry = geometryFromIndexedMesh(weldExactPositions(QUAD_SOUP));
  const center = new THREE.Vector3(1, 0, 0);

  const moved = transformedIndexedMesh(geometry, new THREE.Matrix4().makeTranslation(0, 0, 5), center);
  assert.equal(moved.index, geometry.getIndex()!.array);
  assert.deepEqual(moved.positions, new Float32Array([-1, 0, 5, 0, 0, 5, -1, 1, 5, 0, 1, 5]));

  const mirrored = transformedIndexedMesh(geometry, new THREE.Matrix4().makeScale(-1, 1, 1), center);
  assert.deepEqual(mirrored.index, new Uint32Array([0, 2, 1, 2, 3, 1]));
  assert.deepEqual(mirrored.positions, new Float32Array([1, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0]));
  assert.deepEqual(geometry.getIndex()!.array, new Uint32Array([0, 1, 2, 2, 1, 3]));
});
