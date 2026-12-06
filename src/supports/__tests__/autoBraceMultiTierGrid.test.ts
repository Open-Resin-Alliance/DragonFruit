import assert from 'node:assert/strict';
import test from 'node:test';

import { getSettings, updateGridSettings } from '../Settings/state';
import { buildAutoBracedSnapshot } from '../autoBracing/autoBrace';
import { createDefaultAutoBracingSettings } from '../autoBracing/settings';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import type { Roots, SupportState, Trunk } from '../types';

function emptyState(): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        selectedCategory: null,
        hoveredId: null,
        hoveredCategory: 'none',
        interactionWarning: null,
    };
}

function makeRoot(id: string, modelId: string, x: number, y: number): Roots {
    return {
        id,
        modelId,
        transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 3.0,
        diskHeight: 0.4,
        coneHeight: 1.0,
    };
}

function makeStraightTrunk(id: string, modelId: string, rootId: string, x: number, y: number, topZ: number): Trunk {
    const segId = `seg-${id}`;
    return {
        id,
        typeId: 'trunk',
        modelId,
        rootId,
        segments: [
            {
                id: segId,
                bottomJoint: { id: `jb-${id}`, pos: { x, y, z: 1.4 }, diameter: 1.2 },
                topJoint: { id: `jt-${id}`, pos: { x, y, z: topZ - 1.5 }, diameter: 1.2 },
                diameter: 1.2,
            },
        ],
        contactCone: {
            id: `cone-${id}`,
            pos: { x, y, z: topZ },
            normal: { x: 0, y: 0, z: -1 },
            socketJointId: `jt-${id}`,
            profile: {
                type: 'disk',
                contactDiameterMm: 0.4,
                bodyDiameterMm: 1.2,
                lengthMm: 1.5,
                penetrationMm: 0.1,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };
}

function makeDoglegTrunk(
    id: string,
    modelId: string,
    rootId: string,
    rx: number,
    ry: number,
    bendZ: number,
    topX: number,
    topY: number,
    topZ: number,
): Trunk {
    const bendJoint = { id: `jbend-${id}`, pos: { x: rx, y: ry, z: bendZ }, diameter: 1.2 };
    const topJoint = { id: `jt-${id}`, pos: { x: topX, y: topY, z: topZ }, diameter: 1.2 };
    return {
        id,
        typeId: 'trunk',
        modelId,
        rootId,
        segments: [
            {
                id: `seg-low-${id}`,
                bottomJoint: { id: `jb-${id}`, pos: { x: rx, y: ry, z: 1.4 }, diameter: 1.2 },
                topJoint: bendJoint,
                diameter: 1.2,
            },
            {
                id: `seg-high-${id}`,
                bottomJoint: bendJoint,
                topJoint,
                diameter: 1.2,
            },
        ],
        contactCone: {
            id: `cone-${id}`,
            pos: { x: topX, y: topY, z: topZ + 1.5 },
            normal: { x: 0, y: 0, z: -1 },
            socketJointId: topJoint.id,
            profile: {
                type: 'disk',
                contactDiameterMm: 0.4,
                bodyDiameterMm: 1.2,
                lengthMm: 1.5,
                penetrationMm: 0.1,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };
}

function distinctBraceTiers(state: SupportState, pairFilter?: (aTrunk: string, bTrunk: string) => boolean): number[] {
    const segToTrunk = new Map<string, string>();
    for (const t of Object.values(state.trunks)) {
        for (const s of t.segments) segToTrunk.set(s.id, t.id);
    }
    const lowZs: number[] = [];
    for (const b of Object.values(state.braces)) {
        const k1 = state.knots[b.startKnotId];
        const k2 = state.knots[b.endKnotId];
        if (!k1 || !k2) continue;
        const t1 = segToTrunk.get(k1.parentShaftId);
        const t2 = segToTrunk.get(k2.parentShaftId);
        if (!t1 || !t2 || t1 === t2) continue;
        if (pairFilter && !pairFilter(t1, t2)) continue;
        const lowZ = Math.min(k1.pos.z, k2.pos.z);
        if (!lowZs.some((z) => Math.abs(z - lowZ) < 1.5)) {
            lowZs.push(lowZ);
        }
    }
    return lowZs.sort((a, b) => a - b);
}

test('O10.3 Test 1: parallel 48mm bent/dogleg Grid trunks receive >= 4 brace tiers', () => {
    const prevGrid = { ...getSettings().grid };
    updateGridSettings({ enabled: true, spacingMm: 4.0 });
    try {
        const state = emptyState();
        const modelId = 'o10-3-dogleg-pair';
        // Two parallel 48mm dogleg trunks at (0,0) & (4,0) with bendZ=14mm, upper leaning to (-3,0,45.5) & (1,0,45.5),
        // plus a third trunk at (0,4) to form a 3-trunk group.
        state.roots['r0'] = makeRoot('r0', modelId, 0, 0);
        state.trunks['t0'] = makeDoglegTrunk('t0', modelId, 'r0', 0, 0, 14, -3, 0, 45.5);
        state.roots['r1'] = makeRoot('r1', modelId, 4, 0);
        state.trunks['t1'] = makeDoglegTrunk('t1', modelId, 'r1', 4, 0, 14, 1, 0, 45.5);
        state.roots['r2'] = makeRoot('r2', modelId, 0, 4);
        state.trunks['t2'] = makeDoglegTrunk('t2', modelId, 'r2', 0, 4, 14, -3, 4, 45.5);

        const res = buildAutoBracedSnapshot(state, {
            ...createDefaultAutoBracingSettings(),
            initialDistanceMm: 2,
            patternIntervalMm: 8,
            maxBraceLengthMm: 12,
            initialPattern: 'crossDiagonal',
            repeatingPattern: 'crossDiagonal',
            removeExistingBracing: true,
        }, { modelId });

        const pairTiersX = distinctBraceTiers(
            res.snapshot,
            (a, b) => (a === 't0' && b === 't1') || (a === 't1' && b === 't0'),
        );
        assert.ok(
            pairTiersX.length >= 4,
            `parallel 48mm dogleg pair (t0↔t1) must receive >= 4 brace tiers (got ${pairTiersX.length}: ${pairTiersX.map((z) => z.toFixed(1)).join(', ')})`,
        );
        const pairTiersY = distinctBraceTiers(
            res.snapshot,
            (a, b) => (a === 't0' && b === 't2') || (a === 't2' && b === 't0'),
        );
        assert.ok(
            pairTiersY.length >= 4,
            `parallel 48mm dogleg pair (t0↔t2, orthogonal to lean) must receive >= 4 brace tiers (got ${pairTiersY.length}: ${pairTiersY.map((z) => z.toFixed(1)).join(', ')})`,
        );
    } finally {
        updateGridSettings(prevGrid);
    }
});

test('O10.3 Test 2: 4x2 adjacent 45mm Grid trunks brace ALL 3 adjacent Y-pairs and X-rungs (0 skipped middle pairs)', () => {
    const prevGrid = { ...getSettings().grid };
    updateGridSettings({ enabled: true, spacingMm: 4.0 });
    try {
        const state = emptyState();
        const modelId = 'o10-3-grid-4x2';
        const xs = [0, 4];
        const ys = [0, 4, 8, 12];
        for (const x of xs) {
            for (const y of ys) {
                const id = `t_${x}_${y}`;
                state.roots[`r_${x}_${y}`] = makeRoot(`r_${x}_${y}`, modelId, x, y);
                state.trunks[id] = makeStraightTrunk(id, modelId, `r_${x}_${y}`, x, y, 45);
            }
        }

        const res = buildAutoBracedSnapshot(state, {
            ...createDefaultAutoBracingSettings(),
            initialDistanceMm: 2,
            patternIntervalMm: 8,
            maxBraceLengthMm: 12,
            initialPattern: 'crossDiagonal',
            repeatingPattern: 'crossDiagonal',
            removeExistingBracing: true,
        }, { modelId });

        // Check ALL 3 adjacent Y-pairs along both x=0 and x=4
        for (const x of xs) {
            for (let yi = 0; yi < ys.length - 1; yi++) {
                const a = `t_${x}_${ys[yi]}`;
                const b = `t_${x}_${ys[yi + 1]}`;
                const tiers = distinctBraceTiers(res.snapshot, (t1, t2) => (t1 === a && t2 === b) || (t1 === b && t2 === a));
                assert.ok(
                    tiers.length >= 3,
                    `adjacent Y-pair (${a}↔${b}) must receive multi-tier braces (got ${tiers.length} tiers)`,
                );
            }
        }
        // Check ALL 4 X-rungs
        for (const y of ys) {
            const a = `t_0_${y}`;
            const b = `t_4_${y}`;
            const tiers = distinctBraceTiers(res.snapshot, (t1, t2) => (t1 === a && t2 === b) || (t1 === b && t2 === a));
            assert.ok(
                tiers.length >= 3,
                `adjacent X-rung (${a}↔${b}) must receive multi-tier braces (got ${tiers.length} tiers)`,
            );
        }
    } finally {
        updateGridSettings(prevGrid);
    }
});

test('O10.3 Test 3: two-tier-stepped 14mm+46mm braces tall trunks above z=24mm (>=4 tiers) and deduplicates on removeExistingBracing:false re-run', () => {
    const prevGrid = { ...getSettings().grid };
    updateGridSettings({ enabled: true, spacingMm: 4.0 });
    try {
        const state = emptyState();
        const modelId = 'o10-3-two-tier';
        // Row y=0: tall 46mm trunks at x=0, 4, 8
        for (const x of [0, 4, 8]) {
            state.roots[`rt_${x}`] = makeRoot(`rt_${x}`, modelId, x, 0);
            state.trunks[`tall_${x}`] = makeStraightTrunk(`tall_${x}`, modelId, `rt_${x}`, x, 0, 46);
        }
        // Row y=4: short 14mm trunks at x=0, 4, 8
        for (const x of [0, 4, 8]) {
            state.roots[`rs_${x}`] = makeRoot(`rs_${x}`, modelId, x, 4);
            state.trunks[`short_${x}`] = makeStraightTrunk(`short_${x}`, modelId, `rs_${x}`, x, 4, 14);
        }

        const first = buildAutoBracedSnapshot(state, {
            ...createDefaultAutoBracingSettings(),
            initialDistanceMm: 2,
            patternIntervalMm: 8,
            maxBraceLengthMm: 12,
            initialPattern: 'crossDiagonal',
            repeatingPattern: 'crossDiagonal',
            removeExistingBracing: true,
        }, { modelId });

        const tallPairTiers = distinctBraceTiers(
            first.snapshot,
            (a, b) => a.startsWith('tall_') && b.startsWith('tall_'),
        );
        assert.ok(
            tallPairTiers.length >= 4,
            `tall 46mm trunks must receive >= 4 brace tiers (got ${tallPairTiers.length}: ${tallPairTiers.map((z) => z.toFixed(1)).join(', ')})`,
        );
        assert.ok(
            tallPairTiers.some((z) => z >= 24.0),
            `tall 46mm trunks must receive braces above z=24mm (got max tier ${Math.max(...tallPairTiers, 0).toFixed(1)}mm)`,
        );

        const countAfterFirst = Object.keys(first.snapshot.braces).length;
        const second = buildAutoBracedSnapshot(first.snapshot, {
            ...createDefaultAutoBracingSettings(),
            initialDistanceMm: 2,
            patternIntervalMm: 8,
            maxBraceLengthMm: 12,
            initialPattern: 'crossDiagonal',
            repeatingPattern: 'crossDiagonal',
            removeExistingBracing: false,
        }, { modelId });
        const countAfterSecond = Object.keys(second.snapshot.braces).length;

        assert.equal(
            countAfterSecond,
            countAfterFirst,
            `removeExistingBracing:false re-run must add 0 duplicate braces (before=${countAfterFirst}, after=${countAfterSecond})`,
        );
    } finally {
        updateGridSettings(prevGrid);
    }
});
