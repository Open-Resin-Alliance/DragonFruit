import * as THREE from 'three';
import { getSettings } from '../Settings/state';
import type { SupportSettings } from '../Settings/types';
import type { ContactCone } from '../SupportPrimitives/ContactCone/types';
import type { SupportData } from '../rendering/SupportBuilder';
import {
    bridgeMayLandSideways,
    buildContactBridge,
    contactEndpointsFor,
    getSupportTypeDescriptor,
    selectTypeForPlacement,
    type SupportOriginId,
    type SupportTypeId,
} from '../supportTypeRegistry';
import type { ContactDisk, Vec3 } from '../types';
import { isShaftBlocked } from './CollisionAvoidance';
import { checkShaftCollision, checkShortBridgeCollision } from './CollisionUtils';
import { hasWarmSDFCache } from './Pathfinding/SDFCachePool';
import { isContactConeFrustumClearOnMesh } from './contactConeInvariant';
import {
    applyManualBridgeEdgeSafeguards,
    classifyLocalNarrowEscapeFeature,
    isRoutedTrunkUnstableForManualEscape,
    resolveGrazedDownwardApexNormal,
    type BridgingEntity,
} from './narrowEscapeClassifier';
import {
    resolveGrazedSteepAnglePlacement,
    shouldFallbackFromGridRejection,
    type GrazedSteepAngleOutcome,
    type ManualEscapeResolveFn,
} from './grazedSteepFlankPlacement';
import { probeAngledShortBridge } from './shortBridgeProbe';

export {
    classifyLocalNarrowEscapeFeature,
    isRoutedTrunkUnstableForManualEscape,
    resolveGrazedDownwardApexNormal,
    resolveGrazedSteepAnglePlacement,
    shouldFallbackFromGridRejection,
};
export type {
    BridgingEntity,
    GrazedSteepAngleOutcome,
    ManualEscapeResolveFn,
};

const _cavityRaycaster = new THREE.Raycaster();
const _downDir = new THREE.Vector3(0, 0, -1);

export const CAVITY_PREVIEW_CACHE_NARROW_POS_EPSILON_MM = 0.15;
export const CAVITY_PREVIEW_CACHE_BROAD_POS_EPSILON_MM = 0.50;

export type ManualCavityBridgeMode = 'auto' | 'manualBroadCavity' | 'manualNarrowEscape';

export interface BuildCavityBridgeOptions {
    mode?: ManualCavityBridgeMode;
    isPreview?: boolean;
    probeNormal?: Vec3;
    wasGrazedSteepFlank?: boolean;
    residualFlankCapMm?: number;
    settings?: SupportSettings;
}

export type CavityBridgeBuildResult = {
    kind: SupportTypeId;
    supportData: SupportData;
    entity: BridgingEntity;
};

