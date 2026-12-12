import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import type { SupportSettings } from '../Settings/types';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import type { TrunkBuildResult } from '../SupportTypes/Trunk/trunkBuilder';
import { modelGeometryOf } from '../autoSupport/meshStore';
import type { HorizontalCrossSection } from '../autoSupport/spikeTwigRouter';
import type { Vec3 } from '../types';
import { isPointSolidViaBvhRayParity } from './shortBridgeProbe';

const _CAP_DOWNWARD_NZ_LIMIT = Math.sin((5 * Math.PI) / 180);
const _CAP_DIHEDRAL_COS = Math.cos((125 * Math.PI) / 180);
const _ESCAPE_AZIMUTH_STEPS = 8;
const _ESCAPE_AZIMUTH_COS = Array.from({ length: _ESCAPE_AZIMUTH_STEPS }, (_, i) => Math.cos((i * Math.PI) / _ESCAPE_AZIMUTH_STEPS));
const _ESCAPE_AZIMUTH_SIN = Array.from({ length: _ESCAPE_AZIMUTH_STEPS }, (_, i) => Math.sin((i * Math.PI) / _ESCAPE_AZIMUTH_STEPS));

const _bvhInvMat = new THREE.Matrix4();
const _bvhLocalPt = new THREE.Vector3();
const _bvhWorldPt = new THREE.Vector3();
const _bvhWorldEnd = new THREE.Vector3();
const _bvhLocalEnd = new THREE.Vector3();
const _bvhLocalBox = new THREE.Box3();
const _bvhRay = new THREE.Ray();
const _bvhWA = new THREE.Vector3();
const _bvhWB = new THREE.Vector3();
const _bvhWC = new THREE.Vector3();
const _bvhClosestPt = new THREE.Vector3();
const _bvhWorldTri = new THREE.Triangle();
const _bvhEdgeAB = new THREE.Vector3();
const _bvhEdgeAC = new THREE.Vector3();
const _bvhTriNormal = new THREE.Vector3();
const _bvhHitPt = new THREE.Vector3();
const _bvhCpTarget = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
const _bvhTanNorm = new THREE.Vector3();
const _bvhTanRef = new THREE.Vector3();
const _bvhTan1 = new THREE.Vector3();
const _bvhTan2 = new THREE.Vector3();

export type EscapeMeshBvh = MeshBVH & {
    raycastFirst?: (
        ray: THREE.Ray,
        materialOrSide?: THREE.Side | THREE.Material | THREE.Material[],
        near?: number,
        far?: number,
    ) => THREE.Intersection | null;
};

export function getEscapeBvh(mesh: THREE.Mesh): {
    bvh: EscapeMeshBvh;
    geom: THREE.BufferGeometry;
    posAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
    detSign: number;
} | null {
    const geom = modelGeometryOf(mesh) as THREE.BufferGeometry & { boundsTree?: EscapeMeshBvh };
    const bvh = geom?.boundsTree;
    if (!bvh || typeof bvh.shapecast !== 'function' || typeof bvh.raycastFirst !== 'function') return null;
    const posAttr = geom.getAttribute('position');
    const det = mesh.matrixWorld.determinant();
    if (!posAttr || posAttr.count === 0 || !Number.isFinite(det) || Math.abs(det) < 1e-18) return null;
    return { bvh, geom, posAttr, detSign: det < 0 ? -1 : 1 };
}

export function closestSurfaceDistanceViaBvh(mesh: THREE.Mesh, pt: Vec3): number {
    const ctx = getEscapeBvh(mesh);
    if (!ctx || typeof ctx.bvh.closestPointToPoint !== 'function') return Infinity;
    _bvhInvMat.copy(mesh.matrixWorld).invert();
    _bvhLocalPt.set(pt.x, pt.y, pt.z).applyMatrix4(_bvhInvMat);
    _bvhCpTarget.distance = Infinity;
    _bvhCpTarget.faceIndex = -1;
    const hit = ctx.bvh.closestPointToPoint(_bvhLocalPt, _bvhCpTarget, 0, Infinity);
    if (!hit) return Infinity;
    _bvhHitPt.copy(hit.point).applyMatrix4(mesh.matrixWorld);
    return _bvhHitPt.distanceTo(_bvhWorldPt.set(pt.x, pt.y, pt.z));
}

