import { useEffect } from 'react';
import { useInteractionStatus } from '../../interaction/useInteractionStatus';
import { kickstandPlacementStore, useKickstandPlacementState } from './kickstandPlacementState';
import { clearSupportSelection } from '../../interaction/shared/selection/selectionController';
import { useActionActive } from '@/hotkeys/hotkeyStore';

export function useKickstandPlacement({ disabled = false }: { disabled?: boolean } = {}) {
    const { isGizmoActive } = useInteractionStatus();
    const state = useKickstandPlacementState();
    const hotkeyActive = useActionActive('SUPPORTS', 'KICKSTAND_PLACEMENT');
    const effectiveHotkeyActive = !disabled && hotkeyActive;

    useEffect(() => {
        if (effectiveHotkeyActive) {
            // Kickstand placement should be usable immediately even if a joint
            // was selected from prior editing. Clear selection to avoid preview suppression.
            clearSupportSelection();
        }
        kickstandPlacementStore.setHotkeyActive(effectiveHotkeyActive);
    }, [effectiveHotkeyActive]);

    useEffect(() => {
        if (disabled || !state.hotkeyActive) return;
        if (typeof window === 'undefined') return;

        const w = window as any;
        const gizmoDragging = !!w.__jointGizmoDragging || !!w.__knotGizmoDragging || !!w.__bezierGizmoDragging;

        // Only cancel kickstand placement when a gizmo is actively being dragged,
        // not merely because a joint is selected.
        if (gizmoDragging) {
            kickstandPlacementStore.setHotkeyActive(false);
        }
    }, [disabled, isGizmoActive, state.hotkeyActive]);

    return {
        hotkeyActive: !disabled && state.hotkeyActive,
        isActive: !disabled && state.isActive,
        previewData: disabled ? null : state.previewData,
        snapTarget: disabled ? null : state.snapTarget,
    };
}
