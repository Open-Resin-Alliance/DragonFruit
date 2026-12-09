import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { buildGapFillCandidates } from '../coverage';
import { normalizeAutoSupportSettings } from '../settings';
import { selectForceCoveragePoints } from '../tractionCovering';
import {
    computeRegionDensityBudget,
    computeZNorm,
    linearZDensityWeight,
    type RegionDensityBudget,
} from '../zDensityBudget';

function makeRectIsland(
    id: string,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    zAt: (x: number, y: number) => number,
): DetectedIsland {
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    const step = 0.5;
    let baseZ = Infinity;
    let maxZ = -Infinity;
    for (let x = xMin; x <= xMax + 1e-6; x += step) {
        for (let y = yMin; y <= yMax + 1e-6; y += step) {
            const z = zAt(x, y);
            xs.push(x);
            ys.push(y);
            zs.push(z);
            if (z < baseZ) baseZ = z;
            if (z > maxZ) maxZ = z;
        }
    }
    const count = xs.length;
    const xy = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
        xy[i * 2] = xs[i];
        xy[i * 2 + 1] = ys[i];
    }
    const zArr = new Float32Array(zs);
    const cx = 0.5 * (xMin + xMax);
    const cy = 0.5 * (yMin + yMax);
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(cx, cy, baseZ),
        surfaceNormal: { x: 0, y: 0, z: -1 },
        baseZ,
        maxZ,
        areaMm2: (xMax - xMin) * (yMax - yMin),
        surfaceAreaMm2: (xMax - xMin) * (yMax - yMin),
        overhangAngleDeg: 0,
        contactVoxels: {
            count,
            xy,
            z: zArr,
        },
    } as unknown as DetectedIsland;
}

test('zDensityBudget: linear-Z weight spans [0.85, 1.15] and clamps height floor to 10mm', () => {
    assert.equal(computeZNorm(0, 0, 100), 0);
    assert.equal(computeZNorm(50, 0, 100), 0.5);
    assert.equal(computeZNorm(100, 0, 100), 1);
    assert.equal(computeZNorm(-10, 0, 100), 0);
    assert.equal(computeZNorm(150, 0, 100), 1);
    // Thin 2mm model uses max(H, 10) = 10mm denominator so tiny models do not whip to 0.85.
    assert.ok(Math.abs(computeZNorm(2, 0, 2) - 0.2) < 1e-9);

    assert.ok(Math.abs(linearZDensityWeight(0, 0, 100) - 1.15) < 1e-9);
    assert.ok(Math.abs(linearZDensityWeight(50, 0, 100) - 1.0) < 1e-9);
    assert.ok(Math.abs(linearZDensityWeight(100, 0, 100) - 0.85) < 1e-9);
});

test('zDensityBudget: [nMin, nMax] enforces +-15% cap, [N, N] for small tendrils N=1..4, and nTopo floor', () => {
    for (let nBase = 1; nBase <= 4; nBase++) {
        const bLow = computeRegionDensityBudget({ nBase, nTopo: 1, regionMeanZ: 0, zMin: 0, zMax: 100 });
        const bHigh = computeRegionDensityBudget({ nBase, nTopo: 1, regionMeanZ: 100, zMin: 0, zMax: 100 });
        assert.equal(bLow.nMin, nBase, `N=${nBase} low nMin`);
        assert.equal(bLow.nMax, nBase, `N=${nBase} low nMax`);
        assert.equal(bLow.nZTarget, nBase, `N=${nBase} low nZTarget`);
        assert.equal(bHigh.nMin, nBase, `N=${nBase} high nMin`);
        assert.equal(bHigh.nMax, nBase, `N=${nBase} high nMax`);
        assert.equal(bHigh.nZTarget, nBase, `N=${nBase} high nZTarget`);
    }

    for (let nBase = 5; nBase <= 500; nBase += 7) {
        const b = computeRegionDensityBudget({ nBase, nTopo: 1, regionMeanZ: 50, zMin: 0, zMax: 100 });
        assert.ok(b.nMin >= Math.ceil(0.80 * nBase), `N=${nBase}: nMin=${b.nMin} < ceil(0.80*N)`);
        assert.ok(b.nMax <= Math.floor(1.20 * nBase), `N=${nBase}: nMax=${b.nMax} > floor(1.20*N)`);
        assert.ok(b.nMin <= b.nZTarget && b.nZTarget <= b.nMax);
    }

    // Topological floor for startIsland (minContacts = 3) on nBase = 5
    const bStart = computeRegionDensityBudget({ nBase: 5, nTopo: 3, regionMeanZ: 95, zMin: 0, zMax: 100 });
    assert.ok(bStart.nMin >= 3);

    // Linear-Z gradient on identical N_base = 20 overhangs at z = 5, 50, 95
    const bBot = computeRegionDensityBudget({ nBase: 20, nTopo: 1, regionMeanZ: 5, zMin: 0, zMax: 100 });
    const bMid = computeRegionDensityBudget({ nBase: 20, nTopo: 1, regionMeanZ: 50, zMin: 0, zMax: 100 });
    const bTop = computeRegionDensityBudget({ nBase: 20, nTopo: 1, regionMeanZ: 95, zMin: 0, zMax: 100 });
    assert.ok(
        bBot.nZTarget > bMid.nZTarget && bMid.nZTarget > bTop.nZTarget,
        `Expected bot(${bBot.nZTarget}) > mid(${bMid.nZTarget}) > top(${bTop.nZTarget})`,
    );
});

