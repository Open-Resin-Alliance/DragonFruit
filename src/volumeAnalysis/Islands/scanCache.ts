import * as THREE from 'three';
import { OVERHANG_SELF_SUPPORT_ANGLE_DEG, type DetectedIsland, type SubVolumeBranch } from './types';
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
  overhangSelfSupportAngleDeg: number;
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
  overhangSelfSupportAngleDeg: OVERHANG_SELF_SUPPORT_ANGLE_DEG,
};

/**
 * Above this triangle count the import keeps scanning in the background: the
 * scan is linear in triangles × layers, and the blocking dialog must not sit on
 * it for seconds.
 */
export const ISLAND_SCAN_PREFETCH_MAX_TRIANGLES = 1_000_000;

export type RigidHorizontalTransform = {
  x: number;
  y: number;
  z?: number;
  yawRad: number;
};

export type CachedIslandScan =
  | { kind: 'native'; combined: CombinedNativeScanResult }
  | {
    kind: 'client';
    voxel: DetectedIsland[];
    minima: DetectedIsland[];
    overhang: DetectedIsland[];
    toppleCoverage: boolean;
    dragTotalMm3: number;
    subVolumeBranches?: SubVolumeBranch[];
    subVolumeScanned?: boolean;
  };

type Entry =
  | { status: 'pending' }
  | { status: 'ready'; value: CachedIslandScan };

const MAX_ENTRIES = 16;
const entries = new Map<string, Entry>();
const physicsEntries = new Map<string, {
  origin: RigidHorizontalTransform;
  mapped?: Extract<CachedIslandScan, { kind: 'client' }>;
  native?: Extract<CachedIslandScan, { kind: 'native' }>;
}>();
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
  while (physicsEntries.size > MAX_ENTRIES) {
    const oldest = physicsEntries.keys().next().value;
    if (oldest === undefined) return;
    physicsEntries.delete(oldest);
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

const PLATE_CONTACT_TOLERANCE_MM = 0.05;

/** Physics-only pose signature excluding rigid translation (XYZ) and world-Z yaw. */
function physicsTransformSignature(transform: {
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number };
  scale: { x: number; y: number; z: number };
}): string {
  return [
    transform.rotation.x, transform.rotation.y,
    transform.scale.x, transform.scale.y, transform.scale.z,
  ].map((v) => v.toFixed(3)).join(',');
}

export function islandScanPhysicsKey(parts: {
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
    physicsTransformSignature(parts.transform),
    s.layerHeightMm, s.pxMm, s.supportBufMm, s.connectivity, s.minimaK, s.minAreaMm2, s.hasRaft ? 1 : 0,
    s.overhangSelfSupportAngleDeg,
  ].join('|');
}

function transformSubVolumeBranches(
  branches: SubVolumeBranch[] | undefined,
  xformPt: (x: number, y: number) => [number, number],
  xformDir: (nx: number, ny: number) => [number, number],
  dz: number,
): SubVolumeBranch[] | undefined {
  if (!branches) return undefined;
  return branches.map((b) => {
    const [ax, ay] = xformDir(b.axisUnit[0], b.axisUnit[1]);
    return {
      ...b,
      zBirthMm: b.zBirthMm + dz,
      zMergeMm: b.zMergeMm + dz,
      cBirthXy: xformPt(b.cBirthXy[0], b.cBirthXy[1]),
      cMergeXy: xformPt(b.cMergeXy[0], b.cMergeXy[1]),
      axisUnit: [ax, ay, b.axisUnit[2]],
      weakAxisXy: xformDir(b.weakAxisXy[0], b.weakAxisXy[1]),
      slices: b.slices.map((s) => {
        let contourXy = s.contourXy;
        if (contourXy && contourXy.length >= 2) {
          const out = new Array<number>(contourXy.length);
          for (let i = 0; i + 1 < contourXy.length; i += 2) {
            const [cx, cy] = xformPt(contourXy[i], contourXy[i + 1]);
            out[i] = cx;
            out[i + 1] = cy;
          }
          contourXy = out;
        }
        return {
          ...s,
          zMm: s.zMm + dz,
          cXy: xformPt(s.cXy[0], s.cXy[1]),
          weakAxisXy: xformDir(s.weakAxisXy[0], s.weakAxisXy[1]),
          ...(contourXy ? { contourXy } : {}),
        };
      }),
    };
  });
}

function lowestScanZ(scan: CachedIslandScan): number {
  let minZ = Infinity;
  if (scan.kind === 'client') {
    for (const i of scan.voxel) if (i.baseZ < minZ) minZ = i.baseZ;
    for (const i of scan.minima) if (i.baseZ < minZ) minZ = i.baseZ;
    for (const i of scan.overhang) if (i.baseZ < minZ) minZ = i.baseZ;
    return minZ;
  }
  const c = scan.combined;
  for (const v of c.voxelIslands) if (v.baseZ < minZ) minZ = v.baseZ;
  for (const m of c.minimaIslands) if (m.position.z < minZ) minZ = m.position.z;
  for (const o of c.overhangIslands ?? []) if (o.minZ < minZ) minZ = o.minZ;
  return minZ;
}

