import * as THREE from 'three';
import { accelerateGeometry } from '@/utils/bvh';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { footprintX, footprintY, footprintZ } from '@/volumeAnalysis/Islands/voxelFootprint';
import { hasSolidSurfaceBridge } from './coverage';
import type { CandidatePoint } from './types';
import type { AutoSupportSettings, AutoSupportSizingCategory } from './settings';
import { bridgeRadiusForAngleDeg } from './constants';
import {
    contactBreakLoadN,
    DEFAULT_RESIN_TENSILE_STRENGTH_MPA,
    DEFAULT_SUPPORT_BREAK_STRENGTH_MPA,
    peelLiftSpeedFactor,
} from './greenMaterialCalibration';
import { erodeFootprint } from './gridPlacement';
import {
    activeSizingBandForCandidate,
    getActiveHardwareSizingContext,
    resolveEffectiveSizingBoundsForCandidate,
    sizingCategoryForCandidate,
} from './parameterSizing';
import { isSupportBlockedContact } from './supportBlockers';
import { NOMINAL_PEEL_PRESSURE_MPA } from './treeSynthesis';
import { round } from '@/utils/math';

/** Coarse occupancy cell size (mm) for cross-sectional layer IoU clustering. */
const LAYER_IOU_CELL_MM = 2.0;
/** Adjacent layers with IoU >= this and relative area change <= threshold belong to one cluster. */
const LAYER_COHERENCE_IOU_MIN = 0.85;
const LAYER_COHERENCE_AREA_DELTA_MAX = 0.20;
/** Bound the extra Stefan solves spent picking a cluster's peak-load layer. */
const MAX_CLUSTER_LOAD_CANDIDATES = 4;
/** Hard cap on sampled planes when slicing at the print layer height (a 200 mm part at 50 µm). */
const MAX_SAMPLED_PLANES = 1024;
/** Plan cell of the per-layer growth masks (mm); coarser only for very large parts. */
const GROWTH_CELL_MM = 0.5;
const GROWTH_MAX_SIDE = 1024;
/** Added area below this is a layer step on a thin rim, not a new surface. */
const GROWTH_MIN_ADDED_MM2 = 0.1;
/** Most growth layers retained per profile, largest addition first. */
const MAX_GROWTH_LAYERS = 128;
/** Cap on retained added-cell indices across the profile (≈ 8 MB). */
const MAX_GROWTH_CELLS = 2_000_000;
/** Minimum XY spacing (mm) between a traction-added contact and any existing contact (UV-bleed guard). */
const MIN_TRACTION_CONTACT_SPACING_MM = 1.2;
/** Cap on greedy Voronoi deficit insertions per overhang region. */
const MAX_TRACTION_ADDS_PER_REGION = 12;
/** Voxel cell size (mm) matching `voxelFootprint`. */
const FOOTPRINT_VOXEL_MM = 0.25;
/** Characteristic flexible-FEP progressive peel screening length λ_FEP (mm) in (∇² - κ²)p = -1. */
export const STEFAN_FEP_SCREENING_LENGTH_MM = 4.5;
/** Target grid spacing (mm) for the 2D Screened Stefan Poisson solver on representative layers. */
const STEFAN_TARGET_CELL_MM = 0.75;
/** Cap per-axis grid resolution so even large 150 mm parts solve in < 5 ms. */
const STEFAN_MAX_GRID_DIM = 140;
/** Red-Black SOR relaxation factor and sweep count for (∇² - κ²)p = -1. */
const STEFAN_SOR_OMEGA = 1.60;
const STEFAN_SOR_ITERATIONS = 28;

/**
 * 2D Screened Stefan viscous-suction pressure field solved on a representative
 * layer's solid cross-section mask:
 *   (∇² - κ²) p̃(x, y) = -1   in Ω,   p̃ = 0   on ∂Ω,   κ = 1 / λ_FEP.
 *
 * Units of `pressure`: mm² (independent of resin viscosity/lift speed; normalizes
 * cleanly against the analytical mean pressure of a reference single-support disc).
 */
export interface StefanPressureField {
    minX: number;
    minY: number;
    cellMm: number;
    nx: number;
    ny: number;
    /** Row-major (`j * nx + i`) dimensionless Stefan pressure p̃ (mm²); 0 outside Ω. */
    pressure: Float32Array;
    /** Maximum p̃ across the cross-section (mm²). */
    peakPressureMm2: number;
    /** Mean p̃ over solid cells (mm²). */
    meanPressureMm2: number;
    /** Integrated Stefan force ∫_Ω p̃ dA (mm⁴). */
    integratedForceMm4: number;
    /** Solid mask area reconstructed on the solver grid (mm²). */
    maskAreaMm2: number;
    /** Row-major binary mask (`1` = solid cell continuously grounded to the build plate). */
    coreGroundedMask?: Uint8Array;
    /** Row-major 4-connected component label (`1..componentCount`, `0` = air). */
    maskComponentLabels?: Int32Array;
    /** Number of 4-connected solid components in `maskComponentLabels`. */
    componentCount?: number;
}

export interface RepresentativeLayer {
    /** World Z height (mm) of the peak-load layer in this coherent cluster. */
    zMm: number;
    /** Exact cross-sectional area (mm²) at this slice via Green's theorem. */
    areaMm2: number;
    /** Ratio of this cluster's peak area to the preceding cluster's peak area (>1 = sudden expansion). */
    areaJumpRatio: number;
    /** Number of raw sampled slices collapsed into this cluster. */
    clusterSpanCount: number;
    /** Solved 2D Screened Stefan suction field on this representative layer's cross-section. */
    stefanField?: StefanPressureField;
}

export interface RepresentativeLayerProfile {
    layers: RepresentativeLayer[];
    /**
     * Every sampled slice at the requested step (the print profile's layer
     * height when the caller supplies it), for the peel curve and force ladder.
     * `layers` stays the PDE-clustered subset; this is the resolution the user
     * sees and the layer-by-layer areas the curve is built from. Absent on
     * hand-built profiles, which fall back to `layers`.
     */
    samples?: LayerAreaSample[];
    /** Dense (~1 mm) Stefan fields for the cross-section peel cap overlay. */
    overlayLayers?: Array<{ zMm: number; stefanField: StefanPressureField }>;
    /** Layers that added area over the layer below, largest first-capped. */
    growth?: LayerGrowth[];
    /** The plan grid `growth[].addedCells` index into. */
    growthGrid?: LayerGrowthGrid;
    /** Peak cross-sectional area across the entire model (mm²). */
    peakAreaMm2: number;
    /** Total raw Z planes sampled before clustering. */
    sampledPlaneCount: number;
}

/** One sampled plane: the peel curve's own resolution. */
export interface LayerAreaSample {
    zMm: number;
    areaMm2: number;
}

/** Plan grid shared by every growth mask in a profile. */
export interface LayerGrowthGrid {
    minX: number;
    minY: number;
    cellMm: number;
    nx: number;
    ny: number;
}

/**
 * A layer that adds solid area over the one below it: the raw material for
 * consecutive-layer overhang detection. `addedCells` are row-major indices into
 * the profile's `growthGrid` for the cells solid here and not below, so a
 * consumer can ask *where* the new surface is without re-slicing.
 */
export interface LayerGrowth {
    zMm: number;
    /** Green's-theorem area difference from the layer below (mm²). */
    addedAreaMm2: number;
    /** `area[k] / area[k-1]` (1 = no growth). */
    growthRatio: number;
    addedCells: Uint32Array;
}

export interface TractionOptimizationStats {
    representativeLayers: number;
    peakCrossSectionMm2: number;
    added: number;
    pruned: number;
}

export interface TractionOptimizationResult {
    candidates: CandidatePoint[];
    stats: TractionOptimizationStats;
    profile: RepresentativeLayerProfile;
    /** Candidates moved by CVT whose surface positions/normals must be re-snapped. */
    cvtMovedCandidates?: CandidatePoint[];
}

/** Modified Bessel function I_0(x) via power series (machine precision for x <= 10). */
function besselI0(x: number): number {
    const halfXSq = 0.25 * x * x;
    let sum = 1.0;
    let term = 1.0;
    for (let k = 1; k <= 12; k++) {
        term *= halfXSq / (k * k);
        sum += term;
        if (term < 1e-12 * sum) break;
    }
    return sum;
}

/** Modified Bessel function I_1(x) via power series (machine precision for x <= 10). */
function besselI1(x: number): number {
    const halfXSq = 0.25 * x * x;
    let sum = 0.5 * x;
    let term = 0.5 * x;
    for (let k = 1; k <= 12; k++) {
        term *= halfXSq / (k * (k + 1));
        sum += term;
        if (term < 1e-12 * sum) break;
    }
    return sum;
}

/**
 * Exact analytical mean Screened Stefan pressure p̄(R) (mm²) over a circular
 * cross-section of area `areaMm2` under `(∇² - κ²)p̃ = -1, p̃|_∂Ω = 0`:
 *   p̄(R) = (1 / κ²) * (1 - 2 I_1(κR) / (κR I_0(κR))).
 *
 * Approaches exact rigid Stefan `R² / 8` as `κR -> 0` and saturates at `λ_FEP²`
 * as `κR -> ∞`. Used to normalize solved 2D fields into unitless support demand.
 */
export function referenceStefanMeanPressureMm2(
    areaMm2: number,
    screeningLengthMm: number = STEFAN_FEP_SCREENING_LENGTH_MM,
): number {
    const safeArea = Math.max(0.5, areaMm2);
    const R = Math.sqrt(safeArea / Math.PI);
    const kappa = 1 / Math.max(0.5, screeningLengthMm);
    const kR = kappa * R;
    if (kR < 1e-3) return (R * R) / 8;
    const ratio = (2 * besselI1(kR)) / (kR * besselI0(kR));
    return Math.max(1e-4, (1 - ratio) / (kappa * kappa));
}

/**
 * Scanline-fill closed 2D slice segments `[px, py, qx, qy, ...]` onto a padded
 * solid mask and solve `(∇² - κ²)p̃ = -1` via Red-Black SOR.
 */
export function solveStefanFieldFromSegments(
    segments: readonly number[],
    screeningLengthMm: number = STEFAN_FEP_SCREENING_LENGTH_MM,
): StefanPressureField | undefined {
    const segCount = Math.floor(segments.length / 4);
    if (segCount < 3) return undefined;

    let rawMinX = Infinity, rawMaxX = -Infinity;
    let rawMinY = Infinity, rawMaxY = -Infinity;
    for (let s = 0; s < segCount; s++) {
        const px = segments[s * 4];
        const py = segments[s * 4 + 1];
        const qx = segments[s * 4 + 2];
        const qy = segments[s * 4 + 3];
        if (px < rawMinX) rawMinX = px;
        if (px > rawMaxX) rawMaxX = px;
        if (qx < rawMinX) rawMinX = qx;
        if (qx > rawMaxX) rawMaxX = qx;
        if (py < rawMinY) rawMinY = py;
        if (py > rawMaxY) rawMaxY = py;
        if (qy < rawMinY) rawMinY = qy;
        if (qy > rawMaxY) rawMaxY = qy;
    }

    const spanX = rawMaxX - rawMinX;
    const spanY = rawMaxY - rawMinY;
    if (!Number.isFinite(spanX) || !Number.isFinite(spanY) || (spanX < 0.05 && spanY < 0.05)) {
        return undefined;
    }

    const cellMm = Math.max(STEFAN_TARGET_CELL_MM, Math.max(spanX, spanY) / (STEFAN_MAX_GRID_DIM - 4));
    // Pad by 2 cells on all sides so boundary Dirichlet condition p = 0 holds automatically.
    const minX = rawMinX - 2 * cellMm;
    const minY = rawMinY - 2 * cellMm;
    const nx = Math.min(STEFAN_MAX_GRID_DIM, Math.max(5, Math.ceil(spanX / cellMm) + 4));
    const ny = Math.min(STEFAN_MAX_GRID_DIM, Math.max(5, Math.ceil(spanY / cellMm) + 4));
    const total = nx * ny;
    const solid = new Uint8Array(total);

    // Segment-first row-bucketed half-open scanline polygon fill.
    const rowCrossings: number[][] = Array.from({ length: ny }, () => []);
    for (let s = 0; s < segCount; s++) {
        const y0 = segments[s * 4 + 1];
        const y1 = segments[s * 4 + 3];
        if (y0 === y1) continue;
        const x0 = segments[s * 4];
        const x1 = segments[s * 4 + 2];
        const yLo = y0 < y1 ? y0 : y1;
        const yHi = y0 < y1 ? y1 : y0;
        const jStart = Math.max(1, Math.floor((yLo - minY) / cellMm - 0.5) - 1);
        const jEnd = Math.min(ny - 2, Math.ceil((yHi - minY) / cellMm - 0.5) + 1);
        const slope = (x1 - x0) / (y1 - y0);
        for (let j = jStart; j <= jEnd; j++) {
            const y = minY + (j + 0.5) * cellMm;
            if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
                rowCrossings[j].push(x0 + (y - y0) * slope);
            }
        }
    }
    for (let j = 1; j < ny - 1; j++) {
        const crossings = rowCrossings[j];
        if (crossings.length < 2) continue;
        if (crossings.length === 2) {
            if (crossings[0] > crossings[1]) {
                const tmp = crossings[0];
                crossings[0] = crossings[1];
                crossings[1] = tmp;
            }
        } else {
            crossings.sort((a, b) => a - b);
        }
        const rowOffset = j * nx;
        for (let c = 0; c + 1 < crossings.length; c += 2) {
            const xStart = crossings[c];
            const xEnd = crossings[c + 1];
            const i0 = Math.max(1, Math.floor((xStart - minX) / cellMm));
            const i1 = Math.min(nx - 2, Math.floor((xEnd - minX) / cellMm));
            for (let i = i0; i <= i1; i++) {
                solid[rowOffset + i] = 1;
            }
        }
    }

    // Collect interior solid indices once so Red-Black SOR touches only solid cells.
    const halfCap = (total >> 1) + 2;
    const redIdx = new Int32Array(halfCap);
    let redLen = 0;
    const blackIdx = new Int32Array(halfCap);
    let blackLen = 0;
    for (let j = 1; j < ny - 1; j++) {
        const rowOffset = j * nx;
        for (let i = 1; i < nx - 1; i++) {
            const idx = rowOffset + i;
            if (!solid[idx]) continue;
            if (((i + j) & 1) === 0) redIdx[redLen++] = idx;
            else blackIdx[blackLen++] = idx;
        }
    }
    const solidCount = redLen + blackLen;
    if (solidCount === 0) return undefined;

    const pressure = new Float32Array(total);
    const h2 = cellMm * cellMm;
    const kappa = 1 / Math.max(0.5, screeningLengthMm);
    const invDiag = 1 / (4 + kappa * kappa * h2);
    const omega = STEFAN_SOR_OMEGA;
    const oneMinusOmega = 1 - omega;

    for (let iter = 0; iter < STEFAN_SOR_ITERATIONS; iter++) {
        for (let r = 0; r < redLen; r++) {
            const idx = redIdx[r];
            const gs = (pressure[idx - 1] + pressure[idx + 1] + pressure[idx - nx] + pressure[idx + nx] + h2) * invDiag;
            pressure[idx] = oneMinusOmega * pressure[idx] + omega * gs;
        }
        for (let b = 0; b < blackLen; b++) {
            const idx = blackIdx[b];
            const gs = (pressure[idx - 1] + pressure[idx + 1] + pressure[idx - nx] + pressure[idx + nx] + h2) * invDiag;
            pressure[idx] = oneMinusOmega * pressure[idx] + omega * gs;
        }
    }

    let sumP = 0;
    let peakP = 0;
    for (let r = 0; r < redLen; r++) {
        const p = pressure[redIdx[r]];
        sumP += p;
        if (p > peakP) peakP = p;
    }
    for (let b = 0; b < blackLen; b++) {
        const p = pressure[blackIdx[b]];
        sumP += p;
        if (p > peakP) peakP = p;
    }

    const maskAreaMm2 = solidCount * h2;
    return {
        minX,
        minY,
        cellMm,
        nx,
        ny,
        pressure,
        peakPressureMm2: peakP,
        meanPressureMm2: sumP / solidCount,
        integratedForceMm4: sumP * h2,
        maskAreaMm2,
    };
}

