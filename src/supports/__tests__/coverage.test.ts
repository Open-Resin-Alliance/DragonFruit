import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { initializeBVH } from '../../utils/bvh';

import {
    collectSupportTips,
    computeRegionCoverage,
    findUncoveredClusters,
    buildGapFillCandidates,
    coverageRadiusForArea,
    coverageRadiusForRegion,
    hasSolidSurfaceBridge,
    TIP_COVERAGE_RADIUS_MM,
    REGION_COVERAGE_TARGET,
} from '../autoSupport/coverage';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { collectContactPositions, computeAutoSupportPlan } from '../autoSupport/autoPlace';
import { assessStartSupport } from '../autoSupport/startIslands';
import { setModelMesh } from '../autoSupport/meshStore';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings, setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { getSnapshot, resetKickstandsInState, resetStore, setSnapshot } from '../state';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import { HIGH_LEVERAGE_SPAN_MM, HoldingTipIndex, longestFreeSpanCell, MAX_FREE_SPAN_MM } from '../autoSupport/supportSpan';
import { DEFAULT_TIP_PROFILE } from '../SupportPrimitives/ContactCone/types';
import type { ContactCone, ContactDiskProfile } from '../SupportPrimitives/ContactCone/types';
import type { ContactDisk, SupportState, Vec3 } from '../types';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rectRegion(id: string, minX: number, maxX: number, minY: number, maxY: number, z: number = 10): DetectedIsland {
    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = minX; x <= maxX; x += 0.25) {
        for (let y = minY; y <= maxY; y += 0.25) {
            contactVoxels.push({ x, y, z });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, z),
        baseZ: z,
        areaMm2: (maxX - minX) * (maxY - minY),
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(contactVoxels),
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('coverage is 0 without tips and ~1 with dense tips', () => {
    const region = rectRegion('o0', -10, 10, -10, 10);
    assert.equal(computeRegionCoverage(region, []), 0);

    // Dense tip grid at 2mm spacing over the whole footprint.
    const tips = [];
    for (let x = -9; x <= 9; x += 2) {
        for (let y = -9; y <= 9; y += 2) {
            tips.push({ x, y, z: 10 });
        }
    }
    const cov = computeRegionCoverage(region, tips);
    assert.ok(cov > 0.99, `dense tips cover ~everything, got ${cov}`);
});

test('coverage is footprint-aware (a corner tip does not cover the far side)', () => {
    const region = rectRegion('o0', -10, 10, -10, 10);
    // One tip at the center covers ~7% of a 20×20 footprint with a 3mm disc.
    const cov = computeRegionCoverage(region, [{ x: 0, y: 0, z: 10 }]);
    const expected = (Math.PI * TIP_COVERAGE_RADIUS_MM * TIP_COVERAGE_RADIUS_MM) / 400;
    assert.ok(Math.abs(cov - expected) < 0.01, `center tip coverage ${cov} ≈ ${expected}`);
});

test('findUncoveredClusters returns clusters away from covered areas', () => {
    const region = rectRegion('o0', -10, 10, -10, 10);
    // Tip at the center: uncovered voxels form one big cluster (square minus
    // disc is connected), with a centroid pulled off-center toward -x/-y.
    const clusters = findUncoveredClusters(region, [{ x: 5, y: 5, z: 10 }]);
    assert.equal(clusters.length, 1, 'one connected uncovered region');
    const c = clusters[0];
    assert.ok(c.x < 3 && c.y < 3, `centroid pulled away from the tip (${c.x.toFixed(1)}, ${c.y.toFixed(1)})`);
    assert.ok(Math.abs(c.z - 10) < 1e-6, 'cluster carries the surface Z');
});

test('no tips → no gap clusters (the main grid handles the region)', () => {
    const region = rectRegion('o0', -10, 10, -10, 10);
    assert.deepEqual(findUncoveredClusters(region, []), []);
});

test('buildGapFillCandidates creates standalone grid-point candidates for under-covered regions', () => {
    const region = rectRegion('o0', -10, 10, -10, 10);
    const settings = createDefaultAutoSupportSettings();
    const candidates = buildGapFillCandidates([region], settings, [{ x: 0, y: 0, z: 10 }]);

    assert.ok(candidates.length >= 1, 'under-covered region gets gap-fill candidates');
    assert.ok(candidates.every((c) => c.gridPoint === true), 'gap-fill points are standalone trunks');
    assert.deepEqual(candidates[0].tipNormal, { x: 0, y: 0, z: -1 }, 'region normal carried');
});

test('fully covered region gets no gap-fill candidates', () => {
    const region = rectRegion('o0', -10, 10, -10, 10);
    const tips = [];
    for (let x = -9; x <= 9; x += 2) {
        for (let y = -9; y <= 9; y += 2) {
            tips.push({ x, y, z: 10 });
        }
    }
    const settings = createDefaultAutoSupportSettings();
    const candidates = buildGapFillCandidates([region], settings, tips);
    assert.equal(candidates.length, 0, 'coverage target met → no fill');
});

test('a thin uncovered sliver below the area floor still counts as a gap when it spans', () => {
    // 5mm × 0.25mm bare line = 1.31mm², under MIN_GAP_CLUSTER_MM2 (1.5) but a
    // 5mm unsupported span. The old area-only floor dropped it.
    const voxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -2.5; x <= 2.5 + 1e-9; x += 0.25) voxels.push({ x, y: 0, z: 10 });
    const region: DetectedIsland = {
        ...rectRegion('sliver', -2.5, 2.5, 0, 0),
        areaMm2: 1.3125,
        contactVoxels: footprintFromPoints(voxels),
    };
    const tips = [{ x: 0, y: -10, z: 10 }];
    const clusters = findUncoveredClusters(region, tips);
    assert.equal(clusters.length, 1, 'thin long bare sliver is a gap cluster');
    assert.ok(5 >= HIGH_LEVERAGE_SPAN_MM);

    const candidates = buildGapFillCandidates([region], createDefaultAutoSupportSettings(), tips);
    assert.ok(candidates.some((c) => c.id.startsWith('gap-sliver')), 'sliver gets a gap candidate');
});

