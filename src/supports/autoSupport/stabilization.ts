import * as THREE from 'three';
import { convexHull2d } from '@/supports/Rafts/Crenelated/geometry/convexHull2d';
import { measurePoseStability, needsToppleCoverage, posedPositions, type PoseStability } from './poseStability';
import { meshGeometryPoseKey } from './meshAnalysisKey';

/**
 * Stabilization: a model that prints fine on its own can still fail because
 * nothing holds it — a corner resting on a point, or a long edge on a line.
 * Formation overhang detection never sees these (the faces are steep enough
 * to print), so a separate pass scores how the oriented mesh bears on the
 * build plate and emits anchor contacts along the low edge skeleton to
 * broaden a deficient base.
 *
 * Pure geometry, deterministic: welded edge graph + bearing hull + surface
 * centroid, then teeth sampled along every low edge at fixed spacing. No RNG,
 * no slicing.
 *
 * The verdict is also logged (see `logVerdict`) so it can be diffed against
 * the Rust topple report on real models — that report computes the moment the
 * thresholds here stand in for.
 */

/** Low surface within this height of the minimum counts as the bearing locus. */
const BEARING_BAND_MM = 2.0;
/** A projected bearing hull smaller than this (mm²) is a point/edge/sliver —
 *  unstable regardless of where the centroid sits. */
const MIN_BEARING_AREA_MM2 = 4.0;
/** The projected centroid may sit up to this far outside the bearing hull
 *  before the pose is declared unstable. */
const MARGIN_MM = 2.0;
/** Tooth spacing (mm) along the low edges. */
const SPACING_MM = 2.5;
/** Most anchors one run emits. Generous enough that a tall blade keeps both a
 *  dense bottom line and buttresses up its long edges (two 60mm edges fully
 *  toothed is ~48). */
const MAX_ANCHORS = 48;
/** When the part already rests on a low edge, flank teeth climb only this far
 *  up the faces (mm) — enough to brace sideways without climbing the part. */
const FLANK_RISE_MM = 4.0;
/** When the part rests on a lone point (no bearing edge), teeth climb the
 *  radiating edges this far (mm) to reach the widest base points. */
const CORNER_RISE_MM = 12.0;
/** Buttresses/flanks also climb a fraction of the part's height up the rising
 *  edges, so a tall blade on its edge gets braced partway up instead of only
 *  at the base. */
const BUTTRESS_HEIGHT_FRACTION = 0.35;
/** Hard cap on how far any anchor climbs above the base (mm). */
const MAX_RISE_MM = 30.0;
/** Above this many vertices, skip the pass entirely (memory/latency guard). */
const VERT_CAP = 3_000_000;
/** Spacing (mm) between buttress teeth along a rising edge. A buttress is a
 *  structural member, not a contact line: the base line needs the dense 2.5mm
 *  to be continuous, a brace only needs to be there. Without this a 50mm face
 *  gets twenty teeth a side and reads as a carpet. */
const BUTTRESS_SPACING_MM = 8.0;

export interface StabilizationAnchor {
    x: number;
    y: number;
    z: number;
}

/**
 * Compute stabilization anchors for a mesh (matrixWorld must be current).
 * Returns an empty array when the pose is stable — the common case, so a
 * flat-printed model changes nothing.
 */
const stabilizationAnchorCache = new WeakMap<THREE.Mesh, Map<string, StabilizationAnchor[]>>();

export interface StabilizationAnchorOptions {
    hasRaft?: boolean;
    toppleCoverageNeeded?: boolean;
    plateZMm?: number;
    assumeDroppedToPlate?: boolean;
    poseStability?: PoseStability | null;
    /** Base tooth spacing; absent keeps the engine's fixed spacing. */
    spacingMm?: number;
    /** Flank tooth spacing; absent keeps the engine's fixed spacing. */
    buttressSpacingMm?: number;
}

