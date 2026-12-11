import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import type { Branch, Kickstand, Knot, Leaf, SupportOrigin, SupportState, Trunk } from '../../types';
import { getSettings, setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import { createEmptySupportCollections } from '../../supportTypeRegistry';
import { createDefaultAutoSupportSettings } from '../settings';
import type { CandidatePoint, ForestLedgerEntry } from '../types';
import {
    computeStressReinforcePassCap,
    deDensifyLowUtilSupportsTopDown,
    evaluateDeDensifyOverhangGuard,
    isDeDensifyExcludedDisplayId,
    isDeDensifyStressDeltaSafe,
    placeOneCandidate,
    planPhase5StressReinforceCandidates,
} from '../autoPlace';
import { createOwnedDraft, isOwnedDraft } from '../supportDraft';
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

function makeDummyLeaf(id: string, parentKnotId: string, x: number, y: number, z: number): Leaf {
    return {
        id,
        modelId: 'm1',
        parentKnotId,
        origin: 'overhang',
        segments: [],
        contactCone: {
            pos: { x, y, z },
            normal: { x: 0, y: 0, z: -1 },
            profile: { contactDiameterMm: 0.3, bodyDiameterMm: 0.8, lengthMm: 1.5 },
        },
    } as unknown as Leaf;
}

function makeDummyBranch(id: string, parentKnotId: string, x: number, y: number, z: number): Branch {
    return {
        id,
        modelId: 'm1',
        parentKnotId,
        origin: 'overhang',
        segments: [{ id: `seg-${id}` }],
        contactCone: {
            pos: { x, y, z },
            normal: { x: 0, y: 0, z: -1 },
            profile: { contactDiameterMm: 0.3, bodyDiameterMm: 1.0, lengthMm: 1.8 },
        },
    } as unknown as Branch;
}

function makeDummyKnot(id: string, parentShaftId: string): Knot {
    return {
        id,
        modelId: 'm1',
        parentShaftId,
        t: 0.5,
        diameterMm: 1.2,
    } as unknown as Knot;
}

test('EF-C5: prunes low-util consolidated Leaf & orphan Knot while preserving shared Knot, parent Trunk, kickstand Branch, and 90-deg convex corner fill-*', () => {
    const tHost = makeDummyTrunk('tHost', 0, 0, 48);
    (tHost as unknown as { segments: Array<{ id: string }> }).segments = [{ id: 'seg-tHost' }];
    const tCorner = makeDummyTrunk('tCorner', 0, 0, 53);
    const tMid = makeDummyTrunk('tMid', 2.0, 0, 53.1);
    const tAnchor1 = makeDummyTrunk('tAnchor1', 0, 2.0, 53);
    const tAnchor2 = makeDummyTrunk('tAnchor2', 4.0, 0, 53);

    const draft = stateWithTrunks([tHost, tCorner, tMid, tAnchor1, tAnchor2]);
    (draft as unknown as { kickstands: Record<string, Kickstand> }).kickstands = {};
    draft.knots.kSole = makeDummyKnot('kSole', 'seg-tHost');
    draft.knots.kShared = makeDummyKnot('kShared', 'seg-tHost');
    draft.knots.kOther = makeDummyKnot('kOther', 'seg-tHost');
    draft.knots.kKick = makeDummyKnot('kKick', 'seg-tHost');

    draft.leaves.leafSole = makeDummyLeaf('leafSole', 'kSole', 2.0, 0, 52.0);
    draft.leaves.leafShared = makeDummyLeaf('leafShared', 'kShared', 4.0, 0, 51.0);
    draft.leaves.leafSurvive = makeDummyLeaf('leafSurvive', 'kOther', 3.0, 0, 50.5);
    draft.branches.bKick = makeDummyBranch('bKick', 'kKick', 1.0, 2.0, 50.0);

    // Brace referencing kShared keeps kShared alive even when leafShared is pruned.
    draft.braces.br1 = {
        id: 'br1',
        modelId: 'm1',
        startKnotId: 'kShared',
        endKnotId: 'kOther',
        diameterMm: 0.8,
    } as never;

    // Noise-inflated budget with nDeDensifyFloor < nMin (unlocks up to 40% removals).
    const budget: RegionDensityBudget = {
        ...computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 50, zMin: 0, zMax: 100 }),
        nMin: 9,
        nZTarget: 9,
        nDeDensifyFloor: 5,
    };

    const result = deDensifyLowUtilSupportsTopDown({
        draft,
        candidates: [
            { entityId: 'tMid', kind: 'trunk', regionId: 'reg-A', tipPos: { x: 2.0, y: 0, z: 53.1 }, uPeak: 10, uTip: 10, rootId: 'root-tMid', isBracketedRimFill: true },
            { entityId: 'tCorner', kind: 'trunk', regionId: 'reg-A', tipPos: { x: 0, y: 0, z: 53 }, uPeak: 10, uTip: 10, rootId: 'root-tCorner', isBracketedRimFill: true },
            { entityId: 'leafSole', kind: 'leaf', regionId: 'reg-A', tipPos: { x: 2.0, y: 0, z: 52.0 }, uPeak: 36, uTip: 7, parentKnotId: 'kSole' },
            { entityId: 'leafShared', kind: 'leaf', regionId: 'reg-A', tipPos: { x: 4.0, y: 0, z: 51.0 }, uPeak: 36, uTip: 7, parentKnotId: 'kShared' },
        ],
        activeTipsByRegion: new Map([
            ['reg-A', [
                { entityId: 'tCorner', pos: { x: 0, y: 0, z: 53 }, uTip: 10 },
                { entityId: 'tMid', pos: { x: 2.0, y: 0, z: 53.1 }, uTip: 10 },
                { entityId: 'tAnchor1', pos: { x: 0, y: 2.0, z: 53 }, uTip: 12 },
                { entityId: 'tAnchor2', pos: { x: 4.0, y: 0, z: 53 }, uTip: 12 },
                { entityId: 'leafSole', pos: { x: 2.0, y: 0, z: 52.0 }, uTip: 7 },
                { entityId: 'leafShared', pos: { x: 4.0, y: 0, z: 51.0 }, uTip: 7 },
                { entityId: 'leafSurvive', pos: { x: 3.0, y: 0, z: 50.5 }, uTip: 12 },
                { entityId: 'bKick', pos: { x: 1.0, y: 2.0, z: 50.0 }, uTip: 15 },
            ]],
        ]),
        placedByRegion: new Map([['reg-A', 10]]),
        regionBudgets: new Map([['reg-A', budget]]),
        regionSpacingById: new Map([['reg-A', 2.5]]), // 1.15 * 2.5 = 2.875 mm
        verifyStress: () => ({ ok: true, maxTipUtilizationPct: 35, maxMemberUtilizationPct: 45 }),
    });

    assert.equal(result.removedIds.has('tMid'), true, '180-deg bracketed rim fill tMid pruned');
    assert.equal(result.removedIds.has('tCorner'), false, '90-deg convex corner tCorner protected by two-sided bracketing guard');
    assert.equal(result.removedIds.has('leafSole'), true, 'sole-knot redundant leafSole pruned');
    assert.equal(result.removedIds.has('leafShared'), true, 'shared-knot redundant leafShared pruned');
    assert.equal(result.draft.leaves.leafSole, undefined, 'leafSole removed from draft');
    assert.equal(result.draft.knots.kSole, undefined, 'orphan knot kSole deleted after leafSole removal');
    assert.ok(result.draft.knots.kShared, 'shared knot kShared preserved because br1 references it');
    assert.ok(result.draft.trunks.tHost, 'parent host trunk preserved');
    assert.ok(result.draft.roots['root-tHost'], 'parent host root preserved');
    assert.ok(result.draft.trunks.tHost.contactCone, 'parent host cone preserved');
    assert.ok(result.draft.branches.bKick, 'kickstand-hosted branch preserved');
});

