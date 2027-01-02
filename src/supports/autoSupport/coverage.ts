import * as THREE from 'three';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { CandidatePoint } from './types';
import { resolveIslandPlacementPolicy, type AutoSupportSettings } from './settings';
import { measureCandidateCantileverStandoffMm } from './candidateGeneration';
import type { SupportState } from '../types';
import { SUPPORT_STATE_TYPES, contactEndpointsFor } from '../supportTypeRegistry';
import { cellKey, footprintX, footprintY, footprintZ } from '@/volumeAnalysis/Islands/voxelFootprint';
import { bridgeRadiusForAngleDeg, influenceRadiusMm } from './constants';
import { HIGH_LEVERAGE_SPAN_MM, HoldingTipIndex, MAX_FREE_SPAN_MM, longestFreeSpanCell } from './supportSpan';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { evaluateNativeRegionCoverage, evaluateNativeRegionCoverageBatch } from './nativeCoverage';
import { buildGapFillCandidatesNative, clusterUncoveredCellsNative } from './nativePlacementSession';
import { isSingleItemNativeRpcEnabled } from './nativeRpcClient';

/** A tip covers surface within this radius (mm) — mirrors ALREADY_SUPPORTED_RADIUS_MM. */
export const TIP_COVERAGE_RADIUS_MM = 3.0;
/** Region coverage fraction at which no gap-filling is needed. */
export const REGION_COVERAGE_TARGET = 0.95;
/** Minimum uncovered cluster area (mm²) worth filling (catches bare toe pads & ledges). */
export const MIN_GAP_CLUSTER_MM2 = 1.5;
/** Tighter uncovered-cluster floor (mm²) on shallow overhangs (≤ 25°). */
const SHALLOW_MIN_GAP_CLUSTER_MM2 = 0.5;
/** Overhang angle (deg) at or below which regions stay on strict flat/shallow coverage rules. */
const SHALLOW_OVERHANG_ANGLE_DEG = 25;
/** Upper end of the smooth transition from zero upward influence growth (25°) to full (35°). */
const SHALLOW_GROWTH_FULL_ANGLE_DEG = 35;

function upwardGrowthScale(angleDeg: number): number {
    if (angleDeg <= SHALLOW_OVERHANG_ANGLE_DEG) return 0;
    if (angleDeg >= SHALLOW_GROWTH_FULL_ANGLE_DEG) return 1;
    return (angleDeg - SHALLOW_OVERHANG_ANGLE_DEG) / (SHALLOW_GROWTH_FULL_ANGLE_DEG - SHALLOW_OVERHANG_ANGLE_DEG);
}
/** Max gap-fill passes per run. */
export const MAX_GAP_FILL_PASSES = 3;

type TipPos = { x: number; y: number; z: number };

/**
 * Effective cover radius for a region of the given footprint area: large
 * flat regions peel harder, so their cover radius tightens gently above
 * 50 mm² down to a 0.85× floor.
 */
export function coverageRadiusForArea(areaMm2: number, baseRadiusMm: number = TIP_COVERAGE_RADIUS_MM): number {
    if (!(areaMm2 > 0)) return baseRadiusMm;
    const scale = Math.sqrt(50 / Math.max(areaMm2, 50));
    return baseRadiusMm * Math.max(0.85, scale);
}

/**
 * Angle- and area-aware effective bridge radius (mm) for an overhang region.
 * Flat ceilings (< 15°) scale down gently with area; steeper slopes use the
 * angle-based bridge radius directly.
 */
export function coverageRadiusForRegion(
    region: Pick<DetectedIsland, 'areaMm2' | 'overhangAngleDeg'>,
    baseRadiusMm: number = TIP_COVERAGE_RADIUS_MM,
): number {
    const angleDeg = region.overhangAngleDeg ?? 0;
    const angleCap = Math.min(baseRadiusMm, bridgeRadiusForAngleDeg(angleDeg));
    if (angleDeg >= 15) return angleCap;
    const areaRadius = coverageRadiusForArea(region.areaMm2 ?? 0, baseRadiusMm);
    return Math.min(angleCap, areaRadius);
}

/** Collect support-tip world positions from a support snapshot. */
export function collectSupportTips(
    snapshot: SupportState,
    modelId?: string,
    options?: { excludeEntityIds?: ReadonlySet<string>; includeNonBridgingTwigs?: boolean },
): Array<{ x: number; y: number; z: number }> {
    const tips: Array<{ x: number; y: number; z: number }> = [];
    const excludeIds = options?.excludeEntityIds;
    const includeNonBridgingTwigs = options?.includeNonBridgingTwigs === true;
    // A collection may be absent on a partially built state (tests, drafts),
    // the same tolerance `collectContactPositions` keeps.
    for (const descriptor of SUPPORT_STATE_TYPES) {
        const endpoints = contactEndpointsFor(descriptor.id);
        if (endpoints.length === 0) continue;
        const collection = snapshot[descriptor.location.key] as Record<string, { id?: string; modelId?: string; origin?: string }> | undefined;
        if (!collection) continue;
        for (const entity of Object.values(collection)) {
            if (modelId !== undefined && entity.modelId !== modelId) continue;
            if (excludeIds && typeof entity.id === 'string' && excludeIds.has(entity.id)) continue;
            if (!includeNonBridgingTwigs && descriptor.id === 'twig' && (entity.origin === 'spike' || entity.origin === 'stabilizer')) {
                continue;
            }
            const record = entity as Record<string, { pos?: TipPos } | undefined>;
            if (endpoints.length === 1) {
                const pos = record[endpoints[0].field]?.pos;
                if (pos) tips.push(pos);
            } else {
                const upperEndpoint = endpoints.find((ep) => ep.end === 'upper') ?? endpoints[endpoints.length - 1];
                const lowerEndpoint = endpoints.find((ep) => ep.end === 'lower');
                const upperPos = record[upperEndpoint.field]?.pos;
                const lowerPos = lowerEndpoint ? record[lowerEndpoint.field]?.pos : undefined;
                const pos = upperPos && lowerPos && lowerPos.z > upperPos.z ? lowerPos : upperPos;
                if (pos) tips.push(pos);
            }
        }
    }
    return tips;
}

/** A tip's coverage disc widens along the influence curve, which caps at 6 mm
 *  — so the growth term never adds more than this to a disc's radius. */
const MAX_INFLUENCE_GROWTH_MM = Math.max(
    0,
    influenceRadiusMm(Number.POSITIVE_INFINITY) - TIP_COVERAGE_RADIUS_MM,
);

/** Square of the disc a tip covers at a voxel `vz` above `tipZ` (-1 when `tipZ` lies
 *  above causal tolerance `maxTipAboveVoxelMm`: 0.20 mm on shallow regions, 0.30 mm otherwise).
 *  Flat/shallow ceilings (≤15°) do not get upward influence growth across the face,
 *  so a heel tip cannot falsely claim a forefoot 4 mm away as covered. */
function coverRadiusSq(vz: number, tipZ: number, radiusMm: number, angleDeg: number): number {
    const scale = upwardGrowthScale(angleDeg);
    const maxTipAboveVoxelMm = angleDeg <= SHALLOW_OVERHANG_ANGLE_DEG ? 0.20 : 0.30;
    if (tipZ - vz > maxTipAboveVoxelMm) return -1;
    if (scale === 0) return radiusMm * radiusMm;
    const growth = scale * Math.min(1.5, Math.max(0, influenceRadiusMm(vz - tipZ) - TIP_COVERAGE_RADIUS_MM));
    const r = radiusMm + growth;
    return r * r;
}

/**
 * Tips bucketed on a uniform plan grid. A tip's disc never reaches past
 * `radius + MAX_INFLUENCE_GROWTH_MM`, so a voxel only ever has to test the
 * tips in its own cell and the eight around it — the coverage test used to be
 * O(footprint voxels × tips), which on a large region is millions of distance
 * tests per call and the single hottest loop in a run.
 */
export class TipIndex {
    private readonly buckets = new Map<number, TipPos[]>();
    private readonly cell: number;

    constructor(tips: ReadonlyArray<TipPos>, radiusMm: number) {
        this.cell = Math.max(0.5, radiusMm + MAX_INFLUENCE_GROWTH_MM);
        for (const tip of tips) {
            this.add(tip);
        }
    }

    add(tip: TipPos): void {
        const key = cellKey(Math.floor(tip.x / this.cell), Math.floor(tip.y / this.cell));
        const bucket = this.buckets.get(key);
        if (bucket) bucket.push(tip);
        else this.buckets.set(key, [tip]);
    }

    /** Visit tips that could reach (x, y); stops as soon as `visit` returns true. */
    forEachNear(x: number, y: number, visit: (tip: TipPos) => boolean): void {
        const cx = Math.floor(x / this.cell);
        const cy = Math.floor(y / this.cell);
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                const bucket = this.buckets.get(cellKey(cx + dx, cy + dy));
                if (!bucket) continue;
                for (const tip of bucket) {
                    if (visit(tip)) return;
                }
            }
        }
    }
}

const planTipIndexCache = new WeakMap<
    ReadonlyArray<TipPos>,
    { length: number; radiusMm: number; index: TipIndex }
>();

function cachedPlanTipIndex(tips: ReadonlyArray<TipPos>, radiusMm: number): TipIndex {
    const cached = planTipIndexCache.get(tips);
    if (cached && cached.length === tips.length && cached.radiusMm === radiusMm) return cached.index;
    const index = new TipIndex(tips, radiusMm);
    planTipIndexCache.set(tips, { length: tips.length, radiusMm, index });
    return index;
}

const holdingTipIndexCache = new WeakMap<
    ReadonlyArray<{ x: number; y: number; z: number }>,
    { length: number; index: HoldingTipIndex }
>();

function cachedHoldingTipIndex(tips: ReadonlyArray<{ x: number; y: number; z: number }>): HoldingTipIndex {
    const cached = holdingTipIndexCache.get(tips);
    if (cached && cached.length === tips.length) return cached.index;
    const index = new HoldingTipIndex(tips);
    holdingTipIndexCache.set(tips, { length: tips.length, index });
    return index;
}

const DOUBLE_SIDED_SURFACE_MATERIAL = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
const _coverageRaycaster = new THREE.Raycaster();
const _rayOrigin = new THREE.Vector3();
const _upDir = new THREE.Vector3(0, 0, 1);
const _downDir = new THREE.Vector3(0, 0, -1);
const _coverageLocalRay = new THREE.Ray();
const _coverageRayStart = new THREE.Vector3();
const _coverageRayEnd = new THREE.Vector3();
const _coverageRayHit = new THREE.Vector3();

type BridgeBvh = {
    closestPointToPoint: (
        point: THREE.Vector3,
        target: { point: THREE.Vector3; distance: number; faceIndex: number },
        minThreshold?: number,
        maxThreshold?: number,
    ) => { point: THREE.Vector3; distance: number; faceIndex: number } | null;
    raycastFirst: (
        ray: THREE.Ray,
        materialOrSide?: THREE.Side | THREE.Material | THREE.Material[],
        near?: number,
        far?: number,
    ) => THREE.Intersection | null;
};

