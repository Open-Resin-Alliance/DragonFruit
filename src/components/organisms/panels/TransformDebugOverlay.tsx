import React from 'react';
import * as THREE from 'three';
import type { SliceExportArtifact, SliceExportResult } from '@/features/slicing/sliceExportOrchestrator';
import type { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import type { useTransformManager } from '@/features/transform/useTransformManager';
import { SupportInspectorPanel } from '@/supports/SupportInspectorPanel';
import { Card, CardHeader } from '@/components/atoms/Card';
import { bracePlacementStore } from '@/supports/SupportTypes/Brace/bracePlacementState';
import { getModelIdForSupportEntityId } from '@/supports/state';
import { recomputeOn } from '@/utils/compilerControlFlow';
import { hotkeyStore, isActionActiveSync } from '@/hotkeys/hotkeyStore';
import { readTransformDebugTimeline } from './transformDebugTimeline';
import {
    formatDebugLatencyMs,
    formatDebugNumber,
    formatDebugTime,
    formatDebugVec3,
} from './transformDebugFormat';

type DebugStamp = { perfMs: number; epochMs: number };
type Vec3Like = { x: number; y: number; z: number };

/**
 * The parts of the transform/history commit pipeline the readout shows. Home
 * still owns these refs, so it supplies a reader rather than the values: the
 * handlers that write them are moving (#1114, #937, #936) and this stays put.
 */
export type TransformPipelineDebug = {
    dragGroup: THREE.Object3D | null;
    pendingModelId: string | null;
    pendingDescription: string | null;
    pendingHasAfter: boolean;
    pendingBeforeRotation: Vec3Like | null;
    pendingAfterRotation: Vec3Like | null;
    commitRequested: boolean;
    commitNonce: number;
    pendingResync: boolean;
    suppressNextPersistence: boolean;
    skipToken: { operation: string; modelId: string } | null;
    pendingRotateGizmoModelId: string | null;
    lastResult: string;
    lastReason: string;
    lastModelId: string | null;
    lastDescription: string | null;
    lastExpectedNonce: number | null;
    lastScheduledNonce: number | null;
    lastUndoCountBefore: number | null;
    lastUndoCountAfter: number | null;
    lastPushApplied: boolean | null;
    lastAt: DebugStamp | null;
};

export type TransformDebugOverlayProps = {
    scene: ReturnType<typeof useSceneCollectionManager>;
    transformMgr: ReturnType<typeof useTransformManager>;
    displayActiveModelId: string | null;
    readTransformPipelineDebug: () => TransformPipelineDebug;
    printingPreviewTotalLayers: number;
    printingSelectedLayer: number;
    printingDisplayedLayer: number;
    isPrintingLayerScrubbing: boolean;
    shouldShowScrubPreview: boolean;
    printingSendProgress: number;
    printingSendBusy: boolean;
    printingSendStageText: string | null;
    printingLayerPreviewUrlAt: (layerNumber: number) => string | null;
    printingLayerPreviewCount: number;
    printingArtifact: SliceExportArtifact | null;
    printingUploadDialogOpen: boolean;
    printingUploadDialogStage: 'uploading' | 'processing' | 'ready' | 'starting' | 'failed' | 'started';
    printingUploadDisplayProgress: number;
    printingReadyPlateId: number | null;
    printingPrintNowBusy: boolean;
    printingSendStatusText: string | null;
    printingSlicingBenchmark: SliceExportResult['benchmark'] | null;
};

const SHAFT_HOVER_NONE: { segmentId: string | null; point: Vec3Like | null } = {
    segmentId: null,
    point: null,
};

/** Its own listener, so Home's copy can stay scoped to the context menu. */
function useShaftHoverReadout(isOpen: boolean) {
    const [hover, setHover] = React.useState(SHAFT_HOVER_NONE);

    React.useEffect(() => {
        if (!isOpen) return;

        const onHover = (evt: Event) => {
            const detail = (evt as CustomEvent<{ segmentId?: string | null; point?: Vec3Like | null }>).detail;
            setHover({ segmentId: detail?.segmentId ?? null, point: detail?.point ?? null });
        };

        const onLeave = (evt: Event) => {
            const detail = (evt as CustomEvent<{ segmentId?: string | null }>).detail;
            setHover((prev) => (!detail?.segmentId || prev.segmentId === detail.segmentId ? SHAFT_HOVER_NONE : prev));
        };

        window.addEventListener('shaft-hover', onHover as EventListener);
        window.addEventListener('shaft-leave', onLeave as EventListener);
        return () => {
            window.removeEventListener('shaft-hover', onHover as EventListener);
            window.removeEventListener('shaft-leave', onLeave as EventListener);
            setHover(SHAFT_HOVER_NONE);
        };
    }, [isOpen]);

    return hover;
}

/** Ctrl+Shift+X, on the rising edge so holding the key toggles once. */
function useTransformDebugHotkey() {
    const [isOpen, setIsOpen] = React.useState(false);

    React.useEffect(() => {
        let wasActive = false;

        const applyRisingEdge = () => {
            const isActive = isActionActiveSync('DEBUG', 'TRANSFORM');
            if (isActive && !wasActive) setIsOpen((prev) => !prev);
            wasActive = isActive;
        };

        // The key may already be down at mount.
        applyRisingEdge();
        return hotkeyStore.subscribe(applyRisingEdge);
    }, []);

    return [isOpen, setIsOpen] as const;
}

export function TransformDebugOverlay({
    scene,
    transformMgr,
    displayActiveModelId,
    readTransformPipelineDebug,
    printingPreviewTotalLayers,
    printingSelectedLayer,
    printingDisplayedLayer,
    isPrintingLayerScrubbing,
    shouldShowScrubPreview,
    printingSendProgress,
    printingSendBusy,
    printingSendStageText,
    printingLayerPreviewUrlAt,
    printingLayerPreviewCount,
    printingArtifact,
    printingUploadDialogOpen,
    printingUploadDialogStage,
    printingUploadDisplayProgress,
    printingReadyPlateId,
    printingPrintNowBusy,
    printingSendStatusText,
    printingSlicingBenchmark,
}: TransformDebugOverlayProps) {
    const [isOpen, setIsOpen] = useTransformDebugHotkey();
    const [tick, setTick] = React.useState(0);
    const shaftHover = useShaftHoverReadout(isOpen);
    const bracePlacement = React.useSyncExternalStore(
        bracePlacementStore.subscribe,
        bracePlacementStore.getSnapshot,
        bracePlacementStore.getSnapshot,
    );

    React.useEffect(() => {
        if (!isOpen) return;
        const intervalId = window.setInterval(() => { setTick((prev) => prev + 1); }, 120);
        return () => { window.clearInterval(intervalId); };
    }, [isOpen]);

    const activeModel = scene.models.find((m) => m.id === scene.activeModelId) ?? null;
    const storeTransform = activeModel?.transform ?? null;
    const liveTransform = transformMgr.transform;

    // The tick, not a store, is what makes these refresh: most of it comes from
    // refs and a renderer global that announce nothing.
    const pipeline = recomputeOn(tick, readTransformPipelineDebug);
    const timeline = recomputeOn(tick, readTransformDebugTimeline);
    const nowPerfMs = recomputeOn(tick, () => performance.now());

    const posDelta = storeTransform ? liveTransform.position.distanceTo(storeTransform.position) : 0;
    const rotDelta = storeTransform
        ? Math.max(
            Math.abs(liveTransform.rotation.x - storeTransform.rotation.x),
            Math.abs(liveTransform.rotation.y - storeTransform.rotation.y),
            Math.abs(liveTransform.rotation.z - storeTransform.rotation.z),
        )
        : 0;
    const scaleDelta = storeTransform ? liveTransform.scale.distanceTo(storeTransform.scale) : 0;

    let dragGroupPos: THREE.Vector3 | null = null;
    let dragGroupScale: THREE.Vector3 | null = null;
    if (pipeline.dragGroup) {
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        pipeline.dragGroup.matrix.decompose(pos, quat, scale);
        dragGroupPos = pos;
        dragGroupScale = scale;
    }

    const supportDebug = React.useMemo(() => {
        const snapTarget = bracePlacement.snapTarget;
        const preview = bracePlacement.preview;
        const hoveredSegmentId = shaftHover.segmentId;
        const snappedSegmentId = snapTarget?.kind === 'shaft' ? (snapTarget.segmentId ?? null) : null;

        const rendererDebug = (typeof window !== 'undefined')
            ? (recomputeOn(tick, () => (window as any).__supportRendererDebug) as {
                supportInteractionSuppressed?: boolean;
                disableSelectionAndHover?: boolean;
                gizmoInteractionLockActive?: boolean;
                knotGizmoDragging?: boolean;
                jointGizmoDragging?: boolean;
                knotGizmoGuardUntil?: number;
                knotOnlyGuardUntil?: number;
                jointOnlyGuardUntil?: number;
                immediateModelHoverId?: string | null;
                externalHoverModelId?: string | null;
                effectiveHoverModelId?: string | null;
                sceneHoveredSupportId?: string | null;
                marqueeHoveredSupportId?: string | null;
                rawHoveredCategory?: string | null;
                rawHoveredId?: string | null;
                hoveredCategoryForVisual?: string | null;
                hoveredIdForVisual?: string | null;
            } | undefined)
            : undefined;

        const nowEpoch = Date.now();
        const owner = getModelIdForSupportEntityId(rendererDebug?.sceneHoveredSupportId);

        return {
            hoveredCategory: rendererDebug?.rawHoveredCategory ?? null,
            hoveredId: rendererDebug?.rawHoveredId ?? null,
            shaftHoveredSegmentId: hoveredSegmentId,
            shaftHoverPoint: shaftHover.point,
            braceAltActive: bracePlacement.altActive,
            braceStage: bracePlacement.stage,
            braceStartKind: bracePlacement.start?.kind ?? null,
            braceStartSegmentId: bracePlacement.start?.kind === 'shaft'
                ? (bracePlacement.start.segmentId ?? null)
                : null,
            braceSnapKind: snapTarget?.kind ?? null,
            braceSnapSegmentId: snappedSegmentId,
            braceSnapPrimitiveId: snapTarget?.entityId ?? null,
            previewStart: preview?.start ?? null,
            previewEnd: preview?.end ?? null,
            hoveredVsSnapMismatch: Boolean(hoveredSegmentId && snappedSegmentId && hoveredSegmentId !== snappedSegmentId),
            supportInteractionSuppressed: !!rendererDebug?.supportInteractionSuppressed,
            disableSelectionAndHover: !!rendererDebug?.disableSelectionAndHover,
            gizmoInteractionLockActive: !!rendererDebug?.gizmoInteractionLockActive,
            knotGizmoDragging: !!rendererDebug?.knotGizmoDragging,
            jointGizmoDragging: !!rendererDebug?.jointGizmoDragging,
            knotGuardRemainingMs: Math.max(0, (rendererDebug?.knotGizmoGuardUntil ?? 0) - nowEpoch),
            knotOnlyGuardRemainingMs: Math.max(0, (rendererDebug?.knotOnlyGuardUntil ?? 0) - nowEpoch),
            jointOnlyGuardRemainingMs: Math.max(0, (rendererDebug?.jointOnlyGuardUntil ?? 0) - nowEpoch),
            immediateModelHoverId: rendererDebug?.immediateModelHoverId ?? null,
            externalHoverModelId: rendererDebug?.externalHoverModelId ?? null,
            effectiveHoverModelId: rendererDebug?.effectiveHoverModelId ?? null,
            sceneHoveredSupportId: rendererDebug?.sceneHoveredSupportId ?? null,
            // Ownership of the hovered support: which model it is bound to, and
            // whether that is the model currently active. This is the association
            // the import bridge establishes (payload modelId -> every support's
            // modelId); nothing else in the UI surfaces it.
            hoveredSupportModelId: owner,
            hoveredSupportOwnedByActiveModel: owner ? owner === scene.activeModelId : null,
            marqueeHoveredSupportId: rendererDebug?.marqueeHoveredSupportId ?? null,
            rawHoveredCategory: rendererDebug?.rawHoveredCategory ?? null,
            rawHoveredId: rendererDebug?.rawHoveredId ?? null,
            hoveredCategoryForVisual: rendererDebug?.hoveredCategoryForVisual ?? null,
            hoveredIdForVisual: rendererDebug?.hoveredIdForVisual ?? null,
        };
    }, [bracePlacement, scene.activeModelId, shaftHover.point, shaftHover.segmentId, tick]);

    if (!isOpen) return null;

    const armed = [
        supportDebug.supportInteractionSuppressed && 'interaction',
        supportDebug.disableSelectionAndHover && 'selection+hover',
        supportDebug.gizmoInteractionLockActive && 'gizmo lock',
        supportDebug.knotGizmoDragging && 'knot drag',
        supportDebug.jointGizmoDragging && 'joint drag',
    ].filter(Boolean) as string[];

    const isTransformMode = scene.mode !== 'support' && scene.mode !== 'printing';

    return (
        /* i18n-ignore-start: developer debug overlay (Ctrl+Shift+X), kept in English */
        <Card
            key="transform-debug-overlay"
            className="font-mono text-[10px] leading-tight"
            style={{ color: 'var(--text-strong)', fontSize: '10px' }}
        >
            <CardHeader
                left={(
                    <h3 className="text-xs font-semibold" style={{ fontFamily: 'var(--font-geist-mono)' }}>
                        {scene.mode === 'printing' ? 'Printing Debug Overlay' : scene.mode === 'support' ? 'Support Debug Overlay' : 'Transform Debug Overlay'}
                    </h3>
                )}
                right={(
                    <button
                        type="button"
                        className="rounded border px-2 py-0.5 text-[10px]"
                        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                        onClick={() => setIsOpen(false)}
                    >
                        Close
                    </button>
                )}
            />
            <div className="px-2.5 pb-2.5">

                {scene.mode === 'printing' ? (
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                        <div style={{ color: 'var(--text-muted)' }}>Mode</div><div>{scene.mode}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Total layers</div><div>{printingPreviewTotalLayers}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Selected layer</div><div>{printingSelectedLayer}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Displayed layer</div><div>{printingDisplayedLayer}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Is scrubbing</div><div>{isPrintingLayerScrubbing ? 'true' : 'false'}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Show scrub preview</div><div>{shouldShowScrubPreview ? 'true' : 'false'}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Send progress</div><div>{(printingSendProgress * 100).toFixed(1)}%</div>
                        <div style={{ color: 'var(--text-muted)' }}>Send busy</div><div>{printingSendBusy ? 'true' : 'false'}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Stage text</div><div className="truncate" title={printingSendStageText ?? 'none'}>{printingSendStageText ?? 'none'}</div>
                    </div>
                ) : scene.mode === 'support' ? (
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                        <div style={{ color: 'var(--text-muted)' }}>Mode</div><div>{scene.mode}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Active model</div><div>{scene.activeModelId ?? 'none'}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Hovered category</div><div>{supportDebug.hoveredCategory}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Hovered id</div><div>{supportDebug.hoveredId ?? 'none'}</div>
                    </div>
                ) : (
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                        <div style={{ color: 'var(--text-muted)' }}>Mode</div><div>{scene.mode}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Transform mode</div><div>{transformMgr.transformMode}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Active model</div><div>{scene.activeModelId ?? 'none'}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Display model</div><div>{displayActiveModelId ?? 'none'}</div>
                        <div style={{ color: 'var(--text-muted)' }}>isTransforming</div><div>{transformMgr.isTransforming ? 'true' : 'false'}</div>
                        <div style={{ color: 'var(--text-muted)' }}>Drag group auto</div><div>{String(pipeline.dragGroup?.matrixAutoUpdate ?? null)}</div>
                    </div>
                )}

                {scene.mode === 'printing' && (
                    <div className="mt-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                        <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                            Preview State
                        </div>
                        <div>Preview URLs loaded: {printingLayerPreviewCount} / {printingPreviewTotalLayers}</div>
                        <div>Selected URL exists: {printingLayerPreviewUrlAt(printingSelectedLayer) ? 'true' : 'false'}</div>
                        <div>Displayed URL exists: {printingLayerPreviewUrlAt(printingDisplayedLayer) ? 'true' : 'false'}</div>
                        <div>Artifact ready: {printingArtifact ? 'true' : 'false'}</div>
                        <div>Artifact name: {printingArtifact?.outputName ?? 'none'}</div>
                        <div>Upload dialog open: {printingUploadDialogOpen ? 'true' : 'false'}</div>
                        <div>Upload stage: {printingUploadDialogStage}</div>
                        <div>Display progress: {(printingUploadDisplayProgress * 100).toFixed(1)}%</div>
                        <div>Ready plate ID: {printingReadyPlateId ?? 'none'}</div>
                        <div>Print now busy: {printingPrintNowBusy ? 'true' : 'false'}</div>
                        <div>Status text: {printingSendStatusText ?? 'none'}</div>

                        {printingSlicingBenchmark && (
                            <>
                                <div className="mt-2 mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                                    Slicing Metrics
                                </div>
                                <div>Total time: {printingSlicingBenchmark.totalElapsedMs.toFixed(0)} ms</div>
                                {printingSlicingBenchmark.meshPrepMs !== null && (
                                    <div>Mesh prep: {printingSlicingBenchmark.meshPrepMs.toFixed(0)} ms</div>
                                )}
                                {printingSlicingBenchmark.coreSlicingMs !== null && (
                                    <div>Core slicing: {printingSlicingBenchmark.coreSlicingMs.toFixed(0)} ms</div>
                                )}
                                {printingSlicingBenchmark.totalLayers !== null && (
                                    <div>Total layers: {printingSlicingBenchmark.totalLayers}</div>
                                )}
                                {printingSlicingBenchmark.layersPerSecond !== null && (
                                    <div>Layers/sec: {printingSlicingBenchmark.layersPerSecond.toFixed(1)}</div>
                                )}
                            </>
                        )}
                    </div>
                )}

                {scene.mode === 'support' && (
                    <div className="mt-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                        <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                            Support Debug
                        </div>
                        <div>hover: {supportDebug.hoveredCategory} / {supportDebug.hoveredId ?? 'none'}</div>
                        <div>scene hover: {supportDebug.sceneHoveredSupportId ?? 'none'}</div>
                        <div>segment hover: {supportDebug.shaftHoveredSegmentId ?? 'none'}</div>
                        <div>hover model: {supportDebug.effectiveHoverModelId ?? 'none'}</div>
                        <div>visual hover: {supportDebug.hoveredCategoryForVisual ?? 'none'} / {supportDebug.hoveredIdForVisual ?? 'none'}</div>
                        {armed.length > 0 && (
                            <div style={{ color: '#ff8a8a' }}>suppressed: {armed.join(' · ')}</div>
                        )}
                        {supportDebug.hoveredVsSnapMismatch && (
                            <div style={{ color: '#ff8a8a' }}>hover/snap segment mismatch</div>
                        )}

                        <details className="mt-1">
                            <summary className="cursor-pointer text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                                Details
                            </summary>
                            <div className="mt-1">
                                <div>Shaft hover point: {formatDebugVec3(supportDebug.shaftHoverPoint)}</div>
                                <div>Brace Alt active: {supportDebug.braceAltActive ? 'true' : 'false'}</div>
                                <div>Brace stage: {supportDebug.braceStage}</div>
                                <div>Brace start: {supportDebug.braceStartKind ?? 'none'} / {supportDebug.braceStartSegmentId ?? 'n/a'}</div>
                                <div>Brace snap: {supportDebug.braceSnapKind ?? 'none'} / {supportDebug.braceSnapSegmentId ?? supportDebug.braceSnapPrimitiveId ?? 'n/a'}</div>
                                <div>Preview start: {formatDebugVec3(supportDebug.previewStart)}</div>
                                <div>Preview end: {formatDebugVec3(supportDebug.previewEnd)}</div>
                                <div>Suppressed: {supportDebug.supportInteractionSuppressed ? 'true' : 'false'}</div>
                                <div>disableSelectionAndHover: {supportDebug.disableSelectionAndHover ? 'true' : 'false'}</div>
                                <div>Gizmo lock active: {supportDebug.gizmoInteractionLockActive ? 'true' : 'false'}</div>
                                <div>Knot dragging: {supportDebug.knotGizmoDragging ? 'true' : 'false'}</div>
                                <div>Joint dragging: {supportDebug.jointGizmoDragging ? 'true' : 'false'}</div>
                                <div>Knot guard remaining: {supportDebug.knotGuardRemainingMs} ms</div>
                                <div>Knot-only guard: {supportDebug.knotOnlyGuardRemainingMs} ms</div>
                                <div>Joint-only guard: {supportDebug.jointOnlyGuardRemainingMs} ms</div>
                                <div>Immediate hover model: {supportDebug.immediateModelHoverId ?? 'none'}</div>
                                <div>External hover model: {supportDebug.externalHoverModelId ?? 'none'}</div>
                                <div>Hovered support owner: {supportDebug.hoveredSupportModelId ?? 'none'}
                                    {supportDebug.hoveredSupportOwnedByActiveModel === true ? ' (active model)' : null}
                                    {supportDebug.hoveredSupportOwnedByActiveModel === false ? ' (OTHER MODEL)' : null}
                                </div>
                                <div>Marquee hovered support: {supportDebug.marqueeHoveredSupportId ?? 'none'}</div>
                                <div>Raw hover: {supportDebug.rawHoveredCategory ?? 'none'} / {supportDebug.rawHoveredId ?? 'none'}</div>
                            </div>
                        </details>
                    </div>
                )}

                {isTransformMode && (
                    <>
                        <div className="mt-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                            <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                                Transform Delta (live vs store)
                            </div>
                            <div>Δpos: {formatDebugNumber(posDelta)} mm</div>
                            <div>Δrot max: {formatDebugNumber(rotDelta)} rad</div>
                            <div>Δscale: {formatDebugNumber(scaleDelta)}</div>
                        </div>

                        <div className="mt-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                            <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                                Active Model Transform
                            </div>
                            <div>Store pos: {formatDebugVec3(storeTransform?.position)}</div>
                            <div>Live pos: {formatDebugVec3(liveTransform.position)}</div>
                            <div>Drag Δ pos: {formatDebugVec3(dragGroupPos)}</div>
                            <div>Drag Δ scale: {formatDebugVec3(dragGroupScale)}</div>
                        </div>
                    </>
                )}

                {/* Selection, connections and counts, read from the support store.
                    The page snapshot these used to come from is deliberately empty
                    in support mode, so every count read zero exactly here. */}
                <SupportInspectorPanel
                    activeModelId={scene.activeModelId ?? null}
                    hoveredSupportId={supportDebug.hoveredIdForVisual ?? null}
                />

                {isTransformMode && (
                    <div className="mt-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                        <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                            Transform Timeline
                        </div>
                        <div>Last op: {timeline.lastOperation ?? 'n/a'}</div>
                        <div>Drag released: {formatDebugTime(timeline.dragReleasedAt, nowPerfMs)}</div>
                        <div>Live calculated: {formatDebugTime(timeline.liveCalculatedAt, nowPerfMs)}</div>
                        <div>Store update start: {formatDebugTime(timeline.storeUpdateStartedAt, nowPerfMs)}</div>
                        <div>Store updated: {formatDebugTime(timeline.storeUpdatedAt, nowPerfMs)}</div>
                        <div>Support store updated: {formatDebugTime(timeline.supportStoreUpdatedAt, nowPerfMs)}</div>
                        <div>Kickstand store updated: {formatDebugTime(timeline.kickstandStoreUpdatedAt, nowPerfMs)}</div>
                        <div>Active model store observed: {formatDebugTime(timeline.activeModelStoreObservedAt, nowPerfMs)}</div>
                        <div>Release → Live: {formatDebugLatencyMs(timeline.dragReleasedAt, timeline.liveCalculatedAt)}</div>
                        <div>Live → Store start: {formatDebugLatencyMs(timeline.liveCalculatedAt, timeline.storeUpdateStartedAt)}</div>
                        <div>Store start → Store updated: {formatDebugLatencyMs(timeline.storeUpdateStartedAt, timeline.storeUpdatedAt)}</div>
                        <div>Release → Store updated: {formatDebugLatencyMs(timeline.dragReleasedAt, timeline.storeUpdatedAt)}</div>
                        <div>Release → Support store: {formatDebugLatencyMs(timeline.dragReleasedAt, timeline.supportStoreUpdatedAt)}</div>
                        <div>Release → Kickstand store: {formatDebugLatencyMs(timeline.dragReleasedAt, timeline.kickstandStoreUpdatedAt)}</div>
                        <div>Release → Active model observed: {formatDebugLatencyMs(timeline.dragReleasedAt, timeline.activeModelStoreObservedAt)}</div>
                    </div>
                )}

                {isTransformMode && (
                    <div className="mt-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                        <div className="mb-1 text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                            Transform History Commit
                        </div>
                        <div>Pending model: {pipeline.pendingModelId ?? 'none'}</div>
                        <div>Pending description: {pipeline.pendingDescription ?? 'none'}</div>
                        <div>Pending has after: {pipeline.pendingHasAfter ? 'true' : 'false'}</div>
                        <div>Pending before rot: {formatDebugVec3(pipeline.pendingBeforeRotation)}</div>
                        <div>Pending after rot: {formatDebugVec3(pipeline.pendingAfterRotation)}</div>
                        <div>Commit requested: {pipeline.commitRequested ? 'true' : 'false'}</div>
                        <div>Commit nonce: {pipeline.commitNonce}</div>
                        <div>Pending resync: {pipeline.pendingResync ? 'true' : 'false'}</div>
                        <div>Suppress next persistence: {pipeline.suppressNextPersistence ? 'true' : 'false'}</div>
                        <div>
                            Skip token: {pipeline.skipToken
                                ? `${pipeline.skipToken.operation}:${pipeline.skipToken.modelId}`
                                : 'none'}
                        </div>
                        <div>Pending rotate-gizmo model: {pipeline.pendingRotateGizmoModelId ?? 'none'}</div>
                        <div>Last result: {pipeline.lastResult}</div>
                        <div>Last reason: {pipeline.lastReason}</div>
                        <div>Last model: {pipeline.lastModelId ?? 'none'}</div>
                        <div>Last description: {pipeline.lastDescription ?? 'none'}</div>
                        <div>Last expected nonce: {pipeline.lastExpectedNonce ?? 'n/a'}</div>
                        <div>Last scheduled nonce: {pipeline.lastScheduledNonce ?? 'n/a'}</div>
                        <div>Last push applied: {pipeline.lastPushApplied === null ? 'n/a' : (pipeline.lastPushApplied ? 'true' : 'false')}</div>
                        <div>Undo before → after: {pipeline.lastUndoCountBefore ?? 'n/a'} → {pipeline.lastUndoCountAfter ?? 'n/a'}</div>
                        <div>Last attempt: {formatDebugTime(pipeline.lastAt, nowPerfMs)}</div>
                    </div>
                )}

                <div className="mt-2 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    Toggle: Ctrl+Shift+X
                </div>
            </div>
        </Card>
        /* i18n-ignore-end */
    );
}
