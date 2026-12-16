import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { NewInputDeviceNotice } from '@/features/notifications/components/NewInputDeviceNotice';
import { PlateLockedNotice } from '@/features/notifications/components/PlateLockedNotice';
import {
  publishNewInputDevice,
  resetNewInputDevicesForTest,
} from '@/features/notifications/newInputDeviceStore';
import {
  publishPlateLockRefusal,
  resetPlateLockRefusalsForTest,
} from '@/features/notifications/plateLockRefusalStore';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

const PLATES = [
  { id: 'plate-a', name: 'Left Bed' },
  { id: 'plate-b', name: '' },
];

const noticeText = (container: HTMLElement) => container.textContent ?? '';

test('the plate-locked notice stays away until a plate refuses', async () => {
  resetPlateLockRefusalsForTest();
  const tree = await renderWithProviders(
    <PlateLockedNotice plates={PLATES} activePlateId="plate-a" />,
  );
  try {
    await settle(20);
    assert.equal(tree.container.childElementCount, 0, 'nothing rendered before a refusal');

    await act(async () => { publishPlateLockRefusal('plate-a'); });
    await settle(20);
    assert.match(noticeText(tree.container), /Left Bed is locked/, 'named the plate that refused');
  } finally {
    await tree.unmount();
    resetPlateLockRefusalsForTest();
  }
});

test('a refusal naming no plate is about the active one', async () => {
  resetPlateLockRefusalsForTest();
  const tree = await renderWithProviders(
    <PlateLockedNotice plates={PLATES} activePlateId="plate-a" />,
  );
  try {
    await act(async () => { publishPlateLockRefusal(); });
    await settle(20);
    assert.match(noticeText(tree.container), /Left Bed is locked/, 'fell back to the active plate');
  } finally {
    await tree.unmount();
    resetPlateLockRefusalsForTest();
  }
});

test('an unnamed plate is called by its position', async () => {
  resetPlateLockRefusalsForTest();
  const tree = await renderWithProviders(
    <PlateLockedNotice plates={PLATES} activePlateId="plate-a" />,
  );
  try {
    await act(async () => { publishPlateLockRefusal('plate-b'); });
    await settle(20);
    assert.match(noticeText(tree.container), /Plate 2 is locked/, 'numbered the unnamed plate');
  } finally {
    await tree.unmount();
    resetPlateLockRefusalsForTest();
  }
});

test('a second refusal shows again rather than being swallowed', async () => {
  resetPlateLockRefusalsForTest();
  const tree = await renderWithProviders(
    <PlateLockedNotice plates={PLATES} activePlateId="plate-a" />,
  );
  try {
    await act(async () => { publishPlateLockRefusal('plate-a'); });
    await settle(20);
    assert.match(noticeText(tree.container), /Left Bed/, 'the first refusal showed');

    // The same plate twice: a flag keyed on the plate id would treat this as
    // unchanged, which is why the store counts refusals.
    await act(async () => { publishPlateLockRefusal('plate-a'); });
    await settle(20);
    assert.match(noticeText(tree.container), /Left Bed is locked/, 'the repeat showed too');
  } finally {
    await tree.unmount();
    resetPlateLockRefusalsForTest();
  }
});

test('the new-device notice appears on a detected device and dismisses', async () => {
  resetNewInputDevicesForTest();
  const tree = await renderWithProviders(<NewInputDeviceNotice />);
  try {
    await settle(20);
    assert.equal(tree.container.childElementCount, 0, 'nothing rendered before a device');

    await act(async () => { publishNewInputDevice('vendor-9999-pad'); });
    await settle(20);
    assert.match(noticeText(tree.container), /New input device detected/, 'announced the device');

    const dismiss = tree.container.querySelector('button');
    assert.ok(dismiss, 'the notice offers a dismiss button');
    await act(async () => { dismiss.click(); });
    await settle(300);
    assert.equal(tree.container.childElementCount, 0, 'dismiss stood the notice down');
  } finally {
    await tree.unmount();
    resetNewInputDevicesForTest();
  }
});

test('the same device reported twice does not reopen a dismissed notice', async () => {
  resetNewInputDevicesForTest();
  const tree = await renderWithProviders(<NewInputDeviceNotice />);
  try {
    await act(async () => { publishNewInputDevice('vendor-9999-pad'); });
    await settle(20);
    const dismiss = tree.container.querySelector('button');
    assert.ok(dismiss);
    await act(async () => { dismiss.click(); });
    await settle(300);

    await act(async () => { publishNewInputDevice('vendor-9999-pad'); });
    await settle(20);
    assert.equal(tree.container.childElementCount, 0, 'the repeat stayed quiet');
  } finally {
    await tree.unmount();
    resetNewInputDevicesForTest();
  }
});

test('the notices mount under StrictMode without a React warning', async () => {
  resetPlateLockRefusalsForTest();
  resetNewInputDevicesForTest();
  const warnings: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { warnings.push(String(args[0])); };
  const tree = await renderWithProviders(
    <>
      <PlateLockedNotice plates={PLATES} activePlateId="plate-a" />
      <NewInputDeviceNotice />
    </>,
  );
  try {
    await act(async () => { publishPlateLockRefusal('plate-a'); });
    await act(async () => { publishNewInputDevice('vendor-9999-pad'); });
    await settle(50);
    const reactWarnings = warnings.filter(
      (text) => /getSnapshot|update depth|not wrapped in act|infinite/i.test(text),
    );
    assert.deepEqual(reactWarnings, [], 'no React warning was logged');
  } finally {
    console.error = consoleError;
    await tree.unmount();
    resetPlateLockRefusalsForTest();
    resetNewInputDevicesForTest();
  }
});
