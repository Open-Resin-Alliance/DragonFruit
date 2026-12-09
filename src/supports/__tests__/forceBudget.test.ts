import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import {
    buildForceBudgetMaxZBySurfaceId,
    collectForceBudgetSurfaces,
    computeForceBudget,
    computeForceBudgetFromGraph,
    computeForceBudgetPassCap,
    computeForceBudgetRegionHeadroom,
    computeSteepFlatForceBudgetMaxContacts,
    forceBudgetSurfaceTier,
} from '../autoSupport/forceBudget';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { computeLayerPeelForceAndCop, type SupportGraph } from '../autoSupport/supportGraphStress';
import type { RepresentativeLayer, RepresentativeLayerProfile, StefanPressureField } from '../autoSupport/tractionOptimization';
import { computeRegionDensityBudget, type RegionDensityBudget } from '../autoSupport/zDensityBudget';

function uniformField(): StefanPressureField {
    const nx = 4;
    const ny = 4;
    const pressure = new Float32Array(nx * ny).fill(1);
    return {
        minX: 0,
        minY: 0,
        cellMm: 1,
        nx,
        ny,
        pressure,
        peakPressureMm2: 1,
        meanPressureMm2: 1,
        integratedForceMm4: nx * ny,
        maskAreaMm2: nx * ny,
    };
}

function profileAt(zMm: number): RepresentativeLayerProfile {
    const layer: RepresentativeLayer = {
        zMm,
        areaMm2: 16,
        areaJumpRatio: 1,
        clusterSpanCount: 1,
        stefanField: uniformField(),
    };
    return { layers: [layer], peakAreaMm2: 16, sampledPlaneCount: 1 };
}

function flatIsland(): DetectedIsland {
    const points: Array<{ x: number; y: number; z?: number }> = [];
    for (let x = 0; x <= 4; x += 0.5) {
        for (let y = 0; y <= 4; y += 0.5) {
            points.push({ x, y, z: 10 });
        }
    }
    return {
        id: 'flat-16',
        source: 'overhang',
        contact: new THREE.Vector3(2, 2, 10),
        baseZ: 10,
        areaMm2: 16,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(points),
    };
}

const TIPS = [
    { entityId: 'a', pos: { x: 0.5, y: 1.5, z: 9 }, contactDiameterMm: 0.28 },
    { entityId: 'b', pos: { x: 3.5, y: 1.5, z: 9 }, contactDiameterMm: 0.28 },
];

test('splits the layer peel force across tips by nearest-cell area and conserves the total', () => {
    const profile = profileAt(10);
    const layerForceN = computeLayerPeelForceAndCop(profile.layers[0], 16).forceN;
    const report = computeForceBudget({ tips: TIPS, profile, islands: [flatIsland()], strengthMpa: 12 });

    assert.equal(report.rows.length, 2);
    assert.equal(report.layersEvaluated, 1);
    assert.equal(report.unattributedN, 0);
    assert.ok(Math.abs(report.totalDemandN - layerForceN) < 1e-6, 'demand conserves the layer force');
    for (const row of report.rows) {
        assert.ok(Math.abs(row.demandN - layerForceN / 2) < 1e-6, 'each half of the mask is one tip');
        assert.ok(row.utilizationPct < 100);
        assert.equal(row.addPoint, undefined, 'no addition below capacity');
    }
});

test('capacity is the weaker of the contact and the tip entity narrowest member', () => {
    const contactLimited = computeForceBudget({ tips: TIPS.slice(0, 1), profile: profileAt(10), islands: [], strengthMpa: 12 });
    const memberLimited = computeForceBudget({
        tips: [{ ...TIPS[0], memberDiameterMm: 0.2 }],
        profile: profileAt(10),
        islands: [],
        strengthMpa: 12,
    });

    assert.ok(Math.abs(contactLimited.rows[0].capacityN - 12 * Math.PI * 0.14 ** 2) < 1e-6);
    assert.ok(Math.abs(memberLimited.rows[0].capacityN - 12 * Math.PI * 0.1 ** 2) < 1e-6);
    assert.equal(memberLimited.rows[0].memberDiameterMm, 0.2);
});

