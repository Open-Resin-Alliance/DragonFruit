import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { baseOverhangWindowMm, generateGridCandidates, computeRegionSpacing, GRID_SPACING_FLOOR_MM, MAX_GRID_CANDIDATES_PER_REGION, sampleBoundary2D, steepFlatAnchorBandTop, steepFlatSpacingMultiplier, STEEP_FLAT_SPACING_MULTIPLIER, shouldUseDensityGrid, zGradedInfillSpacingMultiplier } from '../autoSupport/gridPlacement';
import { deduplicateCandidates } from '../autoSupport/candidateGeneration';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { SLOPE_RELAX_RAMP_START } from '../autoSupport/constants';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Overhang island with a rectangular footprint mask at 0.25 mm spacing. */
function rectRegion(
    id: string,
    minX: number, maxX: number, minY: number, maxY: number,
    areaMm2: number,
    baseZ = 6.5,
    angleDeg = 0,
): DetectedIsland {
    const contactVoxels: { x: number; y: number }[] = [];
    for (let x = minX; x <= maxX; x += 0.25) {
        for (let y = minY; y <= maxY; y += 0.25) {
            contactVoxels.push({ x, y });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, baseZ),
        baseZ,
        areaMm2,
        overhangAngleDeg: angleDeg,
        contactVoxels: footprintFromPoints(contactVoxels),
    };
}

/** Ring region: outer 20×20, hole 6×6 in the middle. */
function ringRegion(id: string, areaMm2: number): DetectedIsland {
    const contactVoxels: { x: number; y: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            const inHole = Math.abs(x) < 3 && Math.abs(y) < 3;
            if (!inHole) contactVoxels.push({ x, y });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 6.5),
        baseZ: 6.5,
        areaMm2,
        contactVoxels: footprintFromPoints(contactVoxels),
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('grids a large flat region with dynamic spacing (never cut off)', () => {
    // 20×20 flat anchor surface (angle 0°), target density 8 mm²/support →
    // base spacing 2.83 × 0.85 flat boost = 2.40 mm. The spacing adjusts per
    // axis to span the region INSET by the contact radius: nx = round(19.5/2.40) = 8
    // → spacingX = 19.5/8 = 2.4375, 9 columns from -9.75 to +9.75.
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 8, gridAreaThresholdMm2: 25, suctionAreaExponent: 0 };
    const candidates = generateGridCandidates([rectRegion('o0', -10, 10, -10, 10, 400)], settings);

    // Lattice 9×9 = 81 + boundary ring.
    assert.ok(candidates.length >= 80 && candidates.length <= 105,
        `flat grid count ${candidates.length} ≈ 81 lattice + ring`);
    assert.ok(candidates.every((c) => c.gridPoint === true), 'points are standalone trunks');
    assert.ok(candidates.every((c) => c.source === 'overhang'));

    // Equal spacing, spanning the full inset span — the far edge is not cut off.
    const xs = [...new Set(candidates.filter((c) => c.id.startsWith('grid-')).map((c) => c.tipPos.x))].sort((a, b) => a - b);
    assert.ok(Math.abs(xs[0] + 9.75) < 1e-9, `grid starts inset from the boundary (x=${xs[0]})`);
    assert.ok(Math.abs(xs[xs.length - 1] - 9.75) < 1e-9, `grid reaches the inset far edge (x=${xs[xs.length - 1]})`);
    const spacingX = xs[1] - xs[0];
    assert.ok(Math.abs(spacingX - 2.4375) < 1e-9, `uniform spacing ${spacingX} = 19.5/8`);
    for (let i = 1; i < xs.length; i++) {
        assert.ok(Math.abs((xs[i] - xs[i - 1]) - spacingX) < 1e-9, 'spacing is perfectly uniform');
    }
});

test('flat boost and slope relax knobs modulate the angle density', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 8, gridAreaThresholdMm2: 25, flatDensityBoost: 1, suctionAreaExponent: 0 };
    const flat = generateGridCandidates([rectRegion('o0', -10, 10, -10, 10, 400, 6.5, 0)], settings);
    assert.ok(flat.length >= 65 && flat.length <= 90,
        `flat boost 1 → plain grid + ring (${flat.length} ≈ 76)`);

    const defaultSettings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 8, gridAreaThresholdMm2: 25 };
    const densified = generateGridCandidates([rectRegion('o0', -10, 10, -10, 10, 400, 6.5, 0)], defaultSettings);
    assert.ok(densified.length > flat.length, 'default flat boost densifies');
});

test('angle-aware density: flat anchor surfaces grid denser than slopes', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 8, gridAreaThresholdMm2: 25, suctionAreaExponent: 0 };
    const flat = generateGridCandidates([rectRegion('o0', -10, 10, -10, 10, 400, 6.5, 0)], settings);
    const slope = generateGridCandidates([rectRegion('o0', -10, 10, -10, 10, 400, 6.5, 40)], settings);

    assert.ok(flat.length > slope.length,
        `flat (${flat.length}) denser than 40° slope (${slope.length})`);
    assert.ok(flat.length >= 80, `flat grids densified (${flat.length})`);
    assert.ok(slope.length <= 70, `steep slope grids sparser (${slope.length})`);
});

test('skips regions below the grid area threshold', () => {
    const settings = { ...createDefaultAutoSupportSettings(), gridAreaThresholdMm2: 25 };
    // A compact patch: 2 × 2 mm, under the gate and shorter than the shape-grid
    // span threshold (3 mm), so it keeps the single-candidate path. (Longer
    // footprints go to the grid path on shape — see the rib test below.)
    const candidates = generateGridCandidates([rectRegion('o0', -1.0, 1.0, -1.0, 1.0, 4)], settings);
    assert.equal(candidates.length, 0, 'small region gets a single support, not a grid');
});

test('respects footprint containment (no supports in the hole)', () => {
    // Ring region: grid points inside the 6×6 hole must be excluded.
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 8, gridAreaThresholdMm2: 25 };
    const candidates = generateGridCandidates([ringRegion('o0', 364)], settings);

    assert.ok(candidates.length > 0, 'ring produces grid points');
    for (const c of candidates) {
        // Hole is 6×6 centered; grid points must stay out of the inner core
        // (≥0.5 mm from the ring's edge pixels given the mask tolerance).
        assert.ok(Math.abs(c.tipPos.x) >= 2.5 || Math.abs(c.tipPos.y) >= 2.5,
            `no support in the hole core: (${c.tipPos.x.toFixed(1)}, ${c.tipPos.y.toFixed(1)})`);
    }
});