test('selectForceCoveragePoints: linear-Z weighting prefers lower-Z voxels on equal-density footprint', () => {
    const island = makeRectIsland('sloped', 0, 20, 0, 4, (x) => 5 + 4.5 * x); // z in [5, 95]
    const picked = selectForceCoveragePoints(
        island,
        [
            { x: 2, y: 2, demandN: 2, capacityN: 1 },
            { x: 18, y: 2, demandN: 2, capacityN: 1 },
        ],
        [{ x: 10, y: 2 }],
        1,
        {
            sigmaMm: 4.0,
            minSpacingMm: 2.0,
            zRange: { zMin: 0, zMax: 100 },
        },
    );
    assert.equal(picked.length, 1);
    assert.ok(picked[0].z < 50, `Expected low-Z pick (<50mm), got z=${picked[0].z.toFixed(1)}mm`);
});

test('buildGapFillCandidates: respects regionBudgets nMax cap (0 extra tips on N_base<=4 tendril)', () => {
    const settings = normalizeAutoSupportSettings({});
    const tendril = makeRectIsland('tendril-1', 0, 8, 0, 8, () => 20);
    const budget: RegionDensityBudget = computeRegionDensityBudget({
        nBase: 2,
        nTopo: 1,
        regionMeanZ: 20,
        zMin: 0,
        zMax: 100,
    });
    const regionBudgets = new Map<string, RegionDensityBudget>([['tendril-1', budget]]);
    const placedCountByRegion = new Map<string, number>([['tendril-1', 2]]);
    const added = buildGapFillCandidates(
        [tendril],
        settings,
        [{ x: 1, y: 1, z: 20 }, { x: 7, y: 7, z: 20 }],
        0.05,
        undefined,
        {
            regionBudgets,
            placedCountByRegion,
            zRange: { zMin: 0, zMax: 100 },
        },
    );
    assert.equal(added.length, 0, `Expected 0 extra gap-fill candidates when at nMax=2, got ${added.length}`);
});

test('P2R-C8: nMaxStructural decouples structural headroom from diluted nBase while keeping nMin/nZTarget/nMax intact', () => {
    // Sloped/chunky sphere bottom cap: area = 200 mm², preset = 10 mm²/support, but slope dilution yields nBase = 8.
    const diluted = computeRegionDensityBudget({
        nBase: 8,
        nTopo: 1,
        regionMeanZ: 10,
        zMin: 0,
        zMax: 100,
        regionAreaMm2: 200,
        areaPerSupportMm2: 10,
    });
    // Existing [nMin, nZTarget, nMax] contracts remain strictly unchanged (nBase = 8).
    assert.equal(diluted.nMin, 7);
    assert.equal(diluted.nMax, 9);
    assert.equal(diluted.nZTarget, 9);
    assert.ok(
        diluted.nMaxStructural > diluted.nMax,
        `Expected nMaxStructural (${diluted.nMaxStructural}) > nMax (${diluted.nMax}) on diluted chunky region`,
    );

    // Preset density scaling: Light (20) < Medium (10) < Heavy (5).
    const light = computeRegionDensityBudget({
        nBase: 8,
        nTopo: 1,
        regionMeanZ: 10,
        zMin: 0,
        zMax: 100,
        regionAreaMm2: 200,
        areaPerSupportMm2: 20,
    });
    const heavy = computeRegionDensityBudget({
        nBase: 8,
        nTopo: 1,
        regionMeanZ: 10,
        zMin: 0,
        zMax: 100,
        regionAreaMm2: 200,
        areaPerSupportMm2: 5,
    });
    assert.ok(
        light.nMaxStructural < diluted.nMaxStructural && diluted.nMaxStructural < heavy.nMaxStructural,
        `Expected preset density scaling Light(${light.nMaxStructural}) < Med(${diluted.nMaxStructural}) < Heavy(${heavy.nMaxStructural})`,
    );

    // Genuine small tendril (nBase = 2, tiny area = 4 mm²) stays locked at [2, 2] even for nMaxStructural.
    const tendril = computeRegionDensityBudget({
        nBase: 2,
        nTopo: 1,
        regionMeanZ: 20,
        zMin: 0,
        zMax: 100,
        regionAreaMm2: 4,
        areaPerSupportMm2: 10,
    });
    assert.equal(tendril.nMin, 2);
    assert.equal(tendril.nMax, 2);
    assert.equal(tendril.nZTarget, 2);
    assert.equal(tendril.nMaxStructural, 2);

    // Omitting area falls back to nMax without inflating existing callers.
    const noArea = computeRegionDensityBudget({ nBase: 10, nTopo: 1, regionMeanZ: 50, zMin: 0, zMax: 100 });
    assert.equal(noArea.nMaxStructural, noArea.nMax);
});
