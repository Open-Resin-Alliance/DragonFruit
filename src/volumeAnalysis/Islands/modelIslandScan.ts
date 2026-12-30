import * as THREE from 'three';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import { withResidentMesh, type ResidentWorldTransform } from '@/utils/residentMesh';
import { isTauriRuntime } from '@/utils/tauriRuntime';
import { transformedIndexedMesh } from '@/utils/indexedGeometry';
import { detectVoxelIslands } from './detect';
import { classifyIntersection } from './intersection';
import { remapOverhangTriangleIds } from './remapOverhangTriangles';
import { scanMeshMinima } from './meshMinima';
import {
  filterVoxelIslandsByMinArea,
  mergeOverhangResults,
  overhangRegionToIsland,
  resolveNativeSubVolumeBranches,
  scanNeedsCoverage,
  type CombinedNativeScanResult,
} from './useIslands';
import {
  islandScanCacheKey,
  islandScanPhysicsKey,
  readCachedIslandScan,
  readOrTransformCachedIslandScan,
  writeCachedIslandScan,
  writeMappedIslandScanForPhysics,
  type CachedIslandScan,
  type IslandScanSettings,
} from './scanCache';
import { annotateAndCountSupports, buildIslandContactGrid } from './contactGrid';
import { applyFilter, DEFAULT_FILTER_TOGGLES } from './filtering';
import {
  OVERHANG_FOOTPRINT_PX_MM,
  type DetectedIsland,
  type OverhangScan,
  type SubVolumeBranch,
  type TipInfo,
} from './types';
import { contactEndpointsFor, SUPPORT_TYPES } from '@/supports/supportTypeRegistry';
import { getSnapshot } from '@/supports/state';

type ScanModelTransform = {
  position: THREE.Vector3;
  rotation: THREE.Euler;
  scale: THREE.Vector3;
};

type ScanModelGeometry = {
  geometry: THREE.BufferGeometry;
};

export type MappedModelIslandScan = {
  voxel: DetectedIsland[];
  minima: DetectedIsland[];
  overhang: DetectedIsland[];
  toppleCoverage: boolean;
  dragTotalMm3: number;
  subVolumeBranches: SubVolumeBranch[] | undefined;
  subVolumeScanned: boolean;
};

export type ModelIslandScanInput = {
  model: {
    id: string;
    sourcePath?: string | null;
    geometry: ScanModelGeometry;
    transform: ScanModelTransform;
  };
  layerHeightMm: number;
  pxMm: number;
  supportBufMm: number;
  connectivity: 4 | 8;
  minimaK: number;
  minAreaMm2: number;
  hasRaft: boolean;
  overhangSelfSupportAngleDeg: number;
  forceRescan?: boolean;
  onProgress?: (progress: {
    done: number;
    total: number;
    phase?: string;
    phaseNumber?: number;
    phaseCount?: number;
  } | null) => void;
  isCancelled?: () => boolean;
};

export type ScanModelStructuralIslandsArgs = ModelIslandScanInput & {
  areaPerSupport: number;
};


type MappedNativeScan = {
  mapped: Extract<CachedIslandScan, { kind: 'client' }>;
  toppleCoverage: boolean;
  dragTotalMm3: number;
  subVolumeBranches: SubVolumeBranch[] | undefined;
  subVolumeScanned: boolean;
};

