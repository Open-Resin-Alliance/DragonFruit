import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
  classificationForPayload,
  evaluateNativeRepairQualityGate,
  loadMeshGeometry,
  processGeometry,
} from '../useStlGeometry';
import type { MeshHealthReport } from '@/utils/meshRepair';
import { putNativeIndexedMesh } from '@/utils/nativeMeshStore';
import { fakeMeshStoreCore } from '@/utils/__tests__/helpers/fakeMeshStoreCore';

function ensureProgressEventPolyfill() {
  if (typeof globalThis.ProgressEvent !== 'undefined') return;

  class ProgressEventPolyfill extends Event {
    lengthComputable: boolean;
    loaded: number;
    total: number;

    constructor(type: string, init: { lengthComputable?: boolean; loaded?: number; total?: number } = {}) {
      super(type);
      this.lengthComputable = Boolean(init.lengthComputable);
      this.loaded = Number(init.loaded ?? 0);
      this.total = Number(init.total ?? 0);
    }
  }

  (globalThis as typeof globalThis & { ProgressEvent: typeof ProgressEventPolyfill }).ProgressEvent = ProgressEventPolyfill;
}

function buildTriangleObjDataUrl(): string {
  const obj = [
    'v 0 0 0',
    'v 1 0 0',
    'v 0 1 0',
    'f 1 2 3',
  ].join('\n');

  return `data:text/plain;base64,${Buffer.from(obj, 'utf8').toString('base64')}`;
}

function buildTriangleGeometryWithVertexColors(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ], 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute([
    1, 0, 0,
    0, 1, 0,
    0, 0, 1,
  ], 3));
  geometry.setIndex([0, 1, 2]);
  return geometry;
}

function makeReport(overrides?: {
  preBoundaryEdges?: number;
  postBoundaryEdges?: number;
  preBoundaryLoops?: number;
  postBoundaryLoops?: number;
  preSelfIntersections?: number;
  postSelfIntersections?: number;
  preTriangles?: number;
  postTriangles?: number;
  preVertices?: number;
  postVertices?: number;
}): MeshHealthReport {
  const preTriangles = overrides?.preTriangles ?? 1000;
  const postTriangles = overrides?.postTriangles ?? 1000;
  const preVertices = overrides?.preVertices ?? 500;
  const postVertices = overrides?.postVertices ?? 500;

  return {
    version: 1,
    source_path: null,
    pre: {
      triangle_count: preTriangles,
      vertex_count: preVertices,
      non_manifold_edges: 40,
      non_manifold_vertices: 0,
      boundary_edges: overrides?.preBoundaryEdges ?? 0,
      boundary_loops: overrides?.preBoundaryLoops ?? 0,
      inconsistent_edges: 0,
      degenerate_triangles: 0,
      duplicate_triangles: 0,
      component_count: 1,
      self_intersections: overrides?.preSelfIntersections ?? 1000,
      signed_volume: 1,
      is_watertight: true,
      timings_ms: {
        topology_ms: 0,
        self_intersections_ms: 0,
        components_ms: 0,
        total_ms: 0,
      },
    },
    post: {
      triangle_count: postTriangles,
      vertex_count: postVertices,
      non_manifold_edges: 0,
      non_manifold_vertices: 0,
      boundary_edges: overrides?.postBoundaryEdges ?? 0,
      boundary_loops: overrides?.postBoundaryLoops ?? 0,
      inconsistent_edges: 0,
      degenerate_triangles: 0,
      duplicate_triangles: 0,
      component_count: 1,
      self_intersections: overrides?.postSelfIntersections ?? 0,
      signed_volume: 1,
      is_watertight: false,
      timings_ms: {
        topology_ms: 0,
        self_intersections_ms: 0,
        components_ms: 0,
        total_ms: 0,
      },
    },
    steps: [],
    likely_support_geometry: false,
    model_triangle_count: null,
    residual_issues: [],
    fully_repaired: false,
    rebuilt: false,
    cancelled: false,
    total_ms: 0,
  };
}

