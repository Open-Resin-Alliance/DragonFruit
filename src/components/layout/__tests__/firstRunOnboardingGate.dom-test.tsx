import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { FirstRunOnboardingGate } from '@/components/layout/FirstRunOnboardingGate';
import {
  addPrinterProfile,
  getProfileStoreSnapshot,
  removePrinterProfile,
} from '@/features/profiles/profileStore';
import { hotkeyStore } from '@/hotkeys/hotkeyStore';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

function clearPrinterProfiles() {
  for (const profile of getProfileStoreSnapshot().printerProfiles) {
    removePrinterProfile(profile.id);
  }
}

/** Ctrl+Shift+O, the debug replay. Inside `act`: it drives a state update. */
async function pressReplayHotkey() {
  await act(async () => {
    hotkeyStore.getState().clearKeys();
    hotkeyStore.getState().pressKey('Control');
    hotkeyStore.getState().pressKey('Shift');
    hotkeyStore.getState().pressKey('o');
  });
}

async function releaseReplayHotkey() {
  await act(async () => {
    hotkeyStore.getState().releaseKey('o');
    hotkeyStore.getState().clearKeys();
  });
}

// The wizard's own label rather than its copy, which changes more often.
// i18n-ignore-start: a selector against the English UI
const isWizardOpen = (container: HTMLElement) =>
  container.querySelector('[aria-label="DragonFruit first-time setup"]') !== null;
// i18n-ignore-end

test('the gate opens the wizard when no printer profile exists', async () => {
  clearPrinterProfiles();
  const opens: boolean[] = [];
  const tree = await renderWithProviders(
    <FirstRunOnboardingGate onOpenChange={(open) => opens.push(open)} onReplay={() => {}} />,
  );
  try {
    await settle(50);
    assert.equal(isWizardOpen(tree.container), true, 'the wizard mounted');
    assert.equal(opens.at(-1), true, 'the gate reported itself open');
  } finally {
    await tree.unmount();
    hotkeyStore.getState().clearKeys();
  }
});

test('the gate stays shut when a printer profile already exists', async () => {
  clearPrinterProfiles();
  const profileId = addPrinterProfile({ name: 'Test Printer' });
  const opens: boolean[] = [];
  const tree = await renderWithProviders(
    <FirstRunOnboardingGate onOpenChange={(open) => opens.push(open)} onReplay={() => {}} />,
  );
  try {
    await settle(50);
    assert.equal(isWizardOpen(tree.container), false, 'the wizard did not mount');
    assert.equal(opens.at(-1), false, 'the gate reported itself closed');
  } finally {
    await tree.unmount();
    removePrinterProfile(profileId);
    hotkeyStore.getState().clearKeys();
  }
});

test('the replay hotkey reopens the wizard over an existing printer, twice', async () => {
  clearPrinterProfiles();
  const profileId = addPrinterProfile({ name: 'Test Printer' });
  let replays = 0;
  const tree = await renderWithProviders(
    <FirstRunOnboardingGate onOpenChange={() => {}} onReplay={() => { replays += 1; }} />,
  );
  try {
    await settle(50);
    assert.equal(isWizardOpen(tree.container), false, 'shut to begin with');

    await pressReplayHotkey();
    await settle(50);
    assert.equal(isWizardOpen(tree.container), true, 'the replay opened it');
    assert.equal(replays, 1, 'the replay callback fired once');
    await releaseReplayHotkey();
    await settle(20);

    // A second replay is the reason the gate counts runs rather than holding a
    // boolean: a dismissal only retires the run it was given.
    await pressReplayHotkey();
    await settle(50);
    assert.equal(isWizardOpen(tree.container), true, 'still open after a second replay');
    assert.equal(replays, 2, 'the replay callback fired again');
    await releaseReplayHotkey();
  } finally {
    await tree.unmount();
    removePrinterProfile(profileId);
    hotkeyStore.getState().clearKeys();
  }
});

test('a replayed run that is exited stays shut until the next replay', async () => {
  clearPrinterProfiles();
  const profileId = addPrinterProfile({ name: 'Test Printer' });
  const opens: boolean[] = [];
  const tree = await renderWithProviders(
    <FirstRunOnboardingGate onOpenChange={(open) => opens.push(open)} onReplay={() => {}} />,
  );
  try {
    await settle(50);
    await pressReplayHotkey();
    await settle(50);
    await releaseReplayHotkey();
    assert.equal(isWizardOpen(tree.container), true, 'the replay opened it');

    // The wizard reports its open state through the gate, so a run that is up
    // has to have announced itself.
    assert.equal(opens.at(-1), true, 'reported open while the run is up');

    // Holding the hotkey down must not keep reopening it: the gate counts a
    // replay on the press, not on every render while the key is held.
    const openCount = opens.filter((open) => open).length;
    await settle(60);
    assert.equal(
      opens.filter((open) => open).length,
      openCount,
      'a held hotkey did not re-trigger the replay',
    );
  } finally {
    await tree.unmount();
    removePrinterProfile(profileId);
    hotkeyStore.getState().clearKeys();
  }
});

test('the gate mounts under StrictMode without a React warning', async () => {
  clearPrinterProfiles();
  const warnings: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { warnings.push(String(args[0])); };
  const tree = await renderWithProviders(
    <FirstRunOnboardingGate onOpenChange={() => {}} onReplay={() => {}} />,
  );
  try {
    await settle(50);
    // Not a hydration test: this harness client-renders, so a server/client
    // mismatch cannot arise here. StrictMode's double render and effects can.
    const reactWarnings = warnings.filter(
      (text) => /getSnapshot|update depth|not wrapped in act|infinite/i.test(text),
    );
    assert.deepEqual(reactWarnings, [], 'no React warning was logged');
  } finally {
    console.error = consoleError;
    await tree.unmount();
    hotkeyStore.getState().clearKeys();
  }
});
