import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { parseVoxlBinaryV2, serializeVoxlDocumentV2 } from '@/features/scene/voxl/codec-v2';
import { meshLike, testInput, testModel } from '@/features/scene/voxl/__tests__/voxlTestSupport';
import {
  buildClientAdjacencyMap,
  buildCameraTangentFrame,
  create2DCircleClassifier,
  createStamp2DClassifier,
  SupportPainterRaycaster,
  warmSupportPainterGeometry,
} from '../brushes';
import { clampBrushRadius } from '../components/brushSliderMath';
import {
  collapseHomogeneousSubtrees,
  DEFAULT_BRUSH_SETTINGS,
  DEFAULT_COLOR_SLOTS,
  extractLeafPositions,
  getTriangleVertices,
  MAX_TREE_DEPTH,
  OverlayTreeManager,
  validateOverlayTreeNode,
  type BrushSettings,
  type OverlayTreeNode,
} from '../core';
import { makeTransientStrokeId, reconcilePaintTopology } from '../state/topologyReconciler';
import { fillStamp2DCursorLoopPositions, STAMP2D_MAX_LOOP_VERTS } from '../viewport/cursorReticleMath';
import {
  applyStamp2DWheelDelta,
  computeStrokeSubSteps,
  extractCoalescedPointerSamples,
  shouldBreakContinuousStroke,
} from '../viewport/strokeSamplingHelpers';

function makeTwoTriQuad(size = 10): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    0, 0, 0, size, 0, 0, size, size, 0, 0, size, 0,
  ]), 3));
  geom.setIndex([0, 1, 2, 0, 2, 3]);
  return geom;
}

function makeThinTwoSidedWall(width = 10, height = 10, halfThick = 0.3): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  const hw = width * 0.5;
  const hh = height * 0.5;
  // Front face at z = +halfThick (normal +Z): faces 0, 1
  // Back face at z = -halfThick (normal -Z): faces 2, 3
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -hw, -hh, halfThick, hw, -hh, halfThick, hw, hh, halfThick,
    -hw, -hh, halfThick, hw, hh, halfThick, -hw, hh, halfThick,
    -hw, -hh, -halfThick, hw, hh, -halfThick, hw, -hh, -halfThick,
    -hw, -hh, -halfThick, -hw, hh, -halfThick, hw, hh, -halfThick,
  ]), 3));
  return geom;
}

function makeFrontCamera(z = 20): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 200);
  cam.position.set(0, 0, z);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

function collectPaintedLeafCentroidsWorld(
  tree: OverlayTreeManager,
  mesh: THREE.Mesh,
  faceIds: Iterable<number>,
): THREE.Vector3[] {
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
  const out: THREE.Vector3[] = [];
  for (const f of faceIds) {
    if (!getTriangleVertices(mesh.geometry, f, vA, vB, vC)) continue;
    vA.applyMatrix4(mesh.matrixWorld);
    vB.applyMatrix4(mesh.matrixWorld);
    vC.applyMatrix4(mesh.matrixWorld);
    for (const leaf of tree.getLeafTriangles(f)) {
      const [pA, pB, pC] = extractLeafPositions(leaf, vA, vB, vC);
      out.push(pA.add(pB).add(pC).multiplyScalar(1 / 3));
    }
  }
  return out;
}

