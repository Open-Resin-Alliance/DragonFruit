import assert from 'node:assert/strict';
import test from 'node:test';
import { hotkeyStore, isKeyPressedSync, isActionActiveSync } from '../hotkeyStore';
import { DEFAULT_KEYBINDINGS } from '../hotkeyConfig';
import { resumeHotkeyDispatch, setupHotkeyListeners, suspendHotkeyDispatch } from '../HotkeyRegistryManager';
import { OPEN_SETTINGS_MODAL_EVENT } from '@/components/settings/settingsModalEvents';

// Mock global window and HTMLElement if running in Node.js without DOM
const listeners = new Map<string, Set<Function>>();
if (typeof global.window === 'undefined') {
    (global as any).window = {
        addEventListener(event: string, callback: Function) {
            if (!listeners.has(event)) {
                listeners.set(event, new Set());
            }
            listeners.get(event)!.add(callback);
        },
        removeEventListener(event: string, callback: Function) {
            listeners.get(event)?.delete(callback);
        },
        dispatchEvent(event: any) {
            const type = event.type || event;
            const detail = event.detail || {};
            listeners.get(type)?.forEach(cb => cb({ type, detail }));
            return true;
        }
    };
    (global as any).CustomEvent = class {
        type: string;
        detail: any;
        constructor(type: string, options?: any) {
            this.type = type;
            this.detail = options?.detail;
        }
    };
    (global as any).HTMLElement = class {
        tagName: string;
        isContentEditable: boolean;
        constructor(tagName: string, isContentEditable: boolean = false) {
            this.tagName = tagName;
            this.isContentEditable = isContentEditable;
        }
        closest() {
            return null;
        }
    };
}

// Node populates `navigator.platform` from the host OS (e.g. 'MacIntel' on a
// macOS runner), which flips the primary modifier to Meta and breaks the tests
// below that press Control. Pin a Ctrl-primary platform so these platform-
// agnostic tests are deterministic on any host; the macOS-specific test near the
// end overrides and restores `navigator` itself.
Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'Win32' },
});

function dispatchWindowEvent(event: string, detail: any) {
    listeners.get(event)?.forEach(cb => cb(detail));
}

test('Store key tracking failing test', () => {
    hotkeyStore.getState().clearKeys();
    
    // Simulate press
    hotkeyStore.getState().pressKey('w');
    
    // Assert check fails if store not updated
    assert.equal(isKeyPressedSync('w'), true, 'Key w must be pressed');
});

test('Store key tracking passing test', () => {
    hotkeyStore.getState().clearKeys();
    assert.equal(isKeyPressedSync('w'), false);
    
    hotkeyStore.getState().pressKey('w');
    assert.equal(isKeyPressedSync('w'), true);
    
    hotkeyStore.getState().releaseKey('w');
    assert.equal(isKeyPressedSync('w'), false);
});

test('Overlap resolution: Ctrl+Alt leaf activates and Alt branch suppresses', () => {
    hotkeyStore.getState().clearKeys();
    
    // 1. Press Alt only
    hotkeyStore.getState().pressKey('Alt');
    
    assert.equal(isActionActiveSync('SUPPORTS', 'BRANCH_PLACEMENT'), true, 'Alt press should activate BRANCH_PLACEMENT');
    assert.equal(isActionActiveSync('SUPPORTS', 'LEAF_PLACEMENT'), false, 'Alt press should not activate LEAF_PLACEMENT');
    
    // 2. Press Alt and Control (Ctrl+Alt)
    hotkeyStore.getState().pressKey('Control');
    
    assert.equal(isActionActiveSync('SUPPORTS', 'LEAF_PLACEMENT'), true, 'Ctrl+Alt press should activate LEAF_PLACEMENT');
    assert.equal(isActionActiveSync('SUPPORTS', 'BRANCH_PLACEMENT'), false, 'Ctrl+Alt press should suppress BRANCH_PLACEMENT');
});

test('Alt+Q keeps both branch placement and force placement active', () => {
    hotkeyStore.getState().clearKeys();
    hotkeyStore.getState().pressKey('Alt');
    hotkeyStore.getState().pressKey('q', { altKey: true });

    assert.equal(isActionActiveSync('SUPPORTS', 'BRANCH_PLACEMENT'), true, 'Alt must keep branch placement active');
    assert.equal(isActionActiveSync('SUPPORTS', 'FORCE_PLACE_SUPPORT'), true, 'Q must force placement while Alt is held');

    hotkeyStore.getState().clearKeys();
});

