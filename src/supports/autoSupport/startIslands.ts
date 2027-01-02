import * as THREE from 'three';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import { footprintBounds, footprintX, footprintY, footprintZ } from '../../volumeAnalysis/Islands/voxelFootprint';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { computeThinWallMaxSafePenetrationMm } from '../PlacementLogic/PlacementNormalSynthesis';
import { CONTACT_WIDTH_PROBE_MM, FLAT_OVERHANG_BRIDGE_RADIUS_MM } from './constants';
import { computeRegionCoverage, hasSolidSurfaceBridge } from './coverage';

/**
 * First-cross-section ("island start") support recipe.
 *
 * Why this exists. Placement is overhang/area-driven: a candidate must clear
 * the perimeter/infill area floors or the 1.5 mm² gap-cluster floor, and the
 * generic dedupe drops anything within 3 mm in 3D of an existing contact. A
 * start is the opposite shape: it is the first cross-section of a detached
 * island, it has nothing below it, and its peel-initiation patch is often a
 * sub-5% corner that the overhang coverage target (95%) is designed to leave
 * alone. A start with too few contacts prints as a pancake: the first layers
 * peel off the plate before the island's own cross-section can carry anything.
 *
 * The recipe is deliberately separate from the overhang constants: one start
 * contact may be enough for a 0.3 mm² speck, but a 20 mm² flat start needs a
 * three-point base, and its coverage must be effectively complete, not 95%.
 */
export const START_SUPPORT_CONSTANTS = {
    /** A footprint at or below this is a speck: one contact carries it. */
    tinyMaxAreaMm2: 0.5,
    /** A footprint at or below this is small: two contacts form a base. */
    smallMaxAreaMm2: 3,
    tinyMinContacts: 1,
    smallMinContacts: 2,
    /** Anything larger needs a three-point base; a single trunk is a pancake. */
    largeMinContacts: 3,
    /** Starts are peel-initiation surfaces; the overhang 95% target is not enough. */
    coverageTarget: 0.99,
    /**
     * Contacts on the same cross-section only. 0.75 mm covers one layer plus
     * the surface-snap error seen on real LYS/refined meshes: the scan contact
     * sits at the voxel birth layer, the support cone lands on the rendered
     * face ~0.4 mm above it. 0.25 rejected that valid contact, so the closure
     * added it again every pass and never counted it.
     */
    sameLayerBandMm: 0.75,
    /** Coverage discs: small footprint, dense patch; large footprint, wider base. */
    tinyRadiusMm: 1.2,
    smallRadiusMm: 1.8,
    largeRadiusMm: 2.5,
    /** Passes the start filler may run before it gives up. */
    maxPasses: 3,
} as const;

export interface StartRecipe {
    minContacts: number;
    coverageRadiusMm: number;
    coverageTarget: number;
}

/** The typed "this is an island start" marker decision. */
export function isStartIsland(island: DetectedIsland): boolean {
    if (island.startIsland !== undefined) return island.startIsland;
    // `isDetached` is the voxel scan's own "0-bridge to layer L-1 or L=0"
    // answer, and `contactVoxels`/`contact` are the BIRTH footprint, so the
    // detached island is the lowest connected cross-section by construction.
    return island.source === 'voxel' && island.isDetached === true;
}

/** Stamp every island so placement, reporting and tests share one definition. */
export function markStartIslands(islands: DetectedIsland[]): DetectedIsland[] {
    return islands.map((island) =>
        island.startIsland === undefined
            ? { ...island, startIsland: isStartIsland(island) }
            : island);
}

export function startRecipeForArea(areaMm2: number): StartRecipe {
    const c = START_SUPPORT_CONSTANTS;
    if (areaMm2 <= c.tinyMaxAreaMm2) {
        return { minContacts: c.tinyMinContacts, coverageRadiusMm: c.tinyRadiusMm, coverageTarget: c.coverageTarget };
    }
    if (areaMm2 <= c.smallMaxAreaMm2) {
        return { minContacts: c.smallMinContacts, coverageRadiusMm: c.smallRadiusMm, coverageTarget: c.coverageTarget };
    }
    return { minContacts: c.largeMinContacts, coverageRadiusMm: c.largeRadiusMm, coverageTarget: c.coverageTarget };
}

