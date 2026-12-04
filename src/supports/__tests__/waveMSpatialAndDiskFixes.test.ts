import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH, accelerateGeometry } from '@/utils/bvh';
import {
    measurePoseStability,
    plateContactsFromStability,
    posedPositions,
} from '../autoSupport/poseStability';
import { computeStabilizationAnchors } from '../autoSupport/stabilization';
import {
    buildSupportGraph,
    solveSupportFrameStress,
} from '../autoSupport/supportGraphStress';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import type { SupportState } from '../types';
import { probeAngledShortBridge } from '../PlacementLogic/shortBridgeProbe';
import { findClosestMeshToPoint } from '../PlacementLogic/PlacementUtils';
import { checkShaftCollision } from '../PlacementLogic/CollisionUtils';
import { extractSphericalCapDescriptor } from '../PlacementLogic/PlacementNormalSynthesis';
import { recomputeContactConeForMovedDisk } from '../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { decideGridPlacement } from '../PlacementLogic/Grid/gridPlacement';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import { createDefaultSettings } from '../Settings/types';
import { setSettings } from '../Settings/state';

initializeBVH();

type RepresentativeLayerProfile = NonNullable<Parameters<typeof solveSupportFrameStress>[1]>;

function makeBoxMesh(
    width: number,
    depth: number,
    height: number,
    zMin: number,
): THREE.Mesh {
    const geom = new THREE.BoxGeometry(width, depth, height);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, zMin + height / 2);
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeSimpleSupportGraph(tipZ: number) {
    const snapshot: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            r1: {
                id: 'r1',
                modelId: 'm',
                transform: { pos: { x: 0, y: 0, z: 0 } },
                diameter: 2.0,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never,
        },
        trunks: {
            t1: {
                id: 't1',
                modelId: 'm',
                rootId: 'r1',
                segments: [
                    {
                        id: 's1',
                        diameter: 1.0,
                        bottomJoint: { id: 'j0', pos: { x: 0, y: 0, z: 1.0 }, diameter: 1.0 },
                        topJoint: { id: 'j1', pos: { x: 0, y: 0, z: tipZ - 0.5 }, diameter: 1.0 },
                    },
                ],
                contactCone: {
                    id: 'c1',
                    pos: { x: 0, y: 0, z: tipZ },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: {
                        type: 'disk' as const,
                        contactDiameterMm: 0.28,
                        bodyDiameterMm: 1.0,
                        lengthMm: 2.5,
                        penetrationMm: 0,
                    },
                },
            } as never,
        },
    };
    return buildSupportGraph(snapshot, 'm');
}

test('M1 S-A2: Auto-Lifted model (zMin = 5mm > plateZ = 0) yields plateContacts === undefined for both hasRaft false and true, routing 100% peel force into support frame', () => {
    const liftedMesh = makeBoxMesh(20, 20, 10, 5.0);
    const worldPos = posedPositions(liftedMesh);
    const index = liftedMesh.geometry.getIndex()?.array as ArrayLike<number> | undefined;

    for (const hasRaft of [false, true]) {
        const stability = measurePoseStability(worldPos, index, 0, 0, undefined, hasRaft);
        assert.ok(stability.plateZMm >= 4.99, `expected plateZMm ≈ 5, got ${stability.plateZMm}`);
        const plateContacts = plateContactsFromStability(stability);
        assert.equal(
            plateContacts,
            undefined,
            `lifted model (hasRaft=${hasRaft}) must not produce direct plateContacts`,
        );

        const graph = makeSimpleSupportGraph(5.0);
        const profile: RepresentativeLayerProfile = {
            layers: [
                { zMm: 5.0, areaMm2: 400, areaJumpRatio: 1.0, clusterSpanCount: 1 },
                { zMm: 10.0, areaMm2: 400, areaJumpRatio: 1.0, clusterSpanCount: 1 },
            ],
            peakAreaMm2: 400,
            sampledPlaneCount: 2,
        };
        const withGatedContacts = solveSupportFrameStress(graph, profile, {
            areaPerSupportMm2: 10,
            plateContacts,
        });
        const baselineNoPlate = solveSupportFrameStress(graph, profile, {
            areaPerSupportMm2: 10,
            plateContacts: undefined,
        });
        assert.ok(
            withGatedContacts.maxTipUtilizationPct > 0,
            `lifted model (hasRaft=${hasRaft}) must load support frame`,
        );
        assert.equal(
            withGatedContacts.maxTipUtilizationPct,
            baselineNoPlate.maxTipUtilizationPct,
            `lifted model (hasRaft=${hasRaft}) must route 100% of peel force into support frame`,
        );
    }

    // Grounded model at zMin = 0 still produces valid plateContacts
    const groundedMesh = makeBoxMesh(20, 20, 10, 0.0);
    const groundedPos = posedPositions(groundedMesh);
    const groundedIndex = groundedMesh.geometry.getIndex()?.array as ArrayLike<number> | undefined;
    const groundedStability = measurePoseStability(groundedPos, groundedIndex, 0, 0, undefined, false);
    const groundedContacts = plateContactsFromStability(groundedStability);
    assert.ok(groundedContacts && groundedContacts.length >= 3, 'grounded model keeps plateContacts');
});

