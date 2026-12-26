import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type {
    LatticeColumn,
    LatticeFootprintSample,
    LatticeGenerationInput,
    LatticeParams,
    LatticeScaffold,
} from './types';

const DEFAULT_MIN_HEADROOM_MM = 1.2;
const MAX_FOOTPRINT_SAMPLES = 250_000;

export function normalizeLatticeParams(input: Partial<LatticeParams>): LatticeParams {
    const num = (value: unknown, fallback: number, min: number, max: number) => {
        const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
        return Math.min(max, Math.max(min, n));
    };
    const spacingXYMm = num(input.spacingXYMm, 5, 2, 20);
    return {
        spacingXYMm,
        spacingZMm: num(input.spacingZMm, Math.max(3, spacingXYMm * 1.2), 2, 30),
        pillarBottomDiameterMm: num(input.pillarBottomDiameterMm, 1.4, 0.5, 4),
        rootDiameterMm: num(input.rootDiameterMm, 2.0, 0.6, 6),
        rootDiskHeightMm: num(input.rootDiskHeightMm, 0.5, 0.1, 2),
        rootConeHeightMm: num(input.rootConeHeightMm, 1.0, 0.1, 4),
        tipLengthMm: num(input.tipLengthMm, 2.5, 0.5, 8),
        heightFraction: num(input.heightFraction, 0.8, 0.2, 1),
    };
}

/**
 * Collect a bounded, deterministic sample set from the support-needing islands.
 * Interior islands are excluded because a plate-rooted lattice cannot enter a cavity.
 */
export function collectLatticeFootprintSamples(
    islands: readonly DetectedIsland[],
): LatticeFootprintSample[] {
    const rawCount = islands.reduce((sum, island) => {
        if (island.interior) return sum;
        const voxels = island.contactVoxels?.count ?? 0;
        const loops = island.perimeterLoops?.reduce((n, loop) => n + loop.length, 0) ?? 0;
        return sum + voxels + loops + 1;
    }, 0);
    const stride = Math.max(1, Math.ceil(rawCount / MAX_FOOTPRINT_SAMPLES));
    const samples: LatticeFootprintSample[] = [];
    let cursor = 0;
    for (const island of islands) {
        if (island.interior) continue;
        const before = samples.length;
        const voxels = island.contactVoxels;
        if (voxels && voxels.count > 0) {
            for (let i = 0; i < voxels.count; i += 1) {
                cursor += 1;
                if (cursor % stride !== 0) continue;
                const z = voxels.z ? voxels.z[i] : island.contact.z;
                samples.push({ x: voxels.xy[i * 2]!, y: voxels.xy[i * 2 + 1]!, z });
            }
        }
        if (island.perimeterLoops) {
            for (const loop of island.perimeterLoops) {
                for (const point of loop) {
                    cursor += 1;
                    if (cursor % stride !== 0) continue;
                    samples.push({ x: point[0], y: point[1], z: point[2] });
                }
            }
        }
        if (samples.length === before && island.contact) {
            samples.push({ x: island.contact.x, y: island.contact.y, z: island.contact.z });
        }
    }
    return samples;
}

function keyOf(i: number, j: number): string {
    return `${i}:${j}`;
}

