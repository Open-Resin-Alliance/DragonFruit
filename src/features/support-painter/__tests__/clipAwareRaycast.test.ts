import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { setSceneClip, setSceneClipGate } from '@/features/slicing/sceneClipStore';
import {
  SupportPainterRaycaster,
  clearClipAwareRaycastCache,
  getCachedClipAwareMeshHit,
  intersectMeshClipAware,
  intersectMeshClipAwareFirst,
  isLocalFaceCentroidClipped,
  isLocalTriangleFullyClipped,
  isWorldZClipped,
} from '../brushes';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_BRUSH_SETTINGS } from '../core/types';

/**
 * Builds a single mesh with two stacked XY quads facing +Z:
 * - Faces 0..1 at Z = 10 (front/upper shell closer to a +Z camera)
 * - Faces 2..3 at Z = 2  (inner/lower shell behind the upper shell)
 */
function makeStackedShellMesh(): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        // Upper shell Z = 10 (faces 0, 1)
        -5, -5, 10, 5, -5, 10, 5, 5, 10,
        -5, -5, 10, 5, 5, 10, -5, 5, 10,
        // Lower shell Z = 2 (faces 2, 3)
        -5, -5, 2, 5, -5, 2, 5, 5, 2,
        -5, -5, 2, 5, 5, 2, -5, 5, 2,
      ]),
      3,
    ),
  );
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeTopDownCamera(): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
  camera.position.set(0, 0, 25);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
}

