import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory, undo } from '@/history/historyStore';
import { getSnapshot, resetStore } from '@/supports/state';
import { MODEL_ID_COLLECTION_KEYS } from '@/supports/supportTypeRegistry';
import { getOrBuildAdjacencyMap } from '../brushes/meshAdjacency';
import { buildSupportsFromPainter } from '../builder/painterSupportBuilder';
import { useSupportPainterStore } from '../state/store';
import { registerSupportPainterHistoryHandlers } from '../state/useSupportPainterHistoryHandlers';
import { CANDIDATE_OCCLUDED_OPACITY } from '../viewport/CandidateStagingOverlay';
import { StrokeHistorySession } from '../viewport/strokeHistorySession';
import {
  clearModelDirtySinceBuild,
  getModalPeeking,
  isModelDirtySinceBuild,
  resetTransientPainterModes,
  setModalPeeking,
} from '../viewport/viewportHoverState';

function createFlatStripMesh(cols: number, cellSizeMm = 4, zHeight = 14): THREE.Mesh {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let r = 0; r <= 1; r++) {
    for (let c = 0; c <= cols; c++) {
      positions.push(c * cellSizeMm, r * cellSizeMm, zHeight);
    }
  }
  const stride = cols + 1;
  for (let c = 0; c < cols; c++) {
    const a = c;
    const b = c + 1;
    const d = stride + c;
    const e = stride + c + 1;
    // Downward-facing triangles (normal = -Z) for overhang support placement
    indices.push(a, d, b);
    indices.push(b, d, e);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

function collectSupportIdsByRoi(modelId: string): Map<string, string[]> {
  const snap = getSnapshot();
  const byRoi = new Map<string, string[]>();
  for (const key of MODEL_ID_COLLECTION_KEYS) {
    if (key === 'roots' || key === 'braces' || key === 'kickstands') continue;
    const col = snap[key];
    if (!col) continue;
    for (const [id, entity] of Object.entries(col)) {
      const tagged = entity as { roiId?: string; modelId?: string };
      if (!tagged.roiId || (tagged.modelId && tagged.modelId !== modelId)) continue;
      const list = byRoi.get(tagged.roiId) ?? [];
      list.push(`${key}:${id}`);
      byRoi.set(tagged.roiId, list);
    }
  }
  return byRoi;
}

function paintFacesViaSession(
  modelId: string,
  mesh: THREE.Mesh,
  faceIds: number[],
  slotId: 0 | 1 | 2 = 1,
): boolean {
  const store = useSupportPainterStore.getState();
  const tree = store.getOrCreateOverlayTreeManager(modelId);
  const adj = getOrBuildAdjacencyMap(mesh.geometry);
  const session = new StrokeHistorySession();
  const ctx = session.begin({
    modelId,
    treeManager: tree,
    mode: 'paint',
    strokeSlotId: slotId,
    newSeamLock: false,
    regions: store.regions,
    slots: store.slots,
    activeRegionId: store.activeRegionId,
    activeBrushName: store.activeBrushName,
  });
  for (const f of faceIds) {
    tree.paintMacroFace(f, ctx.strokeRegionId);
    ctx.touchedFaces.add(f);
  }
  return session.commit(tree, mesh, adj);
}

describe('V4.2-C3 Instant Mode auto-build, joined-ROI redraw, and occlusion-safe peek', () => {
  let unregisterHistory: (() => void) | null = null;

  beforeEach(() => {
    clearHistory();
    resetStore();
    resetTransientPainterModes();
    useSupportPainterStore.getState().resetAllPainterState();
    unregisterHistory = registerSupportPainterHistoryHandlers();
  });

  afterEach(() => {
    unregisterHistory?.();
    unregisterHistory = null;
    clearHistory();
    resetStore();
    resetTransientPainterModes();
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('1. exposes GreaterDepth occlusion-safe opacity boost and modalPeeking transient state', () => {
    assert.equal(CANDIDATE_OCCLUDED_OPACITY.default, 0.35);
    assert.equal(CANDIDATE_OCCLUDED_OPACITY.peeking, 0.62);
    assert.equal(getModalPeeking(), false);
    setModalPeeking(true);
    assert.equal(getModalPeeking(), true);
    resetTransientPainterModes();
    assert.equal(getModalPeeking(), false);
  });

  it('2. Instant Mode builds ONLY newly painted disconnected ROI R_new, leaving existing R_other supports untouched', () => {
    const modelId = 'instant-isolated-m1';
    const mesh = createFlatStripMesh(7, 5, 14);
    try {
      const store = useSupportPainterStore.getState();
      store.setCurrentModelId(modelId);
      store.setInstantMode(false);

      // Paint R_other on columns 0..1 (faces 0..3) and build it manually
      assert.equal(paintFacesViaSession(modelId, mesh, [0, 1, 2, 3], 1), true);
      const rOtherId = useSupportPainterStore.getState().regions[0].id;
      const firstBuild = buildSupportsFromPainter(modelId, mesh);
      assert.ok(firstBuild.placedCount > 0, 'R_other must have built supports');
      const rOtherBeforeIds = [...(collectSupportIdsByRoi(modelId).get(rOtherId) ?? [])].sort();
      assert.ok(rOtherBeforeIds.length > 0);
      assert.equal(isModelDirtySinceBuild(modelId), false);

      // Enable Instant Mode and paint disconnected R_new on columns 5..6 (faces 10..13)
      useSupportPainterStore.getState().setInstantMode(true);
      assert.equal(paintFacesViaSession(modelId, mesh, [10, 11, 12, 13], 1), true);

      const regionsAfter = useSupportPainterStore.getState().regions;
      assert.equal(regionsAfter.length, 2);
      const rNew = regionsAfter.find((r) => r.id !== rOtherId);
      assert.ok(rNew, 'R_new must exist');

      const byRoiAfter = collectSupportIdsByRoi(modelId);
      const rOtherAfterIds = [...(byRoiAfter.get(rOtherId) ?? [])].sort();
      const rNewAfterIds = byRoiAfter.get(rNew.id) ?? [];

      assert.deepEqual(rOtherAfterIds, rOtherBeforeIds, 'R_other existing supports must remain untouched');
      assert.ok(rNewAfterIds.length > 0, 'R_new must be auto-built in Instant Mode');
      assert.equal(isModelDirtySinceBuild(modelId), false, 'clean model stays clean after Instant Mode build');
    } finally {
      clearModelDirtySinceBuild(modelId);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });

  it('3. Instant Mode bridging stroke joins R_1 + R_2 into R_merged, purges old supports, builds across R_merged, and 1 undo restores both paint and original supports', () => {
    const modelId = 'instant-merge-m2';
    const mesh = createFlatStripMesh(7, 5, 14);
    try {
      const store = useSupportPainterStore.getState();
      store.setCurrentModelId(modelId);
      store.setInstantMode(true);

      // Paint R_1 on columns 0..1 (faces 0..3)
      assert.equal(paintFacesViaSession(modelId, mesh, [0, 1, 2, 3], 1), true);
      // Paint R_2 on columns 5..6 (faces 10..13)
      assert.equal(paintFacesViaSession(modelId, mesh, [10, 11, 12, 13], 1), true);

      const beforeRegions = useSupportPainterStore.getState().regions;
      assert.equal(beforeRegions.length, 2, 'R_1 and R_2 must start as 2 separate ROIs');
      const [r1, r2] = beforeRegions;
      const beforeByRoi = collectSupportIdsByRoi(modelId);
      const r1OrigIds = [...(beforeByRoi.get(r1.id) ?? [])].sort();
      const r2OrigIds = [...(beforeByRoi.get(r2.id) ?? [])].sort();
      assert.ok(r1OrigIds.length > 0 && r2OrigIds.length > 0, 'both R_1 and R_2 must have initial Instant Mode supports');

      // Bridging stroke across columns 2..4 (faces 4..9) connects R_1 and R_2
      assert.equal(paintFacesViaSession(modelId, mesh, [4, 5, 6, 7, 8, 9], 1), true);

      const mergedRegions = useSupportPainterStore.getState().regions;
      assert.equal(mergedRegions.length, 1, 'bridging stroke must merge R_1 + R_2 into single R_merged');
      const mergedId = mergedRegions[0].id;
      const mergedByRoi = collectSupportIdsByRoi(modelId);
      const mergedSupportIds = mergedByRoi.get(mergedId) ?? [];
      assert.ok(mergedSupportIds.length > 0, 'R_merged must have freshly built supports');
      assert.equal(mergedByRoi.get(r2.id)?.length ?? 0, 0, 'absorbed R_2 must have no stale supports');
      // Old R_1 supports must have been purged and replaced with fresh IDs
      const overlapWithOldR1 = mergedSupportIds.filter((id) => r1OrigIds.includes(id));
      assert.equal(overlapWithOldR1.length, 0, 'old R_1 supports must be purged and redrawn across R_merged');

      // Single undo() must revert BOTH the paint bridge AND restore R_1 + R_2 original supports!
      undo();
      const afterUndoRegions = useSupportPainterStore.getState().regions;
      assert.equal(afterUndoRegions.length, 2, 'single undo must restore R_1 and R_2 separately');
      const afterUndoByRoi = collectSupportIdsByRoi(modelId);
      assert.deepEqual([...(afterUndoByRoi.get(r1.id) ?? [])].sort(), r1OrigIds, 'R_1 original supports restored');
      assert.deepEqual([...(afterUndoByRoi.get(r2.id) ?? [])].sort(), r2OrigIds, 'R_2 original supports restored');
    } finally {
      clearModelDirtySinceBuild(modelId);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });
});