test('over-budget tips carry an addition point on the down-facing surface in reach', () => {
    const report = computeForceBudget({
        tips: TIPS,
        profile: profileAt(10),
        islands: [flatIsland()],
        strengthMpa: 0.1,
    });

    assert.equal(report.overloadedTips, 2);
    assert.equal(report.skippedNoSurface, 0);
    for (const row of report.rows) {
        assert.ok(row.deficitN > 0);
        assert.ok(row.addPoint, 'addition point present');
        assert.equal(row.addPoint?.islandId, 'flat-16');
        assert.equal(row.addPoint?.steepFlat, false, 'a formation patch is class 1');
        assert.ok(Math.abs(row.addPoint!.pos.z - 10) < 1e-9);
        assert.deepEqual(row.addPoint?.normal, { x: 0, y: 0, z: -1 });
        assert.ok(row.addPoint!.snapMm <= 3.0 + 1e-9);
    }
});

test('a force-augmented steep flat is tagged as a class-2 add point', () => {
    const steep: DetectedIsland = {
        ...flatIsland(),
        id: 'steep-60',
        steepFlat: true,
        overhangAngleDeg: 60,
        surfaceNormal: { x: 0, y: Math.sin(Math.PI / 3), z: -Math.cos(Math.PI / 3) },
    };
    const report = computeForceBudget({
        tips: TIPS,
        profile: profileAt(10),
        islands: [steep],
        strengthMpa: 0.1,
    });
    assert.equal(report.overloadedTips, 2);
    for (const row of report.rows) {
        assert.equal(row.addPoint?.islandId, 'steep-60');
        assert.equal(row.addPoint?.steepFlat, true);
    }
});

test('collectForceBudgetSurfaces adds eligible steep flats and drops the unusable ones', () => {
    const formation: DetectedIsland = { ...flatIsland(), id: 'formation' };
    const steep60: DetectedIsland = { ...flatIsland(), id: 'steep-60', steepFlat: true, overhangAngleDeg: 60 };
    const steep80: DetectedIsland = { ...flatIsland(), id: 'steep-80', steepFlat: true, overhangAngleDeg: 80 };
    const interior: DetectedIsland = { ...flatIsland(), id: 'interior', steepFlat: true, overhangAngleDeg: 60, interior: true };
    const voxel: DetectedIsland = { ...flatIsland(), id: 'voxel', source: 'voxel', steepFlat: true, overhangAngleDeg: 60 };
    const surfaces = collectForceBudgetSurfaces([formation, steep60, steep80, interior, voxel], [formation]);
    assert.deepEqual(surfaces.map((island) => island.id), ['formation', 'steep-60']);
});

test('a layer with no active tip below it is reported as unattributed, not distributed', () => {
    const report = computeForceBudget({
        tips: TIPS.map((tip) => ({ ...tip, pos: { ...tip.pos, z: 20 } })),
        profile: profileAt(10),
        islands: [flatIsland()],
        strengthMpa: 12,
    });

    assert.equal(report.totalDemandN, 0);
    assert.ok(report.unattributedN > 0);
    assert.equal(report.overloadedTips, 0);
});

test('graph adapter takes contact diameters and the tip entity narrowest member', () => {
    const graph: SupportGraph = {
        nodes: [
            { id: 'n0', pos: { x: 0.5, y: 1.5, z: 9 }, kind: 'tip', fixed: false, entityId: 'leaf-1', tipContactDiameterMm: 0.25 },
            { id: 'n1', pos: { x: 3.5, y: 1.5, z: 9 }, kind: 'tip', fixed: false, entityId: 'leaf-2', tipContactDiameterMm: 0.28 },
        ],
        members: [
            { id: 'm0', entityId: 'leaf-1', entityKind: 'leaf', nodeA: 0, nodeB: 0, lengthMm: 5, diameterMm: 0.2, angleFromVerticalDeg: 0 },
            { id: 'm1', entityId: 'leaf-2', entityKind: 'leaf', nodeA: 1, nodeB: 1, lengthMm: 5, diameterMm: 0.9, angleFromVerticalDeg: 0 },
        ],
        rootCount: 0,
        tipCount: 2,
        braceCount: 0,
    };
    const report = computeForceBudgetFromGraph(graph, profileAt(10), [flatIsland()], 12);

    const byEntity = new Map(report.rows.map((row) => [row.entityId, row]));
    assert.ok(Math.abs(byEntity.get('leaf-1')!.capacityN - 12 * Math.PI * 0.1 ** 2) < 1e-6);
    assert.ok(Math.abs(byEntity.get('leaf-2')!.capacityN - 12 * Math.PI * 0.14 ** 2) < 1e-6);
});