test('a covered region with a long free span still gets one span contact', () => {
    // 8×2mm sloped strip, tips 15mm below: grown 4.5mm discs cover every cell
    // (coverage target met) but the centre is 4.12mm from the nearest holding
    // tip, so the cantilever needs a contact of its own.
    const region: DetectedIsland = {
        ...rectRegion('bridge', -4, 4, -1, 1, 10),
        areaMm2: 16,
        overhangAngleDeg: 35,
    };
    const tips = [
        { x: -4, y: 0, z: -5 },
        { x: 4, y: 0, z: -5 },
    ];
    assert.ok(computeRegionCoverage(region, tips) >= REGION_COVERAGE_TARGET, 'coverage target met');

    const candidates = buildGapFillCandidates([region], createDefaultAutoSupportSettings(), tips);
    const span = candidates.filter((c) => c.id.startsWith('span-bridge'));
    assert.equal(span.length, 1, 'exactly one span contact at the longest free span');
    assert.ok(Math.abs(span[0].tipPos.x) < 0.3, 'span contact sits at the strip centre');
});

test('coverage target constant is below 1 so edge voxels do not force infinite fill', () => {
    assert.ok(REGION_COVERAGE_TARGET > 0 && REGION_COVERAGE_TARGET < 1);
});

test('tip influence grows with height above the tip on sloped overhangs and stays tight on flats', () => {
    const slopedRegion = { ...rectRegion('o0', -10, 10, -10, 10), overhangAngleDeg: 35 };
    // Same center tip at the sloped region plane: 3mm disc.
    const flat = computeRegionCoverage(slopedRegion, [{ x: 0, y: 0, z: 10 }]);
    // Same tip 15mm below the sloped region: capped +1.5mm growth -> 4.5mm disc (~2.25× area).
    const grown = computeRegionCoverage(slopedRegion, [{ x: 0, y: 0, z: -5 }]);
    assert.ok(grown > flat * 2, `grown coverage ${grown} > 2× flat ${flat}`);
    const expected = (Math.PI * 4.5 * 4.5) / 400;
    assert.ok(Math.abs(grown - expected) < 0.02, `grown coverage ${grown} ≈ ${expected}`);

    // Flat ceiling (0°): zero upward growth so lower tips never falsely cover higher flats.
    const flatCeiling = { ...rectRegion('f0', -10, 10, -10, 10), overhangAngleDeg: 0 };
    const flatAtZ = computeRegionCoverage(flatCeiling, [{ x: 0, y: 0, z: 10 }]);
    const flatBelow = computeRegionCoverage(flatCeiling, [{ x: 0, y: 0, z: -5 }]);
    assert.equal(flatBelow, flatAtZ, 'flat overhang does not grow influence upward with diffZ');
});

test('coverageRadiusForArea shrinks discs gently above 50 mm² down to 0.85x floor', () => {
    assert.equal(coverageRadiusForArea(0), TIP_COVERAGE_RADIUS_MM, 'empty area keeps base');
    assert.equal(coverageRadiusForArea(8), TIP_COVERAGE_RADIUS_MM, 'below 50 mm² reference keeps base');
    assert.equal(coverageRadiusForArea(50), TIP_COVERAGE_RADIUS_MM, '50 mm² reference keeps base');
    assert.equal(coverageRadiusForArea(400), TIP_COVERAGE_RADIUS_MM * 0.85, 'floored at 0.85x base radius');
});

test('coverageRadiusForRegion applies area tightening only on flat overhangs (< 15 deg)', () => {
    const flatLarge = coverageRadiusForRegion({ areaMm2: 400, overhangAngleDeg: 0 });
    const slopedLarge = coverageRadiusForRegion({ areaMm2: 400, overhangAngleDeg: 25 });
    const slopedExpected = coverageRadiusForRegion({ areaMm2: 4, overhangAngleDeg: 25 });
    assert.equal(flatLarge, 2.3);
    assert.equal(slopedLarge, slopedExpected, '>= 15° ignores area tightening and follows bridgeRadiusForAngleDeg');
});

test('gap-fill emits fills only below coverage target', () => {
    const tips = [];
    for (let x = -10; x <= 10; x += 4.5) {
        for (let y = -10; y <= 10; y += 4.5) {
            tips.push({ x, y, z: 10 });
        }
    }
    const settings = createDefaultAutoSupportSettings();
    const smallGaps = buildGapFillCandidates(
        [{ ...rectRegion('small', -10, 10, -10, 10), areaMm2: 4, overhangAngleDeg: 35 }], settings, tips);
    const bigGaps = buildGapFillCandidates(
        [{ ...rectRegion('big', -10, 10, -10, 10), areaMm2: 400, overhangAngleDeg: 0 }], settings, tips);
    assert.equal(smallGaps.length, 0, 'small sloped region covered at 4.5mm grid');
    assert.ok(bigGaps.length > 0, 'large flat needs fills at 2.3mm discs when grid is 4.5mm');
});