/** Tips that belong to the same cross-section as the start (same Z band). */
export function sameLayerStartTips<T extends { x: number; y: number; z: number }>(
    tips: readonly T[],
    baseZ: number,
    bandMm: number = START_SUPPORT_CONSTANTS.sameLayerBandMm,
): T[] {
    return tips.filter((tip) => Math.abs(tip.z - baseZ) <= bandMm);
}

/** Footprint area of a start, with a sensible fallback for point-only islands. */
export function startFootprintAreaMm2(island: DetectedIsland): number {
    if (island.areaMm2 && island.areaMm2 > 0) return island.areaMm2;
    const voxels = island.contactVoxels;
    if (voxels && voxels.count > 0) return voxels.count * 0.25 * 0.25;
    return 0.01;
}



/** Contacts that can actually touch this footprint (bbox + nearest voxel XY check). */
export function countIslandContacts(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
    mesh?: THREE.Mesh,
): number {
    const voxels = island.contactVoxels;
    const bounds = voxels ? footprintBounds(voxels) : null;
    const capMm = Math.min(radiusMm, 0.75);
    const capSq = capMm * capMm;
    const isSmallOrDiscretePoint = !bounds && (island.source === 'minima' || (island.areaMm2 ?? 0) <= 2.0);
    const isLowPromNonStartMinima = !island.startIsland && island.source === 'minima' && (island.prominenceMm ?? 1) < 0.16;
    const tinyXyLimit = isLowPromNonStartMinima ? radiusMm : START_SUPPORT_CONSTANTS.tinyRadiusMm;
    let minVoxelZ = Infinity;
    let maxVoxelZ = -Infinity;
    if (voxels && voxels.count > 0) {
        for (let i = 0; i < voxels.count; i++) {
            const vz = footprintZ(voxels, i) ?? island.baseZ;
            if (vz < minVoxelZ) minVoxelZ = vz;
            if (vz > maxVoxelZ) maxVoxelZ = vz;
        }
    }
    if (minVoxelZ === Infinity) {
        minVoxelZ = Math.min(island.baseZ, island.contact.z);
    }
    if (maxVoxelZ === -Infinity) {
        maxVoxelZ = island.maxZ ?? Math.max(island.baseZ, island.contact.z);
    }
    let contacts = 0;
    for (const tip of tips) {
        if (tip.z > maxVoxelZ + 0.30 || tip.z < minVoxelZ - 0.50) {
            continue;
        }
        if (bounds && voxels && voxels.count > 0) {
            if (tip.x < bounds.minX - radiusMm || tip.x > bounds.maxX + radiusMm
                || tip.y < bounds.minY - radiusMm || tip.y > bounds.maxY + radiusMm) {
                continue;
            }
            let hitsVoxel = false;
            for (let i = 0; i < voxels.count; i++) {
                const dx = tip.x - footprintX(voxels, i);
                const dy = tip.y - footprintY(voxels, i);
                if (dx * dx + dy * dy <= capSq) {
                    const vz = footprintZ(voxels, i) ?? island.baseZ;
                    if (tip.z - vz <= 0.30 && vz - tip.z <= 0.60) {
                        hitsVoxel = true;
                        break;
                    }
                }
            }
            if (hitsVoxel) contacts += 1;
        } else {
            const xyDist = Math.hypot(tip.x - island.contact.x, tip.y - island.contact.y);
            if (isSmallOrDiscretePoint) {
                if (xyDist <= tinyXyLimit && tip.z <= island.contact.z + 0.25) {
                    if (mesh && xyDist > 0.25 && !hasSolidSurfaceBridge(mesh, tip, island.contact)) {
                        continue;
                    }
                    contacts += 1;
                }
            } else if (xyDist <= radiusMm * 1.5) {
                contacts += 1;
            }
        }
    }
    return contacts;
}

export interface StartContactWidthPolicy {
    minContacts: number;
    spreadOffsetMm: number;
    majorAxis: { x: number; y: number } | null;
    origin?: { x: number; y: number };
    minClearanceMm?: number;
    maxHalfSpanMm?: number;
    minorWidthMm?: number;
}

