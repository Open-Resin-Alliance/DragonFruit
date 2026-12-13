import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as THREE from 'three';
import type { PaintRegion } from '../core/types';
import {
  buildOverhangMaskGeometry,
  createHoverBufferPool,
  disposeHoverBufferPool,
  disposeSharedPositionGeometry,
  populateHoverPool,
} from '../viewport/overlayBufferPool';
import { computeRegionHudMetrics } from '../viewport/roiMetrics';
import {
  clearViewportTransientState,
  getPainterHoverSeq,
  getPainterHoverSnapshot,
  getPainterHudScreenPos,
  requestRoiListFocus,
  resetTransientPainterModes,
  setNewSeamLock,
  setOverhangPromoteMode,
  setPainterHoverState,
  setPainterHudScreenPos,
  subscribePainterHover,
  subscribePainterHudScreenPos,
  subscribeTransientSelector,
} from '../viewport/viewportHoverState';
import {
  isViewportCameraMoving,
  resetViewportCameraMotionForTests,
} from '../viewport/viewportCameraMotion';

function makeMixedOrientationMesh(indexed: boolean): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (indexed) {
    // Face 0: downward normal (0, 0, -1) at Z = 20
    // Face 1: upward normal (0, 0, +1) at Z = 30
    // Face 2: vertical normal (+1, 0, 0) at X = 10
    const positions = new Float32Array([
      // Face 0 (0,1,2) -> e1=(0,10,0), e2=(10,0,0), e1xe2=(0,0,-100) => (0,0,-1)
      0, 0, 20,
      0, 10, 20,
      10, 0, 20,
      // Face 1 (3,4,5) -> e1=(10,0,0), e2=(0,10,0), e1xe2=(0,0,+100) => (0,0,+1)
      0, 0, 30,
      10, 0, 30,
      0, 10, 30,
      // Face 2 (6,7,8) -> e1=(0,10,0), e2=(0,0,10), e1xe2=(+100,0,0) => (+1,0,0)
      10, 0, 0,
      10, 10, 0,
      10, 0, 10,
    ]);
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  } else {
    const positions = new Float32Array([
      // Face 0: downward normal (0, 0, -1)
      0, 0, 20,   0, 10, 20,  10, 0, 20,
      // Face 1: upward normal (0, 0, +1)
      0, 0, 30,   10, 0, 30,  0, 10, 30,
      // Face 2: vertical normal (+1, 0, 0)
      10, 0, 0,   10, 10, 0,  10, 0, 10,
    ]);
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  }
  geom.computeVertexNormals();
  return geom;
}

