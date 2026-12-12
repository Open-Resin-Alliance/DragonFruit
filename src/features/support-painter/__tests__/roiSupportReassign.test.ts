import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearHistory, getUndoCount, redo, undo } from '@/history/historyStore';
import {
  addRoot,
  addSupportEntity,
  getSnapshot,
  reassignSupportEntitiesRoi,
  reassignSupportEntityIdsRoi,
  resetStore,
  subscribe,
} from '@/supports/state';
import { DEFAULT_TIP_PROFILE } from '@/supports/SupportPrimitives/ContactCone/types';
import type { Roots, Stump, Trunk } from '@/supports/types';
import type { ColorSlotIndex, PaintRegion } from '../core/types';
import {
  getOrCreateOverlayTreeManager,
  peekOverlayTreeManager,
  registerSupportPainterHistoryHandlers,
  useSupportPainterStore,
} from '../state';

function seedTrunk(id: string, modelId: string, roiId?: string): void {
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

function seedStump(id: string, modelId: string, roiId?: string): void {
  const stump: Stump = {
    id,
    modelId,
    roiId,
    typeId: 'stump',
    rootPos: { x: 1, y: 1, z: 0 },
    rootBaseDiameter: 2.0,
    rootTopDiameter: 1.0,
    rootHeight: 1.0,
    joint: { id: `j-${id}`, pos: { x: 1, y: 1, z: 1.5 }, diameter: 1.0 },
    segments: [
      {
        id: `seg-${id}`,
        diameter: 1.0,
        bottomJoint: { id: `j0-${id}`, pos: { x: 1, y: 1, z: 1.0 }, diameter: 1.0 },
        topJoint: { id: `j1-${id}`, pos: { x: 1, y: 1, z: 1.5 }, diameter: 1.0 },
      },
    ],
    contactCone: {
      id: `cone-${id}`,
      pos: { x: 1, y: 1, z: 3 },
      normal: { x: 0, y: 0, z: 1 },
      profile: { ...DEFAULT_TIP_PROFILE },
    },
  };
  addSupportEntity('stump', stump);
}

function makeRegion(id: string, modelId: string, slotId: ColorSlotIndex, faces: number[], locked = false): PaintRegion {
  return {
    id,
    modelId,
    name: id,
    slotId,
    visible: true,
    locked,
    faceIds: new Set(faces),
    subTriangleCount: faces.length,
    surfaceAreaMm2: faces.length * 1.0,
    createdAt: 1000,
  };
}

describe('Support ROI reassignment helpers & clearSlotPaintWithSupports', () => {
  let unregisterHistory: (() => void) | null = null;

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
  });

  it('reassignSupportEntitiesRoi remaps multiple collections in one store write and skips no-ops', () => {
    seedTrunk('t1', 'm1', 'roi-a');
    seedStump('s1', 'm1', 'roi-a');
    seedTrunk('t2', 'm1', 'roi-keep');

    let notifyCount = 0;
    const unsub = subscribe(() => { notifyCount += 1; });
    try {
      const changed = reassignSupportEntitiesRoi(new Map([['roi-a', 'roi-merged'], ['roi-keep', 'roi-keep']]));
      assert.equal(changed, 3, 'should update trunk t1, its root, and stump s1');
      assert.equal(notifyCount, 1, 'must commit in a single store write + notify');

      const snap = getSnapshot();
      assert.equal(snap.trunks['t1'].roiId, 'roi-merged');
      assert.equal(snap.roots['root-t1'].roiId, 'roi-merged');
      assert.equal(snap.stumps['s1'].roiId, 'roi-merged');
      assert.equal(snap.trunks['t2'].roiId, 'roi-keep');

      // Re-running with no matching IDs must notify 0 times
      assert.equal(reassignSupportEntitiesRoi(new Map([['roi-missing', 'roi-x']])), 0);
      assert.equal(notifyCount, 1);
    } finally {
      unsub();
    }
  });

  it('reassignSupportEntityIdsRoi updates per-entity roiId and cleanly removes roiId when undefined', () => {
    seedTrunk('t1', 'm1', 'roi-old');
    seedStump('s1', 'm1', 'roi-old');

    let notifyCount = 0;
    const unsub = subscribe(() => { notifyCount += 1; });
    try {
      const updated = reassignSupportEntityIdsRoi([
        { collection: 'trunks', id: 't1', roiId: 'roi-new' },
        { collection: 'roots', id: 'root-t1', roiId: undefined },
        { collection: 'stumps', id: 's1', roiId: undefined },
      ]);
      assert.equal(updated, 3);
      assert.equal(notifyCount, 1);

      const snap = getSnapshot();
      assert.equal(snap.trunks['t1'].roiId, 'roi-new');
      assert.equal(snap.roots['root-t1'].roiId, undefined);
      assert.equal('roiId' in snap.roots['root-t1'], false, 'clearing roiId must delete property cleanly');
      assert.equal(snap.stumps['s1'].roiId, undefined);
      assert.equal('roiId' in snap.stumps['s1'], false);
    } finally {
      unsub();
    }
  });

  it('clearSlotPaintWithSupports respects locked slot/regions and supports atomic undo/redo', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-slot-clear');
    const tree = getOrCreateOverlayTreeManager('m-slot-clear');
    tree.paintMacroFacesBatch([0, 1], 'roi-s1-open');
    tree.paintMacroFacesBatch([2], 'roi-s1-locked');
    tree.paintMacroFacesBatch([3, 4], 'roi-s2-other');

    store.addRegion(makeRegion('roi-s1-open', 'm-slot-clear', 1, [0, 1], false));
    store.addRegion(makeRegion('roi-s1-locked', 'm-slot-clear', 1, [2], true));
    store.addRegion(makeRegion('roi-s2-other', 'm-slot-clear', 2, [3, 4], false));
    seedTrunk('t-open', 'm-slot-clear', 'roi-s1-open');
    seedTrunk('t-locked', 'm-slot-clear', 'roi-s1-locked');
    seedTrunk('t-other', 'm-slot-clear', 'roi-s2-other');

    // Locked slot 1 -> complete no-op
    store.updateSlot(1, { locked: true });
    store.clearSlotPaintWithSupports(1);
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.equal(getUndoCount(), 0);
    assert.ok(getSnapshot().trunks['t-open']);

    // Unlock slot 1 -> clears only unlocked region in slot 1 + its linked support
    store.updateSlot(1, { locked: false });
    store.clearSlotPaintWithSupports(1);
    assert.equal(getUndoCount(), 1);
    assert.deepEqual(
      useSupportPainterStore.getState().regions.map((r) => r.id).sort(),
      ['roi-s1-locked', 'roi-s2-other'],
    );
    assert.equal(peekOverlayTreeManager('m-slot-clear')?.getFaceCount(), 3);
    assert.equal(getSnapshot().trunks['t-open'], undefined);
    assert.ok(getSnapshot().trunks['t-locked']);
    assert.ok(getSnapshot().trunks['t-other']);

    // Undo restores cleared region, faces, and linked support atomically
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.equal(peekOverlayTreeManager('m-slot-clear')?.getFaceCount(), 5);
    assert.ok(getSnapshot().trunks['t-open']);

    // Redo removes them again
    redo();
    assert.equal(useSupportPainterStore.getState().regions.length, 2);
    assert.equal(peekOverlayTreeManager('m-slot-clear')?.getFaceCount(), 3);
    assert.equal(getSnapshot().trunks['t-open'], undefined);
  });
});
