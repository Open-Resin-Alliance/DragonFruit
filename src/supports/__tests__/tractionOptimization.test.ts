import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { initializeBVH } from '../../utils/bvh';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import {
    cvtRepositionPoints,
    extractRepresentativeLayers,
    optimizeContactsByTraction,
    referenceStefanMeanPressureMm2,
    sampleStefanPressure,
    solveStefanFieldFromSegments,
    stefanTractionFactorAt,
    tractionMultiplierAtZ,
} from '../autoSupport/tractionOptimization';
import type { CandidatePoint } from '../autoSupport/types';
import { computeRegionDensityBudget, type RegionDensityBudget } from '../autoSupport/zDensityBudget';

function makeSteppedTBlockMesh(): THREE.Mesh {
    // Narrow lower stem (4 × 4 × 10 mm, area 16 mm²) at Z = 0..10
    // + wide upper cap (16 × 16 × 10 mm, area 256 mm²) at Z = 10..20.
    const stem = new THREE.BoxGeometry(4, 4, 10).translate(0, 0, 5).toNonIndexed();
    const cap = new THREE.BoxGeometry(16, 16, 10).translate(0, 0, 15).toNonIndexed();
    const merged = mergeGeometries([stem, cap]);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeRectOverhang(id: string, halfX: number, halfY: number, z: number, angleDeg = 0): DetectedIsland {
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -halfX; x <= halfX; x += 0.25) {
        for (let y = -halfY; y <= halfY; y += 0.25) {
            pts.push({ x, y, z });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, z),
        baseZ: z,
        maxZ: z,
        areaMm2: (halfX * 2) * (halfY * 2),
        overhangAngleDeg: angleDeg,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(pts),
    };
}

function makeCandidate(id: string, x: number, y: number, z: number, overrides: Partial<CandidatePoint> = {}): CandidatePoint {
    return {
        id,
        tipPos: { x, y, z },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 10,
        zHeight: z,
        priority: 0.5,
        gridPoint: true,
        ...overrides,
    };
}

test('extractRepresentativeLayers clusters coherent slices and detects sudden cross-section area jump', () => {
    const mesh = makeSteppedTBlockMesh();
    const profile = extractRepresentativeLayers(mesh, 40);

    // 40 sampled slices across a 2-tier T-block should collapse into very few
    // representative layers (2–4 clusters instead of 40 redundant slices).
    assert.ok(profile.layers.length >= 2 && profile.layers.length <= 6,
        `coherent slices collapsed into ${profile.layers.length} representative layers`);
    assert.ok(Math.abs(profile.peakAreaMm2 - 256) < 12,
        `peak cross-section area matches 16×16 cap (~256 mm², got ${profile.peakAreaMm2.toFixed(1)})`);

    const capLayer = profile.layers.find((l) => l.zMm >= 10.0 && l.areaMm2 > 200);
    assert.ok(capLayer, 'upper cap representative layer detected');
    assert.ok((capLayer?.areaJumpRatio ?? 0) > 5,
        `T-block jump ratio reflects 16→256 mm² expansion (got ${capLayer?.areaJumpRatio.toFixed(2)})`);

    // Traction multiplier spikes right at the Z=10 overhang below the 256 mm² cap
    // and stays low on the narrow 16 mm² stem base.
    const mulAtJump = tractionMultiplierAtZ(profile, 10.0);
    const mulAtStem = tractionMultiplierAtZ(profile, 2.0);
    assert.ok(mulAtJump > 1.25, `peel traction multiplier spikes at T-block jump (${mulAtJump.toFixed(2)})`);
    assert.ok(mulAtJump > mulAtStem, `jump multiplier (${mulAtJump.toFixed(2)}) exceeds narrow stem (${mulAtStem.toFixed(2)})`);
});

test('optimizeContactsByTraction adds contacts at overloaded Voronoi cells on high-peel flats', () => {
    const mesh = makeSteppedTBlockMesh();
    const settings = createDefaultAutoSupportSettings();
    const overhang = makeRectOverhang('cap-bottom', 6, 6, 10, 0);

    // Start with only 2 sparse contacts on a 12×12 mm (144 mm²) flat ceiling
    // right under the 256 mm² peel jump — severely under-supported.
    const initial: CandidatePoint[] = [
        makeCandidate('fill-cap-bottom-0', -5, -5, 10),
        makeCandidate('fill-cap-bottom-1', 5, 5, 10),
    ];

    const out = optimizeContactsByTraction(initial, [overhang], settings, mesh, 'm');
    assert.ok(out.stats.added >= 4,
        `Voronoi deficit pass inserts reinforcement tips across bare corners (added ${out.stats.added})`);
    assert.equal(out.stats.pruned, 0, 'perimeter fill- points are never pruned');
    assert.ok(out.candidates.some((c) => c.tipPos.x < -2 && c.tipPos.y > 2),
        'added reinforcement reaches bare (-x, +y) corner');
    assert.ok(out.candidates.some((c) => c.tipPos.x > 2 && c.tipPos.y < -2),
        'added reinforcement reaches bare (+x, -y) corner');
});

