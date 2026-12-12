import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { parseVoxlBinaryV2, serializeVoxlDocumentV2 } from '@/features/scene/voxl/codec-v2';
import type { BuildVoxlDocumentInput, ParsedVoxlResult, VoxlRoiExtensionPayload } from '@/features/scene/voxl/types';
import {
  countVoxlChunks,
  meshLike,
  readVoxlChunkText,
  testInput,
  testModel,
  withFrozenClock,
} from '@/features/scene/voxl/__tests__/voxlTestSupport';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_COLOR_SLOTS, createDefaultSlotConfigs, type PaintRegion, type SerializedPaintRegion } from '../core/types';
import { slotMatchesV4Default } from '../state/presetLibrary';
import {
  cloneColorSlots,
  cloneModelSnapshotWithIdRemap,
  cloneSlotConfigs,
  painterSlotConfigsMatchDefault,
  painterSlotsMatchDefault,
  serializePaintRegions,
} from '../state/serialization';
import { peekOverlayTreeManager, useSupportPainterStore } from '../state/store';

const CLI = resolve(fileURLToPath(import.meta.url), '../../../../../scripts/dragonfruit-ts-cli.ts');

function runCli(...args: string[]): string {
  return execFileSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeTestTriangleGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    0, 0, 0, 10, 0, 0, 0, 10, 0,
    10, 0, 0, 10, 10, 0, 0, 10, 0,
  ]), 3));
  return geom;
}

function buildPainterFixtures(): {
  treeJsonA: string;
  regionsA: SerializedPaintRegion[];
  roiExtension: VoxlRoiExtensionPayload;
  roiIdA: string;
  roiIdBlocker: string;
} {
  const geom = makeTestTriangleGeometry();
  const tree = new OverlayTreeManager();
  const roiIdA = 'roi-enforcer-alpha';
  const roiIdBlocker = 'roi-blocker-beta';

  tree.subdivideAndPaintSphere([0], new THREE.Vector3(2, 2, 0), 3.0, geom, roiIdA, undefined, 2);
  tree.subdivideAndPaintSphere([1], new THREE.Vector3(8, 8, 0), 2.5, geom, roiIdBlocker, undefined, 2);
  const treeJsonA = tree.serialize(2);
  geom.dispose();

  const regions: PaintRegion[] = [
    {
      id: roiIdA, modelId: 'm-painted', name: 'Base Anchor Zone', slotId: 1, visible: true, locked: false,
      faceIds: new Set([0]), subTriangleCount: tree.getLeafTriangles(0).length, surfaceAreaMm2: 18.5,
      meanOverhangDeg: 22, worldCenter: [2, 2, 0], boundingRadiusMm: 3.0, seedFaceId: 0, createdAt: 1700000000001,
    },
    {
      id: roiIdBlocker, modelId: 'm-painted', name: 'Keepout Flange', slotId: 0, visible: true, locked: true,
      faceIds: new Set([1]), subTriangleCount: tree.getLeafTriangles(1).length, surfaceAreaMm2: 11.2,
      worldCenter: [8, 8, 0], boundingRadiusMm: 2.5, seedFaceId: 1, createdAt: 1700000000002,
    },
  ];

  const customSlots = cloneColorSlots(DEFAULT_COLOR_SLOTS);
  customSlots[1] = { ...customSlots[1], name: 'Heavy Anchor Custom', color: '#0EA5E9', presetId: 'heavy' };
  customSlots[0] = { ...customSlots[0], blockerBufferMm: 0.45 };

  const customSlotConfigs = createDefaultSlotConfigs();
  customSlotConfigs[0].blockerBufferMm = 0.45;
  customSlotConfigs[1].operations = [
    {
      id: 'stage-minima-custom', type: 'minima', enabled: true, label: 'Custom Minima', presetId: 'heavy',
      transferCurve: { type: 'cubicBezier', baseSpacingMm: 1.2, endSpacingMm: 3.6, controlPoints: [0.15, 0.85, 0.75, 0.25] },
      suppression: { scope: 'all', suppressMinima: true, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 1.15 },
      maxNormalZ: -0.2,
    },
    {
      id: 'stage-infill-custom', type: 'infill', enabled: true, label: 'Honeycomb Fill', presetId: 'heavy',
      transferCurve: { type: 'parabolic', baseSpacingMm: 2.4, endSpacingMm: 4.8, exponent: 1.8 },
      suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 0.9 },
      infillPattern: 'honeycomb', insetMarginMm: 0.6,
    },
  ];

  return {
    treeJsonA,
    regionsA: serializePaintRegions(regions),
    roiExtension: { version: 1, slots: customSlots, activeSlotId: 2, slotConfigs: cloneSlotConfigs(customSlotConfigs) },
    roiIdA,
    roiIdBlocker,
  };
}

