'use client';

import { useEffect } from 'react';
import { registerPainterHostBridges } from '../builder/presetMapping';
import { useSupportPainterStore } from './store';
import { useSupportPainterHistoryHandlers } from './useSupportPainterHistoryHandlers';

/**
 * Root-level Support Painter lifecycle hook mounted once inside Home.
 * Registers undo/redo history handlers, connects Slot 0 blocker & manual guidance
 * host bridges, and keeps `isActive` / `currentModelId` synchronized with workspace state.
 */
export function useSupportPainterRootSetup(
  appMode: string,
  transformMode: string,
  currentModelId: string | null,
): void {
  useSupportPainterHistoryHandlers();

  useEffect(() => registerPainterHostBridges(), []);

  useEffect(() => {
    useSupportPainterStore.getState().hydrateSavedPresets();
  }, []);

  const isSupportPainterActive = appMode === 'support' && transformMode === 'supportPainter';

  useEffect(() => {
    const painter = useSupportPainterStore.getState();
    if (painter.isActive !== isSupportPainterActive) {
      painter.setIsActive(isSupportPainterActive);
    }
    if (painter.currentModelId !== currentModelId) {
      painter.setCurrentModelId(currentModelId);
    }
  }, [isSupportPainterActive, currentModelId]);
}
