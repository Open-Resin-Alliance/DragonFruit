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
import { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';
import { decideGridPlacement } from '../PlacementLogic/Grid/gridPlacement';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import { createDefaultSettings } from '../Settings/types';
import { setSettings } from '../Settings/state';
import { computeRegionCoverage } from '../autoSupport/coverage';
import { computeLoadBudget } from '../autoSupport/loadBudget';
import { computeMinimaReinforcementPoints } from '../autoSupport/minimaReinforcement';
import {
    OverhangBackingIndex,
    findOverhangBackingPoint,
    isLowZNoiseMicroTextureIsland,
} from '../autoSupport/candidateGeneration';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { annotateFilterFlags } from '@/volumeAnalysis/Islands/filtering';
import {
    annotateAndCountSupports,
    buildIslandContactGrid,
} from '@/volumeAnalysis/Islands/contactGrid';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';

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

// ============================================================================
// M3: SDFCache Mirror/Anisotropy (S-C2) & Interior Bound Poisoning (S-D1)
// ============================================================================

test('M3 S-C2: SDFCache produces accurate world-space distanceAt, exactSignedDistanceAt (finite maxDistance), and distanceAndGradientAt under mirror and anisotropic scale', () => {
    const scales: Array<[number, number, number]> = [
        [1, 1, 1],
        [-1, 1, 1],
        [-2, 1, 1],
        [2, 1, 1],
    ];

    for (const [sx, sy, sz] of scales) {
        const geom = new THREE.BoxGeometry(10, 10, 10);
        accelerateGeometry(geom);
        const mesh = new THREE.Mesh(geom);
        mesh.scale.set(sx, sy, sz);
        mesh.updateMatrixWorld(true);
        const sdf = new SDFCache(mesh, { cellSize: 0.5 });

        const halfX = 5 * Math.abs(sx);
        const halfY = 5 * Math.abs(sy);

        // 1.0 mm outside +X face
        const dAtX = sdf.distanceAt(halfX + 1.0, 0, 0);
        assert.ok(
            Math.abs(dAtX - 1.0) < 0.05,
            `scale (${sx},${sy},${sz}) distanceAt(+X+1) expected ≈ 1.0, got ${dAtX}`,
        );
        const exactX = sdf.exactSignedDistanceAt(halfX + 1.0, 0, 0, 1.5);
        assert.ok(
            Math.abs(exactX - 1.0) < 1e-4,
            `scale (${sx},${sy},${sz}) exactSignedDistanceAt(+X+1, 1.5) expected 1.0, got ${exactX}`,
        );
        const gradX = sdf.distanceAndGradientAt(halfX + 1.0, 0, 0);
        assert.ok(
            Math.abs(gradX.distance - 1.0) < 0.05 && gradX.gradient.x > 0.9,
            `scale (${sx},${sy},${sz}) distanceAndGradientAt(+X+1) expected d≈1, gx>0.9, got d=${gradX.distance}, gx=${gradX.gradient.x}`,
        );

        // 1.0 mm outside +Y face
        const exactY = sdf.exactSignedDistanceAt(0, halfY + 1.0, 0, 1.5);
        assert.ok(
            Math.abs(exactY - 1.0) < 1e-4,
            `scale (${sx},${sy},${sz}) exactSignedDistanceAt(+Y+1, 1.5) expected 1.0, got ${exactY}`,
        );

        // 1.0 mm inside +X face
        const insideX = sdf.exactSignedDistanceAt(halfX - 1.0, 0, 0, 1.5);
        assert.ok(
            Math.abs(insideX - (-1.0)) < 1e-4,
            `scale (${sx},${sy},${sz}) exactSignedDistanceAt(+X-1, 1.5) expected -1.0, got ${insideX}`,
        );
    }
});

test('M3 S-D1a: boundedDistanceAt on deep interior cell (-3.0mm) does not poison distanceAtTrilinear or distanceAndGradientAt', () => {
    const geom = new THREE.BoxGeometry(20, 20, 20, 16, 16, 16);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const sdf = new SDFCache(mesh, { cellSize: 0.5 });

    // Point (0, 0, -7) is 3.0mm inside the -Z face (at z = -10).
    // boundedDistanceAt misses the 2.0mm bound and writes MARCH_DISTANCE_BOUND_MM (+2.0) into cell cache.
    const bounded = sdf.boundedDistanceAt(0, 0, -7, 2.0);
    assert.ok(bounded >= 1.99, `expected bounded miss cap (~2.0), got ${bounded}`);

    // Subsequent trilinear & gradient queries must NOT return poisoned +2.0 value.
    const triDist = sdf.distanceAtTrilinear(0, 0, -7);
    assert.ok(
        Math.abs(triDist - (-3.0)) < 0.05,
        `distanceAtTrilinear must ignore MARCH_DISTANCE_BOUND_MM cap and return ≈ -3.0, got ${triDist}`,
    );

    const grad = sdf.distanceAndGradientAt(0, 0, -7);
    assert.ok(
        Math.abs(grad.distance - (-3.0)) < 0.05,
        `distanceAndGradientAt must ignore bounded cap and return ≈ -3.0, got ${grad.distance}`,
    );

    // Also verify MARCH_DISTANCE_BOUND_MM (8.0mm) cap stored on a deep cell (-10.0mm at center)
    // does not poison distanceAtTrilinear or distanceAndGradientAt.
    const boundedMarch = sdf.boundedDistanceAt(0, 0, 0, 8.0);
    assert.ok(boundedMarch >= 7.99, `expected MARCH_DISTANCE_BOUND_MM cap (~8.0), got ${boundedMarch}`);
    const centerTri = sdf.distanceAtTrilinear(0, 0, 0);
    assert.ok(
        Math.abs(centerTri - (-10.0)) < 0.05,
        `distanceAtTrilinear at center must ignore MARCH_DISTANCE_BOUND_MM cap and return ≈ -10.0, got ${centerTri}`,
    );
});

test('M3 S-D1b: _marchSample / segmentBlocked detects buried interior point at z=-0.24 under z=-0.02 surface', () => {
    // Solid subdivided box with top planar face at z = -0.02 (z in [-10.02, -0.02]).
    const geom = new THREE.BoxGeometry(20, 20, 10, 16, 16, 8);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, -5.02);
    mesh.updateMatrixWorld(true);
    const sdf = new SDFCache(mesh, { cellSize: 0.5 });

    // Buried point p = (0.24, 0.24, -0.24) is at d = -0.22 mm inside the solid.
    // Nearest cell c = (0, 0, 0) has base = +0.02, gap = 0.4157, clearance = 0.15.
    const blocked = sdf.segmentBlocked(0.24, 0.24, -0.24, 0.24, 0.24, -0.24, 0.15);
    assert.equal(
        blocked,
        true,
        'point 0.22mm inside solid must be detected as BLOCKED by _marchSample / segmentBlocked',
    );
});

