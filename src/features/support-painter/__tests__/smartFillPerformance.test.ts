import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import {
  buildClientAdjacencyMap,
  getOrBuildAdjacencyMap,
  getOrComputeMacroNormals,
  infillSliversAndHoles,
  proposeRegionOnClient,
  walkSmartFill,
  walkSmartSurface,
  warmSupportPainterGeometry,
} from '../brushes';
import { DEFAULT_BRUSH_SETTINGS, OverlayTreeManager } from '../core';

function toNonIndexedCopy(geom: THREE.BufferGeometry): THREE.BufferGeometry {
  return geom.index ? geom.toNonIndexed() : geom.clone();
}

function make4FaceSmartFillGeometry(indexed: boolean): THREE.BufferGeometry {
  // Face 0: flat Z=0; Face 1: ~14 deg tilt; Face 2: ~40 deg from Face 1; Face 3: disjoint coplanar Z=0
  if (indexed) {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute(
      'position',
      new THREE.BufferAttribute(
        new Float32Array([
          0, 0, 0,  2, 0, 0,  0, 2, 0,  4, 0, 0.5,
          6, 0, 3,  10, 0, 0,  12, 0, 0,  10, 2, 0,
        ]),
        3,
      ),
    );
    geom.setIndex([0, 1, 2, 1, 3, 2, 3, 4, 2, 5, 6, 7]);
    return geom;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        0, 0, 0,  2, 0, 0,  0, 2, 0,
        2, 0, 0,  4, 0, 0.5,  0, 2, 0,
        4, 0, 0.5,  6, 0, 3,  0, 2, 0,
        10, 0, 0,  12, 0, 0,  10, 2, 0,
      ]),
      3,
    ),
  );
  return geom;
}

function makeRidgeRoofGeometry(indexed: boolean): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        0, 0, 1,  1, -1, 0,  1, 0, 1,
        0, 0, 1,  1, 0, 1,  1, 1, 0,
        1, 0, 1,  1, -1, 0,  2, 0, 0,
        1, 0, 1,  2, 0, 0,  1, 1, 0,
        1, -1, 0,  3, -1, 0,  2, 0, 0,
        2, 0, 0,  3, -1, 0,  3, 1, 0,
      ]),
      3,
    ),
  );
  if (indexed) geom.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
  return geom;
}

function makeHoleSurroundGeometry(indexed: boolean): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (indexed) {
    geom.setAttribute(
      'position',
      new THREE.BufferAttribute(
        new Float32Array([0, 0, 0,  2, 0, 0,  1, 2, 0,  1, -2, 0,  3, 1, 0,  -1, 1, 0]),
        3,
      ),
    );
    geom.setIndex([0, 1, 2, 1, 0, 3, 2, 1, 4, 0, 2, 5]);
    return geom;
  }
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        0, 0, 0,  2, 0, 0,  1, 2, 0,
        2, 0, 0,  0, 0, 0,  1, -2, 0,
        1, 2, 0,  2, 0, 0,  3, 1, 0,
        0, 0, 0,  1, 2, 0,  -1, 1, 0,
      ]),
      3,
    ),
  );
  return geom;
}

function makeCorrugatedPlane(indexed: boolean): THREE.BufferGeometry {
  // 16x16 grid (512 tris) with alternating high-frequency Z corrugation (±0.5mm over 1.25mm step -> ~39 deg slope)
  const plane = new THREE.PlaneGeometry(20, 20, 16, 16);
  const pos = plane.getAttribute('position');
  const cols = 17;
  for (let i = 0; i < pos.count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const zOffset = ((col + row) % 2 === 0 ? 1 : -1) * 0.45;
    pos.setZ(i, zOffset);
  }
  pos.needsUpdate = true;
  return indexed ? plane : plane.toNonIndexed();
}

