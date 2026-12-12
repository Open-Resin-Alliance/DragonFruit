import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import type { PaintRegion } from '../core/types';
import {
  animateFocusToRoi,
  animateFocusToWorldPoint,
  animateRestoreCamera,
  computeRoiSpatialBounds,
  findOptimalViewingDirection,
  getPainterViewportContext,
  registerPainterViewportContext,
  unregisterPainterViewportContext,
} from '../viewport/cameraFocusHelper';

function makeDownwardQuadMesh(indexed: boolean): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  if (indexed) {
    const positions = new Float32Array([
      0, 0, 30,
      0, 20, 30,
      20, 0, 30,
      20, 20, 30,
    ]);
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setIndex([0, 1, 2, 2, 1, 3]);
  } else {
    const positions = new Float32Array([
      0, 0, 30,   0, 20, 30,  20, 0, 30,
      20, 0, 30,  0, 20, 30,  20, 20, 30,
    ]);
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  }
  const mesh = new THREE.Mesh(geom);
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeRegion(id: string, faceIds: number[]): PaintRegion {
  return {
    id,
    modelId: 'm1',
    name: id,
    slotId: 1,
    visible: true,
    locked: false,
    faceIds: new Set(faceIds),
    subTriangleCount: faceIds.length,
    surfaceAreaMm2: 400,
    createdAt: 1,
  };
}

function makeMockControls(initialTarget = new THREE.Vector3(0, 0, 0)): {
  controls: OrbitControlsImpl;
  getUpdateCount: () => number;
} {
  let updateCount = 0;
  const mock = {
    target: initialTarget.clone(),
    update: () => {
      updateCount++;
    },
  };
  return {
    controls: mock as unknown as OrbitControlsImpl,
    getUpdateCount: () => updateCount,
  };
}

async function runWithRaf(fn: () => void, waitUntil: () => boolean, timeoutMs = 1000): Promise<void> {
  const g = globalThis as typeof globalThis & {
    requestAnimationFrame?: (cb: (time: number) => void) => number;
  };
  const prevRaf = g.requestAnimationFrame;
  let nextId = 1;

  g.requestAnimationFrame = (cb: (time: number) => void): number => {
    const id = nextId++;
    setTimeout(() => cb(performance.now()), 2);
    return id;
  };

  try {
    fn();
    const deadline = performance.now() + timeoutMs;
    while (!waitUntil()) {
      if (performance.now() > deadline) {
        throw new Error('Timed out waiting for camera animation to complete');
      }
      await new Promise((resolve) => setTimeout(resolve, 4));
    }
  } finally {
    if (prevRaf === undefined) Reflect.deleteProperty(g, 'requestAnimationFrame');
    else g.requestAnimationFrame = prevRaf;
  }
}