const _startRaycaster = new THREE.Raycaster();
const _startRayOrigin = new THREE.Vector3();
const _startRayDir = new THREE.Vector3(0, 0, 1);
const _startNormalMat = new THREE.Matrix3();

/**
 * True when a tip within the same-layer band actually lands on the birth
 * face of the mesh at its XY rather than floating above it or touching a
 * later shelf. The ray's first surface hit from below must match the tip Z;
 * this keeps a +0.4 mm surface snap valid without letting a later-layer
 * contact claim the earlier birth slice retroactively.
 */
function tipLandsOnStartBirthSurface(
    island: DetectedIsland,
    tip: { x: number; y: number; z: number },
    mesh: THREE.Mesh | undefined,
): boolean {
    if (!mesh) return false;
    if (Math.abs(tip.z - island.baseZ) > START_SUPPORT_CONSTANTS.sameLayerBandMm) return false;
    _startRayOrigin.set(tip.x, tip.y, Math.min(island.baseZ, tip.z) - 0.5);
    _startRaycaster.set(_startRayOrigin, _startRayDir);
    _startRaycaster.near = 0;
    _startRaycaster.far = 1.75;
    const hits = _startRaycaster.intersectObject(mesh, false);
    for (const hit of hits) {
        if (hit.point.z < island.baseZ - 0.5) continue;
        if (hit.point.z > island.baseZ + START_SUPPORT_CONSTANTS.sameLayerBandMm) break;
        return Math.abs(hit.point.z - tip.z) <= 0.08;
    }
    return false;
}

type BirthSurfaceLandingCache = Map<object, boolean>;

const startBirthLandingCache = new WeakMap<DetectedIsland, WeakMap<THREE.Mesh, Map<string, boolean>>>();

function tipLandsOnStartBirthSurfaceCached(
    island: DetectedIsland,
    tip: { x: number; y: number; z: number },
    mesh: THREE.Mesh,
): boolean {
    if (Math.abs(tip.z - island.baseZ) > START_SUPPORT_CONSTANTS.sameLayerBandMm) return false;
    let byMesh = startBirthLandingCache.get(island);
    if (!byMesh) {
        byMesh = new WeakMap();
        startBirthLandingCache.set(island, byMesh);
    }
    let map = byMesh.get(mesh);
    if (!map) {
        map = new Map();
        byMesh.set(mesh, map);
    }
    const key = `${tip.x}|${tip.y}|${tip.z}`;
    const cached = map.get(key);
    if (cached !== undefined) return cached;
    const landed = tipLandsOnStartBirthSurface(island, tip, mesh);
    map.set(key, landed);
    return landed;
}

function tipLandsWithCache(
    island: DetectedIsland,
    tip: { x: number; y: number; z: number },
    mesh: THREE.Mesh | undefined,
    cache?: BirthSurfaceLandingCache,
): boolean {
    if (!mesh) return false;
    if (cache) {
        const cached = cache.get(tip);
        if (cached !== undefined) return cached;
    }
    const landed = tipLandsOnStartBirthSurfaceCached(island, tip, mesh);
    cache?.set(tip, landed);
    return landed;
}

/** Project verified same-slice snaps onto the birth Z for counting/coverage. */
export function normalizeStartAssessmentTips(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    mesh?: THREE.Mesh,
    landingCache?: BirthSurfaceLandingCache,
): Array<{ x: number; y: number; z: number }> {
    return tips.map((tip) =>
        tip.z !== island.baseZ && tipLandsWithCache(island, tip, mesh, landingCache)
            ? { ...tip, z: island.baseZ }
            : tip);
}

