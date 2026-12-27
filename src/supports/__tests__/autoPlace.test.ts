import { footprintFromPoints, footprintX, footprintY, footprintZ } from '@/volumeAnalysis/Islands/voxelFootprint';
/** No auto leaf may be a tapered spike: past the branch threshold it must be a
 *  branch, whichever surface its tip touches and whichever pass attached it. */
function assertNoLeafPastBranchThreshold(): void {
    for (const leaf of Object.values(getSnapshot().leaves)) {
        const knot = leaf.parentKnotId ? getSnapshot().knots[leaf.parentKnotId] : undefined;
        const tip = leaf.contactCone?.pos;
        if (!knot || !tip) continue;
        const spanMm = Math.hypot(tip.x - knot.pos.x, tip.y - knot.pos.y, tip.z - knot.pos.z);
        assert.ok(spanMm <= 6.01,
            `leaf ${leaf.id} spans ${spanMm.toFixed(1)}mm — past the branch threshold, it must be a branch`);
    }
}

import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clearHistory, getUndoCount, redo, undo, registerHistoryHandler } from '../../history/historyStore';
import { SUPPORT_AUTO_PLACE } from '../history/actionTypes';
import { registerSupportHistoryHandlers } from '../history/useSupportHistoryHandlers';
import { computeAutoSupportPlan, commitAutoPlacePlan, runAutoPlace, syncContactConeDiameters } from '../autoSupport/autoPlace';
import { collectSupportTips } from '../autoSupport/coverage';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { buildStick } from '../SupportTypes/Stick/stickBuilder';
import { createOwnedDraft, draftAddEntity, isOwnedDraft, sealOwnedDraft } from '../autoSupport/supportDraft';
import type { AutoSupportPlan } from '../autoSupport/types';
import { modelMeshKey, runAutoPlaceRequest, serializeIsland, serializeModelMesh } from '../autoSupport/autoPlace.worker.shared';
import { setModelMesh } from '../autoSupport/meshStore';
import { resetStore, getSnapshot, setSnapshot, resetKickstandsInState, getSupportTypeOf } from '../state';
import { initializeBVH, accelerateGeometry } from '@/utils/bvh';
import { indexedPositionOnly } from '@/utils/__tests__/helpers/indexedGeometryFixtures';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import { isShaftBlocked } from '../PlacementLogic/CollisionAvoidance';
import { getSettings, setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { createPreset, deletePreset } from '../Settings/presets';
import { getContactConeLowestZ } from '../SupportPrimitives/ContactCone/contactConeUtils';
import { corpusEntry } from '../../../scripts/bench-auto-support-corpus';
import {
    contactBridgeTypes,
    createEmptySupportCollections,
    defaultPlacementToolTypeId,
    getSupportTypeDescriptor,
    selectTypeForPlacement,
} from '../supportTypeRegistry';
import { entitiesIn, keyOf } from './helpers/typeCollections';
import type { Knot, SupportEntityAny, SupportState } from '../types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeIsland(id: string, x: number, y: number, z: number, areaMm2: number): DetectedIsland {
    return {
        id,
        source: 'voxel',
        contact: new THREE.Vector3(x, y, z),
        baseZ: z,
        areaMm2,
        layerSpan: [0, Math.round(z / 0.05)],
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('runAutoPlace places standalone trunks and pushes an undoable history entry', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    const islands = [
        makeIsland('i1', 0, 0, 20, 0.5),
        makeIsland('i2', 8, 0, 30, 0.5),
    ];

    const captured: Array<{ type: string; payload?: unknown }> = [];
    const unregisterCapture = registerHistoryHandler(SUPPORT_AUTO_PLACE, (action) => {
        captured.push(action);
        return true;
    });

    const result = runAutoPlace(islands, 'model-a');

    assert.equal(result.placed.trunk, 2, 'both islands become trunks');
    assert.equal(result.rejectedCandidates, 0);
    assert.equal(result.changed, true);

    const snapshot = getSnapshot();
    const kickstandCount = Object.keys(snapshot.kickstands).length;
    assert.equal(Object.keys(snapshot.trunks).length, 2, 'two trunks committed to the store');
    assert.ok(kickstandCount >= 1, 'two collinear tall trunks (>=15mm) receive auto-generated kickstands');
    assert.equal(Object.keys(snapshot.roots).length, 2 + kickstandCount, 'trunk and kickstand roots committed');

    // The run must be undoable as one entry.
    undo();
    assert.equal(captured.length, 1, 'SUPPORT_AUTO_PLACE handler ran on undo');
    assert.equal(captured[0].type, SUPPORT_AUTO_PLACE);
    const payload = captured[0].payload as { changes: { key: string; before: unknown }[] };
    assert.equal(payload.changes.filter((c) => c.key === 'trunks' && c.before === undefined).length, 2, 'payload carries the two added trunks');
    assert.equal(Object.keys(getSnapshot().trunks).length, 0, 'undo restores the empty pre-run snapshot');
    assert.equal(Object.keys(getSnapshot().kickstands).length, 0, 'undo removes auto-generated kickstands');
    assert.equal(Object.keys(getSnapshot().roots).length, 0, 'undo removes all committed roots');

    unregisterCapture();
    disposeHandlers();
    setModelMesh('model-a', null);
});

test('runAutoPlace resolves the underside surface normal from the mesh', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // Box 10x10x10, translated so its underside sits at z = 20, normal (0,0,-1).
    initializeBVH();
    const geometry = new THREE.BoxGeometry(10, 10, 10);
    geometry.translate(0, 0, 25);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    setModelMesh('model-a', mesh);

    const islands = [makeIsland('i1', 0, 0, 20, 0.5)];
    const result = runAutoPlace(islands, 'model-a', { debugSkipAutoBracing: true, stabilizationEnabled: false });

    assert.equal(result.placed.trunk, 1, 'underside island places a trunk');

    const snapshot = getSnapshot();
    const trunk = Object.values(snapshot.trunks)[0];
    assert.ok(trunk, 'trunk exists');
    const cone = trunk.contactCone;
    assert.ok(cone?.pos, 'contact cone exists');
    assert.ok(Math.abs(cone.pos.z - 20) < 0.6, `tip sits on the underside (z=${cone.pos.z.toFixed(2)}, expected ~20)`);
    const normal = cone.normal ?? cone.surfaceNormal;
    assert.ok(normal, 'cone normal exists');
    assert.ok(normal.z < 0, `underside normal points down (z=${normal.z.toFixed(3)})`);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace grids a large flat region at fixed density (uniform distribution)', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // 20×20 flat underside: above the threshold → the unified fixed-density
    // grid (boundary ring + lattice infill), no anchor selection involved.
    const contactVoxels: { x: number; y: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            contactVoxels.push({ x, y });
        }
    }
    const facet: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 6.5),
        baseZ: 6.5,
        areaMm2: 400,
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    const result = runAutoPlace([facet], 'model-a', { debugSkipAutoBracing: true });

    assert.ok(result.placed.trunk >= 15 && result.placed.trunk <= 120,
        `placed ${result.placed.trunk} chunk hosts for ~200 tips (consolidated into trees)`);
    assert.ok(result.placed.leaf >= 50,
        `consolidated into fan leaves (${result.placed.leaf})`);
    assert.equal(result.placed.branch, 0,
        'flat underside leaves fan straight — no routed branches needed');

    const snapshot = getSnapshot();
    const trunks = Object.values(snapshot.trunks);
    assert.ok(trunks.length > 0 && trunks.some((t) => t.origin === 'overhang'),
        'chunk hosts carry the overhang origin (debug coloring)');
    assert.equal(Object.keys(snapshot.branches).length, 0,
        'no branches — the flat grid is a pure pillar forest');
    const trunkCount = Object.keys(snapshot.trunks).length;
    assert.equal(trunkCount, result.placed.trunk, 'trunks committed to the store');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace places grid trunks on a rotated mesh via the region normal', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    // Box rotated 30° about X: the underside face normal is (0, 0.5, -0.866)
    // and its surface Z varies with y. This is the exact case the generic
    // raycast got wrong (side face vs underside) — the region's own normal
    // must be used instead.
    const geometry = new THREE.BoxGeometry(20, 20, 20);
    geometry.rotateX(THREE.MathUtils.degToRad(30));
    geometry.translate(0, 0, 20);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld();
    setModelMesh('model-a', mesh);

    // Underside after rotateX(30) + translate(0,0,20): projected y in
    // [-3.66, 13.66], x in [-10, 10], surface z(y) = 0.577y + 8.45, normal
    // (0, 0.5, -sqrt(3)/2). (A plane through the cube's middle would put the
    // tips inside the model — the fixture must match the real face.)
    const normal = { x: 0, y: 0.5, z: -Math.sqrt(3) / 2 };
    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -3.66; y <= 13.66; y += 0.25) {
            contactVoxels.push({ x, y, z: 0.577 * y + 8.45 });
        }
    }
    const facet: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 5, 11.33),
        baseZ: 6.34,
        areaMm2: 400 * (Math.sqrt(3) / 2), // projected area ≈ 346
        surfaceNormal: normal,
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    const result = runAutoPlace([facet], 'model-a', { debugSkipAutoBracing: true, stabilizationEnabled: false });

    assert.ok(result.placed.trunk >= 10,
        `placed ${result.placed.trunk} grid trunks on the rotated face`);
    const nonDuplicateRejects = Object.entries(result.analytics?.rejectionReasons ?? {})
        .filter(([reason]) => reason !== 'already_supported')
        .reduce((sum, [, count]) => sum + count, 0);
    assert.equal(nonDuplicateRejects, 0,
        `no cone/trunk rejections: the region normal keeps the cone clear (got ${JSON.stringify(result.analytics?.rejectionReasons)})`);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace grids a huge steep flat the self-support angle calls self-supporting', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    // Box rotated 60° about X: the face is steeper than the 45° self-support
    // angle, so the angle rule alone leaves it bare. The Rust steep-flat pass
    // is what hands a patch this size over as an `overhang` region — a leaning
    // plate's whole face, the lever the part topples on. From there the
    // pipeline must grid it like any other region.
    const deg = 60;
    const geometry = new THREE.BoxGeometry(20, 20, 20);
    geometry.rotateX(THREE.MathUtils.degToRad(deg));
    geometry.translate(0, 0, 20);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld();
    setModelMesh('model-a', mesh);

    const rad = THREE.MathUtils.degToRad(deg);
    const normal = { x: 0, y: Math.sin(rad), z: -Math.cos(rad) };
    const yMin = -10 * Math.cos(rad) + 10 * Math.sin(rad);
    const yMax = 10 * Math.cos(rad) + 10 * Math.sin(rad);
    const zAt = (y: number) => Math.tan(rad) * y;
    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = yMin; y <= yMax; y += 0.25) {
            contactVoxels.push({ x, y, z: zAt(y) });
        }
    }
    const facet: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, (yMin + yMax) / 2, zAt((yMin + yMax) / 2)),
        baseZ: zAt(yMin),
        areaMm2: 400 * Math.cos(rad),
        surfaceNormal: normal,
        overhangAngleDeg: deg,
        // BoxGeometry group 5 (local −Z) → the 60° face after rotateX.
        triangleIds: [10, 11],
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    const result = runAutoPlace([facet], 'model-a', { debugSkipAutoBracing: true, stabilizationEnabled: false });

    // Off-grid chunk consolidation converts edge grid pillars into tree leaves.
    assert.ok((result.placed.trunk + result.placed.leaf + result.placed.branch) >= 15,
        `placed ${result.placed.trunk + result.placed.leaf + result.placed.branch} grid supports on the 60° face`);
    // Full fpMaxZ Phase 1c seed visibility (4A-2) plus mergeNearbyTrunkRoots cleanly
    // consolidates 17 face trunks onto ~10 shared host trunks (42 supports, 100% coverage).
    assert.ok(result.placed.trunk >= 8,
        `placed ${result.placed.trunk} grid trunks on the 60° face`);
    // Phase 1c now adds contacts against the measured break load, and this
    // synthetic facet is not marked `steepFlat`, so it is treated as a
    // formation overhang. A vertical pillar to the upper part of a 60° leaning
    // face can be blocked by the box itself; the trunk retry rescues what it
    // can, and the residual is a route failure, not the cone/attachment gate
    // this test guards. Keep the grid gates at zero and bound the route misses.
    assert.equal(result.analytics?.rejectionReasons.grid_reject_collision ?? 0, 0,
        'the region normal keeps grid attachments out of collision');
    assert.equal(result.analytics?.rejectionReasons.grid_reject_no_attachment ?? 0, 0,
        'no grid attachment is refused for the 60° normal');
    assert.ok((result.analytics?.rejectionReasons.trunk_build_error ?? 0) <= 2,
        `at most the traction adds fail trunk routing (${JSON.stringify(result.analytics?.rejectionReasons)})`);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('a steep flat with anchors gets a class-2 force-budget contact when its cells are over budget', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    const deg = 60;
    const geometry = new THREE.BoxGeometry(20, 20, 20);
    geometry.rotateX(THREE.MathUtils.degToRad(deg));
    geometry.translate(0, 0, 20);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld();
    setModelMesh('model-a', mesh);

    const rad = THREE.MathUtils.degToRad(deg);
    const normal = { x: 0, y: Math.sin(rad), z: -Math.cos(rad) };
    const yMin = -10 * Math.cos(rad) + 10 * Math.sin(rad);
    const yMax = 10 * Math.cos(rad) + 10 * Math.sin(rad);
    const zAt = (y: number) => Math.tan(rad) * y;
    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = yMin; y <= yMax; y += 0.25) {
            contactVoxels.push({ x, y, z: zAt(y) });
        }
    }
    const facet: DetectedIsland = {
        id: 'steep-anchored',
        source: 'overhang',
        contact: new THREE.Vector3(0, (yMin + yMax) / 2, zAt((yMin + yMax) / 2)),
        baseZ: zAt(yMin),
        areaMm2: 400 * Math.cos(rad),
        surfaceAreaMm2: 400,
        surfaceNormal: normal,
        overhangAngleDeg: deg,
        steepFlat: true,
        triangleIds: [10, 11],
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    // 5 MPa datasheet → 1 MPa support break: the anchoring contacts on the
    // steep face are over their break load, and their nearest down-facing
    // surface is the steep flat itself (class 2).
    const result = runAutoPlace(
        [facet],
        'model-a',
        { debugSkipAutoBracing: true },
        undefined,
        undefined,
        undefined,
        5,
    );

    const adds = result.analytics?.forestReport?.diagnostics?.forceBudgetAdds;
    assert.ok((result.placed.trunk + result.placed.branch + result.placed.leaf) > 0,
        'the steep flat is covered at all (anchors / grid)');
    assert.ok((adds?.augmentedAttempted ?? 0) > 0,
        `the over-budget face produced class-2 add points (${JSON.stringify(adds)})`);
    assert.ok((adds?.augmentedPlaced ?? 0) > 0,
        `at least one class-2 contact placed (${JSON.stringify(adds)})`);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('a run reports where its time went', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    const geometry = new THREE.BoxGeometry(20, 20, 20);
    geometry.rotateX(THREE.MathUtils.degToRad(30));
    geometry.translate(0, 0, 20);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld();
    setModelMesh('model-a', mesh);

    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -3.66; y <= 13.66; y += 0.25) {
            contactVoxels.push({ x, y, z: 0.577 * y + 8.45 });
        }
    }
    const facet: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 5, 11.33),
        baseZ: 6.34,
        areaMm2: 400 * (Math.sqrt(3) / 2),
        surfaceNormal: { x: 0, y: 0.5, z: -Math.sqrt(3) / 2 },
        triangleIds: [10, 11],
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
    let result: ReturnType<typeof runAutoPlace>;
    try {
        result = runAutoPlace([facet], 'model-a', { debugSkipAutoBracing: true, stabilizationEnabled: false });
    } finally {
        console.log = originalLog;
    }

    const timings = result.analytics?.timings;
    assert.ok(timings, 'the run reports timings');
    assert.ok(timings.totalMs > 0, `total is measured (got ${timings.totalMs})`);

    // The coarse breakdown, in the order the pipeline runs it.
    const labels = timings.phases.map((phase) => phase.label);
    const expected = [
        'candidates', 'dedup', 'support-filter', 'placement', 'consolidation', 'gap-fill',
        'analytics', 'fanning', 'surface-coverage', 'resize', 'report', 'bracing',
    ];
    assert.deepEqual(labels, expected, 'every phase is timed, in order');
    assert.ok(timings.phases.every((phase) => phase.durationMs >= 0), 'durations are real numbers');

    const line = logs.find((entry) => entry.includes('[AutoSupport] Timing:'));
    assert.ok(line, `the breakdown reaches the log (got ${logs.filter((l) => l.includes('Timing')).length} timing lines)`);
    assert.ok(line.includes('placement'), 'and it names the phases');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('elevated small overhang routes a trunk around the body instead of a culled pillar', () => {
    const cleanup = elevatedJawScenario(false);
    cleanup();
});

