import * as THREE from 'three';
import type {
    SubVolumeBranch,
    SubVolumeSliceEnvelope,
} from '@/volumeAnalysis/Islands/types';
import { extractMeshContourSlices } from './tractionOptimization';

export type { SubVolumeBranch, SubVolumeSliceEnvelope };

export interface DetectSlenderSubVolumesOptions {
    /** Print layer thickness in mm (default 0.05 mm; sampled at ~0.25 mm stride). */
    layerHeightMm?: number;
    /** World Z of the build plate in mm (default 0). */
    plateZMm?: number;
}

const DEFAULT_LAYER_HEIGHT_MM = 0.05;
const TARGET_Z_STEP_MM = 0.25;
const STITCH_TOL_MM = 1e-4;
const CRACK_BRIDGE_MM = 0.08;
const MICRO_RASTER_PX_MM = 0.08;
export const MAX_MICRO_GRID_DIM = 256;
const MIN_HOLE_AREA_MM2 = 0.04;
const MIN_LOOP_AREA_MM2 = 1e-8;
const LINK_MAX_ANGLE_RAD = (68 * Math.PI) / 180;
const LINK_BASE_SLACK_MM = 0.15;
const SPLIT_DOMINANT_RATIO = 0.35;
const MIN_BRANCH_SPAN_MM = 3.5;
const MIN_BRANCH_VOL_MM3 = 0.8;

// 2^26 spatial hash stride keeps `(cx + HASH_BIAS) * HASH_STRIDE + (cy + HASH_BIAS)` exact in IEEE-754 integers.
const HASH_CELL_MM = 2e-4;
const HASH_STRIDE = 67_108_864;
const HASH_BIAS = 33_554_432;

interface ContourLoop {
    pts: Float64Array; // [x0, y0, x1, y1, ...]
    signedArea: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    interiorPt: [number, number];
}

interface SliceComponent {
    loops: ContourLoop[]; // outer loop(s) + owned hole loops for exact scanline overlap
    cXy: [number, number];
    radiusMm: number;
    halfMajorMm: number;
    halfMinorMm: number;
    areaMm2: number;
    iMinMm4: number;
    iMaxMm4: number;
    iXxMm4: number;
    iYyMm4: number;
    muXyMm4: number;
    hasHole: boolean;
    majorAxisXy: [number, number];
    weakAxisXy: [number, number];
    contourXy: number[] | undefined;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
}

interface ActiveSliceRecord {
    env: SubVolumeSliceEnvelope;
    iXxMm4: number;
    iYyMm4: number;
    muXyMm4: number;
    majorAxisXy: [number, number];
}

interface PrevBranchItem {
    branchIdx: number;
    comp: SliceComponent;
}

interface ActiveBranch {
    idNum: number;
    id: string;
    birthLayer: number;
    zBirthMm: number;
    cBirthXy: [number, number];
    grounded: boolean;
    bottomAnchored: boolean;
    splitFromParent: boolean;
    parentBranchId?: string;
    volMm3: number;
    slices: ActiveSliceRecord[];
    bulkStreak: number;
    jumpSliceIdx: number;
    jumpLayer: number;
}

function packHashCell(cx: number, cy: number): number {
    return (cx + HASH_BIAS) * HASH_STRIDE + (cy + HASH_BIAS);
}

function computePolygonBounds(pts: Float64Array): {
    signedArea: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
} {
    const n = pts.length >>> 1;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let area2 = 0;
    const x0 = pts[0];
    const y0 = pts[1];
    for (let i = 0; i < n; i++) {
        const ax = pts[i * 2];
        const ay = pts[i * 2 + 1];
        if (ax < minX) minX = ax;
        if (ax > maxX) maxX = ax;
        if (ay < minY) minY = ay;
        if (ay > maxY) maxY = ay;
        const j = i + 1 < n ? i + 1 : 0;
        const bx = pts[j * 2];
        const by = pts[j * 2 + 1];
        area2 += (ax - x0) * (by - y0) - (bx - x0) * (ay - y0);
    }
    return { signedArea: 0.5 * area2, minX, maxX, minY, maxY };
}

function findStrictInteriorPoint(
    pts: Float64Array,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
): [number, number] {
    const n = pts.length >>> 1;
    const spanY = maxY - minY;
    const fractions = [0.5, 0.37, 0.63, 0.23, 0.77];
    const xs: number[] = [];

    for (const frac of fractions) {
        const yTest = minY + spanY * frac;
        xs.length = 0;
        for (let i = 0; i < n; i++) {
            const j = i + 1 < n ? i + 1 : 0;
            const y0 = pts[i * 2 + 1];
            const y1 = pts[j * 2 + 1];
            if ((y0 <= yTest && y1 > yTest) || (y1 <= yTest && y0 > yTest)) {
                const x0 = pts[i * 2];
                const x1 = pts[j * 2];
                xs.push(x0 + ((yTest - y0) / (y1 - y0)) * (x1 - x0));
            }
        }
        if (xs.length >= 2) {
            xs.sort((a, b) => a - b);
            for (let k = 0; k + 1 < xs.length; k += 2) {
                if (xs[k + 1] - xs[k] > 1e-10) {
                    return [0.5 * (xs[k] + xs[k + 1]), yTest];
                }
            }
        }
    }
    return [0.5 * (minX + maxX), 0.5 * (minY + maxY)];
}

function pointInLoop(px: number, py: number, loop: ContourLoop): boolean {
    if (px < loop.minX || px > loop.maxX || py < loop.minY || py > loop.maxY) {
        return false;
    }
    const pts = loop.pts;
    const n = pts.length >>> 1;
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = pts[i * 2];
        const yi = pts[i * 2 + 1];
        const xj = pts[j * 2];
        const yj = pts[j * 2 + 1];
        if ((yi <= py && yj > py) || (yj <= py && yi > py)) {
            const xCross = xi + ((py - yi) / (yj - yi)) * (xj - xi);
            if (px < xCross) inside = !inside;
        }
    }
    return inside;
}

function cleanClosedRing(coords: number[]): Float64Array | null {
    const rawCount = coords.length >>> 1;
    if (rawCount < 3) return null;
    const dedup: number[] = [];
    for (let i = 0; i < rawCount; i++) {
        const x = coords[i * 2];
        const y = coords[i * 2 + 1];
        const m = dedup.length;
        if (m >= 2 && Math.hypot(x - dedup[m - 2], y - dedup[m - 1]) < 1e-9) {
            continue;
        }
        dedup.push(x, y);
    }
    while (dedup.length >= 6) {
        const m = dedup.length;
        if (Math.hypot(dedup[m - 2] - dedup[0], dedup[m - 1] - dedup[1]) < 1e-9) {
            dedup.length -= 2;
        } else {
            break;
        }
    }
    if (dedup.length < 6) return null;
    return Float64Array.from(dedup);
}

/**
 * Stitch directed `[px, py, qx, qy, ...]` slice segments at 1e-4 mm tolerance
 * and bridge open micro-cracks up to 0.08 mm into closed 2D contour loops.
 */
function stitchSliceSegments(segments: readonly number[]): ContourLoop[] {
    const rawSegCount = Math.floor(segments.length / 4);
    if (rawSegCount < 3) return [];

    const pxArr = new Float64Array(rawSegCount);
    const pyArr = new Float64Array(rawSegCount);
    const qxArr = new Float64Array(rawSegCount);
    const qyArr = new Float64Array(rawSegCount);
    let segCount = 0;
    for (let s = 0; s < rawSegCount; s++) {
        const base = s * 4;
        const px = segments[base];
        const py = segments[base + 1];
        const qx = segments[base + 2];
        const qy = segments[base + 3];
        if (Math.hypot(qx - px, qy - py) > 1e-7) {
            pxArr[segCount] = px;
            pyArr[segCount] = py;
            qxArr[segCount] = qx;
            qyArr[segCount] = qy;
            segCount++;
        }
    }

    if (segCount < 3) return [];

    const used = new Uint8Array(segCount);
    const useHash = segCount > 64;
    const bucketHead = new Map<number, number>();
    const bucketTail = new Map<number, number>();
    const bucketNext = useHash ? new Int32Array(segCount) : null;
    if (useHash && bucketNext) {
        bucketNext.fill(-1);
        for (let i = 0; i < segCount; i++) {
            const key = packHashCell(
                Math.floor(pxArr[i] / HASH_CELL_MM),
                Math.floor(pyArr[i] / HASH_CELL_MM),
            );
            const tail = bucketTail.get(key);
            if (tail !== undefined) {
                bucketNext[tail] = i;
                bucketTail.set(key, i);
            } else {
                bucketHead.set(key, i);
                bucketTail.set(key, i);
            }
        }
    }

    const tolSq = STITCH_TOL_MM * STITCH_TOL_MM;
    const findNextSegment = (tx: number, ty: number, dirX: number, dirY: number): number => {
        let bestIdx = -1;
        let bestDistSq = tolSq;
        let bestTurn = -Infinity;

        const consider = (cand: number) => {
            if (used[cand]) return;
            const dx = pxArr[cand] - tx;
            const dy = pyArr[cand] - ty;
            const d2 = dx * dx + dy * dy;
            if (d2 > tolSq) return;
            const lenOut = Math.hypot(qxArr[cand] - pxArr[cand], qyArr[cand] - pyArr[cand]);
            const ux = (qxArr[cand] - pxArr[cand]) / lenOut;
            const uy = (qyArr[cand] - pyArr[cand]) / lenOut;
            const turn = Math.atan2(dirX * uy - dirY * ux, dirX * ux + dirY * uy);

            if (bestIdx < 0) {
                bestIdx = cand;
                bestDistSq = d2;
                bestTurn = turn;
                return;
            }
            const distTie = Math.max(d2, bestDistSq) <= 1e-12;
            if (distTie) {
                if (turn > bestTurn) {
                    bestIdx = cand;
                    bestDistSq = d2;
                    bestTurn = turn;
                }
            } else if (d2 < bestDistSq) {
                bestIdx = cand;
                bestDistSq = d2;
                bestTurn = turn;
            }
        };

        if (useHash && bucketNext) {
            const cx = Math.floor(tx / HASH_CELL_MM);
            const cy = Math.floor(ty / HASH_CELL_MM);
            for (let ox = -1; ox <= 1; ox++) {
                for (let oy = -1; oy <= 1; oy++) {
                    let cand = bucketHead.get(packHashCell(cx + ox, cy + oy));
                    while (cand !== undefined && cand >= 0) {
                        consider(cand);
                        cand = bucketNext[cand];
                    }
                }
            }
        } else {
            for (let cand = 0; cand < segCount; cand++) {
                consider(cand);
            }
        }
        return bestIdx;
    };

    const closedRings: number[][] = [];
    interface OpenChain {
        coords: number[]; // [x0, y0, ..., xk, yk]
        alive: boolean;
    }
    const openChains: OpenChain[] = [];

    for (let startSeg = 0; startSeg < segCount; startSeg++) {
        if (used[startSeg]) continue;
        used[startSeg] = 1;
        const sx = pxArr[startSeg];
        const sy = pyArr[startSeg];
        let ex = qxArr[startSeg];
        let ey = qyArr[startSeg];
        const len0 = Math.hypot(ex - sx, ey - sy);
        let dirX = (ex - sx) / len0;
        let dirY = (ey - sy) / len0;
        const coords = [sx, sy, ex, ey];

        let closed = false;
        while (true) {
            if (coords.length >= 6) {
                const closeDx = ex - sx;
                const closeDy = ey - sy;
                if (closeDx * closeDx + closeDy * closeDy <= tolSq) {
                    coords.length -= 2; // drop duplicate end vertex matching start
                    closed = true;
                    break;
                }
            }
            const next = findNextSegment(ex, ey, dirX, dirY);
            if (next < 0) break;
            used[next] = 1;
            const nx0 = pxArr[next];
            const ny0 = pyArr[next];
            const nx1 = qxArr[next];
            const ny1 = qyArr[next];
            const lenN = Math.hypot(nx1 - nx0, ny1 - ny0);
            dirX = (nx1 - nx0) / lenN;
            dirY = (ny1 - ny0) / lenN;
            coords.push(nx1, ny1);
            ex = nx1;
            ey = ny1;
        }

        if (closed) {
            closedRings.push(coords);
        } else {
            openChains.push({ coords, alive: true });
        }
    }

    // Merge / close remaining open chains first at 1e-4 mm, then bridge micro-cracks <= 0.08 mm.
    if (openChains.length > 0) {
        bridgeOpenChainsSpatial(openChains, closedRings, STITCH_TOL_MM);
        bridgeOpenChainsSpatial(openChains, closedRings, CRACK_BRIDGE_MM);
    }

    const loops: ContourLoop[] = [];
    for (const rawRing of closedRings) {
        const pts = cleanClosedRing(rawRing);
        if (!pts) continue;
        const { signedArea, minX, maxX, minY, maxY } = computePolygonBounds(pts);
        if (Math.abs(signedArea) <= MIN_LOOP_AREA_MM2) continue;
        const interiorPt = findStrictInteriorPoint(pts, minX, maxX, minY, maxY);
        loops.push({ pts, signedArea, minX, maxX, minY, maxY, interiorPt });
    }
    return loops;
}

