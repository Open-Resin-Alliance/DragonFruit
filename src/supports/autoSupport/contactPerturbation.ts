import * as THREE from 'three';
import { CONTAINED, INTERSECTED, NOT_INTERSECTED, type MeshBVH } from 'three-mesh-bvh';
import type { Vec3 } from '../types';
import type { PlacementNormalRegime } from './types';
import { hasSolidSurfaceBridge } from './coverage';
import type { PlacedTipSpatialIndex } from './placedTipSpatialIndex';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { isSurfaceContactValid } from '../PlacementLogic/contactConeInvariant';
import {
    generateContactPerturbationsNative,
    isNativePlacementSessionAvailable,
} from './nativePlacementSession';
import { synthesizePlacementNormal,
    type PlacementNormalSynthesisOptions,
    type PlacementNormalSynthesisResult,
} from '../PlacementLogic/PlacementNormalSynthesis';

export interface PerturbedSurfaceContact {
    pos: Vec3;
    rawNormal: Vec3;
    synthNormal: Vec3;
    synthesisRegime?: PlacementNormalRegime;
    offsetMm: number;
    score: number;
}

export interface DiskPerturbationOptions {
    originPos: Vec3;
    tipDiameterMm: number;
    mesh: THREE.Mesh;
    synthesisOptions?: PlacementNormalSynthesisOptions;
    tipIndex?: PlacedTipSpatialIndex;
    excludeEntityIds?: ReadonlySet<string>;
    maxCandidates?: number;
    extendedSearch?: boolean;
    relaxedConflictPacking?: boolean;
}

const AZIMUTHS_8: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [Math.SQRT1_2, Math.SQRT1_2],
    [0, 1],
    [-Math.SQRT1_2, Math.SQRT1_2],
    [-1, 0],
    [-Math.SQRT1_2, -Math.SQRT1_2],
    [0, -1],
    [Math.SQRT1_2, -Math.SQRT1_2],
];

const AZIMUTHS_12: ReadonlyArray<readonly [number, number]> = Array.from({ length: 12 }, (_, i) => {
    const a = (i * Math.PI) / 6;
    return [Math.cos(a), Math.sin(a)] as const;
});

function maxPerturbationOffsetMm(effTipDia: number, extendedSearch: boolean): number {
    return extendedSearch
        ? Math.max(0.42, 1.50 * effTipDia)
        : Math.max(0.18, 0.65 * effTipDia);
}

/**
 * Maximum 3D distance between a candidate contact and a conflicting tip entry
 * under native `TipSpatialIndex::find_conflict` thresholds:
 * `|d_perp| <= max(0.22, 0.75*(r1+r2))` and
 * `d_tan < max(0.24, 1.10*(r1+r2))` (relaxed packing is tighter).
 */
function perturbationTipConflictReachMm(tipRadiusMm: number, maxEntryRadiusMm: number): number {
    const maxRadiusSum = tipRadiusMm + maxEntryRadiusMm;
    const perpBound = Math.max(0.22, 0.75 * maxRadiusSum);
    const tanBound = Math.max(0.24, 1.10 * maxRadiusSum);
    return Math.hypot(perpBound, tanBound);
}

/**
 * Conservative 3D radius around `originPos` containing every placed tip entry
 * that native `generate_contact_perturbations` can match for any candidate it
 * evaluates: candidates lie within `maxOffsetMm` of the origin, and conflicting
 * entries lie within the conflict reach of a candidate.
 */
export function perturbationTipSnapshotRadiusMm(
    tipDiameterMm: number,
    extendedSearch: boolean,
    maxTipRadiusMm: number,
): number {
    const effTipDia = Math.max(0.20, tipDiameterMm);
    const maxEntryRadiusMm = Number.isFinite(maxTipRadiusMm) && maxTipRadiusMm > 0
        ? maxTipRadiusMm
        : 0;
    return maxPerturbationOffsetMm(effTipDia, extendedSearch)
        + perturbationTipConflictReachMm(0.5 * effTipDia, maxEntryRadiusMm);
}

const _invMat = new THREE.Matrix4();
const _normMat = new THREE.Matrix3();
const _localBox = new THREE.Box3();
const _localOrigin = new THREE.Vector3();
const _originVec = new THREE.Vector3();
const _centroid = new THREE.Vector3();
const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();
const _vc = new THREE.Vector3();
const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _fn = new THREE.Vector3();
const _queryPt = new THREE.Vector3();
const _projPt = new THREE.Vector3();
const _synthOut: PlacementNormalSynthesisResult = {
    normal: new THREE.Vector3(),
    regime: 'raw',
    acceptedSphereTris: 0,
};

