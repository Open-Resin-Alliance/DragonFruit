import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { clearHistory, pushHistory, redo, registerHistoryHandler, undo } from '@/history/historyStore';
import { setupHotkeyListeners } from '@/hotkeys/HotkeyRegistryManager';
import { getPrimaryModifierKey, hotkeyStore } from '@/hotkeys/hotkeyStore';
import { useUndoRedoHotkeys } from '@/hotkeys/useUndoRedoHotkeys';
import { FloatingPanelStack, useFloatingPanelCollapse } from '@/components/layout/FloatingPanelStack';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { useSupportPainterStore } from '../../state/store';
import { pushSupportPainterStrokeHistory, registerSupportPainterHistoryHandlers } from '../../state/useSupportPainterHistoryHandlers';
import { clearModelDirtySinceBuild, isModelDirtySinceBuild } from '../../viewport/viewportHoverState';
import { SupportPainterPanel } from '../SupportPainterPanel';

function primaryModFlags(extra?: { shiftKey?: boolean; altKey?: boolean }) {
  const isMac = getPrimaryModifierKey() === 'meta';
  return { ctrlKey: !isMac, metaKey: isMac, shiftKey: extra?.shiftKey ?? false, altKey: extra?.altKey ?? false };
}

function primaryModKey(): string {
  if (getPrimaryModifierKey() === 'meta') return 'Meta';
  return 'Control';
}

function dispatchCombo(target: EventTarget, key: string, extra?: { shiftKey?: boolean; altKey?: boolean }) {
  const modKey = primaryModKey();
  const modFlags = primaryModFlags(extra);
  target.dispatchEvent(new KeyboardEvent('keydown', { key: modKey, ...modFlags, shiftKey: false, bubbles: true }));
  if (extra?.shiftKey) target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', ...modFlags, bubbles: true }));
  target.dispatchEvent(new KeyboardEvent('keydown', { key, ...modFlags, bubbles: true }));
  target.dispatchEvent(new KeyboardEvent('keyup', { key, ...modFlags, bubbles: true }));
  if (extra?.shiftKey) target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', ...modFlags, shiftKey: false, bubbles: true }));
  target.dispatchEvent(new KeyboardEvent('keyup', { key: modKey, ctrlKey: false, metaKey: false, bubbles: true }));
}

function UndoInputHarness() {
  useUndoRedoHotkeys();
  return (
    <div>
      <input type="range" data-testid="inp-range" defaultValue={5} />
      <input type="checkbox" data-testid="inp-check" />
      <input type="text" data-testid="inp-text" defaultValue="abc" />
      <input type="number" data-testid="inp-num" defaultValue={10} />
    </div>
  );
}

function AutoCollapsibleSibling() {
  const [expanded] = useFloatingPanelCollapse(true);
  return (
    <div data-testid="sibling-panel">
      {expanded && <div data-testid="sibling-body" />}
    </div>
  );
}

test('HotkeyRegistryManager exempts range/checkbox inputs from isTextInput while keeping text/number ignored', async () => {
  clearHistory();
  hotkeyStore.getState().clearKeys();
  const cleanupListeners = setupHotkeyListeners();
  let undoCalls = 0;
  const unregister = registerHistoryHandler('test.input.undo', (_action, dir) => {
    if (dir === 'undo') undoCalls += 1;
    return true;
  });

  for (let i = 0; i < 4; i += 1) {
    pushHistory({ type: 'test.input.undo', description: { id: `step-${i}`, message: `step-${i}` }, payload: { i } });
  }

  const tree = await renderWithProviders(<UndoInputHarness />);
  try {
    const rangeInput = tree.container.querySelector('[data-testid="inp-range"]') as HTMLInputElement;
    const checkInput = tree.container.querySelector('[data-testid="inp-check"]') as HTMLInputElement;
    const textInput = tree.container.querySelector('[data-testid="inp-text"]') as HTMLInputElement;
    const numInput = tree.container.querySelector('[data-testid="inp-num"]') as HTMLInputElement;

    rangeInput.focus();
    await act(async () => { dispatchCombo(rangeInput, 'z'); });
    assert.equal(undoCalls, 1, 'Ctrl+Z on <input type="range"> must trigger undo');

    checkInput.focus();
    await act(async () => { dispatchCombo(checkInput, 'z'); });
    assert.equal(undoCalls, 2, 'Ctrl+Z on <input type="checkbox"> must trigger undo');

    textInput.focus();
    await act(async () => { dispatchCombo(textInput, 'z'); });
    assert.equal(undoCalls, 2, 'Ctrl+Z on <input type="text"> must stay ignored');

    numInput.focus();
    await act(async () => { dispatchCombo(numInput, 'z'); });
    assert.equal(undoCalls, 2, 'Ctrl+Z on <input type="number"> must stay ignored');
  } finally {
    await tree.unmount();
    unregister();
    cleanupListeners();
    hotkeyStore.getState().clearKeys();
    clearHistory();
  }
});

