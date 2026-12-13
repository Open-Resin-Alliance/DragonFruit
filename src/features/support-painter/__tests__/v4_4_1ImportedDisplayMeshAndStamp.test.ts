import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { MeshBVH, acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh';
import { setModelNodeGeometries } from '@/supports/autoSupport/meshStore';
import {
  clearClipAwareRaycastCache, getCachedClipAwareMeshHit, getOrBuildAdjacencyMap,
  SmartFillHoverCache, SupportPainterRaycaster,
} from '../brushes';
import { getTriangleCount, resolvePainterGeometry, resolvePainterSourceMesh } from '../core/geometryUtils';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_BRUSH_SETTINGS, DEFAULT_COLOR_SLOTS, type PaintRegion } from '../core/types';
import { extractWorldRoiGeometry } from '../engine/worldRoiExtractor';
import { makeTransientStrokeId, reconcilePaintTopology } from '../state/topologyReconciler';
import { computeCursorHoverFaces } from '../viewport/cursorPreviewHelpers';
import { createIdleGateSnapshot, matchesIdleGate, writeIdleGate } from '../viewport/cursorReticleMath';
import { createOverlayBufferArena, disposeOverlayBufferArena, syncOverlayBufferArena } from '../viewport/overlayBufferArena';
import { createHoverBufferPool, disposeHoverBufferPool, populateHoverPool } from '../viewport/overlayBufferPool';

type BvhGeom = THREE.BufferGeometry & {
  boundsTree?: MeshBVH;
  computeBoundsTree?: typeof computeBoundsTree;
  disposeBoundsTree?: typeof disposeBoundsTree;
};

/** Authoritative 2-tri quad (`own`, Z=0, [-5,5]^2) vs refined 32-tri display mesh (`drawn`, Z=4, [-20,20]^2). */
function makeSplitDisplayMesh(): { mesh: THREE.Mesh; own: BvhGeom; drawn: BvhGeom } {
  const own = new THREE.PlaneGeometry(10, 10, 1, 1).toNonIndexed() as BvhGeom;
  own.computeVertexNormals(); own.computeBoundingBox(); own.computeBoundingSphere();
  const drawn = new THREE.PlaneGeometry(40, 40, 4, 4) as BvhGeom;
  drawn.translate(0, 0, 4);
  drawn.computeVertexNormals(); drawn.computeBoundingBox(); drawn.computeBoundingSphere();

  const mesh = new THREE.Mesh(drawn, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  mesh.position.set(1, 2, 3);
  mesh.updateMatrixWorld(true);
  setModelNodeGeometries(mesh, { raycast: own });
  return { mesh, own, drawn };
}

function makeTopDownCamera(tx = 1, ty = 2, tz = 3, z = 25): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 200);
  cam.position.set(tx, ty, z);
  cam.lookAt(tx, ty, tz);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

const cleanupMeshes: THREE.Mesh[] = [];
const cleanupGeoms: THREE.BufferGeometry[] = [];

afterEach(() => {
  clearClipAwareRaycastCache();
  for (const m of cleanupMeshes.splice(0)) {
    setModelNodeGeometries(m, null);
    (m.material as THREE.Material).dispose();
  }
  for (const g of cleanupGeoms.splice(0)) g.dispose();
});

