import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { initializeBVH, accelerateGeometry } from '../../utils/bvh';
import { setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { buildStick } from '../SupportTypes/Stick/stickBuilder';
import { buildTwig } from '../SupportTypes/Twig/twigBuilder';
import { shaftVerticalCos } from '../SupportTypes/shaftVerticality';
import { buildCavityBridge } from '../SupportTypes/Trunk/useTrunkPlacement';
import { buildContactBridge, createEmptySupportCollections } from '../supportTypeRegistry';
import { SupportGeometryGenerator } from '../exportGeometry/SupportGeometryGenerator';
import { buildSupportExportGroup } from '../exportGeometry/seam';
import { resolveBatchedShaftJointDiameter } from '../SupportRenderer';
import { resolveJointRendererDisplayDiameter } from '../SupportPrimitives/Joint/JointRenderer';
import { collectProxyPrimitives } from '../SupportProxyMeshLayer';
import { buildSupportAndRaftWorldTriangles, resolveRasterJointDiameter } from '../../features/slicing/rasterLayerZipExport';
import { computeSupportAndRaftResinMl } from '../../features/printing/supportResinVolume';
import { getSnapshot, resetKickstandsInState, resetStore, setSnapshot, updateSegmentDiametersAndJoints } from '../state';
import { DEFAULT_RAFT_SETTINGS } from '../Rafts/Crenelated/RaftDefaults';
import { getRaftStateSnapshot, seedRaftStateSnapshot } from '../Rafts/Crenelated/RaftState';
import { computeAutoSupportPlan } from '../autoSupport/autoPlace';
import { resetAutoPlaceWorkerCache } from '../autoSupport/autoPlace.worker.shared';
import { setModelMesh } from '../autoSupport/meshStore';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { detectSlenderSubVolumes } from '../autoSupport/slenderSubVolume';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { Stick, SupportState, Twig } from '../types';
import '../SupportTypes/Stick/stickRegistration';
import '../SupportTypes/Twig/twigRegistration';

const MODEL_ID = 'morph-model-1';

function makeMesh(geometries: THREE.BufferGeometry[]): THREE.Mesh {
    const nonIndexed = geometries.map((g) => (g.index ? g.toNonIndexed() : g));
    const merged = mergeGeometries(nonIndexed, false);
    assert.ok(merged, 'mergeGeometries succeeded');
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshStandardMaterial());
    mesh.updateMatrixWorld(true);
    initializeBVH();
    accelerateGeometry(mesh.geometry);
    return mesh;
}

function makeSupportStateWithTwig(twig: Twig): SupportState {
    return {
        ...createEmptySupportCollections(),
        twigs: { [twig.id]: twig },
        selectedId: null,
        hoveredId: null,
        selectedCategory: null,
        hoveredCategory: 'none',
        interactionWarning: null,
    } as SupportState;
}

test('H1: 5.1 mm non-stabilizer stick caps cones <= 0.42 * coneStartSpanMm and keeps bottomJoint.z < topJoint.z', () => {
    const defaults = createDefaultSettings();
    setSettings({
        ...defaults,
        tip: { ...defaults.tip, lengthMm: 2.5, diskThicknessMm: 0.1 },
    });

    try {
        const result = buildStick({
            modelId: MODEL_ID,
            aPos: { x: 0, y: 0, z: 15.1 },
            aNormal: { x: 0, y: 0, z: -1 },
            bPos: { x: 0, y: 0, z: 10.0 },
            bNormal: { x: 0, y: 0, z: 1 },
            shaftDiameterMm: 0.9,
            tipContactDiameterMm: 0.35,
        });

        assert.equal(result.error, undefined);
        const { stick } = result;
        const seg = stick.segments[0];
        assert.ok(seg.bottomJoint && seg.topJoint);
        assert.ok(
            seg.bottomJoint.pos.z < seg.topJoint.pos.z,
            `expected bottomJoint.z (${seg.bottomJoint.pos.z}) < topJoint.z (${seg.topJoint.pos.z})`,
        );

        const coneStartSpanMm = 5.1 - 0.2; // 0.1 mm disk standoff on each flat end
        const maxAllowedCone = 0.42 * coneStartSpanMm + 1e-6;
        assert.ok(
            stick.contactConeA.profile.lengthMm <= maxAllowedCone,
            `coneA.lengthMm (${stick.contactConeA.profile.lengthMm}) must be <= ${maxAllowedCone}`,
        );
        assert.ok(
            stick.contactConeB.profile.lengthMm <= maxAllowedCone,
            `coneB.lengthMm (${stick.contactConeB.profile.lengthMm}) must be <= ${maxAllowedCone}`,
        );
    } finally {
        setSettings(createDefaultSettings());
    }
});