// ============================================================================
// M4: Bottom-Up Z Causality in Coverage, LoadBudget & Filtering (S-B1, S-B3, S-B4)
// ============================================================================

test('M4 S-B1: on a continuous 30 deg sloped overhang, a tip at tipZ = vz + 0.80mm does NOT mark lower voxel vz covered', () => {
    const lowerZ = 10.0;
    const region: DetectedIsland = {
        id: 'slope-30',
        source: 'overhang',
        baseZ: lowerZ,
        maxZ: lowerZ + 1.0,
        contact: new THREE.Vector3(0, 0, lowerZ),
        areaMm2: 4.0,
        overhangAngleDeg: 30,
        contactVoxels: {
            xy: new Float32Array([0, 0]),
            z: new Float32Array([lowerZ]),
            count: 1,
        },
        supported: false,
        grounded: false,
    };

    // Tip 0.80mm above the lower voxel cannot causally support it during bottom-up printing.
    const covFutureTip = computeRegionCoverage(region, [{ x: 0, y: 0, z: lowerZ + 0.80 }], 1.5);
    assert.equal(
        covFutureTip,
        0,
        `tip at vz + 0.80mm must NOT cover lower voxel on 30° overhang (got ${covFutureTip})`,
    );

    // Tip within causal tolerance (+0.25mm <= 0.30mm) DOES cover it.
    const covCausalTip = computeRegionCoverage(region, [{ x: 0, y: 0, z: lowerZ + 0.25 }], 1.5);
    assert.equal(
        covCausalTip,
        1,
        `tip at vz + 0.25mm must cover lower voxel on 30° overhang (got ${covCausalTip})`,
    );

    // On a shallow region (<= 15°), threshold is tighter (0.20mm): +0.25mm must NOT cover.
    const shallowRegion: DetectedIsland = { ...region, id: 'shallow-10', overhangAngleDeg: 10 };
    const covShallowFuture = computeRegionCoverage(shallowRegion, [{ x: 0, y: 0, z: lowerZ + 0.25 }], 1.5);
    assert.equal(
        covShallowFuture,
        0,
        `tip at vz + 0.25mm must NOT cover lower voxel on shallow (10°) overhang (got ${covShallowFuture})`,
    );
});