function measureConnectedVoxelChord(
    voxels: NonNullable<DetectedIsland['contactVoxels']>,
    originX: number,
    originY: number,
    axisX: number,
    axisY: number,
): number {
    const orthoX = -axisY;
    const orthoY = axisX;
    const coords: number[] = [];
    for (let i = 0; i < voxels.count; i++) {
        const dx = footprintX(voxels, i) - originX;
        const dy = footprintY(voxels, i) - originY;
        const perp = Math.abs(dx * orthoX + dy * orthoY);
        if (perp <= 0.30) {
            coords.push(dx * axisX + dy * axisY);
        }
    }
    if (coords.length === 0) return 0;
    coords.sort((a, b) => a - b);
    // Find connected component around s = 0 (no gap > 0.38 mm across 0.25 mm grid).
    let zeroIdx = 0;
    let bestZeroDist = Infinity;
    for (let i = 0; i < coords.length; i++) {
        const d = Math.abs(coords[i]);
        if (d < bestZeroDist) {
            bestZeroDist = d;
            zeroIdx = i;
        }
    }
    if (bestZeroDist > 0.38) return 0;
    let lo = zeroIdx;
    while (lo > 0 && coords[lo] - coords[lo - 1] <= 0.38) lo -= 1;
    let hi = zeroIdx;
    while (hi + 1 < coords.length && coords[hi + 1] - coords[hi] <= 0.38) hi += 1;
    return Math.max(0.25, coords[hi] - coords[lo]);
}

function measureSurfaceTangentSdfChord(
    mesh: THREE.Mesh,
    sdf: ReturnType<typeof getOrCreateSDFCache>,
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
    dirX: number,
    dirY: number,
    dirZ: number,
    probeMm: number,
    tipDiameterMm: number,
): number {
    const safeMax = computeThinWallMaxSafePenetrationMm(
        mesh,
        { x: px, y: py, z: pz },
        { x: nx, y: ny, z: nz },
    );
    const rawDepths = [0.05, Math.min(0.28, 0.9 * tipDiameterMm)];
    const depths = safeMax !== undefined
        ? rawDepths.map((dIn) => Math.min(dIn, Math.max(0.02, safeMax)))
        : rawDepths;
    const stepMm = 0.15;
    let bestSpan = 0;
    for (const deltaIn of depths) {
        const bx = px - deltaIn * nx;
        const by = py - deltaIn * ny;
        const bz = pz - deltaIn * nz;
        const d0 = sdf.exactSignedDistanceAt(bx, by, bz);
        if (!Number.isFinite(d0) || d0 > 0.01) continue;
        let span = 0;
        for (const sign of [1, -1]) {
            let exit = probeMm;
            let prevS = 0;
            let prevD = d0;
            for (let s = stepMm; s <= probeMm + 1e-6; s += stepMm) {
                const d = sdf.exactSignedDistanceAt(
                    bx + sign * s * dirX,
                    by + sign * s * dirY,
                    bz + sign * s * dirZ,
                );
                if (Number.isFinite(d) && d > 0) {
                    exit = d > prevD + 1e-9
                        ? Math.max(0, prevS + ((0 - prevD) / (d - prevD)) * stepMm)
                        : Math.max(0, prevS);
                    break;
                }
                prevS = s;
                if (Number.isFinite(d)) prevD = d;
            }
            span += exit;
        }
        if (span > bestSpan) bestSpan = span;
    }
    return bestSpan;
}

/** Principal XY axis of a start footprint via 2D covariance, normalized with deterministic sign. */
export function computeFootprintMajorAxis(island: DetectedIsland): { x: number; y: number } {
    const voxels = island.contactVoxels;
    if (!voxels || voxels.count < 2) return { x: 1, y: 0 };

    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < voxels.count; i++) {
        sumX += footprintX(voxels, i);
        sumY += footprintY(voxels, i);
    }
    const cx = sumX / voxels.count;
    const cy = sumY / voxels.count;

    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let i = 0; i < voxels.count; i++) {
        const dx = footprintX(voxels, i) - cx;
        const dy = footprintY(voxels, i) - cy;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
    }
    if (sxx + syy < 1e-12) return { x: 1, y: 0 };

    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ax = Math.cos(theta);
    let ay = Math.sin(theta);
    if (Math.abs(ax) < 1e-12) ax = 0;
    if (Math.abs(ay) < 1e-12) ay = 0;
    if (ax < 0 || (ax === 0 && ay < 0)) {
        ax = -ax;
        ay = -ay;
    }
    return { x: ax, y: ay };
}

const startContactWidthPolicyCache = new WeakMap<
    DetectedIsland,
    Array<{ mesh: THREE.Mesh | undefined; tipDiameterMm: number; policy: StartContactWidthPolicy }>