/** Sample solved Screened Stefan pressure p̃ (mm²) at world `(x, y)` (weighted 3×3 rim fallback). */
export function sampleStefanPressure(field: StefanPressureField, x: number, y: number): number {
    const fi = (x - field.minX) / field.cellMm - 0.5;
    const fj = (y - field.minY) / field.cellMm - 0.5;
    if (fi < -1.0 || fi > field.nx || fj < -1.0 || fj > field.ny) return 0;
    const i = Math.round(fi);
    const j = Math.round(fj);
    if (i >= 0 && i < field.nx && j >= 0 && j < field.ny) {
        const direct = field.pressure[j * field.nx + i];
        if (direct > 0) return direct;
    }
    // Surface overhang contacts can sit up to half a cell outside the rasterized
    // solid boundary (including tight-bbox rims i = -1 / nx); weight the 3×3
    // neighborhood by Euclidean distance and guard against bleeding across air holes.
    const maxRimDistMm = 0.85 * field.cellMm;
    const invFalloffMm = 1 / (1.5 * field.cellMm);
    let best = 0;
    for (let dj = -1; dj <= 1; dj++) {
        const jj = j + dj;
        if (jj < 0 || jj >= field.ny) continue;
        const dyMm = (fj - jj) * field.cellMm;
        const row = jj * field.nx;
        for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            if (ii < 0 || ii >= field.nx) continue;
            const p = field.pressure[row + ii];
            if (p <= 0) continue;
            const dxMm = (fi - ii) * field.cellMm;
            const dEuclid = Math.hypot(dxMm, dyMm);
            if (dEuclid > maxRimDistMm) continue;
            const weighted = p * Math.max(0, 1 - dEuclid * invFalloffMm);
            if (weighted > best) best = weighted;
        }
    }
    return best;
}

/** Label 4-connected solid components (`pressure > 0`) on a Stefan pressure field. */
export function labelStefanComponents(field: StefanPressureField): { labels: Int32Array; count: number } {
    if (field.maskComponentLabels && field.componentCount !== undefined) {
        return { labels: field.maskComponentLabels, count: field.componentCount };
    }
    const { nx, ny, pressure } = field;
    const total = nx * ny;
    const labels = new Int32Array(total);
    const queue = new Int32Array(total);
    let count = 0;

    for (let idx = 0; idx < total; idx++) {
        if (pressure[idx] <= 0 || labels[idx] !== 0) continue;
        count++;
        labels[idx] = count;
        let head = 0;
        let tail = 0;
        queue[tail++] = idx;
        while (head < tail) {
            const cur = queue[head++];
            const ci = cur % nx;
            const cj = (cur - ci) / nx;
            if (ci > 0) {
                const nIdx = cur - 1;
                if (pressure[nIdx] > 0 && labels[nIdx] === 0) {
                    labels[nIdx] = count;
                    queue[tail++] = nIdx;
                }
            }
            if (ci + 1 < nx) {
                const nIdx = cur + 1;
                if (pressure[nIdx] > 0 && labels[nIdx] === 0) {
                    labels[nIdx] = count;
                    queue[tail++] = nIdx;
                }
            }
            if (cj > 0) {
                const nIdx = cur - nx;
                if (pressure[nIdx] > 0 && labels[nIdx] === 0) {
                    labels[nIdx] = count;
                    queue[tail++] = nIdx;
                }
            }
            if (cj + 1 < ny) {
                const nIdx = cur + nx;
                if (pressure[nIdx] > 0 && labels[nIdx] === 0) {
                    labels[nIdx] = count;
                    queue[tail++] = nIdx;
                }
            }
        }
    }

    field.maskComponentLabels = labels;
    field.componentCount = count;
    return { labels, count };
}

function propagateGroundedMask(
    prevField: StefanPressureField,
    prevMask: Uint8Array,
    currField: StefanPressureField,
    dilateMm = 0.45,
): Uint8Array {
    const currMask = new Uint8Array(currField.nx * currField.ny);
    const reachMm = dilateMm + 0.5 * prevField.cellMm;
    const reachSq = reachMm * reachMm;
    for (let j = 0; j < currField.ny; j++) {
        const y = currField.minY + (j + 0.5) * currField.cellMm;
        const pj0 = Math.max(0, Math.floor((y - reachMm - prevField.minY) / prevField.cellMm));
        const pj1 = Math.min(prevField.ny - 1, Math.floor((y + reachMm - prevField.minY) / prevField.cellMm));
        if (pj0 > pj1) continue;
        const rowOffset = j * currField.nx;
        for (let i = 0; i < currField.nx; i++) {
            const idx = rowOffset + i;
            if (currField.pressure[idx] <= 0) continue;
            const x = currField.minX + (i + 0.5) * currField.cellMm;
            const pi0 = Math.max(0, Math.floor((x - reachMm - prevField.minX) / prevField.cellMm));
            const pi1 = Math.min(prevField.nx - 1, Math.floor((x + reachMm - prevField.minX) / prevField.cellMm));
            if (pi0 > pi1) continue;
            let hit = false;
            for (let pj = pj0; pj <= pj1 && !hit; pj++) {
                const py = prevField.minY + (pj + 0.5) * prevField.cellMm;
                const dy = y - py;
                const dySq = dy * dy;
                if (dySq > reachSq) continue;
                const pRow = pj * prevField.nx;
                for (let pi = pi0; pi <= pi1; pi++) {
                    if (prevMask[pRow + pi] === 0) continue;
                    const px = prevField.minX + (pi + 0.5) * prevField.cellMm;
                    const dx = x - px;
                    if (dx * dx + dySq <= reachSq) {
                        hit = true;
                        break;
                    }
                }
            }
            if (hit) currMask[idx] = 1;
        }
    }
    return currMask;
}

function packCell(cx: number, cy: number): number {
    return (cx + 32768) * 65536 + (cy + 32768);
}

function setIoU(a: ReadonlySet<number>, b: ReadonlySet<number>): number {
    if (a.size === 0 && b.size === 0) return 1;
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    for (const k of small) {
        if (large.has(k)) inter++;
    }
    const union = a.size + b.size - inter;
    return union > 0 ? inter / union : 1;
}

/**
 * Rasterize one plane's closed contour segments into a plan occupancy mask by
 * the even-odd rule. Segments are the same directed p→q pairs the area integral
 * uses; only their geometry matters here.
 */
function fillPlaneMask(segments: readonly number[], grid: LayerGrowthGrid): Uint8Array {
    const mask = new Uint8Array(grid.nx * grid.ny);
    const crossings: number[][] = Array.from({ length: grid.ny }, () => []);
    for (let s = 0; s + 3 < segments.length; s += 4) {
        const px = segments[s];
        const py = segments[s + 1];
        const qx = segments[s + 2];
        const qy = segments[s + 3];
        if (py === qy) continue;
        const yLo = Math.min(py, qy);
        const yHi = Math.max(py, qy);
        const jStart = Math.max(0, Math.ceil((yLo - grid.minY) / grid.cellMm - 0.5));
        const jEnd = Math.min(grid.ny - 1, Math.floor((yHi - grid.minY) / grid.cellMm - 0.5));
        for (let j = jStart; j <= jEnd; j++) {
            const y = grid.minY + (j + 0.5) * grid.cellMm;
            crossings[j].push(px + ((qx - px) * (y - py)) / (qy - py));
        }
    }
    for (let j = 0; j < grid.ny; j++) {
        const xs = crossings[j];
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        for (let i = 0; i + 1 < xs.length; i += 2) {
            const iStart = Math.max(0, Math.ceil((xs[i] - grid.minX) / grid.cellMm - 0.5));
            const iEnd = Math.min(grid.nx - 1, Math.floor((xs[i + 1] - grid.minX) / grid.cellMm - 0.5));
            const row = j * grid.nx;
            for (let ix = iStart; ix <= iEnd; ix++) mask[row + ix] = 1;
        }
    }
    return mask;
}

/**
 * Consecutive-layer growth: every plane that added area over the one below,
 * with the added cells retained. Capped by count and total cells, largest
 * addition first, then returned in Z order for deterministic consumers.
 */
function buildLayerGrowth(
    planeZ: Float64Array,
    areas: Float64Array,
    sliceSegments: readonly number[][],
    bounds: { minX: number; minY: number; maxX: number; maxY: number },
): { growth: LayerGrowth[]; grid: LayerGrowthGrid } {
    const spanX = Math.max(1e-3, bounds.maxX - bounds.minX);
    const spanY = Math.max(1e-3, bounds.maxY - bounds.minY);
    const cellMm = Math.max(GROWTH_CELL_MM, Math.max(spanX, spanY) / GROWTH_MAX_SIDE);
    const grid: LayerGrowthGrid = {
        minX: bounds.minX,
        minY: bounds.minY,
        cellMm,
        nx: Math.floor(spanX / cellMm) + 1,
        ny: Math.floor(spanY / cellMm) + 1,
    };

    const candidates: Array<{ index: number; previousIndex: number; addedMm2: number; ratio: number }> = [];
    for (let k = 1; k < planeZ.length; k++) {
        // A plane exactly at a feature boundary can cut no triangles and read as
        // zero area; measure against the last plane that actually had material
        // below instead of treating the gap as a birth.
        let previousIndex = k - 1;
        while (previousIndex >= 0 && areas[previousIndex] <= 0.05) previousIndex--;
        if (previousIndex < 0) continue;
        const addedMm2 = areas[k] - areas[previousIndex];
        if (addedMm2 < GROWTH_MIN_ADDED_MM2) continue;
        candidates.push({
            index: k,
            previousIndex,
            addedMm2,
            ratio: areas[previousIndex] > 0.5 ? areas[k] / areas[previousIndex] : 1,
        });
    }
    candidates.sort((a, b) => b.addedMm2 - a.addedMm2 || a.index - b.index);

    const growth: LayerGrowth[] = [];
    let cellBudget = MAX_GROWTH_CELLS;
    for (const candidate of candidates) {
        if (growth.length >= MAX_GROWTH_LAYERS || cellBudget <= 0) break;
        const current = fillPlaneMask(sliceSegments[candidate.index], grid);
        const previous = fillPlaneMask(sliceSegments[candidate.previousIndex], grid);
        const addedCells: number[] = [];
        for (let i = 0; i < current.length; i++) {
            if (current[i] === 1 && previous[i] === 0) addedCells.push(i);
        }
        if (addedCells.length === 0) continue;
        cellBudget -= addedCells.length;
        growth.push({
            zMm: planeZ[candidate.index],
            addedAreaMm2: candidate.addedMm2,
            growthRatio: candidate.ratio,
            addedCells: Uint32Array.from(addedCells),
        });
    }
    growth.sort((a, b) => a.zMm - b.zMm);
    return { growth, grid };
}

export interface WorldMeshBounds {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
}

export interface MeshContourSlice {
    zMm: number;
    segments: number[];
}

export interface MeshContourSlicesResult {
    bounds: WorldMeshBounds;
    slices: MeshContourSlice[];
}

interface WorldMeshTriangles {
    wx: Float32Array | Float64Array;
    wy: Float32Array | Float64Array;
    wz: Float32Array | Float64Array;
    vCount: number;
    index: THREE.BufferAttribute | null;
    triCount: number;
    bounds: WorldMeshBounds;
}

interface WorldMeshTrianglesCacheEntry {
    elements: Float64Array;
    version: number;
    result: WorldMeshTriangles;
}

const _worldMeshTrianglesCache = new WeakMap<
    THREE.BufferGeometry,
    { f32?: WorldMeshTrianglesCacheEntry; f64?: WorldMeshTrianglesCacheEntry }
>();

