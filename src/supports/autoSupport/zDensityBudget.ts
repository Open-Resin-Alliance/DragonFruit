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
    /** Structural upper headroom for FEA/force-budget & stress-reinforce densification, decoupled from diluted `nBase`. */
    nMaxStructural: number;
    nZTarget: number;
    /** De-densification floor for Pass-B/C pruning, decoupled from inflated `nBase` when XY shadow count is smaller. */
    nDeDensifyFloor: number;
    regionMeanZ: number;
    zNorm: number;
}

export interface ComputeRegionDensityBudgetInput {
    nBase: number;
    nTopo: number;
    regionMeanZ: number;
    zMin: number;
    zMax: number;
    /** Optional region surface/projected area (mm²) for preset-scaled structural headroom decoupled from diluted `nBase`. */
    regionAreaMm2?: number;
    /** Optional preset area per support (mm²) for preset-level structural density scaling. */
    areaPerSupportMm2?: number;
    /** Optional elevated ungrounded column-base pad context (e.g. raised limb sole). */
    columnBase?: {
        peakPreMergeAreaMm2: number;
        padAreaShare: number;
        minPackingSpacingMm?: number;
    };
    /** Optional slope-safe XY shadow base contact estimate for decoupling de-densification floors from inflated `nBase`. */
    nShadowBase?: number;
}

/** Structural headroom multiplier over preset-level area density (`area / areaPerSupportMm2`). */
const STRUCTURAL_HEADROOM_AREA_MULTIPLIER = 1.5;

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
 * Calibrated intra-region Z spacing multiplier for curved overhangs:
 * denser (smaller spacing multiplier) near the lowest Z of the region / model,
 * smoothly relaxing toward upper Z via Hermite smoothstep without abrupt jumps.
 *
 * Returns a spacing multiplier in `[0.84, 1.16]` (neutral `1.0` when the
 * region has negligible Z span `< 0.5 mm`).
 */
