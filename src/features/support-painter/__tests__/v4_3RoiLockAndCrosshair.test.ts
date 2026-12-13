import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory, undo } from '@/history/historyStore';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { addRoot, addSupportEntity, getSnapshot, resetStore } from '@/supports/state';
import type { Roots, Trunk } from '@/supports/types';
import { buildClientAdjacencyMap } from '../brushes/meshAdjacency';
import { buildSupportsFromPainter } from '../builder';
import { getTriangleCount, getTriangleVertices } from '../core/geometryUtils';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_COLOR_SLOTS, type ColorSlotIndex, type IsolationState, type PaintRegion } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import { runSubTriangleCCL } from '../state/subTriangleCcl';
import { makeTransientStrokeId, reconcilePaintTopology } from '../state/topologyReconciler';
import { registerSupportPainterHistoryHandlers } from '../state/useSupportPainterHistoryHandlers';
import {
  createOverlayBufferArena,
  disposeOverlayBufferArena,
  syncOverlayBufferArena,
  unpackStyleFlags,
} from '../viewport/overlayBufferArena';

const NO_ISOLATION: IsolationState = { isIsolated: false, isolatedRegionId: null, isInverted: false };

function makeRegion(
  id: string,
  modelId: string,
  slotId: ColorSlotIndex,
  faces: number[],
  extra?: Partial<PaintRegion>,
): PaintRegion {
  return {
    id,
    modelId,
    name: id,
    slotId,
    visible: true,
    locked: false,
    faceIds: new Set(faces),
    subTriangleCount: faces.length,
    surfaceAreaMm2: faces.length * 8,
    createdAt: Date.now(),
    ...extra,
  };
}

function seedTrunkSupport(id: string, modelId: string, roiId: string): void {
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
    segments: [{
      id: `seg-${id}`,
      diameter: 1.0,
      bottomJoint: { id: `j0-${id}`, pos: { x: 0, y: 0, z: 0 }, diameter: 1.0 },
      topJoint: { id: `j1-${id}`, pos: { x: 0, y: 0, z: 10 }, diameter: 1.0 },
    }],
  };
  addRoot(root);
  addSupportEntity('trunk', trunk);
}

function makePlaneMesh(cols = 2, rows = 2, size = 8): THREE.Mesh {
  const geom = new THREE.PlaneGeometry(size, size, cols, rows);
  geom.translate(size / 2, size / 2, 0);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeBoxMesh(modelId: string): THREE.Mesh {
  initializeBVH();
  const geom = new THREE.BoxGeometry(14, 14, 4, 2, 2, 1);
  geom.translate(0, 0, 14);
  geom.computeVertexNormals();
  accelerateGeometry(geom);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.userData = { modelId };
  mesh.updateMatrixWorld(true);
  return mesh;
}

function findDownwardFaces(geometry: THREE.BufferGeometry): number[] {
  const count = getTriangleCount(geometry);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), n = new THREE.Vector3();
  const faces: number[] = [];
  for (let fi = 0; fi < count; fi++) {
    if (!getTriangleVertices(geometry, fi, a, b, c)) continue;
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    n.crossVectors(e1, e2);
    if (n.lengthSq() > 1e-12 && n.normalize().z <= -0.5) faces.push(fi);
  }
  return faces;
}

