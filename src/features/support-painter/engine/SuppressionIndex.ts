import * as THREE from 'three';
import { getTriangleCount, getTriangleVertices } from '../core/geometryUtils';
import type {
  CandidateRejectionReason,
  ColorSlotIndex,
  ModifierOperationType,
  SupportCandidate,
  SuppressionMatrixConfig,
} from '../core/types';

export interface BlockerTriangle {
  v0: THREE.Vector3;
  v1: THREE.Vector3;
  v2: THREE.Vector3;
  normal: THREE.Vector3;
  bufferMm: number;
  faceId: number;
  slotId: ColorSlotIndex;
  regionId?: string;
  minX: number; maxX: number;
  minY: number; maxY: number;
  minZ: number; maxZ: number;
}

export interface BlockerTestResult { blocked: boolean; blockerFaceId?: number; distanceMm?: number; }
export interface SuppressionTestResult { suppressed: boolean; suppressingCandidateId?: string; distanceMm?: number; }
export interface TryInsertResult {
  accepted: boolean;
  reason?: CandidateRejectionReason;
  suppressingCandidateId?: string;
  blockerFaceId?: number;
  distanceMm?: number;
}
export interface SuppressionIndexOptions { cellSizeMm?: number; blockerNormalDotThreshold?: number; }

interface IndexedCandidateEntry {
  candidate: SupportCandidate;
  priority: number;
  suppression: SuppressionMatrixConfig;
  effectiveRadiusMm: number;
}

const DEFAULT_SUPPRESSION: SuppressionMatrixConfig = {
  scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 1.0,
};
const _tri = new THREE.Triangle();
const _closest = new THREE.Vector3();

/** Canonical priority hierarchy: minima=1000, leaf=950, perimeter-ridge=520, perimeter=500, infill=300. */
export function resolveCandidatePriority(candidate: SupportCandidate): number {
  if (Number.isFinite(candidate.priority) && candidate.priority > 0) return candidate.priority;
  if (candidate.stage === 'minima') return candidate.branchToTrunkId ? 950 : 1000;
  if (candidate.stage === 'perimeter') return candidate.placementMode === 'ridge' ? 520 : 500;
  return 300;
}

/** Exact minimum Euclidean distance from a 3D point to a triangle `(v0, v1, v2)`. */
export function pointToTriangleDistance(
  p: THREE.Vector3, v0: THREE.Vector3, v1: THREE.Vector3, v2: THREE.Vector3,
): { distance: number; closestPoint: THREE.Vector3 } {
  _tri.set(v0, v1, v2);
  _tri.closestPointToPoint(p, _closest);
  return { distance: p.distanceTo(_closest), closestPoint: _closest.clone() };
}

function matrixSuppressesStage(matrix: SuppressionMatrixConfig, stage: ModifierOperationType): boolean {
  if (stage === 'minima') return matrix.suppressMinima;
  if (stage === 'perimeter') return matrix.suppressPerimeter;
  return matrix.suppressInfill;
}

/**
 * 3D spatial hash index enforcing normal-aware Slot 0 blocker vetoes and selective
 * priority-ordered candidate suppression across slots and modifier operations.
 */
export class SuppressionIndex {
  private readonly cellSize: number;
  private readonly blockerNormalDotThreshold: number;
  private readonly candidateGrid = new Map<number, IndexedCandidateEntry[]>();
  private readonly blockerGrid = new Map<number, BlockerTriangle[]>();
  private readonly blockerTriangles: BlockerTriangle[] = [];
  private maxSuppressionRadius = 0;
  private maxBlockerBuffer = 0;

  constructor(options: SuppressionIndexOptions = {}) {
    this.cellSize = Math.max(0.5, options.cellSizeMm ?? 5.0);
    this.blockerNormalDotThreshold = options.blockerNormalDotThreshold ?? -0.3;
  }

  private hashCell(cx: number, cy: number, cz: number): number {
    return (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(cz, 83492791)) >>> 0;
  }

  public getBlockerTriangleCount(): number {
    return this.blockerTriangles.length;
  }

