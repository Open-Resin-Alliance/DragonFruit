import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory, getUndoCount, redo, undo } from '@/history/historyStore';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { DETAIL_PRESET, STRUCTURE_PRESET } from '@/supports/Settings/presets';
import { setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { SUPPORT_EDIT_REPLACE } from '@/supports/history/actionTypes';
import { registerSupportHistoryHandler } from '@/supports/history/supportHistory';
import { getSnapshot, resetStore, setSnapshot } from '@/supports/state';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { ModelIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { buildClientAdjacencyMap } from '../brushes/meshAdjacency';
import {
  buildSupportsFromPainter,
  ISLAND_SUPPRESSION_DISTANCE_MM,
  isVirtualIslandsRegion,
  registerPainterHostBridges,
  supportSelectedIslands,
} from '../builder';
import { getTriangleCount, getTriangleVertices } from '../core/geometryUtils';
import type { ColorSlotIndex, PaintRegion } from '../core/types';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from '../state/store';
import { makeTransientStrokeId, reconcilePaintTopology } from '../state/topologyReconciler';
import { registerSupportPainterHistoryHandlers } from '../state/useSupportPainterHistoryHandlers';
import { computeRoiSpatialBounds } from '../viewport/cameraFocusHelper';

function makeBoxMesh(
  modelId: string,
  sx = 24,
  sy = 24,
  sz = 4,
  cx = 0,
  cy = 0,
  cz = 14,
): THREE.Mesh {
  initializeBVH();
  const geom = new THREE.BoxGeometry(sx, sy, sz, 4, 4, 1);
  geom.translate(cx, cy, cz);
  geom.computeVertexNormals();
  accelerateGeometry(geom);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.userData = { modelId };
  mesh.updateMatrixWorld(true);
  return mesh;
}

function findDownwardFaces(geometry: THREE.BufferGeometry, maxNormalZ = -0.5): number[] {
  const count = getTriangleCount(geometry);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const n = new THREE.Vector3();
  const faces: number[] = [];
  for (let fi = 0; fi < count; fi++) {
    if (!getTriangleVertices(geometry, fi, a, b, c)) continue;
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    n.crossVectors(e1, e2);
    if (n.lengthSq() <= 1e-12) continue;
    n.normalize();
    if (n.z <= maxNormalZ) faces.push(fi);
  }
  return faces;
}

function makeIsland(
  id: string,
  source: 'voxel' | 'minima',
  cls: 'intersection' | 'minimaOnly' | 'voxelOnly',
  x: number,
  y: number,
  z: number,
  extra: Partial<DetectedIsland> = {},
): DetectedIsland {
  return {
    id,
    source,
    class: cls,
    contact: new THREE.Vector3(x, y, z),
    baseZ: z,
    ...extra,
  };
}

function makeSnapshot(
  modelId: string,
  opts: {
    coincident?: DetectedIsland[];
    minimaOnly?: DetectedIsland[];
    voxelOnly?: DetectedIsland[];
    coincidentUnsupported?: DetectedIsland[];
    minimaUnsupported?: DetectedIsland[];
    voxelUnsupported?: DetectedIsland[];
  },
): ModelIslandAnalysisSnapshot {
  const coincident = opts.coincident ?? [];
  const minimaOnly = opts.minimaOnly ?? [];
  const voxelOnly = opts.voxelOnly ?? [];
  const coincidentUnsupported = opts.coincidentUnsupported ?? coincident.filter((i) => !i.grounded && !i.supported);
  const minimaUnsupported = opts.minimaUnsupported ?? minimaOnly.filter((i) => !i.grounded && !i.supported);
  const voxelUnsupported = opts.voxelUnsupported ?? voxelOnly.filter((i) => !i.grounded && !i.supported);

  return {
    modelId,
    hasScanned: true,
    scanning: false,
    minimaIslands: minimaOnly,
    voxelIslands: [...coincident, ...voxelOnly],
    overhangIslands: [],
    orderedIslands: [...coincident, ...minimaOnly, ...voxelOnly],
    coincidentIslands: coincident,
    minimaOnlyIslands: minimaOnly,
    voxelOnlyIslands: voxelOnly,
    coincidentUnsupportedIslands: coincidentUnsupported,
    minimaUnsupportedIslands: minimaUnsupported,
    voxelUnsupportedIslands: voxelUnsupported,
    tableStats: {
      voxelTotal: voxelOnly.length,
      voxelUnsupported: voxelUnsupported.length,
      geomTotal: minimaOnly.length,
      geomUnsupported: minimaUnsupported.length,
      coincidentTotal: coincident.length,
      coincidentUnsupported: coincidentUnsupported.length,
      allTotal: coincident.length + minimaOnly.length + voxelOnly.length,
      allUnsupported: coincidentUnsupported.length + minimaUnsupported.length + voxelUnsupported.length,
      overhangTotal: 0,
      overhangUnsupported: 0,
    },
    showVoxelOnly: true,
    showMinimaOnly: true,
    showIntersection: true,
    showOverhangs: false,
    setShowVoxelOnly: () => {},
    setShowMinimaOnly: () => {},
    setShowIntersection: () => {},
    setShowOverhangs: () => {},
    onRunScan: () => {},
    selectNext: () => {},
    selectPrev: () => {},
    setSelectedMarkerId: () => {},
  };
}

function paintFacesAsRegion(
  modelId: string,
  regionId: string,
  slotId: ColorSlotIndex,
  faces: number[],
): PaintRegion {
  const region: PaintRegion = {
    id: regionId,
    modelId,
    name: regionId,
    slotId,
    visible: true,
    locked: false,
    faceIds: new Set(faces),
    subTriangleCount: faces.length,
    surfaceAreaMm2: faces.length * 4,
    createdAt: 1000,
  };
  useSupportPainterStore.getState().addRegion(region);
  getOrCreateOverlayTreeManager(modelId).paintMacroFacesBatch(faces, regionId);
  return region;
}

describe('V4.3-C4: Support Islands builder, virtual ROI, suppression, undo & lifecycle', () => {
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

  it('enforces 0.3 mm Euclidean suppression across Coincident + Minima islands and creates virtual Islands ROI', () => {
    const modelId = 'islands-suppress-model';
    const mesh = makeBoxMesh(modelId);
    useSupportPainterStore.getState().setCurrentModelId(modelId);

    // Bottom face of box sits at z = 12 (cz=14, sz=4)
    const c1 = makeIsland('v1', 'voxel', 'intersection', -4, 0, 12);
    const mTooClose = makeIsland('m1', 'minima', 'minimaOnly', -3.85, 0, 12); // 0.15 mm away -> suppressed
    const mFar = makeIsland('m2', 'minima', 'minimaOnly', 4, 0, 12); // >= 0.5 mm away -> placed

    const snapshot = makeSnapshot(modelId, { coincident: [c1], minimaOnly: [mTooClose, mFar] });
    const outcome = supportSelectedIslands({
      modelId,
      mesh,
      snapshot,
      includeCoincident: true,
      includeMinima: true,
      includeVoxel: false,
      supportPresetId: 'detail',
    });

    assert.equal(ISLAND_SUPPRESSION_DISTANCE_MM, 0.3);
    assert.equal(outcome.placedCount, 2, 'must place 1 coincident + 1 spaced minima support');
    assert.equal(outcome.suppressedCount, 1, 'island 0.15 mm away must be suppressed');
    assert.ok(outcome.regionId);

    const islandsRoi = useSupportPainterStore.getState().regions.find((r) => r.id === outcome.regionId);
    assert.ok(islandsRoi);
    assert.equal(isVirtualIslandsRegion(islandsRoi), true);
    assert.equal(islandsRoi.kind, 'islands');
    assert.equal(islandsRoi.faceIds.size, 0);
    assert.equal(islandsRoi.subTriangleCount, 0);
    assert.equal(islandsRoi.surfaceAreaMm2, 0);
    assert.equal(islandsRoi.virtualIslandMeta?.tipCount, 2);
    assert.equal(islandsRoi.virtualIslandMeta?.supportPresetId, 'detail');

    const bounds = computeRoiSpatialBounds(islandsRoi, mesh);
    assert.ok(Math.abs(bounds.centroid.x - 0) < 0.25);
    assert.ok(Math.abs(bounds.centroid.z - 12) < 0.25);
    assert.ok(bounds.radius >= 3.5);
  });

  it('respects selected Support Studio preset size (detail vs structure)', () => {
    const modelId = 'islands-preset-size';
    const mesh = makeBoxMesh(modelId);
    useSupportPainterStore.getState().setCurrentModelId(modelId);

    const snapshot = makeSnapshot(modelId, {
      coincident: [makeIsland('v1', 'voxel', 'intersection', 0, 0, 12)],
    });

    const detailOut = supportSelectedIslands({
      modelId, mesh, snapshot,
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'detail',
    });
    assert.equal(detailOut.placedCount, 1);
    const detailTrunk = Object.values(getSnapshot().trunks).find((t) => t.roiId === detailOut.regionId);
    assert.ok(detailTrunk);
    const detailDia = detailTrunk.segments[0]?.diameter ?? 0;

    const structureOut = supportSelectedIslands({
      modelId, mesh, snapshot,
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'structure',
    });
    assert.equal(structureOut.placedCount, 1);
    const structureTrunk = Object.values(getSnapshot().trunks).find((t) => t.roiId === structureOut.regionId);
    assert.ok(structureTrunk);
    const structureDia = structureTrunk.segments[0]?.diameter ?? 0;

    assert.ok(
      structureDia > detailDia,
      `structure shaft (${structureDia}) must exceed detail shaft (${detailDia}) [presets ${STRUCTURE_PRESET.settings.shaft.diameterMm} vs ${DETAIL_PRESET.settings.shaft.diameterMm}]`,
    );
  });

  it('preserves virtual Islands ROI across paint strokes, Clear Slot 3, and full buildSupportsFromPainter', () => {
    const modelId = 'islands-preserve-model';
    const mesh = makeBoxMesh(modelId);
    const downFaces = findDownwardFaces(mesh.geometry);
    useSupportPainterStore.getState().setCurrentModelId(modelId);

    const snapshot = makeSnapshot(modelId, {
      coincident: [makeIsland('v1', 'voxel', 'intersection', -6, -6, 12)],
    });
    const out = supportSelectedIslands({
      modelId, mesh, snapshot,
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'detail',
    });
    assert.equal(out.placedCount, 1);
    const islandsId = out.regionId!;

    // Paint a new Slot 3 region and run topology reconciler
    const tree = getOrCreateOverlayTreeManager(modelId);
    const adj = buildClientAdjacencyMap(mesh.geometry);
    const strokeId = makeTransientStrokeId(3);
    const paintedFaces = downFaces.slice(0, 2);
    tree.paintMacroFacesBatch(paintedFaces, strokeId);
    const rec = reconcilePaintTopology({
      modelId,
      mesh,
      treeManager: tree,
      adjacencyMap: adj,
      touchedFaces: new Set(paintedFaces),
      strokeRegionId: strokeId,
      strokeSlotId: 3,
      mode: 'paint',
      newSeamLock: false,
      regions: useSupportPainterStore.getState().regions,
      slots: useSupportPainterStore.getState().slots,
      lockedRegionIds: new Set(),
      activeRegionId: useSupportPainterStore.getState().activeRegionId,
    });
    useSupportPainterStore.getState().applyReconciledRegions(modelId, rec.nextRegions, rec.nextActiveRegionId);

    assert.ok(rec.nextRegions.some((r) => r.id === islandsId && r.kind === 'islands'), 'reconcilePaintTopology must preserve virtual Islands ROI');

    // Clear Slot 3 paint must NOT delete virtual Islands ROI
    useSupportPainterStore.getState().clearSlotPaintWithSupports(3, modelId);
    assert.ok(
      useSupportPainterStore.getState().regions.some((r) => r.id === islandsId),
      'clearSlotPaintWithSupports(3) must not remove virtual Islands ROI',
    );
    assert.ok(Object.values(getSnapshot().trunks).some((t) => t.roiId === islandsId), 'Islands support must survive Slot 3 clear');

    // Paint a Slot 2 ROI and run full buildSupportsFromPainter -> Islands ROI & supports survive
    paintFacesAsRegion(modelId, 'roi-slot2', 2, downFaces.slice(4, 8));
    buildSupportsFromPainter(modelId, mesh, { autoBrace: false });
    assert.ok(useSupportPainterStore.getState().regions.some((r) => r.id === islandsId));
    assert.ok(Object.values(getSnapshot().trunks).some((t) => t.roiId === islandsId));
  });

  it('re-run replaces Islands in-place (D4), skips painted-ROI covered islands, respects lock, supports 1-step Ctrl+Z & cascade delete', () => {
    const modelId = 'islands-rerun-undo-delete';
    const mesh = makeBoxMesh(modelId);
    const downFaces = findDownwardFaces(mesh.geometry);
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);

    // Pre-existing painted ROI on faces [0, 1] + pre-existing painted support at (6, 6, 12)
    paintFacesAsRegion(modelId, 'roi-painted', 2, downFaces.slice(0, 2));
    const tree = getOrCreateOverlayTreeManager(modelId);
    const treeFacesBefore = tree.getFaceCount();
    assert.equal(treeFacesBefore, 2);

    // First run with 2 islands
    const iA = makeIsland('vA', 'voxel', 'intersection', -5, 0, 12);
    const iB = makeIsland('vB', 'voxel', 'intersection', 5, 0, 12);
    const snap1 = makeSnapshot(modelId, { coincident: [iA, iB] });
    const run1 = supportSelectedIslands({
      modelId, mesh, snapshot: snap1,
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'detail',
    });
    assert.equal(run1.placedCount, 2);
    const roiId = run1.regionId!;

    // Lock guard (D4) blocks re-run
    useSupportPainterStore.getState().setRegionsLocked([roiId], true);
    const lockedRes = supportSelectedIslands({
      modelId, mesh, snapshot: snap1,
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'structure',
    });
    assert.equal(lockedRes.blockedByLock, true);
    assert.equal(lockedRes.placedCount, 0);
    useSupportPainterStore.getState().setRegionsLocked([roiId], false);

    // Re-run after marking iA supported (by previous Islands tip) and iB covered by a painted-ROI support
    const paintedTrunk = Object.values(getSnapshot().trunks).find((t) => t.contactCone && Math.abs(t.contactCone.pos.x - 5) < 1)!;
    const mutatedSnap = getSnapshot();
    mutatedSnap.trunks[paintedTrunk.id] = { ...paintedTrunk, roiId: 'roi-painted' };
    setSnapshot(mutatedSnap);

    const snap2 = makeSnapshot(modelId, {
      coincident: [
        makeIsland('vA', 'voxel', 'intersection', -5, 0, 12, { supported: true }),
        makeIsland('vB', 'voxel', 'intersection', 5, 0, 12, { supported: true }),
      ],
      coincidentUnsupported: [],
    });
    const run2 = supportSelectedIslands({
      modelId, mesh, snapshot: snap2,
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'structure',
    });
    assert.equal(run2.regionId, roiId, 're-run must replace existing Islands ROI in-place');
    assert.equal(run2.placedCount, 1, 're-run must re-support iA (purged Islands tip) and skip iB (covered by roi-painted)');
    assert.equal(useSupportPainterStore.getState().regions.filter((r) => r.kind === 'islands').length, 1);

    // 1-step Undo reverts run2 -> then another Undo reverts run1 while preserving painted OverlayTreeManager faces!
    assert.ok(getUndoCount() >= 2);
    undo();
    assert.equal(tree.getFaceCount(), treeFacesBefore, 'Undo of Support Islands must preserve painted OverlayTreeManager faces (faceDeltas: [])');
    undo();
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.kind === 'islands'), false, 'Undo removes virtual Islands ROI');
    assert.equal(Object.values(getSnapshot().trunks).some((t) => t.roiId === roiId), false, 'Undo removes Islands supports');
    assert.equal(tree.getFaceCount(), treeFacesBefore, 'Painted OverlayTreeManager faces remain intact after undoing Support Islands');

    // Redo restores Islands ROI + supports, then removeRegionWithSupports cascade-deletes all Islands supports
    redo();
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.id === roiId), true);
    assert.ok(Object.values(getSnapshot().trunks).some((t) => t.roiId === roiId));

    useSupportPainterStore.getState().removeRegionWithSupports(roiId, modelId);
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.id === roiId), false);
    assert.equal(Object.values(getSnapshot().trunks).some((t) => t.roiId === roiId), false, 'Deleting Islands ROI must cascade-delete all supports tagged with roiId');
  });
});
