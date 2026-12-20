import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { collectFanShaftPoints, computeAutoSupportPlan, fanLeafToHost } from '../autoSupport/autoPlace';
import { getSnapshot, resetStore, resetKickstandsInState } from '../state';
import { setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';

/** The four gates a fanning leaf passes through, tested at the function itself. */

const MODEL = 'model-a';

/** A real built trunk plus the shaft-sample pool the loop would hand the fan. */
function scenario() {
    resetStore();
    resetKickstandsInState();
    initializeBVH();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);

    const { root, trunk } = buildTrunkData({
        tipPos: new THREE.Vector3(0, 0, 40),
        tipNormal: new THREE.Vector3(0, 0, 1),
        modelId: MODEL,
    });

    const base = getSnapshot() as unknown as Record<string, Record<string, unknown>>;
    const state = {
        ...base,
        roots: { ...base.roots, [root.id]: root },
        trunks: { ...base.trunks, [trunk.id]: trunk },
    } as never;

    const points = collectFanShaftPoints(state);
    assert.ok(points.length > 0, 'a built trunk must offer shaft samples');
    return { state, points, trunkId: (trunk as unknown as { id: string }).id };
}

/** 8mm reach, 45° from vertical — wide gates, so each failure is deliberate. */
function fan(state: unknown, points: unknown, target: THREE.Vector3) {
    return fanLeafToHost(
        { x: target.x, y: target.y, z: target.z },
        MODEL,
        points as never,
        new Set<string>(),
        'fan-test',
        8,
        2.5,
        45,
        12,
        state as never,
        undefined,
    );
}

test('a target beside the shaft, in reach and shallow, fans onto it', () => {
    const { state, points, trunkId } = scenario();
    const result = fan(state, points, new THREE.Vector3(2, 0, 34));

    assert.equal(result.ok, true, `expected a leaf, got ${JSON.stringify(result)}`);
    if (result.ok) {
        assert.equal(result.hostId, trunkId, 'it attaches to the trunk that was there');
    }
});

test('beyond the radius the answer is noHost, not a distant leaf', () => {
    const { state, points } = scenario();
    const result = fan(state, points, new THREE.Vector3(30, 0, 34));

    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'noHost');
});

/**
 * One sample, at a chosen place. Isolation matters here: the fan takes the
 * STEEPEST valid sample, so a scene with several samples reports whichever
 * failure the LAST one hit — a real trunk has samples the target can reach
 * legally, which silently swallows the gate under test.
 */
function singleSampleAt(points: unknown, pos: { x: number; y: number; z: number }) {
    const [template] = points as Array<Record<string, unknown>>;
    return [{ ...template, pos }];
}

test('a target level with its only shaft sample is refused as sameZ', () => {
    const { state, points } = scenario();
    const pool = singleSampleAt(points, { x: 1, y: 0, z: 34 });
    const result = fan(state, pool, new THREE.Vector3(1, 0, 34));

    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'sameZ');
});

test('a sample just above the target is sameZ too — a leaf may not hang down', () => {
    const { state, points } = scenario();
    const pool = singleSampleAt(points, { x: 1, y: 0, z: 34.2 });
    const result = fan(state, pool, new THREE.Vector3(1, 0, 34));

    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'sameZ');
});

test('a too-steep LEAF is refused as angle', () => {
    const { state, points } = scenario();
    // 5mm out, only 0.5mm up: 84° from vertical, far outside a 45° cone.
    // The span is deliberately kept under MAX_LEAF_SPAN_BEFORE_BRANCH_MM —
    // a longer one takes the BRANCH path, which has its own angle gate further
    // down, and the leaf gate under test would then never be the thing refusing.
    const pool = singleSampleAt(points, { x: 0, y: 0, z: 34 });
    const result = fan(state, pool, new THREE.Vector3(5, 0, 34.5));

    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'angle');
});

test('a too-steep BRANCH is refused as angle too — the span decides which gate runs', () => {
    const { state, points } = scenario();
    // Past the span limit (so the branch path runs) but inside the cone that
    // gate 1 measures, so gate 1 passes it through and the DEPARTURE angle is
    // what refuses. Pushing it further out just trips gate 1 instead.
    const pool = singleSampleAt(points, { x: 0, y: 0, z: 30 });
    const result = fan(state, pool, new THREE.Vector3(5, 0, 35.1));

    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'angle');
});