test('EF-C5 (D2b): within <= 0.6 mm Z band, prunes consolidated Leaf before bare Trunk', () => {
    const tHost = makeDummyTrunk('tHost', 1.0, 1.0, 49.5);
    (tHost as unknown as { segments: Array<{ id: string }> }).segments = [{ id: 'seg-tHost' }];
    const tBare = makeDummyTrunk('tBare', 0, 0, 50.4);
    const draft = stateWithTrunks([tHost, tBare]);
    draft.knots.kSib = makeDummyKnot('kSib', 'seg-tHost');
    draft.leaves.leafSib = makeDummyLeaf('leafSib', 'kSib', 2.0, 0, 50.0);

    // Only 1 removal allowed: initialCount = 10, floorCount = 9.
    const budget: RegionDensityBudget = {
        ...computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 50, zMin: 0, zMax: 100 }),
        nMin: 9,
        nZTarget: 9,
        nDeDensifyFloor: 9,
    };

    const result = deDensifyLowUtilSupportsTopDown({
        draft,
        candidates: [
            { entityId: 'tBare', kind: 'trunk', regionId: 'reg-A', tipPos: { x: 0, y: 0, z: 50.4 }, uPeak: 5, uTip: 5, rootId: 'root-tBare' },
            { entityId: 'leafSib', kind: 'leaf', regionId: 'reg-A', tipPos: { x: 2.0, y: 0, z: 50.0 }, uPeak: 35, uTip: 10, parentKnotId: 'kSib' },
        ],
        activeTipsByRegion: new Map([
            ['reg-A', [
                { entityId: 'tHost', pos: { x: 1.0, y: 1.0, z: 49.5 }, uTip: 12 },
                { entityId: 'tBare', pos: { x: 0, y: 0, z: 50.4 }, uTip: 5 },
                { entityId: 'leafSib', pos: { x: 2.0, y: 0, z: 50.0 }, uTip: 10 },
            ]],
        ]),
        placedByRegion: new Map([['reg-A', 10]]),
        regionBudgets: new Map([['reg-A', budget]]),
        regionSpacingById: new Map([['reg-A', 3.0]]),
        verifyStress: () => ({ ok: true, maxTipUtilizationPct: 30, maxMemberUtilizationPct: 30 }),
    });

    assert.equal(result.removedIds.has('leafSib'), true, 'leafSib within 0.6mm Z band pruned before bare trunk');
    assert.equal(result.removedIds.has('tBare'), false, 'bare trunk preserved when floor reached after pruning leaf');
    assert.equal(result.draft.knots.kSib, undefined, 'orphan knot kSib deleted');
    assert.ok(result.draft.trunks.tBare, 'tBare still present in draft');
});

