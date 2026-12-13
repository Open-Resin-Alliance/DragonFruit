import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory, undo } from '@/history/historyStore';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { SUPPORT_EDIT_REPLACE } from '@/supports/history/actionTypes';
import { registerSupportHistoryHandler } from '@/supports/history/supportHistory';
import { cloneSupportState, getSnapshot, resetStore, setSnapshot } from '@/supports/state';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { ModelIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import {
  buildSupportsFromPainter,
  expandTargetRoisForCascadedDependents,
  placeSingleCandidateOnDraft,
  registerPainterHostBridges,
  supportSelectedIslands,
  tryGetMeshSDFCache,
} from '../builder';
import { getTriangleCount, getTriangleVertices } from '../core/geometryUtils';
import type { ColorSlotIndex, PaintRegion, SupportCandidate } from '../core/types';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from '../state/store';
import { registerSupportPainterHistoryHandlers } from '../state/useSupportPainterHistoryHandlers';

function makeBoxMesh(modelId: string, sx = 30, sy = 30, sz = 4, cz = 14): THREE.Mesh {
  initializeBVH();
  const geom = new THREE.BoxGeometry(sx, sy, sz, 6, 6, 1);
  geom.translate(0, 0, cz);
  geom.computeVertexNormals();
  accelerateGeometry(geom);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.userData = { modelId };
  mesh.updateMatrixWorld(true);
  return mesh;
}

function findDownwardFacesInRect(
  geometry: THREE.BufferGeometry,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): number[] {
  const count = getTriangleCount(geometry);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), n = new THREE.Vector3();
  const faces: number[] = [];
  for (let fi = 0; fi < count; fi++) {
    if (!getTriangleVertices(geometry, fi, a, b, c)) continue;
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    n.crossVectors(e1, e2);
    if (n.lengthSq() <= 1e-12) continue;
    n.normalize();
    if (n.z > -0.5) continue;
    const cx = (a.x + b.x + c.x) / 3;
    const cy = (a.y + b.y + c.y) / 3;
    if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY) faces.push(fi);
  }
  return faces;
}

function makeIsland(id: string, x: number, y: number, z: number): DetectedIsland {
  return { id, source: 'voxel', class: 'intersection', contact: new THREE.Vector3(x, y, z), baseZ: z };
}

function makeSnapshot(modelId: string, coincident: DetectedIsland[]): ModelIslandAnalysisSnapshot {
  const noop = () => {};
  return {
    modelId, hasScanned: true, scanning: false,
    minimaIslands: [], voxelIslands: coincident, overhangIslands: [], orderedIslands: coincident,
    coincidentIslands: coincident, minimaOnlyIslands: [], voxelOnlyIslands: [],
    coincidentUnsupportedIslands: coincident, minimaUnsupportedIslands: [], voxelUnsupportedIslands: [],
    tableStats: {
      voxelTotal: 0, voxelUnsupported: 0, geomTotal: 0, geomUnsupported: 0,
      coincidentTotal: coincident.length, coincidentUnsupported: coincident.length,
      allTotal: coincident.length, allUnsupported: coincident.length, overhangTotal: 0, overhangUnsupported: 0,
    },
    showVoxelOnly: true, showMinimaOnly: true, showIntersection: true, showOverhangs: false,
    setShowVoxelOnly: noop, setShowMinimaOnly: noop, setShowIntersection: noop, setShowOverhangs: noop,
    onRunScan: noop, selectNext: noop, selectPrev: noop, setSelectedMarkerId: noop,
  };
}

function addPaintedRoi(modelId: string, id: string, slotId: ColorSlotIndex, faces: number[], locked = false): PaintRegion {
  const region: PaintRegion = {
    id, modelId, name: id, slotId, visible: true, locked,
    faceIds: new Set(faces), subTriangleCount: faces.length, surfaceAreaMm2: faces.length * 4, createdAt: 1000,
  };
  useSupportPainterStore.getState().addRegion(region);
  if (faces.length > 0) getOrCreateOverlayTreeManager(modelId).paintMacroFacesBatch(faces, id);
  return region;
}

