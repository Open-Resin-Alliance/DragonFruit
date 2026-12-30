import * as THREE from 'three';
import { geometryFromIndexedMesh, indexedMeshFromGeometry } from '@/utils/indexedGeometry';
import { dropNativeMeshes, openNativeMeshClient } from '@/utils/nativeMeshStore';
import { geometryFromResident, withResidentMeshes } from '@/utils/residentMesh';
import { loadTauriCore } from '@/utils/tauriMeshBridge';

/** A model and its supports joined into one mesh, model triangles first. */
export type MergedSupportGeometry = {
  geometry: THREE.BufferGeometry;
  modelTriangleCount: number;
  supportTriangleCount: number;
};

/**
 * `model` followed by `support` placed in the model's local frame: each support vertex becomes
 * `supportToModel · (p − supportCenter) + modelCenter`, rounded to `f32` once. Under Tauri the
 * merge runs on the resident meshes and the merged mesh stays resident.
 */
export async function mergeSupportGeometry(
  model: THREE.BufferGeometry,
  modelCenter: THREE.Vector3,
  support: THREE.BufferGeometry,
  supportCenter: THREE.Vector3,
  supportToModel: THREE.Matrix4,
): Promise<MergedSupportGeometry> {
  const modelTriangleCount = model.getIndex()!.count / 3;
  const supportTriangleCount = support.getIndex()!.count / 3;
  const core = await loadTauriCore();
  if (core) {
    return withResidentMeshes(core, [model, support], async ([modelId, supportId]) => {
      const mapped = await core.invoke<{ meshId: string }>('mesh_store_transform', {
        meshId: supportId,
        pre: supportCenter.toArray(),
        matrix: supportToModel.elements,
        post: modelCenter.toArray(),
        mode: 'oneRounding',
        swapWhenMirrored: false,
      });
      try {
        const clientId = await openNativeMeshClient(core);
        const merged = await core.invoke<{ meshId: string }>('mesh_store_concat', {
          meshIds: [modelId, mapped.meshId],
          clientId,
        });
        const geometry = await geometryFromResident(core, merged.meshId);
        return { geometry, modelTriangleCount, supportTriangleCount };
      } finally {
        await dropNativeMeshes(core, [mapped.meshId]).catch(() => undefined);
      }
    });
  }

  const modelMesh = indexedMeshFromGeometry(model);
  const supportMesh = indexedMeshFromGeometry(support);
  const modelPositions = modelMesh.positions;
  const supportPositions = supportMesh.positions;

  const combinedPositions = new Float32Array(modelPositions.length + supportPositions.length);
  combinedPositions.set(modelPositions, 0);
  const tempV = new THREE.Vector3();
  for (let i = 0, target = modelPositions.length; i < supportPositions.length; i += 3, target += 3) {
    tempV.set(
      supportPositions[i] - supportCenter.x,
      supportPositions[i + 1] - supportCenter.y,
      supportPositions[i + 2] - supportCenter.z,
    );
    tempV.applyMatrix4(supportToModel);
    combinedPositions[target] = tempV.x + modelCenter.x;
    combinedPositions[target + 1] = tempV.y + modelCenter.y;
    combinedPositions[target + 2] = tempV.z + modelCenter.z;
  }
  const modelVertexCount = modelPositions.length / 3;
  const combinedIndex = new Uint32Array(modelMesh.index.length + supportMesh.index.length);
  combinedIndex.set(modelMesh.index, 0);
  for (let i = 0; i < supportMesh.index.length; i++) {
    combinedIndex[modelMesh.index.length + i] = supportMesh.index[i] + modelVertexCount;
  }

  return {
    geometry: geometryFromIndexedMesh({ positions: combinedPositions, index: combinedIndex }),
    modelTriangleCount,
    supportTriangleCount,
  };
}
