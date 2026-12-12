import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearHistory, getRedoCount, getUndoCount, redo, undo } from '@/history/historyStore';
import { addRoot, addSupportEntity, getSnapshot, resetStore } from '@/supports/state';
import type { Roots, Trunk } from '@/supports/types';
import type { PaintRegion } from '../core';
import {
  BUILT_IN_PRESET_IDS,
  SAVED_PAINTER_PRESETS_STORAGE_KEY,
  createBuiltInSlotOperations,
  exportPresetsToJson,
  getOrCreateOverlayTreeManager,
  importPresetsFromJson,
  loadSavedPresets,
  peekOverlayTreeManager,
  persistSavedPresets,
  purgeRoiSupportsWithSnapshot,
  pushSupportPainterStrokeHistory,
  registerSupportPainterHistoryHandlers,
  serializePaintRegions,
  useSupportPainterStore,
} from '../state';

function makeRegion(id: string, modelId: string, faces: number[]): PaintRegion {
  return {
    id,
    modelId,
    name: id,
    slotId: 1,
    visible: true,
    locked: false,
    faceIds: new Set(faces),
    subTriangleCount: faces.length,
    surfaceAreaMm2: faces.length * 0.5,
    createdAt: 1000,
  };
}

function seedTrunkSupport(id: string, modelId: string, roiId?: string): void {
  const rootId = `root-${id}`;
  const root: Roots = {
    id: rootId,
    modelId,
    roiId,
    transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
    diameter: 2.0,
    diskHeight: 0.4,
    coneHeight: 0.6,
  };
  const trunk: Trunk = {
    id,
    modelId,
    roiId,
    typeId: 'trunk',
    rootId,
    segments: [
      {
        id: `seg-${id}`,
        diameter: 1.0,
        bottomJoint: { id: `j0-${id}`, pos: { x: 0, y: 0, z: 0 }, diameter: 1.0 },
        topJoint: { id: `j1-${id}`, pos: { x: 0, y: 0, z: 10 }, diameter: 1.0 },
      },
    ],
  };
  addRoot(root);
  addSupportEntity('trunk', trunk);
}

function installMockWindowStorage(): { backing: Map<string, string>; getReads: () => number } {
  const backing = new Map<string, string>();
  let reads = 0;
  const mockStorage: Storage = {
    get length() { return backing.size; },
    clear() { backing.clear(); },
    getItem(key: string) { reads += 1; return backing.get(key) ?? null; },
    key(index: number) { return Array.from(backing.keys())[index] ?? null; },
    removeItem(key: string) { backing.delete(key); },
    setItem(key: string, value: string) { backing.set(key, String(value)); },
  };
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockStorage },
    configurable: true,
    writable: true,
  });
  return { backing, getReads: () => reads };
}