describe('SmartFill, Spatial Welding & Laplacian Macro-Normals', () => {
  describe('1. 1-Micron Vertex Welding, Geometry Cache & Flat Attributes', () => {
    it('welds vertices within 1 micron across non-indexed soups and unwelded indexed buffers', () => {
      const indexedGeom = new THREE.BufferGeometry();
      indexedGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0]), 3));
      indexedGeom.setIndex([0, 1, 2, 0, 2, 3]);

      const soupGeom = new THREE.BufferGeometry();
      soupGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 10, 10, 0, 0.0002, 0, 0, 10, 10, 0.0002, 0, 10, 0]), 3),
      );

      const unweldedGeom = new THREE.BufferGeometry();
      unweldedGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 0, 0, 10, 10, 0, 0, 10, 0]), 3),
      );
      unweldedGeom.setIndex([0, 1, 2, 3, 4, 5]);

      for (const map of [buildClientAdjacencyMap(indexedGeom), buildClientAdjacencyMap(soupGeom), buildClientAdjacencyMap(unweldedGeom)]) {
        assert.equal(map.faceCount, 2);
        assert.deepEqual(map.faceToFaces[0], [1]);
        assert.deepEqual(map.faceToFaces[1], [0]);
        assert.equal(map.faceEdgeNeighbors[2], 1);
        assert.equal(map.faceNeighborEdges[2], 0);
        assert.equal(map.faceEdgeReversed[2], 1);
        assert.ok(Math.abs(map.flatAreas[0] - 50) < 1e-4);
        assert.ok(Math.abs(map.flatZMin[0]) < 1e-3 && Math.abs(map.flatZMax[0]) < 1e-3);
      }

      // 50-micron gap must NOT weld
      const gappedGeom = new THREE.BufferGeometry();
      gappedGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 10, 10, 0, 0.05, 0, 0, 10.05, 10, 0, 0, 10, 0]), 3),
      );
      const gappedMap = buildClientAdjacencyMap(gappedGeom);
      assert.deepEqual(gappedMap.faceToFaces[0], []);
      assert.equal(gappedMap.faceEdgeNeighbors[2], -1);
    });

    it('caches adjacency via WeakMap and warms boundsTree without mutating vertex positions', () => {
      const indexedBox = new THREE.BoxGeometry(10, 10, 10);
      const nonIndexedBox = toNonIndexedCopy(indexedBox);

      for (const geom of [indexedBox, nonIndexedBox]) {
        const before = new Float32Array(geom.getAttribute('position').array as Float32Array);
        const warmedMap = warmSupportPainterGeometry(geom);
        const cachedMap = getOrBuildAdjacencyMap(geom);

        assert.ok(warmedMap);
        assert.equal(warmedMap, cachedMap, 'Expected WeakMap cache hit');
        assert.equal(cachedMap.faceCount, 12);
        assert.ok((geom as THREE.BufferGeometry & { boundsTree?: unknown }).boundsTree, 'Expected boundsTree built');
        assert.deepEqual(new Float32Array(geom.getAttribute('position').array as Float32Array), before);
      }
    });
  });

  describe('2. 5-Mode walkSmartFill, walkSmartSurface & infillSliversAndHoles', () => {
    it('maintains indexed vs non-indexed parity across all 5 SmartFill modes', () => {
      const idxMap = buildClientAdjacencyMap(make4FaceSmartFillGeometry(true));
      const nonIdxMap = buildClientAdjacencyMap(make4FaceSmartFillGeometry(false));

      for (const mode of ['smooth', 'planar', 'shell', 'coplanar'] as const) {
        const deg = mode === 'planar' ? 40 : 35;
        const a = walkSmartFill(idxMap, 0, { mode, dihedralAngleDeg: deg }).sort((x, y) => x - y);
        const b = walkSmartFill(nonIdxMap, 0, { mode, dihedralAngleDeg: deg }).sort((x, y) => x - y);
        assert.deepEqual(a, b, `Parity mismatch for mode ${mode}`);
      }

      assert.deepEqual(walkSmartFill(idxMap, 0, { mode: 'smooth', dihedralAngleDeg: 35 }).sort((a, b) => a - b), [0, 1]);
      assert.deepEqual(walkSmartFill(idxMap, 0, { mode: 'planar', dihedralAngleDeg: 40 }).sort((a, b) => a - b), [0, 1]);
      assert.deepEqual(walkSmartFill(idxMap, 0, { mode: 'shell' }).sort((a, b) => a - b), [0, 1, 2]);
      assert.deepEqual(walkSmartFill(idxMap, 0, { mode: 'coplanar' }).sort((a, b) => a - b), [0, 3]);
      assert.deepEqual(walkSmartFill(nonIdxMap, 0).sort((a, b) => a - b), [0, 1]);

      const ridgeIdx = walkSmartFill(buildClientAdjacencyMap(makeRidgeRoofGeometry(true)), 0, {
        mode: 'ridge', ridgeAngleDeg: 30, ridgeConvexity: 'convex', infillSlivers: false, infillHoles: false,
      }).sort((a, b) => a - b);
      const ridgeNonIdx = walkSmartFill(buildClientAdjacencyMap(makeRidgeRoofGeometry(false)), 0, {
        mode: 'ridge', ridgeAngleDeg: 30, ridgeConvexity: 'convex', infillSlivers: false, infillHoles: false,
      }).sort((a, b) => a - b);
      assert.deepEqual(ridgeIdx, ridgeNonIdx);
      assert.deepEqual(ridgeIdx, [0, 1, 2, 3]);
    });

    it('filters overhangs accurately under rotated matrixWorld and supports proposeRegionOnClient', () => {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
      );
      const map = buildClientAdjacencyMap(geom);
      const identity = new THREE.Matrix4().identity();
      const flipped = new THREE.Matrix4().makeRotationX(Math.PI);

      assert.deepEqual(walkSmartFill(map, 0, { overhangOnly: true, overhangAngleDeg: 45, matrixWorld: identity }), [0]);
      assert.deepEqual(walkSmartFill(map, 1, { overhangOnly: true, overhangAngleDeg: 45, matrixWorld: identity }), []);
      assert.deepEqual(walkSmartFill(map, 0, { overhangOnly: true, overhangAngleDeg: 45, matrixWorld: flipped }), []);
      assert.deepEqual(walkSmartFill(map, 1, { overhangOnly: true, overhangAngleDeg: 45, matrixWorld: flipped }), [1]);

      const proposed = proposeRegionOnClient(map, 1, { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', overhangOnly: true }, flipped);
      assert.deepEqual(proposed, [1]);
    });

    it('walkSmartSurface and infillSliversAndHoles match across indexed and non-indexed meshes', () => {
      for (const indexed of [true, false]) {
        const quad = new THREE.BufferGeometry();
        quad.setAttribute(
          'position',
          new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0]), 3),
        );
        if (indexed) quad.setIndex([0, 1, 2, 3, 4, 5]);
        const mesh = new THREE.Mesh(quad);
        const seedPt = new THREE.Vector3(2, 2, 0);

        const all = walkSmartSurface(0, 15, seedPt, mesh, { dihedralAngleDeg: 35, cameraDir: new THREE.Vector3(0, 0, -1) });
        assert.ok(all.faceIds.has(0) || all.boundaryFaceIds.has(0));
        assert.ok(all.faceIds.has(1) || all.boundaryFaceIds.has(1));

        const oh = walkSmartSurface(0, 15, seedPt, mesh, { dihedralAngleDeg: 35, overhangOnly: true, overhangAngleDeg: 45 });
        assert.equal(oh.faceIds.size + oh.boundaryFaceIds.size, 0);

        const holeMap = buildClientAdjacencyMap(makeHoleSurroundGeometry(indexed));
        assert.deepEqual(infillSliversAndHoles(holeMap, [1, 2, 3]).sort((a, b) => a - b), [0, 1, 2, 3]);
      }
    });
  });

  describe('3. Laplacian Macro-Normal Smoothing (useMacroNormals)', () => {
    it('floods across a corrugated/bumpy plane when useMacroNormals is enabled while raw normals stop', () => {
      for (const indexed of [true, false]) {
        const geom = makeCorrugatedPlane(indexed);
        const adj = buildClientAdjacencyMap(geom);
        const centerSeed = Math.floor(adj.faceCount / 2);

        const macro1 = getOrComputeMacroNormals(adj, 15, 0.5);
        const macro2 = getOrComputeMacroNormals(adj, 15, 0.5);
        assert.equal(macro1, macro2, 'Expected cached macro-normals Float32Array');
        assert.equal(macro1.length, adj.faceCount * 3);

        // Verify smoothed center normal closely aligns with macro plane +Z
        const cBase = centerSeed * 3;
        const len = Math.hypot(macro1[cBase], macro1[cBase + 1], macro1[cBase + 2]);
        assert.ok(Math.abs(len - 1) < 1e-4, 'Macro normal should be unit length');
        assert.ok(macro1[cBase + 2] > 0.95, `Expected smoothed Z > 0.95, got ${macro1[cBase + 2]}`);

        const rawFlood = walkSmartFill(adj, centerSeed, {
          mode: 'planar',
          dihedralAngleDeg: 25,
          infillSlivers: false,
          infillHoles: false,
          useMacroNormals: false,
        });
        const macroFlood = walkSmartFill(adj, centerSeed, {
          mode: 'planar',
          dihedralAngleDeg: 25,
          infillSlivers: false,
          infillHoles: false,
          useMacroNormals: true,
        });

        assert.ok(
          rawFlood.length < adj.faceCount * 0.1,
          `Raw normals should shatter on corrugated plane (${indexed ? 'indexed' : 'non-indexed'}), got ${rawFlood.length}/${adj.faceCount}`,
        );
        assert.ok(
          macroFlood.length > adj.faceCount * 0.9,
          `Macro normals should flood corrugated plane (${indexed ? 'indexed' : 'non-indexed'}), got ${macroFlood.length}/${adj.faceCount}`,
        );
      }
    });
  });

  describe('4. Synthetic 20,000-Face Benchmark', () => {
    it('floods 20,000 triangles and batch-commits OverlayTreeManager within budget', () => {
      const plane = new THREE.PlaneGeometry(100, 100, 100, 100);
      const map = buildClientAdjacencyMap(plane);
      assert.equal(map.faceCount, 20000);

      walkSmartFill(map, 0, { mode: 'planar', infillSlivers: false, infillHoles: false });

      const start = performance.now();
      let resultCount = 0;
      for (let i = 0; i < 5; i++) {
        resultCount = walkSmartFill(map, 0, { mode: 'planar', infillSlivers: false, infillHoles: false }).length;
      }
      const avgMs = (performance.now() - start) / 5;
      assert.equal(resultCount, 20000);
      assert.ok(avgMs < 50, `Expected 20k flood < 50ms, got ${avgMs.toFixed(2)}ms`);

      const tree = new OverlayTreeManager();
      const ids = Array.from({ length: 20000 }, (_, i) => i);
      const t0 = performance.now();
      tree.paintMacroFacesBatch(ids, 'roi-bench');
      const commitMs = performance.now() - t0;
      assert.equal(tree.getFaceCount(), 20000);
      assert.ok(commitMs < 50, `Expected 20k batch commit < 50ms, got ${commitMs.toFixed(2)}ms`);

      tree.paintMacroFacesBatch([10, 20, 30], 'erase');
      assert.equal(tree.getFaceCount(), 19997);
    });
  });
});