test('a sample in reach at a legal angle is accepted, so the gates above are not blanket refusals', () => {
    const { state, points } = scenario();
    const pool = singleSampleAt(points, { x: 0, y: 0, z: 30 });
    const result = fan(state, pool, new THREE.Vector3(2, 0, 34));

    assert.equal(result.ok, true, `expected a leaf, got ${JSON.stringify(result)}`);
});

test('the grid-host radius is stricter than the island-host radius', () => {
    const { state, points, trunkId } = scenario();
    // Same target, but the host is declared a GRID host: 2.5mm instead of 8mm.
    const result = fanLeafToHost(
        { x: 4, y: 0, z: 34 },
        MODEL,
        points as never,
        new Set([trunkId]),
        'fan-test',
        8,
        2.5,
        45,
        12,
        state as never,
        undefined,
    );

    assert.equal(result.ok, false, 'a grid host must not accept a 4mm fan');
    if (!result.ok) assert.equal(result.reason, 'noHost');
});

test('off-grid placement honors leafFanMaxAngleDeg without clamping to grid.minBranchAngleDeg', () => {
    const hostIsland: DetectedIsland = {
        id: 'host-primary',
        source: 'voxel',
        contact: new THREE.Vector3(0, 0, 20),
        baseZ: 20,
        areaMm2: 30,
        layerSpan: [0, 400],
    };
    // At (3.3, 0, 6.0), even the lowest shaft sample above root top (~1.5-2.0mm)
    // requires ~37-41° from vertical: legal under leafFanMaxAngleDeg=45°,
    // refused under a 30° (= 90 - 60) grid branch-angle clamp.
    const subThresholdOverhang: DetectedIsland = {
        id: 'overhang-fan-target',
        source: 'overhang',
        contact: new THREE.Vector3(3.3, 0, 6.0),
        baseZ: 6.0,
        areaMm2: 4,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([
            { x: 3.3, y: 0, z: 6.0 },
            { x: 3.55, y: 0, z: 6.0 },
            { x: 3.3, y: 0.25, z: 6.0 },
            { x: 3.55, y: 0.25, z: 6.0 },
        ]),
    };

    resetStore();
    resetKickstandsInState();
    initializeBVH();
    const offGridSettings = createDefaultSettings();
    offGridSettings.grid.enabled = false;
    offGridSettings.grid.minBranchAngleDeg = 60;
    setSettings(offGridSettings);

    const offGridPlan = computeAutoSupportPlan(
        [hostIsland, subThresholdOverhang],
        MODEL,
        { leafFanMaxAngleDeg: 45, debugSkipAutoBracing: true, stabilizationEnabled: false },
    );
    assert.ok(offGridPlan, 'off-grid plan computed');
    assert.ok(offGridPlan.result.placed.leaf >= 1, `expected off-grid ~38° fan leaf to place, got ${JSON.stringify(offGridPlan.result.placed)}`);
    assert.equal(offGridPlan.analytics.placement?.fanRefusals?.angle, undefined, 'off-grid fan must not refuse with angle');

    resetStore();
    resetKickstandsInState();
    const onGridSettings = createDefaultSettings();
    onGridSettings.grid.enabled = true;
    onGridSettings.grid.minBranchAngleDeg = 60;
    setSettings(onGridSettings);

    const onGridPlan = computeAutoSupportPlan(
        [hostIsland, subThresholdOverhang],
        MODEL,
        {
            structureStyle: 'lattice',
            latticeSpacingMm: onGridSettings.grid.spacingMm,
            leafFanMaxAngleDeg: 45,
            debugSkipAutoBracing: true,
            stabilizationEnabled: false,
        },
    );
    assert.ok(onGridPlan, 'grid-enabled plan computed');
    assert.equal(onGridPlan.result.placed.leaf, 0, 'lattice mode enforces 90 - minBranchAngleDeg = 30° cap');
});

