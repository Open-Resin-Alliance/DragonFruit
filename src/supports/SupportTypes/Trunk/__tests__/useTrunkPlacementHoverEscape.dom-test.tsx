import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import React, { act, useEffect } from 'react';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { clearHistory } from '@/history/historyStore';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';
import { accelerateGeometry, initializeBVH } from '../../../../utils/bvh';
import { clearAllSDFCaches, getOrCreateSDFCache, hasWarmSDFCache } from '../../../PlacementLogic/Pathfinding/SDFCachePool';
import { setSettings } from '../../../Settings/state';
import { createDefaultSettings } from '../../../Settings/types';
import { setContactDiskHudHoverActive, setContactDiskHudDraggingActive, setContactDiskHudPointerCaptureActive } from '../../../SupportPrimitives/ContactDisk/contactDiskHudInteraction';
import { setSupportNavigationActive } from '../../../interaction/navigationActiveStore';
import { addRoot, addSupportEntityWithHistory, getSnapshot, resetStore } from '../../../state';
import type { LimitationCode, Twig, Vec3 } from '../../../types';
import { buildTrunkData } from '../trunkBuilder';
import {
    CAVITY_PREVIEW_CACHE_BROAD_POS_EPSILON_MM,
    CAVITY_PREVIEW_CACHE_NARROW_POS_EPSILON_MM,
    useTrunkPlacementV2,
} from '../useTrunkPlacement';

const MODEL_ID = 'wave-j-dom-model';

type HookApi = ReturnType<typeof useTrunkPlacementV2>;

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

function makeTiltedDownwardSpike(apex: Vec3, tiltDeg = 23, heightMm = 3.0, rTop = 0.80): THREE.BufferGeometry {
    const cone = makeDownwardConeGeometry(0, 0, 0, heightMm, 0, rTop, 16);
    cone.rotateY(THREE.MathUtils.degToRad(tiltDeg));
    cone.translate(apex.x, apex.y, apex.z);
    return cone;
}

function makeRayHit(mesh: THREE.Mesh, origin: Vec3, dir: Vec3): THREE.Intersection {
    const rc = new THREE.Raycaster(
        new THREE.Vector3(origin.x, origin.y, origin.z),
        new THREE.Vector3(dir.x, dir.y, dir.z).normalize(),
    );
    const hit = rc.intersectObject(mesh, false)[0];
    assert.ok(hit && hit.face, `expected raycast hit from ${JSON.stringify(origin)} dir ${JSON.stringify(dir)}`);
    return hit;
}

/** Synthesize a realistic mesh hit with an explicit grazed face normal where needed (e.g. normal-mode wall/boss rim). */
function makeHitWithNormal(mesh: THREE.Mesh, point: Vec3, worldNormal: Vec3): THREE.Intersection {
    return {
        distance: 1,
        point: new THREE.Vector3(point.x, point.y, point.z),
        object: mesh,
        face: {
            a: 0,
            b: 1,
            c: 2,
            normal: new THREE.Vector3(worldNormal.x, worldNormal.y, worldNormal.z).normalize(),
            materialIndex: 0,
        },
        faceIndex: 0,
    };
}

function previewKindOf(data: HookApi['previewData']): string | null {
    if (!data) return null;
    if (data.contactDisks && data.contactDisks.length === 2) return 'twig';
    if (data.contactCones && data.contactCones.length === 2) return 'stick';
    if (data.knot) return 'leaf';
    if (data.startPos) return 'branch';
    if (data.roots) return 'trunk';
    return 'other';
}

function TrunkPlacementHarness({ onApi }: { onApi: (api: HookApi) => void }) {
    const api = useTrunkPlacementV2();
    useEffect(() => {
        onApi(api);
    }, [api, onApi]);
    return (
        <div
            data-testid="trunk-harness"
            data-error={api.previewError ?? 'none'}
            data-kind={previewKindOf(api.previewData) ?? 'none'}
        />
    );
}

