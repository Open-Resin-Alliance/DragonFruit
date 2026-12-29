import * as THREE from 'three';
import { CONTAINED, INTERSECTED, NOT_INTERSECTED, type MeshBVH } from 'three-mesh-bvh';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { CandidatePoint } from './types';
import {
    isPolicyProtectedIsland,
    resolveIslandPlacementPolicy,
    type AutoSupportSettings,
    type ResolvedIslandPlacementPolicy,
} from './settings';
import { SMALL_ISLAND_TIP_AREA_MM2, SUPPORT_RESTSTACK_DELTA_MM, influenceRadiusMm, ISLAND_SUB_HEAD_MM, ISLAND_TWO_POINT_MIN_MM, ISLAND_TWO_POINT_MAX_MM, ISLAND_TWO_POINT_MAX_WIDTH_MM } from './constants';
import { footprintX, footprintY, footprintZ } from '../../volumeAnalysis/Islands/voxelFootprint';
import { activeSizingBandForCandidate, sizingCategoryForCandidate, smallIslandTipDiameterMm } from './parameterSizing';
import { TIP_COVERAGE_RADIUS_MM, coverageRadiusForRegion, hasSolidSurfaceBridge } from './coverage';
import { baseOverhangWindowMm, meshWorldZBounds, shouldUseDensityGrid } from './gridPlacement';
import { getSupportBlockedTriangles, isSupportBlockedContact } from './supportBlockers';
import { generateCandidatesNative } from './nativePlacementSession';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { extractSphericalCapDescriptor } from '../PlacementLogic/PlacementNormalSynthesis';
import { closestSurfaceNormal } from './closestSurfaceNormal';
import type { Vec3 } from '../types';

const DOUBLE_SIDED_SURFACE_MATERIAL = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
const _dedupRaycaster = new THREE.Raycaster();
const _dedupOrigin = new THREE.Vector3();
const _dedupDownDir = new THREE.Vector3(0, 0, -1);

const CAP_SHALLOW_RAD = (35 * Math.PI) / 180;
const CAP_SHALLOW_NZ_MAX = -Math.cos(CAP_SHALLOW_RAD);
const MICRO_LOCAL_SLOPE_RADIUS_MM = 0.30;
const MICRO_LOCAL_SLOPE_RAD = (38 * Math.PI) / 180;
const MICRO_LOCAL_SLOPE_NZ_LIMIT = -Math.cos(MICRO_LOCAL_SLOPE_RAD);
const MICRO_DOWNWARD_NZ_LIMIT = -0.174;
const _microInvMat = new THREE.Matrix4();
const _microRay = new THREE.Ray();
const _microWorldP = new THREE.Vector3();
const _microLocalP = new THREE.Vector3();
const _microLocalBox = new THREE.Box3();
const _microWorldTri = new THREE.Triangle();
const _microClosestPt = new THREE.Vector3();
const _microWorldEnd = new THREE.Vector3();
const _microLocalEnd = new THREE.Vector3();
const _microWorldHit = new THREE.Vector3();
const _microWA = new THREE.Vector3();
const _microWB = new THREE.Vector3();
const _microWC = new THREE.Vector3();
const _microEdgeAB = new THREE.Vector3();
const _microEdgeAC = new THREE.Vector3();
const _microTriN = new THREE.Vector3();

type MicroBvh = {
    raycastFirst?: (
        ray: THREE.Ray,
        materialOrSide?: THREE.Side | THREE.Material | THREE.Material[],
        near?: number,
        far?: number,
    ) => THREE.Intersection | null;
    shapecast?: MeshBVH['shapecast'];
};

function hasLocalSteepTriangleWithinRadius(
    mesh: THREE.Mesh,
    pt: Vec3,
    radiusMm = MICRO_LOCAL_SLOPE_RADIUS_MM,
    nzSlopeLimit = MICRO_LOCAL_SLOPE_NZ_LIMIT,
): boolean {
    const rawGeom = (mesh.userData?.modelGeometry as THREE.BufferGeometry | undefined) ?? mesh.geometry;
    const geom = (rawGeom as THREE.BufferGeometry & { boundsTree?: MicroBvh })?.boundsTree
        ? rawGeom
        : mesh.geometry;
    const bvh = (geom as THREE.BufferGeometry & { boundsTree?: MicroBvh })?.boundsTree;
    if (!bvh || typeof bvh.shapecast !== 'function') return false;

    const det = mesh.matrixWorld.determinant();
    if (!Number.isFinite(det) || Math.abs(det) < 1e-18) return false;
    const detSign = det < 0 ? -1 : 1;

    _microWorldP.set(pt.x, pt.y, pt.z);
    _microInvMat.copy(mesh.matrixWorld).invert();
    _microLocalP.copy(_microWorldP).applyMatrix4(_microInvMat);
    const e = _microInvMat.elements;
    const hx = radiusMm * Math.hypot(e[0], e[4], e[8]);
    const hy = radiusMm * Math.hypot(e[1], e[5], e[9]);
    const hz = radiusMm * Math.hypot(e[2], e[6], e[10]);
    _microLocalBox.min.set(_microLocalP.x - hx, _microLocalP.y - hy, _microLocalP.z - hz);
    _microLocalBox.max.set(_microLocalP.x + hx, _microLocalP.y + hy, _microLocalP.z + hz);

    const rSq = radiusMm * radiusMm;
    let foundSteep = false;
    bvh.shapecast({
        intersectsBounds: (box: THREE.Box3) => {
            if (!_microLocalBox.intersectsBox(box)) return NOT_INTERSECTED;
            return _microLocalBox.containsBox(box) ? CONTAINED : INTERSECTED;
        },
        intersectsTriangle: (tri) => {
            _microWA.copy(tri.a).applyMatrix4(mesh.matrixWorld);
            _microWB.copy(tri.b).applyMatrix4(mesh.matrixWorld);
            _microWC.copy(tri.c).applyMatrix4(mesh.matrixWorld);
            _microWorldTri.set(_microWA, _microWB, _microWC);
            _microWorldTri.closestPointToPoint(_microWorldP, _microClosestPt);
            if (_microClosestPt.distanceToSquared(_microWorldP) > rSq) return false;

            _microEdgeAB.subVectors(_microWB, _microWA);
            _microEdgeAC.subVectors(_microWC, _microWA);
            _microTriN.crossVectors(_microEdgeAB, _microEdgeAC);
            const lenSq = _microTriN.lengthSq();
            if (!Number.isFinite(lenSq) || lenSq <= 1e-24) return false;
            _microTriN.multiplyScalar(detSign / Math.sqrt(lenSq));

            const minTriZ = Math.min(_microWA.z, _microWB.z, _microWC.z);
            if (minTriZ <= pt.z + 0.05 && _microTriN.z <= MICRO_DOWNWARD_NZ_LIMIT && _microTriN.z > nzSlopeLimit) {
                foundSteep = true;
                return true;
            }
            return false;
        },
    });
    return foundSteep;
}