describe('Support Painter preset library & compound undo/redo', () => {
  let unregisterHistory: (() => void) | null = null;
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

  beforeEach(() => {
    clearHistory();
    resetStore();
    useSupportPainterStore.getState().resetAllPainterState();
    unregisterHistory = registerSupportPainterHistoryHandlers();
  });

  afterEach(() => {
    unregisterHistory?.();
    unregisterHistory = null;
    clearHistory();
    resetStore();
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it('builds all built-in presets and applies them to slots with fresh stage IDs', () => {
    for (const presetId of BUILT_IN_PRESET_IDS) {
      const ops = createBuiltInSlotOperations(presetId, 2);
      assert.equal(ops.length, 3);
      assert.deepEqual(ops.map((o) => o.type), ['minima', 'perimeter', 'infill']);
      assert.ok(ops.every((o) => o.presetId === presetId));
    }

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-preset');
    store.applyPipelinePresetToSlot(2, 'micro');
    const state = useSupportPainterStore.getState();
    assert.equal(state.slots[2].presetId, 'micro');
    assert.equal(state.slotConfigs[2].operations[0].transferCurve.baseSpacingMm, 0.75);
    assert.equal(state.slotConfigs[2].operations[2].infillPattern, 'grid');
  });

  it('persists, deletes, exports, imports custom presets and rejects malformed JSON cleanly', () => {
    const { backing } = installMockWindowStorage();
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-custom');
    store.addSlotOperation(1, 'perimeter', { label: 'Custom Ridge', placementMode: 'ridge' });

    const saved = store.saveSlotAsCustomPreset(1, 'Hero Resin Rig');
    assert.ok(saved);
    assert.equal(saved.operations.length, 4);
    assert.ok(backing.has(SAVED_PAINTER_PRESETS_STORAGE_KEY));

    const reloaded = loadSavedPresets();
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].name, 'Hero Resin Rig');

    // Export and delete, then re-import
    const exportedJson = store.exportCustomPresetsJson();
    store.deleteCustomPreset(saved.id);
    assert.equal(useSupportPainterStore.getState().savedPresets.length, 0);

    const importRes = store.importCustomPresetsJson(exportedJson);
    assert.equal(importRes.ok, true);
    assert.equal(useSupportPainterStore.getState().savedPresets.length, 1);

    // Apply custom preset to slot 4
    store.applyPipelinePresetToSlot(4, saved.id);
    const slot4Ops = useSupportPainterStore.getState().slotConfigs[4].operations;
    assert.equal(slot4Ops.length, 4);
    assert.equal(slot4Ops[3].placementMode, 'ridge');
    assert.notEqual(slot4Ops[3].id, saved.operations[3].id);

    // Reject malformed JSON, bad version, and invalid operation structures
    assert.equal(importPresetsFromJson('{not json').ok, false);
    assert.equal(importPresetsFromJson(JSON.stringify({ version: 2, presets: [] })).ok, false);
    assert.equal(
      importPresetsFromJson(
        JSON.stringify({
          version: 1,
          presets: [
            {
              id: 'bad-op',
              name: 'Bad Op',
              updatedAt: 1,
              operations: [
                {
                  id: 's1',
                  type: 'invalid-stage',
                  enabled: true,
                  transferCurve: { type: 'linear', baseSpacingMm: 1, endSpacingMm: 2 },
                  suppression: { scope: 'all', suppressMinima: true, suppressPerimeter: true, suppressInfill: true },
                },
              ],
            },
          ],
        }),
      ).ok,
      false,
    );
    assert.equal(
      importPresetsFromJson(
        JSON.stringify({
          version: 1,
          presets: [
            {
              id: 'neg-spacing',
              name: 'Neg Spacing',
              updatedAt: 1,
              operations: [
                {
                  id: 's1',
                  type: 'minima',
                  enabled: true,
                  transferCurve: { type: 'linear', baseSpacingMm: -1, endSpacingMm: 2 },
                  suppression: { scope: 'all', suppressMinima: true, suppressPerimeter: true, suppressInfill: true },
                },
              ],
            },
          ],
        }),
      ).ok,
      false,
    );

    // Verify SSR / missing window safety (never accesses globalThis.localStorage when window is undefined)
    delete (globalThis as { window?: unknown }).window;
    assert.deepEqual(loadSavedPresets(), []);
    assert.equal(persistSavedPresets(reloaded), false);
    assert.ok(exportPresetsToJson(reloaded).includes('Hero Resin Rig'));
  });

  it('defers reading window.localStorage until hydrateSavedPresets() is called', () => {
    const { backing, getReads } = installMockWindowStorage();
    const seededPreset = {
      id: 'custom-seeded-1',
      name: 'Persisted Rig',
      updatedAt: 42,
      operations: createBuiltInSlotOperations('anchor', 1),
    };
    backing.set(SAVED_PAINTER_PRESETS_STORAGE_KEY, exportPresetsToJson([seededPreset]));

    // Initial/reset store state must stay deterministic without reading storage
    useSupportPainterStore.getState().resetAllPainterState();
    assert.equal(getReads(), 0);
    assert.deepEqual(useSupportPainterStore.getState().savedPresets, []);

    // Explicit client-mount hydration loads persisted presets from window.localStorage
    useSupportPainterStore.getState().hydrateSavedPresets();
    assert.equal(getReads(), 1);
    assert.equal(useSupportPainterStore.getState().savedPresets.length, 1);
    assert.equal(useSupportPainterStore.getState().savedPresets[0].name, 'Persisted Rig');
  });

  it('undoes and redoes paint strokes accurately across models and declines deleted models', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-A');
    const treeA = getOrCreateOverlayTreeManager('model-A');
    const beforeTree = treeA.serialize();
    const beforeRegions = serializePaintRegions(useSupportPainterStore.getState().regions);

    treeA.paintMacroFacesBatch([0, 1, 2], 'roi-stroke');
    const region = makeRegion('roi-stroke', 'model-A', [0, 1, 2]);
    store.addRegion(region);
    const afterTree = treeA.serialize();
    const afterRegions = serializePaintRegions(useSupportPainterStore.getState().regions);

    pushSupportPainterStrokeHistory({
      modelId: 'model-A',
      beforeTree,
      afterTree,
      beforeRegions,
      afterRegions,
      beforeActiveRegionId: null,
      afterActiveRegionId: 'roi-stroke',
    });

    assert.equal(getUndoCount(), 1);

    // Switch to model-B before undoing model-A to verify multi-model isolation
    store.setCurrentModelId('model-B');
    store.addRegion(makeRegion('roi-b', 'model-B', [9]));

    undo();
    assert.equal(getRedoCount(), 1);
    assert.equal(peekOverlayTreeManager('model-A')?.getFaceCount(), 0);
    assert.equal(useSupportPainterStore.getState().regionsByModel.get('model-A')?.length, 0);
    // Active model-B projection remains untouched
    assert.equal(useSupportPainterStore.getState().currentModelId, 'model-B');
    assert.equal(useSupportPainterStore.getState().regions[0].id, 'roi-b');

    // Redo must restore afterTree & afterRegions (NOT before!)
    redo();
    assert.equal(peekOverlayTreeManager('model-A')?.getFaceCount(), 3);
    assert.equal(useSupportPainterStore.getState().regionsByModel.get('model-A')?.[0]?.id, 'roi-stroke');
    assert.equal(useSupportPainterStore.getState().activeRegionIdByModel.get('model-A'), 'roi-stroke');

    // Clear model-A and verify undo declines cleanly without resurrecting model-A
    store.clearModelData('model-A');
    undo();
    assert.equal(useSupportPainterStore.getState().overlayTreesByModel.has('model-A'), false);
    assert.equal(useSupportPainterStore.getState().regionsByModel.has('model-A'), false);
  });

  it('undoes and redoes removeRegionWithSupports and clearAllPaintWithSupports atomically with linked supports', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-compound');
    const tree = getOrCreateOverlayTreeManager('model-compound');
    tree.paintMacroFacesBatch([0, 1], 'roi-1');
    tree.paintMacroFacesBatch([2, 3], 'roi-2');
    store.addRegion(makeRegion('roi-1', 'model-compound', [0, 1]));
    store.addRegion(makeRegion('roi-2', 'model-compound', [2, 3]));

    seedTrunkSupport('trunk-roi-1', 'model-compound', 'roi-1');
    seedTrunkSupport('trunk-roi-2', 'model-compound', 'roi-2');
    seedTrunkSupport('trunk-manual', 'model-compound', undefined);

    assert.equal(Object.keys(getSnapshot().trunks).length, 3);
    assert.equal(purgeRoiSupportsWithSnapshot(['roi-nonexistent']).supportReplace, undefined);

    // 1) Compound single-region removal
    store.removeRegionWithSupports('roi-1');
    assert.equal(useSupportPainterStore.getState().regions.length, 1);
    assert.equal(peekOverlayTreeManager('model-compound')?.getFaceCount(), 2);
    assert.equal(getSnapshot().trunks['trunk-roi-1'], undefined);
    assert.ok(getSnapshot().trunks['trunk-roi-2']);
    assert.ok(getSnapshot().trunks['trunk-manual']);

    // 1 undo restores BOTH roi-1 paint/tree AND trunk-roi-1
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 2);
    assert.equal(peekOverlayTreeManager('model-compound')?.getFaceCount(), 4);
    assert.ok(getSnapshot().trunks['trunk-roi-1']);
    assert.ok(getSnapshot().trunks['trunk-roi-2']);

    // 1 redo removes BOTH roi-1 paint/tree AND trunk-roi-1 again
    redo();
    assert.equal(useSupportPainterStore.getState().regions.length, 1);
    assert.equal(peekOverlayTreeManager('model-compound')?.getFaceCount(), 2);
    assert.equal(getSnapshot().trunks['trunk-roi-1'], undefined);

    // Undo back to 2 regions so we can test clearAllPaintWithSupports across multiple ROIs
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 2);
    assert.equal(Object.keys(getSnapshot().trunks).length, 3);

    // 2) Compound clear-all removal
    store.clearAllPaintWithSupports();
    assert.equal(useSupportPainterStore.getState().regions.length, 0);
    assert.equal(peekOverlayTreeManager('model-compound')?.getFaceCount(), 0);
    assert.equal(getSnapshot().trunks['trunk-roi-1'], undefined);
    assert.equal(getSnapshot().trunks['trunk-roi-2'], undefined);
    // Manual non-ROI trunk remains untouched!
    assert.ok(getSnapshot().trunks['trunk-manual']);

    // 1 undo restores all painted regions, overlay tree, and both ROI trunks
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 2);
    assert.equal(peekOverlayTreeManager('model-compound')?.getFaceCount(), 4);
    assert.ok(getSnapshot().trunks['trunk-roi-1']);
    assert.ok(getSnapshot().trunks['trunk-roi-2']);
    assert.ok(getSnapshot().trunks['trunk-manual']);

    // 1 redo clears both painted regions and both ROI trunks again
    redo();
    assert.equal(useSupportPainterStore.getState().regions.length, 0);
    assert.equal(peekOverlayTreeManager('model-compound')?.getFaceCount(), 0);
    assert.equal(getSnapshot().trunks['trunk-roi-1'], undefined);
    assert.equal(getSnapshot().trunks['trunk-roi-2'], undefined);
    assert.ok(getSnapshot().trunks['trunk-manual']);
  });
});
