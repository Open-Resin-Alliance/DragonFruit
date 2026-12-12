import { decodeDfim } from '@/utils/dfim';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';

/**
 * A native mesh store in memory, for tests of code that keeps meshes resident: puts,
 * reads and drops DFIM entries, and answers `mesh_store_sanitize` and
 * `mesh_scene_finalize` as a mesh that needs neither. `handle` answers any other
 * command; returning `undefined` falls through to the store.
 */
export function fakeMeshStoreCore(
  handle: (cmd: string, args: Record<string, unknown>) => unknown = () => undefined,
) {
  const entries = new Map<string, Uint8Array>();
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let nextId = 1;
  const core = {
    invoke: async (cmd: string, args?: unknown) => {
      const named = (args instanceof Uint8Array ? {} : args ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args: named });
      const handled = handle(cmd, named);
      if (handled !== undefined) return handled;
      switch (cmd) {
        case 'mesh_store_open_client':
          return 0;
        case 'mesh_store_put': {
          const meshId = `m${nextId++}`;
          entries.set(meshId, (args as Uint8Array).slice());
          return meshId;
        }
        case 'mesh_store_read': {
          const bytes = entries.get(named.meshId as string);
          if (!bytes) throw `mesh-store/unknown: mesh '${String(named.meshId)}'`;
          if (named.release) entries.delete(named.meshId as string);
          return bytes.slice().buffer;
        }
        case 'mesh_store_drop':
          for (const id of named.meshIds as string[]) entries.delete(id);
          return 0;
        case 'mesh_store_sanitize': {
          const bytes = entries.get(named.meshId as string);
          if (!bytes) throw `mesh-store/unknown: mesh '${String(named.meshId)}'`;
          return { meshId: named.meshId, repairedFloats: 0, totalVertices: decodeDfim(bytes).positions.length / 3 };
        }
        case 'mesh_scene_finalize':
          return { meshId: named.meshId, translation: [0, 0, 0] };
        default:
          throw new Error(`unexpected command ${cmd}`);
      }
    },
    listen: async () => () => undefined,
  } as unknown as TauriCoreModule;
  return { core, calls, entries };
}
