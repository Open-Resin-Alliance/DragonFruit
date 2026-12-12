import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canonicalizeLoops2D,
  evaluateTransferCurve,
  evaluateUnitCubicBezierY,
  insetLoopsByEdt2D,
  meijster2DSqToVoid,
  pointInPolygon2D,
  signedArea2DLoop,
  type Loop2DWithZ,
} from '../engine';

function segmentsIntersectProper(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  c: readonly [number, number, number],
  d: readonly [number, number, number],
): boolean {
  const orient = (
    p: readonly [number, number, number],
    q: readonly [number, number, number],
    r: readonly [number, number, number],
  ) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);

  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return ((o1 > 1e-8 && o2 < -1e-8) || (o1 < -1e-8 && o2 > 1e-8)) &&
    ((o3 > 1e-8 && o4 < -1e-8) || (o3 < -1e-8 && o4 > 1e-8));
}

function hasSelfIntersection(ring: Loop2DWithZ): boolean {
  const m = ring.length;
  for (let i = 0; i < m; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % m];
    for (let j = i + 2; j < m; j++) {
      if (i === 0 && j === m - 1) continue;
      if (segmentsIntersectProper(a, b, ring[j], ring[(j + 1) % m])) return true;
    }
  }
  return false;
}

describe('Engine Suite 1: CurveEvaluator & 2D Meijster EDT Loop Inset', () => {
  describe('1. CurveEvaluator transfer functions', () => {
    it('evaluates linear, sigmoid, and parabolic transfer curves accurately across Z bounds', () => {
      const lin = { type: 'linear' as const, baseSpacingMm: 2.0, endSpacingMm: 6.0 };
      assert.equal(evaluateTransferCurve(lin, 0, 0, 10), 2.0);
      assert.equal(evaluateTransferCurve(lin, 5, 0, 10), 4.0);
      assert.equal(evaluateTransferCurve(lin, 10, 0, 10), 6.0);
      // Out-of-bounds clamping
      assert.equal(evaluateTransferCurve(lin, -5, 0, 10), 2.0);
      assert.equal(evaluateTransferCurve(lin, 25, 0, 10), 6.0);
      // Zero Z span returns baseSpacingMm
      assert.equal(evaluateTransferCurve(lin, 3, 3, 3), 2.0);

      const sigDefault = { type: 'sigmoid' as const, baseSpacingMm: 1.0, endSpacingMm: 5.0 };
      assert.equal(evaluateTransferCurve(sigDefault, 0, 0, 10), 1.0);
      assert.ok(Math.abs(evaluateTransferCurve(sigDefault, 5, 0, 10) - 3.0) < 1e-9);
      assert.equal(evaluateTransferCurve(sigDefault, 10, 0, 10), 5.0);
      assert.ok(evaluateTransferCurve(sigDefault, 2.5, 0, 10) < 2.0);

      const sigSteep = { type: 'sigmoid' as const, baseSpacingMm: 1.0, endSpacingMm: 5.0, steepness: 12 };
      assert.ok(evaluateTransferCurve(sigSteep, 2.5, 0, 10) < evaluateTransferCurve(sigDefault, 2.5, 0, 10));
      assert.ok(evaluateTransferCurve(sigSteep, 7.5, 0, 10) > evaluateTransferCurve(sigDefault, 7.5, 0, 10));

      const para = { type: 'parabolic' as const, baseSpacingMm: 2.0, endSpacingMm: 10.0, exponent: 2 };
      assert.ok(Math.abs(evaluateTransferCurve(para, 5, 0, 10) - 4.0) < 1e-9);
      const paraCube = { type: 'parabolic' as const, baseSpacingMm: 2.0, endSpacingMm: 10.0, exponent: 3 };
      assert.ok(Math.abs(evaluateTransferCurve(paraCube, 5, 0, 10) - 3.0) < 1e-9);
    });

    it('solves cubicBezier B_x(t) = u so both x and y control points measurably affect spacing', () => {
      // Exact identity diagonal: P1=(0.25, 0.25), P2=(0.75, 0.75) => B_y(t) == u
      const diagVal = evaluateUnitCubicBezierY(0.37, 0.25, 0.25, 0.75, 0.75);
      assert.ok(Math.abs(diagVal - 0.37) < 1e-5, `expected ~0.37, got ${diagVal}`);

      // Same y1/y2 (0.2, 0.8), different x1/x2 handles MUST produce measurably different spacing
      const leftSkew = {
        type: 'cubicBezier' as const,
        baseSpacingMm: 1.5,
        endSpacingMm: 5.5,
        controlPoints: [0.05, 0.5, 0.25, 0.8] as [number, number, number, number],
      };
      const rightSkew = {
        type: 'cubicBezier' as const,
        baseSpacingMm: 1.5,
        endSpacingMm: 5.5,
        controlPoints: [0.75, 0.5, 0.95, 0.8] as [number, number, number, number],
      };

      const vLeft = evaluateTransferCurve(leftSkew, 5, 0, 10);
      const vRight = evaluateTransferCurve(rightSkew, 5, 0, 10);
      assert.ok(
        Math.abs(vLeft - vRight) > 0.5,
        `changing x1/x2 handles must alter output spacing significantly (left=${vLeft}, right=${vRight})`,
      );
      assert.ok(vLeft > vRight, `earlier X handles should reach higher Y earlier (left=${vLeft}, right=${vRight})`);

      // Endpoints always map cleanly to [baseSpacingMm, endSpacingMm]
      assert.equal(evaluateTransferCurve(leftSkew, 0, 0, 10), 1.5);
      assert.equal(evaluateTransferCurve(leftSkew, 10, 0, 10), 5.5);
      assert.ok(vLeft >= 1.5 && vLeft <= 5.5);
      assert.ok(vRight >= 1.5 && vRight <= 5.5);

      // Same x1/x2, different y1/y2 handles also alter spacing
      const lowY = {
        type: 'cubicBezier' as const,
        baseSpacingMm: 1.5,
        endSpacingMm: 5.5,
        controlPoints: [0.4, 0.05, 0.6, 0.15] as [number, number, number, number],
      };
      const highY = {
        type: 'cubicBezier' as const,
        baseSpacingMm: 1.5,
        endSpacingMm: 5.5,
        controlPoints: [0.4, 0.85, 0.6, 0.95] as [number, number, number, number],
      };
      assert.ok(evaluateTransferCurve(highY, 5, 0, 10) - evaluateTransferCurve(lowY, 5, 0, 10) > 1.5);
    });
  });

  describe('2. 2D Meijster EDT & Marching Squares level-set inset', () => {
    it('computes exact squared Euclidean distances to nearest void pixel', () => {
      // 7x7 grid with 5x5 filled square in the middle (indices 1..5)
      const w = 7;
      const h = 7;
      const mask = new Uint8Array(w * h);
      for (let y = 1; y <= 5; y++) {
        for (let x = 1; x <= 5; x++) mask[y * w + x] = 1;
      }
      const dtSq = meijster2DSqToVoid(mask, w, h);
      assert.equal(dtSq[0], 0);
      assert.equal(dtSq[1 * w + 1], 1); // 1 pixel from void border
      assert.equal(dtSq[2 * w + 2], 4); // 2 pixels from void border
      assert.equal(dtSq[3 * w + 3], 9); // center is 3 pixels from border
    });

    it('insets a concave L-shaped loop without self-intersection and interpolates Z', () => {
      const lShape: Loop2DWithZ = [
        [0, 0, 1.0],
        [12, 0, 1.0],
        [12, 4, 2.0],
        [4, 4, 2.0],
        [4, 12, 3.0],
        [0, 12, 3.0],
      ];
      const result = insetLoopsByEdt2D([lShape], 1.0);
      assert.equal(result.length, 1, 'concave L-shape should remain a single valid outer loop');

      const ring = result[0];
      assert.ok(ring.length >= 6);
      assert.ok(signedArea2DLoop(ring) > 0, 'outer ring must be canonicalized CCW');
      assert.ok(!hasSelfIntersection(ring), 'EDT level-set inset must have zero self-intersections');

      const origArea = Math.abs(signedArea2DLoop(lShape)) * 0.5;
      const insetArea = Math.abs(signedArea2DLoop(ring)) * 0.5;
      assert.ok(insetArea > 15 && insetArea < origArea * 0.7, `unexpected inset area ${insetArea}`);

      for (const pt of ring) {
        assert.ok(pointInPolygon2D(pt[0], pt[1], lShape), `inset vertex (${pt[0]}, ${pt[1]}) must stay inside L-shape`);
        assert.ok(pt[2] >= 0.99 && pt[2] <= 3.01, `interpolated Z=${pt[2]} must stay within input Z range`);
      }
    });

    it('preserves thin-ribbon centerline via 0.55 * maxNegPhi survival instead of vanishing', () => {
      // Narrow 0.8 mm tall strip requested to inset by 1.2 mm (> half-width 0.4 mm)
      const thinRibbon: Loop2DWithZ = [
        [0, 0, 0],
        [14, 0, 0],
        [14, 0.8, 0],
        [0, 0.8, 0],
      ];
      const preserved = insetLoopsByEdt2D([thinRibbon], 1.2);
      assert.equal(preserved.length, 1, 'thin ribbon must survive via 0.55 * maxNegPhi centerline preservation');
      assert.ok(preserved[0].length >= 4);
      for (const pt of preserved[0]) {
        assert.ok(pointInPolygon2D(pt[0], pt[1], thinRibbon), 'preserved centerline vertex must lie inside ribbon');
      }

      // When strictDropIfCollapsed is true (concentric infill termination), it collapses cleanly
      const dropped = insetLoopsByEdt2D([thinRibbon], 1.2, { strictDropIfCollapsed: true });
      assert.equal(dropped.length, 0, 'strictDropIfCollapsed must return empty when ribbon collapses');
    });

    it('handles outer loop with interior hole and canonicalizes winding (CCW outer, CW hole)', () => {
      const outer: Loop2DWithZ = [
        [0, 0, 0],
        [20, 0, 0],
        [20, 20, 0],
        [0, 20, 0],
      ];
      const hole: Loop2DWithZ = [
        [7, 7, 0],
        [7, 13, 0],
        [13, 13, 0],
        [13, 7, 0],
      ];
      const inset = insetLoopsByEdt2D([outer, hole], 1.0);
      const canon = canonicalizeLoops2D(inset);
      assert.equal(canon.length, 2, 'outer + hole should produce 2 loops');
      assert.ok(signedArea2DLoop(canon[0]) > 0, 'largest ring (outer) must be CCW');
      assert.ok(signedArea2DLoop(canon[1]) < 0, 'interior hole ring must be CW');
    });
  });
});