function mapNativeScan(
  combined: CombinedNativeScanResult,
  geometry: THREE.BufferGeometry,
  transform: ScanModelTransform,
  idsIndexGeometry: boolean,
): MappedNativeScan {
  const voxel: DetectedIsland[] = combined.voxelIslands.map((v) => ({
    id: v.id,
    source: 'voxel',
    contact: new THREE.Vector3(v.contact.x, v.contact.y, v.contact.z),
    baseZ: v.baseZ,
    rawBaseZ: v.rawBaseZ,
    areaMm2: v.areaMm2,
    peakAreaMm2: v.peakAreaMm2 ?? v.maxAreaMm2,
    isDetached: v.isDetached,
    layerSpan: v.layerSpan,
    contactVoxels: v.contactVoxels && v.contactVoxels.length >= 2
      ? { xy: new Float32Array(v.contactVoxels), z: null, count: v.contactVoxels.length / 2 }
      : undefined,
  }));
  const minima: DetectedIsland[] = combined.minimaIslands.map((m, i) => ({
    id: `m${i}`,
    source: 'minima',
    contact: new THREE.Vector3(m.position.x, m.position.y, m.position.z),
    baseZ: m.position.z,
    vertexIndex: m.vertexIndex,
    seedTriangleId: m.seedTriangleId,
    persistenceMm: m.persistenceMm,
    basinAreaMm2: m.basinAreaMm2,
    ...(m.prominenceMm !== undefined ? { prominenceMm: m.prominenceMm } : {}),
    ...(m.escapeHeightMm !== undefined ? { escapeHeightMm: m.escapeHeightMm } : {}),
    ...(m.lateralWallDistMm !== undefined ? { lateralWallDistMm: m.lateralWallDistMm } : {}),
    ...(m.prominenceCapped !== undefined ? { prominenceCapped: m.prominenceCapped } : {}),
  }));
  const overhang = remapOverhangTriangleIds(
    combined.overhangIslands ?? [],
    geometry,
    transform,
    { idsIndexGeometry },
  ).map(overhangRegionToIsland);
  const toppleCoverage = scanNeedsCoverage(combined.stability);
  const dragTotalMm3 = combined.stability?.dragMomentMm3 ?? 0;
  const { subVolumeBranches, subVolumeScanned } = resolveNativeSubVolumeBranches(combined);
  return {
    mapped: {
      kind: 'client',
      voxel,
      minima,
      overhang,
      toppleCoverage,
      dragTotalMm3,
      subVolumeBranches,
      subVolumeScanned,
    },
    toppleCoverage,
    dragTotalMm3,
    subVolumeBranches,
    subVolumeScanned,
  };
}

export function collectModelSupportTips(modelId: string): TipInfo[] {
  const state = getSnapshot();
  const tips = new Map<string, TipInfo>();

  for (const descriptor of SUPPORT_TYPES) {
    const collection = (state as unknown as Record<string, Record<string, unknown> | undefined>)[descriptor.location.key];
    if (!collection) continue;
    for (const entity of Object.values(collection)) {
      const fields = entity as Record<string, unknown>;
      if (fields.modelId !== modelId) continue;
      for (const contact of contactEndpointsFor(descriptor.id)) {
        const primitive = fields[contact.field];
        if (!primitive || typeof primitive !== 'object') continue;
        const record = primitive as {
          pos?: { x: number; y: number; z: number };
          contactDiameterMm?: number;
          profile?: { contactDiameterMm?: number };
        };
        if (!record.pos) continue;
        const { x, y, z } = record.pos;
        const diameterMm = contact.kind === 'disk'
          ? (record.contactDiameterMm ?? 0.4)
          : (record.profile?.contactDiameterMm ?? 0.4);
        const key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
        tips.set(key, { pos: new THREE.Vector3(x, y, z), diameterMm });
      }
    }
  }

  return Array.from(tips.values());
}

function deriveStructuralIslands(
  voxel: DetectedIsland[],
  minima: DetectedIsland[],
  overhang: DetectedIsland[],
  modelId: string,
  layerHeightMm: number,
  pxMm: number,
  minAreaMm2: number,
  areaPerSupport: number,
): DetectedIsland[] {
  const filteredVoxel = filterVoxelIslandsByMinArea(voxel, minAreaMm2);
  const zBandMm = Math.max(2 * layerHeightMm, 0.10);
  const classified = classifyIntersection(filteredVoxel, minima, {
    xyToleranceMm: 0.5,
    zBandMm,
  });
  const merged = mergeOverhangResults(classified, overhang, {
    voxelPxMm: pxMm,
    layerHeightMm,
    overhangPxMm: OVERHANG_FOOTPRINT_PX_MM,
  }).islands;
  const contactGrid = buildIslandContactGrid(merged);
  const tips = collectModelSupportTips(modelId);
  const annotated = annotateAndCountSupports(
    merged,
    contactGrid,
    tips,
    0,
    areaPerSupport,
    layerHeightMm,
  );
  return applyFilter(annotated.map((island) => ({ ...island })), DEFAULT_FILTER_TOGGLES);
}

