import { useCallback, useState, useEffect, useRef } from 'react';
import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { addKnot, addRoot, addSupportEntityWithHistory, asOneSupportEdit, getSnapshot, updateKnot } from '../../state';
import { addAction } from '../../history/actionTypes';
import { useInteractionStatus } from '../../interaction/useInteractionStatus';
import { getSupportNavigationActive } from '../../interaction/navigationActiveStore';
import { buildTrunkData, type TrunkBuildResult } from './trunkBuilder';
import { computeAndApplySupportDiameterProfile } from './TrunkReplacement';
import { supportDataForEntity, type SupportData } from '../../rendering/SupportBuilder';
import { markPlacementSurface, markSupportDataPlacementSurface, type PlacementSurface } from '../../PlacementLogic/placementSurface';
import type { ContactCone, ContactDiskProfile, SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import { recomputeContactConeForMovedDisk } from '../../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import type { ContactDisk, LimitationCode, Segment, Vec3, WarningCode } from '../../types';
import { calculateRawWorldNormal, calculateSmoothedNormal } from '../../PlacementLogic/PlacementUtils';
import { getSettings } from '../../Settings/state';
import type { SupportSettings } from '../../Settings/types';
import { decideGridPlacement } from '../../PlacementLogic/Grid';
import { cascadeExtras, contactEndpointsFor, getSupportTypeDescriptor, bridgeMayLandSideways, buildContactBridge, buildContactOverride, resolveSupportTypeIdOf, selectTypeForPlacement, type SupportOriginId, type SupportTypeId, updateSupportEntity } from '../../supportTypeRegistry';
import { clearSupportSelection } from '../../interaction/shared/selection/selectionController';
import { isContactDiskHudInteractionActive, shouldSuppressContactDiskHudPlacementCommit } from '../../SupportPrimitives/ContactDisk/contactDiskHudInteraction';
import { perfMark, perfMeasureWithSpike, perfEndFrame } from '../../PlacementLogic/Pathfinding/pathfindingPerf';

import { isShaftBlocked } from '../../PlacementLogic/CollisionAvoidance';
import { checkShaftCollision, checkShortBridgeCollision } from '../../PlacementLogic/CollisionUtils';
import { resolveConeAxisPolicy } from '../../PlacementLogic/ConeAxisPolicy';
import { isContactConeFrustumClearOnMesh } from '../../PlacementLogic/contactConeInvariant';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import {
    computeThinWallMaxSafePenetrationMm,
    extractSphericalCapDescriptor,
    type SphericalCapDescriptor,
} from '../../PlacementLogic/PlacementNormalSynthesis';
import { isPointSolidViaBvhRayParity, probeAngledShortBridge } from '../../PlacementLogic/shortBridgeProbe';
import { modelGeometryOf } from '../../autoSupport/meshStore';
import {
    measureHorizontalCrossSectionAtZ,
    measureLocalFreeWidthBoundsMm,
    type HorizontalCrossSection,
} from '../../autoSupport/spikeTwigRouter';
import { trunkHasUnstableDiagonal } from '../../autoSupport/treeSynthesis';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { getSupportPathfindingDebugEnabled, setSupportPathfindingDebugSnapshot } from '../../PlacementLogic/Pathfinding/pathfindingDebugState';

/**
 * Re-solve a host whose diameter is derived from what it carries, after one of
 * its members was added. Returns the undo payload for that repair.
 *
 * The profile function is the trunk's: trunk is the only type that derives its
 * diameter this way, which is what `recomputesDiameterFromAttachments` declares.
 * A host of another type would need its own here.
 */
function repairHostDiameter(host: { typeId: SupportTypeId; id: string }): Record<string, unknown> | null {
    const snapshotAfterAdd = getSnapshot();
    const collection = snapshotAfterAdd[getSupportTypeDescriptor(host.typeId).location.key] as unknown;
    const hostEntity = (collection as Record<string, unknown>)[host.id];
    if (!hostEntity) return null;

    const applied = computeAndApplySupportDiameterProfile(snapshotAfterAdd, host.id);
    if (!applied) return null;

    for (const update of applied.knotUpdates) updateKnot(update.after);
    updateSupportEntity(host.typeId, applied.trunk);
    return {
        hostUpdate: {
            typeId: host.typeId,
            before: hostEntity as { id: string },
            after: applied.trunk as unknown as { id: string },
        },
        knotUpdates: applied.knotUpdates,
    };
}

// ---------------------------------------------------------------------------
// Cavity stick & manual escape helpers (pure module scope for React Compiler)
// ---------------------------------------------------------------------------

const _cavityRaycaster = new THREE.Raycaster();
const _downDir = new THREE.Vector3(0, 0, -1);
export const CAVITY_PREVIEW_CACHE_NARROW_POS_EPSILON_MM = 0.15;
export const CAVITY_PREVIEW_CACHE_BROAD_POS_EPSILON_MM = 0.50;
const CAVITY_PREVIEW_CACHE_NORMAL_DOT_MIN = 0.99;
const CAVITY_PREVIEW_CACHE_MISS_MAX_AGE_MS = 220;

const _DOWNWARD_AXIS: Readonly<Vec3> = { x: 0, y: 0, z: -1 };
const _CAP_DOWNWARD_NZ_LIMIT = Math.sin((5 * Math.PI) / 180);
const _CAP_DIHEDRAL_COS = Math.cos((125 * Math.PI) / 180);
const _ESCAPE_AZIMUTH_STEPS = 8;
const _ESCAPE_AZIMUTH_COS = Array.from({ length: _ESCAPE_AZIMUTH_STEPS }, (_, i) => Math.cos((i * Math.PI) / _ESCAPE_AZIMUTH_STEPS));
const _ESCAPE_AZIMUTH_SIN = Array.from({ length: _ESCAPE_AZIMUTH_STEPS }, (_, i) => Math.sin((i * Math.PI) / _ESCAPE_AZIMUTH_STEPS));
const _escapeCapScratch: SphericalCapDescriptor = {
    nMean: new THREE.Vector3(),
    thetaSpreadRad: 0,
    rimSlackRad: 0,
    thetaCapRad: 0,
    coneAngleLimitRad: Math.PI / 4,
    concavityRatio: 0,
    isConcave: false,
    capRadiusMm: 0.45,
    downwardTriCount: 0,
};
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

type EscapeMeshBvh = MeshBVH & {
    raycastFirst?: (
        ray: THREE.Ray,
        materialOrSide?: THREE.Side | THREE.Material | THREE.Material[],
        near?: number,
        far?: number,
    ) => THREE.Intersection | null;
};

export type ManualCavityBridgeMode = 'auto' | 'manualBroadCavity' | 'manualNarrowEscape';

export interface BuildCavityBridgeOptions {
    mode?: ManualCavityBridgeMode;
    isPreview?: boolean;
    probeNormal?: Vec3;
    wasGrazedSteepFlank?: boolean;
    residualFlankCapMm?: number;
    /** Active trunk shaft ceiling: Stick bridges never exceed this diameter. */
    maxShaftDiameterMm?: number;
}

function getEscapeBvh(mesh: THREE.Mesh): {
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

function closestSurfaceDistanceViaBvh(mesh: THREE.Mesh, pt: Vec3): number {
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

function measureBvhHorizontalCrossSectionAtZ(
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

function measureBvhTangentBoundsMm(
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

function findLowestDownwardCapPointWithinRadius(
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

function rejectBossOrCapeHemSlice50(slice50: HorizontalCrossSection): boolean {
    return (
        slice50.saturatedHalfAxes >= 14
        || slice50.minHalfReachMm > 0.55
        || slice50.maxSpanMm > 1.20
        || (
            slice50.saturatedHalfAxes < 6
            && (slice50.minSpanMm > 0.75 || slice50.areaEstMm2 > 0.50)
        )
    );
}

function evaluateNarrowG2AndCrossSection(
    mesh: THREE.Mesh,
    anchorPos: Vec3,
    capNMean: Vec3,
    isPreview: boolean,
): boolean {
    const useWarmSdf = hasWarmSDFCache(mesh) || !isPreview;
    const sdf = useWarmSdf ? getOrCreateSDFCache(mesh) : null;
    if (sdf) sdf.refreshMatrix();

    const airPt: Vec3 = {
        x: anchorPos.x + 0.30 * capNMean.x,
        y: anchorPos.y + 0.30 * capNMean.y,
        z: anchorPos.z + 0.30 * capNMean.z,
    };
    const isSolid = (pt: Vec3): boolean => (
        sdf
            ? sdf.exactSignedDistanceAt(pt.x, pt.y, pt.z) < 0
            : isPointSolidViaBvhRayParity(mesh, pt)
    );
    if (sdf) {
        if (!(sdf.exactSignedDistanceAt(airPt.x, airPt.y, airPt.z) > 0.05)) return false;
    } else {
        if (isPointSolidViaBvhRayParity(mesh, airPt)) return false;
        if (!(closestSurfaceDistanceViaBvh(mesh, airPt) > 0.05)) return false;
    }

    const rawDirX = -capNMean.z > 0.25 ? -capNMean.x : 0;
    const rawDirY = -capNMean.z > 0.25 ? -capNMean.y : 0;
    const rawDirZ = -capNMean.z > 0.25 ? -capNMean.z : 1;
    const rawLen = Math.hypot(rawDirX, rawDirY, rawDirZ) || 1;
    const primaryDir: Vec3 = { x: rawDirX / rawLen, y: rawDirY / rawLen, z: rawDirZ / rawLen };
    let probeDir: Vec3 = primaryDir;

    const primaryCore50: Vec3 = {
        x: anchorPos.x + primaryDir.x * 0.50,
        y: anchorPos.y + primaryDir.y * 0.50,
        z: anchorPos.z + primaryDir.z * 0.50,
    };
    if (!isSolid(primaryCore50)) {
        // When a tilted narrow spike leans farther than its half-angle, the apex
        // cap normal can still point near -Z while the spire centerline shifts
        // laterally by ~0.15-0.30 mm at dz = +0.50 mm. Scan a tight 0.24 mm ring
        // at dz = +0.50 mm to recover the true spire axis before rejecting.
        const SLICE50_RING_MM = 0.24;
        const SLICE50_RING_DIRS: ReadonlyArray<readonly [number, number]> = [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
            [Math.SQRT1_2, Math.SQRT1_2],
            [-Math.SQRT1_2, Math.SQRT1_2],
            [Math.SQRT1_2, -Math.SQRT1_2],
            [-Math.SQRT1_2, -Math.SQRT1_2],
        ];
        let foundDir: Vec3 | null = null;
        const centerPt: Vec3 = { x: anchorPos.x, y: anchorPos.y, z: anchorPos.z + 0.50 };
        if (isSolid(centerPt)) {
            foundDir = { x: 0, y: 0, z: 1 };
        } else {
            for (const [ux, uy] of SLICE50_RING_DIRS) {
                const cand: Vec3 = {
                    x: anchorPos.x + ux * SLICE50_RING_MM,
                    y: anchorPos.y + uy * SLICE50_RING_MM,
                    z: anchorPos.z + 0.50,
                };
                if (isSolid(cand)) {
                    const dx = cand.x - anchorPos.x;
                    const dy = cand.y - anchorPos.y;
                    const dz = cand.z - anchorPos.z;
                    const len = Math.hypot(dx, dy, dz) || 1;
                    foundDir = { x: dx / len, y: dy / len, z: dz / len };
                    break;
                }
            }
        }
        if (!foundDir) return false;
        probeDir = foundDir;
    }

    const core50Step = probeDir === primaryDir ? 0.50 : (0.50 / Math.max(0.5, probeDir.z));
    const core100Step = probeDir === primaryDir ? 1.00 : (1.00 / Math.max(0.5, probeDir.z));
    const core50Pt: Vec3 = {
        x: anchorPos.x + probeDir.x * core50Step,
        y: anchorPos.y + probeDir.y * core50Step,
        z: anchorPos.z + probeDir.z * core50Step,
    };
    const core100Pt: Vec3 = {
        x: anchorPos.x + probeDir.x * core100Step,
        y: anchorPos.y + probeDir.y * core100Step,
        z: anchorPos.z + probeDir.z * core100Step,
    };
    const slice50Z = core50Pt.z;
    const slice100Z = core100Pt.z;
    const boundsNormal: Vec3 = probeDir === primaryDir
        ? capNMean
        : { x: -probeDir.x, y: -probeDir.y, z: -probeDir.z };

    if (sdf) {
        const bounds = measureLocalFreeWidthBoundsMm(sdf, anchorPos.x, anchorPos.y, anchorPos.z, boundsNormal, 0.50);
        if (bounds.minSpanMm > 0.65) return false;

        const slice50 = measureHorizontalCrossSectionAtZ(sdf, core50Pt.x, core50Pt.y, slice50Z, 1.8);
        if (rejectBossOrCapeHemSlice50(slice50)) return false;

        if (sdf.exactSignedDistanceAt(core100Pt.x, core100Pt.y, core100Pt.z) < 0) {
            const slice100 = measureHorizontalCrossSectionAtZ(sdf, core100Pt.x, core100Pt.y, slice100Z, 1.8);
            const narrowToBulkMerge = slice50.saturatedHalfAxes < 10 && slice50.minSpanMm <= 0.85;
            if (slice100.saturatedHalfAxes >= 14) {
                if (!narrowToBulkMerge) return false;
            } else if (
                slice100.minHalfReachMm > 0.80
                || (
                    slice100.saturatedHalfAxes < 6
                    && (slice100.minSpanMm > 1.05 || slice100.maxSpanMm > 1.50 || slice100.areaEstMm2 > 1.15)
                )
            ) {
                return false;
            }
        }
        return true;
    }

    const bvhBounds = measureBvhTangentBoundsMm(mesh, anchorPos.x, anchorPos.y, anchorPos.z, boundsNormal, 0.50);
    if (bvhBounds && bvhBounds.minSpanMm > 0.65) return false;

    const slice50 = measureBvhHorizontalCrossSectionAtZ(mesh, core50Pt.x, core50Pt.y, slice50Z, 1.8);
    if (!slice50 || rejectBossOrCapeHemSlice50(slice50)) return false;

    if (isPointSolidViaBvhRayParity(mesh, core100Pt)) {
        const slice100 = measureBvhHorizontalCrossSectionAtZ(mesh, core100Pt.x, core100Pt.y, slice100Z, 1.8);
        if (!slice100) return false;
        const narrowToBulkMerge = slice50.saturatedHalfAxes < 10 && slice50.minSpanMm <= 0.85;
        if (slice100.saturatedHalfAxes >= 14) {
            if (!narrowToBulkMerge) return false;
        } else if (
            slice100.minHalfReachMm > 0.80
            || (
                slice100.saturatedHalfAxes < 6
                && (slice100.minSpanMm > 1.05 || slice100.maxSpanMm > 1.50 || slice100.areaEstMm2 > 1.15)
            )
        ) {
            return false;
        }
    }

    return true;
}

export function resolveGrazedDownwardApexNormal(
    mesh: THREE.Mesh,
    hit: THREE.Intersection | null,
    tipPos: Vec3,
    tipNormal: Vec3,
    settings: SupportSettings,
    isPreview: boolean = false,
): { apexPos: Vec3; apexNormal: Vec3; residualFlankCapMm?: number } | null {
    const rawNormal = hit ? calculateRawWorldNormal(hit) : tipNormal;
    if (rawNormal.z > 0.20 || tipNormal.z > 0.20) return null;

    const contactRadiusMm = Math.max(0.05, (settings.tip.contactDiameterMm ?? 0.4) * 0.5);
    const cap = extractSphericalCapDescriptor(mesh, tipPos, _DOWNWARD_AXIS, contactRadiusMm, 0, _escapeCapScratch);
    if (cap.downwardTriCount < 2 || cap.nMean.z > -0.35 || cap.isConcave) return null;

    const rCap = Math.max(0.45, 1.5 * Math.max(0.1, 2 * contactRadiusMm));
    const apexPos = findLowestDownwardCapPointWithinRadius(mesh, tipPos, rCap) ?? tipPos;
    const apexCap = (
        Math.abs(apexPos.x - tipPos.x) > 1e-4
        || Math.abs(apexPos.y - tipPos.y) > 1e-4
        || Math.abs(apexPos.z - tipPos.z) > 1e-4
    )
        ? extractSphericalCapDescriptor(mesh, apexPos, _DOWNWARD_AXIS, contactRadiusMm, 0, _escapeCapScratch)
        : cap;
    if (apexCap.downwardTriCount < 2 || apexCap.nMean.z > -0.35 || apexCap.isConcave) return null;
    const apexNormal: Vec3 = { x: apexCap.nMean.x, y: apexCap.nMean.y, z: apexCap.nMean.z };

    if (!evaluateNarrowG2AndCrossSection(mesh, apexPos, apexNormal, isPreview)) return null;

    const residualFlankCapMm = computeThinWallMaxSafePenetrationMm(mesh, tipPos, rawNormal, 0.85);
    return {
        apexPos,
        apexNormal,
        ...(typeof residualFlankCapMm === 'number' ? { residualFlankCapMm } : {}),
    };
}

export function classifyLocalNarrowEscapeFeature(
    mesh: THREE.Mesh,
    tipPos: Vec3,
    tipNormal: Vec3,
    settings: SupportSettings,
    isPreview: boolean = false,
): { isNarrowFeature: boolean; probeNormal: Vec3 } {
    if (tipNormal.z > 0.20) {
        return { isNarrowFeature: false, probeNormal: tipNormal };
    }

    const contactRadiusMm = Math.max(0.05, (settings.tip.contactDiameterMm ?? 0.4) * 0.5);
    const cap = extractSphericalCapDescriptor(mesh, tipPos, _DOWNWARD_AXIS, contactRadiusMm, 0, _escapeCapScratch);
    if (cap.downwardTriCount < 2 || cap.nMean.z > -0.35 || cap.isConcave) {
        return { isNarrowFeature: false, probeNormal: tipNormal };
    }

    const capNormal: Vec3 = { x: cap.nMean.x, y: cap.nMean.y, z: cap.nMean.z };
    if (!evaluateNarrowG2AndCrossSection(mesh, tipPos, capNormal, isPreview)) {
        return { isNarrowFeature: false, probeNormal: tipNormal };
    }

    const probeNormal = (cap.downwardTriCount >= 3 && cap.nMean.z <= -0.50) ? capNormal : tipNormal;
    return { isNarrowFeature: true, probeNormal };
}

export function isRoutedTrunkUnstableForManualEscape(
    result: TrunkBuildResult,
    settings: SupportSettings,
): boolean {
    if (result.error || result.route.kind !== 'routed') return false;
    const isGridMode = Boolean(settings.grid?.enabled && settings.grid.spacingMm > 0);
    const baseMaxAngleDeg = isGridMode
        ? Math.max(0, Math.min(90, 90 - (settings.grid.minBranchAngleDeg ?? 45)))
        : (settings.shaft.maxAngleDeg ?? 45);
    return trunkHasUnstableDiagonal(result.trunk, result.root, baseMaxAngleDeg);
}

function isColdRescuedTrunkClearViaBvh(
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

function clampConeMaxSafePenetration(
    cone: ContactCone,
    edgeSafeguardsEnabled: boolean,
    residualFlankCapMm?: number,
): void {
    if (!edgeSafeguardsEnabled) {
        if ('maxSafePenetrationMm' in cone.profile) {
            const rest = { ...cone.profile };
            delete rest.maxSafePenetrationMm;
            cone.profile = rest as SupportTipProfile;
        }
        return;
    }
    if (typeof residualFlankCapMm === 'number') {
        const existing = cone.profile.maxSafePenetrationMm;
        const clamped = typeof existing === 'number' ? Math.min(existing, residualFlankCapMm) : residualFlankCapMm;
        cone.profile = { ...cone.profile, maxSafePenetrationMm: clamped };
    }
}

function applyManualBridgeEdgeSafeguards(
    kind: SupportTypeId,
    entity: BridgingEntity,
    aPos: Vec3,
    edgeSafeguardsEnabled: boolean,
    residualFlankCapMm?: number,
    coldStickMesh?: THREE.Mesh,
): void {
    const record = entity as unknown as Record<string, ContactDisk | ContactCone | undefined>;
    const endpoints: Array<ContactDisk | ContactCone> = [];
    for (const { field } of contactEndpointsFor(kind)) {
        const ep = record[field];
        if (ep) endpoints.push(ep);
    }
    if (endpoints.length === 0) return;

    if (!edgeSafeguardsEnabled) {
        for (const ep of endpoints) {
            if ('maxSafePenetrationMm' in ep.profile) {
                const rest = { ...ep.profile };
                delete rest.maxSafePenetrationMm;
                ep.profile = rest as ContactDiskProfile & SupportTipProfile;
            }
        }
        return;
    }

    if (coldStickMesh) {
        for (const ep of endpoints) {
            const normal = 'normal' in ep ? (ep.surfaceNormal ?? ep.normal) : ep.surfaceNormal;
            const cap = computeThinWallMaxSafePenetrationMm(coldStickMesh, ep.pos, normal);
            if (typeof cap === 'number') {
                ep.profile = { ...ep.profile, maxSafePenetrationMm: cap } as ContactDiskProfile & SupportTipProfile;
            }
        }
    }

    if (typeof residualFlankCapMm === 'number') {
        let closestEp = endpoints[0];
        let bestDistSq = Infinity;
        for (const ep of endpoints) {
            const dx = ep.pos.x - aPos.x;
            const dy = ep.pos.y - aPos.y;
            const dz = ep.pos.z - aPos.z;
            const dSq = dx * dx + dy * dy + dz * dz;
            if (dSq < bestDistSq) {
                bestDistSq = dSq;
                closestEp = ep;
            }
        }
        const existing = closestEp.profile.maxSafePenetrationMm;
        const clamped = typeof existing === 'number'
            ? Math.min(existing, residualFlankCapMm)
            : residualFlankCapMm;
        closestEp.profile = {
            ...closestEp.profile,
            maxSafePenetrationMm: clamped,
        } as ContactDiskProfile & SupportTipProfile;
    }
}

function getPlacementSurfaceFromHit(hit: THREE.Intersection | null): PlacementSurface | undefined {
    return hit?.object?.userData?.supportPlacementSurface === 'interior' ? 'interior' : undefined;
}

/** The build's own trunk, marked with the surface it was placed against. */
function markTrunkBuildPlacementSurface<T extends ReturnType<typeof buildTrunkData>>(build: T, surface?: PlacementSurface): T {
    if (!surface) return build;
    // The trunk the builder just returned is stamped with its type, so the
    // contact fields to mark come off the entity rather than a name here.
    const typeId = resolveSupportTypeIdOf(build.trunk);
    if (!typeId) return build;
    return {
        ...build,
        trunk: markPlacementSurface(typeId, build.trunk, surface),
        supportData: markSupportDataPlacementSurface(build.supportData, surface),
    } as T;
}

/** A bridge always has a shaft; which contacts hang off it is declared. */
type BridgingEntity = { id: string; segments: Segment[] };

/**
 * When A* stagnates (tip is inside a closed cavity), attempt to find the
 * cavity floor by raycasting straight down and bridge the two contacts.
 *
 * Which type bridges them is the registry's call, by contact span -- the
 * result carries whichever it chose, plus a SupportData preview. Null when
 * no lower surface is found, or the bridge is not worth placing.
 */
export function buildCavityBridge(
    tipPos: { x: number; y: number; z: number },
    tipNormal: { x: number; y: number; z: number },
    modelId: string,
    mesh: THREE.Mesh,
    sizing?: {
        tipContactDiameterMm: number;
        shaftDiameterMm: number;
        maxShaftDiameterMm?: number;
        origin?: SupportOriginId;
    },
    options?: BuildCavityBridgeOptions,
): { kind: SupportTypeId; supportData: SupportData; entity: BridgingEntity } | null {
    const mode: ManualCavityBridgeMode = options?.mode ?? 'auto';
    const settings = getSettings();
    const cutoff = settings.meshToMesh?.stickVsTwigCutoffMm ?? 5;
    const BELOW_EPS_MM = 0.1;
    const FLOOR_Z_MIN = 0.35;
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);

    type Candidate = { hit: THREE.Intersection; normal: THREE.Vector3 };
    const MAX_HIT_SCAN = 64;

    // Auto parity path: keeps shallow cavity gap bridging while using auto mode semantics.
    if (mode === 'auto') {
        const NEAR_RADII_MM = [0, 0.75, 1.5, 2.25] as const;
        const twigReachRadii = Array.from(
            { length: Math.max(0, Math.floor(cutoff / 0.75)) },
            (_, i) => 0.75 * (i + 1),
        ).filter((r) => r > NEAR_RADII_MM[NEAR_RADII_MM.length - 1]);

        const tryBuildBridge = (
            offsetMm: number,
            zNudgeMm: number,
            maxSpanMm: number,
            shortMarginMm: number,
        ): { kind: SupportTypeId; supportData: SupportData; entity: BridgingEntity } | null => {
            const baseOrigin = new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z)
                .addScaledVector(new THREE.Vector3(tipNormal.x, tipNormal.y, tipNormal.z), offsetMm);
            baseOrigin.z -= zNudgeMm;

            const scanDown = (ox: number, oy: number): { floor: Candidate | null; first: Candidate | null } => {
                _cavityRaycaster.set(new THREE.Vector3(ox, oy, baseOrigin.z), _downDir);
                const hits = _cavityRaycaster.intersectObject(mesh, false);

                let floor: Candidate | null = null;
                let first: Candidate | null = null;
                let scanned = 0;
                for (const h of hits) {
                    scanned += 1;
                    if (scanned > MAX_HIT_SCAN) break;
                    if (h.point.z >= tipPos.z - BELOW_EPS_MM) continue;
                    if (!h.face) continue;
                    const n = h.face.normal.clone().applyNormalMatrix(normalMatrix).normalize();
                    const candidate = { hit: h, normal: n };
                    if (!first) first = candidate;
                    if (n.z >= FLOOR_Z_MIN) {
                        floor = candidate;
                        break;
                    }
                }
                return { floor, first };
            };

            const runSearch = (radii: readonly number[]): { hit: Candidate | null; usedExtendedReach: boolean } => {
                let firstBelow: Candidate | null = null;
                for (const radiusMm of radii) {
                    const steps = radiusMm === 0 ? 1 : 8;
                    for (let i = 0; i < steps; i++) {
                        const angle = (i / steps) * Math.PI * 2;
                        const { floor, first } = scanDown(
                            baseOrigin.x + Math.cos(angle) * radiusMm,
                            baseOrigin.y + Math.sin(angle) * radiusMm,
                        );
                        if (floor) return { hit: floor, usedExtendedReach: radiusMm > NEAR_RADII_MM[NEAR_RADII_MM.length - 1] };
                        if (first && !firstBelow) firstBelow = first;
                    }
                }
                return { hit: firstBelow, usedExtendedReach: false };
            };

            const near = runSearch(NEAR_RADII_MM);
            let chosen = near.hit;
            let reachedSideways = near.usedExtendedReach;
            if (!chosen) {
                const wide = runSearch(twigReachRadii);
                chosen = wide.hit;
                reachedSideways = wide.usedExtendedReach;
            }
            if (!chosen) return null;

            const bPos = { x: chosen.hit.point.x, y: chosen.hit.point.y, z: chosen.hit.point.z };
            const bNormal = { x: chosen.normal.x, y: chosen.normal.y, z: chosen.normal.z };

            const dx = tipPos.x - bPos.x;
            const dy = tipPos.y - bPos.y;
            const dz = tipPos.z - bPos.z;
            const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (dist > maxSpanMm) return null;
            const kind = selectTypeForPlacement('contactSpan', dist);
            if (kind === null) return null;
            const shortBridge = getSupportTypeDescriptor(kind).placementRule?.maxMm !== undefined;
            if (maxSpanMm < Infinity && !shortBridge) return null;

            if (!bridgeMayLandSideways(kind, dist, cutoff, reachedSideways)) return null;

            const baseShaftDia = sizing?.shaftDiameterMm;
            const stickShaftCapMm = sizing?.maxShaftDiameterMm ?? options?.maxShaftDiameterMm ?? baseShaftDia;
            const rawScaledShaftDia = kind === 'stick' && dist > 12.0 && baseShaftDia !== undefined
                ? Math.min(1.45, Number((baseShaftDia * Math.sqrt(dist / 12.0)).toFixed(2)))
                : baseShaftDia;
            const scaledShaftDia = kind === 'stick' && rawScaledShaftDia !== undefined && stickShaftCapMm !== undefined
                ? Math.min(rawScaledShaftDia, stickShaftCapMm)
                : rawScaledShaftDia;

            const bridgeRequest = {
                modelId,
                aPos: tipPos,
                aNormal: tipNormal,
                bPos,
                bNormal,
                mesh,
                shaftDiameterMm: scaledShaftDia,
                ...(kind === 'stick' && stickShaftCapMm !== undefined ? { maxShaftDiameterMm: stickShaftCapMm } : {}),
                tipContactDiameterMm: sizing?.tipContactDiameterMm,
                ...(sizing?.origin ? { origin: sizing.origin } : {}),
            };
            const built = buildContactBridge(kind, bridgeRequest);
            if (!built) return null;
            let resolvedKind: SupportTypeId = kind;
            let resolvedShortBridge = shortBridge;
            let entity = built.entity as BridgingEntity;

            if (kind === 'stick') {
                const stickEntity = entity as unknown as {
                    contactConeA?: { profile?: { lengthMm?: number } };
                    contactConeB?: { profile?: { lengthMm?: number } };
                    segments: Segment[];
                };
                const coneALen = stickEntity.contactConeA?.profile?.lengthMm ?? 0;
                const coneBLen = stickEntity.contactConeB?.profile?.lengthMm ?? 0;
                const seg0 = stickEntity.segments[0];
                const invertedShaft = Boolean(
                    seg0?.bottomJoint && seg0?.topJoint && seg0.topJoint.pos.z <= seg0.bottomJoint.pos.z,
                );
                if (coneALen < 0.80 || coneBLen < 0.80 || invertedShaft) {
                    if (dist <= 7.0) {
                        const twigBuilt = buildContactBridge('twig', bridgeRequest);
                        if (!twigBuilt || twigBuilt.error) return null;
                        resolvedKind = 'twig';
                        resolvedShortBridge = true;
                        entity = twigBuilt.entity as BridgingEntity;
                    } else {
                        return null;
                    }
                }
            }

            const seg = entity.segments[0];
            const start = seg?.bottomJoint?.pos ?? bPos;
            const end = seg?.topJoint?.pos ?? tipPos;
            const radius = (seg?.diameter ?? sizing?.shaftDiameterMm ?? 1) / 2 + (resolvedShortBridge ? shortMarginMm : 0.15);
            const blocked = resolvedShortBridge
                ? checkShortBridgeCollision(start, end, radius, mesh).hit
                : isShaftBlocked(start, end, radius, mesh);
            if (blocked) return null;

            return { kind: resolvedKind, entity, supportData: supportDataForEntity(resolvedKind, entity) };
        };

        return tryBuildBridge(0.5, 0.05, Infinity, 0.15)
            ?? tryBuildBridge(0.03, 0.01, 0.80, 0.02);
    }

    const isPreview = options?.isPreview === true;
    const edgeSafeguardsEnabled = true;

    if (mode === 'manualNarrowEscape') {
        const probeNormal = options?.probeNormal ?? tipNormal;
        const tipDiameterMm = sizing?.tipContactDiameterMm ?? settings.tip.contactDiameterMm;
        const twigRadiusMm = (tipDiameterMm * 0.9) * 0.5;
        const bridge = probeAngledShortBridge({
            mesh,
            aPos: tipPos,
            aNormal: probeNormal,
            twigRadiusMm,
            minSpanMm: 0.60,
            maxSpanMm: Math.max(cutoff, 12.0),
            minDropZMm: 0.35,
            maxCantDeg: 60,
            requireInteriorBacking: true,
            allowColdSdf: !isPreview,
            ...(isPreview
                ? {
                    offsetsMm: [0.25],
                    radiiMm: [0],
                    anglesDeg: [20, 38, 54],
                }
                : {
                    extraAnglesDeg: [56],
                }),
        });
        if (bridge) {
            const built = buildContactBridge('twig', {
                modelId,
                aPos: tipPos,
                aNormal: probeNormal,
                bPos: bridge.bPos,
                bNormal: bridge.bNormal,
                shaftDiameterMm: sizing?.shaftDiameterMm,
                tipContactDiameterMm: sizing?.tipContactDiameterMm,
                manual: true,
                origin: sizing?.origin ?? 'spike',
                mesh,
            });
            if (!built || built.error) return null;
            const entity = built.entity as BridgingEntity;
            applyManualBridgeEdgeSafeguards(
                'twig',
                entity,
                tipPos,
                edgeSafeguardsEnabled,
                options?.residualFlankCapMm,
            );
            return { kind: 'twig', entity, supportData: supportDataForEntity('twig', entity) };
        }
        if (!options?.wasGrazedSteepFlank) return null;
        // Grazed narrow spike missing <= 12 mm angled reach falls back to vertical floor search (<= 17 rays)
        return buildCavityBridge(tipPos, probeNormal, modelId, mesh, sizing, {
            mode: 'manualBroadCavity',
            isPreview,
            residualFlankCapMm: options.residualFlankCapMm,
            maxShaftDiameterMm: options.maxShaftDiameterMm,
        });
    }

    // mode === 'manualBroadCavity': vertical floor search only (<= 17 rays on isPreview: true)
    const OFFSET_MM = 0.5;
    const baseOrigin = new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z)
        .addScaledVector(new THREE.Vector3(tipNormal.x, tipNormal.y, tipNormal.z), OFFSET_MM);
    baseOrigin.z -= OFFSET_MM * 0.1;

    const scanDown = (ox: number, oy: number): { floor: Candidate | null; first: Candidate | null } => {
        _cavityRaycaster.set(new THREE.Vector3(ox, oy, baseOrigin.z), _downDir);
        const hits = _cavityRaycaster.intersectObject(mesh, false);

        let floor: Candidate | null = null;
        let first: Candidate | null = null;
        let scanned = 0;
        for (const h of hits) {
            scanned += 1;
            if (scanned > MAX_HIT_SCAN) break;
            if (h.point.z >= tipPos.z - BELOW_EPS_MM) continue;
            if (!h.face) continue;
            const n = h.face.normal.clone().applyNormalMatrix(normalMatrix).normalize();
            const candidate = { hit: h, normal: n };
            if (!first) first = candidate;
            if (n.z >= FLOOR_Z_MIN) {
                floor = candidate;
                break;
            }
        }
        return { floor, first };
    };

    const nearRadii: readonly number[] = isPreview ? [0, 1.0, 2.25] : [0, 0.75, 1.5, 2.25];
    let firstBelow: Candidate | null = null;
    let chosen: Candidate | null = null;
    for (const radiusMm of nearRadii) {
        const steps = radiusMm === 0 ? 1 : 8;
        for (let i = 0; i < steps; i++) {
            const angle = (i / steps) * Math.PI * 2;
            const { floor, first } = scanDown(
                baseOrigin.x + Math.cos(angle) * radiusMm,
                baseOrigin.y + Math.sin(angle) * radiusMm,
            );
            if (floor) {
                chosen = floor;
                break;
            }
            if (first && !firstBelow) firstBelow = first;
        }
        if (chosen) break;
    }
    if (!chosen) chosen = firstBelow;
    if (!chosen) return null;

    const bPos = { x: chosen.hit.point.x, y: chosen.hit.point.y, z: chosen.hit.point.z };
    const bNormal = { x: chosen.normal.x, y: chosen.normal.y, z: chosen.normal.z };
    const dist = Math.hypot(tipPos.x - bPos.x, tipPos.y - bPos.y, tipPos.z - bPos.z);
    const kind = selectTypeForPlacement('contactSpan', dist);
    if (kind === null) return null;
    if (!bridgeMayLandSideways(kind, dist, cutoff, false)) return null;

    const shortBridge = getSupportTypeDescriptor(kind).placementRule?.maxMm !== undefined;
    const coldStickPreview = !shortBridge && isPreview && !hasWarmSDFCache(mesh);

    const manualStickCapMm = sizing?.maxShaftDiameterMm ?? options?.maxShaftDiameterMm ?? settings.shaft.diameterMm;
    const built = buildContactBridge(kind, {
        modelId,
        aPos: tipPos,
        aNormal: tipNormal,
        bPos,
        bNormal,
        shaftDiameterMm: sizing?.shaftDiameterMm,
        ...(kind === 'stick' ? { maxShaftDiameterMm: manualStickCapMm } : {}),
        tipContactDiameterMm: sizing?.tipContactDiameterMm,
        ...(sizing?.origin ? { origin: sizing.origin } : {}),
        ...(coldStickPreview ? {} : { mesh }),
    });
    if (!built || built.error) return null;

    const entity = built.entity as BridgingEntity;
    applyManualBridgeEdgeSafeguards(
        kind,
        entity,
        tipPos,
        edgeSafeguardsEnabled,
        options?.residualFlankCapMm,
        coldStickPreview ? mesh : undefined,
    );

    if (!shortBridge) {
        const seg = entity.segments[0];
        const start = seg?.bottomJoint?.pos ?? bPos;
        const end = seg?.topJoint?.pos ?? tipPos;
        const radius = (seg?.diameter ?? sizing?.shaftDiameterMm ?? 1) / 2 + 0.15;
        if (coldStickPreview) {
            if (checkShaftCollision(start, end, radius, mesh).hit) return null;
        } else {
            if (isShaftBlocked(start, end, radius, mesh)) return null;
            const record = entity as unknown as Record<string, ContactCone | undefined>;
            for (const { field } of contactEndpointsFor(kind)) {
                const cone = record[field];
                if (cone && isContactConeFrustumClearOnMesh(cone, mesh) === false) return null;
            }
        }
    }

    return { kind, entity, supportData: supportDataForEntity(kind, entity) };
}

type CavityBridgeBuildResult = NonNullable<ReturnType<typeof buildCavityBridge>>;
type ManualEscapeResolveFn = (
    escapeTipPos: Vec3,
    escapeTipNormal: Vec3,
    escapeOptions: {
        mode: Exclude<ManualCavityBridgeMode, 'auto'>;
        probeNormal?: Vec3;
        wasGrazedSteepFlank?: boolean;
        residualFlankCapMm?: number;
    },
) => CavityBridgeBuildResult | null;

function isRescuedEntityConeClearOnMesh(
    typeId: SupportTypeId,
    entity: unknown,
    mesh: THREE.Mesh,
): boolean {
    const rec = entity as Record<string, ContactCone | undefined>;
    for (const { field } of contactEndpointsFor(typeId)) {
        const cone = rec[field];
        if (!cone || !('bodyDiameterMm' in cone.profile)) continue;
        if (isContactConeFrustumClearOnMesh(cone, mesh) === false) return false;
    }
    return true;
}

type GrazedSteepAngleOutcome =
    | { kind: 'trunk'; trunkBuild: TrunkBuildResult }
    | { kind: 'grid_decision'; decision: ReturnType<typeof decideGridPlacement> }
    | { kind: 'bridge'; bridge: CavityBridgeBuildResult }
    | { kind: 'reject' };

function resolveGrazedSteepAnglePlacement(args: {
    hit: THREE.Intersection;
    tipPos: Vec3;
    tipNormal: Vec3;
    modelId: string;
    mesh: THREE.Mesh | undefined;
    settings: SupportSettings;
    isGridMode: boolean;
    isOverriddenBand: boolean;
    isPreview: boolean;
    resolveBridge: ManualEscapeResolveFn;
}): GrazedSteepAngleOutcome {
    const { hit, tipPos, tipNormal, modelId, mesh, settings, isGridMode, isOverriddenBand, isPreview, resolveBridge } = args;
    if (!mesh) return { kind: 'reject' };

    const rescued = resolveGrazedDownwardApexNormal(mesh, hit, tipPos, tipNormal, settings, isPreview);
    if (!rescued) return { kind: 'reject' };

    const edgeSafeguardsEnabled = true;
    const coldPreview = isPreview && !hasWarmSDFCache(mesh);

    if (coldPreview) {
        const trunkCandidate = buildTrunkData({
            tipPos: rescued.apexPos,
            tipNormal: rescued.apexNormal,
            modelId,
            mesh: undefined,
            isPreview: true,
        });
        if (trunkCandidate.trunk.contactCone) {
            const fixedSocketPos = getFinalSocketPosition(trunkCandidate.trunk.contactCone);
            trunkCandidate.trunk.contactCone = recomputeContactConeForMovedDisk(
                trunkCandidate.trunk.contactCone,
                rescued.apexPos,
                rescued.apexNormal,
                fixedSocketPos,
                mesh,
                { allowColdCollision: false, edgeSafeguards: edgeSafeguardsEnabled },
            );
            clampConeMaxSafePenetration(
                trunkCandidate.trunk.contactCone,
                edgeSafeguardsEnabled,
                rescued.residualFlankCapMm,
            );
            trunkCandidate.supportData = {
                ...trunkCandidate.supportData,
                contactCone: trunkCandidate.trunk.contactCone,
            };
        }
        const trunkValid = !trunkCandidate.error && isColdRescuedTrunkClearViaBvh(trunkCandidate, mesh, settings);
        if (isGridMode || isOverriddenBand) {
            if (trunkCandidate.error !== 'OUT_OF_BOUNDS' || isOverriddenBand) {
                const decision = decideGridPlacement({
                    settings,
                    snapshot: getSnapshot(),
                    candidate: trunkCandidate,
                    tipPos: rescued.apexPos,
                    tipNormal: rescued.apexNormal,
                    modelId,
                    mesh: undefined,
                    isPreview: true,
                });
                if (
                    decision.kind === 'place'
                    && !decision.supportData?.error
                    && (trunkValid || decision.placed.typeId !== 'trunk')
                ) {
                    return { kind: 'grid_decision', decision };
                }
            }
        } else if (trunkValid) {
            return { kind: 'trunk', trunkBuild: trunkCandidate };
        }
    } else {
        const trunkCandidate = buildTrunkData({
            tipPos: rescued.apexPos,
            tipNormal: rescued.apexNormal,
            modelId,
            mesh,
            isPreview,
        });
        if (trunkCandidate.trunk.contactCone) {
            clampConeMaxSafePenetration(
                trunkCandidate.trunk.contactCone,
                edgeSafeguardsEnabled,
                rescued.residualFlankCapMm,
            );
            trunkCandidate.supportData = {
                ...trunkCandidate.supportData,
                contactCone: trunkCandidate.trunk.contactCone,
            };
        }
        const coneClear = !trunkCandidate.trunk.contactCone
            || isContactConeFrustumClearOnMesh(trunkCandidate.trunk.contactCone, mesh) !== false;
        const trunkValid = (
            !trunkCandidate.error
            && !trunkCandidate.stagnated
            && !trunkCandidate.exhaustedBudget
            && coneClear
            && !isRoutedTrunkUnstableForManualEscape(trunkCandidate, settings)
        );
        if (isGridMode || isOverriddenBand) {
            if (trunkCandidate.error !== 'OUT_OF_BOUNDS' || isOverriddenBand) {
                const decision = decideGridPlacement({
                    settings,
                    snapshot: getSnapshot(),
                    candidate: trunkCandidate,
                    tipPos: rescued.apexPos,
                    tipNormal: rescued.apexNormal,
                    modelId,
                    mesh,
                    isPreview,
                });
                if (
                    decision.kind === 'place'
                    && !decision.supportData?.error
                    && isRescuedEntityConeClearOnMesh(decision.placed.typeId, decision.placed.entity, mesh)
                    && (decision.placed.typeId !== 'trunk' || trunkValid)
                ) {
                    return { kind: 'grid_decision', decision };
                }
            }
        } else if (trunkValid) {
            return { kind: 'trunk', trunkBuild: trunkCandidate };
        }
    }

    const bridge = resolveBridge(rescued.apexPos, rescued.apexNormal, {
        mode: 'manualNarrowEscape',
        probeNormal: rescued.apexNormal,
        wasGrazedSteepFlank: true,
        residualFlankCapMm: rescued.residualFlankCapMm,
    });
    if (bridge) return { kind: 'bridge', bridge };
    return { kind: 'reject' };
}

function shouldFallbackFromGridRejection(args: {
    decision: Extract<ReturnType<typeof decideGridPlacement>, { kind: 'reject' }>;
    result: TrunkBuildResult;
    mesh: THREE.Mesh | undefined;
    narrowFeature: { isNarrowFeature: boolean; probeNormal: Vec3 } | null;
}): boolean {
    const { decision, result, mesh, narrowFeature } = args;
    if (!mesh) return false;
    if (decision.reason === 'COLLISION_WITH_MODEL' || decision.reason === 'STUMP_BELOW_ROOT') {
        return true;
    }
    if (decision.reason === 'NO_VALID_ATTACHMENT' || decision.reason === 'NO_HOST_SEGMENT') {
        const trunkFailedOrBlocked = Boolean(
            result.stagnated
            || result.exhaustedBudget
            || (result.error && result.error !== 'ANGLE_TOO_STEEP' && result.error !== 'OUT_OF_BOUNDS'),
        );
        return trunkFailedOrBlocked || narrowFeature?.isNarrowFeature === true;
    }
    return false;
}

export function useTrunkPlacementV2() {
    // Debounce tuned for human hand drift (~1-2mm) and 60fps target.
    // Values tight enough to feel responsive, loose enough to skip micro-jitter.
    const HOVER_MIN_INTERVAL_MS = 12;
    const HOVER_POS_EPSILON_MM = 0.08;
    const HOVER_NORMAL_DOT_MIN = 0.999;
    const forcePlaceActive = useActionActive('SUPPORTS', 'FORCE_PLACE_SUPPORT');

    const [previewData, setPreviewData] = useState<SupportData | null>(null);
    const [previewError, setPreviewError] = useState<LimitationCode | null>(null);
    const [previewWarning, setPreviewWarning] = useState<WarningCode | null>(null);
    // Mirrors of the preview state let `clearPreview` skip three no-op setState
    // calls per pointer move. React still schedules a render for an updater that
    // returns the previous value, and a hover-clear every frame re-rendered the
    // whole app root (the stability row visibly flickered).
    const previewDataRef = useRef(previewData);
    const previewErrorRef = useRef(previewError);
    const previewWarningRef = useRef(previewWarning);
    // Mirror after commit, not during render: the compiler treats a ref write
    // in the render body as impure and skips the whole hook.
    useEffect(() => {
        previewDataRef.current = previewData;
        previewErrorRef.current = previewError;
        previewWarningRef.current = previewWarning;
    }, [previewData, previewError, previewWarning]);
    const { isPlacementHardDisabled } = useInteractionStatus();
    const hoverFrameRef = useRef<number | null>(null);
    const latestHoverRef = useRef<THREE.Intersection | null>(null);
    const forcePlaceOverrideRef = useRef(false);
    const hoverNormalRef = useRef(new THREE.Vector3());
    const cavityPreviewCacheNormalRef = useRef(new THREE.Vector3());
    const cavityPreviewCacheRef = useRef<{
        objectUuid: string;
        modelId: string;
        mode: Exclude<ManualCavityBridgeMode, 'auto'>;
        posEpsilonMm: number;
        point: THREE.Vector3;
        normal: THREE.Vector3;
        atMs: number;
        result: CavityBridgeBuildResult | null;
    } | null>(null);
    const lastProcessedHoverRef = useRef<{
        objectUuid: string;
        modelId: string;
        point: THREE.Vector3;
        normal: THREE.Vector3;
        atMs: number;
    } | null>(null);

    const clearPreview = useCallback(() => {
        if (previewDataRef.current !== null) {
            previewDataRef.current = null;
            setPreviewData(null);
        }
        if (previewErrorRef.current !== null) {
            previewErrorRef.current = null;
            setPreviewError(null);
        }
        if (previewWarningRef.current !== null) {
            previewWarningRef.current = null;
            setPreviewWarning(null);
        }
        cavityPreviewCacheRef.current = null;
        // A click can leave the pointer exactly where it was after a commit. Cancel
        // the queued hover and forget its stored hit so that a scheduled frame
        // cannot rebuild the same preview before the pointer moves again.
        if (hoverFrameRef.current !== null) {
            cancelAnimationFrame(hoverFrameRef.current);
            hoverFrameRef.current = null;
        }
        latestHoverRef.current = null;
        lastProcessedHoverRef.current = null;
        if (getSupportPathfindingDebugEnabled()) {
            setSupportPathfindingDebugSnapshot(null);
        }
    }, []);

    const commitTrunkBuild = useCallback((trunkBuild: ReturnType<typeof buildTrunkData>, placementSurface?: PlacementSurface) => {
        const markedBuild = markTrunkBuildPlacementSurface(trunkBuild, placementSurface);
        // The action and the payload are both declared by the type, so neither
        // is written here. Resolved before the write: an unstamped trunk used to
        // land in the store with no history entry behind it.
        const trunkTypeId = resolveSupportTypeIdOf(markedBuild.trunk);
        if (!trunkTypeId) return;
        // One write: a root alone is a root no trunk claims, and the renderer culls those.
        asOneSupportEdit(() => {
            addRoot(markedBuild.root);
            addSupportEntityWithHistory(trunkTypeId, markedBuild.trunk);
        });
        clearSupportSelection();
        clearPreview();
    }, [clearPreview]);

    const resolveCavityBridgePreview = useCallback((
        hit: THREE.Intersection,
        tipPos: { x: number; y: number; z: number },
        tipNormal: { x: number; y: number; z: number },
        modelId: string,
        mesh: THREE.Mesh,
        escapeOptions: {
            mode: Exclude<ManualCavityBridgeMode, 'auto'>;
            probeNormal?: Vec3;
            wasGrazedSteepFlank?: boolean;
            residualFlankCapMm?: number;
        },
    ): CavityBridgeBuildResult | null => {
        const now = performance.now();
        const posEpsilonMm = escapeOptions.mode === 'manualNarrowEscape'
            ? CAVITY_PREVIEW_CACHE_NARROW_POS_EPSILON_MM
            : CAVITY_PREVIEW_CACHE_BROAD_POS_EPSILON_MM;
        const effectiveNormal = escapeOptions.probeNormal ?? tipNormal;
        const cached = cavityPreviewCacheRef.current;
        if (
            cached
            && cached.objectUuid === hit.object.uuid
            && cached.modelId === modelId
            && cached.mode === escapeOptions.mode
            && cached.result === null
        ) {
            if ((now - cached.atMs) <= CAVITY_PREVIEW_CACHE_MISS_MAX_AGE_MS) {
                const effEps = Math.min(cached.posEpsilonMm, posEpsilonMm);
                const posEpsSq = effEps * effEps;
                const dx = cached.point.x - tipPos.x;
                const dy = cached.point.y - tipPos.y;
                const dz = cached.point.z - tipPos.z;
                if ((dx * dx + dy * dy + dz * dz) <= posEpsSq) {
                    cavityPreviewCacheNormalRef.current.set(effectiveNormal.x, effectiveNormal.y, effectiveNormal.z);
                    if (cached.normal.dot(cavityPreviewCacheNormalRef.current) >= CAVITY_PREVIEW_CACHE_NORMAL_DOT_MIN) {
                        return cached.result;
                    }
                }
            }
        }

        const computed = buildCavityBridge(tipPos, tipNormal, modelId, mesh, undefined, {
            mode: escapeOptions.mode,
            isPreview: true,
            probeNormal: escapeOptions.probeNormal,
            wasGrazedSteepFlank: escapeOptions.wasGrazedSteepFlank,
            residualFlankCapMm: escapeOptions.residualFlankCapMm,
        });

        // Cache only misses; successful stick/twig previews should track pointer motion
        // continuously and must not reuse stale geometry.
        if (!computed) {
            cavityPreviewCacheRef.current = {
                objectUuid: hit.object.uuid,
                modelId,
                mode: escapeOptions.mode,
                posEpsilonMm,
                point: new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z),
                normal: new THREE.Vector3(effectiveNormal.x, effectiveNormal.y, effectiveNormal.z),
                atMs: now,
                result: null,
            };
        } else {
            cavityPreviewCacheRef.current = null;
        }

        return computed;
    }, []);

    // Auto-clear preview when placement is disabled (e.g. hovering another object)
    useEffect(() => {
        if (isPlacementHardDisabled) {
            const frame = requestAnimationFrame(() => {
                clearPreview();
            });
            return () => cancelAnimationFrame(frame);
        }
    }, [clearPreview, isPlacementHardDisabled]);

    useEffect(() => {
        return () => {
            if (hoverFrameRef.current !== null) {
                cancelAnimationFrame(hoverFrameRef.current);
                hoverFrameRef.current = null;
            }
        };
    }, []);

    const processSupportHover = useCallback((hit: THREE.Intersection | null) => {
        // SpaceMouse navigation keeps picking live, so a new hover arrives every
        // frame as the camera moves. Freeze the preview and skip the router —
        // routing here would run the pathfinder continuously. It re-routes when
        // navigation stops.
        if (getSupportNavigationActive()) {
            return;
        }

        if (isContactDiskHudInteractionActive()) {
            clearPreview();
            lastProcessedHoverRef.current = null;
            return;
        }

        if (isPlacementHardDisabled) {
            clearPreview();
            lastProcessedHoverRef.current = null;
            return;
        }

        if (!hit) {
            clearPreview();
            lastProcessedHoverRef.current = null;
            return;
        }

        const modelId = hit.object.userData.modelId || 'unknown';
        const objectUuid = hit.object.uuid;

        // Keep hover preview on the same normal basis as click placement to
        // avoid preview-only false collision reports near tolerance boundaries.
        const tipNormal = calculateSmoothedNormal(hit);

        const now = performance.now();
        hoverNormalRef.current.set(tipNormal.x, tipNormal.y, tipNormal.z);
        const prev = lastProcessedHoverRef.current;
        if (prev && prev.objectUuid === objectUuid && prev.modelId === modelId) {
            const dt = now - prev.atMs;
            const posDeltaSq = prev.point.distanceToSquared(hit.point);
            const normalDot = prev.normal.dot(hoverNormalRef.current);
            const posEpsSq = HOVER_POS_EPSILON_MM * HOVER_POS_EPSILON_MM;

            if (dt < HOVER_MIN_INTERVAL_MS && posDeltaSq <= posEpsSq && normalDot >= HOVER_NORMAL_DOT_MIN) {
                return;
            }
        }

        if (prev) {
            prev.objectUuid = objectUuid;
            prev.modelId = modelId;
            prev.point.copy(hit.point);
            prev.normal.copy(hoverNormalRef.current);
            prev.atMs = now;
        } else {
            lastProcessedHoverRef.current = {
                objectUuid,
                modelId,
                point: hit.point.clone(),
                normal: hoverNormalRef.current.clone(),
                atMs: now,
            };
        }

        const tipPos = { x: hit.point.x, y: hit.point.y, z: hit.point.z };

        perfMark('hover:total');
        const settings = getSettings();
        const isGridMode = Boolean(settings.grid?.enabled && settings.grid.spacingMm > 0);
        const claimedType = selectTypeForPlacement('tipHeight', tipPos.z);
        const isOverriddenBand = !!claimedType && !!buildContactOverride(claimedType);

        const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
        const applyGrazedPreviewOutcome = (
            grazedOutcome: GrazedSteepAngleOutcome,
        ): boolean => {
            if (grazedOutcome.kind === 'trunk') {
                setPreviewData(grazedOutcome.trunkBuild.supportData);
                setPreviewError(forcePlaceOverrideRef.current ? null : (grazedOutcome.trunkBuild.error || null));
                setPreviewWarning(grazedOutcome.trunkBuild.warning || null);
                perfEndFrame();
                return true;
            }
            if (grazedOutcome.kind === 'grid_decision') {
                const pd = grazedOutcome.decision.kind === 'place'
                    ? grazedOutcome.decision.supportData
                    : undefined;
                if (pd) {
                    setPreviewData(pd);
                    setPreviewError(forcePlaceOverrideRef.current ? null : (pd.error || null));
                    setPreviewWarning(pd.warning || null);
                    perfEndFrame();
                    return true;
                }
            }
            if (grazedOutcome.kind === 'bridge') {
                setPreviewData(grazedOutcome.bridge.supportData);
                setPreviewError(null);
                setPreviewWarning(null);
                perfEndFrame();
                return true;
            }
            return false;
        };

        const rawHoverNormal = calculateRawWorldNormal(hit);
        const anglePolicy = resolveConeAxisPolicy({
            surfaceNormal: tipNormal,
            coneAngleMode: settings.tip.coneAngleMode ?? 'normal',
            adaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
        });
        const rawAnglePolicy = resolveConeAxisPolicy({
            surfaceNormal: rawHoverNormal,
            coneAngleMode: settings.tip.coneAngleMode ?? 'normal',
            adaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
        });
        const isColdGrazedUpwardRimPreview = Boolean(
            mesh
            && !hasWarmSDFCache(mesh)
            && rawAnglePolicy.surfaceAngleFromUpDeg < rawAnglePolicy.minAllowedSurfaceAngleFromUpDeg
            && rawHoverNormal.z > 0
            && tipNormal.z > -0.35,
        );
        const isColdAngleTooSteepPreview = Boolean(
            mesh
            && !hasWarmSDFCache(mesh)
            && anglePolicy.surfaceAngleFromUpDeg < anglePolicy.minAllowedSurfaceAngleFromUpDeg,
        );

        if (isColdGrazedUpwardRimPreview && mesh) {
            const grazedOutcome = resolveGrazedSteepAnglePlacement({
                hit,
                tipPos,
                tipNormal,
                modelId,
                mesh,
                settings,
                isGridMode,
                isOverriddenBand,
                isPreview: true,
                resolveBridge: (epPos, epNormal, escapeOpts) =>
                    resolveCavityBridgePreview(hit, epPos, epNormal, modelId, mesh, escapeOpts),
            });
            if (applyGrazedPreviewOutcome(grazedOutcome)) return;
        }

        perfMark('hover:trunk-build');
        // Grid mode routes like every other mode. It used to build a straight
        // candidate with no mesh, which meant a grid support could not reach
        // anything under an overhang: the pillar was drawn straight down, the
        // collision gate refused it, and the fixed-node resolver had nothing
        // left to attach to. The router is cheap enough now (~20 probes) that
        // the only reason to skip it was the old search's cost.
        const result = buildTrunkData({
            tipPos,
            tipNormal,
            modelId,
            mesh: (isColdAngleTooSteepPreview || isColdGrazedUpwardRimPreview) ? undefined : mesh,
            isPreview: true,
        });
        perfMeasureWithSpike('hover:trunk-build', 'trunk:build');

        if (result.error === 'OUT_OF_BOUNDS' && !isOverriddenBand) {
            setPreviewData(result.supportData);
            setPreviewError(forcePlaceOverrideRef.current ? null : (result.error ?? null));
            setPreviewWarning(result.warning || null);
            perfEndFrame();
            return;
        }

        const isGrazedSteepFlank =
            result.error === 'ANGLE_TOO_STEEP'
            || (result.error === 'COLLISION_WITH_MODEL' && rawHoverNormal.z > 0 && tipNormal.z > -0.35);

        if (isGrazedSteepFlank) {
            const grazedOutcome = resolveGrazedSteepAnglePlacement({
                hit,
                tipPos,
                tipNormal,
                modelId,
                mesh,
                settings,
                isGridMode,
                isOverriddenBand,
                isPreview: true,
                resolveBridge: (epPos, epNormal, escapeOpts) =>
                    mesh ? resolveCavityBridgePreview(hit, epPos, epNormal, modelId, mesh, escapeOpts) : null,
            });
            if (applyGrazedPreviewOutcome(grazedOutcome)) return;
            setPreviewData(result.supportData);
            setPreviewError(forcePlaceOverrideRef.current ? null : (result.error ?? null));
            setPreviewWarning(null);
            perfEndFrame();
            return;
        }

        const cavityBridgeEligible = result.error !== 'OUT_OF_BOUNDS'
            && (result.stagnated || result.exhaustedBudget || Boolean(result.error));

        // When grid is disabled (and tip height is not overridden), resolve
        // cavity bridge or narrow unstable routed trunk escape before returning.
        if (!isGridMode && !isOverriddenBand) {
            if (cavityBridgeEligible) {
                if (mesh) {
                    perfMark('hover:cavity-stick');
                    const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, true);
                    const cavityBridge = resolveCavityBridgePreview(
                        hit,
                        tipPos,
                        tipNormal,
                        modelId,
                        mesh,
                        feature.isNarrowFeature
                            ? { mode: 'manualNarrowEscape', probeNormal: feature.probeNormal }
                            : { mode: 'manualBroadCavity' },
                    );
                    perfMeasureWithSpike('hover:cavity-stick', 'branch:cavity-stick');
                    if (cavityBridge) {
                        setPreviewData(cavityBridge.supportData);
                        setPreviewError(null);
                        setPreviewWarning(null);
                        perfEndFrame();
                        return;
                    }
                }
                setPreviewData(result.supportData);
                setPreviewError(forcePlaceOverrideRef.current ? null : (result.error || null));
                setPreviewWarning(result.stagnated || result.exhaustedBudget ? null : (result.warning || null));
                perfEndFrame();
                return;
            }

            if (mesh && isRoutedTrunkUnstableForManualEscape(result, settings)) {
                const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, true);
                if (feature.isNarrowFeature) {
                    perfMark('hover:cavity-stick');
                    const cavityBridge = resolveCavityBridgePreview(hit, tipPos, tipNormal, modelId, mesh, {
                        mode: 'manualNarrowEscape',
                        probeNormal: feature.probeNormal,
                    });
                    perfMeasureWithSpike('hover:cavity-stick', 'branch:cavity-stick');
                    if (cavityBridge) {
                        setPreviewData(cavityBridge.supportData);
                        setPreviewError(null);
                        setPreviewWarning(null);
                        perfEndFrame();
                        return;
                    }
                }
            }

            setPreviewData(result.supportData);
            setPreviewError(forcePlaceOverrideRef.current ? null : (result.error || null));
            setPreviewWarning(result.warning || null);
            perfEndFrame();
            return;
        }

        // Grid mode or overridden tip-height band: run decideGridPlacement FIRST.
        perfMark('hover:grid-decision');
        const decision = decideGridPlacement({
            settings,
            snapshot: getSnapshot(),
            candidate: result,
            tipPos,
            tipNormal,
            modelId,
            mesh,
            isPreview: true,
        });
        perfMeasureWithSpike('hover:grid-decision', 'grid:decision');

        // Every accepted decision previews what it will place, and a rejected
        // one previews the ghost the engine built. Neither needs to know which
        // type is involved.
        const previewData = decision.kind === 'place'
            ? decision.supportData
            : decision.trunkBuild?.supportData;
        if (decision.kind !== 'reject' && previewData) {
            if (!previewData.error) {
                if (mesh && decision.placed.typeId === 'trunk' && isRoutedTrunkUnstableForManualEscape(result, settings)) {
                    const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, true);
                    if (feature.isNarrowFeature) {
                        perfMark('hover:cavity-stick');
                        const cavityBridge = resolveCavityBridgePreview(hit, tipPos, tipNormal, modelId, mesh, {
                            mode: 'manualNarrowEscape',
                            probeNormal: feature.probeNormal,
                        });
                        perfMeasureWithSpike('hover:cavity-stick', 'branch:cavity-stick');
                        if (cavityBridge) {
                            setPreviewData(cavityBridge.supportData);
                            setPreviewError(null);
                            setPreviewWarning(null);
                            perfEndFrame();
                            return;
                        }
                    }
                }
                setPreviewData(previewData);
                setPreviewError(null);
                setPreviewWarning(previewData.warning || null);
                perfEndFrame();
                return;
            }
            // Leaked errored ground trunk inside overridden band -> attempt cavity escape
            if (mesh) {
                perfMark('hover:cavity-stick');
                const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, true);
                const cavityBridge = resolveCavityBridgePreview(
                    hit,
                    tipPos,
                    tipNormal,
                    modelId,
                    mesh,
                    feature.isNarrowFeature
                        ? { mode: 'manualNarrowEscape', probeNormal: feature.probeNormal }
                        : { mode: 'manualBroadCavity' },
                );
                perfMeasureWithSpike('hover:cavity-stick', 'branch:cavity-stick');
                if (cavityBridge) {
                    setPreviewData(cavityBridge.supportData);
                    setPreviewError(null);
                    setPreviewWarning(null);
                    perfEndFrame();
                    return;
                }
            }
            setPreviewData(previewData);
            setPreviewError(forcePlaceOverrideRef.current ? null : (previewData.error || null));
            setPreviewWarning(previewData.warning || null);
            perfEndFrame();
            return;
        }

        // reject
        if (decision.kind === 'reject') {
            const needsFeatureCheck = Boolean(
                mesh
                && (decision.reason === 'NO_VALID_ATTACHMENT'
                    || decision.reason === 'NO_HOST_SEGMENT'
                    || decision.reason === 'COLLISION_WITH_MODEL'
                    || decision.reason === 'STUMP_BELOW_ROOT'),
            );
            const narrowFeature = needsFeatureCheck && mesh
                ? classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, true)
                : null;
            if (mesh && shouldFallbackFromGridRejection({ decision, result, mesh, narrowFeature })) {
                perfMark('hover:cavity-stick');
                const cavityBridge = resolveCavityBridgePreview(
                    hit,
                    tipPos,
                    tipNormal,
                    modelId,
                    mesh,
                    narrowFeature?.isNarrowFeature
                        ? { mode: 'manualNarrowEscape', probeNormal: narrowFeature.probeNormal }
                        : { mode: 'manualBroadCavity' },
                );
                perfMeasureWithSpike('hover:cavity-stick', 'branch:cavity-stick');
                if (cavityBridge) {
                    setPreviewData(cavityBridge.supportData);
                    setPreviewError(null);
                    setPreviewWarning(null);
                    perfEndFrame();
                    return;
                }
            }
        }

        // Rejections that already built geometry (stump validation) preview
        // the invalid support as a red ghost; the `error` on the SupportData
        // drives the "Cannot Place Support" tooltip.
        if (decision.kind === 'reject' && decision.supportData) {
            setPreviewData(decision.supportData);
            setPreviewError(forcePlaceOverrideRef.current ? null : (decision.supportData.error ?? null));
            setPreviewWarning(null);
            perfEndFrame();
            return;
        }

        // A rejection from the GRID engine still previews the trunk it built,
        // so the ghost and the reason stay available.
        if (decision.kind === 'reject' && decision.trunkBuild) {
            setPreviewData(decision.trunkBuild.supportData);
            setPreviewError(forcePlaceOverrideRef.current ? null : (decision.trunkBuild.error || null));
            setPreviewWarning(decision.trunkBuild.warning || null);
            perfEndFrame();
            return;
        }

        setPreviewData((prev) => (prev === null ? prev : null));
        setPreviewError(forcePlaceOverrideRef.current
            ? null
            : decision.kind === 'reject' && decision.reason === 'KNOT_ABOVE_TIP'
                ? 'KNOT_ABOVE_TIP'
                : decision.kind === 'reject' && decision.reason === 'STUMP_BELOW_ROOT'
                    ? 'STUMP_BELOW_ROOT'
                    : decision.kind === 'reject' && decision.reason === 'COLLISION_WITH_MODEL'
                        ? 'COLLISION_WITH_MODEL'
                        : null
        );
        setPreviewWarning((prev) => (prev === null ? prev : null));
        perfEndFrame();
    }, [HOVER_MIN_INTERVAL_MS, HOVER_NORMAL_DOT_MIN, HOVER_POS_EPSILON_MM, clearPreview, isPlacementHardDisabled, resolveCavityBridgePreview]);

    useEffect(() => {
        forcePlaceOverrideRef.current = forcePlaceActive;
        if (hoverFrameRef.current === null) {
            hoverFrameRef.current = requestAnimationFrame(() => {
                hoverFrameRef.current = null;
                processSupportHover(latestHoverRef.current);
            });
        }
    }, [forcePlaceActive, processSupportHover]);

    const onSupportHover = useCallback((hit: THREE.Intersection | null) => {
        latestHoverRef.current = hit;

        if (hoverFrameRef.current !== null) return;

        hoverFrameRef.current = requestAnimationFrame(() => {
            hoverFrameRef.current = null;
            processSupportHover(latestHoverRef.current);
        });
    }, [processSupportHover]);

    const onSupportClick = useCallback((hit: THREE.Intersection) => {
        if (isPlacementHardDisabled || !hit) return;
        // Suppress placement if a contact-disk HUD drag just ended; the
        // mouseup that ends the drag would otherwise propagate to the canvas
        // and be interpreted as a trunk placement click.
        if (shouldSuppressContactDiskHudPlacementCommit()) return;

        // Re-calculate smoothed normal for click
        const tipNormal = calculateSmoothedNormal(hit);
        const tipPos = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
        const modelId = hit.object.userData.modelId || 'unknown';
        const placementSurface = getPlacementSurfaceFromHit(hit);
        
        const settings = getSettings();
        const isGridMode = Boolean(settings.grid?.enabled && settings.grid.spacingMm > 0);
        const claimedType = selectTypeForPlacement('tipHeight', tipPos.z);
        const isOverriddenBand = !!claimedType && !!buildContactOverride(claimedType);

        // Grid mode routes too: the router commits its base to a legal grid
        // node when the grid is on, and the resolver below adopts that node
        // rather than re-deriving one from a straight drop.
        const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
        const result = buildTrunkData({ tipPos, tipNormal, modelId, mesh });

        const commitBridge = (cavityBridge: CavityBridgeBuildResult) => {
            addSupportEntityWithHistory(
                cavityBridge.kind,
                markPlacementSurface(cavityBridge.kind, cavityBridge.entity, placementSurface),
            );
            clearSupportSelection();
            clearPreview();
        };

        const commitPlacedGridDecision = (placedDecision: Extract<ReturnType<typeof decideGridPlacement>, { kind: 'place' }>) => {
            const { typeId, entity: placed, supplied, hostedBy } = placedDecision.placed;
            const entity = markPlacementSurface(typeId, placed, placementSurface);

            const descriptor = getSupportTypeDescriptor(typeId);
            asOneSupportEdit(() => {
                for (const edge of descriptor.edges) {
                    const primitive = supplied[edge.field];
                    if (!primitive) continue;
                    if (edge.to === 'roots') addRoot(primitive as never);
                    else if (edge.to === 'knots') addKnot(primitive as never);
                }

                const host = hostedBy;
                const repairsHost = host
                    && getSupportTypeDescriptor(host.typeId).recomputesDiameterFromAttachments
                    && descriptor.repairsHostDiameterOnAdd;
                const hostRepair = repairsHost && host ? repairHostDiameter(host) : null;
                addSupportEntityWithHistory(typeId, entity, {
                    ...(supplied.parentKnotId
                        ? cascadeExtras(typeId, 'knots', [supplied.parentKnotId])
                        : {}),
                    ...(hostRepair ?? {}),
                });
            });
            clearSupportSelection();
            clearPreview();
        };

        if (result.error === 'OUT_OF_BOUNDS' && !isOverriddenBand) {
            if (forcePlaceOverrideRef.current) {
                commitTrunkBuild(result, placementSurface);
            }
            return;
        }

        const rawClickNormal = calculateRawWorldNormal(hit);
        const isGrazedSteepFlank =
            result.error === 'ANGLE_TOO_STEEP'
            || (result.error === 'COLLISION_WITH_MODEL' && rawClickNormal.z > 0 && tipNormal.z > -0.35);

        if (isGrazedSteepFlank) {
            const grazedOutcome = resolveGrazedSteepAnglePlacement({
                hit,
                tipPos,
                tipNormal,
                modelId,
                mesh,
                settings,
                isGridMode,
                isOverriddenBand,
                isPreview: false,
                resolveBridge: (epPos, epNormal, escapeOpts) =>
                    mesh
                        ? buildCavityBridge(epPos, epNormal, modelId, mesh, undefined, {
                            ...escapeOpts,
                            isPreview: false,
                        })
                        : null,
            });
            if (grazedOutcome.kind === 'trunk') {
                commitTrunkBuild(grazedOutcome.trunkBuild, placementSurface);
                return;
            }
            if (grazedOutcome.kind === 'grid_decision' && grazedOutcome.decision.kind === 'place') {
                commitPlacedGridDecision(grazedOutcome.decision);
                return;
            }
            if (grazedOutcome.kind === 'bridge') {
                commitBridge(grazedOutcome.bridge);
                return;
            }
            if (forcePlaceOverrideRef.current) {
                commitTrunkBuild(result, placementSurface);
            }
            return;
        }

        const cavityBridgeEligible = result.error !== 'OUT_OF_BOUNDS'
            && (result.stagnated || result.exhaustedBudget || Boolean(result.error));

        if (!isGridMode && !isOverriddenBand) {
            if (cavityBridgeEligible) {
                if (mesh) {
                    const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, false);
                    const cavityBridge = buildCavityBridge(
                        tipPos,
                        tipNormal,
                        modelId,
                        mesh,
                        undefined,
                        feature.isNarrowFeature
                            ? { mode: 'manualNarrowEscape', isPreview: false, probeNormal: feature.probeNormal }
                            : { mode: 'manualBroadCavity', isPreview: false },
                    );
                    if (cavityBridge) {
                        commitBridge(cavityBridge);
                        return;
                    }
                }
                if (forcePlaceOverrideRef.current && (result.stagnated || result.exhaustedBudget || result.error)) {
                    commitTrunkBuild(result, placementSurface);
                }
                return;
            }

            if (mesh && isRoutedTrunkUnstableForManualEscape(result, settings)) {
                const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, false);
                if (feature.isNarrowFeature) {
                    const cavityBridge = buildCavityBridge(tipPos, tipNormal, modelId, mesh, undefined, {
                        mode: 'manualNarrowEscape',
                        isPreview: false,
                        probeNormal: feature.probeNormal,
                    });
                    if (cavityBridge) {
                        commitBridge(cavityBridge);
                        return;
                    }
                }
            }

            if (result.error) {
                if (forcePlaceOverrideRef.current) {
                    commitTrunkBuild(result, placementSurface);
                }
                return;
            }

            commitTrunkBuild(result, placementSurface);
            return;
        }

        const decision = decideGridPlacement({
            settings,
            snapshot: getSnapshot(),
            candidate: result,
            tipPos,
            tipNormal,
            modelId,
            mesh,
        });

        // ONE path for every type. What the entity joins is declared
        // (`location.key`), what travels with it is declared (`edges`), and
        // whether its host must be re-solved afterwards is declared too
        // (`recomputesDiameterFromAttachments`). So the commit names no type.
        if (decision.kind === 'place') {
            if (!decision.supportData?.error) {
                if (mesh && decision.placed.typeId === 'trunk' && isRoutedTrunkUnstableForManualEscape(result, settings)) {
                    const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, false);
                    if (feature.isNarrowFeature) {
                        const cavityBridge = buildCavityBridge(tipPos, tipNormal, modelId, mesh, undefined, {
                            mode: 'manualNarrowEscape',
                            isPreview: false,
                            probeNormal: feature.probeNormal,
                        });
                        if (cavityBridge) {
                            commitBridge(cavityBridge);
                            return;
                        }
                    }
                }
                commitPlacedGridDecision(decision);
                return;
            }
            // Leaked errored ground trunk inside overridden band -> attempt cavity escape
            if (mesh) {
                const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, false);
                const cavityBridge = buildCavityBridge(
                    tipPos,
                    tipNormal,
                    modelId,
                    mesh,
                    undefined,
                    feature.isNarrowFeature
                        ? { mode: 'manualNarrowEscape', isPreview: false, probeNormal: feature.probeNormal }
                        : { mode: 'manualBroadCavity', isPreview: false },
                );
                if (cavityBridge) {
                    commitBridge(cavityBridge);
                    return;
                }
            }
            if (forcePlaceOverrideRef.current) {
                commitTrunkBuild(result, placementSurface);
            }
            return;
        }
        if (decision.kind === 'reject') {
            const needsFeatureCheck = Boolean(
                mesh
                && (decision.reason === 'NO_VALID_ATTACHMENT'
                    || decision.reason === 'NO_HOST_SEGMENT'
                    || decision.reason === 'COLLISION_WITH_MODEL'
                    || decision.reason === 'STUMP_BELOW_ROOT'),
            );
            const narrowFeature = needsFeatureCheck && mesh
                ? classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, settings, false)
                : null;
            if (mesh && shouldFallbackFromGridRejection({ decision, result, mesh, narrowFeature })) {
                const cavityBridge = buildCavityBridge(
                    tipPos,
                    tipNormal,
                    modelId,
                    mesh,
                    undefined,
                    narrowFeature?.isNarrowFeature
                        ? { mode: 'manualNarrowEscape', isPreview: false, probeNormal: narrowFeature.probeNormal }
                        : { mode: 'manualBroadCavity', isPreview: false },
                );
                if (cavityBridge) {
                    commitBridge(cavityBridge);
                    return;
                }
            }
            if (forcePlaceOverrideRef.current && decision.trunkBuild) {
                commitTrunkBuild(decision.trunkBuild, placementSurface);
            }
            // Stick/twig is now strict last resort: keep reject behavior here.
            return;
        }
    }, [commitTrunkBuild, clearPreview, isPlacementHardDisabled]);

    return {
        onSupportHover,
        onSupportClick,
        previewData,
        previewError,
        previewWarning
    };
}