function transformWorldMeshTriangles(
    mesh: THREE.Mesh | undefined | null,
    highPrecision: boolean,
): WorldMeshTriangles | null {
    if (!mesh || !mesh.geometry) return null;
    const posAttr = mesh.geometry.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return null;

    mesh.updateMatrixWorld(true);
    const m = mesh.matrixWorld.elements;
    const posVersion = 'version' in posAttr ? posAttr.version : 0;
    const slotKey = highPrecision ? 'f64' : 'f32';
    const pair = _worldMeshTrianglesCache.get(mesh.geometry);
    const cached = pair?.[slotKey];
    if (
        cached
        && cached.version === posVersion
        && cached.elements.length === m.length
    ) {
        let same = true;
        for (let i = 0; i < 16; i++) {
            if (cached.elements[i] !== m[i]) {
                same = false;
                break;
            }
        }
        if (same) return cached.result;
    }
    const m0 = m[0], m1 = m[1], m2 = m[2];
    const m4 = m[4], m5 = m[5], m6 = m[6];
    const m8 = m[8], m9 = m[9], m10 = m[10];
    const m12 = m[12], m13 = m[13], m14 = m[14];

    const vCount = posAttr.count;
    const wx = highPrecision ? new Float64Array(vCount) : new Float32Array(vCount);
    const wy = highPrecision ? new Float64Array(vCount) : new Float32Array(vCount);
    const wz = highPrecision ? new Float64Array(vCount) : new Float32Array(vCount);

    let minZ = Infinity;
    let maxZ = -Infinity;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < vCount; i++) {
        const lx = posAttr.getX(i);
        const ly = posAttr.getY(i);
        const lz = posAttr.getZ(i);
        const x = m0 * lx + m4 * ly + m8 * lz + m12;
        const y = m1 * lx + m5 * ly + m9 * lz + m13;
        wx[i] = x;
        wy[i] = y;
        const z = m2 * lx + m6 * ly + m10 * lz + m14;
        wz[i] = z;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
    }

    const index = mesh.geometry.getIndex();
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(vCount / 3);
    const result: WorldMeshTriangles = {
        wx,
        wy,
        wz,
        vCount,
        index,
        triCount,
        bounds: { minX, maxX, minY, maxY, minZ, maxZ },
    };
    const entry: WorldMeshTrianglesCacheEntry = {
        elements: Float64Array.from(m),
        version: posVersion,
        result,
    };
    const nextPair = pair ?? {};
    nextPair[slotKey] = entry;
    _worldMeshTrianglesCache.set(mesh.geometry, nextPair);
    return result;
}

export type UniformPlaneSchedule =
    | { baseZMm: number; stepMm: number }
    | { zStart: number; zEnd: number; invStep: number };

export function sliceWorldMeshAtPlanes(
    world: WorldMeshTriangles,
    planeZ: ArrayLike<number>,
    uniformSchedule?: UniformPlaneSchedule,
): number[][] {
    const planeCount = planeZ.length;
    const sliceSegments: number[][] = new Array(planeCount);
    for (let k = 0; k < planeCount; k++) {
        sliceSegments[k] = [];
    }
    if (planeCount === 0 || world.triCount <= 0) return sliceSegments;

    const { wx, wy, wz, index, triCount } = world;
    const zFirst = planeZ[0];
    const zLast = planeZ[planeCount - 1];
    const uBaseZ = uniformSchedule !== undefined
        ? ('baseZMm' in uniformSchedule ? uniformSchedule.baseZMm : uniformSchedule.zStart)
        : 0;
    const uInvStep = uniformSchedule !== undefined
        ? ('baseZMm' in uniformSchedule
            ? (uniformSchedule.stepMm > 1e-9 ? 1 / uniformSchedule.stepMm : 0)
            : uniformSchedule.invStep)
        : 0;
    const useUniform = uniformSchedule !== undefined && uInvStep > 0;

    for (let t = 0; t < triCount; t++) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

        const z0 = wz[i0], z1 = wz[i1], z2 = wz[i2];
        const triMinZ = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
        const triMaxZ = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);

        if (triMaxZ < zFirst || triMinZ >= zLast) continue;

        let kStart: number;
        let kEnd: number;
        if (useUniform) {
            kStart = Math.max(0, Math.min(planeCount, Math.floor((triMinZ - uBaseZ) * uInvStep) + 1));
            while (kStart > 0 && planeZ[kStart - 1] > triMinZ) kStart--;
            while (kStart < planeCount && planeZ[kStart] <= triMinZ) kStart++;
            kEnd = Math.max(-1, Math.min(planeCount - 1, Math.floor((triMaxZ - uBaseZ) * uInvStep)));
            while (kEnd + 1 < planeCount && planeZ[kEnd + 1] <= triMaxZ) kEnd++;
            while (kEnd >= 0 && planeZ[kEnd] > triMaxZ) kEnd--;
        } else {
            let lo = 0;
            let hi = planeCount;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (planeZ[mid] <= triMinZ) lo = mid + 1;
                else hi = mid;
            }
            kStart = lo;
            lo = kStart;
            hi = planeCount;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (planeZ[mid] <= triMaxZ) lo = mid + 1;
                else hi = mid;
            }
            kEnd = lo - 1;
        }
        if (kStart > kEnd) continue;

        const x0 = wx[i0], y0 = wy[i0];
        const x1 = wx[i1], y1 = wy[i1];
        const x2 = wx[i2], y2 = wy[i2];

        // World-space triangle normal XY (outward direction for Green's theorem orientation).
        const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
        const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        if (nx * nx + ny * ny < 1e-12) continue;

        for (let k = kStart; k <= kEnd; k++) {
            const z = planeZ[k];
            // Half-open straddle test (min < z <= max) guarantees each vertex is
            // cleanly on one side, producing 0 or 2 intersection points per triangle.
            const a0 = z0 >= z;
            const a1 = z1 >= z;
            const a2 = z2 >= z;
            if (a0 === a1 && a1 === a2) continue;

            let px = 0, py = 0, qx = 0, qy = 0;
            let count = 0;
            if (a0 !== a1) {
                const u = (z - z0) / (z1 - z0);
                px = x0 + (x1 - x0) * u;
                py = y0 + (y1 - y0) * u;
                count++;
            }
            if (a1 !== a2) {
                const u = (z - z1) / (z2 - z1);
                const ix = x1 + (x2 - x1) * u;
                const iy = y1 + (y2 - y1) * u;
                if (count === 0) { px = ix; py = iy; } else { qx = ix; qy = iy; }
                count++;
            }
            if (a2 !== a0 && count < 2) {
                const u = (z - z2) / (z0 - z2);
                qx = x2 + (x0 - x2) * u;
                qy = y2 + (y0 - y2) * u;
                count++;
            }
            if (count !== 2) continue;

            // Orient segment p -> q so right-hand normal (qy-py, -(qx-px)) aligns with (nx, ny).
            const crossAlign = (qy - py) * nx - (qx - px) * ny;
            if (crossAlign < 0) {
                const tx = px, ty = py;
                px = qx; py = qy;
                qx = tx; qy = ty;
            }

            sliceSegments[k].push(px, py, qx, qy);
        }
    }

    return sliceSegments;
}

export type MeshContourPlanePlan =
    | ArrayLike<number>
    | { planes: ArrayLike<number>; uniformSchedule?: UniformPlaneSchedule };

/**
 * Extract outward-oriented 2D triangle-plane intersection segments `[px, py, qx, qy, ...]`
 * across arbitrary monotonically non-decreasing world Z planes in one pass over the mesh.
 */
export function extractMeshContourSlices(
    mesh: THREE.Mesh | undefined | null,
    planeZOrResolver: MeshContourPlanePlan | ((bounds: WorldMeshBounds) => MeshContourPlanePlan),
): MeshContourSlicesResult {
    const world = transformWorldMeshTriangles(mesh, true);
    if (!world) {
        return {
            bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
            slices: [],
        };
    }
    const resolved = typeof planeZOrResolver === 'function'
        ? planeZOrResolver(world.bounds)
        : planeZOrResolver;
    const planeZ = 'planes' in resolved ? resolved.planes : resolved;
    const uniformSchedule = 'planes' in resolved ? resolved.uniformSchedule : undefined;
    const rawSegments = sliceWorldMeshAtPlanes(world, planeZ, uniformSchedule);
    const slices: MeshContourSlice[] = new Array(planeZ.length);
    for (let k = 0; k < planeZ.length; k++) {
        slices[k] = { zMm: planeZ[k], segments: rawSegments[k] };
    }
    return { bounds: world.bounds, slices };
}

/**
 * Fast single-pass representative-layer slicer (Cao et al. 2025, Algorithm 1).
 *
 * Samples horizontal planes through the world-frame mesh — at the print
 * profile's layer height when `options.layerHeightMm` is given, otherwise one
 * plane per millimetre (24–72 planes) — computes exact closed cross-section
 * area per slice via Green's theorem on triangle-plane intersections, and
 * clusters consecutive coherent slices by coarse 2D IoU and relative area
 * delta. Emits the peak-load representative layer per cluster for the Stefan
 * PDE solve, plus every sampled plane as `samples` for the per-layer curve.
 */
/**
 * Detect whether `cavityMesh` is already baked into `mesh` (e.g. a hollowed
 * single-mesh geometry where inner CW wall triangles were merged into `mesh`,
 * while the UI still passes `cavityMesh` alongside it).
 *
 * Samples up to 24 evenly-spaced vertices of `cavityMesh` and checks whether
 * at least half lie within `0.15 mm` of `mesh`'s surface. On a baked hollow
 * ~100% of cavity vertices sit on the inner wall (distance ~0); on an unbaked
 * solid outer shell 0% do (separated by at least one wall thickness `>= 0.2 mm`).
 */
export function isCavityBakedInMesh(
    mesh: THREE.Mesh | undefined | null,
    cavityMesh: THREE.Mesh | undefined | null,
): boolean {
    if (!mesh || !cavityMesh || !mesh.geometry || !cavityMesh.geometry) return false;
    const cavPos = cavityMesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!cavPos || cavPos.count === 0) return false;
    const geomWithBvh = mesh.geometry as THREE.BufferGeometry & {
        boundsTree?: {
            closestPointToPoint: (
                point: THREE.Vector3,
                target: { point: THREE.Vector3; distance: number; faceIndex: number },
            ) => { point: THREE.Vector3; distance: number; faceIndex: number } | null;
        };
    };
    if (!geomWithBvh.boundsTree) {
        accelerateGeometry(mesh.geometry);
    }
    const bvh = geomWithBvh.boundsTree;
    if (!bvh) return false;

    mesh.updateMatrixWorld(true);
    cavityMesh.updateMatrixWorld(true);
    const invMeshMatrix = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
    const worldPt = new THREE.Vector3();
    const localPt = new THREE.Vector3();
    const worldHit = new THREE.Vector3();
    const target = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };

    const sampleCount = Math.min(24, cavPos.count);
    const step = Math.max(1, Math.floor(cavPos.count / sampleCount));
    let tested = 0;
    let onSurface = 0;
    const ON_SURFACE_MM = 0.15;

    for (let i = 0; i < cavPos.count && tested < sampleCount; i += step) {
        worldPt.set(cavPos.getX(i), cavPos.getY(i), cavPos.getZ(i)).applyMatrix4(cavityMesh.matrixWorld);
        localPt.copy(worldPt).applyMatrix4(invMeshMatrix);
        const hit = bvh.closestPointToPoint(localPt, target);
        tested++;
        if (hit) {
            worldHit.copy(hit.point).applyMatrix4(mesh.matrixWorld);
            if (worldHit.distanceTo(worldPt) <= ON_SURFACE_MM) {
                onSurface++;
            }
        }
    }
    return tested > 0 && onSurface * 2 >= tested;
}

