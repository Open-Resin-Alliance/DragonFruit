import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import {
  DEFAULT_COLOR_SLOTS,
  OverlayTreeManager,
  createDefaultSlotConfigs,
} from '../core';
import type { PaintRegion, PipelineExecutionResult } from '../core';
import {
  cloneModelSnapshotWithIdRemap,
  getOrCreateOverlayTreeManager,
  isSupportPainterStrokeActive,
  painterSlotConfigsMatchDefault,
  painterSlotsMatchDefault,
  peekOverlayTreeManager,
  setSupportPainterStrokeActive,
  subscribeSupportPainterStroke,
  useSupportPainterStore,
} from '../state';

function makeRegion(overrides: Partial<PaintRegion> & { id: string; modelId: string }): PaintRegion {
  return {
    name: overrides.id,
    slotId: 1,
    visible: true,
    locked: false,
    faceIds: new Set([0, 1]),
    subTriangleCount: 2,
    surfaceAreaMm2: 1.5,
    createdAt: 1000,
    ...overrides,
  };
}

describe('Support Painter color slot system, per-model isolation & snapshot remap', () => {
  beforeEach(() => {
    useSupportPainterStore.getState().resetAllPainterState();
    setSupportPainterStrokeActive(false);
  });

  it('defines Slots 0..15 with Slot 0 as blocker, Slots 1..9 presets, Slots 10..15 custom, and default match checks', () => {
    const state = useSupportPainterStore.getState();
    assert.equal(state.slots.length, 16);
    assert.equal(state.slots[0].id, 0);
    assert.equal(state.slots[0].isBlocker, true);
    assert.equal(state.slots[0].presetId, null);
    assert.equal(state.slots[1].presetId, 'anchor');
    assert.equal(state.slots[2].presetId, 'structure');
    assert.equal(state.slots[3].presetId, 'detail');
    assert.equal(state.slots[4].presetId, 'path-follow');
    assert.equal(state.slots[5].presetId, 'contour');
    assert.equal(state.slots[6].presetId, 'crevice');
    assert.equal(state.slots[7].presetId, 'mixed-footing');
    assert.equal(state.slots[8].presetId, 'path-follow');
    assert.equal(state.slots[9].presetId, 'double-perimeter-demo');
    for (let i = 10; i <= 15; i++) {
      assert.equal(state.slots[i].presetId, null);
      assert.equal(state.slots[i].stackConfigured, false);
    }
    assert.equal(painterSlotsMatchDefault(state.slots), true);
    assert.equal(painterSlotConfigsMatchDefault(state.slotConfigs), true);

    state.updateSlot(2, { name: 'Custom Structural', blockerBufferMm: 0.4 });
    const updated = useSupportPainterStore.getState();
    assert.equal(painterSlotsMatchDefault(updated.slots), false);
    assert.equal(updated.slotConfigs[2].blockerBufferMm, 0.4);
    assert.equal(painterSlotConfigsMatchDefault(updated.slotConfigs), false);
  });

  it('tracks stroke lock transitions and notifies subscribers only on state changes', () => {
    let calls = 0;
    const unsub = subscribeSupportPainterStroke(() => { calls += 1; });
    assert.equal(isSupportPainterStrokeActive(), false);

    setSupportPainterStrokeActive(false);
    assert.equal(calls, 0);

    setSupportPainterStrokeActive(true);
    assert.equal(isSupportPainterStrokeActive(), true);
    assert.equal(calls, 1);

    setSupportPainterStrokeActive(true);
    assert.equal(calls, 1);

    setSupportPainterStrokeActive(false);
    assert.equal(isSupportPainterStrokeActive(), false);
    assert.equal(calls, 2);

    unsub();
    setSupportPainterStrokeActive(true);
    assert.equal(calls, 2);
  });

  it('keeps peekOverlayTreeManager pure (non-mutating) while getOrCreate allocates lazily', () => {
    assert.equal(peekOverlayTreeManager('model-x'), undefined);
    assert.equal(useSupportPainterStore.getState().overlayTreesByModel.has('model-x'), false);

    const created = getOrCreateOverlayTreeManager('model-x');
    assert.ok(created instanceof OverlayTreeManager);
    assert.equal(peekOverlayTreeManager('model-x'), created);
    assert.equal(getOrCreateOverlayTreeManager('model-x'), created);
  });

  it('isolates trees, regions, slots, slotConfigs, and staging diagnostics across models', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-A');
    const treeA = getOrCreateOverlayTreeManager('model-A');
    treeA.paintMacroFace(0, 'roi-a1');
    store.addRegion(makeRegion({ id: 'roi-a1', modelId: 'model-A', slotId: 1, faceIds: new Set([0]) }));
    store.updateSlot(1, { name: 'Model A Anchor' });
    store.addSlotOperation(1, 'perimeter', { label: 'Extra A Perimeter' });
    const fakeResult: PipelineExecutionResult = {
      acceptedCandidates: [],
      suppressedCandidates: [],
      blockedCandidates: [],
      stageMetrics: [],
      totalDurationMs: 12,
    };
    store.setPipelineResult(fakeResult);
    store.setFailedCandidates([
      {
        candidate: {
          id: 'cand-1',
          position: new THREE.Vector3(1, 2, 3),
          normal: new THREE.Vector3(0, 0, -1),
          faceId: 0,
          stage: 'minima',
          stageId: 's1',
          slotId: 1,
          spacingMm: 2,
          priority: 1,
        },
        reason: 'blocked',
      },
    ]);

    // Switch to model-B: should start clean
    store.setCurrentModelId('model-B');
    let state = useSupportPainterStore.getState();
    assert.equal(state.currentModelId, 'model-B');
    assert.equal(state.regions.length, 0);
    assert.equal(state.slots[1].name, DEFAULT_COLOR_SLOTS[1].name);
    assert.equal(state.slotConfigs[1].operations.length, 3);
    assert.equal(state.lastPipelineResult, null);
    assert.equal(state.failedCandidates.length, 0);

    // Mutate model-B
    const treeB = getOrCreateOverlayTreeManager('model-B');
    treeB.paintMacroFace(4, 'roi-b1');
    store.addRegion(makeRegion({ id: 'roi-b1', modelId: 'model-B', slotId: 2, faceIds: new Set([4]) }));
    store.setActiveSlotId(3);

    // Switch back to model-A: all state intact
    store.setCurrentModelId('model-A');
    state = useSupportPainterStore.getState();
    assert.equal(state.regions.length, 1);
    assert.equal(state.regions[0].id, 'roi-a1');
    assert.equal(state.slots[1].name, 'Model A Anchor');
    assert.equal(state.slotConfigs[1].operations.length, 4);
    assert.equal(state.lastPipelineResult?.totalDurationMs, 12);
    assert.equal(state.failedCandidates.length, 1);
    assert.equal(peekOverlayTreeManager('model-A')?.getFaceCount(), 1);
    assert.equal(peekOverlayTreeManager('model-B')?.getFaceCount(), 1);
  });

  it('guards deleted active model in clearModelData + setCurrentModelId without resurrection', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-A');
    getOrCreateOverlayTreeManager('model-A').paintMacroFace(0, 'roi-a1');
    store.addRegion(makeRegion({ id: 'roi-a1', modelId: 'model-A', faceIds: new Set([0]) }));

    store.setCurrentModelId('model-B');
    getOrCreateOverlayTreeManager('model-B').paintMacroFace(1, 'roi-b1');
    store.addRegion(makeRegion({ id: 'roi-b1', modelId: 'model-B', faceIds: new Set([1]) }));

    // Switch back to model-A and clear it while active
    store.setCurrentModelId('model-A');
    store.clearModelData('model-A');

    let state = useSupportPainterStore.getState();
    assert.equal(state.currentModelId, null);
    assert.equal(state.regions.length, 0);
    assert.equal(state.overlayTreesByModel.has('model-A'), false);
    assert.equal(state.regionsByModel.has('model-A'), false);
    assert.equal(state.slotsByModel.has('model-A'), false);
    assert.equal(state.slotConfigsByModel.has('model-A'), false);

    // Switch to model-B: model-A must stay deleted and model-B must remain intact
    store.setCurrentModelId('model-B');
    state = useSupportPainterStore.getState();
    assert.equal(state.overlayTreesByModel.has('model-A'), false);
    assert.equal(state.regionsByModel.has('model-A'), false);
    assert.equal(state.slotsByModel.has('model-A'), false);
    assert.equal(state.regions.length, 1);
    assert.equal(state.regions[0].id, 'roi-b1');
  });

  it('supports ordered modifier-stack CRUD: multiple perimeter cards, update, reorder, and remove', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-ops');

    const initialCount = useSupportPainterStore.getState().slotConfigs[1].operations.length;
    assert.equal(initialCount, 3);

    const perim1 = store.addSlotOperation(1, 'perimeter', { label: 'Ridge Pass', placementMode: 'ridge' });
    const perim2 = store.addSlotOperation(1, 'perimeter', { label: 'Midline Pass', placementMode: 'midline' });

    let ops = useSupportPainterStore.getState().slotConfigs[1].operations;
    assert.equal(ops.length, 5);
    assert.notEqual(perim1.id, perim2.id);
    assert.equal(ops.filter((op) => op.type === 'perimeter').length, 3);

    // Update by stageId and by numeric index
    store.updateSlotOperation(1, perim1.id, { transferCurve: { type: 'sigmoid', baseSpacingMm: 1.2, endSpacingMm: 2.2 } });
    store.updateSlotOperation(1, 4, { enabled: false });
    ops = useSupportPainterStore.getState().slotConfigs[1].operations;
    assert.equal(ops[3].transferCurve.type, 'sigmoid');
    assert.equal(ops[3].transferCurve.baseSpacingMm, 1.2);
    assert.equal(ops[4].enabled, false);

    // Reorder: move perim2 from index 4 to index 1
    store.reorderSlotOperations(1, 4, 1);
    ops = useSupportPainterStore.getState().slotConfigs[1].operations;
    assert.equal(ops[1].id, perim2.id);
    assert.equal(ops[4].id, perim1.id);

    // Remove by stageId
    store.removeSlotOperation(1, perim1.id);
    ops = useSupportPainterStore.getState().slotConfigs[1].operations;
    assert.equal(ops.length, 4);
    assert.equal(ops.some((op) => op.id === perim1.id), false);
  });

  it('supports snapshotModelData, restoreModelData, restoreFromVoxl, and UUID-remapped duplication', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('src-model');
    const tree = getOrCreateOverlayTreeManager('src-model');
    tree.setTriangleCount(10);
    tree.paintMacroFace(2, 'roi-orig-1');
    // Also create a subdivided face with two leaves referencing two regions
    const faceNode = tree.getFaceNode(2)!;
    tree.splitNode(2, faceNode, 0, 0.5);
    faceNode.leftChild!.regionId = 'roi-orig-1';
    faceNode.rightChild!.regionId = 'roi-orig-2';

    store.addRegion(makeRegion({ id: 'roi-orig-1', modelId: 'src-model', slotId: 1, faceIds: new Set([2]) }));
    store.addRegion(makeRegion({ id: 'roi-orig-2', modelId: 'src-model', slotId: 2, faceIds: new Set([2]) }));
    store.setActiveRegionId('roi-orig-1');
    store.setRegionFaceIds('roi-orig-1', [2, 3]);
    store.reassignRegionSlot('roi-orig-2', 4);

    const snapshot = store.snapshotModelData('src-model');
    assert.ok(snapshot);
    assert.equal(snapshot.regions.length, 2);
    assert.equal(snapshot.activeRegionId, 'roi-orig-1');

    // Duplicate with UUID remapping
    const idMap = new Map<string, string>();
    const remapped = cloneModelSnapshotWithIdRemap(snapshot, 'dup-model', idMap);
    assert.equal(remapped.regions.length, 2);
    const mappedId1 = idMap.get('roi-orig-1')!;
    const mappedId2 = idMap.get('roi-orig-2')!;
    assert.ok(mappedId1 && mappedId1 !== 'roi-orig-1');
    assert.ok(mappedId2 && mappedId2 !== 'roi-orig-2');
    assert.notEqual(mappedId1, mappedId2);
    assert.equal(remapped.activeRegionId, mappedId1);
    assert.equal(remapped.regions[0].id, mappedId1);
    assert.equal(remapped.regions[0].modelId, 'dup-model');
    assert.equal(remapped.regions[1].id, mappedId2);
    assert.equal(remapped.regions[1].slotId, 4);

    // Restore remapped snapshot onto dup-model and verify tree leaves carry ONLY new UUIDs
    store.restoreModelData('dup-model', remapped);
    const dupTree = peekOverlayTreeManager('dup-model')!;
    const dupFaceRegions = dupTree.getRegionsForFace(2);
    assert.deepEqual(new Set(dupFaceRegions), new Set([mappedId1, mappedId2]));
    assert.equal(dupFaceRegions.includes('roi-orig-1'), false);
    assert.equal(dupFaceRegions.includes('roi-orig-2'), false);

    // Verify source model was never mutated
    const srcFaceRegions = peekOverlayTreeManager('src-model')!.getRegionsForFace(2);
    assert.deepEqual(new Set(srcFaceRegions), new Set(['roi-orig-1', 'roi-orig-2']));

    // Verify restoreFromVoxl restores slots, activeSlotId, and optional slotConfigs
    const customSlots = DEFAULT_COLOR_SLOTS.map((s) => (s.id === 5 ? { ...s, name: 'Voxl Slot 5' } : { ...s }));
    const customConfigs = createDefaultSlotConfigs();
    customConfigs[5].blockerBufferMm = 0.75;
    store.restoreFromVoxl('dup-model', {
      version: 1,
      slots: customSlots,
      activeSlotId: 5,
      slotConfigs: customConfigs,
    });
    store.setCurrentModelId('dup-model');
    const dupState = useSupportPainterStore.getState();
    assert.equal(dupState.activeSlotId, 5);
    assert.equal(dupState.slots[5].name, 'Voxl Slot 5');
    assert.equal(dupState.slotConfigs[5].blockerBufferMm, 0.75);
  });

  it('returns null from snapshotModelData for an allocated-but-unpainted model tree', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('empty-model');
    const tree = getOrCreateOverlayTreeManager('empty-model');
    assert.equal(tree.getFaceCount(), 0);
    assert.equal(store.snapshotModelData('empty-model'), null);
  });

  it('skips store listener notifications when defensive setters receive identical values', () => {
    const store = useSupportPainterStore.getState();
    let notifications = 0;
    const unsub = useSupportPainterStore.subscribe(() => {
      notifications += 1;
    });
    try {
      // Initial values: isActive=false, showCandidatePreview=true, isolatedStage=null, activeFailureIndex=null
      store.setIsActive(false);
      store.setShowCandidatePreview(true);
      store.setIsolatedStage(null);
      store.setActiveFailureIndex(null);
      store.setAutoBraceGeneratedSupports(true);
      store.setEntityHud(null);
      store.setChalkAnchor(null);
      store.setActiveSlotId(7);
      store.setActiveRegionId(null);
      assert.equal(notifications, 0);

      // Actual state changes must still notify exactly once per change
      store.setIsActive(true);
      store.setIsActive(true);
      store.setShowCandidatePreview(false);
      store.setShowCandidatePreview(false);
      store.setIsolatedStage('stage-1');
      store.setIsolatedStage('stage-1');
      store.setActiveFailureIndex(2);
      store.setActiveFailureIndex(2);
      assert.equal(notifications, 4);
    } finally {
      unsub();
    }
  });
});
