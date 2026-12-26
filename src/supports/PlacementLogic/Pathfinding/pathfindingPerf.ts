/**
 * pathfindingPerf — Lightweight performance diagnostics for support pathfinding.
 *
 * Tracks wall-clock timing for each phase of support placement and
 * automatically flags operations that exceed latency thresholds.
 *
 * Usage:
 *   import { perfMark, perfMeasure, getPerfReport } from './pathfindingPerf';
 *
 *   perfMark('trunk:build');
 *   // ... do work ...
 *   perfMeasure('trunk:build', 'buildTrunkData');
 *
 *   // At end of frame:
 *   const report = getPerfReport();
 *   if (report.hasSpikes) console.warn(report);
 */

import { hasWindow } from '@/utils/dom';

// ---------- Types ----------

export interface PerfPhase {
    /** Phase label (e.g. 'trunk:build', 'branch:cone-search'). */
    label: string;
    /** Wall-clock duration in milliseconds. */
    durationMs: number;
    /** `performance.now()` when the phase started. */
    startTime: number;
    /** Number of measurements folded into this entry (omitted when 1). */
    calls?: number;
}

export interface PerfSpike {
    phase: string;
    durationMs: number;
    thresholdMs: number;
    startTime: number;
}

export interface PerfFrame {
    /** Monotonic frame id. */
    frameId: number;
    /** All phases in this frame, ordered by start time. */
    phases: PerfPhase[];
    /** Total frame duration (first mark to last measure). */
    totalMs: number;
    /** Phases that exceeded their thresholds. */
    spikes: PerfSpike[];
    /** `performance.now()` at end of frame. */
    endTime: number;
}

export interface PerfReport {
    /** Current frame timing data. */
    current: PerfFrame | null;
    /** Rolling history of recent frames (most recent last). */
    history: PerfFrame[];
    /** True if the current frame has any lag spikes. */
    hasSpikes: boolean;
    /** Summary of the worst spike in the current frame. */
    worstSpike: PerfSpike | null;
    /** Total number of frames tracked. */
    totalFrames: number;
    /** Number of frames that had spikes. */
    spikeFrameCount: number;
}

// ---------- Configuration ----------

export interface PerfConfig {
    /** Maximum number of frames to keep in history. */
    maxHistoryFrames: number;
    /** Thresholds (ms) per phase label. Exceeding triggers a spike flag. */
    thresholds: Record<string, number>;
    /** Default threshold for phases without a specific entry. */
    defaultThresholdMs: number;
    /** When true, console.warn on any spike. */
    logSpikes: boolean;
}

const DEFAULT_CONFIG: PerfConfig = {
    maxHistoryFrames: 120,
    thresholds: {
        'trunk:build': 70,
        // A placement is tens of milliseconds by nature (it walks the model's
        // distance field); 20 flagged every one of them and buried the run
        // report under thousands of lines. What is worth seeing is the outlier.
        'trunk:v3-placement': 120,
        'trunk:build-from-placement': 10,
        'branch:cone-search': 18,
        'grid:attach-search': 15,
        'grid:branch-build': 15,
        'grid:trunk-collision': 10,
        'hover:total': 50,
        'hover:trunk-build': 40,
        'hover:grid-decision': 30,
        'hover:cavity-stick': 12,
    },
    defaultThresholdMs: 16, // one frame at 60fps
    logSpikes: false,
};

// ---------- State ----------

let config: PerfConfig = { ...DEFAULT_CONFIG };
let frameId = 0;
interface PerfPhaseAccumulator {
    durationMs: number;
    startTime: number;
    calls: number;
}

const currentPhases = new Map<string, PerfPhaseAccumulator>();
let currentSpikes: PerfSpike[] = [];
let currentEarliestStart = Infinity;
let currentLatestEnd = 0;
const currentMarks = new Map<string, number>();
let history: PerfFrame[] = [];
let totalFrames = 0;
let spikeFrameCount = 0;

// ---------- API ----------

/** Start timing a phase. Call before the work. */
export function perfMark(label: string): void {
    currentMarks.set(label, performance.now());
}

/**
 * End timing a phase and record the duration.
 * @param markLabel — must match a previous `perfMark` call.
 * @param phaseLabel — human-readable name for the phase.
 */