test('elevated small overhang also routes with the density grid enabled', () => {
    const cleanup = elevatedJawScenario(true);
    cleanup();
});

function elevatedJawScenario(gridEnabled: boolean): () => void {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    const previousSettings = getSettings();
    if (gridEnabled) {
        const settings = createDefaultSettings();
        settings.grid.enabled = true;
        settings.grid.spacingMm = 4;
        settings.autoSupport.structureStyle = 'lattice';
        settings.autoSupport.latticeSpacingMm = 4;
        setSettings(settings);
    }

    // Body slab spanning x ∈ [-20, 5], z ∈ [0, 10]; a small jaw chip (4×4×2)
    // overhangs PAST the body's top edge, underside at z = 16, centred at
    // x = 3.5 — its vertical drop pierces the body corner. The island is
    // small (2 mm²) and elevated: exactly the shape that used to bypass the
    // pathfinder as a "small island", get placed as a straight pillar, and
    // then be culled for piercing the mesh (Puck jaw/mouth).
    const body = new THREE.BoxGeometry(25, 20, 10);
    body.translate(-7.5, 0, 5);
    const jaw = new THREE.BoxGeometry(4, 4, 2);
    jaw.translate(3.5, 0, 17);
    const geometry = mergeGeometries([body, jaw])!;
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld();
    setModelMesh('model-a', mesh);

    const island = makeIsland('jaw', 3.5, 0, 16, 2);
    const result = runAutoPlace([island], 'model-a', { debugSkipAutoBracing: true });

    const snapshot = getSnapshot();
    const trunks = Object.values(snapshot.trunks);
    const jawTrunk = trunks.find((t) => t.contactCone && Math.abs(t.contactCone.pos.x - 3.5) < 1.5
        && Math.abs(t.contactCone.pos.y) < 1.5 && Math.abs(t.contactCone.pos.z - 16) < 1.5);
    assert.ok(jawTrunk, 'jaw tip is carried by a plate-rooted trunk');
    assert.equal(result.rejectedCandidates, 0,
        `nothing rejected (${result.rejectedCandidates})`);
    // The long-span bridge is the BRIDGING type whose contact-span rule is
    // unbounded above -- the registry's own way of saying it serves the spans
    // past the twig cutoff. Asked of the registry rather than named.
    const longBridgeTypeId = contactBridgeTypes().find(
        (typeId) => getSupportTypeDescriptor(typeId).placementRule?.maxMm === undefined,
    );
    assert.ok(longBridgeTypeId, 'a bridging type serves the long spans');
    assert.equal(result.placed[longBridgeTypeId], 0,
        'no cavity stick — the routed trunk made the bridge unnecessary');
    // The routed shaft must actually clear the body: every segment passes
    // the same post-thickening check the orphan cull applies.
    const root = snapshot.roots[jawTrunk!.rootId];
    assert.ok(root, 'trunk has a root');
    for (const seg of jawTrunk!.segments) {
        const start = seg.bottomJoint?.pos ?? root.transform.pos;
        const end = seg.topJoint?.pos;
        assert.ok(end, 'segment has endpoints');
        assert.equal(isShaftBlocked(start, end, (seg.diameter ?? 1) / 2 + 0.15, mesh), false,
            'routed shaft clears the mesh at cull clearance');
    }

    setModelMesh('model-a', null);
    if (gridEnabled) setSettings(previousSettings);
    disposeHandlers();
    return () => {};
}

