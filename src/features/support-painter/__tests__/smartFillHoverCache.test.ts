import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import {
  buildClientAdjacencyMap,
  getOrComputeMacroNormals,
  runMacroNormalPassCSR,
} from '../brushes/meshAdjacency';
import { walkSmartFill, walkSmartFillWithMeta, type SmartFillOptions } from '../brushes/smartFillFlood';
import { SmartFillHoverCache } from '../brushes/smartFillHoverCache';
import { DEFAULT_BRUSH_SETTINGS, type BrushSettings } from '../core/types';

function makeGridGeometry(cols: number, rows: number, cellSize = 1): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(cols * cellSize, rows * cellSize, cols, rows);
}

function makeHolePocketGeometry(): { geom: THREE.BufferGeometry; flatSeed: number; flatOther: number; pocketFace: number } {
  // 4x4 grid (32 triangles): pull center vertex (col=2, row=2, idx=12) down to z=-4.
  // The 6 triangles incident to center vertex are steeply recessed (>45 deg) and enclosed by flat +Z border faces!
  const geom = new THREE.PlaneGeometry(16, 16, 4, 4);
  const pos = geom.getAttribute('position');
  pos.setZ(12, -4);
  pos.needsUpdate = true;
  const adj = buildClientAdjacencyMap(geom);
  let flatSeed = -1, flatOther = -1, pocketFace = -1;
  for (let f = 0; f < adj.faceCount; f++) {
    const nz = adj.flatNormals[f * 3 + 2];
    if (nz > 0.99) {
      if (flatSeed === -1) flatSeed = f;
      else if (flatOther === -1) flatOther = f;
    } else if (pocketFace === -1) {
      pocketFace = f;
    }
  }
  return { geom, flatSeed, flatOther, pocketFace };
}

function makeRidgeRoofGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    0, 0, 1,  1, -1, 0,  1, 0, 1,
    0, 0, 1,  1, 0, 1,  1, 1, 0,
    1, 0, 1,  1, -1, 0,  2, 0, 0,
    1, 0, 1,  2, 0, 0,  1, 1, 0,
    1, -1, 0,  3, -1, 0,  2, 0, 0,
    2, 0, 0,  3, -1, 0,  3, 1, 0,
  ]), 3));
  return geom;
}

function makeCorrugatedPlane(): THREE.BufferGeometry {
  const plane = new THREE.PlaneGeometry(16, 16, 12, 12);
  const pos = plane.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const col = i % 13;
    const row = Math.floor(i / 13);
    pos.setZ(i, ((col + row) % 2 === 0 ? 1 : -1) * 0.45);
  }
  pos.needsUpdate = true;
  return plane;
}

