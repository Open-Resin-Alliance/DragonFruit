import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { computeCausalComponentDeficits, computeForceBudget, computeForceBudgetFromGraph, collectForceBudgetSurfaces } from '../autoSupport/forceBudget';
import { computeLayerPeelForceAndCop, type SupportGraph } from '../autoSupport/supportGraphStress';
import type { RepresentativeLayer, RepresentativeLayerProfile, StefanPressureField } from '../autoSupport/tractionOptimization';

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

function twoPadField(): StefanPressureField {
    const nx = 6;
    const ny = 4;
    const pressure = new Float32Array(nx * ny);
    for (let row = 0; row < ny; row++) {
        for (const column of [0, 1, 4, 5]) {
            pressure[row * nx + column] = 1;
        }
    }
    return {
        minX: 0,
        minY: 0,
        cellMm: 1,
        nx,
        ny,
        pressure,
        peakPressureMm2: 1,
        meanPressureMm2: 1,
        integratedForceMm4: 16,
        maskAreaMm2: 16,
    };
}

function twoPadProfile(): RepresentativeLayerProfile {
    return {
        layers: [{
            zMm: 10,
            areaMm2: 16,
            areaJumpRatio: 1,
            clusterSpanCount: 1,
            stefanField: twoPadField(),
        }],
        peakAreaMm2: 16,
        sampledPlaneCount: 1,
    };
}

function padIsland(id: string, minX: number, maxX: number): DetectedIsland {
    const points: Array<{ x: number; y: number; z?: number }> = [];
    for (let x = minX; x <= maxX + 1e-9; x += 0.5) {
        for (let y = 0; y <= 4 + 1e-9; y += 0.5) {
            points.push({ x, y, z: 10 });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3((minX + maxX) / 2, 2, 10),
        baseZ: 10,
        areaMm2: (maxX - minX) * 4,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(points),
    };
}

function tipGraph(tips: Array<{ x: number; entityId: string }>): SupportGraph {
    const nodes: SupportGraph['nodes'] = tips.map((tip, index) => ({
        id: `n-${index}`,
        pos: { x: tip.x, y: 2, z: 9 },
        kind: 'tip',
        fixed: false,
        entityId: tip.entityId,
        entityKind: 'leaf',
        tipContactDiameterMm: 0.28,
    }));
    const members: SupportGraph['members'] = tips.map((tip, index) => ({
        id: `m-${index}`,
        entityId: tip.entityId,
        entityKind: 'leaf',
        nodeA: index,
        nodeB: index,
        lengthMm: 5,
        diameterMm: 1,
        angleFromVerticalDeg: 0,
    }));
    return { nodes, members, rootCount: 0, tipCount: tips.length, braceCount: 0 };
}

test('a disconnected pad cannot borrow load capacity from tips under another pad', () => {
    const islands = [padIsland('pad-a', 0, 2), padIsland('pad-b', 4, 6)];
    const profile = twoPadProfile();
    const layerForceN = computeLayerPeelForceAndCop(profile.layers[0], 16).forceN;

    const budget = computeForceBudget({
        tips: [{ entityId: 'a', pos: { x: 1, y: 2, z: 9 }, contactDiameterMm: 0.28 }],
        profile,
        islands,
        strengthMpa: 12,
    });
    assert.equal(budget.rows.length, 1);
    assert.ok(Math.abs(budget.rows[0].demandN - layerForceN / 2) < 1e-6, 'tip under pad A carries only pad A');
    assert.ok(Math.abs(budget.unattributedN - layerForceN / 2) < 1e-6, 'pad B demand is unattributed, not assigned to pad A');

    const oneTip = computeCausalComponentDeficits(tipGraph([{ x: 1, entityId: 'leaf-a' }]), profile, islands, 0.1);
    const twoTipsUnderA = computeCausalComponentDeficits(
        tipGraph([{ x: 1, entityId: 'leaf-a' }, { x: 1.5, entityId: 'leaf-b' }]),
        profile,
        islands,
        0.1,
    );
    const padBWithOne = oneTip.find((deficit) => deficit.copX > 3);
    const padBWithTwo = twoTipsUnderA.find((deficit) => deficit.copX > 3);
    const padAWithOne = oneTip.find((deficit) => deficit.copX < 3);
    assert.ok(padAWithOne && padAWithOne.tipEntityIds.includes('leaf-a'), 'pad A collects its own tip');
    assert.ok(padBWithOne && padBWithOne.capacityN === 0 && padBWithOne.tipEntityIds.length === 0,
        'pad B has no capacity under pad A tips');
    assert.ok(padBWithTwo && padBWithTwo.capacityN === 0, 'adding tips to A never gives B capacity');
    assert.ok(
        padBWithOne && padBWithTwo && Math.abs(padBWithTwo.deficitN - padBWithOne.deficitN) < 1e-9,
        'adding tips to A never reduces B deficit',
    );

    const noTips = computeCausalComponentDeficits(tipGraph([]), profile, islands, 0.1);
    assert.equal(noTips.length, 2, 'with no tips each disconnected pad is still a repair deficit');
    assert.ok(noTips.every((deficit) => deficit.capacityN === 0 && deficit.deficitN > 0));
});

test('a connected layer still shares capacity across tips', () => {
    const field = uniformField();
    const connectedProfile: RepresentativeLayerProfile = {
        layers: [{
            zMm: 10,
            areaMm2: 16,
            areaJumpRatio: 1,
            clusterSpanCount: 1,
            stefanField: field,
        }],
        peakAreaMm2: 16,
        sampledPlaneCount: 1,
    };
    const connectedIsland = flatIsland();
    const layerForceN = computeLayerPeelForceAndCop(connectedProfile.layers[0], 16).forceN;
    const budget = computeForceBudget({
        tips: [{ entityId: 'a', pos: { x: 1, y: 2, z: 9 }, contactDiameterMm: 0.28 }],
        profile: connectedProfile,
        islands: [connectedIsland],
        strengthMpa: 12,
    });
    assert.ok(Math.abs(budget.rows[0].demandN - layerForceN) < 1e-6, 'one connected component assigns the whole layer force');
    assert.equal(budget.unattributedN, 0);

    const one = computeCausalComponentDeficits(
        tipGraph([{ x: 1, entityId: 'leaf-a' }]),
        connectedProfile,
        [connectedIsland],
        0.1,
    );
    const two = computeCausalComponentDeficits(
        tipGraph([{ x: 1, entityId: 'leaf-a' }, { x: 3, entityId: 'leaf-b' }]),
        connectedProfile,
        [connectedIsland],
        0.1,
    );
    assert.equal(one.length, 1);
    assert.equal(two.length, 1);
    assert.ok(two[0].capacityN > one[0].capacityN, 'a second tip under the connected cross-section adds capacity');
    assert.ok(two[0].deficitN < one[0].deficitN, 'and lowers the deficit');
});

test('report is deterministic and ordered worst-first', () => {
    const input = { tips: TIPS, profile: profileAt(10), islands: [flatIsland()], strengthMpa: 0.1 };
    const first = computeForceBudget(input);
    const second = computeForceBudget(input);

    assert.deepEqual(first, second);
    assert.ok(first.rows[0].utilizationPct >= first.rows[1].utilizationPct);
});