function makeCone(id: string, pos: Vec3): ContactCone {
    return {
        id,
        pos,
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        profile: DEFAULT_TIP_PROFILE,
    };
}

const DISK_PROFILE: ContactDiskProfile = {
    type: 'disk',
    diskThicknessMm: 0.1,
    maxStandoffMm: 0.25,
    standoffAngleThreshold: Math.PI / 4,
};

function makeDisk(id: string, pos: Vec3): ContactDisk {
    return {
        id,
        pos,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        coneAxis: { x: 0, y: 0, z: -1 },
        profile: DISK_PROFILE,
        contactDiameterMm: 0.36,
    };
}

test('collectSupportTips walks all contact-bearing support types, selects upper bridge tips only, and scopes by modelId', () => {
    const state: SupportState = {
        roots: {},
        knots: {},
        trunks: {
            'tr-a': { id: 'tr-a', modelId: 'model-a', rootId: 'r1', segments: [], contactCone: makeCone('c-tr-a', { x: 1, y: 0, z: 20 }) },
            'tr-b': { id: 'tr-b', modelId: 'model-b', rootId: 'r2', segments: [], contactCone: makeCone('c-tr-b', { x: 1, y: 5, z: 30 }) },
        },
        branches: {
            'br-a': { id: 'br-a', modelId: 'model-a', parentKnotId: 'k1', segments: [], contactCone: makeCone('c-br-a', { x: 2, y: 0, z: 22 }) },
        },
        leaves: {
            'lf-a': { id: 'lf-a', modelId: 'model-a', parentKnotId: 'k2', contactCone: makeCone('c-lf-a', { x: 3, y: 0, z: 24 }) },
        },
        stumps: {
            'st-a': {
                id: 'st-a',
                modelId: 'model-a',
                rootPos: { x: 4, y: 0, z: 0 },
                rootBaseDiameter: 2,
                rootTopDiameter: 1,
                rootHeight: 1,
                joint: { id: 'j1', pos: { x: 4, y: 0, z: 1 }, diameter: 0.8 },
                segments: [],
                contactCone: makeCone('c-st-a', { x: 4, y: 0, z: 4 }),
            },
        },
        sticks: {
            'sk-a': {
                id: 'sk-a',
                modelId: 'model-a',
                segments: [],
                contactConeA: makeCone('c-sk-a-lo', { x: 5, y: 0, z: 6 }),
                contactConeB: makeCone('c-sk-a-hi', { x: 5, y: 0, z: 18 }),
            },
            'sk-b': {
                id: 'sk-b',
                modelId: 'model-b',
                segments: [],
                // Un-canonicalized literal (lower field has higher Z) to verify higher-Z fallback too.
                contactConeA: makeCone('c-sk-b-hi', { x: 5, y: 5, z: 28 }),
                contactConeB: makeCone('c-sk-b-lo', { x: 5, y: 5, z: 7 }),
            },
        },
        twigs: {
            'tw-a': {
                id: 'tw-a',
                modelId: 'model-a',
                segments: [],
                contactDiskA: makeDisk('d-tw-a-lo', { x: 6, y: 0, z: 8 }),
                contactDiskB: makeDisk('d-tw-a-hi', { x: 6, y: 0, z: 14 }),
            },
            'tw-b': {
                id: 'tw-b',
                modelId: 'model-b',
                segments: [],
                contactDiskA: makeDisk('d-tw-b-lo', { x: 6, y: 5, z: 9 }),
                contactDiskB: makeDisk('d-tw-b-hi', { x: 6, y: 5, z: 26 }),
            },
        },
        braces: {
            'bc-a': { id: 'bc-a', modelId: 'model-a', startKnotId: 'k1', endKnotId: 'k2', profile: { diameter: 0.5 } },
        },
        kickstands: {},
        selectedId: null,
        hoveredId: null,
    };

    const tipsA = collectSupportTips(state, 'model-a');
    const zA = tipsA.map((t) => t.z).sort((a, b) => a - b);
    assert.deepEqual(
        zA,
        [4, 14, 18, 20, 22, 24],
        'model-a includes trunk, branch, leaf, stump, stick upper (18), and twig upper (14), excluding lower feet (6, 8) and model-b',
    );

    const tipsAll = collectSupportTips(state);
    const zAll = tipsAll.map((t) => t.z).sort((a, b) => a - b);
    assert.deepEqual(
        zAll,
        [4, 14, 18, 20, 22, 24, 26, 28, 30],
        'unscoped call collects upper tips across both models while excluding all lower landing feet (6, 7, 8, 9)',
    );
});

test('upper-shelf tips more than 1mm above a lower overhang do not claim downward coverage even at dx=dy=0', () => {
    const regionAt12 = rectRegion('shelf12', -2, 2, -2, 2, 12);
    // Directly above center voxel (0, 0, 12) at z = 24 -> tip.z - vz = 12 > 1.0 -> zero coverage.
    assert.equal(computeRegionCoverage(regionAt12, [{ x: 0, y: 0, z: 24 }]), 0);

    // With another distant tip so tips.length > 0, all Z=12 voxels remain uncovered.
    const clusters = findUncoveredClusters(regionAt12, [
        { x: 0, y: 0, z: 24 },
        { x: 50, y: 50, z: 12 },
    ]);
    assert.equal(clusters.length, 1, 'lower shelf remains a single uncovered cluster beneath upper-shelf tip');
    assert.ok(Math.abs(clusters[0].x) < 1e-6 && Math.abs(clusters[0].y) < 1e-6, 'cluster centroid stays at (0, 0)');
    assert.equal(clusters[0].z, 12);

    // Local causal tolerance (S-B1: tip.z - vz <= 0.20 on shallow / 0.30 on sloped) rejects +0.8mm and accepts +0.15mm.
    const slopedRegion = rectRegion('slope10', -10, 10, -10, 10, 10);
    assert.equal(computeRegionCoverage(slopedRegion, [{ x: 0, y: 0, z: 10.8 }]), 0);
    const slopedCov = computeRegionCoverage(slopedRegion, [{ x: 0, y: 0, z: 10.15 }]);
    assert.ok(slopedCov > 0, `expected surface within causal 0.20mm tolerance to stay covered, got ${slopedCov}`);
});

