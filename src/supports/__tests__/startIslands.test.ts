import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    assessStartSupport,
    countIslandContacts,
    isStartIsland,
    markStartIslands,
    resolveStartContactWidthPolicy,
    sameLayerStartTips,
    startRecipeForArea,
    START_SUPPORT_CONSTANTS,
} from '../autoSupport/startIslands';
import { collectSupportTips } from '../autoSupport/coverage';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

function island(over: Partial<DetectedIsland> = {}): DetectedIsland {
    return {
        id: 'v0',
        source: 'voxel',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2: 2,
        isDetached: true,
        ...over,
    };
}

test('a small detached 2 mm² island is a start with a two-contact base', () => {
    const start = island({ areaMm2: 2 });
    assert.equal(isStartIsland(start), true);
    const recipe = startRecipeForArea(2);
    assert.equal(recipe.minContacts, 2);
    assert.equal(recipe.coverageRadiusMm, START_SUPPORT_CONSTANTS.smallRadiusMm);
    assert.equal(recipe.coverageTarget, 0.99);
});

test('a narrow 1 mm-wide rib start is a start, recipe from its area', () => {
    const rib = island({ id: 'v-rib', areaMm2: 0.4 });
    assert.equal(isStartIsland(rib), true);
    assert.equal(startRecipeForArea(rib.areaMm2!).minContacts, 1,
        'a sub-0.5 mm² rib start needs one contact, not a three-point base it cannot fit');
});

test('a large 20 mm² flat start needs a three-point base', () => {
    const flat = island({ id: 'v-flat', areaMm2: 20 });
    assert.equal(isStartIsland(flat), true);
    const recipe = startRecipeForArea(20);
    assert.equal(recipe.minContacts, 3);
    assert.equal(recipe.coverageRadiusMm, START_SUPPORT_CONSTANTS.largeRadiusMm);
});

test('a non-start overhang is not a start', () => {
    const overhang = island({ source: 'overhang', isDetached: undefined, overhangAngleDeg: 30 });
    assert.equal(isStartIsland(overhang), false);
    assert.equal(markStartIslands([overhang])[0].startIsland, false);
});

test('an explicit startIsland stamp wins over the source heuristic', () => {
    assert.equal(isStartIsland(island({ source: 'minima', isDetached: undefined, startIsland: true })), true);
    assert.equal(isStartIsland(island({ startIsland: false })), false);
});

test('same-layer start tips ignore contacts at another cross-section', () => {
    const tips = [
        { x: 0, y: 0, z: 10.0 },
        { x: 0.5, y: 0, z: 10.1 },
        { x: 0.2, y: 0.2, z: 11.2 }, // a contact one layer up: must not suppress the start
        { x: 0.1, y: 0, z: 8.9 },
    ];
    const same = sameLayerStartTips(tips, 10);
    assert.deepEqual(same.map((t) => t.z), [10.0, 10.1],
        'only the 10 mm cross-section counts for the start recipe');
});

// ---------------------------------------------------------------------------
// Integration: three detached cross-sections, plus the old 3D dedupe trap
// ---------------------------------------------------------------------------

import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import { footprintFromPoints } from '../../volumeAnalysis/Islands/voxelFootprint';
import { computeAutoSupportPlan, forestReportToText } from '../autoSupport/autoPlace';
import { setModelMesh } from '../autoSupport/meshStore';
import { createDefaultSettings } from '../Settings/types';
import { getSettings, setSettings } from '../Settings/state';
import { resetKickstandsInState, resetStore } from '../state';

test('start assessment accepts a surface-snapped contact only on the actual birth face', () => {
    const start = detachedIsland('snap-start', 0, 0, 1, 1, 10);
    const tips = [{ x: -0.25, y: 0, z: 10.4 }, { x: 0.25, y: 0, z: 10.4 }];

    const snappedMesh = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 1).translate(0, 0, 10.9));
    snappedMesh.updateMatrixWorld(true);
    const snapped = assessStartSupport(start, tips, snappedMesh);
    assert.equal(snapped.contacts, 2, 'tips snapped onto the real birth face count');
    assert.ok(snapped.coverage >= startRecipeForArea(start.areaMm2!).coverageTarget - 1e-9);
    assert.equal(snapped.pancakeRisk, false);

    const lowerMesh = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 1).translate(0, 0, 10.5));
    lowerMesh.updateMatrixWorld(true);
    const floating = assessStartSupport(start, tips, lowerMesh);
    assert.equal(floating.contacts, 0, 'tips floating above the birth face do not count');
    assert.equal(floating.pancakeRisk, true);
});