export function extractRepresentativeLayers(
    mesh: THREE.Mesh | undefined | null,
    planeCountOverride?: number,
    options?: { layerHeightMm?: number; cavityMesh?: THREE.Mesh; includeGrowth?: boolean },
): RepresentativeLayerProfile {
    const world = transformWorldMeshTriangles(mesh, false);
    if (!world) {
        return { layers: [], peakAreaMm2: 0, sampledPlaneCount: 0 };
    }
    const unbakedCavityWorld = options?.cavityMesh && !isCavityBakedInMesh(mesh, options.cavityMesh)
        ? transformWorldMeshTriangles(options.cavityMesh, false)
        : null;

    const { minX, maxX, minY, maxY, minZ, maxZ } = world.bounds;
    const spanZ = maxZ - minZ;
    if (!Number.isFinite(spanZ) || spanZ < 0.5) {
        return { layers: [], peakAreaMm2: 0, sampledPlaneCount: 0 };
    }

    const layerHeightMm = options?.layerHeightMm && options.layerHeightMm > 0 ? options.layerHeightMm : null;
    const planeCount = planeCountOverride !== undefined
        ? Math.max(4, Math.min(128, Math.round(planeCountOverride)))
        : layerHeightMm !== null
            ? Math.max(2, Math.min(MAX_SAMPLED_PLANES, Math.round(spanZ / layerHeightMm)))
            : Math.max(24, Math.min(72, Math.round(spanZ / 1.0)));

    const zStart = minZ + Math.min(0.25, spanZ * 0.05);
    const zEnd = maxZ - Math.min(0.25, spanZ * 0.05);
    const zStep = planeCount > 1 ? (zEnd - zStart) / (planeCount - 1) : 1;
    const invStep = zStep > 1e-6 ? 1 / zStep : 0;

    const planeZ = new Float64Array(planeCount);
    const signedArea2 = new Float64Array(planeCount);
    const layerIoU = new Float64Array(planeCount);
    for (let k = 0; k < planeCount; k++) {
        planeZ[k] = zStart + k * zStep;
    }

    const sliceSegments = sliceWorldMeshAtPlanes(world, planeZ, { zStart, zEnd, invStep });
    if (unbakedCavityWorld) {
        const cavSegments = sliceWorldMeshAtPlanes(unbakedCavityWorld, planeZ, { zStart, zEnd, invStep });
        let outerAreaSum = 0;
        let cavAreaSum = 0;
        for (let k = 0; k < planeCount; k++) {
            const os = sliceSegments[k];
            for (let s = 0; s + 3 < os.length; s += 4) {
                outerAreaSum += os[s] * os[s + 3] - os[s + 2] * os[s + 1];
            }
            const cs = cavSegments[k];
            for (let s = 0; s + 3 < cs.length; s += 4) {
                cavAreaSum += cs[s] * cs[s + 3] - cs[s + 2] * cs[s + 1];
            }
        }
        // Invert cavity segments whenever they share winding sign with the outer shell
        // so Green's theorem subtracts the cavity area and even-odd scanline leaves the void empty.
        const invertCavity = (outerAreaSum >= 0 && cavAreaSum >= 0) || (outerAreaSum < 0 && cavAreaSum < 0);
        for (let k = 0; k < planeCount; k++) {
            const cs = cavSegments[k];
            if (cs.length === 0) continue;
            const dst = sliceSegments[k];
            if (invertCavity) {
                for (let s = 0; s + 3 < cs.length; s += 4) {
                    dst.push(cs[s + 2], cs[s + 3], cs[s], cs[s + 1]);
                }
            } else {
                for (let s = 0; s < cs.length; s++) dst.push(cs[s]);
            }
        }
    }
    const iouMinX = unbakedCavityWorld ? Math.min(minX, unbakedCavityWorld.bounds.minX) : minX;
    const iouMaxX = unbakedCavityWorld ? Math.max(maxX, unbakedCavityWorld.bounds.maxX) : maxX;
    const iouMinY = unbakedCavityWorld ? Math.min(minY, unbakedCavityWorld.bounds.minY) : minY;
    const iouMaxY = unbakedCavityWorld ? Math.max(maxY, unbakedCavityWorld.bounds.maxY) : maxY;
    const gridMinIx = Math.floor(iouMinX / LAYER_IOU_CELL_MM) - 1;
    const gridMaxIx = Math.ceil(iouMaxX / LAYER_IOU_CELL_MM) + 1;
    const gridMinIy = Math.floor(iouMinY / LAYER_IOU_CELL_MM) - 1;
    const gridMaxIy = Math.ceil(iouMaxY / LAYER_IOU_CELL_MM) + 1;
    const gridW = gridMaxIx - gridMinIx + 1;
    const gridH = gridMaxIy - gridMinIy + 1;

    if (gridW > 0 && gridH > 0 && gridW * gridH <= 2_000_000) {
        // Generation-stamped grid avoids allocating one Set per sampled plane.
        const stamp = new Int32Array(gridW * gridH);
        let prevCount = 0;
        for (let k = 0; k < planeCount; k++) {
            const segs = sliceSegments[k];
            const curStamp = k + 1;
            const prevStamp = k;
            let curCount = 0;
            let interCount = 0;
            let area2 = 0;
            for (let s = 0; s + 3 < segs.length; s += 4) {
                const px = segs[s];
                const py = segs[s + 1];
                const qx = segs[s + 2];
                const qy = segs[s + 3];
                area2 += px * qy - qx * py;
                const segLen = Math.hypot(qx - px, qy - py);
                const steps = Math.max(1, Math.ceil(segLen / LAYER_IOU_CELL_MM));
                for (let step = 0; step <= steps; step++) {
                    const f = step / steps;
                    const ix = Math.round((px + (qx - px) * f) / LAYER_IOU_CELL_MM) - gridMinIx;
                    const iy = Math.round((py + (qy - py) * f) / LAYER_IOU_CELL_MM) - gridMinIy;
                    if (ix >= 0 && ix < gridW && iy >= 0 && iy < gridH) {
                        const idx = iy * gridW + ix;
                        const prev = stamp[idx];
                        if (prev !== curStamp) {
                            if (k > 0 && prev === prevStamp) interCount++;
                            stamp[idx] = curStamp;
                            curCount++;
                        }
                    }
                }
            }
            signedArea2[k] = area2;
            if (k > 0) {
                const union = prevCount + curCount - interCount;
                layerIoU[k] = union === 0 ? 1 : interCount / union;
            }
            prevCount = curCount;
        }
    } else {
        let prevOcc: Set<number> | null = null;
        for (let k = 0; k < planeCount; k++) {
            const segs = sliceSegments[k];
            const occ = new Set<number>();
            let area2 = 0;
            for (let s = 0; s + 3 < segs.length; s += 4) {
                const px = segs[s];
                const py = segs[s + 1];
                const qx = segs[s + 2];
                const qy = segs[s + 3];
                area2 += px * qy - qx * py;
                const segLen = Math.hypot(qx - px, qy - py);
                const steps = Math.max(1, Math.ceil(segLen / LAYER_IOU_CELL_MM));
                for (let step = 0; step <= steps; step++) {
                    const f = step / steps;
                    occ.add(packCell(
                        Math.round((px + (qx - px) * f) / LAYER_IOU_CELL_MM),
                        Math.round((py + (qy - py) * f) / LAYER_IOU_CELL_MM),
                    ));
                }
            }
            signedArea2[k] = area2;
            if (prevOcc) layerIoU[k] = setIoU(occ, prevOcc);
            prevOcc = occ;
        }
    }

    const areas = new Float64Array(planeCount);
    let peakAreaMm2 = 0;
    const samples: LayerAreaSample[] = new Array(planeCount);
    for (let k = 0; k < planeCount; k++) {
        const a = Math.abs(signedArea2[k]) * 0.5;
        areas[k] = a;
        samples[k] = { zMm: planeZ[k], areaMm2: a };
        if (a > peakAreaMm2) peakAreaMm2 = a;
    }

    // Cluster consecutive coherent slices and emit the MAX-LOAD representative
    // layer per cluster. The paper picks the layer that maximises separation
    // force; our 2D Screened Stefan solve is that force model, so the load is
    // the field's integrated force. Candidate layers are the cluster's area
    // maxima (the force scale is area first); at most four fields are solved,
    // so a coherent run still costs roughly one solve per cluster.
    const layers: RepresentativeLayer[] = [];
    let clusterStart = 0;
    let prevClusterArea = 0;

    const peakLoadLayerInCluster = (start: number, end: number): { index: number; field: StefanPressureField } | null => {
        const candidates = new Set<number>();
        let areaPeak = start;
        for (let k = start; k <= end; k++) {
            if (areas[k] > areas[areaPeak]) areaPeak = k;
        }
        candidates.add(areaPeak);
        for (let k = start + 1; k < end; k++) {
            if (areas[k] > areas[k - 1] && areas[k] >= areas[k + 1]) candidates.add(k);
        }
        const ordered = [...candidates]
            .sort((a, b) => areas[b] - areas[a] || a - b)
            .slice(0, MAX_CLUSTER_LOAD_CANDIDATES);
        let best: { index: number; field: StefanPressureField } | null = null;
        for (const index of ordered) {
            if (areas[index] <= 0.05) continue;
            const field = solveStefanFieldFromSegments(sliceSegments[index]);
            if (!field) continue;
            if (!best || field.integratedForceMm4 > best.field.integratedForceMm4) {
                best = { index, field };
            }
        }
        return best;
    };

    const flushCluster = (end: number) => {
        const best = peakLoadLayerInCluster(clusterStart, end);
        if (!best) return;
        const area = areas[best.index];
        const areaJumpRatio = prevClusterArea > 0.5 ? area / prevClusterArea : 1.0;
        layers.push({
            zMm: planeZ[best.index],
            areaMm2: area,
            areaJumpRatio,
            clusterSpanCount: end - clusterStart + 1,
            stefanField: best.field,
        });
        prevClusterArea = area;
    };

    const incoherentPlanes = new Set<number>();
    for (let k = 1; k < planeCount; k++) {
        const maxA = Math.max(areas[k], areas[k - 1], 1.0);
        const relDelta = Math.abs(areas[k] - areas[k - 1]) / maxA;
        const iou = layerIoU[k];
        const coherent = iou >= LAYER_COHERENCE_IOU_MIN && relDelta <= LAYER_COHERENCE_AREA_DELTA_MAX;
        if (!coherent) {
            flushCluster(k - 1);
            clusterStart = k;
            incoherentPlanes.add(k - 1);
            incoherentPlanes.add(k);
        }
    }
    flushCluster(planeCount - 1);

    // Adaptive Stefan stack for the cross-section peel cap overlay: 1.0 mm
    // cadence plus every topology/area transition (`!coherent`), leaving the
    // clustered `layers` solver input untouched.
    const OVERLAY_SLICE_STEP_MM = 1.0;
    const MAX_OVERLAY_LAYERS = 240;
    const fieldByZ = new Map<number, StefanPressureField>();
    for (const l of layers) {
        if (l.stefanField) fieldByZ.set(Math.round(l.zMm * 1000), l.stefanField);
    }
    const overlayLayers: Array<{ zMm: number; stefanField: StefanPressureField }> = [];
    let lastOverlayZ = -Infinity;
    for (let k = 0; k < planeCount && overlayLayers.length < MAX_OVERLAY_LAYERS; k++) {
        if (areas[k] <= 0.05) continue;
        const z = planeZ[k];
        const isEvent = incoherentPlanes.has(k) || k === planeCount - 1;
        if (!isEvent && z - lastOverlayZ < OVERLAY_SLICE_STEP_MM - 1e-3) continue;
        const existing = fieldByZ.get(Math.round(z * 1000));
        const field = existing ?? solveStefanFieldFromSegments(sliceSegments[k]);
        if (!field) continue;
        overlayLayers.push({ zMm: z, stefanField: field });
        lastOverlayZ = z;
    }

    // Partition representative layers into plate-grounded solid core vs floating/fringe.
    // When the model sits on the build plate (minZ <= 0.15 mm), propagate the grounded
    // core mask upward via overlap with Dilate(prevMask, 0.45 mm).
    if (layers.length > 0) {
        let prevField: StefanPressureField | undefined;
        let prevMask: Uint8Array | undefined;
        if (minZ <= 0.15) {
            const seedZ = Math.max(minZ + 0.05, 0.05);
            const seedSegs = sliceWorldMeshAtPlanes(world, [seedZ])[0];
            if (unbakedCavityWorld && seedSegs) {
                const cavSeedSegs = sliceWorldMeshAtPlanes(unbakedCavityWorld, [seedZ])[0];
                if (cavSeedSegs && cavSeedSegs.length > 0) {
                    for (let s = 0; s + 3 < cavSeedSegs.length; s += 4) {
                        seedSegs.push(cavSeedSegs[s + 2], cavSeedSegs[s + 3], cavSeedSegs[s], cavSeedSegs[s + 1]);
                    }
                }
            }
            const seedField = seedSegs && seedSegs.length >= 12
                ? solveStefanFieldFromSegments(seedSegs)
                : undefined;
            if (seedField) {
                const seedMask = new Uint8Array(seedField.nx * seedField.ny);
                for (let idx = 0; idx < seedField.pressure.length; idx++) {
                    if (seedField.pressure[idx] > 0) seedMask[idx] = 1;
                }
                prevField = seedField;
                prevMask = seedMask;
            }
        }

        for (const layer of layers) {
            const field = layer.stefanField;
            if (!field) continue;
            labelStefanComponents(field);
            if (layer.zMm <= 0.15) {
                const mask = new Uint8Array(field.nx * field.ny);
                for (let idx = 0; idx < field.pressure.length; idx++) {
                    if (field.pressure[idx] > 0) mask[idx] = 1;
                }
                field.coreGroundedMask = mask;
                prevField = field;
                prevMask = mask;
            } else if (prevField && prevMask) {
                const mask = propagateGroundedMask(prevField, prevMask, field, 0.45);
                field.coreGroundedMask = mask;
                prevField = field;
                prevMask = mask;
            }
        }
    }

    const includeGrowth = options?.includeGrowth ?? true;
    const overlayPart = overlayLayers.length > 0 ? { overlayLayers } : {};
    if (!includeGrowth) {
        return { layers, samples, ...overlayPart, peakAreaMm2, sampledPlaneCount: planeCount };
    }
    const growthResult = buildLayerGrowth(planeZ, areas, sliceSegments, { minX, minY, maxX, maxY });
    return growthResult.growth.length > 0
        ? {
            layers,
            samples,
            ...overlayPart,
            growth: growthResult.growth,
            growthGrid: growthResult.grid,
            peakAreaMm2,
            sampledPlaneCount: planeCount,
        }
        : { layers, samples, ...overlayPart, peakAreaMm2, sampledPlaneCount: planeCount };
}

/**
 * Spatially varying dimensionless peel traction density `τ(x, y, z)` derived
 * from the solved 2D Screened Stefan suction fields `(∇² - κ²)p̃ = -1` on the
 * representative layers in the `[zMm - 0.5, zMm + 6.0]` peel window above `(x, y)`.
 *
 * Combines the adhesive peel floor (`0.55`) with the normalized harmonic-mean
 * hydraulic flow resistance `0.45 * sqrt(p̃(x,y) / p̄_ref(A_0))` plus a sudden
 * cross-section jump surcharge:
 * - Thin features (snout, blade, arrow shaft): `~0.65–0.85×` (low suction).
 * - Reference `A_0` (default `10 mm²`) circular pad: `1.00×`.
 * - Broad solid interiors: peaks smoothly up to `1.55×` (FEP peel saturation).
 */
export function stefanTractionFactorAt(
    profile: RepresentativeLayerProfile,
    x: number,
    y: number,
    zMm: number,
    refAreaMm2: number = 10.0,
): number {
    if (profile.layers.length === 0) return 1.0;

    let maxPressure = -1;
    let maxJump = 1.0;
    let foundLayer = false;

    for (const layer of profile.layers) {
        if (layer.zMm >= zMm - 0.25 && layer.zMm <= zMm + 1.5) {
            foundLayer = true;
            if (layer.areaJumpRatio > maxJump) maxJump = layer.areaJumpRatio;
            if (layer.stefanField) {
                const p = sampleStefanPressure(layer.stefanField, x, y);
                if (p > maxPressure) maxPressure = p;
            }
        }
    }
    if (!foundLayer) return 1.0;
    if (maxPressure < 0) return tractionMultiplierAtZ(profile, zMm, refAreaMm2);

    const refMeanP = referenceStefanMeanPressureMm2(refAreaMm2);
    const stefanTerm = Math.pow(Math.max(0, maxPressure) / refMeanP, 0.22);
    let tau = 0.50 + 0.50 * stefanTerm;
    if (maxJump > 1.35) {
        tau += Math.min(0.15, (maxJump - 1.35) * 0.20);
    }
    return Math.max(0.65, Math.min(1.55, tau));
}

/**
 * Layer-level peel traction multiplier at height `zMm` derived from the
 * representative layers in the `[zMm - 0.5, zMm + 6.0]` peel window.
 *
 * Uses the solved Screened Stefan mean pressure when present (normalized against
 * `referenceStefanMeanPressureMm2(refAreaMm2)`), falling back to area/jump
 * scaling when called with synthetic layers lacking a Stefan field.
 */