test('optimizeContactsByTraction conservatively prunes redundant interior grid points while protecting corners and discrete islands', () => {
    const settings = createDefaultAutoSupportSettings();
    const region = makeRectOverhang('slope-patch', 2.2, 2.2, 20, 35); // 4.4×4.4 mm steep slope (3mm bridge radius)

    // Over-dense interior grid points + protected perimeter corners + protected discrete minima.
    const initial: CandidatePoint[] = [
        makeCandidate('fill-slope-patch-0', -2.2, -2.2, 20),
        makeCandidate('fill-slope-patch-1', 2.2, -2.2, 20),
        makeCandidate('fill-slope-patch-2', 2.2, 2.2, 20),
        makeCandidate('fill-slope-patch-3', -2.2, 2.2, 20),
        makeCandidate('m0', 0, 0, 20, { source: 'minima', gridPoint: false }),
        // 4 tightly clustered interior grid- points right around the center minima.
        makeCandidate('grid-slope-patch-0', -0.75, 0, 20),
        makeCandidate('grid-slope-patch-1', 0.75, 0, 20),
        makeCandidate('grid-slope-patch-2', 0, -0.75, 20),
        makeCandidate('grid-slope-patch-3', 0, 0.75, 20),
    ];

    const out = optimizeContactsByTraction(initial, [region], settings, undefined, 'm');
    assert.ok(out.stats.pruned >= 2, `redundant interior grid- points pruned (pruned ${out.stats.pruned})`);

    const ids = new Set(out.candidates.map((c) => c.id));
    assert.ok(ids.has('m0'), 'primary discrete minima island is never pruned');
    for (let i = 0; i < 4; i++) {
        assert.ok(ids.has(`fill-slope-patch-${i}`), `perimeter corner fill-slope-patch-${i} is never pruned`);
    }
});

test('Pass C: global cross-region Voronoi pruner collapses crammed snout overhang fragments while protecting minima and near-base soles', () => {
    const settings = createDefaultAutoSupportSettings();
    // Simulate the 4 mm Dragonborn snout/jaw cluster: 1 primary minima (m80) plus
    // 10 crammed micro-overhang fragments & tight perimeter points at ~30° slope
    // carrying ~0.2 mm² each, plus a protected nearBase foot-sole contact pair.
    const snoutNormal = { x: 0, y: 0.5, z: -0.866 }; // 30° underside
    const initial: CandidatePoint[] = [
        makeCandidate('m80', 0, 0, 26.5, { source: 'minima', gridPoint: false, islandAreaMm2: 0.1, tipNormal: snoutNormal }),
        makeCandidate('o279-b', 0.9, 0.3, 26.8, { gridPoint: false, islandAreaMm2: 0.22, tipNormal: snoutNormal }),
        makeCandidate('o280-a', -0.8, 0.5, 26.9, { gridPoint: false, islandAreaMm2: 0.18, tipNormal: snoutNormal }),
        makeCandidate('o280-b', 0.4, -0.9, 27.0, { gridPoint: false, islandAreaMm2: 0.20, tipNormal: snoutNormal }),
        makeCandidate('o283-a', 1.2, -0.4, 27.1, { gridPoint: false, islandAreaMm2: 0.15, tipNormal: snoutNormal }),
        makeCandidate('o284', -1.1, -0.5, 27.2, { gridPoint: false, islandAreaMm2: 0.25, tipNormal: snoutNormal }),
        makeCandidate('fill-o273-0', 0.2, 1.1, 27.3, { gridPoint: true, islandAreaMm2: 1.0, tipNormal: snoutNormal }),
        makeCandidate('fill-o273-1', -0.5, 1.3, 27.4, { gridPoint: true, islandAreaMm2: 1.0, tipNormal: snoutNormal }),
        // Farther jaw edge 3.5 mm away — outside bridge reach, must survive.
        makeCandidate('o287', 3.5, 0, 27.0, { gridPoint: false, islandAreaMm2: 0.30, tipNormal: snoutNormal }),
        // Protected nearBase flat foot sole contacts 1.1 mm apart — must NEVER be pruned.
        makeCandidate('fill-sole-0', 0, 0, 5.0, { gridPoint: true, nearBase: true, islandAreaMm2: 1.0 }),
        makeCandidate('fill-sole-1', 1.1, 0, 5.0, { gridPoint: true, nearBase: true, islandAreaMm2: 1.0 }),
    ];

    const out = optimizeContactsByTraction(initial, [], settings, undefined, 'm');
    assert.ok(out.stats.pruned >= 5,
        `crammed snout micro-fragments collapsed cleanly (pruned ${out.stats.pruned})`);

    const ids = new Set(out.candidates.map((c) => c.id));
    assert.ok(ids.has('m80'), 'primary snout minima is always preserved');
    assert.ok(ids.has('o287'), 'jaw contact outside bridge reach survives');
    assert.ok(ids.has('fill-sole-0') && ids.has('fill-sole-1'), 'nearBase foot sole contacts are never pruned');
    // Snout cluster (9 points -> <= 4 survivors) stays sparse and clean.
    const snoutSurvivors = out.candidates.filter((c) => c.tipPos.z > 20);
    assert.ok(snoutSurvivors.length <= 4,
        `snout cluster collapsed from 9 contacts to ${snoutSurvivors.length}`);
});