test('runAutoPlace gap-fills under-covered regions (coverage convergence)', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // 20×20 facet at a SPARSE density (30 mm²/support → ~5.5mm spacing):
    // the initial grid's 3mm coverage discs leave bands uncovered, so the
    // convergence pass must add more trunks.
    const contactVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            contactVoxels.push({ x, y, z: 6.5 });
        }
    }
    const facet: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 6.5),
        baseZ: 6.5,
        areaMm2: 400,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    const result = runAutoPlace([facet], 'model-a', {
        debugSkipAutoBracing: true,
        areaPerSupportMm2: 30,
        gridAreaThresholdMm2: 25,
    });

    // Initial grid at 5.5mm spacing ≈ 16 points + gap-fill, then cluster-first
    // synthesis attaches contacts as leaves/branches onto shared trunks — assert TIPS preserved.
    assert.ok(result.placed.trunk + result.placed.branch + result.placed.leaf >= 20,
        `gap-fill + tree synthesis preserved tips (${result.placed.trunk}T + ${result.placed.branch}B + ${result.placed.leaf}L)`);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace gives small sub-threshold regions a single pillar', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // A compact 1.5×1.5 mm patch (2.25 mm², under the 4 mm² grid threshold and
    // 3 mm span gate) keeps the single-pillar path; no carpet for a patch this small.
    const contactVoxels: { x: number; y: number }[] = [];
    for (let x = -0.75; x <= 0.75; x += 0.25) {
        for (let y = -0.75; y <= 0.75; y += 0.25) {
            contactVoxels.push({ x, y });
        }
    }
    const foot: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 6.5),
        baseZ: 6.5,
        areaMm2: 2.25,
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    const result = runAutoPlace([foot], 'model-a', { debugSkipAutoBracing: true });

    assert.equal(result.placed.trunk, 1, 'sub-threshold patch → exactly one pillar');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('a sub-threshold overhang candidate past the leaf threshold becomes a pillar, not a spike', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // Trunk A (voxel island) at the origin; sub-threshold overhang o15 at (4.5,0,33)
    // has shortest legal 45° span hypot(4.5, 4.5) = 6.36 mm (> 5.9 mm fallback cap),
    // so it must promote to a real hosted branch (or pillar), never a 6+ mm tapered spike.
    const result = runAutoPlace(
        [
            makeIsland('A', 0, 0, 40, 30),
            {
                id: 'o15',
                source: 'overhang',
                contact: new THREE.Vector3(4.5, 0, 33),
                baseZ: 33,
                areaMm2: 2.0,
                contactVoxels: footprintFromPoints([
                    { x: 4.25, y: -0.25 }, { x: 4.5, y: -0.25 }, { x: 4.75, y: -0.25 },
                    { x: 4.25, y: 0 }, { x: 4.5, y: 0 }, { x: 4.75, y: 0 },
                    { x: 4.25, y: 0.25 }, { x: 4.5, y: 0.25 }, { x: 4.75, y: 0.25 },
                ]),
            },
        ],
        'model-a',
        { debugSkipAutoBracing: true },
    );

    assertNoLeafPastBranchThreshold();
    assert.equal(result.placed.leaf, 0, 'no leaf cone: the span is past the threshold');
    assert.equal(result.placed.trunk + result.placed.branch, 2, 'both contacts get real shaft supports');
    assert.equal(result.placed.trunk, 1, 'A stands on the plate');
    assert.equal(result.placed.branch, 1, 'o15 promotes to a hosted branch off A');

    // Both contacts are still supported — the pillar is a real support, not a drop.
    assert.ok((result.analytics?.areaCoverage ?? 0) >= 0.99, 'both contacts are supported');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace falls back to a standalone trunk when no fan host exists', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // 20 mm from any shaft: beyond both fan and merge reach — the sub-threshold
    // overhang keeps a standalone trunk so the surface is still supported.
    const result = runAutoPlace(
        [
            makeIsland('A', 0, 0, 40, 30),
            {
                id: 'o20',
                source: 'overhang',
                contact: new THREE.Vector3(20, 0, 30),
                baseZ: 30,
                areaMm2: 2.0,
                contactVoxels: footprintFromPoints([{ x: 19.75, y: 0 }, { x: 20, y: 0 }, { x: 20.25, y: 0 }]),
            },
        ],
        'model-a',
        { debugSkipAutoBracing: true },
    );

    assert.equal(result.placed.trunk, 2, 'far overhang keeps its standalone trunk (coverage)');

    const placement = result.analytics?.placement;
    assert.equal(placement?.hostsByKind.standalone, 2, 'both became standalone trunks');
    assert.deepEqual(placement?.fanRefusals, { noHost: 1 }, 'o20 found no shaft within the fan radius');
    assert.deepEqual(placement?.mergeRefusals, { noHost: 2 }, 'neither had a host within the merge radius');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace dispatches by shape: planar → grid, organic → Poisson', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // Planar anchor facet at the origin (flat voxels) — lowest cluster, planar
    // → dynamic grid at anchor density.
    const planarVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            planarVoxels.push({ x, y, z: 6.5 });
        }
    }
    const planar: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 6.5),
        baseZ: 6.5,
        areaMm2: 400,
        contactVoxels: footprintFromPoints(planarVoxels),
    };

    // Curved region (z = 6.5 + x²/20) offset far away, higher cluster →
    // organic → Poisson disk.
    const curvedVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = 30; x <= 50; x += 0.25) {
        for (let y = 30; y <= 50; y += 0.25) {
            curvedVoxels.push({ x, y, z: 25 + ((x - 40) * (x - 40)) / 20 });
        }
    }
    const organic: DetectedIsland = {
        id: 'o1',
        source: 'overhang',
        contact: new THREE.Vector3(40, 40, 25),
        baseZ: 25,
        areaMm2: 400,
        contactVoxels: footprintFromPoints(curvedVoxels),
    };

    const result = runAutoPlace([planar, organic], 'model-a', { debugSkipAutoBracing: true });

    assert.ok((result.analytics?.placement?.hostsByKind.gridInfill ?? 0) > 0,
        'both regions place via the unified grid distribution');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace does not duplicate a pillar on top of an existing island trunk', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // Island trunk A at the origin (voxel, high area → placed first); a
    // curved overhang wraps around it — the distributed point at the shaft
    // must not become a second pillar on the same spot.
    const curvedVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            curvedVoxels.push({ x, y, z: 33 + (x * x) / 20 });
        }
    }
    const result = runAutoPlace(
        [
            makeIsland('A', 0, 0, 40, 400),
            {
                id: 'o0',
                source: 'overhang',
                contact: new THREE.Vector3(0, 0, 33),
                baseZ: 33,
                areaMm2: 400,
                contactVoxels: footprintFromPoints(curvedVoxels),
            },
        ],
        'model-a',
        // Explicit density: the assertion is about fanning geometry, not the
        // preset density default — keep the layout stable across preset bumps.
        { debugSkipAutoBracing: true, areaPerSupportMm2: 8 },
    );

    assert.ok(result.placed.trunk >= 10, 'the organic region places its own pillar set');

    const snapshot = getSnapshot();
    const aTrunkRoot = Object.values(snapshot.roots).find(
        (r) => Math.abs(r.transform.pos.x) < 1 && Math.abs(r.transform.pos.y) < 1,
    );
    assert.ok(aTrunkRoot, 'island A keeps its own root at the origin');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace keeps a later-placed island trunk independent of the surrounding grid', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // The distributed grid places FIRST (low z → high priority); the tiny
    // island A places AFTER. A must stand as its own trunk, not be absorbed
    // by a neighbouring pillar.
    const curvedVoxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            curvedVoxels.push({ x, y, z: 25 + (x * x) / 20 });
        }
    }
    const result = runAutoPlace(
        [
            {
                id: 'o0',
                source: 'overhang',
                contact: new THREE.Vector3(0, 0, 25),
                baseZ: 25,
                areaMm2: 400,
                contactVoxels: footprintFromPoints(curvedVoxels),
            },
            makeIsland('A', 2.5, 0, 30, 0.5),
        ],
        'model-a',
        // Explicit density: the assertion is about consolidation geometry, not
        // the preset density default — keep the layout stable across bumps.
        { debugSkipAutoBracing: true, areaPerSupportMm2: 8 },
    );

    const snapshot = getSnapshot();
    const rootsNearA = Object.values(snapshot.roots).filter(
        (r) => Math.abs(r.transform.pos.x - 2.5) < 0.5 && Math.abs(r.transform.pos.y) < 0.5,
    );
    assert.equal(rootsNearA.length, 1, 'island A stands as its own trunk (did not merge into a pillar)');

    const aTrunk = Object.values(snapshot.trunks).find((t) => {
        const r = snapshot.roots[t.rootId];
        return r && Math.abs(r.transform.pos.x - 2.5) < 0.5 && Math.abs(r.transform.pos.y) < 0.5;
    });
    assert.ok(aTrunk, 'island A is the host');
    const leavesOnA = Object.values(snapshot.leaves).filter((l) => {
        const k = snapshot.knots[l.parentKnotId];
        return k && (k.parentShaftId === aTrunk?.id || !!aTrunk?.segments.some((s) => s.id === k.parentShaftId));
    });
    assert.ok(rootsNearA.length === 1, 'island A remains the only root at its position');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace merges with a steep knot, not at the host junction', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // Island A sits 1.5 mm from trunk B's 40 mm shaft with its tip 1 mm
    // below B's tip. (Kept clear of the dedup influence disc so A survives
    // as its own candidate.) The old code knotted at B's junction (top
    // joint) — a shallow branch; the first steep fix snapped to the DEEPEST
    // qualifying sample (kZ≈28, a near-parallel "floating" leaf); the knot
    // must now be the HIGHEST sample meeting the 60°-above-horizontal
    // minimum (kZ≈37). B places first (higher Z → higher priority) and
    // stands alone; A then merges into B as a steep leaf.
    const result = runAutoPlace(
        [
            makeIsland('A', 1.5, 0, 40, 60),
            makeIsland('B', 0, 0, 41, 16),
        ],
        'model-a',
        { debugSkipAutoBracing: true,  },
    );

    assert.equal(result.placed.trunk, 1, 'one trunk — the merge never builds a second');
    assert.ok(result.placed.leaf >= 1, 'A attached as a leaf');

    const snapshot = getSnapshot();
    const attachKnot = Object.values(snapshot.knots).find(
        (k) => k.id.startsWith('auto-merge-') || k.id.startsWith('auto-cluster-'),
    );
    assert.ok(attachKnot, 'attachment knot exists');
    assert.ok(attachKnot.pos.z >= 32 && attachKnot.pos.z <= 39.0,
        `knot snapped to a high steep-rise sample, not the base (kZ=${attachKnot.pos.z.toFixed(1)})`);

    const leaf = Object.values(snapshot.leaves).find((l) => l.origin === 'island');
    assert.ok(leaf, 'attached leaf carries the island origin');

    const placement = result.analytics?.placement;
    // The anchor island places first with no host; the clustered neighbor then
    // attaches directly onto it without building a second trunk.
    assert.deepEqual(placement?.mergeRefusals, { noHost: 1 }, 'only the anchor island lacks a host');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace places low undersides as a standalone pillar forest', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // Two low overhang patches: o0 (flat 8×8 grid, above threshold) gets the
    // fixed-density grid and consolidates into chunk trees; o15 is a 0.5×0.5 mm
    // sub-threshold sliver far from o0 — a single standalone pillar.
    const contactVoxels: { x: number; y: number }[] = [];
    for (let x = -4; x <= 4; x += 0.25) {
        for (let y = -4; y <= 4; y += 0.25) {
            contactVoxels.push({ x, y });
        }
    }
    const result = runAutoPlace(
        [
            {
                id: 'o0', source: 'overhang',
                contact: new THREE.Vector3(0, 0, 6.5), baseZ: 6.5,
                areaMm2: 64, contactVoxels: footprintFromPoints(contactVoxels),
            },
            {
                id: 'o15', source: 'overhang',
                contact: new THREE.Vector3(14, 0, 8), baseZ: 8,
                areaMm2: 2.0,
                contactVoxels: footprintFromPoints([
                    { x: 13.75, y: -0.25 }, { x: 14, y: -0.25 }, { x: 14.25, y: -0.25 },
                    { x: 13.75, y: 0 }, { x: 14, y: 0 }, { x: 14.25, y: 0 },
                    { x: 13.75, y: 0.25 }, { x: 14, y: 0.25 }, { x: 14.25, y: 0.25 },
                ]),
            },
        ],
        'model-a',
        { debugSkipAutoBracing: true },
    );

    const snapshot = getSnapshot();
    const trunks = Object.values(snapshot.trunks);
    assert.ok(trunks.some((t) => t.origin === 'overhang'), 'chunk hosts carry the overhang origin');
    assert.ok(trunks.some((t) => t.origin === 'standalone'),
        'the isolated o15 sliver keeps its own standalone pillar');
    assert.ok(result.placed.leaf >= 5,
        `o0 consolidates into fan leaves (${result.placed.leaf})`);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('runAutoPlace with no viable candidates returns changed=false and pushes nothing', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();

    const result = runAutoPlace([], 'model-a');
    assert.equal(result.changed, false);
    assert.equal(Object.keys(getSnapshot().trunks).length, 0);
});

/**
 * A punched drain hole above an interior contact used to delete the support:
 * the upward contact ray escaped through the hole and the downward fallback
 * landed on the cavity floor with a flipped normal, so the candidate was
 * rejected and the cavity ceiling ended up unsupported. The resolver now
 * steps a small disc around the tip before falling back.
 */
test('a punched hole above a cavity ceiling does not delete its support', () => {
    // The types that bridge model-to-model, in registry order; each keeps its
    // entities in its own collection.
    const bridgeTypeIds = contactBridgeTypes();

    const buildShell = (ceilingHoleMm: number | null): THREE.Mesh => {
        const box = (w: number, h: number, d: number, x: number, y: number, z: number) => {
            const g = new THREE.BoxGeometry(w, h, d);
            g.translate(x, y, z);
            return g;
        };
        // Interior cavity x,y ∈ (-8,8), z ∈ (2,10); ceiling at z ∈ (10,12).
        const parts: THREE.BufferGeometry[] = [
            box(2, 20, 12, -9, 0, 6),
            box(2, 20, 12, 9, 0, 6),
            box(20, 2, 12, 0, -9, 6),
            box(20, 2, 12, 0, 9, 6),
            box(20, 20, 2, 0, 0, 1),
        ];
        if (ceilingHoleMm === null) {
            parts.push(box(20, 20, 2, 0, 0, 11));
        } else {
            const piece = (20 - ceilingHoleMm) / 2;
            parts.push(box(piece, 20, 2, -(ceilingHoleMm + piece) / 2, 0, 11));
            parts.push(box(piece, 20, 2, (ceilingHoleMm + piece) / 2, 0, 11));
        }
        const geometry = mergeGeometries(parts)!;
        accelerateGeometry(geometry);
        const mesh = new THREE.Mesh(geometry);
        mesh.updateMatrixWorld();
        return mesh;
    };

    const run = (ceilingHoleMm: number | null) => {
        resetStore();
        resetKickstandsInState();
        clearHistory();
        const disposeHandlers = registerSupportHistoryHandlers();
        initializeBVH();
        setModelMesh('model-a', buildShell(ceilingHoleMm));

        const result = runAutoPlace([makeIsland('ceiling', 0, 0, 10, 16)], 'model-a', {
            debugSkipAutoBracing: true,
            stabilizationEnabled: false,
        });
        const snapshot = getSnapshot();
        // Every bridging type's own collection, walked from the registry: a
        // third bridge added later is picked up without touching this test.
        const bridges = bridgeTypeIds.flatMap(
            (typeId) => entitiesIn<SupportEntityAny>(snapshot, keyOf(typeId)),
        );
        const contacts = bridges.flatMap((b) => [
            'contactConeA' in b ? b.contactConeA?.pos : undefined,
            'contactConeB' in b ? b.contactConeB?.pos : undefined,
            'contactDiskA' in b ? b.contactDiskA?.pos : undefined,
            'contactDiskB' in b ? b.contactDiskB?.pos : undefined,
        ]).filter((p): p is { x: number; y: number; z: number } => Boolean(p));

        setModelMesh('model-a', null);
        disposeHandlers();
        return { result, contacts, bridges };
    };

    const sealed = run(null);
    assert.equal(sealed.contacts.length, 2, 'sealed cavity: one bridge between ceiling and floor');
    // Summed over every bridging type the registry declares.
    const bridgePlacements = bridgeTypeIds.reduce(
        (total, typeId) => total + (sealed.result.placed[typeId] ?? 0),
        0,
    );
    assert.equal(
        bridgePlacements,
        sealed.bridges.length,
        `every bridge is counted (${sealed.bridges.map((b) => b.id).join(', ')})`,
    );

    const punched = run(4);
    assert.equal(punched.result.rejectedCandidates, 0,
        `punched ceiling: the contact is not rejected (${punched.result.rejectedCandidates})`);
    assert.equal(punched.contacts.length, 2, 'punched ceiling: the bridge is still placed');
    const roofContact = punched.contacts.reduce((top, p) => (p.z > top.z ? p : top));
    assert.ok(Math.abs(roofContact.z - 10) < 0.6,
        `the contact stays on the ceiling, not on the far side (z=${roofContact.z.toFixed(2)})`);
});

/**
 * A sealed cavity whose floor is within the stick/twig cutoff: the trunk cannot
 * reach the plate, so the contact is bridged to the cavity floor just below it.
 * A bridge that short is a twig.
 */
test('a short cavity bridge is built as a twig and counted', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    const box = (w: number, h: number, d: number, x: number, y: number, z: number) => {
        const g = new THREE.BoxGeometry(w, h, d);
        g.translate(x, y, z);
        return g;
    };
    // Interior cavity x,y ∈ (-8,8), z ∈ (2,6); floor top at z=2, ceiling
    // underside at z=6 — a 4mm span, inside the 5mm stick/twig cutoff.
    const geometry = mergeGeometries([
        box(2, 20, 12, -9, 0, 3),
        box(2, 20, 12, 9, 0, 3),
        box(20, 2, 12, 0, -9, 3),
        box(20, 2, 12, 0, 9, 3),
        box(20, 20, 2, 0, 0, 1),
        box(20, 20, 2, 0, 0, 7),
    ])!;
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld();
    setModelMesh('model-a', mesh);

    const result = runAutoPlace([makeIsland('ceiling', 0, 0, 6, 16)], 'model-a', {
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
    });

    const snapshot = getSnapshot();
    assert.equal(Object.keys(snapshot.twigs).length, 1, 'the short span bridges as a twig');
    assert.equal(result.placed.twig, 1, 'the placed twig is counted');
    assert.equal(result.changed, true, 'a twig-only run is a change');

    // The diagnostic names the type that bridged, so a bridging type added
    // later is reported without touching the auto-place pass.
    const fallbacks = result.analytics?.forestReport?.diagnostics?.cavityFallbacks ?? [];
    assert.equal(fallbacks.length, 1, 'the bridge is reported as a cavity fallback');
    assert.equal(fallbacks[0]?.kind, 'twig', 'reported under the type that built it');

    setModelMesh('model-a', null);
    disposeHandlers();
});

