import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { classifyAndRouteSpikeTwig, measureLocalFreeWidthBoundsMm } from '../autoSupport/spikeTwigRouter';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { PlacedTipSpatialIndex } from '../autoSupport/placedTipSpatialIndex';
import { MIN_CONTACT_TIP_DIAMETER_MM } from '../autoSupport/settings';
import { DEFAULT_TIP_PROFILE } from '../SupportPrimitives/ContactCone/types';
import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import type { CandidatePoint } from '../autoSupport/types';
import type { SupportState } from '../types';

function emptyDraft(): SupportState {
    return {
        roots: {},
        knots: {},
        trunks: {},
        branches: {},
        leaves: {},
        twigs: {},
        sticks: {},
        braces: {},
        anchors: {},
        kickstands: {},
        selectedId: null,
        selectedCategory: null,
        hoveredId: null,
        hoveredCategory: 'none',
        interactionWarning: null,
    } as unknown as SupportState;
}

function makeMesh(geoms: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const normalized = geoms.map((g) => {
        const nonIdx = g.index ? g.toNonIndexed() : g;
        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', nonIdx.getAttribute('position'));
        return posOnly;
    });
    const soup = normalized.length === 1 ? normalized[0] : mergeGeometries(normalized)!;
    soup.computeVertexNormals();
    accelerateGeometry(soup);
    const mesh = new THREE.Mesh(soup);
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
    segments = 12,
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

function makeConcaveTroughBox(): THREE.BufferGeometry {
    // 6-vertex prism with a downward-facing V-notch at (0, 0, 12.2) between
    // wings dipping to z=11.4 at x=±1.5 (concave valley, closed solid above z=15).
    const p: Array<[number, number, number]> = [
        [-1.5, -2, 11.4], [0, -2, 12.2], [1.5, -2, 11.4],
        [1.5, -2, 15.0], [-1.5, -2, 15.0],
        [-1.5, 2, 11.4], [0, 2, 12.2], [1.5, 2, 11.4],
        [1.5, 2, 15.0], [-1.5, 2, 15.0],
    ];
    const pos: number[] = [];
    const push = (i: number, j: number, k: number) => {
        pos.push(...p[i], ...p[j], ...p[k]);
    };
    // Front (-Y)
    push(0, 1, 4); push(1, 3, 4); push(1, 2, 3);
    // Back (+Y)
    push(5, 9, 6); push(6, 9, 8); push(6, 8, 7);
    // Underside concave V
    push(0, 5, 6); push(0, 6, 1);
    push(1, 6, 7); push(1, 7, 2);
    // Side walls & top
    push(0, 4, 9); push(0, 9, 5);
    push(2, 7, 8); push(2, 8, 3);
    push(4, 3, 8); push(4, 8, 9);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return g;
}

function makeCandidate(over: Partial<CandidatePoint> = {}): CandidatePoint {
    return {
        id: 'spike-1',
        tipPos: { x: 0, y: 0, z: 12.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'minima',
        islandAreaMm2: 0.05,
        zHeight: 12.0,
        priority: 0.5,
        ...over,
    };
}

test('4D-2 spikeTwigRouter enforces full G1-G4 truth table and floors Q8(a) >= 0.22 mm', () => {
    // 1. Valid 70 deg acute cone at (0, 0, 12.0) over sloped lower body (z ~ 9.0)
    const body = new THREE.BoxGeometry(6, 6, 3).translate(2.0, 0, 7.5);
    const acuteMesh = makeMesh([makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.91, 12), body]);
    const acuteSdf = getOrCreateSDFCache(acuteMesh);
    acuteSdf.refreshMatrix();

    const bounds = measureLocalFreeWidthBoundsMm(acuteSdf, 0, 0, 12.0, { x: 0, y: 0, z: -1 });
    assert.ok(bounds.minSpanMm <= 0.55 && bounds.maxSpanMm <= 0.70, `narrow spike bounds: ${JSON.stringify(bounds)}`);

    const draft = emptyDraft();
    const res = classifyAndRouteSpikeTwig(makeCandidate({ tipDiameterMm: 0.16 }), {
        mesh: acuteMesh,
        sdf: acuteSdf,
        draft,
        defaultTipDiameterMm: 0.28,
        stickVsTwigCutoffMm: 5.0,
    });
    assert.equal(res.kind, 'twig', `expected twig, got ${JSON.stringify(res)}`);
    assert.ok(res.tipDiameterMm >= MIN_CONTACT_TIP_DIAMETER_MM, `Q8(a) floor >= 0.22, got ${res.tipDiameterMm}`);
    assert.ok(res.bridge.spanMm >= 0.8 && res.bridge.spanMm <= 5.0);

    // 2. Open plate (no lower body beneath spike) passes G1-G3 and returns spike_open_fallback at G4
    const openSpikeMesh = makeMesh([makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.91, 12)]);
    const openSdf = getOrCreateSDFCache(openSpikeMesh);
    openSdf.refreshMatrix();
    const openRes = classifyAndRouteSpikeTwig(makeCandidate(), {
        mesh: openSpikeMesh,
        sdf: openSdf,
        draft,
        defaultTipDiameterMm: 0.28,
        stickVsTwigCutoffMm: 5.0,
    });
    assert.equal(openRes.kind, 'spike_open_fallback');
    assert.equal(openRes.failedGate, 'G4');

    // 3. G1 rejections: gridPoint, interior, or area > 1.0
    assert.equal(
        classifyAndRouteSpikeTwig(makeCandidate({ gridPoint: true }), {
            mesh: acuteMesh, sdf: acuteSdf, draft, defaultTipDiameterMm: 0.28, stickVsTwigCutoffMm: 5.0,
        }).failedGate,
        'G1',
    );
    assert.equal(
        classifyAndRouteSpikeTwig(makeCandidate({ interior: true }), {
            mesh: acuteMesh, sdf: acuteSdf, draft, defaultTipDiameterMm: 0.28, stickVsTwigCutoffMm: 5.0,
        }).failedGate,
        'G1',
    );
    assert.equal(
        classifyAndRouteSpikeTwig(makeCandidate({ islandAreaMm2: 1.5 }), {
            mesh: acuteMesh, sdf: acuteSdf, draft, defaultTipDiameterMm: 0.28, stickVsTwigCutoffMm: 5.0,
        }).failedGate,
        'G1',
    );

    // 4. G2 / G3 rejections: wide box bottom, box 90° edge, box corner, and concave valley
    const boxMesh = makeMesh([new THREE.BoxGeometry(4, 4, 4).translate(0, 0, 14.0)]); // bottom z=12.0
    const boxSdf = getOrCreateSDFCache(boxMesh);
    boxSdf.refreshMatrix();
    assert.equal(
        classifyAndRouteSpikeTwig(makeCandidate({ tipPos: { x: 0, y: 0, z: 12.0 } }), {
            mesh: boxMesh, sdf: boxSdf, draft, defaultTipDiameterMm: 0.28, stickVsTwigCutoffMm: 5.0,
        }).kind,
        'reject',
        'flat box center rejects',
    );
    assert.equal(
        classifyAndRouteSpikeTwig(makeCandidate({
            tipPos: { x: 2.0, y: 0, z: 12.0 },
            tipNormal: { x: Math.SQRT1_2, y: 0, z: -Math.SQRT1_2 },
        }), {
            mesh: boxMesh, sdf: boxSdf, draft, defaultTipDiameterMm: 0.28, stickVsTwigCutoffMm: 5.0,
        }).kind,
        'reject',
        'box 90 deg edge rejects',
    );
    const c3 = 1 / Math.sqrt(3);
    assert.equal(
        classifyAndRouteSpikeTwig(makeCandidate({
            tipPos: { x: 2.0, y: 2.0, z: 12.0 },
            tipNormal: { x: c3, y: c3, z: -c3 },
        }), {
            mesh: boxMesh, sdf: boxSdf, draft, defaultTipDiameterMm: 0.28, stickVsTwigCutoffMm: 5.0,
        }).kind,
        'reject',
        'box corner rejects',
    );

    const troughMesh = makeMesh([makeConcaveTroughBox()]);
    const troughSdf = getOrCreateSDFCache(troughMesh);
    troughSdf.refreshMatrix();
    assert.equal(
        classifyAndRouteSpikeTwig(makeCandidate({ tipPos: { x: 0, y: 0, z: 12.2 } }), {
            mesh: troughMesh, sdf: troughSdf, draft, defaultTipDiameterMm: 0.28, stickVsTwigCutoffMm: 5.0,
        }).kind,
        'reject',
        'concave valley rejects',
    );

    // 5. G4 checks PlacedTipSpatialIndex & leafConeCrossesSupports
    const blockedIndex = new PlacedTipSpatialIndex();
    blockedIndex.insert({
        id: 'existing-a',
        entityId: 'tr-1',
        kind: 'trunk',
        pos: { x: 0, y: 0, z: 12.0 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 0.2,
        isPreExisting: false,
    });
    const tipConflictRes = classifyAndRouteSpikeTwig(makeCandidate(), {
        mesh: acuteMesh,
        sdf: acuteSdf,
        draft,
        tipIndex: blockedIndex,
        defaultTipDiameterMm: 0.28,
        stickVsTwigCutoffMm: 5.0,
    });
    assert.equal(tipConflictRes.kind, 'spike_open_fallback');

    const crossDraft = emptyDraft();
    (crossDraft.trunks as Record<string, unknown>)['cross-host'] = {
        id: 'cross-host',
        modelId: 'm',
        rootId: 'r0',
        origin: 'standalone',
        segments: [{
            id: 'seg-cross',
            diameter: 1.0,
            bottomJoint: { id: 'j0', pos: { x: 1.0, y: -2.0, z: 10.5 }, diameter: 1.0 },
            topJoint: { id: 'j1', pos: { x: 1.0, y: 2.0, z: 10.5 }, diameter: 1.0 },
        }],
        contactCone: {
            id: 'c0',
            pos: { x: 1.0, y: 2.0, z: 10.5 },
            normal: { x: 0, y: 0, z: -1 },
            profile: DEFAULT_TIP_PROFILE,
        },
    };
    // Narrow lower floor directly along the path of cross-host so any landing collides/crosses
    const crossMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.91, 12),
        new THREE.BoxGeometry(1.0, 1.0, 2.0).translate(1.0, 0, 8.0),
    ]);
    const crossSdf = getOrCreateSDFCache(crossMesh);
    crossSdf.refreshMatrix();
    const crossRes = classifyAndRouteSpikeTwig(makeCandidate(), {
        mesh: crossMesh,
        sdf: crossSdf,
        draft: crossDraft,
        defaultTipDiameterMm: 0.28,
        stickVsTwigCutoffMm: 5.0,
    });
    assert.equal(crossRes.kind, 'spike_open_fallback', 'support-crossing G4 bridge rejects to open fallback');
});

