import { OVERHANG_SELF_SUPPORT_ANGLE_DEG, type DetectedIsland } from './types';
import type { CombinedNativeScanResult } from './useIslands';

/**
 * The settings a scan result was produced under. A cached result is only valid
 * for the same ones, so they are part of the cache key: the import prefetch and
 * the hook must agree or the hook simply scans again.
 */
export interface IslandScanSettings {
  layerHeightMm: number;
  pxMm: number;
  supportBufMm: number;
  connectivity: 4 | 8;
  minimaK: number;
  minAreaMm2: number;
  hasRaft: boolean;
  overhangSelfSupportAngleDeg?: number;
}

/**
 * The values `useIslands` starts its controls at. The import prefetch reads the
 * same ones, so a model imported without touching the island panel is a cache
 * hit; after an edit the keys differ and the hook scans as it always did.
 */
export const ISLAND_SCAN_DEFAULTS = {
  pxMm: 0.05,
  supportBufMm: 0.25,
  connectivity: 8 as const,
  minimaK: 2,
  minAreaMm2: 0.02,
};

/**
 * Above this triangle count the import keeps scanning in the background: the
 * scan is linear in triangles × layers, and the blocking dialog must not sit on
 * it for seconds.
 */
export const ISLAND_SCAN_PREFETCH_MAX_TRIANGLES = 1_000_000;

export type CachedIslandScan =
  | { kind: 'native'; combined: CombinedNativeScanResult; idsIndexGeometry?: boolean }
  | {
    kind: 'client';
    voxel: DetectedIsland[];
    minima: DetectedIsland[];
    overhang: DetectedIsland[];
    toppleCoverage: boolean;
    dragTotalMm3: number;
  };

type Entry =
  | { status: 'pending' }
  | { status: 'ready'; value: CachedIslandScan };

const MAX_ENTRIES = 16;
const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();

function notify(key: string): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const listener of set) listener();
}

function trim(): void {
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) return;
    entries.delete(oldest);
  }
}

/** The pose signature the scan result belongs to, at the precision the app reports. */
function transformSignature(transform: {
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number };
  scale: { x: number; y: number; z: number };
}): string {
  return [
    transform.position.x, transform.position.y, transform.position.z,
    transform.rotation.x, transform.rotation.y, transform.rotation.z,
    transform.scale.x, transform.scale.y, transform.scale.z,
  ].map((v) => v.toFixed(3)).join(',');
}

export function islandScanCacheKey(parts: {
  modelId?: string | null;
  sourcePath?: string | null;
  geometryUuid?: string | null;
  transform: {
    position: { x: number; y: number; z: number };
    rotation: { x: number; y: number; z: number };
    scale: { x: number; y: number; z: number };
  };
  settings: IslandScanSettings;
}): string | null {
  if (!parts.geometryUuid) return null;
  const s = parts.settings;
  return [
    parts.modelId ?? parts.sourcePath ?? '',
    parts.geometryUuid,
    transformSignature(parts.transform),
    s.layerHeightMm, s.pxMm, s.supportBufMm, s.connectivity, s.minimaK, s.minAreaMm2, s.hasRaft ? 1 : 0,
    s.overhangSelfSupportAngleDeg ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG,
  ].join('|');
}

export function readCachedIslandScan(key: string | null): CachedIslandScan | null {
  if (!key) return null;
  const entry = entries.get(key);
  return entry?.status === 'ready' ? entry.value : null;
}

export function isIslandScanPending(key: string | null): boolean {
  if (!key) return false;
  return entries.get(key)?.status === 'pending';
}

/** Claims the key so the hook waits for the import's scan instead of starting its own. */
export function markIslandScanPending(key: string | null): void {
  if (!key) return;
  entries.set(key, { status: 'pending' });
  trim();
  notify(key);
}

export function cancelIslandScanPending(key: string | null): void {
  if (!key) return;
  if (entries.get(key)?.status === 'pending') {
    entries.delete(key);
    notify(key);
  }
}

export function writeCachedIslandScan(key: string | null, value: CachedIslandScan): void {
  if (!key) return;
  entries.set(key, { status: 'ready', value });
  trim();
  notify(key);
}

/** Fires when the entry for `key` settles — a scan finished, or its prefetch gave up. */
export function subscribeIslandScan(key: string | null, listener: () => void): () => void {
  if (!key) return () => {};
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(key);
  };
}