/**
 * The contact cone is clamped toward the surface normal, so a branch can pass
 * the knot→tip gate and still run out of its host nearly level, bending into a
 * steep cone only at the tip — on a speck field every branch chord read 30°
 * while every shaft left the host at 42°. The gate has to look at the shaft.
 */
test('no branch leaves its host shallower than the branch-angle rule', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    const islands: DetectedIsland[] = [];
    for (let i = 0; i < 36; i++) {
        islands.push(makeIsland(`s${i}`, (i % 6) * 4 - 12, Math.floor(i / 6) * 4 - 12, 20, 1));
    }
    runAutoPlace(islands, 'model-a', { debugSkipAutoBracing: true, stabilizationEnabled: false });

    const snapshot = getSnapshot();
    const minRiseDeg = getSettings().grid.enabled
        ? getSettings().grid.minBranchAngleDeg
        : 45;

    const tooFlat: string[] = [];
    for (const [id, branch] of Object.entries(snapshot.branches)) {
        const knot = snapshot.knots[branch.parentKnotId];
        const firstJoint = branch.segments[0]?.topJoint?.pos;
        if (!knot || !firstJoint) continue;
        const lateral = Math.hypot(firstJoint.x - knot.pos.x, firstJoint.y - knot.pos.y);
        const riseDeg = (Math.atan2(firstJoint.z - knot.pos.z, lateral) * 180) / Math.PI;
        if (riseDeg < minRiseDeg) tooFlat.push(`${id.slice(0, 8)} leaves at ${riseDeg.toFixed(0)}°`);
    }
    assert.deepEqual(tooFlat, [],
        `every branch leaves its host at least ${minRiseDeg}° above horizontal`);

    // And the contacts are still supported — refusing a sagging branch must
    // fall through to a pillar, not drop the island.
    const tips = [
        ...Object.values(snapshot.trunks),
        ...Object.values(snapshot.leaves),
        ...Object.values(snapshot.branches),
    ].flatMap((entity) => {
        const cone = (entity as { contactCone?: { pos?: { x: number; y: number; z: number } } }).contactCone;
        return cone?.pos ? [cone.pos] : [];
    });
    const unsupported = islands.filter((island) => !tips.some((tip) =>
        Math.hypot(tip.x - island.contact.x, tip.y - island.contact.y, tip.z - island.contact.z) < 3,
    ));
    assert.deepEqual(unsupported.map((i) => i.id), [], 'every island keeps a support');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('lattice structure builds a scaffold and leaders across a flat region', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // The same 20×20 flat underside the density-grid test uses, with the grid
    // on. Its tips are on a ~1.5mm lattice and the grid nodes are 4mm apart, so
    // most of them land between nodes and have to attach to the trunk standing
    // there. The hosts are only as tall as the region's clearance, which is why
    // the length-aware slack is what lets anything leave them.
    const previous = getSettings();
    const settings = createDefaultSettings();
    settings.grid.enabled = true;
    settings.grid.spacingMm = 4;
    settings.autoSupport.structureStyle = 'lattice';
    settings.autoSupport.latticeSpacingMm = 4;
    setSettings(settings);

    const contactVoxels: { x: number; y: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -10; y <= 10; y += 0.25) {
            contactVoxels.push({ x, y });
        }
    }
    const facet: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 20),
        baseZ: 20,
        areaMm2: 400,
        contactVoxels: footprintFromPoints(contactVoxels),
    };

    try {
        const result = runAutoPlace([facet], 'model-a', {});

        const snapshot = getSnapshot();
        const contactColumns = Object.values(snapshot.trunks).filter((trunk) => trunk.contactCone);
        assert.ok(contactColumns.length >= 20,
            `contacts become straight, plate-rooted columns (${contactColumns.length})`);
        for (const column of contactColumns) {
            const root = snapshot.roots[column.rootId];
            assert.ok(root, 'each contact column owns a real root');
            const top = column.segments[column.segments.length - 1]?.topJoint?.pos;
            assert.ok(top, 'contact column reaches the socket');
            assert.ok(Math.hypot(root.transform.pos.x - top.x, root.transform.pos.y - top.y) < 1e-6,
                'contact column is vertical above its root');
        }
        const posts = Object.values(snapshot.trunks).filter((trunk) => !trunk.contactCone);
        assert.ok(posts.length >= 4, `a floor-filled bottom lattice adds trunks (${posts.length})`);
        for (const post of posts) {
            assert.ok(snapshot.roots[post.rootId], 'each lattice post owns a real root');
            assert.ok(post.segments.length >= 1, 'each post is a segmented trunk');
        }
        const braces = Object.values(snapshot.braces);
        assert.ok(braces.length > 0, 'regular auto-bracing connects the bottom lattice');
        for (const brace of braces) {
            const start = snapshot.knots[brace.startKnotId];
            const end = snapshot.knots[brace.endKnotId];
            assert.ok(start && end, 'braces join ordinary knots');
            assert.ok(Math.abs(start.pos.z - end.pos.z) > 0.1, 'lattice braces are diagonal, not horizontal rails');
            assert.equal(brace.generatedBy, 'autoBracing', 'lattice braces use the shared bracing engine');
        }
        assert.equal(Object.keys(snapshot.branches).length, 0,
            'contacts are straight columns, not top-fanned branches');
        assert.equal('lattices' in snapshot, false, 'no private lattice geometry collection is committed');
        const areaCoverage = result.analytics?.areaCoverage ?? 0;
        assert.ok(areaCoverage >= 0.95,
            `the region ends up covered (${(areaCoverage * 100).toFixed(0)}%)`);
    } finally {
        setModelMesh('model-a', null);
        setSettings(previous);
        disposeHandlers();
    }
});

test('a long fan link becomes a pillar, never a tapered spike', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();

    // A thin pillar to Z=20, and a lone tip 6mm to its side sitting 2.5mm above
    // its top. Every sample of the host is then illegally shallow (the top of
    // the host is the closest sample, and 6mm lateral over a 2.5mm drop is 67°
    // from vertical) while the sample deep enough to be steep is outside a 3D
    // 8mm reach — so the tip used to stand as its own pillar, or bridge to the
    // model as a stick and leave a second scar.
    const facetAt = (id: string, cx: number, cy: number, z: number, half: number): DetectedIsland => {
        const voxels: { x: number; y: number }[] = [];
        for (let x = cx - half; x <= cx + half; x += 0.25) {
            for (let y = cy - half; y <= cy + half; y += 0.25) {
                voxels.push({ x, y });
            }
        }
        return {
            id,
            source: 'overhang',
            contact: new THREE.Vector3(cx, cy, z),
            baseZ: z,
            areaMm2: (half * 2) * (half * 2),
            contactVoxels: footprintFromPoints(voxels),
        };
    };

    const host = facetAt('host-spike', 0, 0, 20, 0.7);
    const neighbour = facetAt('lone-tip', 6, 0, 22.5, 0.7);

    // Off-grid default (leafFanMaxAngleDeg=45°): the ~8.5mm rescue link is past
    // the 6mm leaf threshold, so it promotes to a real hosted branch — never a
    // tapered leaf cone.
    const branchResult = runAutoPlace([host, neighbour], 'model-a', { debugSkipAutoBracing: true });
    assert.equal(branchResult.placed.stick, 0,
        `never bridged model-to-model (${branchResult.placed.stick} sticks)`);
    assertNoLeafPastBranchThreshold();
    assert.equal(branchResult.placed.leaf, 0, 'no leaf cone past the branch threshold');
    assert.equal(branchResult.placed.branch, 1, 'long off-grid fan link promotes to a hosted branch');
    assert.equal(branchResult.placed.trunk, 1, 'host stands on the plate');
    assert.ok((branchResult.analytics?.areaCoverage ?? 0) >= 0.99, 'both contacts are supported');

    // When a lower host (Z=10) cannot offer any shaft sample steep enough for a
    // legal branch to a neighbour 7.5 mm out at Z=10.5 (cone bend pushes shaft
    // departure past 45°), the tip keeps a standalone pillar rather than building
    // a long tapered spike.
    resetStore();
    resetKickstandsInState();
    const lowHost = facetAt('host-low', 0, 0, 10, 0.7);
    const farLowNeighbour = facetAt('lone-low-tip', 7.5, 0, 10.5, 0.7);
    const result = runAutoPlace([lowHost, farLowNeighbour], 'model-a', { debugSkipAutoBracing: true, leafFanMaxAngleDeg: 30 });
    assert.equal(result.placed.stick, 0,
        `never bridged model-to-model (${result.placed.stick} sticks)`);
    assertNoLeafPastBranchThreshold();
    assert.equal(result.placed.leaf, 0, 'no leaf cone of the link length');
    assert.equal(result.placed.branch, 0, 'and no branch this low host could carry legally');
    assert.equal(result.placed.trunk, 2,
        `it stands on the plate instead (${result.placed.trunk} trunks)`);
    assert.ok((result.analytics?.areaCoverage ?? 0) >= 0.99, 'the contact is still supported');

    setModelMesh('model-a', null);
    disposeHandlers();
});

// ---------------------------------------------------------------------------
// The near-plate band: auto-support builds the type that overrides it, not a
// trunk. Run end to end, since the unit tests reach only `decideGridPlacement`
// and not the override or the commit path.
// ---------------------------------------------------------------------------

for (const gridEnabled of [false, true]) {
    test(`runAutoPlace builds the valid near-plate override with grid ${gridEnabled ? 'on' : 'off'}`, () => {
        const previous = getSettings();
        resetStore();
        resetKickstandsInState();
        clearHistory();
        const settings = createDefaultSettings();
        settings.grid.enabled = gridEnabled;
        settings.autoSupport.structureStyle = gridEnabled ? 'lattice' : 'tree';
        setSettings(settings);

        try {
            const tipZ = 3;
            const nearPlateTypeId = selectTypeForPlacement('tipHeight', tipZ);
            assert.ok(nearPlateTypeId, 'a type must claim the near-plate band');
            assert.notEqual(nearPlateTypeId, defaultPlacementToolTypeId());

            const result = runAutoPlace([makeIsland('i-low', 0, 0, tipZ, 1)], 'model-a', {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
            });

            assert.equal(result.placed[nearPlateTypeId], 1, 'the valid override serves the low island');
            assert.equal(result.placed[defaultPlacementToolTypeId()] ?? 0, 0, 'no trunk replaces the override');
            assert.equal(result.rejectedCandidates, 0);
            assert.equal(getUndoCount(), 1, 'the accepted placement is one history step');

            const stored = Object.values(getSnapshot().stumps);
            assert.equal(stored.length, 1);
            const entity = stored[0]!;
            assert.equal(entity.typeId, nearPlateTypeId);
            assert.equal(getSupportTypeOf(entity.id), nearPlateTypeId);
            assert.ok(entity.contactCone.pos.z > entity.joint.pos.z - 1e-3);
            assert.ok(entity.joint.pos.z - entity.joint.diameter / 2 >= 0, 'the root joint clears the plate');
            assert.ok(getContactConeLowestZ(entity.contactCone) >= 0, 'the final cone clears the plate');
        } finally {
            setModelMesh('model-a', null);
            setSettings(previous);
        }
    });

    test(`runAutoPlace still rejects invalid trunks and overrides with grid ${gridEnabled ? 'on' : 'off'}`, () => {
        const previous = getSettings();
        const settings = createDefaultSettings();
        settings.grid.enabled = gridEnabled;
        settings.autoSupport.structureStyle = gridEnabled ? 'lattice' : 'tree';
        settings.tip.lengthMm = 6;
        setSettings(settings);
        const preset = createPreset('below-plate auto-placement regression');
        setSettings({ ...settings, autoSupport: { ...settings.autoSupport, sizingBand: { ...settings.autoSupport.sizingBand, tipLengthMm: preset.settings.tip.lengthMm } } });

        try {
            for (const tipZ of [0.5, 5]) {
                resetStore();
                resetKickstandsInState();
                clearHistory();
                const result = runAutoPlace([makeIsland('i-invalid', 0, 0, tipZ, 1)], 'model-a', {
                    debugSkipAutoBracing: true,
                    stabilizationEnabled: false,
                });

                assert.equal(result.changed, false, `no invalid support is committed at Z=${tipZ}`);
                assert.equal(result.rejectedCandidates, 1, `the contact is refused at Z=${tipZ}`);
                assert.equal(Object.keys(getSnapshot().trunks).length, 0);
                assert.equal(Object.keys(getSnapshot().stumps).length, 0);
                assert.equal(Object.keys(getSnapshot().roots).length, 0);
                assert.equal(getUndoCount(), 0, 'a rejected placement creates no history entry');
            }
        } finally {
            deletePreset(preset.id);
            setModelMesh('model-a', null);
            setSettings(previous);
        }
    });
}

