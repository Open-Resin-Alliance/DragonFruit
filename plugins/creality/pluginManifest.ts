import halotMagePrinters from './printers/halot-mage-series.json';
import halotMage8kMaterials from './materials/halot-mage-8k.json';
import type { MaterialPreset, PrinterPreset } from '../../src/features/profiles/profileStore';

function resolvePresetImagePath(imageAssetPath: unknown): string | undefined {
  if (typeof imageAssetPath !== 'string' || !imageAssetPath.trim()) return undefined;
  const trimmed = imageAssetPath.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('http')) return trimmed;
  const normalized = trimmed.startsWith('./') ? trimmed.slice(2) : trimmed;
  return `/plugins/creality/printers/${normalized}`;
}

function mapPresets(presets: Record<string, unknown>[]): PrinterPreset[] {
  return presets.map((preset) => {
    const resolvedImagePath = resolvePresetImagePath(preset.imageAssetPath);
    return {
      ...preset,
      ...(resolvedImagePath ? { imageAssetPath: resolvedImagePath } : {}),
    } as unknown as PrinterPreset;
  });
}

export const CREALITY_PLUGIN_MANIFEST = {
  schemaVersion: 1,
  id: 'creality-builtin',
  name: 'Creality Plugin',
  version: '0.1.0',
  description: 'Creality Halot printer profiles, tuned resin presets, and native .cxdlpv4 format support for DragonFruit.',
  author: 'Open Resin Alliance',
  printerPresets: mapPresets(halotMagePrinters as Record<string, unknown>[]),
  materialTemplates: [],
  materialPresets: halotMage8kMaterials as unknown as MaterialPreset[],
};
