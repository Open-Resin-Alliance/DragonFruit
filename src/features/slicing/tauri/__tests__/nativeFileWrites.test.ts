import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  runExclusiveNativeWrite,
  writeChunkedUnlocked,
  writeFileAtomicStreamedUnlocked,
  writeFileAtomicUnlocked,
  type NativeWriteInvoke,
} from '../nativeSlicerBridge';

/**
 * Native chunked writes (Ph0.1 sub-phase A, finding N2).
 *
 * Rust used to keep one process-wide appender, so two chunked writes to different paths
 * evicted each other and re-truncated on every switch back, and the frontend had to queue
 * every write. Each write now opens a file handle of its own, so overlapping writes are
 * safe as long as each sends its chunks to its own handle. Scene-file writes are still
 * queued, so two saves of one scene commit in the order they were asked for.
 */

type InvokeRecord = { cmd: string; path?: string; args?: Record<string, unknown> };

/**
 * Fake `invoke` that hands out a handle per opened file, records each call with the path
 * it writes to, and yields to the microtask queue on every call, which is where a real IPC
 * round trip would let another writer in.
 */
function createRecordingInvoke(options?: { failChunksTo?: string }): {
  invoke: NativeWriteInvoke;
  calls: InvokeRecord[];
  files: Map<string, number[]>;
} {
  const calls: InvokeRecord[] = [];
  const handles = new Map<string, string>();
  const files = new Map<string, number[]>();
  let nextTemp = 0;

  const invoke = (async (
    cmd: string,
    args?: Record<string, unknown> | ArrayBuffer | Uint8Array,
    opts?: { headers: HeadersInit },
  ) => {
    const headers = (opts?.headers ?? {}) as Record<string, string>;
    const record = args && !(args instanceof Uint8Array) && !(args instanceof ArrayBuffer)
      ? (args as Record<string, string>)
      : {};
    await Promise.resolve();
    await Promise.resolve();

    switch (cmd) {
      case 'scene_file_begin_atomic_write': {
        const temp = `${record.targetPath}.tmp-${nextTemp++}`;
        calls.push({ cmd, path: temp });
        return temp as never;
      }
      case 'file_write_open': {
        const handle = `w${handles.size + 1}`;
        handles.set(handle, record.path);
        files.set(record.path, []);
        calls.push({ cmd, path: record.path });
        return handle as never;
      }
      case 'file_write_append': {
        const path = handles.get(headers['x-file-write-handle']);
        assert.ok(path, 'a chunk named a handle that was never opened');
        calls.push({ cmd, path });
        if (path === options?.failChunksTo) throw new Error('disk full');
        files.get(path)!.push(...(args as Uint8Array));
        return files.get(path)!.length as never;
      }
      case 'file_write_append_range':
        calls.push({ cmd, path: handles.get(record.handle), args: record });
        return 0 as never;
      case 'file_write_close': {
        calls.push({ cmd, path: handles.get(record.handle) });
        handles.delete(record.handle);
        return 0 as never;
      }
      default:
        calls.push({ cmd, path: record.targetPath ?? record.tempPath });
        return undefined as never;
    }
  }) as NativeWriteInvoke;

  return { invoke, calls, files };
}

describe('native chunked writes', () => {
  it('keeps two overlapping writes to different paths apart', async () => {
    const { invoke, files } = createRecordingInvoke();

    // Both writes start before either finishes, with no queue between them.
    await Promise.all([
      writeChunkedUnlocked(invoke, 'A.stl', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 4),
      writeChunkedUnlocked(invoke, 'B.stl', new Uint8Array([21, 22, 23, 24, 25, 26, 27, 28]), 4),
    ]);

    assert.deepEqual(files.get('A.stl'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(files.get('B.stl'), [21, 22, 23, 24, 25, 26, 27, 28]);
  });

  it('closes its file after a failed chunk', async () => {
    const { invoke, calls } = createRecordingInvoke({ failChunksTo: 'A.stl' });

    await assert.rejects(writeChunkedUnlocked(invoke, 'A.stl', new Uint8Array(8), 4), /disk full/);

    assert.deepEqual(
      calls.map((call) => call.cmd),
      ['file_write_open', 'file_write_append', 'file_write_close'],
    );
  });

  it('commits two queued saves of one scene in call order', async () => {
    const { invoke, calls } = createRecordingInvoke();

    await Promise.all([
      runExclusiveNativeWrite(() => writeFileAtomicUnlocked(invoke, 'Scene.voxl', new Uint8Array(12), 4)),
      runExclusiveNativeWrite(() => writeFileAtomicUnlocked(invoke, 'Scene.voxl', new Uint8Array(4), 4)),
    ]);

    const opened = calls.filter((call) => call.cmd === 'file_write_open').map((call) => call.path);
    const commits = calls.filter((call) => call.cmd === 'scene_file_commit_atomic');
    assert.deepEqual(opened, ['Scene.voxl.tmp-0', 'Scene.voxl.tmp-1']);
    assert.equal(commits.length, 2);
    // The second save starts only after the first has committed.
    const firstCommit = calls.indexOf(commits[0]);
    const secondOpen = calls.findIndex((call) => call.path === 'Scene.voxl.tmp-1');
    assert.ok(firstCommit < secondOpen, 'the second save began before the first committed');
  });

  it('keeps the scene-write queue going after a write rejects', async () => {
    const { invoke, files } = createRecordingInvoke({ failChunksTo: 'A.voxl.tmp-0' });

    const first = runExclusiveNativeWrite(() =>
      writeFileAtomicUnlocked(invoke, 'A.voxl', new Uint8Array(4), 4),
    );
    const second = runExclusiveNativeWrite(() =>
      writeFileAtomicUnlocked(invoke, 'B.voxl', new Uint8Array(8), 4),
    );

    await assert.rejects(first, /disk full/);
    await second;

    // A rejected write must not wedge the queue for every later write.
    assert.equal(files.get('B.voxl.tmp-1')?.length, 8);
  });

  it('copies a scene-file range natively between the bytes it streams', async () => {
    const { invoke, calls } = createRecordingInvoke();
    const range = { sourceId: 'v1', offset: 100, compressedSize: 40, compression: 1, uncompressedSize: 90 };

    const written = await writeFileAtomicStreamedUnlocked(invoke, 'Scene.voxl', async (emit, emitRange) => {
      await emit(new Uint8Array(4));
      await emitRange(range);
      await emit(new Uint8Array(4));
    }, 4);

    assert.deepEqual(
      calls.filter((call) => call.cmd.startsWith('file_write_append')).map((call) => call.cmd),
      ['file_write_append', 'file_write_append_range', 'file_write_append'],
    );
    assert.deepEqual(
      calls.find((call) => call.cmd === 'file_write_append_range')?.args,
      { handle: 'w1', sourceId: 'v1', offset: 100, length: 40 },
    );
    assert.equal(written, 48);
  });
});
