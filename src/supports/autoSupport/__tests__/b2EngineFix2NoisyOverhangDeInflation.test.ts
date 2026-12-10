import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import type { DetectedIsland, Vec3Loop } from '../../../volumeAnalysis/Islands/types';
import { VoxelFootprintBuilder } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { computeSlopeSafeShadowBaseCount } from '../autoPlace';
import {
    BOUNDARY_MIN_INTERNAL_HOLE_AREA_MM2,
    BOUNDARY_TORTUOSITY_FULL_MIN,
    BOUNDARY_TORTUOSITY_NOOP_MAX,
    generateGridCandidates,
    sampleBoundary2D,
    type SurfaceSampler,
} from '../gridPlacement';
import { normalizeAutoSupportSettings } from '../settings';
import { optimizeContactsByTraction } from '../tractionOptimization';
import type { CandidatePoint } from '../types';
import { computeRegionDensityBudget, type RegionDensityBudget } from '../zDensityBudget';

/** Build a 0.25 mm pitch rectangular VoxelFootprint with optional circular holes removed. */
function buildRectFootprint(
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    zAt: (x: number, y: number) => number,
    holes: Array<{ cx: number; cy: number; r: number }> = [],
): ReturnType<VoxelFootprintBuilder['build']> {
    const step = 0.25;
    const nx = Math.floor((xMax - xMin) / step) + 1;
    const ny = Math.floor((yMax - yMin) / step) + 1;
    const builder = new VoxelFootprintBuilder(nx * ny, true);
    for (let ix = 0; ix < nx; ix++) {
        const x = xMin + ix * step;
        for (let iy = 0; iy < ny; iy++) {
            const y = yMin + iy * step;
            let inHole = false;
            for (const h of holes) {
                if ((x - h.cx) ** 2 + (y - h.cy) ** 2 < h.r * h.r) {
                    inHole = true;
                    break;
                }
            }
            if (!inHole) builder.push(x, y, zAt(x, y));
        }
    }
    return builder.build(step);
}

/** Build a 0.25 mm pitch circular VoxelFootprint of radius `radiusMm`. */
function buildDiskFootprint(
    cx: number,
    cy: number,
    radiusMm: number,
    zAt: (x: number, y: number) => number,
): ReturnType<VoxelFootprintBuilder['build']> {
    const step = 0.25;
    const n = Math.ceil((2 * radiusMm) / step) + 1;
    const builder = new VoxelFootprintBuilder(n * n, true);
    for (let x = cx - radiusMm; x <= cx + radiusMm + 1e-6; x += step) {
        for (let y = cy - radiusMm; y <= cy + radiusMm + 1e-6; y += step) {
            if ((x - cx) ** 2 + (y - cy) ** 2 <= radiusMm * radiusMm + 1e-6) {
                builder.push(x, y, zAt(x, y));
            }
        }
    }
    return builder.build(step);
}

/** Build a CCW rectangular perimeter loop. */
function makeSmoothRectLoop(xMin: number, xMax: number, yMin: number, yMax: number, z: number): Vec3Loop {
    return [
        [xMin, yMin, z],
        [xMax, yMin, z],
        [xMax, yMax, z],
        [xMin, yMax, z],
    ];
}

/**
 * Build a CCW rectangular perimeter loop whose 4 edges carry a `±ampXY` outward/inward
 * + `±ampZ` vertical sawtooth at `pitchMm` step (~2.7x raw 3D perimeter over smooth rect).
 */
function makeCorrugatedRectLoop(
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    baseZ: number,
    pitchMm = 0.45,
    ampXY = 0.45,
    ampZ = 0.45,
): Vec3Loop {
    const pts: Vec3Loop = [];
    const addEdge = (x0: number, y0: number, x1: number, y1: number, nx: number, ny: number): void => {
        const len = Math.hypot(x1 - x0, y1 - y0);
        const steps = Math.max(4, Math.round(len / pitchMm));
        for (let i = 0; i < steps; i++) {
            const t = i / steps;
            const x = x0 + (x1 - x0) * t;
            const y = y0 + (y1 - y0) * t;
            // Leave exact corner vertices unperturbed so macro corners align cleanly.
            if (i === 0) {
                pts.push([x, y, baseZ]);
            } else {
                const sgn = i % 2 === 1 ? 1 : -1;
                pts.push([x + nx * sgn * ampXY, y + ny * sgn * ampXY, baseZ + sgn * ampZ]);
            }
        }
    };
    addEdge(xMin, yMin, xMax, yMin, 0, -1);
    addEdge(xMax, yMin, xMax, yMax, 1, 0);
    addEdge(xMax, yMax, xMin, yMax, 0, 1);
    addEdge(xMin, yMax, xMin, yMin, -1, 0);
    return pts;
}