export function perfMeasure(markLabel: string, phaseLabel: string): number {
    const startTime = currentMarks.get(markLabel);
    if (startTime === undefined) {
        return 0;
    }
    currentMarks.delete(markLabel);
    const endTime = performance.now();
    const durationMs = endTime - startTime;
    const existing = currentPhases.get(phaseLabel);
    if (existing === undefined) {
        currentPhases.set(phaseLabel, { durationMs, startTime, calls: 1 });
    } else {
        existing.durationMs += durationMs;
        existing.calls += 1;
        if (startTime < existing.startTime) existing.startTime = startTime;
    }
    if (startTime < currentEarliestStart) currentEarliestStart = startTime;
    if (endTime > currentLatestEnd) currentLatestEnd = endTime;
    const threshold = config.thresholds[phaseLabel] ?? config.defaultThresholdMs;
    if (durationMs > threshold) {
        currentSpikes.push({ phase: phaseLabel, durationMs, thresholdMs: threshold, startTime });
    }
    return durationMs;
}

/**
 * End timing a phase and auto-flag if it exceeds its threshold.
 * Returns the duration in ms.
 */
export function perfMeasureWithSpike(markLabel: string, phaseLabel: string): number {
    const durationMs = perfMeasure(markLabel, phaseLabel);
    const threshold = config.thresholds[phaseLabel] ?? config.defaultThresholdMs;
    if (durationMs > threshold && config.logSpikes) {
        console.warn(
            `[pathfindingPerf] SPIKE: ${phaseLabel} took ${durationMs.toFixed(1)}ms (threshold: ${threshold}ms)`,
        );
    }
    return durationMs;
}

/**
 * End the current frame, compute spikes, and push to history.
 * Call once per hover/placement frame at the end.
 */
export function perfEndFrame(): PerfFrame | null {
    if (currentPhases.size === 0) {
        currentMarks.clear();
        return null;
    }

    frameId++;
    const endTime = Math.max(performance.now(), currentLatestEnd);

    // Compute true total: span from earliest phase start to latest phase end.
    const totalMs = Math.max(0, currentLatestEnd - currentEarliestStart);

    const phases: PerfPhase[] = [];
    for (const [label, accumulator] of currentPhases) {
        phases.push({
            label,
            durationMs: accumulator.durationMs,
            startTime: accumulator.startTime,
            ...(accumulator.calls > 1 ? { calls: accumulator.calls } : {}),
        });
    }
    const spikes = currentSpikes;

    const frame: PerfFrame = {
        frameId,
        phases,
        totalMs,
        spikes,
        endTime,
    };

    history.push(frame);
    if (history.length > config.maxHistoryFrames) {
        history.shift();
    }

    totalFrames++;
    if (spikes.length > 0) {
        spikeFrameCount++;
        if (config.logSpikes) {
            const spikeNames = spikes.map((s) => `${s.phase}(${s.durationMs.toFixed(1)}ms)`).join(', ');
            console.warn(
                `[pathfindingPerf] Frame #${frameId} — ${totalMs.toFixed(1)}ms total — SPIKES: ${spikeNames}`,
            );
        }
    }

    // Reset for next frame
    currentPhases.clear();
    currentSpikes = [];
    currentEarliestStart = Infinity;
    currentLatestEnd = 0;
    currentMarks.clear();

    return frame;
}

/** Discard the current in-progress frame without recording it. */
export function perfCancelFrame(): void {
    currentPhases.clear();
    currentSpikes = [];
    currentEarliestStart = Infinity;
    currentLatestEnd = 0;
    currentMarks.clear();
}

/** Get the full performance report. */
export function getPerfReport(): PerfReport {
    const current = history.length > 0 ? history[history.length - 1] : null;
    const hasSpikes = current !== null && current.spikes.length > 0;
    let worstSpike: PerfSpike | null = null;
    if (current) {
        for (const spike of current.spikes) {
            if (!worstSpike || spike.durationMs > worstSpike.durationMs) {
                worstSpike = spike;
            }
        }
    }

    return {
        current,
        history: [...history],
        hasSpikes,
        worstSpike,
        totalFrames,
        spikeFrameCount,
    };
}

/**
 * Get a plain-text summary of recent performance.
 * @param recentFrames — number of most recent frames to summarize (default 10).
 */