function buildScanCacheKeys(args: Omit<ModelIslandScanInput, 'onProgress' | 'isCancelled' | 'forceRescan'>) {
  const {
    model,
    layerHeightMm,
    pxMm,
    supportBufMm,
    connectivity,
    minimaK,
    minAreaMm2,
    hasRaft,
    overhangSelfSupportAngleDeg,
  } = args;
  const geometry = model.geometry.geometry;
  const transform = model.transform;
  const origin = {
    x: transform.position.x,
    y: transform.position.y,
    yawRad: transform.rotation.z,
  };
  const settings: IslandScanSettings = {
    layerHeightMm,
    pxMm,
    supportBufMm,
    connectivity,
    minimaK,
    minAreaMm2,
    hasRaft,
    overhangSelfSupportAngleDeg,
  };
  const keyParts = {
    modelId: model.id,
    sourcePath: model.sourcePath,
    geometryUuid: geometry.uuid,
    transform,
    settings,
  };
  return {
    origin,
    cacheKey: islandScanCacheKey(keyParts),
    physicsKey: islandScanPhysicsKey(keyParts),
  };
}

export function readCachedModelIslandScan(
  args: Omit<ModelIslandScanInput, 'onProgress' | 'isCancelled' | 'forceRescan'>,
): { cacheKey: string | null; physicsKey: string | null; scan: MappedModelIslandScan | null } {
  const { origin, cacheKey, physicsKey } = buildScanCacheKeys(args);
  const cached = readOrTransformCachedIslandScan(cacheKey, physicsKey, origin);
  if (!cached) {
    return { cacheKey, physicsKey, scan: null };
  }
  if (cached.kind === 'native') {
    const nativeMapped = mapNativeScan(cached.combined, args.model.geometry.geometry, args.model.transform, false);
    return {
      cacheKey,
      physicsKey,
      scan: {
        voxel: nativeMapped.mapped.voxel,
        minima: nativeMapped.mapped.minima,
        overhang: nativeMapped.mapped.overhang,
        toppleCoverage: nativeMapped.toppleCoverage,
        dragTotalMm3: nativeMapped.dragTotalMm3,
        subVolumeBranches: nativeMapped.subVolumeBranches,
        subVolumeScanned: nativeMapped.subVolumeScanned,
      },
    };
  }
  return {
    cacheKey,
    physicsKey,
    scan: {
      voxel: cached.voxel,
      minima: cached.minima,
      overhang: cached.overhang,
      toppleCoverage: cached.toppleCoverage,
      dragTotalMm3: cached.dragTotalMm3,
      subVolumeBranches: cached.subVolumeScanned
        ? (cached.subVolumeBranches ?? [])
        : cached.subVolumeBranches,
      subVolumeScanned: cached.subVolumeScanned ?? false,
    },
  };
}

