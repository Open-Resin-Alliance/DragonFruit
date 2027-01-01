import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { registerDeleteHandler } from '@/features/delete/deleteRegistry';
import { useDeleteHotkey } from '@/features/delete/useDeleteHotkey';
import { useOutsideDismiss } from '@/hooks/useOutsideDismiss';
import { HotkeyProvider } from '@/hotkeys/HotkeyContext';
import { setupHotkeyListeners } from '@/hotkeys/HotkeyRegistryManager';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';

type Surface = 'dialog' | 'busyOverlay' | 'popover';

const noop = () => {};

function Harness({ open }: { open: Surface[] }) {
  useDeleteHotkey();
  useEscapeToClose(open.includes('dialog'), noop);
  useEscapeToClose(open.includes('busyOverlay'), undefined);
  useOutsideDismiss(open.includes('popover'), noop);
  return null;
}

let root: Root;
let deletions: number;
let cleanups: Array<() => void>;

const show = (...open: Surface[]) => act(async () => {
  root.render(<HotkeyProvider><Harness open={open} /></HotkeyProvider>);
});

function press(key: string) {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  document.body.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
}

beforeEach(async () => {
  deletions = 0;
  root = createRoot(document.createElement('div'));
  cleanups = [
    setupHotkeyListeners(),
    registerDeleteHandler(() => true, () => { deletions += 1; }),
  ];
  await show();
});

afterEach(async () => {
  await act(async () => root.unmount());
  cleanups.forEach((cleanup) => cleanup());
});

for (const key of ['Delete', 'Backspace']) {
  test(`${key} deletes the selection when nothing covers the scene`, () => {
    press(key);
    assert.equal(deletions, 1);
  });

  test(`${key} leaves the scene alone while a dialog is open`, async () => {
    await show('dialog');
    press(key);
    assert.equal(deletions, 0);

    await show();
    press(key);
    assert.equal(deletions, 1, 'the key works again once the dialog closes');
  });
}

test('Delete leaves the scene alone while a busy overlay is up', async () => {
  await show('busyOverlay');
  press('Delete');
  assert.equal(deletions, 0);
});

test('Delete still works while only a popover is open', async () => {
  await show('popover');
  press('Delete');
  assert.equal(deletions, 1);
});

test('A popover inside a dialog does not hand Delete back to the scene', async () => {
  await show('dialog', 'popover');
  press('Delete');
  assert.equal(deletions, 0);
});
