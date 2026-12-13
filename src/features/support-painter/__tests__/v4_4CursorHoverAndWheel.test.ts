import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { setModelNodeGeometries } from '@/supports/autoSupport/meshStore';
import {
  clearClipAwareRaycastCache,
  intersectMeshClipAwareFirst,
  raycastMeshDirect,
} from '../brushes/clipAwareRaycast';
import { DEFAULT_BRUSH_SETTINGS } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import {
  applyCanvasCursor,
  createDynamicLineGeometry,
  hidePreviewOverlays,
  resolvePainterCanvasCursor,
  updateChalkRubberBand,
  updateLassoRubberBands,
} from '../viewport/cursorPreviewHelpers';
import { handleSupportPainterWheelEvent } from '../viewport/strokeSamplingHelpers';
import {
  CAMERA_WORLD_TRANSLATION_EPS,
  syncAndDiffCameraMatrices,
} from '../viewport/cursorReticleMath';
import {
  getPainterLiveClientPointer,
  setPainterLiveClientPointer,
} from '../viewport/viewportHoverState';

function makeQuadGeometry(z: number): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        -5, -5, z, 5, -5, z, 5, 5, z,
        -5, -5, z, 5, 5, z, -5, 5, z,
      ]),
      3,
    ),
  );
  geom.computeVertexNormals();
  return geom;
}

