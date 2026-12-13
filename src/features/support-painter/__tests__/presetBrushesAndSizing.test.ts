import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory } from '@/history/historyStore';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import {
  ANCHOR_PRESET,
  DETAIL_PRESET,
  STRUCTURE_PRESET,
  findMatchingPresetIdForSettings,
  setActivePreset,
} from '@/supports/Settings/presets';
import { getSettings, setSettings } from '@/supports/Settings/state';
import { decodeSupportSettingsHex } from '@/supports/Settings/supportSettingsCodec';
import { createDefaultSettings } from '@/supports/Settings/types';
import { SUPPORT_EDIT_REPLACE } from '@/supports/history/actionTypes';
import { registerSupportHistoryHandler } from '@/supports/history/supportHistory';
import { getSnapshot, resetStore, setSnapshot } from '@/supports/state';
import { ISLAND_LAYER_COLORS } from '@/volumeAnalysis/Islands/islandPuckMarkers';
import { buildSupportsFromPainter, registerPainterHostBridges, resolveEffectiveSupportPresetId } from '../builder';
import { getTriangleCount, getTriangleVertices } from '../core/geometryUtils';
import { STAGE_COLORS, type ColorSlotIndex, type PaintRegion } from '../core/types';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from '../state/store';
import { CANDIDATE_PREVIEW_RADII_MM } from '../viewport/CandidateStagingOverlay';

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

