import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { BufferAttribute, BufferGeometry } from 'three';
import { detectIslands } from '../../../../scripts/bench-island-scan';
import { disposeEventLoopChannel } from '@/utils/yieldToEventLoop';

/**
 * The voxel island scan run in this process, as `support auto` and the corpus
 * harnesses run it: a `Worker` stand-in evaluates the scan worker in-thread.
 *
 * The detector posts each layer from the reply handler of the one before. A
 * stand-in that handed messages over synchronously nested one more round per
 * layer in the same call stack, and a part of about 2000 layers (110 mm at
 * 0.05 mm) ran out of stack: "Maximum call stack size exceeded".
 */

// the detector's yield channel would hold this process open after the last test
after(() => disposeEventLoopChannel());

/** A box from (x0, y0, z0) to (x1, y1, z1), wound outward, as a triangle soup. */
function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): BufferGeometry {
    const v: number[][] = [];
    for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) v.push([x, y, z]);
    const faces = [
        [0, 3, 2], [0, 1, 3], [4, 7, 5], [4, 6, 7], [0, 5, 1], [0, 4, 5],
        [2, 7, 6], [2, 3, 7], [0, 6, 4], [0, 2, 6], [1, 7, 3], [1, 5, 7],
    ];
    const positions = new Float32Array(faces.flatMap((f) => f.flatMap((i) => v[i])));
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(positions, 3));
    return geometry;
}

test('in-process island scan: a part of 6000 layers scans without running out of stack', async () => {
    // 1 x 1 x 120 mm at 0.02 mm: 6000 layers, three times what overflowed, on 12 triangles
    const islands = await detectIslands(box(0, 0, 0, 1, 1, 120), {
        pxMm: 0.1,
        layerHeightMm: 0.02,
        supportBufferMm: 0.6,
        minAreaMm2: 0.02,
        connectivity: 4,
    });

    // a column standing on its own lowest layer presents no island
    assert.equal(islands.length, 0);
});

test('in-process island scan: a block in mid-air beside a column is still found', async () => {
    const geometry = box(0, 0, 0, 4, 4, 10);
    const ledge = box(8, 0, 6, 14, 4, 8);
    const merged = new Float32Array([
        ...(geometry.getAttribute('position').array as Float32Array),
        ...(ledge.getAttribute('position').array as Float32Array),
    ]);
    const both = new BufferGeometry();
    both.setAttribute('position', new BufferAttribute(merged, 3));

    const islands = await detectIslands(both, { pxMm: 0.1, layerHeightMm: 0.05, supportBufferMm: 0.6, minAreaMm2: 0.02, connectivity: 4 });

    assert.equal(islands.length, 1);
});
