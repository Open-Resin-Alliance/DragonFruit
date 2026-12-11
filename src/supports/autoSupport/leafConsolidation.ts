import type {
    SupportState,
    SupportOrigin,
    Segment,
    Vec3,
} from '../types';
import {
    collectOwnedRootIds,
    getSupportTypeDescriptor,
    GRID_HOST_TYPES,
    SHAFT_HOSTED_MEMBER_TYPES,
    SUPPORT_TYPES,
    type SupportCollectionKey,
    type ShaftHostedMemberTypeId,
    type SupportTypeId,
} from '../supportTypeRegistry';
import { createOwnedDraft, draftRemoveEntity, draftRemovePrimitive, draftVersion, isOwnedDraft } from './supportDraft';
import { maxStableAngleForSpanDeg } from './treeSynthesis';

export interface FanShaftSampleLike {
    hostTypeId: SupportTypeId;
    hostId: string;
    segmentId?: string;
    t?: number;
    pos: Vec3;
    diameter: number;
}

export interface ContinuousSegmentProjection {
    t: number;
    pos: Vec3;
    dist2: number;
    spanMm: number;
    lateralMm: number;
    angleDeg: number;
}

export type ContinuousProjectionOutcome =
    | { hit: ContinuousSegmentProjection; refusal: null }
    | { hit: null; refusal: 'noHost' | 'sameZ' | 'angle' };

export interface ContinuousOrKnottedCandidate<T extends FanShaftSampleLike = FanShaftSampleLike> {
    sp: T;
    dist2: number;
    angleDeg: number;
    reuseKnotId?: string;
    knotScoreBonusMm?: number;
}

export interface CollectContinuousCandidatesResult<T extends FanShaftSampleLike = FanShaftSampleLike> {
    candidates: Array<ContinuousOrKnottedCandidate<T>>;
    rescue: Array<ContinuousOrKnottedCandidate<T>>;
    refusal: 'noHost' | 'sameZ' | 'angle';
    nearestHostMm: number;
    nearestSteepMm: number;
    steepAngleDeg: number;
}

const MAX_SHARED_KNOT_HOSTED_MEMBERS = 4;
const KNOT_SNAP_SPAN_SLACK_MM = 0.35;
const SYMMETRIC_OPPOSING_KNOT_SNAP_SLACK_MM = 0.65;
const SYMMETRIC_OPPOSING_KNOT_DOT_MAX = -0.5;
const SYMMETRIC_OPPOSING_TIP_Z_TOL_MM = 1.0;
const SYMMETRIC_OPPOSING_KNOT_BONUS_MM = -0.35;
const NEAR_MISS_CROSSING_MIN_MM = 0.08;
const NEAR_MISS_CROSSING_MAX_MM = 0.75;
const NEAR_MISS_CROSSING_SLOPE = 1.8;
const SYMMETRIC_OPPOSING_REHOST_MIN_REDUCTION_MM = 1.0;
const KNOT_AZIMUTH_MIN_SEP_COS = Math.cos((35 * Math.PI) / 180);
const TAPER_PATH_CELL_MM = 8;

/**
 * Returns true if any hosted member, brace, or kickstand in `draft` still references `knotId`.
 */
export function isKnotReferencedInDraft(draft: SupportState, knotId: string): boolean {
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        if (!coll) continue;
        for (const member of Object.values(coll)) {
            if (member[knotField] === knotId) return true;
        }
    }
    for (const brace of Object.values(draft.braces ?? {})) {
        if (brace.startKnotId === knotId || brace.endKnotId === knotId) return true;
    }
    for (const kickstand of Object.values(draft.kickstands ?? {})) {
        if (kickstand.hostKnotId === knotId) return true;
    }
    return false;
}

/**
 * World-space `(start, end)` span of a host/branch segment, matching `validateAndCullOrphans` endpoints.
 */
export function resolveHostSegmentSpan(
    draft: SupportState,
    host: {
        rootId?: string;
        parentKnotId?: string;
        segments: Array<{
            bottomJoint?: { pos: Vec3 } | null;
            topJoint?: { pos: Vec3 } | null;
        }>;
        contactCone?: { pos: Vec3 };
    },
    seg: {
        bottomJoint?: { pos: Vec3 } | null;
        topJoint?: { pos: Vec3 } | null;
    },
): { start: Vec3; end: Vec3 } | null {
    const root = draft.roots[host.rootId ?? ''];
    const parentKnot = host.parentKnotId ? draft.knots[host.parentKnotId] : undefined;
    const start = seg.bottomJoint?.pos ?? (root ? {
        x: root.transform.pos.x,
        y: root.transform.pos.y,
        z: root.transform.pos.z + (root.diskHeight ?? 0) + (root.coneHeight ?? 0),
    } : parentKnot?.pos);
    const end = seg.topJoint?.pos ?? host.contactCone?.pos;
    return start && end ? { start, end } : null;
}

function hostEntityInDraft(
    draft: SupportState,
    hostTypeId: SupportTypeId,
    hostId: string,
): {
    modelId?: string;
    origin?: SupportOrigin;
    rootId?: string;
    parentKnotId?: string;
    segments: Segment[];
    contactCone?: { pos: Vec3 };
} | undefined {
    for (const descriptor of SUPPORT_TYPES) {
        if (descriptor.id !== hostTypeId) continue;
        const coll = draft[descriptor.location.key] as unknown as Record<string, unknown> | undefined;
        return coll?.[hostId] as never;
    }
    return undefined;
}

function memberKnotIdFromRecord(member: Record<string, unknown>, knotField: string): string | undefined {
    const raw = member[knotField];
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function clipConvexQuadraticInterval(
    lo: number,
    hi: number,
    qa: number,
    qb: number,
    qc: number,
    eps = 1e-10,
): [number, number] | null {
    const evalQ = (t: number) => (qa * t + qb) * t + qc;
    if (Math.abs(qa) <= 1e-12) {
        if (Math.abs(qb) <= 1e-12) {
            return qc <= eps ? [lo, hi] : null;
        }
        const root = -qc / qb;
        const nextLo = qb > 0 ? lo : Math.max(lo, root);
        const nextHi = qb > 0 ? Math.min(hi, root) : hi;
        if (nextLo > nextHi + 1e-9) return null;
        return nextLo > nextHi ? [0.5 * (nextLo + nextHi), 0.5 * (nextLo + nextHi)] : [nextLo, nextHi];
    }

    if (qa > 0) {
        const disc = qb * qb - 4 * qa * qc;
        if (disc < 0) {
            const mid = 0.5 * (lo + hi);
            return disc > -1e-9 && evalQ(mid) <= 1e-7 ? [mid, mid] : null;
        }
        const sqrtD = Math.sqrt(Math.max(0, disc));
        const r1 = (-qb - sqrtD) / (2 * qa);
        const r2 = (-qb + sqrtD) / (2 * qa);
        const nextLo = Math.max(lo, r1);
        const nextHi = Math.min(hi, r2);
        if (nextLo > nextHi + 1e-9) return null;
        return nextLo > nextHi ? [0.5 * (nextLo + nextHi), 0.5 * (nextLo + nextHi)] : [nextLo, nextHi];
    }

    // Concave case (upper-nappe cone intersection restricted to W_z >= vMin > 0).
    const disc = qb * qb - 4 * qa * qc;
    if (disc <= 0) return [lo, hi];
    const sqrtD = Math.sqrt(disc);
    const inv2a = 1 / (2 * qa); // negative since qa < 0
    const r1 = (-qb + sqrtD) * inv2a;
    const r2 = (-qb - sqrtD) * inv2a;
    const leftEnd = Math.min(hi, r1);
    const rightStart = Math.max(lo, r2);
    const hasLeft = leftEnd >= lo - 1e-9 && evalQ(0.5 * (lo + Math.max(lo, leftEnd))) <= 1e-6;
    const hasRight = rightStart <= hi + 1e-9 && evalQ(0.5 * (Math.min(hi, rightStart) + hi)) <= 1e-6;
    if (hasLeft && hasRight) {
        // Only possible when r1 ~= r2 (tangential touch inside interval).
        return Math.abs(r2 - r1) <= 1e-4 ? [lo, hi] : (leftEnd - lo >= hi - rightStart ? [lo, Math.max(lo, leftEnd)] : [Math.min(hi, rightStart), hi]);
    }
    if (hasLeft) return [lo, Math.max(lo, leftEnd)];
    if (hasRight) return [Math.min(hi, rightStart), hi];
    return null;
}

/**
 * Exact continuous-`t*` projection of `tip` onto a shaft segment `(start, end)`
 * inside the legal attachment cone (`vDist >= vMinMm`, `lateral <= limitMm`,
 * `span <= maxSpanMm`, `angle <= effectiveMaxAngleDeg`).
 */
export function projectTipOntoSegmentCone(params: {
    start: Vec3;
    end: Vec3;
    tip: Vec3;
    limitMm: number;
    maxSpanMm: number;
    maxAngleDeg: number;
    shaftDiaMm: number;
    tipLenMm: number;
    tMin?: number;
    tMax?: number;
    vMinMm?: number;
    explicitUnlimitedRescue?: boolean;
}): ContinuousProjectionOutcome {
    const {
        start,
        end,
        tip,
        limitMm,
        maxSpanMm,
        maxAngleDeg,
        shaftDiaMm,
        tipLenMm,
        tMin = 0,
        tMax = 1,
        vMinMm = 0.4,
        explicitUnlimitedRescue = false,
    } = params;

    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dz = end.z - start.z;
    const ax = tip.x - start.x;
    const ay = tip.y - start.y;
    const az = tip.z - start.z;

    let lo = tMin;
    let hi = tMax;
    if (lo > hi) return { hit: null, refusal: 'noHost' };

    // 1. Vertical rise constraint: W_z(t) = az - t * dz >= vMinMm
    if (Math.abs(dz) <= 1e-12) {
        if (az < vMinMm - 1e-6) return { hit: null, refusal: 'sameZ' };
    } else if (dz > 0) {
        hi = Math.min(hi, (az - vMinMm) / dz);
    } else {
        lo = Math.max(lo, (az - vMinMm) / dz);
    }
    if (lo > hi + 1e-7) return { hit: null, refusal: 'sameZ' };
    if (lo > hi) lo = hi = 0.5 * (lo + hi);

    // 2. Lateral reach cylinder: (ax - t*dx)^2 + (ay - t*dy)^2 <= limitMm^2
    const latA = dx * dx + dy * dy;
    const latB = -2 * (ax * dx + ay * dy);
    const latC = ax * ax + ay * ay - limitMm * limitMm;
    const latInterval = clipConvexQuadraticInterval(lo, hi, latA, latB, latC);
    if (!latInterval) return { hit: null, refusal: 'noHost' };
    [lo, hi] = latInterval;

    // 3. 3D span sphere: ||W(t)||^2 <= maxSpanMm^2
    const dd = latA + dz * dz;
    const aDotD = ax * dx + ay * dy + az * dz;
    const aa = ax * ax + ay * ay + az * az;
    if (Number.isFinite(maxSpanMm)) {
        const spanInterval = clipConvexQuadraticInterval(lo, hi, dd, -2 * aDotD, aa - maxSpanMm * maxSpanMm);
        if (!spanInterval) return { hit: null, refusal: 'noHost' };
        [lo, hi] = spanInterval;
    }

    // 4. Cone angle constraint + buckling stability fixed-point refinement
    const solveAngleOnLoHi = (angleCapDeg: number): [number, number] | null => {
        if (angleCapDeg >= 89.99) return [lo, hi];
        const k = Math.tan((angleCapDeg * Math.PI) / 180);
        const k2 = k * k;
        const qa = latA - k2 * dz * dz;
        const qb = -2 * (ax * dx + ay * dy - k2 * az * dz);
        const qc = ax * ax + ay * ay - k2 * az * az;
        return clipConvexQuadraticInterval(lo, hi, qa, qb, qc);
    };

    let currentCapDeg = maxAngleDeg;
    let angleInterval = solveAngleOnLoHi(currentCapDeg);
    if (!angleInterval) return { hit: null, refusal: 'angle' };

    const pickClosestIn = (cLo: number, cHi: number): number => {
        if (dd <= 1e-12) return cLo;
        const tUnc = aDotD / dd;
        return Math.min(cHi, Math.max(cLo, tUnc));
    };

    let t = pickClosestIn(angleInterval[0], angleInterval[1]);
    if (!explicitUnlimitedRescue) {
        for (let iter = 0; iter < 2; iter++) {
            const wx = ax - t * dx;
            const wy = ay - t * dy;
            const wz = az - t * dz;
            const spanMm = Math.hypot(wx, wy, wz);
            const estShaftLenMm = Math.max(0.5, spanMm - tipLenMm);
            const stableDeg = maxStableAngleForSpanDeg(estShaftLenMm, maxAngleDeg, shaftDiaMm);
            if (stableDeg >= currentCapDeg - 1e-4) break;
            currentCapDeg = stableDeg;
            angleInterval = solveAngleOnLoHi(currentCapDeg);
            if (!angleInterval) return { hit: null, refusal: 'angle' };
            t = pickClosestIn(angleInterval[0], angleInterval[1]);
        }
    }

    const pos: Vec3 = {
        x: start.x + t * dx,
        y: start.y + t * dy,
        z: start.z + t * dz,
    };
    const wdx = tip.x - pos.x;
    const wdy = tip.y - pos.y;
    const vDist = tip.z - pos.z;
    const lateral2 = wdx * wdx + wdy * wdy;
    const dist2 = lateral2 + vDist * vDist;
    const spanMm = Math.sqrt(dist2);
    const lateralMm = Math.sqrt(lateral2);
    if (vDist < vMinMm - 1e-4) return { hit: null, refusal: 'sameZ' };
    if (lateralMm > limitMm + 1e-4) return { hit: null, refusal: 'noHost' };
    if (Number.isFinite(maxSpanMm) && spanMm > maxSpanMm + 1e-4) return { hit: null, refusal: 'noHost' };

    const angleDeg = (Math.atan2(lateralMm, vDist) * 180) / Math.PI;
    if (angleDeg > currentCapDeg + 1e-3) return { hit: null, refusal: 'angle' };

    return {
        hit: { t, pos, dist2, spanMm, lateralMm, angleDeg },
        refusal: null,
    };
}

function minPlanDistanceToSegment(p: Vec3, a: Vec3, b: Vec3): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-12 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq)) : 0;
    return Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y);
}

