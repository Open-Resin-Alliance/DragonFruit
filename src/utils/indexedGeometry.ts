import * as THREE from 'three';
import { encodeDfim, type IndexedMeshArrays } from '@/utils/dfim';

export function geometryFromIndexedMesh(mesh: IndexedMeshArrays): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(mesh.index, 1));
  geometry.computeBoundingBox();
  return geometry;
}

/** Views the geometry's arrays; a `Uint16` index is copied to `Uint32`. */
export function indexedMeshFromGeometry(geometry: THREE.BufferGeometry): IndexedMeshArrays {
  const index = geometry.getIndex();
  if (!index) throw new Error('indexedMeshFromGeometry: geometry has no index');
  return {
    positions: geometry.getAttribute('position').array as Float32Array,
    index: index.array instanceof Uint32Array ? index.array : Uint32Array.from(index.array),
  };
}

export function encodeGeometryDfim(geometry: THREE.BufferGeometry): Uint8Array {
  return encodeDfim(indexedMeshFromGeometry(geometry));
}

/** Exact bit-equality weld (`-0` is `0`); vertices in first-occurrence order, triangle order kept. */
export function weldExactPositions(positions: Float32Array): IndexedMeshArrays {
  const corners = positions.length / 3;
  const bits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  let capacity = 1;
  while (capacity < corners * 1.5) capacity *= 2;
  const mask = capacity - 1;
  const table = new Int32Array(capacity).fill(-1);
  const vertexBits = new Uint32Array(positions.length);
  const index = new Uint32Array(corners);
  let vertexCount = 0;

  for (let corner = 0; corner < corners; corner++) {
    let x = bits[corner * 3];
    let y = bits[corner * 3 + 1];
    let z = bits[corner * 3 + 2];
    if (x === 0x80000000) x = 0;
    if (y === 0x80000000) y = 0;
    if (z === 0x80000000) z = 0;
    let hash = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77) ^ Math.imul(z, 0xc2b2ae3d);
    hash ^= hash >>> 15;
    let slot = hash & mask;
    let vertex = table[slot];
    while (vertex !== -1) {
      const at = vertex * 3;
      if (vertexBits[at] === x && vertexBits[at + 1] === y && vertexBits[at + 2] === z) break;
      slot = (slot + 1) & mask;
      vertex = table[slot];
    }
    if (vertex === -1) {
      vertex = vertexCount++;
      table[slot] = vertex;
      vertexBits[vertex * 3] = x;
      vertexBits[vertex * 3 + 1] = y;
      vertexBits[vertex * 3 + 2] = z;
    }
    index[corner] = vertex;
  }

  return {
    positions: new Float32Array(vertexBits.buffer, 0, vertexCount * 3).slice(),
    index,
  };
}

/** Position + index only; an unindexed geometry is welded exactly. */
export function weldExactGeometry(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  if (!geometry.getIndex()) {
    return geometryFromIndexedMesh(weldExactPositions(geometry.getAttribute('position').array as Float32Array));
  }
  return geometryFromIndexedMesh(indexedMeshFromGeometry(geometry));
}

/** Triangles `[startTriangle, endTriangle)` with their vertices compacted in first-reference order. */
export function extractTriangleRange(
  geometry: THREE.BufferGeometry,
  startTriangle: number,
  endTriangle: number,
): THREE.BufferGeometry {
  const source = indexedMeshFromGeometry(geometry);
  const remap = new Int32Array(source.positions.length / 3).fill(-1);
  const index = new Uint32Array((endTriangle - startTriangle) * 3);
  const offset = startTriangle * 3;
  let vertexCount = 0;
  for (let i = 0; i < index.length; i++) {
    const vertex = source.index[offset + i];
    if (remap[vertex] === -1) remap[vertex] = vertexCount++;
    index[i] = remap[vertex];
  }
  const positions = new Float32Array(vertexCount * 3);
  for (let vertex = 0; vertex < remap.length; vertex++) {
    const target = remap[vertex];
    if (target === -1) continue;
    positions[target * 3] = source.positions[vertex * 3];
    positions[target * 3 + 1] = source.positions[vertex * 3 + 1];
    positions[target * 3 + 2] = source.positions[vertex * 3 + 2];
  }
  return geometryFromIndexedMesh({ positions, index });
}

/**
 * Draws triangles `[startTriangle, startTriangle + triangleCount)` of `geometry` from its
 * attributes and index, so an attribute added to `geometry` later draws here too. Release it
 * with `releaseTriangleRangeView`: `dispose` would free the buffers it shares.
 */
export function triangleRangeView(
  geometry: THREE.BufferGeometry,
  startTriangle: number,
  triangleCount = Infinity,
): THREE.BufferGeometry {
  const view = new THREE.BufferGeometry();
  view.attributes = geometry.attributes;
  view.setIndex(geometry.getIndex());
  view.setDrawRange(startTriangle * 3, triangleCount * 3);
  view.boundingBox = geometry.boundingBox;
  view.boundingSphere = geometry.boundingSphere;
  return view;
}

/** Frees what the renderer holds for a view; the view stays drawable and its buffers alive. */
export function releaseTriangleRangeView(view: THREE.BufferGeometry): void {
  const { attributes, index } = view;
  view.attributes = {};
  view.index = null;
  view.dispose();
  view.attributes = attributes;
  view.index = index;
}

/** Positions moved by `-center` then `matrix`; the index is shared, or copied with corners 1/2 swapped when mirrored. */
export function transformedIndexedMesh(
  geometry: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  center?: THREE.Vector3,
): IndexedMeshArrays {
  const source = indexedMeshFromGeometry(geometry);
  const e = matrix.elements;
  const cx = center?.x ?? 0;
  const cy = center?.y ?? 0;
  const cz = center?.z ?? 0;
  const positions = new Float32Array(source.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = source.positions[i] - cx;
    const y = source.positions[i + 1] - cy;
    const z = source.positions[i + 2] - cz;
    const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
    positions[i] = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
    positions[i + 1] = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
    positions[i + 2] = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
  }
  if (matrix.determinant() >= 0) return { positions, index: source.index };

  const index = new Uint32Array(source.index.length);
  for (let i = 0; i < index.length; i += 3) {
    index[i] = source.index[i];
    index[i + 1] = source.index[i + 2];
    index[i + 2] = source.index[i + 1];
  }
  return { positions, index };
}