interface DownwardTri {
    tri: THREE.Triangle;
    normal: Vec3;
}

function collectNearbyDownwardTriangles(
    mesh: THREE.Mesh,
    originPos: Vec3,
    searchRadiusMm: number,
    searchDzMm = searchRadiusMm,
): DownwardTri[] {
    const userModelGeom = mesh.userData?.modelGeometry as (THREE.BufferGeometry & { boundsTree?: MeshBVH }) | undefined;
    const geom = (userModelGeom?.boundsTree ? userModelGeom : mesh.geometry) as THREE.BufferGeometry & { boundsTree?: MeshBVH };
    const posAttr = geom?.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return [];

    mesh.updateMatrixWorld(false);
    const mw = mesh.matrixWorld;
    _invMat.copy(mw).invert();
    _normMat.getNormalMatrix(mw);

    _localOrigin.set(originPos.x, originPos.y, originPos.z).applyMatrix4(_invMat);
    const padXy = searchRadiusMm + 0.08;
    const padZ = Math.max(searchRadiusMm, searchDzMm) + 0.08;
    _localBox.min.set(_localOrigin.x - padXy, _localOrigin.y - padXy, _localOrigin.z - padZ);
    _localBox.max.set(_localOrigin.x + padXy, _localOrigin.y + padXy, _localOrigin.z + padZ);

    const idxAttr = geom.getIndex();
    const out: DownwardTri[] = [];

    const visitTri = (faceIndex: number) => {
        const i0 = idxAttr ? idxAttr.getX(faceIndex * 3) : faceIndex * 3;
        const i1 = idxAttr ? idxAttr.getX(faceIndex * 3 + 1) : faceIndex * 3 + 1;
        const i2 = idxAttr ? idxAttr.getX(faceIndex * 3 + 2) : faceIndex * 3 + 2;
        _va.fromBufferAttribute(posAttr, i0).applyMatrix4(mw);
        _vb.fromBufferAttribute(posAttr, i1).applyMatrix4(mw);
        _vc.fromBufferAttribute(posAttr, i2).applyMatrix4(mw);
        _e1.subVectors(_vb, _va);
        _e2.subVectors(_vc, _va);
        _fn.crossVectors(_e1, _e2);
        const len = _fn.length();
        if (!(len > 1e-12)) return;
        _fn.divideScalar(len);
        if (_fn.z >= -0.04) return;
        out.push({
            tri: new THREE.Triangle(_va.clone(), _vb.clone(), _vc.clone()),
            normal: { x: _fn.x, y: _fn.y, z: _fn.z },
        });
    };

    if (geom.boundsTree) {
        geom.boundsTree.shapecast({
            intersectsBounds: (box) => {
                if (!box.intersectsBox(_localBox)) return NOT_INTERSECTED;
                return _localBox.containsBox(box) ? CONTAINED : INTERSECTED;
            },
            intersectsTriangle: (_tri, faceIndex) => {
                visitTri(faceIndex);
                return false;
            },
        });
    } else {
        const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(posAttr.count / 3);
        for (let fi = 0; fi < triCount; fi++) {
            visitTri(fi);
        }
    }
    return out;
}

/**
 * Generate up to `maxCandidates` bounded disk-covering surface contact perturbations
 * around `originPos` so a tricky pocket/lip island can shift by <= 0.45 * tipDiaMm
 * onto an adjacent clear downward face without losing island coverage.
 */
