import type { TransferCurveConfig } from '../core/types';

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Evaluates 1D cubic Bezier with endpoints P0 = 0, P3 = 1 and handles (p1, p2).
 */
function evalUnitCubicBezier(t: number, p1: number, p2: number): number {
  const u = 1 - t;
  return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t;
}

/**
 * First derivative of the unit cubic Bezier with respect to parameter t.
 */
function evalUnitCubicBezierDeriv(t: number, p1: number, p2: number): number {
  const u = 1 - t;
  return 3 * u * u * p1 + 6 * u * t * (p2 - p1) + 3 * t * t * (1 - p2);
}

/**
 * Solves monotonic B_x(t) = u for t in [0, 1] using Newton-Raphson with
 * bracketed bisection fallback, then evaluates clamped B_y(t).
 */
export function evaluateUnitCubicBezierY(
  u: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const targetX = clamp01(u);
  if (targetX <= 0) return 0;
  if (targetX >= 1) return 1;

  const cx1 = clamp01(x1);
  const cx2 = clamp01(x2);

  let lo = 0;
  let hi = 1;
  let t = targetX;

  for (let iter = 0; iter < 8; iter++) {
    const x = evalUnitCubicBezier(t, cx1, cx2);
    const err = x - targetX;
    if (Math.abs(err) < 1e-7) break;

    if (err < 0) lo = t;
    else hi = t;

    const deriv = evalUnitCubicBezierDeriv(t, cx1, cx2);
    if (Math.abs(deriv) > 1e-6) {
      const next = t - err / deriv;
      if (next > lo && next < hi) {
        t = next;
        continue;
      }
    }
    t = 0.5 * (lo + hi);
  }

  for (let iter = 0; iter < 24; iter++) {
    const x = evalUnitCubicBezier(t, cx1, cx2);
    const err = x - targetX;
    if (Math.abs(err) < 1e-7 || hi - lo < 1e-8) break;
    if (err < 0) lo = t;
    else hi = t;
    t = 0.5 * (lo + hi);
  }

  return clamp01(evalUnitCubicBezier(t, y1, y2));
}

/**
 * Evaluates a Z-elevation spacing transfer curve and returns spacing in millimetres.
 *
 * Maps `z` across `[curve.zStartMm ?? zMin, curve.zEndMm ?? zMax]` into `u in [0, 1]`,
 * applies the selected curve transfer function, and interpolates `[baseSpacingMm, endSpacingMm]`.
 */
export function evaluateTransferCurve(
  curve: TransferCurveConfig,
  z: number,
  zMin: number,
  zMax: number,
): number {
  const base = Number.isFinite(curve.baseSpacingMm) ? curve.baseSpacingMm : 2.5;
  const end = Number.isFinite(curve.endSpacingMm) ? curve.endSpacingMm : base;

  const startZ = curve.zStartMm !== undefined && Number.isFinite(curve.zStartMm) ? curve.zStartMm : zMin;
  const endZ = curve.zEndMm !== undefined && Number.isFinite(curve.zEndMm) ? curve.zEndMm : zMax;
  const span = endZ - startZ;

  if (!Number.isFinite(z) || !Number.isFinite(span) || Math.abs(span) < 1e-6) {
    return base;
  }

  const u = clamp01((z - startZ) / span);
  let v = u;

  switch (curve.type) {
    case 'linear': {
      v = u;
      break;
    }
    case 'sigmoid': {
      if (curve.steepness !== undefined && Number.isFinite(curve.steepness) && curve.steepness > 0) {
        const k = Math.max(0.1, curve.steepness);
        const sig = (x: number) => 1 / (1 + Math.exp(-k * (x - 0.5)));
        const s0 = sig(0);
        const s1 = sig(1);
        const denom = s1 - s0;
        v = denom > 1e-9 ? clamp01((sig(u) - s0) / denom) : u;
      } else {
        v = 3 * u * u - 2 * u * u * u;
      }
      break;
    }
    case 'parabolic': {
      const exp = curve.exponent !== undefined && Number.isFinite(curve.exponent)
        ? Math.max(0.05, curve.exponent)
        : 2.0;
      v = Math.pow(u, exp);
      break;
    }
    case 'cubicBezier': {
      const [x1, y1, x2, y2] = curve.controlPoints ?? [0.42, 0.0, 0.58, 1.0];
      v = evaluateUnitCubicBezierY(u, x1, y1, x2, y2);
      break;
    }
  }

  return base + v * (end - base);
}

export const CurveEvaluator = {
  evaluateTransferCurve,
  evaluateUnitCubicBezierY,
};
