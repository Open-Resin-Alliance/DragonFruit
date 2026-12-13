'use client';

import { useCallback, useEffect, useRef } from 'react';
import {
  DEFAULT_KEYBINDINGS,
  matchesConfiguredHotkeyDown,
  matchesConfiguredHotkeyUp,
  type HotkeyBinding,
} from '@/hotkeys/hotkeyConfig';
import { hotkeyStore } from '@/hotkeys/hotkeyStore';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import type { SupportMode } from '@/supports/types';
import type { ColorSlotIndex, PainterToolMode } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import { focusPainterRoiInViewport } from './cameraFocusHelper';
import {
  getLassoPreviewState,
  getOverhangPromoteMode,
  getPainterLiveClientPointer,
  requestRoiListFocus,
  setEphemeralEraseHeld,
  setLassoPreviewState,
  setOverhangPromoteMode,
  setPainterHudScreenPos,
  toggleNewSeamLock,
  useHasAnyLassoPreview,
  useOverhangPromoteMode,
} from './viewportHoverState';

export interface UseSupportPainterHotkeysOptions {
  enabled?: boolean;
  mode?: SupportMode;
  onFocusActiveRegion?: () => void;
  onCycleRegion?: (reverse: boolean) => void;
}

interface HotkeyEventDetail {
  key: string;
  code?: string;
  repeat?: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

type SupportPainterAction = keyof typeof DEFAULT_KEYBINDINGS.SUPPORT_PAINTER;

const SLOT_ACTIONS: ReadonlyArray<readonly [SupportPainterAction, ColorSlotIndex]> = [
  ['SLOT_0', 0],
  ['SLOT_1', 1],
  ['SLOT_2', 2],
  ['SLOT_3', 3],
  ['SLOT_4', 4],
];

const TOOL_ACTIONS: ReadonlyArray<readonly [SupportPainterAction, PainterToolMode]> = [
  ['TOOL_PAINT', 'paint'],
  ['TOOL_ERASE', 'erase'],
  ['TOOL_SELECT', 'select'],
];

function isInputElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable) return true;
  return typeof target.closest === 'function' && Boolean(target.closest('[contenteditable="true"]'));
}

function shouldIgnoreHotkeys(): boolean {
  if (typeof document === 'undefined') return false;
  if (isInputElement(document.activeElement ?? null)) return true;
  return typeof document.querySelector === 'function' && document.querySelector('[aria-modal="true"]') !== null;
}

function getPainterBinding(action: SupportPainterAction): HotkeyBinding {
  return hotkeyStore.getState().config.SUPPORT_PAINTER?.[action] ?? DEFAULT_KEYBINDINGS.SUPPORT_PAINTER[action];
}

function cycleActiveRegionInStore(reverse: boolean): void {
  const store = useSupportPainterStore.getState();
  if (store.regions.length === 0) return;

  const sorted = [...store.regions].sort((a, b) => (a.slotId - b.slotId) || (a.createdAt - b.createdAt));
  const currentIndex = sorted.findIndex((r) => r.id === store.activeRegionId);
  let nextIndex = reverse ? currentIndex - 1 : currentIndex + 1;
  if (nextIndex < 0) nextIndex = sorted.length - 1;
  if (nextIndex >= sorted.length) nextIndex = 0;

  const nextRoi = sorted[nextIndex];
  if (nextRoi) store.setActiveRegionId(nextRoi.id);
}

function applyToolMode(toolMode: PainterToolMode): void {
  const store = useSupportPainterStore.getState();
  setOverhangPromoteMode(false);
  store.updateBrush({ toolMode });
  if (toolMode !== 'paint') setEphemeralEraseHeld(false);
  if (store.eyedropper.active && !store.eyedropper.isSpringLoaded) {
    store.setEyedropper({ active: false, isSpringLoaded: false });
  }
}

export function clearSpringLoadedEyedropper(): boolean {
  const store = useSupportPainterStore.getState();
  if (!store.eyedropper.isSpringLoaded || !store.eyedropper.active) return false;
  store.setEyedropper({ active: false, isSpringLoaded: false });
  return true;
}

