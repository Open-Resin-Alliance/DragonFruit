import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import {
  getWorldNormalMatrix,
  getWorldScale,
  toLocalPoint,
  toWorldNormal,
  toWorldPoint,
} from '@/utils/coordinateTransform';
import {
  computeTriangleFaceNormal,
  createDefaultSlotConfigs,
  DEFAULT_COLOR_SLOTS,
  extractLeafPositions,
  getTriangleCount,
  getTriangleVertexIndices,
  getTriangleVertices,
  mmPerMeshUnit,
  OverlayTreeManager,
} from '../core';
import type { EdgeAdjacencyLookup, OverlayTree, OverlayTreeNode } from '../core';

function buildTestAdjacencyMap(geometry: THREE.BufferGeometry): EdgeAdjacencyLookup {
  const triCount = getTriangleCount(geometry);
  const faceEdgeNeighbors = new Int32Array(triCount * 3).fill(-1);
  const faceNeighborEdges = new Int8Array(triCount * 3).fill(-1);
  const faceEdgeReversed = new Uint8Array(triCount * 3);
  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const vertKey = (v: THREE.Vector3) => `${Math.round(v.x * 1000)},${Math.round(v.y * 1000)},${Math.round(v.z * 1000)}`;
  const edgeTable = new Map<string, { face: number; edge: number; startKey: string }>();

  for (let f = 0; f < triCount; f++) {
    if (!getTriangleVertices(geometry, f, vA, vB, vC)) continue;
    const keys = [vertKey(vA), vertKey(vB), vertKey(vC)];
    const pairs: [string, string][] = [[keys[0], keys[1]], [keys[1], keys[2]], [keys[2], keys[0]]];
    for (let e = 0; e < 3; e++) {
      const [k0, k1] = pairs[e];
      const undirKey = k0 < k1 ? `${k0}|${k1}` : `${k1}|${k0}`;
      const prev = edgeTable.get(undirKey);
      if (prev) {
        const rev = prev.startKey === k0 ? 0 : 1;
        faceEdgeNeighbors[f * 3 + e] = prev.face;
        faceNeighborEdges[f * 3 + e] = prev.edge;
        faceEdgeReversed[f * 3 + e] = rev;
        faceEdgeNeighbors[prev.face * 3 + prev.edge] = f;
        faceNeighborEdges[prev.face * 3 + prev.edge] = e;
        faceEdgeReversed[prev.face * 3 + prev.edge] = rev;
      } else {
        edgeTable.set(undirKey, { face: f, edge: e, startKey: k0 });
      }
    }
  }
  return { faceEdgeNeighbors, faceNeighborEdges, faceEdgeReversed };
}

function makeQuadGeometry(indexed: boolean): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (indexed) {
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0,
    ]), 3));
    // Face 0: [0, 1, 2], Face 1: [0, 2, 3] — shared edge (0,0,0)-(10,10,0)
    geom.setIndex([0, 1, 2, 0, 2, 3]);
  } else {
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 10, 0, 0, 10, 10, 0,
      0, 0, 0, 10, 10, 0, 0, 10, 0,
    ]), 3));
  }
  return geom;
}

function makeSingleTriangleGeometry(
  vA: THREE.Vector3,
  vB: THREE.Vector3,
  vC: THREE.Vector3,
  indexed: boolean,
): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    vA.x, vA.y, vA.z, vB.x, vB.y, vB.z, vC.x, vC.y, vC.z,
  ]), 3));
  if (indexed) geom.setIndex([0, 1, 2]);
  return geom;
}

function makeAdjacentPairGeometry(indexed: boolean): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (indexed) {
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0, 1, -1, 0,
    ]), 3));
    geom.setIndex([0, 1, 2, 1, 0, 3]);
  } else {
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      1, 0, 0, 0, 0, 0, 1, -1, 0,
    ]), 3));
  }
  return geom;
}

function snapshotPositions(geom: THREE.BufferGeometry): Float32Array {
  return new Float32Array(geom.getAttribute('position').array as Float32Array);
}