test('Hotkey Registry: ignores keys when typing in input or textarea', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();
    
    // Create targets
    const inputTarget = new (global as any).HTMLElement('INPUT');
    const textareaTarget = new (global as any).HTMLElement('TEXTAREA');
    const divTarget = new (global as any).HTMLElement('DIV');

    // Keydown on input target
    dispatchWindowEvent('keydown', { key: 'a', target: inputTarget });
    assert.equal(isKeyPressedSync('a'), false, 'Keypress on input should be ignored');

    // Keydown on textarea target
    dispatchWindowEvent('keydown', { key: 'b', target: textareaTarget });
    assert.equal(isKeyPressedSync('b'), false, 'Keypress on textarea should be ignored');

    // Keydown on regular div target
    dispatchWindowEvent('keydown', { key: 'c', target: divTarget });
    assert.equal(isKeyPressedSync('c'), true, 'Keypress on div should not be ignored');

    cleanup();
});

test('Hotkey Registry: clears all active keys on window blur', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();

    const divTarget = new (global as any).HTMLElement('DIV');

    // Press keys
    dispatchWindowEvent('keydown', { key: 'w', target: divTarget });
    dispatchWindowEvent('keydown', { key: 'Shift', target: divTarget });
    assert.equal(isKeyPressedSync('w'), true);
    assert.equal(isKeyPressedSync('Shift'), true);

    // Trigger blur
    dispatchWindowEvent('blur', {});
    
    // Expect store to be cleared
    assert.equal(isKeyPressedSync('w'), false, 'Keys should be cleared on blur');
    assert.equal(isKeyPressedSync('Shift'), false, 'Keys should be cleared on blur');

    cleanup();
});

test('Ctrl+A stays Ctrl+A when Control is released before A', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();
    const divTarget = new (global as any).HTMLElement('DIV');
    const keyEvent = (key: string, modifiers: Record<string, boolean> = {}) => ({
        key,
        target: divTarget,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault() {},
        ...modifiers,
    });

    dispatchWindowEvent('keydown', keyEvent('Control', { ctrlKey: true }));
    dispatchWindowEvent('keydown', keyEvent('a', { ctrlKey: true }));

    assert.equal(isActionActiveSync('CANVAS', 'SELECT_ALL'), true, 'Ctrl+A must select all');
    assert.equal(isActionActiveSync('CANVAS', 'TOOL_ARRANGE'), false, 'A pressed with Ctrl must not match bare A');

    // Releasing Control first is what used to open Arrange.
    dispatchWindowEvent('keyup', keyEvent('Control'));
    assert.equal(isActionActiveSync('CANVAS', 'TOOL_ARRANGE'), false, 'releasing Ctrl must not hand A to the bare binding');

    dispatchWindowEvent('keyup', keyEvent('a'));

    // A bare A press afterwards still opens Arrange.
    dispatchWindowEvent('keydown', keyEvent('a'));
    assert.equal(isActionActiveSync('CANVAS', 'TOOL_ARRANGE'), true, 'a plain A press must still open Arrange');
    dispatchWindowEvent('keyup', keyEvent('a'));

    // Alt placement is a modifier key used on its own, so it must stay unaffected.
    dispatchWindowEvent('keydown', keyEvent('Alt', { altKey: true }));
    assert.equal(isActionActiveSync('SUPPORTS', 'BRANCH_PLACEMENT'), true, 'a bare Alt press must still place branches');
    dispatchWindowEvent('keyup', keyEvent('Alt'));

    cleanup();
});

// Regression: Firefox on macOS sends no keyup for a key released before Cmd. The
// V of a Cmd+V stayed pressed, so every later Cmd press (a Cmd+Z) pasted again.
test('Releasing Cmd releases the keys pressed under it', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();
    const divTarget = new (global as any).HTMLElement('DIV');
    const keyEvent = (key: string, modifiers: Record<string, boolean> = {}) => ({
        key,
        target: divTarget,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault() {},
        ...modifiers,
    });

    // J is held before Cmd, so its keyup will still come: Cmd must not drop it.
    dispatchWindowEvent('keydown', keyEvent('j'));
    dispatchWindowEvent('keydown', keyEvent('Meta', { metaKey: true }));
    dispatchWindowEvent('keydown', keyEvent('v', { metaKey: true }));
    // V is released first, and its keyup never arrives.
    dispatchWindowEvent('keyup', keyEvent('Meta'));

    assert.equal(isKeyPressedSync('v'), false, 'V must not outlive the Cmd it was pressed with');
    assert.equal(isKeyPressedSync('j'), true, 'a key held before Cmd keeps its own keyup');

    dispatchWindowEvent('keydown', keyEvent('Meta', { metaKey: true }));
    dispatchWindowEvent('keydown', keyEvent('z', { metaKey: true }));
    assert.equal(isKeyPressedSync('v'), false, 'a new Cmd press must not bring the old V back');

    cleanup();
});