test('Screened Stefan PDE: equal-area solid block has much higher suction than thin blade, center > edge, and protects lower anchors', () => {
    // 1. Exact analytical Bessel reference: small disc approaches R^2 / 8.
    const smallRef = referenceStefanMeanPressureMm2(1.0);
    const smallRigidStefan = (1.0 / Math.PI) / 8;
    assert.ok(Math.abs(smallRef - smallRigidStefan) / smallRigidStefan < 0.05,
        `small-disc reference (${smallRef.toFixed(4)}) matches rigid Stefan R²/8 (${smallRigidStefan.toFixed(4)})`);

    // 2. Compare two shapes of identical cross-sectional area (100 mm²):
    //    - Solid 10 × 10 mm square
    //    - Thin 2 × 50 mm blade/rib
    const rectSegments = (w: number, h: number): number[] => {
        const x0 = -w / 2, x1 = w / 2, y0 = -h / 2, y1 = h / 2;
        return [
            x0, y0, x1, y0,
            x1, y0, x1, y1,
            x1, y1, x0, y1,
            x0, y1, x0, y0,
        ];
    };
    const solidField = solveStefanFieldFromSegments(rectSegments(10, 10));
    const bladeField = solveStefanFieldFromSegments(rectSegments(2, 50));
    assert.ok(solidField && bladeField, 'both Stefan pressure fields solved');
    if (solidField && bladeField) {
        assert.ok(
            solidField.meanPressureMm2 > bladeField.meanPressureMm2 * 4,
            `solid 10×10 mean suction (${solidField.meanPressureMm2.toFixed(3)}) >> thin 2×50 blade (${bladeField.meanPressureMm2.toFixed(3)})`,
        );
        const centerP = sampleStefanPressure(solidField, 0, 0);
        const cornerP = sampleStefanPressure(solidField, 4.4, 4.4);
        assert.ok(
            centerP > cornerP * 2,
            `interior Stefan pressure (${centerP.toFixed(3)}) > corner pressure (${cornerP.toFixed(3)})`,
        );
    }

    // 3. Spatially varying traction on a stepped T-block: center of the 16×16 upper cap
    //    demands more traction than its outer corner rim, and downward load protection
    //    keeps lower stem overhang contacts from being pruned away.
    const mesh = makeSteppedTBlockMesh();
    const profile = extractRepresentativeLayers(mesh, 20);
    const centerTau = stefanTractionFactorAt(profile, 0, 0, 10.0, 10.0);
    const rimTau = stefanTractionFactorAt(profile, 7.6, 7.6, 10.0, 10.0);
    assert.ok(centerTau > rimTau, `cap center traction (${centerTau.toFixed(2)}) > outer corner (${rimTau.toFixed(2)})`);
    assert.ok(centerTau > 1.25, `broad 16×16 cap center develops elevated peel traction (${centerTau.toFixed(2)})`);
});

test('the sampled planes follow the print profile layer height', () => {
    const mesh = makeSteppedTBlockMesh();
    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
    assert.ok(profile.samples, 'samples are emitted alongside the clustered layers');
    // 20 mm tall block at 50 µm → 400 planes (span excludes the 0.25 mm end margin).
    assert.ok(profile.samples.length >= 380 && profile.samples.length <= 400,
        `sampled ${profile.samples.length} planes at 0.05 mm`);
    const first = profile.samples[0];
    const second = profile.samples[1];
    assert.ok(Math.abs((second.zMm - first.zMm) - (profile.samples[profile.samples.length - 1].zMm - profile.samples[profile.samples.length - 2].zMm)) < 1e-6,
        'uniform layer step');
    assert.ok(second.zMm - first.zMm < 0.06, `step ${second.zMm - first.zMm} mm is layer-height scale`);
    assert.ok(profile.layers.length <= 6, 'clustering still emits only the PDE representatives');
});

test('consecutive layers retain the added plan cells where the cross-section grows', () => {
    const mesh = makeSteppedTBlockMesh();
    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
    const grid = profile.growthGrid;
    assert.ok(grid, 'a growing part gets a growth grid');
    assert.equal(grid.cellMm, 0.5);
    assert.ok(profile.growth && profile.growth.length === 1,
        `one growth layer at the stem→cap jump (got ${profile.growth?.length ?? 0})`);

    const jump = profile.growth![0];
    assert.ok(Math.abs(jump.zMm - 10) < 0.2, `growth at the cap underside (z=${jump.zMm})`);
    assert.ok(Math.abs(jump.addedAreaMm2 - 240) < 20, `added area ~240 mm² (got ${jump.addedAreaMm2.toFixed(1)})`);
    assert.ok(jump.growthRatio > 10, `area jump ratio reflects 16→256 (got ${jump.growthRatio.toFixed(1)})`);

    // The added cells are the cap ring around the stem: same footprint as the
    // 240 mm² difference, none of it inside the 4×4 stem.
    const cellArea = grid.cellMm * grid.cellMm;
    assert.ok(Math.abs(jump.addedCells.length * cellArea - jump.addedAreaMm2) < 24,
        `${jump.addedCells.length} cells ≈ ${jump.addedAreaMm2.toFixed(1)} mm²`);
    let insideStem = 0;
    for (const cell of jump.addedCells) {
        const ix = cell % grid.nx;
        const iy = Math.floor(cell / grid.nx);
        const x = Math.abs(grid.minX + (ix + 0.5) * grid.cellMm);
        const y = Math.abs(grid.minY + (iy + 0.5) * grid.cellMm);
        if (Math.max(x, y) < 2) insideStem++;
    }
    assert.equal(insideStem, 0, 'no added cell inside the 4×4 stem footprint');
});

test('the traction profile samples at the print layer height when the run provides it', () => {
    const mesh = makeSteppedTBlockMesh();
    const region = makeRectOverhang('o1', 5, 5, 10);
    const candidate = makeCandidate('c1', 0, 0, 10);
    const result = optimizeContactsByTraction(
        [candidate],
        [region],
        createDefaultAutoSupportSettings(),
        mesh,
        'm',
        { layerHeightMm: 0.05 },
    );
    const samples = result.profile.samples;
    assert.ok(samples && samples.length > 300,
        `expected ~400 planes at 50 µm, got ${samples?.length ?? 0}`);
});


