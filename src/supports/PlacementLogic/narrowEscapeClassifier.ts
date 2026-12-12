import * as THREE from 'three';
import type { SupportSettings } from '../Settings/types';
import type { ContactCone, ContactDiskProfile, SupportTipProfile } from '../SupportPrimitives/ContactCone/types';
import type { TrunkBuildResult } from '../SupportTypes/Trunk/trunkBuilder';
import {
    measureHorizontalCrossSectionAtZ,
    measureLocalFreeWidthBoundsMm,
    type HorizontalCrossSection,
} from '../autoSupport/spikeTwigRouter';
import { trunkHasUnstableDiagonal } from '../autoSupport/treeSynthesis';
import { contactEndpointsFor, type SupportTypeId } from '../supportTypeRegistry';
import type { ContactDisk, Segment, Vec3 } from '../types';
import { getOrCreateSDFCache, hasWarmSDFCache } from './Pathfinding/SDFCachePool';
import {
    computeThinWallMaxSafePenetrationMm,
    extractSphericalCapDescriptor,
    type SphericalCapDescriptor,
} from './PlacementNormalSynthesis';
import { calculateRawWorldNormal } from './PlacementUtils';
import { isContactConeFrustumClearOnMesh } from './contactConeInvariant';
import {
    closestSurfaceDistanceViaBvh,
    findLowestDownwardCapPointWithinRadius,
    measureBvhHorizontalCrossSectionAtZ,
    measureBvhTangentBoundsMm,
} from './narrowEscapeBvh';
import { isPointSolidViaBvhRayParity } from './shortBridgeProbe';

const _DOWNWARD_AXIS: Readonly<Vec3> = { x: 0, y: 0, z: -1 };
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

/** A bridge always has a shaft; which contacts hang off it is declared. */
export type BridgingEntity = { id: string; segments: Segment[] };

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

export function clampConeMaxSafePenetration(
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

export function applyManualBridgeEdgeSafeguards(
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

export function isRescuedEntityConeClearOnMesh(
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
