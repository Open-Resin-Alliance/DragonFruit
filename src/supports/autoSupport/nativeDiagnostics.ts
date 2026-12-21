/**
 * Per-run worker diagnostics for native accelerator use. Kept separate from
 * deterministic plan data: these counters are copied into `timings.native` and
 * the forest report's `speed` diagnostics, never into support geometry.
 */
import type { NativeAutoSupportPrecompute } from './nativePrecomputeTypes';

export interface NativeRunDiagnosticsSnapshot {
    precomputeCacheHit?: boolean;
    nativePrecomputeBuildMs?: number;
    sdfGridPrecomputed?: boolean;
    sdfGridInstalled: boolean;
    columnMapsPrecomputed?: number;
    columnMapsInstalled: number;
    nativeSolverEnabled: boolean;
    frameNativeCalls: number;
    frameJsFallbacks: number;
    frameNativeSolveMs: number;
    branchConeNativeCalls: number;
    branchConeJsFallbacks: number;
    branchConeNativeSolveMs: number;
}

function freshDiagnostics(): NativeRunDiagnosticsSnapshot {
    return {
        sdfGridInstalled: false,
        columnMapsInstalled: 0,
        nativeSolverEnabled: false,
        frameNativeCalls: 0,
        frameJsFallbacks: 0,
        frameNativeSolveMs: 0,
        branchConeNativeCalls: 0,
        branchConeJsFallbacks: 0,
        branchConeNativeSolveMs: 0,
    };
}

let current: NativeRunDiagnosticsSnapshot = freshDiagnostics();

export function resetNativeRunDiagnostics(): void {
    current = freshDiagnostics();
}

export function noteNativePrecomputeInstalled(
    precompute: NativeAutoSupportPrecompute,
    installed: { sdfGridInstalled: boolean; columnMapsInstalled: number },
): void {
    current.precomputeCacheHit = precompute.diagnostics?.cacheHit;
    current.nativePrecomputeBuildMs = precompute.diagnostics?.nativeBuildMs;
    current.sdfGridPrecomputed = precompute.diagnostics?.sdfGrid;
    current.sdfGridInstalled = installed.sdfGridInstalled;
    current.columnMapsPrecomputed = precompute.diagnostics?.columnMapCount;
    current.columnMapsInstalled = installed.columnMapsInstalled;
}

export function setNativeSolverDiagnosticsEnabled(enabled: boolean): void {
    current.nativeSolverEnabled = enabled;
}

export function noteNativeFrameSolve(usedNative: boolean, solveMs = 0): void {
    if (usedNative) {
        current.frameNativeCalls += 1;
        current.frameNativeSolveMs += solveMs;
    } else {
        current.frameJsFallbacks += 1;
    }
}

export function noteNativeBranchCone(usedNative: boolean, solveMs = 0): void {
    if (usedNative) {
        current.branchConeNativeCalls += 1;
        current.branchConeNativeSolveMs += solveMs;
    } else {
        current.branchConeJsFallbacks += 1;
    }
}

export function getNativeRunDiagnostics(): NativeRunDiagnosticsSnapshot {
    return { ...current };
}