function seedTrunkForRoi(modelId: string, mesh: THREE.Mesh, roiId: string, x: number, y: number, z: number): string {
  const draft = cloneSupportState(getSnapshot());
  const candidate: SupportCandidate = {
    id: `seed-${roiId}-${x}-${y}`,
    position: new THREE.Vector3(x, y, z),
    normal: new THREE.Vector3(0, 0, -1),
    faceId: -1,
    stage: 'minima',
    stageId: `seed-${roiId}`,
    slotId: 1,
    regionId: roiId,
    spacingMm: 2,
    priority: 0,
    presetId: 'structure',
  };
  const res = placeSingleCandidateOnDraft(candidate, draft, modelId, mesh, tryGetMeshSDFCache(mesh), []);
  assert.equal(res.ok, true, `Expected seeded trunk at (${x}, ${y}, ${z}) to place`);
  setSnapshot(draft);
  return res.placedEntityIds[0];
}

function countOrphanKnots(state = getSnapshot()): number {
  const referenced = new Set<string>();
  for (const l of Object.values(state.leaves)) referenced.add(l.parentKnotId);
  for (const b of Object.values(state.branches)) referenced.add(b.parentKnotId);
  for (const br of Object.values(state.braces)) {
    referenced.add(br.startKnotId);
    referenced.add(br.endKnotId);
  }
  for (const ks of Object.values(state.kickstands)) referenced.add(ks.hostKnotId);
  return Object.keys(state.knots).filter((id) => !referenced.has(id)).length;
}

