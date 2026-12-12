import { useCallback, useEffect } from 'react';
import * as THREE from 'three';
import { useInteractionStatus } from '../../interaction/useInteractionStatus';
import { calculateSmoothedNormal } from '../../PlacementLogic/PlacementUtils';
import { branchPlacementStore, useBranchPlacementState } from './branchPlacementState';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import { resolveExternalSupportPlacementGuidance } from '../../PlacementLogic/placementGuidanceProvider';

/**
 * Branch Placement Hook
 * 
 * This hook handles:
 * - Alt key tracking (configurable via hotkeyConfig)
 * - Model clicks to set the tip
 * - Escape to cancel
 * 
 * The actual snapping and preview is handled by BranchPlacementController
 * which runs inside the Canvas.
 */
export function useBranchPlacement({ disabled = false }: { disabled?: boolean } = {}) {
    const { isPlacementHardDisabled } = useInteractionStatus();
    const state = useBranchPlacementState();

    const branchHotkeyActive = useActionActive('SUPPORTS', 'BRANCH_PLACEMENT');
    const braceHotkeyActive = useActionActive('SUPPORTS', 'BRANCH_PLACEMENT');
    const forcePlaceActive = useActionActive('SUPPORTS', 'FORCE_PLACE_SUPPORT');

    const effectiveBranchHotkeyActive = !disabled && branchHotkeyActive;
    const effectiveBraceHotkeyActive = !disabled && braceHotkeyActive;

    // Sync branch placement hotkey state to store
    useEffect(() => {
        branchPlacementStore.setAltActive(effectiveBranchHotkeyActive);
    }, [effectiveBranchHotkeyActive]);

    // Escape to cancel
    useEscapeToClose(!disabled && state.stage === 'awaitingBase', () => {
        console.log('[BranchPlacement] Cancelled via Escape');
        branchPlacementStore.reset();
    });

    // Hover over model - track position for preview dot when Alt is held
    const onModelHover = useCallback((hit: THREE.Intersection | null) => {
        if (disabled) {
            branchPlacementStore.setHoverPosition(null);
            return;
        }
        const snapshot = branchPlacementStore.getSnapshot();

        if (snapshot.altActive && snapshot.stage === 'idle' && hit) {
            const modelId = hit.object.userData?.modelId || 'unknown';
            const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
            const localPoint = mesh ? mesh.worldToLocal(hit.point.clone()) : undefined;
            const guidance = resolveExternalSupportPlacementGuidance(modelId, mesh?.geometry, hit.faceIndex, localPoint, mesh);
            if (guidance?.isBlocker && !forcePlaceActive) {
                branchPlacementStore.setHoverPosition(null);
                return;
            }
            const pos = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
            branchPlacementStore.setHoverPosition(pos);
        } else if (!snapshot.altActive || snapshot.stage !== 'idle') {
            // Clear hover position when Alt released or after first click
            branchPlacementStore.setHoverPosition(null);
        }
    }, [disabled, forcePlaceActive]);

    // Click on model to set tip
    const onModelClick = useCallback((hit: THREE.Intersection | null) => {
        if (disabled || isPlacementHardDisabled || !hit) return;

        const snapshot = branchPlacementStore.getSnapshot();
        if (!snapshot.altActive) return;

        // When awaiting the second action (support click or mesh click), do not reset the tip.
        // The controller will handle committing Branch vs Twig/Stick based on the second target.
        if (snapshot.stage !== 'idle') return;

        const modelId = hit.object.userData?.modelId || 'unknown';
        const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
        const localPoint = mesh ? mesh.worldToLocal(hit.point.clone()) : undefined;
        const guidance = resolveExternalSupportPlacementGuidance(modelId, mesh?.geometry, hit.faceIndex, localPoint, mesh);
        if (guidance?.isBlocker && !forcePlaceActive) return;

        const normal = calculateSmoothedNormal(hit);
        const pos = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
        const placementSurface = hit.object.userData?.supportPlacementSurface === 'interior' ? 'interior' : undefined;

        branchPlacementStore.setTip(pos, normal, modelId, placementSurface, hit.faceIndex ?? null);

        console.log('[BranchPlacement] Tip set at', pos, 'awaiting base click on support');
    }, [disabled, isPlacementHardDisabled, forcePlaceActive]);

    // Clear if placement disabled and idle
    useEffect(() => {
        if ((disabled || isPlacementHardDisabled) && state.stage === 'idle') {
            branchPlacementStore.reset();
        }
    }, [disabled, isPlacementHardDisabled, state.stage]);

    return {
        branchHotkeyActive: effectiveBranchHotkeyActive,
        braceHotkeyActive: effectiveBraceHotkeyActive,
        altActive: effectiveBranchHotkeyActive || effectiveBraceHotkeyActive,
        isActive: !disabled && state.isActive,
        stage: state.stage,
        previewData: state.previewData,
        previewError: null,
        previewWarning: null,
        tipPosition: state.tipPosition,
        tipNormal: state.tipNormal,
        hoverPosition: state.hoverPosition,
        onModelHover,
        onModelClick,
    };
}
