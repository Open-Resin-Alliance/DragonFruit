import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import {
    generateCandidates,
    deduplicateCandidates,
    candidateFromIsland,
    candidatesFromIsland,
    isLowZNoiseMicroTextureIsland,
} from '../autoSupport/candidateGeneration';
import { computeAutoSupportPlan, filterAlreadySupported } from '../autoSupport/autoPlace';
import { setModelMesh } from '../autoSupport/meshStore';
import { getSettings, setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { resetKickstandsInState, resetStore } from '../state';
import { indexedPositionOnly } from '@/utils/__tests__/helpers/indexedGeometryFixtures';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { initializeBVH } from '../../utils/bvh';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { CandidatePoint } from '../autoSupport/types';
import { influenceRadiusMm } from '../autoSupport/constants';
import { footprintFromPoints } from '../../volumeAnalysis/Islands/voxelFootprint';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a mock DetectedIsland for testing.
 *
 * Defaults: voxel source, contact at (10, 20, baseZ) in world mm,
 * baseZ = 30 (or overrides.baseZ / overrides.contact.z if provided).
 *
 * When overriding contact or baseZ individually, keep them consistent
 * (baseZ should equal contact.z) for realistic test data.
 */
function makeIsland(overrides: Partial<DetectedIsland> = {}): DetectedIsland {
    const baseZ = overrides.baseZ ?? overrides.contact?.z ?? 30;
    return {
        id: 'test-id',
        source: 'voxel',
        contact: new THREE.Vector3(10, 20, baseZ),
        baseZ,
        areaMm2: 0.1,
        ...overrides,
    } as DetectedIsland;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('a minima below the island floor still gets a contact once a voxel island covers it', () => {
    // What `classifyIntersection` hands the plan for a covered minimum: the voxel
    // island the scan let through, and the minima it matched, whose class it
    // rewrote to `intersection` and which carries no area of its own.
    const settings = { ...createDefaultAutoSupportSettings(), minIslandAreaMm2: 0.2 };
    const minima: DetectedIsland = {
        id: 'm0',
        source: 'minima',
        class: 'intersection',
        contact: new THREE.Vector3(10, 20, 30),
        baseZ: 30,
    };

    const covered = generateCandidates(
        [makeIsland({ id: 'v0', areaMm2: 0.05 }), minima],
        settings,
    );
    assert.deepEqual(covered.map((candidate) => candidate.id), ['m0'],
        'the minima keeps its contact while its voxel partner is filtered out');

    // The floor still rules for everything else: that same voxel island on its
    // own is below it and yields nothing.
    assert.deepEqual(generateCandidates([makeIsland({ id: 'v0', areaMm2: 0.05 })], settings), []);
});

test('generateCandidates does not filter by supported flag (handled by filterAlreadySupported)', () => {
    const islands = [
        makeIsland({ id: 'a' }),
        makeIsland({ id: 'b', supported: true }),
        makeIsland({ id: 'c', supported: false }),
    ];
    const settings = createDefaultAutoSupportSettings();
    const candidates = generateCandidates(islands, settings);

    assert.equal(candidates.length, 3);
});

test('filterAlreadySupported keeps ordered IDs across XY bucket edges and dense clusters', () => {
    const make = (id: string, x: number, y: number): CandidatePoint => ({
        id,
        tipPos: { x, y, z: 10 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 1,
        zHeight: 10,
        priority: 0,
    });
    const draft = {
        trunks: {
            t1: { id: 't1', modelId: 'm', contactCone: { pos: { x: 5.9, y: 0, z: 10 } } },
            t2: { id: 't2', modelId: 'm', contactCone: { pos: { x: -5.9, y: 0, z: 10 } } },
        },
    } as never;
    const candidates = [
        make('near-edge-hit', 6.1, 0),
        make('clear-a', 9.5, 0),
        make('clear-b', 0, 0),
        make('near-left-hit', -6.1, 0),
        make('clear-c', 2.5, 2.5),
    ];
    const kept = filterAlreadySupported(candidates, draft, 'm');
    assert.deepEqual(kept.map((c) => c.id), ['clear-a', 'clear-b', 'clear-c']);
});

test('generateCandidates does not filter grounded islands (handled upstream by Plate toggle)', () => {
    const islands = [
        makeIsland({ id: 'a' }),
        makeIsland({ id: 'b', grounded: true }),
        makeIsland({ id: 'c', grounded: false }),
    ];
    const settings = createDefaultAutoSupportSettings();
    const candidates = generateCandidates(islands, settings);

    // Grounded filtering is the caller's responsibility — applyFilter()
    // in the Islands panel already respects the Plate toggle.
    assert.equal(candidates.length, 3);
});

test('generateCandidates filters by minIslandAreaMm2', () => {
    const islands = [
        makeIsland({ id: 'a', areaMm2: 0.01 }),
        makeIsland({ id: 'b', areaMm2: 0.05 }),
        makeIsland({ id: 'c', areaMm2: 0.10 }),
    ];
    const settings = {
        ...createDefaultAutoSupportSettings(),
        minIslandAreaMm2: 0.05,
    };
    const candidates = generateCandidates(islands, settings);

    assert.equal(candidates.length, 2);
    const ids = candidates.map((c) => c.id);
    assert.ok(ids.includes('b'));
    assert.ok(ids.includes('c'));
    assert.ok(!ids.includes('a'));
});

test('generateCandidates sorts by priority descending', () => {
    // With the same area, areaScore = 0.6 for all candidates.
    // Priority differentiation comes from zHeight: lower zHeight → higher zScore → higher priority.
    const islands = [
        makeIsland({
            id: 'x',
            baseZ: 2,
            contact: new THREE.Vector3(0, 0, 2),
            areaMm2: 0.1,
        }),
        makeIsland({
            id: 'y',
            baseZ: 8,
            contact: new THREE.Vector3(0, 0, 8),
            areaMm2: 0.1,
        }),
        makeIsland({
            id: 'z',
            baseZ: 5,
            contact: new THREE.Vector3(0, 0, 5),
            areaMm2: 0.1,
        }),
    ];
    const settings = createDefaultAutoSupportSettings();
    const candidates = generateCandidates(islands, settings);

    assert.equal(candidates.length, 3);
    const ids = candidates.map((c) => c.id);
    // x (z=2, priority=0.825) → z (z=5, priority=0.7125) → y (z=8, priority=0.6)
    assert.deepStrictEqual(ids, ['x', 'z', 'y']);
});

test('deduplicateCandidates removes candidates within tipInfluenceRadiusMm', () => {
    // 3 candidates: 2 at the same position, 1 far away.
    const candidates: CandidatePoint[] = [
        {
            id: 'a',
            tipPos: { x: 0, y: 0, z: 5 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: '',
            source: 'voxel',
            islandAreaMm2: 0.1,
            zHeight: 5,
            priority: 0.9,
        },
        {
            id: 'b',
            tipPos: { x: 0, y: 0, z: 5 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: '',
            source: 'voxel',
            islandAreaMm2: 0.1,
            zHeight: 5,
            priority: 0.7,
        },
        {
            id: 'c',
            tipPos: { x: 5, y: 5, z: 5 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: '',
            source: 'voxel',
            islandAreaMm2: 0.1,
            zHeight: 5,
            priority: 0.5,
        },
    ];
    const settings = {
        ...createDefaultAutoSupportSettings(),
        tipInfluenceRadiusMm: 2.0,
    };
    const deduped = deduplicateCandidates(candidates, settings);

    assert.equal(deduped.length, 2);
    const ids = deduped.map((c) => c.id);
    assert.ok(ids.includes('a'), 'higher-priority candidate at overlapping position kept');
    assert.ok(ids.includes('c'), 'far-away candidate kept');
    assert.ok(!ids.includes('b'), 'lower-priority candidate at same position removed');
});

test('deduplicateCandidates collapses overlapping grid pillars to one trunk contact', () => {
    const gridCandidate = (id: string, x: number, priority: number): CandidatePoint => ({
        id,
        tipPos: { x, y: 0, z: 10 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: '',
        source: 'overhang',
        islandAreaMm2: 10,
        zHeight: 10,
        priority,
        gridPoint: true,
    });
    const settings = createDefaultAutoSupportSettings();
    const deduped = deduplicateCandidates(
        [gridCandidate('fill', 0, 0.9), gridCandidate('perim', 0.6, 0.8), gridCandidate('far', 2.2, 0.7)],
        settings,
    );
    assert.deepEqual(deduped.map((c) => c.id), ['fill', 'far'], 'the overlapping pair leaves one pillar');
});

test('deduplicateCandidates keeps vertically stacked overhangs (3D distance)', () => {
    // Two candidates at the same XY but different Z are distinct overhangs
    // (staircase/shelf geometry) and must NOT be deduped into one support.
    const candidates: CandidatePoint[] = [
        {
            id: 'low',
            tipPos: { x: 0, y: 0, z: 10 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: '',
            source: 'voxel',
            islandAreaMm2: 0.1,
            zHeight: 10,
            priority: 0.9,
        },
        {
            id: 'high',
            tipPos: { x: 0, y: 0, z: 20 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: '',
            source: 'voxel',
            islandAreaMm2: 0.1,
            zHeight: 20,
            priority: 0.8,
        },
        {
            id: 'far',
            tipPos: { x: 10, y: 0, z: 10 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: '',
            source: 'voxel',
            islandAreaMm2: 0.1,
            zHeight: 10,
            priority: 0.7,
        },
    ];
    const settings = {
        ...createDefaultAutoSupportSettings(),
        tipInfluenceRadiusMm: 2.0,
    };
    const deduped = deduplicateCandidates(candidates, settings);

    assert.equal(deduped.length, 3);
    const ids = deduped.map((c) => c.id);
    assert.ok(ids.includes('low'), 'lower stacked overhang kept');
    assert.ok(ids.includes('high'), 'higher stacked overhang kept (old XY-only dedup dropped it)');
    assert.ok(ids.includes('far'), 'distant candidate kept');
});

test('candidateFromIsland maps all fields correctly', () => {
    const contact = new THREE.Vector3(12, 34, 56);
    const island = makeIsland({
        id: 'island-1',
        source: 'voxel',
        contact,
        baseZ: 56,
        areaMm2: 2.5,
    });

    const candidate = candidateFromIsland(island);

    assert.equal(candidate.id, 'island-1');
    assert.deepStrictEqual(candidate.tipPos, { x: 12, y: 34, z: 56 });
    assert.equal(candidate.zHeight, 56);
    assert.equal(candidate.islandAreaMm2, 2.5);
    assert.equal(candidate.source, 'voxel');
    assert.equal(candidate.modelId, '');
    assert.deepStrictEqual(candidate.tipNormal, { x: 0, y: 0, z: -1 });
});

test('candidateFromIsland shrinks tips for small islands', () => {
    const small = candidateFromIsland(makeIsland({ id: 's', areaMm2: 0.05 }));
    assert.equal(small.tipDiameterMm, 0.26, 'sub-0.15mm² island gets the detail tip');
    const big = candidateFromIsland(makeIsland({ id: 'b', areaMm2: 5 }));
    assert.equal(big.tipDiameterMm, undefined, 'larger island takes the band default');
});
test('deduplicateCandidates suppresses close shelves via grown influence on sloped overhangs while preserving flat soles', () => {
    // Same XY, 3mm apart in Z with a 0.5mm base radius: on sloped overhangs
    // (|nz| <= 0.90), the grown gate (0.5 + influence(3) − 3.0 ≈ 1.26) covers
    // the upper candidate — one support, not two. On flat overhangs (|nz| > 0.90),
    // the flat 3D ball is kept so lower heels never erase higher-Z toe tips.
    const mk = (id: string, z: number, priority: number, tipNormal = { x: 0.574, y: 0, z: -0.819 }): CandidatePoint => ({
        id,
        tipPos: { x: 0, y: 0, z },
        tipNormal,
        modelId: '',
        source: 'overhang',
        islandAreaMm2: 0.1,
        zHeight: z,
        priority,
    });
    const settings = { ...createDefaultAutoSupportSettings(), tipInfluenceRadiusMm: 0.5 };
    const dedupedSloped = deduplicateCandidates(
        [mk('low', 10, 0.9), mk('high', 13, 0.8)], settings);
    assert.equal(dedupedSloped.length, 1, 'close sloped shelf deduped into the lower support cone');
    assert.equal(dedupedSloped[0].id, 'low');

    const flatNormal = { x: 0, y: 0, z: -1 };
    const dedupedFlat = deduplicateCandidates(
        [mk('heel', 10, 0.9, flatNormal), mk('toe', 13, 0.8, flatNormal)], settings);
    assert.equal(dedupedFlat.length, 2, 'flat overhang pair keeps both contacts across Z step');
});

test('deduplicateCandidates never merges discrete islands', () => {
    // Same geometry as above but voxel-source: neighboring islands are
    // must-support points and both survive.
    const mk = (id: string, z: number, priority: number): CandidatePoint => ({
        id,
        tipPos: { x: 0, y: 0, z },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: '',
        source: 'voxel',
        islandAreaMm2: 0.1,
        zHeight: z,
        priority,
    });
    const settings = { ...createDefaultAutoSupportSettings(), tipInfluenceRadiusMm: 0.5 };
    const deduped = deduplicateCandidates(
        [mk('low', 10, 0.9), mk('high', 13, 0.8)], settings);
    assert.equal(deduped.length, 2, 'neighboring islands both survive');
});

test('influenceRadiusMm follows the support curve', () => {
    assert.equal(influenceRadiusMm(-5), 3.0, 'below the tip clamps to birth radius');
    assert.equal(influenceRadiusMm(0), 3.0, 'birth radius');
    assert.ok(Math.abs(influenceRadiusMm(3.9) - 4.0) < 1e-9, 'first knot');
    assert.ok(Math.abs(influenceRadiusMm(15) - 5.0) < 1e-9, 'second knot');
    assert.equal(influenceRadiusMm(100), 6.0, 'capped');
    const mid = influenceRadiusMm(7.5);
    assert.ok(mid > 4.0 && mid < 5.0, `interpolates between knots (got ${mid})`);
});

test('candidatesFromIsland centers sub-head specks on the bbox', () => {
    // 0.25×0.25 speck with an off-center contact: the tip snaps to the
    // bbox center, not the noisy contact point.
    const island = {
        ...makeIsland({ id: 'speck', areaMm2: 0.05 }),
        contact: new THREE.Vector3(0.2, 0.1, 30),
        contactVoxels: footprintFromPoints([
            { x: 0, y: 0, z: 30 }, { x: 0.25, y: 0, z: 30 },
            { x: 0, y: 0.25, z: 30 }, { x: 0.25, y: 0.25, z: 30 },
        ]),
    };
    const out = candidatesFromIsland(island);
    assert.equal(out.length, 1, 'one tip for a speck');
    assert.deepStrictEqual(out[0].tipPos, { x: 0.125, y: 0.125, z: 30 });
});

test('candidatesFromIsland splits narrow mid-size islands in two', () => {
    // 4×1 sliver: symmetric pair at the quarter points, each with half
    // the area (sizing tails stay honest).
    const pts = [];
    for (let x = 0; x <= 4; x += 0.25) pts.push({ x, y: 0, z: 30 });
    const island = {
        ...makeIsland({ id: 'sliver', areaMm2: 2 }),
        contact: new THREE.Vector3(2, 0, 30),
        contactVoxels: footprintFromPoints(pts),
    };
    const out = candidatesFromIsland(island);
    assert.equal(out.length, 2, 'sliver gets two tips');
    assert.deepStrictEqual([out[0].id, out[1].id], ['sliver-a', 'sliver-b']);
    assert.deepStrictEqual(out[0].tipPos, { x: 1, y: 0, z: 30 });
    assert.deepStrictEqual(out[1].tipPos, { x: 3, y: 0, z: 30 });
    assert.ok(out.every((c) => c.islandAreaMm2 === 1), 'area split between the pair');
});

test('candidatesFromIsland keeps one candidate for wide blobs', () => {
    // 4×4 blob: too wide for the pair rule — the grid path covers it.
    const pts = [];
    for (let x = 0; x <= 4; x += 0.5) {
        for (let y = 0; y <= 4; y += 0.5) pts.push({ x, y, z: 30 });
    }
    const island = {
        ...makeIsland({ id: 'blob', areaMm2: 16 }),
        contact: new THREE.Vector3(2, 2, 30),
        contactVoxels: footprintFromPoints(pts),
    };
    const out = candidatesFromIsland(island);
    assert.equal(out.length, 1, 'wide blob keeps a single candidate');
    assert.deepStrictEqual(out[0].tipPos, { x: 2, y: 2, z: 30 });
});

test('generateCandidates refuses contacts painted as support blockers', async () => {
    const { setSupportBlockedTriangles, deleteSupportBlockers } =
        await import('../autoSupport/supportBlockers');
    const modelId = 'prune-wiring';
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10));
    mesh.updateMatrixWorld();
    // Bottom-face contact in world mm.
    const islands = [makeIsland({ id: 'sole', contact: new THREE.Vector3(0, 0, -5), baseZ: -5, areaMm2: 100 })];
    const settings = createDefaultAutoSupportSettings();
    const unpainted = generateCandidates(islands, settings, { mesh, modelId });
    assert.equal(unpainted.length, 1, 'unpainted contact survives');
    // Block the contact face the upward ray resolves.
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, -7), new THREE.Vector3(0, 0, 1));
    const face = ray.intersectObject(mesh, false)[0]?.faceIndex;
    if (face == null) throw new Error('expected a bottom contact face');
    setSupportBlockedTriangles(modelId, [face]);
    try {
        const pruned = generateCandidates(islands, settings, { mesh, modelId });
        assert.equal(pruned.length, 0, 'blocked contact is refused');
    } finally {
        deleteSupportBlockers(modelId);
    }
});

test('generateCandidates only suppresses paired intersection minima when voxel partner is within 0.24mm', () => {
    const settings = createDefaultAutoSupportSettings();
    const voxel = makeIsland({ id: 'v0', contact: new THREE.Vector3(0, 0, 10), baseZ: 10, areaMm2: 0.2 });
    const closeMinima: DetectedIsland = {
        id: 'm-close',
        source: 'minima',
        class: 'intersection',
        matchedWith: 'v0',
        contact: new THREE.Vector3(0.15, 0, 10),
        baseZ: 10,
    };
    const farMinima: DetectedIsland = {
        id: 'm-far',
        source: 'minima',
        class: 'intersection',
        matchedWith: 'v0',
        contact: new THREE.Vector3(0.45, 0, 10),
        baseZ: 10,
    };

    const withClose = generateCandidates([voxel, closeMinima], settings);
    assert.deepEqual(withClose.map((c) => c.id), ['v0'], 'close paired intersection minima is suppressed');

    const withFar = generateCandidates([voxel, farMinima], settings);
    const farIds = new Set(withFar.map((c) => c.id));
    assert.equal(farIds.has('v0'), true);
    assert.equal(farIds.has('m-far'), true, 'paired intersection minima 0.45mm away keeps its own candidate');
});

test('4R-2: deduplicateCandidates preserves edge-bisector tilted flat rim pairs via raw surfaceNormal', () => {
    const settings = { ...createDefaultAutoSupportSettings(), tipInfluenceRadiusMm: 0.5 };
    const slopedByBisectorA: CandidatePoint = {
        id: 'fill-sole-a',
        tipPos: { x: 0, y: 0, z: 10 },
        tipNormal: { x: 0.68, y: 0, z: -0.7332 }, // ~43° bisector near vertical boot wall
        surfaceNormal: { x: 0, y: 0, z: -1 },
        synthesisRegime: 'edge-bisector',
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 10,
        zHeight: 10,
        priority: 1,
        gridPoint: true,
    };
    const slopedByBisectorB: CandidatePoint = {
        ...slopedByBisectorA,
        id: 'fill-sole-b',
        tipPos: { x: 0.45, y: 0, z: 11.4 }, // within XY influenceRadius(1.4), separated > 0.50 in 3D
        zHeight: 11.4,
        priority: 0.8,
    };
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10).translate(0, 0, 15));
    mesh.updateMatrixWorld(true);
    const out = deduplicateCandidates([slopedByBisectorA, slopedByBisectorB], settings, mesh);
    assert.equal(out.length, 2, 'edge-bisector tilted flat contacts use 3D ball and separated shelves');
});

test('4D-1: candidateFromIsland threads prominenceMm, directional Z blocks higher->lower suppression, and SDF chord gates sibling air gaps vs solid scales', () => {
    initializeBVH();

    // 1. prominenceMm flows onto CandidatePoint
    const spikeIsland = makeIsland({
        id: 'min-spike',
        source: 'minima',
        baseZ: 10.0,
        contact: new THREE.Vector3(0, 0, 10.0),
        prominenceMm: 0.85,
    });
    assert.equal(candidateFromIsland(spikeIsland).prominenceMm, 0.85);

    // 2. Directional Z asymmetry: high z_base never suppresses lower z_spike
    const highBase: CandidatePoint = {
        id: 'high-base',
        tipPos: { x: 0.4, y: 0, z: 10.8 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 10,
        zHeight: 10.8,
        priority: 0.9,
        gridPoint: true,
    };
    const lowSpike: CandidatePoint = {
        id: 'low-spike',
        tipPos: { x: 0, y: 0, z: 10.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'minima',
        islandAreaMm2: 0.05,
        zHeight: 10.0,
        priority: 0.2,
    };
    const dirSettings = { ...createDefaultAutoSupportSettings(), tipInfluenceRadiusMm: 1.5 };
    const dirOut = deduplicateCandidates([highBase, lowSpike], dirSettings);
    assert.deepEqual(dirOut.map((c) => c.id), ['high-base', 'low-spike']);

    // 3. Two coplanar sibling spikes under z=10.8 slab separated by air at (0.5, 0, 10.20)
    const ceiling = new THREE.BoxGeometry(8, 4, 3).translate(0, 0, 12.3); // z in [10.8, 13.8]
    const pillarL = new THREE.BoxGeometry(0.4, 0.4, 0.85).translate(0, 0, 10.425); // bottom z=10.0
    const pillarR = new THREE.BoxGeometry(0.4, 0.4, 0.85).translate(1.0, 0, 10.425); // bottom z=10.0
    const twoTierGeom = mergeGeometries([ceiling, pillarL, pillarR])!;
    const twoTierMesh = new THREE.Mesh(twoTierGeom);
    twoTierMesh.updateMatrixWorld(true);

    const sibA: CandidatePoint = {
        id: 'sib-a',
        tipPos: { x: 0, y: 0, z: 10.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'minima',
        islandAreaMm2: 0.05,
        zHeight: 10.0,
        priority: 0.5,
    };
    const sibB: CandidatePoint = { ...sibA, id: 'sib-b', tipPos: { x: 1.0, y: 0, z: 10.0 }, priority: 0.4 };
    const airOut = deduplicateCandidates([sibA, sibB], dirSettings, twoTierMesh);
    assert.equal(airOut.length, 2, 'air-gapped sibling spikes survive dedup even within tipInfluenceRadiusMm');

    // 4. Same XY/Z spacing on a solid block extending down to z=10.0 -> solid chord deduplicates to 1
    const solidSlab = new THREE.Mesh(new THREE.BoxGeometry(8, 4, 3.8).translate(0, 0, 11.9)); // z in [10.0, 13.8]
    solidSlab.updateMatrixWorld(true);
    const solidOut = deduplicateCandidates([sibA, sibB], dirSettings, solidSlab);
    assert.equal(solidOut.length, 1, 'coplanar continuous solid-backed points deduplicate normally');
});

function makeDownwardConeGeom(
    cx: number,
    cy: number,
    zBottom: number,
    zTop: number,
    rTop: number,
    segments = 12,
): THREE.BufferGeometry {
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const topRing: Array<[number, number, number]> = [];
    for (let i = 0; i < segments; i++) {
        const ang = (i / segments) * Math.PI * 2;
        topRing.push([cx + Math.cos(ang) * rTop, cy + Math.sin(ang) * rTop, zTop]);
    }
    const topCenter: [number, number, number] = [cx, cy, zTop];
    const botCenter: [number, number, number] = [cx, cy, zBottom];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        pushTri(topCenter, topRing[i], topRing[next]);
        pushTri(botCenter, topRing[next], topRing[i]);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return g;
}

function makeIndexedMesh(geoms: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const parts = geoms.map(indexedPositionOnly);
    const merged = parts.length === 1 ? parts[0] : mergeGeometries(parts)!;
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged);
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('4I2-2: Snake-Skin 0.12 mm shallow minima stays untouched in input islands while placement skips candidate & carpets, whereas steep 65 deg -0.14 mm micro-tooth keeps candidate', () => {
    initializeBVH();
    const prevSettings = getSettings();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);
    resetStore();
    resetKickstandsInState();

    // Solid backing slab z in [12.0, 14.0] + shallow 0.12 mm bump (~16.7 deg < 35 deg) at (-1.5, 0, 11.88)
    // + steep 65 deg -0.14 mm micro-tooth (dz=0.39, r=0.18 => 65.2 deg) at (1.5, 0, 11.86)
    const slab = new THREE.BoxGeometry(8, 6, 2).translate(0, 0, 13.0);
    const shallowBump = makeDownwardConeGeom(-1.5, 0, 11.88, 12.10, 0.40, 12);
    const steepTooth = makeDownwardConeGeom(1.5, 0, 11.86, 12.25, 0.18, 12);
    const mesh = makeIndexedMesh([slab, shallowBump, steepTooth]);
    setModelMesh('cg-snake-model', mesh);

    try {
        const ohVoxels: Array<{ x: number; y: number; z: number }> = [];
        for (let x = -3.5; x <= 3.5; x += 0.25) {
            for (let y = -2.5; y <= 2.5; y += 0.25) {
                ohVoxels.push({ x, y, z: 12.0 });
            }
        }
        const overhangBase: DetectedIsland = {
            id: 'oh-base',
            source: 'overhang',
            contact: new THREE.Vector3(0, 0, 12.0),
            baseZ: 12.0,
            areaMm2: 35,
            startIsland: true,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints(ohVoxels),
        };
        const shallowMicro: DetectedIsland = {
            id: 'micro-shallow',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(-1.5, 0, 11.88),
            baseZ: 11.88,
            prominenceMm: 0.12,
            coveredByOverhangId: 'oh-base',
        };
        const steepMicro: DetectedIsland = {
            id: 'micro-steep',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(1.5, 0, 11.86),
            baseZ: 11.86,
            prominenceMm: 0.14,
            coveredByOverhangId: 'oh-base',
        };
        const inputIslands: DetectedIsland[] = [overhangBase, shallowMicro, steepMicro];

        assert.equal(isLowZNoiseMicroTextureIsland(shallowMicro, [overhangBase], mesh), true);
        assert.equal(isLowZNoiseMicroTextureIsland(steepMicro, [overhangBase], mesh), false);

        const autoSettings = createDefaultAutoSupportSettings();
        const cands = generateCandidates(inputIslands, autoSettings, { mesh, modelId: 'cg-snake-model' });
        assert.equal(inputIslands.length, 3, 'input islands must stay untouched (zero island-marking suppression)');
        assert.ok(inputIslands.some((i) => i.id === 'micro-shallow'), 'shallow minima remains in islands');
        assert.ok(!cands.some((c) => c.id === 'micro-shallow'), 'shallow 0.12 mm micro-scale skipped in generateCandidates');
        assert.ok(cands.some((c) => c.id === 'micro-steep'), 'steep 65 deg -0.14 mm micro-tooth receives candidate');

        const plan = computeAutoSupportPlan(
            inputIslands,
            'cg-snake-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan);
        assert.equal(inputIslands.length, 3, 'computeAutoSupportPlan leaves input islands array untouched');
        assert.equal(plan.result.analytics?.forestReport?.diagnostics?.candidatesBySource.reinforcement ?? 0, 0,
            '0 reinforcement points spawned for shallow micro-scale');
        const allTips: Array<{ x: number; y: number; z: number }> = [];
        for (const t of Object.values(plan.support.trunks)) if (t.contactCone?.pos) allTips.push(t.contactCone.pos);
        for (const b of Object.values(plan.support.branches)) if (b.contactCone?.pos) allTips.push(b.contactCone.pos);
        for (const l of Object.values(plan.support.leaves)) if (l.contactCone?.pos) allTips.push(l.contactCone.pos);
        for (const tw of Object.values(plan.support.twigs)) {
            allTips.push(tw.contactDiskA.pos, tw.contactDiskB.pos);
        }
        const nearShallow = allTips.filter(
            (p) => Math.hypot(p.x - -1.5, p.y) < 0.45 && Math.abs(p.z - 11.88) < 0.25,
        );
        assert.ok(nearShallow.length <= 1, `computeAutoSupportPlan spawns <= 1 snapped apex (0 carpets) on shallow micro-scale, got ${nearShallow.length}`);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh('cg-snake-model', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prevSettings);
    }
});

test('4I2-2: twin subApexes 0.45 mm apart across air slot both emit candidates, and candidateFromIsland uses layerHeightMm for unmergedSpanMm', () => {
    initializeBVH();

    // Two parallel prongs separated by 0.35 mm open air slot (x in [-0.775, -0.175] and [0.175, 0.775])
    const prongL = new THREE.BoxGeometry(0.60, 0.60, 1.0).translate(-0.475, 0, 10.5);
    const prongR = new THREE.BoxGeometry(0.60, 0.60, 1.0).translate(0.475, 0, 10.5);
    const twinMesh = makeIndexedMesh([prongL, prongR]);

    try {
        const twinIsland: DetectedIsland = {
            id: 'v-twin',
            source: 'voxel',
            class: 'intersection',
            contact: new THREE.Vector3(-0.225, 0, 10.0),
            baseZ: 10.0,
            areaMm2: 0.20,
            subApexes: [{ x: 0.225, y: 0, z: 10.0 }],
        };
        const out = candidatesFromIsland(twinIsland, 0.05, twinMesh);
        assert.equal(out.length, 2, 'twin subApexes 0.45 mm apart across air slot both emit candidates');

        const spanIsland = makeIsland({
            id: 'span-h',
            layerSpan: [10, 14], // 5 layers
        });
        assert.ok(Math.abs((candidateFromIsland(spanIsland, 0.02).unmergedSpanMm ?? 0) - 0.10) < 1e-9);
        assert.ok(Math.abs((candidateFromIsland(spanIsland, 0.10).unmergedSpanMm ?? 0) - 0.50) < 1e-9);
    } finally {
        clearSDFCacheForMesh(twinMesh.uuid);
    }
});

function makeSmoothSphericalBossGeom(
    cx: number,
    cy: number,
    zSlab: number,
    radiusMm: number,
    prominenceMm: number,
    latSteps = 5,
    lonSteps = 16,
): THREE.BufferGeometry {
    // Spherical cap centered at (cx, cy, zSlab - prominenceMm + radiusMm) extending down to zSlab.
    const zCenter = zSlab - prominenceMm + radiusMm;
    const cosRim = (radiusMm - prominenceMm) / radiusMm;
    const thetaRim = Math.acos(Math.max(-1, Math.min(1, cosRim)));
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const ringPt = (theta: number, phi: number): [number, number, number] => [
        cx + radiusMm * Math.sin(theta) * Math.cos(phi),
        cy + radiusMm * Math.sin(theta) * Math.sin(phi),
        zCenter - radiusMm * Math.cos(theta),
    ];
    const apex: [number, number, number] = [cx, cy, zSlab - prominenceMm];
    const topCenter: [number, number, number] = [cx, cy, zSlab + 0.05];
    for (let i = 0; i < latSteps; i++) {
        const t0 = (i / latSteps) * thetaRim;
        const t1 = ((i + 1) / latSteps) * thetaRim;
        for (let j = 0; j < lonSteps; j++) {
            const p0 = (j / lonSteps) * Math.PI * 2;
            const p1 = ((j + 1) / lonSteps) * Math.PI * 2;
            if (i === 0) {
                // Downward-facing outward winding: (apex, ring(t1, p1), ring(t1, p0)) -> cross points -Z
                pushTri(apex, ringPt(t1, p1), ringPt(t1, p0));
            } else {
                const a = ringPt(t0, p0);
                const b = ringPt(t0, p1);
                const c = ringPt(t1, p1);
                const d = ringPt(t1, p0);
                pushTri(a, c, b);
                pushTri(a, d, c);
            }
            if (i === latSteps - 1) {
                pushTri(topCenter, ringPt(t1, p0), ringPt(t1, p1));
            }
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return g;
}

test('4I3-3: smooth R=0.30 mm 40-60 deg boss stays independent_apex, outside-footprint backing tightens to 0.35/0.25, and multi-scale Snake-Skin snaps apices without carpet while rescuing uncovered pockets once', () => {
    initializeBVH();
    const prevSettings = getSettings();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);
    resetStore();
    resetKickstandsInState();

    // 1. Smooth R = 0.30 mm, prominence = 0.14 mm boss (rim slope ~57.8 deg in 40-60 deg) at (0, 0, 11.86)
    //    plus shallow 0.12 mm scale bumps (< 30 deg) on a solid slab and an uncovered edge pocket on a separate wing.
    const mainSlab = new THREE.BoxGeometry(8, 6, 2).translate(0, 0, 13.0);
    const bossGeom = makeSmoothSphericalBossGeom(0, 0, 12.0, 0.30, 0.14, 5, 16);
    const scaleA = makeDownwardConeGeom(-2.2, 0.4, 11.88, 12.10, 0.40, 12);
    const scaleB = makeDownwardConeGeom(2.2, -0.4, 11.88, 12.10, 0.40, 12);
    // Edge pocket wing at x in [6.0, 7.6] with two close shallow scales 0.6 mm apart at (6.8, -0.3, 11.96) and (6.8, 0.3, 11.96)
    const pocketWing = new THREE.BoxGeometry(1.6, 1.8, 2).translate(6.8, 0, 13.0);
    const pocketScale1 = makeDownwardConeGeom(6.8, -0.3, 11.96, 12.20, 0.50, 12);
    const pocketScale2 = makeDownwardConeGeom(6.8, 0.3, 11.96, 12.20, 0.50, 12);
    const mesh = makeIndexedMesh([mainSlab, bossGeom, scaleA, scaleB, pocketWing, pocketScale1, pocketScale2]);
    setModelMesh('cg-4i3-3-snake', mesh);

    try {
        const mainVoxels: Array<{ x: number; y: number; z: number }> = [];
        for (let x = -3.75; x <= 3.75; x += 0.25) {
            for (let y = -2.75; y <= 2.75; y += 0.25) {
                mainVoxels.push({ x, y, z: 12.0 });
            }
        }
        const mainOh: DetectedIsland = {
            id: 'oh-main',
            source: 'overhang',
            contact: new THREE.Vector3(0, 0, 12.0),
            baseZ: 12.0,
            areaMm2: 48,
            startIsland: true,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints(mainVoxels),
        };
        const bossIsland: DetectedIsland = {
            id: 'boss-r030',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(0, 0, 11.86),
            baseZ: 11.86,
            prominenceMm: 0.14,
            coveredByOverhangId: 'oh-main',
        };
        assert.equal(
            isLowZNoiseMicroTextureIsland(bossIsland, [mainOh], mesh),
            false,
            'smooth R=0.30 mm 40-60 deg boss stays independent_apex (not misclassified as low-Z micro-texture)',
        );

        // Outside-footprint backing check (> 0.35 mm XY with coveredByOverhangId: undefined -> not backed)
        const outsideScale: DetectedIsland = {
            id: 'outside-060',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(4.35, 0, 11.88), // 0.60 mm outside mainOh maxX=3.75
            baseZ: 11.88,
            prominenceMm: 0.12,
        };
        assert.equal(
            isLowZNoiseMicroTextureIsland(outsideScale, [mainOh], undefined),
            false,
            'outside-footprint micro-texture > 0.35 mm from overhang is not classified as backed micro-texture',
        );

        // Sub-threshold oh snaps onto unclaimed microAttractor covering oh
        const subOh: DetectedIsland = {
            id: 'oh-sub',
            source: 'overhang',
            contact: new THREE.Vector3(6.8, 0, 12.0),
            baseZ: 12.0,
            areaMm2: 2.0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
        };
        const subScale1: DetectedIsland = {
            id: 'pocket-m1',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(6.8, -0.3, 11.96),
            baseZ: 11.96,
            prominenceMm: 0.04,
            coveredByOverhangId: 'oh-sub',
        };
        const subScale2: DetectedIsland = {
            id: 'pocket-m2',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(6.8, 0.3, 11.96),
            baseZ: 11.96,
            prominenceMm: 0.04,
            coveredByOverhangId: 'oh-sub',
        };
        const subCands = generateCandidates([subOh, subScale1], createDefaultAutoSupportSettings(), {
            mesh,
            modelId: 'cg-4i3-3-snake',
        });
        const snappedSub = subCands.find((c) => c.id === 'oh-sub');
        assert.ok(snappedSub, 'sub-threshold overhang emits candidate');
        assert.equal(snappedSub.snappedMicroIslandId, 'pocket-m1', 'sub-threshold overhang snaps onto covering microAttractor');
        assert.ok(Math.hypot(snappedSub.tipPos.x - 6.8, snappedSub.tipPos.y - -0.3) < 0.05);

        // Uncovered edge pocket scenario: pocketOh (area < minIslandAreaMm2 so main placement leaves it
        // uncovered) backs pocket-m1 and pocket-m2 (0.6 mm apart inside coverageRadiusForRegion(pocketOh));
        // Opt 3 conditional closure rescues pocket-m1 ONCE and immediately satisfies pocket-m2.
        const pocketOh: DetectedIsland = {
            id: 'oh-pocket',
            source: 'overhang',
            contact: new THREE.Vector3(6.8, 0, 12.0),
            baseZ: 12.0,
            areaMm2: 0.015,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints([
                { x: 6.5, y: -0.3, z: 12.0 },
                { x: 6.8, y: 0, z: 12.0 },
                { x: 7.1, y: 0.3, z: 12.0 },
            ]),
        };
        const scaleAIsland: DetectedIsland = {
            id: 'scale-a',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(-2.2, 0.4, 11.88),
            baseZ: 11.88,
            prominenceMm: 0.12,
            coveredByOverhangId: 'oh-main',
        };
        const scaleBIsland: DetectedIsland = {
            id: 'scale-b',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(2.2, -0.4, 11.88),
            baseZ: 11.88,
            prominenceMm: 0.12,
            coveredByOverhangId: 'oh-main',
        };
        // Uncovered pocket scenario: pocket-m1/m2 sit on pocketOh while oh-pocket was omitted from
        // main placement or left uncovered -> conditional closure rescues pocket-m1 ONCE and satisfies pocket-m2.
        const plan = computeAutoSupportPlan(
            [
                mainOh,
                bossIsland,
                scaleAIsland,
                scaleBIsland,
                { ...pocketOh, startIsland: false },
                { ...subScale1, coveredByOverhangId: 'oh-pocket' },
                { ...subScale2, coveredByOverhangId: 'oh-pocket' },
            ],
            'cg-4i3-3-snake',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan);
        assert.equal(
            plan.result.analytics?.forestReport?.diagnostics?.candidatesBySource.reinforcement ?? 0,
            0,
            'zero reinforcement flood on Snake-Skin micro-scales',
        );
        const tips: Array<{ x: number; y: number; z: number }> = [];
        for (const t of Object.values(plan.support.trunks)) if (t.contactCone?.pos) tips.push(t.contactCone.pos);
        for (const b of Object.values(plan.support.branches)) if (b.contactCone?.pos) tips.push(b.contactCone.pos);
        for (const l of Object.values(plan.support.leaves)) if (l.contactCone?.pos) tips.push(l.contactCone.pos);
        for (const tw of Object.values(plan.support.twigs)) tips.push(tw.contactDiskA.pos, tw.contactDiskB.pos);

        // Boss keeps its own independent support
        assert.ok(
            tips.some((p) => Math.hypot(p.x - 0, p.y - 0) < 0.35 && Math.abs(p.z - 11.86) < 0.25),
            'smooth R=0.30 mm boss receives independent apex support',
        );
        // Pocket gets a single apex rescue covering both pocket-m1 and pocket-m2 (no carpet)
        const pocketTips = tips.filter((p) => p.x > 5.8 && p.x < 7.8 && Math.abs(p.y) < 1.0);
        assert.equal(pocketTips.length, 1, `uncovered edge pocket receives single apex rescue (got ${pocketTips.length})`);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh('cg-4i3-3-snake', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prevSettings);
    }
});
