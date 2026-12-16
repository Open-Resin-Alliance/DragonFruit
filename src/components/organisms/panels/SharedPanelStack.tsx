import type { SliceExportArtifact, SliceExportResult } from '@/features/slicing/sliceExportOrchestrator';
import type { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import type { useTransformManager } from '@/features/transform/useTransformManager';
import { registerPanelStack } from '@/components/layout/FloatingPanelStack';
import { TransformDebugOverlay, type TransformPipelineDebug } from './TransformDebugOverlay';

export type SharedPanelStackProps = {
  scene: ReturnType<typeof useSceneCollectionManager>;
  transformMgr: ReturnType<typeof useTransformManager>;

  // Debug overlay
  displayActiveModelId: string | null;
  readTransformPipelineDebug: () => TransformPipelineDebug;

  // Printing debug state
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

/** Mode-shared floating panels: the transform/support/printing debug overlay. */
export function SharedPanelStack(props: SharedPanelStackProps) {
  // Called by FloatingPanelStack while it flattens its children (see registerPanelStack), not rendered as a component. 'use no memo' keeps React Compiler from injecting a useMemoCache hook: the call must stay hook-free.
  'use no memo';
  // Returned as an element, never called: the overlay mounts as a component, so
  // it may use hooks even though this function may not.
  return (
    <>
      <TransformDebugOverlay key="transform-debug-overlay" {...props} />
    </>
  );
}

registerPanelStack(SharedPanelStack);
