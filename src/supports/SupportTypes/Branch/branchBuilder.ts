import * as THREE from 'three';
import { v4 as uuidv4 } from 'uuid';
import { Branch, Joint, Knot, Segment, Vec3 } from '../../types';
import type { ContactCone, SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import { calculateDiskThickness } from '../../SupportPrimitives/ContactDisk/contactDiskUtils';
// Direct, not through the barrel: the barrel re-exports renderers and their
// React hooks, which a server route cannot import.
import {
    recomputeContactConeWithStatus,
    type RecomputeContactConeWithStatusResult,
} from '../../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import type { SupportData } from '../../rendering/SupportBuilder';
import { getSettings } from '../../Settings/state';
import type { SupportSettings } from '../../Settings/types';
import { applySizingOverridesToSettings } from '../../autoSupport/parameterSizing';
import { getJointDiameter } from '../../constants';
import {
    coneKeepsContactHighest,
    isRenderedConeSideWall,
    normalizeVectorOrFallback,
    resolveConeAxisPolicy,
} from '../../PlacementLogic/ConeAxisPolicy';
import { encodeSupportSettingsHex } from '../../Settings/supportSettingsCodec';
import { isCollisionFrustumBlocked, getOrCreateCollisionSdf, type ContactConeSdf } from '../../PlacementLogic/CollisionAvoidance';
import {
    contactConeSweepOf,
    isContactConeFrustumClearOnMesh,
    isTipWindowAxisClear,
} from '../../PlacementLogic/contactConeInvariant';
import { perfMark, perfMeasureWithSpike } from '../../PlacementLogic/Pathfinding/pathfindingPerf';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';
import { buildNativeBranch } from '../../autoSupport/nativePlacementSession';
import {
    solveNativeBranchConePlacementBatch,
    solveNativeBranchConePlacementBatchAsync,
    type NativeBranchConePlacementResult,
    type NativeBranchConeQuery,
} from '../../autoSupport/nativeConeSearch';

const BRANCH_CONE_COLLISION_SAFETY_MM = 0.3;
// Branch socket search: polar angles from surface normal.  Capped at 30°
// to match the trunk cone axis deviation limit — branches should not bend
// the contact cone drastically away from the attachment surface.
const BRANCH_SOCKET_POLAR_DEG = [0, 10, 20, 30];
const BRANCH_SOCKET_AZIMUTH_DEG = [0, 25, -25, 50, -50, 85, -85, 120, -120, 155, -155, 180];
// Stretch factors: how much to extend the cone beyond nominal length.
// Kept conservative — long stretched cones look unnatural on branches.
const BRANCH_SOCKET_STRETCH_FACTORS = [1, 1.05, 1.12, 1.2];

/**
 * How flat a cone may lie and still be preferred. Past this the contact reads as
 * a near-horizontal whisker: the socket has swung so far sideways of the tip
 * that the cone runs along the surface instead of away from it.
 *
 * A preference, not a filter — a cone past it is still used when no steeper one
 * clears the mesh, which is what "if possible" means for a contact in a pocket.
 */
const MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG = 75;

/** The lean of the cone that ends at `socketPos`, in degrees from vertical. */
function coneLeanFromVerticalDeg(tipPos: Vec3, socketPos: Vec3): number {
    const horizontal = Math.hypot(socketPos.x - tipPos.x, socketPos.y - tipPos.y);
    const vertical = Math.abs(socketPos.z - tipPos.z);
    return (Math.atan2(horizontal, Math.max(0.001, vertical)) * 180) / Math.PI;
}

function getConeStartPosition(cone: ContactCone): Vec3 {
    const surfaceNormal = cone.surfaceNormal ?? cone.normal;
    const thickness = cone.diskLengthOverride ?? (
        cone.profile.type === 'disk'
            ? calculateDiskThickness(surfaceNormal, cone.normal, cone.profile)
            : 0
    );

    return {
        x: cone.pos.x + surfaceNormal.x * thickness,
        y: cone.pos.y + surfaceNormal.y * thickness,
        z: cone.pos.z + surfaceNormal.z * thickness,
    };
}

function isConePlacementClear(
    cone: ContactCone,
    mesh?: THREE.Mesh,
    precomputedSdf?: ContactConeSdf | null,
    exactConeBlocked?: boolean,
): boolean {
    if (!mesh) return true;
    if (exactConeBlocked === true && precomputedSdf) {
        return false;
    }
    if (exactConeBlocked === false && precomputedSdf) {
        return isTipWindowAxisClear(precomputedSdf, contactConeSweepOf(cone));
    }

    // With an SDF, the tangent-aware exact frustum gate: the padded quantized
    // frustum below reads the cone's own attachment surface as a collision,
    // so on a BVH mesh it refused every placement.
    const exact = isContactConeFrustumClearOnMesh(cone, mesh, undefined, precomputedSdf);
    if (exact !== null) return exact;

    const coneStart = getConeStartPosition(cone);
    const socketPos = getFinalSocketPosition(cone);
    const contactRadius = (cone.profile.contactDiameterMm / 2) + BRANCH_CONE_COLLISION_SAFETY_MM;
    const bodyRadius = (cone.profile.bodyDiameterMm / 2) + BRANCH_CONE_COLLISION_SAFETY_MM;
    return !isCollisionFrustumBlocked(coneStart, socketPos, contactRadius, bodyRadius, mesh);
}

function buildAuthoredBranchConeWithStatus(
    tipPos: Vec3,
    tipNormal: Vec3,
    effectiveConeAxis: Vec3,
    tipProfile: SupportTipProfile,
    socketTarget: Vec3,
    mesh?: THREE.Mesh,
    edgeSafeguards = false,
    skipCache = false,
): RecomputeContactConeWithStatusResult {
    return recomputeContactConeWithStatus(
        {
            id: 'preview-branch-cone',
            pos: tipPos,
            normal: effectiveConeAxis,
            surfaceNormal: tipNormal,
            profile: tipProfile,
        },
        tipPos,
        tipNormal,
        socketTarget,
        mesh,
        { edgeSafeguards, skipCache },
    );
}

function buildNominalBranchSocketTarget(
    tipPos: Vec3,
    tipNormal: Vec3,
    effectiveConeAxis: Vec3,
    tipProfile: SupportTipProfile,
): Vec3 {
    const nominalCone: ContactCone = {
        id: 'preview-branch-cone',
        pos: tipPos,
        normal: effectiveConeAxis,
        surfaceNormal: tipNormal,
        profile: tipProfile,
    };

    return getFinalSocketPosition(nominalCone);
}

function scoreBranchConeCandidate(args: {
    socketPos: THREE.Vector3;
    desiredSocket: THREE.Vector3;
    cone: ContactCone;
    surfaceNormal: THREE.Vector3;
    desiredDirection: THREE.Vector3;
    nominalLengthMm: number;
}): number {
    const { socketPos, desiredSocket, cone, surfaceNormal, desiredDirection, nominalLengthMm } = args;
    const lenSq = cone.normal.x * cone.normal.x + cone.normal.y * cone.normal.y + cone.normal.z * cone.normal.z;
    let ax: number, ay: number, az: number;
    if (lenSq > 0.000001) {
        const inv = 1 / Math.sqrt(lenSq);
        ax = cone.normal.x * inv;
        ay = cone.normal.y * inv;
        az = cone.normal.z * inv;
    } else {
        ax = surfaceNormal.x;
        ay = surfaceNormal.y;
        az = surfaceNormal.z;
    }

    const dotSurface = ax * surfaceNormal.x + ay * surfaceNormal.y + az * surfaceNormal.z;
    const dotDesired = ax * desiredDirection.x + ay * desiredDirection.y + az * desiredDirection.z;
    const surfaceAlignmentPenalty = (1 - Math.max(-1, Math.min(1, dotSurface))) * 6.75;
    const desiredDirectionPenalty = (1 - Math.max(-1, Math.min(1, dotDesired))) * 0.35;
    const socketDistancePenalty = socketPos.distanceTo(desiredSocket) * 0.95;
    const extraLengthMm = Math.max(0, cone.profile.lengthMm - nominalLengthMm);
    const extraLengthPenalty = extraLengthMm * 5.5 + extraLengthMm * extraLengthMm * 1.6;

    return surfaceAlignmentPenalty + desiredDirectionPenalty + socketDistancePenalty + extraLengthPenalty;
}

export interface BranchConePlacementResult {
    cone: ContactCone;
    socketPos: Vec3;
    rerouted: boolean;
    blocked: boolean;
}

/** Resolve branch contact-cone placement once so fan host loops can reuse it across candidate hosts. */
export function resolveBranchConePlacement(args: {
    tipPos: Vec3;
    tipNormal: Vec3;
    mesh?: THREE.Mesh;
    shaftDiameterMm?: number;
    tipContactDiameterMm?: number;
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    settings?: SupportSettings;
    tipProfile?: SupportTipProfile;
    manual?: boolean;
}): BranchConePlacementResult {
    const settings = args.settings ?? getSettings();
    const coneAngleMode = settings.tip.coneAngleMode ?? 'normal';
    const adaptiveConeAngleOffsetDeg = settings.tip.adaptiveConeAngleOffsetDeg ?? 30;
    const { coneAxis } = resolveConeAxisPolicy({
        surfaceNormal: args.tipNormal,
        coneAngleMode,
        adaptiveConeAngleOffsetDeg,
    });
    const effectiveConeAxis = coneAxis ?? args.tipNormal;
    const rawTipProfile: SupportTipProfile = args.tipProfile ?? {
        type: 'disk',
        contactDiameterMm: args.tipContactDiameterMm ?? settings.tip.contactDiameterMm,
        bodyDiameterMm: settings.tip.bodyDiameterMm,
        lengthMm: args.tipLengthMm ?? settings.tip.lengthMm,
        penetrationMm: args.tipPenetrationMm ?? settings.tip.penetrationMm,
        diskThicknessMm: 0.1,
        maxStandoffMm: 1.5,
        standoffAngleThreshold: Math.PI / 4,
    };
    const rawShaftDiameter = args.shaftDiameterMm ?? settings.shaft.diameterMm;
    const shaftDiameter = Math.max(rawTipProfile.contactDiameterMm, rawShaftDiameter);
    const tipProfile: SupportTipProfile = {
        ...rawTipProfile,
        bodyDiameterMm: Math.max(
            rawTipProfile.contactDiameterMm,
            Math.min(rawTipProfile.bodyDiameterMm, shaftDiameter),
        ),
    };
    const isManual = args.manual ?? (args.tipContactDiameterMm === undefined);
    perfMark('branch:cone-search');
    const result = findBestBranchConePlacement({
        tipPos: args.tipPos,
        tipNormal: args.tipNormal,
        effectiveConeAxis,
        tipProfile,
        mesh: args.mesh,
        edgeSafeguards: Boolean(args.mesh && isManual),
        manual: isManual,
    });
    perfMeasureWithSpike('branch:cone-search', 'branch:cone-search');
    return result;
}

const BRANCH_CONE_CACHE_MAX_ENTRIES = 16384;

const _branchConePlacementCache = new WeakMap<
    THREE.BufferGeometry,
    { elements: Float64Array; version: number; entries: Map<string, BranchConePlacementResult> }
>();

function getOrResetBranchConeCacheBucket(mesh: THREE.Mesh): Map<string, BranchConePlacementResult> {
    mesh.updateMatrixWorld();
    const m = mesh.matrixWorld.elements;
    const posAttr = mesh.geometry.getAttribute('position');
    const version = posAttr && 'version' in posAttr ? posAttr.version : 0;
    let bucket = _branchConePlacementCache.get(mesh.geometry);
    if (!bucket || bucket.version !== version) {
        bucket = {
            elements: Float64Array.from(m),
            version,
            entries: new Map(),
        };
        _branchConePlacementCache.set(mesh.geometry, bucket);
    } else {
        let same = true;
        for (let i = 0; i < 16; i++) {
            if (bucket.elements[i] !== m[i]) {
                same = false;
                break;
            }
        }
        if (!same) {
            bucket.elements.set(m);
            bucket.entries.clear();
        }
    }
    return bucket.entries;
}

export interface BranchConePrefetchQuery {
    tipPos: Vec3;
    tipNormal: Vec3;
    shaftDiameterMm?: number;
    tipContactDiameterMm?: number;
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    tipProfile?: SupportTipProfile;
    manual?: boolean;
}

function prepareBranchConePrefetch(
    mesh: THREE.Mesh,
    settings: SupportSettings,
    queries: ReadonlyArray<BranchConePrefetchQuery>,
): {
    entries: Map<string, BranchConePlacementResult>;
    pendingKeys: string[];
    pendingProfiles: SupportTipProfile[];
    pendingNative: NativeBranchConeQuery[];
} {
    const coneAngleMode = settings.tip.coneAngleMode ?? 'normal';
    const adaptiveConeAngleOffsetDeg = settings.tip.adaptiveConeAngleOffsetDeg ?? 30;
    const entries = getOrResetBranchConeCacheBucket(mesh);

    const pendingKeys: string[] = [];
    const pendingProfiles: SupportTipProfile[] = [];
    const pendingNative: NativeBranchConeQuery[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < queries.length; i += 1) {
        const q = queries[i];
        const isManual = q.manual ?? (q.tipContactDiameterMm === undefined);
        if (isManual) continue;
        const { coneAxis } = resolveConeAxisPolicy({
            surfaceNormal: q.tipNormal,
            coneAngleMode,
            adaptiveConeAngleOffsetDeg,
        });
        const effectiveConeAxis = coneAxis ?? q.tipNormal;
        const rawTipProfile: SupportTipProfile = q.tipProfile ?? {
            type: 'disk',
            contactDiameterMm: q.tipContactDiameterMm ?? settings.tip.contactDiameterMm,
            bodyDiameterMm: settings.tip.bodyDiameterMm,
            lengthMm: q.tipLengthMm ?? settings.tip.lengthMm,
            penetrationMm: q.tipPenetrationMm ?? settings.tip.penetrationMm,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.5,
            standoffAngleThreshold: Math.PI / 4,
        };
        const rawShaftDiameter = q.shaftDiameterMm ?? settings.shaft.diameterMm;
        const shaftDiameter = Math.max(rawTipProfile.contactDiameterMm, rawShaftDiameter);
        const tipProfile: SupportTipProfile = {
            ...rawTipProfile,
            bodyDiameterMm: Math.max(
                rawTipProfile.contactDiameterMm,
                Math.min(rawTipProfile.bodyDiameterMm, shaftDiameter),
            ),
        };
        const cacheKey = buildBranchConeCacheKey(
            q.tipPos,
            q.tipNormal,
            effectiveConeAxis,
            tipProfile,
            false,
            false,
        );
        if (entries.has(cacheKey) || seen.has(cacheKey)) continue;
        seen.add(cacheKey);
        pendingKeys.push(cacheKey);
        pendingProfiles.push(tipProfile);
        pendingNative.push({
            tipPos: q.tipPos,
            tipNormal: q.tipNormal,
            effectiveConeAxis,
            tipProfile,
            manual: false,
        });
    }
    return { entries, pendingKeys, pendingProfiles, pendingNative };
}

function storeBranchConePrefetchResults(
    entries: Map<string, BranchConePlacementResult>,
    pendingKeys: readonly string[],
    pendingProfiles: readonly SupportTipProfile[],
    solved: readonly NativeBranchConePlacementResult[],
): void {
    if (entries.size + solved.length >= BRANCH_CONE_CACHE_MAX_ENTRIES) {
        entries.clear();
    }
    for (let i = 0; i < solved.length; i += 1) {
        const res = solved[i];
        const profile = pendingProfiles[i];
        entries.set(pendingKeys[i], {
            cone: {
                id: 'preview-branch-cone',
                pos: res.pos,
                normal: res.normal,
                surfaceNormal: res.surfaceNormal,
                profile: { ...profile, lengthMm: res.lengthMm },
                ...(res.diskLengthOverride !== undefined ? { diskLengthOverride: res.diskLengthOverride } : {}),
            },
            socketPos: res.socketPos,
            rerouted: res.rerouted,
            blocked: res.blocked,
        });
    }
}

/**
 * Batch-resolve branch contact-cone placements in native Rust (Rayon-parallel)
 * and seed `_branchConePlacementCache` so subsequent fan loops hit in O(1).
 */
export function prefetchBranchConePlacements(args: {
    mesh?: THREE.Mesh;
    settings?: SupportSettings;
    queries: ReadonlyArray<BranchConePrefetchQuery>;
}): void {
    const { mesh, queries } = args;
    if (!mesh?.geometry || queries.length < 4) return;
    const settings = args.settings ?? getSettings();
    const { entries, pendingKeys, pendingProfiles, pendingNative } = prepareBranchConePrefetch(
        mesh,
        settings,
        queries,
    );
    if (pendingNative.length < 4) return;
    perfMark('branch:cone-search');
    const solved = solveNativeBranchConePlacementBatch(mesh, pendingNative);
    perfMeasureWithSpike('branch:cone-search', 'branch:cone-search');
    if (!solved) return;
    storeBranchConePrefetchResults(entries, pendingKeys, pendingProfiles, solved);
}

/** Main-thread async batch prefetch for slice-verification closure. */
export async function prefetchBranchConePlacementsAsync(
    core: TauriCoreModule,
    args: {
        mesh?: THREE.Mesh;
        settings?: SupportSettings;
        queries: ReadonlyArray<BranchConePrefetchQuery>;
    },
): Promise<void> {
    const { mesh, queries } = args;
    if (!mesh?.geometry || queries.length === 0) return;
    const settings = args.settings ?? getSettings();
    const { entries, pendingKeys, pendingProfiles, pendingNative } = prepareBranchConePrefetch(
        mesh,
        settings,
        queries,
    );
    if (pendingNative.length === 0) return;
    const solved = await solveNativeBranchConePlacementBatchAsync(core, mesh, pendingNative);
    if (!solved) return;
    storeBranchConePrefetchResults(entries, pendingKeys, pendingProfiles, solved);
}

function cloneConePlacementResult(res: BranchConePlacementResult): BranchConePlacementResult {
    return {
        cone: {
            ...res.cone,
            pos: { x: res.cone.pos.x, y: res.cone.pos.y, z: res.cone.pos.z },
            normal: { x: res.cone.normal.x, y: res.cone.normal.y, z: res.cone.normal.z },
            ...(res.cone.surfaceNormal
                ? { surfaceNormal: { x: res.cone.surfaceNormal.x, y: res.cone.surfaceNormal.y, z: res.cone.surfaceNormal.z } }
                : {}),
            profile: { ...res.cone.profile },
        },
        socketPos: { x: res.socketPos.x, y: res.socketPos.y, z: res.socketPos.z },
        rerouted: res.rerouted,
        blocked: res.blocked,
    };
}

function buildBranchConeCacheKey(
    tipPos: Vec3,
    tipNormal: Vec3,
    effectiveConeAxis: Vec3,
    tipProfile: SupportTipProfile,
    edgeSafeguards: boolean,
    manual: boolean,
): string {
    return [
        tipPos.x, tipPos.y, tipPos.z,
        tipNormal.x, tipNormal.y, tipNormal.z,
        effectiveConeAxis.x, effectiveConeAxis.y, effectiveConeAxis.z,
        tipProfile.type,
        tipProfile.contactDiameterMm,
        tipProfile.bodyDiameterMm,
        tipProfile.lengthMm,
        tipProfile.penetrationMm,
        tipProfile.type === 'disk' ? (tipProfile.diskThicknessMm ?? '') : '',
        tipProfile.type === 'disk' ? (tipProfile.maxStandoffMm ?? '') : '',
        tipProfile.type === 'disk' ? (tipProfile.standoffAngleThreshold ?? '') : '',
        edgeSafeguards ? 1 : 0,
        manual ? 1 : 0,
    ].join('|');
}

function findBestBranchConePlacement(args: {
    tipPos: Vec3;
    tipNormal: Vec3;
    effectiveConeAxis: Vec3;
    tipProfile: SupportTipProfile;
    mesh?: THREE.Mesh;
    edgeSafeguards?: boolean;
    manual?: boolean;
}): BranchConePlacementResult {
    const {
        tipPos,
        tipNormal,
        effectiveConeAxis,
        tipProfile,
        mesh,
        edgeSafeguards = false,
        manual = true,
    } = args;

    let cacheEntries: Map<string, BranchConePlacementResult> | null = null;
    let cacheKey = '';
    if (mesh?.geometry) {
        const entries = getOrResetBranchConeCacheBucket(mesh);
        cacheKey = buildBranchConeCacheKey(tipPos, tipNormal, effectiveConeAxis, tipProfile, edgeSafeguards, manual);
        const hit = entries.get(cacheKey);
        if (hit) {
            return cloneConePlacementResult(hit);
        }
        cacheEntries = entries;
    }

    const storeAndReturn = (result: BranchConePlacementResult): BranchConePlacementResult => {
        if (cacheEntries) {
            if (cacheEntries.size >= BRANCH_CONE_CACHE_MAX_ENTRIES) {
                cacheEntries.clear();
            }
            cacheEntries.set(cacheKey, cloneConePlacementResult(result));
        }
        return result;
    };
    const nominalSocketTarget = buildNominalBranchSocketTarget(
        tipPos,
        tipNormal,
        effectiveConeAxis,
        tipProfile,
    );
    const directRes = buildAuthoredBranchConeWithStatus(
        tipPos, tipNormal, effectiveConeAxis, tipProfile, nominalSocketTarget, mesh, edgeSafeguards,
    );
    const directCone = directRes.cone;
    const directSocketPos = getFinalSocketPosition(directCone);

    const surfaceNormal = normalizeVectorOrFallback(
        new THREE.Vector3(tipNormal.x, tipNormal.y, tipNormal.z),
        new THREE.Vector3(0, 0, 1),
    );
    const coneStart = new THREE.Vector3(
        directCone.pos.x + (directCone.surfaceNormal?.x ?? tipNormal.x) * (directCone.diskLengthOverride ?? 0),
        directCone.pos.y + (directCone.surfaceNormal?.y ?? tipNormal.y) * (directCone.diskLengthOverride ?? 0),
        directCone.pos.z + (directCone.surfaceNormal?.z ?? tipNormal.z) * (directCone.diskLengthOverride ?? 0),
    );
    const desiredSocket = new THREE.Vector3(nominalSocketTarget.x, nominalSocketTarget.y, nominalSocketTarget.z);
    const desiredVector = desiredSocket.clone().sub(coneStart);
    const desiredDistance = Math.max(0.25, desiredVector.length());
    const desiredDirection = normalizeVectorOrFallback(desiredVector, surfaceNormal);
    const nominalLengthMm = tipProfile.lengthMm;

    const branchTangentComponent = new THREE.Vector3();
    const branchAxis = new THREE.Vector3();
    const branchCandidateSocket = new THREE.Vector3();
    const branchDirectScoreSocket = new THREE.Vector3();
    const scratchAxisVec = { x: 0, y: 0, z: 0 };
    const scratchSocketVec = { x: 0, y: 0, z: 0 };
    const tangentForward = desiredDirection.clone().sub(
        surfaceNormal.clone().multiplyScalar(desiredDirection.dot(surfaceNormal)),
    );
    if (tangentForward.lengthSq() < 0.000001) {
        tangentForward.copy(new THREE.Vector3(1, 0, 0).cross(surfaceNormal));
        if (tangentForward.lengthSq() < 0.000001) {
            tangentForward.copy(new THREE.Vector3(0, 1, 0).cross(surfaceNormal));
        }
    }
    tangentForward.normalize();
    const tangentRight = new THREE.Vector3().crossVectors(surfaceNormal, tangentForward).normalize();

    const best: {
        candidate: { cone: ContactCone; socketPos: Vec3; score: number } | null;
        preferred: { cone: ContactCone; socketPos: Vec3; score: number } | null;
    } = { candidate: null, preferred: null };
    const isPreferredCandidate = (cone: ContactCone, socketPos: Vec3): boolean => {
        if (coneLeanFromVerticalDeg(tipPos, socketPos) > MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG) {
            return false;
        }
        if (manual) {
            return true;
        }
        if (isRenderedConeSideWall(cone.normal)) {
            return false;
        }
        return coneKeepsContactHighest({
            coneAxis: cone.normal,
            socketPos,
            tipPos,
            bodyDiameterMm: cone.profile.bodyDiameterMm,
        });
    };
    const consider = (candidate: { cone: ContactCone; socketPos: Vec3; score: number }): void => {
        if (!best.candidate || candidate.score < best.candidate.score) best.candidate = candidate;
        if (!isPreferredCandidate(candidate.cone, candidate.socketPos)) {
            return;
        }
        if (!best.preferred || candidate.score < best.preferred.score) best.preferred = candidate;
    };

    const coneSdf = mesh ? getOrCreateCollisionSdf(mesh) : null;
    if (!mesh || isConePlacementClear(directCone, mesh, coneSdf, directRes.exactConeBlocked)) {
        consider({
            cone: directCone,
            socketPos: directSocketPos,
            score: scoreBranchConeCandidate({
                socketPos: branchDirectScoreSocket.set(directSocketPos.x, directSocketPos.y, directSocketPos.z),
                desiredSocket,
                cone: directCone,
                surfaceNormal,
                desiredDirection,
                nominalLengthMm,
            }),
        });
    }

    if (best.preferred !== null && best.preferred.score <= 1e-4) {
        return storeAndReturn({
            cone: best.preferred.cone,
            socketPos: best.preferred.socketPos,
            rerouted: false,
            blocked: false,
        });
    }

    for (const polarDeg of BRANCH_SOCKET_POLAR_DEG) {
        const polarRad = THREE.MathUtils.degToRad(polarDeg);
        const sinPolar = Math.sin(polarRad);
        const cosPolar = Math.cos(polarRad);
        const minSurfacePenalty = (1 - cosPolar) * 6.75;
        if (best.preferred !== null && minSurfacePenalty >= best.preferred.score - 1e-9) {
            break;
        }
        const azimuths = polarDeg === 0 ? [0] : BRANCH_SOCKET_AZIMUTH_DEG;

        for (const azimuthDeg of azimuths) {
            const azimuthRad = THREE.MathUtils.degToRad(azimuthDeg);
            const sinAzimuth = Math.sin(azimuthRad) * sinPolar;
            const cosAzimuth = Math.cos(azimuthRad) * sinPolar;
            branchTangentComponent.set(
                tangentForward.x * cosAzimuth + tangentRight.x * sinAzimuth,
                tangentForward.y * cosAzimuth + tangentRight.y * sinAzimuth,
                tangentForward.z * cosAzimuth + tangentRight.z * sinAzimuth,
            );
            branchAxis.set(
                surfaceNormal.x * cosPolar + branchTangentComponent.x,
                surfaceNormal.y * cosPolar + branchTangentComponent.y,
                surfaceNormal.z * cosPolar + branchTangentComponent.z,
            );
            if (branchAxis.lengthSq() < 0.000001) {
                continue;
            }
            branchAxis.normalize();

            if (branchAxis.dot(surfaceNormal) < 0.12) {
                continue;
            }

            const preSurfacePenalty = (1 - Math.max(-1, Math.min(1, branchAxis.dot(surfaceNormal)))) * 6.75;
            const preDesiredPenalty = (1 - Math.max(-1, Math.min(1, branchAxis.dot(desiredDirection)))) * 0.35;

            for (const stretch of BRANCH_SOCKET_STRETCH_FACTORS) {
                const candidateLength = Math.max(nominalLengthMm, nominalLengthMm * stretch);
                const preExtraLengthMm = Math.max(0, candidateLength - nominalLengthMm);
                if (
                    best.preferred !== null
                    && preSurfacePenalty
                        + preDesiredPenalty
                        + preExtraLengthMm * 5.5
                        + preExtraLengthMm * preExtraLengthMm * 1.6
                        >= best.preferred.score - 1e-9
                ) {
                    break;
                }
                branchCandidateSocket.copy(coneStart).addScaledVector(branchAxis, candidateLength);
                const candidateSocket = branchCandidateSocket;
                const lean = coneLeanFromVerticalDeg(tipPos, candidateSocket);
                const candidateScore = preSurfacePenalty
                    + preDesiredPenalty
                    + candidateSocket.distanceTo(desiredSocket) * 0.95
                    + preExtraLengthMm * 5.5
                    + preExtraLengthMm * preExtraLengthMm * 1.6;

                scratchAxisVec.x = branchAxis.x;
                scratchAxisVec.y = branchAxis.y;
                scratchAxisVec.z = branchAxis.z;
                const candidateExceedsPreferredLean = lean > MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG
                    || (!manual && isRenderedConeSideWall(scratchAxisVec));
                if (
                    best.preferred !== null
                    && (candidateExceedsPreferredLean || candidateScore >= best.preferred.score - 1e-9)
                ) {
                    continue;
                }
                if (!manual && !edgeSafeguards && lean > MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG) {
                    // Without edgeSafeguards socketPos matches candidateSocket, so
                    // isPreferredCandidate rejects (>75°); auto-mode treats !best.preferred
                    // as blocked anyway.
                    continue;
                }
                if (
                    best.preferred === null
                    && best.candidate !== null
                    && candidateExceedsPreferredLean
                    && candidateScore >= best.candidate.score - 1e-9
                ) {
                    continue;
                }

                scratchSocketVec.x = candidateSocket.x;
                scratchSocketVec.y = candidateSocket.y;
                scratchSocketVec.z = candidateSocket.z;
                const candidateRes = buildAuthoredBranchConeWithStatus(
                    tipPos,
                    tipNormal,
                    effectiveConeAxis,
                    tipProfile,
                    scratchSocketVec,
                    mesh,
                    edgeSafeguards,
                    !edgeSafeguards && coneSdf !== null,
                );
                const candidateCone = candidateRes.cone;

                if (!isConePlacementClear(candidateCone, mesh, coneSdf, candidateRes.exactConeBlocked)) {
                    continue;
                }

                const score = scoreBranchConeCandidate({
                    socketPos: branchCandidateSocket,
                    desiredSocket,
                    cone: candidateCone,
                    surfaceNormal,
                    desiredDirection,
                    nominalLengthMm,
                });

                consider({
                    cone: candidateCone,
                    socketPos: getFinalSocketPosition(candidateCone),
                    score,
                });
                if (best.preferred !== null && best.preferred.score <= 1e-9) {
                    return storeAndReturn({
                        cone: best.preferred.cone,
                        socketPos: best.preferred.socketPos,
                        rerouted:
                            Math.abs(best.preferred.socketPos.x - directSocketPos.x) > 0.0001
                            || Math.abs(best.preferred.socketPos.y - directSocketPos.y) > 0.0001
                            || Math.abs(best.preferred.socketPos.z - directSocketPos.z) > 0.0001,
                        blocked: false,
                    });
                }
            }
        }
    }

    // Auto placement hard-rejects horizontal side-wall cones (>75° from
    // vertical or socket rim above tip) instead of falling back to 80°–90°
    // cones; manual placement keeps the best clear candidate unblocked.
    if (!manual && !best.preferred) {
        const fallback = best.candidate;
        return storeAndReturn({
            cone: fallback ? fallback.cone : directCone,
            socketPos: fallback ? fallback.socketPos : directSocketPos,
            rerouted: false,
            blocked: true,
        });
    }

    // The steepest cone that clears wins over the nearest one that does not:
    // a contact served by a cone lying along the surface holds nothing up, and
    // the member bends into it at the socket, which is the junction the preview
    // reads as a near-horizontal whisker.
    const chosen = best.preferred ?? best.candidate;
    if (chosen) {
        const rerouted =
            Math.abs(chosen.socketPos.x - directSocketPos.x) > 0.0001
            || Math.abs(chosen.socketPos.y - directSocketPos.y) > 0.0001
            || Math.abs(chosen.socketPos.z - directSocketPos.z) > 0.0001;

        return storeAndReturn({
            cone: chosen.cone,
            socketPos: chosen.socketPos,
            rerouted,
            blocked: false,
        });
    }

    // Nothing cleared: the direct cone stands in, reported as blocked when a
    // mesh was there to block it.
    return storeAndReturn({
        cone: directCone,
        socketPos: directSocketPos,
        rerouted: false,
        blocked: mesh !== undefined,
    });
}

export interface BranchBuildInput {
    tipPos: Vec3;
    tipNormal: Vec3;
    modelId: string;
    parentKnot: Knot;
    mesh?: THREE.Mesh;
    /** Auto-support tier overrides — when absent, the global settings band
     *  is used (manual placement). Auto-placed branches must size from the
     *  auto-support tier, not the active trunk preset. */
    shaftDiameterMm?: number;
    tipContactDiameterMm?: number;
    /** Auto-support band tip profile; absent for manual placement. */
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    rootsDiameterMm?: number;
    /** Settings band to size from. Defaults to the live global settings, which is
     *  what a fresh placement wants. Rebuilding an existing branch passes that
     *  branch's own band instead, so editing it does not resize it to whatever
     *  the active preset happens to be. */
    settings?: SupportSettings;
    /** Contact tip profile to reuse verbatim instead of deriving one from
     *  `settings`. Its `lengthMm` is the nominal the socket search starts from;
     *  the solved length replaces it in the returned cone. */
    tipProfile?: SupportTipProfile;
    /** Explicit manual-placement override. When false (or omitted with an auto
     *  `tipContactDiameterMm`), cones exceeding 75° lean or lifting above their
     *  tip are hard-rejected; when true, manual placement remains unblocked. */
    manual?: boolean;
    /** Optional caller-resolved cone placement (e.g. hoisted across fan candidate hosts). */
    precomputedConePlacement?: BranchConePlacementResult;
    /** Optional caller-encoded settings hex matching the effective branch sizing overrides. */
    settingsCodeHex?: string;
}

export interface BranchBuildResult {
    branch: Branch;
    supportData: SupportData;
}

/**
 * Builds a branch with 2 segments and a middle joint (like trunks):
 * - Starts at the parent knot position
 * - Bottom segment: knot -> middle joint
 * - Top segment: middle joint -> socket joint
 * - Contact cone at the tip
 */
export function buildBranchData(input: BranchBuildInput): BranchBuildResult {
    const { tipPos, tipNormal, modelId, parentKnot, mesh } = input;

    const settings = input.settings ?? getSettings();
    const settingsCodeHex = input.settingsCodeHex
        ?? encodeSupportSettingsHex(applySizingOverridesToSettings(settings, {
            shaftDiameterMm: input.shaftDiameterMm,
            tipContactDiameterMm: input.tipContactDiameterMm,
            tipLengthMm: input.tipLengthMm,
            tipPenetrationMm: input.tipPenetrationMm,
            rootsDiameterMm: input.rootsDiameterMm,
        }));
    const rawShaftDiameter = input.shaftDiameterMm ?? settings.shaft.diameterMm;
    const contactDiaForFloor = input.tipProfile?.contactDiameterMm
        ?? input.tipContactDiameterMm
        ?? settings.tip.contactDiameterMm;
    const shaftDiameter = Math.max(contactDiaForFloor, rawShaftDiameter);
    const jointDiameter = getJointDiameter(shaftDiameter);

    if (mesh) {
        const manual = input.manual ?? (input.tipContactDiameterMm === undefined);
        const nativeBranch = buildNativeBranch(mesh, {
            modelId,
            tipPos,
            tipNormal,
            parentKnot: { id: parentKnot.id, pos: parentKnot.pos },
            shaftDiameterMm: rawShaftDiameter,
            settingsTipContactDiameterMm: settings.tip.contactDiameterMm,
            settingsTipBodyDiameterMm: settings.tip.bodyDiameterMm,
            settingsTipLengthMm: settings.tip.lengthMm,
            settingsTipPenetrationMm: settings.tip.penetrationMm,
            settingsTipConeAngleMode: settings.tip.coneAngleMode ?? 'normal',
            settingsTipAdaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
            ...(input.tipContactDiameterMm !== undefined
                ? { tipContactDiameterMm: input.tipContactDiameterMm }
                : {}),
            ...(input.tipLengthMm !== undefined ? { tipLengthMm: input.tipLengthMm } : {}),
            ...(input.tipPenetrationMm !== undefined
                ? { tipPenetrationMm: input.tipPenetrationMm }
                : {}),
            ...(input.tipProfile ? { tipProfile: input.tipProfile } : {}),
            manual,
            ...(input.precomputedConePlacement ? {
                precomputedConePlacement: {
                    cone: input.precomputedConePlacement.cone,
                    socketPos: input.precomputedConePlacement.socketPos,
                    rerouted: input.precomputedConePlacement.rerouted,
                    blocked: input.precomputedConePlacement.blocked,
                },
            } : {}),
        });
        if (nativeBranch) {
            const branchRecord = { ...nativeBranch.branch, settingsCodeHex } as Record<string, unknown>;
            delete branchRecord.generatedBy;
            const branch = branchRecord as unknown as Branch;
            const supportData: SupportData = {
                id: branch.id,
                startPos: parentKnot.pos,
                knot: parentKnot,
                segments: branch.segments,
                contactCone: branch.contactCone,
                ...(nativeBranch.blocked ? { error: 'COLLISION_WITH_MODEL' as const } : {}),
            };
            return { branch, supportData };
        }
    }

    let conePlacement = input.precomputedConePlacement;
    if (!conePlacement) {
        const coneAngleMode = settings.tip.coneAngleMode ?? 'normal';
        const adaptiveConeAngleOffsetDeg = settings.tip.adaptiveConeAngleOffsetDeg ?? 30;
        const { coneAxis } = resolveConeAxisPolicy({
            surfaceNormal: tipNormal,
            coneAngleMode,
            adaptiveConeAngleOffsetDeg,
        });
        const effectiveConeAxis = coneAxis ?? tipNormal;
        const rawTipProfile: SupportTipProfile = input.tipProfile ?? {
            type: 'disk',
            contactDiameterMm: input.tipContactDiameterMm ?? settings.tip.contactDiameterMm,
            bodyDiameterMm: settings.tip.bodyDiameterMm,
            lengthMm: input.tipLengthMm ?? settings.tip.lengthMm,
            penetrationMm: input.tipPenetrationMm ?? settings.tip.penetrationMm,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.5,
            standoffAngleThreshold: Math.PI / 4,
        };
        const tipProfile: SupportTipProfile = {
            ...rawTipProfile,
            bodyDiameterMm: Math.max(
                rawTipProfile.contactDiameterMm,
                Math.min(rawTipProfile.bodyDiameterMm, shaftDiameter),
            ),
        };
        const isManual = input.manual ?? (input.tipContactDiameterMm === undefined);
        perfMark('branch:cone-search');
        conePlacement = findBestBranchConePlacement({
            tipPos,
            tipNormal,
            effectiveConeAxis,
            tipProfile,
            mesh,
            // Manual placement (no auto tier contact) gets the Pen-A1 safeguards.
            edgeSafeguards: Boolean(mesh && isManual),
            manual: isManual,
        });
        perfMeasureWithSpike('branch:cone-search', 'branch:cone-search');
    }
    const { cone: authoredCone, socketPos, rerouted, blocked } = conePlacement;

    const socketJoint: Joint = {
        id: uuidv4(),
        pos: socketPos,
        diameter: jointDiameter,
    };

    const knotPos = parentKnot.pos;
    const socketVec = new THREE.Vector3(socketPos.x, socketPos.y, socketPos.z);
    const knotVec = new THREE.Vector3(knotPos.x, knotPos.y, knotPos.z);
    const span = socketVec.clone().sub(knotVec);
    const spanLength = span.length();
    const spanDirection = spanLength > 0.000001
        ? span.clone().normalize()
        : new THREE.Vector3(authoredCone.normal.x, authoredCone.normal.y, authoredCone.normal.z).normalize();

    const joints: Joint[] = [];
    const segments: Segment[] = [];

    const addJoint = (pos: Vec3): Joint => ({
        id: uuidv4(),
        pos,
        diameter: jointDiameter,
    });

    if (rerouted && spanLength > 1.8) {
        const approachBackoff = Math.min(Math.max(spanLength * 0.28, 0.9), Math.max(spanLength - 0.65, 0.9));
        const approachVec = socketVec.clone().sub(spanDirection.clone().multiplyScalar(approachBackoff));
        const approachDistanceToKnot = approachVec.distanceTo(knotVec);

        if (approachDistanceToKnot > 0.6) {
            const middleVec = knotVec.clone().lerp(approachVec, 0.5);
            const middleJoint = addJoint({ x: middleVec.x, y: middleVec.y, z: middleVec.z });
            const approachJoint = addJoint({ x: approachVec.x, y: approachVec.y, z: approachVec.z });
            joints.push(middleJoint, approachJoint);

            segments.push(
                {
                    id: uuidv4(),
                    diameter: shaftDiameter,
                    topJoint: middleJoint,
                    bottomJoint: undefined,
                },
                {
                    id: uuidv4(),
                    diameter: shaftDiameter,
                    topJoint: approachJoint,
                    bottomJoint: middleJoint,
                },
                {
                    id: uuidv4(),
                    diameter: shaftDiameter,
                    topJoint: socketJoint,
                    bottomJoint: approachJoint,
                },
            );
        }
    }

    if (segments.length === 0) {
        const middleJointPos: Vec3 = {
            x: (knotPos.x + socketPos.x) / 2,
            y: (knotPos.y + socketPos.y) / 2,
            z: (knotPos.z + socketPos.z) / 2,
        };

        const middleJoint = addJoint(middleJointPos);
        joints.push(middleJoint);

        segments.push(
            {
                id: uuidv4(),
                diameter: shaftDiameter,
                topJoint: middleJoint,
                bottomJoint: undefined,
            },
            {
                id: uuidv4(),
                diameter: shaftDiameter,
                topJoint: socketJoint,
                bottomJoint: middleJoint,
            },
        );
    }

    const contactCone: ContactCone = {
        ...authoredCone,
        id: uuidv4(),
        socketJointId: socketJoint.id,
    };

    const branchId = uuidv4();
    const branch: Branch = {
        id: branchId,
        typeId: 'branch',
        modelId,
        settingsCodeHex,
        parentKnotId: parentKnot.id,
        segments,
        contactCone,
    };

    const supportData: SupportData = {
        id: branchId,
        startPos: parentKnot.pos,
        knot: parentKnot,
        segments,
        contactCone,
        ...(blocked ? { error: 'COLLISION_WITH_MODEL' as const } : {}),
    };

    return { branch, supportData };
}

/**
 * Re-stamps rebuilt branch geometry with the ids the branch already carried.
 *
 * A tip drag rebuilds the whole branch on every pointer move. Fresh ids there
 * change the contact cone's id, which drops its selection and unmounts the
 * drag HUD mid-drag, and would detach any knot hosted on the branch's own
 * shafts once the drag commits. Segments and joints are matched by position:
 * geometry the rebuild adds keeps its new ids.
 */
export function remapBranchGeometryIds(rebuilt: Branch, previous: Branch): Branch {
    const jointIdMap = new Map<string, string>();

    rebuilt.segments.forEach((segment, index) => {
        const previousTopJoint = previous.segments[index]?.topJoint;
        if (segment.topJoint && previousTopJoint) {
            jointIdMap.set(segment.topJoint.id, previousTopJoint.id);
        }
    });

    const remapJoint = (joint?: Joint): Joint | undefined => {
        if (!joint) return joint;
        const mappedId = jointIdMap.get(joint.id);
        return mappedId ? { ...joint, id: mappedId } : joint;
    };

    const segments: Segment[] = rebuilt.segments.map((segment, index) => ({
        ...segment,
        id: previous.segments[index]?.id ?? segment.id,
        topJoint: remapJoint(segment.topJoint),
        bottomJoint: remapJoint(segment.bottomJoint),
    }));

    const contactCone: ContactCone | undefined = rebuilt.contactCone
        ? {
            ...rebuilt.contactCone,
            id: previous.contactCone?.id ?? rebuilt.contactCone.id,
            socketJointId: rebuilt.contactCone.socketJointId
                ? jointIdMap.get(rebuilt.contactCone.socketJointId) ?? rebuilt.contactCone.socketJointId
                : rebuilt.contactCone.socketJointId,
        }
        : rebuilt.contactCone;

    return { ...rebuilt, segments, contactCone };
}