test('useUndoRedoHotkeys prevents Shift-before-Z phantom undo and supports Ctrl+Y redo', async () => {
  clearHistory();
  hotkeyStore.getState().clearKeys();
  const cleanupListeners = setupHotkeyListeners();
  let undoCalls = 0;
  let redoCalls = 0;
  const unregister = registerHistoryHandler('test.redo.race', (_action, dir) => {
    if (dir === 'undo') undoCalls += 1;
    if (dir === 'redo') redoCalls += 1;
    return true;
  });

  pushHistory({ type: 'test.redo.race', description: { id: 'a', message: 'a' }, payload: { id: 1 } });
  pushHistory({ type: 'test.redo.race', description: { id: 'b', message: 'b' }, payload: { id: 2 } });
  undo();
  undoCalls = 0;
  redoCalls = 0;

  const tree = await renderWithProviders(<UndoInputHarness />);
  try {
    const modKey = primaryModKey();
    const withShift = primaryModFlags({ shiftKey: true });
    const noShift = primaryModFlags({ shiftKey: false });

    // Press Ctrl+Shift+Z -> redo fires once
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: modKey, ...noShift, bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', ...withShift, bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ...withShift, bubbles: true }));
    });
    assert.equal(redoCalls, 1, 'Ctrl+Shift+Z must trigger redo once');
    assert.equal(undoCalls, 0, 'Ctrl+Shift+Z must not trigger undo');

    // Release Shift BEFORE Z -> must NOT trigger phantom undo
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', ...noShift, bubbles: true }));
    });
    assert.equal(undoCalls, 0, 'Releasing Shift before Z must not fire phantom undo');
    assert.equal(redoCalls, 1);

    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'z', ...noShift, bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: modKey, ctrlKey: false, metaKey: false, bubbles: true }));
    });

    // Undo once, then Ctrl+Y must fire redo
    undo();
    assert.equal(undoCalls, 1);
    await act(async () => { dispatchCombo(document.body, 'y'); });
    assert.equal(redoCalls, 2, 'Ctrl+Y must trigger redo');
  } finally {
    await tree.unmount();
    unregister();
    cleanupListeners();
    hotkeyStore.getState().clearKeys();
    clearHistory();
  }
});

test('useSupportPainterHistoryHandlers marks model dirty since build on paint undo and redo', () => {
  const modelId = 'model-dirty-undo';
  clearHistory();
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId(modelId);
  clearModelDirtySinceBuild(modelId);

  const unregister = registerSupportPainterHistoryHandlers();
  try {
    pushSupportPainterStrokeHistory({
      modelId,
      beforeRegions: [],
      afterRegions: [{
        id: 'reg-1', modelId, name: 'Region 1', slotId: 1, visible: true, locked: false,
        faceIds: [0, 1], subTriangleCount: 2, surfaceAreaMm2: 12, createdAt: 1,
      }],
      beforeActiveRegionId: null,
      afterActiveRegionId: 'reg-1',
      faceDeltas: [],
    });

    clearModelDirtySinceBuild(modelId);
    assert.equal(isModelDirtySinceBuild(modelId), false);
    undo();
    assert.equal(isModelDirtySinceBuild(modelId), true, 'Paint undo must mark model dirty since build');
    clearModelDirtySinceBuild(modelId);
    assert.equal(isModelDirtySinceBuild(modelId), false);
    redo();
    assert.equal(isModelDirtySinceBuild(modelId), true, 'Paint redo must mark model dirty since build');
  } finally {
    unregister();
    clearModelDirtySinceBuild(modelId);
    clearHistory();
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('SupportPainterPanel stays expanded on overflow with min-h-0 scroll container and FloatingPanelStack ignores hiddenPanelIds', async () => {
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.setCurrentModelId('model-overflow-1');

  const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      const panelId = this.getAttribute?.('data-panel-id');
      if (panelId === 'support-painter') return 1200;
      if (panelId === 'support-studio') return 700;
      if (panelId === 'support-stress') return 250;
      return 100;
    },
  });

  const tree = await renderWithProviders(
    <FloatingPanelStack>
      <div key="support-studio" style={{ display: 'none' }} />
      <SupportPainterPanel key="support-painter" />
    </FloatingPanelStack>,
  );

  try {
    const panel = tree.container.querySelector('[data-testid="support-painter-panel"]');
    assert.ok(panel, 'SupportPainterPanel must render');
    const toggle = panel.querySelector('button[aria-expanded]');
    assert.equal(toggle?.getAttribute('aria-expanded'), 'true', 'SupportPainterPanel must stay expanded on overflow');
    assert.ok(panel.querySelector('[data-testid="brush-shape-smartFill"]'), 'Expanded body must stay mounted');

    const scrollContainer = panel.querySelector('.overflow-y-auto.custom-scrollbar');
    assert.ok(scrollContainer, 'Internal scroll container must exist');
    assert.ok(scrollContainer.classList.contains('min-h-0'), 'Internal scroll container must have min-h-0');
    assert.ok(scrollContainer.classList.contains('overflow-y-auto'), 'Internal scroll container must have overflow-y-auto');
  } finally {
    await tree.unmount();
  }

  // Verify hidden right-dock siblings do not trigger auto-collapse of visible panels
  const siblingTree = await renderWithProviders(
    <FloatingPanelStack>
      <div key="support-studio" style={{ display: 'none' }} />
      <AutoCollapsibleSibling key="support-stress" />
    </FloatingPanelStack>,
  );

  try {
    assert.ok(
      siblingTree.container.querySelector('[data-testid="sibling-body"]'),
      'Visible sibling must stay expanded when only hidden right-dock siblings exceed viewport height',
    );
  } finally {
    await siblingTree.unmount();
    if (origOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
    } else {
      delete (HTMLElement.prototype as { offsetHeight?: unknown }).offsetHeight;
    }
    useSupportPainterStore.getState().resetAllPainterState();
  }
});
