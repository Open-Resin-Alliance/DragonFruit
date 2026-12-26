import type * as THREE from 'three';
import type { MirrorAxis } from '@/features/mirror/types';
import { geometryFromResident, withResidentMesh } from '@/utils/residentMesh';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';

/**
 * `source` reflected across `axes` in the native mesh store. The vertex order does not change,
 * so every other attribute (the baked AO among them) is kept by reference.
 */
export async function mirrorGeometryResident(
  core: TauriCoreModule,
  source: THREE.BufferGeometry,
  axes: MirrorAxis[],
): Promise<THREE.BufferGeometry> {
  const { meshId } = await withResidentMesh(core, source, (sourceId) => (
    core.invoke<{ meshId: string }>('mesh_store_mirror', { meshId: sourceId, axes })
  ));
  const mirrored = await geometryFromResident(core, meshId);
  for (const name of Object.keys(source.attributes)) {
    if (name !== 'position') mirrored.setAttribute(name, source.getAttribute(name));
  }
  mirrored.computeBoundingSphere();
  return mirrored;
}
