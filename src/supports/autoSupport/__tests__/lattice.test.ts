import assert from 'node:assert/strict';
import test from 'node:test';

import { generateLatticeScaffold, normalizeLatticeParams } from '../lattice';

function gridSamples(minX: number, maxX: number, minY: number, maxY: number, z: number, step = 0.5) {
    const samples: Array<{ x: number; y: number; z: number }> = [];
    for (let x = minX; x <= maxX + 1e-9; x += step) {
        for (let y = minY; y <= maxY + 1e-9; y += step) {
            samples.push({ x, y, z });
        }
    }
    return samples;
}

test('flat overhang builds a deterministic tiered lattice scaffold', () => {
    const params = normalizeLatticeParams({
        spacingXYMm: 5,
        spacingZMm: 8,
        pillarBottomDiameterMm: 1.5,
        rootDiameterMm: 2,
        rootDiskHeightMm: 0.5,
        rootConeHeightMm: 1,
        tipLengthMm: 2.5,
        heightFraction: 0.7,
    });
    const samples = gridSamples(0, 10, 0, 10, 20);
    const first = generateLatticeScaffold({
        id: 'lat-a', modelId: 'model-a', mode: 'hybrid', params, samples,
    });
    const second = generateLatticeScaffold({
        id: 'lat-a', modelId: 'model-a', mode: 'hybrid', params, samples,
    });
    assert.ok(first);
    assert.deepEqual(first, second, 'same footprint and params produce the same scaffold');
    assert.equal(first.columns.length, 9);
    assert.ok(first.columns.every((c) => c.tiers === 2 && c.topZ > 0));
    assert.ok(first.cellHeightMm <= 8 + 1e-6);
    assert.ok(first.bounds.maxZ <= 20 - 2.5);
    assert.equal('members' in first, false, 'lattice plan does not generate its own braces');
});

test('full lattice reserves less headroom than hybrid on the same overhang', () => {
    const samples = gridSamples(0, 8, 0, 8, 20);
    const params = normalizeLatticeParams({
        spacingXYMm: 5, spacingZMm: 8, tipLengthMm: 2.5, heightFraction: 0.7,
    });
    const hybrid = generateLatticeScaffold({
        id: 'h', modelId: 'm', mode: 'hybrid', params, samples,
    });
    const full = generateLatticeScaffold({
        id: 'f', modelId: 'm', mode: 'lattice',
        params: { ...params, heightFraction: 0.92 }, samples,
    });
    assert.ok(hybrid && full);
    assert.ok(full.bounds.maxZ > hybrid.bounds.maxZ, 'full lattice fills closer to the model');
});

test('column collision callback trims or drops blocked columns', () => {
    const samples = gridSamples(0, 10, 0, 10, 24);
    const params = normalizeLatticeParams({
        spacingXYMm: 5, spacingZMm: 6, tipLengthMm: 2, heightFraction: 0.9,
    });
    const scaffold = generateLatticeScaffold({
        id: 'blocked', modelId: 'm', mode: 'lattice', params, samples,
        columnBlocked: (x) => x >= 5,
    });
    assert.ok(scaffold);
    assert.ok(scaffold.columns.every((c) => c.x < 5), 'blocked columns are removed');
    assert.ok(scaffold.columns.length > 0);
});

test('empty or too-short footprint produces no scaffold', () => {
    const params = normalizeLatticeParams({ spacingZMm: 8, tipLengthMm: 2.5 });
    assert.equal(generateLatticeScaffold({
        id: 'empty', modelId: 'm', mode: 'hybrid', params, samples: [],
    }), null);
    const short = gridSamples(0, 5, 0, 5, 4);
    assert.equal(generateLatticeScaffold({
        id: 'short', modelId: 'm', mode: 'hybrid', params, samples: short,
    }), null);
});