function detachedIsland(
    id: string,
    cx: number,
    cy: number,
    sizeX: number,
    sizeY: number,
    z: number,
): DetectedIsland {
    const voxels: Array<{ x: number; y: number; z?: number }> = [];
    for (let x = -sizeX / 2; x <= sizeX / 2 + 1e-9; x += 0.25) {
        for (let y = -sizeY / 2; y <= sizeY / 2 + 1e-9; y += 0.25) {
            voxels.push({ x: cx + x, y: cy + y, z });
        }
    }
    const area = sizeX * sizeY;
    return {
        id,
        source: 'voxel',
        contact: new THREE.Vector3(cx, cy, z),
        baseZ: z,
        areaMm2: area,
        isDetached: true,
        contactVoxels: footprintFromPoints(voxels),
    };
}

function detachedStartsScene(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    const boxes = [
        new THREE.BoxGeometry(1, 0.5, 1).translate(-15, 0, 5.5),
        new THREE.BoxGeometry(1.9, 1.9, 1).translate(0, 0, 10.5),
        new THREE.BoxGeometry(4, 4, 1).translate(15, 0, 15.5),
    ];
    const geometry = mergeGeometries(boxes) ?? boxes[0];
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    return {
        mesh,
        islands: [
            detachedIsland('start-tiny', -15, 0, 1, 0.5, 5),
            detachedIsland('start-small', 0, 0, 1.9, 1.9, 10),
            detachedIsland('start-large', 15, 0, 4, 4, 15),
        ],
    };
}

test('three stacked detached starts meet their recipe and report no pancake risk', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        resetStore();
        const { mesh, islands } = detachedStartsScene();
        setModelMesh('m', mesh);

        const plan = computeAutoSupportPlan(
            islands,
            'm',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan, 'plan computed');
        const tips = collectSupportTips(plan.support, 'm');
        for (const start of islands) {
            const status = assessStartSupport(start, tips, mesh);
            assert.ok(status.contacts >= status.minContacts,
                `${start.id}: ${status.contacts} contacts >= recipe ${status.minContacts}`);
            assert.ok(status.coverage >= START_SUPPORT_CONSTANTS.coverageTarget,
                `${start.id}: coverage ${(status.coverage * 100).toFixed(1)}% >= 99%`);
            assert.equal(status.pancakeRisk, false, `${start.id} must not be a pancake`);
        }
    } finally {
        setModelMesh('m', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prev);
    }
});

test('an above-layer contact does not suppress the start contact the layer needs', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        resetStore();
        const { mesh, islands } = detachedStartsScene();
        setModelMesh('m', mesh);

        // Decoy: a support tip 1 mm above the tiny start, within 3 mm in 3D.
        // The generic filterAlreadySupported would drop a candidate there; the
        // start pass keys on the cross-section, so it must still fill it.
        const base = {
            roots: {
                rDecoy: {
                    id: 'rDecoy', modelId: 'm', transform: { pos: { x: -15, y: 0, z: 0 } },
                    diameter: 2, diskHeight: 0.5, coneHeight: 0.5,
                },
            },
            trunks: {
                tDecoy: {
                    id: 'tDecoy', modelId: 'm', rootId: 'rDecoy',
                    segments: [{
                        id: 'sDecoy', diameter: 1,
                        bottomJoint: { id: 'sd-b', pos: { x: -15, y: 0, z: 1 }, diameter: 1 },
                        topJoint: { id: 'sd-t', pos: { x: -15, y: 0, z: 6.8 }, diameter: 1 },
                    }],
                    contactCone: {
                        id: 'cDecoy', pos: { x: -15, y: 0, z: 6 },
                        normal: { x: 0, y: 0, z: -1 },
                        profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1, lengthMm: 2, penetrationMm: 0 },
                    },
                },
            },
            branches: {},
            leaves: {},
            twigs: {},
            sticks: {},
            braces: {},
            anchors: {},
            kickstands: {},
            stumps: {},
            knots: {},
            selectedId: null,
            hoveredId: null,
        } as never;

        const plan = computeAutoSupportPlan(
            islands,
            'm',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            base,
            mesh,
        );
        assert.ok(plan, 'plan computed');
        // The decoy is 1 mm above the tiny start and inside the old 3 mm 3D
        // dedupe ball, so the generic candidate at this contact was dropped.
        const tinyStart = islands[0];
        assert.ok(Math.hypot(
            tinyStart.contact.x - -15,
            tinyStart.contact.y - 0,
            tinyStart.contact.z - 6,
        ) <= 3, 'the decoy is inside the old 3 mm 3D dedupe radius');
        const tips = collectSupportTips(plan.support, 'm');
        const tiny = assessStartSupport(tinyStart, tips, mesh);
        assert.ok(tiny.contacts >= 1, 'a same-layer start contact survives the above-layer decoy');
        assert.equal(tiny.pancakeRisk, false);
    } finally {
        setModelMesh('m', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prev);
    }
});