test('M1 S-A3: computeStabilizationAnchors does not declare lifted bottom direct plate bearing unless assumeDroppedToPlate is true', () => {
    const liftedFlatBox = makeBoxMesh(20, 20, 10, 5.0);
    const liftedAnchors = computeStabilizationAnchors(liftedFlatBox);
    assert.ok(
        liftedAnchors.length > 0,
        'lifted flat box (zMin = 5mm) must not be declared stable on direct plate bearing',
    );

    const droppedAnchors = computeStabilizationAnchors(liftedFlatBox, {
        assumeDroppedToPlate: true,
    });
    assert.deepEqual(
        droppedAnchors,
        [],
        'lifted flat box with assumeDroppedToPlate: true is stable on its flat base',
    );
});

test('M1 S-C4b: stabilization.ts welds vertices in world space after matrixWorld scaling', () => {
    // Corner-down 20mm box authored at 1e-6 local scale and scaled by 1e6 in world space.
    // In local space all vertices sit within ±1e-5, so local-space rounding at 1e4 collapses
    // the entire mesh to a single vertex (0 edges -> 0 anchors). World-space welding preserves it.
    const scale = 1e6;
    const geom = new THREE.BoxGeometry(20 / scale, 20 / scale, 20 / scale);
    const mesh = new THREE.Mesh(geom);
    const axis = new THREE.Vector3(1, -1, 0).normalize();
    mesh.quaternion.setFromAxisAngle(axis, Math.acos(1 / Math.sqrt(3)));
    mesh.scale.set(scale, scale, scale);
    mesh.updateMatrixWorld(true);

    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(
        anchors.length >= 6,
        `world-space welding must preserve corner-down box edges under large matrixWorld scale (got ${anchors.length} anchors)`,
    );
});

// ============================================================================
// M2: Spatial Mirror/World-Frame Fixes (S-C1, S-C3, S-C4a, K9) + Disk Fixes #1, #2a, #6
// ============================================================================

test('M2 S-C1: shortBridgeProbe outward normal is NOT double-negated on mirrored mesh scale (-1, 1, 1)', () => {
    // Lower solid floor box at z in [4, 6], upper probe starting at (0, 0, 10) pointing downward.
    const geom = new THREE.BoxGeometry(20, 20, 2);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, 5);
    mesh.scale.set(-1, 1, 1);
    mesh.updateMatrixWorld(true);

    const landing = probeAngledShortBridge({
        mesh,
        aPos: { x: 0, y: 0, z: 10 },
        aNormal: { x: 0, y: 0, z: -1 },
        twigRadiusMm: 0.3,
        requireInteriorBacking: false,
    });
    assert.ok(landing !== null, 'mirrored mesh must find downward floor landing (not rejected by double-negation)');
    assert.ok(landing.bNormal.z > 0.9, `expected upward outward normal (+Z), got (${landing.bNormal.x}, ${landing.bNormal.y}, ${landing.bNormal.z})`);
});

test('M2 S-C3: findClosestMeshToPoint compares world-scaled distances for BVH meshes', () => {
    // Mesh A: unit box scaled 10x at x = 0 -> covers x in [-5, 5]. Query at x = 7 is 2mm away in world (0.2 in local!).
    const geomA = new THREE.BoxGeometry(1, 1, 1);
    accelerateGeometry(geomA);
    const meshA = new THREE.Mesh(geomA);
    meshA.name = 'scaled-far';
    meshA.scale.set(10, 10, 10);
    meshA.updateMatrixWorld(true);

    // Mesh B: 1x1x1 box at x = 8.5 -> covers x in [8, 9]. Query at x = 7 is 1mm away in world (1.0 in local).
    const geomB = new THREE.BoxGeometry(1, 1, 1);
    accelerateGeometry(geomB);
    const meshB = new THREE.Mesh(geomB);
    meshB.name = 'unscaled-near';
    meshB.position.set(8.5, 0, 0);
    meshB.updateMatrixWorld(true);

    const closest = findClosestMeshToPoint({ x: 7, y: 0, z: 0 }, [meshA, meshB]);
    assert.equal(closest, meshB, 'must choose meshB (1mm world distance) over meshA (2mm world / 0.2 local)');
});

