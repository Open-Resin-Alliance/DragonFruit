import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { buildClientAdjacencyMap } from '../brushes/meshAdjacency';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_COLOR_SLOTS, type ColorSlot, type IsolationState, type PaintRegion } from '../core/types';
import {
  clearOverlayBufferArena,
  createOverlayBufferArena,
  disposeOverlayBufferArena,
  getBucketIndex,
  getBucketVertSize,
  packStyleFlags,
  syncOverlayBufferArena,
  unpackStyleFlags,
  type OverlayBufferArena,
} from '../viewport/overlayBufferArena';

const NO_ISOLATION: IsolationState = { isIsolated: false, isolatedRegionId: null, isInverted: false };

function makeGridGeometry(cols: number, rows: number, cellSize = 4): THREE.BufferGeometry {
  const geom = new THREE.PlaneGeometry(cols * cellSize, rows * cellSize, cols, rows);
  geom.translate((cols * cellSize) / 2, (rows * cellSize) / 2, 0);
  return geom;
}

function makeRegion(id: string, slotId: 0 | 1 | 2 | 3, faces: number[], visible = true): PaintRegion {
  return {
    id, modelId: 'm1', name: id, slotId, visible, locked: false,
    faceIds: new Set(faces), subTriangleCount: faces.length, surfaceAreaMm2: 10, createdAt: 1,
  };
}

interface EmittedTri {
  key: string;
  r: number; g: number; b: number; flags: number;
  nx: number; ny: number; nz: number;
}

/** Extracts all non-degenerate (non-tombstone) triangles from an arena, sorted deterministically for parity diffing. */
function snapshotLiveTriangles(arena: OverlayBufferArena): EmittedTri[] {
  const count = arena.geometry.drawRange.count;
  const p = arena.posAttr.array as Float32Array;
  const n = arena.normalAttr.array as Float32Array;
  const s = arena.styleAttr.array as Uint8Array;
  const tris: EmittedTri[] = [];
  for (let v = 0; v + 2 < count; v += 3) {
    const o0 = v * 3, o1 = (v + 1) * 3, o2 = (v + 2) * 3;
    const ax = p[o0], ay = p[o0 + 1], az = p[o0 + 2];
    const bx = p[o1], by = p[o1 + 1], bz = p[o1 + 2];
    const cx = p[o2], cy = p[o2 + 1], cz = p[o2 + 2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const areaSq = (aby * acz - abz * acy) ** 2 + (abz * acx - abx * acz) ** 2 + (abx * acy - aby * acx) ** 2;
    if (areaSq < 1e-14) continue; // zeroed degenerate tombstone
    const so = v * 4;
    const q = (val: number) => Math.round(val * 1000);
    const key = `${q(ax)},${q(ay)},${q(az)}|${q(bx)},${q(by)},${q(bz)}|${q(cx)},${q(cy)},${q(cz)}`;
    tris.push({
      key, r: s[so], g: s[so + 1], b: s[so + 2], flags: s[so + 3],
      nx: Math.round(n[o0] * 1000), ny: Math.round(n[o0 + 1] * 1000), nz: Math.round(n[o0 + 2] * 1000),
    });
  }
  tris.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.flags - b.flags));
  return tris;
}

function assertMatchesFreshRebuild(
  incrementalArena: OverlayBufferArena,
  geom: THREE.BufferGeometry,
  tree: OverlayTreeManager,
  adj: ReturnType<typeof buildClientAdjacencyMap>,
  regions: PaintRegion[],
  slots: ColorSlot[],
  activeRegionId: string | null,
  isolation: IsolationState = NO_ISOLATION,
): void {
  const fresh = createOverlayBufferArena(12);
  syncOverlayBufferArena({
    arena: fresh, baseGeometry: geom, treeManager: tree, regions, slots,
    activeRegionId, isPainterActive: true, isolation, adjacencyMap: adj, forceFullRebuild: true,
  });
  const incTris = snapshotLiveTriangles(incrementalArena);
  const freshTris = snapshotLiveTriangles(fresh);
  assert.deepEqual(incTris, freshTris, 'Incremental arena triangles must exactly match full rebuild');
  disposeOverlayBufferArena(fresh);
}

