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

const MAX_FLAT_GRID_CELLS = 65536;

/**
 * Plan-distance index over holding tips. One bucket is `2.5 mm` on a side, so
 * probing `±MAX_RING` (`±4`) covers every tip within `MAX_FREE_SPAN_MM` while
 * keeping candidate sets small. Uses a flat dense grid with expanding Chebyshev
 * ring early-out for normal tip spreads, and falls back to a Map for extreme
 * spreads. When a mesh is provided, candidates are sorted ascending by `d2` so
 * the first candidate passing `hasSolidSurfaceBridge` is guaranteed to be the
 * nearest bridged tip.
 */
export class HoldingTipIndex {
    private readonly empty: boolean;
    private readonly minCx: number = 0;
    private readonly maxCx: number = -1;
    private readonly minCy: number = 0;
    private readonly maxCy: number = -1;
    private readonly gridW: number = 0;
    private readonly grid: Array<Vec3[] | undefined> | undefined;
    private readonly minZGrid: Float32Array | undefined;
    private readonly fallbackBuckets: Map<number, Vec3[]> | undefined;
    private readonly _candTips: Array<{ tip: Vec3; d2: number }> = [];

    constructor(tips: readonly Vec3[]) {
        if (tips.length === 0) {
            this.empty = true;
            return;
        }
        this.empty = false;
        let minCx = Infinity, maxCx = -Infinity;
        let minCy = Infinity, maxCy = -Infinity;
        for (const tip of tips) {
            const cx = Math.floor(tip.x / SPAN_BUCKET_MM);
            const cy = Math.floor(tip.y / SPAN_BUCKET_MM);
            if (cx < minCx) minCx = cx;
            if (cx > maxCx) maxCx = cx;
            if (cy < minCy) minCy = cy;
            if (cy > maxCy) maxCy = cy;
        }
        const width = maxCx - minCx + 1;
        const height = maxCy - minCy + 1;
        if (width > 0 && height > 0 && width * height <= MAX_FLAT_GRID_CELLS) {
            this.minCx = minCx;
            this.maxCx = maxCx;
            this.minCy = minCy;
            this.maxCy = maxCy;
            this.gridW = width;
            const grid = new Array<Vec3[] | undefined>(width * height);
            const minZGrid = new Float32Array(width * height);
            minZGrid.fill(Infinity);
            for (const tip of tips) {
                const cx = Math.floor(tip.x / SPAN_BUCKET_MM);
                const cy = Math.floor(tip.y / SPAN_BUCKET_MM);
                const idx = (cy - minCy) * width + (cx - minCx);
                const bucket = grid[idx];
                if (bucket) bucket.push(tip);
                else grid[idx] = [tip];
                if (tip.z < minZGrid[idx]) minZGrid[idx] = tip.z;
            }
            this.grid = grid;
            this.minZGrid = minZGrid;
        } else {
            const map = new Map<number, Vec3[]>();
            for (const tip of tips) {
                const key = bucketKey(Math.floor(tip.x / SPAN_BUCKET_MM), Math.floor(tip.y / SPAN_BUCKET_MM));
                const bucket = map.get(key);
                if (bucket) bucket.push(tip);
                else map.set(key, [tip]);
            }
            this.fallbackBuckets = map;
        }
    }

