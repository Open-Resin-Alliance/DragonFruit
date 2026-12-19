import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { buildBranchData } from '../SupportTypes/Branch/branchBuilder';
import type { Knot } from '../types';

function makeMesh(z = 20): THREE.Mesh {
    const geom = new THREE.BoxGeometry(12, 12, 4);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.position.set(0, 0, z);
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('branch cone cache reuses identical cone geometry across parent knots and isolates mutations', () => {
    const mesh = makeMesh(20);
    const knotA: Knot = { id: 'k-a', pos: { x: 0, y: 0, z: 10 }, diameter: 1.0, parentShaftId: 't-a' };
    const knotB: Knot = { id: 'k-b', pos: { x: 4, y: -3, z: 8 }, diameter: 1.0, parentShaftId: 't-b' };

    const first = buildBranchData({
        tipPos: { x: 0, y: 0, z: 18 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm1',
        parentKnot: knotA,
        mesh,
        manual: false,
        tipContactDiameterMm: 0.3,
        shaftDiameterMm: 0.8,
    });

    assert.ok(first.branch.contactCone);
    const expectedSocket = { ...first.branch.contactCone.pos };
    const expectedNormal = { ...first.branch.contactCone.normal };
    const expectedLength = first.branch.contactCone.profile.lengthMm;

    first.branch.contactCone.pos.x = 999;
    first.branch.contactCone.normal.z = 999;
    first.branch.contactCone.profile.lengthMm = 999;

    const second = buildBranchData({
        tipPos: { x: 0, y: 0, z: 18 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm1',
        parentKnot: knotB,
        mesh,
        manual: false,
        tipContactDiameterMm: 0.3,
        shaftDiameterMm: 0.8,
    });

    assert.ok(second.branch.contactCone);
    assert.deepEqual(second.branch.contactCone.pos, expectedSocket);
    assert.deepEqual(second.branch.contactCone.normal, expectedNormal);
    assert.equal(second.branch.contactCone.profile.lengthMm, expectedLength);
});

test('branch cone cache invalidates when mesh matrixWorld changes', () => {
    const mesh = makeMesh(20);
    const knot: Knot = { id: 'k-1', pos: { x: 0, y: 0, z: 10 }, diameter: 1.0, parentShaftId: 't-1' };

    const before = buildBranchData({
        tipPos: { x: 0, y: 0, z: 18 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm1',
        parentKnot: knot,
        mesh,
        manual: false,
        tipContactDiameterMm: 0.3,
        shaftDiameterMm: 0.8,
    });

    mesh.position.set(0, 0, 17);
    mesh.updateMatrixWorld(true);

    const after = buildBranchData({
        tipPos: { x: 0, y: 0, z: 18 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm1',
        parentKnot: knot,
        mesh,
        manual: false,
        tipContactDiameterMm: 0.3,
        shaftDiameterMm: 0.8,
    });

    assert.ok(before.branch.contactCone);
    assert.ok(after.branch.contactCone);
    assert.ok(Number.isFinite(before.branch.contactCone.profile.lengthMm));
    assert.ok(Number.isFinite(after.branch.contactCone.profile.lengthMm));
    assert.deepEqual(after.branch.contactCone.pos, before.branch.contactCone.pos);
});
