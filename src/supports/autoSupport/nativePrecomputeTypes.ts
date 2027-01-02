import type { ColumnClearanceMapSnapshot } from '@/supports/PlacementLogic/Pathfinding/ColumnClearanceMap';

/** World-space quantized distance grid matching `SDFCache.cellSize`. */
export interface NativeSdfGridSnapshot {
    cellSizeMm: number;
    minQx: number;
    minQy: number;
    minQz: number;
    nx: number;
    ny: number;
    nz: number;
    values: Float32Array;
}

export interface NativeColumnMapPrecompute {
    clearanceMm: number;
    snapshot: ColumnClearanceMapSnapshot;
}

export interface NativePrecomputeDiagnostics {
    /** True when this run reused a cached main/Rust precompute instead of building it. */
    cacheHit: boolean;
    /** Rust precompute build time on a cache miss. */
    nativeBuildMs?: number;
    sdfGrid: boolean;
    columnMapCount: number;
}

/** Native geometry artifacts handed to an auto-support worker run. */
export interface NativeAutoSupportPrecompute {
    /** Rust precompute cache identity used by native geometry query RPCs. */
    cacheKey: string;
    sdfGrid?: NativeSdfGridSnapshot;
    columnMaps: NativeColumnMapPrecompute[];
    diagnostics?: NativePrecomputeDiagnostics;
}