async function mountHarness(): Promise<{ getApi: () => HookApi; unmount: () => Promise<void> }> {
    let latest: HookApi | null = null;
    const tree = await renderWithProviders(<TrunkPlacementHarness onApi={(api) => { latest = api; }} />);
    await settle(25);
    assert.ok(latest, 'hook api mounted');
    return {
        getApi: () => latest!,
        unmount: tree.unmount,
    };
}

async function hoverHit(api: HookApi, hit: THREE.Intersection | null): Promise<void> {
    await act(async () => {
        api.onSupportHover(hit);
    });
    await settle(30);
}

async function clickHit(api: HookApi, hit: THREE.Intersection): Promise<void> {
    await act(async () => {
        api.onSupportClick(hit);
    });
    await settle(15);
}

beforeEach(() => {
    clearAllSDFCaches();
    clearHistory();
    resetStore();
    setSettings(createDefaultSettings());
    setSupportNavigationActive(false);
    setContactDiskHudHoverActive(false);
    setContactDiskHudDraggingActive(false);
    setContactDiskHudPointerCaptureActive(false);
});

afterEach(() => {
    clearAllSDFCaches();
    clearHistory();
    resetStore();
});

test('(1) positive hover preview and click commit on blocked narrow spike and grazed blocked spike', async () => {
    const harness = await mountHarness();
    try {
        // 1a. Blocked narrow downward spike (wide floor blocks all trunk plate routes; sloped ledge gives Twig landing)
        const blockedSpikeMesh = makeMesh([
            makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.72, 16),
            new THREE.BoxGeometry(28, 28, 2).translate(0, 0, 7.0),
            new THREE.BoxGeometry(4.0, 6.0, 2.0).rotateY(-0.35).translate(2.2, 0, 9.2),
        ]);
        const spikeHit = makeRayHit(blockedSpikeMesh, { x: 0, y: 0, z: 11.5 }, { x: 0, y: 0, z: 1 });
        await hoverHit(harness.getApi(), spikeHit);

        assert.equal(harness.getApi().previewError, null, 'blocked narrow spike preview must clear error');
        assert.equal(previewKindOf(harness.getApi().previewData), 'twig', 'blocked narrow spike must preview Twig');

        await clickHit(harness.getApi(), spikeHit);
        const twigs1 = Object.values(getSnapshot().twigs);
        assert.equal(twigs1.length, 1, 'click must commit 1 Twig');
        assert.equal((twigs1[0] as Twig).origin, 'spike', 'committed Twig must stamp origin: spike');

        // 1b. Grazed blocked spike flank (ANGLE_TOO_STEEP)
        resetStore();
        const grazedBlockedMesh = makeMesh([
            makeTiltedDownwardSpike({ x: 0, y: 0, z: 12.0 }, 23, 3.0, 0.80),
            new THREE.BoxGeometry(28, 28, 2).translate(0, 0, 7.0),
            new THREE.BoxGeometry(4.5, 6.0, 2.0).rotateY(-0.32).translate(1.8, 0, 9.2),
        ]);
        const grazedHit = makeRayHit(grazedBlockedMesh, { x: -3, y: 0, z: 12.22 }, { x: 1, y: 0, z: -0.05 });
        await hoverHit(harness.getApi(), grazedHit);

        assert.equal(harness.getApi().previewError, null, 'grazed blocked spike preview must clear error');
        assert.equal(previewKindOf(harness.getApi().previewData), 'twig', 'grazed blocked spike must preview Twig');

        await clickHit(harness.getApi(), grazedHit);
        const twigs2 = Object.values(getSnapshot().twigs);
        assert.equal(twigs2.length, 1, 'click on grazed blocked spike must commit 1 Twig');
        assert.equal((twigs2[0] as Twig).origin, 'spike');
    } finally {
        await harness.unmount();
    }
});

