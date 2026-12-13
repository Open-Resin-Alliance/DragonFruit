import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';

import { buildSupportExportFromStores } from '@/features/scene/voxl/codec';
import { parseVoxlBinaryV2, serializeVoxlDocumentV2 } from '@/features/scene/voxl/codec-v2';
import type { BuildVoxlDocumentInput, VoxlRoiExtensionPayload } from '@/features/scene/voxl/types';
import {
  countVoxlChunks, meshLike, readVoxlChunkText, testInput, testModel, withFrozenClock,
} from '@/features/scene/voxl/__tests__/voxlTestSupport';
import { clearHistory } from '@/history/historyStore';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { cloneSupportState, getSnapshot, loadFromImportFormat, resetStore, setSnapshot } from '@/supports/state';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { ModelIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import {
  placeSingleCandidateOnDraft, registerPainterHostBridges, supportSelectedIslands, tryGetMeshSDFCache,
} from '../builder';
import {
  DEFAULT_COLOR_SLOTS, createDefaultSlotConfigs,
  type ColorSlotIndex, type PaintRegion, type SerializedPaintRegion, type SupportCandidate,
} from '../core';
import { PRESET_BRUSHES } from '../state/presetBrushes';
import {
  cloneColorSlots, cloneModelSnapshotWithIdRemap, cloneSlotConfigs,
  painterSlotConfigsMatchDefault, painterSlotsMatchDefault,
} from '../state/serialization';
import { useSupportPainterStore } from '../state/store';

const makeMeshAssets = (seed: number) => {
  const bytes = meshLike(seed);
  return { meshBytes: new Map([[0, bytes]]), sha256: new Map([[0, createHash('sha256').update(bytes).digest('hex')]]) };
};

function makeBoxMesh(modelId: string, sx = 30, sy = 30, sz = 4, cz = 18): THREE.Mesh {
  initializeBVH();
  const geom = new THREE.BoxGeometry(sx, sy, sz, 6, 6, 1);
  geom.translate(0, 0, cz); geom.computeVertexNormals(); accelerateGeometry(geom);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.userData = { modelId }; mesh.updateMatrixWorld(true);
  return mesh;
}

const makeRegion = (
  id: string, modelId: string, faces: number[], slotId: ColorSlotIndex = 1, extra: Partial<PaintRegion> = {},
): PaintRegion => ({
  id, modelId, name: id, slotId, visible: true, locked: false, faceIds: new Set(faces),
  subTriangleCount: faces.length, surfaceAreaMm2: faces.length * 8, worldCenter: [0, 0, 16],
  minZ: 16, createdAt: 1700000004400, ...extra,
});

const makeIsland = (id: string, x: number, y: number, z: number): DetectedIsland => ({
  id, source: 'voxel', class: 'intersection', contact: new THREE.Vector3(x, y, z), baseZ: z,
});

function makeIslandSnapshot(modelId: string, coincident: DetectedIsland[]): ModelIslandAnalysisSnapshot {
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

function seedTrunkForRoi(modelId: string, mesh: THREE.Mesh, roiId: string, x: number, y: number, z: number): string {
  const draft = cloneSupportState(getSnapshot());
  const candidate: SupportCandidate = {
    id: `seed-${roiId}-${x}-${y}`, position: new THREE.Vector3(x, y, z), normal: new THREE.Vector3(0, 0, -1),
    faceId: -1, stage: 'minima', stageId: `seed-${roiId}`, slotId: 1, regionId: roiId,
    spacingMm: 2, priority: 0, presetId: 'structure',
  };
  const res = placeSingleCandidateOnDraft(candidate, draft, modelId, mesh, tryGetMeshSDFCache(mesh), []);
  assert.equal(res.ok, true);
  setSnapshot(draft);
  return res.placedEntityIds[0];
}

function countOrphanKnots(state = getSnapshot()): number {
  const ref = new Set<string>();
  for (const l of Object.values(state.leaves)) ref.add(l.parentKnotId);
  for (const b of Object.values(state.branches)) ref.add(b.parentKnotId);
  for (const br of Object.values(state.braces)) { ref.add(br.startKnotId); ref.add(br.endKnotId); }
  for (const ks of Object.values(state.kickstands)) ref.add(ks.hostKnotId);
  return Object.keys(state.knots).filter((id) => !ref.has(id)).length;
}

const buildVoxlInput = (
  modelId: string, treeJson: string, regions: SerializedPaintRegion[], ext: VoxlRoiExtensionPayload, includeSupports = false,
): BuildVoxlDocumentInput => ({
  ...testInput([testModel(modelId, { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' }, supportPainterData: treeJson, supportPainterRegions: regions })]),
  activeModelId: modelId,
  ...(includeSupports ? { supports: buildSupportExportFromStores(getSnapshot()) } : {}),
  extensions: { 'dragonfruit.roi': ext },
});

async function roundtripAndRestore(modelId: string, input: BuildVoxlDocumentInput, seed: number, restoreSupports = false) {
  const { meshBytes, sha256 } = makeMeshAssets(seed);
  const bytes = await serializeVoxlDocumentV2(input, meshBytes, sha256);
  const parsed = await parseVoxlBinaryV2(bytes);
  const parsedModel = parsed.document.models[0];
  const parsedExt = parsed.document.extensions?.['dragonfruit.roi'];
  assert.ok(parsedModel && parsedExt);

  const store = useSupportPainterStore.getState();
  store.setCurrentModelId(modelId);
  store.restoreModelData(modelId, {
    treeJson: parsedModel.supportPainterData ?? '', regions: parsedModel.supportPainterRegions ?? [],
    slots: parsedExt.slots, slotConfigs: parsedExt.slotConfigs ?? createDefaultSlotConfigs(),
    activeRegionId: parsedModel.supportPainterRegions?.[0]?.id ?? null,
    ...(parsedExt.consolidateOntoLockedRois !== undefined ? { consolidateOntoLockedRois: parsedExt.consolidateOntoLockedRois } : {}),
    ...(parsedExt.globalLeafBranchConsolidation !== undefined ? { globalLeafBranchConsolidation: parsedExt.globalLeafBranchConsolidation } : {}),
  });
  store.restoreFromVoxl(modelId, parsedExt);
  if (restoreSupports) loadFromImportFormat(parsed.document.supports);
  return { parsed, parsedModel, parsedExt, restored: useSupportPainterStore.getState() };
}

describe('Support Painter V4.4 VOXL roundtrip: consolidation, virtual Islands bracing, cascade delete, and 0-EXTD invariant', () => {
  let teardownBridges: (() => void) | null = null;

  const resetClean = () => {
    clearHistory(); resetStore(); clearAllSDFCaches();
    useSupportPainterStore.getState().resetAllPainterState();
    useSupportPainterStore.setState({ savedPresets: [] });
  };

  beforeEach(() => {
    resetClean();
    const defaults = createDefaultSettings(); defaults.grid.enabled = false; setSettings(defaults);
    teardownBridges = registerPainterHostBridges();
  });

  afterEach(() => {
    teardownBridges?.(); teardownBridges = null; resetClean(); setSettings(createDefaultSettings());
  });

  it('1. roundtrips per-ROI PaintRegion.consolidateLeafBranch: true through binary V2 .voxl and snapshot remap', async () => {
    const modelId = 'm-v44-roi-cons';
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const tree = store.getOrCreateOverlayTreeManager(modelId);
    tree.paintMacroFacesBatch([0, 1], 'roi-cons-on');
    tree.paintMacroFacesBatch([2, 3], 'roi-cons-off');
    store.addRegion(makeRegion('roi-cons-on', modelId, [0, 1], 1));
    store.addRegion(makeRegion('roi-cons-off', modelId, [2, 3], 2));
    store.setRegionsConsolidate(['roi-cons-on'], true);

    const before = useSupportPainterStore.getState();
    const snapshot = before.snapshotModelData(modelId);
    assert.ok(snapshot);
    assert.equal(snapshot.regions.find((r) => r.id === 'roi-cons-on')?.consolidateLeafBranch, true);
    assert.equal(snapshot.regions.find((r) => r.id === 'roi-cons-off')?.consolidateLeafBranch, undefined);

    const remapped = cloneModelSnapshotWithIdRemap(snapshot, 'm-v44-dup');
    assert.equal(remapped.regions.find((r) => r.name === 'roi-cons-on')?.consolidateLeafBranch, true);
    assert.equal(remapped.regions.find((r) => r.name === 'roi-cons-off')?.consolidateLeafBranch, undefined);

    const input = buildVoxlInput(modelId, snapshot.treeJson, snapshot.regions, {
      version: 1, slots: cloneColorSlots(before.slots), activeSlotId: before.activeSlotId, slotConfigs: cloneSlotConfigs(before.slotConfigs),
    });
    resetClean();

    const { restored } = await roundtripAndRestore(modelId, input, 4401);
    assert.equal(restored.regions.find((r) => r.id === 'roi-cons-on')?.consolidateLeafBranch, true);
    assert.equal(restored.regions.find((r) => r.id === 'roi-cons-off')?.consolidateLeafBranch, undefined);
  });

  it('2. roundtrips model consolidateOntoLockedRois: true and globalLeafBranchConsolidation: true through binary V2 .voxl', async () => {
    const modelId = 'm-v44-model-cons';
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    store.setConsolidationSettings({ consolidateOntoLockedRois: true, globalLeafBranchConsolidation: true });

    const before = useSupportPainterStore.getState();
    const snapshot = before.snapshotModelData(modelId);
    assert.ok(snapshot, 'Enabling model consolidation flags must yield a non-null snapshot');
    assert.deepEqual([snapshot.consolidateOntoLockedRois, snapshot.globalLeafBranchConsolidation], [true, true]);

    const input = buildVoxlInput(modelId, snapshot.treeJson, snapshot.regions, {
      version: 1, slots: cloneColorSlots(before.slots), activeSlotId: before.activeSlotId, slotConfigs: cloneSlotConfigs(before.slotConfigs),
      consolidateOntoLockedRois: snapshot.consolidateOntoLockedRois,
      globalLeafBranchConsolidation: snapshot.globalLeafBranchConsolidation,
    });
    resetClean();

    const { parsedExt, restored } = await roundtripAndRestore(modelId, input, 4402);
    assert.deepEqual([parsedExt.consolidateOntoLockedRois, parsedExt.globalLeafBranchConsolidation], [true, true]);
    assert.deepEqual([restored.consolidateOntoLockedRois, restored.globalLeafBranchConsolidation], [true, true]);

    // Switching away and back preserves per-model consolidation flags
    useSupportPainterStore.getState().setCurrentModelId('m-v44-other');
    assert.deepEqual([useSupportPainterStore.getState().consolidateOntoLockedRois, useSupportPainterStore.getState().globalLeafBranchConsolidation], [false, false]);
    useSupportPainterStore.getState().setCurrentModelId(modelId);
    assert.deepEqual([useSupportPainterStore.getState().consolidateOntoLockedRois, useSupportPainterStore.getState().globalLeafBranchConsolidation], [true, true]);
  });

  it('3. roundtrips virtual Islands ROI (consolidateLeafBranch + autoBrace) with Trunk/Branch/Leaf/Brace & locked-ROI graft, then cascade-deletes cleanly', async () => {
    const modelId = 'm-v44-islands-full';
    const mesh = makeBoxMesh(modelId, 30, 30, 4, 18);
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    store.getOrCreateOverlayTreeManager(modelId).paintMacroFacesBatch([0], 'roi-locked');
    store.addRegion(makeRegion('roi-locked', modelId, [0], 1, { locked: true }));

    const lockedTrunkId = seedTrunkForRoi(modelId, mesh, 'roi-locked', -9, 0, 16);
    const lockedTrunkSegIds = new Set(getSnapshot().trunks[lockedTrunkId].segments.map((s) => s.id));

    const out = supportSelectedIslands({
      modelId, mesh,
      snapshot: makeIslandSnapshot(modelId, [
        makeIsland('isl-graft-locked', -7.6, 0, 16),
        makeIsland('isl-host-a', 0, 0, 16),
        makeIsland('isl-leaf-a', 0.9, 0, 16),
        makeIsland('isl-branch-a', 3.6, 0, 16),
        makeIsland('isl-host-b', 0, 5.2, 16),
      ]),
      includeCoincident: true, includeMinima: false, includeVoxel: false,
      supportPresetId: 'detail', consolidateLeafBranch: true, autoBrace: true,
    });
    assert.ok(out.regionId, 'Virtual Islands ROI must be created');
    const islandsId = out.regionId;

    const beforeSnap = getSnapshot();
    const beforeState = useSupportPainterStore.getState();
    const snapshot = beforeState.snapshotModelData(modelId);
    assert.ok(snapshot);
    const input = buildVoxlInput(modelId, snapshot.treeJson, snapshot.regions, {
      version: 1, slots: cloneColorSlots(beforeState.slots), activeSlotId: beforeState.activeSlotId, slotConfigs: cloneSlotConfigs(beforeState.slotConfigs),
    }, true);

    const countFor = (s: ReturnType<typeof getSnapshot>) => ({
      trunks: Object.values(s.trunks).filter((t) => t.roiId === islandsId).length,
      branches: Object.values(s.branches).filter((b) => b.roiId === islandsId).length,
      leaves: Object.values(s.leaves).filter((l) => l.roiId === islandsId).length,
      braces: Object.values(s.braces).filter((br) => br.roiId === islandsId).length,
    });
    const expectedCounts = countFor(beforeSnap);
    assert.ok(expectedCounts.trunks >= 2 && expectedCounts.branches >= 1 && expectedCounts.leaves >= 1 && expectedCounts.braces >= 1,
      `Expected Trunk/Branch/Leaf/Brace entities before save, got ${JSON.stringify(expectedCounts)}`);

    resetClean();
    const { restored } = await roundtripAndRestore(modelId, input, 4403, true);
    const reloadedIslands = restored.regions.find((r) => r.id === islandsId);
    assert.ok(reloadedIslands);
    assert.deepEqual(
      [reloadedIslands.kind, reloadedIslands.virtualIslandMeta?.consolidateLeafBranch, reloadedIslands.virtualIslandMeta?.autoBrace],
      ['islands', true, true],
    );

    const reloadedSnap = getSnapshot();
    assert.deepEqual(countFor(reloadedSnap), expectedCounts);
    const graftedOnLocked = [
      ...Object.values(reloadedSnap.leaves).filter((l) => l.roiId === islandsId),
      ...Object.values(reloadedSnap.branches).filter((b) => b.roiId === islandsId),
    ].filter((m) => {
      const k = reloadedSnap.knots[m.parentKnotId];
      return Boolean(k && lockedTrunkSegIds.has(k.parentShaftId));
    });
    assert.equal(graftedOnLocked.length, 1, 'Reloaded Islands must retain leaf/branch grafted onto Locked ROI trunk');
    assert.equal(countOrphanKnots(reloadedSnap), 0, 'Zero orphan knots after reload');

    // Cascade delete reloaded Islands ROI -> Locked trunk intact, 0 Islands entities, 0 orphan knots
    useSupportPainterStore.getState().removeRegionWithSupports(islandsId, modelId);
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.id === islandsId), false);
    const afterDelete = getSnapshot();
    assert.ok(afterDelete.trunks[lockedTrunkId], 'Locked ROI host trunk must remain intact');
    assert.deepEqual(countFor(afterDelete), { trunks: 0, branches: 0, leaves: 0, braces: 0 });
    assert.equal(countOrphanKnots(afterDelete), 0, 'Zero orphan knots after cascade delete');
  });

  it('4. emits 0 EXTD chunks and byte-identical .voxl for unpainted default V4.4 state', async () => {
    const modelId = 'm-v44-unpainted';
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    assert.equal(DEFAULT_COLOR_SLOTS.length, 16);
    assert.equal(PRESET_BRUSHES.length, 10);

    // Toggling model consolidation true -> false must return to unpainted default (null snapshot)
    store.setConsolidationSettings({ consolidateOntoLockedRois: true, globalLeafBranchConsolidation: true });
    assert.notEqual(useSupportPainterStore.getState().snapshotModelData(modelId), null);
    useSupportPainterStore.getState().setConsolidationSettings({ consolidateOntoLockedRois: false, globalLeafBranchConsolidation: false });

    const fresh = useSupportPainterStore.getState();
    const snapshot = fresh.snapshotModelData(modelId);
    const hasPaintData =
      snapshot !== null ||
      !painterSlotsMatchDefault(fresh.slots) ||
      !painterSlotConfigsMatchDefault(fresh.slotConfigs) ||
      fresh.consolidateOntoLockedRois ||
      fresh.globalLeafBranchConsolidation;
    assert.deepEqual(
      [fresh.slots.length, fresh.consolidateOntoLockedRois, fresh.globalLeafBranchConsolidation, snapshot, hasPaintData],
      [16, false, false, null, false],
    );

    const { meshBytes, sha256 } = makeMeshAssets(4404);
    const baseModel = testModel(modelId, { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } });
    const { baselineBytes, unpaintedBytes } = await withFrozenClock(async () => ({
      baselineBytes: await serializeVoxlDocumentV2(testInput([baseModel]), meshBytes, sha256),
      unpaintedBytes: await serializeVoxlDocumentV2({
        ...testInput([baseModel]),
        ...(hasPaintData ? { extensions: { 'dragonfruit.roi': { version: 1 as const, slots: fresh.slots, activeSlotId: fresh.activeSlotId } } } : {}),
      }, meshBytes, sha256),
    }));

    assert.deepEqual(unpaintedBytes, baselineBytes);
    assert.equal(countVoxlChunks(unpaintedBytes, 'EXTD'), 0);
    const modl = JSON.parse(readVoxlChunkText(unpaintedBytes, 'MODL')) as Record<string, unknown>[];
    assert.deepEqual(['supportPainterData' in modl[0], 'supportPainterRegions' in modl[0]], [false, false]);
  });
});
