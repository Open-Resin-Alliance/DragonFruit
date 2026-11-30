import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';

import { buildBranchData } from '../SupportTypes/Branch/branchBuilder';
import { buildLeafData } from '../SupportTypes/Leaf/leafBuilder';
import { buildStumpData } from '../SupportTypes/Stump/stumpBuilder';
import { buildTrunkDataFromPlacement } from '../SupportTypes/Trunk/trunkBuilder';
import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { createDefaultSettings } from '../Settings/types';
import { calculateDiskThickness } from '../SupportPrimitives/ContactDisk/contactDiskUtils';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import { isCollisionFrustumBlocked, isCollisionSegmentBlocked } from '../PlacementLogic/CollisionAvoidance';
import { getSettings, setSettings } from '../Settings/state';
import type { ContactCone } from '../SupportPrimitives/ContactCone/types';
import type { Knot, Vec3 } from '../types';

function makeBlockingMesh(): THREE.Mesh {
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.2, 0.2, 0.75),
        new THREE.MeshBasicMaterial(),
    );
    mesh.position.set(0.7, 0, -0.4);
    mesh.updateMatrixWorld(true);
    return mesh;
}

function angleBetween(a: Vec3, b: Vec3): number {
    const va = new THREE.Vector3(a.x, a.y, a.z).normalize();
    const vb = new THREE.Vector3(b.x, b.y, b.z).normalize();
    return THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(va.dot(vb), -1, 1)));
}

function getConeStart(cone: ContactCone): Vec3 {
    const surfaceNormal = cone.surfaceNormal ?? cone.normal;
    const thickness = cone.diskLengthOverride ?? (
        cone.profile.type === 'disk'
            ? calculateDiskThickness(surfaceNormal, cone.normal, cone.profile)
            : 0
    );

    return {
        x: cone.pos.x + surfaceNormal.x * thickness,
        y: cone.pos.y + surfaceNormal.y * thickness,
        z: cone.pos.z + surfaceNormal.z * thickness,
    };
}

test('buildBranchData keeps the contact cone aligned with the contact disk direction before using shaft rerouting', () => {
    const tipPos = { x: 0, y: 0, z: 0 };
    const tipNormal = { x: 1, y: 0, z: 0 };
    const parentKnot: Knot = {
        id: 'knot-1',
        parentShaftId: 'trunk-1',
        pos: { x: 1.6, y: 0, z: 3 },
    };

    const withoutMesh = buildBranchData({
        tipPos,
        tipNormal,
        modelId: 'model-1',
        parentKnot,
    }).branch;

    const directAngle = angleBetween(tipNormal, {
        x: parentKnot.pos.x - tipPos.x,
        y: parentKnot.pos.y - tipPos.y,
        z: parentKnot.pos.z - tipPos.z,
    });
    const solvedAngle = angleBetween(tipNormal, withoutMesh.contactCone!.normal);

    assert.ok(
        solvedAngle <= directAngle + 0.001,
        `expected solved cone angle ${solvedAngle.toFixed(2)}° to stay no worse than direct ${directAngle.toFixed(2)}°`,
    );
});

test('buildBranchData reroutes the shaft instead of steepening the cone near the disk when mesh blocks the direct exit', () => {
    const tipPos = { x: 0, y: 0, z: 0 };
    const tipNormal = { x: 1, y: 0, z: 0 };
    const parentKnot: Knot = {
        id: 'knot-1',
        parentShaftId: 'trunk-1',
        pos: { x: 1.6, y: 0, z: 3 },
    };
    const mesh = makeBlockingMesh();

    const withoutMesh = buildBranchData({
        tipPos,
        tipNormal,
        modelId: 'model-1',
        parentKnot,
    }).branch;
    const withMesh = buildBranchData({
        tipPos,
        tipNormal,
        modelId: 'model-1',
        parentKnot,
        mesh,
    }).branch;

    const directAngle = angleBetween(tipNormal, {
        x: parentKnot.pos.x - tipPos.x,
        y: parentKnot.pos.y - tipPos.y,
        z: parentKnot.pos.z - tipPos.z,
    });
    const withMeshAngle = angleBetween(tipNormal, withMesh.contactCone!.normal);
    const withMeshSocket = getFinalSocketPosition(withMesh.contactCone!);
    const coneStart = getConeStart(withMesh.contactCone!);
    const blocked = isCollisionFrustumBlocked(
        coneStart,
        withMeshSocket,
        (withMesh.contactCone!.profile.contactDiameterMm / 2) + 0.25,
        (withMesh.contactCone!.profile.bodyDiameterMm / 2) + 0.25,
        mesh,
    );

    assert.ok(
        withMeshAngle <= directAngle + 0.001,
        `expected mesh-aware cone angle ${withMeshAngle.toFixed(2)}° to stay no steeper than direct ${directAngle.toFixed(2)}°`,
    );
    assert.ok(withMesh.segments.length >= withoutMesh.segments.length);
    assert.equal(blocked, false);
});

