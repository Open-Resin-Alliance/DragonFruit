import * as THREE from 'three';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { buildModelEdgeGeometry } from '@/hooks/useStlGeometry';
import type { LoadedModel } from './useSceneCollectionManager';
import { accelerateGeometry } from '@/utils/bvh';
import { extractTriangleRange } from '@/utils/indexedGeometry';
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

export function splitClassifiedSupportGeometry(
  source: LoadedModel,
  options: { interactive?: boolean; computeEdgeGeometry?: boolean } = {},
): ClassifiedSupportGeometrySplit | null {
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
  const modelGeometry = buildGeometryWithBounds(
    extractTriangleRange(geometry, 0, modelTriangleCount),
    modelTriangleCount,
    interactive,
    computeEdgeGeometry,
  );
  const supportGeometry = buildGeometryWithBounds(
    extractTriangleRange(geometry, modelTriangleCount, totalTriangleCount),
    supportTriangleCount,
    interactive,
    computeEdgeGeometry,
  );

  const originalCenter = source.geometry.center;
  const rotation = new THREE.Quaternion().setFromEuler(source.transform.rotation);
  const adjustedPosition = (partCenter: THREE.Vector3) => {
    const offset = partCenter.clone().sub(originalCenter);
    offset.multiply(source.transform.scale).applyQuaternion(rotation);
    return source.transform.position.clone().add(offset);
  };

  return {
    modelGeometry,
    supportGeometry,
    modelPosition: adjustedPosition(modelGeometry.center),
    supportPosition: adjustedPosition(supportGeometry.center),
    modelTriangleCount,
    supportTriangleCount,
    totalTriangleCount,
  };
}