test('4D-5 spikeTwigRouter rejects overhang-backed metadata in G1 and flared growing lobes in G2b', () => {
    const body = new THREE.BoxGeometry(6, 6, 3).translate(2.0, 0, 7.5);
    const acuteMesh = makeMesh([makeDownwardConeGeometry(0, 0, 12.0, 14.5, 0, 0.91, 12), body]);
    const acuteSdf = getOrCreateSDFCache(acuteMesh);
    acuteSdf.refreshMatrix();

    // (1) G1: overhang-backed candidates (coveredByOverhangId / backsOverhangRegion / peakAreaMm2 / source) must reject
    for (const bad of [
        { source: 'overhang' as const, islandAreaMm2: 0.4 },
        { islandAreaMm2: 0.4, backsOverhangRegion: true },
        { islandAreaMm2: 0.4, coveredByOverhangId: 'oh-small-1' },
        { islandAreaMm2: 0.4, peakAreaMm2: 1.8 },
    ]) {
        const res = classifyAndRouteSpikeTwig(
            makeCandidate(bad as Partial<CandidatePoint>),
            {
                mesh: acuteMesh,
                sdf: acuteSdf,
                draft: emptyDraft(),
                defaultTipDiameterMm: 0.28,
                stickVsTwigCutoffMm: 5.0,
            },
        );
        assert.equal(res.kind, 'reject', `expected G1 reject for ${JSON.stringify(bad)}`);
        if (res.kind === 'reject') assert.equal(res.failedGate, 'G1');
    }

    // (2) G2b: 42 deg flared small overhang lobe (narrow 0.10 mm tip at z=12.0 flaring
    // to 1.8 mm diameter by z=13.0 before joining bulk at z=14.5) must NOT become a Twig.
    const flaredLobeMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.0, 0.04, 1.84, 16),
        body,
    ]);
    const flaredSdf = getOrCreateSDFCache(flaredLobeMesh);
    flaredSdf.refreshMatrix();
    const flaredRes = classifyAndRouteSpikeTwig(
        makeCandidate({ islandAreaMm2: 0.05 }),
        {
            mesh: flaredLobeMesh,
            sdf: flaredSdf,
            draft: emptyDraft(),
            defaultTipDiameterMm: 0.28,
            stickVsTwigCutoffMm: 5.0,
        },
    );
    assert.equal(flaredRes.kind, 'reject', 'flared 42 deg lobe must reject in G2b (needs standard light support)');
    if (flaredRes.kind === 'reject') assert.equal(flaredRes.failedGate, 'G2');
});