describe('V4.3-C3: ROI Lock Protection & Failed Candidate Crosshair Removal', () => {
  let unregisterHistory: () => void = () => {};

  beforeEach(() => {
    clearHistory();
    resetStore();
    clearAllSDFCaches();
    setSettings(createDefaultSettings());
    useSupportPainterStore.getState().resetAllPainterState();
    unregisterHistory = registerSupportPainterHistoryHandlers();
  });

  afterEach(() => {
    unregisterHistory();
    clearHistory();
    resetStore();
    clearAllSDFCaches();
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('toggles lock via setRegionsLocked and blocks updateRegion, assignRegionsStack, delete, clearSlot, and clearAll with 1-step Undo', () => {
    const modelId = 'm-lock-store';
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const tree = store.getOrCreateOverlayTreeManager(modelId);

    const r1 = makeRegion('roi-1', modelId, 1, [0, 1]);
    const r2 = makeRegion('roi-2', modelId, 1, [2, 3]);
    const r3 = makeRegion('roi-3', modelId, 2, [4, 5]);
    store.addRegion(r1);
    store.addRegion(r2);
    store.addRegion(r3);
    tree.paintMacroFacesBatch([0, 1], 'roi-1');
    tree.paintMacroFacesBatch([2, 3], 'roi-2');
    tree.paintMacroFacesBatch([4, 5], 'roi-3');
    seedTrunkSupport('trunk-1', modelId, 'roi-1');
    seedTrunkSupport('trunk-2', modelId, 'roi-2');
    seedTrunkSupport('trunk-3', modelId, 'roi-3');

    // Multi-select lock toggle
    store.setRegionsLocked(['roi-1', 'roi-3'], true);
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-1')?.locked, true);
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-2')?.locked, false);
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-3')?.locked, true);

    // Unlock single ROI
    store.setRegionsLocked(['roi-3'], false);
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-3')?.locked, false);

    // Guarded updateRegion: blocks name, slotId, stackOverride, faceIds while locked; allows visible
    store.updateRegion('roi-1', { name: 'Hacked', slotId: 3, faceIds: new Set([99]) });
    const afterBlocked = useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-1')!;
    assert.equal(afterBlocked.name, 'roi-1');
    assert.equal(afterBlocked.slotId, 1);
    assert.deepEqual(Array.from(afterBlocked.faceIds), [0, 1]);

    store.updateRegion('roi-1', { visible: false });
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-1')?.visible, false);
    store.updateRegion('roi-1', { visible: true });

    // Guarded assignRegionsStack: skips locked roi-1, updates unlocked roi-2
    store.assignRegionsStack(['roi-1', 'roi-2'], 'preset:detail');
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-1')?.slotId, 1);
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-2')?.slotId, 3);

    // Reassign roi-2 back to slot 1 to test clearSlotPaintWithSupports
    store.assignRegionsStack(['roi-2'], 'slot:1');
    store.clearSlotPaintWithSupports(1);
    assert.deepEqual(
      useSupportPainterStore.getState().regions.map((r) => r.id),
      ['roi-1', 'roi-3'],
      'clearSlotPaintWithSupports must preserve locked roi-1 in slot 1',
    );
    assert.ok(getSnapshot().trunks['trunk-1']);
    assert.equal(getSnapshot().trunks['trunk-2'], undefined);
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.ok(getSnapshot().trunks['trunk-2']);

    // Guarded removeRegionsWithSupports: single locked is no-op; mixed deletes only unlocked
    store.removeRegionsWithSupports(['roi-1']);
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.ok(getSnapshot().trunks['trunk-1']);

    store.removeRegionsWithSupports(['roi-1', 'roi-2']);
    assert.deepEqual(useSupportPainterStore.getState().regions.map((r) => r.id), ['roi-1', 'roi-3']);
    assert.ok(getSnapshot().trunks['trunk-1']);
    assert.equal(getSnapshot().trunks['trunk-2'], undefined);
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.ok(getSnapshot().trunks['trunk-2']);

    // Guarded clearAllPaintWithSupports: preserves locked roi-1 + its tree faces + its supports, and 1-step Undo restores unlocked ROIs
    store.clearAllPaintWithSupports();
    assert.deepEqual(useSupportPainterStore.getState().regions.map((r) => r.id), ['roi-1']);
    assert.deepEqual(tree.getRegionsForFace(0), ['roi-1']);
    assert.deepEqual(tree.getRegionsForFace(2), []);
    assert.ok(getSnapshot().trunks['trunk-1']);
    assert.equal(getSnapshot().trunks['trunk-2'], undefined);
    assert.equal(getSnapshot().trunks['trunk-3'], undefined);

    // Calling clearAllPaintWithSupports when ONLY locked ROIs remain is a no-op
    store.clearAllPaintWithSupports();
    assert.deepEqual(useSupportPainterStore.getState().regions.map((r) => r.id), ['roi-1']);

    // Single undo() restores unlocked roi-2 & roi-3 + their supports cleanly
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.deepEqual(tree.getRegionsForFace(2), ['roi-2']);
    assert.deepEqual(tree.getRegionsForFace(4), ['roi-3']);
    assert.ok(getSnapshot().trunks['trunk-1']);
    assert.ok(getSnapshot().trunks['trunk-2']);
    assert.ok(getSnapshot().trunks['trunk-3']);
  });

  it('prevents same-color paint merging, erase removal, CCL union, and Blocker-proximity rebuild on locked ROIs', () => {
    const mesh = makePlaneMesh(2, 1, 8); // 4 triangles: [0,1] on left quad, [2,3] on right quad (adjacent across shared edge)
    const adj = buildClientAdjacencyMap(mesh.geometry);
    const tree = new OverlayTreeManager();
    tree.setTriangleCount(getTriangleCount(mesh.geometry));

    // Paint face 0 as locked roi-locked (slot 1)
    tree.paintMacroFace(0, 'roi-locked');
    const lockedReg = makeRegion('roi-locked', 'm1', 1, [0], {
      locked: true,
      worldCenter: [2, 4, 0],
      boundingRadiusMm: 4,
    });

    // Find an adjacent face sharing an edge with face 0
    const adjFace = adj.faceToFaces[0][0];
    assert.ok(adjFace !== undefined && adjFace !== 0);

    // 1. Direct CCL guard: even if targetRegionIds includes both locked & unlocked IDs, locked leaves NEVER union with other IDs
    tree.paintMacroFace(adjFace, 'roi-unlocked');
    const ccl = runSubTriangleCCL(
      new Set([0, adjFace]),
      new Set(['roi-locked', 'roi-unlocked']),
      tree,
      adj,
      mesh.geometry,
      new Set(['roi-locked']),
    );
    assert.equal(ccl.components.length, 2, 'CCL must keep locked ROI disconnected from adjacent same-color ROI');

    // 2. Same-color paint stroke adjacent to locked ROI creates a separate new ROI even if caller passes empty lockedRegionIds
    tree.clearFace(adjFace);
    const strokeId = makeTransientStrokeId(1);
    tree.paintMacroFace(adjFace, strokeId, new Set(['roi-locked']));
    const res = reconcilePaintTopology({
      modelId: 'm1',
      mesh,
      treeManager: tree,
      adjacencyMap: adj,
      touchedFaces: new Set([adjFace]),
      strokeRegionId: strokeId,
      strokeSlotId: 1,
      mode: 'paint',
      newSeamLock: false,
      regions: [lockedReg],
      slots: DEFAULT_COLOR_SLOTS,
      lockedRegionIds: new Set(), // intentionally empty to prove effectiveLockedIds unions regions.filter(r => r.locked)
      activeRegionId: 'roi-locked',
    });
    assert.equal(res.nextRegions.length, 2, 'Same-color paint next to locked ROI must create a separate ROI');
    assert.equal(res.mergedCount, 0);
    const survivorLocked = res.nextRegions.find((r) => r.id === 'roi-locked')!;
    assert.deepEqual(Array.from(survivorLocked.faceIds), [0]);
    const createdUnlocked = res.nextRegions.find((r) => r.id !== 'roi-locked')!;
    assert.equal(createdUnlocked.slotId, 1);
    assert.deepEqual(Array.from(createdUnlocked.faceIds), [adjFace]);

    // 3. Erase brush does NOT remove leaves belonging to a locked ROI
    tree.paintMacroFacesBatch([0, adjFace], 'erase', new Set(['roi-locked']));
    assert.deepEqual(tree.getRegionsForFace(0), ['roi-locked'], 'Erase must leave locked ROI face intact');
    assert.deepEqual(tree.getRegionsForFace(adjFace), [], 'Erase must remove unlocked face');

    // 4. Painting a Blocker adjacent to a locked ROI does NOT include the locked ROI in affectedRegionIds
    const blockerStrokeId = makeTransientStrokeId(0);
    tree.paintMacroFace(adjFace, blockerStrokeId, new Set(['roi-locked']));
    const blkRes = reconcilePaintTopology({
      modelId: 'm1',
      mesh,
      treeManager: tree,
      adjacencyMap: adj,
      touchedFaces: new Set([adjFace]),
      strokeRegionId: blockerStrokeId,
      strokeSlotId: 0,
      mode: 'paint',
      newSeamLock: false,
      regions: [survivorLocked],
      slots: DEFAULT_COLOR_SLOTS,
      lockedRegionIds: new Set(['roi-locked']),
      activeRegionId: 'roi-locked',
    });
    assert.equal(blkRes.affectedRegionIds.includes('roi-locked'), false, 'Blocker proximity scan must skip locked ROIs');

    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('emits a 3D seam boundary edge in overlayBufferArena between a locked ROI and an adjacent unlocked same-color ROI', () => {
    const geom = new THREE.PlaneGeometry(8, 8, 1, 1); // 2 adjacent triangles (face 0 & face 1 sharing diagonal edge)
    const adj = buildClientAdjacencyMap(geom);
    const tree = new OverlayTreeManager();
    tree.setTriangleCount(2);
    tree.paintMacroFace(0, 'roi-a');
    tree.paintMacroFace(1, 'roi-b');

    const arena = createOverlayBufferArena(32);
    try {
      // Unlocked same-color -> shared diagonal edge has flag 0 (only 2 outer edges lit per triangle)
      const unlockedRegions = [
        makeRegion('roi-a', 'm1', 1, [0], { locked: false }),
        makeRegion('roi-b', 'm1', 1, [1], { locked: false }),
      ];
      syncOverlayBufferArena({
        arena,
        baseGeometry: geom,
        treeManager: tree,
        regions: unlockedRegions,
        slots: DEFAULT_COLOR_SLOTS,
        activeRegionId: null,
        isPainterActive: true,
        isolation: NO_ISOLATION,
        adjacencyMap: adj,
        forceFullRebuild: true,
      });
      const sArr = arena.styleAttr.array as Uint8Array;
      const slice0 = arena.faceSlices.get(0)!;
      const f0Unlocked = unpackStyleFlags(sArr[slice0.offset * 4 + 3]);
      const litEdgesUnlocked = f0Unlocked.e0 + f0Unlocked.e1 + f0Unlocked.e2;
      assert.equal(litEdgesUnlocked, 2, 'Unlocked same-color neighbors must NOT emit seam on shared edge');

      // Lock roi-a -> shared diagonal edge now gets seam boundary (all 3 edges lit on face 0!)
      const lockedRegions = [
        makeRegion('roi-a', 'm1', 1, [0], { locked: true }),
        makeRegion('roi-b', 'm1', 1, [1], { locked: false }),
      ];
      syncOverlayBufferArena({
        arena,
        baseGeometry: geom,
        treeManager: tree,
        regions: lockedRegions,
        slots: DEFAULT_COLOR_SLOTS,
        activeRegionId: null,
        isPainterActive: true,
        isolation: NO_ISOLATION,
        adjacencyMap: adj,
        forceFullRebuild: true,
      });
      const slice0Locked = arena.faceSlices.get(0)!;
      const f0Locked = unpackStyleFlags((arena.styleAttr.array as Uint8Array)[slice0Locked.offset * 4 + 3]);
      const litEdgesLocked = f0Locked.e0 + f0Locked.e1 + f0Locked.e2;
      assert.equal(litEdgesLocked, 3, 'Locked ROI adjacent to unlocked same-color ROI must emit 3D seam on shared edge');
    } finally {
      disposeOverlayBufferArena(arena);
      geom.dispose();
    }
  });

  it('preserves built supports on locked ROIs during buildSupportsFromPainter while rebuilding unlocked ROIs', () => {
    const modelId = 'm-lock-build';
    const mesh = makeBoxMesh(modelId);
    const downFaces = findDownwardFaces(mesh.geometry);
    assert.ok(downFaces.length >= 4);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const tree = store.getOrCreateOverlayTreeManager(modelId);
    const half = Math.floor(downFaces.length / 2);
    const lockedFaces = downFaces.slice(0, half);
    const unlockedFaces = downFaces.slice(half);

    store.addRegion(makeRegion('roi-locked-sup', modelId, 1, lockedFaces));
    store.addRegion(makeRegion('roi-unlocked-sup', modelId, 2, unlockedFaces));
    tree.paintMacroFacesBatch(lockedFaces, 'roi-locked-sup');
    tree.paintMacroFacesBatch(unlockedFaces, 'roi-unlocked-sup');

    // First build generates supports for both ROIs
    const first = buildSupportsFromPainter(modelId, mesh, { seed: 42 });
    assert.ok(first.placedCount > 0);
    const beforeLockedTrunkIds = Object.values(getSnapshot().trunks)
      .filter((t) => t.roiId === 'roi-locked-sup')
      .map((t) => t.id)
      .sort();
    const beforeUnlockedTrunkIds = Object.values(getSnapshot().trunks)
      .filter((t) => t.roiId === 'roi-unlocked-sup')
      .map((t) => t.id)
      .sort();
    assert.ok(beforeLockedTrunkIds.length > 0, 'Initial build must place supports on roi-locked-sup');
    assert.ok(beforeUnlockedTrunkIds.length > 0, 'Initial build must place supports on roi-unlocked-sup');

    // Lock roi-locked-sup, then run full buildSupportsFromPainter again
    store.setRegionsLocked(['roi-locked-sup'], true);
    buildSupportsFromPainter(modelId, mesh, { seed: 99 });

    const afterLockedTrunkIds = Object.values(getSnapshot().trunks)
      .filter((t) => t.roiId === 'roi-locked-sup')
      .map((t) => t.id)
      .sort();
    const afterUnlockedTrunkIds = Object.values(getSnapshot().trunks)
      .filter((t) => t.roiId === 'roi-unlocked-sup')
      .map((t) => t.id)
      .sort();

    assert.deepEqual(afterLockedTrunkIds, beforeLockedTrunkIds, 'Locked ROI supports must NOT be purged or regenerated');
    assert.ok(afterUnlockedTrunkIds.length > 0, 'Unlocked ROI must still rebuild supports');
    assert.notDeepEqual(afterUnlockedTrunkIds, beforeUnlockedTrunkIds, 'Unlocked ROI supports must be freshly rebuilt');

    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('removes ActiveFailureCrosshair and PulsingFailureRing from CandidateStagingOverlay while retaining failedRef red dots', () => {
    const filePath = path.resolve(
      process.cwd(),
      'src/features/support-painter/viewport/CandidateStagingOverlay.tsx',
    );
    const source = fs.readFileSync(filePath, 'utf8');
    assert.equal(source.includes('ActiveFailureCrosshair'), false);
    assert.equal(source.includes('PulsingFailureRing'), false);
    assert.equal(source.includes('updatePulsingRing'), false);
    assert.ok(source.includes('ref={failedRef}'), 'failedRef instancedMesh must remain intact');
    assert.ok(source.includes('#EF4444'), 'Red dot failed candidate material must remain intact');
    assert.ok(source.includes('failed: 0.275'), 'failedGeom 0.275mm radius must remain intact');
  });
});
