import { useEffect, useRef } from 'react';
import { curveInteractionStore } from './curveInteractionState';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { getSnapshot, toggleSegmentCurve } from '../state';
import { knotHostId, spanKnotHostType } from '../supportTypeRegistry';

export function useCurveHotkey(mode: string, options?: { disabled?: boolean }) {
    const disabled = options?.disabled ?? false;
    const curveActive = useActionActive('SUPPORTS', 'CURVE_MODE');
    const wasActiveRef = useRef(false);

    useEffect(() => {
        if (disabled || mode !== 'support') {
            wasActiveRef.current = false;
            curveInteractionStore.setIsActive(false);
            return;
        }
        if (curveActive) {
            curveInteractionStore.setIsActive(true);
            wasActiveRef.current = true;
        } else {
            curveInteractionStore.setIsActive(false);
            if (wasActiveRef.current) {
                wasActiveRef.current = false;
                const state = getSnapshot();
                if (state.selectedCategory === 'segment' && state.selectedId) {
                    toggleSegmentCurve(state.selectedId);
                } else if (state.selectedId && state.braces[state.selectedId]) {
                    toggleSegmentCurve(knotHostId(spanKnotHostType(), state.selectedId));
                }
            }
        }
    }, [disabled, mode, curveActive]);
}