test('M2 S-C4a: checkShaftCollision returns world-transformed hit normal', () => {
    const geom = new THREE.BoxGeometry(10, 10, 2);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    // Rotate +90° around Y: local +Z face normal becomes world +X.
    mesh.rotation.y = Math.PI / 2;
    mesh.updateMatrixWorld(true);

    const res = checkShaftCollision(
        { x: 5, y: 0, z: 0 },
        { x: -5, y: 0, z: 0 },
        0.2,
        mesh,
    );
    assert.equal(res.hit, true);
    assert.ok(res.normal, 'hit must include normal');
    assert.ok(
        res.normal.x > 0.9 && Math.abs(res.normal.z) < 0.1,
        `expected world normal ≈ (1,0,0), got (${res.normal.x}, ${res.normal.y}, ${res.normal.z})`,
    );
});

test('M2 K9: extractSphericalCapDescriptor honors optional minCapRadiusMm (0.15) while default stays 0.45', () => {
    const geom = new THREE.BoxGeometry(20, 20, 4);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, 12);
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh);

    const defaultCap = extractSphericalCapDescriptor(
        mesh,
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 0, z: -1 },
        0.05,
    );
    assert.equal(defaultCap.capRadiusMm, 0.45, 'default floor must remain 0.45mm');

    const microCap = extractSphericalCapDescriptor(
        mesh,
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 0, z: -1 },
        0.05,
        0,
        undefined,
        { minCapRadiusMm: 0.15 },
    );
    assert.ok(
        Math.abs(microCap.capRadiusMm - 0.15) < 1e-12,
        `explicit minCapRadiusMm: 0.15 must be honored (got ${microCap.capRadiusMm})`,
    );
});

test('M2 Disk Fix #1: flat horizontal overhang slab resolves contact disk flush (~0.10-0.14mm) instead of 0.35mm self-hit', () => {
    // Horizontal slab: z in [10, 14]. Contact on flat bottom face at (0, 0, 10), normal (0, 0, -1).
    const geom = new THREE.BoxGeometry(30, 30, 4);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, 12);
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh);

    const cone = {
        id: 'disk-flat-1',
        pos: { x: 0, y: 0, z: 10 },
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        profile: {
            type: 'disk' as const,
            contactDiameterMm: 0.30,
            bodyDiameterMm: 1.0,
            lengthMm: 2.5,
            penetrationMm: 0.10,
            diskThicknessMm: 0.10,
            maxStandoffMm: 1.5,
            standoffAngleThreshold: Math.PI / 4,
        },
    };
    const updated = recomputeContactConeForMovedDisk(
        cone,
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 0, z: -1 },
        { x: 0, y: 0, z: 7.5 },
        mesh,
        { allowColdCollision: true, edgeSafeguards: false },
    );
    assert.equal(
        updated.diskLengthOverride,
        undefined,
        `flat overhang disk must resolve flush (diskLengthOverride === undefined), got ${updated.diskLengthOverride}`,
    );
});

test('M2 Disk Fix #6: diskThicknessCache includes socket length so long cavity-clipping socket does not poison shorter clear socket', () => {
    // Upper slab z in [10, 12] + lower obstacle z in [6.0, 6.8] directly underneath.
    // A long socket (dirLen = 4.0 -> z = 6.0) clips the lower obstacle and increases thickness;
    // a subsequent shorter socket (dirLen = 2.0 -> z = 8.0) along the exact same unit ray (0,0,-1) is clear.
    const upper = new THREE.BoxGeometry(20, 20, 2);
    upper.translate(0, 0, 11);
    const lower = new THREE.BoxGeometry(20, 20, 0.8);
    lower.translate(0, 0, 6.4);

    // Merge the two non-indexed boxes into one geometry.
    const uNonIdx = upper.toNonIndexed();
    const lNonIdx = lower.toNonIndexed();
    const uPos = uNonIdx.getAttribute('position').array as Float32Array;
    const lPos = lNonIdx.getAttribute('position').array as Float32Array;
    const merged = new Float32Array(uPos.length + lPos.length);
    merged.set(uPos, 0);
    merged.set(lPos, uPos.length);
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(merged, 3));
    geom.computeVertexNormals();
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh);

    const makeCone = (id: string) => ({
        id,
        pos: { x: 0, y: 0, z: 10 },
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        profile: {
            type: 'disk' as const,
            contactDiameterMm: 0.30,
            bodyDiameterMm: 1.0,
            lengthMm: 2.5,
            penetrationMm: 0.10,
            diskThicknessMm: 0.10,
            maxStandoffMm: 1.5,
            standoffAngleThreshold: Math.PI / 4,
        },
    });

    // 1. Long socket (dirLen = 4.0) reaches down to z = 6.0, colliding with the lower obstacle.
    const longRes = recomputeContactConeForMovedDisk(
        makeCone('long'),
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 0, z: -1 },
        { x: 0, y: 0, z: 6.0 },
        mesh,
        { allowColdCollision: true, edgeSafeguards: false },
    );
    // 2. Short socket (dirLen = 2.0) stops at z = 8.0, completely clear of the lower obstacle.
    const shortRes = recomputeContactConeForMovedDisk(
        makeCone('short'),
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 0, z: -1 },
        { x: 0, y: 0, z: 8.0 },
        mesh,
        { allowColdCollision: true, edgeSafeguards: false },
    );

    const longT = longRes.diskLengthOverride ?? 0;
    const shortT = shortRes.diskLengthOverride;
    assert.ok(longT > 0.25, `long colliding socket should extend diskLengthOverride (got ${longT})`);
    assert.equal(
        shortT,
        undefined,
        `short clear socket along same unit ray must not be poisoned by long socket (got ${shortT})`,
    );
});

