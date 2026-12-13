import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import {
  buildClientAdjacencyMap,
  computeGeodesicFacePath,
  dilateFacesByRadiusMm,
  paintStraightLineScreenSpace,
  SupportPainterRaycaster,
  walkPolygonLasso,
  warmSupportPainterGeometry,
  type SupportPainterRaycasterCallbacks,
} from '../brushes';
import { DEFAULT_BRUSH_SETTINGS, extractLeafPositions, getTriangleVertices, OverlayTreeManager, type BrushSettings } from '../core';

function mergeGeometries(a: THREE.BufferGeometry, b: THREE.BufferGeometry, indexed: boolean): THREE.BufferGeometry {
  const na = a.index ? a.toNonIndexed() : a;
  const nb = b.index ? b.toNonIndexed() : b;
  const pa = na.getAttribute('position').array as Float32Array;
  const pb = nb.getAttribute('position').array as Float32Array;
  const mergedPos = new Float32Array(pa.length + pb.length);
  mergedPos.set(pa, 0);
  mergedPos.set(pb, pa.length);

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
  if (indexed) {
    const count = mergedPos.length / 3;
    const indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) indices[i] = i;
    out.setIndex(new THREE.BufferAttribute(indices, 1));
  }
  return out;
}

function makeFrontPerspectiveCamera(zDist: number = 12): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(50, 1.0, 0.1, 1000);
  cam.position.set(0, 0, zDist);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

