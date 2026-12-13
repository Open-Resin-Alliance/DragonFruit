import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { ANCHOR_PRESET, DETAIL_PRESET, STRUCTURE_PRESET } from '@/supports/Settings/presets';
import { getSettings, setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { resolveExternalSupportPlacementGuidance } from '@/supports/PlacementLogic/placementGuidanceProvider';
import {
  clearSupportBlockers,
  deleteSupportBlockers,
  getSupportBlockedTriangles,
  getSupportBlockersVersion,
  isSupportBlocked,
  isSupportBlockedContact,
  paintSupportBlockers,
  subscribeSupportBlockers,
} from '@/supports/autoSupport/supportBlockers';
import {
  getSlot0MacroTriangles,
  isPointInSlot0Blocker,
  registerPainterHostBridges,
  resolvePainterGuidanceAtHit,
  resolveSlotAndStageSettings,
} from '../builder/presetMapping';
import type { ColorSlotIndex, OverlayTree, OverlayTreeNode, PaintRegion } from '../core/types';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from '../state/store';

function makeTwoTriangleGeometry(indexed: boolean): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (indexed) {
    // Face 0: (0,0,0) -> (10,0,0) -> (0,10,0)
    // Face 1: (10,0,0) -> (10,10,0) -> (0,10,0)
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0,
      10, 0, 0,
      0, 10, 0,
      10, 10, 0,
    ]), 3));
    geom.setIndex([0, 1, 2, 1, 3, 2]);
  } else {
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 10, 0, 0, 0, 10, 0,
      10, 0, 0, 10, 10, 0, 0, 10, 0,
    ]), 3));
  }
  geom.computeVertexNormals();
  return geom;
}

function makeRegion(id: string, modelId: string, slotId: ColorSlotIndex, faces: number[]): PaintRegion {
  return {
    id,
    modelId,
    name: id,
    slotId,
    visible: true,
    locked: false,
    faceIds: new Set(faces),
    subTriangleCount: faces.length,
    surfaceAreaMm2: faces.length * 10,
    createdAt: 1000,
  };
}