/**
 * Collect continuous-`t*` and `draft.knots`-snapped attachment candidates for
 * `'nearest'` ordering, while preserving discrete fallbacks when shaft samples
 * omit `segmentId` or provide only a single isolated sample point.
 */
export function collectContinuousAndKnottedCandidates<T extends FanShaftSampleLike>(params: {
    shaftPoints: readonly T[];
    draft: SupportState;
    modelId: string;
    target: Vec3;
    gridHostIds: ReadonlySet<string>;
    fanRadiusMm: number;
    gridHostFanRadiusMm: number;
    maxAngleDeg: number;
    shaftDiaMm: number;
    tipLenMm: number;
    maxUnbracedSpanMm: number;
    rescueSpanOverrideMm?: number;
    explicitUnlimitedRescue: boolean;
    excludedCandidateHostIds?: ReadonlySet<string>;
    excludeMemberId?: string;
    symmetricConsolidation?: boolean;
}): CollectContinuousCandidatesResult<T> {
    const {
        shaftPoints,
        draft,
        modelId,
        target,
        gridHostIds,
        fanRadiusMm,
        gridHostFanRadiusMm,
        maxAngleDeg,
        shaftDiaMm,
        tipLenMm,
        maxUnbracedSpanMm,
        rescueSpanOverrideMm,
        explicitUnlimitedRescue,
        excludedCandidateHostIds,
        excludeMemberId,
        symmetricConsolidation = false,
    } = params;

    type SegmentGroup = {
        key: string;
        hostTypeId: SupportTypeId;
        hostId: string;
        segmentId: string;
        minT: number;
        maxT: number;
        sampleCount: number;
        singleSample: T;
        samples: T[];
        diameter: number;
    };

    const segGroups: SegmentGroup[] = [];
    const segGroupByKey = new Map<string, SegmentGroup>();
    const discreteOnly: T[] = [];

    let cachedHostId: string | null = null;
    let cachedHostTypeId: SupportTypeId | null = null;
    let cachedHostValid = false;

    for (const sp of shaftPoints) {
        if (sp.hostId !== cachedHostId || sp.hostTypeId !== cachedHostTypeId) {
            cachedHostId = sp.hostId;
            cachedHostTypeId = sp.hostTypeId;
            const excluded = excludedCandidateHostIds?.has(sp.hostId) ?? false;
            const hostEntity = excluded ? undefined : hostEntityInDraft(draft, sp.hostTypeId, sp.hostId);
            cachedHostValid = Boolean(hostEntity && hostEntity.modelId === modelId);
        }
        if (!cachedHostValid) continue;
        if (!sp.segmentId) {
            discreteOnly.push(sp);
            continue;
        }
        const key = `${sp.hostTypeId}:${sp.hostId}:${sp.segmentId}`;
        const tVal = typeof sp.t === 'number' ? sp.t : 0;
        const existing = segGroupByKey.get(key);
        if (existing) {
            existing.sampleCount++;
            existing.samples.push(sp);
            if (typeof sp.t === 'number') {
                if (tVal < existing.minT) existing.minT = tVal;
                if (tVal > existing.maxT) existing.maxT = tVal;
            }
        } else {
            const created: SegmentGroup = {
                key,
                hostTypeId: sp.hostTypeId,
                hostId: sp.hostId,
                segmentId: sp.segmentId,
                minT: typeof sp.t === 'number' ? tVal : 0,
                maxT: typeof sp.t === 'number' ? tVal : 1,
                sampleCount: 1,
                singleSample: sp,
                samples: [sp],
                diameter: sp.diameter,
            };
            segGroupByKey.set(key, created);
            segGroups.push(created);
        }
    }

    // Index hosted members per knot once so shared-knot checks stay O(1) per knot.
    const hostedByKnotId = new Map<string, Array<{ dirX: number; dirY: number; tipZ: number; hasTip: boolean }>>();
    const knots = draft.knots ?? {};
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
        if (!coll) continue;
        for (const [mId, member] of Object.entries(coll)) {
            if (mId === excludeMemberId || member.modelId !== modelId) continue;
            const kid = memberKnotIdFromRecord(member, knotField);
            if (!kid) continue;
            const knot = knots[kid];
            const tip = (member.contactCone as { pos?: Vec3 } | undefined)?.pos;
            let dirX = 0;
            let dirY = 0;
            if (knot && tip) {
                const vx = tip.x - knot.pos.x;
                const vy = tip.y - knot.pos.y;
                const vLen = Math.hypot(vx, vy);
                if (vLen > 1e-4) {
                    dirX = vx / vLen;
                    dirY = vy / vLen;
                }
            }
            const entry = { dirX, dirY, tipZ: tip?.z ?? 0, hasTip: Boolean(tip) };
            const list = hostedByKnotId.get(kid);
            if (list) list.push(entry);
            else hostedByKnotId.set(kid, [entry]);
        }
    }

    const knotsByShaftId = new Map<string, Array<(typeof knots)[string]>>();
    for (const knot of Object.values(knots)) {
        const list = knotsByShaftId.get(knot.parentShaftId);
        if (list) list.push(knot);
        else knotsByShaftId.set(knot.parentShaftId, [knot]);
    }
    for (const list of knotsByShaftId.values()) {
        list.sort(
            (a, b) =>
                (a.t ?? 0) - (b.t ?? 0)
                || a.pos.z - b.pos.z
                || a.pos.x - b.pos.x
                || a.pos.y - b.pos.y,
        );
    }

    const candidates: Array<ContinuousOrKnottedCandidate<T>> = [];
    const rescue: Array<ContinuousOrKnottedCandidate<T>> = [];
    let refusal: 'noHost' | 'sameZ' | 'angle' = 'noHost';
    let nearestHostMm = Infinity;
    let nearestSteepMm = Infinity;
    let steepAngleDeg = Infinity;

    const recordRefusal = (r: 'noHost' | 'sameZ' | 'angle') => {
        if (refusal === 'noHost' && r !== 'noHost') refusal = r;
    };

    const trySnapToExistingKnot = (
        segmentKnots: ReadonlyArray<(typeof knots)[string]>,
        limitMm: number,
        maxSpanMm: number,
        minT: number,
        maxT: number,
        spanStart: Vec3,
        spanEnd: Vec3,
        continuousSpanMm: number | null,
    ): { knot: (typeof knots)[string]; dist2: number; angleDeg: number; scoreBonusMm: number } | null => {
        if (segmentKnots.length === 0) return null;
        const segDx = spanEnd.x - spanStart.x;
        const segDy = spanEnd.y - spanStart.y;
        const segDz = spanEnd.z - spanStart.z;
        const segLenSq = segDx * segDx + segDy * segDy + segDz * segDz;
        let best: {
            knot: (typeof knots)[string];
            dist2: number;
            angleDeg: number;
            scoreBonusMm: number;
            effectiveSpanMm: number;
        } | null = null;
        const maxSpanSq = Number.isFinite(maxSpanMm) ? maxSpanMm * maxSpanMm : Infinity;
        const limitSq = limitMm * limitMm;

        for (const knot of segmentKnots) {
            const sibs = hostedByKnotId.get(knot.id) ?? [];
            if (sibs.length >= MAX_SHARED_KNOT_HOSTED_MEMBERS) continue;

            const kT = typeof knot.t === 'number'
                ? knot.t
                : segLenSq > 1e-9
                    ? ((knot.pos.x - spanStart.x) * segDx + (knot.pos.y - spanStart.y) * segDy + (knot.pos.z - spanStart.z) * segDz) / segLenSq
                    : 0;
            if (kT < minT - 1e-4 || kT > maxT + 1e-4) continue;

            const vDist = target.z - knot.pos.z;
            if (vDist < 0.4) continue;
            const ddx = knot.pos.x - target.x;
            const ddy = knot.pos.y - target.y;
            const lateral2 = ddx * ddx + ddy * ddy;
            if (lateral2 > limitSq) continue;
            const ddz = knot.pos.z - target.z;
            const dist2 = lateral2 + ddz * ddz;
            if (dist2 > maxSpanSq) continue;

            const spanMm = Math.sqrt(dist2);
            const lateralMm = Math.sqrt(lateral2);
            const angleDeg = (Math.atan2(lateralMm, vDist) * 180) / Math.PI;
            const estLen = Math.max(0.5, spanMm - tipLenMm);
            const effCap = explicitUnlimitedRescue
                ? maxAngleDeg
                : maxStableAngleForSpanDeg(estLen, maxAngleDeg, shaftDiaMm);
            if (angleDeg > effCap + 1e-4) continue;

            let isBalancedOpposing = false;
            if (lateralMm > 1e-4 && sibs.length > 0) {
                const ux = (target.x - knot.pos.x) / lateralMm;
                const uy = (target.y - knot.pos.y) / lateralMm;
                let tooCloseAzimuth = false;
                for (const sib of sibs) {
                    if (Math.hypot(sib.dirX, sib.dirY) < 1e-4) continue;
                    const dot = ux * sib.dirX + uy * sib.dirY;
                    if (dot > KNOT_AZIMUTH_MIN_SEP_COS) {
                        tooCloseAzimuth = true;
                        break;
                    }
                    if (
                        symmetricConsolidation
                        && dot <= SYMMETRIC_OPPOSING_KNOT_DOT_MAX
                        && sib.hasTip
                        && Math.abs(sib.tipZ - target.z) <= SYMMETRIC_OPPOSING_TIP_Z_TOL_MM
                    ) {
                        isBalancedOpposing = true;
                    }
                }
                if (tooCloseAzimuth) continue;
            }

            const snapSlackMm = isBalancedOpposing
                ? SYMMETRIC_OPPOSING_KNOT_SNAP_SLACK_MM
                : KNOT_SNAP_SPAN_SLACK_MM;
            if (continuousSpanMm !== null && spanMm > continuousSpanMm + snapSlackMm) continue;

            const scoreBonusMm = isBalancedOpposing ? SYMMETRIC_OPPOSING_KNOT_BONUS_MM : 0;
            const effectiveSpanMm = spanMm + scoreBonusMm;
            const isBetter = !best
                || (symmetricConsolidation
                    ? (effectiveSpanMm < best.effectiveSpanMm - 1e-9
                        || (Math.abs(effectiveSpanMm - best.effectiveSpanMm) <= 1e-9 && dist2 < best.dist2 - 1e-12))
                    : dist2 < best.dist2 - 1e-12);
            if (isBetter) {
                best = { knot, dist2, angleDeg, scoreBonusMm, effectiveSpanMm };
            }
        }
        return best ? { knot: best.knot, dist2: best.dist2, angleDeg: best.angleDeg, scoreBonusMm: best.scoreBonusMm } : null;
    };

    for (const group of segGroups) {
        const entity = hostEntityInDraft(draft, group.hostTypeId, group.hostId);
        if (!entity) continue;
        const segIdx = (entity.segments ?? []).findIndex((s) => s.id === group.segmentId);
        const seg = segIdx >= 0 ? entity.segments[segIdx] : undefined;
        if (!seg) continue;

        const isGrid = gridHostIds.has(group.hostId);
        const limit = isGrid ? gridHostFanRadiusMm : fanRadiusMm;
        const derivedRescueSpanMm = rescueSpanOverrideMm
            ?? (maxAngleDeg > 0 ? limit / Math.sin((maxAngleDeg * Math.PI) / 180) : maxUnbracedSpanMm);
        const rescueSpanMm = explicitUnlimitedRescue
            ? Number.POSITIVE_INFINITY
            : Math.min(maxUnbracedSpanMm, derivedRescueSpanMm);
        const maxTier1SpanMm = Math.min(limit, maxUnbracedSpanMm);

        // Single-sample groups preserve exact discrete sample evaluation unless
        // the caller supplied >= 2 samples along the segment.
        if (group.sampleCount === 1) {
            discreteOnly.push(group.singleSample);
            continue;
        }

        const span = resolveHostSegmentSpan(draft, entity, seg);
        if (!span) continue;
        const segMinLateral = minPlanDistanceToSegment(target, span.start, span.end);
        if (segMinLateral < nearestHostMm) nearestHostMm = segMinLateral;

        const segKnots = [
            ...(knotsByShaftId.get(seg.id) ?? []),
            ...(segIdx === 0 ? (knotsByShaftId.get(group.hostId) ?? []) : []),
        ];

        const t1 = projectTipOntoSegmentCone({
            start: span.start,
            end: span.end,
            tip: target,
            limitMm: limit,
            maxSpanMm: maxTier1SpanMm,
            maxAngleDeg,
            shaftDiaMm,
            tipLenMm,
            tMin: group.minT,
            tMax: group.maxT,
            explicitUnlimitedRescue,
        });
        if (t1.hit) {
            if (t1.hit.lateralMm < nearestSteepMm) {
                nearestSteepMm = t1.hit.lateralMm;
                steepAngleDeg = t1.hit.angleDeg;
            }
            const snapped = trySnapToExistingKnot(
                segKnots,
                limit,
                maxTier1SpanMm,
                group.minT,
                group.maxT,
                span.start,
                span.end,
                t1.hit.spanMm,
            );
            if (snapped) {
                const kT = typeof snapped.knot.t === 'number' ? snapped.knot.t : t1.hit.t;
                candidates.push({
                    sp: {
                        ...group.singleSample,
                        t: kT,
                        pos: { ...snapped.knot.pos },
                        diameter: group.diameter,
                    },
                    dist2: snapped.dist2,
                    angleDeg: snapped.angleDeg,
                    reuseKnotId: snapped.knot.id,
                    ...(snapped.scoreBonusMm !== 0 ? { knotScoreBonusMm: snapped.scoreBonusMm } : {}),
                });
                if (symmetricConsolidation) {
                    candidates.push({
                        sp: {
                            ...group.singleSample,
                            t: t1.hit.t,
                            pos: t1.hit.pos,
                            diameter: group.diameter,
                        },
                        dist2: t1.hit.dist2,
                        angleDeg: t1.hit.angleDeg,
                    });
                }
                const discreteFloorT = symmetricConsolidation ? Math.min(kT, t1.hit.t) : kT;
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < discreteFloorT - 0.03) discreteOnly.push(s);
                }
            } else {
                candidates.push({
                    sp: {
                        ...group.singleSample,
                        t: t1.hit.t,
                        pos: t1.hit.pos,
                        diameter: group.diameter,
                    },
                    dist2: t1.hit.dist2,
                    angleDeg: t1.hit.angleDeg,
                });
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < t1.hit.t - 0.03) discreteOnly.push(s);
                }
            }
            continue;
        }

        recordRefusal(t1.refusal);
        const t2 = projectTipOntoSegmentCone({
            start: span.start,
            end: span.end,
            tip: target,
            limitMm: limit,
            maxSpanMm: rescueSpanMm,
            maxAngleDeg,
            shaftDiaMm,
            tipLenMm,
            tMin: group.minT,
            tMax: group.maxT,
            explicitUnlimitedRescue,
        });
        if (t2.hit) {
            if (t2.hit.lateralMm < nearestSteepMm) {
                nearestSteepMm = t2.hit.lateralMm;
                steepAngleDeg = t2.hit.angleDeg;
            }
            const snapped = trySnapToExistingKnot(
                segKnots,
                limit,
                rescueSpanMm,
                group.minT,
                group.maxT,
                span.start,
                span.end,
                t2.hit.spanMm,
            );
            if (snapped) {
                const kT = typeof snapped.knot.t === 'number' ? snapped.knot.t : t2.hit.t;
                rescue.push({
                    sp: {
                        ...group.singleSample,
                        t: kT,
                        pos: { ...snapped.knot.pos },
                        diameter: group.diameter,
                    },
                    dist2: snapped.dist2,
                    angleDeg: snapped.angleDeg,
                    reuseKnotId: snapped.knot.id,
                    ...(snapped.scoreBonusMm !== 0 ? { knotScoreBonusMm: snapped.scoreBonusMm } : {}),
                });
                if (symmetricConsolidation) {
                    rescue.push({
                        sp: {
                            ...group.singleSample,
                            t: t2.hit.t,
                            pos: t2.hit.pos,
                            diameter: group.diameter,
                        },
                        dist2: t2.hit.dist2,
                        angleDeg: t2.hit.angleDeg,
                    });
                }
                const discreteFloorT = symmetricConsolidation ? Math.min(kT, t2.hit.t) : kT;
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < discreteFloorT - 0.03) discreteOnly.push(s);
                }
            } else {
                rescue.push({
                    sp: {
                        ...group.singleSample,
                        t: t2.hit.t,
                        pos: t2.hit.pos,
                        diameter: group.diameter,
                    },
                    dist2: t2.hit.dist2,
                    angleDeg: t2.hit.angleDeg,
                });
                for (const s of group.samples) {
                    if (typeof s.t === 'number' && s.t < t2.hit.t - 0.03) discreteOnly.push(s);
                }
            }
        } else {
            recordRefusal(t2.refusal);
        }
    }

    // Fallback discrete evaluation for synthetic sample pools omitting segmentId or
    // single-sample segment inputs.
    const maxUnbracedSpanSq = maxUnbracedSpanMm * maxUnbracedSpanMm;
    for (const sp of discreteOnly) {
        const isGrid = gridHostIds.has(sp.hostId);
        const limit = isGrid ? gridHostFanRadiusMm : fanRadiusMm;
        const ddx = sp.pos.x - target.x;
        const ddy = sp.pos.y - target.y;
        const ddz = sp.pos.z - target.z;
        const dist2 = ddx * ddx + ddy * ddy + ddz * ddz;
        const lateral2 = ddx * ddx + ddy * ddy;
        const lateralMm = Math.sqrt(lateral2);
        if (lateralMm < nearestHostMm) nearestHostMm = lateralMm;
        if (lateral2 > limit * limit) continue;

        const inReach = dist2 <= limit * limit && dist2 <= maxUnbracedSpanSq;
        const derivedRescueSpanMm = rescueSpanOverrideMm
            ?? (maxAngleDeg > 0 ? limit / Math.sin((maxAngleDeg * Math.PI) / 180) : maxUnbracedSpanMm);
        const rescueSpanMm = explicitUnlimitedRescue
            ? Number.POSITIVE_INFINITY
            : Math.min(maxUnbracedSpanMm, derivedRescueSpanMm);
        const inRescue = dist2 <= rescueSpanMm * rescueSpanMm;
        if (!inReach && !inRescue) continue;

        const vDist = target.z - sp.pos.z;
        if (vDist < 0.4) {
            recordRefusal('sameZ');
            continue;
        }
        const spanMm = Math.sqrt(dist2);
        const angleDeg = (Math.atan2(lateralMm, vDist) * 180) / Math.PI;
        const estShaftLenMm = Math.max(0.5, spanMm - tipLenMm);
        const effectiveMaxAngleDeg = explicitUnlimitedRescue
            ? maxAngleDeg
            : maxStableAngleForSpanDeg(estShaftLenMm, maxAngleDeg, shaftDiaMm);
        if (angleDeg > effectiveMaxAngleDeg) {
            recordRefusal('angle');
            continue;
        }
        if (lateralMm < nearestSteepMm) {
            nearestSteepMm = lateralMm;
            steepAngleDeg = angleDeg;
        }
        (inReach ? candidates : rescue).push({ sp, dist2, angleDeg });
    }

    return {
        candidates,
        rescue,
        refusal,
        nearestHostMm,
        nearestSteepMm,
        steepAngleDeg,
    };
}