test('4I2-3 spikeTwigRouter rejects 2.8 mm flared medallion/boss hanging from narrow stalk at G2', () => {
    const tipCone = makeDownwardConeGeometry(0, 0, 12.0, 12.35, 0, 0.20, 16);
    const flareCollar = makeDownwardConeGeometry(0, 0, 12.35, 12.48, 0.20, 1.40, 16);
    const medallionBoss = makeDownwardConeGeometry(0, 0, 12.48, 13.20, 1.40, 1.40, 16);
    const narrowStalk = makeDownwardConeGeometry(0, 0, 13.20, 14.50, 0.25, 0.25, 12);
    const upperBody = new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(0, 0, 15.5);
    const lowerLanding = new THREE.BoxGeometry(6.0, 6.0, 3.0).translate(2.0, 0, 7.5);
    const mesh = makeMesh([tipCone, flareCollar, medallionBoss, narrowStalk, upperBody, lowerLanding]);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();

    const bounds = measureLocalFreeWidthBoundsMm(sdf, 0, 0, 12.0, { x: 0, y: 0, z: -1 });
    assert.ok(bounds.minSpanMm <= 0.55 && bounds.maxSpanMm <= 0.70, `tip bounds pass near apex: ${JSON.stringify(bounds)}`);

    const res = classifyAndRouteSpikeTwig(makeCandidate({ tipPos: { x: 0, y: 0, z: 12.0 } }), {
        mesh,
        sdf,
        draft: emptyDraft(),
        defaultTipDiameterMm: 0.28,
        stickVsTwigCutoffMm: 5.0,
    });
    assert.equal(res.kind, 'reject', `2.8 mm medallion must reject at G2, got ${JSON.stringify(res)}`);
    if (res.kind === 'reject') {
        assert.equal(res.failedGate, 'G2');
    }
});

