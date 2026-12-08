import * as THREE from 'three';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import type { OverhangRegion } from './types';

export interface IslandTransform {
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number };
  scale: { x: number; y: number; z: number };
}

const CELL_MM = 0.01;
const cellKey = (x: number, y: number, z: number): string => (
  `${Math.round(x / CELL_MM)},${Math.round(y / CELL_MM)},${Math.round(z / CELL_MM)}`
);

/** How many (region, triangle) pairs are checked before trusting the scan ids. */
const SAMPLE_LIMIT = 24;

/**
 * Whether the scan's triangle ids already index the rendered geometry, judged
 * from a sample instead of the whole mesh. The full map costs ~650 ms per
 * million triangles (string keys), and the scan that produced these ids usually
 * ran on this very geometry.
 */
function idsAlreadyIndexRendered(
  regions: readonly OverhangRegion[],
  triCount: number,
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  index: THREE.BufferAttribute | null,
  center: THREE.Vector3,
  matrix: THREE.Matrix4,
): boolean {
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  let sampled = 0;
  const step = Math.max(1, Math.floor(regions.length / 8));
  for (let r = 0; r < regions.length && sampled < SAMPLE_LIMIT; r += step) {
    const region = regions[r];
    const centroids = region.triangleCentroids;
    if (!centroids || centroids.length === 0 || centroids.length !== region.triangleIds.length) continue;
    const take = Math.min(3, centroids.length);
    for (let k = 0; k < take && sampled < SAMPLE_LIMIT; k++) {
      const ti = region.triangleIds[k];
      if (!Number.isInteger(ti) || ti < 0 || ti >= triCount) return false;
      const i0 = index ? index.getX(ti * 3) : ti * 3;
      const i1 = index ? index.getX(ti * 3 + 1) : ti * 3 + 1;
      const i2 = index ? index.getX(ti * 3 + 2) : ti * 3 + 2;
      a.fromBufferAttribute(position, i0).sub(center).applyMatrix4(matrix);
      b.fromBufferAttribute(position, i1).sub(center).applyMatrix4(matrix);
      c.fromBufferAttribute(position, i2).sub(center).applyMatrix4(matrix);
      const scanned = centroids[k];
      // Mirrors `find`'s ±1 cell neighbourhood.
      if (Math.abs(Math.round((a.x + b.x + c.x) / 3 / CELL_MM) - Math.round(scanned[0] / CELL_MM)) > 1) return false;
      if (Math.abs(Math.round((a.y + b.y + c.y) / 3 / CELL_MM) - Math.round(scanned[1] / CELL_MM)) > 1) return false;
      if (Math.abs(Math.round((a.z + b.z + c.z) / 3 / CELL_MM) - Math.round(scanned[2] / CELL_MM)) > 1) return false;
      sampled++;
    }
  }
  return sampled > 0;
}

function clampIds(ids: readonly number[], triCount: number): number[] | null {
  let allValid = true;
  for (let i = 0; i < ids.length; i++) {
    const ti = ids[i];
    if (!Number.isInteger(ti) || ti < 0 || ti >= triCount) {
      allValid = false;
      break;
    }
  }
  if (allValid) return null;
  return ids.filter((ti) => Number.isInteger(ti) && ti >= 0 && ti < triCount);
}

function sanitizeRegion(region: OverhangRegion, triCount: number): OverhangRegion {
  const clamped = clampIds(region.triangleIds, triCount);
  return clamped === null ? region : { ...region, triangleIds: clamped };
}

function sanitizeRegions(regions: readonly OverhangRegion[], triCount: number): OverhangRegion[] {
  return regions.map((region) => sanitizeRegion(region, triCount));
}

/**
 * Remap scan triangle ids onto the rendered geometry by triangle centroid.
 *
 * The native scan is supposed to see the rendered triangle order, but a loader
 * that re-indexes or reorders its mesh (LYS in particular) can hand the overlay
 * ids that point at a different triangle. Centroids are invariant to that
 * ordering; this builds the rendered centroid map once and rewrites each
 * region's ids when every scanned centroid resolves. Unresolved regions keep
 * their ids rather than silently shading nothing.
 */
