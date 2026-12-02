import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildSceneSliceRun,
  resolveSceneSliceJob,
  type SceneSliceGeometry,
  type SceneSliceJobOptions,
} from '../sceneSliceJob';
import { SUPPORT_HALO_DEFAULTS } from '../../../src/features/slicing/supportHalo';

const REPO_ROOT = join(__dirname, '../../..');
const S4U_16K_BUNDLE = JSON.parse(
  readFileSync(join(REPO_ROOT, 'scripts/bench/printers/saturn_4_ultra_16k-bundle.json'), 'utf-8'),
) as unknown;

const TEST_GEOMETRY: SceneSliceGeometry = {
  maxZMm: 22.2,
  modelTriangleCount: 12,
  models: [
    {
      id: 'cube-1',
      name: 'Cube.stl',
      polygonCount: 12,
      transform: {
        position: { x: 0, y: 0, z: 13.5355 },
        rotation: { x: 0.7854, y: 0.7854, z: 1.5708 },
        scale: { x: 1, y: 1, z: 1 },
      },
    },
  ],
};

const HALO_ON = { antiAliasingSettings: { supportHaloEnabled: true } };

function assembleJobPayload(options: SceneSliceJobOptions): Record<string, unknown> {
  const job = resolveSceneSliceJob({
    printer: S4U_16K_BUNDLE,
    ...options,
  });
  const run = buildSceneSliceRun(job, TEST_GEOMETRY, 'positions.bin', 'out.ctb', 'job.json');
  assert.ok(run.jobJson, 'Expected jobJson to be produced when printer is provided');
  return JSON.parse(run.jobJson) as Record<string, unknown>;
}

test('scene slice: a Support Adjustments file turns the halo on with the calibrated values and leaves the preset in charge', () => {
  const noHalo = assembleJobPayload({ aaPreset: 'raw' });
  const withHalo = assembleJobPayload({ aaPreset: 'raw', aaSettings: HALO_ON });

  assert.equal(noHalo.support_halo_enabled, false);
  assert.equal(withHalo.support_halo_enabled, true);
  assert.equal(withHalo.support_halo_radius_mm, SUPPORT_HALO_DEFAULTS.supportHaloRadiusMm);
  assert.equal(withHalo.support_halo_inverse_scale_percent, SUPPORT_HALO_DEFAULTS.supportHaloInverseScalePercent);
  assert.equal(withHalo.support_halo_max_intensity_percent, SUPPORT_HALO_DEFAULTS.supportHaloMaxIntensityPercent);
  assert.equal(withHalo.support_halo_profile, SUPPORT_HALO_DEFAULTS.supportHaloProfile);
  assert.equal(withHalo.support_halo_scope, SUPPORT_HALO_DEFAULTS.supportHaloScope);
  assert.equal(withHalo.support_halo_max_tip_diameter_mm, SUPPORT_HALO_DEFAULTS.supportHaloMaxTipDiameterMm);

  for (const field of ['anti_aliasing_level', 'anti_aliasing_mode', 'blur_brush_radius_px', 'z_blur_radius_layers']) {
    assert.equal(withHalo[field], noHalo[field], `the halo leaves ${field} to the raw preset`);
  }
});

test('scene slice: the halo is orthogonal to the sharp, balanced and smooth presets', () => {
  for (const aaPreset of ['sharp', 'balanced', 'smooth'] as const) {
    const plain = assembleJobPayload({ aaPreset });
    const withHalo = assembleJobPayload({ aaPreset, aaSettings: HALO_ON });
    assert.equal(withHalo.support_halo_enabled, true, aaPreset);
    for (const field of ['anti_aliasing_level', 'anti_aliasing_mode', 'blur_brush_radius_px', 'z_blur_radius_layers', 'z_blend_look_back']) {
      assert.equal(withHalo[field], plain[field], `${aaPreset}: ${field}`);
    }
  }
});

test('scene slice: manual halo settings reach the job once Auto is off', () => {
  const job = assembleJobPayload({
    aaSettings: {
      antiAliasingSettings: {
        supportHaloEnabled: true,
        supportHaloAuto: false,
        supportHaloRadiusMm: 0.22,
        supportHaloInverseScalePercent: 50,
        supportHaloMaxIntensityPercent: 40,
        supportHaloProfile: 'gaussian',
        supportHaloScope: 'full_supports',
        supportHaloMaxTipDiameterMm: 1.2,
      },
    },
  });
  assert.equal(job.support_halo_radius_mm, 0.22);
  assert.equal(job.support_halo_inverse_scale_percent, 50);
  assert.equal(job.support_halo_max_intensity_percent, 40);
  assert.equal(job.support_halo_profile, 'gaussian');
  assert.equal(job.support_halo_scope, 'full_supports');
  assert.equal(job.support_halo_max_tip_diameter_mm, 1.2);
});

test('scene slice: anti-aliasing settings in the same file turn the override on, as the panel does', () => {
  const daa = assembleJobPayload({
    aaSettings: {
      antiAliasingSettings: {
        mode: '3DAA',
        level: '16x',
        useCustomLevel: true,
        zBlurRadiusLayers: 2,
        useCustomZBlurRadius: true,
        supportHaloEnabled: true,
      },
    },
  });
  assert.equal(daa.anti_aliasing_mode, 'Vertical2');
  assert.equal(daa.anti_aliasing_level, '16x');
  assert.equal(daa.z_blur_radius_layers, 2);
  // The look-back is not a setting: the app always takes the balanced preset's.
  assert.equal(daa.z_blend_look_back, assembleJobPayload({ aaPreset: 'balanced' }).z_blend_look_back);
  assert.equal(daa.support_halo_enabled, true);
});