test('M4 S-B3: loadBudget does NOT credit a future tip at z=40mm to an island at baseZ=5mm', () => {
    const island: DetectedIsland = {
        id: 'lower-island',
        source: 'overhang',
        baseZ: 5.0,
        maxZ: 5.5,
        contact: new THREE.Vector3(0, 0, 5.0),
        areaMm2: 10.0,
        contactVoxels: {
            xy: new Float32Array([0, 0, 0.25, 0, 0, 0.25, 0.25, 0.25]),
            z: new Float32Array([5.0, 5.0, 5.0, 5.0]),
            count: 4,
        },
        supported: false,
        grounded: false,
    };

    const reportFuture = computeLoadBudget({
        islands: [island],
        contacts: [{ tip: { x: 0, y: 0, z: 40.0 }, preset: 'structure' }],
        areaPerSupportMm2: 10.0,
        toppleCoverageNeeded: false,
    });
    assert.equal(
        reportFuture.rows[0].capacityMm2,
        0,
        `future tip at z=40mm must NOT credit island at baseZ=5mm (got capacity ${reportFuture.rows[0].capacityMm2})`,
    );

    const reportCausal = computeLoadBudget({
        islands: [island],
        contacts: [{ tip: { x: 0, y: 0, z: 5.2 }, preset: 'structure' }],
        areaPerSupportMm2: 10.0,
        toppleCoverageNeeded: false,
    });
    assert.ok(
        reportCausal.rows[0].capacityMm2 > 0,
        'causal tip within [baseZ - 0.50, maxZ + 0.35] must credit island capacity',
    );
});

