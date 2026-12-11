import * as THREE from 'three';
import type { Vec3 } from '../../types';

/** Why a leaf from `knotPos` cannot reach `tipPos`, or null when it can. */
export function leafReachProblem(params: {
    knotPos: Vec3;
    tipPos: Vec3;
    maxAngleDeg: number;
}): 'KNOT_ABOVE_TIP' | 'SHAFT_ANGLE_TOO_FLAT' | null {
    const { knotPos, tipPos, maxAngleDeg } = params;
    if (knotPos.z > tipPos.z + 0.0001) return 'KNOT_ABOVE_TIP';
    const vx = tipPos.x - knotPos.x;
    const vy = tipPos.y - knotPos.y;
    const vz = tipPos.z - knotPos.z;
    const lenSq = vx * vx + vy * vy + vz * vz;
    const angleFromUpDeg = lenSq < 0.000001
        ? 0
        : THREE.MathUtils.radToDeg(Math.acos(Math.min(1, Math.max(-1, vz / Math.sqrt(lenSq)))));
    return angleFromUpDeg > maxAngleDeg ? 'SHAFT_ANGLE_TOO_FLAT' : null;
}