interface CachedBridgeMeshContext {
    elements: Float64Array;
    geom: THREE.BufferGeometry;
    bvh: BridgeBvh | null;
    posAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null;
    idxAttr: THREE.BufferAttribute | null;
    invMat: THREE.Matrix4;
    detSign: number;
    invScaleBound: number;
    valid: boolean;
}

const _bridgeMeshContextCache = new WeakMap<THREE.Mesh, CachedBridgeMeshContext>();

/**
 * Tight upper bound on the spectral norm ||A||_2 of the 3x3 linear part of `invMat`.
 * When columns or rows are mutually orthogonal (rigid, uniform scale, or T*R*S
 * non-uniform scale), returns the exact max column/row norm (with 1e-6 guard).
 * Falls back to Frobenius norm on sheared transforms.
 */
function computeInvScaleBound(invMat: THREE.Matrix4): number {
    const e = invMat.elements;
    const c00 = e[0], c10 = e[1], c20 = e[2];
    const c01 = e[4], c11 = e[5], c21 = e[6];
    const c02 = e[8], c12 = e[9], c22 = e[10];

    const cn0Sq = c00 * c00 + c10 * c10 + c20 * c20;
    const cn1Sq = c01 * c01 + c11 * c11 + c21 * c21;
    const cn2Sq = c02 * c02 + c12 * c12 + c22 * c22;

    const cd01 = c00 * c01 + c10 * c11 + c20 * c21;
    const cd02 = c00 * c02 + c10 * c12 + c20 * c22;
    const cd12 = c01 * c02 + c11 * c12 + c21 * c22;
    if (
        cd01 * cd01 <= 1e-10 * cn0Sq * cn1Sq
        && cd02 * cd02 <= 1e-10 * cn0Sq * cn2Sq
        && cd12 * cd12 <= 1e-10 * cn1Sq * cn2Sq
    ) {
        return Math.sqrt(Math.max(cn0Sq, cn1Sq, cn2Sq)) * (1 + 1e-6);
    }

    const rn0Sq = c00 * c00 + c01 * c01 + c02 * c02;
    const rn1Sq = c10 * c10 + c11 * c11 + c12 * c12;
    const rn2Sq = c20 * c20 + c21 * c21 + c22 * c22;
    const rd01 = c00 * c10 + c01 * c11 + c02 * c12;
    const rd02 = c00 * c20 + c01 * c21 + c02 * c22;
    const rd12 = c10 * c20 + c11 * c21 + c12 * c22;
    if (
        rd01 * rd01 <= 1e-10 * rn0Sq * rn1Sq
        && rd02 * rd02 <= 1e-10 * rn0Sq * rn2Sq
        && rd12 * rd12 <= 1e-10 * rn1Sq * rn2Sq
    ) {
        return Math.sqrt(Math.max(rn0Sq, rn1Sq, rn2Sq)) * (1 + 1e-6);
    }

    return Math.sqrt(cn0Sq + cn1Sq + cn2Sq);
}

function getBridgeMeshContext(mesh: THREE.Mesh): CachedBridgeMeshContext | null {
    const rawGeom = (mesh.userData?.modelGeometry as THREE.BufferGeometry | undefined) ?? mesh.geometry;
    let geom = (rawGeom as THREE.BufferGeometry & { boundsTree?: BridgeBvh })?.boundsTree
        ? rawGeom
        : mesh.geometry;
    let bvh = (geom as THREE.BufferGeometry & { boundsTree?: BridgeBvh })?.boundsTree;
    if (!bvh && (mesh.geometry?.getAttribute('position')?.count ?? 0) > 0) {
        getOrCreateSDFCache(mesh);
        const refreshedRaw = (mesh.userData?.modelGeometry as THREE.BufferGeometry | undefined) ?? mesh.geometry;
        geom = (refreshedRaw as THREE.BufferGeometry & { boundsTree?: BridgeBvh })?.boundsTree
            ? refreshedRaw
            : mesh.geometry;
        bvh = (geom as THREE.BufferGeometry & { boundsTree?: BridgeBvh })?.boundsTree;
    }
    if (!bvh || typeof bvh.closestPointToPoint !== 'function' || typeof bvh.raycastFirst !== 'function') {
        return null;
    }

    const posAttr = geom.getAttribute('position');
    const idxAttr = geom.getIndex();
    const me = mesh.matrixWorld.elements;
    const existing = _bridgeMeshContextCache.get(mesh);
    if (
        existing
        && existing.geom === geom
        && existing.bvh === bvh
        && existing.posAttr === posAttr
        && existing.idxAttr === idxAttr
    ) {
        const ce = existing.elements;
        let same = true;
        for (let i = 0; i < 16; i++) {
            if (ce[i] !== me[i]) {
                same = false;
                break;
            }
        }
        if (same) {
            return existing.valid ? existing : null;
        }
    }

    const det = mesh.matrixWorld.determinant();
    const validGeom = Boolean(posAttr && posAttr.count > 0 && Number.isFinite(det) && Math.abs(det) >= 1e-18);
    const invMat = existing ? existing.invMat : new THREE.Matrix4();
    let invScaleBound = 0;
    let valid = false;
    if (validGeom) {
        invMat.copy(mesh.matrixWorld).invert();
        invScaleBound = computeInvScaleBound(invMat);
        valid = Number.isFinite(invScaleBound) && invScaleBound > 0;
    }

    const elements = existing ? existing.elements : new Float64Array(16);
    for (let i = 0; i < 16; i++) elements[i] = me[i];

    const ctx: CachedBridgeMeshContext = existing ?? {
        elements,
        geom,
        bvh,
        posAttr,
        idxAttr,
        invMat,
        detSign: det < 0 ? -1 : 1,
        invScaleBound,
        valid,
    };
    ctx.geom = geom;
    ctx.bvh = bvh;
    ctx.posAttr = posAttr;
    ctx.idxAttr = idxAttr;
    ctx.detSign = det < 0 ? -1 : 1;
    ctx.invScaleBound = invScaleBound;
    ctx.valid = valid;
    if (!existing) _bridgeMeshContextCache.set(mesh, ctx);
    return valid ? ctx : null;
}

const _bridgeLocalP = new THREE.Vector3();
const _bridgeWorldP = new THREE.Vector3();
const _bridgeWorldQ = new THREE.Vector3();
const _bridgeWorldEnd = new THREE.Vector3();
const _bridgeLocalEnd = new THREE.Vector3();
const _bridgeRay = new THREE.Ray();
const _bridgeU = new THREE.Vector3();
const _bridgeNA = new THREE.Vector3();
const _bridgeNB = new THREE.Vector3();
const _bridgeRefNormal = new THREE.Vector3();
const _bridgeHitNormal = new THREE.Vector3();
const _bridgeDelta = new THREE.Vector3();
const _bridgeWA = new THREE.Vector3();
const _bridgeWB = new THREE.Vector3();
const _bridgeWC = new THREE.Vector3();
const _bridgeEdgeAB = new THREE.Vector3();
const _bridgeEdgeAC = new THREE.Vector3();
const _bridgeCpTarget = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };

function worldTriNormalFromIndices(
    posAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    i0: number,
    i1: number,
    i2: number,
    matrixWorld: THREE.Matrix4,
    detSign: number,
    out: THREE.Vector3,
): boolean {
    _bridgeWA.fromBufferAttribute(posAttr, i0).applyMatrix4(matrixWorld);
    _bridgeWB.fromBufferAttribute(posAttr, i1).applyMatrix4(matrixWorld);
    _bridgeWC.fromBufferAttribute(posAttr, i2).applyMatrix4(matrixWorld);
    _bridgeEdgeAB.subVectors(_bridgeWB, _bridgeWA);
    _bridgeEdgeAC.subVectors(_bridgeWC, _bridgeWA);
    out.crossVectors(_bridgeEdgeAB, _bridgeEdgeAC);
    const lenSq = out.lengthSq();
    if (!Number.isFinite(lenSq) || lenSq <= 1e-24) return false;
    out.multiplyScalar(detSign / Math.sqrt(lenSq));
    return true;
}

export type SolidSurfaceBridgeCache = Map<string, boolean>;

const MAX_SOLID_SURFACE_BRIDGE_CACHE_ENTRIES = 250_000;
let _activeRunBridgeCache: SolidSurfaceBridgeCache | null = null;

/**
 * Scope a per-run `hasSolidSurfaceBridge` memo cache so repeated gap-fill,
 * span, and closure probes do not re-walk a large mesh BVH.
 */
export function withSolidSurfaceBridgeCache<T>(
    fn: (cache: SolidSurfaceBridgeCache) => T,
    cache?: SolidSurfaceBridgeCache,
): T {
    const prev = _activeRunBridgeCache;
    const active = cache ?? prev ?? new Map<string, boolean>();
    _activeRunBridgeCache = active;
    try {
        return fn(active);
    } finally {
        _activeRunBridgeCache = prev;
    }
}

export interface SolidSurfaceBridgeOptions {
    aNormal?: TipPos;
    bNormal?: TipPos;
    cache?: SolidSurfaceBridgeCache;
}

/**
 * True when the chord between `a` and `b` stays connected across a continuous
 * surface (including thin shells and smooth concave/convex arches) or inside
 * a closed solid body, and false across air slots, opposing thin-fin faces, or
 * air gaps hovering above upward-facing surfaces.
 */