test('CVT repositioning pulls movable points toward the traction centroid and leaves fixed points alone', () => {
    const samples: Array<{ x: number; y: number; z: number; weight: number }> = [];
    for (let x = -5; x <= 5; x += 1) {
        for (let y = -5; y <= 5; y += 1) {
            samples.push({ x, y, z: 10, weight: x >= -2 ? 10 : 1 });
        }
    }
    const points = [
        { x: -4, y: 0, z: 10 },
        { x: 0, y: 0, z: 10 },
        { x: 4, y: 0, z: 10 },
    ];
    const moved = cvtRepositionPoints(points, samples, 4, 2, [true, false, true]);
    assert.equal(moved.length, 3);
    assert.deepEqual(moved[1], points[1], 'the fixed point does not move');
    assert.ok(moved[0].x > points[0].x, `left point follows the traction field (${moved[0].x} > ${points[0].x})`);
    const sampleKeys = new Set(samples.map((s) => `${s.x}:${s.y}`));
    for (const p of moved) {
        assert.ok(sampleKeys.has(`${p.x}:${p.y}`), 'a moved point lands on a footprint sample');
        assert.equal(p.z, 10);
    }
});

test('Item 6: tall sloped overhang includes upper fill-slope candidate via footprint Z bounds without duplicate traction adds', () => {
    const settings = createDefaultAutoSupportSettings();
    const baseZ = 10;
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 0; x <= 8.0 + 1e-9; x += 0.25) {
        for (let y = -1.0; y <= 1.0 + 1e-9; y += 0.25) {
            pts.push({ x, y, z: baseZ + x });
        }
    }
    const nInv = Math.SQRT1_2;
    const region: DetectedIsland = {
        id: 'slope',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, baseZ),
        baseZ,
        // Intentionally omit region.maxZ so Pass A must derive Z bounds from contactVoxels.
        areaMm2: 8.0 * 2.0,
        overhangAngleDeg: 45,
        surfaceNormal: { x: nInv, y: 0, z: -nInv },
        contactVoxels: footprintFromPoints(pts),
    };

    const initial: CandidatePoint[] = [
        makeCandidate('fill-slope-low', 1.5, 0, baseZ + 1.5, { tipNormal: { x: nInv, y: 0, z: -nInv } }),
        makeCandidate('fill-slope-mid', 4.5, 0, baseZ + 4.5, { tipNormal: { x: nInv, y: 0, z: -nInv } }),
        makeCandidate('fill-slope-high', 7.5, 0, baseZ + 7.5, { tipNormal: { x: nInv, y: 0, z: -nInv } }),
    ];

    const out = optimizeContactsByTraction(initial, [region], settings, undefined, 'm');
    const added = out.candidates.filter((c) => c.id.startsWith('traction-'));
    assert.equal(out.stats.added, 0, `upper fill-slope enters seeds via fpMaxZ so Pass A emits zero adds (got ${out.stats.added})`);
    assert.equal(added.length, 0, 'zero duplicate traction-* candidates emitted at upper tip');
    assert.ok(out.candidates.some((c) => c.id === 'fill-slope-high'), 'upper fill-slope candidate survives');
});

test('Item 6: Pass A tangent/3D spacing rejects close same-side survivors outside bbox while allowing opposing normals and Z shelves', () => {
    const settings = createDefaultAutoSupportSettings();
    const region = makeRectOverhang('shelf', 2.0, 1.0, 10, 0);
    // Shift footprint to x in [0, 4], y in [-1, 1] so (4, -1, 10) is deterministically furthest from (0.25, 0, 10).
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 0; x <= 4.0 + 1e-9; x += 0.25) {
        for (let y = -1.0; y <= 1.0 + 1e-9; y += 0.25) {
            pts.push({ x, y, z: 10 });
        }
    }
    region.contactVoxels = footprintFromPoints(pts);
    region.contact = new THREE.Vector3(2, 0, 10);
    region.areaMm2 = 8.0;

    const anchor = (): CandidatePoint => makeCandidate('fill-shelf-0', 0.25, 0, 10);

    // 1. Surviving non-pruned candidate outside XY bbox (x=5.1 > maxX+1.0=5.0), within 1.2 mm of (4,-1,10), dot = 0.6 >= 0.35 -> rejected.
    const sameSideOut = optimizeContactsByTraction(
        [
            anchor(),
            makeCandidate('ext-same', 5.1, -1.0, 10, {
                gridPoint: false,
                tipNormal: { x: 0, y: 0.8, z: -0.6 },
            }),
        ],
        [region],
        settings,
        undefined,
        'm',
    );
    assert.equal(
        sameSideOut.stats.added,
        0,
        `Pass A rejects add within MIN_TRACTION_CONTACT_SPACING_MM of same-side external survivor (added ${sameSideOut.stats.added})`,
    );

    // 2. Opposing normal (dot = 0.2 < 0.35) at the exact same spot -> allowed.
    const opposingOut = optimizeContactsByTraction(
        [
            anchor(),
            makeCandidate('ext-opposing', 5.1, -1.0, 10, {
                gridPoint: false,
                tipNormal: { x: 0, y: 0.9798, z: -0.2 },
            }),
        ],
        [region],
        settings,
        undefined,
        'm',
    );
    assert.ok(opposingOut.stats.added >= 1, `opposing normal (dot < 0.35) allows Pass A add (added ${opposingOut.stats.added})`);

    // 3. Vertically separated Z shelf directly above furthest tip (|dPerp| = 1.7 > 0.9 mm, dTan = 0) -> allowed.
    const zShelfOut = optimizeContactsByTraction(
        [
            anchor(),
            makeCandidate('ext-shelf', 4.0, -1.0, 11.7, {
                gridPoint: false,
                tipNormal: { x: 0, y: 0, z: -1 },
            }),
        ],
        [region],
        settings,
        undefined,
        'm',
    );
    assert.ok(zShelfOut.stats.added >= 1, `vertically separated Z shelf (|dPerp| > threshold) allows Pass A add (added ${zShelfOut.stats.added})`);
});

