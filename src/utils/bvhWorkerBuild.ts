/**
 * An import's BVH build, split so `bvh.worker.ts` can run it: the client sends copies of a
 * geometry's arrays, the worker builds the tree `accelerateGeometry` builds, with the same
 * options, and the client puts it on the geometry. It is the same tree byte for byte, so
 * raycasts, and the supports placed from them, do not change.
 */

import * as THREE from 'three';
import { MeshBVH, type SerializedBVH } from 'three-mesh-bvh';

import { BVH_OPTIONS } from './bvh';

export interface BvhBuildRequest {
  position: Float32Array<ArrayBuffer>;
  index: Uint32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
  groups: Array<{ start: number; count: number; materialIndex?: number }>;
  drawRange: { start: number; count: number };
}

/** A serialized tree; 0.8.3's `SerializedBVH` typings omit `indirectBuffer`. */
export interface BuiltBvh {
  roots: ArrayBuffer[];
  indirectBuffer: Uint32Array | null;
}

export type BvhBuildResponse = { built: BuiltBvh } | { error: string };

/** Copies of `geometry`'s arrays, or null when they are not an index over `Float32` positions. */
export function bvhBuildRequest(geometry: THREE.BufferGeometry): BvhBuildRequest | null {
  const position = geometry.getAttribute('position');
  const index = geometry.getIndex()?.array;
  if (!(position instanceof THREE.BufferAttribute) || !(position.array instanceof Float32Array)) return null;
  if (!(index instanceof Uint32Array || index instanceof Uint16Array)) return null;
  return {
    position: position.array.slice(),
    index: index.slice(),
    groups: geometry.groups.map(({ start, count, materialIndex }) => ({ start, count, materialIndex })),
    drawRange: { start: geometry.drawRange.start, count: geometry.drawRange.count },
  };
}

/** The tree `accelerateGeometry` builds over the request's arrays. */
export function buildBvh(request: BvhBuildRequest): BuiltBvh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(request.position, 3));
  geometry.setIndex(new THREE.BufferAttribute(request.index, 1));
  for (const { start, count, materialIndex } of request.groups) geometry.addGroup(start, count, materialIndex);
  geometry.setDrawRange(request.drawRange.start, request.drawRange.count);
  const serialized: SerializedBVH & Partial<BuiltBvh> = MeshBVH.serialize(
    new MeshBVH(geometry, BVH_OPTIONS),
    { cloneBuffers: false },
  );
  return { roots: serialized.roots, indirectBuffer: serialized.indirectBuffer ?? null };
}

/** Puts a tree from {@link buildBvh} on the geometry it was built from, as `computeBoundsTree` does. */
export function adoptBvh(geometry: THREE.BufferGeometry, built: BuiltBvh): void {
  const index = geometry.getIndex();
  if (!index) throw new Error('adoptBvh: geometry has no index');
  // The index stays as it is: an indirect tree orders its own buffer, not the index.
  const data: SerializedBVH & BuiltBvh = { ...built, index: index.array };
  const bvh = MeshBVH.deserialize(data, geometry, { setIndex: false });
  geometry.boundsTree = bvh;
  if (!geometry.boundingBox) geometry.boundingBox = bvh.getBoundingBox(new THREE.Box3());
}
