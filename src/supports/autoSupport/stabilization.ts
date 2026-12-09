import * as THREE from 'three';
import { convexHull2d } from '@/supports/Rafts/Crenelated/geometry/convexHull2d';
import { measurePoseStability, needsToppleCoverage, posedPositions } from './poseStability';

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
/** Minimum convex dihedral crease angle (deg) between adjacent faces for an
 *  interior manifold edge to count as a structural feature ridge rather than a
 *  0° flat-face triangulation diagonal or smooth curved-surface tessellation
 *  edge (e.g. 11.25° on a 32×16 UV sphere). Open boundary edges (triCount === 1)
 *  are always kept. */
export const MIN_STABILIZATION_CREASE_DEG = 15.0;
const COS_MIN_STABILIZATION_CREASE = Math.cos((MIN_STABILIZATION_CREASE_DEG * Math.PI) / 180);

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
export function computeStabilizationAnchors(
    mesh: THREE.Mesh,
    options: {
        hasRaft?: boolean;
        toppleCoverageNeeded?: boolean;
        plateZMm?: number;
        assumeDroppedToPlate?: boolean;
    } = {},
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
    const toX = (x: number, y: number, z: number): number => e[0] * x + e[4] * y + e[8] * z + e[12];
    const toY = (x: number, y: number, z: number): number => e[1] * x + e[5] * y + e[9] * z + e[13];
    const toZ = (x: number, y: number, z: number): number => e[2] * x + e[6] * y + e[10] * z + e[14];
    const det3 =
        e[0] * (e[5] * e[10] - e[6] * e[9])
        - e[4] * (e[1] * e[10] - e[2] * e[9])
        + e[8] * (e[1] * e[6] - e[2] * e[5]);
    const detSign = det3 < 0 ? -1 : 1;

    interface WeldedEdgeRecord {
        a: number;
        b: number;
        triCount: number;
        n0x: number;
        n0y: number;
        n0z: number;
        opp0: number;
        n1x: number;
        n1y: number;
        n1z: number;
        opp1: number;
        nonManifoldCrease: boolean;
        extraNormals?: number[];
    }

    // Welded graph: unique world vertices + unique edges with incident triangle
    // world normals, built in one pass alongside the surface-centroid accumulation.
    const weld = new Map<string, number>();
    const vx: number[] = [];
    const vy: number[] = [];
    const vz: number[] = [];
    const edgeRecords = new Map<string, WeldedEdgeRecord>();
    const vertexAt = (li: number): number => {
        const x = positions[li];
        const y = positions[li + 1];
        const z = positions[li + 2];
        const wx = toX(x, y, z);
        const wy = toY(x, y, z);
        const wz = toZ(x, y, z);
        const key = `${Math.round(wx * 1e4)},${Math.round(wy * 1e4)},${Math.round(wz * 1e4)}`;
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
    const recordEdge = (u: number, v: number, opp: number, fnx: number, fny: number, fnz: number): void => {
        if (u === v) return;
        const a = u < v ? u : v;
        const b = u < v ? v : u;
        const key = `${a},${b}`;
        const rec = edgeRecords.get(key);
        if (rec === undefined) {
            edgeRecords.set(key, {
                a,
                b,
                triCount: 1,
                n0x: fnx,
                n0y: fny,
                n0z: fnz,
                opp0: opp,
                n1x: 0,
                n1y: 0,
                n1z: 0,
                opp1: -1,
                nonManifoldCrease: false,
            });
            return;
        }
        if (rec.triCount === 1) {
            rec.triCount = 2;
            rec.n1x = fnx;
            rec.n1y = fny;
            rec.n1z = fnz;
            rec.opp1 = opp;
            return;
        }
        if (rec.triCount === 2) {
            const d01 = rec.n0x * rec.n1x + rec.n0y * rec.n1y + rec.n0z * rec.n1z;
            if (d01 <= COS_MIN_STABILIZATION_CREASE) {
                rec.nonManifoldCrease = true;
            }
        }
        rec.triCount++;
        if (!rec.nonManifoldCrease) {
            const d0 = rec.n0x * fnx + rec.n0y * fny + rec.n0z * fnz;
            const d1 = rec.n1x * fnx + rec.n1y * fny + rec.n1z * fnz;
            if (d0 <= COS_MIN_STABILIZATION_CREASE || d1 <= COS_MIN_STABILIZATION_CREASE) {
                rec.nonManifoldCrease = true;
            } else {
                const extras = rec.extraNormals;
                if (extras) {
                    for (let k = 0; k < extras.length; k += 3) {
                        const dk = extras[k]! * fnx + extras[k + 1]! * fny + extras[k + 2]! * fnz;
                        if (dk <= COS_MIN_STABILIZATION_CREASE) {
                            rec.nonManifoldCrease = true;
                            break;
                        }
                    }
                    if (!rec.nonManifoldCrease) {
                        extras.push(fnx, fny, fnz);
                    }
                } else {
                    rec.extraNormals = [fnx, fny, fnz];
                }
            }
        }
    };

    let comX = 0;
    let comY = 0;
    let totalArea = 0;
    for (let t = 0; t < triCount; t++) {
        const ia = (index ? index[t * 3] : t * 3) * 3;
        const ib = (index ? index[t * 3 + 1] : t * 3 + 1) * 3;
        const ic = (index ? index[t * 3 + 2] : t * 3 + 2) * 3;

        // Zero-area triangles are a mesh defect — a stray vertex on collapsed
        // faces — and they must not join the vertex set: one stray vertex
        // below the model otherwise defines zMin, empties the bearing band and
        // turns its own degenerate edges into climb edges, so the anchors climb
        // the defect instead of the part's base. Tested in the RAW frame, where
        // it costs one cross product: an affine world transform maps collinear
        // points to collinear points, so degeneracy is preserved. No-op for any
        // mesh without such triangles. Mirrors `compute_stability_report`.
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

        const a = vertexAt(ia);
        const b = vertexAt(ib);
        const c = vertexAt(ic);
        if (a === b || b === c || c === a) continue;

        const ax = vx[a];
        const ay = vy[a];
        const az = vz[a];
        const bx = vx[b];
        const by = vy[b];
        const bz = vz[b];
        const cx = vx[c];
        const cy = vy[c];
        const cz = vz[c];

        const ux = bx - ax;
        const uy = by - ay;
        const uz = bz - az;
        const wx = cx - ax;
        const wy = cy - ay;
        const wz = cz - az;
        const wnx = (uy * wz - uz * wy) * detSign;
        const wny = (uz * wx - ux * wz) * detSign;
        const wnz = (ux * wy - uy * wx) * detSign;
        const wnLen = Math.hypot(wnx, wny, wnz);
        if (wnLen <= 1e-12) continue;
        const fnx = wnx / wnLen;
        const fny = wny / wnLen;
        const fnz = wnz / wnLen;

        recordEdge(a, b, c, fnx, fny, fnz);
        recordEdge(b, c, a, fnx, fny, fnz);
        recordEdge(c, a, b, fnx, fny, fnz);

        // A vertical face projects to zero XY area and is legitimate — it is
        // skipped for the footprint centroid only, not for the vertex set.
        const area = Math.abs(ux * wy - uy * wx) / 2;
        if (area <= 0) continue;
        totalArea += area;
        comX += area * (ax + bx + cx) / 3;
        comY += area * (ay + by + cy) / 3;
    }

    let zMin = Infinity;
    let zMax = -Infinity;
    for (let i = 0; i < vx.length; i++) {
        if (vz[i] < zMin) zMin = vz[i];
        if (vz[i] > zMax) zMax = vz[i];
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
        for (let i = 0; i < vx.length; i++) {
            if (vz[i] - zMin <= BEARING_BAND_MM) bearing.push(new THREE.Vector2(vx[i], vy[i]));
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

    // Stable = enough bearing area AND the centroid over (or within a margin
    // of) that area. Either failing means the part can tip — and so does the
    // adhesion verdict: a part can stand on its base and still lift off it when
    // the peel drag outweighs the plate adhesion. That comparison needs one
    // constant, so it is run conservatively (see CONSERVATIVE_P_SIGMA) and its
    // geometry comes from the same report the log line prints.
    // The measurement must see the POSE, not the authored geometry: this pass
    // applies `matrixWorld` to every vertex itself (toX/toY/toZ), and a model
    // whose transform carries the orientation is upright in its own frame — so
    // measuring the raw attribute array reported a flat-topped part with no
    // drag, and the brace reach fell back to a fraction of the height.
    const worldPositions = posedPositions(mesh);
    const poseStability = measurePoseStability(
        worldPositions,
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

    // Unstable: lay teeth along the low edge skeleton. Two regimes — an
    // edge/face contact already gives a low line, so teeth go along it plus a
    // short flank up each face; a lone point has no line, so teeth climb the
    // radiating edges to the widest base points (a tripod).
    const isConvexManifoldEdge = (rec: WeldedEdgeRecord): boolean => {
        const mx = 0.5 * (vx[rec.a] + vx[rec.b]);
        const my = 0.5 * (vy[rec.a] + vy[rec.b]);
        const mz = 0.5 * (vz[rec.a] + vz[rec.b]);
        const d01x = vx[rec.opp1] - mx;
        const d01y = vy[rec.opp1] - my;
        const d01z = vz[rec.opp1] - mz;
        const d10x = vx[rec.opp0] - mx;
        const d10y = vy[rec.opp0] - my;
        const d10z = vz[rec.opp0] - mz;
        const len01 = Math.hypot(d01x, d01y, d01z);
        const len10 = Math.hypot(d10x, d10y, d10z);
        if (len01 <= 1e-12 || len10 <= 1e-12) return false;
        const s01 = (rec.n0x * d01x + rec.n0y * d01y + rec.n0z * d01z) / len01;
        const s10 = (rec.n1x * d10x + rec.n1y * d10y + rec.n1z * d10z) / len10;
        return s01 <= 1e-4 && s10 <= 1e-4 && (s01 < -1e-4 || s10 < -1e-4);
    };

    const isFeatureEdge = (rec: WeldedEdgeRecord): boolean => {
        if (rec.triCount === 1) return true;
        if (rec.triCount > 2) return rec.nonManifoldCrease;
        const dot = rec.n0x * rec.n1x + rec.n0y * rec.n1y + rec.n0z * rec.n1z;
        if (dot > COS_MIN_STABILIZATION_CREASE) return false;
        return isConvexManifoldEdge(rec);
    };

    // Low-Z (<= 3 mm above zMin) micro-bevel crest detector: recovers tightly
    // filleted rims whose per-edge dihedral is in [3°, 15°) (below the 15° hard
    // crease threshold) when a multi-hop strip (<= 4 convex hops per side,
    // perpendicular width <= 0.75 mm) accumulates >= 35° of convex turn.
    // Smooth spheres (36/60 mm) and 0° subdivided cube diagonals produce 0 hits.
    const MICRO_BEVEL_MAX_Z_MM = 3.0;
    const COS_MICRO_BEVEL_MIN_EDGE = Math.cos((3.0 * Math.PI) / 180);
    const MICRO_BEVEL_MAX_WIDTH_MM = 0.75;
    const MICRO_BEVEL_MIN_TURN_RAD = (35.0 * Math.PI) / 180;
    const MICRO_BEVEL_MAX_HOPS = 4;

    const edgeKeyOf = (u: number, v: number): string => (u < v ? `${u},${v}` : `${v},${u}`);

    const isLowZMicroBevelCrest = (rec: WeldedEdgeRecord): boolean => {
        if (rec.triCount !== 2) return false;
        if (Math.min(vz[rec.a], vz[rec.b]) - zMin > MICRO_BEVEL_MAX_Z_MM) return false;
        const seedDot = rec.n0x * rec.n1x + rec.n0y * rec.n1y + rec.n0z * rec.n1z;
        if (seedDot <= COS_MIN_STABILIZATION_CREASE || seedDot > COS_MICRO_BEVEL_MIN_EDGE) return false;
        if (!isConvexManifoldEdge(rec)) return false;

        const eax = vx[rec.b] - vx[rec.a];
        const eay = vy[rec.b] - vy[rec.a];
        const eaz = vz[rec.b] - vz[rec.a];
        const eLen = Math.hypot(eax, eay, eaz);
        if (eLen <= 1e-9) return false;
        const ex = eax / eLen;
        const ey = eay / eLen;
        const ez = eaz / eLen;
        const ax0 = vx[rec.a];
        const ay0 = vy[rec.a];
        const az0 = vz[rec.a];

        const perpDist = (vid: number): number => {
            const dx = vx[vid] - ax0;
            const dy = vy[vid] - ay0;
            const dz = vz[vid] - az0;
            const proj = dx * ex + dy * ey + dz * ez;
            return Math.hypot(dx - proj * ex, dy - proj * ey, dz - proj * ez);
        };

        const marchSide = (
            startOpp: number,
            startNx: number,
            startNy: number,
            startNz: number,
        ): { nx: number; ny: number; nz: number; width: number; turnRad: number } => {
            const ox = vx[startOpp] - ax0;
            const oy = vy[startOpp] - ay0;
            const oz = vz[startOpp] - az0;
            const oProj = ox * ex + oy * ey + oz * ez;
            const rtx = ox - oProj * ex;
            const rty = oy - oProj * ey;
            const rtz = oz - oProj * ez;
            const rtLen = Math.hypot(rtx, rty, rtz);
            if (rtLen <= 1e-9) {
                return { nx: startNx, ny: startNy, nz: startNz, width: 0, turnRad: 0 };
            }
            const tx = rtx / rtLen;
            const ty = rty / rtLen;
            const tz = rtz / rtLen;

            let curA = rec.a;
            let curB = rec.b;
            let curOpp = startOpp;
            let curNx = startNx;
            let curNy = startNy;
            let curNz = startNz;
            let maxW = 0;
            let turnRad = 0;
            let hops = 0;
            const visited = new Set<string>([edgeKeyOf(rec.a, rec.b)]);

            for (let triStep = 0; triStep < MICRO_BEVEL_MAX_HOPS * 2 + 2 && hops < MICRO_BEVEL_MAX_HOPS; triStep++) {
                const oppW = perpDist(curOpp);
                if (oppW > MICRO_BEVEL_MAX_WIDTH_MM + 1e-6) break;
                if (oppW > maxW) maxW = oppW;

                const candidates: Array<[number, number, number]> = [
                    [curA, curOpp, curB],
                    [curB, curOpp, curA],
                ];
                let bestScore = -Infinity;
                let bestRec: WeldedEdgeRecord | null = null;
                let bestKey = '';
                let bestOpp = -1;
                let bestNx = 0;
                let bestNy = 0;
                let bestNz = 0;
                let bestDot = 1;
                let bestEdgeW = 0;

                for (const [u, v, third] of candidates) {
                    const key = edgeKeyOf(u, v);
                    if (visited.has(key)) continue;
                    const nextRec = edgeRecords.get(key);
                    if (!nextRec || nextRec.triCount !== 2) continue;
                    const edgeW = Math.max(perpDist(u), perpDist(v));
                    if (edgeW > MICRO_BEVEL_MAX_WIDTH_MM + 1e-6) continue;

                    const useSide1 = nextRec.opp0 === third;
                    const nextOpp = useSide1 ? nextRec.opp1 : nextRec.opp0;
                    if (nextOpp < 0 || nextOpp === third) continue;
                    const prog = (vx[nextOpp] - ax0) * tx + (vy[nextOpp] - ay0) * ty + (vz[nextOpp] - az0) * tz;
                    if (prog <= 1e-6) continue;

                    const nnx = useSide1 ? nextRec.n1x : nextRec.n0x;
                    const nny = useSide1 ? nextRec.n1y : nextRec.n0y;
                    const nnz = useSide1 ? nextRec.n1z : nextRec.n0z;
                    const ndot = Math.max(-1, Math.min(1, curNx * nnx + curNy * nny + curNz * nnz));
                    if (ndot <= COS_MICRO_BEVEL_MIN_EDGE && !isConvexManifoldEdge(nextRec)) continue;

                    const dux = vx[v] - vx[u];
                    const duy = vy[v] - vy[u];
                    const duz = vz[v] - vz[u];
                    const duLen = Math.hypot(dux, duy, duz);
                    if (duLen <= 1e-9) continue;
                    const align = Math.abs((dux * ex + duy * ey + duz * ez) / duLen);
                    const score = align * 2 + edgeW * 0.1;
                    if (score > bestScore) {
                        bestScore = score;
                        bestRec = nextRec;
                        bestKey = key;
                        bestOpp = nextOpp;
                        bestNx = nnx;
                        bestNy = nny;
                        bestNz = nnz;
                        bestDot = ndot;
                        bestEdgeW = edgeW;
                    }
                }

                if (!bestRec || bestOpp < 0) break;
                visited.add(bestKey);
                if (bestEdgeW > maxW) maxW = bestEdgeW;
                if (bestDot <= COS_MICRO_BEVEL_MIN_EDGE) {
                    turnRad += Math.acos(bestDot);
                    hops++;
                }
                curNx = bestNx;
                curNy = bestNy;
                curNz = bestNz;
                if (perpDist(bestOpp) > MICRO_BEVEL_MAX_WIDTH_MM + 1e-6) break;
                curA = bestRec.a;
                curB = bestRec.b;
                curOpp = bestOpp;
            }

            return { nx: curNx, ny: curNy, nz: curNz, width: maxW, turnRad };
        };

        const side0 = marchSide(rec.opp0, rec.n0x, rec.n0y, rec.n0z);
        const side1 = marchSide(rec.opp1, rec.n1x, rec.n1y, rec.n1z);
        if (side0.width + side1.width > MICRO_BEVEL_MAX_WIDTH_MM + 1e-6) return false;

        const seedTurnRad = Math.acos(Math.max(-1, Math.min(1, seedDot)));
        const cumulativeTurn = seedTurnRad + side0.turnRad + side1.turnRad;
        if (cumulativeTurn < MICRO_BEVEL_MIN_TURN_RAD) return false;

        const endDot = Math.max(-1, Math.min(1, side0.nx * side1.nx + side0.ny * side1.ny + side0.nz * side1.nz));
        return Math.acos(endDot) >= MICRO_BEVEL_MIN_TURN_RAD;
    };

    const rawFeatureEdges: Array<[number, number]> = [];
    for (const rec of edgeRecords.values()) {
        if (isFeatureEdge(rec) || isLowZMicroBevelCrest(rec)) {
            rawFeatureEdges.push([rec.a, rec.b]);
        }
    }

    // Chain subdivided collinear segments of the same straight feature ridge
    // (within 3° per step AND <= 5° cumulative drift from initial chord `d0`)
    // so straight subdivided edges chain end-to-end while smooth circular rims
    // never collapse into a single chord.
    const COS_COLLINEAR_FEATURE = Math.cos((3.0 * Math.PI) / 180);
    const COS_CHAIN_INITIAL_CAP = Math.cos((5.0 * Math.PI) / 180);
    rawFeatureEdges.sort((e1, e2) => e1[0] - e2[0] || e1[1] - e2[1]);
    const featAdj = new Map<number, Array<{ edgeIdx: number; other: number }>>();
    for (let ei = 0; ei < rawFeatureEdges.length; ei++) {
        const [a, b] = rawFeatureEdges[ei]!;
        let la = featAdj.get(a);
        if (!la) {
            la = [];
            featAdj.set(a, la);
        }
        la.push({ edgeIdx: ei, other: b });
        let lb = featAdj.get(b);
        if (!lb) {
            lb = [];
            featAdj.set(b, lb);
        }
        lb.push({ edgeIdx: ei, other: a });
    }
    const usedFeat = new Uint8Array(rawFeatureEdges.length);
    const featureEdges: Array<[number, number]> = [];
    const unitDir = (from: number, to: number): [number, number, number] | null => {
        const dx = vx[to] - vx[from];
        const dy = vy[to] - vy[from];
        const dz = vz[to] - vz[from];
        const len = Math.hypot(dx, dy, dz);
        return len > 1e-9 ? [dx / len, dy / len, dz / len] : null;
    };
    for (let ei = 0; ei < rawFeatureEdges.length; ei++) {
        if (usedFeat[ei]) continue;
        usedFeat[ei] = 1;
        let [startV, endV] = rawFeatureEdges[ei]!;
        const d0 = unitDir(startV, endV);
        if (!d0) continue;

        let fwdDir: [number, number, number] = d0;
        for (let guard = 0; guard < rawFeatureEdges.length; guard++) {
            const inc = featAdj.get(endV);
            if (!inc) break;
            let bestIdx = -1;
            let bestNext = -1;
            let bestDot = COS_COLLINEAR_FEATURE;
            let bestDir: [number, number, number] | null = null;
            for (const item of inc) {
                if (usedFeat[item.edgeIdx] || item.other === startV) continue;
                const candDir = unitDir(endV, item.other);
                if (!candDir) continue;
                const initDot = d0[0] * candDir[0] + d0[1] * candDir[1] + d0[2] * candDir[2];
                if (initDot < COS_CHAIN_INITIAL_CAP) continue;
                const dot = fwdDir[0] * candDir[0] + fwdDir[1] * candDir[1] + fwdDir[2] * candDir[2];
                if (dot >= bestDot) {
                    bestDot = dot;
                    bestIdx = item.edgeIdx;
                    bestNext = item.other;
                    bestDir = candDir;
                }
            }
            if (bestIdx < 0 || !bestDir) break;
            usedFeat[bestIdx] = 1;
            endV = bestNext;
            fwdDir = bestDir;
        }

        const backInit: [number, number, number] = [-d0[0], -d0[1], -d0[2]];
        let backDir: [number, number, number] = backInit;
        for (let guard = 0; guard < rawFeatureEdges.length; guard++) {
            const inc = featAdj.get(startV);
            if (!inc) break;
            let bestIdx = -1;
            let bestPrev = -1;
            let bestDot = COS_COLLINEAR_FEATURE;
            let bestDir: [number, number, number] | null = null;
            for (const item of inc) {
                if (usedFeat[item.edgeIdx] || item.other === endV) continue;
                const candDir = unitDir(startV, item.other);
                if (!candDir) continue;
                const initDot = backInit[0] * candDir[0] + backInit[1] * candDir[1] + backInit[2] * candDir[2];
                if (initDot < COS_CHAIN_INITIAL_CAP) continue;
                const dot = backDir[0] * candDir[0] + backDir[1] * candDir[1] + backDir[2] * candDir[2];
                if (dot >= bestDot) {
                    bestDot = dot;
                    bestIdx = item.edgeIdx;
                    bestPrev = item.other;
                    bestDir = candDir;
                }
            }
            if (bestIdx < 0 || !bestDir) break;
            usedFeat[bestIdx] = 1;
            startV = bestPrev;
            backDir = bestDir;
        }
        featureEdges.push(startV < endV ? [startV, endV] : [endV, startV]);
    }

    // The drag pushes the part over the edge on `pushDirDeg`; the material that
    // lifts is on the far side of the bearing stance. Azimuth 0 = +X, 90 = +Y.
    const tensionRad = ((poseStability.pushDirDeg + 180) * Math.PI) / 180;
    const tensionX = Math.cos(tensionRad);
    const tensionY = Math.sin(tensionRad);
    const tensionSide = (id: number): boolean =>
        (vx[id] - stanceX) * tensionX + (vy[id] - stanceY) * tensionY > 1e-3;

    // Split zMin + BEARING_BAND_MM crossing edges into low-Z bearing + upper
    // climb ONLY when the low-band horizontal reach >= 4.0 mm so steep 35.26°
    // corner-down (~2.83 mm) and 45° edge-down (~2.00 mm) poses stay unsplit.
    const BEARING_CROSS_MIN_HORIZ_SPAN_MM = 4.0;
    const isBearing = (id: number): boolean => vz[id] - zMin <= BEARING_BAND_MM;
    const bearingEdges: Array<[number, number]> = [];
    const climbEdges: Array<[number, number]> = [];
    const deferredFeatureEdges: Array<[number, number]> = [];
    const zBearingSplit = zMin + BEARING_BAND_MM;
    for (const [a, b] of featureEdges) {
        const ba = isBearing(a);
        const bb = isBearing(b);
        if (ba && bb) {
            bearingEdges.push([a, b]);
        } else if (ba || bb) {
            const lo = ba ? a : b;
            const hi = ba ? b : a;
            const dz = vz[hi] - vz[lo];
            if (dz > 1e-9) {
                const t = (zBearingSplit - vz[lo]) / dz;
                if (t > 1e-6 && t < 1 - 1e-6) {
                    const sx = vx[lo] + (vx[hi] - vx[lo]) * t;
                    const sy = vy[lo] + (vy[hi] - vy[lo]) * t;
                    const horizSpanMm = Math.hypot(sx - vx[lo], sy - vy[lo]);
                    if (horizSpanMm >= BEARING_CROSS_MIN_HORIZ_SPAN_MM) {
                        const splitIdx = vx.length;
                        vx.push(sx);
                        vy.push(sy);
                        vz.push(zBearingSplit);
                        bearingEdges.push([lo, splitIdx]);
                        climbEdges.push([splitIdx, hi]);
                        continue;
                    }
                }
            }
            climbEdges.push([a, b]);
        } else {
            deferredFeatureEdges.push([a, b]);
        }
    }
    // When resting on a 1D bearing edge, include tension-flank convex ridges
    // starting within FLANK_RISE_MM (e.g. the overhanging back heel ridge and
    // back corners of an 8 mm tilted plank whose thickness step rises 4 mm).
    if (bearingEdges.length > 0) {
        for (const [a, b] of deferredFeatureEdges) {
            const lo = vz[a] <= vz[b] ? a : b;
            if (vz[lo] - zMin <= FLANK_RISE_MM + 1e-4 && tensionSide(lo)) {
                climbEdges.push([a, b]);
            }
        }
    }

    // Climb the rising edges to where the moment actually acts. The report's
    // moment-weighted drag height is the lever the toppling turns on, and a
    // brace only resists once it reaches that height — so the old
    // "0.35 × height, capped at 30mm" guess is replaced by the measured reach
    // when the pose leans hard enough to have one. A short cube keeps short
    // flanks, a tall blade gets buttresses up to its drag.
    const partHeight = zMax - zMin;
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
    const cell = SPACING_MM * 0.5;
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
        for (const e of bearingEdges) emitEdge(e[0], e[1], Infinity, SPACING_MM, 0);
        for (const e of climbEdges) {
            const tier = tensionSide(e[0]) || tensionSide(e[1]) ? 1 : 2;
            emitEdge(e[0], e[1], riseCap, BUTTRESS_SPACING_MM, tier);
        }
        const capped = [...best.values()].sort(byRank).slice(0, MAX_ANCHORS);
        logVerdict('unstable (edge contact)', capped.length, bearingAreaMm2, depthMm);
        return capped.map(({ x, y, z }) => ({ x, y, z }));
    }
    // Lone point: climb the radiating edges for a wide tripod, spreading the
    // cap across the z range so the widest vertices are reached. Deliberately
    // NOT biased to the tension side: a point contact has no static margin in
    // any direction, so the tripod has to cover all of them.
    for (const e of climbEdges) emitEdge(e[0], e[1], riseCap, SPACING_MM, 1);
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
