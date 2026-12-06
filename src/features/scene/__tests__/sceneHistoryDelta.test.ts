import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
  applyModelDelta,
  diffSceneStates,
  isEmptySceneDelta,
  type SceneState,
} from '../sceneHistoryDelta';
import type { LoadedModel } from '../useSceneCollectionManager';

function model(id: string, overrides: Partial<LoadedModel> = {}): LoadedModel {
  const geometry = new THREE.BufferGeometry();
  return {
    id,
    name: id,
    fileUrl: '',
    geometry: {
      geometry,
      bbox: new THREE.Box3(),
      center: new THREE.Vector3(),
      size: new THREE.Vector3(),
      flatteningPlanes: [],
    },
    transform: {
      position: new THREE.Vector3(),
      rotation: new THREE.Euler(),
      scale: new THREE.Vector3(1, 1, 1),
    },
    visible: true,
    color: '#a3a3a3',
    polygonCount: 0,
    ...overrides,
  };
}

function scene(models: LoadedModel[]): SceneState {
  return { models, activeModelId: null, selectedModelIds: [] };
}

test('a moved model records only its transform, and undo and redo restore it', () => {
  const a = model('a');
  const moved = { ...a, transform: { ...a.transform, position: new THREE.Vector3(5, 0, 0) } };
  const delta = diffSceneStates(scene([a]), scene([moved]));

  assert.deepEqual(delta.changed.map((change) => Object.keys(change.before)), [['transform']]);
  assert.equal(delta.added.length + delta.removed.length, 0);

  const undone = applyModelDelta([moved], delta, 'undo');
  assert.equal(undone[0].transform.position.x, 0);
  assert.equal(undone[0].geometry, a.geometry);
  const redone = applyModelDelta(undone, delta, 'redo');
  assert.equal(redone[0].transform.position.x, 5);
});

test('an added model is removed on undo and put back at its index on redo', () => {
  const a = model('a');
  const c = model('c');
  const b = model('b');
  const delta = diffSceneStates(scene([a, c]), scene([a, b, c]));

  assert.deepEqual(delta.added.map((entry) => [entry.model.id, entry.index]), [['b', 1]]);
  const undone = applyModelDelta([a, b, c], delta, 'undo');
  assert.deepEqual(undone.map((entry) => entry.id), ['a', 'c']);
  const redone = applyModelDelta(undone, delta, 'redo');
  assert.deepEqual(redone.map((entry) => entry.id), ['a', 'b', 'c']);
  assert.equal(redone[1].geometry, b.geometry);
});

test('removed models come back at their indexes on undo', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => model(id));
  const delta = diffSceneStates(scene([a, b, c, d]), scene([b, d]));

  assert.deepEqual(delta.removed.map((entry) => [entry.model.id, entry.index]), [['a', 0], ['c', 2]]);
  assert.deepEqual(applyModelDelta([b, d], delta, 'undo').map((entry) => entry.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(applyModelDelta([a, b, c, d], delta, 'redo').map((entry) => entry.id), ['b', 'd']);
});

test('a colour change records the colour alone', () => {
  const a = model('a');
  const delta = diffSceneStates(scene([a]), scene([{ ...a, color: '#ff0000' }]));

  assert.deepEqual(delta.changed, [{ id: 'a', before: { color: '#a3a3a3' }, after: { color: '#ff0000' } }]);
  assert.equal(applyModelDelta([{ ...a, color: '#ff0000' }], delta, 'undo')[0].color, '#a3a3a3');
});

test('a field set where it was absent is cleared again on undo', () => {
  const a = model('a');
  const delta = diffSceneStates(scene([a]), scene([{ ...a, plateId: 'p2' }]));

  const undone = applyModelDelta([{ ...a, plateId: 'p2' }], delta, 'undo');
  assert.equal(undone[0].plateId, undefined);
});

test('identical states make an empty delta', () => {
  const a = model('a');
  const copy = { ...a, transform: { position: a.transform.position.clone(), rotation: a.transform.rotation.clone(), scale: a.transform.scale.clone() } };
  const delta = diffSceneStates(scene([a]), scene([copy]));

  assert.equal(isEmptySceneDelta(delta), true);
});

test('a selection change alone is not empty', () => {
  const a = model('a');
  const delta = diffSceneStates(scene([a]), { ...scene([a]), activeModelId: 'a', selectedModelIds: ['a'] });

  assert.equal(isEmptySceneDelta(delta), false);
  assert.deepEqual(delta.selection?.before, { activeModelId: null, selectedModelIds: [] });
});
