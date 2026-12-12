import * as THREE from 'three';

/**
 * Spatial hash vertex welder (`0.05 mm` / `50 um` default cell) with T-junction
 * edge-splitting triangle conformance for mixed macro + subdivided ROI meshes.
 */
export class SpatialVertexWelder {
  private readonly cellSize: number;
  private readonly invCell: number;
  private readonly grid = new Map<string, number[]>();
  public readonly positions: number[] = [];
  private readonly normalAccum: THREE.Vector3[] = [];

  constructor(cellSizeMm: number = 0.05) {
    this.cellSize = Math.max(1e-4, cellSizeMm);
    this.invCell = 1 / this.cellSize;
  }

  public get vertexCount(): number {
    return this.positions.length / 3;
  }

  private cellKey(gx: number, gy: number, gz: number): string {
    return `${gx}_${gy}_${gz}`;
  }

  private findInBucket(bucket: number[] | undefined, pos: THREE.Vector3, epsSq: number): number {
    if (!bucket) return -1;
    for (let i = 0; i < bucket.length; i++) {
      const idx = bucket[i];
      const dx = pos.x - this.positions[idx * 3];
      const dy = pos.y - this.positions[idx * 3 + 1];
      const dz = pos.z - this.positions[idx * 3 + 2];
      if (dx * dx + dy * dy + dz * dz <= epsSq) return idx;
    }
    return -1;
  }