test('EF-C5: OwnedDraft failed verifyStress rollback restores 100% of entities and knots without in-place mutation corruption', () => {
    const tHost = makeDummyTrunk('tHost', 0, 0, 49.5);
    (tHost as unknown as { segments: Array<{ id: string }> }).segments = [{ id: 'seg-tHost' }];
    const t2 = makeDummyTrunk('t2', 2.0, 0, 50.0);
    const raw = stateWithTrunks([tHost, t2]);
    raw.knots.k1 = makeDummyKnot('k1', 'seg-tHost');
    raw.leaves.leaf1 = makeDummyLeaf('leaf1', 'k1', 1.0, 0, 50.2);

    const ownedDraft = createOwnedDraft(raw);
    assert.equal(isOwnedDraft(ownedDraft), true);

    const budget: RegionDensityBudget = computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 90, zMin: 0, zMax: 100 });
    const result = deDensifyLowUtilSupportsTopDown({
        draft: ownedDraft,
        candidates: [
            { entityId: 'leaf1', kind: 'leaf', regionId: 'reg-A', tipPos: { x: 1.0, y: 0, z: 50.2 }, uPeak: 20, uTip: 8, parentKnotId: 'k1' },
            { entityId: 't2', kind: 'trunk', regionId: 'reg-A', tipPos: { x: 2.0, y: 0, z: 50.0 }, uPeak: 12, uTip: 12, rootId: 'root-t2' },
        ],
        activeTipsByRegion: new Map([
            ['reg-A', [
                { entityId: 'tHost', pos: { x: 0, y: 0, z: 49.5 }, uTip: 10 },
                { entityId: 'leaf1', pos: { x: 1.0, y: 0, z: 50.2 }, uTip: 8 },
                { entityId: 't2', pos: { x: 2.0, y: 0, z: 50.0 }, uTip: 12 },
            ]],
        ]),
        placedByRegion: new Map([['reg-A', 12]]),
        regionBudgets: new Map([['reg-A', budget]]),
        regionSpacingById: new Map([['reg-A', 3.0]]),
        verifyStress: () => ({ ok: false, maxTipUtilizationPct: 91, maxMemberUtilizationPct: 88 }),
    });

    assert.equal(result.removedIds.size, 0, 'no entities removed on rollback');
    assert.deepEqual(result.rolledBackRegions, ['reg-A']);
    assert.equal(isOwnedDraft(result.draft), true, 'owned-draft contract preserved on return');
    assert.ok(result.draft.leaves.leaf1, 'leaf1 restored after OwnedDraft rollback');
    assert.ok(result.draft.knots.k1, 'k1 restored after OwnedDraft rollback');
    assert.ok(result.draft.trunks.t2, 't2 restored after OwnedDraft rollback');
    assert.ok(result.draft.roots['root-t2'], 'root-t2 restored after OwnedDraft rollback');
});