function measureBvhHalfReach(
    ctx: NonNullable<ReturnType<typeof getEscapeBvh>>,
    mesh: THREE.Mesh,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    reachMm: number,
): { halfReachMm: number; exited: boolean } {
    const raycastFirst = ctx.bvh.raycastFirst!;
    _bvhWorldPt.set(ox, oy, oz);
    _bvhRay.origin.copy(_bvhWorldPt).applyMatrix4(_bvhInvMat);
    _bvhWorldEnd.set(ox + dx * reachMm, oy + dy * reachMm, oz + dz * reachMm);
    _bvhLocalEnd.copy(_bvhWorldEnd).applyMatrix4(_bvhInvMat);
    _bvhRay.direction.subVectors(_bvhLocalEnd, _bvhRay.origin);
    const farLocal = _bvhRay.direction.length();
    if (!(farLocal > 1e-12)) return { halfReachMm: 0, exited: true };
    _bvhRay.direction.multiplyScalar(1 / farLocal);

    const worldDirLen = Math.hypot(dx, dy, dz);
    const uwx = dx / worldDirLen;
    const uwy = dy / worldDirLen;
    const uwz = dz / worldDirLen;

    let depth = 1;
    let curNear = farLocal * (1e-4 / reachMm);
    const stepEps = Math.max(1e-6, farLocal * 1e-4);

    for (let iter = 0; iter < 4 && curNear < farLocal; iter++) {
        const hit = raycastFirst.call(ctx.bvh, _bvhRay, THREE.DoubleSide, curNear, farLocal);
        if (!hit) break;
        if (hit.face) {
            _bvhWA.fromBufferAttribute(ctx.posAttr, hit.face.a).applyMatrix4(mesh.matrixWorld);
            _bvhWB.fromBufferAttribute(ctx.posAttr, hit.face.b).applyMatrix4(mesh.matrixWorld);
            _bvhWC.fromBufferAttribute(ctx.posAttr, hit.face.c).applyMatrix4(mesh.matrixWorld);
            _bvhEdgeAB.subVectors(_bvhWB, _bvhWA);
            _bvhEdgeAC.subVectors(_bvhWC, _bvhWA);
            _bvhTriNormal.crossVectors(_bvhEdgeAB, _bvhEdgeAC);
            const crossLenSq = _bvhTriNormal.lengthSq();
            if (Number.isFinite(crossLenSq) && crossLenSq > 1e-24) {
                _bvhTriNormal.multiplyScalar(ctx.detSign / Math.sqrt(crossLenSq));
                const dot = _bvhTriNormal.x * uwx + _bvhTriNormal.y * uwy + _bvhTriNormal.z * uwz;
                if (dot > 1e-4) {
                    depth -= 1;
                    if (depth <= 0) {
                        const distMm = _bvhHitPt.copy(hit.point).applyMatrix4(mesh.matrixWorld).distanceTo(_bvhWorldPt);
                        return { halfReachMm: Math.min(reachMm, distMm), exited: true };
                    }
                } else if (dot < -1e-4) {
                    depth += 1;
                }
            }
        }
        curNear = hit.distance + stepEps;
    }

    return { halfReachMm: reachMm, exited: false };
}

export function measureBvhHorizontalCrossSectionAtZ(
    mesh: THREE.Mesh,
    x: number,
    y: number,
    z: number,
    reachMm: number = 1.8,
): HorizontalCrossSection | null {
    if (!isPointSolidViaBvhRayParity(mesh, { x, y, z })) return null;
    const ctx = getEscapeBvh(mesh);
    if (!ctx) return null;
    _bvhInvMat.copy(mesh.matrixWorld).invert();

    let minSpanMm = 2 * reachMm;
    let maxSpanMm = 0;
    let minHalfReachMm = reachMm;
    let saturatedHalfAxes = 0;

    for (let axis = 0; axis < _ESCAPE_AZIMUTH_STEPS; axis++) {
        const tx = _ESCAPE_AZIMUTH_COS[axis];
        const ty = _ESCAPE_AZIMUTH_SIN[axis];
        let spanMm = 0;
        for (let sign = 1; sign >= -1; sign -= 2) {
            const { halfReachMm, exited } = measureBvhHalfReach(
                ctx,
                mesh,
                x,
                y,
                z,
                tx * sign,
                ty * sign,
                0,
                reachMm,
            );
            if (!exited) saturatedHalfAxes += 1;
            if (halfReachMm < minHalfReachMm) minHalfReachMm = halfReachMm;
            spanMm += halfReachMm;
        }
        if (spanMm < minSpanMm) minSpanMm = spanMm;
        if (spanMm > maxSpanMm) maxSpanMm = spanMm;
    }

    const clampedMin = Math.max(0, minSpanMm);
    const clampedMax = Math.max(0, maxSpanMm);
    return {
        minSpanMm: clampedMin,
        maxSpanMm: clampedMax,
        minHalfReachMm: Math.max(0, minHalfReachMm),
        areaEstMm2: (Math.PI / 4) * clampedMin * clampedMax,
        saturatedHalfAxes,
    };
}

