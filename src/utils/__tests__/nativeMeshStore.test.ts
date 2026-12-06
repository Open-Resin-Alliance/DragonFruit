import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { indexedMeshFromGeometry } from '../indexedGeometry';
import { analyzeStoredMesh, classifyStoredMesh } from '../meshRepair';
import { asNativeMeshStoreError, NativeMeshStoreError } from '../nativeMeshStore';
import { geometryFromResident, residentMeshId, withResidentMesh } from '../residentMesh';
import type { TauriCoreModule } from '../tauriMeshBridge';

const dfimTriangles = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);

/**
 * A stand-in for the Rust store behind the IPC boundary: entries by id, owned by a client,
 * and a classify command that answers after a delay so two passes overlap.
 */
function fakeNativeStore() {
  const entries = new Map<string, { bytes: Uint8Array; owner: string }>();
  const calls: string[] = [];
  let nextId = 1;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const entry = (id: unknown) => {
    const found = entries.get(String(id));
    if (!found) throw `mesh-store/unknown: no mesh '${String(id)}' (never stored, or already dropped)`;
    return found;
  };

  const invoke = async (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
    calls.push(cmd);
    const named = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case 'mesh_store_open_client':
        return 0;
      case 'mesh_store_put': {
        const id = `m${nextId++}`;
        const bytes = args as Uint8Array;
        entries.set(id, { bytes: bytes.slice(), owner: options?.headers?.['x-mesh-client-id'] ?? '' });
        return id;
      }
      case 'mesh_store_read': {
        const found = entry(named.meshId);
        if (named.release) entries.delete(String(named.meshId));
        return found.bytes.buffer;
      }
      case 'mesh_store_drop':
        return (named.meshIds as string[]).filter((id) => entries.delete(id)).length;
      case 'mesh_analyze_staged': {
        const found = entry(named.meshId);
        await settle();
        return JSON.stringify({ triangle_count: dfimTriangles(found.bytes) });
      }
      case 'mesh_classify_staged': {
        const input = entry(named.meshId);
        await settle();
        const triangles = dfimTriangles(input.bytes);
        const resultId = `m${nextId++}`;
        entries.set(resultId, { bytes: input.bytes.slice(), owner: input.owner });
        return JSON.stringify({
          version: 1,
          pre: { triangle_count: triangles },
          post: { triangle_count: triangles },
          steps: [],
          residual_issues: [],
          fully_repaired: true,
          total_ms: 1,
          meshId: resultId,
        });
      }
      default:
        throw new Error(`unexpected command ${cmd}`);
    }
  };
  return { entries, calls, invoke };
}

function geometryWithTriangles(triangles: number, fill: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(triangles * 9).fill(fill), 3));
  geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from({ length: triangles * 3 }, (_, i) => i), 1));
  return geometry;
}

// One store for the file: the client id is opened once per page load, and a test process
// is one page load.
const store = fakeNativeStore();
const core = { invoke: store.invoke } as unknown as TauriCoreModule;

async function classifyGeometry(geometry: THREE.BufferGeometry) {
  const result = await withResidentMesh(core, geometry, (meshId) => classifyStoredMesh(core, meshId));
  return { report: result.report, geometry: await geometryFromResident(core, result.meshId) };
}

test('two classify passes in flight at once each get their own mesh back, kept resident', async () => {
  const [one, three] = await Promise.all([
    classifyGeometry(geometryWithTriangles(1, 1)),
    classifyGeometry(geometryWithTriangles(3, 3)),
  ]);

  assert.ok(one && three);
  assert.equal(one.report.pre.triangle_count, 1);
  assert.equal(three.report.pre.triangle_count, 3);
  const oneMesh = indexedMeshFromGeometry(one.geometry);
  const threeMesh = indexedMeshFromGeometry(three.geometry);
  assert.equal(oneMesh.index.length, 3);
  assert.ok(oneMesh.positions.every((value) => value === 1), 'the first pass got the second mesh');
  assert.equal(threeMesh.index.length, 9);
  assert.ok(threeMesh.positions.every((value) => value === 3), 'the second pass got the first mesh');
  assert.ok(store.entries.has(residentMeshId(one.geometry)!), 'results stay resident');
  assert.ok(store.entries.has(residentMeshId(three.geometry)!), 'results stay resident');
  assert.equal(store.calls.filter((cmd) => cmd === 'mesh_store_open_client').length, 1);
  assert.ok(!store.calls.includes('stage_mesh_binary_set'), 'nothing went through the staging register');
});

test('a store error keeps its code on the frontend', async () => {
  const failing = {
    invoke: async (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
      if (cmd === 'mesh_analyze_staged') {
        throw `mesh-store/expired: mesh '${String((args as { meshId: string }).meshId)}' was released`;
      }
      return store.invoke(cmd, args, options);
    },
  } as unknown as TauriCoreModule;
  await assert.rejects(
    withResidentMesh(failing, geometryWithTriangles(1, 1), (meshId) => analyzeStoredMesh(failing, meshId)),
    (error: unknown) => error instanceof NativeMeshStoreError && error.code === 'expired',
  );
  assert.equal(asNativeMeshStoreError('some other failure'), null);
  assert.equal(asNativeMeshStoreError(new Error('mesh-store/unknown: no mesh'))?.code, 'unknown');
});
