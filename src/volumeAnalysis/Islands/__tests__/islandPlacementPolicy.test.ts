import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
  filterVoxelIslandsByMinArea,
  mergeOverhangResults,
} from '../useIslands';
import * as islandInstancesMod from '../islandInstances';
import { FRAGMENT_SHADER, VERTEX_SHADER } from '@/components/scene/IslandInstancesOverlay';
import { classifyIntersection } from '../intersection';
import { footprintFromPoints } from '../voxelFootprint';
import type { DetectedIsland } from '../types';
import {
  AUTO_SUPPORT_CONSTRAINTS,
  createDefaultAutoSupportSettings,
  maxSelfSupportingLedgeMm,
  normalizeAutoSupportSettings,
  resolveIslandPlacementPolicy,
  selectIslandsForPlacement,
} from '@/supports/autoSupport/settings';

function makeVoxel(
  id: string,
  x: number,
  y: number,
  z: number,
  areaMm2: number,
  extra?: Partial<DetectedIsland>,
): DetectedIsland {
  return {
    id,
    source: 'voxel',
    contact: new THREE.Vector3(x, y, z),
    baseZ: z,
    areaMm2,
    peakAreaMm2: areaMm2,
    ...extra,
  };
}

function makeMinima(
  id: string,
  x: number,
  y: number,
  z: number,
  extra?: Partial<DetectedIsland>,
): DetectedIsland {
  return {
    id,
    source: 'minima',
    contact: new THREE.Vector3(x, y, z),
    baseZ: z,
    ...extra,
  };
}

function makeOverhang(
  id: string,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  areaMm2: number,
  baseZ: number,
  extra?: Partial<DetectedIsland>,
): DetectedIsland {
  const pts: { x: number; y: number; z: number }[] = [];
  for (let x = minX; x <= maxX; x += 0.25) {
    for (let y = minY; y <= maxY; y += 0.25) {
      pts.push({ x, y, z: baseZ });
    }
  }
  return {
    id,
    source: 'overhang',
    contact: new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, baseZ),
    baseZ,
    areaMm2,
    overhangAngleDeg: 0,
    contactVoxels: footprintFromPoints(pts),
    ...extra,
  };
}

test('N2 Stage A: mergeOverhangResults preserves 100% of voxelOnly islands non-destructively', () => {
  const voxels = [
    makeVoxel('v-inter', 0, 0, 6.5, 4.0),
    makeVoxel('v-detached', 2, 2, 6.5, 0.4, { isDetached: true }),
    makeVoxel('v-fringe-1', -2, -2, 6.5, 1.0, { isDetached: false }),
    makeVoxel('v-fringe-2', 3, -3, 6.5, 0.5, { isDetached: false }),
    makeVoxel('v-far', 40, 40, 12.0, 2.0, { isDetached: false }),
  ];
  const minima = [
    makeMinima('m-inter', 0.05, 0, 6.5, { prominenceMm: 0.42 }),
    makeMinima('m-cov', 4, 4, 6.5, { prominenceMm: 0.12 }),
  ];

  const classified = classifyIntersection(voxels, minima, {
    xyToleranceMm: 0.5,
    zBandMm: 0.2,
  });
  const overhang = [makeOverhang('o0', -10, 10, -10, 10, 400, 6.5)];

  const merged = mergeOverhangResults(classified, overhang, {
    voxelPxMm: 0.05,
    layerHeightMm: 0.05,
    overhangPxMm: 0.25,
  });

  // Delta = 0 in voxelTotal and voxel IDs whether Overhangs is ON or OFF
  assert.equal(merged.stats.voxelTotal, classified.stats.voxelTotal);
  assert.equal(merged.stats.voxelOnly, classified.stats.voxelOnly);

  const beforeVoxelIds = classified.islands
    .filter((i) => i.source === 'voxel')
    .map((i) => i.id)
    .sort();
  const afterVoxelIds = merged.islands
    .filter((i) => i.source === 'voxel')
    .map((i) => i.id)
    .sort();
  assert.deepEqual(afterVoxelIds, beforeVoxelIds);

  // Covered non-detached voxelOnly islands are stamped instead of dropped
  const fringe1 = merged.islands.find((i) => i.id === 'v-fringe-1')!;
  const fringe2 = merged.islands.find((i) => i.id === 'v-fringe-2')!;
  const detached = merged.islands.find((i) => i.id === 'v-detached')!;
  const far = merged.islands.find((i) => i.id === 'v-far')!;
  assert.equal(fringe1.coveredByOverhangId, 'o0');
  assert.equal(fringe1.structuralTier, 'covered_duplicate');
  assert.equal(fringe1.defaultPlacementSuppressed, true);
  assert.equal(fringe1.suppressionReason, 'covered_by_overhang');
  assert.equal(fringe2.coveredByOverhangId, 'o0');
  assert.equal(detached.coveredByOverhangId, 'o0');
  assert.equal(detached.structuralTier, 'detached_start');
  assert.equal(detached.defaultPlacementSuppressed, false);
  assert.equal(far.coveredByOverhangId, undefined);

  // Covered point minimum prominence (0.42 mm) must NOT be stamped onto parent overhang region o0
  const o0 = merged.islands.find((i) => i.id === 'o0')!;
  assert.equal(o0.prominenceMm, undefined);
});

