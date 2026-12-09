import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getProfileLocalMaterialSettingsAdapter,
  getRuntimeMaterialPresets,
} from '@/features/plugins/pluginRegistry';
import {
  addPrinterProfileFromPreset,
  getAvailablePrinterPresets,
  getMaterialProfilesForPrinter,
  getProfileStoreSnapshot,
} from '@/features/profiles/profileStore';
import {
  resolveOutputFileExtension,
  resolveOutputFormatVersion,
  resolveOutputSettingsMode,
  resolveSlicingFormatDefinition,
} from '@/features/slicing/formats/registry';
import { assembleSliceJob, describeSliceJobModel } from '@/features/slicing/sliceJobAssembly';

const HALOT_MAGE_PRESET_ID = 'creality-halot-mage-8k-cxdlpv4';

test('Creality Halot Mage 8K preset registers with verified CL-103L hardware dimensions and mirroring', () => {
  const preset = getAvailablePrinterPresets().find((p) => p.presetId === HALOT_MAGE_PRESET_ID);
  assert.ok(preset, 'Halot Mage 8K preset should be present in available printer presets');

  assert.equal(preset.manufacturer, 'Creality');
  assert.equal(preset.family, 'Halot Mage');
  assert.equal(preset.name, 'Halot Mage 8K');
  assert.equal(preset.display.resolutionX, 7680);
  assert.equal(preset.display.resolutionY, 4320);
  assert.equal(preset.display.outputFormat, '.cxdlpv4');
  assert.equal(preset.display.formatVersion, 'v4');
  assert.equal(preset.display.settingsMode, 'twostage');
  assert.equal(preset.display.mirrorX, true);
  assert.equal(preset.display.mirrorY, false);
  assert.equal(preset.antiAliasing, true);
  assert.equal(preset.hasCamera, false);
  assert.equal(preset.networkSupport, undefined);

  assert.deepEqual(preset.pixelSize, { x: 29.7, y: 29.7 });
  assert.equal(preset.bitDepth?.bits, 8);
  assert.ok(Math.abs(preset.buildVolumeMm.width - 228.096) < 1e-6);
  assert.ok(Math.abs(preset.buildVolumeMm.depth - 128.304) < 1e-6);
  assert.equal(preset.buildVolumeMm.height, 230);
});

test('Creality plugin registers .cxdlpv4 format definition and both twostage/simple material settings modes', () => {
  assert.equal(resolveOutputFileExtension('.cxdlpv4', 'v4'), 'cxdlpv4');
  assert.equal(resolveOutputFormatVersion('.cxdlpv4', undefined), 'v4');
  assert.equal(resolveOutputSettingsMode('.cxdlpv4', undefined), 'twostage');
  assert.equal(resolveOutputSettingsMode('.cxdlpv4', 'simple'), 'simple');

  const twostageAdapter = getProfileLocalMaterialSettingsAdapter('.cxdlpv4', 'twostage');
  assert.ok(twostageAdapter, 'twostage local material adapter should be registered');
  assert.equal(twostageAdapter.replacesDefaultMaterialSettings, true);
  const twostageKeys = new Set(twostageAdapter.fields.map((f) => f.key));
  assert.ok(twostageKeys.has('liftDistance2Mm'));
  assert.ok(twostageKeys.has('liftSpeed2MmMin'));
  assert.ok(twostageKeys.has('retractSpeed2MmMin'));
  assert.ok(twostageKeys.has('retractDistance2Mm'));
  assert.ok(twostageKeys.has('transitionLayerCount'));
  assert.ok(twostageKeys.has('waitTimeBeforeCureSec'));

  const simpleAdapter = getProfileLocalMaterialSettingsAdapter('.cxdlpv4', 'simple');
  assert.ok(simpleAdapter, 'simple local material adapter should be registered');
  const simpleKeys = new Set(simpleAdapter.fields.map((f) => f.key));
  assert.ok(simpleKeys.has('liftDistanceMm'));
  assert.ok(!simpleKeys.has('liftDistance2Mm'));
});