describe('P2: Dirty-face bucketed OverlayBufferArena (28 B/vert + addUpdateRange)', () => {
  it('enforces exact 28 B/vert layout and lossless packed style/flag roundtrip', () => {
    const arena = createOverlayBufferArena(64);
    const posAttr = arena.geometry.getAttribute('position') as THREE.BufferAttribute;
    const normAttr = arena.geometry.getAttribute('normal') as THREE.BufferAttribute;
    const styleAttr = arena.geometry.getAttribute('aPackedStyle') as THREE.BufferAttribute;

    assert.ok(posAttr && normAttr && styleAttr);
    assert.equal(Object.keys(arena.geometry.attributes).length, 3, 'Only position, normal, aPackedStyle');
    assert.equal(posAttr.itemSize * posAttr.array.BYTES_PER_ELEMENT, 12);
    assert.equal(normAttr.itemSize * normAttr.array.BYTES_PER_ELEMENT, 12);
    assert.equal(styleAttr.itemSize * styleAttr.array.BYTES_PER_ELEMENT, 4);
    assert.equal(styleAttr.normalized, true, 'aPackedStyle must be normalized Uint8');
    assert.equal(
      posAttr.itemSize * posAttr.array.BYTES_PER_ELEMENT +
      normAttr.itemSize * normAttr.array.BYTES_PER_ELEMENT +
      styleAttr.itemSize * styleAttr.array.BYTES_PER_ELEMENT,
      28,
      'Exact 28 B/vert attribute footprint',
    );

    // Exhaustive roundtrip across all flag bits + 3 corners
    for (let edgeMask = 0; edgeMask < 8; edgeMask++) {
      for (const corner of [0, 1, 2] as const) {
        for (const isActiveRoi of [false, true]) {
          for (const isBlocker of [false, true]) {
            for (const isDimmed of [false, true]) {
              const packed = packStyleFlags(
                (edgeMask & 1) as 0 | 1,
                ((edgeMask >> 1) & 1) as 0 | 1,
                ((edgeMask >> 2) & 1) as 0 | 1,
                corner,
                isActiveRoi,
                isBlocker,
                isDimmed,
              );
              const decoded = unpackStyleFlags(packed);
              assert.equal(decoded.e0, edgeMask & 1);
              assert.equal(decoded.e1, (edgeMask >> 1) & 1);
              assert.equal(decoded.e2, (edgeMask >> 2) & 1);
              assert.equal(decoded.corner, corner);
              assert.equal(decoded.isActiveRoi, isActiveRoi);
              assert.equal(decoded.isBlocker, isBlocker);
              assert.equal(decoded.isDimmed, isDimmed);
            }
          }
        }
      }
    }

    // Bucket sizing ladder: 3, 12, 24, 48, 96, 192, 384
    assert.equal(getBucketVertSize(getBucketIndex(3)), 3);
    assert.equal(getBucketVertSize(getBucketIndex(6)), 12);
    assert.equal(getBucketVertSize(getBucketIndex(12)), 12);
    assert.equal(getBucketVertSize(getBucketIndex(15)), 24);
    assert.equal(getBucketVertSize(getBucketIndex(48)), 48);
    assert.equal(getBucketVertSize(getBucketIndex(96)), 96);
    assert.equal(getBucketVertSize(getBucketIndex(192)), 192);
    disposeOverlayBufferArena(arena);
  });

  it('matches full rebuild across macro paint, subdivision upgrades, conforming splits, live erase, filters, and clear', () => {
    const geom = makeGridGeometry(4, 4, 4); // 32 tris
    const adj = buildClientAdjacencyMap(geom);
    const tree = new OverlayTreeManager();
    const arena = createOverlayBufferArena(24);
    const regions = [
      makeRegion('roi-1', 1, []),
      makeRegion('roi-2', 2, []),
      makeRegion('roi-blocker', 0, []),
    ];

    // 1. Macro face paint (3-vert bucket)
    tree.paintMacroFacesBatch([0, 1, 2], 'roi-1');
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    assert.equal(arena.faceSlices.get(0)?.bucket, 0);
    assertMatchesFreshRebuild(arena, geom, tree, adj, regions, DEFAULT_COLOR_SLOTS, 'roi-1');

    // 2. Incremental adjacent macro paint updates 1-ring neighbor seam flags
    tree.paintMacroFace(3, 'roi-1');
    tree.paintMacroFace(4, 'roi-blocker');
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    // Check blocker flag bit on face 4
    const slice4 = arena.faceSlices.get(4)!;
    assert.ok(slice4);
    const style4 = (arena.styleAttr.array as Uint8Array)[slice4.offset * 4 + 3];
    assert.equal(unpackStyleFlags(style4).isBlocker, true);
    assertMatchesFreshRebuild(arena, geom, tree, adj, regions, DEFAULT_COLOR_SLOTS, 'roi-1');

    // 3. Subdivided sub-triangle paint -> bucket upgrade + conforming neighbor split
    const face0SliceBefore = arena.faceSlices.get(0)!;
    const face0Center = adj.faceCentroids[0].clone();
    tree.subdivideAndPaintSphere([0], face0Center, 1.5, geom, 'roi-2', adj, 3);
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    const face0SliceAfter = arena.faceSlices.get(0)!;
    assert.ok(face0SliceAfter.bucket > face0SliceBefore.bucket, 'Subdivided face must upgrade bucket');
    assert.ok((arena.freeLists[0]?.length ?? 0) >= 1, 'Old 3-vert bucket must be returned to free list');
    assertMatchesFreshRebuild(arena, geom, tree, adj, regions, DEFAULT_COLOR_SLOTS, 'roi-1');

    // 4. Free-list reuse when painting a new macro face
    const freeBefore = arena.freeLists[0].length;
    tree.paintMacroFace(10, 'roi-1');
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    assert.equal(arena.freeLists[0].length, freeBefore - 1, 'New macro face must reuse freed 3-vert slice');
    assertMatchesFreshRebuild(arena, geom, tree, adj, regions, DEFAULT_COLOR_SLOTS, 'roi-1');

    // 5. Live sub-triangle erase -> zeroed tombstone slice + neighbor seams updated
    tree.subdivideAndPaintSphere([0], face0Center, 1.1, geom, 'erase', adj, 3);
    tree.paintMacroFace(3, 'erase');
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    assert.equal(arena.faceSlices.has(3), false, 'Erased macro face must be removed from faceSlices');
    assertMatchesFreshRebuild(arena, geom, tree, adj, regions, DEFAULT_COLOR_SLOTS, 'roi-1');

    // 6. Active/solo isolation & slot visibility filter change (fullRebuild)
    const hiddenSlot1: ColorSlot[] = DEFAULT_COLOR_SLOTS.map((s) => (s.id === 1 ? { ...s, visible: false } : s));
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: hiddenSlot1,
      activeRegionId: 'roi-2', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
      forceFullRebuild: true,
    });
    assertMatchesFreshRebuild(arena, geom, tree, adj, regions, hiddenSlot1, 'roi-2');

    const soloIso: IsolationState = { isIsolated: true, isolatedRegionId: 'roi-2', isInverted: false };
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-2', isPainterActive: true, isolation: soloIso, adjacencyMap: adj,
      forceFullRebuild: true,
    });
    assertMatchesFreshRebuild(arena, geom, tree, adj, regions, DEFAULT_COLOR_SLOTS, 'roi-2', soloIso);

    // 7. Model clear/reset
    tree.clearAll();
    const afterClear = syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: null, isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    assert.equal(afterClear, 0);
    assert.equal(arena.geometry.drawRange.count, 0);
    assert.equal(arena.faceSlices.size, 0);

    disposeOverlayBufferArena(arena);
  });

  it('uploads only touched slice ranges via addUpdateRange on 100k-vert arena and coalesces > 64 disjoint slices', () => {
    // 180 x 180 grid -> 64,800 triangles (~194,400 vertices when half painted!)
    const geom = makeGridGeometry(180, 180, 1);
    const adj = buildClientAdjacencyMap(geom);
    const tree = new OverlayTreeManager();
    const paintedCount = 34_000; // 102,000 vertices
    for (let f = 0; f < paintedCount; f++) tree.paintMacroFace(f, 'roi-big');

    const regions = [
      makeRegion('roi-big', 1, []),
      makeRegion('roi-dab', 2, []),
    ];
    const arena = createOverlayBufferArena(110_000);
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: null, isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    assert.equal(arena.activeVertCount, paintedCount * 3);

    // Single-face dab at face 5000: must ONLY upload face 5000 + its <= 3 neighbors (<= 12 verts), NOT 102,000 verts!
    tree.paintMacroFace(5000, 'roi-dab');
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: null, isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });

    const posRanges = arena.posAttr.updateRanges;
    const styleRanges = arena.styleAttr.updateRanges;
    assert.ok(posRanges.length >= 1 && posRanges.length <= 4, `Expected 1..4 tight updateRanges, got ${posRanges.length}`);
    assert.equal(styleRanges.length, posRanges.length);

    const totalUploadedPosFloats = posRanges.reduce((acc, r) => acc + r.count, 0);
    const totalUploadedVerts = totalUploadedPosFloats / 3;
    assert.ok(
      totalUploadedVerts <= 12,
      `Single dab must upload <= 12 verts (face + 1-ring), uploaded ${totalUploadedVerts} of ${arena.highWaterVerts}`,
    );

    // Now touch 80 disjoint non-adjacent faces in one frame -> must coalesce cleanly to 1 range (<= 64 cap)
    for (let i = 0; i < 80; i++) {
      tree.paintMacroFace(i * 400, 'roi-dab');
    }
    syncOverlayBufferArena({
      arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: null, isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj,
    });
    assert.equal(arena.posAttr.updateRanges.length, 1, '> 64 disjoint slices must coalesce into 1 bounding range');
    assert.equal(arena.normalAttr.updateRanges.length, 1);
    assert.equal(arena.styleAttr.updateRanges.length, 1);

    disposeOverlayBufferArena(arena);
  });
});

