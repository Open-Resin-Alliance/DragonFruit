import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { withResidentMesh, withResidentMeshes } from '../residentMesh';
import type { TauriCoreModule } from '../tauriMeshBridge';

function triangle(fill: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9).fill(fill), 3));
  geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from([0, 1, 2]), 1));
  return geometry;
}

function fakeCore(handle: (cmd: string, args: Record<string, unknown>) => unknown = () => undefined) {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let nextId = 1;
  const core = {
    invoke: async (cmd: string, args?: unknown) => {
      const named = (args ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args: named });
      const handled = handle(cmd, named);
      if (handled !== undefined) return handled;
      switch (cmd) {
        case 'mesh_store_open_client':
          return 0;
        case 'mesh_store_put':
          return `m${nextId++}`;
        case 'mesh_store_lease':
          return { missing: [] };
        default:
          return null;
      }
    },
    listen: async () => () => undefined,
  } as unknown as TauriCoreModule;
  const count = (cmd: string) => calls.filter((call) => call.cmd === cmd).length;
  return { core, calls, count };
}

test('an expired resident copy is uploaded once more and the pass rerun', async () => {
  const { core, count } = fakeCore();
  const geometry = triangle(1);
  let attempts = 0;
  const result = await withResidentMesh(core, geometry, async (meshId) => {
    attempts += 1;
    if (attempts === 1) throw `mesh-store/expired: mesh '${meshId}' was released`;
    return meshId;
  });
  assert.equal(attempts, 2);
  assert.equal(count('mesh_store_put'), 2);
  assert.equal(await withResidentMesh(core, geometry, async (meshId) => meshId), result);
  assert.equal(count('mesh_store_put'), 2, 'an unchanged geometry is not uploaded again');

  geometry.getAttribute('position').needsUpdate = true;
  assert.notEqual(await withResidentMesh(core, geometry, async (meshId) => meshId), result);
  assert.equal(count('mesh_store_put'), 3, 'an edited geometry is uploaded');
});

test('a leased id the store no longer has is uploaded again, and the lease ends when the pass throws', async () => {
  const geometries = [triangle(1), triangle(2), triangle(3)];
  let firstLease = true;
  const { core, calls, count } = fakeCore((cmd, args) => {
    if (cmd !== 'mesh_store_lease') return undefined;
    const ids = args.meshIds as string[];
    if (firstLease) {
      firstLease = false;
      return { missing: [ids[1]] };
    }
    return { missing: [] };
  });
  await assert.rejects(
    withResidentMeshes(core, geometries, async (ids) => {
      assert.equal(new Set(ids).size, 3);
      throw new Error('slice failed');
    }),
    /slice failed/,
  );
  assert.equal(count('mesh_store_put'), 4, 'only the missing geometry is uploaded again');
  const leases = calls.filter((call) => call.cmd === 'mesh_store_lease');
  assert.equal((leases[1].args.meshIds as string[]).length, 1);
  assert.equal(count('mesh_store_release_lease'), 1);
});
