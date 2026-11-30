import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import '../state';
import { clearHistory } from '@/history/historyStore';
import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import { clearAllSDFCaches, getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { probeAngledShortBridge } from '../PlacementLogic/shortBridgeProbe';
import { setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import {
    buildCavityBridge,
    classifyLocalNarrowEscapeFeature,
    resolveGrazedDownwardApexNormal,
} from '../SupportTypes/Trunk/useTrunkPlacement';
import { measureHorizontalCrossSectionAtZ } from '../autoSupport/spikeTwigRouter';
import { resetStore } from '../state';
import type { Stick, Twig, Vec3 } from '../types';

const MODEL_ID = 'wave-j-test-model';

function makeMesh(geoms: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const normalized = geoms.map((g) => {
        const nonIdx = g.index ? g.toNonIndexed() : g;
        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', nonIdx.getAttribute('position'));
        return posOnly;
    });
    const soup = normalized.length === 1 ? normalized[0] : mergeGeometries(normalized)!;
    assert.ok(soup, 'merged geometry');
    soup.computeVertexNormals();
    accelerateGeometry(soup);
    const mesh = new THREE.Mesh(soup, new THREE.MeshBasicMaterial());
    mesh.userData = { modelId: MODEL_ID };
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeDownwardConeGeometry(
    cx: number,
    cy: number,
    zBottom: number,
    zTop: number,
    rBottom: number,
    rTop: number,
    segments = 16,
): THREE.BufferGeometry {
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const topRing: Array<[number, number, number]> = [];
    const botRing: Array<[number, number, number]> = [];
    for (let i = 0; i < segments; i++) {
        const ang = (i / segments) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        topRing.push([cx + c * rTop, cy + s * rTop, zTop]);
        botRing.push([cx + c * rBottom, cy + s * rBottom, zBottom]);
    }
    const topCenter: [number, number, number] = [cx, cy, zTop];
    const botCenter: [number, number, number] = [cx, cy, zBottom];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        pushTri(topCenter, topRing[i], topRing[next]);
        if (rBottom > 1e-6) {
            pushTri(botCenter, botRing[next], botRing[i]);
            pushTri(botRing[i], botRing[next], topRing[next]);
            pushTri(botRing[i], topRing[next], topRing[i]);
        } else {
            pushTri(botCenter, topRing[next], topRing[i]);
        }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return geom;
}

/** Narrow 70 deg downward cone tilted toward +X around its apex so one flank grazes slightly upward. */
function makeTiltedDownwardSpike(apex: Vec3, tiltDeg = 23, heightMm = 3.0, rTop = 0.85): THREE.BufferGeometry {
    const cone = makeDownwardConeGeometry(0, 0, 0, heightMm, 0, rTop, 16);
    cone.rotateY(THREE.MathUtils.degToRad(tiltDeg));
    cone.translate(apex.x, apex.y, apex.z);
    return cone;
}

function raycastMesh(mesh: THREE.Mesh, origin: Vec3, dir: Vec3): THREE.Intersection | null {
    const rc = new THREE.Raycaster(
        new THREE.Vector3(origin.x, origin.y, origin.z),
        new THREE.Vector3(dir.x, dir.y, dir.z).normalize(),
    );
    return rc.intersectObject(mesh, false)[0] ?? null;
}

function countRaycasterCalls<T>(fn: () => T): { result: T; calls: number } {
    const orig = THREE.Raycaster.prototype.intersectObject;
    let calls = 0;
    THREE.Raycaster.prototype.intersectObject = function patchedIntersectObject(
        this: THREE.Raycaster,
        ...args: Parameters<typeof orig>
    ) {
        calls += 1;
        return orig.apply(this, args);
    } as typeof orig;
    try {
        const result = fn();
        return { result, calls };
    } finally {
        THREE.Raycaster.prototype.intersectObject = orig;
    }
}

beforeEach(() => {
    clearAllSDFCaches();
    clearHistory();
    resetStore();
    setSettings(createDefaultSettings());
});

afterEach(() => {
    clearAllSDFCaches();
    clearHistory();
    resetStore();
});

test('(1) blocked narrow downward spike escapes to Twig with origin: spike', () => {
    const settings = createDefaultSettings();
    const spike = makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16);
    const lowerBody = new THREE.BoxGeometry(5.0, 6.0, 3.0).rotateY(-0.35).translate(2.0, 0, 8.2);
    const mesh = makeMesh([spike, lowerBody]);

    const tipPos: Vec3 = { x: 0, y: 0, z: 12.0 };
    const tipNormal: Vec3 = { x: 0, y: 0, z: -1 };
    const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, false);
    assert.equal(feature.isNarrowFeature, true, 'narrow downward spike must classify as narrow feature');

    const built = buildCavityBridge(tipPos, tipNormal, MODEL_ID, mesh, undefined, {
        mode: 'manualNarrowEscape',
        isPreview: false,
        probeNormal: feature.probeNormal,
    });
    assert.ok(built, 'blocked narrow spike must build angled bridge');
    assert.equal(built.kind, 'twig');
    assert.equal((built.entity as Twig).origin, 'spike');
});

test('(2) grazed downward spike/fin flank snaps apexPos and runs trunk-first before Twig escape', () => {
    const settings = createDefaultSettings();
    const openSpikeMesh = makeMesh([makeTiltedDownwardSpike({ x: 0, y: 0, z: 12.0 }, 23, 3.0, 0.80)]);
    // Raycast from (-X) into upper grazed flank near apex -> face normal tilts slightly upward (+0.10 <= nz <= 0.20)
    const grazedHit = raycastMesh(openSpikeMesh, { x: -3, y: 0, z: 12.22 }, { x: 1, y: 0, z: -0.05 });
    assert.ok(grazedHit && grazedHit.face, 'expected grazed flank hit');
    const grazedTip: Vec3 = { x: grazedHit.point.x, y: grazedHit.point.y, z: grazedHit.point.z };
    const grazedNormal: Vec3 = { x: -0.99, y: 0, z: 0.12 };

    const rescued = resolveGrazedDownwardApexNormal(openSpikeMesh, grazedHit, grazedTip, grazedNormal, settings, false);
    assert.ok(rescued, 'grazed narrow spike flank must be rescued');
    assert.ok(
        Math.hypot(rescued.apexPos.x, rescued.apexPos.y, rescued.apexPos.z - 12.0) <= 0.25,
        `apexPos must snap to spike apex near (0,0,12), got ${JSON.stringify(rescued.apexPos)}`,
    );
    assert.ok(rescued.apexNormal.z <= -0.35, `apexNormal must point downward, got ${rescued.apexNormal.z}`);

    // Unobstructed spike above plate builds vertical Trunk via trunk-first
    const trunkRes = buildTrunkData({
        tipPos: rescued.apexPos,
        tipNormal: rescued.apexNormal,
        modelId: MODEL_ID,
        mesh: openSpikeMesh,
    });
    assert.equal(trunkRes.error, undefined, `unobstructed snapped spike must build clean Trunk, got ${trunkRes.error}`);

    // Same grazed spike inside a blocked pocket falls back to Twig
    const blockedMesh = makeMesh([
        makeTiltedDownwardSpike({ x: 0, y: 0, z: 12.0 }, 23, 3.0, 0.80),
        new THREE.BoxGeometry(5.5, 6.0, 3.0).rotateY(-0.32).translate(1.5, 0, 8.2),
    ]);
    const blockedRescued = resolveGrazedDownwardApexNormal(blockedMesh, grazedHit, grazedTip, grazedNormal, settings, false);
    assert.ok(blockedRescued, 'grazed blocked spike must rescue apex');
    const blockedTrunk = buildTrunkData({
        tipPos: blockedRescued.apexPos,
        tipNormal: blockedRescued.apexNormal,
        modelId: MODEL_ID,
        mesh: blockedMesh,
    });
    assert.ok(blockedTrunk.error || blockedTrunk.stagnated || blockedTrunk.exhaustedBudget, 'pocket blocks vertical trunk');

    const twigEscape = buildCavityBridge(
        blockedRescued.apexPos,
        blockedRescued.apexNormal,
        MODEL_ID,
        blockedMesh,
        undefined,
        {
            mode: 'manualNarrowEscape',
            isPreview: false,
            probeNormal: blockedRescued.apexNormal,
            wasGrazedSteepFlank: true,
            residualFlankCapMm: blockedRescued.residualFlankCapMm,
        },
    );
    assert.ok(twigEscape, 'blocked grazed spike must escape to Twig');
    assert.equal(twigEscape.kind, 'twig');
    assert.equal((twigEscape.entity as Twig).origin, 'spike');
});

test('(3) J1 vertical block wall and upward top surface (nz > 0.20) hard-reject ANGLE_TOO_STEEP', () => {
    const settings = createDefaultSettings();
    const blockMesh = makeMesh([new THREE.BoxGeometry(20, 20, 20).translate(0, 0, 15)]);

    const wallHit = raycastMesh(blockMesh, { x: 15, y: 0, z: 15 }, { x: -1, y: 0, z: 0 });
    assert.equal(
        resolveGrazedDownwardApexNormal(blockMesh, wallHit, { x: 10, y: 0, z: 15 }, { x: 1, y: 0, z: 0 }, settings, false),
        null,
        'vertical block wall center must reject',
    );
    assert.equal(
        resolveGrazedDownwardApexNormal(blockMesh, wallHit, { x: 10, y: 0, z: 5.1 }, { x: 0.99, y: 0, z: 0.12 }, settings, false),
        null,
        'vertical block wall bottom edge must reject via G2b bulk check',
    );
    assert.equal(
        classifyLocalNarrowEscapeFeature(blockMesh, { x: 10, y: 0, z: 5.1 }, { x: 0.99, y: 0, z: 0.12 }, settings, false).isNarrowFeature,
        false,
        'vertical block wall edge must not classify as narrow feature',
    );

    const topHit = raycastMesh(blockMesh, { x: 0, y: 0, z: 30 }, { x: 0, y: 0, z: -1 });
    assert.equal(
        resolveGrazedDownwardApexNormal(blockMesh, topHit, { x: 0, y: 0, z: 25 }, { x: 0, y: 0, z: 1 }, settings, false),
        null,
        'upward top surface nz = 1.0 must hard-reject',
    );
    assert.equal(
        resolveGrazedDownwardApexNormal(blockMesh, topHit, { x: 0, y: 0, z: 25 }, { x: 0.97, y: 0, z: 0.24 }, settings, false),
        null,
        'upward surface nz = 0.24 > 0.20 must hard-reject',
    );
});

test('(4) J-B1 rejects Ø 3-5.5 mm convex boss lower poles and 20 mm < 0.85 mm cape hems via G2b', () => {
    const settings = createDefaultSettings();

    // Ø 4.0 mm spherical boss (R = 2.0 mm, lower pole at (0, 0, 12.0))
    const bossMesh = makeMesh([new THREE.SphereGeometry(2.0, 24, 16).translate(0, 0, 14.0)]);
    const bossSdf = getOrCreateSDFCache(bossMesh);
    bossSdf.refreshMatrix();
    const bossSlice50 = measureHorizontalCrossSectionAtZ(bossSdf, 0, 0, 12.50, 1.8);
    assert.ok(bossSlice50.minSpanMm > 0.85, `boss 0.50mm slice width ${bossSlice50.minSpanMm} > 0.85mm`);

    assert.equal(
        resolveGrazedDownwardApexNormal(bossMesh, null, { x: 0.2, y: 0, z: 12.05 }, { x: 0.99, y: 0, z: 0.12 }, settings, false),
        null,
        'Ø 4 mm convex boss grazed lower pole must be rejected (warm)',
    );
    assert.equal(
        classifyLocalNarrowEscapeFeature(bossMesh, { x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, settings, false).isNarrowFeature,
        false,
        'Ø 4 mm convex boss lower pole must not classify as narrow feature',
    );

    // Cold BVH path on Ø 5.2 mm boss (R = 2.6 mm)
    const wideBossMesh = makeMesh([new THREE.SphereGeometry(2.6, 24, 16).translate(0, 0, 14.6)]);
    assert.equal(
        resolveGrazedDownwardApexNormal(wideBossMesh, null, { x: 0.2, y: 0, z: 12.05 }, { x: 0.99, y: 0, z: 0.12 }, settings, true),
        null,
        'Ø 5.2 mm convex boss must be rejected on cold BVH preview too',
    );
    assert.equal(hasWarmSDFCache(wideBossMesh), false, 'cold boss check must not warm SDFCache');

    // 20 mm-wide, 0.60 mm-thick cape hem / shell lip (bottom at z = 12.0)
    const capeHemMesh = makeMesh([new THREE.BoxGeometry(20.0, 0.60, 8.0).translate(0, 0, 16.0)]);
    const capeSdf = getOrCreateSDFCache(capeHemMesh);
    capeSdf.refreshMatrix();
    const capeSlice50 = measureHorizontalCrossSectionAtZ(capeSdf, 0, 0, 12.50, 1.8);
    assert.ok(capeSlice50.maxSpanMm > 1.20, `cape hem 0.50mm maxSpan ${capeSlice50.maxSpanMm} > 1.20mm`);

    assert.equal(
        resolveGrazedDownwardApexNormal(capeHemMesh, null, { x: 0, y: 0.30, z: 12.05 }, { x: 0, y: 0.99, z: 0.12 }, settings, false),
        null,
        '20 mm < 0.85 mm cape hem must be rejected (warm)',
    );
    assert.equal(
        classifyLocalNarrowEscapeFeature(capeHemMesh, { x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, settings, false).isNarrowFeature,
        false,
        '20 mm cape hem must not classify as narrow feature',
    );

    const coldCapeMesh = makeMesh([new THREE.BoxGeometry(20.0, 0.60, 8.0).translate(0, 0, 16.0)]);
    assert.equal(
        resolveGrazedDownwardApexNormal(coldCapeMesh, null, { x: 0, y: 0.30, z: 12.05 }, { x: 0, y: 0.99, z: 0.12 }, settings, true),
        null,
        '20 mm cape hem must be rejected on cold BVH preview too',
    );
    assert.equal(hasWarmSDFCache(coldCapeMesh), false, 'cold cape hem check must not warm SDFCache');
});

test('(5) broad cavity ceiling (> 5.0 mm drop) preserves vertical Stick via manualBroadCavity', () => {
    const settings = createDefaultSettings();
    const ceiling = new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 19.0); // underside z = 18.0
    const floor = new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 9.0);    // top floor z = 10.0 (8 mm drop)
    const sideWall = new THREE.BoxGeometry(1, 10, 8).translate(2.0, 0, 14.0);
    const mesh = makeMesh([ceiling, floor, sideWall]);

    const tipPos: Vec3 = { x: 0, y: 0, z: 18.0 };
    const tipNormal: Vec3 = { x: 0, y: 0, z: -1 };
    const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, false);
    assert.equal(feature.isNarrowFeature, false, 'broad cavity ceiling must not classify as narrow feature');

    const built = buildCavityBridge(tipPos, tipNormal, MODEL_ID, mesh, undefined, {
        mode: 'manualBroadCavity',
        isPreview: false,
    });
    assert.ok(built, 'broad cavity must build vertical Stick');
    assert.equal(built.kind, 'stick');
    assert.equal((built.entity as Stick).origin, undefined);
});

