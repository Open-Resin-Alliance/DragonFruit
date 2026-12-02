import { useEffect } from 'react';
import { hotkeyStore, isActionActiveSync } from './hotkeyStore';

/** Toggles for the debug panels. Does not re-render the caller on keypress. */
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

        // The key may already be down at mount.
        applyRisingEdges();
        return hotkeyStore.subscribe(applyRisingEdges);
    }, [onToggleDiagnostics, onToggleHistory, onToggleSliceMetrics]);
}
