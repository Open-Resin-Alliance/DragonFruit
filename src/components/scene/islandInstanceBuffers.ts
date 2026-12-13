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

/**
 * Draw-order tier for an encoded island visual type:
 * `0` = Voxel / Consolidated Voxel footprints,
 * `1` = Minima pins,
 * `2` = Coincident (intersection) pins.
 * Suppressed types carry a `+8` visual offset.
 */
export function islandInstanceTier(encodedType: number): 0 | 1 | 2 {
  const base = encodedType >= 8 ? encodedType - 8 : encodedType;
  if (base > 1.5 && base < 2.5) return 2; // Coincident
  if (base > 0.5 && base < 1.5) return 1; // Minima
  return 0; // Voxel / Consolidated Voxel
}

function clearStaleMaxInstanceCount(geometry: THREE.InstancedBufferGeometry): void {
  delete (geometry as THREE.InstancedBufferGeometry & { _maxInstanceCount?: number })._maxInstanceCount;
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
  clearStaleMaxInstanceCount(geometry);
  return { capacity, centerRadius, meta, centerAttribute, metaAttribute };
}

/**
 * Copy `instances` into the overlay's retained arrays, growing them only when
 * the instance count outgrows the current capacity. Enforces stable 3-tier
 * draw order (Tier 0 Voxel -> Tier 1 Minima -> Tier 2 Coincident) and clears
 * Three.js's cached `_maxInstanceCount` cap so subsequent growth never
 * truncates trailing pins.
 */
export function syncIslandInstanceBuffers(
  geometry: THREE.InstancedBufferGeometry,
  buffers: IslandInstanceBuffers | null,
  instances: IslandInstances,
): IslandInstanceBuffers | null {
  const count = instances.count;
  if (count === 0) {
    geometry.instanceCount = 0;
    geometry.boundingSphere = new THREE.Sphere();
    return buffers;
  }

  let next = buffers;
  if (!next || next.capacity < count) {
    next = growBuffers(geometry, Math.max(count, Math.ceil((next?.capacity ?? 0) * 1.5)));
  }

  const srcCr = instances.centerRadius;
  const srcMeta = instances.meta;
  let isOrdered = true;
  let prevTier = 0;
  for (let i = 0; i < count; i++) {
    const tier = islandInstanceTier(srcMeta[i * 2 + 1]);
    if (tier < prevTier) {
      isOrdered = false;
      break;
    }
    prevTier = tier;
  }

  if (isOrdered) {
    next.centerRadius.set(srcCr.length === count * 4 ? srcCr : srcCr.subarray(0, count * 4));
    next.meta.set(srcMeta.length === count * 2 ? srcMeta : srcMeta.subarray(0, count * 2));
  } else {
    let c0 = 0;
    let c1 = 0;
    for (let i = 0; i < count; i++) {
      const tier = islandInstanceTier(srcMeta[i * 2 + 1]);
      if (tier === 0) c0++;
      else if (tier === 1) c1++;
    }
    let o0 = 0;
    let o1 = c0;
    let o2 = c0 + c1;
    const dstCr = next.centerRadius;
    const dstMeta = next.meta;
    for (let i = 0; i < count; i++) {
      const tier = islandInstanceTier(srcMeta[i * 2 + 1]);
      const dst = tier === 0 ? o0++ : tier === 1 ? o1++ : o2++;
      const si4 = i * 4;
      const di4 = dst * 4;
      dstCr[di4] = srcCr[si4];
      dstCr[di4 + 1] = srcCr[si4 + 1];
      dstCr[di4 + 2] = srcCr[si4 + 2];
      dstCr[di4 + 3] = srcCr[si4 + 3];
      const si2 = i * 2;
      const di2 = dst * 2;
      dstMeta[di2] = srcMeta[si2];
      dstMeta[di2 + 1] = srcMeta[si2 + 1];
    }
  }

  next.centerAttribute.needsUpdate = true;
  next.metaAttribute.needsUpdate = true;
  clearStaleMaxInstanceCount(geometry);
  geometry.instanceCount = count;
  geometry.boundingSphere = instanceBounds(instances);
  return next;
}
