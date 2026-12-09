/** The `DFIM` indexed mesh payload; mirrors `dragonfruit_mesh_core::dfim`. Unreferenced vertices are allowed. */

export type IndexedMeshArrays = { positions: Float32Array; index: Uint32Array };

export const DFIM_HEADER_BYTES = 16;
/** `DFIM` read as a little-endian `u32`. */
const DFIM_MAGIC = 0x4d494644;
const DFIM_VERSION = 1;

export function dfimByteLength(vertexCount: number, triangleCount: number): number {
  return DFIM_HEADER_BYTES + 12 * vertexCount + 12 * triangleCount;
}

export function writeDfimHeader(view: DataView, vertexCount: number, triangleCount: number): void {
  view.setUint32(0, DFIM_MAGIC, true);
  view.setUint32(4, DFIM_VERSION, true);
  view.setUint32(8, vertexCount, true);
  view.setUint32(12, triangleCount, true);
}

export function encodeDfim(mesh: IndexedMeshArrays): Uint8Array {
  const vertexCount = mesh.positions.length / 3;
  const triangleCount = mesh.index.length / 3;
  const bytes = new Uint8Array(dfimByteLength(vertexCount, triangleCount));
  writeDfimHeader(new DataView(bytes.buffer), vertexCount, triangleCount);
  new Float32Array(bytes.buffer, DFIM_HEADER_BYTES, mesh.positions.length).set(mesh.positions);
  new Uint32Array(bytes.buffer, DFIM_HEADER_BYTES + 12 * vertexCount, mesh.index.length).set(mesh.index);
  return bytes;
}

/** Views `bytes` when 4-byte aligned, copies otherwise. */
export function decodeDfim(bytes: Uint8Array): IndexedMeshArrays {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 4 || view.getUint32(0, true) !== DFIM_MAGIC) throw new Error('decodeDfim: bad magic');
  if (bytes.byteLength < DFIM_HEADER_BYTES) {
    throw new Error(`decodeDfim: expected ${DFIM_HEADER_BYTES} bytes, got ${bytes.byteLength}`);
  }
  const version = view.getUint32(4, true);
  if (version !== DFIM_VERSION) throw new Error(`decodeDfim: unsupported version ${version}`);
  const vertexCount = view.getUint32(8, true);
  const triangleCount = view.getUint32(12, true);
  const expected = dfimByteLength(vertexCount, triangleCount);
  if (bytes.byteLength !== expected) {
    throw new Error(`decodeDfim: expected ${expected} bytes, got ${bytes.byteLength}`);
  }

  const indexStart = DFIM_HEADER_BYTES + 12 * vertexCount;
  let positions: Float32Array;
  let index: Uint32Array;
  if (bytes.byteOffset % 4 === 0) {
    positions = new Float32Array(bytes.buffer, bytes.byteOffset + DFIM_HEADER_BYTES, 3 * vertexCount);
    index = new Uint32Array(bytes.buffer, bytes.byteOffset + indexStart, 3 * triangleCount);
  } else {
    positions = new Float32Array(3 * vertexCount);
    new Uint8Array(positions.buffer).set(bytes.subarray(DFIM_HEADER_BYTES, indexStart));
    index = new Uint32Array(3 * triangleCount);
    new Uint8Array(index.buffer).set(bytes.subarray(indexStart));
  }

  for (let i = 0; i < index.length; i++) {
    if (index[i] >= vertexCount) {
      throw new Error(
        `decodeDfim: triangle ${Math.floor(i / 3)} index ${index[i]} >= ${vertexCount} vertices`,
      );
    }
  }
  return { positions, index };
}

/** FNV-1a over the vertex count, triangle count, position bits and indices; matches `mesh_ops::content_hash`. */
export function meshContentHash(mesh: IndexedMeshArrays): number {
  let h = 0x811c9dc5;
  h = Math.imul(h ^ (mesh.positions.length / 3), 0x01000193);
  h = Math.imul(h ^ (mesh.index.length / 3), 0x01000193);
  const bits = new Uint32Array(mesh.positions.buffer, mesh.positions.byteOffset, mesh.positions.length);
  for (let i = 0; i < bits.length; i++) h = Math.imul(h ^ bits[i], 0x01000193);
  const index = mesh.index;
  for (let i = 0; i < index.length; i++) h = Math.imul(h ^ index[i], 0x01000193);
  return h >>> 0;
}

/** The meshes as one: vertices in order, each mesh's indices offset by the vertices before it. */
export function mergeIndexedMeshes(meshes: readonly IndexedMeshArrays[]): IndexedMeshArrays {
  const positions = new Float32Array(meshes.reduce((sum, mesh) => sum + mesh.positions.length, 0));
  const index = new Uint32Array(meshes.reduce((sum, mesh) => sum + mesh.index.length, 0));
  let vertexFloats = 0;
  let indexAt = 0;
  for (const mesh of meshes) {
    positions.set(mesh.positions, vertexFloats);
    const base = vertexFloats / 3;
    for (let i = 0; i < mesh.index.length; i += 1) index[indexAt + i] = mesh.index[i] + base;
    vertexFloats += mesh.positions.length;
    indexAt += mesh.index.length;
  }
  return { positions, index };
}