export function generateLatticeScaffold(input: LatticeGenerationInput): LatticeScaffold | null {
    const params = normalizeLatticeParams(input.params);
    const samples = input.samples;
    if (samples.length === 0) return null;

    const spacing = params.spacingXYMm;
    const worstCellDistance = spacing * 0.82;
    const nearest = new Map<string, {
        i: number;
        j: number;
        x: number;
        y: number;
        z: number;
        dist2: number;
    }>();

    // Assign each footprint sample to its nearest plate-anchored grid node (and
    // direct neighbours within the coverage radius so sloped boundaries are included).
    for (const sample of samples) {
        const ci = Math.round(sample.x / spacing);
        const cj = Math.round(sample.y / spacing);
        for (let di = -1; di <= 1; di += 1) {
            for (let dj = -1; dj <= 1; dj += 1) {
                const i = ci + di;
                const j = cj + dj;
                const x = i * spacing;
                const y = j * spacing;
                const dist2 = (sample.x - x) ** 2 + (sample.y - y) ** 2;
                if (dist2 > worstCellDistance ** 2 && (di !== 0 || dj !== 0)) continue;
                const key = keyOf(i, j);
                const existing = nearest.get(key);
                if (!existing || dist2 < existing.dist2) {
                    nearest.set(key, { i, j, x, y, z: sample.z, dist2 });
                }
            }
        }
    }

    const rootTopZ = params.rootDiskHeightMm + params.rootConeHeightMm;
    const minHeadroom = input.coverageFlags?.minHeadroomMm ?? DEFAULT_MIN_HEADROOM_MM;
    const minLatticeHeightMm = Math.max(1.0, Math.min(spacing * 0.5, minHeadroom));

    const candidates: Array<{
        i: number; j: number; x: number; y: number; ceilingZ: number; targetZ: number;
    }> = [];
    for (const node of nearest.values()) {
        const ceilingZ = node.z;
        const available = ceilingZ - params.tipLengthMm - 0.35 - rootTopZ;
        if (available < minLatticeHeightMm) continue;
        const targetZ = rootTopZ + available * params.heightFraction;
        if (targetZ <= rootTopZ + 0.5) continue;
        candidates.push({ i: node.i, j: node.j, x: node.x, y: node.y, ceilingZ, targetZ });
    }
    if (candidates.length === 0) return null;

    const maxTarget = candidates.reduce((max, node) => Math.max(max, node.targetZ), rootTopZ);
    const levels = Math.max(1, Math.ceil((maxTarget - rootTopZ) / params.spacingZMm));
    const cellHeightMm = Math.max(0.5, (maxTarget - rootTopZ) / levels);

    const columns: LatticeColumn[] = [];
    for (const candidate of candidates) {
        const span = candidate.targetZ - rootTopZ;
        let tiers = Math.floor((span + 1e-6) / cellHeightMm);
        let topZ = rootTopZ + tiers * cellHeightMm;
        // Collision trim: keep the highest clear tier when a column runs into
        // a wall or the model above the sampled contact.
        if (input.columnBlocked) {
            while (tiers > 0 && input.columnBlocked(candidate.x, candidate.y, rootTopZ, topZ)) {
                tiers -= 1;
                topZ = rootTopZ + tiers * cellHeightMm;
            }
        }
        if (tiers < 1) continue;
        columns.push({
            i: candidate.i,
            j: candidate.j,
            x: candidate.x,
            y: candidate.y,
            tiers,
            topZ,
        });
    }
    if (columns.length === 0) return null;
    columns.sort((a, b) => (a.j - b.j) || (a.i - b.i));

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = 0;
    for (const column of columns) {
        minX = Math.min(minX, column.x);
        minY = Math.min(minY, column.y);
        maxX = Math.max(maxX, column.x);
        maxY = Math.max(maxY, column.y);
        maxZ = Math.max(maxZ, column.topZ);
    }

    return {
        id: input.id,
        modelId: input.modelId,
        mode: input.mode,
        params,
        cellHeightMm,
        columns,
        gridOrigin: { x: 0, y: 0, z: 0 },
        bounds: { minX, minY, maxX, maxY, maxZ },
    };
}

/** Nearest lattice column for a contact, preferring one that still leaves a leader gap. */
export function findLatticeColumn(
    scaffold: LatticeScaffold,
    x: number,
    y: number,
): LatticeColumn | null {
    let best: LatticeColumn | null = null;
    let bestDist = Infinity;
    for (const column of scaffold.columns) {
        if (column.tiers < 1) continue;
        const dist = (column.x - x) ** 2 + (column.y - y) ** 2;
        if (dist < bestDist) {
            bestDist = dist;
            best = column;
        }
    }
    return best;
}
