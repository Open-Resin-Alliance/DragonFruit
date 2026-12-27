import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { decodeDfim, encodeDfim } from '../dfim';
import { punchFromGeometry, type PunchOptions } from '../meshPunching';
import { residentMeshId } from '../residentMesh';
import { installFakeWindow } from './helpers/fakeWindow';

/**
 * A stand-in for the Rust store behind the IPC boundary, with `mesh_punch_staged`: it reads
 * its input without consuming it and stores the result under a new id.
 */
function fakePunchStore() {
  const entries = new Map<string, Uint8Array>();
  const calls: string[] = [];
  let nextId = 1;
  const put = (bytes: Uint8Array) => {
    const id = `m${nextId++}`;
    entries.set(id, bytes);
    return id;
  };
  const get = (id: unknown) => {
    const found = entries.get(String(id));
    if (!found) throw `mesh-store/unknown: no mesh '${String(id)}' (never stored, or already dropped)`;
    return found;
  };

  const invoke = async (cmd: string, args?: unknown) => {
    calls.push(cmd);
    const named = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case 'mesh_store_open_client':
        return 0;
      case 'mesh_store_put':
        return put((args as Uint8Array).slice());
      case 'mesh_store_read': {
        const found = get(named.meshId);
        if (named.release) entries.delete(String(named.meshId));
        return found.slice().buffer;
      }
      case 'mesh_store_drop':
        return (named.meshIds as string[]).filter((id) => entries.delete(id)).length;
      case 'mesh_punch_staged': {
        const source = get(named.meshId);
        const triangles = decodeDfim(source).index.length / 3;
        return JSON.stringify({
          sourceTriangleCount: triangles,
          outputTriangleCount: 1,
          removedTriangleCount: triangles - 1,
          punchCount: 1,
          meshId: put(encodeDfim({
            positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            index: new Uint32Array([0, 1, 2]),
          })),
        });
      }
      default:
        throw new Error(`unexpected command: ${cmd}`);
    }
  };
  return { entries, calls, invoke };
}

function triangles(count: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(new Array(count * 9).fill(0).map((_, i) => i), 3));
  geometry.setIndex(Array.from({ length: count * 3 }, (_, i) => i));
  return geometry;
}

const onePunch: PunchOptions = { punches: [{ centerNorm: [0.5, 0.5, 0.5], radiusMm: 2 }] };

test('punching a geometry again punches its resident copy without uploading it again', async () => {
  const store = fakePunchStore();
  const restore = installFakeWindow({ __TAURI_INTERNALS__: { invoke: store.invoke } });
  try {
    const source = triangles(4);
    for (let run = 0; run < 2; run += 1) {
      const result = await punchFromGeometry(source, onePunch);
      assert.ok(result);
      assert.equal(result.report.sourceTriangleCount, 4);
      assert.equal('meshId' in result.report, false, 'the result id is not part of the report');
      assert.deepEqual([...result.geometry.getAttribute('position').array], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
      const resultId = residentMeshId(result.geometry);
      assert.ok(resultId && store.entries.has(resultId), 'the result stays resident');
    }
    assert.equal(store.calls.filter((cmd) => cmd === 'mesh_store_put').length, 1);
    assert.ok(store.entries.has(residentMeshId(source)!), 'the source stays resident');
  } finally {
    restore();
  }
});

test('a source the store no longer has is uploaded again and punched', async () => {
  const store = fakePunchStore();
  const restore = installFakeWindow({ __TAURI_INTERNALS__: { invoke: store.invoke } });
  try {
    const source = triangles(1);
    await punchFromGeometry(source, onePunch);
    store.entries.delete(residentMeshId(source)!);

    const result = await punchFromGeometry(source, onePunch);
    assert.equal(result?.report.sourceTriangleCount, 1);
    assert.equal(store.calls.filter((cmd) => cmd === 'mesh_store_put').length, 2);
  } finally {
    restore();
  }
});