describe('P1: Zero-React-render hover, field selector isolation & O(1) ROI metrics', () => {
  afterEach(() => {
    clearViewportTransientState();
    resetTransientPainterModes();
    setNewSeamLock(false);
    setPainterHoverState(null);
    setPainterHudScreenPos(0, 0);
  });

  it('delivers 0 notifications to unrelated transient selectors across 100 hover & HUD screen-pos updates', () => {
    let promoteHits = 0;
    let focusSeqHits = 0;
    let lassoHits = 0;
    let seamLockHits = 0;
    let hoverHits = 0;
    let hudPosHits = 0;

    const unsubPromote = subscribeTransientSelector((s) => s.overhangPromoteMode, () => { promoteHits++; });
    const unsubFocus = subscribeTransientSelector((s) => s.roiListFocusSeq, () => { focusSeqHits++; });
    const unsubLasso = subscribeTransientSelector((s) => s.lasso !== null, () => { lassoHits++; });
    const unsubSeam = subscribeTransientSelector((s) => s.newSeamLock, () => { seamLockHits++; });
    const unsubHover = subscribePainterHover(() => { hoverHits++; });
    const unsubHud = subscribePainterHudScreenPos(() => { hudPosHits++; });

    try {
      const startSeq = getPainterHoverSeq();
      for (let i = 1; i <= 100; i++) {
        setPainterHoverState({
          modelId: 'model-1',
          faceIds: [i % 10],
          point: new THREE.Vector3(i, i * 0.5, 1),
          faceIndex: i % 10,
        });
        setPainterHudScreenPos(100 + i, 200 + i);
      }

      assert.equal(promoteHits, 0, 'overhangPromoteMode selector must get 0 notifications on hover/HUD moves');
      assert.equal(focusSeqHits, 0, 'roiListFocusSeq selector must get 0 notifications on hover/HUD moves');
      assert.equal(lassoHits, 0, 'hasAnyLassoPreview selector must get 0 notifications on hover/HUD moves');
      assert.equal(seamLockHits, 0, 'newSeamLock selector must get 0 notifications on hover/HUD moves');

      assert.equal(hoverHits, 100, 'imperative hover channel must receive all 100 updates');
      assert.equal(getPainterHoverSeq(), startSeq + 100);
      assert.equal(getPainterHoverSnapshot('model-1')?.faceIndex, 0);

      assert.equal(hudPosHits, 100, 'imperative HUD screen pos channel must receive all 100 updates');
      assert.deepEqual(getPainterHudScreenPos(), { x: 200, y: 300 });

      // Changing one transient field only notifies that field's selector
      setOverhangPromoteMode(true);
      assert.equal(promoteHits, 1);
      assert.equal(focusSeqHits, 0);
      assert.equal(lassoHits, 0);
      assert.equal(seamLockHits, 0);

      requestRoiListFocus();
      assert.equal(promoteHits, 1);
      assert.equal(focusSeqHits, 1);
      assert.equal(lassoHits, 0);
    } finally {
      unsubPromote();
      unsubFocus();
      unsubLasso();
      unsubSeam();
      unsubHover();
      unsubHud();
    }
  });

  it('returns O(1) cached surfaceAreaMm2 and meanOverhangDeg from computeRegionHudMetrics without face iteration', () => {
    // Empty geometry with 0 faces proves no geometry traversal occurred when cached metrics exist
    const emptyMesh = new THREE.Mesh(new THREE.BufferGeometry());
    const cachedRegion: PaintRegion = {
      id: 'roi-cached',
      modelId: 'm1',
      name: 'Cached',
      slotId: 1,
      visible: true,
      locked: false,
      faceIds: new Set([0, 1, 2, 3, 4]),
      subTriangleCount: 5,
      surfaceAreaMm2: 123.45,
      meanOverhangDeg: 27.5,
      createdAt: 1,
    };

    const metrics = computeRegionHudMetrics(emptyMesh, cachedRegion);
    assert.equal(metrics.faceCount, 5);
    assert.equal(metrics.surfaceAreaMm2, 123.45);
    assert.equal(metrics.meanOverhangAngleDeg, 27.5);
    emptyMesh.geometry.dispose();

    // Fallback: when meanOverhangDeg is absent, computes from mesh geometry
    const geom = makeMixedOrientationMesh(true);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const uncachedRegion: PaintRegion = {
      id: 'roi-uncached',
      modelId: 'm1',
      name: 'Uncached',
      slotId: 1,
      visible: true,
      locked: false,
      faceIds: new Set([0]),
      subTriangleCount: 1,
      surfaceAreaMm2: 0,
      createdAt: 1,
    };
    const fallback = computeRegionHudMetrics(mesh, uncachedRegion);
    assert.equal(fallback.faceCount, 1);
    assert.ok(Math.abs(fallback.surfaceAreaMm2 - 50) < 1e-4, `expected area 50, got ${fallback.surfaceAreaMm2}`);
    assert.ok(Math.abs(fallback.meanOverhangAngleDeg - 0) < 1e-4, `expected overhang 0 deg, got ${fallback.meanOverhangAngleDeg}`);
    geom.dispose();
  });
});