test('(6) J-B2 Cold-SDF Zero-Allocation: preview probe/classify/bridge leaves hasWarmSDFCache(mesh) === false', () => {
    const settings = createDefaultSettings();
    const spikeMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16),
        new THREE.BoxGeometry(5.0, 6.0, 3.0).rotateY(-0.35).translate(2.0, 0, 8.2),
    ]);
    assert.equal(hasWarmSDFCache(spikeMesh), false);

    probeAngledShortBridge({
        mesh: spikeMesh,
        aPos: { x: 0, y: 0, z: 12.0 },
        aNormal: { x: 0, y: 0, z: -1 },
        twigRadiusMm: 0.18,
        minSpanMm: 0.6,
        maxSpanMm: 12.0,
        minDropZMm: 0.35,
        maxCantDeg: 60,
        requireInteriorBacking: true,
        allowColdSdf: false,
    });
    assert.equal(hasWarmSDFCache(spikeMesh), false, 'probeAngledShortBridge(allowColdSdf:false) keeps SDF cold');

    resolveGrazedDownwardApexNormal(spikeMesh, null, { x: 0.1, y: 0, z: 12.15 }, { x: 0.99, y: 0, z: 0.12 }, settings, true);
    assert.equal(hasWarmSDFCache(spikeMesh), false, 'resolveGrazedDownwardApexNormal(isPreview=true) keeps SDF cold');

    classifyLocalNarrowEscapeFeature(spikeMesh, { x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, settings, true);
    assert.equal(hasWarmSDFCache(spikeMesh), false, 'classifyLocalNarrowEscapeFeature(isPreview=true) keeps SDF cold');

    const narrowPreview = buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, spikeMesh, undefined, {
        mode: 'manualNarrowEscape',
        isPreview: true,
    });
    assert.ok(narrowPreview);
    assert.equal(hasWarmSDFCache(spikeMesh), false, 'buildCavityBridge(manualNarrowEscape, isPreview=true) keeps SDF cold');

    // Broad cavity Stick preview on cold mesh must also stay cold
    const broadCavityMesh = makeMesh([
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 19.0),
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 9.0),
    ]);
    const stickPreview = buildCavityBridge({ x: 0, y: 0, z: 18.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, broadCavityMesh, undefined, {
        mode: 'manualBroadCavity',
        isPreview: true,
    });
    assert.ok(stickPreview);
    assert.equal(stickPreview.kind, 'stick');
    assert.equal(hasWarmSDFCache(broadCavityMesh), false, 'buildCavityBridge(manualBroadCavity stick, isPreview=true) keeps SDF cold');
});

