import * as THREE from 'three';
import { base64ToBytes, bytesToBase64 } from '@/utils/base64';
import { geometryFromIndexedMesh, indexedMeshFromGeometry, weldExactPositions } from '@/utils/indexedGeometry';

/** Capture an indexed geometry as a base64 Float32 corner snapshot in triangle order (for history/undo). */
export function snapshotGeometryPositions(geometry: THREE.BufferGeometry): {
  sourcePositionsBase64: string;
  sourcePositionCount: number;
} {
  const { positions, index } = indexedMeshFromGeometry(geometry);
  const corners = new Float32Array(index.length * 3);
  for (let i = 0; i < index.length; i++) {
    const vertex = index[i] * 3;
    corners[i * 3] = positions[vertex];
    corners[i * 3 + 1] = positions[vertex + 1];
    corners[i * 3 + 2] = positions[vertex + 2];
  }

  return {
    sourcePositionsBase64: bytesToBase64(new Uint8Array(corners.buffer)),
    sourcePositionCount: index.length,
  };
}

/** Rebuild an indexed BufferGeometry from a base64 corner snapshot. Returns null if invalid. */
export function geometryFromSnapshot(snapshot: {
  sourcePositionsBase64?: string;
  sourcePositionCount?: number;
}): THREE.BufferGeometry | null {
  const base64 = snapshot.sourcePositionsBase64;
  const count = snapshot.sourcePositionCount;
  if (!base64 || !Number.isFinite(count) || (count as number) <= 0) {
    return null;
  }

  const bytes = base64ToBytes(base64);
  if (bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
    return null;
  }

  const corners = new Float32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength / Float32Array.BYTES_PER_ELEMENT,
  );
  if (corners.length !== (count as number) * 3 || (count as number) % 3 !== 0) {
    return null;
  }

  const geometry = geometryFromIndexedMesh(weldExactPositions(corners));
  geometry.computeBoundingSphere();
  return geometry;
}
