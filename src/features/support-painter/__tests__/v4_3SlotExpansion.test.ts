import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  BUILT_IN_SLOT_MAX_ID,
  DEFAULT_COLOR_SLOTS,
  FIRST_CUSTOM_SLOT_ID,
  createDefaultSlotConfigs,
  createDefaultSlotPipelineConfig,
  isBuiltInColorSlotId,
  type ColorSlot,
  type ColorSlotIndex,
  type PaintRegion,
  type SlotPipelineConfig,
} from '../core/types';
import {
  BUILT_IN_PAINTER_PRESETS,
  PRESET_BRUSHES,
  getPresetBrushById,
} from '../state/presetBrushes';
import {
  cloneModelSnapshotWithIdRemap,
  clonePaintRegion,
  deserializePaintRegions,
  painterSlotConfigsMatchDefault,
  painterSlotsMatchDefault,
  serializePaintRegions,
  type SupportPainterModelSnapshot,
  type SupportPainterVoxlExtensionPayload,
} from '../state/serialization';
import { useSupportPainterStore } from '../state/store';
import { makeTransientStrokeId, parseTransientStrokeSlotId } from '../state/topologyReconciler';

function makeLegacy10Slots(): ColorSlot[] {
  return [
    { id: 0, name: 'Support Blocker', color: '#EF4444', isBlocker: true, visible: true, locked: false, presetId: null, blockerBufferMm: 0.1 },
    { id: 1, name: 'Base & Anchor', color: '#3B82F6', isBlocker: false, visible: true, locked: false, presetId: 'anchor' },
    { id: 2, name: 'Structure', color: '#10B981', isBlocker: false, visible: true, locked: false, presetId: 'structure' },
    { id: 3, name: 'Detail', color: '#F59E0B', isBlocker: false, visible: true, locked: false, presetId: 'detail' },
    { id: 4, name: 'Path Follow', color: '#8B5CF6', isBlocker: false, visible: true, locked: false, presetId: 'path-follow' },
    { id: 5, name: 'Contour', color: '#EC4899', isBlocker: false, visible: true, locked: false, presetId: 'contour' },
    { id: 6, name: 'Crevice', color: '#14B8A6', isBlocker: false, visible: true, locked: false, presetId: 'crevice' },
    { id: 7, name: 'Custom Slot 7', color: '#6366F1', isBlocker: false, visible: true, locked: false, presetId: null },
    { id: 8, name: 'Custom Slot 8', color: '#84CC16', isBlocker: false, visible: true, locked: false, presetId: null },
    { id: 9, name: 'Custom Slot 9', color: '#F97316', isBlocker: false, visible: true, locked: false, presetId: null },
  ];
}

function makeLegacy10SlotConfigs(): Record<ColorSlotIndex, SlotPipelineConfig> {
  const cfgs = {} as Record<ColorSlotIndex, SlotPipelineConfig>;
  for (let i = 0; i <= 6; i++) {
    cfgs[i as ColorSlotIndex] = createDefaultSlotPipelineConfig(i as ColorSlotIndex);
  }
  const legacyCustom = createDefaultSlotPipelineConfig(10);
  for (const id of [7, 8, 9] as const) {
    cfgs[id] = {
      ...legacyCustom,
      slotId: id,
      operations: legacyCustom.operations.map((op) => ({ ...op, id: `slot-${id}-${op.type}` })),
    };
  }
  return cfgs;
}

