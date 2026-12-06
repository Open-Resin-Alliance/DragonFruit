/**
 * Hole-punch depth rules. Pure, so the CLI and scripts can ask the same
 * questions the panel does (ADR-0045).
 */

/** How far past the shell a default hole reaches, so it breaks through. */
export const HOLE_PUNCH_DEPTH_OFFSET_FROM_SHELL_MM = 1;

/** Where the auto-depth ray starts, measured back along the surface normal. */
export const HOLE_PUNCH_AUTO_DEPTH_RAY_START_OFFSET_MM = 0.3;

/** How far inside the mesh an auto-depth hit has to land to count. */
export const HOLE_PUNCH_AUTO_DEPTH_MIN_INSIDE_MM = 1;

/** The depth a hole gets for a given shell, clamped to the panel's range. */
export function getDefaultHolePunchDepthMm(shellThicknessMm: number): number {
  return Number(
    Math.min(120, Math.max(1, shellThicknessMm + HOLE_PUNCH_DEPTH_OFFSET_FROM_SHELL_MM)).toFixed(1),
  );
}