function createSpyBaffleMesh(baffle: { x: number; z: number; sx: number; sy: number; sz: number }): {
    mesh: THREE.Mesh;
    getCenterUpDiscCasts: () => number;
    getTotalRaycasts: () => number;
    resetCounts: () => void;
} {
    const targetCeiling = new THREE.BoxGeometry(2, 2, 2).translate(2.5, 0, 35);
    const baffleBox = new THREE.BoxGeometry(baffle.sx, baffle.sy, baffle.sz).translate(baffle.x, 0, baffle.z);
    const merged = mergeGeometries([targetCeiling, baffleBox]);
    assert.ok(merged, 'merged baffle geometry');
    accelerateGeometry(merged);
    const mesh = new THREE.Mesh(merged);
    mesh.updateMatrixWorld(true);

    let centerUpDiscCasts = 0;
    let totalRaycasts = 0;
    const origRaycast = mesh.raycast.bind(mesh);
    mesh.raycast = (raycaster, intersects) => {
        totalRaycasts += 1;
        const o = raycaster.ray.origin;
        const d = raycaster.ray.direction;
        if (
            Math.abs(o.x - 2.5) < 1e-6
            && Math.abs(o.y) < 1e-6
            && Math.abs(o.z - 32) < 1e-6
            && Math.abs(d.x) < 1e-6
            && Math.abs(d.y) < 1e-6
            && Math.abs(d.z - 1) < 1e-6
        ) {
            centerUpDiscCasts += 1;
        }
        origRaycast(raycaster, intersects);
    };

    return {
        mesh,
        getCenterUpDiscCasts: () => centerUpDiscCasts,
        getTotalRaycasts: () => totalRaycasts,
        resetCounts: () => {
            centerUpDiscCasts = 0;
            totalRaycasts = 0;
        },
    };
}

test('1F: fanLeafToHost resolves target surface normal once across primary and fallback sample retries', () => {
    const { state, points } = scenario();
    const [template] = points as Array<Record<string, unknown>>;
    const pool = [29.5, 29.6, 29.7, 29.8, 29.9].map((z) => ({
        ...template,
        pos: { x: 0, y: 0, z },
    }));
    const target = { x: 2.5, y: 0, z: 34 };

    // 1. Blocked primary (5 branch attempts) + fallback (5 slim-leaf attempts):
    //    target normal is invariant across all 10 probes, so only 1 center-up disc cast runs.
    const blockedSpy = createSpyBaffleMesh({ x: 1.25, z: 31.85, sx: 1.0, sy: 2.0, sz: 1.6 });
    const blockedRes = fanLeafToHost(
        target,
        MODEL,
        pool as never,
        new Set<string>(),
        'fan-1f-blocked',
        8,
        2.5,
        45,
        12,
        state as never,
        blockedSpy.mesh,
    );
    assert.equal(blockedRes.ok, false);
    if (!blockedRes.ok) assert.equal(blockedRes.reason, 'blocked');
    assert.equal(
        blockedSpy.getCenterUpDiscCasts(),
        1,
        'invariant resolveSurfaceNormal must execute once across all primary + fallback samples',
    );

    // 2. 0-pool early exit: no sample clears initial filter -> 0 raycasts.
    blockedSpy.resetCounts();
    const noHostRes = fanLeafToHost(
        { x: 30, y: 0, z: 34 },
        MODEL,
        pool as never,
        new Set<string>(),
        'fan-1f-nohost',
        8,
        2.5,
        45,
        12,
        state as never,
        blockedSpy.mesh,
    );
    assert.equal(noHostRes.ok, false);
    if (!noHostRes.ok) assert.equal(noHostRes.reason, 'noHost');
    assert.equal(blockedSpy.getCenterUpDiscCasts(), 0, '0-pool exit must cast 0 center-up disc rays');
    assert.equal(blockedSpy.getTotalRaycasts(), 0, '0-pool exit must trigger 0 total raycasts');

    // 3. Partial baffle: deepest/steepest samples (29.5, 29.6) hit the lowered baffle while a shallower
    //    sample (29.7) clears, attaching with only 1 resolveSurfaceNormal disc cast.
    const partialSpy = createSpyBaffleMesh({ x: 1.25, z: 31.4, sx: 0.4, sy: 2.0, sz: 0.2 });
    const partialRes = fanLeafToHost(
        target,
        MODEL,
        pool as never,
        new Set<string>(),
        'fan-1f-partial',
        8,
        2.5,
        45,
        12,
        state as never,
        partialSpy.mesh,
    );
    assert.equal(partialRes.ok, true, `expected shallower sample to clear lowered baffle, got ${JSON.stringify(partialRes)}`);
    if (partialRes.ok) {
        const knots = Object.values((partialRes.draft as unknown as { knots: Record<string, { id: string; pos: { z: number } }> }).knots);
        const attachedKnot = knots.find((k) => k.id.startsWith('fan-1f-partial'));
        assert.ok(attachedKnot && attachedKnot.pos.z > 29.5, `expected retry past blocked 29.5 sample, got ${JSON.stringify(attachedKnot)}`);
    }
    assert.equal(partialSpy.getCenterUpDiscCasts(), 1, 'partial baffle attach resolves surface normal once');
});