export function measureBvhTangentBoundsMm(
    mesh: THREE.Mesh,
    x: number,
    y: number,
    z: number,
    normal: Vec3,
    reachMm: number = 0.50,
): { minSpanMm: number; maxSpanMm: number } | null {
    _bvhTanNorm.set(normal.x, normal.y, normal.z);
    if (_bvhTanNorm.lengthSq() < 1e-12) _bvhTanNorm.set(0, 0, -1);
    else _bvhTanNorm.normalize();

    const probeX = x - _bvhTanNorm.x * 0.05;
    const probeY = y - _bvhTanNorm.y * 0.05;
    const probeZ = z - _bvhTanNorm.z * 0.05;
    if (!isPointSolidViaBvhRayParity(mesh, { x: probeX, y: probeY, z: probeZ })) return null;

    const ctx = getEscapeBvh(mesh);
    if (!ctx) return null;
    _bvhInvMat.copy(mesh.matrixWorld).invert();

    _bvhTanRef.set(0, 0, 1);
    if (Math.abs(_bvhTanNorm.z) > 0.9) _bvhTanRef.set(1, 0, 0);
    _bvhTan1.crossVectors(_bvhTanNorm, _bvhTanRef).normalize();
    _bvhTan2.crossVectors(_bvhTanNorm, _bvhTan1).normalize();

    let minSpanMm = 2 * reachMm;
    let maxSpanMm = 0;

    for (let axis = 0; axis < _ESCAPE_AZIMUTH_STEPS; axis++) {
        const ca = _ESCAPE_AZIMUTH_COS[axis];
        const sa = _ESCAPE_AZIMUTH_SIN[axis];
        const tx = _bvhTan1.x * ca + _bvhTan2.x * sa;
        const ty = _bvhTan1.y * ca + _bvhTan2.y * sa;
        const tz = _bvhTan1.z * ca + _bvhTan2.z * sa;
        let spanMm = 0;
        for (let sign = 1; sign >= -1; sign -= 2) {
            const { halfReachMm } = measureBvhHalfReach(
                ctx,
                mesh,
                probeX,
                probeY,
                probeZ,
                tx * sign,
                ty * sign,
                tz * sign,
                reachMm,
            );
            spanMm += halfReachMm;
        }
        if (spanMm < minSpanMm) minSpanMm = spanMm;
        if (spanMm > maxSpanMm) maxSpanMm = spanMm;
    }

    return {
        minSpanMm: Math.max(0, minSpanMm),
        maxSpanMm: Math.max(0, maxSpanMm),
    };
}