interface GpuShadow {
  pos: Float32Array; style: Uint8Array;
  posAttr: THREE.BufferAttribute | null; styleAttr: THREE.BufferAttribute | null;
  posVer: number; styleVer: number;
}

function createGpuShadow(): GpuShadow {
  return { pos: new Float32Array(0), style: new Uint8Array(0), posAttr: null, styleAttr: null, posVer: -1, styleVer: -1 };
}

function uploadToGpuShadow(gpu: GpuShadow, arena: OverlayBufferArena): void {
  const syncAttr = <T extends Float32Array | Uint8Array>(
    attr: THREE.BufferAttribute, prevAttr: THREE.BufferAttribute | null, prevVer: number, buf: T, Ctor: new (n: number) => T,
  ) => {
    const src = attr.array as T;
    if (attr !== prevAttr) { const next = new Ctor(src.length); next.set(src); return { buf: next, attr, ver: attr.version }; }
    if (attr.version === prevVer) return { buf, attr, ver: prevVer };
    if (attr.updateRanges.length === 0) buf.set(src);
    else for (const r of attr.updateRanges) buf.set(src.subarray(r.start, r.start + r.count), r.start);
    return { buf, attr, ver: attr.version };
  };
  const p = syncAttr(arena.posAttr, gpu.posAttr, gpu.posVer, gpu.pos, Float32Array);
  gpu.pos = p.buf; gpu.posAttr = p.attr; gpu.posVer = p.ver;
  const s = syncAttr(arena.styleAttr, gpu.styleAttr, gpu.styleVer, gpu.style, Uint8Array);
  gpu.style = s.buf; gpu.styleAttr = s.attr; gpu.styleVer = s.ver;
}