export function hasSolidSurfaceBridge(
    mesh: THREE.Mesh | undefined,
    a: TipPos,
    b: TipPos,
    options?: SolidSurfaceBridgeOptions,
): boolean {
    if (!mesh) return true;
    const ctx = getBridgeMeshContext(mesh);
    if (!ctx || !ctx.bvh || !ctx.posAttr) return true;
    const { bvh, posAttr, idxAttr, invMat, detSign, invScaleBound } = ctx;

    let hasA = false;
    if (options?.aNormal) {
        _bridgeNA.set(options.aNormal.x, options.aNormal.y, options.aNormal.z);
        const lSq = _bridgeNA.lengthSq();
        if (Number.isFinite(lSq) && lSq > 1e-12) {
            _bridgeNA.multiplyScalar(1 / Math.sqrt(lSq));
            hasA = true;
        }
    }
    let hasB = false;
    if (options?.bNormal) {
        _bridgeNB.set(options.bNormal.x, options.bNormal.y, options.bNormal.z);
        const lSq = _bridgeNB.lengthSq();
        if (Number.isFinite(lSq) && lSq > 1e-12) {
            _bridgeNB.multiplyScalar(1 / Math.sqrt(lSq));
            hasB = true;
        }
    }
    if (hasA && hasB && _bridgeNA.dot(_bridgeNB) < -0.20) {
        return false;
    }

    let hasRefNormal = false;
    if (hasA && hasB) {
        _bridgeRefNormal.addVectors(_bridgeNA, _bridgeNB);
        const rSq = _bridgeRefNormal.lengthSq();
        if (rSq > 1e-12) {
            _bridgeRefNormal.multiplyScalar(1 / Math.sqrt(rSq));
            hasRefNormal = true;
        }
    } else if (hasA) {
        _bridgeRefNormal.copy(_bridgeNA);
        hasRefNormal = true;
    } else if (hasB) {
        _bridgeRefNormal.copy(_bridgeNB);
        hasRefNormal = true;
    }

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const L = Math.hypot(dx, dy, dz);
    if (!Number.isFinite(L) || L <= 0.25) return true;
    const activeCache = options?.cache ?? _activeRunBridgeCache;
    let memoKey: string | null = null;
    if (activeCache) {
        const normTag = hasRefNormal
            ? `|${Math.round(_bridgeRefNormal.x * 20)},${Math.round(_bridgeRefNormal.y * 20)},${Math.round(_bridgeRefNormal.z * 20)}`
            : '';
        memoKey = `${mesh.uuid}|${Math.round(a.x * 4)},${Math.round(a.y * 4)},${Math.round(a.z * 4)}>${Math.round(b.x * 4)},${Math.round(b.y * 4)},${Math.round(b.z * 4)}${normTag}`;
        const cached = activeCache.get(memoKey);
        if (cached !== undefined) return cached;
    }
    const cacheAndReturn = (value: boolean): boolean => {
        if (activeCache && memoKey && activeCache.size < MAX_SOLID_SURFACE_BRIDGE_CACHE_ENTRIES) {
            activeCache.set(memoKey, value);
        }
        return value;
    };
    _bridgeU.set(dx / L, dy / L, dz / L);

    const sdfCache = hasWarmSDFCache(mesh) ? getOrCreateSDFCache(mesh) : null;
    const canUseNativeUnsignedBound = Boolean(
        sdfCache
        && typeof sdfCache.nativeUnsignedDistanceLowerBound === 'function'
        && sdfCache.hasNativeDistanceGrid(),
    );
    const K = Math.max(3, Math.min(12, Math.ceil(L / 0.28) - 1));
    const sagCap = Math.min(0.42, (L * L) / 22.4);

    for (let k = 1; k <= K; k++) {
        const t = k / (K + 1);
        const px = a.x + dx * t;
        const py = a.y + dy * t;
        const pz = a.z + dz * t;
        const tauSag = 0.035 + 4 * t * (1 - t) * sagCap;

        const unsignedLower = sdfCache && canUseNativeUnsignedBound
            ? sdfCache.nativeUnsignedDistanceLowerBound(px, py, pz)
            : -Infinity;
        // Every check below looks within 1 mm of this sample; beyond that no
        // surface can be hit, so the whole bridge fails at this sample.
        if (unsignedLower > 1.001) {
            return cacheAndReturn(false);
        }
        const trySurfaceChecks = !(unsignedLower > tauSag + 0.001);

        _bridgeWorldP.set(px, py, pz);
        _bridgeLocalP.copy(_bridgeWorldP).applyMatrix4(invMat);

        let samplePassed = false;

        // Check 1(a): continuous underside/arch surface proximity & orientation.
        if (trySurfaceChecks) {
        _bridgeCpTarget.distance = Infinity;
        _bridgeCpTarget.faceIndex = -1;
        const cpHit = bvh.closestPointToPoint(_bridgeLocalP, _bridgeCpTarget, 0, tauSag * invScaleBound);
        if (cpHit && cpHit.faceIndex >= 0) {
            const fi = cpHit.faceIndex;
            const i0 = idxAttr ? idxAttr.getX(fi * 3) : fi * 3;
            const i1 = idxAttr ? idxAttr.getX(fi * 3 + 1) : fi * 3 + 1;
            const i2 = idxAttr ? idxAttr.getX(fi * 3 + 2) : fi * 3 + 2;
            if (i2 < posAttr.count && worldTriNormalFromIndices(posAttr, i0, i1, i2, mesh.matrixWorld, detSign, _bridgeHitNormal)) {
                _bridgeWorldQ.copy(cpHit.point).applyMatrix4(mesh.matrixWorld);
                _bridgeDelta.subVectors(_bridgeWorldQ, _bridgeWorldP);
                const d = _bridgeDelta.length();
                const refMatch = hasRefNormal && _bridgeHitNormal.dot(_bridgeRefNormal) >= 0.35;
                if (d <= 0.035 && (_bridgeHitNormal.z < -0.05 || refMatch)) {
                    samplePassed = true;
                } else if (
                    d <= tauSag
                    && (_bridgeHitNormal.z < -0.15 || refMatch)
                    && Math.abs(_bridgeDelta.dot(_bridgeU)) <= 0.45 * d + 0.02
                    && Math.abs(_bridgeDelta.dot(_bridgeHitNormal)) >= 0.65 * d
                ) {
                    samplePassed = true;
                }
            }
        }

        // Check 1(b): short -Z ray stepping past top skin for thin convex arches.
        if (!samplePassed) {
            _bridgeWorldQ.set(px, py, pz + tauSag);
            _bridgeWorldEnd.set(px, py, pz - tauSag);
            _bridgeRay.origin.copy(_bridgeWorldQ).applyMatrix4(invMat);
            _bridgeLocalEnd.copy(_bridgeWorldEnd).applyMatrix4(invMat);
            _bridgeRay.direction.subVectors(_bridgeLocalEnd, _bridgeRay.origin);
            const farLocal = _bridgeRay.direction.length();
            if (farLocal > 1e-12) {
                _bridgeRay.direction.multiplyScalar(1 / farLocal);
                const stepEps = Math.max(1e-9, farLocal * 1e-4);
                let curNear = 0;
                for (let iter = 0; iter < 3 && curNear < farLocal; iter++) {
                    const hit = bvh.raycastFirst(_bridgeRay, THREE.DoubleSide, curNear, farLocal);
                    if (!hit) break;
                    if (hit.face
                        && worldTriNormalFromIndices(posAttr, hit.face.a, hit.face.b, hit.face.c, mesh.matrixWorld, detSign, _bridgeHitNormal)) {
                        _bridgeWorldQ.copy(hit.point).applyMatrix4(mesh.matrixWorld);
                        if (Math.abs(_bridgeWorldQ.z - pz) <= tauSag
                            && (_bridgeHitNormal.z < -0.15 || (hasRefNormal && _bridgeHitNormal.dot(_bridgeRefNormal) >= 0.35))) {
                            samplePassed = true;
                            break;
                        }
                    }
                    curNear = hit.distance + stepEps;
                }
            }
        }
        }

        // Check 2: deep interior solid body via perturbed -Z and +Z ray parity.
        if (!samplePassed) {
            const ppx = px + 1.13e-5;
            const ppy = py + 2.47e-5;
            _bridgeWorldP.set(ppx, ppy, pz);
            _bridgeRay.origin.copy(_bridgeWorldP).applyMatrix4(invMat);

            _bridgeWorldEnd.set(ppx, ppy, pz - 1);
            _bridgeLocalEnd.copy(_bridgeWorldEnd).applyMatrix4(invMat);
            _bridgeRay.direction.subVectors(_bridgeLocalEnd, _bridgeRay.origin);
            const downLen = _bridgeRay.direction.length();
            let downOk = false;
            if (downLen > 1e-12) {
                _bridgeRay.direction.multiplyScalar(1 / downLen);
                const hitDown = bvh.raycastFirst(_bridgeRay, THREE.DoubleSide, 0, Infinity);
                if (hitDown?.face
                    && worldTriNormalFromIndices(posAttr, hitDown.face.a, hitDown.face.b, hitDown.face.c, mesh.matrixWorld, detSign, _bridgeHitNormal)) {
                    downOk = _bridgeHitNormal.z < -1e-4;
                }
            }

            if (downOk) {
                _bridgeWorldEnd.set(ppx, ppy, pz + 1);
                _bridgeLocalEnd.copy(_bridgeWorldEnd).applyMatrix4(invMat);
                _bridgeRay.direction.subVectors(_bridgeLocalEnd, _bridgeRay.origin);
                const upLen = _bridgeRay.direction.length();
                if (upLen > 1e-12) {
                    _bridgeRay.direction.multiplyScalar(1 / upLen);
                    const hitUp = bvh.raycastFirst(_bridgeRay, THREE.DoubleSide, 0, Infinity);
                    if (hitUp?.face
                        && worldTriNormalFromIndices(posAttr, hitUp.face.a, hitUp.face.b, hitUp.face.c, mesh.matrixWorld, detSign, _bridgeHitNormal)) {
                        if (_bridgeHitNormal.z > 1e-4) {
                            samplePassed = true;
                        }
                    }
                }
            }
        }

        if (!samplePassed) return cacheAndReturn(false);
    }

    return cacheAndReturn(true);
}

/**
 * Evaluate each voxel in `region.contactVoxels` against `tips` while enforcing
 * flat-step isolation and (when `mesh` is present) vertical occlusion across
 * solid shelves so lower overhang supports cannot mark higher stacked shelves covered.
 */