describe('Clip-aware raycast & brush filtering (sceneClipStore Z-clip)', () => {
  afterEach(() => {
    setSceneClip(null, null);
    setSceneClipGate(true);
    clearClipAwareRaycastCache();
  });

  it('evaluates isWorldZClipped, isLocalTriangleFullyClipped, and isLocalFaceCentroidClipped with matrixWorld', () => {
    const clip = { lower: 1, upper: 8 };
    assert.equal(isWorldZClipped(0.5, clip), true);
    assert.equal(isWorldZClipped(5.0, clip), false);
    assert.equal(isWorldZClipped(8.5, clip), true);

    const matrix = new THREE.Matrix4().makeTranslation(0, 0, 10);
    const v0 = new THREE.Vector3(0, 0, 0);
    const v1 = new THREE.Vector3(1, 0, 0);
    const v2 = new THREE.Vector3(0, 1, 0);
    // All 3 vertices sit at world Z = 10 > upper(8)
    assert.equal(isLocalTriangleFullyClipped(v0, v1, v2, matrix, clip), true);
    assert.equal(isLocalFaceCentroidClipped(v0, v1, v2, matrix, clip), true);

    // Triangle straddling clip.upper (world Z = 6, 6, 10): NOT fully clipped, centroid Z = 7.33 NOT clipped
    const vStraddleA = new THREE.Vector3(0, 0, -4);
    const vStraddleB = new THREE.Vector3(1, 0, -4);
    assert.equal(isLocalTriangleFullyClipped(vStraddleA, vStraddleB, v2, matrix, clip), false);
    assert.equal(isLocalFaceCentroidClipped(vStraddleA, vStraddleB, v2, matrix, clip), false);
  });

  it('skips clipped front shell, hits unclipped inner face, and restores front shell when clip gate closes', () => {
    const mesh = makeStackedShellMesh();
    const camera = makeTopDownCamera();
    const raycaster = new THREE.Raycaster();
    const offDiagNdc = new THREE.Vector2(0.05, -0.05);
    raycaster.setFromCamera(offDiagNdc, camera);

    // Unclipped: front shell at Z = 10 is hit first
    const unclippedHits = intersectMeshClipAware(raycaster, mesh);
    assert.ok(unclippedHits.length >= 2);
    assert.ok(Math.abs(unclippedHits[0].point.z - 10) < 1e-3);

    // Clip upper at Z = 6 -> front shell (Z = 10) skipped, inner shell (Z = 2) hit
    setSceneClip(null, 6);
    const clippedHits = intersectMeshClipAware(raycaster, mesh);
    assert.equal(clippedHits.length, 1);
    assert.ok(clippedHits.every((h) => Math.abs(h.point.z - 2) < 1e-3));

    // SupportPainterRaycaster.pickAtMouse also skips the clipped front shell
    const tree = new OverlayTreeManager();
    const painterRaycaster = new SupportPainterRaycaster(tree);
    const picked = painterRaycaster.pickAtMouse(offDiagNdc, camera, mesh);
    assert.ok(picked);
    assert.ok(Math.abs(picked.point.z - 2) < 1e-3);
    assert.ok(picked.faceIndex === 2 || picked.faceIndex === 3);

    // Closing the cross-section gate disables clipping without clearing slider bounds
    setSceneClipGate(false);
    const gateClosedPick = painterRaycaster.pickAtMouse(offDiagNdc, camera, mesh);
    assert.ok(gateClosedPick);
    assert.ok(Math.abs(gateClosedPick.point.z - 10) < 1e-3);
    assert.ok(gateClosedPick.faceIndex === 0 || gateClosedPick.faceIndex === 1);

    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('skips fully clipped triangles during sphere shapecast even when within brush radius', () => {
    const mesh = makeStackedShellMesh();
    const camera = makeTopDownCamera();
    const tree = new OverlayTreeManager();
    const touched: number[] = [];
    const painterRaycaster = new SupportPainterRaycaster(tree, {
      onSyncRegionTriangles: (_roiId, faceIds) => {
        for (const f of faceIds) touched.push(f);
      },
    });

    // Clip upper at Z = 6; brush radius 12mm would reach Z = 10 from Z = 2 without clip guard!
    setSceneClip(null, 6);
    painterRaycaster.applyStroke(
      new THREE.Vector2(0, 0),
      camera,
      mesh,
      { ...DEFAULT_BRUSH_SETTINGS, shape: 'sphere', toolMode: 'paint', radiusMm: 12.0 },
      'roi-inner',
    );

    assert.ok(touched.includes(2) || touched.includes(3), 'unclipped lower shell faces must be painted');
    assert.equal(touched.includes(0), false, 'clipped upper shell face 0 must be skipped by sphere shapecast');
    assert.equal(touched.includes(1), false, 'clipped upper shell face 1 must be skipped by sphere shapecast');

    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('intersectMeshClipAwareFirst analytically clamps Z-slab with firstHitOnly, restores state, handles parallel/miss/straddle cases', () => {
    const mesh = makeStackedShellMesh();
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0.5, -0.5, 25), new THREE.Vector3(0, 0, -1), 0.25, 180);
    (raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = false;

    let observedNear = -1, observedFar = -1, raycastCalls = 0;
    let observedFirstHit: boolean | undefined;
    let throwOnMesh = false;
    const origProtoRaycast = THREE.Mesh.prototype.raycast;
    THREE.Mesh.prototype.raycast = function patchedRaycast(rc, intersects) {
      if (this === mesh) {
        if (throwOnMesh) throw new Error('boom');
        raycastCalls++;
        observedNear = rc.near;
        observedFar = rc.far;
        observedFirstHit = (rc as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly;
      }
      return origProtoRaycast.call(this, rc, intersects);
    };

    try {
      const innerHit = intersectMeshClipAwareFirst(raycaster, mesh, 1, 6);
      assert.ok(innerHit && Math.abs(innerHit.point.z - 2) < 1e-3, 'must hit inner shell Z=2 behind clipped Z=10');
      assert.equal(observedFirstHit, true);
      assert.ok(Math.abs(observedNear - 19) < 1e-2 && Math.abs(observedFar - 24) < 1e-2);
      assert.equal(raycaster.near, 0.25);
      assert.equal(raycaster.far, 180);
      assert.equal((raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly, false);

      raycaster.ray.set(new THREE.Vector3(0.5, -0.5, -5), new THREE.Vector3(0, 0, 1));
      const upperFromBelow = intersectMeshClipAwareFirst(raycaster, mesh, 6, null);
      assert.ok(upperFromBelow && Math.abs(upperFromBelow.point.z - 10) < 1e-3);

      const callsBeforeSkip = raycastCalls;
      raycaster.ray.set(new THREE.Vector3(-10, 0, 15), new THREE.Vector3(1, 0, 0));
      assert.equal(intersectMeshClipAwareFirst(raycaster, mesh, 1, 6), null);
      raycaster.ray.set(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, 1));
      assert.equal(intersectMeshClipAwareFirst(raycaster, mesh, 1, 6), null);
      assert.equal(raycastCalls, callsBeforeSkip, 'parallel outside slab and miss rays must skip raycast');

      const wallGeom = new THREE.BufferGeometry();
      wallGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -5, 0, 0, 5, 0, 0, 0, 10]), 3));
      const wallMesh = new THREE.Mesh(wallGeom, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      wallMesh.updateMatrixWorld(true);
      raycaster.ray.set(new THREE.Vector3(-5, 0, 3), new THREE.Vector3(1, 0, 0));
      const parallelHit = intersectMeshClipAwareFirst(raycaster, wallMesh, 1, 6);
      assert.ok(parallelHit && Math.abs(parallelHit.point.z - 3) < 1e-3);

      const straddleGeom = new THREE.BufferGeometry();
      straddleGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
        -5, -5, 6.00005, 5, -5, 6.00005, 0, 5, 6.00005, -5, -5, 2, 5, -5, 2, 0, 5, 2,
      ]), 3));
      const straddleMesh = new THREE.Mesh(straddleGeom, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      straddleMesh.updateMatrixWorld(true);
      raycaster.ray.set(new THREE.Vector3(0, 0, 20), new THREE.Vector3(0, 0, -1));
      const fallbackHit = intersectMeshClipAwareFirst(raycaster, straddleMesh, 1, 6);
      assert.ok(fallbackHit && Math.abs(fallbackHit.point.z - 2) < 1e-3, 'must fall back past straddling clipped hit');

      throwOnMesh = true;
      assert.throws(() => intersectMeshClipAwareFirst(raycaster, mesh, 1, 6), /boom/);
      assert.equal(raycaster.near, 0.25);
      assert.equal(raycaster.far, 180);
      assert.equal((raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly, false);

      wallGeom.dispose(); straddleGeom.dispose();
    } finally {
      THREE.Mesh.prototype.raycast = origProtoRaycast;
      mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose();
    }
  });

  it('getCachedClipAwareMeshHit hits on identical frame keys and invalidates on any key change', () => {
    const meshA = makeStackedShellMesh();
    const meshB = makeStackedShellMesh();
    const camera = makeTopDownCamera();
    const raycaster = new THREE.Raycaster();
    let callsA = 0;
    const origProtoRaycast = THREE.Mesh.prototype.raycast;
    THREE.Mesh.prototype.raycast = function patchedCacheRaycast(rc, out) {
      if (this === meshA) callsA++;
      return origProtoRaycast.call(this, rc, out);
    };

    try {
      const hit1 = getCachedClipAwareMeshHit(raycaster, meshA, 0.05, -0.05, camera, null, 6);
      const hit2 = getCachedClipAwareMeshHit(raycaster, meshA, 0.05, -0.05, camera, null, 6);
      assert.ok(hit1 && hit1 === hit2);
      assert.equal(callsA, 1);

      getCachedClipAwareMeshHit(raycaster, meshA, 0.06, -0.05, camera, null, 6);
      assert.equal(callsA, 2);
      getCachedClipAwareMeshHit(raycaster, meshA, 0.06, -0.05, camera, null, 12);
      assert.equal(callsA, 3);
      camera.position.z = 26; camera.updateMatrixWorld(true);
      getCachedClipAwareMeshHit(raycaster, meshA, 0.06, -0.05, camera, null, 12);
      assert.equal(callsA, 4);
      meshA.position.x = 0.5; meshA.updateMatrixWorld(true);
      getCachedClipAwareMeshHit(raycaster, meshA, 0.06, -0.05, camera, null, 12);
      assert.equal(callsA, 5);
      getCachedClipAwareMeshHit(raycaster, meshB, 0.06, -0.05, camera, null, 12);
      getCachedClipAwareMeshHit(raycaster, meshA, 0.06, -0.05, camera, null, 12);
      assert.equal(callsA, 6);
    } finally {
      THREE.Mesh.prototype.raycast = origProtoRaycast;
      meshA.geometry.dispose(); meshB.geometry.dispose();
      (meshA.material as THREE.Material).dispose(); (meshB.material as THREE.Material).dispose();
    }
  });
});