>();

/**
 * Physically-based 3D PCA + tangent-plane SDF cross-section policy for small starts (`minContacts === 2`).
 * Trusts unsaturated BVH SDF width on diagonal thin fins, prevents C-ring/rim width bloat,
 * and guarantees tip spacing >= max(0.28, 1.25 * D_tip) / cosProj against self-collision.
 */
export function resolveStartContactWidthPolicy(
    island: DetectedIsland,
    tipDiameterMm: number,
    mesh?: THREE.Mesh,
): StartContactWidthPolicy {
    const cached = startContactWidthPolicyCache.get(island);
    if (cached) {
        for (const entry of cached) {
            if (entry.mesh === mesh && entry.tipDiameterMm === tipDiameterMm) return entry.policy;
        }
    }
    const policy = resolveStartContactWidthPolicyUncached(island, tipDiameterMm, mesh);
    if (cached) cached.push({ mesh, tipDiameterMm, policy });
    else startContactWidthPolicyCache.set(island, [{ mesh, tipDiameterMm, policy }]);
    return policy;
}

function resolveStartContactWidthPolicyUncached(
    island: DetectedIsland,
    tipDiameterMm: number,
    mesh?: THREE.Mesh,
): StartContactWidthPolicy {
    const areaMm2 = startFootprintAreaMm2(island);
    const recipe = startRecipeForArea(areaMm2);
    if (recipe.minContacts !== 2) {
        return { minContacts: recipe.minContacts, spreadOffsetMm: 0, majorAxis: null };
    }

    const voxels = island.contactVoxels;
    const uMaj = computeFootprintMajorAxis(island);
    const uMin = { x: -uMaj.y, y: uMaj.x };

    let probeOrigin = { x: island.contact.x, y: island.contact.y };
    let deltaMaj = 0;
    let deltaMin = 0;
    let wVoxChord = 0;

    if (voxels && voxels.count > 0) {
        let sumX = 0;
        let sumY = 0;
        for (let i = 0; i < voxels.count; i++) {
            sumX += footprintX(voxels, i);
            sumY += footprintY(voxels, i);
        }
        const cx = sumX / voxels.count;
        const cy = sumY / voxels.count;

        let minMaj = Infinity;
        let maxMaj = -Infinity;
        let minMin = Infinity;
        let maxMin = -Infinity;
        let nearestDistSq = Infinity;
        let medoidX = cx;
        let medoidY = cy;
        for (let i = 0; i < voxels.count; i++) {
            const vx = footprintX(voxels, i);
            const vy = footprintY(voxels, i);
            const projMaj = vx * uMaj.x + vy * uMaj.y;
            const projMin = vx * uMin.x + vy * uMin.y;
            if (projMaj < minMaj) minMaj = projMaj;
            if (projMaj > maxMaj) maxMaj = projMaj;
            if (projMin < minMin) minMin = projMin;
            if (projMin > maxMin) maxMin = projMin;
            const d2 = (vx - cx) * (vx - cx) + (vy - cy) * (vy - cy);
            if (d2 < nearestDistSq) {
                nearestDistSq = d2;
                medoidX = vx;
                medoidY = vy;
            }
        }
        deltaMaj = Math.max(0, maxMaj - minMaj);
        deltaMin = Math.max(0, maxMin - minMin);
        probeOrigin = nearestDistSq <= 0.30 * 0.30
            ? { x: cx, y: cy }
            : { x: medoidX, y: medoidY };
        wVoxChord = measureConnectedVoxelChord(voxels, probeOrigin.x, probeOrigin.y, uMin.x, uMin.y);
    }

    const geometry = mesh?.geometry as (THREE.BufferGeometry & { boundsTree?: unknown }) | undefined;
    const hasBvh = Boolean(mesh && geometry?.boundsTree);

    let px = probeOrigin.x;
    let py = probeOrigin.y;
    let pz = island.baseZ;
    let ncx = island.surfaceNormal?.x ?? 0;
    let ncy = island.surfaceNormal?.y ?? 0;
    let ncz = island.surfaceNormal?.z ?? -1;
    const ncLen = Math.hypot(ncx, ncy, ncz) || 1;
    ncx /= ncLen;
    ncy /= ncLen;
    ncz /= ncLen;

    let wSdfMin = 0;
    let lSdfMaj = 0;
    const rProbe = Math.max(CONTACT_WIDTH_PROBE_MM, 1.5, 3 * tipDiameterMm);

    if (mesh && hasBvh) {
        const rayAt = (rx: number, ry: number): THREE.Intersection | undefined => {
            _startRayOrigin.set(rx, ry, island.baseZ - 0.5);
            _startRaycaster.set(_startRayOrigin, _startRayDir);
            return _startRaycaster.intersectObject(mesh, false).find(
                (h) => h.point.z >= island.baseZ - 0.5 && h.point.z <= island.baseZ + START_SUPPORT_CONSTANTS.sameLayerBandMm,
            );
        };

        let hit = rayAt(probeOrigin.x, probeOrigin.y);
        if (!hit) {
            hit = rayAt(island.contact.x, island.contact.y);
        }
        if (!hit && voxels && voxels.count > 0) {
            const ordered: Array<{ idx: number; d2: number }> = [];
            for (let i = 0; i < voxels.count; i++) {
                const vx = footprintX(voxels, i);
                const vy = footprintY(voxels, i);
                const d2 = (vx - probeOrigin.x) * (vx - probeOrigin.x) + (vy - probeOrigin.y) * (vy - probeOrigin.y);
                ordered.push({ idx: i, d2 });
            }
            ordered.sort((a, b) => a.d2 - b.d2);
            for (const item of ordered) {
                hit = rayAt(footprintX(voxels, item.idx), footprintY(voxels, item.idx));
                if (hit) break;
            }
        }
        if (hit) {
            px = hit.point.x;
            py = hit.point.y;
            pz = hit.point.z;
            if (hit.face) {
                _startNormalMat.getNormalMatrix(mesh.matrixWorld);
                const wn = hit.face.normal.clone().applyMatrix3(_startNormalMat).normalize();
                if (Number.isFinite(wn.x) && Number.isFinite(wn.y) && Number.isFinite(wn.z)) {
                    ncx = wn.x;
                    ncy = wn.y;
                    ncz = wn.z;
                }
            }
        }

        const projectTangent = (ax: number, ay: number): { x: number; y: number; z: number } => {
            const dot = ax * ncx + ay * ncy;
            let tx = ax - dot * ncx;
            let ty = ay - dot * ncy;
            let tz = -dot * ncz;
            const tLen = Math.hypot(tx, ty, tz);
            if (tLen < 1e-6) {
                return { x: ax, y: ay, z: 0 };
            }
            tx /= tLen;
            ty /= tLen;
            tz /= tLen;
            return { x: tx, y: ty, z: tz };
        };

        const eMin = projectTangent(uMin.x, uMin.y);
        const eMaj = projectTangent(uMaj.x, uMaj.y);
        const sdf = getOrCreateSDFCache(mesh);
        sdf.refreshMatrix();

        wSdfMin = measureSurfaceTangentSdfChord(
            mesh, sdf, px, py, pz, ncx, ncy, ncz, eMin.x, eMin.y, eMin.z, rProbe, tipDiameterMm,
        );
        lSdfMaj = measureSurfaceTangentSdfChord(
            mesh, sdf, px, py, pz, ncx, ncy, ncz, eMaj.x, eMaj.y, eMaj.z, rProbe, tipDiameterMm,
        );
    }

    const wMin = (hasBvh && wSdfMin > 0 && wSdfMin < 2 * rProbe - 1e-3)
        ? wSdfMin
        : (hasBvh && wSdfMin > 0
            ? Math.max(wSdfMin, Math.max(0, wVoxChord - 0.25))
            : (wVoxChord > 0 ? wVoxChord : deltaMin));
    const lMaj = hasBvh ? Math.max(lSdfMaj, deltaMaj) : deltaMaj;

    const singleMaxMajMm = 2 * (FLAT_OVERHANG_BRIDGE_RADIUS_MM - tipDiameterMm);
    if ((wMin > 0 && wMin < 2.4 * tipDiameterMm && lMaj <= singleMaxMajMm)
        || (lMaj > 0 && lMaj < 2.4 * tipDiameterMm)) {
        return {
            minContacts: 1,
            spreadOffsetMm: 0,
            majorAxis: null,
            origin: probeOrigin,
            minorWidthMm: wMin,
        };
    }

    const nDotMaj = ncx * uMaj.x + ncy * uMaj.y;
    const cosProj = Math.max(0.5, Math.sqrt(Math.max(0, 1 - nDotMaj * nDotMaj)));
    const dClear = Math.max(0.28, 1.25 * tipDiameterMm) / cosProj;
    const spanMaj = Math.max(lMaj, deltaMaj, dClear);
    const halfSpan = Math.max(0.5 * dClear, 0.5 * spanMaj - Math.max(0.20, 0.55 * tipDiameterMm));
    const spreadOffsetMm = Math.min(halfSpan, Math.max(Math.min(0.5 * dClear, halfSpan), 0.28 * spanMaj));

    return {
        minContacts: 2,
        spreadOffsetMm,
        majorAxis: uMaj,
        origin: probeOrigin,
        minClearanceMm: dClear,
        maxHalfSpanMm: halfSpan,
        minorWidthMm: wMin,
    };
}