function segmentsIntersect2D(
    ax: number, ay: number, bx: number, by: number,
    cx: number, cy: number, dx: number, dy: number,
): boolean {
    if (
        Math.max(ax, bx) < Math.min(cx, dx) - 1e-9
        || Math.max(cx, dx) < Math.min(ax, bx) - 1e-9
        || Math.max(ay, by) < Math.min(cy, dy) - 1e-9
        || Math.max(cy, dy) < Math.min(ay, by) - 1e-9
    ) {
        return false;
    }
    const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
        (qx - px) * (ry - py) - (qy - py) * (rx - px);
    const o1 = orient(ax, ay, bx, by, cx, cy);
    const o2 = orient(ax, ay, bx, by, dx, dy);
    const o3 = orient(cx, cy, dx, dy, ax, ay);
    const o4 = orient(cx, cy, dx, dy, bx, by);

    if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
        return true;
    }
    const onSegment = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
        rx >= Math.min(px, qx) - 1e-9
        && rx <= Math.max(px, qx) + 1e-9
        && ry >= Math.min(py, qy) - 1e-9
        && ry <= Math.max(py, qy) + 1e-9;

    if (Math.abs(o1) <= 1e-9 && onSegment(ax, ay, bx, by, cx, cy)) return true;
    if (Math.abs(o2) <= 1e-9 && onSegment(ax, ay, bx, by, dx, dy)) return true;
    if (Math.abs(o3) <= 1e-9 && onSegment(cx, cy, dx, dy, ax, ay)) return true;
    if (Math.abs(o4) <= 1e-9 && onSegment(cx, cy, dx, dy, bx, by)) return true;
    return false;
}

function loopsBoundaryIntersect(a: ContourLoop, b: ContourLoop): boolean {
    if (
        a.maxX < b.minX - 1e-9
        || b.maxX < a.minX - 1e-9
        || a.maxY < b.minY - 1e-9
        || b.maxY < a.minY - 1e-9
    ) {
        return false;
    }
    const ix0 = Math.max(a.minX, b.minX) - 1e-9;
    const ix1 = Math.min(a.maxX, b.maxX) + 1e-9;
    const iy0 = Math.max(a.minY, b.minY) - 1e-9;
    const iy1 = Math.min(a.maxY, b.maxY) + 1e-9;

    const ap = a.pts;
    const bp = b.pts;
    const na = ap.length >>> 1;
    const nb = bp.length >>> 1;

    const bEdges: number[] = [];
    for (let j = 0; j < nb; j++) {
        const jn = j + 1 < nb ? j + 1 : 0;
        const cx = bp[j * 2];
        const cy = bp[j * 2 + 1];
        const dx = bp[jn * 2];
        const dy = bp[jn * 2 + 1];
        if (
            Math.max(cx, dx) < ix0
            || Math.min(cx, dx) > ix1
            || Math.max(cy, dy) < iy0
            || Math.min(cy, dy) > iy1
        ) {
            continue;
        }
        bEdges.push(cx, cy, dx, dy);
    }
    if (bEdges.length === 0) return false;

    for (let i = 0; i < na; i++) {
        const inx = i + 1 < na ? i + 1 : 0;
        const ax = ap[i * 2];
        const ay = ap[i * 2 + 1];
        const bx = ap[inx * 2];
        const by = ap[inx * 2 + 1];
        if (
            Math.max(ax, bx) < ix0
            || Math.min(ax, bx) > ix1
            || Math.max(ay, by) < iy0
            || Math.min(ay, by) > iy1
        ) {
            continue;
        }
        for (let e = 0; e < bEdges.length; e += 4) {
            if (segmentsIntersect2D(ax, ay, bx, by, bEdges[e], bEdges[e + 1], bEdges[e + 2], bEdges[e + 3])) {
                return true;
            }
        }
    }
    return false;
}

function downsampleRingToContourXy(pts: Float64Array): number[] | undefined {
    const count = pts.length >>> 1;
    if (count < 3) return undefined;
    const MAX_PTS = 32;
    if (count <= MAX_PTS) {
        return Array.from(pts);
    }
    const out: number[] = [];
    for (let k = 0; k < MAX_PTS; k++) {
        const idx = Math.floor((k * count) / MAX_PTS);
        out.push(pts[idx * 2], pts[idx * 2 + 1]);
    }
    return out;
}

function eigenMomentsAndAxes(
    iXxMm4: number,
    iYyMm4: number,
    muXyWorldMm4: number,
): {
    iMinMm4: number;
    iMaxMm4: number;
    majorAxisXy: [number, number];
    weakAxisXy: [number, number];
} {
    const traceHalf = 0.5 * (iYyMm4 + iXxMm4);
    const diffHalf = 0.5 * (iYyMm4 - iXxMm4);
    const disc = Math.hypot(diffHalf, muXyWorldMm4);
    const iMaxMm4 = Math.max(0, traceHalf + disc);
    const iMinMm4 = Math.max(0, traceHalf - disc);

    if (disc <= 1e-18 * Math.max(traceHalf, 1e-18)) {
        return {
            iMinMm4,
            iMaxMm4,
            majorAxisXy: [1, 0],
            weakAxisXy: [0, 1],
        };
    }
    const theta = 0.5 * Math.atan2(2 * muXyWorldMm4, iYyMm4 - iXxMm4);
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return {
        iMinMm4,
        iMaxMm4,
        majorAxisXy: [c, s],
        weakAxisXy: [-s, c],
    };
}

function computeGreenComponent(
    outer: ContourLoop,
    holes: readonly ContourLoop[],
): SliceComponent {
    const xRef = outer.pts[0];
    const yRef = outer.pts[1];

    let totalArea = 0;
    let totalM10 = 0;
    let totalM01 = 0;
    let totalM20 = 0;
    let totalM02 = 0;
    let totalM11 = 0;

    const addLoopMoments = (loop: ContourLoop) => {
        const pts = loop.pts;
        const n = pts.length >>> 1;
        let a2 = 0;
        let m10 = 0;
        let m01 = 0;
        let m20 = 0;
        let m02 = 0;
        let m11 = 0;
        for (let i = 0; i < n; i++) {
            const j = i + 1 < n ? i + 1 : 0;
            const u0 = pts[i * 2] - xRef;
            const v0 = pts[i * 2 + 1] - yRef;
            const u1 = pts[j * 2] - xRef;
            const v1 = pts[j * 2 + 1] - yRef;
            const c = u0 * v1 - u1 * v0;
            a2 += c;
            m10 += c * (u0 + u1);
            m01 += c * (v0 + v1);
            m20 += c * (u0 * u0 + u0 * u1 + u1 * u1);
            m02 += c * (v0 * v0 + v0 * v1 + v1 * v1);
            m11 += c * (u0 * v1 + 2 * u0 * v0 + 2 * u1 * v1 + u1 * v0);
        }
        totalArea += 0.5 * a2;
        totalM10 += m10 / 6;
        totalM01 += m01 / 6;
        totalM20 += m20 / 12;
        totalM02 += m02 / 12;
        totalM11 += m11 / 24;
    };

    addLoopMoments(outer);
    let hasHole = false;
    for (const h of holes) {
        addLoopMoments(h);
        if (Math.abs(h.signedArea) >= MIN_HOLE_AREA_MM2 - 1e-12) {
            hasHole = true;
        }
    }

    const safeArea = Math.max(totalArea, 1e-12);
    const uc = totalM10 / safeArea;
    const vc = totalM01 / safeArea;
    const cxW = xRef + uc;
    const cyW = yRef + vc;
    const radiusMm = Math.sqrt(safeArea / Math.PI);

    const iYyMm4 = Math.max(0, totalM20 - safeArea * uc * uc);
    const iXxMm4 = Math.max(0, totalM02 - safeArea * vc * vc);
    const muXyWorldMm4 = totalM11 - safeArea * uc * vc;

    const { iMinMm4, iMaxMm4, majorAxisXy, weakAxisXy } = eigenMomentsAndAxes(
        iXxMm4,
        iYyMm4,
        muXyWorldMm4,
    );

    let minMaj = Infinity;
    let maxMaj = -Infinity;
    let minMin = Infinity;
    let maxMin = -Infinity;
    const pts = outer.pts;
    const nPts = pts.length >>> 1;
    for (let i = 0; i < nPts; i++) {
        const dx = pts[i * 2] - cxW;
        const dy = pts[i * 2 + 1] - cyW;
        const pMaj = dx * majorAxisXy[0] + dy * majorAxisXy[1];
        const pMin = dx * weakAxisXy[0] + dy * weakAxisXy[1];
        if (pMaj < minMaj) minMaj = pMaj;
        if (pMaj > maxMaj) maxMaj = pMaj;
        if (pMin < minMin) minMin = pMin;
        if (pMin > maxMin) maxMin = pMin;
    }

    return {
        loops: [outer, ...holes],
        cXy: [cxW, cyW],
        radiusMm,
        halfMajorMm: 0.5 * (maxMaj - minMaj),
        halfMinorMm: 0.5 * (maxMin - minMin),
        areaMm2: safeArea,
        iMinMm4,
        iMaxMm4,
        iXxMm4,
        iYyMm4,
        muXyMm4: muXyWorldMm4,
        hasHole,
        majorAxisXy,
        weakAxisXy,
        contourXy: downsampleRingToContourXy(outer.pts),
        minX: outer.minX,
        maxX: outer.maxX,
        minY: outer.minY,
        maxY: outer.maxY,
    };
}

/**
 * O(C_open) 2D spatial-hash open-chain bridger (`cellSize = maxGapMm`, `active: Uint8Array`).
 * Indexes active chain start endpoints and greedily extends each chain tail to its nearest
 * start within `maxGapMm`, closing loops when a chain meets its own start.
 */