// ---------------------------------------------------------------------------
// Tapered-Frustum Leaf/Cone Crossing Check
// ---------------------------------------------------------------------------

type TaperPathRecord =
    | {
        kind: 'host';
        id: string;
        segments: Array<{ start: Vec3; end: Vec3; radius: number }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'branch';
        id: string;
        parentShaftId?: string;
        segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number; isCone?: boolean }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'leaf';
        id: string;
        parentShaftId?: string;
        parentKnotPos: Vec3;
        tip: Vec3;
        baseRadiusMm: number;
        tipRadiusMm: number;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'brace';
        id: string;
        a: Vec3;
        b: Vec3;
        radius: number;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'tapered';
        id: string;
        segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    };

interface TaperPathIndex {
    records: TaperPathRecord[];
    buckets: Map<string, number[]>;
    deadRecordIndices: Set<number>;
    recordIdxById: Map<string, number>;
}

const taperPathIndexCache = new WeakMap<SupportState, { version: number; index: TaperPathIndex }>();
let taperPathIndexBuildCount = 0;
let activeRehostExcludedMemberId: string | undefined;

export function getTaperPathIndexBuildCount(): number {
    return taperPathIndexBuildCount;
}

function taperCellKey(ix: number, iy: number, iz: number): string {
    return `${ix},${iy},${iz}`;
}

