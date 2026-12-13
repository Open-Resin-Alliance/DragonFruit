import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory } from '@/history/historyStore';
import { getSnapshot, resetStore } from '@/supports/state';
import { buildSupportsFromPainter } from '../builder/painterSupportBuilder';
import {
  DEFAULT_COLOR_SLOTS,
  createDefaultSlotConfigs,
  type PaintRegion,
} from '../core/types';
import { executePipeline, extractWorldRoiGeometry } from '../engine';
import {
  getDefaultSlotBrush,
  normalizeSlotAssociatedBrush,
  resolveSlotAssociatedBrush,
} from '../state/presetBrushes';
import {
  buildRoiStackDropdownOptions,
  getRegionStackOptionValue,
  resolveEffectiveRegionSlotConfig,
} from '../state/roiStackOptions';
import { painterSlotsMatchDefault } from '../state/serialization';
import { useSupportPainterStore } from '../state/store';

function createTwoFlatPatchesMesh(): { mesh: THREE.Mesh; patchA: number[]; patchB: number[] } {
  const positions: number[] = [];
  const indices: number[] = [];
  const addPatch = (x0: number, y0: number, w: number, h: number, z: number): number[] => {
    const base = positions.length / 3;
    const nx = 2, ny = 2;
    const faces: number[] = [];
    for (let r = 0; r <= ny; r++) {
      for (let c = 0; c <= nx; c++) positions.push(x0 + (c / nx) * w, y0 + (r / ny) * h, z);
    }
    for (let r = 0; r < ny; r++) {
      for (let c = 0; c < nx; c++) {
        const a = base + r * (nx + 1) + c, b = a + 1, d = base + (r + 1) * (nx + 1) + c, e = d + 1;
        faces.push(indices.length / 3); indices.push(a, d, b);
        faces.push(indices.length / 3); indices.push(b, d, e);
      }
    }
    return faces;
  };
  const patchA = addPatch(-20, -4, 8, 8, 14);
  const patchB = addPatch(12, -4, 8, 8, 14);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return { mesh, patchA, patchB };
}

function makeRegion(id: string, modelId: string, faces: number[]): PaintRegion {
  return {
    id, modelId, name: id, slotId: 1, visible: true, locked: false,
    faceIds: new Set(faces), subTriangleCount: faces.length, surfaceAreaMm2: 64, createdAt: Date.now(),
  };
}

const identityTranslate = (d: { message?: string; id?: string }) => d.message ?? d.id ?? '';