export function bridgeOpenChainsSpatial(
    openChains: Array<{ coords: number[]; alive: boolean }>,
    closedRings: number[][],
    maxGapMm: number,
): void {
    const n = openChains.length;
    if (n === 0 || !(maxGapMm > 0)) return;
    const maxGapSq = maxGapMm * maxGapMm;
    const invCell = 1 / maxGapMm;
    const active = new Uint8Array(n);
    const startBuckets = new Map<number, number[]>();

    for (let i = 0; i < n; i++) {
        const c = openChains[i];
        if (!c.alive || c.coords.length < 4) continue;
        active[i] = 1;
        const cx = Math.floor(c.coords[0] * invCell);
        const cy = Math.floor(c.coords[1] * invCell);
        const key = (cx + HASH_BIAS) * HASH_STRIDE + (cy + HASH_BIAS);
        let bucket = startBuckets.get(key);
        if (!bucket) {
            bucket = [];
            startBuckets.set(key, bucket);
        }
        bucket.push(i);
    }

    for (let i = 0; i < n; i++) {
        if (!active[i]) continue;
        const ci = openChains[i];
        while (active[i]) {
            const im = ci.coords.length;
            const ex = ci.coords[im - 2];
            const ey = ci.coords[im - 1];
            const ecx = Math.floor(ex * invCell);
            const ecy = Math.floor(ey * invCell);

            let bestJ = -1;
            let bestD2 = maxGapSq;
            for (let dxCell = -1; dxCell <= 1; dxCell++) {
                const rowBase = (ecx + dxCell + HASH_BIAS) * HASH_STRIDE;
                for (let dyCell = -1; dyCell <= 1; dyCell++) {
                    const bucket = startBuckets.get(rowBase + (ecy + dyCell + HASH_BIAS));
                    if (!bucket) continue;
                    for (let b = bucket.length - 1; b >= 0; b--) {
                        const j = bucket[b];
                        if (!active[j]) {
                            // Lazy-compact dead entries to keep bucket scans O(1).
                            bucket[b] = bucket[bucket.length - 1];
                            bucket.pop();
                            continue;
                        }
                        if (j === i && ci.coords.length < 6) continue;
                        const cj = openChains[j];
                        const dx = cj.coords[0] - ex;
                        const dy = cj.coords[1] - ey;
                        const d2 = dx * dx + dy * dy;
                        if (d2 <= bestD2) {
                            bestD2 = d2;
                            bestJ = j;
                        }
                    }
                }
            }

            if (bestJ < 0) break;
            if (bestJ === i) {
                active[i] = 0;
                ci.alive = false;
                closedRings.push(ci.coords);
                break;
            } else {
                const src = openChains[bestJ].coords;
                for (let k = 0; k < src.length; k++) {
                    ci.coords.push(src[k]);
                }
                active[bestJ] = 0;
                openChains[bestJ].alive = false;
            }
        }
    }
}

export function computeMicroRasterGrid(
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
): { px: number; w: number; h: number } {
    const spanX = Math.max(0, maxX - minX);
    const spanY = Math.max(0, maxY - minY);
    const maxSpan = Math.max(spanX, spanY);
    const px = Math.max(MICRO_RASTER_PX_MM, maxSpan / MAX_MICRO_GRID_DIM);
    const w = Math.max(1, Math.min(MAX_MICRO_GRID_DIM, Math.ceil(spanX / px)));
    const h = Math.max(1, Math.min(MAX_MICRO_GRID_DIM, Math.ceil(spanY / px)));
    return { px, w, h };
}

// Pooled typed-array scratch buffers for microRasterizeGroup (capped at MAX_MICRO_GRID_DIM = 256 rows).
const _microRowCounts = new Int32Array(MAX_MICRO_GRID_DIM);
const _microRowOffsets = new Int32Array(MAX_MICRO_GRID_DIM + 1);
const _microRowCursor = new Int32Array(MAX_MICRO_GRID_DIM);
let _microEdgeRow = new Int32Array(1024);
let _microEdgeX = new Float64Array(1024);
let _microEdgeDelta = new Int8Array(1024);
let _microBucketX = new Float64Array(1024);
let _microBucketDelta = new Int8Array(1024);
let _microRunsBuf = new Int32Array(1024 * 3);

function ensureMicroEdgeCapacity(needed: number): void {
    if (needed <= _microEdgeRow.length) return;
    let cap = _microEdgeRow.length;
    while (cap < needed) cap <<= 1;
    const nextRow = new Int32Array(cap);
    nextRow.set(_microEdgeRow);
    _microEdgeRow = nextRow;
    const nextX = new Float64Array(cap);
    nextX.set(_microEdgeX);
    _microEdgeX = nextX;
    const nextDelta = new Int8Array(cap);
    nextDelta.set(_microEdgeDelta);
    _microEdgeDelta = nextDelta;
}

function ensureMicroBucketCapacity(needed: number): void {
    if (needed <= _microBucketX.length) return;
    let cap = _microBucketX.length;
    while (cap < needed) cap <<= 1;
    _microBucketX = new Float64Array(cap);
    _microBucketDelta = new Int8Array(cap);
}

function ensureMicroRunsCapacity(neededInts: number): void {
    if (neededInts <= _microRunsBuf.length) return;
    let cap = _microRunsBuf.length;
    while (cap < neededInts) cap <<= 1;
    const next = new Int32Array(cap);
    next.set(_microRunsBuf);
    _microRunsBuf = next;
}

function sortRowCrossingsInPlace(xs: Float64Array, ds: Int8Array, lo: number, hi: number): void {
    // Insertion sort is optimal for typical contour rows (2–16 crossings) and avoids allocations.
    for (let i = lo + 1; i < hi; i++) {
        const xv = xs[i];
        const dv = ds[i];
        let j = i - 1;
        while (j >= lo && xs[j] > xv) {
            xs[j + 1] = xs[j];
            ds[j + 1] = ds[j];
            j--;
        }
        xs[j + 1] = xv;
        ds[j + 1] = dv;
    }
}