export function useSupportPainterHotkeys({
  enabled = true,
  mode = 'support',
  onFocusActiveRegion,
  onCycleRegion,
}: UseSupportPainterHotkeysOptions = {}): void {
  const isActive = useSupportPainterStore((state) => state.isActive);
  const hasChalkAnchor = useSupportPainterStore((state) => state.chalkAnchor !== null);
  const eyedropperActive = useSupportPainterStore((state) => state.eyedropper.active);
  const hasIsolatedStage = useSupportPainterStore((state) => state.isolatedStage !== null);
  const isIsolated = useSupportPainterStore((state) => state.isolation.isIsolated);
  const hasAnyLassoPreview = useHasAnyLassoPreview();
  const overhangPromoteMode = useOverhangPromoteMode();

  const callbacksRef = useRef({ onFocusActiveRegion, onCycleRegion });
  useEffect(() => {
    callbacksRef.current = { onFocusActiveRegion, onCycleRegion };
  }, [onFocusActiveRegion, onCycleRegion]);

  const hasDismissibleTransient =
    isActive &&
    enabled &&
    mode === 'support' &&
    (overhangPromoteMode ||
      hasAnyLassoPreview ||
      hasChalkAnchor ||
      eyedropperActive ||
      hasIsolatedStage ||
      isIsolated);

  const dismissTransient = useCallback(() => {
    if (getOverhangPromoteMode()) { setOverhangPromoteMode(false); return; }
    if (getLassoPreviewState() !== null) { setLassoPreviewState(null); return; }
    const store = useSupportPainterStore.getState();
    if (store.chalkAnchor !== null) { store.setChalkAnchor(null); return; }
    if (store.eyedropper.active) {
      store.setEyedropper({ active: false, isSpringLoaded: false });
      return;
    }
    if (store.isolatedStage !== null) { store.setIsolatedStage(null); return; }
    if (store.isolation.isIsolated) {
      store.setIsolation({ isIsolated: false, isolatedRegionId: null, isInverted: false });
    }
  }, []);

  useEscapeToClose(hasDismissibleTransient, dismissTransient);

  useEffect(() => {
    if (!isActive || !enabled || mode !== 'support' || typeof window === 'undefined') return;

    const handleKeyDown = (event: Event) => {
      const detail = (event as CustomEvent<HotkeyEventDetail | undefined>).detail;
      if (!detail || shouldIgnoreHotkeys()) return;

      const store = useSupportPainterStore.getState();
      if (!store.isActive) return;

      if (detail.key === 'Control' || detail.key === 'Meta') {
        setEphemeralEraseHeld(store.brush.toolMode === 'paint' && !detail.shiftKey && !detail.altKey);
        return;
      }
      if (detail.key === 'Shift' || detail.key === 'Alt') {
        setEphemeralEraseHeld(false);
      }

      for (const [action, slotId] of SLOT_ACTIONS) {
        if (matchesConfiguredHotkeyDown(detail, getPainterBinding(action))) {
          store.setActiveSlotId(slotId);
          return;
        }
      }

      if (
        detail.key.length === 1 && detail.key >= '5' && detail.key <= '9' &&
        !detail.ctrlKey && !detail.metaKey && !detail.altKey && !detail.shiftKey
      ) {
        store.setActiveSlotId(Number(detail.key) as ColorSlotIndex);
        return;
      }

      if (matchesConfiguredHotkeyDown(detail, getPainterBinding('EYEDROPPER_HOLD'))) {
        if (!detail.repeat) {
          setOverhangPromoteMode(false);
          const live = getPainterLiveClientPointer();
          if (live.onCanvas) setPainterHudScreenPos(live.x, live.y);
          store.setEyedropper({ active: true, isSpringLoaded: true });
        }
        return;
      }

      if (matchesConfiguredHotkeyDown(detail, getPainterBinding('EYEDROPPER_TOGGLE'))) {
        if (!detail.repeat) {
          setOverhangPromoteMode(false);
          const nextActive = !store.eyedropper.active;
          if (nextActive) {
            const live = getPainterLiveClientPointer();
            if (live.onCanvas) setPainterHudScreenPos(live.x, live.y);
          }
          store.setEyedropper({ active: nextActive, isSpringLoaded: false });
        }
        return;
      }

      if (matchesConfiguredHotkeyDown(detail, getPainterBinding('ROI_DRAWER_TOGGLE'))) {
        if (!detail.repeat) requestRoiListFocus();
        return;
      }

      if (matchesConfiguredHotkeyDown(detail, getPainterBinding('FOCUS_ROI'))) {
        if (callbacksRef.current.onFocusActiveRegion) callbacksRef.current.onFocusActiveRegion();
        else if (store.activeRegionId) focusPainterRoiInViewport(store.activeRegionId, store.regions, store.currentModelId);
        return;
      }

      if (matchesConfiguredHotkeyDown(detail, getPainterBinding('CYCLE_ROI_PREV'))) {
        if (callbacksRef.current.onCycleRegion) callbacksRef.current.onCycleRegion(true);
        else cycleActiveRegionInStore(true);
        return;
      }

      if (matchesConfiguredHotkeyDown(detail, getPainterBinding('CYCLE_ROI_NEXT'))) {
        if (callbacksRef.current.onCycleRegion) callbacksRef.current.onCycleRegion(false);
        else cycleActiveRegionInStore(false);
        return;
      }

      for (const [action, toolMode] of TOOL_ACTIONS) {
        if (matchesConfiguredHotkeyDown(detail, getPainterBinding(action))) {
          applyToolMode(toolMode);
          return;
        }
      }

      if (matchesConfiguredHotkeyDown(detail, getPainterBinding('NEW_ROI')) && !detail.repeat) {
        toggleNewSeamLock();
      }
    };

    const handleKeyUp = (event: Event) => {
      const detail = (event as CustomEvent<HotkeyEventDetail | undefined>).detail;
      if (!detail) return;
      if (detail.key === 'Control' || detail.key === 'Meta') {
        setEphemeralEraseHeld(false);
      }
      const store = useSupportPainterStore.getState();
      if (matchesConfiguredHotkeyUp(detail, getPainterBinding('EYEDROPPER_HOLD')) && store.eyedropper.isSpringLoaded) {
        store.setEyedropper({ active: false, isSpringLoaded: false });
      }
    };

    const handleWindowBlur = () => {
      clearSpringLoadedEyedropper();
      setEphemeralEraseHeld(false);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        clearSpringLoadedEyedropper();
        setEphemeralEraseHeld(false);
      }
    };

    window.addEventListener('app-hotkey-keydown', handleKeyDown);
    window.addEventListener('app-hotkey-keyup', handleKeyUp);
    window.addEventListener('blur', handleWindowBlur);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      window.removeEventListener('app-hotkey-keydown', handleKeyDown);
      window.removeEventListener('app-hotkey-keyup', handleKeyUp);
      window.removeEventListener('blur', handleWindowBlur);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      clearSpringLoadedEyedropper();
      setEphemeralEraseHeld(false);
    };
  }, [enabled, isActive, mode]);
}
