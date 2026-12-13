import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';

import { parseVoxlBinaryV2, serializeVoxlDocumentV2 } from '@/features/scene/voxl/codec-v2';
import type { BuildVoxlDocumentInput, VoxlRoiExtensionPayload } from '@/features/scene/voxl/types';
import {
  countVoxlChunks, meshLike, readVoxlChunkText, testInput, testModel, withFrozenClock,
} from '@/features/scene/voxl/__tests__/voxlTestSupport';
import {
  DEFAULT_COLOR_SLOTS, OverlayTreeManager, createDefaultSlotConfigs,
  type ColorSlot, type ColorSlotIndex, type PaintRegion, type SerializedPaintRegion, type SlotBrushConfig,
} from '../core';
import { executePipeline, extractWorldRoiGeometry } from '../engine';
import { PRESET_BRUSHES, getDefaultSlotBrush, resolveSlotAssociatedBrush } from '../state/presetBrushes';
import { buildRoiStackDropdownOptions, getRegionStackOptionValue, resolveEffectiveRegionSlotConfig } from '../state/roiStackOptions';
import { cloneColorSlots, cloneSlotConfigs, painterSlotConfigsMatchDefault, painterSlotsMatchDefault } from '../state/serialization';
import { peekOverlayTreeManager, useSupportPainterStore } from '../state/store';

const stripUndef = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const identityT = (d: { message?: string; id?: string }) => d.message ?? d.id ?? '';
const makeMeshAssets = (seed: number) => {
  const bytes = meshLike(seed);
  return { meshBytes: new Map([[0, bytes]]), sha256: new Map([[0, createHash('sha256').update(bytes).digest('hex')]]) };
};

function createThreeFlatPatchesMesh() {
  const positions: number[] = [];
  const indices: number[] = [];
  const addPatch = (x0: number): number[] => {
    const base = positions.length / 3;
    const faces: number[] = [];
    for (let r = 0; r <= 2; r++) for (let c = 0; c <= 2; c++) positions.push(x0 + c * 4, -4 + r * 4, 14);
    for (let r = 0; r < 2; r++) for (let c = 0; c < 2; c++) {
      const a = base + r * 3 + c, b = a + 1, d = a + 3, e = d + 1;
      faces.push(indices.length / 3); indices.push(a, d, b);
      faces.push(indices.length / 3); indices.push(b, d, e);
    }
    return faces;
  };
  const [patchA, patchB, patchC] = [-24, -4, 16].map(addPatch);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return { mesh, patchA, patchB, patchC };
}

const makeRegion = (id: string, modelId: string, faces: number[], slotId: ColorSlotIndex = 1): PaintRegion => ({
  id, modelId, name: id, slotId, visible: true, locked: false, faceIds: new Set(faces),
  subTriangleCount: faces.length, surfaceAreaMm2: 64, worldCenter: [0, 0, 14], minZ: 14, createdAt: 1700000002000,
});

async function roundtripAndRestore(modelId: string, input: BuildVoxlDocumentInput, seed: number) {
  const { meshBytes, sha256 } = makeMeshAssets(seed);
  const parsed = await parseVoxlBinaryV2(await serializeVoxlDocumentV2(input, meshBytes, sha256));
  const parsedModel = parsed.document.models[0];
  const parsedExt = parsed.document.extensions?.['dragonfruit.roi'];
  assert.ok(parsedModel && parsedExt);

  const store = useSupportPainterStore.getState();
  store.setCurrentModelId(modelId);
  store.restoreModelData(modelId, {
    treeJson: parsedModel.supportPainterData ?? '',
    regions: parsedModel.supportPainterRegions ?? [],
    slots: parsedExt.slots,
    slotConfigs: parsedExt.slotConfigs ?? createDefaultSlotConfigs(),
    activeRegionId: parsedModel.supportPainterRegions?.[0]?.id ?? null,
  });
  store.restoreFromVoxl(modelId, parsedExt);
  return { parsedModel, parsedExt, restored: useSupportPainterStore.getState() };
}

const resetClean = () => {
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.setState({ savedPresets: [] });
};