test('(2) negative J1/J-B1: vertical wall, upward top surface, Ø 4 mm convex boss, and 20 mm cape hem preview ANGLE_TOO_STEEP and commit 0 entities', async () => {
    const settings = createDefaultSettings();
    settings.smoothContactNormals = false; // keep hit normal crisp so raw ANGLE_TOO_STEEP drives directly
    setSettings(settings);

    const harness = await mountHarness();
    try {
        // Slightly upward-grazed wall (83 deg, nz ~ +0.12) & top face (nz = +1)
        const blockMesh = makeMesh([new THREE.BoxGeometry(20, 20, 20).rotateY(-0.12).translate(0, 0, 15)]);
        const wallHit = makeRayHit(blockMesh, { x: 18, y: 0, z: 15 }, { x: -1, y: 0, z: 0 });
        const topHit = makeRayHit(blockMesh, { x: 0, y: 0, z: 32 }, { x: 0, y: 0, z: -1 });

        // Ø 4 mm convex boss with grazed 83 deg rim hit near its lower pole
        const bossMesh = makeMesh([new THREE.SphereGeometry(2.0, 24, 16).translate(0, 0, 14.0)]);
        const bossHit = makeRayHit(bossMesh, { x: 5, y: 0, z: 14.24 }, { x: -1, y: 0, z: 0 });

        // 20 mm-wide, 0.60 mm-thick cape hem tilted slightly (nz ~ +0.12) with grazed hit near bottom rim
        const capeMesh = makeMesh([new THREE.BoxGeometry(20.0, 0.60, 8.0).rotateX(0.12).translate(0, 0, 16.0)]);
        const capeHit = makeRayHit(capeMesh, { x: 0, y: 5, z: 12.5 }, { x: 0, y: -1, z: 0 });

        for (const [label, hit] of [
            ['vertical wall', wallHit],
            ['upward top surface', topHit],
            ['Ø 4 mm convex boss', bossHit],
            ['20 mm cape hem', capeHit],
        ] as Array<[string, THREE.Intersection]>) {
            await hoverHit(harness.getApi(), hit);
            assert.equal(harness.getApi().previewError, 'ANGLE_TOO_STEEP', `${label} must preview ANGLE_TOO_STEEP`);
            assert.notEqual(previewKindOf(harness.getApi().previewData), 'twig', `${label} must never preview Twig`);

            await clickHit(harness.getApi(), hit);
            const snap = getSnapshot();
            assert.equal(
                Object.keys(snap.trunks).length + Object.keys(snap.twigs).length + Object.keys(snap.sticks).length,
                0,
                `${label} click must commit 0 entities`,
            );
        }
    } finally {
        await harness.unmount();
    }
});

