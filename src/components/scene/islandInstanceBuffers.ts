import * as THREE from 'three';

import type { IslandInstances } from '@/volumeAnalysis/Islands/islandInstances';

/**
 * Retained instance storage and the buffer sync that goes with it.
 *
 * Lives outside `IslandInstancesOverlay` so the mutation of a three.js geometry
 * happens through a call the React Compiler cannot see into (the same reason
 * `assignFields` exists). Rebuilding the geometry per `instances` identity — the
 * previous shape — allocated and uploaded a fresh pair of buffers sized to the
 * total contact-voxel count on every scan, toggle, or support edit.
 */
export interface IslandInstanceBuffers {
  /** Instance capacity of the two arrays below, in instances. */
  capacity: number;
  centerRadius: Float32Array;
  meta: Float32Array;
  centerAttribute: THREE.InstancedBufferAttribute;
  metaAttribute: THREE.InstancedBufferAttribute;
}

/** World bounds of the whole instance set, so frustum culling can drop it. */
export function instanceBounds(instances: IslandInstances): THREE.Sphere {
  const data = instances.centerRadius;
  if (instances.count === 0) return new THREE.Sphere();

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let maxRadius = 0;

  for (let i = 0; i < instances.count; i++) {
    const x = data[i * 4];
    const y = data[i * 4 + 1];
    const z = data[i * 4 + 2];
    const r = data[i * 4 + 3];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
    if (r > maxRadius) maxRadius = r;
  }

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  const dx = maxX - cx;
  const dy = maxY - cy;
  const dz = maxZ - cz;
  return new THREE.Sphere(new THREE.Vector3(cx, cy, cz), Math.sqrt(dx * dx + dy * dy + dz * dz) + maxRadius);
}

function growBuffers(
  geometry: THREE.InstancedBufferGeometry,
  capacity: number,
): IslandInstanceBuffers {
  const centerRadius = new Float32Array(capacity * 4);
  const meta = new Float32Array(capacity * 2);
  const centerAttribute = new THREE.InstancedBufferAttribute(centerRadius, 4);
  const metaAttribute = new THREE.InstancedBufferAttribute(meta, 2);
  centerAttribute.setUsage(THREE.DynamicDrawUsage);
  metaAttribute.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('aCenterRadius', centerAttribute);
  geometry.setAttribute('aMeta', metaAttribute);
  return { capacity, centerRadius, meta, centerAttribute, metaAttribute };
}

/**
 * Copy `instances` into the overlay's retained arrays, growing them only when
 * the instance count outgrows the current capacity. Returns the buffers to keep
 * in the caller's ref.
 */
export function syncIslandInstanceBuffers(
  geometry: THREE.InstancedBufferGeometry,
  buffers: IslandInstanceBuffers | null,
  instances: IslandInstances,
): IslandInstanceBuffers | null {
  const count = instances.count;
  if (count === 0) return buffers;

  let next = buffers;
  if (!next || next.capacity < count) {
    next = growBuffers(geometry, Math.max(count, Math.ceil((next?.capacity ?? 0) * 1.5)));
  }

  next.centerRadius.set(instances.centerRadius);
  next.meta.set(instances.meta);
  next.centerAttribute.needsUpdate = true;
  next.metaAttribute.needsUpdate = true;
  geometry.instanceCount = count;
  geometry.boundingSphere = instanceBounds(instances);
  return next;
}