function stabilizationAnchorCacheKey(mesh: THREE.Mesh, options: StabilizationAnchorOptions): string {
    return [
        meshGeometryPoseKey(mesh),
        options.hasRaft === true ? 1 : 0,
        options.toppleCoverageNeeded === undefined ? 'u' : options.toppleCoverageNeeded ? 1 : 0,
        options.plateZMm ?? 0,
        options.assumeDroppedToPlate === true ? 1 : 0,
        options.spacingMm ?? 'default',
        options.buttressSpacingMm ?? 'default',
    ].join('|');
}

export function computeStabilizationAnchors(
    mesh: THREE.Mesh,
    options: StabilizationAnchorOptions = {},
): StabilizationAnchor[] {
    const cacheKey = stabilizationAnchorCacheKey(mesh, options);
    let bucket = stabilizationAnchorCache.get(mesh);
    const cached = bucket?.get(cacheKey);
    if (cached) return cached;
    const computed = computeStabilizationAnchorsUncached(mesh, options);
    if (!bucket) {
        bucket = new Map();
        stabilizationAnchorCache.set(mesh, bucket);
    }
    bucket.set(cacheKey, computed);
    return computed;
}

function computeStabilizationAnchorsUncached(
    mesh: THREE.Mesh,
    options: StabilizationAnchorOptions = {},
): StabilizationAnchor[] {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const posAttr = geometry.getAttribute('position');
    if (!posAttr || posAttr.itemSize !== 3 || posAttr.count < 3 || posAttr.count > VERT_CAP) return [];
    const positions = posAttr.array as ArrayLike<number>;
    const indexAttr = geometry.getIndex();
    const index = indexAttr ? (indexAttr.array as ArrayLike<number>) : null;
    const triCount = index ? Math.floor(indexAttr!.count / 3) : Math.floor(posAttr.count / 3);
    if (triCount <= 0) return [];

    const e = mesh.matrixWorld.elements;
    const e0 = e[0], e1 = e[1], e2 = e[2];
    const e4 = e[4], e5 = e[5], e6 = e[6];
    const e8 = e[8], e9 = e[9], e10 = e[10];
    const e12 = e[12], e13 = e[13], e14 = e[14];
    const toX = (x: number, y: number, z: number): number => e0 * x + e4 * y + e8 * z + e12;
    const toY = (x: number, y: number, z: number): number => e1 * x + e5 * y + e9 * z + e13;
    const toZ = (x: number, y: number, z: number): number => e2 * x + e6 * y + e10 * z + e14;

    // Pass 1 (lightweight, zero string/graph allocations): bounds, XY area-weighted centroid.
    let zMin = Infinity;
    let zMax = -Infinity;
    let comX = 0;
    let comY = 0;
    let totalArea = 0;
    for (let t = 0; t < triCount; t++) {
        const ia = (index ? index[t * 3] : t * 3) * 3;
        const ib = (index ? index[t * 3 + 1] : t * 3 + 1) * 3;
        const ic = (index ? index[t * 3 + 2] : t * 3 + 2) * 3;

        const rx = positions[ib] - positions[ia];
        const ry = positions[ib + 1] - positions[ia + 1];
        const rz = positions[ib + 2] - positions[ia + 2];
        const sx = positions[ic] - positions[ia];
        const sy = positions[ic + 1] - positions[ia + 1];
        const sz = positions[ic + 2] - positions[ia + 2];
        const nx = ry * sz - rz * sy;
        const ny = rz * sx - rx * sz;
        const nz = rx * sy - ry * sx;
        if (nx * nx + ny * ny + nz * nz <= 0) continue;

        const pax = positions[ia], pay = positions[ia + 1], paz = positions[ia + 2];
        const pbx = positions[ib], pby = positions[ib + 1], pbz = positions[ib + 2];
        const pcx = positions[ic], pcy = positions[ic + 1], pcz = positions[ic + 2];

        const az = toZ(pax, pay, paz);
        const bz = toZ(pbx, pby, pbz);
        const cz = toZ(pcx, pcy, pcz);
        if (az < zMin) zMin = az;
        if (bz < zMin) zMin = bz;
        if (cz < zMin) zMin = cz;
        if (az > zMax) zMax = az;
        if (bz > zMax) zMax = bz;
        if (cz > zMax) zMax = cz;

        const ax = toX(pax, pay, paz);
        const ay = toY(pax, pay, paz);
        const bx = toX(pbx, pby, pbz);
        const by = toY(pbx, pby, pbz);
        const cx = toX(pcx, pcy, pcz);
        const cy = toY(pcx, pcy, pcz);
        const area = Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / 2;
        if (area <= 0) continue;
        totalArea += area;
        comX += area * (ax + bx + cx) / 3;
        comY += area * (ay + by + cy) / 3;
    }
    if (!Number.isFinite(zMin)) return [];
    if (totalArea > 0) {
        comX /= totalArea;
        comY /= totalArea;
    }

    // Bearing locus: projected hull of the low surface, gated on direct plate
    // contact unless the caller explicitly evaluates a dropped-to-plate pose (S-A3).
    const plateZMm = options.plateZMm ?? 0;
    const hasDirectPlateBearing = options.assumeDroppedToPlate === true || zMin <= plateZMm + 0.10;
    const bearing: THREE.Vector2[] = [];
    if (hasDirectPlateBearing) {
        const bearingSeen = new Set<number>();
        const bandLimit = zMin + BEARING_BAND_MM;
        for (let t = 0; t < triCount; t++) {
            const ia = (index ? index[t * 3] : t * 3) * 3;
            const ib = (index ? index[t * 3 + 1] : t * 3 + 1) * 3;
            const ic = (index ? index[t * 3 + 2] : t * 3 + 2) * 3;

            const rx = positions[ib] - positions[ia];
            const ry = positions[ib + 1] - positions[ia + 1];
            const rz = positions[ib + 2] - positions[ia + 2];
            const sx = positions[ic] - positions[ia];
            const sy = positions[ic + 1] - positions[ia + 1];
            const sz = positions[ic + 2] - positions[ia + 2];
            const nx = ry * sz - rz * sy;
            const ny = rz * sx - rx * sz;
            const nz = rx * sy - ry * sx;
            if (nx * nx + ny * ny + nz * nz <= 0) continue;

            for (let k = 0; k < 3; k++) {
                const li = k === 0 ? ia : k === 1 ? ib : ic;
                const px = positions[li], py = positions[li + 1], pz = positions[li + 2];
                const wz = toZ(px, py, pz);
                if (wz > bandLimit) continue;
                const wx = toX(px, py, pz);
                const wy = toY(px, py, pz);
                const key = (Math.round(wx * 2) + 32768) * 65536 + (Math.round(wy * 2) + 32768);
                if (!bearingSeen.has(key)) {
                    bearingSeen.add(key);
                    bearing.push(new THREE.Vector2(wx, wy));
                }
            }
        }
    }
    const hull = convexHull2d(bearing);
    const bearingAreaMm2 = hull.length >= 3 ? hullArea(hull) : 0;
    const depthMm = centroidDepth(comX, comY, hull);
    let stanceX = comX;
    let stanceY = comY;
    if (hull.length >= 3 && bearingAreaMm2 > 1e-9) {
        let area2 = 0;
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < hull.length; i++) {
            const p = hull[i];
            const q = hull[(i + 1) % hull.length];
            const cross = p.x * q.y - q.x * p.y;
            area2 += cross;
            sx += (p.x + q.x) * cross;
            sy += (p.y + q.y) * cross;
        }
        stanceX = sx / (3 * area2);
        stanceY = sy / (3 * area2);
    } else if (hull.length > 0) {
        let sx = 0;
        let sy = 0;
        for (const p of hull) {
            sx += p.x;
            sy += p.y;
        }
        stanceX = sx / hull.length;
        stanceY = sy / hull.length;
    }

    const poseStability = options.poseStability ?? measurePoseStability(
        posedPositions(mesh),
        (indexAttr ? (indexAttr.array as ArrayLike<number>) : null),
        0,
        0,
        undefined,
        options.hasRaft === true,
    );
    const standsOnBase = hull.length >= 3 && bearingAreaMm2 >= MIN_BEARING_AREA_MM2 && depthMm >= -MARGIN_MM;
    const needsTopple = options.toppleCoverageNeeded ?? needsToppleCoverage(poseStability);
    if (standsOnBase && !needsTopple) {
        logVerdict('stable', 0, bearingAreaMm2, depthMm);
        return [];
    }

    // Pass 2 (unstable only, Z-clipped, zero string allocations):
    // weld vertices and collect only bearing + climb edges below `riseCap`.
    const partHeight = zMax - zMin;
    const zClip = zMin + Math.max(MAX_RISE_MM, poseStability.dragTopMm, partHeight * BUTTRESS_HEIGHT_FRACTION) + BEARING_BAND_MM + 1.0;
    const weld = new Map<bigint, number>();
    const vx: number[] = [];
    const vy: number[] = [];
    const vz: number[] = [];
    const edgeSet = new Set<number>();
    const bearingEdges: Array<[number, number]> = [];
    const climbEdges: Array<[number, number]> = [];
    const EDGE_STRIDE = 67_108_864; // 2^26, safe in IEEE-754 integers up to 2^26 verts

    const vertexAt = (wx: number, wy: number, wz: number): number => {
        const qx = BigInt(Math.round(wx * 1e4) + 33_554_432);
        const qy = BigInt(Math.round(wy * 1e4) + 33_554_432);
        const qz = BigInt(Math.round(wz * 1e4) + 33_554_432);
        const key = (qx << 42n) | (qy << 21n) | qz;
        let id = weld.get(key);
        if (id === undefined) {
            id = vx.length;
            weld.set(key, id);
            vx.push(wx);
            vy.push(wy);
            vz.push(wz);
        }
        return id;
    };
    const isBearingZ = (z: number): boolean => z - zMin <= BEARING_BAND_MM;
    const link = (a: number, b: number): void => {
        if (a === b) return;
        const ba = isBearingZ(vz[a]);
        const bb = isBearingZ(vz[b]);
        if (!ba && !bb) return;
        const lo = a < b ? a : b;
        const hi = a < b ? b : a;
        const key = lo * EDGE_STRIDE + hi;
        if (edgeSet.has(key)) return;
        edgeSet.add(key);
        if (ba && bb) bearingEdges.push([lo, hi]);
        else climbEdges.push([lo, hi]);
    };

    for (let t = 0; t < triCount; t++) {
        const ia = (index ? index[t * 3] : t * 3) * 3;
        const ib = (index ? index[t * 3 + 1] : t * 3 + 1) * 3;
        const ic = (index ? index[t * 3 + 2] : t * 3 + 2) * 3;

        const pax = positions[ia], pay = positions[ia + 1], paz = positions[ia + 2];
        const pbx = positions[ib], pby = positions[ib + 1], pbz = positions[ib + 2];
        const pcx = positions[ic], pcy = positions[ic + 1], pcz = positions[ic + 2];
        const az = toZ(pax, pay, paz);
        const bz = toZ(pbx, pby, pbz);
        const cz = toZ(pcx, pcy, pcz);
        if (az > zClip && bz > zClip && cz > zClip) continue;

        const rx = pbx - pax;
        const ry = pby - pay;
        const rz = pbz - paz;
        const sx = pcx - pax;
        const sy = pcy - pay;
        const sz = pcz - paz;
        const nx = ry * sz - rz * sy;
        const ny = rz * sx - rx * sz;
        const nz = rx * sy - ry * sx;
        if (nx * nx + ny * ny + nz * nz <= 0) continue;

        const a = vertexAt(toX(pax, pay, paz), toY(pax, pay, paz), az);
        const b = vertexAt(toX(pbx, pby, pbz), toY(pbx, pby, pbz), bz);
        const c = vertexAt(toX(pcx, pcy, pcz), toY(pcx, pcy, pcz), cz);
        link(a, b);
        link(b, c);
        link(c, a);
    }

    // Climb the rising edges to where the moment actually acts. The report's
    // moment-weighted drag height is the lever the toppling turns on, and a
    // brace only resists once it reaches that height — so the old
    // "0.35 × height, capped at 30mm" guess is replaced by the measured reach
    // when the pose leans hard enough to have one. A short cube keeps short
    // flanks, a tall blade gets buttresses up to its drag.
    const baseRise = bearingEdges.length > 0 ? FLANK_RISE_MM : CORNER_RISE_MM;
    // Measured reach wins when the pose drags: the moment peaks at the top of
    // the highest dragging face, so a brace that stops short of it resists
    // nothing there. The old fraction-and-cap only stands in when there is no
    // drag to measure.
    const riseCap =
        poseStability.dragTopMm > 0
            ? Math.min(partHeight, Math.max(baseRise, poseStability.dragTopMm))
            : Math.min(MAX_RISE_MM, Math.max(baseRise, partHeight * BUTTRESS_HEIGHT_FRACTION));

    // Half-spacing XY cell: teeth on a 45° climb edge sit ~1.77mm apart in XY
    // (2.5mm along the edge), so a full-spacing cell would merge consecutive
    // teeth on the SAME edge, not just the near-duplicates from parallel edges.
    const spacingMm = options.spacingMm ?? SPACING_MM;
    const buttressSpacingMm = options.buttressSpacingMm ?? BUTTRESS_SPACING_MM;
    const cell = spacingMm * 0.5;
    // Rank, then keep: 0 = the bearing line (the stance — always first, it is
    // what broadens the base), 1 = a brace on the side the part lifts (the
    // longest lever from the tipping edge), 2 = the rest. The anchor cap then
    // spends its budget where the toppling is actually resisted instead of
    // spreading it evenly around the part.
    interface Tooth extends StabilizationAnchor {
        tier: number;
    }
    const best = new Map<string, Tooth>();
    const put = (x: number, y: number, z: number, tier: number): void => {
        const key = `${Math.round(x / cell)},${Math.round(y / cell)}`;
        const existing = best.get(key);
        const tooth = { x, y, z, tier };
        // One contact per XY cell: the placement cannot put two trunks in the
        // same spot, so the cell keeps whichever tooth is worth more — and
        // "lowest wins" would hand every cell to the base line and leave a
        // leaning part braced only at its foot.
        if (!existing || betterThan(tooth, existing)) best.set(key, tooth);
    };
    // The drag pushes the part over the edge on `pushDirDeg`; the material that
    // lifts is on the far side of the bearing stance. Azimuth 0 = +X, 90 = +Y.
    const tensionRad = ((poseStability.pushDirDeg + 180) * Math.PI) / 180;
    const tensionX = Math.cos(tensionRad);
    const tensionY = Math.sin(tensionRad);
    const tensionSide = (id: number): boolean =>
        (vx[id] - stanceX) * tensionX + (vy[id] - stanceY) * tensionY > 1e-3;
    const emitEdge = (a: number, b: number, cap: number, spacing: number, tier: number): void => {
        const lo = vz[a] <= vz[b] ? a : b;
        const hi = lo === a ? b : a;
        const lx = vx[lo];
        const ly = vy[lo];
        const lz = vz[lo];
        const hx = vx[hi];
        const hy = vy[hi];
        const hz = vz[hi];
        if (lz - zMin > cap) return;
        const len = Math.hypot(hx - lx, hy - ly, hz - lz);
        if (len <= 1e-9) return;
        const steps = Math.floor(len / spacing);
        for (let k = 0; k <= steps; k++) {
            const t = (k * spacing) / len;
            const z = lz + (hz - lz) * t;
            if (z - zMin > cap + 1e-9) break;
            put(lx + (hx - lx) * t, ly + (hy - ly) * t, z, tier);
        }
    };
    // What a tooth is worth. A support's resistance is its tip: a tip at 38mm
    // holds the part at every height below it, a tip at 8mm holds nothing above
    // 8mm — so among braces, higher is better. The tension side beats the far
    // side, and a brace beats a base-line tooth, because on a thin part they
    // compete for the same XY cells (every contact on a 2mm-thick plank is
    // within the placement's own 3mm "already supported" radius) and only one
    // of them can exist there. The base line is a continuous contact, so losing
    // a tooth to a brace costs it nothing; losing a brace to a tooth costs the
    // part its reach.
    const worth = (t: Tooth): number => (t.tier === 1 ? 0 : t.tier === 0 ? 1 : 2);
    const byRank = (a: Tooth, b: Tooth): number =>
        worth(a) - worth(b) || (a.tier === 0 ? a.z - b.z : b.z - a.z);
    const betterThan = (a: Tooth, b: Tooth): boolean => byRank(a, b) < 0;

    if (bearingEdges.length > 0) {
        // Edge/face contact: the bearing line is the stance; braces climb the
        // adjacent faces, tension side first.
        for (const e of bearingEdges) emitEdge(e[0], e[1], Infinity, spacingMm, 0);
        for (const e of climbEdges) {
            const tier = tensionSide(e[0]) || tensionSide(e[1]) ? 1 : 2;
            emitEdge(e[0], e[1], riseCap, buttressSpacingMm, tier);
        }
        const capped = [...best.values()].sort(byRank).slice(0, MAX_ANCHORS);
        logVerdict('unstable (edge contact)', capped.length, bearingAreaMm2, depthMm);
        return capped.map(({ x, y, z }) => ({ x, y, z }));
    }
    // Lone point: climb the radiating edges for a wide tripod, spreading the
    // cap across the z range so the widest vertices are reached. Deliberately
    // NOT biased to the tension side: a point contact has no static margin in
    // any direction, so the tripod has to cover all of them.
    for (const e of climbEdges) emitEdge(e[0], e[1], riseCap, spacingMm, 1);
    const all = [...best.values()].sort(byRank);
    if (all.length <= MAX_ANCHORS) {
        logVerdict('unstable (point contact)', all.length, bearingAreaMm2, depthMm);
        return all.map(({ x, y, z }) => ({ x, y, z }));
    }
    const anchors: StabilizationAnchor[] = [];
    for (let i = 0; i < MAX_ANCHORS; i++) {
        const { x, y, z } = all[Math.floor((i * (all.length - 1)) / (MAX_ANCHORS - 1))];
        anchors.push({ x, y, z });
    }
    logVerdict('unstable (point contact)', anchors.length, bearingAreaMm2, depthMm);
    return anchors;
}

