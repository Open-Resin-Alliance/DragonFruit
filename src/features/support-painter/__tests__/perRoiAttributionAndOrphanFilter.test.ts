import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { clearHistory } from '@/history/historyStore';
import { getSnapshot, resetStore } from '@/supports/state';
import { MODEL_ID_COLLECTION_KEYS } from '@/supports/supportTypeRegistry';
import { getOrBuildAdjacencyMap } from '../brushes/meshAdjacency';
import { buildSupportsFromPainter, previewSupportsFromPainter } from '../builder/painterSupportBuilder';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import { hasPaintedLeaf } from '../core/overlayTreeUtils';
import {
  createDefaultSlotConfigs, DEFAULT_COLOR_SLOTS, type OverlayTreeNode, type PaintRegion,
} from '../core/types';
import { executePipeline, extractWorldRoiGeometry, mergePartialPipelineResult } from '../engine';
import { useSupportPainterStore } from '../state/store';
import {
  isDegenerateMicroComponent, makeTransientStrokeId, reconcilePaintTopology,
} from '../state/topologyReconciler';

function createCustomPatchMesh(
  patches: ReadonlyArray<{ x: number; y: number; z?: number; w: number; h: number; nx?: number; ny?: number; flipNormal?: boolean }>,
): { mesh: THREE.Mesh; patchFaces: number[][] } {
  const positions: number[] = [];
  const indices: number[] = [];
  const patchFaces: number[][] = [];
  for (const p of patches) {
    const nx = p.nx ?? 1, ny = p.ny ?? 1, z = p.z ?? 0;
    const base = positions.length / 3;
    const faces: number[] = [];
    for (let r = 0; r <= ny; r++) {
      for (let c = 0; c <= nx; c++) positions.push(p.x + (c / nx) * p.w, p.y + (r / ny) * p.h, z);
    }
    for (let r = 0; r < ny; r++) {
      for (let c = 0; c < nx; c++) {
        const a = base + r * (nx + 1) + c, b = a + 1, d = base + (r + 1) * (nx + 1) + c, e = d + 1;
        faces.push(indices.length / 3);
        if (p.flipNormal) indices.push(a, d, b); else indices.push(a, b, d);
        faces.push(indices.length / 3);
        if (p.flipNormal) indices.push(b, d, e); else indices.push(b, e, d);
      }
    }
    patchFaces.push(faces);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return { mesh, patchFaces };
}

function makeRegion(id: string, modelId: string, faces: number[], areaMm2 = 64): PaintRegion {
  return {
    id, modelId, name: id, slotId: 1, visible: true, locked: false,
    faceIds: new Set(faces), subTriangleCount: faces.length, surfaceAreaMm2: areaMm2, createdAt: Date.now(),
  };
}

function countSupportsByRoi(modelId: string): Map<string, number> {
  const snap = getSnapshot();
  const counts = new Map<string, number>();
  for (const key of MODEL_ID_COLLECTION_KEYS) {
    if (key === 'roots' || key === 'braces' || key === 'kickstands') continue;
    const col = snap[key];
    if (!col) continue;
    for (const entity of Object.values(col)) {
      const tagged = entity as { roiId?: string; modelId?: string };
      if (!tagged.roiId || (tagged.modelId && tagged.modelId !== modelId)) continue;
      counts.set(tagged.roiId, (counts.get(tagged.roiId) ?? 0) + 1);
    }
  }
  return counts;
}

describe('V4.2-C2 Per-ROI attribution and degenerate micro-ROI pruning', () => {
  beforeEach(() => {
    clearHistory();
    resetStore();
    useSupportPainterStore.getState().resetAllPainterState();
  });

  afterEach(() => {
    clearHistory();
    resetStore();
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('1. attributes pipeline candidates and physical supports to each of 3 same-slot ROIs and preserves untouched ROIs on partial rebuild', () => {
    const modelId = 'model-three-rois';
    const { mesh, patchFaces } = createCustomPatchMesh([
      { x: -20, y: -4, z: 12, w: 8, h: 8, nx: 4, ny: 4, flipNormal: true },
      { x: -4, y: -4, z: 12, w: 8, h: 8, nx: 4, ny: 4, flipNormal: true },
      { x: 12, y: -4, z: 12, w: 8, h: 8, nx: 4, ny: 4, flipNormal: true },
    ]);
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId(modelId);
    const tree = store.getOrCreateOverlayTreeManager(modelId);

    const [r1, r2, r3] = [
      makeRegion('roi-plate-1', modelId, patchFaces[0]),
      makeRegion('roi-plate-2', modelId, patchFaces[1]),
      makeRegion('roi-plate-3', modelId, patchFaces[2]),
    ];
    for (const r of [r1, r2, r3]) {
      tree.paintMacroFacesBatch(r.faceIds, r.id);
      store.addRegion(r);
    }

    const extracted = extractWorldRoiGeometry({
      mesh, regions: [r1, r2, r3], overlayTreeManager: tree, getSlotForRegion: () => 1,
    });
    try {
      const pipeRes = executePipeline({
        worldGeometry: extracted.worldGeometry,
        slotConfigs: createDefaultSlotConfigs(),
        regionFaceIndices: extracted.regionFaceIndices,
        regions: [r1, r2, r3],
        fullMeshTopology: extracted.fullMeshTopology,
      });
      const byRoi = new Map<string, number>();
      const ids = new Set<string>();
      for (const c of pipeRes.acceptedCandidates) {
        assert.ok(!ids.has(c.id), `Candidate id must be unique: ${c.id}`);
        ids.add(c.id);
        if (c.regionId) byRoi.set(c.regionId, (byRoi.get(c.regionId) ?? 0) + 1);
      }
      assert.ok((byRoi.get(r1.id) ?? 0) > 0, 'R1 must receive accepted candidates');
      assert.ok((byRoi.get(r2.id) ?? 0) > 0, 'R2 must receive accepted candidates');
      assert.ok((byRoi.get(r3.id) ?? 0) > 0, 'R3 must receive accepted candidates');
    } finally {
      extracted.worldGeometry.dispose();
    }

    const fullPreview = previewSupportsFromPainter(modelId, mesh);
    assert.ok(fullPreview.acceptedCandidates.length >= 3, 'Full preview must stage candidates across all 3 ROIs');
    const beforePartial = useSupportPainterStore.getState().lastPipelineResult;
    assert.ok(beforePartial);
    const r1Before = beforePartial.acceptedCandidates.filter((c) => c.regionId === r1.id).length;
    const r3Before = beforePartial.acceptedCandidates.filter((c) => c.regionId === r3.id).length;
    assert.ok(r1Before > 0 && r3Before > 0, 'R1 and R3 must have staged preview candidates');

    previewSupportsFromPainter(modelId, mesh, { regionIds: [r2.id] });
    const afterPartialPreview = useSupportPainterStore.getState().lastPipelineResult;
    assert.ok(afterPartialPreview);
    assert.equal(afterPartialPreview.acceptedCandidates.filter((c) => c.regionId === r1.id).length, r1Before);
    assert.ok(afterPartialPreview.acceptedCandidates.filter((c) => c.regionId === r2.id).length > 0);
    assert.equal(afterPartialPreview.acceptedCandidates.filter((c) => c.regionId === r3.id).length, r3Before);

    // Partial build of R2 prunes R2 preview spheres while leaving R1 & R3 preview spheres intact
    const partialBuild = buildSupportsFromPainter(modelId, mesh, { regionIds: [r2.id], replaceExistingRoiSupports: true });
    assert.ok(partialBuild.placedCount > 0, 'Partial build must place physical supports on R2');
    const afterPartialBuild = useSupportPainterStore.getState().lastPipelineResult;
    assert.ok(afterPartialBuild, 'Unbuilt R1 & R3 preview candidates remain after partial R2 build');
    assert.equal(afterPartialBuild.acceptedCandidates.filter((c) => c.regionId === r1.id).length, r1Before);
    assert.equal(afterPartialBuild.acceptedCandidates.filter((c) => c.regionId === r2.id).length, 0);
    assert.equal(afterPartialBuild.acceptedCandidates.filter((c) => c.regionId === r3.id).length, r3Before);

    // Full build places physical supports across all 3 ROIs and clears staged preview to null
    const fullBuild = buildSupportsFromPainter(modelId, mesh, { replaceExistingRoiSupports: true });
    assert.ok(fullBuild.placedCount >= 3, 'Full build must place physical supports across all 3 ROIs');
    assert.equal(useSupportPainterStore.getState().lastPipelineResult, null, 'Full build clears lastPipelineResult to null');
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false);
    const supCounts = countSupportsByRoi(modelId);
    assert.ok((supCounts.get(r1.id) ?? 0) > 0, 'R1 must own physical supports');
    assert.ok((supCounts.get(r2.id) ?? 0) > 0, 'R2 must own physical supports');
    assert.ok((supCounts.get(r3.id) ?? 0) > 0, 'R3 must own physical supports');

    const merged = mergePartialPipelineResult(
      beforePartial,
      { acceptedCandidates: [], suppressedCandidates: [], blockedCandidates: [], stageMetrics: [], totalDurationMs: 1 },
      new Set([r2.id]),
      new Set([r1.id, r2.id]),
    );
    assert.equal(merged.acceptedCandidates.filter((c) => c.regionId === r1.id).length, r1Before);
    assert.equal(merged.acceptedCandidates.filter((c) => c.regionId === r2.id).length, 0);
    assert.equal(merged.acceptedCandidates.filter((c) => c.regionId === r3.id).length, 0);
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('2a. prunes 2 degenerate micro-fragments alongside a primary ROI and strips their leaves from OverlayTreeManager', () => {
    const { mesh, patchFaces } = createCustomPatchMesh([
      { x: 0, y: 0, w: 2, h: 2, nx: 3, ny: 2 },
      { x: 10, y: 0, w: 0.1, h: 0.1 },
      { x: 20, y: 0, w: 0.08, h: 0.1 },
    ]);
    const adj = getOrBuildAdjacencyMap(mesh.geometry);
    const tree = new OverlayTreeManager();
    const strokeId = makeTransientStrokeId(1);
    const [primaryFaces, microA, microBFaces] = patchFaces;
    const microBFace = microBFaces[0];

    tree.paintMacroFacesBatch([...primaryFaces, ...microA], strokeId);
    const subNode: OverlayTreeNode = { splitType: 1, splitEdge: 0, splitRatio: 0.5, children: [{ regionId: strokeId }, {}] };
    tree.applyFaceNodeBatch([{ faceId: microBFace, node: subNode }]);

    const res = reconcilePaintTopology({
      modelId: 'm-orphan', mesh, treeManager: tree, adjacencyMap: adj,
      touchedFaces: new Set([...primaryFaces, ...microA, microBFace]),
      strokeRegionId: strokeId, strokeSlotId: 1, mode: 'paint', brushShape: 'circle',
      newSeamLock: false, regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(res.nextRegions.length, 1, 'Only primary ROI must survive; 2 micro-fragments pruned');
    assert.equal(res.nextRegions[0].subTriangleCount, 12);
    for (const f of microA) assert.equal(tree.getFaceNode(f), undefined);
    assert.equal(hasPaintedLeaf(tree.getFaceNode(microBFace)), false);
    assert.equal(tree.getFaceNode(microBFace), undefined);
    assert.equal(isDegenerateMicroComponent({ subTriangleCount: 2, surfaceAreaMm2: 0.01 }), true);
    assert.equal(isDegenerateMicroComponent({ subTriangleCount: 12, surfaceAreaMm2: 4.0 }), false);
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('2b. Chalk Line crossing 3 separate features preserves ALL 3 feature ROIs and prunes ONLY 1 tiny grazing sliver', () => {
    const { mesh, patchFaces } = createCustomPatchMesh([
      { x: 0, y: 0, w: 1.0, h: 0.5 },
      { x: 5, y: 0, w: 1.0, h: 0.5 },
      { x: 10, y: 0, w: 1.0, h: 0.5 },
      { x: 15, y: 0, w: 0.08, h: 0.1 },
    ]);
    const adj = getOrBuildAdjacencyMap(mesh.geometry);
    const tree = new OverlayTreeManager();
    const strokeId = makeTransientStrokeId(4);
    const sliverFace = patchFaces[3][0];
    const allFaces = [...patchFaces[0], ...patchFaces[1], ...patchFaces[2], sliverFace];
    tree.paintMacroFacesBatch(allFaces, strokeId);

    const res = reconcilePaintTopology({
      modelId: 'm-chalk', mesh, treeManager: tree, adjacencyMap: adj,
      touchedFaces: new Set(allFaces), strokeRegionId: strokeId, strokeSlotId: 4,
      mode: 'paint', brushShape: 'chalkLine', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(res.nextRegions.length, 3, 'All 3 real Chalk Line feature ROIs must survive');
    assert.equal(tree.getFaceNode(sliverFace), undefined, 'Only the tiny grazing sliver must be stripped');
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('2c, 2d & 2e. preserves Facet click and sole tiny dab; purges single micro-crumb left by erase', () => {
    const { mesh, patchFaces } = createCustomPatchMesh([
      { x: 0, y: 0, w: 2, h: 2, nx: 2, ny: 2 },
      { x: 10, y: 0, w: 0.08, h: 0.1 },
    ]);
    const adj = getOrBuildAdjacencyMap(mesh.geometry);
    const tinyFace = patchFaces[1][0];

    // 2c: Intentional Facet single-triangle click is never pruned
    const treeFacet = new OverlayTreeManager();
    const facetStroke = makeTransientStrokeId(1);
    treeFacet.paintMacroFacesBatch([...patchFaces[0], tinyFace], facetStroke);
    const facetRes = reconcilePaintTopology({
      modelId: 'm-facet', mesh, treeManager: treeFacet, adjacencyMap: adj,
      touchedFaces: new Set([...patchFaces[0], tinyFace]), strokeRegionId: facetStroke,
      strokeSlotId: 1, mode: 'paint', brushShape: 'facet', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(facetRes.nextRegions.length, 2, 'Intentional Facet click must NEVER be pruned');
    assert.ok(treeFacet.getFaceNode(tinyFace));

    // 2d: Sole-component tiny 0.1mm dab is never pruned
    const treeDab = new OverlayTreeManager();
    const dabStroke = makeTransientStrokeId(1);
    treeDab.paintMacroFacesBatch([tinyFace], dabStroke);
    const dabRes = reconcilePaintTopology({
      modelId: 'm-dab', mesh, treeManager: treeDab, adjacencyMap: adj,
      touchedFaces: new Set([tinyFace]), strokeRegionId: dabStroke,
      strokeSlotId: 1, mode: 'paint', brushShape: 'circle', newSeamLock: false,
      regions: [], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(dabRes.nextRegions.length, 1, 'Sole-component tiny dab must NEVER be pruned');
    assert.ok(treeDab.getFaceNode(tinyFace));

    // 2e: Erase leaving only a tiny <0.005mm² crumb purges the victim ROI and strips its leaf
    const treeErase = new OverlayTreeManager();
    const existing = makeRegion('roi-erased', 'm-erase', [...patchFaces[0], tinyFace], 4.004);
    treeErase.paintMacroFacesBatch([tinyFace], existing.id);
    const eraseRes = reconcilePaintTopology({
      modelId: 'm-erase', mesh, treeManager: treeErase, adjacencyMap: adj,
      touchedFaces: new Set(patchFaces[0]), strokeRegionId: 'erase',
      strokeSlotId: 1, mode: 'erase', brushShape: 'circle', newSeamLock: false,
      regions: [existing], slots: DEFAULT_COLOR_SLOTS, lockedRegionIds: new Set(),
    });
    assert.equal(eraseRes.nextRegions.length, 0, 'Erase single micro-crumb must purge victim ROI');
    assert.equal(treeErase.getFaceNode(tinyFace), undefined, 'Purged erase crumb leaf must be stripped');
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });
});
