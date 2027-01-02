import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getInstalledProfilePlugins,
  getRuntimePrinterPresets,
  installExternalProfilePlugin,
  uninstallExternalProfilePlugin,
  type PluginManifest,
} from '../pluginRegistry';

test('save strips inlined data: image URLs from localStorage while keeping them in memory', () => {
  const storage = new Map<string, string>();
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    document: {},
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
  };

  const pluginId = 'test-quota-plugin';
  const inlineDataUrl = `data:image/png;base64,${'A'.repeat(2048)}`;
  const remoteUrl = 'https://example.com/printer.png';

  const manifest: PluginManifest = {
    schemaVersion: 1,
    id: pluginId,
    name: 'Test Quota Plugin',
    version: '1.0.0',
    printerPresets: [
      {
        presetId: 'preset-inline',
        name: 'Inline Preset',
        manufacturer: 'Test',
        imageAssetPath: inlineDataUrl,
        display: {
          resolutionX: 1000,
          resolutionY: 1000,
          buildSizeXMm: 100,
          buildSizeYMm: 100,
          buildSizeZMm: 100,
          outputFormat: 'ctb',
        },
      } as unknown as NonNullable<PluginManifest['printerPresets']>[number],
      {
        presetId: 'preset-remote',
        name: 'Remote Preset',
        manufacturer: 'Test',
        imageAssetPath: remoteUrl,
        display: {
          resolutionX: 1000,
          resolutionY: 1000,
          buildSizeXMm: 100,
          buildSizeYMm: 100,
          buildSizeZMm: 100,
          outputFormat: 'ctb',
        },
      } as unknown as NonNullable<PluginManifest['printerPresets']>[number],
    ],
  };

  try {
    installExternalProfilePlugin(manifest);

    // In-memory registry and runtime presets retain the data: URL verbatim.
    const installed = getInstalledProfilePlugins().find((p) => p.manifest.id === pluginId);
    assert.ok(installed);
    const inMemoryInline = installed.manifest.printerPresets?.find((p) => p.presetId === 'preset-inline');
    assert.equal(inMemoryInline?.imageAssetPath, inlineDataUrl);
    const runtimePresets = getRuntimePrinterPresets([]);
    assert.equal(runtimePresets.find((p) => p.presetId === 'preset-inline')?.imageAssetPath, inlineDataUrl);

    // Persisted localStorage envelope omits data: URLs while preserving remote URLs.
    const raw = storage.get('dragonfruit-plugins-v1');
    assert.ok(raw, 'expected dragonfruit-plugins-v1 to be persisted');
    assert.ok(!raw.includes('data:image/png;base64,'), 'data: URL must not be persisted to localStorage');

    const parsed = JSON.parse(raw) as { plugins: Array<{ manifest: PluginManifest }> };
    const storedPlugin = parsed.plugins.find((p) => p.manifest.id === pluginId);
    assert.ok(storedPlugin);
    const storedInline = storedPlugin.manifest.printerPresets?.find((p) => p.presetId === 'preset-inline');
    const storedRemote = storedPlugin.manifest.printerPresets?.find((p) => p.presetId === 'preset-remote');
    assert.equal(storedInline?.imageAssetPath, undefined);
    assert.equal(storedRemote?.imageAssetPath, remoteUrl);
  } finally {
    uninstallExternalProfilePlugin(pluginId);
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});
