import { useEffect, useState } from 'react';
import type { ClientAdjacencyMap } from './meshAdjacency';

const DEFAULT_SLICE_BUDGET_MS = 3.5;
const CHUNK_FACES = 1024;

interface ActiveMacroJob {
  rafId: number;
  listeners: Set<(normals: Float32Array) => void>;
}

const activeJobsByAdj = new WeakMap<ClientAdjacencyMap, Map<string, ActiveMacroJob>>();
const makeCacheKey = (iters: number, weight: number): string => `${iters}:${weight.toFixed(4)}`;

/** Cancels any in-flight rAF macro-normal jobs and drops cached normals for a superseded adjacency map. */
export function cancelMacroNormalsForAdjacency(adj: ClientAdjacencyMap): void {
  const jobs = activeJobsByAdj.get(adj);
  if (jobs) {
    for (const job of jobs.values()) {
      if (typeof cancelAnimationFrame === 'function' && job.rafId) {
        cancelAnimationFrame(job.rafId);
      }
      job.listeners.clear();
    }
    jobs.clear();
    activeJobsByAdj.delete(adj);
  }
  adj.macroNormalsCache?.clear();
}

/** Runs a single area-weighted Laplacian normal smoothing pass over `[startFace, endFace)` via flat CSR adjacency. */
export function runMacroNormalPassCSR(
  adj: ClientAdjacencyMap, prev: Float32Array, curr: Float32Array, weight: number,
  startFace: number = 0, endFace: number = adj.faceCount,
): void {
  const offsets = adj.neighborOffsets, data = adj.neighborData, areas = adj.flatAreas;
  for (let f = startFace; f < endFace; f++) {
    const start = offsets[f], end = offsets[f + 1];
    if (start >= end) continue;
    let sumW = 0, sumX = 0, sumY = 0, sumZ = 0;
    for (let j = start; j < end; j++) {
      const nb = data[j], w = areas[nb] > 1e-12 ? areas[nb] : 1, nbBase = nb * 3;
      sumX += prev[nbBase] * w; sumY += prev[nbBase + 1] * w; sumZ += prev[nbBase + 2] * w; sumW += w;
    }
    if (sumW <= 1e-12) continue;
    const invW = 1 / sumW, fBase = f * 3;
    const cx = prev[fBase], cy = prev[fBase + 1], cz = prev[fBase + 2];
    let nx = cx + (sumX * invW - cx) * weight;
    let ny = cy + (sumY * invW - cy) * weight;
    let nz = cz + (sumZ * invW - cz) * weight;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) { const inv = 1 / len; nx *= inv; ny *= inv; nz *= inv; }
    curr[fBase] = nx; curr[fBase + 1] = ny; curr[fBase + 2] = nz;
  }
}

/** Synchronously computes (or returns cached) area-weighted Laplacian smoothed face normals using CSR arrays. */
export function getOrComputeMacroNormals(
  adj: ClientAdjacencyMap, iterations: number = 15, lambda: number = 0.5,
): Float32Array {
  const count = adj.faceCount, iters = Math.max(0, Math.floor(iterations)), weight = Math.max(0, Math.min(1, lambda));
  if (count === 0 || iters === 0 || weight === 0) return adj.flatNormals;
  if (!adj.macroNormalsCache) adj.macroNormalsCache = new Map<string, Float32Array>();
  const cacheKey = makeCacheKey(iters, weight);
  const cached = adj.macroNormalsCache.get(cacheKey);
  if (cached) return cached;

  const curr = new Float32Array(adj.flatNormals), prev = new Float32Array(count * 3);
  for (let iter = 0; iter < iters; iter++) {
    prev.set(curr);
    runMacroNormalPassCSR(adj, prev, curr, weight, 0, count);
  }
  adj.macroNormalsCache.set(cacheKey, curr);
  return curr;
}