test('4R-4: 5.44 mm² stepping sole keeps perimeter in Pass C, Heavy/gridConfig keeps regular nodes in Pass B, and Pass A continues past colliding cells', () => {
    const settings = createDefaultAutoSupportSettings();

    // (a) Pass C: 1.6 x 3.4 mm (5.44 mm²) elevated flat stepping sole w/ 8 fill-* perimeter contacts
    const soleRegion = makeRectOverhang('stepping-sole', 1.7, 0.8, 7.5, 0);
    const bisectorTilted = { x: 0, y: -0.68, z: -0.7332 };
    const flatRaw = { x: 0, y: 0, z: -1 };
    const soleContacts: CandidatePoint[] = [
        [-1.6, -0.7], [0, -0.7], [1.6, -0.7],
        [1.6, 0.7], [0, 0.7], [-1.6, 0.7],
        [-1.6, 0], [1.6, 0],
    ].map(([x, y], idx) =>
        makeCandidate(`fill-stepping-sole-${idx}`, x, y, 7.5, {
            tipNormal: bisectorTilted,
            surfaceNormal: flatRaw,
            synthesisRegime: 'edge-bisector',
            islandAreaMm2: 10,
        }),
    );
    const soleOut = optimizeContactsByTraction(soleContacts, [soleRegion], { ...settings, gridAreaThresholdMm2: 4 }, undefined, 'm');
    assert.equal(soleOut.stats.pruned, 0, `5.44 mm² 2D sole sheet protects same-sheet fill-* perimeter (pruned ${soleOut.stats.pruned})`);
    assert.equal(soleOut.candidates.length, 8);

    // (b) Pass B: Heavy (5 mm²) + 1.5 mm world-lattice nodes keep interior lattice points
    const heavySettings = { ...settings, sizingPreset: 'anchor' as const, areaPerSupportMm2: 5 };
    const slab = makeRectOverhang('heavy-slab', 2.25, 2.25, 20, 0);
    const gridSeeds: CandidatePoint[] = [];
    for (const x of [-1.5, 0, 1.5]) {
        for (const y of [-1.5, 0, 1.5]) {
            const isEdge = Math.abs(x) === 1.5 && Math.abs(y) === 1.5;
            gridSeeds.push(makeCandidate(`${isEdge ? 'fill' : 'grid'}-heavy-slab-${x}-${y}`, x, y, 20));
        }
    }
    const gridOut = optimizeContactsByTraction(gridSeeds, [slab], heavySettings, undefined, 'm', {
        gridConfig: { enabled: true, spacingMm: 1.5 },
    });
    assert.equal(gridOut.stats.pruned, 0, 'world-lattice nodes on 1.5 mm grid are immune in Pass B');

    // (c) Pass A: colliding seed on one overloaded cell does not abort adding on another overloaded cell
    const twoCell = makeRectOverhang('two-cell', 5, 1.5, 10, 0);
    const twoSeeds: CandidatePoint[] = [
        makeCandidate('fill-two-cell-L', -2.5, 0, 10),
        makeCandidate('fill-two-cell-R', 2.5, 0, 10),
        makeCandidate('blocker-L', -5.0, -1.5, 10, { gridPoint: false }), // sits within 1.2 mm of left furthest corner!
    ];
    const passAOut = optimizeContactsByTraction(twoSeeds, [twoCell], settings, undefined, 'm');
    assert.ok(passAOut.stats.added >= 1, `Pass A continues past left cell collision and adds to right cell (added ${passAOut.stats.added})`);
});

