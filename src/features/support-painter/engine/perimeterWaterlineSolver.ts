import * as THREE from 'three';

export interface WaterlineContourInput { points: THREE.Vector3[]; closed: boolean; }
export interface WaterlineInterval { sStart: number; sEnd: number; sSeed: number; fullLoop?: boolean; }
interface SegRec { s0: number; s1: number; z0: number; z1: number; len: number; }
interface ContourData {
  closed: boolean; points: THREE.Vector3[]; cumLen: number[]; L: number; segs: SegRec[]; minZ: number; maxZ: number;
}
interface RawSpan { sStart: number; sEnd: number; }

const wrapArc = (s: number, L: number): number => { const r = s % L; return r < 0 ? r + L : r; };

export function findLexMinIndex(points: THREE.Vector3[]): number {
  let best = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i], b = points[best];
    if (Math.abs(a.z - b.z) > 1e-9 ? a.z < b.z : Math.abs(a.x - b.x) > 1e-9 ? a.x < b.x : a.y < b.y) best = i;
  }
  return best;
}

function buildContourData({ points, closed }: WaterlineContourInput): ContourData {
  const m = points.length, segCount = closed ? (m >= 3 ? m : 0) : (m >= 2 ? m - 1 : 0);
  const cumLen: number[] = [0], segs: SegRec[] = [];
  let minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < m; i++) { minZ = Math.min(minZ, points[i].z); maxZ = Math.max(maxZ, points[i].z); }
  for (let i = 0; i < segCount; i++) {
    const a = points[i], b = points[(i + 1) % m], len = a.distanceTo(b), s0 = cumLen[i], s1 = s0 + len;
    cumLen.push(s1);
    if (len > 1e-12) segs.push({ s0, s1, z0: a.z, z1: b.z, len });
  }
  return { closed, points, cumLen, L: cumLen[cumLen.length - 1] ?? 0, segs, minZ, maxZ };
}

function sublevelLength(contours: ContourData[], zCut: number, inclusive: boolean): number {
  let total = 0;
  for (const c of contours) {
    for (const { len, z0, z1 } of c.segs) {
      const zLo = z0 < z1 ? z0 : z1, zHi = z0 < z1 ? z1 : z0;
      if (zHi - zLo <= 1e-9) { if (inclusive ? zLo <= zCut : zLo < zCut) total += len; }
      else if (zCut >= zHi) total += len;
      else if (zCut > zLo) total += (len * (zCut - zLo)) / (zHi - zLo);
    }
  }
  return total;
}

function clipSegmentsBelow(segs: SegRec[], zCut: number, closed: boolean, L: number): RawSpan[] {
  const raw: RawSpan[] = [];
  for (const { s0, s1, z0, z1, len } of segs) {
    if (z0 <= zCut && z1 <= zCut) raw.push({ sStart: s0, sEnd: s1 });
    else if (z0 <= zCut || z1 <= zCut) {
      const sCross = s0 + Math.max(0, Math.min(1, (zCut - z0) / (z1 - z0))) * len;
      raw.push(z0 <= zCut ? { sStart: s0, sEnd: sCross } : { sStart: sCross, sEnd: s1 });
    }
  }
  if (raw.length === 0) return [];
  const merged: RawSpan[] = [{ ...raw[0] }];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    if (raw[i].sStart <= prev.sEnd + 1e-7) prev.sEnd = Math.max(prev.sEnd, raw[i].sEnd);
    else merged.push({ ...raw[i] });
  }
  if (closed && merged.length >= 2 && merged[0].sStart <= 1e-7 && merged[merged.length - 1].sEnd >= L - 1e-7) {
    const last = merged.pop()!;
    merged[0] = { sStart: last.sStart, sEnd: L + merged[0].sEnd };
  }
  return merged.filter((sp) => sp.sEnd - sp.sStart > 1e-7);
}

function sliceContourPieces(c: ContourData, sStart: number, sEnd: number): SegRec[] {
  const pieces: SegRec[] = [];
  const baseOff = c.closed ? Math.floor(sStart / c.L) * c.L : 0;
  for (const off of c.closed ? [baseOff, baseOff + c.L] : [0]) {
    for (const sg of c.segs) {
      const a0 = sg.s0 + off, a1 = sg.s1 + off;
      if (a1 <= sStart + 1e-12 || a0 >= sEnd - 1e-12) continue;
      const cs0 = Math.max(sStart, a0), cs1 = Math.min(sEnd, a1);
      if (cs1 - cs0 <= 1e-12) continue;
      const t0 = (cs0 - a0) / sg.len, t1 = (cs1 - a0) / sg.len;
      pieces.push({ s0: cs0, s1: cs1, z0: sg.z0 + (sg.z1 - sg.z0) * t0, z1: sg.z0 + (sg.z1 - sg.z0) * t1, len: cs1 - cs0 });
    }
  }
  return pieces;
}