test('4I2-3 spikeTwigRouter routes 35 deg tilted narrow 0.45 mm claw to twig with axisNormal', () => {
    // Claw tilted 35 deg from -Z toward +X (so centerline rises toward -X, +Z).
    // Tip cone (s=0..0.37, half-angle ~31.3 deg -> r=0.225 / 0.45 mm dia) keeps all cap facets <= DOWNWARD_NZ_LIMIT
    // so g2AxisNormal aligns along the 35 deg axis; slender shank (s=0.37..1.90, r=0.225..0.35) keeps
    // straight (0, 0, +0.50) outside in air while -g2AxisNormal * 0.50 stays inside solid.
    const tiltRad = THREE.MathUtils.degToRad(35);
    const tipPart = makeDownwardConeGeometry(0, 0, 0, 0.37, 0, 0.225, 16);
    const shankPart = makeDownwardConeGeometry(0, 0, 0.37, 1.90, 0.225, 0.35, 16);
    const rotMat = new THREE.Matrix4().makeRotationY(-tiltRad);
    tipPart.applyMatrix4(rotMat).translate(0, 0, 12.0);
    shankPart.applyMatrix4(rotMat).translate(0, 0, 12.0);
    const upperAnchor = new THREE.BoxGeometry(2.2, 2.2, 2.0).translate(-1.2, 0, 14.3);
    const lowerLanding = new THREE.BoxGeometry(6.0, 6.0, 3.0).translate(-0.5, 0, 7.5);
    const mesh = makeMesh([tipPart, shankPart, upperAnchor, lowerLanding]);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();

    assert.ok(
        sdf.exactSignedDistanceAt(0, 0, 12.50) >= 0,
        'straight (0, 0, +0.50) probe must exit tilted claw side wall into air',
    );

    const res = classifyAndRouteSpikeTwig(makeCandidate({
        tipPos: { x: 0, y: 0, z: 12.0 },
        tipNormal: { x: 0, y: 0, z: -1 },
    }), {
        mesh,
        sdf,
        draft: emptyDraft(),
        defaultTipDiameterMm: 0.28,
        stickVsTwigCutoffMm: 5.0,
    });
    assert.equal(res.kind, 'twig', `expected 35 deg claw to route to twig, got ${JSON.stringify(res)}`);
    if (res.kind === 'twig') {
        assert.ok(res.axisNormal, 'twig route must return axisNormal (g2AxisNormal)');
        assert.ok(res.axisNormal.x > 0.35 && res.axisNormal.z < -0.75, `expected ~35 deg tilted axisNormal, got ${JSON.stringify(res.axisNormal)}`);
    }
});