describe('loadMeshGeometry OBJ support', () => {
  it('loads OBJ geometry when file extension is .obj', async () => {
    ensureProgressEventPolyfill();

    const result = await loadMeshGeometry(buildTriangleObjDataUrl(), 'triangle.obj');
    const position = result.geometry.getAttribute('position');

    assert.ok(position, 'expected OBJ position attribute to exist');
    assert.equal(position.count, 3, 'expected one triangle (3 vertices)');
    assert.equal(result.bbox.min.y, 0, 'expected geometry to be normalized to build plate (minY=0)');
    assert.equal(result.bbox.max.y, 1, 'expected normalized geometry height to be preserved');
  });

  it('supports uppercase OBJ file extensions', async () => {
    ensureProgressEventPolyfill();

    const result = await loadMeshGeometry(buildTriangleObjDataUrl(), 'TRIANGLE.OBJ');
    const position = result.geometry.getAttribute('position');

    assert.ok(position, 'expected OBJ position attribute to exist for uppercase extension');
    assert.equal(position.count, 3, 'expected one triangle (3 vertices) for uppercase extension');
  });
});

describe('processGeometry color normalization', () => {
  it('strips embedded vertex color attributes from imported geometry', async () => {
    const source = buildTriangleGeometryWithVertexColors();
    assert.ok(source.getAttribute('color'), 'expected source geometry to include a color attribute');

    const result = await processGeometry(source);

    assert.equal(result.geometry.getAttribute('color'), undefined, 'expected processed geometry color attribute to be removed');
    assert.ok(source.getAttribute('color'), 'expected source geometry to remain unchanged');
  });

  it('falls back to in-place processing if geometry copy allocation fails', async () => {
    const source = buildTriangleGeometryWithVertexColors();
    const originalCopy = THREE.BufferGeometry.prototype.copy;
    let copyCallCount = 0;

    THREE.BufferGeometry.prototype.copy = function copyThatThrowsAllocationFailure(_source: THREE.BufferGeometry): THREE.BufferGeometry {
      void _source;
      copyCallCount += 1;
      throw new RangeError('Array buffer allocation failed');
    };

    try {
      const result = await processGeometry(source);

      assert.ok(copyCallCount > 0, 'expected copy to be attempted before fallback');
      assert.equal(result.geometry, source, 'expected in-place fallback to return original geometry instance');
      assert.equal(result.geometry.getAttribute('color'), undefined, 'expected fallback path to still strip vertex colors');
    } finally {
      THREE.BufferGeometry.prototype.copy = originalCopy;
    }
  });
});

describe('evaluateNativeRepairQualityGate', () => {
  it('rejects when large boundary is introduced on previously closed mesh with minimal self-intersection reduction', () => {
    const report = makeReport({
      preBoundaryEdges: 0,
      postBoundaryEdges: 178,
      preBoundaryLoops: 0,
      postBoundaryLoops: 1,
      preSelfIntersections: 7501,
      postSelfIntersections: 7460,
    });

    const decision = evaluateNativeRepairQualityGate(report);
    assert.equal(decision.reject, true);
    assert.match(decision.reason ?? '', /introduced large boundary/i);
  });

  it('accepts boundary increase when self-intersection reduction is substantial', () => {
    const report = makeReport({
      preBoundaryEdges: 0,
      postBoundaryEdges: 120,
      preBoundaryLoops: 0,
      postBoundaryLoops: 1,
      preSelfIntersections: 1000,
      postSelfIntersections: 300,
    });

    const decision = evaluateNativeRepairQualityGate(report);
    assert.equal(decision.reject, false);
  });

  it('rejects explosive boundary growth with weak self-intersection relief', () => {
    const report = makeReport({
      preBoundaryEdges: 40,
      postBoundaryEdges: 600,
      preBoundaryLoops: 1,
      postBoundaryLoops: 6,
      preSelfIntersections: 2000,
      postSelfIntersections: 1800,
    });

    const decision = evaluateNativeRepairQualityGate(report);
    assert.equal(decision.reject, true);
    assert.match(decision.reason ?? '', /boundary edges increased too aggressively/i);
  });
});

