import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory, getUndoCount, redo, undo } from '@/history/historyStore';
import { resetStore } from '@/supports/state';
import {
  clearIslandAnalysisSnapshot,
  getIslandAnalysisSnapshot,
  publishIslandAnalysisSnapshot,
  type ModelIslandAnalysisSnapshot,
} from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import {
  getOrBuildOverhangComponentIndex,
  getOrCreateOverlayTreeManager,
  promoteOverhangComponent,
  promoteUncoveredOverhangs,
  registerSupportPainterHistoryHandlers,
  resolveTargetEnforcerSlotId,
  useSupportPainterStore,
} from '../state';
import { clearModelDirtySinceBuild, isModelDirtySinceBuild } from '../viewport/viewportHoverState';

/**
 * Builds a flat grid of `cols x rows` cells, each split into 2 triangles (faces `2*(r*cols+c)` and `+1`).
 * Each cell has area `cellSize^2`, so each triangle has area `0.5 * cellSize^2`.
 */
function makeGridMesh(cols: number, rows: number, cellSize = 1, z = 5): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  const positions = new Float32Array((cols + 1) * (rows + 1) * 3);
  let p = 0;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      positions[p++] = c * cellSize;
      positions[p++] = r * cellSize;
      positions[p++] = z;
    }
  }
  const indices = new Uint32Array(cols * rows * 6);
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + 1;
      const d = (r + 1) * (cols + 1) + c;
      const e = d + 1;
      indices[idx++] = a; indices[idx++] = b; indices[idx++] = d;
      indices[idx++] = b; indices[idx++] = e; indices[idx++] = d;
    }
  }
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  const mesh = new THREE.Mesh(geom);
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeOverhangIsland(id: string, triangleIds: number[], steepFlat = false): DetectedIsland {
  return {
    id,
    source: 'overhang',
    contact: new THREE.Vector3(0, 0, 5),
    baseZ: 5,
    triangleIds,
    steepFlat,
  };
}

