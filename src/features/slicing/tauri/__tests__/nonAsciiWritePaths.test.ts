import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  writeChunkedUnlocked,
  writeFileAtomicUnlocked,
  type NativeWriteInvoke,
} from '../nativeSlicerBridge';

/**
 * Non-ASCII destination paths (Ph0.1 regression).
 *
 * The destination used to travel to Rust in an IPC header, and HTTP header values are
 * visible ASCII only. A project under `…\Tatsächliche Dokumente\` therefore failed on its
 * first chunk, and the export fallback chain turned that into a browser download of the
 * scene file with a success toast: the user picked a destination, was told it was saved,
 * and nothing was there.
 *
 * The path is now a JSON argument of `file_write_open`, and only the ASCII handle rides in
 * a header. These tests pin both halves.
 */

const UMLAUT_PATH = 'C:\\Users\\Someone\\Tatsächliche Dokumente\\Füße & Hände.voxl';
const CJK_PATH = '/home/someone/プロジェクト/场景.voxl';

function isAscii(value: string): boolean {
  return [...value].every((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code >= 0x20 && code <= 0x7e;
  });
}

/** Records the opened paths and every header value exactly as they would go over IPC. */
function createRecorder(tempPath = 'C:\\tmp\\scene.voxl.tmp-1-0'): {
  invoke: NativeWriteInvoke;
  openedPaths: string[];
  headerValues: string[];
} {
  const openedPaths: string[] = [];
  const headerValues: string[] = [];

  const invoke = (async (
    cmd: string,
    args?: unknown,
    options?: { headers: HeadersInit },
  ) => {
    headerValues.push(...Object.values((options?.headers ?? {}) as Record<string, string>));
    if (cmd === 'scene_file_begin_atomic_write') return tempPath as never;
    if (cmd === 'file_write_open') {
      openedPaths.push((args as { path: string }).path);
      return `w${openedPaths.length}` as never;
    }
    return 0 as never;
  }) as NativeWriteInvoke;

  return { invoke, openedPaths, headerValues };
}

describe('chunked writes to non-ASCII paths', () => {
  it('opens the path as it is and sends only ASCII headers', async () => {
    for (const path of [UMLAUT_PATH, CJK_PATH]) {
      const { invoke, openedPaths, headerValues } = createRecorder();

      await writeChunkedUnlocked(invoke, path, new Uint8Array(8), 4);

      assert.deepEqual(openedPaths, [path]);
      assert.ok(headerValues.length > 0, 'no chunk was sent');
      for (const value of headerValues) {
        assert.ok(isAscii(value), `header value must be visible ASCII: ${value}`);
      }
    }
  });

  it('opens an atomic write staged beside a non-ASCII target as it is', async () => {
    const tempPath = `${UMLAUT_PATH}.tmp-1234-0`;
    const { invoke, openedPaths, headerValues } = createRecorder(tempPath);

    await writeFileAtomicUnlocked(invoke, UMLAUT_PATH, new Uint8Array(4), 4);

    // The staging file is a sibling of the target, so it inherits the non-ASCII directory.
    assert.deepEqual(openedPaths, [tempPath]);
    for (const value of headerValues) {
      assert.ok(isAscii(value), `header value must be visible ASCII: ${value}`);
    }
  });
});