export function generateDiskCoveringPerturbations(
    options: DiskPerturbationOptions,
): PerturbedSurfaceContact[] {
    const {
        originPos,
        tipDiameterMm,
        mesh,
        synthesisOptions,
        tipIndex,
        excludeEntityIds,
        extendedSearch = false,
        relaxedConflictPacking = false,
    } = options;
    const maxCandidates = options.maxCandidates ?? (extendedSearch ? 10 : 6);
    if (maxCandidates <= 0) return [];

    const effTipDia = Math.max(0.20, tipDiameterMm);
    const maxOffsetMm = maxPerturbationOffsetMm(effTipDia, extendedSearch);
    const tipRadius = 0.5 * effTipDia;

    if (mesh) {
        const nativeTipEntries = tipIndex && isNativePlacementSessionAvailable(mesh)
            ? tipIndex.snapshotEntriesNear(
                originPos,
                maxOffsetMm + perturbationTipConflictReachMm(tipRadius, tipIndex.maxTipRadiusMm),
            ).map((entry) => ({
                id: entry.id,
                ...(entry.entityId !== undefined ? { entityId: entry.entityId } : {}),
                pos: entry.pos,
                normal: entry.normal,
                radiusMm: entry.radiusMm,
            }))
            : undefined;
        const native = generateContactPerturbationsNative(mesh, {
            originPos,
            tipDiameterMm,
            maxCandidates,
            extendedSearch,
            relaxedConflictPacking,
            ...(excludeEntityIds ? { excludeEntityIds: [...excludeEntityIds] } : {}),
            ...(nativeTipEntries ? { tipEntries: nativeTipEntries } : {}),
            ...(synthesisOptions
                ? {
                    synthesisOptions: {
                        mode: synthesisOptions.mode,
                        contactRadiusMm: synthesisOptions.contactRadiusMm,
                        ...(synthesisOptions.sampleRadiusScale !== undefined
                            ? { sampleRadiusScale: synthesisOptions.sampleRadiusScale }
                            : {}),
                        ...(synthesisOptions.flatThresholdDeg !== undefined
                            ? { flatThresholdDeg: synthesisOptions.flatThresholdDeg }
                            : {}),
                        ...(synthesisOptions.creaseThresholdDeg !== undefined
                            ? { creaseThresholdDeg: synthesisOptions.creaseThresholdDeg }
                            : {}),
                        ...(synthesisOptions.deadbandScale !== undefined
                            ? { deadbandScale: synthesisOptions.deadbandScale }
                            : {}),
                    },
                }
                : {}),
        });
        if (native) {
            return native.map((item) => ({
                pos: item.pos,
                rawNormal: item.rawNormal,
                synthNormal: item.synthNormal,
                ...(item.synthesisRegime
                    ? { synthesisRegime: item.synthesisRegime as PlacementNormalRegime }
                    : {}),
                offsetMm: item.offsetMm,
                score: item.score,
            }));
        }
    }

    const minDzMm = extendedSearch ? -0.16 : -0.14;
    const maxDzMm = extendedSearch ? Math.max(0.34, 0.85 * maxOffsetMm) : 0.24;
    const rings = extendedSearch
        ? [
            0.22 * effTipDia,
            0.45 * effTipDia,
            Math.max(0.18, 0.75 * effTipDia),
            Math.max(0.28, 1.10 * effTipDia),
            Math.max(0.40, 1.45 * effTipDia),
        ]
        : [0.25 * effTipDia, 0.50 * effTipDia, Math.max(0.16, 0.62 * effTipDia)];
    const azimuths = extendedSearch ? AZIMUTHS_12 : AZIMUTHS_8;

    const tris = collectNearbyDownwardTriangles(mesh, originPos, maxOffsetMm, maxDzMm);
    if (tris.length === 0) return [];

    const sdf = getOrCreateSDFCache(mesh);
    const scored: PerturbedSurfaceContact[] = [];

    const evaluateCandidate = (bestPos: Vec3, bestRawNormal: Vec3): void => {
        if (bestRawNormal.z >= -0.04) return;
        const dz = bestPos.z - originPos.z;
        if (dz < minDzMm || dz > maxDzMm) return;
        const offsetMm = Math.hypot(
            bestPos.x - originPos.x,
            bestPos.y - originPos.y,
            dz,
        );
        if (offsetMm > maxOffsetMm) return;
        if (!hasSolidSurfaceBridge(mesh, originPos, bestPos)) return;
        if (!isSurfaceContactValid(sdf, bestPos, bestRawNormal, mesh)) return;

        let synthNormal: Vec3 = bestRawNormal;
        let synthesisRegime: PlacementNormalRegime | undefined;
        if (synthesisOptions) {
            const synth = synthesizePlacementNormal(mesh, bestPos, bestRawNormal, synthesisOptions, _synthOut);
            synthNormal = { x: synth.normal.x, y: synth.normal.y, z: synth.normal.z };
            synthesisRegime = synth.regime;
        }
        if (synthNormal.z >= -0.04) return;

        if (tipIndex) {
            const conflict = tipIndex.findConflict(
                bestPos,
                synthNormal,
                tipRadius,
                {
                    ...(excludeEntityIds ? { excludeEntityIds } : {}),
                    relaxedProtectedPacking: Boolean(relaxedConflictPacking),
                },
            );
            if (conflict) return;
        }

        const outwardClearance = sdf.exactSignedDistanceAt(
            bestPos.x + 0.15 * bestRawNormal.x,
            bestPos.y + 0.15 * bestRawNormal.y,
            bestPos.z + 0.15 * bestRawNormal.z,
        );
        const clearanceTerm = Number.isFinite(outwardClearance)
            ? Math.max(-0.25, Math.min(0.25, outwardClearance))
            : 0;
        const score =
            -bestRawNormal.z
            + clearanceTerm * 2.0
            - 0.55 * (offsetMm / Math.max(1e-6, maxOffsetMm));

        scored.push({
            pos: bestPos,
            rawNormal: bestRawNormal,
            synthNormal,
            ...(synthesisRegime ? { synthesisRegime } : {}),
            offsetMm,
            score,
        });
    };

    for (const r of rings) {
        for (const [ux, uy] of azimuths) {
            _queryPt.set(originPos.x + r * ux, originPos.y + r * uy, originPos.z);

            let bestDistSq = Infinity;
            let bestPos: Vec3 | null = null;
            let bestRawNormal: Vec3 | null = null;

            for (let ti = 0; ti < tris.length; ti++) {
                const entry = tris[ti];
                entry.tri.closestPointToPoint(_queryPt, _projPt);
                const dSq = _projPt.distanceToSquared(_queryPt);
                if (dSq < bestDistSq) {
                    const dz = _projPt.z - originPos.z;
                    const offset3D = Math.hypot(
                        _projPt.x - originPos.x,
                        _projPt.y - originPos.y,
                        dz,
                    );
                    if (offset3D > maxOffsetMm || dz < minDzMm || dz > maxDzMm) {
                        continue;
                    }
                    bestDistSq = dSq;
                    bestPos = { x: _projPt.x, y: _projPt.y, z: _projPt.z };
                    bestRawNormal = entry.normal;
                }
            }

            if (bestPos && bestRawNormal) {
                evaluateCandidate(bestPos, bestRawNormal);
            }
        }
    }

    if (extendedSearch) {
        _originVec.set(originPos.x, originPos.y, originPos.z);
        for (let ti = 0; ti < tris.length; ti++) {
            const entry = tris[ti];
            entry.tri.closestPointToPoint(_originVec, _projPt);
            entry.tri.getMidpoint(_centroid);
            _projPt.lerp(_centroid, 0.35);
            const dz = _projPt.z - originPos.z;
            const offset3D = Math.hypot(
                _projPt.x - originPos.x,
                _projPt.y - originPos.y,
                dz,
            );
            if (offset3D > maxOffsetMm || dz < minDzMm || dz > maxDzMm) continue;
            evaluateCandidate({ x: _projPt.x, y: _projPt.y, z: _projPt.z }, entry.normal);
        }
    }

    scored.sort((a, b) => b.score - a.score || a.offsetMm - b.offsetMm);

    const deduped: PerturbedSurfaceContact[] = [];
    const dedupSq = 0.05 * 0.05;
    for (const item of scored) {
        let tooClose = false;
        for (const kept of deduped) {
            const dx = item.pos.x - kept.pos.x;
            const dy = item.pos.y - kept.pos.y;
            const dz = item.pos.z - kept.pos.z;
            if (dx * dx + dy * dy + dz * dz < dedupSq) {
                tooClose = true;
                break;
            }
        }
        if (tooClose) continue;
        deduped.push(item);
    }

    if (deduped.length <= maxCandidates) return deduped;

    // 2-pass quadrant-diverse selection:
    // Pass 1: highest-scoring candidate per XY quadrant around originPos.
    // Pass 2: fill remaining slots by descending score.
    const selected: PerturbedSurfaceContact[] = [];
    const pickedIndices = new Set<number>();
    const pickedQuadrants = new Set<number>();

    for (let i = 0; i < deduped.length && selected.length < maxCandidates; i++) {
        const item = deduped[i];
        const angle = Math.atan2(item.pos.y - originPos.y, item.pos.x - originPos.x);
        const quadrant = angle >= 0
            ? (angle < Math.PI * 0.5 ? 0 : 1)
            : (angle < -Math.PI * 0.5 ? 2 : 3);
        if (pickedQuadrants.has(quadrant)) continue;
        pickedQuadrants.add(quadrant);
        pickedIndices.add(i);
        selected.push(item);
        if (pickedQuadrants.size === 4) break;
    }

    for (let i = 0; i < deduped.length && selected.length < maxCandidates; i++) {
        if (pickedIndices.has(i)) continue;
        pickedIndices.add(i);
        selected.push(deduped[i]);
    }

    return selected;
}
