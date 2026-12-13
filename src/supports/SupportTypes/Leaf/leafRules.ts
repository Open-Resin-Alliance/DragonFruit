import { clamp } from '@/utils/math';
import type { Vec3 } from '../../types';

export type LeafReachProblem = 'KNOT_ABOVE_TIP' | 'SHAFT_ANGLE_TOO_FLAT';

/** Why a leaf from `knotPos` cannot reach `tipPos`, or null when it can. */
export function leafReachProblem(params: {
    knotPos: Vec3;
    tipPos: Vec3;
    maxAngleDeg: number;
}): LeafReachProblem | null {
    const { knotPos, tipPos, maxAngleDeg } = params;
    if (knotPos.z > tipPos.z + 0.0001) return 'KNOT_ABOVE_TIP';
    const vx = tipPos.x - knotPos.x;
    const vy = tipPos.y - knotPos.y;
    const vz = tipPos.z - knotPos.z;
    const lenSq = vx * vx + vy * vy + vz * vz;
    const angleFromUpDeg = lenSq < 0.000001
        ? 0
        : Math.acos(clamp(vz / Math.sqrt(lenSq), -1, 1)) * (180 / Math.PI);
    return angleFromUpDeg > maxAngleDeg ? 'SHAFT_ANGLE_TOO_FLAT' : null;
}
