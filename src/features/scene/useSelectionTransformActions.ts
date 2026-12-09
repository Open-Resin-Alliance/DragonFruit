import React, { useCallback, useMemo, useRef, useState } from 'react';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import * as THREE from 'three';

import { resolveModelActionTargetIds } from '@/features/scene/modelActionTargets';
import { plateCenterFor } from '@/features/scene/plates/plateLayout';
import {
  selectionEditLabel,
  type SelectionEditKind,
} from '@/features/scene/sceneHistoryLabels';
import {
  alignModelToLift,
  buildLiftDropUpdates,
  buildLiftModeUpdates,
  isModelAutoLifted,
  PLATE_CLEARANCE_MM,
} from '@/features/scene/selectionLiftDrop';
import {
  buildCenterSelectionUpdates,
  buildSelectionPositionUpdates,
  getSelectionPositionOrigin,
} from '@/features/scene/selectionPosition';
import {
  hasDestructiveRotationChange,
  rotateSelectionFromActive,
  runSelectionReset,
  scaleSelectionFromActive,
  type SelectionRotationMode,
  type SelectionTransformEntry,
} from '@/features/scene/selectionTransform';
import type { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import type { useTransformManager } from '@/features/transform/useTransformManager';
import type { ModelTransform } from '@/hooks/useModelTransform';
import type { SupportState } from '@/supports/types';
import { eulerFromGlobalEuler } from '@/utils/rotation';

const RESET_ROTATION_LABEL = msg`Reset Rotation`;
const RESET_SCALE_LABEL = msg`Reset Scale`;

export type UseSelectionTransformActionsOptions = {
  scene: ReturnType<typeof useSceneCollectionManager>;
  transformMgr: ReturnType<typeof useTransformManager>;
  clearIslandScanData: () => void;
  captureTransformSupportSnapshot: () => { support: SupportState };
  invalidatePendingTransformHistory: (options?: { clearRotateCommit?: boolean }) => void;
  suppressTransformPersistenceCycles: (cycles?: number) => void;
  requestDestructiveTransformSupportDeletion: (
    operationLabel: string,
    modelIds?: readonly string[],
    onContinue?: () => void,
  ) => boolean;
  setSupportRenderRefreshNonce: React.Dispatch<React.SetStateAction<number>>;
};

export type UseSelectionTransformActionsResult = {
  selectionRotationMode: SelectionRotationMode;
  setSelectionRotationMode: React.Dispatch<React.SetStateAction<SelectionRotationMode>>;
  selectionPositionOrigin: THREE.Vector3;
  selectionLifted: boolean;
  getSelectionTargetIds: () => string[];
  holdSelectionBottoms: (
    entries: SelectionTransformEntry[],
    beforeEntries: SelectionTransformEntry[],
  ) => SelectionTransformEntry[];
  commitPendingSelectionPositionHistory: () => void;
  handlePositionSelectedModels: (x: number, y: number, z: number) => void;
  handleRotateSelectedModels: (x: number, y: number, z: number) => void;
  handleSelectionTransformCommit: () => void;
  handleScaleSelectedModels: (x: number, y: number, z: number) => void;
  handleResetSelectedModels: (reset: 'rotation' | 'scale') => void;
  handleCenterSelectedModels: () => void;
  handleLiftSelectedModels: () => void;
  handleDropSelectedModels: () => void;
  handleAutoLiftChange: (enabled: boolean) => void;
};

/**
 * Owns selection-level transform actions (position, rotate, scale, reset, center, lift/drop)
 * and their coalesced undo-history session for Prepare mode.
 */
export function useSelectionTransformActions({
  scene,
  transformMgr,
  clearIslandScanData,
  captureTransformSupportSnapshot,
  invalidatePendingTransformHistory,
  suppressTransformPersistenceCycles,
  requestDestructiveTransformSupportDeletion,
  setSupportRenderRefreshNonce,
}: UseSelectionTransformActionsOptions): UseSelectionTransformActionsResult {
  const { _ } = useLingui();
  const [selectionRotationMode, setSelectionRotationMode] = useState<SelectionRotationMode>('group');

  const pendingSelectionPositionHistoryRef = useRef<{
    targetIdsKey: string;
    targetCount: number;
    kind: SelectionEditKind;
    beforeTransforms: SelectionTransformEntry[];
    latestEntries?: SelectionTransformEntry[];
    supportBefore: SupportState;
  } | null>(null);

  const {
    activeModel,
    activeModelId,
    activePlateId,
    commitModelTransformsHistory,
    models,
    plateFrames,
    selectedModelIds,
    setModelsAutoLift,
    updateModelTransforms,
    view3dSettings,
  } = scene;
  const { liftDistance, transform, transformHook } = transformMgr;

  const getSelectionTargetIds = useCallback(() => resolveModelActionTargetIds({
    modelIds: models.map((model) => model.id),
    selectedModelIds,
    activeModelId,
  }), [activeModelId, models, selectedModelIds]);

  const getSelectionTransformEntries = useCallback((targetIds: readonly string[]): SelectionTransformEntry[] => {
    const targetIdSet = new Set(targetIds);
    return models
      .filter((model) => targetIdSet.has(model.id))
      .map((model) => ({ id: model.id, transform: model.transform }));
  }, [models]);

  /**
   * The selection as it stood when the open panel edit began. Each keystroke is applied from
   * here rather than on top of the previous one, so typing "0.5" through a transient "0" cannot
   * leave a scale of zero that no later factor can recover from.
   */
  const getPendingSelectionStartEntries = useCallback((targetIds: readonly string[]): SelectionTransformEntry[] => {
    const targetIdSet = new Set(targetIds);
    return (pendingSelectionPositionHistoryRef.current?.beforeTransforms ?? [])
      .filter((entry) => targetIdSet.has(entry.id));
  }, []);

  /**
   * Holds each model's own bottom through a rotation or scale. `beforeEntries` is the state the
   * edit started from, so a run of live edits cannot drift: a model lifted for supports keeps its
   * gap, one on the plate stays on the plate, and a project's stored height is left alone.
   */
  const holdSelectionBottoms = useCallback((
    entries: SelectionTransformEntry[],
    beforeEntries: SelectionTransformEntry[],
  ): SelectionTransformEntry[] => {
    const modelById = new Map(models.map((model) => [model.id, model]));
    const beforeById = new Map(beforeEntries.map((entry) => [entry.id, entry.transform]));
    return entries.map((entry) => {
      const model = modelById.get(entry.id);
      const before = beforeById.get(entry.id);
      return model && before
        ? { ...entry, transform: alignModelToLift({ ...model, transform: before }, entry.transform, liftDistance) }
        : entry;
    });
  }, [liftDistance, models]);

  const commitPendingSelectionPositionHistory = useCallback(() => {
    const pending = pendingSelectionPositionHistoryRef.current;
    if (!pending) return;

    pendingSelectionPositionHistoryRef.current = null;
    const afterSupportSnapshot = captureTransformSupportSnapshot();
    commitModelTransformsHistory(
      pending.beforeTransforms,
      selectionEditLabel(pending.kind, pending.targetCount),
      {
        includeSupportState: true,
        supportBefore: pending.supportBefore,
        supportAfter: afterSupportSnapshot.support,
      },
    );
  }, [captureTransformSupportSnapshot, commitModelTransformsHistory]);

  const applySelectionPositionUpdates = useCallback((
    updates: Array<{ id: string; transform: ModelTransform; autoLift?: boolean; liftRestoreMm?: number | null }>,
    options?: { pushHistory?: boolean },
  ) => {
    if (updates.length === 0) return;

    if (options?.pushHistory !== false) invalidatePendingTransformHistory();
    const result = updateModelTransforms(updates, options);
    if (!result.updated) {
      // Refused, a locked bed being the reason it can be: the hook keeps the values that were
      // asked for, so put it back on the model's own transform rather than leaving the panel
      // showing a move that did not happen.
      if (activeModel) {
        const { position, rotation, scale } = activeModel.transform;
        transformHook.setPosition(position.x, position.y, position.z);
        transformHook.setRotation(rotation.x, rotation.y, rotation.z);
        transformHook.setScale(scale.x, scale.y, scale.z);
      }
      return;
    }

    const activeUpdate = activeModelId
      ? updates.find((update) => update.id === activeModelId)
      : undefined;
    if (activeUpdate) {
      suppressTransformPersistenceCycles();
      const { position, rotation, scale } = activeUpdate.transform;
      transformHook.setPosition(position.x, position.y, position.z);
      transformHook.setRotation(rotation.x, rotation.y, rotation.z);
      transformHook.setScale(scale.x, scale.y, scale.z);
    }

    setSupportRenderRefreshNonce((value) => value + 1);
  }, [
    activeModel,
    activeModelId,
    invalidatePendingTransformHistory,
    setSupportRenderRefreshNonce,
    suppressTransformPersistenceCycles,
    transformHook,
    updateModelTransforms,
  ]);

  /**
   * Opens one undo step for a run of panel edits on the selection: every keystroke updates the
   * models without history, and the step closes on blur. A different selection or a different
   * kind of edit closes the open step first.
   */
  const ensurePendingSelectionHistory = useCallback((targetIds: readonly string[], kind: SelectionEditKind) => {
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
      beforeTransforms: models.map((model) => ({
        id: model.id,
        transform: {
          position: model.transform.position.clone(),
          rotation: model.transform.rotation.clone(),
          scale: model.transform.scale.clone(),
        },
      })),
      supportBefore: beforeSupportSnapshot.support,
    };
  }, [
    captureTransformSupportSnapshot,
    commitPendingSelectionPositionHistory,
    invalidatePendingTransformHistory,
    models,
  ]);

  const handlePositionSelectedModels = useCallback((x: number, y: number, z: number) => {
    const targetIds = getSelectionTargetIds();
    if (targetIds.length === 0) return;

    ensurePendingSelectionHistory(targetIds, 'move');
    // A typed Z is a manual placement: the model keeps that height instead of
    // tracking the lift distance.
    const currentOrigin = getSelectionPositionOrigin(models, targetIds);
    if (!currentOrigin || Math.abs(z - currentOrigin.z) > 1e-6) {
      setModelsAutoLift(targetIds, false);
    }
    applySelectionPositionUpdates(buildSelectionPositionUpdates(
      models,
      targetIds,
      new THREE.Vector3(x, y, z),
    ), { pushHistory: false });
  }, [applySelectionPositionUpdates, ensurePendingSelectionHistory, getSelectionTargetIds, models, setModelsAutoLift]);

  const handleRotateSelectedModels = useCallback((x: number, y: number, z: number) => {
    const targetIds = getSelectionTargetIds();
    if (!activeModel || !targetIds.includes(activeModel.id)) return;

    const current = activeModel.transform.rotation;
    const EPS = 1e-6;
    const hasDestructiveRotate = hasDestructiveRotationChange(current, { x, y, z });
    const hasAnyRotate = hasDestructiveRotate || Math.abs(z - current.z) > EPS;
    if (!hasAnyRotate) return;

    if (
      hasDestructiveRotate
      && !requestDestructiveTransformSupportDeletion('Rotate X/Y', targetIds, () => {
        commitPendingSelectionPositionHistory();
        const beforeEntries = getSelectionTransformEntries(targetIds);
        const rotatedEntries = rotateSelectionFromActive(
          beforeEntries,
          activeModel.id,
          eulerFromGlobalEuler({ x, y, z }),
          selectionRotationMode,
        );
        clearIslandScanData();
        applySelectionPositionUpdates(holdSelectionBottoms(rotatedEntries, beforeEntries));
      })
    ) {
      return;
    }

    ensurePendingSelectionHistory(targetIds, 'rotate');
    const updates = rotateSelectionFromActive(
      getPendingSelectionStartEntries(targetIds),
      activeModel.id,
      eulerFromGlobalEuler({ x, y, z }),
      selectionRotationMode,
    );
    if (pendingSelectionPositionHistoryRef.current) {
      pendingSelectionPositionHistoryRef.current.latestEntries = updates;
    }
    applySelectionPositionUpdates(updates, { pushHistory: false });
  }, [
    activeModel,
    applySelectionPositionUpdates,
    clearIslandScanData,
    commitPendingSelectionPositionHistory,
    ensurePendingSelectionHistory,
    getPendingSelectionStartEntries,
    getSelectionTargetIds,
    getSelectionTransformEntries,
    holdSelectionBottoms,
    requestDestructiveTransformSupportDeletion,
    selectionRotationMode,
  ]);

  /** Closes the panel's open undo step, seating the models first only after a rotation. */
  const handleSelectionTransformCommit = useCallback(() => {
    const pending = pendingSelectionPositionHistoryRef.current;
    if (pending?.kind !== 'rotate') {
      commitPendingSelectionPositionHistory();
      return;
    }
    clearIslandScanData();
    const targetIds = getSelectionTargetIds();
    const currentEntries = pending.latestEntries ?? getSelectionTransformEntries(targetIds);
    applySelectionPositionUpdates(
      holdSelectionBottoms(
        currentEntries,
        getPendingSelectionStartEntries(targetIds),
      ),
      { pushHistory: false },
    );
    commitPendingSelectionPositionHistory();
  }, [
    applySelectionPositionUpdates,
    clearIslandScanData,
    commitPendingSelectionPositionHistory,
    getPendingSelectionStartEntries,
    getSelectionTargetIds,
    getSelectionTransformEntries,
    holdSelectionBottoms,
  ]);

  const handleScaleSelectedModels = useCallback((x: number, y: number, z: number) => {
    const targetIds = getSelectionTargetIds();
    if (!activeModel || !targetIds.includes(activeModel.id)) return;

    const current = activeModel.transform.scale;
    const EPS = 1e-6;
    const hasScaleChange = Math.abs(x - current.x) > EPS
      || Math.abs(y - current.y) > EPS
      || Math.abs(z - current.z) > EPS;
    if (!hasScaleChange || x <= 0 || y <= 0 || z <= 0) return;
    if (
      !requestDestructiveTransformSupportDeletion('Scale XYZ', targetIds, () => {
        commitPendingSelectionPositionHistory();
        const beforeEntries = getSelectionTransformEntries(targetIds);
        const scaledEntries = scaleSelectionFromActive(
          beforeEntries,
          activeModel.id,
          new THREE.Vector3(x, y, z),
        );
        applySelectionPositionUpdates(holdSelectionBottoms(scaledEntries, beforeEntries));
      })
    ) {
      return;
    }

    ensurePendingSelectionHistory(targetIds, 'scale');
    const beforeEntries = getPendingSelectionStartEntries(targetIds);
    applySelectionPositionUpdates(holdSelectionBottoms(scaleSelectionFromActive(
      beforeEntries,
      activeModel.id,
      new THREE.Vector3(x, y, z),
    ), beforeEntries), { pushHistory: false });
  }, [
    activeModel,
    applySelectionPositionUpdates,
    commitPendingSelectionPositionHistory,
    ensurePendingSelectionHistory,
    getPendingSelectionStartEntries,
    getSelectionTargetIds,
    getSelectionTransformEntries,
    holdSelectionBottoms,
    requestDestructiveTransformSupportDeletion,
  ]);

  const handleResetSelectedModels = useCallback((reset: 'rotation' | 'scale') => {
    const targetIds = getSelectionTargetIds();
    const operationLabel = _(reset === 'rotation' ? RESET_ROTATION_LABEL : RESET_SCALE_LABEL);
    runSelectionReset({
      reset,
      targetIds,
      operationLabel,
      getEntries: getSelectionTransformEntries,
      holdBottoms: holdSelectionBottoms,
      applyUpdates: applySelectionPositionUpdates,
      commitPendingHistory: commitPendingSelectionPositionHistory,
      clearIslandScanData,
      requestDestructiveSupportDeletion: requestDestructiveTransformSupportDeletion,
    });
  }, [
    _,
    applySelectionPositionUpdates,
    clearIslandScanData,
    commitPendingSelectionPositionHistory,
    getSelectionTargetIds,
    getSelectionTransformEntries,
    holdSelectionBottoms,
    requestDestructiveTransformSupportDeletion,
  ]);

  const selectionPositionOrigin = useMemo(
    () => getSelectionPositionOrigin(models, getSelectionTargetIds()) ?? transform.position,
    [getSelectionTargetIds, models, transform.position],
  );

  const handleCenterSelectedModels = useCallback(() => {
    const targetIds = getSelectionTargetIds();
    // The middle of the plate being worked on: on plate 3, centring the selection
    // used to send it to the middle of plate 1.
    const { x, y } = plateCenterFor({
      frames: plateFrames,
      plateId: activePlateId,
      footprint: {
        widthMm: view3dSettings.widthMm,
        depthMm: view3dSettings.depthMm,
        originMode: view3dSettings.originMode,
      },
    });
    const targetCenter = new THREE.Vector2(x, y);
    applySelectionPositionUpdates(buildCenterSelectionUpdates(models, targetIds, targetCenter));
  }, [
    activePlateId,
    applySelectionPositionUpdates,
    getSelectionTargetIds,
    models,
    plateFrames,
    view3dSettings.depthMm,
    view3dSettings.originMode,
    view3dSettings.widthMm,
  ]);

  const placeSelectedModelsAtWorldZ = useCallback((
    targetLowestWorldZ: number,
    autoLift: boolean,
    liftRestoreMm?: number | null,
  ) => {
    const targetIds = getSelectionTargetIds();
    const updates = buildLiftDropUpdates(models, targetIds, targetLowestWorldZ)
      .map((update) => ({
        ...update,
        autoLift,
        ...(liftRestoreMm !== undefined ? { liftRestoreMm } : {}),
      }));
    if (updates.length === 0) return;

    invalidatePendingTransformHistory();
    const result = updateModelTransforms(updates);
    if (!result.updated) return;

    const activeUpdate = activeModelId
      ? updates.find((update) => update.id === activeModelId)
      : undefined;
    if (activeUpdate) {
      suppressTransformPersistenceCycles();
      const { position, rotation, scale } = activeUpdate.transform;
      transformHook.setPosition(position.x, position.y, position.z);
      transformHook.setRotation(rotation.x, rotation.y, rotation.z);
      transformHook.setScale(scale.x, scale.y, scale.z);
    }

    setSupportRenderRefreshNonce((value) => value + 1);
  }, [
    activeModelId,
    getSelectionTargetIds,
    invalidatePendingTransformHistory,
    models,
    setSupportRenderRefreshNonce,
    suppressTransformPersistenceCycles,
    transformHook,
    updateModelTransforms,
  ]);

  const handleLiftSelectedModels = useCallback(() => {
    // Remember where each model was, so turning auto-lift off returns it there.
    applySelectionPositionUpdates(buildLiftModeUpdates(
      models,
      getSelectionTargetIds(),
      true,
      liftDistance,
    ));
  }, [applySelectionPositionUpdates, getSelectionTargetIds, liftDistance, models]);

  const handleDropSelectedModels = useCallback(() => {
    placeSelectedModelsAtWorldZ(PLATE_CLEARANCE_MM, false, null);
  }, [placeSelectedModelsAtWorldZ]);

  /** Whether every model in the selection follows the lift distance. */
  const selectionLifted = useMemo(() => {
    const targetIds = getSelectionTargetIds();
    if (targetIds.length === 0) return false;
    const modelById = new Map(models.map((model) => [model.id, model]));
    return targetIds.every((id) => {
      const model = modelById.get(id);
      return model ? isModelAutoLifted(model) : false;
    });
  }, [getSelectionTargetIds, models]);

  const handleAutoLiftChange = useCallback((enabled: boolean) => {
    applySelectionPositionUpdates(buildLiftModeUpdates(
      models,
      getSelectionTargetIds(),
      enabled,
      liftDistance,
    ));
  }, [applySelectionPositionUpdates, getSelectionTargetIds, liftDistance, models]);

  return {
    selectionRotationMode,
    setSelectionRotationMode,
    selectionPositionOrigin,
    selectionLifted,
    getSelectionTargetIds,
    holdSelectionBottoms,
    commitPendingSelectionPositionHistory,
    handlePositionSelectedModels,
    handleRotateSelectedModels,
    handleSelectionTransformCommit,
    handleScaleSelectedModels,
    handleResetSelectedModels,
    handleCenterSelectedModels,
    handleLiftSelectedModels,
    handleDropSelectedModels,
    handleAutoLiftChange,
  };
}