function findLowestPlateauMid(c: ContourData, sStart: number, sEnd: number, flatEps: number): { sSeed: number; minZ: number } {
  const pieces = sliceContourPieces(c, sStart, sEnd);
  if (pieces.length === 0) return { sSeed: 0.5 * (sStart + sEnd), minZ: c.minZ };
  let minZ = Infinity;
  for (const p of pieces) minZ = Math.min(minZ, p.z0, p.z1);
  const isFullClosed = c.closed && sEnd - sStart >= c.L - 1e-5;
  const plateaus = clipSegmentsBelow(pieces, minZ + flatEps, isFullClosed, c.L);
  if (plateaus.length === 0) return { sSeed: 0.5 * (sStart + sEnd), minZ };
  let best = plateaus[0];
  for (let i = 1; i < plateaus.length; i++) {
    if (plateaus[i].sEnd - plateaus[i].sStart > best.sEnd - best.sStart + 1e-6) best = plateaus[i];
  }
  const mid = 0.5 * (best.sStart + best.sEnd);
  return { sSeed: isFullClosed ? wrapArc(mid, c.L) : Math.max(sStart, Math.min(sEnd, mid)), minZ };
}

function normInterval(c: ContourData, sStart: number, sEnd: number, sSeed: number, fullLoop?: boolean): WaterlineInterval {
  const shift = c.closed && c.L > 1e-5 ? Math.floor(sSeed / c.L) * c.L : 0;
  return { sStart: sStart - shift, sEnd: sEnd - shift, sSeed: sSeed - shift, ...(fullLoop ? { fullLoop: true } : {}) };
}

function finalizeSpan(c: ContourData, sp: RawSpan, flatEps: number): WaterlineInterval {
  if (c.closed && sp.sEnd - sp.sStart >= c.L - 1e-5) {
    const sSeed = c.maxZ - c.minZ < 1e-3 ? c.cumLen[findLexMinIndex(c.points)] : findLowestPlateauMid(c, 0, c.L, flatEps).sSeed;
    return normInterval(c, sSeed - 0.5 * c.L, sSeed + 0.5 * c.L, sSeed, true);
  }
  return normInterval(c, sp.sStart, sp.sEnd, findLowestPlateauMid(c, sp.sStart, sp.sEnd, flatEps).sSeed);
}