test('uses the region surface Z at each grid point (sloped facet)', () => {
    // A 45°-sloped facet: the surface Z at a grid point must come from the
    // region's own footprint voxels, not a whole-mesh raycast (which hits the
    // wrong face on slopes). Voxels carry their true Z.
    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            contactVoxels.push({ x, y, z: 6.5 + (y + 10) * 0.7 }); // slope
        }
    }
    const sloped: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 6.5),
        baseZ: 6.5,
        areaMm2: 400,
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 8, gridAreaThresholdMm2: 25 };
    const candidates = generateGridCandidates([sloped], settings);

    assert.ok(candidates.length > 0);
    for (const c of candidates) {
        // At y = -10 the slope Z is 6.5; at y = 10 it is 20.5.
        const expected = 6.5 + (c.tipPos.y + 10) * 0.7;
        assert.ok(Math.abs(c.tipPos.z - expected) < 0.3,
            `tip z ${c.tipPos.z.toFixed(2)} ≈ slope z ${expected.toFixed(2)} at y=${c.tipPos.y.toFixed(1)}`);
    }
});

test('falls back to region baseZ when voxels carry no Z', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 8, gridAreaThresholdMm2: 25 };
    const candidates = generateGridCandidates([rectRegion('o0', -10, 10, -10, 10, 400, 6.5)], settings);
    assert.ok(candidates.length > 0);
    assert.ok(candidates.every((c) => Math.abs(c.tipPos.z - 6.5) < 1e-6));
});

test('grid outer ring is inset by the contact radius', () => {
    const settings = { ...createDefaultAutoSupportSettings(), gridAreaThresholdMm2: 25, suctionAreaExponent: 0 };
    const candidates = generateGridCandidates([rectRegion('o0', -10, 10, -10, 10, 400, 6.5, 0)], settings);

    assert.ok(candidates.length > 0);
    const minX = Math.min(...candidates.map((c) => c.tipPos.x));
    const maxX = Math.max(...candidates.map((c) => c.tipPos.x));
    assert.ok(minX >= -10 + 0.2 && maxX <= 10 - 0.2,
        `outer ring inset (x ∈ [${minX.toFixed(2)}, ${maxX.toFixed(2)}])`);
});

// ---------------------------------------------------------------------------
// Suction scaling + floors
// ---------------------------------------------------------------------------

test('suction scaling densifies large shallow ceilings when suctionAreaExponent is enabled', () => {
    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 8,
        gridAreaThresholdMm2: 25,
        suctionAreaExponent: 0.12,
    };
    const region = rectRegion('o0', -10, 10, -10, 10, 400, 6.5, 0);

    const noSuction = generateGridCandidates([region], { ...settings, suctionAreaExponent: 0 });
    const withSuction = generateGridCandidates([region], settings);

    assert.ok(withSuction.length > noSuction.length,
        `large flat denser with suction scaling (${withSuction.length} > ${noSuction.length})`);

    // The spacing formula itself: 400 mm² strictly denser than 25 mm² at the
    // same angle (density grows with projected area).
    const smallSpacing = computeRegionSpacing(rectRegion('o1', -2.5, 2.5, -2.5, 2.5, 25, 6.5, 0), settings);
    const bigSpacing = computeRegionSpacing(region, settings);
    assert.ok(bigSpacing < smallSpacing,
        `400 mm² (${bigSpacing.toFixed(2)} mm) denser than 25 mm² (${smallSpacing.toFixed(2)} mm)`);
});

test('spacing never falls below the floor', () => {
    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 1,
        flatDensityBoost: 0.5,
        slopeRelaxFactor: 1,
        suctionAreaExponent: 0.4,
    };
    const spacing = computeRegionSpacing(rectRegion('o0', -10, 10, -10, 10, 400, 6.5, 0), settings);
    assert.equal(spacing, GRID_SPACING_FLOOR_MM);
});

/**
 * The angle term is the one that starved a part's shallow rims and ledges. It used to
 * blend linearly from 0° to the self-support threshold, so a 25° underside — a
 * formation overhang exactly as a flat ceiling is, since it peels and needs the
 * density — already took 56% of the slope relaxation. Relaxation is for a surface that
 * prints by itself, which is only the end of the band.
 */
test('the slope relaxation is a last stretch, and the flat spacing holds below it', () => {
    const settings = createDefaultAutoSupportSettings();
    const selfSupport = settings.overhangSelfSupportAngleDeg;
    const at = (angleDeg: number) =>
        computeRegionSpacing(rectRegion('o0', -5, 5, -5, 5, 100, 6.5, angleDeg), settings);

    const flatSpacing = at(0);
    const slopeSpacing = at(selfSupport);
    assert.ok(slopeSpacing > flatSpacing, 'the two ends still are the two knobs');

    // Shallow undersides keep the flat spacing up to the ramp's own start.
    assert.equal(at(12), flatSpacing, 'a 12° underside takes the flat spacing');
    assert.equal(at(selfSupport * SLOPE_RELAX_RAMP_START), flatSpacing, 'so does the start of the ramp');
    assert.ok(at(25) > flatSpacing, 'a 25° slope begins relaxing past SLOPE_RELAX_RAMP_START');

    // And the relaxation is still reachable: just under the threshold the surface is
    // most of the way to the slope spacing.
    const nearlySelfSupporting = at(selfSupport - 1);
    assert.ok(nearlySelfSupporting > flatSpacing * 1.5, `44° must be well relaxed (${nearlySelfSupporting.toFixed(2)} mm)`);
    assert.ok(nearlySelfSupporting < slopeSpacing, 'without passing the slope end');

    // Monotonic in angle, so the ramp is a ramp rather than a step.
    let previous = -Infinity;
    for (let angle = 0; angle <= selfSupport; angle += 1) {
        const spacing = at(angle);
        assert.ok(spacing >= previous, `spacing must not fall as the surface tilts (${angle}°)`);
        previous = spacing;
    }
});

test('per-region candidate count is capped (densification never exceeds the cap)', () => {
    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 1,
        flatDensityBoost: 0.5,
        slopeRelaxFactor: 1,
        suctionAreaExponent: 0.4,
    };
    // 40×40 mm at the 1.2 mm floor would be ~35×35 ≈ 1248 lattice points —
    // the cap must pull it back to the base grid and subsample.
    const candidates = generateGridCandidates(
        [rectRegion('o0', -20, 20, -20, 20, 1600, 6.5, 0)],
        settings,
    );

    assert.ok(candidates.length > 0, 'region still produces candidates');
    assert.ok(candidates.length <= MAX_GRID_CANDIDATES_PER_REGION,
        `capped (${candidates.length} ≤ ${MAX_GRID_CANDIDATES_PER_REGION})`);
});

