import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { getOrBuildAdjacencyMap } from '../brushes/meshAdjacency';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_COLOR_SLOTS, type ColorSlot, type IsolationState, type PaintRegion } from '../core/types';
import { unpackStyleFlags } from '../viewport/overlayBufferArena';
import {
  buildOverhangMaskGeometry,
  createHoverBufferPool,
  createOverlayBufferPool,
  disposeHoverBufferPool,
  disposeOverlayBufferPool,
  disposeSharedPositionGeometry,
  populateHoverPool,
  populateOverlayPool,
} from '../viewport/overlayBufferPool';

function makeQuadGeometry(indexed: boolean): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (indexed) {
    // Two adjacent triangles sharing diagonal (1)-(2) on Z=20 plane, downward normal (0,0,-1)
    const positions = new Float32Array([
      0, 0, 20,   // 0
      0, 10, 20,  // 1
      10, 0, 20,  // 2
      10, 10, 20, // 3
    ]);
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setIndex([0, 1, 2, 2, 1, 3]);
  } else {
    const positions = new Float32Array([
      0, 0, 20,   0, 10, 20,  10, 0, 20,
      10, 0, 20,  0, 10, 20,  10, 10, 20,
    ]);
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  }
  return geom;
}

function makeRegion(id: string, slotId: 0 | 1 | 2 | 3, faceIds: number[], visible = true): PaintRegion {
  return {
    id,
    modelId: 'm1',
    name: id,
    slotId,
    visible,
    locked: false,
    faceIds: new Set(faceIds),
    subTriangleCount: faceIds.length,
    surfaceAreaMm2: 50,
    createdAt: 1,
  };
}

const NO_ISOLATION: IsolationState = { isIsolated: false, isolatedRegionId: null, isInverted: false };