/** Time-slices CSR Laplacian smoothing across `requestAnimationFrame` (`<= budgetMs` per frame). Returns cancel fn. */
export function startTimeSlicedMacroNormals(
  adj: ClientAdjacencyMap, iterations: number = 15, lambda: number = 0.5,
  onComplete?: (normals: Float32Array) => void, budgetMs: number = DEFAULT_SLICE_BUDGET_MS,
): () => void {
  const count = adj.faceCount, iters = Math.max(0, Math.floor(iterations)), weight = Math.max(0, Math.min(1, lambda));
  if (count === 0 || iters === 0 || weight === 0) { onComplete?.(adj.flatNormals); return () => {}; }
  if (!adj.macroNormalsCache) adj.macroNormalsCache = new Map<string, Float32Array>();
  const cacheKey = makeCacheKey(iters, weight);
  const cached = adj.macroNormalsCache.get(cacheKey);
  if (cached) { onComplete?.(cached); return () => {}; }
  if (typeof requestAnimationFrame !== 'function') { onComplete?.(getOrComputeMacroNormals(adj, iters, weight)); return () => {}; }

  let jobs = activeJobsByAdj.get(adj);
  if (!jobs) { jobs = new Map<string, ActiveMacroJob>(); activeJobsByAdj.set(adj, jobs); }
  const existing = jobs.get(cacheKey);
  if (existing) {
    if (onComplete) existing.listeners.add(onComplete);
    return () => { if (onComplete) existing.listeners.delete(onComplete); };
  }

  const curr = new Float32Array(adj.flatNormals), prev = new Float32Array(count * 3);
  let iter = 0, faceCursor = 0;
  prev.set(curr);

  const listeners = new Set<(normals: Float32Array) => void>();
  if (onComplete) listeners.add(onComplete);
  const activeJob: ActiveMacroJob = { rafId: 0, listeners };
  jobs.set(cacheKey, activeJob);

  const step = () => {
    const t0 = performance.now();
    while (iter < iters) {
      const end = Math.min(count, faceCursor + CHUNK_FACES);
      runMacroNormalPassCSR(adj, prev, curr, weight, faceCursor, end);
      faceCursor = end;
      if (faceCursor >= count) {
        iter++;
        if (iter < iters) { prev.set(curr); faceCursor = 0; }
      }
      if (performance.now() - t0 >= budgetMs) break;
    }
    if (iter >= iters) {
      adj.macroNormalsCache!.set(cacheKey, curr);
      jobs!.delete(cacheKey);
      for (const listener of activeJob.listeners) listener(curr);
      activeJob.listeners.clear();
      return;
    }
    activeJob.rafId = requestAnimationFrame(step);
  };
  activeJob.rafId = requestAnimationFrame(step);

  return () => {
    if (onComplete) activeJob.listeners.delete(onComplete);
    if (activeJob.listeners.size === 0 && jobs!.get(cacheKey) === activeJob) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(activeJob.rafId);
      jobs!.delete(cacheKey);
    }
  };
}

/** Non-blocking lookup: returns cached smoothed normals if ready, else schedules rAF smoothing and returns `flatNormals`. */
export function getOrScheduleMacroNormals(
  adj: ClientAdjacencyMap, iterations: number = 15, lambda: number = 0.5,
): { normals: Float32Array; isReady: boolean } {
  const iters = Math.max(0, Math.floor(iterations)), weight = Math.max(0, Math.min(1, lambda));
  if (adj.faceCount === 0 || iters === 0 || weight === 0) return { normals: adj.flatNormals, isReady: true };
  const cacheKey = makeCacheKey(iters, weight);
  const cached = adj.macroNormalsCache?.get(cacheKey);
  if (cached) return { normals: cached, isReady: true };
  if (typeof requestAnimationFrame !== 'function') {
    return { normals: getOrComputeMacroNormals(adj, iters, weight), isReady: true };
  }
  startTimeSlicedMacroNormals(adj, iters, weight);
  return { normals: adj.flatNormals, isReady: false };
}

/** React hook returning `flatNormals` immediately while 15-pass CSR smoothing converges over rAF (`<= 3.5 ms/frame`). */
export function useMacroNormals(
  adj: ClientAdjacencyMap | null | undefined, enabled: boolean, iterations: number = 15, lambda: number = 0.5,
): Float32Array | null {
  const iters = Math.max(0, Math.floor(iterations)), weight = Math.max(0, Math.min(1, lambda));
  const cacheKey = makeCacheKey(iters, weight);
  const cached = adj && enabled ? adj.macroNormalsCache?.get(cacheKey) : undefined;
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!adj || !enabled || adj.faceCount === 0 || iters === 0 || weight === 0) return;
    if (adj.macroNormalsCache?.get(cacheKey)) return;
    return startTimeSlicedMacroNormals(adj, iters, weight, () => setTick((n) => n + 1));
  }, [adj, cacheKey, enabled, iters, weight]);

  if (!adj) return null;
  if (!enabled) return adj.flatNormals;
  return cached ?? adj.macroNormalsCache?.get(cacheKey) ?? adj.flatNormals;
}