function visitVoxelCoverage(
    region: DetectedIsland,
    tips: TipPos[],
    radiusMm: number,
    mesh: THREE.Mesh | undefined,
    onVoxel: (vx: number, vy: number, vz: number | null, covered: boolean) => void,
    options?: { voxelZOffsetMm?: number },
): void {
    const zOffset = options?.voxelZOffsetMm ?? 0;
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return;

    if (tips.length === 0) {
        for (let i = 0; i < voxels.count; i++) {
            onVoxel(footprintX(voxels, i), footprintY(voxels, i), footprintZ(voxels, i), false);
        }
        return;
    }

    const index = cachedPlanTipIndex(tips, radiusMm);
    const flatRegion = (region.overhangAngleDeg ?? 0) <= 5;
    const regionAngleDeg = region.overhangAngleDeg ?? 0;
    let minTipZ = Infinity;
    let maxVoxelZ = -Infinity;
    if (mesh) {
        for (const t of tips) {
            if (t.z < minTipZ) minTipZ = t.z;
        }
        for (let i = 0; i < voxels.count; i++) {
            const z = footprintZ(voxels, i);
            if (z !== null && z + zOffset > maxVoxelZ) maxVoxelZ = z + zOffset;
        }
    }
    const checkMesh = Boolean(mesh && maxVoxelZ - minTipZ > 0.5);
    const tipCeilingCache = checkMesh && flatRegion ? new Map<TipPos, number | null>() : null;
    const raycastContext = checkMesh && mesh ? getBridgeMeshContext(mesh) : null;
    const directRayBvh = raycastContext?.bvh
        && typeof raycastContext.bvh.raycastFirst === 'function'
        && raycastContext.geom === mesh?.geometry
        ? raycastContext
        : null;
    const raycastVerticalZ = (x: number, y: number, z: number, dz: number, farWorld: number): number | null => {
        if (directRayBvh && mesh) {
            _coverageRayStart.set(x, y, z);
            _coverageLocalRay.origin.copy(_coverageRayStart).applyMatrix4(directRayBvh.invMat);
            _coverageRayEnd.set(x, y, z + dz * farWorld);
            _coverageRayEnd.applyMatrix4(directRayBvh.invMat);
            _coverageLocalRay.direction.subVectors(_coverageRayEnd, _coverageLocalRay.origin);
            const farLocal = _coverageLocalRay.direction.length();
            if (!(farLocal > 1e-12)) return null;
            _coverageLocalRay.direction.multiplyScalar(1 / farLocal);
            const hit = directRayBvh.bvh!.raycastFirst(_coverageLocalRay, THREE.DoubleSide, 0, farLocal);
            if (!hit) return null;
            return _coverageRayHit.copy(hit.point).applyMatrix4(mesh.matrixWorld).z;
        }
        if (!mesh) return null;
        _rayOrigin.set(x, y, z);
        _coverageRaycaster.near = 0;
        _coverageRaycaster.far = farWorld;
        _coverageRaycaster.set(_rayOrigin, dz > 0 ? _upDir : _downDir);
        return _coverageRaycaster.intersectObject(mesh, false)[0]?.point.z ?? null;
    };

    const getTipCeilingZ = (tip: TipPos): number | null => {
        if (!tipCeilingCache || !mesh) return null;
        if (tipCeilingCache.has(tip)) return tipCeilingCache.get(tip)!;
        const ceilZ = raycastVerticalZ(
            tip.x,
            tip.y,
            tip.z + 0.05,
            1,
            Math.max(0.1, maxVoxelZ - tip.z + 0.05),
        );
        tipCeilingCache.set(tip, ceilZ);
        return ceilZ;
    };

    let originalMaterial: THREE.Material | THREE.Material[] | undefined;
    if (checkMesh && mesh) {
        originalMaterial = mesh.material;
        mesh.material = DOUBLE_SIDED_SURFACE_MATERIAL;
    }

    try {
        let vx = 0;
        let vy = 0;
        let vz: number | null = null;
        let voxelFloorCached = false;
        let voxelFloorZ = -Infinity;
        let hit = false;
        const voxelProbePoint: TipPos = { x: 0, y: 0, z: 0 };
        const bridgeThresholdSq = region.source === 'overhang' && (region.areaMm2 ?? 0) > 2.0
            ? 0.35 * 0.35
            : 0.25 * 0.25;

        const probe = (tip: TipPos): boolean => {
            const dx = vx - tip.x;
            const dy = vy - tip.y;
            const rSq = coverRadiusSq(vz ?? tip.z, tip.z, radiusMm, regionAngleDeg);
            if (rSq < 0 || dx * dx + dy * dy > rSq) return false;

            const vZ = vz ?? tip.z;
            if (mesh) {
                const xySq = dx * dx + dy * dy;
                // A z_base support > 0.25 mm above a lower spike must not claim
                // coverage across empty air, nor may sibling tips cover across air saddles.
                if (tip.z - vZ > 0.25) {
                    voxelProbePoint.x = vx;
                    voxelProbePoint.y = vy;
                    voxelProbePoint.z = vZ;
                    if (!hasSolidSurfaceBridge(mesh, voxelProbePoint, tip)) {
                        return false;
                    }
                } else if (xySq > bridgeThresholdSq) {
                    voxelProbePoint.x = vx;
                    voxelProbePoint.y = vy;
                    voxelProbePoint.z = vZ;
                    if (!hasSolidSurfaceBridge(mesh, voxelProbePoint, tip)) {
                        return false;
                    }
                }
            }

            if (vz !== null && vz - tip.z > 0.5) {
                if (flatRegion && vz - tip.z > 1.0) {
                    if (tip.z >= region.baseZ - 0.25) return false;
                    if (checkMesh) {
                        const ceilZ = getTipCeilingZ(tip);
                        if (ceilZ !== null && ceilZ < vz - 0.05) return false;
                    }
                }
                if (checkMesh && mesh) {
                    if (!voxelFloorCached) {
                        voxelFloorZ = raycastVerticalZ(
                            vx,
                            vy,
                            vz - 0.05,
                            -1,
                            Math.max(0.1, vz - minTipZ + 0.05),
                        ) ?? -Infinity;
                        voxelFloorCached = true;
                    }
                    if (tip.z < voxelFloorZ + 0.05) return false;
                }
            }

            hit = true;
            return true;
        };

        for (let i = 0; i < voxels.count; i++) {
            vx = footprintX(voxels, i);
            vy = footprintY(voxels, i);
            vz = footprintZ(voxels, i);
            if (vz !== null) vz += zOffset;
            voxelFloorCached = false;
            voxelFloorZ = -Infinity;
            hit = false;
            index.forEachNear(vx, vy, probe);
            onVoxel(vx, vy, vz, hit);
        }
    } finally {
        if (checkMesh && mesh && originalMaterial !== undefined) {
            mesh.material = originalMaterial;
        }
    }
}

interface CoverageCacheEntry {
    radiusMm: number;
    mesh: THREE.Mesh | undefined;
    zOffsetMm: number;
    tipCount: number;
    tips: Float64Array;
    /** Live array the snapshot was taken from; tips arrays only grow by push
     *  during a pass (never edited in place at equal length), so identity plus
     *  length settles the compare in O(1). */
    tipsRef?: ReadonlyArray<{ x: number; y: number; z: number }>;
    coverage: number;
    uncoveredCells?: Array<{ x: number; y: number; z?: number }>;
    longestSpan?: { cell: { x: number; y: number; z: number }; spanMm: number } | null;
}

const activeCoverageCaches: Array<WeakMap<object, CoverageCacheEntry[]>> = [];

/** Scope memoized voxel coverage scans to one plan run. */
export function withCoverageResultCache<T>(fn: () => T): T {
    const cache = new WeakMap<object, CoverageCacheEntry[]>();
    activeCoverageCaches.push(cache);
    try {
        return fn();
    } finally {
        activeCoverageCaches.pop();
    }
}

function activeCoverageCache(): WeakMap<object, CoverageCacheEntry[]> | null {
    return activeCoverageCaches.length > 0 ? activeCoverageCaches[activeCoverageCaches.length - 1] : null;
}

function findCoverageEntry(
    list: CoverageCacheEntry[],
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
    mesh: THREE.Mesh | undefined,
    zOffsetMm: number,
): CoverageCacheEntry | undefined {
    for (const entry of list) {
        if (entry.radiusMm !== radiusMm || entry.mesh !== mesh || entry.zOffsetMm !== zOffsetMm
            || entry.tipCount !== tips.length) continue;
        if (entry.tipsRef === tips) return entry;
        let same = true;
        for (let i = 0; i < tips.length; i++) {
            const tip = tips[i];
            const o = i * 3;
            if (entry.tips[o] !== tip.x || entry.tips[o + 1] !== tip.y || entry.tips[o + 2] !== tip.z) {
                same = false;
                break;
            }
        }
        if (same) return entry;
    }
    return undefined;
}

function snapshotCoverageTips(tips: ReadonlyArray<{ x: number; y: number; z: number }>): Float64Array {
    // Keep full double precision: cache lookup compares these snapshots with
    // the live tip coordinates by exact equality. A Float32 snapshot rounds
    // arbitrary mesh-derived coordinates and makes every lookup miss.
    const out = new Float64Array(tips.length * 3);
    for (let i = 0; i < tips.length; i++) {
        const tip = tips[i];
        const o = i * 3;
        out[o] = tip.x;
        out[o + 1] = tip.y;
        out[o + 2] = tip.z;
    }
    return out;
}

const tipHashView = new DataView(new ArrayBuffer(24));