test('the forest report carries a start row per start and a summary line', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        resetStore();
        const { mesh, islands } = detachedStartsScene();
        setModelMesh('m', mesh);
        const plateIsland: DetectedIsland = {
            ...detachedIsland('plate-grounded', -5, 0, 1, 1, 0),
            grounded: true,
        };
        const plan = computeAutoSupportPlan(
            [...islands, plateIsland],
            'm',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan, 'plan computed');
        const report = plan.result.analytics?.forestReport;
        assert.ok(report?.starts, 'start report present');
        assert.equal(report.starts.count, 3, 'a plate-grounded island is not a start needing support');
        assert.equal(report.starts.underSupported, 0);
        assert.equal(plan.result.analytics?.startIslands, 3);
        assert.equal(plan.result.analytics?.startsUnderSupported, 0);
        assert.deepEqual(report.starts.rows.map((row) => row.id).sort(),
            ['start-large', 'start-small', 'start-tiny']);
        for (const row of report.starts.rows) {
            assert.ok(row.coveragePct >= 99, `${row.id} coverage row >= 99%`);
            assert.ok(row.contacts >= row.minContacts, `${row.id} contacts row >= recipe`);
            assert.equal(row.pancakeRisk, false);
        }
        const text = forestReportToText(report);
        assert.match(text, /Starts: 3 \(0 under-supported\)/);
        assert.match(text, /start-large/);
    } finally {
        setModelMesh('m', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prev);
    }
});

test('the generic passes alone leave a pancake; the closure removes it', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        const { mesh, islands } = detachedStartsScene();
        setModelMesh('m', mesh);

        // "Before": the same islands with the start marker disabled, so only
        // the generic overhang/area passes run (the pre-fix behavior).
        const legacyIslands = islands.map((island) => ({ ...island, startIsland: false }));
        resetStore();
        const legacyPlan = computeAutoSupportPlan(
            legacyIslands,
            'm',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(legacyPlan, 'legacy plan computed');
        const legacyTips = collectSupportTips(legacyPlan.support, 'm');
        const before = islands
            .map((start) => assessStartSupport(start, legacyTips, mesh))
            .filter((status) => status.pancakeRisk).length;

        // "After": the normal run, start markers on.
        resetStore();
        const fixedPlan = computeAutoSupportPlan(
            islands,
            'm',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(fixedPlan, 'fixed plan computed');
        const fixedTips = collectSupportTips(fixedPlan.support, 'm');
        const after = islands
            .map((start) => assessStartSupport(start, fixedTips, mesh))
            .filter((status) => status.pancakeRisk).length;

        assert.ok(before > 0, `the generic passes leave at least one pancake (got ${before})`);
        assert.equal(after, 0, 'the start closure leaves none');
    } finally {
        setModelMesh('m', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prev);
    }
});

