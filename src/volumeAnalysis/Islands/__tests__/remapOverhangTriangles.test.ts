import assert from 'node:assert';
import * as THREE from 'three';
import { remapOverhangTriangleIds } from '../remapOverhangTriangles';
import type { OverhangRegion } from '../types';

const geometry = new THREE.BufferGeometry();
geometry.setAttribute('position', new THREE.Float32BufferAttribute([
  0, 0, 0, 1, 0, 0, 0, 1, 0,
  0, 0, 1, 1, 0, 1, 0, 1, 1,
], 3));
// Render order is the reverse of the scan order.
geometry.setIndex([3, 4, 5, 0, 1, 2]);

const region: OverhangRegion = {
  triangleIds: [0, 1],
  triangleCentroids: [[-1 / 6, -1 / 6, 0.5], [-1 / 6, -1 / 6, -0.5]],
  areaMm2: 1,
  projectedAreaMm2: 1,
  angleDeg: 0,
  normal: [0, 0, -1],
  xyMin: [0, 0],
  xyMax: [1, 1],
  minZ: 0,
  maxZ: 1,
  footprint: { width: 1, height: 1, originX: 0, originY: 0, pxMm: 1, data: [1], surfaceZ: [0] },
};

const [remapped] = remapOverhangTriangleIds(
  [region],
  geometry,
  { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
);
assert.deepEqual(remapped.triangleIds, [0, 1], 'ids follow the rendered index order');

// A loader that reordered the mesh: id 0's centroid belongs to rendered
// triangle 1, so the sample check must fall through to the full map.
const reordered: OverhangRegion = {
  ...region,
  triangleIds: [0],
  triangleCentroids: [[-1 / 6, -1 / 6, -0.5]],
};
const [remappedReordered] = remapOverhangTriangleIds(
  [reordered],
  geometry,
  { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
);
assert.deepEqual(remappedReordered.triangleIds, [1], 'a reordered mesh still gets remapped');

// The staged scan read this geometry's own triangles, so its ids are trusted.
const [trusted] = remapOverhangTriangleIds(
  [reordered],
  geometry,
  { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
  { idsIndexGeometry: true },
);
assert.equal(trusted, reordered, 'a staged scan skips the map entirely');

// Most centroids unmappable (reordered + wrong ids): never reuse the raw scan
// ids, or the placement sampler would filter hits to unrelated faces.
const unmappable: OverhangRegion = {
  ...region,
  triangleIds: [0, 1],
  triangleCentroids: [[99, 99, 99], [98, 98, 98]],
};
const [dropped] = remapOverhangTriangleIds(
  [unmappable],
  geometry,
  { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
);
assert.deepEqual(dropped.triangleIds, [], 'unverified ids are dropped for the footprint fallback');

// Partial resolution also cannot describe the whole region, so it falls back.
const partiallyMappable: OverhangRegion = {
  ...region,
  triangleIds: [0, 1],
  triangleCentroids: [[-1 / 6, -1 / 6, -0.5], [99, 99, 99]],
};
const [partial] = remapOverhangTriangleIds(
  [partiallyMappable],
  geometry,
  { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
);
assert.deepEqual(partial.triangleIds, [], 'a partial remap falls back instead of shading a subset');
