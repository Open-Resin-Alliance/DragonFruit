import assert from 'node:assert/strict';
import test from 'node:test';

import { parseVoxlAuto } from '../codec';
import { parseVoxlBinaryV2, serializeVoxlDocumentV2 } from '../codec-v2';
import type { MeshAnalysisJson, MeshHealthReport } from '@/utils/meshRepair';
import { meshLike, readVoxlChunkText, testInput, testModel } from './voxlTestSupport';

/**
 * VOXL V3.3 — baked mesh classification.
 *
 * V3.3 persists the classify-only report in the `MODL` entry. Readers classify
 * the payload they load and do not use it. These tests pin the container
 * contract: the writer emits it, the reader returns it whole, and a model that
 * has none stays byte-wise as it was.
 */

const analysis = (triangleCount: number, componentCount: number): MeshAnalysisJson => ({
  triangle_count: triangleCount,
  vertex_count: triangleCount * 3,
  non_manifold_edges: 0,
  non_manifold_vertices: 0,
  boundary_edges: 0,
  boundary_loops: 0,
  inconsistent_edges: 0,
  degenerate_triangles: 0,
  duplicate_triangles: 0,
  component_count: componentCount,
  self_intersections: 0,
  signed_volume: 1,
  is_watertight: true,
  timings_ms: { topology_ms: 1, self_intersections_ms: 0, components_ms: 0, total_ms: 1 },
});

/** A classify-only report: the shape `mesh_classify_staged` returns. */
function classification(modelTriangleCount: number | null): MeshHealthReport {
  return {
    version: 1,
    source_path: null,
    pre: analysis(4, 2),
    post: analysis(4, 2),
    steps: [{ name: 'classify_support_geometry_split', duration_ms: 0.4, changed: 0 }],
    likely_support_geometry: false,
    model_triangle_count: modelTriangleCount,
    model_is_manifold: true,
    model_manifold_status: null,
    residual_issues: [],
    fully_repaired: true,
    rebuilt: false,
    cancelled: false,
    total_ms: 3.5,
  };
}

test('VOXL V2 binary round-trip preserves the baked classification', async () => {
  const baked = classification(3);
  const input = testInput([testModel('m1', { classification: baked })]);
  const meshBytes = new Map<number, Uint8Array>([[0, meshLike(7)]]);

  const binary = await serializeVoxlDocumentV2(input, meshBytes);
  const parsed = await parseVoxlBinaryV2(binary);

  assert.deepEqual(parsed.document.models[0].classification, baked);
  assert.deepEqual((await parseVoxlAuto(binary)).document.models[0].classification, baked);
});

test('a classification with no split round-trips as such', async () => {
  const baked = classification(null);
  const input = testInput([testModel('m1', { classification: baked })]);
  const meshBytes = new Map<number, Uint8Array>([[0, meshLike(8)]]);

  const parsed = await parseVoxlBinaryV2(await serializeVoxlDocumentV2(input, meshBytes));

  // null means "the classifier found no model/support boundary" — a reader must
  // tell that apart from "never classified", which is `undefined`.
  assert.equal(parsed.document.models[0].classification?.model_triangle_count, null);
  assert.ok(parsed.document.models[0].classification);
});

test('a model without a classification writes no classification key', async () => {
  const input = testInput([testModel('m1')]);
  const meshBytes = new Map<number, Uint8Array>([[0, meshLike(9)]]);

  const binary = await serializeVoxlDocumentV2(input, meshBytes);

  assert.equal(readVoxlChunkText(binary, 'MODL').includes('"classification"'), false);
  assert.equal((await parseVoxlBinaryV2(binary)).document.models[0].classification, undefined);
});
