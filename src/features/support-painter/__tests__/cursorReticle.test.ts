import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { SmartFillHoverCache } from '../brushes/smartFillHoverCache';
import { DEFAULT_BRUSH_SETTINGS, type BrushShape } from '../core/types';
import { computeCursorHoverFaces } from '../viewport/SupportPainterCursor';
import {
  AREA_CENTER_DOT_RADIUS_PX,
  MAX_WORLD_RADIUS_MM,
  MIN_WORLD_RADIUS_MM,
  POINT_RETICLE_RADIUS_PX,
  applyBillboardOrientation,
  computeScreenSpaceLocalRadius,
  isPointReticleShape,
  updateCursorNodes,
} from '../viewport/cursorReticleMath';

function makeScaledMesh(scale: number | [number, number, number] = 1): THREE.Mesh {
  const mesh = new THREE.Mesh();
  if (Array.isArray(scale)) mesh.scale.set(scale[0], scale[1], scale[2]);
  else mesh.scale.setScalar(scale);
  mesh.updateMatrixWorld(true);
  return mesh;
}

describe('SupportPainterCursor screen-space reticle math', () => {
  it('exports expected reticle pixel and world-mm clamp constants', () => {
    assert.equal(POINT_RETICLE_RADIUS_PX, 5.5);
    assert.equal(AREA_CENTER_DOT_RADIUS_PX, 2.5);
    assert.equal(MIN_WORLD_RADIUS_MM, 0.04);
    assert.equal(MAX_WORLD_RADIUS_MM, 15.0);
  });

  it('classifies point reticle shapes vs area/volumetric brush shapes', () => {
    const pointShapes: BrushShape[] = ['smartFill', 'extraFill', 'facet', 'lasso'];
    const areaShapes: BrushShape[] = ['circle', 'sphere', 'chalkLine'];

    for (const shape of pointShapes) {
      assert.equal(isPointReticleShape(shape), true, `expected ${shape} to use point reticle`);
    }
    for (const shape of areaShapes) {
      assert.equal(isPointReticleShape(shape), false, `expected ${shape} NOT to use point reticle`);
    }
  });

  it('scales world radius linearly with camera distance in Perspective mode to hold constant 5.5 CSS px', () => {
    const mesh = makeScaledMesh(1);
    const hitPoint = new THREE.Vector3(0, 0, 0);
    const viewportHeightPx = 1000;
    const camera = new THREE.PerspectiveCamera(50, 1.6, 0.1, 2000);

    camera.position.set(0, 0, 100);
    camera.lookAt(hitPoint);
    camera.updateMatrixWorld(true);
    const rAt100 = computeScreenSpaceLocalRadius(camera, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh);

    const expectedAt100 = (2 * 100 * Math.tan(THREE.MathUtils.degToRad(50) * 0.5) / viewportHeightPx) * POINT_RETICLE_RADIUS_PX;
    assert.ok(Math.abs(rAt100 - expectedAt100) < 1e-6);

    camera.position.set(0, 0, 200);
    camera.updateMatrixWorld(true);
    const rAt200 = computeScreenSpaceLocalRadius(camera, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh);

    // Doubling camera distance doubles world radius -> constant 5.5 CSS px on screen, independent of brush.radiusMm
    assert.ok(Math.abs(rAt200 - 2 * rAt100) < 1e-6);
    const projectedPxAt200 = (rAt200 / (2 * 200 * Math.tan(THREE.MathUtils.degToRad(50) * 0.5))) * viewportHeightPx;
    assert.ok(Math.abs(projectedPxAt200 - POINT_RETICLE_RADIUS_PX) < 1e-6);
  });

  it('halves world radius when Orthographic zoom doubles to hold constant 5.5 CSS px', () => {
    const mesh = makeScaledMesh(1);
    const hitPoint = new THREE.Vector3(10, -5, 2);
    const viewportHeightPx = 800;
    const ortho = new THREE.OrthographicCamera(-100, 100, 100, -100, 0.1, 1000);
    ortho.zoom = 1;
    ortho.updateProjectionMatrix();

    const rZoom1 = computeScreenSpaceLocalRadius(ortho, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh);
    const expectedZoom1 = (200 / viewportHeightPx) * POINT_RETICLE_RADIUS_PX;
    assert.ok(Math.abs(rZoom1 - expectedZoom1) < 1e-6);

    ortho.zoom = 2;
    ortho.updateProjectionMatrix();
    const rZoom2 = computeScreenSpaceLocalRadius(ortho, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh);
    assert.ok(Math.abs(rZoom2 - rZoom1 * 0.5) < 1e-6);

    const projectedPxZoom2 = (rZoom2 / (200 / ortho.zoom)) * viewportHeightPx;
    assert.ok(Math.abs(projectedPxZoom2 - POINT_RETICLE_RADIUS_PX) < 1e-6);
  });

  it('clamps world radius to [MIN_WORLD_RADIUS_MM, MAX_WORLD_RADIUS_MM] at extreme zoom-in and zoom-out', () => {
    const mesh = makeScaledMesh(1);
    const hitPoint = new THREE.Vector3(0, 0, 0);
    const viewportHeightPx = 1000;

    // Perspective extreme zoom-in & zoom-out
    const persp = new THREE.PerspectiveCamera(45, 1, 0.001, 100000);
    persp.position.set(0, 0, 0.5);
    assert.equal(
      computeScreenSpaceLocalRadius(persp, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh),
      MIN_WORLD_RADIUS_MM,
    );

    persp.position.set(0, 0, 50000);
    assert.equal(
      computeScreenSpaceLocalRadius(persp, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh),
      MAX_WORLD_RADIUS_MM,
    );

    // Orthographic extreme zoom-in & zoom-out
    const ortho = new THREE.OrthographicCamera(-100, 100, 100, -100, 0.1, 1000);
    ortho.zoom = 1000;
    assert.equal(
      computeScreenSpaceLocalRadius(ortho, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh),
      MIN_WORLD_RADIUS_MM,
    );

    ortho.zoom = 0.01;
    assert.equal(
      computeScreenSpaceLocalRadius(ortho, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, mesh),
      MAX_WORLD_RADIUS_MM,
    );
  });

  it('converts world mm radius into local mesh units for non-unit mesh scales', () => {
    const hitPoint = new THREE.Vector3(0, 0, 0);
    const viewportHeightPx = 1000;
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
    camera.position.set(0, 0, 100);

    const unitMesh = makeScaledMesh(1.0);
    const doubleMesh = makeScaledMesh(2.0);
    const halfMesh = makeScaledMesh(0.5);

    const rUnit = computeScreenSpaceLocalRadius(camera, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, unitMesh);
    const rDouble = computeScreenSpaceLocalRadius(camera, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, doubleMesh);
    const rHalf = computeScreenSpaceLocalRadius(camera, hitPoint, viewportHeightPx, POINT_RETICLE_RADIUS_PX, halfMesh);

    assert.ok(Math.abs(rDouble - rUnit * 0.5) < 1e-6, '2.0x mesh scale must halve local radius');
    assert.ok(Math.abs(rHalf - rUnit * 2.0) < 1e-6, '0.5x mesh scale must double local radius');
  });

  it('handles degenerate zero viewportHeightPx safely without returning NaN or Infinity', () => {
    const mesh = makeScaledMesh(1);
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
    camera.position.set(0, 0, 100);

    const r = computeScreenSpaceLocalRadius(camera, new THREE.Vector3(), 0, POINT_RETICLE_RADIUS_PX, mesh);
    assert.ok(Number.isFinite(r));
    assert.equal(r, MAX_WORLD_RADIUS_MM);
  });

  it('orients point reticles as camera-facing billboards independent of mesh rotation and brush radius', () => {
    const mesh = makeScaledMesh(1);
    mesh.rotation.set(0.6, -1.1, 0.35);
    mesh.updateMatrixWorld(true);

    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
    camera.position.set(40, -60, 80);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    const cursorGroup = new THREE.Group();
    const centerDotGroup = new THREE.Group();
    centerDotGroup.visible = true;
    const hitWorld = new THREE.Vector3(0, 0, 0);
    const hitLocal = new THREE.Vector3(0, 0, 0);

    // Point reticle ignores arbitrary brushRadiusLocal (e.g. 25mm vs 0.5mm) and hides secondary center dot
    updateCursorNodes(cursorGroup, centerDotGroup, hitLocal, hitWorld, 25, true, 'smartFill', mesh, camera, 1000);
    const scaleWithLargeBrush = cursorGroup.scale.x;
    updateCursorNodes(cursorGroup, centerDotGroup, hitLocal, hitWorld, 0.5, true, 'smartFill', mesh, camera, 1000);
    assert.equal(cursorGroup.scale.x, scaleWithLargeBrush);
    assert.equal(centerDotGroup.visible, false);

    // World orientation of billboarded group matches camera quaternion exactly
    const meshWorldQuat = new THREE.Quaternion();
    mesh.getWorldQuaternion(meshWorldQuat);
    const resultingWorldQuat = meshWorldQuat.clone().multiply(cursorGroup.quaternion);
    assert.ok(Math.abs(Math.abs(resultingWorldQuat.dot(camera.quaternion)) - 1) < 1e-6);

    // Area circle brush uses calibrated world radius for ring and 2.5 CSS px billboard for center dot
    const areaDotGroup = new THREE.Group();
    updateCursorNodes(cursorGroup, areaDotGroup, hitLocal, hitWorld, 3.2, false, 'circle', mesh, camera, 1000, new THREE.Vector3(0, 0, 1));
    assert.ok(Math.abs(cursorGroup.scale.x - 3.2) < 1e-6);
    assert.equal(areaDotGroup.visible, true);
    const expectedDotScale = computeScreenSpaceLocalRadius(camera, hitWorld, 1000, AREA_CENTER_DOT_RADIUS_PX, mesh);
    assert.ok(Math.abs(areaDotGroup.scale.x - expectedDotScale) < 1e-6);

    // Direct applyBillboardOrientation check
    const standalone = new THREE.Group();
    applyBillboardOrientation(standalone, mesh, camera);
    const standaloneWorldQuat = meshWorldQuat.clone().multiply(standalone.quaternion);
    assert.ok(Math.abs(Math.abs(standaloneWorldQuat.dot(camera.quaternion)) - 1) < 1e-6);
  });

  it('emits 0 macro-facet hover highlights for Circle even with smartSurface=true and forces planar on SmartFill vs ExtraFill', () => {
    const geom = new THREE.BoxGeometry(10, 10, 10);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    const cache = new SmartFillHoverCache();

    try {
      const circleHover = computeCursorHoverFaces(
        { ...DEFAULT_BRUSH_SETTINGS, shape: 'circle', smartSurface: true, radiusMm: 3.0 },
        0,
        mesh,
        cache,
      );
      assert.deepEqual(circleHover.faceIds, [], 'Circle brush must emit 0 macro-facet highlights');

      const smartFillHover = computeCursorHoverFaces(
        { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'shell', dihedralAngleDeg: 20, infillSlivers: false, infillHoles: false },
        0,
        mesh,
        cache,
      );
      assert.equal(smartFillHover.faceIds.length, 2, 'SmartFill forces planar (2 coplanar box-face triangles)');

      const extraFillHover = computeCursorHoverFaces(
        { ...DEFAULT_BRUSH_SETTINGS, shape: 'extraFill', smartFillMode: 'shell', dihedralAngleDeg: 20, infillSlivers: false, infillHoles: false },
        0,
        mesh,
        cache,
      );
      assert.equal(extraFillHover.faceIds.length, 12, 'ExtraFill honors shell mode (all 12 box triangles)');
    } finally {
      geom.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });
});
