import assert from 'node:assert/strict';
import test from 'node:test';

import { importWithNativePlugin, nativeScenePayloads, type NativePluginImportResult } from '../nativePluginImport';
import { openNativeMeshClient } from '@/utils/nativeMeshStore';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';
import { fakeMeshStoreCore } from '@/utils/__tests__/helpers/fakeMeshStoreCore';

const transform = {
  position: { x: 1, y: 2, z: 3 },
  rotation: { x: 0, y: 0, z: 0.5 },
  scale: { x: 1, y: 1, z: 1 },
};

const result: NativePluginImportResult = {
  leaseId: 'plugin-import:1',
  models: [
    {
      meshId: 'm7',
      vertexCount: 8,
      triangleCount: 12,
      repairedFloats: 2,
      shell: { meshId: 'm8', vertexCount: 4, triangleCount: 4 },
      cavity: { meshId: 'm9', vertexCount: 4, triangleCount: 8 },
      modelId: 'a',
      objName: null,
      transform,
      supportData: { roots: [] },
      meshModifiers: { hollowing: { enabled: true } } as NativePluginImportResult['models'][number]['meshModifiers'],
      skipClassification: false,
    },
    {
      meshId: 'm10',
      vertexCount: 3,
      triangleCount: 1,
      repairedFloats: 0,
      shell: null,
      cavity: null,
      modelId: null,
      objName: 'part',
      transform,
      supportData: null,
      meshModifiers: null,
      skipClassification: true,
    },
  ],
};

/** The fake store, answering both plugin commands and recording each call's headers. */
function pluginCore() {
  const { core, calls } = fakeMeshStoreCore((cmd) => (
    cmd === 'plugin_native_import' || cmd === 'plugin_native_import_bytes' ? JSON.stringify(result) : undefined
  ));
  const headers: Array<Record<string, string> | undefined> = [];
  const recording = {
    ...core,
    invoke: (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
      headers.push(options?.headers);
      return core.invoke(cmd, args as Record<string, unknown>, options);
    },
  } as TauriCoreModule;
  return { core: recording, calls, headers };
}

test('a file with a path is imported from disk by plugin_native_import', async () => {
  const { core, calls } = pluginCore();
  const clientId = await openNativeMeshClient(core);
  const imported = await importWithNativePlugin(core, 'lys-import', new File([], 'scene.lys'), '/scenes/scene.lys');

  const call = calls.find((entry) => entry.cmd === 'plugin_native_import');
  assert.deepEqual(call?.args, { pluginId: 'lys-import', path: '/scenes/scene.lys', clientId });
  assert.equal(calls.some((entry) => entry.cmd === 'plugin_native_import_bytes'), false);
  assert.deepEqual(imported, result);
});

test('a file without a path sends its bytes to plugin_native_import_bytes', async () => {
  const { core, calls, headers } = pluginCore();
  const clientId = await openNativeMeshClient(core);
  await importWithNativePlugin(core, 'lys-import', new File([new Uint8Array([1, 2, 3])], 'my scene.lys'), undefined);

  const index = calls.findIndex((entry) => entry.cmd === 'plugin_native_import_bytes');
  assert.notEqual(index, -1);
  assert.deepEqual(headers[index], {
    'Content-Type': 'application/octet-stream',
    'x-plugin-id': 'lys-import',
    'x-file-name': 'my%20scene.lys',
    'x-mesh-client-id': clientId,
  });
});

test('nativeScenePayloads maps a hollowed and a plain model', () => {
  const [hollowed, plain] = nativeScenePayloads(result);

  assert.deepEqual(hollowed.resident, {
    meshId: 'm7',
    source: { repairedFloats: 2, totalVertices: 8, triangleCount: 12 },
    shell: { meshId: 'm8', source: { repairedFloats: 2, totalVertices: 4, triangleCount: 4 } },
    cavity: { meshId: 'm9', triangleCount: 8 },
  });
  assert.deepEqual(hollowed.payload, {
    transform,
    modelId: 'a',
    objName: undefined,
    supportData: { roots: [] },
    meshModifiers: { hollowing: { enabled: true } },
    skipClassification: false,
  });

  assert.deepEqual(plain.resident, {
    meshId: 'm10',
    source: { repairedFloats: 0, totalVertices: 3, triangleCount: 1 },
    shell: null,
    cavity: null,
  });
  assert.deepEqual(plain.payload, {
    transform,
    modelId: undefined,
    objName: 'part',
    supportData: null,
    meshModifiers: undefined,
    skipClassification: true,
  });
});