export interface StartSupportStatus {
    areaMm2: number;
    contacts: number;
    coverage: number;
    uncoveredAreaMm2: number;
    minContacts: number;
    pancakeRisk: boolean;
}

type StartTipPos = { x: number; y: number; z: number };

interface StartTipView {
    tipCount: number;
    mesh: THREE.Mesh | undefined;
    contacts: number;
    coverageQuery: { tips: Array<StartTipPos>; radiusMm: number; zOffsetMm: number };
    landingCache: BirthSurfaceLandingCache;
    directNormalized?: Array<StartTipPos>;
}

const startTipViewCache = new WeakMap<ReadonlyArray<StartTipPos>, Map<DetectedIsland, StartTipView>>();

function buildStartAssessmentCoverageQuery(
    island: DetectedIsland,
    layerTips: Array<StartTipPos>,
    mesh: THREE.Mesh | undefined,
    landingCache: BirthSurfaceLandingCache,
): { tips: Array<StartTipPos>; radiusMm: number; zOffsetMm: number } {
    const recipe = startRecipeForArea(startFootprintAreaMm2(island));
    let snappedTip: StartTipPos | undefined;
    for (const tip of layerTips) {
        if (tip.z !== island.baseZ && tipLandsWithCache(island, tip, mesh, landingCache)) {
            snappedTip = tip;
            break;
        }
    }
    return {
        tips: layerTips,
        radiusMm: recipe.coverageRadiusMm,
        zOffsetMm: snappedTip ? snappedTip.z - island.baseZ : 0,
    };
}

