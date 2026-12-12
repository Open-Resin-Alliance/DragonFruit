import * as THREE from 'three';
import { getTriangleCount, getTriangleVertexIndices, getTriangleVertices } from '../core/geometryUtils';
import type {
  BranchConsolidationConfig,
  ColorSlotIndex,
  SupportCandidate,
  TransferCurveConfig,
} from '../core/types';
import { evaluateTransferCurve } from './CurveEvaluator';
import {
  buildFullMeshTopology,
  type FullMeshVertexTopology,
  type WorldTriangleRecord,
} from './worldRoiExtractor';

export interface ExistingTrunkRef {
  id: string;
  position: THREE.Vector3;
  points?: THREE.Vector3[];
}

export interface ProcessMinimaOptions {
  geometry: THREE.BufferGeometry;
  triangleIds: Set<number> | number[];
  fullMeshTopology?: FullMeshVertexTopology;
  maxNormalZ?: number;
  transferCurve?: TransferCurveConfig;
  zMin?: number;
  zMax?: number;
  baseSpacingMm?: number;
  branchConsolidation?: BranchConsolidationConfig;
  existingTrunks?: ExistingTrunkRef[];
  slotId?: ColorSlotIndex;
  regionId?: string;
  stageId?: string;
  presetId?: string | null;
  plateauZEpsMm?: number;
}

const DEFAULT_TRANSFER_CURVE: TransferCurveConfig = { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 };

function rayDownHitsTriangle(ox: number, oy: number, oz: number, tri: WorldTriangleRecord): boolean {
  if (ox < tri.minX || ox > tri.maxX || oy < tri.minY || oy > tri.maxY || tri.minZ > oz) return false;
  const v0 = tri.v0;
  const e1x = tri.v1.x - v0.x, e1y = tri.v1.y - v0.y, e1z = tri.v1.z - v0.z;
  const e2x = tri.v2.x - v0.x, e2y = tri.v2.y - v0.y, e2z = tri.v2.z - v0.z;

  const det = e1x * e2y - e1y * e2x;
  if (Math.abs(det) < 1e-12) return false;
  const invDet = 1 / det;

  const tx = ox - v0.x, ty = oy - v0.y, tz = oz - v0.z;
  const u = (tx * e2y - ty * e2x) * invDet;
  if (u < 0 || u > 1) return false;

  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = -qz * invDet;
  if (v < 0 || u + v > 1) return false;

  return (e2x * qx + e2y * qy + e2z * qz) * invDet > 1e-6;
}

/** Hybrid `-Z` even-odd parity solidness check against full-mesh world triangles. */
export function isPointInsideMeshDownwardRay(
  origin: THREE.Vector3,
  worldTriangles: WorldTriangleRecord[],
): boolean {
  const ox = origin.x + 1.123e-5;
  const oy = origin.y + 2.456e-5;
  const oz = origin.z;
  let hits = 0;
  for (let i = 0; i < worldTriangles.length; i++) {
    if (rayDownHitsTriangle(ox, oy, oz, worldTriangles[i])) hits++;
  }
  return (hits & 1) === 1;
}

/**
 * Detects true local Z-minima within painted ROI triangles using full-mesh welded 1-ring
 * topology, horizontal plateau centroid collapse, hybrid `-Z` even-odd solidness filtering,
 * optional 45-degree branch consolidation, and Z-sorted spacing clustering.
 */