test('report is deterministic and ordered worst-first', () => {
    const input = { tips: TIPS, profile: profileAt(10), islands: [flatIsland()], strengthMpa: 0.1 };
    const first = computeForceBudget(input);
    const second = computeForceBudget(input);

    assert.deepEqual(first, second);
    assert.ok(first.rows[0].utilizationPct >= first.rows[1].utilizationPct);
});

test('P1-C7: Step 2b computeForceBudget clips steepFlat addPoints to maxZBySurfaceId (steepFlatAnchorBandTop)', () => {
    // Tall tilted disk back face `o1` (`steepFlat = true`, Z = 5.6..186 mm, anchorBandTop = 68.9 mm).
    // Critical peel layer sits at Z = 107 mm over Y = 0..4, X = 0..4; `o1` rises from Z = 20 mm (at Y = -10)
    // to Z = 105 mm right under the Z = 107 mm layer (at Y = 2).
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 0; x <= 4; x += 1) {
        for (let y = -10; y <= 4; y += 1) {
            const z = 20 + ((y + 10) / 14) * 98; // y=-10 -> z=20, y=-3 -> z=69, y=2 -> z=104, y=4 -> z=118
            pts.push({ x, y, z });
        }
    }
    const o1: DetectedIsland = {
        id: 'o1',
        source: 'overhang',
        steepFlat: true,
        overhangAngleDeg: 60,
        surfaceNormal: { x: 0, y: -Math.sin(Math.PI / 3), z: -Math.cos(Math.PI / 3) },
        contact: new THREE.Vector3(2, -3, 68.9),
        baseZ: 5.6,
        maxZ: 186.0,
        areaMm2: 56,
        contactVoxels: footprintFromPoints(pts),
    };
    const anchorBandTop = 68.9;
    const maxZBySurfaceId = buildForceBudgetMaxZBySurfaceId([o1], false);
    assert.ok(Math.abs((maxZBySurfaceId.get('o1') ?? 0) - 68.74) < 0.2, 'buildForceBudgetMaxZBySurfaceId computes steepFlatAnchorBandTop');
    maxZBySurfaceId.set('o1', anchorBandTop);

    const lowerField: StefanPressureField = {
        ...uniformField(),
        minX: 0,
        minY: -7,
        nx: 4,
        ny: 8,
        pressure: new Float32Array(4 * 8).fill(1),
        integratedForceMm4: 32,
        maskAreaMm2: 32,
    };
    const tiltedProfile: RepresentativeLayerProfile = {
        layers: [
            { zMm: 55, areaMm2: 32, areaJumpRatio: 1, clusterSpanCount: 1, stefanField: lowerField },
            { zMm: 107, areaMm2: 64, areaJumpRatio: 2, clusterSpanCount: 1, stefanField: { ...uniformField(), integratedForceMm4: 64, maskAreaMm2: 64 } },
        ],
        peakAreaMm2: 64,
        sampledPlaneCount: 2,
    };

    const report = computeForceBudget({
        tips: [{ entityId: 't-low', pos: { x: 2, y: -8, z: 34 }, contactDiameterMm: 0.28 }],
        profile: tiltedProfile,
        islands: [o1],
        strengthMpa: 0.1,
        maxZBySurfaceId,
    });

    assert.equal(report.overloadedTips, 1);
    assert.ok(report.rows[0].addPoint, 'snap finds eligible voxel inside anchor band (z <= 68.9 mm)');
    assert.ok(
        report.rows[0].addPoint!.pos.z <= anchorBandTop + 1e-6,
        `Step 2b addPoint Z=${report.rows[0].addPoint!.pos.z.toFixed(2)} mm must not exceed anchorBandTop=${anchorBandTop} mm`,
    );

    // Upper steepFlat sector entirely above anchorBandTop produces no illegal addPoint.
    const oHighPts = [
        { x: 1, y: 1, z: 85 },
        { x: 2, y: 2, z: 95 },
        { x: 3, y: 3, z: 105 },
    ];
    const oHigh: DetectedIsland = {
        ...o1,
        id: 'o-high',
        baseZ: 85,
        maxZ: 105,
        contact: new THREE.Vector3(2, 2, 95),
        contactVoxels: footprintFromPoints(oHighPts),
    };
    const highReport = computeForceBudget({
        tips: [{ entityId: 't-low', pos: { x: 2, y: 1, z: 34 }, contactDiameterMm: 0.28 }],
        profile: profileAt(107),
        islands: [oHigh],
        strengthMpa: 0.1,
        maxZBySurfaceId: new Map([['o-high', anchorBandTop]]),
    });
    assert.equal(highReport.rows[0].addPoint, undefined, 'steepFlat entirely above maxZBySurfaceId cannot receive Step 2b addPoint');
    assert.equal(highReport.skippedNoSurface, 1);
});