// ---------------------------------------------------------------------------
// Model-scale sizing: the run-level factors reach the built geometry.
// ---------------------------------------------------------------------------

test('a big model never gets a thinner trunk than a small one, and the structure cap holds', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    initializeBVH();

    /** Run the SAME single island against a box of the given footprint and
     *  return the shaft diameter the run actually built. */
    const shaftForBox = (sizeX: number, sizeY: number, sizeZ: number): number => {
        const geometry = new THREE.BoxGeometry(sizeX, sizeY, sizeZ);
        geometry.translate(0, 0, 10 + sizeZ / 2); // underside at z = 10
        accelerateGeometry(geometry);
        const mesh = new THREE.Mesh(geometry);
        mesh.updateMatrixWorld();
        setModelMesh('model-a', mesh);

        resetStore();
        const result = runAutoPlace([makeIsland('i1', 0, 0, 10, 100)], 'model-a', {
            debugSkipAutoBracing: true,
            stabilizationEnabled: false,
        });
        assert.equal(result.placed.trunk, 1, 'one trunk placed');
        const trunk = Object.values(getSnapshot().trunks)[0]!;
        return trunk.segments[0]!.diameter;
    };

    const small = shaftForBox(30, 30, 30);
    const large = shaftForBox(220, 220, 60);
    // Both runs carry the whole model on one contact, so the stress loop takes
    // each to the structure cap (1.4 mm); growth past the band is now bracing
    // and kickstands, not a fatter pole. The large model may never be thinner.
    assert.ok(
        large >= small,
        `the large model's trunk is never thinner (${large.toFixed(2)} mm vs ${small.toFixed(2)} mm)`,
    );
    assert.ok(large <= 1.4 + 1e-6, `the structure shaft cap holds (${large.toFixed(2)} mm)`);

    setModelMesh('model-a', null);
});

test('an internal contact is bridged inside the cavity, never routed to the plate', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    // Shell with a floor opening (a legal plate route) and an island on the
    // inner ceiling. Without the cavity classification the router takes that
    // opening and the support leaves through the shell.
    const outer = 18, wall = 2, top = 16, hole = 8, strip = (outer - hole) / 2;
    const shell = mergeGeometries([
        new THREE.BoxGeometry(outer, outer, wall).translate(0, 0, top - wall / 2),
        new THREE.BoxGeometry(wall, outer, top).translate(-(outer - wall) / 2, 0, top / 2),
        new THREE.BoxGeometry(wall, outer, top).translate((outer - wall) / 2, 0, top / 2),
        new THREE.BoxGeometry(outer, wall, top).translate(0, -(outer - wall) / 2, top / 2),
        new THREE.BoxGeometry(outer, wall, top).translate(0, (outer - wall) / 2, top / 2),
        new THREE.BoxGeometry(outer, strip, wall).translate(0, (hole + strip) / 2, wall / 2),
        new THREE.BoxGeometry(outer, strip, wall).translate(0, -(hole + strip) / 2, wall / 2),
        new THREE.BoxGeometry(strip, hole, wall).translate((hole + strip) / 2, 0, wall / 2),
        new THREE.BoxGeometry(strip, hole, wall).translate(-(hole + strip) / 2, 0, wall / 2),
    ])!;
    accelerateGeometry(shell);
    setModelMesh('model-a', new THREE.Mesh(shell));

    // The void boundary, in the marching-cubes convention: face normals point
    // into the cavity (reverse a BoxGeometry's winding).
    const cavity = new THREE.BoxGeometry(14, 14, 12).translate(0, 0, 8);
    const cavityIndex = cavity.getIndex()!;
    for (let i = 0; i < cavityIndex.count; i += 3) {
        const b = cavityIndex.getX(i + 1);
        cavityIndex.setX(i + 1, cavityIndex.getX(i + 2));
        cavityIndex.setX(i + 2, b);
    }
    cavityIndex.needsUpdate = true;
    accelerateGeometry(cavity);

    const island: DetectedIsland = {
        ...makeIsland('inner', 4, 0, 14, 196),
        source: 'overhang',
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const result = runAutoPlace(
        [island],
        'model-a',
        { debugSkipAutoBracing: true },
        new THREE.Mesh(cavity),
    );

    assert.equal(result.placed.trunk, 0, 'no plate trunk for an internal contact');
    assert.ok((result.placed.stick ?? 0) + (result.placed.twig ?? 0) > 0,
        'the contact is bridged to a cavity surface');
    assert.equal(result.rejectedCandidates, 0);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('a voxel island on a steep side wall gets no support', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    const geometry = new THREE.BoxGeometry(10, 10, 10).translate(0, 0, 20);
    accelerateGeometry(geometry);
    setModelMesh('model-a', new THREE.Mesh(geometry));

    // Side contact, normal ±X, inclination 90° > the 45° self-support angle.
    const result = runAutoPlace(
        [makeIsland('side', 5, 0, 20, 10)],
        'model-a',
        { debugSkipAutoBracing: true, stabilizationEnabled: false },
    );

    assert.equal(result.placed.trunk, 0, 'no shaft is spent on a self-supporting wall');
    assert.equal(Object.keys(getSnapshot().trunks).length, 0);
    assert.equal(Object.keys(getSnapshot().sticks).length, 0);

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('exterior cavity bridge exceeding MAX_CAVITY_BRIDGE_MM (12mm) is rejected', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    // Wide lower shelf (80x80, top at Z=6) blocks direct and angled plate trunks;
    // exterior upper overhang (bottom at Z=22) sits 16mm > 12mm above the shelf
    // (within Stick's 20mm contactSpan range, so only MAX_CAVITY_BRIDGE_MM rejects it).
    const geometry = mergeGeometries([
        new THREE.BoxGeometry(80, 80, 4).translate(0, 0, 4),
        new THREE.BoxGeometry(4, 4, 2).translate(0, 0, 23),
    ])!;
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    setModelMesh('model-a', mesh);

    const island = {
        ...makeIsland('ext-bridge-16mm', 0, 0, 22, 2),
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const result = runAutoPlace(
        [island],
        'model-a',
        { debugSkipAutoBracing: true, stabilizationEnabled: false },
    );

    assert.equal(result.placed.stick, 0, '16mm exterior Stick (>12mm cap) must be rejected');
    assert.equal(Object.keys(getSnapshot().sticks).length, 0, 'no exterior Stick stored');
    assert.ok(result.rejectedCandidates >= 1, 'candidate counted as rejected');

    setModelMesh('model-a', null);
    disposeHandlers();
});

test('Phase 3f flat-voxel coverage stubs bind to segment ids, thicken host trunk, survive Phase 4c, and match worker', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();
    const prevSettings = getSettings();

    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);

        const geometry = new THREE.BoxGeometry(8, 8, 4).translate(12, -8, 12);
        accelerateGeometry(geometry);
        const mesh = new THREE.Mesh(geometry);
        mesh.updateMatrixWorld(true);
        setModelMesh('model-a', mesh);

        const voxels: Array<{ x: number; y: number; z?: number }> = [];
        for (let x = 10; x <= 14; x += 0.25) {
            for (let y = -10; y <= -6; y += 0.25) {
                voxels.push({ x, y, z: 10 });
            }
        }
        const island: DetectedIsland = {
            id: 'flat-vox-16',
            source: 'voxel',
            contact: new THREE.Vector3(12, -8, 10),
            baseZ: 10,
            areaMm2: 16,
            layerSpan: [0, 200],
            contactVoxels: footprintFromPoints(voxels),
        };

        const override = { debugSkipAutoBracing: true, stabilizationEnabled: false, sizeScale: 0.5 } as const;
        const plan = computeAutoSupportPlan([island], 'model-a', override, undefined, mesh);
        assert.ok(plan, 'main-thread plan computed');
        assert.ok(plan.result.placed.branch > 0, `expected Phase 3f stub branches, got ${JSON.stringify(plan.result.placed)}`);
        assert.equal(
            plan.result.placed.branch,
            Object.keys(plan.support.branches).length,
            '0 stub branches culled in Phase 4c',
        );

        const allSegIds = new Set<string>();
        const trunkIds = new Set(Object.keys(plan.support.trunks));
        for (const trunk of Object.values(plan.support.trunks)) {
            for (const seg of trunk.segments) allSegIds.add(seg.id);
        }
        for (const branch of Object.values(plan.support.branches)) {
            const knot: Knot | undefined = plan.support.knots[branch.parentKnotId];
            assert.ok(knot, `branch ${branch.id} has parent knot`);
            assert.ok(!trunkIds.has(knot.parentShaftId), `stub knot ${knot.id} must not point at raw trunk id`);
            assert.ok(allSegIds.has(knot.parentShaftId), `stub knot ${knot.id} parentShaftId references a real segment id`);
            assert.equal(typeof knot.t, 'number', `stub knot ${knot.id} carries numeric t`);
        }

        // Verify Forest resize pass saw the stub branches and thickened the host trunk to >= stub branch diameter.
        const hostTrunk = Object.values(plan.support.trunks)[0];
        const maxBranchSegDia = Math.max(
            ...Object.values(plan.support.branches).flatMap((b) => b.segments.map((s) => s.diameter)),
        );
        assert.ok(
            hostTrunk.segments[0].diameter + 1e-6 >= maxBranchSegDia,
            `host trunk base segment (${hostTrunk.segments[0].diameter.toFixed(3)}mm) must thicken to >= stub branch (${maxBranchSegDia.toFixed(3)}mm)`,
        );

        // Worker parity check
        setModelMesh('model-a', null);
        const workerPlan = runAutoPlaceRequest(structuredClone({
            modelId: 'model-a',
            islands: [serializeIsland(island)],
            settingsOverride: override,
            appSettings: settings,
            baseState: getSnapshot(),
            mesh: serializeModelMesh(mesh),
            meshKey: modelMeshKey(mesh),
        }));
        assert.ok(workerPlan, 'worker plan computed');
        assert.deepEqual(workerPlan.result.placed, plan.result.placed, 'worker and main-thread placed counts match');
        assert.equal(
            Object.keys(workerPlan.support.branches).length,
            Object.keys(plan.support.branches).length,
            'worker and main-thread stub branch entity counts match',
        );
    } finally {
        setModelMesh('model-a', null);
        setSettings(prevSettings);
        disposeHandlers();
    }
});

test('Phase 3c gap-fill reads draft tips on a clean store and converges without duplicate tips', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();
    const prevSettings = getSettings();

    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);

        const geometry = new THREE.BoxGeometry(10, 6, 4).translate(0, 0, 14);
        accelerateGeometry(geometry);
        const mesh = new THREE.Mesh(geometry);
        mesh.updateMatrixWorld(true);
        setModelMesh('model-a', mesh);

        const voxels: Array<{ x: number; y: number; z?: number }> = [];
        for (let x = -4; x <= 4; x += 0.25) {
            for (let y = -2; y <= 2; y += 0.25) {
                voxels.push({ x, y, z: 12 });
            }
        }
        const overhang: DetectedIsland = {
            id: 'overhang-gap-fill-clean',
            source: 'overhang',
            contact: new THREE.Vector3(0, 0, 12),
            baseZ: 12,
            areaMm2: 32,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints(voxels),
        };

        // gridAreaThresholdMm2: 100 forces Phase 2 to emit only 1 centroid candidate at (0, 0, 12),
        // leaving uncovered wings >= 2.0 mm² on both ±X ends for Phase 3c gap-fill to cover.
        runAutoPlace(
            [overhang],
            'model-a',
            {
                gridAreaThresholdMm2: 100,
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
            },
        );

        // Collect all placed tip XY positions (trunks + any consolidated leaves/branches)
        const state = getSnapshot();
        const tipPositions: Array<{ x: number; y: number }> = [];
        for (const t of Object.values(state.trunks)) {
            if (t.contactCone?.pos) tipPositions.push({ x: t.contactCone.pos.x, y: t.contactCone.pos.y });
        }
        for (const l of Object.values(state.leaves)) {
            if (l.contactCone?.pos) tipPositions.push({ x: l.contactCone.pos.x, y: l.contactCone.pos.y });
        }
        for (const b of Object.values(state.branches)) {
            if (b.contactCone?.pos) tipPositions.push({ x: b.contactCone.pos.x, y: b.contactCone.pos.y });
        }
        assert.ok(tipPositions.some((p) => p.x < -1.5), `expected Phase 3c gap-fill tip on -X wing, got ${JSON.stringify(tipPositions)}`);
        assert.ok(tipPositions.some((p) => p.x > 1.5), `expected Phase 3c gap-fill tip on +X wing, got ${JSON.stringify(tipPositions)}`);

        for (let i = 0; i < tipPositions.length; i++) {
            for (let j = i + 1; j < tipPositions.length; j++) {
                const dist = Math.hypot(
                    tipPositions[i].x - tipPositions[j].x,
                    tipPositions[i].y - tipPositions[j].y,
                );
                assert.ok(
                    dist >= 0.5,
                    `duplicate tip coordinates placed at (${tipPositions[i].x.toFixed(2)}, ${tipPositions[i].y.toFixed(2)}) and (${tipPositions[j].x.toFixed(2)}, ${tipPositions[j].y.toFixed(2)})`,
                );
            }
        }
    } finally {
        setModelMesh('model-a', null);
        setSettings(prevSettings);
        disposeHandlers();
    }
});