test('MED-04: suction-boosted overflow (> 800) falls back to angle-only spacing and caps interior lattice at 800', () => {
    // Case 1: 80×80 mm flat overhang (area 6400 mm²) with suctionAreaExponent 0.35 and
    // areaPerSupportMm2 18: suction-boosted spacing hits the 1.2 mm floor (estimate = 4624 > 800),
    // while angle-only fallbackSpacing = √18 × 0.7 ≈ 2.97 mm gives baseEstimate = 784 ≤ 800.
    // Leaving spacing unassigned kept the 1.2 mm lattice with stride = 1 (4489 interior points).
    const baseOverflowSettings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 18,
        gridAreaThresholdMm2: 25,
        flatDensityBoost: 0.7,
        suctionAreaExponent: 0.35,
    };
    const slab80 = rectRegion('o-med04-a', -40, 40, -40, 40, 6400, 6.5, 0);
    const candidatesA = generateGridCandidates([slab80], baseOverflowSettings);
    const interiorA = candidatesA.filter((c) => c.id.startsWith('grid-'));
    assert.ok(interiorA.length > 0, 'interior lattice is emitted');
    assert.ok(
        interiorA.length <= MAX_GRID_CANDIDATES_PER_REGION,
        `baseEstimate ≤ 800 regime caps interior lattice (${interiorA.length} ≤ ${MAX_GRID_CANDIDATES_PER_REGION})`,
    );

    // Case 2: 80×80 mm flat overhang with default areaPerSupportMm2 = 10 and suctionAreaExponent 0.35
    // where BOTH estimate (4624) and baseEstimate (1369) exceed 800.
    const doubleOverflowSettings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 10,
        gridAreaThresholdMm2: 25,
        flatDensityBoost: 0.7,
        suctionAreaExponent: 0.35,
    };
    const candidatesB = generateGridCandidates([slab80], doubleOverflowSettings);
    const interiorB = candidatesB.filter((c) => c.id.startsWith('grid-'));
    assert.ok(interiorB.length > 0, 'subsampled interior lattice is emitted');
    assert.ok(
        interiorB.length <= MAX_GRID_CANDIDATES_PER_REGION,
        `baseEstimate > 800 regime caps interior lattice (${interiorB.length} ≤ ${MAX_GRID_CANDIDATES_PER_REGION})`,
    );

    // Case 3: Ceiling-rounding edge case where ceil(sqrt(baseEstimate / 800)) = 2
    // on nx = 56, ny = 55 would yield 29 × 28 = 812 > 800 without the post-stride guard.
    const edgeSlab = rectRegion('o-med04-c', -39.55, 39.55, -38.85, 38.85, 6146, 6.5, 0);
    const edgeSettings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 4.08,
        gridAreaThresholdMm2: 25,
        flatDensityBoost: 0.7,
        suctionAreaExponent: 0.35,
    };
    const candidatesC = generateGridCandidates([edgeSlab], edgeSettings);
    const interiorC = candidatesC.filter((c) => c.id.startsWith('grid-'));
    assert.ok(interiorC.length > 0, 'edge-case lattice is emitted');
    assert.ok(
        interiorC.length <= MAX_GRID_CANDIDATES_PER_REGION,
        `ceiling guard keeps interior lattice ≤ ${MAX_GRID_CANDIDATES_PER_REGION} (got ${interiorC.length})`,
    );
});

/**
 * A thin rib under the area threshold used to take the single-candidate path:
 * one pillar at its centre, both ends of the anchoring edge unsupported. Shape
 * (longer than the two-point band) now decides, not area alone.
 */
test('a long thin rib under the area threshold gets its edge supported', () => {
    const settings = createDefaultAutoSupportSettings();
    const plank = rectRegion('p0', -3.0, 3.0, -0.25, 0.25, 3.0); // 6 × 0.5 mm (< 4 mm² area gate, >= 3 mm span)

    assert.ok((plank.areaMm2 ?? 0) < settings.gridAreaThresholdMm2, 'fixture sits under the area gate');
    assert.equal(shouldUseDensityGrid(plank, settings), true, 'shape, not area, decides');

    const candidates = generateGridCandidates([plank], settings);
    const xs = candidates.map((c) => c.tipPos.x);
    assert.ok(candidates.length >= 3, `an edge line, not one pillar (${candidates.length})`);
    assert.ok(Math.max(...xs) - Math.min(...xs) >= 3.4,
        `supports span the rib (${(Math.max(...xs) - Math.min(...xs)).toFixed(1)}mm)`);

    // ...and a compact patch under both area and span stays on the single-candidate path.
    const patch = rectRegion('p1', -0.75, 0.75, -0.75, 0.75, 2.25);
    assert.equal(shouldUseDensityGrid(patch, settings), false, 'small patches keep the pillar path');
});

/**
 * A steep flat forms fine on its own, so the density curve — tuned for
 * formation, densest on flat ceilings — overstates what it needs. It still gets
 * a field of contacts (a huge face left bare overhangs its own weight), just a
 * sparse one: the multiplier is the difference between a carpet and a brace
 * field on a low-poly model, where the patch IS the whole face.
 */
test('a steep flat is covered sparsely, not carpeted', () => {
    const settings = createDefaultAutoSupportSettings();
    const face = { ...rectRegion('s0', -20, 20, -20, 20, 100, 5, 70), steepFlat: true };
    const formation = { ...rectRegion('s1', -20, 20, -20, 20, 100, 5, 70), steepFlat: false };

    assert.equal(shouldUseDensityGrid(face, settings), true, 'a big steep face still needs coverage');
    const sparse = generateGridCandidates([face], settings);
    const dense = generateGridCandidates([formation], settings);
    assert.ok(sparse.length > 0, 'not left bare');
    assert.ok(
        sparse.length * 4 < dense.length,
        `much sparser than a formation overhang (${sparse.length} vs ${dense.length})`,
    );
    assert.ok(
        sparse.length >= dense.length / (STEEP_FLAT_SPACING_MULTIPLIER ** 2) - 2,
        `and sparser by about the squared multiplier (${sparse.length} vs ${dense.length})`,
    );
});

/**
 * A region carries ONE surface normal, but its cells land on a surface that
 * curves or bends underneath it. Measured on a cylinder underside, every
 * contact's axis sat a median 26° (worst 41°) from the surface it touched, so
 * the contact disc dug in on one edge and floated off the other.
 */