/**
 * Calibration diagnostics, not behaviour: `compute_stability_report`
 * (`src-tauri/src/overhang.rs`) logs the same pose as a moment margin. Both
 * lines exist so this gate's verdict can be diffed against that margin on real
 * models before the fixed thresholds here are replaced by it.
 */
function logVerdict(verdict: string, anchors: number, bearingAreaMm2: number, depthMm: number): void {
    const depth = Number.isFinite(depthMm) ? `${depthMm.toFixed(2)}mm` : 'n/a';
    console.log(
        '[Stabilization]',
        `${verdict}${anchors > 0 ? ` → ${anchors} anchors` : ''} · bearing ${bearingAreaMm2.toFixed(1)}mm² · centroid depth ${depth}`,
    );
}

function hullArea(hull: THREE.Vector2[]): number {
    let area = 0;
    for (let i = 0; i < hull.length; i++) {
        const p = hull[i];
        const q = hull[(i + 1) % hull.length];
        area += p.x * q.y - q.x * p.y;
    }
    return Math.abs(area) / 2;
}

/**
 * Signed distance from (px,py) to the hull's nearest edge, positive inside —
 * the same depth the Rust topple report measures, so the two logs compare.
 * `Infinity` for a hull with no edges (a point or line contact).
 */
function centroidDepth(px: number, py: number, hull: THREE.Vector2[]): number {
    let minDepth = Infinity;
    for (let i = 0; i < hull.length; i++) {
        const a = hull[i];
        const b = hull[(i + 1) % hull.length];
        const ex = b.x - a.x;
        const ey = b.y - a.y;
        const len = Math.hypot(ex, ey) || 1;
        const nx = -ey / len;
        const ny = ex / len;
        const depth = (px - a.x) * nx + (py - a.y) * ny;
        if (depth < minDepth) minDepth = depth;
    }
    return minDepth;
}