describe('P4: SmartFillHoverCache, 4ms Hover Budget & CSR Macro-Normals', () => {
  it('populates CSR neighborOffsets/neighborData matching faceToFaces and CSR Laplacian matches reference', () => {
    const geom = makeCorrugatedPlane();
    const adj = buildClientAdjacencyMap(geom);

    assert.equal(adj.neighborOffsets.length, adj.faceCount + 1);
    for (let f = 0; f < adj.faceCount; f++) {
      const start = adj.neighborOffsets[f];
      const end = adj.neighborOffsets[f + 1];
      const csrList = Array.from(adj.neighborData.subarray(start, end));
      assert.deepEqual(csrList, adj.faceToFaces[f], `CSR mismatch at face ${f}`);
    }

    // Reference faceToFaces Laplacian smoothing (15 passes, lambda 0.5)
    const refCurr = new Float32Array(adj.flatNormals);
    const refPrev = new Float32Array(adj.faceCount * 3);
    for (let iter = 0; iter < 15; iter++) {
      refPrev.set(refCurr);
      for (let f = 0; f < adj.faceCount; f++) {
        const nbs = adj.faceToFaces[f];
        if (nbs.length === 0) continue;
        let sumW = 0, sx = 0, sy = 0, sz = 0;
        for (const nb of nbs) {
          const w = adj.flatAreas[nb] > 1e-12 ? adj.flatAreas[nb] : 1;
          sx += refPrev[nb * 3] * w; sy += refPrev[nb * 3 + 1] * w; sz += refPrev[nb * 3 + 2] * w; sumW += w;
        }
        const fb = f * 3;
        let nx = refPrev[fb] + (sx / sumW - refPrev[fb]) * 0.5;
        let ny = refPrev[fb + 1] + (sy / sumW - refPrev[fb + 1]) * 0.5;
        let nz = refPrev[fb + 2] + (sz / sumW - refPrev[fb + 2]) * 0.5;
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-12) { nx /= len; ny /= len; nz /= len; }
        refCurr[fb] = nx; refCurr[fb + 1] = ny; refCurr[fb + 2] = nz;
      }
    }

    const csrMacro = getOrComputeMacroNormals(adj, 15, 0.5);
    for (let i = 0; i < refCurr.length; i++) {
      assert.ok(Math.abs(csrMacro[i] - refCurr[i]) < 1e-6, `CSR macro normal mismatch at float ${i}`);
    }

    // Verify chunked CSR pass produces identical output when split across face slices
    const chunkCurr = new Float32Array(adj.flatNormals);
    const chunkPrev = new Float32Array(adj.faceCount * 3);
    for (let iter = 0; iter < 15; iter++) {
      chunkPrev.set(chunkCurr);
      for (let start = 0; start < adj.faceCount; start += 37) {
        runMacroNormalPassCSR(adj, chunkPrev, chunkCurr, 0.5, start, Math.min(adj.faceCount, start + 37));
      }
    }
    for (let i = 0; i < refCurr.length; i++) {
      assert.ok(Math.abs(chunkCurr[i] - refCurr[i]) < 1e-6, `Chunked CSR mismatch at float ${i}`);
    }
  });

  it('produces O(1) cache hits across shell, smooth, planar, coplanar, and symmetric ridge patches', () => {
    const geom = makeGridGeometry(6, 6, 2); // 72 coplanar connected faces
    const adj = buildClientAdjacencyMap(geom);

    for (const mode of ['shell', 'smooth', 'planar', 'coplanar'] as const) {
      let calls = 0;
      const cache = new SmartFillHoverCache({
        floodRunner: (m, s, o) => { calls++; return walkSmartFillWithMeta(m, s, o); },
      });
      const brush: BrushSettings = { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: mode, dihedralAngleDeg: 35 };

      const first = cache.query({ geometryUuid: geom.uuid, map: adj, hitFace: 0, brush });
      assert.equal(first.cacheHit, false);
      assert.equal(calls, 1);
      assert.equal(first.faces.length, 72);

      // Hovering across 10 other faces inside the same patch must hit cache with 0 re-floods
      for (const f of [1, 5, 12, 24, 35, 50, 71]) {
        const hit = cache.query({ geometryUuid: geom.uuid, map: adj, hitFace: f, brush });
        assert.equal(hit.cacheHit, true, `Expected O(1) cache hit in ${mode} mode at face ${f}`);
        assert.equal(hit.faces, first.faces);
      }
      assert.equal(calls, 1, `Underlying flood must run only once for ${mode}`);
    }

    // Symmetric ridge ('both') must hit cache across faces in the same ridge patch
    const roofGeom = makeRidgeRoofGeometry();
    const roofAdj = buildClientAdjacencyMap(roofGeom);
    let ridgeCalls = 0;
    const ridgeCache = new SmartFillHoverCache({
      floodRunner: (m, s, o) => { ridgeCalls++; return walkSmartFillWithMeta(m, s, o); },
    });
    const ridgeBothBrush: BrushSettings = {
      ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'ridge', ridgeAngleDeg: 30, ridgeConvexity: 'both',
    };
    const r0 = ridgeCache.query({ geometryUuid: roofGeom.uuid, map: roofAdj, hitFace: 0, brush: ridgeBothBrush });
    assert.equal(r0.cacheHit, false);
    assert.ok(r0.faces.includes(1));
    const r1 = ridgeCache.query({ geometryUuid: roofGeom.uuid, map: roofAdj, hitFace: 1, brush: ridgeBothBrush });
    assert.equal(r1.cacheHit, true, 'Symmetric ridge ("both") must cache-hit within ridge patch');
    assert.equal(ridgeCalls, 1);
  });

  it('produces cache MISS on non-core hole-infill faces, directional ridge, param changes, and geometry swaps', () => {
    // 1. Non-core hole-infill pocket face must MISS (coreStamp[hitFace] !== coreGen)
    const { geom: holeGeom, flatSeed, flatOther, pocketFace } = makeHolePocketGeometry();
    const holeAdj = buildClientAdjacencyMap(holeGeom);
    let calls = 0;
    const cache = new SmartFillHoverCache({
      floodRunner: (m, s, o) => { calls++; return walkSmartFillWithMeta(m, s, o); },
    });
    const brush: BrushSettings = {
      ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'planar',
      dihedralAngleDeg: 20, infillSlivers: true, infillHoles: true,
    };

    const outer = cache.query({ geometryUuid: holeGeom.uuid, map: holeAdj, hitFace: flatSeed, brush });
    assert.equal(outer.cacheHit, false);
    assert.equal(calls, 1);
    assert.ok(outer.faces.includes(pocketFace), 'Recessed pocket face must be included via hole infill');

    // Hovering another core flat face -> HIT
    const coreHit = cache.query({ geometryUuid: holeGeom.uuid, map: holeAdj, hitFace: flatOther, brush });
    assert.equal(coreHit.cacheHit, true);
    assert.equal(calls, 1);

    // Hovering non-core infilled pocket face -> MUST MISS and re-flood from pocket!
    const pocketRes = cache.query({ geometryUuid: holeGeom.uuid, map: holeAdj, hitFace: pocketFace, brush });
    assert.equal(pocketRes.cacheHit, false, 'Non-core hole-infill face must cache MISS');
    assert.equal(calls, 2);

    // 2. Directional ridge ('convex' / 'concave') must MISS
    const roofGeom = makeRidgeRoofGeometry();
    const roofAdj = buildClientAdjacencyMap(roofGeom);
    const convexBrush: BrushSettings = {
      ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'ridge', ridgeAngleDeg: 30, ridgeConvexity: 'convex',
    };
    const rc0 = cache.query({ geometryUuid: roofGeom.uuid, map: roofAdj, hitFace: 0, brush: convexBrush });
    assert.equal(rc0.cacheHit, false);
    const callsBefore = calls;
    const rc1 = cache.query({ geometryUuid: roofGeom.uuid, map: roofAdj, hitFace: 1, brush: convexBrush });
    assert.equal(rc1.cacheHit, false, 'Directional ridge ("convex") must re-flood cleanly');
    assert.equal(calls, callsBefore + 1);

    // 3. Changing dihedralAngleDeg, mode, ridgeConvexity, or geometryUuid must MISS
    const gA = makeGridGeometry(4, 4, 1);
    const gB = makeGridGeometry(4, 4, 1);
    const adjA = buildClientAdjacencyMap(gA);
    const adjB = buildClientAdjacencyMap(gB);
    const baseBrush: BrushSettings = { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'smooth', dihedralAngleDeg: 30 };

    cache.query({ geometryUuid: gA.uuid, map: adjA, hitFace: 0, brush: baseBrush });
    const c0 = calls;
    assert.equal(cache.query({ geometryUuid: gA.uuid, map: adjA, hitFace: 1, brush: { ...baseBrush, dihedralAngleDeg: 45 } }).cacheHit, false);
    assert.equal(calls, c0 + 1);
    assert.equal(cache.query({ geometryUuid: gA.uuid, map: adjA, hitFace: 1, brush: { ...baseBrush, dihedralAngleDeg: 45, smartFillMode: 'planar' } }).cacheHit, false);
    assert.equal(calls, c0 + 2);
    assert.equal(cache.query({ geometryUuid: gB.uuid, map: adjB, hitFace: 1, brush: { ...baseBrush, dihedralAngleDeg: 45, smartFillMode: 'planar' } }).cacheHit, false);
    assert.equal(calls, c0 + 3);
  });

  it('truncates huge hover floods gracefully under budget while click floods remain 100% uncapped', () => {
    // 180 x 180 grid -> 64,800 triangles (> 25,000 hover cap!)
    const bigGeom = makeGridGeometry(180, 180, 1);
    const bigAdj = buildClientAdjacencyMap(bigGeom);
    assert.equal(bigAdj.faceCount, 64_800);

    // Hover cache enforces maxFaces: 25_000 / maxDurationMs: 4.0
    const hoverCache = new SmartFillHoverCache();
    const brush: BrushSettings = {
      ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'planar', infillSlivers: false, infillHoles: false,
    };
    const hoverRes = hoverCache.query({ geometryUuid: bigGeom.uuid, map: bigAdj, hitFace: 0, brush });
    assert.equal(hoverRes.truncated, true, '64.8k hover flood must truncate at 25k/4ms budget');
    assert.ok(hoverRes.faces.length <= 25_000 && hoverRes.faces.length > 0);

    // Truncated result must NOT serve as an O(1) cache hit on another face
    const hoverRes2 = hoverCache.query({ geometryUuid: bigGeom.uuid, map: bigAdj, hitFace: 1, brush });
    assert.equal(hoverRes2.cacheHit, false, 'Truncated flood must not return cacheHit=true');

    // Click flood (no budget) remains 100% uncapped!
    const clickOpts: SmartFillOptions = { mode: 'planar', infillSlivers: false, infillHoles: false };
    const clickMeta = walkSmartFillWithMeta(bigAdj, 0, clickOpts);
    assert.equal(clickMeta.truncated, false);
    assert.equal(clickMeta.faces.length, 64_800);
    assert.equal(walkSmartFill(bigAdj, 0, clickOpts).length, 64_800);
  });
});