function buildTaperPathIndex(draft: SupportState): TaperPathIndex {
    const records: TaperPathRecord[] = [];
    for (const descriptor of GRID_HOST_TYPES) {
        const collection = draft[descriptor.location.key] as unknown as
            Record<string, { rootId?: string; parentKnotId?: string; segments: Segment[]; contactCone?: { pos: Vec3 } }> | undefined;
        if (!collection) continue;
        for (const candidateId in collection) {
            const entity = collection[candidateId];
            const segments: Array<{ start: Vec3; end: Vec3; radius: number }> = [];
            let minX = Infinity, minY = Infinity, minZ = Infinity;
            let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
            for (const seg of entity.segments ?? []) {
                const span = resolveHostSegmentSpan(draft, entity, seg);
                if (!span) continue;
                const radius = (seg.diameter ?? 1.0) * 0.5;
                segments.push({ start: span.start, end: span.end, radius });
                minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
                minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
                minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
                maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
                maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
                maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
            }
            if (segments.length > 0) {
                records.push({ kind: 'host', id: candidateId, segments, minX, minY, minZ, maxX, maxY, maxZ });
            }
        }
    }

    const knots = draft.knots ?? {};
    for (const branchId in draft.branches ?? {}) {
        const branch = draft.branches[branchId];
        if (!branch) continue;
        const parentShaftId = branch.parentKnotId ? knots[branch.parentKnotId]?.parentShaftId : undefined;
        const segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number; isCone?: boolean }> = [];
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        let lastEnd: Vec3 | undefined;
        let lastRadius = 0.45;
        for (const seg of branch.segments ?? []) {
            const span = resolveHostSegmentSpan(draft, branch, seg);
            if (!span) continue;
            const radius = (seg.diameter ?? 0.9) * 0.5;
            segments.push({ start: span.start, end: span.end, startRadius: radius, endRadius: radius });
            lastEnd = span.end;
            lastRadius = radius;
            minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
            minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
            minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
            maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
            maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
            maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
        }
        const tipPos = branch.contactCone?.pos;
        if (tipPos && lastEnd && Math.hypot(tipPos.x - lastEnd.x, tipPos.y - lastEnd.y, tipPos.z - lastEnd.z) > 1e-3) {
            const coneProfile = branch.contactCone?.profile;
            const coneBaseR = Math.max(0.18, (coneProfile?.bodyDiameterMm ?? lastRadius * 2) * 0.5);
            const coneTipR = Math.max(0.1, (coneProfile?.contactDiameterMm ?? 0.28) * 0.5);
            const coneMaxR = Math.max(coneBaseR, coneTipR);
            segments.push({ start: lastEnd, end: tipPos, startRadius: coneBaseR, endRadius: coneTipR, isCone: true });
            minX = Math.min(minX, lastEnd.x - coneMaxR, tipPos.x - coneMaxR);
            minY = Math.min(minY, lastEnd.y - coneMaxR, tipPos.y - coneMaxR);
            minZ = Math.min(minZ, lastEnd.z - coneMaxR, tipPos.z - coneMaxR);
            maxX = Math.max(maxX, lastEnd.x + coneMaxR, tipPos.x + coneMaxR);
            maxY = Math.max(maxY, lastEnd.y + coneMaxR, tipPos.y + coneMaxR);
            maxZ = Math.max(maxZ, lastEnd.z + coneMaxR, tipPos.z + coneMaxR);
        }
        if (segments.length > 0) {
            records.push({ kind: 'branch', id: branchId, parentShaftId, segments, minX, minY, minZ, maxX, maxY, maxZ });
        }
    }

    for (const leafId in draft.leaves ?? {}) {
        const leaf = draft.leaves[leafId];
        const tip = leaf?.contactCone?.pos;
        const parentKnot = leaf?.parentKnotId ? knots[leaf.parentKnotId] : undefined;
        if (!tip || !parentKnot) continue;
        const baseRadiusMm = (leaf.contactCone.profile?.bodyDiameterMm ?? 0.8) * 0.5;
        const tipRadiusMm = (leaf.contactCone.profile?.contactDiameterMm ?? 0.28) * 0.5;
        const maxR = Math.max(baseRadiusMm, tipRadiusMm);
        records.push({
            kind: 'leaf',
            id: leafId,
            parentShaftId: parentKnot.parentShaftId,
            parentKnotPos: parentKnot.pos,
            tip,
            baseRadiusMm,
            tipRadiusMm,
            minX: Math.min(parentKnot.pos.x, tip.x) - maxR,
            minY: Math.min(parentKnot.pos.y, tip.y) - maxR,
            minZ: Math.min(parentKnot.pos.z, tip.z) - maxR,
            maxX: Math.max(parentKnot.pos.x, tip.x) + maxR,
            maxY: Math.max(parentKnot.pos.y, tip.y) + maxR,
            maxZ: Math.max(parentKnot.pos.z, tip.z) + maxR,
        });
    }

    for (const braceId in draft.braces ?? {}) {
        const brace = draft.braces[braceId];
        if (!brace) continue;
        const a = knots[brace.startKnotId]?.pos;
        const b = knots[brace.endKnotId]?.pos;
        if (!a || !b) continue;
        const radius = (brace.profile?.diameter ?? 0.9) * 0.5;
        records.push({
            kind: 'brace',
            id: braceId,
            a,
            b,
            radius,
            minX: Math.min(a.x, b.x) - radius,
            minY: Math.min(a.y, b.y) - radius,
            minZ: Math.min(a.z, b.z) - radius,
            maxX: Math.max(a.x, b.x) + radius,
            maxY: Math.max(a.y, b.y) + radius,
            maxZ: Math.max(a.z, b.z) + radius,
        });
    }

    for (const twigId in draft.twigs ?? {}) {
        const twig = draft.twigs[twigId];
        if (!twig) continue;
        const seg = twig.segments?.[0];
        const a = seg?.bottomJoint?.pos ?? twig.contactDiskA?.pos;
        const b = seg?.topJoint?.pos ?? twig.contactDiskB?.pos;
        if (!a || !b) continue;
        const radius = Math.max(0.08, (seg?.diameter ?? twig.contactDiskA?.contactDiameterMm ?? 0.22) * 0.5);
        records.push({
            kind: 'brace',
            id: twigId,
            a,
            b,
            radius,
            minX: Math.min(a.x, b.x) - radius,
            minY: Math.min(a.y, b.y) - radius,
            minZ: Math.min(a.z, b.z) - radius,
            maxX: Math.max(a.x, b.x) + radius,
            maxY: Math.max(a.y, b.y) + radius,
            maxZ: Math.max(a.z, b.z) + radius,
        });
    }

    const pushTaperedSegments = (
        id: string,
        segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number }>,
    ) => {
        if (segments.length === 0) return;
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const s of segments) {
            const r = Math.max(s.startRadius, s.endRadius);
            minX = Math.min(minX, s.start.x - r, s.end.x - r);
            minY = Math.min(minY, s.start.y - r, s.end.y - r);
            minZ = Math.min(minZ, s.start.z - r, s.end.z - r);
            maxX = Math.max(maxX, s.start.x + r, s.end.x + r);
            maxY = Math.max(maxY, s.start.y + r, s.end.y + r);
            maxZ = Math.max(maxZ, s.start.z + r, s.end.z + r);
        }
        records.push({ kind: 'tapered', id, segments, minX, minY, minZ, maxX, maxY, maxZ });
    };

    for (const stickId in draft.sticks ?? {}) {
        const stick = draft.sticks[stickId];
        if (!stick) continue;
        const segs: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number }> = [];
        const stickSegs = stick.segments ?? [];
        let prevEnd = stick.contactConeA?.pos;
        let firstStart: Vec3 | undefined;
        let firstR = 0.5;
        let lastEnd: Vec3 | undefined;
        let lastR = 0.5;
        for (let i = 0; i < stickSegs.length; i++) {
            const seg = stickSegs[i];
            const isLast = i === stickSegs.length - 1;
            const start = seg.bottomJoint?.pos ?? prevEnd;
            const end = seg.topJoint?.pos ?? (isLast ? stick.contactConeB?.pos : undefined);
            if (!start || !end) {
                prevEnd = seg.topJoint?.pos ?? prevEnd;
                continue;
            }
            const radius = Math.max(0.08, (seg.diameter ?? stick.contactConeA?.profile?.bodyDiameterMm ?? 1.0) * 0.5);
            segs.push({ start, end, startRadius: radius, endRadius: radius });
            if (!firstStart) {
                firstStart = start;
                firstR = radius;
            }
            lastEnd = end;
            lastR = radius;
            prevEnd = end;
        }
        const coneA = stick.contactConeA;
        const coneB = stick.contactConeB;
        if (stickSegs.length === 0 && coneA?.pos && coneB?.pos) {
            const rA = Math.max(0.08, (coneA.profile?.bodyDiameterMm ?? coneA.profile?.contactDiameterMm ?? 1.0) * 0.5);
            const rB = Math.max(0.08, (coneB.profile?.bodyDiameterMm ?? coneB.profile?.contactDiameterMm ?? 1.0) * 0.5);
            segs.push({ start: coneA.pos, end: coneB.pos, startRadius: rA, endRadius: rB });
        } else {
            if (coneA?.pos && firstStart && Math.hypot(coneA.pos.x - firstStart.x, coneA.pos.y - firstStart.y, coneA.pos.z - firstStart.z) > 1e-3) {
                const tipR = Math.max(0.08, (coneA.profile?.contactDiameterMm ?? 0.28) * 0.5);
                const bodyR = Math.max(tipR, (coneA.profile?.bodyDiameterMm ?? firstR * 2) * 0.5);
                segs.push({ start: coneA.pos, end: firstStart, startRadius: tipR, endRadius: bodyR });
            }
            if (coneB?.pos && lastEnd && Math.hypot(coneB.pos.x - lastEnd.x, coneB.pos.y - lastEnd.y, coneB.pos.z - lastEnd.z) > 1e-3) {
                const bodyR = Math.max(0.08, (coneB.profile?.bodyDiameterMm ?? lastR * 2) * 0.5);
                const tipR = Math.max(0.08, (coneB.profile?.contactDiameterMm ?? 0.28) * 0.5);
                segs.push({ start: lastEnd, end: coneB.pos, startRadius: bodyR, endRadius: tipR });
            }
        }
        pushTaperedSegments(stickId, segs);
    }

    for (const ksId in draft.kickstands ?? {}) {
        const ks = draft.kickstands[ksId];
        if (!ks) continue;
        const root = ks.rootId ? draft.roots?.[ks.rootId] : undefined;
        const rootTop = root ? {
            x: root.transform.pos.x,
            y: root.transform.pos.y,
            z: root.transform.pos.z + (root.diskHeight ?? 0) + (root.coneHeight ?? 0),
        } : undefined;
        const hostKnotPos = ks.hostKnotId ? knots[ks.hostKnotId]?.pos : undefined;
        const ksSegs = ks.segments ?? [];
        const segs: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number }> = [];
        let prevEnd: Vec3 | undefined;
        for (let i = 0; i < ksSegs.length; i++) {
            const seg = ksSegs[i];
            const isFirst = i === 0;
            const isLast = i === ksSegs.length - 1;
            const start = seg.bottomJoint?.pos ?? (isFirst ? rootTop : prevEnd);
            const end = seg.topJoint?.pos ?? (isLast ? hostKnotPos : undefined);
            if (!start || !end) {
                prevEnd = seg.topJoint?.pos ?? prevEnd;
                continue;
            }
            const baseR = Math.max(0.08, (seg.diameter ?? ks.profile?.bodyDiameterMm ?? 1.0) * 0.5);
            const startRadius = isLast && ks.profile
                ? Math.max(0.08, (ks.profile.terminalStartDiameterMm ?? seg.diameter ?? ks.profile.bodyDiameterMm ?? 1.0) * 0.5)
                : baseR;
            const endRadius = isLast && ks.profile
                ? Math.max(0.08, (ks.profile.terminalEndDiameterMm ?? seg.diameter ?? ks.profile.bodyDiameterMm ?? 1.0) * 0.5)
                : baseR;
            segs.push({ start, end, startRadius, endRadius });
            prevEnd = end;
        }
        pushTaperedSegments(ksId, segs);
    }

    const buckets = new Map<string, number[]>();
    const recordIdxById = new Map<string, number>();
    for (let i = 0; i < records.length; i++) {
        const r = records[i];
        recordIdxById.set(r.id, i);
        const x0 = Math.floor(r.minX / TAPER_PATH_CELL_MM);
        const x1 = Math.floor(r.maxX / TAPER_PATH_CELL_MM);
        const y0 = Math.floor(r.minY / TAPER_PATH_CELL_MM);
        const y1 = Math.floor(r.maxY / TAPER_PATH_CELL_MM);
        const z0 = Math.floor(r.minZ / TAPER_PATH_CELL_MM);
        const z1 = Math.floor(r.maxZ / TAPER_PATH_CELL_MM);
        for (let ix = x0; ix <= x1; ix++) {
            for (let iy = y0; iy <= y1; iy++) {
                for (let iz = z0; iz <= z1; iz++) {
                    const key = taperCellKey(ix, iy, iz);
                    const list = buckets.get(key);
                    if (list) list.push(i);
                    else buckets.set(key, [i]);
                }
            }
        }
    }
    return { records, buckets, deadRecordIndices: new Set<number>(), recordIdxById };
}

