import assert from 'node:assert/strict';
import test from 'node:test';
import { act, useSyncExternalStore } from 'react';
import {
  getSceneSelectionServerSnapshot,
  getSceneSelectionSnapshot,
  resetSceneSelectionForTest,
  setSceneSelection,
  subscribeToSceneSelection,
} from '@/features/scene/sceneSelectionStore';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

/** A consumer shaped like the ones that will read the store in #1140 and after. */
function SelectionReadout({ onRender }: { onRender?: () => void }) {
  const state = useSyncExternalStore(
    subscribeToSceneSelection,
    getSceneSelectionSnapshot,
    getSceneSelectionServerSnapshot,
  );
  onRender?.();
  return (
    <div>
      <span data-testid="mode">{state.mode}</span>
      <span data-testid="active">{state.activeModelId ?? 'none'}</span>
      <span data-testid="selected">{state.selectedModelIds.join(',') || 'empty'}</span>
    </div>
  );
}

const read = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-testid="${id}"]`)?.textContent ?? '';

test('a mounted consumer renders the store and follows its writes', async () => {
  resetSceneSelectionForTest();
  const tree = await renderWithProviders(<SelectionReadout />);
  try {
    await settle(30);
    assert.equal(read(tree.container, 'mode'), 'prepare', 'starts in prepare');
    assert.equal(read(tree.container, 'active'), 'none');
    assert.equal(read(tree.container, 'selected'), 'empty');

    await act(async () => {
      setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    });
    assert.equal(read(tree.container, 'active'), 'apple', 'the write reached the DOM');
    assert.equal(read(tree.container, 'selected'), 'apple');

    await act(async () => {
      setSceneSelection({ mode: 'support' });
    });
    assert.equal(read(tree.container, 'mode'), 'support', 'the mode switch reached the DOM');
    assert.equal(read(tree.container, 'active'), 'apple', 'and left the selection alone');
  } finally {
    await tree.unmount();
    resetSceneSelectionForTest();
  }
});

test('an unchanged write does not re-render a consumer', async () => {
  resetSceneSelectionForTest();
  let renders = 0;
  const tree = await renderWithProviders(<SelectionReadout onRender={() => { renders += 1; }} />);
  try {
    await settle(30);
    await act(async () => {
      setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    });
    const afterFirstWrite = renders;

    await act(async () => {
      setSceneSelection({ activeModelId: 'apple', selectedModelIds: ['apple'] });
    });
    assert.equal(renders, afterFirstWrite, 'an identical write did not wake the consumer');
  } finally {
    await tree.unmount();
    resetSceneSelectionForTest();
  }
});

test('a consumer that unmounts stops hearing the store', async () => {
  resetSceneSelectionForTest();
  let renders = 0;
  const tree = await renderWithProviders(<SelectionReadout onRender={() => { renders += 1; }} />);
  await settle(30);
  const beforeUnmount = renders;
  await tree.unmount();

  await act(async () => {
    setSceneSelection({ activeModelId: 'boat', selectedModelIds: ['boat'] });
  });
  assert.equal(renders, beforeUnmount, 'no render after unmount');
  resetSceneSelectionForTest();
});

test('mounting under StrictMode logs no React warning', async () => {
  resetSceneSelectionForTest();
  // Not a hydration test: this harness client-renders, so a mismatch cannot
  // happen here. What it does cover is StrictMode's double render and effects,
  // which a store that returns a fresh snapshot per call would trip.
  const warnings: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { warnings.push(String(args[0])); };
  const tree = await renderWithProviders(<SelectionReadout />);
  try {
    await settle(30);
    const reactWarnings = warnings.filter(
      (text) => /getSnapshot|update depth|not wrapped in act|infinite/i.test(text),
    );
    assert.deepEqual(reactWarnings, [], 'no React warning was logged');
  } finally {
    console.error = consoleError;
    await tree.unmount();
    resetSceneSelectionForTest();
  }
});
