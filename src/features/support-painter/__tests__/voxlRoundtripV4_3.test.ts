import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { buildSupportExportFromStores } from '@/features/scene/voxl/codec';
import { parseVoxlBinaryV2, serializeVoxlDocumentV2 } from '@/features/scene/voxl/codec-v2';
import type { BuildVoxlDocumentInput, VoxlRoiExtensionPayload } from '@/features/scene/voxl/types';
import {
  countVoxlChunks, meshLike, readVoxlChunkText, testInput, testModel, withFrozenClock,
} from '@/features/scene/voxl/__tests__/voxlTestSupport';
import { clearHistory } from '@/history/historyStore';
import { addRoot, addSupportEntity, getSnapshot, loadFromImportFormat, resetStore } from '@/supports/state';
import type { Roots, Trunk } from '@/supports/types';
import {
  DEFAULT_COLOR_SLOTS, OverlayTreeManager, createDefaultSlotConfigs, createDefaultSlotPipelineConfig,
  type ColorSlot, type ColorSlotIndex, type PaintRegion, type SerializedPaintRegion,
  type SlotBrushConfig, type SlotPipelineConfig, type VirtualIslandRegionMeta,
} from '../core';
import { PRESET_BRUSHES } from '../state/presetBrushes';
import {
  cloneColorSlots, cloneSlotConfigs, painterSlotConfigsMatchDefault, painterSlotsMatchDefault,
} from '../state/serialization';
import { peekOverlayTreeManager, useSupportPainterStore } from '../state/store';

const stripUndef = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const makeMeshAssets = (seed: number) => {
  const bytes = meshLike(seed);
  return { meshBytes: new Map([[0, bytes]]), sha256: new Map([[0, createHash('sha256').update(bytes).digest('hex')]]) };
};

const makeRegion = (
  id: string, modelId: string, faces: number[], slotId: ColorSlotIndex = 1, extra: Partial<PaintRegion> = {},
): PaintRegion => ({
  id, modelId, name: id, slotId, visible: true, locked: false, faceIds: new Set(faces),
  subTriangleCount: faces.length, surfaceAreaMm2: faces.length * 8, worldCenter: [0, 0, 12],
  minZ: 12, createdAt: 1700000003000, ...extra,
});

function seedTrunkSupport(id: string, modelId: string, roiId: string): void {
  const rootId = `root-${id}`;
  const root: Roots = {
    id: rootId, modelId, roiId, diameter: 2.0, diskHeight: 0.4, coneHeight: 0.6,
    transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
  };
  const trunk: Trunk = {
    id, modelId, roiId, typeId: 'trunk', rootId,
    segments: [{
      id: `seg-${id}`, diameter: 1.0,
      bottomJoint: { id: `j0-${id}`, pos: { x: 0, y: 0, z: 0 }, diameter: 1.0 },
      topJoint: { id: `j1-${id}`, pos: { x: 0, y: 0, z: 10 }, diameter: 1.0 },
    }],
  };
  addRoot(root);
  addSupportEntity('trunk', trunk);
}