test('(7) J-B2 Ray-Count Budget: isBetterLanding pre-gate caps isPreview raycasts <= 17 / <= 33 / <= 50', () => {
    const emptySpikeMesh = makeMesh([makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16)]);

    const broadMiss = countRaycasterCalls(() =>
        buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, emptySpikeMesh, undefined, {
            mode: 'manualBroadCavity',
            isPreview: true,
        }),
    );
    assert.equal(broadMiss.result, null);
    assert.ok(broadMiss.calls <= 17, `manualBroadCavity miss raycasts ${broadMiss.calls} <= 17`);

    const narrowMiss = countRaycasterCalls(() =>
        buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, emptySpikeMesh, undefined, {
            mode: 'manualNarrowEscape',
            isPreview: true,
        }),
    );
    assert.equal(narrowMiss.result, null);
    assert.ok(narrowMiss.calls <= 33, `manualNarrowEscape miss raycasts ${narrowMiss.calls} <= 33`);

    const grazedMiss = countRaycasterCalls(() =>
        buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, emptySpikeMesh, undefined, {
            mode: 'manualNarrowEscape',
            isPreview: true,
            wasGrazedSteepFlank: true,
        }),
    );
    assert.equal(grazedMiss.result, null);
    assert.ok(grazedMiss.calls <= 50, `grazed steep flank miss raycasts ${grazedMiss.calls} <= 50`);

    // Large flat floor beneath spike: without isBetterLanding pre-gate, ~30 hits ran 18-ray collision checks each (~645 rays).
    const flatFloorMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16),
        new THREE.BoxGeometry(20, 20, 2).translate(0, 0, 8.0),
    ]);
    const sdfFloor = getOrCreateSDFCache(flatFloorMesh);
    sdfFloor.refreshMatrix();
    let clearChecks = 0;
    const preGateProbe = countRaycasterCalls(() =>
        probeAngledShortBridge({
            mesh: flatFloorMesh,
            sdf: sdfFloor,
            aPos: { x: 0, y: 0, z: 12.0 },
            aNormal: { x: 0, y: 0, z: -1 },
            twigRadiusMm: 0.18,
            minSpanMm: 0.6,
            maxSpanMm: 12.0,
            minDropZMm: 0.35,
            maxCantDeg: 60,
            requireInteriorBacking: true,
            offsetsMm: [0.25],
            radiiMm: [0],
            anglesDeg: [20, 38, 54],
            isBridgeClear: () => {
                clearChecks += 1;
                return true;
            },
        }),
    );
    assert.ok(preGateProbe.result, 'flat floor landing found');
    assert.ok(clearChecks <= 2, `isBetterLanding pre-gate must skip worse landings (clearChecks=${clearChecks})`);
    assert.ok(preGateProbe.calls <= 50, `pre-gated probe raycasts ${preGateProbe.calls} <= 50`);
});