test('buildBranchData prefers shaft deviation over aggressively stretching the contact cone', () => {
    const settings = getSettings();
    const nominalConeLength = settings.tip.lengthMm;
    const tipPos = { x: 0, y: 0, z: 0 };
    const tipNormal = { x: 1, y: 0, z: 0 };
    const parentKnot: Knot = {
        id: 'knot-far',
        parentShaftId: 'trunk-1',
        pos: { x: 6, y: 0, z: 4 },
    };

    const branch = buildBranchData({
        tipPos,
        tipNormal,
        modelId: 'model-1',
        parentKnot,
    }).branch;

    const directDistance = new THREE.Vector3(
        parentKnot.pos.x - tipPos.x,
        parentKnot.pos.y - tipPos.y,
        parentKnot.pos.z - tipPos.z,
    ).length();

    assert.ok(
        branch.contactCone!.profile.lengthMm <= nominalConeLength * 1.35,
        `expected cone length ${branch.contactCone!.profile.lengthMm.toFixed(2)}mm to stay close to nominal ${nominalConeLength.toFixed(2)}mm`,
    );
    assert.ok(
        branch.contactCone!.profile.lengthMm <= directDistance - 1.5,
        `expected cone length ${branch.contactCone!.profile.lengthMm.toFixed(2)}mm to stay well below direct reach ${directDistance.toFixed(2)}mm`,
    );
});

test('buildBranchData keeps the host knot separate from the cone socket so the shaft retains real span', () => {
    const tipPos = { x: 0, y: 0, z: 0 };
    const tipNormal = { x: 1, y: 0, z: 0 };
    const parentKnot: Knot = {
        id: 'knot-host',
        parentShaftId: 'trunk-1',
        pos: { x: 3.5, y: 0, z: 2.2 },
    };

    const branch = buildBranchData({
        tipPos,
        tipNormal,
        modelId: 'model-1',
        parentKnot,
    }).branch;

    const socketPos = getFinalSocketPosition(branch.contactCone!);
    const hostToSocketDistance = new THREE.Vector3(
        socketPos.x - parentKnot.pos.x,
        socketPos.y - parentKnot.pos.y,
        socketPos.z - parentKnot.pos.z,
    ).length();

    assert.ok(
        hostToSocketDistance > 0.5,
        `expected branch shaft to retain visible span, but host-to-socket distance was ${hostToSocketDistance.toFixed(3)}mm`,
    );
    assert.ok(branch.segments.length >= 2);
});

test('buildBranchData reports COLLISION_WITH_MODEL when no branch cone placement clears the mesh', () => {
    const tipPos = { x: 0, y: 0, z: 0 };
    const tipNormal = { x: 1, y: 0, z: 0 };
    const parentKnot: Knot = { id: 'knot-wall', parentShaftId: 'trunk-1', pos: { x: 1.6, y: 0, z: 3 } };
    // A slab 0.6 mm in front of the tip: every socket within 30° of the
    // surface normal drives the cone into it.
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 12, 12), new THREE.MeshBasicMaterial());
    mesh.position.set(1.6, 0, 0);
    mesh.updateMatrixWorld(true);

    const blocked = buildBranchData({ tipPos, tipNormal, modelId: 'model-1', parentKnot, mesh });
    assert.equal(blocked.supportData.error, 'COLLISION_WITH_MODEL');

    const open = buildBranchData({ tipPos, tipNormal, modelId: 'model-1', parentKnot });
    assert.equal(open.supportData.error, undefined);
});

test('frustum cone collision checks catch wide-end clips that a narrow start-radius shaft would miss', () => {
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.25, 0.25, 0.45),
        new THREE.MeshBasicMaterial(),
    );
    mesh.position.set(0.62, 0, 3.2);
    mesh.updateMatrixWorld(true);

    const start = { x: 0, y: 0, z: 0 };
    const end = { x: 0, y: 0, z: 4 };

    const narrowStartBlocked = isCollisionSegmentBlocked(start, end, 0.22, mesh);
    const frustumBlocked = isCollisionFrustumBlocked(start, end, 0.22, 0.72, mesh);

    assert.equal(narrowStartBlocked, false);
    assert.equal(frustumBlocked, true);
});