export function processMinima(options: ProcessMinimaOptions): SupportCandidate[] {
  const {
    geometry,
    triangleIds,
    maxNormalZ = -0.05,
    baseSpacingMm = 2.0,
    transferCurve,
    branchConsolidation,
    existingTrunks,
    slotId = 1,
    regionId,
    stageId = 'minima',
    presetId = null,
    plateauZEpsMm = 1e-4,
  } = options;

  const selectedList = triangleIds instanceof Set ? Array.from(triangleIds) : triangleIds;
  const triCount = getTriangleCount(geometry);
  if (triCount === 0 || selectedList.length === 0) return [];

  const topology = options.fullMeshTopology ?? buildFullMeshTopology(geometry);
  if (topology.vertexCount === 0) return [];

  const roiVertToFace = new Map<number, number>();
  const roiVertNormalSum = new Map<number, THREE.Vector3>();
  const v0 = new THREE.Vector3(), v1 = new THREE.Vector3(), v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  const normAttr = geometry.getAttribute('normal');
  let autoZMin = Infinity, autoZMax = -Infinity;

  for (const faceId of selectedList) {
    if (faceId < 0 || faceId >= triCount || !getTriangleVertices(geometry, faceId, v0, v1, v2)) continue;
    const faceNormal = new THREE.Vector3().crossVectors(e1.subVectors(v1, v0), e2.subVectors(v2, v0));
    if (faceNormal.lengthSq() > 1e-16) faceNormal.normalize();
    else faceNormal.set(0, 0, -1);

    const [i0, i1, i2] = getTriangleVertexIndices(geometry, faceId);
    for (const [pos, attrIdx] of [[v0, i0], [v1, i1], [v2, i2]] as Array<[THREE.Vector3, number]>) {
      if (pos.z < autoZMin) autoZMin = pos.z;
      if (pos.z > autoZMax) autoZMax = pos.z;
      const fullIdx = topology.lookupWeldedVertex(pos);
      if (fullIdx === -1) continue;
      if (!roiVertToFace.has(fullIdx)) roiVertToFace.set(fullIdx, faceId);
      let acc = roiVertNormalSum.get(fullIdx);
      if (!acc) roiVertNormalSum.set(fullIdx, (acc = new THREE.Vector3()));
      if (normAttr) acc.set(acc.x + normAttr.getX(attrIdx), acc.y + normAttr.getY(attrIdx), acc.z + normAttr.getZ(attrIdx));
      else acc.add(faceNormal);
    }
  }
  if (roiVertToFace.size === 0) return [];

  const zMin = options.zMin ?? autoZMin;
  const zMax = options.zMax ?? autoZMax;
  const activeCurve: TransferCurveConfig = transferCurve ?? {
    ...DEFAULT_TRANSFER_CURVE,
    baseSpacingMm,
    endSpacingMm: baseSpacingMm,
  };

  const visitedPlateau = new Set<number>();
  const rawMinima: Array<{ position: THREE.Vector3; normal: THREE.Vector3; faceId: number }> = [];
  const positions = topology.positions;
  const fullNormals = topology.normals;

  roiVertToFace.forEach((_seedFace, seedVert) => {
    if (visitedPlateau.has(seedVert)) return;
    const baseZ = positions[seedVert * 3 + 2];
    const adj = topology.adjacency[seedVert];
    if (!adj || adj.length === 0) return;

    for (let k = 0; k < adj.length; k++) {
      if (positions[adj[k] * 3 + 2] < baseZ - plateauZEpsMm) return;
    }

    // Flood-fill connected coplanar Z = baseZ component across the FULL mesh.
    const component = [seedVert];
    const componentSet = new Set<number>([seedVert]);
    const stack = [seedVert];
    let hasLowerEscape = false;

    while (stack.length > 0 && !hasLowerEscape) {
      const curr = stack.pop()!;
      for (const nb of topology.adjacency[curr] ?? []) {
        const nbZ = positions[nb * 3 + 2];
        if (nbZ < baseZ - plateauZEpsMm) { hasLowerEscape = true; break; }
        if (Math.abs(nbZ - baseZ) <= plateauZEpsMm && !componentSet.has(nb)) {
          componentSet.add(nb);
          component.push(nb);
          stack.push(nb);
        }
      }
    }

    for (const idx of component) visitedPlateau.add(idx);
    if (hasLowerEscape) return;

    const roiMembers = component.filter((idx) => roiVertToFace.has(idx));
    if (roiMembers.length === 0) return;

    const centroid = new THREE.Vector3();
    const avgNormal = new THREE.Vector3();
    for (const idx of roiMembers) {
      centroid.x += positions[idx * 3]; centroid.y += positions[idx * 3 + 1]; centroid.z += positions[idx * 3 + 2];
      avgNormal.x += fullNormals[idx * 3]; avgNormal.y += fullNormals[idx * 3 + 1]; avgNormal.z += fullNormals[idx * 3 + 2];
    }
    centroid.multiplyScalar(1 / roiMembers.length);
    if (avgNormal.lengthSq() > 1e-8) avgNormal.normalize();
    else {
      const fb = roiVertNormalSum.get(roiMembers[0]);
      if (fb && fb.lengthSq() > 1e-8) avgNormal.copy(fb).normalize();
      else avgNormal.set(0, 0, -1);
    }

    let bestFaceId = roiVertToFace.get(roiMembers[0])!;
    let bestDistSq = Infinity;
    for (const idx of roiMembers) {
      const d2 = (positions[idx * 3] - centroid.x) ** 2 + (positions[idx * 3 + 1] - centroid.y) ** 2 + (positions[idx * 3 + 2] - centroid.z) ** 2;
      if (d2 < bestDistSq) { bestDistSq = d2; bestFaceId = roiVertToFace.get(idx)!; }
    }

    if (avgNormal.z > maxNormalZ && topology.worldTriangles.length > 0) {
      const testPt = new THREE.Vector3(centroid.x, centroid.y, centroid.z - 1e-4);
      if (isPointInsideMeshDownwardRay(testPt, topology.worldTriangles)) return;
    }

    rawMinima.push({ position: centroid, normal: avgNormal, faceId: bestFaceId });
  });

  rawMinima.sort((a, b) => a.position.z - b.position.z);

  const accepted: SupportCandidate[] = [];
  const tanMaxAngle = branchConsolidation?.enabled
    ? Math.tan((Math.max(1, Math.min(89, branchConsolidation.maxBranchAngleDeg)) * Math.PI) / 180)
    : 1.0;

  for (const item of rawMinima) {
    const spacingMm = Math.max(0.1, evaluateTransferCurve(activeCurve, item.position.z, zMin, zMax));
    const tooClose = accepted.some((prev) => {
      const req = Math.max(spacingMm, prev.spacingMm);
      return item.position.distanceToSquared(prev.position) < req * req - 1e-6;
    });
    if (tooClose) continue;

    let branchToTrunkId: string | undefined;
    let branchTargetPoint: THREE.Vector3 | undefined;

    if (branchConsolidation?.enabled && existingTrunks && existingTrunks.length > 0) {
      let bestDistSq = branchConsolidation.searchRadiusMm * branchConsolidation.searchRadiusMm;
      for (const trunk of existingTrunks) {
        const pts = trunk.points && trunk.points.length > 0 ? trunk.points : [trunk.position];
        for (const target of pts) {
          if (target.z > item.position.z + 1e-6) continue;
          const deltaZ = item.position.z - target.z;
          const dx = item.position.x - target.x, dy = item.position.y - target.y;
          if (Math.hypot(dx, dy) > deltaZ * tanMaxAngle + 1e-6) continue;
          const d2 = dx * dx + dy * dy + deltaZ * deltaZ;
          if (d2 <= bestDistSq) {
            bestDistSq = d2;
            branchToTrunkId = trunk.id;
            branchTargetPoint = target.clone();
          }
        }
      }
    }

    accepted.push({
      id: `${stageId}_s${slotId}_${accepted.length + 1}`,
      position: item.position,
      normal: item.normal,
      faceId: item.faceId,
      stage: 'minima',
      stageId,
      slotId,
      regionId,
      spacingMm,
      priority: branchToTrunkId ? 950 : 1000,
      presetId,
      branchToTrunkId,
      branchTargetPoint,
    });
  }
  return accepted;
}