const makeLegacy10Slots = (): ColorSlot[] => [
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

function makeLegacy10SlotConfigs(): Record<ColorSlotIndex, SlotPipelineConfig> {
  const cfgs = {} as Record<ColorSlotIndex, SlotPipelineConfig>;
  for (let i = 0; i <= 6; i++) cfgs[i as ColorSlotIndex] = createDefaultSlotPipelineConfig(i as ColorSlotIndex);
  const legacyCustom = createDefaultSlotPipelineConfig(10);
  for (const id of [7, 8, 9] as const) {
    cfgs[id] = { ...legacyCustom, slotId: id, operations: legacyCustom.operations.map((op) => ({ ...op, id: `slot-${id}-${op.type}` })) };
  }
  return cfgs;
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
  const parsed = await parseVoxlBinaryV2(await serializeVoxlDocumentV2(input, meshBytes, sha256));
  const parsedModel = parsed.document.models[0];
  const parsedExt = parsed.document.extensions?.['dragonfruit.roi'];
  assert.ok(parsedModel && parsedExt);

  const store = useSupportPainterStore.getState();
  store.setCurrentModelId(modelId);
  store.restoreModelData(modelId, {
    treeJson: parsedModel.supportPainterData ?? '', regions: parsedModel.supportPainterRegions ?? [],
    slots: parsedExt.slots, slotConfigs: parsedExt.slotConfigs ?? createDefaultSlotConfigs(),
    activeRegionId: parsedModel.supportPainterRegions?.[0]?.id ?? null,
  });
  store.restoreFromVoxl(modelId, parsedExt);
  if (restoreSupports) loadFromImportFormat(parsed.document.supports);
  return { parsed, parsedModel, parsedExt, restored: useSupportPainterStore.getState() };
}

const resetClean = () => {
  clearHistory(); resetStore(); useSupportPainterStore.getState().resetAllPainterState(); useSupportPainterStore.setState({ savedPresets: [] });
};

describe('Support Painter V4.3 VOXL roundtrip, legacy 10-slot migration, lock, virtual Islands ROI, and 0-EXTD invariant', () => {
  beforeEach(resetClean);
  afterEach(resetClean);

  it('1. roundtrips all 16 V4.3 slots, sidebarVisible, stackConfigured, associatedBrush, and custom stages without loss', async () => {
    const modelId = 'm-v43-16slots';
    const customBrush: SlotBrushConfig = { shape: 'stamp2d', stampKind: 'star', stampPoints: 5, stampInnerRatio: 0.45 };
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const tree = store.getOrCreateOverlayTreeManager(modelId);
    tree.paintMacroFacesBatch([0, 1], 'roi-med');
    tree.paintMacroFacesBatch([2, 3], 'roi-custom-1');
    store.addRegion(makeRegion('roi-med', modelId, [0, 1], 7));
    store.addRegion(makeRegion('roi-custom-1', modelId, [2, 3], 10));

    store.updateSlot(9, { sidebarVisible: false });
    store.updateSlot(10, { name: 'My Hero Custom', stackConfigured: true, associatedBrush: customBrush });
    while (useSupportPainterStore.getState().slotConfigs[10].operations.length > 0) {
      useSupportPainterStore.getState().removeSlotOperation(10, 0);
    }
    useSupportPainterStore.getState().updateSlotConfig(10, { supportPresetId: 'anchor', autoBrace: true });
    useSupportPainterStore.getState().addSlotOperation(10, 'infill', {
      label: 'Custom Hero Grid', presetId: 'anchor', infillPattern: 'grid',
      transferCurve: { type: 'linear', baseSpacingMm: 2.2, endSpacingMm: 2.2 },
    });

    const before = useSupportPainterStore.getState();
    const snapshot = before.snapshotModelData(modelId);
    assert.ok(snapshot);
    const expectedSlots = cloneColorSlots(before.slots);
    const expectedConfigs = cloneSlotConfigs(before.slotConfigs);
    const input = buildVoxlInput(modelId, snapshot.treeJson, snapshot.regions, {
      version: 1, slots: expectedSlots, activeSlotId: 10, slotConfigs: expectedConfigs,
    });
    resetClean();

    const { restored } = await roundtripAndRestore(modelId, input, 4301);
    assert.equal(restored.slots.length, 16);
    assert.equal(restored.activeSlotId, 10);
    assert.equal(restored.slots[9].sidebarVisible, false);
    assert.deepEqual([restored.slots[1].name, restored.slots[3].name, restored.slots[7].name, restored.slots[8].name, restored.slots[9].name], ['Heavy Anchor', 'Free Region', 'Medium Foundation', 'Snap Line', 'Perimeter Demo']);
    assert.deepEqual([restored.slots[10].name, restored.slots[10].stackConfigured, restored.slots[10].associatedBrush], ['My Hero Custom', true, customBrush]);
    for (let id = 11; id <= 15; id++) assert.deepEqual([restored.slots[id].name, restored.slots[id].stackConfigured], [`Custom Slot ${id - 9}`, false]);
    assert.deepEqual(stripUndef(restored.slotConfigs), stripUndef(expectedConfigs));
    assert.deepEqual([restored.regions.find((r) => r.id === 'roi-med')?.slotId, restored.regions.find((r) => r.id === 'roi-custom-1')?.slotId], [7, 10]);
  });

  it('2A. migrates untouched legacy V4.1/V4.2 10-slot .voxl payload: renames slots 1/3 and hydrates built-in slots 7..9', async () => {
    const modelId = 'm-v43-legacy-untouched';
    const tree = new OverlayTreeManager();
    tree.paintMacroFacesBatch([0], 'roi-anchor');
    tree.paintMacroFacesBatch([1], 'roi-detail');
    const legacyRegions: SerializedPaintRegion[] = [
      { id: 'roi-anchor', modelId, name: 'Anchor ROI', slotId: 1, visible: true, locked: false, faceIds: [0], subTriangleCount: 1, surfaceAreaMm2: 10, worldCenter: [0, 0, 10], minZ: 10, createdAt: 1700000001000 },
      { id: 'roi-detail', modelId, name: 'Detail ROI', slotId: 3, visible: true, locked: false, faceIds: [1], subTriangleCount: 1, surfaceAreaMm2: 10, worldCenter: [2, 0, 10], minZ: 10, createdAt: 1700000001001 },
    ];
    const input = buildVoxlInput(modelId, tree.serialize(2), legacyRegions, {
      version: 1, slots: makeLegacy10Slots(), activeSlotId: 3, slotConfigs: makeLegacy10SlotConfigs(),
    });
    tree.dispose();

    const { restored } = await roundtripAndRestore(modelId, input, 4302);
    assert.equal(restored.slots.length, 16);
    assert.deepEqual(
      [restored.slots[1].name, restored.slots[3].name, restored.slots[7].name, restored.slots[8].name, restored.slots[9].name],
      ['Heavy Anchor', 'Free Region', 'Medium Foundation', 'Snap Line', 'Perimeter Demo'],
    );
    assert.deepEqual([restored.slots[7].presetId, restored.slots[8].presetId, restored.slots[9].presetId], ['mixed-footing', 'path-follow', 'double-perimeter-demo']);
    assert.deepEqual([restored.slots[10].name, restored.slots[10].stackConfigured], ['Custom Slot 1', false]);
    for (const id of [7, 8, 9] as const) {
      assert.deepEqual(stripUndef(restored.slotConfigs[id]), stripUndef(createDefaultSlotPipelineConfig(id)));
    }
  });

  it('2B. migrates painted & customized legacy Slot 7 cleanly to Custom Slot 1 (slotId: 10) while hydrating Medium Foundation at slotId: 7', async () => {
    const modelId = 'm-v43-legacy-s7';
    const tree = new OverlayTreeManager();
    tree.paintMacroFacesBatch([4, 5], 'roi-legacy-s7');
    const legacyBrush: SlotBrushConfig = { shape: 'extraFill', smartFillMode: 'ridge', ridgeAngleDeg: 18, ridgeConvexity: 'convex' };
    const legacySlots = makeLegacy10Slots();
    legacySlots[7] = { ...legacySlots[7], name: 'Legacy Painted Custom', color: '#123456', associatedBrush: legacyBrush };
    const legacyConfigs = makeLegacy10SlotConfigs();
    legacyConfigs[7] = {
      slotId: 7, isBlocker: false, blockerBufferMm: 0.1, supportPresetId: 'anchor', autoBrace: true,
      operations: [{
        id: 'legacy-s7-op', type: 'infill', enabled: true, label: 'Legacy S7 Honeycomb', presetId: 'anchor',
        infillPattern: 'honeycomb', transferCurve: { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 },
        suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true },
      }],
    };
    const legacyRegions: SerializedPaintRegion[] = [{
      id: 'roi-legacy-s7', modelId, name: 'Legacy Slot 7 Zone', slotId: 7, visible: true, locked: false,
      faceIds: [4, 5], subTriangleCount: 2, surfaceAreaMm2: 24, worldCenter: [0, 0, 11], minZ: 11, createdAt: 1700000001100,
    }];
    const input = buildVoxlInput(modelId, tree.serialize(6), legacyRegions, {
      version: 1, slots: legacySlots, activeSlotId: 7, slotConfigs: legacyConfigs,
    });
    tree.dispose();

    const { restored } = await roundtripAndRestore(modelId, input, 4303);
    assert.deepEqual([restored.slots[7].name, restored.slots[7].presetId], ['Medium Foundation', 'mixed-footing']);
    assert.deepEqual(stripUndef(restored.slotConfigs[7]), stripUndef(createDefaultSlotPipelineConfig(7)));
    assert.deepEqual(
      [restored.slots[10].name, restored.slots[10].color, restored.slots[10].stackConfigured, restored.slots[10].associatedBrush],
      ['Legacy Painted Custom', '#123456', true, legacyBrush],
    );
    assert.deepEqual(
      [restored.slotConfigs[10].slotId, restored.slotConfigs[10].supportPresetId, restored.slotConfigs[10].operations[0]?.label],
      [10, 'anchor', 'Legacy S7 Honeycomb'],
    );
    assert.equal(restored.activeSlotId, 10);
    assert.equal(restored.regions.find((r) => r.id === 'roi-legacy-s7')?.slotId, 10);
  });

  it('3. roundtrips locked ROI and preserves deletion protection via removeRegionWithSupports after reload', async () => {
    const modelId = 'm-v43-locked';
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const tree = store.getOrCreateOverlayTreeManager(modelId);
    tree.paintMacroFacesBatch([0, 1], 'roi-locked');
    tree.paintMacroFacesBatch([2, 3], 'roi-unlocked');
    store.addRegion(makeRegion('roi-locked', modelId, [0, 1], 1, { locked: true }));
    store.addRegion(makeRegion('roi-unlocked', modelId, [2, 3], 2, { locked: false }));
    seedTrunkSupport('trunk-locked', modelId, 'roi-locked');
    seedTrunkSupport('trunk-unlocked', modelId, 'roi-unlocked');

    const before = useSupportPainterStore.getState();
    const snapshot = before.snapshotModelData(modelId);
    assert.ok(snapshot);
    const input = buildVoxlInput(modelId, snapshot.treeJson, snapshot.regions, {
      version: 1, slots: cloneColorSlots(before.slots), activeSlotId: before.activeSlotId, slotConfigs: cloneSlotConfigs(before.slotConfigs),
    }, true);
    resetClean();

    const { restored } = await roundtripAndRestore(modelId, input, 4304, true);
    assert.equal(restored.regions.find((r) => r.id === 'roi-locked')?.locked, true);
    assert.equal(restored.regions.find((r) => r.id === 'roi-unlocked')?.locked, false);

    useSupportPainterStore.getState().removeRegionWithSupports('roi-locked', modelId);
    assert.ok(useSupportPainterStore.getState().regions.some((r) => r.id === 'roi-locked'));
    assert.ok(getSnapshot().trunks['trunk-locked']);
    assert.deepEqual(peekOverlayTreeManager(modelId)?.getRegionsForFace(0), ['roi-locked']);

    useSupportPainterStore.getState().removeRegionWithSupports('roi-unlocked', modelId);
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.id === 'roi-unlocked'), false);
    assert.equal(getSnapshot().trunks['trunk-unlocked'], undefined);
    assert.ok(useSupportPainterStore.getState().regions.some((r) => r.id === 'roi-locked'));
    assert.ok(getSnapshot().trunks['trunk-locked']);
  });

  it('4. roundtrips virtual Islands ROI with linked supports and cascade-deletes all linked supports on removal', async () => {
    const modelId = 'm-v43-islands-roi';
    const meta: VirtualIslandRegionMeta = {
      includeCoincident: true, includeMinima: true, includeVoxel: false,
      supportPresetId: 'detail', suppressionMm: 1.5, tipCount: 2,
    };
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    store.getOrCreateOverlayTreeManager(modelId).paintMacroFacesBatch([0], 'roi-painted');
    store.addRegion(makeRegion('roi-painted', modelId, [0], 7));
    store.addRegion({
      id: 'roi-islands', modelId, name: 'Islands', slotId: 3, kind: 'islands', virtualIslandMeta: meta,
      visible: true, locked: false, faceIds: new Set<number>(), subTriangleCount: 0, surfaceAreaMm2: 0,
      worldCenter: [1.5, -2.5, 9.0], minZ: 9.0, createdAt: 1700000004000,
    });
    seedTrunkSupport('trunk-isl-1', modelId, 'roi-islands');
    seedTrunkSupport('trunk-isl-2', modelId, 'roi-islands');
    seedTrunkSupport('trunk-paint-1', modelId, 'roi-painted');

    const before = useSupportPainterStore.getState();
    const snapshot = before.snapshotModelData(modelId);
    assert.ok(snapshot);
    const input = buildVoxlInput(modelId, snapshot.treeJson, snapshot.regions, {
      version: 1, slots: cloneColorSlots(before.slots), activeSlotId: before.activeSlotId, slotConfigs: cloneSlotConfigs(before.slotConfigs),
    }, true);
    resetClean();

    const { restored } = await roundtripAndRestore(modelId, input, 4305, true);
    const reloaded = restored.regions.find((r) => r.id === 'roi-islands');
    assert.ok(reloaded);
    assert.deepEqual([reloaded.kind, reloaded.faceIds.size, reloaded.subTriangleCount, reloaded.surfaceAreaMm2], ['islands', 0, 0, 0]);
    assert.deepEqual(reloaded.virtualIslandMeta, meta);
    assert.deepEqual([getSnapshot().trunks['trunk-isl-1']?.roiId, getSnapshot().trunks['trunk-isl-2']?.roiId], ['roi-islands', 'roi-islands']);

    useSupportPainterStore.getState().removeRegionWithSupports('roi-islands', modelId);
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.id === 'roi-islands'), false);
    const after = getSnapshot();
    assert.deepEqual([after.trunks['trunk-isl-1'], after.trunks['trunk-isl-2'], after.roots['root-trunk-isl-1'], after.roots['root-trunk-isl-2']], [undefined, undefined, undefined, undefined]);
    assert.ok(after.trunks['trunk-paint-1'] && after.roots['root-trunk-paint-1']);
  });

  it('5. emits 0 EXTD chunks and byte-identical .voxl for unpainted default 16-slot V4.3 state', async () => {
    const modelId = 'm-v43-unpainted';
    useSupportPainterStore.getState().setCurrentModelId(modelId);
    assert.equal(DEFAULT_COLOR_SLOTS.length, 16);
    assert.equal(PRESET_BRUSHES.length, 10);
    for (const pb of PRESET_BRUSHES) useSupportPainterStore.getState().selectPresetBrush(pb.id);

    const fresh = useSupportPainterStore.getState();
    const snapshot = fresh.snapshotModelData(modelId);
    const hasPaintData = snapshot !== null || !painterSlotsMatchDefault(fresh.slots) || !painterSlotConfigsMatchDefault(fresh.slotConfigs);
    assert.deepEqual([fresh.slots.length, snapshot, hasPaintData], [16, null, false]);

    const { meshBytes, sha256 } = makeMeshAssets(4306);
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