export function findLowestDownwardCapPointWithinRadius(
    mesh: THREE.Mesh,
    tipPos: Vec3,
    rCap: number,
): Vec3 | null {
    const ctx = getEscapeBvh(mesh);
    if (!ctx) return null;
    _bvhInvMat.copy(mesh.matrixWorld).invert();
    _bvhWorldPt.set(tipPos.x, tipPos.y, tipPos.z);
    _bvhLocalPt.copy(_bvhWorldPt).applyMatrix4(_bvhInvMat);
    const e = _bvhInvMat.elements;
    const hx = rCap * Math.hypot(e[0], e[4], e[8]);
    const hy = rCap * Math.hypot(e[1], e[5], e[9]);
    const hz = rCap * Math.hypot(e[2], e[6], e[10]);
    _bvhLocalBox.min.set(_bvhLocalPt.x - hx, _bvhLocalPt.y - hy, _bvhLocalPt.z - hz);
    _bvhLocalBox.max.set(_bvhLocalPt.x + hx, _bvhLocalPt.y + hy, _bvhLocalPt.z + hz);

    const rCapSq = rCap * rCap;
    let bestZ = Infinity;
    let bestX = tipPos.x;
    let bestY = tipPos.y;
    let found = false;

    const consider = (pt: THREE.Vector3): void => {
        if (pt.distanceToSquared(_bvhWorldPt) > rCapSq) return;
        if (pt.z < bestZ) {
            bestZ = pt.z;
            bestX = pt.x;
            bestY = pt.y;
            found = true;
        }
    };

    ctx.bvh.shapecast({
        intersectsBounds: (box: THREE.Box3) => _bvhLocalBox.intersectsBox(box),
        intersectsTriangle: (tri) => {
            _bvhWA.copy(tri.a).applyMatrix4(mesh.matrixWorld);
            _bvhWB.copy(tri.b).applyMatrix4(mesh.matrixWorld);
            _bvhWC.copy(tri.c).applyMatrix4(mesh.matrixWorld);
            _bvhWorldTri.set(_bvhWA, _bvhWB, _bvhWC);
            _bvhWorldTri.closestPointToPoint(_bvhWorldPt, _bvhClosestPt);
            if (_bvhClosestPt.distanceToSquared(_bvhWorldPt) > rCapSq) return false;

            _bvhEdgeAB.subVectors(_bvhWB, _bvhWA);
            _bvhEdgeAC.subVectors(_bvhWC, _bvhWA);
            _bvhTriNormal.crossVectors(_bvhEdgeAB, _bvhEdgeAC);
            const crossLenSq = _bvhTriNormal.lengthSq();
            if (!Number.isFinite(crossLenSq) || crossLenSq <= 1e-24) return false;
            _bvhTriNormal.multiplyScalar(ctx.detSign / Math.sqrt(crossLenSq));
            if (_bvhTriNormal.z > _CAP_DOWNWARD_NZ_LIMIT || -_bvhTriNormal.z < _CAP_DIHEDRAL_COS) {
                return false;
            }

            consider(_bvhClosestPt);
            consider(_bvhWA);
            consider(_bvhWB);
            consider(_bvhWC);
            return false;
        },
    });

    return found ? { x: bestX, y: bestY, z: bestZ } : null;
}

export function isColdRescuedTrunkClearViaBvh(
    trunkBuild: TrunkBuildResult,
    mesh: THREE.Mesh,
    settings: SupportSettings,
): boolean {
    const ctx = getEscapeBvh(mesh);
    if (!ctx) return false;
    const raycastFirst = ctx.bvh.raycastFirst!;
    _bvhInvMat.copy(mesh.matrixWorld).invert();

    const cone = trunkBuild.trunk.contactCone;
    const socketPos = cone ? getFinalSocketPosition(cone) : trunkBuild.route.socketPos;
    if (isPointSolidViaBvhRayParity(mesh, socketPos)) return false;

    const rootsTopZ = settings.roots.diskHeightMm + settings.roots.coneHeightMm;
    const columnRadius = settings.shaft.diameterMm / 2 + 0.48;
    const rootsRadius = settings.roots.diameterMm / 2;

    const castVerticalDown = (x: number, y: number, topZ: number, bottomZ: number): boolean => {
        if (topZ <= bottomZ + 0.05) return false;
        _bvhWorldPt.set(x, y, topZ);
        _bvhRay.origin.copy(_bvhWorldPt).applyMatrix4(_bvhInvMat);
        _bvhWorldEnd.set(x, y, bottomZ);
        _bvhLocalEnd.copy(_bvhWorldEnd).applyMatrix4(_bvhInvMat);
        _bvhRay.direction.subVectors(_bvhLocalEnd, _bvhRay.origin);
        const farLocal = _bvhRay.direction.length();
        if (!(farLocal > 1e-12)) return false;
        _bvhRay.direction.multiplyScalar(1 / farLocal);
        return raycastFirst.call(ctx.bvh, _bvhRay, THREE.DoubleSide, 0, farLocal) !== null;
    };

    const colTopZ = socketPos.z - 0.15;
    if (castVerticalDown(socketPos.x, socketPos.y, colTopZ, 0.05)) return false;

    const CARDINAL = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
    ] as const;
    for (const [ux, uy] of CARDINAL) {
        if (castVerticalDown(socketPos.x + ux * columnRadius, socketPos.y + uy * columnRadius, colTopZ, rootsTopZ)) {
            return false;
        }
        if (castVerticalDown(socketPos.x + ux * rootsRadius, socketPos.y + uy * rootsRadius, rootsTopZ, 0.05)) {
            return false;
        }
    }

    return true;
}