describe('V4.1-C4: Default 0.5mm radius, whisker-free adaptive subdivision, 2D circle, swept capsules, and 2D Stamp', () => {
  it('1. sets default brush radius to 0.5mm and clampBrushRadius(NaN) fallback to 0.5mm', () => {
    assert.equal(DEFAULT_BRUSH_SETTINGS.radiusMm, 0.5);
    assert.equal(clampBrushRadius(NaN), 0.5);
    assert.equal(DEFAULT_BRUSH_SETTINGS.stampKind, 'rectangle');
    assert.equal(DEFAULT_BRUSH_SETTINGS.stampLengthMm, 2.0);
    assert.equal(DEFAULT_BRUSH_SETTINGS.stampWidthMm, 1.0);
    assert.equal(DEFAULT_BRUSH_SETTINGS.stampRotationDeg, 0);
    assert.equal(DEFAULT_BRUSH_SETTINGS.stampSides, 6);
    assert.equal(DEFAULT_BRUSH_SETTINGS.stampPoints, 5);
    assert.equal(DEFAULT_BRUSH_SETTINGS.stampInnerRatio, 0.45);
  });

  it('2a. zero-whisker invariant across shared macro-edge after conforming split into neighbor faceB', () => {
    const geom = makeTwoTriQuad(10);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const adj = buildClientAdjacencyMap(geom);
    const tree = new OverlayTreeManager();

    const frame = buildCameraTangentFrame(
      new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 0,
    );
    const radius = 0.5;
    // Dab 1 near shared diagonal (5, 5) on face 0 -> creates conforming splits in face 1
    const dab1 = new THREE.Vector3(5.2, 4.8, 0);
    tree.subdivideAndPaintWorldClassifier([0], create2DCircleClassifier(dab1, frame, radius), geom, mesh.matrixWorld, 'roi-w', adj);
    assert.ok(tree.getFaceNode(1), 'Conforming splits must exist on neighbor face 1');

    // Dab 2 on face 1 near (4.8, 5.2) -> unpainted conforming needle fan must be discarded before subdividing
    const dab2 = new THREE.Vector3(4.8, 5.2, 0);
    tree.subdivideAndPaintWorldClassifier([1], create2DCircleClassifier(dab2, frame, radius), geom, mesh.matrixWorld, 'roi-w', adj);

    const centroids0 = collectPaintedLeafCentroidsWorld(tree, mesh, [0]);
    const centroids1 = collectPaintedLeafCentroidsWorld(tree, mesh, [1]);
    assert.ok(centroids0.length > 0 && centroids1.length > 0, 'Both faces must have painted leaves');
    for (const c of centroids0) {
      assert.ok(c.distanceTo(dab1) <= radius + 0.25, `Face 0 whisker centroid at dist=${c.distanceTo(dab1).toFixed(3)}`);
    }
    for (const c of centroids1) {
      assert.ok(c.distanceTo(dab2) <= radius + 0.25, `Face 1 whisker centroid at dist=${c.distanceTo(dab2).toFixed(3)}`);
    }
  });

  it('2b. zero-whisker adaptive longest-edge bisection on 150:1 elongated CAD triangle (15mm x 0.1mm)', () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 15, 0, 0, 0, 0.1, 0,
    ]), 3));
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const tree = new OverlayTreeManager();

    const dab = new THREE.Vector3(7.5, 0.03, 0);
    const frame = buildCameraTangentFrame(
      new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 0,
    );
    tree.subdivideAndPaintWorldClassifier([0], create2DCircleClassifier(dab, frame, 0.5), geom, mesh.matrixWorld, 'roi-cad');

    const centroids = collectPaintedLeafCentroidsWorld(tree, mesh, [0]);
    assert.ok(centroids.length > 0, 'Elongated CAD triangle must have painted sub-triangles');
    for (const c of centroids) {
      assert.ok(c.distanceTo(dab) <= 0.75, `Elongated CAD sliver bleed: dist=${c.distanceTo(dab).toFixed(3)} > 0.75`);
    }
  });

  it('2c. collapseHomogeneousSubtrees collapses uniform subdivided subtree back to single leaf', () => {
    const tree: OverlayTreeNode = {
      splitType: 3,
      splitEdges: [true, true, true],
      children: [
        { regionId: 'roi-same' },
        {
          splitType: 1,
          splitEdge: 0,
          splitEdges: [true, false, false],
          children: [{ regionId: 'roi-same' }, { regionId: 'roi-same' }],
        },
        { regionId: 'roi-same' },
        { regionId: 'roi-same' },
      ],
    };
    const collapsed = collapseHomogeneousSubtrees(tree);
    assert.equal(collapsed.regionId, 'roi-same');
    assert.equal(collapsed.children, undefined);
    assert.equal(collapsed.splitType, undefined);
  });

  it('3. true 2D projected Circle paints ONLY front face of a 0.6mm thin two-sided wall (zero backface bleed)', () => {
    const geom = makeThinTwoSidedWall(10, 10, 0.3);
    warmSupportPainterGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const cam = makeFrontCamera(20);

    const circleTree = new OverlayTreeManager();
    const circleRaycaster = new SupportPainterRaycaster(circleTree);
    const circleSettings: BrushSettings = {
      ...DEFAULT_BRUSH_SETTINGS, shape: 'circle', toolMode: 'paint', radiusMm: 0.5, smartSurface: true,
    };
    circleRaycaster.applyStroke(new THREE.Vector2(0, 0), cam, mesh, circleSettings, 'roi-front');

    const frontPainted = circleTree.getLeafTriangles(0).length + circleTree.getLeafTriangles(1).length;
    const backPainted = circleTree.getLeafTriangles(2).length + circleTree.getLeafTriangles(3).length;
    assert.ok(frontPainted > 0, '2D Circle must paint front face');
    assert.equal(backPainted, 0, '2D Circle must have ZERO backface bleed on 0.6mm thin wall');

    const sphereTree = new OverlayTreeManager();
    const sphereRaycaster = new SupportPainterRaycaster(sphereTree);
    const sphereSettings: BrushSettings = {
      ...DEFAULT_BRUSH_SETTINGS, shape: 'sphere', toolMode: 'paint', radiusMm: 0.7,
    };
    sphereRaycaster.applyStroke(new THREE.Vector2(0, 0), cam, mesh, sphereSettings, 'roi-vol');
    const sphereBackPainted = sphereTree.getLeafTriangles(2).length + sphereTree.getLeafTriangles(3).length;
    assert.ok(sphereBackPainted > 0, 'Volumetric 3D Sphere within 0.7mm radius touches back face at 0.6mm thickness');
  });

  it('4. swept-capsule fast drag (3.0mm spacing, 0.5mm circle) produces 1 connected PaintRegion, and off-mesh break produces 2', () => {
    const geom = new THREE.PlaneGeometry(16, 16, 16, 16);
    warmSupportPainterGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const adj = buildClientAdjacencyMap(geom);
    const cam = makeFrontCamera(30);
    const settings: BrushSettings = { ...DEFAULT_BRUSH_SETTINGS, shape: 'circle', toolMode: 'paint', radiusMm: 0.5 };

    // Continuous drag with 3.0mm spacing using swept capsules
    const tree1 = new OverlayTreeManager();
    const ray1 = new SupportPainterRaycaster(tree1);
    const strokeId1 = makeTransientStrokeId(1);
    const touched1 = new Set<number>();
    const pts = [new THREE.Vector3(-4.5, 0, 0), new THREE.Vector3(-1.5, 0, 0), new THREE.Vector3(1.5, 0, 0), new THREE.Vector3(4.5, 0, 0)];
    const hitFaces = pts.map((p) => {
      const ndc = p.clone().project(cam);
      return ray1.pickAtMouse(new THREE.Vector2(ndc.x, ndc.y), cam, mesh)!.faceIndex;
    });
    const normalZ = new THREE.Vector3(0, 0, 1);
    for (let i = 0; i < pts.length - 1; i++) {
      ray1.paintSweptStroke(
        pts[i], pts[i + 1], hitFaces[i], hitFaces[i + 1], normalZ, cam, mesh, settings, strokeId1, true, { touchedFacesOut: touched1 },
      );
    }
    const rec1 = reconcilePaintTopology({
      modelId: 'm1', mesh, treeManager: tree1, adjacencyMap: adj, touchedFaces: touched1,
      strokeRegionId: strokeId1, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(rec1.nextRegions.length, 1, 'Continuous swept-capsule drag must reconcile to exactly 1 PaintRegion');

    // Off-mesh break between two separate dabs -> 2 separate PaintRegions
    const tree2 = new OverlayTreeManager();
    const ray2 = new SupportPainterRaycaster(tree2);
    const strokeId2 = makeTransientStrokeId(1);
    const touched2 = new Set<number>();
    const pLeft = new THREE.Vector3(-5, 0, 0).project(cam);
    const pRight = new THREE.Vector3(5, 0, 0).project(cam);
    ray2.applyStroke(new THREE.Vector2(pLeft.x, pLeft.y), cam, mesh, settings, strokeId2, true, { touchedFacesOut: touched2 });
    ray2.applyStroke(new THREE.Vector2(pRight.x, pRight.y), cam, mesh, settings, strokeId2, true, { touchedFacesOut: touched2 });
    const rec2 = reconcilePaintTopology({
      modelId: 'm1', mesh, treeManager: tree2, adjacencyMap: adj, touchedFaces: touched2,
      strokeRegionId: strokeId2, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(rec2.nextRegions.length, 2, 'Off-mesh break must reconcile to 2 separate PaintRegions');

    // Stroke sampling helpers sanity
    assert.ok(computeStrokeSubSteps(pts[0], pts[1], normalZ, normalZ, 0.5) > 5, 'Sub-steps must not be capped at 5');
    assert.equal(shouldBreakContinuousStroke(new THREE.Vector3(0, 0, 0), new THREE.Vector3(20, 0, 0), 0.5), true);
    assert.equal(extractCoalescedPointerSamples({ clientX: 10, clientY: 20 } as PointerEvent).length, 1);
    const resized = applyStamp2DWheelDelta({ stampLengthMm: 2.0, stampWidthMm: 1.0, stampRotationDeg: 0 }, -100, false);
    assert.ok((resized.stampLengthMm ?? 0) > 2.0 && (resized.stampWidthMm ?? 0) > 1.0);
    const rotated = applyStamp2DWheelDelta({ stampLengthMm: 2.0, stampWidthMm: 1.0, stampRotationDeg: 178 }, -100, true);
    assert.equal(rotated.stampRotationDeg, -177);
  });

  it('5. 2D Stamp supports rectangle, oval, ngon, non-convex star valleys, rotation, and twist-free overhang frame', () => {
    const center = new THREE.Vector3(0, 0, 0);
    const frame0 = buildCameraTangentFrame(
      new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 0,
    );

    // Rectangle 2.0 x 1.0
    const rectCls = createStamp2DClassifier(center, frame0, {
      ...DEFAULT_BRUSH_SETTINGS, stampKind: 'rectangle', stampLengthMm: 2.0, stampWidthMm: 1.0,
    });
    assert.equal(rectCls.containsPoint(0.9, 0.4, 0), true);
    assert.equal(rectCls.containsPoint(0.4, 0.8, 0), false);

    // Rotated 90 deg: length now along +Y, width along +X
    const frame90 = buildCameraTangentFrame(
      new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 90,
    );
    const rect90 = createStamp2DClassifier(center, frame90, {
      ...DEFAULT_BRUSH_SETTINGS, stampKind: 'rectangle', stampLengthMm: 2.0, stampWidthMm: 1.0,
    });
    assert.equal(rect90.containsPoint(0.4, 0.9, 0), true);
    assert.equal(rect90.containsPoint(0.9, 0.4, 0), false);

    // Oval 2.0 x 1.0
    const ovalCls = createStamp2DClassifier(center, frame0, {
      ...DEFAULT_BRUSH_SETTINGS, stampKind: 'oval', stampLengthMm: 2.0, stampWidthMm: 1.0,
    });
    assert.equal(ovalCls.containsPoint(0.95, 0, 0), true);
    assert.equal(ovalCls.containsPoint(0.9, 0.4, 0), false);

    // N-gon (6 sides)
    const ngonCls = createStamp2DClassifier(center, frame0, {
      ...DEFAULT_BRUSH_SETTINGS, stampKind: 'ngon', stampLengthMm: 2.0, stampWidthMm: 2.0, stampSides: 6,
    });
    assert.equal(ngonCls.containsPoint(0.95, 0, 0), true);
    assert.equal(ngonCls.containsPoint(0.95, 0.95, 0), false);

    // CRITICAL Star (5 points, innerRatio 0.45): arms painted, concave valleys at r=0.72 strictly UNPAINTED
    const starSettings: BrushSettings = {
      ...DEFAULT_BRUSH_SETTINGS, shape: 'stamp2d', stampKind: 'star', stampLengthMm: 4.0, stampWidthMm: 4.0,
      stampPoints: 5, stampInnerRatio: 0.45, stampRotationDeg: 0,
    };
    const starCls = createStamp2DClassifier(center, frame0, starSettings);
    for (let k = 0; k < 5; k++) {
      const tipAng = (2 * Math.PI * k) / 5;
      assert.equal(starCls.containsPoint(Math.cos(tipAng) * 1.7, Math.sin(tipAng) * 1.7, 0), true, `Arm ${k} must be inside`);
      const valleyAng = (2 * Math.PI * (k + 0.5)) / 5;
      // Normalized radius 0.72 -> world radius 0.72 * 2.0 = 1.44mm (between innerRatio 0.45 and outer 1.0)
      assert.equal(starCls.containsPoint(Math.cos(valleyAng) * 1.44, Math.sin(valleyAng) * 1.44, 0), false, `Valley ${k} must be outside`);
    }

    // Verify star painted onto mesh keeps concave valleys strictly unpainted in subdivided tree
    const geom = makeTwoTriQuad(8);
    geom.translate(-4, -4, 0);
    warmSupportPainterGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const starTree = new OverlayTreeManager();
    const starRay = new SupportPainterRaycaster(starTree);
    const cam = makeFrontCamera(20);
    starRay.paintStamp2D(center, 0, new THREE.Vector3(0, 0, 1), cam, mesh, starSettings, 'roi-star');

    const starCentroids = collectPaintedLeafCentroidsWorld(starTree, mesh, [0, 1]);
    assert.ok(starCentroids.length > 0, 'Star stamp must paint sub-triangles');
    for (const c of starCentroids) {
      assert.equal(starCls.containsPoint(c.x, c.y, c.z), true, `Painted star leaf (${c.x.toFixed(2)},${c.y.toFixed(2)}) leaked into valley`);
    }

    // Straight-down overhang underside normal=(0,0,-1) produces finite orthonormal (T,B,N)
    const overhangFrame = buildCameraTangentFrame(
      new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0), 35,
    );
    for (const v of [overhangFrame.tangent, overhangFrame.bitangent, overhangFrame.normal]) {
      assert.ok(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z));
      assert.ok(Math.abs(v.length() - 1) < 1e-5);
    }
    assert.ok(Math.abs(overhangFrame.tangent.dot(overhangFrame.bitangent)) < 1e-5);
    assert.ok(Math.abs(overhangFrame.tangent.dot(overhangFrame.normal)) < 1e-5);
    assert.ok(Math.abs(overhangFrame.bitangent.dot(overhangFrame.normal)) < 1e-5);

    // Stamp2D cursor outline builder generates finite vertices for all 4 kinds
    const buf = new Float32Array(STAMP2D_MAX_LOOP_VERTS * 3);
    const idMat = new THREE.Matrix4();
    for (const stampKind of ['rectangle', 'oval', 'ngon', 'star'] as const) {
      const count = fillStamp2DCursorLoopPositions(buf, center, frame0, { ...starSettings, stampKind }, idMat);
      assert.ok(count >= 10 && count <= STAMP2D_MAX_LOOP_VERTS);
      for (let i = 0; i < count * 3; i++) assert.ok(Number.isFinite(buf[i]));
    }
  });

  it('6. .voxl V2 depth-10 adaptively subdivided OverlayTree roundtrips with 100% leaf fidelity', async () => {
    // 100mm macro-triangle with 0.5mm circle forces depth-10 adaptive subdivision (100 / 2^10 = 0.098mm < hMin)
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 100, 0, 0, 0, 100, 0,
    ]), 3));
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    const tree = new OverlayTreeManager();
    const frame = buildCameraTangentFrame(
      new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 0,
    );
    tree.subdivideAndPaintWorldClassifier(
      [0], create2DCircleClassifier(new THREE.Vector3(25, 25, 0), frame, 0.5), geom, mesh.matrixWorld, 'roi-d10', undefined, MAX_TREE_DEPTH,
    );

    const maxDepthOf = (n: OverlayTreeNode, d = 0): number =>
      n.children?.length ? Math.max(...n.children.map((c) => maxDepthOf(c, d + 1))) : d;
    const rootNode = tree.getFaceNode(0)!;
    assert.ok(rootNode && maxDepthOf(rootNode) >= 9 && maxDepthOf(rootNode) <= MAX_TREE_DEPTH, `Expected deep adaptive tree, got depth ${maxDepthOf(rootNode)}`);
    assert.ok(validateOverlayTreeNode(JSON.parse(JSON.stringify(rootNode)), 0), 'validateOverlayTreeNode must accept depth-10 node');

    const serialized = tree.serialize(1);
    const input = {
      ...testInput([testModel('m-d10', { mesh: { mode: 'embedded-chunk' as const, mimeType: 'model/stl' }, supportPainterData: serialized })]),
      activeModelId: 'm-d10',
    };
    const meshBytes = new Map<number, Uint8Array>([[0, meshLike(3)]]);
    const sha256 = new Map<number, string>([[0, createHash('sha256').update(meshBytes.get(0)!).digest('hex')]]);
    const binary = await serializeVoxlDocumentV2(input, meshBytes, sha256);
    const parsed = await parseVoxlBinaryV2(binary);

    const restored = new OverlayTreeManager();
    assert.equal(restored.deserialize(parsed.document.models[0].supportPainterData ?? ''), true);
    assert.deepEqual(restored.getLeafTriangles(0), tree.getLeafTriangles(0), '100% leaf fidelity across .voxl V2 roundtrip');
  });
});
