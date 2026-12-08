/**
 * Linear-Z density weighting and bounded per-region contact envelope (`±15%`).
 *
 * Keeps Option 2B spacing as the neutral mid-height baseline while shifting
 * contact retention linearly from `+15%` near the build plate (`z_norm = 0`)
 * to `-15%` near the model top (`z_norm = 1`), and strictly caps both
 * densification and de-densification within `[nMin, nMax]` (`[N, N]` for
 * small tendrils `nBase <= 4`).
 */

export interface ZRange {
    zMin: number;
    zMax: number;
}

export interface RegionDensityBudget {
    nBase: number;
    nTopo: number;
    nMin: number;
    nMax: number;
    nZTarget: number;
    regionMeanZ: number;
    zNorm: number;
}

export interface ComputeRegionDensityBudgetInput {
    nBase: number;
    nTopo: number;
    regionMeanZ: number;
    zMin: number;
    zMax: number;
}

/** Normalized vertical height `z_norm in [0, 1]` with `max(H, 10 mm)` guard. */
export function computeZNorm(z: number, zMin: number, zMax: number): number {
    const height = Math.max(zMax - zMin, 10.0);
    const raw = (z - zMin) / height;
    if (!Number.isFinite(raw)) return 0.5;
    if (raw <= 0) return 0;
    if (raw >= 1) return 1;
    return raw;
}

/** Linear-Z retention/density multiplier `w_Z(z) = 1.15 - 0.30 * z_norm` in `[0.85, 1.15]`. */
export function linearZDensityWeight(z: number, zMin: number, zMax: number): number {
    return 1.15 - 0.30 * computeZNorm(z, zMin, zMax);
}

/**
 * Bounded per-region integer contact envelope `[nMin, nMax]` and linear-Z
 * target `nZTarget` from the initial Option 2B base count `nBase` and
 * topological floor `nTopo`.
 *
 * Guarantees `[N, N]` for small tendrils (`nBase <= 4`) so downstream passes
 * neither pile clustered flank tips onto small features nor under-support them.
 */
export function computeRegionDensityBudget(
    input: ComputeRegionDensityBudgetInput,
): RegionDensityBudget {
    const nBase = Math.max(1, Math.round(input.nBase));
    const nTopo = Math.max(1, Math.min(nBase, Math.round(input.nTopo)));
    const zNorm = computeZNorm(input.regionMeanZ, input.zMin, input.zMax);
    const wZ = 1.15 - 0.30 * zNorm;

    if (nBase <= 4) {
        return {
            nBase,
            nTopo,
            nMin: nBase,
            nMax: nBase,
            nZTarget: nBase,
            regionMeanZ: input.regionMeanZ,
            zNorm,
        };
    }

    const rawMin = Math.max(Math.ceil(0.80 * nBase), Math.round(0.85 * nBase));
    const rawMax = Math.min(Math.floor(1.20 * nBase), Math.round(1.15 * nBase));
    const nMin = Math.max(nTopo, rawMin);
    const nMax = Math.max(nMin, rawMax);
    const nZTarget = Math.min(nMax, Math.max(nMin, Math.round(nBase * wZ)));

    return {
        nBase,
        nTopo,
        nMin,
        nMax,
        nZTarget,
        regionMeanZ: input.regionMeanZ,
        zNorm,
    };
}
