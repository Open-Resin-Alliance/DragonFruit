import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { MaterialProfile, PrinterProfile } from '@/features/profiles/profileStore';
import { storeModelMeshModifiers, getStoredMeshModifiers, deleteStoredMeshModifiers } from '@/features/mesh-modifiers/meshModifierStore';
import { clearPreparedGeometryCacheForModel } from '@/features/mesh-modifiers/prepareModelGeometry';
import { runSliceExportOrchestrator } from '../sliceExportOrchestrator';
import { installFakeWindow } from '@/utils/__tests__/helpers/fakeWindow';
import { fakeSliceMeshStore, NOT_A_STORE_COMMAND } from './helpers/fakeSliceMeshStore';
import { getSnapshot, setSnapshot } from '@/supports/state';
import { createEmptySupportCollections } from '@/supports/supportTypeRegistry';

function modelFromPositions(id: string, positions: Float32Array): LoadedModel {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!;
  const center = bbox.getCenter(new THREE.Vector3());
  return {
    id,
    name: id,
    fileUrl: '',
    color: '#a3a3a3',
    visible: true,
    polygonCount: positions.length / 9,
    geometry: { geometry, bbox, center, size: bbox.getSize(new THREE.Vector3()), flatteningPlanes: [] },
    transform: { position: center.clone(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1) },
  };
}

