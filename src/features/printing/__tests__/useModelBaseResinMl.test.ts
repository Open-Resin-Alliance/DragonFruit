import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { resinVolumeCacheKey, resinVolumeGeometryInputs } from '../modelResinVolume';
import { sumScaledResinMl, type BaseResinMlLookup, type ResinEstimateModel } from '../useModelBaseResinMl';

function model(geometry: THREE.BufferGeometry, scale = { x: 1, y: 1, z: 1 }): ResinEstimateModel {
  return { geometry: { geometry }, transform: { scale } };
}

describe('resinVolumeCacheKey', () => {
  it('matches the key the measurement uses, without pinning the source key', () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const key = resinVolumeCacheKey(geometry);
    assert.equal(geometry.userData.resinVolumeSourceKey, undefined);
    assert.equal(resinVolumeGeometryInputs(geometry)?.cacheKey, key);
  });

  it('changes when the positions are edited in place', () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const before = resinVolumeCacheKey(geometry);
    geometry.getAttribute('position').needsUpdate = true;
    assert.notEqual(resinVolumeCacheKey(geometry), before);
  });
});

describe('sumScaledResinMl', () => {
  const a = new THREE.BufferGeometry();
  const b = new THREE.BufferGeometry();
  const lookup = (values: Map<THREE.BufferGeometry, number | null>): BaseResinMlLookup => (geometry) => values.get(geometry);

  it('scales each base volume by its model', () => {
    const sum = sumScaledResinMl([model(a, { x: 2, y: 1, z: 1 }), model(b, { x: -1, y: 1, z: 3 })], lookup(new Map([[a, 1], [b, 2]])));
    assert.deepEqual(sum, { ml: 8, pending: false });
  });

  it('flags a model that is still being measured', () => {
    const sum = sumScaledResinMl([model(a), model(b)], lookup(new Map([[a, 1]])));
    assert.deepEqual(sum, { ml: 1, pending: true });
  });

  it('is unknown when no model has a finite volume', () => {
    assert.deepEqual(sumScaledResinMl([model(a)], lookup(new Map([[a, null]]))), { ml: null, pending: false });
  });
});