function getStartTipView(
    island: DetectedIsland,
    tips: ReadonlyArray<StartTipPos>,
    mesh: THREE.Mesh | undefined,
): StartTipView {
    let byIsland = startTipViewCache.get(tips);
    const cached = byIsland?.get(island);
    if (cached && cached.mesh === mesh && cached.tipCount <= tips.length) {
        if (cached.tipCount === tips.length) return cached;
        // Closure grows the same tips array by push. A new same-layer tip too
        // far from the footprint to reach its coverage/contact discs cannot
        // change this view; skip rebuilding the per-tip landing and query.
        const bounds = island.contactVoxels ? footprintBounds(island.contactVoxels) : null;
        const farMarginMm = 12;
        let affected = false;
        for (let i = cached.tipCount; i < tips.length; i++) {
            const tip = tips[i];
            if (Math.abs(tip.z - island.baseZ) > START_SUPPORT_CONSTANTS.sameLayerBandMm) continue;
            // buildStartAssessmentCoverageQuery picks the first non-base-layer
            // tip that lands; without one cached yet, any same-layer tip can
            // change the query's zOffset.
            if (cached.coverageQuery.zOffsetMm === 0 && tip.z !== island.baseZ) {
                affected = true;
                break;
            }
            if (bounds) {
                if (tip.x >= bounds.minX - farMarginMm && tip.x <= bounds.maxX + farMarginMm
                    && tip.y >= bounds.minY - farMarginMm && tip.y <= bounds.maxY + farMarginMm) {
                    affected = true;
                    break;
                }
            } else if (Math.hypot(tip.x - island.contact.x, tip.y - island.contact.y) <= farMarginMm) {
                affected = true;
                break;
            }
        }
        if (!affected) {
            cached.tipCount = tips.length;
            return cached;
        }
    }
    const sameLayerRaw = sameLayerStartTips(tips, island.baseZ);
    const landingCache: BirthSurfaceLandingCache = new Map();
    const normalized = normalizeStartAssessmentTips(island, sameLayerRaw, mesh, landingCache);
    const recipe = startRecipeForArea(startFootprintAreaMm2(island));
    const contacts = countIslandContacts(island, normalized, recipe.coverageRadiusMm, mesh);
    const view: StartTipView = {
        tipCount: tips.length,
        mesh,
        contacts,
        coverageQuery: buildStartAssessmentCoverageQuery(island, sameLayerRaw, mesh, landingCache),
        landingCache,
    };
    if (!byIsland) {
        byIsland = new Map();
        startTipViewCache.set(tips, byIsland);
    }
    byIsland.set(island, view);
    return view;
}

