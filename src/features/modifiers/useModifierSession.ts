'use client';

import React from 'react';
import type * as THREE from 'three';
import { useHollowingManager, type HollowingManagerDeps } from '@/features/hollowing/useHollowingManager';
import { useModifierApplyOverlay } from '@/features/hollowing/useModifierApplyOverlay';
import { useHolePunchManager } from '@/features/hole-punching/useHolePunchManager';
import type { HolePunchPanelState } from '@/features/hole-punching/HolePunchPanel';
import type { HolePunchPlacementState } from '@/features/hole-punching/holePunchGeometry';
import type { HollowingPanelState } from '@/features/hollowing';
import type { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import type { useTransformManager } from '@/features/transform/useTransformManager';
import type { ModelMeshModifiers, ModelMeshModifiersHistoryOptions } from '@/features/mesh-modifiers/types';
import { getDefaultHolePunchDepthMm } from '@/features/modifiers/holePunchDepthRules';

type SceneManager = ReturnType<typeof useSceneCollectionManager>;
type TransformManager = ReturnType<typeof useTransformManager>;

export type PendingModifierResetAction = 'hollowing' | 'hole_punch' | 'clear_hollowing' | null;

export type UseModifierSessionOptions = {
  scene: SceneManager;
  transformMgr: TransformManager;
  /** Whether the interior view is on; hollowing turns it off when its cavity goes away. */
  interiorView: boolean;
  setInteriorView: React.Dispatch<React.SetStateAction<boolean>>;
  sleep: (ms: number) => Promise<void>;
  persistActiveModelModifiers: (
    next: ModelMeshModifiers | undefined,
    options?: ModelMeshModifiersHistoryOptions,
  ) => void;
  showOperationError: (message: string) => void;
  setShowDamagedModelDialog: React.Dispatch<React.SetStateAction<boolean>>;
};

/**
 * Hollowing and hole punching as one session: hollowing writes punch state when
 * a cavity moves the holes, and punching reads the cavity back.
 *
 * Both run here so that ordering resolves the cycle. Hollowing is created first
 * and reaches the punch side through `deps`, a ref whose `.current` is read when
 * a handler runs rather than during render; the entries are filled below, once
 * the punch manager exists.
 */
export function useModifierSession({
  scene,
  transformMgr,
  interiorView,
  setInteriorView,
  sleep,
  persistActiveModelModifiers,
  showOperationError,
  setShowDamagedModelDialog,
}: UseModifierSessionOptions) {
  // Shared between the two managers and the modals, so it belongs to the
  // session rather than to either side.
  const [pendingModifierResetAction, setPendingModifierResetAction] =
    React.useState<PendingModifierResetAction>(null);
  const [pendingBlockerResetState, setPendingBlockerResetState] =
    React.useState<HollowingPanelState | null>(null);
  const [isApplyingHolePunch, setIsApplyingHolePunch] = React.useState(false);
  const [pendingHolePunchAutoApplyModelId, setPendingHolePunchAutoApplyModelId] =
    React.useState<string | null>(null);
  const [selectedHolePunchPlacementIds, setSelectedHolePunchPlacementIds] =
    React.useState<string[]>([]);
  const [hoveredHolePunchPlacementId, setHoveredHolePunchPlacementId] =
    React.useState<string | null>(null);
  const [holePunchHoverPlacement, setHolePunchHoverPlacement] =
    React.useState<HolePunchPlacementState | null>(null);

  // Throws rather than returning a plausible value: every entry is filled in the
  // insertion effect below, so a call before that is a wiring bug, and the silent
  // no-ops this replaced made one look like a no-op apply.
  const notWiredYet = (name: string) => () => {
    throw new Error(`useModifierSession: ${name} called before the session was wired`);
  };

  const depsRef = React.useRef<HollowingManagerDeps>({
    showOperationError,
    setShowDamagedModelDialog,
    beginFinalizing: notWiredYet('beginFinalizing'),
    clearFinalizing: notWiredYet('clearFinalizing'),
    nextPaint: notWiredYet('nextPaint') as unknown as () => Promise<void>,
    persistActiveModelModifiers,
    setPendingModifierResetAction,
    setInteriorView,
    computeAutoHolePunchDepthMmForGeometry: notWiredYet(
      'computeAutoHolePunchDepthMmForGeometry',
    ) as unknown as (
      model: SceneManager['models'][number],
      targetGeometry: THREE.BufferGeometry,
      worldPoint: THREE.Vector3,
      worldNormal: THREE.Vector3,
    ) => number,
    setHolePunchState: notWiredYet('setHolePunchState') as unknown as React.Dispatch<
      React.SetStateAction<HolePunchPanelState>
    >,
    setHolePunchPlacements: notWiredYet('setHolePunchPlacements') as unknown as React.Dispatch<
      React.SetStateAction<HolePunchPlacementState[]>
    >,
    holePunchPlacementsRef: { current: [] },
    setPendingHolePunchAutoApplyModelId,
    setPendingBlockerResetState,
    setSelectedHolePunchPlacementIds,
    setHoveredHolePunchPlacementId,
    setHolePunchHoverPlacement,
  });

  const hollowing = useHollowingManager({
    scene,
    transformMgr,
    interiorView,
    deps: depsRef,
  });

  // Both read a shell thickness the hollowing side owns, so they belong here
  // rather than in Home: the default comes from the default state, the
  // recommendation from the state in play.
  const defaultHolePunchState = React.useMemo<HolePunchPanelState>(() => ({
    radiusMm: 2.0,
    radiusYMm: undefined,
    depthMm: getDefaultHolePunchDepthMm(hollowing.defaultHollowingState.shellThicknessMm),
    depthMode: 'manual',
  }), [hollowing.defaultHollowingState.shellThicknessMm]);

  const recommendedHolePunchDepthMm = React.useMemo(
    () => getDefaultHolePunchDepthMm(hollowing.hollowingState.shellThicknessMm),
    [hollowing.hollowingState.shellThicknessMm],
  );

  const holePunch = useHolePunchManager({
    scene,
    transformMgr,
    sleep,
    hollowingState: hollowing.hollowingState,
    hollowingDraftEnabled: hollowing.hollowingDraftEnabled,
    hollowPreview: hollowing.hollowPreview,
    isShellOpenFaceSelected: hollowing.isShellOpenFaceSelected,
    defaultHolePunchState,
    recommendedHolePunchDepthMm,
    setHollowingState: hollowing.setHollowingState,
    setIsShellOpenFaceSelected: hollowing.setIsShellOpenFaceSelected,
    setHollowingDraftEnabled: hollowing.setHollowingDraftEnabled,
    persistActiveModelModifiers,
    setPendingModifierResetAction,
    hollowingSourceByModelIdRef: hollowing.hollowingSourceByModelIdRef,
    hollowPreviewResultCacheRef: hollowing.hollowPreviewResultCacheRef,
    isApplyingHolePunch,
    setIsApplyingHolePunch,
    isApplyingHollowing: hollowing.isApplyingHollowing,
    pendingHolePunchAutoApplyModelId,
    setPendingHolePunchAutoApplyModelId,
    selectedHolePunchPlacementIds,
    setSelectedHolePunchPlacementIds,
    setHoveredHolePunchPlacementId,
    setHolePunchHoverPlacement,
    showOperationError,
    setShowDamagedModelDialog,
    // The overlay below is created after both managers, so these reach it the
    // same way the punch state reaches hollowing: read when a handler runs.
    beginFinalizing: (kind) => depsRef.current.beginFinalizing(kind),
    clearFinalizing: () => depsRef.current.clearFinalizing(),
    nextPaint: () => depsRef.current.nextPaint(),
  });

  // Reads the two apply flags and reports when the UI-side finalization is done,
  // so it has to follow the managers that raise them.
  const applyOverlay = useModifierApplyOverlay({
    hasPendingBackgroundGeometryWork: scene.hasPendingBackgroundGeometryWork,
    isApplyingHollowing: hollowing.isApplyingHollowing,
    isApplyingHolePunch,
    pendingHolePunchAutoApplyModelId,
  });

  React.useInsertionEffect(() => {
    depsRef.current = {
      showOperationError,
      setShowDamagedModelDialog,
      beginFinalizing: applyOverlay.beginFinalizing,
      clearFinalizing: applyOverlay.clearFinalizing,
      nextPaint: applyOverlay.nextPaint,
      persistActiveModelModifiers,
      setPendingModifierResetAction,
      setInteriorView,
      computeAutoHolePunchDepthMmForGeometry: holePunch.computeAutoHolePunchDepthMmForGeometry,
      setHolePunchState: holePunch.setHolePunchState,
      setHolePunchPlacements: holePunch.setHolePunchPlacements,
      holePunchPlacementsRef: holePunch.holePunchPlacementsRef,
      setPendingHolePunchAutoApplyModelId,
      setPendingBlockerResetState,
      setSelectedHolePunchPlacementIds,
      setHoveredHolePunchPlacementId,
      setHolePunchHoverPlacement,
    };
  });

  return {
    ...hollowing,
    ...holePunch,
    ...applyOverlay,
    defaultHolePunchState,
    recommendedHolePunchDepthMm,
    pendingModifierResetAction,
    setPendingModifierResetAction,
    pendingBlockerResetState,
    setPendingBlockerResetState,
    isApplyingHolePunch,
    setIsApplyingHolePunch,
    pendingHolePunchAutoApplyModelId,
    setPendingHolePunchAutoApplyModelId,
    selectedHolePunchPlacementIds,
    setSelectedHolePunchPlacementIds,
    hoveredHolePunchPlacementId,
    setHoveredHolePunchPlacementId,
    holePunchHoverPlacement,
    setHolePunchHoverPlacement,
  };
}