test('(3) negative J2/J-B3: steep-wall Trunk, unobstructed spike Trunk, broad routed Trunk, and broad cavity Stick preserved without Twig hijack', async () => {
    const harness = await mountHarness();
    try {
        // 3a. Unobstructed ANGLE_VERTICAL_WARNING steep-wall Trunk (tilted +0.12 rad so wall faces slightly downward nz ~ -0.12)
        const steepWallMesh = makeMesh([new THREE.BoxGeometry(10, 10, 4).rotateY(0.12).translate(0, 0, 14.0)]);
        const steepWallHit = makeRayHit(steepWallMesh, { x: 10, y: 0, z: 14.0 }, { x: -1, y: 0, z: 0 });
        await hoverHit(harness.getApi(), steepWallHit);
        assert.equal(previewKindOf(harness.getApi().previewData), 'trunk', 'steep wall must preview Trunk');
        assert.equal(harness.getApi().previewWarning, 'ANGLE_VERTICAL_WARNING');

        // 3b. Unobstructed grazed downward spike -> trunk-first builds Trunk
        const openSpikeMesh = makeMesh([makeTiltedDownwardSpike({ x: 0, y: 0, z: 12.0 }, 23, 3.0, 0.80)]);
        const openSpikeHit = makeRayHit(openSpikeMesh, { x: -3, y: 0, z: 12.22 }, { x: 1, y: 0, z: -0.05 });
        await hoverHit(harness.getApi(), openSpikeHit);
        assert.equal(previewKindOf(harness.getApi().previewData), 'trunk', 'unobstructed downward spike must preview Trunk');
        await clickHit(harness.getApi(), openSpikeHit);
        assert.equal(Object.keys(getSnapshot().trunks).length, 1, 'unobstructed spike must commit Trunk');
        assert.equal(Object.keys(getSnapshot().twigs).length, 0);

        // 3c. Broad overhang routed Trunk around a mid-height shelf (not narrow feature -> never hijacked to Twig)
        resetStore();
        const broadOverhangMesh = makeMesh([
            new THREE.BoxGeometry(8, 8, 2).translate(0, 0, 21.0), // ceiling z = 20
            new THREE.BoxGeometry(3, 8, 2).translate(0, 0, 9.0),  // blocker forcing routed trunk detour
        ]);
        const broadHit = makeRayHit(broadOverhangMesh, { x: 0, y: 0, z: 18.0 }, { x: 0, y: 0, z: 1 });
        await hoverHit(harness.getApi(), broadHit);
        assert.equal(previewKindOf(harness.getApi().previewData), 'trunk', 'broad overhang routed trunk must remain Trunk');

        // 3d. > 5.0 mm broad cavity Stick preserved (wide floor blocks trunk plate routes cleanly)
        const broadCavityMesh = makeMesh([
            new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 19.0),
            new THREE.BoxGeometry(28, 28, 2).translate(0, 0, 9.0),
            new THREE.BoxGeometry(1, 10, 8).translate(2.0, 0, 14.0),
        ]);
        const cavityHit = makeRayHit(broadCavityMesh, { x: 0, y: 0, z: 16.0 }, { x: 0, y: 0, z: 1 });
        await hoverHit(harness.getApi(), cavityHit);
        assert.equal(previewKindOf(harness.getApi().previewData), 'stick', 'broad cavity > 5 mm must preview Stick');
        await clickHit(harness.getApi(), cavityHit);
        assert.equal(Object.keys(getSnapshot().sticks).length, 1);
        assert.equal(Object.keys(getSnapshot().twigs).length, 0);
    } finally {
        await harness.unmount();
    }
});

