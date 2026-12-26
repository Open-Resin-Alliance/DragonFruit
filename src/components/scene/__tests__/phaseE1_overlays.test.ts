import assert from 'node:assert/strict';
import test from 'node:test';

import { computeInstanceDepthBiasMm } from '../IslandInstancesOverlay';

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
