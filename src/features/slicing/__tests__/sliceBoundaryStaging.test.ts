import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { MaterialProfile, PrinterProfile } from '@/features/profiles/profileStore';
import { runSliceExportOrchestrator } from '../sliceExportOrchestrator';
import { installFakeWindow } from '@/utils/__tests__/helpers/fakeWindow';
import { decodeDfim } from '@/utils/dfim';
import { fakeSliceMeshStore, NOT_A_STORE_COMMAND } from './helpers/fakeSliceMeshStore';

function boxModel(id: string, x: number, y: number, z: number): LoadedModel {
  const geometry = new THREE.BoxGeometry(8, 6, 10);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!;
  return {
    id, name: id, fileUrl: '', color: '#a3a3a3', visible: true, polygonCount: 12,
    geometry: { geometry, bbox, center: bbox.getCenter(new THREE.Vector3()), size: bbox.getSize(new THREE.Vector3()), flatteningPlanes: [] },
    transform: { position: new THREE.Vector3(x, y, z), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1) },
  };
}

test('staging preserves closed surfaces across plate borders and excludes disjoint models', async () => {
  const models = [
    boxModel('center', 0, 0, 3),
    boxModel('left', -10, 0, 3),
    boxModel('right', 10, 0, 3),
    boxModel('front', 0, -10, 3),
    boxModel('back', 0, 10, 3),
  ];
  // Mirrored geometry must remain outward-wound after transform baking.
  models[2].transform.scale.x = -1;
  const support = boxModel('support', -10, 0, 19);
  support.isSupportGeometry = true;
  const outside = boxModel('outside', 30, 0, 50);
  const scene = [...models, support, outside];

  const store = fakeSliceMeshStore();
  let sliceInput: Uint8Array | undefined;
  let metadata: { model_triangle_count: number; total_layers: number } | undefined;
  const reachedSlicer = new Error('captured boundary staging input');
  const invoke = async (command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<unknown> => {
    switch (command) {
      case 'plugin:event|listen': return 1;
      case 'plugin:event|unlisten': return;
      case 'slice_solid_native_to_temp_path': {
        const input = store.takeSliceInput(args);
        sliceInput = input.bytes;
        metadata = JSON.parse(input.jobJson);
        throw reachedSlicer;
      }
      default: {
        const answered = store.answer(command, args, options);
        if (answered === NOT_A_STORE_COMMAND) throw new Error(`Unexpected native command: ${command}`);
        return answered;
      }
    }
  };
  const restoreWindow = installFakeWindow({
    dispatchEvent: () => true,
    __TAURI_INTERNALS__: { invoke, transformCallback: () => 1 },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  });
  try {
    await assert.rejects(runSliceExportOrchestrator({
      models: scene,
      // No excludedModelIds: the orchestrator must independently reject the
      // disjoint model, without rejecting any of the four straddling ones.
      printerProfile: {
        id: 'boundary-printer', name: 'Boundary printer',
        buildVolumeMm: { width: 20, depth: 20, height: 20 },
        display: { resolutionX: 64, resolutionY: 64, outputFormat: '.ctb' },
      } as PrinterProfile,
      materialProfile: { id: 'boundary-material', name: 'Boundary material', layerHeightMm: 0.05 } as MaterialProfile,
      filenameBase: 'closed-boundaries', outputMode: 'return',
    }), reachedSlicer);
    assert.ok(metadata);
    assert.equal(metadata.model_triangle_count, 5 * 12);
    assert.equal(metadata.total_layers, 400, 'build height limits layers, not geometry coordinates');
    assert.ok(sliceInput);
    assert.deepEqual(store.begins, [sliceInput.byteLength], 'the upload announces the exact mesh size');
    assert.equal(store.calls.filter((cmd) => cmd === 'mesh_store_append').length, 1);
    assert.ok(!store.calls.includes('mesh_store_put'), 'the slice mesh is an upload, never a kept put');
    assert.equal(store.entries.size, 0, 'the slice took its mesh out of the store');

    const { positions, index } = decodeDfim(sliceInput);
    assert.equal(index.length / 3, 6 * 12, 'five complete models and one support, without the fully-outside model');
    const corner = (k: number) => Array.from(positions.subarray(index[k] * 3, index[k] * 3 + 3));

    for (let object = 0; object < 6; object += 1) {
      const edges = new Map<string, number>();
      let volume6 = 0;
      for (let t = object * 12; t < (object + 1) * 12; t += 1) {
        const a = corner(t * 3);
        const b = corner(t * 3 + 1);
        const c = corner(t * 3 + 2);
        volume6 += a[0] * (b[1] * c[2] - b[2] * c[1])
          + a[1] * (b[2] * c[0] - b[0] * c[2])
          + a[2] * (b[0] * c[1] - b[1] * c[0]);
        const points = [a.join(','), b.join(','), c.join(',')];
        for (let j = 0; j < 3; j += 1) {
          const start = points[j], end = points[(j + 1) % 3];
          const key = start < end ? `${start}|${end}` : `${end}|${start}`;
          edges.set(key, (edges.get(key) ?? 0) + (start < end ? 1 : -1));
        }
      }
      assert.ok([...edges.values()].every((count) => count === 0), `${scene[object].id}: open contour at a plate border`);
      assert.equal(volume6 / 6, 480, `${scene[object].id}: full volume and outward winding survive transport`);
    }
    const xs = Array.from(positions).filter((_, i) => i % 3 === 0);
    const ys = Array.from(positions).filter((_, i) => i % 3 === 1);
    const zs = Array.from(positions).filter((_, i) => i % 3 === 2);
    assert.deepEqual([Math.min(...xs), Math.max(...xs)], [-14, 14]);
    assert.deepEqual([Math.min(...ys), Math.max(...ys)], [-13, 13]);
    assert.deepEqual([Math.min(...zs), Math.max(...zs)], [-2, 24]);
  } finally {
    restoreWindow();
    for (const model of scene) model.geometry.geometry.dispose();
  }
});
