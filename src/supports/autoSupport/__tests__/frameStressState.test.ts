import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { getCachedRepresentativeLayers } from '../frameStressState';

test('representative-layer cache invalidates on a same-UUID geometry edit', () => {
    const geometry = new THREE.BoxGeometry(4, 4, 8);
    geometry.translate(0, 0, 4);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);

    const before = getCachedRepresentativeLayers(mesh, 0.1);
    const position = geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < position.count; i++) {
        position.setX(i, position.getX(i) * 0.5);
    }
    position.needsUpdate = true;

    const after = getCachedRepresentativeLayers(mesh, 0.1);
    assert.ok(
        Math.abs(after.peakAreaMm2 - before.peakAreaMm2) > 1e-3,
        `expected the edited half-width box to have a different peak area (${before.peakAreaMm2} -> ${after.peakAreaMm2})`,
    );
});

test('representative-layer cache still reuses an unchanged geometry and pose', () => {
    const geometry = new THREE.BoxGeometry(4, 4, 8);
    geometry.translate(0, 0, 4);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);

    const first = getCachedRepresentativeLayers(mesh, 0.1);
    const second = getCachedRepresentativeLayers(mesh, 0.1);
    assert.equal(second, first, 'unchanged geometry reuses the cached profile');
});