// Regression: recording a shortcut in Settings used to leak the captured key into
// the app, because this manager's capture listener runs before the recorder's and
// had already dispatched `app-hotkey-keydown` by the time the recorder called
// stopPropagation — so Escape closed the whole Settings modal instead of just
// cancelling the recording.
test('Hotkey Registry: suspended dispatch swallows keys entirely', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();

    const divTarget = new (global as any).HTMLElement('DIV');
    let appHotkeyEvents = 0;
    const countAppHotkey = () => { appHotkeyEvents += 1; };
    window.addEventListener('app-hotkey-keydown', countAppHotkey);

    suspendHotkeyDispatch();

    dispatchWindowEvent('keydown', { key: 'Escape', target: divTarget });
    assert.equal(appHotkeyEvents, 0, 'Escape must not reach app-hotkey listeners while recording');
    assert.equal(isKeyPressedSync('Escape'), false, 'Suspended keys must not enter the store');

    dispatchWindowEvent('keydown', { key: 'w', target: divTarget });
    assert.equal(isKeyPressedSync('w'), false, 'No key may enter the store while suspended');
    assert.equal(appHotkeyEvents, 0);

    resumeHotkeyDispatch();

    dispatchWindowEvent('keydown', { key: 'w', target: divTarget });
    assert.equal(isKeyPressedSync('w'), true, 'Resuming must restore normal dispatch');
    assert.equal(appHotkeyEvents, 1, 'Resumed keys dispatch app-hotkey-keydown again');

    window.removeEventListener('app-hotkey-keydown', countAppHotkey);
    hotkeyStore.getState().clearKeys();
    cleanup();
});

test('Hotkey Registry: resuming clears modifiers held during recording', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();

    const divTarget = new (global as any).HTMLElement('DIV');
    dispatchWindowEvent('keydown', { key: 'Shift', target: divTarget });
    assert.equal(isKeyPressedSync('Shift'), true);

    // The keyup that ends a recording never reaches the store, so the modifier
    // would stay latched forever if resuming did not clear it.
    suspendHotkeyDispatch();
    resumeHotkeyDispatch();

    assert.equal(isKeyPressedSync('Shift'), false, 'Held modifiers must not survive a recording');

    cleanup();
});

test('Hotkey Registry: Cmd+, opens settings and suppresses the native shortcut', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();
    const divTarget = new HTMLElement();
    let openSettingsEvents = 0;
    const handleOpenSettings = () => { openSettingsEvents += 1; };
    window.addEventListener(OPEN_SETTINGS_MODAL_EVENT, handleOpenSettings);

    const cmdCommaEvent = {
        key: ',',
        target: divTarget,
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        preventDefaultCalled: false,
        preventDefault() { this.preventDefaultCalled = true; },
    };
    dispatchWindowEvent('keydown', cmdCommaEvent);

    assert.equal(openSettingsEvents, 1, 'Cmd+, should request the Settings modal');
    assert.equal(cmdCommaEvent.preventDefaultCalled, true, 'Cmd+, should suppress the native shortcut');

    const ctrlCommaEvent = {
        ...cmdCommaEvent,
        metaKey: false,
        ctrlKey: true,
        preventDefaultCalled: false,
    };
    dispatchWindowEvent('keydown', ctrlCommaEvent);

    assert.equal(openSettingsEvents, 1, 'Ctrl+, should not trigger the macOS Settings shortcut');
    assert.equal(ctrlCommaEvent.preventDefaultCalled, false);

    window.removeEventListener(OPEN_SETTINGS_MODAL_EVENT, handleOpenSettings);
    cleanup();
});

