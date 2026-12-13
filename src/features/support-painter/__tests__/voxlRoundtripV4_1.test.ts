import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';

import { parseVoxlBinaryV2, serializeVoxlDocumentV2 } from '@/features/scene/voxl/codec-v2';
import type { BuildVoxlDocumentInput, VoxlRoiExtensionPayload } from '@/features/scene/voxl/types';
import {
  countVoxlChunks, meshLike, readVoxlChunkText, testInput, testModel, withFrozenClock,
} from '@/features/scene/voxl/__tests__/voxlTestSupport';
import { buildCameraTangentFrame, create2DCircleClassifier } from '../brushes/stamp2dClassifiers';
import { resolveEffectiveSupportPresetId } from '../builder/presetMapping';
import {
  DEFAULT_COLOR_SLOTS, MAX_TREE_DEPTH, OverlayTreeManager, createDefaultSlotConfigs, validateOverlayTreeNode,
  type ColorSlot, type ColorSlotIndex, type OverlayTreeNode, type PaintRegion,
  type SerializedPaintRegion, type SlotPipelineConfig,
} from '../core';
import { PRESET_BRUSHES, createBuiltInSlotOperations } from '../state/presetBrushes';
import {
  cloneColorSlots, cloneSlotConfigs, deserializePaintRegions, getRegionMinZ,
  painterSlotConfigsMatchDefault, painterSlotsMatchDefault, serializePaintRegions,
} from '../state/serialization';
import { peekOverlayTreeManager, useSupportPainterStore } from '../state/store';

function makeMeshAssets(seed: number) {
  const bytes = meshLike(seed);
  return {
    meshBytes: new Map<number, Uint8Array>([[0, bytes]]),
    sha256: new Map<number, string>([[0, createHash('sha256').update(bytes).digest('hex')]]),
  };
}

function getMaxTreeDepth(node: OverlayTreeNode, depth = 0): number {
  if (node.children?.length) return Math.max(...node.children.map((c) => getMaxTreeDepth(c, depth + 1)));
  if (node.leftChild || node.rightChild) {
    return Math.max(
      node.leftChild ? getMaxTreeDepth(node.leftChild, depth + 1) : depth,
      node.rightChild ? getMaxTreeDepth(node.rightChild, depth + 1) : depth,
    );
  }
  return depth;
}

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