test('BUG-PERF-WIRE[b] commitAutoPlacePlan seals drafts, prevents undoStack mutation, and respects beforeOverride', () => {
    const disposeHandlers = registerSupportHistoryHandlers();
    try {
        clearHistory();
        resetStore();

        // 1. Setup base snapshot
        const initialTrunk = {
            id: 't-pre',
            modelId: 'model-x',
            typeId: 'trunk',
            contactCone: { pos: { x: 0, y: 0, z: 10 } },
        } as any;
        const initialSnap: SupportState = {
            ...getSnapshot(),
            trunks: { [initialTrunk.id]: initialTrunk },
        };
        setSnapshot(initialSnap);

        // Create an owned draft representing an auto-place run
        let draft = createOwnedDraft(initialSnap);
        assert.equal(isOwnedDraft(draft), true, 'draft must be an owned draft initially');

        const newTrunk = {
            id: 't-new',
            modelId: 'model-x',
            typeId: 'trunk',
            contactCone: { pos: { x: 1, y: 1, z: 10 } },
        } as any;
        draft = draftAddEntity(draft, 'trunk', newTrunk);

        const plan = {
            before: initialSnap,
            support: draft,
            analytics: { timings: {} as any },
            result: { changed: true, placed: { trunks: 1 } as any, rejected: 0, status: 'success' },
        } as unknown as AutoSupportPlan;

        // Commit plan
        const res = commitAutoPlacePlan(plan);
        assert.equal(res.changed, true);

        // After commitAutoPlacePlan(plan) commits with { payloadOwned: true }:
        // getSnapshot() is NOT an owned draft
        const committedSnap = getSnapshot();
        assert.equal(isOwnedDraft(committedSnap), false, 'committed snapshot must be sealed (not an owned draft)');
        assert.equal(isOwnedDraft(plan.support), false, 'plan.support must be sealed');
        assert.notEqual(plan.before, plan.support);

        // A later draft edit must not mutate the sealed commit or the history entry.
        const postMutationTrunk = {
            id: 't-mutated',
            modelId: 'model-x',
            typeId: 'trunk',
            contactCone: { pos: { x: 2, y: 2, z: 10 } },
        } as any;
        const mutatedDraft = draftAddEntity(plan.support, 'trunk', postMutationTrunk);
        assert.notEqual(mutatedDraft, plan.support, 'a sealed draft edit must fork');
        assert.ok(!(committedSnap.trunks as any)['t-mutated'], 'sealed commit must not be mutated in place');
        assert.ok(!(getSnapshot().trunks as any)['t-mutated'], 'live state must not carry the fork');

        // Undo restores plan.before, and redo returns the placed trunk.
        undo();
        const restoredSnap = getSnapshot();
        assert.ok(restoredSnap.trunks['t-pre'], 'pre-run trunk must be restored');
        assert.ok(!restoredSnap.trunks['t-new'], 'placed trunk must be undone');
        assert.ok(!restoredSnap.trunks['t-mutated'], 'later draft edit must not pollute history');
        redo();
        assert.ok(getSnapshot().trunks['t-new'], 'redo restores the placed trunk');
        assert.ok(getSnapshot().trunks['t-pre'], 'redo keeps the unchanged pre-run trunk');

        // 2. Test beforeOverride
        clearHistory();
        resetStore();
        const replaceBefore: SupportState = {
            ...getSnapshot(),
            trunks: {
                't-override': {
                    id: 't-override',
                    modelId: 'model-x',
                    typeId: 'trunk',
                } as any,
            },
        };

        let draft2 = createOwnedDraft(getSnapshot());
        draft2 = draftAddEntity(draft2, 'trunk', { id: 't-from-plan', modelId: 'model-x' } as any);
        const plan2 = {
            before: getSnapshot(),
            support: draft2,
            analytics: { timings: {} as any },
            result: { changed: true, placed: { trunks: 1 } as any, rejected: 0, status: 'success' },
        } as unknown as AutoSupportPlan;

        commitAutoPlacePlan(plan2, replaceBefore);
        assert.equal(getUndoCount(), 1);
        assert.ok(getSnapshot().trunks['t-from-plan']);
        assert.ok(!getSnapshot().trunks['t-override']);

        // Undo restores replaceBefore!
        undo();
        assert.ok(getSnapshot().trunks['t-override'], 'beforeOverride must be restored by undo()');
        assert.ok(!getSnapshot().trunks['t-from-plan']);
    } finally {
        disposeHandlers();
    }
});

test('buildStick matches cone bodyDiameterMm to explicit shaftDiameterMm override', () => {
    const { stick, error } = buildStick({
        modelId: 'stick-sizing-test',
        aPos: { x: 0, y: 0, z: 10 },
        aNormal: { x: 0, y: 0, z: -1 },
        bPos: { x: 0, y: 0, z: 2 },
        bNormal: { x: 0, y: 0, z: 1 },
        shaftDiameterMm: 1.65,
        tipContactDiameterMm: 0.35,
    });
    assert.equal(error, undefined);
    assert.equal(stick.segments[0]?.diameter, 1.65);
    assert.equal(stick.contactConeA.profile.bodyDiameterMm, 1.65);
    assert.equal(stick.contactConeB.profile.bodyDiameterMm, 1.65);
    assert.equal(stick.contactConeA.profile.contactDiameterMm, 0.35);
});

test('1B: trunk side-wall guard rejects 76.67° rendered adaptive cone without double-applying ConeAxisPolicy', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();
    const prevSettings = getSettings();

    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        settings.tip.coneAngleMode = 'adaptive';
        settings.tip.adaptiveConeAngleOffsetDeg = 10;
        settings.tip.bodyDiameterMm = 0.6;
        settings.autoSupport.sizeScale = 0.6;
        setSettings(settings);

        const wallLeanDeg = 86;
        const rad = THREE.MathUtils.degToRad(wallLeanDeg);
        const surfaceNormal = { x: Math.sin(rad), y: 0, z: -Math.cos(rad) };

        // Small box whose -Z face passes through (0, 0, 20) with normal at 86° off -Z.
        const geometry = new THREE.BoxGeometry(4, 4, 2);
        geometry.rotateY(-rad);
        geometry.translate(-Math.sin(rad), 0, 20 + Math.cos(rad));
        accelerateGeometry(geometry);
        const mesh = new THREE.Mesh(geometry);
        mesh.updateMatrixWorld(true);
        setModelMesh('model-a', mesh);

        const island: DetectedIsland = {
            id: 'adaptive-86-wall',
            source: 'minima',
            contact: new THREE.Vector3(0, 0, 20),
            baseZ: 20,
            areaMm2: 0.5,
            surfaceNormal,
        };

        const plan = computeAutoSupportPlan(
            [island],
            'model-a',
            {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                minimaReinforcementEnabled: false,
                sizeScale: 0.6,
            },
            undefined,
            mesh,
        );
        assert.ok(plan, 'auto-support plan computed');
        assert.equal(
            plan.result.placed.trunk,
            0,
            `86° contact renders 76.67° (> 75°) adaptive cone and must be rejected without double-policy (placed=${JSON.stringify(plan.result.placed)})`,
        );
    } finally {
        setModelMesh('model-a', null);
        setSettings(prevSettings);
        disposeHandlers();
    }
});

test('discrete minima keeps its vertex anchor without teleporting and flags uncovered discrete gaps within 2mm', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();

    try {
        // Vertical sharp pin (minima at Z=20) below an upper shelf (0.75mm sideways, Z=21.6).
        // Wide-radius normal probes can hit the upper shelf at (0.75, 0, 21.6),
        // but the discrete tip must stay anchored at (0, 0, 20).
        const coneGeo = new THREE.ConeGeometry(0.4, 2, 16);
        coneGeo.rotateZ(Math.PI);
        coneGeo.rotateX(Math.PI / 2);
        coneGeo.translate(0, 0, 21);
        const shelfGeo = new THREE.BoxGeometry(2, 2, 0.5).translate(1.2, 0, 21.85);
        const combined = mergeGeometries([coneGeo, shelfGeo])!;
        accelerateGeometry(combined);
        const mesh = new THREE.Mesh(combined);
        mesh.updateMatrixWorld(true);
        setModelMesh('model-a', mesh);

        const pinMinima: DetectedIsland = {
            id: 'm-pin',
            source: 'minima',
            class: 'minimaOnly',
            contact: new THREE.Vector3(0, 0, 20),
            baseZ: 20,
        };
        const offsetVoxel: DetectedIsland = {
            id: 'v-gap',
            source: 'voxel',
            class: 'voxelOnly',
            isDetached: true,
            contact: new THREE.Vector3(1.2, 0, 21.6),
            baseZ: 21.6,
            areaMm2: 1.0,
        };

        const plan = computeAutoSupportPlan(
            [pinMinima, offsetVoxel],
            'model-a',
            { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan);
        const tips: Array<{ x: number; y: number; z: number }> = [];
        for (const t of Object.values(plan.support.trunks)) if (t.contactCone) tips.push(t.contactCone.pos);
        for (const b of Object.values(plan.support.branches)) if (b.contactCone) tips.push(b.contactCone.pos);
        for (const l of Object.values(plan.support.leaves)) if (l.contactCone) tips.push(l.contactCone.pos);
        for (const tw of Object.values(plan.support.twigs)) tips.push(tw.contactDiskA.pos, tw.contactDiskB.pos);

        assert.ok(
            tips.some((p) => Math.hypot(p.x, p.y) <= 0.29 && Math.abs(p.z - 20) <= 0.15),
            `pin minima must be hit at Z=20 rather than teleported upward (tips=${JSON.stringify(tips)})`,
        );
        assert.ok(
            tips.some((p) => Math.hypot(p.x - 1.2, p.y) <= 0.29 && Math.abs(p.z - 21.6) <= 0.15),
            `separate 1.2mm voxel island must also receive a direct hit (tips=${JSON.stringify(tips)})`,
        );
        assert.equal(plan.analytics.islandsUncovered, 0, 'both discrete islands covered');
    } finally {
        setModelMesh('model-a', null);
        disposeHandlers();
    }
});

test('4R-5: near-plate sole blocked vertically by lower rock lip is rescued via 4-rung ladder / low-Z silhouette dogleg', () => {
    const disposeHandlers = registerSupportHistoryHandlers();
    const prev = getSettings();

    try {
        // Case A: Narrow rock beneath Z=4.2mm (< 5.0mm stump band) -> routed/dogleg plate Trunk rescue (typeId === 'trunk').
        resetStore();
        resetKickstandsInState();
        clearHistory();
        const settingsA = createDefaultSettings();
        settingsA.grid.enabled = false;
        setSettings(settingsA);

        initializeBVH();
        const soleA = new THREE.BoxGeometry(2.4, 2.4, 0.8).translate(0, 0, 4.6); // bottom Z = 4.2
        const rockA = new THREE.BoxGeometry(0.8, 0.8, 1.8).translate(0, 0, 0.9); // Z in [0, 1.8] blocks stump & straight pillar
        const mergedA = mergeGeometries([soleA, rockA], false);
        assert.ok(mergedA);
        accelerateGeometry(mergedA);
        const meshA = new THREE.Mesh(mergedA, new THREE.MeshBasicMaterial());
        meshA.updateMatrixWorld(true);
        setModelMesh('model-a', meshA);

        const resA = runAutoPlace([{
            id: 'near-plate-sole-dogleg',
            source: 'minima',
            contact: new THREE.Vector3(0, 0, 4.2),
            baseZ: 4.2,
            areaMm2: 5.76,
            surfaceNormal: new THREE.Vector3(0, 0, -1),
        }], 'model-a', {
            debugSkipAutoBracing: true,
            stabilizationEnabled: false,
            minimaReinforcementEnabled: false,
        });
        assert.ok(resA.changed, 'blocked Z=4.2mm near-plate sole is rescued by routed/dogleg Trunk');
        assert.equal(resA.rejectedCandidates, 0, 'Case A produces 0 rejections');
        const snapA = getSnapshot();
        assert.ok(Object.keys(snapA.trunks).length >= 1, 'Case A commits valid plate-grounded Trunk');
        assert.equal(Object.keys(snapA.stumps).length, 0, 'colliding stump was not committed as stump');

        // Case B: Wide rock slab beneath Z=3.0mm -> Rung 3 cavity-bridge Twig/Stick rescue onto rock top.
        resetStore();
        resetKickstandsInState();
        clearHistory();
        const settingsB = createDefaultSettings();
        settingsB.grid.enabled = false;
        setSettings(settingsB);

        const soleB = new THREE.BoxGeometry(3.0, 3.0, 0.8).translate(0, 0, 3.4); // bottom Z = 3.0
        const rockB = new THREE.BoxGeometry(8.0, 8.0, 1.2).translate(0, 0, 0.6); // Z in [0, 1.2]
        const mergedB = mergeGeometries([soleB, rockB], false);
        assert.ok(mergedB);
        accelerateGeometry(mergedB);
        const meshB = new THREE.Mesh(mergedB, new THREE.MeshBasicMaterial());
        meshB.updateMatrixWorld(true);
        setModelMesh('model-a', meshB);

        const resB = runAutoPlace([{
            id: 'near-plate-sole-bridge',
            source: 'minima',
            contact: new THREE.Vector3(0, 0, 3.0),
            baseZ: 3.0,
            areaMm2: 9.0,
            surfaceNormal: new THREE.Vector3(0, 0, -1),
        }], 'model-a', {
            debugSkipAutoBracing: true,
            stabilizationEnabled: false,
            minimaReinforcementEnabled: false,
        });
        assert.ok(resB.changed, 'blocked Z=3.0mm near-plate sole over wide rock is rescued by Rung 3 bridge');
        assert.equal(resB.rejectedCandidates, 0, 'Case B produces 0 rejections');
        const snapB = getSnapshot();
        assert.ok(
            Object.keys(snapB.twigs).length + Object.keys(snapB.sticks).length >= 1,
            'Case B places cavity-bridge twig/stick onto rock top',
        );
    } finally {
        setModelMesh('model-a', null);
        setSettings(prev);
        disposeHandlers();
    }
});