function detectRleRunsInteriorHole(
    runs: Int32Array,
    runCount: number,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    px2: number,
): boolean {
    if (runCount === 0) return false;
    const bx0 = minX - 1;
    const bx1 = maxX + 1;
    const by0 = minY - 1;
    const by1 = maxY + 1;

    const parent: number[] = [];
    const area: number[] = [];
    const exterior: boolean[] = [];

    const find = (i: number): number => {
        while (parent[i] !== i) {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        return i;
    };

    let prevCompRuns: Array<[number, number, number]> = [];
    let curCompRuns: Array<[number, number, number]> = [];
    let ri = 0;

    for (let y = by0; y <= by1; y++) {
        curCompRuns = [];
        let curX = bx0;
        while (ri < runCount && runs[ri * 3] === y) {
            const rs = runs[ri * 3 + 1];
            const re = runs[ri * 3 + 2];
            if (rs > curX) {
                const id = parent.length;
                parent.push(id);
                area.push(rs - curX);
                exterior.push(y === by0 || y === by1 || curX === bx0 || rs === bx1 + 1);
                curCompRuns.push([curX, rs, id]);
            }
            if (re > curX) curX = re;
            ri++;
        }
        if (curX <= bx1) {
            const endX = bx1 + 1;
            const id = parent.length;
            parent.push(id);
            area.push(endX - curX);
            exterior.push(y === by0 || y === by1 || curX === bx0 || endX === bx1 + 1);
            curCompRuns.push([curX, endX, id]);
        }

        let pi = 0;
        for (let k = 0; k < curCompRuns.length; k++) {
            const [cs, ce, cid] = curCompRuns[k];
            while (pi < prevCompRuns.length && prevCompRuns[pi][1] <= cs) {
                pi++;
            }
            let tpi = pi;
            while (tpi < prevCompRuns.length && prevCompRuns[tpi][0] < ce) {
                const pid = prevCompRuns[tpi][2];
                const ra = find(cid);
                const rb = find(pid);
                if (ra !== rb) {
                    parent[rb] = ra;
                    area[ra] += area[rb];
                    exterior[ra] = exterior[ra] || exterior[rb];
                }
                tpi++;
            }
        }
        prevCompRuns = curCompRuns;
    }

    for (let i = 0; i < parent.length; i++) {
        if (parent[i] === i && !exterior[i] && area[i] * px2 >= MIN_HOLE_AREA_MM2 - 1e-12) {
            return true;
        }
    }
    return false;
}

function extractRleContourXy(
    runs: Int32Array,
    runCount: number,
    minX: number,
    minY: number,
    px: number,
): number[] | undefined {
    if (runCount === 0) return undefined;
    const rowBounds: Array<[number, number, number]> = [];
    for (let i = 0; i < runCount; i++) {
        const y = runs[i * 3];
        const s = runs[i * 3 + 1];
        const e = runs[i * 3 + 2];
        const last = rowBounds.length > 0 ? rowBounds[rowBounds.length - 1] : undefined;
        if (last && last[0] === y) {
            if (s < last[1]) last[1] = s;
            if (e - 1 > last[2]) last[2] = e - 1;
        } else {
            rowBounds.push([y, s, e - 1]);
        }
    }

    const ring: number[] = [];
    const pushUnique = (wx: number, wy: number) => {
        const m = ring.length;
        if (m >= 2 && Math.abs(ring[m - 2] - wx) < 1e-12 && Math.abs(ring[m - 1] - wy) < 1e-12) {
            return;
        }
        ring.push(wx, wy);
    };

    for (let i = 0; i < rowBounds.length; i++) {
        const [y, , rightX] = rowBounds[i];
        pushUnique(minX + (rightX + 0.5) * px, minY + (y + 0.5) * px);
    }
    for (let i = rowBounds.length - 1; i >= 0; i--) {
        const [y, leftX] = rowBounds[i];
        pushUnique(minX + (leftX + 0.5) * px, minY + (y + 0.5) * px);
    }
    while (ring.length >= 4) {
        const m = ring.length;
        if (Math.abs(ring[0] - ring[m - 2]) < 1e-12 && Math.abs(ring[1] - ring[m - 1]) < 1e-12) {
            ring.length -= 2;
        } else {
            break;
        }
    }
    const ptsCount = ring.length >>> 1;
    if (ptsCount < 3) return undefined;
    const MAX_PTS = 32;
    if (ptsCount <= MAX_PTS) return ring;
    const flat: number[] = [];
    for (let k = 0; k < MAX_PTS; k++) {
        const idx = Math.floor((k * ptsCount) / MAX_PTS);
        flat.push(ring[idx * 2], ring[idx * 2 + 1]);
    }
    return flat;
}

/**
 * Union overlapping multi-shell kitbash loops via a tight local positive-winding
 * micro-raster capped at `MAX_MICRO_GRID_DIM = 256` with adaptive `pxMm` and
 * pooled typed-array buffers, adding `+ area * px^2 / 12` self-inertia to match Opt A.
 */
export function microRasterizeGroup(
    allLoops: readonly ContourLoop[],
    fallbackOuter: ContourLoop,
    fallbackHoles: readonly ContourLoop[],
): SliceComponent {
    let gMinX = Infinity;
    let gMaxX = -Infinity;
    let gMinY = Infinity;
    let gMaxY = -Infinity;
    for (const loop of allLoops) {
        if (loop.minX < gMinX) gMinX = loop.minX;
        if (loop.maxX > gMaxX) gMaxX = loop.maxX;
        if (loop.minY < gMinY) gMinY = loop.minY;
        if (loop.maxY > gMaxY) gMaxY = loop.maxY;
    }

    const { px, w, h } = computeMicroRasterGrid(gMinX, gMaxX, gMinY, gMaxY);
    _microRowCounts.fill(0, 0, h);

    // Collect active non-horizontal edge crossings into pooled typed arrays.
    let edgeCount = 0;
    for (const loop of allLoops) {
        const pts = loop.pts;
        const n = pts.length >>> 1;
        for (let i = 0; i < n; i++) {
            const j = i + 1 < n ? i + 1 : 0;
            const x0 = pts[i * 2];
            const y0 = pts[i * 2 + 1];
            const x1 = pts[j * 2];
            const y1 = pts[j * 2 + 1];
            if (y0 === y1) continue;
            const yLo = Math.min(y0, y1);
            const yHi = Math.max(y0, y1);
            const rStart = Math.max(0, Math.ceil((yLo - gMinY) / px - 0.5) - 1);
            const rEnd = Math.min(h - 1, Math.floor((yHi - gMinY) / px - 0.5) + 1);
            if (rStart > rEnd) continue;
            // Crossing upward edge (y1 > y0) decrements winding left-to-right; downward increments.
            const delta = y1 > y0 ? -1 : 1;
            const invDy = 1 / (y1 - y0);
            for (let r = rStart; r <= rEnd; r++) {
                const y = gMinY + (r + 0.5) * px;
                if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
                    const xCross = x0 + (y - y0) * invDy * (x1 - x0);
                    if (edgeCount >= _microEdgeRow.length) {
                        ensureMicroEdgeCapacity(edgeCount + 1);
                    }
                    _microEdgeRow[edgeCount] = r;
                    _microEdgeX[edgeCount] = xCross;
                    _microEdgeDelta[edgeCount] = delta;
                    edgeCount++;
                    _microRowCounts[r]++;
                }
            }
        }
    }

    // Prefix-sum into contiguous per-row buckets.
    _microRowOffsets[0] = 0;
    for (let r = 0; r < h; r++) {
        _microRowCursor[r] = _microRowOffsets[r];
        _microRowOffsets[r + 1] = _microRowOffsets[r] + _microRowCounts[r];
    }
    ensureMicroBucketCapacity(edgeCount);
    for (let k = 0; k < edgeCount; k++) {
        const r = _microEdgeRow[k];
        const dst = _microRowCursor[r]++;
        _microBucketX[dst] = _microEdgeX[k];
        _microBucketDelta[dst] = _microEdgeDelta[k];
    }

    let runCount = 0;
    let anchorX = 0;
    let anchorY = 0;
    let hasAnchor = false;
    let nPx = 0;
    let m10 = 0;
    let m01 = 0;
    let m20 = 0;
    let m02 = 0;
    let m11 = 0;
    let runMinX = Infinity;
    let runMaxX = -Infinity;
    let runMinY = Infinity;
    let runMaxY = -Infinity;
    let maxRunsPerRow = 0;

    for (let r = 0; r < h; r++) {
        const lo = _microRowOffsets[r];
        const hi = _microRowOffsets[r + 1];
        if (hi - lo < 2) continue;
        sortRowCrossingsInPlace(_microBucketX, _microBucketDelta, lo, hi);

        let winding = 0;
        let spanStart = 0;
        let rowRunsCount = 0;
        let lastStart = -1;
        let lastEnd = -1;

        const flushPixelRun = (c0: number, c1: number) => {
            if (c0 >= c1) return;
            const base = runCount * 3;
            if (base + 3 > _microRunsBuf.length) {
                ensureMicroRunsCapacity(base + 3);
            }
            _microRunsBuf[base] = r;
            _microRunsBuf[base + 1] = c0;
            _microRunsBuf[base + 2] = c1;
            runCount++;
            rowRunsCount++;
            if (!hasAnchor) {
                anchorX = c0;
                anchorY = r;
                hasAnchor = true;
            }
            const a = c0 - anchorX;
            const v = r - anchorY;
            const l = c1 - c0;
            const s1 = (l * (l - 1)) / 2;
            const s2 = ((l - 1) * l * (2 * l - 1)) / 6;
            const sumU = l * a + s1;
            const sumU2 = l * a * a + 2 * a * s1 + s2;
            nPx += l;
            m10 += sumU;
            m01 += l * v;
            m20 += sumU2;
            m02 += l * v * v;
            m11 += sumU * v;
            if (c0 < runMinX) runMinX = c0;
            if (c1 - 1 > runMaxX) runMaxX = c1 - 1;
            if (r < runMinY) runMinY = r;
            if (r > runMaxY) runMaxY = r;
        };

        for (let k = lo; k < hi; k++) {
            const xCross = _microBucketX[k];
            const delta = _microBucketDelta[k];
            const prevW = winding;
            winding += delta;
            if (prevW <= 0 && winding > 0) {
                spanStart = xCross;
            } else if (prevW > 0 && winding <= 0) {
                const c0 = Math.max(0, Math.ceil((spanStart - gMinX) / px - 0.5));
                const c1 = Math.min(w, Math.floor((xCross - gMinX) / px - 0.5) + 1);
                if (c0 < c1) {
                    if (lastEnd < 0) {
                        lastStart = c0;
                        lastEnd = c1;
                    } else if (c0 <= lastEnd) {
                        if (c1 > lastEnd) lastEnd = c1;
                    } else {
                        flushPixelRun(lastStart, lastEnd);
                        lastStart = c0;
                        lastEnd = c1;
                    }
                }
            }
        }
        if (lastEnd > lastStart) {
            flushPixelRun(lastStart, lastEnd);
        }
        if (rowRunsCount > maxRunsPerRow) maxRunsPerRow = rowRunsCount;
    }

    if (nPx <= 0) {
        return computeGreenComponent(fallbackOuter, fallbackHoles);
    }

    const px2 = px * px;
    const px4 = px2 * px2;
    const cxPx = anchorX + m10 / nPx;
    const cyPx = anchorY + m01 / nPx;
    const cxW = gMinX + (cxPx + 0.5) * px;
    const cyW = gMinY + (cyPx + 0.5) * px;
    const areaMm2 = nPx * px2;
    const radiusMm = Math.sqrt(areaMm2 / Math.PI);

    const mu20Px = Math.max(0, (nPx * m20 - m10 * m10) / nPx);
    const mu02Px = Math.max(0, (nPx * m02 - m01 * m01) / nPx);
    const mu11Px = (nPx * m11 - m10 * m01) / nPx;
    const selfInertia = (areaMm2 * px2) / 12;

    const iXxMm4 = mu02Px * px4 + selfInertia;
    const iYyMm4 = mu20Px * px4 + selfInertia;
    const muXyWorldMm4 = mu11Px * px4;

    const { iMinMm4, iMaxMm4, majorAxisXy, weakAxisXy } = eigenMomentsAndAxes(
        iXxMm4,
        iYyMm4,
        muXyWorldMm4,
    );

    let minMaj = Infinity;
    let maxMaj = -Infinity;
    let minMin = Infinity;
    let maxMin = -Infinity;
    for (let i = 0; i < runCount; i++) {
        const ry = _microRunsBuf[i * 3];
        const rs = _microRunsBuf[i * 3 + 1];
        const re = _microRunsBuf[i * 3 + 2];
        const dy = gMinY + (ry + 0.5) * px - cyW;
        for (let end = 0; end < 2; end++) {
            const col = end === 0 ? rs : re - 1;
            const dx = gMinX + (col + 0.5) * px - cxW;
            const pMaj = dx * majorAxisXy[0] + dy * majorAxisXy[1];
            const pMin = dx * weakAxisXy[0] + dy * weakAxisXy[1];
            if (pMaj < minMaj) minMaj = pMaj;
            if (pMaj > maxMaj) maxMaj = pMaj;
            if (pMin < minMin) minMin = pMin;
            if (pMin > maxMin) maxMin = pMin;
        }
    }
    const padMaj = px * (Math.abs(majorAxisXy[0]) + Math.abs(majorAxisXy[1]));
    const padMin = px * (Math.abs(weakAxisXy[0]) + Math.abs(weakAxisXy[1]));

    const hasHole = maxRunsPerRow > 1
        ? detectRleRunsInteriorHole(_microRunsBuf, runCount, runMinX, runMaxX, runMinY, runMaxY, px2)
        : false;

    return {
        loops: [...allLoops],
        cXy: [cxW, cyW],
        radiusMm,
        halfMajorMm: 0.5 * (maxMaj - minMaj + padMaj),
        halfMinorMm: 0.5 * (maxMin - minMin + padMin),
        areaMm2,
        iMinMm4,
        iMaxMm4,
        iXxMm4,
        iYyMm4,
        muXyMm4: muXyWorldMm4,
        hasHole,
        majorAxisXy,
        weakAxisXy,
        contourXy: extractRleContourXy(_microRunsBuf, runCount, gMinX, gMinY, px),
        minX: gMinX,
        maxX: gMaxX,
        minY: gMinY,
        maxY: gMaxY,
    };
}

/**
 * Group slice contour loops into solid connected components:
 * - Outer CCW loops add area/moments; nested CW cavity loops subtract them and set `hasHole` (>= 0.04 mm^2).
 * - Non-intersecting shells separated by air gaps stay distinct regardless of AABB overlap.
 * - Overlapping multi-shell kitbash loops union via the 0.08 mm positive-winding micro-raster.
 */
function buildSliceComponents(loops: ContourLoop[]): SliceComponent[] {
    if (loops.length === 0) return [];
    const sorted = [...loops].sort((a, b) => Math.abs(b.signedArea) - Math.abs(a.signedArea));
    const n = sorted.length;

    const parent = new Int32Array(n);
    parent.fill(-1);
    for (let i = 1; i < n; i++) {
        const [px, py] = sorted[i].interiorPt;
        for (let j = i - 1; j >= 0; j--) {
            if (pointInLoop(px, py, sorted[j])) {
                parent[i] = j;
                break;
            }
        }
    }

    interface SolidSeed {
        outerIndices: number[];
        holeIndices: number[];
    }
    const seeds: SolidSeed[] = [];
    const loopToSeed = new Int32Array(n);
    loopToSeed.fill(-1);

    for (let i = 0; i < n; i++) {
        const p = parent[i];
        if (sorted[i].signedArea > 0) {
            if (p < 0 || sorted[p].signedArea < 0) {
                const seedIdx = seeds.length;
                seeds.push({ outerIndices: [i], holeIndices: [] });
                loopToSeed[i] = seedIdx;
            } else {
                const owner = loopToSeed[p];
                loopToSeed[i] = owner;
                if (owner >= 0) seeds[owner].outerIndices.push(i);
            }
        } else if (p >= 0 && sorted[p].signedArea > 0) {
            const owner = loopToSeed[p];
            loopToSeed[i] = owner;
            if (owner >= 0) seeds[owner].holeIndices.push(i);
        }
    }

    if (seeds.length === 0) return [];

    // Union solid seeds whose boundaries actually intersect across shells (never bare AABB overlap).
    const uf = new Int32Array(seeds.length);
    for (let i = 0; i < seeds.length; i++) uf[i] = i;
    const findSeed = (i: number): number => {
        while (uf[i] !== i) {
            uf[i] = uf[uf[i]];
            i = uf[i];
        }
        return i;
    };

    const seedBounds = seeds.map((s) => {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const oi of s.outerIndices) {
            const l = sorted[oi];
            if (l.minX < minX) minX = l.minX;
            if (l.maxX > maxX) maxX = l.maxX;
            if (l.minY < minY) minY = l.minY;
            if (l.maxY > maxY) maxY = l.maxY;
        }
        return { minX, maxX, minY, maxY };
    });

    const seedsBoundaryIntersect = (aIdx: number, bIdx: number): boolean => {
        const sa = seeds[aIdx];
        const sb = seeds[bIdx];
        const aLoops = [...sa.outerIndices, ...sa.holeIndices];
        const bLoops = [...sb.outerIndices, ...sb.holeIndices];
        for (const li of aLoops) {
            for (const lj of bLoops) {
                if (loopsBoundaryIntersect(sorted[li], sorted[lj])) return true;
            }
        }
        return false;
    };

    for (let i = 0; i < seeds.length; i++) {
        const bi = seedBounds[i];
        for (let j = i + 1; j < seeds.length; j++) {
            if (findSeed(i) === findSeed(j)) continue;
            const bj = seedBounds[j];
            if (bi.maxX < bj.minX || bj.maxX < bi.minX || bi.maxY < bj.minY || bj.maxY < bi.minY) {
                continue;
            }
            if (seedsBoundaryIntersect(i, j)) {
                const ri = findSeed(i);
                const rj = findSeed(j);
                if (ri !== rj) uf[rj] = ri;
            }
        }
    }

    const groups = new Map<number, { outers: ContourLoop[]; holes: ContourLoop[] }>();
    for (let i = 0; i < seeds.length; i++) {
        const root = findSeed(i);
        let g = groups.get(root);
        if (!g) {
            g = { outers: [], holes: [] };
            groups.set(root, g);
        }
        for (const oi of seeds[i].outerIndices) g.outers.push(sorted[oi]);
        for (const hi of seeds[i].holeIndices) g.holes.push(sorted[hi]);
    }

    const components: SliceComponent[] = [];
    for (const g of groups.values()) {
        if (g.outers.length === 1) {
            const outer = g.outers[0];
            const holeCrossesOuter = g.holes.some((h) => loopsBoundaryIntersect(outer, h));
            if (!holeCrossesOuter) {
                components.push(computeGreenComponent(outer, g.holes));
                continue;
            }
        }
        components.push(microRasterizeGroup([...g.outers, ...g.holes], g.outers[0], g.holes));
    }

    components.sort((a, b) =>
        a.minY - b.minY
        || a.minX - b.minX
        || a.cXy[0] - b.cXy[0]
        || a.cXy[1] - b.cXy[1]
        || b.areaMm2 - a.areaMm2,
    );
    return components;
}

