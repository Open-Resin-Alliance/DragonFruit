import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before, describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseVoxlAuto } from '@/features/scene/voxl/codec';
import { buildSupportExportFromStores } from '@/features/scene/voxl/codec';
import { getSnapshot, loadFromImportFormat, resetStore } from '@/supports/state';
import { IMPORT_PAYLOAD_COLLECTION_ORDER } from '@/supports/supportCollections';
import type { DragonfruitImportFormat } from '@/supports/types';

/**
 * `support auto` end to end: the CLI places supports on a scene the way the Auto
 * Supports panel does, and the file it saves loads back into the support store
 * with every entity intact.
 */

const CLI = resolve(fileURLToPath(import.meta.url), '../../../../scripts/dragonfruit-ts-cli.ts');

function runCli(...args: string[]): string {
  return execFileSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Binary STL of axis-aligned boxes, each `[x0, y0, z0, x1, y1, z1]`, wound
 * outward: the placement's distance field takes inside and outside from it.
 */
function boxesStl(boxes: number[][]): Buffer {
  const faces = [
    [0, 3, 2], [0, 1, 3], [4, 7, 5], [4, 6, 7], [0, 5, 1], [0, 4, 5],
    [2, 7, 6], [2, 3, 7], [0, 6, 4], [0, 2, 6], [1, 7, 3], [1, 5, 7],
  ];
  const buf = Buffer.alloc(84 + boxes.length * faces.length * 50);
  buf.writeUInt32LE(boxes.length * faces.length, 80);
  let o = 84;
  for (const [x0, y0, z0, x1, y1, z1] of boxes) {
    const v: number[][] = [];
    for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) v.push([x, y, z]);
    for (const face of faces) {
      o += 12;
      for (const index of face) for (const c of v[index]) { buf.writeFloatLE(c, o); o += 4; }
      o += 2;
    }
  }
  return buf;
}

/** Entity counts per collection of the saved document, kickstands included. */
function counts(supports: DragonfruitImportFormat): Record<string, number> {
  return Object.fromEntries(
    Object.entries(supports).filter(([, value]) => Array.isArray(value)).map(([key, value]) => [key, (value as unknown[]).length]),
  );
}

describe('support auto', () => {
  let dir: string;
  let scene: string;
  let modelId: string;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'df-support-auto-'));
    // A column on the plate, and a block beside it whose underside starts in
    // mid-air: that underside is the island the run has to support.
    const stl = join(dir, 'ledge.stl');
    writeFileSync(stl, boxesStl([[0, 0, 0, 4, 4, 10], [8, 0, 6, 14, 4, 8]]));
    scene = join(dir, 'scene.voxl');
    runCli('scene', 'create', '-o', scene);
    modelId = JSON.parse(runCli('scene', 'add-model', scene, '--mesh', stl, '--name', 'Ledge', '--json')).id;
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  test('places supports and saves them with the model', async () => {
    const report = JSON.parse(runCli('support', 'auto', scene, '--model-id', modelId, '--json'));
    assert.equal(report.preset.id, 'medium');
    assert.equal(report.models.length, 1);
    const [model] = report.models;
    assert.ok(model.islands_to_support > 0, 'the floating underside is an island');
    assert.equal(model.status, 'placed');
    assert.ok((model.placed.trunk ?? 0) > 0, 'a trunk stands under the block');

    const { document } = await parseVoxlAuto(readFileSync(scene));
    assert.deepEqual(counts(document.supports), report.supports);
    const record = document.supports as unknown as Record<string, { modelId?: string }[] | undefined>;
    const owned = IMPORT_PAYLOAD_COLLECTION_ORDER.flatMap((key) => record[key] ?? []).filter((e) => e.modelId !== undefined);
    assert.ok(owned.length > 0);
    for (const entity of owned) assert.equal(entity.modelId, modelId);
  });

  test('the saved supports load back into the store', async () => {
    const { document } = await parseVoxlAuto(readFileSync(scene));
    resetStore();
    loadFromImportFormat(document.supports);
    const reloaded = buildSupportExportFromStores(getSnapshot());
    resetStore();
    // Derived fields (a knot's diameter follows its host) are recomputed on load;
    // what has to survive is every entity, where it is and whose it is.
    const identity = (s: DragonfruitImportFormat, key: string) =>
      (((s as unknown as Record<string, unknown>)[key] ?? []) as { id?: string; modelId?: string; pos?: unknown }[])
        .map((e) => ({ id: e.id, modelId: e.modelId, pos: e.pos }));
    for (const key of [...IMPORT_PAYLOAD_COLLECTION_ORDER, 'kickstands']) {
      assert.deepEqual(identity(reloaded, key), identity(document.supports, key), key);
    }
  });

  test('refuses a model that has supports unless told to replace them', async () => {
    const before = (await parseVoxlAuto(readFileSync(scene))).document.supports;
    assert.throws(() => runCli('support', 'auto', scene, '--model-id', modelId), /already has supports/);

    const report = JSON.parse(runCli('support', 'auto', scene, '--model-id', modelId, '--replace', '--json'));
    assert.ok(report.models[0].removed > 0);
    // The same run on the same model: the same forest.
    assert.deepEqual(report.supports, counts(before));
  });
});