test('Pointer/mouse events interception in placement modes on canvas', () => {
    hotkeyStore.getState().clearKeys();
    const cleanup = setupHotkeyListeners();

    const canvasTarget = new (global as any).HTMLElement('CANVAS');
    const buttonTarget = new (global as any).HTMLElement('BUTTON');

    // 1. When no placement mode is active, canvas click should not be swallowed
    let pointerEvent = { target: canvasTarget, stopPropagationCalled: false, stopPropagation() { this.stopPropagationCalled = true; } };
    dispatchWindowEvent('pointerdown', pointerEvent);
    assert.equal(pointerEvent.stopPropagationCalled, false, 'Should not swallow canvas pointerdown if no placement mode active');

    // 2. Activate LEAF_PLACEMENT (requires Ctrl+Alt)
    hotkeyStore.getState().pressKey('Control');
    hotkeyStore.getState().pressKey('Alt');
    assert.equal(isActionActiveSync('SUPPORTS', 'LEAF_PLACEMENT'), true);

    // Canvas click should NOT be swallowed
    pointerEvent = { target: canvasTarget, stopPropagationCalled: false, stopPropagation() { this.stopPropagationCalled = true; } };
    dispatchWindowEvent('pointerdown', pointerEvent);
    assert.equal(pointerEvent.stopPropagationCalled, false, 'Should not swallow canvas pointerdown in LEAF_PLACEMENT');

    const mouseEvent = { target: canvasTarget, stopPropagationCalled: false, stopPropagation() { this.stopPropagationCalled = true; } };
    dispatchWindowEvent('mousedown', mouseEvent);
    assert.equal(mouseEvent.stopPropagationCalled, false, 'Should not swallow canvas mousedown in LEAF_PLACEMENT');

    // Button click should NOT be swallowed
    const buttonPointerEvent = { target: buttonTarget, stopPropagationCalled: false, stopPropagation() { this.stopPropagationCalled = true; } };
    dispatchWindowEvent('pointerdown', buttonPointerEvent);
    assert.equal(buttonPointerEvent.stopPropagationCalled, false, 'Should not swallow button pointerdown in LEAF_PLACEMENT');

    // 3. Clear keys and activate BRANCH_PLACEMENT (requires Alt only)
    hotkeyStore.getState().clearKeys();
    hotkeyStore.getState().pressKey('Alt');
    assert.equal(isActionActiveSync('SUPPORTS', 'BRANCH_PLACEMENT'), true);

    pointerEvent = { target: canvasTarget, stopPropagationCalled: false, stopPropagation() { this.stopPropagationCalled = true; } };
    dispatchWindowEvent('pointerdown', pointerEvent);
    assert.equal(pointerEvent.stopPropagationCalled, false, 'Should not swallow canvas pointerdown in BRANCH_PLACEMENT');

    // 4. Clear keys and activate KICKSTAND_PLACEMENT (requires Control only)
    hotkeyStore.getState().clearKeys();
    hotkeyStore.getState().pressKey('Control');
    assert.equal(isActionActiveSync('SUPPORTS', 'KICKSTAND_PLACEMENT'), true);

    pointerEvent = { target: canvasTarget, stopPropagationCalled: false, stopPropagation() { this.stopPropagationCalled = true; } };
    dispatchWindowEvent('pointerdown', pointerEvent);
    assert.equal(pointerEvent.stopPropagationCalled, false, 'Should not swallow canvas pointerdown in KICKSTAND_PLACEMENT');

    // 5. Clear keys and activate SPROUTED_PARENTING_LOCK (requires w only)
    hotkeyStore.getState().clearKeys();
    hotkeyStore.getState().pressKey('w');
    assert.equal(isActionActiveSync('SUPPORTS', 'SPROUTED_PARENTING_LOCK'), true);

    pointerEvent = { target: canvasTarget, stopPropagationCalled: false, stopPropagation() { this.stopPropagationCalled = true; } };
    dispatchWindowEvent('pointerdown', pointerEvent);
    assert.equal(pointerEvent.stopPropagationCalled, false, 'Should not swallow canvas pointerdown in SPROUTED_PARENTING_LOCK');

    cleanup();
});

