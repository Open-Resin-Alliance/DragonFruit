import React from 'react';
import { DiagnosticsModal } from '@/components/modals/DiagnosticsModal';
import { HistoryDebugModal } from '@/components/modals/HistoryDebugModal';
import { SliceMetricsDebugModal } from '@/features/slicing/components/SliceMetricsDebugModal';
import { getSavedCameraProjectionSettings } from '@/components/settings/cameraProjectionPreferences';
import { clearHistory, clearHistoryDebugEvents } from '@/history/historyStore';
import { useDebugPanelHotkeys } from '@/hotkeys/useDebugPanelHotkeys';
import { useHistoryDebugState } from './useHistoryDebugState';
import type { SliceExportArtifact, SliceExportResult } from '@/features/slicing/sliceExportOrchestrator';
import { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';

export type DiagnosticsModalsProps = {
  printingArtifact: SliceExportArtifact | null;
  printingOutputSizeLabel: string;
  printingSlicingBenchmark: SliceExportResult['benchmark'] | null;
  scene: ReturnType<typeof useSceneCollectionManager>;
};

/** Editor modal organism: DiagnosticsModal, HistoryDebugModal, SliceMetricsDebugModal. */
export function DiagnosticsModals({
  printingArtifact,
  printingOutputSizeLabel,
  printingSlicingBenchmark,
  scene,
}: DiagnosticsModalsProps) {
  const [isDiagnosticsOpen, setIsDiagnosticsOpen] = React.useState(false);
  const [isHistoryDebugOpen, setIsHistoryDebugOpen] = React.useState(false);
  const [isSliceMetricsDebugOpen, setIsSliceMetricsDebugOpen] = React.useState(false);

  const history = useHistoryDebugState(isHistoryDebugOpen);

  const onToggleDiagnostics = React.useCallback(() => {
    setIsDiagnosticsOpen((prev) => !prev);
  }, []);

  const onToggleHistory = React.useCallback(() => {
    setIsHistoryDebugOpen((prev) => !prev);
  }, []);

  const hasBenchmark = printingSlicingBenchmark != null;
  const onToggleSliceMetrics = React.useCallback(() => {
    if (!hasBenchmark) return;
    setIsSliceMetricsDebugOpen((prev) => !prev);
  }, [hasBenchmark]);

  useDebugPanelHotkeys({ onToggleDiagnostics, onToggleHistory, onToggleSliceMetrics });

  const totalPolygons = React.useMemo(() => {
    return scene.models.reduce((sum, model) => sum + (model.polygonCount || 0), 0);
  }, [scene.models]);

  const selectedPolygons = React.useMemo(() => {
    if (scene.selectedModelIds.length === 0) return 0;
    const selectedIdSet = new Set(scene.selectedModelIds);
    return scene.models
      .filter((model) => selectedIdSet.has(model.id))
      .reduce((sum, model) => sum + (model.polygonCount || 0), 0);
  }, [scene.models, scene.selectedModelIds]);

  return (
    <>
      <DiagnosticsModal
        isOpen={isDiagnosticsOpen}
        onClose={() => setIsDiagnosticsOpen(false)}
        appMode={scene.mode}
        cameraProjectionMode={getSavedCameraProjectionSettings().mode}
        modelCount={scene.models.length}
        visibleModelCount={scene.models.filter((m) => m.visible).length}
        selectedModelCount={scene.selectedModelIds.length}
        totalPolygons={totalPolygons}
        selectedPolygons={selectedPolygons}
      />

      <HistoryDebugModal
        isOpen={isHistoryDebugOpen}
        onClose={() => setIsHistoryDebugOpen(false)}
        historyDebugEvents={history.events}
        historyStackCounts={history.stackCounts}
        historyStackBytes={history.stackBytes}
        sceneSnapshotBytes={history.sceneSnapshotBytes}
        selectedPreviewEventId={history.previewTargetEventId}
        isPreviewActive={history.isPreviewActive}
        onJumpToEvent={history.jumpToEvent}
        onCancelPreview={history.cancelPreview}
        onClearEventLog={() => {
          clearHistoryDebugEvents();
        }}
        onClearUndoRedoStacks={() => {
          clearHistory();
        }}
        onClearAll={() => {
          clearHistory();
          clearHistoryDebugEvents();
        }}
      />

      <SliceMetricsDebugModal
        isOpen={isSliceMetricsDebugOpen}
        onClose={() => setIsSliceMetricsDebugOpen(false)}
        benchmark={printingSlicingBenchmark}
        outputName={printingArtifact?.outputName ?? null}
        outputSizeLabel={printingOutputSizeLabel}
      />
    </>
  );
}