/** Build a CW circular internal hole loop of target area `areaMm2`. */
function makeHoleLoop(cx: number, cy: number, areaMm2: number, z: number, segments = 24): Vec3Loop {
    const r = Math.sqrt(areaMm2 / Math.PI);
    const pts: Vec3Loop = [];
    for (let i = 0; i < segments; i++) {
        // CW winding for internal holes
        const theta = -(2 * Math.PI * i) / segments;
        pts.push([cx + r * Math.cos(theta), cy + r * Math.sin(theta), z]);
    }
    return pts;
}

function loop3DPerimeter(loop: Vec3Loop): number {
    let total = 0;
    for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!;
        const b = loop[(i + 1) % loop.length]!;
        total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    return total;
}

test('EF-C4.1: corrugated horizontal arm + 3 micro-holes + 1 drain hole de-inflates outer ring, skips micro-holes, keeps drain hole', () => {
    assert.equal(BOUNDARY_MIN_INTERNAL_HOLE_AREA_MM2, 3.0);
    assert.equal(BOUNDARY_TORTUOSITY_NOOP_MAX, 1.06);
    assert.equal(BOUNDARY_TORTUOSITY_FULL_MIN, 1.12);

    const xMin = 0;
    const xMax = 28;
    const yMin = 0;
    const yMax = 10;
    const baseZ = 15;
    const spacing = 3.0;

    const smoothOuter = makeSmoothRectLoop(xMin, xMax, yMin, yMax, baseZ);
    const corrugatedOuter = makeCorrugatedRectLoop(xMin, xMax, yMin, yMax, baseZ, 0.45, 0.45, 0.45);
    const smoothPerim = loop3DPerimeter(smoothOuter);
    const corrugatedPerim = loop3DPerimeter(corrugatedOuter);
    assert.ok(
        corrugatedPerim / smoothPerim >= 2.3,
        `Test fixture sanity: expected >=2.3x raw 3D perimeter inflation, got ${(corrugatedPerim / smoothPerim).toFixed(2)}x`,
    );

    // 3 internal micro-holes (< 2.5 mm²) + 1 true drain hole (6.5 mm²)
    const microHoles = [
        { cx: 5, cy: 5, area: 1.2 },
        { cx: 10, cy: 5, area: 1.8 },
        { cx: 15, cy: 5, area: 2.3 },
    ];
    const drainHole = { cx: 22, cy: 5, area: 6.5 };
    const holeLoops: Vec3Loop[] = [
        ...microHoles.map((h) => makeHoleLoop(h.cx, h.cy, h.area, baseZ)),
        makeHoleLoop(drainHole.cx, drainHole.cy, drainHole.area, baseZ),
    ];

    const surfaceAt: SurfaceSampler = (x, y) => {
        // Return Z matching the corrugated outer vertices when near outer edges; flat baseZ elsewhere.
        for (const p of corrugatedOuter) {
            if (Math.hypot(x - p[0], y - p[1]) < 1e-4) {
                return { z: p[2], normal: { x: 0, y: 0, z: -1 } };
            }
        }
        return { z: baseZ, normal: { x: 0, y: 0, z: -1 } };
    };

    const smoothSamples = sampleBoundary2D([smoothOuter], spacing, surfaceAt, {
        tiltEnabled: false,
        minHoleAreaMm2: BOUNDARY_MIN_INTERNAL_HOLE_AREA_MM2,
    }) ?? [];
    const corrugatedWithHoles = sampleBoundary2D(
        [corrugatedOuter, ...holeLoops],
        spacing,
        surfaceAt,
        {
            tiltEnabled: false,
            minHoleAreaMm2: BOUNDARY_MIN_INTERNAL_HOLE_AREA_MM2,
        },
    ) ?? [];

    // Classify samples by proximity to micro-holes, drain hole, or outer perimeter.
    let microHoleTips = 0;
    let drainHoleTips = 0;
    let outerTips = 0;
    const drainR = Math.sqrt(drainHole.area / Math.PI);
    for (const pt of corrugatedWithHoles) {
        let onMicro = false;
        for (const mh of microHoles) {
            const mr = Math.sqrt(mh.area / Math.PI);
            if (Math.hypot(pt.x - mh.cx, pt.y - mh.cy) <= mr + 0.45) {
                onMicro = true;
                break;
            }
        }
        if (onMicro) {
            microHoleTips++;
        } else if (Math.hypot(pt.x - drainHole.cx, pt.y - drainHole.cy) <= drainR + 0.55) {
            drainHoleTips++;
        } else {
            outerTips++;
        }
    }

    assert.equal(microHoleTips, 0, `Expected 0 tips on <2.5 mm² micro-holes, got ${microHoleTips}`);
    assert.ok(
        drainHoleTips >= 3,
        `Expected preserved full ring (>=3 tips) on 6.5 mm² drain hole, got ${drainHoleTips}`,
    );

    const ratio = outerTips / Math.max(1, smoothSamples.length);
    assert.ok(
        ratio >= 0.85 && ratio <= 1.15,
        `Expected corrugated outer ring count (${outerTips}) within ±15% of smooth rect (${smoothSamples.length}), got ratio=${ratio.toFixed(3)}`,
    );
});