describe('P3: Zero-copy shared-VBO Uint32 indexed HoverBufferPool & Overhang mask', () => {
  it('shares baseGeometry position VBO and populates exact Uint32 indices + updateRanges for indexed and non-indexed meshes', () => {
    for (const indexed of [true, false]) {
      const baseGeom = makeMixedOrientationMesh(indexed);
      const basePos = baseGeom.getAttribute('position');
      const pool = createHoverBufferPool(3);

      const count = populateHoverPool(pool, baseGeom, [0, 2, 999]);
      assert.equal(count, 6);
      assert.equal(pool.geometry.getAttribute('position'), basePos, `expected zero-copy shared position VBO (indexed=${indexed})`);
      assert.ok(pool.indexAttr instanceof THREE.Uint32BufferAttribute);
      assert.ok(pool.indexAttr.count >= 6);
      assert.equal(pool.geometry.drawRange.count, 6);
      assert.equal(pool.indexAttr.updateRanges.length, 1);
      assert.deepEqual(pool.indexAttr.updateRanges[0], { start: 0, count: 6 });

      const indices = Array.from((pool.indexAttr.array as Uint32Array).subarray(0, 6));
      assert.deepEqual(indices, [0, 1, 2, 6, 7, 8]);

      // Build overhang mask (threshold 45 deg -> only face 0 with downward normal (0,0,-1))
      const overhangGeom = buildOverhangMaskGeometry(baseGeom, 45);
      assert.ok(overhangGeom !== null);
      assert.equal(overhangGeom!.getAttribute('position'), basePos, 'overhang mask must share baseGeometry position VBO');
      const ovIdx = overhangGeom!.getIndex();
      assert.ok(ovIdx instanceof THREE.Uint32BufferAttribute);
      assert.equal(ovIdx!.count, 3);
      assert.deepEqual(Array.from(ovIdx!.array as Uint32Array), [0, 1, 2]);

      // Rotated 180 deg around X flips face 1 (0,0,+1) to (0,0,-1)
      const flipX = new THREE.Matrix4().makeRotationX(Math.PI);
      const flippedOverhang = buildOverhangMaskGeometry(baseGeom, 45, flipX);
      assert.ok(flippedOverhang !== null);
      assert.deepEqual(Array.from(flippedOverhang!.getIndex()!.array as Uint32Array), [3, 4, 5]);

      disposeHoverBufferPool(pool);
      disposeSharedPositionGeometry(overhangGeom);
      disposeSharedPositionGeometry(flippedOverhang);
      baseGeom.dispose();
    }
  });

  it('CRITICAL DISPOSAL GUARD: deletes shared position/normal attributes BEFORE calling BufferGeometry.dispose()', () => {
    const baseGeom = makeMixedOrientationMesh(true);
    const basePos = baseGeom.getAttribute('position');
    const basePosCopy = new Float32Array(basePos.array as Float32Array);

    const pool = createHoverBufferPool(6);
    populateHoverPool(pool, baseGeom, [0, 1]);
    assert.equal(pool.geometry.getAttribute('position'), basePos);

    let poolPosDuringDispose: unknown = 'not-called';
    let poolNormDuringDispose: unknown = 'not-called';
    const origPoolDispose = pool.geometry.dispose.bind(pool.geometry);
    pool.geometry.dispose = () => {
      poolPosDuringDispose = pool.geometry.getAttribute('position');
      poolNormDuringDispose = pool.geometry.getAttribute('normal');
      origPoolDispose();
    };

    disposeHoverBufferPool(pool);
    assert.equal(poolPosDuringDispose, undefined, 'position attribute MUST be deleted BEFORE pool.geometry.dispose()');
    assert.equal(poolNormDuringDispose, undefined, 'normal attribute MUST be deleted BEFORE pool.geometry.dispose()');
    assert.equal(pool.geometry.getAttribute('position'), undefined);
    assert.equal(baseGeom.getAttribute('position'), basePos, 'baseGeometry position attribute must remain intact');
    assert.deepEqual(Array.from(baseGeom.getAttribute('position').array as Float32Array), Array.from(basePosCopy));

    const overhangGeom = buildOverhangMaskGeometry(baseGeom, 45)!;
    assert.equal(overhangGeom.getAttribute('position'), basePos);

    let ovPosDuringDispose: unknown = 'not-called';
    let ovNormDuringDispose: unknown = 'not-called';
    const origOvDispose = overhangGeom.dispose.bind(overhangGeom);
    overhangGeom.dispose = () => {
      ovPosDuringDispose = overhangGeom.getAttribute('position');
      ovNormDuringDispose = overhangGeom.getAttribute('normal');
      origOvDispose();
    };

    disposeSharedPositionGeometry(overhangGeom);
    assert.equal(ovPosDuringDispose, undefined, 'position attribute MUST be deleted BEFORE overhangGeom.dispose()');
    assert.equal(ovNormDuringDispose, undefined, 'normal attribute MUST be deleted BEFORE overhangGeom.dispose()');
    assert.equal(overhangGeom.getAttribute('position'), undefined);
    assert.equal(baseGeom.getAttribute('position'), basePos, 'baseGeometry position attribute must remain intact after overhang disposal');

    baseGeom.dispose();
  });
});

describe('O3: viewportCameraMotion singleton tracks navigation and damped coast', () => {
  it('sets moving on orbit/spacemouse start, honors resumeAfterMs delay, and clears on timeout or blur', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const mockWindow = new EventTarget();
    (globalThis as { window?: unknown }).window = mockWindow;
    resetViewportCameraMotionForTests();
    try {
      assert.equal(isViewportCameraMoving(), false);

      mockWindow.dispatchEvent(new Event('picking-orbit-start'));
      assert.equal(isViewportCameraMoving(), true);

      mockWindow.dispatchEvent(new CustomEvent('picking-orbit-end', { detail: { resumeAfterMs: 40 } }));
      assert.equal(isViewportCameraMoving(), true, 'must stay true through resumeAfterMs coast window');

      await new Promise((r) => setTimeout(r, 70));
      assert.equal(isViewportCameraMoving(), false, 'must clear after resumeAfterMs expires');

      mockWindow.dispatchEvent(new Event('spacemouse-navigation-start'));
      assert.equal(isViewportCameraMoving(), true);
      mockWindow.dispatchEvent(new Event('blur'));
      assert.equal(isViewportCameraMoving(), false, 'blur must clear motion state immediately');
    } finally {
      resetViewportCameraMotionForTests();
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
