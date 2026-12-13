import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { buildClientAdjacencyMap } from '../brushes/meshAdjacency';
import { walkSmartFill } from '../brushes/smartFillFlood';
import { commitPostBuildStagingState } from '../builder/painterBuildHelpers';
import type {
  FailedPlacementCandidate, PaintRegion, PipelineExecutionResult, SupportCandidate,
} from '../core/types';
import {
  createLoopSpacingEvaluator, executePipeline, extractRoiTriangles, insetLoopsByEdt2D,
  processInfill, sampleClosedLoopSymmetricFromZMinima, sampleOpenPolylineSymmetricFromZMinima,
  SuppressionIndex,
} from '../engine';
import { BUILT_IN_PRESET_IDS } from '../state/builtInStackPresets';
import { buildOperationWithId, createBuiltInSlotOperations, createDefaultSlotConfigs } from '../state/presetBrushes';
import { buildModelRegionsUpdatePatch } from '../state/roiStackOptions';
import { useSupportPainterStore } from '../state/store';

type TriDef = [[number, number, number], [number, number, number], [number, number, number]];

function buildGeometryFromTris(tris: TriDef[]): THREE.BufferGeometry {
  const pos = new Float32Array(tris.length * 9);
  for (let i = 0; i < tris.length; i++) {
    for (let v = 0; v < 3; v++) {
      pos[i * 9 + v * 3] = tris[i][v][0];
      pos[i * 9 + v * 3 + 1] = tris[i][v][1];
      pos[i * 9 + v * 3 + 2] = tris[i][v][2];
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.computeVertexNormals();
  return geom;
}

function makeDownwardGridMesh(
  x0: number, x1: number, y0: number, y1: number, nx: number, ny: number, zFn: (x: number, y: number) => number,
): THREE.BufferGeometry {
  const tris: TriDef[] = [];
  const dx = (x1 - x0) / nx, dy = (y1 - y0) / ny;
  for (let ix = 0; ix < nx; ix++) {
    for (let iy = 0; iy < ny; iy++) {
      const xa = x0 + ix * dx, xb = xa + dx, ya = y0 + iy * dy, yb = ya + dy;
      const p00: [number, number, number] = [xa, ya, zFn(xa, ya)];
      const p10: [number, number, number] = [xb, ya, zFn(xb, ya)];
      const p11: [number, number, number] = [xb, yb, zFn(xb, yb)];
      const p01: [number, number, number] = [xa, yb, zFn(xa, yb)];
      tris.push([p00, p01, p11], [p00, p11, p10]);
    }
  }
  return buildGeometryFromTris(tris);
}

/**
 * Flat +Z plane attached to 90-deg vertical walls with:
 * - Face 0: 90-deg wall on a non-manifold 3-face edge (before the two flat faces sharing it),
 * - Degenerate T-junction stitch + 90-deg wall ear sharing edges with flat faces,
 * - Sealed 7-triangle (<= 10) 90-deg triangular pit (6 vertical walls + 1 bottom cap, zero -1 edges).
 */
function buildCornerWrapStressMesh(reverseOrder = false): {
  geom: THREE.BufferGeometry; flatIds: number[]; wallIds: number[]; seedFace: number;
} {
  const tagged: Array<{ tri: TriDef; kind: 'flat' | 'wall' | 'stitch' | 'pitBottom' }> = [];
  const push = (kind: 'flat' | 'wall' | 'stitch' | 'pitBottom', ...tris: TriDef[]) => {
    for (const tri of tris) tagged.push({ tri, kind });
  };

  // Non-manifold 3-face edge (0,0,0)-(2,0,0): 90-deg wall FIRST (faceId = 0) before two flat faces
  push('wall', [[0, 0, 0], [2, 0, 0], [1, 0, -2]]);
  push('flat',
    [[0, 0, 0], [2, 0, 0], [2, 2, 0]], [[0, 0, 0], [2, 2, 0], [0, 2, 0]],
    [[0, -2, 0], [2, -2, 0], [2, 0, 0]], [[0, -2, 0], [2, 0, 0], [0, 0, 0]],
    [[2, 0, 0], [3, 0, 0], [2, 2, 0]], [[3, 0, 0], [4, 0, 0], [4, 2, 0]], [[3, 0, 0], [4, 2, 0], [2, 2, 0]],
  );
  // T-junction stitch bridging two flat edges to a 90-deg wall ear
  push('stitch', [[2, 0, 0], [3, 0, 0], [4, 0, 0]]);
  push('wall', [[2, 0, 0], [4, 0, 0], [3, 0, -2]]);

  // Flat ring around triangular pit A=(1,3,0), B=(3,3,0), C=(2,5,0)
  const A: [number, number, number] = [1, 3, 0], B: [number, number, number] = [3, 3, 0], C: [number, number, number] = [2, 5, 0];
  const Ab: [number, number, number] = [1, 3, -2], Bb: [number, number, number] = [3, 3, -2], Cb: [number, number, number] = [2, 5, -2];
  const O0: [number, number, number] = [0, 2, 0], O1: [number, number, number] = [2, 2, 0], O2: [number, number, number] = [4, 2, 0];
  const O3: [number, number, number] = [4, 6, 0], O4: [number, number, number] = [0, 6, 0];
  push('flat',
    [O0, O1, A], [O1, B, A], [O1, O2, B], [O2, O3, B], [O3, C, B], [O3, O4, C], [O4, A, C], [O4, O0, A],
    [[4, 2, 0], [6, 2, 0], [6, 6, 0]], [[4, 2, 0], [6, 6, 0], [4, 6, 0]],
  );
  // Sealed 7-triangle (<= 10) 90-deg pit: 6 vertical wall tris + 1 bottom cap at z=-2
  push('wall', [A, B, Bb], [A, Bb, Ab], [B, C, Cb], [B, Cb, Bb], [C, A, Ab], [C, Ab, Cb]);
  push('pitBottom', [Ab, Bb, Cb]);

  const ordered = reverseOrder ? [...tagged].reverse() : tagged;
  const flatIds: number[] = [], wallIds: number[] = [];
  ordered.forEach((t, idx) => {
    if (t.kind === 'flat') flatIds.push(idx);
    else if (t.kind === 'wall') wallIds.push(idx);
  });
  return { geom: buildGeometryFromTris(ordered.map((t) => t.tri)), flatIds, wallIds, seedFace: flatIds[0] };
}

function makeCandidate(
  id: string, slotId: 1 | 2 | 9, stage: 'minima' | 'perimeter' | 'infill', stageId: string,
  regionId: string, x: number, y: number, z: number, spacingMm = 2.0,
): SupportCandidate {
  return {
    id, slotId, stage, stageId, regionId, faceId: 0, spacingMm,
    priority: stage === 'minima' ? 1000 : stage === 'perimeter' ? 500 : 300,
    position: new THREE.Vector3(x, y, z),
    normal: new THREE.Vector3(0, 0, -1),
  };
}

function makeRegion(id: string, slotId: 1 | 2, locked = false): PaintRegion {
  return {
    id, modelId: 'm-prune', slotId, name: id, visible: true, locked,
    faceIds: new Set([0, 1]), subTriangleCount: 2, surfaceAreaMm2: 10, createdAt: 1,
  };
}

describe('V4.5 regression suite: SmartFill wrap immunity, suppression, symmetric perimeter, minima-seeded infill, and preview lifecycle', () => {
  it('1. SmartFill (planar) and ExtraFill (smooth, coplanar) reject 90-deg wall wrap across 1-40 deg dihedral and permutations', () => {
    for (const reverseOrder of [false, true]) {
      const { geom, flatIds, wallIds, seedFace } = buildCornerWrapStressMesh(reverseOrder);
      const adj = buildClientAdjacencyMap(geom);
      const wallSet = new Set(wallIds);
      const sealedPitWalls = wallIds.filter((f) => {
        const b = f * 3;
        return adj.faceEdgeNeighbors[b] !== -1 && adj.faceEdgeNeighbors[b + 1] !== -1 && adj.faceEdgeNeighbors[b + 2] !== -1;
      }).length;
      assert.ok(sealedPitWalls >= 6, '90-deg pit walls must be sealed with zero open edges');

      for (const mode of ['planar', 'smooth', 'coplanar'] as const) {
        for (const dihedralAngleDeg of [1, 15, 40]) {
          const painted = walkSmartFill(adj, seedFace, { mode, dihedralAngleDeg, infillSlivers: true, infillHoles: true });
          const paintedSet = new Set(painted);
          assert.equal(flatIds.filter((f) => !paintedSet.has(f)).length, 0, `mode=${mode} deg=${dihedralAngleDeg} rev=${reverseOrder}: 100% flat`);
          assert.equal(painted.filter((f) => wallSet.has(f)).length, 0, `mode=${mode} deg=${dihedralAngleDeg} rev=${reverseOrder}: 0 wall`);
        }
      }
      geom.dispose();
    }
  });

  it('2. enforces infill-only suppression across all 12 presets, skips same-card self-suppression, preserves double-perimeter, and orders minima before infill', () => {
    assert.equal(BUILT_IN_PRESET_IDS.length, 12);
    for (const presetId of BUILT_IN_PRESET_IDS) {
      const ops = createBuiltInSlotOperations(presetId, 1);
      assert.ok(ops.length > 0);
      for (const op of ops) {
        assert.equal(op.suppression.scope, 'current', `${presetId}/${op.type}`);
        assert.equal(op.suppression.suppressMinima, false, `${presetId}/${op.type}`);
        assert.equal(op.suppression.suppressPerimeter, false, `${presetId}/${op.type}`);
        assert.equal(op.suppression.suppressInfill, true, `${presetId}/${op.type}`);
      }
    }
    for (const type of ['minima', 'perimeter', 'infill'] as const) {
      const op = buildOperationWithId(type, `test-${type}`);
      assert.equal(op.suppression.scope, 'current');
      assert.equal(op.suppression.suppressMinima, false);
      assert.equal(op.suppression.suppressPerimeter, false);
      assert.equal(op.suppression.suppressInfill, true);
    }

    // SuppressionIndex skips same-card (stageId + regionId) self-suppression while enforcing cross-stage suppression
    const idx = new SuppressionIndex();
    const suppressPerim = { scope: 'current' as const, suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 1.0 };
    assert.equal(idx.tryInsert(makeCandidate('p1', 9, 'perimeter', 'card-A', 'roi-1', 0, 0, 0, 2.0), suppressPerim).accepted, true);
    assert.equal(idx.tryInsert(makeCandidate('p2', 9, 'perimeter', 'card-A', 'roi-1', 0.1, 0, 0, 2.0), suppressPerim).accepted, true);
    const cross = idx.tryInsert(makeCandidate('p3', 9, 'perimeter', 'card-B', 'roi-1', 0.1, 0, 0, 2.0), suppressPerim);
    assert.equal(cross.accepted, false);
    assert.equal(cross.reason, 'suppressed_by_priority');

    // PipelineExecutor with double-perimeter-demo preserves outer (0.2) & inner (1.0, wrap 0.25) while suppressing Stage 3 Infill
    const plateGeom = makeDownwardGridMesh(-6, 6, -6, 6, 12, 12, (x) => 10 + 0.25 * (x + 6));
    const plateFaces = Array.from({ length: plateGeom.getAttribute('position').count / 3 }, (_, i) => i);
    const configs = createDefaultSlotConfigs();
    const dpRes = executePipeline({
      worldGeometry: plateGeom, slotConfigs: configs,
      regions: [{
        id: 'roi-dp', modelId: 'm-dp', slotId: 9, name: 'DP', visible: true, locked: false,
        faceIds: new Set(plateFaces), subTriangleCount: plateFaces.length, surfaceAreaMm2: 144, createdAt: 1,
      }],
      regionFaceIndices: new Map([['roi-dp', plateFaces]]),
    });
    const mP1 = dpRes.stageMetrics.find((m) => m.stageId === 'slot-9-perimeter');
    const mP2 = dpRes.stageMetrics.find((m) => m.stageId === 'slot-9-perimeter-2');
    const mInf = dpRes.stageMetrics.find((m) => m.stageId === 'slot-9-infill');
    assert.ok(mP1 && mP1.acceptedCount > 0 && mP1.suppressedCount === 0);
    assert.ok(mP2 && mP2.acceptedCount > 0 && mP2.suppressedCount === 0);
    assert.ok(mInf && mInf.suppressedCount > 0);
    plateGeom.dispose();

    // PipelineExecutor executes minima before infill even when override stack lists [infill, minima]
    const bowlGeom = makeDownwardGridMesh(-6, 6, -6, 6, 12, 12, (x, y) => 5 + 0.12 * (x * x + y * y));
    const bowlFaces = Array.from({ length: bowlGeom.getAttribute('position').count / 3 }, (_, i) => i);
    const orderRes = executePipeline({
      worldGeometry: bowlGeom, slotConfigs: configs,
      regions: [{
        id: 'roi-rev', modelId: 'm-rev', slotId: 1, name: 'Rev', visible: true, locked: false,
        faceIds: new Set(bowlFaces), subTriangleCount: bowlFaces.length, surfaceAreaMm2: 144, createdAt: 1,
        stackOverride: { presetId: 'custom-rev', operations: [buildOperationWithId('infill', 'ov-inf'), buildOperationWithId('minima', 'ov-min')] },
      }],
      regionFaceIndices: new Map([['roi-rev', bowlFaces]]),
    });
    assert.deepEqual(orderRes.stageMetrics.map((m) => m.type), ['minima', 'infill']);
    const minCands = orderRes.acceptedCandidates.filter((c) => c.stage === 'minima');
    const infCands = orderRes.acceptedCandidates.filter((c) => c.stage === 'infill');
    assert.ok(minCands.length > 0 && infCands.length > 0);
    for (const inf of infCands) {
      for (const mn of minCands) assert.ok(inf.position.distanceTo(mn.position) >= mn.spacingMm - 1e-3);
    }
    bowlGeom.dispose();
  });

  it('3. seeds Poisson infill from Minima keepOutMm, radiates Bridson neighbors, and fills 0-Minima & disconnected sub-islands', () => {
    const gA = makeDownwardGridMesh(-8, 8, -8, 8, 8, 8, () => 10);
    const gB = makeDownwardGridMesh(20, 30, -5, 5, 5, 5, () => 10);
    const aPos = gA.getAttribute('position').array as Float32Array;
    const bPos = gB.getAttribute('position').array as Float32Array;
    const combinedPos = new Float32Array(aPos.length + bPos.length);
    combinedPos.set(aPos, 0);
    combinedPos.set(bPos, aPos.length);
    const combinedGeom = new THREE.BufferGeometry();
    combinedGeom.setAttribute('position', new THREE.BufferAttribute(combinedPos, 3));
    combinedGeom.computeVertexNormals();
    const allFaces = Array.from({ length: combinedPos.length / 9 }, (_, i) => i);

    const seedPos = new THREE.Vector3(0, 0, 10), keepOutMm = 3.0;
    const seeded = processInfill(
      { geometry: combinedGeom, triangleIds: allFaces, pattern: 'poisson', baseSpacingMm: 2.0, seed: 42 },
      [{ position: seedPos, normal: new THREE.Vector3(0, 0, -1), keepOutMm }],
    );
    assert.ok(seeded.length > 10);
    assert.equal(seeded.filter((c) => c.position.distanceTo(seedPos) < keepOutMm - 1e-4).length, 0, '0 inside keepOutMm');
    assert.ok(seeded.filter((c) => { const d = c.position.distanceTo(seedPos); return d >= keepOutMm - 1e-4 && d <= keepOutMm * 2.05; }).length >= 3);
    assert.ok(seeded.filter((c) => c.position.x >= 19.5).length > 0, 'disconnected sub-island filled');

    const zeroMinima = processInfill({ geometry: gB, triangleIds: Array.from({ length: bPos.length / 9 }, (_, i) => i), pattern: 'poisson', baseSpacingMm: 2.0, seed: 7 });
    assert.ok(zeroMinima.length > 0, '0-Minima ROI filled');
    gA.dispose(); gB.dispose(); combinedGeom.dispose();
  });

  it('4. wraps closed & open perimeters symmetrically from Z-minima with per-loop Z-gradient and drops collapsed >= 0.5 mm insets', () => {
    const tiltedGeom = makeDownwardGridMesh(-12, 12, -2, 22, 12, 12, (_x, y) => 0.5 * y);
    const islandTris = extractRoiTriangles(tiltedGeom, Array.from({ length: tiltedGeom.getAttribute('position').count / 3 }, (_, i) => i));
    const N = 64, planeN = new THREE.Vector3(0, 0.5, -1).normalize();
    const loopPts: THREE.Vector3[] = [], loopNorms: THREE.Vector3[] = [];
    for (let i = 0; i < N; i++) {
      const phi = (2 * Math.PI * i) / N, x = 10 * Math.sin(phi), y = 10 * (1 - Math.cos(phi));
      loopPts.push(new THREE.Vector3(x, y, 0.5 * y));
      loopNorms.push(planeN.clone());
    }
    let L = 0;
    for (let i = 0; i < N; i++) L += loopPts[i].distanceTo(loopPts[(i + 1) % N]);

    // Whole-model fallback [0, 100] >> loop [0, 10]: must normalize to [loopMinZ, loopMaxZ]
    const evalSpacing = createLoopSpacingEvaluator({ type: 'linear', baseSpacingMm: 0.6, endSpacingMm: 2.0 }, loopPts, 0, 100);
    assert.ok(Math.abs(evalSpacing(5.0) - 1.3) < 0.05);

    let seq = 0;
    const closedCands = sampleClosedLoopSymmetricFromZMinima({
      points: loopPts, normals: loopNorms, islandTris, evalSpacing, wrapFraction: 0.25,
      meta: { slotId: 9, stageId: 'perim-wrap', idCounter: () => ++seq },
    });
    assert.ok(closedCands.length >= 5);
    assert.ok(closedCands[0].position.distanceTo(new THREE.Vector3(0, 0, 0)) < 1e-2);
    const posArm = closedCands.slice(1).filter((c) => c.position.x > 1e-3);
    const negArm = closedCands.slice(1).filter((c) => c.position.x < -1e-3);
    assert.equal(posArm.length, negArm.length);
    assert.ok(posArm.length >= 2);

    const maxHalfArc = 0.125 * L;
    const arcFromMin = (p: THREE.Vector3) => (Math.abs(Math.atan2(p.x, 10 - p.y)) / (2 * Math.PI)) * L;
    for (let i = 0; i < posArm.length; i++) {
      assert.ok(Math.abs(posArm[i].position.x + negArm[i].position.x) < 0.05);
      assert.ok(Math.abs(posArm[i].position.z - negArm[i].position.z) < 0.05);
      assert.ok(Math.abs(posArm[i].spacingMm - negArm[i].spacingMm) < 0.05);
      assert.ok(arcFromMin(posArm[i].position) <= maxHalfArc + 0.15);
      assert.ok(arcFromMin(negArm[i].position) <= maxHalfArc + 0.15);
    }
    assert.ok(arcFromMin(posArm[posArm.length - 1].position) >= maxHalfArc * 0.65);
    assert.ok(posArm[posArm.length - 1].spacingMm > closedCands[0].spacingMm);

    // Open polyline symmetric wrap from argmin z
    const openPts: THREE.Vector3[] = [], openNorms: THREE.Vector3[] = [];
    for (let i = -10; i <= 10; i++) {
      openPts.push(new THREE.Vector3(i, Math.abs(i), 0.5 * Math.abs(i)));
      openNorms.push(planeN.clone());
    }
    const openCands = sampleOpenPolylineSymmetricFromZMinima({
      points: openPts, normals: openNorms, triangles: islandTris, evalSpacing: () => 1.0,
      wrapFraction: 0.25, mode: 'midline', priority: 500,
      meta: { slotId: 9, stageId: 'open-wrap', idCounter: () => ++seq },
    });
    assert.ok(openCands.length >= 3);
    assert.ok(openCands[0].position.distanceTo(new THREE.Vector3(0, 0, 0)) < 1e-2);
    assert.equal(openCands.slice(1).filter((c) => c.position.x > 1e-3).length, openCands.slice(1).filter((c) => c.position.x < -1e-3).length);
    tiltedGeom.dispose();

    // Collapsed inset drop: narrow ribbon (< 2.0 mm width) with insetDistanceMm = 1.0 returns [] instead of outer loop
    const narrowRibbon: Array<[number, number, number]> = [[0, 0, 5], [12, 0, 5], [12, 1.4, 5], [0, 1.4, 5]];
    assert.deepEqual(insetLoopsByEdt2D([narrowRibbon], 1.0, { strictDropIfCollapsed: true }), []);
    const collapsedSliver: Array<[number, number, number]> = [[0, 0, 5], [10, 10, 5], [10, 10.004, 5], [0, 0.004, 5]];
    assert.deepEqual(insetLoopsByEdt2D([collapsedSliver], 1.0), [], 'collapsed >= 0.5 mm inset must return []');
    assert.equal(insetLoopsByEdt2D([collapsedSliver], 0.2).length, 1, '< 0.5 mm inset retains outer fallback');
  });

  it('5. prunes preview spheres & failures on ROI delete/slot clear/locked-surviving clear and clears built ROI spheres post-build', () => {
    const store = useSupportPainterStore.getState();
    store.resetAllPainterState();
    try {
      const modelId = 'm-prune';
      store.setCurrentModelId(modelId);
      const r1 = makeRegion('r1', 1, false), r2 = makeRegion('r2', 2, false), r3 = makeRegion('r3', 1, true);
      const c1 = makeCandidate('c1', 1, 'minima', 's1', 'r1', 0, 0, 1);
      const c2 = makeCandidate('c2', 2, 'perimeter', 's2', 'r2', 5, 0, 1);
      const c3 = makeCandidate('c3', 1, 'infill', 's3', 'r3', 10, 0, 1);
      const makeFail = (c: SupportCandidate): FailedPlacementCandidate => ({ candidate: c, reason: 'path_blocked' });
      const basePipe: PipelineExecutionResult = {
        acceptedCandidates: [c1, c2, c3], suppressedCandidates: [], blockedCandidates: [],
        stageMetrics: [
          { stageId: 's1', type: 'minima', slotId: 1, generatedCount: 1, acceptedCount: 1, suppressedCount: 0, blockedCount: 0, durationMs: 1 },
          { stageId: 's2', type: 'perimeter', slotId: 2, generatedCount: 1, acceptedCount: 1, suppressedCount: 0, blockedCount: 0, durationMs: 1 },
          { stageId: 's3', type: 'infill', slotId: 1, generatedCount: 1, acceptedCount: 1, suppressedCount: 0, blockedCount: 0, durationMs: 1 },
        ],
        totalDurationMs: 3,
      };
      store.addRegion(r1); store.addRegion(r2); store.addRegion(r3);
      store.setPipelineResult(basePipe, modelId);
      store.setFailedCandidates([makeFail(c1), makeFail(c2), makeFail(c3)], modelId);
      store.setShowCandidatePreview(true);

      // ROI delete (r1) prunes r1, keeps r2 & locked r3
      useSupportPainterStore.setState(buildModelRegionsUpdatePatch(useSupportPainterStore.getState(), modelId, [r2, r3], 'r2'));
      let cur = useSupportPainterStore.getState();
      assert.deepEqual(cur.lastPipelineResult?.acceptedCandidates.map((c) => c.regionId), ['r2', 'r3']);
      assert.deepEqual(cur.failedCandidates.map((f) => f.candidate.regionId), ['r2', 'r3']);

      // Slot 2 clear (removes r2) & clear-all with locked r3 surviving keeps r3 intact
      useSupportPainterStore.setState(buildModelRegionsUpdatePatch(useSupportPainterStore.getState(), modelId, [r3], 'r3'));
      cur = useSupportPainterStore.getState();
      assert.deepEqual(cur.lastPipelineResult?.acceptedCandidates.map((c) => c.regionId), ['r3']);
      assert.deepEqual(cur.failedCandidates.map((f) => f.candidate.regionId), ['r3']);

      // commitPostBuildStagingState: partial single-ROI build keeps unbuilt ROI preview; full build clears & turns off preview
      useSupportPainterStore.setState(buildModelRegionsUpdatePatch(useSupportPainterStore.getState(), modelId, [r1, r2], 'r1'));
      store.setPipelineResult({ ...basePipe, acceptedCandidates: [c1, c2] }, modelId);
      store.setFailedCandidates([makeFail(c1), makeFail(c2)], modelId);
      store.setShowCandidatePreview(true);

      commitPostBuildStagingState(modelId, new Set(['r1']), []);
      cur = useSupportPainterStore.getState();
      assert.deepEqual(cur.lastPipelineResult?.acceptedCandidates.map((c) => c.regionId), ['r2']);
      assert.deepEqual(cur.failedCandidates.map((f) => f.candidate.regionId), ['r2']);
      assert.equal(cur.showCandidatePreview, true);

      commitPostBuildStagingState(modelId, new Set(['r2']), []);
      cur = useSupportPainterStore.getState();
      assert.equal(cur.lastPipelineResult, null);
      assert.equal(cur.failedCandidates.length, 0);
      assert.equal(cur.showCandidatePreview, false);
    } finally {
      store.resetAllPainterState();
    }
  });
});