test('P1-C7: covered <45° formation overhangs outrank placedCnt===0 steepFlat (Tier 2), and unbudgeted steepFlat headroom scales with anchorBandArea / sSteep^2', () => {
    const sphereBottomCap: DetectedIsland = { ...flatIsland(), id: 'o0', steepFlat: false, baseZ: 5, areaMm2: 180 };
    const uncoveredFormation: DetectedIsland = { ...flatIsland(), id: 'o-uncov', steepFlat: false, baseZ: 12, areaMm2: 12 };
    const uncoveredSideWall: DetectedIsland = { ...flatIsland(), id: 's-wall-0', steepFlat: true, overhangAngleDeg: 58, baseZ: 18, maxZ: 45, areaMm2: 120 };
    const budgetedSteepBelowTarget: DetectedIsland = { ...flatIsland(), id: 's-wall-1', steepFlat: true, overhangAngleDeg: 60, baseZ: 8, maxZ: 60, areaMm2: 300 };

    const budgets = new Map<string, RegionDensityBudget>([
        ['o0', computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 8, zMin: 0, zMax: 100 })],
        ['s-wall-1', computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 15, zMin: 0, zMax: 100 })],
    ]);
    // o0 already has 11 >= nZTarget (11) placed, with 1 remaining below nMax (12) -> Tier 1.
    // s-wall-0 has placedCnt === 0 (unbudgeted steepFlat) -> MUST stay Tier 2 (never Tier 0!).
    // s-wall-1 has placedCnt === 2 < nZTarget (budgeted steepFlat) -> MUST stay Tier 2!
    const placed = new Map<string, number>([
        ['o0', budgets.get('o0')!.nZTarget],
        ['o-uncov', 0],
        ['s-wall-0', 0],
        ['s-wall-1', 2],
    ]);

    assert.equal(forceBudgetSurfaceTier(uncoveredFormation, placed, budgets), 0, 'uncovered <45° formation overhang is Tier 0');
    assert.equal(forceBudgetSurfaceTier(sphereBottomCap, placed, budgets), 1, 'covered <45° formation overhang at nZTarget is Tier 1');
    assert.equal(forceBudgetSurfaceTier(uncoveredSideWall, placed, budgets), 2, 'placedCnt===0 steepFlat side-wall stays strictly in Tier 2');
    assert.equal(forceBudgetSurfaceTier(budgetedSteepBelowTarget, placed, budgets), 2, 'budgeted steepFlat below nZTarget stays strictly in Tier 2');
    assert.ok(
        forceBudgetSurfaceTier(sphereBottomCap, placed, budgets) < forceBudgetSurfaceTier(uncoveredSideWall, placed, budgets),
        'covered sphere bottom cap (Tier 1) strictly outranks placedCnt===0 steepFlat side-wall (Tier 2)',
    );

    // Preset-density x anchor-band-area scaling (no unlimited `needed`, no flat constant cap):
    const makeSteepSector = (id: string, surfaceAreaMm2: number, baseZ: number, maxZ: number): DetectedIsland => ({
        id,
        source: 'overhang',
        steepFlat: true,
        overhangAngleDeg: 60,
        surfaceNormal: { x: 0, y: Math.sin(Math.PI / 3), z: -Math.cos(Math.PI / 3) },
        contact: new THREE.Vector3(0, 0, baseZ),
        baseZ,
        maxZ,
        areaMm2: surfaceAreaMm2 * 0.5,
        surfaceAreaMm2,
    });

    const medSettings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 10 };
    const lightSettings = { ...medSettings, areaPerSupportMm2: 20 };
    const heavySettings = { ...medSettings, areaPerSupportMm2: 5 };

    const smallSector = makeSteepSector('s-small', 180, 10, 40);
    const medSector = makeSteepSector('s-med', 900, 10, 40);
    const largeSector = makeSteepSector('s-large', 2400, 10, 40);

    const nSmall = computeSteepFlatForceBudgetMaxContacts(smallSector, medSettings, { slenderPart: false });
    const nMed = computeSteepFlatForceBudgetMaxContacts(medSector, medSettings, { slenderPart: false });
    const nLarge = computeSteepFlatForceBudgetMaxContacts(largeSector, medSettings, { slenderPart: false });
    assert.ok(nSmall >= 1 && nSmall < nMed && nMed < nLarge, `area scaling monotonic without flat cap: ${nSmall} < ${nMed} < ${nLarge}`);

    const nLight = computeSteepFlatForceBudgetMaxContacts(largeSector, lightSettings, { slenderPart: false });
    const nHeavy = computeSteepFlatForceBudgetMaxContacts(largeSector, heavySettings, { slenderPart: false });
    assert.ok(nLight < nLarge && nLarge < nHeavy, `preset density scaling monotonic: Light(${nLight}) < Med(${nLarge}) < Heavy(${nHeavy})`);

    // Above anchorBandTop -> 0 contacts allowed and 0 headroom.
    const nAbove = computeSteepFlatForceBudgetMaxContacts(medSector, medSettings, { slenderPart: false, maxZMm: 8.0 });
    assert.equal(nAbove, 0, 'returns 0 when baseZ > anchorBandTop');

    const headroomMed = computeForceBudgetRegionHeadroom(
        medSector,
        medSector.id,
        32,
        new Map([[medSector.id, 1]]),
        new Map(),
        medSettings,
        { slenderPart: false },
    );
    assert.equal(headroomMed, Math.max(0, nMed - 1), 'unbudgeted steepFlat headroom equals nMaxSteep - curPlaced (not raw needed=32)');
});

