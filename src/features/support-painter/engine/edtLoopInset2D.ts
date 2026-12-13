export type Point3Tuple = [number, number, number];
export type Loop2DWithZ = Point3Tuple[];

export interface EdtLoopInsetOptions {
  cellSizeMm?: number;
  maxPixels?: number;
  simplifyTolMm?: number;
  thinRibbonFactor?: number;
  strictDropIfCollapsed?: boolean;
}

/** Exact O(W * H) 2D Meijster squared Euclidean Distance Transform to nearest void (`0`) pixel. */
export function meijster2DSqToVoid(mask: Uint8Array, w: number, h: number): Int32Array {
  const INF = w + h + 1;
  const g = new Int32Array(w * h);

  for (let x = 0; x < w; x++) {
    g[x] = mask[x] === 0 ? 0 : INF;
    for (let y = 1; y < h; y++) {
      const idx = y * w + x;
      g[idx] = mask[idx] === 0 ? 0 : Math.min(INF, g[idx - w] + 1);
    }
    for (let y = h - 2; y >= 0; y--) {
      const idx = y * w + x;
      if (g[idx + w] + 1 < g[idx]) g[idx] = g[idx + w] + 1;
    }
  }

  const dtSq = new Int32Array(w * h);
  const s = new Int32Array(w);
  const t = new Int32Array(w);
  const f = (x: number, i: number, gi: number) => (x - i) * (x - i) + gi * gi;
  const sep = (i: number, u: number, gi: number, gu: number) =>
    Math.floor((u * u - i * i + gu * gu - gi * gi) / (2 * (u - i)));

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    let q = 0;
    s[0] = 0;
    t[0] = 0;
    for (let u = 1; u < w; u++) {
      const gu = g[rowOff + u];
      while (q >= 0 && f(t[q], s[q], g[rowOff + s[q]]) > f(t[q], u, gu)) q--;
      if (q < 0) {
        q = 0; s[0] = u; t[0] = 0;
      } else {
        const wSep = 1 + sep(s[q], u, g[rowOff + s[q]], gu);
        if (wSep < w) { q++; s[q] = u; t[q] = wSep; }
      }
    }
    for (let u = w - 1; u >= 0; u--) {
      dtSq[rowOff + u] = f(u, s[q], g[rowOff + s[q]]);
      if (u === t[q]) q--;
    }
  }
  return dtSq;
}