test('S2: resolveStartContactWidthPolicy enforces 1 centered contact for narrow < 2.4*D_tip starts and 2 spread contacts for wide starts', () => {
    initializeBVH();
    const tipDia = 0.28; // 2.4 * 0.28 = 0.672 mm

    // Narrow 0.45 mm x 1.4 mm rib (area = 0.63 mm² -> recipe minContacts = 2, width < 2.4 * D_tip)
    const narrowBox = new THREE.BoxGeometry(1.4, 0.45, 1.0).translate(0, 0, 10.5);
    accelerateGeometry(narrowBox);
    const narrowMesh = new THREE.Mesh(narrowBox);
    narrowMesh.updateMatrixWorld(true);
    const narrowIsland = detachedIsland('start-narrow-rib', 0, 0, 1.4, 0.45, 10);
    narrowIsland.areaMm2 = 0.63;

    const narrowMeshPolicy = resolveStartContactWidthPolicy(narrowIsland, tipDia, narrowMesh);
    assert.equal(narrowMeshPolicy.minContacts, 1, 'narrow BVH rib falls back to 1 contact');
    assert.equal(narrowMeshPolicy.spreadOffsetMm, 0);
    assert.equal(narrowMeshPolicy.majorAxis, null);

    const narrowFallbackPolicy = resolveStartContactWidthPolicy(narrowIsland, tipDia);
    assert.equal(narrowFallbackPolicy.minContacts, 1, 'meshless contactVoxels minor span < 2.4*D_tip falls back to 1 contact');
    assert.equal(narrowFallbackPolicy.spreadOffsetMm, 0);
    assert.equal(narrowFallbackPolicy.majorAxis, null);

    const narrowStatus = assessStartSupport(narrowIsland, [{ x: 0, y: 0, z: 10 }], narrowMesh, { tipDiameterMm: tipDia });
    assert.equal(narrowStatus.minContacts, 1);
    assert.equal(narrowStatus.contacts, 1);
    assert.equal(narrowStatus.pancakeRisk, false, 'narrow start clears pancakeRisk with 1 centered tip');

    // Wide 1.2 mm x 1.4 mm bar (area = 1.68 mm², width >= 2.4 * D_tip) rotated 90 deg (major axis along Y)
    const wideBox = new THREE.BoxGeometry(1.2, 1.4, 1.0).translate(0, 0, 10.5);
    accelerateGeometry(wideBox);
    const wideMesh = new THREE.Mesh(wideBox);
    wideMesh.updateMatrixWorld(true);
    const wideIsland = detachedIsland('start-wide-bar', 0, 0, 1.2, 1.4, 10);
    wideIsland.areaMm2 = 1.68;

    const widePolicy = resolveStartContactWidthPolicy(wideIsland, tipDia, wideMesh);
    assert.equal(widePolicy.minContacts, 2);
    assert.ok(
        widePolicy.spreadOffsetMm >= 0.5 * Math.max(0.28, 1.25 * tipDia) - 1e-6
        && widePolicy.spreadOffsetMm <= 0.5 * 1.4 - 0.20 + 1e-6,
        `expected non-colliding spreadOffsetMm in [0.175, 0.50], got ${widePolicy.spreadOffsetMm}`,
    );
    assert.ok(widePolicy.majorAxis, 'wide policy returns PCA major axis');
    assert.ok(Math.abs(widePolicy.majorAxis!.y) > 0.99, `majorAxis tracks Y span (${JSON.stringify(widePolicy.majorAxis)})`);

    const wide1TipStatus = assessStartSupport(wideIsland, [{ x: 0, y: 0, z: 10 }], wideMesh, { tipDiameterMm: tipDia });
    assert.equal(wide1TipStatus.minContacts, 2);
    assert.equal(wide1TipStatus.pancakeRisk, true, 'wide start still requires 2 contacts');
});

