import { useCallback, useState, useEffect, useRef } from 'react';
import * as THREE from 'three';
import { addKnot, addRoot, addSupportEntityWithHistory, asOneSupportEdit, getSnapshot, updateKnot } from '../../state';
import { useInteractionStatus } from '../../interaction/useInteractionStatus';
import { getSupportNavigationActive } from '../../interaction/navigationActiveStore';
import { buildTrunkData } from './trunkBuilder';
import { computeAndApplySupportDiameterProfile } from './TrunkReplacement';
import { resolveExternalSupportPlacementGuidance } from '../../PlacementLogic/placementGuidanceProvider';
import type { SupportData } from '../../rendering/SupportBuilder';
import { markPlacementSurface, markSupportDataPlacementSurface, type PlacementSurface } from '../../PlacementLogic/placementSurface';
import type { LimitationCode, Roots, Vec3, WarningCode } from '../../types';
import { calculateRawWorldNormal, calculateSmoothedNormal } from '../../PlacementLogic/PlacementUtils';
import { getSettings } from '../../Settings/state';
import type { SupportSettings } from '../../Settings/types';
import { decideGridPlacement } from '../../PlacementLogic/Grid';
import { cascadeExtras, getSupportTypeDescriptor, buildContactOverride, resolveSupportTypeIdOf, selectTypeForPlacement, type SupportTypeId, updateSupportEntity } from '../../supportTypeRegistry';
import { clearSupportSelection } from '../../interaction/shared/selection/selectionController';
import { isContactDiskHudInteractionActive, shouldSuppressContactDiskHudPlacementCommit } from '../../SupportPrimitives/ContactDisk/contactDiskHudInteraction';
import { perfMark, perfMeasureWithSpike, perfEndFrame } from '../../PlacementLogic/Pathfinding/pathfindingPerf';
import { resolveConeAxisPolicy } from '../../PlacementLogic/ConeAxisPolicy';
import { hasWarmSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { getSupportPathfindingDebugEnabled, setSupportPathfindingDebugSnapshot } from '../../PlacementLogic/Pathfinding/pathfindingDebugState';
import {
    buildCavityBridge,
    CAVITY_PREVIEW_CACHE_BROAD_POS_EPSILON_MM,
    CAVITY_PREVIEW_CACHE_NARROW_POS_EPSILON_MM,
    classifyLocalNarrowEscapeFeature,
    isRoutedTrunkUnstableForManualEscape,
    resolveGrazedDownwardApexNormal,
    resolveGrazedSteepAnglePlacement,
    shouldFallbackFromGridRejection,
    type BuildCavityBridgeOptions,
    type CavityBridgeBuildResult,
    type GrazedSteepAngleOutcome,
    type ManualCavityBridgeMode,
} from '../../PlacementLogic/cavityBridgePlacement';

export {
    buildCavityBridge,
    CAVITY_PREVIEW_CACHE_BROAD_POS_EPSILON_MM,
    CAVITY_PREVIEW_CACHE_NARROW_POS_EPSILON_MM,
    classifyLocalNarrowEscapeFeature,
    isRoutedTrunkUnstableForManualEscape,
    resolveGrazedDownwardApexNormal,
    resolveGrazedSteepAnglePlacement,
};
export type { BuildCavityBridgeOptions, CavityBridgeBuildResult, GrazedSteepAngleOutcome, ManualCavityBridgeMode };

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
// Cavity preview cache constants & hit helpers (pure placement logic lives in
// `src/supports/PlacementLogic/cavityBridgePlacement.ts`)
// ---------------------------------------------------------------------------

const CAVITY_PREVIEW_CACHE_NORMAL_DOT_MIN = 0.99;
const CAVITY_PREVIEW_CACHE_MISS_MAX_AGE_MS = 220;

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

    const commitTrunkBuild = useCallback((trunkBuild: ReturnType<typeof buildTrunkData>, placementSurface?: PlacementSurface, roiId?: string) => {
        const markedBuild = markTrunkBuildPlacementSurface(trunkBuild, placementSurface);
        // The action and the payload are both declared by the type, so neither
        // is written here. Resolved before the write: an unstamped trunk used to
        // land in the store with no history entry behind it.
        const trunkTypeId = resolveSupportTypeIdOf(markedBuild.trunk);
        if (!trunkTypeId) return;
        const rootToSave = roiId ? { ...markedBuild.root, roiId } : markedBuild.root;
        const trunkToSave = roiId ? { ...markedBuild.trunk, roiId } : markedBuild.trunk;
        // One write: a root alone is a root no trunk claims, and the renderer culls those.
        asOneSupportEdit(() => {
            addRoot(rootToSave);
            addSupportEntityWithHistory(trunkTypeId, trunkToSave);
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
            settings?: SupportSettings;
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
            settings: escapeOptions.settings,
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
        const baseSettings = getSettings();
        const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
        const localPoint = mesh ? mesh.worldToLocal(hit.point.clone()) : undefined;
        const guidance = resolveExternalSupportPlacementGuidance(
            modelId,
            mesh?.geometry,
            hit.faceIndex,
            localPoint,
            mesh,
        );
        if (guidance?.isBlocker && !forcePlaceOverrideRef.current) {
            setPreviewData((prev) => (prev === null ? prev : null));
            setPreviewError('COLLISION_WITH_MODEL');
            setPreviewWarning((prev) => (prev === null ? prev : null));
            perfEndFrame();
            return;
        }
        const settings = guidance?.effectiveSettings ?? baseSettings;
        const guidanceOverrides = guidance?.overrides;
        const isGridMode = Boolean(settings.grid?.enabled && settings.grid.spacingMm > 0);
        const claimedType = selectTypeForPlacement('tipHeight', tipPos.z);
        const isOverriddenBand = !!claimedType && !!buildContactOverride(claimedType);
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
                overrides: guidanceOverrides,
                isGridMode,
                isOverriddenBand,
                isPreview: true,
                resolveBridge: (epPos, epNormal, escapeOpts) =>
                    resolveCavityBridgePreview(hit, epPos, epNormal, modelId, mesh, { ...escapeOpts, settings }),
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
            settings,
            overrides: guidanceOverrides,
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
                overrides: guidanceOverrides,
                isGridMode,
                isOverriddenBand,
                isPreview: true,
                resolveBridge: (epPos, epNormal, escapeOpts) =>
                    mesh ? resolveCavityBridgePreview(hit, epPos, epNormal, modelId, mesh, { ...escapeOpts, settings }) : null,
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
            overrides: guidanceOverrides,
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
        
        const baseSettings = getSettings();
        const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
        const localPoint = mesh ? mesh.worldToLocal(hit.point.clone()) : undefined;
        const guidance = resolveExternalSupportPlacementGuidance(
            modelId,
            mesh?.geometry,
            hit.faceIndex,
            localPoint,
            mesh,
        );
        if (guidance?.isBlocker && !forcePlaceOverrideRef.current) return;
        const roiId = guidance?.roiId ?? undefined;
        const settings = guidance?.effectiveSettings ?? baseSettings;
        const guidanceOverrides = guidance?.overrides;
        const isGridMode = Boolean(settings.grid?.enabled && settings.grid.spacingMm > 0);
        const claimedType = selectTypeForPlacement('tipHeight', tipPos.z);
        const isOverriddenBand = !!claimedType && !!buildContactOverride(claimedType);

        // Grid mode routes too: the router commits its base to a legal grid
        // node when the grid is on, and the resolver below adopts that node
        // rather than re-deriving one from a straight drop.
        const result = buildTrunkData({
            tipPos,
            tipNormal,
            modelId,
            mesh,
            settings,
            overrides: guidanceOverrides,
        });

        const commitBridge = (cavityBridge: CavityBridgeBuildResult) => {
            const marked = markPlacementSurface(cavityBridge.kind, cavityBridge.entity, placementSurface);
            const stamped = roiId ? { ...marked, roiId } : marked;
            addSupportEntityWithHistory(
                cavityBridge.kind,
                stamped,
            );
            clearSupportSelection();
            clearPreview();
        };

        const commitPlacedGridDecision = (placedDecision: Extract<ReturnType<typeof decideGridPlacement>, { kind: 'place' }>) => {
            const { typeId, entity: placed, supplied, hostedBy } = placedDecision.placed;
            const markedEntity = markPlacementSurface(typeId, placed, placementSurface);
            const entity = roiId ? { ...markedEntity, roiId } : markedEntity;

            const descriptor = getSupportTypeDescriptor(typeId);
            asOneSupportEdit(() => {
                for (const edge of descriptor.edges) {
                    const primitive = supplied[edge.field];
                    if (!primitive) continue;
                    if (edge.to === 'roots') {
                        const rootPrimitive = primitive as Roots;
                        addRoot(roiId ? { ...rootPrimitive, roiId } : rootPrimitive);
                    } else if (edge.to === 'knots') addKnot(primitive as never);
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
                commitTrunkBuild(result, placementSurface, roiId);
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
                overrides: guidanceOverrides,
                isGridMode,
                isOverriddenBand,
                isPreview: false,
                resolveBridge: (epPos, epNormal, escapeOpts) =>
                    mesh
                        ? buildCavityBridge(epPos, epNormal, modelId, mesh, undefined, {
                            ...escapeOpts,
                            isPreview: false,
                            settings,
                        })
                        : null,
            });
            if (grazedOutcome.kind === 'trunk') {
                commitTrunkBuild(grazedOutcome.trunkBuild, placementSurface, roiId);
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
                commitTrunkBuild(result, placementSurface, roiId);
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
                            ? { mode: 'manualNarrowEscape', isPreview: false, probeNormal: feature.probeNormal, settings }
                            : { mode: 'manualBroadCavity', isPreview: false, settings },
                    );
                    if (cavityBridge) {
                        commitBridge(cavityBridge);
                        return;
                    }
                }
                if (forcePlaceOverrideRef.current && (result.stagnated || result.exhaustedBudget || result.error)) {
                    commitTrunkBuild(result, placementSurface, roiId);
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
                        settings,
                    });
                    if (cavityBridge) {
                        commitBridge(cavityBridge);
                        return;
                    }
                }
            }

            if (result.error) {
                if (forcePlaceOverrideRef.current) {
                    commitTrunkBuild(result, placementSurface, roiId);
                }
                return;
            }

            commitTrunkBuild(result, placementSurface, roiId);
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
            overrides: guidanceOverrides,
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
                            settings,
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
                        ? { mode: 'manualNarrowEscape', isPreview: false, probeNormal: feature.probeNormal, settings }
                        : { mode: 'manualBroadCavity', isPreview: false, settings },
                );
                if (cavityBridge) {
                    commitBridge(cavityBridge);
                    return;
                }
            }
            if (forcePlaceOverrideRef.current) {
                commitTrunkBuild(result, placementSurface, roiId);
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
                        ? { mode: 'manualNarrowEscape', isPreview: false, probeNormal: narrowFeature.probeNormal, settings }
                        : { mode: 'manualBroadCavity', isPreview: false, settings },
                );
                if (cavityBridge) {
                    commitBridge(cavityBridge);
                    return;
                }
            }
            if (forcePlaceOverrideRef.current && decision.trunkBuild) {
                commitTrunkBuild(decision.trunkBuild, placementSurface, roiId);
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
