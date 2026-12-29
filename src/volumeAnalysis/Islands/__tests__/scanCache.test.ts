import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
  ISLAND_SCAN_DEFAULTS,
  islandScanCacheKey,
  islandScanPhysicsKey,
  readOrTransformCachedIslandScan,
  rigidTransformCachedIslandScan,
  writeMappedIslandScanForPhysics,
  type CachedIslandScan,
} from '../scanCache';
import type { DetectedIsland } from '../types';

const baseSettings = {
  layerHeightMm: 0.05,
  ...ISLAND_SCAN_DEFAULTS,
  hasRaft: false,
};

const baseTransform = {
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
};

test('islandScanPhysicsKey is invariant under XY translation and Z yaw, but sensitive to tilt and scale', () => {
  const k0 = islandScanPhysicsKey({
    modelId: 'm1',
    geometryUuid: 'g1',
    transform: baseTransform,
    settings: baseSettings,
  });
  const kMoved = islandScanPhysicsKey({
    modelId: 'm1',
    geometryUuid: 'g1',
    transform: {
      position: { x: 25, y: -12, z: 0 },
      rotation: { x: 0, y: 0, z: Math.PI / 2 },
      scale: { x: 1, y: 1, z: 1 },
    },
    settings: baseSettings,
  });
  const kTilted = islandScanPhysicsKey({
    modelId: 'm1',
    geometryUuid: 'g1',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0.25, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    },
    settings: baseSettings,
  });
  const kScaled = islandScanPhysicsKey({
    modelId: 'm1',
    geometryUuid: 'g1',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1.5, y: 1.5, z: 1.5 },
    },
    settings: baseSettings,
  });

  assert.equal(k0, kMoved);
  assert.notEqual(k0, kTilted);
  assert.notEqual(k0, kScaled);
});

test('both cache keys change when the overhang self-support angle changes', () => {
  const shallow = { ...baseSettings, overhangSelfSupportAngleDeg: 45 };
  const steep = { ...baseSettings, overhangSelfSupportAngleDeg: 40 };
  const keyArgs = { modelId: 'm-angle', geometryUuid: 'g-angle', transform: baseTransform };

  assert.notEqual(
    islandScanCacheKey({ ...keyArgs, settings: shallow }),
    islandScanCacheKey({ ...keyArgs, settings: steep }),
  );
  assert.notEqual(
    islandScanPhysicsKey({ ...keyArgs, settings: shallow }),
    islandScanPhysicsKey({ ...keyArgs, settings: steep }),
  );
  assert.equal(
    islandScanCacheKey({ ...keyArgs, settings: shallow }),
    islandScanCacheKey({ ...keyArgs, settings: { ...shallow } }),
  );
});

test('rigidTransformCachedIslandScan shifts and yaw-rotates mapped islands accurately', () => {
  const island: DetectedIsland = {
    id: 'o0',
    source: 'overhang',
    contact: new THREE.Vector3(10, 0, 5),
    baseZ: 5,
    surfaceNormal: { x: 1, y: 0, z: -0.5 },
    dragDirDeg: 0,
    contactVoxels: { xy: new Float32Array([10, 0]), z: new Float32Array([5]), count: 1 },
  };
  const scan: Extract<CachedIslandScan, { kind: 'client' }> = {
    kind: 'client',
    voxel: [],
    minima: [],
    overhang: [island],
    toppleCoverage: false,
    dragTotalMm3: 100,
  };

  const shifted = rigidTransformCachedIslandScan(
    scan,
    { x: 0, y: 0, yawRad: 0 },
    { x: 5, y: -3, yawRad: Math.PI / 2 },
  ) as Extract<CachedIslandScan, { kind: 'client' }>;

  assert.ok(shifted);
  const out = shifted.overhang[0];
  assert.ok(Math.abs(out.contact.x - 5) < 1e-6);
  assert.ok(Math.abs(out.contact.y - 7) < 1e-6);
  assert.equal(out.contact.z, 5);
  assert.ok(Math.abs((out.surfaceNormal?.x ?? 0) - 0) < 1e-6);
  assert.ok(Math.abs((out.surfaceNormal?.y ?? 0) - 1) < 1e-6);
  assert.ok(Math.abs((out.dragDirDeg ?? 0) - 90) < 1e-6);
  assert.equal(out.contactVoxels?.z, island.contactVoxels?.z);
});