describe('Support Painter VOXL V2 roundtrip, ID remap isolation, cleanup, and zero bloat', () => {
  beforeEach(() => {
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('roundtrips binary VOXL V2 preserving sub-triangles, PaintRegion metadata, custom slots, ordered slotConfigs + CubicBezier controlPoints, and activeSlotId', async () => {
    const fx = buildPainterFixtures();
    const input: BuildVoxlDocumentInput = {
      ...testInput([
        testModel('m-painted', {
          mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' },
          supportPainterData: fx.treeJsonA,
          supportPainterRegions: fx.regionsA,
        }),
      ]),
      activeModelId: 'm-painted',
      extensions: { 'dragonfruit.roi': fx.roiExtension },
    };

    const meshBytes = new Map<number, Uint8Array>([[0, meshLike(7)]]);
    const sha256 = new Map<number, string>([[0, createHash('sha256').update(meshBytes.get(0)!).digest('hex')]]);

    const binary = await serializeVoxlDocumentV2(input, meshBytes, sha256);
    const parsed = await parseVoxlBinaryV2(binary);

    const parsedModel = parsed.document.models[0];
    assert.ok(parsedModel);
    assert.equal(parsedModel.supportPainterData, fx.treeJsonA);
    assert.deepEqual(parsedModel.supportPainterRegions, fx.regionsA);

    const parsedExt = parsed.document.extensions?.['dragonfruit.roi'];
    assert.ok(parsedExt, 'dragonfruit.roi extension must survive V2 binary roundtrip');
    assert.equal(parsedExt.version, 1);
    assert.equal(parsedExt.activeSlotId, 2);
    assert.equal(parsedExt.slots[1].name, 'Heavy Anchor Custom');
    assert.deepEqual(parsedExt.slotConfigs?.[1].operations[0].transferCurve.controlPoints, [0.15, 0.85, 0.75, 0.25]);
    assert.deepEqual(parsedExt.slotConfigs?.[1].operations.map((op) => op.id), ['stage-minima-custom', 'stage-infill-custom']);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-painted');
    store.restoreModelData('m-painted', {
      treeJson: parsedModel.supportPainterData ?? '',
      regions: parsedModel.supportPainterRegions ?? [],
      slots: parsedExt.slots,
      slotConfigs: parsedExt.slotConfigs ?? createDefaultSlotConfigs(),
      activeRegionId: parsedModel.supportPainterRegions?.[0]?.id ?? null,
    });
    store.restoreFromVoxl('m-painted', parsedExt);

    const restored = useSupportPainterStore.getState();
    assert.equal(restored.activeSlotId, 2);
    assert.equal(restored.regions.length, 2);
    assert.equal(restored.regions[0].id, fx.roiIdA);
    assert.equal(restored.regions[0].faceIds.has(0), true);
    assert.equal(restored.regions[1].locked, true);
    assert.equal(restored.slots[1].name, 'Heavy Anchor Custom');
    assert.equal(restored.slotConfigs[1].operations.length, 2);
    assert.deepEqual(restored.slotConfigs[1].operations[0].transferCurve.controlPoints, [0.15, 0.85, 0.75, 0.25]);

    const restoredTree = peekOverlayTreeManager('m-painted');
    assert.ok(restoredTree, 'OverlayTreeManager must be restored');
    assert.equal(restoredTree.getFaceCount(), 2);
    assert.deepEqual(restoredTree.getRegionsForFace(0), [fx.roiIdA]);
    assert.deepEqual(restoredTree.getRegionsForFace(1), [fx.roiIdBlocker]);
    assert.ok(restoredTree.getLeafTriangles(0).length > 1, 'sub-triangle leaves must be preserved');
  });

  it('remaps ROI UUIDs cleanly across regions, treeJson leaves, and activeRegionId without aliasing', () => {
    const fx = buildPainterFixtures();
    const remapped = cloneModelSnapshotWithIdRemap(
      {
        treeJson: fx.treeJsonA,
        regions: fx.regionsA,
        slots: fx.roiExtension.slots,
        slotConfigs: fx.roiExtension.slotConfigs!,
        activeRegionId: fx.roiIdA,
      },
      'm-copy',
      new Map<string, string>(),
    );

    assert.equal(remapped.regions.length, 2);
    assert.notEqual(remapped.regions[0].id, fx.roiIdA);
    assert.notEqual(remapped.regions[1].id, fx.roiIdBlocker);
    assert.equal(remapped.regions[0].modelId, 'm-copy');
    assert.equal(remapped.regions[1].modelId, 'm-copy');
    assert.equal(remapped.activeRegionId, remapped.regions[0].id);

    const copyTree = new OverlayTreeManager();
    copyTree.deserialize(remapped.treeJson);
    assert.deepEqual(copyTree.getRegionsForFace(0), [remapped.regions[0].id]);
    assert.deepEqual(copyTree.getRegionsForFace(1), [remapped.regions[1].id]);
  });

  it('clears per-model painter state completely via clearModelData', () => {
    const fx = buildPainterFixtures();
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-del');
    store.restoreModelData('m-del', {
      treeJson: fx.treeJsonA,
      regions: fx.regionsA,
      slots: fx.roiExtension.slots,
      slotConfigs: fx.roiExtension.slotConfigs!,
      activeRegionId: fx.roiIdA,
    });
    assert.ok(peekOverlayTreeManager('m-del'));
    assert.equal(useSupportPainterStore.getState().regions.length, 2);

    useSupportPainterStore.getState().clearModelData('m-del');
    const afterState = useSupportPainterStore.getState();
    assert.equal(peekOverlayTreeManager('m-del'), undefined);
    assert.equal(afterState.regionsByModel.has('m-del'), false);
    assert.equal(afterState.slotsByModel.has('m-del'), false);
    assert.equal(afterState.slotConfigsByModel.has('m-del'), false);
    assert.equal(afterState.regions.length, 0);
    assert.equal(afterState.snapshotModelData('m-del'), null);
  });

  it('produces zero unpainted .voxl bloat when painter data and custom slot settings are absent', async () => {
    assert.equal(painterSlotsMatchDefault(DEFAULT_COLOR_SLOTS), true);
    assert.equal(painterSlotConfigsMatchDefault(createDefaultSlotConfigs()), true);

    const meshBytes = new Map<number, Uint8Array>([[0, meshLike(19)]]);
    const sha256 = new Map<number, string>([[0, createHash('sha256').update(meshBytes.get(0)!).digest('hex')]]);

    const { baselineBytes, emptyFieldsBytes } = await withFrozenClock(async () => {
      const baseline = await serializeVoxlDocumentV2(
        testInput([testModel('m-plain', { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } })]),
        meshBytes,
        sha256,
      );
      const emptyFields = await serializeVoxlDocumentV2(
        testInput([
          testModel('m-plain', {
            mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' },
            supportPainterData: '',
            supportPainterRegions: [],
          }),
        ]),
        meshBytes,
        sha256,
      );
      return { baselineBytes: baseline, emptyFieldsBytes: emptyFields };
    });

    assert.deepEqual(emptyFieldsBytes, baselineBytes, 'empty painter fields must emit byte-identical VOXL');
    assert.equal(countVoxlChunks(emptyFieldsBytes, 'EXTD'), 0, 'unpainted scene must not emit EXTD chunk');

    const modl = JSON.parse(readVoxlChunkText(emptyFieldsBytes, 'MODL')) as Record<string, unknown>[];
    assert.equal('supportPainterData' in modl[0], false);
    assert.equal('supportPainterRegions' in modl[0], false);

    const parsed = await parseVoxlBinaryV2(emptyFieldsBytes);
    assert.equal(parsed.document.models[0].supportPainterData, undefined);
    assert.equal(parsed.document.models[0].supportPainterRegions, undefined);
    assert.equal(parsed.document.extensions?.['dragonfruit.roi'], undefined);
  });

  it('preserves V3->V4 backward compatibility for Custom Slot 6 cubicBezier ramp and zero EXTD bloat on unpainted V4 scene', async () => {
    const geom = makeTestTriangleGeometry();
    const tree = new OverlayTreeManager();
    const roiSlot6Id = 'roi-v3-slot6-wing-ribs';
    tree.subdivideAndPaintSphere([0], new THREE.Vector3(3, 3, 0), 2.5, geom, roiSlot6Id, undefined, 2);
    const treeJson = tree.serialize(2);
    const leafCount = tree.getLeafTriangles(0).length;
    geom.dispose();

    const regions: SerializedPaintRegion[] = serializePaintRegions([{
      id: roiSlot6Id, modelId: 'm-v3-compat', name: 'Wing Rib Zone', slotId: 6, visible: true, locked: false,
      faceIds: new Set([0]), subTriangleCount: leafCount, surfaceAreaMm2: 14.2, meanOverhangDeg: 35,
      worldCenter: [3, 3, 0], boundingRadiusMm: 2.5, seedFaceId: 0, createdAt: 1700000000100,
    }]);

    const slots = cloneColorSlots(DEFAULT_COLOR_SLOTS);
    slots[6] = { ...slots[6], name: 'Heavy Wing Ribs', color: '#E11D48', presetId: null };
    const slotConfigs = createDefaultSlotConfigs();
    const expectedControlPoints: [number, number, number, number] = [0.25, 0.1, 0.75, 0.9];
    slotConfigs[6].operations = [{
      id: 'v3-slot6-infill', type: 'infill', enabled: true, label: 'Wing Rib Fill', presetId: 'heavy',
      transferCurve: { type: 'cubicBezier', baseSpacingMm: 1.4, endSpacingMm: 3.8, controlPoints: [...expectedControlPoints] },
      suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 1.0 },
      infillPattern: 'poisson', insetMarginMm: 0.4,
    }];

    const meshBytes = new Map<number, Uint8Array>([[0, meshLike(29)]]);
    const sha256 = new Map<number, string>([[0, createHash('sha256').update(meshBytes.get(0)!).digest('hex')]]);
    const binary = await serializeVoxlDocumentV2({
      ...testInput([testModel('m-v3-compat', {
        mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' },
        supportPainterData: treeJson,
        supportPainterRegions: regions,
      })]),
      activeModelId: 'm-v3-compat',
      extensions: { 'dragonfruit.roi': { version: 1, slots, activeSlotId: 6, slotConfigs: cloneSlotConfigs(slotConfigs) } },
    }, meshBytes, sha256);

    useSupportPainterStore.getState().resetAllPainterState();
    const parsed = await parseVoxlBinaryV2(binary);
    const parsedModel = parsed.document.models[0];
    const parsedExt = parsed.document.extensions?.['dragonfruit.roi'];
    assert.ok(parsedModel && parsedExt);

    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-v3-compat');
    store.restoreModelData('m-v3-compat', {
      treeJson: parsedModel.supportPainterData ?? '',
      regions: parsedModel.supportPainterRegions ?? [],
      slots: parsedExt.slots,
      slotConfigs: parsedExt.slotConfigs ?? createDefaultSlotConfigs(),
      activeRegionId: parsedModel.supportPainterRegions?.[0]?.id ?? null,
    });
    store.restoreFromVoxl('m-v3-compat', parsedExt);

    const restored = useSupportPainterStore.getState();
    const slot6 = restored.slots[6];
    const cfg6 = restored.slotConfigs[6];
    const tc = cfg6.operations[0].transferCurve;
    // 1. Custom Slot 6 diverges from V4 default so V4 bars auto-reveal it.
    assert.equal(!slotMatchesV4Default(slot6, cfg6, DEFAULT_COLOR_SLOTS[6]), true);
    assert.equal(slot6.name, 'Heavy Wing Ribs');
    assert.equal(slot6.presetId, null);
    // 2. Non-flat cubicBezier Z-height ramp survives bit-for-bit without flattening to 2.0 mm.
    const isRamped = tc.type !== 'linear' || Math.abs(tc.baseSpacingMm - tc.endSpacingMm) > 1e-4;
    assert.equal(isRamped, true);
    assert.equal(tc.type, 'cubicBezier');
    assert.equal(tc.baseSpacingMm, 1.4);
    assert.equal(tc.endSpacingMm, 3.8);
    assert.deepEqual(tc.controlPoints, expectedControlPoints);
    // 3. Opening & applying PlacementStackModal without editing Slot 6 preserves cubicBezier bit-for-bit.
    restored.applyDraftSlotConfigs(cloneSlotConfigs(restored.slotConfigs), cloneColorSlots(restored.slots));
    const postApplyTc = useSupportPainterStore.getState().slotConfigs[6].operations[0].transferCurve;
    assert.equal(postApplyTc.type, 'cubicBezier');
    assert.equal(postApplyTc.baseSpacingMm, 1.4);
    assert.equal(postApplyTc.endSpacingMm, 3.8);
    assert.deepEqual(postApplyTc.controlPoints, expectedControlPoints);
    // 4. Unpainted default V4 scene emits 0 EXTD chunks.
    const unpaintedBytes = await serializeVoxlDocumentV2(
      testInput([testModel('m-default-v4', { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } })]),
      meshBytes,
      sha256,
    );
    assert.equal(countVoxlChunks(unpaintedBytes, 'EXTD'), 0);
  });

  describe('dragonfruit-ts-cli roundtrip & scene duplicate UUID remapping', () => {
    let dir: string;
    let scenePath: string;
    let sourceParsed: ParsedVoxlResult;
    const fx = buildPainterFixtures();

    before(async () => {
      dir = mkdtempSync(join(tmpdir(), 'df-painter-voxl-cli-'));
      scenePath = join(dir, 'painter-scene.voxl');

      const meshBytes = new Map<number, Uint8Array>([[0, meshLike(11)], [1, meshLike(33)]]);
      const sha256 = new Map<number, string>(
        [...meshBytes].map(([idx, bytes]) => [idx, createHash('sha256').update(bytes).digest('hex')]),
      );

      const input: BuildVoxlDocumentInput = {
        ...testInput([
          testModel('m-painted', {
            mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' },
            supportPainterData: fx.treeJsonA,
            supportPainterRegions: fx.regionsA,
          }),
          testModel('m-plain', { mesh: { mode: 'embedded-chunk', mimeType: 'model/stl' } }),
        ]),
        activeModelId: 'm-painted',
        extensions: { 'dragonfruit.roi': fx.roiExtension },
        meta: { generator: 'DragonFruit', generatorVersion: '0.0.0-test' },
      };

      const bytes = await serializeVoxlDocumentV2(input, meshBytes, sha256);
      writeFileSync(scenePath, bytes);
      sourceParsed = await parseVoxlBinaryV2(bytes);
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('CLI roundtrip preserves painter data, regions, and dragonfruit.roi extension', async () => {
      runCli('scene', 'transform-model', scenePath, '--id', 'm-plain');
      const roundtripped = await parseVoxlBinaryV2(new Uint8Array(readFileSync(scenePath)));

      const src = sourceParsed.document.models.find((m) => m.id === 'm-painted');
      const dst = roundtripped.document.models.find((m) => m.id === 'm-painted');
      assert.ok(src && dst);
      assert.equal(dst.supportPainterData, src.supportPainterData);
      assert.deepEqual(dst.supportPainterRegions, src.supportPainterRegions);

      const plain = roundtripped.document.models.find((m) => m.id === 'm-plain');
      assert.ok(plain);
      assert.equal(plain.supportPainterData, undefined);
      assert.equal(plain.supportPainterRegions, undefined);

      assert.deepEqual(
        roundtripped.document.extensions?.['dragonfruit.roi'],
        sourceParsed.document.extensions?.['dragonfruit.roi'],
      );
    });

    it('CLI scene duplicate remaps ROI UUIDs and modelId cleanly onto each duplicate', async () => {
      const { duplicated } = JSON.parse(
        runCli('scene', 'duplicate', scenePath, '--id', 'm-painted', '--count', '2', '--json'),
      ) as { duplicated: string[] };
      assert.equal(duplicated.length, 2);

      const dupParsed = await parseVoxlBinaryV2(new Uint8Array(readFileSync(scenePath)));
      const seenRegionIds = new Set<string>([fx.roiIdA, fx.roiIdBlocker]);

      for (const copyId of duplicated) {
        const copy = dupParsed.document.models.find((m) => m.id === copyId);
        assert.ok(copy, `duplicated model ${copyId} must exist`);
        assert.ok(copy.supportPainterData);
        assert.equal(copy.supportPainterRegions?.length, 2);

        const copyTree = new OverlayTreeManager();
        copyTree.deserialize(copy.supportPainterData);

        for (const reg of copy.supportPainterRegions!) {
          assert.equal(reg.modelId, copyId);
          assert.equal(seenRegionIds.has(reg.id), false, 'duplicated ROI UUID must be globally fresh');
          seenRegionIds.add(reg.id);
        }
        assert.deepEqual(copyTree.getRegionsForFace(0), [copy.supportPainterRegions![0].id]);
        assert.deepEqual(copyTree.getRegionsForFace(1), [copy.supportPainterRegions![1].id]);
      }
    });
  });
});