test('N2 Stage A: filterVoxelIslandsByMinArea is pure and preserves unfiltered cache across threshold changes', () => {
  const cached: DetectedIsland[] = [
    makeVoxel('v-tiny-detached', 0, 0, 2, 0.005, { isDetached: true }),
    makeVoxel('v-small', 2, 0, 2, 0.015, { isDetached: false }),
    makeVoxel('v-medium', 4, 0, 2, 0.05, { isDetached: false }),
    makeVoxel('v-large', 6, 0, 2, 0.5, { isDetached: false }),
  ];

  const at002 = filterVoxelIslandsByMinArea(cached, 0.02);
  const at010 = filterVoxelIslandsByMinArea(cached, 0.10);
  const at001 = filterVoxelIslandsByMinArea(cached, 0.01);

  assert.deepEqual(at002.map((i) => i.id), ['v-tiny-detached', 'v-medium', 'v-large']);
  assert.deepEqual(at010.map((i) => i.id), ['v-tiny-detached', 'v-large']);
  assert.deepEqual(at001.map((i) => i.id), ['v-tiny-detached', 'v-small', 'v-medium', 'v-large']);
  // Cached array untouched
  assert.equal(cached.length, 4);
});

test('N2 Stage B: settings defaults, constraints, and exact s-slider schedule values', () => {
  const defaults = createDefaultAutoSupportSettings();
  assert.equal(defaults.islandCoverageSlider, 0.30);
  assert.equal(defaults.supportAllIslands, false);
  assert.equal(defaults.supportAllMinimaIslands, true);
  assert.equal(defaults.suppressTrivialOverhangLedges, true);
  assert.deepEqual(AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider, {
    min: 0,
    max: 1,
    step: 0.05,
    defaultValue: 0.30,
  });

  const clamped = normalizeAutoSupportSettings({
    islandCoverageSlider: 1.7,
    supportAllIslands: true,
    supportAllMinimaIslands: false,
    suppressTrivialOverhangLedges: false,
  });
  assert.equal(clamped.islandCoverageSlider, 1);
  assert.equal(clamped.supportAllIslands, true);
  assert.equal(clamped.supportAllMinimaIslands, false);
  assert.equal(clamped.suppressTrivialOverhangLedges, false);

  const defaultPolicy = resolveIslandPlacementPolicy({});
  assert.equal(defaultPolicy.supportAllMinimaIslands, true);
  assert.equal(defaultPolicy.sMinima, 1.0);

  const dTip = 0.22;
  const h = 0.05;
  const E = 850;
  const dMinExpected = Math.max(0.25, 1.15 * dTip);

  for (const s of [0.00, 0.25, 0.30, 0.50, 0.75, 1.00]) {
    const p = resolveIslandPlacementPolicy({
      islandCoverageSlider: s,
      supportAllIslands: false,
      supportAllMinimaIslands: false,
      suppressTrivialOverhangLedges: true,
      tipContactDiameterMm: dTip,
      layerHeightMm: h,
      resinModulusMpa: E,
    });

    const expProm = 0.35 * Math.pow(1 - s, 1.8);
    const expWallR = 0.85 * Math.pow(1 - s, 1.25);
    const expCrowdXy = dMinExpected + (1.60 - dMinExpected) * Math.pow(1 - s, 0.85);
    const expCrowdZ = 0.10 + 0.90 * Math.pow(1 - s, 1.10);

    assert.ok(Math.abs(p.minProminenceMm - expProm) < 1e-9, `s=${s} minProminenceMm`);
    assert.ok(Math.abs(p.lateralWallRadiusMm - expWallR) < 1e-9, `s=${s} lateralWallRadiusMm`);
    assert.ok(Math.abs(p.dMinMm - dMinExpected) < 1e-9, `s=${s} dMinMm`);
    assert.ok(Math.abs(p.crowdRadiusXyMm - expCrowdXy) < 1e-9, `s=${s} crowdRadiusXyMm`);
    assert.ok(Math.abs(p.crowdRadiusZMm - expCrowdZ) < 1e-9, `s=${s} crowdRadiusZMm`);

    for (const thetaDeg of [0, 15, 30, 45]) {
      const expLedge =
        Math.pow(1 - s, 1.15) *
        Math.min(1.20, 0.58 * Math.pow(h / 0.05, 0.75) * Math.pow(E / 850, 0.25) + 1.05 * Math.tan((thetaDeg * Math.PI) / 180));
      const got = p.maxSelfSupportingLedgeMm(thetaDeg);
      const gotDirect = maxSelfSupportingLedgeMm(thetaDeg, {
        islandCoverageSlider: s,
        supportAllIslands: false,
        supportAllMinimaIslands: false,
        suppressTrivialOverhangLedges: true,
        layerHeightMm: h,
        resinModulusMpa: E,
      });
      assert.ok(Math.abs(got - expLedge) < 1e-9, `s=${s} theta=${thetaDeg} ledge`);
      assert.ok(Math.abs(gotDirect - expLedge) < 1e-9, `s=${s} theta=${thetaDeg} direct ledge`);
    }
  }
});