test('Creality Halot Mage 8K ships tuned resin presets bound to the printer preset', () => {
  const presets = getRuntimeMaterialPresets().filter(
    (m) => m.validForPresets?.includes(HALOT_MAGE_PRESET_ID),
  );
  assert.ok(presets.length >= 6, 'expected curated starting resin presets for Halot Mage 8K');

  const standard = presets.find((m) => m.templateId === 'creality-standard-8k-050-halot-mage-8k');
  assert.ok(standard, 'Standard 0.05mm preset should exist');
  assert.equal(standard.layerHeightMm, 0.05);
  assert.equal(standard.normalExposureSec, 2.8);
  assert.equal(standard.bottomExposureSec, 40);

  const miniature = presets.find((m) => m.templateId === 'creality-8k-miniature-030-halot-mage-8k');
  assert.ok(miniature, 'High-detail 0.03mm miniature preset should exist');
  assert.equal(miniature.layerHeightMm, 0.03);
  assert.equal(miniature.normalExposureSec, 2.2);
});

test('assembleSliceJob builds an optimized .cxdlpv4 slice job for Creality Halot Mage 8K', () => {
  const printerId = addPrinterProfileFromPreset(HALOT_MAGE_PRESET_ID);
  assert.ok(printerId, 'adding Halot Mage 8K preset should return a printer profile id');

  const snapshot = getProfileStoreSnapshot();
  const printerProfile = snapshot.printerProfiles.find((p) => p.id === printerId);
  assert.ok(printerProfile, 'stored Halot Mage 8K profile should be resolvable');

  const materials = getMaterialProfilesForPrinter(printerProfile.id, snapshot);
  const materialProfile = materials[0];
  assert.ok(materialProfile, 'Halot Mage 8K printer should have a default material profile');

  const formatDef = resolveSlicingFormatDefinition({ printerProfile, materialProfile });
  assert.equal(formatDef?.id, 'creality.cxdlpv4.v4');
  assert.equal(formatDef?.outputFormat, '.cxdlpv4');

  const job = assembleSliceJob({
    printerProfile,
    materialProfile,
    scene: {
      totalLayers: 200,
      tallestObjectHeightMm: 10,
      models: [
        describeSliceJobModel({
          id: 'test-model',
          name: 'Test Cube',
          polygonCount: 12,
          transform: {
            position: { x: 0, y: 0, z: 5 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
          },
        }),
      ],
    },
  });

  assert.equal(job.outputFormat, '.cxdlpv4');
  assert.equal(job.formatVersion, 'v4');
  assert.equal(job.settingsMode, 'twostage');
  assert.equal(job.sourceWidthPx, 7680);
  assert.equal(job.sourceHeightPx, 4320);
  assert.equal(job.xPackingMode, 'none');
  assert.equal(job.mirrorX, true);
  assert.equal(job.mirrorY, false);
  assert.ok(Math.abs(job.buildWidthMm - 228.096) < 1e-4);
  assert.ok(Math.abs(job.buildDepthMm - 128.304) < 1e-4);
  // 8-bit panel: dithering must stay disabled so 7-bit grayscale ramp is not quantized further.
  assert.equal(job.ditherEnabled, false);

  const meta = JSON.parse(job.metadataJson) as {
    printer: { name: string; settingsMode: string };
    cxdlpv4: {
      transitionLayerCount: number;
      liftDistanceMm: number;
      liftDistance2Mm: number;
      waitTimeBeforeCureSec: number;
    };
  };
  assert.equal(meta.printer.name, 'Halot Mage 8K');
  assert.equal(meta.printer.settingsMode, 'twostage');
  assert.equal(meta.cxdlpv4.transitionLayerCount, 8);
  assert.equal(meta.cxdlpv4.liftDistanceMm, 3);
  assert.equal(meta.cxdlpv4.liftDistance2Mm, 4);
  assert.equal(meta.cxdlpv4.waitTimeBeforeCureSec, 2);
});