test('readOrTransformCachedIslandScan serves rigid horizontal moves from physics cache', () => {
  const physicsKey = islandScanPhysicsKey({
    modelId: 'm-cache',
    geometryUuid: 'g-cache',
    transform: baseTransform,
    settings: baseSettings,
  });
  const mapped: Extract<CachedIslandScan, { kind: 'client' }> = {
    kind: 'client',
    voxel: [],
    minima: [],
    overhang: [{
      id: 'o1',
      source: 'overhang',
      contact: new THREE.Vector3(2, 3, 8),
      baseZ: 8,
    }],
    toppleCoverage: false,
    dragTotalMm3: 0,
  };
  writeMappedIslandScanForPhysics(physicsKey, { x: 0, y: 0, yawRad: 0 }, mapped);

  const movedTransform = {
    position: { x: 10, y: 20, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  };
  const movedCacheKey = islandScanCacheKey({
    modelId: 'm-cache',
    geometryUuid: 'g-cache',
    transform: movedTransform,
    settings: baseSettings,
  });
  const hit = readOrTransformCachedIslandScan(movedCacheKey, physicsKey, { x: 10, y: 20, yawRad: 0 }) as Extract<CachedIslandScan, { kind: 'client' }>;
  assert.ok(hit);
  assert.equal(hit.overhang[0].contact.x, 12);
  assert.equal(hit.overhang[0].contact.y, 23);
  assert.equal(hit.overhang[0].contact.z, 8);
});

test('readOrTransformCachedIslandScan shifts lifted-to-lifted Z moves and invalidates across the plate', () => {
  const liftedTransform = {
    position: { x: 0, y: 0, z: 5 },
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  };
  const physicsKey = islandScanPhysicsKey({
    modelId: 'm-lift',
    geometryUuid: 'g-lift',
    transform: liftedTransform,
    settings: baseSettings,
  });
  const mapped: Extract<CachedIslandScan, { kind: 'client' }> = {
    kind: 'client',
    voxel: [],
    minima: [],
    overhang: [{
      id: 'o1',
      source: 'overhang',
      contact: new THREE.Vector3(2, 3, 5),
      baseZ: 5,
      rawBaseZ: 4.95,
      maxZ: 7,
      perimeterLoops: [[[2, 3, 5], [4, 3, 6]]],
      subApexes: [{ x: 2.5, y: 3.5, z: 5.2 }],
      contactVoxels: { xy: new Float32Array([2, 3]), z: new Float32Array([5]), count: 1 },
    }],
    toppleCoverage: false,
    dragTotalMm3: 0,
  };
  writeMappedIslandScanForPhysics(physicsKey, { x: 0, y: 0, z: 5, yawRad: 0 }, mapped);

  const liftedMoreKey = islandScanCacheKey({
    modelId: 'm-lift',
    geometryUuid: 'g-lift',
    transform: { ...liftedTransform, position: { x: 0, y: 0, z: 8 } },
    settings: baseSettings,
  });
  const hit = readOrTransformCachedIslandScan(liftedMoreKey, physicsKey, { x: 0, y: 0, z: 8, yawRad: 0 }) as Extract<CachedIslandScan, { kind: 'client' }>;
  assert.ok(hit);
  assert.equal(hit.overhang[0].contact.z, 8);
  assert.equal(hit.overhang[0].baseZ, 8);
  assert.equal(hit.overhang[0].rawBaseZ, 7.95);
  assert.equal(hit.overhang[0].maxZ, 10);
  assert.equal(hit.overhang[0].perimeterLoops?.[0][0][2], 8);
  assert.equal(hit.overhang[0].subApexes?.[0].z, 8.2);
  assert.equal(hit.overhang[0].contactVoxels?.z?.[0], 8);

  const droppedKey = islandScanCacheKey({
    modelId: 'm-lift',
    geometryUuid: 'g-lift',
    transform: { ...liftedTransform, position: { x: 0, y: 0, z: 0 } },
    settings: baseSettings,
  });
  const miss = readOrTransformCachedIslandScan(droppedKey, physicsKey, { x: 0, y: 0, z: 0, yawRad: 0 });
  assert.equal(miss, null);
});

test('rigidTransformCachedIslandScan returns null when starting on the plate and lifting', () => {
  const onPlate: Extract<CachedIslandScan, { kind: 'client' }> = {
    kind: 'client',
    voxel: [{
      id: 'v1',
      source: 'voxel',
      contact: new THREE.Vector3(0, 0, 0),
      baseZ: 0,
    }],
    minima: [],
    overhang: [],
    toppleCoverage: false,
    dragTotalMm3: 0,
  };
  assert.equal(
    rigidTransformCachedIslandScan(onPlate, { x: 0, y: 0, z: 0, yawRad: 0 }, { x: 0, y: 0, z: 5, yawRad: 0 }),
    null,
  );
});
