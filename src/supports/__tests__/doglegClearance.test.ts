import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { doglegLegEntersMesh } from '../autoSupport/autoPlace';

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
