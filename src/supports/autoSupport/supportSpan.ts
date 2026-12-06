import type * as THREE from 'three';
import { footprintX, footprintY, footprintZ } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type { Vec3 } from '../types';
import { hasSolidSurfaceBridge } from './coverage';

/** Longest free span the coverage proxy distinguishes (mm). */
export const MAX_FREE_SPAN_MM = 10;
/** Span at which a footprint yields to bending rather than to coverage alone. */
export const HIGH_LEVERAGE_SPAN_MM = 4;

const SPAN_BUCKET_MM = 2.5;
const MAX_RING = Math.ceil(MAX_FREE_SPAN_MM / SPAN_BUCKET_MM);
const PLATE_EPSILON_MM = 0.5;

function bucketKey(cx: number, cy: number): number {
    return (cx + 4096) * 8192 + (cy + 4096);
}

/**
 * Plan-distance index over holding tips. One bucket is `2.5 mm` on a side, so
 * probing `±MAX_RING` (`±4`) covers every tip within `MAX_FREE_SPAN_MM` while
 * keeping candidate sets small. When a mesh is provided, candidates are sorted
 * ascending by `d2` so the first candidate passing `hasSolidSurfaceBridge` is
 * guaranteed to be the nearest bridged tip.
 */
export class HoldingTipIndex {
    private readonly buckets = new Map<number, Vec3[]>();
    private readonly _candTips: Array<{ tip: Vec3; d2: number }> = [];

    constructor(tips: readonly Vec3[]) {
        for (const tip of tips) {
            const key = bucketKey(Math.floor(tip.x / SPAN_BUCKET_MM), Math.floor(tip.y / SPAN_BUCKET_MM));
            const bucket = this.buckets.get(key);
            if (bucket) bucket.push(tip);
            else this.buckets.set(key, [tip]);
        }
    }

    /** Plan distance to the nearest tip at or below `zMm`, capped at `MAX_FREE_SPAN_MM`. */
    nearestBelow(x: number, y: number, zMm: number, mesh?: THREE.Mesh): number {
        const cx = Math.floor(x / SPAN_BUCKET_MM);
        const cy = Math.floor(y / SPAN_BUCKET_MM);
        const maxDistSq = MAX_FREE_SPAN_MM * MAX_FREE_SPAN_MM;

        if (!mesh) {
            let best = maxDistSq;
            for (let dx = -MAX_RING; dx <= MAX_RING; dx++) {
                const minDx = dx === 0 ? 0 : (Math.abs(dx) - 1) * SPAN_BUCKET_MM;
                const minDxSq = minDx * minDx;
                if (minDxSq >= best) continue;
                for (let dy = -MAX_RING; dy <= MAX_RING; dy++) {
                    const minDy = dy === 0 ? 0 : (Math.abs(dy) - 1) * SPAN_BUCKET_MM;
                    if (minDxSq + minDy * minDy >= best) continue;
                    const bucket = this.buckets.get(bucketKey(cx + dx, cy + dy));
                    if (!bucket) continue;
                    for (const tip of bucket) {
                        if (tip.z > zMm + PLATE_EPSILON_MM) continue;
                        const ddx = x - tip.x;
                        const ddy = y - tip.y;
                        const d2 = ddx * ddx + ddy * ddy;
                        if (d2 < best) best = d2;
                    }
                }
            }
            return Math.min(MAX_FREE_SPAN_MM, Math.sqrt(best));
        }

        const cands = this._candTips;
        cands.length = 0;
        for (let dx = -MAX_RING; dx <= MAX_RING; dx++) {
            const minDx = dx === 0 ? 0 : (Math.abs(dx) - 1) * SPAN_BUCKET_MM;
            const minDxSq = minDx * minDx;
            if (minDxSq >= maxDistSq) continue;
            for (let dy = -MAX_RING; dy <= MAX_RING; dy++) {
                const minDy = dy === 0 ? 0 : (Math.abs(dy) - 1) * SPAN_BUCKET_MM;
                if (minDxSq + minDy * minDy >= maxDistSq) continue;
                const bucket = this.buckets.get(bucketKey(cx + dx, cy + dy));
                if (!bucket) continue;
                for (const tip of bucket) {
                    if (tip.z > zMm + PLATE_EPSILON_MM) continue;
                    const ddx = x - tip.x;
                    const ddy = y - tip.y;
                    const d2 = ddx * ddx + ddy * ddy;
                    if (d2 < maxDistSq) {
                        cands.push({ tip, d2 });
                    }
                }
            }
        }

        if (cands.length === 0) return MAX_FREE_SPAN_MM;
        if (cands.length > 1) {
            cands.sort((a, b) => a.d2 - b.d2);
        }

        const queryPos = { x, y, z: zMm };
        for (let i = 0; i < cands.length; i++) {
            const { tip, d2 } = cands[i];
            if (d2 > 0.35 * 0.35 || Math.abs(zMm - tip.z) > 0.25) {
                if (!hasSolidSurfaceBridge(mesh, queryPos, tip)) continue;
            }
            return Math.min(MAX_FREE_SPAN_MM, Math.sqrt(d2));
        }
        return MAX_FREE_SPAN_MM;
    }
}

/** Worst plan distance from any footprint cell to a holding tip below it. */
export function freeSpanForRegion(region: DetectedIsland, index: HoldingTipIndex, fallbackZ: number, mesh?: THREE.Mesh): number {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return MAX_FREE_SPAN_MM;
    let worst = 0;
    for (let i = 0; i < voxels.count; i++) {
        const x = footprintX(voxels, i);
        const y = footprintY(voxels, i);
        const z = footprintZ(voxels, i) ?? fallbackZ;
        const span = index.nearestBelow(x, y, z, mesh);
        if (span > worst) {
            worst = span;
            if (worst >= MAX_FREE_SPAN_MM) break;
        }
    }
    return worst;
}

/** The footprint cell furthest from any holding tip below it. */
export function longestFreeSpanCell(
    region: DetectedIsland,
    index: HoldingTipIndex,
    fallbackZ: number,
    mesh?: THREE.Mesh,
): { cell: { x: number; y: number; z: number }; spanMm: number } | null {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return null;
    let best: { cell: { x: number; y: number; z: number }; spanMm: number } | null = null;
    for (let i = 0; i < voxels.count; i++) {
        const x = footprintX(voxels, i);
        const y = footprintY(voxels, i);
        const z = footprintZ(voxels, i) ?? fallbackZ;
        const spanMm = index.nearestBelow(x, y, z, mesh);
        if (!best || spanMm > best.spanMm) best = { cell: { x, y, z }, spanMm };
    }
    return best;
}