test('(8) J-B3 built.error Collision Rejection returns null from buildCavityBridge', () => {
    // 8 mm broad cavity where r=0 vertical ray hits floor (0,0,10), while an offset baffle at x=0.38
    // sits inside the 1.0 mm stick shaft radius causing buildStick to return error = COLLISION_WITH_MODEL.
    const stickBlockedMesh = makeMesh([
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 19.0),
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 9.0),
        new THREE.BoxGeometry(2.0, 2.0, 0.6).translate(1.38, 0, 14.0),
    ]);
    const stickRes = buildCavityBridge({ x: 0, y: 0, z: 18.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, stickBlockedMesh, undefined, {
        mode: 'manualBroadCavity',
        isPreview: false,
    });
    assert.equal(stickRes, null, 'blocked Stick (built.error === COLLISION_WITH_MODEL) must return null');

    // Blocked Twig: ceiling at z=12, floor at z=9, thin baffle inside twig shaft radius at x=0.14
    const twigBlockedMesh = makeMesh([
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 13.0),
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 8.0),
        new THREE.BoxGeometry(2.0, 2.0, 0.4).translate(1.12, 0, 10.5),
    ]);
    const twigRes = buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, twigBlockedMesh, undefined, {
        mode: 'manualBroadCavity',
        isPreview: false,
    });
    assert.equal(twigRes, null, 'blocked Twig (built.error === COLLISION_WITH_MODEL) must return null');
});