test('N2 Stage B: monotonic selection N(0) < N(0.25) < N(1.0), overrides, and hard detached/start bypass', () => {
  const islands: DetectedIsland[] = [
    // Hard-bypass detached starts (must 100% survive even at s = 0, even with tiny prominence or crowding)
    makeVoxel('v-det-1', 0, 0, 2.0, 0.05, { isDetached: true, prominenceMm: 0.01, class: 'voxelOnly' }),
    makeVoxel('v-det-2', 0.15, 0, 2.05, 0.05, { startIsland: true, prominenceMm: 0.02, class: 'voxelOnly' }),
    // Covered non-detached voxelOnly duplicate (deduped in Stage B unless supportAllIslands)
    makeVoxel('v-cov-dup', 10, 10, 5.0, 1.0, { isDetached: false, class: 'voxelOnly', coveredByOverhangId: 'o-real' }),
    // Medium prominence minima (0.25 mm: suppressed at s=0 where thresh=0.35, survives at s=0.25 where thresh=0.208)
    makeMinima('m-med', 5, 0, 4.0, { prominenceMm: 0.25, lateralWallDistMm: 0.30, class: 'minimaOnly' }),
    // Micro prominence relief (0.08 mm: suppressed at s=0 and s=0.25, survives at s=1.0)
    makeMinima('m-micro', 8, 0, 4.0, { prominenceMm: 0.08, lateralWallDistMm: 0.20, class: 'minimaOnly' }),
    // Crowded secondary minima near m-med (0.9 mm away: shadowed at s=0 where d_crowd_xy=1.60, survives at s=1.0)
    makeMinima('m-crowd', 5.9, 0, 4.1, { prominenceMm: 0.22, lateralWallDistMm: 0.30, class: 'minimaOnly' }),
    // Trivial backed brow overhang ledge (standoff 0.35 mm <= w_ledge(0°, 0)=0.45 and <= w_ledge(0°, 0.25)=0.323? Let's use 0.25 mm)
    makeOverhang('o-brow', 18, 22, -1, 1, 2.0, 6.0, {
      overhangAngleDeg: 0,
      maxCantileverStandoffMm: 0.25,
      coreBackedFraction: 0.98,
    }),
    // Real unbacked overhang (standoff 2.4 mm)
    makeOverhang('o-real', 8, 12, 8, 12, 16.0, 5.0, {
      overhangAngleDeg: 0,
      maxCantileverStandoffMm: 2.4,
      coreBackedFraction: 0.25,
    }),
  ];

  const r0 = selectIslandsForPlacement(islands, { islandCoverageSlider: 0.0, supportAllMinimaIslands: false });
  const r025 = selectIslandsForPlacement(islands, { islandCoverageSlider: 0.25, supportAllMinimaIslands: false });
  const r1 = selectIslandsForPlacement(islands, { islandCoverageSlider: 1.0, supportAllMinimaIslands: false });
  const rAll = selectIslandsForPlacement(islands, {
    islandCoverageSlider: 0.0,
    supportAllIslands: true,
  });
  const rAllMinima = selectIslandsForPlacement(islands, {
    islandCoverageSlider: 0.0,
    supportAllMinimaIslands: true,
    suppressTrivialOverhangLedges: true,
  });
  const rDefault = selectIslandsForPlacement(islands);

  // 100% of isDetached || startIsland survive at s = 0
  assert.ok(r0.selected.some((i) => i.id === 'v-det-1'), 'isDetached survives at s=0');
  assert.ok(r0.selected.some((i) => i.id === 'v-det-2'), 'startIsland survives at s=0');

  // Monotonic selection: N(0) < N(0.25) < N(1.0)
  assert.ok(
    r0.selected.length < r025.selected.length && r025.selected.length < r1.selected.length,
    `expected N(0)=${r0.selected.length} < N(0.25)=${r025.selected.length} < N(1.0)=${r1.selected.length}`,
  );

  // Covered non-detached voxelOnly is deduped at s=0/0.25/1.0, kept when supportAllIslands=true
  assert.equal(r0.selected.some((i) => i.id === 'v-cov-dup'), false);
  assert.equal(r1.selected.some((i) => i.id === 'v-cov-dup'), false);
  assert.equal(rAll.selected.some((i) => i.id === 'v-cov-dup'), true);

  // supportAllIslands=true equals s=1.0 on non-duplicate islands
  const nonDup = islands.filter((i) => i.id !== 'v-cov-dup');
  assert.deepEqual(
    selectIslandsForPlacement(nonDup, { islandCoverageSlider: 0.0, supportAllIslands: true }).selected.map((i) => i.id).sort(),
    selectIslandsForPlacement(nonDup, { islandCoverageSlider: 1.0, supportAllMinimaIslands: false }).selected.map((i) => i.id).sort(),
  );

  // Default policy (supportAllMinimaIslands=true) selects m-micro & m-crowd while still suppressing o-brow
  assert.equal(rDefault.selected.some((i) => i.id === 'm-micro'), true, 'default policy selects m-micro');
  assert.equal(rDefault.selected.some((i) => i.id === 'm-crowd'), true, 'default policy selects m-crowd');
  assert.equal(rDefault.selected.some((i) => i.id === 'o-brow'), false, 'default policy still suppresses trivial o-brow');

  // supportAllMinimaIslands=true forces s_minima=1.0 (keeps m-micro & m-crowd) while keeping trivial overhang suppression active
  assert.equal(rAllMinima.selected.some((i) => i.id === 'm-micro'), true, 'micro minima rescued by supportAllMinimaIslands');
  assert.equal(rAllMinima.selected.some((i) => i.id === 'm-crowd'), true, 'crowded minima rescued by supportAllMinimaIslands');
  assert.equal(rAllMinima.selected.some((i) => i.id === 'o-brow'), false, 'trivial brow ledge still suppressed');
  assert.equal(rAllMinima.selected.some((i) => i.id === 'o-real'), true, 'unbacked overhang kept');

  // O6.2: close coincident (class: 'intersection') and minimaOnly islands (0.36 mm apart) have 0 crowding drops under supportAllMinimaIslands
  const closeMinimaFamily: DetectedIsland[] = [
    makeVoxel('v-coinc-1', 0, 0, 5.0, 0.04, { class: 'intersection', prominenceMm: 0.08, isDetached: false }),
    makeVoxel('v-coinc-2', 0.36, 0, 5.0, 0.04, { class: 'intersection', prominenceMm: 0.08, isDetached: false }),
    makeMinima('m-close-1', 0, 0.36, 5.0, { class: 'minimaOnly', prominenceMm: 0.07 }),
  ];
  const rClose = selectIslandsForPlacement(closeMinimaFamily, {
    islandCoverageSlider: 0.30,
    supportAllMinimaIslands: true,
    supportAllIslands: false,
    suppressTrivialOverhangLedges: true,
  });
  assert.equal(rClose.selected.length, 3, 'all 3 close coincident + minimaOnly islands survive Stage B with 0 crowding drops');
  assert.equal(rClose.suppressed.length, 0, '0 crowding drops under supportAllMinimaIslands');
});