test('streamed slice input excludes raw hollowing output and preserves the model/support partition', async () => {
  const original = new Float32Array([-2, -2, 0, 2, -2, 0, 0, 2, 0]);
  const hollowed = new Float32Array([...original, -1, -1, 0, 1, -1, 0, 0, 1, 0]);
  const support = new Float32Array([3, 3, 0, 4, 3, 0, 3, 4, 0]);
  const model = modelFromPositions('pending-hollow', original);
  // The transport planner uses this estimate. Force streaming without allocating
  // a multi-million-triangle fixture; the collector reads the actual geometry.
  model.polygonCount = 16_000_000;
  const hollowing = {
    enabled: true, bakedIntoGeometry: false, mode: 'cavity', voxelSizeMm: 0.5,
    shellThicknessMm: 1, openFace: 'z_max',
    sourcePositionsBase64: Buffer.from(original.buffer).toString('base64'),
    sourcePositionCount: original.length / 3,
  } as const;
  storeModelMeshModifiers(model.id, { hollowing });
  const redoneModel = modelFromPositions(model.id, hollowed);
  redoneModel.polygonCount = model.polygonCount;
  const supportModel = modelFromPositions('support', support);
  supportModel.isSupportGeometry = true;

  const store = fakeSliceMeshStore();
  let hollowCalls = 0;
  let captured: { bytes: Uint8Array; modelCount: number } | undefined;
  const reachedSlicer = new Error('captured native slice input');
  const invoke = async (command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<unknown> => {
    switch (command) {
      case 'mesh_hollow_staged':
        hollowCalls += 1;
        // Native hollowing leaves its raw f32 output in the mesh store, by id.
        return JSON.stringify({ removedVoxels: 1, meshId: 'hollow-result' });
      case 'mesh_store_read':
        assert.equal((args as { meshId: string }).meshId, 'hollow-result');
        return new Uint8Array(hollowed.buffer.slice(0));
      case 'plugin:event|listen':
        return 1;
      case 'plugin:event|unlisten':
        return;
      case 'slice_solid_native_to_temp_path': {
        const input = store.takeSliceInput(args);
        const metadata = JSON.parse(input.jobJson);
        assert.equal(metadata.mesh_encoding, 'raw_f32');
        captured = { bytes: input.bytes, modelCount: metadata.model_triangle_count };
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
  const stage = async (currentModel: LoadedModel) => {
    await assert.rejects(runSliceExportOrchestrator({
      models: [currentModel, supportModel],
      printerProfile: {
        id: 'staging-printer', name: 'Staging printer',
        buildVolumeMm: { width: 20, depth: 20, height: 20 },
        display: { resolutionX: 64, resolutionY: 64, outputFormat: '.ctb' },
      } as PrinterProfile,
      materialProfile: { id: 'staging-material', name: 'Staging material', layerHeightMm: 0.05 } as MaterialProfile,
      filenameBase: 'staging-regression',
      outputMode: 'return',
      antiAliasing: {
        preset: 'balanced',
        override: { antiAliasingSettings: { enableOverride: true, mode: '3DAA', level: '8x', aaOnSupports: false } },
      },
    }), reachedSlicer);
    assert.ok(captured);
    return captured;
  };
  try {
    const first = await stage(model);

    assert.ok(store.begins[0] > 256 * 1024 * 1024, 'exercise the upload begun before the build, not a whole send');
    assert.equal(hollowCalls, 1);
    assert.equal(first.modelCount, hollowed.length / 9);
    assert.equal(first.bytes.length / 36, (hollowed.length + support.length) / 9,
      'native input must contain only the prepared scene, not modifier-bake leftovers');
    const expected = Float32Array.from([...hollowed, ...support]);
    const received = new Float32Array(first.bytes.buffer, first.bytes.byteOffset, first.bytes.byteLength / 4);
    const split = first.modelCount * 9;
    assert.deepEqual(received.subarray(0, split), expected.subarray(0, split), 'model coordinates remain in the model partition');
    assert.deepEqual(received.subarray(split), expected.subarray(split), 'only support coordinates enter the support partition');

    storeModelMeshModifiers(model.id, {});
    assert.equal(getStoredMeshModifiers(model.id)?.hollowing, undefined);
    clearPreparedGeometryCacheForModel(model.id);
    const restored = await stage(model);
    const originalEncoded = Float32Array.from([...original, ...support]);
    assert.equal(restored.modelCount, original.length / 9);
    assert.deepEqual(new Float32Array(restored.bytes.buffer, restored.bytes.byteOffset, restored.bytes.byteLength / 4), originalEncoded);
    assert.equal(hollowCalls, 1, 'undo must not rebake the removed shell');

    storeModelMeshModifiers(model.id, { hollowing: { ...hollowing, bakedIntoGeometry: true } });
    const redone = await stage(redoneModel);
    assert.equal(redone.modelCount, hollowed.length / 9);
    assert.deepEqual(new Float32Array(redone.bytes.buffer, redone.bytes.byteOffset, redone.bytes.byteLength / 4), expected);
    assert.equal(hollowCalls, 1, 'redo uses the previously baked model geometry');

    storeModelMeshModifiers(model.id, {
      holePunches: [{ id: 'unbaked-hole', centerNorm: [0.5, 0.5, 0.5], radiusMm: 1, depthMm: 2, direction: [0, 0, 1] }],
      holePunchesBakedIntoGeometry: false,
    });
    assert.equal(getStoredMeshModifiers(model.id)?.hollowing, undefined);
    const removed = await stage(model);
    assert.deepEqual(new Float32Array(removed.bytes.buffer, removed.bytes.byteOffset, removed.bytes.byteLength / 4), originalEncoded);
    assert.equal(hollowCalls, 1, 'Remove Hollowing must not rebake the shell');

    storeModelMeshModifiers(model.id, {
      hollowing: { ...hollowing, sourcePositionsBase64: undefined, sourcePositionCount: undefined },
    });
    const flagsOnly = await stage(model);
    assert.deepEqual(new Float32Array(flagsOnly.bytes.buffer, flagsOnly.bytes.byteOffset, flagsOnly.bytes.byteLength / 4), originalEncoded);
    assert.equal(hollowCalls, 1, 'enabled/unbaked flags without a source must not invoke native hollowing');
  } finally {
    restoreWindow();
    model.geometry.geometry.dispose();
    supportModel.geometry.geometry.dispose();
    redoneModel.geometry.geometry.dispose();
    clearPreparedGeometryCacheForModel(model.id);
    deleteStoredMeshModifiers(model.id);
  }
});

test('slice input excludes models marked outside the build volume', async () => {
  const inside = modelFromPositions('inside', new Float32Array([
    -2, -2, 0,
    2, -2, 0,
    0, 2, 1,
  ]));
  const outside = modelFromPositions('outside', new Float32Array([
    12, -2, 0,
    16, -2, 0,
    14, 2, 15,
  ]));

  const store = fakeSliceMeshStore();
  let captured: { bytes: Uint8Array; modelCount: number; totalLayers: number } | undefined;
  const reachedSlicer = new Error('captured filtered native slice input');
  const invoke = async (command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<unknown> => {
    switch (command) {
      case 'plugin:event|listen':
        return 1;
      case 'plugin:event|unlisten':
        return;
      case 'slice_solid_native_to_temp_path': {
        const input = store.takeSliceInput(args);
        const metadata = JSON.parse(input.jobJson);
        captured = {
          bytes: input.bytes,
          modelCount: metadata.model_triangle_count,
          totalLayers: metadata.total_layers,
        };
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
      models: [inside, outside],
      excludedModelIds: [outside.id],
      printerProfile: {
        id: 'bounds-printer', name: 'Bounds printer',
        buildVolumeMm: { width: 20, depth: 20, height: 20 },
        display: { resolutionX: 64, resolutionY: 64, outputFormat: '.ctb' },
      } as PrinterProfile,
      materialProfile: { id: 'bounds-material', name: 'Bounds material', layerHeightMm: 0.05 } as MaterialProfile,
      filenameBase: 'bounds-regression',
      outputMode: 'return',
    }), reachedSlicer);

    assert.ok(captured);
    assert.equal(captured.modelCount, 1);
    assert.equal(captured.totalLayers, 20);
    assert.equal(captured.bytes.length, 36, 'only the selected model reaches the native slicer');
    assert.equal(store.calls.filter((cmd) => cmd === 'mesh_store_append').length, 1, 'a small mesh goes in whole');
    assert.ok(!store.calls.includes('mesh_store_put'), 'the slice mesh is an upload, never a kept put');
    assert.equal(store.entries.size, 0, 'the slice took its mesh out of the store');
  } finally {
    restoreWindow();
    inside.geometry.geometry.dispose();
    outside.geometry.geometry.dispose();
  }
});

test('native staged 3DAA contact geometry shrinks only generated contact faces', async () => {
  const model = modelFromPositions('tip-model', new Float32Array([-3, -3, 0, -2, -3, 0, -3, -2, 0]));
  const printerProfile = {
    id: 'tip-printer', name: 'Tip printer', bitDepth: { bits: 2 },
    buildVolumeMm: { width: 20, depth: 20, height: 20 },
    display: { resolutionX: 64, resolutionY: 64, outputFormat: '.ctb' },
  } as PrinterProfile;
  const materialProfile = { id: 'tip-material', name: 'Tip material', layerHeightMm: 0.05 } as MaterialProfile;
  const anchor = {
    id: 'tip-anchor', modelId: model.id,
    rootPos: { x: 0, y: 0, z: 0 }, rootBaseDiameter: 2, rootTopDiameter: 1.5, rootHeight: 1,
    joint: { id: 'tip-joint', pos: { x: 0, y: 0, z: 1.1 }, diameter: 1.5 },
    segments: [{
      id: 'tip-shaft', diameter: 0.8,
      bottomJoint: { id: 'tip-joint', pos: { x: 0, y: 0, z: 1.1 }, diameter: 1.5 },
      topJoint: { id: 'tip-shaft-end', pos: { x: 0, y: 0, z: 2.5 }, diameter: 0.8 },
    }],
    contactCone: {
      id: 'tip-cone', pos: { x: 0, y: 0, z: 5 },
      normal: { x: 0, y: 0, z: -1 }, surfaceNormal: { x: 0, y: 0, z: -1 },
      profile: {
        type: 'disk' as const, contactDiameterMm: 0.4, bodyDiameterMm: 1.4,
        lengthMm: 2, penetrationMm: 0.05, diskThicknessMm: 0.1,
        maxStandoffMm: 0.2, standoffAngleThreshold: Math.PI / 4,
      },
    },
  };
  const previousSupportState = getSnapshot();
  const store = fakeSliceMeshStore();
  let captured: { bytes: Uint8Array; modelCount: number } | undefined;
  const getCaptured = () => captured;
  const reachedSlicer = new Error('captured staged tip geometry');
  const invoke = async (command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<unknown> => {
    switch (command) {
      case 'plugin:event|listen':
        return 1;
      case 'plugin:event|unlisten':
        return;
      case 'slice_solid_native_to_temp_path': {
        const input = store.takeSliceInput(args);
        const job = JSON.parse(input.jobJson);
        assert.equal(job.mesh_encoding, 'raw_f32');
        assert.equal(Object.hasOwn(job, 'support_tip_shrink_percent'), false, 'tip shrink is geometry, not native metadata');
        assert.equal(Object.hasOwn(job, 'supportTipShrinkPercent'), false);
        captured = { bytes: input.bytes, modelCount: job.model_triangle_count };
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
    setSnapshot({
      ...createEmptySupportCollections(), stumps: { [anchor.id]: anchor },
      selectedId: null, hoveredId: null, selectedCategory: null,
      hoveredCategory: 'none', interactionWarning: null,
    });
    const authoredAnchor = structuredClone(getSnapshot().stumps[anchor.id]);
    // The staged transport is raw f32 now, so this is only a tolerance: it bounds
    // float32 rounding in the generated support geometry.
    const step = printerProfile.buildVolumeMm.width / 65535;
    // Only 3DAA shrinks the tips; the material's 10 % applies when the override
    // does not set its own.
    const cases = [
      { mode: '3DAA', level: '8x', percent: undefined, diameter: 0.36 },
      { mode: '3DAA', level: '8x', percent: 25, diameter: 0.3 },
      { mode: '3DAA', level: '8x', percent: 0, diameter: 0.4 },
      { mode: 'Blur', level: '8x', percent: 25, diameter: 0.4 },
      { mode: 'Off', level: '8x', percent: 25, diameter: 0.4 },
    ] as const;
    let baselineModel: number[] | undefined;
    let baselineOtherSupport: number[] | undefined;
    let baselineContactZ: number | undefined;
    for (const { mode, level, percent, diameter } of cases) {
      captured = undefined;
      await assert.rejects(runSliceExportOrchestrator({
        models: [model], printerProfile, materialProfile,
        filenameBase: 'staged-tip-regression', outputMode: 'return',
        antiAliasing: {
          preset: 'balanced',
          override: {
            antiAliasingSettings: {
              enableOverride: true, mode, level, aaOnSupports: false,
              ...(percent === undefined ? {} : { supportTipShrinkPercent: percent }),
            },
          },
        },
      }), reachedSlicer);
      const received = getCaptured();
      assert.ok(received, `${mode}/${level}/${percent} reached the native slice boundary`);
      assert.equal(received.modelCount, 1);
      assert.ok(received.bytes.length > 18, 'staged mesh includes generated support triangles');
      const coordinates = new Float32Array(received.bytes.buffer, received.bytes.byteOffset, received.bytes.byteLength / 4);
      const modelCoordinates = Array.from(coordinates.subarray(0, received.modelCount * 9));
      const supportCoordinates = coordinates.subarray(received.modelCount * 9);
      const contactZ = Math.max(...Array.from(supportCoordinates).filter((_, i) => i % 3 === 2));
      const contactX: number[] = [];
      const otherSupport: number[] = [];
      for (let i = 0; i < supportCoordinates.length; i += 3) {
        if (supportCoordinates[i + 2] === contactZ) contactX.push(supportCoordinates[i]);
        else otherSupport.push(supportCoordinates[i], supportCoordinates[i + 1], supportCoordinates[i + 2]);
      }
      assert.ok(contactX.length > 0, 'contact-plane vertices are staged');
      assert.ok(Math.abs(contactZ - 5) <= step, 'measured plane belongs to the contact face');
      assert.ok(Math.abs(Math.max(...contactX) - Math.min(...contactX) - diameter) <= 2 * step,
        `${mode}/${level}/${percent}: contact diameter ${diameter} mm within a step per coordinate`);
      if (baselineModel) {
        assert.deepEqual(modelCoordinates, baselineModel, 'model triangles stay unchanged');
        assert.deepEqual(otherSupport, baselineOtherSupport, 'root, shaft and socket-ring geometry stays unchanged');
        assert.equal(contactZ, baselineContactZ, 'contact position and penetration stay unchanged');
      } else {
        baselineModel = modelCoordinates;
        baselineOtherSupport = otherSupport;
        baselineContactZ = contactZ;
        for (const z of [0, 1, 1.1, 2.5, 2.8]) {
          assert.ok(otherSupport.some((_, i) => i % 3 === 2 && Math.abs(otherSupport[i] - z) <= step),
            `root, shaft and socket ring include z=${z} mm`);
        }
      }
      assert.deepEqual(getSnapshot().stumps[anchor.id], authoredAnchor, 'staging does not modify authored support');
    }
  } finally {
    setSnapshot(previousSupportState);
    restoreWindow();
    model.geometry.geometry.dispose();
  }
});

function sliceStoreHarness(onSlice: (args: unknown) => Promise<unknown>) {
  const store = fakeSliceMeshStore();
  const cancels: unknown[] = [];
  const invoke = async (command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<unknown> => {
    switch (command) {
      case 'plugin:event|listen':
        return 1;
      case 'plugin:event|unlisten':
        return;
      case 'slice_solid_native_to_temp_path':
        return onSlice(args);
      case 'cancel_slicing':
        cancels.push(args);
        return true;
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
  const slice = (model: LoadedModel, abortSignal?: AbortSignal) => runSliceExportOrchestrator({
    models: [model],
    printerProfile: {
      id: 'store-printer', name: 'Store printer',
      buildVolumeMm: { width: 20, depth: 20, height: 20 },
      display: { resolutionX: 64, resolutionY: 64, outputFormat: '.ctb' },
    } as PrinterProfile,
    materialProfile: { id: 'store-material', name: 'Store material', layerHeightMm: 0.05 } as MaterialProfile,
    filenameBase: 'store-regression',
    outputMode: 'return',
    abortSignal,
  });
  return { store, cancels, restoreWindow, slice };
}

test('a slice that fails before taking its mesh leaves nothing in the native store', async () => {
  const model = modelFromPositions('store-leak', new Float32Array([-2, -2, 0, 2, -2, 0, 0, 2, 1]));
  const refused = new Error('the slice never started');
  const { store, restoreWindow, slice } = sliceStoreHarness(async () => {
    throw refused;
  });
  try {
    await assert.rejects(slice(model), refused);
    assert.ok(store.calls.includes('mesh_store_finish'));
    assert.ok(store.calls.includes('mesh_store_drop'), 'the orchestrator dropped the mesh the slice never took');
    assert.equal(store.entries.size, 0);
  } finally {
    restoreWindow();
    model.geometry.geometry.dispose();
  }
});

test('aborting a slice cancels that run by its own token', async () => {
  const model = modelFromPositions('store-cancel', new Float32Array([-2, -2, 0, 2, -2, 0, 0, 2, 1]));
  let sliceToken: string | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const harness = sliceStoreHarness(async (args) => {
    sliceToken = harness.store.takeSliceInput(args).cancelToken;
    markStarted();
    return new Promise(() => {});
  });
  const controller = new AbortController();
  try {
    const run = harness.slice(model, controller.signal);
    await started;
    controller.abort();
    await assert.rejects(run, (error: unknown) => (error as Error).name === 'AbortError');
    assert.ok(sliceToken);
    assert.deepEqual(harness.cancels, [{ cancelToken: sliceToken }]);
    assert.equal(harness.store.entries.size, 0);
  } finally {
    harness.restoreWindow();
    model.geometry.geometry.dispose();
  }
});