test('shaftVerticalCos returns 0 for inverted, horizontal, and zero-length shafts', () => {
    const inverted = {
        segments: [{
            bottomJoint: { pos: { x: 0, y: 0, z: 10 } },
            topJoint: { pos: { x: 0, y: 0, z: 9.5 } },
        }],
    };
    const horizontal = {
        segments: [{
            bottomJoint: { pos: { x: 0, y: 0, z: 10 } },
            topJoint: { pos: { x: 2, y: 0, z: 10 } },
        }],
    };
    const zeroLen = {
        segments: [{
            bottomJoint: { pos: { x: 0, y: 0, z: 10 } },
            topJoint: { pos: { x: 0, y: 0, z: 10 } },
        }],
    };
    const verticalUp = {
        segments: [{
            bottomJoint: { pos: { x: 0, y: 0, z: 10 } },
            topJoint: { pos: { x: 0, y: 0, z: 15 } },
        }],
    };

    assert.equal(shaftVerticalCos(inverted), 0);
    assert.equal(shaftVerticalCos(horizontal), 0);
    assert.equal(shaftVerticalCos(zeroLen), 0);
    assert.equal(shaftVerticalCos(verticalUp), 1);
});

test('concave/faceted lower floor ray backoff preserves full Stick lower contactConeA without 0.10 mm collapse', () => {
    const defaults = createDefaultSettings();
    setSettings({
        ...defaults,
        tip: { ...defaults.tip, lengthMm: 2.5, diskThicknessMm: 0.1 },
    });

    try {
        // Upper ceiling at z = 18, lower floor at z = 10, plus a tiny local facet/lip
        // grazing the ray within <= 0.20 mm of coneStartA (z = 10.10..10.22).
        const ceiling = new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 19.0);
        const floor = new THREE.BoxGeometry(10, 10, 2).translate(0, 0, 9.0);
        // Thin local grazing step right at z = 10.24..10.28 (within <= 0.15 mm of coneStartA at z ~10.175).
        const localFacetLip = new THREE.BoxGeometry(0.18, 0.18, 0.04).translate(0, 0, 10.26);
        const mesh = makeMesh([ceiling, floor, localFacetLip]);

        const result = buildStick({
            modelId: MODEL_ID,
            aPos: { x: 0, y: 0, z: 18.0 },
            aNormal: { x: 0, y: 0, z: -1 },
            bPos: { x: 0, y: 0, z: 10.0 },
            bNormal: { x: 0, y: 0, z: 1 },
            shaftDiameterMm: 0.9,
            tipContactDiameterMm: 0.35,
            mesh,
        });

        assert.ok(
            result.stick.contactConeA.profile.lengthMm >= 2.0,
            `expected lower contactConeA to stay full-length (>= 2.0 mm), got ${result.stick.contactConeA.profile.lengthMm}`,
        );
    } finally {
        setSettings(createDefaultSettings());
    }
});

