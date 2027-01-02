"use client";

import React, { useEffect } from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { hotkeyStore, useActionActive } from '@/hotkeys/hotkeyStore';
import dynamic from 'next/dynamic';
import * as THREE from 'three';
import { AlertTriangle } from 'lucide-react';
import { PivotOrbitControls, type PivotOrbitControlsHandle } from '@/components/scene/camera/PivotOrbitControls';
import { ZUpGizmoViewcube } from './ZUpGizmoViewcube';
import { ZUpGizmoHelper } from './ZUpGizmoHelper';
import {
  CrossSectionStencilCap,
  type CrossSectionCapDebugOverrides,
  type CrossSectionStencilCapEntry,
} from '@/components/scene/CrossSectionStencilCap';
import { IslandOverlay } from '@/components/scene/IslandOverlay';
import IslandInstancesOverlay from '@/components/scene/IslandInstancesOverlay';
import { EMPTY_ISLAND_INSTANCES, filterIslandInstances, type IslandInstances } from '@/volumeAnalysis/Islands/islandInstances';
import { IslandOverhangOverlay } from '@/components/scene/IslandOverhangOverlay';
import { SlenderProtrusionOverlay } from '@/components/scene/SlenderProtrusionOverlay';
import { SupportBlockerOverlay } from '@/features/support-blockers/SupportBlockerOverlay';
import { createCavityTester } from '@/supports/interiorSupportGeometry';
import { useSupportBlockerSceneBindings } from '@/features/support-blockers/useSupportBlockerSceneBindings';
import { subscribeSupportBlockers, isSupportBlockerStrokeActive } from '@/supports/autoSupport/supportBlockers';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { IslandVoxelVisualization } from '@/components/scene/IslandVoxelVisualization';
import { IslandIdLabels } from '@/components/scene/IslandIdLabels';
import { ScreenSpaceGizmo as UnifiedGizmo } from '@/components/gizmo';
import { warmTransformGizmoGeometryCache } from '@/components/gizmo/gizmoGeometryCache';
import { cancelActiveGizmoDrag } from '@/components/gizmo/gizmoDragRegistry';
import { PickingDebugOverlay } from '@/components/picking';
import { SelectionSpotlight } from '@/components/selection';
import type { SelectionHighlightMode } from '@/components/selection';
import type { IslandMarker } from '@/volumeAnalysis/IslandScan/islandOverlayLogic';
import type { ScanResults } from '@/volumeAnalysis/IslandScan/ScanOrchestrator';
import type { TransformMode, ModelTransform } from '@/hooks/useModelTransform';
import type { LimitationCode, SupportMode, WarningCode } from '@/supports/types';
import { contactEndpointsFor, getSupportTypeDescriptor, hostKnotFieldsFor, INLINE_ROOT_TYPES, previewTypesByPriority, SUPPORT_COLLECTION_KEYS, SUPPORT_TYPES, type SupportTypeId } from '@/supports/supportTypeRegistry';
import { changedSupportModels, EMPTY_SUPPORT_ENTITIES, EMPTY_SUPPORT_MODELS, getSupportModelIndex, type SupportModelIndex } from '@/supports/supportModelIndex';
import { installPerfProfilerHandle, perfLayerEnabled, perfMark, perfMeasure } from '@/utils/perfProbe';
import { EMPTY_PLACEMENT_ACTIVE, EMPTY_PLACEMENT_PREVIEWS, type SupportPlacementActive, type SupportPlacementPreviews } from '@/supports/rendering';
import { collectRaftBaseCirclesByModel, raftFootprintSourceRefs, RAFT_UNASSIGNED_MODEL_KEY, type RaftBaseCirclesByModel } from '@/supports/Rafts/Crenelated/raftFootprintCircles';
import { collectSupportMarqueeShapes, type SupportMarqueeShape } from './supportMarqueeShapes';
import type { SupportData } from '@/supports/rendering';
import { subscribe as subscribeSupportState, getSnapshot as getSupportSnapshot } from '@/supports/state';
import { getModelIdForSupportEntityId } from '@/supports/state';
import type { PlateFootprintSource } from '@/supports/Rafts/Crenelated/geometry/modelPlateFootprint';
import SliceSatBoundingMeshRenderer from '@/supports/Rafts/Crenelated/rendering/SliceSatBoundingMeshRenderer';
import { getRaftSettings, subscribeToRaftStore } from '@/supports/Rafts/Crenelated/RaftState';
import { computeFootprint } from '@/supports/Rafts/Crenelated/geometry/computeFootprint';
import { computeRaftOuterBoundary } from '@/supports/Rafts/Crenelated/geometry/computeRaftOuterBoundary';
import type { SupportBaseCircle } from '@/supports/Rafts/Crenelated/RaftTypes';
import { JointPlacementPreview } from '@/supports/SupportPrimitives/Joint/JointPlacementPreview';
import { useJointCreationState } from '@/supports/SupportPrimitives/Joint/jointCreationState';
import { getFinalSocketPosition } from '@/supports/SupportPrimitives/ContactCone/contactConeUtils';
import { isContactDiskHudDraggingActive, isContactDiskHudInteractionActive } from '@/supports/SupportPrimitives/ContactDisk/contactDiskHudInteraction';
import { PLACEMENT_CONTROLLERS, PLACEMENT_CONTROLLER_TYPES } from '@/supports/placementControllers';
import { clearSupportSelection } from '@/supports/interaction/shared/selection/selectionController';
import { isSupportTargetHoverCategory } from '@/supports/interaction/shared/hover/supportHoverResolver';
import { useSceneHoveredSupportId } from '@/supports/interaction/shared/hover/sceneHoverStore';
import {
  BRANCH_FAMILY_PLACEMENT_OWNER,
  isPlacementActiveForType,
  isPlacementPreviewForType,
  LEAF_PLACEMENT_OWNER,
} from '@/supports/interaction/shared/placement/hotkeys/supportPlacementRouting';
import { SupportLimitationFeedback } from '@/supports/PlacementLogic/SupportLimitations';
import {
  getSupportPlacementHelpEnabled,
  subscribeSupportPlacementHelp,
} from '@/components/settings/supportPlacementPreferences';
import { useCurveInteractionState } from '@/supports/Curves/curveInteractionState';
import { getSettings, subscribeToSettings } from '@/supports/Settings/state';
import { DEFAULT_TIP_CONTACT_DIAMETER_MM } from '@/supports/Settings/defaults';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import {
  CameraControlsRecovery,
  CameraFocusHotkeyController,
  CameraHomeResetController,
  CameraIntroController,
  NativeSpaceMouseController,
  SpaceMouseController,
  useStlLoadCameraIntro,
} from '@/components/scene/camera';
import {
  getNativeSpaceMouseActive,
  subscribeNativeSpaceMouseActive,
} from '@/components/scene/camera/nativeSpaceMouseBridge';
import { CameraFocusController } from '@/components/scene/CameraFocusController';

import { PickingStateSyncer } from '../PickingStateSyncer';
import { useMeshSmoothingSceneBindings } from '@/features/mesh-smoothing/SceneMeshSmoothingBindings';
import {
  getMeshSmoothingLoadingState,
  getMeshSmoothingProcessingState,
  subscribeToMeshSmoothingLoadingState,
  subscribeToMeshSmoothingProcessingState,
} from '@/features/mesh-smoothing/meshSmoothingEngine';
import { useSupportDragDeltaBridge } from './useSupportDragDeltaBridge';
import { useExportThumbnailCapture, type ExportThumbnailRenderOptions } from './useExportThumbnailCapture';
import {
  buildBoxWireframePositions,
  buildEmptyCornerOnlyWireframePositions,
  writeCornerOnlyWireframePositions,
} from './SceneCanvasGeometry';
import { ModelAttachedSupportLayer } from './ModelAttachedSupportLayer';
import {
  getSupportSingleObjectFocus,
  getSupportSingleObjectFocusServerSnapshot,
  subscribeSupportSingleObjectFocus,
} from '@/supports/Settings/supportFocusState';
import { usePrepareMergedSupportCache } from '@/supports/prepare/mergedSupportCache';
import { PrepareMergedSupportMesh } from '@/supports/prepare/PrepareMergedSupportMesh';
import { SupportShaderWarmup } from '@/supports/instanced/SupportShaderWarmup';
import {
  CameraModeEntryFramingController,
  CameraPoseRecorder,
  CameraProjectionController,
  HorizonLock,
  OrthoFrustumSync,
  OrthoPickRayAlignment,
  OrbitPivotIndicator,
  TrackpadGesturePoseApplier,
  WheelZoomPoseApplier,
} from './SceneCanvasCameraControllers';
import {
  ORTHO_MAX_RADIUS,
  ORTHO_MIN_RADIUS,
  orthoWheelRadiusScale,
} from '@/components/scene/camera/orthoDolly';
import {
  WHEEL_ZOOM_POSE_RELEASE_MS,
  applyWheelZoomToPose,
  createWheelZoomPose,
  perspectiveWheelRadiusScale,
  seedWheelZoomPose,
  type WheelZoomPose,
} from '@/components/scene/camera/wheelZoomPose';
import { useMarqueeSelectionHandlers } from './useMarqueeSelectionHandlers';
import { getOptimisticSelectedModelId, setOptimisticSelectedModelId } from './optimisticModelSelection';
import { FootprintOutlineGroup, type FootprintOutlineTarget } from './FootprintOutlineGroup';
import {
  marqueeModeForDrag,
  marqueeRectForDrag,
  meshHitsMarquee,
  ringHitsMarquee,
  shapeHitsMarquee,
  type MarqueePoint,
  type ProjectedMesh,
} from './marqueeHitTest';
import { PickingEmptySpaceHoverResetter, SceneRenderBindings } from './SceneCanvasInteractionBits';
import { SceneRenderProfiler } from './SceneRenderProfiler';
import { recordReactCommit } from '@/utils/debug/renderProfiler';

import { PickingProviderWrapper, useInteractionWarning } from './SceneSelectionAndPicking';
import { CameraClipPlaneStabilizer, CameraProvider, EnableLocalClipping, Helpers, Lights, SceneMoodOverlay } from './SceneEnvironment';
import { plateNumberPlaceholder } from '@/features/scene/plates/plateMessages';
import { publishPlateLockRefusal } from '@/features/notifications/plateLockRefusalStore';
import type { PlateOrdering } from '@/features/scene/plates/plateCascade';
import { appendedPlateSlots, plateFrameFor, plateLocalRect } from '@/features/scene/plates/plateLayout';
import { modelAnswersPointer, modelPlateScope, sceneryModelIds, SCENERY_DIM, type PlateScope } from '@/features/scene/plates/plateInteractivity';
import type { PlateFrame, ScenePlate } from '@/features/scene/useSceneCollectionManager';
import { StlMesh } from './StlMesh';
import { setClipBounds } from './clipBoundsStore';
import { getSceneClip, subscribeSceneClip } from '@/features/slicing/sceneClipStore';
import {
  getMeshAppearanceServerSnapshot,
  getMeshAppearanceSnapshot,
  subscribeToMeshAppearance,
} from '@/components/settings/meshAppearancePreferences';
import { setSupportPlacementGuideZ, useSupportPlacementGuideActive } from './supportPlacementGuideStore';
import { setModelMesh } from '@/supports/autoSupport/meshStore';
import { setSupportNavigationActive } from '@/supports/interaction/navigationActiveStore';
import { useIsLinux } from '@/hooks/usePlatform';
import {
  DEFAULT_CAMERA_PROJECTION_SETTINGS,
  getSavedCameraProjectionSettings,
  subscribeToCameraProjectionSettings,
  type CameraProjectionMode,
} from '@/components/settings/cameraProjectionPreferences';
import {
  DEFAULT_CAMERA_FOV_SETTINGS,
  getSavedCameraFovSettings,
  subscribeToCameraFovSettings,
} from '@/components/settings/cameraFovPreferences';
import {
  DEFAULT_CAMERA_FEEL_SETTINGS,
  getSavedCameraFeelSettings,
  subscribeToCameraFeelSettings,
  type CameraFeelPreset,
} from '@/components/settings/cameraFeelPreferences';
import {
  DEFAULT_CAMERA_ORBIT_PIVOT_SETTINGS,
  getSavedCameraOrbitPivotSettings,
  subscribeToCameraOrbitPivotSettings,
} from '@/components/settings/cameraOrbitPivotPreferences';
import { platePivotFromRay, type PlatePivotBounds } from '@/components/scene/camera/orbitPivot';
import { CursorOrbitPivot } from '@/components/scene/camera/CursorOrbitPivot';

import {
  DEFAULT_CAMERA_TRACKPAD_SETTINGS,
  getSavedCameraTrackpadSettings,
  subscribeToCameraTrackpadSettings,
  type CameraTrackpadModifierKey,
  type CameraTrackpadPrimaryAction,
} from '@/components/settings/cameraTrackpadPreferences';
import {
  DIAGNOSTICS_BENCHMARK_PROGRESS_EVENT,
  DIAGNOSTICS_BENCHMARK_REQUEST_EVENT,
  type DiagnosticsBenchmarkPhaseName,
  type DiagnosticsBenchmarkPhaseResult,
  type DiagnosticsBenchmarkProgressDetail,
  type DiagnosticsBenchmarkRequestDetail,
  type DiagnosticsBenchmarkResult,
  type DiagnosticsBenchmarkStats,
  type DiagnosticsBenchmarkStressProfile,
} from '@/components/modals/diagnosticsBenchmarkEvents';
import { DEFAULT_VIEW3D_SETTINGS, type View3DSettings } from '@/components/settings/view3dPreferences';
import {
  computeApproxModelWorldBounds,
  computePreciseModelWorldBounds,
  isBoundsOutsideVolume,
  shouldUsePreciseBoundsForTransform,
} from '@/utils/modelBounds';
import { countTriangles } from '@/utils/geometry';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { Toast } from '@/components/atoms';
import { getCenteredPositionSource, type CenteredPositionSource } from '@/utils/modelBounds';
import { emitImmediateModelHover } from '@/supports/interaction/pointerOcclusion';
import { SupportPathfindingDebugHud, SupportPathfindingDebugOverlay } from '@/components/scene/SupportPathfindingDebugOverlay';
import { SupportStressOverlay } from '@/components/scene/SupportStressOverlay';
import { CenterOfMassOverlay } from '@/components/scene/CenterOfMassOverlay';
import { getFrameStressSnapshot, subscribeFrameStress } from '@/supports/autoSupport';
import {
  getSupportPathfindingDebugState,
  subscribeToSupportPathfindingDebugState,
  toggleSupportPathfindingDebugEnabled,
  toggleSupportPathfindingDebugTuningEnabled,
} from '@/supports/PlacementLogic/Pathfinding/pathfindingDebugState';
import { applyScaleFactor } from '@/components/gizmo/scale/applyScaleFactor';
import { createWheelDeviceClassifier, type WheelDevice } from '@/components/scene/SceneCanvas/wheelDeviceClassifier';
import { getSelectionGizmoCenter } from '@/features/scene/selectionPosition';
import { rotateSelectionFromActive, type SelectionRotationMode } from '@/features/scene/selectionTransform';
import { alignModelToLift, preserveModelBottom } from '@/features/scene/selectionLiftDrop';
import { DEFAULT_LIFT_DISTANCE_MM } from '@/features/transform/liftDefaults';
import { setPickRayFromCamera } from '@/components/scene/camera/pickRay';
import {
  TRACKPAD_POSE_RELEASE_MS,
  applyTrackpadOrbitToPose,
  applyTrackpadPanToPose,
  createTrackpadGesturePose,
  seedTrackpadGesturePose,
  type TrackpadGestureAction,
  type TrackpadGesturePose,
} from '@/components/scene/camera/trackpadGesturePose';
import { assignFields, attempt, attemptAsync, withCleanup, withCleanupAsync } from '@/utils/compilerControlFlow';

// Dynamic imports live outside components: the React Compiler cannot lower `import()`.
const loadFiber = () => import('@react-three/fiber');

const Canvas = dynamic(() => loadFiber().then(m => m.Canvas), { ssr: false });

/**
 * Phase 1.8: every visible model's Prepare supports are drawn as one merged
 * mesh parented inside that model's group, instead of the instanced proxy.
 *
 * One line, one revert: `false` restores the proxy for the supports everywhere
 * (rafts and every other mode are on the same layers either way), and the
 * attached active-model group draws supports and rafts together as it did
 * before the merge existed.
 */
const PREPARE_MERGED_SUPPORTS = true;

installPerfProfilerHandle();
const EMPTY_STRING_LIST: readonly string[] = Object.freeze([]);

type GhostPreviewTransform = {
  position: THREE.Vector3;
  rotation: THREE.Euler;
  scale: THREE.Vector3;
};

// Interpolated and pluralized, so it follows the house rule: a static ICU
// pattern in a module-level formatter with the value passed to `translate`.
// Inline template literals get their placeholders renamed by the React
// Compiler, and the renamed id then misses the catalog in production builds.
function formatOutOfBoundsLabel(
  translate: (descriptor: MessageDescriptor, values?: Record<string, unknown>) => string,
  count: number,
): string {
  return translate(msg({
    message: '{count, plural, one {# model out of build volume} other {# models out of build volume}}',
    comment: 'Warning badge over the viewport when models stick out of the printer build volume.',
  }), { count });
}

/**
 * Projects a model's mesh to container pixels for the marquee hit test. Runs
 * once per drag — the camera cannot move while the marquee is up — and the
 * result is reused for every pointer move.
 */
function projectModelMesh(
  source: CenteredPositionSource,
  modelMatrix: THREE.Matrix4,
  camera: THREE.Camera,
  rect: DOMRect,
): ProjectedMesh {
  const clip = new THREE.Matrix4()
    .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    .multiply(modelMatrix);
  const m = clip.elements;

  const count = source.count;
  const positions = source.array;
  const itemSize = source.itemSize;
  const centerX = source.center.x;
  const centerY = source.center.y;
  const centerZ = source.center.z;
  const xs = new Float32Array(count);
  const ys = new Float32Array(count);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let dropped = false;

  for (let i = 0; i < count; i += 1) {
    const offset = i * itemSize;
    const px = positions[offset] - centerX;
    const py = positions[offset + 1] - centerY;
    const pz = positions[offset + 2] - centerZ;

    const w = (m[3] * px) + (m[7] * py) + (m[11] * pz) + m[15];
    if (w <= 0) {
      // Behind the camera: no screen position to compare against.
      xs[i] = NaN;
      ys[i] = NaN;
      dropped = true;
      continue;
    }

    const ndcX = ((m[0] * px) + (m[4] * py) + (m[8] * pz) + m[12]) / w;
    const ndcY = ((m[1] * px) + (m[5] * py) + (m[9] * pz) + m[13]) / w;

    const x = ((ndcX + 1) * 0.5) * rect.width;
    const y = ((1 - ndcY) * 0.5) * rect.height;

    xs[i] = x;
    ys[i] = y;

    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  return {
    xs,
    ys,
    count,
    bounds: minX > maxX ? null : { minX, minY, maxX, maxY },
    dropped,
  };
}

/**
 * Projects support positions to container pixels for the marquee hit test.
 * Points that fall outside clip space come back as null.
 */
function makeSupportPointProjector(rect: DOMRect, camera: THREE.Camera) {
  const point = new THREE.Vector3();
  const projected = new THREE.Vector3();

  return (positions: Array<{ x: number; y: number; z: number }>): Array<MarqueePoint | null> => (
    positions.map((position) => {
      projected.copy(point.set(position.x, position.y, position.z)).project(camera);

      if (!Number.isFinite(projected.x) || !Number.isFinite(projected.y) || !Number.isFinite(projected.z)) {
        return null;
      }
      if (projected.z < -1 || projected.z > 1) return null;

      return {
        x: ((projected.x + 1) * 0.5) * rect.width,
        y: ((1 - projected.y) * 0.5) * rect.height,
      };
    })
  );
}

function isTrackpadModifierPressed(event: WheelEvent, modifierKey: CameraTrackpadModifierKey): boolean {
  return modifierKey === 'shift' ? event.shiftKey : event.altKey;
}

function resolveTrackpadGestureAction(
  event: WheelEvent,
  device: WheelDevice,
  primaryAction: CameraTrackpadPrimaryAction,
  modifierKey: CameraTrackpadModifierKey,
): TrackpadGestureAction | null {
  if (primaryAction === 'off') return null;
  if (event.ctrlKey || event.metaKey) return null;
  if (device !== 'trackpad') return null;

  const modifierPressed = isTrackpadModifierPressed(event, modifierKey);
  if (!modifierPressed) return primaryAction;
  return primaryAction === 'pan' ? 'orbit' : 'pan';
}

const EMPTY_MODEL_ID_LIST: readonly string[] = Object.freeze([]);

const FLOATING_PANEL_RIGHT_INSET_PX = 12;
// Drei GizmoHelper positions by gizmo center, not right edge.
// GizmoViewcube renders at scale [60,60,60] on a unit box, so half-extent is 30px.
const VIEW_CUBE_HALF_EXTENT_PX = 30;
// Bottom margin is 72px to cube center; cube half-height is 30px, giving 42px gap from bottom.
// Match this gap on the right side so the cube feels equally spaced from panel and screen bottom.
const VIEW_CUBE_PANEL_GAP_PX = 42;

function GhostPreviewInstances({
  geometry,
  center,
  color,
  transforms,
  opacity = 0.22,
  renderOrder = 2,
}: {
  geometry: THREE.BufferGeometry;
  center: THREE.Vector3;
  color: string;
  transforms: GhostPreviewTransform[];
  opacity?: number;
  renderOrder?: number;
}) {
  const instancedRef = React.useRef<THREE.InstancedMesh>(null);
  const workMatrixRef = React.useRef(new THREE.Matrix4());
  const workQuaternionRef = React.useRef(new THREE.Quaternion());
  const workOffsetMatrixRef = React.useRef(new THREE.Matrix4());

  React.useLayoutEffect(() => {
    const instanced = instancedRef.current;
    if (!instanced) return;

    const workMatrix = workMatrixRef.current;
    const workQuaternion = workQuaternionRef.current;
    const offsetMatrix = workOffsetMatrixRef.current.makeTranslation(-center.x, -center.y, -center.z);

    for (let i = 0; i < transforms.length; i += 1) {
      const transform = transforms[i];
      workQuaternion.setFromEuler(transform.rotation);
      workMatrix.compose(transform.position, workQuaternion, transform.scale);
      workMatrix.multiply(offsetMatrix);
      instanced.setMatrixAt(i, workMatrix);
    }

    instanced.count = transforms.length;
    instanced.instanceMatrix.needsUpdate = true;
    instanced.computeBoundingSphere();
  }, [center.x, center.y, center.z, transforms]);

  if (transforms.length === 0) return null;

  return (
    <instancedMesh
      ref={instancedRef}
      args={[geometry, undefined, transforms.length]}
      renderOrder={renderOrder}
      raycast={() => null}
      frustumCulled={false}
    >
      <meshBasicMaterial
        color={color}
        transparent
        opacity={opacity}
        depthWrite={false}
        toneMapped={false}
      />
    </instancedMesh>
  );
}

type CrossSectionCapDebugPanelState = {
  enabled: boolean;
  top: CrossSectionCapDebugOverrides;
  bottom: CrossSectionCapDebugOverrides;
};

const CROSS_SECTION_CAP_DEBUG_STORAGE_KEY = 'df:cross-section-cap-debug:v4';
const CROSS_SECTION_CAP_DEBUG_HOTKEY_ENABLED = false;
const SUPPORT_PATHFINDING_DEBUG_DOUBLE_TAP_WINDOW_MS = 420;

/**
 * Minimum time between hovered-model state changes.
 *
 * One change re-renders this whole canvas and remounts the hovered footprint
 * border. At display rate a sweep across twenty models paid that ~165 times a
 * second; 50 ms keeps the hover responsive while bounding the cost.
 */
const HOVER_MODEL_MIN_INTERVAL_MS = 50;

const DEFAULT_CROSS_SECTION_CAP_DEBUG_STATE: CrossSectionCapDebugPanelState = {
  enabled: false,
  top: {
    side: 'front',
    offsetMm: 1e-4,
    rotationXDeg: 0,
    clipMode: 'upper',
    stencilMode: 'standard',
    depthTest: true,
  },
  bottom: {
    side: 'back',
    offsetMm: -1e-4,
    rotationXDeg: 0,
    clipMode: 'lower',
    stencilMode: 'standard',
    depthTest: false,
  },
};

/**
 * Whether two ordered lists of collection references are the same collections.
 *
 * A support-store write (a hover included) replaces the snapshot but not the
 * collections, so a memo that reads collections can compare these and keep its
 * result instead of re-walking every entity.
 */
function sameCollectionRefs(a: readonly unknown[] | null | undefined, b: readonly unknown[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * A ref to entry `id` of a map held in a ref, looked up whenever `.current` is
 * read, so it follows a mesh that remounts under the same id. The getter lives
 * at module level because the compiler cannot compile one inside a component.
 */
function lookupRef<T>(
  refs: React.RefObject<Record<string, T | null>>,
  id: string | null | undefined,
): { readonly current: T | null } {
  return {
    get current() {
      return id ? refs.current[id] ?? null : null;
    },
  };
}

/**
 * The ref callback for `id`, made once and kept in `cache`, so a mesh is not
 * detached and attached again on every render. The cache is written here rather
 * than in the component, which the compiler would not compile.
 */
function cachedRefCallback<T>(
  cache: Map<string, (node: T | null) => void>,
  id: string,
  assign: (id: string, node: T | null) => void,
): (node: T | null) => void {
  let callback = cache.get(id);
  if (!callback) {
    callback = (node) => assign(id, node);
    cache.set(id, callback);
  }
  return callback;
}

export function SceneCanvas({
  models: modelsProp = [],
  activeModelId: activeModelIdProp,
  visualActiveModelId,
  selectedModelIds,
  // Legacy props kept for compatibility if needed
  geom,
  meshColor: meshColorProp, // Global fallback color? Each model has color.
  meshVisible,
  shaderType,
  matcapVariant: matcapVariantProp,
  flatUseVertexColors: flatUseVertexColorsProp,
  xrayOpacity: xrayOpacityProp,
  heatmapMinAngle: heatmapMinAngleProp,
  heatmapMaxAngle: heatmapMaxAngleProp,
  heatmapColors: heatmapColorsProp,
  interiorView = false,
  plates,
  plateFrames,
  plateOrdering,
  activePlateId,
  onActivatePlate,
  plateViewRunId,
  focusActiveModelRunId = 0,
  onAddPlate,
  onRenamePlate,
  resolveModelPlateId,
  plateName,
  onPlateNameChange,
  showPlateName = true,
  showPlateWidgets = true,
  allowMultiPlate = true,
  plateShape = 'rectangle',
  plateLocked,
  onTogglePlateLock,
  onClearPlate,
  plateClearTitle,
  onArrangePlate,
  duplicateGhostPlates,
  disableRaycast,
  ambientIntensity: ambientIntensityProp,
  directionalIntensity: directionalIntensityProp,
  headlightIntensity,
  onCameraChange,
  onCameraEnd,
  islandMarkers,
  islandInstances,
  overhangIslands,
  overhangOverlayByModelId,
  slenderPaintTriangleIds,
  toppleCoverage,
  dragTotalMm3,
  overlayBrushRadius,
  overlayColor,
  overlayOpacity,
  overlaySelectedIslandId,
  showOverhangs = true,
  materialRoughness: materialRoughnessProp,
  bakedAoIntensity: bakedAoIntensityProp,
  scanResults,
  layerHeightMm,
  scanBBox,
  voxelEnabled,
  voxelColorScheme,
  voxelSelectedIslandId,
  voxelShowMerged,
  voxelShowTerritory,
  voxelOpacity,
  transformMode,
  transform,
  uniformScaling = true,
  localTransformSpace = false,
  selectionRotationMode = 'group',
  liftDistance = DEFAULT_LIFT_DISTANCE_MM,
  onTransformChange,
  onTransformStart,
  isModelPlateLocked,
  onGizmoTransformCommit,
  onGizmoTransformGroupCommit,
  onTransformEnd,
  showIslandIdLabels,
  mode,
  onSupportClick,
  onHolePunchClick,
  onHolePunchHover,
  onOrganicCutClick,
  organicCutDragging,
  organicCutKeyGizmo,
  onSupportHover,
  onActiveModelChange,
  onMarqueeSelectionChange,
  placementPreviews = EMPTY_PLACEMENT_PREVIEWS,
  jointPlacementPreview,
  gpuPickingTest,
  selectionHighlightMode,
  higherContrastModelEdges = false,
  blockerEditMode = false,
  blockSupportPlacement,
  supportsRef,
  supportDragGroupRef,
  printingPlateSupports = null,
  holdSupportDragDelta,
  supportDragTransactionId = 0,
  renderSceneOverlays,
  customPrepareMarqueeSelection,
  customPrepareLassoSelection,
  duplicatePreviewModel,
  duplicatePreviewTransforms,
  duplicateActivePreviewTransform,
  arrangeArrayPreviewItems,
  hideDuplicateSourceDuringApply,
  placementActive = EMPTY_PLACEMENT_ACTIVE,
  hideCrossSectionCap = false,
  branchTipPosition,
  branchHoverPosition,
  leafTipPosition,
  leafHoverPosition,
  selectionColor,
  multiMaterialMode = false,
  selectedBodies,
  hoverColor,
  hoverTintStrength,
  selectedTintStrength,
  children,
  view3dSettings,
  supportRenderRefreshNonce = 0,
  gizmoResetNonce = 0,
  historyTransformResyncToken = 0,
  onRegisterExportThumbnailCapture,
  exportThumbnailRenderOptions,
  indicatorPlaneZ = null,
  indicatorPlaneColor,
  deferCameraIntro = false,
  freezeViewportActive = false,
  cavityGeometryByModelId,
  onClearSelection,
}: {
  models?: LoadedModel[];
  cavityGeometryByModelId?: Map<string, THREE.BufferGeometry>;
  onClearSelection?: () => void;
  activeModelId?: string | null;
  visualActiveModelId?: string | null;
  selectedModelIds?: string[];
  geom?: any;
  meshColor?: string;
  meshVisible?: boolean;
  shaderType?: import('@/features/shaders/mesh').MeshShaderType;
  matcapVariant?: import('@/features/shaders/mesh').MatcapVariant;
  flatUseVertexColors?: boolean;
  xrayOpacity?: number;
  heatmapMinAngle?: number;
  heatmapMaxAngle?: number;
  heatmapColors?: string[];
  interiorView?: boolean;
  /** The scene's plates and where each one sits in the cascade. */
  plates?: ScenePlate[];
  plateFrames?: PlateFrame[];
  /** The grid those beds are laid out on, which is where the next one would land. */
  plateOrdering: PlateOrdering;
  /** Which plate is being worked on. */
  activePlateId?: string;
  onActivatePlate?: (plateId: string) => void;
  /**
   * Bumped by the scene when the plate being worked on is switched deliberately. The view
   * pans to that plate: a bed picked out of the cascade may be half off screen.
   */
  plateViewRunId?: number;
  /** Bumped when Support single-object focus switches on, to frame the focused model. */
  focusActiveModelRunId?: number;
  onAddPlate?: () => void;
  onRenamePlate?: (plateId: string, name: string) => void;
  /** The plate a model stands on, resolved by the scene. */
  resolveModelPlateId?: (model: LoadedModel) => string;
  /** The build plate's name and its setter. Strings for its editor are resolved here. */
  plateName?: string;
  onPlateNameChange?: (next: string) => void;
  /** Hide the name widget on an empty plate: there is nothing on it to name. */
  showPlateName?: boolean;
  /** The add/lock/arrange/bin column beside the plate, hidden in an empty scene. */
  showPlateWidgets?: boolean;
  /** False for a printer that works with one bed: no plate name or side controls. */
  allowMultiPlate?: boolean;
  /** The build plate's silhouette. */
  plateShape?: 'rectangle' | 'circle';
  /** The plate lock, handed to the 3D helpers that draw it. */
  plateLocked?: boolean;
  onTogglePlateLock?: () => void;
  /** Runs from the bin beside the plate: it takes the plate, or empties it. */
  onClearPlate?: () => void;
  /**
   * The bin's tooltip. The caller knows what the bin will do — remove the plate or
   * only empty it — so it words it; without this it is worded as a clear.
   */
  plateClearTitle?: string;
  /** Arranges every model on the plate, from the button beside it. */
  onArrangePlate?: () => void;
  /** The beds a duplicate preview would need beyond the plate being worked on. */
  duplicateGhostPlates?: Array<{ dxMm: number; dyMm: number }>;
  disableRaycast?: boolean;
  hideCrossSectionCap?: boolean;
  onCameraChange?: () => void;
  onCameraEnd?: () => void;
  islandMarkers?: IslandMarker[];
  /** World-space contact footprints to draw as instanced discs. */
  islandInstances?: IslandInstances | null;
  overhangIslands?: DetectedIsland[];
  overhangOverlayByModelId?: ReadonlyMap<string, {
    regions: DetectedIsland[];
    toppleCoverage: boolean;
    dragTotalMm3: number;
    slenderPaintTriangleIds?: Uint32Array;
  }>;
  slenderPaintTriangleIds?: Uint32Array | null;
  /** False when the scan's pose needs no anti-topple contact, so the overlay
   *  mutes the steep-flat patches it will not cover. */
  toppleCoverage?: boolean;
  /** The pose's total drag moment (mm³), so the overlay can weigh a patch's
   *  share of it exactly as the placement does. */
  dragTotalMm3?: number;
  overlayBrushRadius?: number;
  overlayColor?: string;
  overlayOpacity?: number;
  overlaySelectedIslandId?: number | null;
  showOverhangs?: boolean;
  ambientIntensity?: number;
  directionalIntensity?: number;
  headlightIntensity?: number;
  materialRoughness?: number;
  /** Multiplier on the baked occlusion's strength; 0 means the bake is off. */
  bakedAoIntensity?: number;
  scanResults?: ScanResults | null;
  layerHeightMm?: number;
  scanBBox?: THREE.Box3 | null;
  voxelEnabled?: boolean;
  voxelColorScheme?: 'unique' | 'lifecycle' | 'height';
  voxelSelectedIslandId?: number | null;
  voxelShowMerged?: boolean;
  voxelShowTerritory?: boolean;
  voxelOpacity?: number;
  transformMode?: TransformMode;
  transform?: ModelTransform;
  uniformScaling?: boolean;
  /** Drive the transform gizmo in the model's own frame instead of the world axes. */
  localTransformSpace?: boolean;
  /** How the gizmo turns a multi-model selection: as one block, or each model in place. */
  selectionRotationMode?: SelectionRotationMode;
  liftDistance?: number;
  onTransformChange?: (position: THREE.Vector3, rotation: THREE.Euler, scale: THREE.Vector3) => void;
  /** Whether a model's bed refuses edits, so a drag never starts on one. */
  isModelPlateLocked?: (modelId: string) => boolean;
  onTransformStart?: (
    operation: 'move' | 'rotate' | 'scale',
    details?: { axis?: 'x' | 'y' | 'z' | 'uniform'; isUniform?: boolean },
  ) => boolean | void;
  onGizmoTransformCommit?: (payload: {
    modelId: string;
    operation: 'move' | 'rotate' | 'scale';
    before: ModelTransform;
    after: ModelTransform;
  }) => void;
  onGizmoTransformGroupCommit?: (payload: {
    operation: 'move' | 'rotate' | 'scale';
    entries: Array<{
      modelId: string;
      before: ModelTransform;
      after: ModelTransform;
    }>;
  }) => void;
  onTransformEnd?: (
    operation: 'move' | 'rotate' | 'scale',
    finalTransform?: ModelTransform,
    options?: { skipStoreCommit?: boolean; spawnPlateForDrop?: boolean },
  ) => void;
  showIslandIdLabels?: boolean;
  mode?: SupportMode;
  onSupportClick?: (hit: THREE.Intersection) => void;
  onHolePunchClick?: (hit: THREE.Intersection) => void;
  onHolePunchHover?: (hit: THREE.Intersection | null) => void;
  onOrganicCutClick?: (hit: THREE.Intersection) => void;
  /** True while an organic-cut waypoint is being dragged — disables OrbitControls. */
  organicCutDragging?: boolean;
  /**
   * The cut-tool registration-tenon aim/roll gizmo, rendered INSIDE the picking
   * provider (so its handles are grabbable through the model). Supplied by the host
   * because the gizmo needs session state; null when the cut tool isn't active.
   */
  organicCutKeyGizmo?: React.ReactNode;
  onSupportHover?: (hit: THREE.Intersection | null) => void;
  onActiveModelChange?: (id: string | null, options?: { selectionMode?: 'single' | 'toggle' | 'add' }) => void;
  onMarqueeSelectionChange?: (ids: string[]) => void;
  /** Live placement previews, keyed by type. */
  placementPreviews?: SupportPlacementPreviews;
  jointPlacementPreview?: { pos: { x: number; y: number; z: number }; diameter: number } | null;
  gpuPickingTest?: boolean;
  selectionHighlightMode?: SelectionHighlightMode;
  higherContrastModelEdges?: boolean;
  blockerEditMode?: boolean;
  blockSupportPlacement?: boolean;
  supportsRef?: React.RefObject<THREE.Group | null>;
  supportDragGroupRef?: React.RefObject<THREE.Group | null>;
  /**
   * The supports and rafts of one plate, for the printing workspace's scrub preview to
   * cut: every model's but `excludeModelIds`', moved back by the plate's offset as its
   * models are. Drawn hidden, under `groupRef`; null draws nothing (#867).
   */
  printingPlateSupports?: {
    groupRef: React.RefObject<THREE.Group | null>;
    excludeModelIds: string[];
    offsetMm: { dxMm: number; dyMm: number };
  } | null;
  holdSupportDragDelta?: boolean;
  supportDragTransactionId?: number;
  renderSceneOverlays?: (context: {
    raycastActiveModelFromRay: (ray: THREE.Ray) => THREE.Intersection | null;
    /** Whether a model is being dragged, so overlays anchored to it can stand down. */
    isDragging: boolean;
  }) => React.ReactNode;
  customPrepareMarqueeSelection?: {
    enabled: boolean;
    resolveSelection: (
      selection: {
        start: { x: number; y: number };
        current: { x: number; y: number };
      },
      helpers: {
        projectWorldPoint: (point: THREE.Vector3) => { x: number; y: number; z: number } | null;
      },
    ) => string[];
    onSelectionChange: (ids: string[]) => void;
  };
  customPrepareLassoSelection?: {
    enabled: boolean;
    resolveSelection: (
      polygon: Array<{ x: number; y: number }>,
      helpers: {
        projectWorldPoint: (point: THREE.Vector3) => { x: number; y: number; z: number } | null;
        /** Snapshot of the camera projection + container size at pointer-up,
         *  so a resolver can hand projection off to a backend (e.g. Rust-side
         *  voxel selection) instead of projecting per-voxel on the client.
         *  viewProj is column-major projectionMatrix * matrixWorldInverse. */
        getCameraProjection: () =>
          | { viewProj: number[]; rectWidth: number; rectHeight: number }
          | null;
      },
    ) => string[] | Promise<string[]>;
    /** altKey is true when the Alt modifier was held at pointer-up. */
    onSelectionChange: (ids: string[], altKey?: boolean) => void;
  };
  duplicatePreviewModel?: LoadedModel | null;
  duplicatePreviewTransforms?: Array<{
    position: THREE.Vector3;
    rotation: THREE.Euler;
    scale: THREE.Vector3;
  }>;
  duplicateActivePreviewTransform?: {
    position: THREE.Vector3;
    rotation: THREE.Euler;
    scale: THREE.Vector3;
  } | null;
  arrangeArrayPreviewItems?: Array<{
    model: LoadedModel;
    transform: {
      position: THREE.Vector3;
      rotation: THREE.Euler;
      scale: THREE.Vector3;
    };
  }>;
  hideDuplicateSourceDuringApply?: boolean;
  /** Which placement modes are live, keyed by type. */
  placementActive?: SupportPlacementActive;
  branchTipPosition?: { x: number; y: number; z: number } | null;
  branchHoverPosition?: { x: number; y: number; z: number } | null;
  leafTipPosition?: { x: number; y: number; z: number } | null;
  leafHoverPosition?: { x: number; y: number; z: number } | null;
  selectionColor?: string;
  /**
   * The active printer splits its resin across tanks, so a model's colour is its
   * material and a tint alone no longer reads as "selected". The selected model
   * gains an outline as well.
   */
  multiMaterialMode?: boolean;
  /** Selected 3MF bodies, by model, so the renderer can draw each one apart. */
  selectedBodies?: ReadonlyArray<{ modelId: string; bodyIndex: number }>;
  hoverColor?: string;
  hoverTintStrength?: number;
  selectedTintStrength?: number;

  children?: React.ReactNode;

  view3dSettings?: View3DSettings;
  supportRenderRefreshNonce?: number;
  gizmoResetNonce?: number;
  historyTransformResyncToken?: number;
  /**
   * Registered with the canvas so a caller outside it can take the shot. The optional bounds
   * frame a bed other than the one being worked on — a batch slices one bed after another while
   * the workspace's active bed stays put.
   */
  onRegisterExportThumbnailCapture?: (
    capture: ((volumeBoundsOverride?: THREE.Box3 | null) => Promise<Uint8Array | null>) | null,
  ) => void;
  exportThumbnailRenderOptions?: ExportThumbnailRenderOptions;
  indicatorPlaneZ?: number | null;
  indicatorPlaneColor?: string;
  deferCameraIntro?: boolean;
  freezeViewportActive?: boolean;
}) {
  const { _ } = useLingui();
  // Preferences read here; the props that remain are view overrides, which win.
  const meshAppearance = React.useSyncExternalStore(
    subscribeToMeshAppearance,
    getMeshAppearanceSnapshot,
    getMeshAppearanceServerSnapshot,
  );
  const meshColor = meshColorProp ?? meshAppearance.meshColor;
  const matcapVariant = matcapVariantProp ?? meshAppearance.matcapVariant;
  const flatUseVertexColors = flatUseVertexColorsProp ?? meshAppearance.flatUseVertexColors;
  const xrayOpacity = xrayOpacityProp ?? meshAppearance.xrayOpacity;
  const heatmapMinAngle = heatmapMinAngleProp ?? meshAppearance.heatmapMinAngle;
  const heatmapMaxAngle = heatmapMaxAngleProp ?? meshAppearance.heatmapMaxAngle;
  const heatmapColors = heatmapColorsProp ?? meshAppearance.heatmapColors;
  const ambientIntensity = ambientIntensityProp ?? meshAppearance.ambientIntensity;
  const directionalIntensity = directionalIntensityProp ?? meshAppearance.directionalIntensity;
  const materialRoughness = materialRoughnessProp ?? meshAppearance.materialRoughness;
  const bakedAoIntensity = bakedAoIntensityProp ?? meshAppearance.bakedAoIntensity;
  // The cross-section clip lives outside React so a slider drag does not
  // re-render the page (and with it every panel) once per tick.
  const sceneClip = React.useSyncExternalStore(subscribeSceneClip, getSceneClip, getSceneClip);
  const supportSingleObjectFocus = React.useSyncExternalStore(
    subscribeSupportSingleObjectFocus,
    getSupportSingleObjectFocus,
    getSupportSingleObjectFocusServerSnapshot,
  );
  const clipLower = sceneClip.lower;
  const clipUpper = sceneClip.upper;
  const DROP_ANIMATION_DURATION_MS = 760;
  const selectedMarker = React.useMemo(() => {
    if (overlaySelectedIslandId == null || !islandMarkers) return null;
    return islandMarkers.find(m => m.id === overlaySelectedIslandId);
  }, [islandMarkers, overlaySelectedIslandId]);
  const LARGE_MODEL_BOUNCE_THRESHOLD_POLYS = 900_000;
  const LARGE_MODEL_DROP_DEFER_THRESHOLD_POLYS = 1_200_000;
  const BUILD_VOLUME_BOUNDS_EPS_MM = 0.01;
  const OUT_OF_BOUNDS_ROTATE_GRACE_MS = 320;

  React.useEffect(() => {
    if (mode !== 'prepare' || !activeModelIdProp) return;

    if (typeof window === 'undefined') {
      warmTransformGizmoGeometryCache();
      return;
    }

    const runWarmup = () => {
      warmTransformGizmoGeometryCache();
    };

    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(runWarmup);
      return () => window.cancelIdleCallback(idleId);
    }

    const timeoutId = window.setTimeout(runWarmup, 0);
    return () => window.clearTimeout(timeoutId);
  }, [activeModelIdProp, mode]);

  const supportPathfindingDebugState = React.useSyncExternalStore(
    subscribeToSupportPathfindingDebugState,
    getSupportPathfindingDebugState,
    getSupportPathfindingDebugState,
  );
  const frameStressSnap = React.useSyncExternalStore(
    subscribeFrameStress,
    getFrameStressSnapshot,
    getFrameStressSnapshot,
  );
  const supportPathfindingDebugLastTapMsRef = React.useRef<number>(0);
  const [showSupportPathfindingTuningSuggestions, setShowSupportPathfindingTuningSuggestions] = React.useState(false);

  const [isLightTheme, setIsLightTheme] = React.useState(() => {
    if (typeof window === 'undefined') return false;
    const html = document.documentElement;
    return (
      html.classList.contains('dragonfruit-light') ||
      html.getAttribute('data-theme') === 'light' ||
      (window.matchMedia('(prefers-color-scheme: light)').matches && !html.classList.contains('dragonfruit-dark'))
    );
  });
  React.useEffect(() => {
    const check = () => {
      const html = document.documentElement;
      setIsLightTheme(
        html.classList.contains('dragonfruit-light') ||
        html.getAttribute('data-theme') === 'light' ||
        (window.matchMedia('(prefers-color-scheme: light)').matches && !html.classList.contains('dragonfruit-dark')),
      );
    };
    const observer = new MutationObserver(check);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener('change', check);
    return () => { observer.disconnect(); mq.removeEventListener('change', check); };
  }, []);

  const cameraProjectionMode = React.useSyncExternalStore(
    subscribeToCameraProjectionSettings,
    () => getSavedCameraProjectionSettings().mode,
    () => DEFAULT_CAMERA_PROJECTION_SETTINGS.mode,
  );
  const perspectiveFov = React.useSyncExternalStore(
    subscribeToCameraFovSettings,
    () => getSavedCameraFovSettings().fov,
    () => DEFAULT_CAMERA_FOV_SETTINGS.fov,
  );
  const cameraFeelPreset = React.useSyncExternalStore(
    subscribeToCameraFeelSettings,
    () => getSavedCameraFeelSettings().preset,
    () => DEFAULT_CAMERA_FEEL_SETTINGS.preset,
  );
  const cameraOrbitPivot = React.useSyncExternalStore(
    subscribeToCameraOrbitPivotSettings,
    () => getSavedCameraOrbitPivotSettings().pivot,
    () => DEFAULT_CAMERA_ORBIT_PIVOT_SETTINGS.pivot,
  );
  const cameraTrackpadSettings = React.useSyncExternalStore(
    subscribeToCameraTrackpadSettings,
    () => getSavedCameraTrackpadSettings().primaryAction,
    () => DEFAULT_CAMERA_TRACKPAD_SETTINGS.primaryAction,
  );
  const cameraTrackpadModifierKey = React.useSyncExternalStore(
    subscribeToCameraTrackpadSettings,
    () => getSavedCameraTrackpadSettings().modifierKey,
    () => DEFAULT_CAMERA_TRACKPAD_SETTINGS.modifierKey,
  );
  const cameraTrackpadPanAcceleration = React.useSyncExternalStore(
    subscribeToCameraTrackpadSettings,
    () => getSavedCameraTrackpadSettings().panAcceleration,
    () => DEFAULT_CAMERA_TRACKPAD_SETTINGS.panAcceleration,
  );
  const cameraTrackpadOrbitAcceleration = React.useSyncExternalStore(
    subscribeToCameraTrackpadSettings,
    () => getSavedCameraTrackpadSettings().orbitAcceleration,
    () => DEFAULT_CAMERA_TRACKPAD_SETTINGS.orbitAcceleration,
  );
  const cameraTrackpadZoomAcceleration = React.useSyncExternalStore(
    subscribeToCameraTrackpadSettings,
    () => getSavedCameraTrackpadSettings().zoomAcceleration,
    () => DEFAULT_CAMERA_TRACKPAD_SETTINGS.zoomAcceleration,
  );

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const { isActive: isJointCreationActive } = useJointCreationState();
  /** Whether any placement mode is live. Derived, so no type is named here. */
  const supportCreationModeActive = Object.values(placementActive).some(Boolean);
  const isPlacementActive = supportCreationModeActive || isJointCreationActive;
  // The cross-section slider is a fixed 48px-wide strip; the view cube offsets
  // by its full extent so it never overlaps the strip.
  const nonPrintingViewCubeRightMargin = 48 + FLOATING_PANEL_RIGHT_INSET_PX + VIEW_CUBE_PANEL_GAP_PX + VIEW_CUBE_HALF_EXTENT_PX;

  const smoothingProcessing = React.useSyncExternalStore(
    subscribeToMeshSmoothingProcessingState,
    getMeshSmoothingProcessingState,
    getMeshSmoothingProcessingState,
  );

  const smoothingLoading = React.useSyncExternalStore(
    subscribeToMeshSmoothingLoadingState,
    getMeshSmoothingLoadingState,
    getMeshSmoothingLoadingState,
  );

  const supportStateForBounds = React.useSyncExternalStore(
    subscribeSupportState,
    getSupportSnapshot,
    getSupportSnapshot,
  );
  // The only support setting this canvas reads is the tip's contact diameter, and
  // a preset switch rewrites the whole settings object. Subscribing to the object
  // re-rendered this canvas - and the scene tree under it - for a field that may
  // not have moved; the snapshot is the number, so only a change to it does.
  const tipContactDiameterMm = React.useSyncExternalStore(
    subscribeToSettings,
    () => getSettings().tip.contactDiameterMm,
    () => getSettings().tip.contactDiameterMm,
  );
  const isLinux = useIsLinux();
  const sceneHoveredSupportId = useSceneHoveredSupportId();
  const [contactDiskHudInteractionActive, setContactDiskHudInteractionActive] = React.useState(() => isContactDiskHudInteractionActive());

  // Sync clip bounds to the module-level store so BranchPlacementController
  // (and other independent raycasters) can skip hits on clipped geometry.
  setClipBounds(clipLower, clipUpper);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleContactDiskHudInteractionChange = (event: Event) => {
      const detail = (event as CustomEvent<{ active?: boolean }>).detail;
      setContactDiskHudInteractionActive(!!detail?.active);
    };

    window.addEventListener('contact-disk-hud-interaction-change', handleContactDiskHudInteractionChange as EventListener);
    return () => {
      window.removeEventListener('contact-disk-hud-interaction-change', handleContactDiskHudInteractionChange as EventListener);
    };
  }, []);

  const raftSettingsForBounds = React.useSyncExternalStore(
    subscribeToRaftStore,
    getRaftSettings,
    getRaftSettings,
  );

  const models = React.useMemo<LoadedModel[]>(() => {
    if (modelsProp.length > 0) return modelsProp;

    if (geom?.geometry) {
      const fallbackColor = meshColor ?? '#a3a3a3';
      const visible = meshVisible ?? true;

      return [
        {
          id: 'legacy-model',
          name: 'Legacy Model',
          fileUrl: '',
          geometry: geom,
          transform: {
            position: new THREE.Vector3(0, 0, 0),
            rotation: new THREE.Euler(0, 0, 0),
            scale: new THREE.Vector3(1, 1, 1),
          },
          visible,
          color: fallbackColor,
          polygonCount: countTriangles(geom.geometry),
        },
      ];
    }

    return [];
  }, [geom, meshColor, meshVisible, modelsProp]);

  const modelById = React.useMemo(() => {
    const map = new Map<string, LoadedModel>();
    for (const model of models) {
      map.set(model.id, model);
    }
    return map;
  }, [models]);

  const meshRefs = React.useRef<Record<string, THREE.Group | null>>({});
  const actualMeshRefs = React.useRef<Record<string, THREE.Mesh | null>>({});
  const [meshGroupRefCallbacks] = React.useState(() => new Map<string, (node: THREE.Group | null) => void>());
  const [actualMeshRefCallbacks] = React.useState(() => new Map<string, (node: THREE.Mesh | null) => void>());
  const assignMeshGroupRef = React.useCallback((id: string, node: THREE.Group | null) => {
    meshRefs.current[id] = node;
  }, []);
  const assignActualMeshRef = React.useCallback((id: string, node: THREE.Mesh | null) => {
    actualMeshRefs.current[id] = node;
    setModelMesh(id, node);
  }, []);

  React.useEffect(() => {
    const modelIdSet = new Set(models.map((model) => model.id));
    for (const id of [...meshGroupRefCallbacks.keys()]) {
      if (!modelIdSet.has(id)) {
        meshGroupRefCallbacks.delete(id);
        delete meshRefs.current[id];
      }
    }
    for (const id of [...actualMeshRefCallbacks.keys()]) {
      if (!modelIdSet.has(id)) {
        actualMeshRefCallbacks.delete(id);
        delete actualMeshRefs.current[id];
      }
    }
  }, [actualMeshRefCallbacks, meshGroupRefCallbacks, models]);

  const alignLiveTransformToLift = React.useCallback((model: LoadedModel | null | undefined, candidate: ModelTransform | null) => {
    if (!model || !candidate) return candidate;
    return alignModelToLift(model, candidate, liftDistance);
  }, [liftDistance]);

  /**
   * The models standing on another bed, which are scenery: drawn dimmed, and answering no
   * pointer — the model, the supports under it and its raft. Selected models are not in
   * here: one dragged onto a bed that did not become the active one has to stay workable.
   */
  const plateSceneryModelIds = React.useMemo(
    () => sceneryModelIds({
      models,
      frames: plateFrames ?? [],
      activePlateId,
      plateCount: plates?.length ?? 0,
      selectedModelIds: selectedModelIds ?? [],
    }),
    [models, plateFrames, activePlateId, plates, selectedModelIds],
  );

  const supportColorsByModelId = React.useMemo(() => {
    const fallbackColor = meshColor ?? '#a3a3a3';
    const entries = models.map((model) => [model.id, model.color || fallbackColor] as const);
    return Object.fromEntries(entries);
  }, [meshColor, models]);

  const activeModelId = React.useMemo(() => {
    if (typeof activeModelIdProp === 'string') return activeModelIdProp;
    if (activeModelIdProp === null) return null;
    return models.length === 1 ? models[0].id : null;
  }, [activeModelIdProp, models]);

  const committedActiveModelId = React.useMemo(() => {
    if (typeof visualActiveModelId === 'string') return visualActiveModelId;
    if (visualActiveModelId === null && !activeModelId) return null;
    return activeModelId;
  }, [activeModelId, visualActiveModelId]);

  const colorActiveModelId = React.useMemo(() => committedActiveModelId, [committedActiveModelId]);

  const stressOverlayActive = mode === 'support'
    && frameStressSnap.overlayEnabled
    && Boolean(activeModelId);
  const activeStressReport = stressOverlayActive && activeModelId
    ? frameStressSnap.byModelId[activeModelId] ?? null
    : null;
  // The demand-side paint does not need a solved frame: an unsupported model is
  // exactly the case with no stress report to show.
  const activePrintabilityReport = stressOverlayActive && activeModelId
    ? frameStressSnap.printabilityByModelId[activeModelId] ?? null
    : null;

  const supportPlacementGuideActive = useSupportPlacementGuideActive();
  const [supportHelpEnabled, setSupportHelpEnabled] = React.useState(() => getSupportPlacementHelpEnabled());
  React.useEffect(() => subscribeSupportPlacementHelp(() => setSupportHelpEnabled(getSupportPlacementHelpEnabled())), []);

  const [isModelSelected, setIsModelSelected] = React.useState(true); // Track for gizmo visibility

  // Any active model should be treated as selected for highlight effects
  // across all modes (prepare/support/analysis/export).
  const effectiveModelSelected = isModelSelected || !!activeModelId;
  const [isGizmoDragging, setIsGizmoDragging] = React.useState(false);
  const [isGizmoRetargeting, setIsGizmoRetargeting] = React.useState(false);
  // True from the moment a Select-mode model is pressed until the pointer is
  // released. Drives the bounding-box corner cage, which appears on grab (before
  // any movement) rather than only once the model is actually moving.
  const [selectDragPressed, setSelectDragPressed] = React.useState(false);
  const [activeGizmoDragDescriptor, setActiveGizmoDragDescriptor] = React.useState<{
    operation: 'move' | 'rotate' | 'scale';
    axis?: 'x' | 'y' | 'z' | 'uniform';
    isUniform?: boolean;
  } | null>(null);
  const lastEndedGizmoOperationRef = React.useRef<'move' | 'rotate' | 'scale' | null>(null);
  const [outOfBoundsRotateGraceActive, setOutOfBoundsRotateGraceActive] = React.useState(false);
  const outOfBoundsRotateGraceTimeoutRef = React.useRef<number | null>(null);
  const [isPostGizmoInteractionGuardActive, setIsPostGizmoInteractionGuardActive] = React.useState(false);
  const postGizmoInteractionTimeoutRef = React.useRef<number | null>(null);
  const initialScaleRef = React.useRef<THREE.Vector3>(new THREE.Vector3(1, 1, 1));
  const gizmoTransformStartSnapshotRef = React.useRef<{
    modelId: string;
    operation: 'move' | 'rotate' | 'scale';
    before: ModelTransform;
  } | null>(null);
  const [gizmoGroupStartSnapshot, setGizmoGroupStartSnapshot] = React.useState<{
    operation: 'move' | 'rotate' | 'scale';
    activeModelId: string;
    pivot: THREE.Vector3;
    beforeByModelId: Record<string, ModelTransform>;
  } | null>(null);
  const liveDragTransformRef = React.useRef<ModelTransform | null>(null);
  const [liveDragTransformVersion, setLiveDragTransformVersion] = React.useState(0);

  // --- Live support group transform during gizmo drag ---
  const gizmoDragBeforeMatrixRef = React.useRef<THREE.Matrix4 | null>(null);
  const supportDragResetFallbackTimeoutRef = React.useRef<number | null>(null);
  const supportDragResetRafRef = React.useRef<number | null>(null);
  const supportDragResetSecondRafRef = React.useRef<number | null>(null);
  // Reusable work matrices to avoid GC pressure during drag
  const _dragWorkCurrent = React.useRef(new THREE.Matrix4());
  const _dragWorkInvBefore = React.useRef(new THREE.Matrix4());
  const _dragWorkPosition = React.useRef(new THREE.Vector3());
  // Move-drag Z lock (keeps non-Z drags on their original Z without per-drag geometry scans)
  const dragMoveLockZEnabledRef = React.useRef<boolean>(false);
  const dragMoveLockedZRef = React.useRef<number>(0);
  const modelDropOffsetsRef = React.useRef<Record<string, number>>({});

  const cancelPendingSupportDragResets = React.useCallback(() => {
    if (supportDragResetRafRef.current !== null) {
      cancelAnimationFrame(supportDragResetRafRef.current);
      supportDragResetRafRef.current = null;
    }

    if (supportDragResetSecondRafRef.current !== null) {
      cancelAnimationFrame(supportDragResetSecondRafRef.current);
      supportDragResetSecondRafRef.current = null;
    }

    if (supportDragResetFallbackTimeoutRef.current !== null) {
      window.clearTimeout(supportDragResetFallbackTimeoutRef.current);
      supportDragResetFallbackTimeoutRef.current = null;
    }
  }, []);

  const resetSupportDragGroupNow = React.useCallback(() => {
    const dragGroup = supportDragGroupRef?.current;
    if (dragGroup) {
      dragGroup.matrix.identity();
      assignFields(dragGroup, { matrixAutoUpdate: true });
    }
    gizmoDragBeforeMatrixRef.current = null;
  }, [supportDragGroupRef]);

  const scheduleSupportDragGroupReset = React.useCallback(() => {
    cancelPendingSupportDragResets();

    // Two-frame defer allows model/support committed transforms to land first,
    // then clears any leftover temporary drag matrix deterministically.
    supportDragResetRafRef.current = requestAnimationFrame(() => {
      supportDragResetSecondRafRef.current = requestAnimationFrame(() => {
        resetSupportDragGroupNow();
        supportDragResetSecondRafRef.current = null;
      });
      supportDragResetRafRef.current = null;
    });

    // Backstop in case RAF chain is interrupted.
    supportDragResetFallbackTimeoutRef.current = window.setTimeout(() => {
      resetSupportDragGroupNow();
      supportDragResetFallbackTimeoutRef.current = null;
    }, 180);
  }, [cancelPendingSupportDragResets, resetSupportDragGroupNow]);

  // Live transforms consumed per-frame by the cross-section stencil caps so
  // the cut surface follows the mesh during gizmo drags instead of snapping
  // into place on release. Mirrors liveDragTransformRef (active model) plus
  // the multi-selection preview transforms.
  const crossSectionLiveTransformsRef = React.useRef<Map<string, ModelTransform>>(new Map());

  const queueLiveDragTransform = React.useCallback((next: ModelTransform | null) => {
    liveDragTransformRef.current = next;
    if (next && activeModelId) {
      crossSectionLiveTransformsRef.current.set(activeModelId, next);
    } else if (!next) {
      crossSectionLiveTransformsRef.current.clear();
      // Scene objects are moved imperatively and this ref remains the source of
      // truth, so a drag needs no rerender to draw. The out-of-bounds test does:
      // it compares a box against the build volume, so it is judged when the
      // gesture ends. Bumping during the drag made the red volume and stripe
      // flicker under the model as it crossed the edge, which is noise; where the
      // model ends up is the thing worth reporting.
      setLiveDragTransformVersion((value) => value + 1);
    }
  }, [activeModelId]);

  const {
    effectiveHoldSupportDragDelta,
    armLocalBridge: armSupportDragDeltaBridge,
  } = useSupportDragDeltaBridge({
    holdSupportDragDelta,
    supportDragTransactionId,
    bridgeWindowMs: 360,
  });

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    cancelPendingSupportDragResets();

    if (isGizmoDragging) return;

    // Parent orchestrator (page.tsx) owns reset timing when transform-end
    // callback is provided, so we avoid an early duplicate reset here.
    if (onTransformEnd) return;

    // Defensive reset path for any missed/late gizmo end callback ordering.
    scheduleSupportDragGroupReset();

    return () => {
      cancelPendingSupportDragResets();
    };
  }, [cancelPendingSupportDragResets, isGizmoDragging, onTransformEnd, scheduleSupportDragGroupReset]);

  React.useEffect(() => {
    if (isGizmoDragging) return;
    queueLiveDragTransform(null);
  }, [isGizmoDragging, queueLiveDragTransform]);

  React.useEffect(() => {
    if (isGizmoDragging) return;
    if (activeGizmoDragDescriptor === null) return;
    setActiveGizmoDragDescriptor(null);
  }, [activeGizmoDragDescriptor, isGizmoDragging]);

  React.useEffect(() => {
    // Hard reset transient drag caches whenever selection target changes.
    // This prevents stale live transforms from the previous model from being
    // reused after delete/import/undo flows.
    liveDragTransformRef.current = null;
    crossSectionLiveTransformsRef.current.clear();
    setLiveDragTransformVersion((value) => value + 1);
    setIsGizmoDragging(false);
    setIsGizmoRetargeting(false);
    gizmoTransformStartSnapshotRef.current = null;
    setActiveGizmoDragDescriptor(null);
    setGizmoGroupStartSnapshot(null);
  }, [activeModelId]);

  React.useEffect(() => {
    if (historyTransformResyncToken <= 0) return;

    // History apply (undo/redo) must always win over any stale live drag refs.
    // Clear all transient gizmo/live state so rendering falls back to store data.
    cancelPendingSupportDragResets();
    liveDragTransformRef.current = null;
    crossSectionLiveTransformsRef.current.clear();
    setLiveDragTransformVersion((value) => value + 1);
    gizmoTransformStartSnapshotRef.current = null;
    setActiveGizmoDragDescriptor(null);
    setGizmoGroupStartSnapshot(null);
    setIsGizmoDragging(false);
    resetSupportDragGroupNow();
  }, [
    setActiveGizmoDragDescriptor,
    cancelPendingSupportDragResets,
    historyTransformResyncToken,
    resetSupportDragGroupNow,
  ]);

  React.useEffect(() => {
    const liveTransforms = crossSectionLiveTransformsRef.current;
    return () => {
      liveDragTransformRef.current = null;
      liveTransforms.clear();
    };
  }, []);

  const startOutOfBoundsRotateGrace = React.useCallback(() => {
    setOutOfBoundsRotateGraceActive(true);

    if (typeof window === 'undefined') return;
    if (outOfBoundsRotateGraceTimeoutRef.current !== null) {
      window.clearTimeout(outOfBoundsRotateGraceTimeoutRef.current);
    }

    outOfBoundsRotateGraceTimeoutRef.current = window.setTimeout(() => {
      setOutOfBoundsRotateGraceActive(false);
      outOfBoundsRotateGraceTimeoutRef.current = null;
    }, OUT_OF_BOUNDS_ROTATE_GRACE_MS);
  }, [OUT_OF_BOUNDS_ROTATE_GRACE_MS]);

  React.useEffect(() => {
    return () => {
      if (typeof window === 'undefined') return;
      if (outOfBoundsRotateGraceTimeoutRef.current !== null) {
        window.clearTimeout(outOfBoundsRotateGraceTimeoutRef.current);
      }
    };
  }, []);

  const cameraRef = React.useRef<THREE.Camera | null>(null);
  const rendererRef = React.useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = React.useRef<THREE.Scene | null>(null);
  const buildVolumeBoundsOverlayRef = React.useRef<THREE.Group | null>(null);
  const orbitControlsRef = React.useRef<PivotOrbitControlsHandle | null>(null);
  const suppressNextCanvasClickRef = React.useRef(false);
  const orbitChangeRafRef = React.useRef<number | null>(null);
  const orbitChangeQueuedRef = React.useRef(false);
  const orbitInteractionActiveRef = React.useRef(false);
  const orbitInteractionMovedRef = React.useRef(false);
  const wheelZoomEndTimeoutRef = React.useRef<number | null>(null);
  const wheelZoomInteractionActiveRef = React.useRef(false);
  const trackpadGestureEndTimeoutRef = React.useRef<number | null>(null);
  const trackpadGestureActionRef = React.useRef<TrackpadGestureAction | null>(null);
  // Where a trackpad gesture wants the camera, and when it last asked. The
  // camera is eased onto the pose by `TrackpadGesturePoseApplier`, which owns
  // the pose's lifetime off `trackpadPoseLastEventAtRef` — not off the orbit
  // interaction, which can end in the middle of a gesture.
  const trackpadPoseRef = React.useRef<TrackpadGesturePose | null>(null);
  const trackpadPoseLastEventAtRef = React.useRef(0);
  // Where a wheel zoom wants the camera, and when it last asked. Same contract as
  // the trackpad pose: `WheelZoomPoseApplier` owns the lifetime, and the wheel
  // handler only ever folds events into the pose instead of moving the camera.
  const wheelZoomPoseRef = React.useRef<WheelZoomPose | null>(null);
  const wheelZoomPoseLastEventAtRef = React.useRef(0);
  // One classifier for both wheel handlers: they see the same events, and its
  // verdict is only stable if it watches the whole stream.
  const wheelDeviceClassifierRef = React.useRef(createWheelDeviceClassifier());
  const navigationResumeDelayRef = React.useRef(0);
  const benchmarkRunIdRef = React.useRef<string | null>(null);
  const [isOrbitInteracting, setIsOrbitInteracting] = React.useState(false);
  const [isOrbitRotating, setIsOrbitRotating] = React.useState(false);
  const [isWheelZoomInteracting, setIsWheelZoomInteracting] = React.useState(false);
  const [interactionResetNonce, setInteractionResetNonce] = React.useState(0);
  const [canvasRecoveryNonce, setCanvasRecoveryNonce] = React.useState(0);
  const [frozenViewportDataUrl, setFrozenViewportDataUrl] = React.useState<string | null>(null);
  const freezeCaptureArmedRef = React.useRef(false);
  const [spaceMouseNavigationActive, setSpaceMouseNavigationActive] = React.useState(false);
  const [supportGizmoInteractionActive, setSupportGizmoInteractionActive] = React.useState(false);
  const supportGizmoInteractionTimeoutRef = React.useRef<number | null>(null);
  const webGlRecoveryTimeoutRef = React.useRef<number | null>(null);
  const useReactOrbitInteractionState = !(mode === 'prepare' && transformMode === 'transform');
    const isOrbitInRotateState = React.useCallback(() => {
      if (trackpadGestureActionRef.current != null) {
        return trackpadGestureActionRef.current === 'orbit';
      }
      const orbitControls = orbitControlsRef.current as unknown as { state?: number } | null;
      const state = orbitControls?.state;
      // OrbitControls internal states:
      // ROTATE=0, DOLLY=1, PAN=2, TOUCH_ROTATE=3, TOUCH_PAN=4,
      // TOUCH_DOLLY_PAN=5, TOUCH_DOLLY_ROTATE=6.
      // We only want to hide on explicit pan modes.
      if (state == null) return true;
      return state !== 2 && state !== 4 && state !== 5;
    }, []);

  // When the native 3DxWare/navlib bridge is driving the camera, the Gamepad-API
  // SpaceMouseController is unmounted entirely so the two never fight over the
  // same physical puck.
  const nativeSpaceMouseActive = React.useSyncExternalStore(
    subscribeNativeSpaceMouseActive,
    getNativeSpaceMouseActive,
    getNativeSpaceMouseActive,
  );
  const activeBuildVolumeSettings = view3dSettings ?? DEFAULT_VIEW3D_SETTINGS;

  /** One plate's build volume in its own frame, before the cascade offset. */
  const plateLocal = React.useMemo(() => plateLocalRect({
    widthMm: activeBuildVolumeSettings.widthMm,
    depthMm: activeBuildVolumeSettings.depthMm,
    originMode: activeBuildVolumeSettings.originMode,
  }), [activeBuildVolumeSettings.depthMm, activeBuildVolumeSettings.originMode, activeBuildVolumeSettings.widthMm]);

  // The plate's footprint, for cursor-orbit pivots that land on empty space.
  const platePivotBounds = React.useMemo<PlatePivotBounds>(() => {
    const { minX, maxX, minY, maxY } = plateLocal;
    return { minX, maxX, minY, maxY };
  }, [plateLocal]);

  /** Where the active plate is in the world. No frames means one plate at the origin. */
  const activePlateFrame = React.useMemo(
    () => plateFrameFor({ frames: plateFrames ?? [], plateId: activePlateId }),
    [plateFrames, activePlateId],
  );

  const buildVolumeCenterTarget = React.useMemo(() => {
    const centerZ = activeBuildVolumeSettings.maxZMm * 0.5;
    return new THREE.Vector3(
      plateLocal.centerX + (activePlateFrame?.dxMm ?? 0),
      plateLocal.centerY + (activePlateFrame?.dyMm ?? 0),
      centerZ,
    );
  }, [
    activeBuildVolumeSettings.maxZMm,
    plateLocal,
    activePlateFrame?.dxMm,
    activePlateFrame?.dyMm,
  ]);

  const { defaultCamera, orbitTarget, setOrbitTargetFromPoint, introBoundsSnapshot, cameraIntroRunId, cameraHomeResetRunId, resetCameraHome } =
    useStlLoadCameraIntro(models, buildVolumeCenterTarget, { deferIntro: deferCameraIntro });
  const [cameraIntroCompletedRunId, setCameraIntroCompletedRunId] = React.useState(0);
  /**
   * Where a plate pan looks: the middle of that bed, on the bed's own plane. The build
   * volume's centre sits half way up the volume, and pivoting there leaves the plate low
   * in the view — fine for Home, which is framing the volume, not for moving to a bed.
   */
  const plateViewTarget = React.useMemo(() => new THREE.Vector3(
    plateLocal.centerX + (activePlateFrame?.dxMm ?? 0),
    plateLocal.centerY + (activePlateFrame?.dyMm ?? 0),
    0,
  ), [plateLocal, activePlateFrame?.dxMm, activePlateFrame?.dyMm]);

  /** What the camera controller needs to pan to the plate that was just picked. */
  const plateFocus = React.useMemo(
    () => ({ runId: plateViewRunId ?? 0, center: plateViewTarget }),
    [plateViewRunId, plateViewTarget],
  );
  const [cameraHomeResetCompletedRunId, setCameraHomeResetCompletedRunId] = React.useState(0);

  const lastHoveredModelPointRef = React.useRef<THREE.Vector3 | null>(null);
  const [hoveredMeshModelId, setHoveredMeshModelId] = React.useState<string | null>(null);
  const hoveredMeshModelIdRef = React.useRef<string | null>(null);
  const hoverModelRafRef = React.useRef<number | null>(null);
  const pendingHoverModelIdRef = React.useRef<string | null>(null);
  const lastHoverModelAppliedAtRef = React.useRef(0);
  const [hoveredRaftModelId, setHoveredRaftModelId] = React.useState<string | null>(null);
  const [hoveredSupportPointerModelId, setHoveredSupportPointerModelId] = React.useState<string | null>(null);
  const modelPickerEnabled = mode !== 'printing';
  const hoveredSupportModelIdFromStore = React.useMemo(() => {
    if (!modelPickerEnabled) return null;
    const category = supportStateForBounds.hoveredCategory;
    if (category !== 'support' && category !== 'contactDisk' && category !== 'segment' && category !== 'joint' && category !== 'knot') {
      return null;
    }
    return getModelIdForSupportEntityId(supportStateForBounds.hoveredId);
  }, [modelPickerEnabled, supportStateForBounds.hoveredCategory, supportStateForBounds.hoveredId]);
  const hoveredSupportModelId = hoveredSupportPointerModelId ?? hoveredSupportModelIdFromStore;
  const hoveredModelId = React.useMemo(
    () => (modelPickerEnabled ? (hoveredMeshModelId ?? hoveredRaftModelId ?? hoveredSupportModelId) : null),
    [hoveredMeshModelId, hoveredRaftModelId, hoveredSupportModelId, modelPickerEnabled],
  );
  /**
   * The hover used by the footprint border. Mounting a border builds its raft
   * footprint and schedules a silhouette; doing that for every model a fast
   * sweep crosses is the churn, so the border follows a pointer that has settled
   * for a moment instead of the raw hover.
   */
  const [settledHoveredModelId, setSettledHoveredModelId] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (hoveredModelId === null) {
      setSettledHoveredModelId(null);
      return;
    }
    const timer = window.setTimeout(() => setSettledHoveredModelId(hoveredModelId), 140);
    return () => window.clearTimeout(timer);
  }, [hoveredModelId]);

  const onModelHoverPointChange = React.useCallback((point: THREE.Vector3 | null) => {
    lastHoveredModelPointRef.current = point;
  }, []);
  React.useEffect(() => {
    hoveredMeshModelIdRef.current = hoveredMeshModelId;
  }, [hoveredMeshModelId]);

  React.useEffect(() => {
    return () => {
      if (hoverModelRafRef.current !== null) {
        window.clearTimeout(hoverModelRafRef.current);
        hoverModelRafRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    if (!supportGizmoInteractionActive) return;

    pendingHoverModelIdRef.current = null;
    if (hoverModelRafRef.current !== null) {
      window.clearTimeout(hoverModelRafRef.current);
      hoverModelRafRef.current = null;
    }

    setHoveredMeshModelId((prev) => (prev === null ? prev : null));
    setHoveredRaftModelId((prev) => (prev === null ? prev : null));
    setHoveredSupportPointerModelId((prev) => (prev === null ? prev : null));
    emitImmediateModelHover(null);
  }, [supportGizmoInteractionActive]);

  React.useEffect(() => {
    if (modelPickerEnabled) return;

    pendingHoverModelIdRef.current = null;
    if (hoverModelRafRef.current !== null) {
      window.clearTimeout(hoverModelRafRef.current);
      hoverModelRafRef.current = null;
    }

    setHoveredMeshModelId((prev) => (prev === null ? prev : null));
    setHoveredRaftModelId((prev) => (prev === null ? prev : null));
    setHoveredSupportPointerModelId((prev) => (prev === null ? prev : null));
    emitImmediateModelHover(null);
  }, [modelPickerEnabled]);

  // Hover changes at most once per `HOVER_MODEL_MIN_INTERVAL_MS`, with the first
  // change applied immediately and the last one trailing. A sweep across twenty
  // models used to set this state on every frame; each set re-renders the whole
  // canvas (and its support/raft layers) and remounts the hovered footprint
  // border, which is what a fast sweep paid for.
  const applyHoveredModel = React.useCallback((nextId: string | null) => {
    lastHoverModelAppliedAtRef.current = performance.now();
    hoveredMeshModelIdRef.current = nextId;
    setHoveredMeshModelId((prev) => (prev === nextId ? prev : nextId));
    if (nextId) {
      setHoveredRaftModelId((prev) => (prev === null ? prev : null));
      setHoveredSupportPointerModelId((prev) => (prev === null ? prev : null));
    }
  }, []);

  const onModelHoverModelChange = React.useCallback((id: string | null) => {
    if (!modelPickerEnabled) {
      pendingHoverModelIdRef.current = null;
      if (hoverModelRafRef.current !== null) {
        window.clearTimeout(hoverModelRafRef.current);
        hoverModelRafRef.current = null;
      }
      applyHoveredModel(null);
      setHoveredRaftModelId((prev) => (prev === null ? prev : null));
      setHoveredSupportPointerModelId((prev) => (prev === null ? prev : null));
      return;
    }

    const nextId = id ?? null;
    if (nextId === null) {
      pendingHoverModelIdRef.current = null;
      if (hoverModelRafRef.current !== null) {
        window.clearTimeout(hoverModelRafRef.current);
        hoverModelRafRef.current = null;
      }
      applyHoveredModel(null);
      return;
    }

    const elapsed = performance.now() - lastHoverModelAppliedAtRef.current;
    if (elapsed >= HOVER_MODEL_MIN_INTERVAL_MS) {
      pendingHoverModelIdRef.current = null;
      if (hoverModelRafRef.current !== null) {
        window.clearTimeout(hoverModelRafRef.current);
        hoverModelRafRef.current = null;
      }
      applyHoveredModel(nextId);
      return;
    }

    pendingHoverModelIdRef.current = nextId;
    if (hoverModelRafRef.current !== null) return;
    hoverModelRafRef.current = window.setTimeout(() => {
      hoverModelRafRef.current = null;
      const pending = pendingHoverModelIdRef.current;
      pendingHoverModelIdRef.current = null;
      applyHoveredModel(pending);
    }, HOVER_MODEL_MIN_INTERVAL_MS - elapsed);
  }, [applyHoveredModel, modelPickerEnabled]);

  React.useEffect(() => {
    const handleModelPointerHoverImmediate = (event: Event) => {
      if (!modelPickerEnabled) return;
      const customEvent = event as CustomEvent<{ modelId?: string | null }>;
      const modelId = customEvent.detail?.modelId ?? null;
      onModelHoverModelChange(modelId);
    };

    const handleSupportRaftModelPointerHover = (event: Event) => {
      if (!modelPickerEnabled) return;
      const customEvent = event as CustomEvent<{ modelId?: string | null; category?: string | null }>;
      const category = customEvent.detail?.category;
      if (category === 'raft') {
        const modelId = customEvent.detail?.modelId ?? null;
        if (modelId) {
          pendingHoverModelIdRef.current = null;
          if (hoverModelRafRef.current !== null) {
            window.clearTimeout(hoverModelRafRef.current);
            hoverModelRafRef.current = null;
          }
          setHoveredMeshModelId((prev) => (prev === null ? prev : null));
          setHoveredSupportPointerModelId((prev) => (prev === null ? prev : null));
        }
        if (modelId) {
          setHoveredRaftModelId((prev) => (prev === modelId ? prev : modelId));
        } else {
          setHoveredRaftModelId((prev) => (prev === null ? prev : null));
        }
        return;
      }

      if (category === 'support') {
        const modelId = customEvent.detail?.modelId ?? null;
        if (modelId) {
          pendingHoverModelIdRef.current = null;
          if (hoverModelRafRef.current !== null) {
            window.clearTimeout(hoverModelRafRef.current);
            hoverModelRafRef.current = null;
          }
          setHoveredMeshModelId((prev) => (prev === null ? prev : null));
          setHoveredRaftModelId((prev) => (prev === null ? prev : null));
        }
        if (modelId) {
          setHoveredSupportPointerModelId((prev) => (prev === modelId ? prev : modelId));
        } else {
          setHoveredSupportPointerModelId((prev) => (prev === null ? prev : null));
        }
      }
    };

    window.addEventListener('model-pointer-hover-immediate', handleModelPointerHoverImmediate as EventListener);
    window.addEventListener('support-raft-model-pointer-hover', handleSupportRaftModelPointerHover as EventListener);

    return () => {
      window.removeEventListener('model-pointer-hover-immediate', handleModelPointerHoverImmediate as EventListener);
      window.removeEventListener('support-raft-model-pointer-hover', handleSupportRaftModelPointerHover as EventListener);
    };
  }, [modelPickerEnabled, onModelHoverModelChange]);

  // Clicking a model in the viewport must tint it on the next frame, not after
  // the page has re-rendered around the new selection. The meshes subscribe to
  // the optimistic id themselves, while the selection update that every panel
  // reads is a transition, so the browser can paint the tint before that render
  // runs. Cleared as soon as the real selection lands (or after the store's
  // fallback timeout if the plate refuses it), so it never becomes a second
  // source of truth.
  // The selection at click time, so a same-contents array (the store's own
  // normalisation rewrites one during the transition) cannot be mistaken for
  // the real selection and clear the hint early.
  const selectionAtOptimisticRef = React.useRef<readonly string[] | null>(null);
  const selectedModelIdsRef = React.useRef<readonly string[]>(selectedModelIds ?? []);
  selectedModelIdsRef.current = selectedModelIds ?? [];

  React.useEffect(() => {
    const optimisticId = getOptimisticSelectedModelId();
    if (!optimisticId) return;
    if (selectedModelIds?.length === 1 && selectedModelIds[0] === optimisticId) {
      selectionAtOptimisticRef.current = null;
      setOptimisticSelectedModelId(null);
      return;
    }
    const previous = selectionAtOptimisticRef.current;
    const unchanged = previous !== null
      && previous.length === (selectedModelIds?.length ?? 0)
      && previous.every((id, index) => id === selectedModelIds?.[index]);
    if (unchanged) return;
    // A different selection landed: it owns the tint now.
    selectionAtOptimisticRef.current = null;
    setOptimisticSelectedModelId(null);
  }, [selectedModelIds]);

  const selectModelFromScene = React.useCallback((modelId: string | null, options?: { selectionMode?: 'single' | 'toggle' | 'add' }) => {
    if (!onActiveModelChange) return;
    const selectionMode = options?.selectionMode ?? 'single';
    if (modelId && selectionMode === 'single' && !isModelPlateLocked?.(modelId)) {
      selectionAtOptimisticRef.current = selectedModelIdsRef.current;
      setOptimisticSelectedModelId(modelId);
      React.startTransition(() => onActiveModelChange(modelId, options));
      return;
    }
    if (!modelId) setOptimisticSelectedModelId(null);
    onActiveModelChange(modelId, options);
  }, [isModelPlateLocked, onActiveModelChange]);

  const selectModelFromPointerHit = React.useCallback((modelId: string | null | undefined) => {
    if (mode !== 'prepare') return;
    if (!modelId || !onActiveModelChange) return;
    // A press on the transformed model belongs to its gizmo, as on the model mesh.
    if (transformMode === 'transform' && modelId === activeModelId) return;

    selectModelFromScene(modelId);
    window.__modelClickGuardUntil = performance.now() + 48;
    window.dispatchEvent(new CustomEvent('model-clicked', { detail: { modelId } }));
    window.__modelClickedThisFrame = true;
    window.setTimeout(() => {
      window.__modelClickedThisFrame = false;
    }, 0);
  }, [activeModelId, mode, onActiveModelChange, selectModelFromScene, transformMode]);

  React.useEffect(() => {
    const handleSupportModelPointerSelect = (event: Event) => {
      const customEvent = event as CustomEvent<{ modelId?: string | null }>;
      const modelId = customEvent.detail?.modelId;
      selectModelFromPointerHit(modelId ?? null);
    };

    window.addEventListener('support-model-pointer-select', handleSupportModelPointerSelect as EventListener);

    return () => {
      window.removeEventListener('support-model-pointer-select', handleSupportModelPointerSelect as EventListener);
    };
  }, [selectModelFromPointerHit]);

  const { smoothingBrushState, onSmoothingGeometryActivate } = useMeshSmoothingSceneBindings({
    mode,
    transformMode,
    containerRef,
  });
  useSupportBlockerSceneBindings({ mode, transformMode });
  const blockerStrokeActive = React.useSyncExternalStore(
    subscribeSupportBlockers,
    isSupportBlockerStrokeActive,
    isSupportBlockerStrokeActive,
  );

  const [isCameraBelowBuildPlate, setIsCameraBelowBuildPlate] = React.useState(false);
  const [isCameraFocusTransitionActive, setCameraFocusTransitionActive] = React.useState(false);
  const [buildPlateOpacity, setBuildPlateOpacity] = React.useState(1);
  const [outOfBoundsStripeColor, setOutOfBoundsStripeColor] = React.useState<string>('#b6ff2e');
  const [gizmoColors, setGizmoColors] = React.useState({
    face: '#1f2937',
    text: '#f8fafc',
    accent: '#baf72e',
    chip: '#20242c',
    chipBorder: '#3a3f4b',
  });
    // Orientation labels are resolved out here, in the React tree, and handed to
  // the 3D helpers as props — those live inside the r3f reconciler, where the
  // i18n provider is not in scope. "Front" is shared with the build plate's
  // front-edge marker so both always read the same word.
  // The plate-name editor lives inside the r3f reconciler too, so its strings are
  // resolved here for the same reason as the orientation labels above.
  const plateNamePlaceholder = _(msg({ message: 'Plate 1', comment: 'What the build plate\'s name widget shows while the plate has no name of its own, including after the plate is cleared or a new scene is started. The number is the plate\'s, plural forms come later with multiple plates.' }));
  const plateNameEditTitle = _(msg({ message: 'Rename build plate', comment: "Tooltip on the pencil beside the build plate's name." }));
  const plateNameEmptyTitle = _(msg({ message: 'Give this build plate a name', comment: "Tooltip on the build plate's name widget while it is still unnamed." }));
  const addPlateLabel = _(msg({ message: 'Add plate', comment: 'Accessible name of the button beside the build plate that will add another plate. Inert for now, so it reads as unavailable to a screen reader too.' }));
  const addPlateComingSoonTitle = _(msg({ message: 'Coming Soon!', comment: 'Hover text on the add-plate button beside the build plate. The app has one plate for now, so the button says so instead of doing nothing.' }));

  /**
   * What the canvas draws: one entry per plate, at its place in the cascade.
   * Undefined for a caller with no plate list, which keeps the single-plate path
   * exactly as it was.
   */
  /**
   * Where each model stands, once per render: which plate's models answer the
   * pointer, and which are drawn dimmed because they stand on another bed. The
   * colour is multiplied rather than made transparent, so a dimmed model still
   * reads as solid and does not sort against the ones behind it.
   */
  const modelPlateStates = React.useMemo(() => {
    const states = new Map<string, { scope: PlateScope; dimmedColor?: string }>();
    for (const model of models ?? []) {
      const scope = modelPlateScope({
        position: model.transform.position,
        frames: plateFrames ?? [],
        activePlateId,
        plateCount: plates?.length ?? 0,
      });
      states.set(model.id, scope === 'other'
        ? {
            scope,
            dimmedColor: new THREE.Color(model.color || meshColor || '#c8c8ce')
              .multiplyScalar(SCENERY_DIM)
              .getStyle(),
          }
        : { scope });
    }
    return states;
  }, [models, meshColor, plateFrames, activePlateId, plates]);

  /** A model on another bed is not what F should frame while you work on this one. */
  const isModelFocusable = React.useCallback(
    (model: LoadedModel) => modelPlateStates.get(model.id)?.scope !== 'other',
    [modelPlateStates],
  );

  /**
   * Where the next bed would go: one cascade step out from the last plate, at the
   * same footprint. Null without a plate list, which is the single-plate path.
   */
  const nextPlateFrame = React.useMemo(() => {
    if (!plateFrames || plateFrames.length === 0) return null;
    // The ghost is the plate this scene would have next, so the grid is numbered
    // against one more plate than there is: that is where it will actually land.
    const [next] = appendedPlateSlots({
      plates: plateFrames,
      count: 1,
      footprint: activeBuildVolumeSettings,
      ordering: plateOrdering,
    });
    return next ?? null;
  }, [activeBuildVolumeSettings, plateFrames, plateOrdering]);

  const plateLayers = React.useMemo(() => {
    if (!plates || plates.length === 0 || !plateFrames || plateFrames.length === 0) return undefined;
    const layers = plates.map((plate, index) => {
      const frame = plateFrames.find((candidate) => candidate.id === plate.id) ?? plateFrames[index];
      const populated = (models ?? []).some((model) => {
        const { x, y } = model.transform.position;
        return frame != null
          && x >= frame.minX && x <= frame.maxX
          && y >= frame.minY && y <= frame.maxY;
      });
      return {
        id: plate.id,
        name: plate.name,
        placeholder: plateNumberPlaceholder(index + 1, _),
        dxMm: frame?.dxMm ?? 0,
        dyMm: frame?.dyMm ?? 0,
        isActive: plate.id === activePlateId,
        populated,
      };
    });

    // The export workspace shows what is being exported, and nothing is exported from an
    // empty bed: the beds that hold nothing are not drawn there, along with the buttons that
    // hang off them. Every other workspace keeps them, because a bed is where a model goes.
    return mode === 'export' ? layers.filter((layer) => layer.populated) : layers;
  }, [plates, plateFrames, activePlateId, _, mode, models]);
  const plateLockTitle = _(msg({ message: 'Lock build plate', comment: 'Tooltip on the lock button beside the build plate while it is unlocked. Locking refuses new meshes and moves of the models already on the plate.' }));
  const plateUnlockTitle = _(msg({ message: 'Unlock build plate', comment: 'Tooltip on the lock button beside the build plate while it is locked.' }));
  const defaultPlateClearTitle = _(msg({ message: 'Clear build plate', comment: 'Tooltip on the bin beside the build plate, which removes every model on it. Undo brings them back.' }));
  const clearTitle = plateClearTitle ?? defaultPlateClearTitle;
  const plateClearDisabledTitle = _(msg({ message: 'Unlock the plate to clear it', comment: 'Tooltip on the bin beside the build plate while the plate is locked, which is why it is disabled.' }));
  const plateArrangeTitle = _(msg({ message: 'Auto arrange the plate', comment: 'Tooltip on the arrange button beside the build plate. Runs the standard arrange across every model, 1mm apart, with Z-rotation allowed.' }));
  const plateArrangeDisabledTitle = _(msg({ message: 'Unlock the plate to arrange it', comment: 'Tooltip on the arrange button beside the build plate while the plate is locked, which is why it is disabled.' }));
  const frontFaceLabel = _(msg({ message: 'Front', comment: 'Orientation label, rendered uppercase on the view cube and on the build plate\'s front edge. Keep it as short as possible — long words are auto-shrunk to fit and become hard to read.' }));
  // Face order is fixed by the box geometry: +X, -X, +Y, -Y, +Z, -Z.
  const gizmoFaceLabels = React.useMemo(() => ([
    frontFaceLabel,
    _(msg({ message: 'Back', comment: 'View cube face (the side opposite Front), rendered uppercase inside a small 3D cube. Keep it as short as possible.' })),
    _(msg({ message: 'Right', comment: 'View cube face, rendered uppercase inside a small 3D cube. Keep it as short as possible.' })),
    _(msg({ message: 'Left', comment: 'View cube face, rendered uppercase inside a small 3D cube. Keep it as short as possible.' })),
    _(msg({ message: 'Top', comment: 'View cube face (seen from above), rendered uppercase inside a small 3D cube. Keep it as short as possible.' })),
    _(msg({ message: 'Bottom', comment: 'View cube face (seen from below), rendered uppercase inside a small 3D cube. Keep it as short as possible.' })),
  ]), [_, frontFaceLabel]);
  const hoverTintColor = hoverColor ?? '#ec2a77';
  const selectedTintColor = selectionColor ?? '#ec2a77';
  const likelySupportGeometryTintColor = '#c8752a';
  const selectedBodyIndicesByModel = React.useMemo(() => {
    const byModel = new Map<string, number[]>();
    for (const entry of selectedBodies ?? []) {
      const list = byModel.get(entry.modelId);
      if (list) list.push(entry.bodyIndex);
      else byModel.set(entry.modelId, [entry.bodyIndex]);
    }
    return byModel;
  }, [selectedBodies]);

  // One walk per state change, keyed by model, so the per-model bounds callback
  // below does not re-walk every collection for every model.
  //
  // Keyed on the collections the walk reads, not on the snapshot: the snapshot's
  // identity changes on any store write, including the ones a model selection
  // makes, and a new identity here poisoned the per-model bounds cache below -
  // which re-ran the raft's polygon booleans for every model, ~120 ms of blocking
  // work on a click in a production build.
  const raftBaseCirclesCacheRef = React.useRef<{
    refs: readonly unknown[];
    byModel: RaftBaseCirclesByModel;
  } | null>(null);

  const raftBaseCirclesByModelKey = React.useMemo(() => {
    const refs = raftFootprintSourceRefs(supportStateForBounds);
    const cached = raftBaseCirclesCacheRef.current;
    if (cached && sameCollectionRefs(cached.refs, refs)) return cached.byModel;
    const byModel = collectRaftBaseCirclesByModel(supportStateForBounds, {
      fallbackModelKey: RAFT_UNASSIGNED_MODEL_KEY,
    });
    raftBaseCirclesCacheRef.current = { refs, byModel };
    return byModel;
  }, [supportStateForBounds]);

  /**
   * A model's support-and-raft extent, kept per model until the supports or the
   * raft settings change.
   *
   * Nothing in it depends on a model's transform, but its callers do: the scene's
   * per-model bounds are rebuilt whenever the active transform moves, which a
   * selection does. Recomputing the extent then re-ran the raft's polygon
   * booleans (Clipper) for all 17 models, measured at 215 ms of blocking long
   * tasks on a click in a production build. Keyed on the collections, a selection
   * finds every entry already there.
   */
  /** The index the bounds cache was filled from: the comparison base. */
  const supportBoundsCacheRef = React.useRef<{
    settings: unknown;
    index: SupportModelIndex;
    byModel: Map<string, THREE.Box3 | null>;
  } | null>(null);
  /**
   * Model keys the plate's bounds cache is allowed to reuse.
   *
   * Compared against the index the cache was filled from, not the latest
   * transition: two state changes can pass while the cache is skipped (a drag
   * returns early), and a transition-local set would then miss the model that
   * moved in the change nobody recomputed.
   */
  const supportBoundsChangeRef = React.useRef<{
    from: SupportModelIndex;
    to: SupportModelIndex;
    changed: Set<string>;
  } | null>(null);

  const changedModelsSince = React.useCallback((from: SupportModelIndex, to: SupportModelIndex): Set<string> => {
    if (from === to) return EMPTY_SUPPORT_MODELS;
    const cached = supportBoundsChangeRef.current;
    if (cached && cached.from === from && cached.to === to) return cached.changed;
    const changed = changedSupportModels(from, to);
    supportBoundsChangeRef.current = { from, to, changed };
    return changed;
  }, []);

  const supportBoundsIndex = React.useMemo(
    () => getSupportModelIndex(supportStateForBounds as unknown as Record<string, unknown>),
    [supportStateForBounds],
  );

  const computeSupportAndRaftWorldBoundsUncached = React.useCallback((modelId: string): THREE.Box3 | null => {
    const perfStart = perfMark();
    return withCleanup(() => {
    const bounds = new THREE.Box3();
    let hasAny = false;
    const BUILD_PLATE_Z = 0;

    const expandByRadius = (pos: { x: number; y: number; z: number } | THREE.Vector3, radiusMm: number) => {
      const p = pos instanceof THREE.Vector3 ? pos : new THREE.Vector3(pos.x, pos.y, pos.z);
      const r = Math.max(0, radiusMm);
      bounds.expandByPoint(new THREE.Vector3(p.x - r, p.y - r, Math.max(BUILD_PLATE_Z, p.z - r)));
      bounds.expandByPoint(new THREE.Vector3(p.x + r, p.y + r, p.z + r));
      hasAny = true;
    };

    const rootsForModel = supportBoundsIndex.rootsByModel.get(modelId) ?? EMPTY_SUPPORT_ENTITIES;
    for (const root of rootsForModel) {
      const rootRadius = Math.max(0.001, (root.diameter as number) / 2);
      const rootBase = (root.transform as { pos: { x: number; y: number; z: number } }).pos;
      const rootTop = {
        x: rootBase.x,
        y: rootBase.y,
        z: rootBase.z + Math.max(0, root.diskHeight as number) + Math.max(0, root.coneHeight as number),
      };
      expandByRadius(rootBase, rootRadius);
      expandByRadius(rootTop, rootRadius);
    }

    // The knots this model's supports hang from, read through each type's
    // declared `hostedBy` knot edges. The index resolves them once per model.
    for (const knot of supportBoundsIndex.knotsByModel.get(modelId) ?? EMPTY_SUPPORT_ENTITIES) {
      const knotPos = knot.pos as { x: number; y: number; z: number } | undefined;
      if (!knotPos) continue;
      expandByRadius(knotPos, Math.max(0.001, ((knot.diameter as number | undefined) ?? 1.2) / 2));
    }

    // Each type's base, for the types that carry one instead of a Roots entry:
    // the frustum IS the root. Nothing else here is type-specific, so the rest
    // of such a type is covered by the segment and contact passes below.
    for (const placement of INLINE_ROOT_TYPES) {
      const entities = supportBoundsIndex.entitiesByTypeByModel.get(placement.collectionKey)?.get(modelId)
        ?? EMPTY_SUPPORT_ENTITIES;
      for (const entity of entities) {
        const base = entity[placement.posField] as { x: number; y: number; z: number } | undefined;
        const radius = entity[placement.radiusField];
        if (!base) continue;
        expandByRadius(base, Math.max(0.001, (typeof radius === 'number' ? radius : 0) / 2));
      }
    }

    // One pass for every type that declares a segment. The joints are handled
    // the same way for all of them; the contacts differ, and a contact is
    // declared with its own kind and field. A cone reaches its socket through
    // the primitive's thickness, so it contributes a circle at each end and at
    // two radii; a disk's socket is the joint the segment pass already
    // expanded, so it contributes one.
    for (const descriptor of SUPPORT_TYPES) {
      const entities = supportBoundsIndex.entitiesByTypeByModel.get(descriptor.location.key)?.get(modelId)
        ?? EMPTY_SUPPORT_ENTITIES;
      // Read once per type, not once per entity: this allocates.
      const contactEndpoints = contactEndpointsFor(descriptor.id);

      for (const entity of entities) {
        // The two passes are not the same set of types: a leaf declares a
        // contact and no segments, so skipping a type for having no shaft would
        // drop its tip from the bounds entirely.
        for (const segment of (descriptor.hasSegments ? (entity.segments ?? []) : []) as {
          diameter: number;
          topJoint?: { pos: { x: number; y: number; z: number }; diameter?: number };
          bottomJoint?: { pos: { x: number; y: number; z: number }; diameter?: number };
        }[]) {
          if (segment.topJoint?.pos) {
            expandByRadius(segment.topJoint.pos, Math.max(0.001, (segment.topJoint.diameter ?? segment.diameter) / 2));
          }
          if (segment.bottomJoint?.pos) {
            expandByRadius(segment.bottomJoint.pos, Math.max(0.001, (segment.bottomJoint.diameter ?? segment.diameter) / 2));
          }
        }

        for (const endpoint of contactEndpoints) {
          const contact = entity[endpoint.field] as {
            pos?: { x: number; y: number; z: number };
            profile?: { contactDiameterMm?: number; bodyDiameterMm?: number };
            contactDiameterMm?: number;
          } | undefined;
          if (!contact?.pos) continue;

          const contactDiameter = endpoint.kind === 'cone'
            ? contact.profile?.contactDiameterMm
            : contact.contactDiameterMm;
          if (typeof contactDiameter === 'number') {
            expandByRadius(contact.pos, Math.max(0.001, contactDiameter / 2));
          }

          if (endpoint.kind === 'cone' && typeof contact.profile?.bodyDiameterMm === 'number') {
            expandByRadius(
              getFinalSocketPosition(contact as never),
              Math.max(0.001, contact.profile.bodyDiameterMm / 2),
            );
          }
        }
      }
    }

    // The same base circles the raft is drawn from, so bounds account for the
    // raft that actually exists. This read `roots` alone and so missed the types
    // carrying their own inline root, and skipped the raft entirely for a model
    // whose only bases were of those types.
    const modelBaseCircles = raftBaseCirclesByModelKey.get(modelId) ?? [];
    if (modelBaseCircles.length > 0 && raftSettingsForBounds.bottomMode !== 'off') {
      const circles: SupportBaseCircle[] = modelBaseCircles;

      const thickness = raftSettingsForBounds.bottomMode === 'line' ? raftSettingsForBounds.lineHeightMm : raftSettingsForBounds.thickness;
      const chamferInset = Math.max(0, thickness) * Math.tan((Math.PI / 180) * (90 - Math.min(90, Math.max(45, raftSettingsForBounds.chamferAngle))));
      const wallInset = raftSettingsForBounds.wallEnabled ? Math.max(0, raftSettingsForBounds.wallThickness) : 0;
      const dynamicMargin = 0.2 + Math.max(chamferInset, wallInset);

      const baseProfile = computeFootprint(circles, {
        marginMm: dynamicMargin,
        samplesPerCircle: 24,
      });

      if (baseProfile && baseProfile.length >= 3) {
        const outerProfile = raftSettingsForBounds.wallEnabled
          ? computeRaftOuterBoundary(baseProfile, raftSettingsForBounds)
          : baseProfile;

        const raftTopZ = raftSettingsForBounds.bottomMode === 'line'
          ? raftSettingsForBounds.lineHeightMm
          : raftSettingsForBounds.thickness;
        const raftMaxZ = raftTopZ + (raftSettingsForBounds.wallEnabled ? raftSettingsForBounds.wallHeight : 0);

        for (const p of outerProfile) {
          expandByRadius({ x: p.x, y: p.y, z: 0 }, 0);
          expandByRadius({ x: p.x, y: p.y, z: raftMaxZ }, 0);
        }
      }
    }

    return hasAny ? bounds : null;
    }, () => {
      perfMeasure('bounds:support', perfStart);
    });
  }, [raftBaseCirclesByModelKey, raftSettingsForBounds, supportBoundsIndex]);

  const computeSupportAndRaftWorldBounds = React.useCallback((modelId: string): THREE.Box3 | null => {
    // During active gizmo drags, keep bounds work minimal to preserve interaction FPS.
    if (isGizmoDragging || isGizmoRetargeting) return null;

    const cached = supportBoundsCacheRef.current;
    // A raft-settings change re-shapes every model's raft. A support write
    // replaces only the entities of the models it touched, so a move re-walks
    // the moved model and returns the cached box for every other one — this is
    // the per-model half of the cost a plate-wide invalidation used to pay.
    if (cached && cached.settings === raftSettingsForBounds) {
      const changed = changedModelsSince(cached.index, supportBoundsIndex);
      if (!changed.has(modelId)) {
        const previous = cached.byModel.get(modelId);
        if (previous !== undefined) return previous;
      }
    }

    const computed = computeSupportAndRaftWorldBoundsUncached(modelId);
    const reusable = cached && cached.settings === raftSettingsForBounds ? cached : null;
    const byModel = reusable ? reusable.byModel : new Map<string, THREE.Box3 | null>();
    byModel.set(modelId, computed);
    supportBoundsCacheRef.current = {
      settings: raftSettingsForBounds,
      index: supportBoundsIndex,
      byModel,
    };
    return computed;
  }, [changedModelsSince, isGizmoDragging, isGizmoRetargeting, raftSettingsForBounds, supportBoundsIndex]);


  const computeModelWorldBounds = React.useCallback((
    model: LoadedModel,
    modelTransformOverride?: ModelTransform,
    volumeBounds?: THREE.Box3 | null,
  ) => {
    const t = modelTransformOverride ?? model.transform;

    let meshBounds: THREE.Box3;

    if (shouldUsePreciseBoundsForTransform(t)) {
      meshBounds = computePreciseModelWorldBounds(model.geometry, t);
    } else {
      const approxBounds = computeApproxModelWorldBounds(model.geometry, t);
      if (!volumeBounds) {
        meshBounds = approxBounds;
      } else if (!isBoundsOutsideVolume(approxBounds, volumeBounds, BUILD_VOLUME_BOUNDS_EPS_MM)) {
        meshBounds = approxBounds;
      } else {
        meshBounds = computePreciseModelWorldBounds(model.geometry, t);
      }
    }

    const supportRaftBounds = computeSupportAndRaftWorldBounds(model.id);
    if (!supportRaftBounds) {
      return meshBounds;
    }

    return meshBounds.clone().union(supportRaftBounds);
  }, [BUILD_VOLUME_BOUNDS_EPS_MM, computeSupportAndRaftWorldBounds]);

  /**
   * The drawn build volume: the ACTIVE plate's, in world coordinates. The
   * overlay marks the plate being worked on, not whichever plate happens to sit
   * at the origin, so the cascade offset belongs in here.
   */
  const buildVolumeBounds = React.useMemo(() => {
    if (!activeBuildVolumeSettings?.enabled) return null;

    const width = activeBuildVolumeSettings.widthMm;
    const depth = activeBuildVolumeSettings.depthMm;
    const minX = plateLocal.minX + (activePlateFrame?.dxMm ?? 0);
    const minY = plateLocal.minY + (activePlateFrame?.dyMm ?? 0);

    const sm = activeBuildVolumeSettings.safetyMarginMm;
    const marginFront = sm?.front ?? 0;
    const marginBack = sm?.back ?? 0;
    const marginLeft = sm?.left ?? 0;
    const marginRight = sm?.right ?? 0;

    return new THREE.Box3(
      new THREE.Vector3(minX + marginLeft, minY + marginFront, 0),
      new THREE.Vector3(minX + width - marginRight, minY + depth - marginBack, activeBuildVolumeSettings.maxZMm),
    );
  }, [activeBuildVolumeSettings, plateLocal, activePlateFrame?.dxMm, activePlateFrame?.dyMm]);

  /**
   * The build volume of every plate, in world coordinates. A model is judged
   * against the plate it stands on, so a plate further along the cascade does not
   * read as "outside the volume" for the crime of not being the first one.
   */
  const plateVolumeBoxes = React.useMemo(() => {
    if (!plateFrames || plateFrames.length === 0 || !activeBuildVolumeSettings?.enabled) return null;
    const sm = activeBuildVolumeSettings.safetyMarginMm;
    const marginFront = sm?.front ?? 0;
    const marginBack = sm?.back ?? 0;
    const marginLeft = sm?.left ?? 0;
    const marginRight = sm?.right ?? 0;

    const boxes = new Map<string, THREE.Box3>();
    for (const frame of plateFrames) {
      boxes.set(frame.id, new THREE.Box3(
        new THREE.Vector3(frame.minX + marginLeft, frame.minY + marginFront, 0),
        new THREE.Vector3(frame.maxX - marginRight, frame.maxY - marginBack, activeBuildVolumeSettings.maxZMm),
      ));
    }
    return boxes;
  }, [plateFrames, activeBuildVolumeSettings]);

  /** The volume a model is judged against: the plate it stands on, or the only one. */
  const volumeBoxForModel = React.useCallback((model: LoadedModel): THREE.Box3 | null => {
    if (!plateVolumeBoxes) return buildVolumeBounds;
    const plateId = resolveModelPlateId
      ? resolveModelPlateId(model)
      : (model.plateId ?? plateFrames?.[0]?.id);
    return (plateId ? plateVolumeBoxes.get(plateId) : undefined) ?? buildVolumeBounds;
  }, [plateVolumeBoxes, plateFrames, buildVolumeBounds, resolveModelPlateId]);

  const cachedModelWorldBoundsRef = React.useRef<Map<string, THREE.Box3>>(new Map());
  const activeTransformOverrideModelId = React.useMemo(
    () => (transform ? activeModelId : null),
    [activeModelId, transform],
  );

  const modelWorldBounds = React.useMemo(() => {
    const perfStart = perfMark();
    const liveGroupFor = (modelId: string) => (
      (isGizmoDragging || isGizmoRetargeting) ? meshRefs.current[modelId] ?? null : null
    );

    const map = new Map<string, THREE.Box3>();
    for (const model of models) {
      if (!model.visible) continue;
      // During a drag the model group carries the live transform and the props do
      // not, so the out-of-bounds test has to read the group or it only sees where
      // the model was when the gesture started.
      const liveGroup = liveGroupFor(model.id);
      const liveTransform: ModelTransform | null = liveGroup
        ? {
            position: liveGroup.position,
            rotation: new THREE.Euler().setFromQuaternion(liveGroup.quaternion, 'ZYX'),
            scale: liveGroup.scale,
          }
        : null;
      const effectiveTransform =
        liveTransform
        ?? ((model.id === activeTransformOverrideModelId && transform) ? transform : model.transform);
      map.set(model.id, computeModelWorldBounds(model, effectiveTransform, buildVolumeBounds));
    }
    cachedModelWorldBoundsRef.current = map;
    perfMeasure('bounds:models', perfStart);
    return map;
  }, [activeTransformOverrideModelId, buildVolumeBounds, computeModelWorldBounds, isGizmoDragging, isGizmoRetargeting, liveDragTransformVersion, models, transform]);

  const crossSectionCapEntries = React.useMemo<CrossSectionStencilCapEntry[]>(() => {
    return models
      .filter((model) => model.visible)
      .map((model) => {
        const bounds = modelWorldBounds.get(model.id);
        const hasBounds = Boolean(bounds && !bounds.isEmpty());

        return {
          id: model.id,
          geometry: model.geometry.geometry,
          center: model.geometry.center,
          transform: model.id === activeModelId && transform
            ? transform
            : model.transform,
          minZ: hasBounds ? bounds!.min.z : undefined,
          maxZ: hasBounds ? bounds!.max.z : undefined,
        };
      });
  }, [activeModelId, modelWorldBounds, models, transform]);

  const outOfBoundsModels = React.useMemo(() => {
    if (!buildVolumeBounds) return [] as Array<{ id: string; name: string; bounds: THREE.Box3 }>;
    // The rotate grace only: a rotate sweep clips a corner for a frame, and that
    // is flicker. A drag is included now, so the indication follows the model out
    // of the volume instead of appearing when it is released.
    if (outOfBoundsRotateGraceActive) return [] as Array<{ id: string; name: string; bounds: THREE.Box3 }>;

    return models
      .filter((model) => model.visible)
      .map((model) => {
        const volume = volumeBoxForModel(model) ?? buildVolumeBounds;
        const bounds = modelWorldBounds.get(model.id) ?? computeModelWorldBounds(model, model.transform, volume);
        return {
          id: model.id,
          name: model.name,
          bounds,
          volume,
        };
      })
      .filter(({ bounds, volume }) => isBoundsOutsideVolume(bounds, volume, BUILD_VOLUME_BOUNDS_EPS_MM));
  }, [
    BUILD_VOLUME_BOUNDS_EPS_MM,
    liveDragTransformVersion,
    buildVolumeBounds,
    volumeBoxForModel,
    computeModelWorldBounds,
    isGizmoDragging,
    isGizmoRetargeting,
    modelWorldBounds,
    models,
    outOfBoundsRotateGraceActive,
  ]);

  const shaderOutOfBoundsBounds = React.useMemo(() => {
    if (!buildVolumeBounds) return null;

    return {
      min: buildVolumeBounds.min.clone().addScalar(-BUILD_VOLUME_BOUNDS_EPS_MM),
      max: buildVolumeBounds.max.clone().addScalar(BUILD_VOLUME_BOUNDS_EPS_MM),
    };
  }, [BUILD_VOLUME_BOUNDS_EPS_MM, buildVolumeBounds]);

  const outOfBoundsModelIds = React.useMemo(() => {
    return new Set(outOfBoundsModels.map((m) => m.id));
  }, [outOfBoundsModels]);

  const activeModelVisualColor = React.useMemo(() => {
    const fallbackColor = meshColor ?? '#a3a3a3';
    if (!colorActiveModelId) return fallbackColor;
    const model = models.find((m) => m.id === colorActiveModelId);
    const isCommittedActive = !!committedActiveModelId && colorActiveModelId === committedActiveModelId;
    if (isCommittedActive) return '#3b82f6';
    return model?.color || fallbackColor;
  }, [colorActiveModelId, committedActiveModelId, meshColor, models]);

  const supportHoverTintColor = React.useMemo(() => {
    if (activeModelId) return '#c8752a';
    if (hoveredModelId) return '#c8752a';
    return '#a3a3a3';
  }, [activeModelId, hoveredModelId]);
  const supportHoverModelId = modelPickerEnabled ? hoveredModelId : null;

  const supportHoverTargetActive = isSupportTargetHoverCategory(supportStateForBounds.hoveredCategory);
  // When a placement mode is active, hovering a support is *intentional*
  // (it's the snap target). The support-hover and scene-hover suppression
  // conditions only apply outside placement mode. Contact-disk HUD
  // interaction still overrides because it's a different gesture entirely.
  const suppressSupportPlacementPreviewRendering = contactDiskHudInteractionActive
    || (!supportCreationModeActive && (supportHoverTargetActive || sceneHoveredSupportId !== null));

  // The guide plane Z has to follow the cursor exactly, so it never rides in
  // React state: a deadband in Z (the old 0.02 mm one) steps the line by
  // z / tan(surface tilt) on screen -- several pixels per step on a shallow
  // face, invisible on a steep one. The plane lives in its own store now and
  // StlMesh reads it every frame for the uniform, so hovering costs no render
  // and the plane has somewhere to live besides this component's state.
  React.useEffect(() => {
    if (mode === 'support' && !blockSupportPlacement) return;
    setSupportPlacementGuideZ(null);
  }, [blockSupportPlacement, mode]);

  const handleSupportHover = React.useCallback((hit: THREE.Intersection | null) => {
    // A tip drag owns the plane while it runs: the same pointer hovers the
    // model, and the hover must not fight the contact height being dragged.
    if (!isContactDiskHudDraggingActive()) {
      setSupportPlacementGuideZ(mode === 'support' && !blockSupportPlacement && hit ? hit.point.z : null);
    }

    onSupportHover?.(hit);
  }, [blockSupportPlacement, mode, onSupportHover]);

  const supportPlacementGuideEnabled = React.useMemo(() => (
    mode === 'support' && !blockSupportPlacement && supportPlacementGuideActive
  ), [blockSupportPlacement, mode, supportPlacementGuideActive]);

  // Which placement mode is active. Read by the preview gate, and by the two
  // questions that consult several live previews in a declared order.
  // The prop is already the record these memos read, so there is nothing to
  // rebuild -- and `placementActive` is stable by reference from its producer.
  const activePlacementModes: Partial<Record<SupportTypeId, boolean>> = placementActive;

  // The first live preview with something to say. Suppressed wholesale while a
  // debug overlay owns the viewport.
  const placementLimitation = React.useMemo((): { error: LimitationCode | null; warning: WarningCode | null } => {
    if (suppressSupportPlacementPreviewRendering || supportPathfindingDebugState.enabled) {
      return { error: null, warning: null };
    }

    const order = previewTypesByPriority('limitationFeedback', activePlacementModes);
    const first = <T,>(read: (preview: SupportData) => T | null | undefined): T | null => {
      for (const typeId of order) {
        const preview = placementPreviews[typeId] as SupportData | null | undefined;
        const value = preview ? read(preview) : null;
        if (value != null) return value;
      }
      return null;
    };

    return {
      error: first((preview) => preview.error),
      warning: first((preview) => preview.warning),
    };
  }, [
    activePlacementModes,
    placementPreviews,
    suppressSupportPlacementPreviewRendering,
    supportPathfindingDebugState.enabled,
  ]);

  const supportPlacementGuideLineWidthMm = React.useMemo(() => {
    // The stripe is as wide as the contact disk that will land on it, so the
    // line can be lined up with the disk by eye. Half of it read as a thinner
    // guide than the contact it was standing in for.
    const toGuideWidthMm = (contactDiameterMm: number) => Math.max(0.01, contactDiameterMm);

    const pickPreviewContactDiameterMm = (preview: SupportData | null | undefined): number | null => {
      if (!preview) return null;

      const diameters: number[] = [];

      const pushDiameter = (value: number | null | undefined) => {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return;
        diameters.push(value);
      };

      pushDiameter(preview.contactCone?.profile?.contactDiameterMm);
      preview.contactCones?.forEach((cone) => pushDiameter(cone.profile?.contactDiameterMm));
      preview.contactDisks?.forEach((disk) => pushDiameter(disk.contactDiameterMm));

      if (diameters.length === 0) return null;
      return Math.max(...diameters);
    };

    for (const typeId of previewTypesByPriority('contactGuideWidth', activePlacementModes)) {
      const diameter = pickPreviewContactDiameterMm(placementPreviews[typeId] as SupportData | null | undefined);
      if (diameter != null) return toGuideWidthMm(diameter);
    }

    return toGuideWidthMm(tipContactDiameterMm || DEFAULT_TIP_CONTACT_DIAMETER_MM);
  }, [
    activePlacementModes,
    placementPreviews,
    tipContactDiameterMm,
  ]);

  const branchHoverDotVisible = Boolean(
    branchHoverPosition
    && !branchTipPosition
    && !isPlacementPreviewForType(placementPreviews, BRANCH_FAMILY_PLACEMENT_OWNER)
    && !suppressSupportPlacementPreviewRendering
    && !supportHoverTargetActive
    && !!hoveredMeshModelId
    && isPlacementActiveForType(placementActive, BRANCH_FAMILY_PLACEMENT_OWNER),
  );

  const hasRaftSelection = !!committedActiveModelId || !!activeModelId || (selectedModelIds?.length ?? 0) > 0;
  const raftTintEnabled = mode !== 'printing';
  const raftColorized = raftTintEnabled && (mode === 'support' || hasRaftSelection || !!hoveredModelId);
  const raftHoverized = raftTintEnabled && (mode === 'support' || (!hasRaftSelection && !!hoveredModelId));

  const modelBoundingBoxDebugData = React.useMemo(() => {
    if (!activeBuildVolumeSettings.showModelBoundingBoxes) return [] as Array<{
      id: string;
      positions: Float32Array;
      color: string;
    }>;

    return models
      .filter((model) => model.visible)
      .map((model) => {
        const effectiveTransform =
          (model.id === activeTransformOverrideModelId && transform)
            ? transform
            : model.transform;
        const bounds = modelWorldBounds.get(model.id) ?? computeModelWorldBounds(model, effectiveTransform, buildVolumeBounds);
        return {
          id: model.id,
          positions: buildBoxWireframePositions(bounds),
          color: outOfBoundsModelIds.has(model.id) ? '#ff5b6f' : '#5aaeff',
        };
      });
  }, [activeBuildVolumeSettings.showModelBoundingBoxes, activeTransformOverrideModelId, buildVolumeBounds, computeModelWorldBounds, modelWorldBounds, models, outOfBoundsModelIds, transform]);

  const buildVolumeBoxGeometry = React.useMemo(() => {
    if (!activeBuildVolumeSettings?.enabled || !buildVolumeBounds) return null;

    const geometry = new THREE.BoxGeometry(
      buildVolumeBounds.max.x - buildVolumeBounds.min.x,
      buildVolumeBounds.max.y - buildVolumeBounds.min.y,
      activeBuildVolumeSettings.maxZMm,
    );
    return geometry;
  }, [activeBuildVolumeSettings, buildVolumeBounds]);

  const buildVolumeEdgeGeometry = React.useMemo(() => {
    if (!buildVolumeBoxGeometry) return null;
    return new THREE.EdgesGeometry(buildVolumeBoxGeometry);
  }, [buildVolumeBoxGeometry]);

  React.useEffect(() => {
    return () => {
      buildVolumeEdgeGeometry?.dispose();
      buildVolumeBoxGeometry?.dispose();
    };
  }, [buildVolumeBoxGeometry, buildVolumeEdgeGeometry]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const resolveOutOfBoundsStripeColor = () => {
      const rootStyles = getComputedStyle(document.documentElement);
      const accentSecondary = rootStyles.getPropertyValue('--accent-secondary').trim();

      if (!accentSecondary) {
        setOutOfBoundsStripeColor('#b6ff2e');
      } else {
        try {
          const parsedSecondary = new THREE.Color();
          parsedSecondary.setStyle(accentSecondary);
          setOutOfBoundsStripeColor(parsedSecondary.getStyle());
        } catch {
          setOutOfBoundsStripeColor('#b6ff2e');
        }
      }
    };

    resolveOutOfBoundsStripeColor();

    const resolveGizmoColors = () => {
      const rootStyles = getComputedStyle(document.documentElement);
      const tryColor = (variable: string, fallback: string) => {
        const raw = rootStyles.getPropertyValue(variable).trim();
        if (!raw) return fallback;
        try {
          const c = new THREE.Color();
          c.setStyle(raw);
          return c.getStyle();
        } catch {
          return fallback;
        }
      };

      const accent = tryColor('--accent-secondary', '#baf72e');
      // Derive face/text colors from theme surface/text tokens.
      // --surface-1 is the panel background; --text-strong is primary text.
      const face = tryColor('--surface-1', '#1f2937');
      const text = tryColor('--text-strong', '#f8fafc');
      // The home chip wears the same surface and hairline as the app's own floating
      // buttons, so it reads as a control rather than a stray glyph.
      const chip = tryColor('--surface-0', '#20242c');
      const chipBorder = tryColor('--border-subtle', '#3a3f4b');
      setGizmoColors((prev) => {
        if (
          prev.face === face
          && prev.text === text
          && prev.accent === accent
          && prev.chip === chip
          && prev.chipBorder === chipBorder
        ) return prev;
        return { face, text, accent, chip, chipBorder };
      });
    };

    resolveGizmoColors();

    const observer = new MutationObserver(() => {
      resolveOutOfBoundsStripeColor();
      resolveGizmoColors();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });

    return () => observer.disconnect();
  }, []);

  const updateCameraBelowBuildPlate = React.useCallback(() => {
    const cameraZ = cameraRef.current?.position?.z;
    if (typeof cameraZ !== 'number') return;

    const camera = cameraRef.current;
    if (!camera) return;

    const viewDir = new THREE.Vector3();
    camera.getWorldDirection(viewDir);
    const viewAbsZ = Math.abs(viewDir.z);
    const viewSignedZ = viewDir.z;
    const isOrthographicCamera = camera instanceof THREE.OrthographicCamera;

    if (isOrthographicCamera) {
      // In orthographic mode, panning can move the camera through world Z
      // without changing whether the view is above or below the plate.
      // Use the signed view direction instead so culling tracks orbit angle,
      // not pan offset.
      const ORTHO_FADE_VISIBLE_VIEW_Z = -0.06;
      const ORTHO_FADE_HIDDEN_VIEW_Z = 0.018;
      const ORTHO_ENTER_BELOW_VIEW_Z = 0.008;
      const ORTHO_EXIT_BELOW_VIEW_Z = -0.018;

      const orthoFadeT = THREE.MathUtils.clamp(
        (viewSignedZ - ORTHO_FADE_VISIBLE_VIEW_Z)
          / Math.max(0.0001, ORTHO_FADE_HIDDEN_VIEW_Z - ORTHO_FADE_VISIBLE_VIEW_Z),
        0,
        1,
      );
      const orthoFade = orthoFadeT * orthoFadeT * (3 - 2 * orthoFadeT);
      const orthoOpacity = 1 - orthoFade;

      setBuildPlateOpacity((prev) => (Math.abs(prev - orthoOpacity) < 1e-4 ? prev : orthoOpacity));

      setIsCameraBelowBuildPlate((prev) => {
        const next = prev
          ? viewSignedZ > ORTHO_EXIT_BELOW_VIEW_Z
          : viewSignedZ >= ORTHO_ENTER_BELOW_VIEW_Z;
        return prev === next ? prev : next;
      });
      return;
    }

    // Culling thresholds (earlier than before) with hysteresis to avoid flicker.
    const ENTER_BELOW_Z = 4.8;
    const EXIT_BELOW_Z = 7.0;

    // Wider/earlier height fade band.
    // Above FADE_VISIBLE_Z the plate is fully visible, below FADE_HIDDEN_Z it's fully hidden.
    const FADE_VISIBLE_Z = 12.0;
    const FADE_HIDDEN_Z = 3.8;

    // Side-on view fade: start fading once camera is nearly flat to the build plate plane.
    // Smaller |viewDir.z| means flatter side-view.
    const SIDE_VIEW_FADE_START_ABS_Z = 0.26;
    const SIDE_VIEW_FADE_END_ABS_Z = 0.08;
    const SIDE_VIEW_HEIGHT_MAX_Z = 20.0;

    // Side-view cull hysteresis (prevents toggling near threshold).
    const SIDE_ENTER_ABS_Z = 0.10;
    const SIDE_EXIT_ABS_Z = 0.20;
    const SIDE_ACTIVE_HEIGHT_MAX_Z = 22.0;

    // Height-based fade.
    const heightFadeT = THREE.MathUtils.clamp(
      (cameraZ - FADE_HIDDEN_Z) / Math.max(0.0001, FADE_VISIBLE_Z - FADE_HIDDEN_Z),
      0,
      1,
    );
    const smoothHeightFade = heightFadeT * heightFadeT * (3 - 2 * heightFadeT); // smoothstep

    // Side-view fade (gated by being near the plate in height).
    const sideViewRaw = THREE.MathUtils.clamp(
      (SIDE_VIEW_FADE_START_ABS_Z - viewAbsZ) / Math.max(0.0001, SIDE_VIEW_FADE_START_ABS_Z - SIDE_VIEW_FADE_END_ABS_Z),
      0,
      1,
    );
    const sideViewFade = sideViewRaw * sideViewRaw * (3 - 2 * sideViewRaw);
    const sideHeightGate = THREE.MathUtils.clamp(
      (SIDE_VIEW_HEIGHT_MAX_Z - cameraZ) / SIDE_VIEW_HEIGHT_MAX_Z,
      0,
      1,
    );

    // Combine fades: whichever hides more wins.
    const combinedFade = Math.min(smoothHeightFade, 1 - (sideViewFade * sideHeightGate));

    setBuildPlateOpacity((prev) => (Math.abs(prev - combinedFade) < 1e-4 ? prev : combinedFade));

    setIsCameraBelowBuildPlate((prev) => {
      const heightTriggered = prev ? cameraZ < EXIT_BELOW_Z : cameraZ < ENTER_BELOW_Z;
      const sideTriggered = cameraZ < SIDE_ACTIVE_HEIGHT_MAX_Z
        ? (prev ? viewAbsZ < SIDE_EXIT_ABS_Z : viewAbsZ < SIDE_ENTER_ABS_Z)
        : false;
      const next = heightTriggered || sideTriggered;
      return prev === next ? prev : next;
    });
  }, []);

  // Computed refs for active model
  const activeGroupRef = React.useMemo(
    () => lookupRef(meshRefs, activeModelId),
    [activeModelId],
  );

  const activeActualMeshRef = React.useMemo(
    () => lookupRef(actualMeshRefs, activeModelId),
    [activeModelId],
  );

  const activeModel = React.useMemo(() => {
    if (!activeModelId) return null;
    return models.find((m) => m.id === activeModelId) ?? null;
  }, [models, activeModelId]);

  const raycastActiveModelFromRay = React.useCallback((ray: THREE.Ray): THREE.Intersection | null => {
    const mesh = activeActualMeshRef.current;
    if (!mesh) return null;

    const raycaster = new THREE.Raycaster();
    raycaster.ray.copy(ray);
    // Mesh.raycast appends in triangle order; intersectObject sorts nearest first.
    const hits = raycaster.intersectObject(mesh, false);

    for (const hit of hits) {
      if ((clipUpper != null && hit.point.z > clipUpper) || (clipLower != null && hit.point.z < clipLower)) {
        continue;
      }
      return hit;
    }

    return null;
  }, [activeActualMeshRef, clipLower, clipUpper]);

  /** Scratch raycaster for cursor-orbit pivots; never retained. */
  const orbitPivotRaycasterRef = React.useRef<THREE.Raycaster>(new THREE.Raycaster());
  const orbitPivotNdcRef = React.useRef<THREE.Vector2>(new THREE.Vector2());

  /**
   * The world point under the pointer, for a cursor orbit: the model surface if
   * the ray hits it, else the build plate clamped to its footprint.
   */
  const resolveOrbitPivotAt = React.useCallback((clientX: number, clientY: number): THREE.Vector3 | null => {
    const camera = cameraRef.current;
    const container = containerRef.current;
    if (!camera || !container) return null;

    const rect = container.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;

    const ndc = orbitPivotNdcRef.current.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = orbitPivotRaycasterRef.current;
    setPickRayFromCamera(raycaster, ndc, camera);

    // Every visible model, not just the active one: the point the user pointed
    // at is the pivot whether or not that model happens to be selected.
    const groups = Object.values(meshRefs.current).filter(
      (group): group is THREE.Group => !!group && group.visible !== false,
    );
    if (groups.length > 0) {
      const hits = raycaster.intersectObjects(groups, true);
      const hit = hits.find((candidate) => (
        !(clipUpper != null && candidate.point.z > clipUpper)
        && !(clipLower != null && candidate.point.z < clipLower)
      ));
      if (hit) {
        return hit.point.clone();
      }
    }

    // Off the model: turn around the selected model's centre, which is what the
    // user is looking at even when the pointer is over empty space.
    const activeGroup = activeModelId ? meshRefs.current[activeModelId] : null;
    if (activeGroup) {
      activeGroup.updateWorldMatrix(true, false);
      const box = new THREE.Box3().setFromObject(activeGroup);
      if (!box.isEmpty()) return box.getCenter(new THREE.Vector3());
    }

    return platePivotFromRay(raycaster.ray, platePivotBounds);
  }, [activeModelId, clipLower, clipUpper, platePivotBounds]);

  // A drag that only moves models: the gizmo's move arrows, or a Select-mode drag, which
  // has no gizmo descriptor. Footprint outlines follow these instead of hiding.
  const isMoveDrag = isGizmoDragging && (
    activeGizmoDragDescriptor ? activeGizmoDragDescriptor.operation === 'move' : selectDragPressed
  );
  const isActiveGizmoZMove = activeGizmoDragDescriptor?.operation === 'move'
    && activeGizmoDragDescriptor.axis === 'z';

  const activeModelVisualSupportTransform = React.useMemo(() => {
    if (!activeModelId) return null;
    if (duplicateActivePreviewTransform) return duplicateActivePreviewTransform;

    if (transformMode === 'transform' && (isGizmoDragging || effectiveHoldSupportDragDelta) && transform) {
      return transform;
    }

    // Select mode: always report a transform while a model is active so its
    // supports stay parented to its group (like Modify mode). Keeping them
    // attached at all times — not just during a gesture — means the model and
    // its supports never render in different layers, so they can't lag each other.
    if (transformMode === 'select' && activeModelId && transform) {
      return transform;
    }

    if (transformMode === 'arrange' && transform) {
      return transform;
    }

    return null;
  }, [
    activeModelId,
    duplicateActivePreviewTransform,
    effectiveHoldSupportDragDelta,
    isGizmoDragging,
    transform,
    transformMode,
  ]);

  const useActiveModelAttachedSupportProxy = React.useMemo(() => {
    if (mode !== 'prepare' || !activeModelId || !activeModelVisualSupportTransform) return false;

    // Select mode: the active model's supports are ALWAYS parented to its group,
    // so the model and its supports render in the same layer at every moment and
    // can never lag each other during a drag (no press/drag/release transitions).
    if (transformMode === 'select' && activeModelId) {
      return true;
    }

    // During live gizmo interaction, force active-model support attachment so
    // global support batching doesn't get dragged as a single cloud.
    if (
      transformMode === 'transform'
      && (
        isGizmoDragging
        || isGizmoRetargeting
        || isPostGizmoInteractionGuardActive
        || effectiveHoldSupportDragDelta
      )
    ) {
      return true;
    }

    const committedTransform = modelById.get(activeModelId)?.transform;
    if (!committedTransform) return false;

    const EPSILON = 1e-6;
    const posChanged = committedTransform.position.distanceToSquared(activeModelVisualSupportTransform.position) > EPSILON;
    const scaleChanged = committedTransform.scale.distanceToSquared(activeModelVisualSupportTransform.scale) > EPSILON;
    const rotChanged =
      Math.abs(committedTransform.rotation.x - activeModelVisualSupportTransform.rotation.x) > EPSILON
      || Math.abs(committedTransform.rotation.y - activeModelVisualSupportTransform.rotation.y) > EPSILON
      || Math.abs(committedTransform.rotation.z - activeModelVisualSupportTransform.rotation.z) > EPSILON;

    return posChanged || scaleChanged || rotChanged;
  }, [
    activeModelId,
    activeModelVisualSupportTransform,
    effectiveHoldSupportDragDelta,
    isGizmoDragging,
    isGizmoRetargeting,
    isPostGizmoInteractionGuardActive,
    mode,
    modelById,
    transformMode,
  ]);

  const activeModelAttachedSupportLocalMatrix = React.useMemo(() => {
    if (!useActiveModelAttachedSupportProxy || !activeModelId) return null;

    const committedModel = models.find((model) => model.id === activeModelId);
    if (!committedModel) return null;

    const committedTransform = committedModel.transform;
    return new THREE.Matrix4()
      .compose(
        committedTransform.position,
        quaternionFromGlobalEuler(committedTransform.rotation),
        committedTransform.scale,
      )
      .invert();
  }, [activeModelId, models, useActiveModelAttachedSupportProxy]);

  // --- Support drag group helpers (must be after activeModel/activeGroupRef) ---
  const captureGizmoDragBeforeMatrix = React.useCallback(() => {
    const source = transform ?? activeModel?.transform;
    if (!source) return;
    gizmoDragBeforeMatrixRef.current = new THREE.Matrix4().compose(
      source.position,
      quaternionFromGlobalEuler(source.rotation),
      source.scale,
    );
  }, [activeModel?.transform, transform]);

  const applySupportGroupDelta = React.useCallback(() => {
    const beforeMat = gizmoDragBeforeMatrixRef.current;
    const group = activeGroupRef.current;
    const dragGroup = supportDragGroupRef?.current;
    if (!beforeMat || !group || !dragGroup) return;

    if (isActiveGizmoZMove) {
      dragGroup.matrix.identity();
      assignFields(dragGroup, { matrixAutoUpdate: true });
      return;
    }

    const logicalPosition = _dragWorkPosition.current.copy(group.position);
    const modelDropOffsetZ = activeModelId ? (modelDropOffsetsRef.current[activeModelId] ?? 0) : 0;
    if (mode === 'prepare' && modelDropOffsetZ > 0.0001) {
      logicalPosition.z -= modelDropOffsetZ;
    }

    const cur = _dragWorkCurrent.current.compose(logicalPosition, group.quaternion, group.scale);
    const inv = _dragWorkInvBefore.current.copy(beforeMat).invert();
    // delta = currentMatrix * inverse(beforeMatrix)
    dragGroup.matrix.multiplyMatrices(cur, inv);
    assignFields(dragGroup, { matrixAutoUpdate: false });
  }, [activeGroupRef, activeModelId, isActiveGizmoZMove, mode, supportDragGroupRef]);

  const composeModelTransformMatrix = React.useCallback((t: ModelTransform) => {
    return new THREE.Matrix4().compose(
      t.position,
      quaternionFromGlobalEuler(t.rotation),
      t.scale,
    );
  }, []);

  const matricesApproximatelyEqual = React.useCallback((a: THREE.Matrix4, b: THREE.Matrix4, epsilon = 1e-6) => {
    const ae = a.elements;
    const be = b.elements;
    for (let i = 0; i < 16; i += 1) {
      if (Math.abs(ae[i] - be[i]) > epsilon) return false;
    }
    return true;
  }, []);

  React.useEffect(() => {
    // During active gizmo drags, `applySupportGroupDelta` owns this matrix.
    if (isGizmoDragging) return;

    const dragGroup = supportDragGroupRef?.current;
    if (!dragGroup) return;

    if (isActiveGizmoZMove) {
      if (!dragGroup.matrixAutoUpdate) {
        dragGroup.matrix.identity();
        assignFields(dragGroup, { matrixAutoUpdate: true });
      }
      return;
    }

    if (mode !== 'prepare' || transformMode !== 'transform' || !activeModelId || !transform) {
      if (!dragGroup.matrixAutoUpdate) {
        dragGroup.matrix.identity();
        assignFields(dragGroup, { matrixAutoUpdate: true });
      }
      return;
    }

    // Outside the explicit post-drag hold window we should never keep a
    // reconciliation delta alive, otherwise stale support clouds can persist
    // while selection remains active.
    if (!effectiveHoldSupportDragDelta) {
      if (!dragGroup.matrixAutoUpdate) {
        dragGroup.matrix.identity();
        assignFields(dragGroup, { matrixAutoUpdate: true });
      }
      return;
    }

    const committedModel = models.find((model) => model.id === activeModelId);
    if (!committedModel) return;

    const committedMatrix = composeModelTransformMatrix(committedModel.transform);
    const liveMatrix = composeModelTransformMatrix(transform);

    if (matricesApproximatelyEqual(committedMatrix, liveMatrix)) {
      if (!dragGroup.matrixAutoUpdate) {
        dragGroup.matrix.identity();
        assignFields(dragGroup, { matrixAutoUpdate: true });
      }
      return;
    }

    const delta = new THREE.Matrix4().multiplyMatrices(liveMatrix, committedMatrix.clone().invert());
    dragGroup.matrix.copy(delta);
    assignFields(dragGroup, { matrixAutoUpdate: false });
  }, [
    activeModelId,
    isActiveGizmoZMove,
    composeModelTransformMatrix,
    isGizmoDragging,
    matricesApproximatelyEqual,
    mode,
    transformMode,
    models,
    supportDragGroupRef,
    effectiveHoldSupportDragDelta,
    transform,
  ]);

  const selectedModelIdSet = React.useMemo(() => {
    return new Set(selectedModelIds ?? []);
  }, [selectedModelIds]);

  const emptySelectedModelIds = React.useMemo<string[]>(() => [], []);
  const emptyModelDropOffsets = React.useMemo<Record<string, number>>(() => ({}), []);
  const emptyHeatmapColors = React.useMemo<string[]>(() => [], []);

  const selectedTransformableModelIds = React.useMemo(() => {
    const allIds = selectedModelIds ?? [];
    const existingIds = allIds.filter((id) => models.some((model) => model.id === id));
    if (activeModelId && existingIds.includes(activeModelId)) {
      return existingIds;
    }
    if (activeModelId) {
      return [activeModelId, ...existingIds.filter((id) => id !== activeModelId)];
    }
    return existingIds;
  }, [activeModelId, models, selectedModelIds]);

  const isMultiGizmoSelection = selectedTransformableModelIds.length > 1;

  const liveActiveTransformForMultiPreview = React.useMemo(() => {
    const liveDragTransform = liveDragTransformRef.current;
    if (isGizmoDragging && liveDragTransform) {
      return liveDragTransform;
    }
    return transform ?? null;
  }, [isGizmoDragging, transform]);

  const buildMultiSelectionTransformsFromActive = React.useCallback((
    snapshot: {
      operation: 'move' | 'rotate' | 'scale';
      activeModelId: string;
      pivot: THREE.Vector3;
      beforeByModelId: Record<string, ModelTransform>;
    },
    activeAfter: ModelTransform,
  ) => {
    const activeBefore = snapshot.beforeByModelId[snapshot.activeModelId];
    if (!activeBefore) return {} as Record<string, ModelTransform>;

    const result: Record<string, ModelTransform> = {};

    if (snapshot.operation === 'rotate') {
      const rotated = rotateSelectionFromActive(
        Object.entries(snapshot.beforeByModelId).map(([id, transform]) => ({ id, transform })),
        snapshot.activeModelId,
        activeAfter.rotation,
        selectionRotationMode,
        snapshot.pivot,
      );
      for (const { id, transform } of rotated) result[id] = transform;
      return result;
    }

    if (snapshot.operation === 'move') {
      const delta = activeAfter.position.clone().sub(activeBefore.position);
      for (const [modelId, before] of Object.entries(snapshot.beforeByModelId)) {
        result[modelId] = {
          position: before.position.clone().add(delta),
          rotation: before.rotation.clone(),
          scale: before.scale.clone(),
        };
      }
      return result;
    }

    const safeRatio = (current: number, baseline: number) => {
      if (Math.abs(baseline) <= 1e-8) return 1;
      const ratio = current / baseline;
      return Number.isFinite(ratio) ? ratio : 1;
    };

    const ratio = new THREE.Vector3(
      safeRatio(activeAfter.scale.x, activeBefore.scale.x),
      safeRatio(activeAfter.scale.y, activeBefore.scale.y),
      safeRatio(activeAfter.scale.z, activeBefore.scale.z),
    );
    const pivot = snapshot.pivot;

    for (const [modelId, before] of Object.entries(snapshot.beforeByModelId)) {
      const offset = before.position.clone().sub(pivot);
      offset.set(offset.x * ratio.x, offset.y * ratio.y, offset.z * ratio.z);

      result[modelId] = {
        position: pivot.clone().add(offset),
        rotation: before.rotation.clone(),
        scale: new THREE.Vector3(
          before.scale.x * ratio.x,
          before.scale.y * ratio.y,
          before.scale.z * ratio.z,
        ),
      };
      const model = modelById.get(modelId);
      if (model) {
        result[modelId] = preserveModelBottom({ ...model, transform: before }, result[modelId]);
      }
    }

    return result;
  }, [modelById, selectionRotationMode]);

  const multiGizmoPreviewTransformsById = React.useMemo(() => {
    const snapshot = gizmoGroupStartSnapshot;
    if (!snapshot) return {} as Record<string, ModelTransform>;
    if (!isGizmoDragging) return {} as Record<string, ModelTransform>;
    if (!liveActiveTransformForMultiPreview) return {} as Record<string, ModelTransform>;
    if (!isMultiGizmoSelection) return {} as Record<string, ModelTransform>;

    return buildMultiSelectionTransformsFromActive(snapshot, liveActiveTransformForMultiPreview);
  }, [
    buildMultiSelectionTransformsFromActive,
    gizmoGroupStartSnapshot,
    isGizmoDragging,
    isMultiGizmoSelection,
    liveActiveTransformForMultiPreview,
  ]);

  const multiGizmoSupportPreviewIds = React.useMemo(() => {
    if (!isMultiGizmoSelection || !isGizmoDragging || !activeModelId) return [] as string[];
    return selectedTransformableModelIds.filter((id) => id !== activeModelId && !!multiGizmoPreviewTransformsById[id]);
  }, [activeModelId, isGizmoDragging, isMultiGizmoSelection, multiGizmoPreviewTransformsById, selectedTransformableModelIds]);

  const multiGizmoSupportPreviewDeltas = React.useMemo(() => {
    const snapshot = gizmoGroupStartSnapshot;
    if (!snapshot) return [] as Array<{ modelId: string; delta: THREE.Matrix4 }>;

    const deltas: Array<{ modelId: string; delta: THREE.Matrix4 }> = [];
    for (const modelId of multiGizmoSupportPreviewIds) {
      const before = snapshot.beforeByModelId[modelId];
      const after = multiGizmoPreviewTransformsById[modelId];
      if (!before || !after) continue;

      const beforeMatrix = composeModelTransformMatrix(before);
      const afterMatrix = composeModelTransformMatrix(after);
      const delta = new THREE.Matrix4().multiplyMatrices(afterMatrix, beforeMatrix.clone().invert());
      deltas.push({ modelId, delta });
    }

    return deltas;
  }, [composeModelTransformMatrix, gizmoGroupStartSnapshot, multiGizmoPreviewTransformsById, multiGizmoSupportPreviewIds]);

  const multiGizmoSupportPreviewGroupRefs = React.useRef<Record<string, THREE.Group | null>>({});
  const multiGizmoAnchorRef = React.useRef<THREE.Group | null>(null);

  const computeCenterFromTransforms = React.useCallback((byModelId: Record<string, ModelTransform>) => {
    return getSelectionGizmoCenter(
      selectedTransformableModelIds,
      (modelId) => byModelId[modelId]?.position,
    );
  }, [selectedTransformableModelIds]);

  const setMultiGizmoAnchorPosition = React.useCallback((position: THREE.Vector3 | null) => {
    const anchor = multiGizmoAnchorRef.current;
    if (!anchor || !position) return;
    anchor.position.copy(position);
    anchor.updateMatrix();
    anchor.updateMatrixWorld(true);
  }, []);

  const applyImmediateMultiPreview = React.useCallback((
    snapshot: {
      operation: 'move' | 'rotate' | 'scale';
      activeModelId: string;
      pivot: THREE.Vector3;
      beforeByModelId: Record<string, ModelTransform>;
    },
    previewByModelId: Record<string, ModelTransform>,
  ) => {
    for (const [modelId, preview] of Object.entries(previewByModelId)) {
      if (modelId === snapshot.activeModelId) continue;

      // Keep the cross-section caps following the previewed models too.
      crossSectionLiveTransformsRef.current.set(modelId, preview);

      const meshGroup = meshRefs.current[modelId];
      if (meshGroup) {
        meshGroup.position.copy(preview.position);
        meshGroup.quaternion.copy(quaternionFromGlobalEuler(preview.rotation));
        meshGroup.scale.copy(preview.scale);
        meshGroup.updateMatrix();
        meshGroup.updateMatrixWorld(true);
      }

      const supportGroup = multiGizmoSupportPreviewGroupRefs.current[modelId];
      const before = snapshot.beforeByModelId[modelId];
      if (supportGroup && before) {
        const beforeMatrix = composeModelTransformMatrix(before);
        const afterMatrix = composeModelTransformMatrix(preview);
        supportGroup.matrix.multiplyMatrices(afterMatrix, beforeMatrix.clone().invert());
        supportGroup.matrixAutoUpdate = false;
        supportGroup.matrixWorldNeedsUpdate = true;
      }
    }
  }, [composeModelTransformMatrix]);

  const supportProxyExcludeModelIds = React.useMemo(() => {
    const ids = [...multiGizmoSupportPreviewIds];
    if (activeModelId) ids.push(activeModelId);
    return Array.from(new Set(ids));
  }, [activeModelId, multiGizmoSupportPreviewIds]);

  // World-to-local inverse matrices per model, used by interior support
  // filtering to transform world-space support positions into the cavity
  // geometry's local space for BVH closest-point queries.
  const modelWorldInverseById = React.useMemo(() => {
    const map = new Map<string, THREE.Matrix4>();
    for (const model of models) {
      const t = model.transform;
      const mat = new THREE.Matrix4().compose(
        t.position,
        quaternionFromGlobalEuler(t.rotation),
        t.scale,
      );
      map.set(model.id, mat.invert());
    }
    return map;
  }, [models]);

  /**
   * Interior view shows the cavity mesh, but the island scan is one set of
   * exterior-frame buffers. Split it against the cavity surface so the overlay
   * only paints islands and overhangs on the wall that is in view; clamped to
   * the same tight wall distance the auto-support run uses to classify a
   * contact as interior.
   */
  const interiorIslandOverlay = React.useMemo(() => {
    if (!interiorView || !activeModelId) return null;
    const cavity = cavityGeometryByModelId?.get(activeModelId);
    if (!cavity) return null;
    const tester = createCavityTester(cavityGeometryByModelId, modelWorldInverseById);
    const wallMm = 0.15;
    const isInterior = (x: number, y: number, z: number): boolean =>
      tester.distanceToSurface({ x, y, z }, activeModelId) <= wallMm;
    return {
      overhang: (overhangIslands ?? []).filter(
        (region) => isInterior(region.contact.x, region.contact.y, region.contact.z),
      ),
      markers: (islandMarkers ?? []).filter(
        (marker) => isInterior(marker.centerX, marker.centerY, marker.baseZ),
      ),
      instances: filterIslandInstances(
        islandInstances ?? EMPTY_ISLAND_INSTANCES,
        isInterior,
      ),
    };
  }, [
    interiorView,
    activeModelId,
    cavityGeometryByModelId,
    modelWorldInverseById,
    overhangIslands,
    islandMarkers,
    islandInstances,
  ]);
  const visibleOverhangIslands = interiorView
    ? (interiorIslandOverlay?.overhang ?? [])
    : (overhangIslands ?? []);
  const visibleIslandInstances = interiorView
    ? (interiorIslandOverlay?.instances ?? EMPTY_ISLAND_INSTANCES)
    : islandInstances;
  const visibleSelectedMarker = interiorView
    ? (interiorIslandOverlay?.markers.find((marker) => marker.id === overlaySelectedIslandId) ?? null)
    : selectedMarker;

  // Model matrices for the marquee, rebuilt whenever a model moves.
  const modelMarqueeMatrices = React.useMemo(() => {
    const map = new Map<string, THREE.Matrix4>();

    for (const model of models) {
      if (!model.visible) continue;

      const t = (model.id === activeTransformOverrideModelId && transform) ? transform : model.transform;
      map.set(model.id, new THREE.Matrix4().compose(
        t.position,
        quaternionFromGlobalEuler(t.rotation),
        t.scale,
      ));
    }

    return map;
  }, [activeTransformOverrideModelId, models, transform]);

  // Projected meshes are heavy to build and identical for every pointer move of
  // one drag, so they are cached until the camera, the viewport or a model
  // transform makes them stale.
  const projectedModelMeshesRef = React.useRef<{
    matrices: Map<string, THREE.Matrix4>;
    cameraKey: string;
    viewportKey: string;
    meshes: Map<string, ProjectedMesh>;
  } | null>(null);

  const getProjectedModelMeshes = React.useCallback((rect: DOMRect, camera: THREE.Camera) => {
    const cameraKey = `${camera.projectionMatrix.elements.join(',')}|${camera.matrixWorldInverse.elements.join(',')}`;
    const viewportKey = `${rect.width}x${rect.height}`;
    const cached = projectedModelMeshesRef.current;

    if (
      cached
      && cached.matrices === modelMarqueeMatrices
      && cached.cameraKey === cameraKey
      && cached.viewportKey === viewportKey
    ) {
      return cached.meshes;
    }

    const meshes = new Map<string, ProjectedMesh>();
    for (const model of models) {
      if (!model.visible) continue;

      const matrix = modelMarqueeMatrices.get(model.id);
      const source = getCenteredPositionSource(model.geometry);
      if (!matrix || !source) continue;

      meshes.set(model.id, projectModelMesh(source, matrix, camera, rect));
    }

    projectedModelMeshesRef.current = { matrices: modelMarqueeMatrices, cameraKey, viewportKey, meshes };
    return meshes;
  }, [modelMarqueeMatrices, models]);

  // The outline of each model's raft, at the plate and at its top, so a drag
  // can catch the raft the same way it catches the model and its supports.
  const raftMarqueeRingsByModelId = React.useMemo(() => {
    const map = new Map<string, Array<Array<{ x: number; y: number; z: number }>>>();
    if (raftSettingsForBounds.bottomMode === 'off') return map;

    // The same base circles the rendered raft is built from, so the ring a drag
    // catches cannot disagree with the raft a user sees. This read only `roots`
    // before, which missed the types that carry their own inline root -- their
    // bases pushed the drawn raft out but not the grabbable outline.
    const circlesByModelId = new Map(raftBaseCirclesByModelKey);
    circlesByModelId.delete(RAFT_UNASSIGNED_MODEL_KEY);

    const thickness = raftSettingsForBounds.bottomMode === 'line'
      ? raftSettingsForBounds.lineHeightMm
      : raftSettingsForBounds.thickness;
    const chamferInset = Math.max(0, thickness) * Math.tan((Math.PI / 180) * (90 - Math.min(90, Math.max(45, raftSettingsForBounds.chamferAngle))));
    const wallInset = raftSettingsForBounds.wallEnabled ? Math.max(0, raftSettingsForBounds.wallThickness) : 0;
    const dynamicMargin = 0.2 + Math.max(chamferInset, wallInset);
    const raftMaxZ = thickness + (raftSettingsForBounds.wallEnabled ? raftSettingsForBounds.wallHeight : 0);

    for (const [modelId, circles] of circlesByModelId) {
      const baseProfile = computeFootprint(circles, { marginMm: dynamicMargin, samplesPerCircle: 24 });
      if (!baseProfile || baseProfile.length < 3) continue;

      const outerProfile = raftSettingsForBounds.wallEnabled
        ? computeRaftOuterBoundary(baseProfile, raftSettingsForBounds)
        : baseProfile;
      if (!outerProfile || outerProfile.length < 3) continue;

      map.set(modelId, [
        outerProfile.map((p) => ({ x: p.x, y: p.y, z: 0 })),
        outerProfile.map((p) => ({ x: p.x, y: p.y, z: raftMaxZ })),
      ]);
    }

    return map;
  }, [raftBaseCirclesByModelKey, raftSettingsForBounds]);

  // Every support drawn as the polyline that runs along it: root or host knot,
  // each joint in order, and the contact cone at the tip. Built once per state
  // change — the marquee walks this on every pointer move. A curved segment is
  // approximated by its chord.
  //
  // Keyed on the collections, not the snapshot: a hover writes the store, and
  // rebuilding this polyline for all ~7.5k supports on a hover it does not read
  // was pure allocation pressure.
  const supportMarqueeShapesCacheRef = React.useRef<{
    refs: readonly unknown[];
    shapes: SupportMarqueeShape[];
  } | null>(null);
  const supportMarqueeShapes = React.useMemo(() => {
    const refs = SUPPORT_COLLECTION_KEYS.map((key) => supportStateForBounds[key]);
    const cached = supportMarqueeShapesCacheRef.current;
    if (cached && sameCollectionRefs(cached.refs, refs)) return cached.shapes;
    const shapes = collectSupportMarqueeShapes(supportStateForBounds);
    supportMarqueeShapesCacheRef.current = { refs, shapes };
    return shapes;
  }, [supportStateForBounds]);

  const supportMarqueeShapesByModelId = React.useMemo(() => {
    const map = new Map<string, typeof supportMarqueeShapes>();
    for (const shape of supportMarqueeShapes) {
      if (!shape.modelId) continue;
      const forModel = map.get(shape.modelId);
      if (forModel) forModel.push(shape);
      else map.set(shape.modelId, [shape]);
    }
    return map;
  }, [supportMarqueeShapes]);

  const resolveMarqueeSelectedIds = React.useCallback((selection: {
    start: { x: number; y: number };
    current: { x: number; y: number };
  }) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const camera = cameraRef.current;
    if (!rect || !camera) return [] as string[];

    const projected = new THREE.Vector3();
    const projectWorldPoint = (point: THREE.Vector3) => {
      projected.copy(point).project(camera);
      if (
        !Number.isFinite(projected.x)
        || !Number.isFinite(projected.y)
        || !Number.isFinite(projected.z)
        || projected.z < -1
        || projected.z > 1
      ) {
        return null;
      }

      return {
        x: ((projected.x + 1) * 0.5) * rect.width,
        y: ((1 - projected.y) * 0.5) * rect.height,
        z: projected.z,
      };
    };

    if (customPrepareMarqueeSelection?.enabled) {
      return customPrepareMarqueeSelection.resolveSelection(selection, { projectWorldPoint });
    }

    const marqueeRect = marqueeRectForDrag(selection.start, selection.current);
    const marqueeMode = marqueeModeForDrag(selection.start, selection.current);
    const projectSupportPoints = makeSupportPointProjector(rect, camera);
    const projectedMeshes = getProjectedModelMeshes(rect, camera);

    const selectedIds: string[] = [];

    for (const model of models) {
      if (!model.visible) continue;

      const mesh = projectedMeshes.get(model.id);
      if (!mesh) continue;

      const meshHit = meshHitsMarquee(marqueeRect, mesh, marqueeMode);

      // A model is selected together with its supports: they are on screen, so
      // a drag has to enclose them too, and touching one touches the model.
      const supportShapes = supportMarqueeShapesByModelId.get(model.id) ?? [];
      const supportHit = marqueeMode === 'window'
        ? supportShapes.every((shape) => shapeHitsMarquee(
          marqueeRect,
          projectSupportPoints(shape.points),
          shape.struts,
          'window',
        ))
        : supportShapes.some((shape) => shapeHitsMarquee(
          marqueeRect,
          projectSupportPoints(shape.points),
          shape.struts,
          'crossing',
        ));

      const raftRings = raftMarqueeRingsByModelId.get(model.id) ?? [];
      const raftHit = marqueeMode === 'window'
        ? raftRings.every((ring) => ringHitsMarquee(marqueeRect, projectSupportPoints(ring), 'window'))
        : raftRings.some((ring) => ringHitsMarquee(marqueeRect, projectSupportPoints(ring), 'crossing'));

      const hit = marqueeMode === 'window'
        ? (meshHit && supportHit && raftHit)
        : (meshHit || supportHit || raftHit);
      if (hit) {
        selectedIds.push(model.id);
      }
    }

    return selectedIds;
  }, [
    customPrepareMarqueeSelection,
    getProjectedModelMeshes,
    models,
    raftMarqueeRingsByModelId,
    supportMarqueeShapesByModelId,
  ]);

  const resolveMarqueeSelectedSupportIds = React.useCallback((selection: {
    start: { x: number; y: number };
    current: { x: number; y: number };
  }) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const camera = cameraRef.current;
    if (!rect || !camera) return [] as string[];

    const marqueeRect = marqueeRectForDrag(selection.start, selection.current);
    const marqueeMode = marqueeModeForDrag(selection.start, selection.current);
    const projectSupportPoints = makeSupportPointProjector(rect, camera);

    const selectedSupportIds: string[] = [];

    // Support mode only draws the active model's supports (SupportRenderer's
    // `restrictToActiveModel`), so the marquee must not reach the rest.
    const restrictedToModelId = activeModelId || null;

    for (const shape of supportMarqueeShapes) {
      if (restrictedToModelId && shape.modelId !== restrictedToModelId) continue;
      if (shapeHitsMarquee(marqueeRect, projectSupportPoints(shape.points), shape.struts, marqueeMode)) {
        selectedSupportIds.push(shape.id);
      }
    }

    return selectedSupportIds;
  }, [activeModelId, supportMarqueeShapes]);

  const {
    marqueeSelection,
    isMarqueeSelecting,
    handleMarqueePointerDownCapture,
    handleMarqueePointerMoveCapture,
    endMarqueeSelection,
  } = useMarqueeSelectionHandlers({
    containerRef,
    interactionResetToken: interactionResetNonce,
    mode,
    prepareMarqueeEnabled: Boolean(mode === 'prepare' && (onMarqueeSelectionChange || customPrepareMarqueeSelection?.enabled)),
    allowPrepareMarqueeFromHover: Boolean(customPrepareMarqueeSelection?.enabled),
    prepareMarqueePublishesModelSelectionEvents: !customPrepareMarqueeSelection?.enabled,
    prepareMarqueeRequiresShift: !customPrepareMarqueeSelection?.enabled,
    isGizmoDragging,
    isPostGizmoInteractionGuardActive,
    hoveredModelId,
    supportHoveredCategory: supportStateForBounds.hoveredCategory,
    selectedModelIds,
    onMarqueeSelectionChange: customPrepareMarqueeSelection?.enabled
      ? customPrepareMarqueeSelection.onSelectionChange
      : onMarqueeSelectionChange,
    resolveMarqueeSelectedIds,
    resolveMarqueeSelectedSupportIds,
    suppressNextCanvasClickRef,
  });

  // The projected meshes are worth a few MB per model, and only a live drag
  // reads them.
  React.useEffect(() => {
    if (!marqueeSelection) projectedModelMeshesRef.current = null;
  }, [marqueeSelection]);

  const marqueeMode = React.useMemo(
    () => (marqueeSelection ? marqueeModeForDrag(marqueeSelection.start, marqueeSelection.current) : null),
    [marqueeSelection],
  );
  const marqueeHue = marqueeMode === 'crossing' ? 'var(--accent)' : 'var(--accent-secondary)';
  const marqueeModeLabel = marqueeMode === 'crossing'
    ? _(msg({
      message: 'Selection Mode: Contact (Right to Left)',
      comment: 'Shown while dragging a selection rectangle right to left, which takes every object the rectangle touches. Mirrors the CAD convention; keep it on one short line.',
    }))
    : _(msg({
      message: 'Selection Mode: Enclosed (Left to Right)',
      comment: 'Shown while dragging a selection rectangle left to right, which takes only the objects the rectangle fully encloses. Mirrors the CAD convention; keep it on one short line.',
    }));

  const marqueeCandidateIdSet = React.useMemo(() => {
    if (!marqueeSelection || mode !== 'prepare') return new Set<string>();

    const dragDx = marqueeSelection.current.x - marqueeSelection.start.x;
    const dragDy = marqueeSelection.current.y - marqueeSelection.start.y;
    const dragDistanceSq = (dragDx * dragDx) + (dragDy * dragDy);
    if (dragDistanceSq < 16) return new Set<string>();

    return new Set(resolveMarqueeSelectedIds(marqueeSelection));
  }, [marqueeSelection, mode, resolveMarqueeSelectedIds]);

  // Models the marquee would take if the drag ended now, so their supports can
  // tint along with them.
  const marqueeCandidateModelIds = React.useMemo(
    () => (isMarqueeSelecting ? Array.from(marqueeCandidateIdSet) : EMPTY_MODEL_ID_LIST),
    [isMarqueeSelecting, marqueeCandidateIdSet],
  );

  const supportMarqueeCandidateIdSet = React.useMemo(() => {
    if (!marqueeSelection || mode !== 'support') return new Set<string>();

    const dragDx = marqueeSelection.current.x - marqueeSelection.start.x;
    const dragDy = marqueeSelection.current.y - marqueeSelection.start.y;
    const dragDistanceSq = (dragDx * dragDx) + (dragDy * dragDy);
    if (dragDistanceSq < 16) return new Set<string>();

    return new Set(resolveMarqueeSelectedSupportIds(marqueeSelection));
  }, [marqueeSelection, mode, resolveMarqueeSelectedSupportIds]);

  const lassoPointerIdRef = React.useRef<number | null>(null);
  const lassoPointerStartRef = React.useRef<{ x: number; y: number } | null>(null);
  const [prepareLassoPath, setPrepareLassoPath] = React.useState<Array<{ x: number; y: number }> | null>(null);
  const isPrepareLassoActive = prepareLassoPath !== null;

  const projectPointToCanvas = React.useCallback((point: THREE.Vector3) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const camera = cameraRef.current;
    if (!rect || !camera) return null;

    const projected = point.clone().project(camera);
    if (
      !Number.isFinite(projected.x)
      || !Number.isFinite(projected.y)
      || !Number.isFinite(projected.z)
      || projected.z < -1
      || projected.z > 1
    ) {
      return null;
    }

    return {
      x: ((projected.x + 1) * 0.5) * rect.width,
      y: ((1 - projected.y) * 0.5) * rect.height,
      z: projected.z,
    };
  }, []);

  const handlePrepareLassoPointerDownCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!customPrepareLassoSelection?.enabled) return false;
    if (e.button !== 0 || e.metaKey || e.ctrlKey) return false;
    if (isGizmoDragging || isPostGizmoInteractionGuardActive || isOrbitInteracting || spaceMouseNavigationActive) {
      return false;
    }

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return false;
    const x = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
    const y = Math.min(rect.height, Math.max(0, e.clientY - rect.top));
    lassoPointerIdRef.current = e.pointerId;
    lassoPointerStartRef.current = { x, y };
    setPrepareLassoPath(null);
    return false;
  }, [
    containerRef,
    customPrepareLassoSelection?.enabled,
    isGizmoDragging,
    isOrbitInteracting,
    isPostGizmoInteractionGuardActive,
    spaceMouseNavigationActive,
    suppressNextCanvasClickRef,
  ]);

  const handlePrepareLassoPointerMoveCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!customPrepareLassoSelection?.enabled) return false;
    if (lassoPointerIdRef.current == null || e.pointerId !== lassoPointerIdRef.current) return false;

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return false;
    const x = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
    const y = Math.min(rect.height, Math.max(0, e.clientY - rect.top));
    const start = lassoPointerStartRef.current;
    if (!start) return false;

    setPrepareLassoPath((previous) => {
      if (!previous || previous.length === 0) {
        const dx = x - start.x;
        const dy = y - start.y;
        if ((dx * dx) + (dy * dy) < 16) {
          return previous;
        }

        suppressNextCanvasClickRef.current = true;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore capture failures
        }
        return [start, { x, y }];
      }

      const last = previous[previous.length - 1];
      if (!last) return previous;
      const dx = x - last.x;
      const dy = y - last.y;
      if ((dx * dx) + (dy * dy) < 9) {
        return previous;
      }
      return [...previous, { x, y }];
    });

    if (!isPrepareLassoActive) {
      return false;
    }

    suppressNextCanvasClickRef.current = true;
    e.preventDefault();
    e.stopPropagation();
    if (e.nativeEvent?.stopImmediatePropagation) e.nativeEvent.stopImmediatePropagation();
    return true;
  }, [containerRef, customPrepareLassoSelection?.enabled, isPrepareLassoActive, suppressNextCanvasClickRef]);

  const handlePrepareLassoPointerEndCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!customPrepareLassoSelection?.enabled) return false;
    if (lassoPointerIdRef.current == null || e.pointerId !== lassoPointerIdRef.current) return false;

    const path = prepareLassoPath;
    lassoPointerIdRef.current = null;
    lassoPointerStartRef.current = null;
    setPrepareLassoPath(null);

    if (!path || path.length < 3) {
      return false;
    }

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore release failures
    }

    // Snapshot altKey now — the resolver may be async (Rust round-trip on
    // release) and the pointer event must not be read after it settles.
    const altKey = e.altKey;
    const getCameraProjection = () => {
      const projectionRect = containerRef.current?.getBoundingClientRect();
      const projectionCamera = cameraRef.current;
      if (!projectionRect || !projectionCamera) return null;
      projectionCamera.updateMatrixWorld();
      const viewProj = projectionCamera.projectionMatrix
        .clone()
        .multiply(projectionCamera.matrixWorldInverse)
        .toArray();
      return {
        viewProj,
        rectWidth: projectionRect.width,
        rectHeight: projectionRect.height,
      };
    };

    Promise.resolve(
      customPrepareLassoSelection.resolveSelection(path, {
        projectWorldPoint: projectPointToCanvas,
        getCameraProjection,
      }),
    )
      .then((ids) => {
        customPrepareLassoSelection.onSelectionChange(ids, altKey);
      })
      .catch(() => {
        // Selection resolution failed (e.g. backend unavailable); leave the
        // blocked set unchanged rather than throwing from a pointer handler.
      });

    suppressNextCanvasClickRef.current = true;
    e.preventDefault();
    e.stopPropagation();
    if (e.nativeEvent?.stopImmediatePropagation) e.nativeEvent.stopImmediatePropagation();
    return true;
  }, [customPrepareLassoSelection, prepareLassoPath, projectPointToCanvas, suppressNextCanvasClickRef]);

  React.useEffect(() => {
    if (mode !== 'support' || !isMarqueeSelecting) {
      window.dispatchEvent(new CustomEvent('support-marquee-hover', {
        detail: { supportId: null, supportIds: [], modelId: null },
      }));
      return;
    }

    const supportIds = Array.from(supportMarqueeCandidateIdSet);
    const firstSupportId = supportIds[0] ?? null;
    window.dispatchEvent(new CustomEvent('support-marquee-hover', {
      detail: { supportId: firstSupportId, supportIds, modelId: null },
    }));
  }, [isMarqueeSelecting, mode, supportMarqueeCandidateIdSet]);

  const duplicatePreviewMeshOffset = React.useMemo(() => {
    if (!duplicatePreviewModel) return null;
    return new THREE.Vector3(
      -duplicatePreviewModel.geometry.center.x,
      -duplicatePreviewModel.geometry.center.y,
      -duplicatePreviewModel.geometry.center.z,
    );
  }, [duplicatePreviewModel]);

  const effectiveDuplicatePreviewTransforms = React.useMemo(() => {
    if (!duplicatePreviewTransforms || duplicatePreviewTransforms.length === 0) {
      return [] as Array<{ position: THREE.Vector3; rotation: THREE.Euler; scale: THREE.Vector3 }>;
    }

    if (!duplicateActivePreviewTransform) {
      return duplicatePreviewTransforms;
    }

    const source = duplicateActivePreviewTransform;
    const EPSILON = 1e-5;

    return duplicatePreviewTransforms.filter((candidate) => {
      const posMatch = candidate.position.distanceToSquared(source.position) <= EPSILON;
      const rotMatch =
        Math.abs(candidate.rotation.x - source.rotation.x) <= EPSILON
        && Math.abs(candidate.rotation.y - source.rotation.y) <= EPSILON
        && Math.abs(candidate.rotation.z - source.rotation.z) <= EPSILON;
      const scaleMatch = candidate.scale.distanceToSquared(source.scale) <= EPSILON;
      return !(posMatch && rotMatch && scaleMatch);
    });
  }, [duplicateActivePreviewTransform, duplicatePreviewTransforms]);

  const duplicateSupportPreviewDeltas = React.useMemo(() => {
    if (!duplicatePreviewModel || effectiveDuplicatePreviewTransforms.length === 0) {
      return [] as THREE.Matrix4[];
    }

    const sourceMatrix = new THREE.Matrix4().compose(
      duplicatePreviewModel.transform.position,
      quaternionFromGlobalEuler(duplicatePreviewModel.transform.rotation),
      duplicatePreviewModel.transform.scale,
    );
    const invSource = sourceMatrix.clone().invert();

    return effectiveDuplicatePreviewTransforms.map((previewTransform) => {
      const targetMatrix = new THREE.Matrix4().compose(
        previewTransform.position,
        quaternionFromGlobalEuler(previewTransform.rotation),
        previewTransform.scale,
      );
      return targetMatrix.multiply(invSource.clone());
    });
  }, [duplicatePreviewModel, effectiveDuplicatePreviewTransforms]);

  const duplicateActiveSupportPreviewDelta = React.useMemo(() => {
    if (!duplicatePreviewModel || !duplicateActivePreviewTransform) return null;

    const oldSourceTransform = duplicatePreviewModel.transform;
    const targetSourceTransform = duplicateActivePreviewTransform;

    let sourceSupportAnchor: THREE.Vector3 | null = null;
    let sourceSupportAnchorCount = 0;

    for (const root of Object.values(supportStateForBounds.roots)) {
      if (root.modelId !== duplicatePreviewModel.id) continue;
      if (!sourceSupportAnchor) sourceSupportAnchor = new THREE.Vector3();
      sourceSupportAnchor.add(root.transform.pos);
      sourceSupportAnchorCount += 1;
    }


    if (sourceSupportAnchor && sourceSupportAnchorCount > 0) {
      sourceSupportAnchor.multiplyScalar(1 / sourceSupportAnchorCount);
    }

    const sourceToTarget = targetSourceTransform.position.clone().sub(oldSourceTransform.position);
    const sourceToTargetLenSq = sourceToTarget.lengthSq();

    let supportBasisTransform = oldSourceTransform;
    if (sourceSupportAnchor && sourceToTargetLenSq > 1e-8) {
      const anchorProgress = sourceSupportAnchor.clone().sub(oldSourceTransform.position).dot(sourceToTarget) / sourceToTargetLenSq;
      // If source supports are already at least halfway to the target slot,
      // treat them as committed and avoid applying the offset twice.
      if (anchorProgress >= 0.5) {
        supportBasisTransform = targetSourceTransform;
      }
    } else {
      const sourceModelFromStore = modelById.get(duplicatePreviewModel.id);
      if (sourceModelFromStore?.transform) {
        supportBasisTransform = sourceModelFromStore.transform;
      }
    }

    const sourceMatrix = new THREE.Matrix4().compose(
      supportBasisTransform.position,
      quaternionFromGlobalEuler(supportBasisTransform.rotation),
      supportBasisTransform.scale,
    );
    const targetMatrix = new THREE.Matrix4().compose(
      targetSourceTransform.position,
      quaternionFromGlobalEuler(targetSourceTransform.rotation),
      targetSourceTransform.scale,
    );

    return targetMatrix.multiply(sourceMatrix.clone().invert());
  }, [duplicateActivePreviewTransform, duplicatePreviewModel, modelById, supportStateForBounds.roots]);

  const duplicateSourceSupportPreviewModelId = React.useMemo(() => {
    if (!hideDuplicateSourceDuringApply) return null;
    if (!duplicatePreviewModel || !duplicateActiveSupportPreviewDelta) return null;
    return duplicatePreviewModel.id;
  }, [duplicateActiveSupportPreviewDelta, duplicatePreviewModel, hideDuplicateSourceDuringApply]);

  const arrangeSupportPreviewDeltas = React.useMemo(() => {
    if (!arrangeArrayPreviewItems || arrangeArrayPreviewItems.length === 0) {
      return [] as Array<{ modelId: string; delta: THREE.Matrix4 }>;
    }

    return arrangeArrayPreviewItems.map((item) => {
      const sourceTransform = (
        activeModelId
        && transform
        && item.model.id === activeModelId
      )
        ? transform
        : item.model.transform;

      const sourceMatrix = new THREE.Matrix4().compose(
        sourceTransform.position,
        quaternionFromGlobalEuler(sourceTransform.rotation),
        sourceTransform.scale,
      );

      const targetMatrix = new THREE.Matrix4().compose(
        item.transform.position,
        quaternionFromGlobalEuler(item.transform.rotation),
        item.transform.scale,
      );

      return {
        modelId: item.model.id,
        delta: targetMatrix.multiply(sourceMatrix.clone().invert()),
      };
    }).filter(({ modelId }) => !(useActiveModelAttachedSupportProxy && !!activeModelId && modelId === activeModelId));
  }, [activeModelId, arrangeArrayPreviewItems, transform, useActiveModelAttachedSupportProxy]);

  const SUPPORT_GHOST_PROXY_SIMPLIFY_THRESHOLD = 6;

  const supportGhostPreviewLayerCount = React.useMemo(() => {
    return duplicateSupportPreviewDeltas.length + arrangeSupportPreviewDeltas.length + (duplicateSourceSupportPreviewModelId ? 1 : 0);
  }, [arrangeSupportPreviewDeltas.length, duplicateSourceSupportPreviewModelId, duplicateSupportPreviewDeltas.length]);

  const renderSupportGhostPreviews = supportGhostPreviewLayerCount > 0;
  const useSimplifiedSupportGhostProxy = supportGhostPreviewLayerCount > SUPPORT_GHOST_PROXY_SIMPLIFY_THRESHOLD;

  const renderDuplicateSourceSupportGhostPreview = !!duplicateSourceSupportPreviewModelId && !!duplicateActiveSupportPreviewDelta;

  const arrangeSupportPreviewModelIds = React.useMemo(() => {
    if (!arrangeArrayPreviewItems || arrangeArrayPreviewItems.length === 0) return [] as string[];
    return Array.from(new Set(arrangeArrayPreviewItems.map((item) => item.model.id)));
  }, [arrangeArrayPreviewItems]);

  const arrangeArraySourceModelIdSet = React.useMemo(() => {
    if (!arrangeArrayPreviewItems || arrangeArrayPreviewItems.length === 0) return new Set<string>();
    return new Set(arrangeArrayPreviewItems.map((item) => item.model.id));
  }, [arrangeArrayPreviewItems]);

  const supportBaseExcludeModelIds = React.useMemo(() => {
    const ids = [...multiGizmoSupportPreviewIds];
    if (arrangeSupportPreviewModelIds.length > 0) {
      ids.push(...arrangeSupportPreviewModelIds);
    }
    if (renderDuplicateSourceSupportGhostPreview && duplicateSourceSupportPreviewModelId) {
      ids.push(duplicateSourceSupportPreviewModelId);
    }
    if (useActiveModelAttachedSupportProxy && activeModelId) ids.push(activeModelId);
    // When a model is hidden via the model manager panel, its supports should
    // also be hidden so they don't float orphaned in the scene.
    for (const model of models) {
      if (!model.visible) ids.push(model.id);
    }
    return Array.from(new Set(ids));
  }, [
    activeModelId,
    arrangeSupportPreviewModelIds,
    duplicateSourceSupportPreviewModelId,
    models,
    multiGizmoSupportPreviewIds,
    renderDuplicateSourceSupportGhostPreview,
    useActiveModelAttachedSupportProxy,
  ]);

  // The models the scene still holds, for the merged-support cache: an entry
  // whose model is gone is released instead of waiting for a walk the cache may
  // never run (it is disabled outside Prepare).
  const prepareMergedSupportLiveModelIds = React.useMemo(
    () => new Set(modelsProp.map((model) => model.id)),
    [modelsProp],
  );

  // The Prepare merged support layer: one walk and one merged geometry per
  // model, shared by every mounted mesh. Enabled only in Prepare, so opening
  // Support never merges anything; the builds drain in idle slices after the
  // frame that entered Prepare.
  const prepareMergedSupports = usePrepareMergedSupportCache({
    enabled: PREPARE_MERGED_SUPPORTS && mode === 'prepare' && perfLayerEnabled('merged'),
    includeDetailedPrimitives: true,
    interiorView,
    cavityGeometryByModelId,
    modelWorldInverseById,
    liveModelIds: prepareMergedSupportLiveModelIds,
    suspended: isOrbitInteracting || isWheelZoomInteracting || spaceMouseNavigationActive || isGizmoDragging || selectDragPressed || isCameraFocusTransitionActive || cameraIntroRunId > cameraIntroCompletedRunId,
  });

  // Models whose supports the merged meshes draw, so the world support proxy
  // must not draw them as well. Their rafts stay in the world layers.
  const prepareMergedSupportProxyExcludeModelIds = React.useMemo(
    () => (PREPARE_MERGED_SUPPORTS && mode === 'prepare'
      ? Array.from(prepareMergedSupports.readyModelIds)
      : EMPTY_STRING_LIST),
    [mode, prepareMergedSupports.readyModelIds],
  );

  // Models whose support *preview* another layer draws at a delta (multi-gizmo
  // ghosts, the duplicate source, arrange ghosts). The merged mesh sits inside
  // the model group, so during those previews it would draw the same supports
  // as the ghost; the ghost keeps them until the gesture commits.
  const prepareMergedSupportPreviewModelIdSet = React.useMemo(() => {
    if (!PREPARE_MERGED_SUPPORTS || mode !== 'prepare') return null;
    if (
      multiGizmoSupportPreviewIds.length === 0
      && arrangeSupportPreviewModelIds.length === 0
      && !(renderDuplicateSourceSupportGhostPreview && duplicateSourceSupportPreviewModelId)
    ) {
      return null;
    }
    const ids = new Set<string>(multiGizmoSupportPreviewIds);
    for (const id of arrangeSupportPreviewModelIds) ids.add(id);
    if (renderDuplicateSourceSupportGhostPreview && duplicateSourceSupportPreviewModelId) {
      ids.add(duplicateSourceSupportPreviewModelId);
    }
    return ids;
  }, [
    arrangeSupportPreviewModelIds,
    duplicateSourceSupportPreviewModelId,
    mode,
    multiGizmoSupportPreviewIds,
    renderDuplicateSourceSupportGhostPreview,
  ]);

  const arrangeGhostPreviewGroups = React.useMemo(() => {
    if (!arrangeArrayPreviewItems || arrangeArrayPreviewItems.length === 0) {
      return [] as Array<{ model: LoadedModel; transforms: GhostPreviewTransform[] }>;
    }

    const groups = new Map<string, { model: LoadedModel; transforms: GhostPreviewTransform[] }>();
    for (const item of arrangeArrayPreviewItems) {
      const existing = groups.get(item.model.id);
      if (existing) {
        existing.transforms.push(item.transform);
      } else {
        groups.set(item.model.id, {
          model: item.model,
          transforms: [item.transform],
        });
      }
    }

    return Array.from(groups.values());
  }, [arrangeArrayPreviewItems]);

  const hideFootprintOutlineForPreview = React.useMemo(() => {
    // Both tools that put ghosts on the plate: a ghost is what the outline would otherwise
    // be traced under, and drawing the outline for every selected model while the ghosts
    // are up is the expensive half of the pair. The Duplicate tool is its own rail mode,
    // so it has to be named here — it was not, which is why its ghosts kept the outlines.
    if (mode !== 'prepare' || (transformMode !== 'arrange' && transformMode !== 'duplicate')) return false;

    const hasArrangePreview = arrangeGhostPreviewGroups.length > 0 || arrangeSupportPreviewDeltas.length > 0;
    const hasDuplicatePreview = effectiveDuplicatePreviewTransforms.length > 0 || !!duplicateActivePreviewTransform;

    return hasArrangePreview || hasDuplicatePreview;
  }, [
    arrangeGhostPreviewGroups.length,
    arrangeSupportPreviewDeltas.length,
    duplicateActivePreviewTransform,
    effectiveDuplicatePreviewTransforms.length,
    mode,
    transformMode,
  ]);

  const activeModelTransform = React.useMemo(() => {
    if (!activeModel) return null;
    // The live manager transform is only the truth while a drag is driving it.
    // At rest the store owns the model, and a manager value left over from a
    // gesture (or a linked peer's propagation) must not move the gizmo.
    const live = isGizmoDragging || isGizmoRetargeting;
    if (live && transform && activeModelId === activeModel.id) return transform;
    return activeModel.transform;
  }, [activeModel, activeModelId, isGizmoDragging, isGizmoRetargeting, transform]);

  // Local space puts the gizmo in the model's own frame: its arrows point along the
  // model's axes and its rings turn about them. A multi-selection has no single
  // frame to borrow, so it stays on the world axes.
  const gizmoUsesLocalFrame = localTransformSpace && !isMultiGizmoSelection;

  const gizmoFrameQuaternion = React.useMemo(() => (
    gizmoUsesLocalFrame && activeModelTransform
      ? quaternionFromGlobalEuler(activeModelTransform.rotation)
      : new THREE.Quaternion()
  ), [activeModelTransform, gizmoUsesLocalFrame]);

  const gizmoFrameRotation = React.useMemo<[number, number, number]>(() => {
    // The gizmo group takes an XYZ-ordered Euler, so the model's global-axis
    // rotation has to travel through a quaternion to arrive unchanged.
    const frame = new THREE.Euler().setFromQuaternion(gizmoFrameQuaternion, 'XYZ');
    return [frame.x, frame.y, frame.z];
  }, [gizmoFrameQuaternion]);

  /**
   * Where a gizmo handle's axis points in world coordinates. Handles with no axis
   * of their own (the centre nub) get a zero vector, which reads as horizontal.
   */
  const gizmoAxisWorldDirection = React.useCallback((axis?: 'x' | 'y' | 'z') => new THREE.Vector3(
    axis === 'x' ? 1 : 0,
    axis === 'y' ? 1 : 0,
    axis === 'z' ? 1 : 0,
  ).applyQuaternion(gizmoFrameQuaternion), [gizmoFrameQuaternion]);

  /**
   * The frame a rotation drag turns about, frozen at the grab. In local space that
   * is the model's orientation when the drag started — and since a rotation about
   * an axis leaves that same axis where it was, holding it for the whole gesture is
   * exact, not an approximation. Identity in world space.
   */
  const gizmoRotationFrameRef = React.useRef(new THREE.Quaternion());

  const multiGizmoCenter = React.useMemo(() => {
    if (!isMultiGizmoSelection || selectedTransformableModelIds.length === 0) return null;

    return getSelectionGizmoCenter(selectedTransformableModelIds, (modelId) => {
      const preview = multiGizmoPreviewTransformsById[modelId];
      if (preview) return preview.position;

      const model = models.find((entry) => entry.id === modelId);
      if (!model) return undefined;
      const sourceTransform = (modelId === activeModelId && liveActiveTransformForMultiPreview)
        ? liveActiveTransformForMultiPreview
        : model.transform;
      return sourceTransform.position;
    });
  }, [
    activeModelId,
    isMultiGizmoSelection,
    models,
    multiGizmoPreviewTransformsById,
    selectedTransformableModelIds,
    liveActiveTransformForMultiPreview,
    transform,
  ]);

  React.useEffect(() => {
    if (!isMultiGizmoSelection) return;
    if (!multiGizmoCenter) return;
    setMultiGizmoAnchorPosition(multiGizmoCenter);
  }, [isMultiGizmoSelection, multiGizmoCenter, setMultiGizmoAnchorPosition]);

  const selectDragCandidateRef = React.useRef<{
    modelId: string;
    clientX: number;
    clientY: number;
  } | null>(null);
  const dragCornerCageRefs = React.useRef<Record<string, THREE.LineSegments | null>>({});
  /**
   * The corner buffer per model, created once.
   *
   * `<bufferAttribute args={[...]} />` recreates the attribute whenever `args`
   * changes, and a freshly built `Float32Array` changes identity on every
   * render — which wiped the positions the cage had just written. That is why
   * the corners flickered on a press and only settled once a move kept
   * rewriting them. Each model needs its own buffer: the cage writes into it.
   */
  const dragCornerCagePositionsRef = React.useRef(new Map<string, [Float32Array, number]>());
  const dragCornerCagePrimeRafRef = React.useRef<number | null>(null);
  const dragCornerCageUpdateRafRef = React.useRef<number | null>(null);
  const dragCornerCageBaseBoundsRef = React.useRef<Record<string, THREE.Box3>>({});
  const dragCornerCageBaseTransformsRef = React.useRef<Record<string, ModelTransform>>({});
  const dragCornerCageCurrentMatrixRef = React.useRef(new THREE.Matrix4());
  const dragCornerCageBaseMatrixRef = React.useRef(new THREE.Matrix4());
  const dragCornerCageDeltaMatrixRef = React.useRef(new THREE.Matrix4());
  const dragCornerCageBoundsScratchRef = React.useRef(new THREE.Box3());
  const dragCornerCageCornerScratchRef = React.useRef([
    new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(),
    new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(),
  ]);

  const clearDragCornerCageBaseData = React.useCallback(() => {
    dragCornerCageBaseBoundsRef.current = {};
    dragCornerCageBaseTransformsRef.current = {};
  }, []);

  const cancelPendingDragCornerCagePrime = React.useCallback(() => {
    if (dragCornerCagePrimeRafRef.current === null || typeof window === 'undefined') return;
    window.cancelAnimationFrame(dragCornerCagePrimeRafRef.current);
    dragCornerCagePrimeRafRef.current = null;
  }, []);

  const cancelPendingDragCornerCageUpdate = React.useCallback(() => {
    if (dragCornerCageUpdateRafRef.current === null || typeof window === 'undefined') return;
    window.cancelAnimationFrame(dragCornerCageUpdateRafRef.current);
    dragCornerCageUpdateRafRef.current = null;
  }, []);

  const captureDragCornerCageBaseData = React.useCallback((ids: string[], activeBefore: ModelTransform | null) => {
    const baseBounds: Record<string, THREE.Box3> = {};
    const baseTransforms: Record<string, ModelTransform> = {};

    for (const modelId of ids) {
      const model = modelById.get(modelId);
      if (!model || !model.visible) continue;

      const beforeTransform = (modelId === activeModelId && activeBefore)
        ? activeBefore
        : model.transform;

      const bounds = computeModelWorldBounds(model, beforeTransform, buildVolumeBounds);
      if (!bounds || bounds.isEmpty()) continue;

      baseBounds[modelId] = bounds.clone();
      baseTransforms[modelId] = {
        position: beforeTransform.position.clone(),
        rotation: beforeTransform.rotation.clone(),
        scale: beforeTransform.scale.clone(),
      };
    }

    dragCornerCageBaseBoundsRef.current = baseBounds;
    dragCornerCageBaseTransformsRef.current = baseTransforms;
  }, [activeModelId, buildVolumeBounds, computeModelWorldBounds, modelById]);

  const transformBoundsByDelta = React.useCallback((baseBounds: THREE.Box3, delta: THREE.Matrix4): THREE.Box3 => {
    const min = baseBounds.min;
    const max = baseBounds.max;
    const corners = dragCornerCageCornerScratchRef.current;

    corners[0].set(min.x, min.y, min.z);
    corners[1].set(max.x, min.y, min.z);
    corners[2].set(max.x, max.y, min.z);
    corners[3].set(min.x, max.y, min.z);
    corners[4].set(min.x, min.y, max.z);
    corners[5].set(max.x, min.y, max.z);
    corners[6].set(max.x, max.y, max.z);
    corners[7].set(min.x, max.y, max.z);

    const out = dragCornerCageBoundsScratchRef.current;
    out.makeEmpty();
    for (const corner of corners) {
      corner.applyMatrix4(delta);
      out.expandByPoint(corner);
    }
    return out;
  }, []);

  const resolveLiveTransformForCage = React.useCallback((modelId: string, model: LoadedModel): ModelTransform => {
    const liveGroup = meshRefs.current[modelId];
    if (!liveGroup) {
      if (modelId === activeModelId) {
        const activeLiveDrag = (
          isGizmoDragging
          || isGizmoRetargeting
          || isPostGizmoInteractionGuardActive
        )
          ? liveDragTransformRef.current
          : null;
        return activeLiveDrag ?? transform ?? model.transform;
      }
      return multiGizmoPreviewTransformsById[modelId] ?? model.transform;
    }

    return {
      position: liveGroup.position.clone(),
      rotation: new THREE.Euler().setFromQuaternion(liveGroup.quaternion, 'ZYX'),
      scale: liveGroup.scale.clone(),
    };
  }, [
    activeModelId,
    isGizmoDragging,
    isGizmoRetargeting,
    isPostGizmoInteractionGuardActive,
    multiGizmoPreviewTransformsById,
    transform,
  ]);

  const dragCornerCageModelIds = React.useMemo(() => {
    if (mode !== 'prepare') return [] as string[];
    // Modify mode shows the cage only while a gizmo drag is running; Select mode
    // shows it from the moment the model is pressed (grabbed) through the end of
    // the drag — not just while the model is actively moving — and it follows the
    // model as it moves.
    if (transformMode === 'select') {
      // The cage follows the model the pointer is on, not the active model: a
      // press on another model sets the candidate in the same event, while
      // `activeModelId` only arrives with the next commit. Reading the active
      // model here drew the *previous* model's corners for the frames in
      // between.
      const targetModelId = selectDragCandidateRef.current?.modelId ?? activeModelId;
      if (!targetModelId) return [] as string[];
      if (!selectDragPressed && !isGizmoDragging) return [] as string[];
      return modelById.get(targetModelId)?.visible ? [targetModelId] : ([] as string[]);
    }
    if (transformMode !== 'transform') return [] as string[];
    if (!isGizmoDragging || !activeModelId) return [] as string[];

    const ids = isMultiGizmoSelection
      ? selectedTransformableModelIds
      : [activeModelId];

    return ids.filter((modelId) => {
      const model = modelById.get(modelId);
      return !!model?.visible;
    });
  }, [activeModelId, isGizmoDragging, isMultiGizmoSelection, mode, modelById, selectDragPressed, selectedTransformableModelIds, transformMode]);

  const updateDragCornerCagesNow = React.useCallback(() => {
    const activeCageIds = new Set(dragCornerCageModelIds);
    // A cage whose model is no longer in the set must not keep drawing, however
    // briefly: a mount that React has not retired yet would still render.
    for (const [modelId, line] of Object.entries(dragCornerCageRefs.current)) {
      if (line && !activeCageIds.has(modelId)) line.visible = false;
    }

    if (dragCornerCageModelIds.length === 0) {
      return;
    }

    for (let i = 0; i < dragCornerCageModelIds.length; i += 1) {
      const modelId = dragCornerCageModelIds[i];
      const line = dragCornerCageRefs.current[modelId];
      if (!line) continue;

      const model = modelById.get(modelId);
      if (!model || !model.visible) {
        line.visible = false;
        continue;
      }

      const effectiveTransform = resolveLiveTransformForCage(modelId, model);

      const baseBounds = dragCornerCageBaseBoundsRef.current[modelId];
      const baseTransform = dragCornerCageBaseTransformsRef.current[modelId];

      let bounds: THREE.Box3;
      if (baseBounds && baseTransform) {
        const currentMatrix = dragCornerCageCurrentMatrixRef.current.copy(composeModelTransformMatrix(effectiveTransform));
        const baseMatrix = dragCornerCageBaseMatrixRef.current.copy(composeModelTransformMatrix(baseTransform));
        const delta = dragCornerCageDeltaMatrixRef.current.multiplyMatrices(currentMatrix, baseMatrix.invert());
        bounds = transformBoundsByDelta(baseBounds, delta);
      } else {
        // During initial drag-start, base cage data is primed asynchronously.
        // Avoid expensive fallback world-bounds computation in per-pointer-move path.
        if (isGizmoDragging) {
          line.visible = false;
          continue;
        }
        bounds = computeModelWorldBounds(model, effectiveTransform, buildVolumeBounds);
      }

      if (!bounds || bounds.isEmpty()) {
        line.visible = false;
        continue;
      }

      const positionAttribute = line.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!positionAttribute) continue;

      const targetArray = positionAttribute.array as Float32Array;
      if (targetArray.length !== (8 * 3 * 2 * 3)) continue;

      writeCornerOnlyWireframePositions(targetArray, bounds, 2.5);
      positionAttribute.needsUpdate = true;

      line.visible = true;
    }
  }, [
    buildVolumeBounds,
    composeModelTransformMatrix,
    computeModelWorldBounds,
    dragCornerCageModelIds,
    isGizmoDragging,
    modelById,
    resolveLiveTransformForCage,
    transformBoundsByDelta,
  ]);

  const requestDragCornerCageUpdate = React.useCallback(() => {
    if (typeof window === 'undefined') {
      updateDragCornerCagesNow();
      return;
    }
    if (dragCornerCageUpdateRafRef.current !== null) return;
    dragCornerCageUpdateRafRef.current = window.requestAnimationFrame(() => {
      dragCornerCageUpdateRafRef.current = null;
      updateDragCornerCagesNow();
    });
  }, [updateDragCornerCagesNow]);

  const scheduleDragCornerCagePrime = React.useCallback((ids: string[], activeBefore: ModelTransform | null) => {
    if (typeof window === 'undefined') return;
    cancelPendingDragCornerCagePrime();
    dragCornerCagePrimeRafRef.current = window.requestAnimationFrame(() => {
      dragCornerCagePrimeRafRef.current = null;
      captureDragCornerCageBaseData(ids, activeBefore);
      updateDragCornerCagesNow();
    });
  }, [cancelPendingDragCornerCagePrime, captureDragCornerCageBaseData, updateDragCornerCagesNow]);

  const updateDragCornerCagePulseOnly = React.useCallback(() => {
    if (dragCornerCageModelIds.length === 0) return;
    const now = performance.now();

    for (let i = 0; i < dragCornerCageModelIds.length; i += 1) {
      const modelId = dragCornerCageModelIds[i];
      const line = dragCornerCageRefs.current[modelId];
      if (!line || !line.visible) continue;

      const pulse = 0.78 + (0.22 * (0.5 + (0.5 * Math.sin((now * 0.008) + (i * 0.65)))));
      const material = line.material;
      if (Array.isArray(material)) {
        material.forEach((m) => {
          const lineMaterial = m as THREE.LineBasicMaterial;
          lineMaterial.opacity = pulse;
        });
      } else if (material) {
        (material as THREE.LineBasicMaterial).opacity = pulse;
      }
    }
  }, [dragCornerCageModelIds]);

  React.useEffect(() => {
    if (dragCornerCageModelIds.length === 0) {
      cancelPendingDragCornerCagePrime();
      cancelPendingDragCornerCageUpdate();
      updateDragCornerCagesNow();
      return;
    }

    // Prime geometry on next paint to keep gizmo pointer-down responsive,
    // especially for very large models/support graphs.
    const primeRaf = typeof window !== 'undefined'
      ? window.requestAnimationFrame(() => {
          updateDragCornerCagesNow();
        })
      : null;

    let rafId: number | null = null;
    const tick = () => {
      updateDragCornerCagePulseOnly();
      rafId = window.requestAnimationFrame(tick);
    };

    tick();

    return () => {
      if (primeRaf !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(primeRaf);
      }
      cancelPendingDragCornerCageUpdate();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [
    activeModelId,
    buildVolumeBounds,
    composeModelTransformMatrix,
    computeModelWorldBounds,
    dragCornerCageModelIds,
    transformBoundsByDelta,
    models,
    cancelPendingDragCornerCagePrime,
    cancelPendingDragCornerCageUpdate,
    updateDragCornerCagePulseOnly,
    updateDragCornerCagesNow,
  ]);

  React.useEffect(() => {
    return () => {
      cancelPendingDragCornerCagePrime();
      cancelPendingDragCornerCageUpdate();
    };
  }, [cancelPendingDragCornerCagePrime, cancelPendingDragCornerCageUpdate]);

  const satDebugTargets = React.useMemo(() => {
    if (!activeBuildVolumeSettings.showSliceSatBoundingMesh) return [] as Array<{
      id: string;
      geometry: LoadedModel['geometry'];
      transform: ModelTransform;
    }>;

    if (!activeBuildVolumeSettings.showSliceSatBoundingMeshForAllModels) {
      if (!activeModel || !activeModelTransform) return [];
      return [{ id: activeModel.id, geometry: activeModel.geometry, transform: activeModelTransform }];
    }

    return models
      .filter((model) => model.visible)
      .map((model) => ({
        id: model.id,
        geometry: model.geometry,
        transform: (model.id === activeModelId && transform) ? transform : model.transform,
      }));
  }, [
    activeBuildVolumeSettings.showSliceSatBoundingMesh,
    activeBuildVolumeSettings.showSliceSatBoundingMeshForAllModels,
    activeModel,
    activeModelId,
    activeModelTransform,
    models,
    transform,
  ]);

  const resolveFootprintOutlineTarget = React.useCallback((id: string): FootprintOutlineTarget | null => {
    const model = modelById.get(id);
    if (!model || !model.visible) return null;
    return {
      id,
      geometry: model.geometry,
      transform: (id === activeModelId && transform) ? transform : model.transform,
    };
  }, [activeModelId, modelById, transform]);

  const footprintOutlineTargets = React.useMemo(() => {
    const ids = selectedTransformableModelIds.length > 0
      ? selectedTransformableModelIds
      : activeModelId
        ? [activeModelId]
        : settledHoveredModelId
          ? [settledHoveredModelId]
          : [];

    const seen = new Set<string>();
    const targets: FootprintOutlineTarget[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const target = resolveFootprintOutlineTarget(id);
      if (target) targets.push(target);
    }
    return targets;
  }, [
    activeModelId,
    resolveFootprintOutlineTarget,
    selectedTransformableModelIds,
    settledHoveredModelId,
  ]);

  /**
   * Models every raft has to clear: a model standing on the plate would
   * otherwise have the raft's base run through it. Built here because the
   * active model's live transform lives here (its entry in `models` is stale
   * while a gizmo drag is in flight).
   */
  /**
   * The visible models' plate footprints, which the raft is trimmed by.
   *
   * Deliberately *not* the active model's live transform. The clearance is where
   * the models stand, not where a gizmo is dragging them, and the live transform
   * is a frame behind a selection: taking it made this list depend on
   * `activeModelId`, so choosing a model rebuilt it twice - once with the previous
   * model's transform - and with it the raft clearance, every raft mesh and the
   * footprint clustering behind them, ~700 ms on a scene with 1109 roots. The
   * outline display keeps its own live-transform targets (see
   * `footprintOutlineTargets`).
   */
  const plateClearanceTargets = React.useMemo<PlateFootprintSource[]>(
    () => models
      .filter((model) => model.visible)
      .map((model) => ({
        geometry: model.geometry,
        transform: model.transform,
      })),
    [models],
  );

  const crossSectionStencilSourceVersion = React.useMemo(() => ({
    supportRenderRefreshNonce,
    supportDragTransactionId,
    isGizmoDragging,
    effectiveHoldSupportDragDelta,
    // Every support collection the registry declares, so a new type is covered
    // without editing this key.
    ...Object.fromEntries(
      SUPPORT_COLLECTION_KEYS.map((key) => [`support_${key}`, supportStateForBounds[key]]),
    ),
    raftBottomMode: raftSettingsForBounds.bottomMode,
    raftThickness: raftSettingsForBounds.thickness,
    raftLineHeightMm: raftSettingsForBounds.lineHeightMm,
    raftWallEnabled: raftSettingsForBounds.wallEnabled,
    raftWallHeight: raftSettingsForBounds.wallHeight,
    raftChamferAngle: raftSettingsForBounds.chamferAngle,
    // Model-level signals: ensure the cross-section rebuilds when models are
    // added, removed, copied, or transformed (supports may be attached to a
    // model whose transform drives their rendered world positions).
    models,
    transform,
  }), [
    effectiveHoldSupportDragDelta,
    isGizmoDragging,
    models,
    raftSettingsForBounds.bottomMode,
    raftSettingsForBounds.chamferAngle,
    raftSettingsForBounds.lineHeightMm,
    raftSettingsForBounds.thickness,
    raftSettingsForBounds.wallEnabled,
    raftSettingsForBounds.wallHeight,
    supportStateForBounds,
    supportDragTransactionId,
    supportRenderRefreshNonce,
    transform,
  ]);

  const crossSectionPlaneWidthMm = Math.max(
    1,
    (activeBuildVolumeSettings?.widthMm ?? 200) + 24,
  );
  const crossSectionPlaneHeightMm = Math.max(
    1,
    (activeBuildVolumeSettings?.depthMm ?? 200) + 24,
  );
  /**
   * Where to lay the cap plane: over the bed being worked on. The plane spans one build
   * volume, so left at the origin it covers the first bed and nothing else — which is why the
   * pink scrubbing stencil appeared on plate 1 while another bed was being sliced.
   */
  const crossSectionPlaneOffsetMm = React.useMemo(
    () => ({ dxMm: activePlateFrame?.dxMm ?? 0, dyMm: activePlateFrame?.dyMm ?? 0 }),
    [activePlateFrame?.dxMm, activePlateFrame?.dyMm],
  );

  const introControllerBounds = introBoundsSnapshot;

  const introControllerRunId = cameraIntroRunId;

  // Radius of the scene around the orbit target, used to size the orthographic
  // depth range so it tracks the dolly radius instead of a blanket constant.
  const orthoSceneRadiusMm = React.useMemo(() => {
    let radius = 0;
    if (introBoundsSnapshot && !introBoundsSnapshot.isEmpty()) {
      radius = introBoundsSnapshot.getBoundingSphere(new THREE.Sphere()).radius;
    }
    const buildRadius = 0.5 * Math.hypot(
      activeBuildVolumeSettings.widthMm,
      activeBuildVolumeSettings.depthMm,
      activeBuildVolumeSettings.maxZMm,
    );
    return Math.max(radius, buildRadius) + 200;
  }, [
    activeBuildVolumeSettings.depthMm,
    activeBuildVolumeSettings.maxZMm,
    activeBuildVolumeSettings.widthMm,
    introBoundsSnapshot,
  ]);

  const selectedSpaceMousePivotPoint = React.useMemo(() => {
    if (!activeModel?.visible) return null;

    const bounds = modelWorldBounds.get(activeModel.id) ?? computeModelWorldBounds(activeModel);
    if (bounds.isEmpty()) return null;

    return bounds.getCenter(new THREE.Vector3());
  }, [activeModel, computeModelWorldBounds, modelWorldBounds]);

  const supportAutoTargetModelIdRef = React.useRef<string | null | undefined>(undefined);

  const spaceMousePivotCandidates = React.useMemo(() => {
    const centers: THREE.Vector3[] = [];

    for (const model of models) {
      if (!model.visible) continue;
      const bounds = modelWorldBounds.get(model.id) ?? computeModelWorldBounds(model);
      if (bounds.isEmpty()) continue;
      centers.push(bounds.getCenter(new THREE.Vector3()));
    }

    return centers;
  }, [computeModelWorldBounds, modelWorldBounds, models]);

  const [entryDropOffsets, setEntryDropOffsets] = React.useState<Record<string, number>>({});
  const [modeEntryFramingRunId, setModeEntryFramingRunId] = React.useState(0);
  const [modeExitRestoreRunId, setModeExitRestoreRunId] = React.useState(0);
  const knownModelIdsRef = React.useRef<Set<string>>(new Set());
  const prevTransformModeRef = React.useRef<TransformMode | undefined>(transformMode);
  const entryAnimRef = React.useRef<Record<string, { startMs: number | null; fromZ: number; skipBounce: boolean }>>({});
  const pendingEntryAnimRef = React.useRef<Record<string, { fromZ: number; runId: number; skipBounce: boolean }>>({});
  const isIntroAnimating = cameraIntroRunId > cameraIntroCompletedRunId;
  const isHomeResetAnimating = cameraHomeResetRunId > cameraHomeResetCompletedRunId;
  const hasModelsOnPlate = models.length > 0;
  const cameraInteractionCycleEnabled = hasModelsOnPlate && !isIntroAnimating && !isHomeResetAnimating;
  /**
   * Whether the camera answers the pointer at all. Named once because two things need
   * the same answer: the props OrbitControls is handed, and the stale-disable recovery,
   * which has to know when a disable is the app's own rather than an animation's.
   */
  const cameraInteractionEnabled = cameraInteractionCycleEnabled
    && !((mode === 'prepare' || mode === 'support') && transformMode === 'supportBlockers' && blockerStrokeActive)
    && !isGizmoDragging
    && !isMarqueeSelecting
    && !isPlacementActive
    && !organicCutDragging;
  const isDropAnimating = Object.keys(entryDropOffsets).length > 0;
  const dynamicDpr: [number, number] = isLinux
    ? [1, 1]
    : (isIntroAnimating || isDropAnimating || isGizmoDragging || isGizmoRetargeting)
      ? [1, 1.5]
      : [1, 10];

  React.useEffect(() => {
    modelDropOffsetsRef.current = entryDropOffsets;
  }, [entryDropOffsets]);

  const stopActiveModelDropAnimation = React.useCallback(() => {
    if (!activeModelId) return;

    delete entryAnimRef.current[activeModelId];
    delete pendingEntryAnimRef.current[activeModelId];

    setEntryDropOffsets((previous) => {
      if (previous[activeModelId] == null) return previous;
      const next = { ...previous };
      delete next[activeModelId];
      return next;
    });
  }, [activeModelId]);

  React.useEffect(() => {
    const prevMode = prevTransformModeRef.current;
    const prevIsPresentationMode = prevMode === 'arrange';
    const nextIsPresentationMode = transformMode === 'arrange';
    const enteringArrangeOrDuplicate = mode === 'prepare' && nextIsPresentationMode && !prevIsPresentationMode;
    const leavingArrangeOrDuplicate = mode === 'prepare' && prevIsPresentationMode && !nextIsPresentationMode;

    if (enteringArrangeOrDuplicate) {
      setModeEntryFramingRunId((id) => id + 1);
    }

    if (leavingArrangeOrDuplicate) {
      setModeExitRestoreRunId((id) => id + 1);
    }

    prevTransformModeRef.current = transformMode;
  }, [mode, transformMode]);

  React.useEffect(() => {
    const currentIds = new Set(models.map((model) => model.id));
    const initialDropOffsets: Record<string, number> = {};
    const shouldDeferLargeModelDrop = cameraIntroRunId > cameraIntroCompletedRunId;

    // Start animation for newly added mesh files
    for (const model of models) {
      const isKnown = knownModelIdsRef.current.has(model.id);
      if (isKnown) continue;

      knownModelIdsRef.current.add(model.id);

      const isMeshFile = model.fileUrl.startsWith('blob:') || /\.(stl|3mf)$/i.test(model.name);
      if (!isMeshFile) continue;

      const dropFrom = Math.max(16, Math.min(64, model.geometry.size.z * 0.45));
      const disableDropAnimation = model.polygonCount >= LARGE_MODEL_DROP_DEFER_THRESHOLD_POLYS;
      if (disableDropAnimation) continue;

      const skipBounce = model.polygonCount >= LARGE_MODEL_BOUNCE_THRESHOLD_POLYS;
      const deferDrop = shouldDeferLargeModelDrop && model.polygonCount >= LARGE_MODEL_DROP_DEFER_THRESHOLD_POLYS;

      if (deferDrop) {
        pendingEntryAnimRef.current[model.id] = {
          fromZ: dropFrom,
          runId: cameraIntroRunId,
          skipBounce,
        };
      } else {
        // Start timer on the first rendered animation frame.
        // This keeps the drop motion intact even if initial GPU upload blocks
        // the main thread for hundreds of milliseconds.
        entryAnimRef.current[model.id] = {
          startMs: null,
          fromZ: dropFrom,
          skipBounce,
        };
        initialDropOffsets[model.id] = dropFrom;
      }
    }

    // Cleanup removed models
    const nextKnown = new Set<string>();
    for (const id of knownModelIdsRef.current) {
      if (currentIds.has(id)) {
        nextKnown.add(id);
      } else {
        delete entryAnimRef.current[id];
        delete pendingEntryAnimRef.current[id];
      }
    }
    knownModelIdsRef.current = nextKnown;

    setEntryDropOffsets((previous) => {
      const next: Record<string, number> = {
        ...initialDropOffsets,
      };
      Object.entries(previous).forEach(([id, offset]) => {
        if (currentIds.has(id) && offset > 0.0001 && next[id] == null) {
          next[id] = offset;
        }
      });
      return next;
    });
  }, [cameraIntroCompletedRunId, cameraIntroRunId, models]);

  React.useEffect(() => {
    const pendingEntries = Object.entries(pendingEntryAnimRef.current).filter(([, pending]) => pending.runId <= cameraIntroCompletedRunId);
    if (pendingEntries.length === 0) return;

    const activatedOffsets: Record<string, number> = {};

    for (const [id, pending] of pendingEntries) {
      entryAnimRef.current[id] = {
        startMs: null,
        fromZ: pending.fromZ,
        skipBounce: pending.skipBounce,
      };
      activatedOffsets[id] = pending.fromZ;
      delete pendingEntryAnimRef.current[id];
    }

    setEntryDropOffsets((previous) => ({
      ...previous,
      ...activatedOffsets,
    }));
  }, [cameraIntroCompletedRunId]);

  React.useEffect(() => {
    let frame = 0;

    const tick = () => {
      const entries = Object.entries(entryAnimRef.current);
      if (entries.length === 0) return;

      const now = performance.now();
      const nextOffsets: Record<string, number> = {};

      for (const [id, animation] of entries) {
        if (animation.startMs == null) {
          animation.startMs = now;
          nextOffsets[id] = animation.fromZ;
          continue;
        }

        const t = Math.min(1, (now - animation.startMs) / DROP_ANIMATION_DURATION_MS);

        // Drop -> impact -> optional rebound -> settle
        const impactT = animation.skipBounce ? 1 : 0.72;
        let zOffset = 0;

        if (t < impactT) {
          const p = t / impactT;
          // Accelerating descent for more weight
          zOffset = animation.fromZ * (1 - p * p);
        } else if (!animation.skipBounce) {
          const q = (t - impactT) / (1 - impactT);
          // One clear rebound arc after impact (rubber-ball feel)
          const reboundHeight = Math.max(4.5, animation.fromZ * 0.2);
          zOffset = reboundHeight * 4 * q * (1 - q);
        }

        if (t >= 1 || zOffset <= 0.0001) {
          delete entryAnimRef.current[id];
        } else {
          nextOffsets[id] = zOffset;
        }
      }

      setEntryDropOffsets(nextOffsets);

      if (Object.keys(entryAnimRef.current).length > 0) {
        frame = requestAnimationFrame(tick);
      }
    };

    if (Object.keys(entryAnimRef.current).length > 0) {
      frame = requestAnimationFrame(tick);
    }

    return () => {
      if (frame) cancelAnimationFrame(frame);
    };
  }, [cameraIntroCompletedRunId, models.length]);

  // Interaction State
  const { isDraggingHandle } = useCurveInteractionState();
  const interactionWarning = useInteractionWarning();

  const gatePlacementPreview = <T,>(typeId: SupportTypeId, preview: T | null | undefined): T | null => {
    if (!preview || isDraggingHandle || suppressSupportPlacementPreviewRendering) return null;

    const descriptor = getSupportTypeDescriptor(typeId);
    if (descriptor.previewRequiresOwnMode && !activePlacementModes[typeId]) return null;

    if (descriptor.previewYieldsToOtherModes) {
      if (blockSupportPlacement) return null;
      const displaced = SUPPORT_TYPES.some((other: { id: SupportTypeId; placementModeDisplacesDefault?: boolean }) =>
        other.id !== typeId && other.placementModeDisplacesDefault && activePlacementModes[other.id]);
      if (displaced || isPlacementPreviewForType(placementPreviews, BRANCH_FAMILY_PLACEMENT_OWNER)) return null;
    }

    return preview;
  };

  const gatedPlacementPreviews: SupportPlacementPreviews = Object.fromEntries(
    SUPPORT_TYPES
      .filter((descriptor) => descriptor.hasPlacementPreview)
      .map((descriptor) => [descriptor.id, gatePlacementPreview(descriptor.id, placementPreviews[descriptor.id])]),
  );

  // Listen for selection events to show/hide gizmo
  React.useEffect(() => {
    const handleModelClicked = () => setIsModelSelected(true);
    const handleModelDeselected = () => setIsModelSelected(false);

    window.addEventListener('model-clicked', handleModelClicked);
    window.addEventListener('model-deselected', handleModelDeselected);

    return () => {
      window.removeEventListener('model-clicked', handleModelClicked);
      window.removeEventListener('model-deselected', handleModelDeselected);
    };
  }, []);

  React.useEffect(() => {
    if (mode !== 'prepare') return;
    if (!onActiveModelChange) return;

    let wasEscapePressed = false;

    const unsubscribe = hotkeyStore.subscribe((state) => {
      const active = state.activeKeys;
      const isEscapePressed = active.has('escape');
      const isEscapeJustPressed = isEscapePressed && !wasEscapePressed;

      if (isEscapeJustPressed) {
        // A gizmo handle being dragged owns Escape: it calls the gesture off and
        // puts back what it had changed. Dropping the selection instead pulled
        // the tool out from under a live drag, which left it unable to end.
        if (cancelActiveGizmoDrag()) {
          wasEscapePressed = isEscapePressed;
          return;
        }

        if (!activeModelId && (!selectedModelIds || selectedModelIds.length === 0)) {
          wasEscapePressed = isEscapePressed;
          return;
        }

        selectModelFromScene(null);
        window.dispatchEvent(new CustomEvent('model-deselected'));
      }

      wasEscapePressed = isEscapePressed;
    });

    return unsubscribe;
  }, [activeModelId, mode, selectModelFromScene, selectedModelIds]);

  React.useEffect(() => {
    if (mode !== 'support') {
      supportPathfindingDebugLastTapMsRef.current = 0;
      setShowSupportPathfindingTuningSuggestions(false);
      return;
    }

    let wasJPressed = false;
    let wasMPressed = false;

    const unsubscribe = hotkeyStore.subscribe((state) => {
      const active = state.activeKeys;
      const isJPressed = active.has('j');
      const isMPressed = active.has('m');

      const isJJustPressed = isJPressed && !wasJPressed;
      const isMJustPressed = isMPressed && !wasMPressed;

      if (isMJustPressed && supportPathfindingDebugState.enabled) {
        toggleSupportPathfindingDebugTuningEnabled();
        setShowSupportPathfindingTuningSuggestions((prev) => !prev);
      }

      if (isJJustPressed) {
        const nowMs = performance.now();
        const elapsedMs = nowMs - supportPathfindingDebugLastTapMsRef.current;
        supportPathfindingDebugLastTapMsRef.current = nowMs;

        if (elapsedMs <= SUPPORT_PATHFINDING_DEBUG_DOUBLE_TAP_WINDOW_MS) {
          toggleSupportPathfindingDebugEnabled();
          supportPathfindingDebugLastTapMsRef.current = 0;
        }
      }

      wasJPressed = isJPressed;
      wasMPressed = isMPressed;
    });

    return unsubscribe;
  }, [mode, supportPathfindingDebugState.enabled]);

  React.useEffect(() => {
    if (supportPathfindingDebugState.enabled) return;
    setShowSupportPathfindingTuningSuggestions(false);
  }, [supportPathfindingDebugState.enabled]);

  // Handle canvas background clicks (deselect support)
  const handleCanvasClick = React.useCallback(
    (e: React.MouseEvent) => {
      if (!cameraInteractionCycleEnabled) return;

      const target = e.target as HTMLElement | null;
      // Canvas whitespace deselection is handled via R3F onPointerMissed for reliable hit/miss detection.
      if (target?.tagName === 'CANVAS') {
        return;
      }

      if (isMarqueeSelecting) {
        return;
      }

      if (window.__modelClickedThisFrame) {
        return;
      }

      // If a gizmo drag just ended, ignore this click
      if (suppressNextCanvasClickRef.current || (window as any).__gizmoDragEndedThisFrame) {
        suppressNextCanvasClickRef.current = false;
        (window as any).__gizmoDragEndedThisFrame = false;
        e.stopPropagation();
        // @ts-ignore
        if (e.nativeEvent?.stopImmediatePropagation) e.nativeEvent.stopImmediatePropagation();
        return;
      }

      // Non-canvas background clicks should not affect 3D selection state.
      return;
    },
    [cameraInteractionCycleEnabled, isMarqueeSelecting, mode],
  );

  const handleScenePointerMissed = React.useCallback(() => {
    if (!cameraInteractionCycleEnabled) return;
    if (isMarqueeSelecting) return;
    if (isPlacementActive) return;
    // The selection click may already have been applied on pointer-down; the
    // one-frame flag can expire before R3F dispatches the missed click, so a
    // model selected by its supports was deselected again in the same gesture.
    if (window.__modelClickedThisFrame) return;
    if (performance.now() < (window.__modelClickGuardUntil ?? 0)) return;
    if (orbitInteractionActiveRef.current || spaceMouseNavigationActive) return;

    if (suppressNextCanvasClickRef.current || (window as any).__gizmoDragEndedThisFrame) {
      suppressNextCanvasClickRef.current = false;
      (window as any).__gizmoDragEndedThisFrame = false;
      return;
    }

    if (mode === 'prepare') {
      if (onActiveModelChange) {
        selectModelFromScene(null);
      }
      window.dispatchEvent(new CustomEvent('model-deselected'));
      return;
    }

    if (mode === 'support') {
      if (supportStateForBounds.hoveredCategory === 'contactDisk') return;
      clearSupportSelection();
    }
  }, [cameraInteractionCycleEnabled, isMarqueeSelecting, mode, onActiveModelChange, selectModelFromScene, spaceMouseNavigationActive, supportStateForBounds.hoveredCategory, isPlacementActive]);

  React.useEffect(() => {
    updateCameraBelowBuildPlate();
  }, [updateCameraBelowBuildPlate]);

  // The below-plate flag flips early for UX smoothness. To avoid rapid
  // mount/unmount churn near a single opacity cutoff while orbiting, keep a
  // hysteresis state for plate-contact primitive culling.
  const [plateContactCullActive, setPlateContactCullActive] = React.useState(false);

  React.useEffect(() => {
    const ENTER_CULL_OPACITY = 0.04;
    const EXIT_CULL_OPACITY = 0.12;

    setPlateContactCullActive((prev) => {
      if (!isCameraBelowBuildPlate) {
        return false;
      }

      if (prev) {
        return buildPlateOpacity < EXIT_CULL_OPACITY;
      }

      return buildPlateOpacity <= ENTER_CULL_OPACITY;
    });
  }, [buildPlateOpacity, isCameraBelowBuildPlate]);

  const hidePlateContactPrimitives = plateContactCullActive || ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing');
  const hideRaftPrimitives = (mode === 'support' && plateContactCullActive) || ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing');
  const hideGridHelpers = false;
  // A layer scrub is not a camera gesture: it moves the cross-section, and
  // switching the scene's level of detail for it rebuilt the model geometry on
  // both ends of every drag. That rebuild cost far more than the scrub saved.
  const navigationLodActive = isOrbitInteracting || isWheelZoomInteracting || spaceMouseNavigationActive || isGizmoDragging || isGizmoRetargeting;
  /**
   * The active model's supports/raft always live in their own attached layer;
   * the world layer always excludes that model.
   *
   * They used to fold into the world layer for the duration of an orbit, which
   * saved 124 draw calls while the camera moved. That saving was not free: the
   * exclusion change at the start and end of every gesture re-rendered the whole
   * support layer and ran its per-instance hide pass over ~78k instances, and
   * the React flush happens inside the pointerdown/pointerup task. The profiler
   * measured a 62 ms long animation frame at orbit start, 48 ms of it blocking,
   * with `onPointerDown` on the stack. Full-plate orbit holds 165 fps at 404
   * calls without the fold, so the 124 calls were not buying anything.
   */
  const worldSupportExcludeModelId = activeModelId;
  const worldSupportExcludeModelIds = supportProxyExcludeModelIds;
  const suppressSupportProxyPointerInteraction = supportCreationModeActive || !modelPickerEnabled;
  // Supports and raft answer hover and presses like their model in the tools that
  // select by clicking the model: Select and Move.
  const supportsAnswerPointer = transformMode === 'select' || transformMode === 'transform';

  const updateOrbitControlSpeeds = React.useCallback(() => {
    const controls = orbitControlsRef.current;
    const camera = cameraRef.current;
    if (!controls || !camera) return;

    const normalizedTrackpadZoomAcceleration = cameraTrackpadZoomAcceleration / DEFAULT_CAMERA_TRACKPAD_SETTINGS.zoomAcceleration;

    if (cameraFeelPreset === 'raw') {
      controls.rotateSpeed = 1.0;
      controls.panSpeed = 1.0;
      controls.zoomSpeed = normalizedTrackpadZoomAcceleration;
      return;
    }

    const distanceToTarget = camera.position.distanceTo(controls.target);
    const sceneScale = Math.max(
      activeBuildVolumeSettings.widthMm,
      activeBuildVolumeSettings.depthMm,
      activeBuildVolumeSettings.maxZMm,
      1,
    );

    const normalizedDistance = THREE.MathUtils.clamp(distanceToTarget / Math.max(1, sceneScale * 0.75), 0.35, 3.6);
    const feelTuningByPreset: Record<CameraFeelPreset, {
      accelerationExponent: number;
      rotateBase: number;
      panBase: number;
      zoomBase: number;
      rotateMin: number;
      rotateMax: number;
      panMin: number;
      panMax: number;
      zoomMin: number;
      zoomMax: number;
      responseLerp: number;
    }> = {
      raw: {
        accelerationExponent: 0,
        rotateBase: 1.0,
        panBase: 1.0,
        zoomBase: 1.0,
        rotateMin: 1.0,
        rotateMax: 1.0,
        panMin: 1.0,
        panMax: 1.0,
        zoomMin: 1.0,
        zoomMax: 1.0,
        responseLerp: 1.0,
      },
      precise: {
        accelerationExponent: 0.5,
        rotateBase: 0.72,
        panBase: 0.82,
        zoomBase: 1.25,
        rotateMin: 0.45,
        rotateMax: 1.45,
        panMin: 0.45,
        panMax: 1.9,
        zoomMin: 0.75,
        zoomMax: 2.8,
        responseLerp: 0.14,
      },
      balanced: {
        accelerationExponent: 0.42,
        rotateBase: 0.85,
        panBase: 1.0,
        zoomBase: 1.45,
        rotateMin: 0.6,
        rotateMax: 1.9,
        panMin: 0.65,
        panMax: 2.4,
        zoomMin: 0.95,
        zoomMax: 3.4,
        responseLerp: 0.2,
      },
      fast: {
        accelerationExponent: 0.34,
        rotateBase: 1.03,
        panBase: 1.2,
        zoomBase: 1.75,
        rotateMin: 0.75,
        rotateMax: 2.25,
        panMin: 0.8,
        panMax: 2.8,
        zoomMin: 1.2,
        zoomMax: 4.0,
        responseLerp: 0.26,
      },
    };

    const tuning = feelTuningByPreset[cameraFeelPreset] ?? feelTuningByPreset.balanced;
    const acceleration = Math.pow(normalizedDistance, tuning.accelerationExponent);

    const targetRotateSpeed = THREE.MathUtils.clamp(tuning.rotateBase * acceleration, tuning.rotateMin, tuning.rotateMax);
    const targetPanSpeed = THREE.MathUtils.clamp(tuning.panBase * acceleration, tuning.panMin, tuning.panMax);
    const targetZoomSpeed = THREE.MathUtils.clamp(
      tuning.zoomBase * acceleration * normalizedTrackpadZoomAcceleration,
      tuning.zoomMin * normalizedTrackpadZoomAcceleration,
      tuning.zoomMax * normalizedTrackpadZoomAcceleration,
    );

    controls.rotateSpeed = THREE.MathUtils.lerp(controls.rotateSpeed, targetRotateSpeed, tuning.responseLerp);
    controls.panSpeed = THREE.MathUtils.lerp(controls.panSpeed, targetPanSpeed, tuning.responseLerp);
    controls.zoomSpeed = THREE.MathUtils.lerp(controls.zoomSpeed, targetZoomSpeed, tuning.responseLerp);
  }, [
    activeBuildVolumeSettings.depthMm,
    activeBuildVolumeSettings.maxZMm,
    activeBuildVolumeSettings.widthMm,
    cameraTrackpadZoomAcceleration,
    cameraFeelPreset,
  ]);

  React.useEffect(() => {
    updateOrbitControlSpeeds();
  }, [updateOrbitControlSpeeds]);

  const navigationResumeDelayMs = React.useMemo(() => {
    if (cameraFeelPreset === 'raw') return 0;
    if (cameraFeelPreset === 'precise') return 320;
    if (cameraFeelPreset === 'fast') return 150;
    return 220;
  }, [cameraFeelPreset]);

  // How long the camera takes to cover most of the distance to its target pose,
  // for both the trackpad gesture and the wheel zoom. Zero for `raw`, which
  // applies the pose the frame it is read — the discrete motion each had before
  // smoothing existed. The other presets mirror the damping OrbitControls
  // applies to a mouse drag, so every input device lands on the same feel. Well
  // inside both pose release windows, so the residual is sub-pixel by the time a
  // pose is dropped and no travel is truncated.
  const cameraPoseTauMs = React.useMemo(() => {
    if (cameraFeelPreset === 'raw') return 0;
    if (cameraFeelPreset === 'precise') return 70;
    if (cameraFeelPreset === 'fast') return 40;
    return 55;
  }, [cameraFeelPreset]);

  React.useEffect(() => {
    navigationResumeDelayRef.current = navigationResumeDelayMs;
  }, [navigationResumeDelayMs]);

  const forceEndWheelZoomInteraction = React.useCallback(() => {
    if (typeof window === 'undefined') return;

    if (wheelZoomEndTimeoutRef.current !== null) {
      window.clearTimeout(wheelZoomEndTimeoutRef.current);
      wheelZoomEndTimeoutRef.current = null;
    }

    if (!wheelZoomInteractionActiveRef.current) return;

    wheelZoomInteractionActiveRef.current = false;
    setIsWheelZoomInteracting(false);
    window.dispatchEvent(new CustomEvent('picking-zoom-end', {
      detail: { resumeAfterMs: navigationResumeDelayMs },
    }));
  }, [navigationResumeDelayMs]);

  const beginWheelZoomInteraction = React.useCallback(() => {
    if (wheelZoomInteractionActiveRef.current) return;
    wheelZoomInteractionActiveRef.current = true;
    setIsWheelZoomInteracting(true);
    window.dispatchEvent(new Event('picking-zoom-start'));
  }, []);

  // The interaction outlives the last wheel event: the camera is still easing
  // onto the zoom pose, and picking must not resume under a moving camera.
  const scheduleWheelZoomInteractionEnd = React.useCallback(() => {
    if (typeof window === 'undefined') return;
    if (wheelZoomEndTimeoutRef.current !== null) {
      window.clearTimeout(wheelZoomEndTimeoutRef.current);
    }
    wheelZoomEndTimeoutRef.current = window.setTimeout(() => {
      wheelZoomEndTimeoutRef.current = null;
      forceEndWheelZoomInteraction();
    }, Math.max(120, cameraPoseTauMs * 3));
  }, [cameraPoseTauMs, forceEndWheelZoomInteraction]);

  const clearPendingTrackpadGestureEnd = React.useCallback(() => {
    if (typeof window === 'undefined') return;
    if (trackpadGestureEndTimeoutRef.current === null) return;
    window.clearTimeout(trackpadGestureEndTimeoutRef.current);
    trackpadGestureEndTimeoutRef.current = null;
  }, []);

  const applyTrackpadGesture = React.useCallback((action: TrackpadGestureAction, event: WheelEvent) => {
    const camera = cameraRef.current;
    const controls = orbitControlsRef.current;
    const container = containerRef.current;
    if (!camera || !controls || controls.enabled === false || !container) return false;

    const rect = container.getBoundingClientRect();

    // The camera is *not* moved here. Each event is folded into the pose the
    // gesture is asking for, and `TrackpadGesturePoseApplier` eases the camera
    // onto it once per frame, so trackpad motion arrives at frame cadence
    // instead of as one discrete step per wheel event. Seeding happens after
    // `handleOrbitStart` has fired `picking-orbit-start`, so the pose inherits
    // the re-levelled up-vector rather than a SpaceMouse roll.
    const now = performance.now();
    let pose = trackpadPoseRef.current;
    if (!pose || now - trackpadPoseLastEventAtRef.current > TRACKPAD_POSE_RELEASE_MS) {
      pose = createTrackpadGesturePose();
      seedTrackpadGesturePose(pose, camera, controls.target);
      trackpadPoseRef.current = pose;
    }
    trackpadPoseLastEventAtRef.current = now;

    if (action === 'pan') {
      if (!applyTrackpadPanToPose(pose, camera, event.deltaX, event.deltaY, rect.height, cameraTrackpadPanAcceleration)) {
        return false;
      }
      return true;
    }

    applyTrackpadOrbitToPose(pose, event.deltaX, event.deltaY, cameraTrackpadOrbitAcceleration);
    return true;
  }, [cameraTrackpadOrbitAcceleration, cameraTrackpadPanAcceleration]);

  // Every wheel inside the canvas is handled in the capture-phase listener that
  // owns gestures and zoom, and it stops propagation, so this effect only needs
  // the ways a zoom interaction can be cut short.
  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const forceZoomInteractionEnd = () => {
      forceEndWheelZoomInteraction();
    };

    window.addEventListener('pointerup', forceZoomInteractionEnd, true);
    window.addEventListener('pointercancel', forceZoomInteractionEnd, true);
    window.addEventListener('mouseup', forceZoomInteractionEnd, true);
    window.addEventListener('contextmenu', forceZoomInteractionEnd, true);
    window.addEventListener('blur', forceZoomInteractionEnd);
    document.addEventListener('visibilitychange', forceZoomInteractionEnd);

    return () => {
      window.removeEventListener('pointerup', forceZoomInteractionEnd, true);
      window.removeEventListener('pointercancel', forceZoomInteractionEnd, true);
      window.removeEventListener('mouseup', forceZoomInteractionEnd, true);
      window.removeEventListener('contextmenu', forceZoomInteractionEnd, true);
      window.removeEventListener('blur', forceZoomInteractionEnd);
      document.removeEventListener('visibilitychange', forceZoomInteractionEnd);
      forceEndWheelZoomInteraction();
    };
  }, [forceEndWheelZoomInteraction]);

  React.useEffect(() => {
    return () => {
      if (typeof window === 'undefined') return;
      if (wheelZoomEndTimeoutRef.current !== null) {
        window.clearTimeout(wheelZoomEndTimeoutRef.current);
      }
      wheelZoomEndTimeoutRef.current = null;
      wheelZoomInteractionActiveRef.current = false;
      if (trackpadGestureEndTimeoutRef.current !== null) {
        window.clearTimeout(trackpadGestureEndTimeoutRef.current);
      }
      trackpadGestureEndTimeoutRef.current = null;
      trackpadGestureActionRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    const dispatchProgress = (detail: DiagnosticsBenchmarkProgressDetail) => {
      window.dispatchEvent(new CustomEvent(DIAGNOSTICS_BENCHMARK_PROGRESS_EVENT, { detail }));
    };

    const computeStats = (samplesMs: number[], durationMs: number): DiagnosticsBenchmarkStats => {
      const cleaned = samplesMs.filter((v) => Number.isFinite(v) && v > 0);
      if (cleaned.length === 0) {
        return {
          sampleCount: 0,
          durationMs,
          fpsAvg: 0,
          fpsMin: 0,
          fpsMax: 0,
          frameTimeAvgMs: 0,
          frameTimeP95Ms: 0,
          frameTimeMaxMs: 0,
        };
      }

      const sorted = [...cleaned].sort((a, b) => a - b);
      const sum = cleaned.reduce((acc, v) => acc + v, 0);
      const avg = sum / cleaned.length;
      const max = sorted[sorted.length - 1] ?? 0;
      const p95Index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
      const p95 = sorted[p95Index] ?? max;
      const minFrame = sorted[0] ?? avg;
      const avgFps = avg > 0 ? 1000 / avg : 0;
      const minFps = max > 0 ? 1000 / max : 0;
      const maxFps = minFrame > 0 ? 1000 / minFrame : 0;

      return {
        sampleCount: cleaned.length,
        durationMs,
        fpsAvg: avgFps,
        fpsMin: minFps,
        fpsMax: maxFps,
        frameTimeAvgMs: avg,
        frameTimeP95Ms: p95,
        frameTimeMaxMs: max,
      };
    };

    const runBenchmark = async (requestId: string, stressProfile: DiagnosticsBenchmarkStressProfile) => {
      const controls = orbitControlsRef.current;
      const camera = cameraRef.current;

      if (!controls || !camera) {
        dispatchProgress({
          requestId,
          status: 'error',
          message: 'Scene controls are not ready yet. Try again in a moment.',
        });
        return;
      }

      if (benchmarkRunIdRef.current) {
        dispatchProgress({
          requestId,
          status: 'error',
          message: 'A benchmark run is already in progress.',
        });
        return;
      }

      if (models.length === 0) {
        dispatchProgress({
          requestId,
          status: 'error',
          message: 'Benchmark requires at least one loaded model.',
        });
        return;
      }

      benchmarkRunIdRef.current = requestId;
      dispatchProgress({ requestId, status: 'started', message: `Preparing ${stressProfile} 3D orbit sweeps…` });

      const startedAt = performance.now();
      const startedAtIso = new Date().toISOString();
      const controlsSnapshot = {
        enabled: (controls as any).enabled !== false,
        position: camera.position.clone(),
        target: controls.target.clone(),
        zoom: camera instanceof THREE.OrthographicCamera ? camera.zoom : null,
      };

      const restoreControls = () => {
        camera.position.copy(controlsSnapshot.position);
        controls.target.copy(controlsSnapshot.target);
        if (camera instanceof THREE.OrthographicCamera && controlsSnapshot.zoom != null) {
          camera.zoom = controlsSnapshot.zoom;
          camera.updateProjectionMatrix();
        }
        (controls as any).enabled = controlsSnapshot.enabled;
        controls.update();
      };

      await withCleanupAsync(async () => {
        const attempted = await attemptAsync(async () => {
          (controls as any).enabled = false;
          orbitInteractionActiveRef.current = true;
          orbitInteractionMovedRef.current = true;
          setIsOrbitInteracting(true);
          window.dispatchEvent(new Event('picking-orbit-start'));

          const visibleBounds = models
            .filter((model) => model.visible)
            .map((model) => modelWorldBounds.get(model.id))
            .filter((box): box is THREE.Box3 => !!box && !box.isEmpty());

          const center = new THREE.Vector3();
          if (visibleBounds.length > 0) {
            const union = visibleBounds[0].clone();
            for (let i = 1; i < visibleBounds.length; i += 1) {
              union.union(visibleBounds[i]);
            }
            union.getCenter(center);
          } else {
            center.copy(controls.target);
          }

          const initialOffset = camera.position.clone().sub(controls.target);
          if (initialOffset.lengthSq() < 1e-6) {
            initialOffset.set(0, -120, 80);
          }

          const baseRadius3d = Math.max(18, initialOffset.length());
          const initialAzimuth = Math.atan2(initialOffset.y, initialOffset.x);
          const horizontalRadius = Math.max(1e-6, Math.hypot(initialOffset.x, initialOffset.y));
          const initialElevation = Math.atan2(initialOffset.z, horizontalRadius);

          const phaseProfilesByStress: Record<DiagnosticsBenchmarkStressProfile, Array<{
            phase: DiagnosticsBenchmarkPhaseName;
            durationMs: number;
            azimuthTurns: number;
            elevationCycles: number;
            elevationAmplitudeDeg: number;
            radialPulseCycles: number;
            radialAmplitude: number;
          }>> = {
            quick: [
              { phase: 'slow', durationMs: 3500, azimuthTurns: 0.8, elevationCycles: 0.8, elevationAmplitudeDeg: 18, radialPulseCycles: 0.6, radialAmplitude: 0.04 },
              { phase: 'medium', durationMs: 2600, azimuthTurns: 1.1, elevationCycles: 1.1, elevationAmplitudeDeg: 24, radialPulseCycles: 0.85, radialAmplitude: 0.055 },
              { phase: 'fast', durationMs: 2000, azimuthTurns: 1.45, elevationCycles: 1.35, elevationAmplitudeDeg: 30, radialPulseCycles: 1.2, radialAmplitude: 0.07 },
            ],
            standard: [
              { phase: 'slow', durationMs: 9000, azimuthTurns: 1.1, elevationCycles: 1.0, elevationAmplitudeDeg: 22, radialPulseCycles: 0.8, radialAmplitude: 0.05 },
              { phase: 'medium', durationMs: 6000, azimuthTurns: 1.5, elevationCycles: 1.4, elevationAmplitudeDeg: 28, radialPulseCycles: 1.15, radialAmplitude: 0.07 },
              { phase: 'fast', durationMs: 4200, azimuthTurns: 2.1, elevationCycles: 1.9, elevationAmplitudeDeg: 34, radialPulseCycles: 1.6, radialAmplitude: 0.09 },
            ],
            torture: [
              { phase: 'slow', durationMs: 14000, azimuthTurns: 1.6, elevationCycles: 1.35, elevationAmplitudeDeg: 26, radialPulseCycles: 1.1, radialAmplitude: 0.07 },
              { phase: 'medium', durationMs: 10500, azimuthTurns: 2.4, elevationCycles: 2.0, elevationAmplitudeDeg: 34, radialPulseCycles: 1.8, radialAmplitude: 0.1 },
              { phase: 'fast', durationMs: 8200, azimuthTurns: 3.35, elevationCycles: 2.7, elevationAmplitudeDeg: 40, radialPulseCycles: 2.4, radialAmplitude: 0.13 },
            ],
          };

          const phases = phaseProfilesByStress[stressProfile] ?? phaseProfilesByStress.standard;

          const phaseResults: DiagnosticsBenchmarkPhaseResult[] = [];
          const allSamplesMs: number[] = [];

          let phaseStartAzimuth = initialAzimuth;
          for (const phaseConfig of phases) {
            if (benchmarkRunIdRef.current !== requestId) {
              throw new Error('Benchmark interrupted.');
            }

            const phaseSamples: number[] = [];
            const phaseStartTime = performance.now();
            let lastFrameTs: number | null = null;

            await new Promise<void>((resolve) => {
              const tick = (now: number) => {
                if (benchmarkRunIdRef.current !== requestId) {
                  resolve();
                  return;
                }

                const elapsed = now - phaseStartTime;
                const t = Math.min(1, elapsed / phaseConfig.durationMs);

                if (lastFrameTs != null) {
                  const dt = Math.max(0, now - lastFrameTs);
                  if (dt > 0) {
                    phaseSamples.push(dt);
                    allSamplesMs.push(dt);
                  }
                }
                lastFrameTs = now;

                const azimuth = phaseStartAzimuth + (t * phaseConfig.azimuthTurns * Math.PI * 2);
                const elevationSwing = Math.sin((t * phaseConfig.elevationCycles * Math.PI * 2) + (phaseConfig.azimuthTurns * 0.5));
                const elevationAmp = THREE.MathUtils.degToRad(phaseConfig.elevationAmplitudeDeg);
                const elevation = THREE.MathUtils.clamp(
                  initialElevation + (elevationSwing * elevationAmp),
                  THREE.MathUtils.degToRad(-72),
                  THREE.MathUtils.degToRad(72),
                );
                const radialPulse = 1 + (Math.sin((t * phaseConfig.radialPulseCycles * Math.PI * 2) + (phaseConfig.elevationCycles * 0.7)) * phaseConfig.radialAmplitude);
                const radius = baseRadius3d * radialPulse;

                const cosElevation = Math.cos(elevation);
                const x = Math.cos(azimuth) * cosElevation * radius;
                const y = Math.sin(azimuth) * cosElevation * radius;
                const z = Math.sin(elevation) * radius;

                camera.position.set(center.x + x, center.y + y, center.z + z);
                controls.target.copy(center);
                controls.update();
                updateOrbitControlSpeeds();
                updateCameraBelowBuildPlate();
                onCameraChange?.();
                window.dispatchEvent(new Event('picking-orbit-change'));

                if (t < 1) {
                  requestAnimationFrame(tick);
                } else {
                  resolve();
                }
              };

              requestAnimationFrame(tick);
            });

            const phaseDuration = Math.max(0, performance.now() - phaseStartTime);
            const phaseStats = computeStats(phaseSamples, phaseDuration);
            phaseResults.push({ phase: phaseConfig.phase, stats: phaseStats });
            dispatchProgress({
              requestId,
              status: 'phase-complete',
              phase: phaseConfig.phase,
              message: `${phaseConfig.phase} sweep complete`,
            });

            phaseStartAzimuth += phaseConfig.azimuthTurns * Math.PI * 2;
          }

          const totalDurationMs = Math.max(0, performance.now() - startedAt);
          const finishedAtIso = new Date().toISOString();

          const result: DiagnosticsBenchmarkResult = {
            requestId,
            stressProfile,
            startedAtIso,
            finishedAtIso,
            totalDurationMs,
            projectionMode: cameraProjectionMode,
            cameraFeelPreset,
            phases: phaseResults,
            overall: computeStats(allSamplesMs, totalDurationMs),
          };

          dispatchProgress({ requestId, status: 'completed', result, message: 'Benchmark complete.' });
        });
        if (!attempted.ok) {
          const error = attempted.error;
          dispatchProgress({
            requestId,
            status: 'error',
            message: error instanceof Error ? error.message : 'Benchmark failed.',
          });
        }
      }, () => {
        restoreControls();
        orbitInteractionActiveRef.current = false;
        orbitInteractionMovedRef.current = false;
        setIsOrbitInteracting(false);
        updateCameraBelowBuildPlate();
        onCameraEnd?.();
        window.dispatchEvent(new CustomEvent('picking-orbit-end', {
          detail: { resumeAfterMs: navigationResumeDelayMs },
        }));
        benchmarkRunIdRef.current = null;
      });
    };

    const onBenchmarkRequest = (event: Event) => {
      const customEvent = event as CustomEvent<DiagnosticsBenchmarkRequestDetail>;
      const requestId = customEvent.detail?.requestId;
      const stressProfile = customEvent.detail?.stressProfile ?? 'standard';
      if (!requestId) return;
      void runBenchmark(requestId, stressProfile);
    };

    window.addEventListener(DIAGNOSTICS_BENCHMARK_REQUEST_EVENT, onBenchmarkRequest as EventListener);
    return () => {
      window.removeEventListener(DIAGNOSTICS_BENCHMARK_REQUEST_EVENT, onBenchmarkRequest as EventListener);
      benchmarkRunIdRef.current = null;
    };
  }, [
    cameraFeelPreset,
    navigationResumeDelayMs,
    cameraProjectionMode,
    modelWorldBounds,
    models,
    onCameraChange,
    onCameraEnd,
    updateCameraBelowBuildPlate,
    updateOrbitControlSpeeds,
  ]);

  const handleOrbitChange = React.useCallback(() => {
    if (orbitInteractionActiveRef.current) {
      orbitInteractionMovedRef.current = true;
    }

    if (orbitChangeQueuedRef.current) return;
    orbitChangeQueuedRef.current = true;

    orbitChangeRafRef.current = requestAnimationFrame(() => {
      orbitChangeRafRef.current = null;
      orbitChangeQueuedRef.current = false;

      const orbitActive = orbitInteractionActiveRef.current;
      if (orbitActive && useReactOrbitInteractionState) {
        const rotating = isOrbitInRotateState();
        setIsOrbitRotating((prev) => (prev === rotating ? prev : rotating));
      }

      updateOrbitControlSpeeds();
      updateCameraBelowBuildPlate();
      onCameraChange?.();

      if (orbitActive) {
        window.dispatchEvent(new Event('picking-orbit-change'));
        if (!isOrbitInRotateState()) {
          window.dispatchEvent(new Event('picking-pan-change'));
        }
      }
    });
  }, [isOrbitInRotateState, onCameraChange, updateCameraBelowBuildPlate, updateOrbitControlSpeeds, useReactOrbitInteractionState]);

  const handleSpaceMouseNavigationFrame = React.useCallback(() => {
    if (!cameraInteractionCycleEnabled) return;
    updateCameraBelowBuildPlate();
    onCameraChange?.();
    // SpaceMouse navigation deliberately does NOT fire the picking-pan-* events:
    // those pause GPU picking and disable mesh raycast (they assume the pointer is
    // the input). With a SpaceMouse the mouse is free, so hover picking should keep
    // following the camera. Autosave is told via the spacemouse-navigation-* events.
    window.dispatchEvent(new Event('spacemouse-navigation-change'));
  }, [cameraInteractionCycleEnabled, onCameraChange, updateCameraBelowBuildPlate]);

  React.useEffect(() => {
    return () => {
      if (orbitChangeRafRef.current !== null) {
        cancelAnimationFrame(orbitChangeRafRef.current);
        orbitChangeRafRef.current = null;
      }
      orbitChangeQueuedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    type SupportGizmoWindowState = Window & {
      __jointGizmoDragging?: boolean;
      __knotGizmoDragging?: boolean;
      __bezierGizmoDragging?: boolean;
      __jointGizmoGuardUntil?: number;
      __knotGizmoGuardUntil?: number;
      __bezierGizmoGuardUntil?: number;
    };

    const clearPendingSupportGizmoTimeout = () => {
      if (supportGizmoInteractionTimeoutRef.current === null) return;
      window.clearTimeout(supportGizmoInteractionTimeoutRef.current);
      supportGizmoInteractionTimeoutRef.current = null;
    };

    const refreshSupportGizmoInteraction = () => {
      const w = window as SupportGizmoWindowState;
      const dragging = !!(w.__jointGizmoDragging || w.__knotGizmoDragging || w.__bezierGizmoDragging);
      const guardUntil = Math.max(
        Number(w.__jointGizmoGuardUntil ?? 0),
        Number(w.__knotGizmoGuardUntil ?? 0),
        Number(w.__bezierGizmoGuardUntil ?? 0),
      );
      const now = Date.now();
      const guardActive = guardUntil > now;

      setSupportGizmoInteractionActive(dragging || guardActive);
      clearPendingSupportGizmoTimeout();

      if (!dragging && guardActive) {
        supportGizmoInteractionTimeoutRef.current = window.setTimeout(() => {
          supportGizmoInteractionTimeoutRef.current = null;
          refreshSupportGizmoInteraction();
        }, Math.max(0, guardUntil - now + 1));
      }
    };

    const handleSupportGizmoInteractionLock = () => {
      refreshSupportGizmoInteraction();
    };

    refreshSupportGizmoInteraction();
    window.addEventListener('joint-gizmo-interaction-lock', handleSupportGizmoInteractionLock as EventListener);
    window.addEventListener('knot-gizmo-interaction-lock', handleSupportGizmoInteractionLock as EventListener);
    window.addEventListener('bezier-gizmo-interaction-lock', handleSupportGizmoInteractionLock as EventListener);

    return () => {
      window.removeEventListener('joint-gizmo-interaction-lock', handleSupportGizmoInteractionLock as EventListener);
      window.removeEventListener('knot-gizmo-interaction-lock', handleSupportGizmoInteractionLock as EventListener);
      window.removeEventListener('bezier-gizmo-interaction-lock', handleSupportGizmoInteractionLock as EventListener);
      clearPendingSupportGizmoTimeout();
    };
  }, []);

  const handleOrbitStart = React.useCallback(() => {
    // Anything that is not a trackpad gesture — a mouse drag, OrbitControls'
    // own wheel start — takes the camera, so drop the pose instead of letting
    // the applier pull the camera back toward it mid-drag.
    if (trackpadGestureActionRef.current === null) trackpadPoseRef.current = null;
    orbitInteractionActiveRef.current = true;
    orbitInteractionMovedRef.current = false;
    const isRotateInteraction = isOrbitInRotateState();
    if (useReactOrbitInteractionState) {
      setIsOrbitRotating(isRotateInteraction);
      setIsOrbitInteracting(true);
    }
    window.dispatchEvent(new Event('picking-orbit-start'));
    if (!isRotateInteraction) {
      window.dispatchEvent(new Event('picking-pan-start'));
    }

  }, [isOrbitInRotateState, useReactOrbitInteractionState]);

  const handleOrbitEnd = React.useCallback(() => {
    const wasTrackpadGesture = trackpadGestureActionRef.current !== null;
    clearPendingTrackpadGestureEnd();
    trackpadGestureActionRef.current = null;
    if (mode === 'prepare' && orbitInteractionActiveRef.current && orbitInteractionMovedRef.current) {
      suppressNextCanvasClickRef.current = true;
    }
    orbitInteractionActiveRef.current = false;
    orbitInteractionMovedRef.current = false;
    if (useReactOrbitInteractionState) {
      setIsOrbitInteracting(false);
      setIsOrbitRotating(false);
    }

    updateCameraBelowBuildPlate();
    onCameraEnd?.();
    window.dispatchEvent(new CustomEvent('picking-orbit-end', {
      detail: { resumeAfterMs: wasTrackpadGesture ? 0 : navigationResumeDelayMs },
    }));
    window.dispatchEvent(new CustomEvent('picking-pan-end', {
      detail: { resumeAfterMs: wasTrackpadGesture ? 0 : navigationResumeDelayMs },
    }));
  }, [clearPendingTrackpadGestureEnd, mode, navigationResumeDelayMs, onCameraEnd, updateCameraBelowBuildPlate, useReactOrbitInteractionState]);



  React.useEffect(() => {
    if (cameraInteractionCycleEnabled) return;

    clearPendingTrackpadGestureEnd();
    trackpadGestureActionRef.current = null;
    forceEndWheelZoomInteraction();

    if (orbitInteractionActiveRef.current) {
      handleOrbitEnd();
    } else {
      setIsOrbitInteracting(false);
      setIsOrbitRotating(false);
    }

    if (spaceMouseNavigationActive) {
      setSpaceMouseNavigationActive(false);
    }
  }, [
    cameraInteractionCycleEnabled,
    clearPendingTrackpadGestureEnd,
    forceEndWheelZoomInteraction,
    handleOrbitEnd,
    spaceMouseNavigationActive,
  ]);

  const scheduleTrackpadGestureEnd = React.useCallback(() => {
    if (typeof window === 'undefined') return;

    clearPendingTrackpadGestureEnd();
    trackpadGestureEndTimeoutRef.current = window.setTimeout(() => {
      trackpadGestureEndTimeoutRef.current = null;
      if (trackpadGestureActionRef.current === null) return;
      trackpadGestureActionRef.current = null;
      handleOrbitEnd();
    }, 140);
  }, [clearPendingTrackpadGestureEnd, handleOrbitEnd]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof window === 'undefined') return;

    const onTrackpadWheel = (event: WheelEvent) => {
      if (!container.contains(event.target as Node | null)) return;
      const attempted = attempt(() => {
        const action = resolveTrackpadGestureAction(
          event,
          wheelDeviceClassifierRef.current.classify(event, event.timeStamp),
          cameraTrackpadSettings,
          cameraTrackpadModifierKey,
        );
        if (action === null) {
          // Wheel zoom folds into a pose too; `WheelZoomPoseApplier` eases the
          // camera onto it once per frame. Moving the camera here instead was one
          // whole wheel step per event, which is the stutter this replaces.
          //
          // OrbitControls being disabled is how every other owner of the camera
          // announces itself — a live SpaceMouse gesture, the Home / focus /
          // mode-framing animations — so this path reads that signal itself.
          const camera = cameraRef.current;
          const zoomControls = orbitControlsRef.current;
          if (!camera || !zoomControls || zoomControls.enabled === false) return;

          const rect = container.getBoundingClientRect();
          if (!(rect.width > 0 && rect.height > 0)) return;
          const orthographic = camera instanceof THREE.OrthographicCamera;
          if (!orthographic && !(camera instanceof THREE.PerspectiveCamera)) return;

          // The wheel is ours for both projections now, so OrbitControls must not
          // also dolly. Stopping the event in the capture phase is what keeps it
          // away from its own wheel listener.
          event.preventDefault();
          event.stopPropagation();

          const now = performance.now();
          let pose = wheelZoomPoseRef.current;
          if (!pose || now - wheelZoomPoseLastEventAtRef.current > WHEEL_ZOOM_POSE_RELEASE_MS) {
            pose = createWheelZoomPose();
            seedWheelZoomPose(pose, camera, zoomControls.target);
            wheelZoomPoseRef.current = pose;
          }
          wheelZoomPoseLastEventAtRef.current = now;

          const ndcX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
          const ndcY = -((event.clientY - rect.top) / rect.height) * 2 + 1;
          const aspect = rect.width / rect.height;
          // A cursor-mode pivot owns the orbit target: zooming to the pointer
          // would drag it out from under the anchor.
          const zoomToCursor = (zoomControls.anchorNdc?.lengthSq() ?? 0) < 1e-12;

          if (camera instanceof THREE.OrthographicCamera) {
            applyWheelZoomToPose(pose, {
              projection: 'orthographic',
              zoomToCursor,
              ndcX,
              ndcY,
              radiusScale: orthoWheelRadiusScale(event.deltaY, zoomControls.zoomSpeed),
              minRadius: ORTHO_MIN_RADIUS,
              maxRadius: ORTHO_MAX_RADIUS,
              aspect,
              fovDeg: perspectiveFov,
              sceneRadius: orthoSceneRadiusMm,
            });
          } else {
            applyWheelZoomToPose(pose, {
              projection: 'perspective',
              zoomToCursor,
              ndcX,
              ndcY,
              radiusScale: perspectiveWheelRadiusScale(event.deltaY, zoomControls.zoomSpeed),
              minRadius: zoomControls.minDistance ?? 0,
              maxRadius: zoomControls.maxDistance ?? Infinity,
              aspect,
              fovDeg: camera.fov,
            });
          }

          beginWheelZoomInteraction();
          window.dispatchEvent(new Event('picking-zoom-change'));
          scheduleWheelZoomInteractionEnd();
          return;
        }

        const controls = orbitControlsRef.current;
        if (!controls || controls.enabled === false) return;

        event.preventDefault();
        event.stopPropagation();

        if (!orbitInteractionActiveRef.current) {
          trackpadGestureActionRef.current = action;
          handleOrbitStart();
        } else {
          trackpadGestureActionRef.current = action;
        }

        if (!applyTrackpadGesture(action, event)) {
          trackpadGestureActionRef.current = null;
          handleOrbitEnd();
          return;
        }

        handleOrbitChange();
        scheduleTrackpadGestureEnd();
      });
      if (attempted.ok) return attempted.value;
      const error = attempted.error;
      console.error('[SceneCanvas] Trackpad wheel handler failed; disabling current trackpad gesture frame.', error);
      trackpadGestureActionRef.current = null;
      clearPendingTrackpadGestureEnd();
    };

    const forceTrackpadGestureEnd = () => {
      clearPendingTrackpadGestureEnd();
      if (trackpadGestureActionRef.current === null) return;
      trackpadGestureActionRef.current = null;
      handleOrbitEnd();
    };

    container.addEventListener('wheel', onTrackpadWheel, { capture: true, passive: false });
    window.addEventListener('blur', forceTrackpadGestureEnd);
    document.addEventListener('visibilitychange', forceTrackpadGestureEnd);

    return () => {
      container.removeEventListener('wheel', onTrackpadWheel, true);
      window.removeEventListener('blur', forceTrackpadGestureEnd);
      document.removeEventListener('visibilitychange', forceTrackpadGestureEnd);
      // Deliberately NOT forceTrackpadGestureEnd(): this effect re-runs whenever
      // one of the callbacks it closes over gets a new identity, which happens
      // mid-gesture (the first wheel event calls onCameraChange, that updates
      // page state, and the changed callbacks rebuild this effect). Ending the
      // gesture there killed the interaction on every event — the camera only
      // moved because the old code moved it synchronously, inside the wheel
      // handler. The gesture's own ends are the idle timeout, blur /
      // visibilitychange, and unmount.
    };
  }, [
    applyTrackpadGesture,
    beginWheelZoomInteraction,
    cameraOrbitPivot,
    cameraTrackpadModifierKey,
    cameraTrackpadSettings,
    clearPendingTrackpadGestureEnd,
    handleOrbitChange,
    handleOrbitEnd,
    handleOrbitStart,
    orthoSceneRadiusMm,
    perspectiveFov,
    scheduleTrackpadGestureEnd,
    scheduleWheelZoomInteractionEnd,
  ]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const suppressViewportContextMenu = (event: MouseEvent) => {
      if (!container.contains(event.target as Node | null)) return;
      event.preventDefault();
    };

    container.addEventListener('contextmenu', suppressViewportContextMenu, true);
    return () => {
      container.removeEventListener('contextmenu', suppressViewportContextMenu, true);
    };
  }, []);

  const handleWebGlContextLost = React.useCallback(() => {
    if (typeof window === 'undefined') return;

    handleOrbitEnd();
    forceEndWheelZoomInteraction();
    setIsGizmoDragging(false);
    setIsGizmoRetargeting(false);
    setActiveGizmoDragDescriptor(null);
    setGizmoGroupStartSnapshot(null);
    setIsPostGizmoInteractionGuardActive(false);
    setSupportGizmoInteractionActive(false);
    gizmoTransformStartSnapshotRef.current = null;
    liveDragTransformRef.current = null;
    queueLiveDragTransform(null);
    dragMoveLockZEnabledRef.current = false;
    dragMoveLockedZRef.current = 0;
    clearDragCornerCageBaseData();
    setInteractionResetNonce((value) => value + 1);

    if (webGlRecoveryTimeoutRef.current !== null) return;

    webGlRecoveryTimeoutRef.current = window.setTimeout(() => {
      webGlRecoveryTimeoutRef.current = null;
      console.warn('[SceneCanvas] WebGL context restore timeout reached; remounting canvas.');
      setCanvasRecoveryNonce((value) => value + 1);
    }, 1800);
  }, [clearDragCornerCageBaseData, forceEndWheelZoomInteraction, handleOrbitEnd, queueLiveDragTransform]);

  const handleWebGlContextRestored = React.useCallback(() => {
    if (typeof window === 'undefined') return;

    if (webGlRecoveryTimeoutRef.current !== null) {
      window.clearTimeout(webGlRecoveryTimeoutRef.current);
      webGlRecoveryTimeoutRef.current = null;
    }

    orbitControlsRef.current?.update();
    updateCameraBelowBuildPlate();
    onCameraChange?.();
  }, [onCameraChange, updateCameraBelowBuildPlate]);

  React.useEffect(() => {
    return () => {
      if (typeof window === 'undefined') return;
      if (webGlRecoveryTimeoutRef.current !== null) {
        window.clearTimeout(webGlRecoveryTimeoutRef.current);
        webGlRecoveryTimeoutRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    if (!freezeViewportActive) {
      freezeCaptureArmedRef.current = false;
      if (frozenViewportDataUrl !== null) {
        setFrozenViewportDataUrl(null);
      }
      return;
    }

    if (freezeCaptureArmedRef.current) return;
    freezeCaptureArmedRef.current = true;

    let rafId = 0;
    let attempts = 0;
    const maxAttempts = 12;

    const tryCapture = () => {
      if (!freezeViewportActive) return;
      const canvas = rendererRef.current?.domElement;
      if (!canvas) {
        attempts += 1;
        if (attempts < maxAttempts) {
          rafId = requestAnimationFrame(tryCapture);
        }
        return;
      }

      const attempted = attempt(() => {
        const snapshot = canvas.toDataURL('image/png');
        if (snapshot && snapshot.length > 64) {
          setFrozenViewportDataUrl(snapshot);
        }
      });
      if (!attempted.ok) {
        // If snapshot capture fails, keep UI functional and simply skip freeze overlay.
      }
    };

    rafId = requestAnimationFrame(tryCapture);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [freezeViewportActive, frozenViewportDataUrl]);

  React.useEffect(() => {
    // Mouse orbit/wheel navigation can still deliver hover points (the support
    // layer is not the model picker), and routing a trunk preview per move is
    // the heavy path. Freeze previews for every camera interaction, not only
    // SpaceMouse; the preview re-routes on the next hover once motion stops.
    const navigating = spaceMouseNavigationActive || isOrbitInteracting || isWheelZoomInteracting;
    // Placement previews freeze while navigating, so the trunk router does not run
    // per frame now that SpaceMouse navigation keeps picking live.
    setSupportNavigationActive(navigating);

    if (navigating) {
      // See handleSpaceMouseNavigationFrame: SpaceMouse navigation keeps picking
      // live, so it signals autosave on its own channel instead of picking-pan-*.
      window.dispatchEvent(new Event('spacemouse-navigation-start'));
      return;
    }

    window.dispatchEvent(new Event('spacemouse-navigation-end'));
  }, [cameraInteractionCycleEnabled, isOrbitInteracting, isWheelZoomInteracting, spaceMouseNavigationActive]);

  const {
    thumbnailCaptureActive,
    includeHelpersGridDuringCapture,
    includeBuildPlateDuringCapture,
  } = useExportThumbnailCapture({
    models,
    meshColor,
    modelWorldBounds,
    computeModelWorldBounds,
    buildVolumeBounds,
    activeTransformOverrideModelId,
    transform,
    defaultCamera,
    rendererRef,
    sceneRef,
    cameraRef,
    buildVolumeBoundsOverlayRef,
    selectedTintColor,
    selectedTintStrength,
    exportThumbnailRenderOptions,
    onRegisterExportThumbnailCapture,
  });

  React.useEffect(() => {
    const forceOrbitEndIfActive = () => {
      if (!orbitInteractionActiveRef.current) return;
      handleOrbitEnd();
    };

    const suppressContextMenuDuringOrbit = (event: Event) => {
      const container = containerRef.current;
      if (orbitInteractionActiveRef.current && container && container.contains(event.target as Node)) {
        event.preventDefault();
      }
      forceOrbitEndIfActive();
    };

    window.addEventListener('pointerup', forceOrbitEndIfActive, true);
    window.addEventListener('pointercancel', forceOrbitEndIfActive, true);
    window.addEventListener('mouseup', forceOrbitEndIfActive, true);
    window.addEventListener('contextmenu', suppressContextMenuDuringOrbit, true);
    window.addEventListener('blur', forceOrbitEndIfActive);
    document.addEventListener('visibilitychange', forceOrbitEndIfActive);

    return () => {
      window.removeEventListener('pointerup', forceOrbitEndIfActive, true);
      window.removeEventListener('pointercancel', forceOrbitEndIfActive, true);
      window.removeEventListener('mouseup', forceOrbitEndIfActive, true);
      window.removeEventListener('contextmenu', suppressContextMenuDuringOrbit, true);
      window.removeEventListener('blur', forceOrbitEndIfActive);
      document.removeEventListener('visibilitychange', forceOrbitEndIfActive);
    };
  }, [handleOrbitEnd]);

  /**
   * Take the corner cage away now, rather than waiting for the state to paint.
   *
   * A release handler clears the state that gates the cage and then runs the
   * commit, so React paints the hide only once all of that finishes, which is the
   * few hundred milliseconds the box used to linger after the pointer let go.
   */
  const hideDragCornerCagesNow = React.useCallback(() => {
    for (const line of Object.values(dragCornerCageRefs.current)) {
      if (line) line.visible = false;
    }
  }, []);

  const markGizmoDragEnded = React.useCallback((expectParentTransaction = true) => {
    window.__gizmoDragEndedThisFrame = true;
    lastEndedGizmoOperationRef.current = gizmoTransformStartSnapshotRef.current?.operation ?? 'move';
    suppressNextCanvasClickRef.current = true;
    setIsPostGizmoInteractionGuardActive(true);
    hideDragCornerCagesNow();
    armSupportDragDeltaBridge({ expectParentTransaction });

    if (postGizmoInteractionTimeoutRef.current !== null) {
      window.clearTimeout(postGizmoInteractionTimeoutRef.current);
      postGizmoInteractionTimeoutRef.current = null;
    }

    postGizmoInteractionTimeoutRef.current = window.setTimeout(() => {
      window.__gizmoDragEndedThisFrame = false;
      setIsPostGizmoInteractionGuardActive(false);
      postGizmoInteractionTimeoutRef.current = null;
    }, 160);
  }, [armSupportDragDeltaBridge, hideDragCornerCagesNow]);

  React.useEffect(() => {
    return () => {
      if (postGizmoInteractionTimeoutRef.current !== null) {
        window.clearTimeout(postGizmoInteractionTimeoutRef.current);
      }
    };
  }, []);

  const captureActiveGroupTransform = React.useCallback(() => {
    const group = activeGroupRef.current;
    if (!group) return null;

    return {
      position: group.position.clone(),
      rotation: new THREE.Euler().setFromQuaternion(group.quaternion, 'ZYX'),
      scale: group.scale.clone(),
    };
  }, [activeGroupRef]);

  const pendingTransformChangeRef = React.useRef<{
    position: THREE.Vector3;
    rotation: THREE.Euler;
    scale: THREE.Vector3;
  } | null>(null);
  const pendingTransformChangeRafRef = React.useRef<number | null>(null);

  const flushPendingTransformChange = React.useCallback(() => {
    if (pendingTransformChangeRafRef.current !== null) {
      cancelAnimationFrame(pendingTransformChangeRafRef.current);
      pendingTransformChangeRafRef.current = null;
    }

    const pending = pendingTransformChangeRef.current;
    if (!pending || !onTransformChange) return;

    pendingTransformChangeRef.current = null;
    onTransformChange(pending.position, pending.rotation, pending.scale);
  }, [onTransformChange]);

  const scheduleTransformChange = React.useCallback((live: {
    position: THREE.Vector3;
    rotation: THREE.Euler;
    scale: THREE.Vector3;
  }) => {
    if (!onTransformChange) return;

    pendingTransformChangeRef.current = {
      position: live.position.clone(),
      rotation: live.rotation.clone(),
      scale: live.scale.clone(),
    };

    if (pendingTransformChangeRafRef.current !== null) return;

    pendingTransformChangeRafRef.current = requestAnimationFrame(() => {
      pendingTransformChangeRafRef.current = null;
      const pending = pendingTransformChangeRef.current;
      if (!pending) return;
      pendingTransformChangeRef.current = null;
      onTransformChange(pending.position, pending.rotation, pending.scale);
    });
  }, [onTransformChange]);

  React.useEffect(() => {
    return () => {
      if (pendingTransformChangeRafRef.current !== null) {
        cancelAnimationFrame(pendingTransformChangeRafRef.current);
      }
      pendingTransformChangeRafRef.current = null;
      pendingTransformChangeRef.current = null;
    };
  }, []);

  // ── Select-mode model drag ────────────────────────────────────────────────
  // In Select mode, pressing a model and dragging moves it on the world XY
  // plane — the same plane the Modify-mode center disc drags on — while a plain
  // click still just selects. Pointer-down only records a candidate; the drag
  // actually begins once the pointer crosses a small threshold, by which time
  // the click-to-select state has flushed and the newly selected model is active.
  const SELECT_DRAG_START_DIST_SQ = 25; // ~5px of travel before a press becomes a move
  const selectDragActiveRef = React.useRef(false);
  const selectDragPlaneRef = React.useRef<THREE.Plane | null>(null);
  const selectDragLastPointRef = React.useRef<THREE.Vector3 | null>(null);
  const selectDragStartSnapshotRef = React.useRef<ModelTransform | null>(null);
  const selectDragRaycasterRef = React.useRef(new THREE.Raycaster());
  const selectDragIntersectionRef = React.useRef(new THREE.Vector3());
  const selectDragDeltaRef = React.useRef(new THREE.Vector3());
  /** Whether the drag is over the ghost bed, which is what a drop there creates. */
  const ghostPlateDropArmedRef = React.useRef(false);
  /**
   * Off, drawn, or drawn as the place this drop would actually land. One string
   * rather than a pair of booleans, so a move that changes nothing bails out
   * instead of re-rendering the scene.
   */
  const [ghostPlateMode, setGhostPlateMode] = React.useState<'off' | 'shown' | 'armed'>('off');
  const selectDragNdcRef = React.useRef(new THREE.Vector2());

  // Mirrors activeModelId synchronously so the deferred drag-begin can confirm
  // the pointer-down model is the active one even when the effect closure is
  // stale. Updated during render (a ref, not state) so a pointermove that lands
  // right after the selection render sees the fresh value.
  const selectDragActiveModelIdRef = React.useRef<string | null>(activeModelId);
  if (selectDragActiveModelIdRef.current !== activeModelId) {
    selectDragActiveModelIdRef.current = activeModelId;
  }

  const clearSelectDragCandidate = React.useCallback(() => {
    selectDragCandidateRef.current = null;
    selectDragActiveRef.current = false;
    selectDragPlaneRef.current = null;
    selectDragLastPointRef.current = null;
    selectDragStartSnapshotRef.current = null;
    ghostPlateDropArmedRef.current = false;
    setGhostPlateMode('off');
    setSelectDragPressed(false);

    hideDragCornerCagesNow();
  }, [hideDragCornerCagesNow]);

  const getSelectDragWorldPoint = React.useCallback((clientX: number, clientY: number): THREE.Vector3 | null => {
    const plane = selectDragPlaneRef.current;
    const canvas = rendererRef.current?.domElement;
    const camera = cameraRef.current;
    if (!plane || !canvas || !camera) return null;

    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const ndc = selectDragNdcRef.current;
    ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );

    const raycaster = selectDragRaycasterRef.current;
    setPickRayFromCamera(raycaster, ndc, camera);

    // Starts at the near plane, so the drag plane always yields a forward
    // (t>0) intersection whatever the camera has dollied past.
    const hit = raycaster.ray.intersectPlane(plane, selectDragIntersectionRef.current);
    return hit ? selectDragIntersectionRef.current.clone() : null;
  }, []);

  const beginSelectDrag = React.useCallback((candidate: { modelId: string; clientX: number; clientY: number }): boolean => {
    if (selectDragActiveModelIdRef.current !== candidate.modelId) return false;
    if (isGizmoDragging || isOrbitInteracting || spaceMouseNavigationActive) return false;
    if (!modelPickerEnabled || !cameraInteractionCycleEnabled) return false;

    const model = modelById.get(candidate.modelId);
    const group = meshRefs.current[candidate.modelId];
    if (!model || !group) return false;

    const shouldProceed = onTransformStart?.('move', { axis: undefined });
    if (shouldProceed === false) return false;

    stopActiveModelDropAnimation();

    const sourceTransform = model.transform;

    selectDragStartSnapshotRef.current = {
      position: sourceTransform.position.clone(),
      rotation: sourceTransform.rotation.clone(),
      scale: sourceTransform.scale.clone(),
    };

    // Prime the bounding-box corner cage (same async prime the gizmo uses) so it
    // can follow the model during the drag.
    scheduleDragCornerCagePrime([candidate.modelId], sourceTransform);

    const planeZ = sourceTransform.position.z;
    selectDragPlaneRef.current = new THREE.Plane(new THREE.Vector3(0, 0, 1), -planeZ);

    const initial = getSelectDragWorldPoint(candidate.clientX, candidate.clientY);
    if (!initial) {
      selectDragStartSnapshotRef.current = null;
      selectDragPlaneRef.current = null;
      return false;
    }
    selectDragLastPointRef.current = initial;

    selectDragActiveRef.current = true;
    setIsGizmoDragging(true);
    return true;
  }, [
    cameraInteractionCycleEnabled,
    getSelectDragWorldPoint,
    isGizmoDragging,
    isOrbitInteracting,
    modelById,
    modelPickerEnabled,
    onTransformStart,
    scheduleDragCornerCagePrime,
    spaceMouseNavigationActive,
    stopActiveModelDropAnimation,
  ]);

  const applySelectDragMove = React.useCallback((clientX: number, clientY: number) => {
    const candidate = selectDragCandidateRef.current;
    if (!candidate || !selectDragActiveRef.current) return;

    const last = selectDragLastPointRef.current;
    if (!last) return;
    const worldPoint = getSelectDragWorldPoint(clientX, clientY);
    if (!worldPoint) return;

    const delta = selectDragDeltaRef.current.copy(worldPoint).sub(last);
    // Constrain to the world XY plane, exactly like the Modify-mode center disc.
    delta.z = 0;
    if (delta.lengthSq() < 1e-12) return;

    const group = meshRefs.current[candidate.modelId];
    if (!group) return;

    // Move the model imperatively. Its supports follow because the select drag
    // activates the active-model support proxy (parented to the group), and the
    // OTHER models' supports render in a static layer — so the shared drag group
    // is deliberately NOT touched here. Applying it would shift every model's
    // supports by this delta for a frame before they snap back.
    group.position.add(delta);
    const live = {
      position: group.position.clone(),
      rotation: new THREE.Euler().setFromQuaternion(group.quaternion, 'ZYX'),
      scale: group.scale.clone(),
    };
    group.position.copy(live.position);
    group.quaternion.copy(new THREE.Quaternion().setFromEuler(live.rotation));
    group.scale.copy(live.scale);
    queueLiveDragTransform({
      position: live.position.clone(),
      rotation: live.rotation.clone(),
      scale: live.scale.clone(),
    });
    // Same frame, not the next one. The model moved imperatively just above, and
    // the deferred update lands a frame later, which reads as the cage's corners
    // trailing behind a fast drag.
    updateDragCornerCagesNow();
    last.copy(worldPoint);

    // Off every bed, the next one is a place the model could go, so show where it
    // would land and remember whether the model is over it: a drop there hands the
    // model a plate of its own.
    const ghost = nextPlateFrame;
    if (!ghost) return;
    const point = group.position;
    const overPlate = (plateFrames ?? []).some(
      (frame) => point.x >= frame.minX && point.x <= frame.maxX && point.y >= frame.minY && point.y <= frame.maxY,
    );
    const offEveryPlate = !overPlate;
    const overGhost = offEveryPlate
      && point.x >= ghost.minX && point.x <= ghost.maxX
      && point.y >= ghost.minY && point.y <= ghost.maxY;
    ghostPlateDropArmedRef.current = overGhost;
    setGhostPlateMode(overGhost ? 'armed' : offEveryPlate ? 'shown' : 'off');
  }, [getSelectDragWorldPoint, nextPlateFrame, plateFrames, queueLiveDragTransform, updateDragCornerCagesNow]);

  const finishSelectDrag = React.useCallback(() => {
    const candidate = selectDragCandidateRef.current;
    const wasActive = selectDragActiveRef.current;
    const snapshot = selectDragStartSnapshotRef.current;
    // Read before the candidate is cleared: clearing also puts the ghost away, so
    // by the time the drop is committed the answer would be gone.
    const spawnPlate = ghostPlateDropArmedRef.current;
    clearSelectDragCandidate();

    if (!wasActive || !candidate) return;

    // If the active model changed mid-gesture (should not happen while dragging,
    // but be safe), abort without committing a transform to the wrong model.
    if (selectDragActiveModelIdRef.current !== candidate.modelId) {
      setIsGizmoDragging(false);
      queueLiveDragTransform(null);
      return;
    }

    const group = meshRefs.current[candidate.modelId];
    const live = group
      ? {
          position: group.position.clone(),
          rotation: new THREE.Euler().setFromQuaternion(group.quaternion, 'ZYX'),
          scale: group.scale.clone(),
        }
      : null;

    markGizmoDragEnded(true);

    if (live && snapshot) {
      if (onTransformChange) {
        flushPendingTransformChange();
        onTransformChange(live.position, live.rotation, live.scale);
      }
      onGizmoTransformCommit?.({
        modelId: candidate.modelId,
        operation: 'move',
        before: snapshot,
        after: {
          position: live.position.clone(),
          rotation: live.rotation.clone(),
          scale: live.scale.clone(),
        },
      });
    }

    onTransformEnd?.('move', live ?? undefined, { spawnPlateForDrop: spawnPlate });
    ghostPlateDropArmedRef.current = false;
    setGhostPlateMode('off');
    queueLiveDragTransform(null);
    setIsGizmoDragging(false);
    // The cage is already drawn at the final live position by the last move
    // update, and the primed base snapshot keeps the delta-matrix path valid for
    // any later recompute, so nothing else needs to be done here.
  }, [
    clearSelectDragCandidate,
    flushPendingTransformChange,
    markGizmoDragEnded,
    onGizmoTransformCommit,
    onTransformChange,
    onTransformEnd,
    queueLiveDragTransform,
  ]);

  const handleSelectModeDragStart = React.useCallback((modelId: string, clientX: number, clientY: number) => {
    // A bed that refuses edits refuses them at the start of the gesture: a drag that moved the
    // model and snapped it back on release reads as a bug, not as a lock.
    if (isModelPlateLocked?.(modelId)) {
      publishPlateLockRefusal();
      return;
    }
    selectDragCandidateRef.current = { modelId, clientX, clientY };
    setSelectDragPressed(true);

    // Prime the cage on the press, not on the first move: the corners are the
    // feedback that the model is grabbed, so they belong to the hold. The drag
    // start primes again with the committed transform, which is idempotent.
    const model = modelById.get(modelId);
    if (model) scheduleDragCornerCagePrime([modelId], model.transform);
  }, [isModelPlateLocked, modelById, scheduleDragCornerCagePrime]);

  // Support/raft presses in Select mode also grab the model: select its model
  // (so the drag targets it) then start the same XY drag as a model-mesh press.
  const handleSelectModeSupportDragStart = React.useCallback((modelId: string, clientX: number, clientY: number) => {
    if (mode !== 'prepare' || transformMode !== 'select') return;
    if (!modelId) return;
    if (onActiveModelChange) {
      selectModelFromScene(modelId, { selectionMode: 'single' });
    }
    handleSelectModeDragStart(modelId, clientX, clientY);
  }, [handleSelectModeDragStart, mode, onActiveModelChange, selectModelFromScene, transformMode]);

  // Window-level pointer tracking for the select-mode drag: candidate presses
  // only start moving once the pointer crosses the drag threshold, and moves /
  // release are followed globally so the drag survives leaving the mesh.
  React.useEffect(() => {
    if (mode !== 'prepare' || transformMode !== 'select') return;

    const handleWindowPointerMove = (e: PointerEvent) => {
      const candidate = selectDragCandidateRef.current;
      if (!candidate) return;

      // Only a held left button drives the model move — a right-button orbit
      // started while the left press is still down must not drag the model.
      if ((e.buttons & 1) === 0) {
        if (selectDragActiveRef.current) finishSelectDrag();
        return;
      }

      if (!selectDragActiveRef.current) {
        const dx = e.clientX - candidate.clientX;
        const dy = e.clientY - candidate.clientY;
        if (dx * dx + dy * dy < SELECT_DRAG_START_DIST_SQ) return;
        if (!beginSelectDrag(candidate)) {
          clearSelectDragCandidate();
          return;
        }
        // Let the isGizmoDragging render (which attaches the dragged model's
        // supports to its group) land before the first move — the same cadence
        // the gizmo uses, so supports never detach at the start of a drag.
        return;
      }

      applySelectDragMove(e.clientX, e.clientY);
    };

    const handleWindowPointerUp = () => {
      if (!selectDragCandidateRef.current && !selectDragActiveRef.current) return;
      finishSelectDrag();
    };

    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerUp);
    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerUp);
    };
  }, [
    applySelectDragMove,
    beginSelectDrag,
    clearSelectDragCandidate,
    finishSelectDrag,
    mode,
    transformMode,
  ]);

  React.useEffect(() => {
    if (mode !== 'prepare' || transformMode !== 'select') return;
    clearSelectDragCandidate();
  }, [clearSelectDragCandidate, interactionResetNonce, mode, transformMode]);

  const handleProfilerRender = React.useCallback((
    _id: string,
    _phase: 'mount' | 'update' | 'nested-update',
    actualDuration: number,
  ) => {
    recordReactCommit(actualDuration);
  }, []);

  const [showCrossSectionCapDebugPanel, setShowCrossSectionCapDebugPanel] = React.useState(false);
  const [crossSectionCapDebugState, setCrossSectionCapDebugState] = React.useState<CrossSectionCapDebugPanelState>(
    DEFAULT_CROSS_SECTION_CAP_DEBUG_STATE,
  );

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(CROSS_SECTION_CAP_DEBUG_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<CrossSectionCapDebugPanelState>;
      setCrossSectionCapDebugState((prev) => ({
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : prev.enabled,
        top: { ...prev.top, ...(parsed.top ?? {}) },
        bottom: { ...prev.bottom, ...(parsed.bottom ?? {}) },
      }));
    } catch {
      // Ignore malformed debug state.
    }
  }, []);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(CROSS_SECTION_CAP_DEBUG_STORAGE_KEY, JSON.stringify(crossSectionCapDebugState));
    } catch {
      // Ignore storage write failures in temporary debug tooling.
    }
  }, [crossSectionCapDebugState]);

  const isCapsDebugActive = useActionActive('DEBUG', 'TOGGLE_CAPS');
  const wasCapsDebugActive = React.useRef(false);

  React.useEffect(() => {
    if (!CROSS_SECTION_CAP_DEBUG_HOTKEY_ENABLED) return;
    if (isCapsDebugActive && !wasCapsDebugActive.current) {
      setShowCrossSectionCapDebugPanel((prev) => !prev);
    }
    wasCapsDebugActive.current = isCapsDebugActive;
  }, [isCapsDebugActive]);

  const topCapDebugOverrides = crossSectionCapDebugState.enabled
    ? crossSectionCapDebugState.top
    : undefined;
  const bottomCapDebugOverrides = crossSectionCapDebugState.enabled
    ? crossSectionCapDebugState.bottom
    : undefined;

  const handleContainerPointerDownCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (handlePrepareLassoPointerDownCapture(e)) return;
    handleMarqueePointerDownCapture(e);
  }, [handleMarqueePointerDownCapture, handlePrepareLassoPointerDownCapture]);

  const handleContainerPointerMoveCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (handlePrepareLassoPointerMoveCapture(e)) return;
    handleMarqueePointerMoveCapture(e);
  }, [handleMarqueePointerMoveCapture, handlePrepareLassoPointerMoveCapture]);

  const handleContainerPointerEndCapture = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (handlePrepareLassoPointerEndCapture(e)) return;
    endMarqueeSelection(e);
  }, [endMarqueeSelection, handlePrepareLassoPointerEndCapture]);

  return (
    <div
      style={{ width: '100%', height: '100%', position: 'relative' }}
      onClick={handleCanvasClick}
      onPointerDownCapture={handleContainerPointerDownCapture}
      onPointerMoveCapture={handleContainerPointerMoveCapture}
      onPointerUpCapture={handleContainerPointerEndCapture}
      onPointerCancelCapture={handleContainerPointerEndCapture}
      ref={containerRef}
    >
      <Canvas
        key={`scene-canvas-${canvasRecoveryNonce}`}
        style={{ width: '100%', height: '100%', backgroundColor: 'var(--surface-0)', display: 'block' }}
        camera={defaultCamera}
        shadows={!isLinux}
        dpr={dynamicDpr}
        gl={{ stencil: true, logarithmicDepthBuffer: false, powerPreference: 'high-performance' }}
        onPointerMissed={handleScenePointerMissed}
      >
        <React.Profiler id="df-scene" onRender={handleProfilerRender}>
        <SceneRenderProfiler />
        <SceneRenderBindings
          rendererRef={rendererRef}
          sceneRef={sceneRef}
          onWebGlContextLost={handleWebGlContextLost}
          onWebGlContextRestored={handleWebGlContextRestored}
        />
        <Lights
          ambientIntensity={ambientIntensity ?? 1.2}
          directionalIntensity={directionalIntensity ?? 0.3}
          headlightIntensity={headlightIntensity ?? 1.0}
        />
        <Helpers
          gridWidthMm={activeBuildVolumeSettings.widthMm}
          gridDepthMm={activeBuildVolumeSettings.depthMm}
          originMinX={plateLocal.minX}
          originMinY={plateLocal.minY}
          buildPlateOpacity={(!thumbnailCaptureActive || includeBuildPlateDuringCapture) ? buildPlateOpacity : 0}
          showGrid={(!thumbnailCaptureActive || includeHelpersGridDuringCapture) && !hideGridHelpers}
          showBuildPlate={!thumbnailCaptureActive || includeBuildPlateDuringCapture}
          safetyMarginMm={activeBuildVolumeSettings.safetyMarginMm}
          frontLabel={frontFaceLabel}
          plateName={plateName}
          showPlateName={showPlateName}
          showPlateWidgets={showPlateWidgets}
          allowMultiPlate={allowMultiPlate}
          plateShape={plateShape}
          onPlateNameChange={onPlateNameChange}
          plateNamePlaceholder={plateNamePlaceholder}
          plateNameEditTitle={plateNameEditTitle}
          plateNameEmptyTitle={plateNameEmptyTitle}
          plates={plateLayers}
          ghostPlate={ghostPlateMode === 'off' || !nextPlateFrame
            ? null
            : { ...nextPlateFrame, armed: ghostPlateMode === 'armed' }}
          duplicateGhostPlates={duplicateGhostPlates}
          onActivatePlate={onActivatePlate}
          onRenamePlate={onRenamePlate}
          onAddPlate={onAddPlate}
          addPlateLabel={addPlateLabel}
          addPlateComingSoonTitle={addPlateComingSoonTitle}
          plateLocked={plateLocked}
          onTogglePlateLock={onTogglePlateLock}
          plateLockTitle={plateLockTitle}
          plateUnlockTitle={plateUnlockTitle}
          plateClearTitle={clearTitle}
          plateClearDisabledTitle={plateClearDisabledTitle}
          onClearPlate={onClearPlate}
          plateArrangeTitle={plateArrangeTitle}
          plateArrangeDisabledTitle={plateArrangeDisabledTitle}
          onArrangePlate={onArrangePlate}
        />
        {/* Always on: the clip planes are always present (parked outside the
            scene when a bound is open), and flipping the renderer's local
            clipping would recompile every material that carries them. */}
        <EnableLocalClipping enabled />
        <CameraProvider cameraRef={cameraRef} />
        <CameraProjectionController mode={cameraProjectionMode} perspectiveFov={perspectiveFov} sceneRadius={orthoSceneRadiusMm} />
        <OrthoFrustumSync
          mode={cameraProjectionMode}
          suspended={spaceMouseNavigationActive}
          sceneRadius={orthoSceneRadiusMm}
          fovDeg={perspectiveFov}
        />
        <CameraClipPlaneStabilizer />
        <OrthoPickRayAlignment />
        {/* GPU Picking Provider - wraps all pickable content when enabled */}
        <PickingProviderWrapper
          dragActive={isGizmoDragging || isGizmoRetargeting}
          enabled={gpuPickingTest}
          mode={mode}
          transformMode={transformMode}
          interactionEnabled={cameraInteractionCycleEnabled && modelPickerEnabled}
        >
          <SupportShaderWarmup />
          <PickingStateSyncer enabled={cameraInteractionCycleEnabled} />
          <PickingEmptySpaceHoverResetter enabled={cameraInteractionCycleEnabled && (mode === 'prepare' || mode === 'support')} />

          <React.Suspense fallback={null}>
              {models.map((model) => {
                const meshGroupRefCallback = cachedRefCallback(meshGroupRefCallbacks, model.id, assignMeshGroupRef);
                const actualMeshRefCallback = cachedRefCallback(actualMeshRefCallbacks, model.id, assignActualMeshRef);

                const isCaptureTintModel = thumbnailCaptureActive && model.visible;
                const isActive = isCaptureTintModel || model.id === activeModelId;
                const isSelectedModel = isCaptureTintModel || selectedModelIdSet.has(model.id);
                const isMarqueeCandidate = isMarqueeSelecting && marqueeCandidateIdSet.has(model.id);
                // A model on another bed is scenery: it keeps its shape, stops
                // answering the pointer, and is drawn dimmed to match the plate under
                // it. The first is what keeps a scene of full plates from raycasting
                // every model on it on every move.
                const modelPlateState = modelPlateStates.get(model.id);
                // Another bed's models are scenery — except while one is selected: a drag
                // onto a bed that does not become the one being worked on leaves the model
                // selected there, and it has to stay draggable. See `modelAnswersPointer`.
                const answersPointer = modelAnswersPointer(modelPlateState?.scope ?? 'active', isSelectedModel);
                const suppressModelInteraction = !answersPointer || !modelPickerEnabled || !cameraInteractionCycleEnabled || isGizmoDragging || isPostGizmoInteractionGuardActive || supportGizmoInteractionActive || isOrbitInteracting || isWheelZoomInteracting;
                const interactionLodEnabled = (isOrbitInteracting || isWheelZoomInteracting || spaceMouseNavigationActive) && !isActive;
                const supportNonSelectedOpacity = mode === 'support' && !!activeModelId && supportSingleObjectFocus && !isActive ? 0.5 : undefined;
                const shouldHideDuplicateSourceModel = Boolean(
                  hideDuplicateSourceDuringApply
                  && duplicatePreviewModel
                  && model.id === duplicatePreviewModel.id,
                );
                const likelySupportGeometry = model.isSupportGeometry !== undefined
                  ? model.isSupportGeometry
                  : !!model.geometry.meshDefects?.nativeRepairReport?.likely_support_geometry;
                const modelHoverTintColor = likelySupportGeometry ? likelySupportGeometryTintColor : hoverTintColor;
                const modelSelectedTintColor = likelySupportGeometry ? likelySupportGeometryTintColor : selectedTintColor;
                const isModelSelected = isCaptureTintModel
                  || (
                    isSelectedModel
                    && effectiveModelSelected
                    && (selectionHighlightMode === 'tint' || selectionHighlightMode === 'spotlight')
                  );
                // A bed you are not working on is dimmed, and so are the models standing on it —
                // unless one is selected. The selection tint is what says where it is, and a
                // dimmed base only muddies the colour the user picked it for; in the export
                // workspace, where everything on every bed reads as selected, dimming it is the
                // whole difference between the two beds.
                // A single-material printer cannot print a tank assignment, so the
                // mesh shows the colour it had before the material was assigned
                // even if the assignment is still on the model (a scene kept as-is
                // at import, or one restored from autosave mid-load).
                const modelHasMaterialState = !multiMaterialMode && (
                  !!model.materialProfileId
                  || (model.bodyColors?.some((entry) => !!entry) ?? false)
                );
                const modelBaseColor = modelHasMaterialState
                  ? (model.materialBaseColor || meshColor)
                  : (model.color || meshColor);
                const modelMeshColor = modelPlateState?.dimmedColor && !isModelSelected
                  ? modelPlateState.dimmedColor
                  : modelBaseColor;
                // Use live drag transform only during active/guarded gizmo interaction.
                // Otherwise stale refs can mask immediate panel-driven updates (e.g. reset scale).
                const liveDragTransformForRender = (
                  isGizmoDragging
                  || isGizmoRetargeting
                  || isPostGizmoInteractionGuardActive
                )
                  ? liveDragTransformRef.current
                  : null;

                // Use props.transform if active (for smooth drag), else model.transform
                const rawActiveTransformForRender = liveDragTransformForRender
                  ?? (isMultiGizmoSelection
                    ? (liveActiveTransformForMultiPreview ?? model.transform)
                    : (transform ?? model.transform));
                const shouldApplyLiveLiftAlignment =
                  (isGizmoDragging || isGizmoRetargeting || isPostGizmoInteractionGuardActive)
                  && !isActiveGizmoZMove
                  && (activeGizmoDragDescriptor?.operation
                    ?? (isPostGizmoInteractionGuardActive ? lastEndedGizmoOperationRef.current : null)) !== 'scale';
                const activeTransformForRender = isActive
                  ? (shouldApplyLiveLiftAlignment
                    ? (alignLiveTransformToLift(model, rawActiveTransformForRender) ?? rawActiveTransformForRender)
                    : rawActiveTransformForRender)
                  : rawActiveTransformForRender;
                const transformToUse = isActive
                  ? (duplicateActivePreviewTransform ?? activeTransformForRender)
                  : (multiGizmoPreviewTransformsById[model.id] ?? model.transform);
                const dropOffsetZ = entryDropOffsets[model.id] ?? 0;
                const animatedTransform = dropOffsetZ > 0
                  ? {
                    position: transformToUse.position.clone().add(new THREE.Vector3(0, 0, dropOffsetZ)),
                    rotation: transformToUse.rotation,
                    scale: transformToUse.scale,
                  }
                  : transformToUse;
                const showOutOfBoundsOverlay = !!activeBuildVolumeSettings?.enabled
                  && outOfBoundsModelIds.has(model.id)
                  && !interactionLodEnabled;
                // Use per-model visibility
                if (!model.visible) return null;
                if (shouldHideDuplicateSourceModel) return null;
                if (arrangeArraySourceModelIdSet.has(model.id)) return null;

                // The native repair/classify routines end with a manifold_csg
                // status check on the model section. When the CSG backend reports
                // any non-manifold status, overlay a red stripe pattern on
                // the model to flag it. Suppressed in the support tab so it
                // doesn't obscure support editing.
                const modelIsNonManifold =
                  mode !== 'support' &&
                  model.geometry.meshDefects?.nativeRepairReport?.model_is_manifold === false;

                return (
                  <React.Fragment key={model.id}>
                    <StlMesh
                      modelId={model.id}
                      clipLower={clipLower}
                      clipUpper={clipUpper}
                      geometry={model.geometry.geometry}
                      displayGeometry={model.geometry.displayGeometry}
                      meshColor={modelMeshColor} // Use model color, dimmed on a bed you are not working on
                      nonManifold={modelIsNonManifold} // Red checkerboard overlay when the model fails the manifold status check
                      meshRef={meshGroupRefCallback}
                      actualMeshRef={actualMeshRefCallback}
                      materialRoughness={materialRoughness}
                      bakedAoIntensity={bakedAoIntensity}
                      shaderType={shaderType ?? 'soft_clay'}
                      matcapVariant={matcapVariant}
                      flatUseVertexColors={flatUseVertexColors}
                      xrayOpacity={xrayOpacity}
                      heatmapMinAngle={heatmapMinAngle}
                      heatmapMaxAngle={heatmapMaxAngle}
                      heatmapColors={heatmapColors ?? emptyHeatmapColors}
                      interiorView={interiorView}
                      cavityGeometry={cavityGeometryByModelId?.get(model.id) ?? null}
                      higherContrastModelEdges={higherContrastModelEdges}
                      edgeGeometry={model.geometry.edgeGeometry}
                      blockerEditMode={blockerEditMode}
                      transform={animatedTransform}
                      mode={mode}
                      transformMode={transformMode}
                      isActiveModel={isActive}
                      onSmoothingGeometryActivate={onSmoothingGeometryActivate}
                      onSupportClick={onSupportClick}
                      onSupportHover={handleSupportHover}
                      onActiveModelChange={selectModelFromScene}
                      onSelectModeDragStart={handleSelectModeDragStart}
                      disableRaycast={
                        disableRaycast
                        || !answersPointer
                        || !modelPickerEnabled
                        || !cameraInteractionCycleEnabled
                        // R3F raycasts every model with a handler on every pointer
                        // move; while the camera moves no model can answer one, so
                        // they leave the interaction list for the gesture.
                        || isOrbitInteracting
                        || isWheelZoomInteracting
                        || spaceMouseNavigationActive
                      }
                      blockSupportPlacement={!cameraInteractionCycleEnabled || isGizmoDragging || blockSupportPlacement}
                      suppressNextClickRef={suppressNextCanvasClickRef}
                      isSelected={isModelSelected}
                      isMarqueeCandidate={isMarqueeCandidate}
                      onModelHoverPointChange={onModelHoverPointChange}
                      onModelHoverModelChange={onModelHoverModelChange}
                      hoverTintColor={modelHoverTintColor}
                      selectedTintColor={modelSelectedTintColor}
                      materialOutlineEnabled={multiMaterialMode}
                      bodyGeometries={model.splitBodies && model.splitBodies.length > 1
                        ? model.splitBodies.map((body) => body.geometry)
                        : undefined}
                      bodyColors={multiMaterialMode ? model.bodyColors : undefined}
                      selectedBodyIndices={selectedBodyIndicesByModel.get(model.id)}
                      hoverTintStrength={hoverTintStrength}
                      selectedTintStrength={selectedTintStrength}
                      supportNonSelectedOpacity={supportNonSelectedOpacity}
                      stressHeatmapReport={isActive ? activeStressReport : null}
                      printabilityHeatmap={isActive ? activePrintabilityReport : null}
                      interactionLodActive={interactionLodEnabled}
                      showOutOfBoundsOverlay={showOutOfBoundsOverlay}
                      outOfBoundsMin={shaderOutOfBoundsBounds?.min ?? null}
                      outOfBoundsMax={shaderOutOfBoundsBounds?.max ?? null}
                      outOfBoundsStripeColor={outOfBoundsStripeColor}
                      supportPlacementGuideEnabled={!thumbnailCaptureActive && isActive && supportPlacementGuideEnabled}
                      supportPlacementGuideColor="#baf72e"
                      supportPlacementGuideLineWidthMm={supportPlacementGuideLineWidthMm}
                      supportPlacementGuideOpacity={0.62}
                      suppressModelInteraction={suppressModelInteraction}
                      isExternallyHovered={hoveredModelId === model.id}
                      deferExternalTransformUpdates={
                        isActive
                        && mode === 'prepare'
                        && (transformMode === 'transform' || transformMode === 'select')
                        && !!liveDragTransformRef.current
                        && (isGizmoDragging || isPostGizmoInteractionGuardActive)
                      }
                      supportSectionGeometry={model.geometry.meshDefects?.supportSectionGeometry ?? null}
                      modelSectionGeometry={model.geometry.meshDefects?.modelSectionGeometry ?? null}
                      onHolePunchClick={onHolePunchClick}
                      onHolePunchHover={onHolePunchHover}
                      onOrganicCutClick={onOrganicCutClick}
                    >
                      {useActiveModelAttachedSupportProxy && isActive && (
                        <group
                          matrix={activeModelAttachedSupportLocalMatrix ?? undefined}
                          matrixAutoUpdate={false}
                          renderOrder={100000}
                        >
                          <ModelAttachedSupportLayer
                            plateClearanceTargets={plateClearanceTargets}
                            mode={mode}
                            modelFilterId={model.id}
                            hideRaftPrimitives={hideRaftPrimitives}
                            hideSupports={PREPARE_MERGED_SUPPORTS && prepareMergedSupports.entries.has(model.id)}
                            hidePlateContactPrimitives={hidePlateContactPrimitives}
                            supportColorsByModelId={supportColorsByModelId}
                            hoverTintColor={supportHoverTintColor}
                            hoverTintStrength={hoverTintStrength}
                            selectedTintStrength={selectedTintStrength}
                            activeModelId={activeModelId}
                            selectedModelIds={selectedModelIds}
                            marqueeCandidateModelIds={marqueeCandidateModelIds}
                  hoverModelId={supportHoverModelId}
                            modelDropOffsetsById={entryDropOffsets}
                            navigationLodActive={navigationLodActive}
                            disableSelectionAndHover={suppressSupportProxyPointerInteraction}
                            raftColorized={raftColorized}
                            raftHoverized={raftHoverized}
                            passive={!supportsAnswerPointer}
                            onModelPointerSelect={(modelId) => selectModelFromPointerHit(modelId)}
                            onModelPointerDragStart={handleSelectModeSupportDragStart}
                            supportRenderRefreshNonce={supportRenderRefreshNonce}
                            showOutOfBoundsOverlay={showOutOfBoundsOverlay}
                            outOfBoundsMin={shaderOutOfBoundsBounds?.min ?? null}
                            outOfBoundsMax={shaderOutOfBoundsBounds?.max ?? null}
                            outOfBoundsStripeColor={outOfBoundsStripeColor}
                            interiorView={interiorView}
                            cavityGeometryByModelId={cavityGeometryByModelId}
                            modelWorldInverseById={modelWorldInverseById}
                          />
                        </group>
                      )}

                      {PREPARE_MERGED_SUPPORTS && mode === 'prepare' && perfLayerEnabled('mergedMesh') && (
                        <PrepareMergedSupportMesh
                          entry={prepareMergedSupports.entries.get(model.id) ?? null}
                          clipLower={clipLower}
                          clipUpper={clipUpper}
                          selectedModelIds={selectedModelIds}
                          marqueeCandidateModelIds={marqueeCandidateModelIds}
                          hoverModelId={supportHoverModelId}
                          hoverTintStrength={hoverTintStrength}
                          pointerSceneryModelIds={plateSceneryModelIds}
                          // Hollowing hides the support layer (`supportsRef`);
                          // these meshes live in the model groups, so they take
                          // the same gate here.
                          // A support preview (multi-gizmo, duplicate source,
                          // arrange) draws these supports at its own delta; the
                          // merged mesh must not draw them twice.
                          visible={
                            transformMode !== 'hollowing'
                            && !prepareMergedSupportPreviewModelIdSet?.has(model.id)
                          }
                        />
                      )}

                      {(() => {
                        if (stressOverlayActive || (mode !== 'support' && mode !== 'analysis') || !showOverhangs) return null;
                        if (mode === 'support' && overhangOverlayByModelId) {
                          if (interiorView) {
                            if (!isActive) return null;
                            return (
                              <>
                                {visibleOverhangIslands.length > 0 && (
                                  <IslandOverhangOverlay
                                    geometry={model.geometry.geometry}
                                    regions={visibleOverhangIslands}
                                    toppleCoverage={toppleCoverage !== false}
                                    dragTotalMm3={dragTotalMm3}
                                  />
                                )}
                                {slenderPaintTriangleIds && slenderPaintTriangleIds.length > 0 && (
                                  <SlenderProtrusionOverlay
                                    geometry={model.geometry.geometry}
                                    triangleIds={slenderPaintTriangleIds}
                                  />
                                )}
                              </>
                            );
                          }
                          const modelOverhang = overhangOverlayByModelId.get(model.id);
                          if (!modelOverhang) return null;
                          return (
                            <>
                              {modelOverhang.regions.length > 0 && (
                                <IslandOverhangOverlay
                                  geometry={model.geometry.geometry}
                                  regions={modelOverhang.regions}
                                  toppleCoverage={modelOverhang.toppleCoverage}
                                  dragTotalMm3={modelOverhang.dragTotalMm3}
                                />
                              )}
                              {modelOverhang.slenderPaintTriangleIds && modelOverhang.slenderPaintTriangleIds.length > 0 && (
                                <SlenderProtrusionOverlay
                                  geometry={model.geometry.geometry}
                                  triangleIds={modelOverhang.slenderPaintTriangleIds}
                                />
                              )}
                            </>
                          );
                        }
                        if (!isActive) return null;
                        return (
                          <>
                            {visibleOverhangIslands.length > 0 && (
                              <IslandOverhangOverlay
                                geometry={model.geometry.geometry}
                                regions={visibleOverhangIslands}
                                toppleCoverage={toppleCoverage !== false}
                                dragTotalMm3={dragTotalMm3}
                              />
                            )}
                            {slenderPaintTriangleIds && slenderPaintTriangleIds.length > 0 && (
                              <SlenderProtrusionOverlay
                                geometry={model.geometry.geometry}
                                triangleIds={slenderPaintTriangleIds}
                              />
                            )}
                          </>
                        );
                      })()}
                      <SupportBlockerOverlay
                        geometry={model.geometry.geometry}
                        modelId={model.id}
                      />
                    </StlMesh>
                  </React.Fragment>
                );
              })}

              {duplicatePreviewModel
                && effectiveDuplicatePreviewTransforms.length > 0
                ? (
                  <GhostPreviewInstances
                    geometry={duplicatePreviewModel.geometry.geometry}
                    center={duplicatePreviewModel.geometry.center}
                    color={isLightTheme ? '#3a3a3a' : (duplicatePreviewModel.color ?? '#a3a3a3')}
                    transforms={effectiveDuplicatePreviewTransforms}
                    opacity={isLightTheme ? 0.45 : 0.22}
                    renderOrder={2}
                  />
                )
                : null}

              {renderSupportGhostPreviews
                && duplicatePreviewModel
                && duplicateSupportPreviewDeltas.length > 0
                ? duplicateSupportPreviewDeltas.map((deltaMatrix, index) => (
                    <group
                      key={`duplicate-support-preview-${index}`}
                      matrix={deltaMatrix}
                      matrixAutoUpdate={false}
                      raycast={() => null}
                    >
                      <ModelAttachedSupportLayer
                        plateClearanceTargets={plateClearanceTargets}
                        mode={mode}
                        navigationLodActive
                        hideRaftPrimitives={hideRaftPrimitives}
                        hidePlateContactPrimitives={hidePlateContactPrimitives}
                        supportColorsByModelId={supportColorsByModelId}
                        hoverTintColor={supportHoverTintColor}
                        hoverTintStrength={hoverTintStrength}
                        selectedTintStrength={selectedTintStrength}
                        activeModelId={null}
                        selectedModelIds={emptySelectedModelIds}
                        hoverModelId={null}
                        modelDropOffsetsById={emptyModelDropOffsets}
                        modelFilterId={duplicatePreviewModel.id}
                        ghostOpacity={0.3}
                        ghostRenderOrder={2}
                        disableSelectionAndHover
                        raftColorized={false}
                        raftHoverized={false}
                        passive
                        supportProxyIncludeDetailedPrimitives={!useSimplifiedSupportGhostProxy}
                        supportRenderRefreshNonce={supportRenderRefreshNonce}
                      />
                    </group>
                  ))
                : null}

              {hideDuplicateSourceDuringApply
                && duplicatePreviewModel
                && duplicatePreviewMeshOffset
                && duplicateActivePreviewTransform
                ? (
                  <group
                    key="duplicate-source-preview"
                    position={duplicateActivePreviewTransform.position}
                    quaternion={quaternionFromGlobalEuler(duplicateActivePreviewTransform.rotation)}
                    scale={duplicateActivePreviewTransform.scale}
                    raycast={() => null}
                  >
                    <mesh
                      geometry={duplicatePreviewModel.geometry.geometry}
                      position={duplicatePreviewMeshOffset}
                      raycast={() => null}
                      renderOrder={2}
                    >
                      <meshBasicMaterial
                        color={duplicatePreviewModel.color ?? '#a3a3a3'}
                        transparent
                        opacity={0.22}
                        depthWrite={false}
                        toneMapped={false}
                      />
                    </mesh>
                  </group>
                )
                : null}

              {arrangeGhostPreviewGroups.length > 0
                ? arrangeGhostPreviewGroups.map((group) => (
                  <GhostPreviewInstances
                    key={`arrange-array-preview-${group.model.id}`}
                    geometry={group.model.geometry.geometry}
                    center={group.model.geometry.center}
                    color={isLightTheme ? '#3a3a3a' : (group.model.color ?? '#a3a3a3')}
                    transforms={group.transforms}
                    opacity={isLightTheme ? 0.45 : 0.22}
                    renderOrder={2}
                  />
                ))
                : null}

              {renderDuplicateSourceSupportGhostPreview
                && duplicatePreviewModel
                && duplicateActiveSupportPreviewDelta
                ? (
                    <group
                      key="duplicate-source-support-preview"
                      matrix={duplicateActiveSupportPreviewDelta}
                      matrixAutoUpdate={false}
                      raycast={() => null}
                    >
                      <ModelAttachedSupportLayer
                        plateClearanceTargets={plateClearanceTargets}
                        mode={mode}
                        navigationLodActive
                        hideRaftPrimitives={hideRaftPrimitives}
                        hidePlateContactPrimitives={hidePlateContactPrimitives}
                        supportColorsByModelId={supportColorsByModelId}
                        hoverTintColor={supportHoverTintColor}
                        hoverTintStrength={hoverTintStrength}
                        selectedTintStrength={selectedTintStrength}
                        activeModelId={null}
                        selectedModelIds={emptySelectedModelIds}
                        hoverModelId={null}
                        modelDropOffsetsById={emptyModelDropOffsets}
                        modelFilterId={duplicatePreviewModel.id}
                        ghostOpacity={0.3}
                        ghostRenderOrder={2}
                        disableSelectionAndHover
                        raftColorized={false}
                        raftHoverized={false}
                        passive
                        supportProxyIncludeDetailedPrimitives={!useSimplifiedSupportGhostProxy}
                        supportRenderRefreshNonce={supportRenderRefreshNonce}
                      />
                    </group>
                  )
                : null}

              {renderSupportGhostPreviews && arrangeSupportPreviewDeltas.length > 0
                ? arrangeSupportPreviewDeltas.map(({ modelId, delta }) => (
                    <group
                      key={`arrange-support-preview-${modelId}`}
                      matrix={delta}
                      matrixAutoUpdate={false}
                      raycast={() => null}
                    >
                      <ModelAttachedSupportLayer
                        plateClearanceTargets={plateClearanceTargets}
                        mode={mode}
                        navigationLodActive
                        hideRaftPrimitives={hideRaftPrimitives}
                        hidePlateContactPrimitives={hidePlateContactPrimitives}
                        supportColorsByModelId={supportColorsByModelId}
                        hoverTintColor={supportHoverTintColor}
                        hoverTintStrength={hoverTintStrength}
                        selectedTintStrength={selectedTintStrength}
                        activeModelId={null}
                        selectedModelIds={emptySelectedModelIds}
                        hoverModelId={null}
                        modelDropOffsetsById={emptyModelDropOffsets}
                        modelFilterId={modelId}
                        ghostOpacity={0.45}
                        ghostRenderOrder={2}
                        disableSelectionAndHover
                        raftColorized={false}
                        raftHoverized={false}
                        passive
                        supportProxyIncludeDetailedPrimitives={!useSimplifiedSupportGhostProxy}
                        supportRenderRefreshNonce={supportRenderRefreshNonce}
                      />
                    </group>
                  ))
                : null}

              {activeBuildVolumeSettings.showModelBoundingBoxes && !thumbnailCaptureActive
                ? modelBoundingBoxDebugData.map((entry) => (
                  <lineSegments key={`model-bounds-debug-${entry.id}`} renderOrder={30} raycast={() => null}>
                    <bufferGeometry>
                      <bufferAttribute
                        attach="attributes-position"
                        args={[entry.positions, 3]}
                      />
                    </bufferGeometry>
                    <lineBasicMaterial
                      color={entry.color}
                      transparent
                      opacity={0.9}
                      depthWrite={false}
                      depthTest
                    />
                  </lineSegments>
                ))
                : null}

              {!thumbnailCaptureActive && dragCornerCageModelIds.length > 0
                ? dragCornerCageModelIds.map((modelId) => {
                  let cageArgs = dragCornerCagePositionsRef.current.get(modelId);
                  if (!cageArgs) {
                    cageArgs = [buildEmptyCornerOnlyWireframePositions(), 3];
                    dragCornerCagePositionsRef.current.set(modelId, cageArgs);
                  }
                  return (
                    <lineSegments
                      key={`drag-corner-cage-${modelId}`}
                      ref={(node) => {
                        dragCornerCageRefs.current[modelId] = node;
                      }}
                      renderOrder={31}
                      raycast={() => null}
                    >
                      <bufferGeometry>
                        <bufferAttribute
                          attach="attributes-position"
                          args={cageArgs}
                        />
                      </bufferGeometry>
                      <lineBasicMaterial
                        color={modelId === activeModelId ? '#baf72e' : '#8be63d'}
                        transparent
                        opacity={0.86}
                        blending={THREE.AdditiveBlending}
                        toneMapped={false}
                        depthWrite={false}
                        depthTest={false}
                      />
                    </lineSegments>
                  );
                })
                : null}

              {!thumbnailCaptureActive && activeBuildVolumeSettings?.enabled && buildVolumeBoxGeometry && buildVolumeEdgeGeometry && (
                <group
                  ref={buildVolumeBoundsOverlayRef}
                  userData={{ thumbnailHelperType: 'buildVolumeOverlay' }}
                  renderOrder={28}
                  position={[
                    (buildVolumeBounds!.min.x + buildVolumeBounds!.max.x) * 0.5,
                    (buildVolumeBounds!.min.y + buildVolumeBounds!.max.y) * 0.5,
                    activeBuildVolumeSettings.maxZMm * 0.5,
                  ]}
                  raycast={() => null}
                >
                  <mesh geometry={buildVolumeBoxGeometry} raycast={() => null} renderOrder={27}>
                    <meshBasicMaterial
                      color={outOfBoundsModels.length > 0 ? '#ff5b6f' : '#78b7ff'}
                      transparent
                      opacity={0.04}
                      depthWrite={false}
                      side={THREE.BackSide}
                    />
                  </mesh>
                  <lineSegments geometry={buildVolumeEdgeGeometry} renderOrder={29} raycast={() => null}>
                    <lineBasicMaterial
                      color={outOfBoundsModels.length > 0 ? '#ff5b6f' : '#8abfff'}
                      transparent
                      // Quiet by default: the box marks the limit, it is not something
                      // to look at. The out-of-bounds colour stays loud, because that
                      // one is a warning.
                      opacity={outOfBoundsModels.length > 0 ? 0.36 : 0.18}
                      depthWrite={false}
                      depthTest
                    />
                  </lineSegments>
                </group>
              )}

              {/* Raft system (Crenelated) - uses supports roots + active model footprint */}
              {/* Wrap all support/raft geometry in a drag group so they move as one during gizmo drags */}
              <group ref={supportDragGroupRef ?? undefined} renderOrder={100000}>
              {!useActiveModelAttachedSupportProxy && (
                <ModelAttachedSupportLayer
                  plateClearanceTargets={plateClearanceTargets}
                  mode={mode}
                  excludeModelId={duplicateSourceSupportPreviewModelId}
                  excludeModelIds={supportBaseExcludeModelIds}
                  supportExcludeModelIds={prepareMergedSupportProxyExcludeModelIds}
                  showAllModelSupportsInSupportMode={mode === 'support' && !supportSingleObjectFocus}
                  hideSupports={stressOverlayActive}
                  hideRaftPrimitives={hideRaftPrimitives || stressOverlayActive}
                  hideRaftPrimitivesForInactiveModels={mode === 'support' && supportSingleObjectFocus && !!activeModelId}
                  hidePlateContactPrimitives={hidePlateContactPrimitives}
                  supportColorsByModelId={supportColorsByModelId}
                  hoverTintColor={supportHoverTintColor}
                  hoverTintStrength={hoverTintStrength}
                  selectedTintStrength={selectedTintStrength}
                  activeModelId={activeModelId}
                  selectedModelIds={selectedModelIds}
                  marqueeCandidateModelIds={marqueeCandidateModelIds}
                  hoverModelId={supportHoverModelId}
                  modelDropOffsetsById={entryDropOffsets}
                  navigationLodActive={navigationLodActive}
                  disableSelectionAndHover={suppressSupportProxyPointerInteraction}
                  pointerSceneryModelIds={plateSceneryModelIds}
                  raftColorized={raftColorized}
                  raftHoverized={raftHoverized}
                  onModelPointerSelect={(modelId) => selectModelFromPointerHit(modelId)}
                  onModelPointerDragStart={handleSelectModeSupportDragStart}
                  supportRendererRef={supportsRef as React.Ref<THREE.Group>}
                  supportRenderRefreshNonce={supportRenderRefreshNonce}
                  showOutOfBoundsOverlay={!!activeBuildVolumeSettings?.enabled && outOfBoundsModelIds.size > 0 && perfLayerEnabled('overlay')}
                  outOfBoundsMin={shaderOutOfBoundsBounds?.min ?? null}
                  outOfBoundsMax={shaderOutOfBoundsBounds?.max ?? null}
                  outOfBoundsStripeColor={outOfBoundsStripeColor}
                  placementPreviews={gatedPlacementPreviews}
                  interiorView={interiorView}
                  cavityGeometryByModelId={cavityGeometryByModelId}
                  modelWorldInverseById={modelWorldInverseById}
                />
              )}
              </group>{/* end supportDragGroupRef */}

              {/* The scrub preview cuts one plate at the origin, so it needs that plate's
                  supports and rafts alone, moved as its models are; the world layer above
                  holds every plate's where they stand (#867). The group is hidden, not the
                  meshes: the preview's stencil reads each mesh's own visibility, and this
                  scene never draws them. */}
              {printingPlateSupports && (
                <group
                  ref={printingPlateSupports.groupRef}
                  visible={false}
                  position={[-printingPlateSupports.offsetMm.dxMm, -printingPlateSupports.offsetMm.dyMm, 0]}
                  raycast={() => null}
                >
                  <ModelAttachedSupportLayer
                    plateClearanceTargets={plateClearanceTargets}
                    mode={mode}
                    excludeModelIds={printingPlateSupports.excludeModelIds}
                    hideRaftPrimitives={hideRaftPrimitives}
                    hidePlateContactPrimitives={hidePlateContactPrimitives}
                    activeModelId={null}
                    selectedModelIds={emptySelectedModelIds}
                    hoverModelId={null}
                    modelDropOffsetsById={emptyModelDropOffsets}
                    disableSelectionAndHover
                    raftColorized={false}
                    raftHoverized={false}
                    passive
                    supportRenderRefreshNonce={supportRenderRefreshNonce}
                  />
                </group>
              )}

              {(clipUpper != null || indicatorPlaneZ != null) && !hideCrossSectionCap && (
                <CrossSectionStencilCap
                  key="cross-section-cap-top"
                  entries={crossSectionCapEntries}
                  liveTransformsRef={crossSectionLiveTransformsRef}
                  sourceObjectRef={supportDragGroupRef}
                  sourceObjectVersion={clipUpper != null ? crossSectionStencilSourceVersion : undefined}
                  extraSources={[activeGroupRef.current]}
                  extraSourcesKey={activeModelId}
                  y={(clipUpper ?? indicatorPlaneZ)!}
                  otherClipY={clipLower}
                  color={clipUpper != null ? '#FFFFFF' : (indicatorPlaneColor ?? '#ec2a77')}
                  planeWidthMm={crossSectionPlaneWidthMm}
                  planeHeightMm={crossSectionPlaneHeightMm}
                  planeOffsetMm={crossSectionPlaneOffsetMm}
                  capOpacity={clipUpper != null ? 1 : 0.78}
                  capDepthTest={clipUpper != null}
                  glowThicknessMm={clipUpper != null ? 0 : 0.11}
                  glowOpacity={clipUpper != null ? 0 : 0.44}
                  glowColor={clipUpper != null ? undefined : (indicatorPlaneColor ?? '#ec2a77')}
                  peelOverlay={clipUpper != null ? activePrintabilityReport?.peelOverlay : undefined}
                  visible={!hideCrossSectionCap && (clipUpper != null || indicatorPlaneZ != null)}
                  debugOverrides={topCapDebugOverrides}
                />
              )}

              {clipLower != null && !hideCrossSectionCap && (
                <CrossSectionStencilCap
                  key="cross-section-cap-bottom"
                  entries={crossSectionCapEntries}
                  liveTransformsRef={crossSectionLiveTransformsRef}
                  sourceObjectRef={supportDragGroupRef}
                  sourceObjectVersion={crossSectionStencilSourceVersion}
                  extraSources={[activeGroupRef.current]}
                  extraSourcesKey={activeModelId}
                  y={clipLower}
                  otherClipY={clipUpper}
                  color="#FFFFFF"
                  planeWidthMm={crossSectionPlaneWidthMm}
                  planeHeightMm={crossSectionPlaneHeightMm}
                  planeOffsetMm={crossSectionPlaneOffsetMm}
                  capOpacity={1}
                  capDepthTest={false}
                  direction="bottom"
                  renderOrderOffset={1}
                  visible={!hideCrossSectionCap}
                  debugOverrides={bottomCapDebugOverrides}
                />
              )}

              {!hideRaftPrimitives
                && !thumbnailCaptureActive
                && (!isGizmoDragging || isMoveDrag)
                && !isGizmoRetargeting
                && !hideFootprintOutlineForPreview
                && !(transformMode === 'placeOnFace' && disableRaycast)
                && (
                <>
                  <FootprintOutlineGroup
                    targets={footprintOutlineTargets}
                    resolveTarget={resolveFootprintOutlineTarget}
                    liveTransformsRef={crossSectionLiveTransformsRef}
                    color={supportHoverTintColor}
                  />
                </>
              )}

              {satDebugTargets.map((entry) => (
                <SliceSatBoundingMeshRenderer
                  key={`sat-debug-${entry.id}`}
                  modelGeometry={entry.geometry}
                  modelTransform={entry.transform}
                  enabled={Boolean(activeBuildVolumeSettings.showSliceSatBoundingMesh)}
                  renderMode={activeBuildVolumeSettings.sliceSatBoundingMeshMode === 'accurate_hull'
                    ? 'hull'
                    : activeBuildVolumeSettings.experimentalSliceSatBoundingMeshRenderMode}
                  interactionActive={isGizmoDragging}
                />
              ))}

              {/* During active-model proxy drag, keep other models' supports/rafts visible in world space. */}
              {useActiveModelAttachedSupportProxy && activeModelId && (
                <group renderOrder={100000}>
                <ModelAttachedSupportLayer
                  plateClearanceTargets={plateClearanceTargets}
                  mode={mode}
                  excludeModelId={worldSupportExcludeModelId}
                  excludeModelIds={worldSupportExcludeModelIds}
                  supportExcludeModelIds={prepareMergedSupportProxyExcludeModelIds}
                  hideRaftPrimitives={hideRaftPrimitives}
                  hidePlateContactPrimitives={hidePlateContactPrimitives}
                  supportColorsByModelId={supportColorsByModelId}
                  hoverTintColor={supportHoverTintColor}
                  hoverTintStrength={hoverTintStrength}
                  selectedTintStrength={selectedTintStrength}
                  activeModelId={activeModelId}
                  selectedModelIds={selectedModelIds}
                  marqueeCandidateModelIds={marqueeCandidateModelIds}
                  hoverModelId={supportHoverModelId}
                  modelDropOffsetsById={entryDropOffsets}
                  navigationLodActive={navigationLodActive}
                  disableSelectionAndHover={suppressSupportProxyPointerInteraction}
                  pointerSceneryModelIds={plateSceneryModelIds}
                  raftColorized={raftColorized}
                  raftHoverized={raftHoverized}
                  passive={!supportsAnswerPointer}
                  onModelPointerSelect={(modelId) => selectModelFromPointerHit(modelId)}
                  onModelPointerDragStart={handleSelectModeSupportDragStart}
                  supportRenderRefreshNonce={supportRenderRefreshNonce}
                  interiorView={interiorView}
                  cavityGeometryByModelId={cavityGeometryByModelId}
                  modelWorldInverseById={modelWorldInverseById}
                />
                </group>
              )}

              {multiGizmoSupportPreviewDeltas.length > 0
                ? multiGizmoSupportPreviewDeltas.map(({ modelId, delta }) => (
                    <group
                      key={`multi-gizmo-support-preview-${modelId}`}
                      ref={(node) => {
                        multiGizmoSupportPreviewGroupRefs.current[modelId] = node;
                      }}
                      matrix={delta}
                      matrixAutoUpdate={false}
                      renderOrder={100000}
                      raycast={() => null}
                    >
                      <ModelAttachedSupportLayer
                        plateClearanceTargets={plateClearanceTargets}
                        mode={mode}
                        navigationLodActive={navigationLodActive}
                        hideRaftPrimitives={hideRaftPrimitives}
                        hidePlateContactPrimitives={hidePlateContactPrimitives}
                        supportColorsByModelId={supportColorsByModelId}
                        hoverTintColor={supportHoverTintColor}
                        hoverTintStrength={hoverTintStrength}
                        selectedTintStrength={selectedTintStrength}
                        activeModelId={activeModelId}
                        selectedModelIds={selectedModelIds}
                        marqueeCandidateModelIds={marqueeCandidateModelIds}
                        hoverModelId={supportHoverModelId}
                        modelDropOffsetsById={entryDropOffsets}
                        modelFilterId={modelId}
                        disableSelectionAndHover={suppressSupportProxyPointerInteraction}
                        raftColorized={raftColorized}
                        raftHoverized={raftHoverized}
                        passive
                        supportRenderRefreshNonce={supportRenderRefreshNonce}
                      />
                    </group>
                  ))
                : null}

              {isMultiGizmoSelection && (
                <group
                  ref={multiGizmoAnchorRef}
                  position={multiGizmoCenter ?? new THREE.Vector3(0, 0, 0)}
                  visible={false}
                  raycast={() => null}
                />
              )}

              {/* Gizmo attached to active model */}
              {mode === 'prepare' && transformMode === 'transform' && activeModelId && !thumbnailCaptureActive && (
                <UnifiedGizmo
                  key={`main-gizmo-${gizmoResetNonce}`}
                  meshRef={(isMultiGizmoSelection ? multiGizmoAnchorRef : activeGroupRef) as React.RefObject<THREE.Group | THREE.Mesh | null>}
                  followMeshRef
                  position={[
                    (isMultiGizmoSelection ? (multiGizmoCenter?.x ?? activeModelTransform?.position.x) : activeModelTransform?.position.x) ?? 0,
                    (isMultiGizmoSelection ? (multiGizmoCenter?.y ?? activeModelTransform?.position.y) : activeModelTransform?.position.y) ?? 0,
                    (isMultiGizmoSelection ? (multiGizmoCenter?.z ?? activeModelTransform?.position.z) : activeModelTransform?.position.z) ?? 0,
                  ]}
                  rotation={gizmoFrameRotation}
                  enableMove
                  enableRotate
                  enableScale
                  uniformScaling={uniformScaling}
                  onDragStateChange={setIsGizmoDragging}
                  onRetargetingChange={setIsGizmoRetargeting}
                  onMove={(delta) => {
                    if (activeGroupRef.current) {
                      activeGroupRef.current.position.add(delta);
                      applySupportGroupDelta();
                      const live = captureActiveGroupTransform();
                      if (live) {
                        const correctedLive = dragMoveLockZEnabledRef.current
                          ? {
                              position: live.position.clone().setZ(dragMoveLockedZRef.current),
                              rotation: live.rotation,
                              scale: live.scale,
                            }
                          : live;
                        activeGroupRef.current.position.copy(correctedLive.position);
                        activeGroupRef.current.quaternion.copy(new THREE.Quaternion().setFromEuler(correctedLive.rotation));
                        activeGroupRef.current.scale.copy(correctedLive.scale);
                        applySupportGroupDelta();
                        if (isMultiGizmoSelection && gizmoGroupStartSnapshot?.operation === 'move') {
                          const immediatePreviewByModelId = buildMultiSelectionTransformsFromActive(gizmoGroupStartSnapshot, {
                            position: correctedLive.position.clone(),
                            rotation: correctedLive.rotation.clone(),
                            scale: correctedLive.scale.clone(),
                          });
                          applyImmediateMultiPreview(gizmoGroupStartSnapshot, immediatePreviewByModelId);
                          setMultiGizmoAnchorPosition(computeCenterFromTransforms(immediatePreviewByModelId));
                        }

                        queueLiveDragTransform({
                          position: correctedLive.position.clone(),
                          rotation: correctedLive.rotation.clone(),
                          scale: correctedLive.scale.clone(),
                        });
                        // Same frame as the imperative move above, as the select
                        // drag does: a deferred update lands a frame later and the
                        // corners trail behind a fast drag.
                        updateDragCornerCagesNow();
                      }
                    }
                  }}
                    onMoveStart={(axis) => {
                    stopActiveModelDropAnimation();
                    captureGizmoDragBeforeMatrix();
                      const details = axis ? { axis } : undefined;
                      const shouldProceed = onTransformStart?.('move', details);
                      if (shouldProceed === false) return false;
                      setActiveGizmoDragDescriptor({ operation: 'move', axis });
                    if (activeModelId && activeModel) {
                      const sourceTransform = transform ?? activeModel.transform;
                      // Dragging an in-plane arrow pins the height, so a sideways drag
                      // can't drift off the plate. In the model's own frame those arrows
                      // tilt out of the plate's plane, so ask the axis this drag actually
                      // follows: pin the height only while it really is horizontal.
                      dragMoveLockZEnabledRef.current = Math.abs(
                        gizmoAxisWorldDirection(axis).z,
                      ) < 1e-6;
                      dragMoveLockedZRef.current = sourceTransform.position.z;
                      const idsForCage = isMultiGizmoSelection
                        ? selectedTransformableModelIds
                        : [activeModelId];
                      scheduleDragCornerCagePrime(idsForCage, sourceTransform);
                      queueLiveDragTransform({
                        position: sourceTransform.position.clone(),
                        rotation: sourceTransform.rotation.clone(),
                        scale: sourceTransform.scale.clone(),
                      });
                      gizmoTransformStartSnapshotRef.current = {
                        modelId: activeModelId,
                        operation: 'move',
                        before: {
                          position: sourceTransform.position.clone(),
                          rotation: sourceTransform.rotation.clone(),
                          scale: sourceTransform.scale.clone(),
                        },
                      };

                      if (isMultiGizmoSelection) {
                        const beforeByModelId: Record<string, ModelTransform> = {};
                        selectedTransformableModelIds.forEach((modelId) => {
                          const model = models.find((entry) => entry.id === modelId);
                          if (!model) return;
                          const beforeTransform = modelId === activeModelId ? sourceTransform : model.transform;
                          beforeByModelId[modelId] = {
                            position: beforeTransform.position.clone(),
                            rotation: beforeTransform.rotation.clone(),
                            scale: beforeTransform.scale.clone(),
                          };
                        });

                        const positions = Object.values(beforeByModelId).map((entry) => entry.position);
                        const pivot = positions.length > 0
                          ? positions.reduce((acc, pos) => acc.add(pos.clone()), new THREE.Vector3()).multiplyScalar(1 / positions.length)
                          : sourceTransform.position.clone();

                        setGizmoGroupStartSnapshot({
                          operation: 'move',
                          activeModelId,
                          pivot,
                          beforeByModelId,
                        });
                      } else {
                        setGizmoGroupStartSnapshot(null);
                      }
                    }
                      return true;
                  }}
                  onMoveEnd={() => {
                    markGizmoDragEnded(true);
                    dragMoveLockZEnabledRef.current = false;
                    dragMoveLockedZRef.current = 0;
                    const live = captureActiveGroupTransform();
                    if (live) {
                      if (onTransformChange && !isMultiGizmoSelection) {
                        flushPendingTransformChange();
                        onTransformChange(live.position, live.rotation, live.scale);
                      }

                      const startSnapshot = gizmoTransformStartSnapshotRef.current;
                      if (startSnapshot && startSnapshot.modelId === activeModelId && !isMultiGizmoSelection) {
                        onGizmoTransformCommit?.({
                          modelId: activeModelId,
                          operation: startSnapshot.operation,
                          before: {
                            position: startSnapshot.before.position.clone(),
                            rotation: startSnapshot.before.rotation.clone(),
                            scale: startSnapshot.before.scale.clone(),
                          },
                          after: {
                            position: live.position.clone(),
                            rotation: live.rotation.clone(),
                            scale: live.scale.clone(),
                          },
                        });
                      }

                      if (isMultiGizmoSelection && gizmoGroupStartSnapshot?.operation === 'move') {
                        const finalByModelId = buildMultiSelectionTransformsFromActive(gizmoGroupStartSnapshot, {
                          position: live.position.clone(),
                          rotation: live.rotation.clone(),
                          scale: live.scale.clone(),
                        });
                        applyImmediateMultiPreview(gizmoGroupStartSnapshot, finalByModelId);
                        setMultiGizmoAnchorPosition(computeCenterFromTransforms(finalByModelId));
                        const entries = Object.entries(gizmoGroupStartSnapshot.beforeByModelId).map(([modelId, before]) => {
                          const after = modelId === activeModelId
                            ? {
                                position: live.position.clone(),
                                rotation: live.rotation.clone(),
                                scale: live.scale.clone(),
                              }
                            : (finalByModelId[modelId] ?? before);

                          return {
                            modelId,
                            before: {
                              position: before.position.clone(),
                              rotation: before.rotation.clone(),
                              scale: before.scale.clone(),
                            },
                            after: {
                              position: after.position.clone(),
                              rotation: after.rotation.clone(),
                              scale: after.scale.clone(),
                            },
                          };
                        });

                        onGizmoTransformGroupCommit?.({
                          operation: 'move',
                          entries,
                        });
                      }
                    }
                    gizmoTransformStartSnapshotRef.current = null;
                    setActiveGizmoDragDescriptor(null);
                    onTransformEnd?.('move', live ?? undefined, { skipStoreCommit: isMultiGizmoSelection });
                    queueLiveDragTransform(null);
                    setGizmoGroupStartSnapshot(null);
                    clearDragCornerCageBaseData();
                    if (!onTransformEnd) {
                      scheduleSupportDragGroupReset();
                    }
                  }}
                  onRotate={(axis, angle) => {
                    if (activeGroupRef.current) {
                      const rotationAxis =
                        axis === 'x'
                          ? new THREE.Vector3(1, 0, 0)
                          : axis === 'y'
                            ? new THREE.Vector3(0, 1, 0)
                            : new THREE.Vector3(0, 0, 1);
                      // In local space the ring's axis is the model's, so carry it into
                      // world coordinates before turning about it.
                      rotationAxis.applyQuaternion(gizmoRotationFrameRef.current);
                      const quaternion = new THREE.Quaternion().setFromAxisAngle(rotationAxis, -angle);
                      activeGroupRef.current.quaternion.premultiply(quaternion);
                      applySupportGroupDelta();
                      const live = captureActiveGroupTransform();
                      if (live && isMultiGizmoSelection && gizmoGroupStartSnapshot?.operation === 'rotate') {
                        // The selection turns about its centre, so the active model orbits too
                        // rather than turning in place; the page seats everything on release.
                        const immediatePreviewByModelId = buildMultiSelectionTransformsFromActive(gizmoGroupStartSnapshot, live);
                        const activePreview = immediatePreviewByModelId[gizmoGroupStartSnapshot.activeModelId];
                        if (activePreview) {
                          activeGroupRef.current.position.copy(activePreview.position);
                          applySupportGroupDelta();
                        }
                        applyImmediateMultiPreview(gizmoGroupStartSnapshot, immediatePreviewByModelId);
                        queueLiveDragTransform(activePreview ?? live);
                      } else if (live) {
                        const correctedLive = alignLiveTransformToLift(activeModel ?? null, live) ?? live;
                        activeGroupRef.current.position.copy(correctedLive.position);
                        activeGroupRef.current.quaternion.copy(new THREE.Quaternion().setFromEuler(correctedLive.rotation));
                        activeGroupRef.current.scale.copy(correctedLive.scale);
                        applySupportGroupDelta();
                        queueLiveDragTransform({
                          position: correctedLive.position.clone(),
                          rotation: correctedLive.rotation.clone(),
                          scale: correctedLive.scale.clone(),
                        });
                      }
                    }
                  }}
                  onRotateStart={(axis) => {
                    stopActiveModelDropAnimation();
                    captureGizmoDragBeforeMatrix();
                    gizmoRotationFrameRef.current.copy(gizmoFrameQuaternion);
                    const shouldProceed = onTransformStart?.('rotate', { axis });
                    if (shouldProceed === false) return false;
                    setActiveGizmoDragDescriptor({ operation: 'rotate', axis });
                    clearDragCornerCageBaseData();
                    setGizmoGroupStartSnapshot(null);
                    if (activeModelId && activeModel) {
                      const sourceTransform = transform ?? activeModel.transform;
                      queueLiveDragTransform({
                        position: sourceTransform.position.clone(),
                        rotation: sourceTransform.rotation.clone(),
                        scale: sourceTransform.scale.clone(),
                      });
                      gizmoTransformStartSnapshotRef.current = {
                        modelId: activeModelId,
                        operation: 'rotate',
                        before: {
                          position: sourceTransform.position.clone(),
                          rotation: sourceTransform.rotation.clone(),
                          scale: sourceTransform.scale.clone(),
                        },
                      };

                      if (isMultiGizmoSelection) {
                        const beforeByModelId: Record<string, ModelTransform> = {};
                        selectedTransformableModelIds.forEach((modelId) => {
                          const model = models.find((entry) => entry.id === modelId);
                          if (!model) return;
                          const beforeTransform = modelId === activeModelId ? sourceTransform : model.transform;
                          beforeByModelId[modelId] = {
                            position: beforeTransform.position.clone(),
                            rotation: beforeTransform.rotation.clone(),
                            scale: beforeTransform.scale.clone(),
                          };
                        });
                        setGizmoGroupStartSnapshot({
                          operation: 'rotate',
                          activeModelId,
                          pivot: computeCenterFromTransforms(beforeByModelId) ?? sourceTransform.position.clone(),
                          beforeByModelId,
                        });
                      }
                    }
                    return true;
                  }}
                  onRotateEnd={() => {
                    markGizmoDragEnded(true);
                    const capturedLive = captureActiveGroupTransform();
                    const fallbackLive = liveDragTransformRef.current;
                    const live = capturedLive ?? (fallbackLive
                      ? {
                          position: fallbackLive.position.clone(),
                          rotation: fallbackLive.rotation.clone(),
                          scale: fallbackLive.scale.clone(),
                        }
                      : null);

                    const isGroupRotate = isMultiGizmoSelection && gizmoGroupStartSnapshot?.operation === 'rotate';
                    if (live && onTransformChange && !isGroupRotate) {
                      flushPendingTransformChange();
                      onTransformChange(live.position, live.rotation, live.scale);
                    }

                    const startSnapshot = gizmoTransformStartSnapshotRef.current;
                    if (live && isGroupRotate && gizmoGroupStartSnapshot) {
                      const finalByModelId = buildMultiSelectionTransformsFromActive(gizmoGroupStartSnapshot, live);
                      applyImmediateMultiPreview(gizmoGroupStartSnapshot, finalByModelId);
                      onGizmoTransformGroupCommit?.({
                        operation: 'rotate',
                        entries: Object.entries(gizmoGroupStartSnapshot.beforeByModelId).map(([modelId, before]) => {
                          const after = finalByModelId[modelId] ?? before;
                          return {
                            modelId,
                            before: {
                              position: before.position.clone(),
                              rotation: before.rotation.clone(),
                              scale: before.scale.clone(),
                            },
                            after: {
                              position: after.position.clone(),
                              rotation: after.rotation.clone(),
                              scale: after.scale.clone(),
                            },
                          };
                        }),
                      });
                    } else if (live && startSnapshot && startSnapshot.modelId === activeModelId) {
                      onGizmoTransformCommit?.({
                        modelId: activeModelId,
                        operation: startSnapshot.operation,
                        before: {
                          position: startSnapshot.before.position.clone(),
                          rotation: startSnapshot.before.rotation.clone(),
                          scale: startSnapshot.before.scale.clone(),
                        },
                        after: {
                          position: live.position.clone(),
                          rotation: live.rotation.clone(),
                          scale: live.scale.clone(),
                        },
                      });
                    }
                    gizmoTransformStartSnapshotRef.current = null;
                    setActiveGizmoDragDescriptor(null);
                    onTransformEnd?.('rotate', live ?? undefined, { skipStoreCommit: isGroupRotate });
                    queueLiveDragTransform(null);
                    setGizmoGroupStartSnapshot(null);
                    clearDragCornerCageBaseData();
                    if (!onTransformEnd) {
                      scheduleSupportDragGroupReset();
                    }
                  }}
                  onScaleStart={(axis, isUniform) => {
                    stopActiveModelDropAnimation();
                    captureGizmoDragBeforeMatrix();
                    const startAxis = isUniform ? 'uniform' : axis;
                    const shouldProceed = onTransformStart?.('scale', { axis: startAxis, isUniform });
                    if (shouldProceed === false) return false;
                    setActiveGizmoDragDescriptor({ operation: 'scale', axis: startAxis, isUniform });
                    if (activeModelId && activeModel) {
                      const sourceTransform = transform ?? activeModel.transform;
                      initialScaleRef.current.copy(sourceTransform.scale);
                      const idsForCage = isMultiGizmoSelection
                        ? selectedTransformableModelIds
                        : [activeModelId];
                      scheduleDragCornerCagePrime(idsForCage, sourceTransform);
                      queueLiveDragTransform({
                        position: sourceTransform.position.clone(),
                        rotation: sourceTransform.rotation.clone(),
                        scale: sourceTransform.scale.clone(),
                      });
                      gizmoTransformStartSnapshotRef.current = {
                        modelId: activeModelId,
                        operation: 'scale',
                        before: {
                          position: sourceTransform.position.clone(),
                          rotation: sourceTransform.rotation.clone(),
                          scale: sourceTransform.scale.clone(),
                        },
                      };

                      if (isMultiGizmoSelection) {
                        const beforeByModelId: Record<string, ModelTransform> = {};
                        selectedTransformableModelIds.forEach((modelId) => {
                          const model = models.find((entry) => entry.id === modelId);
                          if (!model) return;
                          const beforeTransform = modelId === activeModelId ? sourceTransform : model.transform;
                          beforeByModelId[modelId] = {
                            position: beforeTransform.position.clone(),
                            rotation: beforeTransform.rotation.clone(),
                            scale: beforeTransform.scale.clone(),
                          };
                        });

                        const positions = Object.values(beforeByModelId).map((entry) => entry.position);
                        const pivot = positions.length > 0
                          ? positions.reduce((acc, pos) => acc.add(pos.clone()), new THREE.Vector3()).multiplyScalar(1 / positions.length)
                          : sourceTransform.position.clone();

                        setGizmoGroupStartSnapshot({
                          operation: 'scale',
                          activeModelId,
                          pivot,
                          beforeByModelId,
                        });
                      } else {
                        setGizmoGroupStartSnapshot(null);
                      }
                    }
                    return true;
                  }}
                  onScale={(axis, value) => {
                    if (activeGroupRef.current) {
                      const safeScalar = Number.isFinite(Number(value)) ? Number(value) : 1;
                      const nextScale = applyScaleFactor(initialScaleRef.current, axis, safeScalar);
                      activeGroupRef.current.scale.copy(nextScale);
                      const startSnapshot = gizmoTransformStartSnapshotRef.current;
                      const live = captureActiveGroupTransform();
                      if (live) {
                        let correctedLive = live;
                        if (isMultiGizmoSelection && gizmoGroupStartSnapshot?.operation === 'scale') {
                          const immediatePreviewByModelId = buildMultiSelectionTransformsFromActive(gizmoGroupStartSnapshot, live);
                          correctedLive = immediatePreviewByModelId[gizmoGroupStartSnapshot.activeModelId] ?? correctedLive;
                          applyImmediateMultiPreview(gizmoGroupStartSnapshot, immediatePreviewByModelId);
                          setMultiGizmoAnchorPosition(computeCenterFromTransforms(immediatePreviewByModelId));
                        } else if (activeModel && startSnapshot?.operation === 'scale') {
                          correctedLive = preserveModelBottom({ ...activeModel, transform: startSnapshot.before }, live);
                        }
                        activeGroupRef.current.position.copy(correctedLive.position);
                        activeGroupRef.current.quaternion.copy(quaternionFromGlobalEuler(correctedLive.rotation));
                        activeGroupRef.current.scale.copy(correctedLive.scale);
                        applySupportGroupDelta();

                        queueLiveDragTransform({
                          position: correctedLive.position.clone(),
                          rotation: correctedLive.rotation.clone(),
                          scale: correctedLive.scale.clone(),
                        });
                        // Same frame as the imperative move above, as the select
                        // drag does: a deferred update lands a frame later and the
                        // corners trail behind a fast drag.
                        updateDragCornerCagesNow();
                      }
                    }
                  }}
                  onScaleEnd={() => {
                    markGizmoDragEnded(true);
                    const capturedLive = captureActiveGroupTransform();
                    const startSnapshot = gizmoTransformStartSnapshotRef.current;
                    const finalByModelId = capturedLive && isMultiGizmoSelection && gizmoGroupStartSnapshot?.operation === 'scale'
                      ? buildMultiSelectionTransformsFromActive(gizmoGroupStartSnapshot, capturedLive)
                      : null;
                    const live = finalByModelId && gizmoGroupStartSnapshot
                      ? (finalByModelId[gizmoGroupStartSnapshot.activeModelId] ?? capturedLive)
                      : capturedLive && activeModel && startSnapshot?.operation === 'scale'
                        ? preserveModelBottom({ ...activeModel, transform: startSnapshot.before }, capturedLive)
                        : capturedLive;
                    if (live) {
                      if (activeGroupRef.current) {
                        activeGroupRef.current.position.copy(live.position);
                        activeGroupRef.current.quaternion.copy(quaternionFromGlobalEuler(live.rotation));
                        activeGroupRef.current.scale.copy(live.scale);
                        applySupportGroupDelta();
                      }
                      queueLiveDragTransform(live);
                      if (onTransformChange && !isMultiGizmoSelection) {
                        flushPendingTransformChange();
                        onTransformChange(live.position, live.rotation, live.scale);
                      }

                      if (startSnapshot && startSnapshot.modelId === activeModelId && !isMultiGizmoSelection) {
                        onGizmoTransformCommit?.({
                          modelId: activeModelId,
                          operation: startSnapshot.operation,
                          before: {
                            position: startSnapshot.before.position.clone(),
                            rotation: startSnapshot.before.rotation.clone(),
                            scale: startSnapshot.before.scale.clone(),
                          },
                          after: {
                            position: live.position.clone(),
                            rotation: live.rotation.clone(),
                            scale: live.scale.clone(),
                          },
                        });
                      }

                      if (finalByModelId && gizmoGroupStartSnapshot) {
                        applyImmediateMultiPreview(gizmoGroupStartSnapshot, finalByModelId);
                        setMultiGizmoAnchorPosition(computeCenterFromTransforms(finalByModelId));
                        const entries = Object.entries(gizmoGroupStartSnapshot.beforeByModelId).map(([modelId, before]) => {
                          const after = finalByModelId[modelId] ?? before;

                          return {
                            modelId,
                            before: {
                              position: before.position.clone(),
                              rotation: before.rotation.clone(),
                              scale: before.scale.clone(),
                            },
                            after: {
                              position: after.position.clone(),
                              rotation: after.rotation.clone(),
                              scale: after.scale.clone(),
                            },
                          };
                        });

                        onGizmoTransformGroupCommit?.({
                          operation: 'scale',
                          entries,
                        });
                      }
                    }
                    gizmoTransformStartSnapshotRef.current = null;
                    setActiveGizmoDragDescriptor(null);
                    onTransformEnd?.('scale', live ?? undefined, { skipStoreCommit: isMultiGizmoSelection });
                    queueLiveDragTransform(null);
                    setGizmoGroupStartSnapshot(null);
                    clearDragCornerCageBaseData();
                    if (!onTransformEnd) {
                      scheduleSupportDragGroupReset();
                    }
                  }}
                />
              )}

              {/* Cut-tool tenon aim/roll gizmo — rendered INSIDE the picking provider
                  (like the main gizmo) so its handles are grabbable through the mesh
                  via the GPU picking system. Supplied by the host (page.tsx). */}
              {organicCutKeyGizmo}

              {visibleSelectedMarker && !stressOverlayActive && (
                <IslandOverlay
                  markers={[visibleSelectedMarker]}
                  brushRadiusMm={overlayBrushRadius ?? 2}
                  color={overlayColor ?? '#FF0000'}
                  opacity={overlayOpacity ?? 0.5}
                  transform={transform}
                  selectedIslandId={overlaySelectedIslandId}
                />
              )}

              {/* Island contact footprints. The instance positions are world-space
                  (the frame the detectors emit), so this must stay OUTSIDE the
                  model group — mounting it inside would apply the model
                  transform twice. */}
              {visibleIslandInstances && visibleIslandInstances.count > 0 && (mode === 'support' || mode === 'analysis') && !stressOverlayActive && (
                <IslandInstancesOverlay
                  instances={visibleIslandInstances}
                  selectedIslandId={overlaySelectedIslandId}
                  opacity={overlayOpacity ?? 0.9}
                />
              )}

              <IslandVoxelVisualization
                scanResults={scanResults ?? null}
                layerHeightMm={layerHeightMm ?? 0.05}
                enabled={!interiorView && (voxelEnabled ?? false) && !stressOverlayActive}
                opacity={voxelOpacity}
                colorScheme={voxelColorScheme}
                selectedIslandId={voxelSelectedIslandId}
                showMerged={voxelShowMerged}
                showTerritory={voxelShowTerritory}
                transform={transform}
                zOffset={scanBBox?.min.z ?? 0}
              />

              {scanResults && (
                <IslandIdLabels
                  islands={scanResults.islands}
                  scanResults={scanResults}
                  layerHeightMm={layerHeightMm ?? 0.05}
                  enabled={!interiorView && (showIslandIdLabels ?? false) && !stressOverlayActive}
                  bboxMinZ={scanBBox?.min.z ?? 0}
                />
              )}

              {/* Render Branch Hover Preview Dot - shows when Alt is held before first click */}
              {/* Uses tip contact diameter to match actual tip size */}
              {branchHoverDotVisible && branchHoverPosition && (
                <mesh position={[branchHoverPosition.x, branchHoverPosition.y, branchHoverPosition.z]} raycast={() => null}>
                  <sphereGeometry args={[DEFAULT_TIP_CONTACT_DIAMETER_MM / 2 * 0.5, 12, 12]} />
                  <meshStandardMaterial
                    color="#00ff00"
                    transparent
                    opacity={0.5}
                    emissive="#00ff00"
                    emissiveIntensity={0.3}
                  />
                </mesh>
              )}

              {/* Render Branch Tip Marker - only show when NO preview is visible */}
              {/* Once preview shows, the contact cone at the tip replaces this marker */}
              {isPlacementActiveForType(placementActive, BRANCH_FAMILY_PLACEMENT_OWNER) && branchTipPosition && !isPlacementPreviewForType(placementPreviews, BRANCH_FAMILY_PLACEMENT_OWNER) && !suppressSupportPlacementPreviewRendering && (
                <mesh position={[branchTipPosition.x, branchTipPosition.y, branchTipPosition.z]} raycast={() => null}>
                  <sphereGeometry args={[DEFAULT_TIP_CONTACT_DIAMETER_MM / 2 * 0.5, 12, 12]} />
                  <meshStandardMaterial color="#00ff00" transparent opacity={0.7} />
                </mesh>
              )}

              {/* Render Leaf Hover Preview Dot - shows when Alt+Shift is held before first click */}
              {/* Uses tip contact diameter to match actual tip size */}
              {leafHoverPosition && !leafTipPosition && !isPlacementPreviewForType(placementPreviews, LEAF_PLACEMENT_OWNER) && !suppressSupportPlacementPreviewRendering && (
                <mesh position={[leafHoverPosition.x, leafHoverPosition.y, leafHoverPosition.z]} raycast={() => null}>
                  <sphereGeometry args={[DEFAULT_TIP_CONTACT_DIAMETER_MM / 2 * 0.5, 12, 12]} />
                  <meshStandardMaterial
                    color="#00ff00"
                    transparent
                    opacity={0.5}
                    emissive="#00ff00"
                    emissiveIntensity={0.3}
                  />
                </mesh>
              )}

              {/* Render Leaf Tip Marker - only show when NO preview is visible */}
              {/* Once preview shows, the contact cone at the tip replaces this marker */}
              {isPlacementActiveForType(placementActive, LEAF_PLACEMENT_OWNER) && leafTipPosition && !isPlacementPreviewForType(placementPreviews, LEAF_PLACEMENT_OWNER) && !suppressSupportPlacementPreviewRendering && (
                <mesh position={[leafTipPosition.x, leafTipPosition.y, leafTipPosition.z]} raycast={() => null}>
                  <sphereGeometry args={[DEFAULT_TIP_CONTACT_DIAMETER_MM / 2 * 0.5, 12, 12]} />
                  <meshStandardMaterial color="#00ff00" transparent opacity={0.7} />
                </mesh>
              )}

              {/* Render V2 Joint Placement Preview */}
              {jointPlacementPreview && (
                <JointPlacementPreview position={jointPlacementPreview.pos} diameter={jointPlacementPreview.diameter} />
              )}

              {/* Each type's placement controller: snapping, hover preview, click placement. */}
              {mode === 'support' && PLACEMENT_CONTROLLER_TYPES.map((typeId) => {
                const Controller = PLACEMENT_CONTROLLERS[typeId]!;
                return <Controller key={typeId} activeModelId={activeModelId} />;
              })}

              {renderSceneOverlays?.({
                raycastActiveModelFromRay,
                // The post-gesture guard is part of the gesture for this purpose:
                // the commit that recomputes the overlays runs inside it, so
                // standing down only while the pointer is down would flash them
                // back at their pre-commit positions.
                isDragging: isGizmoDragging || isPostGizmoInteractionGuardActive,
              })}

          </React.Suspense>
        </PickingProviderWrapper>
        {/* Selection spotlight - illuminates only the selected model via layers */}
        <SelectionSpotlight
          meshRef={activeActualMeshRef as React.RefObject<THREE.Mesh>}
          enabled={!thumbnailCaptureActive && effectiveModelSelected && selectionHighlightMode === 'spotlight'}
          color="#ffeacc"
          intensity={7.6}
          angle={Math.PI / 3}
          penumbra={0.3}
          elevation={60}
          radius={60}
        />
        <PivotOrbitControls
          ref={orbitControlsRef}
          makeDefault
          enableDamping={cameraFeelPreset !== 'raw'}
          dampingFactor={cameraFeelPreset === 'raw' ? 0 : cameraFeelPreset === 'precise' ? 0.15 : cameraFeelPreset === 'fast' ? 0.085 : 0.12}
          rotateSpeed={cameraFeelPreset === 'raw' ? 1.0 : cameraFeelPreset === 'precise' ? 0.72 : cameraFeelPreset === 'fast' ? 1.03 : 0.85}
          panSpeed={cameraFeelPreset === 'raw' ? 1.0 : cameraFeelPreset === 'precise' ? 0.82 : cameraFeelPreset === 'fast' ? 1.2 : 1.0}
          zoomSpeed={(cameraFeelPreset === 'raw' ? 1.6 : cameraFeelPreset === 'precise' ? 1.25 : cameraFeelPreset === 'fast' ? 1.75 : 1.45) * (cameraTrackpadZoomAcceleration / DEFAULT_CAMERA_TRACKPAD_SETTINGS.zoomAcceleration)}
          screenSpacePanning
          zoomToCursor
          enablePan
          // Orthographic wheel is a real dolly handled in onTrackpadWheel; letting
          // OrbitControls also zoom would fight the derived frustum.
          enableZoom={cameraProjectionMode === 'perspective'}
          enabled={cameraInteractionEnabled}
          onStart={handleOrbitStart}
          onChange={handleOrbitChange}
          onEnd={handleOrbitEnd}
          target={orbitTarget}
          mouseButtons={{ LEFT: undefined as unknown as THREE.MOUSE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE }}
        />
        {!thumbnailCaptureActive && cameraInteractionCycleEnabled && (
          <ZUpGizmoHelper
            alignment="bottom-right"
            margin={mode === 'printing' ? [82, 82] : [nonPrintingViewCubeRightMargin, 82]}
            accentColor={gizmoColors.accent}
            chipColor={gizmoColors.chip}
            chipBorderColor={gizmoColors.chipBorder}
            onHome={resetCameraHome}
          >
            <ZUpGizmoViewcube
              font="600 24px Inter, system-ui, sans-serif"
              faces={gizmoFaceLabels}
              color={gizmoColors.face}
              textColor={gizmoColors.text}
              strokeColor={gizmoColors.accent}
              hoverColor={gizmoColors.accent}
              opacity={0.75}
            />
          </ZUpGizmoHelper>
        )}
        <OrbitPivotIndicator visible={!thumbnailCaptureActive && isOrbitInteracting && isOrbitRotating} />
        {cameraInteractionCycleEnabled && (
          <NativeSpaceMouseController
            pivotPoint={selectedSpaceMousePivotPoint}
            fallbackPivot={buildVolumeCenterTarget}
            sceneRadius={orthoSceneRadiusMm}
            fovDeg={perspectiveFov}
            onNavigationActiveChange={setSpaceMouseNavigationActive}
            onNavigationFrame={handleSpaceMouseNavigationFrame}
          />
        )}
        {cameraInteractionCycleEnabled && !nativeSpaceMouseActive && (
          <SpaceMouseController
            pivotPoint={selectedSpaceMousePivotPoint}
            pivotCandidates={spaceMousePivotCandidates}
            fallbackPivot={buildVolumeCenterTarget}
            sceneRadius={orthoSceneRadiusMm}
            fovDeg={perspectiveFov}
            onNavigationActiveChange={setSpaceMouseNavigationActive}
            onNavigationFrame={handleSpaceMouseNavigationFrame}
          />
        )}
        {cameraInteractionCycleEnabled && (
          <CameraFocusHotkeyController
            hoverPointRef={lastHoveredModelPointRef}
            setOrbitTargetFromPoint={setOrbitTargetFromPoint}
            models={models}
            isModelFocusable={isModelFocusable}
            activeModelId={activeModelId}
            selectedModelIds={selectedModelIds ?? []}
            hoveredModelId={hoveredModelId}
            orbitTarget={orbitTarget}
            cameraRef={cameraRef}
            orbitControlsRef={orbitControlsRef as React.MutableRefObject<{ target: THREE.Vector3; update: () => void } | null>}
            perspectiveFov={perspectiveFov}
            plateFocus={plateFocus}
            hotkeyEnabled={mode !== 'support'}
            focusRequestRunId={focusActiveModelRunId}
            onTransitionActiveChange={setCameraFocusTransitionActive}
          />
        )}
        <CameraIntroController
          bounds={introControllerBounds}
          runId={introControllerRunId}
          onComplete={setCameraIntroCompletedRunId}
          mode={mode}
          plateWidthMm={activeBuildVolumeSettings.widthMm}
          plateDepthMm={activeBuildVolumeSettings.depthMm}
          perspectiveFov={perspectiveFov}
        />
        <CameraHomeResetController
          runId={cameraHomeResetRunId}
          homePosition={defaultCamera.position}
          homeTarget={[buildVolumeCenterTarget.x, buildVolumeCenterTarget.y, buildVolumeCenterTarget.z]}
          onComplete={setCameraHomeResetCompletedRunId}
        />
        <CameraModeEntryFramingController
          runId={modeEntryFramingRunId}
          restoreRunId={modeExitRestoreRunId}
          target={buildVolumeCenterTarget}
          plateWidthMm={activeBuildVolumeSettings.widthMm}
          plateDepthMm={activeBuildVolumeSettings.depthMm}
          perspectiveFov={perspectiveFov}
        />
        <HorizonLock enabled={cameraInteractionCycleEnabled} />
        <TrackpadGesturePoseApplier
          poseRef={trackpadPoseRef}
          lastEventAtRef={trackpadPoseLastEventAtRef}
          tauMs={cameraPoseTauMs}
        />
        <WheelZoomPoseApplier
          poseRef={wheelZoomPoseRef}
          lastEventAtRef={wheelZoomPoseLastEventAtRef}
          tauMs={cameraPoseTauMs}
          fovDeg={perspectiveFov}
          sceneRadius={orthoSceneRadiusMm}
        />
        <CameraPoseRecorder />
        <CursorOrbitPivot
          active={cameraOrbitPivot === 'cursor'}
          containerRef={containerRef}
          cameraRef={cameraRef}
          controlsRef={orbitControlsRef}
          orbitTarget={orbitTarget}
          setOrbitTargetFromPoint={setOrbitTargetFromPoint}
          resolvePivot={resolveOrbitPivotAt}
          enabled={cameraInteractionEnabled}
        />
        <CameraControlsRecovery interactionEnabled={cameraInteractionEnabled} />
        <CameraFocusController selectedIslandId={overlaySelectedIslandId ?? null} islandMarkers={islandMarkers ?? []} onClearSelection={onClearSelection} />
        {mode === 'support' && supportPathfindingDebugState.enabled && (
          <SupportPathfindingDebugOverlay snapshot={supportPathfindingDebugState.snapshot} />
        )}
        {mode === 'support' && (
          <SupportStressOverlay activeModelId={activeModelId ?? null} />
        )}
        {mode === 'support' && (
          <CenterOfMassOverlay activeModelId={activeModelId ?? null} meshRefs={actualMeshRefs} />
        )}
        {children}
        </React.Profiler>
      </Canvas>

      {mode === 'support' && supportPathfindingDebugState.enabled && (
        <SupportPathfindingDebugHud
          snapshot={supportPathfindingDebugState.snapshot}
          showTuningSuggestions={showSupportPathfindingTuningSuggestions}
          tuningApplied={supportPathfindingDebugState.tuningEnabled}
        />
      )}

      <SceneMoodOverlay />

      {frozenViewportDataUrl && freezeViewportActive && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 55,
            pointerEvents: 'none',
            background: 'var(--surface-0)',
          }}
          aria-hidden="true"
        >
          <img
            src={frozenViewportDataUrl}
            alt=""
            draggable={false}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: 'block',
              userSelect: 'none',
            }}
          />
        </div>
      )}

      {smoothingLoading.active && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <div className="rounded border border-neutral-700 bg-neutral-900/70 px-3 py-2 text-sm text-neutral-100">
            Loading brush…
          </div>
        </div>
      )}

      {smoothingProcessing.active && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <div className="rounded border border-neutral-700 bg-neutral-900/70 px-3 py-2 text-sm text-neutral-100">
            Smoothing… {Math.round((smoothingProcessing.progress ?? 0) * 100)}%
          </div>
        </div>
      )}

      {supportHelpEnabled && (
        <SupportLimitationFeedback
          error={placementLimitation.error}
          warning={placementLimitation.warning ?? interactionWarning ?? null}
        />
      )}

      {/* GPU Picking Debug Overlay - shows what's under cursor */}
      {gpuPickingTest && <PickingDebugOverlay position="top-right" />}


      {showCrossSectionCapDebugPanel && (
        <div
          className="absolute right-3 top-3 z-[70] w-[360px] rounded-lg border p-3 shadow-xl"
          style={{
            pointerEvents: 'auto',
            borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 45%)',
            background: 'color-mix(in srgb, var(--surface-0), black 6%)',
            color: 'var(--text-strong)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold">Cross-Section Cap Debug (temporary)</div>
            <button
              type="button"
              className="rounded border px-2 py-1 text-[10px]"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
              onClick={() => setShowCrossSectionCapDebugPanel(false)}
            >
              Close
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 rounded border p-2" style={{ borderColor: 'var(--border-subtle)' }}>
            <label className="flex items-center gap-2 text-[11px]">
              <input
                type="checkbox"
                checked={crossSectionCapDebugState.enabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setCrossSectionCapDebugState((prev) => ({ ...prev, enabled }));
                }}
              />
              Enable overrides
            </label>
            <button
              type="button"
              className="rounded border px-2 py-1 text-[10px]"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
              onClick={() => setCrossSectionCapDebugState(DEFAULT_CROSS_SECTION_CAP_DEBUG_STATE)}
            >
              Reset defaults
            </button>
          </div>

          {(['top', 'bottom'] as const).map((which) => {
            const settings = crossSectionCapDebugState[which];
            const setSettings = (partial: Partial<CrossSectionCapDebugOverrides>) => {
              setCrossSectionCapDebugState((prev) => ({
                ...prev,
                [which]: { ...prev[which], ...partial },
              }));
            };

            return (
              <div key={which} className="mt-2 rounded border p-2" style={{ borderColor: 'var(--border-subtle)' }}>
                <div className="mb-1 text-[11px] font-semibold uppercase" style={{ color: 'var(--text-muted)' }}>
                  {which} cap
                </div>

                <div className="grid grid-cols-2 gap-2 text-[11px]">
                  <label className="flex flex-col gap-1">
                    <span>Side</span>
                    <select
                      value={settings.side ?? 'front'}
                      onChange={(e) => setSettings({ side: e.target.value as 'front' | 'back' | 'double' })}
                      className="rounded border px-1.5 py-1"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                    >
                      <option value="front">front</option>
                      <option value="back">back</option>
                      <option value="double">double</option>
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span>Depth test</span>
                    <select
                      value={settings.depthTest ? 'on' : 'off'}
                      onChange={(e) => setSettings({ depthTest: e.target.value === 'on' })}
                      className="rounded border px-1.5 py-1"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                    >
                      <option value="on">on</option>
                      <option value="off">off</option>
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span>Clip mode</span>
                    <select
                      value={settings.clipMode ?? (which === 'bottom' ? 'lower' : 'upper')}
                      onChange={(e) => setSettings({ clipMode: e.target.value as 'upper' | 'lower' })}
                      disabled={which === 'bottom'}
                      className="rounded border px-1.5 py-1"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                    >
                      <option value="upper">upper (z ≤ y)</option>
                      <option value="lower">lower (z ≥ y)</option>
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span>Stencil mode</span>
                    <select
                      value={settings.stencilMode ?? 'standard'}
                      onChange={(e) => setSettings({ stencilMode: e.target.value as 'standard' | 'mirrored' })}
                      disabled={which === 'bottom'}
                      className="rounded border px-1.5 py-1"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                    >
                      <option value="standard">standard</option>
                      <option value="mirrored">mirrored</option>
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span>Offset (mm)</span>
                    <input
                      type="number"
                      step="0.0001"
                      value={settings.offsetMm ?? (which === 'bottom' ? -0.0001 : 0.0001)}
                      onChange={(e) => setSettings({ offsetMm: Number(e.target.value) })}
                      className="rounded border px-1.5 py-1"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span>Rotation X (deg)</span>
                    <input
                      type="number"
                      step="1"
                      value={settings.rotationXDeg ?? 0}
                      onChange={(e) => setSettings({ rotationXDeg: Number(e.target.value) })}
                      disabled={which === 'bottom'}
                      className="rounded border px-1.5 py-1"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                    />
                  </label>
                </div>

                {which === 'bottom' && (
                  <div className="mt-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    Bottom cap uses CPU slice loops right now (side/offset/depth-test apply; clip/stencil/rotation ignored).
                  </div>
                )}
              </div>
            );
          })}

          <div className="mt-2 text-[10px]" style={{ color: 'var(--text-muted)' }}>
            Toggle panel: Ctrl+Shift+K · Settings persist locally.
          </div>
        </div>
      )}

      {marqueeSelection && (
        <div
          style={{
            position: 'absolute',
            left: Math.min(marqueeSelection.start.x, marqueeSelection.current.x),
            top: Math.min(marqueeSelection.start.y, marqueeSelection.current.y),
            width: Math.abs(marqueeSelection.current.x - marqueeSelection.start.x),
            height: Math.abs(marqueeSelection.current.y - marqueeSelection.start.y),
            // Green for a window drag, magenta for a crossing one. The dashed
            // border is the same in both: the app draws one kind of marquee.
            border: `1px dashed color-mix(in srgb, ${marqueeHue}, white 18%)`,
            background: `color-mix(in srgb, ${marqueeHue}, transparent 82%)`,
            boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${marqueeHue}, transparent 62%)`,
            borderRadius: 6,
            pointerEvents: 'none',
            zIndex: 45,
          }}
        />
      )}

      {marqueeSelection && (
        <div className="pointer-events-none absolute bottom-6 left-1/2 z-50 -translate-x-1/2">
          <Toast
            tone="neutral"
            style={{
              borderColor: `color-mix(in srgb, ${marqueeHue}, var(--border-subtle) 40%)`,
              color: `color-mix(in srgb, ${marqueeHue}, var(--text-strong) 40%)`,
            }}
          >
            {marqueeModeLabel}
          </Toast>
        </div>
      )}

      {prepareLassoPath && prepareLassoPath.length > 1 && (
        <svg
          className="pointer-events-none absolute inset-0 z-45"
          viewBox={`0 0 ${containerRef.current?.clientWidth ?? 1} ${containerRef.current?.clientHeight ?? 1}`}
          preserveAspectRatio="none"
        >
          <path
            d={`M ${prepareLassoPath.map((point) => `${point.x} ${point.y}`).join(' L ')} Z`}
            fill="color-mix(in srgb, var(--accent), transparent 86%)"
            stroke="color-mix(in srgb, var(--accent), white 10%)"
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </svg>
      )}

      {activeBuildVolumeSettings?.enabled && activeBuildVolumeSettings.showViolationWarning && outOfBoundsModels.length > 0 && (
        <div
          className={`absolute ${mode === 'support' && models.length > 0 ? 'bottom-14' : 'bottom-5'} left-1/2 z-40 -translate-x-1/2 animate-pulse rounded-full border px-5 py-2 text-sm font-semibold shadow-lg flex items-center gap-2`}
          style={{
            pointerEvents: 'none',
            borderColor: 'color-mix(in srgb, #ff5b6f, var(--border-subtle) 42%)',
            background: 'color-mix(in srgb, #ff5b6f, var(--surface-0) 90%)',
            color: 'var(--text-strong)',
          }}
          title={outOfBoundsModels.map((m) => m.name).join(', ')}
        >
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />
          <span>{formatOutOfBoundsLabel(_, outOfBoundsModels.length)}</span>
        </div>
      )}
    </div>
  );
}