/**
 * Exact coverage request `assessStartSupport` will make for one start.
 * Prefetchers must use this helper (including the snapped-birth-surface
 * z-offset) or the cached coverage result will miss on every snapped start.
 */
export function startAssessmentCoverageQuery(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    mesh?: unknown,
    sameLayerRaw?: Array<{ x: number; y: number; z: number }>,
    landingCache?: BirthSurfaceLandingCache,
): { tips: Array<{ x: number; y: number; z: number }>; radiusMm: number; zOffsetMm: number } {
    const typedMesh = mesh as THREE.Mesh | undefined;
    if (sameLayerRaw === undefined && landingCache === undefined) {
        return getStartTipView(island, tips as ReadonlyArray<StartTipPos>, typedMesh).coverageQuery;
    }
    const layerTips = sameLayerRaw ?? sameLayerStartTips(tips, island.baseZ);
    return buildStartAssessmentCoverageQuery(
        island,
        layerTips,
        typedMesh,
        landingCache ?? new Map(),
    );
}

/** Normalized tips `isDiscreteIslandHit` checks directly for one start, cached on the start view. */
export function startDirectAssessmentTips(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    mesh?: unknown,
): Array<{ x: number; y: number; z: number }> {
    const typedMesh = mesh as THREE.Mesh | undefined;
    const view = getStartTipView(island, tips as ReadonlyArray<StartTipPos>, typedMesh);
    if (!view.directNormalized) {
        view.directNormalized = normalizeStartAssessmentTips(island, tips, typedMesh, view.landingCache);
    }
    return view.directNormalized;
}

/** Recipe compliance for one start at the current draft. */
export function assessStartSupport(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    mesh?: unknown,
    options?: { tipDiameterMm?: number },
): StartSupportStatus {
    const areaMm2 = startFootprintAreaMm2(island);
    const recipe = startRecipeForArea(areaMm2);
    const typedMesh = mesh as THREE.Mesh | undefined;
    const view = getStartTipView(island, tips as ReadonlyArray<StartTipPos>, typedMesh);
    const minContacts = options?.tipDiameterMm !== undefined
        ? resolveStartContactWidthPolicy(island, options.tipDiameterMm, typedMesh).minContacts
        : recipe.minContacts;
    const voxels = island.contactVoxels;
    const coverageQuery = view.coverageQuery;
    const coverage = voxels && voxels.count > 0
        ? computeRegionCoverage(
            island,
            coverageQuery.tips,
            coverageQuery.radiusMm,
            typedMesh,
            coverageQuery.zOffsetMm !== 0 ? { voxelZOffsetMm: coverageQuery.zOffsetMm } : undefined,
        )
        : view.contacts > 0 ? 1 : 0;
    return {
        areaMm2,
        contacts: view.contacts,
        coverage,
        uncoveredAreaMm2: areaMm2 * Math.max(0, 1 - coverage),
        minContacts,
        pancakeRisk: view.contacts < minContacts || coverage < recipe.coverageTarget,
    };
}