export function intraRegionZSpacingScale(
    zMm: number,
    regionMinZ: number,
    regionMaxZ: number,
    modelMinZ = regionMinZ,
    modelHeightMm = 0,
): number {
    const regionZSpan = Math.max(0, regionMaxZ - regionMinZ);
    if (!Number.isFinite(zMm) || regionZSpan < 0.5) return 1.0;

    const u = Math.min(1, Math.max(0, (zMm - regionMinZ) / regionZSpan));
    const smoothU = u * u * (3 - 2 * u);

    const spanT = Math.min(1, Math.max(0, (regionZSpan - 0.5) / 5.5));
    const spanSmooth = spanT * spanT * (3 - 2 * spanT);
    const baseAmp = 0.16 * spanSmooth;

    let scale = (1 - baseAmp) + (2 * baseAmp) * smoothU;

    if (modelHeightMm > 1e-3 && Number.isFinite(modelMinZ)) {
        const zGlobalNorm = computeZNorm(zMm, modelMinZ, modelMinZ + modelHeightMm);
        scale += (zGlobalNorm - 0.5) * 0.08;
    }

    return Math.min(1.16, Math.max(0.84, scale));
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

    if (input.columnBase !== undefined) {
        const wZ = 1.15;
        const sMin = Math.max(1.20, input.columnBase.minPackingSpacingMm ?? 1.25);
        const packingCap = input.regionAreaMm2 !== undefined && Number.isFinite(input.regionAreaMm2) && input.regionAreaMm2 > 0
            ? Math.max(nBase, Math.floor(input.regionAreaMm2 / (0.65 * sMin * sMin)))
            : nBase;
        const structuralFromArea =
            input.regionAreaMm2 !== undefined
            && Number.isFinite(input.regionAreaMm2)
            && input.regionAreaMm2 > 0
            && input.areaPerSupportMm2 !== undefined
            && Number.isFinite(input.areaPerSupportMm2)
            && input.areaPerSupportMm2 > 0
                ? Math.ceil((input.regionAreaMm2 / input.areaPerSupportMm2) * STRUCTURAL_HEADROOM_AREA_MULTIPLIER * wZ)
                : 0;
        const attribAreaMm2 = Math.max(
            input.regionAreaMm2 ?? 0,
            input.columnBase.peakPreMergeAreaMm2 * Math.min(1, Math.max(0, input.columnBase.padAreaShare)),
        );
        const structuralFromColumn =
            input.areaPerSupportMm2 !== undefined
            && Number.isFinite(input.areaPerSupportMm2)
            && input.areaPerSupportMm2 > 0
                ? Math.min(
                    packingCap,
                    Math.ceil((attribAreaMm2 / input.areaPerSupportMm2) * STRUCTURAL_HEADROOM_AREA_MULTIPLIER * 1.15),
                )
                : nBase;
        const nMin = nBase <= 4
            ? nBase
            : Math.max(nTopo, Math.max(Math.ceil(0.80 * nBase), Math.round(0.85 * nBase)));
        const rawColMax = nBase <= 4
            ? Math.min(packingCap, nBase + 2)
            : Math.min(packingCap, Math.max(Math.floor(1.20 * nBase), Math.round(1.15 * nBase)));
        const nMax = Math.max(nMin, rawColMax);
        const nZTarget = Math.min(nMax, Math.max(nMin, Math.round(nBase * 1.15)));
        const nMaxStructural = Math.max(
            nMax,
            Math.min(packingCap, Math.max(structuralFromArea, structuralFromColumn)),
        );
        return {
            nBase,
            nTopo,
            nMin,
            nMax,
            nMaxStructural,
            nZTarget,
            nDeDensifyFloor: nZTarget,
            regionMeanZ: input.regionMeanZ,
            zNorm,
        };
    }

    const wZ = 1.15 - 0.30 * zNorm;

    const structuralFromArea =
        input.regionAreaMm2 !== undefined
        && Number.isFinite(input.regionAreaMm2)
        && input.regionAreaMm2 > 0
        && input.areaPerSupportMm2 !== undefined
        && Number.isFinite(input.areaPerSupportMm2)
        && input.areaPerSupportMm2 > 0
            ? Math.ceil((input.regionAreaMm2 / input.areaPerSupportMm2) * STRUCTURAL_HEADROOM_AREA_MULTIPLIER * wZ)
            : 0;

    if (nBase <= 4) {
        return {
            nBase,
            nTopo,
            nMin: nBase,
            nMax: nBase,
            nMaxStructural: Math.max(nBase, structuralFromArea),
            nZTarget: nBase,
            nDeDensifyFloor: nBase,
            regionMeanZ: input.regionMeanZ,
            zNorm,
        };
    }

    const rawMin = Math.max(Math.ceil(0.80 * nBase), Math.round(0.85 * nBase));
    const rawMax = Math.min(Math.floor(1.20 * nBase), Math.round(1.15 * nBase));
    const nMin = Math.max(nTopo, rawMin);
    const nMax = Math.max(nMin, rawMax);
    const nMaxStructural = Math.max(nMax, structuralFromArea);
    const nZTarget = Math.min(nMax, Math.max(nMin, Math.round(nBase * wZ)));
    let nDeDensifyFloor = nZTarget;
    if (
        input.nShadowBase !== undefined
        && Number.isFinite(input.nShadowBase)
        && nBase > 1.12 * input.nShadowBase
    ) {
        const shadowBase = Math.max(1, input.nShadowBase);
        const shadowTarget = Math.round(shadowBase * wZ);
        const shadowMin = Math.ceil(0.85 * shadowBase);
        nDeDensifyFloor = Math.max(nTopo, Math.min(nZTarget, Math.max(shadowMin, shadowTarget)));
    }

    return {
        nBase,
        nTopo,
        nMin,
        nMax,
        nMaxStructural,
        nZTarget,
        nDeDensifyFloor,
        regionMeanZ: input.regionMeanZ,
        zNorm,
    };
}