describe('Support Painter V4.1 VOXL compatibility, full roundtrip, and zero-bloat', () => {
  beforeEach(() => {
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('upgrades legacy V2/V3/V4 5-slot .voxl payload cleanly without losing faces, regions, or legacy preset mappings', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 12.5, 10, 0, 12.5, 0, 10, 12.5]), 3));
    const tree = new OverlayTreeManager();
    const legacyRoiId = 'roi-legacy-v4-contour';
    tree.subdivideAndPaintSphere([0], new THREE.Vector3(2, 2, 12.5), 3.0, geom, legacyRoiId, undefined, 2);
    const treeJson = tree.serialize(1);
    const expectedLeaves = tree.getLeafTriangles(0);
    geom.dispose();

    const legacySlots: ColorSlot[] = DEFAULT_COLOR_SLOTS.slice(0, 5).map((s) => ({ ...s }));
    legacySlots[3] = { ...legacySlots[3], name: 'Legacy Contour Slot', presetId: 'contour' };

    const legacySlotConfigs = {
      0: { slotId: 0, isBlocker: true, blockerBufferMm: 0.25, operations: [] },
      1: {
        slotId: 1, isBlocker: false, blockerBufferMm: 0.1,
        operations: [{
          id: 'legacy-minima', type: 'minima', enabled: true, label: 'Legacy Minima', presetId: 'micro',
          transferCurve: { type: 'linear', baseSpacingMm: 1.5, endSpacingMm: 1.5 },
          suppression: { scope: 'all', suppressMinima: true, suppressPerimeter: true, suppressInfill: true },
        }],
      },
      2: { slotId: 2, isBlocker: false, blockerBufferMm: 0.1, operations: [] },
      3: {
        slotId: 3, isBlocker: false, blockerBufferMm: 0.1,
        operations: [{
          id: 'legacy-contour-perim', type: 'perimeter', enabled: true, label: 'Legacy Contour', presetId: 'contour',
          transferCurve: { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 },
          suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true },
          placementMode: 'midline',
        }],
      },
      4: { slotId: 4, isBlocker: false, blockerBufferMm: 0.1, operations: [] },
    } as unknown as Record<ColorSlotIndex, SlotPipelineConfig>;

    const legacyRegion: SerializedPaintRegion = {
      id: legacyRoiId, modelId: 'm-legacy-v4', name: 'Legacy Contour Zone', slotId: 3,
      visible: true, locked: false, faceIds: [0], subTriangleCount: expectedLeaves.length,
      surfaceAreaMm2: 16.4, worldCenter: [1, 2, 12.5], boundingRadiusMm: 3.0, seedFaceId: 0, createdAt: 1700000000050,
    };
    assert.equal('minZ' in legacyRegion, false);
    assert.equal(getRegionMinZ(legacyRegion), 12.5);

    const legacyExt: VoxlRoiExtensionPayload = { version: 1, slots: legacySlots, activeSlotId: 3, slotConfigs: legacySlotConfigs };
    const { parsedModel, restored } = await roundtripAndRestore('m-legacy-v4', {
      ...testInput([testModel('m-legacy-v4', {
        mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' },
        supportPainterData: treeJson,
        supportPainterRegions: [legacyRegion],
      })]),
      activeModelId: 'm-legacy-v4',
      extensions: { 'dragonfruit.roi': legacyExt },
    }, 41);

    const deserializedRegions = deserializePaintRegions(parsedModel.supportPainterRegions ?? [], 'm-legacy-v4');
    assert.equal(deserializedRegions.length, 1);
    assert.equal(getRegionMinZ(deserializedRegions[0]), 12.5);

    assert.equal(restored.slots.length, 16);
    assert.equal(Object.keys(restored.slotConfigs).length, 16);
    assert.equal(restored.slots[3].name, 'Legacy Contour Slot');
    assert.equal(restored.slots[5].name, 'Contour');
    assert.equal(restored.slots[6].name, 'Crevice');
    assert.equal(restored.slotConfigs[0].blockerBufferMm, 0.25);
    assert.equal(restored.slotConfigs[1].supportPresetId, 'anchor');
    assert.equal(restored.slotConfigs[1].autoBrace, true);
    assert.equal(restored.slotConfigs[5].supportPresetId, 'detail');
    assert.equal(restored.slotConfigs[6].supportPresetId, 'detail');

    assert.equal(
      resolveEffectiveSupportPresetId(restored.slotConfigs[3].operations[0].presetId, restored.slotConfigs[3].supportPresetId, restored.slots[3].presetId),
      'detail',
    );
    assert.equal(
      resolveEffectiveSupportPresetId(restored.slotConfigs[1].operations[0].presetId, restored.slotConfigs[1].supportPresetId, restored.slots[1].presetId),
      'detail',
    );

    assert.equal(restored.regions.length, 1);
    assert.equal(restored.regions[0].id, legacyRoiId);
    assert.equal(restored.regions[0].faceIds.has(0), true);
    assert.equal(getRegionMinZ(restored.regions[0]), 12.5);
    const restoredTree = peekOverlayTreeManager('m-legacy-v4');
    assert.ok(restoredTree);
    assert.deepEqual(restoredTree.getRegionsForFace(0), [legacyRoiId]);
    assert.deepEqual(restoredTree.getLeafTriangles(0), expectedLeaves);
  });

  it('roundtrips full V4.1 scene: supportPresetId, autoBrace, minZ, 7 Preset Brush slots, Chunky Solid mixed sizes, and depth-10 tree', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 14.25, 100, 0, 14.25, 0, 100, 22.0]), 3));
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);

    const tree = new OverlayTreeManager();
    const roiId = 'roi-v41-depth10';
    const frame = buildCameraTangentFrame(new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 0);
    tree.subdivideAndPaintWorldClassifier(
      [0], create2DCircleClassifier(new THREE.Vector3(25, 25, 16.0), frame, 0.5), geom, mesh.matrixWorld, roiId, undefined, MAX_TREE_DEPTH,
    );
    const sourceRoot = tree.getFaceNode(0);
    assert.ok(sourceRoot);
    const depth = getMaxTreeDepth(sourceRoot);
    assert.equal(depth, MAX_TREE_DEPTH);
    assert.ok(validateOverlayTreeNode(JSON.parse(JSON.stringify(sourceRoot)), 0));
    const sourceLeaves = tree.getLeafTriangles(0);
    const treeJson = tree.serialize(1);
    geom.dispose();

    const regions: PaintRegion[] = [{
      id: roiId, modelId: 'm-v41-full', name: 'Chunky Solid Overhang', slotId: 2, visible: true, locked: false,
      faceIds: new Set([0]), subTriangleCount: sourceLeaves.length, surfaceAreaMm2: 4.5, meanOverhangDeg: 38,
      worldCenter: [25, 25, 16.0], boundingRadiusMm: 0.5, minZ: 14.25, seedFaceId: 0, createdAt: 1700000001000,
    }];

    const slots = cloneColorSlots(DEFAULT_COLOR_SLOTS);
    const slotConfigs = createDefaultSlotConfigs();
    slots[2] = { ...slots[2], presetId: 'chunky-solid' };
    slotConfigs[2] = { ...slotConfigs[2], supportPresetId: 'structure', autoBrace: true, operations: createBuiltInSlotOperations('chunky-solid', 2) };
    slotConfigs[5] = { ...slotConfigs[5], supportPresetId: 'detail', autoBrace: true };
    slotConfigs[6] = { ...slotConfigs[6], supportPresetId: 'detail', autoBrace: false };

    const { restored } = await roundtripAndRestore('m-v41-full', {
      ...testInput([testModel('m-v41-full', {
        mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' },
        supportPainterData: treeJson,
        supportPainterRegions: serializePaintRegions(regions),
      })]),
      activeModelId: 'm-v41-full',
      extensions: { 'dragonfruit.roi': { version: 1, slots, activeSlotId: 5, slotConfigs: cloneSlotConfigs(slotConfigs) } },
    }, 42);

    assert.equal(PRESET_BRUSHES.length, 10);
    assert.equal(restored.slots.length, 16);
    assert.equal(restored.activeSlotId, 5);
    assert.equal(restored.slots[5].name, 'Contour');
    assert.equal(restored.slots[6].name, 'Crevice');
    assert.equal(restored.slotConfigs[5].supportPresetId, 'detail');
    assert.equal(restored.slotConfigs[5].autoBrace, true);
    assert.equal(restored.slotConfigs[6].supportPresetId, 'detail');
    assert.equal(restored.slotConfigs[6].autoBrace, false);

    assert.deepEqual(
      restored.slotConfigs[2].operations.map((op) => [op.type, op.presetId, op.suppression.scope]),
      [['perimeter', 'anchor', 'current'], ['minima', 'detail', 'current'], ['infill', 'structure', 'current']],
    );

    assert.equal(restored.regions[0].minZ, 14.25);
    assert.equal(getRegionMinZ(restored.regions[0]), 14.25);

    const restoredTree = peekOverlayTreeManager('m-v41-full');
    assert.ok(restoredTree);
    const restoredRoot = restoredTree.getFaceNode(0);
    assert.ok(restoredRoot);
    assert.ok(validateOverlayTreeNode(JSON.parse(JSON.stringify(restoredRoot)), 0));
    assert.equal(getMaxTreeDepth(restoredRoot), depth);
    assert.deepEqual(restoredTree.getLeafTriangles(0), sourceLeaves);
  });

  it('upholds unpainted V4.1 scene zero-bloat invariant (hasPaintData === false and 0 EXTD chunks)', async () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-v41-unpainted');

    assert.equal(PRESET_BRUSHES.length, 10);
    for (const presetBrush of PRESET_BRUSHES) {
      useSupportPainterStore.getState().selectPresetBrush(presetBrush.id);
    }

    const state = useSupportPainterStore.getState();
    assert.equal(state.slotConfigs[1].supportPresetId, 'anchor');
    assert.equal(state.slotConfigs[1].autoBrace, true);
    assert.equal(state.slotConfigs[5].supportPresetId, 'detail');
    assert.equal(state.slotConfigs[5].autoBrace, false);
    assert.equal(state.slotConfigs[6].supportPresetId, 'detail');
    assert.equal(state.slotConfigs[6].autoBrace, false);

    const snapshot = state.snapshotModelData('m-v41-unpainted');
    const hasPaintData = snapshot !== null || !painterSlotsMatchDefault(state.slots) || !painterSlotConfigsMatchDefault(state.slotConfigs);
    assert.equal(hasPaintData, false);

    const { meshBytes, sha256 } = makeMeshAssets(43);
    const { baselineBytes, unpaintedV41Bytes } = await withFrozenClock(async () => {
      const baseline = await serializeVoxlDocumentV2(
        testInput([testModel('m-v41-unpainted', { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } })]),
        meshBytes, sha256,
      );
      const unpaintedV41 = await serializeVoxlDocumentV2({
        ...testInput([testModel('m-v41-unpainted', {
          mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' },
          ...(snapshot ? { supportPainterData: snapshot.treeJson, supportPainterRegions: snapshot.regions } : {}),
        })]),
        ...(hasPaintData
          ? { extensions: { 'dragonfruit.roi': { version: 1 as const, slots: cloneColorSlots(state.slots), activeSlotId: state.activeSlotId, slotConfigs: cloneSlotConfigs(state.slotConfigs) } } }
          : {}),
      }, meshBytes, sha256);
      return { baselineBytes: baseline, unpaintedV41Bytes: unpaintedV41 };
    });
    assert.equal(snapshot, null);

    assert.deepEqual(unpaintedV41Bytes, baselineBytes);
    assert.equal(countVoxlChunks(unpaintedV41Bytes, 'EXTD'), 0);

    const modl = JSON.parse(readVoxlChunkText(unpaintedV41Bytes, 'MODL')) as Record<string, unknown>[];
    assert.equal('supportPainterData' in modl[0], false);
    assert.equal('supportPainterRegions' in modl[0], false);
    assert.equal((await parseVoxlBinaryV2(unpaintedV41Bytes)).document.extensions?.['dragonfruit.roi'], undefined);
  });
});
