import * as THREE from 'three';
import type { SupportSettings } from '../Settings/types';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import { recomputeContactConeForMovedDisk } from '../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { buildTrunkData, type TrunkBuildInput, type TrunkBuildResult } from '../SupportTypes/Trunk/trunkBuilder';
import { getSnapshot } from '../state';
import type { SupportState, Vec3 } from '../types';
import { decideGridPlacement } from './Grid';
import { hasWarmSDFCache } from './Pathfinding/SDFCachePool';
import type { CavityBridgeBuildResult, ManualCavityBridgeMode } from './cavityBridgePlacement';
import { isContactConeFrustumClearOnMesh } from './contactConeInvariant';
import { isColdRescuedTrunkClearViaBvh } from './narrowEscapeBvh';
import {
    clampConeMaxSafePenetration,
    isRescuedEntityConeClearOnMesh,
    isRoutedTrunkUnstableForManualEscape,
    resolveGrazedDownwardApexNormal,
} from './narrowEscapeClassifier';

export type ManualEscapeResolveFn = (
    escapeTipPos: Vec3,
    escapeTipNormal: Vec3,
    escapeOptions: {
        mode: Exclude<ManualCavityBridgeMode, 'auto'>;
        probeNormal?: Vec3;
        wasGrazedSteepFlank?: boolean;
        residualFlankCapMm?: number;
    },
) => CavityBridgeBuildResult | null;

export type GrazedSteepAngleOutcome =
    | { kind: 'trunk'; trunkBuild: TrunkBuildResult }
    | { kind: 'grid_decision'; decision: ReturnType<typeof decideGridPlacement> }
    | { kind: 'bridge'; bridge: CavityBridgeBuildResult }
    | { kind: 'reject' };

export function resolveGrazedSteepAnglePlacement(args: {
    hit: THREE.Intersection | null;
    tipPos: Vec3;
    tipNormal: Vec3;
    modelId: string;
    mesh: THREE.Mesh | undefined;
    settings: SupportSettings;
    isGridMode: boolean;
    isOverriddenBand: boolean;
    isPreview: boolean;
    overrides?: TrunkBuildInput['overrides'];
    contactOverrideSettings?: SupportSettings;
    snapshot?: SupportState;
    resolveBridge: ManualEscapeResolveFn;
}): GrazedSteepAngleOutcome {
    const { hit, tipPos, tipNormal, modelId, mesh, settings, isGridMode, isOverriddenBand, isPreview, overrides, contactOverrideSettings, snapshot, resolveBridge } = args;
    if (!mesh) return { kind: 'reject' };
    const effectiveSnapshot = snapshot ?? getSnapshot();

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
            settings,
            overrides,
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
                    snapshot: effectiveSnapshot,
                    candidate: trunkCandidate,
                    tipPos: rescued.apexPos,
                    tipNormal: rescued.apexNormal,
                    modelId,
                    mesh: undefined,
                    isPreview: true,
                    overrides,
                    contactOverrideSettings,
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
            settings,
            overrides,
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
                    snapshot: effectiveSnapshot,
                    candidate: trunkCandidate,
                    tipPos: rescued.apexPos,
                    tipNormal: rescued.apexNormal,
                    modelId,
                    mesh,
                    isPreview,
                    overrides,
                    contactOverrideSettings,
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

export function shouldFallbackFromGridRejection(args: {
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