describe('V4-C5 Island Analysis Bridge & Overhang Patch Promotion', () => {
  let unregisterHistory: (() => void) | null = null;

  beforeEach(() => {
    clearHistory();
    resetStore();
    useSupportPainterStore.getState().resetAllPainterState();
    clearModelDirtySinceBuild('m1');
    clearIslandAnalysisSnapshot('m1');
    clearIslandAnalysisSnapshot('m2');
    unregisterHistory = registerSupportPainterHistoryHandlers();
  });

  afterEach(() => {
    unregisterHistory?.();
    unregisterHistory = null;
    clearHistory();
    resetStore();
    clearModelDirtySinceBuild('m1');
    clearIslandAnalysisSnapshot('m1');
    clearIslandAnalysisSnapshot('m2');
  });

  it('1. splits bevel-bridged overhang triangleIds into edge-connected components with O(1) lookup and WeakMap caching', () => {
    // 5 cols x 1 row = 10 faces: col 0 -> [0,1], col 1 -> [2,3] (gap), col 2 -> [4,5], col 3 -> [6,7], col 4 -> [8,9]
    const mesh = makeGridMesh(5, 1, 2, 5); // each cell = 4 mm^2
    const mergedIslands: DetectedIsland[] = [
      // Single Rust overhang region containing 2 disjoint patches: col 0 (4 mm^2) + cols 2..3 (8 mm^2)
      makeOverhangIsland('o0', [0, 1, 4, 5, 6, 7], false),
    ];

    const idx1 = getOrBuildOverhangComponentIndex(mesh.geometry, mergedIslands, mesh.matrixWorld);
    assert.equal(idx1.components.length, 2, 'disjoint patches split into 2 edge-connected components');
    // Sorted descending by areaMm2: cols 2..3 (8 mm^2) first, col 0 (4 mm^2) second
    assert.equal(Math.round(idx1.components[0].areaMm2), 8);
    assert.equal(idx1.components[0].faceIds.length, 4);
    assert.equal(Math.round(idx1.components[1].areaMm2), 4);
    assert.equal(idx1.components[1].faceIds.length, 2);
    assert.equal(idx1.components[0].sourceIslandId, 'o0');
    assert.equal(idx1.components[1].sourceIslandId, 'o0');
    assert.equal(idx1.components[0].minZ, 5);

    // O(1) faceToComponent lookup
    assert.equal(idx1.faceToComponent[4], 0);
    assert.equal(idx1.faceToComponent[7], 0);
    assert.equal(idx1.faceToComponent[0], 1);
    assert.equal(idx1.faceToComponent[1], 1);
    assert.equal(idx1.faceToComponent[2], -1, 'non-overhang gap face maps to -1');
    assert.equal(idx1.faceToComponent[8], -1);

    // WeakMap cache hit on same geometry + same islands ref + same matrixWorld
    const idxCached = getOrBuildOverhangComponentIndex(mesh.geometry, mergedIslands, mesh.matrixWorld);
    assert.strictEqual(idxCached, idx1, 'WeakMap returns cached index on identical inputs');

    // Cache invalidates when matrixWorld changes (e.g. 2x scale -> 4x area)
    mesh.scale.set(2, 2, 1);
    mesh.updateMatrixWorld(true);
    const idxScaled = getOrBuildOverhangComponentIndex(mesh.geometry, mergedIslands, mesh.matrixWorld);
    assert.notStrictEqual(idxScaled, idx1, 'cache invalidates on matrixWorld change');
    assert.equal(Math.round(idxScaled.components[0].areaMm2), 32);

    // Cache invalidates when overhangIslands reference changes
    const nextIslands = [...mergedIslands, makeOverhangIsland('o1', [8, 9], true)];
    const idxNext = getOrBuildOverhangComponentIndex(mesh.geometry, nextIslands, mesh.matrixWorld);
    assert.notStrictEqual(idxNext, idxScaled);
    assert.equal(idxNext.components.length, 3);
    assert.equal(idxNext.components.some((c) => c.steepFlat && c.sourceIslandId === 'o1'), true);
    mesh.geometry.dispose();
  });

  it('2. promoteOverhangComponent falls back from Slot 0 Blocker, consolidates adjacent promotions via CCL, and undoes/redoes atomically', () => {
    const mesh = makeGridMesh(3, 1, 2, 4); // col 0: [0,1], col 1: [2,3], col 2: [4,5]
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m1');
    store.setActiveSlotId(0); // Blocker active -> must fall back to Slot 1!

    assert.equal(resolveTargetEnforcerSlotId(0, store.slots), 1);

    const islands = [
      makeOverhangIsland('o0', [0, 1]),
      makeOverhangIsland('o1', [2, 3]),
    ];
    // Build two separate components by building separate indices or promoting patch A then adjacent patch B
    const idxA = getOrBuildOverhangComponentIndex(mesh.geometry, [islands[0]], mesh.matrixWorld);
    const idxB = getOrBuildOverhangComponentIndex(mesh.geometry, [islands[1]], mesh.matrixWorld);

    const resA = promoteOverhangComponent({ modelId: 'm1', mesh, component: idxA.components[0] });
    assert.ok(resA);
    assert.equal(resA.slotId, 1, 'Slot 0 Blocker falls back to Slot 1');
    assert.equal(resA.paintedFaces, 2);
    assert.equal(isModelDirtySinceBuild('m1'), true);
    assert.equal(useSupportPainterStore.getState().regions.length, 1);
    assert.equal(useSupportPainterStore.getState().regions[0].slotId, 1);
    assert.equal(getUndoCount(), 1);

    // Promote adjacent patch B in same slot -> Req #5 CCL auto-consolidates into 1 ROI
    const resB = promoteOverhangComponent({ modelId: 'm1', mesh, component: idxB.components[0] });
    assert.ok(resB);
    assert.equal(resB.slotId, 1);
    assert.equal(resB.paintedFaces, 2);
    const afterMerge = useSupportPainterStore.getState().regions;
    assert.equal(afterMerge.length, 1, 'adjacent promoted patches auto-consolidate into 1 ROI');
    assert.equal(afterMerge[0].faceIds.size, 4);
    assert.equal(getUndoCount(), 2);

    // Undo second promotion -> back to 2 faces on col 0
    undo();
    const afterUndo1 = useSupportPainterStore.getState().regions;
    assert.equal(afterUndo1.length, 1);
    assert.equal(afterUndo1[0].faceIds.size, 2);
    assert.equal(getOrCreateOverlayTreeManager('m1').getRegionsForFace(2).length, 0);

    // Undo first promotion -> 0 regions, 0 painted faces
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 0);
    assert.equal(getOrCreateOverlayTreeManager('m1').getFaceCount(), 0);

    // Redo both -> back to consolidated 4-face ROI
    redo();
    redo();
    assert.equal(useSupportPainterStore.getState().regions.length, 1);
    assert.equal(useSupportPainterStore.getState().regions[0].faceIds.size, 4);

    // Locking all enforcer slots returns null cleanly
    for (let id = 1; id <= 15; id++) useSupportPainterStore.getState().updateSlot(id as 1, { locked: true });
    assert.equal(resolveTargetEnforcerSlotId(0, useSupportPainterStore.getState().slots), null);
    assert.equal(promoteOverhangComponent({ modelId: 'm1', mesh, component: idxA.components[0] }), null);
    mesh.geometry.dispose();
  });

  it('3. promoteUncoveredOverhangs skips steepFlat, <0.5 mm² slivers, and >=80% covered patches, preserves manual faces, and undoes in 1 step', () => {
    // 5 rows x 3 cols -> each cell = 1x1 = 1 mm^2 (2 tris of 0.5 mm^2 each), separated by empty rows so patches are disjoint
    // Actually use 7 cols x 1 row with cellSize = 1 (each cell = 1 mm^2), plus a 0.25x0.25 sliver handled via area scale or cell count!
    // Use 4 separate patches in a 10-col grid (cellSize = 0.5 -> each cell = 0.25 mm^2, 1 tri = 0.125 mm^2):
    //   Patch 0 (cols 0..1, 4 tris = 0.50 mm^2, steepFlat=true) -> SKIPPED (steepFlat)
    //   Patch 1 (col 3, 2 tris = 0.25 mm^2, < 0.5 mm^2) -> SKIPPED (sliver)
    //   Patch 2 (cols 5..6, 4 tris = 0.50 mm^2, 4/4 = 100% painted in Slot 2) -> SKIPPED (>= 80% covered)
    //   Patch 3 (cols 8..10, 6 tris = 0.75 mm^2, 2/6 = 33% painted in Slot 2) -> PROMOTED (only 4 unpainted faces painted, manual 2 faces preserved!)
    //   Patch 4 (cols 12..13, 4 tris = 0.50 mm^2, 0% painted) -> PROMOTED (4 faces painted)
    const mesh = makeGridMesh(14, 1, 0.5, 3);
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m1');
    store.setActiveSlotId(2);

    const p0Steep = [0, 1, 2, 3];
    const p1Sliver = [6, 7];
    const p2Covered = [10, 11, 12, 13];
    const p3Partial = [16, 17, 18, 19, 20, 21];
    const p4Fresh = [24, 25, 26, 27];

    // Pre-paint manual Slot 2 ROI on all of p2Covered and 2 faces of p3Partial (faces 16, 17)
    const preIdxCovered = getOrBuildOverhangComponentIndex(mesh.geometry, [makeOverhangIsland('pre1', p2Covered)], mesh.matrixWorld);
    const preIdxManual = getOrBuildOverhangComponentIndex(mesh.geometry, [makeOverhangIsland('pre2', [16, 17])], mesh.matrixWorld);
    assert.ok(promoteOverhangComponent({ modelId: 'm1', mesh, component: preIdxCovered.components[0] }));
    assert.ok(promoteOverhangComponent({ modelId: 'm1', mesh, component: preIdxManual.components[0] }));
    const manualRegionOnP3 = useSupportPainterStore.getState().regions.find((r) => r.faceIds.has(16));
    assert.ok(manualRegionOnP3, 'manual Slot 2 ROI exists on faces 16, 17');
    assert.equal(manualRegionOnP3.slotId, 2);

    // Switch active slot to Slot 1 for bulk promotion so we can assert manual Slot 2 faces 16, 17 are untouched!
    store.setActiveSlotId(1);
    const undoBeforeBulk = getUndoCount();

    const fullIslands = [
      makeOverhangIsland('o-steep', p0Steep, true),
      makeOverhangIsland('o-sliver', p1Sliver, false),
      makeOverhangIsland('o-covered', p2Covered, false),
      makeOverhangIsland('o-partial', p3Partial, false),
      makeOverhangIsland('o-fresh', p4Fresh, false),
    ];
    const index = getOrBuildOverhangComponentIndex(mesh.geometry, fullIslands, mesh.matrixWorld);
    assert.equal(index.components.length, 5);

    const res = promoteUncoveredOverhangs({ modelId: 'm1', mesh, index });
    assert.equal(res.slotId, 1);
    assert.equal(res.promotedComponents, 2, 'only o-partial and o-fresh qualify');
    assert.equal(res.paintedFaces, 8, '4 unpainted faces on o-partial + 4 faces on o-fresh');
    assert.equal(getUndoCount(), undoBeforeBulk + 1, 'ONE compound undo entry for bulk promotion');

    const tree = getOrCreateOverlayTreeManager('m1');
    // Steep and sliver stay unpainted
    assert.equal(tree.getRegionsForFace(0).length, 0);
    assert.equal(tree.getRegionsForFace(6).length, 0);
    // Manual Slot 2 faces (16, 17) are NOT overwritten by Slot 1
    assert.deepEqual(tree.getRegionsForFace(16), [manualRegionOnP3.id]);
    assert.deepEqual(tree.getRegionsForFace(17), [manualRegionOnP3.id]);
    // Unpainted faces on p3 (18..21) and p4 (24..27) are now painted in Slot 1
    const slot1RegionIds = new Set(useSupportPainterStore.getState().regions.filter((r) => r.slotId === 1).map((r) => r.id));
    assert.equal(slot1RegionIds.size, 2);
    assert.equal(slot1RegionIds.has(tree.getRegionsForFace(18)[0]), true);
    assert.equal(slot1RegionIds.has(tree.getRegionsForFace(24)[0]), true);

    // 1 atomic undo reverts all 8 bulk-promoted faces while keeping manual Slot 2 ROIs intact
    undo();
    assert.equal(tree.getRegionsForFace(18).length, 0);
    assert.equal(tree.getRegionsForFace(24).length, 0);
    assert.deepEqual(tree.getRegionsForFace(16), [manualRegionOnP3.id]);
    assert.equal(useSupportPainterStore.getState().regions.filter((r) => r.slotId === 1).length, 0);
    mesh.geometry.dispose();
  });

  it('4. islandAnalysisBridgeStore publish / read / clear lifecycle works with zero support-painter imports', () => {
    assert.equal(getIslandAnalysisSnapshot('m1'), null);
    assert.equal(getIslandAnalysisSnapshot(null), null);

    const noop = () => {};
    const snap1: ModelIslandAnalysisSnapshot = {
      modelId: 'm1',
      hasScanned: true,
      scanning: false,
      minimaIslands: [],
      voxelIslands: [],
      overhangIslands: [makeOverhangIsland('o0', [0, 1])],
      orderedIslands: [],
      tableStats: {
        voxelTotal: 0, voxelUnsupported: 0, geomTotal: 0, geomUnsupported: 0,
        coincidentTotal: 0, coincidentUnsupported: 0, allTotal: 0, allUnsupported: 0,
        overhangTotal: 1, overhangUnsupported: 1,
      },
      showVoxelOnly: true,
      showMinimaOnly: true,
      showIntersection: true,
      showOverhangs: false,
      setShowVoxelOnly: noop,
      setShowMinimaOnly: noop,
      setShowIntersection: noop,
      setShowOverhangs: noop,
      onRunScan: noop,
      selectNext: noop,
      selectPrev: noop,
      setSelectedMarkerId: noop,
    };

    publishIslandAnalysisSnapshot(snap1);
    assert.strictEqual(getIslandAnalysisSnapshot('m1'), snap1);
    assert.equal(getIslandAnalysisSnapshot('m2'), null);

    const updated: ModelIslandAnalysisSnapshot = { ...snap1, showOverhangs: true };
    publishIslandAnalysisSnapshot(updated);
    assert.equal(getIslandAnalysisSnapshot('m1')?.showOverhangs, true);

    clearIslandAnalysisSnapshot('m1');
    assert.equal(getIslandAnalysisSnapshot('m1'), null);

    // Zero support-painter imports in islandAnalysisBridgeStore.ts
    const bridgeSrc = readFileSync(
      path.resolve('src/volumeAnalysis/Islands/islandAnalysisBridgeStore.ts'),
      'utf8',
    );
    assert.equal(bridgeSrc.includes('support-painter'), false, 'islandAnalysisBridgeStore must have ZERO support-painter imports');
  });
});
