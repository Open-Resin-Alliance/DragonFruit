import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory, getRedoCount, getUndoCount, redo, undo } from '@/history/historyStore';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { ANCHOR_PRESET, DETAIL_PRESET } from '@/supports/Settings/presets';
import { getSettings, setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { SUPPORT_EDIT_REPLACE } from '@/supports/history/actionTypes';
import { registerSupportHistoryHandler } from '@/supports/history/supportHistory';
import { getSnapshot, resetStore, setSnapshot } from '@/supports/state';
import {
  buildSupportsFromPainter,
  isEffectiveRegionVisible,
  previewSupportsFromPainter,
  registerPainterHostBridges,
} from '../builder';
import { getTriangleCount, getTriangleVertices } from '../core/geometryUtils';
import type { ColorSlotIndex, PaintRegion } from '../core/types';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from '../state/store';

function makeBoxMesh(
  modelId: string,
  sx: number,
  sy: number,
  sz: number,
  cx: number,
  cy: number,
  cz: number,
): THREE.Mesh {
  initializeBVH();
  const geom = new THREE.BoxGeometry(sx, sy, sz, 2, 2, 1);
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

describe('Support Painter headless manual builder (C6)', () => {
  let teardownBridges: (() => void) | null = null;
  let unregisterReplaceHandler: (() => void) | null = null;

  beforeEach(() => {
    clearHistory();
    resetStore();
    clearAllSDFCaches();
    useSupportPainterStore.getState().resetAllPainterState();
    const defaults = createDefaultSettings();
    defaults.grid.enabled = false;
    setSettings(defaults);
    teardownBridges = registerPainterHostBridges();
    unregisterReplaceHandler = registerSupportHistoryHandler(SUPPORT_EDIT_REPLACE, (payload, direction) => {
      setSnapshot(direction === 'undo' ? payload.before : payload.after);
    });
  });

  afterEach(() => {
    unregisterReplaceHandler?.();
    unregisterReplaceHandler = null;
    teardownBridges?.();
    teardownBridges = null;
    clearHistory();
    resetStore();
    clearAllSDFCaches();
    useSupportPainterStore.getState().resetAllPainterState();
    setSettings(createDefaultSettings());
  });

  it('previewSupportsFromPainter runs dry-run pipeline with zero support store mutations', () => {
    const modelId = 'preview-box';
    const mesh = makeBoxMesh(modelId, 14, 14, 4, 0, 0, 14);
    const downFaces = findDownwardFaces(mesh.geometry);
    assert.ok(downFaces.length > 0, 'box has downward overhang faces');

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    paintFacesAsRegion(modelId, 'roi-preview', 2, downFaces);

    const snapBefore = getSnapshot();
    const preview = previewSupportsFromPainter(modelId, mesh);

    assert.ok(preview.acceptedCandidates.length > 0, 'pipeline generates accepted candidates');
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, true);
    assert.equal(useSupportPainterStore.getState().lastPipelineResult, preview);

    const snapAfter = getSnapshot();
    assert.equal(Object.keys(snapAfter.trunks).length, Object.keys(snapBefore.trunks).length);
    assert.equal(Object.keys(snapAfter.roots).length, Object.keys(snapBefore.roots).length);
    assert.equal(Object.keys(snapAfter.stumps).length, Object.keys(snapBefore.stumps).length);
    assert.equal(getUndoCount(), 0, 'dry-run preview pushes zero history entries');
  });

  it('buildSupportsFromPainter tags trunks/roots with roiId and applies per-slot sizing without mutating getSettings()', () => {
    const modelId = 'build-slot1-box';
    const mesh = makeBoxMesh(modelId, 14, 14, 4, 0, 0, 14);
    const downFaces = findDownwardFaces(mesh.geometry);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    store.updateSlot(1, { manualOverrides: { shaftDiameterMm: 1.9, rootsDiameterMm: 4.8 } });
    paintFacesAsRegion(modelId, 'roi-anchor', 1, downFaces);

    const settingsBefore = JSON.stringify(getSettings());
    const outcome = buildSupportsFromPainter(modelId, mesh, { autoBrace: false });

    assert.ok(outcome.placedCount > 0, 'placed physical supports on elevated overhang');
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false);

    const snap = getSnapshot();
    const trunks = Object.values(snap.trunks);
    const roots = Object.values(snap.roots);
    assert.ok(trunks.length > 0, 'trunks committed to support store');
    assert.ok(roots.length >= trunks.length, 'roots committed alongside trunks');

    for (const trunk of trunks) {
      assert.equal(trunk.roiId, 'roi-anchor', 'trunk stamped with roiId');
      assert.equal(trunk.baseDiameterMm, 1.9, 'manual slot shaft override applied');
      assert.equal(
        trunk.contactCone?.profile.contactDiameterMm,
        ANCHOR_PRESET.settings.tip.contactDiameterMm,
        'slot 1 anchor tip contact diameter applied',
      );
    }
    for (const root of roots) {
      assert.equal(root.roiId, 'roi-anchor', 'root stamped with roiId');
      assert.equal(root.diameter, 4.8, 'manual slot root diameter override applied');
    }

    assert.equal(JSON.stringify(getSettings()), settingsBefore, 'global getSettings() must remain unmutated');
  });

  it('emits Stumps tagged with roiId for < 5 mm Z near-plate overhangs', () => {
    const modelId = 'near-plate-box';
    // Box bottom sits at Z = 3.0 mm (inside the < 5 mm stump band)
    const mesh = makeBoxMesh(modelId, 12, 12, 4, 0, 0, 5);
    const downFaces = findDownwardFaces(mesh.geometry);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    paintFacesAsRegion(modelId, 'roi-low-z', 2, downFaces);

    const outcome = buildSupportsFromPainter(modelId, mesh, { autoBrace: false });
    assert.ok(outcome.placedCount > 0, 'near-plate overhang placed supports');

    const snap = getSnapshot();
    const stumps = Object.values(snap.stumps);
    assert.ok(stumps.length > 0, 'low-Z overhang emitted Stump entities instead of dropping them');
    for (const stump of stumps) {
      assert.equal(stump.roiId, 'roi-low-z', 'stump tagged with roiId');
    }
  });

  it('replaceExistingRoiSupports replaces prior roiId supports in 1 atomic undo/redo step', () => {
    const modelId = 'atomic-replace-box';
    const mesh = makeBoxMesh(modelId, 14, 14, 4, 0, 0, 14);
    const downFaces = findDownwardFaces(mesh.geometry);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    paintFacesAsRegion(modelId, 'roi-regen', 2, downFaces);

    const first = buildSupportsFromPainter(modelId, mesh, { autoBrace: false });
    assert.ok(first.placedCount > 0);
    const firstTrunkIds = new Set(Object.keys(getSnapshot().trunks));
    assert.equal(getUndoCount(), 1);

    // Change slot spacing / diameter and regenerate the same ROI
    store.updateSlot(2, { manualOverrides: { shaftDiameterMm: 1.65 } });
    const second = buildSupportsFromPainter(modelId, mesh, {
      regionIds: ['roi-regen'],
      replaceExistingRoiSupports: true,
      autoBrace: false,
    });
    assert.ok(second.purgedCount > 0, 'prior roiId supports were purged on draft');
    assert.ok(second.placedCount > 0, 'new roiId supports were built');
    assert.equal(getUndoCount(), 2, 'regeneration pushed exactly 1 atomic undo entry');

    const secondTrunkIds = new Set(Object.keys(getSnapshot().trunks));
    for (const oldId of firstTrunkIds) {
      assert.equal(secondTrunkIds.has(oldId), false, 'old trunk replaced');
    }
    for (const trunk of Object.values(getSnapshot().trunks)) {
      assert.equal(trunk.baseDiameterMm, 1.65);
    }

    // 1 single undo restores the entire first generation atomically
    undo();
    assert.deepEqual(new Set(Object.keys(getSnapshot().trunks)), firstTrunkIds);
    assert.equal(getUndoCount(), 1);
    assert.equal(getRedoCount(), 1);

    // 1 single redo re-applies the replacement atomically
    redo();
    assert.deepEqual(new Set(Object.keys(getSnapshot().trunks)), secondTrunkIds);
    assert.equal(getUndoCount(), 2);
    assert.equal(getRedoCount(), 0);
  });

  it('logs FailedPlacementCandidate when a contact is unreachable / out of bounds', () => {
    const modelId = 'unreachable-below-plate';
    // Box sits below the build plate (bottom at Z = -5 mm) so contacts are OUT_OF_BOUNDS / unbuildable
    const mesh = makeBoxMesh(modelId, 10, 10, 4, 0, 0, -3);
    const downFaces = findDownwardFaces(mesh.geometry);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    paintFacesAsRegion(modelId, 'roi-below-plate', 2, downFaces);

    const outcome = buildSupportsFromPainter(modelId, mesh, { autoBrace: false });
    assert.ok(outcome.pipelineResult.acceptedCandidates.length > 0, 'pipeline produced candidates');
    assert.equal(outcome.placedCount, 0, 'no physical support built below plate');
    assert.ok(outcome.failedCandidates.length > 0, 'unreachable candidates logged as FailedPlacementCandidate');
    assert.equal(
      useSupportPainterStore.getState().failedCandidates.length,
      outcome.failedCandidates.length,
      'store tracks failedCandidates',
    );
  });

  it('excludes regions whose ColorSlot has visible === false from both preview and support build', () => {
    const modelId = 'hidden-slot-box';
    const mesh = makeBoxMesh(modelId, 14, 14, 4, 0, 0, 14);
    const downFaces = findDownwardFaces(mesh.geometry);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const region = paintFacesAsRegion(modelId, 'roi-slot2-vis', 2, downFaces);

    // Hide Slot 2 while keeping region.visible === true
    store.updateSlot(2, { visible: false });
    assert.equal(isEffectiveRegionVisible(region, useSupportPainterStore.getState().slots), false);

    const hiddenPreview = previewSupportsFromPainter(modelId, mesh);
    assert.equal(hiddenPreview.acceptedCandidates.length, 0, 'hidden slot must produce 0 preview candidates');

    const hiddenBuild = buildSupportsFromPainter(modelId, mesh, { autoBrace: false });
    assert.equal(hiddenBuild.placedCount, 0, 'hidden slot must build 0 supports');
    assert.equal(Object.keys(getSnapshot().trunks).length, 0);

    // Re-show Slot 2 -> preview and build both proceed normally
    store.updateSlot(2, { visible: true });
    assert.equal(isEffectiveRegionVisible(region, useSupportPainterStore.getState().slots), true);

    const visiblePreview = previewSupportsFromPainter(modelId, mesh);
    assert.ok(visiblePreview.acceptedCandidates.length > 0, 'visible slot must produce preview candidates');

    const visibleBuild = buildSupportsFromPainter(modelId, mesh, { autoBrace: false });
    assert.ok(visibleBuild.placedCount > 0, 'visible slot must build supports');
    assert.ok(Object.keys(getSnapshot().trunks).length > 0);
  });

  it('inherits stack supportPresetId on null stage presetId and honors explicit stage override', () => {
    const modelId = 'stage-inherit-override-box';
    const mesh = makeBoxMesh(modelId, 12, 12, 4, 0, 0, 17);
    const downFaces = findDownwardFaces(mesh.geometry);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    // Slot 1 defaults to stack supportPresetId='anchor' and stage presetId=null (Inherit).
    // Override every stage on Slot 1 to 'detail' -> all trunks must take Detail dimensions.
    for (const op of store.slotConfigs[1].operations) {
      assert.equal(op.presetId, null, 'default built-in stage uses Inherit (null)');
      store.updateSlotOperation(1, op.id, { presetId: 'detail' });
    }
    paintFacesAsRegion(modelId, 'roi-stage-override', 1, downFaces);

    const outcome = buildSupportsFromPainter(modelId, mesh, { autoBrace: false });
    assert.ok(outcome.placedCount > 0);
    const snap = getSnapshot();
    for (const trunk of Object.values(snap.trunks)) {
      assert.equal(trunk.baseDiameterMm, DETAIL_PRESET.settings.shaft.diameterMm);
      assert.equal(trunk.contactCone?.profile.contactDiameterMm, DETAIL_PRESET.settings.tip.contactDiameterMm);
      assert.equal(snap.roots[trunk.rootId]?.diameter, DETAIL_PRESET.settings.roots.diameterMm);
    }
    mesh.geometry.dispose();
  });
});
