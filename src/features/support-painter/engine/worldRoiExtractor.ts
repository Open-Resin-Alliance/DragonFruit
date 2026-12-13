import * as THREE from 'three';
import { getWorldNormalMatrix } from '@/utils/coordinateTransform';
import {
  captureGeometryTopologyStamp,
  getTriangleCount,
  getTriangleVertexIndices,
  getTriangleVertices,
  matchesGeometryTopologyStamp,
  resolvePainterGeometry,
  type GeometryTopologyStamp,
} from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { EdgeAdjacencyLookup, PaintRegion } from '../core/types';
import { SpatialVertexWelder } from './spatialVertexWelder';

export { SpatialVertexWelder };

export interface WorldTriangleRecord {
  faceId: number;
  v0: THREE.Vector3;
  v1: THREE.Vector3;
  v2: THREE.Vector3;
  normal: THREE.Vector3;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface FullMeshVertexTopology {
  positions: Float32Array;
  normals: Float32Array;
  vertexCount: number;
  adjacency: number[][];
  worldTriangles: WorldTriangleRecord[];
  lookupWeldedVertex: (worldPos: THREE.Vector3, toleranceMm?: number) => number;
}

export interface WorldRoiExtractionInput {
  mesh: THREE.Mesh;
  regions: PaintRegion[];
  overlayTreeManager?: OverlayTreeManager;
  adjacencyMap?: EdgeAdjacencyLookup;
  getSlotForRegion?: (regionId?: string) => number | string | undefined;
  weldToleranceMm?: number;
}

export interface WorldRoiExtractionResult {
  worldGeometry: THREE.BufferGeometry;
  regionFaceIndices: Map<string, number[]>;
  fullMeshTopology: FullMeshVertexTopology;
}

/**
 * Builds welded world-space 1-ring vertex adjacency and world triangles for the entire mesh
 * so local-minima checks inspect neighbors outside painted ROI boundaries.
 */
export function buildFullMeshTopology(
  geometry: THREE.BufferGeometry,
  matrixWorld: THREE.Matrix4 = new THREE.Matrix4(),
  weldToleranceMm: number = 0.05,
): FullMeshVertexTopology {
  const welder = new SpatialVertexWelder(weldToleranceMm);
  const normalMatrix = getWorldNormalMatrix(matrixWorld);
  const triCount = getTriangleCount(geometry);
  const normAttr = geometry.getAttribute('normal');
  const adjSets: Array<Set<number>> = [];
  const worldTriangles: WorldTriangleRecord[] = [];

  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();

  const ensureAdj = (idx: number) => {
    while (adjSets.length <= idx) adjSets.push(new Set<number>());
  };

  for (let faceId = 0; faceId < triCount; faceId++) {
    if (!getTriangleVertices(geometry, faceId, v0, v1, v2)) continue;
    const w0 = v0.clone().applyMatrix4(matrixWorld);
    const w1 = v1.clone().applyMatrix4(matrixWorld);
    const w2 = v2.clone().applyMatrix4(matrixWorld);

    e1.subVectors(w1, w0);
    e2.subVectors(w2, w0);
    const faceNormal = new THREE.Vector3().crossVectors(e1, e2);
    if (faceNormal.lengthSq() <= 1e-16) continue;
    faceNormal.normalize();

    const [i0, i1, i2] = getTriangleVertexIndices(geometry, faceId);
    const readNorm = (attrIdx: number): THREE.Vector3 => {
      if (!normAttr) return faceNormal.clone();
      const n = new THREE.Vector3(normAttr.getX(attrIdx), normAttr.getY(attrIdx), normAttr.getZ(attrIdx));
      n.applyMatrix3(normalMatrix);
      return n.lengthSq() > 1e-8 ? n.normalize() : faceNormal.clone();
    };

    const wIdx0 = welder.addVertex(w0, readNorm(i0));
    const wIdx1 = welder.addVertex(w1, readNorm(i1));
    const wIdx2 = welder.addVertex(w2, readNorm(i2));

    ensureAdj(Math.max(wIdx0, wIdx1, wIdx2));
    if (wIdx0 !== wIdx1) { adjSets[wIdx0].add(wIdx1); adjSets[wIdx1].add(wIdx0); }
    if (wIdx1 !== wIdx2) { adjSets[wIdx1].add(wIdx2); adjSets[wIdx2].add(wIdx1); }
    if (wIdx2 !== wIdx0) { adjSets[wIdx2].add(wIdx0); adjSets[wIdx0].add(wIdx2); }

    worldTriangles.push({
      faceId, v0: w0, v1: w1, v2: w2, normal: faceNormal,
      minX: Math.min(w0.x, w1.x, w2.x), maxX: Math.max(w0.x, w1.x, w2.x),
      minY: Math.min(w0.y, w1.y, w2.y), maxY: Math.max(w0.y, w1.y, w2.y),
      minZ: Math.min(w0.z, w1.z, w2.z), maxZ: Math.max(w0.z, w1.z, w2.z),
    });
  }

  return {
    positions: new Float32Array(welder.positions),
    normals: welder.buildNormalArray(),
    vertexCount: welder.vertexCount,
    adjacency: adjSets.map((s) => Array.from(s)),
    worldTriangles,
    lookupWeldedVertex: (worldPos, tol) => welder.findNearestVertex(worldPos, tol),
  };
}

interface CachedFullMeshTopology {
  stamp: GeometryTopologyStamp;
  matrixSignature: string;
  weldToleranceMm: number;
  topology: FullMeshVertexTopology;
}

const fullMeshTopologyCache = new WeakMap<THREE.BufferGeometry, CachedFullMeshTopology>();

export function computeMatrixWorldSignature(matrixWorld: THREE.Matrix4): string {
  const e = matrixWorld.elements;
  const parts = new Array<number>(16);
  for (let i = 0; i < 16; i++) {
    parts[i] = Math.round(e[i] * 10000);
  }
  return parts.join(',');
}

export function getOrBuildFullMeshTopology(
  geometry: THREE.BufferGeometry,
  matrixWorld: THREE.Matrix4 = new THREE.Matrix4(),
  weldToleranceMm: number = 0.05,
): FullMeshVertexTopology {
  const matrixSignature = computeMatrixWorldSignature(matrixWorld);
  const cached = fullMeshTopologyCache.get(geometry);
  if (
    cached &&
    matchesGeometryTopologyStamp(cached.stamp, geometry) &&
    cached.matrixSignature === matrixSignature &&
    cached.weldToleranceMm === weldToleranceMm
  ) {
    return cached.topology;
  }
  const topology = buildFullMeshTopology(geometry, matrixWorld, weldToleranceMm);
  fullMeshTopologyCache.set(geometry, { stamp: captureGeometryTopologyStamp(geometry), matrixSignature, weldToleranceMm, topology });
  return topology;
}

/**
 * Extracts painted macro faces and subdivided quadtree leaves into conformed world-space
 * geometry alongside full-mesh welded 1-ring topology.
 */
export function extractWorldRoiGeometry(input: WorldRoiExtractionInput): WorldRoiExtractionResult {
  const { mesh, regions, overlayTreeManager, adjacencyMap, getSlotForRegion, weldToleranceMm = 0.05 } = input;
  mesh.updateWorldMatrix(true, false);
  const matrixWorld = mesh.matrixWorld;
  const normalMatrix = getWorldNormalMatrix(matrixWorld);
  const geometry = resolvePainterGeometry(mesh);
  if (!geometry) {
    return {
      worldGeometry: new THREE.BufferGeometry(),
      regionFaceIndices: new Map(),
      fullMeshTopology: buildFullMeshTopology(new THREE.BufferGeometry(), matrixWorld, weldToleranceMm),
    };
  }
  const triCount = getTriangleCount(geometry);
  const normAttr = geometry.getAttribute('normal');

  const fullMeshTopology = getOrBuildFullMeshTopology(geometry, matrixWorld, weldToleranceMm);
  const welder = new SpatialVertexWelder(weldToleranceMm);
  const weldedIndices: number[] = [];
  const rawRegionFaces = new Map<string, number[]>();

  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const treeMap = overlayTreeManager?.getTree().trees;
  const isTreeActive = (overlayTreeManager?.getFaceCount() ?? 0) > 0;

  const treeFacesByRegion = new Map<string, number[]>();
  if (treeMap && overlayTreeManager) {
    treeMap.forEach((rootNode, faceId) => {
      const faceRegions = overlayTreeManager.getRegionsForFace(faceId);
      const addForRegion = (rid: string) => {
        let list = treeFacesByRegion.get(rid);
        if (!list) {
          list = [];
          treeFacesByRegion.set(rid, list);
        }
        list.push(faceId);
      };
      for (let i = 0; i < faceRegions.length; i++) addForRegion(faceRegions[i]);
      if (rootNode.regionId && rootNode.regionId !== 'erase' && !faceRegions.includes(rootNode.regionId)) {
        addForRegion(rootNode.regionId);
      }
    });
  }

  for (const region of regions) {
    const faceBucket: number[] = [];
    rawRegionFaces.set(region.id, faceBucket);

    const faceIds = new Set<number>(region.faceIds);
    const treeFaces = treeFacesByRegion.get(region.id);
    if (treeFaces) {
      for (let i = 0; i < treeFaces.length; i++) faceIds.add(treeFaces[i]);
    }

    faceIds.forEach((faceId) => {
      if (faceId < 0 || faceId >= triCount) return;
      if (!getTriangleVertices(geometry, faceId, v0, v1, v2)) return;

      const macroNormal = new THREE.Vector3()
        .crossVectors(new THREE.Vector3().subVectors(v1, v0), new THREE.Vector3().subVectors(v2, v0));
      if (macroNormal.lengthSq() > 1e-16) macroNormal.normalize();
      else macroNormal.set(0, 0, -1);

      const [i0, i1, i2] = getTriangleVertexIndices(geometry, faceId);
      const getLocalNorm = (idx: number): THREE.Vector3 => {
        if (!normAttr) return macroNormal.clone();
        const n = new THREE.Vector3(normAttr.getX(idx), normAttr.getY(idx), normAttr.getZ(idx));
        return n.lengthSq() > 1e-8 ? n.normalize() : macroNormal.clone();
      };
      const n0 = getLocalNorm(i0);
      const n1 = getLocalNorm(i1);
      const n2 = getLocalNorm(i2);

      const emitWorldTri = (
        pA: THREE.Vector3, pB: THREE.Vector3, pC: THREE.Vector3,
        nA: THREE.Vector3, nB: THREE.Vector3, nC: THREE.Vector3,
      ) => {
        const idxA = welder.addVertex(pA.clone().applyMatrix4(matrixWorld), nA.clone().applyMatrix3(normalMatrix).normalize());
        const idxB = welder.addVertex(pB.clone().applyMatrix4(matrixWorld), nB.clone().applyMatrix3(normalMatrix).normalize());
        const idxC = welder.addVertex(pC.clone().applyMatrix4(matrixWorld), nC.clone().applyMatrix3(normalMatrix).normalize());
        if (idxA !== idxB && idxB !== idxC && idxC !== idxA) {
          const subIdx = weldedIndices.length / 3;
          weldedIndices.push(idxA, idxB, idxC);
          faceBucket.push(subIdx);
        }
      };

      const leaves = overlayTreeManager
        ? overlayTreeManager.getLeafTriangles(faceId, adjacencyMap, getSlotForRegion)
        : [];
      const regionLeaves = leaves.filter((leaf) => leaf.regionId === region.id);

      if (regionLeaves.length > 0) {
        const interpPos = (bary: [number, number, number]) =>
          new THREE.Vector3().addScaledVector(v0, bary[0]).addScaledVector(v1, bary[1]).addScaledVector(v2, bary[2]);
        const interpNorm = (bary: [number, number, number]) => {
          const n = new THREE.Vector3().addScaledVector(n0, bary[0]).addScaledVector(n1, bary[1]).addScaledVector(n2, bary[2]);
          return n.lengthSq() > 1e-8 ? n.normalize() : macroNormal.clone();
        };
        for (const leaf of regionLeaves) {
          emitWorldTri(
            interpPos(leaf.uvA), interpPos(leaf.uvB), interpPos(leaf.uvC),
            interpNorm(leaf.uvA), interpNorm(leaf.uvB), interpNorm(leaf.uvC),
          );
        }
      } else if (!isTreeActive ? region.faceIds.has(faceId) : overlayTreeManager?.getFaceNode(faceId)?.regionId === region.id) {
        emitWorldTri(v0, v1, v2, n0, n1, n2);
      }
    });
  }

  const { conformedIndices, conformedRegionFaceIndices } = welder.conformTriangles(weldedIndices, rawRegionFaces);
  return {
    worldGeometry: welder.buildGeometry(conformedIndices),
    regionFaceIndices: conformedRegionFaceIndices,
    fullMeshTopology,
  };
}