describe('processGeometry classification bypass', () => {
  it('skips native processing entirely when skipClassification is true', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
    geom.setIndex([0, 1, 2]);
    let classifyCalled = false;
    let repairCalled = false;
    await processGeometry(geom, {
      skipClassification: true,
      _core: fakeMeshStoreCore().core,
      _classifyResident: async () => { classifyCalled = true; return null; },
      _repairResident: async () => { repairCalled = true; return null; }
    });
    assert.equal(classifyCalled, false, 'should not run classification');
    assert.equal(repairCalled, false, 'should not run repair');
  });

  it('calls only classification when skipClassification is false and nativeProcessingMode is classify-only', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
    geom.setIndex([0, 1, 2]);
    let classifyCalled = false;
    let repairCalled = false;
    await processGeometry(geom, {
      skipClassification: false,
      nativeProcessingMode: 'classify-only',
      _core: fakeMeshStoreCore().core,
      _classifyResident: async () => { classifyCalled = true; return null; },
      _repairResident: async () => { repairCalled = true; return null; }
    });
    assert.equal(classifyCalled, true, 'should run classification');
    assert.equal(repairCalled, false, 'should not run repair');
  });

  it('runs classification when nativeProcessingMode is none but skipClassification is not true', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
    geom.setIndex([0, 1, 2]);
    let classifyCalled = false;
    let repairCalled = false;
    await processGeometry(geom, {
      nativeProcessingMode: 'none',
      _core: fakeMeshStoreCore().core,
      _classifyResident: async () => { classifyCalled = true; return null; },
      _repairResident: async () => { repairCalled = true; return null; }
    });
    assert.equal(classifyCalled, true, 'should run classification');
    assert.equal(repairCalled, false, 'should not run repair');
  });

  /**
   * A VOXL entry's baked classification is the answer the native pass would
   * produce for these exact triangles, so re-running the classifier can only
   * reproduce it — at the cost of a native pass over the whole mesh. These two
   * tests pin that the split is restored instead.
   */
  it('uses a baked classification instead of running the native classifier', async () => {
    // Four triangles laid out model-first: the baked boundary puts the first
    // three in the model section and the last one in the support section.
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([
      0,0,0, 1,0,0, 0,1,0,
      0,0,1, 1,0,1, 0,1,1,
      0,0,2, 1,0,2, 0,1,2,
      0,0,3, 1,0,3, 0,1,3,
    ], 3));
    geom.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    let classifyCalled = false;
    let repairCalled = false;

    const result = await processGeometry(geom, {
      bakedClassification: { ...makeReport(), model_triangle_count: 3 },
      _core: fakeMeshStoreCore().core,
      _classifyResident: async () => { classifyCalled = true; return null; },
      _repairResident: async () => { repairCalled = true; return null; },
    });

    assert.equal(classifyCalled, false, 'baked classification must not be recomputed');
    assert.equal(repairCalled, false, 'should not run repair');
    assert.equal(result.meshDefects?.nativeRepairReport?.model_triangle_count, 3);
    assert.equal(
      result.meshDefects?.modelSectionGeometry?.getAttribute('position').count,
      9,
      'model section must hold the first 3 triangles',
    );
    assert.equal(
      result.meshDefects?.supportSectionGeometry?.getAttribute('position').count,
      3,
      'support section must hold the trailing triangle',
    );
  });

  it('honours a baked classification that found no split', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
    geom.setIndex([0, 1, 2]);
    let classifyCalled = false;

    const result = await processGeometry(geom, {
      // null (not undefined): classified, and there is no boundary to split at.
      bakedClassification: { ...makeReport(), model_triangle_count: null },
      _core: fakeMeshStoreCore().core,
      _classifyResident: async () => { classifyCalled = true; return null; },
    });

    assert.equal(classifyCalled, false, 'a no-split classification is still an answer');
    assert.ok(result.meshDefects?.nativeRepairReport);
    assert.equal(result.meshDefects?.supportSectionGeometry, undefined);
    assert.equal(result.meshDefects?.modelSectionGeometry, undefined);
  });
});

