import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import {
  captureGeometryTopologyStamp,
  getTriangleCount,
  getTriangleVertexIndices,
  matchesGeometryTopologyStamp,
  type GeometryTopologyStamp,
} from '../core/geometryUtils';
import type { EdgeAdjacencyLookup } from '../core/types';
import { cancelMacroNormalsForAdjacency } from './macroNormalsHook';

export {
  getOrComputeMacroNormals,
  getOrScheduleMacroNormals,
  runMacroNormalPassCSR,
  startTimeSlicedMacroNormals,
  useMacroNormals,
} from './macroNormalsHook';

export interface ClientAdjacencyMap extends EdgeAdjacencyLookup {
  faceCount: number;
  faceToFaces: number[][];
  /** Flat CSR row offsets (length `faceCount + 1`). Neighbors of face `f` span `[neighborOffsets[f], neighborOffsets[f + 1])`. */
  neighborOffsets: Int32Array;
  /** Flat CSR neighbor face indices matching `faceToFaces` without per-face JS array indirection. */
  neighborData: Int32Array;
  /** Length `3 * faceCount`. `[f * 3 + e]` = neighbor face across edge `e` (0: V0-V1, 1: V1-V2, 2: V2-V0), or -1 if boundary. */
  faceEdgeNeighbors: Int32Array;
  /** Length `3 * faceCount`. `[f * 3 + e]` = matching edge index (0, 1, 2) on neighbor face, or -1 if boundary. */
  faceNeighborEdges: Int8Array;
  /** Length `3 * faceCount`. `[f * 3 + e]` = 1 if neighbor traverses shared edge in opposite direction, 0 otherwise. */
  faceEdgeReversed: Uint8Array;
  faceNormals: THREE.Vector3[];
  faceCentroids: THREE.Vector3[];
  flatNormals: Float32Array;
  flatCentroids: Float32Array;
  flatAreas: Float32Array;
  flatZMin: Float32Array;
  flatZMax: Float32Array;
  /** Lazy cache keyed by `${iterations}:${lambda}` storing smoothed unit normals (`faceCount * 3`). */
  macroNormalsCache?: Map<string, Float32Array>;
}

export type SupportPainterBufferGeometry = THREE.BufferGeometry & {
  boundsTree?: MeshBVH;
  computeBoundsTree?: () => void;
};

const WELD_QUANT_PER_MM = 1000; // 1-micron spatial welding resolution
const adjacencyCache = new WeakMap<
  THREE.BufferGeometry,
  { stamp: GeometryTopologyStamp; map: ClientAdjacencyMap }
>();

function nextPowerOfTwo(n: number): number {
  let p = 16;
  while (p < n) p <<= 1;
  return p;
}

