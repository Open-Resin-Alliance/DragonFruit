import { useEffect } from 'react';
import { hotkeyStore, isActionActiveSync } from './hotkeyStore';

/**
 * Rising-edge toggles for the debug panels. The store is read inside the
 * subscription rather than through `useActionActive` so a keypress does not
 * re-render the caller on every key.
 */
export function useDebugPanelHotkeys(toggles: {
    onToggleDiagnostics: () => void;
    onToggleHistory: () => void;
    onToggleSliceMetrics: () => void;
}) {
    const { onToggleDiagnostics, onToggleHistory, onToggleSliceMetrics } = toggles;

    useEffect(() => {
        let wasDiagnostics = false;
        let wasHistory = false;
        let wasSliceMetrics = false;

        const applyRisingEdges = () => {
            const isDiagnostics = isActionActiveSync('DEBUG', 'DIAGNOSTICS');
            const isHistory = isActionActiveSync('DEBUG', 'HISTORY');
            const isSliceMetrics = isActionActiveSync('DEBUG', 'SLICE_METRICS');

            if (isDiagnostics && !wasDiagnostics) onToggleDiagnostics();
            if (isHistory && !wasHistory) onToggleHistory();
            if (isSliceMetrics && !wasSliceMetrics) onToggleSliceMetrics();

            wasDiagnostics = isDiagnostics;
            wasHistory = isHistory;
            wasSliceMetrics = isSliceMetrics;
        };

        // The key may already be down when this mounts, so read once before
        // listening.
        applyRisingEdges();
        return hotkeyStore.subscribe(applyRisingEdges);
    }, [onToggleDiagnostics, onToggleHistory, onToggleSliceMetrics]);
}