test('truly obstructed < 0.80 mm cone on >= 5 mm auto bridge flags error and falls back to Twig when <= 7.0 mm', () => {
    const defaults = createDefaultSettings();
    setSettings({
        ...defaults,
        tip: { ...defaults.tip, lengthMm: 2.5, diskThicknessMm: 0.1 },
    });

    try {
        // Upper ceiling at z = 16.0, small sloped landing pad centered under (0, 0, 10.0) so
        // buildCavityBridge lands at x=0,y=0 with tilted normal (+sin35, 0, +cos35).
        // Stick's lower cone axis cants toward +X and hits sideFin at ~0.55 mm along the cone axis
        // (past tipIgnoreMm ~0.26 mm, producing coneLength ~0.45 mm < 0.80 mm), while the vertical Twig
        // shaft at x = 0 clears sideFin.
        const theta = (55 * Math.PI) / 180;
        const ceiling = new THREE.BoxGeometry(12, 12, 2).translate(0, 0, 17.0);
        const slopedFloor = new THREE.BoxGeometry(0.45, 0.45, 2)
            .rotateY(theta)
            .translate(-Math.sin(theta), 0, 10.0 - Math.cos(theta));
        // Side fin at x = 0.48..1.28, z = 10.50..11.60 — blocks the canted Stick lower cone ray (>0.26 mm from coneStart)
        // without blocking the vertical Twig shaft (bottomJoint x ~0.18 + radius 0.16 + 0.05 margin < 0.48).
        const sideFin = new THREE.BoxGeometry(0.8, 1.2, 1.1).translate(0.88, 0, 11.05);
        const mesh = makeMesh([ceiling, slopedFloor, sideFin]);

        const nLower = new THREE.Vector3(Math.sin(theta), 0, Math.cos(theta)).normalize();
        const stickBuilt = buildContactBridge('stick', {
            modelId: MODEL_ID,
            aPos: { x: 0, y: 0, z: 16.0 },
            aNormal: { x: 0, y: 0, z: -1 },
            bPos: { x: 0, y: 0, z: 10.0 },
            bNormal: { x: nLower.x, y: nLower.y, z: nLower.z },
            mesh,
            shaftDiameterMm: 0.9,
            tipContactDiameterMm: 0.35,
        });
        assert.ok(stickBuilt, 'stick builder returns entity for vertical shaft');
        assert.equal(
            stickBuilt.error,
            'COLLISION_WITH_MODEL',
            'auto stick with < 0.80 mm collapsed cone on >= 3 mm span must report COLLISION_WITH_MODEL',
        );

        const autoBridge = buildCavityBridge(
            { x: 0, y: 0, z: 16.0 },
            { x: 0, y: 0, z: -1 },
            MODEL_ID,
            mesh,
            { tipContactDiameterMm: 0.35, shaftDiameterMm: 0.9 },
            { mode: 'auto' },
        );
        assert.ok(autoBridge, 'auto cavity bridge <= 7.0 mm should fall back to Twig');
        assert.equal(autoBridge.kind, 'twig', `expected fallback kind='twig', got '${autoBridge.kind}'`);

        // Beyond 7.0 mm (span = 8.5 mm): collapsed Stick cone must be rejected with null (no Twig fallback).
        const farCeiling = new THREE.BoxGeometry(12, 12, 2).translate(0, 0, 19.5);
        const farMesh = makeMesh([farCeiling, slopedFloor.clone(), sideFin.clone()]);
        const farBridge = buildCavityBridge(
            { x: 0, y: 0, z: 18.5 },
            { x: 0, y: 0, z: -1 },
            MODEL_ID,
            farMesh,
            { tipContactDiameterMm: 0.35, shaftDiameterMm: 0.9 },
            { mode: 'auto' },
        );
        assert.equal(farBridge, null, 'auto cavity bridge > 7.0 mm with collapsed Stick cone must return null');
    } finally {
        setSettings(createDefaultSettings());
    }
});

