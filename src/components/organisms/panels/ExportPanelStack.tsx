import React from 'react';
import * as THREE from 'three';
import { ExportPanel } from '@/features/export/components/ExportPanel';
import { SlicingPanel, type SliceIntent } from '@/features/slicing/components/SlicingPanel';
import { perLayerSettingsRanges } from '@/features/slicing/perLayerSettingsExperiment';
import type { SliceExportResult } from '@/features/slicing/sliceExportOrchestrator';
import type { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import { modelsOnPlate, plateSliceScope } from '@/features/scene/plates/plateLayout';
import type { useSlicingManager } from '@/features/slicing/useSlicingManager';
import { registerPanelStack } from '@/components/layout/FloatingPanelStack';

export type ExportPanelStackProps = {
  scene: ReturnType<typeof useSceneCollectionManager>;
  slicing: ReturnType<typeof useSlicingManager>;

  supportsRef: React.RefObject<THREE.Group | null>;
  captureExportThumbnailPng: React.ComponentProps<typeof SlicingPanel>['captureSceneThumbnailPng'];
  handleExportSuccess: React.ComponentProps<typeof ExportPanel>['onExportSuccess'];
  showOperationError: React.ComponentProps<typeof ExportPanel>['onExportError'];
  setIsExporting: (exporting: boolean) => void;

  estimatedSlicerLayerCount: number;
  excludedSliceModelIds: readonly string[];
  crossSectionLayerHeightMm: number;
  estimatedVolumeMlLabel: string;
  handleSliceRunStartedForPrinting: (context?: { plateId?: string }) => void;
  handleSlicingFinishedForPrinting: (payload: { totalLayers: number }) => void;
  /**
   * The sliced plate, handed on with the bed it came from: the printing workspace shows the
   * slice of the bed being worked on, so a batch of beds needs to say which is which.
   */
  handleSliceArtifactReady: NonNullable<React.ComponentProps<typeof SlicingPanel>['onSliceArtifactReady']>;
  /** A batch's plate, as soon as it is sliced, so its previews can be read ahead of the batch. */
  handleSlicePlateSliced: NonNullable<React.ComponentProps<typeof SlicingPanel>['onSlicePlateSliced']>;
  handleSlicingBenchmarkComplete: (benchmark: SliceExportResult['benchmark']) => void;
  triggerSliceExportRef: React.MutableRefObject<(() => void) | null>;
  shouldAutoSliceOnExportEntry: boolean;
  shouldReturnToPrintingAfterSliceRef: React.MutableRefObject<boolean>;
  setIsSlicingBusy: (busy: boolean) => void;
  canSliceAndUpload: boolean;
  canSliceAndPrint: boolean;
  sliceIntentRef: React.MutableRefObject<SliceIntent>;
  handleBeforeSliceStart: (
    intent: SliceIntent,
    options?: { destinationDirectory?: string; baseName?: string },
  ) => Promise<boolean>;
  handlePreSliceSceneSave: () => Promise<void>;
  preSliceFileDestinationPathRef: React.MutableRefObject<string | null>;
};

/** EXPORT-mode floating panel group: export + slicing panels. */
export function ExportPanelStack({
  scene,
  slicing,
  supportsRef,
  captureExportThumbnailPng,
  handleExportSuccess,
  showOperationError,
  setIsExporting,
  estimatedSlicerLayerCount,
  excludedSliceModelIds,
  crossSectionLayerHeightMm,
  estimatedVolumeMlLabel,
  handleSliceRunStartedForPrinting,
  handleSlicingFinishedForPrinting,
  handleSliceArtifactReady,
  handleSlicePlateSliced,
  handleSlicingBenchmarkComplete,
  triggerSliceExportRef,
  shouldAutoSliceOnExportEntry,
  shouldReturnToPrintingAfterSliceRef,
  setIsSlicingBusy,
  canSliceAndUpload,
  canSliceAndPrint,
  sliceIntentRef,
  handleBeforeSliceStart,
  handlePreSliceSceneSave,
  preSliceFileDestinationPathRef,
}: ExportPanelStackProps) {
  // Called by FloatingPanelStack while it flattens its children (see registerPanelStack), not rendered as a component. 'use no memo' keeps React Compiler from injecting a useMemoCache hook: the call must stay hook-free.
  'use no memo';

  // The plates a slice can cover. Computed inline because this component is
  // deliberately hook-free: a slice is scoped to one plate, judged against that
  // plate's volume and shifted to the origin for the rasterizer, and a scene with
  // several plates can be sliced one file per plate.
  const plateSliceScopes = scene.plateFrames.length > 0
    ? scene.plateFrames.map((frame) => ({
        ...plateSliceScope({ frame, models: scene.models, frames: scene.plateFrames }),
        plateName: scene.plates.find((plate) => plate.id === frame.id)?.name ?? '',
      }))
    : undefined;
  const activePlateSliceIndex = Math.max(
    0,
    scene.plateFrames.findIndex((frame) => frame.id === scene.activePlateId),
  );

  // The scene's plates that hold something, with the models standing on each, for the export
  // panel's plate scope and its per-plate export. Membership is resolved by the scene, so a
  // model that was dragged to another bed counts as being there rather than where it was
  // imported; a bed left empty is not offered, and does not make the scene look like it has
  // more than one plate to choose between. Names come through as they are: an unnamed plate's
  // placeholder is the panel's to phrase, and this component is deliberately hook-free so it
  // cannot translate one.
  const plateGroups = scene.plates
    .map((plate) => ({
      id: plate.id,
      name: plate.name,
      modelIds: modelsOnPlate({ models: scene.models, plateId: plate.id, frames: scene.plateFrames }).map((model) => model.id),
    }))
    .filter((plate) => plate.modelIds.length > 0);

  return (
    <>
      <ExportPanel
        key="export-main"
        models={scene.models}
        layerSettingsRanges={scene.layerSettingsRanges}
        activeModel={scene.activeModel}
        activeModelId={scene.activeModelId}
        selectedModelIds={scene.selectedModelIds}
        plateGroups={plateGroups}
        activePlateId={scene.activePlateId}
        onActiveModelChange={scene.setActiveModelId}
        supportsRef={supportsRef}
        captureSceneThumbnailPng={captureExportThumbnailPng}
        onExportSuccess={handleExportSuccess}
        onExportError={showOperationError}
        onExportProgress={setIsExporting}
      />

      <SlicingPanel
        key="export-slicing"
        models={scene.models}
        layerSettingsRanges={perLayerSettingsRanges(scene.layerSettingsRanges)}
        plateSliceScopes={plateSliceScopes}
        activePlateSliceIndex={activePlateSliceIndex}
        excludedModelIds={excludedSliceModelIds}
        activeModel={scene.activeModel}
        estimatedLayerCountOverride={estimatedSlicerLayerCount}
        estimatedLayerHeightMmOverride={crossSectionLayerHeightMm}
        estimatedVolumeLabel={estimatedVolumeMlLabel}
        captureSceneThumbnailPng={captureExportThumbnailPng}
        onSliceRunStarted={handleSliceRunStartedForPrinting}
        onSlicingFinished={handleSlicingFinishedForPrinting}
        onSliceArtifactReady={handleSliceArtifactReady}
        onSlicePlateSliced={handleSlicePlateSliced}
        onBenchmarkComplete={handleSlicingBenchmarkComplete}
        onSliceTriggerRef={triggerSliceExportRef}
        shouldAutoSlice={shouldAutoSliceOnExportEntry}
        skipThumbnailCaptureRef={shouldReturnToPrintingAfterSliceRef}
        onSlicingBusyChange={setIsSlicingBusy}
        canUpload={canSliceAndUpload}
        canPrint={canSliceAndPrint}
        onSliceIntentChanged={(intent) => { sliceIntentRef.current = intent; }}
        onBeforeSliceStart={handleBeforeSliceStart}
        onBeforeSlicingRun={handlePreSliceSceneSave}
        resolveOutputPathForIntent={(intent) => (
          intent === 'file' || intent === 'uvtools'
            ? (preSliceFileDestinationPathRef.current?.trim() || null)
            : null
        )}
      />
    </>
  );
}

registerPanelStack(ExportPanelStack);
