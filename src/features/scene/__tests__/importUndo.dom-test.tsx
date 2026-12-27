import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import test from 'node:test';
import { useEffect } from 'react';
import { i18n } from '@lingui/core';
import { clearHistory, getUndoCount, peekUndo, redo, undo } from '@/history/historyStore';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';
import { useSceneCollectionManager } from '../useSceneCollectionManager';

type Scene = ReturnType<typeof useSceneCollectionManager>;

const CUBE_STL = `solid cube
${[
  [[0, 0, 0], [10, 0, 0], [10, 10, 0]], [[0, 0, 0], [10, 10, 0], [0, 10, 0]],
  [[0, 0, 10], [10, 10, 10], [10, 0, 10]], [[0, 0, 10], [0, 10, 10], [10, 10, 10]],
  [[0, 0, 0], [10, 0, 10], [10, 0, 0]], [[0, 0, 0], [0, 0, 10], [10, 0, 10]],
  [[0, 10, 0], [10, 10, 0], [10, 10, 10]], [[0, 10, 0], [10, 10, 10], [0, 10, 10]],
  [[0, 0, 0], [0, 10, 0], [0, 10, 10]], [[0, 0, 0], [0, 10, 10], [0, 0, 10]],
  [[10, 0, 0], [10, 10, 10], [10, 10, 0]], [[10, 0, 0], [10, 0, 10], [10, 10, 10]],
].map((tri) => `facet normal 0 0 0
outer loop
${tri.map((v) => `vertex ${v.join(' ')}`).join('\n')}
endloop
endfacet`).join('\n')}
endsolid cube
`;

// The importer reads the dropped file back through a `blob:` URL, which happy-dom's fetch
// refuses; the URL is Node's, so Node can resolve it.
const domFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const blob = url.startsWith('blob:') ? resolveObjectURL(url) : undefined;
  return blob ? new Response(await blob.arrayBuffer()) : domFetch(input, init);
}) as typeof fetch;

async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for ${label}`);
    await settle(20);
  }
}

test('an import is an undo step, so undoing it leaves later and earlier edits alone', async () => {
  const ref: { scene: Scene | null } = { scene: null };
  function Probe() {
    const scene = useSceneCollectionManager();
    useEffect(() => {
      ref.scene = scene;
    });
    return null;
  }
  const tree = await renderWithProviders(<Probe />);
  const scene = () => {
    assert.ok(ref.scene, 'scene manager mounted');
    return ref.scene;
  };
  const ids = () => scene().models.map((model) => model.id);
  const xOf = (id: string) => scene().models.find((model) => model.id === id)?.transform.position.x;

  try {
    clearHistory();
    await scene().loadFiles([new File([CUBE_STL], 'a.stl', { type: 'model/stl' })]);
    await waitFor(() => scene().models.length === 1, 'A to load');
    await settle(50);
    const a = ids()[0];
    const importedX = xOf(a);
    assert.ok(importedX !== undefined);

    const before = scene().models[0].transform;
    const after = { position: before.position.clone().setX(importedX + 7), rotation: before.rotation.clone(), scale: before.scale.clone() };
    scene().updateModelTransform(a, after);
    scene().commitModelTransformHistory(a, before, after);
    await settle(50);
    assert.equal(xOf(a), importedX + 7, 'A moved');

    await scene().loadFiles([new File([CUBE_STL], 'b.stl', { type: 'model/stl' })]);
    await waitFor(() => scene().models.length === 2, 'B to load');
    await settle(50);
    const b = ids().find((id) => id !== a);
    assert.ok(b);
    assert.equal(getUndoCount(), 3, 'import A, move A, import B');
    const top = peekUndo()?.description;
    assert.ok(top);
    assert.ok(i18n._(top).startsWith('Import'), 'the step is named after the import');

    undo();
    await waitFor(() => scene().models.length === 1, 'undo to remove B');
    await settle(20);
    assert.deepEqual(ids(), [a]);
    assert.equal(xOf(a), importedX + 7, 'A keeps its move');

    undo();
    await waitFor(() => xOf(a) === importedX, 'undo to move A back');

    redo();
    await waitFor(() => xOf(a) === importedX + 7, 'redo to move A again');
    redo();
    await waitFor(() => scene().models.length === 2, 'redo to bring B back');
    assert.deepEqual(ids(), [a, b]);
    assert.equal(xOf(a), importedX + 7);
  } finally {
    await tree.unmount();
    clearHistory();
  }
});
