import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { useSupportPainterStore } from '../state/store';
import { useSupportPainterHotkeys } from '../viewport/useSupportPainterHotkeys';
import {
  getEphemeralEraseHeld,
  getNewSeamLock,
  setEphemeralEraseHeld,
  setNewSeamLock,
} from '../viewport/viewportHoverState';

function HotkeyHarness() {
  useSupportPainterHotkeys({ enabled: true, mode: 'support' });
  return <div data-testid="hotkey-harness" />;
}

test('useSupportPainterHotkeys clears spring-loaded eyedropper on blur, visibilitychange, and Escape', async () => {
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);

  const originalHiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
  const tree = await renderWithProviders(<HotkeyHarness />);

  try {
    // 1. Activate spring-loaded eyedropper via Alt keydown, then trigger window blur (Alt-Tab)
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('app-hotkey-keydown', {
          detail: { key: 'Alt', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false },
        }),
      );
    });
    assert.equal(useSupportPainterStore.getState().eyedropper.active, true);
    assert.equal(useSupportPainterStore.getState().eyedropper.isSpringLoaded, true);

    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });
    assert.equal(useSupportPainterStore.getState().eyedropper.active, false);
    assert.equal(useSupportPainterStore.getState().eyedropper.isSpringLoaded, false);

    // 2. Re-activate spring-loaded eyedropper, then hide document (tab switch / minimize)
    await act(async () => {
      useSupportPainterStore.getState().setEyedropper({ active: true, isSpringLoaded: true });
    });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(useSupportPainterStore.getState().eyedropper.active, false);
    assert.equal(useSupportPainterStore.getState().eyedropper.isSpringLoaded, false);

    // 3. Re-activate spring-loaded eyedropper, then press Escape -> force-clears even when spring-loaded
    await act(async () => {
      useSupportPainterStore.getState().setEyedropper({ active: true, isSpringLoaded: true });
    });
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('app-hotkey-keydown', {
          detail: { key: 'Escape', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false },
        }),
      );
    });
    assert.equal(useSupportPainterStore.getState().eyedropper.active, false);
    assert.equal(useSupportPainterStore.getState().eyedropper.isSpringLoaded, false);
  } finally {
    if (originalHiddenDesc) {
      Object.defineProperty(document, 'hidden', originalHiddenDesc);
    } else {
      delete (document as { hidden?: unknown }).hidden;
    }
    await tree.unmount();
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('useSupportPainterHotkeys toggles newSeamLock on N and tracks ephemeralEraseHeld on Ctrl/Meta with blur reset', async () => {
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.updateBrush({ toolMode: 'paint' });
  setNewSeamLock(false);
  setEphemeralEraseHeld(false);

  const tree = await renderWithProviders(<HotkeyHarness />);
  try {
    // N toggles newSeamLock on/off
    await act(async () => {
      window.dispatchEvent(new CustomEvent('app-hotkey-keydown', {
        detail: { key: 'n', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false },
      }));
    });
    assert.equal(getNewSeamLock(), true);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('app-hotkey-keydown', {
        detail: { key: 'n', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false },
      }));
    });
    assert.equal(getNewSeamLock(), false);

    // Control hold in paint mode activates ephemeralEraseHeld; keyup clears it
    await act(async () => {
      window.dispatchEvent(new CustomEvent('app-hotkey-keydown', {
        detail: { key: 'Control', altKey: false, ctrlKey: true, metaKey: false, shiftKey: false, repeat: false },
      }));
    });
    assert.equal(getEphemeralEraseHeld(), true);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('app-hotkey-keyup', {
        detail: { key: 'Control', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false },
      }));
    });
    assert.equal(getEphemeralEraseHeld(), false);

    // Meta hold cleared on window blur
    await act(async () => {
      window.dispatchEvent(new CustomEvent('app-hotkey-keydown', {
        detail: { key: 'Meta', altKey: false, ctrlKey: false, metaKey: true, shiftKey: false, repeat: false },
      }));
    });
    assert.equal(getEphemeralEraseHeld(), true);
    await act(async () => { window.dispatchEvent(new Event('blur')); });
    assert.equal(getEphemeralEraseHeld(), false);
  } finally {
    setNewSeamLock(false);
    setEphemeralEraseHeld(false);
    await tree.unmount();
    useSupportPainterStore.getState().resetAllPainterState();
  }
});