test('(9) J-B3 origin: spike is stamped on manualNarrowEscape Twigs and NOT on manualBroadCavity', () => {
    const spikeMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16),
        new THREE.BoxGeometry(5.0, 6.0, 3.0).rotateY(-0.35).translate(2.0, 0, 8.2),
    ]);
    const narrow = buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, spikeMesh, undefined, {
        mode: 'manualNarrowEscape',
        isPreview: false,
    });
    assert.ok(narrow && narrow.kind === 'twig');
    assert.equal((narrow.entity as Twig).origin, 'spike');

    const broadShortMesh = makeMesh([
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 13.0),
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 8.0),
    ]);
    const broadTwig = buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, broadShortMesh, undefined, {
        mode: 'manualBroadCavity',
        isPreview: false,
    });
    assert.ok(broadTwig && broadTwig.kind === 'twig');
    assert.equal((broadTwig.entity as Twig).origin, undefined, 'manualBroadCavity Twig must not carry origin: spike');
});

test('(10) Pen-A1 dual-disk thin-wall clamping respects twigBuilder disk swap and smoothContactNormals=false', () => {
    // Thin 0.22 mm vertical spike fin at x=0, z in [12, 15] next to a thick 4 mm lower block at x=2, z in [6, 10]
    const mesh = makeMesh([
        new THREE.BoxGeometry(0.22, 0.60, 3.0).translate(0, 0, 13.5),
        new THREE.BoxGeometry(5.0, 6.0, 4.0).translate(2.4, 0, 8.0),
    ]);
    const aPos: Vec3 = { x: 0, y: 0, z: 12.0 };
    const aNormal: Vec3 = { x: 0, y: 0, z: -1 };

    // Enabled edge safeguards: upper spike disk (swapped to contactDiskB since aPos.z > bPos.z) receives min(cap, 0.07)
    const clampedSettings = createDefaultSettings();
    clampedSettings.smoothContactNormals = true;
    setSettings(clampedSettings);

    const clamped = buildCavityBridge(aPos, aNormal, MODEL_ID, mesh, undefined, {
        mode: 'manualNarrowEscape',
        isPreview: false,
        residualFlankCapMm: 0.07,
    });
    assert.ok(clamped && clamped.kind === 'twig');
    const twig = clamped.entity as Twig;
    const distA = Math.hypot(twig.contactDiskA.pos.x - aPos.x, twig.contactDiskA.pos.y - aPos.y, twig.contactDiskA.pos.z - aPos.z);
    const distB = Math.hypot(twig.contactDiskB.pos.x - aPos.x, twig.contactDiskB.pos.y - aPos.y, twig.contactDiskB.pos.z - aPos.z);
    const upperDisk = distA <= distB ? twig.contactDiskA : twig.contactDiskB;
    const lowerDisk = distA <= distB ? twig.contactDiskB : twig.contactDiskA;

    assert.equal(distB < distA, true, 'twigBuilder swaps upper aPos into contactDiskB when aPos.z > bPos.z');
    assert.ok(
        typeof upperDisk.profile.maxSafePenetrationMm === 'number' && upperDisk.profile.maxSafePenetrationMm <= 0.07 + 1e-6,
        `upper spike disk maxSafePenetrationMm=${upperDisk.profile.maxSafePenetrationMm} must clamp to <= 0.07`,
    );
    assert.equal(lowerDisk.profile.maxSafePenetrationMm, undefined, 'thick lower block disk must not inherit residualFlankCapMm');

    // Disabled smoothContactNormals: BOTH endpoint profiles must strip maxSafePenetrationMm
    const rawSettings = createDefaultSettings();
    rawSettings.smoothContactNormals = false;
    setSettings(rawSettings);

    const stripped = buildCavityBridge(aPos, aNormal, MODEL_ID, mesh, undefined, {
        mode: 'manualNarrowEscape',
        isPreview: false,
        residualFlankCapMm: 0.07,
    });
    assert.ok(stripped && stripped.kind === 'twig');
    const strippedTwig = stripped.entity as Twig;
    assert.equal(strippedTwig.contactDiskA.profile.maxSafePenetrationMm, undefined);
    assert.equal(strippedTwig.contactDiskB.profile.maxSafePenetrationMm, undefined);
});