function makeSlopedBoxGeometry4I3(
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    zAtMinX: number,
    slopeDzDx: number,
    thicknessMm: number,
): THREE.BufferGeometry {
    const z0 = zAtMinX;
    const z1 = zAtMinX + (maxX - minX) * slopeDzDx;
    const b00: [number, number, number] = [minX, minY, z0];
    const b10: [number, number, number] = [maxX, minY, z1];
    const b11: [number, number, number] = [maxX, maxY, z1];
    const b01: [number, number, number] = [minX, maxY, z0];
    const t00: [number, number, number] = [minX, minY, z0 + thicknessMm];
    const t10: [number, number, number] = [maxX, minY, z1 + thicknessMm];
    const t11: [number, number, number] = [maxX, maxY, z1 + thicknessMm];
    const t01: [number, number, number] = [minX, maxY, z0 + thicknessMm];
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    // Bottom (-Z outward)
    pushTri(b00, b01, b11);
    pushTri(b00, b11, b10);
    // Top (+Z outward)
    pushTri(t00, t10, t11);
    pushTri(t00, t11, t01);
    // -Y side
    pushTri(b00, b10, t10);
    pushTri(b00, t10, t00);
    // +Y side
    pushTri(b01, t11, b11);
    pushTri(b01, t01, t11);
    // -X side
    pushTri(b00, t00, t01);
    pushTri(b00, t01, b01);
    // +X side
    pushTri(b10, t11, t10);
    pushTri(b10, b11, t11);
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geom.computeVertexNormals();
    accelerateGeometry(geom);
    return geom;
}

test('4I3-1(a): sloped perimeter loop and voxel-fallback grid candidates re-snap onto sloped surface Z', () => {
    const prev = getSettings();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);

    const slope = Math.tan(THREE.MathUtils.degToRad(12));
    const geom = makeSlopedBoxGeometry4I3(0, 6, -1, 1, 10.0, slope, 2.5);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    const modelId = 'm-4i3-sloped-perim';
    setModelMesh(modelId, mesh);

    try {
        const flatPts: Array<{ x: number; y: number; z: number }> = [];
        for (let x = 0; x <= 6.0; x += 0.25) {
            for (let y = -0.5; y <= 0.5; y += 0.25) {
                flatPts.push({ x, y, z: 10.0 });
            }
        }
        const nSlope = new THREE.Vector3(Math.sin(THREE.MathUtils.degToRad(12)), 0, -Math.cos(THREE.MathUtils.degToRad(12))).normalize();
        const slopedIsland: DetectedIsland = {
            id: 'sloped-perim-oh',
            source: 'overhang',
            contact: new THREE.Vector3(3.0, 0, 10.0 + 3.0 * slope),
            baseZ: 10.0,
            maxZ: 10.0 + 6.0 * slope,
            areaMm2: 6.0,
            overhangAngleDeg: 12,
            surfaceNormal: { x: nSlope.x, y: nSlope.y, z: nSlope.z },
            contactVoxels: footprintFromPoints(flatPts),
            // Deliberately uninterpolated flat Z=10 loop vertices so perim-* must re-snap onto the slope.
            perimeterLoops: [
                [[0, -0.5, 10.0], [6, -0.5, 10.0], [6, 0.5, 10.0], [0, 0.5, 10.0]],
            ],
        };

        const plan = computeAutoSupportPlan(
            [slopedIsland],
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false, gridAreaThresholdMm2: 50 },
            undefined,
            mesh,
        );
        assert.ok(plan);
        const tips = collectSupportTips(plan.support, modelId);
        assert.ok(tips.length >= 2, `expected >= 2 tips along sloped overhang, got ${tips.length}`);
        const highTips = tips.filter((t) => t.x >= 2.0);
        assert.ok(highTips.length >= 1, 'expected perimeter/span tips on upper slope (x >= 2.0)');
        for (const t of highTips) {
            const expectedZ = 10.0 + t.x * slope;
            assert.ok(
                Math.abs(t.z - expectedZ) < 0.10,
                `sloped perim/gap tip at x=${t.x.toFixed(2)} must snap to z=${expectedZ.toFixed(2)}, got ${t.z.toFixed(2)}`,
            );
        }
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh(modelId, null);
        setSettings(prev);
        disposeHandlers();
    }
});

