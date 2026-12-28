import assert from 'node:assert/strict';
import * as THREE from 'three';
import { decodeDfim, encodeDfim, type IndexedMeshArrays } from '@/utils/dfim';
import { extractTriangleRange, geometryFromIndexedMesh, indexedMeshFromGeometry } from '@/utils/indexedGeometry';
import {
  IndexedSliceMeshBuilder,
  threeGeometrySink,
  type IndexedSliceMeshRange,
  type SupportPrimitiveSink,
} from '../../rasterLayerZipExport';

type InvokeOptions = { headers?: Record<string, string> };

type SliceAssemblyJson = {
  plateOffsetMm: [number, number];
  parts: Array<{ meshId: string; center: [number, number, number] | null; matrix: number[] | null; ranges: IndexedSliceMeshRange[] }>;
  supportPrimitivesId: string | null;
  raftMeshId: string | null;
};

/** What the slice read: the mesh it assembled, as the app's own builder assembles it. */
export type FakeSliceInput = {
  bytes: Uint8Array;
  modelTriangleCount: number;
  jobJson: string;
  cancelToken: string;
  assembly: SliceAssemblyJson;
};

/**
 * Replays DFSP records (`src/features/slicing/dfsp.ts`) into `sink`, so a test sees the
 * supports three.js would build from them.
 */
function replayDfsp(bytes: Uint8Array, sink: SupportPrimitiveSink): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at: number) => view.getUint32(at, true);
  const f64 = (at: number) => view.getFloat64(at, true);
  const point = (at: number) => new THREE.Vector3(f64(at), f64(at + 8), f64(at + 16));
  let at = 16;
  for (let table = 0; table < u32(8); table += 1) at += 8 + 16 * (u32(at + 4) + 1);
  for (let record = 0; record < u32(12); record += 1) {
    switch (u32(at)) {
      case 1:
        sink.frustum(point(at + 8), point(at + 32), f64(at + 56), f64(at + 64), u32(at + 72));
        at += 80;
        break;
      case 2:
        sink.sphere(point(at + 8), f64(at + 32), u32(at + 40), u32(at + 44));
        at += 48;
        break;
      case 3:
        sink.disk(point(at + 8), point(at + 32), f64(at + 56), f64(at + 64), f64(at + 72), u32(at + 80), u32(at + 84), u32(at + 88));
        at += 96;
        break;
      default:
        throw new Error(`dfsp/unknown-record: ${u32(at)}`);
    }
  }
}

/**
 * A stand-in for the native mesh store, as the slice sees it: model meshes are resident puts,
 * leased for the run; the support primitives go in as a buffer put and the raft as a mesh put.
 * The slice assembly is built with `IndexedSliceMeshBuilder`, the supports replayed through
 * `threeGeometrySink`. `answer` handles the store's commands and returns `NOT_A_STORE_COMMAND`
 * for anything else, so a test's own `invoke` can fall through to it.
 */
export const NOT_A_STORE_COMMAND = Symbol('not a mesh store command');