test('S2 integration: computeAutoSupportPlan clears narrow (<2.4*D_tip) start with 1 tip and wide start with 2 non-overlapping spread tips', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        resetStore();

        const narrowBox = new THREE.BoxGeometry(1.4, 0.45, 1.0).translate(-12, 0, 10.5);
        const wideBox = new THREE.BoxGeometry(1.2, 1.4, 1.0).translate(12, 0, 10.5);
        const geometry = mergeGeometries([narrowBox, wideBox])!;
        accelerateGeometry(geometry);
        const mesh = new THREE.Mesh(geometry);
        mesh.updateMatrixWorld(true);
        setModelMesh('m-s2', mesh);

        const narrowIsland = detachedIsland('start-narrow', -12, 0, 1.4, 0.45, 10);
        narrowIsland.areaMm2 = 0.63;
        const wideIsland = detachedIsland('start-wide', 12, 0, 1.2, 1.4, 10);
        wideIsland.areaMm2 = 1.68;

        const plan = computeAutoSupportPlan(
            [narrowIsland, wideIsland],
            'm-s2',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan, 'plan computed');
        const tips = collectSupportTips(plan.support, 'm-s2');
        const narrowTips = tips.filter((t) => Math.abs(t.x - -12) < 3);
        const wideTips = tips.filter((t) => Math.abs(t.x - 12) < 3);
        assert.equal(narrowTips.length, 1, 'narrow start places 1 centered tip');
        assert.ok(wideTips.length >= 2, `wide start places >= 2 spread tips (got ${wideTips.length})`);
        if (wideTips.length >= 2) {
            const sep = Math.hypot(wideTips[0].x - wideTips[1].x, wideTips[0].y - wideTips[1].y);
            assert.ok(sep >= 0.31, `wide spread tips do not collide (sep=${sep.toFixed(3)}mm)`);
        }

        const startRows = plan.result.analytics?.forestReport?.starts?.rows ?? [];
        const narrowRow = startRows.find((r) => r.id === 'start-narrow');
        const wideRow = startRows.find((r) => r.id === 'start-wide');
        assert.equal(narrowRow?.minContacts, 1);
        assert.equal(narrowRow?.pancakeRisk, false);
        assert.equal(wideRow?.minContacts, 2);
        assert.equal(wideRow?.pancakeRisk, false);
    } finally {
        setModelMesh('m-s2', null);
        resetStore();
        resetKickstandsInState();
        setSettings(prev);
    }
});

test('4R-3: 3D tangent SDF collapses 0.40 mm diagonal fin, keeps 1.2x2.6 mm sole at 2 tips, and blocks empty C-ring bore air', () => {
    initializeBVH();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        const tipDia = 0.28;

        // (a) 0.40 x 2.2 mm 45°-rotated diagonal thin fin (0.25 mm voxel grid bloats W_vox_chord)
        const finBox = new THREE.BoxGeometry(2.2, 0.40, 1.0).rotateZ(Math.PI / 4).translate(0, 0, 10.5);
        const finSoup = finBox.toNonIndexed();
        accelerateGeometry(finSoup);
        const finMesh = new THREE.Mesh(finSoup);
        finMesh.updateMatrixWorld(true);
        const finVoxels: Array<{ x: number; y: number; z?: number }> = [];
        const c45 = Math.SQRT1_2;
        for (let u = -1.1; u <= 1.1 + 1e-6; u += 0.25) {
            for (let v = -0.25; v <= 0.25 + 1e-6; v += 0.25) {
                finVoxels.push({ x: u * c45 - v * c45, y: u * c45 + v * c45, z: 10 });
            }
        }
        const finIsland = island({
            id: 'diag-fin',
            contact: new THREE.Vector3(0, 0, 10),
            baseZ: 10,
            areaMm2: 0.88,
            contactVoxels: footprintFromPoints(finVoxels),
        });
        const finPolicy = resolveStartContactWidthPolicy(finIsland, tipDia, finMesh);
        assert.equal(finPolicy.minContacts, 1, 'diagonal 0.40 mm fin trusts unsaturated BVH SDF and collapses to 1 tip');

        // (b) Tilted 1.2 x 2.6 mm boot sole with rim-biased island.contact
        const soleBox = new THREE.BoxGeometry(2.6, 1.2, 1.0).rotateY(-0.18).translate(0, 0, 10.5);
        const soleSoup = soleBox.toNonIndexed();
        accelerateGeometry(soleSoup);
        const soleMesh = new THREE.Mesh(soleSoup);
        soleMesh.updateMatrixWorld(true);
        const soleVoxels: Array<{ x: number; y: number; z?: number }> = [];
        for (let x = -1.3; x <= 1.3 + 1e-6; x += 0.25) {
            for (let y = -0.6; y <= 0.6 + 1e-6; y += 0.25) {
                soleVoxels.push({ x, y, z: 10 });
            }
        }
        const soleIsland = island({
            id: 'boot-sole-start',
            contact: new THREE.Vector3(-1.15, -0.45, 9.76), // rim-located lowest vertex!
            baseZ: 10,
            areaMm2: 2.6,
            contactVoxels: footprintFromPoints(soleVoxels),
        });
        const solePolicy = resolveStartContactWidthPolicy(soleIsland, tipDia, soleMesh);
        assert.equal(solePolicy.minContacts, 2, '1.2 x 2.6 mm tilted boot sole keeps 2 contacts');
        assert.ok((solePolicy.minClearanceMm ?? 0) >= 1.25 * tipDia, 'clearance >= 1.25 * D_tip');

        // (c) Hollow C-ring arc: countIslandContacts must reject tips floating in empty bore center
        const ringVoxels: Array<{ x: number; y: number; z?: number }> = [];
        for (let a = -Math.PI * 0.75; a <= Math.PI * 0.75; a += 0.12) {
            for (let r = 1.6; r <= 2.2; r += 0.25) {
                ringVoxels.push({ x: Math.cos(a) * r, y: Math.sin(a) * r, z: 10 });
            }
        }
        const cRing = island({
            id: 'c-ring',
            contact: new THREE.Vector3(1.9, 0, 10),
            baseZ: 10,
            areaMm2: 2.8,
            contactVoxels: footprintFromPoints(ringVoxels),
        });
        assert.equal(countIslandContacts(cRing, [{ x: 0, y: 0, z: 10 }], 1.8), 0, 'empty bore center tip does not count');
        assert.equal(countIslandContacts(cRing, [{ x: 1.9, y: 0, z: 10 }], 1.8), 1, 'tip on arc counts');
    } finally {
        setSettings(prev);
    }
});

