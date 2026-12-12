import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { PaintRegion } from '../core/types';
import {
  computeMatrixWorldSignature,
  extractWorldRoiGeometry,
  getOrBuildFullMeshTopology,
} from '../engine/worldRoiExtractor';

function makeQuadGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        0, 0, 0, 10, 0, 0, 0, 10, 0,
        10, 0, 0, 10, 10, 0, 0, 10, 0,
      ]),
      3,
    ),
  );
  geom.computeVertexNormals();
  return geom;
}

function makeRegion(id: string, slotId: 1 | 2 | 3, faceIds: number[]): PaintRegion {
  return {
    id,
    modelId: 'm-cache',
    name: id,
    slotId,
    visible: true,
    locked: false,
    faceIds: new Set(faceIds),
    subTriangleCount: faceIds.length,
    surfaceAreaMm2: faceIds.length * 10,
    createdAt: 1000,
  };
}

describe('worldRoiExtractor WeakMap topology cache & O(|treeMap|) multi-region extraction', () => {
  it('formats all 16 matrixWorld elements rounded to 1e-4 and caches topology by geometry + signature + weldToleranceMm', () => {
    const geom = makeQuadGeometry();
    const matrix = new THREE.Matrix4().makeTranslation(1.23456, -2.5, 3.00004);

    const sig = computeMatrixWorldSignature(matrix);
    assert.equal(sig.split(',').length, 16);
    assert.equal(sig.split(',')[12], '12346');
    assert.equal(sig.split(',')[13], '-25000');
    assert.equal(sig.split(',')[14], '30000');

    const topo1 = getOrBuildFullMeshTopology(geom, matrix, 0.05);
    const topo2 = getOrBuildFullMeshTopology(geom, matrix, 0.05);
    assert.strictEqual(topo1, topo2, 'identical geometry, matrix signature, and weldToleranceMm must hit WeakMap cache');

    // In-place mutation of matrixWorld.elements must invalidate cache
    matrix.elements[14] += 2.0;
    const topoAfterMatrixMutation = getOrBuildFullMeshTopology(geom, matrix, 0.05);
    assert.notStrictEqual(topoAfterMatrixMutation, topo1, 'in-place matrixWorld.elements mutation must invalidate cache');
    assert.ok(Math.abs(topoAfterMatrixMutation.worldTriangles[0].v0.z - 5.00004) < 1e-4);

    // Changing weldToleranceMm must invalidate cache
    const topoAfterTolChange = getOrBuildFullMeshTopology(geom, matrix, 0.1);
    assert.notStrictEqual(topoAfterTolChange, topoAfterMatrixMutation, 'weldToleranceMm change must invalidate cache');

    geom.dispose();
  });

  it('reuses cached topology in extractWorldRoiGeometry and extracts multi-region subdivided + macro faces accurately', () => {
    const geom = makeQuadGeometry();
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, 5);
    mesh.updateMatrixWorld(true);

    const tree = new OverlayTreeManager();
    tree.setTriangleCount(2);
    // Face 0 is split into two leaves owned by roi-a and roi-b
    tree.paintMacroFace(0, 'roi-a');
    const node0 = tree.getFaceNode(0)!;
    tree.splitNode(0, node0, 0, 0.5);
    node0.leftChild!.regionId = 'roi-a';
    node0.rightChild!.regionId = 'roi-b';
    // Face 1 is macro-painted by roi-c
    tree.paintMacroFace(1, 'roi-c');

    const regions: PaintRegion[] = [
      makeRegion('roi-a', 1, []), // empty macro faceIds — must still be discovered via inverted treeFacesByRegion map!
      makeRegion('roi-b', 2, []),
      makeRegion('roi-c', 3, [1]),
    ];

    const res1 = extractWorldRoiGeometry({ mesh, regions, overlayTreeManager: tree });
    const res2 = extractWorldRoiGeometry({ mesh, regions, overlayTreeManager: tree });

    assert.strictEqual(res1.fullMeshTopology, res2.fullMeshTopology, 'extractWorldRoiGeometry must reuse cached fullMeshTopology');
    assert.equal(res1.regionFaceIndices.get('roi-a')?.length, 1);
    assert.equal(res1.regionFaceIndices.get('roi-b')?.length, 1);
    assert.equal(res1.regionFaceIndices.get('roi-c')?.length, 1);

    // Moving mesh invalidates cached topology
    mesh.position.set(0, 0, 9);
    const res3 = extractWorldRoiGeometry({ mesh, regions, overlayTreeManager: tree });
    assert.notStrictEqual(res3.fullMeshTopology, res1.fullMeshTopology);
    assert.ok(Math.abs(res3.fullMeshTopology.worldTriangles[0].v0.z - 9) < 1e-4);

    res1.worldGeometry.dispose();
    res2.worldGeometry.dispose();
    res3.worldGeometry.dispose();
    geom.dispose();
  });
});
