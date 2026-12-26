import assert from 'node:assert/strict';
import test from 'node:test';

type Baked = { positions: Float32Array; indices: Uint32Array };

test('each mirrored axis negates its component and reverses the winding', async () => {
  const posted: Baked[] = [];
  const stub = { postMessage: (message: Baked) => posted.push(message) } as {
    postMessage: (message: Baked) => void;
    onmessage?: (event: { data: unknown }) => void;
  };
  (globalThis as { self?: unknown }).self = stub;
  // Imported after the stub: the worker binds `self.onmessage` on load.
  await import('../workers/bakeMirrorWorker');

  stub.onmessage?.({
    data: {
      positions: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
      indices: new Uint32Array([0, 1, 2]),
      posItemSize: 3,
      axes: [0, 2],
    },
  });

  const { positions, indices } = posted[0];
  assert.deepEqual(Array.from(positions), [-1, 2, -3, -4, 5, -6, -7, 8, -9]);
  assert.deepEqual(Array.from(indices), [0, 1, 2], 'two reflections restore the winding');

  stub.onmessage?.({
    data: {
      positions: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
      indices: new Uint32Array([0, 1, 2]),
      posItemSize: 3,
      axes: [1],
    },
  });
  assert.deepEqual(Array.from(posted[1].indices), [0, 2, 1]);
});