describe('overlayBufferPool', () => {
  it('populates identical vertex counts, positions, colors, and active flags for indexed and non-indexed geometries', () => {
    const geomIndexed = makeQuadGeometry(true);
    const geomNonIndexed = makeQuadGeometry(false);
    const tree = new OverlayTreeManager();
    tree.paintMacroFacesBatch([0, 1], 'roi-a');

    const regions = [makeRegion('roi-a', 1, [0, 1])];
    const poolIdx = createOverlayBufferPool(12);
    const poolNon = createOverlayBufferPool(12);

    const vIdx = populateOverlayPool({
      pool: poolIdx,
      baseGeometry: geomIndexed,
      treeManager: tree,
      regions,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-a',
      isPainterActive: true,
      isolation: NO_ISOLATION,
    });
    const vNon = populateOverlayPool({
      pool: poolNon,
      baseGeometry: geomNonIndexed,
      treeManager: tree,
      regions,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-a',
      isPainterActive: true,
      isolation: NO_ISOLATION,
    });

    assert.equal(vIdx, 6);
    assert.equal(vNon, 6);
    assert.equal(poolIdx.geometry.drawRange.count, 6);
    assert.equal(poolNon.geometry.drawRange.count, 6);

    const pIdx = poolIdx.posAttr.array as Float32Array;
    const pNon = poolNon.posAttr.array as Float32Array;
    for (let i = 0; i < 18; i++) {
      assert.ok(Math.abs(pIdx[i] - pNon[i]) < 1e-5, `Mismatch at position float ${i}`);
    }

    const styleIdx = poolIdx.styleAttr.array as Uint8Array;
    for (let v = 0; v < 6; v++) {
      const flags = unpackStyleFlags(styleIdx[v * 4 + 3]);
      assert.equal(flags.isActiveRoi, true, 'Expected active ROI flag = true');
      assert.equal(flags.corner, v % 3);
    }

    // Slot 1 default color is #3B82F6 -> (0x3B, 0x82, 0xF6)
    assert.equal(styleIdx[0], 0x3b);
    assert.equal(styleIdx[1], 0x82);
    assert.equal(styleIdx[2], 0xf6);

    disposeOverlayBufferPool(poolIdx);
    disposeOverlayBufferPool(poolNon);
  });

  it('emits subdivided quadtree leaves and auto-grows buffer pool capacity', () => {
    const geom = makeQuadGeometry(true);
    const adj = getOrBuildAdjacencyMap(geom);
    const tree = new OverlayTreeManager();
    tree.subdivideAndPaintSphere([0], new THREE.Vector3(2, 2, 20), 3.0, geom, 'roi-sub', adj, 3);

    const regions = [makeRegion('roi-sub', 2, [0])];
    // Deliberately start with tiny capacity (3 verts) to force dynamic growth
    const pool = createOverlayBufferPool(3);
    const emitted = populateOverlayPool({
      pool,
      baseGeometry: geom,
      treeManager: tree,
      regions,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: null,
      isPainterActive: true,
      isolation: NO_ISOLATION,
      adjacencyMap: adj,
    });

    assert.ok(emitted > 3, `Expected >3 sub-triangle vertices from quadtree split, got ${emitted}`);
    assert.equal(emitted % 3, 0);
    assert.ok(pool.capacity >= emitted, `Expected pool capacity (${pool.capacity}) >= emitted (${emitted})`);
    assert.ok(pool.geometry.drawRange.count >= emitted && pool.geometry.drawRange.count <= pool.capacity);

    // Every emitted vertex must remain on the Z=20 plane within [0..10]
    const pArr = pool.posAttr.array as Float32Array;
    for (let v = 0; v < emitted; v++) {
      const x = pArr[v * 3];
      const y = pArr[v * 3 + 1];
      const z = pArr[v * 3 + 2];
      assert.ok(x >= -1e-4 && x <= 10 + 1e-4, `x out of bounds: ${x}`);
      assert.ok(y >= -1e-4 && y <= 10 + 1e-4, `y out of bounds: ${y}`);
      assert.ok(Math.abs(z - 20) < 1e-4, `z off plane: ${z}`);
    }

    disposeOverlayBufferPool(pool);
  });

  it('computes internal vs outer boundary edge flags across adjacent faces', () => {
    const geom = makeQuadGeometry(true);
    const adj = getOrBuildAdjacencyMap(geom);
    const tree = new OverlayTreeManager();
    tree.paintMacroFacesBatch([0, 1], 'roi-same');

    const regions = [makeRegion('roi-same', 1, [0, 1])];
    const pool = createOverlayBufferPool(12);
    const emitted = populateOverlayPool({
      pool,
      baseGeometry: geom,
      treeManager: tree,
      regions,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-same',
      isPainterActive: true,
      isolation: NO_ISOLATION,
      adjacencyMap: adj,
    });

    assert.equal(emitted, 6);
    const sArr = pool.styleAttr.array as Uint8Array;
    // Face 0 has vertices (0,1,2): edge 0=(0-1) outer, edge 1=(1-2) shared with face 1, edge 2=(2-0) outer
    const f0 = unpackStyleFlags(sArr[3]);
    const face0Flags = [f0.e0, f0.e1, f0.e2];
    assert.equal(face0Flags.filter((f) => f === 0).length, 1, `Expected exactly 1 internal seam on face 0, got ${face0Flags}`);
    assert.equal(face0Flags.filter((f) => f === 1).length, 2, `Expected 2 outer boundary edges on face 0, got ${face0Flags}`);

    // Now assign face 1 to a DIFFERENT slot: the shared edge must become a boundary (all 1s)
    tree.paintMacroFace(1, 'roi-other');
    const twoRegions = [makeRegion('roi-same', 1, [0]), makeRegion('roi-other', 2, [1])];
    populateOverlayPool({
      pool,
      baseGeometry: geom,
      treeManager: tree,
      regions: twoRegions,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-same',
      isPainterActive: true,
      isolation: NO_ISOLATION,
      adjacencyMap: adj,
    });
    const d0 = unpackStyleFlags(sArr[3]);
    assert.deepEqual([d0.e0, d0.e1, d0.e2], [1, 1, 1], 'Expected shared edge between different slots to be marked boundary');

    disposeOverlayBufferPool(pool);
  });

  it('respects slot visibility, region visibility, and normal/inverted isolation modes', () => {
    const geom = makeQuadGeometry(true);
    const tree = new OverlayTreeManager();
    tree.paintMacroFace(0, 'roi-1');
    tree.paintMacroFace(1, 'roi-2');

    const regions = [makeRegion('roi-1', 1, [0]), makeRegion('roi-2', 2, [1])];
    const pool = createOverlayBufferPool(12);

    // 1. Slot 1 hidden -> only face 1 (3 verts) emitted
    const slotsHidden1: ColorSlot[] = DEFAULT_COLOR_SLOTS.map((s) => (s.id === 1 ? { ...s, visible: false } : s));
    const vSlotHidden = populateOverlayPool({
      pool,
      baseGeometry: geom,
      treeManager: tree,
      regions,
      slots: slotsHidden1,
      activeRegionId: 'roi-1',
      isPainterActive: true,
      isolation: NO_ISOLATION,
    });
    assert.equal(vSlotHidden, 3);

    // 2. Region 2 hidden -> only face 0 (3 verts) emitted
    const regionsHidden2 = [makeRegion('roi-1', 1, [0], true), makeRegion('roi-2', 2, [1], false)];
    const vRegHidden = populateOverlayPool({
      pool,
      baseGeometry: geom,
      treeManager: tree,
      regions: regionsHidden2,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1',
      isPainterActive: true,
      isolation: NO_ISOLATION,
    });
    assert.equal(vRegHidden, 3);

    // 3. Normal isolation on roi-1 -> only roi-1 (3 verts, Slot 1 color #3B82F6)
    const vIso = populateOverlayPool({
      pool,
      baseGeometry: geom,
      treeManager: tree,
      regions,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1',
      isPainterActive: true,
      isolation: { isIsolated: true, isolatedRegionId: 'roi-1', isInverted: false },
    });
    assert.equal(vIso, 3);
    const sArr = pool.styleAttr.array as Uint8Array;
    assert.equal(sArr[0], 0x3b, 'Expected isolated ROI-1 color');

    // 4. Inverted isolation on roi-1 -> only roi-2 (3 verts, Slot 2 color #10B981)
    const vIsoInv = populateOverlayPool({
      pool,
      baseGeometry: geom,
      treeManager: tree,
      regions,
      slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1',
      isPainterActive: true,
      isolation: { isIsolated: true, isolatedRegionId: 'roi-1', isInverted: true },
    });
    assert.equal(vIsoInv, 3);
    assert.equal(sArr[0], 0x10, 'Expected inverted-isolation ROI-2 color');

    disposeOverlayBufferPool(pool);
  });

  it('populates hover buffer pool and builds overhang pre-shading geometry', () => {
    const geom = makeQuadGeometry(true);
    const hoverPool = createHoverBufferPool(3);
    const verts = populateHoverPool(hoverPool, geom, [0, 1, 999]);
    assert.equal(verts, 6);
    assert.equal(hoverPool.geometry.drawRange.count, 6);
    disposeHoverBufferPool(hoverPool);

    // Both faces point straight down (0,0,-1) -> 0 deg from -Z -> included at 45 deg threshold
    const overhangGeom = buildOverhangMaskGeometry(geom, 45);
    assert.ok(overhangGeom !== null);
    assert.equal(overhangGeom!.getAttribute('position'), geom.getAttribute('position'));
    assert.equal(overhangGeom!.getIndex()?.count, 6);
    disposeSharedPositionGeometry(overhangGeom);
  });
});