describe('Geodesic Path, Polygon Lasso, Chalk Line & Raycaster Suite', () => {
  describe('1. computeGeodesicFacePath & dilateFacesByRadiusMm', () => {
    it('finds contiguous shortest face paths, respects maxVisited, and handles disconnected components', () => {
      const p1 = new THREE.PlaneGeometry(10, 10, 6, 6);
      p1.translate(-8, 0, 0);
      const p2 = new THREE.PlaneGeometry(4, 4, 2, 2);
      p2.translate(8, 0, 0);
      const combined = mergeGeometries(p1, p2, true);
      const adj = buildClientAdjacencyMap(combined);

      const startFace = 0;
      const endFace = 71; // opposite corner of 6x6 grid (72 faces)
      const path = computeGeodesicFacePath(adj, startFace, endFace);

      assert.equal(path[0], startFace);
      assert.equal(path[path.length - 1], endFace);
      assert.ok(path.length >= 6 && path.length <= 24, `Unexpected path length ${path.length}`);

      for (let i = 1; i < path.length; i++) {
        assert.ok(
          adj.faceToFaces[path[i - 1]].includes(path[i]),
          `Path step ${path[i - 1]} -> ${path[i]} is not face-adjacent`,
        );
      }

      // Disconnected shell returns empty path
      assert.deepEqual(computeGeodesicFacePath(adj, 0, 72), []);
      // Very tight maxVisited prevents reaching far face
      assert.deepEqual(computeGeodesicFacePath(adj, startFace, endFace, 3), []);
      // Trivial self path
      assert.deepEqual(computeGeodesicFacePath(adj, 5, 5), [5]);
    });

    it('dilates geodesic path faces into a scale-aware ribbon via dilateFacesByRadiusMm', () => {
      const plane = new THREE.PlaneGeometry(10, 10, 10, 10);
      const adj = buildClientAdjacencyMap(plane);
      const spine = computeGeodesicFacePath(adj, 0, 19);
      assert.ok(spine.length > 1);

      const narrow = dilateFacesByRadiusMm(adj, spine, 1.5, 1.0);
      const wide = dilateFacesByRadiusMm(adj, spine, 3.0, 1.0);
      const scaledUp = dilateFacesByRadiusMm(adj, spine, 3.0, 2.0); // 2 mm/unit => 1.5 local units

      assert.ok(narrow.length > spine.length, 'Dilation should expand beyond spine');
      assert.ok(wide.length > narrow.length, 'Larger radius should include more faces');
      assert.equal(scaledUp.length, narrow.length, 'Scale factor should convert mm to local units identically');
    });
  });

  describe('2. walkPolygonLasso (Tangent-Plane & Camera NDC Modes)', () => {
    it('selects interior faces in headless tangent-plane mode and filters connected components', () => {
      for (const indexed of [true, false]) {
        const left = new THREE.PlaneGeometry(4, 4, 4, 4);
        left.translate(-3, 0, 0);
        const right = new THREE.PlaneGeometry(4, 4, 4, 4);
        right.translate(3, 0, 0);
        const geom = mergeGeometries(left, right, indexed);
        const mesh = new THREE.Mesh(geom);

        // Large polygon spanning both planes in local XY
        const widePoly = [
          { x: -6, y: -1 },
          { x: 6, y: -1 },
          { x: 6, y: 1 },
          { x: -6, y: 1 },
        ];
        const allSelected = walkPolygonLasso(geom, mesh, null, widePoly, {
          tangentOrigin: new THREE.Vector3(0, 0, 0),
          tangentNormal: new THREE.Vector3(0, 0, 1),
          connectedOnly: false,
        });
        assert.ok(allSelected.some((f) => f < 32), 'Expected faces on left plane');
        assert.ok(allSelected.some((f) => f >= 32), 'Expected faces on right plane');

        // Restrict to connected component seeded on left plane
        const leftSeed = allSelected.find((f) => f < 32)!;
        const leftOnly = walkPolygonLasso(geom, mesh, null, widePoly, {
          tangentOrigin: new THREE.Vector3(0, 0, 0),
          tangentNormal: new THREE.Vector3(0, 0, 1),
          seedFaceId: leftSeed,
          connectedOnly: true,
        });
        assert.ok(leftOnly.length > 0);
        assert.ok(leftOnly.every((f) => f < 32), 'Connected filter must exclude disconnected right plane');
      }
    });

    it('culls back-facing triangles in camera NDC mode on a 3D BoxGeometry', () => {
      for (const indexed of [true, false]) {
        const base = new THREE.BoxGeometry(4, 4, 4, 2, 2, 2);
        const geom = indexed ? base : base.toNonIndexed();
        const mesh = new THREE.Mesh(geom);
        const adj = buildClientAdjacencyMap(geom);
        const camera = makeFrontPerspectiveCamera(12);

        const ndcSquare = [
          { x: -0.8, y: -0.8 },
          { x: 0.8, y: -0.8 },
          { x: 0.8, y: 0.8 },
          { x: -0.8, y: 0.8 },
        ];

        const frontOnly = walkPolygonLasso(geom, mesh, camera, ndcSquare, { frontFacingOnly: true });
        const bothSides = walkPolygonLasso(geom, mesh, camera, ndcSquare, { frontFacingOnly: false });

        assert.ok(frontOnly.length > 0, 'Expected front-facing box faces selected');
        assert.ok(bothSides.length > frontOnly.length, 'Disabling backface culling should select back faces too');

        for (const f of frontOnly) {
          assert.ok(adj.flatNormals[f * 3 + 2] > 0.05, `Back/side face ${f} should be culled (nz=${adj.flatNormals[f * 3 + 2]})`);
        }
      }
    });
  });

  describe('3. paintStraightLineScreenSpace (Chalk Line & Depth-Jump Guard)', () => {
    it('paints across coplanar disjoint planes and rejects deep background walls behind holes', () => {
      for (const indexed of [true, false]) {
        // Two foreground plates at Z=0 separated by a gap x in [-1, 1], with a deep background wall at Z=-12
        const leftPlate = new THREE.PlaneGeometry(3, 3, 4, 4);
        leftPlate.translate(-2.5, 0, 0);
        const rightPlate = new THREE.PlaneGeometry(3, 3, 4, 4);
        rightPlate.translate(2.5, 0, 0);
        const backWall = new THREE.PlaneGeometry(8, 4, 4, 4);
        backWall.translate(0, 0, -12);

        const frontMerged = mergeGeometries(leftPlate, rightPlate, indexed);
        const geom = mergeGeometries(frontMerged, backWall, indexed);
        const adj = warmSupportPainterGeometry(geom)!;

        const mesh = new THREE.Mesh(geom);
        const camera = makeFrontPerspectiveCamera(12);
        const stampedFaces = new Set<number>();

        const stats = paintStraightLineScreenSpace(
          mesh,
          new THREE.Vector3(-3.5, 0, 0),
          new THREE.Vector3(3.5, 0, 0),
          { radiusMm: 0.4 },
          camera,
          (_pt, _n, faceIndex) => stampedFaces.add(faceIndex),
          { maxDepthJumpMm: 2.0 },
        );

        const stampedList = Array.from(stampedFaces);
        assert.ok(stats.paintedSamples > 0, 'Expected foreground samples painted');
        assert.ok(stats.skippedDepthJumps > 0, 'Expected deep background wall samples rejected by depth-jump guard');
        assert.ok(
          stampedList.some((f) => adj.flatCentroids[f * 3] < -1 && Math.abs(adj.flatCentroids[f * 3 + 2]) < 0.1),
          'Expected left plate stamped',
        );
        assert.ok(
          stampedList.some((f) => adj.flatCentroids[f * 3] > 1 && Math.abs(adj.flatCentroids[f * 3 + 2]) < 0.1),
          'Expected right plate stamped',
        );
        assert.ok(
          stampedList.every((f) => adj.flatCentroids[f * 3 + 2] > -1),
          'Zero background wall faces may be stamped across depth discontinuity',
        );
      }
    });
  });

  describe('4. SupportPainterRaycaster (Circle, Sphere, Facet, SmartFill Cache & Scale Invariance)', () => {
    it('supports Circle, Facet, SmartFill hover cache, Lasso, Select, and Eyedropper via callbacks', () => {
      const tree = new OverlayTreeManager();
      const ensured: Array<{ regionId: string; shape: string }> = [];
      const synced: Array<{ regionId: string; count: number; mode: string }> = [];
      const selected: string[] = [];
      const eyedropped: Array<string | null> = [];
      let mutated = 0;

      const plane = new THREE.PlaneGeometry(8, 8, 8, 8);
      warmSupportPainterGeometry(plane);
      const mesh = new THREE.Mesh(plane);
      const camera = makeFrontPerspectiveCamera(12);

      const hoverCache = [0, 1, 2, 3];
      const callbacks: SupportPainterRaycasterCallbacks = {
        onEnsureRegion: (regionId, shape) => ensured.push({ regionId, shape }),
        onSyncRegionTriangles: (regionId, faces, mode) => synced.push({ regionId, count: Array.from(faces).length, mode }),
        onSelectRegion: (regionId) => selected.push(regionId),
        onEyedropperPick: (pick) => eyedropped.push(pick.regionId),
        getHoverFaceIds: () => hoverCache,
        onTreeMutated: () => { mutated++; },
      };

      const raycaster = new SupportPainterRaycaster(tree, callbacks);
      const centerHit = raycaster.pickAtMouse(new THREE.Vector2(0, 0), camera, mesh);
      assert.ok(centerHit, 'Expected hit at screen center');

      // Facet paint
      raycaster.applyStroke(new THREE.Vector2(0, 0), camera, mesh, { ...DEFAULT_BRUSH_SETTINGS, shape: 'facet', toolMode: 'paint' }, 'roi-facet');
      assert.equal(tree.getFaceCount(), 1);
      assert.equal(ensured[0].shape, 'facet');

      // Select & Eyedropper read back the painted facet region
      raycaster.applyStroke(new THREE.Vector2(0, 0), camera, mesh, { ...DEFAULT_BRUSH_SETTINGS, toolMode: 'select' }, '');
      raycaster.applyStroke(new THREE.Vector2(0, 0), camera, mesh, { ...DEFAULT_BRUSH_SETTINGS, toolMode: 'eyedropper' }, '');
      assert.deepEqual(selected, ['roi-facet']);
      assert.deepEqual(eyedropped, ['roi-facet']);

      // SmartFill hover cache reuse when lastHoverFaceRef matches hit face
      raycaster.lastHoverFaceRef = { current: centerHit.faceIndex };
      raycaster.applyStroke(new THREE.Vector2(0, 0), camera, mesh, { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', toolMode: 'paint' }, 'roi-smart');
      for (const f of hoverCache) {
        assert.deepEqual(tree.getRegionsForFace(f), ['roi-smart']);
      }

      // Circle brush (smartSurface: true without cache match)
      raycaster.lastHoverFaceRef = null;
      const circleTree = new OverlayTreeManager();
      const circleRaycaster = new SupportPainterRaycaster(circleTree);
      circleRaycaster.applyStroke(
        new THREE.Vector2(0, 0),
        camera,
        mesh,
        { ...DEFAULT_BRUSH_SETTINGS, shape: 'circle', smartSurface: true, radiusMm: 1.5, toolMode: 'paint' },
        'roi-circle',
      );
      assert.ok(circleTree.getFaceCount() > 1, 'Circle brush should paint multiple faces');

      // Lasso delegation
      const lassoFaces = raycaster.paintLasso(
        mesh,
        camera,
        [{ x: -0.4, y: -0.4 }, { x: 0.4, y: -0.4 }, { x: 0.4, y: 0.4 }, { x: -0.4, y: 0.4 }],
        { ...DEFAULT_BRUSH_SETTINGS, shape: 'lasso', toolMode: 'paint' },
        'roi-lasso',
      );
      assert.ok(lassoFaces.length > 0);
      assert.ok(mutated >= 3 && synced.length >= 3);
    });

    it('preserves Sphere world-space radius under non-uniform scale without ellipsoidal distortion for indexed and non-indexed meshes', () => {
      for (const indexed of [true, false]) {
        const tree = new OverlayTreeManager();
        const raycaster = new SupportPainterRaycaster(tree);
        const base = new THREE.PlaneGeometry(10, 10, 20, 20);
        const geom = indexed ? base : base.toNonIndexed();
        warmSupportPainterGeometry(geom);

        const mesh = new THREE.Mesh(geom);
        // Non-uniform scale (0.5, 4, 4): world-space 1.0mm sphere must stay 1.0mm in world space
        mesh.scale.set(0.5, 4, 4);
        mesh.updateMatrixWorld(true);
        const camera = makeFrontPerspectiveCamera(20);

        const settings: BrushSettings = { ...DEFAULT_BRUSH_SETTINGS, shape: 'sphere', toolMode: 'paint', radiusMm: 1.0 };
        raycaster.applyStroke(new THREE.Vector2(0, 0), camera, mesh, settings, 'roi-scaled');

        const painted = Array.from(tree.getTree().trees.keys());
        assert.ok(painted.length > 0);
        const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
        let leafTotal = 0;
        for (const fId of painted) {
          assert.ok(getTriangleVertices(geom, fId, vA, vB, vC));
          vA.applyMatrix4(mesh.matrixWorld); vB.applyMatrix4(mesh.matrixWorld); vC.applyMatrix4(mesh.matrixWorld);
          for (const leaf of tree.getLeafTriangles(fId)) {
            const [pA, pB, pC] = extractLeafPositions(leaf, vA, vB, vC);
            const wc = pA.add(pB).add(pC).multiplyScalar(1 / 3);
            assert.ok(wc.length() <= 1.05, `World leaf centroid ${wc.length().toFixed(3)}mm exceeds 1.0mm sphere radius`);
            leafTotal++;
          }
        }
        assert.ok(leafTotal > 0);
      }
    });
  });
});