function coverageTipHash(x: number, y: number, z: number): number {
    // `-0` and `0` must share a key, as they did under string formatting.
    tipHashView.setFloat64(0, x === 0 ? 0 : x);
    tipHashView.setFloat64(8, y === 0 ? 0 : y);
    tipHashView.setFloat64(16, z === 0 ? 0 : z);
    let h = 2166136261;
    for (let i = 0; i < 24; i += 4) {
        h ^= tipHashView.getUint32(i, true);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

interface TipDiffResult {
    added: Array<{ x: number; y: number; z: number }>;
    removed: Array<{ x: number; y: number; z: number }>;
}

const voxelBoundsCache = new WeakMap<
    object,
    { minX: number; minY: number; maxX: number; maxY: number; maxRawZ: number }
>();

function getCachedVoxelBounds(voxels: NonNullable<DetectedIsland['contactVoxels']>) {
    let bounds = voxelBoundsCache.get(voxels as object);
    if (bounds) return bounds;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let maxRawZ = -Infinity;
    const zs = voxels.z;
    for (let i = 0; i < voxels.count; i++) {
        const vx = footprintX(voxels, i);
        const vy = footprintY(voxels, i);
        if (vx < minX) minX = vx;
        if (vx > maxX) maxX = vx;
        if (vy < minY) minY = vy;
        if (vy > maxY) maxY = vy;
        if (zs && zs[i] > maxRawZ) maxRawZ = zs[i];
    }
    bounds = { minX, minY, maxX, maxY, maxRawZ };
    voxelBoundsCache.set(voxels as object, bounds);
    return bounds;
}

function diffCoverageTips(
    previousTips: Float64Array,
    previousTipCount: number,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
): TipDiffResult {
    if (tips.length >= previousTipCount) {
        let prefixMatches = true;
        for (let i = 0; i < previousTipCount; i++) {
            const o = i * 3;
            const tip = tips[i];
            if (
                previousTips[o] !== tip.x
                || previousTips[o + 1] !== tip.y
                || previousTips[o + 2] !== tip.z
            ) {
                prefixMatches = false;
                break;
            }
        }
        if (prefixMatches) {
            return {
                added: tips.length === previousTipCount ? [] : tips.slice(previousTipCount),
                removed: [],
            };
        }
    }
    const previousByHash = new Map<number, Array<{ x: number; y: number; z: number; remaining: number }>>();
    for (let i = 0; i < previousTipCount; i++) {
        const o = i * 3;
        const x = previousTips[o];
        const y = previousTips[o + 1];
        const z = previousTips[o + 2];
        const hash = coverageTipHash(x, y, z);
        let bucket = previousByHash.get(hash);
        if (!bucket) {
            bucket = [];
            previousByHash.set(hash, bucket);
        }
        let match: { x: number; y: number; z: number; remaining: number } | null = null;
        for (const entry of bucket) {
            if (entry.x === x && entry.y === y && entry.z === z) {
                match = entry;
                break;
            }
        }
        if (match) match.remaining++;
        else bucket.push({ x, y, z, remaining: 1 });
    }
    const added: Array<{ x: number; y: number; z: number }> = [];
    for (const tip of tips) {
        const hash = coverageTipHash(tip.x, tip.y, tip.z);
        const bucket = previousByHash.get(hash);
        let consumed = false;
        if (bucket) {
            for (const entry of bucket) {
                if (entry.remaining > 0 && entry.x === tip.x && entry.y === tip.y && entry.z === tip.z) {
                    entry.remaining--;
                    consumed = true;
                    break;
                }
            }
        }
        if (!consumed) added.push(tip);
    }
    const removed: Array<{ x: number; y: number; z: number }> = [];
    for (const bucket of previousByHash.values()) {
        for (const entry of bucket) {
            if (entry.remaining > 0) removed.push({ x: entry.x, y: entry.y, z: entry.z });
        }
    }
    return { added, removed };
}

/**
 * True when every tip added since `entry` was computed, and every removed
 * tip, is provably outside this region's coverage influence. Coverage only
 * tests a tip inside `radiusMm + MAX_INFLUENCE_GROWTH_MM` in plan, and only
 * when the tip is not more than the region's causality tolerance above the
 * voxel. A changed tip outside both bounds cannot change any voxel's result.
 */
function coverageEntryUnaffectedByTipChanges(
    region: DetectedIsland,
    entry: CoverageCacheEntry,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
    zOffsetMm: number,
    tipDiff?: TipDiffResult,
    minCheckRadiusMm?: number,
): boolean {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return true;
    const { added, removed } = tipDiff ?? diffCoverageTips(entry.tips, entry.tipCount, tips);
    if (added.length === 0 && removed.length === 0) return true;

    const maxRadius = Math.max(radiusMm + MAX_INFLUENCE_GROWTH_MM, minCheckRadiusMm ?? 0);
    const maxRadiusSq = maxRadius * maxRadius;
    const shallow = (region.overhangAngleDeg ?? 0) <= SHALLOW_OVERHANG_ANGLE_DEG;
    const maxTipAboveVoxelMm = Math.max(shallow ? 0.20 : 0.30, minCheckRadiusMm ? 0.5 : 0);
    const zs = voxels.z;
    const { minX, minY, maxX, maxY, maxRawZ } = getCachedVoxelBounds(voxels);
    const maxVoxelZ = zs ? maxRawZ + zOffsetMm : -Infinity;
    const couldAffect = (tip: { x: number; y: number; z: number }): boolean => {
        if (
            tip.x < minX - maxRadius || tip.x > maxX + maxRadius
            || tip.y < minY - maxRadius || tip.y > maxY + maxRadius
        ) return false;
        if (zs && tip.z > maxVoxelZ + maxTipAboveVoxelMm) return false;
        for (let i = 0; i < voxels.count; i++) {
            const vx = footprintX(voxels, i);
            const vy = footprintY(voxels, i);
            if (zs) {
                const vz = zs[i] + zOffsetMm;
                if (tip.z - vz > maxTipAboveVoxelMm) continue;
            }
            const dx = vx - tip.x;
            const dy = vy - tip.y;
            if (dx * dx + dy * dy <= maxRadiusSq) return true;
        }
        return false;
    };
    for (const tip of added) if (couldAffect(tip)) return false;
    for (const tip of removed) if (couldAffect(tip)) return false;
    return true;
}

/**
 * Conservative O(|tips|) bounding-box check answering whether any tip in `tips`
 * lies within coverage influence distance of `region`'s voxels.
 */
export function anyTipNearRegionBounds(
    region: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
    zOffsetMm: number = 0,
): boolean {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0 || tips.length === 0) return false;
    const maxRadius = radiusMm + MAX_INFLUENCE_GROWTH_MM;
    const maxTipAboveVoxelMm = (region.overhangAngleDeg ?? 0) <= SHALLOW_OVERHANG_ANGLE_DEG ? 0.20 : 0.30;
    const { minX, minY, maxX, maxY, maxRawZ } = getCachedVoxelBounds(voxels);
    const maxTipZ = voxels.z ? maxRawZ + zOffsetMm + maxTipAboveVoxelMm : Infinity;
    for (const tip of tips) {
        if (
            tip.x >= minX - maxRadius && tip.x <= maxX + maxRadius
            && tip.y >= minY - maxRadius && tip.y <= maxY + maxRadius
            && tip.z <= maxTipZ
        ) {
            return true;
        }
    }
    return false;
}

function findReusableCoverageEntry(
    region: DetectedIsland,
    list: CoverageCacheEntry[],
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
    mesh: THREE.Mesh | undefined,
    zOffsetMm: number,
    needUncoveredCells: boolean,
    diffLookup?: (entry: CoverageCacheEntry) => TipDiffResult,
    needLongestSpan?: boolean,
): CoverageCacheEntry | undefined {
    for (const entry of list) {
        if (entry.radiusMm !== radiusMm || entry.mesh !== mesh || entry.zOffsetMm !== zOffsetMm) continue;
        if (needUncoveredCells && !entry.uncoveredCells) continue;
        if (needLongestSpan && entry.longestSpan === undefined) continue;
        const minCheckRadiusMm = needLongestSpan && entry.longestSpan && entry.longestSpan.spanMm >= HIGH_LEVERAGE_SPAN_MM
            ? MAX_FREE_SPAN_MM
            : undefined;
        const diff = diffLookup ? diffLookup(entry) : undefined;
        if (coverageEntryUnaffectedByTipChanges(region, entry, tips, radiusMm, zOffsetMm, diff, minCheckRadiusMm)) {
            return entry;
        }
    }
    return undefined;
}

interface CoverageBatchEntry {
    region: DetectedIsland;
    tips: Array<{ x: number; y: number; z: number }>;
    radiusMm: number;
    mesh?: THREE.Mesh;
    options?: { voxelZOffsetMm?: number };
    needUncoveredCells: boolean;
    needLongestSpan?: boolean;
}

function storeCoverageResult(
    region: DetectedIsland,
    tips: Array<{ x: number; y: number; z: number }>,
    radiusMm: number,
    mesh: THREE.Mesh | undefined,
    zOffsetMm: number,
    coverage: number,
    uncoveredCells: Array<{ x: number; y: number; z?: number }> | undefined,
    precomputedSnapshot?: Float64Array,
    knownExisting?: CoverageCacheEntry | null,
    longestSpan?: { cell: { x: number; y: number; z: number }; spanMm: number } | null,
): void {
    const cache = activeCoverageCache();
    const cacheKey = region.contactVoxels as object | undefined;
    if (!cache || !cacheKey) return;
    let list = cache.get(cacheKey);
    if (!list) {
        list = [];
        cache.set(cacheKey, list);
    }
    const existing = knownExisting === undefined
        ? findCoverageEntry(list, tips, radiusMm, mesh, zOffsetMm)
        : knownExisting ?? undefined;
    if (existing) {
        existing.coverage = coverage;
        if (uncoveredCells) existing.uncoveredCells = uncoveredCells;
        if (longestSpan !== undefined) existing.longestSpan = longestSpan;
        existing.tipCount = tips.length;
        existing.tipsRef = tips;
    } else {
        list.push({
            radiusMm,
            mesh,
            zOffsetMm,
            tipCount: tips.length,
            tipsRef: tips,
            tips: precomputedSnapshot ?? snapshotCoverageTips(tips),
            coverage,
            ...(uncoveredCells ? { uncoveredCells } : {}),
            ...(longestSpan !== undefined ? { longestSpan } : {}),
        });
    }
}

function computeJsCoverage(
    entry: CoverageBatchEntry,
): { coverage: number; uncoveredCells?: Array<{ x: number; y: number; z?: number }> } {
    const voxels = entry.region.contactVoxels!;
    let covered = 0;
    const uncoveredCells: Array<{ x: number; y: number; z?: number }> | undefined =
        entry.needUncoveredCells ? [] : undefined;
    visitVoxelCoverage(entry.region, entry.tips, entry.radiusMm, entry.mesh, (vx, vy, vz, isCovered) => {
        if (isCovered) covered++;
        else if (uncoveredCells) uncoveredCells.push({ x: vx, y: vy, z: vz ?? undefined });
    }, entry.options);
    return { coverage: covered / voxels.count, uncoveredCells };
}

/**
 * Resolve a set of region coverage queries in one native round trip and seed
 * the active result cache. Parked callers (`assessStartSupport`,
 * `computeRegionCoverage`, gap-fill) then hit the cache without issuing one
 * synchronous worker→main RPC per island.
 */
const NATIVE_SINGLE_COVERAGE_MIN_VOXELS = 128;

export function prefetchCoverageBatch(entries: ReadonlyArray<CoverageBatchEntry>): void {
    if (entries.length === 0) return;
    const cache = activeCoverageCache();
    const pending: CoverageBatchEntry[] = [];
    const batchTipSnapshots = new Map<ReadonlyArray<{ x: number; y: number; z: number }>, Float64Array>();
    const batchDiffsByPrevTips = new Map<
        ReadonlyArray<{ x: number; y: number; z: number }>,
        WeakMap<Float64Array, TipDiffResult>
    >();
    const knownExistingEntries = new Map<CoverageBatchEntry, CoverageCacheEntry | null>();
    const snapshotForTips = (tips: ReadonlyArray<{ x: number; y: number; z: number }>): Float64Array => {
        let snap = batchTipSnapshots.get(tips);
        if (!snap) {
            snap = snapshotCoverageTips(tips);
            batchTipSnapshots.set(tips, snap);
        }
        return snap;
    };
    const finish = (
        entry: CoverageBatchEntry,
        result: {
            coverage: number;
            uncoveredCells?: Array<{ x: number; y: number; z?: number }>;
            longestSpan?: { cell: { x: number; y: number; z: number }; spanMm: number } | null;
        },
    ): void => {
        storeCoverageResult(
            entry.region,
            entry.tips,
            entry.radiusMm,
            entry.mesh,
            entry.options?.voxelZOffsetMm ?? 0,
            result.coverage,
            result.uncoveredCells,
            snapshotForTips(entry.tips),
            knownExistingEntries.has(entry) ? knownExistingEntries.get(entry) : undefined,
            result.longestSpan,
        );
    };
    for (const entry of entries) {
        const voxels = entry.region.contactVoxels;
        if (!voxels || voxels.count === 0) continue;
        const zOffsetMm = entry.options?.voxelZOffsetMm ?? 0;
        if (cache) {
            const list = cache.get(voxels as object);
            const existing = list ? findCoverageEntry(list, entry.tips, entry.radiusMm, entry.mesh, zOffsetMm) : undefined;
            knownExistingEntries.set(entry, existing ?? null);
            if (existing
                && (!entry.needUncoveredCells || existing.uncoveredCells)
                && (!entry.needLongestSpan || existing.longestSpan !== undefined)) continue;
            if (list) {
                let diffByPrev = batchDiffsByPrevTips.get(entry.tips);
                if (!diffByPrev) {
                    diffByPrev = new WeakMap();
                    batchDiffsByPrevTips.set(entry.tips, diffByPrev);
                }
                const reusable = findReusableCoverageEntry(
                    entry.region,
                    list,
                    entry.tips,
                    entry.radiusMm,
                    entry.mesh,
                    zOffsetMm,
                    entry.needUncoveredCells,
                    (prevEntry) => {
                        let diff = diffByPrev!.get(prevEntry.tips);
                        if (!diff) {
                            diff = diffCoverageTips(prevEntry.tips, prevEntry.tipCount, entry.tips);
                            diffByPrev!.set(prevEntry.tips, diff);
                        }
                        return diff;
                    },
                    entry.needLongestSpan,
                );
                if (reusable) {
                    reusable.tips = snapshotForTips(entry.tips);
                    reusable.tipCount = entry.tips.length;
                    reusable.tipsRef = entry.tips;
                    continue;
                }
            }
        }
        if (entry.mesh && entry.tips.length > 0) pending.push(entry);
        else finish(entry, computeJsCoverage(entry));
    }
    if (pending.length === 0) return;
    const byMesh = new Map<THREE.Mesh, CoverageBatchEntry[]>();
    for (const entry of pending) {
        const mesh = entry.mesh!;
        const group = byMesh.get(mesh);
        if (group) group.push(entry);
        else byMesh.set(mesh, [entry]);
    }
    for (const [mesh, group] of byMesh) {
        const useNative =
            group.length >= 2
            || (group[0].region.contactVoxels?.count ?? 0) >= NATIVE_SINGLE_COVERAGE_MIN_VOXELS;
        const native = useNative
            ? evaluateNativeRegionCoverageBatch(mesh, group.map((entry) => ({
                region: entry.region,
                tips: entry.tips,
                radiusMm: entry.radiusMm,
                zOffsetMm: entry.options?.voxelZOffsetMm ?? 0,
                needUncovered: entry.needUncoveredCells,
                needLongestSpan: Boolean(entry.needLongestSpan),
            })))
            : null;
        if (native) {
            for (let i = 0; i < group.length; i++) {
                const entry = group[i];
                const result = native[i];
                finish(entry, {
                    coverage: result.coverage,
                    uncoveredCells: entry.needUncoveredCells ? result.uncoveredCells : undefined,
                    ...(entry.needLongestSpan ? { longestSpan: result.longestSpan ?? null } : {}),
                });
            }
        } else {
            for (const entry of group) {
                finish(entry, computeJsCoverage(entry));
            }
        }
    }
}

function coverageResultFor(
    region: DetectedIsland,
    tips: Array<{ x: number; y: number; z: number }>,
    radiusMm: number,
    mesh: THREE.Mesh | undefined,
    options: { voxelZOffsetMm?: number } | undefined,
    needUncoveredCells: boolean,
): {
    coverage: number;
    uncoveredCells?: Array<{ x: number; y: number; z?: number }>;
    longestSpan?: { cell: { x: number; y: number; z: number }; spanMm: number } | null;
} {
    const zOffsetMm = options?.voxelZOffsetMm ?? 0;
    const cache = activeCoverageCache();
    const cacheKey = region.contactVoxels as object | undefined;
    let list: CoverageCacheEntry[] | undefined;
    let existing: CoverageCacheEntry | undefined;
    if (cache && cacheKey) {
        list = cache.get(cacheKey);
        if (list) existing = findCoverageEntry(list, tips, radiusMm, mesh, zOffsetMm);
    }
    if (existing) {
        if (!needUncoveredCells || existing.uncoveredCells) {
            return {
                coverage: existing.coverage,
                uncoveredCells: existing.uncoveredCells,
                ...(existing.longestSpan !== undefined ? { longestSpan: existing.longestSpan } : {}),
            };
        }
    } else if (list) {
        const diffByPrev = new WeakMap<Float64Array, TipDiffResult>();
        const reusable = findReusableCoverageEntry(
            region,
            list,
            tips,
            radiusMm,
            mesh,
            zOffsetMm,
            needUncoveredCells,
            (prevEntry) => {
                let diff = diffByPrev.get(prevEntry.tips);
                if (!diff) {
                    diff = diffCoverageTips(prevEntry.tips, prevEntry.tipCount, tips);
                    diffByPrev.set(prevEntry.tips, diff);
                }
                return diff;
            },
        );
        if (reusable) {
            reusable.tips = snapshotCoverageTips(tips);
            reusable.tipCount = tips.length;
            reusable.tipsRef = tips;
            return { coverage: reusable.coverage, uncoveredCells: reusable.uncoveredCells };
        }
    }
    const voxels = region.contactVoxels!;
    const native = mesh && tips.length > 0 && voxels.count >= NATIVE_SINGLE_COVERAGE_MIN_VOXELS
        ? evaluateNativeRegionCoverage(
            mesh,
            region,
            tips,
            radiusMm,
            zOffsetMm,
            needUncoveredCells,
        )
        : null;
    let coverage: number;
    let uncoveredCells: Array<{ x: number; y: number; z?: number }> | undefined;
    if (native) {
        coverage = native.coverage;
        uncoveredCells = needUncoveredCells ? native.uncoveredCells : undefined;
    } else {
        let covered = 0;
        uncoveredCells = needUncoveredCells ? [] : undefined;
        visitVoxelCoverage(region, tips, radiusMm, mesh, (vx, vy, vz, isCovered) => {
            if (isCovered) covered++;
            else if (uncoveredCells) uncoveredCells.push({ x: vx, y: vy, z: vz ?? undefined });
        }, options);
        coverage = covered / voxels.count;
    }
    if (cache && cacheKey) {
        if (!list) {
            list = [];
            cache.set(cacheKey, list);
        }
        if (existing) {
            existing.coverage = coverage;
            if (uncoveredCells) existing.uncoveredCells = uncoveredCells;
        } else {
            list.push({
                radiusMm,
                mesh,
                zOffsetMm,
                tipCount: tips.length,
                tips: snapshotCoverageTips(tips),
                coverage,
                ...(uncoveredCells ? { uncoveredCells } : {}),
            });
        }
    }
    return { coverage, uncoveredCells };
}

/**
 * Fraction of an overhang region's projected footprint covered by tips.
 * Each tip's disc grows with the voxel height above it (support influence
 * curve): a tip covers `radiusMm` at its own height, widening along
 * `influenceRadiusMm` above. This is the footprint-aware coverage the
 * convergence loop iterates on — a region whose centroid is covered but
 * whose edges are exposed reads as under-covered.
 */
export function computeRegionCoverage(
    region: DetectedIsland,
    tips: Array<{ x: number; y: number; z: number }>,
    radiusMm: number = TIP_COVERAGE_RADIUS_MM,
    mesh?: THREE.Mesh,
    options?: { voxelZOffsetMm?: number },
): number {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return 0;
    if (tips.length === 0) return 0;
    return coverageResultFor(region, tips, radiusMm, mesh, options, false).coverage;
}

/**
 * Single-pass voxel coverage evaluation returning both fractional coverage and
 * the uncovered voxel list so callers do not traverse `visitVoxelCoverage` twice.
 */
export function collectCoverageAndUncoveredCells(
    region: DetectedIsland,
    tips: Array<{ x: number; y: number; z: number }>,
    radiusMm: number = TIP_COVERAGE_RADIUS_MM,
    mesh?: THREE.Mesh,
): {
    coverage: number;
    uncoveredCells: Array<{ x: number; y: number; z?: number }>;
    longestSpan?: { cell: { x: number; y: number; z: number }; spanMm: number } | null;
} {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) {
        return { coverage: 0, uncoveredCells: [] };
    }
    const result = coverageResultFor(region, tips, radiusMm, mesh, undefined, true);
    return {
        coverage: result.coverage,
        uncoveredCells: result.uncoveredCells ?? [],
        ...(result.longestSpan !== undefined ? { longestSpan: result.longestSpan } : {}),
    };
}