function collectSolidIntervalsAtY(loops: readonly ContourLoop[], y: number): Array<[number, number]> {
    const crossings: Array<[number, number]> = [];
    for (const loop of loops) {
        if (y < loop.minY || y > loop.maxY) continue;
        const pts = loop.pts;
        const n = pts.length >>> 1;
        for (let i = 0; i < n; i++) {
            const j = i + 1 < n ? i + 1 : 0;
            const y0 = pts[i * 2 + 1];
            const y1 = pts[j * 2 + 1];
            if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
                const x0 = pts[i * 2];
                const x1 = pts[j * 2];
                const x = x0 + ((y - y0) / (y1 - y0)) * (x1 - x0);
                crossings.push([x, y1 > y0 ? -1 : 1]);
            }
        }
    }
    if (crossings.length < 2) return [];
    crossings.sort((a, b) => a[0] - b[0]);

    const intervals: Array<[number, number]> = [];
    let winding = 0;
    let spanStart = 0;
    for (let k = 0; k < crossings.length; k++) {
        const [x, delta] = crossings[k];
        const prevW = winding;
        winding += delta;
        if (prevW <= 0 && winding > 0) {
            spanStart = x;
        } else if (prevW > 0 && winding <= 0) {
            if (x > spanStart) {
                const last = intervals.length > 0 ? intervals[intervals.length - 1] : undefined;
                if (last && spanStart <= last[1]) {
                    if (x > last[1]) last[1] = x;
                } else {
                    intervals.push([spanStart, x]);
                }
            }
        }
    }
    return intervals;
}

function pointInSolidComponent(px: number, py: number, comp: SliceComponent): boolean {
    if (px < comp.minX || px > comp.maxX || py < comp.minY || py > comp.maxY) return false;
    let winding = 0;
    for (const loop of comp.loops) {
        if (px < loop.minX || px > loop.maxX || py < loop.minY || py > loop.maxY) continue;
        const pts = loop.pts;
        const n = pts.length >>> 1;
        for (let i = 0; i < n; i++) {
            const j = i + 1 < n ? i + 1 : 0;
            const x0 = pts[i * 2];
            const y0 = pts[i * 2 + 1];
            const x1 = pts[j * 2];
            const y1 = pts[j * 2 + 1];
            if (y0 <= py) {
                if (y1 > py && (x1 - x0) * (py - y0) - (px - x0) * (y1 - y0) > 0) {
                    winding++;
                }
            } else if (y1 <= py && (x1 - x0) * (py - y0) - (px - x0) * (y1 - y0) < 0) {
                winding--;
            }
        }
    }
    return winding > 0;
}

function computeComponentContourOverlap(a: SliceComponent, b: SliceComponent): number {
    if (a.maxX <= b.minX || b.maxX <= a.minX || a.maxY <= b.minY || b.maxY <= a.minY) {
        return 0;
    }
    const iy0 = Math.max(a.minY, b.minY);
    const iy1 = Math.min(a.maxY, b.maxY);
    const spanY = iy1 - iy0;
    if (spanY <= 1e-12) return 0;

    const scanCount = Math.min(48, Math.max(16, Math.ceil(spanY / 0.05)));
    const dy = spanY / scanCount;
    let ovArea = 0;

    for (let s = 0; s < scanCount; s++) {
        const y = iy0 + (s + 0.5) * dy;
        const ia = collectSolidIntervalsAtY(a.loops, y);
        if (ia.length === 0) continue;
        const ib = collectSolidIntervalsAtY(b.loops, y);
        if (ib.length === 0) continue;

        let pa = 0;
        let pb = 0;
        while (pa < ia.length && pb < ib.length) {
            const lo = Math.max(ia[pa][0], ib[pb][0]);
            const hi = Math.min(ia[pa][1], ib[pb][1]);
            if (hi > lo) ovArea += (hi - lo) * dy;
            if (ia[pa][1] < ib[pb][1]) pa++;
            else pb++;
        }
    }
    if (ovArea > 0) return ovArea;

    for (const la of a.loops) {
        if (la.signedArea > 0 && pointInSolidComponent(la.interiorPt[0], la.interiorPt[1], b)) {
            return 1e-6;
        }
        for (const lb of b.loops) {
            if (loopsBoundaryIntersect(la, lb)) return 1e-6;
        }
    }
    for (const lb of b.loops) {
        if (lb.signedArea > 0 && pointInSolidComponent(lb.interiorPt[0], lb.interiorPt[1], a)) {
            return 1e-6;
        }
    }
    return 0;
}

function distSqPointToObb(
    px: number,
    py: number,
    cx: number,
    cy: number,
    maj: readonly [number, number],
    minAx: readonly [number, number],
    hMaj: number,
    hMin: number,
): number {
    const dx = px - cx;
    const dy = py - cy;
    const u = dx * maj[0] + dy * maj[1];
    const v = dx * minAx[0] + dy * minAx[1];
    const eu = Math.max(0, Math.abs(u) - hMaj);
    const ev = Math.max(0, Math.abs(v) - hMin);
    return eu * eu + ev * ev;
}

function obbCorners(
    c: readonly [number, number],
    maj: readonly [number, number],
    minAx: readonly [number, number],
    hMaj: number,
    hMin: number,
): Array<[number, number]> {
    const ux = maj[0] * hMaj;
    const uy = maj[1] * hMaj;
    const vx = minAx[0] * hMin;
    const vy = minAx[1] * hMin;
    return [
        [c[0] - ux - vx, c[1] - uy - vy],
        [c[0] + ux - vx, c[1] + uy - vy],
        [c[0] + ux + vx, c[1] + uy + vy],
        [c[0] - ux + vx, c[1] - uy + vy],
    ];
}

function obbProximity(a: SliceComponent, b: SliceComponent, rLink: number): [number, number] {
    const dx = b.cXy[0] - a.cXy[0];
    const dy = b.cXy[1] - a.cXy[1];
    const centD = Math.hypot(dx, dy);
    const maxReach = rLink + a.halfMajorMm + a.halfMinorMm + b.halfMajorMm + b.halfMinorMm;
    if (centD > maxReach) return [centD, centD];

    const axes: ReadonlyArray<readonly [number, number]> = [
        a.majorAxisXy,
        a.weakAxisXy,
        b.majorAxisXy,
        b.weakAxisXy,
    ];
    let separated = false;
    for (const u of axes) {
        const projC = Math.abs(dx * u[0] + dy * u[1]);
        const projA = a.halfMajorMm * Math.abs(a.majorAxisXy[0] * u[0] + a.majorAxisXy[1] * u[1])
            + a.halfMinorMm * Math.abs(a.weakAxisXy[0] * u[0] + a.weakAxisXy[1] * u[1]);
        const projB = b.halfMajorMm * Math.abs(b.majorAxisXy[0] * u[0] + b.majorAxisXy[1] * u[1])
            + b.halfMinorMm * Math.abs(b.weakAxisXy[0] * u[0] + b.weakAxisXy[1] * u[1]);
        if (projC > projA + projB) {
            separated = true;
            break;
        }
    }
    if (!separated) return [0, centD];

    let minD2 = Infinity;
    for (const [px, py] of obbCorners(a.cXy, a.majorAxisXy, a.weakAxisXy, a.halfMajorMm, a.halfMinorMm)) {
        const d2 = distSqPointToObb(px, py, b.cXy[0], b.cXy[1], b.majorAxisXy, b.weakAxisXy, b.halfMajorMm, b.halfMinorMm);
        if (d2 < minD2) minD2 = d2;
    }
    for (const [px, py] of obbCorners(b.cXy, b.majorAxisXy, b.weakAxisXy, b.halfMajorMm, b.halfMinorMm)) {
        const d2 = distSqPointToObb(px, py, a.cXy[0], a.cXy[1], a.majorAxisXy, a.weakAxisXy, a.halfMajorMm, a.halfMinorMm);
        if (d2 < minD2) minD2 = d2;
    }
    return [Math.sqrt(minD2), centD];
}

function cmpProx(
    a: readonly [number, number, number],
    b: readonly [number, number, number],
): number {
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function percentileOf(values: number[], p: number): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const clampedP = Math.max(0, Math.min(1, p));
    const idx = clampedP * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const t = idx - lo;
    return sorted[lo] * (1 - t) + sorted[hi] * t;
}

function averageWeakAxis(slices: readonly SubVolumeSliceEnvelope[]): [number, number] {
    if (slices.length === 0) return [0, 1];
    let sumC2 = 0;
    let sumS2 = 0;
    for (const s of slices) {
        const w = Math.max(1e-12, s.iMaxMm4 - s.iMinMm4);
        const wx = s.weakAxisXy[0];
        const wy = s.weakAxisXy[1];
        sumC2 += w * (wx * wx - wy * wy);
        sumS2 += w * (2 * wx * wy);
    }
    if (Math.hypot(sumC2, sumS2) <= 1e-12) {
        const mid = slices[Math.floor(slices.length / 2)].weakAxisXy;
        return [mid[0], mid[1]];
    }
    const theta = 0.5 * Math.atan2(sumS2, sumC2);
    return [Math.cos(theta), Math.sin(theta)];
}

function toSliceRecord(c: SliceComponent, zMm: number): ActiveSliceRecord {
    return {
        env: {
            zMm,
            cXy: [c.cXy[0], c.cXy[1]],
            radiusMm: c.radiusMm,
            halfMajorMm: c.halfMajorMm,
            halfMinorMm: c.halfMinorMm,
            areaMm2: c.areaMm2,
            iMinMm4: c.iMinMm4,
            iMaxMm4: c.iMaxMm4,
            hasHole: c.hasHole,
            weakAxisXy: [c.weakAxisXy[0], c.weakAxisXy[1]],
            ...(c.contourXy ? { contourXy: c.contourXy } : {}),
        },
        iXxMm4: c.iXxMm4,
        iYyMm4: c.iYyMm4,
        muXyMm4: c.muXyMm4,
        majorAxisXy: [c.majorAxisXy[0], c.majorAxisXy[1]],
    };
}

function sliceIsBulk(env: SubVolumeSliceEnvelope): boolean {
    return 2 * env.halfMinorMm >= 4.5 && env.areaMm2 >= 20.0;
}

function branchIsBulk(b: ActiveBranch): boolean {
    const minorP50 = 2 * percentileOf(b.slices.map((s) => s.env.halfMinorMm), 0.5);
    const areaP50 = percentileOf(b.slices.map((s) => s.env.areaMm2), 0.5);
    return minorP50 >= 4.5 && areaP50 >= 20.0;
}

function axialContinuationCost(
    b: ActiveBranch,
    currCXy: readonly [number, number],
    currArea: number,
    zCurr: number,
): number {
    const n = b.slices.length;
    if (n === 0) return Infinity;
    const sLast = b.slices[n - 1].env;
    const backIdx = Math.max(0, n - 1 - 3);
    const sPrev = b.slices[backIdx].env;
    const dzHist = sLast.zMm - sPrev.zMm;
    let predX = sLast.cXy[0];
    let predY = sLast.cXy[1];
    if (dzHist > 1e-6) {
        const vx = Math.max(-3.0, Math.min(3.0, (sLast.cXy[0] - sPrev.cXy[0]) / dzHist));
        const vy = Math.max(-3.0, Math.min(3.0, (sLast.cXy[1] - sPrev.cXy[1]) / dzHist));
        const dzStep = Math.max(0, zCurr - sLast.zMm);
        predX = sLast.cXy[0] + vx * dzStep;
        predY = sLast.cXy[1] + vy * dzStep;
    }
    const dist = Math.hypot(currCXy[0] - predX, currCXy[1] - predY);
    const areaTerm = 0.5 * Math.abs(Math.log(Math.max(1e-4, currArea) / Math.max(1e-4, sLast.areaMm2)));
    return dist + areaTerm;
}

