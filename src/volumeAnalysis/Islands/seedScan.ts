import * as THREE from 'three';
import { isTauriRuntime } from '@/utils/tauriRuntime';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { withResidentMesh, type ResidentWorldTransform } from '@/utils/residentMesh';

import {
  cancelIslandScanPending,
  islandScanCacheKey,
  markIslandScanPending,
  readCachedIslandScan,
  writeCachedIslandScan,
  type IslandScanSettings,
} from './scanCache';
import { OVERHANG_FOOTPRINT_PX_MM } from './types';
import type { CombinedNativeScanResult } from './useIslands';

/**
 * Scan an imported model while its blocking dialog is still up, so the model
 * lands with its islands already known instead of scanning a moment later.
 *
 * Best effort and never awaited by the import: the result is cached under the
 * hook's key, and the hook either finds it, waits for it (the entry is pending
 * until then), or scans as before when the pose or a setting moved.
 */
export async function prefetchIslandScanForImport(args: {
  modelId: string;
  sourcePath: string;
  geometry: THREE.BufferGeometry;
  geometryUuid: string;
  transform: {
    position: { x: number; y: number; z: number };
    rotation: { x: number; y: number; z: number };
    scale: { x: number; y: number; z: number };
  };
  settings: IslandScanSettings;
}): Promise<void> {
  if (!isTauriRuntime()) return;
  const key = islandScanCacheKey({
    modelId: args.modelId,
    sourcePath: args.sourcePath,
    geometryUuid: args.geometryUuid,
    transform: args.transform,
    settings: args.settings,
  });
  if (!key || readCachedIslandScan(key)) return;
  markIslandScanPending(key);
  try {
    const tauri = await loadTauriCore();
    if (!tauri) {
      cancelIslandScanPending(key);
      return;
    }
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(args.transform.position.x, args.transform.position.y, args.transform.position.z),
      quaternionFromGlobalEuler(args.transform.rotation),
      new THREE.Vector3(args.transform.scale.x, args.transform.scale.y, args.transform.scale.z),
    );
    const geometry = args.geometry;
    const bb = geometry.boundingBox
      ?? new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position') as THREE.BufferAttribute);
    const center = bb.getCenter(new THREE.Vector3());
    const world: ResidentWorldTransform = {
      center: [center.x, center.y, center.z],
      matrix: Array.from(matrix.elements),
      mode: 'oneRounding',
    };
    const combined = await withResidentMesh(tauri, geometry, (meshId) => (
      tauri.invoke<CombinedNativeScanResult>('scan_islands_staged', {
        meshId,
        world,
        layerHeightMm: args.settings.layerHeightMm,
        pxMm: args.settings.pxMm,
        supportBufferMm: args.settings.supportBufMm,
        connectivity: args.settings.connectivity,
        k: args.settings.minimaK,
        overhangSelfSupportAngleDeg: args.settings.overhangSelfSupportAngleDeg,
        overhangPxMm: OVERHANG_FOOTPRINT_PX_MM,
        hasRaft: args.settings.hasRaft,
      })
    ));
    writeCachedIslandScan(key, { kind: 'native', combined });
  } catch {
    cancelIslandScanPending(key);
  }
}