function createVector3ArrayProxy(flatArray: Float32Array, length: number): THREE.Vector3[] {
  const cache: (THREE.Vector3 | undefined)[] = new Array(length);
  return new Proxy([] as THREE.Vector3[], {
    get(target, prop, receiver) {
      if (prop === 'length') return length;
      if (typeof prop === 'string') {
        const idx = Number(prop);
        if (Number.isInteger(idx) && idx >= 0 && idx < length) {
          let v = cache[idx];
          if (!v) {
            const base = idx * 3;
            v = new THREE.Vector3(flatArray[base], flatArray[base + 1], flatArray[base + 2]);
            cache[idx] = v;
          }
          return v;
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function weldVertices1Micron(posAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): {
  weldedIds: Int32Array;
  uniqueCount: number;
} {
  const vertCount = posAttr.count;
  const weldedIds = new Int32Array(vertCount);
  if (vertCount === 0) return { weldedIds, uniqueCount: 0 };

  const capacity = nextPowerOfTwo(vertCount * 2);
  const mask = capacity - 1;
  const keysX = new Int32Array(capacity);
  const keysY = new Int32Array(capacity);
  const keysZ = new Int32Array(capacity);
  const slotToId = new Int32Array(capacity).fill(-1);
  let uniqueCount = 0;

  for (let i = 0; i < vertCount; i++) {
    const qx = Math.round(posAttr.getX(i) * WELD_QUANT_PER_MM) | 0;
    const qy = Math.round(posAttr.getY(i) * WELD_QUANT_PER_MM) | 0;
    const qz = Math.round(posAttr.getZ(i) * WELD_QUANT_PER_MM) | 0;
    let slot = (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663) ^ Math.imul(qz, 83492791)) & mask;
    while (true) {
      const existingId = slotToId[slot];
      if (existingId === -1) {
        keysX[slot] = qx; keysY[slot] = qy; keysZ[slot] = qz;
        slotToId[slot] = uniqueCount;
        weldedIds[i] = uniqueCount++;
        break;
      }
      if (keysX[slot] === qx && keysY[slot] === qy && keysZ[slot] === qz) {
        weldedIds[i] = existingId;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  return { weldedIds, uniqueCount };
}

function appendUniqueNeighbor(faceToFaces: number[][], faceA: number, faceB: number): void {
  const listA = faceToFaces[faceA];
  if (!listA.includes(faceB)) listA.push(faceB);
}

/**
 * Builds a client-side half-edge triangle adjacency graph, flat CSR neighbor arrays,
 * and flat geometric cache from an indexed or non-indexed `THREE.BufferGeometry` using 1-micron welding.
 */
export function buildClientAdjacencyMap(geometry: THREE.BufferGeometry): ClientAdjacencyMap {
  const posAttr = geometry.getAttribute('position') as
    | THREE.BufferAttribute
    | THREE.InterleavedBufferAttribute
    | undefined;
  const faceCount = posAttr ? getTriangleCount(geometry) : 0;

  if (!posAttr || faceCount === 0) {
    return {
      faceCount: 0,
      faceToFaces: [],
      neighborOffsets: new Int32Array(1),
      neighborData: new Int32Array(0),
      faceEdgeNeighbors: new Int32Array(0),
      faceNeighborEdges: new Int8Array(0),
      faceEdgeReversed: new Uint8Array(0),
      faceNormals: [],
      faceCentroids: [],
      flatNormals: new Float32Array(0),
      flatCentroids: new Float32Array(0),
      flatAreas: new Float32Array(0),
      flatZMin: new Float32Array(0),
      flatZMax: new Float32Array(0),
    };
  }

  const { weldedIds, uniqueCount } = weldVertices1Micron(posAttr);
  const edgeStride = uniqueCount + 1;
  const faceToFaces: number[][] = Array.from({ length: faceCount }, () => []);
  const faceEdgeNeighbors = new Int32Array(faceCount * 3).fill(-1);
  const faceNeighborEdges = new Int8Array(faceCount * 3).fill(-1);
  const faceEdgeReversed = new Uint8Array(faceCount * 3);
  const flatNormals = new Float32Array(faceCount * 3);
  const flatCentroids = new Float32Array(faceCount * 3);
  const flatAreas = new Float32Array(faceCount);
  const flatZMin = new Float32Array(faceCount);
  const flatZMax = new Float32Array(faceCount);

  const edgeMap = new Map<number, number>();
  const overflowEdgeFaces = new Map<number, number[]>();
  const vertCount = posAttr.count;

  for (let f = 0; f < faceCount; f++) {
    const [i0, i1, i2] = getTriangleVertexIndices(geometry, f);
    if (i0 < 0 || i0 >= vertCount || i1 < 0 || i1 >= vertCount || i2 < 0 || i2 >= vertCount) continue;

    const ax = posAttr.getX(i0), ay = posAttr.getY(i0), az = posAttr.getZ(i0);
    const bx = posAttr.getX(i1), by = posAttr.getY(i1), bz = posAttr.getZ(i1);
    const cx = posAttr.getX(i2), cy = posAttr.getY(i2), cz = posAttr.getZ(i2);

    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const crossLen = Math.hypot(nx, ny, nz);
    flatAreas[f] = 0.5 * crossLen;

    if (crossLen > 1e-12) {
      const invLen = 1 / crossLen;
      nx *= invLen; ny *= invLen; nz *= invLen;
    } else {
      nx = 0; ny = 0; nz = 0;
    }

    const nBase = f * 3;
    flatNormals[nBase] = nx; flatNormals[nBase + 1] = ny; flatNormals[nBase + 2] = nz;
    flatCentroids[nBase] = (ax + bx + cx) / 3;
    flatCentroids[nBase + 1] = (ay + by + cy) / 3;
    flatCentroids[nBase + 2] = (az + bz + cz) / 3;
    flatZMin[f] = Math.min(az, bz, cz);
    flatZMax[f] = Math.max(az, bz, cz);

    const w0 = weldedIds[i0], w1 = weldedIds[i1], w2 = weldedIds[i2];
    const edgeVerts: [number, number][] = [[w0, w1], [w1, w2], [w2, w0]];

    for (let e = 0; e < 3; e++) {
      const u = edgeVerts[e][0], v = edgeVerts[e][1];
      if (u === v) continue;
      const isForward = u < v ? 1 : 0;
      const edgeKey = (isForward ? u : v) * edgeStride + (isForward ? v : u);
      const existing = edgeMap.get(edgeKey);
      if (existing === undefined) {
        edgeMap.set(edgeKey, f * 6 + e * 2 + isForward);
      } else {
        const otherForward = existing % 2;
        const otherHalf = (existing - otherForward) / 2;
        const otherEdge = otherHalf % 3;
        const otherFace = (otherHalf - otherEdge) / 3;
        if (otherFace !== f) {
          const reversed = isForward !== otherForward ? 1 : 0;
          const idxA = f * 3 + e, idxB = otherFace * 3 + otherEdge;
          const prevPairedFace = faceEdgeNeighbors[idxB];
          if (faceEdgeNeighbors[idxA] === -1) {
            faceEdgeNeighbors[idxA] = otherFace;
            faceNeighborEdges[idxA] = otherEdge;
            faceEdgeReversed[idxA] = reversed;
          }
          if (prevPairedFace === -1) {
            faceEdgeNeighbors[idxB] = f;
            faceNeighborEdges[idxB] = e;
            faceEdgeReversed[idxB] = reversed;
          }
          appendUniqueNeighbor(faceToFaces, f, otherFace);
          appendUniqueNeighbor(faceToFaces, otherFace, f);
          if (prevPairedFace !== -1) {
            let extra = overflowEdgeFaces.get(edgeKey);
            if (!extra) {
              extra = [prevPairedFace];
              overflowEdgeFaces.set(edgeKey, extra);
            }
            for (let k = 0; k < extra.length; k++) {
              const prevFace = extra[k];
              if (prevFace !== f) {
                appendUniqueNeighbor(faceToFaces, f, prevFace);
                appendUniqueNeighbor(faceToFaces, prevFace, f);
              }
            }
            if (!extra.includes(f)) extra.push(f);
          }
        }
      }
    }
  }

  const neighborOffsets = new Int32Array(faceCount + 1);
  let totalNeighbors = 0;
  for (let f = 0; f < faceCount; f++) {
    neighborOffsets[f] = totalNeighbors;
    totalNeighbors += faceToFaces[f].length;
  }
  neighborOffsets[faceCount] = totalNeighbors;
  const neighborData = new Int32Array(totalNeighbors);
  for (let f = 0; f < faceCount; f++) {
    const list = faceToFaces[f];
    let o = neighborOffsets[f];
    for (let j = 0; j < list.length; j++) neighborData[o++] = list[j];
  }

  return {
    faceCount,
    faceToFaces,
    neighborOffsets,
    neighborData,
    faceEdgeNeighbors,
    faceNeighborEdges,
    faceEdgeReversed,
    faceNormals: createVector3ArrayProxy(flatNormals, faceCount),
    faceCentroids: createVector3ArrayProxy(flatCentroids, faceCount),
    flatNormals,
    flatCentroids,
    flatAreas,
    flatZMin,
    flatZMax,
  };
}

/** Returns the WeakMap-cached `ClientAdjacencyMap` for `geometry`, rebuilding on topology/BVH stamp changes. */
export function getOrBuildAdjacencyMap(geometry: THREE.BufferGeometry): ClientAdjacencyMap {
  const cached = adjacencyCache.get(geometry);
  if (cached && matchesGeometryTopologyStamp(cached.stamp, geometry)) {
    return cached.map;
  }
  if (cached) {
    cancelMacroNormalsForAdjacency(cached.map);
  }
  const map = buildClientAdjacencyMap(geometry);
  adjacencyCache.set(geometry, { stamp: captureGeometryTopologyStamp(geometry), map });
  return map;
}

/** Eagerly ensures both `MeshBVH` `boundsTree` and the WeakMap-cached `ClientAdjacencyMap` exist. */
export function warmSupportPainterGeometry(geometry: THREE.BufferGeometry): ClientAdjacencyMap | null {
  if (!geometry) return null;
  const geom = geometry as SupportPainterBufferGeometry;
  if (!geom.boundsTree) {
    if (typeof geom.computeBoundsTree === 'function') geom.computeBoundsTree();
    else geom.boundsTree = new MeshBVH(geometry);
  }
  return getOrBuildAdjacencyMap(geometry);
}