function assertVertsZero(pos: Float32Array, style: Uint8Array, startVert: number, endVert: number, label: string): void {
  for (let v = startVert; v < endVert; v++) {
    assert.equal(pos[v * 3], 0, `${label}: pos.x@${v}`);
    assert.equal(pos[v * 3 + 1], 0, `${label}: pos.y@${v}`);
    assert.equal(pos[v * 3 + 2], 0, `${label}: pos.z@${v}`);
    assert.equal(style[v * 4 + 3], 0, `${label}: style.flags@${v}`);
  }
}

describe('V4.1-C5: ROI deletion arena purge & GPU bucket slack scrubbing', () => {
  it('Scenario A: empty-tree frame flush purges stale slices before click-drag transient stroke', () => {
    const geom = makeGridGeometry(4, 4, 4), adj = buildClientAdjacencyMap(geom), tree = new OverlayTreeManager();
    const arena = createOverlayBufferArena(256), gpu = createGpuShadow();
    const regions = [makeRegion('roi-1', 1, [0, 1, 2, 3]), makeRegion('roi-2', 2, [4, 5, 6, 7])];

    tree.paintMacroFacesBatch([0, 1, 2, 3], 'roi-1');
    tree.paintMacroFacesBatch([4, 5, 6, 7], 'roi-2');
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS, activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj });
    uploadToGpuShadow(gpu, arena);
    assert.equal(arena.highWaterVerts, 24);
    assert.equal(snapshotLiveTriangles(arena).length, 8);

    // Delete all ROIs and simulate PaintedOverlayMesh empty-tree frame flush
    tree.clearRegion('roi-1');
    tree.clearRegion('roi-2');
    clearOverlayBufferArena(arena);
    tree.consumeDirtyFaces();
    uploadToGpuShadow(gpu, arena);
    assertVertsZero(arena.posAttr.array as Float32Array, arena.styleAttr.array as Uint8Array, 0, 24, 'CPU clear');
    assertVertsZero(gpu.pos, gpu.style, 0, 24, 'GPU clear');

    // Start transient click-drag stroke on 1 face without forceFullRebuild
    tree.paintMacroFace(10, '__stroke__:1:tmp');
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions: [], slots: DEFAULT_COLOR_SLOTS, activeRegionId: null, isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj, forceFullRebuild: false });
    uploadToGpuShadow(gpu, arena);

    assert.equal(arena.geometry.drawRange.count, 3);
    assert.equal(snapshotLiveTriangles(arena).length, 1);
    assertVertsZero(arena.posAttr.array as Float32Array, arena.styleAttr.array as Uint8Array, 3, 24, 'CPU tail');
    assertVertsZero(gpu.pos, gpu.style, 3, 24, 'GPU tail');
    disposeOverlayBufferArena(arena);
  });

  it('Scenario B: trees.size === 0 sync reset scrubs CPU & GPU before subdivided bucket b>=1 allocation', () => {
    const geom = makeGridGeometry(6, 6, 4), adj = buildClientAdjacencyMap(geom), tree = new OverlayTreeManager();
    const arena = createOverlayBufferArena(256), gpu = createGpuShadow();
    const regions = [makeRegion('roi-1', 1, []), makeRegion('roi-2', 2, [])];

    for (let f = 0; f < 36; f++) tree.paintMacroFace(f, 'roi-1');
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS, activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj });
    uploadToGpuShadow(gpu, arena);
    assert.ok(arena.highWaterVerts >= 96);

    tree.clearAll();
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions: [], slots: DEFAULT_COLOR_SLOTS, activeRegionId: null, isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj });
    uploadToGpuShadow(gpu, arena);

    // Paint 1 subdivided face allocating bucket b>=1 with tail slack (e.g. 6..9 verts inside 12-vert bucket)
    tree.subdivideAndPaintSphere([0], adj.faceCentroids[0].clone().add(new THREE.Vector3(0.8, 0.2, 0)), 1.0, geom, 'roi-2', adj, 2);
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS, activeRegionId: 'roi-2', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj });
    uploadToGpuShadow(gpu, arena);

    const slice = arena.faceSlices.get(0)!;
    const bucketSize = getBucketVertSize(slice.bucket);
    assert.ok(slice.bucket >= 1 && slice.usedVerts < bucketSize, `Expected bucket>=1 with slack, got b=${slice.bucket}, used=${slice.usedVerts}`);
    assert.equal(arena.geometry.drawRange.count, bucketSize);
    assertVertsZero(arena.posAttr.array as Float32Array, arena.styleAttr.array as Uint8Array, slice.offset + slice.usedVerts, bucketSize, 'CPU slack');
    assertVertsZero(gpu.pos, gpu.style, slice.offset + slice.usedVerts, bucketSize, 'GPU slack');
    disposeOverlayBufferArena(arena);
  });

  it('Scenario C: shrinking full rebuild + incremental click-drag leaves zero stale GPU vertices', () => {
    const geom = makeGridGeometry(6, 6, 4), adj = buildClientAdjacencyMap(geom), tree = new OverlayTreeManager();
    const arena = createOverlayBufferArena(256), gpu = createGpuShadow();
    const regions = [makeRegion('roi-1', 1, []), makeRegion('roi-2', 2, [])];

    for (let f = 0; f < 20; f++) tree.paintMacroFace(f, 'roi-1');
    tree.paintMacroFacesBatch([30, 31], 'roi-2');
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions, slots: DEFAULT_COLOR_SLOTS, activeRegionId: 'roi-1', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj });
    uploadToGpuShadow(gpu, arena);
    const oldHighWater = arena.highWaterVerts;
    assert.ok(oldHighWater >= 66);

    // Delete ROI #1 -> full rebuild shrinks highWaterVerts from 66 to 6
    tree.clearRegion('roi-1');
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions: [regions[1]], slots: DEFAULT_COLOR_SLOTS, activeRegionId: 'roi-2', isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj, forceFullRebuild: true });
    uploadToGpuShadow(gpu, arena);
    assert.ok(arena.highWaterVerts < oldHighWater);

    // Incrementally drag-paint a subdivided face (with bucket slack) back into old ROI #1 range
    tree.subdivideAndPaintSphere([5], adj.faceCentroids[5].clone().add(new THREE.Vector3(0.8, 0.2, 0)), 1.0, geom, '__stroke__:1:tmp', adj, 2);
    syncOverlayBufferArena({ arena, baseGeometry: geom, treeManager: tree, regions: [regions[1]], slots: DEFAULT_COLOR_SLOTS, activeRegionId: null, isPainterActive: true, isolation: NO_ISOLATION, adjacencyMap: adj, forceFullRebuild: false });
    uploadToGpuShadow(gpu, arena);

    const slice5 = arena.faceSlices.get(5)!, bucketSize = getBucketVertSize(slice5.bucket);
    assert.ok(slice5.bucket >= 1 && slice5.usedVerts < bucketSize, `Expected bucket>=1 with slack, got b=${slice5.bucket}, used=${slice5.usedVerts}`);
    assert.ok(arena.posAttr.updateRanges.some((r) => r.start <= slice5.offset * 3 && r.start + r.count >= (slice5.offset + bucketSize) * 3), 'Incremental bucket grow must upload full bucket slack');
    assertVertsZero(gpu.pos, gpu.style, slice5.offset + slice5.usedVerts, slice5.offset + bucketSize, 'GPU slack');
    assertVertsZero(gpu.pos, gpu.style, arena.geometry.drawRange.count, oldHighWater, 'GPU scrubbed above drawRange');
    disposeOverlayBufferArena(arena);
  });
});