function hasSolidThicknessAbove(mesh: THREE.Mesh, pt: Vec3, minThicknessMm = 0.20): boolean {
    if ((mesh.geometry?.getAttribute('position')?.count ?? 0) > 0) {
        getOrCreateSDFCache(mesh);
    }
    const rawGeom = (mesh.userData?.modelGeometry as THREE.BufferGeometry | undefined) ?? mesh.geometry;
    const geom = (rawGeom as THREE.BufferGeometry & { boundsTree?: MicroBvh })?.boundsTree
        ? rawGeom
        : mesh.geometry;
    const bvh = (geom as THREE.BufferGeometry & { boundsTree?: MicroBvh })?.boundsTree;
    if (!bvh || typeof bvh.raycastFirst !== 'function') return true;

    const posAttr = geom.getAttribute('position');
    const det = mesh.matrixWorld.determinant();
    if (!posAttr || posAttr.count === 0 || !Number.isFinite(det) || Math.abs(det) < 1e-18) return true;
    const detSign = det < 0 ? -1 : 1;

    _microInvMat.copy(mesh.matrixWorld).invert();
    const ppx = pt.x + 1.13e-5;
    const ppy = pt.y + 2.47e-5;
    const ppz = pt.z + minThicknessMm - 0.005;
    _microWorldP.set(ppx, ppy, ppz);
    _microRay.origin.copy(_microWorldP).applyMatrix4(_microInvMat);

    const triWorldNormal = (face: THREE.Face): boolean => {
        _microWA.fromBufferAttribute(posAttr, face.a).applyMatrix4(mesh.matrixWorld);
        _microWB.fromBufferAttribute(posAttr, face.b).applyMatrix4(mesh.matrixWorld);
        _microWC.fromBufferAttribute(posAttr, face.c).applyMatrix4(mesh.matrixWorld);
        _microEdgeAB.subVectors(_microWB, _microWA);
        _microEdgeAC.subVectors(_microWC, _microWA);
        _microTriN.crossVectors(_microEdgeAB, _microEdgeAC);
        const lenSq = _microTriN.lengthSq();
        if (!Number.isFinite(lenSq) || lenSq <= 1e-24) return false;
        _microTriN.multiplyScalar(detSign / Math.sqrt(lenSq));
        return true;
    };

    // -Z ray: must exit downward face (confirming interior of solid at pt.z + 0.195).
    _microWorldEnd.set(ppx, ppy, ppz - 1);
    _microLocalEnd.copy(_microWorldEnd).applyMatrix4(_microInvMat);
    _microRay.direction.subVectors(_microLocalEnd, _microRay.origin);
    const downLen = _microRay.direction.length();
    if (!(downLen > 1e-12)) return false;
    _microRay.direction.multiplyScalar(1 / downLen);
    const hitDown = bvh.raycastFirst(_microRay, THREE.DoubleSide, 0, Infinity);
    if (!hitDown?.face || !triWorldNormal(hitDown.face) || !(_microTriN.z < -1e-4)) {
        return false;
    }

    // +Z ray: must exit upward face at >= minThicknessMm above pt.z.
    _microWorldEnd.set(ppx, ppy, ppz + 1);
    _microLocalEnd.copy(_microWorldEnd).applyMatrix4(_microInvMat);
    _microRay.direction.subVectors(_microLocalEnd, _microRay.origin);
    const upLen = _microRay.direction.length();
    if (!(upLen > 1e-12)) return false;
    _microRay.direction.multiplyScalar(1 / upLen);
    const hitUp = bvh.raycastFirst(_microRay, THREE.DoubleSide, 0, Infinity);
    if (!hitUp?.face || !triWorldNormal(hitUp.face) || !(_microTriN.z > 1e-4)) {
        return false;
    }
    _microWorldHit.copy(hitUp.point).applyMatrix4(mesh.matrixWorld);
    return _microWorldHit.z - pt.z >= minThicknessMm - 1e-4;
}

const BACKING_GRID_MM = 2.0;

function backingCellKey(gx: number, gy: number): number {
    return (gx + 16384) * 32768 + (gy + 16384);
}

interface OverhangBackingRegion {
    oh: DetectedIsland;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
    grid: Map<number, number[]> | null;
}

/**
 * Spatial index over overhang regions (`2.0 mm` 2D hash grid + per-region AABB + `byId` map)
 * for O(1) `findOverhangBackingPoint` queries while preserving exact linear-scan tie-breaking.
 */
export class OverhangBackingIndex {
    private readonly byId = new Map<string, OverhangBackingRegion>();
    readonly regions: OverhangBackingRegion[] = [];

    constructor(overhangIslands: ReadonlyArray<DetectedIsland>) {
        for (const oh of overhangIslands) {
            let minX = oh.contact.x;
            let maxX = oh.contact.x;
            let minY = oh.contact.y;
            let maxY = oh.contact.y;
            let minZ = oh.contact.z;
            let maxZ = oh.contact.z;
            let grid: Map<number, number[]> | null = null;

            const vox = oh.contactVoxels;
            if (vox && vox.count > 0) {
                grid = new Map<number, number[]>();
                for (let i = 0; i < vox.count; i++) {
                    const vx = footprintX(vox, i);
                    const vy = footprintY(vox, i);
                    const vz = footprintZ(vox, i) ?? oh.baseZ;
                    if (vx < minX) minX = vx;
                    if (vx > maxX) maxX = vx;
                    if (vy < minY) minY = vy;
                    if (vy > maxY) maxY = vy;
                    if (vz < minZ) minZ = vz;
                    if (vz > maxZ) maxZ = vz;
                    const key = backingCellKey(
                        Math.floor(vx / BACKING_GRID_MM),
                        Math.floor(vy / BACKING_GRID_MM),
                    );
                    const bucket = grid.get(key);
                    if (bucket) bucket.push(i);
                    else grid.set(key, [i]);
                }
            }

            const entry: OverhangBackingRegion = {
                oh,
                minX,
                maxX,
                minY,
                maxY,
                minZ,
                maxZ,
                grid,
            };
            this.regions.push(entry);
            if (!this.byId.has(oh.id)) {
                this.byId.set(oh.id, entry);
            }
        }
    }

    getById(id: string): DetectedIsland | undefined {
        return this.byId.get(id)?.oh;
    }

    findBackingPointInRegion(
        entry: OverhangBackingRegion,
        pt: Vec3,
        maxXy: number,
        maxDz: number,
    ): Vec3 | null {
        if (
            pt.x < entry.minX - maxXy
            || pt.x > entry.maxX + maxXy
            || pt.y < entry.minY - maxXy
            || pt.y > entry.maxY + maxXy
            || entry.minZ > pt.z + 0.35
            || entry.maxZ < pt.z - maxDz
        ) {
            return null;
        }

        const oh = entry.oh;
        const maxXySq = maxXy * maxXy;
        let bestD2 = Infinity;
        let bestIdx = -1; // -1 reserves ties for oh.contact; >= 0 tracks lowest winning voxel index
        let bestPt: Vec3 | null = null;

        const cDx = oh.contact.x - pt.x;
        const cDy = oh.contact.y - pt.y;
        const cXySq = cDx * cDx + cDy * cDy;
        const cDz = pt.z - oh.contact.z;
        if (cXySq <= maxXySq && oh.contact.z <= pt.z + 0.35 && cDz <= maxDz) {
            bestD2 = cXySq + cDz * cDz;
            bestPt = { x: oh.contact.x, y: oh.contact.y, z: oh.contact.z };
        }

        const vox = oh.contactVoxels;
        const grid = entry.grid;
        if (vox && vox.count > 0 && grid) {
            const gxMin = Math.floor((pt.x - maxXy) / BACKING_GRID_MM);
            const gxMax = Math.floor((pt.x + maxXy) / BACKING_GRID_MM);
            const gyMin = Math.floor((pt.y - maxXy) / BACKING_GRID_MM);
            const gyMax = Math.floor((pt.y + maxXy) / BACKING_GRID_MM);
            for (let gx = gxMin; gx <= gxMax; gx++) {
                for (let gy = gyMin; gy <= gyMax; gy++) {
                    const bucket = grid.get(backingCellKey(gx, gy));
                    if (!bucket) continue;
                    for (let b = 0; b < bucket.length; b++) {
                        const i = bucket[b];
                        const vx = footprintX(vox, i);
                        const vy = footprintY(vox, i);
                        const vz = footprintZ(vox, i) ?? oh.baseZ;
                        const dx = vx - pt.x;
                        const dy = vy - pt.y;
                        const xySq = dx * dx + dy * dy;
                        const dz = pt.z - vz;
                        if (xySq <= maxXySq && vz <= pt.z + 0.35 && dz <= maxDz) {
                            const d2 = xySq + dz * dz;
                            if (d2 < bestD2 || (d2 === bestD2 && bestIdx >= 0 && i < bestIdx)) {
                                bestD2 = d2;
                                bestIdx = i;
                                bestPt = { x: vx, y: vy, z: vz };
                            }
                        }
                    }
                }
            }
        }
        return bestPt;
    }