/** Twice the signed 2D area of a closed polygon loop (positive = CCW, negative = CW). */
export function signedArea2DLoop(ring: ReadonlyArray<readonly [number, number, number]>): number {
  let sum = 0;
  for (let i = 0, m = ring.length; i < m; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % m];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

/** Even-odd ray-casting point-in-polygon check in 2D XY plane. */
export function pointInPolygon2D(
  px: number,
  py: number,
  ring: ReadonlyArray<readonly [number, number, number]>,
): boolean {
  let inside = false;
  for (let i = 0, m = ring.length, j = m - 1; i < m; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if ((yi > py) !== (yj > py) && px < xi + ((py - yi) * (xj - xi)) / (yj - yi)) inside = !inside;
  }
  return inside;
}

/** Closed-loop Ramer-Douglas-Peucker simplification preserving area and topology. */
export function simplifyClosedLoop2D(ring: Loop2DWithZ, tolMm: number): Loop2DWithZ {
  const n = ring.length;
  if (n <= 4 || tolMm <= 0) return ring;
  const tolSq = tolMm * tolMm;

  const perpDistSq = (p: Point3Tuple, a: Point3Tuple, b: Point3Tuple): number => {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    if (l2 <= 1e-12) return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
    const cross = (p[0] - a[0]) * dy - (p[1] - a[1]) * dx;
    return (cross * cross) / l2;
  };

  const rdp = (pts: Loop2DWithZ, start: number, end: number, keep: Uint8Array) => {
    if (end <= start + 1) return;
    let bestIdx = start, bestD2 = -1;
    for (let i = start + 1; i < end; i++) {
      const d2 = perpDistSq(pts[i], pts[start], pts[end]);
      if (d2 > bestD2) { bestD2 = d2; bestIdx = i; }
    }
    if (bestD2 > tolSq) {
      keep[bestIdx] = 1;
      rdp(pts, start, bestIdx, keep);
      rdp(pts, bestIdx, end, keep);
    }
  };

  const mid = Math.floor(n / 2);
  const keep1 = new Uint8Array(mid + 1);
  keep1[0] = 1; keep1[mid] = 1;
  rdp(ring, 0, mid, keep1);

  const second = [...ring.slice(mid), ring[0]];
  const keep2 = new Uint8Array(second.length);
  keep2[0] = 1; keep2[second.length - 1] = 1;
  rdp(second, 0, second.length - 1, keep2);

  const out: Loop2DWithZ = [];
  for (let i = 0; i <= mid; i++) if (keep1[i]) out.push(ring[i]);
  for (let i = 1; i < second.length - 1; i++) if (keep2[i]) out.push(second[i]);
  return out.length >= 3 && Math.abs(signedArea2DLoop(out)) > 1e-6 ? out : ring;
}

/** Canonicalizes winding (CCW outer, CW holes), lexicographic start vertex, and area order. */
export function canonicalizeLoops2D(loops: Loop2DWithZ[]): Loop2DWithZ[] {
  const valid = loops.filter((r) => r.length >= 3 && Math.abs(signedArea2DLoop(r)) > 1e-8);
  if (valid.length === 0) return [];
  const areas = valid.map(signedArea2DLoop);

  const out = valid.map((ring, i) => {
    const absI = Math.abs(areas[i]);
    let depth = 0;
    for (let j = 0; j < valid.length; j++) {
      if (i !== j && Math.abs(areas[j]) > absI && pointInPolygon2D(ring[0][0], ring[0][1], valid[j])) depth++;
    }
    const wantCcw = (depth & 1) === 0;
    const copy = ((wantCcw && areas[i] < 0) || (!wantCcw && areas[i] > 0)) ? [...ring].reverse() : [...ring];
    let minIdx = 0;
    for (let k = 1; k < copy.length; k++) {
      const a = copy[k], b = copy[minIdx];
      if (a[1] < b[1] || (a[1] === b[1] && (a[0] < b[0] || (a[0] === b[0] && a[2] < b[2])))) minIdx = k;
    }
    return minIdx === 0 ? copy : [...copy.slice(minIdx), ...copy.slice(0, minIdx)];
  });

  out.sort((a, b) => {
    const diff = Math.abs(signedArea2DLoop(b)) - Math.abs(signedArea2DLoop(a));
    if (Math.abs(diff) > 1e-9) return diff;
    if (a[0][1] !== b[0][1]) return a[0][1] - b[0][1];
    if (a[0][0] !== b[0][0]) return a[0][0] - b[0][0];
    return a[0][2] - b[0][2];
  });
  return out;
}

/**
 * Miter-free 2D EDT level-set inset for closed perimeter loops (outer + holes) with
 * `360,000`-pixel cap, `0.55 * maxNegPhi` thin-ribbon preservation, Z interpolation, and RDP.
 */
export function insetLoopsByEdt2D(
  loops: Loop2DWithZ[],
  extraInsetMm: number,
  options: EdtLoopInsetOptions = {},
): Loop2DWithZ[] {
  if (!loops || loops.length === 0 || !(extraInsetMm > 1e-6)) return loops;

  const maxPixels = options.maxPixels ?? 360_000;
  const simplifyTolMm = options.simplifyTolMm ?? 0.015;
  const thinRibbonFactor = options.thinRibbonFactor ?? 0.55;
  const strictDrop = options.strictDropIfCollapsed ?? false;
  const allowOuterFallback = !strictDrop && extraInsetMm < 0.5;

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, fallbackZ = 0;
  const segments: Array<[number, number, number, number, number, number]> = [];
  for (const lp of loops) {
    if (lp.length < 3) continue;
    fallbackZ = lp[0][2];
    for (let i = 0; i < lp.length; i++) {
      const a = lp[i], b = lp[(i + 1) % lp.length];
      if (a[0] < minX) minX = a[0]; if (a[0] > maxX) maxX = a[0];
      if (a[1] < minY) minY = a[1]; if (a[1] > maxY) maxY = a[1];
      segments.push([a[0], a[1], a[2], b[0], b[1], b[2]]);
    }
  }
  if (segments.length === 0 || !Number.isFinite(minX)) return allowOuterFallback ? loops : [];

  const spanX = Math.max(0, maxX - minX);
  const spanY = Math.max(0, maxY - minY);
  let cellH = options.cellSizeMm ?? 0.05;
  const estPixels = (Math.ceil(spanX / cellH) + 4) * (Math.ceil(spanY / cellH) + 4);
  if (estPixels > maxPixels) cellH *= Math.sqrt(estPixels / maxPixels);

  const w = Math.max(1, Math.ceil(spanX / cellH)) + 4;
  const hGrid = Math.max(1, Math.ceil(spanY / cellH)) + 4;
  const originX = 0.5 * (minX + maxX) - w * 0.5 * cellH;
  const originY = 0.5 * (minY + maxY) - hGrid * 0.5 * cellH;

  const mask = new Uint8Array(w * hGrid);
  const xs: number[] = [];
  let filledAny = false;
  for (let iy = 0; iy < hGrid; iy++) {
    const y = originY + (iy + 0.5) * cellH;
    xs.length = 0;
    for (let si = 0; si < segments.length; si++) {
      const seg = segments[si];
      if ((seg[1] > y) !== (seg[4] > y)) xs.push(seg[0] + ((y - seg[1]) * (seg[3] - seg[0])) / (seg[4] - seg[1]));
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const rowOff = iy * w;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const ix0 = Math.max(1, Math.ceil((xs[k] - originX) / cellH - 0.5));
      const ix1 = Math.min(w - 2, Math.floor((xs[k + 1] - originX) / cellH - 0.5));
      for (let ix = ix0; ix <= ix1; ix++) { mask[rowOff + ix] = 1; filledAny = true; }
    }
  }
  if (!filledAny) return allowOuterFallback ? loops : [];

  const dtSq = meijster2DSqToVoid(mask, w, hGrid);
  const halfH = 0.5 * cellH;
  const phiRaw = new Float32Array(w * hGrid);
  let maxNegPhi = 0;
  for (let i = 0; i < w * hGrid; i++) {
    const p = dtSq[i] === 0 ? halfH : -cellH * (Math.sqrt(dtSq[i]) - 0.5);
    phiRaw[i] = p;
    if (-p > maxNegPhi) maxNegPhi = -p;
  }
  if (maxNegPhi <= 0 || (strictDrop && maxNegPhi <= extraInsetMm + 1e-5)) return allowOuterFallback ? loops : [];

  const interpZ = (wx: number, wy: number): number => {
    let bestD2 = Infinity, bestZ = fallbackZ;
    for (let si = 0; si < segments.length; si++) {
      const seg = segments[si];
      const dx = seg[3] - seg[0], dy = seg[4] - seg[1], l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((wx - seg[0]) * dx + (wy - seg[1]) * dy) / l2)) : 0;
      const d2 = (wx - (seg[0] + t * dx)) ** 2 + (wy - (seg[1] + t * dy)) ** 2;
      if (d2 < bestD2) { bestD2 = d2; bestZ = seg[2] + t * (seg[5] - seg[2]); }
    }
    return bestZ;
  };

  const extractAt = (dOffset: number): Loop2DWithZ[] => {
    const nextEdge = new Map<number, number>();
    const edgePos = new Map<number, Point3Tuple>();
    const hKey = (x: number, y: number) => (y * w + x) * 2;
    const vKey = (x: number, y: number) => (y * w + x) * 2 + 1;

    const evalPos = (key: number): Point3Tuple => {
      const isV = (key & 1) === 1;
      const cell = (key - (isV ? 1 : 0)) / 2;
      const x = cell % w, y = Math.floor(cell / w);
      const va = phiRaw[y * w + x] + dOffset;
      const vb = (isV ? phiRaw[(y + 1) * w + x] : phiRaw[y * w + x + 1]) + dOffset;
      const denom = vb - va;
      const t = Math.abs(denom) > 1e-9 ? Math.max(0, Math.min(1, -va / denom)) : 0.5;
      const wx = originX + (x + 0.5 + (isV ? 0 : t)) * cellH;
      const wy = originY + (y + 0.5 + (isV ? t : 0)) * cellH;
      return [wx, wy, interpZ(wx, wy)];
    };

    const addSeg = (a: number, b: number) => {
      nextEdge.set(a, b);
      if (!edgePos.has(a)) edgePos.set(a, evalPos(a));
      if (!edgePos.has(b)) edgePos.set(b, evalPos(b));
    };

    for (let cyIdx = 0; cyIdx < hGrid - 1; cyIdx++) {
      const r0 = cyIdx * w, r1 = (cyIdx + 1) * w;
      for (let cxIdx = 0; cxIdx < w - 1; cxIdx++) {
        const v0 = phiRaw[r0 + cxIdx] + dOffset, v1 = phiRaw[r0 + cxIdx + 1] + dOffset;
        const v2 = phiRaw[r1 + cxIdx + 1] + dOffset, v3 = phiRaw[r1 + cxIdx] + dOffset;
        const m = (v0 < 0 ? 1 : 0) | (v1 < 0 ? 2 : 0) | (v2 < 0 ? 4 : 0) | (v3 < 0 ? 8 : 0);
        if (m === 0 || m === 15) continue;
        const eBot = hKey(cxIdx, cyIdx), eRight = vKey(cxIdx + 1, cyIdx);
        const eTop = hKey(cxIdx, cyIdx + 1), eLeft = vKey(cxIdx, cyIdx);
        switch (m) {
          case 1: addSeg(eBot, eLeft); break;
          case 2: addSeg(eRight, eBot); break;
          case 3: addSeg(eRight, eLeft); break;
          case 4: addSeg(eTop, eRight); break;
          case 5:
            if (0.25 * (v0 + v1 + v2 + v3) < 0) { addSeg(eBot, eRight); addSeg(eTop, eLeft); }
            else { addSeg(eBot, eLeft); addSeg(eTop, eRight); }
            break;
          case 6: addSeg(eTop, eBot); break;
          case 7: addSeg(eTop, eLeft); break;
          case 8: addSeg(eLeft, eTop); break;
          case 9: addSeg(eBot, eTop); break;
          case 10:
            if (0.25 * (v0 + v1 + v2 + v3) < 0) { addSeg(eLeft, eBot); addSeg(eRight, eTop); }
            else { addSeg(eRight, eBot); addSeg(eLeft, eTop); }
            break;
          case 11: addSeg(eRight, eTop); break;
          case 12: addSeg(eLeft, eRight); break;
          case 13: addSeg(eBot, eRight); break;
          case 14: addSeg(eLeft, eBot); break;
        }
      }
    }

    if (nextEdge.size === 0) return [];
    const keys = Array.from(nextEdge.keys()).sort((a, b) => a - b);
    const visited = new Set<number>();
    const extracted: Loop2DWithZ[] = [];
    for (const start of keys) {
      if (visited.has(start)) continue;
      const ring: Loop2DWithZ = [];
      let cur = start;
      for (let steps = 0; !visited.has(cur) && steps < keys.length + 2; steps++) {
        visited.add(cur);
        const pos = edgePos.get(cur);
        const prev = ring.length > 0 ? ring[ring.length - 1] : null;
        if (pos && (!prev || (pos[0] - prev[0]) ** 2 + (pos[1] - prev[1]) ** 2 > 1e-10)) ring.push(pos);
        const nxt = nextEdge.get(cur);
        if (nxt === undefined || nxt === start) break;
        cur = nxt;
      }
      if (ring.length >= 2 && (ring[0][0] - ring[ring.length - 1][0]) ** 2 + (ring[0][1] - ring[ring.length - 1][1]) ** 2 <= 1e-10) {
        ring.pop();
      }
      if (ring.length >= 3) extracted.push(ring);
    }
    return extracted;
  };

  const thinDEff = Math.min(extraInsetMm, thinRibbonFactor * maxNegPhi);
  const dEff = maxNegPhi <= extraInsetMm + 1e-5 ? thinDEff : extraInsetMm;
  let extracted = extractAt(dEff);
  if (extracted.length === 0 && !strictDrop && dEff > thinDEff + 1e-6) extracted = extractAt(thinDEff);
  if (extracted.length === 0) return allowOuterFallback ? loops : [];

  let canonical = canonicalizeLoops2D(extracted);
  canonical = canonicalizeLoops2D(canonical.map((r) => simplifyClosedLoop2D(r, simplifyTolMm)));
  return canonical.length > 0 ? canonical : (allowOuterFallback ? loops : []);
}