test('4I2-2: Pass C does not coalesce two parallel-fin candidates at zDiff === 0 across a 0.45 mm air gap', () => {
    initializeBVH();
    const finA = new THREE.BoxGeometry(2.0, 0.30, 1.0).translate(0, -0.375, 10.5).toNonIndexed();
    const finB = new THREE.BoxGeometry(2.0, 0.30, 1.0).translate(0, 0.375, 10.5).toNonIndexed();
    const merged = mergeGeometries([finA, finB])!;
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    try {
        const settings = createDefaultAutoSupportSettings();
        const cA = makeCandidate('fin-a', 0, -0.375, 10.0, {
            gridPoint: false,
            islandAreaMm2: 0.20,
            tipNormal: { x: 0, y: 0, z: -1 },
        });
        const cB = makeCandidate('fin-b', 0, 0.375, 10.0, {
            gridPoint: false,
            islandAreaMm2: 0.20,
            tipNormal: { x: 0, y: 0, z: -1 },
        });
        const out = optimizeContactsByTraction([cA, cB], [], settings, mesh, 'm');
        assert.equal(out.candidates.length, 2, 'Pass C must preserve parallel fins separated by 0.45 mm air gap at zDiff === 0');
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('4I3-3: Pass B & Pass C prefer retaining snappedMicroIslandId seeds over near-tie (<=25%) valley grid-* seeds while pruning genuinely low-demand seeds', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 10, gridAreaThresholdMm2: 4 };

    // 1. Pass B near-tie (<= 25% demand delta): snapped grid-* carries slightly less Voronoi area than valley grid-*
    //    Region x in [-2.5, 2.5], y in [-0.75, 0.75] (7.5 mm²) with outer anchor ends at x = ±2.4 and two close interior
    //    candidates at x = -0.35 (snapped, slightly smaller cell) and x = +0.20 (valley, slightly larger cell).
    const passBRegion = makeRectOverhang('passb-tie', 2.5, 0.75, 10, 0);
    const leftAnchor = makeCandidate('fill-passb-tie-L', -2.4, 0, 10);
    const rightAnchor = makeCandidate('fill-passb-tie-R', 2.4, 0, 10);
    const snappedSeed = makeCandidate('grid-passb-tie-snapped', -0.35, 0, 10, {
        snappedMicroIslandId: 'micro-apex-1',
    });
    const valleySeed = makeCandidate('grid-passb-tie-valley', 0.20, 0, 10);
    const passBOut = optimizeContactsByTraction(
        [leftAnchor, rightAnchor, snappedSeed, valleySeed],
        [passBRegion],
        settings,
        undefined,
        'm',
    );
    const passBIds = new Set(passBOut.candidates.map((c) => c.id));
    assert.ok(passBIds.has('grid-passb-tie-snapped'), 'Pass B retains snappedMicroIslandId seed over near-tie valley seed');
    assert.ok(!passBIds.has('grid-passb-tie-valley'), 'Pass B prunes near-tie valley grid-* seed instead of snapped apex');

    // 2. Pass C near-tie (<= 25% demand delta) between two adjacent small overhangs (< 4 mm²)
    const cSnapped = makeCandidate('grid-passc-snapped', 0, 0, 10, {
        islandAreaMm2: 1.8,
        snappedMicroIslandId: 'micro-apex-2',
    });
    const cValley = makeCandidate('grid-passc-valley', 0.9, 0, 10, {
        islandAreaMm2: 2.0, // +10% demand, within 25% near-tie
    });
    const passCOut = optimizeContactsByTraction([cSnapped, cValley], [], settings, undefined, 'm');
    const passCIds = new Set(passCOut.candidates.map((c) => c.id));
    assert.ok(passCIds.has('grid-passc-snapped'), 'Pass C retains snappedMicroIslandId seed over near-tie valley grid-* seed');
    assert.ok(!passCIds.has('grid-passc-valley'), 'Pass C prunes near-tie valley grid-* seed');

    // 3. Genuinely low-demand snapped seed well under areaPerSupportMm2 (> 25% delta vs anchor) still prunes
    const cTinySnapped = makeCandidate('grid-passc-tiny-snapped', 0, 0, 10, {
        islandAreaMm2: 0.4,
        snappedMicroIslandId: 'micro-tiny',
    });
    const cAnchor = makeCandidate('v-anchor', 0.8, 0, 10, {
        source: 'voxel',
        gridPoint: false,
        islandAreaMm2: 3.5,
    });
    const pruneTinyOut = optimizeContactsByTraction([cTinySnapped, cAnchor], [], settings, undefined, 'm');
    assert.equal(pruneTinyOut.candidates.some((c) => c.id === 'grid-passc-tiny-snapped'), false,
        'genuinely low-demand snapped seed still prunes under areaPerSupportMm2');
});

test('P1-C4: stacked steepFlat o949 inside wrap-around o0 3D AABB keeps 100% of grid-o949-* and neither starves Pass A, corrupts Pass B/C, nor moves under CVT', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 10, gridAreaThresholdMm2: 4 };

    // Build wrap-around rim `o0` (`steepFlat = false`, 3D AABB X=[-40..40], Y=[15..40], Z=[9..34]):
    // - Bare/under-supported left shelf X=[-16..-10], Y=[20..24], Z=9 (24 mm², only 1 seed at x=-15.75)
    // - Right shelf X=[6.5..13.5], Y=[20.5..25.5], Z=9 (35 mm², 8 perimeter anchors + indispensable grid-o0-center at (10,23,9))
    // - Rising left/right side wings X=[-40..-39.5] and X=[39.5..40], Y=[15..40], Z=9..(34) enclosing Z=14..30 in 3D AABB.
    const o0Pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -16; x <= -10 + 1e-9; x += 0.25) {
        for (let y = 20; y <= 24 + 1e-9; y += 0.25) {
            o0Pts.push({ x, y, z: 9 });
        }
    }
    for (let x = 6.5; x <= 13.5 + 1e-9; x += 0.25) {
        for (let y = 20.5; y <= 25.5 + 1e-9; y += 0.25) {
            o0Pts.push({ x, y, z: 9 });
        }
    }
    for (const wingX0 of [-40, 39.5]) {
        for (let x = wingX0; x <= wingX0 + 0.5 + 1e-9; x += 0.25) {
            for (let y = 15; y <= 40 + 1e-9; y += 0.25) {
                o0Pts.push({ x, y, z: 9 + (y - 15) });
            }
        }
    }
    const o0: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        steepFlat: false,
        contact: new THREE.Vector3(0, 23, 9),
        baseZ: 9,
        maxZ: 34,
        areaMm2: 84,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(o0Pts),
    };

    // Tilted back face `o949` (`steepFlat = true`, 60.19° overhang) inside `o0`'s 3D AABB,
    // reaching Z = 28.0 mm at Y = 23.0 directly above `o0`'s Z = 9.0 mm shelves.
    const backRad = (60.19 * Math.PI) / 180;
    const o949Normal = { x: 0, y: Math.sin(backRad), z: -Math.cos(backRad) };
    const zBackAtY = (y: number): number => 28.0 + (y - 23.0) * Math.tan(backRad);
    const o949Pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -16; x <= 15 + 1e-9; x += 0.5) {
        for (let y = 16.5; y <= 23.5 + 1e-9; y += 0.5) {
            o949Pts.push({ x, y, z: zBackAtY(y) });
        }
    }
    const o949: DetectedIsland = {
        id: 'o949',
        source: 'overhang',
        steepFlat: true,
        contact: new THREE.Vector3(0, 20, zBackAtY(20)),
        baseZ: zBackAtY(16.5),
        maxZ: zBackAtY(23.5),
        areaMm2: 220,
        overhangAngleDeg: 60.19,
        surfaceNormal: o949Normal,
        contactVoxels: footprintFromPoints(o949Pts),
    };

    const candidates: CandidatePoint[] = [];

    // o0 owned candidates:
    // 1. Single movable seed on left shelf -> leaves [-14..-10] x [20..24] at Z=9 overloaded for Pass A.
    candidates.push(makeCandidate('fill-o0-left-0', -15.75, 22.0, 9.0, { islandId: 'o0' }));

    // 2. Right shelf perimeter (2.5 mm from center > 2.185 mm Pass-B reach) + indispensable center grid seed.
    const rightPerim: Array<[number, number]> = [
        [6.5, 20.5], [10.0, 20.5], [13.5, 20.5],
        [13.5, 23.0], [13.5, 25.5], [10.0, 25.5],
        [6.5, 25.5], [6.5, 23.0],
    ];
    rightPerim.forEach(([x, y], idx) => {
        candidates.push(makeCandidate(`fill-o0-R-${idx}`, x, y, 9.0, { islandId: 'o0', nearBase: true }));
    });
    candidates.push(makeCandidate('grid-o0-center', 10.0, 23.0, 9.0, { islandId: 'o0' }));

    // 3. Wing contacts keeping both side wings well-supported.
    for (let wi = 0; wi <= 10; wi++) {
        const y = 15 + wi * 2.5;
        const z = 9 + (y - 15);
        candidates.push(makeCandidate(`fill-o0-wingL-${wi}`, -39.75, y, z, { islandId: 'o0', nearBase: true }));
        candidates.push(makeCandidate(`fill-o0-wingR-${wi}`, 39.75, y, z, { islandId: 'o0', nearBase: true }));
    }
    const o0InitialCount = candidates.length; // 32 owned o0 seeds

    // Foreign o949 candidates inside o0's 3D AABB, including Y=21..23 (Z=24.5..28.0 mm) directly
    // above o0's Z=9 mm left shelf and flanking (10.0, 23.0) in 2D XY at (8.6, 23.0, 28.0) & (11.4, 23.0, 28.0).
    const o949Xs = [-15.6, -12.6, -9.8, -5.8, -2.8, 0.2, 3.2, 5.8, 8.6, 11.4, 14.4];
    const o949Ys = [17.0, 19.0, 21.0, 23.0];
    const o949InitialPositions = new Map<string, { x: number; y: number; z: number }>();
    const o949GridIds: string[] = [];
    for (let yi = 0; yi < o949Ys.length; yi++) {
        const y = o949Ys[yi];
        const z = zBackAtY(y);
        for (let xi = 0; xi < o949Xs.length; xi++) {
            const x = o949Xs[xi];
            const isUpperFill = yi === 3 && (xi === 1 || xi === 2);
            const id = isUpperFill ? `fill-o949-${yi}-${xi}` : `grid-o949-${yi}-${xi}`;
            if (!isUpperFill) o949GridIds.push(id);
            o949InitialPositions.set(id, { x, y, z });
            candidates.push(
                makeCandidate(id, x, y, z, {
                    islandId: 'o949',
                    tipNormal: o949Normal,
                    surfaceNormal: o949Normal,
                    islandAreaMm2: 10,
                }),
            );
        }
    }

    // Co-surface adjacent micro-region `oAdj` (2 contacts, nMin = 2):
    // `fill-oAdj-0` sits within 0.8 mm XY and 0.0 mm Z of o0's left wing at (-39.5, 20.0, 14.0),
    // entering o0's Voronoi as a co-surface non-owned blocker. Must neither move under o0's CVT
    // nor have its `largeRegionOwnerByCandidate` overwritten to `o0` (which would let Pass C drop it below oAdj's nMin=2).
    const adj0Pos = { x: -38.7, y: 20.0, z: 14.0 };
    const adj1Pos = { x: -37.8, y: 20.0, z: 14.0 };
    candidates.push(
        makeCandidate('fill-oAdj-0', adj0Pos.x, adj0Pos.y, adj0Pos.z, {
            islandId: 'oAdj',
            islandAreaMm2: 0.5,
        }),
        makeCandidate('fill-oAdj-1', adj1Pos.x, adj1Pos.y, adj1Pos.z, {
            islandId: 'oAdj',
            islandAreaMm2: 0.5,
        }),
    );

    const zRange = { zMin: 5, zMax: 40 };
    const regionBudgets = new Map<string, RegionDensityBudget>([
        ['o0', computeRegionDensityBudget({ nBase: o0InitialCount, nTopo: 1, regionMeanZ: 21.5, ...zRange })],
        ['o949', computeRegionDensityBudget({ nBase: o949InitialPositions.size, nTopo: 1, regionMeanZ: 22.0, ...zRange })],
        ['oAdj', computeRegionDensityBudget({ nBase: 2, nTopo: 2, regionMeanZ: 14.0, ...zRange })],
    ]);

    const out = optimizeContactsByTraction(candidates, [o0, o949], settings, undefined, 'm', {
        regionBudgets,
        zRange,
    });
    const survivingById = new Map(out.candidates.map((c) => [c.id, c]));

    // (a) Zero grid-o949-* (and zero fill-o949-*) candidates pruned.
    const survivingO949Grid = o949GridIds.filter((id) => survivingById.has(id));
    assert.equal(
        survivingO949Grid.length,
        o949GridIds.length,
        `expected 0/${o949GridIds.length} grid-o949-* pruned by enclosing o0 3D AABB, kept ${survivingO949Grid.length}`,
    );
    for (const [id, orig] of o949InitialPositions) {
        const kept = survivingById.get(id);
        assert.ok(kept, `expected ${id} to survive`);
        assert.ok(
            Math.hypot(kept.tipPos.x - orig.x, kept.tipPos.y - orig.y, kept.tipPos.z - orig.z) < 1e-9,
            `foreign ${id} must not be repositioned by o0 CVT`,
        );
    }

    // (b1) Foreign Z=28 mm o949 seeds above o0's Z=9 mm left shelf must not starve o0 Pass-A deficit additions.
    const o0Adds = out.candidates.filter((c) => c.id.startsWith('traction-o0-'));
    assert.ok(
        o0Adds.length >= 2 && o0Adds.every((c) => Math.abs(c.tipPos.z - 9.0) < 1e-6),
        `expected >= 2 traction-o0-* deficit additions at Z=9 mm under Z=28 mm o949 overhang (got ${o0Adds.length})`,
    );

    // (b2) Foreign Z=28 mm o949 seeds flanking (10, 23) in XY must not let o0 Pass-B prune grid-o0-center at Z=9 mm.
    assert.ok(
        survivingById.has('grid-o0-center'),
        'grid-o0-center at Z=9 mm must not be pruned via 2D Voronoi false absorption by Z=28 mm o949 seeds',
    );

    // (b3 & b4) Co-surface non-owned blocker fill-oAdj-0 must neither move under o0 CVT nor lose its oAdj budget identity.
    const movedIds = new Set((out.cvtMovedCandidates ?? []).map((c) => c.id));
    assert.ok(!movedIds.has('fill-oAdj-0'), 'co-surface non-owned fill-oAdj-0 must not be marked CVT-moved by o0');
    const keptAdj0 = survivingById.get('fill-oAdj-0');
    assert.ok(keptAdj0, 'fill-oAdj-0 must survive Pass C under oAdj nMin=2 (largeRegionOwnerByCandidate not overwritten to o0)');
    assert.ok(survivingById.has('fill-oAdj-1'), 'fill-oAdj-1 must survive Pass C under oAdj nMin=2');
    assert.ok(
        Math.hypot(keptAdj0.tipPos.x - adj0Pos.x, keptAdj0.tipPos.y - adj0Pos.y, keptAdj0.tipPos.z - adj0Pos.z) < 1e-9,
        'co-surface non-owned fill-oAdj-0 tipPos must stay untouched by o0 CVT',
    );

    // Intra-region stepped Z-shelf guard inside isSafeToPruneSeed:
    // Owned seed on upper Z=13.5 mm shelf within 0.9 mm XY must not absorb Z=10.0 mm lower-shelf pixels.
    const steppedPts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 0; x <= 2.0 + 1e-9; x += 0.25) {
        for (let y = -0.75; y <= 0.75 + 1e-9; y += 0.25) {
            steppedPts.push({ x, y, z: 10.0 });
        }
    }
    for (let x = 2.25; x <= 4.0 + 1e-9; x += 0.25) {
        for (let y = -0.75; y <= 0.75 + 1e-9; y += 0.25) {
            steppedPts.push({ x, y, z: 13.5 });
        }
    }
    const steppedRegion: DetectedIsland = {
        id: 'stepped',
        source: 'overhang',
        contact: new THREE.Vector3(2, 0, 10),
        baseZ: 10.0,
        maxZ: 13.5,
        areaMm2: 6.0,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(steppedPts),
    };
    const steppedOut = optimizeContactsByTraction(
        [
            makeCandidate('fill-stepped-L', -0.4, 0, 10.0, { islandId: 'stepped', nearBase: true }),
            makeCandidate('grid-stepped-low', 1.5, 0, 10.0, { islandId: 'stepped' }),
            makeCandidate('fill-stepped-high', 2.4, 0, 13.5, { islandId: 'stepped', nearBase: true }),
            makeCandidate('fill-stepped-R', 4.0, 0, 13.5, { islandId: 'stepped', nearBase: true }),
        ],
        [steppedRegion],
        settings,
        undefined,
        'm',
    );
    assert.ok(
        steppedOut.candidates.some((c) => c.id === 'grid-stepped-low'),
        'isSafeToPruneSeed must reject Z-shelf jump |sz - altPos.z| = 3.5 mm > max(1.5, pruneReach)',
    );
});