export function tractionMultiplierAtZ(
    profile: RepresentativeLayerProfile,
    zMm: number,
    refAreaMm2: number = 10.0,
): number {
    if (profile.layers.length === 0) return 1.0;

    let maxMeanP = -1;
    let maxArea = 0;
    let maxJump = 1.0;
    let found = false;

    for (const layer of profile.layers) {
        if (layer.zMm >= zMm - 0.25 && layer.zMm <= zMm + 1.5) {
            found = true;
            if (layer.areaMm2 > maxArea) maxArea = layer.areaMm2;
            if (layer.areaJumpRatio > maxJump) maxJump = layer.areaJumpRatio;
            if (layer.stefanField && layer.stefanField.meanPressureMm2 > maxMeanP) {
                maxMeanP = layer.stefanField.meanPressureMm2;
            }
        }
    }
    if (!found) return 1.0;

    let mul: number;
    if (maxMeanP >= 0) {
        const refMeanP = referenceStefanMeanPressureMm2(refAreaMm2);
        mul = 0.50 + 0.50 * Math.pow(maxMeanP / refMeanP, 0.22);
    } else {
        mul = 1.0;
        if (maxArea > 40) {
            mul += Math.min(0.25, Math.log2(maxArea / 40) * 0.08);
        } else if (maxArea < 12) {
            mul = 0.85;
        }
    }
    if (maxJump > 1.35) {
        mul += Math.min(0.25, (maxJump - 1.35) * 0.30);
    }
    return Math.max(0.65, Math.min(1.55, mul));
}

/**
 * Downward multi-layer load protection (Cao et al. 2025): when a broad upper
 * representative layer `L_k` exerts more total Stefan-weighted peel demand than
 * `85%` of the cumulative capacity of the contacts supporting its XY footprint
 * from below (`z_c <= z_k + 0.5`), mark those lower contacts as load-protected
 * so Passes B/C never prune anchors carrying a heavy upper cross-section.
 */
export const DEFAULT_TIP_ACTIVATION_TOL_MM = 0.05;

/** Active-tip Z tolerance derived from the profile's slice step (1 layer). */
export function tipActivationToleranceMm(
    profile?: { samples?: ReadonlyArray<{ zMm: number }> },
): number {
    const samples = profile?.samples;
    if (!samples || samples.length < 2) return DEFAULT_TIP_ACTIVATION_TOL_MM;
    const step = samples[1].zMm - samples[0].zMm;
    if (!Number.isFinite(step) || step <= 0) return DEFAULT_TIP_ACTIVATION_TOL_MM;
    return Math.max(1e-3, Math.min(0.15, step));
}

export function computeDownwardLoadProtected(
    profile: RepresentativeLayerProfile,
    candidates: readonly CandidatePoint[],
    areaPerSupportMm2: number,
): Set<CandidatePoint> {
    const protectedSet = new Set<CandidatePoint>();
    if (profile.layers.length === 0 || candidates.length === 0) return protectedSet;

    const refMeanP = referenceStefanMeanPressureMm2(areaPerSupportMm2);
    const tipTolMm = tipActivationToleranceMm(profile);
    const maxAssocMm = 4.0;
    const maxAssocSq = maxAssocMm * maxAssocMm;

    for (const layer of profile.layers) {
        const field = layer.stefanField;
        if (!field || layer.areaMm2 < areaPerSupportMm2 * 1.5) continue;

        const { labels, count } = labelStefanComponents(field);
        if (count <= 0) continue;

        const groundedMask = field.coreGroundedMask;
        const { nx, ny, minX, minY, cellMm, pressure } = field;
        const h2 = cellMm * cellMm;
        const areaScale = field.maskAreaMm2 > 1e-6 ? layer.areaMm2 / field.maskAreaMm2 : 1.0;

        // Accumulate ungrounded cell counts, pressures, and XY bounds per 2D component.
        const ungroundedCount = new Int32Array(count + 1);
        const ungroundedPSum = new Float64Array(count + 1);
        const compMinX = new Float64Array(count + 1);
        const compMaxX = new Float64Array(count + 1);
        const compMinY = new Float64Array(count + 1);
        const compMaxY = new Float64Array(count + 1);
        compMinX.fill(Infinity);
        compMaxX.fill(-Infinity);
        compMinY.fill(Infinity);
        compMaxY.fill(-Infinity);

        for (let j = 0; j < ny; j++) {
            const y = minY + (j + 0.5) * cellMm;
            const row = j * nx;
            for (let i = 0; i < nx; i++) {
                const idx = row + i;
                const comp = labels[idx];
                if (comp <= 0) continue;
                const x = minX + (i + 0.5) * cellMm;
                if (x < compMinX[comp]) compMinX[comp] = x;
                if (x > compMaxX[comp]) compMaxX[comp] = x;
                if (y < compMinY[comp]) compMinY[comp] = y;
                if (y > compMaxY[comp]) compMaxY[comp] = y;
                if (groundedMask && groundedMask[idx] === 1) continue;
                ungroundedCount[comp]++;
                ungroundedPSum[comp] += pressure[idx];
            }
        }

        // Partition carrying candidates by their nearest connected component (within 4 mm).
        const carryingByComp: CandidatePoint[][] = Array.from({ length: count + 1 }, () => []);
        const searchCells = Math.ceil(maxAssocMm / cellMm);

        for (const c of candidates) {
            const p = c.tipPos;
            if (p.z > layer.zMm + tipTolMm) continue;
            const fi = (p.x - minX) / cellMm - 0.5;
            const fj = (p.y - minY) / cellMm - 0.5;
            if (
                p.x < minX - maxAssocMm
                || p.x > minX + nx * cellMm + maxAssocMm
                || p.y < minY - maxAssocMm
                || p.y > minY + ny * cellMm + maxAssocMm
            ) {
                continue;
            }
            const ci = Math.round(fi);
            const cj = Math.round(fj);
            let ownerComp = 0;
            if (ci >= 0 && ci < nx && cj >= 0 && cj < ny) {
                const direct = labels[cj * nx + ci];
                if (direct > 0) ownerComp = direct;
            }
            if (ownerComp === 0) {
                let bestD2 = maxAssocSq;
                const i0 = Math.max(0, ci - searchCells);
                const i1 = Math.min(nx - 1, ci + searchCells);
                const j0 = Math.max(0, cj - searchCells);
                const j1 = Math.min(ny - 1, cj + searchCells);
                for (let jj = j0; jj <= j1; jj++) {
                    const dy = (fj - jj) * cellMm;
                    const dySq = dy * dy;
                    if (dySq > bestD2) continue;
                    const row = jj * nx;
                    for (let ii = i0; ii <= i1; ii++) {
                        const lbl = labels[row + ii];
                        if (lbl <= 0) continue;
                        const dx = (fi - ii) * cellMm;
                        const d2 = dx * dx + dySq;
                        if (d2 <= bestD2) {
                            bestD2 = d2;
                            ownerComp = lbl;
                        }
                    }
                }
            }
            if (ownerComp > 0) {
                carryingByComp[ownerComp].push(c);
            }
        }

        for (let comp = 1; comp <= count; comp++) {
            const uCells = ungroundedCount[comp];
            if (uCells <= 0) continue;
            const compAreaMm2 = uCells * h2 * areaScale;
            if (compAreaMm2 < areaPerSupportMm2 * 1.5) continue;
            const carrying = carryingByComp[comp];
            if (carrying.length === 0) continue;

            const meanP = ungroundedPSum[comp] / uCells;
            const compTau = Math.max(
                0.65,
                Math.min(1.55, 0.50 + 0.50 * Math.pow(meanP / refMeanP, 0.22)),
            );
            const compDemandMm2 = compAreaMm2 * compTau;
            const cumulativeCapacityMm2 = carrying.length * areaPerSupportMm2;
            if (compDemandMm2 > cumulativeCapacityMm2 * 0.85) {
                for (const c of carrying) protectedSet.add(c);
            }
        }
    }
    return protectedSet;
}

export interface CvtSamplePoint {
    x: number;
    y: number;
    z: number;
    weight: number;
}

/**
 * One CVT/Lloyd repositioning step of the paper's `E_f` term on a discrete
 * footprint. Each sample cell is assigned to its nearest support point in plan;
 * a movable point moves toward the weight centroid of its cell, but only to a
 * footprint sample (so the contact stays on the surface) and at most
 * `maxStepMm` per iteration. Fixed points still own cells and constrain the
 * partition.
 */
export function cvtRepositionPoints(
    points: ReadonlyArray<{ x: number; y: number; z: number }>,
    samples: ReadonlyArray<CvtSamplePoint>,
    iterations = 3,
    maxStepMm = 2,
    movable?: ReadonlyArray<boolean>,
    /** Coverage disc; when a cell extends past it the move is blended toward
     *  that cell's furthest sample (the paper's E_o term) instead of pure
     *  density centroid. */
    coverageRadiusMm?: number,
): Array<{ x: number; y: number; z: number }> {
    const next = points.map((p) => ({ ...p }));
    if (points.length === 0 || samples.length === 0 || iterations <= 0) return next;
    for (let iter = 0; iter < iterations; iter++) {
        const count = next.length;
        const sumW = new Float64Array(count);
        const sumX = new Float64Array(count);
        const sumY = new Float64Array(count);
        const cells: number[][] = Array.from({ length: count }, () => []);
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i];
            let best = 0;
            let bestD2 = Infinity;
            for (let j = 0; j < count; j++) {
                const dx = sample.x - next[j].x;
                const dy = sample.y - next[j].y;
                const d2 = dx * dx + dy * dy;
                if (d2 < bestD2) {
                    bestD2 = d2;
                    best = j;
                }
            }
            const weight = Math.max(0.05, sample.weight);
            cells[best].push(i);
            sumW[best] += weight;
            sumX[best] += weight * sample.x;
            sumY[best] += weight * sample.y;
        }
        const updated = next.map((p, j) => {
            if (movable && !movable[j]) return p;
            if (cells[j].length === 0 || sumW[j] <= 0) return p;
            const cx = sumX[j] / sumW[j];
            const cy = sumY[j] / sumW[j];
            // Move to the continuous weighted centroid; the cell sample
            // nearest it supplies the surface Z. Snapping the XY to a cell
            // centroid quantizes the step and leaves grid-aligned points
            // exactly where they started.
            let nearestZ = p.z;
            let bestD2 = Infinity;
            let furthestIndex = cells[j][0] ?? -1;
            let furthestD2 = -1;
            for (const index of cells[j]) {
                const sample = samples[index];
                const dToCentroid = (sample.x - cx) ** 2 + (sample.y - cy) ** 2;
                if (dToCentroid < bestD2) {
                    bestD2 = dToCentroid;
                    nearestZ = sample.z;
                }
                const dToPoint = (sample.x - p.x) ** 2 + (sample.y - p.y) ** 2;
                if (dToPoint > furthestD2) {
                    furthestD2 = dToPoint;
                    furthestIndex = index;
                }
            }
            let target = { x: cx, y: cy, z: nearestZ };
            if (coverageRadiusMm !== undefined && furthestIndex >= 0 && furthestD2 > coverageRadiusMm * coverageRadiusMm) {
                const furthest = samples[furthestIndex];
                target = {
                    x: cx * 0.5 + furthest.x * 0.5,
                    y: cy * 0.5 + furthest.y * 0.5,
                    z: furthest.z,
                };
            }
            const dx = target.x - p.x;
            const dy = target.y - p.y;
            const dist = Math.hypot(dx, dy);
            const scale = dist > maxStepMm && dist > 1e-9 ? maxStepMm / dist : 1;
            return { x: p.x + dx * scale, y: p.y + dy * scale, z: target.z };
        });
        next.splice(0, next.length, ...updated);
    }
    // Land on an actual footprint sample at the end: an off-surface centroid
    // can miss the region's triangle on a rotated/irregular face and be
    // rejected at placement.
    for (let j = 0; j < next.length; j++) {
        if (movable && !movable[j]) continue;
        let best = -1;
        let bestD2 = Infinity;
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i];
            const d2 = (sample.x - next[j].x) ** 2 + (sample.y - next[j].y) ** 2;
            if (d2 < bestD2) {
                bestD2 = d2;
                best = i;
            }
        }
        if (best >= 0) next[j] = { x: samples[best].x, y: samples[best].y, z: samples[best].z };
    }
    return next;
}

interface VoronoiSeed {
    candidate: CandidatePoint;
    prunable: boolean;
}

interface VoronoiCellStats {
    /** Raw geometric footprint area of this Voronoi cell (mm²). */
    areaMm2: number;
    /** Spatially integrated Screened Stefan traction demand ∫ τ(x,y) dA
     *  (mm² × traction factor; multiply by the nominal pressure for N). */
    tractionDemandMm2: number;
    maxDistSq: number;
    furthestX: number;
    furthestY: number;
    furthestZ: number;
    voxelCount: number;
}

/**
 * Phase 1c: Voronoi Traction-Force Contact Optimizer (Cao et al. 2025).
 *
 * Partitions each overhang region's `0.25 mm` footprint into discrete 2D Voronoi
 * cells seeded by its active contacts, weighted by the representative-layer
 * peel traction multiplier just above the region. Demand is integrated in
 * "demand units" (mm² × traction factor); multiplying by
 * `NOMINAL_PEEL_PRESSURE_MPA` gives newtons, and each contact's capacity is its
 * break load (`supportStrengthMpa × π/4 × tip diameter²`) expressed in those
 * same units, so the test is a real force comparison rather than a rescaled
 * spacing knob. A candidate without its own `tipDiameterMm` is costed at the
 * run's sizing-band tip; the post-placement force budget re-checks the real
 * placed diameters.
 * - **Add** a reinforcement contact at the furthest point of any Voronoi cell
 *   whose demand exceeds its own tip's break load or whose reach exceeds the
 *   angle-dependent bridge radius.
 * - **Conservatively prune** only interior `grid-` lattice contacts whose removal
 *   leaves every neighboring Voronoi cell under `80%` of *its* break load and
 *   `90%` of bridge reach. Never prunes perimeter corners (`fill-`), `nearBase`
 *   contacts, or primary discrete islands (`voxel`/`minima`/`intersection`).
 */
function computeFootprintMinorWidthMm(
    fp: NonNullable<DetectedIsland['contactVoxels']>,
): number {
    if (fp.count < 2) return 0;
    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < fp.count; i++) {
        sumX += footprintX(fp, i);
        sumY += footprintY(fp, i);
    }
    const cx = sumX / fp.count;
    const cy = sumY / fp.count;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let i = 0; i < fp.count; i++) {
        const dx = footprintX(fp, i) - cx;
        const dy = footprintY(fp, i) - cy;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
    }
    if (sxx + syy < 1e-12) return 0;
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const minX = -Math.sin(theta);
    const minY = Math.cos(theta);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < fp.count; i++) {
        const proj = footprintX(fp, i) * minX + footprintY(fp, i) * minY;
        if (proj < lo) lo = proj;
        if (proj > hi) hi = proj;
    }
    return Math.max(0, hi - lo);
}