test('H3: Twig end joints stay >= 1.02 * shaftDiameter in export & slicer while 1-arg getExportJointDiameter(1.2) === 1.125', () => {
    // Critical 1-arg backward-compatibility guard
    assert.equal(SupportGeometryGenerator.getExportJointDiameter(1.2), 1.125);

    const defaults = createDefaultSettings();
    setSettings(defaults);

    try {
        const built = buildTwig({
            modelId: MODEL_ID,
            aPos: { x: 0, y: 0, z: 10.0 },
            aNormal: { x: 0, y: 0, z: 1 },
            bPos: { x: 0, y: 0, z: 13.0 },
            bNormal: { x: 0, y: 0, z: -1 },
            tipContactDiameterMm: 0.35,
        });
        assert.equal(built.error, undefined);
        const twig = built.twig;
        const shaftDia = twig.segments[0].diameter;
        const minJointDia = shaftDia * 1.02;

        // 1. Batched viewport diameter floor & direct export diameter API with shaft floor
        const batchedDia = resolveBatchedShaftJointDiameter(
            twig.segments[0].bottomJoint!.diameter,
            shaftDia,
        );
        assert.ok(
            batchedDia >= minJointDia - 1e-6,
            `resolveBatchedShaftJointDiameter(${twig.segments[0].bottomJoint!.diameter}, ${shaftDia}) = ${batchedDia} < ${minJointDia}`,
        );
        const exportedDia = SupportGeometryGenerator.getExportJointDiameter(
            twig.segments[0].bottomJoint!.diameter,
            shaftDia,
        );
        assert.ok(
            exportedDia >= minJointDia - 1e-6,
            `getExportJointDiameter(${twig.segments[0].bottomJoint!.diameter}, ${shaftDia}) = ${exportedDia} < ${minJointDia}`,
        );

        // 2. Full STL export group for Twig: joint spheres at bottomJoint / topJoint must have radius >= minJointDia / 2
        const supportState = makeSupportStateWithTwig(twig);
        const exportGroup = buildSupportExportGroup('twig', twig, {
            supportState,
            modelIdOf: () => MODEL_ID,
        });
        assert.ok(exportGroup, 'twig export group built');
        const jointPositions = [twig.segments[0].bottomJoint!.pos, twig.segments[0].topJoint!.pos];
        let matchedJointSpheres = 0;
        exportGroup.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (!mesh.isMesh || mesh.geometry?.type !== 'SphereGeometry') return;
            const wp = new THREE.Vector3();
            mesh.getWorldPosition(wp);
            const nearJoint = jointPositions.some((jp) => Math.hypot(wp.x - jp.x, wp.y - jp.y, wp.z - jp.z) < 1e-3);
            if (!nearJoint) return;
            const params = (mesh.geometry as THREE.SphereGeometry).parameters;
            if (Math.abs(params.radius - shaftDia / 2) < 1e-4) return; // skip contact disk tip sphere if coincident
            matchedJointSpheres += 1;
            assert.ok(
                params.radius * 2 >= minJointDia - 1e-6,
                `exported twig joint sphere diameter ${params.radius * 2} < ${minJointDia}`,
            );
        });
        assert.equal(matchedJointSpheres, 2, 'expected both twig end joint spheres in STL export');

        // 3. Slicer triangles at joint z-planes: radial extent at joint centers must be >= minJointDia / 2
        const savedSupport = getSnapshot();
        const savedRaft = getRaftStateSnapshot();
        try {
            setSnapshot(supportState);
            seedRaftStateSnapshot({
                global: { ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' },
                perModel: {},
            });
            const tris = buildSupportAndRaftWorldTriangles(new Set([MODEL_ID]));
            assert.ok(tris.length > 0, 'slicer emitted twig triangles');
            for (const jp of jointPositions) {
                let maxRadialAtJoint = 0;
                for (const tri of tris) {
                    for (const [x, y, z] of [
                        [tri.ax, tri.ay, tri.az],
                        [tri.bx, tri.by, tri.bz],
                        [tri.cx, tri.cy, tri.cz],
                    ]) {
                        if (Math.abs(z - jp.z) < 0.03) {
                            const r = Math.hypot(x - jp.x, y - jp.y);
                            if (r > maxRadialAtJoint) maxRadialAtJoint = r;
                        }
                    }
                }
                assert.ok(
                    maxRadialAtJoint * 2 >= minJointDia - 0.005,
                    `sliced twig joint diameter at z=${jp.z.toFixed(2)} is ${(maxRadialAtJoint * 2).toFixed(4)} < ${minJointDia.toFixed(4)}`,
                );
            }
        } finally {
            setSnapshot(savedSupport);
            seedRaftStateSnapshot(savedRaft);
        }
    } finally {
        setSettings(createDefaultSettings());
    }
});

