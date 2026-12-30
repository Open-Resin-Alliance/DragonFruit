import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  HOLE_PUNCH_DEPTH_OFFSET_FROM_SHELL_MM,
  getDefaultHolePunchDepthMm,
} from '../holePunchDepthRules';

describe('getDefaultHolePunchDepthMm', () => {
  it('reaches past the shell so the hole breaks through', () => {
    assert.equal(
      getDefaultHolePunchDepthMm(2),
      2 + HOLE_PUNCH_DEPTH_OFFSET_FROM_SHELL_MM,
    );
  });

  it('keeps one decimal place', () => {
    assert.equal(getDefaultHolePunchDepthMm(1.25), 2.3);
  });

  it('never goes below the 1 mm floor', () => {
    assert.equal(getDefaultHolePunchDepthMm(0), 1);
    assert.equal(getDefaultHolePunchDepthMm(-5), 1);
  });

  it('caps at 120 mm', () => {
    assert.equal(getDefaultHolePunchDepthMm(500), 120);
  });

  it('is pure: the same shell gives the same depth', () => {
    assert.equal(getDefaultHolePunchDepthMm(3.4), getDefaultHolePunchDepthMm(3.4));
  });
});