describe('Support Painter V4.2 VOXL roundtrip, self-contained stackOverride, associatedBrush, and legacy compat', () => {
  beforeEach(resetClean);
  afterEach(resetClean);

  it('1. roundtrips PaintRegion.stackOverride losslessly across machines with empty local savedPresets and executes cleanly', async () => {
    const modelId = 'm-v42-stack-override';
    const { mesh, patchA, patchB, patchC } = createThreeFlatPatchesMesh();
    try {
      const store = useSupportPainterStore.getState();
      store.setCurrentModelId(modelId);
      const tree = store.getOrCreateOverlayTreeManager(modelId);
      for (const [id, faces] of [['roi-dense', patchA], ['roi-chunky', patchB], ['roi-hero', patchC]] as const) {
        tree.paintMacroFacesBatch(faces, id);
        store.addRegion(makeRegion(id, modelId, faces, 1));
      }

      while (useSupportPainterStore.getState().slotConfigs[8].operations.length > 0) {
        useSupportPainterStore.getState().removeSlotOperation(8, 0);
      }
      store.updateSlotConfig(8, { supportPresetId: 'anchor', autoBrace: true });
      store.addSlotOperation(8, 'infill', {
        label: 'Hero Grid Infill', presetId: 'anchor', infillPattern: 'grid',
        transferCurve: { type: 'linear', baseSpacingMm: 2.5, endSpacingMm: 2.5 },
      });
      const customPreset = useSupportPainterStore.getState().saveSlotAsCustomPreset(8, 'My Hero Stack');
      assert.ok(customPreset);

      useSupportPainterStore.getState().assignRegionStack('roi-dense', 'preset:dense-infill');
      useSupportPainterStore.getState().assignRegionStack('roi-chunky', 'preset:chunky-solid');
      useSupportPainterStore.getState().assignRegionStack('roi-hero', `preset:${customPreset.id}`);

      const before = useSupportPainterStore.getState();
      const [bDense, bChunky, bHero] = ['roi-dense', 'roi-chunky', 'roi-hero'].map(
        (id) => before.regions.find((r) => r.id === id)!.stackOverride,
      );
      assert.ok(bDense && bChunky && bHero);
      assert.equal(bHero.presetName, 'My Hero Stack');

      const snapshot = before.snapshotModelData(modelId);
      assert.ok(snapshot);
      useSupportPainterStore.getState().deleteCustomPreset(customPreset.id);
      resetClean();

      const { restored } = await roundtripAndRestore(modelId, {
        ...testInput([testModel(modelId, { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' }, supportPainterData: snapshot.treeJson, supportPainterRegions: snapshot.regions })]),
        activeModelId: modelId,
        extensions: { 'dragonfruit.roi': { version: 1, slots: cloneColorSlots(before.slots), activeSlotId: before.activeSlotId, slotConfigs: cloneSlotConfigs(before.slotConfigs) } },
      }, 4201);

      assert.equal(restored.savedPresets.length, 0);
      const [rDense, rChunky, rHero] = ['roi-dense', 'roi-chunky', 'roi-hero'].map((id) => restored.regions.find((r) => r.id === id)!);
      assert.deepEqual(stripUndef(rDense.stackOverride), stripUndef(bDense));
      assert.deepEqual(stripUndef(rChunky.stackOverride), stripUndef(bChunky));
      assert.deepEqual(stripUndef(rHero.stackOverride), stripUndef(bHero));
      assert.deepEqual(
        [rHero.stackOverride?.presetId, rHero.stackOverride?.presetName, rHero.stackOverride?.supportPresetId, rHero.stackOverride?.autoBrace],
        [customPreset.id, 'My Hero Stack', 'anchor', true],
      );

      const heroOpts = buildRoiStackDropdownOptions(restored.slots, restored.slotConfigs, restored.savedPresets, rHero, identityT);
      assert.equal(heroOpts.some((o) => o.value === `preset:${customPreset.id}` && o.label === 'My Hero Stack'), true);

      const restoredTree = peekOverlayTreeManager(modelId);
      assert.ok(restoredTree);
      const extracted = extractWorldRoiGeometry({ mesh, regions: restored.regions, overlayTreeManager: restoredTree, getSlotForRegion: () => 1 });
      try {
        const res = executePipeline({
          worldGeometry: extracted.worldGeometry, slotConfigs: restored.slotConfigs,
          regionFaceIndices: extracted.regionFaceIndices, regions: restored.regions, fullMeshTopology: extracted.fullMeshTopology,
        });
        const denseCands = res.acceptedCandidates.filter((c) => c.regionId === 'roi-dense');
        const chunkyCands = res.acceptedCandidates.filter((c) => c.regionId === 'roi-chunky');
        const heroCands = res.acceptedCandidates.filter((c) => c.regionId === 'roi-hero');
        assert.ok(denseCands.length > 0 && chunkyCands.length > 0 && heroCands.length > 0);
        assert.equal(denseCands.some((c) => c.stage === 'perimeter'), false);
        assert.equal(chunkyCands.some((c) => c.stage === 'perimeter'), true);
        assert.equal(heroCands.every((c) => c.stage === 'infill' && c.presetId === 'anchor'), true);
      } finally { extracted.worldGeometry.dispose(); }
    } finally {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });

  it('2. roundtrips ColorSlot.associatedBrush losslessly and preserves 0-EXTD unpainted default invariant', async () => {
    const modelId = 'm-v42-slot-brushes';
    const slot1Brush: SlotBrushConfig = { shape: 'stamp2d', stampKind: 'star', stampPoints: 5, stampInnerRatio: 0.45 };
    const slot7Brush: SlotBrushConfig = { shape: 'extraFill', smartFillMode: 'ridge', ridgeAngleDeg: 10, ridgeConvexity: 'convex' };

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    store.updateSlot(1, { associatedBrush: slot1Brush });
    store.updateSlot(7, { associatedBrush: slot7Brush });
    const modified = useSupportPainterStore.getState();
    assert.equal(painterSlotsMatchDefault(modified.slots), false);

    resetClean();
    const { restored } = await roundtripAndRestore(modelId, {
      ...testInput([testModel(modelId, { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } })]),
      activeModelId: modelId,
      extensions: { 'dragonfruit.roi': { version: 1, slots: cloneColorSlots(modified.slots), activeSlotId: 7, slotConfigs: cloneSlotConfigs(modified.slotConfigs) } },
    }, 4202);

    assert.deepEqual(restored.slots[1].associatedBrush, slot1Brush);
    assert.deepEqual(restored.slots[7].associatedBrush, slot7Brush);
    assert.equal(restored.slots[2].associatedBrush, undefined);

    restored.setActiveSlotId(1);
    const b1 = useSupportPainterStore.getState().brush;
    assert.deepEqual([b1.shape, b1.stampKind, b1.stampPoints, b1.stampInnerRatio], ['stamp2d', 'star', 5, 0.45]);
    restored.setActiveSlotId(7);
    const b7 = useSupportPainterStore.getState().brush;
    assert.deepEqual([b7.shape, b7.smartFillMode, b7.ridgeAngleDeg, b7.ridgeConvexity], ['extraFill', 'ridge', 10, 'convex']);

    resetClean();
    useSupportPainterStore.getState().setCurrentModelId('m-v42-unpainted');
    assert.equal(PRESET_BRUSHES.length, 10);
    for (const pb of PRESET_BRUSHES) useSupportPainterStore.getState().selectPresetBrush(pb.id);

    const fresh = useSupportPainterStore.getState();
    const snapshot = fresh.snapshotModelData('m-v42-unpainted');
    const hasPaintData = snapshot !== null || !painterSlotsMatchDefault(fresh.slots) || !painterSlotConfigsMatchDefault(fresh.slotConfigs);
    assert.equal(snapshot, null);
    assert.equal(hasPaintData, false);

    const { meshBytes, sha256 } = makeMeshAssets(4203);
    const { baselineBytes, unpaintedBytes } = await withFrozenClock(async () => ({
      baselineBytes: await serializeVoxlDocumentV2(testInput([testModel('m-v42-unpainted', { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } })]), meshBytes, sha256),
      unpaintedBytes: await serializeVoxlDocumentV2({
        ...testInput([testModel('m-v42-unpainted', { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } })]),
        ...(hasPaintData ? { extensions: { 'dragonfruit.roi': { version: 1 as const, slots: fresh.slots, activeSlotId: fresh.activeSlotId } } } : {}),
      }, meshBytes, sha256),
    }));
    assert.deepEqual(unpaintedBytes, baselineBytes);
    assert.equal(countVoxlChunks(unpaintedBytes, 'EXTD'), 0);
    const modl = JSON.parse(readVoxlChunkText(unpaintedBytes, 'MODL')) as Record<string, unknown>[];
    assert.equal('supportPainterData' in modl[0], false);
    assert.equal('supportPainterRegions' in modl[0], false);
  });

  it('3. deserializes legacy V4/V4.1 .voxl payloads without stackOverride or associatedBrush using default brushes and slot routing', async () => {
    const modelId = 'm-legacy-v41';
    const legacySlots: ColorSlot[] = DEFAULT_COLOR_SLOTS.map((s) => { const c: ColorSlot = { ...s }; delete c.associatedBrush; return c; });
    const tree = new OverlayTreeManager();
    tree.paintMacroFacesBatch([0], 'roi-legacy');
    const legacyRegion: SerializedPaintRegion = {
      id: 'roi-legacy', modelId, name: 'Legacy Detail ROI', slotId: 3, visible: true, locked: false,
      faceIds: [0], subTriangleCount: 1, surfaceAreaMm2: 12.0, worldCenter: [1, 1, 10], minZ: 10, createdAt: 1700000000100,
    };
    assert.equal('stackOverride' in legacyRegion, false);

    const legacyExt: VoxlRoiExtensionPayload = { version: 1, slots: legacySlots, activeSlotId: 3, slotConfigs: createDefaultSlotConfigs() };
    const { restored } = await roundtripAndRestore(modelId, {
      ...testInput([testModel(modelId, { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' }, supportPainterData: tree.serialize(1), supportPainterRegions: [legacyRegion] })]),
      activeModelId: modelId, extensions: { 'dragonfruit.roi': legacyExt },
    }, 4204);
    tree.dispose();

    const reg = restored.regions[0];
    assert.equal(restored.regions.length, 1);
    assert.equal(reg.stackOverride, undefined);
    assert.equal(reg.slotId, 3);
    assert.equal(getRegionStackOptionValue(reg, restored.slots, restored.slotConfigs, restored.savedPresets), 'preset:detail');
    assert.deepEqual(resolveEffectiveRegionSlotConfig(reg, restored.slotConfigs), restored.slotConfigs[3]);
    for (const slot of restored.slots) {
      assert.equal(slot.associatedBrush, undefined);
      assert.deepEqual(resolveSlotAssociatedBrush(slot, slot.id), getDefaultSlotBrush(slot.id));
    }
  });
});