describe('Support Painter presetMapping, host bridges & Slot 0 blocker', () => {
  let teardownBridges: (() => void) | null = null;

  beforeEach(() => {
    useSupportPainterStore.getState().resetAllPainterState();
    setSettings(createDefaultSettings());
    teardownBridges = registerPainterHostBridges();
  });

  afterEach(() => {
    teardownBridges?.();
    teardownBridges = null;
    for (const id of ['model-blocker-indexed', 'model-blocker-non-indexed', 'model-unpainted']) {
      clearSupportBlockers(id);
      deleteSupportBlockers(id);
    }
    useSupportPainterStore.getState().resetAllPainterState();
    setSettings(createDefaultSettings());
  });

  it('keeps overlayTreesByModel strictly unmutated on read-only guidance and blocker queries', () => {
    const modelId = 'model-unpainted';
    const geom = makeTwoTriangleGeometry(true);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);

    assert.equal(useSupportPainterStore.getState().overlayTreesByModel.has(modelId), false);
    assert.equal(resolvePainterGuidanceAtHit(modelId, geom, 0, new THREE.Vector3(1, 1, 0), mesh), null);
    assert.equal(resolveExternalSupportPlacementGuidance(modelId, geom, 0, new THREE.Vector3(1, 1, 0), mesh), null);
    assert.equal(getSlot0MacroTriangles(modelId).size, 0);
    assert.equal(isPointInSlot0Blocker(modelId, mesh, new THREE.Vector3(1, 1, 0), 0), false);
    assert.equal(isSupportBlockedContact(modelId, mesh, 1, 1, 0, 0), false);
    assert.equal(
      useSupportPainterStore.getState().overlayTreesByModel.has(modelId),
      false,
      'peekOverlayTreeManager must never lazily insert an entry into overlayTreesByModel on read',
    );
  });

  for (const indexed of [true, false] as const) {
    const label = indexed ? 'indexed' : 'non-indexed';

    it(`resolves sub-triangle & macro-face guidance through placementGuidanceProvider (${label})`, () => {
      const modelId = `model-bary-${label}`;
      const store = useSupportPainterStore.getState();
      store.setCurrentModelId(modelId);

      store.addRegion(makeRegion('roi-slot-0', modelId, 0, [0]));
      store.addRegion(makeRegion('roi-slot-1', modelId, 1, [0]));
      store.addRegion(makeRegion('roi-slot-3', modelId, 3, [0]));
      store.addRegion(makeRegion('roi-macro-face1', modelId, 2, [1]));

      const tree: OverlayTree = {
        trees: new Map<number, OverlayTreeNode>([
          [0, {
            splitType: 3,
            children: [
              { regionId: 'roi-slot-0' }, // corner A (0,0)-(5,0)-(0,5)
              { regionId: 'roi-slot-1' }, // corner B (5,0)-(10,0)-(5,5)
              {},                         // corner C unpainted
              { regionId: 'roi-slot-3' }, // center
            ],
          }],
        ]),
      };
      getOrCreateOverlayTreeManager(modelId).loadTree(tree);
      const geom = makeTwoTriangleGeometry(indexed);

      // Child 0 -> Slot 0 blocker
      const g0 = resolveExternalSupportPlacementGuidance(modelId, geom, 0, new THREE.Vector3(1, 1, 0));
      assert.ok(g0);
      assert.equal(g0.roiId, 'roi-slot-0');
      assert.equal(g0.slotId, 0);
      assert.equal(g0.isBlocker, true);
      assert.equal(g0.overrides, undefined);

      // Child 1 -> Slot 1 anchor preset + effectiveSettings (no manual overrides -> overrides undefined)
      const g1 = resolveExternalSupportPlacementGuidance(modelId, geom, 0, new THREE.Vector3(8, 1, 0));
      assert.ok(g1);
      assert.equal(g1.roiId, 'roi-slot-1');
      assert.equal(g1.slotId, 1);
      assert.equal(g1.isBlocker, false);
      assert.equal(g1.overrides, undefined);
      assert.equal(g1.effectiveSettings?.shaft.diameterMm, ANCHOR_PRESET.settings.shaft.diameterMm);
      assert.equal(g1.effectiveSettings?.tip.contactDiameterMm, ANCHOR_PRESET.settings.tip.contactDiameterMm);

      // Child 2 -> unpainted sub-triangle (far from Slot 0 edge x + y = 5)
      assert.equal(resolveExternalSupportPlacementGuidance(modelId, geom, 0, new THREE.Vector3(1, 8, 0)), null);

      // Child 3 -> Slot 3 detail preset
      const g3 = resolveExternalSupportPlacementGuidance(modelId, geom, 0, new THREE.Vector3(4, 4, 0));
      assert.ok(g3);
      assert.equal(g3.roiId, 'roi-slot-3');
      assert.equal(g3.slotId, 3);
      assert.equal(g3.overrides, undefined);
      assert.equal(g3.effectiveSettings?.shaft.diameterMm, DETAIL_PRESET.settings.shaft.diameterMm);

      // Macro fallback on face 1 (not in overlay tree)
      const gMacro = resolveExternalSupportPlacementGuidance(modelId, geom, 1, new THREE.Vector3(8, 8, 0));
      assert.ok(gMacro);
      assert.equal(gMacro.roiId, 'roi-macro-face1');
      assert.equal(gMacro.slotId, 2);
      assert.equal(gMacro.overrides, undefined);
      assert.equal(gMacro.effectiveSettings?.shaft.diameterMm, STRUCTURE_PRESET.settings.shaft.diameterMm);

      // Null / invalid face index with no local point
      assert.equal(resolveExternalSupportPlacementGuidance(modelId, geom, null, null), null);
      assert.equal(resolveExternalSupportPlacementGuidance(modelId, geom, -1, null), null);
    });

    it(`blocks contacts via supportBlockers bridge with sub-triangle blockerBufferMm & store sync (${label})`, () => {
      const modelId = `model-blocker-${label}`;
      const store = useSupportPainterStore.getState();
      store.setCurrentModelId(modelId);

      let blockerNotifies = 0;
      const unsubBlocker = subscribeSupportBlockers(() => { blockerNotifies += 1; });

      try {
        const versionBefore = getSupportBlockersVersion();
        store.addRegion(makeRegion('roi-block', modelId, 0, [0]));
        store.addRegion(makeRegion('roi-allow', modelId, 1, [0]));

        assert.ok(getSupportBlockersVersion() > versionBefore, 'adding Slot 0 region bumps blocker store version');
        assert.ok(blockerNotifies >= 1, 'adding region notifies supportBlockers subscribers');

        getOrCreateOverlayTreeManager(modelId).loadTree({
          trees: new Map<number, OverlayTreeNode>([
            [0, {
              splitType: 3,
              children: [
                { regionId: 'roi-block' }, // (0,0)-(5,0)-(0,5)
                { regionId: 'roi-allow' },
                {},
                { regionId: 'roi-allow' },
              ],
            }],
          ]),
        });
        store.bumpOverlayVersion();

        const geom = makeTwoTriangleGeometry(indexed);
        const mesh = new THREE.Mesh(geom);
        mesh.position.set(10, 20, 0);
        mesh.updateMatrixWorld(true);

        assert.deepEqual(Array.from(getSlot0MacroTriangles(modelId)), [0]);
        assert.equal(isSupportBlocked(modelId, 0), true);

        paintSupportBlockers(modelId, geom, new THREE.Vector3(9.5, 9.5, 0), 1.5); // blocks face 1 natively
        const merged = getSupportBlockedTriangles(modelId);
        assert.equal(merged.has(0), true);
        assert.equal(merged.has(1), true);

        // Inside Slot 0 child 0 (local (1,1,0) -> world (11,21,0))
        assert.equal(isSupportBlockedContact(modelId, mesh, 11, 21, 0, 0), true);
        // Outside Slot 0 on child 1 (local (8,1,0) -> world (18,21,0))
        assert.equal(isSupportBlockedContact(modelId, mesh, 18, 21, 0, 0), false);

        // Buffer check: local (2.7, 2.7, 0) lies ~0.283 mm from Slot 0 edge x + y = 5
        assert.equal(isSupportBlockedContact(modelId, mesh, 12.7, 22.7, 0, 0), false);
        const nBefore = blockerNotifies;
        store.updateSlot(0, { blockerBufferMm: 0.5 });
        assert.ok(blockerNotifies > nBefore, 'updating slot blockerBufferMm notifies blocker subscribers');
        assert.equal(isSupportBlockedContact(modelId, mesh, 12.7, 22.7, 0, 0), true);
      } finally {
        unsubBlocker();
      }
    });
  }

  it('resolves Slots 1..9 presets & manualOverrides without mutating global getSettings()', () => {
    const modelId = 'model-presets';
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const settingsBefore = JSON.stringify(getSettings());
    const geom = makeTwoTriangleGeometry(true);
    const pt = new THREE.Vector3(2, 2, 0);

    const expected: Array<{ slotId: ColorSlotIndex; preset: typeof ANCHOR_PRESET | null }> = [
      { slotId: 1, preset: ANCHOR_PRESET },
      { slotId: 2, preset: STRUCTURE_PRESET },
      { slotId: 3, preset: DETAIL_PRESET },
      { slotId: 4, preset: STRUCTURE_PRESET },
      { slotId: 5, preset: DETAIL_PRESET },
      { slotId: 6, preset: DETAIL_PRESET },
      { slotId: 7, preset: null },
      { slotId: 8, preset: null },
      { slotId: 9, preset: null },
    ];

    for (const { slotId, preset } of expected) {
      const roiId = `roi-slot-${slotId}`;
      store.addRegion(makeRegion(roiId, modelId, slotId, [0]));
      getOrCreateOverlayTreeManager(modelId).paintMacroFace(0, roiId);

      const g = resolveExternalSupportPlacementGuidance(modelId, geom, 0, pt);
      assert.ok(g);
      assert.equal(g.roiId, roiId);
      assert.equal(g.slotId, slotId);
      assert.equal(g.isBlocker, false);
      assert.equal(g.overrides, undefined);

      if (preset) {
        assert.equal(g.effectiveSettings?.shaft.diameterMm, preset.settings.shaft.diameterMm);
        assert.equal(g.effectiveSettings?.roots.diameterMm, preset.settings.roots.diameterMm);
      }
    }

    // Stage preset override beats slot default without mutating global settings
    const stageOverride = resolveSlotAndStageSettings(modelId, 4, 'anchor');
    assert.equal(stageOverride.presetId, 'anchor');
    assert.equal(stageOverride.effectiveSettings.shaft.diameterMm, ANCHOR_PRESET.settings.shaft.diameterMm);

    // Manual overrides merge cleanly on top of null or built-in presets (and sync tipBodyDiameterMm)
    store.updateSlot(4, { manualOverrides: { shaftDiameterMm: 1.85 } });
    store.addRegion(makeRegion('roi-slot-4-custom', modelId, 4, [1]));
    getOrCreateOverlayTreeManager(modelId).paintMacroFace(1, 'roi-slot-4-custom');
    const customG = resolveExternalSupportPlacementGuidance(modelId, geom, 1, new THREE.Vector3(8, 8, 0));
    assert.deepEqual(customG?.overrides, { shaftDiameterMm: 1.85, tipBodyDiameterMm: 1.85 });
    assert.equal(customG?.effectiveSettings?.shaft.diameterMm, 1.85);

    assert.equal(JSON.stringify(getSettings()), settingsBefore, 'global getSettings() must remain unmutated');
  });

  it('teardown cleanly unregisters both host bridges', () => {
    const modelId = 'model-teardown';
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    store.addRegion(makeRegion('roi-block', modelId, 0, [0]));
    getOrCreateOverlayTreeManager(modelId).paintMacroFace(0, 'roi-block');

    const geom = makeTwoTriangleGeometry(true);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);

    assert.equal(isSupportBlocked(modelId, 0), true);
    assert.equal(resolveExternalSupportPlacementGuidance(modelId, geom, 0, new THREE.Vector3(1, 1, 0), mesh)?.isBlocker, true);

    teardownBridges?.();
    teardownBridges = null;

    assert.equal(isSupportBlocked(modelId, 0), false);
    assert.equal(resolveExternalSupportPlacementGuidance(modelId, geom, 0, new THREE.Vector3(1, 1, 0), mesh), null);
  });
});
