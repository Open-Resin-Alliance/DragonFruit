import * as THREE from 'three';
import { withResidentMesh, type ResidentWorldTransform } from '@/utils/residentMesh';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import type { DetectedIsland } from './types';

/** Raw shape returned by the `scan_mesh_minima` Tauri command (camelCase). */
interface RawLocalMinimum {
  vertexIndex: number;
  position: { x: number; y: number; z: number };
  seedTriangleId: number;
  persistenceMm?: number;
  basinAreaMm2?: number;
  prominenceMm?: number;
}

/**
 * Runs the Rust mesh-minima scanner on the geometry's resident mesh placed in world space
 * (build plate) by `world`, mapped to {@link DetectedIsland}s (source 'minima'). Rejects
 * outside Tauri; callers treat that as "no minima".
 */
export async function scanMeshMinima(
  geometry: THREE.BufferGeometry,
  world: ResidentWorldTransform,
  k?: number,
): Promise<DetectedIsland[]> {
  const core = await loadTauriCore();
  if (!core) throw new Error('scanMeshMinima: the Tauri runtime is not available');
  const raw = await withResidentMesh(core, geometry, (meshId) => (
    core.invoke<RawLocalMinimum[]>('scan_mesh_minima', { meshId, world, k })
  ));
  return raw.map((m, i) => ({
    id: `m${i}`,
    source: 'minima' as const,
    contact: new THREE.Vector3(m.position.x, m.position.y, m.position.z),
    baseZ: m.position.z,
    vertexIndex: m.vertexIndex,
    seedTriangleId: m.seedTriangleId,
    persistenceMm: m.persistenceMm,
    basinAreaMm2: m.basinAreaMm2,
    ...(m.prominenceMm !== undefined ? { prominenceMm: m.prominenceMm } : {}),
  }));
}
