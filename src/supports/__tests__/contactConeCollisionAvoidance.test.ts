import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { recomputeContactConeForMovedDisk } from '../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import type { ContactCone } from '../SupportPrimitives/ContactCone/types';
import type { Vec3 } from '../types';
import { getSocketPosition } from '../SupportPrimitives/ContactCone';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import { calculateDiskThickness } from '../SupportPrimitives/ContactDisk/contactDiskUtils';
import { calculateSafeOffset, isContactConeBlocked } from '../PlacementLogic/CollisionAvoidance';
import { clearSDFCacheForMesh, getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { initializeBVH, accelerateGeometry } from '../../utils/bvh';
import { calculateSmartPlacementV3 } from '../PlacementLogicV3/SmartPlacementV3';
import { setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';

function makeCone(): ContactCone {
    return {
        id: 'cone-1',
        pos: { x: 0, y: 0, z: 0 },
        normal: { x: 0, y: 0, z: 1 },
        surfaceNormal: { x: 1, y: 0, z: 0 },
        profile: {
            type: 'disk',
            contactDiameterMm: 0.4,
            bodyDiameterMm: 1.2,
            lengthMm: 3,
            penetrationMm: 0.05,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.1,
            standoffAngleThreshold: Math.PI / 4,
        },
    };
}

function makeBlockingMesh(): THREE.Mesh {
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.16, 2.5, 0.35),
        new THREE.MeshBasicMaterial(),
    );
    mesh.position.set(0.74, 0, 0.2);
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('recomputeContactConeForMovedDisk never reduces the resolved standoff when collision sampling is enabled', () => {
    const socketTarget = { x: 1.6, y: 0, z: 3 };
    const withoutAvoidance = recomputeContactConeForMovedDisk(
        makeCone(),
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        socketTarget,
    );
    const withAvoidance = recomputeContactConeForMovedDisk(
        makeCone(),
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        socketTarget,
        makeBlockingMesh(),
    );

    assert.equal(withoutAvoidance.diskLengthOverride, undefined);
    if (withoutAvoidance.profile.type !== 'disk' || withAvoidance.profile.type !== 'disk') {
        assert.fail('expected disk profiles');
    }
    const effectiveWithout = withoutAvoidance.diskLengthOverride
        ?? calculateDiskThickness(withoutAvoidance.surfaceNormal!, withoutAvoidance.normal, withoutAvoidance.profile);
    const effectiveWith = withAvoidance.diskLengthOverride
        ?? calculateDiskThickness(withAvoidance.surfaceNormal!, withAvoidance.normal, withAvoidance.profile);
    assert.ok(effectiveWith >= effectiveWithout);
});

test('recomputeContactConeForMovedDisk omits diskLengthOverride on uncollided 65-degree oblique cone and pins socket', () => {
    const angleRad = (65 * Math.PI) / 180;
    const targetSocket = {
        x: 3 * Math.cos(angleRad),
        y: 0,
        z: 3 * Math.sin(angleRad),
    };
    const recomputed = recomputeContactConeForMovedDisk(
        makeCone(),
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        targetSocket,
    );

    assert.equal(recomputed.diskLengthOverride, undefined);
    const finalSocket = getFinalSocketPosition(recomputed);
    const err = Math.hypot(
        finalSocket.x - targetSocket.x,
        finalSocket.y - targetSocket.y,
        finalSocket.z - targetSocket.z,
    );
    assert.ok(err < 1e-5, `expected socket error < 1e-5, got ${err}`);
});

test('recomputeContactConeForMovedDisk with allowColdCollision: false skips cold SDF build and does not poison diskThicknessCache', () => {
    initializeBVH();
    const geometry = new THREE.BoxGeometry(20, 20, 0.1);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.position.set(0, 0, 0.2);
    mesh.updateMatrixWorld(true);

    const cone: ContactCone = {
        id: 'cold-cache-cone',
        pos: { x: 0, y: 0, z: 0 },
        normal: { x: 0, y: 0, z: 1 },
        surfaceNormal: { x: 0, y: 0, z: 1 },
        profile: {
            type: 'disk',
            contactDiameterMm: 0.4,
            bodyDiameterMm: 1.2,
            lengthMm: 3,
            penetrationMm: 0.05,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.6,
            standoffAngleThreshold: Math.PI / 4,
        },
    };
    const contactPos = { x: 0, y: 0, z: 0 };
    const surfaceNormal = { x: 0, y: 0, z: 1 };
    const socketTarget = { x: 0, y: 0, z: 4 };

    try {
        assert.equal(hasWarmSDFCache(mesh), false);
        const coldResult = recomputeContactConeForMovedDisk(
            cone,
            contactPos,
            surfaceNormal,
            socketTarget,
            mesh,
            { allowColdCollision: false },
        );
        assert.equal(hasWarmSDFCache(mesh), false);
        assert.equal(coldResult.diskLengthOverride, undefined);
        if (coldResult.profile.type !== 'disk') {
            assert.fail('expected disk profile');
        }

        const uncollidedThickness = calculateDiskThickness(
            coldResult.surfaceNormal!,
            coldResult.normal,
            coldResult.profile,
        );
        const warmResult = recomputeContactConeForMovedDisk(
            cone,
            contactPos,
            surfaceNormal,
            socketTarget,
            mesh,
            { allowColdCollision: true },
        );
        assert.equal(hasWarmSDFCache(mesh), true);
        assert.ok(warmResult.diskLengthOverride !== undefined);
        assert.ok(warmResult.diskLengthOverride > uncollidedThickness);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('recomputeContactConeForMovedDisk keeps the least-penetrating standoff when collision persists through effectiveMaxStandoff', () => {
    initializeBVH();
    // A wide 0.1 mm plate 0.95-1.05 mm above the contact, under the socket:
    // every standoff up to maxStandoff (0.35 mm) still drives the cone through it.
    const geometry = new THREE.BoxGeometry(20, 20, 0.1);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.position.set(0, 0, 1.0);
    mesh.updateMatrixWorld(true);
    const clearGeometry = new THREE.BoxGeometry(2, 2, 2);
    accelerateGeometry(clearGeometry);
    const clearMesh = new THREE.Mesh(clearGeometry, new THREE.MeshBasicMaterial());
    clearMesh.position.set(10, 10, -5);
    clearMesh.updateMatrixWorld(true);

    const cone: ContactCone = {
        id: 'persistent-collision-cone',
        pos: { x: 0, y: 0, z: 0 },
        normal: { x: 0, y: 0, z: 1 },
        surfaceNormal: { x: 0, y: 0, z: 1 },
        profile: {
            type: 'disk',
            contactDiameterMm: 0.4,
            bodyDiameterMm: 1.2,
            lengthMm: 3,
            penetrationMm: 0.05,
            diskThicknessMm: 0.1,
            maxStandoffMm: 0.35,
            standoffAngleThreshold: Math.PI / 4,
        },
    };
    const contactPos = { x: 0, y: 0, z: 0 };
    const surfaceNormal = { x: 0, y: 0, z: 1 };
    const socketTarget = { x: 0, y: 0, z: 4 };

    try {
        // Legacy frustum path.
        const legacy = recomputeContactConeForMovedDisk(cone, contactPos, surfaceNormal, socketTarget, mesh);
        assert.ok(legacy.diskLengthOverride !== undefined, 'legacy path must not collapse to effectiveMinThickness');
        assert.ok(Math.abs(legacy.diskLengthOverride - 0.35) < 1e-6, `expected 0.35 mm, got ${legacy.diskLengthOverride}`);

        // Exact corner sweep path (edge safeguards, convex 40° corner: scale 1).
        const exact = recomputeContactConeForMovedDisk(cone, contactPos, surfaceNormal, socketTarget, mesh, {
            edgeSafeguards: true,
            cornerMeta: { thetaSpreadRad: (40 * Math.PI) / 180, isConcave: false },
        });
        assert.ok(exact.diskLengthOverride !== undefined, 'exact path must not collapse to effectiveMinThickness');
        assert.ok(Math.abs(exact.diskLengthOverride - 0.35) < 1e-6, `expected 0.35 mm, got ${exact.diskLengthOverride}`);

        // Clear case still resolves to the uncollided disk.
        const clear = recomputeContactConeForMovedDisk(cone, contactPos, surfaceNormal, socketTarget, clearMesh);
        assert.equal(clear.diskLengthOverride, undefined);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        clearSDFCacheForMesh(clearMesh.uuid);
    }
});

test('SmartPlacementV3 detects a thin feature between the tip and the plate', () => {
    initializeBVH();
    const settings = createDefaultSettings();
    settings.roots.diskHeightMm = 1.0;
    settings.roots.coneHeightMm = 1.0;
    settings.roots.diameterMm = 3.0;
    settings.shaft.diameterMm = 1.5;
    setSettings(settings);

    // Create a very thin horizontal plate directly between tip (z=10) and base (z=0)
    // The plate is placed at z = 5. Thickness = 0.2mm.
    const geometry = new THREE.BoxGeometry(20, 20, 0.2);
    accelerateGeometry(geometry);

    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.position.set(0, 0, 5);
    mesh.updateMatrixWorld(true);

    const result = calculateSmartPlacementV3({
        tipPos: { x: 0, y: 0, z: 10 },
        tipNormal: { x: 0, y: 0, z: -1 },
        tipProfile: {
            type: 'disk',
            contactDiameterMm: 0.4,
            bodyDiameterMm: 1.2,
            lengthMm: 1.2,
            penetrationMm: 0.05,
            diskThicknessMm: 0.1,
            maxStandoffMm: 0.35,
            standoffAngleThreshold: Math.PI / 4,
        },
        modelId: 'model-1',
        mesh,
        rootsTopZ: 2,
    });

    // A 0.2mm plate is thinner than the SDF's 0.5mm cells, so the point is that
    // a cell-centre distance lookup still sees it: the signed distance inside
    // the plate is negative, so both the column and every candidate leg within
    // the envelope are rejected rather than silently passed.
    assert.equal(result.error, 'COLLISION_WITH_MODEL');
});

test('SmartPlacementV3 detects a flipped, back-facing surface', () => {
    initializeBVH();
    const settings = createDefaultSettings();
    settings.roots.diskHeightMm = 1.0;
    settings.roots.coneHeightMm = 1.0;
    settings.roots.diameterMm = 3.0;
    settings.shaft.diameterMm = 1.5;
    setSettings(settings);

    // Create a very thin horizontal plane (using PlaneGeometry) at z = 5
    // and rotate it 180 degrees so its normal points down (-Z).
    // A downward raycast will hit its back face.
    const geometry = new THREE.PlaneGeometry(20, 20);
    accelerateGeometry(geometry);

    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.rotation.x = Math.PI; // Face normal now points in -Z direction
    mesh.position.set(0, 0, 5);
    mesh.updateMatrixWorld(true);

    const result = calculateSmartPlacementV3({
        tipPos: { x: 0, y: 0, z: 10 },
        tipNormal: { x: 0, y: 0, z: -1 },
        tipProfile: {
            type: 'disk',
            contactDiameterMm: 0.4,
            bodyDiameterMm: 1.2,
            lengthMm: 1.2,
            penetrationMm: 0.05,
            diskThicknessMm: 0.1,
            maxStandoffMm: 0.35,
            standoffAngleThreshold: Math.PI / 4,
        },
        modelId: 'model-2',
        mesh,
        rootsTopZ: 2,
    });

    // A single-sided distance test would miss this back-facing plane. The SDF
    // signs its distance from the nearest triangle's normal, so a segment
    // crossing the plane is rejected whichever way the face points.
    assert.equal(result.error, 'COLLISION_WITH_MODEL');
});

const RIB_TIP_PROFILE = {
    type: 'disk' as const,
    contactDiameterMm: 0.4,
    bodyDiameterMm: 1.0,
    lengthMm: 3.0,
    penetrationMm: 0.05,
    diskThicknessMm: 0.1,
    maxStandoffMm: 0.25,
    standoffAngleThreshold: Math.PI / 4,
};
/** The tip hangs from the underside of a plate at z=10, trunk below it. */
const RIB_TIP = { x: 0, y: 0, z: 10 };
const RIB_NORMAL = { x: 0, y: 0, z: -1 };
const RIB_ROOTS_TOP_Z = 2;

/**
 * Model above the build plate: the plate the tip attaches to, with a rib beside
 * the cone body — or two of them, forming a slot the cone cannot leave.
 */
function makePlateWithRib(ribHeightMm: number, fins = false): THREE.Mesh {
    initializeBVH();
    const plate = new THREE.BoxGeometry(20, 20, 2).translate(0, 0, 11);
    const ribs: THREE.BufferGeometry[] = [];
    const rib = (x: number) => new THREE.BoxGeometry(0.4, 6, ribHeightMm)
        .translate(x, 0, RIB_TIP.z - ribHeightMm / 2);
    if (fins) {
        ribs.push(rib(0.65), rib(-0.65));
    } else if (ribHeightMm > 0) {
        ribs.push(rib(0.4));
    }
    const geometry = ribs.length > 0 ? mergeGeometries([plate, ...ribs])! : plate;
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

/** The cone the router committed, as a collision subject. */
function committedCone(mesh: THREE.Mesh, socketPos: Vec3, coneAxis?: Vec3) {
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const thickness = calculateDiskThickness(RIB_NORMAL, coneAxis ?? RIB_NORMAL, RIB_TIP_PROFILE);
    return {
        sdf,
        cone: {
            start: { x: RIB_TIP.x, y: RIB_TIP.y, z: RIB_TIP.z - thickness },
            end: socketPos,
            startRadius: RIB_TIP_PROFILE.contactDiameterMm / 2,
            endRadius: RIB_TIP_PROFILE.bodyDiameterMm / 2,
        },
    };
}

function placeTrunk(mesh: THREE.Mesh, modelId: string) {
    setSettings(createDefaultSettings());
    return calculateSmartPlacementV3({
        tipPos: RIB_TIP,
        tipNormal: RIB_NORMAL,
        tipProfile: RIB_TIP_PROFILE,
        modelId,
        mesh,
        rootsTopZ: RIB_ROOTS_TOP_Z,
    });
}

test('SmartPlacementV3 reaches around a rib beside the tip instead of burying the cone', () => {
    // The socket clears the rib, the cone body does not: the trunk has to walk
    // the cone around the tip to attach, and must never commit a cone leaning
    // into the rib.
    const ribbed = makePlateWithRib(2);
    const reached = placeTrunk(ribbed, 'model-rib');
    assert.equal(reached.error, undefined);
    const committed = committedCone(ribbed, reached.socketPos, reached.coneAxis);
    assert.equal(isContactConeBlocked(committed.sdf, committed.cone), false);

    // Same tip with nothing beside it: still places, cone tangent and clear.
    const clean = makePlateWithRib(0);
    const placed = placeTrunk(clean, 'model-clean');
    assert.equal(placed.error, undefined);
    const tangent = committedCone(clean, placed.socketPos, placed.coneAxis);
    assert.equal(isContactConeBlocked(tangent.sdf, tangent.cone), false);
});

test('SmartPlacementV3 refuses when no cone deviation can clear the model', () => {
    // Fins form a slot narrower than the cone body, so every deviation either
    // stays inside it or drives the socket into a fin.
    const slotted = makePlateWithRib(4, true);
    assert.equal(placeTrunk(slotted, 'model-slot').error, 'COLLISION_WITH_MODEL');
});

test('isContactConeBlocked clears cones tangent to their own surface, on flat and sloped faces', () => {
    const boxMesh = (place: (mesh: THREE.Mesh) => void): THREE.Mesh => {
        initializeBVH();
        const geometry = new THREE.BoxGeometry(20, 20, 2);
        accelerateGeometry(geometry);
        const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
        place(mesh);
        mesh.updateMatrixWorld(true);
        return mesh;
    };
    const coneOn = (mesh: THREE.Mesh, tipNormal: Vec3, tipPos: Vec3) => {
        const sdf = getOrCreateSDFCache(mesh);
        sdf.refreshMatrix();
        const thickness = calculateDiskThickness(tipNormal, tipNormal, RIB_TIP_PROFILE);
        const start = {
            x: tipPos.x + tipNormal.x * thickness,
            y: tipPos.y + tipNormal.y * thickness,
            z: tipPos.z + tipNormal.z * thickness,
        };
        return {
            sdf,
            cone: {
                start,
                end: getSocketPosition(start, tipNormal, RIB_TIP_PROFILE),
                startRadius: RIB_TIP_PROFILE.contactDiameterMm / 2,
                endRadius: RIB_TIP_PROFILE.bodyDiameterMm / 2,
            },
        };
    };

    // A cone standing on the face it attaches to is tangent there: those samples
    // are clear by construction, and reading them as collisions is what refused
    // every placement on a sloped or rotated face.
    const flat = boxMesh((mesh) => mesh.position.set(0, 0, 1));
    const flatDown = { x: 0, y: 0, z: -1 };
    const flatCone = coneOn(flat, flatDown, { x: 0, y: 0, z: 0 });
    assert.equal(isContactConeBlocked(flatCone.sdf, flatCone.cone), false);

    const slope = boxMesh((mesh) => {
        mesh.rotation.x = -Math.PI / 4;
        mesh.position.set(0, -0.7071, -0.7071);
    });
    const slopeUp = { x: 0, y: 0.7071, z: 0.7071 };
    const slopeCone = coneOn(slope, slopeUp, { x: 0, y: 0, z: 0 });
    assert.equal(isContactConeBlocked(slopeCone.sdf, slopeCone.cone), false);

    // The same cone beside a rib is a real collision and must stay one.
    const ribbed = makePlateWithRib(2);
    const ribCone = coneOn(ribbed, RIB_NORMAL, RIB_TIP);
    assert.equal(isContactConeBlocked(ribCone.sdf, ribCone.cone), true);
});

test('recomputeContactConeForMovedDisk converges uncollided disk-thickness fixpoint within 1e-12 mm for short and steep cones', () => {
    const cases: Array<{
        label: string;
        tipPos: Vec3;
        fixedSocketPos: Vec3;
    }> = [
        // Matches trunkBuildPlateBounds.test.ts:132-149 (3 fixed-point passes left ~4.478e-5 mm residual)
        {
            label: 'plate-bounds-case',
            tipPos: { x: 0, y: 0, z: 5 },
            fixedSocketPos: { x: 3, y: 0, z: 0.4 },
        },
        // Short 0.5 mm perpendicular socket offset (slow contraction regime)
        {
            label: 'perp-0.5mm-oblique',
            tipPos: { x: 0, y: 0, z: 0 },
            fixedSocketPos: { x: 0.5, y: 0, z: -0.5 },
        },
        // Short 0.5 mm 90-degree socket offset at maxStandoff
        {
            label: 'perp-0.5mm-90deg',
            tipPos: { x: 0, y: 0, z: 0 },
            fixedSocketPos: { x: 0.35, y: 0, z: -0.5 },
        },
    ];

    const surfaceNormal: Vec3 = { x: 1, y: 0, z: 0 };
    for (const c of cases) {
        const baseCone: ContactCone = {
            id: `fixpoint-${c.label}`,
            pos: c.tipPos,
            normal: { x: 0, y: 0, z: -1 },
            surfaceNormal,
            profile: {
                type: 'disk',
                contactDiameterMm: 0.2,
                bodyDiameterMm: 2,
                lengthMm: 0.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 0.35,
                standoffAngleThreshold: Math.PI / 4,
            },
        };
        const recomputed = recomputeContactConeForMovedDisk(
            baseCone,
            c.tipPos,
            surfaceNormal,
            c.fixedSocketPos,
        );
        assert.equal(recomputed.diskLengthOverride, undefined, `${c.label}: diskLengthOverride omitted`);
        const finalSocket = getFinalSocketPosition(recomputed);
        const err = Math.hypot(
            finalSocket.x - c.fixedSocketPos.x,
            finalSocket.y - c.fixedSocketPos.y,
            finalSocket.z - c.fixedSocketPos.z,
        );
        assert.ok(err < 1e-12, `${c.label}: expected socket error < 1e-12 mm, got ${err}`);
    }
});

test('calculateSafeOffset resolves 90° concave inside corner with exact SDF sweep + rigid shift while keeping flat collision invariant', () => {
    initializeBVH();
    const ceiling = new THREE.BoxGeometry(10, 10, 2).translate(-5, 0, 1);
    const wall = new THREE.BoxGeometry(2, 10, 12).translate(1, 0, -4);
    const cornerGeom = mergeGeometries([ceiling, wall], false);
    assert.ok(cornerGeom);
    accelerateGeometry(cornerGeom);
    const cornerMesh = new THREE.Mesh(cornerGeom, new THREE.MeshBasicMaterial());
    cornerMesh.updateMatrixWorld(true);

    const flatGeom = new THREE.BoxGeometry(20, 20, 2).translate(0, 0, 1);
    accelerateGeometry(flatGeom);
    const flatMesh = new THREE.Mesh(flatGeom, new THREE.MeshBasicMaterial());
    flatMesh.updateMatrixWorld(true);

    try {
        const surfacePos = { x: 0, y: 0, z: 0 };
        const cornerNormal = { x: -Math.SQRT1_2, y: 0, z: -Math.SQRT1_2 };
        const minOffset = 0.1;
        const maxOffset = 0.35;
        const cornerTarget = {
            x: surfacePos.x + cornerNormal.x * minOffset,
            y: surfacePos.y + cornerNormal.y * minOffset,
            z: surfacePos.z + cornerNormal.z * minOffset - 2.0,
        };
        const exactConeRadii = { startRadius: 0.15, endRadius: 0.25 };

        const legacyCorner = calculateSafeOffset(
            surfacePos,
            cornerNormal,
            cornerTarget,
            exactConeRadii.endRadius + 0.05,
            cornerMesh,
            minOffset,
            maxOffset,
            0.2,
            {
                startRadius: exactConeRadii.startRadius + 0.05,
                endRadius: exactConeRadii.endRadius + 0.05,
            },
        );
        assert.equal(legacyCorner, maxOffset, `legacy corner solver should saturate at ${maxOffset}`);

        const exactCorner = calculateSafeOffset(
            surfacePos,
            cornerNormal,
            cornerTarget,
            exactConeRadii.endRadius,
            cornerMesh,
            minOffset,
            maxOffset,
            0.2,
            undefined,
            {
                useExactContactConeSweep: true,
                exactConeRadii,
                shiftTargetRigidly: true,
                maxOffsetScale: Math.SQRT2,
            },
        );
        assert.ok(exactCorner > maxOffset && exactCorner < maxOffset * Math.SQRT2 - 1e-4);

        const cornerSdf = getOrCreateSDFCache(cornerMesh);
        cornerSdf.refreshMatrix();
        const delta = exactCorner - minOffset;
        assert.equal(
            isContactConeBlocked(cornerSdf, {
                start: {
                    x: surfacePos.x + cornerNormal.x * exactCorner,
                    y: surfacePos.y + cornerNormal.y * exactCorner,
                    z: surfacePos.z + cornerNormal.z * exactCorner,
                },
                end: {
                    x: cornerTarget.x + cornerNormal.x * delta,
                    y: cornerTarget.y + cornerNormal.y * delta,
                    z: cornerTarget.z + cornerNormal.z * delta,
                },
                startRadius: exactConeRadii.startRadius,
                endRadius: exactConeRadii.endRadius,
            }),
            false,
        );

        // Flat underside invariant: uncollided flat face resolves to minOffset under both legacy and exact-sweep modes
        const flatNormal = { x: 0, y: 0, z: -1 };
        const flatTarget = { x: 0, y: 0, z: -2.1 };
        const legacyFlat = calculateSafeOffset(
            surfacePos,
            flatNormal,
            flatTarget,
            exactConeRadii.endRadius,
            flatMesh,
            minOffset,
            maxOffset,
            0.2,
            undefined,
        );
        const exactFlat = calculateSafeOffset(
            surfacePos,
            flatNormal,
            flatTarget,
            exactConeRadii.endRadius,
            flatMesh,
            minOffset,
            maxOffset,
            0.2,
            undefined,
            {
                useExactContactConeSweep: true,
                exactConeRadii,
                shiftTargetRigidly: true,
                maxOffsetScale: Math.SQRT2,
            },
        );
        // Note: on flat underside, legacy quantized segmentBlocked reports minOffset=0.1 blocked (near surface < radius),
        // while exact contact-cone sweep clears at minOffset; check flat standoff with blocking wall stays invariant too!
        assert.equal(exactFlat, minOffset, 'exact sweep clears tangent cone on flat underside at minOffset');
        assert.ok(legacyFlat >= minOffset && legacyFlat <= maxOffset);

        // Flat underside with a side blocking rib (face at x = 0.7 mm > 0.30 mm clearance): clears at minOffset
        const ribGeom = mergeGeometries([
            new THREE.BoxGeometry(20, 20, 2).translate(0, 0, 1),
            new THREE.BoxGeometry(1, 4, 2).translate(1.2, 0, -1),
        ], false);
        assert.ok(ribGeom);
        accelerateGeometry(ribGeom);
        const ribMesh = new THREE.Mesh(ribGeom, new THREE.MeshBasicMaterial());
        ribMesh.updateMatrixWorld(true);
        try {
            const ribTarget = { x: 0, y: 0, z: -2.1 };
            const ribLegacy = calculateSafeOffset(
                surfacePos,
                flatNormal,
                ribTarget,
                exactConeRadii.endRadius + 0.05,
                ribMesh,
                minOffset,
                maxOffset,
                0.2,
                {
                    startRadius: exactConeRadii.startRadius + 0.05,
                    endRadius: exactConeRadii.endRadius + 0.05,
                },
            );
            const ribExact = calculateSafeOffset(
                surfacePos,
                flatNormal,
                ribTarget,
                exactConeRadii.endRadius,
                ribMesh,
                minOffset,
                maxOffset,
                0.2,
                undefined,
                {
                    useExactContactConeSweep: true,
                    exactConeRadii,
                    shiftTargetRigidly: true,
                    maxOffsetScale: Math.SQRT2,
                },
            );
            assert.equal(ribExact, minOffset, 'exact sweep clears flat underside beside distant rib (0.7 mm > 0.30 mm)');
            assert.ok(ribLegacy >= minOffset && ribLegacy <= maxOffset);
        } finally {
            clearSDFCacheForMesh(ribMesh.uuid);
        }
    } finally {
        clearSDFCacheForMesh(cornerMesh.uuid);
        clearSDFCacheForMesh(flatMesh.uuid);
    }
});