function clusterUncoveredCells(
    region: DetectedIsland,
    cells: Array<{ x: number; y: number; z?: number }>,
    minClusterMm2: number,
    layerHeightMm: number,
    minClusterSpanMm: number,
): Array<{ x: number; y: number; z: number }> {
    if (cells.length === 0) return [];
    if (cells.length >= 200) {
        const native = clusterUncoveredCellsNative({
            regionOverhangAngleDeg: region.overhangAngleDeg ?? 0,
            regionBaseZ: region.baseZ,
            cells,
            minClusterMm2,
            layerHeightMm,
            minClusterSpanMm,
        });
        if (native) return native;
    }

    const visited = new Set<number>();
    const clusters: Array<{ x: number; y: number; z: number }> = [];
    // Voxels sit on a 0.25mm grid; exact integer cell key → indices for O(1)
    // neighbor lookup (avoids indexOf-per-neighbor O(n²) on big regions, and
    // preserves stacked shelves at the same XY).
    const indicesByKey = new Map<number, number[]>();
    cells.forEach((v, i) => {
        const key = cellKey(Math.round(v.x * 4), Math.round(v.y * 4));
        const list = indicesByKey.get(key);
        if (list) list.push(i);
        else indicesByKey.set(key, [i]);
    });
    const angleDeg = region.overhangAngleDeg ?? 0;

    for (let i = 0; i < cells.length; i++) {
        if (visited.has(i)) continue;
        // BFS over the voxel set (voxels are at 0.25mm spacing; neighbors are
        // within 0.5mm and Z-continuous).
        const stack = [i];
        visited.add(i);
        const cluster: Array<{ x: number; y: number; z?: number }> = [];
        while (stack.length) {
            const idx = stack.pop()!;
            const v = cells[idx];
            cluster.push(v);
            const kx = Math.round(v.x * 4);
            const ky = Math.round(v.y * 4);
            for (let ddx = -1; ddx <= 1; ddx++) {
                for (let ddy = -1; ddy <= 1; ddy++) {
                    if (ddx === 0 && ddy === 0) continue;
                    const neighbors = indicesByKey.get(cellKey(kx + ddx, ky + ddy));
                    if (!neighbors) continue;
                    for (const ni of neighbors) {
                        if (visited.has(ni)) continue;
                        if (v.z !== undefined && cells[ni].z !== undefined) {
                            const stepXY = Math.hypot(cells[ni].x - v.x, cells[ni].y - v.y);
                            const maxStepDz = angleDeg <= 2
                                ? 2 * layerHeightMm
                                : 2 * layerHeightMm + stepXY * Math.tan((Math.min(75, angleDeg + 8) * Math.PI) / 180);
                            if (Math.abs(cells[ni].z! - v.z) > maxStepDz) continue;
                        }
                        visited.add(ni);
                        stack.push(ni);
                    }
                }
            }
        }

        const areaMm2 = cluster.length * 0.25 * 0.25;
        if (areaMm2 < minClusterMm2) {
            // A long thin bare sliver has little area but a real unsupported
            // span; the old area-only floor skipped it while the printability
            // span check warned about it.
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const v of cluster) {
                if (v.x < minX) minX = v.x;
                if (v.y < minY) minY = v.y;
                if (v.x > maxX) maxX = v.x;
                if (v.y > maxY) maxY = v.y;
            }
            if (Math.max(maxX - minX, maxY - minY) < minClusterSpanMm) continue;
        }

        // Centroid + surface Z from the nearest voxel to the centroid.
        let sumX = 0;
        let sumY = 0;
        for (const v of cluster) {
            sumX += v.x;
            sumY += v.y;
        }
        const cx = sumX / cluster.length;
        const cy = sumY / cluster.length;
        let best: { x: number; y: number; z?: number } | null = null;
        let bestD2 = Infinity;
        for (const v of cluster) {
            const d2 = (v.x - cx) ** 2 + (v.y - cy) ** 2;
            if (d2 < bestD2) {
                bestD2 = d2;
                best = v;
            }
        }
        // If an annular/C-shaped uncovered component's arithmetic centroid falls inside
        // an already-covered disc hole (> 0.25mm from every uncovered voxel), snap onto
        // the nearest real uncovered voxel instead of duplicating the interior tip.
        const useVoxel = best !== null && bestD2 > 0.25 * 0.25;
        clusters.push({
            x: useVoxel ? best!.x : cx,
            y: useVoxel ? best!.y : cy,
            z: best?.z ?? region.baseZ,
        });
    }

    return clusters;
}