describe('Core geometryUtils, coordinateTransform, and default slot pipelines', () => {
  it('computes coordinate transforms and face normals accurately for indexed and non-indexed meshes', () => {
    const mesh = new THREE.Mesh(makeQuadGeometry(true));
    mesh.position.set(10, -5, 2);
    mesh.scale.set(2, 2, 2);
    mesh.updateMatrixWorld(true);

    const localPt = new THREE.Vector3(1, 2, 3);
    const worldPt = toWorldPoint(localPt, mesh.matrixWorld);
    assert.deepEqual([worldPt.x, worldPt.y, worldPt.z], [12, -1, 8]);

    const backLocal = toLocalPoint(worldPt, mesh.matrixWorld);
    assert.ok(backLocal.distanceTo(localPt) < 1e-6);
    assert.ok(Math.abs(getWorldScale(mesh.matrixWorld) - 2) < 1e-6);
    assert.ok(Math.abs(mmPerMeshUnit(mesh) - 2) < 1e-6);

    const normalMat = getWorldNormalMatrix(mesh.matrixWorld);
    const worldN = toWorldNormal(new THREE.Vector3(0, 0, 1), normalMat);
    assert.ok(Math.abs(worldN.z - 1) < 1e-6);

    for (const indexed of [true, false]) {
      const quad = makeQuadGeometry(indexed);
      const faceN = computeTriangleFaceNormal(quad, 0);
      assert.ok(faceN && Math.abs(faceN.z - 1) < 1e-6);
      assert.equal(computeTriangleFaceNormal(quad, 99), null);
    }

    const degenerate = makeSingleTriangleGeometry(
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(2, 0, 0),
      false,
    );
    assert.equal(computeTriangleFaceNormal(degenerate, 0), null);
  });

  it('builds 10 default color slots and ordered modifier operations per slot', () => {
    assert.equal(DEFAULT_COLOR_SLOTS.length, 10);
    assert.equal(DEFAULT_COLOR_SLOTS[0].isBlocker, true);
    assert.equal(DEFAULT_COLOR_SLOTS[0].color, '#EF4444');
    assert.ok(DEFAULT_COLOR_SLOTS.slice(1).every((s) => !s.isBlocker));

    const configs = createDefaultSlotConfigs();
    assert.equal(configs[0].isBlocker, true);
    assert.equal(configs[0].operations.length, 0);
    assert.deepEqual(
      configs[1].operations.map((op) => op.type),
      ['minima', 'perimeter', 'infill'],
    );
  });
});

