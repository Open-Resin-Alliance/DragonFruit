import assert from 'node:assert/strict';
import test from 'node:test';
import { clearHistory, getUndoCount, undo } from '@/history/historyStore';
import { registerSupportHistoryHandlers } from '../history/useSupportHistoryHandlers';
import { resetStore, getSnapshot, setSnapshot } from '../state';
import type { SupportState, Trunk } from '../types';
import { runBatchAutoSupports, type AutoSupportBatchStatus } from '../autoSupport/batchAutoSupport';
import type { AutoPlaceResult } from '../autoSupport/types';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';

const TARGETS = [
  { id: 'm1', name: 'Model 1' },
  { id: 'm2', name: 'Model 2' },
  { id: 'm3', name: 'Model 3' },
];

function makeTrunk(id: string, modelId: string): Trunk {
  return {
    id,
    modelId,
    typeId: 'trunk',
    segments: [],
    contactCone: { pos: { x: 0, y: 0, z: 10 } },
  } as unknown as Trunk;
}

function addTrunk(id: string, modelId: string): void {
  const snapshot = getSnapshot();
  setSnapshot({
    ...snapshot,
    trunks: { ...snapshot.trunks, [id]: makeTrunk(id, modelId) },
  });
}

function result(changed: boolean, status: AutoPlaceResult['status'] = changed ? 'placed' : 'no-candidates'): AutoPlaceResult {
  return {
    placed: {} as AutoPlaceResult['placed'],
    rejectedCandidates: 0,
    changed,
    status,
  };
}

const ISLAND = { id: 'island' } as DetectedIsland;

function withHandlers<T>(run: () => Promise<T>): Promise<T> {
  const dispose = registerSupportHistoryHandlers();
  clearHistory();
  resetStore();
  return run().finally(() => {
    dispose();
  });
}

test('batch supports three models with one atomic undo entry and progress statuses', () => withHandlers(async () => {
  const statuses: Array<AutoSupportBatchStatus | null> = [];
  const summary = await runBatchAutoSupports({
    targets: TARGETS,
    scanModel: async () => ({ structuralIslands: [ISLAND], subVolumeBranches: undefined }),
    placeModel: async (_islands, modelId) => {
      addTrunk(`trunk-${modelId}`, modelId);
      return result(true);
    },
    onStatus: (status) => statuses.push(status),
  });

  assert.equal(summary.cancelled, false);
  assert.equal(summary.changedCount, 3);
  assert.equal(summary.failedModels.length, 0);
  assert.equal(getUndoCount(), 1, 'the whole batch is one history entry');
  assert.ok(getSnapshot().trunks['trunk-m1']);
  assert.ok(getSnapshot().trunks['trunk-m2']);
  assert.ok(getSnapshot().trunks['trunk-m3']);

  const activeStatuses = statuses.filter((status): status is AutoSupportBatchStatus => status !== null);
  assert.deepEqual(
    activeStatuses.map((status) => `${status.currentIndex}/${status.totalCount}:${status.modelName}:${status.stage}`),
    [
      '1/3:Model 1:scanning',
      '1/3:Model 1:placing',
      '2/3:Model 2:scanning',
      '2/3:Model 2:placing',
      '3/3:Model 3:scanning',
      '3/3:Model 3:placing',
    ],
  );

  undo();
  assert.equal(getUndoCount(), 0);
  assert.deepEqual(getSnapshot().trunks, {});
}));

test('mid-batch cancel restores every model changed earlier in the batch', () => withHandlers(async () => {
  addTrunk('pre-existing', 'm1');
  let cancelled = false;
  let placements = 0;

  const summary = await runBatchAutoSupports({
    targets: TARGETS,
    scanModel: async () => ({ structuralIslands: [ISLAND], subVolumeBranches: undefined }),
    placeModel: async (_islands, modelId) => {
      placements++;
      if (placements >= 2) cancelled = true;
      addTrunk(`trunk-${modelId}`, modelId);
      return result(true);
    },
    isCancelled: () => cancelled,
  });

  assert.equal(summary.cancelled, true);
  assert.equal(getUndoCount(), 0, 'a cancelled batch records no history');
  assert.deepEqual(Object.keys(getSnapshot().trunks), ['pre-existing']);
  assert.ok(getSnapshot().trunks['pre-existing']);
}));

test('replace rollback restores the batch snapshot when cancelled before placement', () => withHandlers(async () => {
  addTrunk('pre-existing', 'm1');
  const before = getSnapshot();

  const summary = await runBatchAutoSupports({
    targets: TARGETS,
    replace: true,
    scanModel: async () => ({ structuralIslands: [ISLAND], subVolumeBranches: undefined }),
    placeModel: async () => result(true),
    isCancelled: () => true,
  });

  assert.equal(summary.cancelled, true);
  assert.deepEqual(getSnapshot(), before);
  assert.ok(getSnapshot().trunks['pre-existing']);
  assert.equal(getUndoCount(), 0);
}));

test('replace rollback restores removed supports when the batch places nothing', () => withHandlers(async () => {
  addTrunk('pre-existing', 'm1');
  const before = getSnapshot();

  const summary = await runBatchAutoSupports({
    targets: TARGETS,
    replace: true,
    scanModel: async () => ({ structuralIslands: [ISLAND], subVolumeBranches: undefined }),
    placeModel: async () => result(false),
  });

  assert.equal(summary.cancelled, false);
  assert.equal(summary.changedCount, 0);
  assert.deepEqual(getSnapshot(), before);
  assert.ok(getSnapshot().trunks['pre-existing']);
  assert.equal(getUndoCount(), 0);
}));

test('a failing model does not stop the remaining models', () => withHandlers(async () => {
  const handled: string[] = [];
  const summary = await runBatchAutoSupports({
    targets: TARGETS,
    scanModel: async () => ({ structuralIslands: [ISLAND], subVolumeBranches: undefined }),
    placeModel: async (_islands, modelId) => {
      if (modelId === 'm2') throw new Error('solver exploded');
      addTrunk(`trunk-${modelId}`, modelId);
      return result(true);
    },
    onModelResult: (modelId) => handled.push(modelId),
  });

  assert.equal(summary.cancelled, false);
  assert.equal(summary.changedCount, 2);
  assert.equal(summary.processedCount, 3);
  assert.deepEqual(summary.failedModels, [
    { id: 'm2', name: 'Model 2', error: 'solver exploded' },
  ]);
  assert.deepEqual(handled, ['m1', 'm3']);
  assert.equal(getUndoCount(), 1);
  assert.ok(getSnapshot().trunks['trunk-m1']);
  assert.ok(!getSnapshot().trunks['trunk-m2']);
  assert.ok(getSnapshot().trunks['trunk-m3']);

  undo();
  assert.deepEqual(getSnapshot().trunks, {} as SupportState['trunks']);
}));