/**
 * Uncovered clusters of an overhang region's footprint (BFS over footprint
 * voxels not covered by any tip). Returns cluster centroids with the surface
 * Z of the nearest voxel in the cluster.
 */
export function findUncoveredClusters(
    region: DetectedIsland,
    tips: Array<{ x: number; y: number; z: number }>,
    radiusMm: number = TIP_COVERAGE_RADIUS_MM,
    minClusterMm2: number = MIN_GAP_CLUSTER_MM2,
    allowZeroTips: boolean = false,
    layerHeightMm: number = 0.05,
    mesh?: THREE.Mesh,
    minClusterSpanMm: number = HIGH_LEVERAGE_SPAN_MM,
): Array<{ x: number; y: number; z: number }> {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return [];
    if (tips.length === 0 && !allowZeroTips) {
        // No tips at all — a single cluster covering everything is not useful;
        // return [] so the caller's main grid handles the region instead.
        return [];
    }

    const { uncoveredCells } = collectCoverageAndUncoveredCells(region, tips, radiusMm, mesh);
    return clusterUncoveredCells(region, uncoveredCells, minClusterMm2, layerHeightMm, minClusterSpanMm);
}

function tipBelongsToLowerFlatRegion(
    tip: TipPos,
    targetRegion: DetectedIsland,
    allRegions: DetectedIsland[],
): boolean {
    if (tip.z >= targetRegion.baseZ - 1.0) return false;
    for (const other of allRegions) {
        if (other.id === targetRegion.id) continue;
        if ((other.overhangAngleDeg ?? 0) > 5) continue;
        const otherMaxZ = other.maxZ ?? other.baseZ;
        if (tip.z < other.baseZ - 0.5 || tip.z > otherMaxZ + 0.5) continue;
        const ov = other.contactVoxels;
        if (ov && ov.count > 0) {
            for (let i = 0; i < ov.count; i++) {
                const dx = footprintX(ov, i) - tip.x;
                const dy = footprintY(ov, i) - tip.y;
                if (dx * dx + dy * dy <= 0.5 * 0.5) return true;
            }
        } else if (Math.abs(tip.z - other.baseZ) <= 0.5) {
            return true;
        }
    }
    return false;
}

/**
 * Build gap-fill candidates for under-covered overhang regions: standalone
 * trunk candidates (gridPoint) at uncovered footprint cluster centroids,
 * using the region's surface normal so placement skips the wrong-face raycast.
 */
/** Most perimeter contacts one region may contribute per gap-fill pass. */
const MAX_PERIMETER_CANDIDATES_PER_REGION = 12;

/**
 * Walk a closed plan loop and emit a point every `spacingMm` of arc length.
 * Spacing is measured along the loop, not per edge: `perimeterLoops` are
 * triangle-accurate polygons whose edges can be far shorter than a support
 * disc, so one point per vertex would flood a flat foot with contacts.
 */
function sampleLoopByArc(
    loop: readonly [number, number, number][],
    spacingMm: number,
): Array<{ x: number; y: number; z: number }> {
    const points: Array<{ x: number; y: number; z: number }> = [];
    if (loop.length < 2 || !(spacingMm > 0)) return points;
    let carry = 0;
    for (let i = 0; i < loop.length; i++) {
        const a = loop[i];
        const b = loop[(i + 1) % loop.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1e-6) continue;
        for (let d = carry; d < len; d += spacingMm) {
            const t = d / len;
            points.push({ x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, z: a[2] + (b[2] - a[2]) * t });
        }
        carry = (carry - len) % spacingMm;
        if (carry < 0) carry += spacingMm;
    }
    return points;
}

/** Whether a plan point is inside any placed tip's coverage disc, using the
 *  same influence growth the footprint coverage applies. */
function isPlanPointCovered(
    point: { x: number; y: number; z: number },
    tips: Array<{ x: number; y: number; z: number }>,
    radiusMm: number,
    angleDeg: number,
    mesh?: THREE.Mesh,
    tipIndex?: TipIndex,
): boolean {
    const scale = upwardGrowthScale(angleDeg);
    const covers = (tip: { x: number; y: number; z: number }): boolean => {
        if (tip.z - point.z > 1.0) return false;
        const growth = scale === 0
            ? 0
            : scale * Math.min(1.5, Math.max(0, influenceRadiusMm(point.z - tip.z) - TIP_COVERAGE_RADIUS_MM));
        const reach = radiusMm + growth;
        const dx = point.x - tip.x;
        const dy = point.y - tip.y;
        const xySq = dx * dx + dy * dy;
        if (xySq > reach * reach) return false;
        if (mesh && (xySq > 0.35 * 0.35 || Math.abs(point.z - tip.z) > 0.25)) {
            if (!hasSolidSurfaceBridge(mesh, point, tip)) return false;
        }
        return true;
    };
    if (tipIndex) {
        let covered = false;
        tipIndex.forEachNear(point.x, point.y, (tip) => {
            if (!covers(tip)) return false;
            covered = true;
            return true;
        });
        return covered;
    }
    for (const tip of tips) {
        if (covers(tip)) return true;
    }
    return false;
}

export interface GapFillOptions {
    /** Fractional coverage target; defaults to the setting (95%). */
    coverageTarget?: number;
    /** Explicit coverage disc, overriding `coverageRadiusForRegion`. */
    radiusMm?: number;
    /** Uncovered-cluster floor; defaults to `MIN_GAP_CLUSTER_MM2`. */
    minClusterMm2?: number;
    /** Contact-count floor for recipe starts, enforced even when covered. */
    minCandidatesPerRegion?: number;
    /** Allow non-overhang sources (island starts). */
    includeNonOverhang?: boolean;
    /** Candidate source stamped on emitted points. */
    source?: CandidatePoint['source'];
    /** Id prefix; default `gap` (span/perim variants derive from it). */
    idPrefix?: string;
    /** Shallow micro-texture attractors eligible to snap uncovered cluster centers onto apices. */
    microAttractors?: readonly DetectedIsland[];
    /** Shared claimed micro-attractor ID set across gap-fill passes. */
    claimedMicroIds?: Set<string>;
    /** Per-region last longest-free-span result; tips only accumulate across
     *  convergence passes, so a span already below the leverage floor stays
     *  below it and need not be rescanned. */
    spanCache?: Map<DetectedIsland, { tipCount: number; cell: { x: number; y: number; z: number }; spanMm: number } | null>;
    /** Called once per region that emitted at least one candidate. */
    onRegionEmitted?: (region: DetectedIsland) => void;
}

