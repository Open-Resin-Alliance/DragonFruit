import assert from 'node:assert/strict';
import test from 'node:test';

import IslandInstancesOverlayDefault, {
  CONSOLIDATED_VOXEL_COLOR_RGB,
  IslandInstancesOverlay,
  MIN_PIN_SCREEN_RADIUS_CSS_PX,
  MIN_SCREEN_RADIUS_CSS_PX,
  PIN_EXTRA_DEPTH_BIAS_MM,
  computeInstanceDepthBiasMm,
} from '../IslandInstancesOverlay';

test('IslandInstancesOverlay exports required constants, component, and default export', () => {
  assert.equal(typeof IslandInstancesOverlay, 'function');
  assert.equal(IslandInstancesOverlayDefault, IslandInstancesOverlay);
  assert.equal(MIN_SCREEN_RADIUS_CSS_PX, 2);
  assert.equal(MIN_PIN_SCREEN_RADIUS_CSS_PX, 3.5);
  assert.equal(PIN_EXTRA_DEPTH_BIAS_MM, 0.03);
  assert.deepEqual(CONSOLIDATED_VOXEL_COLOR_RGB, [0.20, 0.92, 0.82]);
});

test('computeInstanceDepthBiasMm scales with layer height above 0.08 mm floor and guards invalid input', () => {
  const approx = (actual: number, expected: number) => {
    assert.ok(Math.abs(actual - expected) < 1e-12, `expected ${actual} ≈ ${expected}`);
  };

  approx(computeInstanceDepthBiasMm(), 0.08);
  approx(computeInstanceDepthBiasMm(0.05), 0.08);
  approx(computeInstanceDepthBiasMm(0.02), 0.08);
  approx(computeInstanceDepthBiasMm(0.03), 0.08);
  approx(computeInstanceDepthBiasMm(0.1), 0.16);
  approx(computeInstanceDepthBiasMm(0.2), 0.32);

  for (const invalid of [0, -0.05, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    approx(computeInstanceDepthBiasMm(invalid), 0.08);
  }
});