describe('V4.2-C4 ROI stack presets, per-ROI stackOverride execution, and Color Slot associated brush', () => {
  beforeEach(() => {
    clearHistory();
    resetStore();
    useSupportPainterStore.getState().resetAllPainterState();
  });

  afterEach(() => {
    clearHistory();
    resetStore();
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('1. buildRoiStackDropdownOptions lists all 10 built-in + custom presets, zero [#] brackets, and Support Blocker last', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('opt-m1');
    const custom = store.saveSlotAsCustomPreset(1, 'Hero Custom Stack');
    assert.ok(custom);

    const options = buildRoiStackDropdownOptions(
      store.slots,
      store.slotConfigs,
      useSupportPainterStore.getState().savedPresets,
      undefined,
      identityTranslate,
    );

    const expectedBuiltIn = [
      'Anchor', 'Structure', 'Detail', 'Path Follow', 'Contour', 'Crevice', 'Micro',
      'Dense Infill (Detail)', 'Gradient Infill (Structure)', 'Chunky Solid (Mixed)',
    ];
    for (const label of expectedBuiltIn) {
      assert.equal(options.some((o) => o.label === label), true, `Missing built-in preset: ${label}`);
    }
    assert.equal(options.some((o) => o.label === 'Hero Custom Stack'), true, 'Custom saved preset must appear');
    for (const opt of options) {
      assert.equal(/\[\d+\]/.test(opt.label), false, `Dropdown option must not contain [#] prefix: ${opt.label}`);
    }
    const last = options[options.length - 1];
    assert.equal(last.value, 'blocker', 'Support Blocker must be the very last option');
    assert.equal(last.label, 'Support Blocker');
  });

  it('2. assigning Dense Infill (Detail) on ROI #1 and Chunky Solid (Mixed) on ROI #2 attaches independent stackOverrides and executes them in pipeline & builder', () => {
    const modelId = 'override-exec-m2';
    const { mesh, patchA, patchB } = createTwoFlatPatchesMesh();
    try {
      const store = useSupportPainterStore.getState();
      store.setCurrentModelId(modelId);
      const tree = store.getOrCreateOverlayTreeManager(modelId);
      tree.paintMacroFacesBatch(patchA, 'roi-1');
      tree.paintMacroFacesBatch(patchB, 'roi-2');
      store.addRegion(makeRegion('roi-1', modelId, patchA));
      store.addRegion(makeRegion('roi-2', modelId, patchB));

      const slot1Before = JSON.stringify(useSupportPainterStore.getState().slotConfigs[1]);

      // Assign Dense Infill (Detail) to ROI #1 and Chunky Solid (Mixed) to ROI #2
      useSupportPainterStore.getState().assignRegionStack('roi-1', 'preset:dense-infill');
      useSupportPainterStore.getState().assignRegionStack('roi-2', 'preset:chunky-solid');

      const s = useSupportPainterStore.getState();
      assert.equal(JSON.stringify(s.slotConfigs[1]), slot1Before, 'Slot 1 config must not be mutated');
      const r1 = s.regions.find((r) => r.id === 'roi-1')!;
      const r2 = s.regions.find((r) => r.id === 'roi-2')!;
      assert.equal(r1.slotId, 1);
      assert.equal(r2.slotId, 1);
      assert.equal(r1.stackOverride?.presetId, 'dense-infill');
      assert.equal(r1.stackOverride?.supportPresetId, 'detail');
      assert.equal(r1.stackOverride?.autoBrace, false);
      assert.equal(r2.stackOverride?.presetId, 'chunky-solid');
      assert.equal(r2.stackOverride?.supportPresetId, 'structure');
      assert.equal(r2.stackOverride?.autoBrace, true);

      assert.equal(getRegionStackOptionValue(r1, s.slots, s.slotConfigs, s.savedPresets), 'preset:dense-infill');
      assert.equal(getRegionStackOptionValue(r2, s.slots, s.slotConfigs, s.savedPresets), 'preset:chunky-solid');

      const eff1 = resolveEffectiveRegionSlotConfig(r1, s.slotConfigs);
      const eff2 = resolveEffectiveRegionSlotConfig(r2, s.slotConfigs);
      assert.deepEqual(eff1.operations.map((o) => o.type), ['minima', 'infill']);
      assert.deepEqual(eff2.operations.map((o) => o.type), ['perimeter', 'infill', 'minima']);

      // Pipeline executes each ROI's own stack override
      const extracted = extractWorldRoiGeometry({
        mesh,
        regions: s.regions,
        overlayTreeManager: tree,
        getSlotForRegion: () => 1,
      });
      try {
        const res = executePipeline({
          worldGeometry: extracted.worldGeometry,
          slotConfigs: s.slotConfigs,
          regionFaceIndices: extracted.regionFaceIndices,
          regions: s.regions,
          fullMeshTopology: extracted.fullMeshTopology,
        });
        const r1Cands = res.acceptedCandidates.filter((c) => c.regionId === 'roi-1');
        const r2Cands = res.acceptedCandidates.filter((c) => c.regionId === 'roi-2');
        assert.ok(r1Cands.length > 0 && r2Cands.length > 0, 'Both ROIs must generate candidates');
        assert.equal(r1Cands.some((c) => c.stage === 'perimeter'), false, 'Dense Infill ROI #1 has no perimeter stage');
        assert.equal(r2Cands.some((c) => c.stage === 'perimeter'), true, 'Chunky Solid ROI #2 runs its perimeter stage');
      } finally {
        extracted.worldGeometry.dispose();
      }

      // Build uses each ROI's own autoBrace & supportPresetId
      const buildOut = buildSupportsFromPainter(modelId, mesh);
      assert.ok(buildOut.placedCount > 0);
      const snap = getSnapshot();
      const r1Braces = Object.values(snap.braces).filter((b) => b.roiId === 'roi-1');
      assert.equal(r1Braces.length, 0, 'Dense Infill ROI #1 has autoBrace=false -> 0 braces');
    } finally {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });

  it('3. ColorSlot.associatedBrush activates on slot/preset selection, preserves toolMode in Select, and preserves 0-EXTD default invariant', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('slot-brush-m3');

    // Default Custom Slot 10 brush is SmartFill planar 30 deg, and normalizing default returns undefined
    assert.deepEqual(getDefaultSlotBrush(10), { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30 });
    assert.equal(normalizeSlotAssociatedBrush(10, getDefaultSlotBrush(10)), undefined);
    assert.equal(painterSlotsMatchDefault(DEFAULT_COLOR_SLOTS), true);

    // Customize Slot 1 and Custom Slot 10 associated brushes
    store.updateSlot(1, { associatedBrush: { shape: 'sphere', radiusMm: 1.7 } });
    store.updateSlot(10, { associatedBrush: { shape: 'chalkLine', radiusMm: 0.9 } });
    assert.equal(painterSlotsMatchDefault(useSupportPainterStore.getState().slots), false);

    // Clicking Preset Brush for Slot 1 activates its customized Sphere 1.7mm brush
    useSupportPainterStore.getState().selectPresetBrush('heavy-anchor');
    assert.equal(useSupportPainterStore.getState().brush.shape, 'sphere');
    assert.equal(useSupportPainterStore.getState().brush.radiusMm, 1.7);

    // Selecting Custom Slot 10 while in Select mode activates Chalk Line 0.9mm AND preserves toolMode === 'select'
    useSupportPainterStore.getState().updateBrush({ toolMode: 'select' });
    useSupportPainterStore.getState().setActiveSlotId(10);
    assert.equal(useSupportPainterStore.getState().activeSlotId, 10);
    assert.equal(useSupportPainterStore.getState().brush.shape, 'chalkLine');
    assert.equal(useSupportPainterStore.getState().brush.radiusMm, 0.9);
    assert.equal(useSupportPainterStore.getState().brush.toolMode, 'select', 'toolMode must be preserved');

    // Resolving default slot brush after clearing associatedBrush returns slot default
    const cleared = normalizeSlotAssociatedBrush(1, getDefaultSlotBrush(1));
    assert.equal(cleared, undefined);
    assert.deepEqual(
      resolveSlotAssociatedBrush({ id: 1, associatedBrush: cleared }, 1),
      getDefaultSlotBrush(1),
    );
    assert.ok(createDefaultSlotConfigs()[10]);
  });
});
