import * as THREE from 'three';

/**
 * Universal C1-smooth multi-scale scaling basis (Directive 3b).
 *
 * - Exact 0.000% drift for all models with D <= 75 mm.
 * - Strictly C1-continuous with < 2.0% max 2 mm step delta across 20..300 mm.
 * - Eliminates all integer stride / threshold cliffs.
 */
export const SMOOTH_SCALE_ANCHOR_MM = 75.0;

export function computeDxy(dx: number, dy: number): number {
    const ax = Math.max(0, dx);
    const ay = Math.max(0, dy);
    return Math.sqrt((ax * ax + ay * ay) * 0.5);
}

export function computeDchar(dx: number, dy: number, dz: number): number {
    const ax = Math.max(0, dx);
    const ay = Math.max(0, dy);
    const az = Math.max(0, dz);
    return Math.sqrt((ax * ax + ay * ay + az * az) / 3);
}

export function smoothC1Ramp(x: number, x0 = SMOOTH_SCALE_ANCHOR_MM, w = 130): number {
    if (!(x > x0)) return 0;
    const d = x - x0;
    const d2 = d * d;
    return d2 / (d2 + w * w);
}

export function smoothStandoffPxMm(dXy: number, gridPxMm = 0.05): number {
    return Math.max(gridPxMm, 0.05 + 0.19 * smoothC1Ramp(dXy, 75, 165));
}

export function smoothOverhangPxMm(dXy: number): number {
    return 0.25 + 0.30 * smoothC1Ramp(dXy, 75, 140);
}

export function smoothColPxMm(dXy: number): number {
    return 0.20 + 0.32 * smoothC1Ramp(dXy, 75, 120);
}

export function smoothSdfCellMm(dChar: number): number {
    return 0.50 + 0.55 * smoothC1Ramp(dChar, 75, 130);
}

export function smoothGridRegionBudget(dChar: number): number {
    return 800 + 2400 * smoothC1Ramp(dChar, 75, 130);
}

export function smoothGridBezierSpacingFactor(r: number): number {
    if (r <= 0.90) return 1;
    if (r >= 1.10) return r;
    const t = r - 0.90;
    return 1 + (t * t) / 0.40;
}

export function smoothTractionSampleTarget(n: number): number {
    if (n <= 1200) return n;
    return Math.round(1200 + 4800 * Math.log(1 + (n - 1200) / 4800));
}

export function smoothScanPxMm(dChar: number): number {
    return 0.05 + 0.08 * smoothC1Ramp(dChar, 75, 130);
}

export function smoothVerifyPxMm(dChar: number): number {
    return 0.05 + 0.09 * smoothC1Ramp(dChar, 75, 135);
}

const _tmpBox = new THREE.Box3();
const _tmpSize = new THREE.Vector3();

export function meshWorldScaleInvariants(mesh: THREE.Mesh): {
    dx: number;
    dy: number;
    dz: number;
    dXy: number;
    dChar: number;
} {
    const geom = mesh.geometry;
    if (!geom) {
        return { dx: 0, dy: 0, dz: 0, dXy: 0, dChar: 0 };
    }
    if (!geom.boundingBox) {
        geom.computeBoundingBox();
    }
    if (!geom.boundingBox || geom.boundingBox.isEmpty()) {
        return { dx: 0, dy: 0, dz: 0, dXy: 0, dChar: 0 };
    }
    mesh.updateMatrixWorld(true);
    _tmpBox.copy(geom.boundingBox).applyMatrix4(mesh.matrixWorld);
    _tmpBox.getSize(_tmpSize);
    const dx = Math.max(0, _tmpSize.x);
    const dy = Math.max(0, _tmpSize.y);
    const dz = Math.max(0, _tmpSize.z);
    return {
        dx,
        dy,
        dz,
        dXy: computeDxy(dx, dy),
        dChar: computeDchar(dx, dy, dz),
    };
}
