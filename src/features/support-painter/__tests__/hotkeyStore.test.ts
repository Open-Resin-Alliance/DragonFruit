import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_KEYBINDINGS,
  matchesConfiguredHotkeyDown,
  matchesConfiguredHotkeyUp,
  matchesConfiguredWheel,
  type HotkeyBinding,
} from '@/hotkeys/hotkeyConfig';
import { hotkeyStore } from '@/hotkeys/hotkeyStore';
import { registerEscapeHandler } from '@/hotkeys/useEscapeToClose';
import {
  arePresetHotkeysSuppressed,
  setPresetHotkeysSuppressed,
} from '@/hotkeys/usePresetHotkeys';

type FakeEscapeEvent = {
  type: string;
  detail: { key: string };
  stopImmediatePropagation: () => void;
};
type FakeListener = (event: FakeEscapeEvent) => void;

const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function setMockPlatform(platform: string): void {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform },
  });
}

function restorePlatform(): void {
  if (navigatorDescriptor) {
    Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
  } else {
    delete (globalThis as { navigator?: unknown }).navigator;
  }
}

function makeKeyEvent(
  key: string,
  mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {},
) {
  return {
    key,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...mods,
  };
}

function makeWheelEvent(
  mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {},
) {
  return {
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...mods,
  };
}