function buildSingleTaperPathRecord(
    draft: SupportState,
    kind: SupportTypeId,
    entityId: string,
): TaperPathRecord | null {
    const knots = draft.knots ?? {};
    if (kind === 'leaf') {
        const leaf = draft.leaves?.[entityId];
        const tip = leaf?.contactCone?.pos;
        const parentKnot = leaf?.parentKnotId ? knots[leaf.parentKnotId] : undefined;
        if (!tip || !parentKnot) return null;
        const baseRadiusMm = (leaf.contactCone.profile?.bodyDiameterMm ?? 0.8) * 0.5;
        const tipRadiusMm = (leaf.contactCone.profile?.contactDiameterMm ?? 0.28) * 0.5;
        const maxR = Math.max(baseRadiusMm, tipRadiusMm);
        return {
            kind: 'leaf',
            id: entityId,
            parentShaftId: parentKnot.parentShaftId,
            parentKnotPos: parentKnot.pos,
            tip,
            baseRadiusMm,
            tipRadiusMm,
            minX: Math.min(parentKnot.pos.x, tip.x) - maxR,
            minY: Math.min(parentKnot.pos.y, tip.y) - maxR,
            minZ: Math.min(parentKnot.pos.z, tip.z) - maxR,
            maxX: Math.max(parentKnot.pos.x, tip.x) + maxR,
            maxY: Math.max(parentKnot.pos.y, tip.y) + maxR,
            maxZ: Math.max(parentKnot.pos.z, tip.z) + maxR,
        };
    }
    if (kind === 'branch') {
        const branch = draft.branches?.[entityId];
        if (!branch) return null;
        const parentShaftId = branch.parentKnotId ? knots[branch.parentKnotId]?.parentShaftId : undefined;
        const segments: Array<{ start: Vec3; end: Vec3; startRadius: number; endRadius: number; isCone?: boolean }> = [];
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        let lastEnd: Vec3 | undefined;
        let lastRadius = 0.45;
        for (const seg of branch.segments ?? []) {
            const span = resolveHostSegmentSpan(draft, branch, seg);
            if (!span) continue;
            const radius = (seg.diameter ?? 0.9) * 0.5;
            segments.push({ start: span.start, end: span.end, startRadius: radius, endRadius: radius });
            lastEnd = span.end;
            lastRadius = radius;
            minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
            minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
            minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
            maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
            maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
            maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
        }
        const tipPos = branch.contactCone?.pos;
        if (tipPos && lastEnd && Math.hypot(tipPos.x - lastEnd.x, tipPos.y - lastEnd.y, tipPos.z - lastEnd.z) > 1e-3) {
            const coneProfile = branch.contactCone?.profile;
            const coneBaseR = Math.max(0.18, (coneProfile?.bodyDiameterMm ?? lastRadius * 2) * 0.5);
            const coneTipR = Math.max(0.1, (coneProfile?.contactDiameterMm ?? 0.28) * 0.5);
            const coneMaxR = Math.max(coneBaseR, coneTipR);
            segments.push({ start: lastEnd, end: tipPos, startRadius: coneBaseR, endRadius: coneTipR, isCone: true });
            minX = Math.min(minX, lastEnd.x - coneMaxR, tipPos.x - coneMaxR);
            minY = Math.min(minY, lastEnd.y - coneMaxR, tipPos.y - coneMaxR);
            minZ = Math.min(minZ, lastEnd.z - coneMaxR, tipPos.z - coneMaxR);
            maxX = Math.max(maxX, lastEnd.x + coneMaxR, tipPos.x + coneMaxR);
            maxY = Math.max(maxY, lastEnd.y + coneMaxR, tipPos.y + coneMaxR);
            maxZ = Math.max(maxZ, lastEnd.z + coneMaxR, tipPos.z + coneMaxR);
        }
        return segments.length > 0
            ? { kind: 'branch', id: entityId, parentShaftId, segments, minX, minY, minZ, maxX, maxY, maxZ }
            : null;
    }
    if (kind === 'trunk' || kind === 'stump') {
        const coll = kind === 'trunk' ? draft.trunks : draft.stumps;
        const entity = coll?.[entityId];
        if (!entity) return null;
        const segments: Array<{ start: Vec3; end: Vec3; radius: number }> = [];
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const seg of entity.segments ?? []) {
            const span = resolveHostSegmentSpan(draft, entity, seg);
            if (!span) continue;
            const radius = (seg.diameter ?? 1.0) * 0.5;
            segments.push({ start: span.start, end: span.end, radius });
            minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
            minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
            minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
            maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
            maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
            maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
        }
        return segments.length > 0
            ? { kind: 'host', id: entityId, segments, minX, minY, minZ, maxX, maxY, maxZ }
            : null;
    }
    return null;
}

/**
 * Incrementally update a warm `TaperPathIndex` across local entity additions/removals
 * so large multi-thousand-support merge passes avoid `O(N)` full index rebuilds per merge.
 */
export function syncTaperPathIndexIncremental(
    prevDraft: SupportState,
    nextDraft: SupportState,
    expectedPrevVersion: number,
    mutations: {
        removedIds?: Iterable<string>;
        added?: ReadonlyArray<{ kind: SupportTypeId; id: string }>;
    },
): void {
    const cached = taperPathIndexCache.get(prevDraft);
    if (!cached || cached.version !== expectedPrevVersion) return;
    const index = cached.index;
    if (mutations.removedIds) {
        for (const remId of mutations.removedIds) {
            const prevIdx = index.recordIdxById.get(remId);
            if (prevIdx !== undefined) {
                index.deadRecordIndices.add(prevIdx);
                index.recordIdxById.delete(remId);
            }
        }
    }
    if (mutations.added) {
        for (const item of mutations.added) {
            const prevIdx = index.recordIdxById.get(item.id);
            if (prevIdx !== undefined) {
                index.deadRecordIndices.add(prevIdx);
                index.recordIdxById.delete(item.id);
            }
            const rec = buildSingleTaperPathRecord(nextDraft, item.kind, item.id);
            if (!rec) continue;
            const newIdx = index.records.length;
            index.records.push(rec);
            index.recordIdxById.set(item.id, newIdx);
            const x0 = Math.floor(rec.minX / TAPER_PATH_CELL_MM);
            const x1 = Math.floor(rec.maxX / TAPER_PATH_CELL_MM);
            const y0 = Math.floor(rec.minY / TAPER_PATH_CELL_MM);
            const y1 = Math.floor(rec.maxY / TAPER_PATH_CELL_MM);
            const z0 = Math.floor(rec.minZ / TAPER_PATH_CELL_MM);
            const z1 = Math.floor(rec.maxZ / TAPER_PATH_CELL_MM);
            for (let ix = x0; ix <= x1; ix++) {
                for (let iy = y0; iy <= y1; iy++) {
                    for (let iz = z0; iz <= z1; iz++) {
                        const key = taperCellKey(ix, iy, iz);
                        const list = index.buckets.get(key);
                        if (list) list.push(newIdx);
                        else index.buckets.set(key, [newIdx]);
                    }
                }
            }
        }
    }
    taperPathIndexCache.set(nextDraft, { version: draftVersion(nextDraft), index });
}

function queryTaperPathIndex(
    index: TaperPathIndex,
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
): TaperPathRecord[] {
    const x0 = Math.floor(minX / TAPER_PATH_CELL_MM);
    const x1 = Math.floor(maxX / TAPER_PATH_CELL_MM);
    const y0 = Math.floor(minY / TAPER_PATH_CELL_MM);
    const y1 = Math.floor(maxY / TAPER_PATH_CELL_MM);
    const z0 = Math.floor(minZ / TAPER_PATH_CELL_MM);
    const z1 = Math.floor(maxZ / TAPER_PATH_CELL_MM);
    const seen = new Set<number>();
    const out: TaperPathRecord[] = [];
    for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
            for (let iz = z0; iz <= z1; iz++) {
                const list = index.buckets.get(taperCellKey(ix, iy, iz));
                if (!list) continue;
                for (const idx of list) {
                    if (index.deadRecordIndices.has(idx) || seen.has(idx)) continue;
                    seen.add(idx);
                    const r = index.records[idx];
                    if (r.maxX < minX || r.minX > maxX || r.maxY < minY || r.minY > maxY || r.maxZ < minZ || r.minZ > maxZ) continue;
                    out.push(r);
                }
            }
        }
    }
    return out;
}

function taperPathIndexFor(draft: SupportState): TaperPathIndex {
    const version = draftVersion(draft);
    const cached = taperPathIndexCache.get(draft);
    if (cached && cached.version === version) return cached.index;
    const index = buildTaperPathIndex(draft);
    taperPathIndexBuildCount++;
    taperPathIndexCache.set(draft, { version, index });
    return index;
}

function segmentClosestPair(
    p1: Vec3,
    p2: Vec3,
    p3: Vec3,
    p4: Vec3,
): { distSq: number; s: number; t: number } {
    const d1x = p2.x - p1.x, d1y = p2.y - p1.y, d1z = p2.z - p1.z;
    const d2x = p4.x - p3.x, d2y = p4.y - p3.y, d2z = p4.z - p3.z;
    const rx = p1.x - p3.x, ry = p1.y - p3.y, rz = p1.z - p3.z;
    const a = d1x * d1x + d1y * d1y + d1z * d1z;
    const e = d2x * d2x + d2y * d2y + d2z * d2z;
    const f = d2x * rx + d2y * ry + d2z * rz;
    const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

    let s = 0;
    let t = 0;
    if (a < 1e-9) {
        if (e >= 1e-9) t = clamp01(f / e);
    } else {
        const c = d1x * rx + d1y * ry + d1z * rz;
        if (e < 1e-9) {
            s = clamp01(-c / a);
        } else {
            const b = d1x * d2x + d1y * d2y + d1z * d2z;
            const denom = a * e - b * b;
            if (denom !== 0) s = clamp01((b * f - c * e) / denom);
            t = (b * s + f) / e;
            if (t < 0) {
                t = 0;
                s = clamp01(-c / a);
            } else if (t > 1) {
                t = 1;
                s = clamp01((b - c) / a);
            }
        }
    }

    const c1x = p1.x + d1x * s, c1y = p1.y + d1y * s, c1z = p1.z + d1z * s;
    const c2x = p3.x + d2x * t, c2y = p3.y + d2y * t, c2z = p3.z + d2z * t;
    const dx = c1x - c2x, dy = c1y - c2y, dz = c1z - c2z;
    return { distSq: dx * dx + dy * dy + dz * dz, s, t };
}

function closestTOnSegment(p: Vec3, a: Vec3, b: Vec3): { t: number; dist: number } {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const lenSq = dx * dx + dy * dy + dz * dz;
    const t = lenSq > 1e-12 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy + (p.z - a.z) * dz) / lenSq)) : 0;
    const qx = a.x + dx * t - p.x;
    const qy = a.y + dy * t - p.y;
    const qz = a.z + dz * t - p.z;
    return { t, dist: Math.hypot(qx, qy, qz) };
}