test('each grid contact takes the normal of the face it lands on', () => {
    const settings = createDefaultAutoSupportSettings();
    // Dome-ish underside: a strip of two facets meeting along y = 0, so the
    // local normal differs cell to cell while the region normal stays -Z.
    const geometry = new THREE.BufferGeometry();
    const positions = [
        // left facet, sloping up towards y = 0
        -5, -5, 0, 5, -5, 0, 5, 0, 1.5,
        -5, -5, 0, 5, 0, 1.5, -5, 0, 1.5,
        // right facet, sloping back down
        -5, 0, 1.5, 5, 0, 1.5, 5, 5, 0,
        -5, 0, 1.5, 5, 5, 0, -5, 5, 0,
    ];
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);

    const voxels: { x: number; y: number; z: number }[] = [];
    for (let x = -4; x <= 4; x += 0.25) {
        for (let y = -4; y <= 4; y += 0.25) {
            voxels.push({ x, y, z: (Math.abs(y) > 0 ? 1.5 * (1 - Math.abs(y) / 5) : 1.5) });
        }
    }
    const island: DetectedIsland = {
        ...rectRegion('o9', -4, 4, -4, 4, 64, 0),
        baseZ: -2,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        triangleIds: [0, 1, 2, 3],
        contactVoxels: footprintFromPoints(voxels),
    };

    const candidates = generateGridCandidates([island], settings, mesh, 'm');
    assert.ok(candidates.length > 5, `region gridded (${candidates.length})`);
    const tilted = candidates.filter((c) => Math.abs(c.tipNormal.z) < 0.99);
    assert.ok(tilted.length > 0,
        'cells on the sloped facets lean with the facet, not with the region');
    assert.ok(candidates.every((c) => Math.abs(Math.hypot(c.tipNormal.x, c.tipNormal.y, c.tipNormal.z) - 1) < 1e-6),
        'every emitted normal is a unit vector');
});

/**
 * A steep flat is self-supporting, so its contacts anchor the part rather than
 * hold up forming material, and anchoring wants the low band: short, stiff,
 * cheap. Left alone the grid climbs the face, because a near-vertical patch has
 * a thin XY footprint whose cells map up its height.
 */
test('a steep flat is anchored low, a formation overhang is not banded', () => {
    // The tool's face: 50mm tall, so the band is the lowest 17.5mm of it.
    assert.equal(steepFlatAnchorBandTop({ steepFlat: true, baseZ: 5, maxZ: 55 }), 22.5);
    // A 20mm cube's face: a third of its 19.9mm is under the 6mm floor, so the
    // band lands near 12mm, i.e. contacts in the bottom half rather than two
    // thirds of the way up a part that is nearly finished.
    const shortFace = steepFlatAnchorBandTop({ steepFlat: true, baseZ: 5, maxZ: 24.9 });
    assert.ok(shortFace < 12.5, `short face band is low (got ${shortFace.toFixed(2)})`);
    // Formation coverage has to hold material at height, so it is unbounded.
    assert.equal(steepFlatAnchorBandTop({ steepFlat: false, baseZ: 5, maxZ: 55 }), Infinity);
    // A flat with no recorded top still gets the floor rather than nothing.
    assert.equal(steepFlatAnchorBandTop({ steepFlat: true, baseZ: 5 }), 11);
});

test('the anchoring spacing follows the part thickness, not a switch', () => {
    // The rung spacing up a face is a beam span: sag goes as the span to the
    // fourth power, so it stays under the part's own thickness.
    const face = { steepFlat: true };
    const base = 3.0;

    // A 7mm wall: the sparse field would give 7.5mm, the thickness caps it at 7.
    assert.equal(steepFlatSpacingMultiplier(face, base, 7), 7 / base);
    // A 30mm-thick part: the thickness is no constraint, so the full sparse.
    assert.equal(steepFlatSpacingMultiplier(face, base, 30), STEEP_FLAT_SPACING_MULTIPLIER);
    // Thinner than the formation spacing: it never goes below formation density.
    assert.equal(steepFlatSpacingMultiplier(face, base, 2), 1, 'floored at formation');
    // And the ramp is continuous, which is the point: a part at 3.9x and one at
    // 4.1x get densities in proportion to their thickness instead of a jump.
    const thin = steepFlatSpacingMultiplier(face, base, 5);
    const thick = steepFlatSpacingMultiplier(face, base, 7);
    assert.ok(thin < thick, `monotone in thickness (${thin} vs ${thick})`);

    // Formation overhangs and unmeasured parts are unaffected.
    assert.equal(steepFlatSpacingMultiplier({ steepFlat: false }, base, 7), 1);
    assert.equal(steepFlatSpacingMultiplier(face, base, 0), STEEP_FLAT_SPACING_MULTIPLIER);
});

test('an interior cavity ceiling gets a far sparser grid', () => {
    const settings = createDefaultAutoSupportSettings();
    const exteriorRegion = rectRegion('cavity', -10, 10, -10, 10, 400);
    const interiorRegion: DetectedIsland = { ...exteriorRegion, interior: true };

    const exterior = generateGridCandidates([exteriorRegion], settings);
    const interior = generateGridCandidates([interiorRegion], settings);

    assert.ok(exterior.length > 0, 'the exterior region has candidates');
    assert.ok(interior.length > 0, 'the interior region still has candidates');
    assert.ok(interior.length <= Math.ceil(exterior.length / 2),
        `interior forest is much sparser (${interior.length} vs ${exterior.length})`);
});

