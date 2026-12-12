import { useCallback, useEffect } from 'react';
import * as THREE from 'three';
import { useInteractionStatus } from '../../interaction/useInteractionStatus';
import { resolveManualLeafTipAndCap } from '../../PlacementLogic/PlacementUtils';
import { leafPlacementStore, useLeafPlacementState } from './leafPlacementState';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import { getSnapshot, removeKnotById } from '../../state';
import { subscribeHistoryChanges } from '@/history/historyStore';
import { resolveExternalSupportPlacementGuidance } from '../../PlacementLogic/placementGuidanceProvider';

/** Drops the junction hub knot when the fan ends without a leaf on it. */
function discardUnclaimedJunctionHub(): void {
    const snap = leafPlacementStore.getSnapshot();
    if (!snap.junctionHubId) return;

    if (snap.junctionHubIsNew) {
        const claimed = Object.values(getSnapshot().leaves)
            .some((leaf) => leaf.parentKnotId === snap.junctionHubId);
        if (!claimed) removeKnotById(snap.junctionHubId);
    }
    leafPlacementStore.setJunctionHub(null, null);
}

export const LEAF_HOTKEY_REARM_EVENT = 'support-leaf-hotkey-rearm';

export function useLeafPlacement({ disabled = false }: { disabled?: boolean } = {}) {
    const { isPlacementDisabled } = useInteractionStatus();
    const state = useLeafPlacementState();
    const hotkeyActive = useActionActive('SUPPORTS', 'LEAF_PLACEMENT');
    const forcePlaceActive = useActionActive('SUPPORTS', 'FORCE_PLACE_SUPPORT');
    const effectiveHotkeyActive = !disabled && hotkeyActive;

    // Sync hotkey state to leaf placement store
    useEffect(() => {
        leafPlacementStore.setHotkeyActive(effectiveHotkeyActive);
    }, [effectiveHotkeyActive]);

    const sproutedLockActive = useActionActive('SUPPORTS', 'SPROUTED_PARENTING_LOCK');
    const effectiveSproutedLockActive = !disabled && sproutedLockActive;

    // Sync sprouted parenting lock key state to store
    useEffect(() => {
        leafPlacementStore.setSproutParentingLockHeld(effectiveSproutedLockActive);
        if (!effectiveSproutedLockActive && leafPlacementStore.getSnapshot().junctionHubId) {
            discardUnclaimedJunctionHub();
            leafPlacementStore.reset();
        }
    }, [effectiveSproutedLockActive]);

    // An undo can take the leaf that staged the hub, leaving a knot nothing
    // claims; the entry cannot restore it because it was written after.
    useEffect(() => {
        const unsubscribe = subscribeHistoryChanges((change) => {
            if (change.kind === 'push') return;
            discardUnclaimedJunctionHub();
        });
        return () => { unsubscribe(); };
    }, []);

    // Escape to cancel
    useEscapeToClose(
        !disabled && (state.stage === 'awaitingBase' || state.stage === 'awaitingSproutTip'),
        () => {
            discardUnclaimedJunctionHub();
            leafPlacementStore.reset();
        },
    );

    const onModelHover = useCallback((hit: THREE.Intersection | null) => {
        if (disabled) {
            leafPlacementStore.setHoverPosition(null);
            return;
        }
        const leafReady = state.hotkeyActive;
        if (leafReady && state.stage === 'idle' && hit) {
            const modelId = hit.object.userData?.modelId || 'unknown';
            const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
            const localPoint = mesh ? mesh.worldToLocal(hit.point.clone()) : undefined;
            const guidance = resolveExternalSupportPlacementGuidance(modelId, mesh?.geometry, hit.faceIndex, localPoint, mesh);
            if (guidance?.isBlocker && !forcePlaceActive) {
                leafPlacementStore.setHoverPosition(null);
                return;
            }
            const pos = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
            leafPlacementStore.setHoverPosition(pos);
        } else if (!leafReady || state.stage !== 'idle') {
            leafPlacementStore.setHoverPosition(null);
        }
    }, [disabled, forcePlaceActive, state.hotkeyActive, state.stage]);

    const onModelClick = useCallback((hit: THREE.Intersection | null) => {
        if (disabled || !state.hotkeyActive || isPlacementDisabled || !hit) return;

        const modelId = hit.object.userData?.modelId || 'unknown';
        const mesh = hit.object instanceof THREE.Mesh ? hit.object : undefined;
        const localPoint = mesh ? mesh.worldToLocal(hit.point.clone()) : undefined;
        const guidance = resolveExternalSupportPlacementGuidance(modelId, mesh?.geometry, hit.faceIndex, localPoint, mesh);
        if (guidance?.isBlocker && !forcePlaceActive) return;

        const { surfaceNormal: resolvedNormal, capAnchor } = resolveManualLeafTipAndCap(hit);
        const surfaceNormal = { x: resolvedNormal.x, y: resolvedNormal.y, z: resolvedNormal.z };
        const pos = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
        const placementSurface = hit.object.userData?.supportPlacementSurface === 'interior' ? 'interior' : undefined;

        leafPlacementStore.setTip(pos, surfaceNormal, modelId, placementSurface, capAnchor ?? null, hit.faceIndex ?? null);
    }, [disabled, forcePlaceActive, state.hotkeyActive, isPlacementDisabled]);

    useEffect(() => {
        if ((disabled || isPlacementDisabled) && state.stage === 'idle') {
            leafPlacementStore.reset();
        }
    }, [disabled, isPlacementDisabled, state.stage]);

    return {
        hotkeyActive: effectiveHotkeyActive,
        isActive: !disabled && state.isActive,
        stage: state.stage,
        previewData: state.previewData,
        tipPosition: state.tipPosition,
        surfaceNormal: state.surfaceNormal,
        hoverPosition: state.hoverPosition,
        sproutParentingLockHeld: effectiveSproutedLockActive,
        onModelHover,
        onModelClick,
    };
}