test('4D-1: point-only minima countIslandContacts tightens to 1.2 mm and blocks air-saddle tips when mesh provided', () => {
    initializeBVH();
    const ceiling = new THREE.BoxGeometry(6, 4, 2).translate(0, 0, 11.8); // z in [10.8, 12.8]
    const spikeA = new THREE.BoxGeometry(0.3, 0.3, 0.85).translate(0, 0, 10.425);
    const spikeB = new THREE.BoxGeometry(0.3, 0.3, 0.85).translate(0.8, 0, 10.425);
    const geom = mergeGeometries([ceiling, spikeA, spikeB])!;
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);

    const pointSpike: DetectedIsland = {
        id: 'min-point',
        source: 'minima',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2: 0.05,
        prominenceMm: 0.8,
    };
    assert.equal(
        countIslandContacts(pointSpike, [{ x: 2.0, y: 0, z: 10 }], 3.0),
        0,
        'point-only minima must reject tips beyond 1.2 mm (no 4.5 mm air closure)',
    );
    assert.equal(
        countIslandContacts(pointSpike, [{ x: 0.8, y: 0, z: 10 }], 3.0, mesh),
        0,
        'point-only minima must reject sibling spike across air saddle at 0.8 mm',
    );
    assert.equal(
        countIslandContacts(pointSpike, [{ x: 0.1, y: 0, z: 10 }], 3.0, mesh),
        1,
        'direct tip on point-only minima counts',
    );

    const broadVoxelPoint: DetectedIsland = {
        id: 'broad-voxel-point',
        source: 'voxel',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2: 16,
    };
    const broadOverhangPoint: DetectedIsland = {
        id: 'broad-overhang-point',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2: 16,
    };
    assert.equal(
        countIslandContacts(broadVoxelPoint, [{ x: 2.25, y: 0, z: 10 }], 3.0, mesh),
        1,
        'broad (> 2.0 mm²) point-only voxel island keeps drain-hole step-out contact within radiusMm * 1.5',
    );
    assert.equal(
        countIslandContacts(broadOverhangPoint, [{ x: 2.25, y: 0, z: 10 }], 3.0, mesh),
        1,
        'broad (> 2.0 mm²) point-only overhang keeps drain-hole step-out contact within radiusMm * 1.5',
    );
});