describe('V4.4.1-C1: Authoritative own geometry vs displayGeometry & GeometryTopologyStamp', () => {
  it('routes resolvePainterGeometry, stable-UUID source proxy, hover, all brushes, overlay pools, reconciler, and extractor exclusively to own', () => {
    const { mesh, own, drawn } = makeSplitDisplayMesh();
    cleanupMeshes.push(mesh);
    cleanupGeoms.push(own, drawn);

    const tOwn = getTriangleCount(own);
    assert.equal(tOwn, 2);
    assert.equal(getTriangleCount(drawn), 32);
    assert.equal(resolvePainterGeometry(mesh), own);

    // Cached proxy preserves UUID and tracks matrixWorld updates
    const proxy1 = resolvePainterSourceMesh(mesh);
    assert.notEqual(proxy1, mesh);
    assert.equal(proxy1.geometry, own);
    assert.deepEqual(Array.from(proxy1.matrixWorld.elements), Array.from(mesh.matrixWorld.elements));
    mesh.position.set(4, 5, 6);
    mesh.updateMatrixWorld(true);
    const proxy2 = resolvePainterSourceMesh(mesh);
    assert.equal(proxy2, proxy1);
    assert.equal(proxy2.uuid, proxy1.uuid);
    assert.deepEqual(Array.from(proxy2.matrixWorld.elements), Array.from(mesh.matrixWorld.elements));
    mesh.position.set(1, 2, 3);
    mesh.updateMatrixWorld(true);

    // SmartFill hover addresses own (2 triangles), never drawn (32 triangles)
    const hover = computeCursorHoverFaces(
      { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 45 },
      0, mesh, new SmartFillHoverCache(),
    );
    assert.deepEqual([...hover.faceIds].sort((a, b) => a - b), [0, 1]);

    // SmartFill, Circle, Sphere, Stamp2D, and ChalkLine address ONLY own faceIds [0..tOwn-1]
    const cam = makeTopDownCamera();
    const centerNdc = new THREE.Vector2(0, 0);
    for (const shape of ['smartFill', 'circle', 'sphere', 'stamp2d'] as const) {
      const tree = new OverlayTreeManager();
      const rc = new SupportPainterRaycaster(tree);
      rc.applyStroke(centerNdc, cam, mesh, { ...DEFAULT_BRUSH_SETTINGS, shape, radiusMm: 3, stampLengthMm: 4, stampWidthMm: 4 }, 'roi-1');
      const painted = Array.from(tree.getTree().trees.keys());
      assert.ok(painted.length > 0 && painted.every((f) => f >= 0 && f < tOwn), `stray faceId for ${shape}: ${painted}`);
    }

    const chalkTree = new OverlayTreeManager();
    const chalkStats = new SupportPainterRaycaster(chalkTree).paintStraightLineScreenSpace(
      mesh, new THREE.Vector3(-2, 0, 0), new THREE.Vector3(2, 0, 0),
      { ...DEFAULT_BRUSH_SETTINGS, shape: 'circle', radiusMm: 2 }, 'roi-chalk', cam,
    );
    const chalkFaces = Array.from(chalkTree.getTree().trees.keys());
    assert.ok(chalkStats.paintedSamples > 0 && chalkFaces.length > 0 && chalkFaces.every((f) => f >= 0 && f < tOwn));

    // Reconciler computes CCL and exact own surface area (100 mm²), NOT drawn (1600 mm²)
    const tree = new OverlayTreeManager();
    const strokeId = makeTransientStrokeId(1);
    tree.paintMacroFacesBatch([0, 1], strokeId);
    const ownAdj = getOrBuildAdjacencyMap(own);
    const rec = reconcilePaintTopology({
      modelId: 'm1', mesh, treeManager: tree, adjacencyMap: ownAdj, touchedFaces: new Set([0, 1]),
      strokeRegionId: strokeId, strokeSlotId: 1, mode: 'paint', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(rec.nextRegions.length, 1);
    const roi: PaintRegion = rec.nextRegions[0];
    assert.deepEqual(Array.from(roi.faceIds).sort((a, b) => a - b), [0, 1]);
    assert.ok(Math.abs((roi.surfaceAreaMm2 ?? 0) - 100) < 1e-3, `expected 100 mm², got ${roi.surfaceAreaMm2}`);

    // HoverBufferPool + OverlayBufferArena bind own cleanly
    const resolvedOwn = resolvePainterGeometry(mesh)!;
    const hoverPool = createHoverBufferPool(16);
    assert.equal(populateHoverPool(hoverPool, resolvedOwn, [0, 1]), 6);
    assert.equal(hoverPool.geometry.getAttribute('position'), own.getAttribute('position'));

    const arena = createOverlayBufferArena(32);
    const arenaVerts = syncOverlayBufferArena({
      arena, baseGeometry: resolvedOwn, treeManager: tree, regions: rec.nextRegions, slots: DEFAULT_COLOR_SLOTS,
      activeRegionId: roi.id, isPainterActive: true,
      isolation: { isIsolated: false, isolatedRegionId: null, isInverted: false }, forceFullRebuild: true,
    });
    assert.equal(arenaVerts, 6);
    disposeHoverBufferPool(hoverPool);
    disposeOverlayBufferArena(arena);

    // extractWorldRoiGeometry extracts ONLY own's 2 triangles at Z = 3 (never drawn Z = 7)
    const extracted = extractWorldRoiGeometry({ mesh, regions: [roi], overlayTreeManager: tree, adjacencyMap: ownAdj });
    try {
      assert.equal(getTriangleCount(extracted.worldGeometry), 2);
      assert.equal(extracted.fullMeshTopology.worldTriangles.length, 2);
      const pos = extracted.worldGeometry.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        assert.ok(Math.abs(pos.getZ(i) - 3) < 1e-4, `expected world Z=3 from own, got ${pos.getZ(i)}`);
      }
    } finally {
      extracted.worldGeometry.dispose();
    }
  });

  it('invalidates adjacency, SmartFillHoverCache, clip-aware raycast cache, IdleGateSnapshot, and HoverBufferPool on deferred computeBoundsTree and in-place re-BVH', () => {
    const geom = new THREE.BoxGeometry(10, 10, 10, 2, 2, 2).toNonIndexed() as BvhGeom;
    geom.computeVertexNormals(); geom.computeBoundingBox(); geom.computeBoundingSphere();
    geom.computeBoundsTree = computeBoundsTree;
    geom.disposeBoundsTree = disposeBoundsTree;
    cleanupGeoms.push(geom);

    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    mesh.raycast = acceleratedRaycast;
    mesh.updateMatrixWorld(true);
    cleanupMeshes.push(mesh);

    const cam = makeTopDownCamera(0, 0, 0, 30);
    const raycaster = new THREE.Raycaster();
    const brush = { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill' as const, smartFillMode: 'planar' as const };
    const ptr = new THREE.Vector2(0, 0);
    const checkGate = (g: ReturnType<typeof createIdleGateSnapshot>) =>
      matchesIdleGate(g, mesh, ptr, brush, null, null, null, 1, false, false, cam.matrixWorld.elements, cam.projectionMatrix.elements, mesh.matrixWorld.elements);
    const saveGate = (g: ReturnType<typeof createIdleGateSnapshot>) =>
      writeIdleGate(g, mesh, ptr, brush, null, null, null, 1, false, false, cam.matrixWorld.elements, cam.projectionMatrix.elements, mesh.matrixWorld.elements);

    // 1. Prime caches BEFORE deferred computeBoundsTree()
    const adj1 = getOrBuildAdjacencyMap(geom);
    assert.equal(geom.index, null);

    let floodCalls = 0;
    const hoverCache = new SmartFillHoverCache({
      floodRunner: (m, seed) => {
        floodCalls++;
        const stamp = new Uint32Array(m.faceCount);
        stamp[seed] = 1;
        const b = seed * 3;
        return {
          faces: [seed], coreStamp: stamp, coreGen: 1, truncated: false,
          seedNormal: [m.flatNormals[b], m.flatNormals[b + 1], m.flatNormals[b + 2]],
          seedPlaneDist: 0, maxSeedDevRad: 0,
        };
      },
    });
    assert.equal(hoverCache.query({ geometryUuid: geom.uuid, geometry: geom, map: adj1, hitFace: 0, brush }).cacheHit, false);
    assert.equal(hoverCache.query({ geometryUuid: geom.uuid, geometry: geom, map: adj1, hitFace: 0, brush }).cacheHit, true);
    assert.equal(floodCalls, 1);

    const hit1 = getCachedClipAwareMeshHit(raycaster, mesh, 0, 0, cam);
    assert.ok(hit1 && typeof hit1.faceIndex === 'number');

    const gate = createIdleGateSnapshot();
    saveGate(gate);
    assert.equal(checkGate(gate), true);

    const hoverPool = createHoverBufferPool(16);
    populateHoverPool(hoverPool, geom, [0]);
    const stampBeforeBvh = hoverPool.boundStamp;

    // 2. Deferred computeBoundsTree() attaches/permutes geom.index on SAME geometry UUID
    geom.computeBoundsTree();
    const bvhIndex = geom.getIndex();
    assert.ok(geom.boundsTree && bvhIndex !== null);

    const adj2 = getOrBuildAdjacencyMap(geom);
    assert.notEqual(adj2, adj1);
    assert.equal(hoverCache.query({ geometryUuid: geom.uuid, geometry: geom, map: adj2, hitFace: 0, brush }).cacheHit, false);
    assert.equal(floodCalls, 2);
    assert.equal(checkGate(gate), false);
    saveGate(gate);

    const hit2 = getCachedClipAwareMeshHit(raycaster, mesh, 0, 0, cam);
    assert.ok(hit2 && hit2 !== hit1);

    populateHoverPool(hoverPool, geom, [0]);
    assert.notEqual(hoverPool.boundStamp, stampBeforeBvh);
    const stampAfterBvh = hoverPool.boundStamp;

    // 3. In-place re-BVH: replace geom.boundsTree WITHOUT bumping geom.index.version
    const idxVerBefore = bvhIndex.version;
    geom.boundsTree = new MeshBVH(geom);
    assert.equal(bvhIndex.version, idxVerBefore);

    const adj3 = getOrBuildAdjacencyMap(geom);
    assert.notEqual(adj3, adj2);
    assert.equal(hoverCache.query({ geometryUuid: geom.uuid, geometry: geom, map: adj3, hitFace: 0, brush }).cacheHit, false);
    assert.equal(floodCalls, 3);

    const hit3 = getCachedClipAwareMeshHit(raycaster, mesh, 0, 0, cam);
    assert.ok(hit3 && hit3 !== hit2);
    assert.equal(checkGate(gate), false);

    populateHoverPool(hoverPool, geom, [0]);
    assert.notEqual(hoverPool.boundStamp, stampAfterBvh);
    disposeHoverBufferPool(hoverPool);
  });
});