function compareMergeDominance(
    a: ActiveBranch,
    b: ActiveBranch,
    currEnv: SubVolumeSliceEnvelope,
    envIsBulk: boolean,
    zCurr: number,
): number {
    // 1. grounded == true beats false
    const gDiff = Number(a.grounded) - Number(b.grounded);
    if (gDiff !== 0) return gDiff;
    // 2. If merged slice is bulk, bulk branch beats non-bulk
    if (envIsBulk) {
        const bulkDiff = Number(branchIsBulk(a)) - Number(branchIsBulk(b));
        if (bulkDiff !== 0) return bulkDiff;
    }
    // 3. Axial continuation dominance & tie-breakers
    const cAxA = axialContinuationCost(a, currEnv.cXy, currEnv.areaMm2, zCurr);
    const cAxB = axialContinuationCost(b, currEnv.cXy, currEnv.areaMm2, zCurr);
    if (Math.abs(a.zBirthMm - b.zBirthMm) >= 1.5) {
        if (a.zBirthMm < b.zBirthMm && cAxA <= 2.5) return 1;
        if (b.zBirthMm < a.zBirthMm && cAxB <= 2.5) return -1;
    }
    if (Math.abs(cAxA - cAxB) > 0.25) {
        return cAxB - cAxA;
    }
    const hA = Math.max(0, zCurr - a.zBirthMm);
    const hB = Math.max(0, zCurr - b.zBirthMm);
    return (hA - hB)
        || (a.volMm3 - b.volMm3)
        || (b.birthLayer - a.birthLayer)
        || (b.idNum - a.idNum);
}

function trapezoidalVolume(slices: readonly ActiveSliceRecord[]): number {
    let vol = 0;
    for (let k = 0; k + 1 < slices.length; k++) {
        const dz = Math.max(0, slices[k + 1].env.zMm - slices[k].env.zMm);
        vol += 0.5 * (slices[k].env.areaMm2 + slices[k + 1].env.areaMm2) * dz;
    }
    return vol;
}

function distSqPointToSegment2D(
    px: number, py: number,
    ax: number, ay: number,
    bx: number, by: number,
): number {
    const abx = bx - ax;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby;
    if (lenSq <= 1e-18) {
        const dx = px - ax;
        const dy = py - ay;
        return dx * dx + dy * dy;
    }
    const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
    const dx = px - (ax + t * abx);
    const dy = py - (ay + t * aby);
    return dx * dx + dy * dy;
}

function pointNearSolidComponent(
    px: number,
    py: number,
    comp: SliceComponent,
    maxDistMm: number,
): boolean {
    if (
        px < comp.minX - maxDistMm
        || px > comp.maxX + maxDistMm
        || py < comp.minY - maxDistMm
        || py > comp.maxY + maxDistMm
    ) {
        return false;
    }
    if (pointInSolidComponent(px, py, comp)) return true;
    const maxDistSq = maxDistMm * maxDistMm;
    for (const loop of comp.loops) {
        if (
            px < loop.minX - maxDistMm
            || px > loop.maxX + maxDistMm
            || py < loop.minY - maxDistMm
            || py > loop.maxY + maxDistMm
        ) {
            continue;
        }
        const pts = loop.pts;
        const n = pts.length >>> 1;
        for (let i = 0; i < n; i++) {
            const j = i + 1 < n ? i + 1 : 0;
            if (
                distSqPointToSegment2D(
                    px, py,
                    pts[i * 2], pts[i * 2 + 1],
                    pts[j * 2], pts[j * 2 + 1],
                ) <= maxDistSq
            ) {
                return true;
            }
        }
    }
    return false;
}

/**
 * 2D contour Reeb-graph sub-volume detector (Opt D) with Opt A parity:
 * slices world-posed mesh geometry at ~0.25 mm Z stride, classifies outer CCW
 * vs nested CW cavity loops via Green's theorem, unions overlapping kitbash
 * shells via 0.08 mm positive-winding micro-raster, links slices without bare
 * AABB bleed across 0.3–1.5 mm parallel gaps, and emits filtered branches.
 */
const _slenderSubVolumesCache = new WeakMap<
    THREE.BufferGeometry,
    { elements: Float64Array; version: number; byOpts: Map<string, SubVolumeBranch[]> }
>();

function cloneSubVolumeBranches(branches: readonly SubVolumeBranch[]): SubVolumeBranch[] {
    return branches.map((b) => ({
        ...b,
        cBirthXy: [b.cBirthXy[0], b.cBirthXy[1]] as [number, number],
        ...(b.weakAxisXy ? { weakAxisXy: [b.weakAxisXy[0], b.weakAxisXy[1]] as [number, number] } : {}),
        slices: b.slices.map((s) => ({
            ...s,
            cXy: [s.cXy[0], s.cXy[1]] as [number, number],
            ...(s.weakAxisXy ? { weakAxisXy: [s.weakAxisXy[0], s.weakAxisXy[1]] as [number, number] } : {}),
            ...(s.contourXy ? { contourXy: s.contourXy.slice() } : {}),
        })),
    }));
}