test('4I2-2: resolveStartContactWidthPolicy clamps 0.14 mm thin diagonal fin without punching into air and falls back via island.contact/contactVoxels when probeOrigin misses', () => {
    initializeBVH();
    const tipDia = 0.28;

    // 1. 0.14 mm thin diagonal fin at z in [10.00, 10.14] with a wide 3x3 shelf just 0.11 mm above at z in [10.25, 11.25].
    // Unclamped deltaIn = 0.252 punches through the 0.14 mm fin into the 3 mm upper shelf, inflating minorWidthMm & minContacts=2.
    const thinFin = new THREE.BoxGeometry(2.2, 0.36, 0.14).rotateZ(Math.PI / 4).translate(0, 0, 10.07);
    const upperShelf = new THREE.BoxGeometry(3.0, 3.0, 1.0).translate(0, 0, 10.75);
    const finSoup = mergeGeometries([thinFin, upperShelf])!.toNonIndexed();
    accelerateGeometry(finSoup);
    const finMesh = new THREE.Mesh(finSoup);
    finMesh.updateMatrixWorld(true);

    const finVoxels: Array<{ x: number; y: number; z?: number }> = [];
    const c45 = Math.SQRT1_2;
    for (let u = -1.0; u <= 1.0 + 1e-6; u += 0.25) {
        for (let v = -0.15; v <= 0.15 + 1e-6; v += 0.25) {
            finVoxels.push({ x: u * c45 - v * c45, y: u * c45 + v * c45, z: 10 });
        }
    }
    const finIsland = island({
        id: 'thin-014-fin',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2: 0.79,
        contactVoxels: footprintFromPoints(finVoxels),
    });
    const finPolicy = resolveStartContactWidthPolicy(finIsland, tipDia, finMesh);
    assert.equal(finPolicy.minContacts, 1, '0.14 mm thin diagonal fin stays 1 contact without punching into upper shelf');
    assert.ok((finPolicy.minorWidthMm ?? Infinity) < 0.50, `minorWidthMm tracks 0.36 mm fin width, got ${finPolicy.minorWidthMm}`);

    // 2. Curved C-arc where probeOrigin sits in empty bore (missed raycast), resolved via island.contact then contactVoxels fallback.
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const rIn = 0.35;
    const rOut = 0.85; // 0.50 mm wide ring wall
    const zBot = 10.0;
    const zTop = 11.0;
    const steps = 24;
    const aStart = -Math.PI * 0.65;
    const aEnd = Math.PI * 0.65;
    for (let k = 0; k < steps; k++) {
        const a0 = aStart + ((aEnd - aStart) * k) / steps;
        const a1 = aStart + ((aEnd - aStart) * (k + 1)) / steps;
        const ib0: [number, number, number] = [Math.cos(a0) * rIn, Math.sin(a0) * rIn, zBot];
        const ib1: [number, number, number] = [Math.cos(a1) * rIn, Math.sin(a1) * rIn, zBot];
        const ob0: [number, number, number] = [Math.cos(a0) * rOut, Math.sin(a0) * rOut, zBot];
        const ob1: [number, number, number] = [Math.cos(a1) * rOut, Math.sin(a1) * rOut, zBot];
        const it0: [number, number, number] = [Math.cos(a0) * rIn, Math.sin(a0) * rIn, zTop];
        const it1: [number, number, number] = [Math.cos(a1) * rIn, Math.sin(a1) * rIn, zTop];
        const ot0: [number, number, number] = [Math.cos(a0) * rOut, Math.sin(a0) * rOut, zTop];
        const ot1: [number, number, number] = [Math.cos(a1) * rOut, Math.sin(a1) * rOut, zTop];
        // Bottom (-Z outward)
        pushTri(ib0, ob1, ob0);
        pushTri(ib0, ib1, ob1);
        // Top (+Z outward)
        pushTri(it0, ot0, ot1);
        pushTri(it0, ot1, it1);
        // Outer wall (+R outward)
        pushTri(ob0, ob1, ot1);
        pushTri(ob0, ot1, ot0);
        // Inner wall (-R outward into bore)
        pushTri(ib0, it1, ib1);
        pushTri(ib0, it0, it1);
        if (k === 0) {
            pushTri(ib0, ob0, ot0);
            pushTri(ib0, ot0, it0);
        }
        if (k === steps - 1) {
            pushTri(ib1, ot1, ob1);
            pushTri(ib1, it1, ot1);
        }
    }
    const arcGeom = new THREE.BufferGeometry();
    arcGeom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    arcGeom.computeVertexNormals();
    accelerateGeometry(arcGeom);
    const arcMesh = new THREE.Mesh(arcGeom);
    arcMesh.updateMatrixWorld(true);

    // Construct voxels whose centroid sits inside the empty bore (<= 0.30 mm from a medoid voxel), so probeOrigin misses!
    const arcVoxels = [
        { x: 0.22, y: 0.0, z: 10 }, // inner rim medoid <= 0.30 mm from centroid
        { x: 0.60, y: 0.0, z: 10 }, // on solid arc wall (r=0.60 in [0.35, 0.85])
        { x: -0.30, y: 0.52, z: 10 },
        { x: -0.30, y: -0.52, z: 10 },
    ];
    const arcByContact = island({
        id: 'arc-contact-fallback',
        contact: new THREE.Vector3(0.60, 0, 10), // on solid arc wall
        baseZ: 10,
        areaMm2: 1.5,
        contactVoxels: footprintFromPoints(arcVoxels),
    });
    const arcPolicy1 = resolveStartContactWidthPolicy(arcByContact, tipDia, arcMesh);
    assert.ok((arcPolicy1.minorWidthMm ?? 0) > 0.35 && (arcPolicy1.minorWidthMm ?? 99) < 1.20,
        `island.contact fallback resolves arc wall thickness accurately (got ${arcPolicy1.minorWidthMm})`);

    // Also when both probeOrigin AND island.contact miss, nearest contactVoxels sample resolves the surface.
    const arcByVoxel = island({
        id: 'arc-voxel-fallback',
        contact: new THREE.Vector3(0.0, 0.0, 10), // inside empty bore too
        baseZ: 10,
        areaMm2: 1.5,
        contactVoxels: footprintFromPoints(arcVoxels),
    });
    const arcPolicy2 = resolveStartContactWidthPolicy(arcByVoxel, tipDia, arcMesh);
    assert.ok((arcPolicy2.minorWidthMm ?? 0) > 0.35 && (arcPolicy2.minorWidthMm ?? 99) < 1.20,
        `contactVoxels fallback resolves arc wall thickness accurately (got ${arcPolicy2.minorWidthMm})`);
});

