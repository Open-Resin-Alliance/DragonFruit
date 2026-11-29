import assert from 'node:assert/strict';

type InvokeOptions = { headers?: Record<string, string> };

/**
 * A stand-in for the native mesh store, as the slice sees it: the mesh goes in as a
 * `mesh_store_begin`/`append`/`finish` upload, and the slice takes it by id. `mesh_store_put`
 * is here for the kept meshes other passes store (a hollowing source). `answer` handles the
 * store's commands and returns `NOT_A_STORE_COMMAND` for anything else, so a test's own
 * `invoke` can fall through to it. `begins` records each upload's announced `totalBytes`.
 */
export const NOT_A_STORE_COMMAND = Symbol('not a mesh store command');

export function fakeSliceMeshStore() {
  const entries = new Map<string, Uint8Array>();
  const uploads = new Map<string, Uint8Array[]>();
  const calls: string[] = [];
  const begins: number[] = [];
  let nextId = 1;
  let peakBytes = 0;

  const storedBytes = () => [...entries.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const notePeak = () => {
    peakBytes = Math.max(peakBytes, storedBytes());
  };

  const answer = (command: string, args?: unknown, options?: InvokeOptions): unknown => {
    const named = (args ?? {}) as Record<string, unknown>;
    switch (command) {
      case 'mesh_store_open_client':
        calls.push(command);
        return 0;
      case 'mesh_store_put': {
        calls.push(command);
        assert.ok(args instanceof Uint8Array, 'a put sends the soup as a raw body');
        assert.ok(options?.headers?.['x-mesh-client-id'], 'a put names its client');
        const id = `m${nextId++}`;
        entries.set(id, args.slice());
        notePeak();
        return id;
      }
      case 'mesh_store_begin': {
        calls.push(command);
        assert.equal(typeof named.clientId, 'string');
        assert.equal(typeof named.totalBytes, 'number');
        begins.push(named.totalBytes as number);
        const id = `m${nextId++}`;
        uploads.set(id, []);
        return id;
      }
      case 'mesh_store_append': {
        calls.push(command);
        assert.ok(args instanceof Uint8Array, 'a chunk is a raw body');
        const id = options?.headers?.['x-mesh-upload-id'] ?? '';
        const chunks = uploads.get(id);
        if (!chunks) throw `mesh-store/unknown: no upload '${id}'`;
        chunks.push(args.slice());
        return chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      }
      case 'mesh_store_finish': {
        calls.push(command);
        const id = String(named.meshId);
        const chunks = uploads.get(id);
        if (!chunks) throw `mesh-store/unknown: no upload '${id}'`;
        uploads.delete(id);
        const bytes = new Uint8Array(Buffer.concat(chunks));
        entries.set(id, bytes);
        notePeak();
        return { meshId: id, bytes: bytes.byteLength };
      }
      case 'mesh_store_drop': {
        calls.push(command);
        const ids = named.meshIds as string[];
        return ids.filter((id) => entries.delete(id) || uploads.delete(id)).length;
      }
      case 'mesh_store_stats':
        calls.push(command);
        return {
          entries: entries.size,
          bytes: storedBytes(),
          peakBytes,
          budgetBytes: 2 * 1024 * 1024 * 1024,
          evictions: 0,
          expiredReads: 0,
        };
      default:
        return NOT_A_STORE_COMMAND;
    }
  };

  /** What `slice_solid_native_to_temp_path` does with its arguments: take the mesh by id. */
  const takeSliceInput = (args: unknown): { bytes: Uint8Array; jobJson: string; cancelToken: string } => {
    const named = (args ?? {}) as Record<string, unknown>;
    assert.equal(typeof named.jobJson, 'string');
    assert.equal(typeof named.cancelToken, 'string', 'every slice carries its own cancel token');
    const id = String(named.meshId);
    const bytes = entries.get(id);
    if (!bytes) throw `mesh-store/unknown: no mesh '${id}' (never stored, or already dropped)`;
    entries.delete(id);
    return { bytes, jobJson: named.jobJson as string, cancelToken: named.cancelToken as string };
  };

  return { entries, uploads, calls, begins, answer, takeSliceInput };
}
