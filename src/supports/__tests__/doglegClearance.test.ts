import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { doglegLegEntersMesh, validateAndCullOrphans } from '../autoSupport/autoPlace';
import { createEmptySupportCollections } from '../supportTypeRegistry';

initializeBVH();

function wallMesh(yCenter: number): THREE.Mesh {
    const geometry = new THREE.BoxGeometry(4, 0.1, 4);
    geometry.translate(1, yCenter, 2);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    return mesh;
}

const trunk = {
    segments: [{
        diameter: 1.0,
        bottomJoint: { pos: { x: 0, y: 0, z: 2 } },
        topJoint: { pos: { x: 2, y: 0, z: 2 } },
    }],
    contactCone: { pos: { x: 2, y: 0, z: 2 } },
};

test('host shaft validation rejects a vertical shaft whose radius clips a thin wall', () => {
    const geometry = new THREE.BoxGeometry(4, 0.1, 10);
    geometry.translate(0, 0.6, 5);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    const state = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            r: { id: 'r', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2, diskHeight: 0.5, coneHeight: 0.5 },
        },
        trunks: {
            t: {
                id: 't', modelId: 'm', rootId: 'r', generatedBy: 'autoSupport',
                segments: [{
                    id: 'seg', diameter: 1,
                    bottomJoint: { id: 'b', pos: { x: 0, y: 0, z: 0 }, diameter: 1.2 },
                    topJoint: { id: 'top', pos: { x: 0, y: 0, z: 10 }, diameter: 1.2 },
                }],
                contactCone: {
                    id: 'c', pos: { x: 0, y: 0, z: 10 }, normal: { x: 0, y: 0, z: -1 },
                    profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 1, lengthMm: 2, penetrationMm: 0 },
                },
            },
        },
    } as never;
    const result = validateAndCullOrphans(state, mesh, 'm', undefined, { preserveManual: true });
    assert.ok(result.orphans.some((o) => o.id === 't' && o.reason === 'hostBlocked'));
});

test('dogleg clearance rejects a wall that clips only the shaft radius', () => {
    assert.equal(
        doglegLegEntersMesh(trunk, { x: 0, y: 0, z: 2 }, wallMesh(0.55)),
        true,
        'the centerline is 0.5 mm clear, but the 0.65 mm swept radius intersects the wall',
    );
    assert.equal(
        doglegLegEntersMesh(trunk, { x: 0, y: 0, z: 2 }, wallMesh(2.0)),
        false,
        'a wall well outside the swept radius stays clear',
    );
});
