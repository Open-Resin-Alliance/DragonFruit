export const MIN_BRUSH_RADIUS_MM = 0.1;
export const SLIDER_MAX_BRUSH_RADIUS_MM = 20.0;
export const MAX_BRUSH_RADIUS_MM = 100.0;

/**
 * Maps brush radius in mm (0.1..20.0) onto a 0..100 logarithmic slider scale
 * so fine 0.1..2.0 mm adjustments have generous precision.
 */
export function radiusToSliderValue(radiusMm: number): number {
  if (!Number.isFinite(radiusMm) || radiusMm <= MIN_BRUSH_RADIUS_MM) return 0;
  if (radiusMm >= SLIDER_MAX_BRUSH_RADIUS_MM) return 100;
  const logMin = Math.log10(MIN_BRUSH_RADIUS_MM);
  const logMax = Math.log10(SLIDER_MAX_BRUSH_RADIUS_MM);
  const ratio = (Math.log10(radiusMm) - logMin) / (logMax - logMin);
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

/**
 * Inverse of `radiusToSliderValue`: maps 0..100 slider value back to mm
 * rounded to 0.1 mm increments.
 */
export function sliderValueToRadius(sliderVal: number): number {
  const clamped = Number.isFinite(sliderVal) ? Math.max(0, Math.min(100, sliderVal)) : 0;
  const logMin = Math.log10(MIN_BRUSH_RADIUS_MM);
  const logMax = Math.log10(SLIDER_MAX_BRUSH_RADIUS_MM);
  const raw = Math.pow(10, logMin + (clamped / 100) * (logMax - logMin));
  return Math.max(MIN_BRUSH_RADIUS_MM, Math.round(raw * 10) / 10);
}

/** Clamps a typed brush radius value into `[0.1, 100.0]` mm. */
export function clampBrushRadius(value: number): number {
  if (!Number.isFinite(value)) return 2.0;
  return Math.max(MIN_BRUSH_RADIUS_MM, Math.min(MAX_BRUSH_RADIUS_MM, Math.round(value * 10) / 10));
}

/** Clamps an angle setting in degrees to `[min, max]`. */
export function clampAngleDeg(value: number, min = 1, max = 90): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Clamps Slot 0 blocker standoff buffer in mm to `[0.0, 10.0]`. */
export function clampBlockerBufferMm(value: number): number {
  if (!Number.isFinite(value)) return 0.1;
  return Math.max(0, Math.min(10, Math.round(value * 100) / 100));
}

/** Formats a compact numeric count (e.g. `1240` -> `1.2k`) for tight slot badges. */
export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(Math.round(count));
}
