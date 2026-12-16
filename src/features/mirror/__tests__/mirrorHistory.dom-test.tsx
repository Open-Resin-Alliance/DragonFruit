import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import test from 'node:test';
import * as THREE from 'three';
import { useEffect, useRef } from 'react';
import { useMirrorManager, type MirrorSession } from '@/features/mirror/useMirrorManager';
import { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import { useTransformManager } from '@/features/transform/useTransformManager';
import { clearHistory, getUndoCount, redo, undo } from '@/history/historyStore';
import { getSceneHistoryBytes } from '@/features/scene/useSceneCollectionManager';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

type Scene = ReturnType<typeof useSceneCollectionManager>;
type Mirror = ReturnType<typeof useMirrorManager>;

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

// Stands in for the bake worker: answers with the positions reflected on the posted axes,
// or never answers, so the test can take the synchronous flush path instead.
let workerAnswers = true;
class FakeBakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage(data: { positions: Float32Array; indices: Uint32Array; posItemSize: number; axes: number[] }) {
    if (!workerAnswers) return;
    const positions = data.positions.slice();
    for (let i = 0; i < positions.length; i += data.posItemSize) {
      for (const axis of data.axes) positions[i + axis] = -positions[i + axis];
    }
    setTimeout(() => this.onmessage?.({ data: { positions, indices: data.indices } } as MessageEvent), 0);
  }
  terminate() {}
}
globalThis.Worker = FakeBakeWorker as unknown as typeof Worker;
// The hook names its worker script with `new URL(path, import.meta.url)`, a base the test
// loader leaves unresolvable; the fake worker never reads it, so any base will do.
const DomURL = globalThis.URL;
globalThis.URL = class extends DomURL {
  constructor(url: string | URL, base?: string | URL) {
    try {
      super(url, base);
    } catch {
      super(String(url), 'file:///');
    }
  }
} as typeof URL;

type Mounted = { scene: Scene; mirror: Mirror };