function transformDetectedIsland(
  island: DetectedIsland,
  xformPt: (x: number, y: number) => [number, number],
  xformDir: (nx: number, ny: number) => [number, number],
  dYawDeg: number,
  dz: number,
): DetectedIsland {
  const [cx, cy] = xformPt(island.contact.x, island.contact.y);
  let contactVoxels = island.contactVoxels;
  if (contactVoxels && contactVoxels.count > 0) {
    const xy = new Float32Array(contactVoxels.xy.length);
    for (let i = 0; i + 1 < xy.length; i += 2) {
      const [px, py] = xformPt(contactVoxels.xy[i], contactVoxels.xy[i + 1]);
      xy[i] = px;
      xy[i + 1] = py;
    }
    const z = contactVoxels.z && dz !== 0
      ? Float32Array.from(contactVoxels.z, (v) => v + dz)
      : contactVoxels.z;
    contactVoxels = { xy, z, count: contactVoxels.count };
  }
  const perimeterLoops = island.perimeterLoops?.map((loop) =>
    loop.map(([px, py, pz]): [number, number, number] => {
      const [tx, ty] = xformPt(px, py);
      return [tx, ty, pz + dz];
    }),
  );
  const surfaceNormal = island.surfaceNormal
    ? (() => {
        const [nx, ny] = xformDir(island.surfaceNormal.x, island.surfaceNormal.y);
        return { x: nx, y: ny, z: island.surfaceNormal.z };
      })()
    : undefined;
  const subApexes = island.subApexes?.map((p) => {
    const [sx, sy] = xformPt(p.x, p.y);
    return { x: sx, y: sy, z: p.z + dz };
  });
  const dragDirDeg = island.dragDirDeg !== undefined && Number.isFinite(island.dragDirDeg)
    ? ((((island.dragDirDeg + dYawDeg) % 360) + 360) % 360)
    : island.dragDirDeg;
  return {
    ...island,
    contact: new THREE.Vector3(cx, cy, island.contact.z + dz),
    baseZ: island.baseZ + dz,
    ...(island.rawBaseZ !== undefined ? { rawBaseZ: island.rawBaseZ + dz } : {}),
    ...(island.maxZ !== undefined ? { maxZ: island.maxZ + dz } : {}),
    ...(contactVoxels ? { contactVoxels } : {}),
    ...(perimeterLoops ? { perimeterLoops } : {}),
    ...(surfaceNormal ? { surfaceNormal } : {}),
    ...(subApexes ? { subApexes } : {}),
    ...(dragDirDeg !== undefined ? { dragDirDeg } : {}),
  };
}

/**
 * Rigidly transform a cached scan across an XYZ shift and/or world-Z yaw.
 * Returns `null` when asked to yaw-rotate a raw `native` entry (use the mapped
 * `client` entry so raster footprints are never resampled), or when a Z shift
 * crosses the build-plate boundary (plate contact changes require a re-scan).
 */