test('4I3-3: countIslandContacts rejects upslope tips with tip.z > maxVoxelZ + 0.35 on non-overhang intersection/voxel islands', () => {
    const voxels = footprintFromPoints([
        { x: 0, y: 0, z: 10.0 },
        { x: 0.25, y: 0, z: 10.1 },
        { x: 0.50, y: 0, z: 10.25 },
    ]);
    const intIsland: DetectedIsland = {
        id: 'non-oh-int',
        source: 'voxel',
        class: 'intersection',
        contact: new THREE.Vector3(0, 0, 10.0),
        baseZ: 10.0,
        areaMm2: 0.20,
        contactVoxels: voxels,
    };
    const voxelIsland: DetectedIsland = {
        ...intIsland,
        id: 'non-oh-voxel',
        class: 'voxelOnly',
    };

    // Valid tip at z = 10.50 (<= 10.25 + 0.35 = 10.60) counts
    assert.equal(countIslandContacts(intIsland, [{ x: 0.25, y: 0, z: 10.50 }], 1.2), 1);
    assert.equal(countIslandContacts(voxelIsland, [{ x: 0.25, y: 0, z: 10.50 }], 1.2), 1);

    // Upslope tip at z = 10.70 (> 10.25 + 0.35) must be rejected on non-overhang intersection/voxel islands
    assert.equal(countIslandContacts(intIsland, [{ x: 0.25, y: 0, z: 10.70 }], 1.2), 0);
    assert.equal(countIslandContacts(voxelIsland, [{ x: 0.25, y: 0, z: 10.70 }], 1.2), 0);

    // S-B2: overhang islands also enforce causal Z bounds (tip.z <= maxVoxelZ + 0.30)
    const ohIsland: DetectedIsland = {
        id: 'oh-sloped',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10.0),
        baseZ: 10.0,
        areaMm2: 0.20,
        contactVoxels: voxels,
    };
    assert.equal(countIslandContacts(ohIsland, [{ x: 0.25, y: 0, z: 10.50 }], 1.2), 1);
    assert.equal(countIslandContacts(ohIsland, [{ x: 0.25, y: 0, z: 10.70 }], 1.2), 0);
});