    /** Plan distance to the nearest tip at or below `zMm`, capped at `MAX_FREE_SPAN_MM`. */
    nearestBelow(x: number, y: number, zMm: number, mesh?: THREE.Mesh): number {
        if (this.empty) return MAX_FREE_SPAN_MM;
        const cx = Math.floor(x / SPAN_BUCKET_MM);
        const cy = Math.floor(y / SPAN_BUCKET_MM);
        const maxDistSq = MAX_FREE_SPAN_MM * MAX_FREE_SPAN_MM;
        const zLimit = zMm + PLATE_EPSILON_MM;

        if (this.grid && this.minZGrid) {
            const { minCx, maxCx, minCy, maxCy, gridW, grid, minZGrid } = this;
            if (cx < minCx - MAX_RING || cx > maxCx + MAX_RING || cy < minCy - MAX_RING || cy > maxCy + MAX_RING) {
                return MAX_FREE_SPAN_MM;
            }

            if (!mesh) {
                let best = maxDistSq;
                const probeCell = (qx: number, qy: number) => {
                    if (qx < minCx || qx > maxCx || qy < minCy || qy > maxCy) return;
                    const idx = (qy - minCy) * gridW + (qx - minCx);
                    if (minZGrid[idx] > zLimit) return;
                    const bucket = grid[idx];
                    if (!bucket) return;
                    const dx = qx - cx;
                    const dy = qy - cy;
                    const minDx = dx === 0 ? 0 : (Math.abs(dx) - 1) * SPAN_BUCKET_MM;
                    const minDy = dy === 0 ? 0 : (Math.abs(dy) - 1) * SPAN_BUCKET_MM;
                    if (minDx * minDx + minDy * minDy >= best) return;
                    for (let i = 0; i < bucket.length; i++) {
                        const tip = bucket[i];
                        if (tip.z > zLimit) continue;
                        const ddx = x - tip.x;
                        const ddy = y - tip.y;
                        const d2 = ddx * ddx + ddy * ddy;
                        if (d2 < best) best = d2;
                    }
                };

                for (let r = 0; r <= MAX_RING; r++) {
                    if (r >= 2) {
                        const minRingDist = (r - 1) * SPAN_BUCKET_MM;
                        if (minRingDist * minRingDist >= best) break;
                    }
                    if (r === 0) {
                        probeCell(cx, cy);
                    } else {
                        for (let dx = -r; dx <= r; dx++) {
                            probeCell(cx + dx, cy - r);
                            probeCell(cx + dx, cy + r);
                        }
                        for (let dy = -r + 1; dy <= r - 1; dy++) {
                            probeCell(cx - r, cy + dy);
                            probeCell(cx + r, cy + dy);
                        }
                    }
                }
                return Math.min(MAX_FREE_SPAN_MM, Math.sqrt(best));
            }

            const cands = this._candTips;
            const queryPos = { x, y, z: zMm };
            const collectCell = (qx: number, qy: number, limitSq: number) => {
                if (qx < minCx || qx > maxCx || qy < minCy || qy > maxCy) return;
                const idx = (qy - minCy) * gridW + (qx - minCx);
                if (minZGrid[idx] > zLimit) return;
                const bucket = grid[idx];
                if (!bucket) return;
                for (let i = 0; i < bucket.length; i++) {
                    const tip = bucket[i];
                    if (tip.z > zLimit) continue;
                    const ddx = x - tip.x;
                    const ddy = y - tip.y;
                    const d2 = ddx * ddx + ddy * ddy;
                    if (d2 < limitSq) cands.push({ tip, d2 });
                }
            };
            let bestDistSq = maxDistSq;
            let found = false;
            for (let r = 0; r <= MAX_RING; r++) {
                if (found && r > 0) {
                    const minRingDist = (r - 1) * SPAN_BUCKET_MM;
                    if (minRingDist * minRingDist >= bestDistSq) break;
                }
                cands.length = 0;
                if (r === 0) {
                    collectCell(cx, cy, bestDistSq);
                } else {
                    for (let dx = -r; dx <= r; dx++) {
                        collectCell(cx + dx, cy - r, bestDistSq);
                        collectCell(cx + dx, cy + r, bestDistSq);
                    }
                    for (let dy = -r + 1; dy <= r - 1; dy++) {
                        collectCell(cx - r, cy + dy, bestDistSq);
                        collectCell(cx + r, cy + dy, bestDistSq);
                    }
                }
                if (cands.length === 0) continue;
                if (cands.length > 1) cands.sort((a, b) => a.d2 - b.d2);
                for (let i = 0; i < cands.length; i++) {
                    const { tip, d2 } = cands[i];
                    if (d2 >= bestDistSq) break;
                    if (d2 > 0.35 * 0.35 || Math.abs(zMm - tip.z) > 0.25) {
                        if (!hasSolidSurfaceBridge(mesh, queryPos, tip)) continue;
                    }
                    bestDistSq = d2;
                    found = true;
                    break;
                }
            }
            return found
                ? Math.min(MAX_FREE_SPAN_MM, Math.sqrt(bestDistSq))
                : MAX_FREE_SPAN_MM;
        }

        const buckets = this.fallbackBuckets!;
        if (!mesh) {
            let best = maxDistSq;
            for (let dx = -MAX_RING; dx <= MAX_RING; dx++) {
                const minDx = dx === 0 ? 0 : (Math.abs(dx) - 1) * SPAN_BUCKET_MM;
                const minDxSq = minDx * minDx;
                if (minDxSq >= best) continue;
                for (let dy = -MAX_RING; dy <= MAX_RING; dy++) {
                    const minDy = dy === 0 ? 0 : (Math.abs(dy) - 1) * SPAN_BUCKET_MM;
                    if (minDxSq + minDy * minDy >= best) continue;
                    const bucket = buckets.get(bucketKey(cx + dx, cy + dy));
                    if (!bucket) continue;
                    for (const tip of bucket) {
                        if (tip.z > zLimit) continue;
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
                const bucket = buckets.get(bucketKey(cx + dx, cy + dy));
                if (!bucket) continue;
                for (const tip of bucket) {
                    if (tip.z > zLimit) continue;
                    const ddx = x - tip.x;
                    const ddy = y - tip.y;
                    const d2 = ddx * ddx + ddy * ddy;
                    if (d2 < maxDistSq) {
                        cands.push({ tip, d2 });
                    }
                }
            }
        }
        return this.resolveBridged(x, y, zMm, cands, mesh);
    }

    private resolveBridged(
        x: number,
        y: number,
        zMm: number,
        cands: Array<{ tip: Vec3; d2: number }>,
        mesh: THREE.Mesh,
    ): number {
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
        if (!best || spanMm > best.spanMm) {
            best = { cell: { x, y, z }, spanMm };
            // nearestBelow caps at MAX_FREE_SPAN_MM; no later cell can beat it.
            if (spanMm >= MAX_FREE_SPAN_MM) return best;
        }
    }
    return best;
}