  public insertBlockerTriangles(triangles: BlockerTriangle[]): void {
    for (const tri of triangles) {
      this.blockerTriangles.push(tri);
      if (tri.bufferMm > this.maxBlockerBuffer) this.maxBlockerBuffer = tri.bufferMm;
      const buf = tri.bufferMm;
      const minCx = Math.floor((tri.minX - buf) / this.cellSize), maxCx = Math.floor((tri.maxX + buf) / this.cellSize);
      const minCy = Math.floor((tri.minY - buf) / this.cellSize), maxCy = Math.floor((tri.maxY + buf) / this.cellSize);
      const minCz = Math.floor((tri.minZ - buf) / this.cellSize), maxCz = Math.floor((tri.maxZ + buf) / this.cellSize);

      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cy = minCy; cy <= maxCy; cy++) {
          for (let cz = minCz; cz <= maxCz; cz++) {
            const key = this.hashCell(cx, cy, cz);
            let bucket = this.blockerGrid.get(key);
            if (!bucket) this.blockerGrid.set(key, (bucket = []));
            bucket.push(tri);
          }
        }
      }
    }
  }

  public insertBlockerMesh(
    geometry: THREE.BufferGeometry,
    blockerFaceIds: Set<number> | number[],
    bufferMm: number = 0.1,
    slotId: ColorSlotIndex = 0,
    regionId?: string,
  ): void {
    const triCount = getTriangleCount(geometry);
    const faces = blockerFaceIds instanceof Set ? Array.from(blockerFaceIds) : blockerFaceIds;
    if (triCount === 0 || faces.length === 0) return;

    const v0 = new THREE.Vector3(), v1 = new THREE.Vector3(), v2 = new THREE.Vector3();
    const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
    const tris: BlockerTriangle[] = [];

    for (const faceId of faces) {
      if (faceId < 0 || faceId >= triCount || !getTriangleVertices(geometry, faceId, v0, v1, v2)) continue;
      const p0 = v0.clone(), p1 = v1.clone(), p2 = v2.clone();
      const normal = new THREE.Vector3().crossVectors(e1.subVectors(p1, p0), e2.subVectors(p2, p0));
      if (normal.lengthSq() > 1e-16) normal.normalize();
      else normal.set(0, 0, 0);

      tris.push({
        v0: p0, v1: p1, v2: p2, normal, bufferMm: Math.max(0, bufferMm), faceId, slotId, regionId,
        minX: Math.min(p0.x, p1.x, p2.x), maxX: Math.max(p0.x, p1.x, p2.x),
        minY: Math.min(p0.y, p1.y, p2.y), maxY: Math.max(p0.y, p1.y, p2.y),
        minZ: Math.min(p0.z, p1.z, p2.z), maxZ: Math.max(p0.z, p1.z, p2.z),
      });
    }
    this.insertBlockerTriangles(tris);
  }

  /**
   * Normal-aware Slot 0 blocker veto: ignores opposite-facing blocker triangles on thin walls
   * (`dot(candidateNormal, blockerNormal) <= -0.3`) so topside blockers do not cull undersides.
   */
  public isPointBlocked(
    point: THREE.Vector3,
    normal?: THREE.Vector3,
    bufferMm?: number,
  ): BlockerTestResult {
    if (this.blockerTriangles.length === 0) return { blocked: false };
    const queryBuffer = bufferMm !== undefined ? Math.max(0, bufferMm) : this.maxBlockerBuffer;
    const cx = Math.floor(point.x / this.cellSize);
    const cy = Math.floor(point.y / this.cellSize);
    const cz = Math.floor(point.z / this.cellSize);
    const rCells = Math.max(1, Math.ceil(queryBuffer / this.cellSize));
    const unitNormal = normal && normal.lengthSq() > 1e-8 ? normal.clone().normalize() : null;

    const tested = new Set<BlockerTriangle>();
    let bestDist = Infinity;
    let bestFaceId: number | undefined;

    for (let dx = -rCells; dx <= rCells; dx++) {
      for (let dy = -rCells; dy <= rCells; dy++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const bucket = this.blockerGrid.get(this.hashCell(cx + dx, cy + dy, cz + dz));
          if (!bucket) continue;
          for (const tri of bucket) {
            if (tested.has(tri)) continue;
            tested.add(tri);
            if (unitNormal && tri.normal.lengthSq() > 1e-8 && unitNormal.dot(tri.normal) <= this.blockerNormalDotThreshold) {
              continue;
            }
            const effBuf = bufferMm !== undefined ? Math.max(0, bufferMm) : tri.bufferMm;
            if (
              point.x < tri.minX - effBuf || point.x > tri.maxX + effBuf ||
              point.y < tri.minY - effBuf || point.y > tri.maxY + effBuf ||
              point.z < tri.minZ - effBuf || point.z > tri.maxZ + effBuf
            ) continue;

            const { distance } = pointToTriangleDistance(point, tri.v0, tri.v1, tri.v2);
            if (distance <= effBuf + 1e-6 && distance < bestDist) {
              bestDist = distance;
              bestFaceId = tri.faceId;
            }
          }
        }
      }
    }
    return bestFaceId !== undefined ? { blocked: true, blockerFaceId: bestFaceId, distanceMm: bestDist } : { blocked: false };
  }

  public isSuppressed(candidate: SupportCandidate): SuppressionTestResult {
    if (this.maxSuppressionRadius <= 0) return { suppressed: false };
    const candPriority = resolveCandidatePriority(candidate);
    const p = candidate.position;
    const cx = Math.floor(p.x / this.cellSize), cy = Math.floor(p.y / this.cellSize), cz = Math.floor(p.z / this.cellSize);
    const rCells = Math.ceil(this.maxSuppressionRadius / this.cellSize);

    for (let dx = -rCells; dx <= rCells; dx++) {
      for (let dy = -rCells; dy <= rCells; dy++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const bucket = this.candidateGrid.get(this.hashCell(cx + dx, cy + dy, cz + dz));
          if (!bucket) continue;
          for (const entry of bucket) {
            if (entry.candidate.stageId && entry.candidate.stageId === candidate.stageId && entry.candidate.regionId === candidate.regionId) continue;
            if (entry.suppression.scope === 'none') continue;
            if (entry.suppression.scope === 'current' && entry.candidate.slotId !== candidate.slotId) continue;
            if (!matrixSuppressesStage(entry.suppression, candidate.stage)) continue;
            if (entry.priority < candPriority) continue;

            const r = entry.effectiveRadiusMm;
            const d2 = p.distanceToSquared(entry.candidate.position);
            if (d2 < r * r - 1e-6) {
              return { suppressed: true, suppressingCandidateId: entry.candidate.id, distanceMm: Math.sqrt(d2) };
            }
          }
        }
      }
    }
    return { suppressed: false };
  }

  public tryInsert(
    candidate: SupportCandidate,
    suppression: SuppressionMatrixConfig = DEFAULT_SUPPRESSION,
  ): TryInsertResult {
    const blockerRes = this.isPointBlocked(candidate.position, candidate.normal);
    if (blockerRes.blocked) {
      return { accepted: false, reason: 'culled_by_blocker', blockerFaceId: blockerRes.blockerFaceId, distanceMm: blockerRes.distanceMm };
    }
    const suppressRes = this.isSuppressed(candidate);
    if (suppressRes.suppressed) {
      return {
        accepted: false, reason: 'suppressed_by_priority',
        suppressingCandidateId: suppressRes.suppressingCandidateId, distanceMm: suppressRes.distanceMm,
      };
    }

    const effectiveRadiusMm = Math.max(0, candidate.spacingMm * Math.max(0, suppression.radiusMultiplier ?? 1.0));
    if (suppression.scope !== 'none' && effectiveRadiusMm > this.maxSuppressionRadius) {
      this.maxSuppressionRadius = effectiveRadiusMm;
    }

    const key = this.hashCell(
      Math.floor(candidate.position.x / this.cellSize),
      Math.floor(candidate.position.y / this.cellSize),
      Math.floor(candidate.position.z / this.cellSize),
    );
    let bucket = this.candidateGrid.get(key);
    if (!bucket) this.candidateGrid.set(key, (bucket = []));
    bucket.push({ candidate, priority: resolveCandidatePriority(candidate), suppression, effectiveRadiusMm });
    return { accepted: true };
  }
}