test('N5 3D marker alpha dimming: visual type offset encoding, instance buffer preservation, and shader decoding', () => {
  const mod = islandInstancesMod as typeof islandInstancesMod & {
    SUPPRESSED_ISLAND_VISUAL_TYPE_OFFSET?: number;
    encodeIslandVisualType?: (baseType: number, suppressed: boolean) => number;
  };

  assert.equal(mod.SUPPRESSED_ISLAND_VISUAL_TYPE_OFFSET, 8);
  assert.equal(typeof mod.encodeIslandVisualType, 'function');

  for (const baseType of [0, 1, 2, 3]) {
    assert.equal(mod.encodeIslandVisualType!(baseType, false), baseType, `active baseType=${baseType} unchanged`);
    assert.equal(mod.encodeIslandVisualType!(baseType, true), baseType + 8, `suppressed baseType=${baseType} shifted by +8`);
  }

  const instances = islandInstancesMod.buildIslandInstances(
    [
      { markerId: 10, type: mod.encodeIslandVisualType!(0, false), centerX: 0, centerY: 0, baseZ: 1, radius: 0.2, footprint: null },
      { markerId: 11, type: mod.encodeIslandVisualType!(1, true), centerX: 1, centerY: 0, baseZ: 2, radius: 0.2, footprint: null },
      { markerId: 12, type: mod.encodeIslandVisualType!(2, true), centerX: 2, centerY: 0, baseZ: 3, radius: 0.2, footprint: null },
      { markerId: 13, type: mod.encodeIslandVisualType!(3, true), centerX: 3, centerY: 0, baseZ: 4, radius: 0.2, footprint: null },
    ],
    0.05,
  );
  assert.deepEqual(Array.from(instances.meta), [10, 0, 11, 9, 12, 10, 13, 11]);

  // VERTEX_SHADER decodes isSuppressed & baseType for isPin
  assert.match(VERTEX_SHADER, /float\s+isSuppressed\s*=\s*step\(\s*7\.5\s*,\s*vType\s*\)\s*;/);
  assert.match(VERTEX_SHADER, /float\s+baseType\s*=\s*vType\s*-\s*isSuppressed\s*\*\s*8\.0\s*;/);
  assert.match(VERTEX_SHADER, /float\s+isPin\s*=\s*step\(\s*1\.5\s*,\s*baseType\s*\)\s*\*\s*\(\s*1\.0\s*-\s*step\(\s*2\.5\s*,\s*baseType\s*\)\s*\)\s*;/);

  // FRAGMENT_SHADER decodes isSuppressed & baseType for color branching, attenuates alpha by 0.40 when suppressed, preserves 1.0 when selected/hovered
  assert.match(FRAGMENT_SHADER, /float\s+isSuppressed\s*=\s*step\(\s*7\.5\s*,\s*vType\s*\)\s*;/);
  assert.match(FRAGMENT_SHADER, /float\s+baseType\s*=\s*vType\s*-\s*isSuppressed\s*\*\s*8\.0\s*;/);
  assert.match(FRAGMENT_SHADER, /baseType\s*>\s*2\.5/);
  assert.match(FRAGMENT_SHADER, /baseType\s*>\s*1\.5/);
  assert.match(FRAGMENT_SHADER, /baseType\s*>\s*0\.5/);
  assert.match(FRAGMENT_SHADER, /float\s+alphaScale\s*=\s*\(\s*isSelected\s*\|\|\s*isHovered\s*\)\s*\?\s*1\.0\s*:\s*mix\(\s*1\.0\s*,\s*0\.40\s*,\s*isSuppressed\s*\)\s*;/);
  assert.match(FRAGMENT_SHADER, /fragColor\s*=\s*vec4\(\s*color\s*,\s*coverage\s*\*\s*uOpacity\s*\*\s*alphaScale\s*\)\s*;/);
});