test('Newly migrated configurations: GLOBAL, DEBUG, SUPPORTS, NAVIGATION, PRESETS, HOLE_PUNCH', () => {
    hotkeyStore.getState().clearKeys();

    // 1. GLOBAL.SAVE (Ctrl+S)
    hotkeyStore.getState().pressKey('Control');
    hotkeyStore.getState().pressKey('s');
    assert.equal(isActionActiveSync('GLOBAL', 'SAVE'), true);
    hotkeyStore.getState().clearKeys();

    // 2. DEBUG hotkeys (Ctrl+Shift+D/C/X/A/N/M/K/O)
    hotkeyStore.getState().pressKey('Control');
    hotkeyStore.getState().pressKey('Shift');
    hotkeyStore.getState().pressKey('d');
    assert.equal(isActionActiveSync('DEBUG', 'DIAGNOSTICS'), true);
    hotkeyStore.getState().releaseKey('d');

    hotkeyStore.getState().pressKey('c');
    assert.equal(isActionActiveSync('DEBUG', 'HISTORY'), true);
    hotkeyStore.getState().releaseKey('c');

    hotkeyStore.getState().pressKey('x');
    assert.equal(isActionActiveSync('DEBUG', 'TRANSFORM'), true);
    hotkeyStore.getState().releaseKey('x');

    hotkeyStore.getState().pressKey('a');
    assert.equal(isActionActiveSync('DEBUG', 'SLICE_METRICS'), true);
    hotkeyStore.getState().releaseKey('a');

    hotkeyStore.getState().pressKey('n');
    assert.equal(isActionActiveSync('DEBUG', 'PRINT_MONITOR'), true);
    hotkeyStore.getState().releaseKey('n');

    hotkeyStore.getState().pressKey('m');
    assert.equal(isActionActiveSync('DEBUG', 'PRINT_RTSP'), true);
    hotkeyStore.getState().releaseKey('m');

    hotkeyStore.getState().pressKey('k');
    assert.equal(isActionActiveSync('DEBUG', 'TOGGLE_CAPS'), true);
    hotkeyStore.getState().releaseKey('k');

    hotkeyStore.getState().pressKey('o');
    assert.equal(isActionActiveSync('DEBUG', 'RE_RUN_ONBOARDING'), true);
    hotkeyStore.getState().releaseKey('o');
    hotkeyStore.getState().clearKeys();

    // 3. SUPPORTS.BRANCH_PLACEMENT (Alt) holds through a key nothing binds with Alt
    hotkeyStore.getState().pressKey('Alt');
    hotkeyStore.getState().pressKey('n');
    assert.equal(isActionActiveSync('SUPPORTS', 'BRANCH_PLACEMENT'), true);
    hotkeyStore.getState().clearKeys();

    // 4. NAVIGATION.LAYER_UP/DOWN (ArrowUp/Down)
    hotkeyStore.getState().pressKey('ArrowUp');
    assert.equal(isActionActiveSync('NAVIGATION', 'LAYER_UP'), true);
    hotkeyStore.getState().clearKeys();

    hotkeyStore.getState().pressKey('ArrowDown');
    assert.equal(isActionActiveSync('NAVIGATION', 'LAYER_DOWN'), true);
    hotkeyStore.getState().clearKeys();

    // 5. HOLE_PUNCH.SELECT_ALL (Ctrl+A)
    hotkeyStore.getState().pressKey('Control');
    hotkeyStore.getState().pressKey('a');
    assert.equal(isActionActiveSync('HOLE_PUNCH', 'SELECT_ALL'), true);
    hotkeyStore.getState().clearKeys();

    // 6. PRESETS.SLOT_1 to SLOT_6 (1 to 6)
    hotkeyStore.getState().pressKey('1');
    assert.equal(isActionActiveSync('PRESETS', 'SLOT_1'), true);
    hotkeyStore.getState().clearKeys();

    hotkeyStore.getState().pressKey('6');
    assert.equal(isActionActiveSync('PRESETS', 'SLOT_6'), true);
    hotkeyStore.getState().clearKeys();
});

test('SUPPORTS.TOGGLE_SINGLE_OBJECT_FOCUS defaults to F and coexists with CAMERA.FOCUS_PICK', () => {
    assert.equal(
        DEFAULT_KEYBINDINGS.SUPPORTS.TOGGLE_SINGLE_OBJECT_FOCUS?.key,
        'f',
        'TOGGLE_SINGLE_OBJECT_FOCUS must default to F',
    );
    hotkeyStore.getState().clearKeys();

    hotkeyStore.getState().pressKey('f');
    assert.equal(
        isActionActiveSync('SUPPORTS', 'TOGGLE_SINGLE_OBJECT_FOCUS'),
        true,
        'F must toggle single-object focus in Support mode',
    );
    assert.equal(
        isActionActiveSync('CAMERA', 'FOCUS_PICK'),
        true,
        'F must still activate camera focus outside Support mode',
    );

    hotkeyStore.getState().clearKeys();
});

test('macOS uses Command, not Control, for primary-modifier shortcuts', () => {
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { platform: 'MacIntel' },
    });

    try {
        hotkeyStore.getState().clearKeys();
        hotkeyStore.getState().pressKey('Control');
        hotkeyStore.getState().pressKey('v');
        assert.equal(
            isActionActiveSync('CANVAS', 'PASTE'),
            false,
            'macOS Ctrl+V must not activate paste',
        );

        hotkeyStore.getState().clearKeys();
        hotkeyStore.getState().pressKey('Meta');
        hotkeyStore.getState().pressKey('v');
        assert.equal(
            isActionActiveSync('CANVAS', 'PASTE'),
            true,
            'macOS Cmd+V must activate paste',
        );
    } finally {
        hotkeyStore.getState().clearKeys();
        if (navigatorDescriptor) {
            Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
        } else {
            delete (globalThis as { navigator?: unknown }).navigator;
        }
    }
});