export async function scanModelRawIslands(
  args: ModelIslandScanInput,
): Promise<MappedModelIslandScan | null> {
  const {
    model,
    layerHeightMm,
    pxMm,
    supportBufMm,
    connectivity,
    minimaK,
    hasRaft,
    overhangSelfSupportAngleDeg,
    forceRescan = false,
    onProgress,
    isCancelled,
  } = args;
  const geometry = model.geometry.geometry;
  const transform = model.transform;
  const { origin, cacheKey, physicsKey } = buildScanCacheKeys(args);

  if (isCancelled?.()) return null;

  if (!forceRescan) {
    const cached = readCachedModelIslandScan(args);
    if (cached.scan) return cached.scan;
  }

  const bb = geometry.boundingBox
    ?? new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position') as THREE.BufferAttribute);
  const center = bb.getCenter(new THREE.Vector3());
  const matrix = new THREE.Matrix4().compose(
    transform.position,
    quaternionFromGlobalEuler(transform.rotation),
    transform.scale,
  );
  const world: ResidentWorldTransform = {
    center: [center.x, center.y, center.z],
    matrix: matrix.elements,
    mode: 'oneRounding',
  };
  const tauri = await loadTauriCore();

  if (tauri && isTauriRuntime()) {
    try {
      const unlisten = await tauri.listen<{ done: number; total: number }>(
        'island-scan-progress',
        (event) => {
          if (isCancelled?.()) return;
          onProgress?.({ done: event.payload.done, total: event.payload.total });
        },
      );
      let combined: CombinedNativeScanResult;
      try {
        if (isCancelled?.()) return null;
        onProgress?.({ done: 0, total: 100 });
        combined = await withResidentMesh(tauri, geometry, (meshId) => (
          tauri.invoke<CombinedNativeScanResult>('scan_islands_staged', {
            meshId,
            world,
            layerHeightMm,
            pxMm,
            supportBufferMm: supportBufMm,
            connectivity,
            k: minimaK,
            overhangSelfSupportAngleDeg,
            overhangPxMm: OVERHANG_FOOTPRINT_PX_MM,
            hasRaft,
          })
        ));
      } finally {
        unlisten();
      }
      if (isCancelled?.()) return null;
      const nativeMapped = mapNativeScan(combined!, geometry, transform, true);
      if (cacheKey && (forceRescan || !readCachedIslandScan(cacheKey))) {
        writeCachedIslandScan(cacheKey, { kind: 'native', combined: combined! });
      }
      if (physicsKey) {
        writeMappedIslandScanForPhysics(physicsKey, origin, nativeMapped.mapped);
      }
      return {
        voxel: nativeMapped.mapped.voxel,
        minima: nativeMapped.mapped.minima,
        overhang: nativeMapped.mapped.overhang,
        toppleCoverage: nativeMapped.toppleCoverage,
        dragTotalMm3: nativeMapped.dragTotalMm3,
        subVolumeBranches: nativeMapped.subVolumeBranches,
        subVolumeScanned: nativeMapped.subVolumeScanned,
      };
    } catch (error) {
      console.warn('[Islands] batch native scan failed; falling back to client scan', error);
    }
  }

  if (isCancelled?.()) return null;
  const mesh = transformedIndexedMesh(geometry, matrix, center);
  const placed = {
    mesh,
    bbox: new THREE.Box3().setFromArray(mesh.positions),
  };

  let overhang: DetectedIsland[] = [];
  let toppleCoverage = true;
  let dragTotalMm3 = 0;
  if (tauri && isTauriRuntime()) {
    try {
      const scan = await withResidentMesh(tauri, geometry, (meshId) => (
        tauri.invoke<OverhangScan>('scan_overhangs_staged', {
          meshId,
          world,
          selfSupportAngleDeg: overhangSelfSupportAngleDeg,
          pxMm: OVERHANG_FOOTPRINT_PX_MM,
          label: model.sourcePath ?? null,
          hasRaft,
        })
      ));
      if (isCancelled?.()) return null;
      toppleCoverage = scanNeedsCoverage(scan.stability);
      dragTotalMm3 = scan.stability?.dragMomentMm3 ?? 0;
      overhang = remapOverhangTriangleIds(
        scan.regions,
        geometry,
        transform,
        { idsIndexGeometry: true },
      ).map(overhangRegionToIsland);
    } catch (error) {
      console.warn('[Islands] batch overhang scan failed (non-fatal)', error);
    }
  }
  if (isCancelled?.()) return null;

  const voxel = await detectVoxelIslands(
    placed,
    layerHeightMm,
    {
      pxMm,
      supportBufferMm: supportBufMm,
      connectivity,
      minAreaMm2: 0,
    },
    (done, total, phase, phaseNumber, phaseCount) => {
      if (isCancelled?.()) return;
      onProgress?.({ done, total, phase, phaseNumber, phaseCount });
    },
  );
  if (isCancelled?.()) return null;

  let minima: DetectedIsland[] = [];
  try {
    minima = await scanMeshMinima(geometry, world, minimaK);
  } catch (error) {
    console.error('[Islands] batch mesh-minima scan failed', error);
  }
  if (isCancelled?.()) return null;

  const clientMapped: Extract<CachedIslandScan, { kind: 'client' }> = {
    kind: 'client',
    voxel,
    minima,
    overhang,
    toppleCoverage,
    dragTotalMm3,
  };
  writeCachedIslandScan(cacheKey, clientMapped);
  if (physicsKey) {
    writeMappedIslandScanForPhysics(physicsKey, origin, clientMapped);
  }

  return {
    voxel,
    minima,
    overhang,
    toppleCoverage,
    dragTotalMm3,
    subVolumeBranches: undefined,
    subVolumeScanned: false,
  };
}

export async function scanModelStructuralIslands(
  args: ScanModelStructuralIslandsArgs,
): Promise<{ structuralIslands: DetectedIsland[]; subVolumeBranches?: SubVolumeBranch[] } | null> {
  const raw = await scanModelRawIslands(args);
  if (!raw) return null;
  return {
    structuralIslands: deriveStructuralIslands(
      raw.voxel,
      raw.minima,
      raw.overhang,
      args.model.id,
      args.layerHeightMm,
      args.pxMm,
      args.minAreaMm2,
      args.areaPerSupport,
    ),
    subVolumeBranches: raw.subVolumeBranches,
  };
}