function frustumCrossesTaperedObstacle(
    kStart: Vec3,
    kEnd: Vec3,
    r1Start: number,
    r1End: number,
    oStart: Vec3,
    oEnd: Vec3,
    r2Start: number,
    r2End: number,
): boolean {
    const maxR1 = Math.max(r1Start, r1End);
    const maxR2 = Math.max(r2Start, r2End);
    const bound = maxR1 + maxR2;
    const minX = Math.min(kStart.x, kEnd.x), maxX = Math.max(kStart.x, kEnd.x);
    if (maxX + bound < Math.min(oStart.x, oEnd.x) || minX - bound > Math.max(oStart.x, oEnd.x)) return false;
    const minY = Math.min(kStart.y, kEnd.y), maxY = Math.max(kStart.y, kEnd.y);
    if (maxY + bound < Math.min(oStart.y, oEnd.y) || minY - bound > Math.max(oStart.y, oEnd.y)) return false;
    const minZ = Math.min(kStart.z, kEnd.z), maxZ = Math.max(kStart.z, kEnd.z);
    if (maxZ + bound < Math.min(oStart.z, oEnd.z) || minZ - bound > Math.max(oStart.z, oEnd.z)) return false;

    const closest = segmentClosestPair(kStart, kEnd, oStart, oEnd);
    if (closest.distSq >= bound * bound) return false;

    const minR1 = Math.min(r1Start, r1End);
    const minR2 = Math.min(r2Start, r2End);
    const inner = minR1 + minR2;
    if (closest.distSq < inner * inner) return true;

    const dx = kEnd.x - kStart.x;
    const dy = kEnd.y - kStart.y;
    const dz = kEnd.z - kStart.z;
    const gapAt = (u: number): number => {
        const px = kStart.x + dx * u;
        const py = kStart.y + dy * u;
        const pz = kStart.z + dz * u;
        const hit = closestTOnSegment({ x: px, y: py, z: pz }, oStart, oEnd);
        const r1 = r1Start + (r1End - r1Start) * u;
        const r2 = r2Start + (r2End - r2Start) * hit.t;
        return hit.dist - (r1 + r2);
    };

    let bestU = closest.s;
    let bestGap = gapAt(bestU);
    if (bestGap < 0) return true;

    const STEPS = 8;
    for (let i = 0; i <= STEPS; i++) {
        const u = i / STEPS;
        const g = gapAt(u);
        if (g < 0) return true;
        if (g < bestGap) {
            bestGap = g;
            bestU = u;
        }
    }

    // Refine around tightest sample using local ternary search over 1/(2*STEPS) bracket.
    let lo = Math.max(0, bestU - 1 / STEPS);
    let hi = Math.min(1, bestU + 1 / STEPS);
    for (let iter = 0; iter < 6; iter++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        const g1 = gapAt(m1);
        const g2 = gapAt(m2);
        if (g1 < 0 || g2 < 0) return true;
        if (g1 < g2) hi = m2;
        else lo = m1;
    }
    return gapAt(0.5 * (lo + hi)) < 0;
}

function trimLaunchStart(start: Vec3, end: Vec3): Vec3 {
    const sx = end.x - start.x;
    const sy = end.y - start.y;
    const sz = end.z - start.z;
    const len = Math.hypot(sx, sy, sz);
    const frac = len > 0.5 ? Math.min(0.45, 1.5 / len) : 0;
    return frac > 0 ? { x: start.x + sx * frac, y: start.y + sy * frac, z: start.z + sz * frac } : start;
}

/**
 * Tapered-frustum clearance check between a contact cone `(knotPos -> tipPos)`
 * (`r_base` at `knotPos`, `r_tip` at `tipPos`) and all other support members
 * in `draft`. `excludedObstacleHostIds` ONLY skips pillars being deleted
 * immediately (never standing candidate-excluded hosts).
 */
export function leafConeCrossesSupports(
    knotPos: Vec3,
    tipPos: Vec3,
    baseRadiusMm: number,
    tipRadiusMm: number,
    draft: SupportState,
    hostId: string | null,
    options?: {
        excludedObstacleHostIds?: ReadonlySet<string>;
        excludeMemberId?: string;
        marginMm?: number;
    },
): boolean {
    const excludedObstacleHostIds = options?.excludedObstacleHostIds;
    const excludeMemberId = options?.excludeMemberId ?? activeRehostExcludedMemberId;
    const marginMm = options?.marginMm ?? 0.05;

    const rBase = Math.max(0.05, baseRadiusMm) + marginMm;
    const rTipCyl = Math.max(0.05, tipRadiusMm) + marginMm;
    const rTipLeaf = Math.max(0.05, tipRadiusMm);
    const queryPad = Math.max(rBase, rTipCyl);

    const pMinX = Math.min(knotPos.x, tipPos.x);
    const pMaxX = Math.max(knotPos.x, tipPos.x);
    const pMinY = Math.min(knotPos.y, tipPos.y);
    const pMaxY = Math.max(knotPos.y, tipPos.y);
    const pMinZ = Math.min(knotPos.z, tipPos.z);
    const pMaxZ = Math.max(knotPos.z, tipPos.z);

    const sameHostSegmentIds = new Set<string>();
    if (hostId) {
        sameHostSegmentIds.add(hostId);
        const hostTrunk = draft.trunks?.[hostId];
        if (hostTrunk) {
            for (const s of hostTrunk.segments ?? []) sameHostSegmentIds.add(s.id);
        } else {
            const hostBranch = draft.branches?.[hostId];
            if (hostBranch) {
                for (const s of hostBranch.segments ?? []) sameHostSegmentIds.add(s.id);
            }
        }
    }

    const excludeOwnSegmentIds = new Set<string>();
    if (excludeMemberId) {
        excludeOwnSegmentIds.add(excludeMemberId);
        const exBranch = draft.branches?.[excludeMemberId];
        if (exBranch) {
            for (const s of exBranch.segments ?? []) excludeOwnSegmentIds.add(s.id);
        } else {
            const exTrunk = draft.trunks?.[excludeMemberId];
            if (exTrunk) {
                for (const s of exTrunk.segments ?? []) excludeOwnSegmentIds.add(s.id);
            }
        }
    }

    const trimmedStart = trimLaunchStart(knotPos, tipPos);
    const index = taperPathIndexFor(draft);
    const records = queryTaperPathIndex(
        index,
        pMinX - queryPad,
        pMinY - queryPad,
        pMinZ - queryPad,
        pMaxX + queryPad,
        pMaxY + queryPad,
        pMaxZ + queryPad,
    );

    for (const record of records) {
        if (record.kind === 'host') {
            if (record.id === hostId || record.id === excludeMemberId) continue;
            if (excludedObstacleHostIds?.has(record.id)) continue;
            for (const seg of record.segments) {
                if (frustumCrossesTaperedObstacle(knotPos, tipPos, rBase, rTipCyl, seg.start, seg.end, seg.radius, seg.radius)) {
                    return true;
                }
            }
            continue;
        }

        if (record.kind === 'branch') {
            if (record.id === hostId || record.id === excludeMemberId) continue;
            if (excludedObstacleHostIds?.has(record.id)) continue;
            const parentShaftId = record.parentShaftId;
            if (parentShaftId && (excludedObstacleHostIds?.has(parentShaftId) || excludeOwnSegmentIds.has(parentShaftId))) {
                continue;
            }
            const sameHost = Boolean(parentShaftId && sameHostSegmentIds.has(parentShaftId));
            for (let segIdx = 0; segIdx < record.segments.length; segIdx++) {
                const seg = record.segments[segIdx];
                if (sameHost) {
                    if (seg.isCone) continue;
                    const segStart = segIdx === 0 ? trimLaunchStart(seg.start, seg.end) : seg.start;
                    const pathR = Math.min(Math.max(baseRadiusMm, tipRadiusMm), 0.18);
                    const segR = 0.18;
                    if (frustumCrossesTaperedObstacle(trimmedStart, tipPos, pathR, pathR, segStart, seg.end, segR, segR)) {
                        return true;
                    }
                } else if (
                    frustumCrossesTaperedObstacle(
                        knotPos,
                        tipPos,
                        rBase,
                        seg.isCone ? rTipLeaf : rTipCyl,
                        seg.start,
                        seg.end,
                        seg.startRadius,
                        seg.endRadius,
                    )
                ) {
                    return true;
                }
            }
            continue;
        }

        if (record.kind === 'leaf') {
            if (record.id === excludeMemberId) continue;
            const pShaft = record.parentShaftId ?? '';
            if (excludedObstacleHostIds?.has(pShaft) || excludeOwnSegmentIds.has(pShaft)) continue;
            const sameHost = Boolean(record.parentShaftId && sameHostSegmentIds.has(record.parentShaftId));
            if (sameHost) {
                const sibStart = trimLaunchStart(record.parentKnotPos, record.tip);
                const pathR = Math.min(Math.max(baseRadiusMm, tipRadiusMm), 0.18);
                const sibR = 0.18;
                if (frustumCrossesTaperedObstacle(trimmedStart, tipPos, pathR, pathR, sibStart, record.tip, sibR, sibR)) {
                    return true;
                }
            } else if (
                frustumCrossesTaperedObstacle(
                    knotPos,
                    tipPos,
                    rBase,
                    rTipLeaf,
                    record.parentKnotPos,
                    record.tip,
                    record.baseRadiusMm,
                    record.tipRadiusMm,
                )
            ) {
                return true;
            }
            continue;
        }

        if (record.id === excludeMemberId) continue;
        if (record.kind === 'tapered') {
            for (const seg of record.segments) {
                if (frustumCrossesTaperedObstacle(knotPos, tipPos, rBase, rTipCyl, seg.start, seg.end, seg.startRadius, seg.endRadius)) {
                    return true;
                }
            }
            continue;
        }
        if (frustumCrossesTaperedObstacle(knotPos, tipPos, rBase, rTipCyl, record.a, record.b, record.radius, record.radius)) {
            return true;
        }
    }

    return false;
}

/**
 * Non-vetoing soft crossing penalty (length-equivalent mm) for a candidate leaf
 * `(knotPos -> tipPos)` passing near leaves on other hosts in the cached
 * `TaperPathIndex`. Returns `(0.75 - d_min) * 1.8` when surface clearance
 * falls inside `[0.08, 0.75)` mm (clamped at `0.08` below that), and `0` when
 * clear by `>= 0.75 mm`. Never rejects candidates.
 */
export function computeLeafNearMissCrossingPenaltyMm(
    knotPos: Vec3,
    tipPos: Vec3,
    baseRadiusMm: number,
    tipRadiusMm: number,
    draft: SupportState,
    hostId: string | null,
    options?: {
        excludedObstacleHostIds?: ReadonlySet<string>;
        excludeMemberId?: string;
    },
): number {
    const excludedObstacleHostIds = options?.excludedObstacleHostIds;
    const excludeMemberId = options?.excludeMemberId ?? activeRehostExcludedMemberId;
    const rBase = Math.max(0.05, baseRadiusMm);
    const rTip = Math.max(0.05, tipRadiusMm);
    const queryPad = Math.max(rBase, rTip) + NEAR_MISS_CROSSING_MAX_MM + 0.6;

    const pMinX = Math.min(knotPos.x, tipPos.x);
    const pMaxX = Math.max(knotPos.x, tipPos.x);
    const pMinY = Math.min(knotPos.y, tipPos.y);
    const pMaxY = Math.max(knotPos.y, tipPos.y);
    const pMinZ = Math.min(knotPos.z, tipPos.z);
    const pMaxZ = Math.max(knotPos.z, tipPos.z);

    const sameHostSegmentIds = new Set<string>();
    if (hostId) {
        sameHostSegmentIds.add(hostId);
        const hostTrunk = draft.trunks?.[hostId];
        if (hostTrunk) {
            for (const s of hostTrunk.segments ?? []) sameHostSegmentIds.add(s.id);
        } else {
            const hostBranch = draft.branches?.[hostId];
            if (hostBranch) {
                for (const s of hostBranch.segments ?? []) sameHostSegmentIds.add(s.id);
            }
        }
    }

    const excludeOwnSegmentIds = new Set<string>();
    if (excludeMemberId) {
        excludeOwnSegmentIds.add(excludeMemberId);
        const exBranch = draft.branches?.[excludeMemberId];
        if (exBranch) {
            for (const s of exBranch.segments ?? []) excludeOwnSegmentIds.add(s.id);
        } else {
            const exTrunk = draft.trunks?.[excludeMemberId];
            if (exTrunk) {
                for (const s of exTrunk.segments ?? []) excludeOwnSegmentIds.add(s.id);
            }
        }
    }

    const index = taperPathIndexFor(draft);
    const records = queryTaperPathIndex(
        index,
        pMinX - queryPad,
        pMinY - queryPad,
        pMinZ - queryPad,
        pMaxX + queryPad,
        pMaxY + queryPad,
        pMaxZ + queryPad,
    );

    let minClearMm = Infinity;
    for (const record of records) {
        if (record.kind !== 'leaf') continue;
        if (record.id === excludeMemberId) continue;
        const pShaft = record.parentShaftId ?? '';
        if (excludedObstacleHostIds?.has(pShaft) || excludeOwnSegmentIds.has(pShaft)) continue;
        if (record.parentShaftId && sameHostSegmentIds.has(record.parentShaftId)) continue;

        const closest = segmentClosestPair(knotPos, tipPos, record.parentKnotPos, record.tip);
        const r1 = rBase + (rTip - rBase) * closest.s;
        const r2 = record.baseRadiusMm + (record.tipRadiusMm - record.baseRadiusMm) * closest.t;
        const dClear = Math.sqrt(closest.distSq) - (r1 + r2);
        if (dClear < minClearMm) minClearMm = dClear;
    }

    if (!Number.isFinite(minClearMm) || minClearMm >= NEAR_MISS_CROSSING_MAX_MM) {
        return 0;
    }
    const clampedD = Math.max(NEAR_MISS_CROSSING_MIN_MM, minClearMm);
    return (NEAR_MISS_CROSSING_MAX_MM - clampedD) * NEAR_MISS_CROSSING_SLOPE;
}