    findBackingPoint(pt: Vec3, ohId: string, maxXy: number, maxDz: number): Vec3 | null {
        const entry = this.byId.get(ohId);
        if (!entry) return null;
        return this.findBackingPointInRegion(entry, pt, maxXy, maxDz);
    }

    getRegionById(id: string): OverhangBackingRegion | undefined {
        return this.byId.get(id);
    }
}

export function findOverhangBackingPoint(
    pt: Vec3,
    oh: DetectedIsland,
    maxXy: number,
    maxDz: number,
): Vec3 | null {
    const maxXySq = maxXy * maxXy;
    let bestD2 = Infinity;
    let bestPt: Vec3 | null = null;
    const cDx = oh.contact.x - pt.x;
    const cDy = oh.contact.y - pt.y;
    const cXySq = cDx * cDx + cDy * cDy;
    const cDz = pt.z - oh.contact.z;
    if (cXySq <= maxXySq && oh.contact.z <= pt.z + 0.35 && cDz <= maxDz) {
        bestD2 = cXySq + cDz * cDz;
        bestPt = { x: oh.contact.x, y: oh.contact.y, z: oh.contact.z };
    }
    const vox = oh.contactVoxels;
    if (vox && vox.count > 0) {
        for (let i = 0; i < vox.count; i++) {
            const vx = footprintX(vox, i);
            const vy = footprintY(vox, i);
            const vz = footprintZ(vox, i) ?? oh.baseZ;
            const dx = vx - pt.x;
            const dy = vy - pt.y;
            const xySq = dx * dx + dy * dy;
            const dz = pt.z - vz;
            if (xySq <= maxXySq && vz <= pt.z + 0.35 && dz <= maxDz) {
                const d2 = xySq + dz * dz;
                if (d2 < bestD2) {
                    bestD2 = d2;
                    bestPt = { x: vx, y: vy, z: vz };
                }
            }
        }
    }
    return bestPt;
}

const STANDOFF_PROBES_MM = [0.25, 0.50, 0.75, 1.00, 1.25] as const;
const AZIMUTH_8_DIRS: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [Math.SQRT1_2, Math.SQRT1_2],
    [0, 1],
    [-Math.SQRT1_2, Math.SQRT1_2],
    [-1, 0],
    [-Math.SQRT1_2, -Math.SQRT1_2],
    [0, -1],
    [Math.SQRT1_2, -Math.SQRT1_2],
];

const _standoffPt = new THREE.Vector3();

/**
 * Measure horizontal cantilever standoff (mm) from a surface contact `pt` to a
 * cured solid core (>= 0.50 mm thick, `sdf <= -0.25`) across 3 vertical column
 * depths below `pt.z` (`[max(2*h, 0.10), 0.75, 1.40] mm`).
 * Returns `Infinity` when no solid vertical core backs the contact within 1.25 mm.
 */
const STANDOFF_CACHE_LIMIT = 50_000;
const standoffCacheByMesh = new WeakMap<THREE.Mesh, Map<string, number>>();

