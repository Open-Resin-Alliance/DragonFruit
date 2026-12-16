import * as THREE from 'three';
import type { IndexedMeshArrays } from '@/utils/dfim';
import { withNativeIndexedMesh } from '@/utils/nativeMeshStore';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import type { DetectedIsland } from './types';

/** Raw shape returned by the `scan_mesh_minima` Tauri command (camelCase). */
interface RawLocalMinimum {
  vertexIndex: number;
  position: { x: number; y: number; z: number };
  seedTriangleId: number;
}

/**
 * Runs the Rust mesh-minima scanner on a world-space (build-plate) mesh, mapped to
 * {@link DetectedIsland}s (source 'minima'). Rejects outside Tauri; callers treat that as "no minima".
 */
export async function scanMeshMinima(mesh: IndexedMeshArrays, k?: number): Promise<DetectedIsland[]> {
  const core = await loadTauriCore();
  if (!core) throw new Error('scanMeshMinima: the Tauri runtime is not available');
  const raw = await withNativeIndexedMesh(core, mesh, (meshId) => (
    core.invoke<RawLocalMinimum[]>('scan_mesh_minima', { meshId, k })
  ));
  return raw.map((m, i) => ({
    id: `m${i}`,
    source: 'minima' as const,
    contact: new THREE.Vector3(m.position.x, m.position.y, m.position.z),
    baseZ: m.position.z,
    vertexIndex: m.vertexIndex,
    seedTriangleId: m.seedTriangleId,
  }));
}