/**
 * Mark candidates sitting within 1.2 mm XY and [-0.25, +0.60] mm Z of rapid
 * early-layer slice expansion fronts (`addedAreaMm2 >= 3.0 mm²`, `growthRatio >= 0.25`,
 * within the lowest 1.5 mm above component/region birth Z) as growth-protected.
 */
function computeGrowthProtected(
    profile: RepresentativeLayerProfile,
    candidates: readonly CandidatePoint[],
    overhangRegions: readonly DetectedIsland[],
): Set<CandidatePoint> {
    const protectedSet = new Set<CandidatePoint>();
    const growth = profile.growth;
    const grid = profile.growthGrid;
    if (!growth || growth.length === 0 || !grid || grid.nx <= 0 || grid.ny <= 0) {
        return protectedSet;
    }

    const birthZs: number[] = [];
    if (profile.layers.length > 0 && Number.isFinite(profile.layers[0].zMm)) {
        birthZs.push(profile.layers[0].zMm);
    }
    for (const r of overhangRegions) {
        if (r.interior || r.steepFlat || !Number.isFinite(r.baseZ)) continue;
        birthZs.push(r.baseZ);
    }
    if (birthZs.length === 0) return protectedSet;

    const rapidFronts: LayerGrowth[] = [];
    for (const g of growth) {
        if (g.addedAreaMm2 < 3.0 || g.growthRatio < 0.25 || g.addedCells.length === 0) continue;
        let inBirthWindow = false;
        for (let b = 0; b < birthZs.length; b++) {
            const dz = g.zMm - birthZs[b];
            if (dz >= -0.10 && dz <= 1.50) {
                inBirthWindow = true;
                break;
            }
        }
        if (inBirthWindow) rapidFronts.push(g);
    }
    if (rapidFronts.length === 0) return protectedSet;

    const xyRadiusSq = 1.2 * 1.2;
    for (const c of candidates) {
        const px = c.tipPos.x;
        const py = c.tipPos.y;
        const pz = c.tipPos.z;
        for (let fi = 0; fi < rapidFronts.length; fi++) {
            const g = rapidFronts[fi];
            if (pz < g.zMm - 0.25 || pz > g.zMm + 0.60) continue;
            const cells = g.addedCells;
            let hit = false;
            for (let ci = 0; ci < cells.length; ci++) {
                const idx = cells[ci];
                const iy = Math.floor(idx / grid.nx);
                const ix = idx - iy * grid.nx;
                const cx = grid.minX + (ix + 0.5) * grid.cellMm;
                const cy = grid.minY + (iy + 0.5) * grid.cellMm;
                const dx = px - cx;
                const dy = py - cy;
                if (dx * dx + dy * dy <= xyRadiusSq) {
                    hit = true;
                    break;
                }
            }
            if (hit) {
                protectedSet.add(c);
                break;
            }
        }
    }
    return protectedSet;
}