test('EF-C5: local FEA independence check allows pruning on component A despite isolated 103% member on component B with deltaUtil = 0%', () => {
    const baseline = {
        overloadedTips: 0,
        overloadedMembers: 1,
        baseTipUtilByEntity: new Map([['tA', 10], ['tB', 20]]),
        baseMemberUtilByEntity: new Map([['mA', 15], ['mB', 103]]),
    };

    // Component A tips/members rise modestly (<= 85%), component B stays at 103% (delta = 0%): SAFE!
    assert.equal(
        isDeDensifyStressDeltaSafe(
            {
                overloadedTips: 0,
                overloadedMembers: 1,
                tipPoints: [
                    { entityId: 'tA', utilizationPct: 18 },
                    { entityId: 'tB', utilizationPct: 20 },
                ],
                memberSegments: [
                    { entityId: 'mA', utilizationPct: 22 },
                    { entityId: 'mB', utilizationPct: 103 },
                ],
            },
            baseline,
        ),
        true,
        'unchanged 103% member on unrelated component B must not roll back component A',
    );

    // If component B's overloaded member increases by > 0.25%, reject!
    assert.equal(
        isDeDensifyStressDeltaSafe(
            {
                overloadedTips: 0,
                overloadedMembers: 1,
                tipPoints: [
                    { entityId: 'tA', utilizationPct: 18 },
                    { entityId: 'tB', utilizationPct: 20 },
                ],
                memberSegments: [
                    { entityId: 'mA', utilizationPct: 22 },
                    { entityId: 'mB', utilizationPct: 103.5 },
                ],
            },
            baseline,
        ),
        false,
        'increasing an already-overloaded member by > 0.25% must roll back',
    );

    // If component A's tip increases above 85%, reject!
    assert.equal(
        isDeDensifyStressDeltaSafe(
            {
                overloadedTips: 0,
                overloadedMembers: 1,
                tipPoints: [
                    { entityId: 'tA', utilizationPct: 86 },
                    { entityId: 'tB', utilizationPct: 20 },
                ],
                memberSegments: [
                    { entityId: 'mA', utilizationPct: 22 },
                    { entityId: 'mB', utilizationPct: 103 },
                ],
            },
            baseline,
        ),
        false,
        'increasing a local tip above 85% must roll back',
    );
});

