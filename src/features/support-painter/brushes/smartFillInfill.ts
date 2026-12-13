import type { ClientAdjacencyMap } from './meshAdjacency';

export interface InfillOptions {
  infillSlivers?: boolean;
  infillHoles?: boolean;
  maxHoleFaces?: number;
  normals?: Float32Array;
  seedNormal?: readonly [number, number, number];
  cosMaxDihedral?: number;
  requireSeedDot?: boolean;
  coplanarPlane?: { dist: number; centroids: Float32Array; distTol: number };
}

export interface FloodScratchPool {
  visited: Uint32Array;
  visitedGen: number;
  coreStamp: Uint32Array;
  coreGen: number;
  painted: Uint32Array;
  paintedGen: number;
  aux: Uint32Array;
  auxGen: number;
  queue: Int32Array;
}

const scratchPools = new WeakMap<ClientAdjacencyMap, FloodScratchPool>();

export function getFloodScratchPool(map: ClientAdjacencyMap): FloodScratchPool {
  let pool = scratchPools.get(map);
  if (!pool || pool.visited.length < map.faceCount) {
    const n = map.faceCount;
    pool = {
      visited: new Uint32Array(n), visitedGen: 0,
      coreStamp: new Uint32Array(n), coreGen: 0,
      painted: new Uint32Array(n), paintedGen: 0,
      aux: new Uint32Array(n), auxGen: 0,
      queue: new Int32Array(n),
    };
    scratchPools.set(map, pool);
  }
  return pool;
}

export function nextStampGen(stamp: Uint32Array, current: number): number {
  if (current >= 0xffffffff) {
    stamp.fill(0);
    return 1;
  }
  return current + 1;
}

