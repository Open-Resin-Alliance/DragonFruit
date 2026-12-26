import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { initializeBVH } from '../../../utils/bvh';
import { annotateAndCountSupports, buildIslandContactGrid } from '../../../volumeAnalysis/Islands/contactGrid';
import type { DetectedIsland, TipInfo } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { getSnapshot, resetKickstandsInState, resetStore, setSnapshot } from '../../state';
import type { SupportState } from '../../types';
import { computeAutoSupportPlan } from '../autoPlace';
import { SIZING_BANDS } from '../settings';
import { generateDiskCoveringPerturbations } from '../contactPerturbation';
import { collectSupportTips } from '../coverage';
import { setModelMesh } from '../meshStore';
import { selectIslandsForPlacement } from '../settings';

initializeBVH();

function makeBoxNoUv(
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    minZ: number,
    maxZ: number,
): THREE.BufferGeometry {
    const geom = new THREE.BoxGeometry(maxX - minX, maxY - minY, maxZ - minZ).toNonIndexed();
    geom.deleteAttribute('uv');
    geom.translate((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    geom.computeVertexNormals();
    return geom;
}

function collectAllTips(support: SupportState, modelId?: string): Array<{ x: number; y: number; z: number }> {
    return collectSupportTips(support, modelId, { includeNonBridgingTwigs: true });
}

function minTipXyDist(
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    target: { x: number; y: number; z: number },
    maxDz = 0.8,
): number {
    let best = Infinity;
    for (const t of tips) {
        if (Math.abs(t.z - target.z) > maxDz) continue;
        const d = Math.hypot(t.x - target.x, t.y - target.y);
        if (d < best) best = d;
    }
    return best;
}

test('O6.2: supportAllMinimaIslands preserves close coincident + subApex + micro minimaOnly islands while still suppressing trivial wall-backed overhang ledges', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o6-2-minima-coincident';

    // Elevated horizontal plate z in [12.0, 15.0], x in [-4, 4], y in [-4, 4],
    // plus a grounded side pillar x in [8, 12], y in [-4, 4], z in [0, 18] with a tiny 0.25 mm ledge at z in [14, 16]
    const plate = makeBoxNoUv(-4, 4, -4, 4, 12.0, 15.0);
    const pillar = makeBoxNoUv(8, 12, -4, 4, 0, 18.0);
    const trivialLedgeBox = makeBoxNoUv(7.75, 8.05, -2, 2, 14.0, 16.0);
    const merged = mergeGeometries([plate, pillar, trivialLedgeBox], false);
    assert.ok(merged, 'merged fixture geometry');
    (merged as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);

    const subApexPt = { x: -0.36, y: 0.18, z: 12.0 };
    const inter1: DetectedIsland = {
        id: 'v-inter-1',
        source: 'voxel',
        class: 'intersection',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.0, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.04,
        prominenceMm: 0.08,
        lateralWallDistMm: 0.20,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        subApexes: [subApexPt],
    };
    const inter2: DetectedIsland = {
        id: 'v-inter-2',
        source: 'voxel',
        class: 'intersection',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.36, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.04,
        prominenceMm: 0.08,
        lateralWallDistMm: 0.20,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const microMinima: DetectedIsland = {
        id: 'm-micro-1',
        source: 'minima',
        class: 'minimaOnly',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.36, 0.38, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.01,
        prominenceMm: 0.07,
        lateralWallDistMm: 0.20,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const trivialLedge: DetectedIsland = {
        id: 'o-trivial-ledge',
        source: 'overhang',
        contact: new THREE.Vector3(7.88, 0, 14.0),
        baseZ: 14.0,
        maxZ: 14.0,
        areaMm2: 1.0,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        maxCantileverStandoffMm: 0.25,
        coreBackedFraction: 0.98,
        contactVoxels: footprintFromPoints([
            { x: 7.85, y: -1.0, z: 14.0 },
            { x: 7.88, y: 0.0, z: 14.0 },
            { x: 7.85, y: 1.0, z: 14.0 },
        ]),
    };

    const islands = [inter1, inter2, microMinima, trivialLedge];
    const settingsOverride = {
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        supportAllMinimaIslands: true,
        supportAllIslands: false,
        suppressTrivialOverhangLedges: true,
    };

    try {
        // Stage B selection: 0 crowding drops on inter1, inter2, microMinima; trivialLedge still suppressed
        const sel = selectIslandsForPlacement(islands, settingsOverride);
        const selIds = new Set(sel.selected.map((i) => i.id));
        assert.equal(selIds.has('v-inter-1'), true, 'inter1 must survive Stage B');
        assert.equal(selIds.has('v-inter-2'), true, 'close inter2 (0.36 mm away) must survive Stage B');
        assert.equal(selIds.has('m-micro-1'), true, 'micro minimaOnly (0.38 mm away) must survive Stage B');
        assert.equal(selIds.has('o-trivial-ledge'), false, 'trivial wall-backed overhang ledge must still be suppressed');

        const plan = computeAutoSupportPlan(islands, modelId, settingsOverride, undefined, mesh);
        assert.ok(plan, 'O6.2 plan should be created');
        const tips = collectAllTips(plan.support);

        assert.ok(
            minTipXyDist(tips, inter1.contact) <= 0.29,
            `inter1 must have a placed tip within 0.29 mm XY (got ${minTipXyDist(tips, inter1.contact).toFixed(3)} mm)`,
        );
        assert.ok(
            minTipXyDist(tips, inter2.contact) <= 0.29,
            `inter2 must have a placed tip within 0.29 mm XY (got ${minTipXyDist(tips, inter2.contact).toFixed(3)} mm)`,
        );
        assert.ok(
            minTipXyDist(tips, subApexPt) <= 0.29,
            `inter1 subApex must have a placed tip within 0.29 mm XY (got ${minTipXyDist(tips, subApexPt).toFixed(3)} mm)`,
        );
        assert.ok(
            minTipXyDist(tips, microMinima.contact) <= 0.29,
            `microMinima must have a placed tip within 0.29 mm XY (got ${minTipXyDist(tips, microMinima.contact).toFixed(3)} mm)`,
        );

        // Trivial 0° wall-backed ledge still gets 0 supports
        const ledgeTips = tips.filter(
            (t) => Math.abs(t.z - 14.0) <= 1.0 && t.x >= 7.0 && t.x <= 8.5,
        );
        assert.equal(ledgeTips.length, 0, `trivial wall-backed overhang ledge must get 0 supports, got ${ledgeTips.length}`);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O6.3 tricky pocket/lip island perturbation retry and tightened neighbor shadow', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o6-3-pocket-and-shadow';

    // 1) Wall-grazed pocket/lip:
    //    - Upper lip: x in [-4.0, 0.04], y in [-3.0, 3.0], z in [12.0, 15.0]
    //    - Vertical step wall at x = 0.04: x in [0.04, 3.0], y in [-3.0, 3.0], z in [10.5, 15.0]
    //    - Narrow pocket cheeks enclosing (0, 0, 12.0) on +Y/-Y at y in [0.06, 0.50] and [-0.50, -0.06], x in [-0.06, 0.04], z in [10.5, 12.0]
    //    Exact (0.0, 0.0, 12.0) fails cone/frustum collision, while shifting -0.14..-0.18 mm in -X clears the pocket and routes to the plate.
    const lipBox = makeBoxNoUv(-4.0, 0.04, -3.0, 3.0, 12.0, 15.0);
    const stepWall = makeBoxNoUv(0.04, 3.0, -3.0, 3.0, 10.5, 15.0);
    const cheekPosY = makeBoxNoUv(-0.06, 0.04, 0.06, 0.60, 10.5, 12.0);
    const cheekNegY = makeBoxNoUv(-0.06, 0.04, -0.60, -0.06, 10.5, 12.0);

    // 2) False-positive 4.0 mm neighbor shadow:
    //    - Upper shelf: x in [8.0, 14.0], y in [-3.0, 3.0], z in [12.0, 16.0]
    //    - Blocking lower slab directly beneath x=11.8: x in [11.2, 14.5], y in [-3.0, 3.0], z in [0.0, 11.4] (grounded, blocks -Z and dogleg)
    //    - Protected minima at (11.8, 0, 12.0) has lower Z than anchor at (10.0, 0, 12.5) so it runs first (no host yet),
    //      then anchor places a trunk at x=10.0 (1.8 mm away). Without tightened analytics radius, 1.8 < 4.0 falsely marks m-shadowed covered!
    const upperShelf = makeBoxNoUv(8.0, 14.0, -3.0, 3.0, 12.0, 16.0);
    const anchorStep = makeBoxNoUv(8.0, 10.6, -3.0, 3.0, 12.5, 16.0);
    const lowerBlocker = makeBoxNoUv(11.1, 14.5, -3.0, 3.0, 0.0, 11.4);

    const merged = mergeGeometries([lipBox, stepWall, cheekPosY, cheekNegY, upperShelf, anchorStep, lowerBlocker], false);
    assert.ok(merged, 'O6.3 merged fixture geometry');
    (merged as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);

    const pocketLipIsland: DetectedIsland = {
        id: 'm-pocket-lip',
        source: 'minima',
        class: 'minimaOnly',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.0, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.05,
        prominenceMm: 0.25,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    const anchorIsland: DetectedIsland = {
        id: 'v-shelf-anchor',
        source: 'voxel',
        class: 'intersection',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(10.0, 0.0, 12.5),
        baseZ: 12.5,
        maxZ: 12.5,
        areaMm2: 0.5,
        prominenceMm: 0.5,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    const shadowedMinima: DetectedIsland = {
        id: 'm-shadowed',
        source: 'minima',
        class: 'minimaOnly',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(11.8, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.04,
        prominenceMm: 0.15,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    try {
        // Direct check on generateDiskCoveringPerturbations: shifts away from x=0.04 wall within standard O7.2 bounds
        const perturbs = generateDiskCoveringPerturbations({
            originPos: { x: 0.0, y: 0.0, z: 12.0 },
            tipDiameterMm: 0.40,
            mesh,
            maxCandidates: 6,
        });
        assert.ok(perturbs.length >= 1 && perturbs.length <= 6, `expected 1..6 bounded perturbations, got ${perturbs.length}`);
        for (const p of perturbs) {
            assert.ok(p.offsetMm <= Math.max(0.18, 0.65 * 0.40) + 1e-6, `perturbation offset ${p.offsetMm} exceeds standard maxOffsetMm`);
            const dz = p.pos.z - 12.0;
            assert.ok(dz >= -0.14 - 1e-6 && dz <= 0.24 + 1e-6, `perturbation dz ${dz} outside [-0.14, +0.24] mm`);
            assert.ok(p.rawNormal.z < -0.04, `perturbation normal must face downward`);
        }

        const plan = computeAutoSupportPlan(
            [pocketLipIsland, anchorIsland, shadowedMinima],
            modelId,
            {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                supportAllMinimaIslands: true,
                supportAllIslands: false,
                suppressTrivialOverhangLedges: true,
            },
            undefined,
            mesh,
        );
        assert.ok(plan, 'O6.3 plan should be created');
        const tips = collectAllTips(plan.support);

        const tipDiaMm = 0.40;
        const maxXyTol = 0.5 * tipDiaMm + 0.12;

        const lipDist = minTipXyDist(tips, pocketLipIsland.contact, 0.35);
        assert.ok(
            lipDist <= maxXyTol,
            `wall-grazed pocket/lip island must receive a support within ${maxXyTol.toFixed(2)} mm XY (got ${lipDist.toFixed(3)} mm)`,
        );

        const shadowDist = minTipXyDist(tips, shadowedMinima.contact, 0.35);
        assert.ok(
            shadowDist <= maxXyTol,
            `1.8 mm neighbor-shadowed protected island must receive a support within ${maxXyTol.toFixed(2)} mm XY (got ${shadowDist.toFixed(3)} mm)`,
        );

        const orphans = plan.result.analytics?.forestReport?.orphans ?? [];
        assert.equal(orphans.length, 0, `expected 0 orphans, got ${orphans.length}`);
        const aboveContact = orphans.filter((o) => (o.reason as string) === 'aboveContact').length;
        assert.equal(aboveContact, 0, `expected 0 aboveContact, got ${aboveContact}`);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O7.2a: coincident intersection island with contactVoxels sitting 1.2 mm from an overhang trunk gets its own support under supportAllMinimaIslands', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o7-2a-coincident-voxels-shadow';

    const slab = makeBoxNoUv(-4, 4, -3, 3, 12.0, 15.0);
    (slab as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(slab, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);

    const overhangIsland: DetectedIsland = {
        id: 'o-neighbor',
        source: 'overhang',
        contact: new THREE.Vector3(-1.2, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 2.0,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([
            { x: -1.4, y: 0.0, z: 12.0 },
            { x: -1.2, y: 0.0, z: 12.0 },
            { x: -1.0, y: 0.0, z: 12.0 },
        ]),
    };

    const coincidentWithVoxels: DetectedIsland = {
        id: 'v-coincident-1p2',
        source: 'voxel',
        class: 'intersection',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.0, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.12,
        prominenceMm: 0.12,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([
            { x: -0.1, y: 0.0, z: 12.0 },
            { x: 0.0, y: 0.0, z: 12.0 },
            { x: 0.1, y: 0.0, z: 12.0 },
        ]),
    };

    try {
        const plan = computeAutoSupportPlan(
            [overhangIsland, coincidentWithVoxels],
            modelId,
            {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                supportAllMinimaIslands: true,
                supportAllIslands: false,
                suppressTrivialOverhangLedges: true,
            },
            undefined,
            mesh,
        );
        assert.ok(plan, 'O7.2a plan should be created');
        const tips = collectAllTips(plan.support);
        const distToCoincident = minTipXyDist(tips, coincidentWithVoxels.contact, 0.35);
        assert.ok(
            distToCoincident <= 0.32,
            `coincident island with contactVoxels 1.2 mm from overhang trunk must get its own tip within 0.32 mm XY (got ${distToCoincident.toFixed(3)} mm)`,
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O7.2b: steep 55-60deg downward tooth minima shifts up unobstructed flank via extended perturbation and annotates supported=true at 0.05mm layer height', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o7-2b-steep-tooth-flank';

    // Downward-pointing cone: radius=2.5mm, height=3.6mm -> slope atan(3.6/2.5) = 55.2 deg
    // Apex at (0, 0, 12.0), base at z = 15.6.
    const cone = new THREE.ConeGeometry(2.5, 3.6, 24).toNonIndexed();
    cone.deleteAttribute('uv');
    cone.rotateX(-Math.PI / 2);
    cone.translate(0, 0, 12.0 + 1.8);
    cone.computeVertexNormals();

    // Small grounded pin directly below the apex blocking exact (0,0,12.0) while leaving flanks at r >= 0.18 mm clear.
    const apexBlocker = makeBoxNoUv(-0.14, 0.14, -0.14, 0.14, 0.0, 11.96);
    const merged = mergeGeometries([cone, apexBlocker], false);
    assert.ok(merged, 'O7.2b merged cone + blocker');
    (merged as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);

    const toothIsland: DetectedIsland = {
        id: 'm-steep-tooth',
        source: 'minima',
        class: 'minimaOnly',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.0, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.05,
        prominenceMm: 1.5,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    try {
        const extPerturbs = generateDiskCoveringPerturbations({
            originPos: { x: 0.0, y: 0.0, z: 12.0 },
            tipDiameterMm: 0.28,
            mesh,
            extendedSearch: true,
        });
        assert.ok(extPerturbs.length >= 1, 'extended perturbation should find flank contacts on 55° cone');
        assert.ok(
            extPerturbs.some((p) => p.pos.z - 12.0 >= 0.16 && p.pos.z - 12.0 <= 0.36),
            `expected at least one flank-climbing perturbation with dz in [0.16, 0.36] mm, got dzs=${extPerturbs.map((p) => (p.pos.z - 12.0).toFixed(3)).join(',')}`,
        );

        const plan = computeAutoSupportPlan(
            [toothIsland],
            modelId,
            {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                supportAllMinimaIslands: true,
                supportAllIslands: false,
                suppressTrivialOverhangLedges: true,
            },
            undefined,
            mesh,
        );
        assert.ok(plan, 'O7.2b plan should be created');
        const tips = collectAllTips(plan.support);
        assert.ok(tips.length >= 1, 'steep tooth minima must receive at least 1 support tip');

        const nearTooth = tips.find((t) => Math.hypot(t.x, t.y) <= 0.45 && t.z >= 11.9 && t.z <= 12.40);
        assert.ok(nearTooth, `expected placed tip on tooth flank within 0.45 mm XY & z in [11.9, 12.40], got ${JSON.stringify(tips)}`);

        const tipInfos: TipInfo[] = tips.map((t) => ({
            pos: new THREE.Vector3(t.x, t.y, t.z),
            diameterMm: 0.28,
        }));
        const grid = buildIslandContactGrid([toothIsland]);
        const [annotated] = annotateAndCountSupports([toothIsland], grid, tipInfos, 0, 10, 0.05);
        assert.equal(annotated.supported, true, 'annotateAndCountSupports must mark flank-perturbed tooth minima supported=true at layerHeightMm=0.05');
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O8: a perturbation retry onto a narrower face re-caps the contact cone diameter', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o8-narrow-retry';

    // Broad underside at z=20 for x in [0,4]. A 0.25 mm-wide rail/tooth runs
    // from that face at x in [-0.65,0], z=20. Above z=15 and >=5 mm² so the
    // small-island SDF bypass is not the path under test.
    const slab = makeBoxNoUv(0, 4, -3, 3, 20, 23);
    const tooth = makeBoxNoUv(-0.65, 0, -0.125, 0.125, 20, 20.2);
    const merged = mergeGeometries([slab, tooth], false);
    assert.ok(merged, 'O8 merged fixture');
    (merged as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);

    // Pre-existing contact 0.3 mm higher and 0.19 mm to the side of the seed.
    // `filterAlreadySupported` skips it (tip above seed + 0.25) but the tip
    // conflict rejects the seed as already supported; its root sits far away
    // so root spacing does not block the retried trunk.
    const base = getSnapshot();
    const preRoot: SupportState['roots'][string] = {
        id: 'pre-root',
        modelId,
        transform: { pos: { x: 5, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 1.0,
        diskHeight: 0.5,
        coneHeight: 0.5,
    };
    const preTrunk: SupportState['trunks'][string] = {
        id: 'pre-trunk',
        modelId,
        typeId: 'trunk',
        rootId: preRoot.id,
        segments: [{
            id: 'pre-seg',
            diameter: 0.4,
            bottomJoint: { id: 'pre-bj', pos: { x: 5, y: 0, z: 0.5 }, diameter: 0.4 },
            topJoint: { id: 'pre-tj', pos: { x: 0.22, y: 0, z: 17.8 }, diameter: 0.4 },
        }],
        contactCone: {
            id: 'pre-cone',
            pos: { x: 0.22, y: 0, z: 20.3 },
            normal: { x: 0, y: 0, z: -1 },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 1.6,
                bodyDiameterMm: 0.4,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };
    setSnapshot({
        ...base,
        roots: { ...base.roots, [preRoot.id]: preRoot },
        trunks: { ...base.trunks, [preTrunk.id]: preTrunk },
    });

    const island: DetectedIsland = {
        id: 'm-narrow-retry',
        source: 'minima',
        class: 'minimaOnly',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.03, 0, 20),
        baseZ: 20,
        maxZ: 20,
        areaMm2: 6,
        prominenceMm: 1.5,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    try {
        const plan = computeAutoSupportPlan([island], modelId, {
            debugSkipAutoBracing: true,
            stabilizationEnabled: false,
            supportAllMinimaIslands: true,
            suppressTrivialOverhangLedges: true,
            sizeScale: 0.45,
            modelScaleEnabled: false,
        }, undefined, mesh);
        assert.ok(plan, 'O8 plan should be created');

        const cones: Array<{
            pos: { x: number; y: number; z: number };
            contactDiameterMm: number | undefined;
        }> = [];
        for (const trunk of Object.values(plan.support.trunks)) {
            if (trunk.contactCone) {
                cones.push({ pos: trunk.contactCone.pos, contactDiameterMm: trunk.contactCone.profile.contactDiameterMm });
            }
        }
        for (const branch of Object.values(plan.support.branches)) {
            if (branch.contactCone) {
                cones.push({ pos: branch.contactCone.pos, contactDiameterMm: branch.contactCone.profile.contactDiameterMm });
            }
        }
        for (const leaf of Object.values(plan.support.leaves)) {
            cones.push({ pos: leaf.contactCone.pos, contactDiameterMm: leaf.contactCone.profile.contactDiameterMm });
        }

        const onTooth = cones.filter((cone) =>
            cone.pos.x <= -0.3 && Math.abs(cone.pos.y) <= 0.2);
        assert.ok(
            onTooth.length >= 1,
            `expected a retried contact on the narrow tooth, got ${JSON.stringify(cones.map((cone) => ({
                x: cone.pos.x, y: cone.pos.y, z: cone.pos.z, d: cone.contactDiameterMm,
            })))}`,
        );
        for (const cone of onTooth) {
            assert.ok(
                cone.contactDiameterMm !== undefined && cone.contactDiameterMm <= 0.226,
                `retry cone must be capped to 0.9 x the 0.25 mm face (~0.225), got ${cone.contactDiameterMm}`,
            );
            assert.ok(
                cone.contactDiameterMm < 0.279,
                'retry cone must not keep the 0.28 mm band cap from the broad seed face',
            );
        }
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O7.2c: close pair of minima/coincident islands 0.26 mm apart both receive supports under supportAllMinimaIslands', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o7-2c-close-pair';

    const plate = makeBoxNoUv(-4, 4, -4, 4, 12.0, 15.0);
    (plate as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(plate, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);

    const pairA: DetectedIsland = {
        id: 'm-pair-a',
        source: 'minima',
        class: 'minimaOnly',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.0, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.03,
        prominenceMm: 0.10,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const pairB: DetectedIsland = {
        id: 'v-pair-b',
        source: 'voxel',
        class: 'intersection',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0.26, 0.0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 0.03,
        prominenceMm: 0.10,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    try {
        const plan = computeAutoSupportPlan(
            [pairA, pairB],
            modelId,
            {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                supportAllMinimaIslands: true,
                supportAllIslands: false,
                suppressTrivialOverhangLedges: true,
                sizingBand: { ...SIZING_BANDS.detail },
            },
            undefined,
            mesh,
        );
        assert.ok(plan, 'O7.2c plan should be created');
        const tips = collectAllTips(plan.support);
        const nearTips = tips.filter((t) => Math.abs(t.z - 12.0) <= 0.35 && Math.hypot(t.x - 0.13, t.y) <= 0.60);
        assert.ok(nearTips.length >= 2, `close pair 0.26 mm apart must both receive supports (got ${nearTips.length} tips near pair)`);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});
