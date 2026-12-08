import assert from 'node:assert';
import * as THREE from 'three';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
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

// B2-Fix1: 2-axis global Euler ('ZYX') rotation matches rendered centroid.
{
  const rot = { x: Math.PI / 4, y: Math.PI / 3, z: 0 };
  const qZyx = quaternionFromGlobalEuler(rot);
  const matZyx = new THREE.Matrix4().compose(
    new THREE.Vector3(0, 0, 0),
    qZyx,
    new THREE.Vector3(1, 1, 1),
  );
  // Rendered triangle 1 is vertices (0,1,2) -> local centroid (-1/6, -1/6, -0.5)
  const tri1World = new THREE.Vector3(-1 / 6, -1 / 6, -0.5).applyMatrix4(matZyx);
  const rotatedReordered: OverhangRegion = {
    ...region,
    triangleIds: [0],
    triangleCentroids: [[tri1World.x, tri1World.y, tri1World.z]],
  };
  const [remappedRotated] = remapOverhangTriangleIds(
    [rotatedReordered],
    geometry,
    { position: { x: 0, y: 0, z: 0 }, rotation: rot, scale: { x: 1, y: 1, z: 1 } },
  );
  assert.deepEqual(
    remappedRotated.triangleIds,
    [1],
    '2-axis extrinsic ZYX rotation must match rendered triangle centroid',
  );
}

// B2-Fix1: out-of-range triangleIds are clamped across idsIndexGeometry, fast-path, and fallback.
{
  const oobTrusted: OverhangRegion = { ...region, triangleIds: [0, 999, -1] };
  const [clampedTrusted] = remapOverhangTriangleIds(
    [oobTrusted],
    geometry,
    { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
    { idsIndexGeometry: true },
  );
  assert.deepEqual(clampedTrusted.triangleIds, [0], 'idsIndexGeometry clamps out-of-range ids');

  const oobNoCentroids: OverhangRegion = { ...region, triangleIds: [0, 999], triangleCentroids: undefined };
  const [clampedNoCentroids] = remapOverhangTriangleIds(
    [oobNoCentroids],
    geometry,
    { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
  );
  assert.deepEqual(
    clampedNoCentroids.triangleIds,
    [0],
    'sampled === 0 must not vacuously trust out-of-range ids',
  );

  const oobFallback: OverhangRegion = {
    ...region,
    triangleIds: [999, 1],
    triangleCentroids: [[99, 99, 99], [88, 88, 88]],
  };
  const [clampedFallback] = remapOverhangTriangleIds(
    [oobFallback],
    geometry,
    { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
  );
  assert.deepEqual(clampedFallback.triangleIds, [1], '< 0.5 fallback clamps out-of-range ids');
}