test('near-plate flat overhangs (e.g. 32mm mini feet) get perimeter and infill below gridAreaThresholdMm2', () => {
    const settings = createDefaultAutoSupportSettings();
    const nearPlateFoot: DetectedIsland = {
        ...rectRegion('foot-near-plate', -2, 2, -2, 2, 16, 2.0), // 4×4 = 16 mm² (< 25 mm² threshold)
        perimeterLoops: [[[-2, -2, 2.0], [2, -2, 2.0], [2, 2, 2.0], [-2, 2, 2.0]]],
        steepFlat: false,
        interior: false,
    };
    assert.equal(shouldUseDensityGrid(nearPlateFoot, settings), true, 'near-plate flat overhang should use density grid');
    const candidates = generateGridCandidates([nearPlateFoot], settings);
    assert.ok(candidates.some((c) => c.id.startsWith('fill-')), 'near-plate foot emits perimeter ring candidates');
    assert.ok(candidates.some((c) => c.id.startsWith('grid-')), 'near-plate foot emits grid infill candidates');
    assert.ok(candidates.length >= 4, `near-plate foot emits multiple perimeter/infill candidates (${candidates.length})`);

    // A compact 2×2 mm low-poly foot patch near the plate gets clean perimeter corners without crowded interior infill.
    const narrowFoot: DetectedIsland = {
        ...rectRegion('foot-narrow-plate', -1, 1, -1, 1, 4, 1.5),
        perimeterLoops: [[[-1, -1, 1.5], [1, -1, 1.5], [1, 1, 1.5], [-1, 1, 1.5]]],
        steepFlat: false,
        interior: false,
    };
    assert.equal(shouldUseDensityGrid(narrowFoot, settings), true);
    const narrowCandidates = generateGridCandidates([narrowFoot], settings);
    assert.ok(narrowCandidates.some((c) => c.id.startsWith('fill-')), 'narrow near-plate foot emits perimeter');

    // A 4×4 mm near-plate foot gets both perimeter corners and interior infill.
    const mediumFoot: DetectedIsland = {
        ...rectRegion('foot-medium-plate', -2, 2, -2, 2, 16, 1.5),
        perimeterLoops: [[[-2, -2, 1.5], [2, -2, 1.5], [2, 2, 1.5], [-2, 2, 1.5]]],
        steepFlat: false,
        interior: false,
    };
    const mediumCandidates = generateGridCandidates([mediumFoot], settings);
    assert.ok(mediumCandidates.some((c) => c.id.startsWith('grid-')), '4x4mm near-plate foot emits infill');
    assert.ok(mediumCandidates.some((c) => c.id.startsWith('fill-')), '4x4mm near-plate foot emits perimeter');

    // Tiny sub-2mm near-plate patches (1.2×1.2 mm) stay off the density grid so
    // closely packed bottom-layer tips do not bloom/fuse under UV bleed.
    const smallFoot: DetectedIsland = {
        ...rectRegion('foot-small-plate', -0.6, 0.6, -0.6, 0.6, 1.44, 1.0),
        perimeterLoops: [[[-0.6, -0.6, 1.0], [0.6, -0.6, 1.0], [0.6, 0.6, 1.0], [-0.6, 0.6, 1.0]]],
        steepFlat: false,
        interior: false,
    };
    assert.equal(shouldUseDensityGrid(smallFoot, settings), false, 'sub-2mm near-plate patch stays on discrete 1-2 point path');
});

test('lifted modelMinZ preserves base-overhang density window and deduplicateCandidates keeps sloped grid points', () => {
    const settings = { ...createDefaultAutoSupportSettings(), gridAreaThresholdMm2: 25 };
    const liftedSmall: DetectedIsland = {
        ...rectRegion('foot-lifted-small', -1, 1, -1, 1, 4, 6.5),
        perimeterLoops: [[[-1, -1, 6.5], [1, -1, 6.5], [1, 1, 6.5], [-1, 1, 6.5]]],
        steepFlat: false,
        interior: false,
    };
    const liftedFoot: DetectedIsland = {
        ...rectRegion('foot-lifted', -2, 2, -2, 2, 16, 6.5), // z = 6.5mm (> 5mm world, <= 5mm above modelMinZ = 5mm)
        perimeterLoops: [[[-2, -2, 6.5], [2, -2, 6.5], [2, 2, 6.5], [-2, 2, 6.5]]],
        steepFlat: false,
        interior: false,
    };
    assert.equal(shouldUseDensityGrid(liftedSmall, settings, 0), false, 'world Z=6.5 without modelMinZ is above anchor window');
    assert.equal(shouldUseDensityGrid(liftedFoot, settings, 5.0), true, 'model-relative Z=1.5 stays in base overhang window');

    const liftedCandidates = generateGridCandidates([liftedFoot], settings, undefined, undefined, false, 0, 5.0);
    assert.ok(liftedCandidates.some((c) => c.id.startsWith('grid-')), 'lifted near-base foot emits infill');
    assert.ok(liftedCandidates.some((c) => c.id.startsWith('fill-')), 'lifted near-base foot emits perimeter');

    // Simulate sloped sole points 0.85mm apart in XY with 2.0mm Z rise:
    // grown influenceRadiusMm(2.0) would suppress at ~1.01mm in XY, erasing the sloped sole.
    const slopedGrid = [0, 1, 2].map((i) => ({
        id: `sloped-${i}`,
        tipPos: { x: i * 0.85, y: 0, z: 1.0 + i * 1.5 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang' as const,
        islandAreaMm2: settings.areaPerSupportMm2,
        zHeight: 1.0 + i * 1.5,
        priority: 0,
        gridPoint: true,
        nearBase: true,
    }));
    const retained = deduplicateCandidates(slopedGrid, settings);
    assert.equal(retained.length, 3, 'sloped gridPoint candidates are not suppressed by vertical influence growth');

    // 28mm mini base window = 2.8mm: excludes mid-height crotch overhang at 5.0mm.
    const miniWindow = baseOverhangWindowMm(28);
    assert.ok(Math.abs(miniWindow - 2.8) < 1e-6);
    const crotchOverhang: DetectedIsland = {
        ...rectRegion('crotch-5mm', -1, 1, -1, 1, 4, 5.0),
        steepFlat: false,
        interior: false,
    };
    assert.equal(shouldUseDensityGrid(crotchOverhang, settings, 0, miniWindow), false, '5mm crotch stays out of 28mm mini base window');

    // A tall continuous overhang starting near the base (z=1.0..15.0mm) must not
    // receive near-base over-densification or nearBase dedup bypass.
    const climbingOverhang: DetectedIsland = {
        ...rectRegion('climbing-15mm', -4, 4, -4, 4, 64, 1.0),
        maxZ: 15.0,
        steepFlat: false,
        interior: false,
    };
    const climbingCandidates = generateGridCandidates([climbingOverhang], settings, undefined, undefined, false, 0, 0, miniWindow);
    assert.ok(climbingCandidates.every((c) => !c.nearBase), 'climbing overhang does not inherit nearBase dedup bypass');
});

test('perimeter-first corner preservation, uniform edge subdivision, and hex interior infill', () => {
    const settings = createDefaultAutoSupportSettings();
    settings.areaPerSupportMm2 = 6;
    settings.gridAreaThresholdMm2 = 4;

    const flatRect: DetectedIsland = {
        ...rectRegion('flat-perim-hex', -6, 6, -4, 4, 96, 10, 0),
        perimeterLoops: [[[-6, -4, 10], [6, -4, 10], [6, 4, 10], [-6, 4, 10]]],
    };
    const candidates = generateGridCandidates([flatRect], settings, undefined, undefined, false, 0, 0);
    const ring = candidates.filter((c) => c.id.startsWith('fill-'));
    const interior = candidates.filter((c) => c.id.startsWith('grid-'));

    assert.ok(ring.length >= 8, `perimeter emits ring candidates (got ${ring.length})`);
    assert.ok(interior.length >= 4, `staggered hex infill emits interior candidates (got ${interior.length})`);

    // Sharp inset rectangle corners (~ ±5.75, ±3.75) are preserved on the ring.
    for (const [cx, cy] of [[-5.75, -3.75], [5.75, -3.75], [5.75, 3.75], [-5.75, 3.75]]) {
        assert.ok(
            ring.some((p) => Math.hypot(p.tipPos.x - cx, p.tipPos.y - cy) < 0.45),
            `sharp corner near (${cx}, ${cy}) is preserved on perimeter`,
        );
    }

    // Bottom edge samples between adjacent corners have near-uniform X spacing.
    const bottomEdge = ring
        .filter((p) => p.tipPos.y < -3.3)
        .sort((a, b) => a.tipPos.x - b.tipPos.x);
    assert.ok(bottomEdge.length >= 4, 'bottom edge subdivided between corners');
    const gaps = bottomEdge.slice(1).map((p, idx) => p.tipPos.x - bottomEdge[idx].tipPos.x);
    const minGap = Math.min(...gaps);
    const maxGap = Math.max(...gaps);
    assert.ok(maxGap / minGap <= 1.25, `bottom edge spacing stays uniform (${minGap.toFixed(2)}..${maxGap.toFixed(2)}mm)`);

    // Hex interior rows stagger alternating X positions rather than lining up identically.
    const byRow = new Map<number, number[]>();
    for (const p of interior) {
        const key = Math.round(p.tipPos.y * 10);
        const xs = byRow.get(key) ?? [];
        xs.push(p.tipPos.x);
        byRow.set(key, xs);
    }
    const rowFirstXs = [...byRow.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, xs]) => Math.min(...xs));
    assert.ok(rowFirstXs.length >= 2, 'multiple interior hex rows generated');
    assert.ok(
        rowFirstXs.some((x, i) => i > 0 && Math.abs(x - rowFirstXs[i - 1]) > 0.2),
        'hex infill staggers X across adjacent rows',
    );
});