export function buildGapFillCandidates(
    overhangIslands: DetectedIsland[],
    settings: AutoSupportSettings,
    tips: Array<{ x: number; y: number; z: number }>,
    layerHeightMm: number = 0.05,
    mesh?: THREE.Mesh,
    options: GapFillOptions = {},
): CandidatePoint[] {
    const out: CandidatePoint[] = [];
    const placementPolicy = resolveIslandPlacementPolicy(settings);
    const coverageTarget = options.coverageTarget ?? (settings.coverageTargetPercent ?? 95) / 100;
    const minCandidatesPerRegion = options.minCandidatesPerRegion ?? 0;
    const idPrefix = options.idPrefix;
    const candidateSource = options.source ?? 'overhang';
    const sortedMicros = options.microAttractors && options.microAttractors.length > 0
        ? [...options.microAttractors].sort(
            (a, b) =>
                (a.contact.z - b.contact.z)
                || (a.contact.x - b.contact.x)
                || (a.contact.y - b.contact.y)
                || a.id.localeCompare(b.id),
        )
        : [];
    const claimedMicros = options.claimedMicroIds ?? new Set<string>();
    if (mesh && (overhangIslands.length >= 2 || (overhangIslands.length === 1 && isSingleItemNativeRpcEnabled()))) {
        const native = buildGapFillCandidatesNative(mesh, {
            regions: overhangIslands.map((region) => {
                const radiusMm = options.radiusMm ?? coverageRadiusForRegion(region);
                const checkPerPointStandoff = Boolean(
                    minCandidatesPerRegion === 0
                    && !placementPolicy.supportAllIslands
                    && placementPolicy.suppressTrivialOverhangLedges
                    && !region.steepFlat
                    && !region.interior
                    && !region.isDetached
                    && !region.startIsland
                    && (
                        (region.coreBackedFraction ?? 0) >= 0.25
                        || (region.maxCantileverStandoffMm !== undefined && (region.areaMm2 ?? 0) <= 25)
                    ),
                );
                const regionStandoffLimit = checkPerPointStandoff
                    ? placementPolicy.maxSelfSupportingLedgeMm(region.overhangAngleDeg ?? 0)
                    : 0;
                const spanCacheHas = options.spanCache?.has(region) ?? false;
                const spanCacheEntry = spanCacheHas ? options.spanCache!.get(region) ?? null : null;
                return {
                    island: region,
                    radiusMm,
                    checkPerPointStandoff,
                    regionStandoffLimit,
                    spanCacheHas,
                    spanCacheEntry,
                };
            }),
            tips,
            settings: {
                areaPerSupportMm2: settings.areaPerSupportMm2,
                coverageTarget,
                ...(options.minClusterMm2 !== undefined ? { minClusterMm2: options.minClusterMm2 } : {}),
                minCandidatesPerRegion,
                includeNonOverhang: options.includeNonOverhang ?? false,
                source: candidateSource,
                ...(idPrefix ? { idPrefix } : {}),
                layerHeightMm,
                microAttractors: sortedMicros,
                claimedMicroIds: claimedMicros,
            },
        });
        if (native) {
            if (options.claimedMicroIds) {
                for (const id of native.claimedMicroIds) options.claimedMicroIds.add(id);
            }
            if (options.spanCache) {
                for (let i = 0; i < overhangIslands.length; i++) {
                    const write = native.regions[i]?.spanCacheWrite;
                    if (write) options.spanCache.set(overhangIslands[i], write.entry ?? null);
                }
            }
            if (options.onRegionEmitted) {
                for (let i = 0; i < overhangIslands.length; i++) {
                    if (native.regions[i]?.emitted) options.onRegionEmitted(overhangIslands[i]);
                }
            }
            return native.candidates as CandidatePoint[];
        }
    }
    const sharedSpanIndex = mesh ? cachedHoldingTipIndex(tips) : null;
    let sharedPlanTipIndex: TipIndex | null = null;
    if (mesh) {
        let maxRadiusMm = TIP_COVERAGE_RADIUS_MM;
        for (const region of overhangIslands) {
            const radius = options.radiusMm ?? coverageRadiusForRegion(region);
            if (radius > maxRadiusMm) maxRadiusMm = radius;
        }
        sharedPlanTipIndex = cachedPlanTipIndex(tips, maxRadiusMm);
    }
    prefetchCoverageBatch(overhangIslands
        .filter((region) =>
            (region.source === 'overhang' || options.includeNonOverhang)
            && !region.interior
            && region.contactVoxels
            && region.contactVoxels.count > 0)
        .map((region) => {
            const regionTips = mesh
                ? tips
                : tips.filter((t) => !tipBelongsToLowerFlatRegion(t, region, overhangIslands));
            const hasCached = options.spanCache?.has(region) ?? false;
            const cached = hasCached ? options.spanCache!.get(region) ?? null : null;
            const spanAlreadySettled = hasCached
                && (!cached || cached.spanMm < HIGH_LEVERAGE_SPAN_MM || cached.tipCount === tips.length);
            return {
                region,
                tips: regionTips,
                radiusMm: options.radiusMm ?? coverageRadiusForRegion(region),
                mesh,
                needUncoveredCells: true,
                needLongestSpan: Boolean(mesh) && !spanAlreadySettled,
            };
        }));
    for (const region of overhangIslands) {
        if (region.source !== 'overhang' && !options.includeNonOverhang) continue;
        // Internal ceilings use the sparser interior grid; re-densifying them
        // through coverage convergence defeats that.
        if (region.interior) continue;
        if (!region.contactVoxels || region.contactVoxels.count === 0) continue;
        const regionTips = mesh
            ? tips
            : tips.filter((t) => !tipBelongsToLowerFlatRegion(t, region, overhangIslands));
        const radius = options.radiusMm ?? coverageRadiusForRegion(region);
        const { coverage, uncoveredCells, longestSpan: nativeLongestSpan } = collectCoverageAndUncoveredCells(region, regionTips, radius, mesh);
        const emitted: Array<{ x: number; y: number; z: number }> = [];
        const outStart = out.length;
        const regionAngleDeg = region.overhangAngleDeg ?? 0;
        const useTightGapCluster = regionAngleDeg <= SHALLOW_GROWTH_FULL_ANGLE_DEG;
        const checkPerPointStandoff = Boolean(
            mesh
            && minCandidatesPerRegion === 0
            && !placementPolicy.supportAllIslands
            && placementPolicy.suppressTrivialOverhangLedges
            && !region.steepFlat
            && !region.interior
            && !region.isDetached
            && !region.startIsland
            && (
                (region.coreBackedFraction ?? 0) >= 0.25
                || (region.maxCantileverStandoffMm !== undefined && (region.areaMm2 ?? 0) <= 25)
            ),
        );
        const regionStandoffLimit = checkPerPointStandoff
            ? placementPolicy.maxSelfSupportingLedgeMm(region.overhangAngleDeg ?? 0)
            : 0;
        const isWallBackedPoint = (pt: { x: number; y: number; z: number }): boolean =>
            checkPerPointStandoff
            && regionStandoffLimit > 0
            && measureCandidateCantileverStandoffMm(
                pt,
                region.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                mesh!,
                layerHeightMm,
            ) <= regionStandoffLimit;

        if (coverage < coverageTarget) {
            const clusters = clusterUncoveredCells(
                region,
                uncoveredCells,
                options.minClusterMm2 ?? (useTightGapCluster ? SHALLOW_MIN_GAP_CLUSTER_MM2 : MIN_GAP_CLUSTER_MM2),
                layerHeightMm,
                HIGH_LEVERAGE_SPAN_MM,
            );
            for (const c of clusters) {
                let emitPos = c;
                let snappedMicroIslandId: string | undefined;
                if (sortedMicros.length > 0) {
                    const snapReach = Math.max(0.85, radius);
                    for (const m of sortedMicros) {
                        if (claimedMicros.has(m.id)) continue;
                        if (m.coveredByOverhangId !== undefined && m.coveredByOverhangId !== region.id) continue;
                        if (Math.hypot(m.contact.x - c.x, m.contact.y - c.y) > snapReach) continue;
                        if (m.contact.z > c.z + 0.25) continue;
                        if (isPlanPointCovered(m.contact, regionTips, radius, regionAngleDeg, mesh, sharedPlanTipIndex ?? undefined)) continue;
                        if (emitted.some((other) => Math.hypot(other.x - m.contact.x, other.y - m.contact.y) < 0.75)) continue;
                        if (mesh && !hasSolidSurfaceBridge(mesh, c, m.contact)) continue;
                        claimedMicros.add(m.id);
                        emitPos = { x: m.contact.x, y: m.contact.y, z: m.contact.z };
                        snappedMicroIslandId = m.id;
                        break;
                    }
                }
                if (!snappedMicroIslandId && isWallBackedPoint(emitPos)) continue;
                emitted.push(emitPos);
                out.push({
                    id: idPrefix
                        ? `${idPrefix}-${region.id}-${emitPos.x.toFixed(2)}-${emitPos.y.toFixed(2)}`
                        : `gap-${region.id}-${emitPos.x.toFixed(2)}-${emitPos.y.toFixed(2)}`,
                    tipPos: { x: emitPos.x, y: emitPos.y, z: emitPos.z },
                    tipNormal: region.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                    modelId: '',
                    source: candidateSource,
                    islandAreaMm2: settings.areaPerSupportMm2,
                    zHeight: emitPos.z,
                    priority: 0,
                    gridPoint: true,
                    interior: region.interior,
                    ...(snappedMicroIslandId ? { snappedMicroIslandId } : {}),
                });
            }
        }

        // Coverage is a disc radius; it does not say how far a footprint cell
        // is from the nearest holding tip. A covered region with a long free
        // span is still a cantilever, so add one contact at its worst cell even
        // when the coverage target is met.
        let spanCell: { cell: { x: number; y: number; z: number }; spanMm: number } | null;
        const hasCachedSpan = options.spanCache?.has(region) ?? false;
        const cachedSpan = hasCachedSpan ? options.spanCache!.get(region) ?? null : null;
        if (hasCachedSpan && (!cachedSpan || cachedSpan.spanMm < HIGH_LEVERAGE_SPAN_MM)) {
            spanCell = null;
        } else if (hasCachedSpan && cachedSpan && cachedSpan.tipCount === tips.length) {
            spanCell = { cell: cachedSpan.cell, spanMm: cachedSpan.spanMm };
        } else if (nativeLongestSpan !== undefined) {
            spanCell = nativeLongestSpan;
            options.spanCache?.set(region, spanCell
                ? { tipCount: tips.length, cell: spanCell.cell, spanMm: spanCell.spanMm }
                : null);
        } else {
            const spanIndex = sharedSpanIndex ?? cachedHoldingTipIndex(regionTips);
            spanCell = longestFreeSpanCell(region, spanIndex, region.baseZ, mesh);
            options.spanCache?.set(region, spanCell
                ? { tipCount: tips.length, cell: spanCell.cell, spanMm: spanCell.spanMm }
                : null);
        }
        if (spanCell && spanCell.spanMm >= HIGH_LEVERAGE_SPAN_MM) {
            const cell = spanCell.cell;
            const near = emitted.some((other) => Math.hypot(other.x - cell.x, other.y - cell.y) < 0.75);
            if (!near && !isWallBackedPoint(cell)) {
                emitted.push(cell);
                out.push({
                    id: idPrefix
                        ? `${idPrefix}-span-${region.id}-${cell.x.toFixed(2)}-${cell.y.toFixed(2)}`
                        : `span-${region.id}-${cell.x.toFixed(2)}-${cell.y.toFixed(2)}`,
                    tipPos: cell,
                    tipNormal: region.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                    modelId: '',
                    source: candidateSource,
                    islandAreaMm2: settings.areaPerSupportMm2,
                    zHeight: cell.z,
                    priority: 0,
                    gridPoint: true,
                    interior: region.interior,
                });
            }
        }

        // Perimeter-first fill. A cluster centroid covers the middle of a bare
        // patch but leaves a long foot's sole and its toe/heel corners exposed —
        // exactly where a flat overhang tears first. Walk the region's own
        // triangle-accurate loops at disc spacing and add a contact at every
        // uncovered point, corners included because the arc walk visits them.
        const loops = region.perimeterLoops;
        const spacingMm = Math.max(1.2, radius * 1.1);
        const regionAngle = region.overhangAngleDeg ?? 0;
        const addPoint = (point: { x: number; y: number; z: number }, suffix: string): void => {
            emitted.push(point);
            out.push({
                id: idPrefix
                    ? `${idPrefix}-${suffix}-${region.id}-${point.x.toFixed(2)}-${point.y.toFixed(2)}`
                    : `${suffix}-${region.id}-${point.x.toFixed(2)}-${point.y.toFixed(2)}`,
                tipPos: { x: point.x, y: point.y, z: point.z },
                tipNormal: region.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                modelId: '',
                source: candidateSource,
                islandAreaMm2: settings.areaPerSupportMm2,
                zHeight: point.z,
                priority: 0,
                gridPoint: true,
                interior: region.interior,
            });
        };
        let added = 0;
        const needPerim = coverage < coverageTarget || coverageTarget <= 0 || out.length - outStart < minCandidatesPerRegion;
        if (needPerim && loops && loops.length > 0) {
            for (const loop of loops) {
                if (added >= MAX_PERIMETER_CANDIDATES_PER_REGION) break;
                for (const point of sampleLoopByArc(loop, spacingMm)) {
                    if (added >= MAX_PERIMETER_CANDIDATES_PER_REGION) break;
                    const recipeCountMet = out.length - outStart >= minCandidatesPerRegion;
                    if (recipeCountMet && isPlanPointCovered(point, regionTips, radius, regionAngle, mesh, sharedPlanTipIndex ?? undefined)) continue;
                    if (emitted.some((other) => Math.hypot(other.x - point.x, other.y - point.y) < spacingMm * 0.5)) continue;
                    if (isWallBackedPoint(point)) continue;
                    addPoint(point, 'perim');
                    added++;
                }
            }
        }

        // Recipe floor: a start needs N contacts even when the coverage disc
        // already reaches 99% (one wide disc is still a single point of peel
        // failure). Add spread-out footprint cells until the count is met.
        if (out.length - outStart < minCandidatesPerRegion) {
            const voxels = region.contactVoxels;
            const stride = Math.max(1, Math.floor(voxels.count / 48));
            for (let i = 0; i < voxels.count && out.length - outStart < minCandidatesPerRegion; i += stride) {
                const x = footprintX(voxels, i);
                const y = footprintY(voxels, i);
                const z = footprintZ(voxels, i) ?? region.baseZ;
                if (emitted.some((other) => Math.hypot(other.x - x, other.y - y) < Math.max(0.9, spacingMm * 0.5))) continue;
                addPoint({ x, y, z }, 'recipe');
            }
        }
        if (out.length > outStart) options.onRegionEmitted?.(region);
    }
    return out;
}
