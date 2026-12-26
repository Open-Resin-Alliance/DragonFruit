import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { fakeMeshStoreCore } from '@/utils/__tests__/helpers/fakeMeshStoreCore';
import { installFakeWindow } from '@/utils/__tests__/helpers/fakeWindow';
import { decodeDfim } from '@/utils/dfim';
import type { ResidentWorldTransform } from '@/utils/residentMesh';
import { runIslandScanNative } from '../nativeIslandScan';

/** A scan with nothing in it; `originX` echoes the mesh's first float so a test can tell scans apart. */
function emptyScan(originX: number) {
  return {
    grid: { originX, originZ: 0, width: 1, height: 1, pxMm: 0.05 },
    islands: [],
    islandLabelsPerLayer: [],
    firstHit: [],
    lastHit: [],
    baseFootprint: [],
    baseLabels: [],
    compBase: [],
    compTop: [],
    rasterizeMs: 0,
    scanMs: 0,
    totalMs: 0,
  };
}

const world: ResidentWorldTransform = {
  center: [0.5, 0.5, 0],
  matrix: new THREE.Matrix4().makeRotationZ(0.5).elements,
  mode: 'translateThenMatrix',
};

function triangleAt(x: number) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([x, 0, 0, x + 1, 0, 0, x, 1, 0], 3));
  geometry.setIndex([0, 1, 2]);
  return { geometry, world, bbox: new THREE.Box3(new THREE.Vector3(x, 0, 0), new THREE.Vector3(x + 1, 1, 1)) };
}

const params = { px_mm: 0.05, support_buffer_mm: 0.2 };

test('a native island scan names the resident mesh and its placement, and leaves the mesh resident', async () => {
  const scanned: Array<{ meshId: string; world: unknown }> = [];
  const store = fakeMeshStoreCore((cmd, args) => {
    if (cmd !== 'run_island_scan_native') return undefined;
    const meshId = String(args.meshId);
    const bytes = store.entries.get(meshId);
    if (!bytes) throw `mesh-store/unknown: no mesh '${meshId}'`;
    scanned.push({ meshId, world: args.world });
    return emptyScan(decodeDfim(bytes).positions[0]);
  });
  const restore = installFakeWindow({ __TAURI_INTERNALS__: { invoke: store.core.invoke } });
  try {
    const first = triangleAt(3);
    const results = await Promise.all([
      runIslandScanNative(first, 0.05, params),
      runIslandScanNative(triangleAt(7), 0.05, params),
    ]);
    assert.deepEqual(results.map((result) => result.grid.originX), [3, 7], 'each scan sees its own mesh');
    assert.deepEqual(scanned.map((scan) => scan.world), [world, world]);
    assert.equal(store.entries.size, 2, 'the scanned meshes stay resident');

    await runIslandScanNative(first, 0.05, params);
    assert.equal(store.calls.filter((call) => call.cmd === 'mesh_store_put').length, 2, 'a rescan uploads nothing');
    assert.equal(scanned[2].meshId, scanned[0].meshId);
  } finally {
    restore();
  }
});