export function detectSlenderSubVolumes(
    mesh: THREE.Mesh | undefined | null,
    options?: DetectSlenderSubVolumesOptions,
): SubVolumeBranch[] {
    const rawLayerH = options?.layerHeightMm;
    const layerHeightMm = rawLayerH !== undefined && Number.isFinite(rawLayerH) && rawLayerH > 0
        ? rawLayerH
        : DEFAULT_LAYER_HEIGHT_MM;
    const plateZMm = options?.plateZMm !== undefined && Number.isFinite(options.plateZMm)
        ? options.plateZMm
        : 0;

    let cacheMap: Map<string, SubVolumeBranch[]> | null = null;
    const cacheKey = `${layerHeightMm}|${plateZMm}`;
    if (mesh?.geometry) {
        mesh.updateMatrixWorld(true);
        const m = mesh.matrixWorld.elements;
        const posAttr = mesh.geometry.getAttribute('position');
        const version = posAttr && 'version' in posAttr ? posAttr.version : 0;
        let bucket = _slenderSubVolumesCache.get(mesh.geometry);
        if (!bucket || bucket.version !== version) {
            bucket = {
                elements: Float64Array.from(m),
                version,
                byOpts: new Map(),
            };
            _slenderSubVolumesCache.set(mesh.geometry, bucket);
        } else {
            let same = true;
            for (let i = 0; i < 16; i++) {
                if (bucket.elements[i] !== m[i]) {
                    same = false;
                    break;
                }
            }
            if (!same) {
                bucket.elements.set(m);
                bucket.byOpts.clear();
            }
        }
        const hit = bucket.byOpts.get(cacheKey);
        if (hit) {
            return cloneSubVolumeBranches(hit);
        }
        cacheMap = bucket.byOpts;
    }

    let sampledLayers: number[] = [];
    let worldMinZ = 0;
    let computedStride = Math.max(1, Math.round(TARGET_Z_STEP_MM / layerHeightMm));
    const sliced = extractMeshContourSlices(mesh, ({ minZ, maxZ }) => {
        worldMinZ = minZ;
        const modelHeight = maxZ - minZ;
        if (!Number.isFinite(modelHeight) || modelHeight < 0.5) {
            return [];
        }
        const numLayers = Math.max(0, Math.ceil(modelHeight / layerHeightMm));
        if (numLayers === 0) return [];
        const stride = Math.max(1, Math.round(TARGET_Z_STEP_MM / layerHeightMm));
        computedStride = stride;

        const indices: number[] = [];
        for (let l = 0; l < numLayers; l++) {
            if (l === 0 || l + 1 === numLayers || l % stride === 0) {
                indices.push(l);
            }
        }
        const planes: number[] = [];
        const keptLayers: number[] = [];
        const zTopCap = maxZ - 1e-6;
        for (const l of indices) {
            const zRaw = minZ + (l + 1) * layerHeightMm + 1e-6;
            const z = Math.min(zRaw, zTopCap);
            if (z <= minZ + 1e-9) continue;
            if (planes.length === 0 || z > planes[planes.length - 1] + 1e-7) {
                planes.push(z);
                keptLayers.push(l);
            }
        }
        sampledLayers = keptLayers;
        return {
            planes,
            uniformSchedule: {
                baseZMm: minZ + layerHeightMm + 1e-6,
                stepMm: stride * layerHeightMm,
            },
        };
    });

    if (sliced.slices.length === 0) return [];

    const isOnPlate = (layer: number): boolean =>
        layer === 0 && Math.abs(worldMinZ - plateZMm) <= layerHeightMm + 0.15;
    const sampleDzMm = Math.max(1e-6, computedStride * layerHeightMm);
    const neededBulkStreak = Math.max(2, Math.ceil(0.60 / sampleDzMm));

    let nextBranchId = 1;
    const active: Array<ActiveBranch | null> = [];
    const finished: SubVolumeBranch[] = [];

    const spawnBranch = (
        layer: number,
        zCurr: number,
        firstSlice: ActiveSliceRecord,
        grounded: boolean,
        bottomAnchored: boolean,
        splitFromParent: boolean,
        parentBranchId?: string,
    ): number => {
        const idNum = nextBranchId++;
        const idx = active.length;
        active.push({
            idNum,
            id: `svb_${idNum}`,
            birthLayer: layer,
            zBirthMm: zCurr,
            cBirthXy: [firstSlice.env.cXy[0], firstSlice.env.cXy[1]],
            grounded,
            bottomAnchored,
            splitFromParent,
            ...(parentBranchId ? { parentBranchId } : {}),
            volMm3: 0,
            slices: [firstSlice],
            bulkStreak: 0,
            jumpSliceIdx: -1,
            jumpLayer: layer,
        });
        return idx;
    };

    const finalizeActiveBranch = (branch: ActiveBranch, zMergeMm: number, mergedIntoRoot: boolean) => {
        if (branch.slices.length === 0) return;

        if (mergedIntoRoot) {
            const last = branch.slices[branch.slices.length - 1];
            const dz = Math.max(0, zMergeMm - last.env.zMm);
            branch.volMm3 += last.env.areaMm2 * dz;
        }

        const hSpanMm = Math.max(0, zMergeMm - branch.zBirthMm);
        const n = branch.slices.length;
        const lastSliceZ = branch.slices[n - 1].env.zMm;
        const cMergeXy: [number, number] = [
            branch.slices[n - 1].env.cXy[0],
            branch.slices[n - 1].env.cXy[1],
        ];
        const dxAll = cMergeXy[0] - branch.cBirthXy[0];
        const dyAll = cMergeXy[1] - branch.cBirthXy[1];
        const dzAxis = lastSliceZ - branch.zBirthMm > 1e-12
            ? lastSliceZ - branch.zBirthMm
            : hSpanMm;
        const normAll = Math.hypot(dxAll, dyAll, dzAxis);
        const axisUnit: [number, number, number] = normAll > 1e-12
            ? [dxAll / normAll, dyAll / normAll, dzAxis / normAll]
            : [0, 0, 1];

        // 1. Smooth slice centroids over |z_j - z_k| <= 0.35 mm -> arcLengthMm
        const smoothXy: Array<[number, number]> = new Array(n);
        for (let k = 0; k < n; k++) {
            const zk = branch.slices[k].env.zMm;
            let sx = 0;
            let sy = 0;
            let cnt = 0;
            for (let j = 0; j < n; j++) {
                if (Math.abs(branch.slices[j].env.zMm - zk) <= 0.35) {
                    sx += branch.slices[j].env.cXy[0];
                    sy += branch.slices[j].env.cXy[1];
                    cnt++;
                }
            }
            smoothXy[k] = cnt > 0
                ? [sx / cnt, sy / cnt]
                : [branch.slices[k].env.cXy[0], branch.slices[k].env.cXy[1]];
        }

        let arcLen = 0;
        for (let k = 0; k + 1 < n; k++) {
            arcLen += Math.hypot(
                smoothXy[k + 1][0] - smoothXy[k][0],
                smoothXy[k + 1][1] - smoothXy[k][1],
                branch.slices[k + 1].env.zMm - branch.slices[k].env.zMm,
            );
        }

        // 2. Local unit 3D tangent over ~+-0.35 mm + J_perp moment projection
        let lastAzEff = Math.max(0.35, Math.abs(axisUnit[2]));
        const projectedSlices: SubVolumeSliceEnvelope[] = new Array(n);
        for (let k = 0; k < n; k++) {
            const zk = branch.slices[k].env.zMm;
            let lo = k;
            while (lo > 0 && zk - branch.slices[lo - 1].env.zMm <= 0.35) lo--;
            if (lo === k && k > 0) lo = k - 1;
            let hi = k;
            while (hi + 1 < n && branch.slices[hi + 1].env.zMm - zk <= 0.35) hi++;
            if (hi === k && k + 1 < n) hi = k + 1;

            let tx = axisUnit[0];
            let ty = axisUnit[1];
            let tz = axisUnit[2];
            if (hi > lo) {
                const dx = smoothXy[hi][0] - smoothXy[lo][0];
                const dy = smoothXy[hi][1] - smoothXy[lo][1];
                const dz = branch.slices[hi].env.zMm - branch.slices[lo].env.zMm;
                const len = Math.hypot(dx, dy, dz);
                if (len > 1e-9) {
                    tx = dx / len;
                    ty = dy / len;
                    tz = dz / len;
                }
            }

            const azEff = Math.max(0.35, Math.abs(tz));
            if (k + 1 === n) lastAzEff = azEff;
            const hXy = Math.hypot(tx, ty);
            const rec = branch.slices[k];
            const env: SubVolumeSliceEnvelope = {
                ...rec.env,
                cXy: [rec.env.cXy[0], rec.env.cXy[1]],
                weakAxisXy: [rec.env.weakAxisXy[0], rec.env.weakAxisXy[1]],
            };

            if (hXy > 1e-6 && env.areaMm2 > 1e-9) {
                const q1x = -ty / hXy;
                const q1y = tx / hXy;
                const utx = tx / hXy;
                const uty = ty / hXy;
                const invA = 1 / env.areaMm2;
                const sigXx = rec.iYyMm4 * invA;
                const sigYy = rec.iXxMm4 * invA;
                const sigXy = rec.muXyMm4 * invA;

                const q1Sq1 = q1x * (sigXx * q1x + sigXy * q1y) + q1y * (sigXy * q1x + sigYy * q1y);
                const utSut = utx * (sigXx * utx + sigXy * uty) + uty * (sigXy * utx + sigYy * uty);
                const q1Sut = q1x * (sigXx * utx + sigXy * uty) + q1y * (sigXy * utx + sigYy * uty);

                const s11 = Math.max(0, q1Sq1);
                const s22 = Math.max(0, azEff * azEff * utSut);
                const s12 = azEff * q1Sut;

                const aPerp = azEff * env.areaMm2;
                const radius = Math.sqrt(aPerp / Math.PI);
                const traceHalf = 0.5 * (s11 + s22);
                const diffHalf = 0.5 * (s11 - s22);
                const disc = Math.hypot(diffHalf, s12);
                const lmax = Math.max(0, traceHalf + disc);
                const lmin = Math.max(0, traceHalf - disc);

                let eMajX = 1;
                let eMajY = 0;
                let eMinX = 0;
                let eMinY = 1;
                if (disc > 1e-18 * Math.max(traceHalf, 1e-18)) {
                    const phi = 0.5 * Math.atan2(2 * s12, s11 - s22);
                    eMajX = Math.cos(phi);
                    eMajY = Math.sin(phi);
                    eMinX = -eMajY;
                    eMinY = eMajX;
                }

                const wxRaw = eMinX * q1x + eMinY * utx;
                const wyRaw = eMinX * q1y + eMinY * uty;
                const wNorm = Math.hypot(wxRaw, wyRaw);
                const weakXy: [number, number] = wNorm > 1e-12
                    ? [wxRaw / wNorm, wyRaw / wNorm]
                    : env.weakAxisXy;

                let extMaj: number;
                let extMin: number;
                const contour = rec.env.contourXy;
                if (contour && contour.length >= 6) {
                    let minMaj = Infinity;
                    let maxMaj = -Infinity;
                    let minMin = Infinity;
                    let maxMin = -Infinity;
                    const cx = env.cXy[0];
                    const cy = env.cXy[1];
                    const nPts = contour.length >>> 1;
                    for (let pi = 0; pi < nPts; pi++) {
                        const dx = contour[pi * 2] - cx;
                        const dy = contour[pi * 2 + 1] - cy;
                        const u = dx * q1x + dy * q1y;
                        const v = azEff * (dx * utx + dy * uty);
                        const pMaj = u * eMajX + v * eMajY;
                        const pMin = u * eMinX + v * eMinY;
                        if (pMaj < minMaj) minMaj = pMaj;
                        if (pMaj > maxMaj) maxMaj = pMaj;
                        if (pMin < minMin) minMin = pMin;
                        if (pMin > maxMin) maxMin = pMin;
                    }
                    extMaj = 0.5 * (maxMaj - minMaj);
                    extMin = 0.5 * (maxMin - minMin);
                } else {
                    const majOrig = rec.majorAxisXy;
                    const weakOrig = rec.env.weakAxisXy;
                    const hMajOrig = rec.env.halfMajorMm;
                    const hMinOrig = rec.env.halfMinorMm;
                    const gMajX = eMajX * q1x + eMajY * azEff * utx;
                    const gMajY = eMajX * q1y + eMajY * azEff * uty;
                    const gMinX = eMinX * q1x + eMinY * azEff * utx;
                    const gMinY = eMinX * q1y + eMinY * azEff * uty;
                    extMaj = Math.hypot(
                        hMajOrig * (majOrig[0] * gMajX + majOrig[1] * gMajY),
                        hMinOrig * (weakOrig[0] * gMajX + weakOrig[1] * gMajY),
                    );
                    extMin = Math.hypot(
                        hMajOrig * (majOrig[0] * gMinX + majOrig[1] * gMinY),
                        hMinOrig * (weakOrig[0] * gMinX + weakOrig[1] * gMinY),
                    );
                }

                env.areaMm2 = aPerp;
                env.radiusMm = radius;
                env.iMaxMm4 = aPerp * lmax;
                env.iMinMm4 = aPerp * lmin;
                env.halfMajorMm = Math.max(extMaj, extMin);
                env.halfMinorMm = Math.min(extMaj, extMin);
                env.weakAxisXy = weakXy;
            }

            projectedSlices[k] = env;
        }

        if (mergedIntoRoot && zMergeMm > lastSliceZ) {
            arcLen += (zMergeMm - lastSliceZ) / lastAzEff;
        }
        const arcLengthMm = Math.max(hSpanMm, arcLen);

        const birthAreaMm2 = projectedSlices[0].areaMm2;
        let minAreaMm2 = Infinity;
        let hasInteriorHole = false;
        const areas: number[] = [];
        const iMins: number[] = [];
        const iMaxs: number[] = [];
        const halfMajors: number[] = [];
        const halfMinors: number[] = [];
        const radii: number[] = [];

        for (const s of projectedSlices) {
            if (s.areaMm2 < minAreaMm2) minAreaMm2 = s.areaMm2;
            if (s.hasHole) hasInteriorHole = true;
            areas.push(s.areaMm2);
            iMins.push(s.iMinMm4);
            iMaxs.push(s.iMaxMm4);
            halfMajors.push(s.halfMajorMm);
            halfMinors.push(s.halfMinorMm);
            radii.push(s.radiusMm);
        }

        finished.push({
            id: branch.id,
            zBirthMm: branch.zBirthMm,
            zMergeMm,
            hSpanMm,
            arcLengthMm,
            ...(branch.parentBranchId ? { parentBranchId: branch.parentBranchId } : {}),
            volMm3: branch.volMm3,
            birthAreaMm2,
            minAreaMm2,
            areaP50Mm2: percentileOf(areas, 0.5),
            iMinP10Mm4: percentileOf(iMins, 0.1),
            iMaxP50Mm4: percentileOf(iMaxs, 0.5),
            widthMajorMm: 2 * percentileOf(halfMajors, 0.5),
            thicknessMinorMm: 2 * percentileOf(halfMinors, 0.5),
            radiusP50Mm: percentileOf(radii, 0.5),
            grounded: branch.grounded,
            bottomAnchored: branch.bottomAnchored,
            splitFromParent: branch.splitFromParent,
            mergedIntoRoot,
            hasInteriorHole,
            cBirthXy: branch.cBirthXy,
            cMergeXy,
            axisUnit,
            weakAxisXy: averageWeakAxis(projectedSlices),
            slices: projectedSlices,
        });
    };

    const extendBranch = (branchIdx: number, layer: number, currSlice: ActiveSliceRecord) => {
        const branch = active[branchIdx];
        if (!branch) return;

        let jumpCond = false;
        if (!branch.grounded && branch.slices.length > 0) {
            const prefixEnd = branch.jumpSliceIdx >= 0 ? branch.jumpSliceIdx : branch.slices.length;
            if (prefixEnd >= 1) {
                const prefix = branch.slices.slice(0, prefixEnd);
                const zJump = prefixEnd < branch.slices.length
                    ? branch.slices[prefixEnd].env.zMm
                    : currSlice.env.zMm;
                const prefixZSpan = Math.max(0, zJump - prefix[0].env.zMm);
                const preJumpMinorP50 = 2 * percentileOf(prefix.map((s) => s.env.halfMinorMm), 0.5);
                const preJumpAreaP50 = percentileOf(prefix.map((s) => s.env.areaMm2), 0.5);
                if (
                    prefixZSpan >= 2.5
                    && preJumpMinorP50 < 3.8
                    && currSlice.env.areaMm2 >= 4.0 * preJumpAreaP50
                    && 2 * currSlice.env.halfMinorMm >= 4.5
                ) {
                    jumpCond = true;
                    if (branch.jumpSliceIdx < 0) {
                        branch.jumpSliceIdx = branch.slices.length;
                        branch.jumpLayer = layer;
                    }
                    branch.bulkStreak++;
                }
            }
        }
        if (!jumpCond) {
            branch.bulkStreak = 0;
            branch.jumpSliceIdx = -1;
            branch.jumpLayer = layer;
        }

        const prev = branch.slices[branch.slices.length - 1];
        if (prev) {
            const dz = Math.max(0, currSlice.env.zMm - prev.env.zMm);
            branch.volMm3 += 0.5 * (prev.env.areaMm2 + currSlice.env.areaMm2) * dz;
        }
        branch.slices.push(currSlice);

        if (jumpCond && branch.bulkStreak >= neededBulkStreak && branch.jumpSliceIdx > 0 && branch.jumpSliceIdx < branch.slices.length) {
            const jumpIdx = branch.jumpSliceIdx;
            const prefixSlices = branch.slices.slice(0, jumpIdx);
            const tailSlices = branch.slices.slice(jumpIdx);
            const zMerge = tailSlices[0].env.zMm;
            const prefixBranch: ActiveBranch = {
                ...branch,
                volMm3: trapezoidalVolume(prefixSlices),
                slices: prefixSlices,
                bulkStreak: 0,
                jumpSliceIdx: -1,
            };
            const newIdNum = nextBranchId++;
            active[branchIdx] = {
                idNum: newIdNum,
                id: `svb_${newIdNum}`,
                birthLayer: branch.jumpLayer,
                zBirthMm: tailSlices[0].env.zMm,
                cBirthXy: [tailSlices[0].env.cXy[0], tailSlices[0].env.cXy[1]],
                grounded: false,
                bottomAnchored: true,
                splitFromParent: false,
                volMm3: trapezoidalVolume(tailSlices),
                slices: tailSlices,
                bulkStreak: 0,
                jumpSliceIdx: -1,
                jumpLayer: layer,
            };
            finalizeActiveBranch(prefixBranch, zMerge, true);
        }
    };

    const finalizeBranchIdx = (branchIdx: number, zMergeMm: number, mergedIntoRoot: boolean) => {
        const branch = active[branchIdx];
        if (!branch) return;
        active[branchIdx] = null;
        finalizeActiveBranch(branch, zMergeMm, mergedIntoRoot);
    };

    let prevSlice: { layer: number; zMm: number; items: PrevBranchItem[] } | null = null;

    for (let si = 0; si < sliced.slices.length; si++) {
        const layer = sampledLayers[si];
        const zCurr = sliced.slices[si].zMm;
        const loops = stitchSliceSegments(sliced.slices[si].segments);
        const currComps = buildSliceComponents(loops);

        if (!prevSlice) {
            const onPlate = isOnPlate(layer);
            const items: PrevBranchItem[] = currComps.map((comp) => ({
                branchIdx: spawnBranch(layer, zCurr, toSliceRecord(comp, zCurr), onPlate, onPlate, false),
                comp,
            }));
            prevSlice = { layer, zMm: zCurr, items };
            continue;
        }

        if (prevSlice.items.length === 0 || currComps.length === 0) {
            for (const item of prevSlice.items) {
                finalizeBranchIdx(item.branchIdx, prevSlice.zMm, false);
            }
            const onPlate = isOnPlate(layer);
            const items: PrevBranchItem[] = currComps.map((comp) => ({
                branchIdx: spawnBranch(layer, zCurr, toSliceRecord(comp, zCurr), onPlate, onPlate, false),
                comp,
            }));
            prevSlice = { layer, zMm: zCurr, items };
            continue;
        }

        const prevCount = prevSlice.items.length;
        const currCount = currComps.length;
        const outgoing: Array<Array<[number, number]>> = Array.from({ length: prevCount }, () => []);
        const pClaimedDirect = new Uint8Array(prevCount);
        const cClaimedDirect = new Uint8Array(currCount);

        // Step 1: Direct contour/polygon overlap across adjacent sampled slices.
        for (let pIdx = 0; pIdx < prevCount; pIdx++) {
            const pComp = prevSlice.items[pIdx].comp;
            for (let cIdx = 0; cIdx < currCount; cIdx++) {
                const ovMm2 = computeComponentContourOverlap(pComp, currComps[cIdx]);
                if (ovMm2 > 0) {
                    outgoing[pIdx].push([cIdx, ovMm2]);
                    pClaimedDirect[pIdx] = 1;
                    cClaimedDirect[cIdx] = 1;
                }
            }
        }

        // Step 2: Proximity fallback ONLY for unmatched parents & unmatched children.
        const dzEff = Math.max(0, zCurr - prevSlice.zMm);
        const rLink = dzEff * Math.tan(LINK_MAX_ANGLE_RAD) + LINK_BASE_SLACK_MM;
        const unmatchedP: number[] = [];
        const unmatchedC: number[] = [];
        for (let pIdx = 0; pIdx < prevCount; pIdx++) {
            if (!pClaimedDirect[pIdx]) unmatchedP.push(pIdx);
        }
        for (let cIdx = 0; cIdx < currCount; cIdx++) {
            if (!cClaimedDirect[cIdx]) unmatchedC.push(cIdx);
        }

        if (unmatchedP.length > 0 && unmatchedC.length > 0) {
            const needMidCheck = dzEff > 2 * MICRO_RASTER_PX_MM;
            let midCompsCache: SliceComponent[] | null = null;
            const getMidComps = (): SliceComponent[] => {
                if (midCompsCache !== null) return midCompsCache;
                const zMid = 0.5 * (prevSlice!.zMm + zCurr);
                const midSliced = extractMeshContourSlices(mesh, [zMid]);
                if (midSliced.slices.length === 0) {
                    midCompsCache = [];
                } else {
                    midCompsCache = buildSliceComponents(stitchSliceSegments(midSliced.slices[0].segments));
                }
                return midCompsCache;
            };
            const midOk = (pComp: SliceComponent, cComp: SliceComponent): boolean => {
                if (!needMidCheck) return true;
                const midComps = getMidComps();
                if (midComps.length === 0) return false;
                const mx = 0.5 * (pComp.cXy[0] + cComp.cXy[0]);
                const my = 0.5 * (pComp.cXy[1] + cComp.cXy[1]);
                for (const mc of midComps) {
                    if (pointNearSolidComponent(mx, my, mc, 0.35)) return true;
                }
                return false;
            };

            const proxPairs = new Map<string, [number, number]>();
            for (const cIdx of unmatchedC) {
                let best: [number, number, number] | null = null;
                for (const pIdx of unmatchedP) {
                    const pComp = prevSlice.items[pIdx].comp;
                    const cComp = currComps[cIdx];
                    const [obbD, centD] = obbProximity(pComp, cComp, rLink);
                    if (obbD <= rLink && midOk(pComp, cComp)) {
                        const cand: [number, number, number] = [obbD, centD, pIdx];
                        if (!best || cmpProx(cand, best) < 0) best = cand;
                    }
                }
                if (best) proxPairs.set(`${best[2]}:${cIdx}`, [best[2], cIdx]);
            }
            for (const pIdx of unmatchedP) {
                let best: [number, number, number] | null = null;
                for (const cIdx of unmatchedC) {
                    const pComp = prevSlice.items[pIdx].comp;
                    const cComp = currComps[cIdx];
                    const [obbD, centD] = obbProximity(pComp, cComp, rLink);
                    if (obbD <= rLink && midOk(pComp, cComp)) {
                        const cand: [number, number, number] = [obbD, centD, cIdx];
                        if (!best || cmpProx(cand, best) < 0) best = cand;
                    }
                }
                if (best) proxPairs.set(`${pIdx}:${best[2]}`, [pIdx, best[2]]);
            }
            const sortedEdges = [...proxPairs.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
            for (const [pIdx, cIdx] of sortedEdges) {
                if (!outgoing[pIdx].some(([existing]) => existing === cIdx)) {
                    outgoing[pIdx].push([cIdx, 0]);
                }
            }
        }

        // Step 3: Resolve 1 -> k splits per parent.
        const continuingChild = new Int32Array(prevCount);
        continuingChild.fill(-1);
        const cSplitOrigin = new Uint8Array(currCount);

        for (let pIdx = 0; pIdx < prevCount; pIdx++) {
            const edges = outgoing[pIdx];
            if (edges.length === 1) {
                continuingChild[pIdx] = edges[0][0];
            } else if (edges.length >= 2) {
                const parentArea = prevSlice.items[pIdx].comp.areaMm2;
                const ranked = edges
                    .map(([cIdx, ovMm2]) => {
                        const cArea = currComps[cIdx].areaMm2;
                        const score = ovMm2 > 0 ? ovMm2 : cArea;
                        return { cIdx, score, cArea };
                    })
                    .sort((a, b) => b.score - a.score || b.cArea - a.cArea || a.cIdx - b.cIdx);

                const best = ranked[0];
                const second = ranked[1];
                const uniqueBest = (best.score - second.score) > 1e-9 * Math.max(best.score, 1e-12);
                const meetsRatio = best.score >= SPLIT_DOMINANT_RATIO * parentArea;
                if (uniqueBest && meetsRatio) {
                    continuingChild[pIdx] = best.cIdx;
                    for (let k = 1; k < ranked.length; k++) {
                        cSplitOrigin[ranked[k].cIdx] = 1;
                    }
                } else {
                    for (const entry of ranked) {
                        cSplitOrigin[entry.cIdx] = 1;
                    }
                }
            }
        }

        // Step 4: Group continuations by child -> 0->1, 1->1, k->1 / 1->2->1.
        const incomingParents: number[][] = Array.from({ length: currCount }, () => []);
        for (let pIdx = 0; pIdx < prevCount; pIdx++) {
            const cIdx = continuingChild[pIdx];
            if (cIdx >= 0) incomingParents[cIdx].push(pIdx);
        }
        const prevBranchIds = prevSlice.items.map((item) => active[item.branchIdx]?.id ?? '');

        const nextItems: PrevBranchItem[] = new Array(currCount);
        for (let cIdx = 0; cIdx < currCount; cIdx++) {
            const comp = currComps[cIdx];
            const parents = incomingParents[cIdx];
            const sliceRec = toSliceRecord(comp, zCurr);

            let branchIdx: number;
            if (parents.length === 0) {
                if (cSplitOrigin[cIdx]) {
                    let bestScore = -1;
                    let bestArea = -1;
                    let bestP = -1;
                    for (let pIdx = 0; pIdx < prevCount; pIdx++) {
                        const edge = outgoing[pIdx].find(([c]) => c === cIdx);
                        if (!edge) continue;
                        const pArea = prevSlice.items[pIdx].comp.areaMm2;
                        const score = edge[1] > 0 ? edge[1] : pArea;
                        if (
                            bestP < 0
                            || score > bestScore
                            || (score === bestScore && pArea > bestArea)
                        ) {
                            bestScore = score;
                            bestArea = pArea;
                            bestP = pIdx;
                        }
                    }
                    const parentBranchId = bestP >= 0 && prevBranchIds[bestP] ? prevBranchIds[bestP] : undefined;
                    branchIdx = spawnBranch(layer, zCurr, sliceRec, false, true, true, parentBranchId);
                } else {
                    const onPlate = isOnPlate(layer);
                    branchIdx = spawnBranch(layer, zCurr, sliceRec, onPlate, onPlate, false);
                }
            } else if (parents.length === 1) {
                branchIdx = prevSlice.items[parents[0]].branchIdx;
                extendBranch(branchIdx, layer, sliceRec);
            } else {
                // k -> 1 merge: grounded, bulk dominance, axial continuation cost & tie-breakers.
                const envIsBulk = sliceIsBulk(sliceRec.env);
                let domP = parents[0];
                for (let k = 1; k < parents.length; k++) {
                    const candP = parents[k];
                    const ba = active[prevSlice.items[domP].branchIdx]!;
                    const bb = active[prevSlice.items[candP].branchIdx]!;
                    if (compareMergeDominance(bb, ba, sliceRec.env, envIsBulk, zCurr) > 0) {
                        domP = candP;
                    }
                }
                branchIdx = prevSlice.items[domP].branchIdx;
                extendBranch(branchIdx, layer, sliceRec);
                for (const minorP of parents) {
                    if (minorP !== domP) {
                        finalizeBranchIdx(prevSlice.items[minorP].branchIdx, zCurr, true);
                    }
                }
            }

            nextItems[cIdx] = { branchIdx, comp };
        }

        // Step 5: Finalize unmatched / non-continuing parent branches (1->0 / symmetric split end).
        for (let pIdx = 0; pIdx < prevCount; pIdx++) {
            if (continuingChild[pIdx] < 0) {
                finalizeBranchIdx(prevSlice.items[pIdx].branchIdx, prevSlice.zMm, false);
            }
        }

        prevSlice = { layer, zMm: zCurr, items: nextItems };
    }

    if (prevSlice) {
        for (const item of prevSlice.items) {
            finalizeBranchIdx(item.branchIdx, prevSlice.zMm, false);
        }
    }
    for (let slot = 0; slot < active.length; slot++) {
        const b = active[slot];
        if (b) {
            const zLast = b.slices.length > 0 ? b.slices[b.slices.length - 1].env.zMm : b.zBirthMm;
            finalizeBranchIdx(slot, zLast, false);
        }
    }

    const result = finished
        .filter((b) => {
            const arcLen = b.arcLengthMm ?? b.hSpanMm;
            return (b.hSpanMm >= MIN_BRANCH_SPAN_MM && b.volMm3 >= MIN_BRANCH_VOL_MM3)
                || (arcLen >= 3.0
                    && b.thicknessMinorMm >= 0.20
                    && (arcLen / Math.max(1e-3, b.thicknessMinorMm)) >= 6.0
                    && b.volMm3 >= 0.12);
        })
        .sort((a, b) =>
            a.zBirthMm - b.zBirthMm
            || a.cBirthXy[0] - b.cBirthXy[0]
            || a.cBirthXy[1] - b.cBirthXy[1]
            || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
    if (cacheMap) {
        cacheMap.set(cacheKey, cloneSubVolumeBranches(result));
    }
    return result;
}
