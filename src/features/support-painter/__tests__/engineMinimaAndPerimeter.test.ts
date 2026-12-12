import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { PaintRegion } from '../core/types';
import {
  buildFullMeshTopology,
  computeGeodesicMedialSpine,
  extractRoiTriangles,
  extractWorldRoiGeometry,
  processMinima,
  processPerimeter,
  snapPointToRoiTriangles,
} from '../engine';

/** Builds a closed box with a subdivided bottom or top face, or a dimpled top surface. */
function buildClosedDimpledBlock(): {
  geometry: THREE.BufferGeometry;
  bottomFaceIds: number[];
  topBowlFaceIds: number[];
} {
  // 5x5 grid on top (Z=10 with central dimple dipping to Z=6) and 5x5 grid on bottom (Z=0 flat),
  // plus stitched perimeter side walls to form a watertight closed solid.
  const n = 5;
  const xs = [-8, -4, 0, 4, 8];
  const ys = [-8, -4, 0, 4, 8];
  const positions: number[] = [];
  const indices: number[] = [];

  // Bottom vertices: 0..24 at Z = 0
  for (let iy = 0; iy < n; iy++) {
    for (let ix = 0; ix < n; ix++) {
      positions.push(xs[ix], ys[iy], 0);
    }
  }
  // Top vertices: 25..49 at Z = 10, center (2,2) dipped to Z = 6.0 (concave top bowl!)
  for (let iy = 0; iy < n; iy++) {
    for (let ix = 0; ix < n; ix++) {
      const isCenter = ix === 2 && iy === 2;
      const isRing = Math.abs(ix - 2) <= 1 && Math.abs(iy - 2) <= 1 && !isCenter;
      const z = isCenter ? 6.0 : isRing ? 8.5 : 10.0;
      positions.push(xs[ix], ys[iy], z);
    }
  }

  const bottomFaceIds: number[] = [];
  const topBowlFaceIds: number[] = [];
  const addTri = (a: number, b: number, c: number, bucket?: number[]) => {
    const fid = indices.length / 3;
    indices.push(a, b, c);
    bucket?.push(fid);
  };

  // Bottom faces (outward normal = -Z => CW from +Z)
  for (let iy = 0; iy < n - 1; iy++) {
    for (let ix = 0; ix < n - 1; ix++) {
      const a = iy * n + ix;
      const b = a + 1;
      const c = a + n;
      const d = c + 1;
      addTri(a, c, b, bottomFaceIds);
      addTri(b, c, d, bottomFaceIds);
    }
  }

  // Top faces (outward normal = +Z => CCW from +Z)
  const topOff = n * n;
  for (let iy = 0; iy < n - 1; iy++) {
    for (let ix = 0; ix < n - 1; ix++) {
      const a = topOff + iy * n + ix;
      const b = a + 1;
      const c = a + n;
      const d = c + 1;
      addTri(a, b, c, topBowlFaceIds);
      addTri(b, d, c, topBowlFaceIds);
    }
  }

  // Perimeter side walls closing the solid
  const stitchWall = (botA: number, botB: number) => {
    const topA = topOff + botA;
    const topB = topOff + botB;
    addTri(botA, botB, topB);
    addTri(botA, topB, topA);
  };
  for (let i = 0; i < n - 1; i++) {
    stitchWall(i, i + 1); // y = -8 edge
    stitchWall((n - 1) * n + (n - 1 - i), (n - 1) * n + (n - 2 - i)); // y = +8 edge
    stitchWall((i + 1) * n, i * n); // x = -8 edge
    stitchWall(i * n + (n - 1), (i + 1) * n + (n - 1)); // x = +8 edge
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return { geometry, bottomFaceIds, topBowlFaceIds };
}

/** Builds a flat downward-facing triangulated L-shaped ROI surface in XY at Z = 5. */
function buildLShapedDownwardGrid(): THREE.BufferGeometry {
  // Grid over [0..12] x [0..12] with step 1.5 mm (8x8 cells), keeping only L cells (x < 3 or y < 3)
  const step = 1.5;
  const cells = 8;
  const positions: number[] = [];
  const indices: number[] = [];
  const vMap = new Map<string, number>();

  const getV = (ix: number, iy: number): number => {
    const k = `${ix}_${iy}`;
    const existing = vMap.get(k);
    if (existing !== undefined) return existing;
    const id = positions.length / 3;
    positions.push(ix * step, iy * step, 5.0);
    vMap.set(k, id);
    return id;
  };

  for (let iy = 0; iy < cells; iy++) {
    for (let ix = 0; ix < cells; ix++) {
      // Keep bottom horizontal bar (iy < 2 => y in [0, 3]) and left vertical bar (ix < 2 => x in [0, 3])
      if (ix >= 2 && iy >= 2) continue;
      const a = getV(ix, iy);
      const b = getV(ix + 1, iy);
      const c = getV(ix, iy + 1);
      const d = getV(ix + 1, iy + 1);
      // Downward-facing normal (0, 0, -1)
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

describe('Engine Suite 2: MinimaProcessor & PerimeterProcessor', () => {
  describe('1. MinimaProcessor full-mesh topology, plateau collapse & hybrid -Z solidness', () => {
    it('rejects painted ROI stroke-rim false minima using full-mesh 1-ring topology', () => {
      // Inclined ramp sloping upward in +Z along +X: Z = X (no local minimum anywhere except X=0)
      const geom = new THREE.PlaneGeometry(20, 10, 10, 4);
      const pos = geom.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        pos.setXYZ(i, x, y, x + 15);
      }
      geom.computeVertexNormals();
      const mesh = new THREE.Mesh(geom);

      // Paint ONLY the upper half (faces whose centroid X > 0)
      const idx = geom.getIndex()!;
      const upperFaces = new Set<number>();
      for (let f = 0; f < idx.count / 3; f++) {
        const cx = (pos.getX(idx.getX(f * 3)) + pos.getX(idx.getX(f * 3 + 1)) + pos.getX(idx.getX(f * 3 + 2))) / 3;
        if (cx > 0) upperFaces.add(f);
      }
      const region: PaintRegion = {
        id: 'reg-upper',
        modelId: 'm1',
        name: 'Upper Ramp',
        slotId: 1,
        visible: true,
        locked: false,
        faceIds: upperFaces,
        subTriangleCount: upperFaces.size,
        surfaceAreaMm2: 100,
        createdAt: 0,
      };

      const extracted = extractWorldRoiGeometry({ mesh, regions: [region] });
      const roiFaces = extracted.regionFaceIndices.get('reg-upper')!;

      const minima = processMinima({
        geometry: extracted.worldGeometry,
        triangleIds: roiFaces,
        fullMeshTopology: extracted.fullMeshTopology,
      });
      assert.equal(minima.length, 0, 'painted stroke rim on inclined ramp must produce 0 false minima');
    });

    it('collapses coplanar Z=const bottom plateau to single centroid and rejects top concave bowl via -Z raycast', () => {
      const { geometry, bottomFaceIds, topBowlFaceIds } = buildClosedDimpledBlock();
      const fullMeshTopology = buildFullMeshTopology(geometry);

      // 1. Flat 5x5 bottom plateau (25 vertices all at Z=0) collapses to ONE centroid minimum
      const bottomMinima = processMinima({
        geometry,
        triangleIds: bottomFaceIds,
        fullMeshTopology,
        maxNormalZ: -0.05,
      });
      assert.equal(bottomMinima.length, 1, 'flat 25-vertex bottom plateau must collapse to 1 centroid minimum');
      assert.ok(Math.abs(bottomMinima[0].position.x) < 1e-3);
      assert.ok(Math.abs(bottomMinima[0].position.y) < 1e-3);
      assert.ok(Math.abs(bottomMinima[0].position.z) < 1e-3);

      // 2. Even if maxNormalZ is set stricter (-1.5) so bottom triggers hybrid -Z even-odd check,
      // exterior bottom has 0 downward hits (even) and is KEPT!
      const bottomHybrid = processMinima({
        geometry,
        triangleIds: bottomFaceIds,
        fullMeshTopology,
        maxNormalZ: -1.5,
      });
      assert.equal(bottomHybrid.length, 1, 'exterior flat-bottom tip must pass -Z even-odd raycast (0 hits = even)');

      // 3. Top-surface concave bowl at (0, 0, 6) has normal +Z > -0.05 and solid bottom at Z=0 below (1 hit = odd)
      const topBowlMinima = processMinima({
        geometry,
        triangleIds: topBowlFaceIds,
        fullMeshTopology,
        maxNormalZ: -0.05,
      });
      assert.equal(topBowlMinima.length, 0, 'top-surface concave bowl must be rejected by hybrid -Z even-odd solidness check');
    });

    it('consolidates minima within 45-degree self-support cone to existing trunks with leaf priority 950', () => {
      // Two inverted pyramid tips at (-6, 0, 5) and (+6, 0, 5) pointing downward
      const positions = [
        // Tip A at (-6, 0, 5)
        -6, 0, 5, -8, -2, 8, -4, -2, 8, -4, 2, 8, -8, 2, 8,
        // Tip B at (+6, 0, 5)
        6, 0, 5, 4, -2, 8, 8, -2, 8, 8, 2, 8, 4, 2, 8,
      ];
      const indices = [
        0, 2, 1, 0, 3, 2, 0, 4, 3, 0, 1, 4,
        5, 7, 6, 5, 8, 7, 5, 9, 8, 5, 6, 9,
      ];
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geom.setIndex(indices);
      geom.computeVertexNormals();

      const cands = processMinima({
        geometry: geom,
        triangleIds: [0, 1, 2, 3, 4, 5, 6, 7],
        branchConsolidation: { enabled: true, searchRadiusMm: 5.0, maxBranchAngleDeg: 45 },
        existingTrunks: [
          // Inside 45-deg cone of Tip A: deltaR = 1.5 <= deltaZ = 3.0, target.z = 2 <= 5
          { id: 'trunk-1', position: new THREE.Vector3(-4.5, 0, 2.0) },
          // Outside 45-deg cone of Tip B: deltaR = 3.0 > deltaZ = 1.0
          { id: 'trunk-far', position: new THREE.Vector3(9.0, 0, 4.0) },
        ],
      });

      assert.equal(cands.length, 2);
      const tipA = cands.find((c) => c.position.x < 0)!;
      const tipB = cands.find((c) => c.position.x > 0)!;
      assert.equal(tipA.branchToTrunkId, 'trunk-1');
      assert.equal(tipA.priority, 950);
      assert.equal(tipB.branchToTrunkId, undefined);
      assert.equal(tipB.priority, 1000);
    });
  });

  describe('2. PerimeterProcessor boundary, dihedral ridge & L-shaped geodesic midline', () => {
    it('quantizes closed boundary loops cleanly with EDT inset and seam collision guard', () => {
      // 12x12 mm downward horizontal square at Z = 4
      const geom = new THREE.PlaneGeometry(12, 12, 4, 4);
      geom.rotateX(Math.PI); // normal = (0, 0, -1)
      geom.translate(0, 0, 4);
      const faceIds = Array.from({ length: geom.getIndex()!.count / 3 }, (_, i) => i);

      const cands = processPerimeter({
        geometry: geom,
        triangleIds: faceIds,
        placementMode: 'boundary',
        insetDistanceMm: 1.0,
        baseSpacingMm: 2.5,
      });

      // Inset 12x12 by 1mm => ~10x10 loop (perimeter ~40mm) / 2.5mm => ~16 candidates
      assert.ok(cands.length >= 12 && cands.length <= 20, `expected ~16 boundary candidates, got ${cands.length}`);
      for (const c of cands) {
        assert.ok(Math.abs(c.position.x) <= 5.2 && Math.abs(c.position.y) <= 5.2, 'candidates must respect 1 mm EDT inset');
        assert.equal(c.placementMode, 'boundary');
        assert.equal(c.priority, 500);
      }

      // Seam N-1 / 0 distance must respect minimum seam guard
      const seamDist = cands[0].position.distanceTo(cands[cands.length - 1].position);
      assert.ok(seamDist >= 1.25 - 1e-4, `seam distance ${seamDist} violated N-1/0 collision guard`);
    });

    it('detects dihedral crease ridges in ridge mode with priority 520', () => {
      // V-shaped downward keel along X in [0, 12], crease at Y = 0, Z = 2; wings rising to Z = 6 at Y = +/- 4
      const positions = [
        0, 0, 2, 12, 0, 2,
        0, -4, 6, 12, -4, 6,
        0, 4, 6, 12, 4, 6,
      ];
      const indices = [
        0, 1, 2, 1, 3, 2, // wing -Y (downward normal)
        0, 4, 1, 1, 4, 5, // wing +Y (downward normal)
      ];
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geom.setIndex(indices);
      geom.computeVertexNormals();

      const cands = processPerimeter({
        geometry: geom,
        triangleIds: [0, 1, 2, 3],
        placementMode: 'ridge',
        ridgeAngleThresholdDeg: 20,
        baseSpacingMm: 3.0,
      });

      assert.ok(cands.length >= 4, `expected >= 4 ridge candidates along 12mm keel, got ${cands.length}`);
      for (const c of cands) {
        assert.ok(Math.abs(c.position.y) < 0.05, `ridge candidate y=${c.position.y} must lie on dihedral crease`);
        assert.ok(Math.abs(c.position.z - 2.0) < 0.05);
        assert.equal(c.placementMode, 'ridge');
        assert.equal(c.priority, 520);
      }
    });

    it('keeps L-shaped midline candidates strictly on-manifold via medialSpineSolver fallback', () => {
      const geom = buildLShapedDownwardGrid();
      const faceCount = geom.getIndex()!.count / 3;
      const faceIds = Array.from({ length: faceCount }, (_, i) => i);
      const roiTris = extractRoiTriangles(geom, faceIds);

      const spine = computeGeodesicMedialSpine(geom, faceIds);
      assert.ok(spine.points.length >= 4, 'geodesic medial spine should span the L-shape');

      const cands = processPerimeter({
        geometry: geom,
        triangleIds: faceIds,
        placementMode: 'midline',
        baseSpacingMm: 2.0,
      });

      assert.ok(cands.length >= 6, `expected >= 6 midline candidates across L-shape, got ${cands.length}`);

      let hasHorizontalArm = false;
      let hasVerticalArm = false;
      for (const c of cands) {
        const snapped = snapPointToRoiTriangles(c.position, c.normal, roiTris);
        assert.ok(
          Math.sqrt(snapped.distSq) < 0.05,
          `midline candidate (${c.position.x.toFixed(2)}, ${c.position.y.toFixed(2)}) drifted off L-manifold`,
        );
        // Must NEVER enter the concave empty quadrant x > 3.1 && y > 3.1
        assert.ok(
          !(c.position.x > 3.1 && c.position.y > 3.1),
          `midline candidate (${c.position.x.toFixed(2)}, ${c.position.y.toFixed(2)}) cut across concave corner`,
        );
        if (c.position.x > 6.0 && c.position.y <= 3.05) hasHorizontalArm = true;
        if (c.position.y > 6.0 && c.position.x <= 3.05) hasVerticalArm = true;
      }

      assert.ok(hasHorizontalArm && hasVerticalArm, 'midline must cover both arms of the concave L-shape');
    });
  });
});