  public addVertex(pos: THREE.Vector3, norm: THREE.Vector3): number {
    const gx = Math.round(pos.x * this.invCell);
    const gy = Math.round(pos.y * this.invCell);
    const gz = Math.round(pos.z * this.invCell);
    const epsSq = this.cellSize * this.cellSize;

    const primaryKey = this.cellKey(gx, gy, gz);
    const primaryBucket = this.grid.get(primaryKey);
    const hitPrimary = this.findInBucket(primaryBucket, pos, epsSq);
    if (hitPrimary !== -1) {
      this.normalAccum[hitPrimary].add(norm);
      return hitPrimary;
    }

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const hit = this.findInBucket(this.grid.get(this.cellKey(gx + dx, gy + dy, gz + dz)), pos, epsSq);
          if (hit !== -1) {
            this.normalAccum[hit].add(norm);
            return hit;
          }
        }
      }
    }

    const newIdx = this.positions.length / 3;
    this.positions.push(pos.x, pos.y, pos.z);
    this.normalAccum.push(norm.clone());
    if (primaryBucket) primaryBucket.push(newIdx);
    else this.grid.set(primaryKey, [newIdx]);
    return newIdx;
  }

  public findNearestVertex(pos: THREE.Vector3, toleranceMm: number = this.cellSize * 1.2): number {
    const gx = Math.round(pos.x * this.invCell);
    const gy = Math.round(pos.y * this.invCell);
    const gz = Math.round(pos.z * this.invCell);
    const rCells = Math.max(1, Math.ceil(toleranceMm * this.invCell));
    let bestIdx = -1;
    let bestDistSq = toleranceMm * toleranceMm;

    for (let dx = -rCells; dx <= rCells; dx++) {
      for (let dy = -rCells; dy <= rCells; dy++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const bucket = this.grid.get(this.cellKey(gx + dx, gy + dy, gz + dz));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const idx = bucket[i];
            const ddx = pos.x - this.positions[idx * 3];
            const ddy = pos.y - this.positions[idx * 3 + 1];
            const ddz = pos.z - this.positions[idx * 3 + 2];
            const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
            if (d2 <= bestDistSq) {
              bestDistSq = d2;
              bestIdx = idx;
            }
          }
        }
      }
    }
    return bestIdx;
  }

  public buildNormalArray(): Float32Array {
    const out = new Float32Array(this.positions.length);
    for (let i = 0; i < this.normalAccum.length; i++) {
      const n = this.normalAccum[i].clone();
      if (n.lengthSq() > 1e-8) n.normalize();
      else n.set(0, 0, -1);
      out[i * 3] = n.x;
      out[i * 3 + 1] = n.y;
      out[i * 3 + 2] = n.z;
    }
    return out;
  }

  public buildGeometry(indices: number[]): THREE.BufferGeometry {
    const geom = new THREE.BufferGeometry();
    const posArray = new Float32Array(this.positions);
    geom.setAttribute('position', new THREE.BufferAttribute(posArray, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(this.buildNormalArray(), 3));
    const IndexCtor = posArray.length / 3 > 65535 ? Uint32Array : Uint16Array;
    geom.setIndex(new THREE.BufferAttribute(new IndexCtor(indices), 1));
    return geom;
  }

  /** Resolves T-junction vertices lying on triangle edges by centroid-fan splitting. */
  public conformTriangles(
    indices: number[],
    regionFaceIndices: Map<string, number[]>,
  ): { conformedIndices: number[]; conformedRegionFaceIndices: Map<string, number[]> } {
    const totalTris = Math.floor(indices.length / 3);
    if (totalTris === 0) return { conformedIndices: indices, conformedRegionFaceIndices: regionFaceIndices };

    const triToRegion = new Map<number, string>();
    regionFaceIndices.forEach((triList, regionId) => {
      for (let i = 0; i < triList.length; i++) triToRegion.set(triList[i], regionId);
    });

    const edgeSplitCache = new Map<string, number[]>();
    const epsSq = this.cellSize * this.cellSize;

    const getSplitsForEdge = (u: number, v: number): number[] => {
      const lo = Math.min(u, v);
      const hi = Math.max(u, v);
      const key = `${lo}_${hi}`;
      const cached = edgeSplitCache.get(key);
      if (cached) return u === lo ? [...cached] : [...cached].reverse();

      const ax = this.positions[lo * 3];
      const ay = this.positions[lo * 3 + 1];
      const az = this.positions[lo * 3 + 2];
      const dx = this.positions[hi * 3] - ax;
      const dy = this.positions[hi * 3 + 1] - ay;
      const dz = this.positions[hi * 3 + 2] - az;
      const lenSq = dx * dx + dy * dy + dz * dz;
      if (lenSq < 1e-8) {
        edgeSplitCache.set(key, []);
        return [];
      }

      const steps = Math.max(1, Math.ceil(Math.sqrt(lenSq) * this.invCell));
      const candidates = new Set<number>();
      for (let s = 0; s <= steps; s++) {
        const tStep = s / steps;
        const gx = Math.round((ax + tStep * dx) * this.invCell);
        const gy = Math.round((ay + tStep * dy) * this.invCell);
        const gz = Math.round((az + tStep * dz) * this.invCell);
        for (let ox = -1; ox <= 1; ox++) {
          for (let oy = -1; oy <= 1; oy++) {
            for (let oz = -1; oz <= 1; oz++) {
              const bucket = this.grid.get(this.cellKey(gx + ox, gy + oy, gz + oz));
              if (!bucket) continue;
              for (let i = 0; i < bucket.length; i++) {
                if (bucket[i] !== lo && bucket[i] !== hi) candidates.add(bucket[i]);
              }
            }
          }
        }
      }

      const splits: Array<{ idx: number; t: number }> = [];
      candidates.forEach((w) => {
        const wdx = this.positions[w * 3] - ax;
        const wdy = this.positions[w * 3 + 1] - ay;
        const wdz = this.positions[w * 3 + 2] - az;
        const t = (wdx * dx + wdy * dy + wdz * dz) / lenSq;
        if (t > 1e-4 && t < 1 - 1e-4) {
          const px = wdx - t * dx;
          const py = wdy - t * dy;
          const pz = wdz - t * dz;
          if (px * px + py * py + pz * pz <= epsSq) splits.push({ idx: w, t });
        }
      });

      splits.sort((a, b) => a.t - b.t);
      const sorted = splits.map((item) => item.idx);
      edgeSplitCache.set(key, sorted);
      return u === lo ? [...sorted] : [...sorted].reverse();
    };

    const conformedIndices: number[] = [];
    const conformedRegionFaceIndices = new Map<string, number[]>();
    regionFaceIndices.forEach((_val, key) => conformedRegionFaceIndices.set(key, []));

    for (let tIdx = 0; tIdx < totalTris; tIdx++) {
      const iA = indices[tIdx * 3];
      const iB = indices[tIdx * 3 + 1];
      const iC = indices[tIdx * 3 + 2];
      const regionId = triToRegion.get(tIdx);

      const sAB = getSplitsForEdge(iA, iB);
      const sBC = getSplitsForEdge(iB, iC);
      const sCA = getSplitsForEdge(iC, iA);

      if (sAB.length === 0 && sBC.length === 0 && sCA.length === 0) {
        const nextTri = conformedIndices.length / 3;
        conformedIndices.push(iA, iB, iC);
        if (regionId) conformedRegionFaceIndices.get(regionId)?.push(nextTri);
        continue;
      }

      const cycle = [iA, ...sAB, iB, ...sBC, iC, ...sCA];
      const centPos = new THREE.Vector3(
        (this.positions[iA * 3] + this.positions[iB * 3] + this.positions[iC * 3]) / 3,
        (this.positions[iA * 3 + 1] + this.positions[iB * 3 + 1] + this.positions[iC * 3 + 1]) / 3,
        (this.positions[iA * 3 + 2] + this.positions[iB * 3 + 2] + this.positions[iC * 3 + 2]) / 3,
      );
      const centNorm = new THREE.Vector3().add(this.normalAccum[iA]).add(this.normalAccum[iB]).add(this.normalAccum[iC]);
      if (centNorm.lengthSq() > 1e-8) centNorm.normalize();
      else centNorm.set(0, 0, -1);

      const iCent = this.addVertex(centPos, centNorm);
      for (let c = 0; c < cycle.length; c++) {
        const p0 = cycle[c];
        const p1 = cycle[(c + 1) % cycle.length];
        if (p0 !== p1 && p0 !== iCent && p1 !== iCent) {
          const nextTri = conformedIndices.length / 3;
          conformedIndices.push(p0, p1, iCent);
          if (regionId) conformedRegionFaceIndices.get(regionId)?.push(nextTri);
        }
      }
    }

    return { conformedIndices, conformedRegionFaceIndices };
  }
}