test('(11) mode === undefined and mode === auto keep 100% bit-identical parity', () => {
    // Ledge at x=5.5 (span ~6.8 mm > 5.0 mm cutoff) is outside auto vertical disc (<= 5.0 mm), so auto returns null.
    const spikeAndFarLedge = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16),
        new THREE.BoxGeometry(3.0, 6.0, 3.0).rotateY(-0.35).translate(6.8, 0, 8.2),
    ]);
    const autoDefault = buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, spikeAndFarLedge);
    const autoExplicit = buildCavityBridge(
        { x: 0, y: 0, z: 12.0 },
        { x: 0, y: 0, z: -1 },
        MODEL_ID,
        spikeAndFarLedge,
        undefined,
        { mode: 'auto' },
    );
    assert.equal(autoDefault, null);
    assert.equal(autoExplicit, null);

    // Wide-reach twig (> 2.25 mm <= 5 mm) and cavity stick (> 5 mm) match identically between undefined and mode:'auto'
    const wideReachMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16),
        new THREE.BoxGeometry(4.0, 6.0, 2.0).translate(4.8, 0, 7.2), // floor edge at x=2.8 (> 2.25 mm near search, <= 4.5 mm twigReach), zTop=8.2
    ]);
    const twigDefault = buildCavityBridge({ x: 0, y: 0, z: 12.0 }, { x: 0, y: 0, z: -1 }, MODEL_ID, wideReachMesh);
    const twigAuto = buildCavityBridge(
        { x: 0, y: 0, z: 12.0 },
        { x: 0, y: 0, z: -1 },
        MODEL_ID,
        wideReachMesh,
        undefined,
        { mode: 'auto' },
    );
    assert.ok(twigDefault && twigAuto);
    assert.equal(twigDefault.kind, 'twig');
    assert.equal(twigDefault.kind, twigAuto.kind);
    assert.deepEqual(
        twigDefault.entity.segments.map((s) => ({
            diameter: s.diameter,
            bottom: s.bottomJoint?.pos,
            top: s.topJoint?.pos,
        })),
        twigAuto.entity.segments.map((s) => ({
            diameter: s.diameter,
            bottom: s.bottomJoint?.pos,
            top: s.topJoint?.pos,
        })),
    );
    const cavityStickMesh = makeMesh([
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 19.0),
        new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 9.0),
    ]);
    const stickDefault = buildCavityBridge(
        { x: 0, y: 0, z: 18.0 },
        { x: 0, y: 0, z: -1 },
        MODEL_ID,
        cavityStickMesh,
        { tipContactDiameterMm: 0.36, shaftDiameterMm: 0.9 },
    );
    const stickAuto = buildCavityBridge(
        { x: 0, y: 0, z: 18.0 },
        { x: 0, y: 0, z: -1 },
        MODEL_ID,
        cavityStickMesh,
        { tipContactDiameterMm: 0.36, shaftDiameterMm: 0.9 },
        { mode: 'auto' },
    );
    assert.ok(stickDefault && stickAuto);
    assert.equal(stickDefault.kind, stickAuto.kind);
    assert.deepEqual(
        stickDefault.entity.segments.map((s) => ({
            diameter: s.diameter,
            bottom: s.bottomJoint?.pos,
            top: s.topJoint?.pos,
        })),
        stickAuto.entity.segments.map((s) => ({
            diameter: s.diameter,
            bottom: s.bottomJoint?.pos,
            top: s.topJoint?.pos,
        })),
    );
    assert.equal((stickDefault.entity as Stick).origin, (stickAuto.entity as Stick).origin);
});
