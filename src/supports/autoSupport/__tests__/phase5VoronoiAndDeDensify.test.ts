import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import type { SupportState, Trunk } from '../../types';
import {
    computeStressReinforcePassCap,
    deDensifyLowUtilSupportsTopDown,
    planPhase5StressReinforceCandidates,
} from '../autoPlace';
import { computeRegionDensityBudget, type RegionDensityBudget } from '../zDensityBudget';

function make2DOverhangIsland(
    id: string,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    zAt: (x: number, y: number) => number,
): DetectedIsland {
    const pts: Array<{ x: number; y: number; z: number }> = [];
    let baseZ = Infinity;
    let maxZ = -Infinity;
    for (let x = xMin; x <= xMax + 1e-6; x += 0.5) {
        for (let y = yMin; y <= yMax + 1e-6; y += 0.5) {
            const z = zAt(x, y);
            pts.push({ x, y, z });
            if (z < baseZ) baseZ = z;
            if (z > maxZ) maxZ = z;
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(0.5 * (xMin + xMax), 0.5 * (yMin + yMax), baseZ),
        baseZ,
        maxZ,
        areaMm2: (xMax - xMin) * (yMax - yMin),
        surfaceAreaMm2: (xMax - xMin) * (yMax - yMin),
        overhangAngleDeg: 25,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(pts),
    };
}

function makeDummyTrunk(id: string, x: number, y: number, z: number): Trunk {
    return {
        id,
        modelId: 'm1',
        rootId: `root-${id}`,
        origin: 'overhang',
        segments: [],
        contactCone: {
            pos: { x, y, z },
            normal: { x: 0, y: 0, z: -1 },
            profile: { contactDiameterMm: 0.3, bodyDiameterMm: 1.0, lengthMm: 2.0 },
        },
    } as unknown as Trunk;
}

function stateWithTrunks(trunks: Trunk[]): SupportState {
    const state = {
        roots: {},
        trunks: {},
        stumps: {},
        branches: {},
        leaves: {},
        twigs: {},
        sticks: {},
        braces: {},
        knots: {},
        version: 0,
    } as unknown as SupportState;
    for (const t of trunks) {
        state.trunks[t.id] = t;
        state.roots[t.rootId] = {
            id: t.rootId,
            modelId: 'm1',
            transform: { pos: { x: t.contactCone?.pos.x ?? 0, y: t.contactCone?.pos.y ?? 0, z: 0 } },
        } as never;
    }
    return state;
}

test('P2R-C9: computeStressReinforcePassCap scales smoothly within [6, 24]', () => {
    assert.equal(computeStressReinforcePassCap(0, 10), 6);
    assert.equal(computeStressReinforcePassCap(200, 10), 6);

    const capMed = computeStressReinforcePassCap(800, 10);
    const capLarge = computeStressReinforcePassCap(1300, 10);
    const capHuge = computeStressReinforcePassCap(3000, 10);
    assert.ok(
        capMed > 6 && capMed < capLarge && capLarge < capHuge && capHuge === 24,
        `Expected 6 < ${capMed} < ${capLarge} < 24`,
    );

    const capLight = computeStressReinforcePassCap(1000, 20);
    const capPresetMed = computeStressReinforcePassCap(1000, 10);
    const capHeavy = computeStressReinforcePassCap(1000, 5);
    assert.ok(
        capLight < capPresetMed && capPresetMed < capHeavy,
        `Expected Light(${capLight}) < Med(${capPresetMed}) < Heavy(${capHeavy})`,
    );
});

test('P2R-C9: has2DFootprint Phase-5 reinforcement routes into Voronoi gaps with >= 0.85 * sPresetFlat spacing, while !has2DFootprint keeps flank ring (O9.4)', () => {
    const areaPerSupportMm2 = 10; // sPresetFlat = sqrt(10) ≈ 3.162 mm -> 0.85 * sPresetFlat ≈ 2.688 mm
    const sPresetFlat = Math.sqrt(areaPerSupportMm2);
    const expectedMinSpacing = 0.85 * sPresetFlat;

    const slopedOverhang = make2DOverhangIsland('oh-cap', 0, 14, 0, 14, (x) => 10 + 1.5 * x);
    const budget = computeRegionDensityBudget({
        nBase: 6,
        nTopo: 1,
        regionMeanZ: 20,
        zMin: 0,
        zMax: 100,
        regionAreaMm2: 196,
        areaPerSupportMm2,
    });
    const existingTips = [{ x: 7, y: 7, z: 20.5 }];

    const plan2D = planPhase5StressReinforceCandidates({
        targetPos: { x: 7, y: 7, z: 20.5 },
        targetUtilizationPct: 120,
        targetRegion: slopedOverhang,
        targetRegionBudget: budget,
        targetRegionPlacedCount: budget.nMax, // at nMax, still has nMaxStructural headroom
        existingTips,
        baseMinSpacingMm: 0.85,
        areaPerSupportMm2,
        passRemaining: 10,
        zRange: { zMin: 0, zMax: 100 },
    });

    assert.equal(plan2D.mode, 'voronoi2d');
    assert.ok(
        plan2D.effectiveMinSpacingMm >= expectedMinSpacing - 1e-6,
        `Expected effectiveMinSpacingMm (${plan2D.effectiveMinSpacingMm.toFixed(3)}) >= 0.85 * sPresetFlat (${expectedMinSpacing.toFixed(3)})`,
    );
    assert.ok(plan2D.voronoiPoints.length >= 2, `Expected >= 2 Voronoi-gap candidates, got ${plan2D.voronoiPoints.length}`);
    for (const pt of plan2D.voronoiPoints) {
        const dExisting = Math.hypot(pt.x - existingTips[0].x, pt.y - existingTips[0].y);
        assert.ok(
            dExisting >= expectedMinSpacing - 1e-3,
            `Voronoi pick (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)}) too close to existing tip (${dExisting.toFixed(2)} < ${expectedMinSpacing.toFixed(2)})`,
        );
    }
    for (let i = 0; i < plan2D.voronoiPoints.length; i++) {
        for (let j = i + 1; j < plan2D.voronoiPoints.length; j++) {
            const dPair = Math.hypot(
                plan2D.voronoiPoints[i].x - plan2D.voronoiPoints[j].x,
                plan2D.voronoiPoints[i].y - plan2D.voronoiPoints[j].y,
            );
            assert.ok(
                dPair >= expectedMinSpacing - 1e-3,
                `Voronoi picks ${i} and ${j} too close (${dPair.toFixed(2)} < ${expectedMinSpacing.toFixed(2)})`,
            );
        }
    }

    // !has2DFootprint discrete pole island (O9.4 contract): must stay on flankRing fallback.
    const discretePole: DetectedIsland = {
        id: 'v-lifted-pole',
        source: 'voxel',
        contact: new THREE.Vector3(0, 0, 6.0),
        baseZ: 6.0,
        maxZ: 6.0,
        areaMm2: 1.0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([{ x: 0, y: 0, z: 6.0 }]),
    };
    const planDiscrete = planPhase5StressReinforceCandidates({
        targetPos: { x: 0, y: 0, z: 6.0 },
        targetUtilizationPct: 140,
        targetRegion: discretePole,
        targetRegionBudget: undefined,
        targetRegionPlacedCount: 1,
        existingTips: [{ x: 0, y: 0, z: 6.0 }],
        baseMinSpacingMm: 0.85,
        areaPerSupportMm2,
        passRemaining: 10,
        zRange: { zMin: 0, zMax: 100 },
    });
    assert.equal(planDiscrete.mode, 'flankRing');
    assert.equal(planDiscrete.effectiveMinSpacingMm, 0.85);
    assert.equal(planDiscrete.maxSpawnsForTarget, 2);
});

test('P2R-C9: deDensifyLowUtilSupportsTopDown scopes per region, enforces 1.15 * sRegion anti-sag guard, and rolls back only failing region', () => {
    // Region A (sRegion = 3.0 mm -> 1.15 * sRegion = 3.45 mm):
    //   - tA1 at (0, 0, 50) has neighbor tA2 at (2.0, 0, 49.5) -> dist = 2.06 mm <= 3.45 mm -> eligible & removed.
    //   - tA3 at (10, 0, 55) has nearest neighbor tA2 at (2.0, 0, 49.5) -> dist = 9.71 mm > 3.45 mm -> protected by anti-sag guard!
    // Region B (sRegion = 3.0 mm -> 1.15 * sRegion = 3.45 mm):
    //   - tB1 at (30, 0, 60) has neighbor tB2 at (32, 0, 59.5) -> eligible, BUT verifyStress returns ok=false for reg-B -> rolled back!
    const trunks = [
        makeDummyTrunk('tA1', 0, 0, 50),
        makeDummyTrunk('tA2', 2.0, 0, 49.5),
        makeDummyTrunk('tA3', 10.0, 0, 55),
        makeDummyTrunk('tB1', 30, 0, 60),
        makeDummyTrunk('tB2', 32, 0, 59.5),
    ];
    const draft = stateWithTrunks(trunks);

    const budgetA: RegionDensityBudget = computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 90, zMin: 0, zMax: 100 });
    const budgetB: RegionDensityBudget = computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 90, zMin: 0, zMax: 100 });

    const verifyCalls: string[] = [];
    const result = deDensifyLowUtilSupportsTopDown({
        draft,
        candidates: [
            { entityId: 'tA3', kind: 'trunk', regionId: 'reg-A', tipPos: { x: 10, y: 0, z: 55 }, uPeak: 5, uTip: 5, rootId: 'root-tA3' },
            { entityId: 'tA1', kind: 'trunk', regionId: 'reg-A', tipPos: { x: 0, y: 0, z: 50 }, uPeak: 10, uTip: 10, rootId: 'root-tA1' },
            { entityId: 'tB1', kind: 'trunk', regionId: 'reg-B', tipPos: { x: 30, y: 0, z: 60 }, uPeak: 10, uTip: 10, rootId: 'root-tB1' },
        ],
        activeTipsByRegion: new Map([
            ['reg-A', [
                { entityId: 'tA1', pos: { x: 0, y: 0, z: 50 }, uTip: 10 },
                { entityId: 'tA2', pos: { x: 2.0, y: 0, z: 49.5 }, uTip: 15 },
                { entityId: 'tA3', pos: { x: 10.0, y: 0, z: 55 }, uTip: 5 },
            ]],
            ['reg-B', [
                { entityId: 'tB1', pos: { x: 30, y: 0, z: 60 }, uTip: 10 },
                { entityId: 'tB2', pos: { x: 32, y: 0, z: 59.5 }, uTip: 15 },
            ]],
        ]),
        placedByRegion: new Map([
            ['reg-A', 12],
            ['reg-B', 12],
        ]),
        regionBudgets: new Map([
            ['reg-A', budgetA],
            ['reg-B', budgetB],
        ]),
        regionSpacingById: new Map([
            ['reg-A', 3.0],
            ['reg-B', 3.0],
        ]),
        verifyStress: (_nextDraft, regionId) => {
            verifyCalls.push(regionId);
            if (regionId === 'reg-B') {
                return { ok: false, maxTipUtilizationPct: 92, maxMemberUtilizationPct: 80 };
            }
            return { ok: true, maxTipUtilizationPct: 40, maxMemberUtilizationPct: 35 };
        },
    });

    assert.deepEqual(verifyCalls.sort(), ['reg-A', 'reg-B'], 'verifyStress runs independently per region');
    assert.equal(result.removedIds.has('tA1'), true, 'tA1 within 1.15 * sRegion removed');
    assert.equal(result.removedIds.has('tA3'), false, 'tA3 > 1.15 * sRegion protected by anti-sag guard');
    assert.equal(result.removedIds.has('tB1'), false, 'tB1 rolled back because reg-B failed verifyStress');
    assert.deepEqual(result.rolledBackRegions, ['reg-B']);
    assert.equal(result.draft.trunks.tA1, undefined, 'tA1 removed from final draft');
    assert.ok(result.draft.trunks.tA3, 'tA3 preserved in final draft');
    assert.ok(result.draft.trunks.tB1, 'tB1 restored in final draft after reg-B rollback');
});