export function getPerfSummary(recentFrames = 10): string {
    const report = getPerfReport();
    const recent = report.history.slice(-recentFrames);

    if (recent.length === 0) return '[pathfindingPerf] No frames recorded.';

    const avgTotal = recent.reduce((s, f) => s + f.totalMs, 0) / recent.length;
    const maxTotal = Math.max(...recent.map((f) => f.totalMs));
    const spikeFrames = recent.filter((f) => f.spikes.length > 0);

    // Aggregate phase stats
    const phaseStats = new Map<string, { count: number; totalMs: number; maxMs: number }>();
    for (const frame of recent) {
        for (const phase of frame.phases) {
            const stat = phaseStats.get(phase.label);
            if (stat) {
                stat.count++;
                stat.totalMs += phase.durationMs;
                if (phase.durationMs > stat.maxMs) stat.maxMs = phase.durationMs;
            } else {
                phaseStats.set(phase.label, { count: 1, totalMs: phase.durationMs, maxMs: phase.durationMs });
            }
        }
    }

    const lines: string[] = [
        `[pathfindingPerf] Last ${recent.length} frames:`,
        `  avg total: ${avgTotal.toFixed(1)}ms | max total: ${maxTotal.toFixed(1)}ms`,
        `  spike frames: ${spikeFrames.length}/${recent.length} (${report.spikeFrameCount}/${report.totalFrames} overall)`,
        `  phases:`,
    ];

    const sortedPhases = [...phaseStats.entries()].sort((a, b) => b[1].totalMs - a[1].totalMs);
    for (const [label, stat] of sortedPhases) {
        const avgMs = stat.totalMs / stat.count;
        const threshold = config.thresholds[label] ?? config.defaultThresholdMs;
        const flag = stat.maxMs > threshold ? ' ⚠' : '';
        lines.push(`    ${label}: avg ${avgMs.toFixed(1)}ms / max ${stat.maxMs.toFixed(1)}ms / n=${stat.count}${flag}`);
    }

    return lines.join('\n');
}

/** Update the perf configuration at runtime. */
export function configurePerf(partial: Partial<PerfConfig>): void {
    config = { ...config, ...partial, thresholds: { ...config.thresholds, ...partial.thresholds } };
}

/** Reset all accumulated history and counters. */
export function resetPerf(): void {
    frameId = 0;
    currentPhases.clear();
    currentSpikes = [];
    currentEarliestStart = Infinity;
    currentLatestEnd = 0;
    currentMarks.clear();
    history = [];
    totalFrames = 0;
    spikeFrameCount = 0;
}

// Re-export for convenience from pathfindingDebugState
export { configurePerf as setPathfindingPerfConfig };

// ---------- Global console API (no DevTools needed) ----------

/**
 * Attach `__dfPerf` to `window` so users can inspect performance
 * from the browser console without opening DevTools:
 *
 *   __dfPerf.summary()       // print last 10 frames
 *   __dfPerf.summary(30)     // print last 30 frames
 *   __dfPerf.report()        // full PerfReport object
 *   __dfPerf.spikes(false)   // mute spike warnings
 *   __dfPerf.spikes(true)    // re-enable spike warnings
 *   __dfPerf.threshold('trunk:v3-placement', 35)  // raise threshold
 *   __dfPerf.reset()         // clear history
 */
export function installPerfConsoleAPI(): void {
    if (!hasWindow()) return;
    (window as any).__dfPerf = {
        summary: (recentFrames?: number) => {
            console.log(getPerfSummary(recentFrames));
        },
        report: () => {
            const r = getPerfReport();
            console.log(r);
            return r;
        },
        dump: () => {
            const r = getPerfReport();
            if (!r.current) { console.log('[dfPerf] No frames recorded.'); return; }
            const f = r.current;
            console.log(`[dfPerf] Frame #${f.frameId} — ${f.totalMs.toFixed(1)}ms total${f.spikes.length ? ' ⚠' : ''}`);
            for (const p of f.phases) {
                const t = config.thresholds[p.label] ?? config.defaultThresholdMs;
                const flag = p.durationMs > t ? ' ⚠ SPIKE' : '';
                const pct = f.totalMs > 0 ? ((p.durationMs / f.totalMs) * 100).toFixed(0) : '0';
                console.log(`  ${p.label}: ${p.durationMs.toFixed(1)}ms (${pct}%)${flag}`);
            }
        },
        spikes: (on: boolean) => {
            configurePerf({ logSpikes: on });
            console.log(`[dfPerf] Spike logging: ${on ? 'ON' : 'OFF'}`);
        },
        threshold: (phase: string, ms: number) => {
            configurePerf({ thresholds: { [phase]: ms } });
            console.log(`[dfPerf] Threshold for "${phase}" set to ${ms}ms`);
        },
        reset: () => {
            resetPerf();
            console.log('[dfPerf] History cleared.');
        },
    };
}

// No auto-install here on purpose. This module is in the auto-support worker's
// import graph, and a module-scope side effect on `window` kills the worker
// during module evaluation, before it can receive a request. The app root
// installs the API instead (see `page.tsx`).