// ---------------------------------------------------------------------------
// Phase 4 Closer-Host Leaf Rehosting & Uncapped Cross Repair
// ---------------------------------------------------------------------------

export interface RehostLongLeavesOptions<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike> {
    rehostRadiusMm: number;
    collectShaftPoints: (draft: SupportState, near: { x: number; y: number }, radiusMm: number) => TPoolSample[];
    tryAttachCloserLeaf: (params: {
        draftWithoutOld: SupportState;
        tipPos: Vec3;
        tipNormal?: Vec3;
        oldSpanMm: number;
        origin?: SupportOrigin;
        tipDiameterMm?: number;
        oldLeafId: string;
        pool: TPoolSample[];
        requiredSpanReductionMm?: number;
    }) => { ok: true; kind: SupportTypeId; draft: SupportState; entityId: string; distMm: number } | { ok: false };
    onBeforeMemberRemove?: (entityId: string) => void;
    onMemberAdded?: (kind: SupportTypeId, entityId: string, entity: unknown) => void;
    onEntityReplacedInLedger?: (oldEntityId: string, newKind: SupportTypeId, newEntityId: string) => void;
    minSpanToConsiderMm?: number;
    minSpanReductionMm?: number;
    symmetricConsolidation?: boolean;
}

function immutableScratchDraft(draft: SupportState): SupportState {
    if (!isOwnedDraft(draft)) return draft;
    // Strip OWNED_DRAFT symbol via plain shallow clone so speculative scratch
    // removals/adds never mutate the caller's live OwnedDraft on failure.
    return { ...draft } as SupportState;
}

/**
 * Re-parents long (`> 3.2 mm`) leaves onto strictly closer clear hosts before
 * final forest diameter sizing, shortening spans by `>= 0.5 mm` while never
 * deleting knots still shared by surviving siblings.
 */
export function rehostLongLeavesToCloserHosts<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike>(
    draft: SupportState,
    modelId: string,
    options: RehostLongLeavesOptions<TPoolSample>,
): { draft: SupportState; rehostedCount: number } {
    const minSpanToConsiderMm = options.minSpanToConsiderMm ?? 3.2;
    const minSpanReductionMm = options.minSpanReductionMm ?? 0.5;
    const preserveOwned = isOwnedDraft(draft);

    const candidateLeafIds = Object.values(draft.leaves ?? {})
        .filter((leaf) => leaf.modelId === modelId)
        .map((leaf, idx) => ({
            id: leaf.id,
            x: leaf.contactCone?.pos?.x ?? 0,
            y: leaf.contactCone?.pos?.y ?? 0,
            z: leaf.contactCone?.pos?.z ?? 0,
            idx,
        }))
        .sort((a, b) => a.z - b.z || a.x - b.x || a.y - b.y || a.idx - b.idx)
        .map((entry) => entry.id);

    const makeReadOnlyParent = (src: SupportState): SupportState => {
        const view = immutableScratchDraft(src);
        if (view !== src) {
            const parentCached = taperPathIndexCache.get(src);
            if (parentCached && parentCached.version === draftVersion(src)) {
                taperPathIndexCache.set(view, { version: draftVersion(view), index: parentCached.index });
            }
        }
        return view;
    };

    let nextDraft = draft;
    let readOnlyParent = makeReadOnlyParent(nextDraft);
    let rehostedCount = 0;

    for (const leafId of candidateLeafIds) {
        const leaf = nextDraft.leaves[leafId];
        if (!leaf || leaf.modelId !== modelId) continue;
        const tipPos = leaf.contactCone?.pos;
        const oldKnotId = leaf.parentKnotId;
        const oldKnot = oldKnotId ? nextDraft.knots[oldKnotId] : undefined;
        if (!tipPos || !oldKnot) continue;

        // Never move an anchor leaf whose id or cone host key is referenced by downstream knots.
        const coneHostKey = `${leaf.id}_cone`;
        let hasDependents = false;
        for (const k of Object.values(nextDraft.knots ?? {})) {
            if (k.parentShaftId === leaf.id || k.parentShaftId === coneHostKey) {
                hasDependents = true;
                break;
            }
        }
        if (hasDependents) continue;

        const oldSpanMm = Math.hypot(
            tipPos.x - oldKnot.pos.x,
            tipPos.y - oldKnot.pos.y,
            tipPos.z - oldKnot.pos.z,
        );
        if (oldSpanMm <= minSpanToConsiderMm) continue;

        let effectiveMinReductionMm = minSpanReductionMm;
        if (options.symmetricConsolidation && oldKnotId) {
            const lx = tipPos.x - oldKnot.pos.x;
            const ly = tipPos.y - oldKnot.pos.y;
            const lLen = Math.hypot(lx, ly);
            if (lLen > 1e-4) {
                const ux = lx / lLen;
                const uy = ly / lLen;
                for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
                    const coll = nextDraft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
                    if (!coll) continue;
                    for (const [mId, member] of Object.entries(coll)) {
                        if (mId === leafId || member.modelId !== modelId) continue;
                        if (memberKnotIdFromRecord(member, knotField) !== oldKnotId) continue;
                        const sibTip = (member.contactCone as { pos?: Vec3 } | undefined)?.pos;
                        if (!sibTip) continue;
                        const sx = sibTip.x - oldKnot.pos.x;
                        const sy = sibTip.y - oldKnot.pos.y;
                        const sLen = Math.hypot(sx, sy);
                        if (sLen > 1e-4 && (ux * sx + uy * sy) / sLen <= -0.35) {
                            effectiveMinReductionMm = Math.max(
                                minSpanReductionMm,
                                SYMMETRIC_OPPOSING_REHOST_MIN_REDUCTION_MM,
                            );
                            break;
                        }
                    }
                    if (effectiveMinReductionMm >= SYMMETRIC_OPPOSING_REHOST_MIN_REDUCTION_MM) break;
                }
            }
        }

        // Reuse the stable non-owned parent draft & its cached TaperPathIndex across
        // read-only candidate scans (callers exclude `oldLeafId` via `excludeMemberId`
        // / `excludeEntityIds`), cloning/removing only when committing a winning rehost.
        const pool = options.collectShaftPoints(readOnlyParent, { x: tipPos.x, y: tipPos.y }, options.rehostRadiusMm);
        if (pool.length === 0) continue;

        const prevExcluded = activeRehostExcludedMemberId;
        activeRehostExcludedMemberId = leafId;
        let attachResult: ReturnType<RehostLongLeavesOptions<TPoolSample>['tryAttachCloserLeaf']>;
        try {
            attachResult = options.tryAttachCloserLeaf({
                draftWithoutOld: readOnlyParent,
                tipPos,
                tipNormal: leaf.contactCone?.capAnchor?.baseNormal ?? leaf.contactCone?.surfaceNormal ?? leaf.contactCone?.normal,
                oldSpanMm,
                origin: leaf.origin,
                tipDiameterMm: leaf.contactCone?.profile?.maxContactDiameterMm ?? leaf.contactCone?.profile?.contactDiameterMm,
                oldLeafId: leafId,
                pool,
                requiredSpanReductionMm: effectiveMinReductionMm,
            });
        } finally {
            activeRehostExcludedMemberId = prevExcluded;
        }
        if (!attachResult.ok || attachResult.kind !== 'leaf') continue;
        if (attachResult.distMm > oldSpanMm - effectiveMinReductionMm) continue;

        let committedDraft = attachResult.draft;
        if (committedDraft.leaves?.[leafId]) {
            committedDraft = draftRemoveEntity(immutableScratchDraft(committedDraft), 'leaf', leafId);
        }
        if (oldKnotId && committedDraft.knots?.[oldKnotId] && !isKnotReferencedInDraft(committedDraft, oldKnotId)) {
            committedDraft = draftRemovePrimitive(committedDraft, 'knots', oldKnotId);
        }

        const addedColl = committedDraft[getSupportTypeDescriptor(attachResult.kind).location.key] as unknown as
            | Record<string, unknown>
            | undefined;
        const newEntity = addedColl?.[attachResult.entityId];
        nextDraft = preserveOwned && !isOwnedDraft(committedDraft)
            ? createOwnedDraft(committedDraft)
            : committedDraft;
        readOnlyParent = makeReadOnlyParent(nextDraft);
        options.onBeforeMemberRemove?.(leafId);
        if (newEntity) options.onMemberAdded?.(attachResult.kind, attachResult.entityId, newEntity);
        options.onEntityReplacedInLedger?.(leafId, attachResult.kind, attachResult.entityId);
        rehostedCount++;
    }

    return { draft: nextDraft, rehostedCount };
}

export interface CrossOrphanDescriptor {
    id: string;
    kind: SupportTypeId;
    reason: string;
    hostId?: string;
    knotId?: string;
}

export interface CrossRepairContact {
    id: string;
    kind: SupportTypeId;
    tipPos: Vec3;
    tipNormal?: Vec3;
    origin?: SupportOrigin;
    tipDiameterMm?: number;
    hostId?: string;
    knotId?: string;
}

export interface ResolveCrossOrphansOptions<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike> {
    modelId: string;
    collectCrossPool: (draft: SupportState, pos: { x: number; y: number }) => TPoolSample[];
    tryRehostNearest: (
        draftWithoutOld: SupportState,
        contact: CrossRepairContact,
        pool: TPoolSample[],
    ) => { ok: true; kind: SupportTypeId; draft: SupportState; entityId: string } | { ok: false };
    tryStandaloneTrunkFallback?: (
        draftWithoutOld: SupportState,
        contact: CrossRepairContact,
    ) => { draft: SupportState; entityId: string; kind?: SupportTypeId } | null;
    onBeforeMemberRemove?: (entityId: string) => void;
    onMemberAdded?: (kind: SupportTypeId, entityId: string, entity: unknown, contact: CrossRepairContact) => void;
    onMemberCulled?: (kind: SupportTypeId, entityId: string, contact?: CrossRepairContact) => void;
}

function liveHostedMemberById(
    draft: SupportState,
    id: string,
): {
    memberTypeId: ShaftHostedMemberTypeId;
    knotField: string;
    member: {
        id: string;
        modelId?: string;
        origin?: SupportOrigin;
        segments?: Segment[];
        contactCone?: { pos: Vec3; normal?: Vec3; surfaceNormal?: Vec3; capAnchor?: { baseNormal: Vec3 }; profile?: { maxContactDiameterMm?: number; contactDiameterMm?: number } };
    };
} | null {
    for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = draft[collectionKey] as unknown as Record<string, unknown> | undefined;
        const found = coll?.[id];
        if (found) {
            return {
                memberTypeId: typeId,
                knotField,
                member: found as never,
            };
        }
    }
    return null;
}

/**
 * Uncapped Phase 4 resolution for all `cross` orphans:
 * 1) Re-hosts onto unified `'nearest'` pool (`sameHostPool U crossPool`, with
 *    `excludeHostIds = undefined` so standing old hosts remain physical obstacles).
 * 2) Falls back to a validated standalone `Trunk` when no clear host exists in reach.
 * 3) Culls unresolvable crossing members (preserving shared knots still referenced by siblings)
 *    so `0` intersecting `cross` members remain.
 */