test('buildGapFillCandidates emits rescue candidates even when zero tips were placed on an exterior overhang', () => {
    const region = rectRegion('rescue0', -5, 5, -5, 5, 10);
    const settings = createDefaultAutoSupportSettings();
    const candidates = buildGapFillCandidates([region], settings, []);

    assert.ok(candidates.length >= 1, 'zero-tip exterior overhang still receives >= 1 gap-fill rescue candidate');
    assert.equal(candidates[0].gridPoint, true);
    assert.equal(candidates[0].zHeight, 10);
});

test('perimeter-first fill puts contacts on a long flat foot end to end', () => {
    const region = rectRegion('foot', -5, 5, -1, 1, 12);
    region.perimeterLoops = [[[-5, -1, 12], [5, -1, 12], [5, 1, 12], [-5, 1, 12]]];
    region.overhangAngleDeg = 40;
    const settings = createDefaultAutoSupportSettings();
    const candidates = buildGapFillCandidates([region], settings, []);
    const xs = candidates.map((candidate) => candidate.tipPos.x);
    assert.ok(Math.min(...xs) <= -4.5, `toe gets a contact (min x ${Math.min(...xs)})`);
    assert.ok(Math.max(...xs) >= 4.5, `heel gets a contact (max x ${Math.max(...xs)})`);
    assert.ok(candidates.length >= 5, `perimeter sampled (${candidates.length} candidates)`);
    assert.ok(candidates.length <= 12, 'bounded per region');
    for (let i = 0; i < candidates.length; i++) {
        for (let j = i + 1; j < candidates.length; j++) {
            const a = candidates[i].tipPos;
            const b = candidates[j].tipPos;
            assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= 1.0, 'contacts are spaced, not stacked');
        }
    }
});

test('perimeter fill skips the stretch already covered by a tip', () => {
    const region = rectRegion('foot', -5, 5, -1, 1, 12);
    region.perimeterLoops = [[[-5, -1, 12], [5, -1, 12], [5, 1, 12], [-5, 1, 12]]];
    region.overhangAngleDeg = 40;
    const settings = createDefaultAutoSupportSettings();
    const candidates = buildGapFillCandidates([region], settings, [{ x: 0, y: 0, z: 12 }]);
    assert.ok(candidates.length > 0, 'the uncovered ends still need contacts');
    assert.ok(candidates.every((candidate) => Math.abs(candidate.tipPos.x) > 1.0),
        'nothing is placed inside the covered middle');
});

test('findUncoveredClusters snaps annular/C-shaped cluster centroids onto an uncovered voxel instead of the covered hole', () => {
    const region = rectRegion('annulus', -4, 4, -2, 2, 10);
    const clusters = findUncoveredClusters(region, [{ x: 0, y: 0, z: 10 }], 1.8);
    assert.ok(clusters.length >= 1, 'uncovered outer rim yields >= 1 cluster');
    for (const c of clusters) {
        assert.ok(
            Math.hypot(c.x, c.y) >= 1.5,
            `cluster (${c.x.toFixed(2)}, ${c.y.toFixed(2)}) avoids covered (0,0) center hole`,
        );
    }
});

test('4D-1: z_base tip does not cover air-separated lower spike while continuous sloped solid mesh covers local neighbors', () => {
    initializeBVH();
    const ceiling = new THREE.BoxGeometry(8, 4, 3).translate(0, 0, 12.3); // bottom z=10.8
    const spikeCol = new THREE.BoxGeometry(0.4, 0.4, 0.85).translate(0, 0, 10.425); // bottom z=10.0
    const twoTierMesh = new THREE.Mesh(mergeGeometries([ceiling, spikeCol])!);
    twoTierMesh.updateMatrixWorld(true);

    const spikeRegion: DetectedIsland = {
        id: 'spike-0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2: 0.25,
        overhangAngleDeg: 35,
        contactVoxels: footprintFromPoints([{ x: 0, y: 0, z: 10 }]),
    };
    const baseTipCoverage = computeRegionCoverage(
        spikeRegion,
        [{ x: 1.2, y: 0, z: 10.8 }],
        TIP_COVERAGE_RADIUS_MM,
        twoTierMesh,
    );
    assert.equal(baseTipCoverage, 0, 'z_base tip 0.8 mm above air-gapped spike must yield 0 coverage');

    // Continuous sloped beam (solid chord between z=10.0 and z=10.5 upslope tip) keeps coverage.
    const solidSlope = new THREE.Mesh(new THREE.BoxGeometry(6, 4, 2).rotateY(-0.45).translate(0, 0, 11.4));
    solidSlope.updateMatrixWorld(true);
    const hitRay = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, 1)).intersectObject(solidSlope, false)[0];
    const upRay = new THREE.Raycaster(new THREE.Vector3(0.6, 0, 5), new THREE.Vector3(0, 0, 1)).intersectObject(solidSlope, false)[0];
    assert.ok(hitRay && upRay, 'solid slope hits');
    const slopedRegion: DetectedIsland = {
        id: 'slope-0',
        source: 'overhang',
        contact: hitRay.point.clone(),
        baseZ: hitRay.point.z,
        areaMm2: 4.0,
        overhangAngleDeg: 26,
        contactVoxels: footprintFromPoints([{ x: hitRay.point.x, y: hitRay.point.y, z: hitRay.point.z }]),
    };
    const slopedCov = computeRegionCoverage(
        slopedRegion,
        [{ x: upRay.point.x, y: upRay.point.y, z: upRay.point.z }],
        TIP_COVERAGE_RADIUS_MM,
        solidSlope,
    );
    assert.equal(slopedCov, 1, 'continuous solid sloped mesh still covers upslope neighbor');
});

