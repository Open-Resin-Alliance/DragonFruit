import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { getSettings } from '@/supports/Settings/state';
import { markerIdFor } from '@/volumeAnalysis/Islands/islandPuckMarkers';
import type { MappedModelIslandScan } from '@/volumeAnalysis/Islands/modelIslandScan';
import {
  aggregateMultiModelIslands,
  evaluatePreparedModelLayer,
  prepareModelIslandLayer,
  type ModelIslandDisplaySettings,
} from '@/volumeAnalysis/Islands/multiModelIslands';
import type { DetectedIsland, TipInfo } from '@/volumeAnalysis/Islands/types';

function makeDisplaySettings(): ModelIslandDisplaySettings {
  return {
    layerHeightMm: 0.05,
    pxMm: 0.05,
    minAreaMm2: 0.02,
    areaPerSupport: 4.0,
    plateZ: 0,
    consolidateVoxel: false,
    consolidationDistance: 0.2,
    enableContourRegions: true,
    maxContourRegions: 20,
    removeSupportedAreaClusters: false,
    scaleMarkersWithArea: true,
    showOverhangs: true,
    showVoxelOnly: true,
    showMinimaOnly: true,
    showIntersection: true,
    filterToggles: {
      showAlreadySupported: false,
      showPlateContact: false,
    },
    autoSupportSettings: getSettings().autoSupport,
  };
}

function makeVoxelIsland(id: string, x: number, y: number, z: number): DetectedIsland {
  return {
    id,
    source: 'voxel',
    contact: new THREE.Vector3(x, y, z),
    baseZ: z,
    areaMm2: 0.5,
    peakAreaMm2: 0.5,
    layerSpan: [10, 12],
  };
}

function makeMinimaIsland(id: string, x: number, y: number, z: number): DetectedIsland {
  return {
    id,
    source: 'minima',
    contact: new THREE.Vector3(x, y, z),
    baseZ: z,
  };
}

function makeOverhangIsland(id: string, x: number, y: number, z: number): DetectedIsland {
  return {
    id,
    source: 'overhang',
    contact: new THREE.Vector3(x, y, z),
    baseZ: z,
    maxZ: z + 4,
    areaMm2: 1.0,
    surfaceAreaMm2: 1.0,
    triangleIds: [0],
  };
}

function makeScan(partial: Partial<MappedModelIslandScan>): MappedModelIslandScan {
  return {
    voxel: partial.voxel ?? [],
    minima: partial.minima ?? [],
    overhang: partial.overhang ?? [],
    toppleCoverage: partial.toppleCoverage ?? true,
    dragTotalMm3: partial.dragTotalMm3 ?? 0,
    subVolumeBranches: partial.subVolumeBranches,
    subVolumeScanned: partial.subVolumeScanned ?? false,
  };
}

test('markerIdFor honors explicit markerId override and preserves legacy fallback', () => {
  const legacyVoxel = makeVoxelIsland('v7', 1, 2, 3);
  const legacyMinima = makeMinimaIsland('m3', 1, 2, 3);
  const legacyOverhang = makeOverhangIsland('o2', 1, 2, 3);
  assert.equal(markerIdFor(legacyVoxel), 7);
  assert.equal(markerIdFor(legacyMinima), 1_000_003);
  assert.equal(markerIdFor(legacyOverhang), 2_000_002);

  assert.equal(markerIdFor({ ...legacyVoxel, markerId: 42 }), 42);
  assert.equal(markerIdFor({ ...legacyMinima, markerId: 19 }), 19);
});