test('TD-C1: commitGridDecision promoteOccupiedHost preserves origin (island & stabilizer) and updates forestLedger in-place', () => {
    const prevSettings = getSettings();
    try {
        for (const originalOrigin of ['island', 'stabilizer'] as SupportOrigin[]) {
            const settings = createDefaultSettings();
            setSettings({
                ...settings,
                grid: { ...settings.grid, enabled: true, spacingMm: 2.0 },
            });

            const lowerTrunkId = `trunk-${originalOrigin}`;
            const lowerRootId = `root-${originalOrigin}`;
            const draft: SupportState = {
                ...createEmptySupportCollections(),
                selectedId: null,
                hoveredId: null,
                roots: {
                    [lowerRootId]: {
                        id: lowerRootId,
                        modelId: 'm1',
                        transform: { pos: { x: 0, y: 0, z: 0 } },
                        diameter: 2.5,
                        diskHeight: 0.5,
                        coneHeight: 0.5,
                    } as never,
                },
                trunks: {
                    [lowerTrunkId]: {
                        id: lowerTrunkId,
                        modelId: 'm1',
                        origin: originalOrigin,
                        rootId: lowerRootId,
                        segments: [{
                            id: `seg-${lowerTrunkId}`,
                            diameter: 1.0,
                            bottomJoint: { id: `j0-${lowerTrunkId}`, pos: { x: 0, y: 0, z: 1.0 }, diameter: 1.0 },
                            topJoint: { id: `j1-${lowerTrunkId}`, pos: { x: 0, y: 0, z: 7.0 }, diameter: 1.0 },
                        }],
                        contactCone: {
                            id: `cone-${lowerTrunkId}`,
                            pos: { x: 0.4, y: 0, z: 8.0 },
                            normal: { x: 0, y: 0, z: -1 },
                            profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 1.0, lengthMm: 2.0, penetrationMm: 0 },
                        },
                    } as never,
                },
            };

            const forestLedger: ForestLedgerEntry[] = [
                {
                    displayId: `cand-${originalOrigin}`,
                    kind: 'trunk',
                    entityId: lowerTrunkId,
                    islandId: `isl-${originalOrigin}`,
                    areaMm2: 4.0,
                    zHeight: 8.0,
                    preset: 'detail',
                    bandShaftMm: 1.0,
                },
            ];

            // Arriving tall contact > 10 mm above standing bare trunk on grid node (0, 0) triggers promoteOccupiedHost.
            const tallCandidate: CandidatePoint = {
                id: `tall-overhang-${originalOrigin}`,
                modelId: 'm1',
                source: 'overhang',
                gridPoint: true,
                islandId: 'oh-tall',
                islandAreaMm2: 20.0,
                zHeight: 22.0,
                priority: 1,
                tipPos: { x: 0, y: 0, z: 22.0 },
                tipNormal: { x: 0, y: 0, z: -1 },
            };

            const res = placeOneCandidate(
                tallCandidate,
                draft,
                createDefaultAutoSupportSettings(),
                new Set([lowerTrunkId]),
                undefined,
                undefined,
                false,
                new WeakSet([tallCandidate]),
                false,
                undefined,
                undefined,
                undefined,
                forestLedger,
            );

            assert.equal(res.kind, 'trunk', `tall candidate promotes occupied node for ${originalOrigin}`);
            assert.equal(res.draft.trunks[lowerTrunkId], undefined, `lower trunk ${lowerTrunkId} replaced`);

            const rehostedMembers = [
                ...Object.values(res.draft.leaves).map((m) => ({ kind: 'leaf' as const, entity: m })),
                ...Object.values(res.draft.branches).map((m) => ({ kind: 'branch' as const, entity: m })),
            ];
            assert.equal(rehostedMembers.length, 1, `lower ${originalOrigin} contact rehosted as Leaf/Branch`);
            assert.equal(
                rehostedMembers[0].entity.origin,
                originalOrigin,
                `rehosted member preserves origin='${originalOrigin}' instead of overwriting to 'overhang'`,
            );

            // forestLedger row for replaced trunk must be updated in-place to the rehosted Leaf/Branch.
            assert.equal(forestLedger.length, 1);
            assert.equal(forestLedger[0].displayId, `cand-${originalOrigin}`);
            assert.equal(forestLedger[0].islandId, `isl-${originalOrigin}`);
            assert.equal(forestLedger[0].entityId, rehostedMembers[0].entity.id);
            assert.equal(forestLedger[0].kind, rehostedMembers[0].kind);
        }
    } finally {
        setSettings(prevSettings);
    }
});

