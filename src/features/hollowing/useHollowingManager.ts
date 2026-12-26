import React from 'react';
import { useLingui } from '@lingui/react';
import * as THREE from 'three';
import {
  hollowingDesktopOnlyMessage,
  hollowingFailedMessage,
  hollowingPreviewDesktopOnlyMessage,
  hollowingPreviewFailedMessage,
  hollowingRemoveUnavailableMessage,
  shellModeNeedsFaceMessage,
} from '@/features/hollowing/hollowingMessages';
import { SCENE_MODELS_SNAPSHOT_APPLY, type useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import { subscribeHistoryOperations } from '@/history/historyStore';
import type { useTransformManager } from '@/features/transform/useTransformManager';
import type { HollowingPanelState } from '@/features/hollowing';
import type { ModelMeshModifiers, ModelMeshModifiersHistoryOptions, ModelHollowingModifier } from '@/features/mesh-modifiers/types';
import type { HolePunchPanelState } from '@/features/hole-punching/HolePunchPanel';
import type { HolePunchPlacementState } from '@/features/hole-punching/holePunchGeometry';
import { hasStoredSnapshot, snapshotGeometryPositions, snapshotOrReference, geometryFromSnapshot, restoreGeometryFromSnapshot } from '@/utils/geometrySnapshot';
import { cloneResidentGeometry } from '@/utils/residentMesh';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import type { IndexedMeshArrays } from '@/utils/dfim';
import { geometryFromIndexedMesh } from '@/utils/indexedGeometry';
import {
  getUniformScaleFactorForThickness,
  worldMmToLocalMm,
  computeVoxelResolution,
} from '@/utils/geometryScaling';
import {
  applyHollowSession,
  hollowFromGeometry,
  openHollowSession,
  previewHollowSession,
  selectRemovedVoxelsInPolygon,
  type HollowOptions,
  type HollowReport,
} from '@/utils/meshHollowing';
import { centerCavityPositions, uncenterCavityPositions } from '@/features/hollowing/cavityCentering';
import { getRotationQuatTuple, resolveBlockedVoxelValidity } from '@/features/mesh-modifiers/hollowingGrid';
import { toPersistedHolePunchPlacements } from '@/features/hole-punching/holePunchPersistence';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { serializeHollowingModifier } from '@/features/hollowing/hollowingSerialize';
import { HOLLOWING_BLOCKERS_EDIT } from '@/features/hollowing/history/actionTypes';
import { pushHollowingHistory, registerHollowingHistoryHandler } from '@/features/hollowing/history/history';
import { accelerateGeometry } from '@/utils/bvh';
import {
  buildGeometryVersionKey,
  createGeometryFromPreviewMesh,
  disposeHollowPreviewCacheEntry,
  disposeHollowPreviewGeometryIfUncached,
} from '@/features/hollowing/hollowingPreviewCache';
import type {
  HollowPreviewState,
  HollowPreviewCacheEntry,
  HollowingSourceEntry,
  CavityGeometryEntry,
} from '@/features/hollowing/hollowingPreviewTypes';
import { attemptAsync, withCleanupAsync } from '@/utils/compilerControlFlow';
import {
  CAVITY_HOLLOWING_LABEL,
  CLEAR_HOLLOWING_LABEL,
  HOLLOWING_SETTINGS_LABEL,
  INFILL_HOLLOWING_LABEL,
  RESET_HOLLOWING_LABEL,
  SHELL_HOLLOWING_LABEL,
} from '@/features/scene/sceneHistoryLabels';

type SceneManager = ReturnType<typeof useSceneCollectionManager>;
type TransformManager = ReturnType<typeof useTransformManager>;

const HOLLOW_PREVIEW_THICKNESS_QUANTUM_MM = 0.2;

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

function quantizePreviewShellThicknessMm(valueMm: number): number {
  const clamped = Math.max(0.1, valueMm);
  return Number((Math.round(clamped / HOLLOW_PREVIEW_THICKNESS_QUANTUM_MM) * HOLLOW_PREVIEW_THICKNESS_QUANTUM_MM).toFixed(3));
}

/** Late/cross-cutting dependencies the hollowing manager reads at event/effect
 *  time via deps.current.*. Home populates this ref AFTER the hole-punch manager
 *  and shared callbacks exist, breaking the TDZ/dependency cycle. */
export type HollowingManagerDeps = {
  showOperationError: (message: string) => void;
  setShowDamagedModelDialog: React.Dispatch<React.SetStateAction<boolean>>;
  /** Modifier-apply overlay finalizing controls (useModifierApplyOverlay in Home). */
  beginFinalizing: (kind: 'hollowing' | 'holePunch') => void;
  clearFinalizing: () => void;
  nextPaint: () => Promise<void>;
  persistActiveModelModifiers: (next: ModelMeshModifiers | undefined, options?: ModelMeshModifiersHistoryOptions) => void;
  setPendingModifierResetAction: React.Dispatch<React.SetStateAction<'hollowing' | 'hole_punch' | 'clear_hollowing' | null>>;
  setInteriorView: React.Dispatch<React.SetStateAction<boolean>>;
  computeAutoHolePunchDepthMmForGeometry: (
    model: SceneManager['models'][number],
    targetGeometry: THREE.BufferGeometry,
    worldPoint: THREE.Vector3,
    worldNormal: THREE.Vector3,
  ) => number;
  setHolePunchState: React.Dispatch<React.SetStateAction<HolePunchPanelState>>;
  setHolePunchPlacements: React.Dispatch<React.SetStateAction<HolePunchPlacementState[]>>;
  holePunchPlacementsRef: React.MutableRefObject<HolePunchPlacementState[]>;
  setPendingHolePunchAutoApplyModelId: React.Dispatch<React.SetStateAction<string | null>>;
  setPendingBlockerResetState: React.Dispatch<React.SetStateAction<HollowingPanelState | null>>;
  setSelectedHolePunchPlacementIds: React.Dispatch<React.SetStateAction<string[]>>;
  setHoveredHolePunchPlacementId: React.Dispatch<React.SetStateAction<string | null>>;
  setHolePunchHoverPlacement: React.Dispatch<React.SetStateAction<HolePunchPlacementState | null>>;
};

export type UseHollowingManagerOptions = {
  scene: SceneManager;
  transformMgr: TransformManager;
  /** Whether the interior view is on; the manager turns it off when its cavity goes away. */
  interiorView: boolean;
  deps: React.MutableRefObject<HollowingManagerDeps>;
};

export function useHollowingManager({
  scene,
  transformMgr,
  interiorView,
  // Renamed so the compiler sees a ref: its `.current` is read when a callback
  // runs, never during render.
  deps: depsRef,
}: UseHollowingManagerOptions) {
  const { _ } = useLingui();
  // Members, not the manager objects: both are new objects on every render, so a
  // dependency list can only name what a callback actually reads.
  const {
    activeModel: sceneActiveModel,
    activeModelId: sceneActiveModelId,
    getModelMeshModifiers,
    mode: sceneMode,
    models: sceneModels,
    replaceModelGeometry,
    setModelMeshModifiers,
  } = scene;
  const { transformMode } = transformMgr;
  const [isPreviewingHollowing, setIsPreviewingHollowing] = React.useState(false);
  const [hollowPreview, setHollowPreview] = React.useState<HollowPreviewState | null>(null);
  const [hollowingState, setHollowingState] = React.useState<HollowingPanelState>({
    mode: 'cavity',
    voxelSizeMm: 0.65,
    shellThicknessMm: 2.0,
    infillMode: 'lattice',
    infillCellMm: 4.2426,
    infillBeamRadiusMm: 0.35,
    openFace: 'z_max',
  });
  const [isShellOpenFaceSelected, setIsShellOpenFaceSelected] = React.useState(true);
  const [hollowingDraftEnabled, setHollowingDraftEnabled] = React.useState(false);
  const [hollowingEditMode, setHollowingEditMode] = React.useState(false);
  const [blockedHollowVoxelIndices, setBlockedHollowVoxelIndices] = React.useState<number[]>([]);
  const [editingBlockedHollowVoxelIndices, setEditingBlockedHollowVoxelIndices] = React.useState<number[]>([]);
  const [isApplyingBlockersHollowing, setIsApplyingBlockersHollowing] = React.useState(false);
  const [isApplyingHollowing, setIsApplyingHollowing] = React.useState(false);
  /** Moves each time a hollow source read from the scene file lands in the source cache. */
  const [hollowSourceLoadVersion, setHollowSourceLoadVersion] = React.useState(0);

  const editingBlockedHollowVoxelIndicesRef = React.useRef<number[]>([]);
  const hollowingEditModeRef = React.useRef(false);
  const hollowPreviewDebounceTimerRef = React.useRef<number | ReturnType<typeof setTimeout> | null>(null);
  const hollowPreviewRequestSeqRef = React.useRef(0);
  const hollowPreviewResultCacheRef = React.useRef<Map<string, HollowPreviewCacheEntry>>(new Map());
  const hollowPreviewWarmupKeyRef = React.useRef<string | null>(null);
  const hollowingSourceByModelIdRef = React.useRef<Map<string, HollowingSourceEntry>>(new Map());
  const cavityGeometryByModelIdRef = React.useRef<Map<string, CavityGeometryEntry>>(new Map());
  const hollowSourceLoadsInFlightRef = React.useRef(new Set<string>());
  const cavityLoadsInFlightRef = React.useRef(new Set<string>());
  /**
   * A copy of the cavity map above, taken whenever it changes, for render to read.
   * The map is a ref, so a read of it does not subscribe anything: without this, a
   * value derived from it — "is interior view available?" — keeps the answer it had
   * on the last render that happened for some other reason, and the feature stayed
   * enabled after the hollow that justified it was reset. The copy is taken in the
   * updater, so it holds every change made before the render that applies it.
   */
  const [cavityGeometryByModelId, setCavityGeometryByModelId] = React.useState<ReadonlyMap<string, CavityGeometryEntry>>(
    () => new Map(),
  );
  const markCavityGeometryChanged = React.useCallback(() => {
    setCavityGeometryByModelId(() => new Map(cavityGeometryByModelIdRef.current));
  }, []);
  const bakedHollowingBeforeDraftRef = React.useRef<Map<string, ModelHollowingModifier>>(new Map());

  const rememberBakedHollowing = React.useCallback((model: NonNullable<SceneManager['activeModel']>) => {
    const hollowing = model.meshModifiers?.hollowing;
    if (hollowing?.enabled && hollowing.bakedIntoGeometry && !bakedHollowingBeforeDraftRef.current.has(model.id)) {
      bakedHollowingBeforeDraftRef.current.set(model.id, hollowing);
    }
  }, []);

  const defaultHollowingState = React.useMemo<HollowingPanelState>(() => ({
    mode: 'cavity',
    voxelSizeMm: 0.65,
    shellThicknessMm: 2.0,
    infillMode: 'lattice',
    infillCellMm: 4.2426,
    infillBeamRadiusMm: 0.35,
    openFace: 'z_max',
  }), []);
  const clearPendingHollowPreviewDebounce = React.useCallback(() => {
    if (hollowPreviewDebounceTimerRef.current !== null) {
      clearTimeout(hollowPreviewDebounceTimerRef.current);
      hollowPreviewDebounceTimerRef.current = null;
    }
  }, []);

  const clearHollowPreview = React.useCallback(() => {
    hollowPreviewRequestSeqRef.current += 1;
    setIsPreviewingHollowing(false);
    clearPendingHollowPreviewDebounce();
    setHollowPreview((previous) => {
      if (previous) {
        disposeHollowPreviewGeometryIfUncached(previous.geometry, hollowPreviewResultCacheRef.current.values());
        disposeHollowPreviewGeometryIfUncached(previous.infillGeometry ?? null, hollowPreviewResultCacheRef.current.values());
      }
      return null;
    });
  }, [clearPendingHollowPreviewDebounce]);

  const releaseHollowingCachesForModel = React.useCallback((modelId: string) => {
    if (sceneActiveModelId === modelId || hollowPreview?.modelId === modelId) clearHollowPreview();
    const source = hollowingSourceByModelIdRef.current.get(modelId);
    source?.geometry.dispose();
    hollowingSourceByModelIdRef.current.delete(modelId);
    const cavity = cavityGeometryByModelIdRef.current.get(modelId);
    cavity?.geometry.dispose();
    if (cavityGeometryByModelIdRef.current.delete(modelId)) markCavityGeometryChanged();
    for (const [key, entry] of hollowPreviewResultCacheRef.current) {
      if (entry.modelId !== modelId) continue;
      disposeHollowPreviewCacheEntry(entry);
      hollowPreviewResultCacheRef.current.delete(key);
    }
    bakedHollowingBeforeDraftRef.current.delete(modelId);
  }, [clearHollowPreview, hollowPreview?.modelId, sceneActiveModelId, markCavityGeometryChanged]);

  const handleApplyHollowing = React.useCallback(() => {
    void (async () => {
      const activeModel = sceneActiveModel;
      if (!activeModel) return;

      const persistedHollowing = activeModel.meshModifiers?.hollowing;
      const shouldApply = hollowingDraftEnabled || !persistedHollowing?.enabled;
      if (!shouldApply) return;

      if (hollowingState.mode === 'shell_open_face' && !isShellOpenFaceSelected) {
        depsRef.current.showOperationError(shellModeNeedsFaceMessage(_));
        return;
      }

      const holesWereAlreadyBaked = activeModel.meshModifiers?.holePunchesBakedIntoGeometry === true;

      const existingSource = hollowingSourceByModelIdRef.current.get(activeModel.id);
      const needsNewSource = !existingSource || !persistedHollowing?.enabled;

      let sourceGeometry: THREE.BufferGeometry;
      if (needsNewSource) {
        if (existingSource) {
          existingSource.geometry.dispose();
        }

        if (persistedHollowing?.enabled) {
          const restoredFromSnapshot = await restoreGeometryFromSnapshot(persistedHollowing);
          sourceGeometry = restoredFromSnapshot ?? cloneResidentGeometry(activeModel.geometry.geometry);
        } else {
          // Use the current geometry which may already have baked holes.
          sourceGeometry = cloneResidentGeometry(activeModel.geometry.geometry);
        }

        hollowingSourceByModelIdRef.current.set(activeModel.id, {
          geometry: sourceGeometry,
        });
      } else {
        sourceGeometry = existingSource.geometry;
      }

      setIsApplyingHollowing(true);
      return withCleanupAsync(async () => {
        const outcome = await attemptAsync(async () => {
          const effectiveHollowMode = hollowingState.mode === 'shell_open_face'
            ? 'cavity'
            : hollowingState.mode;
          const shellScaleFactor = getUniformScaleFactorForThickness(activeModel.transform.scale);
          const bbox = sourceGeometry.boundingBox ?? new THREE.Box3().setFromBufferAttribute(
            sourceGeometry.getAttribute('position') as THREE.BufferAttribute,
          );
          const bboxSize = bbox.getSize(new THREE.Vector3());
          const maxExtent = Math.max(bboxSize.x, bboxSize.y, bboxSize.z);
          const applyQuat = quaternionFromGlobalEuler(activeModel.transform.rotation);
          const options: HollowOptions = {
            mode: effectiveHollowMode,
            voxelResolution: computeVoxelResolution(worldMmToLocalMm(hollowingState.voxelSizeMm, shellScaleFactor), maxExtent),
            shellThicknessMm: worldMmToLocalMm(hollowingState.shellThicknessMm, shellScaleFactor),
            blockedVoxelIndices: blockedHollowVoxelIndices,
            infillMode: hollowingState.infillMode,
            infillCellMm: worldMmToLocalMm(hollowingState.infillCellMm, shellScaleFactor),
            infillBeamRadiusMm: worldMmToLocalMm(hollowingState.infillBeamRadiusMm, shellScaleFactor),
            openFace: hollowingState.openFace,
            drainHoles: [],
            previewCavityOnly: false,
            smoothInternalSurfaces: true,
            internalChamferPasses: 2,
            rotationQuat: [applyQuat.x, applyQuat.y, applyQuat.z, applyQuat.w],
          };
          const sourceGeometryKey = buildGeometryVersionKey(sourceGeometry);
          const sessionId = await openHollowSession(
            sourceGeometry,
            `${activeModel.id}::${sourceGeometryKey}`,
          );

          const result = sessionId
            ? await applyHollowSession(sessionId, options)
            : await hollowFromGeometry(sourceGeometry, options);
          if (!result) {
            depsRef.current.showOperationError(hollowingDesktopOnlyMessage(_));
            return;
          }

          // Detect hollowing failure: if no voxels were removed, the manifold
          // stabilization could not resolve the cavity surface, likely because
          // the mesh is too damaged for boolean operations.
          if (result.report && 'removedVoxels' in result.report && result.report.removedVoxels === 0) {
            depsRef.current.setShowDamagedModelDialog(true);
            return;
          }

          // Backend work is done — everything below is main-thread mesh
          // finalization. Switch the blocking overlay to the "loading mesh"
          // message and give it one frame to paint before the heavy
          // synchronous block starts; the drain-watcher effect clears the
          // flag once the swap and its deferred work have settled.
          depsRef.current.beginFinalizing('hollowing');
          await depsRef.current.nextPaint();

          const nextGeometry = result.geometry;
          nextGeometry.computeBoundingSphere();

          let cavityGeometry: THREE.BufferGeometry | undefined;
          if (result.cavity) {
            cavityGeometry = geometryFromIndexedMesh(result.cavity);
            cavityGeometry.computeBoundingSphere();
            // Interior placement builds an SDFCache from whatever mesh the click
            // hit, and the cavity mesh is one of those. Without a boundsTree the
            // cache throws and every interior support press dies, so accelerate it
            // here, where the geometry is born, rather than at each consumer.
            accelerateGeometry(cavityGeometry);
          }

          const sourceSnapshot = snapshotOrReference(sourceGeometry);
          let cavityPositionsBase64: string | undefined;
          let cavityPositionCount: number | undefined;
          if (result.cavity) {
            // Recenter the PERSISTED cavity by the same −center ExportManager
            // bakes into the model STL on save (model.geometry.center, which
            // replaceModelGeometry derives from nextGeometry's bounding box).
            // On reload the cavity is rebuilt verbatim, so the on-disk cavity
            // must share the model's centered frame or it renders displaced by
            // ~half the model height. The in-session cavity geometry (built above
            // from raw positions) is intentionally left untouched.
            if (!nextGeometry.boundingBox) nextGeometry.computeBoundingBox();
            const modelCenter = new THREE.Vector3();
            nextGeometry.boundingBox?.getCenter(modelCenter);
            const cavitySnapshot = snapshotGeometryPositions(geometryFromIndexedMesh({
              positions: centerCavityPositions(result.cavity.positions, modelCenter),
              index: result.cavity.index,
            }));
            cavityPositionsBase64 = cavitySnapshot.sourcePositionsBase64;
            cavityPositionCount = cavitySnapshot.sourcePositionCount;
          }

          const nextHolePunchPlacements = depsRef.current.holePunchPlacementsRef.current.map((placement) => {
            if (placement.modelId !== activeModel.id || placement.depthMode !== 'auto') {
              return placement;
            }

            return {
              ...placement,
              depthMm: depsRef.current.computeAutoHolePunchDepthMmForGeometry(
                activeModel,
                nextGeometry,
                placement.worldPoint,
                placement.worldNormal,
              ),
            };
          });

          const persistedHolePunches = toPersistedHolePunchPlacements(
            { geometry: { geometry: nextGeometry } as GeometryWithBounds },
            nextHolePunchPlacements.filter((placement) => placement.modelId === activeModel.id),
          ).filter((placement) => placement.radiusMm > 0 && placement.depthMm > 0);

          // When holes were already baked before hollowing, they were passed as
          // drainHoles to the hollower which already cut them — no re-apply needed.
          // Only auto-reapply holes that were in draft state (not yet baked).
          const shouldAutoReapplyHolePunches = !holesWereAlreadyBaked && persistedHolePunches.length > 0;

          const nextModifiers: ModelMeshModifiers = {
            ...(activeModel.meshModifiers ?? {}),
            hollowing: {
              enabled: true,
              bakedIntoGeometry: true,
              sourcePositionsBase64: sourceSnapshot.sourcePositionsBase64,
              sourcePositionsRange: sourceSnapshot.sourcePositionsRange,
              sourcePositionCount: sourceSnapshot.sourcePositionCount,
              cavityPositionsBase64,
              cavityPositionCount,
              blockedVoxelIndices: blockedHollowVoxelIndices,
              blockedVoxelRotationQuat: blockedHollowVoxelIndices.length > 0
                ? getRotationQuatTuple(activeModel.transform.rotation)
                : undefined,
              mode: effectiveHollowMode,
              voxelSizeMm: hollowingState.voxelSizeMm,
              shellThicknessMm: hollowingState.shellThicknessMm,
              infillMode: hollowingState.infillMode,
              infillCellMm: hollowingState.infillCellMm,
              infillBeamRadiusMm: hollowingState.infillBeamRadiusMm,
              openFace: hollowingState.openFace,
              openFaceSelected: hollowingState.mode === 'shell_open_face'
                ? isShellOpenFaceSelected
                : true,
            },
            holePunches: persistedHolePunches,
            holePunchAppliedPlacements: holesWereAlreadyBaked ? persistedHolePunches : [],
            holePunchesBakedIntoGeometry: holesWereAlreadyBaked,
            holePunchSourcePositionsBase64: holesWereAlreadyBaked
              ? (activeModel.meshModifiers?.holePunchSourcePositionsBase64 ?? undefined)
              : undefined,
            holePunchSourcePositionsRange: holesWereAlreadyBaked
              ? activeModel.meshModifiers?.holePunchSourcePositionsRange
              : undefined,
            holePunchSourcePositionCount: holesWereAlreadyBaked
              ? (activeModel.meshModifiers?.holePunchSourcePositionCount ?? undefined)
              : undefined,
          };

          const previousBaked = bakedHollowingBeforeDraftRef.current.get(activeModel.id)
            ?? (persistedHollowing?.bakedIntoGeometry ? persistedHollowing : undefined);
          // Undo returns to the draft Apply started from, blockers included: it sits on the
          // source geometry, so it slices the same. Not when that draft was edited over an
          // earlier Apply, whose geometry is hollow already: then it is the earlier one.
          const beforeModifiers: ModelMeshModifiers = { ...(activeModel.meshModifiers ?? {}) };
          if (previousBaked) beforeModifiers.hollowing = previousBaked;

          const modeLabel = hollowingState.mode === 'shell_open_face'
            ? SHELL_HOLLOWING_LABEL
            : hollowingState.mode === 'infill'
              ? INFILL_HOLLOWING_LABEL
              : CAVITY_HOLLOWING_LABEL;
          const replaced = replaceModelGeometry(
            activeModel.id,
            nextGeometry,
            modeLabel,
            { meshModifiersBefore: beforeModifiers, meshModifiersAfter: nextModifiers },
          );
          if (!replaced) {
            nextGeometry.dispose();
            cavityGeometry?.dispose();
            depsRef.current.clearFinalizing();
            return;
          }
          bakedHollowingBeforeDraftRef.current.delete(activeModel.id);

          const existingCavity = cavityGeometryByModelIdRef.current.get(activeModel.id);
          existingCavity?.geometry.dispose();
          if (cavityGeometry) {
            cavityGeometryByModelIdRef.current.set(activeModel.id, { geometry: cavityGeometry });
          } else {
            cavityGeometryByModelIdRef.current.delete(activeModel.id);
          }
          markCavityGeometryChanged();
          depsRef.current.setHolePunchState((previous) => (
            previous.depthMode === 'auto' ? previous : { ...previous, depthMode: 'auto' }
          ));
          depsRef.current.setHolePunchPlacements(nextHolePunchPlacements);
          clearHollowPreview();

          if (shouldAutoReapplyHolePunches) {
            depsRef.current.setPendingHolePunchAutoApplyModelId(activeModel.id);
          }
        });
        if (outcome.ok) return outcome.value;
        const error = outcome.error;
        const message = error instanceof Error ? error.message : String(error);
        depsRef.current.showOperationError(hollowingFailedMessage(message, _));
        depsRef.current.clearFinalizing();
      }, () => {
        setIsApplyingHollowing(false);
        setIsApplyingBlockersHollowing(false);
      });
    })();
  }, [_, blockedHollowVoxelIndices, hollowingDraftEnabled, hollowingState, isShellOpenFaceSelected, markCavityGeometryChanged, depsRef, replaceModelGeometry, sceneActiveModel, clearHollowPreview]);

  const handleResetHollowing = React.useCallback(async () => {
    const activeModel = sceneActiveModel;
    if (!activeModel) return;

    const sourceEntry = hollowingSourceByModelIdRef.current.get(activeModel.id)
      ?? await (async () => {
        const restored = await restoreGeometryFromSnapshot(activeModel.meshModifiers?.hollowing ?? {});
        if (!restored) return null;
        const entry = { geometry: restored };
        hollowingSourceByModelIdRef.current.set(activeModel.id, entry);
        return entry;
      })();

    if (!sourceEntry) {
      depsRef.current.showOperationError(hollowingRemoveUnavailableMessage(_));
      return;
    }
    const nextModifiers: ModelMeshModifiers = {
      ...(activeModel.meshModifiers ?? {}),
      // Preserve hole punch baked state — the geometry restored from the
      // hollowing source still contains any pre-baked holes, so the system
      // must not lose track of them.
      holePunchAppliedPlacements: activeModel.meshModifiers?.holePunches ?? [],
      holePunchesBakedIntoGeometry: activeModel.meshModifiers?.holePunchesBakedIntoGeometry === true,
      holePunchSourcePositionsBase64: activeModel.meshModifiers?.holePunchSourcePositionsBase64,
      holePunchSourcePositionsRange: activeModel.meshModifiers?.holePunchSourcePositionsRange,
      holePunchSourcePositionCount: activeModel.meshModifiers?.holePunchSourcePositionCount,
    };
    delete nextModifiers.hollowing;

    const restoredGeometry = cloneResidentGeometry(sourceEntry.geometry);
    const restored = replaceModelGeometry(activeModel.id, restoredGeometry, RESET_HOLLOWING_LABEL, {
      meshModifiersAfter: nextModifiers,
    });
    if (!restored) {
      restoredGeometry.dispose();
      return;
    }
    releaseHollowingCachesForModel(activeModel.id);
    depsRef.current.setPendingBlockerResetState(null);
    depsRef.current.setInteriorView(false);
    setHollowingState(defaultHollowingState);
    setIsShellOpenFaceSelected(true);
    setHollowingDraftEnabled(false);
    setHollowingEditMode(false);
    setBlockedHollowVoxelIndices([]);
    setEditingBlockedHollowVoxelIndices([]);
  }, [_, defaultHollowingState, releaseHollowingCachesForModel, sceneActiveModel, depsRef, replaceModelGeometry]);

  const handleClearAppliedHollowing = React.useCallback(async () => {
    const activeModel = sceneActiveModel;
    if (!activeModel) return;

    const sourceEntry = hollowingSourceByModelIdRef.current.get(activeModel.id)
      ?? await (async () => {
        const restored = await restoreGeometryFromSnapshot(activeModel.meshModifiers?.hollowing ?? {});
        if (!restored) return null;
        const entry = { geometry: restored };
        hollowingSourceByModelIdRef.current.set(activeModel.id, entry);
        return entry;
      })();

    if (!sourceEntry) {
      depsRef.current.showOperationError(hollowingRemoveUnavailableMessage(_));
      return;
    }
    const nextModifiers: ModelMeshModifiers = {
      ...(activeModel.meshModifiers ?? {}),
      holePunchAppliedPlacements: activeModel.meshModifiers?.holePunches ?? [],
      holePunchesBakedIntoGeometry: activeModel.meshModifiers?.holePunchesBakedIntoGeometry === true,
      holePunchSourcePositionsBase64: activeModel.meshModifiers?.holePunchSourcePositionsBase64,
      holePunchSourcePositionsRange: activeModel.meshModifiers?.holePunchSourcePositionsRange,
      holePunchSourcePositionCount: activeModel.meshModifiers?.holePunchSourcePositionCount,
    };
    delete nextModifiers.hollowing;

    const restoredGeometry = cloneResidentGeometry(sourceEntry.geometry);
    const restored = replaceModelGeometry(activeModel.id, restoredGeometry, CLEAR_HOLLOWING_LABEL, {
      meshModifiersAfter: nextModifiers,
    });
    if (!restored) {
      restoredGeometry.dispose();
      return;
    }
    releaseHollowingCachesForModel(activeModel.id);
    depsRef.current.setPendingBlockerResetState(null);
    depsRef.current.setInteriorView(false);
    setHollowingDraftEnabled(false);
    setHollowingEditMode(false);
    setBlockedHollowVoxelIndices([]);
    setEditingBlockedHollowVoxelIndices([]);
  }, [_, releaseHollowingCachesForModel, sceneActiveModel, depsRef, replaceModelGeometry]);

  const handleResetHollowingSettings = React.useCallback(() => {
    setHollowingState(defaultHollowingState);
    setIsShellOpenFaceSelected(true);
  }, [defaultHollowingState]);

  const handleHollowingStateChange = React.useCallback((next: HollowingPanelState) => {
    const openFaceChanged = next.openFace !== hollowingState.openFace;
    const resolutionChanged = Math.abs(next.voxelSizeMm - hollowingState.voxelSizeMm) > 1e-6;
    const thicknessChanged = Math.abs(next.shellThicknessMm - hollowingState.shellThicknessMm) > 1e-6;
    const blockedVoxelIndices = resolutionChanged
      ? []
      : blockedHollowVoxelIndices;
    const nextShellOpenFaceSelected = next.mode === 'shell_open_face'
      ? (
        hollowingState.mode !== 'shell_open_face'
          ? false
          : (openFaceChanged ? true : isShellOpenFaceSelected)
      )
      : true;

    if (sceneActiveModel) rememberBakedHollowing(sceneActiveModel);
    // Warn before clearing blockers when adjusting resolution or thickness.
    if ((resolutionChanged || thicknessChanged) && blockedHollowVoxelIndices.length > 0) {
      depsRef.current.setPendingBlockerResetState(next);
      return;
    }

    setHollowingState(next);
    setIsShellOpenFaceSelected(nextShellOpenFaceSelected);
    setHollowingDraftEnabled(true);
    setBlockedHollowVoxelIndices(blockedVoxelIndices);
    // Clear editing indices when voxel resolution changes (new grid), but
    // preserve them when only shell thickness or mode changes so the user
    // stays in sphere edit mode with their current selection intact.
    if (!hollowingEditMode || resolutionChanged) {
      setEditingBlockedHollowVoxelIndices(blockedVoxelIndices);
    }

    if (!nextShellOpenFaceSelected) {
      depsRef.current.setSelectedHolePunchPlacementIds([]);
      depsRef.current.setHoveredHolePunchPlacementId(null);
      depsRef.current.setHolePunchHoverPlacement(null);
    }

    const activeModel = sceneActiveModel;
    if (!activeModel) return;

    depsRef.current.persistActiveModelModifiers({
      ...(activeModel.meshModifiers ?? {}),
      hollowing: {
        enabled: true,
        bakedIntoGeometry: false,
        sourcePositionsBase64: activeModel.meshModifiers?.hollowing?.sourcePositionsBase64,
        sourcePositionsRange: activeModel.meshModifiers?.hollowing?.sourcePositionsRange,
        sourcePositionCount: activeModel.meshModifiers?.hollowing?.sourcePositionCount,
        blockedVoxelIndices,
        mode: next.mode,
        voxelSizeMm: next.voxelSizeMm,
        shellThicknessMm: next.shellThicknessMm,
        infillMode: next.infillMode,
        infillCellMm: next.infillCellMm,
        infillBeamRadiusMm: next.infillBeamRadiusMm,
        openFace: next.openFace,
        openFaceSelected: nextShellOpenFaceSelected,
      },
    }, { historyDescription: HOLLOWING_SETTINGS_LABEL, merge: true });
  }, [blockedHollowVoxelIndices, hollowingEditMode, hollowingState.mode, hollowingState.openFace, hollowingState.shellThicknessMm, hollowingState.voxelSizeMm, isShellOpenFaceSelected, rememberBakedHollowing, sceneActiveModel, depsRef]);

  const isHollowingApplied = React.useMemo(() => {
    const modifier = sceneActiveModel?.meshModifiers?.hollowing;
    return Boolean(modifier?.enabled && modifier?.bakedIntoGeometry);
  }, [sceneActiveModel]);

  const persistedHollowingSignature = React.useMemo(
    () => serializeHollowingModifier(sceneActiveModel?.meshModifiers?.hollowing),
    [sceneActiveModel],
  );

  const draftHollowingSignature = React.useMemo(
    () => serializeHollowingModifier({
      enabled: hollowingDraftEnabled,
      blockedVoxelIndices: blockedHollowVoxelIndices,
      mode: hollowingState.mode,
      voxelSizeMm: hollowingState.voxelSizeMm,
      shellThicknessMm: hollowingState.shellThicknessMm,
      infillMode: hollowingState.infillMode,
      infillCellMm: hollowingState.infillCellMm,
      infillBeamRadiusMm: hollowingState.infillBeamRadiusMm,
      openFace: hollowingState.openFace,
      openFaceSelected: hollowingState.mode === 'shell_open_face'
        ? isShellOpenFaceSelected
        : true,
    }),
    [
      hollowingDraftEnabled,
      blockedHollowVoxelIndices,
      hollowingState.mode,
      hollowingState.openFace,
      hollowingState.infillMode,
      hollowingState.shellThicknessMm,
      hollowingState.infillBeamRadiusMm,
      hollowingState.infillCellMm,
      hollowingState.voxelSizeMm,
      isShellOpenFaceSelected,
    ],
  );

  const isShellFaceSelectionPending = hollowingState.mode === 'shell_open_face' && !isShellOpenFaceSelected;

  const isHollowingDirty = draftHollowingSignature !== persistedHollowingSignature;

  const canResetHollowing = React.useMemo(() => {
    const activeModel = sceneActiveModel;
    if (!activeModel) return false;
    const modifier = activeModel.meshModifiers?.hollowing;
    if (!modifier) return false;
    return Boolean(modifier.enabled || isHollowingDirty || isHollowingApplied);
  }, [isHollowingApplied, isHollowingDirty, sceneActiveModel]);

  const blockedHollowVoxelIndexSet = React.useMemo(
    () => new Set(blockedHollowVoxelIndices),
    [blockedHollowVoxelIndices],
  );

  const editingBlockedHollowVoxelIndexSet = React.useMemo(
    () => new Set(editingBlockedHollowVoxelIndices),
    [editingBlockedHollowVoxelIndices],
  );

  React.useEffect(() => {
    editingBlockedHollowVoxelIndicesRef.current = editingBlockedHollowVoxelIndices;
  }, [editingBlockedHollowVoxelIndices]);

  // Set while the edit mode was reopened by undoing a step Done had committed: the steps
  // walked through from there are committed ones, so they move the committed blockers too.
  // A new stroke ends that; its steps wait for Done like any other.
  const reopenedByHistoryRef = React.useRef(false);

  React.useEffect(() => {
    hollowingEditModeRef.current = hollowingEditMode;
    if (!hollowingEditMode) reopenedByHistoryRef.current = false;
  }, [hollowingEditMode]);

  /**
   * Replaces the blockers being edited. Each change is an undo step on the app's history, so
   * Ctrl+Z steps back through blocker edits like through any other — inside the edit mode, and
   * after Done, where the step applies to the committed blockers instead.
   */
  const applyEditingBlockedHollowVoxelIndices = React.useCallback((nextIndicesInput: Iterable<number>) => {
    const nextIndices = [...new Set(nextIndicesInput)]
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    const previousIndices = editingBlockedHollowVoxelIndicesRef.current;
    if (areSortedNumberArraysEqual(previousIndices, nextIndices)) {
      return false;
    }

    const modelId = sceneActiveModelId;
    if (modelId) {
      pushHollowingHistory({
        type: HOLLOWING_BLOCKERS_EDIT,
        payload: { modelId, before: [...previousIndices], after: nextIndices },
      });
    }

    reopenedByHistoryRef.current = false;
    editingBlockedHollowVoxelIndicesRef.current = nextIndices;
    setEditingBlockedHollowVoxelIndices(nextIndices);
    return true;
  }, [sceneActiveModelId]);

  // Read by the history handler, which outlives any one render.
  const sceneRef = React.useRef(scene);
  // Synced at the start of the commit, before any effect or handler can read it.
  React.useInsertionEffect(() => {
    sceneRef.current = scene;
  });

  React.useEffect(() => registerHollowingHistoryHandler(HOLLOWING_BLOCKERS_EDIT, (payload, direction) => {
    if (!payload?.modelId) return false;
    const target = direction === 'undo' ? payload.before : payload.after;
    const expected = direction === 'undo' ? payload.after : payload.before;
    const currentScene = sceneRef.current;

    const model = currentScene.models.find((candidate) => candidate.id === payload.modelId);
    const modifiers = currentScene.getModelMeshModifiers(payload.modelId);
    const hollowing = modifiers?.hollowing;
    const committedMatches = Boolean(model && hollowing) && areSortedNumberArraysEqual(
      [...(hollowing?.blockedVoxelIndices ?? [])].sort((a, b) => a - b),
      expected,
    );
    const commit = () => {
      if (!model || !hollowing) return;
      currentScene.setModelMeshModifiers(payload.modelId, {
        ...modifiers,
        hollowing: {
          ...hollowing,
          blockedVoxelIndices: [...target],
          blockedVoxelRotationQuat: target.length > 0
            ? (hollowing.blockedVoxelRotationQuat ?? getRotationQuatTuple(model.transform.rotation))
            : undefined,
        },
      });
    };
    const edit = () => {
      editingBlockedHollowVoxelIndicesRef.current = [...target];
      setEditingBlockedHollowVoxelIndices([...target]);
    };
    const isActiveModel = currentScene.activeModelId === payload.modelId;

    // Still editing this model: the step moves the blockers being edited.
    if (hollowingEditModeRef.current && isActiveModel) {
      if (!areSortedNumberArraysEqual(editingBlockedHollowVoxelIndicesRef.current, expected)) return false;
      edit();
      if (reopenedByHistoryRef.current && committedMatches) commit();
      return true;
    }

    // Otherwise it moves the committed blockers, which the panel resyncs from, and takes the
    // user back into the edit mode the step was made in. A step from an edit session that
    // ended without Done no longer matches them, and is dropped.
    if (!committedMatches) return false;
    commit();
    if (isActiveModel) {
      edit();
      reopenedByHistoryRef.current = true;
      hollowingEditModeRef.current = true;
      setHollowingEditMode(true);
    }
    return true;
  }), []);

  const blockedPreviewVoxelInstanceIdSet = React.useMemo(() => {
    const preview = hollowPreview;
    if (!preview) return new Set<number>();
    const activeBlockedIndexSet = hollowingEditMode
      ? editingBlockedHollowVoxelIndexSet
      : blockedHollowVoxelIndexSet;

    const next = new Set<number>();
    for (let instanceIndex = 0; instanceIndex < preview.removedVoxelIndices.length; instanceIndex += 1) {
      if (activeBlockedIndexSet.has(preview.removedVoxelIndices[instanceIndex] ?? -1)) {
        next.add(instanceIndex);
      }
    }
    // Also map committed blocked voxel centers: their instance index is
    // offset past the removed voxels. If the user cleared a blocked voxel
    // from the editing set, it won't be in activeBlockedIndexSet and will
    // render as yellow.
    if (preview.blockedVoxelCenters) {
      const blockedCount = Math.floor(preview.blockedVoxelCenters.length / 3);
      for (let blockedIndex = 0; blockedIndex < blockedCount; blockedIndex += 1) {
        const gridIndex = preview.blockedVoxelIndices
          ? preview.blockedVoxelIndices[blockedIndex]
          : blockedHollowVoxelIndices[blockedIndex];
        if (activeBlockedIndexSet.has(gridIndex)) {
          next.add(preview.removedVoxelIndices.length + blockedIndex);
        }
      }
    }
    return next;
  }, [blockedHollowVoxelIndexSet, blockedHollowVoxelIndices, editingBlockedHollowVoxelIndexSet, hollowPreview, hollowingEditMode]);

  const commitBlockedHollowVoxelIndices = React.useCallback((nextIndices: number[]) => {
    const activeModel = sceneActiveModel;
    if (!activeModel) return;
    rememberBakedHollowing(activeModel);

    setBlockedHollowVoxelIndices(nextIndices);
    setHollowingDraftEnabled(true);
    depsRef.current.persistActiveModelModifiers({
      ...(activeModel.meshModifiers ?? {}),
      hollowing: {
        enabled: true,
        bakedIntoGeometry: false,
        sourcePositionsBase64: activeModel.meshModifiers?.hollowing?.sourcePositionsBase64,
        sourcePositionsRange: activeModel.meshModifiers?.hollowing?.sourcePositionsRange,
        sourcePositionCount: activeModel.meshModifiers?.hollowing?.sourcePositionCount,
        blockedVoxelIndices: nextIndices,
        blockedVoxelRotationQuat: nextIndices.length > 0
          ? getRotationQuatTuple(activeModel.transform.rotation)
          : undefined,
        mode: hollowingState.mode,
        voxelSizeMm: hollowingState.voxelSizeMm,
        shellThicknessMm: hollowingState.shellThicknessMm,
        infillMode: hollowingState.infillMode,
        infillCellMm: hollowingState.infillCellMm,
        infillBeamRadiusMm: hollowingState.infillBeamRadiusMm,
        openFace: hollowingState.openFace,
        openFaceSelected: hollowingState.mode === 'shell_open_face'
          ? isShellOpenFaceSelected
          : true,
      },
    });
  }, [hollowingState, isShellOpenFaceSelected, rememberBakedHollowing, sceneActiveModel, depsRef]);

  const toggleBlockedHollowVoxelIndex = React.useCallback((voxelIndex: number) => {
    const currentPreview = hollowPreview;
    if (!currentPreview || voxelIndex < 0) return;

    let gridVoxelIndex: number;

    const removedCount = currentPreview.removedVoxelIndices.length;
    if (voxelIndex < removedCount) {
      // Instance in the removed voxel array — look up grid index directly.
      gridVoxelIndex = currentPreview.removedVoxelIndices[voxelIndex];
    } else {
      // Instance in the appended blocked-only array — look up via the echoed
      // accepted indices (in lockstep with the blocked centers), falling back
      // to the committed set when the echo is unavailable.
      const blockedOffset = voxelIndex - removedCount;
      gridVoxelIndex = currentPreview.blockedVoxelIndices
        ? currentPreview.blockedVoxelIndices[blockedOffset]
        : blockedHollowVoxelIndices[blockedOffset];
    }

    if (!Number.isFinite(gridVoxelIndex)) return;

    const next = new Set(editingBlockedHollowVoxelIndexSet);
    if (next.has(gridVoxelIndex)) {
      next.delete(gridVoxelIndex);
    } else {
      next.add(gridVoxelIndex);
    }
    applyEditingBlockedHollowVoxelIndices(next);
  }, [applyEditingBlockedHollowVoxelIndices, blockedHollowVoxelIndices, editingBlockedHollowVoxelIndexSet, hollowPreview]);

  const requestResetHollowing = React.useCallback(() => {
    if (!canResetHollowing || isApplyingHollowing || isPreviewingHollowing) return;
    depsRef.current.setPendingModifierResetAction('hollowing');
  }, [canResetHollowing, isApplyingHollowing, isPreviewingHollowing, depsRef]);

  const requestClearAppliedHollowing = React.useCallback(() => {
    depsRef.current.setPendingModifierResetAction('clear_hollowing');
  }, [depsRef]);

  const ensureRangeSourceLoaded = React.useCallback((activeModel: (typeof sceneModels)[number]) => {
    const modelId = activeModel.id;
    const hollowing = activeModel.meshModifiers?.hollowing;
    if (!hollowing || hollowSourceLoadsInFlightRef.current.has(modelId)) return;
    hollowSourceLoadsInFlightRef.current.add(modelId);
    void restoreGeometryFromSnapshot(hollowing)
      .then((geometry) => {
        if (!geometry) throw new Error('the snapshot does not match its vertex count');
        hollowingSourceByModelIdRef.current.set(modelId, { geometry });
        setHollowSourceLoadVersion((version) => version + 1);
      })
      .catch((error: unknown) => console.warn('[hollowing] could not load the hollow source', modelId, error))
      .finally(() => hollowSourceLoadsInFlightRef.current.delete(modelId));
  }, []);

  /** The hollow source of `activeModel`; null while it is still being read from the scene file. */
  const resolveHollowPreviewSourceGeometry = React.useCallback((activeModel: (typeof sceneModels)[number]): THREE.BufferGeometry | null => {
    const sourceEntry = hollowingSourceByModelIdRef.current.get(activeModel.id);
    if (sourceEntry) {
      return sourceEntry.geometry;
    }

    // Only restore from the hollowing snapshot if hollowing is actually baked
    // (or at least enabled). If hollowing was reset/cleared, the snapshot is a
    // stale copy of the pre-hollowing geometry which may have holes that have
    // since been removed — using it would make the preview ignore hole changes.
    const h = activeModel.meshModifiers?.hollowing;
    const snapshotIsValid = h && hasStoredSnapshot(h) && (h.bakedIntoGeometry || h.enabled);
    if (snapshotIsValid && !h.sourcePositionsBase64) {
      ensureRangeSourceLoaded(activeModel);
      return null;
    }
    const restoredFromSnapshot = snapshotIsValid
      ? geometryFromSnapshot(h)
      : null;
    if (restoredFromSnapshot) {
      hollowingSourceByModelIdRef.current.set(activeModel.id, { geometry: restoredFromSnapshot });
      return restoredFromSnapshot;
    }

    return activeModel.geometry.geometry;
  }, [ensureRangeSourceLoaded]);

  const buildHollowingOptions = React.useCallback((
    modelScale: THREE.Vector3,
    maxExtent: number,
    tuning?: { preview?: boolean; previewShellThicknessMm?: number },
    stateOverride?: HollowingPanelState,
  ): HollowOptions => {
    const preview = Boolean(tuning?.preview);
    const state = stateOverride ?? hollowingState;
    const effectiveHollowMode = state.mode === 'shell_open_face'
      ? 'cavity'
      : state.mode;
    const voxelResolution = computeVoxelResolution(
      worldMmToLocalMm(state.voxelSizeMm, getUniformScaleFactorForThickness(modelScale)),
      maxExtent,
    );
    const shellThicknessMmWorld = preview
      ? (tuning?.previewShellThicknessMm ?? state.shellThicknessMm)
      : state.shellThicknessMm;
    const hasCommittedBlockedVoxels = blockedHollowVoxelIndices.length > 0;

    return {
      mode: effectiveHollowMode,
      voxelResolution,
      shellThicknessMm: worldMmToLocalMm(
        shellThicknessMmWorld,
        getUniformScaleFactorForThickness(modelScale),
      ),
      blockedVoxelIndices: blockedHollowVoxelIndices,
      infillMode: state.infillMode,
      infillCellMm: worldMmToLocalMm(
        state.infillCellMm,
        getUniformScaleFactorForThickness(modelScale),
      ),
      infillBeamRadiusMm: worldMmToLocalMm(
        state.infillBeamRadiusMm,
        getUniformScaleFactorForThickness(modelScale),
      ),
      openFace: state.openFace,
      drainHoles: [],
      previewCavityOnly: false,
      smoothInternalSurfaces: !preview || hasCommittedBlockedVoxels,
      internalChamferPasses: !preview || hasCommittedBlockedVoxels ? 2 : 0,
    };
  }, [hollowingState, blockedHollowVoxelIndices]);

  const buildHollowPreviewRequest = React.useCallback((
    activeModel: (typeof sceneModels)[number],
    overrideState?: HollowingPanelState,
  ) => {
    const previewState = overrideState ?? hollowingState;
    const previewShellThicknessMm = quantizePreviewShellThicknessMm(previewState.shellThicknessMm);
    const sourceGeometry = resolveHollowPreviewSourceGeometry(activeModel);
    if (!sourceGeometry) return null;
    const sourceGeometryKey = buildGeometryVersionKey(sourceGeometry);
    const bbox = sourceGeometry.boundingBox ?? new THREE.Box3().setFromBufferAttribute(
      sourceGeometry.getAttribute('position') as THREE.BufferAttribute,
    );
    const bboxSize = bbox.getSize(new THREE.Vector3());
    const maxExtent = Math.max(bboxSize.x, bboxSize.y, bboxSize.z);
    const previewQuat = quaternionFromGlobalEuler(activeModel.transform.rotation);
    const options: HollowOptions = {
      ...buildHollowingOptions(activeModel.transform.scale, maxExtent, {
        preview: true,
        previewShellThicknessMm,
      }, previewState),
      drainHoles: [],
      previewCavityOnly: true,
      previewVoxelSpheres: true,
      rotationQuat: [previewQuat.x, previewQuat.y, previewQuat.z, previewQuat.w],
    };
    const optionsKey = JSON.stringify(options);
    // A source read from the scene file changes what the request resolves to.
    const previewKey = `${activeModel.id}::${sourceGeometryKey}::${optionsKey}::${hollowSourceLoadVersion}`;

    return {
      sourceGeometry,
      sourceGeometryKey,
      options,
      previewKey,
    };
  }, [buildHollowingOptions, hollowSourceLoadVersion, hollowingState, resolveHollowPreviewSourceGeometry]);

  const cacheHollowPreviewResult = React.useCallback((
    activeModelId: string,
    report: HollowReport,
    mesh: IndexedMeshArrays,
    infill: IndexedMeshArrays | undefined,
    removedVoxelCenters: Float32Array | undefined,
    removedVoxelIndices: Uint32Array | undefined,
    blockedVoxelCenters: Float32Array | undefined,
    blockedVoxelIndices: Uint32Array | undefined,
    requestedBlockedVoxelIndices: number[],
    previewKey: string,
  ) => {
    const cachedMesh = { positions: mesh.positions.slice(), index: mesh.index.slice() };
    const cachedRemovedVoxelCenters = removedVoxelCenters
      ? new Float32Array(removedVoxelCenters)
      : undefined;
    const cachedRemovedVoxelIndices = removedVoxelIndices
      ? new Uint32Array(removedVoxelIndices)
      : undefined;
    const cachedBlockedVoxelCenters = blockedVoxelCenters
      ? new Float32Array(blockedVoxelCenters)
      : undefined;
    const cachedBlockedVoxelIndices = blockedVoxelIndices
      ? new Uint32Array(blockedVoxelIndices)
      : undefined;

    hollowPreviewResultCacheRef.current.set(previewKey, {
      modelId: activeModelId,
      report,
      mesh: cachedMesh,
      infill,
      removedVoxelCenters: cachedRemovedVoxelCenters,
      removedVoxelIndices: cachedRemovedVoxelIndices,
      blockedVoxelCenters: cachedBlockedVoxelCenters,
      blockedVoxelIndices: cachedBlockedVoxelIndices,
      requestedBlockedVoxelIndices: [...requestedBlockedVoxelIndices],
      previewGeometry: null,
      infillGeometry: null,
    });

    if (hollowPreviewResultCacheRef.current.size > 6) {
      const oldest = hollowPreviewResultCacheRef.current.keys().next().value;
      if (oldest != null) {
        const evicted = hollowPreviewResultCacheRef.current.get(oldest);
        if (evicted) {
          disposeHollowPreviewCacheEntry(evicted);
        }
        hollowPreviewResultCacheRef.current.delete(oldest);
      }
    }

    return cachedMesh;
  }, []);

  const materializeHollowPreviewCacheEntry = React.useCallback((previewKey: string) => {
    const cached = hollowPreviewResultCacheRef.current.get(previewKey);
    if (!cached) return null;

    if (!cached.previewGeometry) {
      cached.previewGeometry = createGeometryFromPreviewMesh(cached.mesh);
    }

    if (cached.infill && !cached.infillGeometry) {
      cached.infillGeometry = createGeometryFromPreviewMesh(cached.infill);
    }

    return cached;
  }, []);

  const primeHollowPreviewCache = React.useCallback(async (
    activeModel: (typeof sceneModels)[number],
    overrideState?: HollowingPanelState,
  ) => {
    const previewRequest = buildHollowPreviewRequest(activeModel, overrideState);
    if (!previewRequest) return;
    const { sourceGeometry, sourceGeometryKey, options, previewKey } = previewRequest;

    if (hollowPreviewResultCacheRef.current.has(previewKey) || hollowPreviewWarmupKeyRef.current === previewKey) {
      return;
    }

    hollowPreviewWarmupKeyRef.current = previewKey;
    return withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const sessionId = await openHollowSession(
          sourceGeometry,
          `${activeModel.id}::${sourceGeometryKey}`,
        );
        if (!sessionId) {
          return;
        }

        const result = await previewHollowSession(sessionId, options);
        if (!result) {
          return;
        }

        cacheHollowPreviewResult(
          activeModel.id,
          result.report,
          result.mesh,
          result.infill,
          result.removedVoxelCenters,
          result.removedVoxelIndices,
          result.blockedVoxelCenters,
          result.blockedVoxelIndices,
          options.blockedVoxelIndices ?? [],
          previewKey,
        );

        const scheduleMaterialize = typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function'
          ? (cb: () => void) => window.requestIdleCallback(() => cb())
          : (cb: () => void) => window.setTimeout(cb, 0);
        scheduleMaterialize(() => {
          try {
            materializeHollowPreviewCacheEntry(previewKey);
          } catch (error) {
            console.warn('[Hollowing] Failed to materialize cached preview geometry:', error);
          }
        });
      });
      if (outcome.ok) return outcome.value;
      const error = outcome.error;
      console.warn('[Hollowing] Warm preview prime failed:', error);
    }, () => {
      if (hollowPreviewWarmupKeyRef.current === previewKey) {
        hollowPreviewWarmupKeyRef.current = null;
      }
    });
  }, [buildHollowPreviewRequest, cacheHollowPreviewResult, materializeHollowPreviewCacheEntry]);

  const runHollowPreview = React.useCallback(async ({
    activeModel,
    sourceGeometry,
    sourceGeometryKey,
    options,
    previewKey,
    notifyUnavailable,
  }: {
    activeModel: (typeof sceneModels)[number];
    sourceGeometry: THREE.BufferGeometry;
    sourceGeometryKey: string;
    options: HollowOptions;
    previewKey: string;
    notifyUnavailable: boolean;
  }) => {
    const requestSeq = ++hollowPreviewRequestSeqRef.current;
    setIsPreviewingHollowing(true);

    return withCleanupAsync(async () => {
      const outcome = await attemptAsync(async () => {
        const cached = hollowPreviewResultCacheRef.current.get(previewKey);
        if (cached) {
          hollowPreviewResultCacheRef.current.delete(previewKey);
          hollowPreviewResultCacheRef.current.set(previewKey, cached);
          const materialized = materializeHollowPreviewCacheEntry(previewKey) ?? cached;
          const previewGeometry = materialized.previewGeometry ?? createGeometryFromPreviewMesh(materialized.mesh);
          const infillGeometry = materialized.infillGeometry
            ?? (materialized.infill ? createGeometryFromPreviewMesh(materialized.infill) : null);
          if (hollowPreviewRequestSeqRef.current !== requestSeq) {
            disposeHollowPreviewGeometryIfUncached(previewGeometry, hollowPreviewResultCacheRef.current.values());
            disposeHollowPreviewGeometryIfUncached(infillGeometry, hollowPreviewResultCacheRef.current.values());
            return;
          }

          setHollowPreview((previous) => {
            if (previous) {
              disposeHollowPreviewGeometryIfUncached(previous.geometry, hollowPreviewResultCacheRef.current.values());
              disposeHollowPreviewGeometryIfUncached(previous.infillGeometry ?? null, hollowPreviewResultCacheRef.current.values());
            }
            return {
              modelId: cached.modelId,
              geometry: previewGeometry,
              infillGeometry,
              removedVoxelCenters: cached.removedVoxelCenters ?? new Float32Array(0),
              removedVoxelIndices: cached.removedVoxelIndices ?? new Uint32Array(0),
              blockedVoxelCenters: cached.blockedVoxelCenters,
              blockedVoxelIndices: cached.blockedVoxelIndices,
              requestedBlockedVoxelIndices: cached.requestedBlockedVoxelIndices,
              report: cached.report,
              previewKey,
              previewVoxelSpheres: true,
            };
          });
          return;
        }

        const sessionId = await openHollowSession(
          sourceGeometry,
          `${activeModel.id}::${sourceGeometryKey}`,
        );
        if (!sessionId) {
          if (notifyUnavailable) {
            depsRef.current.showOperationError(hollowingPreviewDesktopOnlyMessage(_));
          }
          return;
        }

        const result = await previewHollowSession(sessionId, options);
        if (!result) {
          if (notifyUnavailable) {
            depsRef.current.showOperationError(hollowingPreviewDesktopOnlyMessage(_));
          }
          return;
        }

        const cachedMesh = cacheHollowPreviewResult(
          activeModel.id,
          result.report,
          result.mesh,
          result.infill,
          result.removedVoxelCenters,
          result.removedVoxelIndices,
          result.blockedVoxelCenters,
          result.blockedVoxelIndices,
          options.blockedVoxelIndices ?? [],
          previewKey,
        );
        const materialized = materializeHollowPreviewCacheEntry(previewKey);

        const previewGeometry = materialized?.previewGeometry
          ?? createGeometryFromPreviewMesh(cachedMesh);
        const infillGeometry = materialized?.infillGeometry
          ?? (result.infill
            ? createGeometryFromPreviewMesh(result.infill)
            : null);

        if (hollowPreviewRequestSeqRef.current !== requestSeq) {
          disposeHollowPreviewGeometryIfUncached(previewGeometry, hollowPreviewResultCacheRef.current.values());
          disposeHollowPreviewGeometryIfUncached(infillGeometry, hollowPreviewResultCacheRef.current.values());
          return;
        }

        setHollowPreview((previous) => {
          if (previous) {
            disposeHollowPreviewGeometryIfUncached(previous.geometry, hollowPreviewResultCacheRef.current.values());
            disposeHollowPreviewGeometryIfUncached(previous.infillGeometry ?? null, hollowPreviewResultCacheRef.current.values());
          }
          return {
            modelId: activeModel.id,
            geometry: previewGeometry,
            infillGeometry,
            removedVoxelCenters: result.removedVoxelCenters ?? new Float32Array(0),
            removedVoxelIndices: result.removedVoxelIndices ?? new Uint32Array(0),
            blockedVoxelCenters: result.blockedVoxelCenters,
            blockedVoxelIndices: result.blockedVoxelIndices,
            requestedBlockedVoxelIndices: options.blockedVoxelIndices ?? [],
            report: result.report,
            previewKey,
            previewVoxelSpheres: true,
          };
        });
      });
      if (outcome.ok) return outcome.value;
      const error = outcome.error;
      const message = error instanceof Error ? error.message : String(error);
      if (notifyUnavailable) {
        depsRef.current.showOperationError(hollowingPreviewFailedMessage(message, _));
      } else {
        console.warn('[Hollowing] Debounced preview failed:', message);
      }
    }, () => {
      if (hollowPreviewRequestSeqRef.current === requestSeq) {
        setIsPreviewingHollowing(false);
        setIsApplyingBlockersHollowing(false);
      }
    });
  }, [_, cacheHollowPreviewResult, depsRef, materializeHollowPreviewCacheEntry]);

  React.useEffect(() => {
    return () => {
      if (hollowPreview) {
        disposeHollowPreviewGeometryIfUncached(
          hollowPreview.geometry,
          hollowPreviewResultCacheRef.current.values(),
        );
        disposeHollowPreviewGeometryIfUncached(
          hollowPreview.infillGeometry ?? null,
          hollowPreviewResultCacheRef.current.values(),
        );
      }
    };
  }, [hollowPreview]);

  React.useEffect(() => {
    return () => {
      clearPendingHollowPreviewDebounce();
    };
  }, [clearPendingHollowPreviewDebounce]);

  React.useEffect(() => {
    const unsubscribe = subscribeHistoryOperations(({ action }) => {
      if (action.type !== SCENE_MODELS_SNAPSHOT_APPLY) return;
      const payload = action.payload;
      if (!payload || typeof payload !== 'object' || !('modelId' in payload)) return;
      if (typeof payload.modelId === 'string') releaseHollowingCachesForModel(payload.modelId);
    });
    return () => { unsubscribe(); };
  }, [releaseHollowingCachesForModel]);

  React.useEffect(() => {
    const liveIds = new Set(sceneModels.map((model) => model.id));
    for (const [modelId, entry] of hollowingSourceByModelIdRef.current.entries()) {
      if (liveIds.has(modelId)) continue;
      entry.geometry.dispose();
      hollowingSourceByModelIdRef.current.delete(modelId);
    }

    let removedCavityGeometry = false;
    for (const [modelId, entry] of cavityGeometryByModelIdRef.current.entries()) {
      if (liveIds.has(modelId)) continue;
      entry.geometry.dispose();
      cavityGeometryByModelIdRef.current.delete(modelId);
      removedCavityGeometry = true;
    }
    if (removedCavityGeometry) markCavityGeometryChanged();

    // The interior-view toggle is offered only while the active model has a
    // cavity. When that cavity goes, or another model becomes active, exit
    // interior view so the user doesn't get stuck with no way to toggle it off.
    if (
      interiorView &&
      (sceneActiveModelId == null || !cavityGeometryByModelIdRef.current.has(sceneActiveModelId))
    ) {
      depsRef.current.setInteriorView(false);
    }

    for (const [cacheKey, entry] of hollowPreviewResultCacheRef.current.entries()) {
      if (liveIds.has(entry.modelId)) continue;
      disposeHollowPreviewCacheEntry(entry);
      hollowPreviewResultCacheRef.current.delete(cacheKey);
    }
    for (const modelId of bakedHollowingBeforeDraftRef.current.keys()) {
      if (!liveIds.has(modelId)) bakedHollowingBeforeDraftRef.current.delete(modelId);
    }
  }, [sceneModels, sceneActiveModelId, interiorView, markCavityGeometryChanged, depsRef]);

  // Restore cavity geometry from persisted data for models with baked hollowing.
  React.useEffect(() => {
    const installCavity = (model: (typeof sceneModels)[number], cavityGeometry: THREE.BufferGeometry) => {
      // The persisted cavity is centered; the model geometry it is drawn with may
      // not be (a model hollowed in this session keeps its raw frame).
      const modelGeometry = model.geometry.geometry;
      if (!modelGeometry.boundingBox) modelGeometry.computeBoundingBox();
      const modelCenter = modelGeometry.boundingBox?.getCenter(new THREE.Vector3()) ?? new THREE.Vector3();
      const cavityPosition = cavityGeometry.getAttribute('position') as THREE.BufferAttribute;
      cavityGeometry.setAttribute(
        'position',
        new THREE.BufferAttribute(uncenterCavityPositions(cavityPosition.array as Float32Array, modelCenter), 3),
      );
      cavityGeometry.computeBoundingBox();
      cavityGeometry.computeBoundingSphere();
      // Same reason as the apply path: interior placement builds an SDFCache
      // from the cavity mesh, so a restored cavity needs its boundsTree too.
      accelerateGeometry(cavityGeometry);
      cavityGeometryByModelIdRef.current.set(model.id, { geometry: cavityGeometry });
      markCavityGeometryChanged();
    };

    for (const model of sceneModels) {
      const hollowing = getModelMeshModifiers(model.id)?.hollowing;
      const range = hollowing?.cavityPositionsRange;
      if (!hollowing?.enabled || !(hollowing.cavityPositionsBase64 || range) || !hollowing.cavityPositionCount) {
        continue;
      }
      if (cavityGeometryByModelIdRef.current.has(model.id)) {
        continue; // already restored
      }

      if (!hollowing.cavityPositionsBase64) {
        // The cavity is still in the opened scene file: read it natively.
        if (cavityLoadsInFlightRef.current.has(model.id)) continue;
        cavityLoadsInFlightRef.current.add(model.id);
        void restoreGeometryFromSnapshot({ sourcePositionsRange: range, sourcePositionCount: hollowing.cavityPositionCount })
          .then((cavityGeometry) => {
            if (!cavityGeometry) return;
            if (
              getModelMeshModifiers(model.id)?.hollowing?.cavityPositionsRange !== range
              || cavityGeometryByModelIdRef.current.has(model.id)
            ) {
              cavityGeometry.dispose();
              return;
            }
            installCavity(model, cavityGeometry);
          })
          .catch((error: unknown) => console.warn('[hollowing] could not load the cavity', model.id, error))
          .finally(() => cavityLoadsInFlightRef.current.delete(model.id));
        continue;
      }

      const cavityGeometry = geometryFromSnapshot({
        sourcePositionsBase64: hollowing.cavityPositionsBase64,
        sourcePositionCount: hollowing.cavityPositionCount,
      });
      if (!cavityGeometry) continue;
      installCavity(model, cavityGeometry);
    }
  }, [sceneModels, sceneActiveModelId, markCavityGeometryChanged, getModelMeshModifiers]);

  // Rust echoes back which committed blockers it actually accepted (stale
  // indices that fell off the grid or landed on non-solid voxels are
  // dropped, preserving order). If the echo differs from the committed set,
  // adopt it so the persisted modifier stays in lockstep with the preview.
  React.useEffect(() => {
    const preview = hollowPreview;
    const echoed = preview?.blockedVoxelIndices;
    const requested = preview?.requestedBlockedVoxelIndices;
    if (!preview || !echoed || !requested) return;
    // Only resync when this preview was computed FROM the current committed
    // set — otherwise a newer request is already in flight and comparing
    // against it would clobber fresh state.
    if (requested.length !== blockedHollowVoxelIndices.length
      || requested.some((value, i) => value !== blockedHollowVoxelIndices[i])) {
      return;
    }
    // The accepted list is an order-preserving subsequence of the request:
    // equal length means identical content.
    if (echoed.length === blockedHollowVoxelIndices.length) return;
    commitBlockedHollowVoxelIndices(Array.from(echoed));
  }, [blockedHollowVoxelIndices, commitBlockedHollowVoxelIndices, hollowPreview]);

  // Committed blockers index the rotation-aligned voxel grid. If the model is
  // rotated after they were painted, the same linear indices land on entirely
  // different voxels (or off the grid), so Rust would either silently ignore
  // them or pin the wrong voxels (hollowing.rs keep-application). Clear them
  // instead, mirroring the resolution-change invalidation in
  // handleHollowingStateChange and the legacy-format clear above.
  // NOTE: models in React state carry meshModifiers: undefined by design —
  // modifiers must be read through the externalized store (getModelMeshModifiers),
  // matching the cavity-restore effect above.
  React.useEffect(() => {
    for (const model of sceneModels) {
      const modifiers = getModelMeshModifiers(model.id);
      const hollowing = modifiers?.hollowing;
      if (!hollowing?.enabled || hollowing.bakedIntoGeometry) continue;
      if (!hollowing.blockedVoxelIndices?.length) continue;
      const currentQuat = getRotationQuatTuple(model.transform.rotation);
      const validity = resolveBlockedVoxelValidity(hollowing, currentQuat);
      if (validity === 'valid') continue;

      if (validity === 'stamp-legacy') {
        // Blockers persisted before the rotation stamp existed: adopt the
        // current rotation instead of destroying the user's selection on
        // first launch after this change.
        setModelMeshModifiers(model.id, {
          ...(modifiers ?? {}),
          hollowing: { ...hollowing, blockedVoxelRotationQuat: currentQuat },
        });
        continue;
      }

      console.warn(
        '[Hollowing] Cleared blocked voxels: model rotation changed since they were painted.',
      );
      setModelMeshModifiers(model.id, {
        ...(modifiers ?? {}),
        hollowing: {
          ...hollowing,
          blockedVoxelIndices: [],
          blockedVoxelRotationQuat: undefined,
        },
      });
      if (model.id === sceneActiveModelId) {
        setBlockedHollowVoxelIndices([]);
        setEditingBlockedHollowVoxelIndices([]);
      }
    }
  }, [sceneModels, getModelMeshModifiers, setModelMeshModifiers, sceneActiveModelId, setBlockedHollowVoxelIndices, setEditingBlockedHollowVoxelIndices]);

  React.useEffect(() => {
    return () => {
      for (const entry of hollowingSourceByModelIdRef.current.values()) {
        entry.geometry.dispose();
      }
      hollowingSourceByModelIdRef.current.clear();
      for (const entry of cavityGeometryByModelIdRef.current.values()) {
        entry.geometry.dispose();
      }
      cavityGeometryByModelIdRef.current.clear();
      for (const entry of hollowPreviewResultCacheRef.current.values()) {
        disposeHollowPreviewCacheEntry(entry);
      }
      hollowPreviewResultCacheRef.current.clear();
      bakedHollowingBeforeDraftRef.current.clear();
    };
  }, []);

  React.useEffect(() => {
    if (!hollowPreview) return;
    if ((sceneMode !== 'prepare' && sceneMode !== 'support') || transformMode !== 'hollowing') {
      clearHollowPreview();
      return;
    }
    const stillExists = sceneModels.some((model) => model.id === hollowPreview.modelId);
    if (!stillExists) {
      clearHollowPreview();
    }
  }, [clearHollowPreview, hollowPreview, sceneMode, sceneModels, transformMode]);

  React.useEffect(() => {
    if ((sceneMode === 'prepare' || sceneMode === 'support') && transformMode === 'hollowing') {
      return;
    }
    setHollowingEditMode(false);
    setEditingBlockedHollowVoxelIndices(blockedHollowVoxelIndices);
  }, [blockedHollowVoxelIndices, sceneMode, transformMode]);

  const resolveBlockedHollowVoxelMarqueeSelection = React.useCallback(async (
    polygon: Array<{ x: number; y: number }>,
    helpers: {
      projectWorldPoint: (point: THREE.Vector3) => { x: number; y: number; z: number } | null;
      getCameraProjection?: () => { viewProj: number[]; rectWidth: number; rectHeight: number } | null;
    },
  ): Promise<string[]> => {
    const preview = hollowPreview;
    const activeModel = sceneActiveModel;
    if (!preview || !activeModel || polygon.length < 3) return [] as string[];

    const pointInPolygon = (x: number, y: number) => {
      let inside = false;
      for (let i = 0; i < polygon.length; i += 1) {
        // Each edge runs from the previous vertex; the first closes the ring.
        // (A comma in the loop update trips a React Compiler invariant.)
        const j = i === 0 ? polygon.length - 1 : i - 1;
        const xi = polygon[i].x;
        const yi = polygon[i].y;
        const xj = polygon[j].x;
        const yj = polygon[j].y;
        const intersects = ((yi > y) !== (yj > y))
          && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-6) + xi);
        if (intersects) inside = !inside;
      }
      return inside;
    };

    const modelQuaternion = quaternionFromGlobalEuler(activeModel.transform.rotation);
    const selected: string[] = [];

    // Removed/cavity voxels are resolved in Rust against the full grid, so the
    // whole through-depth column under the lasso is selected — not just the
    // boundary-filtered / cap-limited shell that `preview.removedVoxelCenters`
    // now holds after the 90a15d3d rendering filter. Rust reproduces this
    // exact projection (unrotated center -> model transform -> viewProj ->
    // container pixels -> point-in-polygon); see meshHollowing.ts / hollowing.rs.
    const cameraProjection = helpers.getCameraProjection?.();
    const previewRequest = cameraProjection ? buildHollowPreviewRequest(activeModel) : null;
    if (cameraProjection && previewRequest) {
      const { sourceGeometry, sourceGeometryKey, options } = previewRequest;
      // A failed backend selection falls through with the blocked set only,
      // rather than throwing out of the lasso release handler.
      await attemptAsync(async () => {
        const sessionId = await openHollowSession(
          sourceGeometry,
          `${activeModel.id}::${sourceGeometryKey}`,
        );
        const removedIndices = sessionId ? await selectRemovedVoxelsInPolygon(sessionId, {
          polygon: polygon.map((point) => [point.x, point.y] as [number, number]),
          viewProj: cameraProjection.viewProj,
          rectWidth: cameraProjection.rectWidth,
          rectHeight: cameraProjection.rectHeight,
          geometryCenter: [
            activeModel.geometry.center.x,
            activeModel.geometry.center.y,
            activeModel.geometry.center.z,
          ],
          scale: [
            activeModel.transform.scale.x,
            activeModel.transform.scale.y,
            activeModel.transform.scale.z,
          ],
          rotationQuat: [
            modelQuaternion.x,
            modelQuaternion.y,
            modelQuaternion.z,
            modelQuaternion.w,
          ],
          position: [
            activeModel.transform.position.x,
            activeModel.transform.position.y,
            activeModel.transform.position.z,
          ],
          options,
        }) : null;
        if (removedIndices) {
          for (let i = 0; i < removedIndices.length; i += 1) {
            selected.push(String(removedIndices[i]));
          }
        }
      });
    }

    // Already-blocked voxels stay client-side: that center set is
    // user-selection-bounded (never boundary-filtered), and Alt+lasso needs it
    // to un-block. This loop is unchanged from the pre-regression resolver.
    if (preview.blockedVoxelCenters) {
      const blockedCount = Math.floor(preview.blockedVoxelCenters.length / 3);
      for (let blockedIndex = 0; blockedIndex < blockedCount; blockedIndex += 1) {
        const offset = blockedIndex * 3;
        const localPoint = new THREE.Vector3(
          preview.blockedVoxelCenters[offset] - activeModel.geometry.center.x,
          preview.blockedVoxelCenters[offset + 1] - activeModel.geometry.center.y,
          preview.blockedVoxelCenters[offset + 2] - activeModel.geometry.center.z,
        );
        localPoint.multiply(activeModel.transform.scale);
        localPoint.applyQuaternion(modelQuaternion);
        localPoint.add(activeModel.transform.position);
        const projected = helpers.projectWorldPoint(localPoint);
        if (!projected) continue;
        if (!pointInPolygon(projected.x, projected.y)) continue;
        selected.push(String(preview.blockedVoxelIndices
          ? preview.blockedVoxelIndices[blockedIndex]
          : blockedHollowVoxelIndices[blockedIndex]));
      }
    }

    return selected;
  }, [hollowPreview, sceneActiveModel, blockedHollowVoxelIndices, buildHollowPreviewRequest]);

  const handleBlockedHollowVoxelMarqueeSelection = React.useCallback((ids: string[], altKey?: boolean) => {
    if (ids.length === 0) return;
    const next = new Set(editingBlockedHollowVoxelIndicesRef.current);
    if (altKey) {
      // Alt + lasso: un-block (remove from the blocked set).
      for (const id of ids) {
        const voxelIndex = Number(id);
        if (!Number.isFinite(voxelIndex)) continue;
        next.delete(voxelIndex);
      }
    } else {
      // Plain lasso: block (add to the blocked set).
      for (const id of ids) {
        const voxelIndex = Number(id);
        if (!Number.isFinite(voxelIndex)) continue;
        next.add(voxelIndex);
      }
    }
    applyEditingBlockedHollowVoxelIndices(next);
  }, [applyEditingBlockedHollowVoxelIndices]);

  const handleStartHollowVoxelEditing = React.useCallback(() => {
    editingBlockedHollowVoxelIndicesRef.current = blockedHollowVoxelIndices;
    setEditingBlockedHollowVoxelIndices(blockedHollowVoxelIndices);
    setHollowingEditMode(true);
  }, [blockedHollowVoxelIndices]);

  const handleClearHollowVoxelEditing = React.useCallback(() => {
    applyEditingBlockedHollowVoxelIndices([]);
  }, [applyEditingBlockedHollowVoxelIndices]);

  const handleDoneHollowVoxelEditing = React.useCallback(() => {
    const nextIndices = [...editingBlockedHollowVoxelIndices].sort((a, b) => a - b);
    const prevIndices = [...blockedHollowVoxelIndices].sort((a, b) => a - b);
    const hasChanges = nextIndices.length !== prevIndices.length
      || nextIndices.some((v, i) => v !== prevIndices[i]);

    if (!hasChanges) {
      setHollowingEditMode(false);
      return;
    }

    commitBlockedHollowVoxelIndices(nextIndices);
    clearHollowPreview();
    setHollowingEditMode(false);
    setIsApplyingBlockersHollowing(true);
  }, [blockedHollowVoxelIndices, clearHollowPreview, commitBlockedHollowVoxelIndices, editingBlockedHollowVoxelIndices]);

  React.useEffect(() => {
    if ((sceneMode !== 'prepare' && sceneMode !== 'support') || transformMode === 'hollowing') {
      return;
    }

    const activeModel = sceneActiveModel;
    if (!activeModel) {
      return;
    }

    const persistedHollowing = activeModel.meshModifiers?.hollowing;
    // Nothing reads this preview until the hollowing panel asks, and a model
    // with no hollowing has nothing to show there but the defaults — which the
    // panel computes itself on open. Warming it anyway paid a ~900 ms
    // stage-capture-readback for every model the selection passed through,
    // including the one the file opens on.
    if (!persistedHollowing?.enabled && !persistedHollowing?.bakedIntoGeometry) {
      return;
    }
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

    const previewRequest = buildHollowPreviewRequest(activeModel, warmupState);
    if (!previewRequest
      || hollowPreviewResultCacheRef.current.has(previewRequest.previewKey)
      || hollowPreviewWarmupKeyRef.current === previewRequest.previewKey) {
      return;
    }

    // The warm-up exists so opening the hollowing panel is instant, and it is
    // speculative: nothing reads this cache until the panel asks. Running it on
    // the selection that a model drag produces put a ~300 ms task on that drag's
    // commit frame (the trace: the mesh upload, the preview capture, and
    // every read-back). Wait for the interaction to finish — a fixed quiet
    // period, then idle — and cancel if the selection moves again.
    let idleHandle: number | null = null;
    const timer = window.setTimeout(() => {
      const scheduleIdle = typeof window.requestIdleCallback === 'function'
        ? (cb: () => void) => window.requestIdleCallback(cb, { timeout: 1500 })
        : (cb: () => void) => window.setTimeout(cb, 200);
      idleHandle = scheduleIdle(() => {
        void primeHollowPreviewCache(activeModel, warmupState);
      });
    }, 1200);

    return () => {
      window.clearTimeout(timer);
      if (idleHandle != null) {
        if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleHandle);
        else window.clearTimeout(idleHandle);
      }
    };
  }, [
    buildHollowPreviewRequest,
    defaultHollowingState,
    primeHollowPreviewCache,
    sceneActiveModel,
    sceneMode,
    transformMode,
  ]);

  return {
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
    resolveHollowPreviewSourceGeometry,
    buildHollowingOptions,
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
  };
}