describe('V4.3-C1: 16-slot expansion, new presets, 2-digit parsing, and legacy 10-slot migration', () => {
  beforeEach(() => {
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('defines 16 slots (0..15), exact PRESET_BRUSHES visual order, fresh defaults, and legacy aliases', () => {
    assert.equal(BUILT_IN_SLOT_MAX_ID, 9);
    assert.equal(FIRST_CUSTOM_SLOT_ID, 10);
    assert.equal(DEFAULT_COLOR_SLOTS.length, 16);

    for (let i = 0; i < 16; i++) {
      const slot = DEFAULT_COLOR_SLOTS[i];
      assert.equal(slot.id, i);
      assert.equal(slot.sidebarVisible, true);
      assert.equal(isBuiltInColorSlotId(slot.id), i <= 9);
      if (i >= 10) {
        assert.equal(slot.name, `Custom Slot ${i - 9}`);
        assert.equal(slot.presetId, null);
        assert.equal(slot.stackConfigured, false);
      }
    }

    assert.deepEqual(
      PRESET_BRUSHES.map((p) => p.id),
      [
        'medium-foundation',
        'structure',
        'path-follow',
        'snap-line',
        'contour',
        'crevice',
        'perimeter-demo',
        'free-region',
        'heavy-anchor',
        'support-blocker',
      ],
    );

    const med = getPresetBrushById('medium-foundation')!;
    assert.equal(med.slotId, 7);
    assert.equal(med.stackPresetId, 'mixed-footing');
    assert.deepEqual(med.brush, { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30 });

    const snap = getPresetBrushById('snap-line')!;
    assert.equal(snap.slotId, 8);
    assert.equal(snap.stackPresetId, 'path-follow');
    assert.deepEqual(snap.brush, { shape: 'chalkLine', radiusMm: 0.3 });

    const demo = getPresetBrushById('perimeter-demo')!;
    assert.equal(demo.slotId, 9);
    assert.equal(demo.stackPresetId, 'double-perimeter-demo');
    assert.deepEqual(demo.brush, { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30 });

    // Legacy aliases resolve cleanly
    assert.equal(getPresetBrushById('base-anchor')?.id, 'heavy-anchor');
    assert.equal(getPresetBrushById('detail')?.id, 'free-region');

    // Fresh store defaults to Medium Foundation (Slot 7)
    const fresh = useSupportPainterStore.getState();
    assert.equal(fresh.activeSlotId, 7);
    assert.equal(fresh.activePresetBrushId, 'medium-foundation');
    assert.equal(fresh.activeBrushName, 'Medium Foundation');
  });

  it('constructs mixed-footing and double-perimeter-demo with exact stage specs and unique deterministic IDs', () => {
    const configs = createDefaultSlotConfigs();
    assert.equal(Object.keys(BUILT_IN_PAINTER_PRESETS).length, 12);

    // Slot 7 -> mixed-footing
    const mf = configs[7];
    assert.equal(mf.supportPresetId, 'structure');
    assert.equal(mf.autoBrace, true);
    assert.deepEqual(mf.operations.map((o) => o.id), ['slot-7-minima', 'slot-7-perimeter', 'slot-7-infill']);
    assert.equal(mf.operations[0].transferCurve.baseSpacingMm, 1.0);
    assert.equal(mf.operations[0].transferCurve.endSpacingMm, 1.0);
    assert.equal(mf.operations[0].presetId, 'detail');
    assert.deepEqual(mf.operations[0].suppression, {
      scope: 'current',
      suppressMinima: false,
      suppressPerimeter: false,
      suppressInfill: true,
      radiusMultiplier: 1.0,
    });
    assert.equal(mf.operations[1].transferCurve.baseSpacingMm, 2.0);
    assert.equal(mf.operations[1].placementMode, 'boundary');
    assert.equal(mf.operations[1].insetDistanceMm, 0.4);
    assert.equal(mf.operations[1].presetId, 'structure');
    assert.equal(mf.operations[2].transferCurve.baseSpacingMm, 3.5);
    assert.equal(mf.operations[2].infillPattern, 'poisson');
    assert.equal(mf.operations[2].insetMarginMm, 0.5);
    assert.equal(mf.operations[2].presetId, 'structure');

    // Slot 9 -> double-perimeter-demo (Decision D2)
    const dp = configs[9];
    assert.equal(dp.supportPresetId, 'detail');
    assert.equal(dp.autoBrace, false);
    assert.deepEqual(dp.operations.map((o) => o.id), ['slot-9-perimeter', 'slot-9-perimeter-2', 'slot-9-infill']);

    const [p1, p2, inf] = dp.operations;
    assert.equal(p1.transferCurve.type, 'linear');
    assert.equal(p1.transferCurve.baseSpacingMm, 0.6);
    assert.equal(p1.transferCurve.endSpacingMm, 2.0);
    assert.equal(p1.placementMode, 'boundary');
    assert.equal(p1.insetDistanceMm, 0.2);
    assert.equal(p1.presetId, 'detail');
    assert.deepEqual(p1.suppression, {
      scope: 'current',
      suppressMinima: false,
      suppressPerimeter: false,
      suppressInfill: true,
      radiusMultiplier: 0.9,
    });

    assert.equal(p2.transferCurve.baseSpacingMm, 1.0);
    assert.equal(p2.transferCurve.endSpacingMm, 1.0);
    assert.equal(p2.placementMode, 'boundary');
    assert.equal(p2.insetDistanceMm, 1.0);
    assert.equal(p2.wrapFraction, 0.25);
    assert.equal(p2.presetId, 'structure');
    assert.deepEqual(p2.suppression, {
      scope: 'current',
      suppressMinima: false,
      suppressPerimeter: false,
      suppressInfill: true,
      radiusMultiplier: 0.9,
    });

    assert.equal(inf.transferCurve.baseSpacingMm, 3.5);
    assert.equal(inf.transferCurve.endSpacingMm, 3.5);
    assert.equal(inf.infillPattern, 'honeycomb');
    assert.equal(inf.insetMarginMm, 0.5);
    assert.equal(inf.presetId, 'detail');
    assert.deepEqual(inf.suppression, {
      scope: 'current',
      suppressMinima: false,
      suppressPerimeter: false,
      suppressInfill: true,
      radiusMultiplier: 0.85,
    });
  });

  it('parses 2-digit transient stroke IDs (10..15) and assigns ROIs to 2-digit custom slots', () => {
    for (const id of [0, 7, 9, 10, 11, 12, 13, 14, 15] as const) {
      const strokeId = makeTransientStrokeId(id);
      assert.equal(parseTransientStrokeSlotId(strokeId), id);
    }
    assert.equal(parseTransientStrokeSlotId('__stroke__:16:abc'), null);
    assert.equal(parseTransientStrokeSlotId('__stroke__:100:abc'), null);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-2digit');
    store.addRegion({
      id: 'roi-2digit',
      modelId: 'm-2digit',
      name: 'Custom ROI',
      slotId: 7,
      visible: true,
      locked: false,
      faceIds: new Set([0, 1]),
      subTriangleCount: 2,
      surfaceAreaMm2: 4.0,
      createdAt: 1,
    });

    store.assignRegionStack('roi-2digit', 'slot:12');
    assert.equal(useSupportPainterStore.getState().regions[0].slotId, 12);

    store.assignRegionStack('roi-2digit', '15');
    assert.equal(useSupportPainterStore.getState().regions[0].slotId, 15);
  });

  it('migrates untouched legacy 10-slot saves to V4.3 built-ins and upgrades Slot 1 & Slot 3 names', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-legacy-untouched');

    const legacySlots = makeLegacy10Slots();
    const legacyConfigs = makeLegacy10SlotConfigs();
    const snapshot: SupportPainterModelSnapshot = {
      treeJson: '',
      regions: [],
      slots: legacySlots,
      slotConfigs: legacyConfigs,
      activeRegionId: null,
    };
    const voxlExt: SupportPainterVoxlExtensionPayload = {
      version: 1,
      slots: legacySlots,
      slotConfigs: legacyConfigs,
      activeSlotId: 1,
    };

    store.restoreModelData('m-legacy-untouched', snapshot);
    store.restoreFromVoxl('m-legacy-untouched', voxlExt);

    const restored = useSupportPainterStore.getState();
    assert.equal(restored.slots.length, 16);
    assert.equal(restored.slots[1].name, 'Heavy Anchor');
    assert.equal(restored.slots[3].name, 'Free Region');
    assert.equal(restored.slots[7].name, 'Medium Foundation');
    assert.equal(restored.slots[7].presetId, 'mixed-footing');
    assert.equal(restored.slots[8].name, 'Snap Line');
    assert.equal(restored.slots[8].presetId, 'path-follow');
    assert.equal(restored.slots[9].name, 'Perimeter Demo');
    assert.equal(restored.slots[9].presetId, 'double-perimeter-demo');
    assert.equal(restored.slots[10].name, 'Custom Slot 1');
    assert.equal(restored.slots[10].stackConfigured, false);
    assert.equal(painterSlotsMatchDefault(restored.slots), true);
    assert.equal(painterSlotConfigsMatchDefault(restored.slotConfigs), true);
  });

  it('migrates painted/customized legacy Slots 7..8 to Custom Slots 10..11 across restoreModelData and restoreFromVoxl', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-legacy-used');

    const legacySlots = makeLegacy10Slots();
    legacySlots[8] = { ...legacySlots[8], name: 'Wing Pegs', associatedBrush: { shape: 'sphere', radiusMm: 1.2 } };
    const legacyConfigs = makeLegacy10SlotConfigs();
    legacyConfigs[7] = {
      ...legacyConfigs[7],
      operations: legacyConfigs[7].operations.map((op) => ({
        ...op,
        transferCurve: { ...op.transferCurve, baseSpacingMm: 1.5, endSpacingMm: 1.5 },
      })),
    };

    const legacyRegions = [
      {
        id: 'roi-leg-7',
        modelId: 'm-legacy-used',
        name: 'Legacy Slot 7 Paint',
        slotId: 7 as ColorSlotIndex,
        visible: true,
        locked: false,
        faceIds: [0, 1],
        subTriangleCount: 2,
        surfaceAreaMm2: 3.0,
        createdAt: 100,
      },
    ];

    const voxlExt: SupportPainterVoxlExtensionPayload = {
      version: 1,
      slots: legacySlots,
      slotConfigs: legacyConfigs,
      activeSlotId: 7,
    };

    // Full VOXL restore sequence (restoreModelData followed by restoreFromVoxl)
    store.restoreModelData('m-legacy-used', {
      treeJson: '',
      regions: legacyRegions,
      slots: legacySlots,
      slotConfigs: legacyConfigs,
      activeRegionId: 'roi-leg-7',
    });
    store.restoreFromVoxl('m-legacy-used', voxlExt);

    const restored = useSupportPainterStore.getState();
    assert.equal(restored.regions[0].slotId, 10);
    assert.equal(restored.activeSlotId, 10);
    assert.equal(restored.slots[7].name, 'Medium Foundation');
    assert.equal(restored.slots[8].name, 'Snap Line');
    assert.equal(restored.slots[9].name, 'Perimeter Demo');
    assert.equal(restored.slots[10].name, 'Custom Slot 1');
    assert.equal(restored.slots[10].stackConfigured, true);
    assert.equal(restored.slotConfigs[10].operations[0].transferCurve.baseSpacingMm, 1.5);
    assert.equal(restored.slots[11].name, 'Wing Pegs');
    assert.equal(restored.slots[11].stackConfigured, true);
    assert.deepEqual(restored.slots[11].associatedBrush, { shape: 'sphere', radiusMm: 1.2 });
    assert.equal(restored.slots[12].stackConfigured, false);

    // Also verify standalone restoreFromVoxl remaps unmigrated legacy regions
    useSupportPainterStore.getState().resetAllPainterState();
    const fresh = useSupportPainterStore.getState();
    fresh.setCurrentModelId('m-standalone');
    fresh.restoreModelData('m-standalone', {
      treeJson: '',
      regions: [{ ...legacyRegions[0], modelId: 'm-standalone' }],
      slots: [],
      slotConfigs: createDefaultSlotConfigs(),
      activeRegionId: 'roi-leg-7',
    });
    assert.equal(useSupportPainterStore.getState().regions[0].slotId, 7);
    fresh.restoreFromVoxl('m-standalone', voxlExt);
    const afterStandalone = useSupportPainterStore.getState();
    assert.equal(afterStandalone.regions[0].slotId, 10);
    assert.equal(afterStandalone.activeSlotId, 10);
    assert.equal(afterStandalone.slots[10].name, 'Custom Slot 1');
  });

  it('preserves PaintRegion.kind and virtualIslandMeta across clone, serialize, deserialize, and remap, and keeps unpainted snapshot null', () => {
    const virtualRegion: PaintRegion = {
      id: 'roi-virtual-islands',
      modelId: 'm-virtual',
      name: 'Auto Islands',
      slotId: 7,
      kind: 'islands',
      virtualIslandMeta: {
        includeCoincident: true,
        includeMinima: true,
        includeVoxel: false,
        supportPresetId: 'detail',
        suppressionMm: 1.25,
        tipCount: 14,
      },
      visible: true,
      locked: false,
      faceIds: new Set<number>(),
      subTriangleCount: 0,
      surfaceAreaMm2: 0,
      createdAt: 42,
    };

    const cloned = clonePaintRegion(virtualRegion);
    assert.equal(cloned.kind, 'islands');
    assert.deepEqual(cloned.virtualIslandMeta, virtualRegion.virtualIslandMeta);
    assert.notEqual(cloned.virtualIslandMeta, virtualRegion.virtualIslandMeta);

    const roundtripped = deserializePaintRegions(serializePaintRegions([virtualRegion]), 'm-virtual')[0];
    assert.equal(roundtripped.kind, 'islands');
    assert.deepEqual(roundtripped.virtualIslandMeta, virtualRegion.virtualIslandMeta);

    const remapped = cloneModelSnapshotWithIdRemap({
      treeJson: '',
      regions: serializePaintRegions([virtualRegion]),
      slots: DEFAULT_COLOR_SLOTS,
      slotConfigs: createDefaultSlotConfigs(),
      activeRegionId: virtualRegion.id,
    }, 'm-virtual-copy');
    assert.equal(remapped.regions[0].kind, 'islands');
    assert.deepEqual(remapped.regions[0].virtualIslandMeta, virtualRegion.virtualIslandMeta);

    // Unpainted default returns null even after selecting every preset brush
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-unpainted-v43');
    for (const pb of PRESET_BRUSHES) useSupportPainterStore.getState().selectPresetBrush(pb.id);
    assert.equal(useSupportPainterStore.getState().snapshotModelData('m-unpainted-v43'), null);
  });
});