export function optimizeContactsByTraction(
    candidates: CandidatePoint[],
    overhangRegions: readonly DetectedIsland[],
    settings: AutoSupportSettings,
    mesh?: THREE.Mesh | null,
    modelId: string = '',
    /** The print profile's layer height; without it the slicer samples ~1 mm,
     *  which is also the peel curve the run's stress report would carry. */
    options?: {
        layerHeightMm?: number;
        profile?: RepresentativeLayerProfile;
        /** Optional separate hollow cavity mesh (sliced with inverted winding when unbaked). */
        cavityMesh?: THREE.Mesh;
        /** Support break strength (MPa), already derated from the datasheet. */
        supportStrengthMpa?: number;
        /** Green tensile strength from the material profile (MPa). */
        datasheetTensileMpa?: number;
        /** Resin lift speed (mm/min), whose Stefan demand factor scales the budget. */
        liftSpeedMmMin?: number;
        /** Active world lattice config; protects on-lattice nodes in Pass B. */
        gridConfig?: { enabled: boolean; spacingMm: number };
    },
): TractionOptimizationResult {
    const profile = options?.profile ?? extractRepresentativeLayers(mesh, undefined, {
        layerHeightMm: options?.layerHeightMm,
        cavityMesh: options?.cavityMesh,
    });
    // Capacity is the green section's break load at the contact's own diameter,
    // so a 0.26 mm tip carries its real thin-section load and a 0.7 mm one its
    // thicker load. An explicitly derated strength scales the datasheet tensile
    // it was derived from; hardware/material context supplies it directly.
    const strengthScale = options?.supportStrengthMpa !== undefined
        ? Math.max(0.01, options.supportStrengthMpa) / DEFAULT_SUPPORT_BREAK_STRENGTH_MPA
        : 1;
    const hwCtx = getActiveHardwareSizingContext();
    const datasheetTensileMpa = options?.datasheetTensileMpa
        ?? hwCtx?.tensileStrengthMpa
        ?? (DEFAULT_RESIN_TENSILE_STRENGTH_MPA * strengthScale);
    const liftSpeedMmMin = options?.liftSpeedMmMin ?? hwCtx?.liftSpeedMmMin;
    const bandTipByCategory = new Map<AutoSupportSizingCategory, number>();
    const bandTipForCandidate = (candidate: CandidatePoint): number => {
        const category = sizingCategoryForCandidate(candidate);
        const cached = bandTipByCategory.get(category);
        if (cached !== undefined) return cached;
        const diameter = Math.max(0.1, activeSizingBandForCandidate(candidate, settings).tipContactDiameterMm);
        bandTipByCategory.set(category, diameter);
        return diameter;
    };
    const maxTipByCandidate = new Map<CandidatePoint, number>();
    const maxTipForCandidate = (candidate: CandidatePoint): number => {
        const cached = maxTipByCandidate.get(candidate);
        if (cached !== undefined) return cached;
        const maxTipMm = resolveEffectiveSizingBoundsForCandidate(candidate, settings).maxTipContactDiameterMm;
        maxTipByCandidate.set(candidate, maxTipMm);
        return maxTipMm;
    };
    const capacityByCandidate = new Map<CandidatePoint, number>();
    /** A contact's break load in the demand units above: N / (N/mm²). */
    const capacityDemandFor = (candidate: CandidatePoint): number => {
        const cached = capacityByCandidate.get(candidate);
        if (cached !== undefined) return cached;
        const diameterMm = Math.max(0.1, Math.min(
            maxTipForCandidate(candidate),
            candidate.tipDiameterMm ?? bandTipForCandidate(candidate),
        ));
        const capacityN = contactBreakLoadN(diameterMm, datasheetTensileMpa);
        const demand = capacityN / (NOMINAL_PEEL_PRESSURE_MPA * peelLiftSpeedFactor(liftSpeedMmMin));
        capacityByCandidate.set(candidate, demand);
        return demand;
    };
    if (candidates.length === 0) {
        return {
            candidates,
            stats: {
                representativeLayers: profile.layers.length,
                peakCrossSectionMm2: profile.peakAreaMm2,
                added: 0,
                pruned: 0,
            },
            profile,
        };
    }

    const prunedSet = new Set<CandidatePoint>();
    const addedCandidates: CandidatePoint[] = [];
    const cvtMovedCandidates = new Set<CandidatePoint>();
    const effectiveAreaByCandidate = new Map<CandidatePoint, number>();
    const voronoiDemandByCandidate = new Map<CandidatePoint, number>();
    const largeRegionOwnerByCandidate = new Map<CandidatePoint, string>();
    const downwardLoadProtected = computeDownwardLoadProtected(
        profile,
        candidates,
        settings.areaPerSupportMm2,
    );
    const growthProtected = computeGrowthProtected(profile, candidates, overhangRegions);

    /** Demand a support carried out of the Voronoi passes (N): the peel load it
     *  must hold, which sizing lifts its contact diameter to meet. */
    const stampPeelDemand = (candidate: CandidatePoint, demandUnits: number): void => {
        if (!(demandUnits > 0)) return;
        candidate.peelDemandN = round(demandUnits * NOMINAL_PEEL_PRESSURE_MPA, 4);
    };
    /** Discrete non-overhang starts and islands carry an estimated peel demand
     *  from their own area and the Stefan factor at their contact. */
    const stampDiscretePeelDemand = (list: readonly CandidatePoint[]): void => {
        if (profile.layers.length === 0) return;
        for (const c of list) {
            if (c.peelDemandN !== undefined) continue;
            const isDiscrete = c.isStart === true
                || c.source === 'voxel'
                || c.source === 'minima'
                || c.source === 'intersection';
            if (!isDiscrete) continue;
            const baseArea = Math.max(
                c.islandAreaMm2 ?? 0,
                c.isStart ? (c.peakAreaMm2 ?? 0) * 0.35 : 0,
            );
            if (!(baseArea > 0)) continue;
            const demandUnits = Math.min(settings.areaPerSupportMm2 * 1.5, baseArea)
                * stefanTractionFactorAt(profile, c.tipPos.x, c.tipPos.y, c.tipPos.z, settings.areaPerSupportMm2);
            stampPeelDemand(c, demandUnits);
        }
    };

    for (const region of overhangRegions) {
        if (region.interior || region.steepFlat) continue;
        const fp = region.contactVoxels;
        if (!fp || fp.count < 4) continue;

        // Compute region XY/Z bounds once for fast candidate association.
        let minX = Infinity, maxX = -Infinity;
        let minY = Infinity, maxY = -Infinity;
        let fpMinZ = Infinity, fpMaxZ = -Infinity;
        for (let i = 0; i < fp.count; i++) {
            const vx = footprintX(fp, i);
            const vy = footprintY(fp, i);
            const vz = footprintZ(fp, i) ?? region.baseZ;
            if (vx < minX) minX = vx;
            if (vx > maxX) maxX = vx;
            if (vy < minY) minY = vy;
            if (vy > maxY) maxY = vy;
            if (Number.isFinite(vz)) {
                if (vz < fpMinZ) fpMinZ = vz;
                if (vz > fpMaxZ) fpMaxZ = vz;
            }
        }
        const regionMinZ = Math.min(region.baseZ, Number.isFinite(fpMinZ) ? fpMinZ : region.baseZ) - 1.5;
        const regionMaxZ = Math.max(region.maxZ ?? region.baseZ, Number.isFinite(fpMaxZ) ? fpMaxZ : region.baseZ) + 1.5;

        const seeds: VoronoiSeed[] = [];
        for (const c of candidates) {
            if (prunedSet.has(c)) continue;
            const p = c.tipPos;
            if (p.z < regionMinZ || p.z > regionMaxZ) continue;
            if (p.x < minX - 1.0 || p.x > maxX + 1.0 || p.y < minY - 1.0 || p.y > maxY + 1.0) continue;
            // Only interior lattice points (`grid-*`, not near-base, not perimeter `fill-*`,
            // not primary discrete islands) are eligible for conservative surplus pruning.
            const onWorldGrid = Boolean(
                options?.gridConfig?.enabled
                && options.gridConfig.spacingMm > 0
                && Math.hypot(
                    p.x - Math.round(p.x / options.gridConfig.spacingMm) * options.gridConfig.spacingMm,
                    p.y - Math.round(p.y / options.gridConfig.spacingMm) * options.gridConfig.spacingMm,
                ) <= 1e-3,
            );
            const prunable = Boolean(
                c.gridPoint
                && !onWorldGrid
                && !c.nearBase
                && !c.isStart
                && !downwardLoadProtected.has(c)
                && c.source === 'overhang'
                && c.id.startsWith('grid-'),
            );
            seeds.push({ candidate: c, prunable });
        }
        if (seeds.length === 0) continue;

        const stride = fp.count > 1600 ? 2 : 1;
        const sampleCount = Math.ceil(fp.count / stride);
        const sx = new Float32Array(sampleCount);
        const sy = new Float32Array(sampleCount);
        const sz = new Float32Array(sampleCount);
        const sTraction = new Float32Array(sampleCount);
        let si = 0;
        for (let i = 0; i < fp.count; i += stride) {
            const vx = footprintX(fp, i);
            const vy = footprintY(fp, i);
            const vz = footprintZ(fp, i) ?? region.baseZ;
            sx[si] = vx;
            sy[si] = vy;
            sz[si] = vz;
            sTraction[si] = stefanTractionFactorAt(profile, vx, vy, vz, settings.areaPerSupportMm2);
            si++;
        }
        const cellAreaMm2 = (FOOTPRINT_VOXEL_MM * FOOTPRINT_VOXEL_MM) * (fp.count / si);

        const angleBridgeRadiusMm = bridgeRadiusForAngleDeg(region.overhangAngleDeg);
        // Capacity follows each seed's own tip area (`capacityDemandFor`), not the
        // region's spacing: the break load of a 0.22 mm contact and a 0.5 mm one
        // are different constraints on the same cell.
        const addRadiusSq = (angleBridgeRadiusMm * 1.05) ** 2;
        const minAddSpacingSq = MIN_TRACTION_CONTACT_SPACING_MM * MIN_TRACTION_CONTACT_SPACING_MM;

        // CVT repositioning (paper E_f): move the organic, non-grid points
        // toward the traction-weighted centroid of their Voronoi cells before
        // adding/pruning. Grid points stay on their lattice; starts are moved
        // here too, but the start closure later restores their recipe count.
        const cvtSamples: CvtSamplePoint[] = new Array(si);
        for (let i = 0; i < si; i++) {
            cvtSamples[i] = { x: sx[i], y: sy[i], z: sz[i], weight: Math.max(0.05, sTraction[i]) };
        }
        // The lattice (`grid-*`) stays on its nodes. Organic coverage and
        // fill points (`fill-`, `perim-`, `gap-`, `start-`, `island-`, `span-`)
        // are the paper's free support points and are the ones CVT moves.
        const organicId = (id: string): boolean => id.startsWith('fill-')
            || id.startsWith('perim-')
            || id.startsWith('gap-')
            || id.startsWith('start-')
            || id.startsWith('island-')
            || id.startsWith('span-');
        // Only large overhangs have enough footprint cells for a Lloyd step
        // to preserve edge coverage; a small region loses its perimeter when a
        // handful of points move to a density centroid. Large flats are where
        // the paper's E_f term pays off.
        const cvTRegion = (region.areaMm2 ?? 0) >= 50 && (region.overhangAngleDeg ?? 0) <= 15;
        const cvtMovable = cvTRegion
            ? seeds.map((seed) =>
                organicId(seed.candidate.id)
                && !seed.candidate.nearBase
                && !seed.candidate.snappedMicroIslandId
                && !(growthProtected.has(seed.candidate) && seed.candidate.id.startsWith('fill-')),
            )
            : [];
        if (cvtMovable.some(Boolean)) {
            const moved = cvtRepositionPoints(
                seeds.map((seed) => seed.candidate.tipPos),
                cvtSamples,
                3,
                2,
                cvtMovable,
                angleBridgeRadiusMm,
            );
            for (let j = 0; j < seeds.length; j++) {
                if (!cvtMovable[j]) continue;
                const cand = seeds[j].candidate;
                const prev = cand.tipPos;
                const p = moved[j];
                if (Math.abs(p.x - prev.x) > 1e-9 || Math.abs(p.y - prev.y) > 1e-9 || Math.abs(p.z - prev.z) > 1e-9) {
                    cand.tipPos = { x: p.x, y: p.y, z: p.z };
                    cand.zHeight = p.z;
                    cvtMovedCandidates.add(cand);
                }
            }
        }

        const nearestIdx = new Int32Array(si);
        const secondIdx = new Int32Array(si);

        const computeVoronoi = (): VoronoiCellStats[] => {
            const stats: VoronoiCellStats[] = seeds.map((s) => ({
                areaMm2: 0,
                tractionDemandMm2: 0,
                maxDistSq: 0,
                furthestX: s.candidate.tipPos.x,
                furthestY: s.candidate.tipPos.y,
                furthestZ: s.candidate.tipPos.z,
                voxelCount: 0,
            }));
            for (let i = 0; i < si; i++) {
                const vx = sx[i], vy = sy[i];
                let bestI = 0, bestD2 = Infinity;
                let secI = -1, secD2 = Infinity;
                for (let j = 0; j < seeds.length; j++) {
                    const p = seeds[j].candidate.tipPos;
                    const dx = vx - p.x;
                    const dy = vy - p.y;
                    const d2 = dx * dx + dy * dy;
                    if (d2 < bestD2) {
                        secD2 = bestD2;
                        secI = bestI;
                        bestD2 = d2;
                        bestI = j;
                    } else if (d2 < secD2) {
                        secD2 = d2;
                        secI = j;
                    }
                }
                nearestIdx[i] = bestI;
                secondIdx[i] = secI;
                const cell = stats[bestI];
                cell.areaMm2 += cellAreaMm2;
                cell.tractionDemandMm2 += cellAreaMm2 * sTraction[i];
                cell.voxelCount++;
                if (bestD2 > cell.maxDistSq) {
                    cell.maxDistSq = bestD2;
                    cell.furthestX = vx;
                    cell.furthestY = vy;
                    cell.furthestZ = sz[i];
                }
            }
            return stats;
        };

        // Pass A: Deficit addition — insert a contact at the furthest eligible
        // point of the most overloaded Voronoi cell; blocked/colliding cells
        // exhaust that cell rather than aborting other overloaded cells.
        let addsHere = 0;
        let passAAttempts = 0;
        const exhaustedSeeds = new Set<number>();
        let cellStats = computeVoronoi();
        while (addsHere < MAX_TRACTION_ADDS_PER_REGION && passAAttempts < MAX_TRACTION_ADDS_PER_REGION + seeds.length) {
            passAAttempts++;
            let worstIdx = -1;
            let worstExcess = 0;
            for (let j = 0; j < seeds.length; j++) {
                if (exhaustedSeeds.has(j)) continue;
                const cell = cellStats[j];
                if (cell.areaMm2 < 1.5) continue;
                const areaRatio = cell.tractionDemandMm2 / (capacityDemandFor(seeds[j].candidate) * 1.15);
                const reachRatio = cell.maxDistSq / addRadiusSq;
                const excess = Math.max(areaRatio, reachRatio);
                if (excess > 1.0 && excess > worstExcess) {
                    worstExcess = excess;
                    worstIdx = j;
                }
            }
            if (worstIdx < 0) break;

            const target = cellStats[worstIdx];
            const unitNormal = (v?: { x: number; y: number; z: number }) => {
                if (!v) return { x: 0, y: 0, z: -1 };
                const len = Math.hypot(v.x, v.y, v.z);
                return len > 1e-6 ? { x: v.x / len, y: v.y / len, z: v.z / len } : { x: 0, y: 0, z: -1 };
            };
            const nReg = unitNormal(region.surfaceNormal);
            const perpThresholdMm = Math.max(0.35, MIN_TRACTION_CONTACT_SPACING_MM * 0.75);
            const isCloseOnSurfaceAt = (
                px: number,
                py: number,
                pz: number,
                q: { x: number; y: number; z: number },
                guard3D: boolean,
            ): boolean => {
                const dx = px - q.x;
                const dy = py - q.y;
                const dz = pz - q.z;
                const dPerp = dx * nReg.x + dy * nReg.y + dz * nReg.z;
                const d3Sq = dx * dx + dy * dy + dz * dz;
                const dTanSq = Math.max(0, d3Sq - dPerp * dPerp);
                return (Math.abs(dPerp) <= perpThresholdMm && dTanSq < minAddSpacingSq)
                    || (guard3D && d3Sq < minAddSpacingSq);
            };
            const isPointBlockedOrTooClose = (px: number, py: number, pz: number): boolean => {
                if (modelId && mesh && isSupportBlockedContact(modelId, mesh, px, py, pz)) {
                    return true;
                }
                for (const s of seeds) {
                    if (isCloseOnSurfaceAt(px, py, pz, s.candidate.tipPos, true)) {
                        return true;
                    }
                }
                for (const pool of [candidates, addedCandidates]) {
                    for (const c of pool) {
                        if (prunedSet.has(c)) continue;
                        const nc = unitNormal(c.tipNormal);
                        if (nReg.x * nc.x + nReg.y * nc.y + nReg.z * nc.z < 0.35) continue;
                        if (isCloseOnSurfaceAt(px, py, pz, c.tipPos, false)) {
                            return true;
                        }
                    }
                }
                return false;
            };

            let addX = target.furthestX;
            let addY = target.furthestY;
            let addZ = target.furthestZ;
            const targetBlocked = Boolean(modelId && mesh && isSupportBlockedContact(modelId, mesh, addX, addY, addZ));
            if (targetBlocked) {
                const areaOverloaded = (target.tractionDemandMm2 / (capacityDemandFor(seeds[worstIdx].candidate) * 1.15)) > 1.0;
                const seedPos = seeds[worstIdx].candidate.tipPos;
                let bestAltD2 = -1;
                let bestAltX = 0;
                let bestAltY = 0;
                let bestAltZ = 0;
                for (let i = 0; i < si; i++) {
                    if (nearestIdx[i] !== worstIdx) continue;
                    const dx = sx[i] - seedPos.x;
                    const dy = sy[i] - seedPos.y;
                    const d2 = dx * dx + dy * dy;
                    if (!areaOverloaded && d2 <= addRadiusSq) continue;
                    if (d2 <= bestAltD2) continue;
                    if (isPointBlockedOrTooClose(sx[i], sy[i], sz[i])) continue;
                    bestAltD2 = d2;
                    bestAltX = sx[i];
                    bestAltY = sy[i];
                    bestAltZ = sz[i];
                }
                if (bestAltD2 < 0) {
                    exhaustedSeeds.add(worstIdx);
                    continue;
                }
                addX = bestAltX;
                addY = bestAltY;
                addZ = bestAltZ;
            } else if (isPointBlockedOrTooClose(addX, addY, addZ)) {
                exhaustedSeeds.add(worstIdx);
                continue;
            }

            const n = region.surfaceNormal ?? { x: 0, y: 0, z: -1 };
            const added: CandidatePoint = {
                id: `traction-${region.id}-${addsHere}`,
                tipPos: { x: addX, y: addY, z: addZ },
                tipNormal: { x: n.x, y: n.y, z: n.z },
                modelId: modelId || seeds[0].candidate.modelId,
                source: 'overhang',
                islandAreaMm2: settings.areaPerSupportMm2,
                zHeight: addZ,
                priority: 0.45,
                gridPoint: true,
            };
            seeds.push({ candidate: added, prunable: false });
            addedCandidates.push(added);
            addsHere++;
            cellStats = computeVoronoi();
        }

        // Pass B: Conservative surplus pruning — only remove interior `grid-`
        // points when neighbors absorb 100% of their Voronoi voxels with safety
        // headroom (<= min(80% break load, 85% user areaPerSupportMm2) and <= 95%
        // of bridge reach), keeping on-lattice world grid nodes immune.
        if (seeds.length > 2) {
            const pruneReachSqCap = (angleBridgeRadiusMm * 0.95) ** 2;
            const beforePassBCount = seeds.length;

            let removedAny = true;
            while (removedAny && seeds.length > 2) {
                removedAny = false;
                // Check smallest-load prunable interior seeds first, preferring to keep
                // `snappedMicroIslandId` seeds over near-tie (<= 25%) unsnapped valley seeds.
                // Break equal-load ties using symmetric radial distance from region XY centroid.
                let regionCx = 0;
                let regionCy = 0;
                for (let j = 0; j < seeds.length; j++) {
                    regionCx += seeds[j].candidate.tipPos.x;
                    regionCy += seeds[j].candidate.tipPos.y;
                }
                regionCx /= seeds.length;
                regionCy /= seeds.length;
                const order = seeds
                    .map((s, idx) => ({
                        idx,
                        load: cellStats[idx].tractionDemandMm2,
                        r2: (s.candidate.tipPos.x - regionCx) ** 2 + (s.candidate.tipPos.y - regionCy) ** 2,
                        prunable: s.prunable,
                        snapped: Boolean(s.candidate.snappedMicroIslandId),
                    }))
                    .filter((entry) => entry.prunable)
                    .sort((a, b) =>
                        (Math.abs(a.load - b.load) > 1e-4 ? a.load - b.load : 0)
                        || (Math.abs(a.r2 - b.r2) > 1e-4 ? a.r2 - b.r2 : 0)
                        || a.idx - b.idx,
                    );

                const isSafeToPruneSeed = (idx: number): boolean => {
                    const seedCand = seeds[idx].candidate;
                    const seedPos = seedCand.tipPos;
                    const isGrowthProtected = growthProtected.has(seedCand);
                    const addedDemand = new Map<number, number>();
                    for (let i = 0; i < si; i++) {
                        if (nearestIdx[i] !== idx) continue;
                        const alt = secondIdx[i];
                        if (alt < 0) return false;
                        const altPos = seeds[alt].candidate.tipPos;
                        if (
                            isGrowthProtected
                            && altPos.z < seedPos.z - 0.05
                            && Math.hypot(seedPos.x - altPos.x, seedPos.y - altPos.y) > 1.25
                        ) {
                            return false;
                        }
                        const dx = sx[i] - altPos.x;
                        const dy = sy[i] - altPos.y;
                        if (dx * dx + dy * dy > pruneReachSqCap) {
                            return false;
                        }
                        const nextDemand = (addedDemand.get(alt) ?? cellStats[alt].tractionDemandMm2) + cellAreaMm2 * sTraction[i];
                        const demandCap = Math.min(
                            capacityDemandFor(seeds[alt].candidate) * 0.80,
                            settings.areaPerSupportMm2 * 0.85,
                        );
                        if (nextDemand > demandCap) {
                            return false;
                        }
                        addedDemand.set(alt, nextDemand);
                    }
                    return true;
                };

                const triedOrder = new Set<number>();
                for (let oi = 0; oi < order.length; oi++) {
                    const entry = order[oi];
                    if (triedOrder.has(entry.idx)) continue;

                    let pruneTargetIdx = -1;
                    let protectedSnapped = false;
                    if (entry.snapped) {
                        for (let oj = oi + 1; oj < order.length; oj++) {
                            const altEntry = order[oj];
                            if (altEntry.snapped || triedOrder.has(altEntry.idx)) continue;
                            const maxLoad = Math.max(altEntry.load, entry.load, 1e-9);
                            if (Math.abs(altEntry.load - entry.load) > 0.25 * maxLoad) break;
                            protectedSnapped = true;
                            triedOrder.add(altEntry.idx);
                            if (isSafeToPruneSeed(altEntry.idx)) {
                                pruneTargetIdx = altEntry.idx;
                                break;
                            }
                        }
                    }

                    if (pruneTargetIdx < 0) {
                        triedOrder.add(entry.idx);
                        if (protectedSnapped || !isSafeToPruneSeed(entry.idx)) continue;
                        pruneTargetIdx = entry.idx;
                    }

                    prunedSet.add(seeds[pruneTargetIdx].candidate);
                    seeds.splice(pruneTargetIdx, 1);
                    cellStats = computeVoronoi();
                    removedAny = true;
                    break;
                }
            }

            if (seeds.length < beforePassBCount && cvtSamples.length > 0) {
                const postMovable = seeds.map((s) => s.prunable);
                if (postMovable.some(Boolean)) {
                    const moved = cvtRepositionPoints(
                        seeds.map((s) => s.candidate.tipPos),
                        cvtSamples,
                        2,
                        2,
                        postMovable,
                        angleBridgeRadiusMm,
                    );
                    for (let j = 0; j < seeds.length; j++) {
                        if (!postMovable[j]) continue;
                        const p = moved[j];
                        seeds[j].candidate.tipPos = { x: p.x, y: p.y, z: p.z };
                        seeds[j].candidate.zHeight = p.z;
                    }
                    cellStats = computeVoronoi();
                }
            }
        }

        // Record each surviving seed's exact Voronoi cell area so Pass C knows
        // the true per-contact peel load (rather than the nominal 10 mm² grid stamp).
        // For gridded 2D cantilevered sheets (>= max(4, min(6, gridAreaThresholdMm2)),
        // width >= 0.85 mm, >= 3 seeds), Pass B already solved voxel Voronoi coverage,
        // so Pass C must not re-prune same-sheet perimeter pairs.
        const isProtected2DSheet = seeds.length >= 3
            && (region.areaMm2 ?? 0) >= Math.max(4.0, Math.min(6.0, settings.gridAreaThresholdMm2))
            && erodeFootprint(fp).count > 0
            && computeFootprintMinorWidthMm(fp) >= 0.85;
        for (let j = 0; j < seeds.length; j++) {
            const c = seeds[j].candidate;
            const prev = effectiveAreaByCandidate.get(c) ?? 0;
            effectiveAreaByCandidate.set(c, Math.max(prev, cellStats[j].areaMm2));
            if (cellStats[j].tractionDemandMm2 > 0) {
                const prevDemand = voronoiDemandByCandidate.get(c) ?? 0;
                voronoiDemandByCandidate.set(c, prevDemand + cellStats[j].tractionDemandMm2);
            }
            if (isProtected2DSheet) largeRegionOwnerByCandidate.set(c, region.id);
        }
    }

    // Pass C: Global Cross-Region Traction-Voronoi Pruning (Cao et al. 2025).
    // Sculpted features (noses, jaws, ears, pauldrons) frequently fragment into
    // many small neighboring overhang regions whose micro-contacts (`o*`) and
    // tight perimeter rings (`fill-*`) sit 0.8–2.2 mm apart carrying <1 mm² each
    // against an ~8–10 mm² tip budget. Evaluate one global surface neighborhood
    // across all surviving candidates:
    // - Never prune discrete islands (`voxel`/`minima`/`intersection`),
    //   stabilization/reinforcement, `nearBase` flat sole anchors, or Pass-A adds.
    // - Never chain-prune (any contact that absorbs a neighbor becomes a locked
    //   anchor so every pruned point stays strictly within reach of a survivor).
    const working = candidates.filter((c) => !prunedSet.has(c));
    working.push(...addedCandidates);
    const addedSet = new Set(addedCandidates);
    let globalPruned = 0;

    if (working.length > 1) {
        const n = working.length;
        const kept = new Uint8Array(n);
        kept.fill(1);
        const isAnchor = new Uint8Array(n);
        const carriesMeasuredDemand = new Uint8Array(n);
        const accumArea = new Float64Array(n);
        const accumDemand = new Float64Array(n);
        const normX = new Float64Array(n);
        const normY = new Float64Array(n);
        const normZ = new Float64Array(n);
        const rawNormX = new Float64Array(n);
        const rawNormY = new Float64Array(n);
        const rawNormZ = new Float64Array(n);

        for (let i = 0; i < n; i++) {
            const c = working[i];
            const hardProtected = c.source !== 'overhang'
                || Boolean(c.nearBase)
                || Boolean(c.isStart)
                || Boolean(c.interior)
                || downwardLoadProtected.has(c)
                || addedSet.has(c);
            if (hardProtected) isAnchor[i] = 1;

            const measured = effectiveAreaByCandidate.get(c);
            if (measured !== undefined) {
                accumArea[i] = measured;
            } else if (c.source === 'overhang') {
                accumArea[i] = Math.max(0.05, Math.min(c.islandAreaMm2, settings.areaPerSupportMm2));
            } else {
                accumArea[i] = Math.max(0.1, Math.min(c.islandAreaMm2, 4.0));
            }
            const measuredDemand = voronoiDemandByCandidate.get(c);
            if (measuredDemand !== undefined) {
                carriesMeasuredDemand[i] = 1;
                accumDemand[i] = measuredDemand;
            } else {
                accumDemand[i] = accumArea[i]
                    * stefanTractionFactorAt(profile, c.tipPos.x, c.tipPos.y, c.tipPos.z, settings.areaPerSupportMm2);
            }

            const tn = c.tipNormal ?? { x: 0, y: 0, z: -1 };
            const nLen = Math.hypot(tn.x, tn.y, tn.z) || 1;
            normX[i] = tn.x / nLen;
            normY[i] = tn.y / nLen;
            normZ[i] = tn.z / nLen;

            const sn = c.surfaceNormal ?? tn;
            const sLen = Math.hypot(sn.x, sn.y, sn.z) || 1;
            rawNormX[i] = sn.x / sLen;
            rawNormY[i] = sn.y / sLen;
            rawNormZ[i] = sn.z / sLen;
        }

        // Spatial 3D bucket (3.0 mm cells) for O(N·k) neighborhood lookup.
        const bucketSize = 3.0;
        const bucketKey = (bx: number, by: number, bz: number) =>
            `${bx},${by},${bz}`;
        const buckets = new Map<string, number[]>();
        for (let i = 0; i < n; i++) {
            const p = working[i].tipPos;
            const key = bucketKey(
                Math.floor(p.x / bucketSize),
                Math.floor(p.y / bucketSize),
                Math.floor(p.z / bucketSize),
            );
            const list = buckets.get(key);
            if (list) list.push(i);
            else buckets.set(key, [i]);
        }

        // Prune smallest-load, highest-Z overhang contacts first so lower leading
        // edges and higher-area anchors naturally survive as the covering hosts.
        // Break equal-demand / equal-Z ties by symmetric radial distance from XY centroid.
        let workCx = 0;
        let workCy = 0;
        for (let i = 0; i < n; i++) {
            workCx += working[i].tipPos.x;
            workCy += working[i].tipPos.y;
        }
        workCx /= n;
        workCy /= n;
        const workR2 = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            const dx = working[i].tipPos.x - workCx;
            const dy = working[i].tipPos.y - workCy;
            workR2[i] = dx * dx + dy * dy;
        }
        const order: number[] = [];
        for (let i = 0; i < n; i++) {
            if (!isAnchor[i]) order.push(i);
        }
        order.sort((a, b) =>
            (Math.abs(accumDemand[a] - accumDemand[b]) > 1e-4 ? accumDemand[a] - accumDemand[b] : 0)
            || (Math.abs(working[b].tipPos.z - working[a].tipPos.z) > 1e-4 ? working[b].tipPos.z - working[a].tipPos.z : 0)
            || (Math.abs(workR2[a] - workR2[b]) > 1e-4 ? workR2[a] - workR2[b] : 0)
            || working[a].id.localeCompare(working[b].id),
        );

        const tryPruneCandidateInPassC = (i: number): boolean => {
            if (!kept[i] || isAnchor[i]) return false;
            const c = working[i];
            const p = c.tipPos;
            const absNz = c.synthesisRegime === 'edge-bisector'
                ? Math.min(1, Math.abs(rawNormZ[i]))
                : Math.min(1, Math.max(Math.abs(rawNormZ[i]), Math.abs(normZ[i])));
            const angleDeg = (Math.acos(absNz) * 180) / Math.PI;
            const ownerI = largeRegionOwnerByCandidate.get(c);
            const isSheetPerimeter = ownerI !== undefined && c.id.startsWith('fill-');
            const reachFactor = isSheetPerimeter ? 0.72 : 0.90;
            const reachMm = bridgeRadiusForAngleDeg(angleDeg) * reachFactor;
            const reachSq = reachMm * reachMm;
            const sameSheetFillReachSq = 1.75 * 1.75;

            const bx = Math.floor(p.x / bucketSize);
            const by = Math.floor(p.y / bucketSize);
            const bz = Math.floor(p.z / bucketSize);

            let bestHost = -1;
            let bestDistSq = Infinity;

            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const list = buckets.get(bucketKey(bx + dx, by + dy, bz + dz));
                        if (!list) continue;
                        for (const k of list) {
                            if (k === i || !kept[k]) continue;
                            const hk = working[k];
                            if (Boolean(hk.interior) !== Boolean(c.interior)) continue;
                            const sameOwnedSheet = ownerI !== undefined && ownerI === largeRegionOwnerByCandidate.get(hk);
                            // Inside a gridded 2D sheet, Pass B already solved
                            // voxel Voronoi coverage — only prune tightly
                            // clustered `fill-*` doublets here.
                            if (sameOwnedSheet && !(isSheetPerimeter && hk.id.startsWith('fill-'))) continue;
                            if (
                                growthProtected.has(c)
                                && hk.tipPos.z < p.z - 0.05
                                && Math.hypot(p.x - hk.tipPos.x, p.y - hk.tipPos.y) > 1.25
                            ) {
                                continue;
                            }
                            // Only a same-level or slightly lower tip can cover c
                            // (lower Z prints first — never drop a leading edge for a higher tip;
                            // also block absorption across empty air saddles between spike tips).
                            const zDiff = p.z - hk.tipPos.z;
                            if (zDiff < -0.25 || zDiff > 2.2) continue;

                            const ddx = p.x - hk.tipPos.x;
                            const ddy = p.y - hk.tipPos.y;
                            const hDistSq = ddx * ddx + ddy * ddy;
                            const effectiveReachSq = sameOwnedSheet ? Math.min(reachSq, sameSheetFillReachSq) : reachSq;
                            if (hDistSq > effectiveReachSq) continue;
                            const dist3Sq = hDistSq + zDiff * zDiff;
                            if (dist3Sq > effectiveReachSq) continue;

                            if (
                                mesh
                                && dist3Sq > 0.25 * 0.25
                                && !hasSolidSurfaceBridge(mesh, p, hk.tipPos, {
                                    aNormal: { x: rawNormX[i], y: rawNormY[i], z: rawNormZ[i] },
                                    bNormal: { x: rawNormX[k], y: rawNormY[k], z: rawNormZ[k] },
                                })
                            ) {
                                continue;
                            }

                            // Must lie on the same underside surface (allowing micro-facet sculpt jitter
                            // while blocking opposite faces of thin walls).
                            const dotTip = normX[i] * normX[k] + normY[i] * normY[k] + normZ[i] * normZ[k];
                            const dotRaw = rawNormX[i] * rawNormX[k] + rawNormY[i] * rawNormY[k] + rawNormZ[i] * rawNormZ[k];
                            if (Math.max(dotTip, dotRaw) < 0.70 || dotRaw < -0.20) continue;

                            // Capacity check: host and absorbed cell stay under break
                            // load (and user density ceiling on owned 2D sheets).
                            const maxHostDemand = ownerI !== undefined
                                ? Math.min(capacityDemandFor(working[k]) * 0.85, settings.areaPerSupportMm2 * 0.95)
                                : capacityDemandFor(working[k]) * 0.85;
                            if (accumDemand[k] + accumDemand[i] > maxHostDemand) continue;

                            // Prefer already-anchored/discrete hosts, then snapped micro-attractors, then closest distance.
                            const hostWeight = isAnchor[k] ? 0.65 : (hk.snappedMicroIslandId ? 0.75 : 1.0);
                            const weightedDistSq = dist3Sq * hostWeight;
                            if (weightedDistSq < bestDistSq) {
                                bestDistSq = weightedDistSq;
                                bestHost = k;
                            }
                        }
                    }
                }
            }

            if (bestHost >= 0) {
                kept[i] = 0;
                isAnchor[bestHost] = 1;
                accumArea[bestHost] += accumArea[i];
                accumDemand[bestHost] += accumDemand[i];
                if (carriesMeasuredDemand[i] === 1) carriesMeasuredDemand[bestHost] = 1;
                globalPruned++;
                return true;
            }
            return false;
        };

        const hasNearTieUnsnappedNeighbor = (i: number): boolean => {
            const c = working[i];
            const p = c.tipPos;
            const bx = Math.floor(p.x / bucketSize);
            const by = Math.floor(p.y / bucketSize);
            const bz = Math.floor(p.z / bucketSize);
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const list = buckets.get(bucketKey(bx + dx, by + dy, bz + dz));
                        if (!list) continue;
                        for (const k of list) {
                            if (k === i || !kept[k] || isAnchor[k]) continue;
                            const hk = working[k];
                            if (hk.snappedMicroIslandId || !hk.id.startsWith('grid-')) continue;
                            if (Boolean(hk.interior) !== Boolean(c.interior)) continue;
                            const maxD = Math.max(accumDemand[k], accumDemand[i], 1e-9);
                            if (Math.abs(accumDemand[k] - accumDemand[i]) <= 0.25 * maxD) {
                                return true;
                            }
                        }
                    }
                }
            }
            return false;
        };

        const deferredSnapped: number[] = [];
        for (const i of order) {
            if (!kept[i] || isAnchor[i]) continue;
            if (working[i].snappedMicroIslandId && hasNearTieUnsnappedNeighbor(i)) {
                deferredSnapped.push(i);
                continue;
            }
            tryPruneCandidateInPassC(i);
        }
        for (const i of deferredSnapped) {
            tryPruneCandidateInPassC(i);
        }

        if (globalPruned > 0) {
            const finalCandidates: CandidatePoint[] = [];
            for (let i = 0; i < n; i++) {
                if (!kept[i]) continue;
                const c = working[i];
                if (carriesMeasuredDemand[i] === 1) stampPeelDemand(c, accumDemand[i]);
                finalCandidates.push(c);
            }
            stampDiscretePeelDemand(finalCandidates);
            return {
                candidates: finalCandidates,
                stats: {
                    representativeLayers: profile.layers.length,
                    peakCrossSectionMm2: profile.peakAreaMm2,
                    added: addedCandidates.length,
                    pruned: prunedSet.size + globalPruned,
                },
                profile,
                ...(cvtMovedCandidates.size > 0 ? { cvtMovedCandidates: Array.from(cvtMovedCandidates) } : {}),
            };
        }
    }

    if (prunedSet.size === 0 && addedCandidates.length === 0) {
        for (const c of candidates) {
            const units = voronoiDemandByCandidate.get(c);
            if (units !== undefined) stampPeelDemand(c, units);
        }
        stampDiscretePeelDemand(candidates);
        return {
            candidates,
            stats: {
                representativeLayers: profile.layers.length,
                peakCrossSectionMm2: profile.peakAreaMm2,
                added: 0,
                pruned: 0,
            },
            profile,
            ...(cvtMovedCandidates.size > 0 ? { cvtMovedCandidates: Array.from(cvtMovedCandidates) } : {}),
        };
    }

    for (const c of working) {
        const units = voronoiDemandByCandidate.get(c);
        if (units !== undefined) stampPeelDemand(c, units);
    }
    stampDiscretePeelDemand(working);
    return {
        candidates: working,
        stats: {
            representativeLayers: profile.layers.length,
            peakCrossSectionMm2: profile.peakAreaMm2,
            added: addedCandidates.length,
            pruned: prunedSet.size,
        },
        profile,
        ...(cvtMovedCandidates.size > 0 ? { cvtMovedCandidates: Array.from(cvtMovedCandidates) } : {}),
    };
}