function makeThinArchMesh(kind: 'convex' | 'concave', radiusMm = 3.5, thicknessMm = 0.12): THREE.Mesh {
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const steps = 28;
    const xMin = -1.4;
    const xMax = 1.4;
    const y0 = -2.0;
    const y1 = 2.0;
    const zBot = (x: number): number =>
        kind === 'convex'
            ? (10.0 + radiusMm) - Math.sqrt(radiusMm * radiusMm - x * x)
            : (10.0 - radiusMm) + Math.sqrt(radiusMm * radiusMm - x * x);

    for (let i = 0; i < steps; i++) {
        const x0 = xMin + ((xMax - xMin) * i) / steps;
        const x1 = xMin + ((xMax - xMin) * (i + 1)) / steps;
        const zb0 = zBot(x0);
        const zb1 = zBot(x1);
        const zt0 = zb0 + thicknessMm;
        const zt1 = zb1 + thicknessMm;

        const b00: [number, number, number] = [x0, y0, zb0];
        const b10: [number, number, number] = [x1, y0, zb1];
        const b01: [number, number, number] = [x0, y1, zb0];
        const b11: [number, number, number] = [x1, y1, zb1];
        const t00: [number, number, number] = [x0, y0, zt0];
        const t10: [number, number, number] = [x1, y0, zt1];
        const t01: [number, number, number] = [x0, y1, zt0];
        const t11: [number, number, number] = [x1, y1, zt1];

        // Bottom (-Z outward)
        pushTri(b00, b01, b11);
        pushTri(b00, b11, b10);
        // Top (+Z outward)
        pushTri(t00, t10, t11);
        pushTri(t00, t11, t01);
        // Front (-Y outward)
        pushTri(b00, b10, t10);
        pushTri(b00, t10, t00);
        // Back (+Y outward)
        pushTri(b01, t11, b11);
        pushTri(b01, t01, t11);

        if (i === 0) {
            pushTri(b00, t00, t01);
            pushTri(b00, t01, b01);
        }
        if (i === steps - 1) {
            pushTri(b10, t11, t10);
            pushTri(b10, b11, t11);
        }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geom.computeVertexNormals();
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('4I2-2: hasSolidSurfaceBridge & computeRegionCoverage pass on 0.10 mm thin sheet and R=3.5 mm arches, fail across 0.45 mm air slot, jaw-below-fangs, and opposing 0.10 mm fin faces', () => {
    initializeBVH();

    // 1. 0.10 mm thin sheet (z = 5.0..5.1)
    const sheetMesh = new THREE.Mesh(new THREE.BoxGeometry(6, 4, 0.10).translate(0, 0, 5.05));
    sheetMesh.updateMatrixWorld(true);
    assert.equal(
        hasSolidSurfaceBridge(sheetMesh, { x: -1.2, y: 0, z: 5.0 }, { x: 1.2, y: 0, z: 5.0 }),
        true,
        '0.10 mm thin sheet must pass surface bridge',
    );
    const sheetRegion: DetectedIsland = {
        ...rectRegion('sheet', -1.5, 1.5, -1, 1, 5.0),
        areaMm2: 6.0,
    };
    assert.equal(
        computeRegionCoverage(sheetRegion, [{ x: 0, y: 0, z: 5.0 }], TIP_COVERAGE_RADIUS_MM, sheetMesh),
        1,
        '0.10 mm thin sheet covered across surface',
    );

    // 2. Smooth R = 3.5 mm concave & convex thin arches
    const convexArch = makeThinArchMesh('convex', 3.5, 0.12);
    const zConvEnd = 13.5 - Math.sqrt(3.5 * 3.5 - 1.2 * 1.2);
    assert.equal(
        hasSolidSurfaceBridge(convexArch, { x: -1.2, y: 0, z: zConvEnd }, { x: 1.2, y: 0, z: zConvEnd }),
        true,
        'R=3.5 mm convex thin arch passes surface bridge',
    );
    const convexPts: { x: number; y: number; z: number }[] = [];
    for (let x = -1.25; x <= 1.25; x += 0.25) {
        convexPts.push({ x, y: 0, z: 13.5 - Math.sqrt(3.5 * 3.5 - x * x) });
    }
    const convexRegion: DetectedIsland = {
        id: 'convex-arch',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10.0),
        baseZ: 10.0,
        areaMm2: 4.0,
        overhangAngleDeg: 18,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(convexPts),
    };
    assert.equal(
        computeRegionCoverage(convexRegion, [{ x: -1.2, y: 0, z: zConvEnd }], TIP_COVERAGE_RADIUS_MM, convexArch),
        1,
        'R=3.5 mm convex arch keeps full coverage',
    );

    const concaveArch = makeThinArchMesh('concave', 3.5, 0.12);
    const zConcEnd = 6.5 + Math.sqrt(3.5 * 3.5 - 1.2 * 1.2);
    assert.equal(
        hasSolidSurfaceBridge(concaveArch, { x: -1.2, y: 0, z: zConcEnd }, { x: 1.2, y: 0, z: zConcEnd }),
        true,
        'R=3.5 mm concave thin arch passes surface bridge',
    );
    const concavePts: { x: number; y: number; z: number }[] = [];
    for (let x = -1.25; x <= 1.25; x += 0.25) {
        concavePts.push({ x, y: 0, z: 6.5 + Math.sqrt(3.5 * 3.5 - x * x) });
    }
    const concaveRegion: DetectedIsland = {
        id: 'concave-arch',
        source: 'overhang',
        contact: new THREE.Vector3(-1.25, 0, zConcEnd),
        baseZ: zConcEnd,
        areaMm2: 4.0,
        overhangAngleDeg: 18,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(concavePts),
    };
    assert.equal(
        computeRegionCoverage(concaveRegion, [{ x: -1.2, y: 0, z: zConcEnd }], TIP_COVERAGE_RADIUS_MM, concaveArch),
        1,
        'R=3.5 mm concave arch keeps full coverage',
    );

    // 3. 0.45 mm air slot between two > 2.0 mm² parallel sword/sheath overhangs
    const sheathL = new THREE.BoxGeometry(2.0, 2.0, 1.0).translate(-1.225, 0, 10.5); // x in [-2.225, -0.225]
    const sheathR = new THREE.BoxGeometry(2.0, 2.0, 1.0).translate(1.225, 0, 10.5);  // x in [0.225, 2.225]
    const sheathMesh = new THREE.Mesh(mergeGeometries([sheathL, sheathR])!);
    sheathMesh.updateMatrixWorld(true);
    assert.equal(
        hasSolidSurfaceBridge(sheathMesh, { x: -0.5, y: 0, z: 10.0 }, { x: 0.5, y: 0, z: 10.0 }),
        false,
        '0.45 mm air slot between parallel sheaths fails surface bridge',
    );
    const sheathRRegion = rectRegion('sheath-r', 0.25, 2.0, -0.75, 0.75, 10.0);
    sheathRRegion.areaMm2 = 4.0;
    assert.equal(
        computeRegionCoverage(sheathRRegion, [{ x: -0.5, y: 0, z: 10.0 }], TIP_COVERAGE_RADIUS_MM, sheathMesh),
        0,
        '> 2.0 mm² parallel sheath does not receive coverage across 0.45 mm air slot',
    );

    // 4. Two upper fangs at z = 10 hovering 0.20 mm above thick lower jaw (top face z = 9.8, n_z = +1)
    const lowerJaw = new THREE.BoxGeometry(6.0, 4.0, 4.0).translate(0, 0, 7.8); // z in [5.8, 9.8]
    const fangL = new THREE.BoxGeometry(0.4, 0.4, 1.0).translate(-0.6, 0, 10.5); // z in [10.0, 11.0]
    const fangR = new THREE.BoxGeometry(0.4, 0.4, 1.0).translate(0.6, 0, 10.5);  // z in [10.0, 11.0]
    const jawMesh = new THREE.Mesh(mergeGeometries([lowerJaw, fangL, fangR])!);
    jawMesh.updateMatrixWorld(true);
    assert.equal(
        hasSolidSurfaceBridge(jawMesh, { x: -0.6, y: 0, z: 10.0 }, { x: 0.6, y: 0, z: 10.0 }),
        false,
        'upper fangs 0.20 mm above lower jaw top face (n_z=+1) fail surface bridge',
    );
    const fangRRegion: DetectedIsland = {
        id: 'fang-r',
        source: 'overhang',
        contact: new THREE.Vector3(0.6, 0, 10.0),
        baseZ: 10.0,
        areaMm2: 0.16,
        contactVoxels: footprintFromPoints([{ x: 0.6, y: 0, z: 10.0 }]),
    };
    assert.equal(
        computeRegionCoverage(fangRRegion, [{ x: -0.6, y: 0, z: 10.0 }], TIP_COVERAGE_RADIUS_MM, jawMesh),
        0,
        'fang tip does not cover sibling fang across air above lower jaw',
    );

    // 5. Opposing faces (dot < -0.20) of a 0.10 mm fin
    const finMesh = new THREE.Mesh(new THREE.BoxGeometry(0.10, 4.0, 4.0).translate(0, 0, 10.0));
    finMesh.updateMatrixWorld(true);
    assert.equal(
        hasSolidSurfaceBridge(
            finMesh,
            { x: -0.05, y: 0, z: 10.0 },
            { x: 0.05, y: 0, z: 10.0 },
            { aNormal: { x: -1, y: 0, z: 0 }, bNormal: { x: 1, y: 0, z: 0 } },
        ),
        false,
        'opposing faces across 0.10 mm fin fail surface bridge',
    );
});

test('4I3-1(a): sloped perimeter loop sampleLoopByArc interpolates Z linearly', () => {
    const settings = createDefaultAutoSupportSettings();
    const slopedPts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 0; x <= 6.0; x += 0.25) {
        for (let y = 0; y <= 1.0; y += 0.25) {
            slopedPts.push({ x, y, z: 10 + x });
        }
    }
    const slopedRegion: DetectedIsland = {
        id: 'sloped-loop',
        source: 'overhang',
        contact: new THREE.Vector3(3, 0.5, 13),
        baseZ: 10,
        maxZ: 16,
        areaMm2: 6.0,
        overhangAngleDeg: 45,
        surfaceNormal: { x: Math.SQRT1_2, y: 0, z: -Math.SQRT1_2 },
        contactVoxels: footprintFromPoints(slopedPts),
        perimeterLoops: [
            [[0, 0, 10], [6, 0, 16], [6, 1, 16], [0, 1, 10]],
        ],
    };
    const perimCands = buildGapFillCandidates(
        [slopedRegion],
        settings,
        [{ x: 100, y: 100, z: 10 }],
        0.05,
        undefined,
        { coverageTarget: 0 },
    ).filter((c) => c.id.startsWith('perim-'));
    assert.ok(perimCands.length >= 2, 'sloped loop emits perimeter candidates');
    const midEdgeCand = perimCands.find((c) => Math.abs(c.tipPos.y) < 1e-6 && c.tipPos.x > 0.5 && c.tipPos.x < 5.5);
    assert.ok(midEdgeCand, 'expected perimeter sample along sloped y=0 edge');
    assert.ok(
        Math.abs(midEdgeCand.tipPos.z - (10 + midEdgeCand.tipPos.x)) < 1e-4,
        `expected sloped perimeter Z=${(10 + midEdgeCand.tipPos.x).toFixed(3)}, got ${midEdgeCand.tipPos.z.toFixed(3)}`,
    );
});