export function remapOverhangTriangleIds(
  regions: readonly OverhangRegion[],
  geometry: THREE.BufferGeometry | null | undefined,
  transform: IslandTransform,
  options?: { idsIndexGeometry?: boolean },
): OverhangRegion[] {
  if (!geometry || regions.length === 0) return [...regions];
  const position = geometry.getAttribute('position');
  if (!position) return [...regions];
  const index = geometry.index;
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(position.count / 3);
  // The ids came from a soup this geometry produced, so they already index it.
  if (options?.idsIndexGeometry) return sanitizeRegions(regions, triCount);
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const center = geometry.boundingBox?.getCenter(new THREE.Vector3()) ?? new THREE.Vector3();
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(transform.position.x, transform.position.y, transform.position.z),
    quaternionFromGlobalEuler(transform.rotation),
    new THREE.Vector3(transform.scale.x, transform.scale.y, transform.scale.z),
  );
  // Sampling costs a handful of triangles; the full map costs ~650 ms per
  // million, and it is only needed when a loader reordered the mesh.
  if (idsAlreadyIndexRendered(regions, triCount, position, index, center, matrix)) {
    return sanitizeRegions(regions, triCount);
  }
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const byCentroid = new Map<string, number[]>();
  for (let ti = 0; ti < triCount; ti++) {
    const i0 = index ? index.getX(ti * 3) : ti * 3;
    const i1 = index ? index.getX(ti * 3 + 1) : ti * 3 + 1;
    const i2 = index ? index.getX(ti * 3 + 2) : ti * 3 + 2;
    a.fromBufferAttribute(position, i0).sub(center).applyMatrix4(matrix);
    b.fromBufferAttribute(position, i1).sub(center).applyMatrix4(matrix);
    c.fromBufferAttribute(position, i2).sub(center).applyMatrix4(matrix);
    const key = cellKey((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3);
    const bucket = byCentroid.get(key);
    if (bucket) bucket.push(ti);
    else byCentroid.set(key, [ti]);
  }

  const find = (centroid: [number, number, number]): number | null => {
    const cx = centroid[0] / CELL_MM;
    const cy = centroid[1] / CELL_MM;
    const cz = centroid[2] / CELL_MM;
    const baseX = Math.round(cx);
    const baseY = Math.round(cy);
    const baseZ = Math.round(cz);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = byCentroid.get(`${baseX + dx},${baseY + dy},${baseZ + dz}`);
          if (bucket && bucket.length > 0) return bucket[0];
        }
      }
    }
    return null;
  };

  // One summary line per call, not one per region: a scan can return hundreds of
  // thousands of regions, and a console.warn each is a log storm through the
  // bridge that outlasts the scan it describes.
  let resolvedTotal = 0;
  let centroidTotal = 0;
  let keptRegions = 0;
  const remappedRegions = regions.map((region) => {
    const centroids = region.triangleCentroids;
    if (!centroids || centroids.length === 0 || centroids.length !== region.triangleIds.length) {
      return sanitizeRegion(region, triCount);
    }
    centroidTotal += centroids.length;
    const remapped: number[] = [];
    const seen = new Set<number>();
    let resolved = 0;
    for (const centroid of centroids) {
      const mapped = find(centroid);
      if (mapped === null) continue;
      resolved++;
      if (!seen.has(mapped)) {
        seen.add(mapped);
        remapped.push(mapped);
      }
    }
    resolvedTotal += resolved;
    if (resolved < centroids.length * 0.5) {
      keptRegions++;
      return sanitizeRegion(region, triCount);
    }
    return { ...region, triangleIds: remapped };
  });
  if (process.env.NODE_ENV !== 'production' && (resolvedTotal < centroidTotal || keptRegions > 0)) {
    console.warn(
      `[IslandsPerf] overhang remap resolved ${resolvedTotal}/${centroidTotal} triangle(s) `
      + `on geometry ${geometry.uuid}`
      + (keptRegions > 0 ? `; ${keptRegions} region(s) kept the scan ids so the overlay still renders` : ''),
    );
  }
  return remappedRegions;
}
