import * as THREE from 'three';
import { getOrCreateSDFCache } from './Pathfinding/SDFCachePool';
import type { SDFCache } from './Pathfinding/SDFCache';
import { checkShortBridgeCollision } from './CollisionUtils';
import type { Vec3 } from '../types';

export interface ProbeAngledShortBridgeOptions {
    mesh: THREE.Mesh;
    aPos: Vec3;
    aNormal: Vec3;
    twigRadiusMm: number;
    minSpanMm?: number;
    maxSpanMm?: number;
    minDropZMm?: number;
    maxCantDeg?: number;
    requireInteriorBacking?: boolean;
    offsetsMm?: readonly number[];
    radiiMm?: readonly number[];
    anglesDeg?: readonly number[];
    extraAnglesDeg?: readonly number[];
    minRayNormalDot?: number;
    minFloorNormalZ?: number;
    sdf?: SDFCache;
    isBridgeClear?: (aPos: Vec3, bPos: Vec3, bNormal: Vec3) => boolean;
}

export interface ProbeAngledShortBridgeResult {
    bPos: Vec3;
    bNormal: Vec3;
    spanMm: number;
    cantDeg: number;
}

const DEFAULT_OFFSETS_MM: readonly number[] = [0.05, 0.25, 0.50];
const DEFAULT_RADII_MM: readonly number[] = [0, 0.25, 0.50];
const DEFAULT_ANGLES_DEG: readonly number[] = [22, 40];
const AZIMUTHS = 8;
const AZIMUTH_COS = Array.from({ length: AZIMUTHS }, (_, i) => Math.cos((i * Math.PI * 2) / AZIMUTHS));
const AZIMUTH_SIN = Array.from({ length: AZIMUTHS }, (_, i) => Math.sin((i * Math.PI * 2) / AZIMUTHS));
const FLOOR_PREFERENCE_NZ = 0.35;

const DOUBLE_SIDED_PROBE_MATERIAL = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
const _raycaster = new THREE.Raycaster();
const _origin = new THREE.Vector3();
const _rayDir = new THREE.Vector3();
const _aNorm = new THREE.Vector3();
const _bNorm = new THREE.Vector3();
const _normalMatrix = new THREE.Matrix3();

interface ScoredLanding {
    tier: 0 | 1;
    spanMm: number;
    cantDeg: number;
    bPos: Vec3;
    bNormal: Vec3;
}

function isBetterLanding(next: ScoredLanding, cur: ScoredLanding | null): boolean {
    if (!cur) return true;
    if (next.tier !== cur.tier) return next.tier < cur.tier;
    if (next.spanMm < cur.spanMm - 1e-6) return true;
    if (next.spanMm > cur.spanMm + 1e-6) return false;
    if (next.bPos.z !== cur.bPos.z) return next.bPos.z < cur.bPos.z;
    if (next.bPos.x !== cur.bPos.x) return next.bPos.x < cur.bPos.x;
    return next.bPos.y < cur.bPos.y;
}

/**
 * Shared geometric probe for angled short model-to-model twig bridges.
 * Evaluates vertical ring offsets + angled rays (0 deg, 22 deg, 40 deg, ...)
 * with self-facet graze, interior-backing SDF, cant angle, and middle-span
 * collision guards, preferring floor-like landings and shortest clean spans.
 */