test('PR-C2: isDeDensifyStressDeltaSafe rejects maxTipRockingMm regressions and rolls back speculative removal', () => {
    const lowRockBaseline = {
        overloadedTips: 0,
        overloadedMembers: 0,
        maxTipRockingMm: 0.08,
        baseTipUtilByEntity: new Map([['tA', 10], ['tB', 15]]),
        baseMemberUtilByEntity: new Map([['mA', 12], ['mB', 18]]),
    };

    assert.equal(
        isDeDensifyStressDeltaSafe(
            { overloadedTips: 0, overloadedMembers: 0, maxTipRockingMm: 0.15 },
            lowRockBaseline,
        ),
        true,
        'rocking at 0.15 mm ceiling stays safe',
    );
    assert.equal(
        isDeDensifyStressDeltaSafe(
            { overloadedTips: 0, overloadedMembers: 0, maxTipRockingMm: 0.16 },
            lowRockBaseline,
        ),
        false,
        'rocking > 0.15 mm must be rejected when baseline <= 0.15 mm',
    );

    const elevatedRockBaseline = {
        ...lowRockBaseline,
        maxTipRockingMm: 0.22,
    };
    assert.equal(
        isDeDensifyStressDeltaSafe(
            { overloadedTips: 0, overloadedMembers: 0, maxTipRockingMm: 0.2205 },
            elevatedRockBaseline,
        ),
        true,
        'already-rocking baseline tolerates <= 1e-3 mm numerical jitter',
    );
    assert.equal(
        isDeDensifyStressDeltaSafe(
            { overloadedTips: 0, overloadedMembers: 0, maxTipRockingMm: 0.222 },
            elevatedRockBaseline,
        ),
        false,
        'rocking increase > 1e-3 mm above already-elevated baseline must be rejected',
    );

    // Speculative removal in deDensifyLowUtilSupportsTopDown must roll back when rocking exceeds gate.
    const t1 = makeDummyTrunk('tR1', 0, 0, 50);
    const t2 = makeDummyTrunk('tR2', 2.0, 0, 49.8);
    const draft = stateWithTrunks([t1, t2]);
    const budget = computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 90, zMin: 0, zMax: 100 });
    const res = deDensifyLowUtilSupportsTopDown({
        draft,
        candidates: [
            { entityId: 'tR1', kind: 'trunk', regionId: 'reg-rock', tipPos: { x: 0, y: 0, z: 50 }, uPeak: 10, uTip: 10, rootId: 'root-tR1' },
        ],
        activeTipsByRegion: new Map([
            ['reg-rock', [
                { entityId: 'tR1', pos: { x: 0, y: 0, z: 50 }, uTip: 10 },
                { entityId: 'tR2', pos: { x: 2.0, y: 0, z: 49.8 }, uTip: 15 },
            ]],
        ]),
        placedByRegion: new Map([['reg-rock', 12]]),
        regionBudgets: new Map([['reg-rock', budget]]),
        regionSpacingById: new Map([['reg-rock', 3.0]]),
        verifyStress: () => {
            const after = { overloadedTips: 0, overloadedMembers: 0, maxTipRockingMm: 0.19 };
            return {
                ok: isDeDensifyStressDeltaSafe(after, lowRockBaseline),
                maxTipUtilizationPct: 30,
                maxMemberUtilizationPct: 25,
                maxTipRockingMm: after.maxTipRockingMm,
            };
        },
    });
    assert.equal(res.removedIds.size, 0, 'rocking spike must roll back removal');
    assert.deepEqual(res.rolledBackRegions, ['reg-rock']);
    assert.ok(res.draft.trunks.tR1, 'tR1 preserved after rocking rollback');
});