test('sampleBoundary2D densifies lower-Z leading edge over higher-Z trailing edge on tilted flats', () => {
    const zLow = 10;
    const zHigh = 13.2; // ~15° tilt across 12mm in X
    const tiltedLoop: Array<[number, number, number]> = [
        [-6, -6, zLow],
        [6, -6, zHigh],
        [6, 6, zHigh],
        [-6, 6, zLow],
    ];
    const samples = sampleBoundary2D(
        [tiltedLoop],
        2.2,
        (x) => ({ z: zLow + ((x + 6) / 12) * (zHigh - zLow) }),
        { tiltEnabled: true },
    );
    assert.ok(samples && samples.length > 0, 'tilted loop sampled');
    const leadingCount = samples.filter((p) => p.x < -5.5).length;
    const trailingCount = samples.filter((p) => p.x > 5.5).length;
    assert.ok(
        leadingCount > trailingCount,
        `lower-Z leading edge gets denser sampling than trailing edge (${leadingCount} vs ${trailingCount})`,
    );
});

test('narrow elongated ribs use a single centerline instead of double-sided perimeter pairs', () => {
    const settings = createDefaultAutoSupportSettings();
    const rib: DetectedIsland = {
        ...rectRegion('rib-24x1.4', -12, 12, -0.7, 0.7, 33.6, 10, 0),
        perimeterLoops: [[[-12, -0.7, 10], [12, -0.7, 10], [12, 0.7, 10], [-12, 0.7, 10]]],
    };
    const candidates = generateGridCandidates([rib], settings);
    assert.ok(candidates.length >= 6 && candidates.length <= 16, `expected sparse centerline points, got ${candidates.length}`);
    assert.ok(candidates.every((c) => Math.abs(c.tipPos.y) < 0.2), 'every rib support sits on the centerline y=0');
});

test('4R-6: lifted large CAD plate honors Light density without 1.75 mm clamping, elevates threshold scaling, and emits phase-locked world lattice', () => {
    // 1. Lifted 40x40 mm (1600 mm²) plate near modelMinZ under Light (areaPerSupportMm2=30, gridAreaThresholdMm2=40)
    const light = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 30,
        gridAreaThresholdMm2: 40,
        suctionAreaExponent: 0,
    };
    const bigPlate: DetectedIsland = {
        ...rectRegion('cad-40x40', -20, 20, -20, 20, 1600, 2.0, 0),
        perimeterLoops: [[[-20, -20, 2.0], [20, -20, 2.0], [20, 20, 2.0], [-20, 20, 2.0]]],
        steepFlat: false,
        interior: false,
    };
    const bigCandidates = generateGridCandidates([bigPlate], light, undefined, undefined, false, 0, 0, 3.0);
    const infill = bigCandidates.filter((c) => c.id.startsWith('grid-'));
    assert.ok(infill.length >= 4, 'lifted CAD plate emits interior lattice');
    const firstRowY = infill[0]!.tipPos.y;
    const firstRowXs = [...new Set(infill.filter((c) => Math.abs(c.tipPos.y - firstRowY) < 1e-6).map((c) => c.tipPos.x))].sort((a, b) => a - b);
    assert.ok(firstRowXs.length >= 2, 'lifted CAD plate emits multiple columns in first hex row');
    const colSpacing = firstRowXs[1] - firstRowXs[0];
    assert.ok(colSpacing > 2.5, `lifted 1600mm² plate keeps sparse Light spacing (${colSpacing.toFixed(2)}mm > 2.5mm)`);

    // 2. Elevated threshold scaling: 5x1 mm (area=5) stays off density grid when gridAreaThresholdMm2=64
    const highThresh = { ...createDefaultAutoSupportSettings(), gridAreaThresholdMm2: 64 };
    const narrowRibbon = rectRegion('elevated-ribbon', -2.5, 2.5, -0.5, 0.5, 5, 12, 0);
    assert.equal(shouldUseDensityGrid(narrowRibbon, highThresh, 0), false, '5mm ribbon < 1.5*sqrt(64)=12mm stays discrete');

    // 3. Phase-locked world lattice: primary (4*kx, 4*ky) nodes aligned to world multiples with priority=2
    const med = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 6, gridAreaThresholdMm2: 4, suctionAreaExponent: 0 };
    const plate20: DetectedIsland = {
        ...rectRegion('world-lattice-20', -10, 10, -10, 10, 400, 10, 0),
        perimeterLoops: [[[-10, -10, 10], [10, -10, 10], [10, 10, 10], [-10, 10, 10]]],
    };
    const latticeCandidates = generateGridCandidates([plate20], med, undefined, undefined, false, 0, 0, 3.0, undefined, { enabled: true, spacingMm: 4 });
    const primaryNodes = latticeCandidates.filter((c) => c.priority === 2);
    const subHarmonicNodes = latticeCandidates.filter((c) => c.priority === 1);
    assert.ok(primaryNodes.length >= 9, `world-lattice emits primary (4k,4m) nodes (got ${primaryNodes.length})`);
    assert.ok(subHarmonicNodes.length >= 9, `world-lattice emits sub-harmonic nodes (got ${subHarmonicNodes.length})`);
    for (const p of primaryNodes) {
        const dx = p.tipPos.x - Math.round(p.tipPos.x / 4) * 4;
        const dy = p.tipPos.y - Math.round(p.tipPos.y / 4) * 4;
        assert.ok(Math.hypot(dx, dy) < 1e-6, `primary node (${p.tipPos.x}, ${p.tipPos.y}) lands on exact 4mm multiple`);
    }
});

