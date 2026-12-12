import { useEffect } from 'react';
import { useInteractionStatus } from '../../interaction/useInteractionStatus';
import { bracePlacementStore, useBracePlacementState } from './bracePlacementState';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';

export function useBracePlacement({ disabled = false }: { disabled?: boolean } = {}) {
    const { isPlacementDisabled } = useInteractionStatus();
    const state = useBracePlacementState();

    const braceHotkeyActive = useActionActive('SUPPORTS', 'BRANCH_PLACEMENT');
    const effectiveHotkeyActive = !disabled && braceHotkeyActive;
    useEffect(() => {
        bracePlacementStore.setAltActive(effectiveHotkeyActive);
        if (!effectiveHotkeyActive) {
            bracePlacementStore.reset();
        }
    }, [effectiveHotkeyActive]);

    useEscapeToClose(!disabled && state.stage === 'awaitingEnd', () => bracePlacementStore.reset());

    useEffect(() => {
        if ((disabled || isPlacementDisabled) && state.stage === 'idle') {
            bracePlacementStore.reset();
        }
    }, [disabled, isPlacementDisabled, state.stage]);

    return {
        altActive: !disabled && state.altActive,
        isActive: !disabled && state.isActive,
        stage: state.stage,
        preview: disabled ? null : state.preview,
    };
}
