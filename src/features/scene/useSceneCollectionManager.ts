import { useState, useCallback, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import * as THREE from 'three';
import { loadResidentMesh, loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import { geometryFromResident, residentMeshId } from '@/utils/residentMesh';
import {
  acknowledgeEditInPlace,
  hasDisplayGeometryInFlight,
  isDisplayGeometryPending,
  requestDisplayGeometry,
  settleDisplayGeometry,
  settledDisplayGeometry,
  subscribeDisplayGeometry,
  wasEditedInPlace,
} from './displayMesh';
import { SOLID_REMESH_DEFAULT_OPTIONS, TET_SURFACE_DEFAULT_OPTIONS, solidRemeshFromGeometry, tetSurfaceFromGeometry, type SolidRemeshProgressSink, type SolidRemeshOptions, type TetSurfaceProgressSink, type TetWrapOptions } from '@/utils/meshShrinkwrap';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { loadMeshGeometry, load3mfGeometryMergedWithSplitData, processGeometry, processResidentMesh, residentPrepSource, skipsNativePassForModelOnly, wantsLoaderClassification, type GeometryWithBounds, type ProcessGeometryOptions } from '@/hooks/useStlGeometry';
import type { MeshHealthReport, MeshAnalysisJson, MeshRepairProgressSink } from '@/utils/meshRepair';
import { computeFlatteningPlanes } from '@/features/placeOnFace/logic/computeFlatteningPlanes';
import {
  DYNAMIC_PLATE_ORDERING,
  VOXL_PLATE_ORDERING_EXTENSION,
  VOXL_PLATE_ORIGIN_EXTENSION,
  readPlateOrdering,
  readPlateOriginMode,
  type PlateOrdering,
} from '@/features/scene/plates/plateCascade';
import {
  computePlateFrames,
  modelsOnPlate,
  originModeShift,
  plateCanBeRemoved,
  plateCenterFor,
  plateFrameFor,
  plateLocalRect,
  relaidPlateShifts,
  resolveModelPlateId as plateIdForModel,
  withPlateMembership,
  type PlateFootprint,
  type PlateFrame,
} from '@/features/scene/plates/plateLayout';
import { decodeVoxlBodyChunk, detectObsoleteVoxlVersion, isVoxlBinaryV2, meshChunkStore, parseVoxlBinaryV2, readScenePlates, readSidecarFileBytes, resolveOriginalRefSidecar, VoxlObsoleteVersionError, type ParsedVoxlResult, type VoxlDocumentV1, type VoxlFileRange, type VoxlMeshRef } from '@/features/scene/voxl';
import { loadVoxlBodies, loadVoxlMesh, openVoxlNative, readVoxlFileRange, voxlDocumentFromNative } from '@/features/scene/voxl/voxlSource';
import { clearPaintToBase } from '@/components/analysis/MeshPainter';
import { applySupportEntityChanges, getSnapshot, loadFromImportFormat, mergeFromImportFormat, reassignAllSupportModelIds, removeSupportEntitiesForModels, resetStore, transformAllSupportsForSingleModel, transformSupportsForModel } from '@/supports/state';
import { registerDeleteHandler } from '@/features/delete/deleteRegistry';
import { clearHistory, discardHistoryEntries, peekHistoryStacks, peekUndo, suppressHistoryPushes } from '@/history/historyStore';
import { createTypedHistory } from '@/history/typedHistory';
import type { HistoryAction, HistoryDirection } from '@/history/types';
import type { ModelTransform } from '@/hooks/useModelTransform';
import { forgetCenteredPositions } from '@/utils/modelBounds';
import { releasePrepareMergedSupportsFor } from '@/supports/prepare/mergedSupportCache';
import { releaseGeometryStorage as releaseGeometryStorageBase, releasePositionAndIndex } from '@/utils/releaseGeometry';
import { ensureResidentMesh, pinResidentMeshes, refreshResidentRecord, unpinResidentMeshes } from '@/utils/residentMesh';
import { dropNativeMeshes, readNativeMesh } from '@/utils/nativeMeshStore';
import { isTauriRuntime } from '@/utils/tauriRuntime';
import { invalidateMeshTopology } from '@/features/mesh-smoothing/topologyCache';
import { bakeWithFlips } from '@/features/mirror/logic/bakeWithFlips';
import { mirrorGeometryResident } from '@/features/mirror/logic/mirrorGeometryResident';
import { applyModelDelta, cloneTransform, deltaGeometries, diffSceneStates, emptySceneDelta, estimateSceneDeltaBytes, isEmptySceneDelta, modelGeometries, type SceneDelta, type SceneMirrorOp, type SceneSettingChange, type SceneState } from './sceneHistoryDelta';
import type { DragonfruitImportFormat, SupportMode, SupportState } from '@/supports/types';
import { getBuiltinComplexPluginDefinitions } from '@/features/plugins/builtinComplexPlugins';
import { getBuiltinComplexPluginFileTypeHandlers } from '@/features/plugins/builtinComplexPluginFileTypeHandlers';
import type { PluginFileTypeDefinition } from '@/features/plugins/complexPluginContracts';
import type { PluginFileTypeHandler } from '@/features/plugins/pluginFileTypeBridge';
import { importWithNativePlugin, nativeScenePayloads, readResidentSnapshot, type NativeSceneMesh } from '@/features/plugins/nativePluginImport';
import {
  createSideloadedFileTypeHandler,
  getSideloadedFileTypesSnapshot,
  refreshSideloadedContributions,
  subscribeSideloadedFileTypes,
} from '@/features/plugins/sideloadedFileTypes';
import { accelerateGeometry, disposeGeometryBVH } from '@/utils/bvh';
import { computeImportBatchConcurrency, runWithConcurrency } from '@/utils/runWithConcurrency';
import { logToNativeFile } from '@/utils/nativeLog';
import { BAKED_OCCLUSION_ATTRIBUTE, DEFAULT_BAKED_OCCLUSION_INTENSITY, bakeAndAttachOcclusionForGeometry, bakeOcclusionForGeometry, bumpBakedOcclusionVersion, canBakeOcclusion, canBakeOcclusionAsync, isOcclusionUnavailable, occlusionAttribute, setBakedOcclusionIntensity } from '@/features/scene/bakedOcclusion';
import { geometryFromIndexedMesh, indexedMeshFromGeometry, weldExactPositions } from '@/utils/indexedGeometry';
import { computeProjectedFootprintSize } from '@/utils/modelFootprint';
import { shelfPack, type ShelfItem } from '@/features/scene/arrange/shelfPack';
import { eulerFromGlobalEuler, quaternionFromGlobalEuler } from '@/utils/rotation';
import { v4 as uuidv4 } from 'uuid';
import {
  importDetailAutoRepairingFile,
  importDetailAutoRepairingMesh,
  importDetailClassifyingFile,
  importDetailClassifyingMesh,
  importDetailFinalizing,
  importDetailFinalizingModel,
  importDetailIndexedFile,
  importDetailInspectingFile,
  importDetailInspectingMesh,
  importDetailLoadingFile,
  importDetailPreparing,
  importDetailPreparingGeometry,
  importDetailProcessedCount,
  importDetailRecombiningGeometry,
  importDetailSeparatingGeometry,
  importDetailVoxlModel,
  importLabelAutoRepairing,
  importLabelClassifying,
  importLabelFileType,
  importLabelInspecting,
  importLabelLoadingMesh,
  importLabelMergingSupports,
  importLabelScanningSupports,
  importLabelScenes,
  importLabelSplittingSupports,
  importLabelVoxlScene,
  alertSceneImportFailed,
  reportAutoRepaired,
  reportImportedScene,
  reportMergeSupportsFailed,
  reportMeshImportFailed,
  reportNoSceneImportHandler,
  reportRestoredModel,
  reportScanFailed,
  reportScanned,
  reportSceneFilesAllFailed,
  reportSceneFilesImported,
  reportSceneFilesPartlyImported,
  reportSceneImportFailed,
  reportSplitSupportsFailed,
  reportSupportJsonFailed,
  reportSupportJsonImported,
  reportSupportJsonUnsupported,
  reportUnsupportedSceneFile,
  reportVoxlImportFailed,
  reportVoxlNoMeshes,
  reportVoxlUnsupportedVersion,
} from '@/features/scene/sceneImportMessages';
import { duplicatedModelName, pastedModelName } from '@/features/scene/modelCopyNames';
import { dissolveLoneLinkGroups } from '@/features/scene/linkGroups';
import {
  repairCancelledMessage,
  repairedModelsMessage,
  remeshedMessage,
  remeshFailedMessage,
  repairFailedForModelMessage,
  repairFailedMessage,
  repairStoppedMessage,
  tetSurfacedMessage,
  shrinkWrappedMessage,
  shrinkWrapFailedMessage,
} from '@/features/scene/meshRepairMessages';
import {
  CHANGE_BUILD_VOLUME_LABEL,
  CHANGE_PLATE_ORDERING_LABEL,
  importModelLabel,
  importModelsLabel,
  SCAN_FOR_SUPPORTS_LABEL,
  UNDO_REPAIRS_LABEL,
  addPlateLabel,
  colorModelLabel,
  DELETE_MODELS_AND_PLATES_LABEL,
  deleteModelLabel,
  deleteModelsLabel,
  deletePlateLabel,
  renamePlateLabel,
  deleteSupportsForModelLabel,
  deleteSupportsForModelsLabel,
  duplicateModelLabel,
  duplicateModelsLabel,
  hideModelLabel,
  linkModelsLabel,
  MARK_AS_MODEL_LABEL,
  ASSIGN_MATERIAL_LABEL,
  MARK_AS_SUPPORT_LABEL,
  mergeSupportsLabel,
  pasteModelLabel,
  pasteModelsLabel,
  renameLabel,
  repairModelLabel,
  repairModelsLabel,
  SCENE_CHANGE_LABEL,
  showModelLabel,
  shrinkWrapModelLabel,
  splitModelLabel,
  splitSupportsLabel,
  SWITCH_PRINTER_LABEL,
  switchPrinterLabel,
  tetSurfaceModelLabel,
  solidRemeshModelLabel,
  transformModelLabel,
  transformModelsLabel,
  unlinkModelsLabel,
} from '@/features/scene/sceneHistoryLabels';
import { registerMeshForAutoBrace, unregisterMeshForAutoBrace } from '@/supports/autoBracing/meshGeometryStore';
import { MODEL_EDGE_OVERLAY_ENABLED, buildModelEdgeGeometry, displayGeometryOf } from '@/hooks/useStlGeometry';
import { MESH_SHADER_TYPES, type MatcapVariant, type MeshShaderType } from '@/features/shaders/mesh';
import {
  getSavedWorkspaceCameraSettings,
  getWorkspaceCameraSettingsServerSnapshot,
  getWorkspaceCameraSettingsSnapshot,
  subscribeToWorkspaceCameraSettings,
} from '@/components/settings/workspaceCameraPreferences';
import {
  DEFAULT_VIEW3D_SETTINGS,
  getSavedView3DSettings,
  normalizeView3DSettings,
  saveView3DSettings,
  type View3DSettings,
} from '@/components/settings/view3dPreferences';
import { followedPlateIdForMove, rectStandsOnAnyBed } from '@/features/scene/plates/plateInteractivity';
import {
  getMultiPlateSettingsServerSnapshot,
  getMultiPlateSettingsSnapshot,
  plateOrderingFor,
  saveMultiPlateSettings,
  subscribeToMultiPlateSettings,
} from '@/components/settings/multiPlatePreferences';
import {
  getActivePrinterProfile,
  getMaterialProfilesForPrinter,
  getProfileStoreSnapshot,
  getProfileStoreServerSnapshot,
  addPrinterProfileFromPresetIfAvailable,
  importPrinterBundle,
  importSceneMaterials,
  setActivePrinterProfile,
  updatePrinterProfile,
  subscribeToProfileStore,
} from '@/features/profiles/profileStore';
import {
  buildVolumeIsSmaller,
  findPrinterProfileForBundle,
  toVoxlPrinterBundle,
} from '@/features/profiles/voxlPrinterBundle';
import type { VoxlPrinterBundle } from '@/features/scene/voxl/types';
import type { IndexedMeshArrays } from '@/utils/dfim';
import { geometryFromSnapshot, snapshotGeometryPositions } from '@/utils/geometrySnapshot';
import type { ModelMeshModifiers, ModelMeshModifiersHistoryOptions } from '@/features/mesh-modifiers/types';
import { countTriangles } from '@/utils/geometry';
import {
  deleteStoredMeshModifiers,
  getStoredMeshModifiers,
  storeModelMeshModifiers,
} from '@/features/mesh-modifiers/meshModifierStore';
import { clearPreparedGeometryCacheForModel } from '@/features/mesh-modifiers/prepareModelGeometry';
import { splitClassifiedSupportGeometry } from '@/features/scene/splitClassifiedSupports';
import { mergeSupportGeometry } from '@/features/scene/mergeSupportGeometry';
import {
  applyModelGrouping,
  applyModelGroupUngrouping,
  applyModelUngrouping,
} from '@/features/scene/modelGroupingHistory';
import { performModelCut, selectModelsForClipboard } from '@/features/scene/modelCut';

type PersistedMeshAppearance = {
  v: 1;
  /** The view mode the camera dropdown shows, which is also the shader the viewport renders. */
  shaderType: MeshShaderType;
  /** The type the Mesh settings tab is configuring. Independent of what the viewport renders. */
  configuredShaderType: MeshShaderType;
  matcapVariant: MatcapVariant;
  flatUseVertexColors: boolean;
  ambientIntensity: number;
  directionalIntensity: number;
  materialRoughness: number;
  /** Multiplier on the baked occlusion's strength; 0 disables the bake. */
  bakedAoIntensity: number;
  wireframeThicknessPx: number;
  xrayOpacity: number;
  heatmapMinAngle: number;
  heatmapMaxAngle: number;
  heatmapColors: string[];
  meshColor: string;
  hoverTintStrength: number;
  selectedTintStrength: number;
};

/**
 * Run `cb` once the browser is idle, or on a short timer in a runtime without an idle
 * callback (Safari, Node).
 */
function scheduleWhenIdle(cb: () => void, timeoutMs: number): void {
  const idleWindow: { requestIdleCallback?: Window['requestIdleCallback'] } | undefined =
    typeof window === 'undefined' ? undefined : window;
  if (typeof idleWindow?.requestIdleCallback === 'function') {
    idleWindow.requestIdleCallback(cb, { timeout: timeoutMs });
  } else {
    setTimeout(cb, 16);
  }
}

/** The parts of a support that widen its footprint, read off any support type. */
type FootprintPoint = { x: number; y: number; z: number };
type FootprintJoint = { pos?: FootprintPoint; diameter?: number };
type FootprintSegment = { diameter: number; topJoint?: FootprintJoint; bottomJoint?: FootprintJoint };
type FootprintContact = { pos?: FootprintPoint; contactDiameterMm?: number; profile?: { contactDiameterMm?: number } };

/**
 * Ambient-occlusion bakes in flight at once (see the scheduling comment in the
 * bake effect). Each command is internally parallel across vertices, so this is
 * about hiding the serial phases — weld, tree build, IPC — of one model behind
 * another model's ray pass, not about using more cores per model.
 */
const AO_BAKE_CONCURRENCY = 2;

/** How far one file of a multi-file import has come at each native stage. */
const MESH_IMPORT_STAGE_PROGRESS = {
  analyzing: 0.25,
  repairing: 0.5,
  classifying: 0.5,
  postprocess: 0.75,
} as const;

/**
 * How many beds a paste will add for the copies that do not fit the plate being worked
 * on. A run adds a bed only when the previous one could not take anything, so this is a
 * guard against a copy larger than a bed rather than a real limit.
 */
const MAX_PASTE_PLATES = 32;

/** The same guard for an import: a bed per spill, never an unbounded run of them. */
const MAX_IMPORT_PLATES = 32;

/** Gap between imported models, wider than arrange's own so a rough plate is
 *  easier to pick apart by hand. */
const IMPORT_ARRANGE_SPACING_MM = 10;

const MESH_APPEARANCE_STORAGE_KEY = 'mesh-appearance-settings';

const DEFAULT_MESH_COLOR = '#a3a3a3';
// Split so the Mesh tab's derived sliders read Lightness 1.40, Contrast 0.80
// (contrast = directional / (ambient + directional)).
const DEFAULT_AMBIENT_INTENSITY = 0.28;
const DEFAULT_DIRECTIONAL_INTENSITY = 1.12;
const DEFAULT_MATERIAL_ROUGHNESS = 0.55;
const DEFAULT_WIREFRAME_THICKNESS_PX = 1.5;
const DEFAULT_XRAY_OPACITY = 0.25;
const DEFAULT_HEATMAP_MIN_ANGLE = 0;
const DEFAULT_HEATMAP_MAX_ANGLE = 45;
export const DEFAULT_HEATMAP_COLORS = ['#E55959', '#E5A559', '#D9D959', '#73D973', '#666666'];
const DEFAULT_SHADER_TYPE: MeshShaderType = 'soft_clay';
const DEFAULT_MATCAP_VARIANT: MatcapVariant = 'neutral';
const DEFAULT_FLAT_USE_VERTEX_COLORS = true;
export const DEFAULT_HOVER_TINT_STRENGTH = 0.5;
export const DEFAULT_SELECTED_TINT_STRENGTH = 0.70;
const RECENT_OPENED_FILES_STORAGE_KEY = 'app-recent-opened-files';
const RECENT_OPENED_FILES_LIMIT = 10;
const RECENT_FILES_DB_NAME = 'dragonfruit-recent-files';
const RECENT_FILES_DB_VERSION = 1;
const RECENT_FILES_STORE_NAME = 'files';
export const SCENE_MODELS_SNAPSHOT_APPLY = 'scene_models_snapshot_apply' as const;
// Modifier edits of the same kind on the same model this close together are one
// step: the panels' number fields report every keystroke and every wheel notch.
const MODIFIER_HISTORY_MERGE_WINDOW_MS = 1000;
/** Mesh steps nearest the undo cursor whose meshes stay in JS, so undoing them is instant. */
const HOT_MESH_STEPS = 2;

type SceneSnapshotPayload = { key: string; modelId?: string };

/** Action→payload map for the scene history domain. */
type SceneHistoryPayloadMap = {
  [SCENE_MODELS_SNAPSHOT_APPLY]: SceneSnapshotPayload;
};
const sceneHistory = createTypedHistory<SceneHistoryPayloadMap>({
  [SCENE_MODELS_SNAPSHOT_APPLY]: SCENE_CHANGE_LABEL,
}, {
  onDiscard: (_type, payload) => discardSceneStep(payload.key),
});

export type SceneSnapshot = {
  models: LoadedModel[];
  activeModelId: string | null;
  selectedModelIds: string[];
  supportState?: SupportState;
  modifierRecord?: { modelId: string; modifiers: ModelMeshModifiers | undefined };
  /**
   * The beds, on the entries that add or remove one. Optional: a snapshot without
   * them leaves the plate list exactly as it is, which is what every entry that
   * only touches models wants.
   */
  plates?: ScenePlate[];
  activePlateId?: string;
  /**
   * The printer the scene was made under. On every snapshot, not only the ones that switch
   * it: the beds are spaced by the build volume, so an entry taken under one printer and
   * undone under another lands its models against frames that never applied to them.
   * `null` is no printer — "use without Printer" — and `undefined` is a snapshot taken
   * before this was recorded, which leaves the profile alone.
   */
  printerProfileId?: string | null;
};

type SceneSnapshotCaptureOptions = {
  includeSupportState?: boolean;
  supportStateOverride?: SupportState;
  /** Record the plate list on this snapshot, for the entries that change it. */
  plates?: ScenePlate[];
  activePlateId?: string;
  /**
   * The printer this snapshot belongs to. Defaults to the active one, which is right for
   * every entry but the "before" of a printer switch: by the time that entry is pushed the
   * store already holds the new profile.
   */
  printerProfileId?: string | null;
};

type TransformHistorySupportSnapshotOptions = {
  supportBefore?: SupportState;
  supportAfter?: SupportState;
  includeSupportState?: boolean;
};

/**
 * One model whose supports were moved with it, recorded instead of a copy of the
 * whole support store. A transform rewrites positions by a delta, so undo is the
 * same call with the ends swapped; cloning ~20k entities twice per drag bell was
 * the single biggest cost of committing a move.
 */
export type SupportTransformMove = {
  modelId: string;
  from: ModelTransform;
  to: ModelTransform;
};

/** A geometry whose position and index live only in the native mesh store, under `meshId`. */
type ColdGeometry = { geometry: THREE.BufferGeometry; meshId: string; hadBoundsTree: boolean };

/**
 * One scene undo step. `geometries` are the meshes its delta keeps reachable; `cold` is
 * non-null once they were moved to the native store, pinned under the step's key.
 */
type SceneHistoryStep = {
  delta: SceneDelta;
  geometries: THREE.BufferGeometry[];
  cold: ColdGeometry[] | null;
  warming: Promise<boolean> | null;
  seq: number;
};

const sceneDeltaRegistry = new Map<string, SceneHistoryStep>();
/** Every cooled geometry, whichever step cooled it, so warming one step restores what it shares. */
const coldGeometries = new WeakMap<THREE.BufferGeometry, ColdGeometry>();
const coolingSteps = new Set<string>();
let sceneStepSeq = 0;
let sceneTransactionDepth = 0;
let sceneApplyChain: Promise<void> = Promise.resolve();
let sceneApplyPending = 0;

function transformsEqual(a: ModelTransform, b: ModelTransform): boolean {
  const EPSILON = 1e-5;
  return a.position.distanceToSquared(b.position) <= EPSILON
    && Math.abs(a.rotation.x - b.rotation.x) <= EPSILON
    && Math.abs(a.rotation.y - b.rotation.y) <= EPSILON
    && Math.abs(a.rotation.z - b.rotation.z) <= EPSILON
    && a.scale.distanceToSquared(b.scale) <= EPSILON;
}

function cloneLoadedModel(model: LoadedModel): LoadedModel {
  return {
    ...model,
    transform: cloneTransform(model.transform),
    // meshModifiers are stored externally in meshModifierStoreRef — never on the model object.
    meshModifiers: undefined,
  };
}

/**
 * Lightweight shallow clone — avoids JSON round-trip through MB-scale
 * base64 strings (cavityPositionsBase64, holePunchSourcePositionsBase64)
 * that LYS imports carry in meshModifiers.
 *
 * NOTE: Since meshModifiers are now stored externally in
 * meshModifierStoreRef and stripped from model objects, this function is
 * only used during import to sanitize the payload before storing it in
 * the external store.
 */
function cloneMeshModifiersShallow(modifiers: ModelMeshModifiers): ModelMeshModifiers {
  return {
    ...modifiers,
    hollowing: modifiers.hollowing ? { ...modifiers.hollowing } : undefined,
    holePunches: modifiers.holePunches ? modifiers.holePunches.map((p) => ({ ...p })) : undefined,
    holePunchAppliedPlacements: modifiers.holePunchAppliedPlacements
      ? modifiers.holePunchAppliedPlacements.map((p) => ({ ...p }))
      : undefined,
  };
}

function cloneMeshModifiersForHistory(modifiers: ModelMeshModifiers | null | undefined): ModelMeshModifiers | undefined {
  if (!modifiers) return undefined;
  const hollowing = modifiers.hollowing;
  const clonePlacements = (placements: typeof modifiers.holePunches) => placements?.map((placement) => ({
    ...placement,
    centerNorm: placement.centerNorm.slice() as typeof placement.centerNorm,
    direction: placement.direction.slice() as typeof placement.direction,
  }));
  return {
    ...modifiers,
    hollowing: hollowing ? {
      ...hollowing,
      blockedVoxelIndices: hollowing.blockedVoxelIndices?.slice(),
      blockedVoxelRotationQuat: hollowing.blockedVoxelRotationQuat?.slice() as typeof hollowing.blockedVoxelRotationQuat,
    } : hollowing,
    holePunches: clonePlacements(modifiers.holePunches),
    holePunchAppliedPlacements: clonePlacements(modifiers.holePunchAppliedPlacements),
  };
}

// ── External Mesh Modifier Store ─────────────────────────────────────────
//
// Model mesh modifiers (especially the MB-scale cavityPositionsBase64 /
// sourcePositionsBase64 from LYS imports) are kept in a module-level Map in
// features/mesh-modifiers/meshModifierStore.ts instead of on model objects.
// This prevents React's state reconciliation from churning on large payloads
// during selection, copy, paste, and duplicate operations. Save/export/slice
// boundaries must resolve modifiers through that store (see
// resolveModelMeshModifiers) — model objects carry meshModifiers: undefined
// by design.

function schedulePostPaint(callback: () => void): void {
  if (typeof window === 'undefined') {
    setTimeout(callback, 0);
    return;
  }
  window.setTimeout(callback, 0);
}

// ─────────────────────────────────────────────────────────────────────────

function captureSceneSnapshot(
  models: LoadedModel[],
  activeModelId: string | null,
  selectedModelIds: string[],
  options?: SceneSnapshotCaptureOptions,
): SceneSnapshot {
  const includeSupportState = options?.includeSupportState ?? false;
  const supportStateOverride = options?.supportStateOverride;
  const printerProfileId = options?.printerProfileId !== undefined
    ? options.printerProfileId
    : (getActivePrinterProfile()?.id ?? null);

  return {
    models: models.map(cloneLoadedModel),
    activeModelId,
    selectedModelIds: [...selectedModelIds],
    printerProfileId,
    ...(includeSupportState ? { supportState: supportStateOverride ?? getSnapshot() } : {}),
    ...(options?.plates
      ? {
          plates: options.plates.map((plate) => ({ ...plate })),
          activePlateId: options.activePlateId,
        }
      : {}),
  };
}

/** The trimmed on-disk path a picked or dropped File carries, when it has one. */
function filePathOf(file: File): string | undefined {
  const { path, filePath } = file as File & { path?: string; filePath?: string };
  return path?.trim() || filePath?.trim() || undefined;
}

/**
 * `BODY` chunk (VOXL V3.4) → one geometry per split 3MF body, in the merged
 * model's own space. The binary layout lives in `decodeVoxlBodyChunk`; this adds
 * what the scene needs from a geometry.
 */
async function decodeBodyChunk(bytes: Uint8Array, targetCenter: { x: number; y: number; z: number }): Promise<GeometryWithBounds[]> {
  const decoded = decodeVoxlBodyChunk(bytes);
  // The bodies were captured in the merged mesh's space at save time. Loading
  // re-processes that mesh (centring, normalising Y), which translates it; the
  // bodies carry no such pass, so they move by the same delta.
  const dx = targetCenter.x - decoded.center.x;
  const dy = targetCenter.y - decoded.center.y;
  const dz = targetCenter.z - decoded.center.z;
  const bodies: GeometryWithBounds[] = [];
  for (const body of decoded.bodies) {
    if (dx !== 0 || dy !== 0 || dz !== 0) {
      for (let i = 0; i + 2 < body.positions.length; i += 3) {
        body.positions[i] += dx;
        body.positions[i + 1] += dy;
        body.positions[i + 2] += dz;
      }
    }
    bodies.push(await bodyGeometryWithBounds(geometryFromIndexedMesh(
      body.index ? { positions: body.positions, index: body.index } : weldExactPositions(body.positions),
    )));
  }
  return bodies;
}

/** {@link decodeBodyChunk} for a BODY chunk read natively from the opened scene file. */
async function residentBodyGeometries(
  core: TauriCoreModule,
  range: VoxlFileRange,
  targetCenter: { x: number; y: number; z: number },
): Promise<GeometryWithBounds[]> {
  const bodies: GeometryWithBounds[] = [];
  for (const body of await loadVoxlBodies(range, targetCenter)) {
    bodies.push(await bodyGeometryWithBounds(await geometryFromResident(core, body.meshId)));
  }
  return bodies;
}

async function bodyGeometryWithBounds(geometry: THREE.BufferGeometry): Promise<GeometryWithBounds> {
  // The occlusion bake is geometry state, not container state. Without it the
  // shader reads an empty attribute as 0 and every body renders darker than it
  // did when it was imported; a plain web build cannot bake, so it gets a flat
  // 1 (no occlusion) rather than black.
  const baked = await bakeAndAttachOcclusionForGeometry(geometry);
  if (!baked && !geometry.getAttribute(BAKED_OCCLUSION_ATTRIBUTE)) {
    const flat = new Float32Array(geometry.getAttribute('position')?.count ?? 0).fill(1);
    geometry.setAttribute(BAKED_OCCLUSION_ATTRIBUTE, occlusionAttribute(flat));
  }
  const bbox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3();
  return {
    geometry,
    bbox,
    center: bbox.getCenter(new THREE.Vector3()),
    size: bbox.getSize(new THREE.Vector3()),
    flatteningPlanes: [],
  };
}

/**
 * The material an imported model starts with on a multi-tank printer: the resin in
 * Tank 1. A model must always name a material there — an unassigned one would print
 * in no tank at all.
 */
function resolveMultiTankImportDefault(): { materialProfileId: string; materialColor?: string } | null {
  const printer = getActivePrinterProfile();
  if (printer?.materialMode !== 'multiTank') return null;

  const tankMaterialId = (printer.tankMaterials ?? []).find((id) => typeof id === 'string' && id.length > 0);
  if (!tankMaterialId) return null;

  const material = getMaterialProfilesForPrinter(printer.id).find((entry) => entry.id === tankMaterialId);
  if (!material) return null;
  return { materialProfileId: material.id, materialColor: material.color };
}

/** Repaints a model's vertex colours, when it has any, to a flat `color`. */
function paintModelBaseColor(model: LoadedModel, color: string): void {
  if (!model.geometry.geometry.getAttribute('color')) return;
  try {
    clearPaintToBase(model.geometry.geometry, new THREE.Color(color));
  } catch (err) {
    console.error('[SceneCollection] Failed to apply mesh color to geometry:', err);
  }
}

/** Whether any support entity of any type belongs to this model. */
function hasSupportsForModel(modelId: string, supportState: SupportState): boolean {
  const supportIds = getSupportsForModel(supportState, modelId);
  return Object.values(supportIds).some((ids) => ids.length > 0);
}

/** What the beds were laid out with, when it is not the current footprint or ordering. */
interface PlateRelayoutOptions {
  laidOut?: PlateFootprint;
  wasOrdering?: PlateOrdering;
}

/**
 * Supports are kept in world space, apart from their model, so a relayout of the beds that
 * slides a model has to slide its supports by the same move, or they stay standing where the
 * bed used to be. A model the relayout left alone keeps its transform object, and is skipped.
 */
function shiftSupportsWithModels(before: readonly LoadedModel[], after: readonly LoadedModel[]): void {
  if (before === after) return;
  const previous = new Map(before.map((model) => [model.id, model.transform]));
  for (const model of after) {
    const was = previous.get(model.id);
    if (was && was !== model.transform) transformSupportsForModel(model.id, was, model.transform);
  }
}

/** The support store, for a snapshot of `models`, when any of them has supports to restore. */
function supportStateFor(models: readonly LoadedModel[]): SupportState | undefined {
  const supportState = getSnapshot();
  return models.some((model) => hasSupportsForModel(model.id, supportState)) ? supportState : undefined;
}

let liveModelsProvider: (() => LoadedModel[]) | null = null;
let extraRetainedGeometriesProvider: (() => Iterable<THREE.BufferGeometry>) | null = null;

function installLiveModelsProvider(provider: (() => LoadedModel[]) | null): void {
  liveModelsProvider = provider;
}

function installExtraRetainedGeometries(provider: (() => Iterable<THREE.BufferGeometry>) | null): void {
  extraRetainedGeometriesProvider = provider;
}

/**
 * Releases everything a geometry owns, not just its GPU buffers. `dispose()`
 * alone leaves the typed arrays reachable while any stale fiber, render list or
 * module cache still points at the geometry — which is what kept a cleared scene
 * resident. Attributes are dropped too, so those references become cheap.
 */
function releaseGeometryStorage(geometry: THREE.BufferGeometry): void {
  forgetCenteredPositions(geometry);
  releaseGeometryStorageBase(geometry);
}

/** Geometry the scene draws or the clipboard holds. */
function liveGeometries(): Set<THREE.BufferGeometry> {
  const live = new Set<THREE.BufferGeometry>();
  for (const model of liveModelsProvider?.() ?? []) {
    for (const geometry of modelGeometries(model)) live.add(geometry);
  }
  for (const geometry of extraRetainedGeometriesProvider?.() ?? []) live.add(geometry);
  return live;
}

/**
 * Geometry the scene, the clipboard or a history step other than `exclude` still needs.
 * With `hotOnly`, steps whose meshes are already in the native store do not count.
 */
function retainedHistoryGeometries(exclude?: SceneHistoryStep, hotOnly = false): Set<THREE.BufferGeometry> {
  const retained = liveGeometries();
  for (const step of sceneDeltaRegistry.values()) {
    if (step === exclude || (hotOnly && step.cold !== null)) continue;
    for (const geometry of step.geometries) retained.add(geometry);
  }
  return retained;
}

/**
 * Releases a discarded step's geometry once nothing else holds it. On an idle callback,
 * because the frame that stopped drawing it must finish first and an undo landing in
 * between puts it back; and after any scene transaction, whose own step may claim it.
 */
function disposeStepGeometries(step: SceneHistoryStep): void {
  if (step.geometries.length === 0) return;
  const release = () => {
    if (sceneTransactionDepth > 0) {
      scheduleWhenIdle(release, 500);
      return;
    }
    const retained = retainedHistoryGeometries();
    for (const geometry of step.geometries) {
      if (retained.has(geometry)) continue;
      coldGeometries.delete(geometry);
      invalidateMeshTopology(geometry);
      releaseGeometryStorage(geometry);
    }
  };
  scheduleWhenIdle(release, 500);
}

function discardSceneStep(key: string): void {
  const step = sceneDeltaRegistry.get(key);
  if (!step) return;
  sceneDeltaRegistry.delete(key);
  if (step.cold !== null) unpinResidentMeshes(key);
  disposeStepGeometries(step);
}

/** Drops a step whose data can no longer be applied, from whichever stack holds it. */
function discardUnrecoverableStep(key: string): void {
  discardHistoryEntries((action) => (
    action.type === SCENE_MODELS_SNAPSHOT_APPLY && (action.payload as SceneSnapshotPayload).key === key
  ));
  console.warn('[SceneHistory] step data is gone; discarded', key);
}

/** The scene's history bytes, as the budget counts them, for the history debug panel. */
export function getSceneHistoryBytes(): number {
  const live = liveGeometries();
  let total = 0;
  for (const step of sceneDeltaRegistry.values()) {
    total += estimateSceneDeltaBytes(step.delta, (geometry) => live.has(geometry));
  }
  return total;
}

/** Pushes `delta` as one scene step; pushes nothing and returns '' when it is empty. */
function pushSceneDelta(delta: SceneDelta, description?: MessageDescriptor, modelId?: string): string {
  if (isEmptySceneDelta(delta)) return '';
  sceneStepSeq += 1;
  const key = `${Date.now().toString(36)}-${sceneStepSeq.toString(36)}`;
  const geometries = deltaGeometries(delta);
  sceneDeltaRegistry.set(key, { delta, geometries, cold: null, warming: null, seq: sceneStepSeq });
  const live = liveGeometries();
  sceneHistory.push(
    { type: SCENE_MODELS_SNAPSHOT_APPLY, description, payload: { key, ...(modelId ? { modelId } : {}) } },
    { payloadOwned: true, bytes: estimateSceneDeltaBytes(delta, (geometry) => live.has(geometry)) },
  );
  if (geometries.length > 0) void coolOlderMeshSteps();
  return key;
}

/**
 * Moves the meshes of every mesh step but the `HOT_MESH_STEPS` nearest the undo cursor
 * to the native store. Undo entries count 0, 2, 4… from the top and redo entries 1, 3, 5…
 */
async function coolOlderMeshSteps(): Promise<void> {
  if (!isTauriRuntime()) return;
  const { undo, redo } = peekHistoryStacks();
  const ranked: Array<{ key: string; distance: number }> = [];
  const rank = (stack: readonly HistoryAction[], parity: number) => {
    for (let i = 0; i < stack.length; i += 1) {
      const action = stack[stack.length - 1 - i];
      if (action.type !== SCENE_MODELS_SNAPSHOT_APPLY) continue;
      const key = (action.payload as SceneSnapshotPayload).key;
      if (sceneDeltaRegistry.get(key)?.geometries.length) ranked.push({ key, distance: 2 * i + parity });
    }
  };
  rank(undo, 0);
  rank(redo, 1);
  ranked.sort((a, b) => a.distance - b.distance);
  for (const { key } of ranked.slice(HOT_MESH_STEPS)) await coolStep(key);
}

async function coolStep(key: string): Promise<void> {
  const step = sceneDeltaRegistry.get(key);
  if (!step || step.cold !== null || step.warming || coolingSteps.has(key)) return;
  coolingSteps.add(key);
  try {
    const core = await loadTauriCore();
    if (!core) return;
    const retained = retainedHistoryGeometries(step, true);
    const entries: ColdGeometry[] = [];
    for (const geometry of step.geometries) {
      if (retained.has(geometry)) continue;
      entries.push(coldGeometries.get(geometry) ?? {
        geometry,
        meshId: await ensureResidentMesh(core, geometry),
        hadBoundsTree: Boolean(geometry.boundsTree),
      });
    }
    if (entries.length === 0) return;
    const missing = new Set(await pinResidentMeshes(core, key, entries.map((entry) => entry.meshId)));
    if (sceneDeltaRegistry.get(key) !== step) {
      unpinResidentMeshes(key);
      return;
    }
    if (step.warming) return;
    const live = retainedHistoryGeometries(step, true);
    const cooled: ColdGeometry[] = [];
    for (const entry of entries) {
      const { geometry } = entry;
      if (missing.has(entry.meshId) || live.has(geometry)) continue;
      if (coldGeometries.get(geometry) !== entry) {
        disposeGeometryBVH(geometry);
        invalidateMeshTopology(geometry);
        forgetCenteredPositions(geometry);
        releasePositionAndIndex(geometry);
        coldGeometries.set(geometry, entry);
      }
      cooled.push(entry);
    }
    step.cold = cooled;
  } catch (error) {
    console.warn('[SceneHistory] could not move a step to the native mesh store', key, error);
  } finally {
    coolingSteps.delete(key);
  }
}

/** Puts a cooled step's meshes back in JS. Resolves false when the native store lost one. */
function warmStep(key: string): Promise<boolean> {
  const step = sceneDeltaRegistry.get(key);
  if (!step) return Promise.resolve(false);
  if (step.cold === null) return Promise.resolve(true);
  step.warming ??= (async () => {
    try {
      const core = await loadTauriCore();
      for (const geometry of step.geometries) {
        const entry = coldGeometries.get(geometry);
        if (!entry) continue;
        if (!core) return false;
        const mesh = await readNativeMesh(core, entry.meshId);
        if (coldGeometries.get(geometry) !== entry) continue;
        geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
        geometry.setIndex(new THREE.BufferAttribute(mesh.index, 1));
        coldGeometries.delete(geometry);
        refreshResidentRecord(geometry);
        if (entry.hadBoundsTree) accelerateGeometry(geometry);
      }
    } catch (error) {
      console.warn('[SceneHistory] could not restore a step from the native mesh store', key, error);
      return false;
    } finally {
      step.warming = null;
    }
    unpinResidentMeshes(key);
    step.cold = null;
    void coolOlderMeshSteps();
    return true;
  })();
  return step.warming;
}

/**
 * Runs `run` as one scene step: pushes made inside it are dropped, and the difference
 * between the scene before and after is pushed under the label it returns. Nested calls
 * only run; the outermost one records.
 */
async function runSceneTransactionWith<T>(
  capture: () => SceneState,
  settle: () => Promise<void>,
  run: () => Promise<{ result: T; label: MessageDescriptor | null }>,
): Promise<T> {
  if (sceneTransactionDepth > 0) return (await run()).result;
  const before = capture();
  const release = suppressHistoryPushes();
  sceneTransactionDepth += 1;
  let out: { result: T; label: MessageDescriptor | null };
  try {
    out = await run();
    await settle();
  } finally {
    sceneTransactionDepth -= 1;
    release();
  }
  if (out.label) pushSceneDelta(diffSceneStates(before, capture()), out.label);
  return out.result;
}

export type RecentOpenedFileKind = 'mesh' | 'scene';

export type RecentOpenedFileEntry = {
  id: string;
  name: string;
  kind: RecentOpenedFileKind;
  sourcePath?: string;
  sizeBytes?: number;
  openedAt: number;
};

type RecentOpenedFileBlobRecord = {
  id: string;
  name: string;
  kind: RecentOpenedFileKind;
  sourcePath?: string;
  sizeBytes?: number;
  openedAt: number;
  type: string;
  lastModified: number;
  data: ArrayBuffer;
};

function clampNumber(input: unknown, min: number, max: number, fallback: number): number {
  const n = typeof input === 'number' ? input : Number(input);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampHexColor(input: unknown, fallback: string): string {
  if (typeof input !== 'string') return fallback;
  const s = input.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s) || /^#[0-9a-fA-F]{3}$/.test(s)) return s;
  return fallback;
}

function clampMatcapVariant(input: unknown, fallback: MatcapVariant): MatcapVariant {
  return input === 'neutral' || input === 'cool' || input === 'warm' ? input : fallback;
}

function clampPersistedMeshShaderType(input: unknown, fallback: MeshShaderType): MeshShaderType {
  return typeof input === 'string' && (MESH_SHADER_TYPES as readonly string[]).includes(input)
    ? (input as MeshShaderType)
    : fallback;
}

function clampBoolean(input: unknown, fallback: boolean): boolean {
  return typeof input === 'boolean' ? input : fallback;
}

function clampInt(input: unknown, min: number, max: number, fallback: number): number {
  const n = typeof input === 'number' ? input : Number(input);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function readMeshAppearanceFromLocalStorage(): PersistedMeshAppearance | null {
  if (typeof window === 'undefined') return null;

  try {
    const raw = window.localStorage.getItem(MESH_APPEARANCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedMeshAppearance>;

    const shaderType = clampPersistedMeshShaderType(parsed.shaderType, DEFAULT_SHADER_TYPE);

    return {
      v: 1,
      shaderType,
      configuredShaderType: clampPersistedMeshShaderType(parsed.configuredShaderType ?? parsed.shaderType, DEFAULT_SHADER_TYPE),
      matcapVariant: clampMatcapVariant(parsed.matcapVariant, DEFAULT_MATCAP_VARIANT),
      flatUseVertexColors: clampBoolean(parsed.flatUseVertexColors, DEFAULT_FLAT_USE_VERTEX_COLORS),
      ambientIntensity: clampNumber(parsed.ambientIntensity, 0, 4, DEFAULT_AMBIENT_INTENSITY),
      directionalIntensity: clampNumber(parsed.directionalIntensity, 0, 4, DEFAULT_DIRECTIONAL_INTENSITY),
      materialRoughness: clampNumber(parsed.materialRoughness, 0, 1, DEFAULT_MATERIAL_ROUGHNESS),
      bakedAoIntensity: clampNumber(parsed.bakedAoIntensity, 0, 2, DEFAULT_BAKED_OCCLUSION_INTENSITY),
      wireframeThicknessPx: clampNumber(parsed.wireframeThicknessPx, 0.5, 6, DEFAULT_WIREFRAME_THICKNESS_PX),
      xrayOpacity: clampNumber(parsed.xrayOpacity, 0.02, 0.85, DEFAULT_XRAY_OPACITY),
      heatmapMinAngle: clampNumber(parsed.heatmapMinAngle, 0, 90, DEFAULT_HEATMAP_MIN_ANGLE),
      heatmapMaxAngle: clampNumber(parsed.heatmapMaxAngle, 0, 90, DEFAULT_HEATMAP_MAX_ANGLE),
      heatmapColors: Array.isArray(parsed.heatmapColors) && parsed.heatmapColors.length === 5 ? parsed.heatmapColors : DEFAULT_HEATMAP_COLORS,
      meshColor: clampHexColor(parsed.meshColor, DEFAULT_MESH_COLOR),
      hoverTintStrength: clampNumber(parsed.hoverTintStrength, 0, 1, DEFAULT_HOVER_TINT_STRENGTH),
      selectedTintStrength: clampNumber(parsed.selectedTintStrength, 0, 1, DEFAULT_SELECTED_TINT_STRENGTH),
    };
  } catch {
    return null;
  }
}

function writeMeshAppearanceToLocalStorage(next: PersistedMeshAppearance): void {
  if (typeof window === 'undefined') return;

  try {
    window.localStorage.setItem(MESH_APPEARANCE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

function openRecentFilesDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof window.indexedDB === 'undefined') {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(RECENT_FILES_DB_NAME, RECENT_FILES_DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(RECENT_FILES_STORE_NAME)) {
          db.createObjectStore(RECENT_FILES_STORE_NAME, { keyPath: 'id' });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function putRecentOpenedFileBlob(entry: RecentOpenedFileEntry, file: File): Promise<void> {
  const db = await openRecentFilesDb();
  if (!db) return;

  try {
    const data = await file.arrayBuffer();

    const record: RecentOpenedFileBlobRecord = {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      sourcePath: entry.sourcePath,
      sizeBytes: entry.sizeBytes,
      openedAt: entry.openedAt,
      type: file.type,
      lastModified: file.lastModified,
      data,
    };

    await new Promise<void>((resolve) => {
      const tx = db.transaction(RECENT_FILES_STORE_NAME, 'readwrite');
      const store = tx.objectStore(RECENT_FILES_STORE_NAME);
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // ignore
  } finally {
    db.close();
  }
}

async function deleteRecentOpenedFileBlobs(ids: string[]): Promise<void> {
  if (ids.length === 0) return;

  const db = await openRecentFilesDb();
  if (!db) return;

  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(RECENT_FILES_STORE_NAME, 'readwrite');
      const store = tx.objectStore(RECENT_FILES_STORE_NAME);
      ids.forEach((id) => store.delete(id));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}

async function readRecentOpenedFileBlob(entry: RecentOpenedFileEntry): Promise<File | null> {
  const db = await openRecentFilesDb();
  if (!db) return null;

  try {
    return await new Promise<File | null>((resolve) => {
      const tx = db.transaction(RECENT_FILES_STORE_NAME, 'readonly');
      const store = tx.objectStore(RECENT_FILES_STORE_NAME);
      const request = store.get(entry.id);

      request.onsuccess = () => {
        const result = request.result as RecentOpenedFileBlobRecord | undefined;
        if (!result || !(result.data instanceof ArrayBuffer)) {
          resolve(null);
          return;
        }

        const blob = new Blob([result.data], { type: result.type || '' });
        resolve(new File([blob], result.name || entry.name, {
          type: result.type || '',
          lastModified: Number.isFinite(result.lastModified) ? result.lastModified : Date.now(),
        }));
      };

      request.onerror = () => resolve(null);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  } finally {
    db.close();
  }
}

function readRecentOpenedFilesFromLocalStorage(): RecentOpenedFileEntry[] {
  if (typeof window === 'undefined') return [];

  try {
    const raw = window.localStorage.getItem(RECENT_OPENED_FILES_STORAGE_KEY);
    if (!raw) return [];

    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .map((item): RecentOpenedFileEntry | null => {
        if (!item || typeof item !== 'object') return null;

        const id = typeof item.id === 'string' ? item.id.trim() : '';
        const name = typeof item.name === 'string' ? item.name : '';
        const kind = item.kind === 'mesh' || item.kind === 'scene' ? item.kind : null;
        const sourcePath = typeof item.sourcePath === 'string' && item.sourcePath.trim().length > 0
          ? item.sourcePath.trim()
          : undefined;
        const openedAt = Number(item.openedAt);
        const sizeBytes = typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) && item.sizeBytes >= 0
          ? item.sizeBytes
          : undefined;

        if (!id || !name || !kind || !Number.isFinite(openedAt)) return null;

        return {
          id,
          name,
          kind,
          sourcePath,
          sizeBytes,
          openedAt,
        };
      })
      .filter((item): item is RecentOpenedFileEntry => item !== null)
      .slice(0, RECENT_OPENED_FILES_LIMIT);
  } catch {
    return [];
  }
}

function writeRecentOpenedFilesToLocalStorage(entries: RecentOpenedFileEntry[]): void {
  if (typeof window === 'undefined') return;

  try {
    window.localStorage.setItem(RECENT_OPENED_FILES_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // ignore
  }
}

/** Extensions stripped from an imported display name, longest first so `.stl.gz` goes before `.gz`. */
const IMPORTED_NAME_EXTENSIONS = ['.chitubox', '.ctp', '.3mf', '.stl', '.obj', '.step', '.stp', '.ply', '.lys'];

function sanitizeImportedModelDisplayName(rawName: string): string {
  let base = rawName.trim();
  if (!base) return 'model';

  // Only known extensions come off, repeatedly for a doubled one ("part.stl.stl").
  // A dot in the name itself is kept: a model called "lid_v1.2" is not "lid_v1".
  for (let stripped = true; stripped;) {
    stripped = false;
    for (const extension of IMPORTED_NAME_EXTENSIONS) {
      if (base.length <= extension.length) continue;
      if (!base.toLowerCase().endsWith(extension)) continue;
      const next = base.slice(0, -extension.length).trim();
      if (!next) return 'model';
      base = next;
      stripped = true;
      break;
    }
  }

  return base;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('SHA-256 hashing is unavailable in this environment.');
  }

  const digestInput = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(digestInput).set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', digestInput);
  const digestBytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < digestBytes.length; i += 1) {
    hex += digestBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function remapModelIdsInPayload<T>(value: T, idMap: Map<string, string>): T {
  const visit = (input: unknown, key?: string): unknown => {
    if (Array.isArray(input)) {
      return input.map((item) => visit(item));
    }

    if (!input || typeof input !== 'object') {
      if (key === 'modelId' && typeof input === 'string') {
        return idMap.get(input) ?? input;
      }
      return input;
    }

    const source = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(source)) {
      out[childKey] = visit(childValue, childKey);
    }
    return out;
  };

  return visit(value) as T;
}

/** Whether a serialized scene carries any support at all. */
function voxlSupportsContainData(document: VoxlDocumentV1): boolean {
  return payloadCollections(document.supports).some((entities) => entities.length > 0);
}

/** A payload's collections as arrays, keyed by the registry's collection names. */
function payloadCollections(payload: DragonfruitImportFormat): unknown[][] {
  const record = payload as unknown as Record<string, unknown[] | undefined>;
  return SUPPORT_COLLECTION_KEYS.map((key) => record[key] ?? []);
}

function countSupportEntries(payload: DragonfruitImportFormat | null | undefined): number {
  if (!payload) return 0;
  return payloadCollections(payload).reduce((total, entities) => total + entities.length, 0);
}

function applyImportDefaultsToRaftState() {
  const defaults = getSavedImportDefaultsSettings();
  const patch = getImportDefaultsRaftPatch(defaults);
  // Merge with current settings to preserve non-raft-specific settings
  const merged = { ...getRaftSettings(), ...patch };
  // Apply without marking as manually modified, so manual changes in the same session can override
  applyImportDefaultRaftSettings(merged);
}

type PluginSceneImportPayload = {
  /** Null for a native import, whose meshes are `resident`. */
  geometry: THREE.BufferGeometry | null;
  resident: NativeSceneMesh | null;
  transform: {
    position: THREE.Vector3;
    rotation: THREE.Euler;
    scale: THREE.Vector3;
  };
  modelId?: string;
  /**
   * Display name from the SOURCE file, where the format carries one (LYS object
   * `name`, Chitubox per-model filename). Preferred over deriving a name from
   * the imported filename, which cannot distinguish models inside one container
   * and falls back to numeric suffixes ("project (2)", "project (3)").
   */
  objName?: string;
  supportData?: DragonfruitImportFormat | null;
  meshModifiers?: ModelMeshModifiers;
  /** The plugin built a model-only mesh and supplied supports separately. */
  skipClassification?: boolean;
};

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toVector3(value: unknown): THREE.Vector3 | null {
  if (value instanceof THREE.Vector3) {
    return value.clone();
  }

  if (!value || typeof value !== 'object') return null;
  const source = value as { x?: unknown; y?: unknown; z?: unknown };
  const x = toFiniteNumber(source.x);
  const y = toFiniteNumber(source.y);
  const z = toFiniteNumber(source.z);
  if (x == null || y == null || z == null) return null;
  return new THREE.Vector3(x, y, z);
}

function toEuler(value: unknown): THREE.Euler | null {
  if (value instanceof THREE.Euler) {
    return value.clone();
  }

  if (!value || typeof value !== 'object') return null;
  const source = value as { x?: unknown; y?: unknown; z?: unknown };
  const x = toFiniteNumber(source.x);
  const y = toFiniteNumber(source.y);
  const z = toFiniteNumber(source.z);
  if (x == null || y == null || z == null) return null;
  return new THREE.Euler(x, y, z);
}

function asDragonfruitImportFormat(value: unknown): DragonfruitImportFormat | null {
  if (!value || typeof value !== 'object') return null;

  const candidate = value as Partial<DragonfruitImportFormat>;
  const requiredArrayKeys: Array<keyof DragonfruitImportFormat> = [
    'roots',
    'trunks',
    'branches',
    'leaves',
    'braces',
    'knots',
  ];

  if (!requiredArrayKeys.every((key) => Array.isArray(candidate[key]))) {
    return null;
  }

  // Every optional collection the registry declares; the required ones are
  // checked above.
  const collections = candidate as unknown as Record<string, unknown>;
  for (const key of SUPPORT_COLLECTION_KEYS) {
    const value = collections[key];
    if (value != null && !Array.isArray(value)) return null;
  }

  return candidate as DragonfruitImportFormat;
}

function normalizePluginSceneImportPayload(
  payload: unknown,
  resident: NativeSceneMesh | null = null,
): PluginSceneImportPayload | null {
  if (!payload || typeof payload !== 'object') return null;

  const source = payload as {
    geometry?: unknown;
    transform?: unknown;
    modelId?: unknown;
    objName?: unknown;
    supportData?: unknown;
    meshModifiers?: unknown;
    skipClassification?: unknown;
  };

  if (!resident && !(source.geometry instanceof THREE.BufferGeometry)) return null;
  if (!source.transform || typeof source.transform !== 'object') return null;

  const transformSource = source.transform as {
    position?: unknown;
    rotation?: unknown;
    scale?: unknown;
  };

  const position = toVector3(transformSource.position);
  const rotation = toEuler(transformSource.rotation);
  const scale = toVector3(transformSource.scale);

  if (!position || !rotation || !scale) return null;

  let meshModifiers: ModelMeshModifiers | undefined;
  if (source.meshModifiers && typeof source.meshModifiers === 'object') {
    // Accept the modifiers as-is — they are plain objects that match the interface.
    meshModifiers = source.meshModifiers as ModelMeshModifiers;
  }

  return {
    geometry: resident ? null : source.geometry as THREE.BufferGeometry,
    resident,
    transform: {
      position,
      rotation,
      scale,
    },
    modelId: typeof source.modelId === 'string' && source.modelId.trim().length > 0
      ? source.modelId
      : undefined,
    objName: typeof source.objName === 'string' && source.objName.trim().length > 0
      ? source.objName.trim()
      : undefined,
    supportData: asDragonfruitImportFormat(source.supportData),
    meshModifiers,
    skipClassification: source.skipClassification === true,
  };
}

/**
 * One build plate in the scene. `name` is '' when the user has not named it, so
 * the widget falls back to its own wording rather than showing an empty label.
 */
export type ScenePlate = {
  id: string;
  name: string;
};

/** Where a plate is in the world, and the build volume it holds there. */
export type { PlateFrame };

export interface LoadedModel {
  id: string;
  name: string;
  groupId?: string;
  groupName?: string;
  fileUrl: string;
  /**
   * The plate this model stands on. Absent means the scene's first plate, which
   * is what a scene written before plates meant by it; new models are stamped
   * with the plate they were imported onto.
   */
  plateId?: string;
  /** Original on-disk mesh retained when `geometry` is a reduced native preview. */
  sourcePath?: string | null;
  /** Original mesh sidecar reference when not embedded in ORIG chunk. */
  originalRef?: VoxlMeshRef;
  fileSizeBytes?: number;
  geometry: GeometryWithBounds;
  transform: ModelTransform;
  visible: boolean;
  color: string;
  polygonCount: number;
  /** Pre-processed individual body geometries for multi-body 3MF imports.
   *  When set, "Split to Bodies" replaces this single model with separate
   *  models for each entry — instant, no reprocessing needed. */
  splitBodies?: GeometryWithBounds[];
  meshModifiers?: ModelMeshModifiers;
  /**
   * The model follows the scene's lift distance after transforms. Off means the
   * model keeps the bottom it was placed at, which is what a project saved before
   * this flag existed restores to.
   */
  autoLift?: boolean;
  /** The bottom auto-lift returns this model to when it is turned off. */
  liftRestoreMm?: number;
  isSupportGeometry?: boolean;
  linkGroupId?: string;
  /**
   * The material this model prints in, when the printer has more than one tank.
   * Absent means the plate's own material (the single active profile).
   */
  materialProfileId?: string;
  /**
   * The mesh colour the model had before a material assignment recoloured it, so
   * clearing the assignment can give that colour back.
   */
  materialBaseColor?: string;
  /**
   * Material assigned to each body of a multi-body 3MF, aligned with
   * `splitBodies`. `undefined` at an index means the body prints in the model's
   * own material. Bodies stay in the model — assigning does not split it.
   */
  bodyMaterialProfileIds?: Array<string | undefined>;
  /** Resolved colour per body, aligned with `splitBodies`. */
  bodyColors?: Array<string | undefined>;
}

import { getSupportsForModel, type ModelSupportIds } from '@/supports/PlacementLogic/SupportModelLinker';
import { contactEndpointsFor, MODEL_ID_COLLECTION_KEYS, SUPPORT_COLLECTION_KEYS, SUPPORT_TYPES } from '@/supports/supportTypeRegistry';
import { beginSupportStateBatch, endSupportStateBatch } from '@/supports/state';
import {
  captureModelSupportsToClipboard,
  estimateRaftBoundsForModel,
  estimateSupportBoundsForModel,
  pasteModelSupports,
  pasteModelSupportsFromClipboard,
  type SupportClipboardPayload,
} from '@/supports/PlacementLogic/supportClipboard';
import { clearSupportSelection } from '@/supports/interaction/shared/selection/selectionController';
import { getRaftSettings, updateRaftSettings, applyImportDefaultRaftSettings, resetRaftSessionModificationFlag } from '@/supports/Rafts/Crenelated/RaftState';
import { computeFootprint } from '@/supports/Rafts/Crenelated/geometry/computeFootprint';
import { computeRaftOuterBoundary } from '@/supports/Rafts/Crenelated/geometry/computeRaftOuterBoundary';
import type { SupportBaseCircle } from '@/supports/Rafts/Crenelated/RaftTypes';
import { getImportDefaultsRaftPatch, getSavedImportDefaultsSettings, STEP_QUALITY_TOLERANCE } from '@/features/scene/importDefaultsPreferences';
import { readNativeFileSize } from '@/utils/pluginNetworkBridge';
import { perfMark, perfMeasure } from '@/utils/perfProbe';
import { clonePlainData } from '@/utils/plainDataClone';
import { attempt, attemptAsync, withCleanup, withCleanupAsync } from '@/utils/compilerControlFlow';

type ImportProgressState = {
  active: boolean;
  type: 'mesh' | 'scene' | null;
  label: string;
  detail: string;
  progress: number | null;
};

export type SceneImportReportTone = 'success' | 'warning' | 'error';

export type SceneImportReport = {
  id: number;
  text: string;
  tone: SceneImportReportTone;
  durationMs?: number;
  clickAction?: 'openMeshRepairReport';
};

export type MeshRepairReportEntry = {
  id: string;
  modelName: string;
  report: MeshHealthReport;
};

/** A repair run's progress sink, told also when each model of the run starts. */
export interface ModelsRepairProgressSink extends MeshRepairProgressSink {
  onModelStart?: (modelId: string, index: number, total: number) => void;
}

type MeshRepairReportPresentation = 'default' | 'optimistic';

function repairReportNeedsAttention(report: MeshHealthReport): boolean {
  if (!report.fully_repaired) return true;

  const pre = report.pre;
  const post = report.post;
  return post.vertex_count < pre.vertex_count
    || post.triangle_count < pre.triangle_count
    || post.non_manifold_edges < pre.non_manifold_edges
    || post.boundary_loops < pre.boundary_loops
    || post.inconsistent_edges < pre.inconsistent_edges;
}

type SceneImportPlacementChoice = 'auto_arrange' | 'load_as_is';

export type SceneImportPlacementPrompt = {
  source: string;
  fileName: string;
  modelCount: number;
  offPlateModelCount: number;
};

export type SceneImportHollowingChoice = 'bake' | 'keep_solid';

export type SceneImportHollowingPrompt = {
  source: string;
  fileName: string;
  modelCount: number;
  hollowedModelCount: number;
};

/**
 * Joins a pre-baked cavity to its outer shell as one hollow solid.
 *
 * A slicer that hollows before export (Lychee) ships the outer surface and the
 * cavity as two meshes, so the model alone slices filled. The cavity is stored
 * wound inward, which is what a shell's inner surface needs, making this a
 * concatenation rather than a repair.
 *
 * Positions and index only: every other attribute would have to be invented for
 * the cavity's vertices.
 */
function mergeCavityIntoShell(
  shell: THREE.BufferGeometry,
  cavity: IndexedMeshArrays,
): THREE.BufferGeometry {
  const shellMesh = indexedMeshFromGeometry(shell);
  const shellVertexCount = shellMesh.positions.length / 3;

  const positions = new Float32Array(shellMesh.positions.length + cavity.positions.length);
  positions.set(shellMesh.positions, 0);
  positions.set(cavity.positions, shellMesh.positions.length);
  const index = new Uint32Array(shellMesh.index.length + cavity.index.length);
  index.set(shellMesh.index, 0);
  for (let i = 0; i < cavity.index.length; i++) {
    index[shellMesh.index.length + i] = cavity.index[i] + shellVertexCount;
  }
  return geometryFromIndexedMesh({ positions, index });
}

/**
 * A payload's pre-baked cavity mesh, or `null` when it carries none.
 *
 * The cavity rides in the hollowing modifier as base64 rather than as geometry,
 * so this is also the test for "was this model hollowed before export".
 */
function readPayloadCavity(payload: PluginSceneImportPayload): IndexedMeshArrays | null {
  const hollowing = (payload.meshModifiers as ModelMeshModifiers | undefined)?.hollowing;
  if (!hollowing?.enabled) return null;
  if (!hollowing.cavityPositionsBase64 || !hollowing.cavityPositionCount) return null;

  try {
    const cavity = geometryFromSnapshot({
      sourcePositionsBase64: hollowing.cavityPositionsBase64,
      sourcePositionCount: hollowing.cavityPositionCount,
    });
    return cavity ? indexedMeshFromGeometry(cavity) : null;
  } catch {
    return null;
  }
}

export type MeshRepairConfirmPrompt = {
  fileName: string;
  analysis: MeshAnalysisJson;
  /**
   * Whether the file can be repaired part by part. A plate imports as one model with many
   * components, and repairing it whole returns one verdict for all of them; the parts flow returns
   * a verdict per object instead. Offered only when the import has a file behind it, since the
   * parts flow reads the source.
   */
  canRepairParts: boolean;
};

/** A scene refused because it was saved by a VOXL generation we no longer read. */
export type ObsoleteVoxlScenePrompt = {
  fileName: string;
  detected: 'v1-json' | 'v1-binary';
};

/**
 * A scene written for a printer other than the one selected. Raised on import so
 * the user can switch before the scene is dropped into a machine its beds were
 * not laid out for: the plate pitch comes from the build volume, so a scene
 * packed for another printer lands on the wrong ones, and if that printer is the
 * bigger the plates do not fit here at all.
 */
export type MissingPrinterPluginPrompt = {
  printerName?: string;
  pluginName: string;
};

export type PrinterMismatchPrompt = {
  /** The printer the scene carries, whole, so switching can add it when it is missing here. */
  bundle: VoxlPrinterBundle;
  /** Material profiles the scene references, adopted once its printer is chosen. */
  materials?: unknown[];
  /** The scene names a tank material for models or bodies. */
  sceneUsesMultiTankMaterials?: boolean;
  /** Material mode of the profile selected now, so the dialog can warn about losing it. */
  currentMaterialMode?: string;
  /** The printer's name as the bundle carries it; absent when it has none. */
  recordedName?: string;
  recordedBuildVolumeMm: { width: number; depth: number; height: number };
  /** The selected profile at the moment of the import. */
  currentName: string;
  currentBuildVolumeMm: { width: number; depth: number; height: number };
  /**
   * The installed profile the scene's printer resolves to, or null when this
   * machine has none and switching will add it from the bundle.
   */
  installedProfileId: string | null;
  /** Whether the selected printer is smaller on some axis, so nothing fits as packed. */
  currentIsSmaller: boolean;
  /** Whether the selected printer already has every material the scene references. */
  currentHasRequiredMaterials: boolean;
  /** The plugin that contributes the recorded printer, when it is not installed. */
  missingPlugin?: { id: string; name: string };
  /** Models this import created, so a geometry-only answer can strip their material refs. */
  importedModelIds: string[];
};

type MeshRepairConfirmChoice = 'repair' | 'repair_parts' | 'load_as_is' | 'cancel_import';

type ModelClipboardEntry = {
  sourceId: string;
  name: string;
  fileSizeBytes?: number;
  geometry: GeometryWithBounds;
  transform: ModelTransform;
  color: string;
  polygonCount: number;
  meshModifiers?: ModelMeshModifiers;
  supportClipboard: SupportClipboardPayload | null;
  isSupportGeometry?: boolean;
  linkGroupId?: string;
  materialProfileId?: string;
  materialBaseColor?: string;
  bodyMaterialProfileIds?: Array<string | undefined>;
  bodyColors?: Array<string | undefined>;
};

// ---------------------------------------------------------------------------
// COW chunk-store hooks (Ph0.1 sub-phase C2 / C3)
// ---------------------------------------------------------------------------

/**
 * `ExportManager` is loaded lazily here. It is a heavy module that pulls in the
 * STL exporter, the support stores and the raft geometry generators, and this
 * file is on the app's critical path — a static import would drag all of it into
 * the initial scene bundle for work that is, by construction, deferrable.
 */
async function exportManager() {
  const { ExportManager } = await import('@/features/export/logic/ExportManager');
  return ExportManager;
}

const scheduleIdleTask = (task: () => void, timeout = 500): void => {
  if (typeof window !== 'undefined' && typeof (window as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void;
  }).requestIdleCallback === 'function') {
    (window as unknown as {
      requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => void;
    }).requestIdleCallback(task, { timeout });
    return;
  }
  setTimeout(task, 0);
};

/**
 * Bakes one model's mesh chunk after a finalized geometry mutation.
 *
 * Idle-scheduled so React commits the new geometry to the screen first: the bake
 * is an encode + SHA + zlib-6 over the whole mesh, and the user is looking at
 * the result of the operation that produced it.
 *
 * Failures are logged, never thrown. The geometry SIGNATURE is the authority, so
 * a bake that does not land costs the next autosave tick one lazy re-bake — it
 * can never cause a stale write.
 */
function scheduleModelChunkBake(model: LoadedModel | undefined): void {
  if (!model) return;
  scheduleIdleTask(() => {
    void exportManager()
      .then((manager) => manager.bakeModelGeometryChunk(model))
      .catch((error) => {
        console.warn('[SceneCollection] Mesh chunk bake failed; the next autosave will bake lazily.', error);
      });
  });
}

/**
 * Coalesced sweep over the whole scene: bakes anything not yet in the store and
 * releases anything that has left it.
 *
 * This is deliberately a sweep rather than a hook per entry point. Models arrive
 * from import, both split paths, paste, undo/redo and autosave recovery, and a
 * per-path hook set would need every one of those — and every future one — to
 * remember. The sweep is derived from the model list itself, which is the same
 * reasoning that made the geometry signature preferable to a dirty flag.
 */
let chunkStoreSweepPending = false;
function scheduleChunkStoreSweep(getModels: () => LoadedModel[]): void {
  if (chunkStoreSweepPending) return;
  chunkStoreSweepPending = true;
  scheduleIdleTask(() => {
    chunkStoreSweepPending = false;
    const models = getModels();
    void exportManager()
      .then(async (manager) => {
        manager.retainModelChunks(models.map((m) => m.id));
        for (const model of models) {
          await manager.bakeModelGeometryChunk(model);
        }
      })
      .catch((error) => {
        console.warn('[SceneCollection] Mesh chunk sweep failed; the next autosave will bake lazily.', error);
      });
  }, 1_500);
}


export function useSceneCollectionManager(options?: {
  /**
   * Called when the plate's lock refuses a gesture, so the caller can say so. The
   * plate that refused arrives with it: a refusal can be about a plate that is not
   * the active one (a row for another bed, a drag landing on a locked bed), and
   * saying "the plate" about the wrong bed is worse than saying nothing.
   */
  onBlockedByLock?: (plateId?: string) => void;
}) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();

  // Extensions contributed by installed .dfplugin packages. Empty in the web
  // build, and refreshed after an install or removal in Settings.
  const sideloadedFileTypes = useSyncExternalStore(
    subscribeSideloadedFileTypes,
    getSideloadedFileTypesSnapshot,
    getSideloadedFileTypesSnapshot,
  );

  useEffect(() => {
    void refreshSideloadedContributions();
  }, []);

  type ScenePluginImportEntry = {
    pluginId: string;
    fileType: PluginFileTypeDefinition;
    /** Null for a native-only plugin, which imports on desktop alone. */
    handler: PluginFileTypeHandler | null;
    /** The plugin's Rust importer runs this file type on desktop. */
    native: boolean;
  };

  const getMeshExtension = useCallback((name: string): '.stl' | '.obj' | '.3mf' | '.step' | '.stp' | null => {
    const normalized = name.trim().toLowerCase();
    if (normalized.endsWith('.stl')) return '.stl';
    if (normalized.endsWith('.obj')) return '.obj';
    if (normalized.endsWith('.3mf')) return '.3mf';
    if (normalized.endsWith('.step')) return '.step';
    if (normalized.endsWith('.stp')) return '.stp';
    return null;
  }, []);

  const getSceneExtension = useCallback((name: string): string | null => {
    const normalized = name.trim().toLowerCase();
    if (normalized.endsWith('.voxl')) return '.voxl';
    for (const def of getBuiltinComplexPluginDefinitions()) {
      for (const ft of def.fileTypes ?? []) {
        if (ft.isSceneFile && normalized.endsWith(ft.fileExtension)) {
          return ft.fileExtension;
        }
      }
    }
    for (const fileType of sideloadedFileTypes) {
      if (fileType.isSceneFile && normalized.endsWith(fileType.extension)) {
        return fileType.extension;
      }
    }
    return null;
  }, [sideloadedFileTypes]);

  const scenePluginImportHandlersByExtension = useMemo(() => {
    const handlersByPluginId = new Map(
      getBuiltinComplexPluginFileTypeHandlers().map((entry) => [entry.pluginId, entry.handler]),
    );

    const out = new Map<string, ScenePluginImportEntry>();

    for (const definition of getBuiltinComplexPluginDefinitions()) {
      for (const fileType of definition.fileTypes ?? []) {
        if (!fileType.isSceneFile) continue;

        const extension = fileType.fileExtension.toLowerCase();
        const handler = handlersByPluginId.get(definition.id) ?? null;
        const native = definition.capabilities?.nativeFileType === true;
        if (!handler && !native) continue;

        out.set(extension, {
          pluginId: definition.id,
          fileType,
          handler,
          native,
        });
      }
    }

    // Sideloaded packages register at runtime, so they are appended after the
    // generated entries and never shadow a compiled-in extension.
    for (const fileType of sideloadedFileTypes) {
      if (!fileType.isSceneFile || out.has(fileType.extension)) continue;
      out.set(fileType.extension, {
        pluginId: fileType.pluginId,
        fileType: {
          fileExtension: fileType.extension,
          displayName: fileType.displayName,
          isSceneFile: true,
        },
        handler: createSideloadedFileTypeHandler(fileType),
        native: false,
      });
    }

    return out;
  }, [sideloadedFileTypes]);

  const waitForUiYield = useCallback(
    () => new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    }),
    [],
  );

  const [models, setModels] = useState<LoadedModel[]>([]);
  const modelsRef = useRef<LoadedModel[]>([]);
  /** Every model write goes through here, so the ref is current before React commits. */
  const commitModels = useCallback((update: LoadedModel[] | ((prev: LoadedModel[]) => LoadedModel[])) => {
    const next = typeof update === 'function' ? update(modelsRef.current) : update;
    modelsRef.current = next;
    setModels(next);
  }, []);
  const activeModelIdRef = useRef<string | null>(null);
  const selectedModelIdsRef = useRef<string[]>([]);
  // Whether the most recently loaded .voxl was the chunked 3.1 layout. Read by
  // the import/export manager right after a load to seed the scene's save-format
  // so autosave preserves an old file's format without ever downgrading a 3.1
  // one. Defaults to true (newest) for non-voxl / fresh scenes.
  const lastLoadedVoxlFormatChunkedRef = useRef<boolean>(true);
  useEffect(() => {
    installLiveModelsProvider(() => modelsRef.current);
    return () => installLiveModelsProvider(null);
  }, []);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([]);
  /**
   * The scene's build plates, in cascade order. Deliberately not part of the
   * model-grouping snapshot machinery: a plate is a document fact, not a model
   * state, and undoing a rename is not something the history is for.
   */
  const [plates, setPlates] = useState<ScenePlate[]>(() => [{ id: uuidv4(), name: '' }]);
  /** Which plate is being worked on. */
  const [activePlateId, setActivePlateId] = useState<string>(() => plates[0].id);
  /**
   * Bumped when the plate being worked on is switched deliberately — by clicking a bed or
   * picking one in the Models panel. The view comes along: a plate you picked may be half
   * off screen. A drag that lands a model on another bed sets the active plate without
   * this, because the camera must not jump out from under the drag.
   */
  const [plateViewRunId, setPlateViewRunId] = useState(0);
  const activePlateIdRef = useRef(activePlateId);
  // The refs below mirror the latest render for callbacks that run before the next one.
  // They are written at the start of the commit, ahead of every effect, rather than
  // during render, which the React Compiler refuses (#941).
  useInsertionEffect(() => {
    activePlateIdRef.current = activePlateId;
  });

  const activePlate = plates.find((plate) => plate.id === activePlateId) ?? plates[0];
  /**
   * The active plate's name, which is what the plate widget edits and what a
   * save records as the single-plate shorthand.
   */
  const plateName = activePlate?.name ?? '';
  // `renamePlate` is defined further down, beside the other plate edits, and pushes the history.
  const renamePlateRef = useRef<(plateId: string, name: string) => void>(() => {});
  const setPlateName = useCallback((name: string) => {
    renamePlateRef.current(activePlateIdRef.current, name);
  }, []);
  /**
   * Which plates refuse edits. A lock, not a document field: it is about the
   * session you are working in, so it is not written to the file and it does not
   * travel with the scene. Per plate, because locking one bed says nothing about
   * the next. A ref mirrors it for the guards below, which are stable callbacks
   * and must read the current value rather than the one they closed over.
   */
  const [lockedPlateIds, setLockedPlateIds] = useState<string[]>([]);
  const lockedPlateIdsRef = useRef<string[]>([]);
  useInsertionEffect(() => {
    lockedPlateIdsRef.current = lockedPlateIds;
  });
  const plateLocked = lockedPlateIds.includes(activePlateId);
  const setPlateLocked = useCallback((locked: boolean) => {
    const target = activePlateIdRef.current;
    setLockedPlateIds((prev) => {
      if (locked) return prev.includes(target) ? prev : [...prev, target];
      return prev.filter((id) => id !== target);
    });
  }, []);

  const platesRef = useRef<ScenePlate[]>(plates);
  useInsertionEffect(() => {
    platesRef.current = plates;
  });
  const captureSceneState = useCallback((): SceneState => ({
    models: modelsRef.current,
    activeModelId: activeModelIdRef.current,
    selectedModelIds: selectedModelIdsRef.current,
    plates: platesRef.current,
    activePlateId: activePlateIdRef.current,
    printerProfileId: getActivePrinterProfile()?.id ?? null,
    supportState: getSnapshot(),
  }), []);
  /** Runs `run` as one undo step labelled by what it returns; see `runSceneTransactionWith`. */
  const runSceneTransaction = useCallback(<T,>(
    run: () => Promise<{ result: T; label: MessageDescriptor | null }>,
  ): Promise<T> => runSceneTransactionWith(captureSceneState, waitForUiYield, run), [captureSceneState, waitForUiYield]);
  /**
   * The plate frames, in a ref because the guards and transform writers are
   * declared above them and must read the live ones rather than a stale closure.
   * The rules that read them are plateLayout's; until the frames are computed, a
   * model keeps whatever membership it already had.
   */
  const plateFramesRef = useRef<readonly PlateFrame[]>([]);
  /**
   * The plate a model stands on. A model with no membership is on the scene's
   * first plate, which is what a scene written before plates meant by it.
   */
  const modelPlateId = useCallback(
    (model: LoadedModel) => plateIdForModel({ model, frames: plateFramesRef.current }),
    [],
  );
  /** Whether the plate a model stands on refuses edits. */
  const isModelPlateLocked = useCallback((model: LoadedModel) => {
    const locked = lockedPlateIdsRef.current;
    if (locked.length === 0) return false;
    return locked.includes(modelPlateId(model));
  }, [modelPlateId]);
  /** Whether the plate new work would land on refuses edits. */
  const isActivePlateLocked = useCallback(
    () => lockedPlateIdsRef.current.includes(activePlateIdRef.current),
    [],
  );
  /** Whether one named plate refuses edits. */
  const isPlateLocked = useCallback(
    (plateId: string) => lockedPlateIdsRef.current.includes(plateId),
    [],
  );
  // Told, not shown: the manager has no UI, so a refused gesture reports through this
  // callback and the page decides what that looks like.
  const onBlockedByLockRef = useRef<((plateId?: string) => void) | undefined>(undefined);

  /**
   * The plate whose lock refused a gesture about `model`: the bed it would land on
   * when that one is locked, the one it stands on otherwise. Only called once a
   * guard has already refused, so it always names a bed that really is locked.
   */
  const lockedPlateIdFor = useCallback((model: LoadedModel, landedTransform?: LoadedModel['transform']) => {
    if (landedTransform) {
      const landedPlateId = modelPlateId({ ...model, transform: landedTransform });
      if (isPlateLocked(landedPlateId)) return landedPlateId;
    }
    return modelPlateId(model);
  }, [isPlateLocked, modelPlateId]);
  // An empty plate has no name: deleting the last model, or starting a new scene,
  // clears it, and the widget falls back to its default wording. Scoped to a
  // single-plate scene, so a plate you add and name is not emptied out from under
  // you by the first plate happening to be bare.
  useEffect(() => {
    if (models.length > 0) return;
    if (plates.length > 1) return;
    setPlates((prev) => (prev[0]?.name ? [{ ...prev[0], name: '' }] : prev));
  }, [models.length, plates.length]);

  useInsertionEffect(() => {
    modelsRef.current = models;
    onBlockedByLockRef.current = options?.onBlockedByLock;
    activeModelIdRef.current = activeModelId;
    selectedModelIdsRef.current = selectedModelIds;
  });

  // Keep the COW chunk store in step with the scene (Ph0.1 sub-phase C).
  // Coalesced and idle-scheduled, so a burst of imports or an Auto-Arrange
  // sweeps once. See `scheduleChunkStoreSweep` for why this is a sweep rather
  // than a hook on every model-producing path.
  //
  // The sweep must also run when the scene EMPTIES: the store is keyed by model
  // id, and skipping the empty case retained every deleted model's compressed
  // mesh (~150-200 MB on a loaded scene) for the rest of the session. The first
  // mount is skipped so an empty app does not pay the export module's load.
  const hasHadModelsRef = useRef(false);
  useEffect(() => {
    if (models.length > 0) hasHadModelsRef.current = true;
    else if (!hasHadModelsRef.current) return;
    scheduleChunkStoreSweep(() => modelsRef.current);
  }, [models]);
  const [modelClipboard, setModelClipboard] = useState<ModelClipboardEntry[]>([]);

  useEffect(() => {
    installExtraRetainedGeometries(() => {
      const geometries: THREE.BufferGeometry[] = [];
      for (const entry of modelClipboard) modelGeometries(entry).forEach((geometry) => geometries.push(geometry));
      return geometries;
    });
    return () => installExtraRetainedGeometries(null);
  }, [modelClipboard]);
  const [recentOpenedFiles, setRecentOpenedFiles] = useState<RecentOpenedFileEntry[]>([]);
  const [importProgress, setImportProgress] = useState<ImportProgressState>({
    active: false,
    type: null,
    label: '',
    detail: '',
    progress: null,
  });
  const [sceneImportReport, setSceneImportReport] = useState<SceneImportReport | null>(null);
  const [sceneImportPlacementPrompt, setSceneImportPlacementPrompt] = useState<SceneImportPlacementPrompt | null>(null);
  const [obsoleteVoxlScene, setObsoleteVoxlScene] = useState<ObsoleteVoxlScenePrompt | null>(null);
  const [printerMismatch, setPrinterMismatch] = useState<PrinterMismatchPrompt | null>(null);
  const [missingPrinterPluginPrompt, setMissingPrinterPluginPrompt] = useState<MissingPrinterPluginPrompt | null>(null);
  const [sceneImportHollowingPrompt, setSceneImportHollowingPrompt] = useState<SceneImportHollowingPrompt | null>(null);
  const [meshRepairConfirmPrompt, setMeshRepairConfirmPrompt] = useState<MeshRepairConfirmPrompt | null>(null);
  const [meshRepairReports, setMeshRepairReports] = useState<MeshRepairReportEntry[]>([]);
  // Which models the user repaired here, as opposed to the import pass repairing them at load.
  // Every imported model carries a `nativeRepairReport`, so that field alone cannot say whether the
  // repair menu should offer "Auto-Repair Again" and the report.
  const [manuallyRepairedModelIds, setManuallyRepairedModelIds] = useState<string[]>([]);
  const [meshRepairReportPresentation, setMeshRepairReportPresentation] = useState<MeshRepairReportPresentation>('default');
  const [pendingMeshRepairReports, setPendingMeshRepairReports] = useState<MeshRepairReportEntry[]>([]);
  const sceneImportReportTimeoutRef = useRef<number | null>(null);
  const sceneImportPlacementResolveRef = useRef<((choice: SceneImportPlacementChoice) => void) | null>(null);
  const sceneImportHollowingResolveRef = useRef<((choice: SceneImportHollowingChoice) => void) | null>(null);
  const meshRepairConfirmResolveRef = useRef<((choice: MeshRepairConfirmChoice) => void) | null>(null);
  const missingPrinterPluginResolveRef = useRef<((choice: 'geometry' | 'manage') => void) | null>(null);

  const deferredAccelerationQueueRef = useRef<THREE.BufferGeometry[]>([]);
  const deferredAccelerationProcessingRef = useRef(false);
  // Reasons, not a boolean: the camera and a pointer gesture can each pause this
  // queue, and the first one to resume must not restart it under the other.
  const deferredAccelerationPauseReasonsRef = useRef<Set<string>>(new Set());
  const deferredDisposalQueueRef = useRef<THREE.BufferGeometry[]>([]);
  const deferredDisposalProcessingRef = useRef(false);
  // Count of scheduled-but-unfinished flattening-plane computations (idle
  // callbacks after geometry swaps). Part of hasPendingBackgroundGeometryWork.
  const pendingFlatteningPlanesRef = useRef(0);
  // Models whose AO volume bake is queued or awaiting the native round trip.
  // Part of hasPendingBackgroundGeometryWork.
  const pendingAoBakeRef = useRef(0);
  /** The AO sweep's remaining work, replaced wholesale on every run. */
  const pendingAoQueueRef = useRef<string[]>([]);
  // Geometries with a bake in flight. The attribute lands only when the bake
  // resolves, so without this the queue rebuilt on a later `models` change would
  // send the same mesh a second time — measured as 25 bakes of one mesh in three
  // seconds under a models-change storm, and as the one-second pair on a restored
  // model. Keyed on the geometry, so a repair that swaps in a new one is not
  // skipped.
  const pendingAoGeometriesRef = useRef<Set<THREE.BufferGeometry>>(new Set());
  const trackedGeometriesRef = useRef<Set<THREE.BufferGeometry>>(new Set());

  const tryRevokeObjectUrl = useCallback((url: string) => {
    if (!url) return;
    if (!url.startsWith('blob:')) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore invalid URLs
    }
  }, []);

  const emitSceneImportReport = useCallback((
    text: string,
    tone: SceneImportReportTone = 'success',
    options?: { durationMs?: number; clickAction?: SceneImportReport['clickAction'] },
  ) => {
    const durationMs = options?.durationMs ?? 4200;
    setSceneImportReport({
      id: Date.now(),
      text,
      tone,
      durationMs,
      clickAction: options?.clickAction,
    });

    if (typeof window !== 'undefined') {
      if (sceneImportReportTimeoutRef.current !== null) {
        window.clearTimeout(sceneImportReportTimeoutRef.current);
      }

      sceneImportReportTimeoutRef.current = window.setTimeout(() => {
        setSceneImportReport(null);
        setPendingMeshRepairReports([]);
        sceneImportReportTimeoutRef.current = null;
      }, durationMs);
    }
  }, []);

  const clearSceneImportReport = useCallback(() => {
    setSceneImportReport(null);

    if (typeof window !== 'undefined' && sceneImportReportTimeoutRef.current !== null) {
      window.clearTimeout(sceneImportReportTimeoutRef.current);
      sceneImportReportTimeoutRef.current = null;
    }
  }, []);

  const dismissMeshRepairReports = useCallback(() => {
    setMeshRepairReports([]);
    setMeshRepairReportPresentation('default');
  }, []);

  const dismissObsoleteVoxlScene = useCallback(() => {
    setObsoleteVoxlScene(null);
  }, []);

  /**
   * Answer the printer-mismatch prompt. Switching selects the scene's printer
   * when this machine already has it, and otherwise adds it from the bundle the
   * scene carries, which is the point of shipping it whole.
   */


  const requestMissingPrinterPluginChoice = useCallback(async (
    prompt: MissingPrinterPluginPrompt,
  ): Promise<'geometry' | 'manage'> => {
    if (typeof window === 'undefined') return 'geometry';
    if (missingPrinterPluginResolveRef.current) {
      missingPrinterPluginResolveRef.current('geometry');
      missingPrinterPluginResolveRef.current = null;
    }
    setMissingPrinterPluginPrompt(prompt);
    return await new Promise<'geometry' | 'manage'>((resolve) => {
      missingPrinterPluginResolveRef.current = resolve;
    });
  }, []);

  const resolveMissingPrinterPluginChoice = useCallback((choice: 'geometry' | 'manage') => {
    missingPrinterPluginResolveRef.current?.(choice);
    missingPrinterPluginResolveRef.current = null;
    setMissingPrinterPluginPrompt(null);
  }, []);

  const clearImportedMaterialAssignments = useCallback((modelIds: string[]) => {
    const ids = new Set(modelIds);
    if (ids.size === 0) return;
    commitModels((prev) => prev.map((model) => (
      ids.has(model.id)
        ? {
          ...model,
          color: model.materialBaseColor
            ?? (model.materialProfileId
              || model.bodyMaterialProfileIds?.some(Boolean)
              || model.bodyColors?.some(Boolean)
              ? DEFAULT_MESH_COLOR
              : model.color),
          materialProfileId: undefined,
          materialBaseColor: undefined,
          bodyMaterialProfileIds: undefined,
          bodyColors: undefined,
        }
        : model
    )));
  }, []);

  const remapImportedMaterialReferences = useCallback((modelIds: string[], remap: Map<string, string>) => {
    if (remap.size === 0 || modelIds.length === 0) return;
    const ids = new Set(modelIds);
    commitModels((prev) => prev.map((model) => {
      if (!ids.has(model.id)) return model;
      const materialProfileId = model.materialProfileId
        ? remap.get(model.materialProfileId) ?? model.materialProfileId
        : model.materialProfileId;
      const bodyMaterialProfileIds = model.bodyMaterialProfileIds?.map((id) => (
        id ? remap.get(id) ?? id : id
      ));
      if (materialProfileId === model.materialProfileId
        && bodyMaterialProfileIds === model.bodyMaterialProfileIds) {
        return model;
      }
      return {
        ...model,
        materialProfileId,
        ...(bodyMaterialProfileIds ? { bodyMaterialProfileIds } : {}),
      };
    }));
  }, []);

  const applyBundleTankAssignments = useCallback((
    printerId: string,
    bundle: VoxlPrinterBundle,
    remap: Map<string, string>,
  ) => {
    const sourceTankMaterials = bundle.printer.tankMaterials;
    if (!Array.isArray(sourceTankMaterials) || sourceTankMaterials.length === 0) return;
    const tankMaterials = sourceTankMaterials
      .map((id) => (typeof id === 'string' ? remap.get(id) ?? id : ''))
      .filter((id) => id.length > 0);
    if (tankMaterials.length === 0) return;
    const bundleTankCount = Number(bundle.printer.tankCount);
    updatePrinterProfile(printerId, {
      materialMode: 'multiTank',
      tankCount: Number.isFinite(bundleTankCount)
        ? Math.max(2, Math.round(bundleTankCount))
        : Math.max(2, tankMaterials.length),
      tankMaterials,
    });
  }, []);

  const resolvePrinterMismatch = useCallback((choice: 'switch' | 'keep') => {
    if (!printerMismatch) return;

    // A printer whose plugin is gone cannot be restored from a scene bundle: the
    // app has no definition for its format or material pane. Keep only geometry.
    if (printerMismatch.missingPlugin) {
      clearImportedMaterialAssignments(printerMismatch.importedModelIds);
      setPrinterMismatch(null);
      return;
    }

    if (choice === 'keep') {
      if (!printerMismatch.currentHasRequiredMaterials) {
        clearImportedMaterialAssignments(printerMismatch.importedModelIds);
      }
      setPrinterMismatch(null);
      return;
    }

    const installedId = printerMismatch.installedProfileId;
    // A scene written on an official machine recreates that official profile from
    // the installed preset, not as a custom copy with a blank thumbnail.
    const officialPresetId = printerMismatch.bundle.printer.officialPresetId;
    const resolvedId = installedId
      ?? addPrinterProfileFromPresetIfAvailable(officialPresetId)
      ?? importPrinterBundle(printerMismatch.bundle);
    setActivePrinterProfile(resolvedId);
    const remap = printerMismatch.materials && printerMismatch.materials.length > 0
      ? importSceneMaterials(resolvedId, printerMismatch.materials)
      : new Map<string, string>();
    remapImportedMaterialReferences(printerMismatch.importedModelIds, remap);
    applyBundleTankAssignments(resolvedId, printerMismatch.bundle, remap);
    setPrinterMismatch(null);
  }, [applyBundleTankAssignments, clearImportedMaterialAssignments, printerMismatch, remapImportedMaterialReferences]);

  /**
   * Show the report a model already carries, from its recorded repair.
   *
   * The record lives on the model (`meshDefects.nativeRepairReport`) and survives everything the
   * scene does to it, so a model repaired earlier in the session can still say what was done.
   */
  const openMeshRepairReportForModel = useCallback((modelId: string) => {
    const model = models.find((entry) => entry.id === modelId);
    const report = model?.geometry.meshDefects?.nativeRepairReport;
    if (!model || !report) return;
    // The same dialog a repair just showed: the wins, the follow-up notes and the technical details.
    setMeshRepairReportPresentation('optimistic');
    setMeshRepairReports([{ id: `model-${modelId}`, modelName: model.name, report }]);
  }, [models]);

  const openPendingMeshRepairReports = useCallback(() => {
    if (pendingMeshRepairReports.length === 0) {
      return;
    }
    setMeshRepairReportPresentation('default');
    setMeshRepairReports(pendingMeshRepairReports);
    setPendingMeshRepairReports([]);
    clearSceneImportReport();
  }, [clearSceneImportReport, pendingMeshRepairReports]);

  const resolveSceneImportPlacementPrompt = useCallback((choice: SceneImportPlacementChoice) => {
    const resolve = sceneImportPlacementResolveRef.current;
    sceneImportPlacementResolveRef.current = null;
    setSceneImportPlacementPrompt(null);
    resolve?.(choice);
  }, []);

  const resolveSceneImportHollowingPrompt = useCallback((choice: SceneImportHollowingChoice) => {
    const resolve = sceneImportHollowingResolveRef.current;
    sceneImportHollowingResolveRef.current = null;
    setSceneImportHollowingPrompt(null);
    resolve?.(choice);
  }, []);

  const resolveMeshRepairConfirmPrompt = useCallback((choice: MeshRepairConfirmChoice) => {
    const resolve = meshRepairConfirmResolveRef.current;
    meshRepairConfirmResolveRef.current = null;
    setMeshRepairConfirmPrompt(null);
    resolve?.(choice);
  }, []);

  const requestMeshRepairConfirmation = useCallback(async (
    prompt: MeshRepairConfirmPrompt,
  ): Promise<MeshRepairConfirmChoice> => {
    if (typeof window === 'undefined') return 'repair';

    if (meshRepairConfirmResolveRef.current) {
      // Fail-safe: resolve a stale unresolved prompt so imports never deadlock.
      meshRepairConfirmResolveRef.current('repair');
      meshRepairConfirmResolveRef.current = null;
    }

    setMeshRepairConfirmPrompt(prompt);

    return new Promise<MeshRepairConfirmChoice>((resolve) => {
      meshRepairConfirmResolveRef.current = resolve;
    });
  }, []);

  const requestSceneImportPlacementChoice = useCallback(async (
    prompt: SceneImportPlacementPrompt,
  ): Promise<SceneImportPlacementChoice> => {
    if (typeof window === 'undefined') {
      return 'auto_arrange';
    }

    if (sceneImportPlacementResolveRef.current) {
      // Fail-safe: resolve previous unresolved prompt so imports never deadlock.
      sceneImportPlacementResolveRef.current('load_as_is');
      sceneImportPlacementResolveRef.current = null;
    }

    setSceneImportPlacementPrompt(prompt);

    return await new Promise<SceneImportPlacementChoice>((resolve) => {
      sceneImportPlacementResolveRef.current = resolve;
    });
  }, []);

  const requestSceneImportHollowingChoice = useCallback(async (
    prompt: SceneImportHollowingPrompt,
  ): Promise<SceneImportHollowingChoice> => {
    // Headless: take the file at its word and keep the authored hollow.
    if (typeof window === 'undefined') {
      return 'bake';
    }

    if (sceneImportHollowingResolveRef.current) {
      // Fail-safe: resolve previous unresolved prompt so imports never deadlock.
      sceneImportHollowingResolveRef.current('bake');
      sceneImportHollowingResolveRef.current = null;
    }

    setSceneImportHollowingPrompt(prompt);

    return await new Promise<SceneImportHollowingChoice>((resolve) => {
      sceneImportHollowingResolveRef.current = resolve;
    });
  }, []);

  useEffect(() => {
    return () => {
      if (sceneImportPlacementResolveRef.current) {
        const resolve = sceneImportPlacementResolveRef.current;
        sceneImportPlacementResolveRef.current = null;
        resolve('load_as_is');
      }
      if (sceneImportHollowingResolveRef.current) {
        const resolve = sceneImportHollowingResolveRef.current;
        sceneImportHollowingResolveRef.current = null;
        resolve('bake');
      }
    };
  }, []);

  // Lighting controls (Global)
  const [ambientIntensity, setAmbientIntensity] = useState<number>(DEFAULT_AMBIENT_INTENSITY);
  const [directionalIntensity, setDirectionalIntensity] = useState<number>(DEFAULT_DIRECTIONAL_INTENSITY);
  const [materialRoughness, setMaterialRoughness] = useState<number>(DEFAULT_MATERIAL_ROUGHNESS);
  const [bakedAoIntensity, setBakedAoIntensity] = useState<number>(DEFAULT_BAKED_OCCLUSION_INTENSITY);

  // Geometry prep runs outside React and bakes before a model reaches the scene,
  // so it reads the intensity from the module rather than from this state.
  useEffect(() => {
    setBakedOcclusionIntensity(bakedAoIntensity);
  }, [bakedAoIntensity]);

  // Shader-specific settings (Global)
  const [shaderType, setShaderType] = useState<MeshShaderType>(DEFAULT_SHADER_TYPE);
  // What the Mesh settings tab edits. Deliberately separate from shaderType:
  // the camera dropdown owns what the viewport renders, the settings tab owns
  // which type's options it is showing.
  const [configuredShaderType, setConfiguredShaderType] = useState<MeshShaderType>(DEFAULT_SHADER_TYPE);
  const [matcapVariant, setMatcapVariant] = useState<MatcapVariant>(DEFAULT_MATCAP_VARIANT);
  const [flatUseVertexColors, setFlatUseVertexColors] = useState<boolean>(DEFAULT_FLAT_USE_VERTEX_COLORS);
  const [wireframeThicknessPx, setWireframeThicknessPx] = useState<number>(DEFAULT_WIREFRAME_THICKNESS_PX);
  const [xrayOpacity, setXrayOpacity] = useState<number>(DEFAULT_XRAY_OPACITY);
  const [heatmapMinAngle, setHeatmapMinAngle] = useState<number>(DEFAULT_HEATMAP_MIN_ANGLE);
  const [heatmapMaxAngle, setHeatmapMaxAngle] = useState<number>(DEFAULT_HEATMAP_MAX_ANGLE);
  const [heatmapColors, setHeatmapColors] = useState<string[]>(DEFAULT_HEATMAP_COLORS);
  const [preferredMeshColor, setPreferredMeshColor] = useState<string>(DEFAULT_MESH_COLOR);
  const [hoverTintStrength, setHoverTintStrength] = useState<number>(DEFAULT_HOVER_TINT_STRENGTH);
  const [selectedTintStrength, setSelectedTintStrength] = useState<number>(DEFAULT_SELECTED_TINT_STRENGTH);
  const [storedView3dSettings, setView3dSettingsState] = useState<View3DSettings>(() => DEFAULT_VIEW3D_SETTINGS);
  const profileState = useSyncExternalStore(subscribeToProfileStore, getProfileStoreSnapshot, getProfileStoreServerSnapshot);
  const activePrinterProfile = useMemo(() => getActivePrinterProfile(profileState), [profileState]);
  /**
   * Read at drop time rather than only at render: the follow decision is made inside
   * callbacks with empty dependency lists, so a ref carries the live value.
   */
  const multiPlateSettings = useSyncExternalStore(
    subscribeToMultiPlateSettings,
    getMultiPlateSettingsSnapshot,
    getMultiPlateSettingsServerSnapshot,
  );
  const followLandedPlateRef = useRef(multiPlateSettings.followLandedPlate);
  useInsertionEffect(() => {
    followLandedPlateRef.current = multiPlateSettings.followLandedPlate;
  });
  /** The grid the beds are laid out on, in the shape the cascade reads. */
  const plateOrdering = useMemo<PlateOrdering>(() => plateOrderingFor(multiPlateSettings), [multiPlateSettings]);
  /** Read inside callbacks that must not be rebuilt when the layout changes. */
  const plateOrderingRef = useRef(plateOrdering);
  useInsertionEffect(() => {
    plateOrderingRef.current = plateOrdering;
  });
  /** The ordering the models' positions were last laid out under. */
  const appliedPlateOrderingRef = useRef(plateOrdering);

  const view3dSettings = useMemo(() => {
    if (!activePrinterProfile) {
      // When no printer is selected ("Use without Printer" mode),
      // disable build volume bounds and out-of-bounds warnings by default
      return normalizeView3DSettings({
        ...storedView3dSettings,
        enabled: false,
        showViolationWarning: false,
      });
    }

    return normalizeView3DSettings({
      ...storedView3dSettings,
      widthMm: activePrinterProfile.buildVolumeMm.width,
      depthMm: activePrinterProfile.buildVolumeMm.depth,
      maxZMm: activePrinterProfile.buildVolumeMm.height,
      screenWidthPx: activePrinterProfile.display.resolutionX,
      screenHeightPx: activePrinterProfile.display.resolutionY,
      safetyMarginMm: activePrinterProfile.safetyMarginMm,
    });
  }, [activePrinterProfile, storedView3dSettings]);

  // What a save embeds as the printer this scene was built for: the profile
  // whole, plus the materials that belong to it. Memoized on the store snapshot
  // so an unchanged selection does not re-render the autosave options.
  const voxlPrinterBundle = useMemo(
    () => (activePrinterProfile
      ? toVoxlPrinterBundle(
          activePrinterProfile,
          getMaterialProfilesForPrinter(activePrinterProfile.id, profileState),
        )
      : null),
    [activePrinterProfile, profileState],
  );

  useEffect(() => {
    const persistedAppearance = readMeshAppearanceFromLocalStorage();
    if (persistedAppearance) {
      setShaderType(persistedAppearance.shaderType);
      setConfiguredShaderType(persistedAppearance.configuredShaderType);
      setMatcapVariant(persistedAppearance.matcapVariant);
      setFlatUseVertexColors(persistedAppearance.flatUseVertexColors);
      setAmbientIntensity(persistedAppearance.ambientIntensity);
      setDirectionalIntensity(persistedAppearance.directionalIntensity);
      setMaterialRoughness(persistedAppearance.materialRoughness);
      setBakedAoIntensity(persistedAppearance.bakedAoIntensity);
      setWireframeThicknessPx(persistedAppearance.wireframeThicknessPx);
      setXrayOpacity(persistedAppearance.xrayOpacity);
      setHeatmapMinAngle(persistedAppearance.heatmapMinAngle ?? DEFAULT_HEATMAP_MIN_ANGLE);
      setHeatmapMaxAngle(persistedAppearance.heatmapMaxAngle ?? DEFAULT_HEATMAP_MAX_ANGLE);
      setHeatmapColors(persistedAppearance.heatmapColors ?? DEFAULT_HEATMAP_COLORS);
      setPreferredMeshColor(persistedAppearance.meshColor);
      setHoverTintStrength(persistedAppearance.hoverTintStrength);
      setSelectedTintStrength(persistedAppearance.selectedTintStrength);
    }

    const recentFiles = readRecentOpenedFilesFromLocalStorage();
    setRecentOpenedFiles(recentFiles);
    void deleteRecentOpenedFileBlobs(recentFiles.filter((entry) => entry.sourcePath).map((entry) => entry.id));
    setView3dSettingsState(getSavedView3DSettings());
  }, []);

  // The whole appearance record is persisted whenever any of it changes, so
  // settings survive a reload: the view mode the camera dropdown picks, the
  // type the Mesh tab is configuring, and every parameter either of them edits.
  useEffect(() => {
    writeMeshAppearanceToLocalStorage({
      v: 1,
      shaderType,
      configuredShaderType,
      matcapVariant,
      flatUseVertexColors,
      ambientIntensity,
      directionalIntensity,
      materialRoughness,
      bakedAoIntensity,
      wireframeThicknessPx,
      xrayOpacity,
      heatmapMinAngle,
      heatmapMaxAngle,
      heatmapColors,
      meshColor: preferredMeshColor,
      hoverTintStrength,
      selectedTintStrength,
    });
  }, [
    shaderType,
    configuredShaderType,
    matcapVariant,
    flatUseVertexColors,
    ambientIntensity,
    directionalIntensity,
    materialRoughness,
    bakedAoIntensity,
    wireframeThicknessPx,
    xrayOpacity,
    heatmapMinAngle,
    heatmapMaxAngle,
    heatmapColors,
    preferredMeshColor,
    hoverTintStrength,
    selectedTintStrength,
  ]);

  const setView3dSettings = useCallback((next: View3DSettings) => {
    const normalized = normalizeView3DSettings(next);
    setView3dSettingsState(normalized);
    saveView3DSettings(normalized);
  }, []);

  // Global application mode
  const [mode, setMode] = useState<SupportMode>('prepare');

  /**
   * Every plate's world rect: its cascade offset, and the build volume it holds
   * in world coordinates. Computed once here because the canvas, the placement
   * search and the out-of-bounds check all have to agree about where a plate is,
   * and three separate derivations is how they stop agreeing.
   */
  const plateFrames = useMemo<PlateFrame[]>(() => {
    const { widthMm, depthMm, originMode } = view3dSettings;
    return computePlateFrames({ plates, footprint: { widthMm, depthMm, originMode }, ordering: plateOrdering });
  }, [plateOrdering, plates, view3dSettings]);

  useInsertionEffect(() => {
    plateFramesRef.current = plateFrames;
  });

  /**
   * The frames of `plateList` under the live ordering, for callbacks that read the plates
   * from `platesRef` because they run before the render that refreshes `plateFrames`.
   */
  const liveFramesFor = useCallback((plateList: readonly { id: string }[]): PlateFrame[] => computePlateFrames({
    plates: plateList,
    footprint: {
      widthMm: view3dSettings.widthMm,
      depthMm: view3dSettings.depthMm,
      originMode: view3dSettings.originMode,
    },
    ordering: plateOrderingRef.current,
  }), [view3dSettings.widthMm, view3dSettings.depthMm, view3dSettings.originMode]);

  /**
   * The models, moved with their beds when the grid is re-laid: `relaidPlateShifts` in
   * plateLayout decides how far each one moves, and this applies it to the app's models.
   * A model that stays put keeps its transform object, which is how the support shift
   * knows to skip it.
   */
  const modelsShiftedForRelaidPlates = useCallback((
    before: readonly ScenePlate[],
    after: readonly ScenePlate[],
    models: readonly LoadedModel[],
    options?: PlateRelayoutOptions,
  ): LoadedModel[] => {
    const { widthMm, depthMm, originMode } = view3dSettings;
    const shifts = relaidPlateShifts({
      before,
      after,
      models,
      footprint: { widthMm, depthMm, originMode },
      ordering: plateOrderingRef.current,
      laidOut: options?.laidOut,
      wasOrdering: options?.wasOrdering,
    });
    if (shifts.size === 0) return models as LoadedModel[];

    return models.map((model) => {
      const shift = shifts.get(model.id);
      if (!shift) return model;
      return {
        ...model,
        transform: {
          ...model.transform,
          position: model.transform.position.clone().add(new THREE.Vector3(shift.dxMm, shift.dyMm, 0)),
        },
      };
    });
  }, [view3dSettings]);

  /**
   * Where a plate sits in the world, from its place in the cascade. The first
   * plate is the origin, so a single-plate scene is exactly where it always was.
   */
  const plateOffsetFor = useCallback((plateId: string): { dxMm: number; dyMm: number } => {
    // From the refs, not `plateFrames`: a caller that has just added beds asks in the
    // same tick, before the render that would refresh the memo.
    const frame = plateFrameFor({ frames: liveFramesFor(platesRef.current), plateId });
    return { dxMm: frame?.dxMm ?? 0, dyMm: frame?.dyMm ?? 0 };
  }, [liveFramesFor]);
  /**
   * The offset lookup and the batched bed insert, for callers declared above `addPlates`.
   *
   * A paste that overflows needs both, and it is defined earlier in this hook than the
   * insert is; going through refs keeps the hook's declaration order intact instead of
   * rearranging a thousand lines to satisfy it. `addPlatesRef` is filled in where
   * `addPlates` is declared.
   */
  const plateOffsetForRef = useRef(plateOffsetFor);
  useInsertionEffect(() => {
    plateOffsetForRef.current = plateOffsetFor;
  });
  const addPlatesRef = useRef<(count: number) => {
    plates: ScenePlate[];
    added: ScenePlate[];
    offsets: Map<string, { dxMm: number; dyMm: number }>;
  }>(() => ({ plates: [], added: [], offsets: new Map() }));
  // The footprint the beds were last laid out for; see the layout effect that keeps it.
  const laidOutFootprintRef = useRef<{
    printerId: string | null;
    widthMm: number;
    depthMm: number;
  } | null>(null);

  /** The plate new work goes to: the active one, or the first when it is gone. */
  const activePlateFrame = useMemo(
    () => plateFrameFor({ frames: plateFrames, plateId: activePlateId }),
    [activePlateId, plateFrames],
  );

  /**
   * Where new work goes: the middle of the **active** plate, in world
   * coordinates. The plate's own frame is what the app's rect maths speaks, so
   * the cascade offset is added here and in `isRectInsidePlate` rather than at
   * every caller.
   */
  const defaultImportCenterXY = useMemo(() => {
    const { x, y } = plateCenterFor({ frames: plateFrames, plateId: activePlateId, footprint: view3dSettings });
    return new THREE.Vector2(x, y);
  }, [activePlateId, plateFrames, view3dSettings]);

  type Rect2D = { minX: number; maxX: number; minY: number; maxY: number };

  const intersectsRect = useCallback((a: Rect2D, b: Rect2D) => {
    return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
  }, []);

  /** The active plate's build volume in world coordinates. */
  const activePlateRect = useMemo<Rect2D>(() => {
    if (activePlateFrame) {
      const { minX, maxX, minY, maxY } = activePlateFrame;
      return { minX, maxX, minY, maxY };
    }
    const { minX, maxX, minY, maxY } = plateLocalRect(view3dSettings);
    return { minX, maxX, minY, maxY };
  }, [activePlateFrame, view3dSettings]);

  const isRectInsidePlate = useCallback((rect: Rect2D) => {
    return (
      rect.minX >= activePlateRect.minX
      && rect.maxX <= activePlateRect.maxX
      && rect.minY >= activePlateRect.minY
      && rect.maxY <= activePlateRect.maxY
    );
  }, [activePlateRect]);

  // Projected through the whole rotation: a model tipped on X or Y does not stand
  // on the footprint its unrotated XY size describes.
  const footprintForTransform = useCallback((
    geometry: Pick<GeometryWithBounds, 'geometry' | 'center'>,
    transform: ModelTransform,
  ) => computeProjectedFootprintSize(geometry, transform.rotation, transform.scale), []);

  const buildMeshPlacementOffsets = useCallback((
    center: { x: number; y: number },
    geometry: Pick<GeometryWithBounds, 'geometry' | 'center'>,
    transform: ModelTransform,
  ) => {
    const footprint = footprintForTransform(geometry, transform);
    const meshRect: Rect2D = {
      minX: center.x - (footprint.width * 0.5),
      maxX: center.x + (footprint.width * 0.5),
      minY: center.y - (footprint.depth * 0.5),
      maxY: center.y + (footprint.depth * 0.5),
    };

    return {
      minXOffset: meshRect.minX - center.x,
      maxXOffset: meshRect.maxX - center.x,
      minYOffset: meshRect.minY - center.y,
      maxYOffset: meshRect.maxY - center.y,
      width: Math.max(2, meshRect.maxX - meshRect.minX),
      depth: Math.max(2, meshRect.maxY - meshRect.minY),
    };
  }, [footprintForTransform]);

  /** A model's footprint where it stands, as a world rect. Every bed test starts from it. */
  const modelFootprintRect = useCallback((
    model: Pick<LoadedModel, 'geometry' | 'transform'>,
  ): Rect2D => {
    const placement = buildMeshPlacementOffsets(
      { x: model.transform.position.x, y: model.transform.position.y },
      model.geometry,
      model.transform,
    );

    return {
      minX: model.transform.position.x + placement.minXOffset,
      maxX: model.transform.position.x + placement.maxXOffset,
      minY: model.transform.position.y + placement.minYOffset,
      maxY: model.transform.position.y + placement.maxYOffset,
    };
  }, [buildMeshPlacementOffsets]);

  const isModelFootprintInsidePlate = useCallback((
    model: Pick<LoadedModel, 'geometry' | 'transform'>,
  ) => isRectInsidePlate(modelFootprintRect(model)), [isRectInsidePlate, modelFootprintRect]);

  const findFreeSpotCentersForModels = useCallback((
    incomingModels: Array<Pick<LoadedModel, 'geometry' | 'transform'>>,
    spacingMm = 5,
  ): Array<{ x: number; y: number }> => {
    if (incomingModels.length === 0) return [];

    const centerX = defaultImportCenterXY.x;
    const centerY = defaultImportCenterXY.y;
    const bedFrames = liveFramesFor(platesRef.current);
    // The search runs in world coordinates over the ACTIVE plate's volume, so a
    // model imported onto the second plate lands on the second plate.
    const { minX, maxX, minY, maxY } = activePlateRect;

    const placementOffsets = incomingModels.map((model) => buildMeshPlacementOffsets(
      { x: model.transform.position.x, y: model.transform.position.y },
      model.geometry,
      model.transform,
    ));

    const maxWidth = Math.max(...placementOffsets.map((entry) => entry.width));
    const maxDepth = Math.max(...placementOffsets.map((entry) => entry.depth));
    const stepX = Math.max(4, maxWidth + Math.max(0, spacingMm));
    const stepY = Math.max(4, maxDepth + Math.max(0, spacingMm));

    const blockedRects: Rect2D[] = modelsRef.current
      .filter((model) => model.visible)
      .map((model) => {
        const meshPlacement = buildMeshPlacementOffsets(
          { x: model.transform.position.x, y: model.transform.position.y },
          model.geometry,
          model.transform,
        );

        const meshRect: Rect2D = {
          minX: model.transform.position.x + meshPlacement.minXOffset,
          maxX: model.transform.position.x + meshPlacement.maxXOffset,
          minY: model.transform.position.y + meshPlacement.minYOffset,
          maxY: model.transform.position.y + meshPlacement.maxYOffset,
        };

        const supportBounds = estimateSupportBoundsForModel(model.id);
        if (!supportBounds) {
          return meshRect;
        }

        return {
          minX: Math.min(meshRect.minX, supportBounds.minX),
          maxX: Math.max(meshRect.maxX, supportBounds.maxX),
          minY: Math.min(meshRect.minY, supportBounds.minY),
          maxY: Math.max(meshRect.maxY, supportBounds.maxY),
        };
      });

    const candidateCenters: Array<{ x: number; y: number; distSq: number }> = [];
    const halfSpanX = Math.max(Math.abs(centerX - minX), Math.abs(maxX - centerX));
    const halfSpanY = Math.max(Math.abs(centerY - minY), Math.abs(maxY - centerY));
    const inPlateRingX = Math.ceil(halfSpanX / stepX) + 2;
    const inPlateRingY = Math.ceil(halfSpanY / stepY) + 2;
    const maxInPlateRing = Math.max(inPlateRingX, inPlateRingY);
    const outsideRings = 12;
    const maxRing = maxInPlateRing + outsideRings;

    for (let ring = 0; ring <= maxRing; ring += 1) {
      if (ring === 0) {
        candidateCenters.push({ x: centerX, y: centerY, distSq: 0 });
        continue;
      }

      for (let gx = -ring; gx <= ring; gx += 1) {
        const gyTop = ring;
        const gyBottom = -ring;
        const x = centerX + gx * stepX;

        const yTop = centerY + gyTop * stepY;
        const dxTop = x - centerX;
        const dyTop = yTop - centerY;
        candidateCenters.push({ x, y: yTop, distSq: (dxTop * dxTop) + (dyTop * dyTop) });

        if (gyBottom !== gyTop) {
          const yBottom = centerY + gyBottom * stepY;
          const dxBottom = x - centerX;
          const dyBottom = yBottom - centerY;
          candidateCenters.push({ x, y: yBottom, distSq: (dxBottom * dxBottom) + (dyBottom * dyBottom) });
        }
      }

      for (let gy = -ring + 1; gy <= ring - 1; gy += 1) {
        const gxRight = ring;
        const gxLeft = -ring;
        const y = centerY + gy * stepY;

        const xRight = centerX + gxRight * stepX;
        const dxRight = xRight - centerX;
        const dyRight = y - centerY;
        candidateCenters.push({ x: xRight, y, distSq: (dxRight * dxRight) + (dyRight * dyRight) });

        if (gxLeft !== gxRight) {
          const xLeft = centerX + gxLeft * stepX;
          const dxLeft = xLeft - centerX;
          const dyLeft = y - centerY;
          candidateCenters.push({ x: xLeft, y, distSq: (dxLeft * dxLeft) + (dyLeft * dyLeft) });
        }
      }
    }

    candidateCenters.sort((a, b) => a.distSq - b.distSq);

    const assignedCenters: Array<{ x: number; y: number }> = incomingModels.map((_, entryIndex) => {
      const placement = placementOffsets[entryIndex];

      const makeRectAt = (x: number, y: number): Rect2D => ({
        minX: x + placement.minXOffset,
        maxX: x + placement.maxXOffset,
        minY: y + placement.minYOffset,
        maxY: y + placement.maxYOffset,
      });

      // Larger than a bed, it fits on none of them, and the column beside the plates sits
      // metres out of view. Centred on the bed being worked on, it is on screen, flagged as
      // out of bounds, and one scale away from fitting.
      if (placement.width > maxX - minX || placement.depth > maxY - minY) {
        return { x: centerX, y: centerY };
      }

      for (const candidate of candidateCenters) {
        const rect = makeRectAt(candidate.x, candidate.y);
        if (!isRectInsidePlate(rect)) continue;
        if (blockedRects.some((blocked) => intersectsRect(rect, blocked))) continue;
        blockedRects.push(rect);
        return { x: candidate.x, y: candidate.y };
      }

      // Then the scene's other beds, in cascade order, each checked in its own frame. A paste has
      // always filled the beds that exist before adding one; an import used to give up after the
      // active plate and set the model down beside the plates.
      for (const bedRect of bedFrames) {
        if (bedRect.id === activePlateIdRef.current) continue;
        const fitsBed = (rect: Rect2D) => (
          rect.minX >= bedRect.minX && rect.maxX <= bedRect.maxX
          && rect.minY >= bedRect.minY && rect.maxY <= bedRect.maxY
        );

        for (const candidate of candidateCenters) {
          const rect = makeRectAt(candidate.x, candidate.y);
          if (!fitsBed(rect)) continue;
          if (blockedRects.some((blocked) => intersectsRect(rect, blocked))) continue;
          blockedRects.push(rect);
          return { x: candidate.x, y: candidate.y };
        }
      }

      const fallbackX = centerX + (maxRing + 2 + blockedRects.length) * stepX;
      const fallbackY = centerY;
      blockedRects.push({
        minX: fallbackX + placement.minXOffset,
        maxX: fallbackX + placement.maxXOffset,
        minY: fallbackY + placement.minYOffset,
        maxY: fallbackY + placement.maxYOffset,
      });
      return { x: fallbackX, y: fallbackY };
    });

    return assignedCenters;
  }, [activePlateRect, buildMeshPlacementOffsets, defaultImportCenterXY.x, defaultImportCenterXY.y, estimateSupportBoundsForModel, intersectsRect, isRectInsidePlate, liveFramesFor]);

  /** A recorded setting change, written back so the layout effects see nothing to redo. */
  const applySceneSetting = useCallback((setting: SceneSettingChange, direction: HistoryDirection) => {
    if (setting.kind === 'buildVolume') {
      const target = direction === 'undo' ? setting.before : setting.after;
      const profile = getProfileStoreSnapshot().printerProfiles.find((entry) => entry.id === setting.profileId);
      if (!profile) return;
      laidOutFootprintRef.current = { printerId: setting.profileId, widthMm: target.widthMm, depthMm: target.depthMm };
      updatePrinterProfile(setting.profileId, {
        buildVolumeMm: { ...profile.buildVolumeMm, width: target.widthMm, depth: target.depthMm },
      });
      return;
    }
    const target = direction === 'undo' ? setting.before : setting.after;
    appliedPlateOrderingRef.current = target;
    saveMultiPlateSettings({ plateOrdering: target.mode, fixedPlateColumns: target.columns });
  }, []);

  /** Writes one side of a scene step. A step's mirror is applied before this, by the handler. */
  const applySceneDelta = useCallback((delta: SceneDelta, direction: HistoryDirection) => {
    const undo = direction === 'undo';
    if (delta.modifiers) {
      storeModelMeshModifiers(
        delta.modifiers.modelId,
        cloneMeshModifiersForHistory(undo ? delta.modifiers.before : delta.modifiers.after),
      );
      clearPreparedGeometryCacheForModel(delta.modifiers.modelId);
    }
    if (delta.setting) applySceneSetting(delta.setting, direction);

    // A colour change also repaints the vertex colours, and the geometry is shared with the
    // step rather than copied, so the colour being restored has to be painted back.
    for (const change of delta.changed) {
      const fields = undo ? change.before : change.after;
      if (fields.color === undefined) continue;
      const model = modelsRef.current.find((entry) => entry.id === change.id);
      if (model) paintModelBaseColor({ ...model, ...fields }, fields.color);
    }
    const nextModels = applyModelDelta(modelsRef.current, delta, direction);
    commitModels(nextModels);

    if (delta.selection) {
      const selection = undo ? delta.selection.before : delta.selection.after;
      setActiveModelId(selection.activeModelId);
      setSelectedModelIds([...selection.selectedModelIds]);
    }

    // The printer is part of the scene: the beds are spaced by its build volume, so an entry
    // taken under one printer and undone under another would put every model back against
    // frames that never applied to it. The layout memory moves with it, or restoring a
    // step would look like a printer switch to the effect that shifts models with their
    // beds.
    if (delta.printer) {
      const printerId = undo ? delta.printer.before : delta.printer.after;
      if (printerId && printerId !== (getActivePrinterProfile()?.id ?? null)) {
        setActivePrinterProfile(printerId);
      }
      const restoredPrinter = printerId
        ? getProfileStoreSnapshot().printerProfiles.find((profile) => profile.id === printerId)
        : undefined;
      if (printerId && restoredPrinter) {
        laidOutFootprintRef.current = {
          printerId,
          widthMm: restoredPrinter.buildVolumeMm.width,
          depthMm: restoredPrinter.buildVolumeMm.depth,
        };
      }
    }

    // Beds come back with which one was being worked on, falling back to the first when
    // that plate is one of the ones that went.
    if (delta.plates) {
      const side = undo ? delta.plates.before : delta.plates.after;
      const plates = side.plates.map((plate) => ({ ...plate }));
      const active = side.activePlateId;
      setPlates(plates);
      setActivePlateId((prev) => (active && plates.some((plate) => plate.id === active)
        ? active
        : (plates[0]?.id ?? prev)));
    }

    // Supports cannot outlive the models that own them: an empty scene has none.
    if (nextModels.length === 0) {
      resetStore();
      return;
    }
    if (delta.support) {
      clearSupportSelection();
      applySupportEntityChanges(delta.support, direction);
    }
    for (const move of delta.supportMoves ?? []) {
      // Undo puts the supports back where they were; redo moves them again.
      if (undo) transformSupportsForModel(move.modelId, move.to, move.from);
      else transformSupportsForModel(move.modelId, move.from, move.to);
    }
  }, [applySceneSetting, commitModels]);

  const pushSceneSnapshotHistory = useCallback((before: SceneSnapshot, after: SceneSnapshot, description?: MessageDescriptor, modelId?: string, supportMoves?: SupportTransformMove[]): string => {
    const delta = diffSceneStates(before, after);
    if (supportMoves && supportMoves.length > 0) delta.supportMoves = supportMoves;
    const modifierRecord = before.modifierRecord ?? after.modifierRecord;
    if (modifierRecord) {
      delta.modifiers = {
        modelId: modifierRecord.modelId,
        before: before.modifierRecord?.modifiers,
        after: after.modifierRecord?.modifiers,
      };
    }
    return pushSceneDelta(delta, description, modelId);
  }, []);

  const cloneGeometryWithBounds = useCallback((source: GeometryWithBounds, options?: { accelerate?: boolean; shared?: boolean }): GeometryWithBounds => {
    if (options?.shared) {
      const sharedSourceKey = String(source.geometry.userData?.resinVolumeSourceKey ?? source.geometry.uuid);
      source.geometry.userData = {
        ...source.geometry.userData,
        resinVolumeSourceKey: sharedSourceKey,
      };

      return {
        geometry: source.geometry,
        bbox: source.bbox.clone(),
        center: source.center.clone(),
        size: source.size.clone(),
        flatteningPlanes: source.flatteningPlanes.map((plane) => ({
          ...plane,
          vertices: plane.vertices.map((vertex) => vertex.clone()),
          normal: plane.normal.clone(),
          center: plane.center.clone(),
        })),
        meshDefects: source.meshDefects,
        // A duplicate shares the source's vertex data, so it shares the edge
        // overlay derived from it. Leaving this out made every duplicated model
        // look like it had never been edged: the idle edge pass rebuilt the
        // overlay for each copy, which is O(triangles) and blocked the main
        // thread for most of a second on an 8-model duplicate.
        ...(source.edgeGeometry ? { edgeGeometry: source.edgeGeometry } : {}),
        ...(source.displayGeometry ? { displayGeometry: source.displayGeometry } : {}),
      };
    }

    const sourceVolumeKey = String(source.geometry.userData?.resinVolumeSourceKey ?? source.geometry.uuid);
    source.geometry.userData = {
      ...source.geometry.userData,
      resinVolumeSourceKey: sourceVolumeKey,
    };

    const clonedGeometry = source.geometry.clone();
    clonedGeometry.userData = {
      ...clonedGeometry.userData,
      resinVolumeSourceKey: sourceVolumeKey,
    };

    if (options?.accelerate ?? true) {
      accelerateGeometry(clonedGeometry);
    }
    // The display mesh only draws (no BVH), and a clone may be edited on its own, so
    // it gets its own copy — its AO included — rather than a stale share.
    const clonedDisplay = source.displayGeometry?.clone();

    return {
      geometry: clonedGeometry,
      ...(clonedDisplay ? { displayGeometry: clonedDisplay } : {}),
      bbox: source.bbox.clone(),
      center: source.center.clone(),
      size: source.size.clone(),
      flatteningPlanes: source.flatteningPlanes.map((plane) => ({
        ...plane,
        vertices: plane.vertices.map((vertex) => vertex.clone()),
        normal: plane.normal.clone(),
        center: plane.center.clone(),
      })),
      meshDefects: source.meshDefects,
    };
  }, []);

  const processDeferredAccelerationQueue = useCallback(() => {
    if (deferredAccelerationProcessingRef.current) return;
    if (deferredAccelerationPauseReasonsRef.current.size > 0) return;
    if (deferredAccelerationQueueRef.current.length === 0) return;

    deferredAccelerationProcessingRef.current = true;

    const scheduleNext = (cb: () => void) => scheduleWhenIdle(cb, 120);

    const step = () => {
      if (deferredAccelerationPauseReasonsRef.current.size > 0) {
        deferredAccelerationProcessingRef.current = false;
        return;
      }

      const geometry = deferredAccelerationQueueRef.current.shift();
      if (!geometry) {
        deferredAccelerationProcessingRef.current = false;
        return;
      }

      accelerateGeometry(geometry);

      if (deferredAccelerationQueueRef.current.length === 0) {
        deferredAccelerationProcessingRef.current = false;
        return;
      }

      scheduleNext(step);
    };

    scheduleNext(step);
  }, []);

  const deferAccelerateGeometry = useCallback((entries: GeometryWithBounds[]) => {
    if (entries.length === 0) return;

    deferredAccelerationQueueRef.current.push(...entries.map((entry) => entry.geometry));
    processDeferredAccelerationQueue();
  }, [processDeferredAccelerationQueue]);

  const setBackgroundGeometryWorkPaused = useCallback((paused: boolean, reason = 'camera') => {
    const reasons = deferredAccelerationPauseReasonsRef.current;
    if (paused) reasons.add(reason);
    else reasons.delete(reason);
    if (reasons.size === 0) {
      processDeferredAccelerationQueue();
    }
  }, [processDeferredAccelerationQueue]);

  /**
   * True while deferred post-swap geometry work (BVH acceleration builds,
   * deferred geometry disposals, flattening-plane computation, AO bakes) is
   * queued or
   * running. Lets the UI keep a blocking "finalizing" indicator visible
   * until the app is genuinely responsive again after a large geometry swap
   * — the swap itself resolves long before this work drains.
   */
  const hasPendingBackgroundGeometryWork = useCallback(() => (
    deferredAccelerationQueueRef.current.length > 0
    || deferredAccelerationProcessingRef.current
    || deferredDisposalQueueRef.current.length > 0
    || deferredDisposalProcessingRef.current
    || pendingFlatteningPlanesRef.current > 0
    || pendingAoBakeRef.current > 0
    || pendingAoQueueRef.current.length > 0
    || hasDisplayGeometryInFlight()
  ), []);

  const processDeferredDisposalQueue = useCallback(() => {
    if (deferredDisposalProcessingRef.current) return;
    if (deferredDisposalQueueRef.current.length === 0) return;

    deferredDisposalProcessingRef.current = true;

    const scheduleNext = (cb: () => void) => scheduleWhenIdle(cb, 120);

    const step = () => {
      const geometry = deferredDisposalQueueRef.current.shift();
      if (!geometry) {
        deferredDisposalProcessingRef.current = false;
        return;
      }

      try {
        disposeGeometryBVH(geometry);
      } catch {
        // ignore disposal failures
      }
      try {
        geometry.dispose();
      } catch {
        // ignore disposal failures
      }

      if (deferredDisposalQueueRef.current.length === 0) {
        deferredDisposalProcessingRef.current = false;
        return;
      }

      scheduleNext(step);
    };

    scheduleNext(step);
  }, []);

  const deferDisposeGeometries = useCallback((geometries: THREE.BufferGeometry[]) => {
    if (geometries.length === 0) return;

    deferredDisposalQueueRef.current.push(...geometries);
    processDeferredDisposalQueue();
  }, [processDeferredDisposalQueue]);

  const trackRecentOpenedFiles = useCallback((
    files: File[],
    kind: RecentOpenedFileKind,
    options?: { sourcePaths?: Array<string | null | undefined>; fileSizes?: Array<number | undefined> },
  ) => {
    if (files.length === 0) return;

    setRecentOpenedFiles((prev) => {
      const next = [...prev];
      const removedBlobIds: string[] = [];
      const now = Date.now();

      files.forEach((file, index) => {
        const name = file.name?.trim();
        if (!name) return;

        const sourcePath = (typeof options?.sourcePaths?.[index] === 'string' && options.sourcePaths[index]!.trim().length > 0
          ? options.sourcePaths[index]!.trim()
          : filePathOf(file));

        // Use the resolved on-disk file size (for path-backed files whose
        // File.size is 0) when available, falling back to the File API size.
        const sizeBytes = options?.fileSizes?.[index] ?? (Number.isFinite(file.size) && file.size > 0 ? file.size : undefined);

        // When a concrete sourcePath is known, use it as the primary dedup key,
        // ignoring sizeBytes. This prevents duplicates when Ctrl+S re-saves the
        // file with an updated thumbnail (changing its size), and ensures mesh
        // files backed by a disk path can be re-opened via the Rust sideload.
        const matchBySourcePath = sourcePath != null;

        const isMatchingEntry = (entry: RecentOpenedFileEntry): boolean => {
          if (entry.kind !== kind || entry.name !== name) return false;
          if (matchBySourcePath) {
            return (entry.sourcePath ?? null) === sourcePath;
          }
          return entry.sizeBytes === sizeBytes
            && (kind !== 'scene' || (entry.sourcePath ?? null) === (sourcePath ?? null));
        };

        const matches = next.filter(isMatchingEntry);

        const existingId = matches.length > 0 ? matches[matches.length - 1].id : uuidv4();
        const duplicateIds = matches.slice(0, -1).map((entry) => entry.id);

        if (matches.length > 0) {
          for (let i = next.length - 1; i >= 0; i -= 1) {
            if (isMatchingEntry(next[i])) {
              next.splice(i, 1);
            }
          }
        }

        if (duplicateIds.length > 0) {
          removedBlobIds.push(...duplicateIds);
        }

        const entry: RecentOpenedFileEntry = {
          id: existingId,
          name,
          kind,
          sourcePath,
          sizeBytes,
          openedAt: now + index,
        };

        next.push(entry);
        if (sourcePath) void deleteRecentOpenedFileBlobs([entry.id]);
        else void putRecentOpenedFileBlob(entry, file);
      });

      const overflowCount = Math.max(0, next.length - RECENT_OPENED_FILES_LIMIT);
      const overflow = overflowCount > 0
        ? next.slice(0, overflowCount).map((entry) => entry.id)
        : [];
      const trimmed = overflowCount > 0
        ? next.slice(overflowCount)
        : next;

      writeRecentOpenedFilesToLocalStorage(trimmed);

      if (overflow.length > 0 || removedBlobIds.length > 0) {
        void deleteRecentOpenedFileBlobs([...removedBlobIds, ...overflow]);
      }

      return trimmed;
    });
  }, []);

  // Active model derived state — meshModifiers are hydrated from the
  // external store so model objects never carry the heavy base64 payloads.
  const activeModel = useMemo(() => {
    const model = models.find(m => m.id === activeModelId) || null;
    if (!model) return null;
    const storedModifiers = getStoredMeshModifiers(model.id);
    if (!storedModifiers) return model;
    return { ...model, meshModifiers: storedModifiers };
  }, [models, activeModelId]);

  useEffect(() => {
    const modelIdSet = new Set(models.map((m) => m.id));
    setSelectedModelIds((prev) => prev.filter((id) => modelIdSet.has(id)));
    if (activeModelId && !modelIdSet.has(activeModelId)) {
      setActiveModelId(null);
    }
  }, [activeModelId, models]);

  const selectModel = useCallback((id: string, mode: 'single' | 'toggle' | 'add' = 'single') => {
    // The lock's whole point: nothing on a locked plate can be selected. Guarded at
    // the gesture rather than at the setter, because the internal writers (import,
    // duplicate, split) call the setter directly and must keep working.
    const lockedTarget = modelsRef.current.find((model) => model.id === id);
    if (lockedTarget && isModelPlateLocked(lockedTarget)) {
      onBlockedByLockRef.current?.(lockedPlateIdFor(lockedTarget));
      return;
    }
    setActiveModelId(id);

    setSelectedModelIds((prev) => {
      if (mode === 'single') return [id];
      if (mode === 'add') {
        return prev.includes(id) ? prev : [...prev, id];
      }
      return prev.includes(id) ? prev.filter((sid) => sid !== id) : [...prev, id];
    });
  }, []);

  // Locking a plate drops any selection with it: the models are no longer
  // selectable, so a selection left standing would have the panels acting on models
  // the plate refuses to touch.
  useEffect(() => {
    if (!plateLocked) return;
    setSelectedModelIds((prev) => (prev.length > 0 ? [] : prev));
  }, [plateLocked]);

  const clearModelSelection = useCallback(() => {
    setSelectedModelIds((prev) => (prev.length > 0 ? [] : prev));
    setActiveModelId((prev) => (prev !== null ? null : prev));
  }, []);

  // Clear support selection when switching away from support mode
  useEffect(() => {
    if (mode !== 'support') {
      clearSupportSelection();
    }
  }, [mode]);

  // File handling - support multiple files
  const loadFilesUntracked = useCallback(async (filesInput: FileList | File[]) => {
    // One door for every way a mesh arrives — picker, drop, the panel's plus — so the
    // lock is enforced here rather than at each of them. New meshes land on the
    // active plate, so that is the plate whose lock matters.
    if (isActivePlateLocked()) {
      onBlockedByLockRef.current?.(activePlateIdRef.current);
      return;
    }
    const files = Array.from(filesInput).filter((file) => getMeshExtension(file.name) !== null);

    if (files.length === 0) {
      return;
    }

    setImportProgress({
      active: true,
      type: 'mesh',
      label: importLabelLoadingMesh(files.length, _),
      detail: files.length > 1 ? importDetailPreparing(0, files.length, _) : importDetailPreparingGeometry(_),
      progress: null,
    });

    await waitForUiYield();

    // Collect on-disk file paths so recent-file entries can re-open via the
    // Rust sideload (which reads directly from disk) instead of restoring from
    // the empty IndexedDB blob created by createPathBackedStlFile. Also resolve
    // the real file size for path-backed files (file.size is 0 for those).
    const meshSourcePaths: Array<string | undefined> = [];
    const meshFileSizes: Array<number | undefined> = [];
    for (const f of files) {
      const fp = (f as File & { filePath?: string }).filePath;
      meshSourcePaths.push(fp);
      if (fp && f.size === 0) {
        // Path-backed STL — read the actual file size from disk.
        const realSize = await readNativeFileSize(fp).catch(() => null);
        meshFileSizes.push(realSize ?? undefined);
      } else {
        meshFileSizes.push(f.size > 0 ? f.size : undefined);
      }
    }
    trackRecentOpenedFiles(files, 'mesh', { sourcePaths: meshSourcePaths, fileSizes: meshFileSizes });

    let preferredMeshColor = DEFAULT_MESH_COLOR;
    if (typeof window !== 'undefined') {
      const outcome = attempt(() => {
        const savedAppearance = readMeshAppearanceFromLocalStorage();
        if (savedAppearance?.meshColor) preferredMeshColor = savedAppearance.meshColor;
      });
      if (!outcome.ok) { 
      }
    }

    const stagedNewModels: LoadedModel[] = [];

    /**
     * Puts a model on a bed of its own when the search could not seat it on one.
     *
     * The search fills the beds the scene has, and its last resort is a column beside the plates,
     * which is where an over-sized model used to end up. A paste adds a bed for an overflow copy
     * instead, and an import does the same here. A model larger than a bed has nowhere to go
     * either way and keeps the search's fallback.
     */
    const seatModelOnNewBedIfNeeded = (
      model: LoadedModel,
      assignedCenter: { x: number; y: number } | undefined,
    ): void => {
      if (!assignedCenter) return;

      const insideAnyBed = liveFramesFor(platesRef.current).some((frame) => (
        assignedCenter.x >= frame.minX && assignedCenter.x <= frame.maxX
        && assignedCenter.y >= frame.minY && assignedCenter.y <= frame.maxY
      ));
      if (insideAnyBed) return;

      const placement = buildMeshPlacementOffsets(
        { x: model.transform.position.x, y: model.transform.position.y },
        model.geometry,
        model.transform,
      );
      if (placement.width > view3dSettings.widthMm || placement.depth > view3dSettings.depthMm) return;

      const reserved = addPlatesRef.current(1);
      const plate = reserved.added[0];
      if (!plate) return;

      const { dxMm, dyMm } = reserved.offsets.get(plate.id) ?? { dxMm: 0, dyMm: 0 };
      const { centerX: localCenterX, centerY: localCenterY } = plateLocalRect(view3dSettings);
      model.transform.position.set(localCenterX + dxMm, localCenterY + dyMm, model.transform.position.z);
      model.plateId = plate.id;
    };
    const repairReports: MeshRepairReportEntry[] = [];
    const hadActiveModelAtStart = Boolean(activeModelIdRef.current);
    let firstLoadedModelId: string | null = null;
    // One heavy-repair prompt at a time: a second prompt would answer the open one.
    let repairPromptTurn: Promise<unknown> = Promise.resolve();
    const confirmHeavyRepairInTurn = (prompt: MeshRepairConfirmPrompt) => {
      const answer = repairPromptTurn.then(() => requestMeshRepairConfirmation(prompt));
      repairPromptTurn = answer.catch(() => undefined);
      return answer;
    };

    type BuiltMeshImport =
      | { kind: '3mf'; url: string; merged: GeometryWithBounds; splitBodies: GeometryWithBounds[] }
      | { kind: 'mesh'; url: string; geom: GeometryWithBounds };

    return withCleanupAsync(async () => {
      // Files load several at a time and are placed afterwards, in file order.
      const built: Array<BuiltMeshImport | null> = files.map(() => null);
      const progressByIndex = files.map(() => 0);
      let finished = 0;
      /** Batch progress in percent once file `i` has come `fraction` of its way; never moves back. */
      const batchProgress = (i: number, fraction: number): number | null => {
        if (files.length === 1) return null;
        progressByIndex[i] = Math.max(progressByIndex[i], fraction);
        return Math.round((progressByIndex.reduce((sum, value) => sum + value, 0) / files.length) * 100);
      };

      await runWithConcurrency(
        [...files.keys()],
        // An unread size counts as huge, so that batch loads one file at a time, as before.
        computeImportBatchConcurrency(files.length, meshFileSizes.map((size) => size ?? Number.POSITIVE_INFINITY)),
        async (i) => {
          const file = files[i];
          const url = URL.createObjectURL(file);

          setImportProgress({
            active: true,
            type: 'mesh',
            label: importLabelLoadingMesh(files.length, _),
            detail: files.length > 1
              ? importDetailIndexedFile(i + 1, files.length, file.name, _)
              : importDetailLoadingFile(file.name, _),
            progress: batchProgress(i, 0),
          });

          console.log(`[SceneCollection] Loading ${file.name}... (${(file.size / 1_000_000).toFixed(0)} MB)`);

          const outcome = await attemptAsync(async () => {
            console.log(`[SceneCollection] Loading ${file.name}...`);

            // Shared loading options for all mesh types
            const importDefaults = getSavedImportDefaultsSettings();
            const loadOptions = {
              nativeProcessingMode: importDefaults.autoRepair ? 'auto' : 'none',
              filePath: (file as File & { filePath?: string }).filePath,
              stepTolerance: STEP_QUALITY_TOLERANCE[importDefaults.stepQuality],
              onNativeProcessingStage: (stage: keyof typeof MESH_IMPORT_STAGE_PROGRESS) => {
                const progress = batchProgress(i, MESH_IMPORT_STAGE_PROGRESS[stage]);
                if (stage === 'repairing') {
                  setImportProgress({
                    active: true,
                    type: 'mesh',
                    label: importLabelAutoRepairing(files.length, _),
                    detail: files.length > 1
                      ? importDetailIndexedFile(i + 1, files.length, file.name, _)
                      : importDetailAutoRepairingFile(file.name, _),
                    progress,
                  });
                  return;
                }

                if (stage === 'analyzing') {
                  setImportProgress({
                    active: true,
                    type: 'mesh',
                    label: importLabelInspecting(files.length, _),
                    detail: files.length > 1
                      ? importDetailIndexedFile(i + 1, files.length, file.name, _)
                      : importDetailInspectingFile(file.name, _),
                    progress,
                  });
                  return;
                }

                if (stage === 'classifying') {
                  setImportProgress({
                    active: true,
                    type: 'mesh',
                    label: importLabelClassifying(files.length, _),
                    detail: files.length > 1
                      ? importDetailIndexedFile(i + 1, files.length, file.name, _)
                      : importDetailClassifyingFile(file.name, _),
                    progress,
                  });
                }
              },
              onConfirmHeavyRepair: async (analysis: MeshAnalysisJson) => {
                const choice = await confirmHeavyRepairInTurn({
                  fileName: file.name,
                  analysis,
                  canRepairParts: Boolean((file as File & { filePath?: string }).filePath),
                });
                if (choice === 'cancel_import') {
                  throw new Error('MESH_IMPORT_CANCELLED_BY_USER');
                }
                if (choice === 'repair_parts') {
                  setImportProgress({
                    active: true,
                    type: 'mesh',
                    label: importLabelAutoRepairing(files.length, _),
                    detail: files.length > 1
                      ? importDetailIndexedFile(i + 1, files.length, file.name, _)
                      : importDetailAutoRepairingFile(file.name, _),
                    progress: batchProgress(i, 0),
                  });
                  return 'repair_parts';
                }
                if (choice === 'repair') {
                  setImportProgress({
                    active: true,
                    type: 'mesh',
                    label: importLabelAutoRepairing(files.length, _),
                    detail: files.length > 1
                      ? importDetailIndexedFile(i + 1, files.length, file.name, _)
                      : importDetailAutoRepairingFile(file.name, _),
                    progress: batchProgress(i, 0),
                  });
                }
                return choice === 'load_as_is' ? 'skip' : choice;
              },
            } satisfies ProcessGeometryOptions;

            if (file.name.toLowerCase().endsWith('.3mf')) {
              // Use the merged+split loader: returns a single merged geometry
              // (preserving body positions) and pre-processed individual bodies
              // for instant "Split to Bodies".
              const { merged, splitBodies } = await load3mfGeometryMergedWithSplitData(url, loadOptions);
              built[i] = { kind: '3mf', url, merged, splitBodies };
            } else {
              built[i] = { kind: 'mesh', url, geom: await loadMeshGeometry(url, file.name, loadOptions) };
            }
          });
          if (!outcome.ok) {
            const err = outcome.error;
            const message = err instanceof Error ? err.message : String(err);
            if (message === 'MESH_IMPORT_CANCELLED_BY_USER') {
              console.log(`[SceneCollection] Import cancelled for ${file.name}`);
            } else {
              console.error(`Failed to load ${file.name}`, err);
              // A STEP has no renderer fallback, and its refusal names the face that
              // failed, so the reason has to reach the user instead of the console.
              const meshExtension = getMeshExtension(file.name);
              if (meshExtension === '.step' || meshExtension === '.stp') {
                emitSceneImportReport(reportMeshImportFailed(file.name, message, _), 'error', { durationMs: 8000 });
              }
            }
            URL.revokeObjectURL(url);
          }

          finished += 1;
          setImportProgress({
            active: true,
            type: 'mesh',
            label: importLabelLoadingMesh(files.length, _),
            detail: files.length > 1
              ? importDetailProcessedCount(finished, files.length, _)
              : importDetailFinalizingModel(_),
            progress: batchProgress(i, 1),
          });
        },
      );

      for (const [i, file] of files.entries()) {
        const entry = built[i];
        if (!entry) continue;
        const { url } = entry;
        const outcome = attempt(() => {
          const multiTankImportDefault = resolveMultiTankImportDefault();
          const color = preferredMeshColor;

          if (entry.kind === '3mf') {
            const { merged, splitBodies } = entry;

            const bbox = merged.bbox;
            const center = merged.center;
            const initialZ = center.z - bbox.min.z;

            const model: LoadedModel = {
              id: uuidv4(),
              name: file.name,
              fileUrl: url,
              fileSizeBytes: file.size,
              sourcePath: (file as File & { filePath?: string }).filePath,
              // Imported meshes land on the plate being worked on, which is also
              // the plate the placement search above was run against.
              plateId: activePlateIdRef.current,
              geometry: merged,
              splitBodies: splitBodies.length > 1 ? splitBodies : undefined,
              transform: {
                position: new THREE.Vector3(defaultImportCenterXY.x, defaultImportCenterXY.y, initialZ),
                rotation: new THREE.Euler(0, 0, 0),
                scale: new THREE.Vector3(1, 1, 1),
              },
              visible: true,
              color: multiTankImportDefault?.materialColor ?? color,
              ...(multiTankImportDefault
                ? {
                  materialProfileId: multiTankImportDefault.materialProfileId,
                  materialBaseColor: color,
                  // Each body starts in Tank 1 too, so every body names a material.
                  ...(splitBodies.length > 1
                    ? {
                      bodyMaterialProfileIds: splitBodies.map(() => multiTankImportDefault.materialProfileId),
                      bodyColors: splitBodies.map(() => multiTankImportDefault.materialColor),
                    }
                    : {}),
                }
                : {}),
              polygonCount: merged.nativePreview?.originalTriangleCount
                ?? countTriangles(merged.geometry),
            };

            const assignedCenter = findFreeSpotCentersForModels([...stagedNewModels, model], 5).at(-1);
            if (assignedCenter) {
              model.transform.position.set(assignedCenter.x, assignedCenter.y, model.transform.position.z);
            }
            seatModelOnNewBedIfNeeded(model, assignedCenter);

            stagedNewModels.push(model);
            if (!firstLoadedModelId) firstLoadedModelId = model.id;
            commitModels((prev) => [...prev, model]);

            if (merged.meshDefects?.nativeRepairReport) {
              repairReports.push({
                id: model.id,
                modelName: file.name,
                report: merged.meshDefects.nativeRepairReport,
              });
            }
          } else {
            const { geom } = entry;
            const bbox = geom.bbox;
            const center = geom.center;
            const initialZ = center.z - bbox.min.z;

            const model: LoadedModel = {
              id: uuidv4(),
              name: file.name,
              fileUrl: url,
              fileSizeBytes: file.size,
              sourcePath: (file as File & { filePath?: string }).filePath,
              plateId: activePlateIdRef.current,
              geometry: geom,
              transform: {
                position: new THREE.Vector3(defaultImportCenterXY.x, defaultImportCenterXY.y, initialZ),
                rotation: new THREE.Euler(0, 0, 0),
                scale: new THREE.Vector3(1, 1, 1),
              },
              visible: true,
              color: multiTankImportDefault?.materialColor ?? color,
              ...(multiTankImportDefault
                ? {
                  materialProfileId: multiTankImportDefault.materialProfileId,
                  materialBaseColor: color,
                }
                : {}),
              polygonCount: geom.nativePreview?.originalTriangleCount
                ?? countTriangles(geom.geometry),
            };

            const assignedCenter = findFreeSpotCentersForModels([...stagedNewModels, model], 5).at(-1);
            if (assignedCenter) {
              model.transform.position.set(assignedCenter.x, assignedCenter.y, model.transform.position.z);
            }
            seatModelOnNewBedIfNeeded(model, assignedCenter);

            stagedNewModels.push(model);
            if (!firstLoadedModelId) firstLoadedModelId = model.id;
            commitModels((prev) => [...prev, model]);

            if (geom.meshDefects?.nativeRepairReport) {
              repairReports.push({
                id: model.id,
                modelName: file.name,
                report: geom.meshDefects.nativeRepairReport,
              });
            }
          }
        });
        if (!outcome.ok) {
          console.error(`Failed to load ${file.name}`, outcome.error);
          URL.revokeObjectURL(url);
        }
      }

      if (firstLoadedModelId) {
        const importedIds = stagedNewModels.map((model) => model.id);

        if (importedIds.length > 1) {
          // For multi-file mesh imports, select all imported models so tinting and
          // immediate transform actions apply uniformly.
          setActiveModelId(importedIds[0]);
          setSelectedModelIds(importedIds);
        } else if (!hadActiveModelAtStart) {
          // Preserve prior single-file behavior when plate was empty.
          setActiveModelId(firstLoadedModelId);
          setSelectedModelIds([firstLoadedModelId]);
        }

        if (repairReports.length > 0) {
          const attentionReports = repairReports.filter(({ report }) => repairReportNeedsAttention(report));
          if (attentionReports.length > 0) {
            const anyResidual = attentionReports.some(({ report }) => !report.fully_repaired);
            setPendingMeshRepairReports(attentionReports);
            emitSceneImportReport(
              reportAutoRepaired(_),
              anyResidual ? 'warning' : 'success',
              { durationMs: 10_000, clickAction: 'openMeshRepairReport' },
            );
          } else {
            setPendingMeshRepairReports([]);
          }
        }
      }
    }, () => {
      setImportProgress({
        active: false,
        type: null,
        label: '',
        detail: '',
        progress: null,
      });
    });
  }, [_, buildMeshPlacementOffsets, defaultImportCenterXY.x, defaultImportCenterXY.y, emitSceneImportReport, findFreeSpotCentersForModels, getMeshExtension, isActivePlateLocked, liveFramesFor, requestMeshRepairConfirmation, trackRecentOpenedFiles, view3dSettings, waitForUiYield]);

  /** Imports meshes as one undo step, named after what arrived. */
  const loadFiles = useCallback((filesInput: FileList | File[]) => runSceneTransaction(async () => {
    const known = new Set(modelsRef.current.map((model) => model.id));
    await loadFilesUntracked(filesInput);
    const imported = modelsRef.current.filter((model) => !known.has(model.id));
    let label: MessageDescriptor | null = null;
    if (imported.length === 1) label = importModelLabel(imported[0].name);
    else if (imported.length > 1) label = importModelsLabel(imported.length);
    return { result: undefined, label };
  }), [loadFilesUntracked, runSceneTransaction]);

  const onFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const files = Array.from(e.target.files);
      void loadFiles(files);
      e.target.value = ''; // Reset input
    }
  }, [loadFiles]);

  // Model Management
  // Updates a model's transform without running the support-transform pipeline
  // or pushing history. Callers that need supports moved must do that themselves
  // (e.g. mirror, which reflects supports about the model bbox center via
  // `transformSupportsForModel` rather than through a delta-matrix).
  const setModelTransformRaw = useCallback((id: string, transform: ModelTransform) => {
    // Resolved before the state update rather than inside it: a setter is not a
    // place for a side effect, and the active plate is a second piece of state.
    const current = modelsRef.current.find((m) => m.id === id);
    if (current) {
      const plateId = plateIdForModel({ model: { ...current, transform }, frames: plateFramesRef.current });
      if (plateId && plateId !== current.plateId && followLandedPlateRef.current) {
        setActivePlateId((active) => (active === plateId ? active : plateId));
      }
    }

    commitModels((prev) => prev.map((m) => {
      if (m.id !== id) return m;
      // Membership follows the model: it stands on whichever plate it now does.
      return withPlateMembership({ model: { ...m, transform }, frames: plateFramesRef.current });
    }));
  }, []);

  const updateModelTransform = useCallback((
    id: string,
    transform: ModelTransform,
    previousTransformOverride?: ModelTransform,
    options?: {
      /**
       * The plate this move lands on, when the caller made it in the same step. The
       * plate list this render still holds does not include a bed created moments
       * ago, so resolving the position against it would put the model on the old
       * plate and leave the new one empty.
       */
      landedPlateId?: string;
    },
  ) => {
    // Every move lands here — drag, gizmo, the transform panel, the nudge hotkeys —
    // so a locked plate refuses them all at the one place that writes a transform.
    //
    // Both beds are checked: the one the model leaves, and the one it would land on. A model
    // dragged from an unlocked bed onto a locked one is refused there, and refusing the write
    // leaves it where it started.
    const currentModel = modelsRef.current.find((m) => m.id === id);
    if (currentModel && (
      isModelPlateLocked(currentModel)
      || isModelPlateLocked({ ...currentModel, transform })
    )) {
      onBlockedByLockRef.current?.(lockedPlateIdFor(currentModel, transform));
      return {
        updated: false,
        supportsChanged: false,
        kickstandsChanged: false,
        supportLocalFramePreserved: false,
      };
    }
    if (!currentModel) {
      return {
        updated: false,
        supportsChanged: false,
        kickstandsChanged: false,
        supportLocalFramePreserved: false,
      };
    }

    if (previousTransformOverride && modelsRef.current.length === 1) {
      reassignAllSupportModelIds(id);
    }

    const beforeTransform = previousTransformOverride ?? currentModel.transform;
    if (transformsEqual(beforeTransform, transform)) {
      return {
        updated: false,
        supportsChanged: false,
        kickstandsChanged: false,
        supportLocalFramePreserved: false,
      };
    }

    const deltaRotationEqual = Math.abs(beforeTransform.rotation.x - transform.rotation.x) <= 1e-8
      && Math.abs(beforeTransform.rotation.y - transform.rotation.y) <= 1e-8
      && Math.abs(beforeTransform.rotation.z - transform.rotation.z) <= 1e-8
      && beforeTransform.rotation.order === transform.rotation.order;
    const deltaScaleEqual = Math.abs(beforeTransform.scale.x - transform.scale.x) <= 1e-8
      && Math.abs(beforeTransform.scale.y - transform.scale.y) <= 1e-8
      && Math.abs(beforeTransform.scale.z - transform.scale.z) <= 1e-8;
    /**
     * A pure XY translation moves the world support data and the model frame by
     * the same delta, so the supports' model-local coordinates are unchanged.
     * Z is not rigid (roots stay on the plate) and rotation/scale move the
     * contacts relative to the frame, so both must re-merge.
     */
    const supportLocalFramePreserved = deltaRotationEqual
      && deltaScaleEqual
      && Math.abs(beforeTransform.position.z - transform.position.z) <= 1e-8;

    let supportsChanged = false;
    let kickstandsChanged = false;

    let transformCommit = {
      supportsChanged: false,
      kickstandsChanged: false,
    };

    if (previousTransformOverride && modelsRef.current.length === 1) {
      transformCommit = transformAllSupportsForSingleModel(beforeTransform, transform);
    } else {
      transformCommit = transformSupportsForModel(id, beforeTransform, transform);
    }

    supportsChanged = supportsChanged || transformCommit.supportsChanged;
    kickstandsChanged = kickstandsChanged || transformCommit.kickstandsChanged;

    const updateMap = new Map<string, ModelTransform>();
    updateMap.set(id, transform);

    if (currentModel.linkGroupId) {
      const linkGroupId = currentModel.linkGroupId;
      const deltaPos = transform.position.clone().sub(beforeTransform.position);
      const deltaRotX = transform.rotation.x - beforeTransform.rotation.x;
      const deltaRotY = transform.rotation.y - beforeTransform.rotation.y;
      const deltaRotZ = transform.rotation.z - beforeTransform.rotation.z;
      const deltaScale = transform.scale.clone().sub(beforeTransform.scale);

      const peerModels = modelsRef.current.filter((m) => m.linkGroupId === linkGroupId && m.id !== id);
      for (const peer of peerModels) {
        const peerBefore = peer.transform;
        const peerNextPos = peerBefore.position.clone().add(deltaPos);
        const peerNextRot = eulerFromGlobalEuler({
          x: peerBefore.rotation.x + deltaRotX,
          y: peerBefore.rotation.y + deltaRotY,
          z: peerBefore.rotation.z + deltaRotZ,
        });
        const peerNextScale = peerBefore.scale.clone().add(deltaScale);
        const peerNextTransform: ModelTransform = {
          position: peerNextPos,
          rotation: peerNextRot,
          scale: peerNextScale,
        };
        updateMap.set(peer.id, peerNextTransform);

        const peerCommit = transformSupportsForModel(peer.id, peerBefore, peerNextTransform);
        supportsChanged = supportsChanged || peerCommit.supportsChanged;
        kickstandsChanged = kickstandsChanged || peerCommit.kickstandsChanged;
      }
    }

    // Which plate the moved models land on, resolved before the state update: a
    // setter is not a place for a side effect, and the active plate is state too.
    const landedPlateIds = new Set<string>();
    for (const model of modelsRef.current) {
      const nextTransform = updateMap.get(model.id);
      if (!nextTransform) continue;
      const plateId = plateIdForModel({ model: { ...model, transform: nextTransform }, frames: plateFramesRef.current });
      if (plateId) landedPlateIds.add(plateId);
    }
    // A drag that lands on another bed makes that bed the one you are working on,
    // which the Multi-Plate setting can turn off.
    const followedPlateId = followedPlateIdForMove({
      followLandedPlate: followLandedPlateRef.current,
      explicitPlateId: options?.landedPlateId,
      landedPlateIds,
    });

    commitModels(prev => prev.map(m => {
      const nextTransform = updateMap.get(m.id);
      if (!nextTransform) return m;
      // Membership follows the model: it stands on whichever plate it now does.
      return withPlateMembership({
        model: { ...m, transform: nextTransform },
        frames: plateFramesRef.current,
        landedPlateId: options?.landedPlateId,
      });
    }));

    if (followedPlateId && activePlateIdRef.current !== followedPlateId) {
      setActivePlateId(followedPlateId);
      // The drop brings the view with it, the way picking a bed does. The drop, not
      // the pointer moving: the camera must not jump out from under the drag.
      setPlateViewRunId((id) => id + 1);
    }

    return {
      updated: true,
      supportsChanged,
      kickstandsChanged,
      supportLocalFramePreserved,
    };
  }, []);

  const commitModelTransformHistory = useCallback((
    id: string,
    beforeTransform: ModelTransform,
    afterTransform: ModelTransform,
    description?: MessageDescriptor,
    supportSnapshotOptions?: TransformHistorySupportSnapshotOptions & {
      /**
       * Set when the same gesture created the plate the model landed on. The bed
       * is then part of this step, so one undo takes the model back and the empty
       * bed with it rather than leaving it behind.
       */
      plateSpawn?: { platesBefore: ScenePlate[]; activePlateIdBefore: string };
    },
  ) => {
    if (transformsEqual(beforeTransform, afterTransform)) return false;

    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;

    const targetModel = currentModels.find((m) => m.id === id);
    if (!targetModel) return false;

    const linkGroupId = targetModel.linkGroupId;
    const deltaPos = afterTransform.position.clone().sub(beforeTransform.position);
    const deltaRotX = afterTransform.rotation.x - beforeTransform.rotation.x;
    const deltaRotY = afterTransform.rotation.y - beforeTransform.rotation.y;
    const deltaRotZ = afterTransform.rotation.z - beforeTransform.rotation.z;
    const deltaScale = afterTransform.scale.clone().sub(beforeTransform.scale);

    const beforeModels = currentModels.map((m) => {
      if (m.id === id) {
        return { ...m, transform: cloneTransform(beforeTransform) };
      }
      if (linkGroupId && m.linkGroupId === linkGroupId) {
        const peerBeforePos = m.transform.position.clone().sub(deltaPos);
        const peerBeforeRot = eulerFromGlobalEuler({
          x: m.transform.rotation.x - deltaRotX,
          y: m.transform.rotation.y - deltaRotY,
          z: m.transform.rotation.z - deltaRotZ,
        });
        const peerBeforeScale = m.transform.scale.clone().sub(deltaScale);
        return {
          ...m,
          transform: { position: peerBeforePos, rotation: peerBeforeRot, scale: peerBeforeScale },
        };
      }
      return m;
    });

    const afterModels = currentModels.map((m) => {
      if (m.id === id) {
        return { ...m, transform: cloneTransform(afterTransform) };
      }
      return m;
    });

    // A transform moves supports by the same delta as the model; the store already
    // holds them at the "after" position, so the undo step only needs the two
    // transforms. An explicit support state (a caller that also changed support
    // content) still takes the snapshot path.
    const includeSupportByOption = supportSnapshotOptions?.includeSupportState === true
      || !!supportSnapshotOptions?.supportBefore
      || !!supportSnapshotOptions?.supportAfter;
    const supportMoves: SupportTransformMove[] = [];
    if (!includeSupportByOption) {
      const supportStateNow = getSnapshot();
      if (hasSupportsForModel(id, supportStateNow)) {
        supportMoves.push({ modelId: id, from: beforeTransform, to: afterTransform });
      }
      for (const model of beforeModels) {
        if (model.id === id) continue;
        const current = currentModels.find((candidate) => candidate.id === model.id);
        if (!current || transformsEqual(model.transform, current.transform)) continue;
        if (!hasSupportsForModel(model.id, supportStateNow)) continue;
        supportMoves.push({ modelId: model.id, from: model.transform, to: current.transform });
      }
    }

    const spawn = supportSnapshotOptions?.plateSpawn;
    const before = captureSceneSnapshot(beforeModels, currentActiveModelId, currentSelectedModelIds, {
      includeSupportState: includeSupportByOption,
      supportStateOverride: supportSnapshotOptions?.supportBefore,
      ...(spawn ? { plates: spawn.platesBefore, activePlateId: spawn.activePlateIdBefore } : {}),
    });
    const after = captureSceneSnapshot(afterModels, currentActiveModelId, currentSelectedModelIds, {
      includeSupportState: includeSupportByOption,
      supportStateOverride: supportSnapshotOptions?.supportAfter,
      ...(spawn ? { plates: platesRef.current, activePlateId: activePlateIdRef.current } : {}),
    });
    const targetModelName = targetModel.name ?? id;
    pushSceneSnapshotHistory(before, after, description ?? transformModelLabel(targetModelName), undefined, supportMoves);
    return true;
  }, [pushSceneSnapshotHistory]);

  const commitModelTransformsHistory = useCallback((
    beforeTransforms: Array<{ id: string; transform: ModelTransform }>,
    description?: MessageDescriptor,
    supportSnapshotOptions?: TransformHistorySupportSnapshotOptions,
  ) => {
    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;
    const beforeTransformMap = new Map(beforeTransforms.map((entry) => [entry.id, entry.transform]));
    const changedIds = currentModels
      .filter((model) => {
        const beforeTransform = beforeTransformMap.get(model.id);
        return beforeTransform && !transformsEqual(beforeTransform, model.transform);
      })
      .map((model) => model.id);
    if (changedIds.length === 0) return false;

    const beforeModels = currentModels.map((model) => {
      const beforeTransform = beforeTransformMap.get(model.id);
      return beforeTransform
        ? { ...model, transform: cloneTransform(beforeTransform) }
        : model;
    });
    const includeSupportByOption = supportSnapshotOptions?.includeSupportState === true
      || !!supportSnapshotOptions?.supportBefore
      || !!supportSnapshotOptions?.supportAfter;
    const supportMoves: SupportTransformMove[] = [];
    if (!includeSupportByOption) {
      const supportStateNow = getSnapshot();
      for (const model of currentModels) {
        const beforeTransform = beforeTransformMap.get(model.id);
        if (!beforeTransform || transformsEqual(beforeTransform, model.transform)) continue;
        if (!hasSupportsForModel(model.id, supportStateNow)) continue;
        supportMoves.push({ modelId: model.id, from: beforeTransform, to: model.transform });
      }
    }

    const before = captureSceneSnapshot(beforeModels, currentActiveModelId, currentSelectedModelIds, {
      includeSupportState: includeSupportByOption,
      supportStateOverride: supportSnapshotOptions?.supportBefore,
    });
    const after = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds, {
      includeSupportState: includeSupportByOption,
      supportStateOverride: supportSnapshotOptions?.supportAfter,
    });
    pushSceneSnapshotHistory(before, after, description ?? transformModelsLabel(beforeTransforms.length), undefined, supportMoves);
    return true;
  }, [pushSceneSnapshotHistory]);

  const updateModelTransforms = useCallback((
    updates: Array<{ id: string; transform: ModelTransform; autoLift?: boolean; liftRestoreMm?: number | null }>,
    options?: {
      pushHistory?: boolean;
      /**
       * Set when the same action added the plates these models land on. The beds are
       * then part of this step, so one undo takes the models back and the beds with
       * them rather than leaving empty beds behind.
       */
      platesBefore?: { plates: ScenePlate[]; activePlateId: string };
      /** The beds as they stand after the addition. Defaults to the hook's own list. */
      platesAfter?: { plates: ScenePlate[]; activePlateId: string };
    },
  ) => {
    const lockedMove = updates.find((update) => {
      const model = modelsRef.current.find((candidate) => candidate.id === update.id);
      if (!model) return false;
      // The bed it is leaving, and the bed it would land on: a model dragged onto a locked bed is
      // refused there, even though the bed it came from takes edits. Refusing the commit leaves
      // the model where it started, which is what the drag should have done.
      if (isModelPlateLocked(model)) return true;
      return isModelPlateLocked({ ...model, transform: update.transform });
    });
    if (lockedMove) {
      // Say so: a transform that silently does nothing reads as a broken tool.
      const refused = modelsRef.current.find((candidate) => candidate.id === lockedMove.id);
      onBlockedByLockRef.current?.(refused ? lockedPlateIdFor(refused, lockedMove.transform) : undefined);
      return {
        updated: false,
        supportsChanged: false,
        kickstandsChanged: false,
        supportLocalFramePreserved: false,
      };
    }
    if (updates.length === 0) {
      return {
        updated: false,
        supportsChanged: false,
        kickstandsChanged: false,
        supportLocalFramePreserved: false,
      };
    }

    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;

    const updateMap = new Map<string, ModelTransform>();
    const autoLiftMap = new Map<string, boolean>();
    const liftRestoreMap = new Map<string, number | null>();
    updates.forEach((entry) => {
      updateMap.set(entry.id, entry.transform);
      if (entry.autoLift !== undefined) autoLiftMap.set(entry.id, entry.autoLift);
      if (entry.liftRestoreMm !== undefined) liftRestoreMap.set(entry.id, entry.liftRestoreMm);
    });

    updates.forEach((entry) => {
      const model = currentModels.find((m) => m.id === entry.id);
      if (model?.linkGroupId) {
        const beforeTransform = model.transform;
        const transform = entry.transform;
        const deltaPos = transform.position.clone().sub(beforeTransform.position);
        const deltaRotX = transform.rotation.x - beforeTransform.rotation.x;
        const deltaRotY = transform.rotation.y - beforeTransform.rotation.y;
        const deltaRotZ = transform.rotation.z - beforeTransform.rotation.z;
        const deltaScale = transform.scale.clone().sub(beforeTransform.scale);

        const peers = currentModels.filter((m) => m.linkGroupId === model.linkGroupId && m.id !== entry.id);
        for (const peer of peers) {
          if (!updateMap.has(peer.id)) {
            const peerBefore = peer.transform;
            const peerNextPos = peerBefore.position.clone().add(deltaPos);
            const peerNextRot = eulerFromGlobalEuler({
              x: peerBefore.rotation.x + deltaRotX,
              y: peerBefore.rotation.y + deltaRotY,
              z: peerBefore.rotation.z + deltaRotZ,
            });
            const peerNextScale = peerBefore.scale.clone().add(deltaScale);
            updateMap.set(peer.id, {
              position: peerNextPos,
              rotation: peerNextRot,
              scale: peerNextScale,
            });
          }
        }
      }
    });

    const supportStateBefore = getSnapshot();
    const allUpdatedIds = Array.from(updateMap.keys());
    const includeSupportHistory = allUpdatedIds.some((id) => hasSupportsForModel(id, supportStateBefore));

    const shouldPushHistory = options?.pushHistory !== false;
    const platesBefore = options?.platesBefore;
    const before = shouldPushHistory
      ? captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds, {
          includeSupportState: includeSupportHistory,
          supportStateOverride: includeSupportHistory ? supportStateBefore : undefined,
          ...(platesBefore ? { plates: platesBefore.plates, activePlateId: platesBefore.activePlateId } : {}),
        })
      : null;

    let supportsChanged = false;
    let kickstandsChanged = false;
    let updated = false;
    let supportLocalFramePreserved = true;
    const perfStoreStart = perfMark();
    updateMap.forEach((nextTransform, id) => {
      const currentModel = currentModels.find((model) => model.id === id);
      if (!currentModel) return;
      const nextAutoLift = autoLiftMap.get(id);
      const autoLiftChanged = nextAutoLift !== undefined && currentModel.autoLift !== nextAutoLift;
      const nextRestore = liftRestoreMap.get(id);
      const restoreChanged = nextRestore !== undefined
        && (currentModel.liftRestoreMm ?? null) !== nextRestore;
      if (transformsEqual(currentModel.transform, nextTransform)) {
        if (autoLiftChanged || restoreChanged) updated = true;
        return;
      }
      const before = currentModel.transform;
      if (Math.abs(before.rotation.x - nextTransform.rotation.x) > 1e-8
        || Math.abs(before.rotation.y - nextTransform.rotation.y) > 1e-8
        || Math.abs(before.rotation.z - nextTransform.rotation.z) > 1e-8
        || before.rotation.order !== nextTransform.rotation.order
        || Math.abs(before.scale.x - nextTransform.scale.x) > 1e-8
        || Math.abs(before.scale.y - nextTransform.scale.y) > 1e-8
        || Math.abs(before.scale.z - nextTransform.scale.z) > 1e-8
        || Math.abs(before.position.z - nextTransform.position.z) > 1e-8) {
        supportLocalFramePreserved = false;
      }
      const commit = transformSupportsForModel(id, before, nextTransform);
      supportsChanged = supportsChanged || commit.supportsChanged;
      kickstandsChanged = kickstandsChanged || commit.kickstandsChanged;
      updated = true;
    });

    perfMeasure('store:transform', perfStoreStart);

    if (!updated) {
      return {
        updated: false,
        supportsChanged,
        kickstandsChanged,
        supportLocalFramePreserved: false,
      };
    }

    const nextModels = currentModels.map((m) => {
      const nextTransform = updateMap.get(m.id);
      const nextAutoLift = autoLiftMap.get(m.id);
      const nextRestore = liftRestoreMap.get(m.id);
      if (!nextTransform && nextAutoLift === undefined && nextRestore === undefined) return m;
      const nextModel = {
        ...m,
        ...(nextTransform ? { transform: nextTransform } : {}),
        ...(nextAutoLift !== undefined ? { autoLift: nextAutoLift } : {}),
        ...(nextRestore !== undefined
          ? { liftRestoreMm: nextRestore === null ? undefined : nextRestore }
          : {}),
      };
      // Membership follows the model, folded into the same update so a drag does
      // not cost a second render.
      return withPlateMembership({ model: nextModel, frames: plateFramesRef.current });
    });

    // Follow the moved set when it lands wholly on one plate, which is a drag of one or a
    // few models onto another bed. The Multi-Plate setting can turn the following off.
    const movedPlateIds = new Set(
      nextModels
        .filter((model) => updateMap.has(model.id) && model.plateId)
        .map((model) => model.plateId as string),
    );
    const followedPlateId = followedPlateIdForMove({
      followLandedPlate: followLandedPlateRef.current,
      landedPlateIds: movedPlateIds,
    });
    if (followedPlateId && activePlateIdRef.current !== followedPlateId) {
      setActivePlateId(followedPlateId);
      // A drag that lands on another bed makes that bed the one you are on, and the view
      // comes with it — after the drop, never during it, which is why this is the commit
      // rather than the pointer moving.
      setPlateViewRunId((id) => id + 1);
    }

    commitModels(nextModels);

    if (shouldPushHistory && before) {
      const supportStateAfter = includeSupportHistory ? getSnapshot() : undefined;
      const after = captureSceneSnapshot(nextModels, currentActiveModelId, currentSelectedModelIds, {
        includeSupportState: includeSupportHistory,
        supportStateOverride: supportStateAfter,
        ...(platesBefore
          ? {
              plates: options?.platesAfter?.plates ?? platesRef.current,
              activePlateId: options?.platesAfter?.activePlateId ?? activePlateIdRef.current,
            }
          : {}),
      });
      pushSceneSnapshotHistory(before, after, transformModelsLabel(updates.length));
    }

    return {
      updated,
      supportsChanged,
      kickstandsChanged,
      supportLocalFramePreserved,
    };
  }, [pushSceneSnapshotHistory]);

  const replaceModelGeometry = useCallback((
    id: string,
    nextBufferGeometry: THREE.BufferGeometry,
    historyDescription: MessageDescriptor,
    options?: {
      includeSupportState?: boolean;
      deferPostProcessing?: boolean;
      meshModifiersAfter?: ModelMeshModifiers | null;
      meshModifiersBefore?: ModelMeshModifiers | null;
      /** Lands with the geometry, in the same update and history step. */
      transformAfter?: ModelTransform;
      /**
       * Records a history step whose before-state differs from the live scene: a tool
       * that previewed its change on the model (Mirror) passes the state from before it.
       */
      historyBefore?: { transform?: ModelTransform; supportState?: SupportState };
      /**
       * The new mesh's display mesh, when the operation has it already (Mirror). It
       * lands with the mesh, so no frame draws the model without its AO.
       */
      displayGeometry?: THREE.BufferGeometry;
    },
  ) => {
    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;
    const target = currentModels.find((m) => m.id === id);
    if (!target) return false;

    if (!nextBufferGeometry.boundingBox) nextBufferGeometry.computeBoundingBox();
    const bbox = nextBufferGeometry.boundingBox
      ? nextBufferGeometry.boundingBox.clone()
      : new THREE.Box3();
    const center = bbox.getCenter(new THREE.Vector3());
    const size = bbox.getSize(new THREE.Vector3());

    // Rebuild the edge overlay for the swapped geometry, but only when the model
    // had one — i.e. when the user has the overlay enabled (`buildModelEdgeGeometry`
    // is never called otherwise, so presence is the enable signal).
    const nextEdgeGeometry = target.geometry.edgeGeometry
      ? buildModelEdgeGeometry(nextBufferGeometry)
      : undefined;

    const nextGeometry: GeometryWithBounds = {
      geometry: nextBufferGeometry,
      bbox,
      center,
      size,
      flatteningPlanes: target.geometry.flatteningPlanes,
      ...(nextEdgeGeometry ? { edgeGeometry: nextEdgeGeometry } : {}),
    };
    if (options?.displayGeometry) {
      settleDisplayGeometry(nextBufferGeometry, options.displayGeometry);
      nextGeometry.displayGeometry = options.displayGeometry;
    }

    if (!options?.deferPostProcessing) {
      deferAccelerateGeometry([nextGeometry]);

      const scheduleIdle = (cb: () => void) => scheduleWhenIdle(cb, 250);
      pendingFlatteningPlanesRef.current += 1;
      scheduleIdle(() => {
        return withCleanup(() => {
          const planes = computeFlatteningPlanes(nextBufferGeometry);
          nextGeometry.flatteningPlanes = planes;
          commitModels((prev) => prev.map((m) => (
            m.id === id && m.geometry.geometry === nextBufferGeometry
              ? { ...m, geometry: { ...m.geometry, flatteningPlanes: planes } }
              : m
          )));
        }, () => {
          pendingFlatteningPlanesRef.current = Math.max(0, pendingFlatteningPlanesRef.current - 1);
        });
      });
    }

    const polygonCount = nextBufferGeometry.getAttribute('position')
      ? countTriangles(nextBufferGeometry)
      : target.polygonCount;

    const modifierAfter = options?.meshModifiersAfter;
    const historyBefore = options?.historyBefore;
    const recordHistory = modifierAfter !== undefined || historyBefore !== undefined;
    const includeSupportHistory = recordHistory
      ? (options?.includeSupportState ?? hasSupportsForModel(id, getSnapshot()))
      : false;
    const modelsBefore = historyBefore?.transform
      ? currentModels.map((m) => (m.id === id ? { ...m, transform: historyBefore.transform as ModelTransform } : m))
      : currentModels;
    const before = recordHistory
      ? captureSceneSnapshot(modelsBefore, currentActiveModelId, currentSelectedModelIds, {
          includeSupportState: includeSupportHistory,
          supportStateOverride: historyBefore?.supportState,
        })
      : null;
    if (before && modifierAfter !== undefined) {
      before.modifierRecord = {
        modelId: id,
        modifiers: cloneMeshModifiersForHistory(options?.meshModifiersBefore !== undefined ? options.meshModifiersBefore : getStoredMeshModifiers(id)),
      };
    }

    const nextModels = currentModels.map((m) => (
      m.id === id
        ? {
            ...m,
            geometry: nextGeometry,
            polygonCount,
            ...(options?.transformAfter ? { transform: cloneTransform(options.transformAfter) } : {}),
            isSupportGeometry: target.isSupportGeometry,
            linkGroupId: target.linkGroupId,
          }
        : m
    ));
    if (modifierAfter !== undefined) {
      storeModelMeshModifiers(id, modifierAfter);
      clearPreparedGeometryCacheForModel(id);
    }
    commitModels(nextModels);

    if (before) {
      const after = captureSceneSnapshot(nextModels, currentActiveModelId, currentSelectedModelIds, {
        includeSupportState: includeSupportHistory,
      });
      if (modifierAfter !== undefined) {
        after.modifierRecord = { modelId: id, modifiers: cloneMeshModifiersForHistory(modifierAfter) };
      }
      pushSceneSnapshotHistory(before, after, historyDescription, id);
    }
    // COW chunk-store bake (Ph0.1 sub-phase C3). This is the VERIFIED sole
    // finalization point for hollow, hole-punch, mirror and repair, so baking
    // here moves the encode+SHA+zlib-6 onto the operation the user is already
    // waiting for and off the next autosave tick.
    //
    // Fire-and-forget on purpose: the geometry SIGNATURE is the authority, so if
    // this bake never lands the next tick simply bakes lazily instead. It can
    // cost a slow tick; it can never write stale geometry.
    void scheduleModelChunkBake(nextModels.find((m) => m.id === id));

    return true;
  }, [pushSceneSnapshotHistory, deferAccelerateGeometry]);

  /**
   * Mirrors a model's mesh, and its display mesh, across `op.axes` in place. Mirroring is
   * its own inverse, so undo and redo both run it.
   */
  const applyMirrorOp = useCallback(async (op: SceneMirrorOp) => {
    const model = modelsRef.current.find((entry) => entry.id === op.modelId);
    if (!model) return;
    const source = model.geometry.geometry;
    const sourceDisplay = model.geometry.displayGeometry;
    let geometry: THREE.BufferGeometry | null;
    let displayGeometry: THREE.BufferGeometry | undefined;
    const core = isTauriRuntime() ? await loadTauriCore() : null;
    if (core) {
      [geometry, displayGeometry] = await Promise.all([
        mirrorGeometryResident(core, source, op.axes),
        sourceDisplay && sourceDisplay !== source ? mirrorGeometryResident(core, sourceDisplay, op.axes) : undefined,
      ]);
    } else {
      const flips = { x: op.axes.includes('x'), y: op.axes.includes('y'), z: op.axes.includes('z') };
      geometry = bakeWithFlips(source, flips);
      displayGeometry = sourceDisplay && sourceDisplay !== source ? bakeWithFlips(sourceDisplay, flips) ?? undefined : undefined;
    }
    if (!geometry) return;
    replaceModelGeometry(op.modelId, geometry, SCENE_CHANGE_LABEL, { displayGeometry });
  }, [replaceModelGeometry]);

  useEffect(() => {
    const unregisterSceneModelsHistory = sceneHistory.register(
      SCENE_MODELS_SNAPSHOT_APPLY,
      (payload, direction) => {
        const key = payload?.key;
        const step = key ? sceneDeltaRegistry.get(key) : undefined;
        if (!key || !step) return false;

        if (step.cold === null && !step.delta.mirror && sceneApplyPending === 0) {
          applySceneDelta(step.delta, direction);
          return true;
        }
        // Meshes in the native store, or a mirror to rebake: applied in order, after
        // whatever step is still landing.
        sceneApplyPending += 1;
        sceneApplyChain = sceneApplyChain
          .then(async () => {
            if (!(await warmStep(key))) {
              discardUnrecoverableStep(key);
              return;
            }
            const current = sceneDeltaRegistry.get(key);
            if (!current) return;
            if (current.delta.mirror) await applyMirrorOp(current.delta.mirror);
            applySceneDelta(current.delta, direction);
          })
          .catch((error: unknown) => console.error('[SceneHistory] applying a step failed', key, error))
          .finally(() => {
            sceneApplyPending -= 1;
          });
        return true;
      },
    );

    return () => {
      unregisterSceneModelsHistory();
    };
  }, [applyMirrorOp, applySceneDelta]);

  /**
   * Commits a brand-new model built from an arbitrary BufferGeometry, inheriting
   * transform/color/visibility from a base model. Used by the Organic Cut tool
   * to add the second split part (part B) as an independent model. Returns the
   * new model id, or null on failure.
   */
  const addModelFromGeometry = useCallback((
    bufferGeometry: THREE.BufferGeometry,
    baseModelId: string,
    name: string,
    historyDescription: MessageDescriptor,
  ): string | null => {
    const currentModels = modelsRef.current;
    const base = currentModels.find((m) => m.id === baseModelId);
    if (!base) return null;

    if (!bufferGeometry.boundingBox) bufferGeometry.computeBoundingBox();
    const bbox = bufferGeometry.boundingBox ? bufferGeometry.boundingBox.clone() : new THREE.Box3();
    const center = bbox.getCenter(new THREE.Vector3());
    const size = bbox.getSize(new THREE.Vector3());

    accelerateGeometry(bufferGeometry);

    const geometry: GeometryWithBounds = {
      geometry: bufferGeometry,
      bbox,
      center,
      size,
      flatteningPlanes: [],
    };

    const polygonCount = countTriangles(bufferGeometry);

    const id = uuidv4();
    const newModel: LoadedModel = {
      id,
      name,
      groupId: base.groupId,
      groupName: base.groupName,
      fileUrl: '',
      fileSizeBytes: base.fileSizeBytes,
      geometry,
      transform: {
        position: base.transform.position.clone(),
        rotation: base.transform.rotation.clone(),
        scale: base.transform.scale.clone(),
      },
      visible: true,
      color: base.color,
      polygonCount,
      meshModifiers: base.meshModifiers ? clonePlainData(base.meshModifiers) : undefined,
    };

    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current, { includeSupportState: false });
    const nextModels = [...currentModels, newModel];
    commitModels(nextModels);

    // Defer post-processing (flattening planes) like replaceModelGeometry does.
    const scheduleIdle = (cb: () => void) => scheduleWhenIdle(cb, 250);
    scheduleIdle(() => {
      const planes = computeFlatteningPlanes(bufferGeometry);
      commitModels((prev) => prev.map((m) => (
        m.id === id ? { ...m, geometry: { ...m.geometry, flatteningPlanes: planes } } : m
      )));
    });

    const after = captureSceneSnapshot(nextModels, activeModelIdRef.current, selectedModelIdsRef.current, { includeSupportState: false });
    pushSceneSnapshotHistory(before, after, historyDescription);

    return id;
  }, [pushSceneSnapshotHistory]);

  /**
   * Atomically splits one model into two: replaces the source model's geometry
   * with `partAGeometry`, and appends `partBGeometry` as a new sibling model.
   *
   * This MUST be a single state update + single history entry. Doing it as two
   * separate calls (replaceModelGeometry + addModelFromGeometry) races on the
   * stale `modelsRef`/history snapshots and loses one of the pieces. Used by the
   * Organic Cut tool. Returns the new (part B) model id, or null on failure.
   */
  const splitModelIntoParts = useCallback((
    sourceId: string,
    partGeometries: THREE.BufferGeometry[],
    historyDescription: MessageDescriptor,
  ): string[] | null => {
    const currentModels = modelsRef.current;
    const source = currentModels.find((m) => m.id === sourceId);
    if (!source || partGeometries.length === 0) return null;

    // KEEP EVERY PART EXACTLY WHERE IT WAS CUT (nothing moves in 3D space).
    //
    // The render layer (StlMesh) draws each model's mesh at `-geometryBboxCenter`
    // inside the model's transform group, so a vertex renders at
    //     world = R · S · (vertex - partCenter) + partPosition
    // (R = rotation, S = scale). For the original model it was
    //     world = R · S · (vertex - sourceCenter) + sourcePosition.
    // Since the cut parts share the SAME vertices as the source (same space), to
    // keep every vertex at its original world spot we must satisfy
    //     R·S·(v - partCenter) + partPosition = R·S·(v - sourceCenter) + sourcePos
    // ⇒ partPosition = sourcePosition + R·S·(partCenter - sourceCenter).
    //
    // So we DON'T move the geometry (translating vertices would shift them by
    // R·S·delta under any rotation — the bug that made parts jump). Instead we
    // leave each part's bbox where it is and COMPENSATE its transform.position by
    // the rotated+scaled center delta. Vertices stay put; the part lands exactly
    // where it was cut, for any source rotation/scale.
    const sourceGeom = source.geometry.geometry;
    if (!sourceGeom.boundingBox) sourceGeom.computeBoundingBox();
    const sourceCenter = sourceGeom.boundingBox
      ? sourceGeom.boundingBox.getCenter(new THREE.Vector3())
      : source.geometry.center.clone();

    const srcQuat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(source.transform.rotation.x, source.transform.rotation.y, source.transform.rotation.z),
    );
    const srcScale = source.transform.scale;

    // Position that keeps `partCenter` at the same world spot the source frame put
    // it: sourcePosition + R·S·(partCenter - sourceCenter).
    const positionForPart = (partCenter: THREE.Vector3): THREE.Vector3 => {
      const d = partCenter.clone().sub(sourceCenter);
      d.multiply(srcScale); // component-wise scale
      d.applyQuaternion(srcQuat); // then rotate
      return source.transform.position.clone().add(d);
    };

    const buildBounds = (g: THREE.BufferGeometry): GeometryWithBounds => {
      if (!g.boundingBox) g.computeBoundingBox();
      const bbox = g.boundingBox ? g.boundingBox.clone() : new THREE.Box3();
      const center = bbox.getCenter(new THREE.Vector3());
      const size = bbox.getSize(new THREE.Vector3());
      accelerateGeometry(g);
      return { geometry: g, bbox, center, size, flatteningPlanes: [] };
    };


    // The source becomes the FIRST part; every other part is appended as a new
    // model. (A multi-loop cut can free several pieces, so there may be >2 parts.)
    const built = partGeometries.map(buildBounds);
    const extraIds = built.slice(1).map(() => uuidv4());

    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current, { includeSupportState: false });

    const part0 = built[0];
    const part0Position = positionForPart(part0.center);

    const extraModels: LoadedModel[] = built.slice(1).map((pg, i) => ({
      id: extraIds[i],
      // Number the pieces when there are several ("Cut 2", "Cut 3"); keep the plain
      // "Cut" name for the usual two-part split.
      name: built.length > 2 ? `${source.name} Cut ${i + 2}` : `${source.name} Cut`,
      groupId: source.groupId,
      groupName: source.groupName,
      fileUrl: '',
      fileSizeBytes: source.fileSizeBytes,
      geometry: pg,
      transform: {
        position: positionForPart(pg.center),
        rotation: source.transform.rotation.clone(),
        scale: source.transform.scale.clone(),
      },
      visible: true,
      color: source.color,
      polygonCount: countTriangles(pg.geometry),
      meshModifiers: source.meshModifiers ? clonePlainData(source.meshModifiers) : undefined,
    }));

    // ONE atomic update: source becomes part 0 (geometry swapped + position
    // compensated so it doesn't shift), the rest are appended.
    const nextModels = [
      ...currentModels.map((m) => (
        m.id === sourceId
          ? {
              ...m,
              geometry: part0,
              polygonCount: countTriangles(part0.geometry),
              transform: {
                position: part0Position,
                rotation: m.transform.rotation.clone(),
                scale: m.transform.scale.clone(),
              },
            }
          : m
      )),
      ...extraModels,
    ];
    commitModels(nextModels);

    // Defer flattening-plane computation for every new geometry.
    const scheduleIdle = (cb: () => void) => scheduleWhenIdle(cb, 250);
    scheduleIdle(() => {
      const planes = built.map((b) => computeFlatteningPlanes(b.geometry));
      commitModels((prev) => prev.map((m) => {
        if (m.id === sourceId) return { ...m, geometry: { ...m.geometry, flatteningPlanes: planes[0] } };
        const ei = extraIds.indexOf(m.id);
        if (ei >= 0) return { ...m, geometry: { ...m.geometry, flatteningPlanes: planes[ei + 1] } };
        return m;
      }));
    });

    const after = captureSceneSnapshot(nextModels, activeModelIdRef.current, selectedModelIdsRef.current, { includeSupportState: false });
    pushSceneSnapshotHistory(before, after, historyDescription);

    return extraIds;
  }, [pushSceneSnapshotHistory]);

  /**
   * The Higher Contrast Model Edges setting can be enabled after models are
   * already loaded, and those models have no overlay geometry — import only
   * builds one while the setting is on. Fill them in here, one model per idle
   * callback: each build is ~2 s for a 500k-triangle mesh, so a batch would
   * freeze the app, and the overlay is worth nothing until it is looked at.
   * The result is cached on the geometry, so it is built exactly once.
   */
  const higherContrastModelEdges = useSyncExternalStore(
    subscribeToWorkspaceCameraSettings,
    getWorkspaceCameraSettingsSnapshot,
    getWorkspaceCameraSettingsServerSnapshot,
  ).higherContrastModelEdges;

  useEffect(() => {
    if (!MODEL_EDGE_OVERLAY_ENABLED || !higherContrastModelEdges) return;

    const queue = modelsRef.current
      .filter((model) => !model.geometry.edgeGeometry && model.geometry.geometry.getAttribute('position'))
      .map((model) => model.id);
    if (queue.length === 0) return;

    let cancelled = false;
    const scheduleIdle = (cb: () => void) => {
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(cb, { timeout: 500 });
      } else {
        setTimeout(cb, 16);
      }
    };

    const step = () => {
      if (cancelled) return;
      const id = queue.shift();
      if (!id) return;

      const model = modelsRef.current.find((m) => m.id === id);
      if (model) {
        const edges = buildModelEdgeGeometry(model.geometry.geometry);
        if (edges) {
          commitModels((prev) => prev.map((m) => (
            m.id === id && m.geometry === model.geometry
              ? { ...m, geometry: { ...m.geometry, edgeGeometry: edges } }
              : m
          )));
        }
      }
      if (queue.length > 0) scheduleIdle(step);
    };

    scheduleIdle(step);
    return () => { cancelled = true; };
  }, [higherContrastModelEdges, commitModels]);

  /**
   * Display meshes.
   *
   * Every model mesh — loaded, replaced by an operation, split by a cut, restored by
   * undo — gets its display mesh here, the one place that asks for it, and has it
   * attached when it lands. Keyed on the model mesh, so a mesh history already holds
   * is not refined twice. See `displayMesh.ts`.
   *
   * Only while there is occlusion to draw on it: the display mesh exists for the AO
   * and nothing else, so a machine without a discrete GPU, or with the AO turned
   * down to nothing, draws every model's own mesh and holds no second one.
   */
  const [displayMeshVersion, setDisplayMeshVersion] = useState(0);
  const [aoHardwareAvailable, setAoHardwareAvailable] = useState<boolean | null>(null);
  useEffect(() => subscribeDisplayGeometry(() => setDisplayMeshVersion((version) => version + 1)), []);
  useEffect(() => {
    let cancelled = false;
    void canBakeOcclusionAsync().then((available) => {
      if (!cancelled) setAoHardwareAvailable(available);
    });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (aoHardwareAvailable !== true || bakedAoIntensity <= 0) return;
    const attach = new Map<THREE.BufferGeometry, THREE.BufferGeometry | undefined>();
    const acknowledged: THREE.BufferGeometry[] = [];
    for (const model of modelsRef.current) {
      const real = model.geometry.geometry;
      if (!real.getAttribute('position')) continue;
      if (wasEditedInPlace(real)) {
        // Its display mesh shows the shape from before the edit.
        acknowledged.push(real);
        if (model.geometry.displayGeometry) attach.set(real, undefined);
        void requestDisplayGeometry(real);
        continue;
      }
      const known = settledDisplayGeometry(real);
      if (known === undefined) {
        // An entry that arrived with one (a clone, a rehydrated snapshot) keeps it.
        if (!model.geometry.displayGeometry) void requestDisplayGeometry(real);
        continue;
      }
      const display = known ?? undefined;
      if (model.geometry.displayGeometry !== display) attach.set(real, display);
    }
    for (const real of acknowledged) acknowledgeEditInPlace(real);
    if (attach.size === 0) return;
    commitModels((prev) => prev.map((m) => {
      const real = m.geometry.geometry;
      if (!attach.has(real)) return m;
      const display = attach.get(real);
      if (m.geometry.displayGeometry === display) return m;
      const geometry = { ...m.geometry };
      if (display) geometry.displayGeometry = display;
      else delete geometry.displayGeometry;
      return { ...m, geometry };
    }));
  }, [models, displayMeshVersion, aoHardwareAvailable, bakedAoIntensity, commitModels]);

  /**
   * Baked ambient occlusion.
   *
   * One native bake per model, on an idle callback, off the main thread:
   * `dragonfruit-mesh-core::vertex_occlusion` fires a hemisphere fan per vertex
   * from the mesh's own normal, which measures 12-263 ms for 40k-640k triangle
   * meshes. The result is attached to the geometry as `aBakedAo`, so nothing is
   * paid per frame afterwards.
   */
  useEffect(() => {
    // Whatever the last run left, this one owns the queue from here: cleared
    // before any early return, because a stale one keeps
    // `hasPendingBackgroundGeometryWork()` true for work nobody will do (the
    // modifier-apply overlay polls it to clear its spinner).
    pendingAoQueueRef.current = [];

    // Zero intensity means off, so there is nothing to bake for: raising the
    // slider later re-runs this and the geometries that never got an attribute
    // are the ones that get baked.
    if (!canBakeOcclusion() || bakedAoIntensity <= 0) return;

    const queue = modelsRef.current
      .filter((model) => {
        // The bake lands on what the viewport draws: the display mesh when the model
        // has one. Its values are per vertex of that mesh and nothing else reads them.
        // Not before the display mesh has landed: baking the model mesh in the
        // meantime is a bake thrown away.
        if (isDisplayGeometryPending(model.geometry)) return false;
        const geometry = displayGeometryOf(model.geometry);
        if (!geometry.getAttribute('position')) return false;
        // A geometry the hardware check skipped has no attribute by design; it
        // must not be re-queued on every model change.
        if (isOcclusionUnavailable(geometry)) return false;
        // Re-bake when the geometry was replaced (repair, boolean cut, hole
        // punch): the attribute lives on the old geometry, so without this the
        // new shape would be shaded with the old shape's occlusion.
        if (geometry.getAttribute(BAKED_OCCLUSION_ATTRIBUTE) !== undefined) return false;
        // A bake already in flight for this geometry has not attached yet, so it
        // would look identical to "never baked" and be sent a second time.
        return !pendingAoGeometriesRef.current.has(geometry);
      })
      .map((model) => model.id);
    if (queue.length === 0) return;

    // What this run still has to bake, as a ref as well as a local: the workers
    // below shift the same array, so the ref is the live remainder and
    // `hasPendingBackgroundGeometryWork` can read it without the run's own
    // bookkeeping. Re-derived on every run, so a superseded run cannot leave
    // anything counted.
    pendingAoQueueRef.current = queue;

    let cancelled = false;

    const scheduleIdle = (cb: () => void) => {
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(cb, { timeout: 500 });
      } else {
        setTimeout(cb, 16);
      }
    };

    const bakeOne = async () => {
      if (cancelled) return;
      const id = queue.shift();
      if (!id) return;
      // Taken, so in flight: the counter rides the take, not the whole queue. It
      // used to be `+= queue.length` at the top of the run and decremented per
      // bake, so the items a superseded run never took stayed counted — and every
      // `models` change while a bake was queued (a hollowing apply patches them,
      // the idle plane pass patches them again) leaked one. The "finalizing"
      // overlay then waited out its 20 s cap after every hollow, with all the
      // work done in the first 200 ms.
      pendingAoBakeRef.current += 1;
      const model = modelsRef.current.find((m) => m.id === id);
      const geometry = model ? displayGeometryOf(model.geometry) : undefined;
      if (geometry) pendingAoGeometriesRef.current.add(geometry);
      return withCleanupAsync(async () => {
        const outcome = await attemptAsync(async () => {
          if (geometry) {
            const occlusion = await bakeOcclusionForGeometry(geometry);
            // Attach whatever came back even if this run was superseded: the
            // values belong to this geometry, and discarding them is what left
            // it looking unbaked and re-queueable on the next `models` change.
            if (occlusion) {
              geometry.setAttribute(BAKED_OCCLUSION_ATTRIBUTE, occlusionAttribute(occlusion));
              // The store, not the `models` array: replacing that array here
              // invalidated everything derived from it — the clearance map and
              // the raft rebuilt on every bake that landed. See
              // `bumpBakedOcclusionVersion`.
              bumpBakedOcclusionVersion(geometry);
            }
          }
        });
        if (outcome.ok) return outcome.value;
        const error = outcome.error;
        // A failed bake is not worth surfacing: the model simply keeps the
        // unoccluded look it has today.
        console.warn('[ao] bake failed', error);
      }, () => {
        if (geometry) pendingAoGeometriesRef.current.delete(geometry);
        pendingAoBakeRef.current = Math.max(0, pendingAoBakeRef.current - 1);
        // One model per idle callback, not a loop over the queue. The mesh upload
        // and the attribute attach are main-thread work, so chaining bakes back to
        // back is what made a fifteen-model scene stutter for the whole drain
        // rather than between models. Interaction always outranks this.
        scheduleIdle(() => void bakeOne());
      });
    };

    // Two bakes in flight, not one. The ray pass saturates the pool on its own,
    // but the weld, the tree build and the IPC transfer of each model are serial
    // phases — on a print-sized model that is about a quarter of its bake, and in
    // a loaded scene it is a quarter of *every* model's bake spent with fifteen
    // cores idle. Both commands share one rayon pool, so overlapping them lets
    // one model's serial phase run during another's ray pass. Two rather than
    // more: each in-flight bake holds its mesh and its output, and past a couple
    // the pool is oversubscribed for no further gain.
    for (let worker = 0; worker < Math.min(AO_BAKE_CONCURRENCY, queue.length); worker += 1) {
      scheduleIdle(() => void bakeOne());
    }
    return () => { cancelled = true; };
  }, [models, bakedAoIntensity, displayMeshVersion]);

  const finalizeModelGeometryPostProcessing = useCallback((id: string) => {
    const target = modelsRef.current.find((m) => m.id === id);
    if (!target) return;
    const geom = target.geometry.geometry;

    deferAccelerateGeometry([target.geometry]);

    const scheduleIdle = (cb: () => void) => scheduleWhenIdle(cb, 250);
    pendingFlatteningPlanesRef.current += 1;
    scheduleIdle(() => {
      return withCleanup(() => {
        const planes = computeFlatteningPlanes(geom);
        commitModels((prev) => prev.map((m) => (
          m.id === id && m.geometry.geometry === geom
            ? { ...m, geometry: { ...m.geometry, flatteningPlanes: planes } }
            : m
        )));
      }, () => {
        pendingFlatteningPlanesRef.current = Math.max(0, pendingFlatteningPlanesRef.current - 1);
      });
    });
  }, [deferAccelerateGeometry]);

  const setModelVisibility = useCallback((id: string, visible: boolean) => {
    const currentModels = modelsRef.current;
    const target = currentModels.find((model) => model.id === id);
    if (!target || target.visible === visible) return;

    const nextModels = currentModels.map((model) => (
      model.id === id ? { ...model, visible } : model
    ));
    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelIdRef.current, selectedModelIdsRef.current);
    pushSceneSnapshotHistory(before, after, visible ? showModelLabel(target.name) : hideModelLabel(target.name));
  }, [pushSceneSnapshotHistory]);

  const lastModifierHistoryRef = useRef<{ key: string; modelId: string; description: MessageDescriptor; at: number } | null>(null);

  /**
   * Stores a model's mesh modifiers. With `historyDescription` the change is an undo step: the
   * modifiers ride on a scene snapshot's `modifierRecord`, and the hollowing and hole-punch
   * panels resync from them on undo. With `merge` as well, a run of edits with the same
   * description on the same model, each within the merge window of the last and with nothing
   * pushed in between, stays one step whose after-state follows the latest edit.
   */
  const setModelMeshModifiers = useCallback((
    id: string,
    meshModifiers: ModelMeshModifiers | undefined,
    options?: ModelMeshModifiersHistoryOptions,
  ) => {
    const description = options?.historyDescription;
    const modifiersBefore = description ? cloneMeshModifiersForHistory(getStoredMeshModifiers(id)) : undefined;
    // Store externally — model objects never carry meshModifiers directly.
    storeModelMeshModifiers(id, meshModifiers);

    if (description) {
      const now = Date.now();
      const last = lastModifierHistoryRef.current;
      const top = peekUndo();
      const mergeInto = options?.merge
        && last
        && last.modelId === id
        && last.description.id === description.id
        && now - last.at <= MODIFIER_HISTORY_MERGE_WINDOW_MS
        && top?.type === SCENE_MODELS_SNAPSHOT_APPLY
        && (top.payload as SceneSnapshotPayload | undefined)?.key === last.key
        ? sceneDeltaRegistry.get(last.key)?.delta.modifiers
        : undefined;
      if (mergeInto && last) {
        mergeInto.after = cloneMeshModifiersForHistory(meshModifiers);
        last.at = now;
      } else {
        // No `modelId` on the payload: that is the geometry-swap marker the hollowing manager
        // drops its caches on, and a draft edit leaves the geometry alone.
        const key = pushSceneDelta({
          ...emptySceneDelta(),
          modifiers: { modelId: id, before: modifiersBefore, after: cloneMeshModifiersForHistory(meshModifiers) },
        }, description);
        lastModifierHistoryRef.current = { key, modelId: id, description, at: now };
      }
    }

    // Still trigger a shallow React update so consumers that derive from
    // the store can re-render.
    commitModels(prev => prev.map((model) => (
      model.id === id
        ? { ...model }
        : model
    )));
  }, []);

  /** Sets the auto-lift mode without moving anything; the transform is the geometry. */
  const setModelsAutoLift = useCallback((ids: readonly string[], autoLift: boolean) => {
    const idSet = new Set(ids);
    const currentModels = modelsRef.current;
    const nextModels = currentModels.map((model) => {
      if (!idSet.has(model.id)) return model;
      if (model.autoLift === autoLift && (autoLift || model.liftRestoreMm === undefined)) return model;
      return {
        ...model,
        autoLift,
        ...(autoLift ? {} : { liftRestoreMm: undefined }),
      };
    });
    if (nextModels.every((model, index) => model === currentModels[index])) return;
    commitModels(nextModels);
  }, []);

  const renameModel = useCallback((id: string, name: string) => {
    const currentModels = modelsRef.current;
    const target = currentModels.find((model) => model.id === id);
    if (!target || target.name === name) return;

    const nextModels = currentModels.map((model) => (
      model.id === id ? { ...model, name } : model
    ));
    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelIdRef.current, selectedModelIdsRef.current);
    pushSceneSnapshotHistory(before, after, renameLabel(target.name));
  }, [pushSceneSnapshotHistory]);

  const groupModels = useCallback((modelIds: string[], groupName?: string) => {
    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;
    const before = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds);
    const transition = applyModelGrouping({
      models: currentModels,
      modelIds,
      groupId: `group-${uuidv4()}`,
      groupName,
      activeModelId: currentActiveModelId,
      selectedModelIds: currentSelectedModelIds,
    });

    if (!transition.changed) return transition.groupId ?? null;

    commitModels(transition.models);
    setActiveModelId(transition.activeModelId);
    setSelectedModelIds(transition.selectedModelIds);

    const after = captureSceneSnapshot(transition.models, transition.activeModelId, transition.selectedModelIds);
    pushSceneSnapshotHistory(before, after, transition.description);
    return transition.groupId ?? null;
  }, [pushSceneSnapshotHistory]);

  const ungroupModels = useCallback((modelIds: string[]) => {
    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;
    const before = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds);
    const transition = applyModelUngrouping({
      models: currentModels,
      modelIds,
      activeModelId: currentActiveModelId,
      selectedModelIds: currentSelectedModelIds,
    });

    if (!transition.changed) return;

    commitModels(transition.models);
    const after = captureSceneSnapshot(transition.models, transition.activeModelId, transition.selectedModelIds);
    pushSceneSnapshotHistory(before, after, transition.description);
  }, [pushSceneSnapshotHistory]);

  const ungroupGroup = useCallback((groupId: string) => {
    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;
    const before = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds);
    const transition = applyModelGroupUngrouping({
      models: currentModels,
      groupId,
      activeModelId: currentActiveModelId,
      selectedModelIds: currentSelectedModelIds,
    });

    if (!transition.changed) return;

    commitModels(transition.models);
    const after = captureSceneSnapshot(transition.models, transition.activeModelId, transition.selectedModelIds);
    pushSceneSnapshotHistory(before, after, transition.description);
  }, [pushSceneSnapshotHistory]);

  /** Splits a multi-body 3MF model into independent models using the
   *  pre-processed `splitBodies` geometries. Instant — no reprocessing. */
  const splitImportGroup = useCallback((modelId: string) => {
    const source = modelsRef.current.find((m) => m.id === modelId);
    if (!source?.splitBodies || source.splitBodies.length < 2) return;

    const newModels: LoadedModel[] = source.splitBodies.map((bodyGeom, i) => ({
      id: uuidv4(),
      name: `${source.name.replace(/\.3mf$/i, '')} (${i + 1})`,
      fileUrl: source.fileUrl,
      fileSizeBytes: source.fileSizeBytes,
      sourcePath: source.sourcePath,
      geometry: bodyGeom,
      transform: {
        position: source.transform.position.clone(),
        rotation: source.transform.rotation.clone(),
        scale: source.transform.scale.clone(),
      },
      visible: source.visible,
      // A body that already carries its own material keeps it when it becomes a model.
      color: source.bodyColors?.[i] ?? source.color,
      ...(source.bodyMaterialProfileIds?.[i]
        ? { materialProfileId: source.bodyMaterialProfileIds[i] }
        : {}),
      polygonCount: bodyGeom.nativePreview?.originalTriangleCount
        ?? countTriangles(bodyGeom.geometry),
    }));

    const currentModels = modelsRef.current;
    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current);

    // Remove the merged source, add individual models
    const nextModels = [
      ...currentModels.filter((m) => m.id !== modelId),
      ...newModels,
    ];
    commitModels(nextModels);

    // Select all new bodies
    const newIds = newModels.map((m) => m.id);
    setActiveModelId(newIds[0]);
    setSelectedModelIds(newIds);

    const after = captureSceneSnapshot(nextModels, newIds[0], newIds);
    pushSceneSnapshotHistory(before, after, splitModelLabel(source.name));
  }, [pushSceneSnapshotHistory]);

  /** Splits a model that has a classified model/support triangle split
   *  (from the native repair engine) into two independent models:
   *  one for the model body and one for the support geometry.
   *  Requires `model_triangle_count` in the native repair report. */
  const splitSupports = useCallback(async (modelId: string) => {
    setImportProgress({
      active: true,
      type: 'mesh',
      label: importLabelSplittingSupports(_),
      detail: importDetailSeparatingGeometry(_),
      progress: null,
    });
    await waitForUiYield();

    return withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
      const source = modelsRef.current.find((m) => m.id === modelId);
      if (!source) return;

      const split = await splitClassifiedSupportGeometry(source, {
        interactive: true,
        computeEdgeGeometry: getSavedWorkspaceCameraSettings().higherContrastModelEdges,
      });
      if (!split) return;
      const {
        modelGeometry: modelGeom,
        supportGeometry: supportGeom,
        modelPosition,
        supportPosition,
        modelTriangleCount: modelTriCount,
        supportTriangleCount: supportTriCount,
        totalTriangleCount: totalTris,
      } = split;

      setImportProgress((p) => ({ ...p, detail: importDetailFinalizing(_) }));
      await waitForUiYield();

      // Tag the support geometry so the renderer uses orange hover/select tints
      // (the `likely_support_geometry` flag drives tint color in SceneCanvas).
      supportGeom.meshDefects = {
        hasDefects: false,
        repairedFloats: 0,
        totalVertices: supportTriCount * 3,
        nativeRepairReport: {
          version: 1,
          source_path: null,
          pre: {
            triangle_count: supportTriCount,
            vertex_count: supportTriCount * 3,
            non_manifold_edges: 0,
            non_manifold_vertices: 0,
            boundary_edges: 0,
            boundary_loops: 0,
            inconsistent_edges: 0,
            degenerate_triangles: 0,
            duplicate_triangles: 0,
            component_count: 0,
            self_intersections: 0,
            signed_volume: 0,
            is_watertight: false,
            timings_ms: { topology_ms: 0, self_intersections_ms: 0, components_ms: 0, total_ms: 0 },
          },
          post: {
            triangle_count: supportTriCount,
            vertex_count: supportTriCount * 3,
            non_manifold_edges: 0,
            non_manifold_vertices: 0,
            boundary_edges: 0,
            boundary_loops: 0,
            inconsistent_edges: 0,
            degenerate_triangles: 0,
            duplicate_triangles: 0,
            component_count: 0,
            self_intersections: 0,
            signed_volume: 0,
            is_watertight: false,
            timings_ms: { topology_ms: 0, self_intersections_ms: 0, components_ms: 0, total_ms: 0 },
          },
          steps: [],
          likely_support_geometry: true,
          residual_issues: [],
          fully_repaired: true,
          rebuilt: false,
          cancelled: false,
          total_ms: 0,
        },
      };

      const currentActiveModelId = activeModelIdRef.current;
      const currentSelectedModelIds = selectedModelIdsRef.current;

      const before = captureSceneSnapshot(
        modelsRef.current,
        currentActiveModelId,
        currentSelectedModelIds,
        { includeSupportState: true },
      );

      const baseName = source.name.replace(/\.(stl|obj|3mf)$/i, '');
      const modelModel: LoadedModel = {
        id: uuidv4(),
        name: `${baseName} (Model)`,
        fileUrl: source.fileUrl,
        fileSizeBytes: source.fileSizeBytes ? Math.round(source.fileSizeBytes * (modelTriCount / totalTris)) : undefined,
        // The split geometry no longer matches the original file on disk, so
        // clear sourcePath to prevent downstream consumers (e.g. island scanner)
        // from sideloading stale data from the original file.
        sourcePath: null,
        geometry: modelGeom,
        transform: {
          position: modelPosition,
          rotation: source.transform.rotation.clone(),
          scale: source.transform.scale.clone(),
        },
        visible: source.visible,
        color: source.color,
        polygonCount: modelTriCount,
        autoLift: source.autoLift,
        liftRestoreMm: source.liftRestoreMm,
        isSupportGeometry: false,
      };

      const supportModel: LoadedModel = {
        id: uuidv4(),
        name: `${baseName} (Supports)`,
        fileUrl: source.fileUrl,
        fileSizeBytes: source.fileSizeBytes ? Math.round(source.fileSizeBytes * (supportTriCount / totalTris)) : undefined,
        // The split geometry no longer matches the original file on disk.
        sourcePath: null,
        geometry: supportGeom,
        transform: {
          position: supportPosition,
          rotation: source.transform.rotation.clone(),
          scale: source.transform.scale.clone(),
        },
        visible: source.visible,
        color: source.color,
        polygonCount: supportTriCount,
        autoLift: source.autoLift,
        liftRestoreMm: source.liftRestoreMm,
        isSupportGeometry: true,
      };

      const nextModels = [
        ...modelsRef.current.filter((m) => m.id !== modelId),
        modelModel,
        supportModel,
      ];

      commitModels(nextModels);
      setActiveModelId(modelModel.id);
      setSelectedModelIds([modelModel.id, supportModel.id]);

      const after = captureSceneSnapshot(
        nextModels,
        modelModel.id,
        [modelModel.id, supportModel.id],
        { includeSupportState: true },
      );
      pushSceneSnapshotHistory(before, after, splitSupportsLabel(source.name));
      });
      if (outcome.ok) return outcome.value;
      const e = outcome.error;
      console.error(e);
      emitSceneImportReport(reportSplitSupportsFailed(_), 'error');
    }, () => {
      setImportProgress({ active: false, type: null, label: '', detail: '', progress: null });
    });
  }, [_, pushSceneSnapshotHistory, setImportProgress, waitForUiYield, emitSceneImportReport]);

  /** Re-combines split model and support geometries back into a single model,
   *  transforming the supports to align with any model movement/rotation. */
  const mergeSupports = useCallback(async () => {
    setImportProgress({
      active: true,
      type: 'mesh',
      label: importLabelMergingSupports(_),
      detail: importDetailRecombiningGeometry(_),
      progress: null,
    });
    await waitForUiYield();

    return withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const selectedIds = selectedModelIdsRef.current;
        if (selectedIds.length !== 2) return;

        const selectedModels = modelsRef.current.filter((m) => selectedIds.includes(m.id));
        if (selectedModels.length !== 2) return;

        const modelModel = selectedModels.find((m) => !m.isSupportGeometry)
          || selectedModels.find((m) => m.id === activeModelIdRef.current)
          || selectedModels[0];
        const supportModel = selectedModels.find((m) => m.id !== modelModel.id)!;

        // Model and Support might have different transformations.
        // Compute matrix to transform support vertices into model local space.
        const modelMatrix = new THREE.Matrix4().compose(
          modelModel.transform.position,
          new THREE.Quaternion().setFromEuler(modelModel.transform.rotation),
          modelModel.transform.scale,
        );
        const supportMatrix = new THREE.Matrix4().compose(
          supportModel.transform.position,
          new THREE.Quaternion().setFromEuler(supportModel.transform.rotation),
          supportModel.transform.scale,
        );
        const supportToModelMatrix = new THREE.Matrix4().copy(modelMatrix).invert().multiply(supportMatrix);

        const modelCenter = modelModel.geometry.center;
        const merged = await mergeSupportGeometry(
          modelModel.geometry.geometry,
          modelCenter,
          supportModel.geometry.geometry,
          supportModel.geometry.center,
          supportToModelMatrix,
        );
        const { modelTriangleCount, supportTriangleCount } = merged;
        const mergedGeometryObj = merged.geometry;
        const combinedVertexCount = mergedGeometryObj.getAttribute('position').count;

        const bbox = mergedGeometryObj.boundingBox?.clone() ?? new THREE.Box3();
        const center = bbox.getCenter(new THREE.Vector3());
        const size = bbox.getSize(new THREE.Vector3());

        const mergedGeometry: GeometryWithBounds = {
          geometry: mergedGeometryObj,
          bbox,
          center,
          size,
          flatteningPlanes: modelModel.geometry.flatteningPlanes || [],
          edgeGeometry: modelModel.geometry.edgeGeometry,
        };

        // Set the nativeRepairReport properties to preserve support triangle designation
        mergedGeometry.meshDefects = {
          hasDefects: false,
          repairedFloats: 0,
          totalVertices: combinedVertexCount,
          supportSectionGeometry: merged.supportSectionGeometry,
          modelSectionGeometry: merged.modelSectionGeometry,
          nativeRepairReport: {
            version: 1,
            source_path: null,
            pre: {
              triangle_count: modelTriangleCount + supportTriangleCount,
              vertex_count: combinedVertexCount,
              non_manifold_edges: 0,
              non_manifold_vertices: 0,
              boundary_edges: 0,
              boundary_loops: 0,
              inconsistent_edges: 0,
              degenerate_triangles: 0,
              duplicate_triangles: 0,
              component_count: 0,
              self_intersections: 0,
              signed_volume: 0,
              is_watertight: false,
              timings_ms: { topology_ms: 0, self_intersections_ms: 0, components_ms: 0, total_ms: 0 },
            },
            post: {
              triangle_count: modelTriangleCount + supportTriangleCount,
              vertex_count: combinedVertexCount,
              non_manifold_edges: 0,
              non_manifold_vertices: 0,
              boundary_edges: 0,
              boundary_loops: 0,
              inconsistent_edges: 0,
              degenerate_triangles: 0,
              duplicate_triangles: 0,
              component_count: 0,
              self_intersections: 0,
              signed_volume: 0,
              is_watertight: false,
              timings_ms: { topology_ms: 0, self_intersections_ms: 0, components_ms: 0, total_ms: 0 },
            },
            steps: [],
            likely_support_geometry: false,
            model_triangle_count: modelTriangleCount,
            residual_issues: [],
            fully_repaired: true,
            rebuilt: false,
            cancelled: false,
            total_ms: 0,
          },
        };

        const before = captureSceneSnapshot(
          modelsRef.current,
          activeModelIdRef.current,
          selectedModelIdsRef.current,
          { includeSupportState: true },
        );

        const baseName = modelModel.name.replace(/ \(Model\)$/i, '');
        const mergedModel: LoadedModel = {
          id: uuidv4(),
          name: baseName,
          fileUrl: modelModel.fileUrl,
          fileSizeBytes: (modelModel.fileSizeBytes || 0) + (supportModel.fileSizeBytes || 0),
          sourcePath: null,
          geometry: mergedGeometry,
          transform: {
            position: (() => {
              const rotation = new THREE.Quaternion().setFromEuler(modelModel.transform.rotation);
              const positionOffset = center.clone().sub(modelCenter);
              positionOffset.multiply(modelModel.transform.scale).applyQuaternion(rotation);
              return modelModel.transform.position.clone().add(positionOffset);
            })(),
            rotation: modelModel.transform.rotation.clone(),
            scale: modelModel.transform.scale.clone(),
          },
          visible: modelModel.visible,
          color: modelModel.color,
          polygonCount: modelTriangleCount + supportTriangleCount,
          autoLift: modelModel.autoLift,
          liftRestoreMm: modelModel.liftRestoreMm,
          isSupportGeometry: undefined,
        };

        const nextModels = [
          ...modelsRef.current.filter((m) => m.id !== modelModel.id && m.id !== supportModel.id),
          mergedModel,
        ];

        commitModels(nextModels);
        setActiveModelId(mergedModel.id);
        setSelectedModelIds([mergedModel.id]);

        const after = captureSceneSnapshot(
          nextModels,
          mergedModel.id,
          [mergedModel.id],
          { includeSupportState: true },
        );
        pushSceneSnapshotHistory(before, after, mergeSupportsLabel(mergedModel.name));
      });
      if (outcome.ok) return outcome.value;
      const e = outcome.error;
      console.error(e);
      emitSceneImportReport(reportMergeSupportsFailed(_), 'error');
    }, () => {
      setImportProgress({ active: false, type: null, label: '', detail: '', progress: null });
    });
  }, [_, pushSceneSnapshotHistory, setImportProgress, waitForUiYield, emitSceneImportReport]);

  const scanModelForSupportsInPlace = useCallback(async (modelId: string): Promise<boolean> => {
    const model = modelsRef.current.find(m => m.id === modelId);
    if (!model) return false;
    
    setImportProgress({
      active: true,
      type: 'mesh',
      label: importLabelScanningSupports(_),
      detail: importDetailClassifyingFile(model.name, _),
      progress: null,
    });
    await waitForUiYield();

    return withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const processed = await processGeometry(model.geometry.geometry, {
          center: false,
          nativeProcessingMode: 'classify-only',
          assumeSupportGeometry: undefined,
          _nativeModelTriangleCount: model.geometry.meshDefects?.nativeRepairReport?.model_triangle_count ?? undefined,
        });
        const polygonCount = processed.geometry.getAttribute('position')
          ? countTriangles(processed.geometry)
          : model.polygonCount;
        const repairReport = processed.meshDefects?.nativeRepairReport ?? null;

        const modelsBefore = modelsRef.current;
        commitModels(modelsBefore.map(m =>
          m.id === modelId ? { ...m, geometry: processed, polygonCount, isSupportGeometry: undefined } : m
        ));
        const scanned = captureSceneState();
        pushSceneDelta(diffSceneStates({ ...scanned, models: modelsBefore }, scanned), SCAN_FOR_SUPPORTS_LABEL, modelId);

        if (repairReport) {
          const reportEntry: MeshRepairReportEntry = {
            id: modelId,
            modelName: model.name,
            report: repairReport,
          };
          setPendingMeshRepairReports([]);
          clearSceneImportReport();
          setMeshRepairReportPresentation('optimistic');
          setMeshRepairReports([reportEntry]);
        } else {
          setPendingMeshRepairReports([]);
          emitSceneImportReport(reportScanned(model.name, _), 'success');
        }

        return true;
      });
      if (outcome.ok) return outcome.value;
      const err = outcome.error;
      console.error('[scanModelForSupportsInPlace] Scan failed:', err);
      setPendingMeshRepairReports([]);
      const message = err instanceof Error ? err.message : String(err);
      emitSceneImportReport(reportScanFailed(message, _), 'error', { durationMs: 6_000 });
      return false;
    }, () => {
      setImportProgress({ active: false, type: null, label: '', detail: '', progress: null });
    });
  }, [_, clearSceneImportReport, emitSceneImportReport, setImportProgress, waitForUiYield]);

  const renameGroup = useCallback((groupId: string, nextName: string) => {
    const trimmed = nextName.trim();
    if (!trimmed) return;

    const currentModels = modelsRef.current;
    const members = currentModels.filter((model) => model.groupId === groupId);
    if (members.length === 0 || members.every((model) => model.groupName === trimmed)) return;

    const nextModels = currentModels.map((model) => (
      model.groupId === groupId
        ? { ...model, groupName: trimmed }
        : model
    ));
    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelIdRef.current, selectedModelIdsRef.current);
    pushSceneSnapshotHistory(before, after, renameLabel(members[0].groupName ?? trimmed));
  }, [pushSceneSnapshotHistory]);

  const selectGroup = useCallback((groupId: string, mode: 'single' | 'add' = 'single') => {
    const groupIds = models.filter((model) => model.groupId === groupId).map((model) => model.id);
    if (groupIds.length === 0) return;

    setActiveModelId(groupIds[0]);
    setSelectedModelIds((prev) => {
      if (mode === 'add') {
        return Array.from(new Set([...prev, ...groupIds]));
      }
      return groupIds;
    });
  }, [models]);

  const deleteModels = useCallback(async (idsInput: string[], options?: { pushHistory?: boolean }) => {
    const ids = new Set(idsInput);
    if (ids.size === 0) return;

    const existing = modelsRef.current.filter((m) => ids.has(m.id));
    if (existing.length === 0) return;

    // Release the deleted models' compressed mesh chunks (Ph0.1 sub-phase C2).
    // The encode cache this replaced had exactly one `.get` and one `.set` and
    // no eviction anywhere: a deleted 4M-tri model kept ~191 MiB of raw STL
    // resident for the remainder of the session, and repeated import → delete
    // cycles grew the heap without bound. Refcounted, so instances that still
    // share the blob keep it alive.
    void exportManager()
      .then((manager) => manager.releaseModelChunks(ids))
      .catch((error) => {
        console.warn('[SceneCollection] Failed releasing mesh chunks for deleted models.', error);
      });

    const supportStateBeforeDelete = getSnapshot();
    const supportsByModel = new Map<string, ModelSupportIds>();
    const supportPrimitiveCountByModel = new Map<string, number>();

    for (const model of existing) {
      const supportIds = getSupportsForModel(supportStateBeforeDelete, model.id);
      supportsByModel.set(model.id, supportIds);

      // Every modelId-bearing collection `getSupportsForModel` fills.
      const supportPrimitiveCount = MODEL_ID_COLLECTION_KEYS
        .reduce((total, key) => total + supportIds[key].length, 0);

      supportPrimitiveCountByModel.set(model.id, supportPrimitiveCount);
    }

    const shouldShowDeleteOverlayImmediately = existing.some((model) => {
      const supportPrimitiveCount = supportPrimitiveCountByModel.get(model.id) ?? 0;
      return supportPrimitiveCount > 100 || model.polygonCount > 600000;
    });

    await waitForUiYield();

    const modelHasSupports = (modelId: string) => {
      const supportIds = supportsByModel.get(modelId) ?? getSupportsForModel(getSnapshot(), modelId);
      if (!supportsByModel.has(modelId)) {
        supportsByModel.set(modelId, supportIds);
      }

      return MODEL_ID_COLLECTION_KEYS.some((key) => supportIds[key].length > 0);
    };

    const includeSupportHistory = existing.some((model) => modelHasSupports(model.id));
    const currentModels = modelsRef.current;
    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;

    // A caller removing a whole plate pushes one entry for the plate and its
    // models together, so it asks this to stay off the stack.
    const shouldPushHistory = options?.pushHistory !== false;
    // The beds are named in both snapshots: the delete that empties the scene takes the
    // spare beds with it, and undo has to bring them back with the models.
    const currentPlates = platesRef.current;
    const before = shouldPushHistory
      ? captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds, {
          plates: currentPlates,
          activePlateId: activePlateIdRef.current,
          includeSupportState: includeSupportHistory,
        })
      : null;

    existing.forEach((model) => {
      tryRevokeObjectUrl(model.fileUrl);
    });

    const nextModels = dissolveLoneLinkGroups({
      models: currentModels.filter((m) => !ids.has(m.id)),
      removed: existing,
    });

    const nextActiveModelId = currentActiveModelId && ids.has(currentActiveModelId) ? null : currentActiveModelId;
    const nextSelectedModelIds = currentSelectedModelIds.filter((sid) => !ids.has(sid));

    /**
     * A scene with nothing left standing is one empty bed, not a scatter of empty ones:
     * beds exist to hold models, so the delete that empties the scene takes the spare
     * beds with it. Plate 1 stays — the scene always has a bed under it — and the view
     * follows, the way it does when the bed being worked on goes.
     */
    const emptyingTheScene = nextModels.length === 0 && currentPlates.length > 1;
    const nextPlates = emptyingTheScene ? currentPlates.slice(0, 1) : currentPlates;
    const nextActivePlateId = emptyingTheScene ? currentPlates[0].id : activePlateIdRef.current;
    if (emptyingTheScene) {
      setPlates(nextPlates);
      if (activePlateIdRef.current !== nextActivePlateId) setPlateViewRunId((id) => id + 1);
      setActivePlateId(nextActivePlateId);
    }

    commitModels(nextModels);
    setActiveModelId(nextActiveModelId);
    setSelectedModelIds(nextSelectedModelIds);

    // Clean up external mesh modifier store
    ids.forEach((id) => deleteStoredMeshModifiers(id));

    // Clean up associated supports before capturing the "after" snapshot so undo/redo remains atomic.
    let totalRemovedSupports = 0;
    if (includeSupportHistory) {
      // One cascade and one store write for the whole selection: seeding every
      // model at once reaches a dependent of another model hanging off any of
      // them, and a per-model call rebuilt the support store once per model.
      totalRemovedSupports += removeSupportEntitiesForModels(ids);
    }
    // Prepare's merged support geometry is per model and outlives the view that
    // built it; the delete has to hand it back or a cleared plate keeps every
    // deleted model's merged supports in RAM.
    releasePrepareMergedSupportsFor(ids);

    if (shouldPushHistory && before) {
      const after = captureSceneSnapshot(nextModels, nextActiveModelId, nextSelectedModelIds, {
        plates: nextPlates,
        activePlateId: nextActivePlateId,
        includeSupportState: includeSupportHistory,
      });
      const deletedLabel = existing.length === 1
        ? deleteModelLabel(existing[0].name)
        : deleteModelsLabel(existing.length);
      pushSceneSnapshotHistory(before, after, deletedLabel);
    }

    console.log(`[SceneCollection] Deleted ${ids.size} model(s) and ${totalRemovedSupports} associated supports.`);
  }, [pushSceneSnapshotHistory, tryRevokeObjectUrl, waitForUiYield]);

  const deleteModel = useCallback((id: string) => {
    void deleteModels([id]);
  }, [deleteModels]);

  const deleteSupportsForModels = useCallback((idsInput: string[], description?: MessageDescriptor) => {
    const ids = new Set(idsInput);
    if (ids.size === 0) return 0;

    const currentModels = modelsRef.current;
    const existingModelIds = currentModels
      .filter((model) => ids.has(model.id))
      .map((model) => model.id);
    if (existingModelIds.length === 0) return 0;

    const supportStateBefore = getSnapshot();
    const hasSupportsForModel = (modelId: string) => {
      const supportIds = getSupportsForModel(supportStateBefore, modelId);
      return MODEL_ID_COLLECTION_KEYS.some((key) => supportIds[key].length > 0);
    };

    const targetIds = existingModelIds.filter((modelId) => hasSupportsForModel(modelId));
    if (targetIds.length === 0) return 0;

    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;
    const before = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds, { includeSupportState: true });

    let totalRemovedSupports = 0;
    const supportState = getSnapshot();
    totalRemovedSupports += removeSupportEntitiesForModels(targetIds);

    const after = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds, { includeSupportState: true });
    const defaultDescription = targetIds.length === 1
      ? deleteSupportsForModelLabel(currentModels.find((m) => m.id === targetIds[0])?.name ?? targetIds[0])
      : deleteSupportsForModelsLabel(targetIds.length);

    pushSceneSnapshotHistory(before, after, description ?? defaultDescription);
    return totalRemovedSupports;
  }, [pushSceneSnapshotHistory]);

  const copyModel = useCallback((id: string) => {
    const source = models.find((m) => m.id === id);
    if (!source) return false;

    const supportClipboard = captureModelSupportsToClipboard(source.id);

    setModelClipboard([
      {
        sourceId: source.id,
        name: source.name,
        fileSizeBytes: source.fileSizeBytes,
        geometry: source.geometry,
        transform: {
          position: source.transform.position.clone(),
          rotation: source.transform.rotation.clone(),
          scale: source.transform.scale.clone(),
        },
        color: source.color,
        polygonCount: source.polygonCount,
        meshModifiers: undefined,
        supportClipboard,
        isSupportGeometry: source.isSupportGeometry,
        linkGroupId: source.linkGroupId,
        materialProfileId: source.materialProfileId,
        materialBaseColor: source.materialBaseColor,
        bodyMaterialProfileIds: source.bodyMaterialProfileIds,
        bodyColors: source.bodyColors,
      },
    ]);

    return true;
  }, [models]);

  const copySelectedModels = useCallback((ids?: string[]) => {
    const targetIds = (ids && ids.length > 0) ? ids : selectedModelIds;
    if (targetIds.length === 0) return false;

    const selected = selectModelsForClipboard(models, targetIds);
    if (selected.length === 0) return false;

    setModelClipboard(selected.map((source) => {
      const supportClipboard = captureModelSupportsToClipboard(source.id);
      return {
        sourceId: source.id,
        name: source.name,
        fileSizeBytes: source.fileSizeBytes,
        geometry: source.geometry,
        transform: {
          position: source.transform.position.clone(),
          rotation: source.transform.rotation.clone(),
          scale: source.transform.scale.clone(),
        },
        color: source.color,
        polygonCount: source.polygonCount,
        meshModifiers: undefined,
        supportClipboard,
        isSupportGeometry: source.isSupportGeometry,
        linkGroupId: source.linkGroupId,
        materialProfileId: source.materialProfileId,
        materialBaseColor: source.materialBaseColor,
        bodyMaterialProfileIds: source.bodyMaterialProfileIds,
        bodyColors: source.bodyColors,
      };
    }));

    return true;
  }, [models, selectedModelIds]);

  const cutSelectedModels = useCallback((ids: string[]) => {
    return performModelCut(ids, copySelectedModels, deleteModels);
  }, [copySelectedModels, deleteModels]);

  const cutModel = useCallback((id: string) => {
    return cutSelectedModels([id]);
  }, [cutSelectedModels]);

  const pasteModel = useCallback(() => {
    if (modelClipboard.length === 0) return null;

    const beforeModels = models;
    const beforeActiveModelId = activeModelId;
    const beforeSelectedModelIds = selectedModelIds;
    const supportStateBefore = getSnapshot();
    const first = modelClipboard[0];

    const pastedGeometry = cloneGeometryWithBounds(first.geometry, { shared: true });

    const id = uuidv4();
    const pastedModel: LoadedModel = {
      id,
      name: pastedModelName(first.name, _),
      fileUrl: '',
      fileSizeBytes: first.fileSizeBytes,
      geometry: pastedGeometry,
      transform: {
        position: first.transform.position.clone().add(new THREE.Vector3(6, 6, 0)),
        rotation: first.transform.rotation.clone(),
        scale: first.transform.scale.clone(),
      },
      visible: true,
      color: first.color,
      polygonCount: first.polygonCount,
      meshModifiers: undefined,
      isSupportGeometry: first.isSupportGeometry,
      linkGroupId: first.linkGroupId,
      materialProfileId: first.materialProfileId,
      materialBaseColor: first.materialBaseColor,
      bodyMaterialProfileIds: first.bodyMaterialProfileIds,
      bodyColors: first.bodyColors,
    };

    const nextModels = [...models, pastedModel];
    commitModels(nextModels);
    setActiveModelId(id);
    setSelectedModelIds([id]);

    schedulePostPaint(() => {
      beginSupportStateBatch();
      beginSupportStateBatch();
      withCleanup(() => {
        pasteModelSupportsFromClipboard(
          first.supportClipboard,
          id,
          first.transform,
          pastedModel.transform,
          { recordHistory: false },
        );
      }, () => {
        endSupportStateBatch();
        endSupportStateBatch();
      });

      const before = captureSceneSnapshot(beforeModels, beforeActiveModelId, beforeSelectedModelIds, {
        includeSupportState: true,
        supportStateOverride: supportStateBefore,
      });
      const after = captureSceneSnapshot(nextModels, id, [id], { includeSupportState: true });
      pushSceneSnapshotHistory(before, after, pasteModelLabel(first.name));
    });

    return id;
  }, [_, activeModelId, cloneGeometryWithBounds, modelClipboard, models, pushSceneSnapshotHistory, selectedModelIds]);

  const pasteCopiedModelsAutoArrange = useCallback((spacingMm = 5) => {
    if (modelClipboard.length === 0) return [] as string[];

    const beforeModels = models;
    const beforeActiveModelId = activeModelId;
    const beforeSelectedModelIds = selectedModelIds;
    const supportStateBefore = getSnapshot();
    const platesBefore = platesRef.current;
    const entries = modelClipboard;

    const centerX = defaultImportCenterXY.x;
    const centerY = defaultImportCenterXY.y;
    // The search runs in world coordinates over the ACTIVE plate's volume, so a
    // model imported onto the second plate lands on the second plate.
    const { minX, maxX, minY, maxY } = activePlateRect;

    type Rect2D = { minX: number; maxX: number; minY: number; maxY: number };

    const intersectsRect = (a: Rect2D, b: Rect2D) => {
      return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
    };

    const supportRectForPayload = (payload: SupportClipboardPayload | null | undefined): Rect2D | null => {
      if (!payload) return null;

      const raftSettings = getRaftSettings();

      let minX = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let hasAny = false;

      const expand = (pos?: { x: number; y: number; z: number } | null, radius = 0) => {
        if (!pos) return;
        const r = Math.max(0, radius);
        minX = Math.min(minX, pos.x - r);
        maxX = Math.max(maxX, pos.x + r);
        minY = Math.min(minY, pos.y - r);
        maxY = Math.max(maxY, pos.y + r);
        hasAny = true;
      };

      payload.roots.forEach((root) => {
        const rr = Math.max(0.001, root.diameter / 2);
        expand(root.transform.pos, rr);
        expand({
          x: root.transform.pos.x,
          y: root.transform.pos.y,
          z: root.transform.pos.z + Math.max(0, root.diskHeight) + Math.max(0, root.coneHeight),
        }, rr);
      });

      if (raftSettings.bottomMode !== 'off' && payload.roots.length > 0) {
        const circles: SupportBaseCircle[] = payload.roots.map((root) => ({
          x: root.transform.pos.x,
          y: root.transform.pos.y,
          r: root.diameter / 2,
        }));

        const thickness = raftSettings.bottomMode === 'line' ? raftSettings.lineHeightMm : raftSettings.thickness;
        const chamferInset = Math.max(0, thickness) * Math.tan((Math.PI / 180) * (90 - Math.min(90, Math.max(45, raftSettings.chamferAngle))));
        const wallInset = raftSettings.wallEnabled ? Math.max(0, raftSettings.wallThickness) : 0;
        const dynamicMargin = 0.2 + Math.max(chamferInset, wallInset);

        const baseProfile = computeFootprint(circles, {
          marginMm: dynamicMargin,
          samplesPerCircle: 24,
        });

        if (baseProfile && baseProfile.length >= 3) {
          const outerProfile = raftSettings.wallEnabled
            ? computeRaftOuterBoundary(baseProfile, raftSettings)
            : baseProfile;

          outerProfile.forEach((point) => expand({ x: point.x, y: point.y, z: 0 }, 0));
        }
      }

      payload.knots.forEach((knot) => expand(knot.pos, Math.max(0.001, (knot.diameter ?? 1.2) / 2)));
      payload.kickstandKnots.forEach((knot) => expand(knot.pos, Math.max(0.001, (knot.diameter ?? 1.2) / 2)));

      const expandSegments = (segments: FootprintSegment[]) => {
        segments.forEach((segment) => {
          expand(segment.topJoint?.pos, Math.max(0.001, (segment.topJoint?.diameter ?? segment.diameter) / 2));
          expand(segment.bottomJoint?.pos, Math.max(0.001, (segment.bottomJoint?.diameter ?? segment.diameter) / 2));
        });
      };

      // Every declared type widens the rectangle. A brace contributes nothing
      // of its own: the knots it spans are expanded above. The radius field
      // differs by contact kind -- a cone's is in its profile, a disk's is on
      // the contact.
      for (const descriptor of SUPPORT_TYPES) {
        const entities = payload[descriptor.location.key] as unknown as Array<Record<string, unknown>> | undefined;
        if (!entities) continue;
        for (const entity of entities) {
          if (descriptor.hasSegments) expandSegments(entity.segments as FootprintSegment[]);
          for (const { kind, field } of contactEndpointsFor(descriptor.id)) {
            const contact = entity[field] as FootprintContact | undefined;
            if (!contact?.pos) continue;
            const diameter = kind === 'cone'
              ? contact.profile?.contactDiameterMm
              : contact.contactDiameterMm;
            expand(contact.pos, Math.max(0.001, (diameter ?? 0) / 2));
          }
        }
      }

      return hasAny ? { minX, maxX, minY, maxY } : null;
    };

    type PlacementOffsets = {
      minXOffset: number;
      maxXOffset: number;
      minYOffset: number;
      maxYOffset: number;
      width: number;
      depth: number;
    };

    const buildPlacementOffsets = (
      center: { x: number; y: number },
      geometry: Pick<GeometryWithBounds, 'geometry' | 'center'>,
      transform: ModelTransform,
      supportPayload: SupportClipboardPayload | null | undefined,
    ): PlacementOffsets => {
      // The footprint every other placement uses: projected through the whole rotation,
      // so a model tipped on X or Y is not packed by its unrotated size.
      const meshFootprint = footprintForTransform(geometry, transform);
      const meshRect: Rect2D = {
        minX: center.x - (meshFootprint.width * 0.5),
        maxX: center.x + (meshFootprint.width * 0.5),
        minY: center.y - (meshFootprint.depth * 0.5),
        maxY: center.y + (meshFootprint.depth * 0.5),
      };

      const supportRect = supportRectForPayload(supportPayload);
      const combinedRect = supportRect
        ? {
            minX: Math.min(meshRect.minX, supportRect.minX),
            maxX: Math.max(meshRect.maxX, supportRect.maxX),
            minY: Math.min(meshRect.minY, supportRect.minY),
            maxY: Math.max(meshRect.maxY, supportRect.maxY),
          }
        : meshRect;

      return {
        minXOffset: combinedRect.minX - center.x,
        maxXOffset: combinedRect.maxX - center.x,
        minYOffset: combinedRect.minY - center.y,
        maxYOffset: combinedRect.maxY - center.y,
        width: Math.max(2, combinedRect.maxX - combinedRect.minX),
        depth: Math.max(2, combinedRect.maxY - combinedRect.minY),
      };
    };

    const entryPlacementOffsets = entries.map((entry) => buildPlacementOffsets(
      { x: entry.transform.position.x, y: entry.transform.position.y },
      entry.geometry,
      entry.transform,
      entry.supportClipboard,
    ));

    const maxWidth = Math.max(...entryPlacementOffsets.map((entry) => entry.width));
    const maxDepth = Math.max(...entryPlacementOffsets.map((entry) => entry.depth));

    const blockedRects: Rect2D[] = models
      .filter((model) => model.visible)
      .map((model) => {
        const meshPlacement = buildPlacementOffsets(
          { x: model.transform.position.x, y: model.transform.position.y },
          model.geometry,
          model.transform,
          null,
        );

        const meshRect: Rect2D = {
          minX: model.transform.position.x + meshPlacement.minXOffset,
          maxX: model.transform.position.x + meshPlacement.maxXOffset,
          minY: model.transform.position.y + meshPlacement.minYOffset,
          maxY: model.transform.position.y + meshPlacement.maxYOffset,
        };

        const supportBounds = estimateSupportBoundsForModel(model.id);
        if (!supportBounds) {
          return meshRect;
        }

        return {
          minX: Math.min(meshRect.minX, supportBounds.minX),
          maxX: Math.max(meshRect.maxX, supportBounds.maxX),
          minY: Math.min(meshRect.minY, supportBounds.minY),
          maxY: Math.max(meshRect.maxY, supportBounds.maxY),
        };
      });

    /**
     * Places as many of `pending` as the given bed can take, in that bed's own
     * coordinates, and hands back the ones it could not.
     *
     * Only positions that keep a model wholly on the bed count. A copy hanging over the
     * edge is one the out-of-volume check is right to flag, and a copy out in the void
     * beside the scene is worse than the bed it should have been given, so anything left
     * over goes to the next bed — which the caller adds.
     */
    /**
     * Places as many of `pending` as the given bed can take, in that bed's own frame, and
     * hands back the ones it could not.
     *
     * Only positions that keep a copy wholly on the bed count. A copy hanging over the
     * edge is one the out-of-volume check is right to flag, and a copy out in the void
     * beside the scene is worse than the bed it should have been given, so anything left
     * over goes to the next bed — which the caller adds.
     */
    const placeIntoBed = (
      bedRect: Rect2D,
      bedCenter: { x: number; y: number },
      blockers: readonly Rect2D[],
      pending: Array<{ entryIndex: number; placement: PlacementOffsets }>,
    ): {
      placed: Array<{ entryIndex: number; x: number; y: number }>;
      unplaced: Array<{ entryIndex: number; placement: PlacementOffsets }>;
    } => {
      if (pending.length === 0) return { placed: [], unplaced: [] };

      const isInsideBed = (rect: Rect2D) => (
        rect.minX >= bedRect.minX
        && rect.maxX <= bedRect.maxX
        && rect.minY >= bedRect.minY
        && rect.maxY <= bedRect.maxY
      );

      const stepX = Math.max(4, maxWidth + Math.max(0, spacingMm));
      const stepY = Math.max(4, maxDepth + Math.max(0, spacingMm));

      // Candidate centres are the grid inside this bed, nearest its middle first.
      const halfSpanX = Math.max(Math.abs(bedCenter.x - bedRect.minX), Math.abs(bedRect.maxX - bedCenter.x));
      const halfSpanY = Math.max(Math.abs(bedCenter.y - bedRect.minY), Math.abs(bedRect.maxY - bedCenter.y));
      const maxRing = Math.max(Math.ceil(halfSpanX / stepX) + 2, Math.ceil(halfSpanY / stepY) + 2);

      const candidateCenters: Array<{ x: number; y: number; distSq: number }> = [];
      for (let ring = 0; ring <= maxRing; ring += 1) {
        if (ring === 0) {
          candidateCenters.push({ x: bedCenter.x, y: bedCenter.y, distSq: 0 });
          continue;
        }

        for (let gx = -ring; gx <= ring; gx += 1) {
          const x = bedCenter.x + gx * stepX;
          for (const gy of [ring, -ring]) {
            const y = bedCenter.y + gy * stepY;
            candidateCenters.push({ x, y, distSq: ((x - bedCenter.x) ** 2) + ((y - bedCenter.y) ** 2) });
          }
        }

        for (let gy = -ring + 1; gy <= ring - 1; gy += 1) {
          const y = bedCenter.y + gy * stepY;
          for (const gx of [ring, -ring]) {
            const x = bedCenter.x + gx * stepX;
            candidateCenters.push({ x, y, distSq: ((x - bedCenter.x) ** 2) + ((y - bedCenter.y) ** 2) });
          }
        }
      }

      candidateCenters.sort((a, b) => a.distSq - b.distSq);

      const placed: Array<{ entryIndex: number; x: number; y: number }> = [];
      const unplaced: Array<{ entryIndex: number; placement: PlacementOffsets }> = [];
      const taken: Rect2D[] = [];

      for (const { entryIndex, placement } of pending) {
        const rectAt = (x: number, y: number): Rect2D => ({
          minX: x + placement.minXOffset,
          maxX: x + placement.maxXOffset,
          minY: y + placement.minYOffset,
          maxY: y + placement.maxYOffset,
        });

        const spot = candidateCenters.find((candidate) => {
          const rect = rectAt(candidate.x, candidate.y);
          return isInsideBed(rect)
            && !blockers.some((blocked) => intersectsRect(rect, blocked))
            && !taken.some((blocked) => intersectsRect(rect, blocked));
        });

        if (!spot) {
          unplaced.push({ entryIndex, placement });
          continue;
        }

        taken.push(rectAt(spot.x, spot.y));
        placed.push({ entryIndex, x: spot.x, y: spot.y });
      }

      return { placed, unplaced };
    };

    // The plate being worked on is filled first, in world coordinates: the search runs
    // against its own volume, keeping clear of everything standing on it.
    const activeOffset = plateOffsetForRef.current(activePlateIdRef.current);
    /**
     * Where each copy ended up: in the millimetres of the bed it goes to. A bed is picked
     * after the plan, not during it, because the beds are all the same shape and one this
     * paste adds is empty — so what fits on one is known before it exists.
     */
    const placedByEntry = new Map<number, { bedId: string | null; slot: number; x: number; y: number }>();

    let pendingPlacements = entries.map((entry, entryIndex) => ({
      entryIndex,
      placement: entryPlacementOffsets[entryIndex],
    }));

    const activePlacements = placeIntoBed(
      { minX, maxX, minY, maxY },
      { x: centerX, y: centerY },
      blockedRects,
      pendingPlacements,
    );
    activePlacements.placed.forEach((entry) => {
      // The active plate's own millimetres, so a bed that moves under the copies when more
      // are added takes them with it.
      placedByEntry.set(entry.entryIndex, {
        bedId: activePlateIdRef.current,
        slot: -1,
        x: entry.x - activeOffset.dxMm,
        y: entry.y - activeOffset.dyMm,
      });
    });
    pendingPlacements = activePlacements.unplaced;

    const localPlateRect: Rect2D = plateLocalRect(view3dSettings);
    const { minX: localMinX, minY: localMinY } = localPlateRect;

    // The beds the scene already has are filled next, in plate order: the run that spilled
    // onto plate 2 leaves room on it, and a paste that went straight to a new bed would add
    // plate 3 alongside a bed that is still half empty. What each one holds is known — they
    // are the same shape as this plate, and what stands on them is in `blockedRects` — so a
    // copy that fits needs no new bed at all.
    for (const bedRect of liveFramesFor(platesRef.current)) {
      if (pendingPlacements.length === 0) break;
      if (bedRect.id === activePlateIdRef.current) continue;

      const bedPlacements = placeIntoBed(
        bedRect,
        { x: (bedRect.minX + bedRect.maxX) * 0.5, y: (bedRect.minY + bedRect.maxY) * 0.5 },
        blockedRects,
        pendingPlacements,
      );
      bedPlacements.placed.forEach((entry) => {
        // That bed's own millimetres, so it rides with the bed the way the active plate's
        // copies do.
        placedByEntry.set(entry.entryIndex, {
          bedId: bedRect.id,
          slot: -1,
          x: entry.x - bedRect.dxMm,
          y: entry.y - bedRect.dyMm,
        });
      });
      pendingPlacements = bedPlacements.unplaced;
    }

    // Whatever the beds could not take gets a bed of its own rather than hanging off an
    // edge or landing in the void beside the scene. The plan runs on a bed's own
    // frame — every bed is the same shape, and a bed added here is empty — so the beds are
    // added once, together, with the count the plan needs.
    let plannedBeds = 0;
    while (pendingPlacements.length > 0 && plannedBeds < MAX_PASTE_PLATES) {
      const bedPlacements = placeIntoBed(
        localPlateRect,
        { x: (localPlateRect.minX + localPlateRect.maxX) * 0.5, y: (localPlateRect.minY + localPlateRect.maxY) * 0.5 },
        [],
        pendingPlacements,
      );
      if (bedPlacements.placed.length === 0) break;

      bedPlacements.placed.forEach((entry) => {
        placedByEntry.set(entry.entryIndex, { bedId: null, slot: plannedBeds, x: entry.x, y: entry.y });
      });
      pendingPlacements = bedPlacements.unplaced;
      plannedBeds += 1;
    }

    const reserved = addPlatesRef.current(plannedBeds);

    // A model larger than a bed fits on none of them: it is set down clear of every bed,
    // the way an arrange sets down what it cannot pack, instead of on top of what does fit.
    if (pendingPlacements.length > 0) {
      const localCenterY = localMinY + view3dSettings.depthMm * 0.5;
      let columnRightX = localMinX - 8;

      for (const { entryIndex, placement } of pendingPlacements) {
        placedByEntry.set(entryIndex, {
          bedId: activePlateIdRef.current,
          slot: -1,
          x: columnRightX - placement.width * 0.5,
          y: localCenterY,
        });
        columnRightX -= placement.width + Math.max(0, spacingMm);
      }
    }

    // Every copy was planned in its bed's own frame, so its world position is that frame
    // plus where the bed finally sits — which the additions above have settled.
    const assignedCenters = entries.map((entry, index) => {
      const placement = placedByEntry.get(index);
      if (!placement) return null;

      const bedId = placement.bedId ?? reserved.added[placement.slot]?.id;
      if (!bedId) return null;

      const offset = reserved.offsets.get(bedId) ?? { dxMm: 0, dyMm: 0 };
      return { x: placement.x + offset.dxMm, y: placement.y + offset.dyMm };
    });

    /**
     * The bed each copy landed on, so the copy carries it. Its position is what decides
     * which plate it stands on, but a copy planned onto a bed is a copy that belongs to
     * it, and the stored membership is what a printer switch shifts the models by.
     */
    const assignedPlateIds = entries.map((_, index) => {
      const placement = placedByEntry.get(index);
      if (!placement) return undefined;
      return placement.bedId ?? reserved.added[placement.slot]?.id;
    });

    const createdIds: string[] = [];
    const pastedModels: LoadedModel[] = entries.map((entry, index) => {
      const id = uuidv4();
      createdIds.push(id);

      const geometry = cloneGeometryWithBounds(entry.geometry, { shared: true });

      const center = assignedCenters[index] ?? { x: centerX, y: centerY };

      return {
        id,
        name: pastedModelName(entry.name, _),
        fileUrl: '',
        fileSizeBytes: entry.fileSizeBytes,
        geometry,
        transform: {
          position: new THREE.Vector3(center.x, center.y, entry.transform.position.z),
          rotation: entry.transform.rotation.clone(),
          scale: entry.transform.scale.clone(),
        },
        visible: true,
        color: entry.color,
        polygonCount: entry.polygonCount,
        meshModifiers: undefined,
        isSupportGeometry: entry.isSupportGeometry,
        linkGroupId: entry.linkGroupId,
        materialProfileId: entry.materialProfileId,
        materialBaseColor: entry.materialBaseColor,
        bodyMaterialProfileIds: entry.bodyMaterialProfileIds,
        bodyColors: entry.bodyColors,
        ...(assignedPlateIds[index] ? { plateId: assignedPlateIds[index] } : {}),
      };
    });

    // The live list, not this render's: adding beds for the overflow shifts the models
    // standing on the beds the cascade re-laid, and the paste must not undo that.
    const nextModels = [...modelsRef.current, ...pastedModels];
    commitModels(nextModels);

    if (createdIds.length > 0) {
      setActiveModelId(createdIds[0]);
      setSelectedModelIds(createdIds);

      schedulePostPaint(() => {
        beginSupportStateBatch();
        beginSupportStateBatch();
        withCleanup(() => {
          pasteModelSupports(
            pastedModels.flatMap((pastedModel, index) => {
              const sourceEntry = entries[index];
              if (!sourceEntry?.supportClipboard) return [];
              return [{
                payload: sourceEntry.supportClipboard,
                targetModelId: pastedModel.id,
                sourceTransform: sourceEntry.transform,
                targetTransform: pastedModel.transform,
              }];
            }),
            { recordHistory: false },
          );
        }, () => {
          endSupportStateBatch();
          endSupportStateBatch();
        });

        // The support state is only part of this step when a copied model brought some
        // with it: cloning it for a paste that carries none is the expensive half of
        // pasting into a scene that has supports of its own.
        const pasteCarriesSupports = entries.some((entry) => entry.supportClipboard != null);

        const before = captureSceneSnapshot(beforeModels, beforeActiveModelId, beforeSelectedModelIds, {
          includeSupportState: pasteCarriesSupports,
          ...(pasteCarriesSupports ? { supportStateOverride: supportStateBefore } : {}),
          ...(plannedBeds > 0
            ? { plates: platesBefore, activePlateId: activePlateIdRef.current }
            : {}),
        });
        const after = captureSceneSnapshot(nextModels, createdIds[0], createdIds, {
          includeSupportState: pasteCarriesSupports,
          ...(plannedBeds > 0
            ? { plates: reserved.plates, activePlateId: activePlateIdRef.current }
            : {}),
        });
        pushSceneSnapshotHistory(before, after, pasteModelsLabel(createdIds.length));
      });
    }

    return createdIds;
  }, [_, activeModelId, activePlateRect, cloneGeometryWithBounds, defaultImportCenterXY.x, defaultImportCenterXY.y, footprintForTransform, liveFramesFor, modelClipboard, models, pushSceneSnapshotHistory, selectedModelIds, view3dSettings]);

  const duplicateModelWithTransforms = useCallback((
    sourceId: string,
    transforms: ModelTransform[],
    sourceTransform?: ModelTransform | null,
    options?: {
      /**
       * Set when the same run added the beds these copies land on — a duplicate that
       * overflowed the plate. The beds are then part of this step, so one undo takes the
       * copies back and the beds with them rather than leaving empty beds behind.
       */
      platesBefore?: { plates: ScenePlate[]; activePlateId: string };
      /** The beds as they stand after the addition. Defaults to the hook's own list. */
      platesAfter?: { plates: ScenePlate[]; activePlateId: string };
    },
  ) => {
    if (transforms.length === 0) return [] as string[];

    const source = models.find((m) => m.id === sourceId);
    if (!source) return [] as string[];
    const supportClipboard = captureModelSupportsToClipboard(sourceId);

    const platesBefore = options?.platesBefore;
    const before = captureSceneSnapshot(models, activeModelId, selectedModelIds, {
      includeSupportState: true,
      ...(platesBefore ? { plates: platesBefore.plates, activePlateId: platesBefore.activePlateId } : {}),
    });

    const resolvedGroupId = source.groupId ?? `group-${uuidv4()}`;
    const resolvedGroupName = source.groupName ?? source.name;

    const createdIds: string[] = [];
    const newModels: LoadedModel[] = transforms.map((nextTransform, index) => {
      const id = uuidv4();
      createdIds.push(id);

      const geometry = cloneGeometryWithBounds(source.geometry, { shared: true });

      return {
        id,
        name: duplicatedModelName(source.name, index + 1, _),
        groupId: resolvedGroupId,
        groupName: resolvedGroupName,
        fileUrl: source.fileUrl,
        sourcePath: source.sourcePath,
        fileSizeBytes: source.fileSizeBytes,
        geometry,
        transform: {
          position: nextTransform.position.clone(),
          rotation: nextTransform.rotation.clone(),
          scale: nextTransform.scale.clone(),
        },
        visible: source.visible,
        color: source.color,
        polygonCount: source.polygonCount,
        meshModifiers: undefined,
        isSupportGeometry: source.isSupportGeometry,
        linkGroupId: source.linkGroupId,
        materialProfileId: source.materialProfileId,
        materialBaseColor: source.materialBaseColor,
        bodyMaterialProfileIds: source.bodyMaterialProfileIds,
        bodyColors: source.bodyColors,
      };
    });

    const originalSourceTransform = {
      position: source.transform.position.clone(),
      rotation: source.transform.rotation.clone(),
      scale: source.transform.scale.clone(),
    };

    // Apply source-support transform before model commit so support state can
    // never visually lag behind the moved source model during duplicate apply.
    beginSupportStateBatch();
    beginSupportStateBatch();
    withCleanup(() => {
      if (sourceTransform && !transformsEqual(source.transform, sourceTransform)) {
        transformSupportsForModel(sourceId, source.transform, sourceTransform);
      }

      const withSourceGroup = models.map((model) => {
        if (model.id !== sourceId) return model;
        const shouldUpdateGroup = model.groupId !== resolvedGroupId || model.groupName !== resolvedGroupName;
        const shouldUpdateTransform = !!sourceTransform;
        if (!shouldUpdateGroup && !shouldUpdateTransform) return model;
        return {
          ...model,
          groupId: resolvedGroupId,
          groupName: resolvedGroupName,
          transform: sourceTransform
            ? {
              position: sourceTransform.position.clone(),
              rotation: sourceTransform.rotation.clone(),
              scale: sourceTransform.scale.clone(),
            }
            : model.transform,
        };
      });

      const nextModels = [...withSourceGroup, ...newModels];
      commitModels(nextModels);

      // One write for every copy: the merge and the store's own index rebuild
      // are per-write, so pasting them one at a time cost N of each.
      pasteModelSupports(
        newModels.map((model) => ({
          payload: supportClipboard as SupportClipboardPayload,
          targetModelId: model.id,
          sourceTransform: originalSourceTransform,
          targetTransform: model.transform,
        })),
        { recordHistory: false },
      );

      if (createdIds.length > 0) {
        setActiveModelId(createdIds[0]);
        setSelectedModelIds([sourceId, ...createdIds]);

        const nextSelected = [sourceId, ...createdIds];
        const after = captureSceneSnapshot(nextModels, createdIds[0], nextSelected, {
          includeSupportState: true,
          ...(platesBefore
            ? {
                plates: options?.platesAfter?.plates ?? platesRef.current,
                activePlateId: options?.platesAfter?.activePlateId ?? activePlateIdRef.current,
              }
            : {}),
        });
        pushSceneSnapshotHistory(before, after, createdIds.length === 1 ? duplicateModelLabel(source.name) : duplicateModelsLabel(createdIds.length));
      }
    }, () => {
      endSupportStateBatch();
      endSupportStateBatch();
    });

    return createdIds;
  }, [_, activeModelId, cloneGeometryWithBounds, models, pushSceneSnapshotHistory, selectedModelIds]);

  // LYS Import (1-step) — dispatched via plugin registry

  type SceneImportRunOptions = {
    suppressProgress?: boolean;
    suppressReport?: boolean;
    suppressRecentTracking?: boolean;
    suppressPlacementPrompt?: boolean;
    suppressRepair?: boolean;
    sourcePath?: string | null;
    sourcePaths?: Array<string | null | undefined>;
    /** Restore without an undo step, and start the history empty (autosave recovery). */
    suppressHistory?: boolean;
  };

  const shouldAutoRepairSceneImports = useCallback((options?: SceneImportRunOptions): boolean => {
    if (options?.suppressRepair) return false;
    return getSavedImportDefaultsSettings().autoRepairScenes;
  }, []);

  const handleImportPluginSceneFile = useCallback(async (file: File, options?: SceneImportRunOptions): Promise<boolean> => {
    const extension = getSceneExtension(file.name);
    if (!extension || extension === '.voxl') {
      console.warn(`[SceneCollection] Unsupported scene file: ${file.name}`);
      if (!options?.suppressReport) {
        emitSceneImportReport(reportUnsupportedSceneFile(file.name, _), 'error');
      }
      return false;
    }

    const pluginImport = scenePluginImportHandlersByExtension.get(extension.toLowerCase());
    if (!pluginImport) {
      console.warn(`[SceneCollection] No registered scene import handler for ${extension}.`);
      if (!options?.suppressReport) {
        emitSceneImportReport(reportNoSceneImportHandler(extension, _), 'error');
      }
      return false;
    }

    if (!options?.suppressRecentTracking) {
      trackRecentOpenedFiles([file], 'scene', { sourcePaths: [options?.sourcePath] });
    }

    if (!options?.suppressProgress) {
      setImportProgress({
        active: true,
        type: 'scene',
        label: importLabelFileType(pluginImport.fileType.displayName, _),
        detail: file.name,
        progress: null,
      });
    }

    await waitForUiYield();

    // Holds a native import's meshes until the scene has them.
    let nativeLease: { core: TauriCoreModule; leaseId: string } | null = null;

    return withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const autoRepairScenes = shouldAutoRepairSceneImports(options);
        const core = pluginImport.native ? await loadTauriCore() : null;
        let normalizedPayloads: PluginSceneImportPayload[];
        if (core) {
          const result = await importWithNativePlugin(
            core,
            pluginImport.pluginId,
            file,
            filePathOf(file) || options?.sourcePath || undefined,
          );
          nativeLease = { core, leaseId: result.leaseId };
          normalizedPayloads = nativeScenePayloads(result)
            .map(({ payload, resident }) => normalizePluginSceneImportPayload(payload, resident))
            .filter((p): p is PluginSceneImportPayload => p !== null);
        } else {
          if (!pluginImport.handler) {
            throw new Error(`${pluginImport.fileType.displayName} import needs the desktop app.`);
          }
          const importResult = await pluginImport.handler(file, pluginImport.fileType);

          if (!importResult.success) {
            throw new Error(importResult.error || `${pluginImport.fileType.displayName} import failed.`);
          }

          // Support both single-payload and array-payload plugins (e.g. multi-model LYS import).
          const rawPayloads = Array.isArray(importResult.payload)
            ? (importResult.payload as unknown[])
            : [importResult.payload];

          normalizedPayloads = rawPayloads
            .map((p) => normalizePluginSceneImportPayload(p))
            .filter((p): p is PluginSceneImportPayload => p !== null);
        }

        if (normalizedPayloads.length === 0) {
          throw new Error(`Plugin "${pluginImport.pluginId}" returned an unsupported scene payload.`);
        }

        // A scene whose models were hollowed before export carries the cavity as a
        // second mesh, so the model alone slices filled. Ask before baking it in:
        // the answer decides the geometry every stage below works on, so it is
        // settled here, before any of it runs.
        const hollowedPayloads = normalizedPayloads.filter(
          (p) => (p.resident ? p.resident.shell !== null : readPayloadCavity(p) !== null),
        );
        let bakeImportedHollowing = true;
        if (hollowedPayloads.length > 0 && !options?.suppressPlacementPrompt) {
          const choice = await requestSceneImportHollowingChoice({
            source: extension.slice(1).toUpperCase(),
            fileName: file.name,
            modelCount: normalizedPayloads.length,
            hollowedModelCount: hollowedPayloads.length,
          });
          bakeImportedHollowing = choice === 'bake';
        }

        // Indexed by payload, so the stages below keep the file's order.
        const processedItems = new Array<{
          normalized: PluginSceneImportPayload;
          processed: GeometryWithBounds;
        }>(normalizedPayloads.length);
        // Each baked model's shell as it was before the cavity joined it, read
        // back below when the modifiers are stored.
        const shellSnapshotByPayload = new Map<
          PluginSceneImportPayload,
          { sourcePositionsBase64: string; sourcePositionCount: number }
        >();
        await runWithConcurrency([...normalizedPayloads.keys()], computeImportBatchConcurrency(normalizedPayloads.length), async (i) => {
          const normalized = normalizedPayloads[i];
          const prepOptions: ProcessGeometryOptions = {
            center: false,
            nativeProcessingMode: autoRepairScenes ? 'auto' : 'none',
            skipClassification: skipsNativePassForModelOnly(
              normalized.skipClassification === true,
              autoRepairScenes,
            ),
            onNativeProcessingStage: (stage) => {
              if (options?.suppressProgress) return;

              if (stage === 'repairing') {
                setImportProgress({
                  active: true,
                  type: 'scene',
                  label: importLabelFileType(pluginImport.fileType.displayName, _),
                  detail: normalizedPayloads.length > 1
                    ? importDetailAutoRepairingMesh(i + 1, normalizedPayloads.length, _)
                    : importDetailAutoRepairingFile(file.name, _),
                  progress: null,
                });
                return;
              }

              if (stage === 'analyzing') {
                setImportProgress({
                  active: true,
                  type: 'scene',
                  label: importLabelFileType(pluginImport.fileType.displayName, _),
                  detail: normalizedPayloads.length > 1
                    ? importDetailInspectingMesh(i + 1, normalizedPayloads.length, _)
                    : importDetailInspectingFile(file.name, _),
                  progress: null,
                });
                return;
              }

              if (stage === 'classifying') {
                setImportProgress({
                  active: true,
                  type: 'scene',
                  label: importLabelFileType(pluginImport.fileType.displayName, _),
                  detail: normalizedPayloads.length > 1
                    ? importDetailClassifyingMesh(i + 1, normalizedPayloads.length, _)
                    : importDetailClassifyingFile(file.name, _),
                  progress: null,
                });
              }
            },
          };

          const { resident } = normalized;
          if (resident && core) {
            const { shell, cavity } = resident;
            let meshId = resident.meshId;
            let source = resident.source;
            if (shell && cavity) {
              // The hollowing modifier keeps the cavity either way, as for a TS handler:
              // baked in, or kept for Interior View and a later bake.
              const cavitySnapshot = await readResidentSnapshot(core, cavity.meshId, cavity.triangleCount);
              const hollowing = normalized.meshModifiers?.hollowing;
              if (hollowing) {
                normalized.meshModifiers = {
                  ...normalized.meshModifiers,
                  hollowing: {
                    ...hollowing,
                    cavityPositionsBase64: cavitySnapshot.base64,
                    cavityPositionCount: cavitySnapshot.count,
                  },
                };
              }
              if (bakeImportedHollowing) {
                // The shell is what Remove Hollowing restores.
                const shellSnapshot = await readResidentSnapshot(core, shell.meshId, shell.source.triangleCount);
                shellSnapshotByPayload.set(normalized, {
                  sourcePositionsBase64: shellSnapshot.base64,
                  sourcePositionCount: shellSnapshot.count,
                });
                await dropNativeMeshes(core, [shell.meshId, cavity.meshId])
                  .catch((error: unknown) => console.warn('[SceneCollection] could not drop', error));
              } else {
                await dropNativeMeshes(core, [resident.meshId, cavity.meshId])
                  .catch((error: unknown) => console.warn('[SceneCollection] could not drop', error));
                meshId = shell.meshId;
                source = shell.source;
              }
            }
            processedItems[i] = { normalized, processed: await processResidentMesh(core, [meshId], source, prepOptions) };
            return;
          }

          let geometry = normalized.geometry!;
          // Bake the cavity in first, so classification and the BVH describe the
          // hollow solid rather than the shell that encloses it.
          if (bakeImportedHollowing) {
            const cavity = readPayloadCavity(normalized);
            if (cavity) {
              const shellTris = countTriangles(geometry);
              // The shell before the cavity joins it is what Remove Hollowing
              // restores, and this is the last point it exists on its own.
              try {
                shellSnapshotByPayload.set(normalized, snapshotGeometryPositions(geometry));
              } catch (error) {
                console.warn('[SceneCollection] Could not snapshot the pre-hollow shell', error);
              }
              geometry = mergeCavityIntoShell(geometry, cavity);
              console.log(
                `[SceneCollection] Baked cavity into model: ${shellTris.toLocaleString()} + `
                + `${(cavity.index.length / 3).toLocaleString()} = `
                + `${countTriangles(geometry).toLocaleString()} triangles`,
              );
            }
          }
          processedItems[i] = { normalized, processed: await processGeometry(geometry, prepOptions) };
        });

        // Determine if any model is off-plate (check all)
        const sourceCandidates = processedItems.map(({ normalized, processed }) => ({
          geometry: processed,
          transform: {
            position: normalized.transform.position.clone(),
            rotation: normalized.transform.rotation.clone(),
            scale: normalized.transform.scale.clone(),
          },
        }));
        const offPlateCount = sourceCandidates.filter(
          (c) => !isModelFootprintInsidePlate({ geometry: c.geometry, transform: c.transform }),
        ).length;

        // Preserve authored placement by default. Only auto-arrange if models are off-plate
        // and the user explicitly chooses auto-arrange in the prompt.
        let shouldAutoArrangeOnImport = false;
        if (offPlateCount > 0 && !options?.suppressPlacementPrompt) {
          const choice = await requestSceneImportPlacementChoice({
            source: extension.slice(1).toUpperCase(),
            fileName: file.name,
            modelCount: normalizedPayloads.length,
            offPlateModelCount: offPlateCount,
          });
          shouldAutoArrangeOnImport = choice === 'auto_arrange';
        }

        // Arranging waits for the supports: the raft is what stands on the plate, and
        // only the store can measure it. Models land where the file put them first.

        const newModels: LoadedModel[] = [];
        const supportEntries: Array<{
          model: LoadedModel;
          sourceTransform: ModelTransform;
          supportData: PluginSceneImportPayload['supportData'];
        }> = [];

        for (let i = 0; i < processedItems.length; i++) {
          const { normalized, processed } = processedItems[i];
          const { transform: importedTransform, modelId: importedModelId, supportData, meshModifiers } = normalized;

          const originalPosition = importedTransform.position.clone();
          const sourceTransform: ModelTransform = {
            position: originalPosition.clone(),
            rotation: importedTransform.rotation.clone(),
            scale: importedTransform.scale.clone(),
          };

          // The file's own place, which the arrange pass revises once supports exist.
          const finalPosition = originalPosition.clone();
          const finalRotation = importedTransform.rotation;

          // Prefer the source file's own object name; fall back to the imported
          // filename (with an index when the container held several models).
          const modelName = normalized.objName
            ? sanitizeImportedModelDisplayName(normalized.objName)
            : processedItems.length === 1
              ? sanitizeImportedModelDisplayName(file.name)
              : `${sanitizeImportedModelDisplayName(file.name)} (${i + 1})`;

          const model: LoadedModel = {
            id: importedModelId || uuidv4(),
            name: modelName,
            fileUrl: '',
            fileSizeBytes: file.size,
            geometry: processed,
            transform: {
              position: finalPosition,
              rotation: finalRotation,
              scale: importedTransform.scale,
            },
            visible: true,
            color: '#a3a3a3',
            polygonCount: countTriangles(processed.geometry),
            meshModifiers: undefined,
          };

          // Store meshModifiers externally so model objects stay lightweight
          if (meshModifiers) {
            const stored = cloneMeshModifiersShallow(meshModifiers);
            const hollowing = (stored as ModelMeshModifiers).hollowing;
            if (hollowing?.enabled && hollowing.cavityPositionsBase64) {
              // `bakedIntoGeometry` is what the hollowing panel trusts when it
              // decides whether the cavity is already in the mesh, so it has to
              // follow the choice rather than the file's own claim. Declining
              // keeps the cavity for Interior View and leaves the panel able to
              // bake it later.
              // The shell snapshot rides along when the cavity was baked, so
              // Remove Hollowing has a solid to put back.
              const shellSnapshot = shellSnapshotByPayload.get(normalized);
              (stored as ModelMeshModifiers).hollowing = {
                ...hollowing,
                bakedIntoGeometry: bakeImportedHollowing,
                ...(shellSnapshot ?? {}),
              };
            }
            storeModelMeshModifiers(model.id, stored);
          }

          newModels.push(model);
          supportEntries.push({ model, sourceTransform, supportData });
        }

        if (newModels.length === 0) {
          throw new Error(`Plugin "${pluginImport.pluginId}" returned no importable models.`);
        }

        commitModels((prev) => [...prev, ...newModels]);
        setActiveModelId(newModels[newModels.length - 1].id);
        setSelectedModelIds(newModels.map((m) => m.id));

        // A rough arrangement on the raft each model stands on, now that the supports
        // are in the store. The Arrange tool is where a careful nesting is asked for.
        const arrangeImportedModels = () => {
          if (!shouldAutoArrangeOnImport || newModels.length === 0) return;

          const bedWidth = view3dSettings.widthMm;
          const bedDepth = view3dSettings.depthMm;
          const { minX: localMinX, minY: localMinY } = plateLocalRect(view3dSettings);

          /** A model's footprint at a given Z, grown to the raft standing beside it. */
          const footprintAt = (model: LoadedModel, rotationZ: number, reach: { x: number; y: number }) => {
            const mesh = computeProjectedFootprintSize(
              model.geometry,
              new THREE.Euler(
                model.transform.rotation.x,
                model.transform.rotation.y,
                rotationZ,
                model.transform.rotation.order,
              ),
              model.transform.scale,
            );
            return { width: mesh.width + reach.x, depth: mesh.depth + reach.y };
          };

          const byId = new Map(newModels.map((model) => [model.id, model]));
          const turnOf = new Map<string, number>();
          const items: ShelfItem[] = newModels.map((model) => {
            const currentZ = model.transform.rotation.z;
            const turnedZ = currentZ + (Math.PI / 2);
            turnOf.set(model.id, turnedZ);
            const bare = computeProjectedFootprintSize(
              model.geometry, model.transform.rotation, model.transform.scale,
            );
            // Only what stands on the plate: the raft around the model's roots.
            const raft = estimateRaftBoundsForModel(model.id);
            const reach = raft
              ? {
                x: Math.max(0, (raft.maxX - raft.minX) - bare.width),
                y: Math.max(0, (raft.maxY - raft.minY) - bare.depth),
              }
              : { x: 0, y: 0 };
            const asIs = footprintAt(model, currentZ, reach);
            // The raft turns with the model, so its reach swaps axes with it.
            const turned = footprintAt(model, turnedZ, { x: reach.y, y: reach.x });
            return {
              id: model.id,
              width: asIs.width,
              depth: asIs.depth,
              turnedWidth: turned.width,
              turnedDepth: turned.depth,
            };
          });

          // Planned in each bed's own millimetres, then resolved: dynamic ordering
          // re-lays the grid as beds are added, so an offset read early goes stale.
          type PlannedSeat = { id: string; x: number; y: number; rotationZ: number };
          const plateLocalSeats: PlannedSeat[][] = [];

          const planSeats = (placements: ReturnType<typeof shelfPack>['placed']): PlannedSeat[] => (
            placements.flatMap((placement) => {
              const model = byId.get(placement.id);
              if (!model) return [];
              return [{
                id: placement.id,
                x: placement.x,
                y: placement.y,
                rotationZ: placement.turned
                  ? turnOf.get(placement.id) ?? model.transform.rotation.z
                  : model.transform.rotation.z,
              }];
            })
          );

          const packBed = (pending: ShelfItem[]) => shelfPack(pending, {
            widthMm: bedWidth,
            depthMm: bedDepth,
            spacingMm: IMPORT_ARRANGE_SPACING_MM,
          });

          let pending = items;
          const existingPlateIds = platesRef.current.map((plate) => plate.id);

          // The beds the scene already has, in order.
          for (let i = 0; i < existingPlateIds.length; i += 1) {
            if (pending.length === 0) break;
            const result = packBed(pending);
            plateLocalSeats[i] = planSeats(result.placed);
            const spilled = new Set(result.spilled);
            pending = pending.filter((entry) => spilled.has(entry.id));
          }

          // Then a bed for each spill, still only planned.
          const newBedSeats: PlannedSeat[][] = [];
          let guard = 0;
          while (pending.length > 0 && guard < MAX_IMPORT_PLATES) {
            guard += 1;
            const result = packBed(pending);

            if (result.placed.length === 0) {
              // Too large for an empty bed in either pose: it takes one on its own,
              // overhanging, rather than being left adrift off every plate.
              const stranded = pending[0];
              const model = byId.get(stranded.id);
              newBedSeats.push([{
                id: stranded.id,
                x: bedWidth * 0.5,
                y: bedDepth * 0.5,
                rotationZ: model?.transform.rotation.z ?? 0,
              }]);
              pending = pending.slice(1);
              continue;
            }

            newBedSeats.push(planSeats(result.placed));
            const spilled = new Set(result.spilled);
            pending = pending.filter((entry) => spilled.has(entry.id));
          }

          // Every bed at once, so the grid settles before any offset is read.
          const reserved = newBedSeats.length > 0
            ? addPlatesRef.current(newBedSeats.length)
            : null;

          const seats = new Map<string, { x: number; y: number; rotationZ: number }>();
          const placeOnBed = (plateId: string, planned: PlannedSeat[] | undefined) => {
            if (!planned || planned.length === 0) return;
            const { dxMm, dyMm } = reserved
              ? reserved.offsets.get(plateId) ?? plateOffsetForRef.current(plateId)
              : plateOffsetForRef.current(plateId);
            for (const seat of planned) {
              seats.set(seat.id, {
                x: localMinX + dxMm + seat.x,
                y: localMinY + dyMm + seat.y,
                rotationZ: seat.rotationZ,
              });
            }
          };

          existingPlateIds.forEach((plateId, index) => placeOnBed(plateId, plateLocalSeats[index]));
          newBedSeats.forEach((planned, index) => {
            const plate = reserved?.added[index];
            if (plate) placeOnBed(plate.id, planned);
          });

          const moved = newModels.filter((model) => {
            const seat = seats.get(model.id);
            if (!seat) return false;
            return Math.abs(seat.x - model.transform.position.x) > 1e-6
              || Math.abs(seat.y - model.transform.position.y) > 1e-6
              || Math.abs(seat.rotationZ - model.transform.rotation.z) > 1e-6;
          });
          if (moved.length === 0) return;

          const afterById = new Map(moved.map((model) => {
            const seat = seats.get(model.id)!;
            return [model.id, {
              position: new THREE.Vector3(seat.x, seat.y, model.transform.position.z),
              rotation: new THREE.Euler(
                model.transform.rotation.x,
                model.transform.rotation.y,
                seat.rotationZ,
                model.transform.rotation.order,
              ),
              scale: model.transform.scale.clone(),
            }];
          }));

          commitModels((prev) => prev.map((model) => {
            const after = afterById.get(model.id);
            return after ? { ...model, transform: after } : model;
          }));

          // The supports follow their model, in one notify for the whole run.
          beginSupportStateBatch();
          return withCleanup(() => {
            for (const model of moved) {
              const after = afterById.get(model.id);
              if (!after) continue;
              const before = {
                position: model.transform.position.clone(),
                rotation: model.transform.rotation.clone(),
                scale: model.transform.scale.clone(),
              };
              // The model object is the one `newModels` holds, so later reads see the move.
              model.transform = after;
              transformSupportsForModel(model.id, before, after);
            }
          }, () => {
            endSupportStateBatch();
          });
        };

        // Load supports for all models in a single animation frame batch
        const pendingSupports = supportEntries.filter((e) => !!e.supportData);
        if (pendingSupports.length > 0) {
          const applySupports = () => {
            beginSupportStateBatch();
            withCleanup(() => {
              for (const { model, sourceTransform, supportData } of pendingSupports) {
                applyImportDefaultsToRaftState();
                // Bind these supports to THIS model. The plugin already stamps a
                // modelId, but nothing verified it matched the id the host assigned
                // the model -- so pass the host id and let the store reconcile.
                mergeFromImportFormat(supportData!, model.id);
                if (!transformsEqual(sourceTransform, model.transform)) {
                  transformSupportsForModel(model.id, sourceTransform, model.transform);
                }
              }
            }, () => {
              endSupportStateBatch();
            });
            arrangeImportedModels();
          };
          if (typeof window !== 'undefined') {
            requestAnimationFrame(applySupports);
          } else {
            applySupports();
          }
        } else {
          arrangeImportedModels();
        }

        const totalSupportCount = supportEntries.reduce(
          (sum, e) => sum + countSupportEntries(e.supportData ?? null),
          0,
        );
        if (!options?.suppressReport) {
          emitSceneImportReport(
            reportImportedScene(extension.slice(1).toUpperCase(), newModels.length, totalSupportCount, 0, _),
            'success',
          );
        }

        console.log(`[SceneCollection] ${extension} import successful: ${newModels.map((m) => m.name).join(', ')}`);
        return true;
      });
      if (outcome.ok) return outcome.value;
      const err = outcome.error;
      console.error('[SceneCollection] Failed to process plugin scene geometry:', err);
      const msg = err instanceof Error ? err.message : String(err);
      if (!options?.suppressReport) {
        emitSceneImportReport(reportSceneImportFailed(msg, _), 'error');
      }
      if (!options?.suppressReport && typeof window !== 'undefined') {
        window.alert(alertSceneImportFailed(msg, _));
      }
      return false;
    }, () => {
      if (nativeLease) void nativeLease.core.invoke('mesh_store_release_lease', { leaseId: nativeLease.leaseId }).catch(() => undefined);
      if (!options?.suppressProgress) {
        setImportProgress({
          active: false,
          type: null,
          label: '',
          detail: '',
          progress: null,
        });
      }
    });
  }, [_, emitSceneImportReport, findFreeSpotCentersForModels, getSceneExtension, isModelFootprintInsidePlate, processGeometry, requestMissingPrinterPluginChoice, requestSceneImportHollowingChoice, requestSceneImportPlacementChoice, scenePluginImportHandlersByExtension, setActiveModelId, commitModels, setSelectedModelIds, shouldAutoRepairSceneImports, trackRecentOpenedFiles, view3dSettings, waitForUiYield]);

  const handleImportVoxlFile = useCallback(async (file: File, options?: SceneImportRunOptions): Promise<boolean> => {
    // The file's own path, when it has one: Rust then opens the scene from disk and
    // none of its bytes enter the webview.
    const voxlPath = filePathOf(file) || options?.sourcePath || undefined;
    if (!options?.suppressRecentTracking) {
      trackRecentOpenedFiles([file], 'scene', { sourcePaths: [voxlPath] });
    }

    if (!options?.suppressProgress) {
      setImportProgress({
        active: true,
        type: 'scene',
        label: importLabelVoxlScene(_),
        detail: file.name,
        progress: null,
      });
    }

    await waitForUiYield();

    return withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const autoRepairScenes = shouldAutoRepairSceneImports(options);
        const importStarted = performance.now();
        let committedAt = 0;
        const core = voxlPath ? await loadTauriCore() : null;
        let parsed: ParsedVoxlResult;
        if (voxlPath && core) {
          parsed = voxlDocumentFromNative(await openVoxlNative(voxlPath));
        } else {
          // Peek at the first 6 bytes to detect the container. The binary container
          // starts with "VOXL" magic (0x56 0x4F 0x58 0x4C) + uint16 version >= 2;
          // anything else is either an obsolete V1 scene or not a VOXL file at all.
          const headerBytes = new Uint8Array(await file.slice(0, 6).arrayBuffer());
          if (!isVoxlBinaryV2(headerBytes)) {
            const obsolete = detectObsoleteVoxlVersion(headerBytes);
            if (obsolete) {
              throw new VoxlObsoleteVersionError(obsolete);
            }
            throw new Error('Not a VOXL file: the VOXL binary header is missing.');
          }
          parsed = await parseVoxlBinaryV2(new Uint8Array(await file.arrayBuffer()));
        }
        const native = parsed.native;
        const parsedAt = performance.now();
        const document: VoxlDocumentV1 = parsed.document;
        const sceneMaterials: unknown[] = Array.isArray(document.materials) ? document.materials : [];

        // Check the printer's plugin before inflating a single mesh: a scene owned by
        // an uninstalled plugin can only keep geometry, and the answer decides whether
        // this load is worth starting at all.
        let skipPrinterMetadata = false;
        const recordedPrinterEarly = document.meta?.printer;
        if (recordedPrinterEarly) {
          const installedEarly = findPrinterProfileForBundle(recordedPrinterEarly, getProfileStoreSnapshot());
          const missing = installedEarly?.missingPlugin;
          if (missing) {
            const recordedName = typeof recordedPrinterEarly.printer.name === 'string'
              ? recordedPrinterEarly.printer.name
              : undefined;
            const choice = await requestMissingPrinterPluginChoice({
              pluginName: missing.name,
              ...(recordedName ? { printerName: recordedName } : {}),
            });
            if (choice === 'manage') return false;
            skipPrinterMetadata = true;
          }
        }
        const bodyChunks = parsed.bodyChunks;
        // File chunks adopted for the imported models; awaited before they land.
        const adoptPromises: Array<Promise<unknown>> = [];
        const resolvedMeshBytes: Map<string, Uint8Array> = parsed.meshBytes;
        const resolvedOriginalMeshBytes = parsed.originalMeshBytes;
        const originalMeshChunks = parsed.originalMeshChunks;
        // sourceVersion is 3.1 only when the file actually carries modifier
        // chunks; anything lower is treated as inline for format preservation.
        lastLoadedVoxlFormatChunkedRef.current = parsed.sourceVersion >= 3.1;

        // The file's plates, read once: the models below are stamped with the
        // plate they stand on, and the scene adopts the list after they land.
        const scenePlates = readScenePlates(document.scene);
        const importedPlateIds = new Set(scenePlates.plates.map((plate) => plate.id));
        const importedDefaultPlateId = scenePlates.plates[0]?.id;
        /** A model's plate, when the file names one of its own; otherwise its first. */
        const plateIdForImport = (raw?: string): string | undefined =>
          raw && importedPlateIds.has(raw) ? raw : importedDefaultPlateId;

        const existingIds = new Set(modelsRef.current.map((model) => model.id));
        const idMap = new Map<string, string>();
        const importedModels: LoadedModel[] = [];
        let skippedModels = 0;

        // Identical-geometry dedup: a scene with N copies of one mesh (e.g. a
        // Fill-Plate bed) stores N identical payloads, and decode + SHA-256 +
        // native repair per copy dominates load time. Build each UNIQUE mesh
        // once (keyed by its content SHA) and share the result for duplicates
        // via the existing cloneGeometryWithBounds({ shared: true }) — the same
        // path duplicate/paste already use.
        const builtGeometryByHash = new Map<string, GeometryWithBounds>();
        let dedupHits = 0;

        // Build every unique mesh, a couple at a time, before the placement loop.
        // Placement stays in order below because it depends on what is already on the
        // plate; building does not. Each build is a native round trip with serial
        // phases (parse, classify) around a parallel one, so two in flight let
        // one model's serial phase run during another's. The hash is computed here once
        // per model and reused by the loop, so neither the content hash nor the
        // integrity check is paid twice.
        //
        // The `classification` a `MODL` entry carries is **not** used. It is a boundary
        // into the soup the file stores, and a file written before the mesh chunk's
        // signature could see a reordered soup pairs it with a different order: the
        // boundary then cuts a slab out of the model and paints it as support. A count
        // check cannot tell those apart, so the loader classifies the payload it just
        // built and the sections come from that answer. Cost: one classify per model on
        // load — the same pass a fresh STL import pays, done natively inside the loader
        // rather than as a second round trip.
        const buildOptionsFor = (model: (typeof document.models)[number]): ProcessGeometryOptions => ({
          nativeProcessingMode: autoRepairScenes ? 'auto' : 'none',
          assumeSupportGeometry: model.isSupportGeometry,
          skipClassification: model.isSupportGeometry,
        });
        const hashByModelId = new Map<string, string>();
        /** Content hashes whose built geometry is still the mesh the file stores. */
        const storedHashes = new Set<string>();
        const uniqueBuilds = new Map<
          string,
          {
            bytes?: Uint8Array;
            range?: VoxlFileRange;
            name: string;
            model: (typeof document.models)[number];
          }
        >();
        for (const [index, model] of document.models.entries()) {
          const meshRef = model.mesh;
          const bytes = resolvedMeshBytes.get(model.id);
          const range = native?.meshRanges.get(model.id);
          if (!meshRef || meshRef.mode !== 'embedded-chunk' || (!bytes && !range)) continue;
          const declaredSha = typeof meshRef.sha256 === 'string' && meshRef.sha256.trim().length > 0
            ? meshRef.sha256.trim().toLowerCase()
            : undefined;
          // A chunk left in the file has no bytes here to hash. Its identity inside the
          // file is its chunk anyway — a V3 duplicate points at the owner's chunk — so the
          // chunk index is the dedup key, and it is stable for the whole parse.
          const contentHash = declaredSha
            ?? (range
              ? `chunk:${typeof meshRef.chunkIndex === 'number' ? meshRef.chunkIndex : index}`
              : await sha256Hex(bytes!));
          hashByModelId.set(model.id, contentHash);
          if (builtGeometryByHash.has(contentHash) || uniqueBuilds.has(contentHash)) continue;
          uniqueBuilds.set(contentHash, {
            ...(bytes ? { bytes } : { range: range! }),
            name: meshRef.fileName?.trim() || `${model.name || 'model'}.stl`,
            model,
          });
        }
        if (uniqueBuilds.size > 0) {
          let finished = 0;
          const buildCount = uniqueBuilds.size;
          // Every mesh's occlusion bake is left in flight rather than awaited per
          // model: it is the GPU's work (0.4-1.2 s a model on the scene this was
          // measured against) while the remaining meshes are still being parsed
          // and classified, and running them one model at a time left the
          // GPU idle for most of the load. They are all awaited below, before any
          // model is placed, so each one's first frame still carries its occlusion
          // — the pop-in that baking after the fact produced.
          const pendingOcclusionBakes: Array<Promise<boolean>> = [];
          await runWithConcurrency([...uniqueBuilds], computeImportBatchConcurrency(buildCount), async ([hash, spec]) => {
            const outcome = await attemptAsync(async () => {
              const options = {
                ...buildOptionsFor(spec.model),
                _deferOcclusionBake: (bake: Promise<boolean>) => pendingOcclusionBakes.push(bake),
              };
              let built: GeometryWithBounds;
              if (spec.range) {
                const load = await loadVoxlMesh(spec.range, wantsLoaderClassification(options));
                built = await processResidentMesh(core!, load.bodies.map((body) => body.meshId), residentPrepSource(load), {
                  ...options,
                  bakedClassification: load.report ?? undefined,
                });
                if (residentMeshId(built.geometry) === load.bodies[0]?.meshId) storedHashes.add(hash);
              } else {
                built = await loadMeshGeometry(spec.bytes!, spec.name, options);
              }
              builtGeometryByHash.set(hash, built);
            });
            if (!outcome.ok) {
              const error = outcome.error;
              // The loop below reports the model as skipped; one mesh that will not
              // build is not worth failing the whole scene over.
              console.error(`[SceneCollection] Failed building VOXL mesh "${spec.model.name}"`, error);
            }
            finished += 1;
            setImportProgress({
              active: true,
              type: 'scene',
              label: importLabelVoxlScene(_),
              detail: importDetailVoxlModel(finished, buildCount, spec.model.name, _),
              progress: null,
            });
          });
          await Promise.all(pendingOcclusionBakes);
        }
        const builtAt = performance.now();

        for (let i = 0; i < document.models.length; i += 1) {
          const model = document.models[i];
          const meshRef = model.mesh;

          if (!meshRef) {
            console.warn(`[SceneCollection] Skipping VOXL model "${model.name}": missing mesh descriptor.`);
            skippedModels += 1;
            continue;
          }

          setImportProgress({
            active: true,
            type: 'scene',
            label: importLabelVoxlScene(_),
            detail: importDetailVoxlModel(i + 1, document.models.length, model.name, _),
            progress: null,
          });

          if (meshRef.mode !== 'embedded-chunk') {
            console.warn(`[SceneCollection] Skipping VOXL model "${model.name}": mesh mode \"${meshRef.mode}\" is not importable without embedded mesh data.`);
            skippedModels += 1;
            continue;
          }

          // Mesh bytes arrive pre-decoded from the container's MESH chunks, or
          // were loaded natively from the opened file by the build pass.
          const meshDataBytes = resolvedMeshBytes.get(model.id);
          if (!meshDataBytes && !native?.meshRanges.has(model.id)) {
            console.warn(`[SceneCollection] Skipping VOXL model "${model.name}": missing embedded mesh payload.`);
            skippedModels += 1;
            continue;
          }

          const outcome = await attemptAsync(async () => {
            const bytes = meshDataBytes;

            // Dedup key: the file's own SHA when present, else the content hash
            // (also the integrity value). Compute once; reused as the cache key.
            const declaredSha =
              typeof meshRef.sha256 === 'string' && meshRef.sha256.trim().length > 0
                ? meshRef.sha256.trim().toLowerCase()
                : undefined;
            // Computed by the build pass above; the fallback covers a model it skipped.
            const contentHash = hashByModelId.get(model.id)
              ?? declaredSha
              ?? (bytes ? await sha256Hex(bytes) : `chunk:${typeof meshRef.chunkIndex === 'number' ? meshRef.chunkIndex : i}`);

            const cached = builtGeometryByHash.get(contentHash);
            let geometry: GeometryWithBounds;
            if (cached) {
              // Identical mesh already built — clone, skipping decode + native
              // repair entirely (the expensive part). Integrity was verified on
              // the first occurrence.
              dedupHits += 1;
              console.log(
                `[SceneCollection] Geometry with hash ${contentHash} already processed — cloning it.`,
              );
              geometry = cloneGeometryWithBounds(cached, { shared: true });
            } else {
              // A resident chunk has no bytes here to hash: Rust bounds-checked its
              // range and inflated it to its recorded size. The byte-source path
              // below verifies the declared SHA as before.
              if (declaredSha && bytes) {
                const actual = await sha256Hex(bytes);
                if (actual !== declaredSha) {
                  throw new Error('VOXL integrity check failed (SHA-256 mismatch).');
                }
              }
              // The build pass above builds every unique mesh; reaching here means that
              // build failed, and it already logged why.
              throw new Error(`VOXL mesh for "${model.name}" did not build.`);
            }

            let resolvedId = model.id;
            if (!resolvedId || existingIds.has(resolvedId)) {
              resolvedId = uuidv4();
            }
            existingIds.add(resolvedId);
            idMap.set(model.id, resolvedId);

            const bodyRange = native?.bodyRanges.get(model.id);
            let decodedSplitBodies: GeometryWithBounds[] | undefined;
            if (bodyRange && core) {
              decodedSplitBodies = await residentBodyGeometries(core, bodyRange, geometry.center);
            } else if (bodyChunks?.has(model.id)) {
              decodedSplitBodies = await decodeBodyChunk(bodyChunks.get(model.id) as Uint8Array, geometry.center);
            }
            const polygonCount = countTriangles(geometry.geometry);
            const color = clampHexColor(model.color, DEFAULT_MESH_COLOR);
            const importedPlateId = plateIdForImport(model.plateId);

            importedModels.push({
              id: resolvedId,
              name: sanitizeImportedModelDisplayName(model.name),
              fileUrl: '',
              ...(importedPlateId ? { plateId: importedPlateId } : {}),
              sourcePath: model.sourcePath ?? undefined,
              originalRef: model.originalRef,
              fileSizeBytes: model.fileSizeBytes,
              geometry,
              transform: {
                position: new THREE.Vector3(model.transform.position.x, model.transform.position.y, model.transform.position.z),
                rotation: eulerFromGlobalEuler(model.transform.rotation),
                scale: new THREE.Vector3(model.transform.scale.x, model.transform.scale.y, model.transform.scale.z),
              },
              visible: model.visible,
              color,
              polygonCount,
              meshModifiers: undefined,
              autoLift: model.autoLift === true,
              liftRestoreMm: typeof model.liftRestoreMm === 'number' ? model.liftRestoreMm : undefined,
              isSupportGeometry: model.isSupportGeometry,
              linkGroupId: model.linkGroupId,
              // A project saved before models carried a material still has to name one
              // on a multi-tank printer.
              materialProfileId: model.materialProfileId ?? resolveMultiTankImportDefault()?.materialProfileId,
              materialBaseColor: model.materialBaseColor,
              ...(decodedSplitBodies ? { splitBodies: decodedSplitBodies } : {}),
              ...(model.bodyMaterialProfileIds
                ? { bodyMaterialProfileIds: model.bodyMaterialProfileIds.map((id) => id ?? undefined) }
                : {}),
              ...(model.bodyColors
                ? { bodyColors: model.bodyColors.map((color) => color ?? undefined) }
                : {}),
            });
            const imported = importedModels[importedModels.length - 1];

            const meshRange = native?.meshRanges.get(model.id);
            if (meshRange && declaredSha && storedHashes.has(contentHash)) {
              adoptPromises.push(exportManager().then((manager) => manager.adoptFileChunk(imported, 'preview', {
                data: meshRange,
                compression: meshRange.compression,
                uncompressedSize: meshRange.uncompressedSize,
              }, declaredSha)));
            }

            const origRange = native?.originalRanges.get(model.id);
            const origSha = model.originalRef?.sha256?.trim();
            const origMeshChunk = originalMeshChunks?.get(model.id);
            const origMeshBytes = origRange || origMeshChunk ? undefined : resolvedOriginalMeshBytes?.get(model.id);
            if (origRange && origSha) {
              adoptPromises.push(exportManager().then((manager) => manager.adoptFileChunk(imported, 'original', {
                data: origRange,
                compression: origRange.compression,
                uncompressedSize: origRange.uncompressedSize,
              }, origSha)));
            } else if (origRange) {
              void readVoxlFileRange(origRange)
                .then((data) => meshChunkStore.bake({
                  modelId: resolvedId,
                  slot: 'original',
                  signature: `original:${resolvedId}`,
                  precompressed: { data, compression: origRange.compression, uncompressedSize: origRange.uncompressedSize },
                  encode: () => new Uint8Array(0),
                }))
                .catch((error: unknown) => console.warn(`[SceneCollection] Could not read the original mesh of "${model.name}":`, error));
            } else if (origMeshChunk) {
              void meshChunkStore.bake({
                modelId: resolvedId,
                slot: 'original',
                signature: `original:${resolvedId}`,
                precompressed: origMeshChunk,
                encode: () => resolvedOriginalMeshBytes?.get(model.id) ?? new Uint8Array(0),
              });
            } else if (origMeshBytes) {
              void meshChunkStore.bake({
                modelId: resolvedId,
                slot: 'original',
                signature: `original:${resolvedId}`,
                encode: () => origMeshBytes,
              });
            } else {
              const origRefToResolve = model.originalRef ?? (
                typeof model.sourcePath === 'string' && model.sourcePath.trim().length > 0
                  ? { mode: 'external-file' as const, fileName: model.sourcePath }
                  : undefined
              );
              const sidecarPath = resolveOriginalRefSidecar(origRefToResolve, voxlPath);

              if (sidecarPath) {
                try {
                  const sidecarBytes = await readSidecarFileBytes(sidecarPath);
                  if (sidecarBytes) {
                    void meshChunkStore.bake({
                      modelId: resolvedId,
                      slot: 'original',
                      signature: `original:${resolvedId}`,
                      encode: () => sidecarBytes,
                    });
                  }
                } catch (err) {
                  console.warn(`[SceneCollection] Unreadable sidecar file at "${sidecarPath}", falling back to preview:`, err);
                }
              }
            }

            // Store meshModifiers externally so model objects stay lightweight
            if (model.meshModifiers) {
              storeModelMeshModifiers(resolvedId, cloneMeshModifiersShallow(model.meshModifiers));
            }
          });
          if (!outcome.ok) {
            const error = outcome.error;
            console.error(`[SceneCollection] Failed importing embedded VOXL mesh for model "${model.name}"`, error);
            skippedModels += 1;
          }
        }

        if (dedupHits > 0) {
          console.log(
            `[SceneCollection] VOXL load: ${builtGeometryByHash.size} unique mesh(es) built, ` +
            `${dedupHits} duplicate(s) reused (skipped decode + native repair).`,
          );
        }
        await Promise.all(adoptPromises);

        const placedAt = performance.now();

        const sourceTransformsByModelId = new Map<string, ModelTransform>();
        for (const imported of importedModels) {
          sourceTransformsByModelId.set(imported.id, cloneTransform(imported.transform));
        }

        // The file's models stand where its own printer's beds were laid out, and the cascade
        // spaces beds by the build volume: on any other printer every bed but the first is
        // somewhere else, so the models have to make the same move. A model centred on plate 2
        // stays centred on plate 2. The file's supports follow their models, because the shift
        // is the delta against the transforms captured above.
        const recordedLayoutMm = document.meta?.printer?.printer.buildVolumeMm;
        // The origin the file's positions are measured from. A file that does not say is read
        // in the viewer's own, as it always was.
        const fileOriginMode = readPlateOriginMode(document.extensions?.[VOXL_PLATE_ORIGIN_EXTENSION])
          ?? view3dSettings.originMode;
        if (recordedLayoutMm && scenePlates.plates.length > 1) {
          const filePlates = scenePlates.plates.map((plate) => ({ id: plate.id, name: plate.name ?? '' }));
          const shifted = modelsShiftedForRelaidPlates(filePlates, filePlates, importedModels, {
            laidOut: {
              widthMm: recordedLayoutMm.width,
              depthMm: recordedLayoutMm.depth,
              originMode: fileOriginMode,
            },
            // The grid the file's beds were laid out on, which is what its model positions
            // are measured against. A file that does not say was written under the dynamic
            // grid, the only one there was. Without this, opening a scene in the other
            // ordering would leave every model standing where its bed no longer is.
            wasOrdering: readPlateOrdering(document.extensions?.[VOXL_PLATE_ORDERING_EXTENSION])
              ?? DYNAMIC_PLATE_ORDERING,
          });
          if (shifted !== importedModels) importedModels.splice(0, importedModels.length, ...shifted);
        }

        // Saved under the other origin, every position is measured from another point of the
        // bed: every model moves by how far the middle of a bed moves between the two frames,
        // on one plate or many, and its supports follow it through the same delta.
        const originShift = originModeShift({
          was: {
            widthMm: recordedLayoutMm?.width ?? view3dSettings.widthMm,
            depthMm: recordedLayoutMm?.depth ?? view3dSettings.depthMm,
            originMode: fileOriginMode,
          },
          now: {
            widthMm: view3dSettings.widthMm,
            depthMm: view3dSettings.depthMm,
            originMode: view3dSettings.originMode,
          },
        });
        if (originShift.dxMm !== 0 || originShift.dyMm !== 0) {
          const offset = new THREE.Vector3(originShift.dxMm, originShift.dyMm, 0);
          importedModels.splice(0, importedModels.length, ...importedModels.map((model) => ({
            ...model,
            transform: { ...model.transform, position: model.transform.position.clone().add(offset) },
          })));
        }

        // "Off-plate" means standing on none of the file's beds, not off the bed being worked
        // on: reading the active one alone called every model on any other bed out of bounds,
        // which in a multi-plate scene is the whole point of the file. A file that names no
        // plates of its own leaves the beds already here in place, so those are the ones.
        const bedRectsFor = (bedPlates: readonly { id: string }[]): Rect2D[] => computePlateFrames({
          plates: bedPlates,
          footprint: {
            widthMm: view3dSettings.widthMm,
            depthMm: view3dSettings.depthMm,
            originMode: view3dSettings.originMode,
          },
          ordering: plateOrderingRef.current,
        });
        const bedRectsForImport = scenePlates.plates.length > 0
          ? bedRectsFor(scenePlates.plates)
          : bedRectsFor(platesRef.current);
        const offPlateImportedModels = importedModels.filter(
          (model) => !rectStandsOnAnyBed(modelFootprintRect(model), bedRectsForImport),
        );
        const shouldPromptForPlacement = offPlateImportedModels.length > 0 && !options?.suppressPlacementPrompt;

        // Preserve authored placement by default. Only auto-arrange if models are off-plate
        // and the user explicitly chooses auto-arrange in the prompt.
        let shouldAutoArrangeOnImport = false;
        if (shouldPromptForPlacement) {
          const choice = await requestSceneImportPlacementChoice({
            source: 'VOXL',
            fileName: file.name,
            modelCount: importedModels.length,
            offPlateModelCount: offPlateImportedModels.length,
          });
          shouldAutoArrangeOnImport = choice === 'auto_arrange';
        }

        if (importedModels.length > 0) {
          if (shouldAutoArrangeOnImport) {
            const assignedCenters = findFreeSpotCentersForModels(importedModels, 5);
            importedModels.forEach((model, index) => {
              const center = assignedCenters[index];
              if (!center) return;
              model.transform.position.set(center.x, center.y, model.transform.position.z);
            });
          }

          // A cached or older scene can carry a model whose size was never recorded —
          // the writer used to store 0 for unknown, which reads back as "0 B". The
          // document keeps the model's original path when it has one, so the size is
          // one metadata call away. Desktop only: `readNativeFileSize` answers null
          // elsewhere, which leaves the size unknown rather than wrong.
          await Promise.all(importedModels.map(async (model) => {
            if (typeof model.fileSizeBytes === 'number' && model.fileSizeBytes > 0) return;
            const sourcePath = typeof model.sourcePath === 'string' ? model.sourcePath.trim() : '';
            if (!sourcePath) return;
            const size = await readNativeFileSize(sourcePath);
            if (size != null && size > 0) model.fileSizeBytes = size;
          }));

          if (skipPrinterMetadata) {
            for (const model of importedModels) {
              const assigned = Boolean(
                model.materialProfileId
                || model.bodyMaterialProfileIds?.some(Boolean)
                || model.bodyColors?.some(Boolean),
              );
              model.color = model.materialBaseColor ?? (assigned ? DEFAULT_MESH_COLOR : model.color);
              model.materialProfileId = undefined;
              model.materialBaseColor = undefined;
              model.bodyMaterialProfileIds = undefined;
              model.bodyColors = undefined;
            }
          }

          commitModels((prev) => [...prev, ...importedModels]);
          committedAt = performance.now();

          // Everything this file brought in is selected, so a freshly opened scene acts
          // on all of it at once. The file's own selection is deliberately not restored:
          // a saved scene carries one model's worth in most files, and honouring it left
          // an import acting on a single model and looking like the rest were not there.
          // The active model still follows the file, because that is the one the panels
          // read, and falls back to the first imported model when the file names none.
          const mappedActiveId = (document.scene.activeModelId && idMap.get(document.scene.activeModelId))
            || importedModels[0]?.id
            || null;

          setActiveModelId(mappedActiveId);
          setSelectedModelIds(importedModels.map((model) => model.id));

          // The scene's plates: `plates` is canonical, the older `plateName` is the
          // single-plate shorthand a file written before plates carries. A file with
          // no plate list at all leaves this scene's plates as they were, since this
          // path merges into the scene rather than replacing it.
          if (scenePlates.plates.length > 0) {
            setPlates(scenePlates.plates.map((plate) => ({ id: plate.id, name: plate.name ?? '' })));
            setActivePlateId(scenePlates.activePlateId ?? scenePlates.plates[0].id);
          } else if (scenePlates.legacyName) {
            const legacyName = scenePlates.legacyName;
            setPlates((prev) => prev.map((plate, index) => (index === 0 ? { ...plate, name: legacyName } : plate)));
          }

          // A scene built for another printer should not be dropped into this one without
          // a word: its beds were spaced for the machine it names, and when that machine is
          // the bigger the plates do not fit here at all. Read the store fresh rather than
          // the memo, because this callback can run long after it was created.
          const recordedPrinter = document.meta?.printer;
          const recordedVolume = recordedPrinter?.printer.buildVolumeMm;
          const currentPrinter = getActivePrinterProfile(getProfileStoreSnapshot());
          if (recordedPrinter && recordedVolume && currentPrinter && !skipPrinterMetadata) {
            const installed = findPrinterProfileForBundle(recordedPrinter, getProfileStoreSnapshot());
            // Resolving to the profile selected now means the scene is already on its printer.
            if (installed?.id !== currentPrinter.id) {
              const recordedName = typeof recordedPrinter.printer.name === 'string' && recordedPrinter.printer.name.trim().length > 0
                ? recordedPrinter.printer.name
                : undefined;
              const sceneUsesMultiTankMaterials = document.models.some((entry) => (
                !!entry.materialProfileId || (entry.bodyMaterialProfileIds?.some((id) => !!id) ?? false)
              ));
              const requiredMaterialIds = new Set<string>();
              for (const entry of document.models) {
                if (entry.materialProfileId) requiredMaterialIds.add(entry.materialProfileId);
                for (const id of entry.bodyMaterialProfileIds ?? []) {
                  if (id) requiredMaterialIds.add(id);
                }
              }
              const recordedTankMaterials = recordedPrinter.printer.tankMaterials;
              if (Array.isArray(recordedTankMaterials)) {
                for (const id of recordedTankMaterials) {
                  if (typeof id === 'string' && id.length > 0) requiredMaterialIds.add(id);
                }
              }
              const currentMaterialIds = new Set(
                getMaterialProfilesForPrinter(currentPrinter.id, getProfileStoreSnapshot())
                  .map((material) => material.id),
              );
              const currentHasRequiredMaterials = [...requiredMaterialIds]
                .every((id) => currentMaterialIds.has(id));
              setPrinterMismatch({
                bundle: recordedPrinter,
                ...(sceneMaterials.length > 0 ? { materials: sceneMaterials } : {}),
                sceneUsesMultiTankMaterials,
                currentMaterialMode: currentPrinter.materialMode,
                ...(recordedName ? { recordedName } : {}),
                recordedBuildVolumeMm: { ...recordedVolume },
                currentName: currentPrinter.name,
                currentBuildVolumeMm: { ...currentPrinter.buildVolumeMm },
                installedProfileId: installed?.id ?? null,
                currentIsSmaller: buildVolumeIsSmaller(currentPrinter, recordedPrinter),
                currentHasRequiredMaterials,
                ...(installed?.missingPlugin ? { missingPlugin: installed.missingPlugin } : {}),
                importedModelIds: importedModels.map((model) => model.id),
              });
            } else {
              // The scene is already on its printer: adopt the materials and tank
              // assignments it carries so its references resolve here.
              const resolvedId = installed?.id ?? currentPrinter.id;
              const remap = sceneMaterials.length > 0
                ? importSceneMaterials(resolvedId, sceneMaterials)
                : new Map<string, string>();
              remapImportedMaterialReferences(importedModels.map((model) => model.id), remap);
              applyBundleTankAssignments(resolvedId, recordedPrinter, remap);
            }
          } else if (currentPrinter && (sceneMaterials.length > 0 || recordedPrinter?.printer.tankMaterials)) {
            const remap = sceneMaterials.length > 0
              ? importSceneMaterials(currentPrinter.id, sceneMaterials)
              : new Map<string, string>();
            remapImportedMaterialReferences(importedModels.map((model) => model.id), remap);
            if (recordedPrinter) applyBundleTankAssignments(currentPrinter.id, recordedPrinter, remap);
          }
        }

        if (voxlSupportsContainData(document)) {
          const remappedSupports = remapModelIdsInPayload(document.supports, idMap);
          applyImportDefaultsToRaftState();
          mergeFromImportFormat(remappedSupports);

          for (const imported of importedModels) {
            const sourceTransform = sourceTransformsByModelId.get(imported.id);
            if (!sourceTransform) continue;
            if (transformsEqual(sourceTransform, imported.transform)) continue;
            transformSupportsForModel(imported.id, sourceTransform, imported.transform);
          }
        }

        const importedSupportCount = countSupportEntries(document.supports);
        const importedModelCount = importedModels.length;

        // Where a scene load went, in the app's own log next to the native timings:
        // parse, the per-model build pass (native load + prep, with the bakes in
        // flight), in-order placement, and the commit that hands the models to
        // React. The frame that follows the commit — every geometry's upload and
        // BVH reaching the GPU — is *after* this line, which is why the total here
        // is not the user's wait.
        const phaseTiming =
          `[voxl] load: parse ${(parsedAt - importStarted).toFixed(0)}ms, ` +
          `build ${(builtAt - parsedAt).toFixed(0)}ms, ` +
          `place ${(placedAt - builtAt).toFixed(0)}ms, ` +
          `commit ${(committedAt - placedAt).toFixed(0)}ms, ` +
          `total ${(committedAt - importStarted).toFixed(0)}ms`;
        console.log(phaseTiming);
        void logToNativeFile('info', phaseTiming);

        if (importedModelCount > 0) {
          if (!options?.suppressReport) {
            emitSceneImportReport(
              reportImportedScene('VOXL', importedModelCount, importedSupportCount, skippedModels, _),
              skippedModels > 0 ? 'warning' : 'success',
            );
          }
        }

        if (importedModels.length === 0) {
          console.warn('[SceneCollection] VOXL import completed without importable meshes (expected embedded-chunk meshes).');
          if (!options?.suppressReport) {
            emitSceneImportReport(reportVoxlNoMeshes(_), 'warning');
          }
          return false;
        }
        return true;
      });
      if (outcome.ok) return outcome.value;
      const error = outcome.error;
      console.error('[SceneCollection] VOXL import failed:', error);
      if (error instanceof VoxlObsoleteVersionError) {
        // A V1 scene is refused outright: no shipped DragonFruit ever wrote one
        // (the first release already wrote the binary container), so this is
        // explained rather than reported as a parse failure.
        setObsoleteVoxlScene({ fileName: file.name, detected: error.detected });
        if (!options?.suppressReport) {
          emitSceneImportReport(reportVoxlUnsupportedVersion(file.name, _), 'warning');
        }
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (!options?.suppressReport) {
        emitSceneImportReport(reportVoxlImportFailed(message, _), 'error');
      }
      if (!options?.suppressReport && typeof window !== 'undefined') {
        window.alert(alertSceneImportFailed(message, _));
      }
      return false;
    }, () => {
      if (!options?.suppressProgress) {
        setImportProgress({
          active: false,
          type: null,
          label: '',
          detail: '',
          progress: null,
        });
      }
    });
  }, [_, applyBundleTankAssignments, cloneGeometryWithBounds, emitSceneImportReport, findFreeSpotCentersForModels, isModelFootprintInsidePlate, modelFootprintRect, remapImportedMaterialReferences, requestMissingPrinterPluginChoice, requestSceneImportPlacementChoice, shouldAutoRepairSceneImports, trackRecentOpenedFiles, view3dSettings.depthMm, view3dSettings.originMode, view3dSettings.widthMm, waitForUiYield, modelsShiftedForRelaidPlates]);

  const importSceneFileUntracked = useCallback(async (file: File, options?: SceneImportRunOptions): Promise<boolean> => {
    const extension = getSceneExtension(file.name);
    if (extension === '.voxl') {
      return await handleImportVoxlFile(file, options);
    }
    if (extension) {
      return await handleImportPluginSceneFile(file, options);
    }

    console.warn(`[SceneCollection] Unsupported scene file: ${file.name}`);
    return false;
  }, [getSceneExtension, handleImportPluginSceneFile, handleImportVoxlFile]);

  const importSceneFile = useCallback(async (file: File, options?: SceneImportRunOptions): Promise<boolean> => {
    if (options?.suppressHistory) {
      const restored = await importSceneFileUntracked(file, options);
      clearHistory();
      return restored;
    }
    return runSceneTransaction(async () => {
      const imported = await importSceneFileUntracked(file, options);
      return { result: imported, label: imported ? importModelLabel(file.name) : null };
    });
  }, [importSceneFileUntracked, runSceneTransaction]);

  const importSceneFilesUntracked = useCallback(async (
    filesInput: FileList | File[],
    options?: SceneImportRunOptions,
  ): Promise<boolean> => {
    const files = Array.from(filesInput).filter((file) => getSceneExtension(file.name) !== null);
    if (files.length === 0) return false;

    if (files.length === 1) {
      return await importSceneFile(files[0], {
        ...options,
        sourcePath: options?.sourcePaths?.[0] ?? options?.sourcePath,
      });
    }

    trackRecentOpenedFiles(files, 'scene', { sourcePaths: options?.sourcePaths });

    setImportProgress({
      active: true,
      type: 'scene',
      label: importLabelScenes(_),
      detail: importDetailPreparing(0, files.length, _),
      progress: null,
    });

    await waitForUiYield();

    let successCount = 0;
    let failureCount = 0;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      setImportProgress({
        active: true,
        type: 'scene',
        label: importLabelScenes(_),
        detail: importDetailIndexedFile(i + 1, files.length, file.name, _),
        progress: null,
      });

      const ok = await importSceneFile(file, {
        suppressProgress: true,
        suppressReport: true,
        suppressRecentTracking: true,
        sourcePath: options?.sourcePaths?.[i] ?? null,
      });

      if (ok) successCount += 1;
      else failureCount += 1;
    }

    setImportProgress({
      active: false,
      type: null,
      label: '',
      detail: '',
      progress: null,
    });

    if (failureCount === 0) {
      emitSceneImportReport(reportSceneFilesImported(successCount, _), 'success');
    } else if (successCount > 0) {
      emitSceneImportReport(reportSceneFilesPartlyImported(successCount, files.length, failureCount, _), 'warning');
    } else {
      emitSceneImportReport(reportSceneFilesAllFailed(files.length, _), 'error');
    }
    return successCount > 0;
  }, [_, emitSceneImportReport, getSceneExtension, importSceneFile, trackRecentOpenedFiles, waitForUiYield]);

  const importSceneFiles = useCallback((
    filesInput: FileList | File[],
    options?: SceneImportRunOptions,
  ): Promise<boolean> => runSceneTransaction(async () => {
    const countBefore = modelsRef.current.length;
    const imported = await importSceneFilesUntracked(filesInput, options);
    const addedCount = modelsRef.current.length - countBefore;
    return { result: imported, label: addedCount > 0 ? importModelsLabel(addedCount) : null };
  }), [importSceneFilesUntracked, runSceneTransaction]);

  const onImportSceneChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      void importSceneFiles(e.target.files);
      e.target.value = '';
    }
  }, [importSceneFiles]);

  const reopenRecentOpenedFile = useCallback(async (entryId: string) => {
    const entry = recentOpenedFiles.find((item) => item.id === entryId);
    if (!entry) return false;

    // If this is a mesh with a known on-disk path, skip IndexedDB entirely and
    // create a path-backed file so the Rust sideload reads from disk directly.
    // IndexedDB blobs for these files were stored empty (0 bytes) because
    // createPathBackedStlFile builds the File object with an empty blob.
    //
    // Only an STL goes without its bytes, as from the native picker: an OBJ or 3MF
    // the native loader cannot read falls back to the renderer's loaders, which
    // parse the File itself. Given an empty one, the 3MF unzip worker failed
    // without answering and the import hung.
    if (entry.kind === 'mesh' && entry.sourcePath) {
      const core = entry.name.toLowerCase().endsWith('.stl') ? null : await loadTauriCore();
      const bytes = core
        ? await core.invoke<ArrayBuffer>('read_print_file_bytes', { sourcePath: entry.sourcePath })
        : null;
      const pathFile = new File(bytes ? [new Uint8Array(bytes)] : [], entry.name, {
        type: 'application/octet-stream',
        lastModified: Date.now(),
      });
      (pathFile as File & { filePath?: string }).filePath = entry.sourcePath;
      await loadFiles([pathFile]);
      return true;
    }

    const file = await readRecentOpenedFileBlob(entry);
    if (!file) {
      console.warn('[SceneCollection] Unable to restore recent file from local cache.');
      return false;
    }

    // A mesh entry recorded before the on-disk path was tracked carries no
    // sourcePath, so it can only be restored from the cached blob and the native
    // loader is skipped. Re-importing the file records the path and heals it.
    if (entry.kind === 'mesh' && !entry.sourcePath) {
      console.warn(
        '[SceneCollection] Recent mesh entry has no on-disk path; restoring from cache. ' +
        'Re-import the file to enable the native loader for it.',
      );
    }

    // Recovered file is empty and there is no disk path to fall back to — the
    // entry is broken (e.g. created before sourcePath was tracked for meshes).
    if (entry.kind === 'mesh' && file.size === 0) {
      console.warn(
        '[SceneCollection] Recent mesh file blob is empty and no on-disk path is available. ' +
        'The file may need to be re-imported from the original location.',
      );
      return false;
    }

    if (entry.kind === 'scene') {
      await importSceneFile(file);
      return true;
    }

    await loadFiles([file]);
    return true;
  }, [importSceneFile, loadFiles, recentOpenedFiles]);

  // Clears the recent-files list: localStorage entries + cached blobs in IndexedDB.
  const clearRecentOpenedFiles = useCallback(() => {
    const ids = recentOpenedFiles.map((entry) => entry.id);
    setRecentOpenedFiles([]);
    writeRecentOpenedFilesToLocalStorage([]);
    if (ids.length > 0) {
      void deleteRecentOpenedFileBlobs(ids);
    }
  }, [recentOpenedFiles]);

  // Legacy support JSON loader wrapper
  const handleLoadSupportJson = async () => {
    try {
      const res = await fetch('/dragonfruit_supports.json');
      const data = await res.json();
      applyImportDefaultsToRaftState();
      loadFromImportFormat(data);
      console.log('Loaded support JSON:', data);
    } catch (e) {
      console.error('Failed to load support JSON:', e);
    }
  };

  // Support JSON import handler (Legacy - single step)
  const importSupportDataFile = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const json = JSON.parse(text) as unknown;
      const parsed = asDragonfruitImportFormat(json);
      if (!parsed) {
        emitSceneImportReport(reportSupportJsonUnsupported(_), 'error');
        return;
      }

      applyImportDefaultsToRaftState();
      loadFromImportFormat(parsed);
      emitSceneImportReport(reportSupportJsonImported(_), 'success');

    } catch (err) {
      console.error('[SceneCollection] Failed to import support JSON:', err);
      emitSceneImportReport(reportSupportJsonFailed(_), 'error');
    }
  }, [emitSceneImportReport, _]);

  const pluginImportPhase: 'idle' | 'awaiting_stl' | 'processing' = 'idle';
  const pluginImportError: string | null = null;
  const handlePluginJsonFile: ((file: File) => void) | undefined = undefined;
  const handlePluginStlFile: ((file: File) => void) | undefined = undefined;
  const cancelPluginImport: (() => void) | undefined = undefined;

  // Delete Handler Integration
  useEffect(() => {
    const unregister = registerDeleteHandler(
      () => mode === 'prepare' && activeModelId !== null,
      () => {
        if (activeModelId) {
          deleteModel(activeModelId);
        }
      },
      10 // Priority
    );
    return () => { unregister(); };
  }, [activeModelId, deleteModel, mode]);

  // Helper accessors for active model (compatibility)
  const activeMeshColor = activeModel?.color ?? preferredMeshColor;
  const activeMeshVisible = activeModel?.visible ?? true;
  const activeFileName = activeModel?.name ?? null;

  const setMeshColor = useCallback((color: string) => {
    const normalizedColor = clampHexColor(color, DEFAULT_MESH_COLOR);
    setPreferredMeshColor(normalizedColor);

    const currentModels = modelsRef.current;
    const target = currentModels.find((model) => model.id === activeModelId);
    if (!target || target.color === normalizedColor) return;

    paintModelBaseColor(target, normalizedColor);
    const nextModels = currentModels.map((model) => (
      model.id === target.id ? { ...model, color: normalizedColor } : model
    ));
    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelIdRef.current, selectedModelIdsRef.current);
    pushSceneSnapshotHistory(before, after, colorModelLabel(target.name));
  }, [activeModelId, pushSceneSnapshotHistory]);

  const setMeshVisible = useCallback((visible: boolean) => {
    if (activeModelId) {
      setModelVisibility(activeModelId, visible);
    }
  }, [activeModelId, setModelVisibility]);

  const toggleSupportDesignation = useCallback((modelIds: string[], isSupport: boolean) => {
    if (modelIds.length === 0) return;
    const targetIds = new Set(modelIds);
    const affectedModels = models.filter((m) => targetIds.has(m.id));
    if (affectedModels.length === 0) return;
    const needsChange = affectedModels.some((m) => Boolean(m.isSupportGeometry) !== isSupport);
    if (!needsChange) return;

    const before = captureSceneSnapshot(models, activeModelId, selectedModelIds);
    const nextModels = models.map((m) => {
      if (targetIds.has(m.id)) {
        return { ...m, isSupportGeometry: isSupport };
      }
      return m;
    });

    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelId, selectedModelIds);
    pushSceneSnapshotHistory(
      before,
      after,
      isSupport ? MARK_AS_SUPPORT_LABEL : MARK_AS_MODEL_LABEL,
    );
  }, [activeModelId, models, pushSceneSnapshotHistory, selectedModelIds]);

  const setModelBodyMaterial = useCallback((
    modelId: string,
    bodyIndices: number[],
    materialProfileId: string | null,
    materialColor?: string,
  ) => {
    const target = models.find((model) => model.id === modelId);
    const bodyCount = target?.splitBodies?.length ?? 0;
    if (!target || bodyCount <= 1 || bodyIndices.length === 0) return;

    const nextIds = Array.from({ length: bodyCount }, (_, index) => target.bodyMaterialProfileIds?.[index]);
    const nextColors = Array.from({ length: bodyCount }, (_, index) => target.bodyColors?.[index]);
    let changed = false;
    for (const index of bodyIndices) {
      if (index < 0 || index >= bodyCount) continue;
      const nextId = materialProfileId || undefined;
      const nextColor = nextId ? materialColor : undefined;
      if (nextIds[index] !== nextId || nextColors[index] !== nextColor) {
        nextIds[index] = nextId;
        nextColors[index] = nextColor;
        changed = true;
      }
    }
    if (!changed) return;

    const nextModels = models.map((model) => (
      model.id === modelId
        ? { ...model, bodyMaterialProfileIds: nextIds, bodyColors: nextColors }
        : model
    ));

    const before = captureSceneSnapshot(models, activeModelId, selectedModelIds);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelId, selectedModelIds);
    pushSceneSnapshotHistory(before, after, ASSIGN_MATERIAL_LABEL);
  }, [activeModelId, models, pushSceneSnapshotHistory, selectedModelIds]);

  const setModelMaterialProfile = useCallback((
    modelIds: string[],
    materialProfileId: string | null,
    materialColor?: string,
  ) => {
    if (modelIds.length === 0) return;
    const targetIds = new Set(modelIds);
    if (!models.some((m) => targetIds.has(m.id))) return;

    const nextMaterialProfileId = materialProfileId || undefined;
    // An assigned material paints its resin colour on the mesh, remembering the
    // colour it replaced; clearing the assignment hands that colour back.
    const nextModels = models.map((model) => {
      if (!targetIds.has(model.id)) return model;
      if (!nextMaterialProfileId) {
        if (!model.materialProfileId && !model.materialBaseColor) return model;
        return {
          ...model,
          materialProfileId: undefined,
          materialBaseColor: undefined,
          color: model.materialBaseColor ?? model.color,
        };
      }
      if (!materialColor) {
        return model.materialProfileId === nextMaterialProfileId
          ? model
          : { ...model, materialProfileId: nextMaterialProfileId };
      }
      return {
        ...model,
        materialProfileId: nextMaterialProfileId,
        materialBaseColor: model.materialBaseColor ?? model.color,
        color: materialColor,
      };
    });

    if (nextModels.every((model, index) => model === models[index])) return;

    nextModels.forEach((next, index) => {
      const previous = models[index];
      if (previous.color !== next.color) paintModelBaseColor(next, next.color);
    });

    const before = captureSceneSnapshot(models, activeModelId, selectedModelIds);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelId, selectedModelIds);
    pushSceneSnapshotHistory(before, after, ASSIGN_MATERIAL_LABEL);
  }, [activeModelId, models, pushSceneSnapshotHistory, selectedModelIds]);

  /**
   * Replace every scene material reference through one old-to-new map. Missing
   * entries unassign, which is what a printer with no matching tank materials
   * offers. One history entry, because the whole scene moved together.
   */
  const reassignSceneMaterials = useCallback((
    assignments: Map<string, { id: string; color?: string }>,
    unassignMissing = false,
  ) => {
    const nextModels = models.map((model) => {
      const nextModelMaterial = model.materialProfileId ? assignments.get(model.materialProfileId) : undefined;
      const clearModel = Boolean(model.materialProfileId) && !nextModelMaterial && unassignMissing;
      const bodyMaterialProfileIds = model.bodyMaterialProfileIds?.map((id) => {
        if (!id) return undefined;
        const next = assignments.get(id);
        if (next) return next.id;
        return unassignMissing ? undefined : id;
      });
      const bodyColors = model.bodyMaterialProfileIds
        ? model.bodyColors?.map((color, index) => {
          const id = model.bodyMaterialProfileIds?.[index];
          if (!id) return color;
          const next = assignments.get(id);
          if (next) return next.color;
          return unassignMissing ? undefined : color;
        })
        : model.bodyColors;

      const materialProfileId = nextModelMaterial?.id ?? (clearModel ? undefined : model.materialProfileId);
      let materialBaseColor = model.materialBaseColor;
      let color = model.color;
      if (clearModel) {
        materialBaseColor = undefined;
        color = model.materialBaseColor ?? model.color;
      } else if (nextModelMaterial?.color) {
        materialBaseColor = model.materialBaseColor ?? model.color;
        color = nextModelMaterial.color;
      }

      const changed = materialProfileId !== model.materialProfileId
        || materialBaseColor !== model.materialBaseColor
        || color !== model.color
        || (bodyMaterialProfileIds && bodyMaterialProfileIds.some((id, index) => id !== model.bodyMaterialProfileIds?.[index]))
        || (bodyColors && bodyColors.some((entry, index) => entry !== model.bodyColors?.[index]));
      if (!changed) return model;
      return {
        ...model,
        materialProfileId,
        materialBaseColor,
        color,
        ...(bodyMaterialProfileIds ? { bodyMaterialProfileIds } : {}),
        ...(bodyColors ? { bodyColors } : {}),
      };
    });

    if (nextModels.every((model, index) => model === models[index])) return;
    nextModels.forEach((next, index) => {
      if (models[index].color !== next.color) paintModelBaseColor(next, next.color);
    });
    const before = captureSceneSnapshot(models, activeModelId, selectedModelIds);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelId, selectedModelIds);
    pushSceneSnapshotHistory(before, after, ASSIGN_MATERIAL_LABEL);
  }, [activeModelId, models, pushSceneSnapshotHistory, selectedModelIds]);

  const linkModels = useCallback((idsInput: string[]) => {
    const ids = new Set(idsInput);
    if (ids.size < 2) return;

    const currentModels = modelsRef.current;
    const targetModels = currentModels.filter((m) => ids.has(m.id));
    if (targetModels.length < 2) return;

    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;

    const before = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds);
    const linkGroupId = `link-${uuidv4()}`;

    const nextModels = currentModels.map((m) => {
      if (ids.has(m.id)) {
        return { ...m, linkGroupId };
      }
      return m;
    });

    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, currentActiveModelId, currentSelectedModelIds);
    pushSceneSnapshotHistory(before, after, linkModelsLabel(targetModels.length));
  }, [pushSceneSnapshotHistory]);

  const unlinkModels = useCallback((idsInput: string[]) => {
    const ids = new Set(idsInput);
    if (ids.size === 0) return;

    const currentModels = modelsRef.current;
    const targetModels = currentModels.filter((m) => ids.has(m.id) && m.linkGroupId);
    if (targetModels.length === 0) return;

    const currentActiveModelId = activeModelIdRef.current;
    const currentSelectedModelIds = selectedModelIdsRef.current;

    const before = captureSceneSnapshot(currentModels, currentActiveModelId, currentSelectedModelIds);
    const affectedGroupIds = new Set(targetModels.map((m) => m.linkGroupId!));

    let nextModels = currentModels.map((m) => {
      if (ids.has(m.id)) {
        return { ...m, linkGroupId: undefined };
      }
      return m;
    });

    affectedGroupIds.forEach((gId) => {
      const remaining = nextModels.filter((m) => m.linkGroupId === gId);
      if (remaining.length < 2) {
        nextModels = nextModels.map((m) => {
          if (m.linkGroupId === gId) {
            return { ...m, linkGroupId: undefined };
          }
          return m;
        });
      }
    });

    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, currentActiveModelId, currentSelectedModelIds);
    pushSceneSnapshotHistory(before, after, unlinkModelsLabel(targetModels.length));
  }, [pushSceneSnapshotHistory]);

  /**
   * Put a model back to how it arrived, by loading its file again.
   *
   * A repair leaves no copy of what it replaced, so undo re-reads the source and lets the import
   * path do what it did the first time: Rust loads the file and the prep runs on the resident
   * mesh. Only the geometry is swapped, so the model keeps its transform and does not move.
   */
  const undoRepairsInPlace = useCallback(async (modelId: string) => {
    const model = models.find((entry) => entry.id === modelId);
    const sourcePath = model?.sourcePath?.trim();
    if (!model || !sourcePath) {
      emitSceneImportReport(_(msg`No source file to restore this model from.`), 'warning');
      return false;
    }
    const outcome = await attemptAsync(async () => {
      const core = await loadTauriCore();
      const load = core ? await loadResidentMesh(core, { kind: 'path', path: sourcePath }, false) : null;
      if (!core || !load || load.bodies.length === 0) {
        throw new Error('the file produced no geometry');
      }
      const reloaded = await processResidentMesh(core, load.bodies.map((body) => body.meshId), residentPrepSource(load), {
        center: false,
        nativeProcessingMode: !load.isPreview && shouldAutoRepairSceneImports() ? 'auto' : 'none',
        _isNativePreview: load.isPreview,
      });
      const polygonCount = countTriangles(reloaded.geometry);
      const modelsBefore = modelsRef.current;
      commitModels(modelsBefore.map(entry =>
        entry.id === modelId ? { ...entry, geometry: reloaded, polygonCount } : entry
      ));
      const restored = captureSceneState();
      pushSceneDelta(diffSceneStates({ ...restored, models: modelsBefore }, restored), UNDO_REPAIRS_LABEL, modelId);
      // The repair is gone, so the menu must stop offering it and the report it left.
      setManuallyRepairedModelIds(prev => prev.filter((id) => id !== modelId));
      setMeshRepairReports([]);
      setPendingMeshRepairReports([]);
      emitSceneImportReport(reportRestoredModel(model.name, _), 'success');
      return true;
    });
    if (outcome.ok) return outcome.value;
    const error = outcome.error;
    console.error('[undoRepairsInPlace] Reload failed:', error);
    emitSceneImportReport(_(msg`Could not restore the model.`), 'error');
    return false;
  }, [_, emitSceneImportReport, models, shouldAutoRepairSceneImports]);

  /**
   * Re-runs the full native repair pipeline on each model in turn and swaps every result in as
   * one undo step. Intended for the manual "Repair Mesh" action, on one model or a selection.
   * The reports of every model that had one are shown together; a model that fails is reported
   * and the rest still run. A cancel stops the run on the model it lands on: the models already
   * finished keep their repair, the one in progress is left alone. Resolves true when every
   * model was repaired.
   */
  const repairModelsInPlace = useCallback(async (
    modelIds: readonly string[],
    repairProgressSink?: ModelsRepairProgressSink,
  ): Promise<boolean> => {
    const repaired = new Map<string, { geometry: GeometryWithBounds; polygonCount: number }>();
    const reportEntries: MeshRepairReportEntry[] = [];
    const repairedNames: string[] = [];
    let allRepaired = true;
    let cancelled = false;

    for (const [index, modelId] of modelIds.entries()) {
      const model = modelsRef.current.find(m => m.id === modelId);
      if (!model) {
        allRepaired = false;
        continue;
      }
      repairProgressSink?.onModelStart?.(modelId, index, modelIds.length);
      const outcome = await attemptAsync(async () => {
        const processed = await processGeometry(model.geometry.geometry, {
          center: false,
          nativeProcessingMode: 'repair',
          assumeSupportGeometry: model.isSupportGeometry,
          repairProgressSink,
          // The file it came from, so the repair reads it through the same loader the
          // import did instead of uploading the mesh.
          sourcePath: model.sourcePath ?? undefined,
        });

        // A cancelled repair stopped where it was asked to, and the mesh it hands back
        // is a partly repaired one. Applying it would replace the model with something
        // the caller did not ask for, so the model is left alone and the run ends here.
        if (processed.meshDefects?.nativeRepairReport?.cancelled) {
          return 'cancelled' as const;
        }

        const polygonCount = processed.geometry.getAttribute('position')
          ? countTriangles(processed.geometry)
          : model.polygonCount;
        const repairReport = processed.meshDefects?.nativeRepairReport ?? null;

        repaired.set(modelId, { geometry: processed, polygonCount });
        repairedNames.push(model.name);
        if (repairReport) {
          reportEntries.push({ id: modelId, modelName: model.name, report: repairReport });
        }
        return 'repaired' as const;
      });
      if (outcome.ok && outcome.value === 'cancelled') {
        cancelled = true;
        allRepaired = false;
        break;
      }
      if (!outcome.ok) {
        const err = outcome.error;
        console.error('[repairModelsInPlace] Repair failed:', err);
        allRepaired = false;
        const message = err instanceof Error ? err.message : String(err);
        emitSceneImportReport(
          modelIds.length === 1
            ? repairFailedMessage(message, _)
            : repairFailedForModelMessage(model.name, message, _),
          'error',
          { durationMs: 6_000 },
        );
      }
    }

    setPendingMeshRepairReports([]);
    if (repaired.size === 0) {
      if (cancelled) {
        emitSceneImportReport(
          repairCancelledMessage(modelIds.length, _),
          'warning',
        );
      }
      return false;
    }

    // The repairs awaited, so the scene they land in is the current one, not the one they started from.
    const currentModels = modelsRef.current;
    const nextModels = currentModels.map(m => {
      const result = repaired.get(m.id);
      return result ? { ...m, geometry: result.geometry, polygonCount: result.polygonCount } : m;
    });
    const before = captureSceneSnapshot(currentModels, activeModelIdRef.current, selectedModelIdsRef.current);
    commitModels(nextModels);
    const after = captureSceneSnapshot(nextModels, activeModelIdRef.current, selectedModelIdsRef.current);
    const [onlyRepairedId] = repaired.keys();
    pushSceneSnapshotHistory(
      before,
      after,
      repaired.size === 1 ? repairModelLabel(repairedNames[0]) : repairModelsLabel(repaired.size),
      repaired.size === 1 ? onlyRepairedId : undefined,
    );
    setManuallyRepairedModelIds(prev => [...prev, ...[...repaired.keys()].filter(id => !prev.includes(id))]);

    if (reportEntries.length > 0) {
      clearSceneImportReport();
      setMeshRepairReportPresentation('optimistic');
      setMeshRepairReports(reportEntries);
    }
    if (cancelled) {
      emitSceneImportReport(repairStoppedMessage(repaired.size, modelIds.length, _), 'warning');
    } else if (reportEntries.length === 0 && allRepaired) {
      emitSceneImportReport(repairedModelsMessage(repairedNames, _), 'success');
    }

    return allRepaired;
  }, [_, clearSceneImportReport, emitSceneImportReport, pushSceneSnapshotHistory]);

  /**
   * Rebuild one model's surface with the native tetrahedral surfacing pass and swap the result in
   * as a single undo step.
   *
   * Unlike the shrinkwrap remesh, the decomposition follows the model's own points rather than a
   * uniform lattice, so fine detail survives and the boundary is closed by construction. The swap
   * lands in place, keeping the model's transform and its place in the scene. The outcome, with the
   * before/after triangle counts, is reported as a toast.
   */
  const tetSurfaceModelInPlace = useCallback(async (
    modelId: string,
    options: TetWrapOptions = TET_SURFACE_DEFAULT_OPTIONS,
    progressSink?: TetSurfaceProgressSink,
  ): Promise<boolean> => {
    const model = modelsRef.current.find((entry) => entry.id === modelId);
    if (!model) return false;

    const outcome = await attemptAsync(async () => {
      const result = await tetSurfaceFromGeometry(model.geometry.geometry, options, progressSink);
      if (!result) {
        emitSceneImportReport(_(msg`Remesh needs the desktop app.`), 'warning');
        return false;
      }
      // The pass awaited, so the scene it lands in may no longer hold the model.
      if (!modelsRef.current.some((entry) => entry.id === modelId)) return false;

      // The pass carries no mesh modifiers, so an empty before-state is what marks this as a
      // single undo step: the swap is recorded only when a history option is given.
      const swapped = replaceModelGeometry(modelId, result.geometry, tetSurfaceModelLabel(model.name), {
        historyBefore: {},
      });
      if (!swapped) return false;

      const { report } = result;
      emitSceneImportReport(
        tetSurfacedMessage(
          fmt.number(report.input_triangles),
          fmt.number(report.output_triangles),
          fmt.quantity(Math.round(report.ms), 0, 'ms'),
          _,
        ),
        'success',
      );
      return true;
    });
    if (outcome.ok) return outcome.value;
    const error = outcome.error;
    console.error('[tetSurfaceModelInPlace] Remesh failed:', error);
    const message = error instanceof Error ? error.message : String(error);
    emitSceneImportReport(remeshFailedMessage(message, _), 'error', { durationMs: 6_000 });
    return false;
  }, [_, emitSceneImportReport, fmt, replaceModelGeometry]);

  /**
   * Rebuild one model's surface by resolving it into a solid and swap the result in as a single
   * undo step.
   *
   * This is the mode the reference implementation's shrinkwrap uses: close what is open, boolean the
   * mesh with itself so the result is resolved and retriangulated, then drop scrap shells. Where the
   * tetrahedral remesh conforms to the model's own points and hands the same surface back, this one
   * moves it, so it is for a mesh that is not one solid. The swap lands in place, keeping the
   * model's transform and its place in the scene. The outcome, with the before/after triangle
   * counts, is reported as a toast.
   */
  const solidRemeshModelInPlace = useCallback(async (
    modelId: string,
    options: SolidRemeshOptions = SOLID_REMESH_DEFAULT_OPTIONS,
    progressSink?: SolidRemeshProgressSink,
  ): Promise<boolean> => {
    const model = modelsRef.current.find((entry) => entry.id === modelId);
    if (!model) return false;

    const outcome = await attemptAsync(async () => {
      const result = await solidRemeshFromGeometry(model.geometry.geometry, options, progressSink);
      if (!result) {
        emitSceneImportReport(_(msg`Shrink-Wrap needs the desktop app.`), 'warning');
        return false;
      }
      // The pass awaited, so the scene it lands in may no longer hold the model.
      if (!modelsRef.current.some((entry) => entry.id === modelId)) return false;

      // The pass carries no mesh modifiers, so an empty before-state is what marks this as a
      // single undo step: the swap is recorded only when a history option is given.
      const swapped = replaceModelGeometry(modelId, result.geometry, solidRemeshModelLabel(model.name), {
        historyBefore: {},
      });
      if (!swapped) return false;

      const { report } = result;
      emitSceneImportReport(
        shrinkWrappedMessage(
          fmt.number(report.input_triangles),
          fmt.number(report.output_triangles),
          fmt.quantity(Math.round(report.ms), 0, 'ms'),
          _,
        ),
        'success',
      );
      return true;
    });
    if (outcome.ok) return outcome.value;
    const error = outcome.error;
    console.error('[solidRemeshModelInPlace] Shrink-Wrap failed:', error);
    const message = error instanceof Error ? error.message : String(error);
    emitSceneImportReport(shrinkWrapFailedMessage(message, _), 'error', { durationMs: 6_000 });
    return false;
  }, [_, emitSceneImportReport, fmt, replaceModelGeometry]);

  // Cleanup on unmount
  useEffect(() => {
    const previous = trackedGeometriesRef.current;
    const next = new Set<THREE.BufferGeometry>();
    for (const model of models) modelGeometries(model).forEach((geometry) => next.add(geometry));

    for (const clipboardEntry of modelClipboard) {
      modelGeometries(clipboardEntry).forEach((geometry) => next.add(geometry));
    }

    for (const step of sceneDeltaRegistry.values()) {
      for (const geometry of step.geometries) next.add(geometry);
    }

    const removed: THREE.BufferGeometry[] = [];
    for (const geometry of previous) {
      if (next.has(geometry)) continue;
      removed.push(geometry);
    }
    deferDisposeGeometries(removed);

    trackedGeometriesRef.current = next;
  }, [deferDisposeGeometries, modelClipboard, models]);

  // Sync model geometries into the auto-brace mesh store so clearance checks can access them.
  useEffect(() => {
    const currentIds = new Set(models.map((m) => m.id));
    for (const model of models) {
      const matrix = new THREE.Matrix4().compose(
        model.transform.position,
        quaternionFromGlobalEuler(model.transform.rotation),
        model.transform.scale,
      );
      registerMeshForAutoBrace(model.id, model.geometry.geometry, matrix);
    }
    return () => {
      for (const id of currentIds) {
        unregisterMeshForAutoBrace(id);
      }
    };
  }, [models]);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && sceneImportReportTimeoutRef.current !== null) {
        window.clearTimeout(sceneImportReportTimeoutRef.current);
        sceneImportReportTimeoutRef.current = null;
      }

      // The models as they stand at unmount, not the empty list of the first render.
      modelsRef.current.forEach(m => tryRevokeObjectUrl(m.fileUrl));

      const tracked = trackedGeometriesRef.current;
      for (const geometry of tracked) {
        try {
          disposeGeometryBVH(geometry);
        } catch {
          // ignore disposal failures
        }
        try {
          geometry.dispose();
        } catch {
          // ignore disposal failures
        }
      }
      tracked.clear();
    };
  }, []);

  // Calculate global scene bounds for slicing/camera
  const sceneBounds = useMemo(() => {
    if (models.length === 0) return null;

    const unionBox = new THREE.Box3();
    let hasVisible = false;

    for (const model of models) {
      if (!model.visible) continue;

      // Clone bbox to not mutate original
      const modelBox = model.geometry.bbox.clone();
      const center = model.geometry.center; // This is the pre-calculated center of bbox

      // 1. Center the box (matches StlMesh behavior: geometry rendered at -centerOffset)
      modelBox.translate(new THREE.Vector3(-center.x, -center.y, -center.z));

      // 2. Apply model transform
      const t = model.transform;
      const matrix = new THREE.Matrix4().compose(
        t.position,
        quaternionFromGlobalEuler(t.rotation),
        t.scale
      );

      modelBox.applyMatrix4(matrix);

      // 3. Union
      if (!hasVisible) {
        unionBox.copy(modelBox);
        hasVisible = true;
      } else {
        unionBox.union(modelBox);
      }
    }

    return hasVisible ? unionBox : null;
  }, [models]);

  // ─── Plates ─────────────────────────────────────────────────────────────────


  /**
   * Lay the beds out as `next` and move what stands on them: each model by how far its own
   * bed moved, its supports by the same move, and the refs as well as the state, because a
   * caller may place models from the same lists in this same tick. Every relayout goes
   * through here, so none can move the models and leave their supports behind (#926).
   *
   * Returns the models before and after, for a caller that records a history step.
   */
  const relayPlates = useCallback((
    next: ScenePlate[],
    options?: PlateRelayoutOptions,
  ): { modelsBefore: LoadedModel[]; shiftedModels: LoadedModel[] } => {
    const current = platesRef.current;
    const modelsBefore = modelsRef.current;
    const shiftedModels = modelsShiftedForRelaidPlates(current, next, modelsBefore, options);
    if (next !== current) {
      platesRef.current = next;
      setPlates(next);
    }
    if (shiftedModels !== modelsBefore) {
      shiftSupportsWithModels(modelsBefore, shiftedModels);
      commitModels(shiftedModels);
    }
    return { modelsBefore, shiftedModels };
  }, [modelsShiftedForRelaidPlates]);

  /**
   * The build volume the beds were last laid out on.
   *
   * The cascade spaces the beds by their own footprint, so a printer switch moves every
   * bed but the first. The models have to make the same move: one left at the plate 2
   * of the old printer sits off the side of the one it stands on, and reads as outside
   * its plate — which is what a smaller printer used to do to every bed but the first.
   */
  useLayoutEffect(() => {
    const previous = laidOutFootprintRef.current;
    const current = {
      printerId: activePrinterProfile?.id ?? null,
      widthMm: view3dSettings.widthMm,
      depthMm: view3dSettings.depthMm,
    };
    laidOutFootprintRef.current = current;
    if (!previous) return;

    const printerChanged = previous.printerId !== current.printerId;
    const footprintChanged = previous.widthMm !== current.widthMm
      || previous.depthMm !== current.depthMm;
    if (!printerChanged && !footprintChanged) return;

    const currentPlates = platesRef.current;
    const sceneBefore = captureSceneState();
    const supportStateBefore = supportStateFor(modelsRef.current);
    const { modelsBefore, shiftedModels } = relayPlates(currentPlates, {
      laidOut: {
        widthMm: previous.widthMm,
        depthMm: previous.depthMm,
        originMode: view3dSettings.originMode,
      },
    });

    if (shiftedModels !== modelsBefore) {
      // The bed being worked on moved with the others, so the view comes along the way it
      // does when you pick a bed.
      setPlateViewRunId((id) => id + 1);
    }

    // A build volume edit is a step of its own when there is a scene for it to move: the
    // setting goes back with the models, so the beds are not laid out again on undo.
    if (!printerChanged) {
      if (modelsBefore.length === 0) return;
      const delta = diffSceneStates(sceneBefore, captureSceneState());
      if (current.printerId) {
        delta.setting = {
          kind: 'buildVolume',
          profileId: current.printerId,
          before: { widthMm: previous.widthMm, depthMm: previous.depthMm },
          after: { widthMm: current.widthMm, depthMm: current.depthMm },
        };
      }
      pushSceneDelta(delta, CHANGE_BUILD_VOLUME_LABEL);
      return;
    }

    pushSceneSnapshotHistory(
      captureSceneSnapshot(modelsBefore, activeModelIdRef.current, selectedModelIdsRef.current, {
        plates: currentPlates,
        activePlateId: activePlateIdRef.current,
        printerProfileId: previous.printerId,
        includeSupportState: supportStateBefore !== undefined,
        supportStateOverride: supportStateBefore,
      }),
      captureSceneSnapshot(shiftedModels, activeModelIdRef.current, selectedModelIdsRef.current, {
        plates: currentPlates,
        activePlateId: activePlateIdRef.current,
        printerProfileId: current.printerId,
        includeSupportState: supportStateBefore !== undefined,
      }),
      activePrinterProfile ? switchPrinterLabel(activePrinterProfile.name) : SWITCH_PRINTER_LABEL,
    );
  }, [
    activePrinterProfile,
    captureSceneState,
    pushSceneSnapshotHistory,
    relayPlates,
    view3dSettings.depthMm,
    view3dSettings.originMode,
    view3dSettings.widthMm,
  ]);

  /**
   * Switching the layout moves every bed but the first, so the models standing on them
   * move too: left where they were, each would belong to whichever bed the new layout
   * put under that spot. The same shift the plate-add path applies, told which ordering
   * the positions were laid out under, because that is the layout they are leaving.
   *
   * A step of its own when there is a scene: undo puts the setting back with the models.
   */
  useEffect(() => {
    const previous = appliedPlateOrderingRef.current;
    if (previous.mode === plateOrdering.mode && previous.columns === plateOrdering.columns) return;
    appliedPlateOrderingRef.current = plateOrdering;

    const currentPlates = platesRef.current;
    const sceneBefore = captureSceneState();
    const relaid = currentPlates.length > 1 ? relayPlates(currentPlates, { wasOrdering: previous }) : null;
    if (sceneBefore.models.length > 0) {
      pushSceneDelta({
        ...diffSceneStates(sceneBefore, captureSceneState()),
        setting: { kind: 'plateOrdering', before: previous, after: plateOrdering },
      }, CHANGE_PLATE_ORDERING_LABEL);
    }
    if (!relaid || relaid.shiftedModels === relaid.modelsBefore) return;

    // The bed being worked on moved with the others, so the view comes along.
    setPlateViewRunId((id) => id + 1);
  }, [captureSceneState, plateOrdering, relayPlates]);

  /**
   * Drops beds from the scene without touching what stands on them.
   *
   * For a run that is about to move every model off them: the models keep their positions
   * until the run places them, and the beds go first, so the cascade spaces the beds that
   * remain — and any the run then adds — against the count that is actually left. The models
   * standing on the beds that stay are shifted with them, the same move adding a bed makes.
   *
   * `removePlate` is the one for a delete: it takes the plates' models with it.
   *
   * No history of its own: the caller folds the beds into its own step, which one undo then
   * takes back with the placements.
   */
  const dropPlates = useCallback((plateIds: readonly string[]): ScenePlate[] => {
    const current = platesRef.current;
    const doomed = new Set(plateIds);
    const remaining = current.filter((plate) => !doomed.has(plate.id));
    if (remaining.length === current.length || remaining.length === 0) return current;

    // An arrange places its models from the same lists in the same tick, which is why
    // `relayPlates` refreshes the refs and not only the state.
    relayPlates(remaining);
    if (doomed.has(activePlateIdRef.current)) {
      setActivePlateId(remaining[0].id);
      setPlateViewRunId((id) => id + 1);
    }

    return remaining;
  }, [relayPlates]);

  /**
   * Add `count` empty beds after the last one, and report the scene's beds with the frame
   * each ends up at.
   *
   * A run that fills more than one bed has to know where every bed sits before it can
   * place anything: it packs in a bed's own frame and then shifts the result into the
   * bed. Adding a bed can re-lay the ones already there, so the frames are only true once
   * the whole addition has landed — and they come from refs this hook owns, which a
   * caller cannot read until React has committed. Hence one call that adds the beds and
   * answers with the frames.
   *
   * No history entry of its own: the caller folds the beds into its own step, which one
   * undo then takes back with the placements.
   */
  const addPlates = useCallback((count: number): {
    plates: ScenePlate[];
    added: ScenePlate[];
    offsets: Map<string, { dxMm: number; dyMm: number }>;
  } => {
    const current = platesRef.current;
    const addedPlates: ScenePlate[] = count > 0
      ? Array.from({ length: count }, () => ({ id: uuidv4(), name: '' }))
      : [];
    const settled = addedPlates.length > 0 ? [...current, ...addedPlates] : current;

    // Whatever asked for the beds places its models from the same lists in this same tick,
    // which is why `relayPlates` refreshes the refs and not only the state.
    if (addedPlates.length > 0) relayPlates(settled);

    const offsets = new Map<string, { dxMm: number; dyMm: number }>();
    for (const { id, dxMm, dyMm } of liveFramesFor(settled)) offsets.set(id, { dxMm, dyMm });

    return { plates: settled, added: addedPlates, offsets };
  }, [liveFramesFor, relayPlates]);
  useInsertionEffect(() => {
    addPlatesRef.current = addPlates;
  });

  /**
   * Add an empty plate after the last one, as its own history step. The plate being worked
   * on does not change: adding a bed is not a reason to leave the one you are on.
   */
  const addPlate = useCallback((options?: { pushHistory?: boolean }): string => {
    if (options?.pushHistory === false) return addPlates(1).added[0].id;

    const platesBefore = platesRef.current;
    const modelsBefore = modelsRef.current;
    const supportStateBefore = supportStateFor(modelsBefore);
    const before = captureSceneSnapshot(modelsBefore, activeModelIdRef.current, selectedModelIdsRef.current, {
      plates: platesBefore,
      activePlateId: activePlateIdRef.current,
      includeSupportState: supportStateBefore !== undefined,
      supportStateOverride: supportStateBefore,
    });

    const { plates: next, added } = addPlates(1);

    const after = captureSceneSnapshot(modelsRef.current, activeModelIdRef.current, selectedModelIdsRef.current, {
      plates: next,
      activePlateId: activePlateIdRef.current,
      includeSupportState: supportStateBefore !== undefined,
    });
    pushSceneSnapshotHistory(before, after, addPlateLabel(next.length));
    return added[0].id;
  }, [addPlates, pushSceneSnapshotHistory]);

  const activatePlate = useCallback((plateId: string) => {
    if (!platesRef.current.some((plate) => plate.id === plateId)) return;
    if (activePlateIdRef.current === plateId) return;

    // Working on another bed: whatever was selected on the last one is not selected
    // here, and leaving it selected would keep the gizmo and the panels on a model
    // that is not on the plate you are looking at. The panel's own plate header
    // selects that plate's models straight after, which is where a selection on the
    // plate you just moved to comes from.
    setSelectedModelIds([]);
    setActiveModelId(null);
    setActivePlateId(plateId);
    setPlateViewRunId((id) => id + 1);
  }, []);

  /** The plate a model stands on; the rule is `resolveModelPlateId` in plateLayout. */
  const resolveModelPlateId = useCallback(
    (model: LoadedModel): string => plateIdForModel({ model, frames: plateFrames }),
    [plateFrames],
  );

  /** The frame of the plate a model stands on. */
  const modelPlateFrame = useCallback((model: LoadedModel): PlateFrame | undefined => {
    const plateId = resolveModelPlateId(model);
    return plateFrames.find((frame) => frame.id === plateId) ?? plateFrames[0];
  }, [plateFrames, resolveModelPlateId]);

  /** Rename a plate, as its own history step; renaming it to the name it has is not one. */
  const renamePlate = useCallback((plateId: string, name: string) => {
    const current = platesRef.current;
    const index = current.findIndex((plate) => plate.id === plateId);
    if (index < 0 || current[index].name === name) return;

    const next = current.map((plate) => (plate.id === plateId ? { ...plate, name } : plate));
    const snapshot = (plates: ScenePlate[]) => captureSceneSnapshot(
      modelsRef.current,
      activeModelIdRef.current,
      selectedModelIdsRef.current,
      { plates, activePlateId: activePlateIdRef.current },
    );
    const before = snapshot(current);
    // The ref too, so a second rename in the same tick starts from this one.
    platesRef.current = next;
    setPlates(next);
    pushSceneSnapshotHistory(before, snapshot(next), renamePlateLabel(index + 1));
  }, [pushSceneSnapshotHistory]);
  useInsertionEffect(() => {
    renamePlateRef.current = renamePlate;
  });

  /**
   * Delete a plate and the models standing on it. Any plate can go, the first one
   * included, but not the last: a scene with no bed has nowhere to build, so that
   * is refused rather than half-done (`plateCanBeRemoved`).
   */
  const removePlate = useCallback((plateId: string): boolean => {
    const current = platesRef.current;
    if (!plateCanBeRemoved({ plates: current, plateId })) return false;
    const remaining = current.filter((plate) => plate.id !== plateId);

    const doomed = modelsOnPlate({ models: modelsRef.current, plateId, frames: plateFramesRef.current });
    const nextActivePlateId = activePlateIdRef.current === plateId ? remaining[0].id : activePlateIdRef.current;
    // The supports too: the delete takes the doomed models' supports, and the shift moves the
    // others', so an undo without them would leave both where the delete put them.
    const before = captureSceneSnapshot(modelsRef.current, activeModelIdRef.current, selectedModelIdsRef.current, {
      plates: current,
      activePlateId: activePlateIdRef.current,
      includeSupportState: true,
    });

    // The beds after it move up a slot, and their models and supports with them; the doomed
    // models stay put for the delete below to find.
    relayPlates(remaining);
    setActivePlateId(nextActivePlateId);
    // Deleting the bed being worked on moves to another one, and the view comes with
    // it — the same slide picking a bed gives, rather than leaving the camera where the
    // bed that is now gone used to be.
    if (activePlateIdRef.current !== nextActivePlateId) setPlateViewRunId((id) => id + 1);

    // One entry for the whole move: `deleteModels` is asked not to push its own,
    // because undoing that one alone would bring the models back onto a bed that
    // is still gone and land them on another plate.
    void deleteModels(doomed.map((model) => model.id), { pushHistory: false }).then(async () => {
      // The models, the active model and the selection all come from the scene's refs,
      // which the delete's `setState`es only refresh once React has committed — a snapshot
      // taken a microtask early still holds the deleted models, and redo then puts them
      // back on another bed.
      await waitForUiYield();

      const after = captureSceneSnapshot(modelsRef.current, activeModelIdRef.current, selectedModelIdsRef.current, {
        plates: remaining,
        activePlateId: nextActivePlateId,
        includeSupportState: true,
      });
      pushSceneSnapshotHistory(before, after, deletePlateLabel(current.findIndex((plate) => plate.id === plateId) + 1));
    });

    return true;
  }, [deleteModels, pushSceneSnapshotHistory, relayPlates]);

  /**
   * Delete the models *and* every bed but the first.
   *
   * This is the select-all delete: the gesture names the whole scene, so leaving the
   * other beds standing behind would leave a scene that is empty but not clean. One
   * history entry for the lot, because undoing a wipe should bring the scene back whole
   * rather than bed by bed.
   *
   * A bed is kept when something the delete does not name is still standing on it — a
   * hidden model the select-all gesture skipped keeps its bed, rather than being orphaned
   * onto a plate it never stood on.
   */
  const deleteModelsAndExtraPlates = useCallback(async (idsInput: string[]): Promise<void> => {
    const current = platesRef.current;
    const firstPlateId = current[0]?.id;
    if (current.length <= 1 || !firstPlateId) {
      await deleteModels(idsInput);
      return;
    }

    const doomed = new Set(idsInput);
    const survivorStandsOnExtraPlate = modelsRef.current.some(
      (model) => !doomed.has(model.id) && modelPlateId(model) !== firstPlateId,
    );
    if (survivorStandsOnExtraPlate) {
      await deleteModels(idsInput);
      return;
    }

    const remaining = current.slice(0, 1);
    const before = captureSceneSnapshot(modelsRef.current, activeModelIdRef.current, selectedModelIdsRef.current, {
      plates: current,
      activePlateId: activePlateIdRef.current,
      includeSupportState: true,
    });

    setPlates(remaining);
    setActivePlateId(firstPlateId);
    if (activePlateIdRef.current !== firstPlateId) setPlateViewRunId((id) => id + 1);

    await deleteModels(idsInput, { pushHistory: false });
    // The models, the active model and the selection all come from the scene's refs,
    // which the delete's `setState`es only refresh once React has committed — a
    // snapshot taken a microtask early would put the deleted models back into the
    // "after" state, and redo would resurrect them.
    await waitForUiYield();

    const after = captureSceneSnapshot(modelsRef.current, activeModelIdRef.current, selectedModelIdsRef.current, {
      plates: remaining,
      activePlateId: firstPlateId,
      includeSupportState: true,
    });
    pushSceneSnapshotHistory(before, after, DELETE_MODELS_AND_PLATES_LABEL);
  }, [deleteModels, modelPlateId, pushSceneSnapshotHistory, waitForUiYield]);

  /**
   * Move models to another plate, carrying them across the cascade so they keep
   * their place on the bed they arrive at rather than landing wherever their old
   * coordinates happen to fall.
   */
  const moveModelsToPlate = useCallback((modelIds: string[], plateId: string) => {
    const frames = liveFramesFor(platesRef.current);
    const target = frames.find((frame) => frame.id === plateId);
    if (!target) return;

    const wanted = new Set(modelIds);

    for (const model of modelsRef.current) {
      if (!wanted.has(model.id)) continue;
      const source = plateFrameFor({ frames, plateId: modelPlateId(model) });
      if (!source) continue;
      const dx = target.dxMm - source.dxMm;
      const dy = target.dyMm - source.dyMm;
      if (dx === 0 && dy === 0) continue;
      updateModelTransform(model.id, {
        ...model.transform,
        position: new THREE.Vector3(
          model.transform.position.x + dx,
          model.transform.position.y + dy,
          model.transform.position.z,
        ),
      }, model.transform);
    }

    commitModels((prev) => prev.map((model) => (wanted.has(model.id) ? { ...model, plateId } : model)));
  }, [liveFramesFor, modelPlateId, updateModelTransform]);

  return {
    models,
    activeModelId,
    setActiveModelId,
    plateName,
    setPlateName,
    plates,
    activePlateId,
    plateViewRunId,
    addPlate,
    activatePlate,
    renamePlate,
    removePlate,
    moveModelsToPlate,
    plateOffsetFor,
    addPlates,
    dropPlates,
    /** The grid the beds are laid out on, for the callers that draw one that is not there yet. */
    plateOrdering,
    plateFrames,
    modelPlateFrame,
    resolveModelPlateId,
    voxlPrinterBundle,
    printerMismatch,
    resolvePrinterMismatch,
    missingPrinterPluginPrompt,
    resolveMissingPrinterPluginChoice,
    plateLocked,
    setPlateLocked,
    isPlateLocked,
    isModelPlateLocked,
    selectedModelIds,
    setSelectedModelIds,
    lastLoadedVoxlFormatChunkedRef,
    selectModel,
    clearModelSelection,
    activeModel,

    // Active Model Compatibility helpers
    fileName: activeFileName,
    meshColor: activeMeshColor,
    setMeshColor,
    meshVisible: activeMeshVisible,
    setMeshVisible,
    geom: activeModel?.geometry ?? null,
    polygonCount: activeModel?.polygonCount ?? 0,

    // Scene context
    sceneBounds,
    importProgress,
    sceneImportReport,
    clearSceneImportReport,
    meshRepairReports,
    meshRepairReportPresentation,
    openPendingMeshRepairReports,
    openMeshRepairReportForModel,
    undoRepairsInPlace,
    manuallyRepairedModelIds,
    dismissMeshRepairReports,
    sceneImportPlacementPrompt,
    resolveSceneImportPlacementPrompt,
    obsoleteVoxlScene,
    dismissObsoleteVoxlScene,
    sceneImportHollowingPrompt,
    resolveSceneImportHollowingPrompt,
    meshRepairConfirmPrompt,
    resolveMeshRepairConfirmPrompt,
    repairModelsInPlace,
    tetSurfaceModelInPlace,
    solidRemeshModelInPlace,
    recentOpenedFiles,
    reopenRecentOpenedFile,
    clearRecentOpenedFiles,
    view3dSettings,
    setView3dSettings,

    // Actions
    loadFiles,
    onFileChange,
    updateModelTransform,
    commitModelTransformHistory,
    commitModelTransformsHistory,
    updateModelTransforms,
    setModelTransformRaw,
    replaceModelGeometry,
    pushSceneDelta,
    addModelFromGeometry,
    splitModelIntoParts,
    finalizeModelGeometryPostProcessing,
    setModelVisibility,
    toggleSupportDesignation,
    setModelMaterialProfile,
    setModelBodyMaterial,
    reassignSceneMaterials,
    linkModels,
    unlinkModels,
    setModelMeshModifiers,
    setModelsAutoLift,
    getModelMeshModifiers: useCallback((id: string) => getStoredMeshModifiers(id), []),
    renameModel,
    groupModels,
    ungroupModels,
    ungroupGroup,
    splitImportGroup,
    splitSupports,
    mergeSupports,
    renameGroup,
    selectGroup,
    deleteModels,
    deleteModelsAndExtraPlates,
    deleteModel,
    deleteSupportsForModels,
    copyModel,
    copySelectedModels,
    cutSelectedModels,
    cutModel,
    pasteModel,
    pasteCopiedModelsAutoArrange,
    duplicateModelWithTransforms,
    setBackgroundGeometryWorkPaused,
    hasPendingBackgroundGeometryWork,
    canPasteModel: modelClipboard.length > 0,

    // Scene settings
    ambientIntensity,
    setAmbientIntensity,
    directionalIntensity,
    setDirectionalIntensity,
    materialRoughness,
    setMaterialRoughness,
    bakedAoIntensity,
    setBakedAoIntensity,
    wireframeThicknessPx,
    setWireframeThicknessPx,
    xrayOpacity,
    setXrayOpacity,
    heatmapMinAngle,
    setHeatmapMinAngle,
    heatmapMaxAngle,
    setHeatmapMaxAngle,
    shaderType,
    setShaderType,
    configuredShaderType,
    setConfiguredShaderType,
    matcapVariant,
    setMatcapVariant,
    flatUseVertexColors,
    setFlatUseVertexColors,
    hoverTintStrength,
    setHoverTintStrength,
    selectedTintStrength,
    setSelectedTintStrength,
    mode,
    setMode,
    heatmapColors,
    setHeatmapColors,
    scanModelForSupportsInPlace,
    onHeatmapColorChange: useCallback((index: number, color: string) => {
      setHeatmapColors(prev => {
        const next = [...prev];
        next[index] = color;
        return next;
      });
    }, []),

    // Legacy/Other
    handleLoadSupportJson,
    importSupportDataFile,

    // Two-Step Plugin Scene Import
    pluginImportPhase: pluginImportPhase as 'idle' | 'awaiting_stl' | 'processing',
    pluginImportError,
    handlePluginJsonFile,
    handlePluginStlFile,
    cancelPluginImport,

    // Plugin Scene Import (1-step)
    importPluginSceneFile: handleImportPluginSceneFile,
    importSceneFile,
    importSceneFiles,
    onImportSceneChange
  };
}