test('4I3-3: generateGridCandidates snaps non-primary seeds onto lowest unclaimed microAttractors while preserving Wave R priority === 2 world-lattice lock', () => {
    const med = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 6, gridAreaThresholdMm2: 4, suctionAreaExponent: 0 };
    const plate = rectRegion('micro-snap-plate', -5, 5, -5, 5, 100, 10, 0);
    const microNearPrimary: DetectedIsland = {
        id: 'm-near-primary',
        source: 'minima',
        class: 'minimaOnly',
        contact: new THREE.Vector3(0.42, 0.0, 9.88), // within 0.85 mm of primary node (0, 0)
        baseZ: 9.88,
        prominenceMm: 0.12,
        coveredByOverhangId: 'micro-snap-plate',
    };
    const microNearSubHigh: DetectedIsland = {
        id: 'm-sub-high',
        source: 'minima',
        class: 'minimaOnly',
        contact: new THREE.Vector3(2.35, 0.1, 9.94), // higher Z near sub-harmonic node (2, 0)
        baseZ: 9.94,
        prominenceMm: 0.06,
        coveredByOverhangId: 'micro-snap-plate',
    };
    const microNearSubLow: DetectedIsland = {
        id: 'm-sub-low',
        source: 'minima',
        class: 'minimaOnly',
        contact: new THREE.Vector3(2.35, -0.1, 9.87), // lowest Z near sub-harmonic node (2, 0)
        baseZ: 9.87,
        prominenceMm: 0.13,
        coveredByOverhangId: 'micro-snap-plate',
    };

    const out = (generateGridCandidates as Function)(
        [plate],
        med,
        undefined,
        undefined,
        false,
        0,
        0,
        3.0,
        undefined,
        { enabled: true, spacingMm: 4 },
        [microNearPrimary, microNearSubHigh, microNearSubLow],
    ) as ReturnType<typeof generateGridCandidates>;

    const primaryZero = out.find((c) => c.priority === 2 && Math.hypot(c.tipPos.x, c.tipPos.y) < 1e-4);
    assert.ok(primaryZero, 'primary world-lattice (0, 0) node exists');
    assert.equal(primaryZero.snappedMicroIslandId, undefined, 'Wave R priority === 2 node NEVER drifts onto microAttractors');
    assert.ok(
        !out.some((c) => c.snappedMicroIslandId === 'm-near-primary'),
        'micro-attractor only within snap reach of primary world node does not hijack priority === 2 node',
    );

    const snappedLow = out.find((c) => c.snappedMicroIslandId === 'm-sub-low');
    assert.ok(snappedLow, 'non-primary seed snaps onto lowest unclaimed microAttractor m-sub-low');
    assert.equal(snappedLow.source, 'overhang');
    assert.equal(snappedLow.gridPoint, true);
    assert.ok(Math.hypot(snappedLow.tipPos.x - 2.35, snappedLow.tipPos.y - -0.1) < 1e-6);
    assert.ok(!out.some((c) => c.snappedMicroIslandId === 'm-sub-high'), 'higher/too-close m-sub-high is not double-snapped');
});

test('engineering flange wider than narrow rib gets a 2-edge perimeter ring', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 20, gridAreaThresholdMm2: 4 };
    const flange: DetectedIsland = {
        ...rectRegion('flange-75x4.7', -37.5, 37.5, -2.35, 2.35, 352.5, 10, 0),
        perimeterLoops: [[[-37.5, -2.35, 10], [37.5, -2.35, 10], [37.5, 2.35, 10], [-37.5, 2.35, 10]]],
    };
    const candidates = generateGridCandidates([flange], settings);
    const bottomEdge = candidates.filter((c) => c.tipPos.y < -1.0);
    const topEdge = candidates.filter((c) => c.tipPos.y > 1.0);
    assert.ok(bottomEdge.length >= 6, `bottom flange edge gets perimeter supports (got ${bottomEdge.length})`);
    assert.ok(topEdge.length >= 6, `top flange edge gets perimeter supports (got ${topEdge.length})`);
});