test('M-C1a.2: stabilizer scenic Stick preserves lower cone bodyDiameterMm and cone-shaft parity', () => {
    const savedSupport = getSnapshot();
    resetStore();
    resetKickstandsInState();
    resetAutoPlaceWorkerCache();

    const defaults = createDefaultSettings();
    setSettings({
        ...defaults,
        grid: { ...defaults.grid, enabled: true, spacingMm: 3.0 },
    });

    try {
        const lowerBase = new THREE.CylinderGeometry(12.0, 12.0, 2.0, 24)
            .rotateX(Math.PI / 2)
            .translate(0, 0, 6.0);
        const slenderRod = new THREE.CylinderGeometry(0.25, 0.25, 6.5, 12)
            .rotateX(Math.PI / 2)
            .rotateX(THREE.MathUtils.degToRad(9))
            .translate(1.3, 0.7, 13.75);
        const mesh = makeMesh([lowerBase, slenderRod]);
        setModelMesh('synthetic-scenic-stick', mesh);

        const branches = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05 });
        const islands: DetectedIsland[] = [];
        const autoSettings = {
            ...createDefaultAutoSupportSettings(),
            areaPerSupportMm2: 16,
            sizingPreset: 'detail' as const,
            supportAllMinimaIslands: true,
            stabilizationEnabled: false,
            minimaReinforcementEnabled: false,
            debugSkipAutoBracing: true,
        };

        const plan = computeAutoSupportPlan(
            islands,
            'synthetic-scenic-stick',
            autoSettings,
            getSnapshot(),
            mesh,
            undefined,
            undefined,
            undefined,
            undefined,
            branches,
        );
        assert.ok(plan, 'computeAutoSupportPlan succeeded');

        const sticks = Object.values(plan.support.sticks);
        assert.ok(sticks.length >= 1, `expected >= 1 stabilizer scenic Stick, got ${sticks.length}`);
        for (const st of sticks) {
            const seg = st.segments[0];
            assert.ok(seg && seg.bottomJoint && seg.topJoint, `stick ${st.id} missing segment or end joints`);
            assert.ok(
                seg.bottomJoint.pos.z < seg.topJoint.pos.z,
                `stick ${st.id} inverted shaft: bottomJoint.z=${seg.bottomJoint.pos.z} >= topJoint.z=${seg.topJoint.pos.z}`,
            );
            assert.ok(
                Math.abs(st.contactConeA.profile.bodyDiameterMm - seg.diameter) <= 1e-6,
                `stick ${st.id} contactConeA.bodyDiameterMm (${st.contactConeA.profile.bodyDiameterMm}) != shaft diameter (${seg.diameter})`,
            );
            assert.ok(
                Math.abs(st.contactConeB.profile.bodyDiameterMm - seg.diameter) <= 1e-6,
                `stick ${st.id} contactConeB.bodyDiameterMm (${st.contactConeB.profile.bodyDiameterMm}) != shaft diameter (${seg.diameter})`,
            );
            assert.ok(
                st.contactConeA.profile.bodyDiameterMm > st.contactConeA.profile.contactDiameterMm + 0.1,
                `stick ${st.id} lower coneA crushed to contactDiameterMm (${st.contactConeA.profile.bodyDiameterMm} vs ${st.contactConeA.profile.contactDiameterMm})`,
            );
            assert.ok(
                Math.abs(seg.bottomJoint.diameter - seg.diameter) <= 1e-6,
                `stabilizer stick ${st.id} bottomJoint (${seg.bottomJoint.diameter}) must be flush with shaft (${seg.diameter})`,
            );
            assert.ok(
                Math.abs(seg.topJoint.diameter - seg.diameter) <= 1e-6,
                `stabilizer stick ${st.id} topJoint (${seg.topJoint.diameter}) must be flush with shaft (${seg.diameter})`,
            );
        }
    } finally {
        setSettings(createDefaultSettings());
        setSnapshot(savedSupport);
        resetAutoPlaceWorkerCache();
    }
});