function Probe({ onRender }: { onRender: (mounted: Mounted) => void }) {
  const scene = useSceneCollectionManager();
  const transformMgr = useTransformManager({ geom: scene.geom, activeModel: scene.activeModel ?? null });
  const mirrorSessionRef = useRef<MirrorSession | null>(null);
  const mirror = useMirrorManager({
    scene,
    transformMgr,
    mirrorToolActive: true,
    mirrorSessionRef,
    suppressTransformPersistenceCycles: () => {},
    requestDestructiveTransformSupportDeletionWithContinuation: () => true,
  });
  useEffect(() => {
    onRender({ scene, mirror });
  });
  return null;
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for ${label}`);
    await settle(20);
  }
}

test('a mirror session is one undo step back to the unmirrored model', async (t) => {
  let mounted: Mounted | null = null;
  const tree = await renderWithProviders(<Probe onRender={(next) => { mounted = next; }} />);
  const current = () => {
    assert.ok(mounted, 'hooks mounted');
    return mounted;
  };
  try {
    await current().scene.loadFiles([new File([CUBE_STL], 'cube.stl', { type: 'model/stl' })]);
    await waitFor(() => current().scene.models.length === 1, 'the cube to load');
    const modelId = current().scene.models[0].id;
    current().scene.setActiveModelId(modelId);
    await settle(50);
    const model = () => current().scene.models[0];
    const pose = () => {
      const { position, rotation, scale } = model().transform;
      return [position.toArray(), rotation.toArray().slice(0, 3), scale.toArray()].flat().map((v) => Math.round(Number(v) * 1e6) / 1e6);
    };

    const renameThenClearHistory = async () => {
      const geometryBefore = model().geometry.geometry;
      const poseBefore = pose();
      current().scene.renameModel(modelId, 'Renamed');
      await settle(20);
      clearHistory();
      current().scene.renameModel(modelId, 'Renamed again');
      await settle(20);
      return { geometryBefore, poseBefore, positionsBefore: Array.from(geometryBefore.getAttribute('position').array) };
    };
    // Undo mirrors the model again rather than swapping back to a kept mesh, so the
    // restored mesh is a new geometry holding the same numbers.
    const sameNumbers = (actual: ArrayLike<number>, expected: readonly number[]) => (
      actual.length === expected.length && expected.every((value, i) => Object.is(actual[i], value))
    );

    await t.test('when the bake worker answers', async () => {
      workerAnswers = true;
      model().geometry.geometry.setAttribute('aBakedAo', new THREE.BufferAttribute(new Uint8Array(model().geometry.geometry.getAttribute('position').count).fill(200), 1, true));
      const { geometryBefore, poseBefore, positionsBefore } = await renameThenClearHistory();
      current().mirror.handleMirror('x');
      await waitFor(() => model().geometry.geometry !== geometryBefore, 'the baked geometry');
      await settle(20);
      const geometryAfter = model().geometry.geometry;
      const positionsAfter = Array.from(geometryAfter.getAttribute('position').array);
      const poseAfter = pose();
      assert.equal(getUndoCount(), 2, 'the rename and the mirror');
      assert.ok(getSceneHistoryBytes() < 64 * 1024, 'the mirror step keeps no mesh');

      undo();
      await waitFor(() => model().geometry.geometry !== geometryAfter, 'undo to mirror the model back');
      await settle(20);
      assert.ok(sameNumbers(model().geometry.geometry.getAttribute('position').array, positionsBefore), 'undo restores the unmirrored mesh exactly');
      assert.ok(model().geometry.geometry.getAttribute('aBakedAo'), 'with its AO');
      assert.deepEqual(pose(), poseBefore, 'undo restores the transform from before the first flip');
      assert.equal(model().name, 'Renamed again', 'the step before the mirror is untouched');

      const undone = model().geometry.geometry;
      redo();
      await waitFor(() => model().geometry.geometry !== undone, 'redo to mirror it again');
      await settle(20);
      assert.ok(sameNumbers(model().geometry.geometry.getAttribute('position').array, positionsAfter));
      assert.deepEqual(pose(), poseAfter);
    });

    await t.test('when leaving the tool flushes the bake', async () => {
      workerAnswers = false;
      const { geometryBefore, poseBefore, positionsBefore } = await renameThenClearHistory();
      current().mirror.handleMirror('y');
      await settle(20);
      current().mirror.handleMirror('x');
      await settle(20);
      current().mirror.flushPendingBake();
      await settle(20);
      const geometryAfter = model().geometry.geometry;
      assert.notEqual(geometryAfter, geometryBefore);
      assert.equal(getUndoCount(), 2, 'two flips in one session are one step');

      undo();
      await waitFor(() => model().geometry.geometry !== geometryAfter, 'undo to mirror the model back');
      await settle(20);
      assert.ok(sameNumbers(model().geometry.geometry.getAttribute('position').array, positionsBefore));
      assert.deepEqual(pose(), poseBefore);
      assert.equal(model().name, 'Renamed again');
    });

    await t.test('the display mesh is reflected with its AO, not derived again', async () => {
      // No native side here, so no refine: the test hands the model a display mesh
      // the way a loaded one carries it, then checks it comes back reflected.
      workerAnswers = true;
      const display = model().geometry.geometry.clone();
      const vertices = display.getAttribute('position').count;
      display.setAttribute('aBakedAo', new THREE.BufferAttribute(Float32Array.from({ length: vertices }, (_, i) => i / vertices), 1));
      model().geometry.displayGeometry = display;
      const geometryBefore = model().geometry.geometry;
      // The step keeps no mesh, so the replaced display mesh is released once the mirror lands.
      const before = Array.from(display.getAttribute('position').array);
      const aoBefore = display.getAttribute('aBakedAo').getX(1);
      const cornerBefore = display.getIndex()!.getX(2);
      current().mirror.handleMirror('z');
      await waitFor(() => model().geometry.geometry !== geometryBefore, 'the baked geometry');
      const reflected = model().geometry.displayGeometry;
      assert.ok(reflected && reflected !== display, 'the mirrored model lands with its own display mesh');
      assert.ok(reflected.getAttribute('aBakedAo'), 'and with its AO, so no frame draws it unoccluded');
      const after = reflected.getAttribute('position').array;
      // Each vertex keeps its slot and its AO; corners 1 and 2 swap in the index to keep the triangle facing out.
      assert.deepEqual([after[0], after[1], after[2]], [before[0], before[1], -before[2]]);
      assert.equal(reflected.getAttribute('aBakedAo').getX(1), aoBefore);
      assert.equal(reflected.getIndex()!.getX(1), cornerBefore);
    });
  } finally {
    await tree.unmount();
  }
});