export function rigidTransformCachedIslandScan(
  scan: CachedIslandScan,
  from: RigidHorizontalTransform,
  to: RigidHorizontalTransform,
): CachedIslandScan | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = (from.z !== undefined && to.z !== undefined) ? (to.z - from.z) : 0;
  const dYaw = to.yawRad - from.yawRad;
  if (Math.abs(dx) <= 1e-6 && Math.abs(dy) <= 1e-6 && Math.abs(dz) <= 1e-6 && Math.abs(dYaw) <= 1e-6) {
    return scan;
  }
  if (Math.abs(dz) > 1e-6) {
    const minZ = lowestScanZ(scan);
    if (Number.isFinite(minZ) && (minZ <= PLATE_CONTACT_TOLERANCE_MM || minZ + dz <= PLATE_CONTACT_TOLERANCE_MM)) {
      return null;
    }
  }
  const cos = Math.cos(dYaw);
  const sin = Math.sin(dYaw);
  const dYawDeg = (dYaw * 180) / Math.PI;
  const xformPt = (x: number, y: number): [number, number] => {
    const rx = x - from.x;
    const ry = y - from.y;
    return [to.x + rx * cos - ry * sin, to.y + rx * sin + ry * cos];
  };
  const xformDir = (nx: number, ny: number): [number, number] => [
    nx * cos - ny * sin,
    nx * sin + ny * cos,
  ];

  if (scan.kind === 'client') {
    return {
      kind: 'client',
      voxel: scan.voxel.map((i) => transformDetectedIsland(i, xformPt, xformDir, dYawDeg, dz)),
      minima: scan.minima.map((i) => transformDetectedIsland(i, xformPt, xformDir, dYawDeg, dz)),
      overhang: scan.overhang.map((i) => transformDetectedIsland(i, xformPt, xformDir, dYawDeg, dz)),
      toppleCoverage: scan.toppleCoverage,
      dragTotalMm3: scan.dragTotalMm3,
      ...(scan.subVolumeBranches !== undefined
        ? { subVolumeBranches: transformSubVolumeBranches(scan.subVolumeBranches, xformPt, xformDir, dz) }
        : {}),
      ...(scan.subVolumeScanned !== undefined ? { subVolumeScanned: scan.subVolumeScanned } : {}),
    };
  }

  if (Math.abs(dYaw) > 1e-6) {
    return null;
  }
  const c = scan.combined;
  return {
    kind: 'native',
    combined: {
      ...c,
      voxelIslands: c.voxelIslands.map((v) => {
        let contactVoxels = v.contactVoxels;
        if (contactVoxels && contactVoxels.length >= 2) {
          const out = new Array<number>(contactVoxels.length);
          for (let i = 0; i + 1 < contactVoxels.length; i += 2) {
            out[i] = contactVoxels[i] + dx;
            out[i + 1] = contactVoxels[i + 1] + dy;
          }
          contactVoxels = out;
        }
        return {
          ...v,
          contact: { x: v.contact.x + dx, y: v.contact.y + dy, z: v.contact.z + dz },
          baseZ: v.baseZ + dz,
          ...(v.rawBaseZ !== undefined ? { rawBaseZ: v.rawBaseZ + dz } : {}),
          ...(contactVoxels ? { contactVoxels } : {}),
        };
      }),
      minimaIslands: c.minimaIslands.map((m) => ({
        ...m,
        position: { x: m.position.x + dx, y: m.position.y + dy, z: m.position.z + dz },
      })),
      overhangIslands: (c.overhangIslands ?? []).map((o) => ({
        ...o,
        xyMin: [o.xyMin[0] + dx, o.xyMin[1] + dy],
        xyMax: [o.xyMax[0] + dx, o.xyMax[1] + dy],
        minZ: o.minZ + dz,
        maxZ: o.maxZ + dz,
        footprint: {
          ...o.footprint,
          originX: o.footprint.originX + dx,
          originY: o.footprint.originY + dy,
          ...(o.footprint.surfaceZ && dz !== 0
            ? { surfaceZ: o.footprint.surfaceZ.map((v) => v + dz) }
            : {}),
          ...(o.footprint.sparseXyz && o.footprint.sparseXyz.length >= 3
            ? {
                sparseXyz: (() => {
                  const src = o.footprint.sparseXyz!;
                  const out = new Array<number>(src.length);
                  for (let i = 0; i + 2 < src.length; i += 3) {
                    out[i] = src[i] + dx;
                    out[i + 1] = src[i + 1] + dy;
                    out[i + 2] = src[i + 2] + dz;
                  }
                  return out;
                })(),
              }
            : {}),
        },
        ...(o.perimeterLoops
          ? {
              perimeterLoops: o.perimeterLoops.map((loop) =>
                loop.map(([px, py, pz]): [number, number, number] => [px + dx, py + dy, pz + dz]),
              ),
            }
          : {}),
        ...(o.triangleCentroids
          ? {
              triangleCentroids: o.triangleCentroids.map(([px, py, pz]): [number, number, number] => [px + dx, py + dy, pz + dz]),
            }
          : {}),
      })),
      ...(c.stability
        ? {
            stability: {
              ...c.stability,
              ...(c.stability.worstEdgePointMm
                ? { worstEdgePointMm: [c.stability.worstEdgePointMm[0] + dx, c.stability.worstEdgePointMm[1] + dy] as [number, number] }
                : {}),
            },
          }
        : {}),
      ...(c.subVolumeBranches !== undefined
        ? { subVolumeBranches: transformSubVolumeBranches(c.subVolumeBranches, xformPt, xformDir, dz) }
        : {}),
    },
  };
}

export function writeMappedIslandScanForPhysics(
  physicsKey: string | null,
  origin: RigidHorizontalTransform,
  mapped: Extract<CachedIslandScan, { kind: 'client' }>,
): void {
  if (!physicsKey) return;
  const existing = physicsEntries.get(physicsKey);
  physicsEntries.set(physicsKey, {
    origin,
    mapped,
    native: existing?.native,
  });
  trim();
}

export function readOrTransformCachedIslandScan(
  cacheKey: string | null,
  physicsKey: string | null,
  target: RigidHorizontalTransform,
): CachedIslandScan | null {
  const exact = readCachedIslandScan(cacheKey);
  if (exact) return exact;
  if (!physicsKey) return null;
  const entry = physicsEntries.get(physicsKey);
  if (!entry) return null;
  const isPureTranslation = Math.abs(target.yawRad - entry.origin.yawRad) <= 1e-6;
  const source = isPureTranslation && entry.native ? entry.native : entry.mapped;
  if (!source) return null;
  const transformed = rigidTransformCachedIslandScan(source, entry.origin, target);
  if (!transformed) return null;
  if (cacheKey) {
    entries.set(cacheKey, { status: 'ready', value: transformed });
    trim();
  }
  return transformed;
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
    s.overhangSelfSupportAngleDeg,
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