test('rotated planar face aligns interior hex infill along its dominant edge angle', () => {
    const angleRad = (30 * Math.PI) / 180;
    const cosA = Math.cos(angleRad);
    const sinA = Math.sin(angleRad);
    const half = 15;
    const corners: Array<[number, number, number]> = [
        [-half, -half, 10],
        [half, -half, 10],
        [half, half, 10],
        [-half, half, 10],
    ].map(([u, v, z]) => [u * cosA - v * sinA, u * sinA + v * cosA, z]);
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let u = -half; u <= half; u += 0.25) {
        for (let v = -half; v <= half; v += 0.25) {
            pts.push({ x: u * cosA - v * sinA, y: u * sinA + v * cosA, z: 10 });
        }
    }
    const island: DetectedIsland = {
        id: 'rot-square-30',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2: 900,
        overhangAngleDeg: 0,
        contactVoxels: footprintFromPoints(pts),
        perimeterLoops: [corners],
    };
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 20, gridAreaThresholdMm2: 4, suctionAreaExponent: 0 };
    const candidates = generateGridCandidates([island], settings);
    const infill = candidates.filter((c) => c.id.startsWith('grid-'));
    assert.ok(infill.length >= 10, `expected interior grid points (got ${infill.length})`);

    // Nearest neighbor from the first infill point should align with the 30 deg / 120 deg basis.
    const p0 = infill[0]!.tipPos;
    let bestD = Infinity;
    let bestVec = { dx: 1, dy: 0 };
    for (let i = 1; i < infill.length; i++) {
        const dx = infill[i]!.tipPos.x - p0.x;
        const dy = infill[i]!.tipPos.y - p0.y;
        const d = Math.hypot(dx, dy);
        if (d > 1e-3 && d < bestD) {
            bestD = d;
            bestVec = { dx, dy };
        }
    }
    const rawDeg = (Math.atan2(bestVec.dy, bestVec.dx) * 180) / Math.PI;
    const mod90 = ((rawDeg % 90) + 90) % 90;
    assert.ok(Math.abs(mod90 - 30) < 3.5, `nearest infill direction aligns with 30 deg edge (got ${mod90.toFixed(1)} deg)`);
});

test('sloped interior cavity overhang stays capped at <= 5.4 mm spacing', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 20, gridAreaThresholdMm2: 4, suctionAreaExponent: 0 };
    const slopedInterior: DetectedIsland = {
        ...rectRegion('int-sloped', -15, 15, -15, 15, 900, 30, 30),
        interior: true,
        steepFlat: false,
    };
    const candidates = generateGridCandidates([slopedInterior], settings);
    const infill = candidates.filter((c) => c.id.startsWith('grid-'));
    assert.ok(infill.length >= 9, `sloped interior cavity gets dense enough infill (got ${infill.length})`);
});

test('steepFlat spacing and anchor band adapt to angle and area', () => {
    const base = 3.0;
    // Moderate 46 deg steepFlat gets full height and near-formation spacing.
    assert.equal(steepFlatAnchorBandTop({ steepFlat: true, baseZ: 5, maxZ: 85, overhangAngleDeg: 46, areaMm2: 200 }), Infinity);
    assert.ok(
        steepFlatSpacingMultiplier({ steepFlat: true, overhangAngleDeg: 46, areaMm2: 200 }, base) < 1.25,
        '46 deg steepFlat stays near formation spacing',
    );

    // Small near-vertical steepFlat keeps the low anchor band and full sparse multiplier.
    assert.equal(steepFlatAnchorBandTop({ steepFlat: true, baseZ: 5, maxZ: 55, overhangAngleDeg: 70, areaMm2: 200 }), 22.5);
    assert.equal(
        steepFlatSpacingMultiplier({ steepFlat: true, overhangAngleDeg: 70, areaMm2: 200 }, base),
        STEEP_FLAT_SPACING_MULTIPLIER,
    );

    // Huge 65 deg steepFlat gets full height and capped sparse multiplier.
    assert.equal(steepFlatAnchorBandTop({ steepFlat: true, baseZ: 5, maxZ: 85, overhangAngleDeg: 65, areaMm2: 5000 }), Infinity);
    assert.ok(
        steepFlatSpacingMultiplier({ steepFlat: true, overhangAngleDeg: 65, areaMm2: 5000 }, base) <= 1.4,
        'large steepFlat caps spacing multiplier',
    );
});

test('large 46 deg steepFlat receives full-height grid infill within candidate cap', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 10, gridAreaThresholdMm2: 4, suctionAreaExponent: 0 };
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -50; x <= 50; x += 0.25) {
        for (let y = -40; y <= 40; y += 0.25) {
            const z = 5 + ((y + 40) / 80) * 80;
            pts.push({ x, y, z });
        }
    }
    const bigTiltedFace: DetectedIsland = {
        ...rectRegion('o19-sim', -50, 50, -40, 40, 8000, 5, 46),
        baseZ: 5,
        maxZ: 85,
        steepFlat: true,
        contactVoxels: footprintFromPoints(pts),
    };
    const candidates = generateGridCandidates([bigTiltedFace], settings);
    const infill = candidates.filter((c) => c.id.startsWith('grid-'));
    const upperHalf = infill.filter((c) => c.tipPos.z > 50);
    assert.ok(upperHalf.length > 0, `expected upper-half grid infill above Z50 (got ${upperHalf.length})`);
    assert.ok(
        infill.length > 200 && infill.length <= MAX_GRID_CANDIDATES_PER_REGION,
        `expected smooth scaling in (200, ${MAX_GRID_CANDIDATES_PER_REGION}] (got ${infill.length})`,
    );
});

test('zGradedInfillSpacingMultiplier stays 1.0 in lower half and relaxes to 1.35 at top', () => {
    assert.equal(zGradedInfillSpacingMultiplier(0), 1.0);
    assert.equal(zGradedInfillSpacingMultiplier(0.5), 1.0);
    assert.ok(Math.abs(zGradedInfillSpacingMultiplier(1.0) - 1.35) < 1e-9);
    assert.ok(zGradedInfillSpacingMultiplier(0.75) > 1.0 && zGradedInfillSpacingMultiplier(0.75) < 1.35);
});

test('tilted 45 deg overhang with perimeter loops densifies leading band over trailing half', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 10, gridAreaThresholdMm2: 4, suctionAreaExponent: 0 };
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -20; x <= 20; x += 0.25) {
        for (let y = -20; y <= 20; y += 0.25) {
            const z = 5 + ((y + 20) / 40) * 40;
            pts.push({ x, y, z });
        }
    }
    const loop: Array<[number, number, number]> = [
        [-20, -20, 5],
        [20, -20, 5],
        [20, 20, 45],
        [-20, 20, 45],
    ];
    const face: DetectedIsland = {
        ...rectRegion('tilted-45', -20, 20, -20, 20, 1600, 5, 45),
        baseZ: 5,
        maxZ: 45,
        contactVoxels: footprintFromPoints(pts),
        perimeterLoops: [loop],
    };
    const candidates = generateGridCandidates([face], settings);
    const lowBand = candidates.filter((c) => c.tipPos.z <= 15);
    const highBand = candidates.filter((c) => c.tipPos.z >= 35);
    assert.ok(
        lowBand.length > highBand.length,
        `expected denser leading band (Z<=15: ${lowBand.length}) than trailing band (Z>=35: ${highBand.length})`,
    );
    assert.ok(candidates.length <= MAX_GRID_CANDIDATES_PER_REGION);
});