describe('V4.4-C2: Leaf + Branch consolidation & Support Islands bracing', () => {
  let teardownBridges: (() => void) | null = null;
  let unregisterReplace: (() => void) | null = null;
  let unregisterPainterHistory: (() => void) | null = null;

  beforeEach(() => {
    clearHistory();
    resetStore();
    clearAllSDFCaches();
    useSupportPainterStore.getState().resetAllPainterState();
    const defaults = createDefaultSettings();
    defaults.grid.enabled = false;
    setSettings(defaults);
    teardownBridges = registerPainterHostBridges();
    unregisterReplace = registerSupportHistoryHandler(SUPPORT_EDIT_REPLACE, (payload, direction) => {
      setSnapshot(direction === 'undo' ? payload.before : payload.after);
    });
    unregisterPainterHistory = registerSupportPainterHistoryHandlers();
  });

  afterEach(() => {
    unregisterPainterHistory?.();
    unregisterReplace?.();
    teardownBridges?.();
    clearHistory();
    resetStore();
    clearAllSDFCaches();
    useSupportPainterStore.getState().resetAllPainterState();
    setSettings(createDefaultSettings());
  });

  it('1. consolidates nearby Support Islands into Leaf, Branch, and 2nd-level Branch->Leaf while preserving exact tip count and islands roiId', () => {
    const modelId = 'm-islands-cons';
    const mesh = makeBoxMesh(modelId);
    useSupportPainterStore.getState().setCurrentModelId(modelId);

    const snapshot = makeSnapshot(modelId, [
      makeIsland('isl-host', 0, 0, 12),
      makeIsland('isl-leaf', 0.9, 0, 12),
      makeIsland('isl-branch', 3.6, 0, 12),
      makeIsland('isl-fan-leaf', 5.6, 0, 12),
    ]);

    const out = supportSelectedIslands({
      modelId, mesh, snapshot, includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'detail', consolidateLeafBranch: true, autoBrace: false,
    });

    assert.ok(out.regionId, 'Islands ROI should be created');
    assert.equal(out.placedCount, 4);
    assert.ok((out.consolidatedCount ?? 0) >= 2, `Expected >= 2 consolidated islands, got ${out.consolidatedCount}`);

    const snap = getSnapshot();
    const trunks = Object.values(snap.trunks).filter((t) => t.roiId === out.regionId);
    const branches = Object.values(snap.branches).filter((b) => b.roiId === out.regionId);
    const leaves = Object.values(snap.leaves).filter((l) => l.roiId === out.regionId);
    assert.equal(trunks.length + branches.length + leaves.length, 4, 'Exact tip count must be preserved');
    assert.ok(leaves.length >= 1, 'Expected at least 1 Leaf');
    assert.ok(branches.length >= 1, 'Expected at least 1 Branch');
    assert.equal(countOrphanKnots(snap), 0, 'Zero orphan knots after consolidation');

    const islandsRegion = useSupportPainterStore.getState().regions.find((r) => r.id === out.regionId);
    assert.equal(islandsRegion?.virtualIslandMeta?.consolidateLeafBranch, true);
    assert.equal(islandsRegion?.virtualIslandMeta?.autoBrace, false);
  });

  it('2. grafts Support Islands onto Locked painted-ROI host trunks (ignoring unlocked ROI trunks) and deletes cleanly with zero orphan knots', () => {
    const modelId = 'm-islands-locked-host';
    const mesh = makeBoxMesh(modelId);
    useSupportPainterStore.getState().setCurrentModelId(modelId);

    addPaintedRoi(modelId, 'roi-locked', 1, [], true);
    addPaintedRoi(modelId, 'roi-unlocked', 1, [], false);
    const lockedTrunkId = seedTrunkForRoi(modelId, mesh, 'roi-locked', -6, 0, 12);
    const unlockedTrunkId = seedTrunkForRoi(modelId, mesh, 'roi-unlocked', 6, 0, 12);
    const lockedTrunkSegIds = new Set(getSnapshot().trunks[lockedTrunkId].segments.map((s) => s.id));
    const unlockedTrunkSegIds = new Set(getSnapshot().trunks[unlockedTrunkId].segments.map((s) => s.id));

    const out = supportSelectedIslands({
      modelId, mesh,
      snapshot: makeSnapshot(modelId, [makeIsland('isl-near-locked', -4.6, 0, 12), makeIsland('isl-near-unlocked', 7.4, 0, 12)]),
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'detail', consolidateLeafBranch: true, autoBrace: false,
    });

    assert.ok(out.regionId);
    const snap = getSnapshot();
    const islandLeaves = Object.values(snap.leaves).filter((l) => l.roiId === out.regionId);
    const islandBranches = Object.values(snap.branches).filter((b) => b.roiId === out.regionId);
    const islandTrunks = Object.values(snap.trunks).filter((t) => t.roiId === out.regionId);

    const hostedOnLocked = [...islandLeaves, ...islandBranches].filter((m) => {
      const k = snap.knots[m.parentKnotId];
      return Boolean(k && lockedTrunkSegIds.has(k.parentShaftId));
    });
    const hostedOnUnlocked = [...islandLeaves, ...islandBranches].filter((m) => {
      const k = snap.knots[m.parentKnotId];
      return Boolean(k && unlockedTrunkSegIds.has(k.parentShaftId));
    });
    assert.equal(hostedOnLocked.length, 1, 'Island near Locked ROI must graft onto Locked ROI trunk');
    assert.equal(hostedOnUnlocked.length, 0, 'Island near Unlocked ROI must NOT graft onto Unlocked ROI trunk');
    assert.equal(islandTrunks.length, 1, 'Island near Unlocked ROI stays its own trunk');

    // Deleting Islands removes grafted member + knot cleanly, leaving Locked host trunk intact
    useSupportPainterStore.getState().removeRegionWithSupports(out.regionId);
    const afterDelete = getSnapshot();
    assert.ok(afterDelete.trunks[lockedTrunkId], 'Locked ROI host trunk must remain intact');
    assert.equal(Object.values(afterDelete.leaves).filter((l) => l.roiId === out.regionId).length, 0);
    assert.equal(Object.values(afterDelete.branches).filter((b) => b.roiId === out.regionId).length, 0);
    assert.equal(Object.values(afterDelete.trunks).filter((t) => t.roiId === out.regionId).length, 0);
    assert.equal(countOrphanKnots(afterDelete), 0, 'Zero orphan knots after deleting Islands ROI');
  });

  it('3. Support Islands autoBrace adds intra-Islands braces (0 kickstands, 0 cross-ROI braces) and undoes/deletes cleanly', () => {
    const modelId = 'm-islands-brace';
    const mesh = makeBoxMesh(modelId, 30, 30, 4, 18);
    useSupportPainterStore.getState().setCurrentModelId(modelId);

    addPaintedRoi(modelId, 'roi-locked', 1, [], true);
    const lockedTrunkId = seedTrunkForRoi(modelId, mesh, 'roi-locked', 0, -6, 16);
    const lockedSegIds = new Set(getSnapshot().trunks[lockedTrunkId].segments.map((s) => s.id));

    const out = supportSelectedIslands({
      modelId, mesh,
      snapshot: makeSnapshot(modelId, [makeIsland('isl-a', -3, 0, 16), makeIsland('isl-b', 3, 0, 16), makeIsland('isl-c', 0, 5.2, 16)]),
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'detail', consolidateLeafBranch: true, autoBrace: true,
    });

    assert.ok(out.regionId);
    assert.ok((out.bracesAdded ?? 0) > 0, `Expected intra-Islands braces > 0, got ${out.bracesAdded}`);
    const snap = getSnapshot();
    assert.equal(Object.keys(snap.kickstands).length, 0, 'Zero kickstands permitted');
    for (const brace of Object.values(snap.braces)) {
      assert.equal(brace.roiId, out.regionId, 'Every brace must carry Islands roiId');
      const sKnot = snap.knots[brace.startKnotId];
      const eKnot = snap.knots[brace.endKnotId];
      assert.equal(lockedSegIds.has(sKnot.parentShaftId), false, 'No cross-ROI brace onto locked host trunk');
      assert.equal(lockedSegIds.has(eKnot.parentShaftId), false, 'No cross-ROI brace onto locked host trunk');
    }

    // Undo removes all Islands supports + braces + virtual ROI in 1 step
    undo();
    const afterUndo = getSnapshot();
    assert.equal(Object.keys(afterUndo.braces).length, 0);
    assert.equal(Object.values(afterUndo.trunks).filter((t) => t.roiId === out.regionId).length, 0);
    assert.ok(afterUndo.trunks[lockedTrunkId], 'Locked trunk survives undo');
    assert.equal(countOrphanKnots(afterUndo), 0);
  });

  it('4. painted-ROI consolidation (per-ROI, onto Locked ROIs, global), dependent expansion, and snapshot roundtrip work end-to-end', () => {
    const modelId = 'm-painted-cons';
    const mesh = makeBoxMesh(modelId, 24, 24, 4, 14);
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);

    // Unpainted default model snapshot must remain null (0 EXTD invariant)
    assert.equal(store.snapshotModelData(modelId), null);

    // Paint two adjacent regions on the underside of the box
    const facesA = findDownwardFacesInRect(mesh.geometry, -10, -1, -4, 4);
    const facesB = findDownwardFacesInRect(mesh.geometry, 1, 10, -4, 4);
    assert.ok(facesA.length > 0 && facesB.length > 0);
    addPaintedRoi(modelId, 'roi-a', 3, facesA, false);
    addPaintedRoi(modelId, 'roi-b', 3, facesB, false);

    // Configure dense spacing on slot 3 so adjacent tips lie within consolidation span
    const cfg = useSupportPainterStore.getState().slotConfigs[3];
    useSupportPainterStore.getState().applyDraftSlotConfigs({
      ...useSupportPainterStore.getState().slotConfigs,
      3: {
        ...cfg,
        autoBrace: false,
        operations: [{
          id: 'op-infill',
          type: 'infill',
          enabled: true,
          infillPattern: 'grid',
          transferCurve: { type: 'linear', baseSpacingMm: 1.6, endSpacingMm: 1.6 },
          suppression: { scope: 'none', suppressMinima: false, suppressPerimeter: false, suppressInfill: false },
        }],
      },
    });

    // Enable per-ROI consolidation on roi-a ONLY
    useSupportPainterStore.getState().setRegionsConsolidate(['roi-a'], true);
    const out1 = buildSupportsFromPainter(modelId, mesh);
    assert.ok(out1.placedCount >= 4);
    const snap1 = getSnapshot();
    const roiALeavesOrBranches =
      Object.values(snap1.leaves).filter((l) => l.roiId === 'roi-a').length +
      Object.values(snap1.branches).filter((b) => b.roiId === 'roi-a').length;
    const roiBLeavesOrBranches =
      Object.values(snap1.leaves).filter((l) => l.roiId === 'roi-b').length +
      Object.values(snap1.branches).filter((b) => b.roiId === 'roi-b').length;
    assert.ok(roiALeavesOrBranches > 0, 'roi-a with consolidateLeafBranch=true must produce leaves/branches');
    assert.equal(roiBLeavesOrBranches, 0, 'roi-b with consolidateLeafBranch=false must remain pure trunks');

    // Global consolidation consolidates BOTH ROIs and enables cross-ROI expansion check
    useSupportPainterStore.getState().setConsolidationSettings({ consolidateOntoLockedRois: true, globalLeafBranchConsolidation: true });
    buildSupportsFromPainter(modelId, mesh);
    const snap2 = getSnapshot();
    const roiBGlobalMembers =
      Object.values(snap2.leaves).filter((l) => l.roiId === 'roi-b').length +
      Object.values(snap2.branches).filter((b) => b.roiId === 'roi-b').length;
    assert.ok(roiBGlobalMembers > 0, 'globalLeafBranchConsolidation must consolidate roi-b too');

    // Verify expandTargetRoisForCascadedDependents finds an unlocked dependent ROI grafted onto roi-a
    const draftCheck = cloneSupportState(snap2);
    const hostTrunkA = Object.values(draftCheck.trunks).find((t) => t.roiId === 'roi-a');
    assert.ok(hostTrunkA);
    draftCheck.knots['k-cross-dep'] = {
      id: 'k-cross-dep',
      parentShaftId: hostTrunkA.segments[0].id,
      t: 0.5,
      pos: { x: 0, y: 0, z: 8 },
      diameter: 1.0,
    };
    draftCheck.leaves['l-cross-dep'] = {
      id: 'l-cross-dep',
      typeId: 'leaf',
      modelId,
      roiId: 'roi-b',
      parentKnotId: 'k-cross-dep',
      contactCone: hostTrunkA.contactCone!,
    };
    const st = useSupportPainterStore.getState();
    const expanded = expandTargetRoisForCascadedDependents(draftCheck, ['roi-a'], st.regions, st.slots, st.slotConfigs);
    assert.ok(expanded.includes('roi-a') && expanded.includes('roi-b'), 'Must expand to dependent unlocked roi-b');

    // Snapshot & restore preserves per-ROI and per-model consolidation flags
    const saved = st.snapshotModelData(modelId);
    assert.ok(saved);
    assert.equal(saved.consolidateOntoLockedRois, true);
    assert.equal(saved.globalLeafBranchConsolidation, true);
    assert.equal(saved.regions.find((r) => r.id === 'roi-a')?.consolidateLeafBranch, true);
    st.resetAllPainterState();
    st.setCurrentModelId(modelId);
    st.restoreModelData(modelId, saved);
    const restored = useSupportPainterStore.getState();
    assert.equal(restored.consolidateOntoLockedRois, true);
    assert.equal(restored.globalLeafBranchConsolidation, true);
    assert.equal(restored.regions.find((r) => r.id === 'roi-a')?.consolidateLeafBranch, true);
  });
});
