import * as THREE from 'three';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { buildModelEdgeGeometry } from '@/hooks/useStlGeometry';
import type { LoadedModel } from './useSceneCollectionManager';
import { accelerateGeometry } from '@/utils/bvh';
import { extractTriangleRange } from '@/utils/indexedGeometry';
import { geometryFromResident, withResidentMesh } from '@/utils/residentMesh';
import { loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import { computeFlatteningPlanes } from '@/features/placeOnFace/logic/computeFlatteningPlanes';

export type ClassifiedSupportGeometrySplit = {
  modelGeometry: GeometryWithBounds;
  supportGeometry: GeometryWithBounds;
  modelPosition: THREE.Vector3;
  supportPosition: THREE.Vector3;
  modelTriangleCount: number;
  supportTriangleCount: number;
  totalTriangleCount: number;
};

function buildGeometryWithBounds(
  geometry: THREE.BufferGeometry,
  triangleCount: number,
  interactive: boolean,
  computeEdgeGeometry: boolean,
): GeometryWithBounds {
  const bbox = geometry.boundingBox?.clone() ?? new THREE.Box3();
  const center = bbox.getCenter(new THREE.Vector3());
  const size = bbox.getSize(new THREE.Vector3());

  if (!interactive) {
    return { geometry, bbox, center, size, flatteningPlanes: [] };
  }

  accelerateGeometry(geometry);
  const flatteningPlanes = triangleCount * 3 < 15_000_000
    ? computeFlatteningPlanes(geometry)
    : [];
  const edgeGeometry = computeEdgeGeometry ? buildModelEdgeGeometry(geometry) : undefined;

  return { geometry, bbox, center, size, flatteningPlanes, edgeGeometry };
}

/** The resident ids of the model section `[0, m)` and the support section `[m, total)` of `meshId`. */
export async function extractResidentSections(
  core: TauriCoreModule,
  meshId: string,
  modelTriangleCount: number,
  totalTriangleCount: number,
): Promise<[string, string]> {
  const { meshIds } = await core.invoke<{ meshIds: string[] }>('mesh_store_extract_ranges', {
    meshId,
    ranges: [[0, modelTriangleCount], [modelTriangleCount, totalTriangleCount]],
  });
  return [meshIds[0], meshIds[1]];
}

async function extractSections(
  geometry: THREE.BufferGeometry,
  modelTriangleCount: number,
  totalTriangleCount: number,
): Promise<THREE.BufferGeometry[]> {
  const core = await loadTauriCore();
  if (!core) {
    return [
      extractTriangleRange(geometry, 0, modelTriangleCount),
      extractTriangleRange(geometry, modelTriangleCount, totalTriangleCount),
    ];
  }
  const ids = await withResidentMesh(core, geometry, (meshId) => (
    extractResidentSections(core, meshId, modelTriangleCount, totalTriangleCount)
  ));
  return Promise.all(ids.map((id) => geometryFromResident(core, id)));
}

/** Where a part whose local bounds centre on `partCenter` sits so it stays where it was in `source`. */
export function splitPartPosition(source: LoadedModel, partCenter: THREE.Vector3): THREE.Vector3 {
  const rotation = new THREE.Quaternion().setFromEuler(source.transform.rotation);
  const offset = partCenter.clone().sub(source.geometry.center);
  offset.multiply(source.transform.scale).applyQuaternion(rotation);
  return source.transform.position.clone().add(offset);
}

export async function splitClassifiedSupportGeometry(
  source: LoadedModel,
  options: { interactive?: boolean; computeEdgeGeometry?: boolean } = {},
): Promise<ClassifiedSupportGeometrySplit | null> {
  const modelTriangleCount = Math.floor(
    source.geometry.meshDefects?.nativeRepairReport?.model_triangle_count ?? 0,
  );
  if (modelTriangleCount <= 0) return null;

  const geometry = source.geometry.geometry;
  const index = geometry.getIndex();
  if (!index) return null;

  const totalTriangleCount = index.count / 3;
  const supportTriangleCount = totalTriangleCount - modelTriangleCount;
  if (supportTriangleCount <= 0) return null;

  const interactive = options.interactive === true;
  const computeEdgeGeometry = options.computeEdgeGeometry === true;
  const [modelSection, supportSection] = await extractSections(geometry, modelTriangleCount, totalTriangleCount);
  const modelGeometry = buildGeometryWithBounds(
    modelSection,
    modelTriangleCount,
    interactive,
    computeEdgeGeometry,
  );
  const supportGeometry = buildGeometryWithBounds(
    supportSection,
    supportTriangleCount,
    interactive,
    computeEdgeGeometry,
  );

  return {
    modelGeometry,
    supportGeometry,
    modelPosition: splitPartPosition(source, modelGeometry.center),
    supportPosition: splitPartPosition(source, supportGeometry.center),
    modelTriangleCount,
    supportTriangleCount,
    totalTriangleCount,
  };
}
