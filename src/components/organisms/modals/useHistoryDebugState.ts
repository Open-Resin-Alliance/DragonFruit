import React from 'react';
import {
    getHistoryDebugEvents,
    getHistoryStackBytes,
    getHistoryStackCounts,
    getRedoCount,
    getUndoCount,
    redo,
    setHistoryDebugDetailsEnabled,
    subscribeHistory,
    subscribeHistoryDebug,
    undo,
} from '@/history/historyStore';
import type { HistoryDebugEvent } from '@/history/types';
import { getSceneSnapshotRegistryBytes } from '@/features/scene/useSceneCollectionManager';

type HistoryStackCounts = { undo: number; redo: number };
type HistoryStackBytes = { undo: number; redo: number; total: number };

const EMPTY_COUNTS: HistoryStackCounts = { undo: 0, redo: 0 };
const EMPTY_BYTES: HistoryStackBytes = { undo: 0, redo: 0, total: 0 };

/**
 * Readout and preview state for the history debug panel.
 *
 * Pass `isOpen` false while the panel is closed: open, it subscribes to every
 * history push and copies up to 600 events into state, re-rendering the caller
 * each time.
 */
export function useHistoryDebugState(isOpen: boolean) {
    const [events, setEvents] = React.useState<HistoryDebugEvent[]>([]);
    const [stackCounts, setStackCounts] = React.useState<HistoryStackCounts>(EMPTY_COUNTS);
    const [stackBytes, setStackBytes] = React.useState<HistoryStackBytes>(EMPTY_BYTES);
    const [sceneSnapshotBytes, setSceneSnapshotBytes] = React.useState(0);
    const [previewTargetEventId, setPreviewTargetEventId] = React.useState<number | null>(null);
    const [isPreviewActive, setIsPreviewActive] = React.useState(false);
    const previewBaselineRef = React.useRef<HistoryStackCounts | null>(null);

    React.useEffect(() => {
        if (!isOpen) return;

        const refresh = () => {
            setEvents(getHistoryDebugEvents());
            setStackCounts(getHistoryStackCounts());
            setStackBytes(getHistoryStackBytes());
            setSceneSnapshotBytes(getSceneSnapshotRegistryBytes());
        };

        setHistoryDebugDetailsEnabled(true);
        refresh();

        previewBaselineRef.current = getHistoryStackCounts();

        const unsubHistory = subscribeHistory(refresh);
        const unsubHistoryDebug = subscribeHistoryDebug(refresh);

        return () => {
            unsubHistory();
            unsubHistoryDebug();
            setHistoryDebugDetailsEnabled(false);
            previewBaselineRef.current = null;
            setIsPreviewActive(false);
            setPreviewTargetEventId(null);
        };
    }, [isOpen]);

    const jumpToCounts = React.useCallback((targetUndoCount: number) => {
        let safety = 800;

        while (getUndoCount() > targetUndoCount && safety > 0) {
            const before = getUndoCount();
            undo();
            const after = getUndoCount();
            safety -= 1;
            if (after >= before) break;
        }

        while (getUndoCount() < targetUndoCount && safety > 0) {
            const before = getUndoCount();
            redo();
            const after = getUndoCount();
            safety -= 1;
            if (after <= before) break;
        }
    }, []);

    const jumpToEvent = React.useCallback((event: HistoryDebugEvent) => {
        // Jumping is only safe within the same undo/redo universe.
        if (getUndoCount() + getRedoCount() !== event.undoCount + event.redoCount) return;

        jumpToCounts(event.undoCount);
        setIsPreviewActive(true);
        setPreviewTargetEventId(event.id);
    }, [jumpToCounts]);

    const cancelPreview = React.useCallback(() => {
        const baseline = previewBaselineRef.current;
        if (!baseline) return;
        jumpToCounts(baseline.undo);
        setIsPreviewActive(false);
        setPreviewTargetEventId(null);
    }, [jumpToCounts]);

    return {
        events,
        stackCounts,
        stackBytes,
        sceneSnapshotBytes,
        previewTargetEventId,
        isPreviewActive,
        jumpToEvent,
        cancelPreview,
    };
}
