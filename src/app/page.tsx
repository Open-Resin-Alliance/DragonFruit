'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useSceneFileExtensionLabels } from '@/features/plugins/pluginFileTypeExtensions';
import { msg, plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { detectIsIOS } from '@/hooks/usePlatform';
import { useUiScale } from '@/hooks/useUiScale';
import * as THREE from 'three';
import type { ThreeEvent } from '@react-three/fiber';
import { AlertTriangle, CheckCircle2, ChevronDown, ClipboardList, Download, Gamepad2, LayoutGrid, Loader2, Lock, Maximize2, Minimize2, Palette, Play, Plus, Printer, Pyramid, Redo2, RefreshCw, Trash2, Undo2, Wrench, X } from 'lucide-react';
import { SceneCanvas } from '@/components/scene/SceneCanvas';
import { SceneOverlays } from '@/components/organisms/scene/SceneOverlays';
import { FloatingPanelStack } from '@/components/layout/FloatingPanelStack';
import { PreparePanelStack } from '@/components/organisms/panels/PreparePanelStack';
import { AnalysisPanelStack } from '@/components/organisms/panels/AnalysisPanelStack';
import { ExportPanelStack } from '@/components/organisms/panels/ExportPanelStack';
import { PrintingPanelStack } from '@/components/organisms/panels/PrintingPanelStack';
import { SharedPanelStack, type TransformDebugStats } from '@/components/organisms/panels/SharedPanelStack';
import { TopBar } from '@/components/layout/TopBar';
import { NotificationStack } from '@/components/organisms/NotificationStack';
import { SystemNotificationStack } from '@/components/organisms/SystemNotificationStack';
import { EditorLayout } from '@/components/templates/EditorLayout';
import { PrintingPreviewPane } from '@/components/organisms/PrintingPreviewPane';
import { DiagnosticsModals } from '@/components/organisms/modals/DiagnosticsModals';
import { PrintingModals } from '@/components/organisms/modals/PrintingModals';
import { SceneFileModals } from '@/components/organisms/modals/SceneFileModals';
import { SceneMaterialReassignModal, type SceneMaterialReassignOption } from '@/components/modals/SceneMaterialReassignModal';
import { ModifierModals } from '@/components/organisms/modals/ModifierModals';
import { MeshRepairModals } from '@/components/organisms/modals/MeshRepairModals';
import {
  getThemeMeshHighlightColors,
  subscribeToThemeMeshHighlightColors,
} from '@/components/settings/themeCustomizations';
import { useMeshSmoothingGeometryReplacement } from '@/features/mesh-smoothing/useMeshSmoothingGeometryReplacement';
import { useMirrorManager, type MirrorSession } from '@/features/mirror/useMirrorManager';
import { useArrangeManager } from '@/features/scene/arrange/useArrangeManager';
import { useHolePunchManager } from '@/features/hole-punching/useHolePunchManager';
import { type MeshShaderType } from '@/features/shaders/mesh';
import { useHollowingManager } from '@/features/hollowing/useHollowingManager';
import type { HollowingManagerDeps } from '@/features/hollowing/useHollowingManager';
import { useModifierApplyOverlay } from '@/features/hollowing/useModifierApplyOverlay';
import { useImportExportManager } from '@/features/import-export/useImportExportManager';
import type { ImportExportManagerDeps } from '@/features/import-export/useImportExportManager';
import { GlobalUpdateIndicator } from '@/features/updater/GlobalUpdateIndicator';
import { EmptySceneState } from '@/components/layout/EmptySceneState';
import { IslandScanCard } from '@/components/controls/IslandScanCard';
import { IslandOverlayControls } from '@/components/controls/IslandOverlayControls';
import { IslandVoxelControls } from '@/components/controls/IslandVoxelControls';
import { TerritoryVoxelControls } from '@/components/controls/TerritoryVoxelControls';
import { IslandListCard } from '@/components/controls/IslandListCard';
import { ModelManagerPanel } from '../components/controls/ModelManagerPanel';
import { ModelsPanel } from '@/components/organisms/panels/ModelsPanel';
import { ModelStatsCard } from '@/components/controls/ModelStatsCard';
import { ToolRail, TOOL_RAIL_WIDTH_PX } from '@/components/controls/ToolRail';
import { buildPrepareToolRailEntries, buildSupportToolRailEntries, type SupportRailMode } from '@/components/controls/toolRailEntries';
import { SnapAngleReadout } from '@/components/gizmo/rotate/SnapAngleReadout';
import { RotationHintTooltip } from '@/components/gizmo/rotate/RotationHintTooltip';
import { TransformControls } from '@/components/controls/TransformControls';
import {
  ArrangePanel,
  type ArrangeAnchorMode,
  type ArrangeLayoutMode,
  type ArrangePrecisionMode,
} from '@/components/controls/ArrangePanel';
import { DuplicatePanel, type DuplicateLayoutMode } from '../components/controls/DuplicatePanel';
import { CrossSliderPanel } from '@/components/controls/CrossSliderPanel';
import { contactEndpointsFor, countSupportCollections, knotHostId, spanKnotHostType, getSupportTypeDescriptor, MODEL_ID_COLLECTION_KEYS, SUPPORT_COLLECTION_KEYS, SUPPORT_TYPES, updateSupportEntity, type SupportCollectionKey } from '@/supports/supportTypeRegistry';
import { LayerSlider } from '@/components/controls/LayerSlider';
import { PrintingLayerGpuPreview } from '@/components/controls/PrintingLayerGpuPreview';
import { SupportSidebar } from '@/supports/Settings/SupportSidebar';
import { getSettings as getSupportDisplaySettings, subscribeToSettings as subscribeToSupportSettings, updateNavigationDiscsOnly } from '@/supports/Settings/state';
import { useLeafPlacementState } from '@/supports/SupportTypes/Leaf/leafPlacementState';
import { ExportPanel } from '@/features/export/components/ExportPanel';
import { ExportManager } from '@/features/export/logic/ExportManager';
import { buildSceneSaveContext } from '@/features/export/logic/sceneSaveContext';
import { resolveEntirePlateExportBaseName } from '@/features/export/logic/exportFileNaming';
import { SlicingPanel, type SliceIntent } from '@/features/slicing/components/SlicingPanel';
import { joinSliceOutputPath, sliceFileBaseName } from '@/features/slicing/plateSliceNaming';
import { PrintingPanel } from '@/features/printing/components/PrintingPanel';
import { usePrintingPreviewManager } from '@/features/printing/usePrintingPreviewManager';
import { useEditorToasts, useTrailingMount } from '@/features/notifications/useEditorToasts';
import { plateNumberPlaceholder } from '@/features/scene/plates/plateMessages';
import { ScanProgressBar, type ScanProgress } from '@/components/scene/ScanProgressBar';
import { SliceMetricsDebugModal } from '@/features/slicing/components/SliceMetricsDebugModal';
import { MeshSmoothingSettingsPanel } from '@/features/mesh-smoothing/MeshSmoothingSettingsPanel';
import { MeshSmoothingBrushCursor } from '@/features/mesh-smoothing/MeshSmoothingBrushCursor';
import { SupportBlockerCursor } from '@/features/support-blockers/SupportBlockerCursor';
import {
  dispatchCutModelAction,
  dispatchDeleteModelAction,
  resolveModelActionTargetIds,
} from '@/features/scene/modelActionTargets';
import { alignModelToLift, buildLiftDropUpdates, buildLiftModeUpdates, getModelLowestWorldZ, isModelAutoLifted, PLATE_CLEARANCE_MM } from '@/features/scene/selectionLiftDrop';
import { dropOverlaySupportedFormats, dropOverlayUnsupportedFormats } from '@/features/scene/sceneImportMessages';
import {
  buildCenterSelectionUpdates,
  buildSelectionPositionUpdates,
  getSelectionPositionOrigin,
} from '@/features/scene/selectionPosition';
import {
  resetSelectionTransforms,
  rotateSelectionFromActive,
  scaleSelectionFromActive,
  type SelectionRotationMode,
} from '@/features/scene/selectionTransform';
import { HollowingPanel, type HollowingPanelState } from '../features/hollowing';
import { HolePunchPanel, type HolePunchPanelState } from '../features/hole-punching/HolePunchPanel';
import { PlaceOnFaceTool } from '@/features/placeOnFace/PlaceOnFaceTool';
import {
  OrganicCutOverlay,
  OrganicCutTenonGizmoMount,
  OrganicCutToolMount,
  useOrganicCutSession,
} from '@/features/organicCut';
import { MirrorTool } from '@/features/mirror/MirrorTool';
import { bakeWithFlips } from '@/features/mirror/logic/bakeWithFlips';
import { buildMirrorSupportTransforms, reflectTransformAcrossWorldAxis } from '@/features/mirror/logic/buildMirrorSupportTransforms';
import type { MirrorAxis } from '@/features/mirror/types';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { RtspRelayCanvasPlayer } from '@/components/monitoring/RtspRelayCanvasPlayer';
import { BlockingOverlay, Button, IconButton, Toast, ToastViewport } from '@/components/atoms';
import { EditorContextMenu, MENU_ITEMS, type EditorMenuAction, type EditorMenuItemDef } from '@/components/ui/EditorContextMenu';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { eulerFromGlobalEuler, quaternionFromGlobalEuler } from '@/utils/rotation';
import { attemptAsync, raise, withCleanup, withCleanupAsync } from '@/utils/compilerControlFlow';
import { DiagnosticsModal } from '@/components/modals/DiagnosticsModal';
import { RenderProfilerOverlay } from '@/components/debug/RenderProfilerOverlay';
import { toggleRenderProfilerEnabled } from '@/utils/debug/renderProfiler';
import { HistoryDebugModal } from '@/components/modals/HistoryDebugModal';
import { ModelSupportsModal } from '@/components/modals/ModelSupportsModal';
import { DestructiveTransformModal } from '@/components/modals/DestructiveTransformModal';
import { PrintingResliceModal } from '@/components/modals/PrintingResliceModal';
import { SliceCompletedModal } from '@/components/modals/SliceCompletedModal';
import { UvToolsLaunchingModal } from '@/components/modals/UvToolsLaunchingModal';
import { ZipFilePickerModal } from '@/components/modals/ZipFilePickerModal';
import { extractFilesFromZip, getFileExtensionLower } from '@/utils/zipImport';
import {
  getToolLayout,
  isModelsPanelVisibleEnabled,
  setModelsPanelVisibleEnabled,
  setToolLayout,
  TOOL_LAYOUT_EVENT,
  type ToolLayout,
} from '@/components/layout/floatingLayoutPreferences';

import { initializeBVH } from '@/utils/bvh';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import {
  computeApproxModelWorldBounds,
  computePreciseModelWorldBounds,
  isBoundsDisjointFromVolume,
  isBoundsOutsideVolume,
  shouldUsePreciseBoundsForTransform,
} from '@/utils/modelBounds';
import { computeProjectedFootprintHull, computeProjectedFootprintSize } from '@/utils/modelFootprint';
import { bytesToBase64, base64ToBytes } from '@/utils/base64';
import { snapshotGeometryPositions, geometryFromSnapshot } from '@/utils/geometrySnapshot';
import {
  getDirectionScaleFactor,
  getRadialScaleFactor,
  getUniformScaleFactorForThickness,
  worldMmToLocalMm,
  computeVoxelResolution,
} from '@/utils/geometryScaling';
import { serializeHollowingModifier } from '@/features/hollowing/hollowingSerialize';
import type {
  HollowPreviewState,
  HollowPreviewCacheEntry,
  HollowingSourceEntry,
  CavityGeometryEntry,
} from '@/features/hollowing/hollowingPreviewTypes';
import {
  createHolePunchWorldFrame,
  cloneHolePunchWorldFrame,
  inferOpenFaceFromHit,
  type HolePunchWorldFrame,
  type HolePunchPlacementState,
} from '@/features/hole-punching/holePunchGeometry';
import {
  toPersistedHolePunchPlacements,
  fromPersistedHolePunchPlacements,
  serializeHolePunchPlacements,
  serializeSingleHolePunchPlacement,
} from '@/features/hole-punching/holePunchPersistence';
import {
  createGeometryFromPreviewPositions,
  disposeHollowPreviewCacheEntry,
  disposeHollowPreviewGeometryIfUncached,
} from '@/features/hollowing/hollowingPreviewCache';
import {
  formatPrintingMonitorEstimatedTime,
  formatPrintingMonitorUsedMaterial,
  formatPrintingMonitorAreaMm2,
  parsePrintingMonitorSeconds,
  parsePrintingMonitorMaterialMl,
  parsePrintingMonitorAreaMm2,
  normalizePrintingMonitorWebcamAspectRatio,
  resolvePrintingMonitorAbsoluteUrl,
} from '@/features/printing/printingMonitorFormat';
import { usePrintingMonitorManager } from '@/features/printing/usePrintingMonitorManager';
import {
  readJsonObject,
  readBooleanField,
  readStringField,
  readNumberField,
} from '@/utils/jsonFields';
import {
  PRINTING_MONITOR_DEBUG_CHANNELS,
  type FleetUploadMaterialOption,
  type PrintingMonitorRecentPlate,
  type PrintingMonitorPendingConfirmation,
  type PrintingMonitorDebugChannelState,
  type PrintingMonitorDebugState,
  type PrintingMonitorFeatureToggleResponse,
  type PrintingMonitorDebugChannel,
} from '@/features/printing/printingMonitorTypes';
import {
  EMPTY_HOME_SUPPORT_COLLECTIONS_SNAPSHOT,
  EMPTY_HOME_KICKSTAND_COLLECTIONS_SNAPSHOT,
  getHomeSupportCollectionsSnapshot,
  getHomeKickstandCollectionsSnapshot,
  type HomeSupportCollectionsSnapshot,
} from '@/features/supports/supportSnapshotHelpers';
import {
  EXPORT_THUMBNAIL_RENDER_OPTIONS_STORAGE_KEY,
  DEFAULT_EXPORT_THUMBNAIL_RENDER_OPTIONS,
  resolveInitialExportThumbnailRenderOptions,
  type ExportThumbnailRenderOptions,
} from '@/features/export/exportThumbnailOptions';
import {
  PLUGIN_IMPORT_WARNING_DISMISSED_STORAGE_KEY,
  findPluginImportWarning,
  getFileExtension,
  getFileNameFromPath,
  isDragonfruitTempArtifactPath,
  isSupportedPrepareDropName,
  getDroppedFileMimeType,
  isSceneFileName,
  normalizeActiveVoxlScenePath,
  extractTauriDroppedPaths,
  isLikelyFileDragPayload,
  getPrepareDropSupportStateFromDataTransfer,
  buildDroppedFilesSignature,
  type LaunchSceneFileEntry,
  type SceneFileHandoffPayload,
} from '@/features/import-export/fileHandling';
import { getPluginSceneOverlayLoader } from '@/features/plugins/pluginRegistry';
import { isExperimentEnabled, subscribeToExperiments } from '@/features/experiments/experimentsRegistry';
import {
  type HullCacheEntry,
  type ArrangeModel as HighPrecisionArrangeModel,
} from '@/features/scene/arrange/highPrecisionArrange';
import { computeHighPrecisionArrangeResultWorker } from '@/features/scene/arrange/highPrecisionArrangeWorkerClient';
import { appendedPlateSlots, modelsOnPlate, plateBuildArea, plateCanBeRemoved, plateCenterFor, plateLocalRect } from '@/features/scene/plates/plateLayout';
import { scrubPreviewScope } from '@/features/printing/scrubPreviewScope';

// Domain Features
import { useSceneCollectionManager, getSceneSnapshotRegistryBytes, type LoadedModel } from '@/features/scene/useSceneCollectionManager';
import { prefetchIslandScanForImport } from '@/volumeAnalysis/Islands/seedScan';
import { ISLAND_SCAN_DEFAULTS, ISLAND_SCAN_PREFETCH_MAX_TRIANGLES } from '@/volumeAnalysis/Islands/scanCache';
import { useSupportHistoryHandlers } from '@/supports/history/useSupportHistoryHandlers';
import { useNativeSpaceMouseLifecycle } from '@/components/scene/camera/useNativeSpaceMouseLifecycle';
import { useSlicingManager } from '@/features/slicing/useSlicingManager';
import { setSceneClipGate } from '@/features/slicing/sceneClipStore';
import { useTransformManager } from '@/features/transform/useTransformManager';
import { useIslandManager } from '@/volumeAnalysis/IslandScan/useIslandManager';
// Islands PoC (Support-tab unified islands panel). Tab-agnostic + modular — see
// agents/Claude/20260613-1404-Implementation-dev-islands-islands-panel-...md.
import { useIslands } from '@/volumeAnalysis/Islands/useIslands';
import { IslandsPanel } from '@/components/controls/IslandsPanel';
import { AutoSupportPanel, getAutoSupportBusy, subscribeAutoSupportBusy, autoSupportDrivingScan, getAutoSupportProgress, subscribeAutoSupportProgress } from '@/components/controls/AutoSupportPanel';
import {
  loadSupportStudioMode,
  saveSupportStudioMode,
  type SupportStudioMode,
} from '@/supports/Settings/supportStudioMode';
import { AUTO_PLACE_STEP_COUNT } from '@/supports/autoSupport/autoPlaceProgress';
import { SupportStressPanel } from '@/components/controls/autoSupport/SupportStressPanel';
import { installPerfConsoleAPI } from '@/supports/PlacementLogic/Pathfinding/pathfindingPerf';
import { getUnappliedModifiers } from '@/features/mesh-modifiers/unappliedModifiers';
import type { UnappliedModifierAction } from '@/components/organisms/modals/ModifierModals';
import { getOrientationBusy, subscribeOrientationBusy, OrientElapsed } from '@/components/controls/AutoRotationPanel';
import { IslandOverlay } from '@/components/scene/IslandOverlay';
import { useSupportInteractionManager } from '@/features/supports/useSupportInteractionManager';
import { useUndoRedoHotkeys } from '@/hotkeys/useUndoRedoHotkeys';
import { useOrganicCutHotkeys, useOrganicCutPreviewHotkey } from '@/hotkeys/useOrganicCutHotkeys';
import { hotkeyStore, useActionActive, isActionActiveSync, isPrimaryModifierPressed } from '@/hotkeys/hotkeyStore';
import { useDeleteHotkey } from '@/features/delete/useDeleteHotkey';
import { registerDeleteHandler } from '@/features/delete/deleteRegistry';
import { useCameraProjectionHotkey } from '@/hotkeys/useCameraProjectionHotkey';
import { useInteriorViewHotkey } from '@/hotkeys/useInteriorViewHotkey';
import { usePrepareTransformHotkeys } from '@/hotkeys/usePrepareTransformHotkeys';
import { useHotkeyConfig } from '@/hotkeys/HotkeyContext';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import { matchesConfiguredHotkeyDown, matchesConfiguredHotkeyUp } from '@/hotkeys/hotkeyConfig';
import {
  clearHistory,
  clearHistoryDebugEvents,
  getHistoryDebugEvents,
  getRedoCount,
  getUndoCount,
  getHistoryStackBytes,
  redo,
  subscribeHistory,
  subscribeHistoryDebug,
  setHistoryDebugDetailsEnabled,
  setHistoryOriginProvider,
  subscribeHistoryOperations,
  undo,
} from '@/history/historyStore';
import type { HistoryDebugEvent, HistoryOrigin, HistorySelection } from '@/history/types';
import { resolveHistorySelection, sameHistorySelection } from '@/features/scene/historySelection';
import { getSavedCameraProjectionSettings, saveCameraProjectionSettings } from '@/components/settings/cameraProjectionPreferences';
import {
  getSceneAutosaveSettingsServerSnapshot,
  getSceneAutosaveSettingsSnapshot,
  subscribeToSceneAutosaveSettings,
} from '@/components/settings/sceneAutosavePreferences';
import {
  getSavedWorkspaceCameraSettings,
  getWorkspaceCameraSettingsServerSnapshot,
  getWorkspaceCameraSettingsSnapshot,
  subscribeToWorkspaceCameraSettings,
} from '@/components/settings/workspaceCameraPreferences';
import { openProfileSettingsModal, PROFILE_SETTINGS_MODAL_OPEN_CHANGE_EVENT } from '@/components/settings/profileModalEvents';
import { FirstRunOnboarding } from '@/components/layout/FirstRunOnboarding';
import {
  getProfileMonitoringUiAdapter,
  getProfileNetworkUiAdapter,
  type PrinterMonitoringSnapshot,
  type PrinterMonitoringWebcamInfo,
} from '@/features/plugins/pluginRegistry';
import { GENERATED_BUILTIN_COMPLEX_PLUGIN_DEFINITIONS } from '@/features/plugins/generatedBuiltinComplexPlugins';
import {
  getActiveMaterialProfile,
  getActivePrinterProfile,
  getProfileStoreSnapshot,
  getProfileStoreServerSnapshot,
  getMaterialProfilesForPrinter,
  selectPrinterNetworkDevice,
  setActivePrinterProfile,
  subscribeToProfileStore,
  updatePrinterProfile,
  type PrinterNetworkDevice,
  upsertPrinterNetworkDevice,
} from '@/features/profiles/profileStore';
import {
  getPrinterReachabilityServerSnapshot,
  getPrinterReachabilitySnapshot,
  setPrinterReachabilityMap,
  subscribeToPrinterReachability,
} from '@/features/network/printerReachabilityStore';
import { matchSceneMaterialsToTanks, resolveTankMaterialProfiles } from '@/features/profiles/tankMaterials';
import type { SliceExportArtifact, SliceExportResult } from '@/features/slicing/sliceExportOrchestrator';
import { sliceProfileFingerprint } from '@/features/printing/slicedPlates';
import { useSlicedPlatePreviewLoading, useSlicedPlates } from '@/features/printing/useSlicedPlates';
import {
  outputFormatIsFileExportable,
  resolveOutputFileExtension,
} from '@/features/slicing/formats/registry';
import {
  cleanupStalePrintTempArtifacts,
  deletePrintTempArtifactPath,
  launchExternalProcess,
  pickSavePathWithNativeDialog,
  pickOpenFilesWithNativeDialog,
  readPrintArtifactBytesFromPath,
  savePrintArtifactPathWithNativeDialog,
  savePrintArtifactWithNativeDialog,
  writeBytesToNativePath,
} from '@/features/slicing/tauri/nativeSlicerBridge';
import {
  getSavedUvToolsSettings,
  resolveUvToolsExecutablePath,
} from '@/components/settings/uvToolsPreferences';
import { subscribe as subscribeSupportState, findShaftOwnerOfSegment, getSnapshot as getSupportSnapshot, getModelIdForSupportEntityId, getSupportEntity, resolveDeclaredHosts, toggleSegmentCurve, transformSupportsForModel, updateKnot, getSelectedId, getSelectedCategory } from '@/supports/state';
import { cancelPrepareMergedSupportRebuildSkip, skipNextPrepareMergedSupportRebuild } from '@/supports/prepare/mergedSupportCache';
import { clonePlainData } from '@/utils/plainDataClone';
import { bracePlacementStore } from '@/supports/SupportTypes/Brace/bracePlacementState';
import { splitSupportShaft } from '@/supports/SupportPrimitives/Joint/jointUtils';
import { resolveSegmentEndpoints, type ShaftEntity } from '@/supports/SupportPrimitives/Knot/segmentEndpoints';
import { knotFields } from '@/supports/interaction/shared/selection/selectedIdsByType';
import type { KnotSplitRemap } from '@/supports/SupportPrimitives/Knot/knotUtils';
import { captureSupportEditSnapshot, pushSupportEditHistory } from '@/supports/history/supportEditHistory';

/**
 * Apply knot re-anchor patches from a segment split BEFORE the host update runs,
 * so attached branches/leaves keep their world position when a joint is inserted
 * (issue #204). Mirror of the helper in useJointCreation for the context-menu
 * "Add joint" path.
 */
function applyJointSplitKnotRemaps(remaps: KnotSplitRemap[]) {
    if (remaps.length === 0) return;
    const knots = getSupportSnapshot().knots;
    for (const remap of remaps) {
        const knot = knots[remap.knotId];
        if (!knot) continue;
        updateKnot({ ...knot, parentShaftId: remap.parentShaftId, t: remap.t });
    }
}
import { getRaftSettings, getRaftSettingsForModel, subscribeToRaftStore } from '@/supports/Rafts/Crenelated/RaftState';
import { computeFootprint } from '@/supports/Rafts/Crenelated/geometry/computeFootprint';
import { computeRaftOuterBoundary } from '@/supports/Rafts/Crenelated/geometry/computeRaftOuterBoundary';
import type { SupportBaseCircle } from '@/supports/Rafts/Crenelated/RaftTypes';
import { getFinalSocketPosition } from '@/supports/SupportPrimitives/ContactCone/contactConeUtils';
import { getBezierPointAtT } from '@/supports/Curves/BezierUtils';
import { computePlateAndSceneSupportResinMl } from '@/features/printing/supportResinVolume';
import {
  computeModelBaseResinMl,
  resinVolumeGeometryInputs,
  scaleResinMl,
} from '@/features/printing/modelResinVolume';
import { getSupportsForModel, modelIdOfParentShaft } from '@/supports/PlacementLogic/SupportModelLinker';
import { buildProjectedCrossSectionZRange } from '@/features/slicing/rasterLayerZipExport';
import { resolveCompositeMaterialLabel, resolveMaterialFamilyNameLabel } from '@/utils/materialLabel';

import type { ModelTransform, TransformMode } from '@/hooks/useModelTransform';
import type { Segment, SupportMode } from '@/supports/types';
import { VoxlSizeLimitError } from '@/features/scene/voxl';
import {
  useSceneAutosave,
  suppressSceneAutosave,
  resolveAutosaveRecovery,
  readAutosaveRecoveryBytes,
  deleteAutosaveSidecarForProject,
  SCENE_AUTOSAVE_FAILED_EVENT,
} from '@/hooks/useSceneAutosave';
import { SceneAutosaveRecoveryModal } from '@/components/scene/SceneAutosaveRecoveryModal';
import { MeshRepairReportModal } from '@/components/scene/MeshRepairReportModal';
import { MeshRepairConfirmModal } from '@/components/scene/MeshRepairConfirmModal';
import { ManifoldWarningModal } from '@/components/modals/ManifoldWarningModal';
import { GpuPerformanceWarningModal } from '@/components/modals/GpuPerformanceWarningModal';
import { TetrahedralRemeshConfirmModal } from '@/components/modals/TetrahedralRemeshConfirmModal';
import { ShrinkWrapConfirmModal } from '@/components/modals/ShrinkWrapConfirmModal';
import { SurfacingProgressModal, type SurfacingProgressState } from '@/components/scene/SurfacingProgressModal';
import { tetSurfaceProgressFraction, translateTetSurfacePhase } from '@/components/scene/tetSurfaceProgressMessages';
import { solidRemeshProgressFraction, translateSolidRemeshPhase } from '@/components/scene/solidRemeshProgressMessages';
import type { SolidRemeshOptions, TetWrapOptions } from '@/utils/meshShrinkwrap';
import { cancelMeshRepair } from '@/utils/meshRepair';

import { IslandScanWorkflowCard } from '@/volumeAnalysis/IslandScan/workflow/IslandScanWorkflowCard';
import { IslandVolumesHierarchyCard } from '@/volumeAnalysis/IslandVolumes/components/IslandVolumesHierarchyCard';
import { uploadPrintJobWithProgress, type PluginUploadProgressEvent } from '@/features/plugins/pluginUploadBridge';
import { pluginNetworkFetch } from '@/utils/pluginNetworkBridge';
import { fetchRtspRelayStatus } from '@/utils/rtspRelayBridge';
import type {
  ModelMeshModifiers,
  ModelMeshModifiersHistoryOptions,
  ModelHolePunchPlacement,
  ModelHollowingModifier,
  MeshModifierOpenFace,
} from '@/features/mesh-modifiers/types';
import { createJointLabel } from '@/supports/history/supportHistoryLabels';
import {
  APPLY_ORIENTATION_SUGGESTION_LABEL,
  deleteSupportsForModelLabel,
  deleteSupportsForModelsLabel,
  HOLLOWING_SETTINGS_LABEL,
  modelTransformLabel,
  ORGANIC_CUT_LABEL,
  rotateModelLabel,
  selectionEditLabel,
  type SelectionEditKind,
} from '@/features/scene/sceneHistoryLabels';

interface ShaftHoverDebugDetail {
  segmentId: string | null;
  point: { x: number; y: number; z: number } | null;
}

type PendingModifierResetAction = 'hollowing' | 'hole_punch' | 'clear_hollowing';

const EMPTY_SUPPORT_BOUNDS_BY_MODEL_ID = new Map<string, THREE.Box3>();

/**
 * Support bounds per support snapshot, so entering Arrange does not re-walk the
 * whole forest every time. The memo below is pure over (support snapshot, raft
 * settings); a tool switch changes neither, only the gate that asks for the map.
 * Consumers clone what they read, so sharing the cached boxes is safe.
 */
const supportBoundsCache = new WeakMap<object, { raft: object; bounds: Map<string, THREE.Box3> }>();

function countRecordEntries(record: Record<string, unknown>): number {
  let count = 0;
  for (const _key in record) {
    count += 1;
  }
  return count;
}

function areSortedNumberArraysEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

// Module scope for the same React Compiler reason as the duration formatters below.
function formatSelectedModelCount(translate: (descriptor: MessageDescriptor) => string, count: number): string {
  return translate(msg`${plural(count, { one: '# model', other: '# models' })}`);
}

function isKeyboardTargetEditable(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

// Duration label formatters. These MUST stay at module scope. React Compiler
// rewrites the component body and renames locals (e.g. `minutes` -> `minutes_2`);
// when that rename lands inside a Lingui `msg` template, the macro bakes the
// renamed name into the generated message id, which then no longer matches the
// compiled catalog (extracted from the original names). Lingui only interpolates
// the fallback message in development, so production builds render raw
// `{minutes_2}` placeholders. Plain module-scope functions are left untouched by
// React Compiler, keeping the placeholder names — and thus the ids — stable.
function formatApproxPrintTimeLabel(translate: (descriptor: MessageDescriptor) => string, totalSec: number): string {
  const minutes = Math.floor(totalSec / 60);
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours > 0) return translate(msg({ message: `~${hours} h ${mins} min`, comment: 'Approximate estimated print time (the "~" marks it as a rough estimate). {hours}/{mins} are whole-number quantities.' }));
  return translate(msg({ message: `~${mins} min`, comment: 'Approximate estimated print time under an hour (the "~" marks it as a rough estimate).' }));
}

function formatProcessingElapsedLabel(translate: (descriptor: MessageDescriptor) => string, elapsedSec: number): string {
  const total = Math.max(0, elapsedSec);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return translate(msg`${minutes} min ${seconds} s`);
}

/** Module-scope helpers because they interpolate: React Compiler renames inline `msg` locals in production. */
function formatApplyingToModelLabel(translate: (descriptor: MessageDescriptor) => string, current: number, total: number): string {
  return translate(msg`Applying to model ${current} of ${total}`);
}

function formatCompressedModelSize(translate: (descriptor: MessageDescriptor) => string, name: string, megabytes: string): string {
  return translate(msg({ message: `${name}: ${megabytes} MB compressed`, comment: 'One row of the per-model breakdown when a scene is too large to save.' }));
}

function formatElapsedLabel(translate: (descriptor: MessageDescriptor) => string, elapsed: string): string {
  return translate(msg({ message: `Elapsed: ${elapsed}`, comment: 'Time a blocking task has been running, e.g. "Elapsed: 1 min 12 s".' }));
}

type Translate = (descriptor: MessageDescriptor) => string;

function formatUploadToLabel(translate: Translate, printer: string): string {
  return translate(msg({ message: `Upload to ${printer}`, comment: 'Send button label; {printer} is the target printer name, shortened when long.' }));
}

function formatLayerHeightMismatch(translate: Translate, layerHeight: string): string {
  return translate(msg`Selected material on this printer does not match sliced layer height ${layerHeight} mm.`);
}

function formatUploadCompleteProcessing(translate: Translate, printer: string): string {
  return translate(msg`Upload complete. ${printer} is processing file metadata…`);
}

function formatSendFailed(translate: Translate, reason: string): string {
  return translate(msg`Send failed: ${reason}`);
}

function formatImportComplete(translate: Translate, plateId: string | number | null | undefined): string {
  return plateId
    ? translate(msg({ message: `Import complete • Plate #${plateId}. Click Print Now when ready.`, comment: 'Plate here is the file slot on the printer.' }))
    : translate(msg`Import complete. Click Print Now when ready.`);
}

function formatUploadStillProcessing(translate: Translate, plateId: string | number | null | undefined): string {
  return plateId
    ? translate(msg({ message: `Upload complete • Plate #${plateId}. Device is still processing metadata after waiting.`, comment: 'Plate here is the file slot on the printer.' }))
    : translate(msg`Upload complete. Device is still processing metadata after waiting.`);
}

function formatPrintStarted(translate: Translate, plateId: string | number | null | undefined): string {
  return plateId
    ? translate(msg({ message: `Print started successfully • Plate #${plateId}.`, comment: 'Plate here is the file slot on the printer.' }))
    : translate(msg`Print started successfully.`);
}

function formatPrintStartFailed(translate: Translate, reason: string): string {
  return translate(msg`Print start failed: ${reason}`);
}

function formatEstimatedPrintTimeLabel(translate: (descriptor: MessageDescriptor) => string, totalSec: number): string {
  const wholeSeconds = Math.max(0, Math.floor(totalSec));
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;
  if (hours > 0) return translate(msg`${hours} h ${minutes} min`);
  return translate(msg`${minutes} min ${seconds} s`);
}

const HOLE_PUNCH_OUTSIDE_PROTRUSION_MM = 3;
const HOLE_PUNCH_DEPTH_OFFSET_FROM_SHELL_MM = 1;
const HOLE_PUNCH_AUTO_DEPTH_RAY_START_OFFSET_MM = 0.3;
const HOLE_PUNCH_AUTO_DEPTH_MIN_INSIDE_MM = 1;
const HOLLOW_PREVIEW_DEBOUNCE_MS = 90;

/**
 * The remesh defaults: the pass measured on a ~600k-triangle model, which lands
 * within a fraction of a percent of the input triangle count while closing the
 * surface. The voxel is the detail floor — anything finer than it does not
 * survive the rebuild.
 */
/**
 * The tetrahedral remesh defaults.
 *
 * `pQ` reads the model as a piecewise linear complex, so the decomposition is constrained to contain
 * the model's own triangles rather than only its points: on a clean 170k-triangle model that is
 * 323,632 tetrahedra against 596,374, and the surface it returns keeps more of the model. `Q` keeps
 * TetGen quiet. No triangle budget, which keeps every boundary face the decomposition produced.
 *
 * `tolerance_mm` simplifies the input before decomposing it, because point spacing is what the cell
 * size follows. A hundredth of a millimetre is a light pass on a dense export and leaves a coarse
 * one alone.
 */
/**
 * The shrink-wrap defaults: close every boundary loop, then drop scrap shells. Both are what the
 * reference does, and neither has a knob worth exposing yet — a caller who wants fewer loops closed
 * is asking for a different result rather than the same one cheaper.
 */
const SOLID_REMESH_DEFAULT_OPTIONS: SolidRemeshOptions = {
  fill_holes_max_edges: Number.MAX_SAFE_INTEGER,
  remove_noise_shells: true,
  // A quarter of a dense model gone: enough that a shrink-wrap visibly lowers the poly count, which
  // is the point of it, and nowhere near the 0.05 that leaves 190 triangles of 170,790.
  tolerance: 0.001,
};

const TET_SURFACE_DEFAULT_OPTIONS: TetWrapOptions = {
  switches: 'pQ',
  max_triangles: 0,
  // Off: the decomposition constrains the model's own facets, and simplifying folds them.
  tolerance: 0,
};

function getDefaultHolePunchDepthMm(shellThicknessMm: number): number {
  return Number(
    Math.min(120, Math.max(1, shellThicknessMm + HOLE_PUNCH_DEPTH_OFFSET_FROM_SHELL_MM)).toFixed(1),
  );
}

function installReactDevtoolsSemverGuard() {
  if (process.env.NODE_ENV !== 'development') return;
  if (typeof window === 'undefined') return;

  const hook = (window as any).__REACT_DEVTOOLS_GLOBAL_HOOK__;
  if (!hook || hook.__dragonfruitSemverGuardInstalled) return;
  if (typeof hook.inject !== 'function') return;

  const originalInject = hook.inject;

  const withSafeSemver = (renderer: any) => {
    if (!renderer || typeof renderer !== 'object') return renderer;

    const patched = { ...renderer };
    if (typeof patched.version !== 'string' || patched.version.trim() === '') {
      patched.version = '0.0.0';
    }
    if (typeof patched.reconcilerVersion !== 'string' || patched.reconcilerVersion.trim() === '') {
      patched.reconcilerVersion = '0.0.0';
    }
    return patched;
  };

  hook.inject = function injectWithSemverGuard(renderer: any) {
    try {
      return originalInject.call(this, renderer);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.toLowerCase().includes('not valid semver')) {
        return originalInject.call(this, withSafeSemver(renderer));
      }
      throw error;
    }
  };

  hook.__dragonfruitSemverGuardInstalled = true;
}

// Initialize BVH acceleration globally
if (typeof window !== 'undefined') {
  initializeBVH();
  installReactDevtoolsSemverGuard();
}

const COLD_START_SCENE_HANDOFF_DELAY_MS = 1150;
const REMOTE_OFFLINE_LAYER_HEIGHT_GLOBAL_STORAGE_KEY = 'dragonfruit.slicing.remoteOfflineLayerHeightMm';
const REMOTE_OFFLINE_LAYER_HEIGHT_CHANGED_EVENT = 'dragonfruit:slicing-remote-offline-layer-height-changed';
const SUPPORT_DRAG_HOLD_FALLBACK_MS = 320;
const DEFAULT_RELAY_AUTORETRY_LIMIT = 2;
const DEFAULT_RELAY_AUTORETRY_DELAY_MS = 1200;
const RESIN_ESTIMATE_BACKGROUND_REFRESH_MS = 12_000;
/**
 * Deferral for the support/raft resin aggregation. It walks every support and
 * unions the raft footprint, so running it inside the render of the Support
 * workspace would block every edit; a burst of support writes collapses into
 * one pass once the forest settles.
 */
const SUPPORT_RESIN_ESTIMATE_DEBOUNCE_MS = 250;

function readRemoteOfflineLayerHeightSnapshotMm(): number | null {
  if (typeof window === 'undefined') return null;

  const raw = window.localStorage.getItem(REMOTE_OFFLINE_LAYER_HEIGHT_GLOBAL_STORAGE_KEY)
    ?? window.sessionStorage.getItem(REMOTE_OFFLINE_LAYER_HEIGHT_GLOBAL_STORAGE_KEY);
  if (raw == null || raw.trim().length === 0) return null;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.max(0.01, Math.min(1, parsed));
}

type TransformStoreCommitResult = {
  updated: boolean;
  supportsChanged: boolean;
  kickstandsChanged: boolean;
  supportLocalFramePreserved: boolean;
};

type PendingSupportDragSyncTransaction = {
  transactionId: number;
  expectedModelTransformKeys: Map<string, string>;
  expectedSupportStoreVersion: number;
  expectedKickstandStoreVersion: number;
};

function createModelTransformKey(modelId: string, transform: ModelTransform): string {
  return [
    modelId,
    transform.position.x.toFixed(6),
    transform.position.y.toFixed(6),
    transform.position.z.toFixed(6),
    transform.rotation.x.toFixed(6),
    transform.rotation.y.toFixed(6),
    transform.rotation.z.toFixed(6),
    transform.scale.x.toFixed(6),
    transform.scale.y.toFixed(6),
    transform.scale.z.toFixed(6),
  ].join('|');
}

/**
 * Modes a history entry may name as its origin. The history store carries the
 * origin as plain strings (it must not depend on the app's unions), so these
 * narrow it back on the way in — an entry recorded by an older build, or a mode
 * that has since been renamed, is ignored rather than jamming the app into a
 * mode that no longer exists.
 */
const HISTORY_APP_MODES: readonly SupportMode[] = ['prepare', 'analysis', 'support', 'export', 'printing'];
const HISTORY_TRANSFORM_MODES: readonly TransformMode[] = [
  'select', 'transform', 'smoothing', 'arrange', 'duplicate', 'placeOnFace', 'mirror', 'hollowing', 'organicCut',
  'supportBlockers',
];

/**
 * The transform modes Prepare's rail offers. Support's Hollowing is deliberately
 * absent: it is a Support tool now, and Prepare must never restore it.
 */
const PREPARE_TOOL_MODES: readonly TransformMode[] = [
  'select', 'transform', 'placeOnFace', 'mirror', 'duplicate', 'arrange', 'organicCut', 'smoothing',
];

function isAppMode(value: string): value is SupportMode {
  return (HISTORY_APP_MODES as readonly string[]).includes(value);
}

function isTransformMode(value: string): value is TransformMode {
  return (HISTORY_TRANSFORM_MODES as readonly string[]).includes(value);
}

// Static ICU pattern in a module-level formatter (see PrinterVariantPickerModal):
// inline interpolation loses its placeholder names to the React Compiler in
// production builds, leaving the raw {timestamp} on screen.
function formatLastSuccessfulAutosave(
  translate: (descriptor: MessageDescriptor, values?: Record<string, unknown>) => string,
  timestamp: string,
): string {
  return translate(msg({
    message: 'Last successful autosave: {timestamp}. Save your project manually.',
    comment: '{timestamp} is a locale-formatted date and time.',
  }), { timestamp });
}

// Static ICU pattern in a module-level formatter (see AGENTS.md): written inside the
// component, the React Compiler renames the interpolated local and the message id stops
// matching the compiled catalogue.
function formatPlateLockedNotice(
  translate: (descriptor: MessageDescriptor, values?: Record<string, unknown>) => string,
  plateName: string,
): string {
  return translate(msg({
    message: '{plateName} is locked.',
    comment: '{plateName} is the locked build plate, named as the Models panel names it: its own name, or "Plate 1".',
  }), { plateName });
}

/** Where Home polls one printer's reachability: its plugin, status operation and address. */
type PrinterReachabilityTarget = {
  id: string;
  host: string;
  port: number;
  pluginId: string;
  operation: string;
  adapter: ReturnType<typeof getProfileMonitoringUiAdapter>;
};

/** Ask one printer whether it is up. Never rejects: a failed probe reads as unreachable. */
async function probePrinterReachability(target: PrinterReachabilityTarget): Promise<readonly [string, boolean]> {
  try {
    const response = await pluginNetworkFetch({
      pluginId: target.pluginId,
      operation: target.operation,
      ipAddress: target.host,
      port: target.port,
    });

    const payload = await readJsonObject(response);
    if (!response.ok) return [target.id, false] as const;

    const payloadOk = readBooleanField(payload, 'ok');
    if (payloadOk != null) {
      return [target.id, payloadOk === true] as const;
    }

    try {
      const snapshot = target.adapter.parseStatusPayload(payload, `${target.host}:${target.port}`);
      if (snapshot && typeof snapshot.connected === 'boolean') {
        return [target.id, snapshot.connected] as const;
      }
    } catch {
      // Fall back to transport success.
    }

    return [target.id, true] as const;
  } catch {
    return [target.id, false] as const;
  }
}

/** The bytes of a slice artifact: its blob when it has one, else the native temp file it was written to. */
async function readSliceArtifactBytes(artifact: SliceExportArtifact): Promise<Uint8Array | null> {
  if (artifact.blob) return new Uint8Array(await artifact.blob.arrayBuffer());
  const nativePath = artifact.nativeTempPath?.trim() || '';
  return nativePath ? readPrintArtifactBytesFromPath(nativePath) : null;
}

/** Whether a native save dialog failed because the user dismissed it. */
function isCancelError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.toLowerCase().includes('cancel');
}

// The lazily loaded modules Home needs. A dynamic `import()` inside the component would
// take it out of the React Compiler (#941); called through these it stays in.
const importTauriCore = () => import('@tauri-apps/api/core');
const importTauriWindow = () => import('@tauri-apps/api/window');
const importTauriEvent = () => import('@tauri-apps/api/event');
const importAthenaNetwork = () => import('../../plugins/athena/network');

export default function Home() {
  'use no memo';
  const { _, i18n } = useLingui();
  const fmt = useLocaleFormat();
  const { stage, sproutParentingLockHeld } = useLeafPlacementState();
  // Supports undo/redo handlers register for the lifetime of the app root, not
  // for the lifetime of a scene renderer. Otherwise Ctrl+Z depends on which
  // render branch happens to be mounted.
  useSupportHistoryHandlers();
  // The navlib session is process-wide and must outlive the camera controllers
  // (which unmount for the intro and every Home reset) — see the hook.
  useNativeSpaceMouseLifecycle();
  // Applies the user's saved UI scale via native webview zoom (no-op in browser).
  useUiScale();
  // 1. Scene & Geometry (Multi-Model)
  const [plateLockedNoticeVisible, setPlateLockedNoticeVisible] = React.useState(false);
  // Which bed refused, so the notice can name it. A refusal is not always about the
  // one being worked on: a row for another bed, or a drag landing on a locked bed.
  const [plateLockedNoticePlateId, setPlateLockedNoticePlateId] = React.useState<string | null>(null);
  // What the plate bin is about to do: take the bed you are standing at, or — when
  // it is the only one left, which has to stay — only empty it.
  const [plateTrashIntent, setPlateTrashIntent] = React.useState<'delete' | 'clear' | null>(null);
  const plateLockedNoticeTimerRef = React.useRef<number | null>(null);
  const notifyPlateLockedRef = React.useRef<(plateId?: string) => void>(() => {});
  // Assigned below, once the slicing and raft settings the scan needs exist.
  const prefetchIslandScanRef = React.useRef<(model: LoadedModel) => void>(() => {});
  const scene = useSceneCollectionManager({
    onBlockedByLock: (plateId) => notifyPlateLockedRef.current(plateId),
    onModelAdded: (model) => prefetchIslandScanRef.current(model),
  });
  // Methods read off the manager once: a call written `scene.x()` inside a hook makes the
  // React Compiler depend on the whole `scene` object, which is new on every render.
  const {
    deleteModels,
    getModelMeshModifiers,
    isModelPlateLocked: isSceneModelPlateLocked,
    reassignSceneMaterials,
    resolveModelPlateId,
    setActiveModelId,
    setMode,
    setModelsAutoLift,
    setShaderType,
  } = scene;

  /**
   * The build volume of every plate, in world coordinates. Every plate is a valid
   * build volume, so a model is judged against the plate it stands on rather than
   * the first one; the plates differ only in where they sit.
   */
  const plateVolumeBounds = React.useMemo(() => {
    if (!scene.view3dSettings.enabled) return null;
    const { maxZMm } = scene.view3dSettings;
    return new Map(scene.plateFrames.map((frame) => [frame.id, new THREE.Box3(
      new THREE.Vector3(frame.minX, frame.minY, 0),
      new THREE.Vector3(frame.maxX, frame.maxY, maxZMm),
    )]));
  }, [scene.plateFrames, scene.view3dSettings.enabled, scene.view3dSettings.maxZMm]);

  /**
   * The volume a model is judged against: the plate it stands on, resolved by the
   * scene so a model with no membership of its own is placed by where it is.
   */
  const volumeBoundsForModel = React.useCallback((model: (typeof scene.models)[number]): THREE.Box3 | null => {
    const plateId = resolveModelPlateId(model);
    return (plateId ? plateVolumeBounds?.get(plateId) : undefined) ?? null;
  }, [plateVolumeBounds, resolveModelPlateId]);

  /**
   * The models on the plate being worked on. Layer count, print time and resin
   * are about the bed you are looking at, not about every bed in the scene.
   */
  const activePlateModelIds = React.useMemo(
    () => new Set(
      modelsOnPlate({ models: scene.models, plateId: scene.activePlateId, frames: scene.plateFrames }).map((model) => model.id),
    ),
    [scene.activePlateId, scene.models, scene.plateFrames],
  );

  // Warn when an imported mesh fails the manifold_csg validity check — the same
  // models shown with the red striped overlay in the viewport. Only a single
  // warning is shown per import job: as soon as any newly-imported model is
  // flagged, every currently-flagged model is marked as warned so the rest of
  // the batch does not pop additional modals.
  const warnedManifoldModelIdsRef = React.useRef<Set<string>>(new Set());
  const [showManifoldWarning, setShowManifoldWarning] = React.useState(false);
  // The model the warning's Repair Now button repairs: the first flagged one.
  const [manifoldWarningModelId, setManifoldWarningModelId] = React.useState<string | null>(null);
  // Restarting the timer on every refusal means holding the lock and clicking about
  // keeps one toast on screen rather than stacking them.
  React.useLayoutEffect(() => {
    notifyPlateLockedRef.current = (plateId) => {
      setPlateLockedNoticePlateId(plateId ?? null);
      setPlateLockedNoticeVisible(true);
      if (plateLockedNoticeTimerRef.current !== null) window.clearTimeout(plateLockedNoticeTimerRef.current);
      plateLockedNoticeTimerRef.current = window.setTimeout(() => setPlateLockedNoticeVisible(false), 2600);
    };
  }, []);
  // The flag hides the toast; this holds the element one transition longer, so the
  // fade-out has something to run on. See `useTrailingMount`.
  const plateLockedNoticeMounted = useTrailingMount(plateLockedNoticeVisible);
  // Named the way the Models panel names a plate: its own name, else its number. The
  // refusal usually comes from the bed being worked on, but not always, so the id the
  // manager reports wins over the active one.
  const plateLockedNoticeLabel = React.useMemo(() => {
    const plateId = plateLockedNoticePlateId ?? scene.activePlateId;
    const index = scene.plates.findIndex((plate) => plate.id === plateId);
    const plate = index >= 0 ? scene.plates[index] : undefined;
    return plate?.name.trim() || plateNumberPlaceholder((index >= 0 ? index : 0) + 1, _);
  }, [_, plateLockedNoticePlateId, scene.activePlateId, scene.plates]);
  React.useEffect(() => {
    const flagged = scene.models.filter(
      (model) => model.geometry?.meshDefects?.nativeRepairReport?.model_is_manifold === false,
    );
    const hasUnwarned = flagged.some((model) => !warnedManifoldModelIdsRef.current.has(model.id));
    if (!hasUnwarned) return;
    for (const model of flagged) warnedManifoldModelIdsRef.current.add(model.id);
    setManifoldWarningModelId(flagged[0].id);
    setShowManifoldWarning(true);
  }, [scene.models]);

  const importSceneFile = scene.importSceneFile;
  const importSceneFiles = scene.importSceneFiles;
  const recentOpenedFiles = scene.recentOpenedFiles;
  const reopenRecentOpenedFile = scene.reopenRecentOpenedFile;
  const profileState = React.useSyncExternalStore(subscribeToProfileStore, getProfileStoreSnapshot, getProfileStoreServerSnapshot);
  const autoRotationExperimentEnabled = React.useSyncExternalStore(
    subscribeToExperiments,
    () => isExperimentEnabled('auto-rotation'),
    // SSR: no localStorage → the manifest default (disabled).
    () => false,
  );
  const sceneFileExtensionLabelsValue = useSceneFileExtensionLabels();
  const sceneAutosaveSettings = React.useSyncExternalStore(
    subscribeToSceneAutosaveSettings,
    getSceneAutosaveSettingsSnapshot,
    getSceneAutosaveSettingsServerSnapshot,
  );
  const workspaceCameraSettings = React.useSyncExternalStore(
    subscribeToWorkspaceCameraSettings,
    getWorkspaceCameraSettingsSnapshot,
    getWorkspaceCameraSettingsServerSnapshot,
  );
  // Selection/hover tint is a theme setting now, so the viewport follows the
  // applied theme instead of a scene-level appearance override.
  const themeMeshHighlightColors = React.useSyncExternalStore(
    subscribeToThemeMeshHighlightColors,
    getThemeMeshHighlightColors,
    getThemeMeshHighlightColors,
  );
  const activePrinterProfile = React.useMemo(() => getActivePrinterProfile(profileState), [profileState]);
  /**
   * Whether the active format's slices are files a user can keep. A format that only ever
   * ships to a machine has nothing to save, so the file actions, the UVTools handoff and the
   * post-slice reveal are absent for it rather than disabled — the capability, never the
   * plugin, decides.
   */
  const canExportSliceFile = outputFormatIsFileExportable(activePrinterProfile?.display.outputFormat);
  const activeMaterialProfile = React.useMemo(() => getActiveMaterialProfile(profileState), [profileState]);
  /**
   * A scene authored for a Multi-Tank printer cannot print on a single-material
   * one: its bodies carry tank assignments that a single film has nowhere to put.
   * Switching printers raises this instead of letting the mismatch reach slicing.
   */
  const sceneUsesMultiTankMaterials = React.useMemo(
    () => scene.models.some((model) => (
      !!model.materialProfileId || (model.bodyMaterialProfileIds?.some((id) => !!id) ?? false)
    )),
    [scene.models],
  );
  const previousPrinterRef = React.useRef<{ id: string; materialMode?: string } | null>(null);
  type MaterialReassignPrompt = {
    previous: { id: string; name: string; materialMode?: string };
    previousName: string;
    newPrinterId: string;
    newName: string;
    mode: 'reassign' | 'tankMatch';
    rows: Array<{ id: string; name: string; color?: string }>;
    options: SceneMaterialReassignOption[];
    tankRows?: Array<{ id: string; name: string; color?: string; tankNumber: number }>;
    tankMaterials?: string[];
    canAssignTanks?: boolean;
  };
  const materialReassignPreviousRef = React.useRef<{ id: string; name: string; materialMode?: string } | null>(null);
  const [materialReassignPrompt, setMaterialReassignPrompt] = React.useState<MaterialReassignPrompt | null>(null);
  const [printerSceneConflictPreviousId, setPrinterSceneConflictPreviousId] = React.useState<string | null>(null);
  // A printer the user chose to keep despite the mismatch; the warning must not
  // re-raise for the same choice on every render.
  const [conflictAcknowledgedPrinterId, setConflictAcknowledgedPrinterId] = React.useState<string | null>(null);
  React.useEffect(() => {
    const printer = activePrinterProfile;
    const previous = previousPrinterRef.current;
    previousPrinterRef.current = printer
      ? { id: printer.id, materialMode: printer.materialMode }
      : null;
    if (!printer) return;

    if (printer.materialMode === 'multiTank') {
      // The compatible state again — nothing to warn about.
      setPrinterSceneConflictPreviousId(null);
      setConflictAcknowledgedPrinterId(null);
      return;
    }
    if (!sceneUsesMultiTankMaterials) {
      setPrinterSceneConflictPreviousId(null);
      setConflictAcknowledgedPrinterId(null);
      return;
    }
    if (conflictAcknowledgedPrinterId === printer.id) return;

    // Only *leaving* Multi-Tank raises the warning — by switching printers or by
    // editing this profile's material mode. Loading a saved scene under a
    // single-material profile must not flash the dialog before the scene puts its
    // own printer back.
    const leftMultiTank = previous !== null && previous.materialMode === 'multiTank';
    if (leftMultiTank) {
      setPrinterSceneConflictPreviousId(previous.id);
    }
  }, [activePrinterProfile, conflictAcknowledgedPrinterId, sceneUsesMultiTankMaterials]);

  // A different multi-tank printer keeps its own material profiles. Any scene
  // references that do not resolve on the new printer must be mapped or cleared
  // before the scene can slice.
  React.useEffect(() => {
    const current = activePrinterProfile;
    const previous = materialReassignPreviousRef.current;
    materialReassignPreviousRef.current = current
      ? { id: current.id, name: current.name, materialMode: current.materialMode }
      : null;
    if (!current || !previous || previous.id === current.id) return;
    if (!sceneUsesMultiTankMaterials) return;
    if (previous.materialMode !== 'multiTank' || current.materialMode !== 'multiTank') return;

    const sceneMaterialIds = new Set<string>();
    for (const model of scene.models) {
      if (model.materialProfileId) sceneMaterialIds.add(model.materialProfileId);
      for (const id of model.bodyMaterialProfileIds ?? []) {
        if (id) sceneMaterialIds.add(id);
      }
    }
    if (sceneMaterialIds.size === 0) return;

    const newMaterials = getMaterialProfilesForPrinter(current.id, profileState);
    const resolvedOnNewPrinter = new Set(newMaterials.map((material) => material.id));
    const unresolved = [...sceneMaterialIds].filter((id) => !resolvedOnNewPrinter.has(id));
    const assignedTankMaterials = (current.tankMaterials ?? [])
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    if (unresolved.length > 0) {
      const options = assignedTankMaterials
        .map((id) => newMaterials.find((material) => material.id === id))
        .filter((material): material is NonNullable<typeof material> => Boolean(material))
        .map((material) => ({
          id: material.id,
          name: resolveCompositeMaterialLabel(material) ?? material.name,
          ...(material.color ? { color: material.color } : {}),
        }));
      const rows = unresolved.map((id) => {
        const material = profileState.materialProfiles.find((entry) => entry.id === id);
        return {
          id,
          name: resolveCompositeMaterialLabel(material) ?? material?.name ?? 'Unknown material',
          ...(material?.color ? { color: material.color } : {}),
        };
      });
      setMaterialReassignPrompt({
        previous,
        previousName: previous.name,
        newPrinterId: current.id,
        newName: current.name,
        mode: 'reassign',
        rows,
        options,
      });
      return;
    }

    const unassignedSceneMaterials = [...sceneMaterialIds]
      .filter((id) => !assignedTankMaterials.includes(id));
    if (unassignedSceneMaterials.length === 0) return;

    const tankCount = Math.max(0, current.tankCount ?? current.tankMaterials?.length ?? 0);
    if (tankCount === 0) return;
    const targetTanks = Array.from(
      { length: tankCount },
      (_, index) => current.tankMaterials?.[index] ?? '',
    );
    const previousPrinter = profileState.printerProfiles.find((printer) => printer.id === previous.id);
    const { tankMaterials, assignments } = matchSceneMaterialsToTanks(
      unassignedSceneMaterials,
      previousPrinter?.tankMaterials ?? [],
      targetTanks,
    );
    if (assignments.length === 0) return;
    const tankRows = assignments.map((assignment) => {
      const material = newMaterials.find((entry) => entry.id === assignment.materialId)
        ?? profileState.materialProfiles.find((entry) => entry.id === assignment.materialId);
      return {
        id: assignment.materialId,
        name: resolveCompositeMaterialLabel(material) ?? material?.name ?? 'Unknown material',
        ...(material?.color ? { color: material.color } : {}),
        tankNumber: assignment.tankIndex + 1,
      };
    });
    setMaterialReassignPrompt({
      previous,
      previousName: previous.name,
      newPrinterId: current.id,
      newName: current.name,
      mode: 'tankMatch',
      rows: [],
      options: [],
      tankRows,
      tankMaterials,
      canAssignTanks: assignments.length === unassignedSceneMaterials.length,
    });
  }, [activePrinterProfile, profileState, scene.models, sceneUsesMultiTankMaterials]);

  const applyMaterialReassignment = React.useCallback((mapping: Map<string, SceneMaterialReassignOption>) => {
    const next = new Map<string, { id: string; color?: string }>();
    mapping.forEach((option, oldId) => next.set(oldId, { id: option.id, ...(option.color ? { color: option.color } : {}) }));
    reassignSceneMaterials(next);
    setMaterialReassignPrompt(null);
  }, [reassignSceneMaterials]);

  const unassignSceneMaterialsForPrinter = React.useCallback(() => {
    reassignSceneMaterials(new Map(), true);
    setMaterialReassignPrompt(null);
  }, [reassignSceneMaterials]);

  const assignSceneMaterialsToMatchingTanks = React.useCallback(() => {
    const prompt = materialReassignPrompt;
    if (!prompt?.tankMaterials) return;
    updatePrinterProfile(prompt.newPrinterId, { tankMaterials: prompt.tankMaterials });
    setMaterialReassignPrompt(null);
  }, [materialReassignPrompt]);

  const keepPreviousPrinterForMaterials = React.useCallback(() => {
    const prompt = materialReassignPrompt;
    if (!prompt) return;
    materialReassignPreviousRef.current = prompt.previous;
    setMaterialReassignPrompt(null);
    setActivePrinterProfile(prompt.previous.id);
  }, [materialReassignPrompt]);

  /**
   * Undo the incompatible choice: go back to the printer that was active, or —
   * when the same profile's material mode was the change — switch that profile
   * back to Multi-Tank.
   */
  const keepMultiTankPrinter = React.useCallback(() => {
    const previousId = printerSceneConflictPreviousId;
    setPrinterSceneConflictPreviousId(null);
    if (!previousId) return;
    if (previousId !== activePrinterProfile?.id) {
      setActivePrinterProfile(previousId);
      return;
    }
    updatePrinterProfile(previousId, { materialMode: 'multiTank' });
  }, [activePrinterProfile?.id, printerSceneConflictPreviousId]);
  const hasActivePrinterProfile = Boolean(activePrinterProfile);
  const activePrinterAllowsMultiPlate = activePrinterProfile?.allowMultiPlate !== false;
  const hasPrinterProfiles = React.useMemo(
    () => profileState.printerProfiles.length > 0,
    [profileState.printerProfiles],
  );

  // 2. Transform Management (needs geom for bounds)
  const transformMgr = useTransformManager({ geom: scene.geom, activeModel: scene.activeModel ?? null });
  // Taken out of the manager's result so writes to `.current` go through the ref
  // itself; the React Compiler rejects a write through a hook's return value.
  const { onTransformChange, pendingTransformRef, setIsTransforming, setTransformMode } = transformMgr;
  // Owned here rather than by useMirrorManager: the transform persistence effect
  // reads it and is declared long before the mirror manager is called.
  const mirrorSessionRef = React.useRef<MirrorSession | null>(null);
  const [uniformScaling, setUniformScaling] = React.useState(true);
  // Gizmo frame: world axes, or the active model's own (issue #504).
  const [localTransformSpace, setLocalTransformSpace] = React.useState(false);
  const [selectionRotationMode, setSelectionRotationMode] = React.useState<SelectionRotationMode>('group');

  // --- Hollowing manager: placed early so its state/setters are in scope for
  //     useHolePunchManager below. Late/cross deps supplied via a ref populated
  //     after the hole-punch manager and shared callbacks exist (TDZ break). ---
  const hollowingDepsRef = React.useRef<HollowingManagerDeps>({
    showOperationError: () => {},
    setShowDamagedModelDialog: () => {},
    beginFinalizing: () => {},
    clearFinalizing: () => {},
    nextPaint: async () => {},
    persistActiveModelModifiers: () => {},
    setPendingModifierResetAction: () => {},
    setInteriorView: () => {},
    computeAutoHolePunchDepthMmForGeometry: () => 0,
    setHolePunchState: () => {},
    setHolePunchPlacements: () => {},
    holePunchPlacementsRef: { current: [] },
    setPendingHolePunchAutoApplyModelId: () => {},
    setPendingBlockerResetState: () => {},
    setSelectedHolePunchPlacementIds: () => {},
    setHoveredHolePunchPlacementId: () => {},
    setHolePunchHoverPlacement: () => {},
    interiorView: false,
  });
  const hollowing = useHollowingManager({
    scene,
    transformMgr,
    deps: hollowingDepsRef,
  });
  const {
    isPreviewingHollowing,
    setIsPreviewingHollowing,
    hollowPreview,
    setHollowPreview,
    hollowingState,
    setHollowingState,
    isShellOpenFaceSelected,
    setIsShellOpenFaceSelected,
    hollowingDraftEnabled,
    setHollowingDraftEnabled,
    hollowingEditMode,
    setHollowingEditMode,
    blockedHollowVoxelIndices,
    setBlockedHollowVoxelIndices,
    editingBlockedHollowVoxelIndices,
    setEditingBlockedHollowVoxelIndices,
    isApplyingBlockersHollowing,
    setIsApplyingBlockersHollowing,
    isApplyingHollowing,
    setIsApplyingHollowing,
    editingBlockedHollowVoxelIndicesRef,
    hollowingEditModeRef,
    hollowPreviewDebounceTimerRef,
    hollowPreviewRequestSeqRef,
    hollowPreviewResultCacheRef,
    hollowPreviewWarmupKeyRef,
    hollowingSourceByModelIdRef,
    cavityGeometryByModelIdRef,
    cavityGeometryByModelId,
    defaultHollowingState,
    isHollowingApplied,
    persistedHollowingSignature,
    draftHollowingSignature,
    isShellFaceSelectionPending,
    isHollowingDirty,
    canResetHollowing,
    blockedHollowVoxelIndexSet,
    editingBlockedHollowVoxelIndexSet,
    blockedPreviewVoxelInstanceIdSet,
    handleApplyHollowing,
    handleResetHollowing,
    handleClearAppliedHollowing,
    handleResetHollowingSettings,
    handleHollowingStateChange,
    applyEditingBlockedHollowVoxelIndices,
    commitBlockedHollowVoxelIndices,
    toggleBlockedHollowVoxelIndex,
    requestResetHollowing,
    requestClearAppliedHollowing,
    clearPendingHollowPreviewDebounce,
    buildHollowPreviewRequest,
    cacheHollowPreviewResult,
    materializeHollowPreviewCacheEntry,
    primeHollowPreviewCache,
    runHollowPreview,
    clearHollowPreview,
    resolveBlockedHollowVoxelMarqueeSelection,
    handleBlockedHollowVoxelMarqueeSelection,
    handleStartHollowVoxelEditing,
    handleClearHollowVoxelEditing,
    handleDoneHollowVoxelEditing,
  } = hollowing;

  // Ref for supports group (used for export)
  const supportsRef = React.useRef<THREE.Group | null>(null);
  // Hide support geometry in hollowing mode — it just gets in the way.
  React.useEffect(() => {
    const hidden = (scene.mode === 'prepare' || scene.mode === 'support') && transformMgr.transformMode === 'hollowing';
    if (supportsRef.current) supportsRef.current.visible = !hidden;
  }, [scene.mode, transformMgr.transformMode]);
  // Ref for the drag-wrapper group around supports/rafts (live gizmo transform)
  const supportDragGroupRef = React.useRef<THREE.Group | null>(null);
  /** The supports and rafts of the plate the scrub preview is of, moved with its models (#867). */
  const printingScrubSupportGroupRef = React.useRef<THREE.Group | null>(null);
  const supportDragResetRafRef = React.useRef<number | null>(null);
  const supportDragResetSecondRafRef = React.useRef<number | null>(null);
  const [holdSupportDragDeltaUntilSupportSync, setHoldSupportDragDeltaUntilSupportSync] = React.useState(false);
  const [supportDragTransactionId, setSupportDragTransactionId] = React.useState(0);
  const supportDragTransactionIdRef = React.useRef(0);
  const pendingSupportDragSyncRef = React.useRef<PendingSupportDragSyncTransaction | null>(null);
  const supportStoreVersionRef = React.useRef(0);
  const kickstandStoreVersionRef = React.useRef(0);
  const supportSyncFallbackTimeoutRef = React.useRef<number | null>(null);
  const transformDebugTimelineRef = React.useRef<{
    lastOperation: 'move' | 'rotate' | 'scale' | null;
    dragReleasedAt: { perfMs: number; epochMs: number } | null;
    liveCalculatedAt: { perfMs: number; epochMs: number } | null;
    storeUpdateStartedAt: { perfMs: number; epochMs: number } | null;
    storeUpdatedAt: { perfMs: number; epochMs: number } | null;
    supportStoreUpdatedAt: { perfMs: number; epochMs: number } | null;
    kickstandStoreUpdatedAt: { perfMs: number; epochMs: number } | null;
    activeModelStoreObservedAt: { perfMs: number; epochMs: number } | null;
  }>({
    lastOperation: null,
    dragReleasedAt: null,
    liveCalculatedAt: null,
    storeUpdateStartedAt: null,
    storeUpdatedAt: null,
    supportStoreUpdatedAt: null,
    kickstandStoreUpdatedAt: null,
    activeModelStoreObservedAt: null,
  });
  const activeModelStoreTransformKeyRef = React.useRef<string | null>(null);

  // Local state to coordinate transform sync with active model switching
  // This prevents 1-frame flickers where SceneCanvas renders new model with old transform
  const [displayActiveModelId, setDisplayActiveModelId] = React.useState<string | null>(null);
  const pendingTransformHistoryRef = React.useRef<{
    modelId: string;
    before: ModelTransform;
    after?: ModelTransform;
    description?: MessageDescriptor;
    supportBefore?: ReturnType<typeof getSupportSnapshot>;
    supportAfter?: ReturnType<typeof getSupportSnapshot>;
    /**
     * Set when this gesture created the plate the model landed on, so the bed and
     * the move are one undo step instead of two.
     */
    plateSpawn?: { platesBefore: { id: string; name: string }[]; activePlateIdBefore: string };
  } | null>(null);
  const pendingSelectionPositionHistoryRef = React.useRef<{
    targetIdsKey: string;
    targetCount: number;
    kind: SelectionEditKind;
    beforeTransforms: Array<{ id: string; transform: ModelTransform }>;
    supportBefore: ReturnType<typeof getSupportSnapshot>;
  } | null>(null);
  const transformHistoryCommitRequestedRef = React.useRef(false);
  const transformHistoryCommitNonceRef = React.useRef(0);
  const pendingHistoryTransformResyncRef = React.useRef(false);
  const suppressNextTransformPersistenceRef = React.useRef(false);
  const suppressTransformPersistenceCycleCountRef = React.useRef(0);
  const skipNextTransformEndCommitRef = React.useRef<{
    modelId: string;
    operation: 'move' | 'scale';
  } | null>(null);
  const transformEndFlushedRef = React.useRef(false);
  const isScaleGestureRef = React.useRef(false);
  const pendingRotateGizmoCommitRef = React.useRef<{
    modelId: string;
    before: ModelTransform;
    after: ModelTransform;
    description: MessageDescriptor;
  } | null>(null);
  const transformHistoryDebugRef = React.useRef<{
    lastResult:
      | 'none'
      | 'scheduled'
      | 'invalidated'
      | 'committed'
      | 'committed_no_push'
      | 'skipped_equal_transform'
      | 'skipped_nonce_mismatch'
      | 'skipped_no_pending'
      | 'skipped_model_missing';
    lastReason: string;
    lastModelId: string | null;
    lastDescription: MessageDescriptor | null;
    lastExpectedNonce: number | null;
    lastScheduledNonce: number | null;
    lastUndoCountBefore: number | null;
    lastUndoCountAfter: number | null;
    lastPushApplied: boolean | null;
    lastAt: { perfMs: number; epochMs: number } | null;
  }>({
    lastResult: 'none',
    lastReason: 'init',
    lastModelId: null,
    lastDescription: null,
    lastExpectedNonce: null,
    lastScheduledNonce: null,
    lastUndoCountBefore: null,
    lastUndoCountAfter: null,
    lastPushApplied: null,
    lastAt: null,
  });
  const [newDeviceToast, setNewDeviceToast] = React.useState<string | null>(null);
  const [isNewDeviceToastVisible, setIsNewDeviceToastVisible] = React.useState(false);
  const newDeviceToastTimeoutRef = React.useRef<number | null>(null);
  const [isSceneSaveInProgress, setIsSceneSaveInProgress] = React.useState(false);
  const [isPreSliceSceneSaveInProgress, setIsPreSliceSceneSaveInProgress] = React.useState(false);
  const [showPluginImportWarningModal, setShowPluginImportWarningModal] = React.useState(false);
  const [suppressPluginImportWarning, setSuppressPluginImportWarning] = React.useState(false);
  const [pluginImportWarningSkipFuture, setPluginImportWarningSkipFuture] = React.useState(false);
  const [activePluginImportWarning, setActivePluginImportWarning] = React.useState<{ title: string; body: string; storageKey: string } | null>(null);
  const [activeSceneFilePath, setActiveSceneFilePath] = React.useState<string | null>(null);
  const [loadedSceneSaveSource, setLoadedSceneSaveSource] = React.useState<{ name: string; path: string | null } | null>(null);
  // Save-format tracking: whether the current scene is the chunked VOXL 3.1
  // layout. Autosave preserves a loaded old file's inline format but never
  // downgrades a 3.1 file; manual saves always write 3.1 and latch this true.
  // Defaults true (newest) for fresh scenes.
  const [sceneFormatChunked, setSceneFormatChunked] = React.useState(true);
  const [showSceneSaveChoiceModal, setShowSceneSaveChoiceModal] = React.useState(false);
  const [sceneSaveChoiceFileName, setSceneSaveChoiceFileName] = React.useState<string | null>(null);
  const [sceneSaveChoicePath, setSceneSaveChoicePath] = React.useState<string | null>(null);
  const [autosaveRecovery, setAutosaveRecovery] = React.useState<{
    savedAt: string;
    /** The payload discovery resolved — the restore reads this exact file. */
    voxlPath: string;
    origin: string;
  } | null>(null);
  const [showCloseUnsavedChangesModal, setShowCloseUnsavedChangesModal] = React.useState(false);
  const [closeUnsavedChangesBusy, setCloseUnsavedChangesBusy] = React.useState<'none' | 'save_and_close' | 'discard_and_close'>('none');
  const [showNewSceneUnsavedChangesModal, setShowNewSceneUnsavedChangesModal] = React.useState(false);
  const [newSceneBusy, setNewSceneBusy] = React.useState<'none' | 'save_and_new' | 'discard_and_new'>('none');
  const [hasUnsavedSceneChanges, setHasUnsavedSceneChanges] = React.useState(false);
  const pluginImportWarningPendingResolveRef = React.useRef<((proceed: boolean) => void) | null>(null);
  const sceneSaveChoiceResolveRef = React.useRef<((choice: 'overwrite' | 'save_as' | 'cancel') => void) | null>(null);
  const [showDamagedModelDialog, setShowDamagedModelDialog] = React.useState(false);

  // ZIP file picker modal
  const hasUnsavedSceneChangesRef = React.useRef(false);
  const allowProgrammaticWindowCloseRef = React.useRef(false);
  const sceneSaveBaselineRef = React.useRef<{
    undo: number;
    redo: number;
    modelCount: number;
  }>({
    undo: getUndoCount(),
    redo: getRedoCount(),
    modelCount: scene.models.length,
  });
  const [historyTransformResyncTick, setHistoryTransformResyncTick] = React.useState(0);
  const historyTransformResyncTokenRef = React.useRef(0);
  const historyTransformResyncRafRef = React.useRef<number | null>(null);
  const historyTransformResyncSecondRafRef = React.useRef<number | null>(null);
  const historyTransformResyncTimeoutRef = React.useRef<number | null>(null);
  const sceneSaveKickoffTimerRef = React.useRef<number | null>(null);
  const sceneSaveInFlightRef = React.useRef(false);
  const sceneSaveQueuedRef = React.useRef(false);
  const queuedSceneSavePathOverrideRef = React.useRef<string | null | undefined>(undefined);
  const preferredOverwriteScenePathRef = React.useRef<string | null>(null);
  const [isSlicingBusy, setIsSlicingBusy] = React.useState(false);

  const sceneAutosaveEnabled = sceneAutosaveSettings.enabled
    && !isSlicingBusy
    && scene.mode !== 'printing';
  const sceneImportAutosaveSuppressMs = Math.min(
    Math.max(sceneAutosaveSettings.debounceMs + 5_000, 15_000),
    45_000,
  );

  const { isAutosaving, clearAutosave, flushAutosave } = useSceneAutosave({
    models: scene.models,
    activeModelId: scene.activeModelId,
    selectedModelIds: scene.selectedModelIds,
    plates: scene.plates,
    activePlateId: scene.activePlateId,
    plateName: scene.plateName,
    printer: scene.voxlPrinterBundle ?? undefined,
    plateOrdering: scene.plateOrdering,
    plateOriginMode: scene.view3dSettings.originMode,
    enabled: sceneAutosaveEnabled,
    debounceMs: sceneAutosaveSettings.debounceMs,
    cooldownMs: sceneAutosaveSettings.cooldownMs,
    capMs: sceneAutosaveSettings.capMs,
    // **Finding N3.** This used to read `preferredOverwriteScenePathRef.current`
    // — a ref, read during render. Mutating a ref does not re-render, so the
    // hook kept whatever value happened to be captured at the last unrelated
    // render. Harmless while autosave wrote to one fixed location; under
    // sidecars it is a correctness bug, because after a Save As the recovery
    // file would keep landing beside the *old* project. `activeSceneFilePath` is
    // state (set on every successful save and on every scene open), so the
    // sidecar follows the project.
    preferredSavePath: activeSceneFilePath,
    sceneFormatChunked,
    // Inline autosave hit the string ceiling and escalated to 3.1 — latch the
    // scene there so later ticks skip the failing inline attempt and never
    // downgrade the now-3.1 file.
    onSceneFormatUpgraded: React.useCallback(() => setSceneFormatChunked(true), []),
  });

  // Expose flush for updater's pre-restart autosave (force trigger before Update & Restart)
  React.useEffect(() => {
    (window as unknown as Record<string, unknown>).__df_flushAutosave = flushAutosave;
    return () => { delete (window as unknown as Record<string, unknown>).__df_flushAutosave; };
  }, [flushAutosave]);

  // `window.__dfPerf` for support-pathfinding timings. Installed here, not from
  // `pathfindingPerf` itself: that module is in the auto-support worker's import
  // graph, and a module-scope DOM side effect kills the worker before it can
  // receive a request.
  React.useEffect(() => {
    installPerfConsoleAPI();
  }, []);

  /**
   * User-facing scene-save failure (Ph0.1 sub-phase D).
   *
   * Two producers, one surface: the 4 GiB VOXL guard rejecting an explicit save
   * (D1), and a persistently failing autosave (D3 / finding N4). Both were
   * previously `console.error` into a console the user never opens — and in the
   * 4 GiB case the alternative was worse than silence, because the writer
   * wrapped its `u32` offsets and produced a file that parsed and was wrong.
   */
  const [sceneSaveError, setSceneSaveError] = React.useState<{
    title: string;
    message: string;
    detail?: string | null;
  } | null>(null);

  /**
   * Persistent autosave failure (Ph0.1 D3, finding N4).
   *
   * Fires once per outage, after two consecutive failures — one failure is a
   * transient (antivirus on the destination, a share blinking), two across a
   * 30 s debounce is a condition. Before this the user's only signal was a
   * recovery prompt at next launch showing an hour-old timestamp.
   */
  React.useEffect(() => {
    const onAutosaveFailed = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string; lastSuccessAt?: string | null }>).detail;
      setSceneSaveError({
        title: _(msg`Autosave is not working`),
        message: detail?.message ?? _(msg`The background recovery save failed repeatedly.`),
        detail: detail?.lastSuccessAt
          ? formatLastSuccessfulAutosave(_, new Date(detail.lastSuccessAt).toLocaleString(i18n.locale))
          : _(msg`No autosave has succeeded this session. Save your project manually.`),
      });
    };
    window.addEventListener(SCENE_AUTOSAVE_FAILED_EVENT, onAutosaveFailed);
    return () => window.removeEventListener(SCENE_AUTOSAVE_FAILED_EVENT, onAutosaveFailed);
  }, [_, i18n.locale, setSceneSaveError]);

  const dismissSceneSaveError = React.useCallback(() => setSceneSaveError(null), []);

  // Editor toast/notification subsystem (state, refs, fade/show effects,
  // helpers). Triggers stay in Home and call these returned setters; the
  // save-toast machinery effect reads save-progress externals injected here.
  const {
    historyActionToast,
    setHistoryActionToast,
    isHistoryActionToastVisible,
    setIsHistoryActionToastVisible,
    isSceneImportToastVisible,
    setIsSceneImportToastVisible,
    exportSuccessToast,
    setExportSuccessToast,
    isExportSuccessToastVisible,
    setIsExportSuccessToastVisible,
    exportErrorToast,
    setExportErrorToast,
    isExportErrorToastVisible,
    setIsExportErrorToastVisible,
    isSaveToastVisible,
    setIsSaveToastVisible,
    isSaveToastAnimatedVisible,
    setIsSaveToastAnimatedVisible,
    saveToastMode,
    setSaveToastMode,
    historyActionToastFadeTimeoutRef,
    historyActionToastClearTimeoutRef,
    printingMonitorErrorToastFadeTimeoutRef,
    printingMonitorErrorToastClearTimeoutRef,
    sceneImportToastFadeTimeoutRef,
    exportSuccessToastFadeTimeoutRef,
    exportErrorToastFadeTimeoutRef,
    saveToastHideTimeoutRef,
    saveToastClearTimeoutRef,
    saveToastEnterRafRef,
    saveToastShownAtRef,
    printingMonitorErrorToast,
    setPrintingMonitorErrorToast,
    isPrintingMonitorErrorToastVisible,
    setIsPrintingMonitorErrorToastVisible,
    lastPrintingMonitorErrorToastRef,
    clearPrintingMonitorErrorToastTimeouts,
    normalizePrintingMonitorErrorMessage,
    setPrintingMonitorError,
    handleExportSuccess,
    showOperationError,
    orientationToast,
    isOrientationToastVisible,
    showOrientationToast,
  } = useEditorToasts({
    isSceneSaveInProgress,
    isPreSliceSceneSaveInProgress,
    isAutosaving,
    sceneImportReport: scene.sceneImportReport,
  });

  const [interiorView, setInteriorView] = React.useState(false);
  const isSupportSpotlightHoldActive = useActionActive('SUPPORTS', 'TEMP_SPOTLIGHT_HOLD');
  const [allowPrepareWithoutPrinter, setAllowPrepareWithoutPrinter] = React.useState(false);
  // First-run onboarding. `mounted` avoids SSR/client mismatches: the wizard is
  // only rendered after hydration. `wizardActive` latches the wizard open for
  // the session once it starts, so it can play its finalization step after a
  // printer is added instead of unmounting the moment a profile exists. It is
  // (re)opened whenever there are no printer profiles, and by the debug
  // Ctrl+Shift+O replay even when a printer already exists.
  const [onboardingMounted, setOnboardingMounted] = React.useState(false);
  const [wizardActive, setWizardActive] = React.useState(false);
  const [prepareSmoothingSettingsExpanded, setPrepareSmoothingSettingsExpanded] = React.useState(true);
  const [selectedHolePunchPlacementIds, setSelectedHolePunchPlacementIds] = React.useState<string[]>([]);
  const [hoveredHolePunchPlacementId, setHoveredHolePunchPlacementId] = React.useState<string | null>(null);
  const [holePunchHoverPlacement, setHolePunchHoverPlacement] = React.useState<HolePunchPlacementState | null>(null);
  const [isApplyingHolePunch, setIsApplyingHolePunch] = React.useState(false);
  const [pendingHolePunchAutoApplyModelId, setPendingHolePunchAutoApplyModelId] = React.useState<string | null>(null);
  // Export-tab "Apply to All": sequential bake across every visible model with
  // unapplied holes. The ref holds the remaining model ids after the current
  // one; progress drives the blocking-overlay label. (Orchestration glue — see
  // docs/page-tsx-refactor-handoff.md §5.)
  const holePunchApplyAllQueueRef = React.useRef<string[]>([]);
  const [applyAllHolePunchProgress, setApplyAllHolePunchProgress] = React.useState<{ done: number; total: number } | null>(null);
  const {
    isFinalizing,
    beginFinalizing,
    clearFinalizing,
    finalizingOverlayContent,
    nextPaint,
  } = useModifierApplyOverlay({
    hasPendingBackgroundGeometryWork: scene.hasPendingBackgroundGeometryWork,
    isApplyingHollowing,
    isApplyingHolePunch,
    pendingHolePunchAutoApplyModelId,
  });
  const [pendingModifierResetAction, setPendingModifierResetAction] = React.useState<PendingModifierResetAction | null>(null);
  const [pendingBlockerResetState, setPendingBlockerResetState] = React.useState<HollowingPanelState | null>(null);
  // Tool rail's `Models` entry. Defaults to shown, which is how the list behaved
  // before the rail existed; the stored value is applied on mount, not at render,
  // because localStorage does not exist during the server render.
  const [modelsPanelVisible, setModelsPanelVisible] = React.useState<boolean>(true);
  React.useEffect(() => {
    setModelsPanelVisible(isModelsPanelVisibleEnabled());
  }, []);
  // Column on the left edge or bar under the app bar; Settings and the rail's own
  // context menu both write the preference and announce it. The fold animation
  // itself lives in `ToolRail`, which measures the entries as the layout lands.
  const [toolLayout, setToolLayoutState] = React.useState<ToolLayout>('horizontal');
  React.useEffect(() => {
    setToolLayoutState(getToolLayout());

    const handleToolLayoutChanged = (event: Event) => {
      setToolLayoutState((event as CustomEvent<{ layout?: ToolLayout }>).detail?.layout ?? getToolLayout());
    };

    window.addEventListener(TOOL_LAYOUT_EVENT, handleToolLayoutChanged as EventListener);
    return () => {
      window.removeEventListener(TOOL_LAYOUT_EVENT, handleToolLayoutChanged as EventListener);
    };
  }, []);
  const [editorContextMenuPos, setEditorContextMenuPos] = React.useState<{ x: number; y: number } | null>(null);
  // Support mode's rail selects one of three tools, like Prepare's selects a
  // transform mode: the selected tool's panel is the one shown and the others are
  // hidden with `display: none`, because the window layout profiles resolve against
  // the set of mounted panels.
  const [supportRailMode, setSupportRailMode] = React.useState<SupportRailMode>('studio');
  // Automatic generation and the manual editor are two halves of one panel; the
  // rail no longer separates them. The half is remembered per install, factory
  // default automatic.
  const [supportStudioMode, setSupportStudioMode] = React.useState<SupportStudioMode>(loadSupportStudioMode);
  const updateSupportStudioMode = React.useCallback((mode: SupportStudioMode) => {
    setSupportStudioMode(mode);
    saveSupportStudioMode(mode);
  }, []);
  const [editorContextMenuSupportTarget, setEditorContextMenuSupportTarget] = React.useState<{
    segmentId: string;
    point: { x: number; y: number; z: number };
  } | null>(null);
  const [manualRepairModelIds, setManualRepairModelIds] = React.useState<string[] | null>(null);
  // Remesh is a decomposition, so it carries a confirm — it replaces the whole surface — and a
  // progress dialog, because it takes tens of seconds on a large model.
  const [tetSurfaceConfirmModelId, setTetSurfaceConfirmModelId] = React.useState<string | null>(null);
  const [tetSurfaceProgress, setTetSurfaceProgress] = React.useState<SurfacingProgressState | null>(null);
  const [tetSurfaceToken, setTetSurfaceToken] = React.useState<string | null>(null);
  const [tetSurfaceCancelling, setTetSurfaceCancelling] = React.useState(false);
  // Shrink-wrap: a confirm because it reworks the whole surface, and a progress dialog because the
  // boolean takes seconds on a large model.
  const [shrinkWrapConfirmModelId, setShrinkWrapConfirmModelId] = React.useState<string | null>(null);
  const [shrinkWrapProgress, setShrinkWrapProgress] = React.useState<SurfacingProgressState | null>(null);
  const [shrinkWrapToken, setShrinkWrapToken] = React.useState<string | null>(null);
  const [shrinkWrapCancelling, setShrinkWrapCancelling] = React.useState(false);
  // `autoStartRepair` marks a repair that must begin on its own — the manifold warning's
  // Repair Now — instead of waiting in the Repair Mesh dialog for a second confirmation.
  const [autoStartRepair, setAutoStartRepair] = React.useState(false);
  const [isManualRepairing, setIsManualRepairing] = React.useState(false);
  const [isDiagnosticsOpen, setIsDiagnosticsOpen] = React.useState(false);
  const [isSliceMetricsDebugOpen, setIsSliceMetricsDebugOpen] = React.useState(false);

  const [isHistoryDebugOpen, setIsHistoryDebugOpen] = React.useState(false);
  const [supportsInfoModelId, setSupportsInfoModelId] = React.useState<string | null>(null);
  const [isTransformDebugOverlayOpen, setIsTransformDebugOverlayOpen] = React.useState(false);

  const [transformDebugTick, setTransformDebugTick] = React.useState(0);
  const [supportShaftHoverDebug, setSupportShaftHoverDebug] = React.useState<ShaftHoverDebugDetail>({
    segmentId: null,
    point: null,
  });
  const supportShaftHoverDebugRef = React.useRef<ShaftHoverDebugDetail>(supportShaftHoverDebug);

  const activeSliceProfileFingerprint = sliceProfileFingerprint(activePrinterProfile?.id, activeMaterialProfile?.id);
  const slicedPlatesView = useSlicedPlates({
    activePlateId: scene.activePlateId,
    models: scene.models,
    plateOf: resolveModelPlateId,
    profileFingerprint: activeSliceProfileFingerprint,
  });
  const { slicedPlates, activeSlice, isActiveSliceStale, hasSlicedPlate, layerPreviewUrlAt, layerPreviewCount } = slicedPlatesView;
  const printingArtifact = activeSlice?.artifact ?? null;
  const printingPreviewTotalLayers = activeSlice?.totalLayers ?? 0;
  const {
    printingSelectedLayer,
    setPrintingSelectedLayer,
    printingDisplayedLayer,
    setPrintingDisplayedLayer,
    isPrintingLayerScrubbing,
    setIsPrintingLayerScrubbing,
    printingPngLoadedUrl,
    setPrintingPngLoadedUrl,
    setIsSceneLayerScrubbing,
    isPrintingPreviewSettled,
    setIsPrintingPreviewSettled,
    isPrintingSettledCanvasReady,
    setIsPrintingSettledCanvasReady,
    printingPreviewZoom,
    setPrintingPreviewZoom,
    printingPreviewPan,
    setPrintingPreviewPan,
    isPrintingPreviewPanning,
    setIsPrintingPreviewPanning,
    printingPreviewViewportRef,
    printingPreviewCanvasRef,
    printingPreviewSettleTimeoutRef,
    printingPreviewSettledRef,
    printingPreviewCanvasRenderNonceRef,
    printingPreviewLoadNonceRef,
    pendingPrintingSelectedLayerRef,
    printingSelectedLayerRafRef,
    printingSelectedLayerRef,
    printingPreviewZoomRef,
    printingPreviewPanRef,
    printingPreviewPanPendingRef,
    printingPreviewPanRafRef,
    printingPreviewDragRef,
    schedulePrintingPreviewSettle,
    queuePrintingPreviewPan,
    clampPrintingPreviewPan,
    clampPrintingLayer,
    handlePrintingLayerChange,
    handlePrintingLayerScrubStart,
    handlePrintingLayerScrubEnd,
    handleSceneLayerScrubStart,
    handleSceneLayerScrubEnd,
    handlePrintingPreviewWheel,
    handlePrintingPreviewPointerDown,
    handlePrintingPreviewPointerMove,
    handlePrintingPreviewPointerEnd,
    selectedPrintingLayerPreviewUrl,
    isPrintingPngLoaded,
    shouldShowScrubPreview,
    printingPreviewPngUrlForDisplay,
    printingPreviewDeMirrorTransform,
    printingPreviewMirrorScale,
    isPrintingPreviewLowResActive,
    printingPreviewScrubQualityScale,
    printingPreviewScrubUpscaleTransform,
    printingPreviewVisualTransform,
    printingPreviewCursor,
    usePrintingSettledHiResCanvas,
    printingPreviewTargetResolution,
  } = usePrintingPreviewManager({
    scene,
    activePrinterProfile,
    printingPreviewTotalLayers,
    layerPreviewUrlAt,
    printingArtifact,
  });

  const defaultHolePunchState = React.useMemo<HolePunchPanelState>(() => ({
    radiusMm: 2.0,
    radiusYMm: undefined,
    depthMm: getDefaultHolePunchDepthMm(defaultHollowingState.shellThicknessMm),
    depthMode: 'manual',
  }), [defaultHollowingState.shellThicknessMm]);
  const recommendedHolePunchDepthMm = React.useMemo(
    () => getDefaultHolePunchDepthMm(hollowingState.shellThicknessMm),
    [hollowingState.shellThicknessMm],
  );
  const [exportThumbnailRenderOptions, setExportThumbnailRenderOptions] = React.useState<ExportThumbnailRenderOptions>(resolveInitialExportThumbnailRenderOptions);
  const previousSceneModeRef = React.useRef<typeof scene.mode>(scene.mode);
  // The same value for render to read: `isTransitioningOutOfPrinting` holds for the
  // commit that leaves Printing, until the mode effect below catches up.
  const [previousSceneMode, setPreviousSceneMode] = React.useState<typeof scene.mode>(scene.mode);
  const preservedNonPrintingLayerIndexRef = React.useRef<number | null>(null);
  const lastSliceHistoryEventIdRef = React.useRef<number | null>(null);
  const triggerSliceExportRef = React.useRef<(() => void) | null>(null);
  const modeBeforePrintingRef = React.useRef<typeof scene.mode>('prepare');
  const shouldReturnToPrintingAfterSliceRef = React.useRef(false);
  const sliceIntentRef = React.useRef<SliceIntent>('file');
  const pendingPostSliceActionRef = React.useRef<'upload' | 'print' | null>(null);
  const pendingAutoStartPrintRef = React.useRef(false);
  const preSliceFileDestinationPathRef = React.useRef<string | null>(null);
  const preSliceUploadSelectionRef = React.useRef<{ deviceId: string; materialId?: string } | null>(null);
  const preSliceTargetPickerResolverRef = React.useRef<((selection: { deviceId: string; materialId?: string } | null) => void) | null>(null);
  const preSlicePrintConfirmResolverRef = React.useRef<((confirmed: boolean) => void) | null>(null);
  const [printingSlicingBenchmark, setPrintingSlicingBenchmark] = React.useState<SliceExportResult['benchmark'] | null>(null);
  const [printingEstimatedResinMl, setPrintingEstimatedResinMl] = React.useState<number | null>(null);
  /** The same estimate over every plate, shown beside the per-plate one. */
  const [printingEstimatedResinTotalMl, setPrintingEstimatedResinTotalMl] = React.useState<number | null>(null);
  const printingEstimatedResinMlRef = React.useRef<number | null>(null);
  const [isPrintingEstimatedResinBusy, setIsPrintingEstimatedResinBusy] = React.useState(false);
  const [resinEstimateRefreshTick, setResinEstimateRefreshTick] = React.useState(0);
  const printingBaseResinMlCacheRef = React.useRef<Map<string, number | null>>(new Map());
  const printingInFlightBaseResinMlRef = React.useRef<Map<string, Promise<number | null>>>(new Map());
  const lastCompletedResinEstimateSignatureRef = React.useRef<string>('');
  const [showUnappliedHolePunchModal, setShowUnappliedHolePunchModal] = React.useState(false);
  const [unappliedModifierPromptPurpose, setUnappliedModifierPromptPurpose] = React.useState<'export' | 'supports'>('export');
  const unappliedHolePunchResolveRef = React.useRef<((action: UnappliedModifierAction) => void) | null>(null);
  const [showPrintingResliceModal, setShowPrintingResliceModal] = React.useState(false);
  const [showSliceCompletedModal, setShowSliceCompletedModal] = React.useState(false);
  const [sliceCompletedModalData, setSliceCompletedModalData] = React.useState<{
    filePath: string | null;
    slicingTimeMs: number | null;
  }>({ filePath: null, slicingTimeMs: null });
  const [uvToolsLaunchingPath, setUvToolsLaunchingPath] = React.useState<string | null>(null);
  const [shouldAutoSliceOnExportEntry, setShouldAutoSliceOnExportEntry] = React.useState(false);
  const [printingSendBusy, setPrintingSendBusy] = React.useState(false);
  const [printingSendStatusText, setPrintingSendStatusText] = React.useState<string | null>(null);
  const printingSendCancelRequestedRef = React.useRef(false);
  const [printingSendProgress, setPrintingSendProgress] = React.useState(0);
  const [printingSendStageText, setPrintingSendStageText] = React.useState<string | null>(null);
  const [printingUploadTelemetry, setPrintingUploadTelemetry] = React.useState<{
    speed: string;
    remaining: string;
    transferred: string;
  } | null>(null);
  const [completedSliceIntent, setCompletedSliceIntent] = React.useState<SliceIntent | null>(null);
  const [completedSaveDestinationPath, setCompletedSaveDestinationPath] = React.useState<string | null>(null);
  /** The folder a batch wrote its plates into: what the finished dialog names as the location. */
  const [completedSaveDirectory, setCompletedSaveDirectory] = React.useState<string | null>(null);
  const [printingReadyPlateId, setPrintingReadyPlateId] = React.useState<number | null>(null);
  const [printingPrintNowBusy, setPrintingPrintNowBusy] = React.useState(false);
  const [printingUploadDialogOpen, setPrintingUploadDialogOpen] = React.useState(false);
  const [preSlicePrintConfirmOpen, setPreSlicePrintConfirmOpen] = React.useState(false);

  // Last known offline state per device, for while its reachability is unknown.
  const [topbarPrinterOfflineCacheByDeviceId, setTopbarPrinterOfflineCacheByDeviceId] = React.useState<Record<string, boolean>>({});
  const printerReachabilityByDeviceId = React.useSyncExternalStore(
    subscribeToPrinterReachability,
    getPrinterReachabilitySnapshot,
    getPrinterReachabilityServerSnapshot,
  );
  const [printingUploadDialogStage, setPrintingUploadDialogStage] = React.useState<'uploading' | 'processing' | 'ready' | 'starting' | 'failed' | 'started'>('uploading');
  const [printingUploadDisplayProgress, setPrintingUploadDisplayProgress] = React.useState(0);
  const printingUploadProcessingHandoffTimeoutRef = React.useRef<number | null>(null);
  const [printingDeviceProcessingStartedAtMs, setPrintingDeviceProcessingStartedAtMs] = React.useState<number | null>(null);
  const [printingDeviceProcessingElapsedSec, setPrintingDeviceProcessingElapsedSec] = React.useState(0);
  const lastOwnedPrintTempPathRef = React.useRef<string | null>(null);
  const [historyDebugEvents, setHistoryDebugEvents] = React.useState<HistoryDebugEvent[]>([]);
  // Sizes for the history debug panel. Recomputed only while the panel is open —
  // walking every payload on each push would tax the hot path for a readout
  // nobody is looking at.
  const [historyStackBytes, setHistoryStackBytes] = React.useState<{ undo: number; redo: number; total: number }>({
    undo: 0,
    redo: 0,
    total: 0,
  });
  const [sceneSnapshotBytes, setSceneSnapshotBytes] = React.useState(0);
  const isHistoryDebugOpenRef = React.useRef(false);
  const [historyStackCounts, setHistoryStackCounts] = React.useState<{ undo: number; redo: number }>({
    undo: 0,
    redo: 0,
  });
  const [historyPreviewTargetEventId, setHistoryPreviewTargetEventId] = React.useState<number | null>(null);
  const [isHistoryPreviewActive, setIsHistoryPreviewActive] = React.useState(false);
  const historyPreviewBaselineRef = React.useRef<{ undo: number; redo: number } | null>(null);
  const [isSelectAllModelsActive, setIsSelectAllModelsActive] = React.useState(false);
  const [isTemporarilyDisablingCrossSectionForThumbnail, setIsTemporarilyDisablingCrossSectionForThumbnail] = React.useState(false);
  const [isCrossSectionEnabled, setIsCrossSectionEnabled] = React.useState(true);
  const handleToggleCrossSection = React.useCallback(() => setIsCrossSectionEnabled((prev) => !prev), []);
  const [arrangeSpacingMm, setArrangeSpacingMm] = React.useState(0.5);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(
      EXPORT_THUMBNAIL_RENDER_OPTIONS_STORAGE_KEY,
      JSON.stringify(exportThumbnailRenderOptions),
    );
  }, [exportThumbnailRenderOptions]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const stored = window.localStorage.getItem(PLUGIN_IMPORT_WARNING_DISMISSED_STORAGE_KEY);
      setSuppressPluginImportWarning(stored === '1');
    } catch {
      setSuppressPluginImportWarning(false);
    }
  }, []);

  /** True when the user has already dismissed this specific plugin's warning. */
  const isPluginImportWarningDismissed = React.useCallback((storageKey: string) => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(storageKey) === '1';
    } catch {
      return false;
    }
  }, []);

  React.useEffect(() => {
    return () => {
      if (pluginImportWarningPendingResolveRef.current) {
        const resolve = pluginImportWarningPendingResolveRef.current;
        pluginImportWarningPendingResolveRef.current = null;
        resolve(false);
      }
    };
  }, []);

  React.useEffect(() => {
    if (!scene.sceneImportPlacementPrompt) return;

    let wasEscapePressed = false;

    const unsubscribe = hotkeyStore.subscribe((state) => {
      const active = state.activeKeys;
      const isEscapePressed = active.has('escape');
      if (isEscapePressed && !wasEscapePressed) {
        scene.resolveSceneImportPlacementPrompt('load_as_is');
      }
      wasEscapePressed = isEscapePressed;
    });

    return unsubscribe;
  }, [scene.sceneImportPlacementPrompt, scene.resolveSceneImportPlacementPrompt]);

  const maybeConfirmPluginImportWarning = React.useCallback(async (filesInput: FileList | File[]) => {
    // Each plugin declares its own warning and storageKey, so a format is
    // gated by whether *its* plugin asked for a warning -- not by extension.
    const warning = findPluginImportWarning(Array.from(filesInput));
    if (!warning) return true;
    if (suppressPluginImportWarning && warning.storageKey === PLUGIN_IMPORT_WARNING_DISMISSED_STORAGE_KEY) return true;
    if (isPluginImportWarningDismissed(warning.storageKey)) return true;

    setActivePluginImportWarning(warning);

    if (pluginImportWarningPendingResolveRef.current) {
      const pendingResolve = pluginImportWarningPendingResolveRef.current;
      pluginImportWarningPendingResolveRef.current = null;
      pendingResolve(false);
    }

    setPluginImportWarningSkipFuture(false);
    setShowPluginImportWarningModal(true);
    return await new Promise<boolean>((resolve) => {
      pluginImportWarningPendingResolveRef.current = resolve;
    });
  }, [isPluginImportWarningDismissed, suppressPluginImportWarning]);

  const resolvePluginImportWarning = React.useCallback((proceed: boolean) => {
    const resolve = pluginImportWarningPendingResolveRef.current;
    pluginImportWarningPendingResolveRef.current = null;
    setPluginImportWarningSkipFuture(false);
    setShowPluginImportWarningModal(false);
    resolve?.(proceed);
  }, []);

  const handleCancelPluginImportWarning = React.useCallback(() => {
    resolvePluginImportWarning(false);
  }, [resolvePluginImportWarning]);

  const handleContinuePluginImportWarning = React.useCallback(() => {
    if (pluginImportWarningSkipFuture) {
      setSuppressPluginImportWarning(true);
      if (typeof window !== 'undefined') {
        const storageKey = activePluginImportWarning?.storageKey ?? PLUGIN_IMPORT_WARNING_DISMISSED_STORAGE_KEY;
        try {
          window.localStorage.setItem(storageKey, '1');
        } catch {
          // Ignore persistence failure and still proceed.
        }
      }
    }
    resolvePluginImportWarning(true);
  }, [activePluginImportWarning, pluginImportWarningSkipFuture, resolvePluginImportWarning]);

  const resolveSceneSaveChoice = React.useCallback((choice: 'overwrite' | 'save_as' | 'cancel') => {
    const resolve = sceneSaveChoiceResolveRef.current;
    sceneSaveChoiceResolveRef.current = null;
    setShowSceneSaveChoiceModal(false);
    setSceneSaveChoiceFileName(null);
    setSceneSaveChoicePath(null);
    resolve?.(choice);
  }, []);

  const promptSceneSaveChoice = React.useCallback(async (
    options: { fileName: string; scenePath: string | null },
  ): Promise<'overwrite' | 'save_as' | 'cancel'> => {
    if (sceneSaveChoiceResolveRef.current) {
      sceneSaveChoiceResolveRef.current('cancel');
      sceneSaveChoiceResolveRef.current = null;
    }

    setSceneSaveChoiceFileName(options.fileName);
    setSceneSaveChoicePath(options.scenePath);
    setShowSceneSaveChoiceModal(true);

    return await new Promise<'overwrite' | 'save_as' | 'cancel'>((resolve) => {
      sceneSaveChoiceResolveRef.current = resolve;
    });
  }, []);

  React.useEffect(() => {
    if (!showSceneSaveChoiceModal) return;

    let wasEscapePressed = false;

    const unsubscribe = hotkeyStore.subscribe((state) => {
      const active = state.activeKeys;
      const isEscapePressed = active.has('escape');
      if (isEscapePressed && !wasEscapePressed) {
        resolveSceneSaveChoice('cancel');
      }
      wasEscapePressed = isEscapePressed;
    });

    return unsubscribe;
  }, [resolveSceneSaveChoice, showSceneSaveChoiceModal]);

  React.useEffect(() => {
    return () => {
      if (sceneSaveChoiceResolveRef.current) {
        sceneSaveChoiceResolveRef.current('cancel');
        sceneSaveChoiceResolveRef.current = null;
      }
    };
  }, []);

  const markSceneSaveBaseline = React.useCallback(() => {
    sceneSaveBaselineRef.current = {
      undo: getUndoCount(),
      redo: getRedoCount(),
      modelCount: scene.models.length,
    };
    setHasUnsavedSceneChanges(false);
    hasUnsavedSceneChangesRef.current = false;
  }, [scene.models.length]);

  const recomputeUnsavedSceneChanges = React.useCallback(() => {
    const baseline = sceneSaveBaselineRef.current;
    const undoCount = getUndoCount();
    const redoCount = getRedoCount();
    const modelCount = scene.models.length;

    const dirty = modelCount > 0 && (
      undoCount !== baseline.undo
      || redoCount !== baseline.redo
      || modelCount !== baseline.modelCount
    );

    setHasUnsavedSceneChanges(dirty);
    hasUnsavedSceneChangesRef.current = dirty;
  }, [scene.models.length]);

  React.useEffect(() => {
    const unsubscribe = subscribeHistory(recomputeUnsavedSceneChanges);
    return () => {
      unsubscribe();
    };
  }, [recomputeUnsavedSceneChanges]);

  React.useEffect(() => {
    recomputeUnsavedSceneChanges();
  }, [recomputeUnsavedSceneChanges, scene.models.length]);

  // ── Import / drag-drop / scene-handoff + export-thumbnail capture ──────────
  //   Extracted to useImportExportManager. Late/cross-domain deps (isDesktopRuntime,
  //   slicing layer access, select-all model state) are supplied via a ref populated
  //   AFTER those values exist below (TDZ break, mirrors the hollowing manager).
  const importExportDepsRef = React.useRef<ImportExportManagerDeps>({
    isDesktopRuntime: () => false,
    slicing: { layerIndex: 0, setLayerIndex: () => {} },
    isSelectAllModelsActive: false,
    setIsSelectAllModelsActive: () => {},
  });
  const importExport = useImportExportManager({
    scene,
    importSceneFile,
    importSceneFiles,
    recentOpenedFiles,
    reopenRecentOpenedFile,
    maybeConfirmPluginImportWarning,
    markSceneSaveBaseline,
    setActiveSceneFilePath,
    setLoadedSceneSaveSource,
    setSceneFormatChunked,
    sceneImportAutosaveSuppressMs,
    deps: importExportDepsRef,
  });
  const {
    isPrepareDragActive,
    setIsPrepareDragActive,
    isPrepareDragUnsupported,
    setIsPrepareDragUnsupported,
    exportThumbnailCaptureRunnerRef,
    handleRegisterExportThumbnailCapture,
    captureExportThumbnailPng,
    runExportThumbnailCapture,
    zipPickerState,
    setZipPickerState,
    zipPickerResolveRef,
    nativePickerPreparationState,
    setNativePickerPreparationState,
    pendingStartupSceneHandoff,
    setPendingStartupSceneHandoff,
    handleTopBarOpenScene,
    handleImportSceneInputChange,
    handleLoadMeshChangeWithZip,
    handleImportSceneChangeWithZip,
    handleReopenRecentFile,
    handleOpenMeshDialog,
    handleOpenSceneDialog,
    importSceneFilesWithPluginWarning,
    handleDroppedPrepareFiles,
    handlePrepareDragEnter,
    handlePrepareDragOver,
    handlePrepareDragLeave,
    handlePrepareDrop,
  } = importExport;

  const [isExporting, setIsExporting] = React.useState(false);
  const showModifierApplyBlockingOverlay = isApplyingHollowing || isApplyingHolePunch || isApplyingBlockersHollowing || pendingHolePunchAutoApplyModelId !== null || applyAllHolePunchProgress !== null || isFinalizing;
  // Sub-line under the blocking-overlay title. During "Apply to All" it reports
  // sequence progress; otherwise it's the single-model default.
  const modifierApplyProcessingLabel = applyAllHolePunchProgress
    ? formatApplyingToModelLabel(_, Math.min(applyAllHolePunchProgress.done + 1, applyAllHolePunchProgress.total), applyAllHolePunchProgress.total)
    : _(msg`Processing 1 model`);
  const [modifierApplyOverlayElapsedSec, setModifierApplyOverlayElapsedSec] = React.useState(0);

  const modifierApplyOverlayContent = React.useMemo(() => {
    if (isApplyingHollowing && pendingHolePunchAutoApplyModelId) {
      return {
        title: _(msg`Applying Hollowing and Hole Punches...`),
        detailLines: [
          _(msg`Updating the hollowed mesh and preserving your hole punches afterward.`),
          _(msg`Please be patient while we rebuild the model.`),
        ],
      };
    }

    if (finalizingOverlayContent) return finalizingOverlayContent;

    if (isApplyingHollowing) {
      return {
        title: _(msg`Applying Hollowing...`),
        detailLines: [
          _(msg`Rebuilding the model geometry with the latest hollowing settings.`),
          _(msg`Please wait a moment.`),
        ],
      };
    }

    if (isApplyingHolePunch || pendingHolePunchAutoApplyModelId) {
      return {
        title: _(msg`Applying Hole Punches...`),
        detailLines: [
          _(msg`Cutting hole punches into the current model geometry.`),
          _(msg`Please wait a moment.`),
        ],
      };
    }

    if (isApplyingBlockersHollowing) {
      return {
        title: _(msg`Applying Solid Areas...`),
        detailLines: [
          _(msg`Updating the hollowing preview with your solid areas.`),
          _(msg`Please wait a moment.`),
        ],
      };
    }

    return {
      title: _(msg`Applying Model Changes...`),
      detailLines: [
        _(msg`Updating model geometry.`),
        _(msg`Please wait a moment.`),
      ],
    };
  }, [_, finalizingOverlayContent, isApplyingBlockersHollowing, isApplyingHolePunch, isApplyingHollowing, pendingHolePunchAutoApplyModelId]);

  React.useEffect(() => {
    if (!showModifierApplyBlockingOverlay) {
      setModifierApplyOverlayElapsedSec(0);
      return;
    }

    const startedAt = Date.now();
    const id = window.setInterval(() => {
      setModifierApplyOverlayElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 250);

    return () => window.clearInterval(id);
  }, [showModifierApplyBlockingOverlay]);

  const modifierApplyOverlayElapsedLabel = React.useMemo(() => {
    const total = Math.max(0, modifierApplyOverlayElapsedSec);
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }, [modifierApplyOverlayElapsedSec]);

  const [supportRenderRefreshNonce, setSupportRenderRefreshNonce] = React.useState(0);
  const [gizmoResetNonce, setGizmoResetNonce] = React.useState(0);
  const [pendingDestructiveTransform, setPendingDestructiveTransform] = React.useState<{
    modelIds: string[];
    modelName: string;
    supportCount: number;
    operationLabel: string;
  } | null>(null);
  const pendingDestructiveTransformContinueRef = React.useRef<(() => void) | null>(null);
  const desktopWindowRevealRequestedRef = React.useRef(false);

  const suppressTransformPersistenceCycles = React.useCallback((cycles = 1) => {
    const normalized = Math.max(0, Math.trunc(cycles));
    if (normalized > 0) {
      suppressTransformPersistenceCycleCountRef.current = Math.max(
        suppressTransformPersistenceCycleCountRef.current,
        normalized,
      );
    }
    suppressNextTransformPersistenceRef.current = true;
  }, []);
  const modelStatsCardContainerRef = React.useRef<HTMLDivElement | null>(null);
  const [modelStatsBottomClearancePx, setModelStatsBottomClearancePx] = React.useState(220);
  const trackSupportCollectionsInHome = scene.mode !== 'support';
  
  // Stable snapshot functions for useSyncExternalStore
  const getEmptySupportSnapshot = React.useCallback(() => EMPTY_HOME_SUPPORT_COLLECTIONS_SNAPSHOT, []);
  const getEmptyKickstandSnapshot = React.useCallback(() => EMPTY_HOME_KICKSTAND_COLLECTIONS_SNAPSHOT, []);
  
  const supportStateSnapshot = React.useSyncExternalStore(
    subscribeSupportState,
    trackSupportCollectionsInHome ? getHomeSupportCollectionsSnapshot : getEmptySupportSnapshot,
    trackSupportCollectionsInHome ? getHomeSupportCollectionsSnapshot : getEmptySupportSnapshot,
  );
  const kickstandStateSnapshot = React.useSyncExternalStore(
    subscribeSupportState,
    trackSupportCollectionsInHome ? getHomeKickstandCollectionsSnapshot : getEmptyKickstandSnapshot,
    trackSupportCollectionsInHome ? getHomeKickstandCollectionsSnapshot : getEmptyKickstandSnapshot,
  );
  const raftSettingsSnapshot = React.useSyncExternalStore(subscribeToRaftStore, getRaftSettings, getRaftSettings);
  // The rail's View entry reads and writes this, so the rail and the scene agree
  // on the mode without either owning it.
  const supportDisplaySettings = React.useSyncExternalStore(subscribeToSupportSettings, getSupportDisplaySettings, getSupportDisplaySettings);
  const bracePlacementSnapshot = React.useSyncExternalStore(
    bracePlacementStore.subscribe,
    bracePlacementStore.getSnapshot,
    bracePlacementStore.getSnapshot,
  );

  React.useEffect(() => {
    supportDragTransactionIdRef.current = supportDragTransactionId;
  }, [supportDragTransactionId]);

  const clearSupportSyncFallbackTimeout = React.useCallback(() => {
    if (typeof window === 'undefined') return;
    if (supportSyncFallbackTimeoutRef.current !== null) {
      window.clearTimeout(supportSyncFallbackTimeoutRef.current);
      supportSyncFallbackTimeoutRef.current = null;
    }
  }, []);

  const finalizeSupportDragSyncTransaction = React.useCallback((transactionId?: number) => {
    if (
      transactionId !== undefined
      && pendingSupportDragSyncRef.current
      && pendingSupportDragSyncRef.current.transactionId !== transactionId
    ) {
      return;
    }

    pendingSupportDragSyncRef.current = null;
    clearSupportSyncFallbackTimeout();
    setHoldSupportDragDeltaUntilSupportSync(false);
  }, [clearSupportSyncFallbackTimeout]);

  const beginSupportDragSyncTransaction = React.useCallback((
    expectedModelTransforms: Array<{ modelId: string; transform: ModelTransform }>,
    commitResult: TransformStoreCommitResult,
  ) => {
    const nextTransactionId = supportDragTransactionIdRef.current + 1;
    supportDragTransactionIdRef.current = nextTransactionId;
    setSupportDragTransactionId(nextTransactionId);

    const expectedModelTransformKeys = new Map<string, string>();
    expectedModelTransforms.forEach(({ modelId, transform }) => {
      expectedModelTransformKeys.set(modelId, createModelTransformKey(modelId, transform));
    });

    const expectedSupportStoreVersion = supportStoreVersionRef.current + (commitResult.supportsChanged ? 1 : 0);
    const expectedKickstandStoreVersion = kickstandStoreVersionRef.current + (commitResult.kickstandsChanged ? 1 : 0);
    const needsHold = (
      expectedModelTransformKeys.size > 0
      || expectedSupportStoreVersion > supportStoreVersionRef.current
      || expectedKickstandStoreVersion > kickstandStoreVersionRef.current
    );

    if (!needsHold) {
      finalizeSupportDragSyncTransaction();
      return;
    }

    pendingSupportDragSyncRef.current = {
      transactionId: nextTransactionId,
      expectedModelTransformKeys,
      expectedSupportStoreVersion,
      expectedKickstandStoreVersion,
    };
    setHoldSupportDragDeltaUntilSupportSync(true);

    if (typeof window !== 'undefined') {
      clearSupportSyncFallbackTimeout();
      const requiresSupportSync = commitResult.supportsChanged || commitResult.kickstandsChanged;
      const fallbackMs = requiresSupportSync
        ? Math.max(SUPPORT_DRAG_HOLD_FALLBACK_MS, 520)
        : SUPPORT_DRAG_HOLD_FALLBACK_MS;
      supportSyncFallbackTimeoutRef.current = window.setTimeout(() => {
        finalizeSupportDragSyncTransaction(nextTransactionId);
      }, fallbackMs);
    }
  }, [clearSupportSyncFallbackTimeout, finalizeSupportDragSyncTransaction]);

  React.useEffect(() => {
    return () => {
      clearSupportSyncFallbackTimeout();
    };
  }, [clearSupportSyncFallbackTimeout]);

  React.useEffect(() => {
    transformDebugTimelineRef.current.supportStoreUpdatedAt = {
      perfMs: performance.now(),
      epochMs: Date.now(),
    };
    supportStoreVersionRef.current += 1;
  }, [supportStateSnapshot]);

  React.useEffect(() => {
    transformDebugTimelineRef.current.kickstandStoreUpdatedAt = {
      perfMs: performance.now(),
      epochMs: Date.now(),
    };
    kickstandStoreVersionRef.current += 1;
  }, [kickstandStateSnapshot]);

  React.useEffect(() => {
    if (!holdSupportDragDeltaUntilSupportSync) return;

    const pendingTransaction = pendingSupportDragSyncRef.current;
    if (!pendingTransaction) {
      finalizeSupportDragSyncTransaction();
      return;
    }

    if (supportDragTransactionId < pendingTransaction.transactionId) return;

    const modelsById = new Map(scene.models.map((model) => [model.id, model]));
    const modelTransformsSynced = Array.from(pendingTransaction.expectedModelTransformKeys.entries()).every(
      ([modelId, expectedTransformKey]) => {
        const model = modelsById.get(modelId);
        if (!model) return false;
        return createModelTransformKey(modelId, model.transform) === expectedTransformKey;
      },
    );
    if (!modelTransformsSynced) return;

    if (supportStoreVersionRef.current < pendingTransaction.expectedSupportStoreVersion) return;
    if (kickstandStoreVersionRef.current < pendingTransaction.expectedKickstandStoreVersion) return;

    finalizeSupportDragSyncTransaction(pendingTransaction.transactionId);
  }, [
    finalizeSupportDragSyncTransaction,
    holdSupportDragDeltaUntilSupportSync,
    kickstandStateSnapshot,
    scene.models,
    supportDragTransactionId,
    supportStateSnapshot,
  ]);

  React.useEffect(() => {
    const activeModel = scene.models.find((m) => m.id === scene.activeModelId);
    if (!activeModel) {
      activeModelStoreTransformKeyRef.current = null;
      return;
    }

    const t = activeModel.transform;
    const key = createModelTransformKey(activeModel.id, t);

    if (activeModelStoreTransformKeyRef.current === key) return;
    activeModelStoreTransformKeyRef.current = key;
    transformDebugTimelineRef.current.activeModelStoreObservedAt = {
      perfMs: performance.now(),
      epochMs: Date.now(),
    };
  }, [scene.activeModelId, scene.models]);

  React.useEffect(() => {
    if (!isTransformDebugOverlayOpen) return;

    const intervalId = window.setInterval(() => {
      setTransformDebugTick((prev) => prev + 1);
    }, 120);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [isTransformDebugOverlayOpen]);

  React.useEffect(() => {
    const handleShaftHover = (evt: Event) => {
      const detail = (evt as CustomEvent<{ segmentId?: string | null; point?: { x: number; y: number; z: number } | null }>).detail;
      const nextSegmentId = detail?.segmentId ?? null;
      const nextPoint = detail?.point ?? null;

      const prev = supportShaftHoverDebugRef.current;
      if (
        prev.segmentId === nextSegmentId
        && prev.point?.x === nextPoint?.x
        && prev.point?.y === nextPoint?.y
        && prev.point?.z === nextPoint?.z
      ) {
        return;
      }
      const next = { segmentId: nextSegmentId, point: nextPoint };
      supportShaftHoverDebugRef.current = next;
      setSupportShaftHoverDebug(next);
    };

    const handleShaftLeave = (evt: Event) => {
      const detail = (evt as CustomEvent<{ segmentId?: string | null }>).detail;
      const prev = supportShaftHoverDebugRef.current;
      if (!detail?.segmentId || prev.segmentId === detail.segmentId) {
        if (prev.segmentId === null && prev.point === null) return;
        const next = { segmentId: null, point: null };
        supportShaftHoverDebugRef.current = next;
        setSupportShaftHoverDebug(next);
      }
    };

    window.addEventListener('shaft-hover', handleShaftHover as EventListener);
    window.addEventListener('shaft-leave', handleShaftLeave as EventListener);
    return () => {
      window.removeEventListener('shaft-hover', handleShaftHover as EventListener);
      window.removeEventListener('shaft-leave', handleShaftLeave as EventListener);
    };
  }, []);

  // Read on the overlay's own tick, inside the effect: most of it comes from refs the
  // transform pipeline writes, and reading those in render would keep Home out of the
  // React Compiler.
  const [transformDebugStats, setTransformDebugStats] = React.useState<TransformDebugStats | null>(null);
  React.useEffect(() => {
    if (!isTransformDebugOverlayOpen) return;
    const readTransformDebugStats = () => {
      const activeModel = scene.models.find((m) => m.id === scene.activeModelId) ?? null;
      const storeTransform = activeModel?.transform ?? null;
      const liveTransform = transformMgr.transform;

      const posDelta = storeTransform
        ? liveTransform.position.distanceTo(storeTransform.position)
        : 0;
      const rotDelta = storeTransform
        ? Math.max(
          Math.abs(liveTransform.rotation.x - storeTransform.rotation.x),
          Math.abs(liveTransform.rotation.y - storeTransform.rotation.y),
          Math.abs(liveTransform.rotation.z - storeTransform.rotation.z),
        )
        : 0;
      const scaleDelta = storeTransform
        ? liveTransform.scale.distanceTo(storeTransform.scale)
        : 0;

      const dragGroup = supportDragGroupRef.current;
      let dragGroupPos: THREE.Vector3 | null = null;
      let dragGroupScale: THREE.Vector3 | null = null;
      if (dragGroup) {
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        dragGroup.matrix.decompose(pos, quat, scale);
        dragGroupPos = pos;
        dragGroupScale = scale;
      }

      const timeline = transformDebugTimelineRef.current;
      const pendingHistory = pendingTransformHistoryRef.current;
      const historyDebug = transformHistoryDebugRef.current;

      setTransformDebugStats({
        activeModel,
        storeTransform,
        liveTransform,
        posDelta,
        rotDelta,
        scaleDelta,
        dragGroupAutoUpdate: dragGroup?.matrixAutoUpdate ?? null,
        dragGroupPos,
        dragGroupScale,
        timeline: {
          lastOperation: timeline.lastOperation,
          dragReleasedAt: timeline.dragReleasedAt,
          liveCalculatedAt: timeline.liveCalculatedAt,
          storeUpdateStartedAt: timeline.storeUpdateStartedAt,
          storeUpdatedAt: timeline.storeUpdatedAt,
          supportStoreUpdatedAt: timeline.supportStoreUpdatedAt,
          kickstandStoreUpdatedAt: timeline.kickstandStoreUpdatedAt,
          activeModelStoreObservedAt: timeline.activeModelStoreObservedAt,
          nowPerfMs: performance.now(),
        },
        historyCommit: {
          pendingModelId: pendingHistory?.modelId ?? null,
          pendingDescription: pendingHistory?.description ? _(pendingHistory.description) : null,
          pendingHasAfter: Boolean(pendingHistory?.after),
          pendingBeforeRotation: pendingHistory
            ? {
                x: pendingHistory.before.rotation.x,
                y: pendingHistory.before.rotation.y,
                z: pendingHistory.before.rotation.z,
              }
            : null,
          pendingAfterRotation: pendingHistory?.after
            ? {
                x: pendingHistory.after.rotation.x,
                y: pendingHistory.after.rotation.y,
                z: pendingHistory.after.rotation.z,
              }
            : null,
          commitRequested: transformHistoryCommitRequestedRef.current,
          commitNonce: transformHistoryCommitNonceRef.current,
          pendingResync: pendingHistoryTransformResyncRef.current,
          suppressNextPersistence: suppressNextTransformPersistenceRef.current,
          skipToken: skipNextTransformEndCommitRef.current,
          pendingRotateGizmoModelId: pendingRotateGizmoCommitRef.current?.modelId ?? null,
          lastResult: historyDebug.lastResult,
          lastReason: historyDebug.lastReason,
          lastModelId: historyDebug.lastModelId,
          lastDescription: historyDebug.lastDescription ? _(historyDebug.lastDescription) : null,
          lastExpectedNonce: historyDebug.lastExpectedNonce,
          lastScheduledNonce: historyDebug.lastScheduledNonce,
          lastUndoCountBefore: historyDebug.lastUndoCountBefore,
          lastUndoCountAfter: historyDebug.lastUndoCountAfter,
          lastPushApplied: historyDebug.lastPushApplied,
          lastAt: historyDebug.lastAt,
        },
        supportCounts: countSupportCollections(supportStateSnapshot),
      });
    };
    readTransformDebugStats();
    const intervalId = window.setInterval(readTransformDebugStats, 120);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [_, isTransformDebugOverlayOpen, scene.activeModelId, scene.models, supportStateSnapshot, transformMgr.transform]);

  const supportDebugStats = React.useMemo(() => {
    const snapTarget = bracePlacementSnapshot.snapTarget;
    const preview = bracePlacementSnapshot.preview;
    const hoveredSegmentId = supportShaftHoverDebug.segmentId;
    const snappedSegmentId = snapTarget?.kind === 'shaft' ? (snapTarget.segmentId ?? null) : null;
    const hoveredVsSnapMismatch = Boolean(
      hoveredSegmentId
      && snappedSegmentId
      && hoveredSegmentId !== snappedSegmentId,
    );

    const supportRendererDebug = (typeof window !== 'undefined')
      ? ((window as any).__supportRendererDebug as {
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
        hoveredSupportModelId?: string | null;
        hoveredSupportOwnedByActiveModel?: boolean | null;
        marqueeHoveredSupportId?: string | null;
        rawHoveredCategory?: string | null;
        rawHoveredId?: string | null;
        hoveredCategoryForVisual?: string | null;
        hoveredIdForVisual?: string | null;
      } | undefined)
      : undefined;

    const nowEpoch = Date.now();
    const knotGuardUntil = supportRendererDebug?.knotGizmoGuardUntil ?? 0;
    const knotGuardRemainingMs = Math.max(0, knotGuardUntil - nowEpoch);
    const knotOnlyGuardRemainingMs = Math.max(0, (supportRendererDebug?.knotOnlyGuardUntil ?? 0) - nowEpoch);
    const jointOnlyGuardRemainingMs = Math.max(0, (supportRendererDebug?.jointOnlyGuardUntil ?? 0) - nowEpoch);

    return {
      hoveredCategory: supportRendererDebug?.rawHoveredCategory ?? null,
      hoveredId: supportRendererDebug?.rawHoveredId ?? null,
      shaftHoveredSegmentId: hoveredSegmentId,
      shaftHoverPoint: supportShaftHoverDebug.point,
      braceAltActive: bracePlacementSnapshot.altActive,
      braceStage: bracePlacementSnapshot.stage,
      braceStartKind: bracePlacementSnapshot.start?.kind ?? null,
      braceStartSegmentId: bracePlacementSnapshot.start?.kind === 'shaft'
        ? (bracePlacementSnapshot.start.segmentId ?? null)
        : null,
      braceSnapKind: snapTarget?.kind ?? null,
      braceSnapSegmentId: snappedSegmentId,
      braceSnapPrimitiveId: snapTarget?.entityId ?? null,
      previewStart: preview?.start ?? null,
      previewEnd: preview?.end ?? null,
      hoveredVsSnapMismatch,

      supportInteractionSuppressed: !!supportRendererDebug?.supportInteractionSuppressed,
      disableSelectionAndHover: !!supportRendererDebug?.disableSelectionAndHover,
      gizmoInteractionLockActive: !!supportRendererDebug?.gizmoInteractionLockActive,
      knotGizmoDragging: !!supportRendererDebug?.knotGizmoDragging,
      jointGizmoDragging: !!supportRendererDebug?.jointGizmoDragging,
      knotGuardRemainingMs,
      knotOnlyGuardRemainingMs,
      jointOnlyGuardRemainingMs,
      immediateModelHoverId: supportRendererDebug?.immediateModelHoverId ?? null,
      externalHoverModelId: supportRendererDebug?.externalHoverModelId ?? null,
      effectiveHoverModelId: supportRendererDebug?.effectiveHoverModelId ?? null,
      sceneHoveredSupportId: supportRendererDebug?.sceneHoveredSupportId ?? null,
      // Ownership of the hovered support: which model it is bound to, and
      // whether that is the model currently active. This is the association the
      // import bridge establishes (payload modelId -> every support's modelId);
      // nothing else in the UI surfaces it.
      hoveredSupportModelId: getModelIdForSupportEntityId(supportRendererDebug?.sceneHoveredSupportId),
      hoveredSupportOwnedByActiveModel: (() => {
        const owner = getModelIdForSupportEntityId(supportRendererDebug?.sceneHoveredSupportId);
        return owner ? owner === scene.activeModelId : null;
      })(),
      marqueeHoveredSupportId: supportRendererDebug?.marqueeHoveredSupportId ?? null,
      rawHoveredCategory: supportRendererDebug?.rawHoveredCategory ?? null,
      rawHoveredId: supportRendererDebug?.rawHoveredId ?? null,
      hoveredCategoryForVisual: supportRendererDebug?.hoveredCategoryForVisual ?? null,
      hoveredIdForVisual: supportRendererDebug?.hoveredIdForVisual ?? null,
    };
  }, [bracePlacementSnapshot, scene.activeModelId, supportShaftHoverDebug.point, supportShaftHoverDebug.segmentId, transformDebugTick]);

  // Reads the live stores directly: Home's subscribed snapshot is an empty
  // stub in support mode (trackSupportCollectionsInHome), so counting from it
  // would silently report zero exactly where orient needs the truth. In
  // prepare mode the stub mirrors the store, so existing callers are unaffected.
  // Summed over every modelId-bearing collection, so a model carrying only one
  // type still reports its supports.
  const getSupportPrimitiveCountForModel = React.useCallback((modelId: string | null | undefined) => {
    if (!modelId) return 0;

    const supportIds = getSupportsForModel(getSupportSnapshot(), modelId);
    return MODEL_ID_COLLECTION_KEYS.reduce((total, key) => total + supportIds[key].length, 0);
  }, []);

  /**
   * Asks before a transform that would invalidate supports. `modelIds` defaults to the active
   * model; a selection edit passes the whole selection, so the prompt counts, and the
   * confirmation deletes, the supports of every model it is about to change.
   */
  const requestDestructiveTransformSupportDeletion = React.useCallback((
    operationLabel: string,
    modelIds?: readonly string[],
  ) => {
    if (scene.mode !== 'prepare') return true;
    const targetIds = modelIds ?? (scene.activeModelId ? [scene.activeModelId] : []);
    if (targetIds.length === 0) return true;
    if (pendingDestructiveTransform) return false;

    const supportedIds = targetIds.filter((modelId) => getSupportPrimitiveCountForModel(modelId) > 0);
    if (supportedIds.length === 0) return true;
    const supportCount = supportedIds.reduce((total, modelId) => total + getSupportPrimitiveCountForModel(modelId), 0);

    const firstModel = scene.models.find((model) => model.id === supportedIds[0]);
    setPendingDestructiveTransform({
      modelIds: supportedIds,
      modelName: supportedIds.length === 1
        ? (firstModel?.name ?? supportedIds[0]).trim()
        : formatSelectedModelCount(_, supportedIds.length),
      supportCount,
      operationLabel,
    });
    return false;
  }, [_, getSupportPrimitiveCountForModel, pendingDestructiveTransform, scene.activeModelId, scene.mode, scene.models]);

  const requestDestructiveTransformSupportDeletionWithContinuation = React.useCallback((
    operationLabel: string,
    onContinue: () => void,
  ) => {
    const proceedImmediately = requestDestructiveTransformSupportDeletion(operationLabel);
    if (proceedImmediately) {
      pendingDestructiveTransformContinueRef.current = null;
      return true;
    }

    pendingDestructiveTransformContinueRef.current = onContinue;
    return false;
  }, [requestDestructiveTransformSupportDeletion]);

  const requestOrientSupportDeletionWithContinuation = React.useCallback((onContinue: () => void) => {
    // Unlike the prepare-mode destructive transforms, orient always forces the
    // dialog when placed supports would be invalidated by the rotation.
    if (!scene.activeModelId) return true;
    if (pendingDestructiveTransform) return false;
    const supportCount = getSupportPrimitiveCountForModel(scene.activeModelId);
    if (supportCount <= 0) return true;
    setPendingDestructiveTransform({
      modelIds: [scene.activeModelId],
      modelName: (scene.activeModel?.name ?? scene.activeModelId).trim(),
      supportCount,
      operationLabel: 'Auto Orient',
    });
    pendingDestructiveTransformContinueRef.current = onContinue;
    return false;
  }, [getSupportPrimitiveCountForModel, pendingDestructiveTransform, scene]);

  // The scene-owned apply for the Auto Orientation panel, shared by whichever
  // mode hosts it: re-seat the model to the plate clearance after the rotation
  // (lift OR drop) so repeated orienting never drifts the model upward, and
  // record rotate + lift as one history entry.
  const handleApplyOrientation = React.useCallback((modelId: string, rotation: THREE.Euler) => {
    const activeModel = scene.activeModel;
    const current = activeModel?.transform;
    if (!activeModel || !current) return;
    const before = {
      position: current.position.clone(),
      rotation: current.rotation.clone(),
      scale: current.scale.clone(),
    };
    const after = {
      position: current.position.clone(),
      rotation,
      scale: current.scale.clone(),
    };
    // A new down-axis means new extents: reseat to the lift distance after
    // orientation — lift OR drop — so repeated orienting never drifts the model
    // upward. One history entry covers rotate + lift. This is an explicit
    // placement action, so it uses the tool's distance rather than the model's
    // own bottom.
    if (activeModel.id === modelId) {
      const lowestWorldZ = getModelLowestWorldZ({ id: modelId, geometry: activeModel.geometry, transform: after });
      after.position.z += transformMgr.liftDistance - lowestWorldZ;
    }
    scene.updateModelTransform(modelId, after);
    scene.commitModelTransformHistory(modelId, before, after, APPLY_ORIENTATION_SUGGESTION_LABEL);
  }, [scene, transformMgr.liftDistance]);

  const handleConfirmDestructiveTransform = React.useCallback(() => {
    const pending = pendingDestructiveTransform;
    if (!pending) return;

    scene.deleteSupportsForModels(
      pending.modelIds,
      pending.modelIds.length === 1
        ? deleteSupportsForModelLabel(pending.modelName)
        : deleteSupportsForModelsLabel(pending.modelIds.length),
    );

    setSupportRenderRefreshNonce((value) => value + 1);
    setGizmoResetNonce((value) => value + 1);
    setPendingDestructiveTransform(null);
    const continueAfterDeletion = pendingDestructiveTransformContinueRef.current;
    pendingDestructiveTransformContinueRef.current = null;
    continueAfterDeletion?.();
  }, [pendingDestructiveTransform, scene]);

  const handleCancelDestructiveTransform = React.useCallback(() => {
    pendingDestructiveTransformContinueRef.current = null;
    setPendingDestructiveTransform(null);
  }, []);

  React.useLayoutEffect(() => {
    const element = modelStatsCardContainerRef.current;
    if (!element) {
      setModelStatsBottomClearancePx(220);
      return;
    }

    const updateClearance = () => {
      const rect = element.getBoundingClientRect();
      const bottomMarginPx = 12; // bottom-3 (aligned with floating panel margin)
      const safetyGapPx = 14;
      const measured = Math.ceil(rect.height + bottomMarginPx + safetyGapPx);
      setModelStatsBottomClearancePx(Math.max(220, measured));
    };

    updateClearance();
    const observer = new ResizeObserver(() => {
      updateClearance();
    });

    observer.observe(element);
    return () => observer.disconnect();
  }, [scene.models.length]);
  const rightClickGestureRef = React.useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const suppressEditorContextMenuUntilRef = React.useRef(0);
  const cameraResumeTimeoutRef = React.useRef<number | null>(null);
  const backgroundWorkResumeTimeoutRef = React.useRef<number | null>(null);
  const { getHotkey } = useHotkeyConfig();
  const supportSpotlightHoldHotkey = getHotkey('SUPPORTS', 'TEMP_SPOTLIGHT_HOLD');

  // The menu reads the selection and the braces collection, so it subscribes to
  // those rather than to the snapshot object. The snapshot is rebuilt on every
  // store write, a support hover included, and this is the app root: the whole
  // page and the scene canvas re-rendered for a hover that changed neither. The
  // collections snapshot is identity-cached, so an edit still invalidates it.
  const supportMenuSelectedId = React.useSyncExternalStore(subscribeSupportState, getSelectedId, getSelectedId);
  const supportMenuSelectedCategory = React.useSyncExternalStore(subscribeSupportState, getSelectedCategory, getSelectedCategory);
  // Live in every workspace, including Support — where `supportStateSnapshot`
  // stays empty so the page does not follow every support edit. The menu and the
  // resin estimate are the two readers that need the collections there too.
  const liveSupportCollections = React.useSyncExternalStore(
    subscribeSupportState,
    getHomeSupportCollectionsSnapshot,
    getHomeSupportCollectionsSnapshot,
  );

  const supportMenuSelection = React.useMemo(() => {
    const selectedId = supportMenuSelectedId;
    return {
      selectedId,
      selectedCategory: supportMenuSelectedCategory,
      isBraceSelected: Boolean(selectedId && liveSupportCollections.braces[selectedId]),
    };
  }, [supportMenuSelectedId, supportMenuSelectedCategory, liveSupportCollections]);

  const supportsCanToggleCurve = React.useMemo(() => {
    if (scene.mode !== 'support') return false;
    if (supportMenuSelection.selectedCategory === 'segment' && supportMenuSelection.selectedId) return true;
    return supportMenuSelection.isBraceSelected;
  }, [scene.mode, supportMenuSelection.isBraceSelected, supportMenuSelection.selectedCategory, supportMenuSelection.selectedId]);

  // The same lookup the add-joint handler runs, so the menu item is offered
  // exactly when the action would succeed.
  const supportContextMenuSegmentOwner = React.useMemo(() => {
    // The lookup reads the support store itself. Naming the collections here is
    // what re-runs it after a support edit, the invalidation this memo needs.
    void liveSupportCollections;
    const segmentId = editorContextMenuSupportTarget?.segmentId;
    return segmentId ? findShaftOwnerOfSegment(segmentId) : null;
  }, [editorContextMenuSupportTarget?.segmentId, liveSupportCollections]);

  const supportsCanAddJoint = React.useMemo(() => {
    if (scene.mode !== 'support') return false;
    if (!editorContextMenuSupportTarget?.segmentId || !editorContextMenuSupportTarget.point) return false;
    return supportContextMenuSegmentOwner !== null;
  }, [editorContextMenuSupportTarget, scene.mode, supportContextMenuSegmentOwner]);

  const supportContextMenuItems = React.useMemo(() => {
    return [
      {
        id: 'supports-toggle-curve' as const,
        label: msg`Toggle curve`,
        icon: RefreshCw,
      },
      {
        id: 'supports-add-joint' as const,
        label: msg`Add joint`,
        icon: Plus,
      },
    ];
  }, []);

  const editorContextMenuTitle = scene.mode === 'support' ? _(msg`Supports`) : _(msg`Editor`);
  /**
   * Selected 3MF bodies. UI selection rather than scene state: a body is not a
   * model, and nothing outside the panel, the menu and the renderer reads it.
   */
  const [selectedBodies, setSelectedBodies] = React.useState<Array<{ modelId: string; bodyIndex: number }>>([]);
  const selectedBodyKeys = React.useMemo(
    () => selectedBodies.map((entry) => `${entry.modelId}#${entry.bodyIndex}`),
    [selectedBodies],
  );
  const liveSelectedBodies = React.useMemo(
    () => selectedBodies.filter((entry) => scene.models.some((model) => model.id === entry.modelId)),
    [scene.models, selectedBodies],
  );

  // A multi-tank machine can print a model in any resin one of its tanks holds; the
  // menu offers exactly those, in tank order.
  const multiTankMaterialChoices = React.useMemo(
    () => resolveTankMaterialProfiles(activePrinterProfile, profileState.materialProfiles),
    [activePrinterProfile, profileState.materialProfiles],
  );
  const editorContextMenuTargetIds = React.useMemo(() => resolveModelActionTargetIds({
    modelIds: scene.models.map((model) => model.id),
    selectedModelIds: scene.selectedModelIds,
    activeModelId: scene.activeModelId,
  }), [scene.activeModelId, scene.models, scene.selectedModelIds]);

  // Only a repair run from this menu offers "Auto-Repair Again" and the report: the import pass
  // repairs every model at load, so the report it leaves behind cannot be the signal.
  const editorContextMenuItems = React.useMemo(() => {
    if (scene.mode === 'support') {
      return supportContextMenuItems;
    }
    const repaired = !!scene.activeModelId
      && scene.manuallyRepairedModelIds.includes(scene.activeModelId);
    const items: EditorMenuItemDef[] = MENU_ITEMS.map((item) =>
      item.id === 'repair-menu' && 'children' in item
        ? {
            ...item,
            children: [
              { id: 'repair' as const, label: repaired ? msg`Repair Again` : msg`Auto-Repair`, icon: Wrench },
              // The second group only exists once there is a repair to undo or report on.
              ...(repaired
                ? [
                    { id: 'undo-repairs' as const, label: msg`Undo Repairs`, icon: Undo2, startsGroup: true },
                    { id: 'show-repair-report' as const, label: msg`Show Report`, icon: ClipboardList },
                  ]
                : []),
            ],
          }
        : item,
    );

    if (multiTankMaterialChoices.length === 0) return items;

    const targetModels = scene.models.filter((model) => editorContextMenuTargetIds.includes(model.id));
    const bodyTargets = liveSelectedBodies.filter((entry) => editorContextMenuTargetIds.includes(entry.modelId));
    const assignedIds = new Set(bodyTargets.length > 0
      ? bodyTargets.map((entry) => (
        targetModels.find((model) => model.id === entry.modelId)?.bodyMaterialProfileIds?.[entry.bodyIndex] ?? null
      ))
      : targetModels.map((model) => model.materialProfileId ?? null));
    const currentMaterialId = assignedIds.size === 1 ? [...assignedIds][0] : null;
    const materialMenu: EditorMenuItemDef = {
      id: 'material-menu',
      label: msg`Material`,
      icon: Palette,
      startsGroup: true,
      children: multiTankMaterialChoices.map((material) => ({
        id: `assign-material:${material.id}` as const,
        label: resolveMaterialFamilyNameLabel(material) ?? material.name,
        icon: Palette,
        checked: targetModels.length > 0 && currentMaterialId === material.id,
        disabled: editorContextMenuTargetIds.length === 0,
        iconBare: true,
        iconNode: material.color ? (
          <span
            className="h-3.5 w-3.5 rounded-[4px]"
            style={{
              background: material.color,
              boxShadow: 'inset 0 0 0 1px rgba(0, 0, 0, 0.35), 0 0 0 1px var(--border-subtle)',
            }}
          />
        ) : undefined,
      })),
    };

    const geometryIndex = items.findIndex((item) => item.id === 'geometry-menu');
    if (geometryIndex < 0) return [...items, materialMenu];
    return [...items.slice(0, geometryIndex + 1), materialMenu, ...items.slice(geometryIndex + 1)];
  }, [
    scene.mode,
    scene.activeModelId,
    scene.models,
    scene.manuallyRepairedModelIds,
    supportContextMenuItems,
    multiTankMaterialChoices,
    editorContextMenuTargetIds,
    liveSelectedBodies,
  ]);
  const editorContextMenuDisabledActions = React.useMemo(() => {
    if (scene.mode === 'support') {
      return [
        ...(!supportsCanToggleCurve ? (['supports-toggle-curve'] as const) : []),
        ...(!supportsCanAddJoint ? (['supports-add-joint'] as const) : []),
      ];
    }

    const activeModel = scene.activeModelId
      ? scene.models.find((m) => m.id === scene.activeModelId)
      : undefined;
    const canSplitSupports = !!activeModel?.geometry.meshDefects?.nativeRepairReport?.model_triangle_count;
    const canMergeSupports = scene.selectedModelIds.length === 2;

    const hasTargetModel = resolveModelActionTargetIds({
      modelIds: scene.models.map((model) => model.id),
      selectedModelIds: scene.selectedModelIds,
      activeModelId: scene.activeModelId,
    }).length > 0;
    const canLink = scene.selectedModelIds.length >= 2;
    const selectedOrActiveModels = scene.selectedModelIds.length > 0
      ? scene.models.filter((m) => scene.selectedModelIds.includes(m.id))
      : (scene.activeModelId ? scene.models.filter((m) => m.id === scene.activeModelId) : []);
    const canUnlink = selectedOrActiveModels.some((m) => !!m.linkGroupId);

    return [
      ...(!hasTargetModel ? (['delete'] as const) : []),
      ...(!scene.activeModelId ? (['cut', 'copy', 'repair'] as const) : []),
      ...(!hasTargetModel ? (['mark-as-support-geometry', 'mark-as-model-geometry'] as const) : []),
      ...(!canLink ? (['link-models'] as const) : []),
      ...(!canUnlink ? (['unlink-models'] as const) : []),
      ...(!scene.canPasteModel ? (['paste'] as const) : []),
      ...(!canSplitSupports ? (['split-supports'] as const) : []),
      ...(!canMergeSupports ? (['merge-supports'] as const) : []),
    ];
  }, [scene.activeModelId, scene.canPasteModel, scene.mode, scene.models, scene.selectedModelIds, supportsCanAddJoint, supportsCanToggleCurve]);




  const handleSlicingFinishedForPrinting = React.useCallback((payload: { totalLayers: number }) => {
    slicedPlates.runFinished(payload.totalLayers);
    setPrintingSelectedLayer(1);
    setPrintingDisplayedLayer(1);
    printingSelectedLayerRef.current = 1;
  }, [slicedPlates, printingSelectedLayerRef, setPrintingDisplayedLayer, setPrintingSelectedLayer]);

  const handleSliceRunStartedForPrinting = React.useCallback((context?: { plateId?: string }) => {
    // The bed being sliced, not the one being worked on: a batch slices one bed after another
    // while the workspace's active bed stays put, and clearing by the active bed wiped the entry
    // of a plate that had already been sliced.
    const slicedPlateId = context?.plateId ?? scene.activePlateId;

    setShouldAutoSliceOnExportEntry(false);
    slicedPlates.runStarted(slicedPlateId);
    setPrintingSelectedLayer(1);
    setPrintingDisplayedLayer(1);
    printingSelectedLayerRef.current = 1;
    setPrintingReadyPlateId(null);
  }, [scene.activePlateId, slicedPlates, printingSelectedLayerRef, setPrintingDisplayedLayer, setPrintingSelectedLayer]);

  useSlicedPlatePreviewLoading(slicedPlatesView, {
    activePlateId: scene.activePlateId,
    displayedLayer: printingDisplayedLayer,
    isPrinting: scene.mode === 'printing',
    // A multi-tank slice's preview is composed from its own per-tank images; the
    // format decoder's single layer image would be read and thrown away.
    nativePreviewEnabled: !(
      activePrinterProfile?.materialMode === 'multiTank'
      && Boolean(printingArtifact?.nativeTempPath)
    ),
  });

  const hasPrintingWorkspaceData = printingPreviewTotalLayers > 0 && printingArtifact !== null;

  /** Records one bed's slice, which is what the workspace and its read-ahead are built from. */
  const recordPrintingSlice = React.useCallback((
    artifact: SliceExportArtifact,
    context?: { plateId?: string; totalLayers?: number },
  ) => {
    slicedPlates.record(context?.plateId ?? scene.activePlateId, artifact, {
      totalLayers: context?.totalLayers,
      profileFingerprint: activeSliceProfileFingerprint,
    });
  }, [activeSliceProfileFingerprint, scene.activePlateId, slicedPlates]);

  /**
   * A batch's plate, recorded as soon as it is sliced.
   *
   * Nothing navigates here: the callbacks that walk the app into the printing workspace are the
   * batch's own, at the end. What this buys is the read-ahead — the workspace's previews for
   * this bed are read while the other plates are still slicing, so opening it finds them ready.
   */
  const handleSlicePlateSliced = React.useCallback((
    artifact: SliceExportArtifact,
    context: { plateId?: string; totalLayers: number; savedPath?: string },
  ) => {
    recordPrintingSlice(artifact, context);
  }, [recordPrintingSlice]);

  const handleSliceArtifactReady = React.useCallback((
    artifact: SliceExportArtifact,
    context?: { plateId?: string; totalLayers?: number; savedPath?: string; savedDirectory?: string },
  ) => {
    const plateId = context?.plateId ?? scene.activePlateId;
    recordPrintingSlice(artifact, context);
    setShowPrintingResliceModal(false);
    setPrintingSendStatusText(null);
    setPrintingSendProgress(0);
    setPrintingSendStageText(null);
    setPrintingUploadTelemetry(null);
    setPrintingReadyPlateId(null);
    setPrintingPrintNowBusy(false);
    if (printingUploadProcessingHandoffTimeoutRef.current !== null) {
      window.clearTimeout(printingUploadProcessingHandoffTimeoutRef.current);
      printingUploadProcessingHandoffTimeoutRef.current = null;
    }
    setPrintingUploadDialogOpen(false);
    setPrintingUploadDialogStage('uploading');
    setPrintingUploadDisplayProgress(0);
    setPrintingDeviceProcessingStartedAtMs(null);
    setPrintingDeviceProcessingElapsedSec(0);
    // Re-slice can swap preview sources; reset transform to avoid stale zoom/pan desync.
    setIsPrintingSettledCanvasReady(false);
    printingPreviewSettledRef.current = false;
    setIsPrintingPreviewSettled(false);
    setPrintingPreviewZoom(1);
    queuePrintingPreviewPan({ x: 0, y: 0 });
    setIsPrintingPreviewPanning(false);
    printingPreviewDragRef.current = null;
    if (printingPreviewSettleTimeoutRef.current !== null) {
      window.clearTimeout(printingPreviewSettleTimeoutRef.current);
      printingPreviewSettleTimeoutRef.current = null;
    }
    // If we re-sliced from printing mode, return there now
    if (shouldReturnToPrintingAfterSliceRef.current) {
      shouldReturnToPrintingAfterSliceRef.current = false;
      setShouldAutoSliceOnExportEntry(false);
      setMode('printing');
      return;
    }

    // Dispatch slice intent action with the fresh artifact
    const requestedIntent = sliceIntentRef.current;
    // A remembered 'file' or 'uvtools' intent must not survive a switch to a format that has
    // no file to write: it degrades to a plain hand-off instead of running a save that has
    // nothing to save.
    const intent: SliceIntent = (requestedIntent === 'file' || requestedIntent === 'uvtools') && !canExportSliceFile
      ? 'preview'
      : requestedIntent;
    setCompletedSliceIntent(intent);
    setCompletedSaveDestinationPath(null);
    // A batch writes several files into one folder, so the finished dialog names the folder
    // rather than whichever plate's file happened to be last.
    setCompletedSaveDirectory(context?.savedDirectory?.trim() || null);
    if (intent === 'upload' || intent === 'print') {
      pendingPostSliceActionRef.current = intent;
      setShouldAutoSliceOnExportEntry(false);
      setMode('printing');
    } else if (intent === 'preview') {
      // 'preview': navigate to printing workspace without saving or uploading.
      setShouldAutoSliceOnExportEntry(false);
      setMode('printing');
    } else {
      // 'file' or 'uvtools': write to pre-selected destination, then navigate to printing workspace.
      // The run writes to the path the pre-slice step chose, so a batch hands that path back
      // with its artifact: the pre-slice ref holds one path and is spent by the first plate,
      // and a later plate with no path would be saved again through a dialog.
      const destinationPath = context?.savedPath?.trim()
        || preSliceFileDestinationPathRef.current?.trim()
        || '';
      preSliceFileDestinationPathRef.current = null;

      const nativePathForIntent = artifact.nativeTempPath?.trim() || '';
      const normalizePathForCompare = (value: string) => value.replace(/\\/g, '/').toLowerCase();
      if (
        destinationPath
        && nativePathForIntent
        && normalizePathForCompare(destinationPath) === normalizePathForCompare(nativePathForIntent)
      ) {
        setCompletedSaveDestinationPath(destinationPath);

        // If intent is 'uvtools', show launching modal and fire UVTools
        if (intent === 'uvtools') {
          setUvToolsLaunchingPath(destinationPath);
          const uvToolsSettings = getSavedUvToolsSettings();
          const exePath = resolveUvToolsExecutablePath(uvToolsSettings);
          launchExternalProcess(exePath, destinationPath)
            .then(() => {
              setTimeout(() => setUvToolsLaunchingPath(null), 5000);
            })
            .catch((err) => {
              console.warn('[UVTools] Failed to launch UVTools:', err);
              setTimeout(() => setUvToolsLaunchingPath(null), 5000);
            });
        }

        setShouldAutoSliceOnExportEntry(false);
        setMode('printing');
        return;
      }

      const saveAndNavigate = async (a: SliceExportArtifact) => {
        let savedPath: string | null = null;

        if (destinationPath) {
          const written = await attemptAsync(async () => {
            const bytes = await readSliceArtifactBytes(a);
            if (!bytes) raise(new Error('No artifact bytes available for write.'));
            await writeBytesToNativePath(destinationPath, bytes);
          });
          if (written.ok) {
            savedPath = destinationPath;
          } else {
            console.warn('[Slicing] Failed writing pre-selected save path, falling back to save dialog.', written.error);
          }
        }

        if (!savedPath) {
          const nativePath = a.nativeTempPath?.trim() || '';
          if (nativePath) {
            const picked = await attemptAsync(() => savePrintArtifactPathWithNativeDialog(nativePath, a.outputName));
            if (picked.ok) savedPath = picked.value || a.outputName;
            else if (isCancelError(picked.error)) return;
          }
          if (!savedPath) {
            const picked = await attemptAsync(async () => {
              const bytes = await readSliceArtifactBytes(a);
              if (!bytes) raise(new Error('No artifact bytes'));
              return savePrintArtifactWithNativeDialog(bytes, a.outputName);
            });
            if (picked.ok) savedPath = picked.value || a.outputName;
            else if (isCancelError(picked.error)) return;
          }
          if (!savedPath && a.blob) {
            const url = URL.createObjectURL(a.blob);
            const anchor = document.createElement('a');
            anchor.href = url; anchor.download = a.outputName; anchor.rel = 'noopener'; anchor.style.display = 'none';
            document.body?.appendChild(anchor);
            anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            savedPath = a.outputName;
          }
        }

        if (savedPath) {
          setCompletedSaveDestinationPath(savedPath);

          // If intent is 'uvtools', show launching modal and fire UVTools
          if (intent === 'uvtools') {
            setUvToolsLaunchingPath(savedPath);
            const uvToolsSettings = getSavedUvToolsSettings();
            const exePath = resolveUvToolsExecutablePath(uvToolsSettings);
            launchExternalProcess(exePath, savedPath)
              .then(() => {
                setTimeout(() => setUvToolsLaunchingPath(null), 5000);
              })
              .catch((err) => {
                console.warn('[UVTools] Failed to launch UVTools:', err);
                setTimeout(() => setUvToolsLaunchingPath(null), 5000);
              });
          }
        }
        setShouldAutoSliceOnExportEntry(false);
        setMode('printing');
      };
      void saveAndNavigate(artifact);
    }
  }, [canExportSliceFile, recordPrintingSlice, scene, printingPreviewDragRef, printingPreviewSettleTimeoutRef, printingPreviewSettledRef, queuePrintingPreviewPan, setIsPrintingPreviewPanning, setIsPrintingPreviewSettled, setIsPrintingSettledCanvasReady, setMode, setPrintingPreviewZoom]);

  const handleSlicingBenchmarkComplete = React.useCallback((benchmark: SliceExportResult['benchmark']) => {
    setPrintingSlicingBenchmark(benchmark);
  }, []);

  React.useEffect(() => {
    if (completedSliceIntent !== 'file' || !completedSaveDestinationPath) {
      return;
    }

    const slicingTimeMs = printingSlicingBenchmark?.totalElapsedMs ?? null;
    if (slicingTimeMs === null || !Number.isFinite(slicingTimeMs)) {
      return;
    }

    setSliceCompletedModalData({
      // A batch names the folder it wrote to: several plates went into it, and the folder is
      // what the user needs to find them.
      filePath: completedSaveDirectory || completedSaveDestinationPath,
      slicingTimeMs,
    });
    setShowSliceCompletedModal(true);
  }, [completedSaveDestinationPath, completedSaveDirectory, completedSliceIntent, printingSlicingBenchmark?.totalElapsedMs]);

  /**
   * What the fast scrub preview draws: the bed being worked on, which is the one the
   * workspace shows the slice of, moved to the origin the way the slice itself is taken —
   * its models, and through `printingScrubSupportGroupRef` its supports and rafts.
   */
  const printingScrubScope = React.useMemo(
    () => scrubPreviewScope({ models: scene.models, frames: scene.plateFrames, plateId: scene.activePlateId }),
    [scene.activePlateId, scene.models, scene.plateFrames],
  );
  /**
   * The scrub preview gathers the plate's support meshes once and cuts those. It gathers
   * them again on a support edit, on another plate, and when a drag of the slider starts
   * or ends, which by then sees whatever the canvas has drawn since.
   */
  const printingScrubSupportVersion = `${supportRenderRefreshNonce}|${scene.activePlateId}|${isPrintingLayerScrubbing ? 'scrub' : 'still'}`;
  /** The canvas draws the plate's supports for the scrub preview only in the printing workspace. */
  const printingPlateSupports = React.useMemo(() => (scene.mode === 'printing'
    ? {
        groupRef: printingScrubSupportGroupRef,
        excludeModelIds: printingScrubScope.supportExcludeModelIds,
        offsetMm: printingScrubScope.offsetMm,
      }
    : null), [printingScrubScope, scene.mode]);

  /**
   * The scene shot a plate's file carries, framed on that plate.
   *
   * `captureExportThumbnailPng` renders the scene as it stands, framed on the bed being worked
   * on, so a batch would give every plate the same picture of plate 1. Handing it the bed's own
   * build volume frames that bed and, through the bounds filter, keeps the other beds' models
   * out of it.
   */
  const captureSliceThumbnailPng = React.useCallback(async (plateId?: string): Promise<Uint8Array | null> => {
    if (!plateId) return captureExportThumbnailPng();
    const frame = scene.plateFrames.find((candidate) => candidate.id === plateId);
    const bounds = plateVolumeBounds?.get(plateId) ?? null;
    if (!frame || !bounds) return captureExportThumbnailPng();
    return captureExportThumbnailPng(bounds);
  }, [captureExportThumbnailPng, plateVolumeBounds, scene.plateFrames]);

  const printingOutputSizeLabel = React.useMemo(() => {
    if (!printingArtifact) return '—';
    const bytes = Math.max(0, printingArtifact.byteSize);
    if (bytes < 1024) return fmt.quantity(bytes, 0, 'B');
    if (bytes < 1024 * 1024) return fmt.quantity(bytes / 1024, 1, 'KB');
    return fmt.quantity(bytes / (1024 * 1024), 2, 'MB');
  }, [printingArtifact, fmt]);

  const getOrComputeBaseResinMl = React.useCallback(async (model: (typeof scene.models)[number]): Promise<number | null> => {
    const inputs = resinVolumeGeometryInputs(model.geometry.geometry);
    if (!inputs) return null;
    const { position, index, cacheKey } = inputs;

    const cached = printingBaseResinMlCacheRef.current.get(cacheKey);
    if (cached !== undefined) return cached;

    const inFlight = printingInFlightBaseResinMlRef.current.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = computeModelBaseResinMl(position, index)
      .then((result) => {
        printingBaseResinMlCacheRef.current.set(cacheKey, result);
        printingInFlightBaseResinMlRef.current.delete(cacheKey);
        return result;
      })
      .catch(() => {
        printingInFlightBaseResinMlRef.current.delete(cacheKey);
        return null;
      });

    printingInFlightBaseResinMlRef.current.set(cacheKey, promise);
    return promise;
  }, []);

  // Support/raft aggregation runs in every workspace: the stats card reads the
  // estimate in Prepare and Support too, and gating it to Export counted the
  // models alone there, so the figure read low (#907). Base model volume
  // estimation runs in the background across active editing modes.
  const resinBuildVolumeBounds = React.useMemo(() => {
    if (!scene.view3dSettings.enabled) return null;

    const { minX, minY, maxX, maxY } = plateLocalRect({
      widthMm: scene.view3dSettings.widthMm,
      depthMm: scene.view3dSettings.depthMm,
      originMode: scene.view3dSettings.originMode,
    });

    return new THREE.Box3(
      new THREE.Vector3(minX, minY, 0),
      new THREE.Vector3(maxX, maxY, scene.view3dSettings.maxZMm),
    );
  }, [
    scene.view3dSettings.depthMm,
    scene.view3dSettings.enabled,
    scene.view3dSettings.maxZMm,
    scene.view3dSettings.originMode,
    scene.view3dSettings.widthMm,
  ]);

  const resinInBoundsModelIdSet = React.useMemo(() => {
    const visibleModels = scene.models.filter((model) => model.visible);
    if (visibleModels.length === 0) return new Set<string>();
    if (!resinBuildVolumeBounds) return new Set(visibleModels.map((model) => model.id));

    const BUILD_VOLUME_BOUNDS_EPS_MM = 0.01;
    const inBoundsModelIds = new Set<string>();

    for (const model of visibleModels) {
      // Use stored transform — bounds don't change on selection.
      // Previously depended on scene.activeModelId, causing recomputation
      // (including computePreciseModelWorldBounds, O(vertices)) on every click.
      const volume = volumeBoundsForModel(model) ?? resinBuildVolumeBounds;
      const approxBounds = computeApproxModelWorldBounds(model.geometry, model.transform);
      const bounds = isBoundsOutsideVolume(approxBounds, volume, BUILD_VOLUME_BOUNDS_EPS_MM)
        ? computePreciseModelWorldBounds(model.geometry, model.transform)
        : approxBounds;

      if (!isBoundsOutsideVolume(bounds, volume, BUILD_VOLUME_BOUNDS_EPS_MM)) {
        inBoundsModelIds.add(model.id);
      }
    }

    return inBoundsModelIds;
  }, [
    resinBuildVolumeBounds,
    scene.models,
    volumeBoundsForModel,
  ]);

  /**
   * Models that contribute to a slice. A model that only partly overlaps the
   * build volume keeps its closed surface; the raster crops the filled spans.
   * Exclusion is only for models with no overlap at all.
   */
  const sliceableModelIdSet = React.useMemo(() => {
    const visibleModels = scene.models.filter((model) => model.visible);
    if (visibleModels.length === 0) return new Set<string>();
    if (!resinBuildVolumeBounds) return new Set(visibleModels.map((model) => model.id));

    const BUILD_VOLUME_BOUNDS_EPS_MM = 0.01;
    const sliceableModelIds = new Set<string>();

    for (const model of visibleModels) {
      // The plate the model stands on is the volume that counts: any plate is a
      // valid build volume, so a model on the second one is not "outside" just
      // for being on the second one.
      const volume = volumeBoundsForModel(model) ?? resinBuildVolumeBounds;
      const approxBounds = computeApproxModelWorldBounds(model.geometry, model.transform);
      if (isBoundsDisjointFromVolume(approxBounds, volume, BUILD_VOLUME_BOUNDS_EPS_MM)) continue;
      // Rotated bounding boxes can overlap even when the actual mesh does not.
      const bounds = isBoundsOutsideVolume(approxBounds, volume, BUILD_VOLUME_BOUNDS_EPS_MM)
        ? computePreciseModelWorldBounds(model.geometry, model.transform)
        : approxBounds;
      if (!isBoundsDisjointFromVolume(bounds, volume, BUILD_VOLUME_BOUNDS_EPS_MM)) {
        sliceableModelIds.add(model.id);
      }
    }

    return sliceableModelIds;
  }, [
    resinBuildVolumeBounds,
    scene.models,
    volumeBoundsForModel,
  ]);

  const visibleResinModels = React.useMemo(() => {
    return scene.models.filter(
      (model) => model.visible && resinInBoundsModelIdSet.has(model.id) && activePlateModelIds.has(model.id),
    );
  }, [activePlateModelIds, resinInBoundsModelIdSet, scene.models]);

  /** Every plate's models, for the scene-wide total beside the per-plate estimate. */
  const sceneResinModels = React.useMemo(() => {
    return scene.models.filter((model) => model.visible && resinInBoundsModelIdSet.has(model.id));
  }, [resinInBoundsModelIdSet, scene.models]);
  const shouldEstimateResinInBackground = visibleResinModels.length > 0
    && (scene.mode !== 'printing' || !printingArtifact);

  const resinEstimateComputationSignature = React.useMemo(() => {
    if (visibleResinModels.length === 0) return '';
    // Stable signature — only changes when geometry or scale actually changes,
    // NOT when selection changes. Prevents the resin estimate useEffect from
    // firing extra state updates on every model click.
    const parts = visibleResinModels.map((model) => {
      const geometry = model.geometry.geometry;
      const positionAttr = geometry.getAttribute('position') as ({ version?: number; data?: { version?: number } } | null);
      const indexAttr = geometry.getIndex() as ({ version?: number } | null);

      const sourceKey = String(geometry.userData?.resinVolumeSourceKey ?? geometry.uuid);
      const positionVersion = positionAttr?.version ?? positionAttr?.data?.version ?? 0;
      const indexVersion = indexAttr?.version ?? 0;

      const sx = Math.abs(model.transform.scale.x || 1).toFixed(6);
      const sy = Math.abs(model.transform.scale.y || 1).toFixed(6);
      const sz = Math.abs(model.transform.scale.z || 1).toFixed(6);

      return `${model.id}:${sourceKey}:${positionVersion}:${indexVersion}:${sx}:${sy}:${sz}`;
    });

    parts.sort((a, b) => a.localeCompare(b));
    return parts.join('|');
  }, [visibleResinModels]);

  /** Visible models on the active plate: the raft is trimmed where they stand. */
  const activePlateVisibleModels = React.useMemo(
    () => scene.models.filter((model) => model.visible && activePlateModelIds.has(model.id)),
    [activePlateModelIds, scene.models],
  );

  // Deferred, not computed in render: the aggregation walks every support and
  // unions the raft footprint, and the Support workspace writes the forest on
  // every edit. The last figure stands until the new one lands, so the estimate
  // never flashes a supports-free number in between. Supports and raft belong to
  // the plate they print on, so the plate's figure and the scene's are two walks.
  const [supportAndRaftResinMl, setSupportAndRaftResinMl] = React.useState({ activePlate: 0, scene: 0 });
  React.useEffect(() => {
    let cancelled = false;
    const handle = window.setTimeout(() => {
      if (cancelled) return;
      const next = computePlateAndSceneSupportResinMl({
        supportState: liveSupportCollections,
        raftSettings: raftSettingsSnapshot,
        resinModelIds: resinInBoundsModelIdSet,
        activePlateModelIds,
        activePlateModels: activePlateVisibleModels,
        sceneModels: scene.models.filter((model) => model.visible),
      });
      setSupportAndRaftResinMl((previous) => (
        previous.activePlate === next.activePlate && previous.scene === next.scene ? previous : next
      ));
    }, SUPPORT_RESIN_ESTIMATE_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [
    activePlateModelIds,
    activePlateVisibleModels,
    liveSupportCollections,
    raftSettingsSnapshot,
    resinInBoundsModelIdSet,
    scene.models,
  ]);

  React.useEffect(() => {
    if (!shouldEstimateResinInBackground) return;

    const intervalId = window.setInterval(() => {
      setResinEstimateRefreshTick((previous) => previous + 1);
    }, RESIN_ESTIMATE_BACKGROUND_REFRESH_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [shouldEstimateResinInBackground]);

  React.useEffect(() => {
    let cancelled = false;

    if (!shouldEstimateResinInBackground) {
      if (sceneResinModels.length === 0) {
        lastCompletedResinEstimateSignatureRef.current = '';
        printingEstimatedResinMlRef.current = null;
        setPrintingEstimatedResinMl(null);
        setPrintingEstimatedResinTotalMl(null);
      }
      setIsPrintingEstimatedResinBusy(false);
      return () => {
        cancelled = true;
      };
    }

    const visibleModels = visibleResinModels;
    const compositeSignature = `${resinEstimateComputationSignature}::supports:${supportAndRaftResinMl.activePlate.toFixed(6)}/${supportAndRaftResinMl.scene.toFixed(6)}`;
    const hasChangedSinceLastSuccess = compositeSignature !== lastCompletedResinEstimateSignatureRef.current;
    const hadPriorValue = printingEstimatedResinMlRef.current != null;
    if (hadPriorValue && hasChangedSinceLastSuccess) {
      setIsPrintingEstimatedResinBusy(true);
    }

    const run = async () => {
      let totalMl = 0;
      let sceneTotalMl = 0;
      let found = false;

      // One pass over every plate's models: the active plate's share is the
      // per-plate figure, and the whole sum is the scene total beside it.
      for (const model of sceneResinModels) {
        if (cancelled) return;
        const baseMl = await getOrComputeBaseResinMl(model);
        if (cancelled) return;
        if (baseMl == null) continue;

        const contribution = scaleResinMl(baseMl, model.transform.scale);
        sceneTotalMl += contribution;
        if (activePlateModelIds.has(model.id)) totalMl += contribution;
        found = true;
      }

      if (cancelled) return;
      const totalWithSupports = totalMl + supportAndRaftResinMl.activePlate;
      const nextValue = found || totalWithSupports > 0 ? totalWithSupports : null;
      printingEstimatedResinMlRef.current = nextValue;
      setPrintingEstimatedResinMl(nextValue);
      const sceneTotalWithSupports = sceneTotalMl + supportAndRaftResinMl.scene;
      setPrintingEstimatedResinTotalMl(found || sceneTotalWithSupports > 0 ? sceneTotalWithSupports : null);
      lastCompletedResinEstimateSignatureRef.current = compositeSignature;
      setIsPrintingEstimatedResinBusy(false);
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [
    activePlateModelIds,
    getOrComputeBaseResinMl,
    resinEstimateComputationSignature,
    resinEstimateRefreshTick,
    sceneResinModels,
    shouldEstimateResinInBackground,
    supportAndRaftResinMl,
    visibleResinModels,
  ]);

  const estimatedVolumeMlLabel = React.useMemo(() => {
    const visible = scene.models.filter((model) => model.visible);
    if (visible.length === 0) return '—';
    // An empty plate is a real answer, not an unknown: it holds no resin. The
    // scene-wide row beside it still carries the whole figure.
    if (visibleResinModels.length === 0) return fmt.quantity(0, 2, 'ml');
    if (isPrintingEstimatedResinBusy && printingEstimatedResinMl == null) return 'Calculating…';
    if (printingEstimatedResinMl == null) return '—';
    return fmt.quantity(printingEstimatedResinMl, 2, 'ml');
  }, [isPrintingEstimatedResinBusy, printingEstimatedResinMl, scene.models, visibleResinModels.length, fmt]);



  /** The same figure for every plate, shown beside the per-plate one. */
  const estimatedResinTotalLabel = React.useMemo(() => {
    if (sceneResinModels.length === 0) return null;
    if (printingEstimatedResinTotalMl == null) return null;
    return fmt.quantity(printingEstimatedResinTotalMl, 2, 'ml');
  }, [printingEstimatedResinTotalMl, sceneResinModels.length, fmt]);

  const estimatedPrintTimeLabel = React.useMemo(() => {
    if (!activeMaterialProfile || printingPreviewTotalLayers <= 0) return '—';

    const totalLayers = printingPreviewTotalLayers;
    const bottomLayers = Math.max(0, Math.min(totalLayers, Math.round(activeMaterialProfile.bottomLayerCount)));
    const normalLayers = Math.max(0, totalLayers - bottomLayers);

    const liftSec = activeMaterialProfile.liftSpeedMmMin > 0
      ? (activeMaterialProfile.liftDistanceMm / activeMaterialProfile.liftSpeedMmMin) * 60
      : 0;
    const retractSec = activeMaterialProfile.retractSpeedMmMin > 0
      ? (activeMaterialProfile.liftDistanceMm / activeMaterialProfile.retractSpeedMmMin) * 60
      : 0;
    const travelSecPerLayer = Math.max(0, liftSec + retractSec);

    const totalSec = (
      bottomLayers * (activeMaterialProfile.bottomExposureSec + travelSecPerLayer)
      + normalLayers * (activeMaterialProfile.normalExposureSec + travelSecPerLayer)
    );

    return formatApproxPrintTimeLabel(_, totalSec);
  }, [_, activeMaterialProfile, printingPreviewTotalLayers]);

  // A network-only format still produces an artifact for the uploader, but the
  // file is not something the user can use: keep the download action hidden.
  const canDownloadPrintArtifact = Boolean(printingArtifact) && canExportSliceFile;
  const activeNetworkUiAdapter = React.useMemo(
    () => getProfileNetworkUiAdapter(activePrinterProfile?.networkSupport),
    // The registry, not just the mode string: a package installed this session
    // registers its adapter after the profile was written.
    [profileState, activePrinterProfile?.networkSupport],
  );
  const selectedSliceDeviceId = React.useMemo(() => {
    const directId = activePrinterProfile?.activeNetworkDeviceId?.trim();
    if (directId) return directId;

    const connectionIp = activePrinterProfile?.networkConnection?.ipAddress?.trim().toLowerCase() ?? '';
    if (!connectionIp) return null;

    const fleet = activePrinterProfile?.networkFleet ?? [];
    return fleet.find((device) => (device.ipAddress || '').trim().toLowerCase() === connectionIp)?.id ?? null;
  }, [
    activePrinterProfile?.activeNetworkDeviceId,
    activePrinterProfile?.networkConnection?.ipAddress,
    activePrinterProfile?.networkFleet,
  ]);
  const selectedSliceDeviceReachability = selectedSliceDeviceId
    ? (printerReachabilityByDeviceId[selectedSliceDeviceId] ?? null)
    : null;
  const shouldUseRemoteOfflineLayerHeight = Boolean(activeNetworkUiAdapter)
    && activeNetworkUiAdapter?.supportsRemoteMaterialProfiles !== false
    && (
      activePrinterProfile?.networkConnection?.connected !== true
      || selectedSliceDeviceReachability === false
    );
  const [remoteOfflineLayerHeightSnapshotMm, setRemoteOfflineLayerHeightSnapshotMm] = React.useState<number | null>(() => (
    readRemoteOfflineLayerHeightSnapshotMm()
  ));

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const updateSnapshot = () => {
      const next = readRemoteOfflineLayerHeightSnapshotMm();
      setRemoteOfflineLayerHeightSnapshotMm((previous) => (Object.is(previous, next) ? previous : next));
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === REMOTE_OFFLINE_LAYER_HEIGHT_GLOBAL_STORAGE_KEY) updateSnapshot();
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener(REMOTE_OFFLINE_LAYER_HEIGHT_CHANGED_EVENT, updateSnapshot);
    return () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener(REMOTE_OFFLINE_LAYER_HEIGHT_CHANGED_EVENT, updateSnapshot);
    };
  }, []);

  const remoteOfflineSlicedLayerHeightMm = React.useMemo(() => {
    if (!shouldUseRemoteOfflineLayerHeight) return null;
    return remoteOfflineLayerHeightSnapshotMm;
  }, [remoteOfflineLayerHeightSnapshotMm, shouldUseRemoteOfflineLayerHeight]);
  const remoteSelectedMaterialLayerHeightMm = React.useMemo(() => {
    if (!activeNetworkUiAdapter) return null;
    if (activeNetworkUiAdapter.supportsRemoteMaterialProfiles === false) return null;
    if (activePrinterProfile?.networkConnection?.connected !== true) return null;
    if (selectedSliceDeviceReachability === false) return null;

    const selectedMaterialId = activePrinterProfile?.networkConnection?.selectedMaterialId?.trim() ?? '';
    if (!selectedMaterialId) return null;

    const candidate = Number(activePrinterProfile?.networkConnection?.selectedMaterialLayerHeightMm);
    if (!Number.isFinite(candidate) || candidate <= 0) return null;
    return Math.max(0.001, candidate);
  }, [
    activeNetworkUiAdapter,
    activePrinterProfile?.networkConnection?.connected,
    activePrinterProfile?.networkConnection?.selectedMaterialId,
    activePrinterProfile?.networkConnection?.selectedMaterialLayerHeightMm,
    selectedSliceDeviceReachability,
  ]);
  const slicedLayerHeightMm = React.useMemo(() => {
    if (remoteOfflineSlicedLayerHeightMm != null) {
      return remoteOfflineSlicedLayerHeightMm;
    }
    if (remoteSelectedMaterialLayerHeightMm != null) {
      return remoteSelectedMaterialLayerHeightMm;
    }
    return Math.max(0.001, Number(activeMaterialProfile?.layerHeightMm ?? 0.05));
  }, [activeMaterialProfile?.layerHeightMm, remoteOfflineSlicedLayerHeightMm, remoteSelectedMaterialLayerHeightMm]);
  const crossSectionLayerHeightMm = slicedLayerHeightMm;
  const isLayerHeightMatch = React.useCallback((candidateLayerHeightMm: number | null | undefined) => {
    if (candidateLayerHeightMm == null) return false;
    return Math.abs(candidateLayerHeightMm - slicedLayerHeightMm) <= 0.0005;
  }, [slicedLayerHeightMm]);
  const connectedPrinterFleet = React.useMemo(() => {
    if (!activePrinterProfile || !activeNetworkUiAdapter) return [] as PrinterNetworkDevice[];
    return (activePrinterProfile.networkFleet ?? []).filter((device) => device.connected);
  }, [activeNetworkUiAdapter, activePrinterProfile]);
  const printableConnectedPrinterFleet = React.useMemo(() => {
    return connectedPrinterFleet;
  }, [connectedPrinterFleet]);
  const reachablePrintableConnectedPrinterFleet = React.useMemo(() => {
    return printableConnectedPrinterFleet.filter((device) => printerReachabilityByDeviceId[device.id] !== false);
  }, [printableConnectedPrinterFleet, printerReachabilityByDeviceId]);
  const selectedKnownPrinterDevice = React.useMemo(() => {
    const fleet = activePrinterProfile?.networkFleet ?? [];
    if (fleet.length === 0) return null;
    return fleet.find((device) => device.id === activePrinterProfile?.activeNetworkDeviceId)
      ?? fleet.find((device) => device.connected)
      ?? fleet[0]
      ?? null;
  }, [activePrinterProfile?.activeNetworkDeviceId, activePrinterProfile?.networkFleet]);
  const selectedPrinterProbeTarget = React.useMemo(() => {
    const host = (selectedKnownPrinterDevice?.ipAddress || activePrinterProfile?.network?.ipAddress || '').trim();
    if (!host) return null;
    return {
      host,
      port: selectedKnownPrinterDevice?.port || 80,
    };
  }, [activePrinterProfile?.network?.ipAddress, selectedKnownPrinterDevice?.ipAddress, selectedKnownPrinterDevice?.port]);

  // Printing-monitor domain (webcam/device/plates/upload/dashboard/debug/relay) — see usePrintingMonitorManager.
  const {
    printingTargetPickerOpen,
    setPrintingTargetPickerOpen,
    printingTargetPickerMode,
    setPrintingTargetPickerMode,
    printingTargetDeviceId,
    setPrintingTargetDeviceId,
    printingTargetMaterialId,
    setPrintingTargetMaterialId,
    printingTargetMaterialOptions,
    setPrintingTargetMaterialOptions,
    isPrintingTargetMaterialsLoading,
    setIsPrintingTargetMaterialsLoading,
    printingTargetMaterialError,
    setPrintingTargetMaterialError,
    printingTargetMaterialsCacheRef,
    printingMonitorSnapshot,
    setPrintingMonitorSnapshot,
    printingMonitorWebcamInfo,
    setPrintingMonitorWebcamInfo,
    printingMonitorRelayBaseWsUrl,
    setPrintingMonitorRelayBaseWsUrl,
    printingMonitorRelaySetupError,
    setPrintingMonitorRelaySetupError,
    printingMonitorRelayDebugTransport,
    setPrintingMonitorRelayDebugTransport,
    printingMonitorRelayReclaimDebug,
    setPrintingMonitorRelayReclaimDebug,
    isPrintingMonitorThumbnailLoaded,
    setIsPrintingMonitorThumbnailLoaded,
    printingMonitorThumbnailDisplayUrl,
    setPrintingMonitorThumbnailDisplayUrl,
    isPrintingMonitorWebcamLoaded,
    setIsPrintingMonitorWebcamLoaded,
    printingMonitorWebcamLoadError,
    setPrintingMonitorWebcamLoadError,
    printingMonitorWebcamAspectRatio,
    setPrintingMonitorWebcamAspectRatio,
    printingMonitorWebcamRefreshNonce,
    setPrintingMonitorWebcamRefreshNonce,
    isPrintingMonitorWebcamResetBusy,
    setIsPrintingMonitorWebcamResetBusy,
    isPrintingMonitorWebcamSnapshotSaving,
    setIsPrintingMonitorWebcamSnapshotSaving,
    printingMonitorWebcamExpanded,
    setPrintingMonitorWebcamExpanded,
    printingMonitorRecentPlates,
    setPrintingMonitorRecentPlates,
    isPrintingMonitorRecentPlatesLoading,
    setIsPrintingMonitorRecentPlatesLoading,
    printingMonitorRecentPlatesError,
    setPrintingMonitorRecentPlatesError,
    printingMonitorPlatesStoragePath,
    setPrintingMonitorPlatesStoragePath,
    printingMonitorSelectedPlateId,
    setPrintingMonitorSelectedPlateId,
    isPrintingMonitorPolling,
    setIsPrintingMonitorPolling,
    isPrintingMonitorStatusRequestInFlight,
    setIsPrintingMonitorStatusRequestInFlight,
    printingMonitorLastStatusSuccessAtMs,
    setPrintingMonitorLastStatusSuccessAtMs,
    printingMonitorNowEpochMs,
    setPrintingMonitorNowEpochMs,
    printingMonitorActionBusy,
    setPrintingMonitorActionBusy,
    printingMonitorControlPendingAction,
    setPrintingMonitorControlPendingAction,
    printingMonitorActionStatus,
    setPrintingMonitorActionStatus,
    printingMonitorPendingConfirmation,
    setPrintingMonitorPendingConfirmation,
    printingMonitorDeviceId,
    setPrintingMonitorDeviceId,
    printingMonitorViewMode,
    setPrintingMonitorViewMode,
    printingMonitorDashboardSnapshots,
    setPrintingMonitorDashboardSnapshots,
    isPrintingMonitorDashboardRefreshing,
    setIsPrintingMonitorDashboardRefreshing,
    isPrintingMonitorPrinterMenuOpen,
    setIsPrintingMonitorPrinterMenuOpen,
    isPrintingMonitorPrinterThumbnailFailed,
    setIsPrintingMonitorPrinterThumbnailFailed,
    printingMonitorModalOpen,
    setPrintingMonitorModalOpen,
    isPrintingMonitorDebugOpen,
    setIsPrintingMonitorDebugOpen,
    isPrintingMonitorRtspDebugOpen,
    setIsPrintingMonitorRtspDebugOpen,
    printingMonitorDebugCopyState,
    setPrintingMonitorDebugCopyState,
    printingMonitorLastFeatureToggleResponse,
    setPrintingMonitorLastFeatureToggleResponse,
    printingMonitorDebugState,
    setPrintingMonitorDebugState,
    printingMonitorPrinterMenuRef,
    printingMonitorWebcamViewportRef,
    printingMonitorThumbnailCacheRef,
    printingMonitorWebcamRequestInFlightRef,
    printingMonitorWebcamBusyUntilEpochMsRef,
    printingMonitorWebcamAutoPollBlockedRef,
    printingMonitorWebcamConsecutiveTimeoutsRef,
    printingMonitorRelayAutoRetryCountRef,
    printingMonitorRelayAutoRetryTimeoutRef,
    printingMonitorWebcamReadinessTokenRef,
    printingMonitorWebcamReadinessTimeoutRef,
    printingMonitorStartFocusDeviceIdRef,
    printingMonitorRecentPlatesRequestIdRef,
    printingMonitorRecentPlatesRef,
    printingMonitorSelectedPlateIdRef,
    printingMonitorRecentPlatesCacheRef,
    printingMonitorLeftColumnRef,
    printingMonitorWebcamSectionRef,
    printingMonitorWebcamFollowerHeightPxRef,
    monitorReachabilityInconclusiveCountsRef,
    selectedPrinterMonitorSnapshot,
    setSelectedPrinterMonitorSnapshot,
    printingMonitoringAdapter,
    printingTargetDevice,
    monitorSelectableDevices,
    dashboardMonitorDevices,
    dashboardOnlineMonitorDevices,
    monitoringDevice,
    monitoringDeviceId,
    monitoringDeviceHost,
    monitoringDevicePort,
    monitoringDeviceMainboardId,
    printingMonitorRecentPlatesCacheKey,
    printingTargetMaterialGroups,
    requiresRemoteMaterialSelectionForUpload,
    isPreSliceTargetPicker,
    printingMonitorPlateId,
    printingMonitorThumbnailUrl,
    printingMonitorThumbnailCacheKey,
    printingMonitorInlineWebcamUrl,
    printingMonitorRtspSourceUrl,
    printingMonitorIsDesktopRuntime,
    printingMonitorWebcamUrl,
    printingMonitorWebcamUsesRelayWs,
    printingMonitorRtspDebugSummary,
    printingMonitorHasCamera,
    printingMonitorUsesTwoColumnDetailLayout,
    printingMonitorModalWidthClass,
    printingMonitorWebcamStatusPresentation,
    printingMonitorWebcamDisplayPresentation,
    printingMonitorUiPolicy,
    printingMonitorBusyGraceMs,
    printingMonitorReachabilityMaxInconclusivePolls,
    printingMonitorSupportsWebcamStreamSlotReset,
    printingMonitorWebcamMaxConsecutiveTimeouts,
    printingMonitorWebcamTimeoutCooldownMs,
    printingMonitorWebcamFailureCooldownMs,
    printingMonitorWebcamCanResetStreamSlot,
    monitorWebcamRotationDeg,
    shouldSwapMonitorWebcamAspect,
    monitorWebcamTransform,
    printingMonitorCanExpandWebcam,
    printingMonitorDetailWebcamExpanded,
    monitorWebcamDisplayAspectRatio,
    printingMonitorStateTextNormalized,
    printingMonitorIsPauseTransition,
    printingMonitorIsCancelTransition,
    printingMonitorHasActivePrint,
    printingMonitorAnyActionBusy,
    printingMonitorCancelButtonAnimating,
    printingMonitorPauseButtonAnimating,
    printingMonitorPauseButtonDisabled,
    printingMonitorCancelButtonDisabled,
    printingMonitorEmergencyStopDisabled,
    printingMonitorDisplayProgressPct,
    printingMonitorDisplayCurrentLayer,
    printingMonitorDisplayTotalLayers,
    printingMonitorDisplayMaterialProfile,
    isPrintingMonitorSelectedPrinterOfflineRaw,
    isPrintingMonitorWithinSlowResponseGrace,
    printingMonitorSlowResponseGraceRemainingSec,
    shouldShowPrintingMonitorSlowResponseCard,
    isPrintingMonitorSelectedPrinterOffline,
    hasMonitorSelectableTarget,
    hasPrintingMonitorFleet,
    printingMonitorPrinterThumbnailSrc,
    printingMonitorHeaderUsesFleetLabelOrder,
    printingMonitorHeaderTopLabel,
    printingMonitorHeaderBottomLabel,
    printingMonitorHeaderTitle,
    showTopbarMonitorButton,
    refreshPrintingMonitorRecentPlates,
    handlePrintingMonitorStoragePathChange,
    cancelPrintingMonitorWebcamReadinessCheck,
    schedulePrintingMonitorMjpegReadinessCheck,
    triggerPrintingMonitorWebcamRetry,
    handleSavePrintingMonitorWebcamSnapshot,
    flushMonitors,
    handleResetPrintingMonitorWebcamStreamSlot,
    openPrintingMonitorForTargetDevice,
    executeStartMonitorRecentPlate,
    handleStartMonitorRecentPlate,
    executeDeleteMonitorRecentPlate,
    handleDeleteMonitorRecentPlate,
    executePrintingMonitorControlAction,
    executePrintingMonitorFeatureToggle,
    executePrintingMonitorSdcpDebugCommand,
    handlePrintingMonitorControlAction,
    printingMonitorDebugBundle,
    printingMonitorDebugPanels,
    handleCopyPrintingMonitorDebugBundle,
  } = usePrintingMonitorManager({
    activePrinterProfile,
    setPrintingMonitorError,
    printingReadyPlateId,
    setPrintingReadyPlateId,
    printerReachabilityByDeviceId,
    activeNetworkUiAdapter,
    slicedLayerHeightMm,
    isLayerHeightMatch,
    printableConnectedPrinterFleet,
    selectedPrinterProbeTarget,
  });

  const allReachabilityProbeTargets = React.useMemo(() => {
    const targets = new Map<string, PrinterReachabilityTarget>();

    for (const printer of profileState.printerProfiles) {
      if (!printer.networkSupport) continue;

      const adapter = getProfileMonitoringUiAdapter(printer.networkSupport);
      if (!adapter.available || !adapter.pluginId || !adapter.operations?.status) continue;

      const fleet = Array.isArray(printer.networkFleet) ? printer.networkFleet : [];
      if (fleet.length > 0) {
        for (const device of fleet) {
          const host = (device.ipAddress || '').trim();
          const id = (device.id || '').trim();
          if (!host || !id) continue;

          targets.set(id, {
            id,
            host,
            port: device.port || 80,
            pluginId: adapter.pluginId,
            operation: adapter.operations.status,
            adapter,
          });
        }
        continue;
      }

      const host = (printer.networkConnection?.ipAddress || printer.network?.ipAddress || '').trim();
      const id = (printer.activeNetworkDeviceId || printer.id || '').trim();
      if (!host || !id) continue;

      targets.set(id, {
        id,
        host,
        port: printer.networkConnection?.port || 80,
        pluginId: adapter.pluginId,
        operation: adapter.operations.status,
        adapter,
      });
    }

    return Array.from(targets.values());
  }, [profileState.printerProfiles]);


  React.useEffect(() => {
    if (allReachabilityProbeTargets.length === 0) return;

    let cancelled = false;
    let burstIntervalId: number | null = null;
    let steadyIntervalId: number | null = null;
    let burstTransitionTimeoutId: number | null = null;

    const pollAllReachability = async () => {
      const entries = await Promise.all(
        allReachabilityProbeTargets.map(probePrinterReachability),
      );

      if (cancelled) return;

      const nextMap = { ...getPrinterReachabilitySnapshot() };
      for (const [deviceId, reachable] of entries) {
        nextMap[deviceId] = reachable;
      }

      setPrinterReachabilityMap(nextMap);
    };

    void pollAllReachability();

    burstIntervalId = window.setInterval(() => {
      void pollAllReachability();
    }, 2000);

    burstTransitionTimeoutId = window.setTimeout(() => {
      if (cancelled) return;
      if (burstIntervalId != null) {
        window.clearInterval(burstIntervalId);
        burstIntervalId = null;
      }

      steadyIntervalId = window.setInterval(() => {
        void pollAllReachability();
      }, 15_000);
    }, 12_000);

    return () => {
      cancelled = true;
      if (burstIntervalId != null) {
        window.clearInterval(burstIntervalId);
      }
      if (steadyIntervalId != null) {
        window.clearInterval(steadyIntervalId);
      }
      if (burstTransitionTimeoutId != null) {
        window.clearTimeout(burstTransitionTimeoutId);
      }
    };
  }, [allReachabilityProbeTargets]);

  const sendToPrinterTargetName = printingTargetDevice?.displayName || printingTargetDevice?.hostName || printingTargetDevice?.ipAddress || null;
  const shouldShowOfflineRemoteMaterialName = Boolean(
    activeNetworkUiAdapter
    && activeNetworkUiAdapter.supportsRemoteMaterialProfiles !== false
    && shouldUseRemoteOfflineLayerHeight,
  );
  const printingResinName = React.useMemo(() => {
    // A Multi-Tank print has no single resin: the sliced file carries one film per
    // tank, so the plate is not "in" any one material.
    if (activePrinterProfile?.materialMode === 'multiTank') {
      return _(msg({ message: 'Multi-Tank', comment: 'Material value for a printer whose resin is split across tanks.' }));
    }

    if (shouldShowOfflineRemoteMaterialName) {
      return 'N/A';
    }

    const targetName = printingTargetDevice?.selectedMaterialName?.trim();
    if (targetName && targetName.length > 0) return targetName;

    const selectedName = activePrinterProfile?.networkConnection?.selectedMaterialName?.trim();
    if (
      activeNetworkUiAdapter
      && activePrinterProfile?.networkConnection?.connected === true
      && selectedName
      && selectedName.length > 0
    ) {
      return selectedName;
    }

    const compositeLocalMaterialName = resolveCompositeMaterialLabel(activeMaterialProfile);

    return compositeLocalMaterialName ?? activeMaterialProfile?.name ?? _(msg`No resin selected`);
  }, [
    _,
    activeMaterialProfile,
    activeNetworkUiAdapter,
    activePrinterProfile?.materialMode,
    activePrinterProfile?.networkConnection?.connected,
    activePrinterProfile?.networkConnection?.selectedMaterialName,
    printingTargetDevice?.selectedMaterialName,
    shouldShowOfflineRemoteMaterialName,
  ]);
  const sendToPrinterButtonLabel = sendToPrinterTargetName
    ? formatUploadToLabel(_, sendToPrinterTargetName.length > 26 ? `${sendToPrinterTargetName.slice(0, 24)}…` : sendToPrinterTargetName)
    : _(msg`Send to Printer`);
  const canSendToPrinter = Boolean(
    printingArtifact
    && activeNetworkUiAdapter
    && printableConnectedPrinterFleet.length > 0,
  );
  // Whether the slicing panel can offer Slice & Upload / Slice & Print actions
  const canSliceAndUpload = Boolean(
    activeNetworkUiAdapter
    && reachablePrintableConnectedPrinterFleet.length > 0,
  );
  const canSliceAndPrint = canSliceAndUpload && Boolean(printingMonitoringAdapter.operations?.start);
  const suggestedSliceOutputFilename = React.useMemo(() => {
    const modelName = (scene.activeModel?.name ?? scene.models[0]?.name ?? '').trim();
    const base = (modelName || activePrinterProfile?.name || 'slice_export')
      .replace(/\.[^.]+$/, '')
      .replace(/[<>:"/\\|?*]+/g, '_')
      .replace(/\s+/g, '_');
    const ext = resolveOutputFileExtension(
      activePrinterProfile?.display.outputFormat,
      activePrinterProfile?.display.formatVersion,
    );
    return `${base || 'slice_export'}.${ext}`;
  }, [activePrinterProfile?.display.outputFormat, activePrinterProfile?.display.formatVersion, activePrinterProfile?.name, scene.activeModel?.name, scene.models]);
  const canPrintNow = Boolean(
    printingReadyPlateId
    && printingTargetDevice?.connected === true,
  );

  const handlePreSliceSceneSave = React.useCallback(async (): Promise<void> => {
    setIsPreSliceSceneSaveInProgress(true);
    try {
      await flushAutosave();
    } catch (error) {
      console.warn('[Slicing] Failed to flush autosave before slicing; continuing.', error);
    }
    setIsPreSliceSceneSaveInProgress(false);
  }, [flushAutosave]);

  const handleBeforeSliceStart = React.useCallback(async (
    intent: SliceIntent,
    options?: { destinationDirectory?: string; baseName?: string },
  ): Promise<boolean> => {
    if (shouldReturnToPrintingAfterSliceRef.current) {
      return true;
    }

    preSliceFileDestinationPathRef.current = null;
    preSliceUploadSelectionRef.current = null;

    if (intent === 'preview') {
      // Just slice — no preflight needed.
      return true;
    }

    if (intent === 'file' || intent === 'uvtools') {
      // No file capability, no save dialog: a stale intent is a no-op rather than a picker
      // for a file this format will never produce.
      if (!canExportSliceFile) return false;
      // Named for the plate it holds, as the slicer names it, and not for whichever model
      // happens to be selected.
      const extension = suggestedSliceOutputFilename.split('.').pop() ?? '';
      const baseName = sliceFileBaseName(options?.baseName ?? '')
        || suggestedSliceOutputFilename.replace(/\.[^.]+$/, '');

      // A batch has already asked for the folder: every plate's file goes into it, and nothing
      // asks again between beds.
      const destinationDirectory = options?.destinationDirectory?.trim();
      if (destinationDirectory) {
        preSliceFileDestinationPathRef.current = joinSliceOutputPath(destinationDirectory, baseName, extension);
        return true;
      }

      const suggestedName = extension ? `${baseName}.${extension}` : baseName;
      const picked = await attemptAsync(() => pickSavePathWithNativeDialog(suggestedName));
      if (!picked.ok) {
        if (isCancelError(picked.error)) {
          return false;
        }
        // If native picker isn't available (web runtime), keep current post-slice fallback behavior.
        console.warn('[Slicing] Pre-slice save picker unavailable; falling back to post-slice save flow.', picked.error);
        return true;
      }
      const destinationPath = picked.value;
      if (!destinationPath || destinationPath.trim().length === 0) {
        return false;
      }
      preSliceFileDestinationPathRef.current = destinationPath.trim();
      return true;
    }

    if (!activeNetworkUiAdapter || reachablePrintableConnectedPrinterFleet.length === 0) {
      setPrintingSendStatusText(_(msg`No online printer is available for upload.`));
      return false;
    }

    const shouldOpenTargetPicker = reachablePrintableConnectedPrinterFleet.length > 1 || requiresRemoteMaterialSelectionForUpload;
    if (shouldOpenTargetPicker) {
      setPrintingTargetPickerMode(intent === 'print' ? 'pre-slice-print' : 'pre-slice-upload');
      setPrintingTargetPickerOpen(true);
      const selection = await new Promise<{ deviceId: string; materialId?: string } | null>((resolve) => {
        preSliceTargetPickerResolverRef.current = resolve;
      });
      preSliceTargetPickerResolverRef.current = null;
      if (!selection) {
        preSliceUploadSelectionRef.current = null;
        return false;
      }
      preSliceUploadSelectionRef.current = selection;
    } else {
      const selectedTarget = (
        printingTargetDevice && printerReachabilityByDeviceId[printingTargetDevice.id] !== false
          ? printingTargetDevice
          : reachablePrintableConnectedPrinterFleet[0]
      ) ?? null;
      if (!selectedTarget) {
        setPrintingSendStatusText(_(msg`No online printer is available for upload.`));
        return false;
      }
      preSliceUploadSelectionRef.current = {
        deviceId: selectedTarget.id,
        materialId: requiresRemoteMaterialSelectionForUpload
          ? ((selectedTarget.selectedMaterialId ?? '').trim() || undefined)
          : undefined,
      };
    }

    if (intent === 'print') {
      setPreSlicePrintConfirmOpen(true);
      const confirmed = await new Promise<boolean>((resolve) => {
        preSlicePrintConfirmResolverRef.current = resolve;
      });
      preSlicePrintConfirmResolverRef.current = null;
      if (!confirmed) {
        preSliceUploadSelectionRef.current = null;
        return false;
      }
    }

    return true;
  }, [
    _,
    activeNetworkUiAdapter,
    canExportSliceFile,
    reachablePrintableConnectedPrinterFleet,
    printerReachabilityByDeviceId,
    printingTargetDevice,
    requiresRemoteMaterialSelectionForUpload,
    suggestedSliceOutputFilename,
    setPrintingTargetPickerMode,
    setPrintingTargetPickerOpen,
  ]);

  const printingDialogStageLabel = React.useMemo(() => {
    if (printingSendStageText && printingSendStageText.trim().length > 0) {
      return printingSendStageText;
    }

    switch (printingUploadDialogStage) {
      case 'uploading': return _(msg`Uploading to printer`);
      case 'processing': return _(msg`Processing on device`);
      case 'ready': return _(msg`Ready to print`);
      case 'starting': return _(msg`Starting print`);
      case 'started': return _(msg`Print started`);
      case 'failed': return _(msg`Upload failed`);
      default: return _(msg`Processing`);
    }
  }, [_, printingSendStageText, printingUploadDialogStage]);

  const printingDialogIsIndeterminate = printingUploadDialogStage === 'processing';
  const printingDialogProgressPercent = Math.max(0, Math.min(100, printingUploadDisplayProgress * 100));

  const printingProcessingElapsedLabel = React.useMemo(() => {
    return formatProcessingElapsedLabel(_, printingDeviceProcessingElapsedSec);
  }, [_, printingDeviceProcessingElapsedSec]);



  const selectedPrinterStateTextNormalized = React.useMemo(() => {
    return String(selectedPrinterMonitorSnapshot?.stateText ?? '').trim().toLowerCase();
  }, [selectedPrinterMonitorSnapshot?.stateText]);
  const selectedPrinterIsPauseTransition = React.useMemo(() => {
    return Boolean(
      selectedPrinterMonitorSnapshot?.pauseLatched
      || selectedPrinterStateTextNormalized === 'pausing',
    );
  }, [selectedPrinterMonitorSnapshot?.pauseLatched, selectedPrinterStateTextNormalized]);
  const selectedPrinterIsCancelTransition = React.useMemo(() => {
    return Boolean(
      selectedPrinterStateTextNormalized === 'canceling'
      || (selectedPrinterMonitorSnapshot?.cancelLatched && selectedPrinterStateTextNormalized !== 'idle'),
    );
  }, [selectedPrinterMonitorSnapshot?.cancelLatched, selectedPrinterStateTextNormalized]);
  const selectedPrinterHasActivePrint = React.useMemo(() => {
    return Boolean(
      selectedPrinterMonitorSnapshot?.isPrinting
      || selectedPrinterMonitorSnapshot?.isPaused
      || selectedPrinterIsCancelTransition
      || selectedPrinterIsPauseTransition
    );
  }, [
    selectedPrinterMonitorSnapshot?.isPaused,
    selectedPrinterMonitorSnapshot?.isPrinting,
    selectedPrinterIsCancelTransition,
    selectedPrinterIsPauseTransition,
  ]);
  const selectedPrinterHasPausedAlert = React.useMemo(() => {
    return Boolean(
      selectedPrinterMonitorSnapshot?.isPaused
      || selectedPrinterIsPauseTransition,
    );
  }, [selectedPrinterIsPauseTransition, selectedPrinterMonitorSnapshot?.isPaused]);
  // Remember what this render saw, adjusting state during render as React suggests for
  // information from previous renders: no effect, and no extra commit with a stale value.
  const topbarObservedPrinterId = selectedKnownPrinterDevice?.id;
  const topbarObservedPrinterReachability = topbarObservedPrinterId
    ? printerReachabilityByDeviceId[topbarObservedPrinterId]
    : undefined;
  const topbarObservedPrinterOffline = !topbarObservedPrinterId
    ? undefined
    : topbarObservedPrinterReachability === false || selectedKnownPrinterDevice?.connected !== true
      ? true
      : topbarObservedPrinterReachability === true
        ? false
        : undefined;
  if (
    topbarObservedPrinterId
    && topbarObservedPrinterOffline !== undefined
    && topbarPrinterOfflineCacheByDeviceId[topbarObservedPrinterId] !== topbarObservedPrinterOffline
  ) {
    setTopbarPrinterOfflineCacheByDeviceId({
      ...topbarPrinterOfflineCacheByDeviceId,
      [topbarObservedPrinterId]: topbarObservedPrinterOffline,
    });
  }
  const isTopbarSelectedPrinterOffline = React.useMemo(() => {
    const selectedHost = (selectedKnownPrinterDevice?.ipAddress || activePrinterProfile?.network?.ipAddress || '').trim();
    if (!selectedHost) return false;

    if (selectedKnownPrinterDevice) {
      const selectedReachability = printerReachabilityByDeviceId[selectedKnownPrinterDevice.id];
      if (selectedReachability === false) return true;
      if (selectedKnownPrinterDevice.connected !== true) return true;
      if (selectedReachability === true) return false;
      return topbarPrinterOfflineCacheByDeviceId[selectedKnownPrinterDevice.id] === true;
    }

    return activePrinterProfile?.networkConnection?.connected === false;
  }, [
    activePrinterProfile?.network?.ipAddress,
    activePrinterProfile?.networkConnection?.connected,
    printerReachabilityByDeviceId,
    selectedKnownPrinterDevice,
    topbarPrinterOfflineCacheByDeviceId,
  ]);





  // Best-effort background cleanup of stale DragonFruit temp artifacts from prior runs.
  React.useEffect(() => {
    void cleanupStalePrintTempArtifacts(3 * 24 * 60 * 60)
      .then((removed) => {
        if (removed > 0) {
          console.info(`[Printing] Cleaned up ${removed} stale temporary slice artifact(s).`);
        }
      })
      .catch((error) => {
        console.warn('[Printing] Failed to clean stale temp artifacts.', error);
      });
  }, []);

  // Delete previously-owned temp artifacts once replaced or cleared.
  React.useEffect(() => {
    const currentArtifactPath = printingArtifact?.nativeTempPath?.trim() || null;
    const currentPath = isDragonfruitTempArtifactPath(currentArtifactPath) ? currentArtifactPath : null;
    const previousPath = lastOwnedPrintTempPathRef.current;

    if (previousPath && previousPath !== currentPath) {
      void deletePrintTempArtifactPath(previousPath).catch((error) => {
        console.warn('[Printing] Failed to delete replaced temp artifact.', error);
      });
    }

    lastOwnedPrintTempPathRef.current = currentPath;
  }, [printingArtifact]);

  // Delete currently-owned temp artifact on page unmount.
  React.useEffect(() => {
    return () => {
      const path = lastOwnedPrintTempPathRef.current;
      if (path) {
        void deletePrintTempArtifactPath(path).catch(() => {});
      }
    };
  }, []);

  React.useEffect(() => {
    return () => {
      if (printingUploadProcessingHandoffTimeoutRef.current !== null) {
        window.clearTimeout(printingUploadProcessingHandoffTimeoutRef.current);
        printingUploadProcessingHandoffTimeoutRef.current = null;
      }

      if (preSliceTargetPickerResolverRef.current) {
        preSliceTargetPickerResolverRef.current(null);
        preSliceTargetPickerResolverRef.current = null;
      }
      if (preSlicePrintConfirmResolverRef.current) {
        preSlicePrintConfirmResolverRef.current(false);
        preSlicePrintConfirmResolverRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    if (!activePrinterProfile || !activeNetworkUiAdapter) {
      setPrintingTargetDeviceId(null);
      return;
    }

    if (printableConnectedPrinterFleet.length === 0) {
      setPrintingTargetDeviceId(null);
      return;
    }

    const activeFleetDeviceId = (activePrinterProfile.activeNetworkDeviceId ?? '').trim();
    if (
      activeFleetDeviceId
      && printableConnectedPrinterFleet.some((device) => device.id === activeFleetDeviceId)
      && printingTargetDeviceId !== activeFleetDeviceId
    ) {
      setPrintingTargetDeviceId(activeFleetDeviceId);
      return;
    }

    if (printingTargetDeviceId && printableConnectedPrinterFleet.some((device) => device.id === printingTargetDeviceId)) {
      return;
    }

    const reachableFleet = printableConnectedPrinterFleet.filter((device) => printerReachabilityByDeviceId[device.id] !== false);
    const preferredPool = reachableFleet.length > 0 ? reachableFleet : printableConnectedPrinterFleet;

    const fallbackTarget = preferredPool.find((device) => device.id === activePrinterProfile.activeNetworkDeviceId)
      ?? preferredPool[0]
      ?? null;
    if (fallbackTarget?.id) {
      setPrintingTargetDeviceId(fallbackTarget.id);
      if (fallbackTarget.id !== activePrinterProfile.activeNetworkDeviceId) {
        selectPrinterNetworkDevice(activePrinterProfile.id, fallbackTarget.id);
      }
    } else {
      setPrintingTargetDeviceId(null);
    }
  }, [activeNetworkUiAdapter, activePrinterProfile, printableConnectedPrinterFleet, printerReachabilityByDeviceId, printingTargetDeviceId]);

  React.useEffect(() => {
    if (!printingUploadDialogOpen || printingUploadDialogStage !== 'processing' || printingDeviceProcessingStartedAtMs == null) {
      setPrintingDeviceProcessingElapsedSec(0);
      return;
    }

    const updateElapsed = () => {
      setPrintingDeviceProcessingElapsedSec(Math.max(0, Math.floor((Date.now() - printingDeviceProcessingStartedAtMs) / 1000)));
    };

    updateElapsed();
    const id = window.setInterval(updateElapsed, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, [printingDeviceProcessingStartedAtMs, printingUploadDialogOpen, printingUploadDialogStage]);
















  // Flush webcam polling/circuit-breaker state on monitor close.

  // Manage printer monitor webcam lifecycle: disable when monitor closes.





  const handleDownloadPrintArtifact = React.useCallback(async () => {
    if (!printingArtifact) return;
    // A format with no file to keep has no download: the action is hidden, and any stale
    // caller stays a no-op rather than writing a file the format does not stand behind.
    if (!canExportSliceFile) return;

    const nativeTempPath = printingArtifact.nativeTempPath;

    if (nativeTempPath && nativeTempPath.trim().length > 0) {
      const saved = await attemptAsync(() => savePrintArtifactPathWithNativeDialog(nativeTempPath, printingArtifact.outputName));
      if (saved.ok) return;
      if (!isCancelError(saved.error)) {
        console.warn('[Printing] Native path save dialog failed, attempting byte fallback.', saved.error);
      }
    }

    const saved = await attemptAsync(async () => {
      const bytes = await readSliceArtifactBytes(printingArtifact);
      if (!bytes) {
        raise(new Error('No print artifact bytes available for download.'));
      }
      await savePrintArtifactWithNativeDialog(bytes, printingArtifact.outputName);
    });
    if (saved.ok) return;
    if (!isCancelError(saved.error)) {
      console.warn('[Printing] Native save dialog failed, falling back to browser download.', saved.error);
    }

    if (!printingArtifact.blob) {
      console.warn('[Printing] Browser fallback unavailable because artifact is disk-backed only.');
      return;
    }

    const objectUrl = URL.createObjectURL(printingArtifact.blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = printingArtifact.outputName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body?.appendChild(anchor);
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }, [canExportSliceFile, printingArtifact]);

  const performTopBarSaveScene = React.useCallback(async (options?: { nativePathOverride?: string | null }) => {
    // Captured before the save so a Save As can clean up the sidecar beside the
    // project the user just moved away from.
    const previousScenePath = activeSceneFilePath;
    const resolvedNativePath = options?.nativePathOverride !== undefined
      ? options.nativePathOverride
      : activeSceneFilePath;
    const resolvedSceneFilename = resolvedNativePath
      ? (getFileNameFromPath(resolvedNativePath).replace(/\.voxl$/i, '').trim() || 'Scene')
      : resolveEntirePlateExportBaseName(scene.models);

    // Capture a thumbnail from the live scene canvas — same path as the export panel.
    let exportThumbnailPng: Uint8Array | null = null;
    try {
      // Temporarily disable cross-section clipping while taking the scene thumbnail.
      setIsTemporarilyDisablingCrossSectionForThumbnail(true);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      const runCapture = exportThumbnailCaptureRunnerRef.current;
      if (runCapture) exportThumbnailPng = await runCapture();
    } catch {
      // Non-fatal: save proceeds without thumbnail.
    }
    setIsTemporarilyDisablingCrossSectionForThumbnail(false);

    const savedPath = await ExportManager.exportScene(
      null,
      supportsRef.current || null,
      {
        filename: resolvedSceneFilename,
        format: 'voxl',
        binary: true,
        separateFiles: false,
        includeRaft: false,
        includeSupports: true,
        includeModel: true,
      },
      buildSceneSaveContext(
        {
          models: scene.models,
          activeModelId: scene.activeModelId,
          selectedModelIds: scene.selectedModelIds,
          plates: scene.plates,
          activePlateId: scene.activePlateId,
          plateName: scene.plateName,
          printer: scene.voxlPrinterBundle ?? undefined,
          plateOrdering: scene.plateOrdering,
          plateOriginMode: scene.view3dSettings.originMode,
        },
        exportThumbnailPng,
      ),
      {
        nativePath: resolvedNativePath,
      },
    );
    const nextActiveScenePath = normalizeActiveVoxlScenePath(savedPath);
    if (nextActiveScenePath) {
      setActiveSceneFilePath(nextActiveScenePath);
      setLoadedSceneSaveSource({
        name: getFileNameFromPath(nextActiveScenePath),
        path: nextActiveScenePath,
      });
      // Once a scene has been successfully saved to a concrete VOXL path,
      // future Ctrl+S should keep saving in-place without prompting again.
      preferredOverwriteScenePathRef.current = nextActiveScenePath;

      // Save As moved the project. The recovery file beside the old one is now
      // an orphan that implies unsaved work which does not exist — and the new
      // sidecar is about to be written beside the new project. Safe to remove
      // here specifically because the save above succeeded.
      if (previousScenePath && previousScenePath !== nextActiveScenePath) {
        void deleteAutosaveSidecarForProject(previousScenePath).catch((error) => {
          console.warn('[SceneAutosave] Failed removing the sidecar beside the previous project.', error);
        });
      }
    }
    if (savedPath) {
      setExportSuccessToast({ id: Date.now(), path: savedPath });
      setIsExportSuccessToastVisible(true);
      if (exportSuccessToastFadeTimeoutRef.current !== null) {
        window.clearTimeout(exportSuccessToastFadeTimeoutRef.current);
      }
      exportSuccessToastFadeTimeoutRef.current = window.setTimeout(() => {
        setIsExportSuccessToastVisible(false);
        exportSuccessToastFadeTimeoutRef.current = null;
      }, 3800);

      // Manual save always writes the newest (3.1) layout, so the scene is now
      // 3.1 on disk — latch it so autosave keeps it there instead of trying to
      // preserve a stale inline format and downgrading it.
      setSceneFormatChunked(true);
      markSceneSaveBaseline();
      void clearAutosave();
    }

    return savedPath;
  }, [
    activeSceneFilePath,
    clearAutosave,
    exportSuccessToastFadeTimeoutRef,
    exportThumbnailCaptureRunnerRef,
    markSceneSaveBaseline,
    scene.activeModelId,
    scene.activePlateId,
    scene.models,
    scene.plateName,
    scene.plateOrdering,
    scene.plates,
    scene.selectedModelIds,
    scene.view3dSettings.originMode,
    scene.voxlPrinterBundle,
    setExportSuccessToast,
    setIsExportSuccessToastVisible,
  ]);

  const handleAutosaveRestore = React.useCallback(async () => {
    const recoverySnapshot = autosaveRecovery;
    setAutosaveRecovery(null);
    setNativePickerPreparationState({
      active: true,
      label: _(msg`Loading Scene…`),
      detail: _(msg`Reading autosaved scene…`),
      progress: null,
    });

    // Let React commit the modal dismissal/loading UI before native file IO begins.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    await withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        // Read exactly the payload discovery resolved — the sidecar beside the
        // project, or the generic location if that is where the tick fell back to.
        // The backend re-validates the path against its own candidate list.
        const bytes = await readAutosaveRecoveryBytes(recoverySnapshot?.voxlPath ?? null);
        const uint8 = new Uint8Array(bytes);
        if (uint8.byteLength === 0) {
          raise(new Error('Autosaved VOXL file is empty.'));
        }
        const file = new File([uint8], 'autosave.voxl', { type: 'application/octet-stream' });
        suppressSceneAutosave(60_000);
        setNativePickerPreparationState({
          active: false,
          label: '',
          detail: '',
          progress: null,
        });
        const restored = await importSceneFile(file, { suppressRecentTracking: true, suppressPlacementPrompt: true, suppressRepair: true });
        if (restored) {
          await clearAutosave();
        } else {
          setSceneSaveError({
            title: _(msg`Restore Failed`),
            message: _(msg`The autosaved recovery file is corrupted or unreadable.`),
            detail: _(msg`The scene importer rejected or could not parse the autosave data.`),
          });
          await clearAutosave();
        }
      });
      if (!outcome.ok) {
        const error = outcome.error;
        console.error('[Autosave] Failed to restore autosaved scene.', error);
        const errorMessage = error instanceof Error ? error.message : String(error);
        const isMissing = errorMessage.includes('No autosaved scene file found') || errorMessage.includes('does not exist');
        setSceneSaveError({
          title: _(msg`Restore Failed`),
          message: isMissing
            ? _(msg`The autosave recovery file could not be found.`)
            : _(msg`The autosaved recovery file is corrupted or unreadable.`),
          detail: errorMessage,
        });
        await clearAutosave();
      }
    }, () => {
      setNativePickerPreparationState({
        active: false,
        label: '',
        detail: '',
        progress: null,
      });
    });
  }, [autosaveRecovery, clearAutosave, importSceneFile, setSceneSaveError, _, setNativePickerPreparationState]);

  const handleAutosaveDiscard = React.useCallback(async () => {
    setAutosaveRecovery(null);
    await clearAutosave();
  }, [clearAutosave]);

  const queueTopBarSaveScene = React.useCallback((nativePathOverride?: string | null) => {
    queuedSceneSavePathOverrideRef.current = nativePathOverride;

    if (typeof window === 'undefined') {
      if (sceneSaveInFlightRef.current) {
        sceneSaveQueuedRef.current = true;
        setIsSceneSaveInProgress(true);
        return;
      }
      sceneSaveInFlightRef.current = true;
      setIsSceneSaveInProgress(true);
      const queuedNativePathOverride = queuedSceneSavePathOverrideRef.current;
      queuedSceneSavePathOverrideRef.current = undefined;
      void performTopBarSaveScene({ nativePathOverride: queuedNativePathOverride }).finally(() => {
        sceneSaveInFlightRef.current = false;
        setIsSceneSaveInProgress(sceneSaveQueuedRef.current);
      });
      return;
    }

    if (sceneSaveInFlightRef.current) {
      sceneSaveQueuedRef.current = true;
      setIsSceneSaveInProgress(true);
      return;
    }

    const runSaveTask = () => {
      if (sceneSaveInFlightRef.current) {
        sceneSaveQueuedRef.current = true;
        return;
      }

      sceneSaveInFlightRef.current = true;
      setIsSceneSaveInProgress(true);
      const queuedNativePathOverride = queuedSceneSavePathOverrideRef.current;
      queuedSceneSavePathOverrideRef.current = undefined;
      void performTopBarSaveScene({ nativePathOverride: queuedNativePathOverride })
        .catch((error) => {
          console.error('[SceneSave] Save operation failed.', error);
          // The 4 GiB ceiling is the case that must never be silent: without a
          // guard the writer wrapped its u32 offsets and wrote a file that
          // parsed and was wrong. The typed error carries the measured size and
          // the per-model breakdown, so the message can say what to remove.
          setSceneSaveError(
            error instanceof VoxlSizeLimitError
              ? {
                  title: _(msg`Scene is too large to save`),
                  message: error.userMessage,
                  detail: error.perModelBreakdown
                    .slice(0, 5)
                    .map((row) => formatCompressedModelSize(_, row.name, (row.compressedBytes / (1024 * 1024)).toFixed(0)))
                    .join('\n'),
                }
              : {
                  title: _(msg`Could not save the scene`),
                  message: error instanceof Error ? error.message : String(error),
                  detail: null,
                },
          );
        })
        .finally(() => {
          sceneSaveInFlightRef.current = false;
          if (sceneSaveQueuedRef.current) {
            sceneSaveQueuedRef.current = false;
            queueKickoff();
            setIsSceneSaveInProgress(true);
            return;
          }
          setIsSceneSaveInProgress(false);
        });
    };

    const queueKickoff = () => {
      if (sceneSaveKickoffTimerRef.current !== null) return;
      setIsSceneSaveInProgress(true);
      sceneSaveKickoffTimerRef.current = window.setTimeout(() => {
        sceneSaveKickoffTimerRef.current = null;
        runSaveTask();
      }, 0);
    };

    if (sceneSaveKickoffTimerRef.current !== null) {
      sceneSaveQueuedRef.current = true;
      return;
    }

    queueKickoff();
  }, [_, performTopBarSaveScene]);

  const resolveSceneSaveNativePath = React.useCallback(async (): Promise<{
    cancelled: boolean;
    nativePathOverride?: string | null;
  }> => {
    const loadedScenePath = normalizeActiveVoxlScenePath(
      activeSceneFilePath ?? loadedSceneSaveSource?.path ?? null,
    );
    const loadedSceneFileName = (() => {
      if (loadedSceneSaveSource && getFileExtension(loadedSceneSaveSource.name) === '.voxl') {
        return loadedSceneSaveSource.name;
      }
      if (loadedScenePath) {
        return getFileNameFromPath(loadedScenePath);
      }
      return null;
    })();

    if (!loadedSceneFileName) {
      return { cancelled: false, nativePathOverride: undefined };
    }

    // We know this came from a VOXL scene, but we cannot overwrite if the
    // originating native path is unavailable (e.g. recent-reopen blob cache).
    // In that case, skip the modal and go straight to Save As.
    if (!loadedScenePath) {
      preferredOverwriteScenePathRef.current = null;
      return { cancelled: false, nativePathOverride: null };
    }

    if (preferredOverwriteScenePathRef.current === loadedScenePath) {
      return { cancelled: false, nativePathOverride: loadedScenePath };
    }

    const choice = await promptSceneSaveChoice({
      fileName: loadedSceneFileName,
      scenePath: loadedScenePath,
    });
    if (choice === 'cancel') {
      return { cancelled: true };
    }

    if (choice === 'save_as') {
      preferredOverwriteScenePathRef.current = null;
      return { cancelled: false, nativePathOverride: null };
    }

    preferredOverwriteScenePathRef.current = loadedScenePath;
    return { cancelled: false, nativePathOverride: loadedScenePath };
  }, [activeSceneFilePath, loadedSceneSaveSource, promptSceneSaveChoice]);

  const saveCurrentSceneNow = React.useCallback(async (): Promise<boolean> => {
    const resolution = await resolveSceneSaveNativePath();
    if (resolution.cancelled) return false;

    const savedPath = await performTopBarSaveScene({
      nativePathOverride: resolution.nativePathOverride,
    });
    return Boolean(savedPath);
  }, [performTopBarSaveScene, resolveSceneSaveNativePath]);

  const handleTopBarSaveScene = React.useCallback(() => {
    void (async () => {
      const resolution = await resolveSceneSaveNativePath();
      if (resolution.cancelled) return;
      queueTopBarSaveScene(resolution.nativePathOverride);
    })();
  }, [queueTopBarSaveScene, resolveSceneSaveNativePath]);

  const handleTopBarSaveSceneAs = React.useCallback(() => {
    // Save As: always route through the native save dialog (a null override
    // suppresses any remembered path), skipping the overwrite/save-as choice
    // modal. A successful save re-points the scene's save target — and future
    // Ctrl+S overwrites — at the newly chosen file.
    queueTopBarSaveScene(null);
  }, [queueTopBarSaveScene]);

  React.useEffect(() => {
    if (scene.models.length !== 0) return;

    preferredOverwriteScenePathRef.current = null;
    setActiveSceneFilePath(null);
    setLoadedSceneSaveSource(null);
    setSceneFormatChunked(true);
    setShowCloseUnsavedChangesModal(false);
    setCloseUnsavedChangesBusy('none');
    setShowNewSceneUnsavedChangesModal(false);
    setNewSceneBusy('none');
    if (sceneSaveChoiceResolveRef.current) {
      sceneSaveChoiceResolveRef.current('cancel');
      sceneSaveChoiceResolveRef.current = null;
    }
    setShowSceneSaveChoiceModal(false);
    setSceneSaveChoiceFileName(null);
    setSceneSaveChoicePath(null);
    markSceneSaveBaseline();
  }, [markSceneSaveBaseline, scene.models.length]);

  React.useEffect(() => {
    return () => {
      if (sceneSaveKickoffTimerRef.current !== null) {
        window.clearTimeout(sceneSaveKickoffTimerRef.current);
        sceneSaveKickoffTimerRef.current = null;
      }
      sceneSaveQueuedRef.current = false;
      queuedSceneSavePathOverrideRef.current = undefined;
      preferredOverwriteScenePathRef.current = null;
      setIsSceneSaveInProgress(false);
    };
  }, []);

  React.useEffect(() => {
    if (!sceneAutosaveSettings.recoveryPromptEnabled) {
      setAutosaveRecovery(null);
      return;
    }
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    // Don't show recovery when the app was launched with a scene file (double-click VOXL etc.).
    // In that case DragonFruit is already in a loading state (pendingStartupSceneHandoff).
    if (pendingStartupSceneHandoff) {
      setAutosaveRecovery(null);
      return;
    }

    let cancelled = false;
    // Failures are non-fatal: no autosave recovery available.
    void attemptAsync(async () => {
      // If launched with a file, suppress recovery even if the pending flag wasn't yet set
      // when this effect first ran (race between launch-file fetch and recovery fetch).
      // Outside Tauri, or with invoke unavailable, this fails and falls through to the
      // normal recovery check.
      const launch = await attemptAsync(async () => {
        const core = await importTauriCore();
        return core.invoke<unknown[]>('get_launch_scene_files');
      });
      if (launch.ok && Array.isArray(launch.value) && launch.value.length > 0) {
        if (!cancelled) setAutosaveRecovery(null);
        return;
      }

      // Discovery, not a bare manifest read: the payload may be a sidecar
      // beside the project, the generic location, or a legacy `scene.voxl`
      // from before Ph0.1. `resolveAutosaveRecovery` validates that whichever
      // it finds actually exists and really is a VOXL file, so the prompt is
      // never offered for a payload that cannot be restored.
      const candidate = await resolveAutosaveRecovery();
      if (!cancelled && candidate && !candidate.clean) {
        // Re-check pending handoff after async fetch — it may have become pending while we were fetching.
        if (pendingStartupSceneHandoff) {
          setAutosaveRecovery(null);
          return;
        }
        setAutosaveRecovery({
          savedAt: candidate.savedAt ?? new Date().toISOString(),
          voxlPath: candidate.voxlPath,
          origin: candidate.origin,
        });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [sceneAutosaveSettings.recoveryPromptEnabled, pendingStartupSceneHandoff]);

  // If a launch file arrives after the recovery prompt is already shown, dismiss it
  // — the app is already loading a scene, so recovery would be a confusing fork.
  React.useEffect(() => {
    if (pendingStartupSceneHandoff && autosaveRecovery) {
      setAutosaveRecovery(null);
    }
  }, [pendingStartupSceneHandoff, autosaveRecovery]);

  const isDesktopRuntime = React.useCallback(() => {
    if (typeof window === 'undefined') return false;
    return window.location.protocol === 'tauri:'
      || window.location.protocol === 'file:'
      || window.location.hostname === 'tauri.localhost'
      || typeof (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined';
  }, []);

  const closeDesktopWindowNow = React.useCallback(async () => {
    if (!isDesktopRuntime()) return;

    allowProgrammaticWindowCloseRef.current = true;
    try {
      const { getCurrentWindow } = await importTauriWindow();
      await getCurrentWindow().close();
    } catch {
      allowProgrammaticWindowCloseRef.current = false;
    }
  }, [isDesktopRuntime]);

  /**
   * Clean exit. The recovery file is deleted **only** when there is nothing left
   * to recover.
   *
   * The unsaved-changes branch deliberately keeps the sidecar: a user who closes
   * the app and declines to save has still, on the next launch, a right to the
   * autosaved copy. Deleting it here would turn "don't save" into "destroy my
   * recovery too". `handleDiscardAndCloseProgram` retains it for the same
   * reason; `handleSaveAndCloseProgram` deletes it via `clearAutosave`, but only
   * after the save has actually succeeded.
   */
  const handleRequestProgramClose = React.useCallback(() => {
    if (hasUnsavedSceneChangesRef.current) {
      setShowCloseUnsavedChangesModal(true);
      return;
    }
    void (async () => {
      await clearAutosave();
      await closeDesktopWindowNow();
    })();
  }, [clearAutosave, closeDesktopWindowNow]);

  const handleDiscardAndCloseProgram = React.useCallback(() => {
    void (async () => {
      setCloseUnsavedChangesBusy('discard_and_close');
      await withCleanupAsync(async () => {
        setShowCloseUnsavedChangesModal(false);
        await closeDesktopWindowNow();
      }, () => {
        setCloseUnsavedChangesBusy('none');
      });
    })();
  }, [closeDesktopWindowNow]);

  const handleSaveAndCloseProgram = React.useCallback(() => {
    void (async () => {
      setCloseUnsavedChangesBusy('save_and_close');
      await withCleanupAsync(async () => {
          const outcome = await attemptAsync(async () => {
            const saved = await saveCurrentSceneNow();
            if (!saved) return;
            setShowCloseUnsavedChangesModal(false);
            await closeDesktopWindowNow();
          });
          if (!outcome.ok) {
            const error = outcome.error;
            console.error('[SceneSave] Save-and-close failed.', error);
          }
        }, () => {
        setCloseUnsavedChangesBusy('none');
      });
    })();
  }, [closeDesktopWindowNow, saveCurrentSceneNow]);

  /**
   * Start a fresh scene. Deleting every model is what the editor already treats
   * as "no scene": the empty-scene effect above drops the save target, the
   * autosave sidecar and the save baseline, and the viewport falls back to the
   * empty state. It goes through `deleteModels`, so the wipe is a single
   * undoable history entry rather than an unrecoverable one.
   */
  const startNewScene = React.useCallback(() => {
    const ids = scene.models.map((model) => model.id);
    if (ids.length === 0) return;
    void deleteModels(ids);
  }, [deleteModels, scene.models]);

  const handleRequestNewScene = React.useCallback(() => {
    if (hasUnsavedSceneChangesRef.current) {
      setShowNewSceneUnsavedChangesModal(true);
      return;
    }
    startNewScene();
  }, [startNewScene]);

  const handleDiscardAndNewScene = React.useCallback(() => {
    setNewSceneBusy('discard_and_new');
    withCleanup(() => {
      setShowNewSceneUnsavedChangesModal(false);
      startNewScene();
    }, () => {
      setNewSceneBusy('none');
    });
  }, [startNewScene]);

  const handleSaveAndNewScene = React.useCallback(() => {
    void (async () => {
      setNewSceneBusy('save_and_new');
      await withCleanupAsync(async () => {
          const outcome = await attemptAsync(async () => {
            const saved = await saveCurrentSceneNow();
            if (!saved) return;
            setShowNewSceneUnsavedChangesModal(false);
            startNewScene();
          });
          if (!outcome.ok) {
            const error = outcome.error;
            console.error('[SceneSave] Save-and-new-scene failed.', error);
          }
        }, () => {
        setNewSceneBusy('none');
      });
    })();
  }, [saveCurrentSceneNow, startNewScene]);

  // Web runtime only. The desktop build has its own close flow (the
  // onCloseRequested effect below), which can actually save rather than just
  // warn. Registering both is what produces Chromium's "Leave site?" prompt on
  // exit: wry never implemented the beforeunload panel, so this handler was
  // invisible under WebKitGTK/WKWebView, but CEF shows it — and it fires after
  // the user already chose Discard, because closeDesktopWindowNow() tears the
  // webview down with hasUnsavedSceneChangesRef still set.
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    if (isDesktopRuntime()) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedSceneChangesRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [isDesktopRuntime]);

  React.useEffect(() => {
    if (!isDesktopRuntime()) return;

    let unlisten: (() => void) | null = null;
    let disposed = false;

    // Failures are non-fatal in the web runtime or restricted capability mode.
    void attemptAsync(async () => {
      const { getCurrentWindow } = await importTauriWindow();
      const currentWindow = getCurrentWindow();
      unlisten = await currentWindow.onCloseRequested((event) => {
        if (allowProgrammaticWindowCloseRef.current) {
          allowProgrammaticWindowCloseRef.current = false;
          return;
        }

        if (!hasUnsavedSceneChangesRef.current) {
          // Clean exit with nothing outstanding: take the close over so the
          // recovery file is actually gone before the process ends. A
          // fire-and-forget delete here would race the window teardown and
          // leave a `_autosave.voxl` beside a fully-saved project.
          event.preventDefault();
          void (async () => {
            await clearAutosave();
            await closeDesktopWindowNow();
          })();
          return;
        }

        event.preventDefault();
        setShowCloseUnsavedChangesModal(true);
      });

      if (disposed && unlisten) {
        unlisten();
        unlisten = null;
      }
    });

    return () => {
      disposed = true;
      if (unlisten) {
        unlisten();
      }
    };
  }, [clearAutosave, closeDesktopWindowNow, isDesktopRuntime]);

  React.useEffect(() => {
    if (!isDesktopRuntime()) return;
    if (desktopWindowRevealRequestedRef.current) return;

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const revealWindow = async () => {
      try {
        const core = await importTauriCore();
        // Use reveal_main_window_command (show only, no set_focus) to avoid
        // triggering Windows' focus-stealing prevention error sound.
        await core.invoke('reveal_main_window_command');
      } catch (error) {
        if (!cancelled) {
          console.warn('[StartupWindow] Failed to reveal main window after startup.', error);
        }
      }
    };

    // Wait for the React tree to finish its initial paint before revealing.
    // Two RAF frames (~33ms) is not enough for this app's heavy component tree;
    // a short setTimeout gives the browser time to commit the first full frame.
    timerId = setTimeout(() => {
      if (!cancelled) {
        // Claim the reveal only once it actually fires: StrictMode runs this
        // effect, cleans it up and runs it again with refs intact, so a claim
        // taken up front would make the second run bail out and the splash
        // would never close.
        desktopWindowRevealRequestedRef.current = true;
        // Signal the splashscreen to fade out gracefully before revealing.
        importTauriEvent().then(({ emit }) => {
          emit('splash-fade-out').catch(() => {});
        });
        setTimeout(() => {
          if (!cancelled) void revealWindow();
        }, 180);
      }
    }, 350);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [isDesktopRuntime]);

  const performSendToPrinter = React.useCallback(async (targetDevice: PrinterNetworkDevice, selectedMaterialIdOverride?: string) => {
    if (!printingArtifact || !activePrinterProfile) return;
    if (!activeNetworkUiAdapter) return;
    const platesListOperation = printingMonitoringAdapter.operations?.platesList;
    if (!printingMonitoringAdapter.pluginId || !platesListOperation) return;

    const host = (targetDevice.ipAddress || activePrinterProfile.network?.ipAddress || '').trim();
    const port = targetDevice.port || 80;
    const requiresRemoteMaterialSelection = activeNetworkUiAdapter.supportsRemoteMaterialProfiles !== false;
    const selectedMaterialId = requiresRemoteMaterialSelection
      ? (selectedMaterialIdOverride ?? targetDevice.selectedMaterialId ?? '').trim()
      : ((selectedMaterialIdOverride ?? targetDevice.selectedMaterialId ?? '').trim() || '__local_profile__');
    if (!host) {
      setPrintingSendStatusText(_(msg`No printer IP address available for send operation.`));
      return;
    }
    if (requiresRemoteMaterialSelection && !selectedMaterialId) {
      setPrintingSendStatusText(_(msg`Select a matching material profile before upload.`));
      return;
    }
    if (requiresRemoteMaterialSelection && !selectedMaterialIdOverride && !isLayerHeightMatch(targetDevice.selectedMaterialLayerHeightMm ?? null)) {
      setPrintingSendStatusText(formatLayerHeightMismatch(_, slicedLayerHeightMm.toFixed(3)));
      return;
    }

    const isCancelRequested = () => printingSendCancelRequestedRef.current;
    const throwIfCanceled = () => {
      if (isCancelRequested()) {
        throw new Error('Upload canceled by user.');
      }
    };

    setPrintingTargetDeviceId(targetDevice.id);
    selectPrinterNetworkDevice(activePrinterProfile.id, targetDevice.id);

    if (requiresRemoteMaterialSelection) {
      const selectedMaterialOption = printingTargetMaterialOptions.find((material) => material.id === selectedMaterialId) ?? null;
      upsertPrinterNetworkDevice(
        activePrinterProfile.id,
        {
          id: targetDevice.id,
          ipAddress: targetDevice.ipAddress,
          selectedMaterialId,
          selectedMaterialName: selectedMaterialOption?.name ?? targetDevice.selectedMaterialName ?? selectedMaterialId,
          selectedMaterialLayerHeightMm: selectedMaterialOption?.layerHeightMm ?? targetDevice.selectedMaterialLayerHeightMm,
        },
        { select: true },
      );
    }

    setPrintingReadyPlateId(null);
  printingSendCancelRequestedRef.current = false;
    setPrintingSendBusy(true);
    setPrintingSendProgress(0.01);
    setPrintingUploadDisplayProgress(0.01);
    setPrintingSendStageText(_(msg`Uploading Print Job…`));
    setPrintingSendStatusText(_(msg`Uploading Print Job to Printer…`));
    setPrintingUploadTelemetry(null);
    setPrintingUploadDialogStage('uploading');
    setPrintingUploadDialogOpen(true);
    setPrintingDeviceProcessingStartedAtMs(null);
    setPrintingDeviceProcessingElapsedSec(0);

    await withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const nativeTempPath = printingArtifact.nativeTempPath?.trim() || '';
        const zipFilePath = nativeTempPath.length > 0 ? nativeTempPath : null;
        const zipBlob = printingArtifact.blob ?? null;
        throwIfCanceled();

        if (!zipBlob && !zipFilePath) {
          raise(new Error('No print artifact payload available for printer upload.'));
        }

        throwIfCanceled();

        const pathBase = printingArtifact.outputName.replace(/\.[^.]+$/i, '');
        const networkMode = (activeNetworkUiAdapter.mode || '').trim();
        if (!networkMode) {
          raise(new Error('No network mode available for printer upload.'));
        }
      
        // Build the printer host URL
        const hostUrl = `http://${host}${port && port !== 80 ? `:${port}` : ''}`;

        // Track upload progress and send via active plugin handler
        let resolvedPlateId: number | null = null;
      
        const uploadResult = await uploadPrintJobWithProgress({
          networkMode,
          hostUrl,
          zipBlob,
          zipFilePath,
          path: pathBase,
          profileId: selectedMaterialId,
          callbacks: {
            onProgress: (event: PluginUploadProgressEvent) => {
              if (isCancelRequested()) return;
              const progress = event.percentComplete / 100;
              const clampedProgress = Math.min(progress, 0.9999);
              if (printingUploadProcessingHandoffTimeoutRef.current !== null) {
                window.clearTimeout(printingUploadProcessingHandoffTimeoutRef.current);
                printingUploadProcessingHandoffTimeoutRef.current = null;
              }
              setPrintingSendProgress(clampedProgress);
              setPrintingUploadDisplayProgress(clampedProgress);
              setPrintingUploadTelemetry({
                speed: event.uploadSpeed,
                remaining: event.remainingTime,
                transferred: event.transferred,
              });
            },
            onStatusUpdate: (update) => {
              if (isCancelRequested()) return;
              if (update.stage === 'processing') {
                setPrintingSendProgress(1);
                setPrintingUploadDisplayProgress(1);
                if (printingUploadProcessingHandoffTimeoutRef.current !== null) {
                  window.clearTimeout(printingUploadProcessingHandoffTimeoutRef.current);
                }
                printingUploadProcessingHandoffTimeoutRef.current = window.setTimeout(() => {
                  printingUploadProcessingHandoffTimeoutRef.current = null;
                  setPrintingUploadDialogStage('processing');
                  setPrintingSendStageText(_(msg`Processing on device…`));
                  setPrintingSendStatusText(formatUploadCompleteProcessing(_, activeNetworkUiAdapter.displayName));
                  setPrintingUploadTelemetry(null);
                  setPrintingDeviceProcessingStartedAtMs(Date.now());
                }, 220);
              } else if (update.stage === 'error') {
                if (printingUploadProcessingHandoffTimeoutRef.current !== null) {
                  window.clearTimeout(printingUploadProcessingHandoffTimeoutRef.current);
                  printingUploadProcessingHandoffTimeoutRef.current = null;
                }
                setPrintingSendStatusText(formatSendFailed(_, update.error || update.message));
                setPrintingSendStageText(_(msg`Upload failed`));
                setPrintingUploadDialogStage('failed');
                setPrintingUploadTelemetry(null);
                setPrintingSendProgress(0);
                setPrintingUploadDisplayProgress(0);
              }
            },
            onComplete: (plateId) => {
              if (isCancelRequested()) return;
              resolvedPlateId = plateId;
            },
          },
        });

        throwIfCanceled();

        if (!uploadResult.ok) {
          raise(new Error('Upload failed on printer backend'));
        }

        const startedAt = Date.now();
        const timeoutMs = 10 * 60 * 1000;
        const pollMs = 1250;
        let metadataReady = false;
        let pollFailureCount = 0;

        while ((Date.now() - startedAt) < timeoutMs) {
          throwIfCanceled();
          // A cancel thrown inside the poll counts as a failed poll; the check after the
          // wait below is the one that ends the loop.
          const poll = await attemptAsync(async () => {
            const responseReady = await pluginNetworkFetch({
              pluginId: printingMonitoringAdapter.pluginId,
              operation: platesListOperation,
              ipAddress: host,
              port,
              plateId: resolvedPlateId,
              jobName: pathBase,
            });

            const readyPayload = await readJsonObject(responseReady);
            const matchedPlate = readyPayload?.matchedPlate as Record<string, unknown> | null | undefined;
            const matchedPlateId = Number(
              (matchedPlate as any)?.PlateID
              ?? (matchedPlate as any)?.plateId
              ?? (matchedPlate as any)?.plate_id
              ?? (matchedPlate as any)?.id,
            );
            if (!resolvedPlateId && Number.isFinite(matchedPlateId) && matchedPlateId > 0) {
              resolvedPlateId = matchedPlateId;
            }

            throwIfCanceled();

            return readyPayload?.metadataReady === true;
          });
          if (poll.ok) {
            metadataReady = poll.value;
            pollFailureCount = 0;

            if (metadataReady) {
              break;
            }
          } else {
            pollFailureCount += 1;
            if (pollFailureCount >= 6) {
              raise(new Error('Lost connection while waiting for device processing.'));
            }
          }

          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, pollMs);
          });

          throwIfCanceled();
        }

        if (resolvedPlateId) {
          setPrintingReadyPlateId(resolvedPlateId);
        }

        if (printingUploadProcessingHandoffTimeoutRef.current !== null) {
          window.clearTimeout(printingUploadProcessingHandoffTimeoutRef.current);
          printingUploadProcessingHandoffTimeoutRef.current = null;
        }

        if (metadataReady) {
          setPrintingSendProgress(1);
          setPrintingUploadDisplayProgress(1);
          setPrintingSendStageText(_(msg`Ready to print`));
          setPrintingUploadDialogStage('ready');
          setPrintingDeviceProcessingStartedAtMs(null);
          setPrintingUploadTelemetry(null);
          setPrintingSendStatusText(formatImportComplete(_, resolvedPlateId));
        } else {
          setPrintingSendProgress(1);
          setPrintingUploadDisplayProgress(1);
          setPrintingSendStageText(_(msg`Device still processing`));
          setPrintingUploadDialogStage('failed');
          setPrintingDeviceProcessingStartedAtMs(null);
          setPrintingUploadTelemetry(null);
          setPrintingSendStatusText(formatUploadStillProcessing(_, resolvedPlateId));
        }
      });
      if (!outcome.ok) {
        const error = outcome.error;
        if (printingUploadProcessingHandoffTimeoutRef.current !== null) {
          window.clearTimeout(printingUploadProcessingHandoffTimeoutRef.current);
          printingUploadProcessingHandoffTimeoutRef.current = null;
        }
        const message = error instanceof Error ? error.message : _(msg`Unknown error`);
        const canceled = printingSendCancelRequestedRef.current || /cancel|abort/i.test(message);
        if (canceled) {
          setPrintingSendStatusText(_(msg`Upload canceled. You can retry when ready.`));
          setPrintingSendStageText(_(msg`Upload canceled`));
        } else {
          setPrintingSendStatusText(formatSendFailed(_, message));
          setPrintingSendStageText(_(msg`Upload failed`));
        }
        setPrintingUploadDialogStage('failed');
        setPrintingDeviceProcessingStartedAtMs(null);
        setPrintingUploadTelemetry(null);
        setPrintingSendProgress(0);
        setPrintingUploadDisplayProgress(0);
      }
    }, () => {
      setPrintingSendBusy(false);
      printingSendCancelRequestedRef.current = false;
    });
  }, [
    _,
    activeNetworkUiAdapter,
    activePrinterProfile,
    isLayerHeightMatch,
    printingArtifact,
    printingMonitoringAdapter.operations,
    printingMonitoringAdapter.pluginId,
    printingTargetMaterialOptions,
    slicedLayerHeightMm,
    setPrintingTargetDeviceId,
  ]);

  const handleSendToPrinter = React.useCallback(async () => {
    if (!printingArtifact || !activePrinterProfile) return;
    if (!activeNetworkUiAdapter) return;
    if (printableConnectedPrinterFleet.length === 0) {
      setPrintingSendStatusText(_(msg`No connected printer is available for upload.`));
      return;
    }

    const selectedTarget = printingTargetDevice ?? printableConnectedPrinterFleet[0] ?? null;
    if (!selectedTarget) {
      setPrintingSendStatusText(_(msg`No connected printer is available for upload.`));
      return;
    }

    if (requiresRemoteMaterialSelectionForUpload && !isLayerHeightMatch(selectedTarget.selectedMaterialLayerHeightMm ?? null)) {
      setPrintingTargetPickerMode('post-slice');
      setPrintingTargetPickerOpen(true);
      return;
    }

    await performSendToPrinter(selectedTarget);
  }, [
    _,
    activeNetworkUiAdapter,
    activePrinterProfile,
    isLayerHeightMatch,
    performSendToPrinter,
    printableConnectedPrinterFleet,
    printingArtifact,
    printingTargetDevice,
    requiresRemoteMaterialSelectionForUpload,
    setPrintingTargetPickerMode,
    setPrintingTargetPickerOpen,
  ]);

  const handleCancelSendToPrinter = React.useCallback(() => {
    if (!printingSendBusy) return;

    printingSendCancelRequestedRef.current = true;
    setPrintingSendStageText(_(msg`Canceling upload…`));
    setPrintingSendStatusText(_(msg`Canceling upload…`));

    if (activeNetworkUiAdapter?.pluginId === 'athena') {
      void importAthenaNetwork()
        .then((mod) => {
          if (typeof mod.abortUpload === 'function') {
            mod.abortUpload();
          }
        })
        .catch(() => {
          // Ignore; cooperative cancellation checks still stop follow-up work.
        });
    }
  }, [_, activeNetworkUiAdapter?.pluginId, printingSendBusy]);

  const handlePrintNow = React.useCallback(async () => {
    if (!activePrinterProfile || !printingTargetDevice) return;
    const startOperation = printingMonitoringAdapter.operations?.start;
    if (!printingMonitoringAdapter.pluginId || !startOperation) return;
    if (printingTargetDevice.connected !== true) return;
    if (!printingReadyPlateId) return;

    const host = (printingTargetDevice.ipAddress || activePrinterProfile.network?.ipAddress || '').trim();
    const port = printingTargetDevice.port || 80;
    if (!host) {
      setPrintingSendStatusText(_(msg`No printer IP address available for Print Now.`));
      return;
    }

    setPrintingPrintNowBusy(true);
    setPrintingSendStageText(_(msg`Starting print…`));
    setPrintingUploadDialogStage('starting');
    setPrintingDeviceProcessingStartedAtMs(null);

    await withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const response = await pluginNetworkFetch({
          pluginId: printingMonitoringAdapter.pluginId,
          operation: startOperation,
          ipAddress: host,
          port,
          plateId: printingReadyPlateId,
        });

        const payload = await readJsonObject(response);
        if (response.ok && payload?.ok === true) {
          setPrintingSendStageText(_(msg`Print started`));
          setPrintingUploadDialogStage('started');
          setPrintingSendStatusText(formatPrintStarted(_, printingReadyPlateId));
          setPrintingUploadDialogOpen(false);
          openPrintingMonitorForTargetDevice(printingTargetDevice.id);
        } else {
          const reason = typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`;
          setPrintingSendStageText(_(msg`Start print failed`));
          setPrintingUploadDialogStage('failed');
          setPrintingSendStatusText(formatPrintStartFailed(_, reason));
        }
      });
      if (!outcome.ok) {
        const error = outcome.error;
        const message = error instanceof Error ? error.message : _(msg`Unknown error`);
        setPrintingSendStageText(_(msg`Start print failed`));
        setPrintingUploadDialogStage('failed');
        setPrintingSendStatusText(formatPrintStartFailed(_, message));
      }
    }, () => {
      setPrintingPrintNowBusy(false);
    });
  }, [_, activePrinterProfile, openPrintingMonitorForTargetDevice, printingMonitoringAdapter.operations, printingMonitoringAdapter.pluginId, printingReadyPlateId, printingTargetDevice]);









  const closeEditorContextMenu = React.useCallback(() => {
    setEditorContextMenuPos(null);
    setEditorContextMenuSupportTarget(null);
  }, []);

  const handleEditorContextMenu = React.useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    // Intentionally do not open here: some macOS/WebView paths emit contextmenu
    // on right-button press. We open on right-button release instead.
  }, []);

  const handleModelListContextMenu = React.useCallback((modelId: string, position: { x: number; y: number }) => {
    // Right-clicking a model row should target that model first.
    if (!scene.selectedModelIds.includes(modelId)) {
      setSelectedBodies([]);
      scene.selectModel(modelId, 'single');
    }
    setEditorContextMenuPos(position);
  }, [scene]);

  /** A row's repair button repairs the whole selection when that row is part of it. */
  const handleRepairModel = React.useCallback((modelId: string) => {
    setAutoStartRepair(false);
    setManualRepairModelIds(
      scene.selectedModelIds.length > 1 && scene.selectedModelIds.includes(modelId)
        ? [...scene.selectedModelIds]
        : [modelId],
    );
  }, [scene.selectedModelIds]);

  const handleOpenModelSupportsInfo = React.useCallback((modelId: string) => {
    setSupportsInfoModelId(modelId);
  }, []);

  const handleModelSelection = React.useCallback((modelId: string, mode: 'single' | 'toggle' | 'add' = 'single') => {
    // Selecting the model itself means the whole 3MF; a body is only ever chosen
    // explicitly, from its own row.
    setSelectedBodies([]);
    scene.selectModel(modelId, mode);
  }, [scene]);

  // A body row selects its model too, so the canvas and menu agree on what is
  // being worked on.
  // A body selection belongs to the Models panel's Prepare workflow; leaving that
  // mode returns to selecting the whole model, which is what Export and Printing act on.
  React.useEffect(() => {
    if (scene.mode !== 'prepare') {
      setSelectedBodies([]);
    }
  }, [scene.mode]);

  const handleSelectBody = React.useCallback((modelId: string, bodyIndex: number, mode: 'single' | 'toggle') => {
    setSelectedBodies((prev) => {
      if (mode === 'single') return [{ modelId, bodyIndex }];
      const exists = prev.some((entry) => entry.modelId === modelId && entry.bodyIndex === bodyIndex);
      return exists
        ? prev.filter((entry) => !(entry.modelId === modelId && entry.bodyIndex === bodyIndex))
        : [...prev, { modelId, bodyIndex }];
    });
    scene.selectModel(modelId, 'single');
  }, [scene]);

  const handleCloseBodyDrawer = React.useCallback((modelId: string) => {
    setSelectedBodies((prev) => prev.filter((entry) => entry.modelId !== modelId));
  }, []);

  const handleModelRangeSelection = React.useCallback((ids: string[], activeId: string, mode: 'replace' | 'add' = 'replace') => {
    if (ids.length === 0) return;
    setSelectedBodies([]);

    if (mode === 'add') {
      scene.setSelectedModelIds((prev) => Array.from(new Set([...prev, ...ids])));
    } else {
      scene.setSelectedModelIds(ids);
    }
    setActiveModelId(activeId);
  }, [scene, setActiveModelId]);

  const handleGroupSelection = React.useCallback((groupId: string, mode: 'single' | 'add' = 'single') => {
    scene.selectGroup(groupId, mode);
  }, [scene]);

  const handleGroupSelectedModels = React.useCallback((modelIds: string[]) => {
    scene.groupModels(modelIds);
  }, [scene]);

  const handleUngroupSelectedModels = React.useCallback((modelIds: string[]) => {
    scene.ungroupModels(modelIds);
  }, [scene]);

  const handleUngroupFolder = React.useCallback((groupId: string) => {
    scene.ungroupGroup(groupId);
  }, [scene]);

  const handleSplitImportGroup = React.useCallback((modelId: string) => {
    scene.splitImportGroup(modelId);
  }, [scene]);

  const handleRenameFolder = React.useCallback((groupId: string, nextName: string) => {
    scene.renameGroup(groupId, nextName);
  }, [scene]);

  const handleRenameModel = React.useCallback((modelId: string, nextName: string) => {
    scene.renameModel(modelId, nextName);
  }, [scene]);

  const handleSceneModelSelection = React.useCallback((modelId: string | null, options?: { selectionMode?: 'single' | 'toggle' | 'add' }) => {
    if (modelId == null) {
      if (
        (scene.mode === 'prepare' || scene.mode === 'support')
        && transformMgr.transformMode === 'hollowing'
        && selectedHolePunchPlacementIds.length > 0
      ) {
        setSelectedHolePunchPlacementIds([]);
        setHoveredHolePunchPlacementId(null);
        setHolePunchHoverPlacement(null);
        return;
      }
      setSelectedBodies([]);
      scene.clearModelSelection();
      return;
    }
    setSelectedBodies([]);
    scene.selectModel(modelId, options?.selectionMode ?? 'single');
  }, [scene, selectedHolePunchPlacementIds.length, transformMgr.transformMode]);

  React.useEffect(() => {
    if (
      (scene.mode !== 'prepare' && scene.mode !== 'support')
      || transformMgr.transformMode !== 'hollowing'
      || selectedHolePunchPlacementIds.length === 0
    ) {
      return;
    }

    let wasEscapePressed = false;
    const unsubscribe = hotkeyStore.subscribe((state) => {
      const active = state.activeKeys;
      const isEscapePressed = active.has('escape');
      if (isEscapePressed && !wasEscapePressed) {
        setSelectedHolePunchPlacementIds([]);
        setHoveredHolePunchPlacementId(null);
        setHolePunchHoverPlacement(null);
      }
      wasEscapePressed = isEscapePressed;
    });

    return unsubscribe;
  }, [scene.mode, selectedHolePunchPlacementIds.length, transformMgr.transformMode]);

  const handleSceneMarqueeSelection = React.useCallback((ids: string[]) => {
    const deduped = Array.from(new Set(ids));
    if (deduped.length === 0) {
      scene.clearModelSelection();
      return;
    }

    scene.setSelectedModelIds(deduped);
    const preferredActiveId = deduped.includes(scene.activeModelId ?? '')
      ? scene.activeModelId
      : deduped[0];
    setActiveModelId(preferredActiveId);
  }, [scene, setActiveModelId]);

  const isFiniteNumber = React.useCallback((n: number) => Number.isFinite(n) && !Number.isNaN(n), []);

  const isFiniteTransform = React.useCallback((t: {
    position: THREE.Vector3;
    rotation: THREE.Euler;
    scale: THREE.Vector3;
  }) => (
    isFiniteNumber(t.position.x)
    && isFiniteNumber(t.position.y)
    && isFiniteNumber(t.position.z)
    && isFiniteNumber(t.rotation.x)
    && isFiniteNumber(t.rotation.y)
    && isFiniteNumber(t.rotation.z)
    && isFiniteNumber(t.scale.x)
    && isFiniteNumber(t.scale.y)
    && isFiniteNumber(t.scale.z)
  ), [isFiniteNumber]);

  const transformsApproximatelyEqual = React.useCallback((a: ModelTransform, b: ModelTransform) => {
    const EPSILON = 1e-5;
    return a.position.distanceToSquared(b.position) <= EPSILON
      && Math.abs(a.rotation.x - b.rotation.x) <= EPSILON
      && Math.abs(a.rotation.y - b.rotation.y) <= EPSILON
      && Math.abs(a.rotation.z - b.rotation.z) <= EPSILON
      && a.scale.distanceToSquared(b.scale) <= EPSILON;
  }, []);

  const captureTransformSupportSnapshot = React.useCallback(() => {
    const supportSnapshot = clonePlainData(getSupportSnapshot());
    supportSnapshot.selectedId = null;
    supportSnapshot.selectedCategory = null;
    supportSnapshot.hoveredId = null;
    supportSnapshot.hoveredCategory = 'none';

    return { support: supportSnapshot };
  }, []);

  const invalidatePendingTransformHistory = React.useCallback((options?: { clearRotateCommit?: boolean }) => {
    const now = {
      perfMs: performance.now(),
      epochMs: Date.now(),
    };
    const pending = pendingTransformHistoryRef.current;
    transformHistoryCommitNonceRef.current += 1;
    pendingTransformHistoryRef.current = null;
    transformHistoryCommitRequestedRef.current = false;
    transformHistoryDebugRef.current = {
      ...transformHistoryDebugRef.current,
      lastResult: 'invalidated',
      lastReason: options?.clearRotateCommit === false ? 'invalidate_keep_rotate' : 'invalidate',
      lastModelId: pending?.modelId ?? null,
      lastDescription: pending?.description ?? null,
      lastExpectedNonce: null,
      lastPushApplied: null,
      lastAt: now,
    };
    if (options?.clearRotateCommit !== false) {
      pendingRotateGizmoCommitRef.current = null;
    }
  }, []);

  const commitPendingTransformHistory = React.useCallback((expectedNonce?: number) => {
    const now = {
      perfMs: performance.now(),
      epochMs: Date.now(),
    };
    if (typeof expectedNonce === 'number' && expectedNonce !== transformHistoryCommitNonceRef.current) {
      transformHistoryDebugRef.current = {
        ...transformHistoryDebugRef.current,
        lastResult: 'skipped_nonce_mismatch',
        lastReason: 'expected_nonce_mismatch',
        lastExpectedNonce: expectedNonce,
        lastAt: now,
      };
      return false;
    }

    const pending = pendingTransformHistoryRef.current;
    if (!pending) {
      transformHistoryDebugRef.current = {
        ...transformHistoryDebugRef.current,
        lastResult: 'skipped_no_pending',
        lastReason: 'no_pending_history',
        lastExpectedNonce: expectedNonce ?? null,
        lastAt: now,
      };
      return false;
    }

    const targetModel = scene.models.find((model) => model.id === pending.modelId);
    if (!targetModel) {
      transformHistoryDebugRef.current = {
        ...transformHistoryDebugRef.current,
        lastResult: 'skipped_model_missing',
        lastReason: 'target_model_missing',
        lastModelId: pending.modelId,
        lastDescription: pending.description ?? null,
        lastExpectedNonce: expectedNonce ?? null,
        lastAt: now,
      };
      invalidatePendingTransformHistory();
      return false;
    }

    const explicitAfter = pending.after && isFiniteTransform(pending.after)
      ? {
          position: pending.after.position.clone(),
          rotation: pending.after.rotation.clone(),
          scale: pending.after.scale.clone(),
        }
      : null;

    const pendingTransform = pendingTransformRef.current;
    const afterTransform = explicitAfter ?? (
      (
        scene.activeModelId === pending.modelId
        && pendingTransform
        && isFiniteTransform({
          position: pendingTransform.pos,
          rotation: pendingTransform.rot,
          scale: pendingTransform.scl,
        })
      )
        ? {
            position: pendingTransform.pos.clone(),
            rotation: pendingTransform.rot.clone(),
            scale: pendingTransform.scl.clone(),
          }
        : (
          scene.activeModelId === pending.modelId && isFiniteTransform(transformMgr.transform)
        )
          ? {
              position: transformMgr.transform.position.clone(),
              rotation: transformMgr.transform.rotation.clone(),
              scale: transformMgr.transform.scale.clone(),
            }
          : {
              position: targetModel.transform.position.clone(),
              rotation: targetModel.transform.rotation.clone(),
              scale: targetModel.transform.scale.clone(),
            }
    );

    const supportHistoryOptions = (pending.supportBefore || pending.plateSpawn)
      ? {
          ...(pending.supportBefore
            ? { includeSupportState: true, supportBefore: pending.supportBefore }
            : {}),
          ...(pending.plateSpawn ? { plateSpawn: pending.plateSpawn } : {}),
        }
      : undefined;

    const undoCountBefore = getUndoCount();
    const pushed = scene.commitModelTransformHistory(
      pending.modelId,
      pending.before,
      afterTransform,
      pending.description,
      supportHistoryOptions,
    );
    const undoCountAfter = getUndoCount();
    const equalTransform = transformsApproximatelyEqual(pending.before, afterTransform);
    transformHistoryDebugRef.current = {
      ...transformHistoryDebugRef.current,
      lastResult: pushed ? 'committed' : (equalTransform ? 'skipped_equal_transform' : 'committed_no_push'),
      lastReason: pushed ? 'commit_success' : (equalTransform ? 'before_after_equal' : 'commit_no_push'),
      lastModelId: pending.modelId,
      lastDescription: pending.description ?? null,
      lastExpectedNonce: expectedNonce ?? null,
      lastUndoCountBefore: undoCountBefore,
      lastUndoCountAfter: undoCountAfter,
      lastPushApplied: Boolean(pushed),
      lastAt: now,
    };
    pendingTransformHistoryRef.current = null;
    transformHistoryCommitRequestedRef.current = false;
    return true;
  }, [captureTransformSupportSnapshot, invalidatePendingTransformHistory, isFiniteTransform, scene, pendingTransformRef, transformMgr.transform, transformsApproximatelyEqual]);

  const scheduleCommitPendingTransformHistory = React.useCallback((frameDelay = 1) => {
    const scheduledNonce = ++transformHistoryCommitNonceRef.current;
    transformHistoryDebugRef.current = {
      ...transformHistoryDebugRef.current,
      lastResult: 'scheduled',
      lastReason: `schedule_delay_${Math.max(0, frameDelay)}`,
      lastScheduledNonce: scheduledNonce,
      lastExpectedNonce: scheduledNonce,
      lastAt: {
        perfMs: performance.now(),
        epochMs: Date.now(),
      },
    };
    transformHistoryCommitRequestedRef.current = true;
    const run = (remaining: number) => {
      if (scheduledNonce !== transformHistoryCommitNonceRef.current) return;
      if (remaining <= 0) {
        commitPendingTransformHistory(scheduledNonce);
        return;
      }
      window.requestAnimationFrame(() => run(remaining - 1));
    };
    run(Math.max(0, frameDelay));
  }, [commitPendingTransformHistory]);

  // The tool the user is in, mirrored for `pushHistory` to stamp onto entries,
  // and the inverse — switching back to an undone entry's tool. Both are refs
  // because the history subscriber below is installed once, long before the mode
  // setters exist further down this component.
  const historyOriginRef = React.useRef<HistoryOrigin>({ appMode: 'prepare', transformMode: 'select' });
  const restoreHistoryOriginRef = React.useRef<(origin: HistoryOrigin) => void>(() => {});
  /**
   * The undone entry's selection, applied once the entry's own changes have rendered,
   * and the selection when it was undone: an entry that restores its own (a scene
   * snapshot) has moved it by then, and is left to it.
   */
  const pendingHistorySelectionRef = React.useRef<{ saved: HistorySelection | undefined; before: HistorySelection | undefined } | null>(null);
  /** Set when an undo moved the selection, so the camera follows once it has. */
  const historyFocusPendingRef = React.useRef(false);

  React.useEffect(() => setHistoryOriginProvider(() => historyOriginRef.current), []);

  React.useEffect(() => {
    const unsubscribe = subscribeHistoryOperations(({ direction, action }) => {

      // Follow the stack back to where the edit was made: undoing a cut while the
      // Transform gizmo is up should put the Cut tool back, not silently reshape
      // geometry the current tool can't even show.
      if (action.origin) restoreHistoryOriginRef.current(action.origin);
      pendingHistorySelectionRef.current = {
        saved: action.origin?.selection,
        before: historyOriginRef.current.selection,
      };

      pendingHistoryTransformResyncRef.current = true;
      invalidatePendingTransformHistory();
      setGizmoResetNonce((value) => value + 1);
      setHistoryTransformResyncTick((value) => value + 1);

      setHistoryActionToast({ id: Date.now(), label: action.description, direction });
      setIsHistoryActionToastVisible(true);

      if (historyActionToastFadeTimeoutRef.current !== null) {
        window.clearTimeout(historyActionToastFadeTimeoutRef.current);
      }
      if (historyActionToastClearTimeoutRef.current !== null) {
        window.clearTimeout(historyActionToastClearTimeoutRef.current);
      }

      historyActionToastFadeTimeoutRef.current = window.setTimeout(() => {
        setIsHistoryActionToastVisible(false);
        historyActionToastFadeTimeoutRef.current = null;
      }, 1400);

      historyActionToastClearTimeoutRef.current = window.setTimeout(() => {
        setHistoryActionToast(null);
        historyActionToastClearTimeoutRef.current = null;
      }, 1800);
    });

    return () => {
      unsubscribe();
      if (historyActionToastFadeTimeoutRef.current !== null) {
        window.clearTimeout(historyActionToastFadeTimeoutRef.current);
      }
      if (historyActionToastClearTimeoutRef.current !== null) {
        window.clearTimeout(historyActionToastClearTimeoutRef.current);
      }
    };
  }, [invalidatePendingTransformHistory]);


  const handleNewDeviceDetected = React.useCallback((deviceId: string) => {
    setNewDeviceToast(deviceId);
    setIsNewDeviceToastVisible(true);
    if (newDeviceToastTimeoutRef.current !== null) {
      window.clearTimeout(newDeviceToastTimeoutRef.current);
    }
    newDeviceToastTimeoutRef.current = window.setTimeout(() => {
      setIsNewDeviceToastVisible(false);
      newDeviceToastTimeoutRef.current = null;
    }, 9000);
  }, []);

  React.useEffect(() => {
    return () => {
      if (newDeviceToastTimeoutRef.current !== null) {
        window.clearTimeout(newDeviceToastTimeoutRef.current);
      }
    };
  }, []);

  const cancelPendingHistoryTransformResyncFrames = React.useCallback(() => {
    if (historyTransformResyncRafRef.current !== null) {
      window.cancelAnimationFrame(historyTransformResyncRafRef.current);
      historyTransformResyncRafRef.current = null;
    }
    if (historyTransformResyncSecondRafRef.current !== null) {
      window.cancelAnimationFrame(historyTransformResyncSecondRafRef.current);
      historyTransformResyncSecondRafRef.current = null;
    }
    if (historyTransformResyncTimeoutRef.current !== null) {
      window.clearTimeout(historyTransformResyncTimeoutRef.current);
      historyTransformResyncTimeoutRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    if (!pendingHistoryTransformResyncRef.current) return;

    pendingHistoryTransformResyncRef.current = false;
    invalidatePendingTransformHistory();
    pendingTransformRef.current = null;
    setIsTransforming(false);

    cancelPendingHistoryTransformResyncFrames();
    const token = ++historyTransformResyncTokenRef.current;

    const syncFromStoreActiveModel = () => {
      if (token !== historyTransformResyncTokenRef.current) return;

      if (!scene.activeModelId || !scene.activeModel) {
        setDisplayActiveModelId(null);
        return;
      }

      const t = scene.activeModel.transform;
      if (!isFiniteTransform(t)) return;

      suppressNextTransformPersistenceRef.current = true;
      transformMgr.transformHook.setPosition(t.position.x, t.position.y, t.position.z);
      transformMgr.transformHook.setRotation(t.rotation.x, t.rotation.y, t.rotation.z);
      transformMgr.transformHook.setScale(t.scale.x, t.scale.y, t.scale.z);
      setDisplayActiveModelId(scene.activeModelId);
    };

    // Immediate sync + two-frame follow-up to catch async store updates from
    // history handlers before they visually lag behind selected-model renders.
    syncFromStoreActiveModel();
    historyTransformResyncRafRef.current = window.requestAnimationFrame(() => {
      syncFromStoreActiveModel();
      historyTransformResyncRafRef.current = null;

      historyTransformResyncSecondRafRef.current = window.requestAnimationFrame(() => {
        syncFromStoreActiveModel();
        historyTransformResyncSecondRafRef.current = null;
      });
    });

    historyTransformResyncTimeoutRef.current = window.setTimeout(() => {
      syncFromStoreActiveModel();
      historyTransformResyncTimeoutRef.current = null;
    }, 48);
  }, [
    cancelPendingHistoryTransformResyncFrames,
    historyTransformResyncTick,
    invalidatePendingTransformHistory,
    isFiniteTransform,
    scene.activeModel,
    scene.activeModelId,
    pendingTransformRef,
    setIsTransforming,
    transformMgr.transformHook,
  ]);

  React.useEffect(() => {
    return () => {
      cancelPendingHistoryTransformResyncFrames();
    };
  }, [cancelPendingHistoryTransformResyncFrames]);

  // The Cut tool's own right-click menu, reached through a ref because the
  // handler below is declared long before the cut session exists.
  const organicCutContextMenuRef = React.useRef<
    ((event: { clientX: number; clientY: number }) => boolean) | null
  >(null);

  const handleEditorPointerDownCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 2) return;
    rightClickGestureRef.current = { x: e.clientX, y: e.clientY, moved: false };
  }, []);

  const handleEditorPointerMoveCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const gesture = rightClickGestureRef.current;
    if (!gesture) return;
    const dx = e.clientX - gesture.x;
    const dy = e.clientY - gesture.y;
    if ((dx * dx + dy * dy) > 36) {
      gesture.moved = true;
    }
  }, []);

  const handleEditorPointerUpCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 2) return;

    const gesture = rightClickGestureRef.current;
    const moved = Boolean(gesture?.moved);
    const shouldSuppress = performance.now() < suppressEditorContextMenuUntilRef.current;
    // No editor menu on the empty-scene welcome screen — there is nothing to act
    // on (unless the clipboard holds a cut/copied model that could be pasted).
    if (!moved && !shouldSuppress && (scene.models.length > 0 || scene.canPasteModel)) {
      // Cut tool: a hovered waypoint or seam opens the cut's own menu instead of
      // the model/support one. The session decides; we only stand down.
      if (organicCutContextMenuRef.current?.(e)) {
        window.setTimeout(() => { rightClickGestureRef.current = null; }, 0);
        return;
      }
      if (scene.mode === 'support' && supportShaftHoverDebug.segmentId && supportShaftHoverDebug.point) {
        setEditorContextMenuSupportTarget({
          segmentId: supportShaftHoverDebug.segmentId,
          point: supportShaftHoverDebug.point,
        });
      } else {
        setEditorContextMenuSupportTarget(null);
      }
      setEditorContextMenuPos({ x: e.clientX, y: e.clientY });
    }

    // keep gesture state until contextmenu fires, clear shortly after
    window.setTimeout(() => {
      rightClickGestureRef.current = null;
    }, 0);
  }, [scene.mode, scene.models.length, scene.canPasteModel, supportShaftHoverDebug.point, supportShaftHoverDebug.segmentId]);

  React.useEffect(() => {
    const markSuppressed = (durationMs: number) => {
      suppressEditorContextMenuUntilRef.current = Math.max(
        suppressEditorContextMenuUntilRef.current,
        performance.now() + durationMs,
      );
    };

    const onOrbitChange = () => markSuppressed(300);

    window.addEventListener('picking-orbit-change', onOrbitChange as EventListener);

    return () => {
      window.removeEventListener('picking-orbit-change', onOrbitChange as EventListener);
    };
  }, []);

  const handleEditorMenuAction = React.useCallback((action: EditorMenuAction) => {
    const projectSplitPoint = (
      start: { x: number; y: number; z: number },
      end: { x: number; y: number; z: number },
      point: { x: number; y: number; z: number },
    ) => {
      const startVec = new THREE.Vector3(start.x, start.y, start.z);
      const endVec = new THREE.Vector3(end.x, end.y, end.z);
      const pointVec = new THREE.Vector3(point.x, point.y, point.z);
      const lineDir = endVec.clone().sub(startVec);
      const lenSq = lineDir.lengthSq();
      if (lenSq <= 1e-10) {
        return {
          t: 0,
          point: { x: startVec.x, y: startVec.y, z: startVec.z },
        };
      }

      const rawT = pointVec.clone().sub(startVec).dot(lineDir) / lenSq;
      const t = Math.max(0, Math.min(1, rawT));
      const projected = startVec.clone().lerp(endVec, t);
      return {
        t,
        point: { x: projected.x, y: projected.y, z: projected.z },
      };
    };

    const projectBezierSplitPoint = (
      start: { x: number; y: number; z: number },
      control1: { x: number; y: number; z: number },
      control2: { x: number; y: number; z: number },
      end: { x: number; y: number; z: number },
      point: { x: number; y: number; z: number },
    ) => {
      const target = new THREE.Vector3(point.x, point.y, point.z);
      let bestT = 0;
      let bestPoint = start;
      let bestDistanceSq = Number.POSITIVE_INFINITY;

      const steps = 40;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const sample = getBezierPointAtT(start, control1, control2, end, t);
        const sampleVec = new THREE.Vector3(sample.x, sample.y, sample.z);
        const distanceSq = sampleVec.distanceToSquared(target);
        if (distanceSq < bestDistanceSq) {
          bestDistanceSq = distanceSq;
          bestT = t;
          bestPoint = sample;
        }
      }

      return {
        t: bestT,
        point: bestPoint,
      };
    };

    if (action.startsWith('assign-material:')) {
      const materialProfileId = action.slice('assign-material:'.length) || null;
      if (editorContextMenuTargetIds.length > 0) {
        const material = multiTankMaterialChoices.find((entry) => entry.id === materialProfileId);
        const bodyTargets = liveSelectedBodies.filter((entry) => editorContextMenuTargetIds.includes(entry.modelId));
        if (bodyTargets.length > 0) {
          const byModel = new Map<string, number[]>();
          for (const entry of bodyTargets) {
            const list = byModel.get(entry.modelId);
            if (list) list.push(entry.bodyIndex);
            else byModel.set(entry.modelId, [entry.bodyIndex]);
          }
          for (const [modelId, bodyIndices] of byModel) {
            scene.setModelBodyMaterial(modelId, bodyIndices, materialProfileId, material?.color);
          }
        } else {
          scene.setModelMaterialProfile(editorContextMenuTargetIds, materialProfileId, material?.color);
        }
      }
      closeEditorContextMenu();
      return;
    }

    switch (action) {
      case 'supports-toggle-curve': {
        const state = getSupportSnapshot();
        if (state.selectedCategory === 'segment' && state.selectedId) {
          toggleSegmentCurve(state.selectedId);
        } else if (state.selectedId && state.braces[state.selectedId]) {
          toggleSegmentCurve(knotHostId(spanKnotHostType(), state.selectedId));
        }
        break;
      }
      case 'supports-add-joint': {
        const target = editorContextMenuSupportTarget;
        if (!target?.segmentId || !target.point) break;

        const state = getSupportSnapshot();
        const segmentId = target.segmentId;
        const splitTargetPoint = target.point;
        const beforeSnapshot = captureSupportEditSnapshot();

        const owner = findShaftOwnerOfSegment(segmentId);
        const entity = owner ? getSupportEntity(owner.typeId, owner.id) as ShaftEntity | null : null;
        if (owner && entity) {
          const segmentIndex = entity.segments.findIndex((segment) => segment.id === segmentId);
          const segment = entity.segments[segmentIndex];
          if (segment) {
            const descriptor = getSupportTypeDescriptor(owner.typeId);
            // Read off the declared edges: a kickstand's knot is at its upper
            // end, so `lower.kind` would hand it none.
            const hosts = resolveDeclaredHosts(owner.typeId, entity as unknown as Record<string, unknown>);
            const endpoints = resolveSegmentEndpoints(entity, segment, segmentIndex, hosts);

            if (endpoints) {
              const { start, end } = endpoints;
              const projected = segment.type === 'bezier'
                ? projectBezierSplitPoint(start, segment.controlPoint1, segment.controlPoint2, end, splitTargetPoint)
                : projectSplitPoint(start, end, splitTargetPoint);
              const { entity: updated, knotRemaps } = splitSupportShaft(
                entity, segmentId, projected.point, projected.t, hosts, state.knots,
              );
              applyJointSplitKnotRemaps(knotRemaps);
              updateSupportEntity(owner.typeId, updated);
              pushSupportEditHistory(createJointLabel(descriptor.id), beforeSnapshot, captureSupportEditSnapshot());
            }
          }
        }
        break;
      }
      case 'split-supports': {
        const targetId = scene.activeModelId;
        if (targetId) {
          closeEditorContextMenu();
          scene.splitSupports(targetId);
          return;
        }
        break;
      }
      case 'merge-supports': {
        closeEditorContextMenu();
        scene.mergeSupports();
        return;
      }
      case 'delete':
        dispatchDeleteModelAction({
          modelIds: scene.models.map((model) => model.id),
          selectedModelIds: scene.selectedModelIds,
          activeModelId: scene.activeModelId,
        }, deleteModels);
        break;
      case 'copy':
        if (scene.selectedModelIds.length > 0) {
          scene.copySelectedModels();
        } else if (scene.activeModelId) {
          scene.copyModel(scene.activeModelId);
        }
        break;
      case 'cut':
        dispatchCutModelAction({
          modelIds: scene.models.map((model) => model.id),
          selectedModelIds: scene.selectedModelIds,
          activeModelId: scene.activeModelId,
        }, scene.cutSelectedModels);
        break;
      case 'paste': {
        const pastedIds = scene.pasteCopiedModelsAutoArrange(arrangeSpacingMm);
        if (pastedIds.length > 0 && printingEstimatedResinMlRef.current != null) {
          const pastedModel = scene.models.find((m) => pastedIds.includes(m.id));
          if (pastedModel) {
            const inputs = resinVolumeGeometryInputs(pastedModel.geometry.geometry);
            const cachedMl = inputs ? printingBaseResinMlCacheRef.current.get(inputs.cacheKey) ?? null : null;
            if (cachedMl != null) {
              // Supports and the raft did not change: only the model's own volume joins.
              const nextTotal = printingEstimatedResinMlRef.current + scaleResinMl(cachedMl, pastedModel.transform.scale);
              printingEstimatedResinMlRef.current = nextTotal;
              setPrintingEstimatedResinMl(nextTotal);
            }
          }
        }
        break;
      }
      case 'undo-repairs': {
        const targetId = scene.activeModelId;
        if (targetId) {
          closeEditorContextMenu();
          void scene.undoRepairsInPlace(targetId);
          return;
        }
        break;
      }
      case 'show-repair-report': {
        const targetId = scene.activeModelId;
        if (targetId) {
          closeEditorContextMenu();
          scene.openMeshRepairReportForModel(targetId);
          return;
        }
        break;
      }
      case 'repair': {
        const targetIds = resolveModelActionTargetIds({
          modelIds: scene.models.map((model) => model.id),
          selectedModelIds: scene.selectedModelIds,
          activeModelId: scene.activeModelId,
        });
        if (targetIds.length > 0) {
          closeEditorContextMenu();
          setAutoStartRepair(false);
          setManualRepairModelIds(targetIds);
          return;
        }
        break;
      }
      case 'mark-as-support-geometry': {
        const targetIds = scene.selectedModelIds.length > 0
          ? scene.selectedModelIds
          : (scene.activeModelId ? [scene.activeModelId] : []);
        if (targetIds.length > 0) {
          scene.toggleSupportDesignation(targetIds, true);
        }
        break;
      }
      case 'mark-as-model-geometry': {
        const targetIds = scene.selectedModelIds.length > 0
          ? scene.selectedModelIds
          : (scene.activeModelId ? [scene.activeModelId] : []);
        if (targetIds.length > 0) {
          scene.toggleSupportDesignation(targetIds, false);
        }
        break;
      }
      case 'link-models': {
        const targetIds = scene.selectedModelIds.length > 0
          ? scene.selectedModelIds
          : (scene.activeModelId ? [scene.activeModelId] : []);
        if (targetIds.length >= 2) {
          scene.linkModels(targetIds);
        }
        break;
      }
      case 'unlink-models': {
        const targetIds = scene.selectedModelIds.length > 0
          ? scene.selectedModelIds
          : (scene.activeModelId ? [scene.activeModelId] : []);
        if (targetIds.length > 0) {
          scene.unlinkModels(targetIds);
        }
        break;
      }
      case 'scan-for-supports': {
        const targetId = scene.activeModelId;
        if (targetId) {
          scene.scanModelForSupportsInPlace(targetId);
        }
        break;
      }
      default:
        break;
    }
    closeEditorContextMenu();
  }, [
    arrangeSpacingMm,
    closeEditorContextMenu,
    editorContextMenuSupportTarget,
    editorContextMenuTargetIds,
    liveSelectedBodies,
    multiTankMaterialChoices,
    scene,
    deleteModels,
  ]);

  React.useEffect(() => {
    const refreshHistoryDebug = () => {
      // The panel is the only reader, and this copies up to 600 events into
      // React state — a root re-render of this component on every push, even
      // with the panel closed.
      if (!isHistoryDebugOpenRef.current) return;
      setHistoryDebugEvents(getHistoryDebugEvents());
      setHistoryStackCounts({ undo: getUndoCount(), redo: getRedoCount() });
      setHistoryStackBytes(getHistoryStackBytes());
      setSceneSnapshotBytes(getSceneSnapshotRegistryBytes());
    };

    if (isHistoryDebugOpenRef.current) refreshHistoryDebug();

    const unsubHistory = subscribeHistory(refreshHistoryDebug);
    const unsubHistoryDebug = subscribeHistoryDebug(refreshHistoryDebug);

    return () => {
      unsubHistory();
      unsubHistoryDebug();
    };
  }, []);

  React.useEffect(() => {
    isHistoryDebugOpenRef.current = isHistoryDebugOpen;
    setHistoryDebugDetailsEnabled(isHistoryDebugOpen);
    // Opening the panel must not wait for the next push to show a number.
    if (isHistoryDebugOpen) {
      setHistoryDebugEvents(getHistoryDebugEvents());
      setHistoryStackCounts({ undo: getUndoCount(), redo: getRedoCount() });
      setHistoryStackBytes(getHistoryStackBytes());
      setSceneSnapshotBytes(getSceneSnapshotRegistryBytes());
    }
  }, [isHistoryDebugOpen]);

  React.useEffect(() => {
    if (isHistoryDebugOpen) {
      historyPreviewBaselineRef.current = {
        undo: getUndoCount(),
        redo: getRedoCount(),
      };
      setIsHistoryPreviewActive(false);
      setHistoryPreviewTargetEventId(null);
      return;
    }

    historyPreviewBaselineRef.current = null;
    setIsHistoryPreviewActive(false);
    setHistoryPreviewTargetEventId(null);
  }, [isHistoryDebugOpen]);

  const jumpHistoryToCounts = React.useCallback((targetUndoCount: number) => {
    let safety = 800;

    while (getUndoCount() > targetUndoCount && safety > 0) {
      const before = getUndoCount();
      undo();
      const after = getUndoCount();
      safety -= 1;
      if (after >= before) break;
    }

    while (getUndoCount() < targetUndoCount && safety > 0) {
      const before = getUndoCount();
      redo();
      const after = getUndoCount();
      safety -= 1;
      if (after <= before) break;
    }
  }, []);

  const handleHistoryJumpToEvent = React.useCallback((event: HistoryDebugEvent) => {
    const currentTotal = getUndoCount() + getRedoCount();
    const targetTotal = event.undoCount + event.redoCount;

    // We can only jump safely within the same undo/redo universe.
    if (currentTotal !== targetTotal) return;

    jumpHistoryToCounts(event.undoCount);
    setIsHistoryPreviewActive(true);
    setHistoryPreviewTargetEventId(event.id);
  }, [jumpHistoryToCounts]);

  const handleHistoryCancelPreview = React.useCallback(() => {
    const baseline = historyPreviewBaselineRef.current;
    if (!baseline) return;
    jumpHistoryToCounts(baseline.undo);
    setIsHistoryPreviewActive(false);
    setHistoryPreviewTargetEventId(null);
  }, [jumpHistoryToCounts]);

  React.useEffect(() => {
    let wasDiagnostics = false;
    let wasHistory = false;
    let wasTransform = false;
    let wasSliceMetrics = false;
    let wasPrintMonitor = false;
    let wasPrintRtsp = false;
    let wasRenderProfiler = false;

    const unsubscribe = hotkeyStore.subscribe((state) => {
      const isDiagnosticsActive = isActionActiveSync('DEBUG', 'DIAGNOSTICS');
      const isHistoryActive = isActionActiveSync('DEBUG', 'HISTORY');
      const isTransformActive = isActionActiveSync('DEBUG', 'TRANSFORM');
      const isSliceMetricsActive = isActionActiveSync('DEBUG', 'SLICE_METRICS');
      const isPrintMonitorActive = isActionActiveSync('DEBUG', 'PRINT_MONITOR');
      const isPrintRtspActive = isActionActiveSync('DEBUG', 'PRINT_RTSP');
      const isRenderProfilerActive = isActionActiveSync('DEBUG', 'RENDER_PROFILER');

      if (isDiagnosticsActive && !wasDiagnostics) {
        setIsDiagnosticsOpen((prev) => !prev);
      }
      if (isHistoryActive && !wasHistory) {
        setIsHistoryDebugOpen((prev) => !prev);
      }
      if (isTransformActive && !wasTransform) {
        setIsTransformDebugOverlayOpen((prev) => !prev);
      }
      if (isSliceMetricsActive && !wasSliceMetrics) {
        if (printingSlicingBenchmark) {
          setIsSliceMetricsDebugOpen((prev) => !prev);
        }
      }
      if (isPrintMonitorActive && !wasPrintMonitor) {
        if (printingMonitorModalOpen) {
          setIsPrintingMonitorDebugOpen((prev) => !prev);
        }
      }
      if (isPrintRtspActive && !wasPrintRtsp) {
        if (printingMonitorModalOpen) {
          setIsPrintingMonitorRtspDebugOpen((prev) => !prev);
        }
      }
      if (isRenderProfilerActive && !wasRenderProfiler) {
        toggleRenderProfilerEnabled();
      }

      wasDiagnostics = isDiagnosticsActive;
      wasHistory = isHistoryActive;
      wasTransform = isTransformActive;
      wasSliceMetrics = isSliceMetricsActive;
      wasPrintMonitor = isPrintMonitorActive;
      wasPrintRtsp = isPrintRtspActive;
      wasRenderProfiler = isRenderProfilerActive;
    });

    return unsubscribe;
  }, [printingMonitorModalOpen, printingSlicingBenchmark]);



  const formatDebugVec3 = React.useCallback((v: THREE.Vector3 | null | undefined) => {
    if (!v) return 'n/a';
    const f = (n: number) => (Number.isFinite(n) ? n.toFixed(3) : 'NaN'); // i18n-ignore: debug readout
    return `${f(v.x)}, ${f(v.y)}, ${f(v.z)}`;
  }, []);

  const formatDebugVec3Like = React.useCallback((v: { x: number; y: number; z: number } | null | undefined) => {
    if (!v) return 'n/a';
    const f = (n: number) => (Number.isFinite(n) ? n.toFixed(3) : 'NaN'); // i18n-ignore: debug readout
    return `${f(v.x)}, ${f(v.y)}, ${f(v.z)}`;
  }, []);

  const formatDebugNumber = React.useCallback((value: number, digits = 4) => {
    if (!Number.isFinite(value)) return 'NaN';
    return value.toFixed(digits);
  }, []);

  const formatDebugTime = React.useCallback((stamp: { perfMs: number; epochMs: number } | null, nowPerfMs: number) => {
    if (!stamp) return 'n/a';
    const d = new Date(stamp.epochMs);
    const hh = d.getHours().toString().padStart(2, '0');
    const mm = d.getMinutes().toString().padStart(2, '0');
    const ss = d.getSeconds().toString().padStart(2, '0');
    const mmm = d.getMilliseconds().toString().padStart(3, '0');
    const wall = `${hh}:${mm}:${ss}.${mmm}`;
    const ageMs = Math.max(0, Math.round(nowPerfMs - stamp.perfMs));
    return `${wall} (${ageMs} ms ago)`;
  }, []);

  const formatDebugLatencyMs = React.useCallback(
    (start: { perfMs: number; epochMs: number } | null, end: { perfMs: number; epochMs: number } | null) => {
      if (!start || !end) return 'n/a';
      const deltaMs = Math.max(0, Math.round(end.perfMs - start.perfMs));
      return `${deltaMs} ms`;
    },
    [],
  );

  // Sync transform manager when active model changes
  React.useEffect(() => {
    if (scene.activeModelId && scene.activeModel) {
      const t = scene.activeModel.transform;

      if (!isFiniteTransform(t)) {
        const fallback = isFiniteTransform(transformMgr.transform)
          ? {
            position: transformMgr.transform.position.clone(),
            rotation: transformMgr.transform.rotation.clone(),
            scale: transformMgr.transform.scale.clone(),
          }
          : {
            position: new THREE.Vector3(0, 0, 0),
            rotation: new THREE.Euler(0, 0, 0),
            scale: new THREE.Vector3(1, 1, 1),
          };

        console.warn('[TransformSync] Active model had non-finite transform. Auto-recovering.', {
          id: scene.activeModelId,
        });

        scene.updateModelTransform(scene.activeModelId, fallback);
        suppressNextTransformPersistenceRef.current = true;
        transformMgr.transformHook.setPosition(fallback.position.x, fallback.position.y, fallback.position.z);
        transformMgr.transformHook.setRotation(fallback.rotation.x, fallback.rotation.y, fallback.rotation.z);
        transformMgr.transformHook.setScale(fallback.scale.x, fallback.scale.y, fallback.scale.z);
        setDisplayActiveModelId(scene.activeModelId);
        return;
      }

      // 1. Update transform manager to match model ONLY if different
      // This prevents infinite loop when model object reference changes but values are same
      const currentT = transformMgr.transform;
      const EPSILON = 0.0001;

      const posChanged = currentT.position.distanceToSquared(t.position) > EPSILON;
      const rotChanged =
        Math.abs(currentT.rotation.x - t.rotation.x) > EPSILON ||
        Math.abs(currentT.rotation.y - t.rotation.y) > EPSILON ||
        Math.abs(currentT.rotation.z - t.rotation.z) > EPSILON;
      const scaleChanged = currentT.scale.distanceToSquared(t.scale) > EPSILON;

      if (posChanged || rotChanged || scaleChanged) {
        suppressNextTransformPersistenceRef.current = true;
        transformMgr.transformHook.setPosition(t.position.x, t.position.y, t.position.z);
        transformMgr.transformHook.setRotation(t.rotation.x, t.rotation.y, t.rotation.z);
        transformMgr.transformHook.setScale(t.scale.x, t.scale.y, t.scale.z);
      }

      // 2. Only AFTER updating transform, update the display ID
      setDisplayActiveModelId(scene.activeModelId);
    } else {
      setDisplayActiveModelId(null);
      invalidatePendingTransformHistory();
      suppressNextTransformPersistenceRef.current = true;
      transformMgr.transformHook.setPosition(0, 0, 0);
      transformMgr.transformHook.setRotation(0, 0, 0);
      transformMgr.transformHook.setScale(1, 1, 1);
    }
  }, [displayActiveModelId, invalidatePendingTransformHistory, isFiniteTransform, scene.activeModel, scene.activeModelId, scene.updateModelTransform]);

  // Sync transform changes from manager back to model store (persistence)
  // This ensures that any change (gizmo, auto-lift, inputs) is saved to the model
  useEffect(() => {
    // Only suppress persistence while a live gizmo transform is actively driving
    // transient values (pendingTransformRef is set from SceneCanvas drag updates).
    // If isTransforming ever lingers true without a pending gizmo payload, we still
    // need manual Transform panel edits to persist and reflow support geometry.
    if (transformMgr.isTransforming && pendingTransformRef.current) return;

    // Skip if handleTransformEnd already flushed the final transform synchronously.
    // The persistence effect would otherwise re-apply the delta because React state
    // (scene.activeModel) hasn't committed yet while modelsRef is still stale.
    if (transformEndFlushedRef.current) {
      transformEndFlushedRef.current = false;
      return;
    }

    // Mirror mode/session writes model transforms explicitly through raw scene
    // updates. Persistence during this window can race and re-apply stale
    // reflected transforms after finalize.
    if (transformMgr.transformMode === 'mirror' || mirrorSessionRef.current) {
      return;
    }

    if (suppressTransformPersistenceCycleCountRef.current > 0) {
      suppressTransformPersistenceCycleCountRef.current -= 1;
      return;
    }

    if (suppressNextTransformPersistenceRef.current) {
      suppressNextTransformPersistenceRef.current = false;
      return;
    }

    // Only update if the local transform state has been synchronized with the new model
    // This prevents overwriting the new model's transform with the old transform state on load
    if (scene.activeModelId && displayActiveModelId === scene.activeModelId) {
      const modelTransform = scene.activeModel?.transform;
      if (!modelTransform) return;

      if (!isFiniteTransform(modelTransform)) {
        if (isFiniteTransform(transformMgr.transform)) {
          scene.updateModelTransform(scene.activeModelId, {
            position: transformMgr.transform.position.clone(),
            rotation: transformMgr.transform.rotation.clone(),
            scale: transformMgr.transform.scale.clone(),
          });
        }
        return;
      }

      if (!isFiniteTransform(transformMgr.transform)) {
        return;
      }

      const current = transformMgr.transform;
      const EPSILON = 0.0001;
      const posChanged = current.position.distanceToSquared(modelTransform.position) > EPSILON;
      const rotChanged =
        Math.abs(current.rotation.x - modelTransform.rotation.x) > EPSILON ||
        Math.abs(current.rotation.y - modelTransform.rotation.y) > EPSILON ||
        Math.abs(current.rotation.z - modelTransform.rotation.z) > EPSILON;
      const scaleChanged = current.scale.distanceToSquared(modelTransform.scale) > EPSILON;
      /**
       * Only a transform that is not a rigid translation changes the supports'
       * relation to the model: rotation and scale re-resolve contacts against the
       * surface. A plain drag is a translation, and its undo step is the same
       * delta — so it needs the two transforms, not a second copy of a
       * 20,000-entity support store. Two clones per gesture is what made the
       * pointerup of a drag hitch.
       *
       * A Z change counts too, but only on the gesture's first update: that is
       * the one moment the store still holds the pre-drag state, so a snapshot
       * taken there is exact. Later updates take the delta path.
       */
      const zChanged = Math.abs(current.position.z - modelTransform.position.z) > EPSILON;
      const needsSupportState = rotChanged || scaleChanged || zChanged;

      if (posChanged || rotChanged || scaleChanged) {
        const pending = pendingTransformHistoryRef.current;
        if (!pending || pending.modelId !== scene.activeModelId) {
          const beforeSupportSnapshot = needsSupportState ? captureTransformSupportSnapshot() : null;
          pendingTransformHistoryRef.current = {
            modelId: scene.activeModelId,
            before: {
              position: modelTransform.position.clone(),
              rotation: modelTransform.rotation.clone(),
              scale: modelTransform.scale.clone(),
            },
            after: {
              position: current.position.clone(),
              rotation: current.rotation.clone(),
              scale: current.scale.clone(),
            },
            description: pending?.description,
            supportBefore: beforeSupportSnapshot?.support,
          };
        } else {
          pending.after = {
            position: current.position.clone(),
            rotation: current.rotation.clone(),
            scale: current.scale.clone(),
          };
        }

        const isDirectTransformPath = !pendingTransformRef.current;
        scene.updateModelTransform(scene.activeModelId, current);

        const pendingAfter = pendingTransformHistoryRef.current;
        if (needsSupportState && pendingAfter && pendingAfter.modelId === scene.activeModelId) {
          pendingAfter.supportAfter = captureTransformSupportSnapshot().support;
        }

        if (isDirectTransformPath) {
          setSupportRenderRefreshNonce((prev) => prev + 1);
        }

        if (transformHistoryCommitRequestedRef.current) {
          window.requestAnimationFrame(() => {
            commitPendingTransformHistory(transformHistoryCommitNonceRef.current);
          });
        }
      }
    }
  }, [
    captureTransformSupportSnapshot,
    commitPendingTransformHistory,
    scene.activeModelId,
    scene.activeModel,
    displayActiveModelId,
    transformMgr.transform.position.x,
    transformMgr.transform.position.y,
    transformMgr.transform.position.z,
    transformMgr.transform.rotation.x,
    transformMgr.transform.rotation.y,
    transformMgr.transform.rotation.z,
    transformMgr.transform.scale.x,
    transformMgr.transform.scale.y,
    transformMgr.transform.scale.z,
    transformMgr.isTransforming,
    transformMgr.transformMode,
    isFiniteTransform,
  ]);

  useEffect(() => {
    const pending = pendingTransformHistoryRef.current;
    if (!pending) {
      transformHistoryCommitRequestedRef.current = false;
      return;
    }
    if (scene.activeModelId === pending.modelId) return;
    invalidatePendingTransformHistory();
  }, [invalidatePendingTransformHistory, scene.activeModelId]);

  // Wrap transform change to update local state.
  // Keep this callback stable during active drags to avoid callback-identity
  // churn feeding back into gizmo drag listeners/effects.
  const handleTransformChange = React.useCallback((pos: THREE.Vector3, rot: THREE.Euler, scl: THREE.Vector3) => {
    setIsTransforming(true);
    if (isScaleGestureRef.current) {
      // Scale gizmos already hold the starting bottom; the live snap would recompute the same Z.
      pendingTransformRef.current = { pos: pos.clone(), rot: rot.clone(), scl: scl.clone() };
      transformMgr.transformHook.setPosition(pos.x, pos.y, pos.z);
      transformMgr.transformHook.setRotation(rot.x, rot.y, rot.z);
      transformMgr.transformHook.setScale(scl.x, scl.y, scl.z);
      return;
    }
    onTransformChange(pos, rot, scl);
  }, [onTransformChange, pendingTransformRef, setIsTransforming, transformMgr.transformHook]);

  // 3. Slicing (Global context - operates on scene bounds, not just active model)
  const hasAnyEntries = React.useCallback((record: Record<string, unknown>) => {
    for (const _key in record) {
      return true;
    }
    return false;
  }, []);

  // Every collection, so a scene holding only one type is not reported empty.
  const hasSupportOrRaftGeometry = React.useMemo(() => {
    if (raftSettingsSnapshot.bottomMode !== 'off') return true;
    return SUPPORT_COLLECTION_KEYS.some((key) => hasAnyEntries(supportStateSnapshot[key]));
  }, [hasAnyEntries, raftSettingsSnapshot.bottomMode, supportStateSnapshot]);

  const slicingModels = React.useMemo(
    () => scene.models.filter(
      (model) => model.visible && sliceableModelIdSet.has(model.id) && activePlateModelIds.has(model.id),
    ),
    [activePlateModelIds, scene.models, sliceableModelIdSet],
  );
  const excludedSliceModelIds = React.useMemo(
    () => scene.models
      .filter((model) => model.visible && activePlateModelIds.has(model.id) && !sliceableModelIdSet.has(model.id))
      .map((model) => model.id),
    [activePlateModelIds, scene.models, sliceableModelIdSet],
  );

  // For non-printing workflows, avoid expensive world-triangle projection work by default.
  // Keep layer floor at 0 when support/raft geometry exists so layer-1 alignment is correct.
  //
  // Compute an accurate max Z from actual geometry vertices to match the slicing
  // engine's own max-Z computation.  The legacy sceneBounds path uses
  // Box3.applyMatrix4 which overestimates the envelope for rotated models.
  const accurateMaxZ = React.useMemo(() => {
    let maxZ = 0;
    for (const model of slicingModels) {
      const position = model.geometry.geometry.getAttribute('position');
      if (!position) continue;
      const center = model.geometry.center;
      const t = model.transform;
      const matrix = new THREE.Matrix4().compose(
        t.position,
        quaternionFromGlobalEuler(t.rotation),
        t.scale,
      );
      const me = matrix.elements;
      // worldZ = me[2]*vcx + me[6]*vcy + me[10]*vcz + me[14]
      const a = me[2], b = me[6], c = me[10], d = me[14];
      const src = position.array as Float32Array | number[];
      const count = position.count;
      for (let i = 0; i < count; i++) {
        const vx = src[i * 3] - center.x;
        const vy = src[i * 3 + 1] - center.y;
        const vz = src[i * 3 + 2] - center.z;
        const worldZ = a * vx + b * vy + c * vz + d;
        if (worldZ > maxZ) maxZ = worldZ;
      }
    }
    return maxZ;
  }, [slicingModels]);

  const fallbackZRange = React.useMemo(() => ({
    min: hasSupportOrRaftGeometry ? 0 : (scene.sceneBounds?.min.z ?? 0),
    max: slicingModels.length > 0 ? accurateMaxZ : 0,
  }), [hasSupportOrRaftGeometry, slicingModels.length, scene.sceneBounds, accurateMaxZ]);

  const normalizeToSlicerZRange = React.useCallback((range: { min: number; max: number }) => {
    const maxZMm = Math.max(0, Number(range.max) || 0);
    const buildHeightLimitMm = Math.max(0, Number(activePrinterProfile?.buildVolumeMm.height) || 0);
    const clampedMaxZMm = buildHeightLimitMm > 0
      ? Math.min(maxZMm, buildHeightLimitMm)
      : maxZMm;

    return {
      min: 0,
      max: clampedMaxZMm,
    };
  }, [activePrinterProfile?.buildVolumeMm.height]);

  const [sceneZRange, setSceneZRange] = useState(fallbackZRange);

  const setSceneZRangeIfChanged = React.useCallback((nextRange: { min: number; max: number }) => {
    setSceneZRange((previous) => {
      if (Object.is(previous.min, nextRange.min) && Object.is(previous.max, nextRange.max)) {
        return previous;
      }
      return nextRange;
    });
  }, []);

  const projectedZRangeCacheRef = React.useRef<Map<string, { min: number; max: number }>>(new Map());
  const buildProjectedZRangeCacheKey = React.useCallback(() => {
    const visibleSignature = slicingModels
      .map((model) => {
        const t = model.transform;
        return [
          model.id,
          model.geometry.geometry.uuid,
          t.position.x.toFixed(3),
          t.position.y.toFixed(3),
          t.position.z.toFixed(3),
          t.rotation.x.toFixed(3),
          t.rotation.y.toFixed(3),
          t.rotation.z.toFixed(3),
          t.scale.x.toFixed(3),
          t.scale.y.toFixed(3),
          t.scale.z.toFixed(3),
        ].join('|');
      })
      .join(';');

    return [
      visibleSignature,
      `support-refresh:${supportRenderRefreshNonce}`,
      `raft-mode:${raftSettingsSnapshot.bottomMode}`,
      // One entry per collection, so a change the key does not mention cannot
      // leave a stale projected-Z range cached.
      ...SUPPORT_COLLECTION_KEYS.map(
        (key) => `${key}:${countRecordEntries(supportStateSnapshot[key])}`,
      ),
    ].join('||');
  }, [
    raftSettingsSnapshot.bottomMode,
    slicingModels,
    supportRenderRefreshNonce,
    supportStateSnapshot,
  ]);

  useEffect(() => {
    // Projected world-triangle bounds are expensive.
    // Analysis can run on fallback bounds to keep mode-entry instant.
    // Printing needs accurate support/raft-aware bounds before a print artifact exists.
    // Export intentionally uses fallback bounds to avoid full-plate OOM spikes on entry.
    const needsAccurateZRange = scene.mode === 'printing' && !printingArtifact;
    const shouldUseSlicerAlignedRange = scene.mode === 'printing' || scene.mode === 'export';
    
    if (needsAccurateZRange) {
      const projectedZRangeCacheKey = buildProjectedZRangeCacheKey();
      const cached = projectedZRangeCacheRef.current.get(projectedZRangeCacheKey);
      if (cached) {
        setSceneZRangeIfChanged(cached);
        return;
      }

      // Defer expensive calculation to idle time to avoid RAF stalls on mode entry.
      let cancelled = false;
      let timeoutId: number | null = null;
      let idleId: number | null = null;

      const run = () => {
        if (cancelled) return;
        const projected = buildProjectedCrossSectionZRange(slicingModels);
        const baseRange = projected ?? fallbackZRange;
        const nextRange = shouldUseSlicerAlignedRange
          ? normalizeToSlicerZRange(baseRange)
          : baseRange;
        projectedZRangeCacheRef.current.set(projectedZRangeCacheKey, nextRange);
        if (projectedZRangeCacheRef.current.size > 8) {
          const oldest = projectedZRangeCacheRef.current.keys().next().value;
          if (oldest != null) projectedZRangeCacheRef.current.delete(oldest);
        }
        setSceneZRangeIfChanged(nextRange);
      };

      timeoutId = window.setTimeout(() => {
        const win = window as Window & {
          requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number;
        };
        if (typeof win.requestIdleCallback === 'function') {
          idleId = win.requestIdleCallback(() => run(), { timeout: 250 });
        } else {
          run();
        }
      }, 0);

      return () => {
        cancelled = true;
        if (timeoutId !== null) window.clearTimeout(timeoutId);
        if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
          window.cancelIdleCallback(idleId);
        }
      };
    } else {
      // Use fast fallback for non-export modes where projected bounds aren't required.
      const nextRange = shouldUseSlicerAlignedRange
        ? normalizeToSlicerZRange(fallbackZRange)
        : fallbackZRange;
      setSceneZRangeIfChanged(nextRange);
    }
  }, [
    buildProjectedZRangeCacheKey,
    normalizeToSlicerZRange,
    fallbackZRange,
    printingArtifact,
    scene.mode,
    slicingModels,
    setSceneZRangeIfChanged,
  ]);

  const slicing = useSlicingManager({
    hasGeometry: slicingModels.length > 0,
    zRange: sceneZRange,
    layerHeightMm: crossSectionLayerHeightMm,
  });

  // Scan an imported model while its blocking dialog is up, so the scene does
  // not start an island scan a beat after it appears. Small meshes only: the
  // scan is linear in triangles and the dialog must not sit on it for seconds.
  React.useLayoutEffect(() => {
    prefetchIslandScanRef.current = (model) => {
      const sourcePath = model.sourcePath?.trim();
      if (!sourcePath) return;
      if ((model.polygonCount ?? 0) > ISLAND_SCAN_PREFETCH_MAX_TRIANGLES) return;
      void prefetchIslandScanForImport({
        modelId: model.id,
        sourcePath,
        geometryUuid: model.geometry.geometry.uuid,
        center: model.geometry.center,
        transform: model.transform,
        settings: {
          layerHeightMm: slicing.layerHeightMm,
          ...ISLAND_SCAN_DEFAULTS,
          hasRaft: getRaftSettingsForModel(model.id).bottomMode !== 'off',
        },
      });
    };
  }, [slicing.layerHeightMm]);

  const estimatedSlicerLayerCount = React.useMemo(() => {
    if (slicingModels.length === 0) return 0;

    const layerHeightMm = Math.max(0.001, crossSectionLayerHeightMm || 0.05);
    const printableMaxZMm = Math.max(0, Number(sceneZRange.max) || 0);
    const buildHeightLimitMm = Math.max(0, Number(activePrinterProfile?.buildVolumeMm.height) || 0);
    const slicerHeightMm = buildHeightLimitMm > 0
      ? Math.min(printableMaxZMm, buildHeightLimitMm)
      : printableMaxZMm;

    return Math.max(0, Math.ceil(slicerHeightMm / layerHeightMm));
  }, [activePrinterProfile?.buildVolumeMm.height, crossSectionLayerHeightMm, sceneZRange.max, slicingModels.length]);

  const modelStatsEstimatedPrintTimeLabel = React.useMemo(() => {
    if (!activeMaterialProfile) return '—';

    if (slicingModels.length === 0) return '—';

    const totalLayers = estimatedSlicerLayerCount;
    if (totalLayers <= 0) return '—';

    const bottomLayers = Math.max(0, Math.min(totalLayers, Math.round(activeMaterialProfile.bottomLayerCount)));
    const normalLayers = Math.max(0, totalLayers - bottomLayers);

    const liftSec = activeMaterialProfile.liftSpeedMmMin > 0
      ? (activeMaterialProfile.liftDistanceMm / activeMaterialProfile.liftSpeedMmMin) * 60
      : 0;
    const retractSec = activeMaterialProfile.retractSpeedMmMin > 0
      ? (activeMaterialProfile.liftDistanceMm / activeMaterialProfile.retractSpeedMmMin) * 60
      : 0;
    const travelSecPerLayer = Math.max(0, liftSec + retractSec);

    const totalSec = (
      bottomLayers * (activeMaterialProfile.bottomExposureSec + travelSecPerLayer)
      + normalLayers * (activeMaterialProfile.normalExposureSec + travelSecPerLayer)
    );

    return formatEstimatedPrintTimeLabel(_, totalSec);
  }, [_, activeMaterialProfile, estimatedSlicerLayerCount, slicingModels.length]);

  const printingCurrentHeightMm = React.useMemo(() => {
    if (scene.mode !== 'printing') return null;
    if (printingPreviewTotalLayers <= 0) return null;

    const clampedLayer = Math.max(1, Math.min(Math.max(1, printingPreviewTotalLayers), printingSelectedLayer));
    const height = clampedLayer * crossSectionLayerHeightMm;
    return Math.min(Math.max(height, 0), Math.max(slicing.heightMm, 0));
  }, [crossSectionLayerHeightMm, printingPreviewTotalLayers, printingSelectedLayer, scene.mode, slicing.heightMm]);

  React.useEffect(() => {
    const handleLayerHotkeys = (event: CustomEvent) => {
      const { key, altKey, ctrlKey, metaKey } = event.detail;
      if (altKey || ctrlKey || metaKey) return;

      const isPrinting = scene.mode === 'printing';
      const isUp = key === 'ArrowUp' || (isPrinting && (key === 'w' || key === 'W'));
      const isDown = key === 'ArrowDown' || (isPrinting && (key === 's' || key === 'S'));
      if (!isUp && !isDown) return;

      const delta = isUp ? 1 : -1;

      if (isPrinting) {
        if (printingPreviewTotalLayers <= 0) return;
        const nextLayer = printingSelectedLayerRef.current + delta;
        handlePrintingLayerChange(nextLayer);
        return;
      }

      if (slicing.numLayers <= 0) return;
      slicing.setLayerIndex((previous) => previous + delta);
    };

    window.addEventListener('app-hotkey-keydown', handleLayerHotkeys as EventListener);
    return () => {
      window.removeEventListener('app-hotkey-keydown', handleLayerHotkeys as EventListener);
    };
  }, [handlePrintingLayerChange, printingPreviewTotalLayers, scene.mode, slicing.layerIndex, slicing.numLayers, slicing.setLayerIndex]);

  // Populate the import/export manager deps now that the slicing manager and the
  // select-all model state exist (breaks the TDZ/dependency cycle, mirrors the
  // hollowing manager). An insertion effect runs before every layout and passive
  // effect of the commit, children's included, so mount-time effects see real values;
  // assigned in render, it would keep Home out of the React Compiler.
  React.useInsertionEffect(() => {
    importExportDepsRef.current = {
      isDesktopRuntime,
      slicing: { layerIndex: slicing.layerIndex, setLayerIndex: slicing.setLayerIndex },
      isSelectAllModelsActive,
      setIsSelectAllModelsActive,
    };
  });

  React.useEffect(() => {
    const targetMicron = Math.max(1, Math.round(crossSectionLayerHeightMm * 1000));
    if (slicing.layerHeightMicron !== targetMicron) {
      slicing.setLayerHeightMicron(targetMicron);
    }
  }, [
    crossSectionLayerHeightMm,
    slicing.layerHeightMicron,
    slicing.setLayerHeightMicron,
  ]);

  React.useEffect(() => {
    const previousMode = previousSceneModeRef.current;
    const currentMode = scene.mode;

    if (previousMode !== 'printing' && currentMode === 'printing') {
      // Save the mode we were in before entering printing (for Back button to return to)
      modeBeforePrintingRef.current = previousMode;
      // Save the general (prepare/support) layer position before printing takes control.
      preservedNonPrintingLayerIndexRef.current = slicing.layerIndex;
      // Printing preview should always begin at the first layer.
      setPrintingSelectedLayer(1);
      setPrintingDisplayedLayer(1);
      printingSelectedLayerRef.current = 1;
    } else if (previousMode === 'printing' && currentMode !== 'printing') {
      // Restore general slider state so printing scrub position does not leak across modes.
      const preserved = preservedNonPrintingLayerIndexRef.current;
      if (preserved != null) {
        const clamped = Math.max(0, Math.min(Math.max(0, slicing.numLayers), Math.round(preserved)));
        slicing.setLayerIndex(clamped);
      }
      preservedNonPrintingLayerIndexRef.current = null;
    } else if (previousMode === 'export' && currentMode !== 'export') {
      // Export mode force-selects every visible model (for tinting). Collapse
      // back to the active model when leaving by any route, so the next tool
      // doesn't open with all meshes selected.
      if (scene.activeModelId) {
        scene.setSelectedModelIds([scene.activeModelId]);
      }
    }

    previousSceneModeRef.current = currentMode;
    setPreviousSceneMode(currentMode);
  }, [scene.mode, scene.activeModelId, scene.setSelectedModelIds, slicing.layerIndex, slicing.numLayers, slicing.setLayerIndex]);


  // Lock printing workspace when no models exist
  React.useEffect(() => {
    if (scene.models.length === 0 && scene.mode === 'printing') {
      // Reset to prepare mode if we delete the last model while in printing
      setMode('prepare');
      slicedPlates.clear();
    }
  }, [scene.models.length, scene.mode, scene, slicedPlates]);

  // Track whether the profile settings modal is currently open so we can
  // defer the printing-workspace kick until after the user closes it.
  const isProfileModalOpenRef = React.useRef(false);
  const pendingPrintingKickRef = React.useRef(false);
  React.useEffect(() => {
    const handler = (e: Event) => {
      const isOpen = (e as CustomEvent<{ isOpen: boolean }>).detail.isOpen;
      isProfileModalOpenRef.current = isOpen;
      if (!isOpen && pendingPrintingKickRef.current) {
        pendingPrintingKickRef.current = false;
        setMode('prepare');
        setShowPrintingResliceModal(true);
      }
    };
    window.addEventListener(PROFILE_SETTINGS_MODAL_OPEN_CHANGE_EVENT, handler);
    return () => window.removeEventListener(PROFILE_SETTINGS_MODAL_OPEN_CHANGE_EVENT, handler);
  }, [scene]);

  // If artifact becomes invalid while already in printing workspace, kick back and show modal.
  // If the profile settings modal is currently open, defer until it closes.
  React.useEffect(() => {
    if (scene.mode === 'printing' && isActiveSliceStale) {
      if (isProfileModalOpenRef.current) {
        pendingPrintingKickRef.current = true;
      } else {
        setMode('prepare');
        setShowPrintingResliceModal(true);
      }
    }
  }, [isActiveSliceStale, scene.mode, scene]);

  // Auto-trigger upload/print when entering printing workspace via a Slice & Upload / Slice & Print intent
  React.useEffect(() => {
    if (scene.mode !== 'printing') return;
    if (!printingArtifact) return;
    const action = pendingPostSliceActionRef.current;
    if (!action) return;
    pendingPostSliceActionRef.current = null;
    if (action === 'print') pendingAutoStartPrintRef.current = true;

    const preselected = preSliceUploadSelectionRef.current;
    preSliceUploadSelectionRef.current = null;
    if (preselected) {
      const preselectedTarget = printableConnectedPrinterFleet.find((device) => device.id === preselected.deviceId) ?? null;
      if (preselectedTarget) {
        void performSendToPrinter(preselectedTarget, preselected.materialId);
        return;
      }
    }

    void handleSendToPrinter();
  }, [scene.mode, printingArtifact, handleSendToPrinter, performSendToPrinter, printableConnectedPrinterFleet]);

  // After a Slice & Print upload, auto-start print when plate is ready
  React.useEffect(() => {
    if (!pendingAutoStartPrintRef.current) return;
    if (!printingReadyPlateId || !printingTargetDevice?.connected) return;
    pendingAutoStartPrintRef.current = false;
    void handlePrintNow();
  }, [printingReadyPlateId, printingTargetDevice?.connected, handlePrintNow]);

  React.useLayoutEffect(() => {
    if (scene.mode !== 'printing') return;
    const clamped = Math.max(1, Math.min(Math.max(1, printingPreviewTotalLayers), printingSelectedLayer));

    // Keep 3D cross-section in lock-step with selected PNG layer.
    // Use 1-based layer index here so layer 1 still produces a real cut plane.
    const targetLayerIndex = Math.max(1, clamped);
    if (slicing.layerIndex === targetLayerIndex) {
      return;
    }
    slicing.setLayerIndex(targetLayerIndex);
  }, [
    scene.mode,
    printingPreviewTotalLayers,
    printingSelectedLayer,
    slicing.layerIndex,
    slicing.setLayerIndex,
  ]);

  // 4. Islands (needs geom & transform & layerHeight)
  const islands = useIslandManager({
    geom: scene.geom,
    transform: transformMgr.transform,
    layerHeightMm: slicing.layerHeightMm
  });

  // Islands PoC — fresh, tab-agnostic hook (true world-space). Mounted in the
  // Support tab; relocatable to Analysis with a one-line move. supportTips is
  // injected (no src/supports coupling in the Islands module).
  const modelRaycastRef = React.useRef<((start: THREE.Vector3, end: THREE.Vector3) => boolean) | null>(null);
  const [supportTips, setSupportTips] = React.useState<THREE.Vector3[]>([]);
  const supportTipsRef = React.useRef<THREE.Vector3[]>([]);

  React.useEffect(() => {
    const updateSupportTips = () => {
      const snap = getSupportSnapshot();
      const tips: THREE.Vector3[] = [];
      const activeModelId = scene.activeModel?.id;
      if (!activeModelId) {
        if (supportTipsRef.current.length > 0) {
          supportTipsRef.current = [];
          setSupportTips([]);
        }
        return;
      }

      const addPos = (pos?: { x: number; y: number; z: number }, modelId?: string) => {
        if (pos && modelId === activeModelId) {
          tips.push(new THREE.Vector3(pos.x, pos.y, pos.z));
        }
      };

      // Every declared contact, in registry order.
      for (const descriptor of SUPPORT_TYPES) {
        const contacts = contactEndpointsFor(descriptor.id);
        if (contacts.length === 0) continue;

        const collection = snap[descriptor.location.key as SupportCollectionKey] as unknown as
          Record<string, { modelId?: string }>;
        for (const entity of Object.values(collection ?? {})) {
          for (const { field } of contacts) {
            const contact = (entity as unknown as Record<string, { pos?: { x: number; y: number; z: number } }>)[field];
            if (contact?.pos) addPos(contact.pos, entity.modelId);
          }
        }
      }

      // A hover writes the support state (and notifies) without moving a tip.
      // Calling setState here on every notification schedules a page render
      // even when the updater returns the previous array; compare first.
      const previous = supportTipsRef.current;
      const unchanged = previous.length === tips.length
        && tips.every((tip, index) => previous[index].equals(tip));
      if (unchanged) return;
      supportTipsRef.current = tips;
      setSupportTips(tips);
    };

    updateSupportTips();
    return subscribeSupportState(updateSupportTips);
  }, [scene.activeModel?.id]);

  // useSyncExternalStore, not a one-shot effect: the module-level busy flag
  // lives in AutoSupportPanel, and a hot reload swaps the module's listener
  // set. useSyncExternalStore re-subscribes when the subscribe function's
  // identity changes, so the Generating modal keeps working across HMR —
  // a `useEffect(..., [])` closure stays bound to the dead listener set.
  const autoSupportBusy = React.useSyncExternalStore(subscribeAutoSupportBusy, getAutoSupportBusy, getAutoSupportBusy);
  const autoSupportProgress = React.useSyncExternalStore(subscribeAutoSupportProgress, getAutoSupportProgress, getAutoSupportProgress);
  const orientationBusy = React.useSyncExternalStore(subscribeOrientationBusy, getOrientationBusy, getOrientationBusy);

  const islandsPoc = useIslands({
    geom: scene.geom,
    transform: transformMgr.transform,
    layerHeightMm: slicing.layerHeightMm,
    supportTips,
    plateZ: 0,
    modelId: scene.activeModel?.id,
    sourcePath: scene.activeModel?.sourcePath,
    activeTab: scene.mode,
    hasRaft: getRaftSettingsForModel(scene.activeModel?.id).bottomMode !== 'off',
  });

  // Blocking progress overlays are modal: while one is up it owns Escape, so
  // the key never reaches whatever is behind it.
  // Generating Supports is one run made of ordered passes: the island scan's,
  // when the model had no islands yet, and then the placement pipeline's. Each
  // channel numbers its own passes from 1, so placement continues the count by
  // however many scan passes this run covered.
  const [autoSupportScanSteps, setAutoSupportScanSteps] = React.useState(0);
  const scanPhaseCount = islandsPoc.scanProgress?.phaseCount ?? 0;
  React.useEffect(() => {
    if (!autoSupportBusy) {
      setAutoSupportScanSteps(0);
      return;
    }
    if (islandsPoc.scanning && scanPhaseCount > 0) setAutoSupportScanSteps(scanPhaseCount);
  }, [autoSupportBusy, islandsPoc.scanning, scanPhaseCount]);

  const autoSupportRunProgress = React.useMemo<ScanProgress | null>(() => {
    if (islandsPoc.scanning) {
      const scan = islandsPoc.scanProgress;
      if (!scan?.phaseCount) return scan;
      return { ...scan, phaseCount: scan.phaseCount + AUTO_PLACE_STEP_COUNT };
    }
    const placement = autoSupportProgress;
    if (!placement) return null;
    if (!placement.phaseNumber) return placement;
    return {
      ...placement,
      phaseNumber: autoSupportScanSteps + placement.phaseNumber,
      phaseCount: autoSupportScanSteps + (placement.phaseCount ?? AUTO_PLACE_STEP_COUNT),
    };
  }, [islandsPoc.scanning, islandsPoc.scanProgress, autoSupportProgress, autoSupportScanSteps]);

  // Only a scan the user asked for owns the screen; the background pass a model
  // edit starts reports through the panels and never blocks.
  const islandsScanBlocks = islandsPoc.scanning && islandsPoc.scanKind !== 'auto';
  useEscapeToClose(islandsScanBlocks && !autoSupportDrivingScan, undefined);
  useEscapeToClose(autoSupportBusy, undefined);
  useEscapeToClose(orientationBusy, undefined);
  useEscapeToClose(isExporting, undefined);

  // 5. Supports
  const supports = useSupportInteractionManager({ mode: scene.mode });

  const finalizeMirrorSessionRef = React.useRef<() => void>(() => {});

  const handleModeChange = React.useCallback((nextMode: typeof scene.mode) => {
    if (scene.models.length === 0 && nextMode !== 'prepare') {
      setMode('prepare');
      return;
    }
    // A sliced bed anywhere is enough to enter the printing workspace: the preview follows the
    // bed being worked on, so a bed with no slice of its own shows none rather than locking the
    // workspace behind whichever bed you happen to be standing on.
    if (nextMode === 'printing' && !hasSlicedPlate) {
      return;
    }
    if (nextMode === 'printing' && isActiveSliceStale) {
      setShowPrintingResliceModal(true);
      return;
    }
    if (scene.mode === 'prepare' && nextMode !== 'prepare') {
      suppressTransformPersistenceCycles(10);
      finalizeMirrorSessionRef.current();
    }
    setMode(nextMode);
  }, [hasSlicedPlate, isActiveSliceStale, scene, setMode, suppressTransformPersistenceCycles]);

  const handleAddPrinterFromOnboarding = React.useCallback(() => {
    openProfileSettingsModal('printer', { openPrinterLibrary: true });
  }, []);

  const handleUseWithoutPrinter = React.useCallback(() => {
    setAllowPrepareWithoutPrinter(true);
  }, []);

  // Mark the client as hydrated so the onboarding wizard (and top-bar chrome
  // gating) only render after mount, avoiding SSR/client mismatches.
  React.useEffect(() => {
    setOnboardingMounted(true);
  }, []);

  // Reopen the wizard whenever there are no printer profiles. Once active it
  // stays latched until onExit, so the finalization step can play after adding.
  React.useEffect(() => {
    if (onboardingMounted && !hasPrinterProfiles) {
      setWizardActive(true);
    }
  }, [onboardingMounted, hasPrinterProfiles]);

  // DEBUG: Ctrl+Shift+O re-runs the onboarding wizard. Lifts the session latch
  // and drops this session's "use without printer" state so the wizard reappears
  // even when a printer profile already exists.
  React.useEffect(() => {
    let wasActive = false;
    const unsubscribe = hotkeyStore.subscribe(() => {
      const isActive = isActionActiveSync('DEBUG', 'RE_RUN_ONBOARDING');
      if (isActive && !wasActive) {
        setWizardActive(true);
        setAllowPrepareWithoutPrinter(false);
      }
      wasActive = isActive;
    });
    return unsubscribe;
  }, []);

  // Temporary: LYS Ghost Viewer State
  const [ghostData, setGhostData] = React.useState<any>(null);
  const LysGhostOverlay = React.useMemo(
    () => {
      const loader = getPluginSceneOverlayLoader('lys-import');
      return loader ? React.lazy(loader) : null;
    },
    [],
  );

  const computeModelWorldBounds = React.useCallback((
    model: (typeof scene.models)[number],
    transformOverride?: typeof model.transform,
    volumeBounds?: THREE.Box3 | null,
  ) => {
    const t = transformOverride ?? model.transform;

    if (shouldUsePreciseBoundsForTransform(t)) {
      return computePreciseModelWorldBounds(model.geometry, t);
    }

    const approxBounds = computeApproxModelWorldBounds(model.geometry, t);

    if (!volumeBounds) {
      return approxBounds;
    }

    if (!isBoundsOutsideVolume(approxBounds, volumeBounds, 0.01)) {
      return approxBounds;
    }

    return computePreciseModelWorldBounds(model.geometry, t);
  }, []);

  const buildVolumeBounds = React.useMemo(() => {
    if (!scene.view3dSettings.enabled) return null;

    const { minX, minY, maxX, maxY } = plateLocalRect({
      widthMm: scene.view3dSettings.widthMm,
      depthMm: scene.view3dSettings.depthMm,
      originMode: scene.view3dSettings.originMode,
    });

    return new THREE.Box3(
      new THREE.Vector3(minX, minY, 0),
      new THREE.Vector3(maxX, maxY, scene.view3dSettings.maxZMm),
    );
  }, [
    scene.view3dSettings.depthMm,
    scene.view3dSettings.enabled,
    scene.view3dSettings.maxZMm,
    scene.view3dSettings.originMode,
    scene.view3dSettings.widthMm,
  ]);

  const outsidePlateModelIds = React.useMemo(() => {
    if (!buildVolumeBounds) return [] as string[];
    const BUILD_VOLUME_BOUNDS_EPS_MM = 0.01;

    return scene.models
      .filter((model) => model.visible)
      .filter((model) => {
        const volume = volumeBoundsForModel(model) ?? buildVolumeBounds;
        const effectiveTransform =
          (scene.activeModelId === model.id && displayActiveModelId === scene.activeModelId)
            ? transformMgr.transform
            : model.transform;
        const bounds = computeModelWorldBounds(model, effectiveTransform, volume);
        return isBoundsOutsideVolume(bounds, volume, BUILD_VOLUME_BOUNDS_EPS_MM);
      })
      .map((model) => model.id);
  }, [
    buildVolumeBounds,
    computeModelWorldBounds,
    displayActiveModelId,
    scene.activeModelId,
    scene.models,
    transformMgr.transform,
    volumeBoundsForModel,
  ]);

  const inBoundsModelIds = React.useMemo(() => {
    const outsideSet = new Set(outsidePlateModelIds);
    return scene.models
      .filter((model) => model.visible)
      .filter((model) => !outsideSet.has(model.id))
      .map((model) => model.id);
  }, [outsidePlateModelIds, scene.models]);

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

  const getArrangeTransform = React.useCallback((model: (typeof scene.models)[number]) => {
    if (
      scene.activeModelId
      && model.id === scene.activeModelId
      && displayActiveModelId === scene.activeModelId
    ) {
      return transformMgr.transform;
    }
    return model.transform;
  }, [displayActiveModelId, scene.activeModelId, transformMgr.transform]);

  const supportBoundsByModelId = React.useMemo(() => {
    // Both tools that size a model by what it carries: an arrange packs around supports,
    // and a duplicate has to leave room for the source's. The Duplicate tool is its own
    // rail mode, so asking for the Arrange mode here left its previews sized without them.
    if (
      scene.mode !== 'prepare'
      || (transformMgr.transformMode !== 'arrange' && transformMgr.transformMode !== 'duplicate')
    ) {
      return EMPTY_SUPPORT_BOUNDS_BY_MODEL_ID;
    }

    const cached = supportBoundsCache.get(supportStateSnapshot);
    if (cached && cached.raft === raftSettingsSnapshot) return cached.bounds;

    const boundsByModelId = new Map<string, THREE.Box3>();

    const ensureBounds = (modelId: string) => {
      let bounds = boundsByModelId.get(modelId);
      if (!bounds) {
        bounds = new THREE.Box3();
        boundsByModelId.set(modelId, bounds);
      }
      return bounds;
    };

    const expand = (modelId: string | null | undefined, pos: { x: number; y: number; z: number } | null | undefined, radiusMm = 0) => {
      if (!modelId || !pos) return;
      const bounds = ensureBounds(modelId);
      const radius = Math.max(0, radiusMm);
      bounds.expandByPoint(new THREE.Vector3(pos.x - radius, pos.y - radius, pos.z - radius));
      bounds.expandByPoint(new THREE.Vector3(pos.x + radius, pos.y + radius, pos.z + radius));
    };

    // Which model each knot belongs to, from the `hostedBy knots` edges every
    // type declares. A brace lands under both its ends because it declares two.
    const knotModelById = new Map<string, string>();
    for (const descriptor of SUPPORT_TYPES) {
      const fields = knotFields(descriptor);
      if (fields.length === 0) continue;

      const collection = supportStateSnapshot[descriptor.location.key as SupportCollectionKey] as unknown as
        Record<string, Record<string, unknown>>;
      for (const entity of Object.values(collection ?? {})) {
        const modelId = entity.modelId as string | undefined;
        if (!modelId) continue;
        for (const field of fields) {
          const knotId = entity[field];
          if (typeof knotId === 'string') knotModelById.set(knotId, modelId);
        }
      }
    }

    for (const root of Object.values(supportStateSnapshot.roots)) {
      expand(root.modelId, root.transform?.pos, Math.max(0.001, root.diameter / 2));
      expand(root.modelId, {
        x: root.transform.pos.x,
        y: root.transform.pos.y,
        z: root.transform.pos.z + Math.max(0, root.diskHeight) + Math.max(0, root.coneHeight),
      }, Math.max(0.001, root.diameter / 2));
    }

    if (raftSettingsSnapshot.bottomMode !== 'off') {
      const rootsByModel = new Map<string, SupportBaseCircle[]>();

      for (const root of Object.values(supportStateSnapshot.roots)) {
        if (!root.modelId) continue;
        if (!rootsByModel.has(root.modelId)) rootsByModel.set(root.modelId, []);
        rootsByModel.get(root.modelId)!.push({
          x: root.transform.pos.x,
          y: root.transform.pos.y,
          r: root.diameter / 2,
        });
      }

      for (const [modelId, circles] of rootsByModel) {
        if (circles.length === 0) continue;

        const thickness = raftSettingsSnapshot.bottomMode === 'line' ? raftSettingsSnapshot.lineHeightMm : raftSettingsSnapshot.thickness;
        const chamferInset = Math.max(0, thickness) * Math.tan((Math.PI / 180) * (90 - Math.min(90, Math.max(45, raftSettingsSnapshot.chamferAngle))));
        const wallInset = raftSettingsSnapshot.wallEnabled ? Math.max(0, raftSettingsSnapshot.wallThickness) : 0;
        const dynamicMargin = 0.2 + Math.max(chamferInset, wallInset);

        const baseProfile = computeFootprint(circles, {
          marginMm: dynamicMargin,
          samplesPerCircle: 24,
        });

        if (!baseProfile || baseProfile.length < 3) continue;

        const outerProfile = raftSettingsSnapshot.wallEnabled
          ? computeRaftOuterBoundary(baseProfile, raftSettingsSnapshot)
          : baseProfile;

        const raftTopZ = raftSettingsSnapshot.bottomMode === 'line'
          ? raftSettingsSnapshot.lineHeightMm
          : raftSettingsSnapshot.thickness;
        const raftMaxZ = raftTopZ + (raftSettingsSnapshot.wallEnabled ? raftSettingsSnapshot.wallHeight : 0);

        for (const p of outerProfile) {
          expand(modelId, { x: p.x, y: p.y, z: 0 }, 0);
          expand(modelId, { x: p.x, y: p.y, z: raftMaxZ }, 0);
        }
      }
    }

    // Every type's joints and declared contacts, so each one grows the bounds.
    for (const descriptor of SUPPORT_TYPES) {
      const collection = supportStateSnapshot[descriptor.location.key as SupportCollectionKey] as unknown as
        Record<string, { modelId?: string; segments?: Segment[] }>;

      for (const entity of Object.values(collection ?? {})) {
        const modelId = entity.modelId;
        if (!modelId) continue;

        for (const seg of entity.segments ?? []) {
          expand(modelId, seg.topJoint?.pos, Math.max(0.001, (seg.topJoint?.diameter ?? seg.diameter) / 2));
          expand(modelId, seg.bottomJoint?.pos, Math.max(0.001, (seg.bottomJoint?.diameter ?? seg.diameter) / 2));
        }

        for (const { kind, field } of contactEndpointsFor(descriptor.id)) {
          const contact = (entity as unknown as Record<string, unknown>)[field];
          if (!contact) continue;
          // A disk carries its contact diameter directly; a cone in its profile.
          const c = contact as { pos: { x: number; y: number; z: number }; contactDiameterMm?: number; profile?: { contactDiameterMm?: number } };
          const diameter = kind === 'disk' ? c.contactDiameterMm : c.profile?.contactDiameterMm;
          expand(modelId, c.pos, Math.max(0.001, (diameter ?? 0.002) / 2));
        }
      }
    }

    // A knot with no hosting entity falls back to the shaft it sits on.
    for (const knot of Object.values(supportStateSnapshot.knots)) {
      const modelId = knotModelById.get(knot.id)
        ?? modelIdOfParentShaft(supportStateSnapshot, knot.parentShaftId);
      expand(modelId, knot.pos, Math.max(0.001, (knot.diameter ?? 1.2) / 2));
    }

    supportBoundsCache.set(supportStateSnapshot, { raft: raftSettingsSnapshot, bounds: boundsByModelId });
    return boundsByModelId;
  }, [
    scene.mode,
    transformMgr.transformMode,
    supportStateSnapshot,
    raftSettingsSnapshot,
  ]);

  const getModelSupportAwareDimensionsMm = React.useCallback((
    model: (typeof scene.models)[number],
    rotationZOverride?: number,
    transformOverride?: (typeof scene.models)[number]['transform'],
  ) => {
    const t = transformOverride ?? getArrangeTransform(model);
    const effectiveTransform = {
      position: t.position.clone(),
      rotation: new THREE.Euler(
        t.rotation.x,
        t.rotation.y,
        rotationZOverride ?? t.rotation.z,
        t.rotation.order,
      ),
      scale: t.scale.clone(),
    };

    const meshApproxBounds = computeApproxModelWorldBounds(
      model.geometry,
      effectiveTransform,
    );
    const meshFootprint = computeProjectedFootprintSize(
      model.geometry,
      effectiveTransform.rotation,
      effectiveTransform.scale,
    );

    const approxCenterX = (meshApproxBounds.min.x + meshApproxBounds.max.x) * 0.5;
    const approxCenterY = (meshApproxBounds.min.y + meshApproxBounds.max.y) * 0.5;

    let minX = approxCenterX - (meshFootprint.width * 0.5);
    let maxX = approxCenterX + (meshFootprint.width * 0.5);
    let minY = approxCenterY - (meshFootprint.depth * 0.5);
    let maxY = approxCenterY + (meshFootprint.depth * 0.5);
    let minZ = meshApproxBounds.min.z;
    let maxZ = meshApproxBounds.max.z;

    const supportBoundsBase = supportBoundsByModelId.get(model.id);
    if (supportBoundsBase && !supportBoundsBase.isEmpty()) {
      const sourceMatrix = new THREE.Matrix4().compose(
        model.transform.position,
        new THREE.Quaternion().setFromEuler(model.transform.rotation),
        model.transform.scale,
      );
      const targetMatrix = new THREE.Matrix4().compose(
        effectiveTransform.position,
        new THREE.Quaternion().setFromEuler(effectiveTransform.rotation),
        effectiveTransform.scale,
      );
      const delta = new THREE.Matrix4().multiplyMatrices(targetMatrix, sourceMatrix.clone().invert());
      const transformedSupportBounds = supportBoundsBase.clone().applyMatrix4(delta);

      minX = Math.min(minX, transformedSupportBounds.min.x);
      maxX = Math.max(maxX, transformedSupportBounds.max.x);
      minY = Math.min(minY, transformedSupportBounds.min.y);
      maxY = Math.max(maxY, transformedSupportBounds.max.y);
      minZ = Math.min(minZ, transformedSupportBounds.min.z);
      maxZ = Math.max(maxZ, transformedSupportBounds.max.z);
    }

    return {
      width: Math.max(2, maxX - minX),
      depth: Math.max(2, maxY - minY),
      height: Math.max(2, maxZ - minZ),
    };
  }, [getArrangeTransform, supportBoundsByModelId]);

  const getModelSupportAwareFootprintPolygon = React.useCallback((
    model: (typeof scene.models)[number],
    rotationZOverride?: number,
    transformOverride?: (typeof scene.models)[number]['transform'],
  ) => {
    const t = transformOverride ?? getArrangeTransform(model);
    const effectiveTransform = {
      position: t.position.clone(),
      rotation: new THREE.Euler(
        t.rotation.x,
        t.rotation.y,
        rotationZOverride ?? t.rotation.z,
        t.rotation.order,
      ),
      scale: t.scale.clone(),
    };

    const points = computeProjectedFootprintHull(
      model.geometry,
      effectiveTransform.rotation,
      effectiveTransform.scale,
    ).map((point) => new THREE.Vector2(
      point.x + effectiveTransform.position.x,
      point.y + effectiveTransform.position.y,
    ));

    const supportBoundsBase = supportBoundsByModelId.get(model.id);
    if (supportBoundsBase && !supportBoundsBase.isEmpty()) {
      const sourceMatrix = new THREE.Matrix4().compose(
        model.transform.position,
        new THREE.Quaternion().setFromEuler(model.transform.rotation),
        model.transform.scale,
      );
      const targetMatrix = new THREE.Matrix4().compose(
        effectiveTransform.position,
        new THREE.Quaternion().setFromEuler(effectiveTransform.rotation),
        effectiveTransform.scale,
      );
      const delta = new THREE.Matrix4().multiplyMatrices(targetMatrix, sourceMatrix.clone().invert());
      const transformedSupportBounds = supportBoundsBase.clone().applyMatrix4(delta);
      points.push(
        new THREE.Vector2(transformedSupportBounds.min.x, transformedSupportBounds.min.y),
        new THREE.Vector2(transformedSupportBounds.max.x, transformedSupportBounds.min.y),
        new THREE.Vector2(transformedSupportBounds.max.x, transformedSupportBounds.max.y),
        new THREE.Vector2(transformedSupportBounds.min.x, transformedSupportBounds.max.y),
      );
    }

    if (points.length < 3) {
      const dims = getModelSupportAwareDimensionsMm(model, rotationZOverride, transformOverride);
      return [
        new THREE.Vector2(effectiveTransform.position.x - dims.width * 0.5, effectiveTransform.position.y - dims.depth * 0.5),
        new THREE.Vector2(effectiveTransform.position.x + dims.width * 0.5, effectiveTransform.position.y - dims.depth * 0.5),
        new THREE.Vector2(effectiveTransform.position.x + dims.width * 0.5, effectiveTransform.position.y + dims.depth * 0.5),
        new THREE.Vector2(effectiveTransform.position.x - dims.width * 0.5, effectiveTransform.position.y + dims.depth * 0.5),
      ];
    }

    const sorted = points
      .map((point) => point.clone())
      .sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
    const cross = (o: THREE.Vector2, a: THREE.Vector2, b: THREE.Vector2) =>
      (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower: THREE.Vector2[] = [];
    for (const point of sorted) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) {
        lower.pop();
      }
      lower.push(point);
    }
    const upper: THREE.Vector2[] = [];
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const point = sorted[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) {
        upper.pop();
      }
      upper.push(point);
    }
    upper.pop();
    lower.pop();
    return lower.concat(upper);
  }, [getArrangeTransform, getModelSupportAwareDimensionsMm, supportBoundsByModelId]);

  const getModelSupportAwareFootprintPolygonRef = React.useRef(getModelSupportAwareFootprintPolygon);
  React.useEffect(() => {
    getModelSupportAwareFootprintPolygonRef.current = getModelSupportAwareFootprintPolygon;
  }, [getModelSupportAwareFootprintPolygon]);

  const sleep = React.useCallback((ms: number) => new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  }), []);

  const arrange = useArrangeManager({
    scene,
    transformMgr,
    sleep,
    displayActiveModelId,
    setDisplayActiveModelId,
    setSupportRenderRefreshNonce,
    supportBoundsByModelId,
    arrangeSpacingMm,
    getArrangeTransform,
    getModelSupportAwareDimensionsMm,
    getModelSupportAwareFootprintPolygonRef,
  });
  const {
    arrangePrecisionMode,
    setArrangePrecisionMode,
    arrangeAllowRotateOnZ,
    setArrangeAllowRotateOnZ,
    arrangeLayoutMode,
    setArrangeLayoutMode,
    arrangeAnchorMode,
    setArrangeAnchorMode,
    arrangeArrayCountX,
    setArrangeArrayCountX,
    arrangeArrayCountY,
    setArrangeArrayCountY,
    arrangeArrayCountZ,
    setArrangeArrayCountZ,
    arrangeArrayGapX,
    setArrangeArrayGapX,
    arrangeArrayGapY,
    setArrangeArrayGapY,
    arrangeArrayGapZ,
    setArrangeArrayGapZ,
    activeArrangeOperation,
    setActiveArrangeOperation,
    isAutoArranging,
    setIsAutoArranging,
    arrangeOverlayElapsedSec,
    setArrangeOverlayElapsedSec,
    arrangeOverlayModelCount,
    setArrangeOverlayModelCount,
    duplicateTotalCopies,
    setDuplicateTotalCopies,
    duplicateSpacingMm,
    setDuplicateSpacingMm,
    showArrangeBlockingOverlay,
    arrangeOverlayContent,
    arrangeOverlayElapsedLabel,
    duplicateLayoutMode,
    setDuplicateLayoutMode,
    duplicatePrecisionMode,
    setDuplicatePrecisionMode,
    duplicateArrayCountX,
    setDuplicateArrayCountX,
    duplicateArrayCountY,
    setDuplicateArrayCountY,
    duplicateArrayCountZ,
    setDuplicateArrayCountZ,
    duplicateArrayGapX,
    setDuplicateArrayGapX,
    duplicateArrayGapY,
    setDuplicateArrayGapY,
    duplicateArrayGapZ,
    setDuplicateArrayGapZ,
    isDuplicating,
    setIsDuplicating,
    duplicatePreviewTransforms,
    setDuplicatePreviewTransforms,
    duplicateGhostPlateOffsets,
    setDuplicateGhostPlateOffsets,
    arrangeArrayPreviewItems,
    setArrangeArrayPreviewItems,
    duplicateSourcePreviewTransform,
    setDuplicateSourcePreviewTransform,
    duplicateApplySourceModel,
    setDuplicateApplySourceModel,
    duplicateApplySourceTransform,
    setDuplicateApplySourceTransform,
    effectiveDuplicateTotalCopies,
    isDuplicateSetupBlockingArrange,
    buildHighPrecisionArrangeSupportLocalPoints,
    buildHighPrecisionArrangeModels,
    resolveArrangeVisibleModels,
    applyArrangeTransforms,
    handleAutoArrangeModels,
    handleHighPrecisionArrangeModels,
    computeManualArrayArrangeUpdates,
    handleManualArrayArrangeModels,
    computeArrangeSlots,
    handleConfirmDuplicate,
    handleFillPlateDuplicate,
  } = arrange;

  const setTransformModeWithMirrorFinalize = React.useCallback((nextMode: TransformMode) => {
    if (transformMgr.transformMode === 'mirror' && nextMode !== 'mirror') {
      suppressTransformPersistenceCycles(10);
      finalizeMirrorSessionRef.current();
    }
    setTransformMode(nextMode);
  }, [suppressTransformPersistenceCycles, transformMgr.transformMode, setTransformMode]);

  // Keep the history origin mirror current, and wire the restore now that both
  // setters exist. The restore is assigned on every render (no dep array) so it
  // always closes over today's mode — a stale closure would switch to the tool
  // that was current when the effect last ran.
  React.useEffect(() => {
    historyOriginRef.current = {
      appMode: scene.mode,
      transformMode: transformMgr.transformMode,
      selection: { activeModelId: scene.activeModelId, modelIds: [...scene.selectedModelIds] },
    };
  }, [scene.mode, transformMgr.transformMode, scene.activeModelId, scene.selectedModelIds]);

  // Bring back the models the undone entry was made on. Run on the tick the history
  // subscriber bumps, not in the subscriber: an undo that restores a deleted model
  // only has it in `scene.models` once that render lands.
  // Only the tick starts this; the rest is read as it stands when it fires.
  const restorePendingHistorySelection = React.useEffectEvent(() => {
    const pending = pendingHistorySelectionRef.current;
    pendingHistorySelectionRef.current = null;
    if (!pending) return;
    const current = { activeModelId: scene.activeModelId, modelIds: scene.selectedModelIds };
    if (pending.before && !sameHistorySelection(pending.before, current)) {
      historyFocusPendingRef.current = true;
      return;
    }
    const byId = new Map(scene.models.map((model) => [model.id, model] as const));
    const next = resolveHistorySelection(
      pending.saved,
      current,
      (id) => {
        const model = byId.get(id);
        return Boolean(model) && !isSceneModelPlateLocked(model!);
      },
    );
    if (!next) return;
    scene.setSelectedModelIds(next.modelIds);
    setActiveModelId(next.activeModelId);
    historyFocusPendingRef.current = true;
  });
  React.useEffect(() => {
    restorePendingHistorySelection();
  }, [historyTransformResyncTick]);

  // Then frame it, the way F does, once the camera controller has the new selection.
  React.useEffect(() => {
    if (!historyFocusPendingRef.current) return;
    historyFocusPendingRef.current = false;
    window.dispatchEvent(new Event('camera-fit-request'));
  }, [scene.activeModelId, scene.selectedModelIds]);

  const historyOriginToolPendingRef = React.useRef(false);

  React.useEffect(() => {
    restoreHistoryOriginRef.current = (origin: HistoryOrigin) => {
      if (isAppMode(origin.appMode) && origin.appMode !== scene.mode) {
        // The workspace switch must not put back the workspace's remembered tool over this one.
        historyOriginToolPendingRef.current = isTransformMode(origin.transformMode);
        if (scene.mode === 'prepare' && origin.appMode !== 'prepare') {
          suppressTransformPersistenceCycles(10);
          finalizeMirrorSessionRef.current();
        }
        setMode(origin.appMode);
      }
      if (isTransformMode(origin.transformMode) && origin.transformMode !== transformMgr.transformMode) {
        setTransformModeWithMirrorFinalize(origin.transformMode);
      }
    };
  });

  // Each rail-bearing workspace remembers the tool it was last on, so a switch
  // restores that tool instead of carrying the other workspace's mode across.
  // Prepare keeps one of its rail modes; Support keeps either Hollowing or its
  // last panel mode.
  const prepareToolMemoryRef = React.useRef<TransformMode>('select');
  const supportToolMemoryRef = React.useRef<{ hollowing: boolean; panelMode: SupportRailMode }>({ hollowing: false, panelMode: 'studio' });
  const lastWorkspaceModeRef = React.useRef(scene.mode);

  // Restore on the transition itself. Declared before the recorders so it reads
  // the memory before they rewrite it for the workspace being entered.
  React.useEffect(() => {
    if (lastWorkspaceModeRef.current === scene.mode) return;
    lastWorkspaceModeRef.current = scene.mode;
    if (historyOriginToolPendingRef.current) {
      historyOriginToolPendingRef.current = false;
      return;
    }

    if (scene.mode === 'prepare') {
      if (transformMgr.transformMode !== prepareToolMemoryRef.current) {
        setTransformModeWithMirrorFinalize(prepareToolMemoryRef.current);
      }
    } else if (scene.mode === 'support') {
      const memory = supportToolMemoryRef.current;
      if (memory.hollowing) {
        if (transformMgr.transformMode !== 'hollowing') setTransformModeWithMirrorFinalize('hollowing');
      } else {
        if (transformMgr.transformMode !== 'select') setTransformModeWithMirrorFinalize('select');
        if (supportRailMode !== memory.panelMode) setSupportRailMode(memory.panelMode);
      }
    }
  }, [scene.mode, transformMgr.transformMode, setTransformModeWithMirrorFinalize, supportRailMode]);

  React.useEffect(() => {
    if (scene.mode !== 'prepare') return;
    if (PREPARE_TOOL_MODES.includes(transformMgr.transformMode)) {
      prepareToolMemoryRef.current = transformMgr.transformMode;
    }
  }, [scene.mode, transformMgr.transformMode]);

  React.useEffect(() => {
    if (scene.mode !== 'support') return;
    if (transformMgr.transformMode === 'hollowing') {
      supportToolMemoryRef.current = { hollowing: true, panelMode: supportToolMemoryRef.current.panelMode };
    } else {
      supportToolMemoryRef.current = { hollowing: false, panelMode: supportRailMode };
    }
  }, [scene.mode, transformMgr.transformMode, supportRailMode]);

  useDeleteHotkey();
  useCameraProjectionHotkey();
  // Read from the manager's copy of the cavity map, not the ref: a ref never
  // subscribes this component, so the answer would be whatever it was on the last
  // render and interior view would stay available after the hollow that justified
  // it is reset.
  const hasCavityGeometry = React.useMemo(
    () => (scene.activeModel ? cavityGeometryByModelId.has(scene.activeModel.id) : false),
    [scene.activeModel, cavityGeometryByModelId],
  );
  useInteriorViewHotkey(
    () => setInteriorView((prev) => !prev),
    hasCavityGeometry,
  );
  usePrepareTransformHotkeys({
    appMode: scene.mode,
    hasModels: scene.models.length > 0,
    transformMode: transformMgr.transformMode,
    setTransformMode: setTransformModeWithMirrorFinalize,
    setLocalTransformSpace: setLocalTransformSpace,
    onArrangeAll: () => {
      void (arrangeLayoutMode === 'array'
        ? handleManualArrayArrangeModels('all')
        : (arrangePrecisionMode === 'high_precision'
          ? handleHighPrecisionArrangeModels('all')
          : handleAutoArrangeModels('all')));
    },
  });

  React.useEffect(() => {
    if (scene.models.length > 0) return;
    if (scene.mode === 'prepare') return;
    setMode('prepare');
  }, [scene.mode, scene.models.length, setMode]);

  // Visible models with unapplied hole punches and/or unapplied hollowing.
  // Hidden models are ignored entirely — they neither open the warning nor get
  // baked by "Apply to All".
  //
  // Slicing and export bake both modifiers (`prepareModelGeometry`); support
  // generation runs against the mesh as it stands, which is why unapplied
  // holes or hollowing are worth stopping a run for.
  const getVisibleModelIdsWithUnappliedModifiers = React.useCallback((): {
    holeIds: string[];
    hollowIds: string[];
  } => {
    const holeIds: string[] = [];
    const hollowIds: string[] = [];
    for (const model of scene.models) {
      if (!model.visible) continue;
      const unapplied = getUnappliedModifiers(getModelMeshModifiers(model.id));
      if (unapplied.holePunches) holeIds.push(model.id);
      if (unapplied.hollowing) hollowIds.push(model.id);
    }
    return { holeIds, hollowIds };
  }, [scene.models, getModelMeshModifiers]);

  const getVisibleModelIdsWithUnappliedHoles = React.useCallback(
    (): string[] => getVisibleModelIdsWithUnappliedModifiers().holeIds,
    [getVisibleModelIdsWithUnappliedModifiers],
  );

  // Export-tab "Apply to All": bake holes into every visible model that has
  // unapplied holes, one at a time. Each model is made active and handed to the
  // manager's auto-apply effect via pendingHolePunchAutoApplyModelId; the
  // advance effect below walks the queue as each bake settles.
  const handleApplyAllHolePunches = React.useCallback(() => {
    setShowUnappliedHolePunchModal(false);
    const queue = getVisibleModelIdsWithUnappliedHoles();
    if (queue.length === 0) return;
    holePunchApplyAllQueueRef.current = queue.slice(1);
    setApplyAllHolePunchProgress({ done: 0, total: queue.length });
    setActiveModelId(queue[0]);
    setPendingHolePunchAutoApplyModelId(queue[0]);
  }, [getVisibleModelIdsWithUnappliedHoles, setActiveModelId]);

  // Guide the user to the per-model hole-punch UI (Support → Hollowing tool).
  const handleGoToHollowTool = React.useCallback(() => {
    setShowUnappliedHolePunchModal(false);
    const { holeIds, hollowIds } = getVisibleModelIdsWithUnappliedModifiers();
    const firstPending = holeIds[0] ?? hollowIds[0];
    if (firstPending) {
      setActiveModelId(firstPending);
    }
    setMode('support');
    setTransformModeWithMirrorFinalize('hollowing');
  }, [getVisibleModelIdsWithUnappliedModifiers, setActiveModelId, setMode, setTransformModeWithMirrorFinalize]);

  // The modal reports which action the user picked; the page performs it and
  // answers any waiting caller (Generate Supports). The export flow opens the
  // same modal without a caller to answer.
  const pendingModifierDecisionResolve = React.useRef<((proceed: boolean) => void) | null>(null);

  const resolveUnappliedModifier = React.useCallback((action: UnappliedModifierAction) => {
    const answer = pendingModifierDecisionResolve.current;
    pendingModifierDecisionResolve.current = null;
    unappliedHolePunchResolveRef.current = null;
    setShowUnappliedHolePunchModal(false);
    if (action === 'goto') {
      handleGoToHollowTool();
      answer?.(false);
      return;
    }
    if (action === 'apply') {
      // "Apply to All" bakes holes through a queue; answer once it drains, so a
      // waiting support run sees the punched geometry.
      handleApplyAllHolePunches();
      pendingModifierDecisionResolve.current = answer;
      return;
    }
    answer?.(true);
  }, [handleApplyAllHolePunches, handleGoToHollowTool]);

  const unappliedModifierPrompt = React.useMemo(() => {
    const { holeIds, hollowIds } = getVisibleModelIdsWithUnappliedModifiers();
    const hasHoles = holeIds.length > 0;
    const hasHollowing = hollowIds.length > 0;
    if (unappliedModifierPromptPurpose === 'supports') {
      // Whole sentences per case: spliced fragments cannot be reordered by a translation.
      const subtitle = hasHoles && hasHollowing
        ? _(msg`Some models have unapplied hole punches and hollowing`)
        : (hasHoles ? _(msg`Some models have unapplied hole punches`) : _(msg`Some models have unapplied hollowing`));
      const bakedLater = hasHoles && !hasHollowing
        ? _(msg`Supports are generated against the mesh as it stands. Hole punches are only baked in later, so a support generated now can land inside a hole that does not exist yet.`)
        : (hasHollowing && !hasHoles
          ? _(msg`Supports are generated against the mesh as it stands. Hollowing is only baked in later, so a support generated now can land inside a cavity that does not exist yet.`)
          : _(msg`Supports are generated against the mesh as it stands. Holes and hollowing are only baked in later, so a support generated now can land inside a hole or a cavity that does not exist yet.`));
      return {
        title: _(msg`Unapplied Changes`),
        subtitle,
        paragraphs: [
          bakedLater,
          hasHoles
            ? _(msg`Apply the holes to every visible model, or open the Hollow tool to review and apply them per model.`)
            : _(msg`Open the Hollow tool to apply the hollowing, or continue and supports will follow the current mesh.`),
        ],
        showApplyAll: hasHoles,
      };
    }
    return {
      title: _(msg`Unapplied Holes`),
      subtitle: _(msg`Some models have unapplied hole punches`),
      paragraphs: [
        _(msg`One or more models have hole punches that haven’t been applied. Hole punches must be baked into the geometry before slicing or they will not appear in the output.`),
        _(msg`Apply to All bakes the holes into every visible model when applicable. Or open the Hollow tool to review and apply holes individually.`),
      ],
      showApplyAll: true,
    };
  }, [_, getVisibleModelIdsWithUnappliedModifiers, unappliedModifierPromptPurpose]);

  // Generate Supports: stop for unapplied holes / hollowing first, then run
  // against whatever the user chose.
  const requestModifierDecisionBeforeSupports = React.useCallback((): Promise<boolean> => {
    const { holeIds, hollowIds } = getVisibleModelIdsWithUnappliedModifiers();
    const pendingIds = [...new Set([...holeIds, ...hollowIds])];
    if (pendingIds.length === 0) return Promise.resolve(true);
    if (scene.activeModelId === null || !pendingIds.includes(scene.activeModelId)) {
      setActiveModelId(pendingIds[0]);
    }
    setUnappliedModifierPromptPurpose('supports');
    unappliedHolePunchResolveRef.current = resolveUnappliedModifier;
    setShowUnappliedHolePunchModal(true);
    return new Promise<boolean>((resolve) => {
      pendingModifierDecisionResolve.current = resolve;
    });
  }, [getVisibleModelIdsWithUnappliedModifiers, resolveUnappliedModifier, scene.activeModelId, setActiveModelId]);

  React.useEffect(() => {
    if (scene.mode !== 'export') return;
    if (scene.models.length === 0) return;

    // Check for unapplied hole punches and warn the user. Suppressed while an
    // "Apply to All" sequence is running — each bake mutates scene.models and
    // re-runs this effect, and models still in the queue would otherwise
    // re-open the modal on top of the progress overlay.
    const unbakedHoleModelIds = getVisibleModelIdsWithUnappliedHoles();
    if (unbakedHoleModelIds.length > 0 && unappliedHolePunchResolveRef.current === null && applyAllHolePunchProgress === null) {
      setUnappliedModifierPromptPurpose('export');
      unappliedHolePunchResolveRef.current = resolveUnappliedModifier;
      setShowUnappliedHolePunchModal(true);
      // Make the first model with un-baked holes active so the modal's actions
      // (and the user's next glance) land on a model that needs attention,
      // rather than whichever model happened to be active on entering export.
      // Only nudge when the active model isn't already one that needs baking, so
      // this doesn't fight a deliberate selection or loop on re-run.
      if (scene.activeModelId === null || !unbakedHoleModelIds.includes(scene.activeModelId)) {
        setActiveModelId(unbakedHoleModelIds[0]);
      }
    }

    // In export mode, select all visible models for tinting
    const visibleModels = scene.models.filter((model) => model.visible);
    const visibleIds = visibleModels.length > 0 
      ? visibleModels.map((m) => m.id) 
      : scene.models.map((m) => m.id);

    // Set active model if none exists
    if (!scene.activeModelId) {
      const firstVisible = visibleModels[0] ?? scene.models[0];
      if (firstVisible) {
        setActiveModelId(firstVisible.id);
      }
    }

    // Select all visible models for export workspace tinting
    scene.setSelectedModelIds(visibleIds);
  }, [scene.mode, scene.activeModelId, scene.models, setActiveModelId, scene.setSelectedModelIds, getVisibleModelIdsWithUnappliedHoles, applyAllHolePunchProgress, resolveUnappliedModifier]);


  // Advance the "Apply to All" queue once the current model's bake settles.
  // A model is done when it is no longer applying and the auto-apply handoff
  // has cleared (the manager sets pendingHolePunchAutoApplyModelId back to null
  // in the same batched tick it flips isApplyingHolePunch, so this never fires
  // mid-bake).
  React.useEffect(() => {
    if (!applyAllHolePunchProgress) return;
    if (isApplyingHolePunch) return;
    if (pendingHolePunchAutoApplyModelId !== null) return;

    const nextModelId = holePunchApplyAllQueueRef.current.shift();
    if (!nextModelId) {
      setApplyAllHolePunchProgress(null);
      const waiting = pendingModifierDecisionResolve.current;
      pendingModifierDecisionResolve.current = null;
      waiting?.(true);
      return;
    }
    setApplyAllHolePunchProgress((previous) => (
      previous ? { ...previous, done: previous.done + 1 } : previous
    ));
    setActiveModelId(nextModelId);
    setPendingHolePunchAutoApplyModelId(nextModelId);
  }, [applyAllHolePunchProgress, isApplyingHolePunch, pendingHolePunchAutoApplyModelId, setActiveModelId]);

  // When entering arrange mode with exactly one visible model, auto-select it.
  React.useEffect(() => {
    if (scene.mode !== 'prepare') return;
    if (transformMgr.transformMode !== 'arrange') return;
    const visibleModels = scene.models.filter((m) => m.visible);
    if (visibleModels.length !== 1) return;
    const sole = visibleModels[0];
    if (scene.activeModelId === sole.id && scene.selectedModelIds.includes(sole.id)) return;
    scene.selectModel(sole.id, 'single');
  }, [scene.mode, transformMgr.transformMode, scene.models, scene.activeModelId, scene.selectedModelIds, scene.selectModel]);

  React.useEffect(() => {
    if (scene.mode !== 'prepare') return;
    if (transformMgr.transformMode !== 'mirror') return;
    if (!scene.activeModelId) return;
    if (
      scene.selectedModelIds.length === 1
      && scene.selectedModelIds[0] === scene.activeModelId
    ) return;
    scene.selectModel(scene.activeModelId, 'single');
  }, [scene.mode, transformMgr.transformMode, scene.activeModelId, scene.selectedModelIds, scene.selectModel]);

  React.useEffect(() => {
    if (!hasActivePrinterProfile) return;
    if (!allowPrepareWithoutPrinter) return;
    setAllowPrepareWithoutPrinter(false);
  }, [allowPrepareWithoutPrinter, hasActivePrinterProfile]);

  React.useEffect(() => {
    // Skip camera changes during automatic re-slice flow to prevent flickering
    if (shouldReturnToPrintingAfterSliceRef.current) return;

    const persistedWorkspaceCameraSettings = getSavedWorkspaceCameraSettings();

    if (persistedWorkspaceCameraSettings.scope !== 'workspace') return;

    const workspaceProjectionMode = persistedWorkspaceCameraSettings.defaults[scene.mode];
    const currentProjectionMode = getSavedCameraProjectionSettings().mode;

    if (workspaceProjectionMode !== currentProjectionMode) {
      saveCameraProjectionSettings({ mode: workspaceProjectionMode });
    }
  }, [scene.mode, workspaceCameraSettings]);

  // Selection highlight is always Mesh Tint; only the Support-mode spotlight
  // hold and the Printing workspace deviate (spotlight / none).
  const effectiveSelectionHighlightMode = React.useMemo(() => {
    if (scene.mode === 'printing') return 'none';
    if (isSupportSpotlightHoldActive) return 'spotlight';
    return 'tint';
  }, [isSupportSpotlightHoldActive, scene.mode]);

  const isTransitioningOutOfPrinting = scene.mode !== 'printing' && previousSceneMode === 'printing';

  // The scene reads the clip from its own store, so a slider drag does not
  // re-render this page. The switch below is the only thing that gates it.
  React.useEffect(() => {
    setSceneClipGate(
      !isTemporarilyDisablingCrossSectionForThumbnail
      && isCrossSectionEnabled
      && scene.mode !== 'printing'
      && !isTransitioningOutOfPrinting,
    );
  }, [isCrossSectionEnabled, isTemporarilyDisablingCrossSectionForThumbnail, isTransitioningOutOfPrinting, scene.mode]);

  const effectiveHoverTintStrengthForScene = React.useMemo(() => {
    return scene.mode === 'printing' ? 0 : scene.hoverTintStrength;
  }, [scene.hoverTintStrength, scene.mode]);

  const effectiveSelectedTintStrengthForScene = React.useMemo(() => {
    return scene.mode === 'printing' ? 0 : scene.selectedTintStrength;
  }, [scene.mode, scene.selectedTintStrength]);

  const sceneCanvasActiveModelId = React.useMemo(() => {
    if (scene.mode === 'printing') return null;
    return displayActiveModelId;
  }, [displayActiveModelId, scene.mode]);

  const sceneCanvasVisualActiveModelId = React.useMemo(() => {
    if (scene.mode === 'printing') return null;
    return scene.activeModelId;
  }, [scene.activeModelId, scene.mode]);

  const sceneCanvasSelectedModelIds = React.useMemo(() => {
    if (scene.mode === 'printing') return [] as string[];
    return scene.selectedModelIds;
  }, [scene.mode, scene.selectedModelIds]);

  /**
   * The cavity map the scene reads, rebuilt only when a cavity actually changes.
   *
   * The ref cannot be handed to the scene directly: its identity never changes,
   * so a consumer keyed on "the inputs moved" would never see an update. But a
   * fresh Map per render is worse — the Prepare merged-support cache keys on this
   * map, so every unrelated render (a tool switch, a selection) invalidated the
   * walk and re-merged every model, which is a second of work landing on the
   * camera transition that triggered it. The manager's copy of the map is replaced
   * on every mutation of the ref, so it is the correct trigger.
   */
  const sceneCanvasCavityGeometryByModelId = React.useMemo(
    () => new Map(
      Array.from(cavityGeometryByModelId.entries()).map(([id, entry]) => [id, entry.geometry]),
    ),
    [cavityGeometryByModelId],
  );

  React.useEffect(() => {
    if (scene.mode !== 'support') return;
    if (scene.activeModelId) return;
    if (scene.models.length === 0) return;

    const firstVisible = scene.models.find((model) => model.visible) ?? scene.models[0];
    if (firstVisible) {
      setActiveModelId(firstVisible.id);
    }
  }, [scene.mode, scene.activeModelId, scene.models, setActiveModelId]);

  React.useEffect(() => {
    if (scene.mode !== 'support') return;
    if (scene.selectedModelIds.length <= 1) return;

    const selectedIdSet = new Set(scene.selectedModelIds);
    const firstValidSelectedId = scene.selectedModelIds.find((id) => scene.models.some((model) => model.id === id));
    const firstVisibleSelectedId = scene.models.find((model) => model.visible && selectedIdSet.has(model.id))?.id;
    const keptId = firstVisibleSelectedId ?? firstValidSelectedId;

    if (!keptId) {
      scene.clearModelSelection();
      return;
    }

    scene.setSelectedModelIds([keptId]);
    if (scene.activeModelId !== keptId) {
      setActiveModelId(keptId);
    }
  }, [
    scene.mode,
    scene.selectedModelIds,
    scene.models,
    scene.activeModelId,
    setActiveModelId,
    scene.setSelectedModelIds,
    scene.clearModelSelection,
  ]);

  React.useEffect(() => {
    if (scene.mode !== 'support') return;
    if (scene.models.length === 0) return;

    const modelIdSet = new Set(scene.models.map((model) => model.id));
    const activeId = scene.activeModelId;

    if (activeId && modelIdSet.has(activeId)) {
      if (scene.selectedModelIds.length === 1 && scene.selectedModelIds[0] === activeId) {
        return;
      }

      if (scene.selectedModelIds.length === 0 || !scene.selectedModelIds.includes(activeId)) {
        scene.setSelectedModelIds([activeId]);
        return;
      }

      if (scene.selectedModelIds.length > 1) {
        scene.setSelectedModelIds([activeId]);
      }
      return;
    }

    const fallback = scene.models.find((model) => model.visible) ?? scene.models[0];
    if (!fallback) return;

    setActiveModelId(fallback.id);
    scene.setSelectedModelIds([fallback.id]);
  }, [
    scene.mode,
    scene.models,
    scene.activeModelId,
    scene.selectedModelIds,
    setActiveModelId,
    scene.setSelectedModelIds,
  ]);

  const importOverlayState = React.useMemo(() => {
    if (nativePickerPreparationState.active) {
      return {
        active: true,
        label: nativePickerPreparationState.label,
        detail: nativePickerPreparationState.detail,
        progress: nativePickerPreparationState.progress,
      };
    }

    if (scene.importProgress.active) {
      return {
        active: true,
        label: scene.importProgress.label || (scene.importProgress.type === 'scene' ? _(msg`Loading Scene…`) : _(msg`Loading Mesh…`)),
        detail: scene.importProgress.detail,
        progress: scene.importProgress.progress,
      };
    }

    if (scene.pluginImportPhase === 'processing') {
      return {
        active: true,
        label: _(msg`Loading Scene…`),
        detail: _(msg`Converting support data and model metadata`),
        progress: null as number | null,
      };
    }

    return {
      active: false,
      label: '',
      detail: '',
      progress: null as number | null,
    };
  }, [nativePickerPreparationState, scene.importProgress, scene.pluginImportPhase, _]);

  const showInlineEmptyLoading = scene.models.length === 0 && (importOverlayState.active || pendingStartupSceneHandoff);
  const [holdEmptyStateSceneImportUi, setHoldEmptyStateSceneImportUi] = React.useState(false);

  React.useEffect(() => {
    const isSceneImportActive =
      (scene.importProgress.active
        && (scene.importProgress.type === 'scene' || scene.importProgress.type === 'mesh'))
      || scene.pluginImportPhase === 'processing';

    if (isSceneImportActive && scene.models.length === 0) {
      setHoldEmptyStateSceneImportUi(true);
      return;
    }

    if (!isSceneImportActive && holdEmptyStateSceneImportUi) {
      setHoldEmptyStateSceneImportUi(false);
    }
  }, [holdEmptyStateSceneImportUi, scene.importProgress.active, scene.importProgress.type, scene.pluginImportPhase, scene.models.length]);

  const showEmptyStatePanel = scene.models.length === 0 || holdEmptyStateSceneImportUi;
  const showEmptyStateLoading = showInlineEmptyLoading || holdEmptyStateSceneImportUi;
  const showSceneImportOverlay = scene.models.length > 0 && importOverlayState.active && !holdEmptyStateSceneImportUi;
  const showEmptySceneDialog = scene.models.length === 0;
  const emptyStateLoadingLabel = pendingStartupSceneHandoff
    ? _(msg`Opening scene…`)
    : importOverlayState.label;
  const emptyStateLoadingDetail = pendingStartupSceneHandoff
    ? _(msg`Letting DragonFruit finish its startup animation before loading your scene.`)
    : importOverlayState.detail;

  // An empty scene has nothing to list, so the list is hidden outright. Otherwise
  // the bar always shows it — there is no room beside it for the list to hide into
  // and no tile to bring it back — and only the column can hide it.
  const modelsPanelShown = !showEmptySceneDialog && (modelsPanelVisible || toolLayout === 'horizontal');
  // The bar passes no toggle, so the rail builds no Models entry there. The stored
  // preference is left untouched, so switching back to the column restores whatever
  // the user last chose.
  const modelsRailToggle = toolLayout === 'vertical'
    ? {
      modelsPanelVisible,
      onToggleModelsPanel: () => {
        const next = !modelsPanelVisible;
        setModelsPanelVisible(next);
        setModelsPanelVisibleEnabled(next);
      },
    }
    : {};

  const postRotateLiftScheduledRef = useRef(false);

  // Glue Logic: Transform End Hook
  // When rotation ends, we must clear scan data as it invalidates the scan
  const applyPostRotateLift = (): ModelTransform | null => {
    if (!scene.activeModelId) {
      pendingTransformRef.current = null;
      return null;
    }

    if (postRotateLiftScheduledRef.current) {
      return null;
    }
    postRotateLiftScheduledRef.current = true;

    // Run immediately: onRotateEnd already writes the latest transform into
    // pendingTransformRef, so performAutoSnap can safely use current values.
    return withCleanup(() => {
      const snapped = transformMgr.performAutoSnap(pendingTransformHistoryRef.current?.before);
      // handleTransformEnd flushes the raw rotated transform first so support
      // geometry can catch up. Once the reseat adjusts Z, we need to let the
      // normal persistence effect write that result back to the model.
      transformEndFlushedRef.current = false;
      return snapped;
    }, () => {
      postRotateLiftScheduledRef.current = false;
    });
  };

  const handleTransformEnd = (
    operation: 'move' | 'rotate' | 'scale',
    finalTransform?: ModelTransform,
    options?: { skipStoreCommit?: boolean; spawnPlateForDrop?: boolean },
  ) => {
    isScaleGestureRef.current = false;
    transformMgr.setSnapEnabled(true);
    const stampNow = () => ({ perfMs: performance.now(), epochMs: Date.now() });
    const releasePerf = performance.now();

    transformDebugTimelineRef.current.lastOperation = operation;
    transformDebugTimelineRef.current.dragReleasedAt = {
      perfMs: releasePerf,
      epochMs: Date.now(),
    };
    if (finalTransform) {
      transformDebugTimelineRef.current.liveCalculatedAt = stampNow();
    }

    if (options?.skipStoreCommit) {
      setIsTransforming(false);
      pendingTransformRef.current = null;
      invalidatePendingTransformHistory();
      return;
    }

    let spawnedPlateId: string | undefined;
    if (options?.spawnPlateForDrop) {
      // The model was let go where the next bed goes, so the bed arrives with it.
      // Recorded on the pending step, where the history commit folds it in: the
      // model and the plate it now stands on are one undo.
      const pendingHistory = pendingTransformHistoryRef.current;
      const platesBefore = scene.plates;
      const activePlateIdBefore = scene.activePlateId;
      if (pendingHistory) {
        pendingHistory.plateSpawn = { platesBefore, activePlateIdBefore };
        // The move is told which bed it lands on, because the plate list this
        // render holds does not have the new one yet: left to resolve for itself it
        // would keep the model on the old plate and never follow the new one.
        spawnedPlateId = scene.addPlate({ pushHistory: false });
      } else {
        // No transform step to fold into, so the bed is a step of its own.
        scene.addPlate();
      }
    }

    let transformCommitResult: TransformStoreCommitResult = {
      updated: false,
      supportsChanged: false,
      kickstandsChanged: false,
      supportLocalFramePreserved: false,
    };
    const expectedModelTransforms: Array<{ modelId: string; transform: ModelTransform }> = [];

    // Reseat before the store write, so the committed transform is the one the
    // model will rest at. Committing the raw rotation first and correcting it
    // afterwards leaves the mesh and gizmo a write apart, which reads as a jump
    // when a re-render lands between them.
    const snappedAfter = operation === 'rotate' ? applyPostRotateLift() : null;

    // Flush the final model transform into the store synchronously so
    // transformSupportsForModel() recalculates all support positions before
    // we reset the visual drag-group matrix. This eliminates the 1-frame
    // flash where supports snap back to their pre-drag positions.
    if (scene.activeModelId && displayActiveModelId === scene.activeModelId) {
      const pending = pendingTransformRef.current;
      const pendingHistory = pendingTransformHistoryRef.current;
      const current = snappedAfter
        ? {
            position: snappedAfter.position.clone(),
            rotation: snappedAfter.rotation.clone(),
            scale: snappedAfter.scale.clone(),
          }
        : (
          finalTransform && isFiniteTransform(finalTransform)
        )
          ? {
              position: finalTransform.position.clone(),
              rotation: finalTransform.rotation.clone(),
              scale: finalTransform.scale.clone(),
            }
          : (
            pending && isFiniteTransform({ position: pending.pos, rotation: pending.rot, scale: pending.scl })
          )
            ? {
                position: pending.pos.clone(),
                rotation: pending.rot.clone(),
                scale: pending.scl.clone(),
              }
            : transformMgr.transform;
      if (isFiniteTransform(current)) {
        if (!finalTransform) {
          transformDebugTimelineRef.current.liveCalculatedAt = stampNow();
        }

        // Keep drag delta active through store commit so live preview remains
        // visually stable; SceneCanvas reconciliation clears the matrix only
        // after committed/live transforms are actually aligned.

        const explicitBeforeTransform = (
          pendingHistory && pendingHistory.modelId === scene.activeModelId
        )
          ? {
              position: pendingHistory.before.position.clone(),
              rotation: pendingHistory.before.rotation.clone(),
              scale: pendingHistory.before.scale.clone(),
            }
          : undefined;

        transformDebugTimelineRef.current.storeUpdateStartedAt = stampNow();
        const committedTransform = {
          position: current.position.clone(),
          rotation: current.rotation.clone(),
          scale: current.scale.clone(),
        };
        const expectSupportTransform = scene.mode === 'prepare';
        if (expectSupportTransform) {
          // Set before the store write: a discrete update can flush the cache
          // hook before this handler returns.
          skipNextPrepareMergedSupportRebuild();
        }
        transformCommitResult = scene.updateModelTransform(
          scene.activeModelId,
          committedTransform,
          explicitBeforeTransform,
          spawnedPlateId ? { landedPlateId: spawnedPlateId } : undefined,
        );
        transformDebugTimelineRef.current.storeUpdatedAt = stampNow();

        if (expectSupportTransform && (!transformCommitResult.updated || !transformCommitResult.supportLocalFramePreserved)) {
          cancelPrepareMergedSupportRebuildSkip();
        }

        if (transformCommitResult.updated) {
          expectedModelTransforms.push({
            modelId: scene.activeModelId,
            transform: {
              position: committedTransform.position.clone(),
              rotation: committedTransform.rotation.clone(),
              scale: committedTransform.scale.clone(),
            },
          });
        }

        beginSupportDragSyncTransaction(expectedModelTransforms, transformCommitResult);
        // Prevent the persistence effect from applying the same delta a second time
        transformEndFlushedRef.current = true;

        // Eagerly sync transformMgr so the `transform` prop into SceneCanvas reflects
        // the final position in the same React batch as `isGizmoDragging = false`.
        // Without this, rawActiveTransformForRender falls through to the stale
        // transformMgr.transform for one frame, causing a one-frame position flash.
        if (transformCommitResult.updated) {
          transformMgr.transformHook.setPosition(committedTransform.position.x, committedTransform.position.y, committedTransform.position.z);
          transformMgr.transformHook.setRotation(committedTransform.rotation.x, committedTransform.rotation.y, committedTransform.rotation.z);
          transformMgr.transformHook.setScale(committedTransform.scale.x, committedTransform.scale.y, committedTransform.scale.z);
        } else {
          // The write was refused, a locked bed being the reason it can be. The hook still holds
          // where the drag put it, and the canvas renders from the hook once the drag flags clear,
          // so putting it back on the model's own transform is what snaps the model home.
          const committedModel = scene.models.find((model) => model.id === scene.activeModelId);
          if (committedModel) {
            const { position, rotation, scale } = committedModel.transform;
            transformMgr.transformHook.setPosition(position.x, position.y, position.z);
            transformMgr.transformHook.setRotation(rotation.x, rotation.y, rotation.z);
            transformMgr.transformHook.setScale(scale.x, scale.y, scale.z);
          }
        }
      }
    }

    if (expectedModelTransforms.length === 0) {
      beginSupportDragSyncTransaction(expectedModelTransforms, transformCommitResult);
    }

    // Do not eagerly reset support drag-group matrix here.
    // SceneCanvas reconciles dragGroup matrix from committed-vs-live transforms
    // and only returns to identity/auto-update once both are actually in sync.

    const targetModelId = scene.activeModelId;
    const targetModelName = (scene.activeModel?.name ?? targetModelId ?? 'Model').trim();

    if (operation === 'rotate' && pendingRotateGizmoCommitRef.current && targetModelId === pendingRotateGizmoCommitRef.current.modelId) {
      pendingTransformHistoryRef.current = {
        modelId: pendingRotateGizmoCommitRef.current.modelId,
        before: {
          position: pendingRotateGizmoCommitRef.current.before.position.clone(),
          rotation: pendingRotateGizmoCommitRef.current.before.rotation.clone(),
          scale: pendingRotateGizmoCommitRef.current.before.scale.clone(),
        },
        after: {
          position: pendingRotateGizmoCommitRef.current.after.position.clone(),
          rotation: pendingRotateGizmoCommitRef.current.after.rotation.clone(),
          scale: pendingRotateGizmoCommitRef.current.after.scale.clone(),
        },
        description: pendingRotateGizmoCommitRef.current.description,
        supportBefore: pendingTransformHistoryRef.current?.supportBefore,
      };
      pendingRotateGizmoCommitRef.current = null;
    }

    if (pendingTransformHistoryRef.current && targetModelId && pendingTransformHistoryRef.current.modelId === targetModelId) {
      pendingTransformHistoryRef.current.description = modelTransformLabel(operation, targetModelName);
    }

    setIsTransforming(false);

    if (operation === 'rotate') {
      islands.clearScanData();
    } else {
      // Scale keeps the gizmo's preserved bottom instead of running post-rotation reseat.
      pendingTransformRef.current = null;
    }

    if (pendingTransformHistoryRef.current && targetModelId && pendingTransformHistoryRef.current.modelId === targetModelId) {
      const pendingTransform = pendingTransformRef.current;
      const afterFromPending = (
        pendingTransform
        && isFiniteTransform({
          position: pendingTransform.pos,
          rotation: pendingTransform.rot,
          scale: pendingTransform.scl,
        })
      )
        ? {
            position: pendingTransform.pos.clone(),
            rotation: pendingTransform.rot.clone(),
            scale: pendingTransform.scl.clone(),
          }
        : null;

      const afterFromTransform = isFiniteTransform(transformMgr.transform)
        ? {
            position: transformMgr.transform.position.clone(),
            rotation: transformMgr.transform.rotation.clone(),
            scale: transformMgr.transform.scale.clone(),
          }
        : null;

      const afterFromFinal = finalTransform && isFiniteTransform(finalTransform)
        ? {
            position: finalTransform.position.clone(),
            rotation: finalTransform.rotation.clone(),
            scale: finalTransform.scale.clone(),
          }
        : null;

      const existingAfter = pendingTransformHistoryRef.current.after && isFiniteTransform(pendingTransformHistoryRef.current.after)
        ? {
            position: pendingTransformHistoryRef.current.after.position.clone(),
            rotation: pendingTransformHistoryRef.current.after.rotation.clone(),
            scale: pendingTransformHistoryRef.current.after.scale.clone(),
          }
        : null;

      const existingAfterIsMeaningful = existingAfter
        ? !transformsApproximatelyEqual(pendingTransformHistoryRef.current.before, existingAfter)
        : false;

      const afterFromSnap = snappedAfter && isFiniteTransform(snappedAfter)
        ? {
            position: snappedAfter.position.clone(),
            rotation: snappedAfter.rotation.clone(),
            scale: snappedAfter.scale.clone(),
          }
        : null;

      if (!existingAfterIsMeaningful) {
        pendingTransformHistoryRef.current.after = afterFromSnap ?? afterFromFinal ?? afterFromPending ?? afterFromTransform ?? existingAfter ?? undefined;
      }

      const afterSupportSnapshot = captureTransformSupportSnapshot();
      pendingTransformHistoryRef.current.supportAfter = afterSupportSnapshot.support;
    }

    const skipCommitToken = skipNextTransformEndCommitRef.current;
    if (
      skipCommitToken
      && targetModelId
      && skipCommitToken.modelId === targetModelId
      && skipCommitToken.operation === operation
    ) {
      skipNextTransformEndCommitRef.current = null;
      invalidatePendingTransformHistory();
      return;
    }

    if (operation === 'rotate') {
      commitPendingTransformHistory();
      return;
    }

    scheduleCommitPendingTransformHistory(1);
  };

  const handleGizmoTransformCommit = React.useCallback((payload: {
    modelId: string;
    operation: 'move' | 'rotate' | 'scale';
    before: ModelTransform;
    after: ModelTransform;
  }) => {
    const targetModel = scene.models.find((model) => model.id === payload.modelId);
    const targetModelName = (targetModel?.name ?? payload.modelId).trim();

    if (payload.operation === 'rotate') {
      pendingRotateGizmoCommitRef.current = {
        modelId: payload.modelId,
        before: {
          position: payload.before.position.clone(),
          rotation: payload.before.rotation.clone(),
          scale: payload.before.scale.clone(),
        },
        after: {
          position: payload.after.position.clone(),
          rotation: payload.after.rotation.clone(),
          scale: payload.after.scale.clone(),
        },
        description: modelTransformLabel(payload.operation, targetModelName),
      };
      skipNextTransformEndCommitRef.current = null;
      return;
    }

    // For move/scale, defer history commit to handleTransformEnd where support state
    // has already been transformed in-store. Early commits from this callback can
    // capture stale support "after" snapshots, which breaks redo.
    const existing = pendingTransformHistoryRef.current;
    if (existing && existing.modelId === payload.modelId) {
      existing.before = {
        position: payload.before.position.clone(),
        rotation: payload.before.rotation.clone(),
        scale: payload.before.scale.clone(),
      };
      existing.after = {
        position: payload.after.position.clone(),
        rotation: payload.after.rotation.clone(),
        scale: payload.after.scale.clone(),
      };
      existing.description = modelTransformLabel(payload.operation, targetModelName);
    } else {
      const beforeSupportSnapshot = captureTransformSupportSnapshot();
      pendingTransformHistoryRef.current = {
        modelId: payload.modelId,
        before: {
          position: payload.before.position.clone(),
          rotation: payload.before.rotation.clone(),
          scale: payload.before.scale.clone(),
        },
        after: {
          position: payload.after.position.clone(),
          rotation: payload.after.rotation.clone(),
          scale: payload.after.scale.clone(),
        },
        description: modelTransformLabel(payload.operation, targetModelName),
        supportBefore: beforeSupportSnapshot.support,
      };
    }

    skipNextTransformEndCommitRef.current = null;
  }, [captureTransformSupportSnapshot, scene]);

  /**
   * Holds each model's own bottom through a rotation or scale. `beforeEntries` is the state the
   * edit started from, so a run of live edits cannot drift: a model lifted for supports keeps its
   * gap, one on the plate stays on the plate, and a project's stored height is left alone.
   */
  const holdSelectionBottoms = React.useCallback((
    entries: Array<{ id: string; transform: ModelTransform }>,
    beforeEntries: Array<{ id: string; transform: ModelTransform }>,
  ) => {
    const modelById = new Map(scene.models.map((model) => [model.id, model]));
    const beforeById = new Map(beforeEntries.map((entry) => [entry.id, entry.transform]));
    return entries.map((entry) => {
      const model = modelById.get(entry.id);
      const before = beforeById.get(entry.id);
      return model && before
        ? { ...entry, transform: alignModelToLift({ ...model, transform: before }, entry.transform, transformMgr.liftDistance) }
        : entry;
    });
  }, [scene.models, transformMgr.liftDistance]);

  const handleGizmoTransformGroupCommit = React.useCallback((payload: {
    operation: 'move' | 'rotate' | 'scale';
    entries: Array<{
      modelId: string;
      before: ModelTransform;
      after: ModelTransform;
    }>;
  }) => {
    if (payload.entries.length === 0) return;

    const hasMeaningfulChange = (before: ModelTransform, after: ModelTransform) => {
      const EPSILON = 1e-6;
      return (
        before.position.distanceToSquared(after.position) > EPSILON
        || before.scale.distanceToSquared(after.scale) > EPSILON
        || Math.abs(before.rotation.x - after.rotation.x) > EPSILON
        || Math.abs(before.rotation.y - after.rotation.y) > EPSILON
        || Math.abs(before.rotation.z - after.rotation.z) > EPSILON
      );
    };

    const changed = payload.entries
      .filter((entry) => isFiniteTransform(entry.after) && hasMeaningfulChange(entry.before, entry.after));
    const changedEntries = changed.map((entry) => ({
      id: entry.modelId,
      transform: {
        position: entry.after.position.clone(),
        rotation: entry.after.rotation.clone(),
        scale: entry.after.scale.clone(),
      },
    }));
    const beforeEntries = changed.map((entry) => ({
      id: entry.modelId,
      transform: {
        position: entry.before.position.clone(),
        rotation: entry.before.rotation.clone(),
        scale: entry.before.scale.clone(),
      },
    }));
    // Only rotation reseats the selection; scale already holds each model's original bottom.
    if (payload.operation === 'rotate' && changedEntries.length > 0) islands.clearScanData();
    const updates = payload.operation === 'rotate'
      ? holdSelectionBottoms(changedEntries, beforeEntries)
      : changedEntries;

    if (updates.length === 0) {
      beginSupportDragSyncTransaction([], {
        updated: false,
        supportsChanged: false,
        kickstandsChanged: false,
        supportLocalFramePreserved: false,
      });
      return;
    }

    const transformCommitResult = scene.updateModelTransforms(updates);
    beginSupportDragSyncTransaction(
      transformCommitResult.updated
        ? updates.map((entry) => ({
            modelId: entry.id,
            transform: {
              position: entry.transform.position.clone(),
              rotation: entry.transform.rotation.clone(),
              scale: entry.transform.scale.clone(),
            },
          }))
        : [],
      transformCommitResult,
    );

    const activeUpdate = scene.activeModelId
      ? updates.find((entry) => entry.id === scene.activeModelId)
      : undefined;
    if (activeUpdate) {
      const { position, rotation, scale } = activeUpdate.transform;
      transformMgr.transformHook.setPosition(position.x, position.y, position.z);
      transformMgr.transformHook.setRotation(rotation.x, rotation.y, rotation.z);
      transformMgr.transformHook.setScale(scale.x, scale.y, scale.z);
    }

    setSupportRenderRefreshNonce((value) => value + 1);
    skipNextTransformEndCommitRef.current = null;
  }, [beginSupportDragSyncTransaction, isFiniteTransform, islands, scene, holdSelectionBottoms, transformMgr.transformHook]);

  const commitPendingSelectionPositionHistory = React.useCallback(() => {
    const pending = pendingSelectionPositionHistoryRef.current;
    if (!pending) return;

    pendingSelectionPositionHistoryRef.current = null;
    const afterSupportSnapshot = captureTransformSupportSnapshot();
    scene.commitModelTransformsHistory(
      pending.beforeTransforms,
      selectionEditLabel(pending.kind, pending.targetCount),
      {
        includeSupportState: true,
        supportBefore: pending.supportBefore,
        supportAfter: afterSupportSnapshot.support,
      },
    );
  }, [captureTransformSupportSnapshot, scene]);

  const applySelectionPositionUpdates = React.useCallback((
    updates: Array<{ id: string; transform: ModelTransform }>,
    options?: { pushHistory?: boolean },
  ) => {
    if (updates.length === 0) return;

    if (options?.pushHistory !== false) invalidatePendingTransformHistory();
    const result = scene.updateModelTransforms(updates, options);
    if (!result.updated) {
      // Refused, a locked bed being the reason it can be: the hook keeps the values that were
      // asked for, so put it back on the model's own transform rather than leaving the panel
      // showing a move that did not happen.
      const activeModelForRevert = scene.activeModel;
      if (activeModelForRevert) {
        const { position, rotation, scale } = activeModelForRevert.transform;
        transformMgr.transformHook.setPosition(position.x, position.y, position.z);
        transformMgr.transformHook.setRotation(rotation.x, rotation.y, rotation.z);
        transformMgr.transformHook.setScale(scale.x, scale.y, scale.z);
      }
      return;
    }

    const activeUpdate = scene.activeModelId
      ? updates.find((update) => update.id === scene.activeModelId)
      : undefined;
    if (activeUpdate) {
      suppressTransformPersistenceCycles();
      const { position, rotation, scale } = activeUpdate.transform;
      transformMgr.transformHook.setPosition(position.x, position.y, position.z);
      transformMgr.transformHook.setRotation(rotation.x, rotation.y, rotation.z);
      transformMgr.transformHook.setScale(scale.x, scale.y, scale.z);
    }

    setSupportRenderRefreshNonce((value) => value + 1);
  }, [invalidatePendingTransformHistory, scene, suppressTransformPersistenceCycles, transformMgr.transformHook]);

  /**
   * Opens one undo step for a run of panel edits on the selection: every keystroke updates the
   * models without history, and the step closes on blur. A different selection or a different
   * kind of edit closes the open step first.
   */
  const ensurePendingSelectionHistory = React.useCallback((targetIds: readonly string[], kind: SelectionEditKind) => {
    const targetIdsKey = targetIds.join('\0');
    const pending = pendingSelectionPositionHistoryRef.current;
    if (pending && (pending.targetIdsKey !== targetIdsKey || pending.kind !== kind)) {
      commitPendingSelectionPositionHistory();
    }
    if (pendingSelectionPositionHistoryRef.current) return;

    invalidatePendingTransformHistory();
    const beforeSupportSnapshot = captureTransformSupportSnapshot();
    pendingSelectionPositionHistoryRef.current = {
      targetIdsKey,
      targetCount: targetIds.length,
      kind,
      beforeTransforms: scene.models.map((model) => ({
        id: model.id,
        transform: {
          position: model.transform.position.clone(),
          rotation: model.transform.rotation.clone(),
          scale: model.transform.scale.clone(),
        },
      })),
      supportBefore: beforeSupportSnapshot.support,
    };
  }, [captureTransformSupportSnapshot, commitPendingSelectionPositionHistory, invalidatePendingTransformHistory, scene.models]);

  const getSelectionTargetIds = React.useCallback(() => resolveModelActionTargetIds({
    modelIds: scene.models.map((model) => model.id),
    selectedModelIds: scene.selectedModelIds,
    activeModelId: scene.activeModelId,
  }), [scene.activeModelId, scene.models, scene.selectedModelIds]);

  const getSelectionTransformEntries = React.useCallback((targetIds: readonly string[]) => {
    const targetIdSet = new Set(targetIds);
    return scene.models
      .filter((model) => targetIdSet.has(model.id))
      .map((model) => ({ id: model.id, transform: model.transform }));
  }, [scene.models]);

  /**
   * The selection as it stood when the open panel edit began. Each keystroke is applied from
   * here rather than on top of the previous one, so typing "0.5" through a transient "0" cannot
   * leave a scale of zero that no later factor can recover from.
   */
  const getPendingSelectionStartEntries = React.useCallback((targetIds: readonly string[]) => {
    const targetIdSet = new Set(targetIds);
    return (pendingSelectionPositionHistoryRef.current?.beforeTransforms ?? [])
      .filter((entry) => targetIdSet.has(entry.id));
  }, []);

  const handlePositionSelectedModels = React.useCallback((x: number, y: number, z: number) => {
    const targetIds = getSelectionTargetIds();
    if (targetIds.length === 0) return;

    ensurePendingSelectionHistory(targetIds, 'move');
    // A typed Z is a manual placement: the model keeps that height instead of
    // tracking the lift distance.
    const currentOrigin = getSelectionPositionOrigin(scene.models, targetIds);
    if (!currentOrigin || Math.abs(z - currentOrigin.z) > 1e-6) {
      setModelsAutoLift(targetIds, false);
    }
    applySelectionPositionUpdates(buildSelectionPositionUpdates(
      scene.models,
      targetIds,
      new THREE.Vector3(x, y, z),
    ), { pushHistory: false });
  }, [applySelectionPositionUpdates, ensurePendingSelectionHistory, getSelectionTargetIds, scene.models, setModelsAutoLift]);

  const handleRotateSelectedModels = React.useCallback((x: number, y: number, z: number) => {
    const activeModel = scene.activeModel;
    const targetIds = getSelectionTargetIds();
    if (!activeModel || !targetIds.includes(activeModel.id)) return;

    const current = activeModel.transform.rotation;
    const EPS = 1e-6;
    const hasDestructiveRotate = Math.abs(x - current.x) > EPS || Math.abs(y - current.y) > EPS;
    if (hasDestructiveRotate && !requestDestructiveTransformSupportDeletion('Rotate X/Y', targetIds)) return;

    ensurePendingSelectionHistory(targetIds, 'rotate');
    applySelectionPositionUpdates(rotateSelectionFromActive(
      getPendingSelectionStartEntries(targetIds),
      activeModel.id,
      eulerFromGlobalEuler({ x, y, z }),
      selectionRotationMode,
    ), { pushHistory: false });
  }, [
    applySelectionPositionUpdates,
    ensurePendingSelectionHistory,
    getPendingSelectionStartEntries,
    getSelectionTargetIds,
    requestDestructiveTransformSupportDeletion,
    scene.activeModel,
    selectionRotationMode,
  ]);

  /** Closes the panel's open undo step, seating the models first only after a rotation. */
  const handleSelectionTransformCommit = React.useCallback(() => {
    const kind = pendingSelectionPositionHistoryRef.current?.kind;
    if (kind !== 'rotate') {
      commitPendingSelectionPositionHistory();
      return;
    }
    islands.clearScanData();
    const targetIds = getSelectionTargetIds();
    applySelectionPositionUpdates(
      holdSelectionBottoms(
        getSelectionTransformEntries(targetIds),
        getPendingSelectionStartEntries(targetIds),
      ),
      { pushHistory: false },
    );
    commitPendingSelectionPositionHistory();
  }, [
    applySelectionPositionUpdates,
    commitPendingSelectionPositionHistory,
    getPendingSelectionStartEntries,
    getSelectionTargetIds,
    getSelectionTransformEntries,
    islands,
    holdSelectionBottoms,
  ]);

  const handleScaleSelectedModels = React.useCallback((x: number, y: number, z: number) => {
    const activeModel = scene.activeModel;
    const targetIds = getSelectionTargetIds();
    if (!activeModel || !targetIds.includes(activeModel.id)) return;

    const current = activeModel.transform.scale;
    const EPS = 1e-6;
    const hasScaleChange = Math.abs(x - current.x) > EPS
      || Math.abs(y - current.y) > EPS
      || Math.abs(z - current.z) > EPS;
    if (!hasScaleChange || x <= 0 || y <= 0 || z <= 0) return;
    if (!requestDestructiveTransformSupportDeletion('Scale XYZ', targetIds)) return;

    ensurePendingSelectionHistory(targetIds, 'scale');
    const beforeEntries = getPendingSelectionStartEntries(targetIds);
    applySelectionPositionUpdates(holdSelectionBottoms(scaleSelectionFromActive(
      beforeEntries,
      activeModel.id,
      new THREE.Vector3(x, y, z),
    ), beforeEntries), { pushHistory: false });
  }, [
    applySelectionPositionUpdates,
    ensurePendingSelectionHistory,
    getPendingSelectionStartEntries,
    getSelectionTargetIds,
    holdSelectionBottoms,
    requestDestructiveTransformSupportDeletion,
    scene.activeModel,
  ]);

  const handleResetSelectedModels = React.useCallback((reset: 'rotation' | 'scale') => {
    const targetIds = getSelectionTargetIds();
    if (targetIds.length === 0) return;
    const operationLabel = reset === 'rotation' ? _(msg`Reset Rotation`) : _(msg`Reset Scale`);
    if (!requestDestructiveTransformSupportDeletion(operationLabel, targetIds)) return;

    commitPendingSelectionPositionHistory();
    const beforeEntries = getSelectionTransformEntries(targetIds);
    const resetEntries = resetSelectionTransforms(beforeEntries, { [reset]: true });
    if (reset === 'rotation') islands.clearScanData();
    applySelectionPositionUpdates(holdSelectionBottoms(resetEntries, beforeEntries));
  }, [
    _,
    applySelectionPositionUpdates,
    commitPendingSelectionPositionHistory,
    getSelectionTargetIds,
    getSelectionTransformEntries,
    islands,
    requestDestructiveTransformSupportDeletion,
    holdSelectionBottoms,
  ]);

  const selectionPositionOrigin = React.useMemo(() => {
    const targetIds = resolveModelActionTargetIds({
      modelIds: scene.models.map((model) => model.id),
      selectedModelIds: scene.selectedModelIds,
      activeModelId: scene.activeModelId,
    });
    return getSelectionPositionOrigin(scene.models, targetIds)
      ?? transformMgr.transform.position;
  }, [scene.activeModelId, scene.models, scene.selectedModelIds, transformMgr.transform.position]);

  const handleCenterSelectedModels = React.useCallback(() => {
    const targetIds = resolveModelActionTargetIds({
      modelIds: scene.models.map((model) => model.id),
      selectedModelIds: scene.selectedModelIds,
      activeModelId: scene.activeModelId,
    });
    // The middle of the plate being worked on: on plate 3, centring the selection
    // used to send it to the middle of plate 1.
    const { x, y } = plateCenterFor({
      frames: scene.plateFrames,
      plateId: scene.activePlateId,
      footprint: {
        widthMm: scene.view3dSettings.widthMm,
        depthMm: scene.view3dSettings.depthMm,
        originMode: scene.view3dSettings.originMode,
      },
    });
    const targetCenter = new THREE.Vector2(x, y);
    applySelectionPositionUpdates(buildCenterSelectionUpdates(scene.models, targetIds, targetCenter));
  }, [
    applySelectionPositionUpdates,
    scene.activeModelId,
    scene.activePlateId,
    scene.models,
    scene.plateFrames,
    scene.selectedModelIds,
    scene.view3dSettings.depthMm,
    scene.view3dSettings.originMode,
    scene.view3dSettings.widthMm,
  ]);

  const placeSelectedModelsAtWorldZ = React.useCallback((
    targetLowestWorldZ: number,
    autoLift: boolean,
    liftRestoreMm?: number | null,
  ) => {
    const targetIds = resolveModelActionTargetIds({
      modelIds: scene.models.map((model) => model.id),
      selectedModelIds: scene.selectedModelIds,
      activeModelId: scene.activeModelId,
    });
    const updates = buildLiftDropUpdates(scene.models, targetIds, targetLowestWorldZ)
      .map((update) => ({
        ...update,
        autoLift,
        ...(liftRestoreMm !== undefined ? { liftRestoreMm } : {}),
      }));
    if (updates.length === 0) return;

    invalidatePendingTransformHistory();
    const result = scene.updateModelTransforms(updates);
    if (!result.updated) return;

    const activeUpdate = scene.activeModelId
      ? updates.find((update) => update.id === scene.activeModelId)
      : undefined;
    if (activeUpdate) {
      suppressTransformPersistenceCycles();
      const { position, rotation, scale } = activeUpdate.transform;
      transformMgr.transformHook.setPosition(position.x, position.y, position.z);
      transformMgr.transformHook.setRotation(rotation.x, rotation.y, rotation.z);
      transformMgr.transformHook.setScale(scale.x, scale.y, scale.z);
    }

    setSupportRenderRefreshNonce((value) => value + 1);
  }, [invalidatePendingTransformHistory, scene, suppressTransformPersistenceCycles, transformMgr.transformHook]);

  const handleLiftSelectedModels = React.useCallback(() => {
    // Remember where each model was, so turning auto-lift off returns it there.
    applySelectionPositionUpdates(buildLiftModeUpdates(
      scene.models,
      getSelectionTargetIds(),
      true,
      transformMgr.liftDistance,
    ));
  }, [applySelectionPositionUpdates, getSelectionTargetIds, scene.models, transformMgr.liftDistance]);

  const handleDropSelectedModels = React.useCallback(() => {
    placeSelectedModelsAtWorldZ(PLATE_CLEARANCE_MM, false, null);
  }, [placeSelectedModelsAtWorldZ]);

  /** A manual Z drag sets the height itself; the live snap stands down for that gesture. */
  const disableSnapForManualZMove = React.useCallback(() => {
    transformMgr.setSnapEnabled(false);
  }, [transformMgr]);

  const getCavityGeometryForModel = React.useCallback(
    (modelId: string) => cavityGeometryByModelIdRef.current.get(modelId)?.geometry ?? null,
    [cavityGeometryByModelIdRef],
  );

  /** Whether every model in the selection follows the lift distance. */
  const selectionLifted = React.useMemo(() => {
    const targetIds = getSelectionTargetIds();
    if (targetIds.length === 0) return false;
    const modelById = new Map(scene.models.map((model) => [model.id, model]));
    return targetIds.every((id) => {
      const model = modelById.get(id);
      return model ? isModelAutoLifted(model) : false;
    });
  }, [getSelectionTargetIds, scene.models]);

  const handleAutoLiftChange = React.useCallback((enabled: boolean) => {
    applySelectionPositionUpdates(buildLiftModeUpdates(
      scene.models,
      getSelectionTargetIds(),
      enabled,
      transformMgr.liftDistance,
    ));
  }, [applySelectionPositionUpdates, getSelectionTargetIds, scene.models, transformMgr.liftDistance]);

  /** Whether the bed a model stands on refuses edits. */
  const isModelPlateLocked = React.useCallback((modelId: string) => {
    const model = scene.models.find((candidate) => candidate.id === modelId);
    return model ? isSceneModelPlateLocked(model) : false;
  }, [isSceneModelPlateLocked, scene.models]);

  const notifyPlateLocked = React.useCallback(() => {
    notifyPlateLockedRef.current();
  }, []);

  const handleTransformStart = React.useCallback((
    operation: 'move' | 'rotate' | 'scale',
    details?: { axis?: 'x' | 'y' | 'z' | 'uniform'; isUniform?: boolean },
  ) => {
    skipNextTransformEndCommitRef.current = null;
    isScaleGestureRef.current = false;

    // A locked bed refuses the gesture itself, not just the commit: the gizmo would otherwise
    // move the model and the store would refuse on release, which reads as a broken gizmo.
    const modelsBeingTransformed = [
      ...(scene.activeModelId ? [scene.activeModelId] : []),
      ...scene.selectedModelIds,
    ];
    if (modelsBeingTransformed.some((modelId) => isModelPlateLocked(modelId))) {
      notifyPlateLockedRef.current();
      return false;
    }

    if (typeof window !== 'undefined' && supportDragResetRafRef.current !== null) {
      window.cancelAnimationFrame(supportDragResetRafRef.current);
      supportDragResetRafRef.current = null;
    }
    if (typeof window !== 'undefined' && supportDragResetSecondRafRef.current !== null) {
      window.cancelAnimationFrame(supportDragResetSecondRafRef.current);
      supportDragResetSecondRafRef.current = null;
    }

    // The gizmo moves the whole selection, so it asks about every selected model's supports.
    const destructiveTargetIds = scene.selectedModelIds.length > 1
      ? resolveModelActionTargetIds({
          modelIds: scene.models.map((model) => model.id),
          selectedModelIds: scene.selectedModelIds,
          activeModelId: scene.activeModelId,
        })
      : undefined;
    if (operation === 'rotate' && (details?.axis === 'x' || details?.axis === 'y')) {
      const proceed = requestDestructiveTransformSupportDeletion('Rotate X/Y', destructiveTargetIds);
      if (!proceed) return false;
    }

    if (operation === 'scale') {
      const proceed = requestDestructiveTransformSupportDeletion('Scale XYZ', destructiveTargetIds);
      if (!proceed) return false;
    }

    if (!scene.activeModelId || !scene.activeModel) return;
    const targetModelName = (scene.activeModel.name ?? scene.activeModelId).trim();

    if (operation === 'move' && details?.axis === 'z') {
      disableSnapForManualZMove();
      // A Z drag is a manual placement too, for every model it moves.
      setModelsAutoLift(getSelectionTargetIds(), false);
    }

    if (!pendingTransformHistoryRef.current || pendingTransformHistoryRef.current.modelId !== scene.activeModelId) {
      pendingTransformHistoryRef.current = {
        modelId: scene.activeModelId,
        before: {
          position: scene.activeModel.transform.position.clone(),
          rotation: scene.activeModel.transform.rotation.clone(),
          scale: scene.activeModel.transform.scale.clone(),
        },
        description: modelTransformLabel(operation, targetModelName),
        supportBefore: captureTransformSupportSnapshot().support,
      };
    }

    if (operation === 'rotate') {
      pendingRotateGizmoCommitRef.current = null;
    }

    isScaleGestureRef.current = operation === 'scale';
    return true;
  }, [captureTransformSupportSnapshot, disableSnapForManualZMove, getSelectionTargetIds, isModelPlateLocked, requestDestructiveTransformSupportDeletion, scene.activeModel, scene.activeModelId, scene.models, scene.selectedModelIds, setModelsAutoLift]);

  const ensurePendingTransformHistoryForActiveModel = React.useCallback((operation: 'move' | 'rotate' | 'scale') => {
    if (!scene.activeModelId || !scene.activeModel) return;

    const targetModelName = (scene.activeModel.name ?? scene.activeModelId).trim();
    if (!pendingTransformHistoryRef.current || pendingTransformHistoryRef.current.modelId !== scene.activeModelId) {
      const beforeSupportSnapshot = captureTransformSupportSnapshot();
      pendingTransformHistoryRef.current = {
        modelId: scene.activeModelId,
        before: {
          position: scene.activeModel.transform.position.clone(),
          rotation: scene.activeModel.transform.rotation.clone(),
          scale: scene.activeModel.transform.scale.clone(),
        },
        after: isFiniteTransform(transformMgr.transform)
          ? {
              position: transformMgr.transform.position.clone(),
              rotation: transformMgr.transform.rotation.clone(),
              scale: transformMgr.transform.scale.clone(),
            }
          : undefined,
        description: modelTransformLabel(operation, targetModelName),
        supportBefore: beforeSupportSnapshot.support,
      };
      return;
    }

    pendingTransformHistoryRef.current.description = modelTransformLabel(operation, targetModelName);
    if (isFiniteTransform(transformMgr.transform)) {
      pendingTransformHistoryRef.current.after = {
        position: transformMgr.transform.position.clone(),
        rotation: transformMgr.transform.rotation.clone(),
        scale: transformMgr.transform.scale.clone(),
      };
    }
  }, [captureTransformSupportSnapshot, isFiniteTransform, scene.activeModel, scene.activeModelId, transformMgr.transform]);

  React.useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && supportDragResetRafRef.current !== null) {
        window.cancelAnimationFrame(supportDragResetRafRef.current);
        supportDragResetRafRef.current = null;
      }
      if (typeof window !== 'undefined' && supportDragResetSecondRafRef.current !== null) {
        window.cancelAnimationFrame(supportDragResetSecondRafRef.current);
        supportDragResetSecondRafRef.current = null;
      }
      if (typeof window !== 'undefined' && supportSyncFallbackTimeoutRef.current !== null) {
        window.clearTimeout(supportSyncFallbackTimeoutRef.current);
        supportSyncFallbackTimeoutRef.current = null;
      }
    };
  }, []);

  const handleRotationComplete = () => {
    const targetModelId = scene.activeModelId;
    const targetModelName = (scene.activeModel?.name ?? targetModelId ?? 'Model').trim();
    if (pendingTransformHistoryRef.current && targetModelId && pendingTransformHistoryRef.current.modelId === targetModelId) {
      pendingTransformHistoryRef.current.description = rotateModelLabel(targetModelName);
      if (isFiniteTransform(transformMgr.transform)) {
        pendingTransformHistoryRef.current.after = {
          position: transformMgr.transform.position.clone(),
          rotation: transformMgr.transform.rotation.clone(),
          scale: transformMgr.transform.scale.clone(),
        };
      }
    } else {
      // No pending entry means no meaningful rotation delta was staged.
      return;
    }

    islands.clearScanData();
    const snapped = applyPostRotateLift();
    if (snapped && pendingTransformHistoryRef.current) {
      pendingTransformHistoryRef.current.after = {
        position: snapped.position.clone(),
        rotation: snapped.rotation.clone(),
        scale: snapped.scale.clone(),
      };
    }
    commitPendingTransformHistory();
  };

  const handleCameraChange = React.useCallback(() => {
    if (cameraResumeTimeoutRef.current !== null) {
      window.clearTimeout(cameraResumeTimeoutRef.current);
      cameraResumeTimeoutRef.current = null;
    }
    scene.setBackgroundGeometryWorkPaused(true);
  }, [scene]);

  const handleCameraEnd = React.useCallback(() => {
    if (cameraResumeTimeoutRef.current !== null) {
      window.clearTimeout(cameraResumeTimeoutRef.current);
    }

    cameraResumeTimeoutRef.current = window.setTimeout(() => {
      scene.setBackgroundGeometryWorkPaused(false);
      cameraResumeTimeoutRef.current = null;
    }, 140);
  }, [scene]);

  React.useEffect(() => {
    return () => {
      if (cameraResumeTimeoutRef.current !== null) {
        window.clearTimeout(cameraResumeTimeoutRef.current);
      }
      scene.setBackgroundGeometryWorkPaused(false);
    };
  }, [scene]);

  // A deferred BVH build or chunk-store encode is a single blocking call; it
  // cannot be interrupted once started, but it must not *start* under a gesture.
  // The camera already pauses the queue; a pointer press pauses it too, and the
  // reason set keeps one owner's resume from restarting it under the other.
  React.useEffect(() => {
    const pauseForPointer = () => {
      if (backgroundWorkResumeTimeoutRef.current !== null) {
        window.clearTimeout(backgroundWorkResumeTimeoutRef.current);
        backgroundWorkResumeTimeoutRef.current = null;
      }
      scene.setBackgroundGeometryWorkPaused(true, 'pointer');
    };

    const resumeAfterPointer = () => {
      if (backgroundWorkResumeTimeoutRef.current !== null) {
        window.clearTimeout(backgroundWorkResumeTimeoutRef.current);
      }
      backgroundWorkResumeTimeoutRef.current = window.setTimeout(() => {
        backgroundWorkResumeTimeoutRef.current = null;
        scene.setBackgroundGeometryWorkPaused(false, 'pointer');
      }, 350);
    };

    window.addEventListener('pointerdown', pauseForPointer, true);
    window.addEventListener('pointerup', resumeAfterPointer, true);
    window.addEventListener('pointercancel', resumeAfterPointer, true);
    return () => {
      window.removeEventListener('pointerdown', pauseForPointer, true);
      window.removeEventListener('pointerup', resumeAfterPointer, true);
      window.removeEventListener('pointercancel', resumeAfterPointer, true);
      if (backgroundWorkResumeTimeoutRef.current !== null) {
        window.clearTimeout(backgroundWorkResumeTimeoutRef.current);
        backgroundWorkResumeTimeoutRef.current = null;
      }
      scene.setBackgroundGeometryWorkPaused(false, 'pointer');
    };
  }, [scene]);

  React.useEffect(() => {
    const unregister = registerDeleteHandler(
      () => scene.mode === 'prepare' && scene.selectedModelIds.length > 0,
      () => {
        const ids = Array.from(new Set(scene.selectedModelIds));
        // Select-all means the whole scene: the beds go with the models, so the
        // scene is left as one empty plate rather than as empty beds.
        if (isSelectAllModelsActive) {
          void scene.deleteModelsAndExtraPlates(ids);
        } else {
          void deleteModels(ids);
        }
        setIsSelectAllModelsActive(false);
      },
      30,
    );

    return () => {
      unregister();
    };
  }, [isSelectAllModelsActive, scene]);

  React.useEffect(() => {
    const unregister = registerDeleteHandler(
      () => scene.mode === 'prepare' && isSelectAllModelsActive && scene.models.length > 0,
      () => {
        const ids = scene.models.map((model) => model.id);
        void scene.deleteModelsAndExtraPlates(ids);
        setIsSelectAllModelsActive(false);
      },
      20,
    );

    return () => {
      unregister();
    };
  }, [isSelectAllModelsActive, scene]);

  React.useEffect(() => {
    if (!isSelectAllModelsActive) return;

    const clearSelectAll = () => setIsSelectAllModelsActive(false);
    window.addEventListener('model-clicked', clearSelectAll as EventListener);
    window.addEventListener('model-deselected', clearSelectAll as EventListener);

    return () => {
      window.removeEventListener('model-clicked', clearSelectAll as EventListener);
      window.removeEventListener('model-deselected', clearSelectAll as EventListener);
    };
  }, [isSelectAllModelsActive]);

  const saveAsActive = useActionActive('GLOBAL', 'SAVE_AS');
  const wasSaveAsActive = React.useRef(false);

  React.useEffect(() => {
    if (!saveAsActive || wasSaveAsActive.current) {
      wasSaveAsActive.current = saveAsActive;
      return;
    }
    wasSaveAsActive.current = true;

    if (scene.models.length === 0) return;
    handleTopBarSaveSceneAs();
  }, [saveAsActive, scene.models.length, handleTopBarSaveSceneAs]);

  React.useEffect(() => {
    let cancelled = false;

    // The Duplicate tool is its own rail mode: this effect is what puts ghosts on the
    // plate for the Duplicate panel, and it reads that panel's settings, so it runs while
    // that tool is up. (It asked for the Arrange mode, which the tool rail split away from
    // Duplicate — that left the previews permanently empty, so nothing ghosted and Confirm
    // Duplicate had nothing to confirm.)
    if (scene.mode !== 'prepare' || transformMgr.transformMode !== 'duplicate') {
      setDuplicatePreviewTransforms([]);
      setDuplicateSourcePreviewTransform(null);
      setDuplicateGhostPlateOffsets([]);
      return () => {
        cancelled = true;
      };
    }

    if (!scene.activeModel) {
      setDuplicatePreviewTransforms([]);
      setDuplicateSourcePreviewTransform(null);
      setDuplicateGhostPlateOffsets([]);
      return () => {
        cancelled = true;
      };
    }

    const model = scene.activeModel;

    if (duplicateLayoutMode === 'auto' && duplicatePrecisionMode === 'high_precision') {
      setDuplicatePreviewTransforms([]);
      setDuplicateSourcePreviewTransform(null);
      setDuplicateGhostPlateOffsets([]);
      return () => {
        cancelled = true;
      };
    }

    const sourceDims = getModelSupportAwareDimensionsMm(model, undefined, model.transform);
    const width = sourceDims.width;
    const depth = sourceDims.depth;
    const height = sourceDims.height;

    const slots: THREE.Vector3[] = [];

    if (duplicateLayoutMode === 'array') {
      // A manual array is laid where the user asked for it, so it asks for no beds.
      setDuplicateGhostPlateOffsets([]);

      const countX = Math.max(1, Math.round(duplicateArrayCountX));
      const countY = Math.max(1, Math.round(duplicateArrayCountY));
      const countZ = Math.max(1, Math.round(duplicateArrayCountZ));
      // Gaps may be negative (nested arrays); floor the step so it advances.
      const stepX = Math.max(0.1, width + duplicateArrayGapX);
      const stepY = Math.max(0.1, depth + duplicateArrayGapY);
      const stepZ = Math.max(0.1, height + duplicateArrayGapZ);

      const originOffsetX = ((countX - 1) * stepX) * 0.5;
      const originOffsetY = ((countY - 1) * stepY) * 0.5;
      const originOffsetZ = ((countZ - 1) * stepZ) * 0.5;

      for (let z = 0; z < countZ; z += 1) {
        for (let y = 0; y < countY; y += 1) {
          for (let x = 0; x < countX; x += 1) {
            slots.push(new THREE.Vector3(
              model.transform.position.x + (x * stepX) - originOffsetX,
              model.transform.position.y + (y * stepY) - originOffsetY,
              model.transform.position.z + (z * stepZ) - originOffsetZ,
            ));
          }
        }
      }
    } else {
      const totalCount = Math.max(1, duplicateTotalCopies);
      // Spacing may be negative (nesting); clamp so a step never collapses.
      const spacing = Math.max(-Math.min(width, depth) + 0.1, duplicateSpacingMm);

      const { minX, maxX, minY, maxY } = plateBuildArea({
        footprint: scene.view3dSettings,
        safetyMarginMm: scene.view3dSettings.safetyMarginMm,
      });

      const plateWidth = Math.max(1, maxX - minX);
      const plateDepth = Math.max(1, maxY - minY);

      // Add small epsilon to prevent floating point edge cases when spacing is very small
      const gridSpacing = spacing > 0 ? spacing : 0.001;
      const maxCols = Math.max(1, Math.floor((plateWidth + gridSpacing) / (width + gridSpacing)));
      const maxRows = Math.max(1, Math.floor((plateDepth + gridSpacing) / (depth + gridSpacing)));
      const usedCols = maxCols;
      const usedRows = maxRows;

      // Use actual spacing (including 0) for layout, not gridSpacing
      const totalUsedWidth = (usedCols * width) + Math.max(0, usedCols - 1) * spacing;
      const totalUsedDepth = (usedRows * depth) + Math.max(0, usedRows - 1) * spacing;

      const startX = minX + ((plateWidth - totalUsedWidth) * 0.5) + (width * 0.5);
      const startY = minY + ((plateDepth - totalUsedDepth) * 0.5) + (depth * 0.5);

      const projectPolygon = (poly: THREE.Vector2[], axis: THREE.Vector2) => {
        let min = Infinity;
        let max = -Infinity;
        for (const point of poly) {
          const projected = point.dot(axis);
          min = Math.min(min, projected);
          max = Math.max(max, projected);
        }
        return { min, max };
      };

      const polygonsOverlap = (a: THREE.Vector2[], b: THREE.Vector2[]) => {
        const testAxes = (poly: THREE.Vector2[]) => {
          for (let i = 0; i < poly.length; i += 1) {
            const p0 = poly[i];
            const p1 = poly[(i + 1) % poly.length];
            const edge = new THREE.Vector2(p1.x - p0.x, p1.y - p0.y);
            if (edge.lengthSq() <= 1e-10) continue;
            const axis = new THREE.Vector2(-edge.y, edge.x).normalize();
            const pa = projectPolygon(a, axis);
            const pb = projectPolygon(b, axis);
            if (pa.max <= pb.min + spacing || pb.max <= pa.min + spacing) return false;
          }
          return true;
        };
        return testAxes(a) && testAxes(b);
      };

      const blockedPolygons = scene.models
        .filter((m) => m.visible && m.id !== model.id)
        .map((m) => getModelSupportAwareFootprintPolygonRef.current(m, undefined, m.transform));

      const candidateCenters: Array<{ x: number; y: number; distSq: number }> = [];
      for (let row = 0; row < maxRows; row += 1) {
        for (let col = 0; col < maxCols; col += 1) {
          const x = startX + col * (width + spacing);
          const y = startY + row * (depth + spacing);
          const dx = x - model.transform.position.x;
          const dy = y - model.transform.position.y;
          candidateCenters.push({ x, y, distSq: dx * dx + dy * dy });
        }
      }

      candidateCenters.sort((a, b) => a.distSq - b.distSq);

      const chosenCenters: Array<{ x: number; y: number }> = [];
      for (const candidate of candidateCenters) {
        if (chosenCenters.length >= totalCount) break;

        const candidateTransform = {
          position: new THREE.Vector3(candidate.x, candidate.y, model.transform.position.z),
          rotation: model.transform.rotation.clone(),
          scale: model.transform.scale.clone(),
        };
        const candidatePolygon = getModelSupportAwareFootprintPolygonRef.current(model, undefined, candidateTransform);

        if (blockedPolygons.some((blocked) => polygonsOverlap(candidatePolygon, blocked))) {
          continue;
        }

        chosenCenters.push({ x: candidate.x, y: candidate.y });
        blockedPolygons.push(candidatePolygon);
      }

      // The grid is in the plate's own millimetres, so a copy becomes a world position
      // through where that plate sits: on plate 2 the copies belong on plate 2, not back
      // on plate 1.
      const activeOffset = scene.plateOffsetFor(scene.activePlateId);
      for (const center of chosenCenters) {
        slots.push(new THREE.Vector3(
          center.x + activeOffset.dxMm,
          center.y + activeOffset.dyMm,
          model.transform.position.z,
        ));
      }

      // What the plate cannot take goes onto beds this run would add, which the preview
      // shows as ghosts. Every bed is the same shape and an added bed is empty, so the
      // same grid places those copies, and the cascade says where each bed lands — the
      // beds are only created if the duplicate is confirmed.
      const remaining = Math.max(0, totalCount - chosenCenters.length);
      const perBed = Math.max(1, maxCols * maxRows);
      const ghostBeds = remaining > 0 ? Math.ceil(remaining / perBed) : 0;
      const ghostOffsets: Array<{ dxMm: number; dyMm: number }> = [];
      let placedOnGhostBeds = 0;
      const ghostSlots = appendedPlateSlots({
        plates: scene.plates,
        count: ghostBeds,
        footprint: scene.view3dSettings,
        ordering: scene.plateOrdering,
      });

      for (const { dxMm, dyMm } of ghostSlots) {
        const offset = { dxMm, dyMm };
        ghostOffsets.push(offset);

        // Nearest the middle of that bed first, which is where the eye looks for them.
        const bedCenterX = (minX + maxX) * 0.5 + offset.dxMm;
        const bedCenterY = (minY + maxY) * 0.5 + offset.dyMm;
        const orderedCenters = candidateCenters
          .map((candidate) => ({
            x: candidate.x,
            y: candidate.y,
            distSq: ((candidate.x + offset.dxMm - bedCenterX) ** 2) + ((candidate.y + offset.dyMm - bedCenterY) ** 2),
          }))
          .sort((a, b) => a.distSq - b.distSq);

        for (let i = 0; i < orderedCenters.length && placedOnGhostBeds < remaining; i += 1) {
          const center = orderedCenters[i];
          slots.push(new THREE.Vector3(
            center.x + offset.dxMm,
            center.y + offset.dyMm,
            model.transform.position.z,
          ));
          placedOnGhostBeds += 1;
        }
      }

      setDuplicateGhostPlateOffsets(ghostOffsets);
    }

    if (slots.length <= 1) {
      setDuplicatePreviewTransforms([]);
      setDuplicateSourcePreviewTransform(null);
      setDuplicateGhostPlateOffsets([]);
      return;
    }

    let sourceSlotIndex = 0;
    let sourceSlotDistanceSq = Number.POSITIVE_INFINITY;

    slots.forEach((slot, index) => {
      const dx = slot.x - model.transform.position.x;
      const dy = slot.y - model.transform.position.y;
      const distSq = dx * dx + dy * dy;
      if (distSq < sourceSlotDistanceSq) {
        sourceSlotDistanceSq = distSq;
        sourceSlotIndex = index;
      }
    });

    const sourceSlot = slots[sourceSlotIndex];
    setDuplicateSourcePreviewTransform({
      position: new THREE.Vector3(sourceSlot.x, sourceSlot.y, sourceSlot.z),
      rotation: model.transform.rotation.clone(),
      scale: model.transform.scale.clone(),
    });

    const previews: Array<{ position: THREE.Vector3; rotation: THREE.Euler; scale: THREE.Vector3 }> = [];
    slots.forEach((slot, index) => {
      if (index === sourceSlotIndex) return;
      previews.push({
        position: new THREE.Vector3(slot.x, slot.y, slot.z),
        rotation: model.transform.rotation.clone(),
        scale: model.transform.scale.clone(),
      });
    });

    setDuplicatePreviewTransforms(previews);

    return () => {
      cancelled = true;
    };
  }, [
    buildHighPrecisionArrangeModels,
    duplicateArrayCountX,
    duplicateArrayCountY,
    duplicateArrayCountZ,
    duplicateArrayGapX,
    duplicateArrayGapY,
    duplicateArrayGapZ,
    duplicateLayoutMode,
    duplicatePrecisionMode,
    duplicateSpacingMm,
    duplicateTotalCopies,
    getModelSupportAwareDimensionsMm,
    scene.activeModel,
    scene.activePlateId,
    scene.models,
    scene.mode,
    scene.plateOffsetFor,
    scene.plateOrdering,
    scene.plates,
    scene.view3dSettings.depthMm,
    scene.view3dSettings.originMode,
    scene.view3dSettings.safetyMarginMm,
    scene.view3dSettings.widthMm,
    transformMgr.transformMode,
  ]);

  const handlePlaceOnFaceAnimationStart = React.useCallback(() => {
    ensurePendingTransformHistoryForActiveModel('rotate');

    // Place-On-Face is an orientation-to-plate operation, so it restores the
    // live snap even if a manual Z drag had stood it down for that gesture.
    transformMgr.setSnapEnabled(true);

    setIsTransforming(true);
  }, [ensurePendingTransformHistoryForActiveModel, transformMgr, setIsTransforming]);

  const persistActiveModelModifiers = React.useCallback((
    next: ModelMeshModifiers | undefined,
    options?: ModelMeshModifiersHistoryOptions,
  ) => {
    const activeModelId = scene.activeModel?.id;
    if (!activeModelId) return;
    scene.setModelMeshModifiers(activeModelId, next, options);
  }, [scene]);

  const holePunch = useHolePunchManager({
    scene,
    transformMgr,
    sleep,
    hollowingState,
    hollowingDraftEnabled,
    hollowPreview,
    isShellOpenFaceSelected,
    defaultHolePunchState,
    recommendedHolePunchDepthMm,
    setHollowingState,
    setIsShellOpenFaceSelected,
    setHollowingDraftEnabled,
    persistActiveModelModifiers,
    setPendingModifierResetAction,
    hollowingSourceByModelIdRef,
    hollowPreviewResultCacheRef,
    isApplyingHolePunch,
    setIsApplyingHolePunch,
    isApplyingHollowing,
    pendingHolePunchAutoApplyModelId,
    setPendingHolePunchAutoApplyModelId,
    selectedHolePunchPlacementIds,
    setSelectedHolePunchPlacementIds,
    setHoveredHolePunchPlacementId,
    setHolePunchHoverPlacement,
    showOperationError,
    setShowDamagedModelDialog,
    beginFinalizing,
    clearFinalizing,
    nextPaint,
  });
  const {
    holePunchState,
    setHolePunchState,
    holePunchPlacements,
    setHolePunchPlacements,
    holePunchPlacementsRef,
    holePunchDragStateRef,
    suppressHolePunchClickPlacementIdRef,
    suppressHolePunchGizmoReleaseClickUntilRef,
    holePunchAutoDepthRaycasterRef,
    holePunchAutoDepthMeshRef,
    selectedHolePunchPlacementIdSet,
    selectedHolePunchPlacements,
    canUseAutoHolePunchDepth,
    syncHolePunchPanelFromSelection,
    activeHolePunchPlacements,
    previousRecommendedHolePunchDepthRef,
    appliedHolePunchPlacementsSignature,
    draftHolePunchPlacementsSignature,
    isHolePunchApplied,
    holePunchNeedsBake,
    isHolePunchDirty,
    appliedHolePunchPlacementIds,
    canResetHolePunch,
    persistHolePunchPlacementsForModel,
    computeAutoHolePunchDepthMmForGeometry,
    computeAutoHolePunchDepthMm,
    buildHolePunchPlacementForHit,
    buildHolePunchPlacementFromHit,
    handleHolePunchClick,
    handleHolePunchHover,
    handleSelectHolePunchPlacement,
    handleHolePunchPlacementDragStart,
    handleHolePunchPlacementDragMove,
    handleHolePunchPlacementDragEnd,
    holePunchGizmoDragRef,
    handleHolePunchGizmoMoveStart,
    handleHolePunchGizmoMove,
    handleHolePunchGizmoMoveEnd,
    holePunchGizmoRotateRef,
    handleHolePunchGizmoRotateStart,
    handleHolePunchGizmoRotate,
    handleHolePunchGizmoRotateEnd,
    handleDeleteSelectedHolePunchPlacement,
    handleHolePunchStateChange,
    handleResetHolePunch,
    requestResetHolePunch,
    handleApplyHolePunch,
  } = holePunch;

  // Hollowing-aware Ctrl/Cmd+A/C/V/S hotkeys (hotkey-store rewrite from #297).
  React.useEffect(() => {
    let wasAPressed = false;
    let wasCPressed = false;
    let wasVPressed = false;
    let wasSPressed = false;

    const unsubscribe = hotkeyStore.subscribe((state) => {
      const active = state.activeKeys;
      const hasPrimaryModifier = isPrimaryModifierPressed(active);
      const isAPressed = active.has('a') && hasPrimaryModifier;
      const isCPressed = active.has('c') && hasPrimaryModifier;
      const isVPressed = active.has('v') && hasPrimaryModifier;
      const isSPressed = active.has('s') && hasPrimaryModifier;

      const isAJustPressed = isAPressed && !wasAPressed;
      const isCJustPressed = isCPressed && !wasCPressed;
      const isVJustPressed = isVPressed && !wasVPressed;
      const isSJustPressed = isSPressed && !wasSPressed;

      if (isAJustPressed) {
        if ((scene.mode === 'prepare' || scene.mode === 'support') && transformMgr.transformMode === 'hollowing') {
          if (activeHolePunchPlacements.length > 0) {
            const nextIds = activeHolePunchPlacements.map((placement) => placement.id);
            setSelectedHolePunchPlacementIds(nextIds);
            syncHolePunchPanelFromSelection(nextIds, activeHolePunchPlacements, nextIds[nextIds.length - 1] ?? null);
            setHoveredHolePunchPlacementId(null);
            setHolePunchHoverPlacement(null);
          }
        } else if (scene.mode === 'prepare') {
          if (scene.models.length > 0) {
            const visibleIds = scene.models.filter((model) => model.visible).map((model) => model.id);
            if (visibleIds.length > 0) {
              scene.setSelectedModelIds(visibleIds);
              setActiveModelId(visibleIds[0]);
            }
            setIsSelectAllModelsActive(true);
          }
        }
      }

      if (isCJustPressed && !active.has('alt')) {
        if (scene.mode === 'prepare') {
          if (scene.selectedModelIds.length === 0 && !scene.activeModelId) return;
          if (scene.selectedModelIds.length > 0) {
            scene.copySelectedModels();
          } else if (scene.activeModelId) {
            scene.copyModel(scene.activeModelId);
          }
        }
      }

      if (isVJustPressed && !active.has('alt')) {
        if (scene.mode === 'prepare' && scene.canPasteModel) {
          const pastedIds = scene.pasteCopiedModelsAutoArrange(arrangeSpacingMm);
          // Paste shares geometry with the source — add its cached volume directly
          // instead of waiting for the async resin effect loop.
          if (pastedIds.length > 0 && printingEstimatedResinMlRef.current != null) {
            const pastedModel = scene.models.find((m) => pastedIds.includes(m.id));
            if (pastedModel) {
              const inputs = resinVolumeGeometryInputs(pastedModel.geometry.geometry);
              const cachedMl = inputs ? printingBaseResinMlCacheRef.current.get(inputs.cacheKey) ?? null : null;
              if (cachedMl != null) {
                // Supports and the raft did not change: only the model's own volume joins.
                const nextTotal = printingEstimatedResinMlRef.current + scaleResinMl(cachedMl, pastedModel.transform.scale);
                printingEstimatedResinMlRef.current = nextTotal;
                setPrintingEstimatedResinMl(nextTotal);
              }
            }
          }
        }
      }

      if (isSJustPressed && !active.has('alt') && !active.has('shift')) {
        if (scene.models.length > 0) {
          void handleTopBarSaveScene();
        }
      }

      wasAPressed = isAPressed;
      wasCPressed = isCPressed;
      wasVPressed = isVPressed;
      wasSPressed = isSPressed;
    });

    return unsubscribe;
  }, [
    scene,
    transformMgr.transformMode,
    activeHolePunchPlacements,
    syncHolePunchPanelFromSelection,
    arrangeSpacingMm,
    handleTopBarSaveScene,
    printingEstimatedResinMlRef,
    printingBaseResinMlCacheRef,
    setPrintingEstimatedResinMl
  ]);

  // Relocated from the early state block: depends on hollowPreview which is now
  // produced by useHollowingManager (declared above, after transformMgr).
  const shouldForceHollowingXray = (scene.mode === 'prepare' || scene.mode === 'support')
    && transformMgr.transformMode === 'hollowing'
    && !scene.activeModel?.meshModifiers?.hollowing?.bakedIntoGeometry;
  const effectiveShaderType = (shouldForceHollowingXray || hollowPreview)
    ? 'xray'
    : scene.shaderType;

  // The Overhangs quick toggle remembers what it interrupted, so turning it off
  // puts the viewport back where it was rather than on an arbitrary mode.
  const preOverhangViewTypeRef = React.useRef<MeshShaderType>('soft_clay');
  const toggleOverhangView = React.useCallback((next: boolean) => {
    if (next) {
      if (scene.shaderType !== 'overhang_heatmap') {
        preOverhangViewTypeRef.current = scene.shaderType;
      }
      setShaderType('overhang_heatmap');
      return;
    }
    const previous = preOverhangViewTypeRef.current;
    setShaderType(previous === 'overhang_heatmap' ? 'soft_clay' : previous);
  }, [scene.shaderType, setShaderType]);

  // Populate the hollowing manager deps now that the hole-punch manager and
  // shared callbacks exist (breaks the TDZ/dependency cycle). In an insertion
  // effect for the same reason as the import/export deps above.
  React.useInsertionEffect(() => {
    hollowingDepsRef.current = {
      showOperationError,
      setShowDamagedModelDialog,
      beginFinalizing,
      clearFinalizing,
      nextPaint,
      persistActiveModelModifiers,
      setPendingModifierResetAction,
      setInteriorView,
      computeAutoHolePunchDepthMmForGeometry,
      setHolePunchState,
      setHolePunchPlacements,
      holePunchPlacementsRef,
      setPendingHolePunchAutoApplyModelId,
      setPendingBlockerResetState,
      setSelectedHolePunchPlacementIds,
      setHoveredHolePunchPlacementId,
      setHolePunchHoverPlacement,
      interiorView,
    };
  });

  const handleConfirmModifierReset = React.useCallback(() => {
    const action = pendingModifierResetAction;
    setPendingModifierResetAction(null);
    if (action === 'hollowing') {
      handleResetHollowing();
      return;
    }
    if (action === 'clear_hollowing') {
      handleClearAppliedHollowing();
      return;
    }
    if (action === 'hole_punch') {
      handleResetHolePunch();
    }
  }, [handleClearAppliedHollowing, handleResetHolePunch, handleResetHollowing, pendingModifierResetAction]);

  const handleConfirmBlockerReset = React.useCallback(() => {
    const next = pendingBlockerResetState;
    setPendingBlockerResetState(null);
    if (!next) return;
    // Re-apply the state change that was deferred — this clears blockers.
    const resolutionChanged = Math.abs(next.voxelSizeMm - hollowingState.voxelSizeMm) > 1e-6;
    const blockedVoxelIndices = resolutionChanged ? [] : [];
    setHollowingState(next);
    setIsShellOpenFaceSelected(next.mode === 'shell_open_face' ? false : true);
    setHollowingDraftEnabled(true);
    setBlockedHollowVoxelIndices(blockedVoxelIndices);
    setEditingBlockedHollowVoxelIndices(blockedVoxelIndices);
    // Persist like handleHollowingStateChange does
    const activeModel = scene.activeModel;
    if (!activeModel) return;
    persistActiveModelModifiers({
      ...(activeModel.meshModifiers ?? {}),
      hollowing: {
        ...(activeModel.meshModifiers?.hollowing ?? {}),
        enabled: true,
        bakedIntoGeometry: false,
        blockedVoxelIndices,
        blockedVoxelRotationQuat: undefined,
        mode: next.mode,
        voxelSizeMm: next.voxelSizeMm,
        shellThicknessMm: next.shellThicknessMm,
        infillMode: next.infillMode ?? defaultHollowingState.infillMode,
        infillCellMm: next.infillCellMm ?? defaultHollowingState.infillCellMm,
        infillBeamRadiusMm: next.infillBeamRadiusMm ?? defaultHollowingState.infillBeamRadiusMm,
        openFace: next.openFace,
        openFaceSelected: next.mode === 'shell_open_face' ? false : true,
      },
    }, { historyDescription: HOLLOWING_SETTINGS_LABEL });
  }, [defaultHollowingState, hollowingState, pendingBlockerResetState, persistActiveModelModifiers, scene.activeModel, setBlockedHollowVoxelIndices, setEditingBlockedHollowVoxelIndices, setHollowingDraftEnabled, setHollowingState, setIsShellOpenFaceSelected]);


  const handleToolRailHover = React.useCallback((mode: TransformMode | null) => {
    if (mode === 'hollowing') {
      if (scene.mode === 'prepare' || scene.mode === 'support') {
        const activeModel = scene.activeModel;
        if (activeModel) {
          const persistedHollowing = activeModel.meshModifiers?.hollowing;
          const warmupState: HollowingPanelState = persistedHollowing?.enabled
            ? {
                mode: persistedHollowing.mode === 'shell_open_face' ? 'cavity' : persistedHollowing.mode,
                voxelSizeMm: persistedHollowing.voxelSizeMm,
                shellThicknessMm: persistedHollowing.shellThicknessMm,
                infillMode: persistedHollowing.infillMode ?? defaultHollowingState.infillMode,
                infillCellMm: persistedHollowing.infillCellMm ?? defaultHollowingState.infillCellMm,
                infillBeamRadiusMm: persistedHollowing.infillBeamRadiusMm ?? defaultHollowingState.infillBeamRadiusMm,
                openFace: persistedHollowing.openFace,
              }
            : defaultHollowingState;

          void primeHollowPreviewCache(activeModel, warmupState);
        }
      }
      return;
    }
  }, [
    defaultHollowingState,
    primeHollowPreviewCache,
    scene.activeModel,
    scene.mode,
  ]);

  React.useEffect(() => {
    if (canUseAutoHolePunchDepth || holePunchState.depthMode !== 'auto') {
      return;
    }

    setHolePunchState((previous) => ({ ...previous, depthMode: 'manual' }));
  }, [canUseAutoHolePunchDepth, holePunchState.depthMode]);

  React.useEffect(() => {
    const activeModel = scene.activeModel;
    if (!activeModel) {
      setHolePunchPlacements([]);
      setSelectedHolePunchPlacementIds([]);
      setHolePunchHoverPlacement(null);
      setHollowingState(defaultHollowingState);
      setIsShellOpenFaceSelected(true);
      setHollowingDraftEnabled(false);
      setHollowingEditMode(false);
      setBlockedHollowVoxelIndices([]);
      setEditingBlockedHollowVoxelIndices([]);
      setHolePunchState(defaultHolePunchState);
      return;
    }

    const persistedPlacements = fromPersistedHolePunchPlacements(
      activeModel,
      activeModel.meshModifiers?.holePunches ?? [],
    );

    // Preserve worldFrame from current draft placements when the id matches
    // and the normal is unchanged. This prevents the persist round-trip from
    // dropping X/Z-axis rotation (around the cylinder's own axis) applied via
    // the gizmo — without this the gizmo rotation snaps back on release.
    setHolePunchPlacements((previous) => {
      const prevById = new Map(previous.map((p) => [p.id, p]));
      return persistedPlacements.map((placement) => {
        const prev = prevById.get(placement.id);
        if (
          prev?.worldFrame
          && placement.worldNormal.distanceToSquared(prev.worldNormal) < 1e-8
        ) {
          return { ...placement, worldFrame: prev.worldFrame };
        }
        return placement;
      });
    });
    setHoveredHolePunchPlacementId((previous) => (
      previous && persistedPlacements.some((placement) => placement.id === previous)
        ? previous
        : null
    ));
    setHolePunchHoverPlacement(null);

    const persistedHollowing = activeModel.meshModifiers?.hollowing;
    const nextCanUseAutoHolePunchDepth = Boolean(
      persistedHollowing?.enabled || persistedHollowing?.bakedIntoGeometry,
    );
    const nextHollowingPanelState = {
      mode: (persistedHollowing?.mode ?? defaultHollowingState.mode) === 'shell_open_face' ? 'cavity' : (persistedHollowing?.mode ?? defaultHollowingState.mode),
      voxelSizeMm: persistedHollowing?.voxelSizeMm ?? defaultHollowingState.voxelSizeMm,
      shellThicknessMm: persistedHollowing?.shellThicknessMm ?? defaultHollowingState.shellThicknessMm,
      infillMode: persistedHollowing?.infillMode ?? defaultHollowingState.infillMode,
      infillCellMm: persistedHollowing?.infillCellMm ?? defaultHollowingState.infillCellMm,
      infillBeamRadiusMm: persistedHollowing?.infillBeamRadiusMm ?? defaultHollowingState.infillBeamRadiusMm,
      openFace: persistedHollowing?.openFace ?? defaultHollowingState.openFace,
    };

    const nextShellOpenFaceSelected = nextHollowingPanelState.mode === 'shell_open_face'
      ? (persistedHollowing?.openFaceSelected ?? true)
      : true;
    setIsShellOpenFaceSelected(nextShellOpenFaceSelected);
    if (!nextShellOpenFaceSelected) {
      setSelectedHolePunchPlacementIds([]);
      setHoveredHolePunchPlacementId(null);
      setHolePunchHoverPlacement(null);
    }

    if (persistedHollowing?.enabled) {
      setHollowingDraftEnabled(true);
      setHollowingState(nextHollowingPanelState);
    } else {
      setHollowingDraftEnabled(false);
      setHollowingState(nextHollowingPanelState);
    }
    // If the persisted data lacks voxelSizeMm (old voxelResolution format), the
    // blocked indices were computed at a fixed resolution that doesn't map to the
    // current voxel-size-based grid — clear them to avoid corrupt previews.
    const blockersFromOldFormat = (
      persistedHollowing?.blockedVoxelIndices?.length
      && persistedHollowing.voxelSizeMm == null
      && 'voxelResolution' in (persistedHollowing as Record<string, unknown>)
    );
    const persistedBlockedIndices = blockersFromOldFormat
      ? (console.warn('[Hollowing] Cleared blockers from old voxelResolution format — incompatible with current voxel-size grid.'), [])
      : (persistedHollowing?.blockedVoxelIndices ?? []);
    setBlockedHollowVoxelIndices(persistedBlockedIndices);
    // Preserve edit mode state: don't reset editing indices or exit edit mode
    // when a hollowing parameter change (e.g. shell thickness or voxel resolution)
    // triggers this sync effect through the model modifier update.
    if (!hollowingEditModeRef.current) {
      setEditingBlockedHollowVoxelIndices(persistedBlockedIndices);
      setHollowingEditMode(false);
    }

    setSelectedHolePunchPlacementIds((previous) => {
      const nextSelectedIds = previous.filter(
        (id) => persistedPlacements.some((placement) => placement.id === id),
      );
      if (nextSelectedIds.length > 0) {
        syncHolePunchPanelFromSelection(
          nextSelectedIds,
          persistedPlacements,
          nextSelectedIds[nextSelectedIds.length - 1] ?? null,
          nextCanUseAutoHolePunchDepth,
        );
      } else if (persistedPlacements.length === 0) {
        setHolePunchState((previousState) => ({
          radiusMm: previousState.radiusMm,
          depthMm: getDefaultHolePunchDepthMm(nextHollowingPanelState.shellThicknessMm),
          depthMode: nextCanUseAutoHolePunchDepth ? previousState.depthMode : 'manual',
        }));
      } else {
        setHolePunchState((previousState) => ({
          ...previousState,
          depthMode: nextCanUseAutoHolePunchDepth ? previousState.depthMode : 'manual',
        }));
      }
      return nextSelectedIds;
    });
  }, [
    canUseAutoHolePunchDepth,
    scene.activeModel,
    defaultHolePunchState,
    defaultHollowingState,
    syncHolePunchPanelFromSelection,
  ]);

  React.useEffect(() => {
    if ((scene.mode !== 'prepare' && scene.mode !== 'support') || transformMgr.transformMode !== 'hollowing') {
      return;
    }

    if (isApplyingHollowing) return;

    if (isHollowingApplied && !isHollowingDirty) {
      clearPendingHollowPreviewDebounce();
      if (hollowPreview) {
        clearHollowPreview();
      }
      return;
    }

    if (isShellFaceSelectionPending) {
      clearPendingHollowPreviewDebounce();
      if (hollowPreview) {
        clearHollowPreview();
      }
      return;
    }

    const activeModel = scene.activeModel;
    if (!activeModel) {
      clearHollowPreview();
      return;
    }

    // Single source of truth for preview options and cache keys, shared with
    // the toolbar-hover warmup path. Building options inline here previously
    // omitted `previewVoxelSpheres: true` (and `drainHoles: []`), which made
    // every debounced parameter change run the full cavity-mesh build — and,
    // on manifold failure, the entire stabilization retry cascade — for a
    // result the preview never renders, while also splitting the cache keys
    // so warmup-primed entries could never serve the live preview.
    const {
      sourceGeometry,
      sourceGeometryKey,
      options,
      previewKey,
    } = buildHollowPreviewRequest(activeModel);

    if (hollowPreview && hollowPreview.modelId === activeModel.id && hollowPreview.previewKey === previewKey) {
      return;
    }

    clearPendingHollowPreviewDebounce();
    hollowPreviewDebounceTimerRef.current = setTimeout(() => {
      void runHollowPreview({
        activeModel,
        sourceGeometry,
        sourceGeometryKey,
        options,
        previewKey,
        notifyUnavailable: false,
      });
    }, HOLLOW_PREVIEW_DEBOUNCE_MS);

    return () => {
      clearPendingHollowPreviewDebounce();
    };
  }, [
    buildHollowPreviewRequest,
    clearHollowPreview,
    clearPendingHollowPreviewDebounce,
    hollowPreview,
    isHollowingApplied,
    isHollowingDirty,
    isApplyingHollowing,
    isShellFaceSelectionPending,
    runHollowPreview,
    scene.activeModel,
    scene.mode,
    transformMgr.transformMode,
  ]);

  const handlePlaceOnFace = React.useCallback((modelId: string) => {
    if (scene.activeModelId !== modelId) return;
    handleTransformEnd('rotate');
  }, [handleTransformEnd, scene.activeModelId]);

  const handlePlaceOnFaceBeforeApply = React.useCallback((_normal: THREE.Vector3, continueApply: () => void) => {
    return requestDestructiveTransformSupportDeletionWithContinuation('Place On Face', continueApply);
  }, [requestDestructiveTransformSupportDeletionWithContinuation]);

  const mirrorToolActive = scene.mode === 'prepare' && transformMgr.transformMode === 'mirror';

  // Organic Cut tool session. All Cutting-Mode state and the cut round-trip live
  // inside the feature hook; page.tsx only supplies the active geometry and
  // renders the two mounts below. See src/features/organicCut/.
  const organicCutToolActive = scene.mode === 'prepare' && transformMgr.transformMode === 'organicCut';
  useUndoRedoHotkeys();
  const organicCut = useOrganicCutSession({
    toolActive: organicCutToolActive,
    activeGeometry: scene.activeModel?.geometry.geometry ?? null,
    activeGeometryKey: scene.activeModel?.id ?? null,
    activeModelId: scene.activeModel?.id ?? null,
    activeModelScale: scene.activeModel ? scene.activeModel.transform.scale.toArray() : null,
    commitParts: React.useCallback((parts: THREE.BufferGeometry[]) => {
      const target = scene.activeModel;
      if (!target) {
        console.warn('[organicCut] commitParts: no active model');
        return false;
      }
      // ONE atomic split — replacing + adding as separate calls races on stale
      // state and deletes a piece. A multi-loop cut may hand us >2 parts.
      const newIds = scene.splitModelIntoParts(target.id, parts, ORGANIC_CUT_LABEL);
      console.info(`[organicCut] commitParts OK | parts=${parts.length} newModelIds=${newIds?.join(',') ?? 'null'}`);
      return newIds != null;
    }, [scene]),
  });

  // The cut's pointer and keyboard handling lives in the session; the host only
  // lends it the right-click gesture the editor menu shares.
  React.useEffect(() => {
    organicCutContextMenuRef.current = organicCut.tryOpenContextMenu;
  }, [organicCut.tryOpenContextMenu]);

  // Mirror session state: while the user is in Mirror mode we don't bake the
  // geometry per-click (a 2.4M-vert bake is slow on big meshes). Instead, each
  // click toggles a parity bit and applies a negative-scale transform — the GPU
  // renders the flip immediately. On exit we run one combined bake against the
  // accumulated parity bits and reset the scale to positive.
  // A brush stroke over faces longer than the brush splits them and replaces the mesh.
  useMeshSmoothingGeometryReplacement(scene);

  const mirror = useMirrorManager({
    scene,
    transformMgr,
    mirrorToolActive,
    mirrorSessionRef,
    suppressTransformPersistenceCycles,
    requestDestructiveTransformSupportDeletionWithContinuation,
  });

  React.useEffect(() => {
    finalizeMirrorSessionRef.current = mirror.flushPendingBake;
  }, [mirror.flushPendingBake]);

  return (
    <EditorLayout>
      <TopBar
        meshColor={scene.meshColor}
        onMeshColorChange={scene.setMeshColor}
        configuredShaderType={scene.configuredShaderType}
        onConfiguredShaderTypeChange={scene.setConfiguredShaderType}
        matcapVariant={scene.matcapVariant}
        onMatcapVariantChange={scene.setMatcapVariant}
        flatUseVertexColors={scene.flatUseVertexColors}
        onFlatUseVertexColorsChange={scene.setFlatUseVertexColors}
        ambientIntensity={scene.ambientIntensity}
        onAmbientIntensityChange={scene.setAmbientIntensity}
        directionalIntensity={scene.directionalIntensity}
        onDirectionalIntensityChange={scene.setDirectionalIntensity}
        materialRoughness={scene.materialRoughness}
        onMaterialRoughnessChange={scene.setMaterialRoughness}
        bakedAoIntensity={scene.bakedAoIntensity}
        onBakedAoIntensityChange={scene.setBakedAoIntensity}
        xrayOpacity={scene.xrayOpacity}
        onXrayOpacityChange={scene.setXrayOpacity}
        heatmapMinAngle={scene.heatmapMinAngle}
        onHeatmapMinAngleChange={scene.setHeatmapMinAngle}
        heatmapMaxAngle={scene.heatmapMaxAngle}
        onHeatmapMaxAngleChange={scene.setHeatmapMaxAngle}
        hoverTintStrength={scene.hoverTintStrength}
        onHoverTintStrengthChange={scene.setHoverTintStrength}
        selectedTintStrength={scene.selectedTintStrength}
        onSelectedTintStrengthChange={scene.setSelectedTintStrength}
        view3dSettings={scene.view3dSettings}
        onView3dSettingsChange={scene.setView3dSettings}
        slicingThumbnailRenderSettings={exportThumbnailRenderOptions}
        onSlicingThumbnailRenderSettingsChange={(next) => {
          setExportThumbnailRenderOptions((previous) => ({
            ...previous,
            ...next,
          }));
        }}
        mode={scene.mode}
        onModeChange={handleModeChange}
        hasModels={scene.models.length > 0}
        hasPrintingData={hasPrintingWorkspaceData}
        viewType={scene.shaderType}
        onViewTypeChange={setShaderType}
        overhangViewActive={scene.shaderType === 'overhang_heatmap'}
        onOverhangViewChange={toggleOverhangView}
        hideWorkflowControls={onboardingMounted && wizardActive}
        heatmapColors={scene.heatmapColors}
        onHeatmapColorChange={scene.onHeatmapColorChange}
        isSlicingBusy={isSlicingBusy}
        onLoadMeshChange={handleLoadMeshChangeWithZip}
        onImportSceneChange={handleImportSceneChangeWithZip}
        onNewScene={handleRequestNewScene}
        onSaveScene={() => { void handleTopBarSaveScene(); }}
        onSaveSceneAs={() => { handleTopBarSaveSceneAs(); }}
        onOpenScene={handleTopBarOpenScene}
        onCloseProgram={handleRequestProgramClose}
        showMonitorButton={showTopbarMonitorButton}
        monitorButtonActive={selectedPrinterHasActivePrint}
        monitorButtonPaused={selectedPrinterHasPausedAlert}
        monitorButtonOffline={isTopbarSelectedPrinterOffline}
        printerReachabilityByDeviceId={printerReachabilityByDeviceId}
        warnBeforeProfileSettingsOpen={Boolean(printingArtifact && !isActiveSliceStale)}
        onOpenMonitor={() => setPrintingMonitorModalOpen(true)}
      />

      <GlobalUpdateIndicator />

      <FloatingPanelStack
        leftInsetPx={scene.models.length > 0 && (scene.mode === 'prepare' || scene.mode === 'support') && toolLayout === 'vertical' ? TOOL_RAIL_WIDTH_PX : 0}
        rightInsetPx={scene.models.length > 0 && scene.mode !== 'printing' ? 48 : 0}
        railIsColumn={toolLayout === 'vertical'}
      >
        {scene.mode === 'prepare' ? (
          <>
            <PreparePanelStack
              scene={scene}
              transformMgr={transformMgr}
              arrange={arrange}
              organicCut={organicCut}
              outsidePlateModelIds={outsidePlateModelIds}
              modelsPanelVisible={modelsPanelShown}
              modelsPanelCollapsible={toolLayout === 'horizontal'}
              handleModelSelection={handleModelSelection}
              selectedBodyKeys={selectedBodyKeys}
              handleSelectBody={handleSelectBody}
              handleCloseBodyDrawer={handleCloseBodyDrawer}
              handleModelRangeSelection={handleModelRangeSelection}
              handleGroupSelection={handleGroupSelection}
              handleGroupSelectedModels={handleGroupSelectedModels}
              handleUngroupSelectedModels={handleUngroupSelectedModels}
              handleUngroupFolder={handleUngroupFolder}
              handleSplitImportGroup={handleSplitImportGroup}
              handleRenameFolder={handleRenameFolder}
              handleRenameModel={handleRenameModel}
              handleModelListContextMenu={handleModelListContextMenu}
              handleRepairModel={handleRepairModel}
              handleOpenModelSupportsInfo={handleOpenModelSupportsInfo}
              handleAddModels={() => { void handleOpenMeshDialog(); }}
              showEmptySceneDialog={showEmptySceneDialog}
              importOverlayState={importOverlayState}
              modelStatsBottomClearancePx={modelStatsBottomClearancePx}
              ensurePendingTransformHistoryForActiveModel={ensurePendingTransformHistoryForActiveModel}
              requestDestructiveTransformSupportDeletion={requestDestructiveTransformSupportDeletion}
              handleRotationComplete={handleRotationComplete}
              autoLift={selectionLifted}
              handleAutoLiftChange={handleAutoLiftChange}
              selectionPositionOrigin={selectionPositionOrigin}
              handlePositionSelectedModels={handlePositionSelectedModels}
              commitPendingSelectionPositionHistory={commitPendingSelectionPositionHistory}
              handleCenterSelectedModels={handleCenterSelectedModels}
              handleLiftSelectedModels={handleLiftSelectedModels}
              handleDropSelectedModels={handleDropSelectedModels}
              handleRotateSelectedModels={handleRotateSelectedModels}
              handleSelectionTransformCommit={handleSelectionTransformCommit}
              handleScaleSelectedModels={handleScaleSelectedModels}
              handleResetSelectedModels={handleResetSelectedModels}
              selectionRotationMode={selectionRotationMode}
              setSelectionRotationMode={setSelectionRotationMode}
              scheduleCommitPendingTransformHistory={scheduleCommitPendingTransformHistory}
              uniformScaling={uniformScaling}
              setUniformScaling={setUniformScaling}
              localTransformSpace={localTransformSpace}
              setLocalTransformSpace={setLocalTransformSpace}
              arrangeSpacingMm={arrangeSpacingMm}
              setArrangeSpacingMm={setArrangeSpacingMm}
              orientationPanel={autoRotationExperimentEnabled
                ? {
                  activeModelId: scene.activeModelId ?? undefined,
                  activeModelName: scene.activeModel?.name,
                  currentRotation: scene.activeModel?.transform.rotation,
                  onApplyRotation: handleApplyOrientation,
                  onBeforeOrientApply: requestOrientSupportDeletionWithContinuation,
                  onOrientationReport: showOrientationToast,
                }
                : null}
            />
          </>
        ) : scene.mode === 'analysis' ? (
          <>
            <AnalysisPanelStack
              scene={scene}
              slicing={slicing}
              islands={islands}
            />
          </>
        ) : scene.mode === 'export' ? (
          <>
            <ExportPanelStack
              scene={scene}
              slicing={slicing}
              supportsRef={supportsRef}
              captureExportThumbnailPng={captureSliceThumbnailPng}
              handleExportSuccess={handleExportSuccess}
              showOperationError={showOperationError}
              estimatedSlicerLayerCount={estimatedSlicerLayerCount}
              excludedSliceModelIds={excludedSliceModelIds}
              crossSectionLayerHeightMm={crossSectionLayerHeightMm}
              estimatedVolumeMlLabel={estimatedVolumeMlLabel}
              handleSliceRunStartedForPrinting={handleSliceRunStartedForPrinting}
              handleSlicingFinishedForPrinting={handleSlicingFinishedForPrinting}
              handleSliceArtifactReady={handleSliceArtifactReady}
              handleSlicePlateSliced={handleSlicePlateSliced}
              handleSlicingBenchmarkComplete={handleSlicingBenchmarkComplete}
              triggerSliceExportRef={triggerSliceExportRef}
              shouldAutoSliceOnExportEntry={shouldAutoSliceOnExportEntry}
              shouldReturnToPrintingAfterSliceRef={shouldReturnToPrintingAfterSliceRef}
              setIsSlicingBusy={setIsSlicingBusy}
              canSliceAndUpload={canSliceAndUpload}
              canSliceAndPrint={canSliceAndPrint}
              sliceIntentRef={sliceIntentRef}
              handleBeforeSliceStart={handleBeforeSliceStart}
              handlePreSliceSceneSave={handlePreSliceSceneSave}
              preSliceFileDestinationPathRef={preSliceFileDestinationPathRef}
              setIsExporting={setIsExporting}
            />
          </>

        ) : scene.mode === 'support' ? (
          <>
            {/* Every panel stays mounted and the ones the selected tool does not own
                are hidden with `display: none` — the window layout profiles resolve
                against the set of mounted panels, so unmounting one would move every
                panel anchored to it. */}
            <ModelsPanel
              key="support-models"
              scene={scene}
              outsidePlateModelIds={outsidePlateModelIds}
              handleModelSelection={handleModelSelection}
              selectedBodyKeys={selectedBodyKeys}
              handleSelectBody={handleSelectBody}
              handleCloseBodyDrawer={handleCloseBodyDrawer}
              handleModelRangeSelection={handleModelRangeSelection}
              handleGroupSelection={handleGroupSelection}
              handleGroupSelectedModels={handleGroupSelectedModels}
              handleUngroupSelectedModels={handleUngroupSelectedModels}
              handleUngroupFolder={handleUngroupFolder}
              handleSplitImportGroup={handleSplitImportGroup}
              handleRenameFolder={handleRenameFolder}
              handleRenameModel={handleRenameModel}
              handleModelListContextMenu={handleModelListContextMenu}
              handleRepairModel={handleRepairModel}
              handleOpenModelSupportsInfo={handleOpenModelSupportsInfo}
              handleAddModels={() => { void handleOpenMeshDialog(); }}
              dimmed={showEmptySceneDialog || importOverlayState.active}
              hidden={!modelsPanelShown}
              collapsible={toolLayout === 'horizontal'}
              bottomClearancePx={modelStatsBottomClearancePx}
            />
            <div
              key="support-studio"
              style={{ display: supportRailMode === 'studio' && transformMgr.transformMode !== 'hollowing' ? undefined : 'none' }}
            >
              {/* One card: Support Studio owns the header and the switch under
                  it, and the automatic half renders into it as a body. Both
                  halves stay mounted, so drafts, scroll position and a pending
                  run survive the flip. */}
              <SupportSidebar
                activeModelId={scene.activeModelId}
                studioMode={supportStudioMode}
                onStudioModeChange={updateSupportStudioMode}
                automaticBody={(
                  <AutoSupportPanel
                    bare
                    islands={islandsPoc}
                    hasGeometry={!!scene.geom}
                    activeModelId={scene.activeModelId ?? undefined}
                    autoLift={selectionLifted}
                    onAutoLiftChange={handleAutoLiftChange}
                    onBeforeRun={requestModifierDecisionBeforeSupports}
                    getCavityGeometry={getCavityGeometryForModel}
                  />
                )}
              />
            </div>
            {/* Printability is its own panel — its own dock entry, dragged and
                placed on its own — because it reports on whatever supports exist,
                whether a run placed them or the user did. */}
            <div
              key="support-stress"
              style={{ display: transformMgr.transformMode !== 'hollowing' ? undefined : 'none' }}
            >
              <SupportStressPanel
                activeModelId={scene.activeModelId ?? undefined}
                hasScanned={islandsPoc.hasScanned}
                poseKey={islandsPoc.poseKey}
                islands={islandsPoc.structuralIslands ?? islandsPoc.filteredIslands}
                poseDragMomentMm3={islandsPoc.dragTotalMm3}
                toppleCoverageNeeded={islandsPoc.toppleCoverage}
              />
            </div>
            <div
              key="support-islands"
              style={{ display: supportRailMode === 'islands' && transformMgr.transformMode !== 'hollowing' ? undefined : 'none' }}
            >
              <IslandsPanel
                islands={islandsPoc}
                hasGeometry={!!scene.geom}
                modelName={scene.activeModel?.name}
                bottomClearancePx={modelStatsBottomClearancePx}
              />
            </div>
            {scene.geom && transformMgr.transformMode === 'hollowing' && (
              <>
                <HollowingPanel
                  key="support-hollowing"
                  state={hollowing.hollowingState}
                  onStateChange={hollowing.handleHollowingStateChange}
                  onReset={hollowing.requestClearAppliedHollowing}
                  onResetSettings={hollowing.handleResetHollowingSettings}
                  onStartEdit={hollowing.handleStartHollowVoxelEditing}
                  onDoneEdit={hollowing.handleDoneHollowVoxelEditing}
                  onClearEdit={hollowing.handleClearHollowVoxelEditing}
                  onApply={() => { void hollowing.handleApplyHollowing(); }}
                  isApplying={hollowing.isApplyingHollowing}
                  isPreviewing={hollowing.isPreviewingHollowing}
                  isApplyingBlockers={hollowing.isApplyingBlockersHollowing || hollowing.isPreviewingHollowing}
                  canApply={!hollowing.isShellFaceSelectionPending && (hollowing.isHollowingDirty || !hollowing.isHollowingApplied)}
                  canEdit={!hollowing.isShellFaceSelectionPending && Boolean(scene.activeModel)}
                  isEditMode={hollowing.hollowingEditMode}
                  isHollowingApplied={hollowing.isHollowingApplied}
                  shellFaceSelectionPending={hollowing.isShellFaceSelectionPending}
                />
                <HolePunchPanel
                  key="support-hole-punch"
                  state={holePunch.holePunchState}
                  onStateChange={holePunch.handleHolePunchStateChange}
                  onReset={holePunch.requestResetHolePunch}
                  onApply={() => { void holePunch.handleApplyHolePunch(); }}
                  canUseAutoDepth={holePunch.canUseAutoHolePunchDepth}
                  isApplying={isApplyingHolePunch}
                  canApply={!hollowing.isShellFaceSelectionPending && (holePunch.isHolePunchDirty || holePunch.holePunchNeedsBake)}
                  canReset={!hollowing.isShellFaceSelectionPending && holePunch.canResetHolePunch}
                  disabled={hollowing.hollowingEditMode}
                  interiorView={interiorView}
                  interiorViewAvailable={hasCavityGeometry}
                />
              </>
            )}
          </>
        ) : scene.mode === 'printing' ? (
          <>
            <PrintingPanelStack
              printingArtifact={printingArtifact}
              printingOutputSizeLabel={printingOutputSizeLabel}
              activePrinterProfile={activePrinterProfile}
              printingResinName={printingResinName}
              estimatedPrintTimeLabel={estimatedPrintTimeLabel}
              estimatedVolumeMlLabel={estimatedVolumeMlLabel}
              canDownloadPrintArtifact={canDownloadPrintArtifact}
              fileExportable={canExportSliceFile}
              canSendToPrinter={canSendToPrinter}
              printingSendBusy={printingSendBusy}
              printingSendStatusText={printingSendStatusText}
              sendToPrinterButtonLabel={sendToPrinterButtonLabel}
              printableConnectedPrinterFleet={printableConnectedPrinterFleet}
              setPrintingTargetPickerMode={setPrintingTargetPickerMode}
              setPrintingTargetPickerOpen={setPrintingTargetPickerOpen}
              handleDownloadPrintArtifact={handleDownloadPrintArtifact}
              handleSendToPrinter={handleSendToPrinter}
              handleCancelSendToPrinter={handleCancelSendToPrinter}
              completedSliceIntent={completedSliceIntent}
              completedSaveDestinationPath={completedSaveDestinationPath}
            />
          </>
        ) : (
          <>
          </>
        )}

        <SharedPanelStack
          scene={scene}
          transformMgr={transformMgr}
          isTransformDebugOverlayOpen={isTransformDebugOverlayOpen}
          setIsTransformDebugOverlayOpen={setIsTransformDebugOverlayOpen}
          displayActiveModelId={displayActiveModelId}
          transformDebugStats={transformDebugStats}
          supportDebugStats={supportDebugStats}
          formatDebugVec3={formatDebugVec3}
          formatDebugVec3Like={formatDebugVec3Like}
          formatDebugNumber={formatDebugNumber}
          formatDebugTime={formatDebugTime}
          formatDebugLatencyMs={formatDebugLatencyMs}
          printingPreviewTotalLayers={printingPreviewTotalLayers}
          printingSelectedLayer={printingSelectedLayer}
          printingDisplayedLayer={printingDisplayedLayer}
          isPrintingLayerScrubbing={isPrintingLayerScrubbing}
          shouldShowScrubPreview={shouldShowScrubPreview}
          printingSendProgress={printingSendProgress}
          printingSendBusy={printingSendBusy}
          printingSendStageText={printingSendStageText}
          printingLayerPreviewUrlAt={layerPreviewUrlAt}
          printingLayerPreviewCount={layerPreviewCount}
          printingArtifact={printingArtifact}
          printingUploadDialogOpen={printingUploadDialogOpen}
          printingUploadDialogStage={printingUploadDialogStage}
          printingUploadDisplayProgress={printingUploadDisplayProgress}
          printingReadyPlateId={printingReadyPlateId}
          printingPrintNowBusy={printingPrintNowBusy}
          printingSendStatusText={printingSendStatusText}
          printingSlicingBenchmark={printingSlicingBenchmark}
        />
      </FloatingPanelStack>

      {scene.models.length > 0 && scene.mode !== 'printing' && (
        <div
          className="absolute right-0 z-10 pointer-events-auto"
          style={{ top: 'calc(var(--topbar-height) + 6px)', bottom: 6, width: 48 }}
        >
          <CrossSliderPanel
            layerIndex={slicing.layerIndex}
            maxLayers={slicing.numLayers}
            onLayerIndexChange={slicing.setLayerIndex}
            onScrubStart={() => {
              handleSceneLayerScrubStart();
              slicing.beginScrub();
            }}
            onScrubEnd={() => {
              handleSceneLayerScrubEnd();
              slicing.endScrub();
            }}
            currentHeightMm={slicing.currentHeightMm}
            maxHeightMm={slicing.heightMm}
            lowerLayerIndex={slicing.lowerLayerIndex}
            onLowerLayerIndexChange={slicing.setLowerLayerIndex}
            lowerCurrentHeightMm={slicing.lowerCurrentHeightMm}
            crossSectionEnabled={isCrossSectionEnabled}
            onToggleCrossSection={handleToggleCrossSection}
            layerHeightMm={slicing.layerHeightMm}
          />
        </div>
      )}

      <div className="absolute inset-0 z-0 flex">
        <div
          id="scene-root"
          className={`relative h-full ${scene.mode === 'printing' ? 'w-1/2 border-r' : 'w-full'}`}
          style={scene.mode === 'printing' ? { borderColor: 'var(--border-subtle)' } : undefined}
          onPointerDownCapture={handleEditorPointerDownCapture}
          onPointerMoveCapture={handleEditorPointerMoveCapture}
          onPointerUpCapture={handleEditorPointerUpCapture}
          onContextMenuCapture={handleEditorContextMenu}
          onDragEnter={handlePrepareDragEnter}
          onDragOver={handlePrepareDragOver}
          onDragLeave={handlePrepareDragLeave}
          onDrop={handlePrepareDrop}
        >
          {showEmptyStatePanel && (
            <EmptySceneState
              onLoadMeshClick={() => { void handleOpenMeshDialog(); }}
              onFileChange={handleLoadMeshChangeWithZip}
              onImportSceneClick={() => { void handleOpenSceneDialog(); }}
              onImportSceneChange={handleImportSceneChangeWithZip}
              onDropMeshFiles={handleDroppedPrepareFiles}
              recentOpenedFiles={scene.recentOpenedFiles}
              onReopenRecentFile={handleReopenRecentFile}
              onClearRecentFiles={scene.clearRecentOpenedFiles}
              isLoading={showEmptyStateLoading}
              loadingLabel={emptyStateLoadingLabel}
              loadingDetail={emptyStateLoadingDetail}
              showFirstTimeOnboarding={!hasActivePrinterProfile && !allowPrepareWithoutPrinter}
              onAddPrinter={handleAddPrinterFromOnboarding}
              onUseWithoutPrinter={handleUseWithoutPrinter}
            />
          )}

          {scene.mode === 'prepare' && isPrepareDragActive && (
            <div className="absolute inset-0 z-40 pointer-events-none flex items-center justify-center">
              <div
                className="absolute inset-0"
                style={{
                  background: isPrepareDragUnsupported
                    ? 'color-mix(in srgb, var(--danger), transparent 90%)'
                    : 'color-mix(in srgb, black, transparent 86%)',
                  backdropFilter: 'blur(1px)',
                }}
              />
              <div
                className="relative min-w-[380px] max-w-[min(92vw,640px)] rounded-xl border border-dashed px-8 py-6 text-center"
                style={{
                  borderColor: isPrepareDragUnsupported ? 'var(--danger)' : 'var(--accent)',
                  background: isPrepareDragUnsupported
                    ? 'color-mix(in srgb, var(--danger), var(--surface-0) 88%)'
                    : 'color-mix(in srgb, var(--accent), var(--surface-0) 90%)',
                }}
              >
                <div className="text-base font-semibold" style={{ color: 'var(--text-strong)' }}>
                  {isPrepareDragUnsupported ? _(msg`Unsupported file format`) : _(msg`Drop supported files to import`)}
                </div>
                <div className="mt-2 text-sm" style={{ color: 'var(--text-muted)' }}>
                  {isPrepareDragUnsupported
                    ? dropOverlayUnsupportedFormats(['STL', 'OBJ', '3MF', ...sceneFileExtensionLabelsValue].join(', '), _)
                    : dropOverlaySupportedFormats(['STL', 'OBJ', '3MF', ...sceneFileExtensionLabelsValue].join(', '), _)}
                </div>
              </div>
            </div>
          )}

          <SceneCanvas
            models={scene.models}
            activeModelId={sceneCanvasActiveModelId}
            visualActiveModelId={sceneCanvasVisualActiveModelId}
            selectedModelIds={sceneCanvasSelectedModelIds}
            meshColor={scene.meshColor}
            meshVisible={scene.meshVisible}
            shaderType={effectiveShaderType}
            matcapVariant={scene.matcapVariant}
            flatUseVertexColors={scene.flatUseVertexColors}
                xrayOpacity={scene.xrayOpacity}
            heatmapMinAngle={scene.heatmapMinAngle}
            heatmapMaxAngle={scene.heatmapMaxAngle}
            heatmapColors={scene.heatmapColors}
            interiorView={interiorView}
            plates={scene.plates}
            plateFrames={scene.plateFrames}
            resolveModelPlateId={resolveModelPlateId}
            activePlateId={scene.activePlateId}
            plateViewRunId={scene.plateViewRunId}
            onActivatePlate={scene.activatePlate}
            onAddPlate={() => { scene.addPlate(); }}
            onRenamePlate={scene.renamePlate}
            plateName={scene.plateName}
            onPlateNameChange={scene.setPlateName}
            // An empty scene has nothing on its beds, so the bed's name and its buttons would be
            // pointing at nothing.
            showPlateName={scene.models.length > 0}
            showPlateWidgets={scene.models.length > 0}
            allowMultiPlate={activePrinterAllowsMultiPlate}
            plateShape={activePrinterProfile?.plateShape === 'circle' ? 'circle' : 'rectangle'}
            onArrangePlate={() => {
              // The regular arrange, at the settings this button is for: 1mm apart with
              // Z-rotation allowed, and to this plate alone — it is the plate's own
              // button, so it does not go filling the others. Passed as a per-run
              // override, so the panel keeps whatever the user set there.
              void handleAutoArrangeModels('all', undefined, { spacingMm: 1, allowRotateOnZ: true, plateFillMode: 'plate' });
            }}
            duplicateGhostPlates={duplicateGhostPlateOffsets}
            plateOrdering={scene.plateOrdering}
            plateLocked={scene.plateLocked}
            onTogglePlateLock={() => scene.setPlateLocked(!scene.plateLocked)}
            plateClearTitle={plateCanBeRemoved({ plates: scene.plates, plateId: scene.activePlateId })
              ? _(msg({ message: 'Delete this plate', comment: 'Tooltip on the bin beside the build plate when the plate can go: it removes the bed and the models standing on it. Undo brings them back.' }))
              : _(msg({ message: 'Clear build plate', comment: 'Tooltip on the bin beside the build plate, which removes every model on it. Undo brings them back.' }))}
            onClearPlate={() => {
              const plateId = scene.activePlateId;
              const intent = plateCanBeRemoved({ plates: scene.plates, plateId }) ? 'delete' : 'clear';
              // An empty bed has nothing to lose: a delete takes it straight away, and
              // a clear has nothing to do. The confirmation is for the models either
              // one takes with it.
              if (modelsOnPlate({ models: scene.models, plateId, frames: scene.plateFrames }).length === 0) {
                if (intent === 'delete') scene.removePlate(plateId);
                return;
              }
              setPlateTrashIntent(intent);
            }}
            cavityGeometryByModelId={sceneCanvasCavityGeometryByModelId}
            disableRaycast={transformMgr.isTransforming}
            hideCrossSectionCap={false}
            onCameraChange={handleCameraChange}
            onCameraEnd={handleCameraEnd}
            islandMarkers={
              scene.mode === 'support'
                ? islandsPoc.islandMarkers
                : (islands.overlayEnabled ? islands.islandMarkers : [])
            }
            islandInstances={
              scene.mode === 'support'
                ? islandsPoc.islandInstances
                : (islands.overlayEnabled ? islands.islandInstances : null)
            }
            overhangIslands={
              scene.mode === 'support' ? islandsPoc.overhangIslands : []
            }
            slenderPaintTriangleIds={
              scene.mode === 'support' ? islandsPoc.slenderPaintTriangleIds : undefined
            }
            toppleCoverage={islandsPoc.toppleCoverage}
            dragTotalMm3={islandsPoc.dragTotalMm3}
            overlayBrushRadius={islands.overlayBrushRadius}
            overlayColor={islands.overlayColor}
            overlayOpacity={islands.overlayOpacity}
            overlaySelectedIslandId={
              scene.mode === 'support' ? islandsPoc.selectedMarkerId : islands.selectedIslandId
            }
            showOverhangs={islandsPoc.showOverhangs}
            ambientIntensity={scene.ambientIntensity}
            directionalIntensity={scene.directionalIntensity}
            materialRoughness={scene.materialRoughness}
            bakedAoIntensity={scene.bakedAoIntensity}
            scanResults={islands.scanData}
            layerHeightMm={slicing.layerHeightMm}
            scanBBox={islands.scanBBox}
            showIslandIdLabels={islands.showIslandIdLabels}
            voxelEnabled={islands.voxelEnabled}
            voxelColorScheme={islands.voxelColorScheme}
            voxelSelectedIslandId={islands.selectedIslandId}
            voxelShowMerged={islands.voxelShowMerged}
            voxelShowTerritory={islands.voxelShowTerritory}
            voxelOpacity={islands.voxelOpacity}
            transformMode={transformMgr.transformMode}
            transform={transformMgr.transform}
            uniformScaling={uniformScaling}
            localTransformSpace={localTransformSpace}
            selectionRotationMode={selectionRotationMode}
            liftDistance={transformMgr.liftDistance}
            isModelPlateLocked={isModelPlateLocked}
            onBlockedByPlateLock={notifyPlateLocked}
            onTransformStart={handleTransformStart}
            onGizmoTransformCommit={handleGizmoTransformCommit}
            onGizmoTransformGroupCommit={handleGizmoTransformGroupCommit}
            onTransformChange={handleTransformChange}
            onTransformEnd={handleTransformEnd}
            mode={scene.mode}
            onSupportClick={supports.onModelClick}
            onHolePunchClick={(scene.mode === 'prepare' || scene.mode === 'support') && transformMgr.transformMode === 'hollowing' && !hollowingEditMode ? handleHolePunchClick : undefined}
            onHolePunchHover={(scene.mode === 'prepare' || scene.mode === 'support') && transformMgr.transformMode === 'hollowing' && !hollowingEditMode ? handleHolePunchHover : undefined}
            onOrganicCutClick={organicCutToolActive ? organicCut.onSurfaceClick : undefined}
            organicCutDragging={organicCut.dragging}
            organicCutKeyGizmo={
              // Mounted only when it draws something: SceneCanvas keys local
              // clipping off this prop being present.
              organicCutToolActive && organicCut.tenonGizmoVisible ? (
                <OrganicCutTenonGizmoMount
                  session={organicCut}
                  models={scene.models}
                  activeModelId={displayActiveModelId}
                  activeTransform={transformMgr.transform}
                />
              ) : undefined
            }
            onSupportHover={supports.onModelHover}
            onActiveModelChange={handleSceneModelSelection}
            onMarqueeSelectionChange={handleSceneMarqueeSelection}
            placementPreviews={supports.placementPreviews}
            // One canvas, one tool: while Hollowing owns the canvas (it is a
            // Support tool now), support placement, its pathfinding preview and
            // the placement guide must be off, or they compete for the click.
            blockSupportPlacement={supports.isPlacementHardDisabled || transformMgr.transformMode === 'hollowing'}
            placementActive={supports.placementActive}
            branchTipPosition={supports.branchPlacement.tipPosition}
            branchHoverPosition={supports.branchPlacement.hoverPosition}
            leafTipPosition={supports.leafPlacement.tipPosition}
            leafHoverPosition={supports.leafPlacement.hoverPosition}
            gpuPickingTest={false}
            selectionHighlightMode={effectiveSelectionHighlightMode}
            higherContrastModelEdges={workspaceCameraSettings.higherContrastModelEdges}
            blockerEditMode={hollowingEditMode}
            selectionColor={themeMeshHighlightColors.selection}
            multiMaterialMode={activePrinterProfile?.materialMode === 'multiTank'}
            selectedBodies={liveSelectedBodies}
            hoverColor={themeMeshHighlightColors.hover}
            hoverTintStrength={effectiveHoverTintStrengthForScene}
            selectedTintStrength={effectiveSelectedTintStrengthForScene}
            supportsRef={supportsRef}
            supportDragGroupRef={supportDragGroupRef}
            printingPlateSupports={printingPlateSupports}
            holdSupportDragDelta={holdSupportDragDeltaUntilSupportSync}
            supportDragTransactionId={supportDragTransactionId}
            customPrepareLassoSelection={{
              enabled: Boolean(
                (scene.mode === 'prepare' || scene.mode === 'support')
                && transformMgr.transformMode === 'hollowing'
                && hollowingEditMode
                && hollowPreview
                && hollowPreview.removedVoxelIndices.length > 0,
              ),
              resolveSelection: resolveBlockedHollowVoxelMarqueeSelection,
              onSelectionChange: handleBlockedHollowVoxelMarqueeSelection,
            }}
            renderSceneOverlays={({ raycastActiveModelFromRay, isDragging }) => {
              // Update raycast ref for island co-visibility checks
              modelRaycastRef.current = (start, end) => {
                const dir = new THREE.Vector3().subVectors(end, start).normalize();
                const ray = new THREE.Ray(start, dir);
                const hit = raycastActiveModelFromRay(ray);
                if (hit && hit.distance < start.distanceTo(end) - 0.5) {
                  return false; // occluded
                }
                return true; // clear
              };

              return (
              <SceneOverlays
                raycastActiveModelFromRay={raycastActiveModelFromRay}
                modelDragging={isDragging}
                scene={scene}
                transformMgr={transformMgr}
                ghostData={ghostData}
                LysGhostOverlay={LysGhostOverlay}
                hollowPreview={hollowPreview}
                hollowingEditMode={hollowingEditMode}
                hollowingDraftEnabled={hollowingDraftEnabled}
                isHollowingApplied={isHollowingApplied}
                isHollowingDirty={isHollowingDirty}
                isShellFaceSelectionPending={isShellFaceSelectionPending}
                hollowingState={hollowingState}
                blockedPreviewVoxelInstanceIdSet={blockedPreviewVoxelInstanceIdSet}
                toggleBlockedHollowVoxelIndex={toggleBlockedHollowVoxelIndex}
                interiorView={interiorView}
                holePunchPlacements={holePunchPlacements}
                appliedHolePunchPlacementIds={appliedHolePunchPlacementIds}
                selectedHolePunchPlacementIds={selectedHolePunchPlacementIds}
                selectedHolePunchPlacementIdSet={selectedHolePunchPlacementIdSet}
                hoveredHolePunchPlacementId={hoveredHolePunchPlacementId}
                holePunchHoverPlacement={holePunchHoverPlacement}
                holePunchState={holePunchState}
                setHoveredHolePunchPlacementId={setHoveredHolePunchPlacementId}
                setHolePunchHoverPlacement={setHolePunchHoverPlacement}
                handleHolePunchPlacementDragStart={handleHolePunchPlacementDragStart}
                handleHolePunchPlacementDragMove={handleHolePunchPlacementDragMove}
                handleHolePunchPlacementDragEnd={handleHolePunchPlacementDragEnd}
                handleHolePunchGizmoMoveStart={handleHolePunchGizmoMoveStart}
                handleHolePunchGizmoMove={handleHolePunchGizmoMove}
                handleHolePunchGizmoMoveEnd={handleHolePunchGizmoMoveEnd}
                handleHolePunchGizmoRotateStart={handleHolePunchGizmoRotateStart}
                handleHolePunchGizmoRotate={handleHolePunchGizmoRotate}
                handleHolePunchGizmoRotateEnd={handleHolePunchGizmoRotateEnd}
              />
              );
            }}
            duplicatePreviewModel={
              isDuplicating
                ? duplicateApplySourceModel
                : (transformMgr.transformMode === 'duplicate' ? scene.activeModel : null)
            }
            duplicatePreviewTransforms={duplicatePreviewTransforms}
            duplicateActivePreviewTransform={
              isDuplicating
                ? duplicateApplySourceTransform
                : duplicateSourcePreviewTransform
            }
            supportRenderRefreshNonce={supportRenderRefreshNonce}
            gizmoResetNonce={gizmoResetNonce}
            historyTransformResyncToken={historyTransformResyncTick}
            arrangeArrayPreviewItems={arrangeArrayPreviewItems}
            hideDuplicateSourceDuringApply={isDuplicating}
            view3dSettings={scene.view3dSettings}
            onRegisterExportThumbnailCapture={handleRegisterExportThumbnailCapture}
            exportThumbnailRenderOptions={exportThumbnailRenderOptions}
            deferCameraIntro={holdEmptyStateSceneImportUi}
            freezeViewportActive={isSlicingBusy && scene.mode === 'export'}
            indicatorPlaneZ={scene.mode === 'printing' ? printingCurrentHeightMm : null}
            indicatorPlaneColor={themeMeshHighlightColors.selection || '#ec2a77'}
            onNewDeviceDetected={handleNewDeviceDetected}
          >
            {scene.mode === 'prepare' && transformMgr.transformMode === 'smoothing' && (
              <MeshSmoothingBrushCursor />
            )}
            {(scene.mode === 'prepare' || scene.mode === 'support') && transformMgr.transformMode === 'supportBlockers' && (
              <SupportBlockerCursor />
            )}
            {scene.mode === 'prepare' && transformMgr.transformMode === 'placeOnFace' && (
              <PlaceOnFaceTool
                models={scene.models}
                activeModelId={displayActiveModelId}
                activeTransform={transformMgr.transform}
                onAnimationStart={handlePlaceOnFaceAnimationStart}
                onAnimatedTransformChange={handleTransformChange}
                resolveAnimatedTransform={transformMgr.resolveLiveTransform}
                onFaceSelect={handlePlaceOnFace}
                onBeforeFaceApply={handlePlaceOnFaceBeforeApply}
              />
            )}
            {organicCutToolActive && (
              <OrganicCutToolMount
                session={organicCut}
                models={scene.models}
                activeModelId={displayActiveModelId}
                activeTransform={transformMgr.transform}
              />
            )}
            {scene.mode === 'prepare' && transformMgr.transformMode === 'mirror' && (
              <MirrorTool
                activeModelId={displayActiveModelId}
                onMirror={mirror.handleMirror}
              />
            )}
          </SceneCanvas>

          {/* Snap readout + rotation hint stay scene-anchored; the Transform
              Toolbar itself renders at the shell level so it can float above
              the topbar's frosted-glass blur. */}
          {scene.models.length > 0 && scene.mode === 'prepare' && (
            <>
              <SnapAngleReadout />
              <RotationHintTooltip />
            </>
          )}

          {scene.models.length > 0 && (
            <div
              ref={modelStatsCardContainerRef}
              className="absolute bottom-1 left-1 z-30 pointer-events-auto"
            >
              <ModelStatsCard
                model={scene.models.find((m) => m.id === displayActiveModelId) || null}
                models={scene.models}
                selectedModelIds={scene.selectedModelIds}
                inBoundsModelIds={inBoundsModelIds}
                numLayers={estimatedSlicerLayerCount}
                estimatedLayerCountLabelOverride={String(estimatedSlicerLayerCount)}
                heightMm={slicing.heightMm}
                estimatedPrintTimeLabelOverride={modelStatsEstimatedPrintTimeLabel}
                estimatedResinLabelOverride={estimatedVolumeMlLabel}
                estimatedResinTotalLabel={estimatedResinTotalLabel}
              />
            </div>
          )}

          {showSceneImportOverlay && (
            <BlockingOverlay
              title={importOverlayState.label}
              details={importOverlayState.detail ? [importOverlayState.detail] : undefined}
              progress={null}
              zIndexClassName="z-50"
              widthClassName="w-[min(460px,90vw)]"
              backdropClassName="bg-black/35 backdrop-blur-[1px]"
            />
          )}

        </div>

        {scene.mode === 'printing' && (
          <PrintingPreviewPane
            printingPreviewTotalLayers={printingPreviewTotalLayers}
            printingSelectedLayer={printingSelectedLayer}
            handlePrintingLayerChange={handlePrintingLayerChange}
            handlePrintingLayerScrubStart={handlePrintingLayerScrubStart}
            handlePrintingLayerScrubEnd={handlePrintingLayerScrubEnd}
            printingCurrentHeightMm={printingCurrentHeightMm}
            slicingHeightMm={slicing.heightMm}
            printingPreviewViewportRef={printingPreviewViewportRef}
            printingPreviewCursor={printingPreviewCursor}
            handlePrintingPreviewWheel={handlePrintingPreviewWheel}
            handlePrintingPreviewPointerDown={handlePrintingPreviewPointerDown}
            handlePrintingPreviewPointerMove={handlePrintingPreviewPointerMove}
            handlePrintingPreviewPointerEnd={handlePrintingPreviewPointerEnd}
            printingPreviewTargetResolution={printingPreviewTargetResolution}
            activePrinterProfile={activePrinterProfile}
            printingPreviewVisualTransform={printingPreviewVisualTransform}
            models={printingScrubScope.models}
            supportGroupRef={printingScrubSupportGroupRef}
            supportVersion={printingScrubSupportVersion}
            printingPreviewScrubUpscaleTransform={printingPreviewScrubUpscaleTransform}
            printingPreviewPngUrlForDisplay={printingPreviewPngUrlForDisplay}
            isPrintingPngLoaded={isPrintingPngLoaded}
            selectedPrintingLayerPreviewUrl={selectedPrintingLayerPreviewUrl}
            usePrintingSettledHiResCanvas={usePrintingSettledHiResCanvas}
            printingPreviewCanvasRef={printingPreviewCanvasRef}
            isPrintingSettledCanvasReady={isPrintingSettledCanvasReady}
          />
        )}
      </div>

      {scene.models.length > 0 && (scene.mode === 'prepare' || scene.mode === 'support') && (
        <ToolRail
          entries={scene.mode === 'support'
            ? buildSupportToolRailEntries({
              mode: supportRailMode,
              onModeChange: (nextMode) => {
                setSupportRailMode(nextMode);
                // Picking a panel tool leaves the Hollowing transform mode, so its
                // panel gives way to the selected one.
                if (transformMgr.transformMode === 'hollowing') {
                  setTransformModeWithMirrorFinalize('select');
                }
              },
              ...modelsRailToggle,
              hollowingActive: transformMgr.transformMode === 'hollowing',
              onSelectHollowing: () => setTransformModeWithMirrorFinalize('hollowing'),
              viewMode: supportDisplaySettings.navigationDiscsOnly ? 'lines' : 'full',
              onViewModeChange: (nextViewMode) => updateNavigationDiscsOnly(nextViewMode === 'lines'),
              interiorView,
              // The same gate the X hotkey uses, so the tile and the key agree
              // on when there is something to look inside.
              interiorViewAvailable: hasCavityGeometry,
              onToggleInteriorView: () => setInteriorView((prev) => !prev),
            })
            : buildPrepareToolRailEntries({
              mode: transformMgr.transformMode,
              onModeChange: setTransformModeWithMirrorFinalize,
              onModeHover: handleToolRailHover,
              ...modelsRailToggle,
            })}
          layout={toolLayout}
          onLayoutChange={setToolLayout}
        />
      )}

      <EditorContextMenu
        position={editorContextMenuPos}
        onAction={handleEditorMenuAction}
        onClose={closeEditorContextMenu}
        title={editorContextMenuTitle}
        items={editorContextMenuItems}
        disabledActions={editorContextMenuDisabledActions}
      />

      {/* The cut's own right-click menu and its waypoint hover hint. */}
      <OrganicCutOverlay session={organicCut} toolActive={organicCutToolActive} />

      <RenderProfilerOverlay />

      <DiagnosticsModals
        clearHistory={clearHistory}
        clearHistoryDebugEvents={clearHistoryDebugEvents}
        handleHistoryCancelPreview={handleHistoryCancelPreview}
        handleHistoryJumpToEvent={handleHistoryJumpToEvent}
        historyDebugEvents={historyDebugEvents}
        historyPreviewTargetEventId={historyPreviewTargetEventId}
        historyStackCounts={historyStackCounts}
        historyStackBytes={historyStackBytes}
        sceneSnapshotBytes={sceneSnapshotBytes}
        isDiagnosticsOpen={isDiagnosticsOpen}
        isHistoryDebugOpen={isHistoryDebugOpen}
        isHistoryPreviewActive={isHistoryPreviewActive}
        isSliceMetricsDebugOpen={isSliceMetricsDebugOpen}
        printingArtifact={printingArtifact}
        printingOutputSizeLabel={printingOutputSizeLabel}
        printingSlicingBenchmark={printingSlicingBenchmark}
        scene={scene}
        selectedPolygons={selectedPolygons}
        setIsDiagnosticsOpen={setIsDiagnosticsOpen}
        setIsHistoryDebugOpen={setIsHistoryDebugOpen}
        setIsSliceMetricsDebugOpen={setIsSliceMetricsDebugOpen}
        totalPolygons={totalPolygons}
      />

      <PrintingModals
        DEFAULT_RELAY_AUTORETRY_DELAY_MS={DEFAULT_RELAY_AUTORETRY_DELAY_MS}
        DEFAULT_RELAY_AUTORETRY_LIMIT={DEFAULT_RELAY_AUTORETRY_LIMIT}
        activeNetworkUiAdapter={activeNetworkUiAdapter}
        activePrinterProfile={activePrinterProfile}
        canPrintNow={canPrintNow}
        canSendToPrinter={canSendToPrinter}
        cancelPrintingMonitorWebcamReadinessCheck={cancelPrintingMonitorWebcamReadinessCheck}
        dashboardMonitorDevices={dashboardMonitorDevices}
        executeDeleteMonitorRecentPlate={executeDeleteMonitorRecentPlate}
        executePrintingMonitorControlAction={executePrintingMonitorControlAction}
        executePrintingMonitorFeatureToggle={executePrintingMonitorFeatureToggle}
        executePrintingMonitorSdcpDebugCommand={executePrintingMonitorSdcpDebugCommand}
        executeStartMonitorRecentPlate={executeStartMonitorRecentPlate}
        fileExportable={canExportSliceFile}
        handleCopyPrintingMonitorDebugBundle={handleCopyPrintingMonitorDebugBundle}
        handleDeleteMonitorRecentPlate={handleDeleteMonitorRecentPlate}
        handlePrintNow={handlePrintNow}
        handlePrintingMonitorControlAction={handlePrintingMonitorControlAction}
        handlePrintingMonitorStoragePathChange={handlePrintingMonitorStoragePathChange}
        handleResetPrintingMonitorWebcamStreamSlot={handleResetPrintingMonitorWebcamStreamSlot}
        handleSavePrintingMonitorWebcamSnapshot={handleSavePrintingMonitorWebcamSnapshot}
        handleSendToPrinter={handleSendToPrinter}
        handleStartMonitorRecentPlate={handleStartMonitorRecentPlate}
        hasPrintingMonitorFleet={hasPrintingMonitorFleet}
        isPreSliceTargetPicker={isPreSliceTargetPicker}
        isPrintingMonitorDebugOpen={isPrintingMonitorDebugOpen}
        isPrintingMonitorPolling={isPrintingMonitorPolling}
        isPrintingMonitorPrinterMenuOpen={isPrintingMonitorPrinterMenuOpen}
        isPrintingMonitorRecentPlatesLoading={isPrintingMonitorRecentPlatesLoading}
        isPrintingMonitorRtspDebugOpen={isPrintingMonitorRtspDebugOpen}
        isPrintingMonitorSelectedPrinterOffline={isPrintingMonitorSelectedPrinterOffline}
        isPrintingMonitorStatusRequestInFlight={isPrintingMonitorStatusRequestInFlight}
        isPrintingMonitorThumbnailLoaded={isPrintingMonitorThumbnailLoaded}
        isPrintingMonitorWebcamLoaded={isPrintingMonitorWebcamLoaded}
        isPrintingMonitorWebcamResetBusy={isPrintingMonitorWebcamResetBusy}
        isPrintingMonitorWebcamSnapshotSaving={isPrintingMonitorWebcamSnapshotSaving}
        isPrintingMonitorWithinSlowResponseGrace={isPrintingMonitorWithinSlowResponseGrace}
        isPrintingTargetMaterialsLoading={isPrintingTargetMaterialsLoading}
        modeBeforePrintingRef={modeBeforePrintingRef}
        monitorSelectableDevices={monitorSelectableDevices}
        monitorWebcamDisplayAspectRatio={monitorWebcamDisplayAspectRatio}
        monitorWebcamTransform={monitorWebcamTransform}
        monitoringDevice={monitoringDevice}
        openPrintingMonitorForTargetDevice={openPrintingMonitorForTargetDevice}
        performSendToPrinter={performSendToPrinter}
        preSlicePrintConfirmOpen={preSlicePrintConfirmOpen}
        preSlicePrintConfirmResolverRef={preSlicePrintConfirmResolverRef}
        preSliceTargetPickerResolverRef={preSliceTargetPickerResolverRef}
        printableConnectedPrinterFleet={printableConnectedPrinterFleet}
        printerReachabilityByDeviceId={printerReachabilityByDeviceId}
        printingArtifact={printingArtifact}
        printingDialogIsIndeterminate={printingDialogIsIndeterminate}
        printingDialogProgressPercent={printingDialogProgressPercent}
        printingDialogStageLabel={printingDialogStageLabel}
        printingMonitorActionBusy={printingMonitorActionBusy}
        printingMonitorActionStatus={printingMonitorActionStatus}
        printingMonitorAnyActionBusy={printingMonitorAnyActionBusy}
        printingMonitorCanExpandWebcam={printingMonitorCanExpandWebcam}
        printingMonitorCancelButtonAnimating={printingMonitorCancelButtonAnimating}
        printingMonitorCancelButtonDisabled={printingMonitorCancelButtonDisabled}
        printingMonitorControlPendingAction={printingMonitorControlPendingAction}
        printingMonitorDashboardSnapshots={printingMonitorDashboardSnapshots}
        printingMonitorDebugBundle={printingMonitorDebugBundle}
        printingMonitorDebugCopyState={printingMonitorDebugCopyState}
        printingMonitorDebugPanels={printingMonitorDebugPanels}
        printingMonitorDetailWebcamExpanded={printingMonitorDetailWebcamExpanded}
        printingMonitorDisplayCurrentLayer={printingMonitorDisplayCurrentLayer}
        printingMonitorDisplayMaterialProfile={printingMonitorDisplayMaterialProfile}
        printingMonitorDisplayProgressPct={printingMonitorDisplayProgressPct}
        printingMonitorDisplayTotalLayers={printingMonitorDisplayTotalLayers}
        printingMonitorEmergencyStopDisabled={printingMonitorEmergencyStopDisabled}
        printingMonitorHasActivePrint={printingMonitorHasActivePrint}
        printingMonitorHasCamera={printingMonitorHasCamera}
        printingMonitorHeaderBottomLabel={printingMonitorHeaderBottomLabel}
        printingMonitorHeaderTitle={printingMonitorHeaderTitle}
        printingMonitorHeaderTopLabel={printingMonitorHeaderTopLabel}
        printingMonitorHeaderUsesFleetLabelOrder={printingMonitorHeaderUsesFleetLabelOrder}
        printingMonitorInlineWebcamUrl={printingMonitorInlineWebcamUrl}
        printingMonitorIsPauseTransition={printingMonitorIsPauseTransition}
        printingMonitorLastFeatureToggleResponse={printingMonitorLastFeatureToggleResponse}
        printingMonitorLeftColumnRef={printingMonitorLeftColumnRef}
        printingMonitorModalOpen={printingMonitorModalOpen}
        printingMonitorModalWidthClass={printingMonitorModalWidthClass}
        printingMonitorPauseButtonAnimating={printingMonitorPauseButtonAnimating}
        printingMonitorPauseButtonDisabled={printingMonitorPauseButtonDisabled}
        printingMonitorPendingConfirmation={printingMonitorPendingConfirmation}
        printingMonitorPlatesStoragePath={printingMonitorPlatesStoragePath}
        printingMonitorPrinterMenuRef={printingMonitorPrinterMenuRef}
        printingMonitorPrinterThumbnailSrc={printingMonitorPrinterThumbnailSrc}
        printingMonitorRecentPlates={printingMonitorRecentPlates}
        printingMonitorRecentPlatesError={printingMonitorRecentPlatesError}
        printingMonitorRelayAutoRetryCountRef={printingMonitorRelayAutoRetryCountRef}
        printingMonitorRelayAutoRetryTimeoutRef={printingMonitorRelayAutoRetryTimeoutRef}
        printingMonitorRelayBaseWsUrl={printingMonitorRelayBaseWsUrl}
        printingMonitorRelayDebugTransport={printingMonitorRelayDebugTransport}
        printingMonitorRelayReclaimDebug={printingMonitorRelayReclaimDebug}
        printingMonitorRtspDebugSummary={printingMonitorRtspDebugSummary}
        printingMonitorRtspSourceUrl={printingMonitorRtspSourceUrl}
        printingMonitorSlowResponseGraceRemainingSec={printingMonitorSlowResponseGraceRemainingSec}
        printingMonitorSnapshot={printingMonitorSnapshot}
        printingMonitorThumbnailDisplayUrl={printingMonitorThumbnailDisplayUrl}
        printingMonitorThumbnailUrl={printingMonitorThumbnailUrl}
        printingMonitorUsesTwoColumnDetailLayout={printingMonitorUsesTwoColumnDetailLayout}
        printingMonitorViewMode={printingMonitorViewMode}
        printingMonitorWebcamCanResetStreamSlot={printingMonitorWebcamCanResetStreamSlot}
        printingMonitorWebcamDisplayPresentation={printingMonitorWebcamDisplayPresentation}
        printingMonitorWebcamLoadError={printingMonitorWebcamLoadError}
        printingMonitorWebcamSectionRef={printingMonitorWebcamSectionRef}
        printingMonitorWebcamStatusPresentation={printingMonitorWebcamStatusPresentation}
        printingMonitorWebcamUrl={printingMonitorWebcamUrl}
        printingMonitorWebcamUsesRelayWs={printingMonitorWebcamUsesRelayWs}
        printingMonitorWebcamViewportRef={printingMonitorWebcamViewportRef}
        printingMonitoringAdapter={printingMonitoringAdapter}
        printingPrintNowBusy={printingPrintNowBusy}
        printingProcessingElapsedLabel={printingProcessingElapsedLabel}
        printingReadyPlateId={printingReadyPlateId}
        printingSendBusy={printingSendBusy}
        printingSendStatusText={printingSendStatusText}
        printingTargetDevice={printingTargetDevice}
        printingTargetDeviceId={printingTargetDeviceId}
        printingTargetMaterialError={printingTargetMaterialError}
        printingTargetMaterialGroups={printingTargetMaterialGroups}
        printingTargetMaterialId={printingTargetMaterialId}
        printingTargetMaterialOptions={printingTargetMaterialOptions}
        printingTargetPickerOpen={printingTargetPickerOpen}
        printingUploadDialogOpen={printingUploadDialogOpen}
        printingUploadDialogStage={printingUploadDialogStage}
        printingUploadTelemetry={printingUploadTelemetry}
        refreshPrintingMonitorRecentPlates={refreshPrintingMonitorRecentPlates}
        requiresRemoteMaterialSelectionForUpload={requiresRemoteMaterialSelectionForUpload}
        scene={scene}
        schedulePrintingMonitorMjpegReadinessCheck={schedulePrintingMonitorMjpegReadinessCheck}
        setIsPrintingMonitorDebugOpen={setIsPrintingMonitorDebugOpen}
        setIsPrintingMonitorPrinterMenuOpen={setIsPrintingMonitorPrinterMenuOpen}
        setIsPrintingMonitorPrinterThumbnailFailed={setIsPrintingMonitorPrinterThumbnailFailed}
        setIsPrintingMonitorRtspDebugOpen={setIsPrintingMonitorRtspDebugOpen}
        setIsPrintingMonitorWebcamLoaded={setIsPrintingMonitorWebcamLoaded}
        setPreSlicePrintConfirmOpen={setPreSlicePrintConfirmOpen}
        setPrintingMonitorDeviceId={setPrintingMonitorDeviceId}
        setPrintingMonitorModalOpen={setPrintingMonitorModalOpen}
        setPrintingMonitorPendingConfirmation={setPrintingMonitorPendingConfirmation}
        setPrintingMonitorViewMode={setPrintingMonitorViewMode}
        setPrintingMonitorWebcamAspectRatio={setPrintingMonitorWebcamAspectRatio}
        setPrintingMonitorWebcamExpanded={setPrintingMonitorWebcamExpanded}
        setPrintingMonitorWebcamLoadError={setPrintingMonitorWebcamLoadError}
        setPrintingTargetDeviceId={setPrintingTargetDeviceId}
        setPrintingTargetMaterialId={setPrintingTargetMaterialId}
        setPrintingTargetPickerMode={setPrintingTargetPickerMode}
        setPrintingTargetPickerOpen={setPrintingTargetPickerOpen}
        setPrintingUploadDialogOpen={setPrintingUploadDialogOpen}
        setShouldAutoSliceOnExportEntry={setShouldAutoSliceOnExportEntry}
        setShowPrintingResliceModal={setShowPrintingResliceModal}
        setShowSliceCompletedModal={setShowSliceCompletedModal}
        shouldReturnToPrintingAfterSliceRef={shouldReturnToPrintingAfterSliceRef}
        shouldShowPrintingMonitorSlowResponseCard={shouldShowPrintingMonitorSlowResponseCard}
        showPrintingResliceModal={showPrintingResliceModal}
        showSliceCompletedModal={showSliceCompletedModal}
        sliceCompletedModalData={sliceCompletedModalData}
        slicedLayerHeightMm={slicedLayerHeightMm}
        triggerPrintingMonitorWebcamRetry={triggerPrintingMonitorWebcamRetry}
        uvToolsLaunchingPath={uvToolsLaunchingPath}
      />

      <SceneFileModals
        arrangeOverlayContent={arrangeOverlayContent}
        arrangeOverlayElapsedLabel={arrangeOverlayElapsedLabel}
        arrangeOverlayModelCount={arrangeOverlayModelCount}
        autosaveRecovery={autosaveRecovery}
        closeUnsavedChangesBusy={closeUnsavedChangesBusy}
        newSceneBusy={newSceneBusy}
        handleAutosaveDiscard={handleAutosaveDiscard}
        handleAutosaveRestore={handleAutosaveRestore}
        handleCancelPluginImportWarning={handleCancelPluginImportWarning}
        handleContinuePluginImportWarning={handleContinuePluginImportWarning}
        handleDiscardAndCloseProgram={handleDiscardAndCloseProgram}
        handleDiscardAndNewScene={handleDiscardAndNewScene}
        handleSaveAndCloseProgram={handleSaveAndCloseProgram}
        handleSaveAndNewScene={handleSaveAndNewScene}
        hasUnsavedSceneChanges={hasUnsavedSceneChanges}
        pluginImportWarningSkipFuture={pluginImportWarningSkipFuture}
        pluginImportWarningTitle={activePluginImportWarning?.title ?? null}
        pluginImportWarningBody={activePluginImportWarning?.body ?? null}
        resolveSceneSaveChoice={resolveSceneSaveChoice}
        scene={scene}
        sceneSaveChoiceFileName={sceneSaveChoiceFileName}
        sceneSaveChoicePath={sceneSaveChoicePath}
        setPluginImportWarningSkipFuture={setPluginImportWarningSkipFuture}
        setShowCloseUnsavedChangesModal={setShowCloseUnsavedChangesModal}
        setShowNewSceneUnsavedChangesModal={setShowNewSceneUnsavedChangesModal}
        setSupportsInfoModelId={setSupportsInfoModelId}
        setZipPickerState={setZipPickerState}
        showArrangeBlockingOverlay={showArrangeBlockingOverlay}
        showCloseUnsavedChangesModal={showCloseUnsavedChangesModal}
        showNewSceneUnsavedChangesModal={showNewSceneUnsavedChangesModal}
        showPluginImportWarningModal={showPluginImportWarningModal}
        showSceneSaveChoiceModal={showSceneSaveChoiceModal}
        supportsInfoModelId={supportsInfoModelId}
        sceneSaveError={sceneSaveError}
        dismissSceneSaveError={dismissSceneSaveError}
        zipPickerResolveRef={zipPickerResolveRef}
        zipPickerState={zipPickerState}
      />

      <SceneMaterialReassignModal
        open={Boolean(materialReassignPrompt)}
        previousPrinterName={materialReassignPrompt?.previousName ?? ''}
        newPrinterName={materialReassignPrompt?.newName ?? ''}
        mode={materialReassignPrompt?.mode ?? 'reassign'}
        canReassign={(materialReassignPrompt?.options.length ?? 0) > 0}
        rows={materialReassignPrompt?.rows ?? []}
        options={materialReassignPrompt?.options ?? []}
        tankRows={materialReassignPrompt?.tankRows ?? []}
        canAssignTanks={materialReassignPrompt?.canAssignTanks ?? false}
        onApply={applyMaterialReassignment}
        onUnassign={unassignSceneMaterialsForPrinter}
        onAssignTanks={assignSceneMaterialsToMatchingTanks}
        onKeepPrevious={keepPreviousPrinterForMaterials}
      />

      <ModifierModals
        handleCancelDestructiveTransform={handleCancelDestructiveTransform}
        handleConfirmBlockerReset={handleConfirmBlockerReset}
        handleConfirmDestructiveTransform={handleConfirmDestructiveTransform}
        handleConfirmModifierReset={handleConfirmModifierReset}
        modifierApplyOverlayContent={modifierApplyOverlayContent}
        modifierApplyOverlayElapsedLabel={modifierApplyOverlayElapsedLabel}
        modifierApplyProcessingLabel={modifierApplyProcessingLabel}
        pendingBlockerResetState={pendingBlockerResetState}
        pendingDestructiveTransform={pendingDestructiveTransform}
        pendingModifierResetAction={pendingModifierResetAction}
        setPendingBlockerResetState={setPendingBlockerResetState}
        setPendingModifierResetAction={setPendingModifierResetAction}
        showModifierApplyBlockingOverlay={showModifierApplyBlockingOverlay}
        showUnappliedHolePunchModal={showUnappliedHolePunchModal}
        unappliedModifierPrompt={unappliedModifierPrompt}
        unappliedHolePunchResolveRef={unappliedHolePunchResolveRef}
      />

      <ManifoldWarningModal
        isOpen={showManifoldWarning}
        onDismiss={() => setShowManifoldWarning(false)}
        onRepairNow={() => {
          setShowManifoldWarning(false);
          if (!manifoldWarningModelId) return;
          // Straight into the repair: the Repair Mesh dialog opens already running.
          setAutoStartRepair(true);
          setManualRepairModelIds([manifoldWarningModelId]);
        }}
      />

      <GpuPerformanceWarningModal />

      <TetrahedralRemeshConfirmModal
        isOpen={tetSurfaceConfirmModelId !== null}
        onCancel={() => setTetSurfaceConfirmModelId(null)}
        onConfirm={() => {
          const targetId = tetSurfaceConfirmModelId;
          setTetSurfaceConfirmModelId(null);
          if (targetId) {
            setTetSurfaceCancelling(false);
            setTetSurfaceToken(null);
            setTetSurfaceProgress({ startedAt: performance.now(), phase: null, phases: [] });
            void scene.tetSurfaceModelInPlace(targetId, TET_SURFACE_DEFAULT_OPTIONS, {
              onToken: setTetSurfaceToken,
              onProgress: (progress) => setTetSurfaceProgress((previous) => (
                previous
                  ? { ...previous, phase: progress, phases: [...previous.phases, progress] }
                  : previous
              )),
            }).finally(() => {
              setTetSurfaceProgress(null);
              setTetSurfaceToken(null);
              setTetSurfaceCancelling(false);
            });
          }
        }}
      />

      {tetSurfaceProgress && (
        <SurfacingProgressModal
          state={tetSurfaceProgress}
          cancelling={tetSurfaceCancelling}
          presentation={{
            title: _(msg`Remesh`),
            subtitle: _(msg`Rebuilding the surface.`),
            ariaLabel: _(msg`Remesh`),
            progressAriaLabel: _(msg`Remesh progress`),
            icon: Pyramid,
            accent: '#d97706',
            phaseLabel: (name) => translateTetSurfacePhase(name, _),
            progressFraction: tetSurfaceProgressFraction,
            notices: [
              {
                tone: 'info',
                body: (
                  <Trans>The rebuilt surface will replace this model in your current scene. Large models take longer, and some models cannot be rebuilt at all and are left untouched. You can undo this afterwards.</Trans>
                ),
              },
            ],
          }}
          onStop={() => {
            if (tetSurfaceCancelling || !tetSurfaceToken) return;
            // Stops at the next phase boundary, so the model is left exactly as it was.
            setTetSurfaceCancelling(true);
            void cancelMeshRepair(tetSurfaceToken);
          }}
        />
      )}


      <ShrinkWrapConfirmModal
        isOpen={shrinkWrapConfirmModelId !== null}
        onCancel={() => setShrinkWrapConfirmModelId(null)}
        onConfirm={() => {
          const targetId = shrinkWrapConfirmModelId;
          setShrinkWrapConfirmModelId(null);
          if (targetId) {
            setShrinkWrapCancelling(false);
            setShrinkWrapToken(null);
            setShrinkWrapProgress({ startedAt: performance.now(), phase: null, phases: [] });
            void scene.solidRemeshModelInPlace(targetId, SOLID_REMESH_DEFAULT_OPTIONS, {
              onToken: setShrinkWrapToken,
              onProgress: (progress) => setShrinkWrapProgress((previous) => (
                previous
                  ? { ...previous, phase: progress, phases: [...previous.phases, progress] }
                  : previous
              )),
            }).finally(() => {
              setShrinkWrapProgress(null);
              setShrinkWrapToken(null);
              setShrinkWrapCancelling(false);
            });
          }
        }}
      />

      {shrinkWrapProgress && (
        <SurfacingProgressModal
          state={shrinkWrapProgress}
          cancelling={shrinkWrapCancelling}
          presentation={{
            title: _(msg`Shrink-Wrap`),
            subtitle: _(msg`Resolving the surface into a solid.`),
            ariaLabel: _(msg`Shrink-Wrap`),
            progressAriaLabel: _(msg`Shrink-Wrap progress`),
            icon: RefreshCw,
            accent: '#2563eb',
            phaseLabel: (name) => translateSolidRemeshPhase(name, _),
            progressFraction: solidRemeshProgressFraction,
            notices: [
              {
                tone: 'info',
                body: (
                  <Trans>The rebuilt surface will replace this model in your current scene. Large models take longer, and some models cannot be rebuilt at all and are left untouched. You can undo this afterwards.</Trans>
                ),
              },
            ],
          }}
          onStop={() => {
            if (shrinkWrapCancelling || !shrinkWrapToken) return;
            // Stops at the next phase boundary, so the model is left exactly as it was.
            setShrinkWrapCancelling(true);
            void cancelMeshRepair(shrinkWrapToken);
          }}
        />
      )}


      <MeshRepairModals
        isManualRepairing={isManualRepairing}
        manualRepairModelIds={manualRepairModelIds}
        autoStartRepair={autoStartRepair}
        setAutoStartRepair={setAutoStartRepair}
        scene={scene}
        setIsManualRepairing={setIsManualRepairing}
        setManualRepairModelIds={setManualRepairModelIds}
        setShowDamagedModelDialog={setShowDamagedModelDialog}
        showDamagedModelDialog={showDamagedModelDialog}
      />

      <NotificationStack
        isSaveToastVisible={isSaveToastVisible}
        isSaveToastAnimatedVisible={isSaveToastAnimatedVisible}
        saveToastMode={saveToastMode}
        historyActionToast={historyActionToast}
        isHistoryActionToastVisible={isHistoryActionToastVisible}
        printingMonitorErrorToast={printingMonitorErrorToast}
        isPrintingMonitorErrorToastVisible={isPrintingMonitorErrorToastVisible}
        sceneImportReport={scene.sceneImportReport}
        isSceneImportToastVisible={isSceneImportToastVisible}
        onOpenMeshRepairReport={scene.openPendingMeshRepairReports}
        exportSuccessToast={exportSuccessToast}
        isExportSuccessToastVisible={isExportSuccessToastVisible}
        exportErrorToast={exportErrorToast}
        isExportErrorToastVisible={isExportErrorToastVisible}
        orientationToast={orientationToast}
        isOrientationToastVisible={isOrientationToastVisible}
      />

      <SystemNotificationStack />

      {islandsScanBlocks && !autoSupportDrivingScan && (
        <BlockingOverlay
          title={_(msg`Analyzing Model Islands & Minima`)}
          details={[_(msg`Slicing and analysis in progress...`)]}
          elapsed={formatElapsedLabel(_, islandsPoc.elapsedLabel)}
          footnote={_(msg`Processing 1 model`)}
          zIndexClassName="z-[121]"
        >
          <ScanProgressBar progress={islandsPoc.scanProgress} />
        </BlockingOverlay>
      )}

      {autoSupportBusy && (
        <BlockingOverlay
          title={_(msg`Generating Supports`)}
          details={[islandsPoc.scanning ? _(msg`Scanning islands & minima…`) : _(msg`Placing and bracing supports…`)]}
          elapsed={islandsPoc.scanning ? formatElapsedLabel(_, islandsPoc.elapsedLabel) : <OrientElapsed />}
          footnote={_(msg`Processing 1 model`)}
          zIndexClassName="z-[122]"
        >
          <ScanProgressBar progress={autoSupportRunProgress} />
        </BlockingOverlay>
      )}
      {orientationBusy && (
        <BlockingOverlay
          title={_(msg`Orienting Model`)}
          details={[_(msg`Sweeping orientations…`)]}
          elapsed={<OrientElapsed />}
          progress={null}
          zIndexClassName="z-[123]"
        />
      )}

      {isExporting && (
        <BlockingOverlay
          title={_(msg`Exporting…`)}
          details={[_(msg`Writing mesh geometry and support data to file…`)]}
          progress={null}
          zIndexClassName="z-[120]"
        />
      )}

      <StructuredDialogModal
        open={printerSceneConflictPreviousId !== null}
        ariaLabel={_(msg`Multi-Material scene on a single-material printer`)}
        title={_(msg`This scene is made for a multi-material printer`)}
        subtitle={_(msg`Its materials stay hidden until you switch back`)}
        icon={<AlertTriangle className="h-4 w-4" />}
        iconTone="warning"
        closeAriaLabel={_(msg`Keep the Multi-Tank printer`)}
        onClose={keepMultiTankPrinter}
        actions={(
          <>
            <Button
              variant="secondary"
              onClick={keepMultiTankPrinter}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="tinted-accent"
              onClick={() => {
                setPrinterSceneConflictPreviousId(null);
                // Non-destructive: the assignments stay on the models and come back
                // when a Multi-Tank printer is selected again. Only this choice is
                // acknowledged, so picking the printer again does not re-ask.
                setConflictAcknowledgedPrinterId(activePrinterProfile?.id ?? null);
              }}
            >
              <Trans>Continue</Trans>
            </Button>
          </>
        )}
      >
        <div className="space-y-2">
          <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            <Trans>
              Its materials are split across several tanks, which the printer selected
              now cannot print. The assignments stay with the scene and its models are
              shown in their normal colour while this printer is selected.
            </Trans>
          </p>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            <Trans>
              Switch to a multi-material printer later and the assignments come back.
            </Trans>
          </p>
        </div>
      </StructuredDialogModal>

      <StructuredDialogModal
        open={plateTrashIntent !== null}
        ariaLabel={plateTrashIntent === 'delete'
          ? _(msg`Confirm deleting the plate`)
          : _(msg`Confirm clearing the build plate`)}
        title={plateTrashIntent === 'delete' ? _(msg`Delete this plate?`) : _(msg`Clear Build Plate?`)}
        // Undo does bring them back, unlike the app's other destructive confirmation,
        // so it says that instead of "this can't be undone".
        subtitle={_(msg`Undo brings the models back`)}
        icon={<Trash2 className="h-4 w-4" />}
        iconTone={plateTrashIntent === 'delete' ? 'danger' : 'warning'}
        closeAriaLabel={_(msg`Close clear-plate confirmation`)}
        onClose={() => setPlateTrashIntent(null)}
        actions={(
          <>
            <Button variant="secondary" onClick={() => setPlateTrashIntent(null)}>
              {_(msg`Cancel`)}
            </Button>
            <Button
              variant="tinted-danger"
              className="inline-flex items-center justify-center gap-1.5"
              onClick={() => {
                const intent = plateTrashIntent;
                setPlateTrashIntent(null);
                if (intent === 'delete') {
                  // The bed goes with what is on it; `removePlate` carries the models
                  // away rather than leaving them behind on a plate that is gone.
                  scene.removePlate(scene.activePlateId);
                  return;
                }
                // Straight to `deleteModels`, deliberately not through
                // `dispatchDeleteModelAction`: that resolves *the selection*, or one
                // fallback model, and never "the plate" — so routing a clear through
                // it deleted whatever happened to be selected (or nothing, with no
                // active model) while looking like it worked.
                //
                // The plate, not the scene: with more than one bed, the bin empties
                // the one you are working on and leaves the others alone.
                void deleteModels(
                  modelsOnPlate({ models: scene.models, plateId: scene.activePlateId, frames: scene.plateFrames }).map((model) => model.id),
                );
              }}
            >
              <Trash2 className="w-3.5 h-3.5" />
              {plateTrashIntent === 'delete' ? _(msg`Delete plate`) : _(msg`Clear Plate`)}
            </Button>
          </>
        )}
      >
        <div className="space-y-2">
          <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {plateTrashIntent === 'delete'
              ? _(msg`The models on this plate are deleted with it.`)
              : _(msg`Are you sure you want to remove every model from the plate?`)}
          </p>
        </div>
      </StructuredDialogModal>

      {plateLockedNoticeMounted && (
        <ToastViewport zIndex={127} offset="1.25rem">
          <Toast
            tone="warning"
            shape="rounded"
            animated
            visible={plateLockedNoticeVisible}
            className="flex items-center max-w-sm pointer-events-auto"
          >
            {/* The padlock leads the first line rather than standing beside the block:
                centred on two lines of text it read as belonging to neither. */}
            <span className="flex-1 text-center leading-snug">
              <span className="inline-flex items-center gap-1.5">
                <Lock className="h-3.5 w-3.5 flex-shrink-0" />
                {formatPlateLockedNotice(_, plateLockedNoticeLabel)}
              </span>
              <br />
              <span style={{ fontWeight: 400, opacity: 0.8 }}>{_(msg`Unlock it to add or move models.`)}</span>
            </span>
          </Toast>
        </ToastViewport>
      )}

      {newDeviceToast && (
        <ToastViewport zIndex={127} offset="1.25rem">
          <Toast
            tone="warning"
            shape="rounded"
            animated
            visible={isNewDeviceToastVisible}
            className="flex items-center gap-3 max-w-sm pointer-events-auto"
          >
            <Gamepad2 className="h-4 w-4 flex-shrink-0" />
            <span className="flex-1 leading-snug">
              {_(msg`New input device detected.`)}<br />
              <span style={{ fontWeight: 400, opacity: 0.8 }}>{_(msg`Go to Settings → 3D Mouse to configure or block it.`)}</span>
            </span>
            <button
              type="button"
              onClick={() => setIsNewDeviceToastVisible(false)}
              className="flex-shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold"
              style={{ background: 'color-mix(in srgb, #f59e0b, transparent 80%)', color: 'var(--text-strong)' }}
            >
              {_(msg`Dismiss`)}
            </button>
          </Toast>
        </ToastViewport>
      )}

      {sproutParentingLockHeld && (
        <ToastViewport zIndex={125} offset="1.25rem">
          <Toast tone="info" visible={true} className="flex items-center gap-2">
            {stage === 'awaitingSproutTip'
              ? _(msg`Leaf Fanning Active: Click model to sprout leaf`)
              : _(msg`Leaf Fanning: Click a support shaft to lock anchor knot`)}
          </Toast>
        </ToastViewport>
      )}

      {onboardingMounted && wizardActive && (
        <FirstRunOnboarding
          onExit={() => setWizardActive(false)}
        />
      )}

    </EditorLayout>
  );
}
