'use client';

import React from 'react';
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

/** Which reset the confirm modal is asking about. Also declared, identically,
 *  in `page.tsx` and `ModifierModals.tsx`; folding those in is its own change. */
export type PendingModifierResetAction = 'hollowing' | 'hole_punch' | 'clear_hollowing';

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
 * Hollowing and hole punching as one session. Hollowing runs first and reaches
 * the punch side through `depsRef`, filled once that manager exists.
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
  // Shared by both managers and the modifier modals.
  const [pendingModifierResetAction, setPendingModifierResetAction] =
    React.useState<PendingModifierResetAction | null>(null);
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

  // Throws rather than returning a plausible value: the no-op stubs this
  // replaced made a wiring bug look like a successful apply.
  const notWiredYet = <T,>(name: string): T => ((() => {
    throw new Error(`useModifierSession: ${name} called before the session was wired`);
  }) as T);

  // The entries that do not depend on either manager, so the ref's initial
  // value and its filled value share them instead of listing them twice.
  const ownDeps = {
    showOperationError,
    setShowDamagedModelDialog,
    persistActiveModelModifiers,
    setInteriorView,
    setPendingModifierResetAction,
    setPendingBlockerResetState,
    setPendingHolePunchAutoApplyModelId,
    setSelectedHolePunchPlacementIds,
    setHoveredHolePunchPlacementId,
    setHolePunchHoverPlacement,
  };

  const depsRef = React.useRef<HollowingManagerDeps>({
    ...ownDeps,
    beginFinalizing: notWiredYet('beginFinalizing'),
    clearFinalizing: notWiredYet('clearFinalizing'),
    nextPaint: notWiredYet('nextPaint'),
    computeAutoHolePunchDepthMmForGeometry: notWiredYet('computeAutoHolePunchDepthMmForGeometry'),
    setHolePunchState: notWiredYet('setHolePunchState'),
    setHolePunchPlacements: notWiredYet('setHolePunchPlacements'),
    holePunchPlacementsRef: { current: [] },
  });

  const hollowing = useHollowingManager({
    scene,
    transformMgr,
    interiorView,
    deps: depsRef,
  });

  // Both read a shell thickness the hollowing side owns: the default from its
  // default state, the recommendation from the state in play.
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
    // Through the ref: the overlay that owns these is created below.
    beginFinalizing: (kind) => depsRef.current.beginFinalizing(kind),
    clearFinalizing: () => depsRef.current.clearFinalizing(),
    nextPaint: () => depsRef.current.nextPaint(),
  });

  // Reads the two apply flags, so it follows the managers that raise them.
  const applyOverlay = useModifierApplyOverlay({
    hasPendingBackgroundGeometryWork: scene.hasPendingBackgroundGeometryWork,
    isApplyingHollowing: hollowing.isApplyingHollowing,
    isApplyingHolePunch,
    pendingHolePunchAutoApplyModelId,
  });

  React.useInsertionEffect(() => {
    depsRef.current = {
      ...ownDeps,
      beginFinalizing: applyOverlay.beginFinalizing,
      clearFinalizing: applyOverlay.clearFinalizing,
      nextPaint: applyOverlay.nextPaint,
      computeAutoHolePunchDepthMmForGeometry: holePunch.computeAutoHolePunchDepthMmForGeometry,
      setHolePunchState: holePunch.setHolePunchState,
      setHolePunchPlacements: holePunch.setHolePunchPlacements,
      holePunchPlacementsRef: holePunch.holePunchPlacementsRef,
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