export function measureCandidateCantileverStandoffMm(
    pt: Vec3,
    normal: Vec3,
    mesh: THREE.Mesh,
    layerHeightMm?: number,
): number {
    if ((mesh.geometry?.getAttribute('position')?.count ?? 0) === 0) return Infinity;
    const effLayerH = layerHeightMm && layerHeightMm > 0 ? layerHeightMm : 0.05;
    let cache = standoffCacheByMesh.get(mesh);
    if (!cache) {
        cache = new Map();
        standoffCacheByMesh.set(mesh, cache);
    }
    const cacheKey = `${pt.x}|${pt.y}|${pt.z}|${normal.x}|${normal.y}|${normal.z}|${effLayerH}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    const finish = (value: number): number => {
        if (cache!.size < STANDOFF_CACHE_LIMIT) cache!.set(cacheKey, value);
        return value;
    };
    const sdf = getOrCreateSDFCache(mesh);
    const zNear = pt.z - Math.max(2 * effLayerH, 0.10);
    const zMidCol = pt.z - 0.75;
    const zDeep = pt.z - 1.40;
    const zBridge = pt.z + 0.06;

    const localN = closestSurfaceNormal(mesh, _standoffPt.set(pt.x, pt.y, pt.z)) ?? normal;
    const hMag = Math.hypot(localN.x, localN.y);
    const dirs: ReadonlyArray<readonly [number, number]> = hMag >= 0.05
        ? [[-localN.x / hMag, -localN.y / hMag]]
        : AZIMUTH_8_DIRS;

    const deepCheck = (x: number, y: number, z: number): { pass: boolean; value: number } => {
        const value = sdf.exactSignedDistanceAt(x, y, z);
        return { pass: value <= -0.25, value };
    };
    for (let pi = 0; pi < STANDOFF_PROBES_MM.length; pi++) {
        const s = STANDOFF_PROBES_MM[pi];
        let bestAtStep = Infinity;
        for (let di = 0; di < dirs.length; di++) {
            const ux = dirs[di][0];
            const uy = dirs[di][1];
            const px = pt.x + s * ux;
            const py = pt.y + s * uy;
            const near = deepCheck(px, py, zNear);
            if (!near.pass) continue;
            const mid = deepCheck(px, py, zMidCol);
            if (!mid.pass) continue;
            const deep = deepCheck(px, py, zDeep);
            if (!deep.pass) continue;
            const bridgeX = pt.x + 0.5 * s * ux;
            const bridgeY = pt.y + 0.5 * s * uy;
            const bridgePass = sdf.exactSignedDistanceAt(bridgeX, bridgeY, zBridge) <= 0;
            if (bridgePass) {
                const sdfNear = near.value;
                const sdfMid = mid.value;
                const sdfDeep = deep.value;
                const est = Math.max(0, s + Math.max(sdfNear, sdfMid, sdfDeep));
                if (est < bestAtStep) bestAtStep = est;
            }
        }
        if (Number.isFinite(bestAtStep)) {
            return finish(bestAtStep);
        }
    }
    return finish(Infinity);
}

/**
 * Sample maximum cantilever standoff (mm) across an overhang island's contact
 * and strided footprint voxels when precomputed Rust standoff metrics are absent.
 */
export function measureIslandMaxCantileverStandoffMm(
    island: DetectedIsland,
    mesh: THREE.Mesh,
    layerHeightMm?: number,
): number {
    const n = island.surfaceNormal ?? { x: 0, y: 0, z: -1 };
    let maxStandoff = measureCandidateCantileverStandoffMm(island.contact, n, mesh, layerHeightMm);
    if (!Number.isFinite(maxStandoff)) return Infinity;

    const vox = island.contactVoxels;
    if (vox && vox.count > 0) {
        const stride = Math.max(1, Math.ceil(vox.count / 16));
        for (let i = 0; i < vox.count; i += stride) {
            const vx = footprintX(vox, i);
            const vy = footprintY(vox, i);
            const vz = footprintZ(vox, i) ?? island.baseZ;
            const s = measureCandidateCantileverStandoffMm({ x: vx, y: vy, z: vz }, n, mesh, layerHeightMm);
            if (!Number.isFinite(s)) return Infinity;
            if (s > maxStandoff) maxStandoff = s;
        }
    }
    return maxStandoff;
}

/**
 * Returns true when a non-detached formation overhang island is a trivial
 * wall-backed ledge within `w_ledge(theta, s)` under the Stage B placement policy.
 */
export function isTrivialWallBackedOverhangLedge(
    island: DetectedIsland,
    policy: ResolvedIslandPlacementPolicy,
    mesh?: THREE.Mesh,
    layerHeightMm?: number,
): boolean {
    if (policy.supportAllIslands || !policy.suppressTrivialOverhangLedges) return false;
    const isEligibleSource = island.source === 'overhang'
        || (island.source === 'voxel' && island.class !== 'intersection');
    if (!isEligibleSource || island.isDetached || island.startIsland || island.steepFlat) {
        return false;
    }
    const prom = island.prominenceMm ?? 0;
    if (prom >= Math.max(0.22, policy.minProminenceMm)) return false;
    let angleDeg = island.overhangAngleDeg;
    if (angleDeg === undefined && island.surfaceNormal) {
        const n = island.surfaceNormal;
        const len = Math.hypot(n.x, n.y, n.z);
        angleDeg = len > 1e-6 ? (Math.acos(Math.min(1, Math.abs(n.z) / len)) * 180) / Math.PI : 0;
    }
    const wLedge = policy.maxSelfSupportingLedgeMm(angleDeg ?? 0);
    if (!(wLedge > 0)) return false;

    if (
        island.maxCantileverStandoffMm !== undefined
        && Number.isFinite(island.maxCantileverStandoffMm)
        && island.coreBackedFraction !== undefined
    ) {
        return island.maxCantileverStandoffMm <= wLedge && island.coreBackedFraction >= 0.85;
    }
    if (!mesh) return false;
    const sampledMax = measureIslandMaxCantileverStandoffMm(island, mesh, layerHeightMm);
    return sampledMax <= wLedge;
}

/**
 * Placement-time Snake-Skin / micro-texture noise filter: returns true only for
 * discrete non-start minima/tiny-intersections with prominence < 0.16 mm that
 * sit on a solid >= 0.20 mm thick overhang backing with a shallow (< 35 deg)
 * spherical cap. Never modifies island detection/marking.
 */
export function isPolicyProtectedCandidate(
    c: Pick<CandidatePoint, 'source'>,
    policy: Pick<ResolvedIslandPlacementPolicy, 'supportAllIslands' | 'supportAllMinimaIslands'>,
): boolean {
    return policy.supportAllIslands || (policy.supportAllMinimaIslands && (c.source === 'minima' || c.source === 'intersection'));
}

export function isLowZNoiseMicroTextureIsland(
    island: DetectedIsland,
    overhangIslands: ReadonlyArray<DetectedIsland>,
    mesh?: THREE.Mesh,
    backingIndex?: OverhangBackingIndex,
    settings?: Partial<AutoSupportSettings>,
    layerHeightMm?: number,
): boolean {
    if (isPolicyProtectedIsland(island, resolveIslandPlacementPolicy({ ...settings, layerHeightMm }))) {
        return false;
    }
    const isDiscreteNonStart = (
        island.source === 'minima'
        || (
            island.class === 'intersection'
            && !island.isDetached
            && !island.startIsland
            && (island.areaMm2 ?? 0) < SMALL_ISLAND_TIP_AREA_MM2
        )
    ) && !island.startIsland;
    if (!isDiscreteNonStart) return false;

    if (island.prominenceMm === undefined || !(island.prominenceMm < 0.16)) return false;

    let backed = false;
    if (island.coveredByOverhangId !== undefined) {
        if (backingIndex) {
            const covEntry = backingIndex.getRegionById(island.coveredByOverhangId);
            if (covEntry) {
                const matchPt = backingIndex.findBackingPointInRegion(covEntry, island.contact, 0.50, 0.25);
                if (matchPt && hasSolidSurfaceBridge(mesh, island.contact, matchPt)) {
                    backed = true;
                }
            }
        } else {
            const covOh = overhangIslands.find((o) => o.id === island.coveredByOverhangId);
            if (covOh) {
                const matchPt = findOverhangBackingPoint(island.contact, covOh, 0.50, 0.25);
                if (matchPt && hasSolidSurfaceBridge(mesh, island.contact, matchPt)) {
                    backed = true;
                }
            }
        }
    }
    if (!backed) {
        if (backingIndex) {
            for (const entry of backingIndex.regions) {
                const matchPt = backingIndex.findBackingPointInRegion(entry, island.contact, 0.35, 0.25);
                if (matchPt && hasSolidSurfaceBridge(mesh, island.contact, matchPt)) {
                    backed = true;
                    break;
                }
            }
        } else {
            for (const oh of overhangIslands) {
                const matchPt = findOverhangBackingPoint(island.contact, oh, 0.35, 0.25);
                if (matchPt && hasSolidSurfaceBridge(mesh, island.contact, matchPt)) {
                    backed = true;
                    break;
                }
            }
        }
    }
    if (!backed) return false;

    if (mesh) {
        if ((mesh.geometry?.getAttribute('position')?.count ?? 0) > 0) {
            getOrCreateSDFCache(mesh);
        }
        const rawGeom = (mesh.userData?.modelGeometry as THREE.BufferGeometry | undefined) ?? mesh.geometry;
        const geom = (rawGeom as THREE.BufferGeometry & { boundsTree?: unknown })?.boundsTree
            ? rawGeom
            : mesh.geometry;
        const bvh = (geom as THREE.BufferGeometry & { boundsTree?: unknown })?.boundsTree;
        if (bvh) {
            if (!hasSolidThicknessAbove(mesh, island.contact, 0.20)) return false;
            const cap = extractSphericalCapDescriptor(
                mesh,
                island.contact,
                { x: 0, y: 0, z: -1 },
                0.14,
                0,
                undefined,
                { minCapRadiusMm: 0.16 },
            );
            if (
                cap.downwardTriCount <= 0
                || cap.nMean.z > CAP_SHALLOW_NZ_MAX
                || cap.thetaSpreadRad >= CAP_SHALLOW_RAD
            ) {
                return false;
            }
            if (hasLocalSteepTriangleWithinRadius(mesh, island.contact)) {
                const policy = resolveIslandPlacementPolicy({ ...settings, layerHeightMm });
                const angleDeg = (Math.acos(Math.min(1, Math.abs(cap.nMean.z))) * 180) / Math.PI;
                const wLedge = policy.maxSelfSupportingLedgeMm(angleDeg);
                const standoff = measureCandidateCantileverStandoffMm(
                    island.contact,
                    island.surfaceNormal ?? cap.nMean,
                    mesh,
                    layerHeightMm,
                );
                if (!(wLedge > 0 && standoff <= wLedge)) {
                    return false;
                }
            }
        }
    }

    return true;
}

/**
 * Convert detected islands into auto-support candidate points.
 * Filters out already-supported, grounded, and too-small islands.
 * Scores candidates by priority and sorts descending.
 * Note: SDF local free-width tip capping runs in `computeAutoSupportPlan`
 * after true surface normals have been resolved.
 */
export interface CandidatePruneContext {
    /** World-frame mesh for contact-face resolution. */
    mesh?: THREE.Mesh;
    /** Model owning the support-blocker mask. Both required to prune. */
    modelId?: string;
    /** Active print layer height (mm) for computing `unmergedSpanMm`. */
    layerHeightMm?: number;
    /** Pre-classified shallow micro-texture attractors from autoPlace. */
    microAttractors?: readonly DetectedIsland[];
    /** Shared claimed micro-attractor ID set across sub-threshold overhang candidates. */
    claimedMicroIds?: Set<string>;
}

export function generateCandidates(
    islands: DetectedIsland[],
    settings: AutoSupportSettings,
    prune?: CandidatePruneContext,
): CandidatePoint[] {
    if (!islands || islands.length === 0) return [];

    const policy = resolveIslandPlacementPolicy({ ...settings, layerHeightMm: prune?.layerHeightMm });

    if (prune?.mesh && prune.microAttractors !== undefined) {
        const nativeMeshZ = prune.microAttractors.length > 0 && prune.mesh
            ? meshWorldZBounds(prune.mesh)
            : null;
        const native = generateCandidatesNative(prune.mesh, {
            islands,
            policy,
            settings,
            layerHeightMm: prune.layerHeightMm,
            microAttractors: prune.microAttractors,
            claimedMicroIds: prune.claimedMicroIds ?? new Set<string>(),
            modelMinZ: nativeMeshZ ? nativeMeshZ.minZ : 0,
            baseWindowMm: nativeMeshZ ? baseOverhangWindowMm(nativeMeshZ.heightMm) : undefined,
            smallIslandTipDiameterMm: smallIslandTipDiameterMm(),
            blockedTriangleIndices: prune.modelId
                ? [...getSupportBlockedTriangles(prune.modelId)]
                : [],
        });
        if (native) {
            if (prune.claimedMicroIds) {
                for (const id of native.claimedMicroIds) prune.claimedMicroIds.add(id);
            }
            return native.candidates as CandidatePoint[];
        }
    }

    // Filter
    // Note: grounded/plate-contact filtering is handled upstream by the
    // Islands panel's Plate toggle — filteredIslands already reflects it.
    const areaEligible = islands.filter(island => {
        if (
            !policy.supportAllIslands
            && island.source === 'voxel'
            && island.class !== 'intersection'
            && !island.isDetached
            && !island.startIsland
            && island.coveredByOverhangId !== undefined
        ) {
            return false;
        }
        if (isTrivialWallBackedOverhangLedge(island, policy, prune?.mesh, prune?.layerHeightMm)) {
            return false;
        }
        if (
            island.source === 'minima'
            || island.class === 'intersection'
            || Boolean(island.isDetached)
            || isPolicyProtectedIsland(island, policy)
        ) {
            return true;
        }
        const area = island.areaMm2 ?? 0;
        return area >= settings.minIslandAreaMm2;
    });

    const overhangIslands = islands.filter((i) => i.source === 'overhang');
    const microAttractors = prune?.microAttractors ?? (() => {
        const backingIndex = new OverhangBackingIndex(overhangIslands);
        return areaEligible.filter(
            (isl) => !isl.startIsland && isLowZNoiseMicroTextureIsland(
                isl,
                overhangIslands,
                prune?.mesh,
                backingIndex,
                settings,
                prune?.layerHeightMm,
            ),
        );
    })();
    const microIds = new Set(microAttractors.map((m) => m.id));
    const nonMicroAreaEligible = areaEligible.filter((isl) => !microIds.has(isl.id));

    const presentVoxelById = new Map<string, DetectedIsland>();
    for (const isl of nonMicroAreaEligible) {
        if (isl.source === 'voxel') presentVoxelById.set(isl.id, isl);
    }

    const isMatchedPartnerClose = (minima: DetectedIsland, voxel: DetectedIsland): boolean => {
        const hitNear = (px: number, py: number, pz: number): boolean =>
            Math.hypot(minima.contact.x - px, minima.contact.y - py) <= 0.24
            && Math.abs(minima.contact.z - pz) <= 0.10;
        if (hitNear(voxel.contact.x, voxel.contact.y, voxel.contact.z)) return true;
        return Boolean(voxel.subApexes?.some((ap) => hitNear(ap.x, ap.y, ap.z)));
    };

    const eligible = nonMicroAreaEligible.filter((isl) => {
        if (isl.source !== 'minima' || isl.class !== 'intersection' || isl.matchedWith == null) return true;
        const partner = presentVoxelById.get(isl.matchedWith);
        return !partner || !isMatchedPartnerClose(isl, partner);
    });
    const hasVoxelScan = presentVoxelById.size > 0;
    const prunedEligible = hasVoxelScan
        ? eligible.filter((isl) => !(
            !isPolicyProtectedIsland(isl, policy)
            && isl.source === 'minima'
            && isl.class === 'minimaOnly'
            && isl.persistenceMm !== undefined
            && isl.persistenceMm < 0.25
            && (isl.basinAreaMm2 ?? 0) < 0.25
        ))
        : eligible;

    const sortedMicros = microAttractors.length > 0
        ? [...microAttractors].sort(
            (a, b) =>
                (a.contact.z - b.contact.z)
                || (a.contact.x - b.contact.x)
                || (a.contact.y - b.contact.y)
                || a.id.localeCompare(b.id),
        )
        : [];
    const claimedMicroIds = prune?.claimedMicroIds ?? new Set<string>();
    const meshZ = sortedMicros.length > 0 && prune?.mesh ? meshWorldZBounds(prune.mesh) : null;
    const modelMinZ = meshZ ? meshZ.minZ : 0;
    const baseWindowMm = meshZ ? baseOverhangWindowMm(meshZ.heightMm) : undefined;

    // Map to candidates
    let candidates: CandidatePoint[] = [];
    for (const island of prunedEligible) {
        const islandCands = candidatesFromIsland(island, prune?.layerHeightMm, prune?.mesh, policy);
        if (
            sortedMicros.length > 0
            && island.source === 'overhang'
            && !shouldUseDensityGrid(island, settings, modelMinZ, baseWindowMm)
        ) {
            const snapReach = Math.max(0.85, coverageRadiusForRegion(island));
            for (const c of islandCands) {
                for (const m of sortedMicros) {
                    if (claimedMicroIds.has(m.id)) continue;
                    const backedByOh = m.coveredByOverhangId === island.id
                        || (m.coveredByOverhangId === undefined && findOverhangBackingPoint(m.contact, island, 0.35, 0.25) !== null);
                    if (!backedByOh) continue;
                    if (m.contact.z > c.tipPos.z + 0.03) continue;
                    if (Math.hypot(m.contact.x - c.tipPos.x, m.contact.y - c.tipPos.y) > snapReach) continue;
                    if (prune?.mesh && !hasSolidSurfaceBridge(prune.mesh, c.tipPos, m.contact)) continue;
                    if (prune?.mesh && prune?.modelId && isSupportBlockedContact(prune.modelId, prune.mesh, m.contact.x, m.contact.y, m.contact.z)) {
                        continue;
                    }
                    claimedMicroIds.add(m.id);
                    c.tipPos = { x: m.contact.x, y: m.contact.y, z: m.contact.z };
                    c.zHeight = m.contact.z;
                    c.snappedMicroIslandId = m.id;
                    break;
                }
            }
        }
        candidates.push(...islandCands);
    }
    // Support blockers: refuse contacts painted as nogo. The mask check
    // early-outs internally, so unpainted models skip the raycasts.
    if (prune?.mesh && prune?.modelId) {
        const { mesh, modelId } = prune;
        candidates = candidates.filter(
            (c) => !isSupportBlockedContact(modelId, mesh, c.tipPos.x, c.tipPos.y, c.tipPos.z),
        );
    }
    // Note: SDF free-width tip capping runs in `computeAutoSupportPlan` once
    // non-gridPoint candidates have resolved their true surface normals.
    // Score and sort
    if (candidates.length === 0) return [];
    const maxZ = Math.max(...candidates.map(c => c.zHeight), 1);
    const maxArea = Math.max(...candidates.map(c => c.islandAreaMm2), 0.01);
    for (const c of candidates) {
        c.priority = computePriority(c, maxZ, maxArea, settings);
    }

    candidates.sort((a, b) => b.priority - a.priority);
    return candidates;
}

/**
 * Create a CandidatePoint from a single DetectedIsland.
 * The modelId and tipNormal are left as placeholders — the caller
 * must fill them in before building supports.
 */
export function candidateFromIsland(island: DetectedIsland, layerHeightMm?: number): CandidatePoint {
    // Minima islands don't have an area — use a default so they get
    // scored and prioritized alongside voxel islands.
    const area = island.areaMm2 ?? (island.source === 'minima' ? 0.05 : 0);
    const z = island.baseZ;
    const source: CandidatePoint['source'] =
        island.class === 'intersection' ? 'intersection' : island.source;
    const effLayerH = layerHeightMm && layerHeightMm > 0 ? layerHeightMm : 0.05;
    const unmergedSpanMm = island.layerSpan
        ? Math.max(0, (island.layerSpan[1] - island.layerSpan[0] + 1) * effLayerH)
        : undefined;
    const backsOverhangRegion = island.source === 'overhang' || island.coveredByOverhangId !== undefined;

    return {
        id: island.id,
        islandId: island.id,
        tipPos: {
            x: island.contact.x,
            y: island.contact.y,
            z: island.contact.z,
        },
        tipNormal: { x: 0, y: 0, z: -1 }, // placeholder — caller raycasts for real normal
        modelId: '', // placeholder — caller fills in
        source,
        islandAreaMm2: area,
        zHeight: z,
        priority: 0, // computed later
        // Fine detail keeps a shrunk (detail-band) tip; grid/overhang points
        // and larger islands take the active band default (undefined) — until
        // `computeAutoSupportPlan` runs the free-width cap after normal resolution.
        tipDiameterMm: area < SMALL_ISLAND_TIP_AREA_MM2 ? smallIslandTipDiameterMm() : undefined,
        interior: island.interior,
        ...(island.startIsland === true || (island.source === 'voxel' && island.isDetached === true)
            ? { isStart: true }
            : {}),
        ...(island.prominenceMm !== undefined ? { prominenceMm: island.prominenceMm } : {}),
        ...(island.coveredByOverhangId !== undefined ? { coveredByOverhangId: island.coveredByOverhangId } : {}),
        ...(backsOverhangRegion ? { backsOverhangRegion: true } : {}),
        ...(island.peakAreaMm2 !== undefined ? { peakAreaMm2: island.peakAreaMm2 } : {}),
        ...(unmergedSpanMm !== undefined ? { unmergedSpanMm } : {}),
        ...(island.isDetached || island.startIsland ? { isDetached: true } : {}),
    };
}
/**
 * Island-typed emission: one island yields one or two candidates by span.
 * Sub-head specks get a single tip at the bbox center; narrow islands in
 * the two-point band split into a symmetric pair (each carrying half the
 * area, so sizing tails stay honest); everything else keeps the single
 * contact-point candidate. Islands without footprint voxels (minima)
 * always take the single path.
 */
export function candidatesFromIsland(
    island: DetectedIsland,
    layerHeightMm?: number,
    mesh?: THREE.Mesh,
    policy?: ResolvedIslandPlacementPolicy,
): CandidatePoint[] {
    const base = candidateFromIsland(island, layerHeightMm);
    const voxels = island.contactVoxels;
    let out: CandidatePoint[];
    if (!voxels || voxels.count === 0) {
        out = [base];
    } else {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let i = 0; i < voxels.count; i++) {
            const x = footprintX(voxels, i);
            const y = footprintY(voxels, i);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
        const extX = maxX - minX;
        const extY = maxY - minY;
        const major = Math.max(extX, extY);
        const minor = Math.min(extX, extY);
        if (major <= ISLAND_SUB_HEAD_MM) {
            out = island.class === 'intersection'
                ? [base]
                : [{
                    ...base,
                    tipPos: { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: island.contact.z },
                }];
        } else if (
            major >= ISLAND_TWO_POINT_MIN_MM && major < ISLAND_TWO_POINT_MAX_MM &&
            minor < ISLAND_TWO_POINT_MAX_WIDTH_MM
        ) {
            const alongX = extX >= extY;
            const lo = alongX ? minX : minY;
            const span = alongX ? extX : extY;
            const fixed = alongX ? (minY + maxY) / 2 : (minX + maxX) / 2;
            const halfArea = base.islandAreaMm2 / 2;
            const pairTip = halfArea < SMALL_ISLAND_TIP_AREA_MM2 ? smallIslandTipDiameterMm() : undefined;
            if (island.class === 'intersection') {
                const t = (((alongX ? island.contact.x : island.contact.y) - lo) <= 0.5 * span) ? 0.75 : 0.25;
                const along = lo + span * t;
                out = [
                    {
                        ...base,
                        id: `${island.id}-a`,
                        tipPos: { x: island.contact.x, y: island.contact.y, z: island.contact.z },
                        islandAreaMm2: halfArea,
                        tipDiameterMm: pairTip,
                    },
                    {
                        ...base,
                        id: `${island.id}-b`,
                        tipPos: alongX
                            ? { x: along, y: fixed, z: island.contact.z }
                            : { x: fixed, y: along, z: island.contact.z },
                        islandAreaMm2: halfArea,
                        tipDiameterMm: pairTip,
                    },
                ];
            } else {
                out = [0.25, 0.75].map((t, i) => {
                    const along = lo + span * t;
                    return {
                        ...base,
                        id: `${island.id}-${i === 0 ? 'a' : 'b'}`,
                        tipPos: alongX
                            ? { x: along, y: fixed, z: island.contact.z }
                            : { x: fixed, y: along, z: island.contact.z },
                        islandAreaMm2: halfArea,
                        tipDiameterMm: pairTip,
                    };
                });
            }
        } else {
            out = [base];
        }
    }

    if (
        out.length > 1
        && mesh
        && policy
        && !policy.supportAllIslands
        && policy.suppressTrivialOverhangLedges
        && !island.isDetached
        && !island.startIsland
        && (island.source === 'overhang' || (island.source === 'voxel' && island.class !== 'intersection'))
    ) {
        const wLedge = policy.maxSelfSupportingLedgeMm(island.overhangAngleDeg ?? 0);
        if (wLedge > 0) {
            out = out.filter(
                (c) => measureCandidateCantileverStandoffMm(c.tipPos, c.surfaceNormal ?? c.tipNormal, mesh, layerHeightMm) > wLedge,
            );
        }
    }

    if (island.subApexes && island.subApexes.length > 0) {
        const acceptedPts = out.map((c) => ({ x: c.tipPos.x, y: c.tipPos.y, z: c.tipPos.z }));
        const isProtected = Boolean(policy && isPolicyProtectedIsland(island, policy));
        const protectedSubSq = (0.42 * smallIslandTipDiameterMm()) ** 2;
        const useEllipsoid = Boolean(policy && !policy.supportAllIslands && !isProtected);
        const crowdXySq = policy ? policy.crowdRadiusXyMm * policy.crowdRadiusXyMm : 0.8 * 0.8;
        const crowdZ = policy ? policy.crowdRadiusZMm : 0.8;
        let subIdx = 0;
        for (const ap of island.subApexes) {
            if (!Number.isFinite(ap.x) || !Number.isFinite(ap.y) || !Number.isFinite(ap.z)) continue;
            let tooClose = false;
            for (const prev of acceptedPts) {
                const dx = ap.x - prev.x;
                const dy = ap.y - prev.y;
                const dz = ap.z - prev.z;
                const xySq = dx * dx + dy * dy;
                const dSq = xySq + dz * dz;
                if (isProtected) {
                    if (dSq < protectedSubSq) {
                        tooClose = true;
                        break;
                    }
                    continue;
                }
                if (mesh && !hasSolidSurfaceBridge(mesh, ap, prev)) {
                    if (dSq < 0.35 * 0.35) {
                        tooClose = true;
                        break;
                    }
                    continue;
                }
                if (useEllipsoid) {
                    if (xySq < crowdXySq && Math.abs(dz) <= crowdZ) {
                        tooClose = true;
                        break;
                    }
                } else if (dSq < 0.8 * 0.8) {
                    tooClose = true;
                    break;
                }
            }
            if (tooClose) continue;
            out.push({
                ...base,
                id: `${island.id}-sub${subIdx++}`,
                tipPos: { x: ap.x, y: ap.y, z: ap.z },
                zHeight: ap.z,
                tipDiameterMm: smallIslandTipDiameterMm(),
            });
            acceptedPts.push({ x: ap.x, y: ap.y, z: ap.z });
        }
    }

    return out;
}

/**
 * Compute placement priority score.
 * Higher = more urgent to place supports.
 * Weight: 60% area, 30% Z-height (lower = more urgent), 10% source bonus.
 */
function computePriority(
    c: CandidatePoint,
    maxZ: number,
    maxArea: number,
    settings: AutoSupportSettings,
): number {
    const areaScore = (c.islandAreaMm2 / Math.max(maxArea, 0.01)) * 0.6;
    const zScore = (1 - c.zHeight / Math.max(maxZ, 1)) * 0.3;
    const sourceScore = c.source === 'intersection' ? 0.1 : 0;
    let priority = areaScore + zScore + sourceScore;
    if (settings.prioritizeIntersection && c.source === 'intersection') {
        priority *= 1.5;
    }
    return priority;
}

/**
 * Deduplicate candidates using a spatial hash grid.
 * Overhang-lattice pairs suppress on a 2D (XY) disc that widens with
 * vertical separation (support influence curve) — except pairs farther
 * apart in Z than SUPPORT_RESTSTACK_DELTA_MM, so staircase shelves keep
 * their supports. Discrete islands (voxel/minima/intersection) always use
 * the flat 3D ball: neighboring islands must never eat each other.
 */
export function deduplicateCandidates(
    candidates: CandidatePoint[],
    settings: AutoSupportSettings,
    mesh?: THREE.Mesh,
): CandidatePoint[] {
    if (candidates.length <= 1) return candidates;

    const policy = resolveIslandPlacementPolicy(settings);
    const crowdXySq = policy.crowdRadiusXyMm * policy.crowdRadiusXyMm;
    const crowdZ = policy.crowdRadiusZMm;

    const baseRadius = settings.tipInfluenceRadiusMm;
    if (baseRadius <= 0) return [...candidates].sort((a, b) => b.priority - a.priority);
    const gridPillarSpacingSqByCategory = new Map<string, number>();
    const gridPillarSpacingSqFor = (candidate: CandidatePoint): number => {
        const category = sizingCategoryForCandidate(candidate);
        const cached = gridPillarSpacingSqByCategory.get(category);
        if (cached !== undefined) return cached;
        const spacing = Math.max(1.2, activeSizingBandForCandidate(candidate, settings).shaftDiameterMm + 0.6) ** 2;
        gridPillarSpacingSqByCategory.set(category, spacing);
        return spacing;
    };
    // The suppression disc widens with vertical separation (support influence
    // curve) — but never across the restack allowance, so staircase shelves
    // keep their own supports. Neighbor search spans the max grown radius.
    const maxGate = Math.max(Math.max(baseRadius, 0.6) + (6.0 - TIP_COVERAGE_RADIUS_MM), policy.crowdRadiusXyMm);
    const cellSize = Math.max(0.1, baseRadius);
    const cellRange = Math.max(1, Math.ceil(maxGate / cellSize));
    const pairRadius = Math.max(baseRadius, 0.6);
    const pairRadiusSq = pairRadius * pairRadius;
    const baseRadiusSq = baseRadius * baseRadius;

    // Bucket the *retained* candidates by XY cell as they are kept. Only a
    // retained candidate can suppress a later one, so the index only ever
    // holds survivors: a candidate probes its neighbourhood against that
    // local set rather than filtering the whole retained list through each
    // bucket (the old code was O(candidates × retained × bucket) and was the
    // single largest cost of a dense lattice run).
    //
    // Numeric cell keys, not strings: this runs once per candidate and the
    // interpolation allocated two strings a call. The offset keeps the key
    // positive and exact in a double for every grid a plate can hold
    // (±32768 cells at the tip radius).
    const suppressedGrid = new Set<CandidatePoint>();
    const grid = new Map<number, CandidatePoint[]>();
    const floorBelowCache = mesh ? new Map<CandidatePoint, number | null>() : null;
    const normalOf = (pt: CandidatePoint): Vec3 => pt.surfaceNormal ?? pt.tipNormal;

    const getFloorBelowZ = (high: CandidatePoint): number | null => {
        if (!mesh || !floorBelowCache) return null;
        if (floorBelowCache.has(high)) return floorBelowCache.get(high)!;
        _dedupOrigin.set(high.tipPos.x, high.tipPos.y, high.tipPos.z - 0.05);
        _dedupRaycaster.near = 0;
        _dedupRaycaster.far = SUPPORT_RESTSTACK_DELTA_MM + 0.05;
        _dedupRaycaster.set(_dedupOrigin, _dedupDownDir);
        const floorZ = _dedupRaycaster.intersectObject(mesh, false)[0]?.point.z ?? null;
        floorBelowCache.set(high, floorZ);
        return floorZ;
    };

    const sorted = [...candidates].sort((a, b) => b.priority - a.priority);
    const retained: CandidatePoint[] = [];

    let originalMaterial: THREE.Material | THREE.Material[] | undefined;
    if (mesh) {
        originalMaterial = mesh.material;
        mesh.material = DOUBLE_SIDED_SURFACE_MATERIAL;
    }

    try {
        for (const c of sorted) {
            const cx = Math.round(c.tipPos.x / cellSize);
            const cy = Math.round(c.tipPos.y / cellSize);

            let duplicate = false;
            const pendingEvictions: Array<{ item: CandidatePoint; bucket: CandidatePoint[] }> = [];
            for (let dx = -cellRange; dx <= cellRange && !duplicate; dx++) {
                for (let dy = -cellRange; dy <= cellRange && !duplicate; dy++) {
                    const bucket = grid.get((cx + dx + 0x8000) * 0x10000 + (cy + dy + 0x8000));
                    if (!bucket) continue;
                    for (let bi = bucket.length - 1; bi >= 0; bi--) {
                        const r = bucket[bi];
                        const ddx = c.tipPos.x - r.tipPos.x;
                        const ddy = c.tipPos.y - r.tipPos.y;
                        const dz = Math.abs(c.tipPos.z - r.tipPos.z);
                        if (c.isStart) {
                            // Detached slice starts survive 0.5 mm dedup; only an earlier contact
                            // hitting essentially the same XY on/below the start layer covers it.
                            if (
                                Math.hypot(ddx, ddy) <= 0.18
                                && dz <= 0.08
                                && r.tipPos.z <= c.tipPos.z + 0.05
                            ) {
                                duplicate = true;
                                break;
                            }
                            continue;
                        }
                        if (r.isStart) continue;
                        const xySq = ddx * ddx + ddy * ddy;
                        if (c.gridPoint && r.gridPoint && dz <= 1.0 && xySq < gridPillarSpacingSqFor(c)) {
                            duplicate = true;
                            break;
                        }
                        const rDiscreteCOverhang = r.source !== 'overhang' && !r.gridPoint && c.source === 'overhang';
                        const cDiscreteROverhang = c.source !== 'overhang' && !c.gridPoint && r.source === 'overhang';
                        if (rDiscreteCOverhang || cDiscreteROverhang) {
                            const ddz = c.tipPos.z - r.tipPos.z;
                            if (xySq + ddz * ddz <= pairRadiusSq) {
                                if (rDiscreteCOverhang) {
                                    if (dz <= 0.25 && (xySq <= 0.25 * 0.25 || hasSolidSurfaceBridge(mesh, c.tipPos, r.tipPos, { aNormal: normalOf(c), bNormal: normalOf(r) }))) {
                                        r.backsOverhangRegion = true;
                                        r.peakAreaMm2 = Math.max(r.peakAreaMm2 ?? r.islandAreaMm2, c.islandAreaMm2);
                                        duplicate = true;
                                        break;
                                    }
                                    continue;
                                }
                                if (dz <= 0.25 && (xySq <= 0.25 * 0.25 || hasSolidSurfaceBridge(mesh, c.tipPos, r.tipPos, { aNormal: normalOf(c), bNormal: normalOf(r) }))) {
                                    // Defer bucket eviction until we know `c` itself survives all neighbor checks.
                                    pendingEvictions.push({ item: r, bucket });
                                }
                            }
                            continue;
                        }
                        // Discrete islands (voxel/minima/intersection), near-base
                        // overhang points, and shallow/flat overhang faces (|nz| > 0.90)
                        // use the flat 3D ball only so a heel contact never erases
                        // higher-Z toe contacts on a gently tilted foot sole.
                        const absNz = (pt: CandidatePoint): number => {
                            const raw = pt.surfaceNormal ?? pt.tipNormal;
                            if (pt.synthesisRegime === 'edge-bisector') {
                                return Math.abs(raw.z);
                            }
                            return Math.max(Math.abs(raw.z), Math.abs(pt.tipNormal.z));
                        };
                        const bothShallowOverhang = absNz(c) > 0.90 && absNz(r) > 0.90;
                        const cProtected = isPolicyProtectedCandidate(c, policy);
                        const effBaseRadiusSq = cProtected
                            ? (0.42 * (c.tipDiameterMm ?? smallIslandTipDiameterMm())) ** 2
                            : baseRadiusSq;
                        if (c.source !== 'overhang' || r.source !== 'overhang' || (c.nearBase && r.nearBase) || bothShallowOverhang) {
                            if (r.tipPos.z > c.tipPos.z + 0.25) continue;
                            const ddz = c.tipPos.z - r.tipPos.z;
                            if (cProtected && r.source === 'overhang' && xySq + ddz * ddz > effBaseRadiusSq) {
                                continue;
                            }
                            if (xySq + ddz * ddz <= effBaseRadiusSq) {
                                if (mesh && (xySq > 0.25 * 0.25 || dz > 0.25) && !hasSolidSurfaceBridge(mesh, c.tipPos, r.tipPos, { aNormal: normalOf(c), bNormal: normalOf(r) })) {
                                    continue;
                                }
                                duplicate = true;
                                break;
                            }
                            if (
                                mesh
                                && !policy.supportAllIslands
                                && !cProtected
                                && c.source !== 'overhang'
                                && r.source !== 'overhang'
                                && !c.isDetached
                                && !r.isDetached
                                && r.tipPos.z <= c.tipPos.z + 0.15
                                && xySq <= crowdXySq
                                && dz <= crowdZ
                                && hasSolidSurfaceBridge(mesh, c.tipPos, r.tipPos, { aNormal: normalOf(c), bNormal: normalOf(r) })
                            ) {
                                duplicate = true;
                                break;
                            }
                            continue;
                        }
                        // Directional Z asymmetry: higher z_base never suppresses lower z_spike.
                        if (r.tipPos.z > c.tipPos.z + 0.25) continue;
                        // Restack: vertically separated shelves never suppress
                        // each other, however close in XY.
                        if (dz > SUPPORT_RESTSTACK_DELTA_MM) continue;
                        const gate = baseRadius
                            + Math.max(0, influenceRadiusMm(dz) - TIP_COVERAGE_RADIUS_MM);
                        if (xySq <= gate * gate) {
                            if (mesh) {
                                if ((xySq > 0.25 * 0.25 || dz > 0.25) && !hasSolidSurfaceBridge(mesh, c.tipPos, r.tipPos, { aNormal: normalOf(c), bNormal: normalOf(r) })) {
                                    continue;
                                }
                                if (dz > 0.5) {
                                    const low = c.tipPos.z <= r.tipPos.z ? c : r;
                                    const high = c.tipPos.z <= r.tipPos.z ? r : c;
                                    const lowRawZ = Math.abs((low.surfaceNormal ?? low.tipNormal).z);
                                    const highRawZ = Math.abs((high.surfaceNormal ?? high.tipNormal).z);
                                    if (lowRawZ > 0.99 && highRawZ > 0.99 && dz > 1.0) {
                                        continue;
                                    }
                                    const floorZ = getFloorBelowZ(high);
                                    if (floorZ !== null && floorZ >= low.tipPos.z - 0.05) {
                                        continue;
                                    }
                                }
                            }
                            duplicate = true;
                            break;
                        }
                    }
                }
            }

            if (duplicate) continue;
            for (const ev of pendingEvictions) {
                if (ev.item.source === 'overhang') {
                    c.backsOverhangRegion = true;
                    c.peakAreaMm2 = Math.max(c.peakAreaMm2 ?? c.islandAreaMm2, ev.item.peakAreaMm2 ?? ev.item.islandAreaMm2);
                }
                suppressedGrid.add(ev.item);
                const liveIdx = ev.bucket.indexOf(ev.item);
                if (liveIdx !== -1) ev.bucket.splice(liveIdx, 1);
            }
            retained.push(c);
            const key = (cx + 0x8000) * 0x10000 + (cy + 0x8000);
            const bucket = grid.get(key);
            if (bucket) bucket.push(c);
            else grid.set(key, [c]);
        }
    } finally {
        if (mesh && originalMaterial !== undefined) {
            mesh.material = originalMaterial;
        }
    }

    const finalRetained = suppressedGrid.size > 0
        ? retained.filter((c) => !suppressedGrid.has(c))
        : retained;
    return finalRetained.sort((a, b) => b.priority - a.priority);
}