test('4I3-1(b): findUncoveredClusters falls back to region.baseZ (never 0) when voxels lack Z', () => {
    const flatNoZPts: Array<{ x: number; y: number }> = [];
    for (let x = -2; x <= 2; x += 0.25) {
        for (let y = -2; y <= 2; y += 0.25) {
            flatNoZPts.push({ x, y });
        }
    }
    const noZVoxelRegion: DetectedIsland = {
        id: 'no-voxel-z',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 14.5),
        baseZ: 14.5,
        areaMm2: 16,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(flatNoZPts),
    };
    const clusters = findUncoveredClusters(noZVoxelRegion, [{ x: 40, y: 40, z: 14.5 }], TIP_COVERAGE_RADIUS_MM, 0.25);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].z, 14.5, `cluster fallback Z must equal region.baseZ (14.5), got ${clusters[0].z}`);
});

test('4I3-1(c): isPlanPointCovered and longestFreeSpanCell reject same-height tips separated across an air gap via hasSolidSurfaceBridge', () => {
    initializeBVH();
    const settings = createDefaultAutoSupportSettings();
    const sheathL = new THREE.BoxGeometry(2.0, 2.0, 1.0).translate(-1.225, 0, 10.5);
    const sheathR = new THREE.BoxGeometry(2.0, 2.0, 1.0).translate(1.225, 0, 10.5);
    const sheathMesh = new THREE.Mesh(mergeGeometries([sheathL, sheathR])!);
    sheathMesh.updateMatrixWorld(true);

    const sheathRRegion: DetectedIsland = {
        ...rectRegion('sheath-r-gap', 0.25, 2.0, -0.75, 0.75, 10.0),
        areaMm2: 4.0,
        perimeterLoops: [
            [[0.35, -0.6, 10.0], [1.9, -0.6, 10.0], [1.9, 0.6, 10.0], [0.35, 0.6, 10.0]],
        ],
    };
    const leftTip = { x: -0.5, y: 0, z: 10.0 };
    const spanIndex = new HoldingTipIndex([leftTip]);
    const bridgedDist = spanIndex.nearestBelow(0.5, 0, 10.0, sheathMesh);
    assert.equal(
        bridgedDist,
        MAX_FREE_SPAN_MM,
        `HoldingTipIndex.nearestBelow must reject tip across 0.45 mm air gap, got ${bridgedDist}`,
    );
    const freeSpan = longestFreeSpanCell(
        sheathRRegion,
        spanIndex,
        10.0,
        sheathMesh,
    );
    assert.ok(freeSpan && freeSpan.spanMm >= HIGH_LEVERAGE_SPAN_MM, `longestFreeSpanCell must exceed threshold across air gap, got ${freeSpan?.spanMm}`);

    const gapCands = buildGapFillCandidates([sheathRRegion], settings, [leftTip], 0.05, sheathMesh, { coverageTarget: 0 });
    assert.ok(
        gapCands.some((c) => c.id.startsWith('perim-')),
        'isPlanPointCovered must reject leftTip across 0.45 mm air gap so sheathR perimeter receives candidates',
    );
});