describe('V4.4-C1: Float64 camera diff, direct BVH raycast, imperative rubber-bands, CSS cursor & wheel priority', () => {
  afterEach(() => {
    clearClipAwareRaycastCache();
    setPainterLiveClientPointer(0, 0, false);
    useSupportPainterStore.getState().updateBrush({ ...DEFAULT_BRUSH_SETTINGS });
  });

  it('syncAndDiffCameraMatrices eliminates Float32 quantization lockout and OrbitControls sub-2um damping tail (RC-1, RC-3)', () => {
    const cam = new THREE.PerspectiveCamera(45, 1.6, 0.1, 2000);
    cam.position.set(187.3456789, -243.9123456, 312.654321);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    // Frame 1: seed Float64Array snapshot -> changed === false
    const f1 = syncAndDiffCameraMatrices(null, cam.matrixWorld.elements, true);
    assert.ok(f1.next instanceof Float64Array);
    assert.equal(f1.changed, false);

    // Frame 2..5: stationary camera at >180mm distance -> changed === false (Float32 ULP would fail here!)
    for (let i = 0; i < 4; i++) {
      const fStay = syncAndDiffCameraMatrices(f1.next, cam.matrixWorld.elements, true);
      assert.equal(fStay.changed, false, `stationary frame ${i + 2} must report changed === false`);
    }

    // Sub-2um OrbitControls exponential damping tail (+0.0008 mm < 2e-3) -> changed === false
    cam.position.x += 0.0008;
    cam.updateMatrixWorld(true);
    const fDamp = syncAndDiffCameraMatrices(f1.next, cam.matrixWorld.elements, true);
    assert.equal(CAMERA_WORLD_TRANSLATION_EPS, 2e-3);
    assert.equal(fDamp.changed, false, 'sub-2um damping tail must report changed === false');

    // Genuine motion (+0.05 mm) -> changed === true, then settles in 1 frame
    cam.position.z += 0.05;
    cam.updateMatrixWorld(true);
    const fMove = syncAndDiffCameraMatrices(fDamp.next, cam.matrixWorld.elements, true);
    assert.equal(fMove.changed, true, 'genuine 0.05mm motion must report changed === true');
    const fSettle = syncAndDiffCameraMatrices(fMove.next, cam.matrixWorld.elements, true);
    assert.equal(fSettle.changed, false, 'stationary frame immediately after motion must settle in 1 frame');

    // Projection matrix uses 1e-5 epsilon
    const p1 = syncAndDiffCameraMatrices(null, cam.projectionMatrix.elements, false);
    assert.equal(p1.changed, false);
    cam.fov = 46;
    cam.updateProjectionMatrix();
    const p2 = syncAndDiffCameraMatrices(p1.next, cam.projectionMatrix.elements, false);
    assert.equal(p2.changed, true);
    const p3 = syncAndDiffCameraMatrices(p2.next, cam.projectionMatrix.elements, false);
    assert.equal(p3.changed, false);
  });

  it('raycastMeshDirect bypasses StlMesh noop raycast shim and honors modelGeometryOf swap (RC-4)', () => {
    const drawnGeom = makeQuadGeometry(2);
    const ownGeom = makeQuadGeometry(10);
    const mesh = new THREE.Mesh(drawnGeom, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    mesh.updateMatrixWorld(true);

    // Simulate StlMesh temporary R3F-disable shim during post-orbit suppression
    mesh.raycast = () => undefined;
    setModelNodeGeometries(mesh, { raycast: ownGeom });

    const raycaster = new THREE.Raycaster(new THREE.Vector3(0.5, -0.5, 25), new THREE.Vector3(0, 0, -1), 0.1, 200);
    try {
      const directHits = raycastMeshDirect(raycaster, mesh);
      assert.equal(directHits.length, 1, 'raycastMeshDirect must hit despite mesh.raycast noop shim');
      assert.ok(Math.abs(directHits[0].point.z - 10) < 1e-3, 'must raycast against own modelGeometryOf at Z=10');
      assert.equal(mesh.geometry, drawnGeom, 'must restore drawn mesh.geometry in finally');

      const firstHit = intersectMeshClipAwareFirst(raycaster, mesh, null, null);
      assert.ok(firstHit && Math.abs(firstHit.point.z - 10) < 1e-3);
      assert.equal(mesh.geometry, drawnGeom);

      // Invisible mesh returns empty hits without throwing
      mesh.visible = false;
      assert.deepEqual(raycastMeshDirect(raycaster, mesh), []);
    } finally {
      setModelNodeGeometries(mesh, null);
      drawnGeom.dispose();
      ownGeom.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });

  it('updates Chalk Line and Lasso imperative rubber-band buffers without React state and hides on !hit (RC-8)', () => {
    const chalkLine = new THREE.Line(createDynamicLineGeometry(2), new THREE.LineDashedMaterial());
    const lassoPoly = new THREE.Line(createDynamicLineGeometry(2), new THREE.LineBasicMaterial());
    const lassoClose = new THREE.Line(createDynamicLineGeometry(2), new THREE.LineDashedMaterial());
    chalkLine.visible = false;
    lassoPoly.visible = false;
    lassoClose.visible = false;

    try {
      const anchor = new THREE.Vector3(1, 2, 3);
      const hover = new THREE.Vector3(4, 5, 6);
      updateChalkRubberBand(chalkLine, anchor, hover);
      assert.equal(chalkLine.visible, true);
      assert.equal(chalkLine.geometry.drawRange.count, 2);
      const chalkArr = (chalkLine.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
      assert.deepEqual(Array.from(chalkArr.slice(0, 6)), [1, 2, 3, 4, 5, 6]);

      // Grow capacity dynamically when lasso exceeds initial 2 vertices
      const pts = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(2, 0, 0), new THREE.Vector3(2, 2, 0)];
      updateLassoRubberBands(lassoPoly, lassoClose, pts, hover);
      assert.equal(lassoPoly.visible, true);
      assert.equal(lassoPoly.geometry.drawRange.count, 4);
      assert.equal(lassoClose.visible, true);
      assert.equal(lassoClose.geometry.drawRange.count, 2);

      // Cursor off-mesh (!hit) hides rubber-bands immediately
      hidePreviewOverlays(chalkLine, lassoPoly, lassoClose);
      assert.equal(chalkLine.visible, false);
      assert.equal(lassoPoly.visible, false);
      assert.equal(lassoClose.visible, false);
    } finally {
      chalkLine.geometry.dispose(); (chalkLine.material as THREE.Material).dispose();
      lassoPoly.geometry.dispose(); (lassoPoly.material as THREE.Material).dispose();
      lassoClose.geometry.dispose(); (lassoClose.material as THREE.Material).dispose();
    }
  });

  it('resolvePainterCanvasCursor & applyCanvasCursor map every mode accurately with zero redundant DOM writes', () => {
    const base = {
      activeDrag: false, toolMode: 'paint' as const, eyedropperActive: false, overhangPromoteMode: false,
      overMesh: true, activeSlotLocked: false, ephemeralEraseHeld: false,
      hoveringValidOverhang: false, hoveringPaintedRoi: false,
    };
    assert.equal(resolvePainterCanvasCursor(base), 'crosshair');
    assert.equal(resolvePainterCanvasCursor({ ...base, overMesh: false }), 'default');
    assert.equal(resolvePainterCanvasCursor({ ...base, activeSlotLocked: true }), 'not-allowed');
    assert.equal(resolvePainterCanvasCursor({ ...base, activeSlotLocked: true, ephemeralEraseHeld: true }), 'crosshair');
    assert.equal(resolvePainterCanvasCursor({ ...base, activeDrag: true }), '');
    assert.equal(resolvePainterCanvasCursor({ ...base, toolMode: 'select', hoveringPaintedRoi: true }), 'pointer');
    assert.equal(resolvePainterCanvasCursor({ ...base, toolMode: 'select', hoveringPaintedRoi: false }), 'default');
    assert.equal(resolvePainterCanvasCursor({ ...base, toolMode: 'eyedropper', overMesh: false }), 'crosshair');
    assert.equal(resolvePainterCanvasCursor({ ...base, eyedropperActive: true, overMesh: false }), 'crosshair');
    assert.equal(resolvePainterCanvasCursor({ ...base, overhangPromoteMode: true, hoveringValidOverhang: true }), 'pointer');
    assert.equal(resolvePainterCanvasCursor({ ...base, overhangPromoteMode: true, hoveringValidOverhang: false }), 'crosshair');

    let writes = 0;
    let cur = '';
    const fakeCanvas = {
      style: {
        get cursor() { return cur; },
        set cursor(v: string) { writes++; cur = v; },
      },
    } as unknown as HTMLCanvasElement;
    const lastRef = { current: '' };
    applyCanvasCursor(fakeCanvas, 'crosshair', lastRef);
    applyCanvasCursor(fakeCanvas, 'crosshair', lastRef);
    assert.equal(writes, 1, 'duplicate cursor must not write to canvas.style.cursor');
    applyCanvasCursor(fakeCanvas, 'not-allowed', lastRef);
    assert.equal(writes, 2);
    assert.equal(cur, 'not-allowed');

    setPainterLiveClientPointer(320, 240, true);
    assert.deepEqual(getPainterLiveClientPointer(), { x: 320, y: 240, onCanvas: true });
  });

  it('window capture-phase wheel intercepts Shift+Wheel & Ctrl+Shift+Wheel before parent container while letting plain wheel zoom (RC-6)', () => {
    const store = useSupportPainterStore.getState();
    store.updateBrush({ ...DEFAULT_BRUSH_SETTINGS, shape: 'circle', radiusMm: 2.0 });

    const canvas = { contains: (n: Node | null) => n === (canvas as unknown as Node) } as unknown as HTMLCanvasElement;
    const sidebar = {} as unknown as Node;

    const captureChain: Array<(e: WheelEvent) => void> = [];
    let parentContainerSawWheel = 0;

    // 1. Window capture listener registered first (Support Painter)
    captureChain.push((e) => { handleSupportPainterWheelEvent(e, canvas); });
    // 2. Parent containerRef capture listener (SceneCanvas zoom)
    captureChain.push(() => { parentContainerSawWheel++; });

    const dispatchCaptureWheel = (opts: { target: unknown; deltaY: number; shiftKey?: boolean; ctrlKey?: boolean }) => {
      let stopped = false;
      let prevented = false;
      const evt = {
        target: opts.target,
        deltaY: opts.deltaY,
        shiftKey: Boolean(opts.shiftKey),
        ctrlKey: Boolean(opts.ctrlKey),
        metaKey: false,
        altKey: false,
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
      } as unknown as WheelEvent;
      for (const listener of captureChain) {
        if (stopped) break;
        listener(evt);
      }
      return { stopped, prevented };
    };

    // Shift+Wheel on canvas adjusts brush radius and stops propagation BEFORE SceneCanvas container sees it
    const r1 = dispatchCaptureWheel({ target: canvas, deltaY: -100, shiftKey: true });
    assert.equal(r1.prevented, true);
    assert.equal(r1.stopped, true);
    assert.equal(parentContainerSawWheel, 0, 'parent SceneCanvas capture listener must NOT receive Shift+Wheel');
    assert.ok(useSupportPainterStore.getState().brush.radiusMm > 2.0);

    // Ctrl+Shift+Wheel on stamp2d rotates stamp and stops propagation
    store.updateBrush({ shape: 'stamp2d', stampRotationDeg: 0 });
    const r2 = dispatchCaptureWheel({ target: canvas, deltaY: -100, shiftKey: true, ctrlKey: true });
    assert.equal(r2.prevented, true);
    assert.equal(r2.stopped, true);
    assert.equal(parentContainerSawWheel, 0);
    assert.notEqual(useSupportPainterStore.getState().brush.stampRotationDeg, 0);

    // Plain unmodified Wheel on canvas passes straight through to parent SceneCanvas zoom
    const r3 = dispatchCaptureWheel({ target: canvas, deltaY: -100 });
    assert.equal(r3.prevented, false);
    assert.equal(r3.stopped, false);
    assert.equal(parentContainerSawWheel, 1, 'plain wheel must propagate to parent SceneCanvas zoom');

    // Shift+Wheel outside canvas (e.g. sidebar) is ignored by Support Painter
    const r4 = dispatchCaptureWheel({ target: sidebar, deltaY: -100, shiftKey: true });
    assert.equal(r4.stopped, false);
    assert.equal(parentContainerSawWheel, 2);
  });
});