test('EF-C4.2: low-Z (zNorm=0.20) wrinkled horizontal arm unlocks nDeDensifyFloor < nMin and Pass-B pruning', () => {
    const budget = computeRegionDensityBudget({
        nBase: 30,
        nTopo: 1,
        regionMeanZ: 20,
        zMin: 0,
        zMax: 100,
        nShadowBase: 14,
    });

    // Legacy envelope contracts remain strictly unchanged.
    assert.equal(budget.nBase, 30);
    assert.equal(budget.nMin, 26);
    assert.equal(budget.nMax, 35);
    assert.equal(budget.nZTarget, 33);
    // Decoupled de-densification floor drops strictly below nMin.
    assert.ok(
        budget.nDeDensifyFloor < budget.nMin,
        `Expected nDeDensifyFloor (${budget.nDeDensifyFloor}) < nMin (${budget.nMin}) on inflated low-Z arm`,
    );
    assert.equal(budget.nDeDensifyFloor, 15);

    // End-to-end Pass-B check: an over-dense 20x7 mm (140 mm²) horizontal arm at z=20mm with 30 seeds
    // (consistent with nShadowBase=14 at areaPerSupportMm2=16) should be pruned below nMin=26 when nDeDensifyFloor=15.
    const settings = normalizeAutoSupportSettings({ areaPerSupportMm2: 16 });
    const fp = buildRectFootprint(0, 20, 0, 7, () => 20);
    const armIsland = {
        id: 'arm-wrinkled',
        source: 'overhang',
        contact: new THREE.Vector3(10, 3.5, 20),
        surfaceNormal: { x: 0, y: 0, z: -1 },
        baseZ: 20,
        maxZ: 20,
        areaMm2: 20 * 7,
        surfaceAreaMm2: 20 * 7,
        overhangAngleDeg: 0,
        contactVoxels: fp,
    } as unknown as DetectedIsland;

    // Seed 30 candidates: 14 outer boundary fill-* + 16 interior grid-* candidates.
    const candidates: CandidatePoint[] = [];
    for (let ix = 0; ix < 7; ix++) {
        const x = 0.5 + ix * (19 / 6);
        candidates.push({
            id: `fill-arm-wrinkled-b-${ix}`,
            islandId: 'arm-wrinkled',
            tipPos: { x, y: 0.5, z: 20 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'm1',
            source: 'overhang',
            islandAreaMm2: 140,
            zHeight: 20,
            priority: 1,
            gridPoint: false,
        });
        candidates.push({
            id: `fill-arm-wrinkled-t-${ix}`,
            islandId: 'arm-wrinkled',
            tipPos: { x, y: 6.5, z: 20 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'm1',
            source: 'overhang',
            islandAreaMm2: 140,
            zHeight: 20,
            priority: 1,
            gridPoint: false,
        });
    }
    for (let ix = 0; ix < 8; ix++) {
        for (let iy = 0; iy < 2; iy++) {
            const x = 1.8 + ix * (16.4 / 7);
            const y = 2.4 + iy * 2.2;
            candidates.push({
                id: `grid-arm-wrinkled-${ix}-${iy}`,
                islandId: 'arm-wrinkled',
                tipPos: { x, y, z: 20 },
                tipNormal: { x: 0, y: 0, z: -1 },
                modelId: 'm1',
                source: 'overhang',
                islandAreaMm2: 140,
                zHeight: 20,
                priority: 1,
                gridPoint: true,
            });
        }
    }

    const regionBudgets = new Map<string, RegionDensityBudget>([['arm-wrinkled', budget]]);
    const res = optimizeContactsByTraction(candidates, [armIsland], settings, undefined, 'm1', {
        regionBudgets,
        zRange: { zMin: 0, zMax: 100 },
    });
    assert.ok(
        res.candidates.length < budget.nMin,
        `Expected Pass-B to prune below nMin=${budget.nMin} when nDeDensifyFloor=${budget.nDeDensifyFloor}, got ${res.candidates.length}`,
    );
    assert.ok(
        res.candidates.length >= budget.nDeDensifyFloor,
        `Expected surviving count (${res.candidates.length}) >= nDeDensifyFloor (${budget.nDeDensifyFloor})`,
    );
});

test('EF-C4.3: guard invariance — 65° tilted flat disk returns undefined; 30 mm smooth sphere cap keeps nDeDensifyFloor === nZTarget', () => {
    const settings = normalizeAutoSupportSettings({ areaPerSupportMm2: 10 });

    // 1. 65° tilted flat disk (blaidd-base style steepFlat / thetaMacro = 65° > 35°):
    const tiltRad = (65 * Math.PI) / 180;
    const steepDiskFp = buildDiskFootprint(0, 0, 12, (x) => 10 + (x + 12) * Math.tan(tiltRad));
    const steepDisk = {
        id: 'blaidd-base-65',
        source: 'overhang',
        steepFlat: true,
        contact: new THREE.Vector3(0, 0, 10),
        surfaceNormal: { x: Math.sin(tiltRad), y: 0, z: -Math.cos(tiltRad) },
        baseZ: 10,
        maxZ: 60,
        areaMm2: Math.PI * 12 * 12,
        surfaceAreaMm2: (Math.PI * 12 * 12) / Math.cos(tiltRad),
        overhangAngleDeg: 65,
        contactVoxels: steepDiskFp,
    } as unknown as DetectedIsland;

    const steepShadow = computeSlopeSafeShadowBaseCount(steepDisk, settings, 0, 4.0);
    assert.equal(steepShadow, undefined, 'Expected 65° steepFlat disk to return undefined shadow base count');

    // Even with steepFlat: false, thetaMacro = 65° > 35° must still return undefined.
    const steepNonFlagged = { ...steepDisk, steepFlat: false } as DetectedIsland;
    assert.equal(
        computeSlopeSafeShadowBaseCount(steepNonFlagged, settings, 0, 4.0),
        undefined,
        'Expected 65° non-steepFlat overhang (thetaMacro > 35°) to return undefined',
    );

    const steepBudget = computeRegionDensityBudget({
        nBase: 24,
        nTopo: 1,
        regionMeanZ: 20,
        zMin: 0,
        zMax: 100,
        nShadowBase: steepShadow,
    });
    assert.equal(steepBudget.nDeDensifyFloor, steepBudget.nZTarget);

    // 2. 30 mm smooth sphere cap (R_sphere = 25 mm, cap radius = 15 mm, mean angle ~18° <= 35°):
    const capRadius = 15;
    const sphereR = 25;
    const capFp = buildDiskFootprint(0, 0, capRadius, (x, y) => {
        const r2 = x * x + y * y;
        return 30 - Math.sqrt(Math.max(0, sphereR * sphereR - r2));
    });
    const capLoop: Vec3Loop = [];
    const loopVerts = 64;
    for (let i = 0; i < loopVerts; i++) {
        const a = (2 * Math.PI * i) / loopVerts;
        capLoop.push([capRadius * Math.cos(a), capRadius * Math.sin(a), 30 - Math.sqrt(sphereR * sphereR - capRadius * capRadius)]);
    }
    const sphereCap = {
        id: 'sphere-cap-30mm',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 5),
        surfaceNormal: { x: 0, y: 0, z: -Math.cos((18 * Math.PI) / 180) },
        baseZ: 5,
        maxZ: 10,
        areaMm2: Math.PI * capRadius * capRadius,
        surfaceAreaMm2: Math.PI * capRadius * capRadius / Math.cos((18 * Math.PI) / 180),
        overhangAngleDeg: 18,
        contactVoxels: capFp,
        perimeterLoops: [capLoop],
    } as unknown as DetectedIsland;

    const gridCands = generateGridCandidates([sphereCap], settings, undefined, 'm1', false, 20, 0, 4.0);
    const nBase = gridCands.length;
    const nShadow = computeSlopeSafeShadowBaseCount(sphereCap, settings, 0, 4.0);
    assert.ok(nShadow !== undefined && nShadow > 0, `Expected finite N_shadow for 30 mm sphere cap, got ${nShadow}`);
    assert.ok(
        nShadow >= nBase,
        `Expected 30 mm smooth sphere cap N_shadow (${nShadow}) >= nBase (${nBase})`,
    );

    const capBudget = computeRegionDensityBudget({
        nBase,
        nTopo: 1,
        regionMeanZ: 7.5,
        zMin: 0,
        zMax: 60,
        nShadowBase: nShadow,
    });
    assert.equal(capBudget.nDeDensifyFloor, capBudget.nZTarget);
});