test('4I3-3: buildGapFillCandidates snaps cluster points onto unclaimed microAttractors in cluster', () => {
    const settings = createDefaultAutoSupportSettings();
    const region: DetectedIsland = {
        ...rectRegion('gap-micro-reg', -2, 2, -2, 2, 12.0),
        areaMm2: 16.0,
        overhangAngleDeg: 0,
    };
    const mApex: DetectedIsland = {
        id: 'gap-m1',
        source: 'minima',
        class: 'minimaOnly',
        contact: new THREE.Vector3(0.45, -0.30, 11.88),
        baseZ: 11.88,
        prominenceMm: 0.12,
        coveredByOverhangId: 'gap-micro-reg',
    };
    const gapCands = buildGapFillCandidates(
        [region],
        settings,
        [],
        0.05,
        undefined,
        { microAttractors: [mApex] } as never,
    );
    const snapped = gapCands.find((c) => c.snappedMicroIslandId === 'gap-m1');
    assert.ok(snapped, 'buildGapFillCandidates cluster point snaps onto unclaimed microAttractor in cluster');
    assert.ok(Math.hypot(snapped.tipPos.x - 0.45, snapped.tipPos.y - -0.30) < 1e-6);
    assert.ok(Math.abs(snapped.tipPos.z - 11.88) < 1e-6);
});

