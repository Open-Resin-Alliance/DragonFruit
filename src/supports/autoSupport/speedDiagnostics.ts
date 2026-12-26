/**
 * Main-thread speed diagnostic assembly for an auto-support run.
 *
 * Wall-clock timings, native RPC counters and mesh-cache upload/reuse counts
 * live under `forestReport.speed` only. They never enter support geometry,
 * slice-verification status, deterministic baseline comparisons or undo state.
 */
import type {
    AutoPlaceTimings,
    AutoSupportPlan,
    ForestReportSpeedDiagnostics,
    NativeAccelerationTimings,
} from './types';
import { getNativeMeshCacheUsage, type NativeMeshCacheUsage } from '@/utils/nativeMeshCache';
import type { SliceVerificationBreakdown } from './sliceVerification';

export interface SpeedRunContext {
    startedAt: number;
    usageBefore: NativeMeshCacheUsage;
}

export function beginSpeedRunContext(): SpeedRunContext {
    return {
        startedAt: performance.now(),
        usageBefore: getNativeMeshCacheUsage(),
    };
}

const PHASE_LABELS: Record<string, keyof ForestReportSpeedDiagnostics['phasesMs']> = {
    candidates: 'candidates',
    dedup: 'dedup',
    'support-filter': 'supportFilter',
    placement: 'placement',
    consolidation: 'consolidation',
    'gap-fill': 'gapFill',
    analytics: 'analytics',
    fanning: 'fanning',
    'surface-coverage': 'surfaceCoverage',
    resize: 'resize',
    report: 'report',
    bracing: 'bracing',
};

const EMPTY_NATIVE: NativeAccelerationTimings = {
    sdfGridInstalled: false,
    columnMapsInstalled: 0,
    nativeSolverEnabled: false,
    frameNativeCalls: 0,
    frameJsFallbacks: 0,
    frameNativeSolveMs: 0,
    coverageNativeCalls: 0,
    coverageNativeBatchCalls: 0,
    coverageNativeSingleCalls: 0,
    coverageJsFallbacks: 0,
    coverageNativeMs: 0,
};

function phaseDurations(timings: AutoPlaceTimings | undefined): ForestReportSpeedDiagnostics['phasesMs'] {
    const phases: ForestReportSpeedDiagnostics['phasesMs'] = {};
    for (const phase of timings?.phases ?? []) {
        const key = PHASE_LABELS[phase.label];
        if (key) phases[key] = phase.durationMs;
    }
    return phases;
}

function usageDelta(before: NativeMeshCacheUsage, after: NativeMeshCacheUsage) {
    const diff = (bucket: keyof NativeMeshCacheUsage) => ({
        uploads: Math.max(0, after[bucket].uploads - before[bucket].uploads),
        reuses: Math.max(0, after[bucket].reuses - before[bucket].reuses),
    });
    const precompute = diff('precompute');
    const verification = diff('verification');
    const verificationSupports = diff('verificationSupports');
    return {
        // Island scans run outside Generate, so report their session totals.
        islandScanUploads: after.islandScan.uploads,
        islandScanReuses: after.islandScan.reuses,
        precomputeUploads: precompute.uploads,
        precomputeReuses: precompute.reuses,
        verificationUploads: verification.uploads,
        verificationReuses: verification.reuses,
        verificationSupportUploads: verificationSupports.uploads,
    };
}

export function buildSpeedDiagnostics(
    timings: AutoPlaceTimings | undefined,
    context: SpeedRunContext,
    verificationMs?: number,
    verification?: SliceVerificationBreakdown,
): ForestReportSpeedDiagnostics {
    const phasesMs = phaseDurations(timings);
    if (verificationMs !== undefined) phasesMs.verification = verificationMs;
    return {
        wallMs: Math.max(0, performance.now() - context.startedAt),
        ...(timings?.totalMs !== undefined ? { plannerTotalMs: timings.totalMs } : {}),
        ...(verificationMs !== undefined ? { verificationMs } : {}),
        ...(verification ? {
            verification: {
                scanMs: verification.scanMs,
                closeMs: verification.closeMs,
                scans: verification.scans,
                closures: verification.closures,
                ...(verification.cacheHit ? { cacheHit: true } : {}),
                ...(verification.soupMs !== undefined ? { soupMs: verification.soupMs } : {}),
                ...(verification.uploadMs !== undefined ? { uploadMs: verification.uploadMs } : {}),
                ...(verification.uploadBytes !== undefined ? { uploadBytes: verification.uploadBytes } : {}),
                ...(verification.uploadCount !== undefined ? { uploadCount: verification.uploadCount } : {}),
                ...(verification.nativeScanMs !== undefined ? { nativeScanMs: verification.nativeScanMs } : {}),
                ...(verification.dropMs !== undefined ? { dropMs: verification.dropMs } : {}),
                ...(verification.closurePoolMs !== undefined ? { closurePoolMs: verification.closurePoolMs } : {}),
                ...(verification.closureNormalMs !== undefined ? { closureNormalMs: verification.closureNormalMs } : {}),
                ...(verification.closureFanMs !== undefined ? { closureFanMs: verification.closureFanMs } : {}),
                ...(verification.closurePlaceMs !== undefined ? { closurePlaceMs: verification.closurePlaceMs } : {}),
                ...(verification.closureBridgeMs !== undefined ? { closureBridgeMs: verification.closureBridgeMs } : {}),
                ...(verification.nativeDetails && verification.nativeDetails.length > 0
                    ? { nativeDetails: verification.nativeDetails }
                    : {}),
            },
        } : {}),
        phasesMs,
        ...(timings?.detail?.length
            ? {
                detail: [...timings.detail]
                    .sort((a, b) => b.durationMs - a.durationMs)
                    .slice(0, 12),
            }
            : {}),
        native: { ...EMPTY_NATIVE, ...(timings?.native ?? {}) },
        meshes: usageDelta(context.usageBefore, getNativeMeshCacheUsage()),
    };
}

/** Attach speed diagnostics to both the plan analytics and the committed result copy. */
export function attachSpeedDiagnostics(
    plan: AutoSupportPlan,
    speed: ForestReportSpeedDiagnostics,
): AutoSupportPlan {
    const withSpeed = (analytics: AutoSupportPlan['analytics'] | undefined) => {
        if (!analytics?.forestReport) return analytics;
        return {
            ...analytics,
            forestReport: {
                ...analytics.forestReport,
                speed,
            },
        };
    };
    const resultAnalytics = withSpeed(plan.result.analytics);
    return {
        ...plan,
        analytics: withSpeed(plan.analytics) ?? plan.analytics,
        result: resultAnalytics
            ? { ...plan.result, analytics: resultAnalytics }
            : plan.result,
    };
}