/** Pure non-React mirror of `supportDataForEntity` so headless callers avoid pulling renderer modules. */
function buildBridgeSupportData(
    typeId: SupportTypeId,
    entity: BridgingEntity,
): SupportData {
    const data: SupportData = { id: entity.id, segments: entity.segments };
    const fields = entity as unknown as Record<string, unknown>;
    for (const { kind, field } of contactEndpointsFor(typeId)) {
        const contact = fields[field];
        if (!contact) continue;
        if (kind === 'cone') (data.contactCones ??= []).push(contact as ContactCone);
        else (data.contactDisks ??= []).push(contact as ContactDisk);
    }
    return data;
}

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
    sizing?: { tipContactDiameterMm: number; shaftDiameterMm: number; origin?: SupportOriginId },
    options?: BuildCavityBridgeOptions,
): CavityBridgeBuildResult | null {
    const mode: ManualCavityBridgeMode = options?.mode ?? 'auto';
    const settings = options?.settings ?? getSettings();
    const cutoff = settings.meshToMesh?.stickVsTwigCutoffMm ?? 5;
    const BELOW_EPS_MM = 0.1;
    const FLOOR_Z_MIN = 0.35;
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);

    type Candidate = { hit: THREE.Intersection; normal: THREE.Vector3 };
    const MAX_HIT_SCAN = 64;

    const scanDownFrom = (ox: number, oy: number, oz: number): { floor: Candidate | null; first: Candidate | null } => {
        _cavityRaycaster.set(new THREE.Vector3(ox, oy, oz), _downDir);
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
        ): CavityBridgeBuildResult | null => {
            const baseOrigin = new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z)
                .addScaledVector(new THREE.Vector3(tipNormal.x, tipNormal.y, tipNormal.z), offsetMm);
            baseOrigin.z -= zNudgeMm;

            const runSearch = (radii: readonly number[]): { hit: Candidate | null; usedExtendedReach: boolean } => {
                let firstBelow: Candidate | null = null;
                for (const radiusMm of radii) {
                    const steps = radiusMm === 0 ? 1 : 8;
                    for (let i = 0; i < steps; i++) {
                        const angle = (i / steps) * Math.PI * 2;
                        const { floor, first } = scanDownFrom(
                            baseOrigin.x + Math.cos(angle) * radiusMm,
                            baseOrigin.y + Math.sin(angle) * radiusMm,
                            baseOrigin.z,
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

            const built = buildContactBridge(kind, {
                modelId,
                aPos: tipPos,
                aNormal: tipNormal,
                bPos,
                bNormal,
                shaftDiameterMm: sizing?.shaftDiameterMm,
                tipContactDiameterMm: sizing?.tipContactDiameterMm,
                ...(options?.settings ? { settings: options.settings } : {}),
                ...(sizing?.origin ? { origin: sizing.origin } : {}),
            });
            if (!built) return null;
            const entity = built.entity as BridgingEntity;

            const seg = entity.segments[0];
            const start = seg?.bottomJoint?.pos ?? bPos;
            const end = seg?.topJoint?.pos ?? tipPos;
            const radius = (seg?.diameter ?? sizing?.shaftDiameterMm ?? 1) / 2 + (shortBridge ? shortMarginMm : 0.15);
            const blocked = shortBridge
                ? checkShortBridgeCollision(start, end, radius, mesh).hit
                : isShaftBlocked(start, end, radius, mesh);
            if (blocked) return null;

            return { kind, entity, supportData: buildBridgeSupportData(kind, entity) };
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
                ...(options?.settings ? { settings: options.settings } : {}),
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
            return { kind: 'twig', entity, supportData: buildBridgeSupportData('twig', entity) };
        }
        if (!options?.wasGrazedSteepFlank) return null;
        // Grazed narrow spike missing <= 12 mm angled reach falls back to vertical floor search (<= 17 rays)
        return buildCavityBridge(tipPos, probeNormal, modelId, mesh, sizing, {
            mode: 'manualBroadCavity',
            isPreview,
            residualFlankCapMm: options.residualFlankCapMm,
            settings,
        });
    }

    // mode === 'manualBroadCavity': vertical floor search only (<= 17 rays on isPreview: true)
    const OFFSET_MM = 0.5;
    const baseOrigin = new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z)
        .addScaledVector(new THREE.Vector3(tipNormal.x, tipNormal.y, tipNormal.z), OFFSET_MM);
    baseOrigin.z -= OFFSET_MM * 0.1;

    const nearRadii: readonly number[] = isPreview ? [0, 1.0, 2.25] : [0, 0.75, 1.5, 2.25];
    let firstBelow: Candidate | null = null;
    let chosen: Candidate | null = null;
    for (const radiusMm of nearRadii) {
        const steps = radiusMm === 0 ? 1 : 8;
        for (let i = 0; i < steps; i++) {
            const angle = (i / steps) * Math.PI * 2;
            const { floor, first } = scanDownFrom(
                baseOrigin.x + Math.cos(angle) * radiusMm,
                baseOrigin.y + Math.sin(angle) * radiusMm,
                baseOrigin.z,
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

    const built = buildContactBridge(kind, {
        modelId,
        aPos: tipPos,
        aNormal: tipNormal,
        bPos,
        bNormal,
        shaftDiameterMm: sizing?.shaftDiameterMm,
        tipContactDiameterMm: sizing?.tipContactDiameterMm,
        ...(options?.settings ? { settings: options.settings } : {}),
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

    return { kind, entity, supportData: buildBridgeSupportData(kind, entity) };
}
