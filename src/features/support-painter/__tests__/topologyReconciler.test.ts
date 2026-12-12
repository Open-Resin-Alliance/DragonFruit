import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory, getUndoCount, peekUndo, redo, undo } from '@/history/historyStore';
import { addKnot, addRoot, addSupportEntity, getSnapshot, resetStore } from '@/supports/state';
import { DEFAULT_TIP_PROFILE } from '@/supports/SupportPrimitives/ContactCone/types';
import type { Brace, Branch, Knot, Roots, Trunk, Vec3 } from '@/supports/types';
import { buildClientAdjacencyMap, getOrBuildAdjacencyMap } from '../brushes/meshAdjacency';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_COLOR_SLOTS, type ColorSlotIndex, type OverlayTreeNode, type PaintRegion } from '../core/types';
import {
  getOrCreateOverlayTreeManager,
  makeTransientStrokeId,
  parseTransientStrokeSlotId,
  reconcilePaintTopology,
  registerSupportPainterHistoryHandlers,
  type SupportPainterHistoryPayload,
  useSupportPainterStore,
} from '../state';
import { createOverlayBufferPool, disposeOverlayBufferPool, populateOverlayPool } from '../viewport/overlayBufferPool';
import { StrokeHistorySession } from '../viewport/strokeHistorySession';
import { resolvePointerStrokeMode } from '../viewport/useSupportPainterInteraction';

function makeGridMesh(cols: number, rows: number, cellSize = 2): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  const positions = new Float32Array((cols + 1) * (rows + 1) * 3);
  let p = 0;
  for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) { positions[p++] = c * cellSize; positions[p++] = r * cellSize; positions[p++] = 0; }
  const indices = new Uint32Array(cols * rows * 6);
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c, b = a + 1, d = (r + 1) * (cols + 1) + c, e = d + 1;
      indices[idx++] = a; indices[idx++] = b; indices[idx++] = d;
      indices[idx++] = b; indices[idx++] = e; indices[idx++] = d;
    }
  }
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  const mesh = new THREE.Mesh(geom);
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeRegion(id: string, modelId: string, slotId: ColorSlotIndex, faces: number[], opts: Partial<PaintRegion> = {}): PaintRegion {
  return {
    id, modelId, name: opts.name ?? id, slotId, visible: opts.visible ?? true, locked: opts.locked ?? false,
    faceIds: new Set(faces), subTriangleCount: faces.length, surfaceAreaMm2: faces.length, createdAt: opts.createdAt ?? 1000,
  };
}

