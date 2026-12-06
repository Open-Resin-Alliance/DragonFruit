import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import { isContactConeBlocked } from '../PlacementLogic/CollisionAvoidance';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import {
    isConeFrustumClear,
    isSurfaceContactValid,
    maxClearConeBodyRadiusMm,
} from '../PlacementLogic/contactConeInvariant';

function meshOf(...parts: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const geometry = parts.length === 1 ? parts[0] : mergeGeometries(parts, false)!;
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

/** Floor slab whose top face is the attachment plane z = 0. */
const floor = () => new THREE.BoxGeometry(20, 20, 2).translate(0, 0, -1);

function withSdf<T>(mesh: THREE.Mesh, run: (sdf: ReturnType<typeof getOrCreateSDFCache>) => T): T {
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    try {
        return run(sdf);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
    }
}

const UP = { x: 0, y: 0, z: 1 };

test('isSurfaceContactValid: on-surface outward contact passes; floating, buried, inward and lidded contacts fail', () => {
    withSdf(meshOf(floor()), (sdf) => {
        assert.equal(isSurfaceContactValid(sdf, { x: 0, y: 0, z: 0 }, UP), true, 'on-surface, outward normal');
        assert.equal(isSurfaceContactValid(sdf, { x: 0, y: 0, z: 0.04 }, UP), true, '|SDF| = 0.04 <= 0.045');
        assert.equal(isSurfaceContactValid(sdf, { x: 0, y: 0, z: 0.1 }, UP), false, 'floating 0.1 mm off the surface');
        assert.equal(isSurfaceContactValid(sdf, { x: 0, y: 0, z: -0.2 }, UP), false, 'buried 0.2 mm inside');
        assert.equal(isSurfaceContactValid(sdf, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 }), false, 'inward normal');
    });

    // A lid 0.08 mm above the contact: the outward probe at +0.15n lands inside it.
    const lid = new THREE.BoxGeometry(4, 4, 0.22).translate(0, 0, 0.19);
    withSdf(meshOf(floor(), lid), (sdf) => {
        assert.equal(isSurfaceContactValid(sdf, { x: 0, y: 0, z: 0 }, UP), false, 'probe +0.15n inside a lid');
    });
});

test('maxClearConeBodyRadiusMm: closed-form tangent clamp equals wall distance minus safety', () => {
    // Vertical cone, coneStart 0.1 mm above the floor, socket 3 mm above that.
    const coneStart = { x: 0, y: 0, z: 0.1 };
    const socketPos = { x: 0, y: 0, z: 3.1 };
    const rContact = 0.2;

    // Open floor: the bound is far wider than any shaft.
    const open = withSdf(meshOf(floor()), (sdf) => maxClearConeBodyRadiusMm(sdf, coneStart, socketPos, rContact));
    assert.ok(open > 1.5, `open floor bound should be wide, got ${open}`);

    // Wall face parallel to the axis at x = 0.6: r1,max = d - eps = 0.6 - 0.035 at the socket end.
    const wall = new THREE.BoxGeometry(2, 20, 10).translate(1.6, 0, 5);
    const wallMesh = meshOf(floor(), wall);
    withSdf(wallMesh, (sdf) => {
        const r1 = maxClearConeBodyRadiusMm(sdf, coneStart, socketPos, rContact);
        assert.ok(Math.abs(r1 - 0.565) < 0.01, `expected tangent clamp ~0.565 mm, got ${r1}`);
        const r1Wide = maxClearConeBodyRadiusMm(sdf, coneStart, socketPos, rContact, 0.1);
        assert.ok(Math.abs(r1Wide - 0.5) < 0.01, `safety is subtracted verbatim, got ${r1Wide}`);

        const cone = (endRadius: number) => ({ start: coneStart, end: socketPos, startRadius: rContact, endRadius });
        assert.equal(isConeFrustumClear(sdf, cone(r1 - 0.02)), true, 'clamped body clears the wall');
        assert.equal(isConeFrustumClear(sdf, cone(r1 + 0.05)), false, 'wider body clips the wall');
    });
});

test('isConeFrustumClear catches intermediate clipping through a thin blade and a spike through the tangent tip region', () => {
    const coneStart = { x: 0, y: 0, z: 0.1 };
    const socketPos = { x: 0, y: 0, z: 3.1 };
    const cone = { start: coneStart, end: socketPos, startRadius: 0.2, endRadius: 0.6 };

    withSdf(meshOf(floor()), (sdf) => {
        assert.equal(isConeFrustumClear(sdf, cone), true, 'tangent cone on an open floor is clear');
    });

    // 0.03 mm blade inside the body half-way up (body radius there ~0.45 mm).
    const blade = new THREE.BoxGeometry(0.03, 2, 1).translate(0.35, 0, 2);
    withSdf(meshOf(floor(), blade), (sdf) => {
        assert.equal(isConeFrustumClear(sdf, cone), false, 'thin blade through the body');
    });

    // Needle crossing the axis 0.05 mm above coneStart: inside the tip window
    // the sphere trace skips, so only the frustum invariant sees it.
    const needle = new THREE.BoxGeometry(1, 0.04, 0.04).translate(0.4, 0, 0.15);
    withSdf(meshOf(floor(), needle), (sdf) => {
        assert.equal(isContactConeBlocked(sdf, cone), false, 'sphere trace skips the tangent tip window');
        assert.equal(isConeFrustumClear(sdf, cone), false, 'frustum invariant catches the needle');
    });
});
