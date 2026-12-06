import test from 'node:test';
import assert from 'node:assert/strict';

import { zlibSync } from 'fflate';
import { encodeDfim, type IndexedMeshArrays } from '@/utils/dfim';
import { decodeDfmx } from '@/utils/dfmx';

function mesh(positions: number[], index: number[]): IndexedMeshArrays {
  return { positions: new Float32Array(positions), index: new Uint32Array(index) };
}

const TRIANGLE = mesh([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 2]);

/**
 * Build a version-4 DFMX payload exactly as `encode_mesh_bodies` writes it: a
 * 32-byte header, an 8-byte entry per body (triangle count, then the length of that
 * body's zlib stream), the kept mesh's id when there is one, then the packed DFIM bodies.
 * The offsets here are the contract with the Rust encoder; a drift on either side
 * fails this test rather than a load.
 */
function buildDfmx(bodies: IndexedMeshArrays[], keptMeshId = '', tableTriangles?: number[]): ArrayBuffer {
  const bodyCount = bodies.length;
  const packed = bodies.map((body) => zlibSync(encodeDfim(body), { level: 1 }));
  const packedTotal = packed.reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const id = new TextEncoder().encode(keptMeshId);
  const bytes = new ArrayBuffer(32 + bodyCount * 8 + id.byteLength + packedTotal);
  const view = new DataView(bytes);
  'DFMX'.split('').forEach((character, index) => view.setUint8(index, character.charCodeAt(0)));
  view.setUint32(4, 4, true); // version
  view.setUint32(12, bodyCount, true);
  view.setUint32(28, id.byteLength, true);
  new Uint8Array(bytes, 32 + bodyCount * 8, id.byteLength).set(id);

  let offset = 32 + bodyCount * 8 + id.byteLength;
  bodies.forEach((body, index) => {
    view.setUint32(32 + index * 8, tableTriangles?.[index] ?? body.index.length / 3, true);
    view.setUint32(36 + index * 8, packed[index].byteLength, true);
    new Uint8Array(bytes, offset, packed[index].byteLength).set(packed[index]);
    offset += packed[index].byteLength;
  });
  return bytes;
}

test('a two-body payload decodes both indexed bodies at the right offsets', async () => {
  const bytes = buildDfmx([
    TRIANGLE,
    mesh([10, 0, 0, 11, 0, 0, 10, 1, 0, 11, 1, 0], [0, 1, 2, 2, 1, 3]),
  ]);

  const decoded = await decodeDfmx(bytes);
  const bodies = decoded.bodies;

  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].getAttribute('position').count, 3);
  assert.equal(bodies[1].getAttribute('position').count, 4);
  assert.deepEqual(Array.from(bodies[1].getIndex()!.array), [0, 1, 2, 2, 1, 3]);
  // Body 1's first vertex is its own, not body 0's tail.
  assert.equal(bodies[1].getAttribute('position').getX(0), 10);
  assert.equal(bodies[1].getAttribute('normal'), undefined);
});

test('a kept mesh id between the table and the bodies comes back, and the bodies still decode', async () => {
  const decoded = await decodeDfmx(buildDfmx([TRIANGLE], 'm42'));

  assert.equal(decoded.keptMeshId, 'm42');
  assert.equal(decoded.bodies[0].getAttribute('position').getX(1), 1);
  assert.equal((await decodeDfmx(buildDfmx([TRIANGLE]))).keptMeshId, undefined);
});

test('a version-3 payload, whose bodies were soups, is refused', async () => {
  const bytes = buildDfmx([TRIANGLE]);
  new DataView(bytes).setUint32(4, 3, true);
  await assert.rejects(decodeDfmx(bytes), /unsupported DFMX version/);
});

test('a body whose table entry disagrees with its DFIM triangle count is refused', async () => {
  await assert.rejects(decodeDfmx(buildDfmx([TRIANGLE], '', [2])), /body of 1 triangles, not the 2/);
});

test('a truncated body is rejected rather than read past the buffer', async () => {
  const bytes = buildDfmx([TRIANGLE]);
  await assert.rejects(decodeDfmx(bytes.slice(0, bytes.byteLength - 4)), /truncated/);
});

test('a foreign payload is rejected on its magic', async () => {
  const bytes = new ArrayBuffer(32);
  new DataView(bytes).setUint32(0, 0x54534644, true); // "DFST" as LE bytes
  await assert.rejects(decodeDfmx(bytes), /unsupported payload/);
});

test('the header facts an STL preview reports come back with the bodies', async () => {
  const bytes = buildDfmx([TRIANGLE]);
  const view = new DataView(bytes);
  view.setUint32(8, 1, true); // preview flag
  view.setUint32(16, 4_000_000, true); // original count
  view.setUint32(20, 1234, true); // model count

  const decoded = await decodeDfmx(bytes);

  assert.equal(decoded.isPreview, true);
  assert.equal(decoded.originalTriangleCount, 4_000_000);
  assert.equal(decoded.previewTriangleCount, 1);
  assert.equal(decoded.modelTriangleCount, 1234);
});

test('a metadata tail comes back as the classification report', async () => {
  const json = JSON.stringify({ version: 1, model_triangle_count: 7 });
  const base = buildDfmx([TRIANGLE]);
  const bytes = new Uint8Array(base.byteLength + json.length);
  bytes.set(new Uint8Array(base), 0);
  bytes.set(new TextEncoder().encode(json), base.byteLength);
  // The header points at the tail; the bodies are unaffected by it.
  new DataView(bytes.buffer).setUint32(24, json.length, true);

  const decoded = await decodeDfmx(bytes.buffer);

  assert.equal(decoded.bodies.length, 1);
  assert.equal(decoded.report?.model_triangle_count, 7);
});

test('a payload that is a view into a larger buffer decodes from its own offset', async () => {
  // A reader that ignored the view's own offset would decode the wrong bytes.
  const payload = buildDfmx([TRIANGLE]);
  const padded = new Uint8Array(payload.byteLength + 8);
  padded.set(new Uint8Array(payload), 8);

  const decoded = await decodeDfmx(padded.subarray(8));

  assert.equal(decoded.bodies.length, 1);
  assert.equal(decoded.bodies[0].getAttribute('position').getX(1), 1);
  assert.deepEqual(Array.from(decoded.bodies[0].getIndex()!.array), [0, 1, 2]);
});