test('M4 S-B4: filtering and contactGrid reject tips strictly above causal tolerance (+min(0.20, layerHeight)) while accepting tips in [-zTolerance, +min(0.20, layerHeight)]', () => {
    const layerHeightMm = 0.25; // zTolerance = 0.50, overhang cap = +0.20, discrete apex cap = +0.36
    const makeIsland = (source: DetectedIsland['source'] = 'overhang'): DetectedIsland => ({
        id: 'apex-1',
        source,
        baseZ: 10.0,
        contact: new THREE.Vector3(0, 0, 10.0),
        areaMm2: 1.0,
        contactVoxels: {
            xy: new Float32Array([0, 0]),
            z: new Float32Array([10.0]),
            count: 1,
        },
        supported: false,
        grounded: false,
    });

    // Overhang tip at z = 10.35 (+0.35 > +0.20) must NOT mark lower island supported.
    const aboveTips = [{ pos: new THREE.Vector3(0, 0, 10.35), diameterMm: 0.4 }];
    const filteredAbove = annotateFilterFlags([makeIsland('overhang')], {
        supportTips: aboveTips,
        plateZ: 0,
        layerHeightMm,
    });
    assert.equal(
        filteredAbove[0].supported,
        false,
        'filtering.ts: tip +0.35mm above overhang must NOT mark lower island supported',
    );

    const gridIslandAbove = [makeIsland('overhang')];
    const gridAbove = buildIslandContactGrid(gridIslandAbove);
    const countedAbove = annotateAndCountSupports(gridIslandAbove, gridAbove, aboveTips, 0, 5.0, layerHeightMm);
    assert.equal(
        countedAbove[0].supported,
        false,
        'contactGrid.ts: tip +0.35mm above overhang must NOT mark lower island supported',
    );
    assert.equal(countedAbove[0].supportCount, 0);

    // Discrete apex uses discreteMaxDz = 0.36: +0.40mm (> 0.36) is rejected while +0.35mm is accepted.
    const aboveDiscreteTips = [{ pos: new THREE.Vector3(0, 0, 10.40), diameterMm: 0.4 }];
    assert.equal(
        annotateFilterFlags([makeIsland('voxel')], { supportTips: aboveDiscreteTips, plateZ: 0, layerHeightMm })[0].supported,
        false,
        'filtering.ts: tip +0.40mm above discrete apex must NOT mark lower island supported',
    );

    // Tip below apex within [-zTolerance, 0] (dz = -0.35) DOES mark supported.
    const belowTips = [{ pos: new THREE.Vector3(0, 0, 9.65), diameterMm: 0.4 }];
    const filteredBelow = annotateFilterFlags([makeIsland()], {
        supportTips: belowTips,
        plateZ: 0,
        layerHeightMm,
    });
    assert.equal(filteredBelow[0].supported, true, 'filtering.ts: tip -0.35mm below apex must mark supported');

    const gridIslandBelow = [makeIsland()];
    const gridBelow = buildIslandContactGrid(gridIslandBelow);
    const countedBelow = annotateAndCountSupports(gridIslandBelow, gridBelow, belowTips, 0, 5.0, layerHeightMm);
    assert.equal(countedBelow[0].supported, true, 'contactGrid.ts: tip -0.35mm below apex must mark supported');
    assert.equal(countedBelow[0].supportCount, 1);

    // Tip slightly above within +min(0.20, layerHeight) (dz = +0.15) DOES mark supported.
    const nearAboveTips = [{ pos: new THREE.Vector3(0, 0, 10.15), diameterMm: 0.4 }];
    const filteredNear = annotateFilterFlags([makeIsland()], {
        supportTips: nearAboveTips,
        plateZ: 0,
        layerHeightMm,
    });
    assert.equal(filteredNear[0].supported, true, 'filtering.ts: tip +0.15mm above apex must mark supported');

    const gridIslandNear = [makeIsland()];
    const gridNear = buildIslandContactGrid(gridIslandNear);
    const countedNear = annotateAndCountSupports(gridIslandNear, gridNear, nearAboveTips, 0, 5.0, layerHeightMm);
    assert.equal(countedNear[0].supported, true, 'contactGrid.ts: tip +0.15mm above apex must mark supported');
    assert.equal(countedNear[0].supportCount, 1);
});

// ============================================================================
// M5: Downward Ring Raycasts & Wall-Backing Causality (S-D2, K8)
// ============================================================================

test('M5 S-D2: minimaReinforcement rejects +Z top-rim hits and accepts downward (-Z) hits', () => {
    const settings = createDefaultAutoSupportSettings();
    const minimaIsland: DetectedIsland = {
        id: 'min-1',
        source: 'minima',
        class: 'minimaOnly',
        baseZ: 10.0,
        contact: new THREE.Vector3(0, 0, 10.0),
        areaMm2: 0.2,
        supported: false,
        grounded: false,
    };

    // Single-sided plane at z = 10.30 facing +Z (top-rim surface, wn.z = +1).
    // Even with DOUBLE_SIDED_SURFACE_MATERIAL override, world normal is +Z and must be rejected.
    const topRimGeom = new THREE.PlaneGeometry(10, 10);
    accelerateGeometry(topRimGeom);
    const topRimMesh = new THREE.Mesh(topRimGeom);
    topRimMesh.position.set(0, 0, 10.30);
    topRimMesh.updateMatrixWorld(true);

    const topPts = computeMinimaReinforcementPoints([minimaIsland], topRimMesh, settings);
    assert.equal(
        topPts.length,
        0,
        `+Z top-rim surface must NOT spawn reinforcement points (got ${topPts.length})`,
    );

    // Downward-facing plane at z = 10.30 (rotated 180 deg around X -> wn.z = -1) MUST spawn ring points.
    const downGeom = new THREE.PlaneGeometry(10, 10);
    accelerateGeometry(downGeom);
    const downMesh = new THREE.Mesh(downGeom);
    downMesh.rotation.x = Math.PI;
    downMesh.position.set(0, 0, 10.30);
    downMesh.updateMatrixWorld(true);

    const downPts = computeMinimaReinforcementPoints([minimaIsland], downMesh, settings);
    assert.ok(
        downPts.length > 0,
        `downward-facing (-Z) surface at +0.30mm rise must spawn reinforcement points (got ${downPts.length})`,
    );
});