test('P2R-C8: computeForceBudgetPassCap scales smoothly within [32, 180] and region headroom uses nMaxStructural', () => {
    // Lower bound for small/degenerate areas.
    assert.equal(computeForceBudgetPassCap(0, 10), 32);
    assert.equal(computeForceBudgetPassCap(120, 10), 32);
    assert.equal(computeForceBudgetPassCap(320, 10), 32);

    // Smooth monotonic scaling across medium to large areas.
    const capSmall = computeForceBudgetPassCap(200, 10);
    const capMed = computeForceBudgetPassCap(750, 10);
    const capLarge = computeForceBudgetPassCap(1400, 10);
    const capHuge = computeForceBudgetPassCap(4000, 10);
    assert.ok(capSmall === 32 && capSmall < capMed && capMed < capLarge && capLarge < capHuge && capHuge === 180,
        `Expected 32 < ${capMed} < ${capLarge} < 180`);

    // Preset density scaling: Light (20) < Med (10) < Heavy (5) for a 1000 mm² peak layer.
    const capLight = computeForceBudgetPassCap(1000, 20);
    const capPresetMed = computeForceBudgetPassCap(1000, 10);
    const capHeavy = computeForceBudgetPassCap(1000, 5);
    assert.ok(capLight < capPresetMed && capPresetMed < capHeavy,
        `Expected Light(${capLight}) < Med(${capPresetMed}) < Heavy(${capHeavy})`);

    // Region headroom uses nMaxStructural instead of diluted nMax.
    const capSurface: DetectedIsland = { ...flatIsland(), id: 'sphere-cap', steepFlat: false, baseZ: 5, areaMm2: 200 };
    const budget = computeRegionDensityBudget({
        nBase: 8,
        nTopo: 1,
        regionMeanZ: 10,
        zMin: 0,
        zMax: 100,
        regionAreaMm2: 200,
        areaPerSupportMm2: 10,
    });
    assert.ok(budget.nMaxStructural > budget.nMax);
    const headroom = computeForceBudgetRegionHeadroom(
        capSurface,
        capSurface.id,
        50,
        new Map([[capSurface.id, budget.nMax]]),
        new Map([[capSurface.id, budget]]),
        createDefaultAutoSupportSettings(),
    );
    assert.equal(headroom, budget.nMaxStructural - budget.nMax, 'headroom uses nMaxStructural even when curPlaced === nMax');
});