test('PR-C2: evaluateDeDensifyOverhangGuard protects grid-* candidates on steepFlat, interior, and nearBase overhangs', () => {
    const zMin = 0;
    const baseWindowMm = 4.0;

    // steepFlat overhang must exclude even grid-* entries.
    assert.deepEqual(
        evaluateDeDensifyOverhangGuard(
            'grid-10',
            { steepFlat: true, interior: false, baseZ: 20, maxZ: 30 },
            28,
            zMin,
            baseWindowMm,
        ),
        { excluded: true },
    );

    // interior overhang must exclude even grid-* entries.
    assert.deepEqual(
        evaluateDeDensifyOverhangGuard(
            'grid-11',
            { steepFlat: false, interior: true, baseZ: 20, maxZ: 30 },
            28,
            zMin,
            baseWindowMm,
        ),
        { excluded: true },
    );

    // nearBase (model base window) must exclude even grid-* entries.
    assert.deepEqual(
        evaluateDeDensifyOverhangGuard(
            'grid-12',
            { steepFlat: false, interior: false, baseZ: 1.5, maxZ: 5.0 },
            3.5,
            zMin,
            baseWindowMm,
        ),
        { excluded: true },
    );

    // nearBase (region base margin) must exclude even grid-* entries.
    assert.deepEqual(
        evaluateDeDensifyOverhangGuard(
            'grid-13',
            { steepFlat: false, interior: false, baseZ: 20, maxZ: 30 },
            21.5, // <= 20 + max(0.45, 0.18 * 10 = 1.8) = 21.8
            zMin,
            baseWindowMm,
        ),
        { excluded: true },
    );

    // Missing overhang metadata must exclude.
    assert.deepEqual(
        evaluateDeDensifyOverhangGuard('grid-14', undefined, 28, zMin, baseWindowMm),
        { excluded: true },
    );

    // Eligible elevated overhang: grid-* is allowed without rim-fill bracketing, non-grid-* requires rim-fill bracketing.
    assert.deepEqual(
        evaluateDeDensifyOverhangGuard(
            'grid-15',
            { steepFlat: false, interior: false, baseZ: 20, maxZ: 30 },
            28,
            zMin,
            baseWindowMm,
        ),
        { excluded: false, isBracketedRimFill: false },
    );
    assert.deepEqual(
        evaluateDeDensifyOverhangGuard(
            'fill-15',
            { steepFlat: false, interior: false, baseZ: 20, maxZ: 30 },
            28,
            zMin,
            baseWindowMm,
        ),
        { excluded: false, isBracketedRimFill: true },
    );
});

test('PR-C2: isDeDensifyExcludedDisplayId excludes auto-stabilizer-, stab-, and reinf- prefixes', () => {
    for (const id of [
        'auto-stabilizer-b1-1200-0',
        'stab-0',
        'reinf-oh-1-0',
        'fill-bumper-2',
        'collar-3',
        'start-4',
        'island-5',
        'minima-6',
    ]) {
        assert.equal(isDeDensifyExcludedDisplayId(id), true, `expected ${id} to be excluded`);
    }
    for (const id of ['grid-1', 'fill-1', 'overhang-7']) {
        assert.equal(isDeDensifyExcludedDisplayId(id), false, `expected ${id} to remain eligible`);
    }
});