export function resolveCrossOrphansUncapped<TPoolSample extends FanShaftSampleLike = FanShaftSampleLike>(
    draftIn: SupportState,
    crossOrphans: ReadonlyArray<CrossOrphanDescriptor>,
    options: ResolveCrossOrphansOptions<TPoolSample>,
): {
    draft: SupportState;
    resolvedCount: number;
    culledCount: number;
    standaloneTrunkCount: number;
    resolvedIds: Set<string>;
    culledIds: Set<string>;
} {
    const preserveOwned = isOwnedDraft(draftIn);
    let draft = draftIn;
    let resolvedCount = 0;
    let culledCount = 0;
    let standaloneTrunkCount = 0;
    const resolvedIds = new Set<string>();
    const culledIds = new Set<string>();

    const removeMemberAndUnusedKnot = (sourceDraft: SupportState, memberTypeId: ShaftHostedMemberTypeId, memberId: string, knotId?: string): SupportState => {
        const branchEntity = memberTypeId === 'branch' ? sourceDraft.branches?.[memberId] : undefined;
        const ownedShaftIds = memberTypeId === 'branch'
            ? new Set<string>([memberId, ...((branchEntity?.segments ?? []).map((s) => s.id))])
            : new Set<string>();
        const branchKnotIds = new Set<string>();
        if (ownedShaftIds.size > 0) {
            for (const [kid, knot] of Object.entries(sourceDraft.knots ?? {})) {
                if (ownedShaftIds.has(knot.parentShaftId)) {
                    branchKnotIds.add(kid);
                }
            }
        }

        let next = draftRemoveEntity(immutableScratchDraft(sourceDraft), memberTypeId, memberId);

        const candidateOrphanKnots = new Set<string>();
        if (knotId) candidateOrphanKnots.add(knotId);
        for (const bkid of branchKnotIds) candidateOrphanKnots.add(bkid);

        if (branchKnotIds.size > 0 || ownedShaftIds.size > 0) {
            for (const [braceId, brace] of Object.entries(next.braces ?? {})) {
                if (!branchKnotIds.has(brace.startKnotId) && !branchKnotIds.has(brace.endKnotId)) continue;
                if (brace.startKnotId) candidateOrphanKnots.add(brace.startKnotId);
                if (brace.endKnotId) candidateOrphanKnots.add(brace.endKnotId);
                next = draftRemoveEntity(next, 'brace', braceId);
            }

            const removedKickstandRootIds = new Set<string>();
            for (const [ksId, ks] of Object.entries(next.kickstands ?? {})) {
                const legacyHostId = (ks as { hostId?: string }).hostId ?? '';
                if (!branchKnotIds.has(ks.hostKnotId) && !ownedShaftIds.has(ks.hostSegmentId) && !ownedShaftIds.has(legacyHostId)) {
                    continue;
                }
                if (ks.hostKnotId) candidateOrphanKnots.add(ks.hostKnotId);
                if (ks.rootId) removedKickstandRootIds.add(ks.rootId);
                next = draftRemoveEntity(next, 'kickstand', ksId);
            }

            if (removedKickstandRootIds.size > 0) {
                const ownedRootIds = collectOwnedRootIds(
                    next as unknown as Partial<Record<SupportCollectionKey, Record<string, unknown>>>,
                );
                for (const rootId of removedKickstandRootIds) {
                    if (next.roots?.[rootId] && !ownedRootIds.has(rootId)) {
                        next = draftRemovePrimitive(next, 'roots', rootId);
                    }
                }
            }
        }

        for (const kid of candidateOrphanKnots) {
            if (next.knots?.[kid] && !isKnotReferencedInDraft(next, kid)) {
                next = draftRemovePrimitive(next, 'knots', kid);
            }
        }
        return next;
    };

    const resolveSingleContact = (
        draftWithoutOld: SupportState,
        contact: CrossRepairContact,
    ): { draft: SupportState; outcome: 'rehosted' | 'standalone' | 'culled' } => {
        const crossPool = options.collectCrossPool(draftWithoutOld, { x: contact.tipPos.x, y: contact.tipPos.y });
        if (crossPool.length > 0) {
            const rehost = options.tryRehostNearest(draftWithoutOld, contact, crossPool);
            if (rehost.ok) {
                const coll = rehost.draft[getSupportTypeDescriptor(rehost.kind).location.key] as unknown as
                    | Record<string, unknown>
                    | undefined;
                const entity = coll?.[rehost.entityId];
                options.onBeforeMemberRemove?.(contact.id);
                if (entity) options.onMemberAdded?.(rehost.kind, rehost.entityId, entity, contact);
                return { draft: rehost.draft, outcome: 'rehosted' };
            }
        }
        if (options.tryStandaloneTrunkFallback) {
            const trunkFallback = options.tryStandaloneTrunkFallback(draftWithoutOld, contact);
            if (trunkFallback) {
                const kind = trunkFallback.kind ?? 'trunk';
                const coll = trunkFallback.draft[getSupportTypeDescriptor(kind).location.key] as unknown as
                    | Record<string, unknown>
                    | undefined;
                const entity = coll?.[trunkFallback.entityId];
                options.onBeforeMemberRemove?.(contact.id);
                if (entity) options.onMemberAdded?.(kind, trunkFallback.entityId, entity, contact);
                return { draft: trunkFallback.draft, outcome: 'standalone' };
            }
        }
        options.onBeforeMemberRemove?.(contact.id);
        options.onMemberCulled?.(contact.kind, contact.id, contact);
        return { draft: draftWithoutOld, outcome: 'culled' };
    };

    const orderedCrossOrphans = crossOrphans
        .map((o, idx) => {
            const pos = liveHostedMemberById(draft, o.id)?.member.contactCone?.pos;
            return {
                o,
                idx,
                hasPos: Boolean(pos),
                x: pos?.x ?? 0,
                y: pos?.y ?? 0,
                z: pos?.z ?? 0,
            };
        })
        .sort(
            (a, b) =>
                (a.hasPos === b.hasPos ? 0 : a.hasPos ? -1 : 1)
                || a.z - b.z
                || a.x - b.x
                || a.y - b.y
                || a.idx - b.idx,
        )
        .map((entry) => entry.o);

    for (const o of orderedCrossOrphans) {
        const live = liveHostedMemberById(draft, o.id);
        if (!live || live.member.modelId !== options.modelId || !live.member.contactCone?.pos) continue;

        const ownKnotId = o.knotId ?? memberKnotIdFromRecord(live.member as unknown as Record<string, unknown>, live.knotField);
        const ownCone = live.member.contactCone;
        const ownContact: CrossRepairContact = {
            id: o.id,
            kind: live.memberTypeId,
            tipPos: ownCone.pos,
            tipNormal: ownCone.capAnchor?.baseNormal ?? ownCone.surfaceNormal ?? ownCone.normal,
            origin: live.member.origin ?? 'overhang',
            tipDiameterMm: ownCone.profile?.maxContactDiameterMm ?? ownCone.profile?.contactDiameterMm,
            hostId: o.hostId,
            knotId: ownKnotId,
        };

        // Check whether a crossing branch also hosts downstream 2-level children.
        const extractedTree: Array<{ memberId: string; memberTypeId: ShaftHostedMemberTypeId; knotId?: string; contact: CrossRepairContact }> = [];
        if (live.memberTypeId === 'branch') {
            const ownedSegIds = new Set<string>([
                o.id,
                ...((live.member.segments ?? []).map((s) => s.id)),
            ]);
            const queueIds = [...ownedSegIds];
            const collectedChildIds = new Set<string>([o.id]);
            while (queueIds.length > 0) {
                const segIdsBatch = new Set(queueIds.splice(0, queueIds.length));
                const batchKnotIds = new Set<string>();
                for (const k of Object.values(draft.knots ?? {})) {
                    if (segIdsBatch.has(k.parentShaftId)) batchKnotIds.add(k.id);
                }
                if (batchKnotIds.size === 0) continue;
                for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
                    const coll = draft[collectionKey] as unknown as Record<string, Record<string, unknown>> | undefined;
                    for (const [cid, cMember] of Object.entries(coll ?? {})) {
                        if (collectedChildIds.has(cid) || cMember.modelId !== options.modelId) continue;
                        const kId = memberKnotIdFromRecord(cMember, knotField);
                        if (!kId || !batchKnotIds.has(kId)) continue;
                        collectedChildIds.add(cid);
                        const cCone = cMember.contactCone as CrossRepairContact['tipPos'] extends never ? never : {
                            pos?: Vec3;
                            normal?: Vec3;
                            surfaceNormal?: Vec3;
                            capAnchor?: { baseNormal: Vec3 };
                            profile?: { maxContactDiameterMm?: number; contactDiameterMm?: number };
                        } | undefined;
                        if (cCone?.pos) {
                            extractedTree.push({
                                memberId: cid,
                                memberTypeId: typeId,
                                knotId: kId,
                                contact: {
                                    id: cid,
                                    kind: typeId,
                                    tipPos: cCone.pos,
                                    tipNormal: cCone.capAnchor?.baseNormal ?? cCone.surfaceNormal ?? cCone.normal,
                                    origin: (cMember.origin as SupportOrigin | undefined) ?? 'overhang',
                                    tipDiameterMm: cCone.profile?.maxContactDiameterMm ?? cCone.profile?.contactDiameterMm,
                                    hostId: o.id,
                                    knotId: kId,
                                },
                            });
                        }
                        if (typeId === 'branch') {
                            queueIds.push(cid);
                            for (const seg of (cMember.segments as Segment[] | undefined) ?? []) {
                                queueIds.push(seg.id);
                            }
                        }
                    }
                }
            }
        }

        if (extractedTree.length === 0) {
            const draftWithoutOld = removeMemberAndUnusedKnot(draft, live.memberTypeId, o.id, ownKnotId);
            const res = resolveSingleContact(draftWithoutOld, ownContact);
            draft = res.draft;
            if (res.outcome === 'rehosted') {
                resolvedCount++;
                resolvedIds.add(o.id);
            } else if (res.outcome === 'standalone') {
                resolvedCount++;
                standaloneTrunkCount++;
                resolvedIds.add(o.id);
            } else {
                culledCount++;
                culledIds.add(o.id);
            }
            continue;
        }

        // Remove the crossing branch and its subtree first (preserving any knots
        // still referenced outside this subtree), then re-resolve the branch contact
        // and each extracted child contact highest-Z first.
        let draftWithoutTree = removeMemberAndUnusedKnot(draft, live.memberTypeId, o.id, ownKnotId);
        for (const child of extractedTree) {
            draftWithoutTree = removeMemberAndUnusedKnot(draftWithoutTree, child.memberTypeId, child.memberId, child.knotId);
        }
        draft = draftWithoutTree;

        const contactsToResolve = [
            ownContact,
            ...extractedTree
                .map((c, idx) => ({ contact: c.contact, idx }))
                .sort(
                    (a, b) =>
                        b.contact.tipPos.z - a.contact.tipPos.z
                        || a.contact.tipPos.x - b.contact.tipPos.x
                        || a.contact.tipPos.y - b.contact.tipPos.y
                        || a.idx - b.idx,
                )
                .map((entry) => entry.contact),
        ];
        for (const contact of contactsToResolve) {
            const res = resolveSingleContact(draft, contact);
            draft = res.draft;
            if (res.outcome === 'rehosted') {
                resolvedCount++;
                resolvedIds.add(contact.id);
            } else if (res.outcome === 'standalone') {
                resolvedCount++;
                standaloneTrunkCount++;
                resolvedIds.add(contact.id);
            } else {
                culledCount++;
                culledIds.add(contact.id);
            }
        }
    }

    return {
        draft: preserveOwned && !isOwnedDraft(draft) ? createOwnedDraft(draft) : draft,
        resolvedCount,
        culledCount,
        standaloneTrunkCount,
        resolvedIds,
        culledIds,
    };
}

