import assert from 'node:assert/strict';
import test from 'node:test';

import calibration from '@/config/supportHalo.json';
import {
  calibratedSupportHalo,
  clampSupportHaloNumber,
  resolveSupportHalo,
  SUPPORT_HALO_BOUNDS,
  SUPPORT_HALO_DEFAULTS,
  SUPPORT_HALO_PROFILES,
  SUPPORT_HALO_SCOPES,
} from '../supportHalo';

test('the calibration file names a known profile and scope, and each default sits inside its bounds', () => {
  assert.ok(SUPPORT_HALO_PROFILES.includes(calibration.profile as never), calibration.profile);
  assert.ok(SUPPORT_HALO_SCOPES.includes(calibration.scope as never), calibration.scope);
  for (const [field, bound] of Object.entries(SUPPORT_HALO_BOUNDS)) {
    assert.ok(bound.min <= bound.default && bound.default <= bound.max, field);
  }
});

test('Auto is the default and stands for the calibrated values whatever else is stored', () => {
  const stored = {
    supportHaloEnabled: true,
    supportHaloRadiusMm: 0.35,
    supportHaloInverseScalePercent: 40,
    supportHaloMaxIntensityPercent: 80,
    supportHaloProfile: 'linear',
    supportHaloScope: 'full_supports',
    supportHaloMaxTipDiameterMm: 2,
  };
  assert.deepEqual(resolveSupportHalo(stored), { ...SUPPORT_HALO_DEFAULTS, supportHaloEnabled: true });
  assert.deepEqual(resolveSupportHalo({ ...stored, supportHaloAuto: true }), { ...SUPPORT_HALO_DEFAULTS, supportHaloEnabled: true });
});

test('nothing stored is the calibrated halo, switched off', () => {
  assert.deepEqual(resolveSupportHalo(undefined), SUPPORT_HALO_DEFAULTS);
  assert.deepEqual(resolveSupportHalo({}), SUPPORT_HALO_DEFAULTS);
  assert.equal(SUPPORT_HALO_DEFAULTS.supportHaloEnabled, false);
});

test('manual settings are kept to their bounds and their known values', () => {
  const high = resolveSupportHalo({
    supportHaloAuto: false,
    supportHaloRadiusMm: 9.9,
    supportHaloInverseScalePercent: 500,
    supportHaloMaxIntensityPercent: 250,
    supportHaloProfile: 'exponential',
    supportHaloScope: 'full_supports',
    supportHaloMaxTipDiameterMm: 12.5,
  });
  assert.equal(high.supportHaloRadiusMm, SUPPORT_HALO_BOUNDS.supportHaloRadiusMm.max);
  assert.equal(high.supportHaloInverseScalePercent, SUPPORT_HALO_BOUNDS.supportHaloInverseScalePercent.max);
  assert.equal(high.supportHaloMaxIntensityPercent, SUPPORT_HALO_BOUNDS.supportHaloMaxIntensityPercent.max);
  assert.equal(high.supportHaloMaxTipDiameterMm, SUPPORT_HALO_BOUNDS.supportHaloMaxTipDiameterMm.max);
  assert.equal(high.supportHaloProfile, 'exponential');
  assert.equal(high.supportHaloScope, 'full_supports');

  const low = resolveSupportHalo({
    supportHaloAuto: false,
    supportHaloRadiusMm: -0.3,
    supportHaloInverseScalePercent: -50,
    supportHaloMaxIntensityPercent: -15,
    supportHaloProfile: 'invalid-profile',
    supportHaloScope: 'invalid-scope',
    supportHaloMaxTipDiameterMm: 0.01,
  });
  assert.equal(low.supportHaloRadiusMm, SUPPORT_HALO_BOUNDS.supportHaloRadiusMm.min);
  assert.equal(low.supportHaloInverseScalePercent, SUPPORT_HALO_BOUNDS.supportHaloInverseScalePercent.min);
  assert.equal(low.supportHaloMaxIntensityPercent, SUPPORT_HALO_BOUNDS.supportHaloMaxIntensityPercent.min);
  assert.equal(low.supportHaloMaxTipDiameterMm, SUPPORT_HALO_BOUNDS.supportHaloMaxTipDiameterMm.min);
  assert.equal(low.supportHaloProfile, SUPPORT_HALO_DEFAULTS.supportHaloProfile);
  assert.equal(low.supportHaloScope, SUPPORT_HALO_DEFAULTS.supportHaloScope);
});

test('a missing or non-numeric manual value takes the default, and the scaling is whole percent', () => {
  assert.equal(clampSupportHaloNumber('supportHaloRadiusMm', undefined), SUPPORT_HALO_DEFAULTS.supportHaloRadiusMm);
  assert.equal(clampSupportHaloNumber('supportHaloRadiusMm', 'wide'), SUPPORT_HALO_DEFAULTS.supportHaloRadiusMm);
  assert.equal(resolveSupportHalo({ supportHaloAuto: false, supportHaloInverseScalePercent: 42.6 }).supportHaloInverseScalePercent, 43);
});

test('the calibrated values leave the two switches alone', () => {
  const calibrated = calibratedSupportHalo();
  assert.equal('supportHaloEnabled' in calibrated, false);
  assert.equal('supportHaloAuto' in calibrated, false);
  assert.deepEqual({ ...SUPPORT_HALO_DEFAULTS, ...calibrated }, SUPPORT_HALO_DEFAULTS);
});
