'use client';

import { useEffect } from 'react';
import { setPresetHotkeysSuppressed } from '@/hotkeys/usePresetHotkeys';
import { registerPainterHostBridges } from '../builder/presetMapping';
import { useSupportPainterHotkeys } from '../viewport/useSupportPainterHotkeys';
import { resetTransientPainterModes } from '../viewport/viewportHoverState';
import { useSupportPainterStore } from './store';
import { useSupportPainterHistoryHandlers } from './useSupportPainterHistoryHandlers';

/**
 * Root-level Support Painter lifecycle hook mounted once inside Home.
 * Registers undo/redo history handlers, connects Slot 0 blocker & manual guidance
 * host bridges, wires painter hotkeys & preset-hotkey gating, and keeps
 * `isActive` / `currentModelId` synchronized with workspace state.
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

  useSupportPainterHotkeys({
    enabled: isSupportPainterActive,
    mode: appMode === 'support' ? 'support' : 'prepare',
  });

  useEffect(() => {
    const painter = useSupportPainterStore.getState();
    if (painter.isActive !== isSupportPainterActive) {
      painter.setIsActive(isSupportPainterActive);
    }
    if (painter.currentModelId !== currentModelId) {
      painter.setCurrentModelId(currentModelId);
    }
    if (!isSupportPainterActive) {
      resetTransientPainterModes();
    }
  }, [isSupportPainterActive, currentModelId]);

  useEffect(() => {
    setPresetHotkeysSuppressed(isSupportPainterActive);
    return () => {
      setPresetHotkeysSuppressed(false);
    };
  }, [isSupportPainterActive]);
}