/** Solves exact Z-waterline sublevel-set arc-length intervals shared across all contours in an ROI. */
export function solveSharedZWaterlineIntervals(
  contours: ReadonlyArray<WaterlineContourInput>,
  wrapFraction: number,
): WaterlineInterval[][] {
  const out: WaterlineInterval[][] = contours.map(() => []);
  const wrap = Math.max(0, Math.min(1, wrapFraction ?? 1));
  if (contours.length === 0 || wrap <= 1e-6) return out;

  const data = contours.map(buildContourData);
  let Ltot = 0, zMinTot = Infinity, zMaxTot = -Infinity;
  for (const c of data) {
    if (c.L <= 1e-5) continue;
    Ltot += c.L; zMinTot = Math.min(zMinTot, c.minZ); zMaxTot = Math.max(zMaxTot, c.maxZ);
  }
  if (Ltot <= 1e-5 || !Number.isFinite(zMinTot)) return out;

  const zSpan = zMaxTot - zMinTot;
  const flatEps = Math.max(1e-3, Math.min(0.025, 0.005 * zSpan));

  if (wrap >= 1 - 1e-6) {
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      if (c.L <= 1e-5) continue;
      out[i] = c.closed
        ? [finalizeSpan(c, { sStart: 0, sEnd: c.L }, flatEps)]
        : [{ sStart: 0, sEnd: c.L, sSeed: c.maxZ - c.minZ < 1e-3 ? 0.5 * c.L : findLowestPlateauMid(c, 0, c.L, flatEps).sSeed }];
    }
    return out;
  }

  if (zSpan < 1e-3) {
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      if (c.L <= 1e-5) continue;
      const Wc = wrap * c.L, sSeed = c.closed ? c.cumLen[findLexMinIndex(c.points)] : 0.5 * c.L;
      out[i] = [{ sStart: sSeed - 0.5 * Wc, sEnd: sSeed + 0.5 * Wc, sSeed }];
    }
    return out;
  }

  const Wtot = wrap * Ltot;
  if (sublevelLength(data, zMinTot + flatEps, true) >= Wtot) {
    const plats: Array<{ ci: number; sp: RawSpan; len: number; minZ: number }> = [];
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      if (c.L <= 1e-5) continue;
      for (const sp of clipSegmentsBelow(c.segs, zMinTot + flatEps, c.closed, c.L)) {
        plats.push({ ci: i, sp, len: sp.sEnd - sp.sStart, minZ: findLowestPlateauMid(c, sp.sStart, sp.sEnd, flatEps).minZ });
      }
    }
    plats.sort((a, b) => (Math.abs(a.minZ - b.minZ) > 1e-4 ? a.minZ - b.minZ : b.len - a.len || a.ci - b.ci));
    for (let idx = 0, rem = Wtot; idx < plats.length && rem > 1e-6; ) {
      let end = idx + 1, grpLen = plats[idx].len;
      while (end < plats.length && Math.abs(plats[end].minZ - plats[idx].minZ) <= 1e-4) { grpLen += plats[end].len; end++; }
      const ratio = grpLen > rem ? rem / grpLen : 1;
      for (let g = idx; g < end; g++) {
        const p = plats[g], c = data[p.ci], take = p.len * ratio;
        if (take <= 1e-6) continue;
        const isFullFlatLoop = c.closed && p.len >= c.L - 1e-5;
        const sSeed = isFullFlatLoop ? c.cumLen[findLexMinIndex(c.points)] : 0.5 * (p.sp.sStart + p.sp.sEnd);
        out[p.ci].push(normInterval(c, sSeed - 0.5 * take, sSeed + 0.5 * take, sSeed, isFullFlatLoop && take >= c.L - 1e-5));
      }
      rem -= grpLen * ratio; idx = end;
    }
    for (const list of out) if (list.length > 1) list.sort((a, b) => a.sSeed - b.sSeed);
    return out;
  }

  let lo = zMinTot, hi = zMaxTot;
  for (let it = 0; it < 52; it++) { const mid = 0.5 * (lo + hi); if (sublevelLength(data, mid, true) < Wtot) lo = mid; else hi = mid; }
  const zStar = 0.5 * (lo + hi);
  const clipped = data.map((c) => (c.L > 1e-5 ? clipSegmentsBelow(c.segs, zStar + 1e-6, c.closed, c.L) : []));
  let sumLen = 0;
  for (const list of clipped) for (const sp of list) sumLen += sp.sEnd - sp.sStart;

  if (sumLen > Wtot + 1e-4) {
    let excess = sumLen - Wtot, totalSlack = 0;
    const items: Array<{ sp: RawSpan; leftMax: number; rightMax: number }> = [];
    for (let i = 0; i < data.length; i++) {
      for (const sp of clipped[i]) {
        const strict = clipSegmentsBelow(sliceContourPieces(data[i], sp.sStart, sp.sEnd), zStar - 1e-5, false, data[i].L);
        const lMax = strict.length === 0 ? 0.5 * (sp.sEnd - sp.sStart) : Math.max(0, strict[0].sStart - sp.sStart);
        const rMax = strict.length === 0 ? 0.5 * (sp.sEnd - sp.sStart) : Math.max(0, sp.sEnd - strict[strict.length - 1].sEnd);
        items.push({ sp, leftMax: lMax, rightMax: rMax }); totalSlack += lMax + rMax;
      }
    }
    if (totalSlack > 1e-6) {
      const frac = Math.min(1, excess / totalSlack);
      for (const it of items) { it.sp.sStart += it.leftMax * frac; it.sp.sEnd -= it.rightMax * frac; }
      excess = Math.max(0, excess - totalSlack * frac);
    }
    if (excess > 1e-4) {
      for (let i = 0; i < data.length; i++) clipped[i] = data[i].L > 1e-5 ? clipSegmentsBelow(data[i].segs, zStar - 1e-5, data[i].closed, data[i].L) : [];
    }
  }

  for (let i = 0; i < data.length; i++) {
    for (const sp of clipped[i]) if (sp.sEnd - sp.sStart > 1e-6) out[i].push(finalizeSpan(data[i], sp, flatEps));
    if (out[i].length > 1) out[i].sort((a, b) => a.sSeed - b.sSeed);
  }
  return out;
}