test('M2 Disk Fix #2a: manual decideGridPlacement preserves edgeSafeguards=true while explicit overrides.tipContactDiameterMm disables it', () => {
    // Thin horizontal slab: thickness = 0.20 mm (z in [10.0, 10.2]).
    // With penetrationMm = 0.25, edgeSafeguards=true clamps penetrationMm <= 0.10 via thin-wall safeguard,
    // whereas edgeSafeguards=false (explicit overrides.tipContactDiameterMm) keeps penetrationMm = 0.25.
    const geom = new THREE.BoxGeometry(30, 30, 0.20);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, 10.10);
    mesh.updateMatrixWorld(true);

    const settings = createDefaultSettings();
    settings.grid.enabled = true;
    settings.grid.spacingMm = 5.0;
    settings.tip.penetrationMm = 0.25;
    settings.smoothContactNormals = true;
    setSettings(settings);

    // Existing host trunk on grid node (0, 0) reaching z = 9.0 so a new tip at (1.5, 0, 10.0) attaches as a Leaf.
    const hostSnapshot: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            r0: {
                id: 'r0',
                modelId: 'm',
                transform: { pos: { x: 0, y: 0, z: 0 } },
                diameter: 2.0,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never,
        },
        trunks: {
            t0: {
                id: 't0',
                modelId: 'm',
                rootId: 'r0',
                segments: [
                    {
                        id: 's0',
                        diameter: 1.0,
                        bottomJoint: { id: 'j0', pos: { x: 0, y: 0, z: 1.0 }, diameter: 1.0 },
                        topJoint: { id: 'j1', pos: { x: 0, y: 0, z: 8.5 }, diameter: 1.0 },
                    },
                ],
                contactCone: {
                    id: 'c0',
                    pos: { x: 0, y: 0, z: 10.0 },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: {
                        type: 'disk' as const,
                        contactDiameterMm: settings.tip.contactDiameterMm,
                        bodyDiameterMm: 1.0,
                        lengthMm: 2.0,
                        penetrationMm: 0.1,
                    },
                },
            } as never,
        },
    };

    const tipPos = { x: 1.5, y: 0, z: 10.0 };
    const tipNormal = { x: 0, y: 0, z: -1 };
    const candidate = buildTrunkData({
        tipPos,
        tipNormal,
        modelId: 'm',
        mesh,
        isPreview: false,
    });

    const manualDecision = decideGridPlacement({
        settings,
        snapshot: hostSnapshot,
        candidate,
        tipPos,
        tipNormal,
        modelId: 'm',
        mesh,
    });
    assert.equal(manualDecision.kind, 'place', 'manual grid decision must place hosted member');
    const manualMaxSafePen = (manualDecision.placed.entity as { contactCone?: { profile?: { maxSafePenetrationMm?: number } } })
        .contactCone?.profile?.maxSafePenetrationMm;
    assert.ok(
        typeof manualMaxSafePen === 'number' && manualMaxSafePen <= 0.12,
        `manual decideGridPlacement must preserve edgeSafeguards=true (maxSafePenetrationMm <= 0.12mm, got ${manualMaxSafePen})`,
    );

    const autoDecision = decideGridPlacement({
        settings,
        snapshot: hostSnapshot,
        candidate,
        tipPos,
        tipNormal,
        modelId: 'm',
        mesh,
        overrides: { tipContactDiameterMm: settings.tip.contactDiameterMm },
    });
    assert.equal(autoDecision.kind, 'place', 'auto grid decision must place hosted member');
    const autoMaxSafePen = (autoDecision.placed.entity as { contactCone?: { profile?: { maxSafePenetrationMm?: number } } })
        .contactCone?.profile?.maxSafePenetrationMm;
    assert.equal(
        autoMaxSafePen,
        undefined,
        `explicit overrides.tipContactDiameterMm must keep edgeSafeguards=false (maxSafePenetrationMm === undefined, got ${autoMaxSafePen})`,
    );
});
