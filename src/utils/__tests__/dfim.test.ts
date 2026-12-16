import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeDfim, encodeDfim, type IndexedMeshArrays } from '../dfim';

// Also the expected output of `dragonfruit_mesh_core::dfim::tests::encodes_the_documented_layout`.
const FIXTURE_MESH: IndexedMeshArrays = {
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, -1.5]),
  index: new Uint32Array([0, 1, 2, 2, 1, 0]),
};
const FIXTURE_BYTES = Uint8Array.from([
  0x44, 0x46, 0x49, 0x4d, 0x01, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0xc0, 0xbf,
  0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00,
  0x02, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

function withByte(bytes: Uint8Array, at: number, value: number): Uint8Array {
  const out = bytes.slice();
  out[at] = value;
  return out;
}

test('encodeDfim writes the documented layout byte for byte', () => {
  assert.deepEqual(encodeDfim(FIXTURE_MESH), FIXTURE_BYTES);
});

test('decodeDfim views aligned bytes and copies unaligned ones', () => {
  const aligned = decodeDfim(FIXTURE_BYTES);
  assert.equal(aligned.positions.buffer, FIXTURE_BYTES.buffer);
  assert.deepEqual(aligned, FIXTURE_MESH);

  const shifted = new Uint8Array(FIXTURE_BYTES.length + 1);
  shifted.set(FIXTURE_BYTES, 1);
  const unaligned = decodeDfim(shifted.subarray(1));
  assert.notEqual(unaligned.positions.buffer, shifted.buffer);
  assert.deepEqual(unaligned, FIXTURE_MESH);
});

test('decodeDfim round-trips a mesh with an unreferenced vertex', () => {
  const mesh = {
    positions: new Float32Array([0.1, -0.2, 3, 4, 5, 6, -7, 8.5, 9, 1e30, -0, 2]),
    index: new Uint32Array([2, 0, 1]),
  };
  assert.deepEqual(decodeDfim(encodeDfim(mesh)), mesh);
});

test('decodeDfim rejects malformed payloads', () => {
  assert.throws(() => decodeDfim(withByte(FIXTURE_BYTES, 0, 0x45)), /^Error: decodeDfim: bad magic$/);
  assert.throws(() => decodeDfim(FIXTURE_BYTES.subarray(0, 3)), /^Error: decodeDfim: bad magic$/);
  assert.throws(() => decodeDfim(FIXTURE_BYTES.subarray(0, 12)), /^Error: decodeDfim: expected 16 bytes, got 12$/);
  assert.throws(() => decodeDfim(withByte(FIXTURE_BYTES, 4, 2)), /^Error: decodeDfim: unsupported version 2$/);
  assert.throws(() => decodeDfim(FIXTURE_BYTES.subarray(0, 75)), /^Error: decodeDfim: expected 76 bytes, got 75$/);
  const long = new Uint8Array(80);
  long.set(FIXTURE_BYTES);
  assert.throws(() => decodeDfim(long), /^Error: decodeDfim: expected 76 bytes, got 80$/);
  assert.throws(
    () => decodeDfim(withByte(FIXTURE_BYTES, 68, 3)),
    /^Error: decodeDfim: triangle 1 index 3 >= 3 vertices$/,
  );
});