test('M5 K8: vertical walls (n.z ≈ 0) do not veto micro-texture pruning, and findOverhangBackingPoint enforces vz <= pt.z + 0.35', () => {
    // 1. Vertical wall near micro-texture point on flat underside of a solid box.
    // Box: x in [0, 10], y in [-5, 5], z in [10, 14]. Bottom face is z = 10 (n.z = -1).
    // Vertical wall at x = 0 has n.z = 0 and lies 0.15mm from pt = (0.15, 0, 10.0).
    const boxGeom = new THREE.BoxGeometry(10, 10, 4);
    accelerateGeometry(boxGeom);
    const boxMesh = new THREE.Mesh(boxGeom);
    boxMesh.position.set(5, 0, 12);
    boxMesh.updateMatrixWorld(true);

    const overhangIsland: DetectedIsland = {
        id: 'oh-flat',
        source: 'overhang',
        baseZ: 10.0,
        maxZ: 10.0,
        contact: new THREE.Vector3(0.15, 0, 10.0),
        areaMm2: 100,
        contactVoxels: {
            xy: new Float32Array([0.15, 0, 0.4, 0, 0.65, 0]),
            z: new Float32Array([10.0, 10.0, 10.0]),
            count: 3,
        },
        supported: false,
        grounded: false,
    };
    const microIsland: DetectedIsland = {
        id: 'micro-edge',
        source: 'minima',
        baseZ: 10.0,
        contact: new THREE.Vector3(0.15, 0, 10.0),
        prominenceMm: 0.04,
        coveredByOverhangId: 'oh-flat',
        supported: false,
        grounded: false,
    };

    const backingIndex = new OverhangBackingIndex([overhangIsland]);
    const isNoise = isLowZNoiseMicroTextureIsland(microIsland, [overhangIsland], boxMesh, backingIndex);
    assert.equal(
        isNoise,
        true,
        'K8: vertical wall (n.z ≈ 0) within 0.30mm must NOT veto micro-texture pruning',
    );

    // 2. OverhangBackingIndex & findOverhangBackingPoint Z causality: vz <= pt.z + 0.35 && pt.z - vz <= maxDz.
    const highOverhang: DetectedIsland = {
        id: 'oh-high',
        source: 'overhang',
        baseZ: 10.8,
        maxZ: 10.8,
        contact: new THREE.Vector3(0, 0, 10.8),
        areaMm2: 4,
        contactVoxels: {
            xy: new Float32Array([0, 0]),
            z: new Float32Array([10.8]),
            count: 1,
        },
        supported: false,
        grounded: false,
    };
    const highIdx = new OverhangBackingIndex([highOverhang]);
    const pt = { x: 0, y: 0, z: 10.0 };
    assert.equal(
        highIdx.findBackingPoint(pt, 'oh-high', 1.0, 1.5),
        null,
        'K8: OverhangBackingIndex must reject backing voxel at vz = pt.z + 0.80 (> pt.z + 0.35)',
    );
    assert.equal(
        findOverhangBackingPoint(pt, highOverhang, 1.0, 1.5),
        null,
        'K8: findOverhangBackingPoint fallback must reject backing voxel at vz = pt.z + 0.80 (> pt.z + 0.35)',
    );

    // Backing voxel at vz = pt.z - 0.80 (within maxDz = 1.5 and <= pt.z + 0.35) MUST be accepted.
    const lowOverhang: DetectedIsland = {
        ...highOverhang,
        id: 'oh-low',
        baseZ: 9.2,
        maxZ: 9.2,
        contact: new THREE.Vector3(0, 0, 9.2),
        contactVoxels: {
            xy: new Float32Array([0, 0]),
            z: new Float32Array([9.2]),
            count: 1,
        },
    };
    const lowIdx = new OverhangBackingIndex([lowOverhang]);
    assert.ok(
        lowIdx.findBackingPoint(pt, 'oh-low', 1.0, 1.5) !== null,
        'K8: OverhangBackingIndex must accept causal backing voxel below pt.z within maxDz',
    );
    assert.ok(
        findOverhangBackingPoint(pt, lowOverhang, 1.0, 1.5) !== null,
        'K8: findOverhangBackingPoint fallback must accept causal backing voxel below pt.z within maxDz',
    );
});