test('PR-C3: Stick flush joints stay exact at segment.diameter across viewport, proxy, STL export, slicer, and resin volume while Twig keeps H3 1.02x', () => {
    const defaults = createDefaultSettings();
    setSettings(defaults);

    try {
        const builtStick = buildStick({
            modelId: MODEL_ID,
            aPos: { x: 0, y: 0, z: 10 },
            aNormal: { x: 0, y: 0, z: 1 },
            bPos: { x: 0, y: 0, z: 20 },
            bNormal: { x: 0, y: 0, z: -1 },
            shaftDiameterMm: 0.80,
            tipContactDiameterMm: 0.35,
        });
        assert.equal(builtStick.error, undefined);
        const stick: Stick = builtStick.stick;
        const seg = stick.segments[0];
        assert.ok(seg && seg.bottomJoint && seg.topJoint);
        assert.equal(seg.diameter, 0.80);
        assert.equal(seg.bottomJoint.diameter, 0.80, 'stick bottomJoint authored flush');
        assert.equal(seg.topJoint.diameter, 0.80, 'stick topJoint authored flush');

        // 1. Batched viewport & detail joint sizing: flush for Stick (even on legacy +0.10mm joint), >= 1.02x for Twig
        const flushBatched = resolveBatchedShaftJointDiameter(0.80, 0.80, { flushToShaft: true });
        assert.equal(flushBatched, 0.80, 'stick batched joint must be flush at 0.80 (no 1.02x overshoot, no -0.075 pinch)');
        const flushBatchedLegacy = resolveBatchedShaftJointDiameter(0.90, 0.80, { flushToShaft: true });
        assert.equal(flushBatchedLegacy, 0.80, 'legacy +0.10mm stick joint must cap flush to 0.80');
        const twigBatched = resolveBatchedShaftJointDiameter(0.35, 0.35);
        assert.ok(twigBatched >= 0.35 * 1.02 - 1e-6, 'twig H3 1.02x floor must remain intact');

        assert.equal(resolveJointRendererDisplayDiameter(0.80, true, 0.80), 0.80, 'selected stick joint stays flush');
        assert.equal(resolveJointRendererDisplayDiameter(0.80, false, 0.80), 0.80, 'unselected stick joint stays flush (no -0.075 pinch)');
        assert.equal(resolveJointRendererDisplayDiameter(0.90, true, 0.80), 0.80, 'selected legacy stick joint caps to shaft');
        assert.equal(resolveJointRendererDisplayDiameter(1.20, true), 1.20, 'selected trunk joint keeps H5 diameter');
        assert.equal(resolveJointRendererDisplayDiameter(1.20, false), 1.125, 'unselected trunk joint keeps -0.075 blend');

        // 2. Proxy geometry (stickProxyGeometry.ts + SupportProxyMeshLayer.tsx): zero -0.075 pinch
        const stickState: SupportState = {
            ...createEmptySupportCollections(),
            sticks: { [stick.id]: stick },
            selectedId: null,
            hoveredId: null,
            selectedCategory: null,
            hoveredCategory: 'none',
            interactionWarning: null,
        } as SupportState;
        const proxyByModel = collectProxyPrimitives(stickState, {
            includeDetailedPrimitives: true,
            interiorSupportIdSet: null,
        });
        const modelProxy = proxyByModel.get(MODEL_ID);
        assert.ok(modelProxy && modelProxy.joints.length === 2, 'expected 2 stick proxy joints');
        for (const pj of modelProxy.joints) {
            assert.equal(pj.diameter, 0.80, `stick proxy joint must be 0.80 (no -0.075 pinch), got ${pj.diameter}`);
        }

        // 3. STL Export (getExportJointDiameter + buildSupportExportGroup)
        const exportFlushDia = SupportGeometryGenerator.getExportJointDiameter(0.80, 0.80, true);
        assert.equal(exportFlushDia, 0.80, 'getExportJointDiameter flush stick must equal 0.80');
        assert.equal(SupportGeometryGenerator.getExportJointDiameter(0.90, 0.80, true), 0.80, 'legacy stick export joint caps flush to 0.80');
        assert.equal(SupportGeometryGenerator.getExportJointDiameter(1.2), 1.125, '1-arg backward compat intact');
        assert.ok(SupportGeometryGenerator.getExportJointDiameter(0.35, 0.35) >= 0.35 * 1.02 - 1e-6, 'twig H3 1.02x intact');

        // 4a. Raster slicer joint diameter helper: flush for Stick, 1.02x for Twig
        assert.equal(resolveRasterJointDiameter(0.80, 0.80, true), 0.80);
        assert.equal(resolveRasterJointDiameter(0.90, 0.80, true), 0.80);
        assert.ok(resolveRasterJointDiameter(0.35, 0.35) >= 0.35 * 1.02 - 1e-6);

        // 6. Edit State (updateSegmentDiametersAndJoints): flush for Stick, +0.10mm H5 for Trunk/Branch
        const editedStickSegs = updateSegmentDiametersAndJoints(stick.segments, 0.95, undefined, undefined, { flushJoints: true });
        assert.equal(editedStickSegs[0].diameter, 0.95);
        assert.equal(editedStickSegs[0].bottomJoint?.diameter, 0.95);
        assert.equal(editedStickSegs[0].topJoint?.diameter, 0.95);
        const editedTrunkSegs = updateSegmentDiametersAndJoints(stick.segments, 0.95);
        assert.ok(Math.abs((editedTrunkSegs[0].topJoint?.diameter ?? 0) - 1.05) < 1e-6, 'non-stick keeps +0.10mm H5 joint');

        const exportGroup = buildSupportExportGroup('stick', stick, {
            supportState: stickState,
            modelIdOf: () => MODEL_ID,
        });
        assert.ok(exportGroup, 'stick export group built');
        const jointPositions = [seg.bottomJoint.pos, seg.topJoint.pos];
        let matchedStickExportJoints = 0;
        exportGroup.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (!mesh.isMesh || mesh.geometry?.type !== 'SphereGeometry') return;
            const wp = new THREE.Vector3();
            mesh.getWorldPosition(wp);
            const nearJoint = jointPositions.some((jp) => Math.hypot(wp.x - jp.x, wp.y - jp.y, wp.z - jp.z) < 1e-3);
            if (!nearJoint) return;
            const params = (mesh.geometry as THREE.SphereGeometry).parameters;
            matchedStickExportJoints += 1;
            assert.ok(
                Math.abs(params.radius * 2 - 0.80) < 1e-6,
                `exported stick joint sphere diameter must be flush 0.80, got ${params.radius * 2}`,
            );
        });
        assert.equal(matchedStickExportJoints, 2, 'expected 2 stick socket joint spheres in STL export');

        // 4. Raster Slicer triangles at joint z-planes: flush 0.80 (no 1.02x overshoot to 0.816 and no -0.075 pinch to 0.725)
        const savedSupport = getSnapshot();
        const savedRaft = getRaftStateSnapshot();
        try {
            setSnapshot(stickState);
            seedRaftStateSnapshot({
                global: { ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' },
                perModel: {},
            });
            const tris = buildSupportAndRaftWorldTriangles(new Set([MODEL_ID]));
            assert.ok(tris.length > 0, 'slicer emitted stick triangles');
            for (const jp of jointPositions) {
                let maxRadialAtJoint = 0;
                for (const tri of tris) {
                    for (const [x, y, z] of [
                        [tri.ax, tri.ay, tri.az],
                        [tri.bx, tri.by, tri.bz],
                        [tri.cx, tri.cy, tri.cz],
                    ]) {
                        if (Math.abs(z - jp.z) < 0.03) {
                            const r = Math.hypot(x - jp.x, y - jp.y);
                            if (r > maxRadialAtJoint) maxRadialAtJoint = r;
                        }
                    }
                }
                const slicedDia = maxRadialAtJoint * 2;
                assert.ok(
                    slicedDia <= 0.80 + 1e-3 && slicedDia >= 0.80 - 0.01,
                    `sliced stick joint diameter at z=${jp.z.toFixed(2)} must be flush ~0.80, got ${slicedDia.toFixed(4)}`,
                );
            }
        } finally {
            setSnapshot(savedSupport);
            seedRaftStateSnapshot(savedRaft);
        }

        // 5. Resin Volume: Stick joints contribute spheres of diameter 0.80 (not 0.80 - 0.075 = 0.725)
        const bareStickWithLegacyJoint: Stick = {
            ...stick,
            segments: [{
                ...seg,
                bottomJoint: { ...seg.bottomJoint, diameter: 0.90 },
                topJoint: { ...seg.topJoint, diameter: 0.90 },
            }],
        };
        const resinFlush = computeSupportAndRaftResinMl({
            supportState: stickState,
            raftSettings: { ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' },
            visibleModelIds: new Set([MODEL_ID]),
            plateModels: [],
        });
        const resinLegacy = computeSupportAndRaftResinMl({
            supportState: {
                ...createEmptySupportCollections(),
                sticks: { [bareStickWithLegacyJoint.id]: bareStickWithLegacyJoint },
            },
            raftSettings: { ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' },
            visibleModelIds: new Set([MODEL_ID]),
            plateModels: [],
        });
        assert.ok(
            Math.abs(resinFlush - resinLegacy) < 1e-9,
            `stick resin volume must size joints flush at segment.diameter=0.80 regardless of legacy joint.diameter=0.90 (${resinFlush} vs ${resinLegacy})`,
        );
    } finally {
        setSettings(createDefaultSettings());
    }
});