function paintDownwardFaces(
  modelId: string,
  regionId: string,
  slotId: ColorSlotIndex,
  mesh: THREE.Mesh,
): PaintRegion {
  const faces = findDownwardFaces(mesh.geometry);
  assert.ok(faces.length > 0, 'mesh must have downward faces');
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

function assertClose(actual: number | undefined, expected: number, label: string, eps = 1e-3): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

describe('Support Painter Studio preset sizing, Stage Inherit, stack auto-bracing, and stage colors', () => {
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

  it('produces exact canonical Anchor/Structure/Detail Trunk & Base sizing at z=15mm and Stump band z=3.2mm regardless of global getSettings()', () => {
    const cases: Array<{
      label: string; slotId: ColorSlotIndex; stackPresetId?: string; expectedPresetId: 'anchor' | 'structure' | 'detail';
      tipContactMm: number; shaftMm: number; rootBaseMm: number; diskHeightMm: number; coneHeightMm: number;
      globalOverridePreset: 'anchor' | 'structure' | 'detail' | 'rawDefault';
    }> = [
      { label: 'Anchor (raw default global)', slotId: 1, expectedPresetId: 'anchor', tipContactMm: 0.40, shaftMm: 1.40, rootBaseMm: 2.30, diskHeightMm: 0.50, coneHeightMm: 1.00, globalOverridePreset: 'rawDefault' },
      { label: 'Structure (anchor global)', slotId: 2, expectedPresetId: 'structure', tipContactMm: 0.28, shaftMm: 1.00, rootBaseMm: 2.00, diskHeightMm: 0.50, coneHeightMm: 1.00, globalOverridePreset: 'anchor' },
      { label: 'Detail (anchor global)', slotId: 3, expectedPresetId: 'detail', tipContactMm: 0.22, shaftMm: 0.80, rootBaseMm: 2.00, diskHeightMm: 0.50, coneHeightMm: 1.00, globalOverridePreset: 'anchor' },
      { label: 'Contour stack -> Detail (raw default global)', slotId: 5, expectedPresetId: 'detail', tipContactMm: 0.22, shaftMm: 0.80, rootBaseMm: 2.00, diskHeightMm: 0.50, coneHeightMm: 1.00, globalOverridePreset: 'rawDefault' },
      { label: 'Micro stack -> Detail (anchor global)', slotId: 7, stackPresetId: 'micro', expectedPresetId: 'detail', tipContactMm: 0.22, shaftMm: 0.80, rootBaseMm: 2.00, diskHeightMm: 0.50, coneHeightMm: 1.00, globalOverridePreset: 'anchor' },
    ];

    for (const tc of cases) {
      resetStore();
      clearAllSDFCaches();
      useSupportPainterStore.getState().resetAllPainterState();

      if (tc.globalOverridePreset === 'rawDefault') {
        const raw = createDefaultSettings();
        raw.grid.enabled = false;
        setSettings(raw);
      } else {
        setActivePreset(tc.globalOverridePreset);
        const cur = getSettings();
        setSettings({ ...cur, grid: { ...cur.grid, enabled: false } });
      }

      // 1) Elevated Trunk height: bottom face at z = 15 mm (center z = 17, height = 4)
      const trunkModelId = `trunk-${tc.expectedPresetId}-${tc.slotId}`;
      const trunkMesh = makeBoxMesh(trunkModelId, 12, 12, 4, 0, 0, 17);
      const store = useSupportPainterStore.getState();
      store.setCurrentModelId(trunkModelId);
      if (tc.stackPresetId) store.applyPipelinePresetToSlot(tc.slotId, tc.stackPresetId);
      paintDownwardFaces(trunkModelId, `roi-trunk-${tc.slotId}`, tc.slotId, trunkMesh);

      const trunkOutcome = buildSupportsFromPainter(trunkModelId, trunkMesh, { autoBrace: false });
      assert.ok(trunkOutcome.placedCount > 0, `${tc.label}: elevated trunk build placed supports`);
      const trunkSnap = getSnapshot();
      const trunks = Object.values(trunkSnap.trunks);
      assert.ok(trunks.length > 0, `${tc.label}: emitted Trunks`);

      for (const trunk of trunks) {
        assertClose(trunk.contactCone?.profile.contactDiameterMm, tc.tipContactMm, `${tc.label} trunk tip contact`);
        assertClose(trunk.contactCone?.profile.bodyDiameterMm, tc.shaftMm, `${tc.label} trunk tip body`);
        assertClose(trunk.baseDiameterMm, tc.shaftMm, `${tc.label} trunk baseDiameterMm`);
        for (const seg of trunk.segments) {
          assertClose(seg.diameter, tc.shaftMm, `${tc.label} trunk segment diameter`);
        }
        const root = trunkSnap.roots[trunk.rootId];
        assert.ok(root, `${tc.label} trunk root exists`);
        assertClose(root.diameter, tc.rootBaseMm, `${tc.label} trunk root.diameter`);
        assertClose(root.diskHeight, tc.diskHeightMm, `${tc.label} trunk root.diskHeight`);
        assertClose(root.coneHeight, tc.coneHeightMm, `${tc.label} trunk root.coneHeight`);

        assert.ok(trunk.settingsCodeHex, `${tc.label} trunk has settingsCodeHex`);
        const decoded = decodeSupportSettingsHex(trunk.settingsCodeHex!, getSettings());
        assert.ok(decoded, `${tc.label} decoded settingsCodeHex`);
        assert.equal(
          findMatchingPresetIdForSettings(decoded),
          tc.expectedPresetId,
          `${tc.label} settingsCodeHex resolves to canonical Studio preset ${tc.expectedPresetId}`,
        );
      }

      // 2) Near-plate Stump band: bottom face at z = 3.2 mm (center z = 5.2, height = 4)
      resetStore();
      clearAllSDFCaches();
      const stumpModelId = `stump-${tc.expectedPresetId}-${tc.slotId}`;
      const stumpMesh = makeBoxMesh(stumpModelId, 12, 12, 4, 0, 0, 5.2);
      store.setCurrentModelId(stumpModelId);
      if (tc.stackPresetId) store.applyPipelinePresetToSlot(tc.slotId, tc.stackPresetId);
      paintDownwardFaces(stumpModelId, `roi-stump-${tc.slotId}`, tc.slotId, stumpMesh);

      const stumpOutcome = buildSupportsFromPainter(stumpModelId, stumpMesh, { autoBrace: false });
      assert.ok(stumpOutcome.placedCount > 0, `${tc.label}: near-plate stump build placed supports`);
      const stumpSnap = getSnapshot();
      const stumps = Object.values(stumpSnap.stumps);
      assert.ok(stumps.length > 0, `${tc.label}: emitted Stumps`);

      for (const stump of stumps) {
        assertClose(stump.contactCone.profile.contactDiameterMm, tc.tipContactMm, `${tc.label} stump tip contact`);
        assertClose(stump.contactCone.profile.bodyDiameterMm, tc.shaftMm, `${tc.label} stump tip body`);
        assertClose(stump.joint.diameter, tc.shaftMm + 0.1, `${tc.label} stump joint diameter`);
        assertClose(stump.rootTopDiameter, tc.shaftMm + 0.1, `${tc.label} stump rootTopDiameter`);
        assertClose(stump.rootBaseDiameter, tc.rootBaseMm, `${tc.label} stump rootBaseDiameter`);
        assertClose(stump.rootHeight, tc.coneHeightMm, `${tc.label} stump rootHeight`);
        assertClose(stump.joint.pos.z, tc.diskHeightMm + tc.coneHeightMm, `${tc.label} stump joint Z`);

        assert.ok(stump.settingsCodeHex, `${tc.label} stump has settingsCodeHex`);
        const decoded = decodeSupportSettingsHex(stump.settingsCodeHex!, getSettings());
        assert.ok(decoded, `${tc.label} decoded stump settingsCodeHex`);
        assert.equal(findMatchingPresetIdForSettings(decoded), tc.expectedPresetId);
      }

      trunkMesh.geometry.dispose();
      stumpMesh.geometry.dispose();
    }

    // Sanity check canonical preset values match test table
    assert.equal(ANCHOR_PRESET.settings.roots.diameterMm, 2.3);
    assert.equal(STRUCTURE_PRESET.settings.roots.diameterMm, 2.0);
    assert.equal(DETAIL_PRESET.settings.roots.diameterMm, 2.0);
  });

  it('resolves stage Inherit, explicit stage override, Active Studio, and legacy contour/micro stage presetIds', () => {
    // Inherit from stack supportPresetId
    assert.equal(resolveEffectiveSupportPresetId(null, 'anchor', 'anchor'), 'anchor');
    assert.equal(resolveEffectiveSupportPresetId(undefined, 'structure', 'structure'), 'structure');
    assert.equal(resolveEffectiveSupportPresetId(null, 'detail', 'contour'), 'detail');
    // Explicit stage override beats stack supportPresetId
    assert.equal(resolveEffectiveSupportPresetId('detail', 'anchor', 'anchor'), 'detail');
    // Explicit 'studio' selects Active Studio even on an anchor stack
    assert.equal(resolveEffectiveSupportPresetId('studio', 'anchor', 'anchor'), 'studio');
    // Legacy .voxl stage presetIds resolve safely to 'detail'
    assert.equal(resolveEffectiveSupportPresetId('contour', 'anchor', 'anchor'), 'detail');
    assert.equal(resolveEffectiveSupportPresetId('micro', 'structure', 'structure'), 'detail');
    // Fallback to legacy slot presetId when stackSupportPresetId absent
    assert.equal(resolveEffectiveSupportPresetId(null, null, 'anchor'), 'anchor');
    assert.equal(resolveEffectiveSupportPresetId(null, null, 'structure'), 'structure');
    assert.equal(resolveEffectiveSupportPresetId(null, null, 'detail'), 'detail');
    assert.equal(resolveEffectiveSupportPresetId(null, null, 'contour'), 'detail');
    assert.equal(resolveEffectiveSupportPresetId(null, null, 'micro'), 'detail');
    assert.equal(resolveEffectiveSupportPresetId(null, null, null), 'studio');
  });

  it('emits zero kickstands on >=18mm tall trunks and enforces stack-scoped non-greedy auto-bracing (degree <= 2, 0 triangles, roiId stamped)', () => {
    // 1) Slot 3 (Detail: autoBrace === false) at z = 22 mm -> 0 kickstands, 0 braces
    const detailModelId = 'tall-detail-no-brace';
    const detailMesh = makeBoxMesh(detailModelId, 16, 16, 4, 0, 0, 24); // bottom at z = 22 mm
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(detailModelId);
    assert.equal(useSupportPainterStore.getState().slotConfigs[3].autoBrace, false);
    paintDownwardFaces(detailModelId, 'roi-detail-tall', 3, detailMesh);

    const detailOut = buildSupportsFromPainter(detailModelId, detailMesh);
    assert.ok(detailOut.placedCount >= 4, 'placed multiple tall Detail trunks');
    assert.equal(detailOut.bracesAdded, 0, 'Detail stack with autoBrace: false produces 0 braces');
    const detailSnap = getSnapshot();
    assert.equal(Object.keys(detailSnap.braces).length, 0);
    assert.equal(Object.keys(detailSnap.kickstands).length, 0, 'Painter build never spawns kickstands');

    // 2) Slot 1 (Anchor: autoBrace === true) at z = 22 mm -> 0 kickstands, degree <= 2, 0 shared-neighbor triangles, roiId stamped
    resetStore();
    clearAllSDFCaches();
    useSupportPainterStore.getState().resetAllPainterState();
    const anchorModelId = 'tall-anchor-braced';
    const anchorMesh = makeBoxMesh(anchorModelId, 16, 16, 4, 0, 0, 24); // bottom at z = 22 mm
    useSupportPainterStore.getState().setCurrentModelId(anchorModelId);
    assert.equal(useSupportPainterStore.getState().slotConfigs[1].autoBrace, true);
    paintDownwardFaces(anchorModelId, 'roi-anchor-tall', 1, anchorMesh);

    const anchorOut = buildSupportsFromPainter(anchorModelId, anchorMesh);
    assert.ok(anchorOut.placedCount >= 4, 'placed multiple tall Anchor trunks');
    assert.ok(anchorOut.bracesAdded > 0, 'Anchor stack with autoBrace: true generates braces');

    const anchorSnap = getSnapshot();
    assert.equal(Object.keys(anchorSnap.kickstands).length, 0, 'Tall >=18mm Anchor build must emit 0 kickstands');

    // Map segmentId -> trunkId to verify incident pair graph
    const segToTrunk = new Map<string, string>();
    for (const trunk of Object.values(anchorSnap.trunks)) {
      for (const seg of trunk.segments) segToTrunk.set(seg.id, trunk.id);
    }

    const neighbors = new Map<string, Set<string>>();
    for (const brace of Object.values(anchorSnap.braces)) {
      assert.equal(brace.roiId, 'roi-anchor-tall', 'every generated brace must carry host roiId');
      const kA = anchorSnap.knots[brace.startKnotId];
      const kB = anchorSnap.knots[brace.endKnotId];
      assert.ok(kA && kB, 'brace endpoint knots exist');
      const tA = segToTrunk.get(kA.parentShaftId);
      const tB = segToTrunk.get(kB.parentShaftId);
      assert.ok(tA && tB && tA !== tB, 'brace connects two distinct trunks');
      if (!neighbors.has(tA)) neighbors.set(tA, new Set());
      if (!neighbors.has(tB)) neighbors.set(tB, new Set());
      neighbors.get(tA)!.add(tB);
      neighbors.get(tB)!.add(tA);
    }

    for (const [trunkId, nbrs] of neighbors) {
      assert.ok(nbrs.size <= 2, `trunk ${trunkId} incident pair degree must be <= 2 (got ${nbrs.size})`);
      // Zero triangles: no two neighbors of trunkId may also be braced to each other
      const list = Array.from(nbrs);
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          assert.equal(
            neighbors.get(list[i])?.has(list[j]) ?? false,
            false,
            `shared-neighbor triangle detected between ${trunkId}, ${list[i]}, ${list[j]}`,
          );
        }
      }
    }

    detailMesh.geometry.dispose();
    anchorMesh.geometry.dispose();
  });

  it('exports unified STAGE_COLORS matching ISLAND_LAYER_COLORS.minima and 50% reduced CANDIDATE_PREVIEW_RADII_MM', () => {
    assert.deepEqual(STAGE_COLORS, {
      minima: '#00FF00',
      perimeter: '#1D4ED8',
      infill: '#00E5FF',
    });
    assert.equal(STAGE_COLORS.minima.toLowerCase(), ISLAND_LAYER_COLORS.minima.toLowerCase());
    assert.deepEqual(CANDIDATE_PREVIEW_RADII_MM, {
      accepted: 0.21,
      suppressed: 0.13,
      blocked: 0.14,
      failed: 0.275,
    });
  });
});