test('4I3-4: collectSupportTips, collectContactPositions, and assessStartSupport exclude spike/stabilizer twigs while preserving legacy origin:undefined twigs', () => {
    initializeBVH();
    const state: SupportState = {
        ...createEmptySupportCollections(),
        twigs: {
            'tw-spike': {
                id: 'tw-spike',
                modelId: 'model-a',
                origin: 'spike' as never,
                segments: [],
                contactDiskA: makeDisk('d-spike-lo', { x: 0, y: 0, z: 7 }),
                contactDiskB: makeDisk('d-spike-hi', { x: 0, y: 0, z: 10 }),
            },
            'tw-stab': {
                id: 'tw-stab',
                modelId: 'model-a',
                origin: 'stabilizer' as never,
                segments: [],
                contactDiskA: makeDisk('d-stab-lo', { x: 1.5, y: 0, z: 7 }),
                contactDiskB: makeDisk('d-stab-hi', { x: 1.5, y: 0, z: 10 }),
            },
            'tw-legacy': {
                id: 'tw-legacy',
                modelId: 'model-a',
                segments: [],
                contactDiskA: makeDisk('d-leg-lo', { x: 10, y: 0, z: 7 }),
                contactDiskB: makeDisk('d-leg-hi', { x: 10, y: 0, z: 10 }),
            },
            'tw-bridge': {
                id: 'tw-bridge',
                modelId: 'model-a',
                origin: 'overhang',
                segments: [],
                contactDiskA: makeDisk('d-br-lo', { x: 16, y: 0, z: 7 }),
                contactDiskB: makeDisk('d-br-hi', { x: 16, y: 0, z: 10 }),
            },
        },
        selectedId: null,
        hoveredId: null,
    };

    const tips = collectSupportTips(state, 'model-a');
    assert.deepEqual(
        tips.map((t) => t.x).sort((a, b) => a - b),
        [10, 16],
        'collectSupportTips excludes spike and stabilizer twigs while keeping legacy and bridge twigs',
    );

    const contacts = collectContactPositions(state, 'model-a');
    assert.deepEqual(
        contacts.map((c) => c.x).sort((a, b) => a - b),
        [10, 10, 16, 16],
        'collectContactPositions excludes spike and stabilizer twigs while keeping legacy and bridge twigs',
    );

    const startUnderSpike: DetectedIsland = {
        ...rectRegion('start-under-spike', -1, 1, -1, 1, 10),
        startIsland: true,
    };
    const startStatus = assessStartSupport(startUnderSpike, tips);
    assert.equal(startStatus.contacts, 0, 'spike/stabilizer twigs never satisfy assessStartSupport');
    assert.equal(startStatus.pancakeRisk, true);
    assert.equal(computeRegionCoverage(startUnderSpike, tips), 0, 'spike/stabilizer twigs yield 0 overhang coverage');

    const legacyStart: DetectedIsland = {
        ...rectRegion('start-legacy', 9.5, 10.5, -0.5, 0.5, 10),
        startIsland: true,
    };
    const legacyStatus = assessStartSupport(legacyStart, tips);
    assert.equal(legacyStatus.contacts, 1, 'legacy origin:undefined twig still bridges cavity and counts');

    // End-to-end re-run check: pre-existing origin:'spike' twig in baseState is seeded into
    // spikeTwigEntityIds and excluded from assessStartSupport & overhang coverage closure.
    const prevSettings = getSettings();
    const prevSnapshot = getSnapshot();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);
    resetStore();
    resetKickstandsInState();

    const slabMesh = new THREE.Mesh(
        new THREE.BoxGeometry(3.0, 3.0, 1.0).translate(0, 0, 10.5),
        new THREE.MeshBasicMaterial(),
    );
    slabMesh.updateMatrixWorld(true);
    setModelMesh('m-spike-start', slabMesh);

    try {
        const base: SupportState = {
            ...createEmptySupportCollections(),
            twigs: {
                'pre-spike-twig': {
                    id: 'pre-spike-twig',
                    modelId: 'm-spike-start',
                    origin: 'spike' as never,
                    segments: [],
                    contactDiskA: makeDisk('pre-da', { x: 0, y: 0, z: 7.5 }),
                    contactDiskB: makeDisk('pre-db', { x: 0, y: 0, z: 10.0 }),
                },
            },
            selectedId: null,
            hoveredId: null,
        };
        const startIsland: DetectedIsland = {
            ...rectRegion('s-pre-spike', -1.2, 1.2, -1.2, 1.2, 10.0),
            startIsland: true,
        };
        const plan = computeAutoSupportPlan(
            [startIsland],
            'm-spike-start',
            { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            base,
            slabMesh,
        );
        assert.ok(plan);
        assert.ok(
            Object.keys(plan.support.trunks).length >= 1,
            'pre-existing spike twig must not suppress start island trunk placement',
        );
        assert.equal(
            plan.analytics.forestReport?.starts?.underSupported,
            0,
            'start island receives real non-twig support so forestReport.starts.underSupported === 0',
        );
    } finally {
        clearSDFCacheForMesh(slabMesh.uuid);
        setModelMesh('m-spike-start', null);
        setSnapshot(prevSnapshot);
        resetKickstandsInState();
        setSettings(prevSettings);
    }
});