/** Closes thin unpainted sliver triangles (>= 2 painted neighbors) and enclosed holes (<= `maxHoleFaces`). */
export function infillSliversAndHoles(
  map: ClientAdjacencyMap,
  faceIds: number[],
  options: InfillOptions = {},
): number[] {
  if (!faceIds || faceIds.length === 0) return [];
  const doSlivers = options.infillSlivers ?? true;
  const doHoles = options.infillHoles ?? true;
  const maxHoleFaces = options.maxHoleFaces ?? 10;

  const pool = getFloodScratchPool(map);
  pool.paintedGen = nextStampGen(pool.painted, pool.paintedGen);
  const pGen = pool.paintedGen, painted = pool.painted;
  const offsets = map.neighborOffsets, data = map.neighborData;
  const result: number[] = [];

  for (let i = 0; i < faceIds.length; i++) {
    const f = faceIds[i];
    if (f >= 0 && f < map.faceCount && painted[f] !== pGen) {
      painted[f] = pGen;
      result.push(f);
    }
  }

  const normals = options.normals;
  const seedNormal = options.seedNormal;
  const cosMaxDihedral = options.cosMaxDihedral;
  const requireSeedDot = options.requireSeedDot ?? false;
  const coplanarPlane = options.coplanarPlane;
  const checkSliverNormals = Boolean(normals && cosMaxDihedral !== undefined);

  if (doSlivers) {
    let frontier = result.slice();
    for (let iter = 0; iter < 3 && frontier.length > 0; iter++) {
      pool.auxGen = nextStampGen(pool.aux, pool.auxGen);
      const cGen = pool.auxGen, aux = pool.aux;
      const candidates: number[] = [];
      for (let i = 0; i < frontier.length; i++) {
        const f = frontier[i];
        for (let j = offsets[f], end = offsets[f + 1]; j < end; j++) {
          const nb = data[j];
          if (painted[nb] !== pGen && aux[nb] !== cGen) { aux[nb] = cGen; candidates.push(nb); }
        }
      }
      const newlyAdded: number[] = [];
      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        let cnx = 0, cny = 0, cnz = 0;
        if (checkSliverNormals) {
          const cb = cand * 3;
          cnx = normals![cb]; cny = normals![cb + 1]; cnz = normals![cb + 2];
          if (cnx * cnx + cny * cny + cnz * cnz < 0.5) continue;
          if (requireSeedDot && seedNormal) {
            if (cnx * seedNormal[0] + cny * seedNormal[1] + cnz * seedNormal[2] < cosMaxDihedral! - 1e-6) continue;
          }
          if (coplanarPlane && seedNormal) {
            const d = coplanarPlane.centroids[cb] * seedNormal[0]
              + coplanarPlane.centroids[cb + 1] * seedNormal[1]
              + coplanarPlane.centroids[cb + 2] * seedNormal[2];
            if (Math.abs(d - coplanarPlane.dist) > coplanarPlane.distTol) continue;
          }
        }
        let count = 0;
        for (let j = offsets[cand], end = offsets[cand + 1]; j < end; j++) {
          const nb = data[j];
          if (painted[nb] !== pGen) continue;
          if (checkSliverNormals) {
            const nbb = nb * 3;
            if (cnx * normals![nbb] + cny * normals![nbb + 1] + cnz * normals![nbb + 2] < cosMaxDihedral! - 1e-6) continue;
          }
          count++;
        }
        if (count >= 2) {
          painted[cand] = pGen;
          result.push(cand);
          newlyAdded.push(cand);
        }
      }
      frontier = newlyAdded;
    }
  }

  if (doHoles && maxHoleFaces > 0) {
    pool.auxGen = nextStampGen(pool.aux, pool.auxGen);
    const bGen = pool.auxGen, aux = pool.aux;
    const borderUnpainted: number[] = [];
    for (let i = 0; i < result.length; i++) {
      const f = result[i];
      for (let j = offsets[f], end = offsets[f + 1]; j < end; j++) {
        const nb = data[j];
        if (painted[nb] !== pGen && aux[nb] !== bGen) { aux[nb] = bGen; borderUnpainted.push(nb); }
      }
    }

    pool.visitedGen = nextStampGen(pool.visited, pool.visitedGen);
    const hGen = pool.visitedGen, visitedHoles = pool.visited;
    const edgeNb = map.faceEdgeNeighbors;
    const holeCosFloor = Math.min(cosMaxDihedral ?? 0.5, 0.5);

    for (let bi = 0; bi < borderUnpainted.length; bi++) {
      const start = borderUnpainted[bi];
      if (visitedHoles[start] === hGen || painted[start] === pGen) continue;
      const pocket: number[] = [];
      const pocketQueue: number[] = [start];
      visitedHoles[start] = hGen;
      let enclosed = true;
      let degenerateCount = 0;
      let bNx = 0, bNy = 0, bNz = 0;

      for (let pHead = 0; pHead < pocketQueue.length; pHead++) {
        const curr = pocketQueue[pHead];
        pocket.push(curr);
        if (pocket.length > maxHoleFaces) enclosed = false;
        const eBase = curr * 3;
        if (edgeNb[eBase] === -1 || edgeNb[eBase + 1] === -1 || edgeNb[eBase + 2] === -1) enclosed = false;

        if (normals) {
          const cb = curr * 3;
          const cnx = normals[cb], cny = normals[cb + 1], cnz = normals[cb + 2];
          if (cnx * cnx + cny * cny + cnz * cnz < 0.5) {
            degenerateCount++;
          } else if (coplanarPlane && seedNormal) {
            const dot = cnx * seedNormal[0] + cny * seedNormal[1] + cnz * seedNormal[2];
            const dist = coplanarPlane.centroids[cb] * seedNormal[0]
              + coplanarPlane.centroids[cb + 1] * seedNormal[1]
              + coplanarPlane.centroids[cb + 2] * seedNormal[2];
            if (dot < (cosMaxDihedral ?? 0.999) - 1e-6 || Math.abs(dist - coplanarPlane.dist) > coplanarPlane.distTol) {
              enclosed = false;
            }
          } else if (requireSeedDot && seedNormal) {
            if (cnx * seedNormal[0] + cny * seedNormal[1] + cnz * seedNormal[2] < holeCosFloor - 1e-6) {
              enclosed = false;
            }
          }
        }

        for (let j = offsets[curr], end = offsets[curr + 1]; j < end; j++) {
          const adj = data[j];
          if (painted[adj] === pGen) {
            if (normals && !requireSeedDot && !coplanarPlane) {
              const ab = adj * 3;
              bNx += normals[ab]; bNy += normals[ab + 1]; bNz += normals[ab + 2];
            }
          } else if (visitedHoles[adj] !== hGen) {
            visitedHoles[adj] = hGen;
            pocketQueue.push(adj);
          }
        }
      }

      if (enclosed && normals) {
        if (degenerateCount === pocket.length && pocket.length > 2) {
          enclosed = false;
        } else if (!requireSeedDot && !coplanarPlane) {
          const bLen = Math.hypot(bNx, bNy, bNz);
          if (bLen > 1e-6) {
            const invBLen = 1 / bLen;
            const mnX = bNx * invBLen, mnY = bNy * invBLen, mnZ = bNz * invBLen;
            for (let j = 0; j < pocket.length; j++) {
              const pb = pocket[j] * 3;
              const pnx = normals[pb], pny = normals[pb + 1], pnz = normals[pb + 2];
              if (pnx * pnx + pny * pny + pnz * pnz < 0.5) continue;
              if (pnx * mnX + pny * mnY + pnz * mnZ < holeCosFloor - 1e-6) {
                enclosed = false;
                break;
              }
            }
          }
        }
      }

      if (enclosed && pocket.length <= maxHoleFaces) {
        for (let j = 0; j < pocket.length; j++) {
          painted[pocket[j]] = pGen;
          result.push(pocket[j]);
        }
      }
    }
  }

  return result;
}