test('buildBranchData prefers a steeper cone over one lying along the surface', () => {
    // A steep overhang with a blocker under the direct exit: the search has to
    // pick a tilted socket, and the tilted ones run from steep to flat. Scored
    // on socket proximity alone it took the flattest that cleared — measured
    // 89.4° from vertical on this fixture, a cone 0.6° off lying flat, with the
    // shaft bending into it at the socket. It now takes the steepest that
    // clears (71.6°), and only falls back to a flat one when nothing steeper
    // clears at all.
    const tipPos = { x: 0, y: 0, z: 0 };
    const leanRad = (80 * Math.PI) / 180;
    const tipNormal = { x: Math.sin(leanRad), y: 0, z: -Math.cos(leanRad) };
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicMaterial());
    mesh.position.set(tipNormal.x * 1.6, tipNormal.y * 1.6, tipNormal.z * 1.6);
    mesh.updateMatrixWorld(true);
    const parentKnot: Knot = { id: 'knot-cone', parentShaftId: 'trunk-1', pos: { x: 6, y: 0, z: 4 } };

    const branch = buildBranchData({ tipPos, tipNormal, modelId: 'model-1', parentKnot, mesh }).branch;
    const socket = getFinalSocketPosition(branch.contactCone!);
    const horizontal = Math.hypot(socket.x - tipPos.x, socket.y - tipPos.y);
    const coneLeanDeg = (Math.atan2(horizontal, Math.max(0.001, Math.abs(socket.z - tipPos.z))) * 180) / Math.PI;

    assert.ok(
        coneLeanDeg <= 75,
        `expected a cone within 75° of vertical, got ${coneLeanDeg.toFixed(1)}°`,
    );
});

test('manual Trunk/Leaf/Branch/Stump builders thread edgeSafeguards so thin-wall contacts carry maxSafePenetrationMm', () => {
    initializeBVH();
    // 0.4 mm plate, underside at z=4: the inward probe measures the wall and
    // caps penetration at 0.45 * 0.4 = 0.18 mm.
    const geometry = new THREE.BoxGeometry(20, 20, 0.4).translate(0, 0, 4.2);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    const tipPos = { x: 0, y: 0, z: 4 };
    const tipNormal = { x: 0, y: 0, z: -1 };
    const modelId = 'model-thin';
    const prev = getSettings();
    setSettings(createDefaultSettings());
    try {
        const trunk = buildTrunkDataFromPlacement({ tipPos, tipNormal, modelId, mesh }, {
            basePos: { x: 0, y: 0, z: 0 },
            socketPos: { x: 0, y: 0, z: 1.5 },
            unsnappedBottomPos: { x: 0, y: 0, z: 0 },
            snappedNodeKey: 'disabled',
            joints: [],
            constructionJoints: [],
        }).trunk.contactCone!;
        const leaf = buildLeafData({
            tipPos,
            surfaceNormal: tipNormal,
            modelId,
            parentKnot: { id: 'k-leaf', parentShaftId: 's-1', pos: { x: 1, y: 0, z: 2 } },
            hostDiameterMm: 1,
            mesh,
        }).leaf.contactCone;
        const branch = buildBranchData({
            tipPos,
            tipNormal,
            modelId,
            parentKnot: { id: 'k-branch', parentShaftId: 's-1', pos: { x: 2, y: 0, z: 0.5 } },
            mesh,
        }).branch.contactCone!;
        const stump = buildStumpData({ tipPos, tipNormal, modelId, mesh }).stump.contactCone!;

        for (const [label, cone] of [['trunk', trunk], ['leaf', leaf], ['branch', branch], ['stump', stump]] as const) {
            const cap = cone.profile.maxSafePenetrationMm;
            assert.ok(cap !== undefined && Math.abs(cap - 0.18) < 1e-3, `${label}: expected 0.18 mm thin-wall cap, got ${cap}`);
        }

        // Smooth contact normals off: no safeguards on manual builds.
        setSettings({ ...createDefaultSettings(), smoothContactNormals: false });
        const plain = buildLeafData({
            tipPos,
            surfaceNormal: tipNormal,
            modelId,
            parentKnot: { id: 'k-leaf-2', parentShaftId: 's-1', pos: { x: 1, y: 0, z: 2 } },
            hostDiameterMm: 1,
            mesh,
        }).leaf.contactCone;
        assert.equal(plain.profile.maxSafePenetrationMm, undefined);
    } finally {
        setSettings(prev);
        clearSDFCacheForMesh(mesh.uuid);
    }
});