describe('cameraFocusHelper', () => {
  it('computes identical centroid, radius, and area-weighted normal for indexed and non-indexed ROIs', () => {
    const roi = makeRegion('test-roi', [0, 1]);
    const indexedBounds = computeRoiSpatialBounds(roi, makeDownwardQuadMesh(true));
    const nonIndexedBounds = computeRoiSpatialBounds(roi, makeDownwardQuadMesh(false));

    for (const bounds of [indexedBounds, nonIndexedBounds]) {
      assert.ok(Math.abs(bounds.centroid.x - 10) < 1e-4);
      assert.ok(Math.abs(bounds.centroid.y - 10) < 1e-4);
      assert.ok(Math.abs(bounds.centroid.z - 30) < 1e-4);
      assert.ok(bounds.normal.z < -0.99, `Expected downward normal, got ${bounds.normal.z}`);
      assert.ok(bounds.radius >= 14.0 && bounds.radius <= 14.2, `Expected radius ~14.14mm, got ${bounds.radius}`);
    }

    assert.ok(indexedBounds.centroid.distanceTo(nonIndexedBounds.centroid) < 1e-5);
    assert.ok(Math.abs(indexedBounds.radius - nonIndexedBounds.radius) < 1e-5);
    assert.ok(indexedBounds.normal.distanceTo(nonIndexedBounds.normal) < 1e-5);
  });

  it('respects mesh.matrixWorld transform and handles empty ROI faceIds safely', () => {
    const mesh = makeDownwardQuadMesh(true);
    mesh.position.set(100, -50, 10);
    mesh.updateMatrixWorld(true);

    const bounds = computeRoiSpatialBounds(makeRegion('translated-roi', [0, 1]), mesh);
    assert.ok(Math.abs(bounds.centroid.x - 110) < 1e-4);
    assert.ok(Math.abs(bounds.centroid.y - (-40)) < 1e-4);
    assert.ok(Math.abs(bounds.centroid.z - 40) < 1e-4);

    const emptyBounds = computeRoiSpatialBounds(makeRegion('empty-roi', []), mesh);
    assert.ok(emptyBounds.radius > 0);
    assert.ok(Number.isFinite(emptyBounds.centroid.x));
  });

  it('selects worm-eye direction for downward overhangs and avoids occluded sightlines', () => {
    const mesh = makeDownwardQuadMesh(true);
    const targetCenter = new THREE.Vector3(10, 10, 30);
    const targetNormal = new THREE.Vector3(0, 0, -1);

    for (const isOrtho of [false, true]) {
      const dir = findOptimalViewingDirection(targetCenter, targetNormal, 50.0, mesh, isOrtho);
      assert.ok(dir.z < 0, `Expected underside viewing direction (isOrtho=${isOrtho}), got z=${dir.z}`);
    }

    // Place a wide blocking plate directly underneath at Z=10 to occlude straight-down view
    const blockerMesh = new THREE.Mesh(new THREE.BoxGeometry(200, 200, 2));
    blockerMesh.position.set(10, 10, 10);
    blockerMesh.userData.thumbnailTintTarget = 'modelMesh';
    blockerMesh.updateMatrixWorld(true);

    const scene = new THREE.Scene();
    scene.add(mesh);
    scene.add(blockerMesh);

    const unblockedDir = findOptimalViewingDirection(targetCenter, targetNormal, 50.0, mesh, false, scene);
    assert.ok(
      unblockedDir.z > -0.95,
      `Expected occlusion check to avoid straight-down blocked direction, got z=${unblockedDir.z}`,
    );
  });

  it('animateFocusToRoi and animateRestoreCamera transition and restore PerspectiveCamera', async () => {
    const mesh = makeDownwardQuadMesh(true);
    const regions = [makeRegion('roi-focus', [0, 1])];
    const camera = new THREE.PerspectiveCamera(50, 1.0, 0.1, 1000);
    camera.position.set(0, -120, 80);
    const { controls, getUpdateCount } = makeMockControls(new THREE.Vector3(0, 0, 0));

    const animatingRef = { current: false };
    const preFocusPositionRef = { current: null as THREE.Vector3 | null };
    const preFocusTargetRef = { current: null as THREE.Vector3 | null };
    const preFocusZoomRef = { current: null as number | null };

    await runWithRaf(
      () =>
        animateFocusToRoi({
          regionId: 'roi-focus',
          regions,
          mesh,
          camera,
          controls,
          animatingRef,
          preFocusPositionRef,
          preFocusTargetRef,
          preFocusZoomRef,
          durationMs: 5,
        }),
      () => !animatingRef.current,
    );

    assert.ok(preFocusPositionRef.current);
    assert.ok(preFocusTargetRef.current);
    assert.ok(getUpdateCount() > 0);
    assert.ok(controls.target.distanceTo(new THREE.Vector3(10, 10, 30)) < 0.5);

    await runWithRaf(
      () =>
        animateRestoreCamera({
          camera,
          controls,
          animatingRef,
          preFocusPositionRef,
          preFocusTargetRef,
          preFocusZoomRef,
          durationMs: 5,
        }),
      () => !animatingRef.current,
    );

    assert.ok(camera.position.distanceTo(new THREE.Vector3(0, -120, 80)) < 0.5);
    assert.ok(controls.target.distanceTo(new THREE.Vector3(0, 0, 0)) < 0.5);
    assert.equal(preFocusPositionRef.current, null);
    assert.equal(preFocusTargetRef.current, null);
    assert.equal(preFocusZoomRef.current, null);
  });

  it('animateFocusToRoi and animateRestoreCamera update and restore OrthographicCamera zoom', async () => {
    const mesh = makeDownwardQuadMesh(false);
    const regions = new Map<string, PaintRegion>([['roi-ortho', makeRegion('roi-ortho', [0, 1])]]);

    const camera = new THREE.OrthographicCamera(-100, 100, 100, -100, 0.1, 1000);
    camera.position.set(50, 50, 150);
    camera.zoom = 1.0;
    camera.updateProjectionMatrix();

    const { controls } = makeMockControls(new THREE.Vector3(0, 0, 0));
    const animatingRef = { current: false };
    const preFocusPositionRef = { current: null as THREE.Vector3 | null };
    const preFocusTargetRef = { current: null as THREE.Vector3 | null };
    const preFocusZoomRef = { current: null as number | null };

    await runWithRaf(
      () =>
        animateFocusToRoi({
          regionId: 'roi-ortho',
          regions,
          mesh,
          camera,
          controls,
          animatingRef,
          preFocusPositionRef,
          preFocusTargetRef,
          preFocusZoomRef,
          durationMs: 5,
        }),
      () => !animatingRef.current,
    );

    assert.equal(preFocusZoomRef.current, 1.0);
    assert.notEqual(camera.zoom, 1.0);
    assert.ok(controls.target.distanceTo(new THREE.Vector3(10, 10, 30)) < 0.5);

    await runWithRaf(
      () =>
        animateRestoreCamera({
          camera,
          controls,
          animatingRef,
          preFocusPositionRef,
          preFocusTargetRef,
          preFocusZoomRef,
          durationMs: 5,
        }),
      () => !animatingRef.current,
    );

    assert.ok(Math.abs(camera.zoom - 1.0) < 1e-3);
    assert.ok(camera.position.distanceTo(new THREE.Vector3(50, 50, 150)) < 0.5);
    assert.equal(preFocusZoomRef.current, null);
  });

  it('animateFocusToWorldPoint smoothly flies Perspective and Orthographic cameras to a failure point', async () => {
    const targetPoint = new THREE.Vector3(25, -15, 42);

    // Perspective
    const pCam = new THREE.PerspectiveCamera(50, 1.0, 0.1, 1000);
    pCam.position.set(0, -100, 80);
    const { controls: pControls } = makeMockControls(new THREE.Vector3(0, 0, 0));
    const pAnim = { current: false };

    await runWithRaf(
      () =>
        animateFocusToWorldPoint(targetPoint, pCam, pControls, {
          zoomDistanceMm: 35,
          durationMs: 5,
          animatingRef: pAnim,
        }),
      () => !pAnim.current,
    );

    assert.ok(pControls.target.distanceTo(targetPoint) < 0.5);
    assert.ok(Math.abs(pCam.position.distanceTo(targetPoint) - 35) < 1.0);

    // Orthographic
    const oCam = new THREE.OrthographicCamera(-100, 100, 100, -100, 0.1, 1000);
    oCam.position.set(40, -60, 100);
    oCam.zoom = 1.0;
    oCam.updateProjectionMatrix();
    const { controls: oControls } = makeMockControls(new THREE.Vector3(0, 0, 0));
    const oAnim = { current: false };

    await runWithRaf(
      () =>
        animateFocusToWorldPoint(targetPoint, oCam, oControls, {
          zoomDistanceMm: 45,
          durationMs: 5,
          animatingRef: oAnim,
        }),
      () => !oAnim.current,
    );

    assert.ok(oControls.target.distanceTo(targetPoint) < 0.5);
    assert.notEqual(oCam.zoom, 1.0, 'Expected orthographic zoom updated on world-point fly-to');
  });

  it('registers, retrieves, and unregisters active viewport context cleanly without globals', () => {
    const mesh = makeDownwardQuadMesh(true);
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
    const { controls } = makeMockControls();

    const dispose = registerPainterViewportContext('model-ctx-1', {
      modelId: 'model-ctx-1',
      mesh,
      camera,
      controls,
    });

    const fetched = getPainterViewportContext('model-ctx-1');
    assert.ok(fetched);
    assert.equal(fetched.mesh, mesh);
    assert.equal(getPainterViewportContext()?.modelId, 'model-ctx-1');

    dispose();
    assert.equal(getPainterViewportContext('model-ctx-1'), null);
    unregisterPainterViewportContext('model-ctx-1');
  });
});