test('prepare/evaluate/aggregate assigns unique float32-safe markerIds, keeps them stable across tips, isolates models, and groups orderedIslands by model', () => {
  const settings = makeDisplaySettings();

  // Intentionally collide string ids ("v0", "m0") and place model A/B islands at identical XY/Z
  // to verify classification and support-tip annotation never leak across models.
  const scanA = makeScan({
    voxel: [
      makeVoxelIsland('v0', 10, 10, 8),
      makeVoxelIsland('v1', 12, 10, 2),
    ],
    minima: [makeMinimaIsland('m0', 30, 10, 5)],
    overhang: [makeOverhangIsland('o0', 50, 10, 6)],
    dragTotalMm3: 12,
  });

  const scanB = makeScan({
    voxel: [
      makeVoxelIsland('v0', 10, 10, 8),
      makeVoxelIsland('v1', 14, 10, 1),
    ],
    minima: [makeMinimaIsland('m0', 32, 10, 4)],
    overhang: [makeOverhangIsland('o0', 52, 10, 7)],
    toppleCoverage: false,
    dragTotalMm3: 3,
  });

  const prepA = prepareModelIslandLayer('model-a', scanA, settings, 1);
  const prepB = prepareModelIslandLayer('model-b', scanB, settings, prepA.nextMarkerId);

  const evalA0 = evaluatePreparedModelLayer(prepA, [], settings);
  const evalB0 = evaluatePreparedModelLayer(prepB, [], settings);
  const agg0 = aggregateMultiModelIslands([evalA0, evalB0]);

  assert.equal(agg0.orderedIslands.length, 6);
  // Grouped by model: all 3 of model-a ascending by baseZ, then all 3 of model-b ascending by baseZ.
  assert.deepEqual(
    agg0.orderedIslands.map((isl) => [isl.modelId, isl.baseZ]),
    [
      ['model-a', 2],
      ['model-a', 5],
      ['model-a', 8],
      ['model-b', 1],
      ['model-b', 4],
      ['model-b', 8],
    ],
  );

  // All marker IDs are unique, positive, and exact float32 integers.
  const ids0 = agg0.orderedIslands.map((isl) => markerIdFor(isl));
  assert.equal(new Set(ids0).size, ids0.length);
  for (const id of ids0) {
    assert.ok(Number.isInteger(id) && id >= 1 && id <= 16_777_215, `unexpected markerId ${id}`);
  }

  assert.equal(agg0.byMarkerId.size, 6);
  assert.equal(agg0.modelIdByMarkerId.size, 6);
  assert.equal(agg0.islandMarkers.length, 6);
  for (const marker of agg0.islandMarkers) {
    assert.equal(marker.modelId, agg0.modelIdByMarkerId.get(marker.id));
  }
  assert.equal(agg0.tableStats.voxelTotal, 4);
  assert.equal(agg0.tableStats.geomTotal, 2);
  assert.equal(agg0.tableStats.allTotal, 6);
  assert.equal(agg0.tableStats.overhangTotal, 2);
  assert.equal(agg0.overhangOverlayByModelId.size, 2);
  assert.equal(agg0.overhangOverlayByModelId.get('model-a')?.dragTotalMm3, 12);
  assert.equal(agg0.overhangOverlayByModelId.get('model-b')?.toppleCoverage, false);

  // Adding a support tip ONLY to model-a at (10, 10, 8) must hide only model-a's island,
  // leave model-b's island at the exact same coordinates unsupported, and keep markerIds invariant.
  const tipsA: TipInfo[] = [{ pos: new THREE.Vector3(10, 10, 8), diameterMm: 0.4 }];
  const evalA1 = evaluatePreparedModelLayer(prepA, tipsA, settings);
  const evalB1 = evaluatePreparedModelLayer(prepB, [], settings);
  const agg1 = aggregateMultiModelIslands([evalA1, evalB1]);

  assert.equal(agg1.orderedIslands.length, 5);
  assert.equal(agg1.tableStats.voxelTotal, 4);
  assert.equal(agg1.tableStats.voxelUnsupported, 3);

  const modelBAt8 = agg1.orderedIslands.find((isl) => isl.modelId === 'model-b' && isl.baseZ === 8);
  const origModelBAt8 = agg0.orderedIslands.find((isl) => isl.modelId === 'model-b' && isl.baseZ === 8);
  assert.ok(modelBAt8 && origModelBAt8);
  assert.equal(markerIdFor(modelBAt8), markerIdFor(origModelBAt8));

  const modelAAt2 = agg1.orderedIslands.find((isl) => isl.modelId === 'model-a' && isl.baseZ === 2);
  const origModelAAt2 = agg0.orderedIslands.find((isl) => isl.modelId === 'model-a' && isl.baseZ === 2);
  assert.ok(modelAAt2 && origModelAAt2);
  assert.equal(markerIdFor(modelAAt2), markerIdFor(origModelAAt2));
});