describe('SUPPORT_PAINTER default keybindings, wheel matching, preset gating, and Escape LIFO', () => {
  beforeEach(() => {
    setMockPlatform('Win32');
    hotkeyStore.getState().clearKeys();
    setPresetHotkeysSuppressed(false);
  });

  after(() => {
    setPresetHotkeysSuppressed(false);
    hotkeyStore.getState().clearKeys();
    restorePlatform();
  });

  it('defines all expected SUPPORT_PAINTER bindings in DEFAULT_KEYBINDINGS', () => {
    const sp = DEFAULT_KEYBINDINGS.SUPPORT_PAINTER;
    assert.ok(sp, 'DEFAULT_KEYBINDINGS.SUPPORT_PAINTER must exist');

    const expected: Array<{ action: string; key: string; modifier?: string }> = [
      { action: 'SLOT_0', key: '0' },
      { action: 'SLOT_1', key: '1' },
      { action: 'SLOT_2', key: '2' },
      { action: 'SLOT_3', key: '3' },
      { action: 'SLOT_4', key: '4' },
      { action: 'EYEDROPPER_HOLD', key: 'alt' },
      { action: 'EYEDROPPER_TOGGLE', key: 'i' },
      { action: 'ROI_DRAWER_TOGGLE', key: 'l' },
      { action: 'FOCUS_ROI', key: 'f' },
      { action: 'CYCLE_ROI_NEXT', key: 'tab' },
      { action: 'CYCLE_ROI_PREV', key: 'tab', modifier: 'shift' },
      { action: 'TOOL_PAINT', key: 'b' },
      { action: 'TOOL_ERASE', key: 'e' },
      { action: 'TOOL_SELECT', key: 'v' },
      { action: 'NEW_ROI', key: 'n' },
      { action: 'ADJUST_BRUSH_RADIUS', key: 'wheel', modifier: 'shift' },
      { action: 'ADJUST_DIHEDRAL_ANGLE', key: 'wheel', modifier: 'ctrl+shift' },
    ];

    for (const spec of expected) {
      const binding = sp[spec.action];
      assert.ok(binding, `Missing SUPPORT_PAINTER.${spec.action}`);
      assert.equal(binding.key.toLowerCase(), spec.key, `SUPPORT_PAINTER.${spec.action}.key`);
      assert.equal(
        binding.modifier?.toLowerCase(),
        spec.modifier,
        `SUPPORT_PAINTER.${spec.action}.modifier`,
      );
      assert.ok(binding.description.trim().length > 0, `SUPPORT_PAINTER.${spec.action}.description`);
    }
  });

  it('matches configured key down/up across plain keys, Alt hold, Shift+Tab, and macOS primary modifier', () => {
    const sp = DEFAULT_KEYBINDINGS.SUPPORT_PAINTER;

    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('1'), sp.SLOT_1), true);
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('1', { ctrlKey: true }), sp.SLOT_1), false);

    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('Alt', { altKey: true }), sp.EYEDROPPER_HOLD), true);
    assert.equal(matchesConfiguredHotkeyUp({ key: 'Alt' }, sp.EYEDROPPER_HOLD), true);
    assert.equal(matchesConfiguredHotkeyUp({ key: 'Shift' }, sp.EYEDROPPER_HOLD), false);

    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('Tab', { shiftKey: true }), sp.CYCLE_ROI_PREV), true);
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('Tab'), sp.CYCLE_ROI_PREV), false);
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('Tab'), sp.CYCLE_ROI_NEXT), true);
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('Tab', { shiftKey: true }), sp.CYCLE_ROI_NEXT), false);

    const ctrlBinding: HotkeyBinding = { key: 'n', modifier: 'ctrl', description: 'New' };
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('n', { ctrlKey: true }), ctrlBinding), true);
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('n', { metaKey: true }), ctrlBinding), false);

    setMockPlatform('MacIntel');
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('n', { metaKey: true }), ctrlBinding), true);
    assert.equal(matchesConfiguredHotkeyDown(makeKeyEvent('n', { ctrlKey: true }), ctrlBinding), false);
    assert.equal(matchesConfiguredHotkeyUp({ key: 'Meta' }, ctrlBinding), true);
  });

  it('matches configured wheel bindings on Windows and macOS and rejects extra modifiers or non-wheel bindings', () => {
    const radiusBinding = DEFAULT_KEYBINDINGS.SUPPORT_PAINTER.ADJUST_BRUSH_RADIUS;
    const angleBinding = DEFAULT_KEYBINDINGS.SUPPORT_PAINTER.ADJUST_DIHEDRAL_ANGLE;

    // Shift+Wheel (brush radius)
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ shiftKey: true }), radiusBinding), true);
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ shiftKey: true, ctrlKey: true }), radiusBinding), false);
    assert.equal(matchesConfiguredWheel(makeWheelEvent({}), radiusBinding), false);

    // Ctrl+Shift+Wheel on Windows/Linux (dihedral angle)
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ ctrlKey: true, shiftKey: true }), angleBinding), true);
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ ctrlKey: true, shiftKey: true, altKey: true }), angleBinding), false);
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ metaKey: true, shiftKey: true }), angleBinding), false);

    // Cmd+Shift+Wheel on macOS (ctrl resolves to meta)
    setMockPlatform('MacIntel');
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ metaKey: true, shiftKey: true }), angleBinding), true);
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ ctrlKey: true, shiftKey: true }), angleBinding), false);

    // Custom wheel rebinding (Alt+Wheel)
    setMockPlatform('Win32');
    const customWheel: HotkeyBinding = { key: 'Wheel', modifier: 'alt', description: 'Custom Wheel' };
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ altKey: true }), customWheel), true);
    assert.equal(matchesConfiguredWheel(makeWheelEvent({ shiftKey: true }), customWheel), false);

    // Non-wheel binding never matches wheel events
    assert.equal(
      matchesConfiguredWheel(makeWheelEvent({ shiftKey: true }), DEFAULT_KEYBINDINGS.SUPPORT_PAINTER.TOOL_PAINT),
      false,
    );
  });

  it('toggles preset hotkey suppression cleanly via setPresetHotkeysSuppressed / arePresetHotkeysSuppressed', () => {
    assert.equal(arePresetHotkeysSuppressed(), false);
    setPresetHotkeysSuppressed(true);
    assert.equal(arePresetHotkeysSuppressed(), true);
    setPresetHotkeysSuppressed(true);
    assert.equal(arePresetHotkeysSuppressed(), true);
    setPresetHotkeysSuppressed(false);
    assert.equal(arePresetHotkeysSuppressed(), false);
  });

  it('respects registerEscapeHandler LIFO priority so a modal above painter consumes Escape first', () => {
    const listeners = new Map<string, Set<FakeListener>>();
    const hadWindow = typeof globalThis.window !== 'undefined';
    const originalWindow = globalThis.window;

    if (!hadWindow) {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          addEventListener(type: string, cb: FakeListener) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(cb);
          },
          removeEventListener(type: string, cb: FakeListener) {
            listeners.get(type)?.delete(cb);
          },
        },
      });
    }

    const dispatchEscape = (): boolean => {
      let stopped = false;
      const ev: FakeEscapeEvent = {
        type: 'app-hotkey-keydown',
        detail: { key: 'Escape' },
        stopImmediatePropagation: () => {
          stopped = true;
        },
      };
      if (hadWindow) {
        window.dispatchEvent(new CustomEvent('app-hotkey-keydown', { detail: { key: 'Escape' } }));
        return true;
      }
      for (const cb of Array.from(listeners.get('app-hotkey-keydown') ?? [])) {
        cb(ev);
        if (stopped) break;
      }
      return stopped;
    };

    try {
      const dismissed: string[] = [];
      const unregisterPainter = registerEscapeHandler(() => dismissed.push('painter-transient'));
      const unregisterModal = registerEscapeHandler(() => dismissed.push('settings-modal'));

      // First Escape closes modal only (LIFO top)
      assert.equal(dispatchEscape(), true);
      assert.deepEqual(dismissed, ['settings-modal']);

      // Once modal closes and unregisters, next Escape dismisses painter transient
      unregisterModal();
      assert.equal(dispatchEscape(), true);
      assert.deepEqual(dismissed, ['settings-modal', 'painter-transient']);

      unregisterPainter();
      if (!hadWindow) {
        assert.equal(dispatchEscape(), false);
      }
    } finally {
      if (!hadWindow) {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: originalWindow,
        });
      }
    }
  });
});