export function probeAngledShortBridge(
    options: ProbeAngledShortBridgeOptions,
): ProbeAngledShortBridgeResult | null {
    const {
        mesh,
        aPos,
        aNormal,
        twigRadiusMm,
        minSpanMm = 0.8,
        maxSpanMm = 5.0,
        minDropZMm = 0.50,
        maxCantDeg = 45,
        requireInteriorBacking = true,
        offsetsMm = DEFAULT_OFFSETS_MM,
        radiiMm = DEFAULT_RADII_MM,
        anglesDeg = DEFAULT_ANGLES_DEG,
        extraAnglesDeg = [],
        minRayNormalDot = -0.15,
        minFloorNormalZ = -0.20,
        isBridgeClear,
    } = options;

    mesh.updateMatrixWorld();
    const det = mesh.matrixWorld.determinant();
    if (!Number.isFinite(det) || Math.abs(det) < 1e-18) return null;
    const detSign = det < 0 ? -1 : 1;
    _normalMatrix.getNormalMatrix(mesh.matrixWorld);

    _aNorm.set(aNormal.x, aNormal.y, aNormal.z);
    if (_aNorm.lengthSq() < 1e-12) _aNorm.set(0, 0, -1);
    else _aNorm.normalize();
    const aUnit: Vec3 = { x: _aNorm.x, y: _aNorm.y, z: _aNorm.z };

    const sdf = requireInteriorBacking
        ? (options.sdf ?? getOrCreateSDFCache(mesh))
        : null;
    if (sdf) sdf.refreshMatrix();

    const safeRadius = Math.max(0.05, twigRadiusMm);
    const standoffMm = Math.max(0.12, safeRadius * 1.15);
    const maxRayFar = maxSpanMm + 0.75;
    let best: ScoredLanding | null = null;

    const evaluateRay = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): void => {
        _origin.set(ox, oy, oz);
        _rayDir.set(dx, dy, dz).normalize();
        _raycaster.near = 0;
        _raycaster.far = maxRayFar;
        _raycaster.set(_origin, _rayDir);

        const hits = _raycaster.intersectObject(mesh, false);
        const hit = hits[0];
        if (!hit || !hit.face) return;

        const bPos: Vec3 = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
        const vx = bPos.x - aPos.x;
        const vy = bPos.y - aPos.y;
        const vz = bPos.z - aPos.z;
        const spanMm = Math.hypot(vx, vy, vz);
        if (spanMm < minSpanMm || spanMm > maxSpanMm) return;
        if (aPos.z - bPos.z < minDropZMm) return;

        const cosVert = (aPos.z - bPos.z) / spanMm;
        const cantDeg = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(cosVert, -1, 1)));
        if (cantDeg > maxCantDeg) return;

        _bNorm.copy(hit.face.normal).applyMatrix3(_normalMatrix).normalize().multiplyScalar(detSign);
        if (!Number.isFinite(_bNorm.x) || !Number.isFinite(_bNorm.y) || !Number.isFinite(_bNorm.z)) return;
        if (_rayDir.dot(_bNorm) >= minRayNormalDot) return;
        if (_bNorm.z < minFloorNormalZ) return;

        const bNormal: Vec3 = { x: _bNorm.x, y: _bNorm.y, z: _bNorm.z };
        if (sdf) {
            const insideD = sdf.exactSignedDistanceAt(
                bPos.x - 0.25 * bNormal.x,
                bPos.y - 0.25 * bNormal.y,
                bPos.z - 0.25 * bNormal.z,
            );
            if (!(insideD < 0)) return;
        }

        const aStandOff: Vec3 = {
            x: aPos.x + aUnit.x * standoffMm,
            y: aPos.y + aUnit.y * standoffMm,
            z: aPos.z + aUnit.z * standoffMm,
        };
        const bStandOff: Vec3 = {
            x: bPos.x + bNormal.x * standoffMm,
            y: bPos.y + bNormal.y * standoffMm,
            z: bPos.z + bNormal.z * standoffMm,
        };
        if (
            checkShortBridgeCollision(aPos, bPos, safeRadius, mesh).hit
            || checkShortBridgeCollision(aStandOff, bStandOff, safeRadius, mesh).hit
        ) {
            return;
        }

        if (isBridgeClear && !isBridgeClear(aPos, bPos, bNormal)) return;

        const tier: 0 | 1 = bNormal.z >= FLOOR_PREFERENCE_NZ ? 0 : 1;
        const candidate: ScoredLanding = { tier, spanMm, cantDeg, bPos, bNormal };
        if (isBetterLanding(candidate, best)) {
            best = candidate;
        }
    };

    const allAngles = [...anglesDeg, ...extraAnglesDeg];
    const originalMaterial = mesh.material;
    mesh.material = DOUBLE_SIDED_PROBE_MATERIAL;
    try {
        for (const offsetMm of offsetsMm) {
            const ox = aPos.x + aUnit.x * offsetMm;
            const oy = aPos.y + aUnit.y * offsetMm;
            const oz = aPos.z + aUnit.z * offsetMm;

            for (const rMm of radiiMm) {
                if (rMm === 0) {
                    evaluateRay(ox, oy, oz, 0, 0, -1);
                } else {
                    for (let k = 0; k < AZIMUTHS; k++) {
                        evaluateRay(ox + AZIMUTH_COS[k] * rMm, oy + AZIMUTH_SIN[k] * rMm, oz, 0, 0, -1);
                    }
                }
            }

            for (const deg of allAngles) {
                const rad = THREE.MathUtils.degToRad(deg);
                const sinT = Math.sin(rad);
                const cosT = Math.cos(rad);
                for (let k = 0; k < AZIMUTHS; k++) {
                    evaluateRay(ox, oy, oz, AZIMUTH_COS[k] * sinT, AZIMUTH_SIN[k] * sinT, -cosT);
                }
            }
        }
    } finally {
        mesh.material = originalMaterial;
    }

    if (!best) return null;
    const winner: ScoredLanding = best;
    return {
        bPos: winner.bPos,
        bNormal: winner.bNormal,
        spanMm: winner.spanMm,
        cantDeg: winner.cantDeg,
    };
}