function seedTrunkAt(id: string, modelId: string, tipWorld: Vec3, roiId?: string) {
  const rootId = `root-${id}`, segId = `seg-${id}`;
  addRoot({
    id: rootId, modelId, roiId,
    transform: { pos: { x: tipWorld.x, y: tipWorld.y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
    diameter: 2, diskHeight: 0.4, coneHeight: 0.6,
  } as Roots);
  addSupportEntity('trunk', {
    id, modelId, roiId, typeId: 'trunk', rootId,
    segments: [{ id: segId, diameter: 1, bottomJoint: { id: `j0-${id}`, pos: { x: tipWorld.x, y: tipWorld.y, z: 0 }, diameter: 1 }, topJoint: { id: `j1-${id}`, pos: tipWorld, diameter: 1 } }],
    contactCone: { id: `cone-${id}`, pos: tipWorld, normal: { x: 0, y: 0, z: -1 }, profile: { ...DEFAULT_TIP_PROFILE } },
  } as Trunk);
  return { trunkId: id, rootId, segId };
}

function seedBranchOnSegment(id: string, modelId: string, parentSegId: string, tipWorld: Vec3, roiId?: string): void {
  const knotId = `knot-${id}`, pos = { x: tipWorld.x, y: tipWorld.y, z: tipWorld.z * 0.5 };
  addKnot({ id: knotId, parentShaftId: parentSegId, t: 0.5, pos } as Knot);
  addSupportEntity('branch', {
    id, modelId, roiId, typeId: 'branch', parentKnotId: knotId,
    segments: [{ id: `bseg-${id}`, diameter: 0.8, bottomJoint: { id: `bj0-${id}`, pos, diameter: 0.8 }, topJoint: { id: `bj1-${id}`, pos: tipWorld, diameter: 0.8 } }],
    contactCone: { id: `bcone-${id}`, pos: tipWorld, normal: { x: 0, y: 0, z: -1 }, profile: { ...DEFAULT_TIP_PROFILE } },
  } as Branch);
}

function seedBraceBetweenSegments(id: string, modelId: string, segA: string, segB: string, roiId?: string): void {
  addKnot({ id: `bkA-${id}`, parentShaftId: segA, t: 0.4, pos: { x: 0, y: 0, z: 1 } } as Knot);
  addKnot({ id: `bkB-${id}`, parentShaftId: segB, t: 0.4, pos: { x: 1, y: 0, z: 1 } } as Knot);
  addSupportEntity('brace', { id, modelId, roiId, typeId: 'brace', startKnotId: `bkA-${id}`, endKnotId: `bkB-${id}`, profile: { diameter: 0.8 } } as Brace);
}

describe('V4-C3 Incremental Sub-Triangle CCL Topology Reconciler & Delta Undo', () => {
  let unregisterHistory: (() => void) | null = null;
  beforeEach(() => { clearHistory(); resetStore(); useSupportPainterStore.getState().resetAllPainterState(); unregisterHistory = registerSupportPainterHistoryHandlers(); });
  afterEach(() => { unregisterHistory?.(); unregisterHistory = null; clearHistory(); resetStore(); });

  it('1. splits disjoint same-slot strokes, bridges with deterministic survivor priority, and remaps linked supports', () => {
    const mesh = makeGridMesh(5, 1, 2); // 10 faces: col c has faces 2c, 2c+1
    const adj = getOrBuildAdjacencyMap(mesh.geometry);
    const tree = new OverlayTreeManager();

    // Disjoint strokes on col 0 (faces 0,1) and col 2 (faces 4,5)
    const s1 = makeTransientStrokeId(1);
    assert.equal(parseTransientStrokeSlotId(s1), 1);
    tree.paintMacroFacesBatch([0, 1], s1);
    const r1 = reconcilePaintTopology({
      modelId: 'm1', mesh, treeManager: tree, adjacencyMap: adj, touchedFaces: new Set([0, 1]),
      strokeRegionId: s1, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(r1.nextRegions.length, 1);

    const s2 = makeTransientStrokeId(1);
    tree.paintMacroFacesBatch([4, 5], s2);
    const r2 = reconcilePaintTopology({
      modelId: 'm1', mesh, treeManager: tree, adjacencyMap: adj, touchedFaces: new Set([4, 5]),
      strokeRegionId: s2, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: r1.nextRegions, slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(r2.nextRegions.length, 2, 'disjoint same-slot strokes must create 2 distinct ROIs');

    // Tier 1: supportCount beats earlier createdAt
    const regOld = { ...r2.nextRegions[0], id: 'roi-aaa', createdAt: 100 };
    const regNew = { ...r2.nextRegions[1], id: 'roi-zzz', createdAt: 999 };
    tree.paintMacroFacesBatch([0, 1], regOld.id);
    tree.paintMacroFacesBatch([4, 5], regNew.id);
    seedTrunkAt('t-old-1', 'm1', { x: 1, y: 1, z: 0 }, regOld.id);
    seedTrunkAt('t-new-1', 'm1', { x: 5, y: 1, z: 0 }, regNew.id);
    seedTrunkAt('t-new-2', 'm1', { x: 5.5, y: 1, z: 0 }, regNew.id);

    const sBridge = makeTransientStrokeId(1);
    tree.paintMacroFacesBatch([2, 3], sBridge);
    const merged = reconcilePaintTopology({
      modelId: 'm1', mesh, treeManager: tree, adjacencyMap: adj, touchedFaces: new Set([2, 3]),
      strokeRegionId: sBridge, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [regOld, regNew], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(merged.nextRegions.length, 1);
    assert.equal(merged.mergedCount, 1);
    assert.equal(merged.nextRegions[0].id, 'roi-zzz', 'higher support count must win survivor');
    assert.equal(getSnapshot().trunks['t-old-1'].roiId, 'roi-zzz', 'absorbed trunk remapped to survivor');
    assert.equal(getSnapshot().roots['root-t-old-1'].roiId, 'roi-zzz', 'absorbed root remapped to survivor');
    assert.ok(merged.supportReplace, 'merge support remap must emit supportReplace snapshot');

    // Tier 2 & 3: equal supportCount -> earliest createdAt -> smallest lex id
    resetStore();
    const tree2 = new OverlayTreeManager();
    const a = makeRegion('roi-b', 'm1', 2, [0, 1], { createdAt: 200 });
    const b = makeRegion('roi-a', 'm1', 2, [4, 5], { createdAt: 200 });
    tree2.paintMacroFacesBatch([0, 1], a.id);
    tree2.paintMacroFacesBatch([4, 5], b.id);
    const sLex = makeTransientStrokeId(2);
    tree2.paintMacroFacesBatch([2, 3], sLex);
    const resLex = reconcilePaintTopology({
      modelId: 'm1', mesh, treeManager: tree2, adjacencyMap: adj, touchedFaces: new Set([2, 3]),
      strokeRegionId: sLex, strokeSlotId: 2, mode: 'paint', newSeamLock: false,
      regions: [a, b], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(resLex.nextRegions.length, 1);
    assert.equal(resLex.nextRegions[0].id, 'roi-a', 'lexicographically smallest id must break ties');
  });

  it('2. handles depth-5 mixed-depth intra-face T-junctions, asymmetric 3-face non-manifold edges, and vertex-only disconnection', () => {
    // (a) Depth-5 mixed-depth 1->4 non-conforming face (>64 leaves) touching unsplit sibling -> 0 false splits
    const mesh1 = makeGridMesh(1, 1, 10);
    const adj1 = getOrBuildAdjacencyMap(mesh1.geometry);
    const buildDepth = (depth: number, regionId: string): OverlayTreeNode => {
      if (depth === 0) return { regionId };
      return { splitType: 3, splitEdges: [true, true, true], children: [buildDepth(depth - 1, regionId), buildDepth(depth - 1, regionId), buildDepth(depth - 1, regionId), buildDepth(depth - 1, regionId)] };
    };
    const strokeId = makeTransientStrokeId(1);
    const mixedRoot: OverlayTreeNode = {
      splitType: 3, splitEdges: [true, true, true],
      children: [buildDepth(4, strokeId), { regionId: undefined }, { regionId: undefined }, { regionId: strokeId }], // 256 leaves in child[0] + 1 unsplit center leaf child[3] = 257 leaves across T-junction edge!
    };
    const tree1 = new OverlayTreeManager();
    tree1.applyFaceNodeBatch([{ faceId: 0, node: mixedRoot }]);
    const resT = reconcilePaintTopology({
      modelId: 'm-t', mesh: mesh1, treeManager: tree1, adjacencyMap: adj1, touchedFaces: new Set([0]),
      strokeRegionId: strokeId, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(resT.nextRegions.length, 1, 'mixed-depth T-junction must merge with 0 false splits');
    assert.equal(resT.nextRegions[0].subTriangleCount, 257, 'must retain all 257 depth-5 + depth-1 leaves');

    // (b) Asymmetric 3-face non-manifold edge (3 fins sharing edge v0-v1)
    const nmGeom = new THREE.BufferGeometry();
    nmGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0,  10, 0, 0,  5, 10, 0,  5, -10, 0,  5, 0, 10,
    ]), 3));
    nmGeom.setIndex([0, 1, 2,  1, 0, 3,  0, 1, 4]);
    const nmMesh = new THREE.Mesh(nmGeom);
    nmMesh.updateMatrixWorld(true);
    const nmAdj = buildClientAdjacencyMap(nmGeom);
    assert.equal(nmAdj.faceEdgeNeighbors[0], 1);
    assert.equal(nmAdj.faceEdgeNeighbors[6], 0, 'face 2 points asymmetrically to face 0 while face 0 points to face 1');

    const treeNm = new OverlayTreeManager();
    const sNm = makeTransientStrokeId(1);
    treeNm.paintMacroFacesBatch([0, 1, 2], sNm);
    const resNmAll = reconcilePaintTopology({
      modelId: 'm-nm', mesh: nmMesh, treeManager: treeNm, adjacencyMap: nmAdj, touchedFaces: new Set([0, 1, 2]),
      strokeRegionId: sNm, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(resNmAll.nextRegions.length, 1, 'all 3 non-manifold fins must connect into 1 ROI');

    // Even when face 0 is unpainted, faces 1 & 2 share the same non-manifold edge
    const treeNm2 = new OverlayTreeManager();
    const sNm2 = makeTransientStrokeId(1);
    treeNm2.paintMacroFacesBatch([1, 2], sNm2);
    const resNm12 = reconcilePaintTopology({
      modelId: 'm-nm', mesh: nmMesh, treeManager: treeNm2, adjacencyMap: nmAdj, touchedFaces: new Set([1, 2]),
      strokeRegionId: sNm2, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(resNm12.nextRegions.length, 1, 'non-manifold fins 1 and 2 must connect even if fin 0 is unpainted');

    // (c) Vertex-only (corner) contact MUST stay 2 distinct ROIs
    const vGeom = new THREE.BufferGeometry();
    vGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0,  -4, 0, 0,  0, -4, 0,  4, 0, 0,  0, 4, 0,
    ]), 3));
    vGeom.setIndex([0, 1, 2,  0, 3, 4]);
    const vMesh = new THREE.Mesh(vGeom);
    vMesh.updateMatrixWorld(true);
    const vAdj = buildClientAdjacencyMap(vGeom);
    const treeV = new OverlayTreeManager();
    const sV = makeTransientStrokeId(1);
    treeV.paintMacroFacesBatch([0, 1], sV);
    const resV = reconcilePaintTopology({
      modelId: 'm-v', mesh: vMesh, treeManager: treeV, adjacencyMap: vAdj, touchedFaces: new Set([0, 1]),
      strokeRegionId: sV, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(resV.nextRegions.length, 2, 'vertex-only corner touch must remain 2 distinct ROIs');
  });

  it('3. benchmarks 80,000-face macro-face O(1) fast path (<50ms) and verifies per-face delta undo with conforming neighbor capture', () => {
    // 80,000-face planar grid (200x200 quads)
    const bigMesh = makeGridMesh(200, 200, 0.5);
    const bigAdj = buildClientAdjacencyMap(bigMesh.geometry);
    assert.equal(bigAdj.faceCount, 80_000);
    const bigTree = new OverlayTreeManager();
    const sBig = makeTransientStrokeId(1);
    const allFaces = new Set<number>();
    for (let f = 0; f < 80_000; f++) {
      bigTree.paintMacroFace(f, sBig);
      allFaces.add(f);
    }

    const t0 = performance.now();
    const bigRes = reconcilePaintTopology({
      modelId: 'm-80k', mesh: bigMesh, treeManager: bigTree, adjacencyMap: bigAdj, touchedFaces: allFaces,
      strokeRegionId: sBig, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    const elapsedMs = performance.now() - t0;
    console.log(`[V4-C3 Benchmark] 80,000-face macro CCL + reconcile: ${elapsedMs.toFixed(2)} ms`);
    assert.equal(bigRes.nextRegions.length, 1);
    assert.equal(bigRes.nextRegions[0].faceIds.size, 80_000);
    assert.ok(elapsedMs < 50, `Expected 80k macro fast path < 50ms, got ${elapsedMs.toFixed(2)}ms`);

    // Per-face delta undo capturing conforming neighbor split via onBeforeMutateFace
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-delta');
    const qMesh = makeGridMesh(1, 1, 10); // 2 faces sharing diagonal edge
    const qAdj = getOrBuildAdjacencyMap(qMesh.geometry);
    const tree = getOrCreateOverlayTreeManager('m-delta');
    const session = new StrokeHistorySession();

    const ctx = session.begin({
      modelId: 'm-delta', treeManager: tree, mode: 'paint', strokeSlotId: 1, newSeamLock: false,
      regions: useSupportPainterStore.getState().regions, slots: DEFAULT_COLOR_SLOTS, activeRegionId: null,
    });
    // Subdivide face 0 with sphere touching shared diagonal so propagateConformingSplits splits neighbor face 1!
    tree.subdivideAndPaintSphere([0], new THREE.Vector3(5, 5, 0), 4.0, qMesh.geometry, ctx.strokeRegionId, qAdj, 2);
    ctx.touchedFaces.add(0);
    assert.ok(tree.getFaceNode(1)?.children, 'neighbor face 1 must receive conforming split');
    assert.equal(session.commit(tree, qMesh, qAdj), true);

    assert.equal(getUndoCount(), 1);
    const payload = peekUndo()!.payload as SupportPainterHistoryPayload;
    assert.equal(payload.beforeTree, undefined, 'delta stroke must NOT serialize full beforeTree');
    assert.equal(payload.afterTree, undefined, 'delta stroke must NOT serialize full afterTree');
    assert.ok(payload.faceDeltas && payload.faceDeltas.some((d) => d.faceId === 0));
    assert.ok(payload.faceDeltas && payload.faceDeltas.some((d) => d.faceId === 1), 'conformed neighbor face 1 must be captured in faceDeltas');

    undo();
    assert.equal(tree.getFaceNode(0), undefined, 'undo must clear brushed face 0');
    assert.equal(tree.getFaceNode(1), undefined, 'undo must restore conformed neighbor face 1 to null');
    assert.equal(useSupportPainterStore.getState().regions.length, 0);

    redo();
    assert.ok(tree.getFaceNode(0), 'redo must restore brushed face 0');
    assert.ok(tree.getFaceNode(1)?.children, 'redo must restore conformed neighbor face 1');
    assert.equal(useSupportPainterStore.getState().regions.length, 1);
  });

  it('4. reconciles erase-split & cross-slot bisect under non-identity matrixWorld with surviving-branch trunk rescue, roots, and braces', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-xform');
    const mesh = makeGridMesh(3, 1, 4); // cols 0,1,2 -> x in [0,4], [4,8], [8,12], y in [0,4], z=0
    mesh.position.set(15, -8, 12);
    mesh.rotation.set(0.3, -0.4, 0.5);
    mesh.updateMatrixWorld(true);
    const adj = getOrBuildAdjacencyMap(mesh.geometry);
    const tree = getOrCreateOverlayTreeManager('m-xform');
    const toWorld = (x: number, y: number): Vec3 => {
      const v = new THREE.Vector3(x, y, 0).applyMatrix4(mesh.matrixWorld);
      return { x: v.x, y: v.y, z: v.z };
    };

    // Initial single ROI spanning all 6 faces (cols 0, 1, 2)
    tree.paintMacroFacesBatch([0, 1, 2, 3, 4, 5], 'roi-orig');
    store.addRegion(makeRegion('roi-orig', 'm-xform', 1, [0, 1, 2, 3, 4, 5]));

    const tLeft = seedTrunkAt('t-left', 'm-xform', toWorld(2, 2), 'roi-orig');
    seedTrunkAt('t-mid-erased', 'm-xform', toWorld(6, 2), 'roi-orig');
    const tRight1 = seedTrunkAt('t-right-1', 'm-xform', toWorld(9.5, 1.5), 'roi-orig');
    const tRight2 = seedTrunkAt('t-right-2', 'm-xform', toWorld(10.5, 2.5), 'roi-orig');
    const tBridge = seedTrunkAt('t-bridge-host', 'm-xform', toWorld(6, 1), 'roi-orig');
    seedBranchOnSegment('b-surviving', 'm-xform', tBridge.segId, toWorld(10, 2), 'roi-orig');
    seedBraceBetweenSegments('brace-same-r2', 'm-xform', tRight1.segId, tRight2.segId, 'roi-orig');
    seedBraceBetweenSegments('brace-spanning', 'm-xform', tLeft.segId, tRight1.segId, 'roi-orig');

    // Erase middle column (faces 2, 3) via StrokeHistorySession -> splits roi-orig into left (0,1) and right (4,5)
    const session = new StrokeHistorySession();
    const ctx = session.begin({
      modelId: 'm-xform', treeManager: tree, mode: 'erase', strokeSlotId: 1, newSeamLock: false,
      regions: useSupportPainterStore.getState().regions, slots: DEFAULT_COLOR_SLOTS, activeRegionId: 'roi-orig',
    });
    tree.paintMacroFacesBatch([2, 3], 'erase');
    ctx.touchedFaces.add(2); ctx.touchedFaces.add(3);
    assert.equal(session.commit(tree, mesh, adj), true);

    const postRegions = useSupportPainterStore.getState().regions;
    assert.equal(postRegions.length, 2, 'erasing middle strip must split into 2 ROIs');
    const leftRoi = postRegions.find((r) => r.faceIds.has(0))!;
    const rightRoi = postRegions.find((r) => r.faceIds.has(4))!;
    assert.notEqual(leftRoi.id, rightRoi.id);

    const snap = getSnapshot();
    assert.equal(snap.trunks['t-mid-erased'], undefined, 'erased-tip trunk must be deleted');
    assert.equal(snap.trunks['t-left'].roiId, leftRoi.id);
    assert.equal(snap.roots[tLeft.rootId].roiId, leftRoi.id, 'owned root follows left trunk');
    assert.equal(snap.trunks['t-right-1'].roiId, rightRoi.id);
    assert.equal(snap.roots[tRight1.rootId].roiId, rightRoi.id, 'owned root follows right trunk');
    assert.equal(snap.braces['brace-same-r2'].roiId, rightRoi.id, 'same-ROI brace reassigned to child ROI');
    assert.equal(snap.braces['brace-spanning'].roiId, undefined, 'spanning brace cleared to undefined');
    assert.ok(snap.branches['b-surviving'], 'branch on R2 must NOT be cascade-deleted');
    assert.equal(snap.branches['b-surviving'].roiId, rightRoi.id);
    assert.ok(snap.trunks['t-bridge-host'], 'tip-erased trunk hosting surviving branch on R2 must be retained');
    assert.equal(snap.trunks['t-bridge-host'].roiId, rightRoi.id);
    assert.equal(snap.roots[tBridge.rootId].roiId, rightRoi.id);

    // Atomic undo/redo roundtrip restores erased trunk, merged ROI, and braces
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 1);
    assert.ok(getSnapshot().trunks['t-mid-erased'], 'undo restores erased trunk');
    assert.equal(getSnapshot().braces['brace-spanning'].roiId, 'roi-orig');
    redo();
    assert.equal(useSupportPainterStore.getState().regions.length, 2);
    assert.equal(getSnapshot().trunks['t-mid-erased'], undefined);
    assert.equal(getSnapshot().braces['brace-spanning'].roiId, undefined);

    // Cross-slot bisect: paint Slot 2 across middle of an intact Slot 1 strip
    undo();
    const sCross = makeTransientStrokeId(2);
    tree.paintMacroFacesBatch([2, 3], sCross);
    const crossRes = reconcilePaintTopology({
      modelId: 'm-xform', mesh, treeManager: tree, adjacencyMap: adj, touchedFaces: new Set([2, 3]),
      strokeRegionId: sCross, strokeSlotId: 2, mode: 'paint', newSeamLock: false,
      regions: useSupportPainterStore.getState().regions, slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(crossRes.nextRegions.length, 3, 'cross-slot bisect yields 2 Slot-1 siblings + 1 Slot-2 ROI');
    assert.equal(crossRes.splitCount, 1);
  });

  it('5. enforces lockedRegionIds immunity, newSeamLock (N) separation, transient overlay color, and atomic undo/redo', () => {
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('m-lock');
    const mesh = makeGridMesh(3, 1, 4);
    const adj = getOrBuildAdjacencyMap(mesh.geometry);
    const tree = getOrCreateOverlayTreeManager('m-lock');

    // Face 0 has mixed locked ('roi-locked') + unlocked ('roi-open') sub-leaves
    tree.applyFaceNodeBatch([{
      faceId: 0,
      node: { splitType: 1, splitEdge: 0, splitEdges: [true, false, false], children: [{ regionId: 'roi-locked' }, { regionId: 'roi-open' }] },
    }, { faceId: 1, node: { regionId: 'roi-locked' } }]);

    const lockedSet = new Set(['roi-locked']);
    // Macro overwrite & erase across locked face 0 + face 1 leave locked leaves untouched
    tree.paintMacroFacesBatch([0, 1], 'roi-paint', lockedSet);
    assert.deepEqual(tree.getRegionsForFace(1), ['roi-locked'], 'fully locked macro face must be immune');
    assert.deepEqual(tree.getRegionsForFace(0).sort(), ['roi-locked', 'roi-paint'], 'only unlocked leaf overwritten');
    tree.subdivideAndPaintSphere([0], new THREE.Vector3(2, 2, 0), 5.0, mesh.geometry, 'erase', adj, 2, lockedSet);
    assert.deepEqual(tree.getRegionsForFace(0), ['roi-locked'], 'locked leaf survives sphere erase');

    // newSeamLock=true prevents merging adjacent same-slot stroke
    const tree2 = getOrCreateOverlayTreeManager('m-seam');
    store.setCurrentModelId('m-seam');
    tree2.paintMacroFacesBatch([0, 1], 'roi-s1');
    store.addRegion(makeRegion('roi-s1', 'm-seam', 1, [0, 1]));
    const session = new StrokeHistorySession();
    const ctx = session.begin({
      modelId: 'm-seam', treeManager: tree2, mode: 'paint', strokeSlotId: 1, newSeamLock: true,
      regions: useSupportPainterStore.getState().regions, slots: DEFAULT_COLOR_SLOTS, activeRegionId: 'roi-s1',
    });
    tree2.paintMacroFacesBatch([2, 3], ctx.strokeRegionId, ctx.lockedRegionIds);
    ctx.touchedFaces.add(2); ctx.touchedFaces.add(3);

    // Transient stroke renders in Slot 1 color without false seam against roi-s1
    const pool = createOverlayBufferPool(12);
    const verts = populateOverlayPool({
      pool, baseGeometry: mesh.geometry, treeManager: tree2,
      regions: useSupportPainterStore.getState().regions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: 'roi-s1', isPainterActive: true,
      isolation: { isIsolated: false, isolatedRegionId: null, isInverted: false }, adjacencyMap: adj,
    });
    assert.equal(verts, 12);
    const cArr = pool.colorAttr.array as Float32Array;
    assert.ok(Math.abs(cArr[9] - 0x38 / 255) < 1e-3, 'transient stroke must render in exact Slot 1 color');
    disposeOverlayBufferPool(pool);

    assert.equal(session.commit(tree2, mesh, adj), true);
    assert.equal(useSupportPainterStore.getState().regions.length, 2, 'newSeamLock=true must prevent merge with adjacent same-slot ROI');
    assert.equal(getUndoCount(), 1);
    undo();
    assert.equal(useSupportPainterStore.getState().regions.length, 1);
    assert.equal(tree2.getFaceNode(2), undefined);
    redo();
    assert.equal(useSupportPainterStore.getState().regions.length, 2);
    assert.ok(tree2.getFaceNode(2));
  });

  it('6. classifies OP-3 Chord A pointer modifiers accurately across paint, erase, select, and eyedropper', () => {
    const none = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
    assert.equal(resolvePointerStrokeMode('paint', none), 'paint');
    assert.equal(resolvePointerStrokeMode('paint', { ...none, ctrlKey: true }), 'erase');
    assert.equal(resolvePointerStrokeMode('paint', { ...none, metaKey: true }), 'erase');
    assert.equal(resolvePointerStrokeMode('paint', { ...none, shiftKey: true }), 'chalkLine');
    assert.equal(resolvePointerStrokeMode('paint', { ...none, ctrlKey: true, shiftKey: true }), 'paint');
    assert.equal(resolvePointerStrokeMode('paint', { ...none, ctrlKey: true, altKey: true }), 'paint');
    assert.equal(resolvePointerStrokeMode('select', { ...none, ctrlKey: true, shiftKey: true }), 'isolate');
    assert.equal(resolvePointerStrokeMode('select', none), 'select');
    assert.equal(resolvePointerStrokeMode('erase', none), 'erase');
    assert.equal(resolvePointerStrokeMode('eyedropper', none), 'eyedropper');
  });
});
