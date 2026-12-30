import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  INITIAL_SCENE_SELECTION,
  getSceneSelectionServerSnapshot,
  getSceneSelectionSnapshot,
  resetSceneSelectionForTest,
  setSceneSelection,
  subscribeToSceneSelection,
} from '../sceneSelectionStore';

describe('sceneSelectionStore', () => {
  beforeEach(() => {
    resetSceneSelectionForTest();
  });

  it('starts with nothing selected in prepare mode', () => {
    const state = getSceneSelectionSnapshot();
    assert.deepEqual(state.selectedModelIds, []);
    assert.equal(state.activeModelId, null);
    assert.equal(state.mode, 'prepare');
  });

  it('serves a stable server snapshot so hydration matches the server render', () => {
    const first = getSceneSelectionServerSnapshot();
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    const second = getSceneSelectionServerSnapshot();
    assert.equal(first, second);
    assert.equal(first, INITIAL_SCENE_SELECTION);
  });

  it('publishes a selection and notifies subscribers once', () => {
    let notifications = 0;
    const unsubscribe = subscribeToSceneSelection(() => {
      notifications += 1;
    });

    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });

    assert.equal(notifications, 1);
    assert.deepEqual(getSceneSelectionSnapshot().selectedModelIds, ['apple']);
    assert.equal(getSceneSelectionSnapshot().activeModelId, 'apple');
    unsubscribe();
  });

  it('leaves the fields a partial write omits alone', () => {
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple', 'boat'] });
    setSceneSelection({ mode: 'support' });

    const state = getSceneSelectionSnapshot();
    assert.equal(state.mode, 'support');
    assert.equal(state.activeModelId, 'apple');
    assert.deepEqual(state.selectedModelIds, ['apple', 'boat']);
  });

  it('clears the active model when a write passes null', () => {
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    setSceneSelection({ activeModelId: null, selectedModelIds: [] });

    const state = getSceneSelectionSnapshot();
    assert.equal(state.activeModelId, null);
    assert.deepEqual(state.selectedModelIds, []);
  });

  it('does not notify when a write changes nothing', () => {
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'], mode: 'prepare' });

    let notifications = 0;
    const unsubscribe = subscribeToSceneSelection(() => {
      notifications += 1;
    });
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'], mode: 'prepare' });

    assert.equal(notifications, 0, 'an identical write should not wake consumers');
    unsubscribe();
  });

  it('keeps the snapshot reference stable across an unchanged write', () => {
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    const before = getSceneSelectionSnapshot();
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    assert.equal(getSceneSelectionSnapshot(), before);
  });

  it('treats a reordered selection of the same ids as a change', () => {
    setSceneSelection({ selectedModelIds: ['apple', 'boat'] });
    let notifications = 0;
    const unsubscribe = subscribeToSceneSelection(() => {
      notifications += 1;
    });
    setSceneSelection({ selectedModelIds: ['boat', 'apple'] });

    assert.equal(notifications, 1);
    assert.deepEqual(getSceneSelectionSnapshot().selectedModelIds, ['boat', 'apple']);
    unsubscribe();
  });

  it('carries a mode switch without disturbing the selection', () => {
    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    setSceneSelection({ mode: 'support' });
    setSceneSelection({ mode: 'prepare' });

    const state = getSceneSelectionSnapshot();
    assert.equal(state.mode, 'prepare');
    assert.equal(state.activeModelId, 'apple');
  });

  it('restores the selection an undo resolves to', () => {
    // The shape of the undo path: the model an entry was made on is selected
    // again, which the manager publishes through the same write.
    setSceneSelection({ activeModelId: 'boat', selectedModelIds: ['boat'] });

    const seen: (string | null)[] = [];
    const unsubscribe = subscribeToSceneSelection(() => {
      seen.push(getSceneSelectionSnapshot().activeModelId);
    });

    setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });

    assert.deepEqual(seen, ['apple']);
    assert.deepEqual(getSceneSelectionSnapshot().selectedModelIds, ['apple']);
    unsubscribe();
  });

  it('stops notifying an unsubscribed listener', () => {
    let notifications = 0;
    const unsubscribe = subscribeToSceneSelection(() => {
      notifications += 1;
    });
    unsubscribe();
    setSceneSelection({ activeModelId: 'apple' });

    assert.equal(notifications, 0);
  });
});
