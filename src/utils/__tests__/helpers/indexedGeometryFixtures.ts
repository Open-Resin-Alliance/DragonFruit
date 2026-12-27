import * as THREE from 'three';

/** Copies position and keeps the index; an unindexed input gets an identity index. */
export function indexedPositionOnly(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute;
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', position);
  const index = geometry.getIndex();
  if (index) {
    out.setIndex(index);
  } else {
    out.setIndex(Array.from({ length: position.count }, (_, i) => i));
  }
  return out;
}

/** Concatenates position attributes and indices of geometries into one indexed geometry. */
export function mergeIndexedPositionOnly(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  for (const geometry of geometries) {
    const position = geometry.getAttribute('position') as THREE.BufferAttribute;
    const index = geometry.getIndex();
    const base = positions.length / 3;
    for (let i = 0; i < position.count; i += 1) {
      positions.push(position.getX(i), position.getY(i), position.getZ(i));
    }
    if (index) {
      for (let i = 0; i < index.count; i += 1) indices.push(base + index.getX(i));
    } else {
      for (let i = 0; i < position.count; i += 1) indices.push(base + i);
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  out.setIndex(indices);
  return out;
}

/** Expands an indexed geometry into three corner positions per triangle (9 floats per triangle). */
export function triangleCorners(geometry: THREE.BufferGeometry): Float32Array {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute;
  const index = geometry.getIndex();
  if (!index) return new Float32Array(position.array as Float32Array);
  const out = new Float32Array(index.count * 3);
  for (let i = 0; i < index.count; i += 1) {
    const vertex = index.getX(i);
    out[i * 3] = position.getX(vertex);
    out[i * 3 + 1] = position.getY(vertex);
    out[i * 3 + 2] = position.getZ(vertex);
  }
  return out;
}