describe('OverlayTreeManager quadtree & conforming subdivision', () => {
  let treeManager: OverlayTreeManager;

  beforeEach(() => {
    treeManager = new OverlayTreeManager();
  });

  for (const indexed of [true, false] as const) {
    const label = indexed ? 'indexed' : 'non-indexed';

    it(`subdivides triangle into 1-to-4 quadtree leaves (${label}) without mutating positions`, () => {
      const vA = new THREE.Vector3(0, 0, 0);
      const vB = new THREE.Vector3(10, 0, 0);
      const vC = new THREE.Vector3(0, 10, 0);
      const geom = makeSingleTriangleGeometry(vA, vB, vC, indexed);
      const posBefore = snapshotPositions(geom);
      const map = buildTestAdjacencyMap(geom);

      assert.equal(getTriangleCount(geom), 1);
      assert.deepEqual(getTriangleVertexIndices(geom, 0), [0, 1, 2]);

      const regionId = `paint-quad-${label}`;
      treeManager.subdivideAndPaintSphere([0], new THREE.Vector3(0, 0, 0), 2.5, geom, regionId, map, 5);

      const node = treeManager.getFaceNode(0);
      assert.ok(node?.children && node.children.length > 0);

      const leafTriangles = treeManager.getLeafTriangles(0, map);
      assert.ok(leafTriangles.length > 0);

      for (const leaf of leafTriangles) {
        assert.equal(leaf.faceId, 0);
        assert.equal(leaf.regionId, regionId);
        assert.ok(Math.abs(leaf.uvA[0] + leaf.uvA[1] + leaf.uvA[2] - 1.0) < 1e-4);
        assert.ok(Math.abs(leaf.uvB[0] + leaf.uvB[1] + leaf.uvB[2] - 1.0) < 1e-4);
        assert.ok(Math.abs(leaf.uvC[0] + leaf.uvC[1] + leaf.uvC[2] - 1.0) < 1e-4);
        const [pA, pB, pC] = extractLeafPositions(leaf, vA, vB, vC);
        assert.ok(pA.z === 0 && pB.z === 0 && pC.z === 0);
      }

      assert.deepEqual(snapshotPositions(geom), posBefore);
    });

    it(`propagates conforming splits across shared edges (${label}) to prevent T-junctions`, () => {
      const geom = makeQuadGeometry(indexed);
      const map = buildTestAdjacencyMap(geom);

      treeManager.subdivideAndPaintSphere([0], new THREE.Vector3(5, 5, 0), 1.5, geom, 'roi-conform', map, 3);

      const node0 = treeManager.getFaceNode(0);
      assert.ok(node0?.children && node0.children.length > 0);

      const sharedEdge1 = map.faceNeighborEdges[0 * 3 + 2];
      assert.equal(sharedEdge1, 0);

      const node1 = treeManager.getFaceNode(1);
      assert.ok(node1, 'Expected conforming split propagated to neighbor Face 1');
      assert.ok(
        node1.splitType === 3 || Boolean(node1.splitEdges?.[sharedEdge1]) || node1.splitEdge === sharedEdge1,
      );
      assert.equal(treeManager.getLeafTriangles(1, map).length, 0);
    });

    it(`serializes and deserializes v2 JSON roundtrip (${label})`, () => {
      const geom = makeQuadGeometry(indexed);
      const map = buildTestAdjacencyMap(geom);

      treeManager.subdivideAndPaintSphere([0], new THREE.Vector3(0, 0, 0), 3.0, geom, 'test-roi-serialize', map, 3);
      treeManager.paintMacroFace(1, 'test-roi-macro');

      const serialized = treeManager.serialize(2);
      const parsed = JSON.parse(serialized) as { version: number; totalTriangleCount: number; nodes: unknown[] };
      assert.equal(parsed.version, 2);
      assert.equal(parsed.totalTriangleCount, 2);
      assert.ok(parsed.nodes.length >= 2);

      const restored = new OverlayTreeManager();
      assert.equal(restored.deserialize(serialized), true);
      assert.equal(restored.getTriangleCount(), 2);
      assert.ok(restored.getRegionsForFace(0).includes('test-roi-serialize'));
      assert.ok(restored.getRegionsForFace(1).includes('test-roi-macro'));
      assert.ok(restored.getLeafTriangles(0, map).length > 0);
      assert.equal(restored.pickLeafRegion(0, [0.9, 0.05, 0.05]), 'test-roi-serialize');
      assert.equal(restored.pickLeafRegion(1, [0.33, 0.34, 0.33]), 'test-roi-macro');
    });

    it(`resolves interior vs perimeter boundary flags across shared faces (${label})`, () => {
      const geom = makeAdjacentPairGeometry(indexed);
      const map = buildTestAdjacencyMap(geom);

      treeManager.paintMacroFace(0, 'roi-shared');
      treeManager.paintMacroFace(1, 'roi-shared');
      assert.deepEqual(treeManager.getLeafTriangles(0, map)[0].boundaryEdges, [0, 1, 1]);
      assert.deepEqual(treeManager.getLeafTriangles(1, map)[0].boundaryEdges, [0, 1, 1]);

      treeManager.paintMacroFace(1, 'roi-other');
      assert.deepEqual(treeManager.getLeafTriangles(0, map)[0].boundaryEdges, [1, 1, 1]);

      treeManager.clearAll();
      const multiTree: OverlayTree = {
        trees: new Map<number, OverlayTreeNode>([
          [0, { regionId: 'roi-multi' }],
          [1, { splitType: 3, children: [{ regionId: 'roi-multi' }, {}, {}, {}] }],
        ]),
      };
      treeManager.loadTree(multiTree);
      assert.equal(treeManager.getLeafTriangles(1, map)[0].boundaryEdges[0], 0);

      treeManager.clearFace(0);
      assert.equal(treeManager.getLeafTriangles(1, map)[0].boundaryEdges[0], 1);
    });
  }

  it('subdivides large triangle for a 1.0mm brush and supports planar half-space clipping', () => {
    const vA = new THREE.Vector3(0, 0, 0);
    const vB = new THREE.Vector3(100, 0, 0);
    const vC = new THREE.Vector3(0, 100, 0);
    const geom = makeSingleTriangleGeometry(vA, vB, vC, false);
    const map = buildTestAdjacencyMap(geom);

    const center = new THREE.Vector3(30, 30, 0);
    treeManager.subdivideAndPaintSphere([0], center, 1.0, geom, 'paint-small-1mm', map, 5);
    const leaves = treeManager.getLeafTriangles(0, map);
    assert.ok(leaves.length > 0);
    for (const leaf of leaves) {
      const [pA, pB, pC] = extractLeafPositions(leaf, vA, vB, vC);
      const centroid = pA.add(pB).add(pC).divideScalar(3);
      assert.ok(centroid.distanceTo(center) <= 2.5);
    }

    // Planar half-space test across indexed quad (x >= 5)
    const quad = makeQuadGeometry(true);
    const quadMap = buildTestAdjacencyMap(quad);
    const planeMgr = new OverlayTreeManager();
    planeMgr.subdivideAndPaintPlane(
      [0],
      new THREE.Vector3(5, 0, 0),
      new THREE.Vector3(1, 0, 0),
      quad,
      'roi-plane',
      quadMap,
      3,
    );
    assert.equal(planeMgr.pickLeafRegion(0, [0.05, 0.9, 0.05]), 'roi-plane');
    assert.equal(planeMgr.pickLeafRegion(0, [0.9, 0.05, 0.05]), null);
    assert.ok(planeMgr.getFaceNode(1), 'Conforming split must propagate from planar cut to neighbor');
  });

  it('traverses conforming 1-to-2, 1-to-3, and 1-to-4 topologies with exact boundary flags', () => {
    const tree: OverlayTree = {
      trees: new Map<number, OverlayTreeNode>([
        [10, { splitType: 1, splitEdges: [true, false, false], children: [{ regionId: 'r-a' }, { regionId: 'r-b' }] }],
        [11, { splitType: 2, splitEdges: [true, true, false], children: [{ regionId: 'r-1' }, { regionId: 'r-2' }, { regionId: 'r-3' }] }],
        [42, { splitType: 3, children: [{ regionId: 'roi-beta' }, {}, {}, {}] }],
        [43, { splitType: 3, children: [{ regionId: 'roi-same' }, {}, {}, { regionId: 'roi-same' }] }],
        [44, { splitType: 3, children: [{ regionId: 'roi-x' }, {}, {}, { regionId: 'roi-y' }] }],
      ]),
    };
    treeManager.loadTree(tree);

    assert.deepEqual(treeManager.getLeafTriangles(10).map((l) => l.regionId), ['r-a', 'r-b']);
    assert.deepEqual(treeManager.getLeafTriangles(11).map((l) => l.regionId), ['r-1', 'r-2', 'r-3']);
    assert.equal(treeManager.getLeafTriangles(42)[0].boundaryEdges[1], 1);

    const leaves43 = treeManager.getLeafTriangles(43);
    assert.equal(leaves43[0].boundaryEdges[1], 0);
    assert.equal(leaves43[1].boundaryEdges[2], 0);
    assert.equal(leaves43[1].boundaryEdges[0], 1);

    const leaves44 = treeManager.getLeafTriangles(44);
    assert.equal(leaves44[0].boundaryEdges[1], 1);
    assert.equal(leaves44[1].boundaryEdges[2], 1);
  });

  it('supports splitNode, convex bias, batch paint/erase, reassign/clear, and listener lifecycle', () => {
    let notifyCount = 0;
    const unsubscribe = treeManager.subscribe(() => { notifyCount++; });

    treeManager.setTriangleCount(10);
    treeManager.paintMacroFacesBatch([0, 1, 2], 'region-1');
    assert.equal(treeManager.getFaceCount(), 3);
    assert.equal(treeManager.pickLeafRegion(0, new THREE.Vector3(0.34, 0.33, 0.33)), 'region-1');

    const root0 = treeManager.getFaceNode(0)!;
    treeManager.splitNode(0, root0, 0, 0.5);
    assert.ok(root0.leftChild && root0.rightChild);
    assert.throws(() => treeManager.splitNode(0, root0, 1, 0.5));

    treeManager.reassignRegion('region-1', 'region-2');
    assert.equal(treeManager.pickLeafRegion(1, [0.34, 0.33, 0.33]), 'region-2');

    treeManager.paintMacroFace(3, 'region-keep');
    treeManager.clearRegion('region-2');
    assert.equal(treeManager.pickLeafRegion(1, [0.34, 0.33, 0.33]), null);
    assert.equal(treeManager.pickLeafRegion(3, [0.34, 0.33, 0.33]), 'region-keep');

    treeManager.paintMacroFacesBatch([3], 'erase');
    assert.equal(treeManager.getFaceCount(), 0);

    // Convex boundary bias check
    const geom = makeSingleTriangleGeometry(
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(2, 0, 0),
      new THREE.Vector3(0, 2, 0),
      false,
    );
    treeManager.subdivideAndPaintSphere([0], new THREE.Vector3(0.8, 0.4, 0), 1.3, geom, 'convex-bias', undefined, 4);
    assert.equal(treeManager.pickLeafRegion(0, [0.9, 0.05, 0.05]), 'convex-bias');
    assert.equal(treeManager.pickLeafRegion(0, [0.05, 0.9, 0.05]), 'convex-bias');

    treeManager.notify();
    assert.equal(notifyCount, 1);
    unsubscribe();
    treeManager.dispose();
  });

  it('rejects malformed v2 JSON payloads safely without crashing or corrupting existing state', () => {
    treeManager.setTriangleCount(4);
    treeManager.paintMacroFace(1, 'existing-safe-roi');

    // Deeply nested tree exceeding max depth (16)
    let deepNode: Record<string, unknown> = { regionId: 'deep' };
    for (let i = 0; i < 20; i++) {
      deepNode = { splitType: 1, splitEdge: 0, children: [deepNode, {}] };
    }

    const invalidPayloads = [
      '',
      '{not-json',
      JSON.stringify({ version: 1, totalTriangleCount: 4, nodes: [] }),
      JSON.stringify({ version: 2, totalTriangleCount: -1, nodes: [] }),
      JSON.stringify({ version: 2, totalTriangleCount: 4, nodes: 'not-array' }),
      JSON.stringify({ version: 2, totalTriangleCount: 4, nodes: [{ faceId: -1, node: { regionId: 'r' } }] }),
      JSON.stringify({ version: 2, totalTriangleCount: 4, nodes: [{ faceId: 4, node: { regionId: 'r' } }] }),
      JSON.stringify({ version: 2, totalTriangleCount: 4, nodes: [{ faceId: 0, node: { splitType: 3, children: [{}, {}] } }] }),
      JSON.stringify({ version: 2, totalTriangleCount: 4, nodes: [{ faceId: 0, node: { splitEdges: [true, 'bad', false] } }] }),
      JSON.stringify({ version: 2, totalTriangleCount: 4, nodes: [{ faceId: 0, node: { splitRatio: 1.5 } }] }),
      JSON.stringify({ version: 2, totalTriangleCount: 4, nodes: [{ faceId: 0, node: deepNode }] }),
    ];

    for (const payload of invalidPayloads) {
      assert.equal(treeManager.deserialize(payload), false, `Expected rejection for payload: ${payload.slice(0, 80)}`);
      assert.equal(treeManager.getFaceCount(), 1, 'Existing tree must remain intact on rejected deserialize');
      assert.equal(treeManager.pickLeafRegion(1, [0.34, 0.33, 0.33]), 'existing-safe-roi');
    }
  });
});