export function fakeSliceMeshStore() {
  const entries = new Map<string, Uint8Array>();
  const buffers = new Set<string>();
  const leases = new Map<string, string[]>();
  const calls: string[] = [];
  let nextId = 1;
  let peakBytes = 0;

  const storedBytes = () => [...entries.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const store = (bytes: Uint8Array, buffer = false): string => {
    const id = `m${nextId++}`;
    entries.set(id, bytes);
    if (buffer) buffers.add(id);
    peakBytes = Math.max(peakBytes, storedBytes());
    return id;
  };
  const mesh = (id: string): IndexedMeshArrays => {
    const bytes = entries.get(id);
    if (!bytes || buffers.has(id)) throw `mesh-store/unknown: no mesh '${id}'`;
    return decodeDfim(bytes);
  };
  const drop = (ids: string[]) => ids.filter((id) => {
    buffers.delete(id);
    return entries.delete(id);
  }).length;

  const assemble = (assemblyJson: string) => {
    const assembly = JSON.parse(assemblyJson) as SliceAssemblyJson;
    const named = [
      ...assembly.parts.map((part) => part.meshId),
      ...(assembly.supportPrimitivesId ? [assembly.supportPrimitivesId] : []),
      ...(assembly.raftMeshId ? [assembly.raftMeshId] : []),
    ];
    const missing = named.filter((id) => !entries.has(id));
    if (missing.length > 0) throw `mesh-store/missing: ${missing.join(',')}`;
    const builder = new IndexedSliceMeshBuilder({ dxMm: assembly.plateOffsetMm[0], dyMm: assembly.plateOffsetMm[1] });
    for (const part of assembly.parts) {
      builder.addGeometry(
        geometryFromIndexedMesh(mesh(part.meshId)),
        part.matrix ? new THREE.Matrix4().fromArray(part.matrix) : null,
        part.center ? new THREE.Vector3(...part.center) : null,
        part.ranges,
      );
    }
    if (assembly.supportPrimitivesId) replayDfsp(entries.get(assembly.supportPrimitivesId)!, threeGeometrySink(builder));
    if (assembly.raftMeshId) {
      const raft = mesh(assembly.raftMeshId);
      builder.addGeometry(geometryFromIndexedMesh(raft), null, null, [
        { start: 0, end: raft.index.length / 3, section: 'support', tank: 0 },
      ]);
    }
    return { assembly, builder };
  };

  const answer = (command: string, args?: unknown, options?: InvokeOptions): unknown => {
    const named = (args ?? {}) as Record<string, unknown>;
    switch (command) {
      case 'mesh_store_open_client':
        calls.push(command);
        return 0;
      case 'mesh_store_put': {
        calls.push(command);
        assert.ok(args instanceof Uint8Array, 'a put sends its bytes as a raw body');
        assert.ok(options?.headers?.['x-mesh-client-id'], 'a put names its client');
        return store(args.slice(), options?.headers?.['x-mesh-kind'] === 'buffer');
      }
      case 'mesh_store_read': {
        calls.push(command);
        const id = String(named.meshId);
        const bytes = entries.get(id);
        if (!bytes) throw `mesh-store/unknown: no mesh '${id}'`;
        if (named.release) drop([id]);
        return bytes.slice().buffer;
      }
      case 'mesh_store_drop':
        calls.push(command);
        return drop(named.meshIds as string[]);
      case 'mesh_store_lease': {
        calls.push(command);
        const ids = named.meshIds as string[];
        const leaseId = String(named.leaseId);
        leases.set(leaseId, [...(leases.get(leaseId) ?? []), ...ids.filter((id) => entries.has(id))]);
        return { missing: ids.filter((id) => !entries.has(id)) };
      }
      case 'mesh_store_release_lease':
        calls.push(command);
        leases.delete(String(named.leaseId));
        return null;
      case 'mesh_store_bbox': {
        calls.push(command);
        const box = new THREE.Box3().setFromArray(mesh(String(named.meshId)).positions);
        return { min: box.min.toArray(), max: box.max.toArray() };
      }
      case 'mesh_store_extract_ranges': {
        calls.push(command);
        const geometry = geometryFromIndexedMesh(mesh(String(named.meshId)));
        const meshIds = (named.ranges as Array<[number, number]>).map(([start, end]) => (
          store(encodeDfim(indexedMeshFromGeometry(extractTriangleRange(geometry, start, end))))
        ));
        return { meshIds };
      }
      case 'mesh_slice_assembly_max_z': {
        calls.push(command);
        const { maxZ } = assemble(String(named.assemblyJson)).builder;
        return Number.isFinite(maxZ) ? maxZ : null;
      }
      case 'mesh_store_stats':
        calls.push(command);
        return {
          entries: entries.size,
          bytes: storedBytes(),
          peakBytes,
          budgetBytes: 2 * 1024 * 1024 * 1024,
          evictions: 0,
          expiredReads: 0,
          packedBytes: 0,
          spilledBytes: 0,
          packs: 0,
          spills: 0,
        };
      default:
        return NOT_A_STORE_COMMAND;
    }
  };

  /**
   * What `slice_solid_native_to_temp_path` does with its arguments: assemble the slice from
   * the ids it names, and drop the support primitives and raft once read.
   */
  const takeSliceInput = (args: unknown): FakeSliceInput => {
    const named = (args ?? {}) as Record<string, unknown>;
    assert.equal(typeof named.jobJson, 'string');
    assert.equal(typeof named.cancelToken, 'string', 'every slice carries its own cancel token');
    const { assembly, builder } = assemble(String(named.assemblyJson));
    drop([assembly.supportPrimitivesId, assembly.raftMeshId].filter((id): id is string => id !== null));
    const sliceMesh = builder.finish();
    return {
      bytes: encodeDfim(sliceMesh.toArrays()),
      modelTriangleCount: sliceMesh.modelTriangleCount,
      jobJson: named.jobJson as string,
      cancelToken: named.cancelToken as string,
      assembly,
    };
  };

  return { entries, buffers, leases, calls, answer, takeSliceInput, store };
}