test('(4) unified isGridMode runs decideGridPlacement first and places hosted Branch/Leaf instead of hijacking to Twig/Stick', async () => {
    const settings = createDefaultSettings();
    settings.grid.enabled = true;
    settings.grid.spacingMm = 4;
    settings.grid.minBranchAngleDeg = 45;
    settings.grid.attachSearchStepMm = 0.25;
    setSettings(settings);

    // Seed an existing host trunk standing at grid node (0, 0) up to z = 14
    const hostBuilt = buildTrunkData({
        tipPos: { x: 0, y: 0, z: 14.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: MODEL_ID,
    });
    addRoot(hostBuilt.root);
    addSupportEntityWithHistory('trunk', hostBuilt.trunk);

    // Blocked narrow spike at (1.5, 0, 16.0) over a wide mid-height shelf at z=7..9 (blocks ground trunk route
    // and would escape to Twig if cavityBridge ran BEFORE decideGridPlacement!)
    const mesh = makeMesh([
        makeDownwardConeGeometry(1.5, 0, 16.0, 18.5, 0, 0.70, 16),
        new THREE.BoxGeometry(40, 40, 2).translate(0, 0, 8.0),
    ]);
    const hit = makeRayHit(mesh, { x: 1.5, y: 0, z: 15.0 }, { x: 0, y: 0, z: 1 });

    const harness = await mountHarness();
    try {
        await hoverHit(harness.getApi(), hit);
        const kind = previewKindOf(harness.getApi().previewData);
        assert.ok(kind === 'branch' || kind === 'leaf', `grid mode must preview hosted Branch/Leaf first, got ${kind}`);

        await clickHit(harness.getApi(), hit);
        const snap = getSnapshot();
        assert.equal(
            Object.keys(snap.branches).length + Object.keys(snap.leaves).length,
            1,
            'click in grid mode must commit hosted Branch or Leaf',
        );
        assert.equal(Object.keys(snap.twigs).length, 0, 'grid mode must not hijack hosted Branch/Leaf to Twig');
    } finally {
        await harness.unmount();
    }
});

test('(5) J-B2 cold hover guard: hovering walls, bosses, cape hems, and grazed spikes leaves hasWarmSDFCache(mesh) === false', async () => {
    const settings = createDefaultSettings();
    settings.smoothContactNormals = false;
    setSettings(settings);

    const harness = await mountHarness();
    try {
        const wallMesh = makeMesh([new THREE.BoxGeometry(20, 20, 20).rotateY(-0.12).translate(0, 0, 15)]);
        const bossMesh = makeMesh([new THREE.SphereGeometry(2.0, 24, 16).translate(0, 0, 14.0)]);
        const capeMesh = makeMesh([new THREE.BoxGeometry(20.0, 0.60, 8.0).rotateX(0.12).translate(0, 0, 16.0)]);
        const openGrazedSpikeMesh = makeMesh([makeTiltedDownwardSpike({ x: 0, y: 0, z: 12.0 }, 23, 3.0, 0.80)]);
        const blockedGrazedSpikeMesh = makeMesh([
            makeTiltedDownwardSpike({ x: 0, y: 0, z: 12.0 }, 23, 3.0, 0.80),
            new THREE.BoxGeometry(28, 28, 2).translate(0, 0, 7.0),
            new THREE.BoxGeometry(4.5, 6.0, 2.0).rotateY(-0.32).translate(1.8, 0, 9.2),
        ]);

        await hoverHit(harness.getApi(), makeRayHit(wallMesh, { x: 18, y: 0, z: 15 }, { x: -1, y: 0, z: 0 }));
        assert.equal(hasWarmSDFCache(wallMesh), false, 'cold hover over vertical wall must not allocate SDFCache');

        await hoverHit(harness.getApi(), makeRayHit(bossMesh, { x: 5, y: 0, z: 14.24 }, { x: -1, y: 0, z: 0 }));
        assert.equal(hasWarmSDFCache(bossMesh), false, 'cold hover over convex boss must not allocate SDFCache');

        await hoverHit(harness.getApi(), makeRayHit(capeMesh, { x: 0, y: 5, z: 12.5 }, { x: 0, y: -1, z: 0 }));
        assert.equal(hasWarmSDFCache(capeMesh), false, 'cold hover over cape hem must not allocate SDFCache');

        const openHit = makeRayHit(openGrazedSpikeMesh, { x: -3, y: 0, z: 12.22 }, { x: 1, y: 0, z: -0.05 });
        await hoverHit(harness.getApi(), openHit);
        assert.equal(hasWarmSDFCache(openGrazedSpikeMesh), false, 'cold hover over unobstructed grazed spike must not allocate SDFCache');
        assert.equal(previewKindOf(harness.getApi().previewData), 'trunk');

        const blockedHit = makeRayHit(blockedGrazedSpikeMesh, { x: -3, y: 0, z: 12.22 }, { x: 1, y: 0, z: -0.05 });
        await hoverHit(harness.getApi(), blockedHit);
        assert.equal(hasWarmSDFCache(blockedGrazedSpikeMesh), false, 'cold hover over pocket-blocked grazed spike must not allocate SDFCache');
        assert.equal(previewKindOf(harness.getApi().previewData), 'twig');
    } finally {
        await harness.unmount();
    }
});

test('(6) J3 adaptive miss cache uses 0.15 mm narrow vs 0.50 mm broad invalidation radius', async () => {
    assert.equal(CAVITY_PREVIEW_CACHE_NARROW_POS_EPSILON_MM, 0.15, 'narrow miss cache epsilon must be 0.15 mm');
    assert.equal(CAVITY_PREVIEW_CACHE_BROAD_POS_EPSILON_MM, 0.50, 'broad miss cache epsilon must be 0.50 mm');

    // Narrow truncated ellipse cone ridge (r_x=0.416, r_y=0.234 at z=28) above a 100x100 wide distant plate (25.5 mm drop > 12 mm maxSpanMm),
    // so SmartPlacementV3 stagnates and manualNarrowEscape misses without a Twig landing.
    const ridgeGeom = makeDownwardConeGeometry(0, 0, 0, 3.0, 0.26, 0.46, 16);
    ridgeGeom.scale(1.6, 0.9, 1.0);
    ridgeGeom.translate(0, 0, 28.0);
    const blockedPlateMesh = makeMesh([
        ridgeGeom,
        new THREE.BoxGeometry(100, 100, 2).translate(0, 0, 1.5),
    ]);

    const broadBlockedMesh = makeMesh([
        new THREE.BoxGeometry(100, 100, 2).translate(0, 0, 29.0),
        new THREE.BoxGeometry(100, 100, 2).translate(0, 0, 1.5),
        // Vertical side baffle at x in [0.55, 1.55] catches Stick's +X whisker (r ~ 0.75 mm) after scanDown(0,0),
        // making manualBroadCavity return null so cavityPreviewCacheRef caches a genuine broad miss.
        new THREE.BoxGeometry(1.0, 8.0, 6.0).translate(1.05, 0, 24.0),
    ]);
    // Warm broadBlockedMesh SDF so SmartPlacementV3 uses SDF instead of CollisionUtils BVH whisker rays,
    // isolating cavityPreviewCacheRef's 17-ray manualBroadCavity probe vs 0-ray cache reuse.
    getOrCreateSDFCache(broadBlockedMesh);

    const harness = await mountHarness();
    try {
        const hit1 = makeRayHit(blockedPlateMesh, { x: 0, y: 0, z: 27.0 }, { x: 0, y: 0, z: 1 });
        const hit2 = makeRayHit(blockedPlateMesh, { x: 0.20, y: 0, z: 27.0 }, { x: 0, y: 0, z: 1 });
        const broadHit1 = makeRayHit(broadBlockedMesh, { x: 0, y: 0, z: 27.0 }, { x: 0, y: 0, z: 1 });
        const broadHit2 = makeRayHit(broadBlockedMesh, { x: 0.20, y: 0, z: 27.0 }, { x: 0, y: 0, z: 1 });

        const origIntersect = THREE.Raycaster.prototype.intersectObject;
        let probeRayCalls = 0;
        THREE.Raycaster.prototype.intersectObject = function (
            this: THREE.Raycaster,
            ...args: Parameters<typeof origIntersect>
        ) {
            const stack = new Error().stack ?? '';
            if (stack.includes('probeAngledShortBridge') || stack.includes('buildCavityBridge')) {
                probeRayCalls += 1;
            }
            return origIntersect.apply(this, args);
        } as typeof origIntersect;
        try {
            await hoverHit(harness.getApi(), hit1);
            const afterFirst = probeRayCalls;
            assert.ok(afterFirst > 0, `first narrow miss triggers probe raycasts (${afterFirst})`);

            await hoverHit(harness.getApi(), hit2);
            const afterSecond = probeRayCalls;
            assert.ok(
                afterSecond > afterFirst,
                `0.20 mm shift > 0.15 mm narrow cache radius must invalidate and re-probe (${afterSecond} > ${afterFirst})`,
            );

            await hoverHit(harness.getApi(), broadHit1);
            const afterBroadFirst = probeRayCalls;
            assert.ok(afterBroadFirst > afterSecond, `first broad cavity miss triggers probe raycasts (${afterBroadFirst} > ${afterSecond})`);

            await hoverHit(harness.getApi(), broadHit2);
            assert.equal(
                probeRayCalls,
                afterBroadFirst,
                `0.20 mm shift <= 0.50 mm broad cache radius must reuse miss cache (${probeRayCalls} === ${afterBroadFirst})`,
            );
        } finally {
            THREE.Raycaster.prototype.intersectObject = origIntersect;
        }
    } finally {
        await harness.unmount();
    }
});