test('4I3-1(b): top-skin downHit (raw.z > 0.10) is rejected unconditionally when anchorAtRadiusZero is false (r=0 and r>0)', () => {
    const prev = getSettings();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);

    const makeHostState = (modelId: string, hostX: number): SupportState => {
        const st: SupportState = {
            trunks: {},
            branches: {},
            leaves: {},
            stumps: {},
            twigs: {},
            sticks: {},
            braces: {},
            kickstands: {},
            roots: {},
            knots: {},
            selectedId: null,
            hoveredId: null,
        };
        st.roots['r-host'] = {
            id: 'r-host',
            modelId,
            transform: { pos: { x: hostX, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 2.0,
            diskHeight: 0.5,
            coneHeight: 0.5,
        };
        st.trunks['t-host'] = {
            id: 't-host',
            modelId,
            rootId: 'r-host',
            origin: 'island',
            segments: [{
                id: 'seg-host',
                diameter: 1.0,
                bottomJoint: { id: 'jb', pos: { x: hostX, y: 0, z: 0 }, diameter: 1.0 },
                topJoint: { id: 'jt', pos: { x: hostX, y: 0, z: 9.2 }, diameter: 1.0 },
            }],
            contactCone: {
                id: 'cc-host',
                pos: { x: hostX, y: 0, z: 9.5 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 1.0, lengthMm: 2.0, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
            },
        };
        return st;
    };

    // Case 1: voxel candidate buried 0.2 mm inside solid fin (r=0 downHit hits top skin z=12.0, raw.z=+1).
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const finGeom1 = new THREE.BoxGeometry(1.0, 2.0, 2.0).translate(0, 0, 11.0);
    finGeom1.computeVertexNormals();
    accelerateGeometry(finGeom1);
    const finMesh1 = new THREE.Mesh(finGeom1, new THREE.MeshBasicMaterial());
    finMesh1.updateMatrixWorld(true);
    const model1 = 'm-4i3-downhit-buried';
    setModelMesh(model1, finMesh1);

    try {
        const buriedVoxel: DetectedIsland = {
            id: 'buried-top-skin',
            source: 'voxel',
            contact: new THREE.Vector3(0, 0, 11.8),
            baseZ: 11.8,
            areaMm2: 0.5,
        };
        const plan1 = computeAutoSupportPlan(
            [buriedVoxel],
            model1,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            makeHostState(model1, 2.2),
            finMesh1,
        );
        assert.ok(plan1);
        assert.equal(
            Object.keys(plan1.support.leaves).length,
            0,
            'buried candidate hitting top skin via downHit (anchorAtRadiusZero=false) must be rejected instead of placing negated leaf',
        );
        assert.equal(
            Object.keys(plan1.support.trunks).length,
            1,
            'no extra trunk placed for buried top-skin candidate',
        );

        // Case 2: voxel candidate at r > 0 offset beside fin (x=0.55 outside x=0.20 wall, z=11.9 below z=12.0 top).
        resetStore();
        resetKickstandsInState();
        clearHistory();
        const finGeom2 = new THREE.BoxGeometry(0.4, 2.0, 4.0).translate(0, 0, 10.0);
        finGeom2.computeVertexNormals();
        accelerateGeometry(finGeom2);
        const finMesh2 = new THREE.Mesh(finGeom2, new THREE.MeshBasicMaterial());
        finMesh2.updateMatrixWorld(true);
        const model2 = 'm-4i3-downhit-side';
        setModelMesh(model2, finMesh2);
        try {
            const sideVoxel: DetectedIsland = {
                id: 'side-near-top',
                source: 'voxel',
                contact: new THREE.Vector3(0.55, 0, 11.9),
                baseZ: 11.9,
                areaMm2: 0.5,
            };
            const plan2 = computeAutoSupportPlan(
                [sideVoxel],
                model2,
                { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
                makeHostState(model2, 2.2),
                finMesh2,
            );
            assert.ok(plan2);
            const leaves2 = Object.values(plan2.support.leaves);
            for (const leaf of leaves2) {
                assert.ok(
                    leaf.contactCone.pos.z < 11.98,
                    `r>0 downHit must not flip onto top skin at z=12.0 (got z=${leaf.contactCone.pos.z})`,
                );
                assert.ok(
                    (leaf.contactCone.surfaceNormal?.z ?? 0) > -0.5,
                    `r>0 downHit must not negate top-skin normal to downward (0,0,-1), got ${JSON.stringify(leaf.contactCone.surfaceNormal)}`,
                );
            }
        } finally {
            clearSDFCacheForMesh(finMesh2.uuid);
            setModelMesh(model2, null);
        }
    } finally {
        clearSDFCacheForMesh(finMesh1.uuid);
        setModelMesh(model1, null);
        setSettings(prev);
        disposeHandlers();
    }
});

test('4I3-1(c): CVT-repositioned fill-* candidates are evicted from preResolvedCandidates and re-snapped onto sloped surface', () => {
    const prev = getSettings();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);

    // 10 deg sloped 10x8 slab (area=80 >= 50, angle=10 <= 15 so CVT moves fill-*):
    // triangleIds resolve initial fill-* accurately, while contactVoxels carries flat z=10.0 so CVT drops moved fill-* Z down to 10.0 unless evicted and re-snapped.
    const slope = Math.tan(THREE.MathUtils.degToRad(10));
    const geom = makeSlopedBoxGeometry4I3(-5, 5, -4, 4, 10.0, slope, 2.5);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    const modelId = 'm-4i3-cvt-resnap';
    setModelMesh(modelId, mesh);

    try {
        const flatVoxels: Array<{ x: number; y: number; z: number }> = [];
        for (let x = -5; x <= 5; x += 0.25) {
            for (let y = -4; y <= 4; y += 0.25) {
                flatVoxels.push({ x, y, z: 10.0 });
            }
        }
        const nSlope = new THREE.Vector3(Math.sin(THREE.MathUtils.degToRad(10)), 0, -Math.cos(THREE.MathUtils.degToRad(10))).normalize();
        const slopedSlab: DetectedIsland = {
            id: 'cvt-sloped-slab',
            source: 'overhang',
            contact: new THREE.Vector3(0, 0, 10.0 + 5.0 * slope),
            baseZ: 10.0,
            maxZ: 10.0 + 10.0 * slope,
            areaMm2: 80.0,
            overhangAngleDeg: 10,
            surfaceNormal: { x: nSlope.x, y: nSlope.y, z: nSlope.z },
            triangleIds: [0, 1], // bottom two triangles of makeSlopedBoxGeometry4I3
            contactVoxels: footprintFromPoints(flatVoxels),
            perimeterLoops: [
                [
                    [-5, -4, 10.0],
                    [5, -4, 10.0 + 10 * slope],
                    [5, 4, 10.0 + 10 * slope],
                    [-5, 4, 10.0],
                ],
            ],
        };

        const plan = computeAutoSupportPlan(
            [slopedSlab],
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan);
        const tips = collectSupportTips(plan.support, modelId);
        const highSideTips = tips.filter((t) => t.x >= 3.0);
        assert.ok(highSideTips.length >= 2, 'expected supports on high side (x >= 3.0)');
        for (const t of highSideTips) {
            const expectedZ = 10.0 + (t.x + 5.0) * slope;
            assert.ok(
                Math.abs(t.z - expectedZ) < 0.12,
                `CVT-moved fill-* at x=${t.x.toFixed(2)} must re-snap to z=${expectedZ.toFixed(2)}, got ${t.z.toFixed(2)}`,
            );
        }
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh(modelId, null);
        setSettings(prev);
        disposeHandlers();
    }
});

test('4I3-1(d): postCullNonStarts runs resolveSurfaceNormal even when isl.surfaceNormal is set and sets preResolvedTip only on res.hit', () => {
    const prev = getSettings();
    const disposeHandlers = registerSupportHistoryHandlers();
    initializeBVH();
    resetStore();
    resetKickstandsInState();
    clearHistory();
    setSettings(createDefaultSettings());

    // 1) isl-unrec at (15,0,14) triggers culledTotal=1.
    // 2) oh-postcull-snap at (37,0) has stale contact.z=14.0 and stale surfaceNormal=(0,0,-1) while mesh underside sits at z=14.35 tilted 20 deg.
    // 3) oh-postcull-miss at (55.8,0,14.0) sits 0.8 mm off mesh edge (x<=55.0) so res.hit=false -> preResolvedTip=false lets fanLeafToHost disc-snap onto x<=55.0.
    const tiltRad = THREE.MathUtils.degToRad(20);
    const tiltSlope = Math.tan(tiltRad);
    const tiltedBox = makeSlopedBoxGeometry4I3(35.0, 39.0, -1.5, 1.5, 14.35 - 2.0 * tiltSlope, tiltSlope, 2.0);
    const geoms = [
        new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(15.0, 0, 15.0),
        new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(25.0, 0, 15.0),
        new THREE.BoxGeometry(16.0, 16.0, 1.2).translate(15.0, 0, 0.65),
        tiltedBox,
        new THREE.BoxGeometry(4.0, 3.0, 2.0).translate(53.0, 0, 15.0), // x in [51, 55], bottom z = 14.0
    ].map(indexedPositionOnly);
    const merged = mergeGeometries(geoms)!;
    merged.computeVertexNormals();
    accelerateGeometry(merged);
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    const modelId = 'm-4i3-postcull-snap';
    setModelMesh(modelId, mesh);

    const base: SupportState = {
        trunks: {},
        branches: {},
        leaves: {},
        stumps: {},
        twigs: {},
        sticks: {},
        braces: {},
        kickstands: {},
        roots: {},
        knots: {},
        selectedId: null,
        hoveredId: null,
    };
    const addTrunk = (id: string, x: number, y = 0) => {
        base.roots[`r-${id}`] = {
            id: `r-${id}`,
            modelId,
            transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 2.5,
            diskHeight: 0.5,
            coneHeight: 0.5,
        };
        base.trunks[id] = {
            id,
            modelId,
            rootId: `r-${id}`,
            origin: 'island',
            generatedBy: 'autoSupport',
            segments: [{
                id: `seg-${id}`,
                diameter: 1.2,
                bottomJoint: { id: `${id}-b`, pos: { x, y, z: 0 }, diameter: 1.2 },
                topJoint: { id: `${id}-t`, pos: { x, y, z: 22 }, diameter: 1.2 },
            }],
            contactCone: {
                id: `c-${id}`,
                pos: { x, y, z: 22.5 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1.2, lengthMm: 2, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
            },
        };
    };
    addTrunk('T-old', 0);
    addTrunk('T-blk', 3.5);
    addTrunk('T-host2', 38.0, 3.2);
    addTrunk('T-old2', 38.0, 6.5);
    addTrunk('T-host3', 56.2);
    addTrunk('T-old3', 59.5);

    base.knots['k-cross'] = { id: 'k-cross', parentShaftId: 'seg-T-old', t: 9 / 22, pos: { x: 0, y: 0, z: 9 }, diameter: 1.2 };
    base.leaves['l-cross'] = {
        id: 'l-cross',
        modelId,
        origin: 'island',
        generatedBy: 'autoSupport',
        parentKnotId: 'k-cross',
        contactCone: {
            id: 'c-cross',
            pos: { x: 15.0, y: 0, z: 14.0 },
            normal: { x: 0, y: 0, z: -1 },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
        },
    };
    // Drift leaves culled in Phase 4 without requeue so oh-postcull-snap and oh-postcull-miss enter postCullNonStarts.
    base.knots['k-drift2'] = { id: 'k-drift2', parentShaftId: 'seg-T-old2', t: 12 / 22, pos: { x: 38.0, y: 3.5, z: 12 }, diameter: 1.2 };
    base.leaves['l-drift2'] = {
        id: 'l-drift2',
        modelId,
        origin: 'overhang',
        generatedBy: 'autoSupport',
        parentKnotId: 'k-drift2',
        contactCone: {
            id: 'c-drift2',
            pos: { x: 37.0, y: 0, z: 14.35 },
            normal: { x: 0, y: 0, z: -1 },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
        },
    };
    base.knots['k-drift3'] = { id: 'k-drift3', parentShaftId: 'seg-T-old3', t: 12 / 22, pos: { x: 57.0, y: 0, z: 12 }, diameter: 1.2 };
    base.leaves['l-drift3'] = {
        id: 'l-drift3',
        modelId,
        origin: 'overhang',
        generatedBy: 'autoSupport',
        parentKnotId: 'k-drift3',
        contactCone: {
            id: 'c-drift3',
            pos: { x: 55.8, y: 0, z: 14.0 },
            normal: { x: 0, y: 0, z: -1 },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.9, lengthMm: 2, penetrationMm: 0, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
        },
    };

    const islands: DetectedIsland[] = [
        {
            id: 'isl-trigger',
            source: 'minima',
            contact: new THREE.Vector3(25.0, 0, 14.0),
            baseZ: 14.0,
            areaMm2: 1.0,
        },
        {
            id: 'isl-unrec',
            source: 'minima',
            contact: new THREE.Vector3(15.0, 0, 14.0),
            baseZ: 14.0,
            areaMm2: 1.0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
        },
        {
            id: 'oh-postcull-snap',
            source: 'voxel',
            contact: new THREE.Vector3(37.0, 0, 14.0),
            baseZ: 14.0,
            areaMm2: 0.8,
            surfaceNormal: { x: 0, y: 0, z: -1 }, // stale flat normal on a 20 deg tilted surface at z=14.35!
        },
        {
            id: 'oh-postcull-miss',
            source: 'voxel',
            contact: new THREE.Vector3(55.8, 0, 14.0),
            baseZ: 14.0,
            areaMm2: 0.8,
            surfaceNormal: { x: 0, y: 0, z: -1 }, // 0.8 mm off x=55.0 edge -> res.hit=false -> preResolvedTip=false allows 1.5mm disc snap!
        },
    ];

    try {
        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            base,
            mesh,
        );
        assert.ok(plan);

        const postCullHosted = [
            ...Object.values(plan.support.leaves),
            ...Object.values(plan.support.branches),
        ];
        const snapLeaf = postCullHosted.find(
            (l) => l.contactCone && Math.hypot(l.contactCone.pos.x - 37.0, l.contactCone.pos.y) < 0.8,
        );
        assert.ok(snapLeaf?.contactCone, 'oh-postcull-snap must place a postcull leaf/branch');
        assert.ok(
            Math.abs(snapLeaf.contactCone.pos.z - 14.35) < 0.08,
            `postCullNonStarts must re-snap onto z=14.35 even when isl.surfaceNormal is set (got z=${snapLeaf.contactCone.pos.z})`,
        );
        assert.ok(
            (snapLeaf.contactCone.surfaceNormal?.x ?? 0) > 0.25,
            `postCullNonStarts must update tilted normal (got ${JSON.stringify(snapLeaf.contactCone.surfaceNormal)})`,
        );

        const missLeaf = postCullHosted.find(
            (l) => l.contactCone && l.contactCone.pos.x > 52.0 && l.contactCone.pos.x < 57.0,
        );
        assert.ok(missLeaf?.contactCone, 'oh-postcull-miss must place a postcull leaf');
        assert.ok(
            missLeaf.contactCone.pos.x <= 55.05,
            `when res.hit is false, preResolvedTip must be false so disc search snaps onto x<=55.0 (got x=${missLeaf.contactCone.pos.x})`,
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh(modelId, null);
        setSettings(prev);
        disposeHandlers();
    }
});



test('syncContactConeDiameters never widens a contact cone body into an adjacent wall', () => {
    initializeBVH();
    // Ceiling underside at z=10 with a wall face hanging down at x=0.6.
    const geometry = mergeGeometries([
        new THREE.BoxGeometry(20, 20, 2).translate(0, 0, 11),
        new THREE.BoxGeometry(2, 20, 6).translate(1.6, 0, 7),
    ], false)!;
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const draft: SupportState = { ...createEmptySupportCollections(), selectedId: null, hoveredId: null };
    draft.roots['r-wall'] = {
        id: 'r-wall',
        modelId: 'm-wall',
        transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2,
        diskHeight: 0.5,
        coneHeight: 1.0,
    };
    draft.trunks['t-wall'] = {
        id: 't-wall',
        modelId: 'm-wall',
        rootId: 'r-wall',
        segments: [{
            id: 'seg-wall',
            diameter: 1.6,
            bottomJoint: { id: 'jb-wall', pos: { x: 0, y: 0, z: 1.5 }, diameter: 1.7 },
            topJoint: { id: 'jt-wall', pos: { x: 0, y: 0, z: 7.4 }, diameter: 1.7 },
        }],
        contactCone: {
            id: 'cc-wall',
            pos: { x: 0, y: 0, z: 10 },
            normal: { x: 0, y: 0, z: -1 },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.4,
                bodyDiameterMm: 0.8,
                lengthMm: 2.5,
                penetrationMm: 0.1,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    try {
        const synced = syncContactConeDiameters(draft, 'm-wall', undefined, mesh);
        const body = synced.trunks['t-wall'].contactCone!.profile.bodyDiameterMm;
        assert.ok(body >= 0.8 - 1e-6, `body must not shrink below its placed 0.8 mm, got ${body}`);
        assert.ok(body <= 2 * (0.6 - 0.035) + 0.02, `body must stay clear of the wall at x=0.6, got ${body}`);

        // Without a mesh the cone still follows its shaft.
        const free = syncContactConeDiameters(draft, 'm-wall');
        assert.ok(free.trunks['t-wall'].contactCone!.profile.bodyDiameterMm > 1.5);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('4I3-4: steep-flat-wedge corpus contactVoxels and contact lie cleanly on rotated/seated mesh bottom face (<= 0.25 mm)', () => {
    initializeBVH();
    const entry = corpusEntry('steep-flat-wedge');
    const geo = entry.geometry();
    accelerateGeometry(geo);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const island = entry.islands!()[0];
    const bvh = (geo as THREE.BufferGeometry & {
        boundsTree?: {
            closestPointToPoint: (
                pt: THREE.Vector3,
                target: { point: THREE.Vector3; distance: number; faceIndex: number },
            ) => { point: THREE.Vector3; distance: number; faceIndex: number } | null;
        };
    }).boundsTree!;
    assert.ok(bvh, 'mesh BVH required');

    const contactHit = bvh.closestPointToPoint(
        island.contact.clone(),
        { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 },
    );
    assert.ok(contactHit && contactHit.distance <= 0.25,
        `steep-flat-wedge contact must lie on mesh (dist=${contactHit?.distance.toFixed(3)})`);

    const voxels = island.contactVoxels!;
    assert.ok(voxels && voxels.count > 0, 'contactVoxels required');
    const expectedNormal = new THREE.Vector3(0, -Math.sin(Math.PI / 3), -Math.cos(Math.PI / 3)).normalize();
    const raycaster = new THREE.Raycaster();
    let maxBvhDist = 0;
    let maxRayErr = 0;
    let checked = 0;
    for (let i = 0; i < voxels.count; i++) {
        const vx = footprintX(voxels, i);
        const vy = footprintY(voxels, i);
        const vz = footprintZ(voxels, i);
        assert.ok(vz !== null, 'voxel must carry Z');

        const hit = bvh.closestPointToPoint(
            new THREE.Vector3(vx, vy, vz),
            { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 },
        );
        assert.ok(hit, 'BVH hit expected');
        maxBvhDist = Math.max(maxBvhDist, hit.distance);

        if (Math.abs(vx - Math.round(vx / 4) * 4) < 0.05 && Math.abs(vy - Math.round(vy / 2) * 2) < 0.05) {
            raycaster.set(new THREE.Vector3(vx, vy, 0.01), new THREE.Vector3(0, 0, 1));
            const hits = raycaster.intersectObject(mesh, false);
            const undersideHit = hits.find((h) => h.face && h.face.normal.dot(expectedNormal) > 0.98);
            assert.ok(undersideHit, `expected upward ray hit on rotated underside at (${vx}, ${vy})`);
            maxRayErr = Math.max(maxRayErr, Math.abs(undersideHit.point.z - vz));
            checked++;
        }
    }
    assert.ok(checked >= 10, `expected >= 10 raycast parity samples, got ${checked}`);
    assert.ok(maxBvhDist <= 0.25, `steep-flat-wedge max voxel-to-mesh distance ${maxBvhDist.toFixed(3)} mm exceeds 0.25 mm`);
    assert.ok(maxRayErr <= 0.05, `steep-flat-wedge max raycast underside Z error ${maxRayErr.toFixed(3)} mm exceeds 0.05 mm`);
    assert.ok((island.maxZ ?? 0) > island.baseZ, 'maxZ must exceed baseZ');
});