describe('processGeometry parts flow', () => {
  /**
   * A plate imports as one model with many components, and the whole-file repair returns one verdict
   * for all of them. When the caller asks for the parts flow, the import has to go through the
   * part-by-part runner — not the whole-file one — and the joined result is what lands in the scene.
   */
  it('runs the part-by-part repair when the user asks for it', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([
      0,0,0, 1,0,0, 0,1,0,
      0,0,1, 1,0,1, 0,1,1,
    ], 3));
    geom.setIndex([0, 1, 2, 3, 4, 5]);

    let partsCalled = false;
    let confirmAsked = 0;
    const report = { ...makeReport(), fully_repaired: true, parts: [
      { index: 0, triangles_before: 2, triangles_after: 2, fully_repaired: true, residual_issues: [] },
      { index: 1, triangles_before: 2, triangles_after: 2, fully_repaired: false, residual_issues: ['inconsistent winding'] },
    ] };
    const { core } = fakeMeshStoreCore();

    const result = await processGeometry(geom, {
      sourcePath: 'C:/models/plate.stl',
      _core: core,
      _analyzeResident: async () => ({
        triangle_count: 2,
        vertex_count: 6,
        non_manifold_edges: 0,
        non_manifold_vertices: 0,
        boundary_edges: 0,
        boundary_loops: 0,
        inconsistent_edges: 12,
        degenerate_triangles: 0,
        duplicate_triangles: 0,
        component_count: 7,
        self_intersections: 0,
        signed_volume: 1,
        is_watertight: true,
        timings_ms: { topology_ms: 0, self_intersections_ms: 0, components_ms: 0, total_ms: 0 },
      }),
      onConfirmHeavyRepair: async () => {
        confirmAsked += 1;
        return 'repair_parts';
      },
      // `_repairResident` is deliberately not injected: injecting it is what switches the import
      // off the loader path, and the loader path is the one the parts runner needs (it reads the file).
      _repairPartsFromPath: async () => {
        partsCalled = true;
        return {
          report,
          meshId: await putNativeIndexedMesh(core, {
            positions: new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0,1, 1,0,1, 0,1,1]),
            index: new Uint32Array([0, 1, 2, 3, 4, 5]),
          }),
        };
      },
    });

    assert.equal(confirmAsked, 1, 'the user is asked before a heavy repair');
    assert.equal(partsCalled, true, 'the part-by-part runner is the one that runs');
    assert.equal(result.meshDefects?.nativeRepairReport?.parts?.length, 2);
  });

  it('falls back to the whole-file repair when the import has no source path', async () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
    geom.setIndex([0, 1, 2]);

    let partsCalled = false;
    let wholeCalled = false;
    await processGeometry(geom, {
      _core: fakeMeshStoreCore().core,
      _analyzeResident: async () => ({
        triangle_count: 1,
        vertex_count: 3,
        non_manifold_edges: 0,
        non_manifold_vertices: 0,
        boundary_edges: 0,
        boundary_loops: 0,
        inconsistent_edges: 3,
        degenerate_triangles: 0,
        duplicate_triangles: 0,
        component_count: 4,
        self_intersections: 0,
        signed_volume: 1,
        is_watertight: true,
        timings_ms: { topology_ms: 0, self_intersections_ms: 0, components_ms: 0, total_ms: 0 },
      }),
      onConfirmHeavyRepair: async () => 'repair_parts',
      _repairResident: async () => {
        wholeCalled = true;
        return null;
      },
      _repairPartsFromPath: async () => {
        partsCalled = true;
        return null;
      },
    });

    assert.equal(partsCalled, false, 'no source path, so the parts runner cannot read the file');
    assert.equal(wholeCalled, true, 'the staged whole-file repair runs instead');
  });
});

describe('classificationForPayload', () => {
  it('uses the stored report when it still describes the payload', () => {
    const stored = makeReport({ preTriangles: 725694, postTriangles: 725694 });
    const chosen = classificationForPayload(undefined, stored, 725694);
    assert.equal(chosen, stored, 'a report for these triangles is the answer');
  });

  it('prefers the loader report when the loader classified', () => {
    const loader = makeReport({ postTriangles: 10 });
    const stored = makeReport({ postTriangles: 10 });
    assert.equal(classificationForPayload(loader, stored, 10), loader);
  });

  it('drops a stored report that describes a different mesh', () => {
    // A file written under another refinement rule: a section boundary is a
    // triangle index, so its report is about triangles this mesh does not have.
    const stored = makeReport({ preTriangles: 500, postTriangles: 500 });
    assert.equal(classificationForPayload(undefined, stored, 725694), undefined);
  });

  it('honours a repaired report, whose pre count is the mesh that was sent in', () => {
    // A repair changes the topology, so `post` — the mesh the pass ended with —
    // is the one the boundary addresses. Checking `pre` dropped every repaired
    // model's split and reclassified it, which reorders the soup.
    const stored = { ...makeReport({ preTriangles: 900, postTriangles: 10 }), model_triangle_count: 4 };
    assert.equal(classificationForPayload(undefined, stored, 10), stored);
  });

  it('keeps a stored split, which the payload is already ordered by', () => {
    // The writer stamps a report only when the predicate holds for the exact
    // payload stored, and the classifier reorders as it reports, so the boundary
    // addresses this mesh's own triangle order.
    const stored = { ...makeReport({ postTriangles: 10 }), model_triangle_count: 4 };
    assert.equal(classificationForPayload(undefined, stored, 10), stored);
  });

  it('has no report to offer when neither side has one', () => {
    assert.equal(classificationForPayload(undefined, undefined, 10), undefined);
  });
});
